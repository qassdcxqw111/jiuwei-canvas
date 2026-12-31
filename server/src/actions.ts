// 九尾画布进阶版 · 作者：九尾 · V1.1.0（2026-11-21）
// 服务端动作：全部带 jj 前缀，只读写 jj_ 数据表；3D 导演台动作
// 带 dd 前缀，只读写 dd_ 数据表（见 directorActions.ts）。
// 覆盖项目、画布节点、连线、对话、备份导入导出。文本生成与画布
// 对话走推理通道；图片生成走媒体生成通道；视频生成派给后台任务，
// 通过 jjCompleteVideoGeneration 回填。


import {
  defineAction,
  z,
  type ActionsModule,
  type Ctx,
} from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import * as schema from "./schema";
import { directorActions } from "./directorActions";

/* 字节助手（部署兼容：动作代码不能导入 Node 模块，分享包类型检查
   也没有 Buffer 全局类型，这里用等价的 Uint8Array 实现替代原包的
   Buffer 的 base64 解码 / 拼接 / 编码）。 */
function base64ToBytes(dataBase64: string): Uint8Array {
  const clean = dataBase64.replace(/[^A-Za-z0-9+/=]/g, "");
  const padded = clean.padEnd(Math.ceil(clean.length / 4) * 4, "=");
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** A node stuck in "generating" longer than this is treated as lost: for
 *  video the background task never reported back; for text/image the
 *  generating action was interrupted. Either way the node is released back
 *  to an error state the user can retry from (see getProject). Generation
 *  start times are recorded as genStartedAt in the node's settings. */
const GEN_STUCK_MS = 20 * 60 * 1000;
/** Video gets a much shorter leash than the synchronous generators: the
 *  background task's liveness is checked on every getProject poll (the
 *  client polls every few seconds while anything is generating), so a
 *  task that died — e.g. its generation was refused by the video model's
 *  content filter and it never called back — is released with the real
 *  reason long before this hard cap. The cap itself matches the channel's
 *  real behaviour as reported in use: a normal generation finishes in
 *  about two minutes and the platform side gives up at about three, so
 *  anything still "running" past three minutes is not going to produce
 *  a video — release it instead of letting the user stare at a spinner
 *  for ten minutes. */
const VIDEO_STUCK_MS = 5 * 60 * 1000;
/** 外部生视频的任务窗口：走使用者自家网关的 /media/generate 异步
 *  通道（提交→轮询→下载），视频任务本身就比图片慢，15 分钟还没
 *  出片才判超时。这个窗口同时管三处：jjGenerateVideo 的防重复提
 *  交、jjGetProject 轮询推进时的超时判定。 */
const EXT_VIDEO_STUCK_MS = 15 * 60 * 1000;
/** A finished video whose shorter side is below this is flagged on the
 *  node as low resolution. The generation channel takes no resolution
 *  parameter — output is ~720p by default — so this is a measurement,
 *  not a setting: jjCompleteVideoGeneration probes the returned file. */
const VIDEO_LOW_RES_SHORT_SIDE = 720;
/** Chunk size for the server-side video import: the callback action
 *  reads a staged video file itself, this many bytes at a time. */
const VIDEO_IMPORT_CHUNK_BYTES = 2 * 1024 * 1024;
const VIDEO_IMPORT_MAX_BYTES = 200 * 1024 * 1024;

/** Translates raw task-runtime failure codes into a reason a user can
 * act on. The runtime reports a task that ended without ever calling
 * its expected return action with the bare code
 * "expected_return_action_missing" — surfacing that verbatim tells the
 * user nothing. That code means the background task finished (or was
 * ended) without calling jjCompleteVideoGeneration at all. The callback
 * moves only a file path: a finished video is several MB, which does
 * not fit in one tool call as base64, so the task reports the path and
 * the server reads the file itself. */
function humanizeTaskFailure(raw: string | undefined | null): string {
  const text = (raw ?? "").trim();
  if (!text) return "后台视频任务失败，未提供具体原因";
  if (text.includes("expected_return_action_missing")) {
    return "后台任务已结束，但没有回传成片（没有调用回填动作）。这通常不是提示词被过滤，而是成片文件太大、旧的回传方式装不下；回传方式现已修复，可以重新生成";
  }
  // A bare snake_case code with no sentence around it is a runtime
  // code, not a reason — never show it raw.
  if (/^[a-z][a-z0-9_]*$/.test(text)) {
    return `后台视频任务异常结束（${text}），没有回传成片，可以重新生成`;
  }
  return text;
}

/**
 * First workspace .mp4 path mentioned in a free-text note, if any.
 * Returned as written (absolute, or home-relative like
 * "workspace/videos/x.mp4"); the privileged reader resolves it.
 */
function extractVideoFilePath(text: string): string | null {
  const m = text.match(
    /(?:\/[\w.-]+)*\/?workspace\/[^\s，。；、）)」"']+?\.mp4/i,
  );
  if (!m) return null;
  // "/workspace/…" is a home-relative path written with a leading slash.
  return m[0].startsWith("/workspace/") ? m[0].slice(1) : m[0];
}

type DB = ReturnType<Ctx["db"]>;

const nodeShape = z.object({
  id: z.number(),
  projectId: z.number(),
  kind: z.enum(["text", "image", "video", "audio", "stage3d"]),
  x: z.number(),
  y: z.number(),
  w: z.number(),
  h: z.number(),
  z: z.number(),
  title: z.string(),
  prompt: z.string(),
  content: z.string(),
  mediaUrl: z.string().nullable(),
  mimeType: z.string().nullable(),
  status: z.enum(["idle", "generating", "done", "error"]),
  statusNote: z.string(),
  settingsJson: z.string(),
  genSeconds: z.number().nullable(),
  /* 当前这份媒体是不是使用者自己上传的（blob 键 uploads/ 前缀：
   * jjUploadMedia 存的键才是这个前缀，生成的图是 images/ 或媒体
   * 通道自己的键、导入的是 imports/）。客户端据此给上传图片节点
   * 换上「只显示图片 + 顶部工具条」的脸（2026-11-24 使用者要求）。 */
  fromUpload: z.boolean(),
  /* 导演台节点 (kind "stage3d") 导出存档的解析地址：导出的预演视频
     （最多 1 个）与截图（最多 3 张）就存在节点自己身上。 */
  deskVideoUrl: z.string().nullable(),
  deskShotUrls: z.array(z.string()),
  /* Take 定版（2026-12-31）：该节点已存的 Take 数（不含当前主显示
     未补档的那一版）与是否已设定版。分镜表据此标「定版」。 */
  takeCount: z.number(),
  hasFinalTake: z.boolean(),
});

type NodeRow = typeof schema.jjNodes.$inferSelect;

/** 导演台节点导出存档： { videoKey, shotKeys } from desk_exports_json,
 *  defensively parsed — video capped at 1, screenshots capped at 3.
 *  Mirrors parseDeskExports in the main canvas's actions. */
function parseDeskExports(json: string): { videoKey: string | null; shotKeys: string[] } {
  try {
    const v = JSON.parse(json || "{}") as unknown;
    if (v && typeof v === "object") {
      const o = v as { videoKey?: unknown; shotKeys?: unknown };
      return {
        videoKey: typeof o.videoKey === "string" ? o.videoKey : null,
        shotKeys: Array.isArray(o.shotKeys)
          ? o.shotKeys.filter((k): k is string => typeof k === "string").slice(0, 3)
          : [],
      };
    }
  } catch {
    /* corrupt JSON = no exports */
  }
  return { videoKey: null, shotKeys: [] };
}

async function nodeOut(
  ctx: Ctx,
  row: NodeRow,
  takeInfo?: { takeCount: number; hasFinalTake: boolean },
): Promise<z.infer<typeof nodeShape>> {
  if (!takeInfo) {
    const takes = await ctx
      .db<typeof schema>()
      .select({ isFinal: schema.jjNodeTakes.isFinal })
      .from(schema.jjNodeTakes)
      .where(eq(schema.jjNodeTakes.nodeId, row.id));
    takeInfo = {
      takeCount: takes.length,
      hasFinalTake: takes.some((t) => t.isFinal === 1),
    };
  }
  const desk =
    row.kind === "stage3d"
      ? parseDeskExports(row.deskExportsJson)
      : { videoKey: null, shotKeys: [] as string[] };
  const deskShotUrls: string[] = [];
  for (const k of desk.shotKeys) deskShotUrls.push(await ctx.blobs.getUrl(k));
  return {
    id: row.id,
    projectId: row.projectId,
    kind: row.kind,
    x: row.x,
    y: row.y,
    w: row.w,
    h: row.h,
    z: row.z,
    title: row.title,
    prompt: row.prompt,
    content: row.content,
    mediaUrl: row.blobKey ? await ctx.blobs.getUrl(row.blobKey) : null,
    mimeType: row.mimeType,
    status: row.status,
    statusNote: row.statusNote,
    settingsJson: row.settingsJson,
    genSeconds: row.genSeconds,
    fromUpload: !!row.blobKey && row.blobKey.startsWith("uploads/"),
    deskVideoUrl: desk.videoKey ? await ctx.blobs.getUrl(desk.videoKey) : null,
    deskShotUrls,
    takeCount: takeInfo.takeCount,
    hasFinalTake: takeInfo.hasFinalTake,
  };
}

const jjDeskExportResponse = z.object({
  deskVideoUrl: z.string().nullable(),
  deskShotUrls: z.array(z.string()),
  replacedVideo: z.boolean(),
  droppedShot: z.boolean(),
});

/* jjProcessVideo（上传视频片段截取 / 画面裁剪）的响应：ok 恒为
 * true 才表示产物已落到目标节点上，失败一律抛错并把节点标 error。 */
const jjProcessVideoResponse = z.object({
  ok: z.literal(true),
  note: z.string(),
});

async function jjDeskExportsOut(
  ctx: Ctx,
  exports: { videoKey: string | null; shotKeys: string[] },
): Promise<{ deskVideoUrl: string | null; deskShotUrls: string[] }> {
  const shotUrls: string[] = [];
  for (const k of exports.shotKeys) shotUrls.push(await ctx.blobs.getUrl(k));
  return {
    deskVideoUrl: exports.videoKey ? await ctx.blobs.getUrl(exports.videoKey) : null,
    deskShotUrls: shotUrls,
  };
}


/* Chat attachment references, mirroring the user's canvas contract:
 * the message row stores {blobKey, name, mime, size} JSON; the list
 * action resolves each blobKey to a URL for display. */
const jjChatAttachmentIn = z.object({
  blobKey: z.string().min(1).max(400),
  name: z.string().min(1).max(300),
  mime: z.string().max(120),
  size: z.number().min(0),
});
const jjChatAttachmentOut = z.object({
  blobKey: z.string(),
  name: z.string(),
  mime: z.string(),
  size: z.number(),
  url: z.string().nullable(),
});
type JjChatAttachment = z.infer<typeof jjChatAttachmentIn>;

function parseJjChatAttachments(json: string): JjChatAttachment[] {
  try {
    const v: unknown = JSON.parse(json);
    if (!Array.isArray(v)) return [];
    return v
      .filter(
        (a): a is JjChatAttachment =>
          !!a &&
          typeof a === "object" &&
          typeof (a as JjChatAttachment).blobKey === "string" &&
          typeof (a as JjChatAttachment).name === "string",
      )
      .map((a) => ({
        blobKey: a.blobKey,
        name: a.name,
        mime: typeof a.mime === "string" ? a.mime : "",
        size: typeof a.size === "number" ? a.size : 0,
      }));
  } catch {
    return [];
  }
}

async function jjChatAttachmentsOut(
  ctx: Ctx,
  json: string,
): Promise<z.infer<typeof jjChatAttachmentOut>[]> {
  const list = parseJjChatAttachments(json);
  return Promise.all(
    list.map(async (a) => {
      let url: string | null = null;
      try {
        url = await ctx.blobs.getUrl(a.blobKey);
      } catch {
        url = null;
      }
      return { ...a, url };
    }),
  );
}

function jjChatAttachmentSummary(list: JjChatAttachment[]): string {
  if (list.length === 0) return "";
  const parts = list.map(
    (a) =>
      `${a.name}（${a.mime || "未知类型"}，${Math.max(1, Math.round(a.size / 1024))}KB）`,
  );
  return `（附带文件：${parts.join("、")}）`;
}

/* 全自动长视频  the main canvas's standing
 * auto-video capability, extended to 九尾 on the user's order — the
 * same chat-only trigger and the same discipline (a production
 * instruction builds the whole film in a NEW 九尾 project; segment
 * count computed as ceil(totalSec / 10), 60s default; capability
 * questions stay plain conversation). This parser mirrors
 * parseAutoVideoRequest in actions.ts on purpose: the two canvases'
 * action modules stay decoupled, and the trigger wording must behave
 * identically in both chats. Deliberate asymmetry 
 * there is NO merge/edit route here — 合并/剪辑 exists only on the
 * main canvas; 九尾's pipeline ends with the segment nodes standing
 * on the new project's canvas, never stitched. */
function parseJjAutoVideoRequest(
  raw: string,
): { totalSec: number; segments: number } | null {
  const text = raw.trim();
  if (text.length < 4) return null;
  if (/[？?]/.test(text) || /[吗么][。！\s]*$/.test(text)) return null;
  if (/能不能|可不可以|可以吗|能做吗|会不会|怎么做|为什么|是什么/.test(text))
    return null;
  let totalSec: number | null = null;
  const secMatch = text.match(/(\d+)\s*秒/);
  const minMatch = text.match(/(\d+)\s*分钟/);
  if (secMatch) totalSec = Number(secMatch[1]);
  else if (minMatch) totalSec = Number(minMatch[1]) * 60;
  else if (/六十秒/.test(text)) totalSec = 60;
  else if (/一分钟/.test(text)) totalSec = 60;
  else if (/两分钟/.test(text)) totalSec = 120;
  else if (/三分钟/.test(text)) totalSec = 180;
  else if (/半分钟/.test(text)) totalSec = 30;
  else if (/三十秒/.test(text)) totalSec = 30;
  const hasMakeVerb = /做|生成|拍|制作|来一|搞一|整一|出一条|出一/.test(text);
  const hasMediaWord = /视频|短片|片子|成片|短剧/.test(text);
  const hasTopicWord = /题材|剧本|故事|剧情/.test(text);
  /* Media gate — mirrors parseAutoVideoRequest exactly (owner
     2026-11-18): a topic word （题材/剧本/故事/剧情） combined with
     a make verb or a stated length names the medium even when the
     message never says 视频/短片 (the the user's own example: 「…的
     剧情，真人写实风做60秒」). A bare topic with none of those
     signals stays plain conversation, whose reply issues the same
     options sheet under the topic-sheet rule in the chat prompt;
     the selection returns through the 【全自动长视频·待选】 marker
     route. */
  if (!hasMediaWord && !(hasTopicWord && (hasMakeVerb || totalSec !== null)))
    return null;
  const instructionShape =
    hasMakeVerb ||
    /全自动/.test(text) ||
    hasTopicWord ||
    /^\s*\d+\s*(秒|分钟)/.test(text);
  if (!instructionShape) return null;
  if (totalSec === null) {
    /* No stated length: an explicit make-it instruction — a make
       verb, or naming the feature itself （全自动） — defaults to 60
       seconds; the pipeline's 第零步 asks for the missing details
       before building anything. */
    if (!hasMakeVerb && !/全自动/.test(text)) return null;
    totalSec = 60;
  }
  if (totalSec < 20) return null;
  return { totalSec, segments: Math.min(36, Math.ceil(totalSec / 10)) };
}

async function getNode(db: DB, id: number): Promise<NodeRow | null> {
  const rows = await db
    .select()
    .from(schema.jjNodes)
    .where(eq(schema.jjNodes.id, id))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Duplicated nodes share the original's blob; a blob file may only be
 * deleted once no other node references the same key.
 */
async function blobReferencedElsewhere(
  db: DB,
  key: string,
  exceptNodeId: number,
): Promise<boolean> {
  const rows = await db
    .select({ id: schema.jjNodes.id })
    .from(schema.jjNodes)
    .where(eq(schema.jjNodes.blobKey, key));
  if (rows.some((r) => r.id !== exceptNodeId)) return true;
  /* Take 与角色包参考图同样持有媒体键（2026-12-31）：任一处还引用
     着，文件就不能删，否则定版/角色参考图会变 broken。 */
  const takeRows = await db
    .select({ id: schema.jjNodeTakes.id })
    .from(schema.jjNodeTakes)
    .where(eq(schema.jjNodeTakes.blobKey, key))
    .limit(1);
  if (takeRows.length > 0) return true;
  const packRows = await db
    .select({ imagesJson: schema.jjCharacterPacks.imagesJson })
    .from(schema.jjCharacterPacks);
  return packRows.some((r) => r.imagesJson.includes(key));
}

/** Upstream (connected-into-this-node) reference nodes, oldest first. */
async function upstreamNodes(db: DB, node: NodeRow): Promise<NodeRow[]> {
  const links = await db
    .select()
    .from(schema.jjEdges)
    .where(eq(schema.jjEdges.toNodeId, node.id))
    .orderBy(asc(schema.jjEdges.id));
  const ids = [...new Set(links.map((l) => l.fromNodeId))].filter(
    (id) => id !== node.id,
  );
  if (ids.length === 0) return [];
  const rows = await db
    .select()
    .from(schema.jjNodes)
    .where(inArray(schema.jjNodes.id, ids));
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids
    .map((id) => byId.get(id))
    .filter((r): r is NodeRow => r != null && r.projectId === node.projectId);
}

function parseSettings(node: NodeRow): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(node.settingsJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    }
  } catch {
    // fall through to empty settings
  }
  return {};
}

/**
 * Heartbeat check for a background video task. Returns the task's real
 * failure reason when the task is definitively dead — failed, finished
 * without ever calling the callback action, or gone — and null while
 * it is still plausibly alive. This is what keeps a content-filter
 * refusal from looking like a long hang: the reason the task died is
 * written onto the node. Raw runtime codes (above all
 * "expected_return_action_missing") are translated first — see
 * humanizeTaskFailure — so the node never shows a bare code.
 */
async function deadVideoTaskReason(
  ctx: Ctx,
  taskId: string | undefined,
  startedAt: number,
): Promise<string | null> {
  if (!taskId) return null;
  let st: Awaited<ReturnType<Ctx["agent"]["status"]>>;
  try {
    st = await ctx.agent.status(taskId);
  } catch {
    return null;
  }
  if (st.status === "failed") {
    return humanizeTaskFailure(
      st.failureReason ?? st.finalResponse ?? st.statusMessage,
    );
  }
  if (st.status === "completed") {
    // The callback already landed — the node would no longer be in
    // "generating" — so a completed task here ended without reporting.
    if (st.returnContractStatus === "satisfied") return null;
    return humanizeTaskFailure(
      st.failureReason ?? st.finalResponse ?? "后台视频任务已结束，但没有回传成片",
    );
  }
  if (st.status === "not_found" && Date.now() - startedAt > 120_000) {
    return "后台视频任务已不存在（可能已被终止），没有回传成片";
  }
  return null;
}

/**
 * Reads a finished video file from this machine into memory, via the
 * privileged reader, in chunks. Used by jjCompleteVideoGeneration: the
 * generating task reports only the file's path, and the server imports
 * the file itself inside that same callback call — so the callback
 * payload stays tiny no matter how large the video is, and the task's
 * return contract can actually be satisfied.
 */
async function importVideoFromPath(
  ctx: Ctx,
  sourcePath: string,
): Promise<{
  bytes: Uint8Array;
  width: number;
  height: number;
  size: number;
}> {
  const probe = await ctx.executePrivileged(privileged.probeVideoFile, {
    path: sourcePath,
  });
  if (probe.size <= 0) throw new Error("成片文件是空的，没有可导入的内容");
  if (probe.size > VIDEO_IMPORT_MAX_BYTES)
    throw new Error(
      `成片文件太大（${Math.round(probe.size / 1024 / 1024)}MB），超过导入上限`,
    );
  const chunks: Uint8Array[] = [];
  let offset = 0;
  while (offset < probe.size) {
    const part = await ctx.executePrivileged(privileged.readVideoChunk, {
      path: sourcePath,
      offset,
      length: Math.min(VIDEO_IMPORT_CHUNK_BYTES, probe.size - offset),
    });
    if (part.bytesRead <= 0)
      throw new Error("成片文件读不到内容了，文件可能被移动或删除");
    chunks.push(base64ToBytes(part.dataBase64));
    offset += part.bytesRead;
  }
  const bytes = concatBytes(chunks);
  if (bytes.length !== probe.size)
    throw new Error(
      `导入校验没过：读到的大小 ${bytes.length} 字节和原文件 ${probe.size} 字节对不上`,
    );
  // Resolution: ffprobe's numbers when it ran, else measure the MP4
  // container directly (same fallback the base64 path always used).
  let width = probe.width;
  let height = probe.height;
  if (!(width > 0 && height > 0)) {
    const res = probeMp4Resolution(bytes);
    if (res) {
      width = res.width;
      height = res.height;
    }
  }
  return { bytes, width, height, size: bytes.length };
}

/**
 * Reads a finished video's real pixel dimensions out of its MP4
 * container: every track header (tkhd) ends with width/height as 16.16
 * fixed point, and the video track is the one with a nonzero frame.
 * Returns null for non-MP4 data or anything unparseable — in that case
 * the node simply makes no resolution claim.
 */
function probeMp4Resolution(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  let best: { width: number; height: number } | null = null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let from = 0;
  for (;;) {
    let idx = -1;
    for (let i = from; i + 4 <= bytes.length; i++) {
      if (
        bytes[i] === 0x74 && // t
        bytes[i + 1] === 0x6b && // k
        bytes[i + 2] === 0x68 && // h
        bytes[i + 3] === 0x64 // d
      ) {
        idx = i;
        break;
      }
    }
    if (idx < 4) break;
    from = idx + 4;
    const boxStart = idx - 4;
    const size = view.getUint32(boxStart);
    if (size < 36 || boxStart + size > bytes.length) continue;
    const width = view.getUint32(boxStart + size - 8) / 65536;
    const height = view.getUint32(boxStart + size - 4) / 65536;
    if (
      width >= 16 &&
      height >= 16 &&
      width <= 8192 &&
      height <= 8192 &&
      (!best || width * height > best.width * best.height)
    ) {
      best = { width: Math.round(width), height: Math.round(height) };
    }
  }
  return best;
}

/* 3D 导演台节点：点一下新建一个导演台节点，节点里存一份旧版场景 JSON
 *（name / sceneType / walls / actors / props / cameras / lights / env /
 * timeline / effects / annotations），摘要从这里读。新建的导演台是全
 * 空白的——没有预设房间、机位和灯光，内容由使用者自己加。 */
const JJ_BLANK_SCENE_JSON = JSON.stringify({
  name: "导演台场景",
  sceneType: "室内",
  walls: [],
  actors: [],
  props: [],
  cameras: [],
  lights: [],
  activeCameraIndex: 0,
  env: {
    sky: "晴空",
    weather: "无",
    timeOfDay: "正午",
    terrain: "平地",
    region: "",
    skyColor: "",
    preset: "",
    groundColor: "",
    showGround: true,
    groundOpacity: 1,
    exposure: 1.05,
    showGrid: true,
  },
  timeline: { durationSec: 10, loop: false, speed: 1, tracks: [] },
  effects: [],
  annotations: [],
});

/** dd_scenes scope base for 九尾 desk nodes (the
 *  node's desk is the FULL DirectorDeskApp now, whose scenes live in
 *  dd_scenes scoped per node): scope id = base + jj node id. The
 *  billion offset keeps jj scopes permanently disjoint from the
 *  main canvas's asset-id scopes and the standalone desk pool. The
 *  client mirrors this constant (JJ_DESK_OWNER_BASE in JinjieApp). */
const JJ_DESK_OWNER_BASE = 1_000_000_000;

/** Staging summary of a full-desk scene doc (the DirectorDeskApp
 *  SceneDoc JSON): scene name, environment, who/what is placed and
 *  the shot list — the text the generators can actually follow.
 *  Defensive parse: a malformed doc returns null so the caller can
 *  fall back to the legacy summary. */
function summarizeDdSceneDoc(docJson: string): string | null {
  try {
    const doc = JSON.parse(docJson) as {
      name?: string;
      environment?: { preset?: string; mood?: string };
      elements?: { kind?: string; name?: string }[];
      shots?: { name?: string; cameraMove?: string; durationSec?: number }[];
    };
    const els = Array.isArray(doc.elements) ? doc.elements : [];
    const people = els.filter((e) => e.kind === "mannequin");
    const others = els.filter((e) => e.kind !== "mannequin");
    const parts: string[] = [`3D 导演台场景「${doc.name || "未命名场景"}」`];
    const env = doc.environment?.preset || doc.environment?.mood;
    if (env) parts.push(`环境：${env}`);
    if (people.length > 0)
      parts.push(
        `人物站位：${people
          .slice(0, 6)
          .map((e) => e.name || "人物")
          .join("、")}`,
      );
    if (others.length > 0)
      parts.push(
        `场景元素：${others
          .slice(0, 6)
          .map((e) => e.name || "元素")
          .join("、")}`,
      );
    const shots = Array.isArray(doc.shots) ? doc.shots : [];
    if (shots.length > 0)
      parts.push(
        `镜头：${shots
          .slice(0, 4)
          .map(
            (s) =>
              `${s.name || "镜头"}（${s.cameraMove || "固定"}，${s.durationSec ?? 4} 秒）`,
          )
          .join("、")}`,
      );
    if (parts.length === 1) parts.push("空白场景，还没有摆任何东西");
    return parts.join("；");
  } catch {
    return null;
  }
}

/** The staging summary of one desk node for the reference checklist:
 *  the node's current full-desk scene when it has one, otherwise the
 *  legacy scene stored in the node's content (pre-swap desks). */
async function summarizeJjDeskNode(
  db: DB,
  node: NodeRow,
): Promise<string> {
  const rows = await db
    .select({ doc: schema.ddScenes.doc })
    .from(schema.ddScenes)
    .where(eq(schema.ddScenes.ownerAssetId, JJ_DESK_OWNER_BASE + node.id))
    .orderBy(desc(schema.ddScenes.updatedAt))
    .limit(1);
  const docJson = rows[0]?.doc;
  if (docJson) {
    const s = summarizeDdSceneDoc(docJson);
    if (s) return s;
  }
  return summarizeJjScene(node.content);
}

/** One-line staging summary of a desk node's scene for the
 *  reference checklist: scene name plus who/what is placed and
 *  from where it is shot — the text the generators can actually
 *  follow. Defensive parse: a malformed scene reads as blank. */
function summarizeJjScene(content: string): string {
  try {
    const s = JSON.parse(content || "{}") as {
      name?: string;
      sceneType?: string;
      actors?: { label?: string; pose?: string }[];
      props?: { label?: string }[];
      cameras?: { label?: string; shotSize?: string }[];
      lights?: { label?: string; kind?: string }[];
      walls?: { label?: string }[];
    };
    const names = (
      arr: { label?: string }[] | undefined,
      cap: number,
    ): string =>
      (Array.isArray(arr) ? arr : [])
        .slice(0, cap)
        .map((i) => i.label || "")
        .filter(Boolean)
        .join("、");
    const parts: string[] = [
      `3D 导演台场景「${s.name || "导演台场景"}」（${s.sceneType || "室内"}）`,
    ];
    if (Array.isArray(s.walls) && s.walls.length > 0)
      parts.push(`布景：${names(s.walls, 4)}`);
    if (Array.isArray(s.actors) && s.actors.length > 0)
      parts.push(
        `演员站位：${s.actors
          .slice(0, 6)
          .map((a) => `${a.label || "演员"}（${a.pose || "站立"}）`)
          .join("、")}`,
      );
    if (Array.isArray(s.props) && s.props.length > 0)
      parts.push(`道具：${names(s.props, 6)}`);
    if (Array.isArray(s.cameras) && s.cameras.length > 0)
      parts.push(
        `机位：${s.cameras
          .slice(0, 4)
          .map((c) => `${c.label || "机位"}（${c.shotSize || "中景"}）`)
          .join("、")}`,
      );
    if (Array.isArray(s.lights) && s.lights.length > 0)
      parts.push(`灯光：${names(s.lights, 4)}`);
    if (parts.length === 1) parts.push("空白场景，还没有摆任何东西");
    return parts.join("；");
  } catch {
    return "3D 导演台场景（内容读取失败，按空白场景处理）";
  }
}

/**
 * Build the reference checklist text for generation. Connected media can
 * only be handed to the generators as text (the generation channel takes
 * text prompts only), so each upstream node becomes one explicit line.
 * Returns the lines plus which upstream media nodes could not be resolved.
 */
async function referenceChecklist(
  ctx: Ctx,
  db: DB,
  node: NodeRow,
): Promise<{ lines: string[]; missing: string[] }> {
  const ups = await upstreamNodes(db, node);
  const lines: string[] = [];
  const missing: string[] = [];
  let n = 0;
  for (const up of ups) {
    n += 1;
    const label = up.title.trim() || `节点 ${up.id}`;
    if (up.kind === "text") {
      const body = up.content.trim() || up.prompt.trim();
      lines.push(`参考${n}（文本「${label}」）：${body || "（空）"}`);
    } else if (up.kind === "stage3d") {
      /* A desk node has no media file; its reference value is the
       * staging itself, summarised as text (never "missing"). The
       * summary reads the node's full-desk scene (dd_scenes) and
       * falls back to its legacy content scene. */
      lines.push(
        `参考${n}（导演台「${label}」）：${await summarizeJjDeskNode(db, up)}；生成时请按此站位、机位与构图安排画面`,
      );
    } else {
      const hasMedia = up.blobKey
        ? (await ctx.blobs.head(up.blobKey)) != null
        : false;
      if (!hasMedia) {
        missing.push(label);
        continue;
      }
      const desc = up.prompt.trim() || up.content.trim() || label;
      if (up.kind === "audio") {
        lines.push(
          `参考${n}（音频「${label}」）：音频素材，说明为「${desc}」；生成不直接接收音频文件，请按此说明参考其音色与内容`,
        );
      } else {
        lines.push(
          `参考${n}（${up.kind === "image" ? "图片" : "视频"}「${label}」）：画面内容为「${desc}」，请在生成中保持其主体、形象与风格一致`,
        );
      }
    }
  }
  return { lines, missing };
}

/**
 * Content fingerprint of a project, used to make imports idempotent: the
 * update flow imports a backup into a freshly deployed space, and if that
 * import is ever run twice (retried after an interruption, or the same
 * file picked again), a naive importer would duplicate every project.
 * The fingerprint covers the project name plus each node's kind / title /
 * prompt / content / media presence in order and the edge count — two
 * projects with the same fingerprint are the same backup content.
 */
function fingerprintParts(
  name: string,
  parts: { kind: string; title: string; prompt: string; content: string; hasMedia: boolean }[],
  edgeCount: number,
): string {
  return [
    name,
    String(edgeCount),
    ...parts.map(
      (n) =>
        `${n.kind}${n.title}${n.prompt}${n.content}${n.hasMedia ? "1" : "0"}`,
    ),
  ].join("");
}

function payloadFingerprint(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const p = payload as Record<string, unknown>;
  const meta =
    p["project"] && typeof p["project"] === "object"
      ? (p["project"] as Record<string, unknown>)
      : {};
  const name =
    (typeof meta["name"] === "string" ? meta["name"] : "").trim().slice(0, 60) ||
    "未命名项目";
  const nodeList = Array.isArray(p["nodes"]) ? p["nodes"] : [];
  const edgeList = Array.isArray(p["edges"]) ? p["edges"] : [];
  // Count connections the way the importer will actually create them:
  // unique from→to pairs, no self-loops. A raw list length would differ
  // from the stored count whenever a backup repeats a connection, and
  // the fingerprint would never match the imported project.
  const pairSet = new Set<string>();
  for (const raw of edgeList) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const e = raw as Record<string, unknown>;
    if (
      typeof e["fromNodeId"] === "number" &&
      typeof e["toNodeId"] === "number" &&
      e["fromNodeId"] !== e["toNodeId"]
    ) {
      pairSet.add(`${e["fromNodeId"]}->${e["toNodeId"]}`);
    }
  }
  const parts = nodeList.map((raw) => {
    const n =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
    const media =
      n["media"] && typeof n["media"] === "object"
        ? (n["media"] as Record<string, unknown>)
        : null;
    return {
      kind: typeof n["kind"] === "string" ? n["kind"] : "text",
      title: (typeof n["title"] === "string" ? n["title"] : "").slice(0, 80),
      prompt: (typeof n["prompt"] === "string" ? n["prompt"] : "").slice(0, 4000),
      content: (typeof n["content"] === "string" ? n["content"] : "").slice(0, 20000),
      hasMedia:
        typeof media?.["dataBase64"] === "string" ||
        typeof n["mediaDataBase64"] === "string" ||
        (typeof n["mediaUrl"] === "string" && n["mediaUrl"] !== ""),
    };
  });
  return fingerprintParts(name, parts, pairSet.size);
}

async function existingProjectFingerprints(db: DB): Promise<Set<string>> {
  const set = new Set<string>();
  const projectRows = await db
    .select()
    .from(schema.jjProjects)
    .orderBy(asc(schema.jjProjects.id));
  for (const project of projectRows) {
    const nodeRows = await db
      .select()
      .from(schema.jjNodes)
      .where(eq(schema.jjNodes.projectId, project.id))
      .orderBy(asc(schema.jjNodes.id));
    const edgeRows = await db
      .select({
        fromNodeId: schema.jjEdges.fromNodeId,
        toNodeId: schema.jjEdges.toNodeId,
      })
      .from(schema.jjEdges)
      .where(eq(schema.jjEdges.projectId, project.id));
    // Unique pairs only, mirroring payloadFingerprint: if duplicate
    // edges ever exist in storage they still count once on both sides.
    const pairSet = new Set(
      edgeRows
        .filter((e) => e.fromNodeId !== e.toNodeId)
        .map((e) => `${e.fromNodeId}->${e.toNodeId}`),
    );
    set.add(
      fingerprintParts(
        project.name,
        nodeRows.map((n) => ({
          kind: n.kind,
          title: n.title,
          prompt: n.prompt,
          content: n.content,
          hasMedia: n.blobKey != null,
        })),
        pairSet.size,
      ),
    );
  }
  return set;
}

/**
 * Recreates one project from an export payload ({ project, nodes, edges },
 * as produced by exportProject / exportBackup). Node media embedded in the
 * backup (media.dataBase64, written by the client at download time) is
 * stored as a fresh blob in THIS space; a node whose backup only carries a
 * mediaUrl from the old space counts as mediaMissing — that link dies with
 * the old space, which is exactly why exports embed the file bytes.
 * Old node ids are remapped to the new rows so edges reconnect correctly.
 */
async function importOneProject(
  ctx: Ctx,
  db: DB,
  payload: unknown,
): Promise<{
  nodeCount: number;
  edgeCount: number;
  mediaRestored: number;
  mediaMissing: number;
}> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("备份里有一项不是项目数据，导入取消");
  }
  const p = payload as Record<string, unknown>;
  const projectMeta =
    p["project"] && typeof p["project"] === "object"
      ? (p["project"] as Record<string, unknown>)
      : {};
  const rawName =
    typeof projectMeta["name"] === "string" ? projectMeta["name"] : "";
  const name = rawName.trim().slice(0, 60) || "未命名项目";
  const nodeList = Array.isArray(p["nodes"]) ? p["nodes"] : [];
  const edgeList = Array.isArray(p["edges"]) ? p["edges"] : [];

  const insertedProject = await db
    .insert(schema.jjProjects)
    .values({ name })
    .returning({ id: schema.jjProjects.id });
  const projectRow = insertedProject[0];
  if (!projectRow) throw new Error("导入失败：项目创建失败");
  const newProjectId = projectRow.id;
  if (projectMeta["deleted"] === true) {
    await db
      .update(schema.jjProjects)
      .set({ deletedAt: new Date() })
      .where(eq(schema.jjProjects.id, newProjectId));
  }

  const idMap = new Map<number, number>();
  let mediaRestored = 0;
  let mediaMissing = 0;
  let nodeCount = 0;
  let stamp = Date.now();
  for (const raw of nodeList) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const n = raw as Record<string, unknown>;
    const kindRaw = typeof n["kind"] === "string" ? n["kind"] : "text";
    const kind = (["text", "image", "video", "audio"].includes(kindRaw)
      ? kindRaw
      : "text") as "text" | "image" | "video" | "audio";
    const num = (v: unknown, fallback: number): number =>
      typeof v === "number" && Number.isFinite(v) ? v : fallback;
    const str = (v: unknown): string => (typeof v === "string" ? v : "");
    // Strip per-generation bookkeeping so an imported node never looks
    // stuck mid-generation in the new space.
    let settingsJson = str(n["settingsJson"]) || "{}";
    try {
      const s: unknown = JSON.parse(settingsJson);
      if (s && typeof s === "object" && !Array.isArray(s)) {
        const rec = s as Record<string, unknown>;
        delete rec["genStartedAt"];
        delete rec["genTaskId"];
        settingsJson = JSON.stringify(rec);
      }
    } catch {
      settingsJson = "{}";
    }
    // Media: prefer bytes embedded in the backup; a bare mediaUrl from
    // the deleted old space cannot be restored.
    let blobKey: string | null = null;
    let mimeType: string | null =
      typeof n["mimeType"] === "string" ? n["mimeType"] : null;
    const media =
      n["media"] && typeof n["media"] === "object"
        ? (n["media"] as Record<string, unknown>)
        : null;
    const embedded =
      typeof media?.["dataBase64"] === "string"
        ? media["dataBase64"]
        : typeof n["mediaDataBase64"] === "string"
          ? n["mediaDataBase64"]
          : null;
    const hadMedia =
      embedded != null ||
      (typeof n["mediaUrl"] === "string" && n["mediaUrl"] !== "");
    if (embedded) {
      const mediaMime =
        typeof media?.["mimeType"] === "string"
          ? media["mimeType"]
          : (mimeType ?? "application/octet-stream");
      const bytes = base64ToBytes(embedded);
      stamp += 1;
      const key = `imports/p${newProjectId}-${stamp}`;
      await ctx.blobs.put(key, bytes, { contentType: mediaMime });
      blobKey = key;
      mimeType = mediaMime;
      mediaRestored += 1;
    } else if (hadMedia) {
      mediaMissing += 1;
      mimeType = null;
    }
    const statusRaw = typeof n["status"] === "string" ? n["status"] : "idle";
    const status = (
      statusRaw === "generating"
        ? "idle"
        : ["idle", "done", "error"].includes(statusRaw)
          ? statusRaw
          : "idle"
    ) as "idle" | "done" | "error";
    let statusNote = str(n["statusNote"]);
    if (hadMedia && !embedded) {
      statusNote = [statusNote, "导入时备份未包含媒体文件本体，媒体未能恢复"]
        .filter((s) => s !== "")
        .join("；");
    }
    const inserted = await db
      .insert(schema.jjNodes)
      .values({
        projectId: newProjectId,
        kind,
        x: num(n["x"], 0),
        y: num(n["y"], 0),
        w: num(n["w"], 300),
        h: num(n["h"], 200),
        z: num(n["z"], 0),
        title: str(n["title"]).slice(0, 80),
        prompt: str(n["prompt"]).slice(0, 4000),
        content: str(n["content"]).slice(0, 20000),
        blobKey,
        mimeType,
        status: blobKey == null && status === "done" && kind !== "text" ? "idle" : status,
        statusNote,
        settingsJson,
        genSeconds:
          typeof n["genSeconds"] === "number" ? n["genSeconds"] : null,
      })
      .returning({ id: schema.jjNodes.id });
    const newRow = inserted[0];
    if (!newRow) continue;
    nodeCount += 1;
    if (typeof n["id"] === "number") idMap.set(n["id"], newRow.id);
  }

  let edgeCount = 0;
  const seenPairs = new Set<string>();
  for (const raw of edgeList) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const e = raw as Record<string, unknown>;
    const from =
      typeof e["fromNodeId"] === "number" ? idMap.get(e["fromNodeId"]) : undefined;
    const to =
      typeof e["toNodeId"] === "number" ? idMap.get(e["toNodeId"]) : undefined;
    if (from == null || to == null || from === to) continue;
    // A backup that lists the same connection twice must not create a
    // duplicate edge.
    const pairKey = `${from}->${to}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    await db.insert(schema.jjEdges).values({
      projectId: newProjectId,
      fromNodeId: from,
      toNodeId: to,
    });
    edgeCount += 1;
  }
  return { nodeCount, edgeCount, mediaRestored, mediaMissing };
}

/* 九尾空间指令库（2026-11-24）：九尾空间里存的技能只在本空间内部
   给九尾Agent 当指令用。jjChatSend 每轮按「启用中 + 本轮勾选」挑出
   技能，把正文拼成指令块注入对话；总量设上限，超出的技能截断正文
   或整条跳过，并在结果里如实标注（truncated / skipped），不许假装
   全部生效。 */
const JJ_SKILL_BLOCK_MAX_CHARS = 12000;
const JJ_SKILL_CONTENT_MAX_CHARS = 4000;

type JjSkillRow = typeof schema.jjSkills.$inferSelect;

function buildJjSkillBlock(skills: JjSkillRow[]): {
  block: string;
  usedNames: string[];
  truncatedNames: string[];
  skippedNames: string[];
} {
  const parts: string[] = [];
  const usedNames: string[] = [];
  const truncatedNames: string[] = [];
  const skippedNames: string[] = [];
  let used = 0;
  for (const s of skills) {
    const header = `【技能：${s.name}】`;
    const meta = [s.category ? `分类：${s.category}` : "", s.description]
      .filter((x) => x.trim())
      .join("｜");
    let body = s.content.trim();
    let truncated = false;
    if (body.length > JJ_SKILL_CONTENT_MAX_CHARS) {
      body = body.slice(0, JJ_SKILL_CONTENT_MAX_CHARS);
      truncated = true;
    }
    const part = [header, meta, body].filter((x) => x).join("\n");
    if (used + part.length > JJ_SKILL_BLOCK_MAX_CHARS) {
      if (usedNames.length === 0) {
        /* 第一条就超总量：硬截到上限，保证至少有一条技能生效。 */
        parts.push(part.slice(0, JJ_SKILL_BLOCK_MAX_CHARS));
        usedNames.push(s.name);
        truncatedNames.push(s.name);
        used = JJ_SKILL_BLOCK_MAX_CHARS;
        continue;
      }
      skippedNames.push(s.name);
      continue;
    }
    parts.push(part);
    used += part.length;
    usedNames.push(s.name);
    if (truncated) truncatedNames.push(s.name);
  }
  return { block: parts.join("\n\n"), usedNames, truncatedNames, skippedNames };
}

/* 本轮技能的可见标注：回复末尾与动作返回值共用同一句，让用户能核对
   这一轮到底用了哪些技能、有没有被截断或跳过。 */
function jjSkillNote(info: {
  usedNames: string[];
  truncatedNames: string[];
  skippedNames: string[];
}): string {
  if (info.usedNames.length === 0) return "";
  let note = `（本轮启用技能：${info.usedNames.join("、")}`;
  if (info.truncatedNames.length > 0)
    note += `；其中 ${info.truncatedNames.join("、")} 内容较长，只取了前一部分`;
  if (info.skippedNames.length > 0)
    note += `；${info.skippedNames.join("、")} 因总量上限本轮未生效`;
  return `${note}）`;
}

/* 外部模型（OpenAI 兼容接口，2026-11-24 按使用者要求接入）：对话、
   生图两条通道真正走使用者在「外部模型」设置里填的接口；生视频
   2026-11-24 晚接通——与生图同走网关自家的 /media/generate 异步
   媒体通道（提交→轮询→下载成片），形状以 lk888 为准，别家网关
   形状不同时提交会失败、原因如实写回节点。配音同日晚续接通：
   lk888 的语音模型（doubao-tts-2.0 / gem-3.8-tts / speech-2.8，
   type=audio）同走 /media/generate 异步通道；没有参数表的普通
   OpenAI 兼容接口则走 POST /audio/speech。四条通道各自一份
   接口地址 / API Key / 模型名，存 jj_api_settings 的唯一一行
   （id=1）。Key 只在服务端用，读取动作永不回传全文。 */
type ExtChannel = "chat" | "image" | "video" | "voice";

interface ExtConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  /* 勾选清单：使用者在设置页从加载出的模型列表里勾选的常用模型，
     逐个出现在外部下拉里供随时切换（2026-11-24）。为空时各处回落
     到 model 单个字段。 */
  models: string[];
}

/* 勾选清单的存取口径：JSON 字符串数组；解析失败 / 形状不对一律
   按空清单处理，去空白、去重、单条与总量都有上限。 */
function parseExtModelsJson(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    const out: string[] = [];
    for (const item of v) {
      if (typeof item !== "string") continue;
      const m = item.trim();
      if (m && !out.includes(m)) out.push(m);
      if (out.length >= 100) break;
    }
    return out;
  } catch {
    return [];
  }
}

function normalizeExtModels(list: string[]): string[] {
  const out: string[] = [];
  for (const item of list) {
    const m = item.trim();
    if (m && !out.includes(m)) out.push(m);
    if (out.length >= 100) break;
  }
  return out;
}

const EXT_CHANNEL_LABEL: Record<ExtChannel, string> = {
  chat: "对话",
  image: "生图",
  video: "生视频",
  voice: "配音",
};

function normalizeExtBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

async function loadExtSettingsRow(db: DB) {
  const rows = await db
    .select()
    .from(schema.jjApiSettings)
    .orderBy(asc(schema.jjApiSettings.id))
    .limit(1);
  return rows[0] ?? null;
}

async function extConfig(
  db: DB,
  channel: ExtChannel,
): Promise<ExtConfig> {
  const row = await loadExtSettingsRow(db);
  if (!row) return { baseUrl: "", apiKey: "", model: "", models: [] };
  if (channel === "chat")
    return {
      baseUrl: normalizeExtBaseUrl(row.chatBaseUrl),
      apiKey: row.chatApiKey,
      model: row.chatModel.trim(),
      models: parseExtModelsJson(row.chatModelsJson),
    };
  if (channel === "image")
    return {
      baseUrl: normalizeExtBaseUrl(row.imageBaseUrl),
      apiKey: row.imageApiKey,
      model: row.imageModel.trim(),
      models: parseExtModelsJson(row.imageModelsJson),
    };
  if (channel === "voice")
    return {
      baseUrl: normalizeExtBaseUrl(row.voiceBaseUrl),
      apiKey: row.voiceApiKey,
      model: row.voiceModel.trim(),
      models: parseExtModelsJson(row.voiceModelsJson),
    };
  return {
    baseUrl: normalizeExtBaseUrl(row.videoBaseUrl),
    apiKey: row.videoApiKey,
    model: row.videoModel.trim(),
    models: parseExtModelsJson(row.videoModelsJson),
  };
}

/* 缺哪几样就如实列哪几样，报错文案直接告诉使用者去哪儿补。 */
function extMissingFields(cfg: ExtConfig): string[] {
  const missing: string[] = [];
  if (!cfg.baseUrl) missing.push("接口地址");
  if (!cfg.apiKey) missing.push("API Key");
  if (!cfg.model) missing.push("模型名");
  return missing;
}

function extNotConfiguredError(channel: ExtChannel, cfg: ExtConfig): Error {
  const missing = extMissingFields(cfg);
  return new Error(
    `外部${EXT_CHANNEL_LABEL[channel]}还没配置好（缺：${missing.join("、")}）。请先到首页「外部模型」里把${EXT_CHANNEL_LABEL[channel]}通道的接口地址、API Key 和模型名填好保存，再回来用。`,
  );
}

/* 带超时的 fetch：外部接口慢或挂死时不能把动作一直吊住。 */
async function extFetch(
  url: string,
  apiKey: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: ctrl.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(init.headers ?? {}),
      },
    });
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") {
      throw new Error(
        `外部接口 ${Math.round(timeoutMs / 1000)} 秒内没有响应（超时），请稍后重试，或检查接口地址是否正确`,
      );
    }
    throw new Error(
      `连不上外部接口：${e instanceof Error ? e.message : String(e)}。请检查接口地址是否正确、网络是否通。`,
    );
  } finally {
    clearTimeout(timer);
  }
}

/* 把外部接口的错误响应翻成一句能看懂的话：优先用它自己返回的
   error.message，其次截一段原始响应；绝不把 Key 写进报错。 */
async function extHttpErrorText(res: Response): Promise<string> {
  let detail = "";
  try {
    const text = await res.text();
    try {
      const parsed = JSON.parse(text) as {
        error?: { message?: unknown } | string;
        message?: unknown;
      };
      const errMsg =
        typeof parsed.error === "string"
          ? parsed.error
          : typeof parsed.error?.message === "string"
            ? parsed.error.message
            : typeof parsed.message === "string"
              ? parsed.message
              : "";
      detail = errMsg || text.slice(0, 200);
    } catch {
      detail = text.slice(0, 200);
    }
  } catch {
    detail = "";
  }
  return `外部接口返回 HTTP ${res.status}${detail ? `：${detail}` : ""}`;
}

/* 对话通道单次请求：POST {base}/chat/completions，取第一条回复
   的文本。content 可能是纯字符串，也可能是 [{type:"text",text}]
   分片。HTTP 错误带上 status，供故障转移判断是否值得换模型。 */
async function extChatOnce(
  cfg: ExtConfig,
  model: string,
  messages: { role: string; content: unknown }[],
): Promise<string> {
  const res = await extFetch(
    `${cfg.baseUrl}/chat/completions`,
    cfg.apiKey,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages }),
    },
    120_000,
  );
  if (!res.ok) {
    const err = new Error(await extHttpErrorText(res)) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }
  const data = (await res.json()) as {
    choices?: {
      message?: { content?: unknown };
    }[];
  };
  const content = data.choices?.[0]?.message?.content;
  if (typeof content === "string" && content.trim()) return content;
  if (Array.isArray(content)) {
    const text = content
      .map((p) =>
        p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string"
          ? ((p as { text: string }).text as string)
          : "",
      )
      .join("");
    if (text.trim()) return text;
  }
  throw new Error("外部接口返回成功，但回复正文是空的（choices 里没有文本内容）");
}

/* 对话通道自动故障转移（2026-12-31 使用者报障：选 OpenRouter
   免费模型发消息回 HTTP 429，空间直接报错让重发）：先用选中的
   模型，遇到 429 限流 / 5xx / 超时连不上 / 空回复时，按通道勾选
   清单顺序自动换下一个模型重试（跳过刚失败的，最多试 3 个不同
   模型，间隔短暂退避）。401/403/400 这类换模型也救不了的错误
   立刻报。全部失败才抛错，并汇总每个模型的失败原因；含 429 时
   提示免费模型限额。成功返回实际用的模型与失败过的清单，调用方
   据此在回复里注明切换。 */
async function extChatCompletion(
  cfg: ExtConfig,
  messages: { role: string; content: unknown }[],
): Promise<{ text: string; model: string; failed: string[] }> {
  const candidates = [
    cfg.model,
    ...cfg.models.filter((m) => m !== cfg.model),
  ]
    .filter(Boolean)
    .slice(0, 3);
  const failures: { model: string; reason: string; status?: number }[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i] as string;
    if (i > 0)
      await new Promise((r) => setTimeout(r, 800 * i));
    try {
      const text = await extChatOnce(cfg, model, messages);
      return { text, model, failed: failures.map((f) => f.model) };
    } catch (e) {
      const status = (e as { status?: number }).status;
      failures.push({
        model,
        reason: e instanceof Error ? e.message : String(e),
        status,
      });
      const retryable =
        status === undefined || status === 429 || status >= 500;
      if (!retryable) break;
    }
  }
  const lines = failures.map((f) => `· ${f.model}：${f.reason}`);
  const rateLimited = failures.some((f) => f.status === 429);
  throw new Error(
    `外部对话试了 ${failures.length} 个模型都没成功：\n${lines.join("\n")}` +
      (rateLimited
        ? "\n其中有限流（HTTP 429）：免费模型通常约 20 次/分钟、50 次/天，稍等一会儿再发，或在下拉里换个模型。"
        : ""),
  );
}

/* 生图通道的画幅 → OpenAI 兼容 size。标准三档（1024x1024 /
   1536x1024 / 1024x1536）是各家兼容接口最稳的交集。 */
function extImageSize(aspect: string): string {
  if (aspect === "9:16") return "1024x1536";
  if (aspect === "1:1") return "1024x1024";
  return "1536x1024";
}

/* 下载一张结果图：不带 Authorization（url 可能是第三方 CDN，
   不能把使用者的 Key 发给它），mime 取响应头。 */
async function downloadExtResultImage(
  url: string,
): Promise<{ bytes: Uint8Array; mime: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120_000);
  try {
    const imgRes = await fetch(url, { signal: ctrl.signal });
    if (!imgRes.ok) {
      throw new Error(`图已生成，但下载结果图失败：HTTP ${imgRes.status}`);
    }
    const mime =
      imgRes.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
    return {
      bytes: new Uint8Array(await imgRes.arrayBuffer()),
      mime,
    };
  } finally {
    clearTimeout(timer);
  }
}

/* 生图结果解析：data[0] 带 b64_json 就直接解码；只带 url 时去把
   图下载回来。两种都没有就如实报错。 */
async function extImageResultBytes(
  res: Response,
): Promise<{ bytes: Uint8Array; mime: string }> {
  const data = (await res.json()) as {
    data?: { b64_json?: unknown; url?: unknown }[];
  };
  const item = data.data?.[0];
  if (item && typeof item.b64_json === "string" && item.b64_json) {
    return { bytes: base64ToBytes(item.b64_json), mime: "image/png" };
  }
  if (item && typeof item.url === "string" && item.url) {
    return downloadExtResultImage(item.url);
  }
  throw new Error(
    "外部接口返回成功，但没有带回图片数据（data 里既无 b64_json 也无 url）",
  );
}

/* 有些外部生图模型不走 OpenAI 的 /v1/images/* 端点（lk888 的
   tt-image 系列就是：调 /images/generations 直接回 HTTP 400，
   原话是「模型 'tt-image-2.6' 不支持 /v1/images/* 端点，请改用
   POST /v1/media/generate（请求体 model 指定模型）」，使用者
   2026-11-24 实图报障）。这类接口走自家的异步媒体通道：
   POST {base}/media/generate 提交（信封 {code,msg,data}，成功
   code==200、任务号在 data.task_id；HTTP 可能是 200 而 code 是
   4xx，必须按 body 的 code 判成败），再每 5 秒轮询
   GET {base}/skills/task-status?task_id=（裸对象、无信封），
   is_final=true 且 state=success 后从顶层 result_url /
   result_urls[0] 下载结果图（不带 Key）。参数按该模型的参数表
   传：prompt 顶层、params 里 aspect_ratio（节点画幅原值就是
   16:9 / 9:16 / 1:1 这类写法）+ resolution 档位（必填，取 2K）
   + images（参考图以 data: 内联传入，与 edits 的像素传入等价）。
   形状已于 2026-11-24 拿使用者已存的 lk888 通道实测打通：
   提交→约 35 秒 success→result_url 下载得 1024×1024 PNG。
   轮询上限 8 分钟：图片任务常见 10 分钟内完成，超时如实报出
   task_id 并提醒别重复提交（任务可能仍在跑、重复提交会重复
   扣费）；轮询途中的单次查询失败不中断，记下最后一次错误。 */
async function extMediaGenerateImage(
  cfg: ExtConfig,
  prompt: string,
  aspect: string,
  refs: { dataBase64: string; mimeType: string }[],
): Promise<{ bytes: Uint8Array; mime: string }> {
  const params: Record<string, unknown> = {
    aspect_ratio: aspect,
    resolution: "2K",
  };
  if (refs.length > 0) {
    params["images"] = refs.map(
      (r) => `data:${r.mimeType};base64,${r.dataBase64}`,
    );
  }
  const submitRes = await extFetch(
    `${cfg.baseUrl}/media/generate`,
    cfg.apiKey,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: cfg.model, prompt, params }),
    },
    120_000,
  );
  const submitText = await submitRes.text();
  let envelope: {
    code?: unknown;
    msg?: unknown;
    data?: { task_id?: unknown; ["详情"]?: unknown };
  } = {};
  try {
    envelope = JSON.parse(submitText) as typeof envelope;
  } catch {
    envelope = {};
  }
  if (typeof envelope.code === "number") {
    if (envelope.code !== 200) {
      const msg =
        typeof envelope.msg === "string" && envelope.msg
          ? envelope.msg
          : `code ${envelope.code}`;
      const detail =
        typeof envelope.data?.["详情"] === "string"
          ? (envelope.data["详情"] as string)
          : "";
      throw new Error(
        `外部接口（/media/generate）没有受理任务：${msg}${detail ? `（${detail.slice(0, 200)}）` : ""}`,
      );
    }
  } else if (!submitRes.ok) {
    throw new Error(
      `外部接口（/media/generate）返回 HTTP ${submitRes.status}：${submitText.slice(0, 200)}`,
    );
  }
  const taskId = envelope.data?.task_id;
  if (typeof taskId !== "number" && typeof taskId !== "string") {
    throw new Error(
      "外部接口（/media/generate）受理了任务，但没带回 task_id，无法查询结果",
    );
  }
  const deadline = Date.now() + 480_000;
  let lastPollError = "";
  /* 单次查询：拿到状态对象就返回它，任何失败（网络、HTTP 错误）
     返回 null 并记下错误，轮询不因一次查询失败而中断。 */
  type TaskStatus = {
    state?: unknown;
    is_final?: unknown;
    result_url?: unknown;
    result_urls?: unknown;
    error?: unknown;
    status?: unknown;
  };
  const pollOnce = async (): Promise<TaskStatus | null> => {
    try {
      const stRes = await extFetch(
        `${cfg.baseUrl}/skills/task-status?task_id=${encodeURIComponent(String(taskId))}`,
        cfg.apiKey,
        { method: "GET" },
        30_000,
      );
      if (!stRes.ok) throw new Error(await extHttpErrorText(stRes));
      return (await stRes.json()) as TaskStatus;
    } catch (e) {
      lastPollError = e instanceof Error ? e.message : String(e);
      return null;
    }
  };
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5_000));
    const st = await pollOnce();
    if (!st) continue;
    if (st.state === "failed" || (st.is_final === true && st.state !== "success")) {
      const detail =
        typeof st.error === "string" && st.error
          ? st.error
          : st.error && typeof st.error === "object"
            ? JSON.stringify(st.error).slice(0, 200)
            : typeof st.status === "string"
              ? st.status
              : "";
      throw new Error(
        `外部生图任务失败（task_id ${String(taskId)}）${detail ? `：${detail}` : ""}`,
      );
    }
    if (st.is_final === true && st.state === "success") {
      const urls = Array.isArray(st.result_urls) ? st.result_urls : [];
      const first = urls[0];
      const url =
        typeof first === "string" && first
          ? first
          : typeof st.result_url === "string"
            ? st.result_url
            : "";
      if (!url) {
        throw new Error(
          `外部生图任务显示成功，但没带回结果图地址（task_id ${String(taskId)}）`,
        );
      }
      return downloadExtResultImage(url);
    }
  }
  throw new Error(
    `外部生图任务等了 8 分钟还没出图（task_id ${String(taskId)}）。任务可能仍在接口那边继续跑，先别重复点生成，以免重复扣费${lastPollError ? `；期间最后一次查询状态失败：${lastPollError}` : ""}`,
  );
}

/* ---------------- 外部配音（2026-11-24 晚按使用者要求接通） ----------------
   先查模型自己的参数表（GET /skills/models/{model}）：lk888 的
   语音模型（doubao-tts-2.0 / gem-3.8-tts / speech-2.8）都是
   type=audio、带 prompt 参数，走与生图 / 生视频同一条
   /media/generate 异步通道（提交→轮询→下载音频）；查不到参数表
   的普通 OpenAI 兼容接口改走 POST /audio/speech 同步合成。
   参数拼法与生视频同口径：只传模型声明了的——voice_id 用节点
   设置里的音色（必填又没填时去接口的音色列表取第一个顶上）、
   quality 取第一个可用档位（speech-2.8 的 turbo 当前不可用、
   会自动落到 hd）、format 优先 mp3，其余（语速 / 情绪 / 风格）
   不传、走模型默认。 */
interface ExtAudioParam {
  name: string;
  required: boolean;
  options: { value: string; unavailable: boolean }[];
}

async function extAudioModelSpec(
  cfg: ExtConfig,
): Promise<{ type: string; params: ExtAudioParam[] } | null> {
  try {
    const res = await extFetch(
      `${cfg.baseUrl}/skills/models/${encodeURIComponent(cfg.model)}`,
      cfg.apiKey,
      { method: "GET" },
      30_000,
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      type?: unknown;
      params?: {
        name?: unknown;
        required?: unknown;
        options?: { value?: unknown; currently_unavailable?: unknown }[];
      }[];
    };
    const params: ExtAudioParam[] = [];
    for (const p of data.params ?? []) {
      if (typeof p.name !== "string" || !p.name) continue;
      const options: { value: string; unavailable: boolean }[] = [];
      for (const o of p.options ?? []) {
        const v = o?.value;
        if (typeof v === "string" && v)
          options.push({ value: v, unavailable: o?.currently_unavailable === true });
        else if (typeof v === "number")
          options.push({ value: String(v), unavailable: o?.currently_unavailable === true });
      }
      params.push({ name: p.name, required: p.required === true, options });
    }
    return { type: typeof data.type === "string" ? data.type : "", params };
  } catch {
    return null;
  }
}

/* 在接口返回的音色列表 JSON 里递归找第一个 voice_id（各家包装
   层级不一，data / voices / list 都认）。 */
function findVoiceIdInJson(v: unknown, depth: number): string {
  if (depth > 6 || v == null) return "";
  if (Array.isArray(v)) {
    for (const item of v) {
      const r = findVoiceIdInJson(item, depth + 1);
      if (r) return r;
    }
    return "";
  }
  if (typeof v === "object") {
    const rec = v as Record<string, unknown>;
    const direct = rec["voice_id"];
    if (typeof direct === "string" && direct) return direct;
    for (const key of Object.keys(rec)) {
      const r = findVoiceIdInJson(rec[key], depth + 1);
      if (r) return r;
    }
  }
  return "";
}

async function extFirstVoiceId(cfg: ExtConfig): Promise<string> {
  try {
    const res = await extFetch(
      `${cfg.baseUrl}/skills/voices?model=${encodeURIComponent(cfg.model)}`,
      cfg.apiKey,
      { method: "GET" },
      30_000,
    );
    if (!res.ok) return "";
    return findVoiceIdInJson(await res.json(), 0);
  } catch {
    return "";
  }
}

/* 下载配音成品：不带 Authorization（同成片下载的理由），mime 取
   响应头、缺省 audio/mpeg。 */
async function downloadExtResultAudio(
  url: string,
): Promise<{ bytes: Uint8Array; mime: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 180_000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) {
      throw new Error(`配音已生成，但下载音频失败：HTTP ${res.status}`);
    }
    const mime =
      res.headers.get("content-type")?.split(";")[0]?.trim() || "audio/mpeg";
    return { bytes: new Uint8Array(await res.arrayBuffer()), mime };
  } finally {
    clearTimeout(timer);
  }
}

async function extMediaGenerateAudio(
  cfg: ExtConfig,
  spec: { type: string; params: ExtAudioParam[] },
  text: string,
  voiceId: string,
): Promise<{ bytes: Uint8Array; mime: string; voiceUsed: string }> {
  const params: Record<string, unknown> = {};
  let voiceUsed = voiceId;
  for (const p of spec.params) {
    if (p.name === "prompt") continue;
    if (p.name === "voice_id") {
      if (voiceUsed) {
        params["voice_id"] = voiceUsed;
      } else if (p.required) {
        voiceUsed = await extFirstVoiceId(cfg);
        if (voiceUsed) {
          params["voice_id"] = voiceUsed;
        } else {
          throw new Error(
            `模型「${cfg.model}」必须指定音色（voice_id），但接口的音色列表没取到可用音色。请在音频节点的「音色」里填一个该模型的 voice_id（可用音色可查接口的 GET /skills/voices?model=${cfg.model}）。`,
          );
        }
      }
      continue;
    }
    if (p.name === "quality") {
      const opt = p.options.find((o) => !o.unavailable) ?? p.options[0];
      if (opt) params["quality"] = opt.value;
      continue;
    }
    if (p.name === "format") {
      const opt = p.options.find((o) => o.value === "mp3") ?? p.options[0];
      if (opt) params["format"] = opt.value;
      continue;
    }
    /* 其余参数（语速、情绪、风格等）不传，走模型默认。 */
  }
  const taskId = await extMediaSubmitTask(cfg, text, params);
  const deadline = Date.now() + 300_000;
  let lastPollError = "";
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 4_000));
    let st: ExtMediaTaskStatus;
    try {
      st = await extMediaTaskStatus(cfg, taskId);
    } catch (e) {
      lastPollError = e instanceof Error ? e.message : String(e);
      continue;
    }
    if (st.state === "failed" || (st.is_final === true && st.state !== "success")) {
      const detail = extMediaFailureDetail(st);
      throw new Error(
        `外部配音任务失败（task_id ${taskId}）${detail ? `：${detail}` : ""}`,
      );
    }
    if (st.is_final === true && st.state === "success") {
      const url = extMediaResultUrl(st);
      if (!url) {
        throw new Error(
          `外部配音任务显示成功，但没带回音频地址（task_id ${taskId}）`,
        );
      }
      const out = await downloadExtResultAudio(url);
      return { ...out, voiceUsed };
    }
  }
  throw new Error(
    `外部配音任务等了 5 分钟还没出声（task_id ${taskId}）。任务可能仍在接口那边继续跑，先别重复点生成，以免重复扣费${lastPollError ? `；期间最后一次查询状态失败：${lastPollError}` : ""}`,
  );
}

/* 普通 OpenAI 兼容接口的同步语音合成：POST /audio/speech，
   响应体直接就是音频字节。 */
async function extSpeechOpenAi(
  cfg: ExtConfig,
  text: string,
  voiceId: string,
): Promise<{ bytes: Uint8Array; mime: string }> {
  const res = await extFetch(
    `${cfg.baseUrl}/audio/speech`,
    cfg.apiKey,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.model,
        input: text,
        ...(voiceId ? { voice: voiceId } : {}),
        response_format: "mp3",
      }),
    },
    180_000,
  );
  if (!res.ok) throw new Error(await extHttpErrorText(res));
  const mime = res.headers.get("content-type")?.split(";")[0]?.trim() || "";
  if (!mime.startsWith("audio/")) {
    const t = await res.text().catch(() => "");
    throw new Error(
      `外部接口（/audio/speech）返回的不是音频（Content-Type ${mime || "未知"}）${t ? `：${t.slice(0, 200)}` : ""}`,
    );
  }
  return { bytes: new Uint8Array(await res.arrayBuffer()), mime };
}

/* 外部生视频（2026-11-24 晚按使用者要求接通）：与生图同走网关的
   异步媒体通道——POST {base}/media/generate 提交、GET
   {base}/skills/task-status 轮询、success 后从 result_url 下载
   成片（不带 Key）。形状已拿使用者已存的 lk888 通道查证：
   minimax-h3 的参数表（GET /skills/models/minimax-h3）确认它是
   type=video，必填 duration（"4".."15" 的字符串档位）与
   resolution（768P/1080P/2K/4K），可选 aspect_ratio 与 mode
   （shouweizhen 首尾帧 / cankaosheng 参考生）。
   与生图不同，视频任务动辄几分钟，不能在一次动作调用里同步等
   完：jjGenerateVideo 只提交、把 task_id 存进节点设置
   （extTaskId），之后 jjGetProject 在客户端轮询项目时顺带推进
   （advanceExtVideoNode，两次查状态至少间隔 4 秒），success 就
   在那次读取里把成片下载存好、节点落 done。参数按模型自己的
   参数表拼：只传它声明了的参数、取值从它的选项里挑；参数表
   读不到时按 minimax-h3 的形状兜底，提交失败的原因如实写回
   节点。参考图以 data: 内联传入：支持首尾帧的走 images（最多
   2 张，首帧 / 尾帧），只支持参考生的走 image_url；参考视频
   要公网直链、服务端给不出，只把文字清单拼进提示词并在节点
   上如实标注。 */
interface ExtMediaTaskStatus {
  state?: unknown;
  is_final?: unknown;
  result_url?: unknown;
  result_urls?: unknown;
  error?: unknown;
  status?: unknown;
}

/* 提交一个 /media/generate 任务，返回 task_id（字符串化）。信封
   口径与生图提交完全一致：HTTP 200 也可能包着 code 4xx，必须
   按 body 的 code 判成败。 */
async function extMediaSubmitTask(
  cfg: ExtConfig,
  prompt: string,
  params: Record<string, unknown>,
): Promise<string> {
  const submitRes = await extFetch(
    `${cfg.baseUrl}/media/generate`,
    cfg.apiKey,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: cfg.model, prompt, params }),
    },
    120_000,
  );
  const submitText = await submitRes.text();
  let envelope: {
    code?: unknown;
    msg?: unknown;
    data?: { task_id?: unknown; ["详情"]?: unknown };
  } = {};
  try {
    envelope = JSON.parse(submitText) as typeof envelope;
  } catch {
    envelope = {};
  }
  if (typeof envelope.code === "number") {
    if (envelope.code !== 200) {
      const msg =
        typeof envelope.msg === "string" && envelope.msg
          ? envelope.msg
          : `code ${envelope.code}`;
      const detail =
        typeof envelope.data?.["详情"] === "string"
          ? (envelope.data["详情"] as string)
          : "";
      throw new Error(
        `外部接口（/media/generate）没有受理任务：${msg}${detail ? `（${detail.slice(0, 200)}）` : ""}`,
      );
    }
  } else if (!submitRes.ok) {
    throw new Error(
      `外部接口（/media/generate）返回 HTTP ${submitRes.status}：${submitText.slice(0, 200)}`,
    );
  }
  const taskId = envelope.data?.task_id;
  if (typeof taskId !== "number" && typeof taskId !== "string") {
    throw new Error(
      "外部接口（/media/generate）受理了任务，但没带回 task_id，无法查询结果",
    );
  }
  return String(taskId);
}

/* 查一次任务状态（裸对象、无信封，与生图轮询同一端点）。 */
async function extMediaTaskStatus(
  cfg: ExtConfig,
  taskId: string,
): Promise<ExtMediaTaskStatus> {
  const stRes = await extFetch(
    `${cfg.baseUrl}/skills/task-status?task_id=${encodeURIComponent(taskId)}`,
    cfg.apiKey,
    { method: "GET" },
    30_000,
  );
  if (!stRes.ok) throw new Error(await extHttpErrorText(stRes));
  return (await stRes.json()) as ExtMediaTaskStatus;
}

function extMediaResultUrl(st: ExtMediaTaskStatus): string {
  const urls = Array.isArray(st.result_urls) ? st.result_urls : [];
  const first = urls[0];
  if (typeof first === "string" && first) return first;
  return typeof st.result_url === "string" ? st.result_url : "";
}

function extMediaFailureDetail(st: ExtMediaTaskStatus): string {
  if (typeof st.error === "string" && st.error) return st.error;
  if (st.error && typeof st.error === "object")
    return JSON.stringify(st.error).slice(0, 200);
  return typeof st.status === "string" ? st.status : "";
}

/* 硅基流动生视频（2026-12-31 按使用者要求适配）：生视频通道的
   接口地址是 api.siliconflow.cn（海外站 api.siliconflow.com 同形）
   时，不走 lk888 的 /media/generate，改走硅基流动官方异步接口——
   POST {base}/video/submit 提交（model / prompt / duration 5–15 秒
   / resolution 480p|768p / ratio / images[{url,role}]，字段以官方
   文档 api-docs.siliconflow.cn 的「创建视频生成请求」为准），回
   requestId；再 POST {base}/video/status 带 {requestId} 轮询，
   status 四态 InQueue / InProgress / Succeed / Failed，成功从
   results.videos[0].url 取成片（链接有效期短，查到立刻下载落
   节点），失败原因在 reason。参考图以 data: 内联当首帧 / 尾帧
   （最多 2 张）；接口若拒收 data: 形式，真实错误如实写回节点。
   提交时把 extProvider=siliconflow 存进节点设置，轮询按它路由，
   中途改通道地址也不会把任务查错接口。 */
function isSiliconFlowBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "api.siliconflow.cn" || host === "api.siliconflow.com";
  } catch {
    return false;
  }
}

const SILICONFLOW_VIDEO_RATIOS = ["1:1", "3:4", "4:3", "9:16", "16:9", "21:9"];

async function siliconFlowVideoSubmit(
  cfg: ExtConfig,
  prompt: string,
  aspect: string,
  durationRaw: string,
  refs: { dataBase64: string; mimeType: string }[],
): Promise<{ taskId: string; usedRefs: number; durationSec: number; ratio: string }> {
  const durationSec = Math.min(
    15,
    Math.max(5, Number.parseInt(durationRaw, 10) || 5),
  );
  const ratio = SILICONFLOW_VIDEO_RATIOS.includes(aspect) ? aspect : "16:9";
  const images = refs.slice(0, 2).map((r, i) => ({
    url: `data:${r.mimeType};base64,${r.dataBase64}`,
    role: i === 0 ? "first_frame" : "last_frame",
  }));
  const res = await extFetch(
    `${cfg.baseUrl}/video/submit`,
    cfg.apiKey,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.model,
        prompt,
        duration: durationSec,
        resolution: "768p",
        ratio,
        ...(images.length > 0 ? { images } : {}),
      }),
    },
    60_000,
  );
  const text = await res.text();
  let parsed: { requestId?: unknown; message?: unknown; code?: unknown } = {};
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    parsed = {};
  }
  const requestId =
    typeof parsed.requestId === "string" && parsed.requestId
      ? parsed.requestId
      : "";
  if (!res.ok || !requestId) {
    const detail =
      typeof parsed.message === "string" && parsed.message
        ? parsed.message
        : text.slice(0, 200);
    throw new Error(
      `硅基流动（/video/submit）没有受理任务（HTTP ${res.status}）：${detail}`,
    );
  }
  return { taskId: requestId, usedRefs: images.length, durationSec, ratio };
}

/* 查一次硅基流动任务状态，归一成与 /media/generate 相同的形状，
   advanceExtVideoNode 的落盘 / 判失败逻辑两条通道共用。 */
async function siliconFlowVideoStatus(
  cfg: ExtConfig,
  taskId: string,
): Promise<ExtMediaTaskStatus> {
  const res = await extFetch(
    `${cfg.baseUrl}/video/status`,
    cfg.apiKey,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: taskId }),
    },
    30_000,
  );
  if (!res.ok) throw new Error(await extHttpErrorText(res));
  const data = (await res.json()) as {
    status?: unknown;
    reason?: unknown;
    results?: { videos?: { url?: unknown }[] };
  };
  if (data.status === "Succeed") {
    const url = data.results?.videos?.[0]?.url;
    return {
      state: "success",
      is_final: true,
      result_url: typeof url === "string" ? url : "",
    };
  }
  if (data.status === "Failed") {
    return {
      state: "failed",
      is_final: true,
      error:
        typeof data.reason === "string" && data.reason
          ? data.reason
          : "硅基流动任务失败（接口没给原因）",
    };
  }
  return { state: "running", is_final: false };
}

/* 下载成片：不带 Authorization（url 是第三方 CDN，不能把使用者
   的 Key 发给它），mime 取响应头、缺省 video/mp4。视频比图片大
   得多，超时给到 5 分钟。 */
async function downloadExtResultVideo(
  url: string,
): Promise<{ bytes: Uint8Array; mime: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 300_000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) {
      throw new Error(`片已生成，但下载成片失败：HTTP ${res.status}`);
    }
    const mime =
      res.headers.get("content-type")?.split(";")[0]?.trim() || "video/mp4";
    return { bytes: new Uint8Array(await res.arrayBuffer()), mime };
  } finally {
    clearTimeout(timer);
  }
}

/* 读模型自己的参数表（GET /skills/models/{model}）：只取每个参数
   的名字与选项值。读不到（接口没这个端点、报错、形状不对）返回
   空表，拼参时按 minimax-h3 的形状兜底。 */
interface ExtVideoParamSpec {
  name: string;
  options: string[];
}

async function extVideoModelSpec(
  cfg: ExtConfig,
): Promise<ExtVideoParamSpec[]> {
  try {
    const res = await extFetch(
      `${cfg.baseUrl}/skills/models/${encodeURIComponent(cfg.model)}`,
      cfg.apiKey,
      { method: "GET" },
      30_000,
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      params?: { name?: unknown; options?: { value?: unknown }[] }[];
    };
    const out: ExtVideoParamSpec[] = [];
    for (const p of data.params ?? []) {
      if (typeof p.name !== "string" || !p.name) continue;
      const options: string[] = [];
      for (const o of p.options ?? []) {
        const v = o?.value;
        if (typeof v === "string" && v) options.push(v);
        else if (typeof v === "number") options.push(String(v));
      }
      out.push({ name: p.name, options });
    }
    return out;
  } catch {
    return [];
  }
}

/* 按参数表拼 /media/generate 的 params：只传模型声明了的参数，
   取值从它的选项里挑——duration 取与节点时长最接近的档位、
   aspect_ratio 节点画幅在选项里就用它、否则退 adaptive、
   resolution 优先 768P（与画布视频惯常的 720p 一档、也最省）。
   参考图：支持首尾帧（mode 有 shouweizhen 且有 images）走
   images（最多 2 张）；否则支持 image_url 就走参考生。 */
function buildExtVideoParams(
  spec: ExtVideoParamSpec[],
  aspect: string,
  durationRaw: string,
  refs: { dataBase64: string; mimeType: string }[],
): { params: Record<string, unknown>; usedRefs: number; refMode: string } {
  const known = [
    "duration",
    "aspect_ratio",
    "resolution",
    "mode",
    "images",
    "image_url",
  ];
  const has = (n: string): boolean =>
    spec.length === 0 ? known.includes(n) : spec.some((p) => p.name === n);
  const opts = (n: string): string[] =>
    spec.find((p) => p.name === n)?.options ?? [];
  const params: Record<string, unknown> = {};
  const wantSec = Math.min(
    15,
    Math.max(4, Number.parseInt(durationRaw, 10) || 5),
  );
  if (has("duration")) {
    const o = opts("duration")
      .map((v) => ({ raw: v, num: Number.parseInt(v, 10) }))
      .filter((x) => Number.isFinite(x.num));
    if (o.length > 0) {
      let best = o[0] as { raw: string; num: number };
      for (const cand of o) {
        if (Math.abs(cand.num - wantSec) < Math.abs(best.num - wantSec))
          best = cand;
      }
      params["duration"] = best.raw;
    } else {
      params["duration"] = String(wantSec);
    }
  }
  if (has("aspect_ratio")) {
    const o = opts("aspect_ratio");
    if (o.length === 0 || o.includes(aspect)) params["aspect_ratio"] = aspect;
    else if (o.includes("adaptive")) params["aspect_ratio"] = "adaptive";
  }
  if (has("resolution")) {
    const o = opts("resolution");
    if (o.length === 0) params["resolution"] = "768P";
    else
      params["resolution"] =
        o.find((v) => ["768P", "720P", "540P"].includes(v)) ?? o[0];
  }
  let usedRefs = 0;
  let refMode = "";
  if (refs.length > 0) {
    const dataUris = refs.map(
      (r) => `data:${r.mimeType};base64,${r.dataBase64}`,
    );
    const modeOpts = opts("mode");
    if (
      has("images") &&
      (!has("mode") || modeOpts.length === 0 || modeOpts.includes("shouweizhen"))
    ) {
      if (has("mode") && modeOpts.includes("shouweizhen"))
        params["mode"] = "shouweizhen";
      params["images"] = dataUris.slice(0, 2);
      usedRefs = Math.min(2, dataUris.length);
      refMode = "首尾帧";
    } else if (has("image_url")) {
      if (has("mode") && modeOpts.includes("cankaosheng"))
        params["mode"] = "cankaosheng";
      params["image_url"] = dataUris.slice(0, 9);
      usedRefs = Math.min(9, dataUris.length);
      refMode = "参考图";
    }
  }
  return { params, usedRefs, refMode };
}

/* 把一个进行中的外部视频任务往前推一步（jjGetProject 每次读取
   时调用）：到点了就查一次状态，success 就在这次读取里把成片
   下载存好、节点落 done，failed 落 error，还在跑就原样返回。
   先查状态、后判超时——任务早已成功、只是使用者一直没打开项
   目时，第一眼读到就该把成片收回来，不能先判超时把片丢了。 */
async function advanceExtVideoNode(
  ctx: Ctx,
  db: DB,
  row: NodeRow,
): Promise<NodeRow> {
  const settings = parseSettings(row);
  const taskId = settings["extTaskId"];
  if (!taskId) return row;
  const startedAt = Number(settings["genStartedAt"] ?? 0);
  const lastPoll = Number(settings["extPollAt"] ?? 0);
  if (Date.now() - lastPoll < 4_000) return row;
  const failWith = async (note: string): Promise<NodeRow> => {
    const next: Record<string, string> = { ...settings };
    delete next["extTaskId"];
    delete next["extPollAt"];
    delete next["extDoneNote"];
    delete next["extStartNote"];
    delete next["extProvider"];
    await db
      .update(schema.jjNodes)
      .set({
        status: "error",
        statusNote: note,
        settingsJson: JSON.stringify(next),
      })
      .where(eq(schema.jjNodes.id, row.id));
    return {
      ...row,
      status: "error" as const,
      statusNote: note,
      settingsJson: JSON.stringify(next),
    };
  };
  // 先把本次查询时间记下，免得并发读取一起去查同一个任务。
  await db
    .update(schema.jjNodes)
    .set({
      settingsJson: JSON.stringify({
        ...settings,
        extPollAt: String(Date.now()),
      }),
    })
    .where(eq(schema.jjNodes.id, row.id));
  const cfgRaw = await extConfig(db, "video");
  const pickedModel = (settings["extModel"] ?? "").trim();
  const cfg = pickedModel ? { ...cfgRaw, model: pickedModel } : cfgRaw;
  if (extMissingFields(cfg).length > 0) {
    return failWith(
      `生成失败：${extNotConfiguredError("video", cfg).message}`,
    );
  }
  let st: ExtMediaTaskStatus;
  try {
    // 提交时存了 extProvider 就按它查；旧任务没存时按当前通道地址猜。
    const provider =
      settings["extProvider"] ??
      (isSiliconFlowBaseUrl(cfg.baseUrl) ? "siliconflow" : "media");
    st =
      provider === "siliconflow"
        ? await siliconFlowVideoStatus(cfg, taskId)
        : await extMediaTaskStatus(cfg, taskId);
  } catch {
    // 单次查询失败不判死刑：任务可能还在跑，下一次读取再查。
    if (startedAt && Date.now() - startedAt > EXT_VIDEO_STUCK_MS) {
      return failWith(
        `生成超时：外部视频任务（task_id ${taskId}）超过 15 分钟没查到结果，已自动结束，可以重新生成`,
      );
    }
    return row;
  }
  if (st.state === "failed" || (st.is_final === true && st.state !== "success")) {
    const detail = extMediaFailureDetail(st);
    return failWith(
      `生成失败：外部视频任务失败（task_id ${taskId}）${detail ? `：${detail}` : ""}`,
    );
  }
  if (st.is_final === true && st.state === "success") {
    const url = extMediaResultUrl(st);
    if (!url) {
      return failWith(
        `生成失败：外部视频任务显示成功，但没带回成片地址（task_id ${taskId}）`,
      );
    }
    let out: { bytes: Uint8Array; mime: string };
    try {
      out = await downloadExtResultVideo(url);
    } catch (e) {
      return failWith(
        `生成失败：${e instanceof Error ? e.message : String(e)}（task_id ${taskId}）`,
      );
    }
    if (out.bytes.length === 0) {
      return failWith("生成失败：外部接口带回的成片是空的（0 字节）");
    }
    // 落盘前再读一次节点：期间被重新生成（换了任务）就别用旧成
    // 片盖掉新任务的状态，刚下载的这份直接丢弃。
    const fresh = await getNode(db, row.id);
    if (!fresh || parseSettings(fresh)["extTaskId"] !== taskId) {
      return fresh ?? row;
    }
    const key = `videos/node-${row.id}-${Date.now()}`;
    await ctx.blobs.put(key, out.bytes, { contentType: out.mime });
    const res = probeMp4Resolution(out.bytes);
    const noteParts: string[] = [];
    const startNote = settings["extStartNote"] ?? "";
    const doneNote = settings["extDoneNote"] ?? "";
    if (startNote) noteParts.push(startNote);
    if (doneNote) noteParts.push(doneNote);
    if (res && Math.min(res.width, res.height) < VIDEO_LOW_RES_SHORT_SIDE) {
      noteParts.push(
        `本次成片分辨率低（实测 ${res.width}×${res.height}），画面会偏糊，可重试`,
      );
    }
    const next: Record<string, string> = { ...parseSettings(fresh) };
    delete next["extTaskId"];
    delete next["extPollAt"];
    delete next["extDoneNote"];
    delete next["extStartNote"];
    delete next["extProvider"];
    if (res) {
      next["videoWidth"] = String(res.width);
      next["videoHeight"] = String(res.height);
    }
    await db
      .update(schema.jjNodes)
      .set({
        blobKey: key,
        mimeType: out.mime,
        status: "done",
        statusNote: noteParts.join("；"),
        settingsJson: JSON.stringify(next),
        genSeconds: startedAt
          ? Math.round((Date.now() - startedAt) / 100) / 10
          : fresh.genSeconds,
      })
      .where(eq(schema.jjNodes.id, row.id));
    const oldKey = fresh.blobKey;
    if (
      oldKey &&
      oldKey !== key &&
      !(await blobReferencedElsewhere(db, oldKey, row.id))
    ) {
      await ctx.blobs.delete(oldKey).catch(() => undefined);
    }
    ctx.invalidateQueries();
    const updated = await getNode(db, row.id);
    return updated ?? row;
  }
  // 还在跑：超过任务窗口仍没出片才判超时。
  if (startedAt && Date.now() - startedAt > EXT_VIDEO_STUCK_MS) {
    return failWith(
      `生成超时：外部视频任务（task_id ${taskId}）超过 15 分钟还没出片，已自动结束，可以重新生成；任务可能仍在接口那边继续跑，先别重复提交以免重复扣费`,
    );
  }
  return row;
}


/* ============ 第二批升级（2026-12-31）：Take 定版 / 角色锁定包 /
   批量队列+成本预估。只借鉴 BeatDesign Takes、InvokeAI 生成快照与
   队列状态机、OpenStudio Subject Lock、Toonflow 角色资产、ArcReel
   成本台账的设计，全部自研实现。 ============ */

type TakeRow = typeof schema.jjNodeTakes.$inferSelect;
type PackRow = typeof schema.jjCharacterPacks.$inferSelect;

function nodeModelLabel(node: NodeRow): string {
  const st = parseSettings(node);
  const model = (st["model"] ?? "").trim();
  if (model === "外部模型") return (st["extModel"] ?? "").trim() || "外部模型";
  return model;
}

/* 重新生成前把当前结果存为 Take（已有同键 Take 就不重复存）。存量
   节点的现有结果第一次走这里时即补档为 Take 1。上传素材同样存档，
   免得重新生成把原图弄丢。 */
async function archiveCurrentTake(db: DB, node: NodeRow): Promise<void> {
  if (!node.blobKey) return;
  const existing = await db
    .select({ id: schema.jjNodeTakes.id })
    .from(schema.jjNodeTakes)
    .where(eq(schema.jjNodeTakes.nodeId, node.id));
  const rows = await db
    .select()
    .from(schema.jjNodeTakes)
    .where(eq(schema.jjNodeTakes.nodeId, node.id));
  if (rows.some((t) => t.blobKey === node.blobKey)) return;
  void existing;
  await db.insert(schema.jjNodeTakes).values({
    nodeId: node.id,
    blobKey: node.blobKey,
    mimeType: node.mimeType,
    prompt: node.prompt,
    model: nodeModelLabel(node),
    note: node.statusNote.slice(0, 500),
    isFinal: 0,
  });
}

/* 列 Take 时确保当前主显示也有一行（存量结果视为 Take 1）：没有就
   补档，这样 Take 条里每一版都能切换/定版/删除，口径统一。 */
async function ensureCurrentTake(db: DB, node: NodeRow): Promise<TakeRow[]> {
  await archiveCurrentTake(db, node);
  return db
    .select()
    .from(schema.jjNodeTakes)
    .where(eq(schema.jjNodeTakes.nodeId, node.id))
    .orderBy(asc(schema.jjNodeTakes.id));
}

/* ---- 角色锁定包 ---- */

interface PackImage {
  blobKey: string;
  mime: string;
}

function parsePackImages(json: string): PackImage[] {
  try {
    const v: unknown = JSON.parse(json);
    if (!Array.isArray(v)) return [];
    return v
      .filter(
        (x): x is PackImage =>
          !!x &&
          typeof x === "object" &&
          typeof (x as PackImage).blobKey === "string" &&
          typeof (x as PackImage).mime === "string",
      )
      .slice(0, 8);
  } catch {
    return [];
  }
}

const PACK_LAYER_LABEL: [keyof PackRow, string][] = [
  ["face", "面部轮廓"],
  ["hair", "发型发色"],
  ["features", "五官"],
  ["body", "体型"],
  ["outfit", "服装主色"],
  ["signature", "标志物与气质"],
];

const PACK_REF_TYPE_LABEL: Record<string, string> = {
  face: "人脸参考（锁脸型与五官）",
  subject: "主体参考（锁整个人物形象）",
  style: "风格参考（锁画风与质感）",
};

/* 按锁定强度拼注入文本：弱只带标志物+服装主色，中带全部 6 层，
   强带全部 6 层+负面词并加重语气。空层跳过。 */
function characterLockText(pack: PackRow): string {
  const layers = PACK_LAYER_LABEL.filter(([k]) =>
    String(pack[k] ?? "").trim(),
  ).map(([k, label]) => `${label}：${String(pack[k]).trim()}`);
  const picked =
    pack.lockStrength === "weak"
      ? layers.filter(
          (l) => l.startsWith("标志物") || l.startsWith("服装主色"),
        )
      : layers;
  const head =
    pack.lockStrength === "strong"
      ? `【角色锁定·强】角色「${pack.name}」必须严格保持以下外观，不得改变：`
      : pack.lockStrength === "weak"
        ? `【角色参考·弱】角色「${pack.name}」参考以下特征：`
        : `【角色锁定】角色「${pack.name}」保持以下外观一致：`;
  const parts = [
    head,
    ...picked,
    `参考类型：${PACK_REF_TYPE_LABEL[pack.refType] ?? pack.refType}`,
  ];
  if (pack.lockStrength === "strong" && pack.negative.trim()) {
    parts.push(`禁止出现：${pack.negative.trim()}`);
  } else if (pack.negative.trim()) {
    parts.push(`避免：${pack.negative.trim()}`);
  }
  return parts.join("\n");
}

/* 生成节点连了角色包节点（settings.characterPackId）或提示词里
   @了角色名，就把这些角色包找出来。删除了的包自动跳过。 */
async function collectCharacterPacks(
  db: DB,
  node: NodeRow,
): Promise<PackRow[]> {
  const ids = new Set<number>();
  const ups = await upstreamNodes(db, node);
  for (const up of ups) {
    const pid = Number(parseSettings(up)["characterPackId"] ?? 0);
    if (pid > 0) ids.add(pid);
  }
  const all = await db.select().from(schema.jjCharacterPacks);
  const picked = new Map<number, PackRow>();
  for (const pack of all) {
    if (ids.has(pack.id)) picked.set(pack.id, pack);
    else if (pack.name && node.prompt.includes(`@${pack.name}`)) {
      picked.set(pack.id, pack);
    }
  }
  return [...picked.values()];
}

/* 把角色锁词拼进生成提示词，并返回快照标注（用了哪个角色包）。 */
async function withCharacterLocks(
  db: DB,
  node: NodeRow,
  prompt: string,
): Promise<{ prompt: string; packNames: string[] }> {
  const packs = await collectCharacterPacks(db, node);
  if (packs.length === 0) return { prompt, packNames: [] };
  const block = packs.map((pk) => characterLockText(pk)).join("\n\n");
  return {
    prompt: `${prompt}\n\n${block}`,
    packNames: packs.map((pk) => pk.name),
  };
}

/* ---- 批量队列与成本预估 ---- */

interface PriceRuleRow {
  id: number;
  modelPattern: string;
  unit: string;
  priceYuan: number;
  note: string;
}

/* 预置单价（使用者已接通道的已知口径，2026-12-31）：只在单价表
   为空时写一次，之后以使用者编辑为准，不覆盖。 */
const DEFAULT_PRICE_RULES: {
  modelPattern: string;
  unit: "per_image" | "per_kchar" | "per_second" | "free" | "quota";
  priceYuan: number;
  note: string;
}[] = [
  { modelPattern: "Kolors", unit: "free", priceYuan: 0, note: "硅基流动生图免费" },
  { modelPattern: "Z-Image-Turbo", unit: "per_image", priceYuan: 0.1, note: "硅基流动生图" },
  { modelPattern: "Qwen-Image", unit: "per_image", priceYuan: 0.3, note: "含 Edit 版，硅基流动生图" },
  { modelPattern: "CosyVoice", unit: "per_kchar", priceYuan: 0.05, note: "硅基流动配音，按台词字数" },
  { modelPattern: "MOSS-TTSD", unit: "per_kchar", priceYuan: 0.05, note: "硅基流动配音，按台词字数" },
  { modelPattern: "MiniMax-H3", unit: "per_second", priceYuan: 0.5, note: "硅基流动生视频，按节点时长" },
  { modelPattern: ":free", unit: "free", priceYuan: 0, note: "OpenRouter 免费模型" },
  { modelPattern: "openrouter/free", unit: "free", priceYuan: 0, note: "OpenRouter 免费路由" },
  { modelPattern: "Muse", unit: "quota", priceYuan: 0, note: "内置 Muse 通道，走 Muse 额度" },
];

async function loadPriceRules(db: DB): Promise<PriceRuleRow[]> {
  const rows = await db
    .select()
    .from(schema.jjPriceRules)
    .orderBy(asc(schema.jjPriceRules.id));
  if (rows.length > 0) return rows;
  for (const r of DEFAULT_PRICE_RULES) {
    await db.insert(schema.jjPriceRules).values(r);
  }
  return db
    .select()
    .from(schema.jjPriceRules)
    .orderBy(asc(schema.jjPriceRules.id));
}

interface BatchEstimateItem {
  nodeId: number;
  nodeTitle: string;
  kind: string;
  channel: string;
  model: string;
  estYuan: number;
  priceNote: string;
  skipReason: string;
}

async function estimateBatchNode(
  db: DB,
  node: NodeRow,
  rules: PriceRuleRow[],
): Promise<BatchEstimateItem> {
  const st = parseSettings(node);
  const modelSetting = (st["model"] ?? "").trim();
  let channel = "";
  let model = modelSetting;
  if (node.kind === "image") channel = "生图";
  else if (node.kind === "video") channel = "生视频";
  else if (node.kind === "audio") channel = "配音";
  else if (node.kind === "text") channel = "文本";
  if (modelSetting === "外部模型" || node.kind === "audio") {
    const ch: ExtChannel =
      node.kind === "image" ? "image" : node.kind === "video" ? "video" : "voice";
    const cfg = await extConfig(db, ch);
    model = (st["extModel"] ?? "").trim() || cfg.model || "外部模型（未配置）";
    channel = `外部${channel}`;
  }
  if (!model) {
    model =
      node.kind === "image"
        ? "Muse 图片"
        : node.kind === "video"
          ? "Muse Video"
          : "Muse";
  }
  const base: BatchEstimateItem = {
    nodeId: node.id,
    nodeTitle: node.title.trim() || `节点 ${node.id}`,
    kind: node.kind,
    channel,
    model,
    estYuan: 0,
    priceNote: "",
    skipReason: "",
  };
  if (node.kind === "stage3d") {
    return { ...base, skipReason: "导演台节点不参加批量生成" };
  }
  if (node.status === "generating") {
    return { ...base, skipReason: "正在生成中" };
  }
  if (node.kind !== "audio" && !node.prompt.trim()) {
    return { ...base, skipReason: "还没写提示词" };
  }
  const rule = rules.find((r) =>
    model.toLowerCase().includes(r.modelPattern.toLowerCase()),
  );
  if (!rule) {
    return {
      ...base,
      priceNote: "单价表里没有这个模型，按 ¥0 预估，实际以服务商账单为准",
    };
  }
  if (rule.unit === "free") {
    return { ...base, priceNote: `免费（${rule.note}）` };
  }
  if (rule.unit === "quota") {
    return { ...base, priceNote: "走 Muse 额度，不计元" };
  }
  if (rule.unit === "per_image") {
    return {
      ...base,
      estYuan: rule.priceYuan,
      priceNote: `¥${rule.priceYuan}/张`,
    };
  }
  if (rule.unit === "per_second") {
    const sec = Math.min(
      15,
      Math.max(1, Number.parseInt(st["duration"] ?? "5", 10) || 5),
    );
    return {
      ...base,
      estYuan: Math.round(rule.priceYuan * sec * 100) / 100,
      priceNote: `¥${rule.priceYuan}/秒 × ${sec} 秒`,
    };
  }
  // per_kchar：台词字数取提示词，留空时取连入文本（与配音口径一致）
  let chars = node.prompt.trim().length;
  if (chars === 0) {
    const ups = await upstreamNodes(db, node);
    const t = ups.find((u) => u.kind === "text");
    chars = (t?.content || t?.prompt || "").trim().length;
  }
  if (chars === 0) return { ...base, skipReason: "没有要念的文本" };
  return {
    ...base,
    estYuan: Math.round(rule.priceYuan * (chars / 1000) * 100) / 100,
    priceNote: `¥${rule.priceYuan}/千字符 × ${chars} 字`,
  };
}

const jinjieActions = {
  jjListProjects: defineAction({
    description: "Lists all projects (excluding soft-deleted ones), most recently opened first.",
    request: z.object({}),
    response: z.object({
      projects: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          createdAt: z.string(),
          nodeCount: z.number(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjProjects)
        .where(isNull(schema.jjProjects.deletedAt))
        .orderBy(desc(schema.jjProjects.lastOpenedAt));
      const allNodes = await db
        .select({ projectId: schema.jjNodes.projectId })
        .from(schema.jjNodes);
      const counts = new Map<number, number>();
      for (const n of allNodes) {
        counts.set(n.projectId, (counts.get(n.projectId) ?? 0) + 1);
      }
      return {
        projects: rows.map((r) => ({
          id: r.id,
          name: r.name,
          createdAt: r.createdAt.toISOString(),
          nodeCount: counts.get(r.id) ?? 0,
        })),
      };
    },
  }),

  jjCreateProject: defineAction({
    description: "Creates a project; an empty name becomes 未命名项目.",
    request: z.object({ name: z.string().max(60).default("") }),
    response: z.object({ id: z.number(), name: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const name = args.name.trim() || "未命名项目";
      const inserted = await db
        .insert(schema.jjProjects)
        .values({ name })
        .returning({ id: schema.jjProjects.id });
      const row = inserted[0];
      if (!row) throw new Error("createProject: insert returned no rows");
      ctx.invalidateQueries();
      return { id: row.id, name };
    },
  }),

  jjRenameProject: defineAction({
    description: "Renames a project.",
    request: z.object({ id: z.number(), name: z.string().min(1).max(60) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // The request schema only enforces min(1) on the raw string; an
      // all-spaces name trims to "" and would blank the project's name.
      const name = args.name.trim();
      if (!name) throw new Error("项目名不能为空");
      await db
        .update(schema.jjProjects)
        .set({ name })
        .where(eq(schema.jjProjects.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjDeleteProject: defineAction({
    description: "Soft-deletes a project: it moves to the trash and can be restored; nodes, edges and media are kept.",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.jjProjects)
        .set({ deletedAt: new Date() })
        .where(eq(schema.jjProjects.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjListDeletedProjects: defineAction({
    description: "Lists soft-deleted projects in the trash, most recently deleted first.",
    request: z.object({}),
    response: z.object({
      projects: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          createdAt: z.string(),
          deletedAt: z.string(),
          nodeCount: z.number(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjProjects)
        .where(isNotNull(schema.jjProjects.deletedAt))
        .orderBy(desc(schema.jjProjects.deletedAt));
      const allNodes = await db
        .select({ projectId: schema.jjNodes.projectId })
        .from(schema.jjNodes);
      const counts = new Map<number, number>();
      for (const n of allNodes) {
        counts.set(n.projectId, (counts.get(n.projectId) ?? 0) + 1);
      }
      return {
        projects: rows.map((r) => ({
          id: r.id,
          name: r.name,
          createdAt: r.createdAt.toISOString(),
          deletedAt: (r.deletedAt ?? r.createdAt).toISOString(),
          nodeCount: counts.get(r.id) ?? 0,
        })),
      };
    },
  }),

  jjRestoreProject: defineAction({
    description: "Restores a soft-deleted project from the trash.",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.jjProjects)
        .set({ deletedAt: null })
        .where(eq(schema.jjProjects.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjPermanentlyDeleteProject: defineAction({
    description: "Permanently deletes a project together with its nodes, edges and media. Cannot be undone.",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const projectNodes = await db
        .select()
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.id));
      // Decide which media files become unreferenced BEFORE deleting any
      // rows (the sharer check reads the nodes table), but delete the files
      // only AFTER the rows are gone: a file deleted while its row still
      // exists leaves a node rendering broken media, while an orphaned
      // file left behind by a failed delete is harmless.
      const ownIds = new Set(projectNodes.map((n) => n.id));
      const orphanKeys: string[] = [];
      for (const n of projectNodes) {
        if (!n.blobKey) continue;
        const sharers = await db
          .select({ id: schema.jjNodes.id })
          .from(schema.jjNodes)
          .where(eq(schema.jjNodes.blobKey, n.blobKey));
        if (sharers.every((s) => ownIds.has(s.id))) {
          orphanKeys.push(n.blobKey);
        }
      }
      await db.delete(schema.jjEdges).where(eq(schema.jjEdges.projectId, args.id));
      await db.delete(schema.jjNodes).where(eq(schema.jjNodes.projectId, args.id));
      await db
        .delete(schema.jjProjects)
        .where(eq(schema.jjProjects.id, args.id));
      for (const key of orphanKeys) {
        await ctx.blobs.delete(key).catch(() => undefined);
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjExportProject: defineAction({
    description: "Exports one project (metadata, nodes, edges) as a JSON backup payload; the client embeds each node's media file bytes into the downloaded file so the backup survives deletion of this space.",
    request: z.object({ id: z.number() }),
    response: z.object({ filename: z.string(), json: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const projects = await db
        .select()
        .from(schema.jjProjects)
        .where(eq(schema.jjProjects.id, args.id))
        .limit(1);
      const project = projects[0];
      if (!project) throw new Error("项目不存在");
      const nodeRows = await db
        .select()
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.id))
        .orderBy(asc(schema.jjNodes.id));
      const edgeRows = await db
        .select()
        .from(schema.jjEdges)
        .where(eq(schema.jjEdges.projectId, args.id))
        .orderBy(asc(schema.jjEdges.id));
      const nodes: z.infer<typeof nodeShape>[] = [];
      for (const row of nodeRows) nodes.push(await nodeOut(ctx, row));
      const payload = {
        format: "九尾 项目导出 v2",
        exportedAt: new Date().toISOString(),
        note: "下载时浏览器会把每个节点的媒体文件本体以 base64 写入本文件的 media 字段（不只是 mediaUrl 链接），所以旧空间删除后仍可通过「导入备份」把项目、节点、连线与媒体完整恢复进新空间。警告：本动作直接返回的 JSON 里没有媒体文件本体（服务端读不到媒体字节，mediaEmbeddedInThisPayload=false），只有经页面「导出」按钮下载、由浏览器嵌入媒体后的文件才是完整备份；直接拿本动作的返回值当备份，删掉旧空间后媒体将无法恢复。",
        mediaEmbeddedInThisPayload: false,
        counts: { nodes: nodeRows.length, edges: edgeRows.length },
        project: {
          id: project.id,
          name: project.name,
          createdAt: project.createdAt.toISOString(),
          deleted: project.deletedAt != null,
        },
        nodes,
        edges: edgeRows.map((e) => ({
          id: e.id,
          fromNodeId: e.fromNodeId,
          toNodeId: e.toNodeId,
        })),
      };
      const safeName =
        project.name.replace(/[\\/:*?"<>|]/g, "_").trim() || "未命名项目";
      return {
        filename: `${safeName}-项目备份.json`,
        json: JSON.stringify(payload, null, 2),
      };
    },
  }),

  jjExportBackup: defineAction({
    description: "Exports ALL projects (including trashed ones) with nodes and edges as one full-backup payload for the delete-and-redeploy update flow; the client embeds media file bytes before download.",
    request: z.object({}),
    response: z.object({ filename: z.string(), json: z.string() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const projectRows = await db
        .select()
        .from(schema.jjProjects)
        .orderBy(asc(schema.jjProjects.id));
      const projects: unknown[] = [];
      let totalNodes = 0;
      let totalEdges = 0;
      for (const project of projectRows) {
        const nodeRows = await db
          .select()
          .from(schema.jjNodes)
          .where(eq(schema.jjNodes.projectId, project.id))
          .orderBy(asc(schema.jjNodes.id));
        const edgeRows = await db
          .select()
          .from(schema.jjEdges)
          .where(eq(schema.jjEdges.projectId, project.id))
          .orderBy(asc(schema.jjEdges.id));
        const nodes: z.infer<typeof nodeShape>[] = [];
        for (const row of nodeRows) nodes.push(await nodeOut(ctx, row));
        totalNodes += nodeRows.length;
        totalEdges += edgeRows.length;
        projects.push({
          project: {
            id: project.id,
            name: project.name,
            createdAt: project.createdAt.toISOString(),
            deleted: project.deletedAt != null,
          },
          nodes,
          edges: edgeRows.map((e) => ({
            id: e.id,
            fromNodeId: e.fromNodeId,
            toNodeId: e.toNodeId,
          })),
        });
      }
      const payload = {
        format: "九尾 全量备份 v2",
        exportedAt: new Date().toISOString(),
        note: "更新流程第 1 步的全量备份：含全部项目（含回收站中的）、节点、连线。下载时浏览器会把每个节点的媒体文件本体以 base64 写入 media 字段，不只是链接；删除旧空间后，在新空间用「导入备份」选本文件即可恢复。警告：本动作直接返回的 JSON 里没有媒体文件本体（服务端读不到媒体字节，mediaEmbeddedInThisPayload=false），只有经页面「导出全部备份（含媒体）」按钮下载、由浏览器嵌入媒体后的文件才是完整备份；直接拿本动作的返回值当备份，删掉旧空间后媒体将无法恢复。",
        mediaEmbeddedInThisPayload: false,
        counts: {
          projects: projectRows.length,
          nodes: totalNodes,
          edges: totalEdges,
        },
        projects,
      };
      return {
        filename: "九尾-全量备份.json",
        json: JSON.stringify(payload, null, 2),
      };
    },
  }),

  jjImportProject: defineAction({
    description: "Imports a backup file produced by exportProject or exportBackup (single-project or full backup), recreating projects, nodes, edges and media files in this space. Used to restore data after the delete-and-redeploy update.",
    request: z.object({ json: z.string().min(2).max(200_000_000) }),
    response: z.object({
      ok: z.literal(true),
      projectCount: z.number(),
      nodeCount: z.number(),
      edgeCount: z.number(),
      mediaRestored: z.number(),
      mediaMissing: z.number(),
      skippedProjects: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let parsed: unknown;
      try {
        parsed = JSON.parse(args.json);
      } catch {
        throw new Error("备份文件不是有效的 JSON，导入取消");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("备份文件格式不对，导入取消");
      }
      const root = parsed as Record<string, unknown>;
      // Accept both shapes: a full backup ({ projects: [...] }) and a
      // single-project export ({ project, nodes, edges }).
      const projectPayloads: unknown[] = Array.isArray(root["projects"])
        ? root["projects"]
        : [root];
      let projectCount = 0;
      let nodeCount = 0;
      let edgeCount = 0;
      let mediaRestored = 0;
      let mediaMissing = 0;
      let skippedProjects = 0;
      // Idempotency: a project whose content already exists in this
      // space (same backup imported before, or a retry after a partial
      // import) is skipped instead of duplicated. Fingerprints of
      // projects imported earlier in THIS call join the set too, so a
      // backup that itself lists the same project twice imports once.
      const known = await existingProjectFingerprints(db);
      for (const payload of projectPayloads) {
        const fp = payloadFingerprint(payload);
        if (fp != null && known.has(fp)) {
          skippedProjects += 1;
          continue;
        }
        const r = await importOneProject(ctx, db, payload);
        if (fp != null) known.add(fp);
        projectCount += 1;
        nodeCount += r.nodeCount;
        edgeCount += r.edgeCount;
        mediaRestored += r.mediaRestored;
        mediaMissing += r.mediaMissing;
      }
      ctx.invalidateQueries();
      return {
        ok: true as const,
        projectCount,
        nodeCount,
        edgeCount,
        mediaRestored,
        mediaMissing,
        skippedProjects,
      };
    },
  }),

  jjGetProject: defineAction({
    description: "Returns one project with all its nodes and edges for the canvas.",
    request: z.object({ id: z.number() }),
    response: z.object({
      project: z.object({ id: z.number(), name: z.string() }),
      nodes: z.array(nodeShape),
      edges: z.array(
        z.object({
          id: z.number(),
          fromNodeId: z.number(),
          toNodeId: z.number(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const projects = await db
        .select()
        .from(schema.jjProjects)
        .where(eq(schema.jjProjects.id, args.id))
        .limit(1);
      const project = projects[0];
      if (!project) throw new Error("项目不存在");
      if (project.deletedAt) throw new Error("项目已删除（在回收站中）");
      await db
        .update(schema.jjProjects)
        .set({ lastOpenedAt: new Date() })
        .where(eq(schema.jjProjects.id, args.id));
      const nodeRows = await db
        .select()
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.id))
        .orderBy(asc(schema.jjNodes.id));
      const edgeRows = await db
        .select()
        .from(schema.jjEdges)
        .where(eq(schema.jjEdges.projectId, args.id))
        .orderBy(asc(schema.jjEdges.id));
      const takeRowsAll = await db
        .select({
          nodeId: schema.jjNodeTakes.nodeId,
          isFinal: schema.jjNodeTakes.isFinal,
        })
        .from(schema.jjNodeTakes);
      const takeInfoByNode = new Map<
        number,
        { takeCount: number; hasFinalTake: boolean }
      >();
      for (const t of takeRowsAll) {
        const cur = takeInfoByNode.get(t.nodeId) ?? {
          takeCount: 0,
          hasFinalTake: false,
        };
        cur.takeCount += 1;
        if (t.isFinal === 1) cur.hasFinalTake = true;
        takeInfoByNode.set(t.nodeId, cur);
      }
      const nodes: z.infer<typeof nodeShape>[] = [];
      for (const row of nodeRows) {
        let r = row;
        // Nodes failed by an older build can carry the raw runtime
        // code "expected_return_action_missing" as their reason.
        // Rewrite it once, in place, to the clear text so reopening
        // the project no longer shows a bare code.
        if (
          r.status === "error" &&
          r.statusNote.includes("expected_return_action_missing")
        ) {
          const note = `生成失败：${humanizeTaskFailure(r.statusNote.replace(/^生成失败：/, ""))}`;
          await db
            .update(schema.jjNodes)
            .set({ statusNote: note })
            .where(eq(schema.jjNodes.id, r.id));
          r = { ...r, statusNote: note };
        }
        // A node whose generation never finishes (video task lost, or a
        // text/image generation interrupted mid-action) would sit in
        // "generating" forever — button locked, client polling endlessly.
        // Release long-stuck ones of ANY kind to a retryable error state.
        // A late video callback still lands afterwards:
        // jjCompleteVideoGeneration overwrites the state with the result.
        if (r.status === "generating") {
          const genSettings = parseSettings(r);
          const startedAt = Number(genSettings["genStartedAt"] ?? 0);
          let note: string | null = null;
          if (r.kind === "video" && genSettings["extTaskId"]) {
            // 外部视频任务没有后台任务可心跳：它活在使用者自家网关
            // 那边，靠每次读取顺带查状态推进（好了就把成片收回
            // 来），不走下面 Muse 通道的 5 分钟释放口径。
            r = await advanceExtVideoNode(ctx, db, r);
          } else if (r.kind === "video") {
            // Heartbeat first: if the background task already died, its
            // real reason (e.g. a content-filter refusal) goes on the
            // node verbatim instead of a generic timeout.
            const reason = await deadVideoTaskReason(
              ctx,
              genSettings["genTaskId"],
              startedAt,
            );
            if (reason) {
              note = `生成失败：${reason}`;
            } else if (
              !startedAt ||
              Date.now() - startedAt > VIDEO_STUCK_MS
            ) {
              note =
                "生成超时：视频任务长时间没有回传结果，已自动结束，可以重新生成";
            }
          } else if (!startedAt || Date.now() - startedAt > GEN_STUCK_MS) {
            note =
              "生成超时：长时间没有收到结果，已自动结束，可以重新生成";
          }
          if (note) {
            await db
              .update(schema.jjNodes)
              .set({ status: "error", statusNote: note })
              .where(eq(schema.jjNodes.id, r.id));
            r = { ...r, status: "error", statusNote: note };
          }
        }
        nodes.push(
          await nodeOut(
            ctx,
            r,
            takeInfoByNode.get(r.id) ?? { takeCount: 0, hasFinalTake: false },
          ),
        );
      }
      return {
        project: { id: project.id, name: project.name },
        nodes,
        edges: edgeRows.map((e) => ({
          id: e.id,
          fromNodeId: e.fromNodeId,
          toNodeId: e.toNodeId,
        })),
      };
    },
  }),

  jjCreateNode: defineAction({
    description: "Creates a text, image, video, audio or 3D director's-desk (stage3d) node on a project's canvas (audio nodes are reference-only, never generated; a stage3d node is born with a completely blank desk scene in its content).",
    request: z.object({
      projectId: z.number(),
      kind: z.enum(["text", "image", "video", "audio", "stage3d"]),
      x: z.number(),
      y: z.number(),
    }),
    response: z.object({ node: nodeShape }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const projectRows = await db
        .select()
        .from(schema.jjProjects)
        .where(eq(schema.jjProjects.id, args.projectId))
        .limit(1);
      const projectRow = projectRows[0];
      if (!projectRow) throw new Error("项目不存在");
      if (projectRow.deletedAt) throw new Error("项目已删除（在回收站中）");
      const siblings = await db
        .select({ z: schema.jjNodes.z })
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.projectId));
      const maxZ = siblings.reduce((m, s) => Math.max(m, s.z), 0);
      const settings =
        args.kind === "video"
          ? { aspect: "16:9", duration: "5s", model: "Muse Video" }
          : args.kind === "image"
            ? { aspect: "16:9", model: "Muse 图片" }
            : {};
      const isDesk = args.kind === "stage3d";
      const inserted = await db
        .insert(schema.jjNodes)
        .values({
          projectId: args.projectId,
          kind: args.kind,
          x: args.x,
          y: args.y,
          /* Desk nodes are born at the main canvas's desk-node
             footprint so the 3D stage has room to work in. */
          w: isDesk ? 380 : 300,
          h: isDesk ? 320 : 200,
          z: maxZ + 1,
          title: isDesk ? "导演台" : "",
          content: isDesk ? JJ_BLANK_SCENE_JSON : "",
          settingsJson: JSON.stringify(settings),
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("createNode: insert returned no rows");
      ctx.invalidateQueries();
      return { node: await nodeOut(ctx, row) };
    },
  }),

  jjUpdateNode: defineAction({
    description: "Updates a node's position, size, title, prompt, body text or settings.",
    request: z.object({
      id: z.number(),
      x: z.number().optional(),
      y: z.number().optional(),
      w: z.number().optional(),
      h: z.number().optional(),
      /* Node text has NO length cap (所有节点的文字
         输入都没有字数限制，想写多长就写多长). */
      title: z.string().optional(),
      prompt: z.string().optional(),
      /* 200k: a desk node's content is its whole stage scene as
         JSON (actors / props / cameras / lights / timeline), which
         outgrows the 20k text-body cap once a scene fills up. */
      content: z.string().optional(),
      settingsJson: z.string().max(2000).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const { id, ...patch } = args;
      if (Object.keys(patch).length > 0) {
        await db
          .update(schema.jjNodes)
          .set(patch)
          .where(eq(schema.jjNodes.id, id));
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjDeleteNode: defineAction({
    description: "Deletes a node, its media and every edge touching it.",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.id);
      const touching = await db
        .select()
        .from(schema.jjEdges)
        .where(eq(schema.jjEdges.projectId, node?.projectId ?? -1));
      for (const e of touching) {
        if (e.fromNodeId === args.id || e.toNodeId === args.id) {
          await db.delete(schema.jjEdges).where(eq(schema.jjEdges.id, e.id));
        }
      }
      await db
        .delete(schema.jjNodeTakes)
        .where(eq(schema.jjNodeTakes.nodeId, args.id));
      await db.delete(schema.jjNodes).where(eq(schema.jjNodes.id, args.id));
      // Delete the media file only AFTER the row is gone: if the file
      // delete failed first, the surviving node would point at a missing
      // file and render broken. An orphaned file is the harmless failure.
      if (
        node?.blobKey &&
        !(await blobReferencedElsewhere(db, node.blobKey, node.id))
      ) {
        await ctx.blobs.delete(node.blobKey).catch(() => undefined);
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjDuplicateNode: defineAction({
    description: "Duplicates a node beside the original, copying its content, settings, media and connections.",
    request: z.object({ id: z.number() }),
    response: z.object({ node: nodeShape }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const src = await getNode(db, args.id);
      if (!src) throw new Error("节点不存在");
      const siblings = await db
        .select({ z: schema.jjNodes.z })
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, src.projectId));
      const maxZ = siblings.reduce((m, s) => Math.max(m, s.z), 0);
      const inserted = await db
        .insert(schema.jjNodes)
        .values({
          projectId: src.projectId,
          kind: src.kind,
          x: src.x + 36,
          y: src.y + 36,
          w: src.w,
          h: src.h,
          z: maxZ + 1,
          title: src.title.trim()
            ? `${src.title} 副本`.slice(0, 80)
            : src.title,
          prompt: src.prompt,
          content: src.content,
          // The copy shares the original's blob file; blob deletion is
          // reference-aware (see blobReferencedElsewhere) so removing one
          // node never breaks the other's media.
          blobKey: src.blobKey,
          mimeType: src.mimeType,
          status: src.status === "generating" ? "idle" : src.status,
          statusNote: src.statusNote,
          settingsJson: src.settingsJson,
          genSeconds: src.genSeconds,
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("duplicateNode: insert returned no rows");
      const projectEdges = await db
        .select()
        .from(schema.jjEdges)
        .where(eq(schema.jjEdges.projectId, src.projectId));
      for (const e of projectEdges) {
        if (e.fromNodeId === src.id) {
          await db.insert(schema.jjEdges).values({
            projectId: src.projectId,
            fromNodeId: row.id,
            toNodeId: e.toNodeId,
          });
        } else if (e.toNodeId === src.id) {
          await db.insert(schema.jjEdges).values({
            projectId: src.projectId,
            fromNodeId: e.fromNodeId,
            toNodeId: row.id,
          });
        }
      }
      ctx.invalidateQueries();
      return { node: await nodeOut(ctx, row) };
    },
  }),

  jjCreateEdge: defineAction({
    description:
      "Connects one node into another as a generation reference. One pair of nodes carries exactly ONE line, in the direction it was first drawn  if a line already joins the pair — in either direction — that existing line is returned with created=false instead of adding a second line or flipping the first one's direction.",
    request: z.object({
      projectId: z.number(),
      fromNodeId: z.number(),
      toNodeId: z.number(),
    }),
    response: z.object({ id: z.number(), created: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (args.fromNodeId === args.toNodeId) {
        throw new Error("不能连接节点自身");
      }
      const fromNode = await getNode(db, args.fromNodeId);
      const toNode = await getNode(db, args.toNodeId);
      if (
        !fromNode ||
        !toNode ||
        fromNode.projectId !== args.projectId ||
        toNode.projectId !== args.projectId
      ) {
        throw new Error("连线两端的节点不存在或不属于这个项目");
      }
      const existing = await db
        .select()
        .from(schema.jjEdges)
        .where(eq(schema.jjEdges.projectId, args.projectId));
      /* One line per pair, first-drawn direction wins (owner
       * 2026-11-16): a line joining this pair in EITHER direction
       * blocks the new one — no second line, no direction flip. */
      const dupe = existing.find(
        (e) =>
          (e.fromNodeId === args.fromNodeId && e.toNodeId === args.toNodeId) ||
          (e.fromNodeId === args.toNodeId && e.toNodeId === args.fromNodeId),
      );
      if (dupe) return { id: dupe.id, created: false };
      const inserted = await db
        .insert(schema.jjEdges)
        .values({
          projectId: args.projectId,
          fromNodeId: args.fromNodeId,
          toNodeId: args.toNodeId,
        })
        .returning({ id: schema.jjEdges.id });
      const row = inserted[0];
      if (!row) throw new Error("createEdge: insert returned no rows");
      ctx.invalidateQueries();
      return { id: row.id, created: true };
    },
  }),

  jjDeleteEdge: defineAction({
    description: "Removes one connection between nodes.",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.jjEdges).where(eq(schema.jjEdges.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjUploadMedia: defineAction({
    description: "Stores an uploaded image, video or audio file onto a node.",
    request: z.object({
      nodeId: z.number(),
      // 25MB file -> ~35MB of base64; reject anything past that up front so
      // an oversized upload fails fast instead of after a huge transfer.
      dataBase64: z.string().min(1).max(36_000_000),
      mimeType: z.string().min(1).max(100),
      filename: z.string().max(200).default("upload"),
    }),
    response: z.object({ mediaUrl: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node) throw new Error("节点不存在");
      // The stored file must match the node's kind; otherwise the node ends
      // up "done" with media its renderer cannot play (e.g. an image file
      // stored on a video node). Text nodes take no file uploads at all.
      const mime = args.mimeType.toLowerCase();
      const kindOk =
        (node.kind === "image" && mime.startsWith("image/")) ||
        (node.kind === "video" && mime.startsWith("video/")) ||
        (node.kind === "audio" && mime.startsWith("audio/"));
      if (!kindOk) {
        throw new Error(
          `这个文件类型和${node.kind === "text" ? "文本" : node.kind === "image" ? "图片" : node.kind === "video" ? "视频" : "音频"}节点对不上，已拒绝保存`,
        );
      }
      const bytes = base64ToBytes(args.dataBase64);
      const key = `uploads/node-${node.id}-${Date.now()}`;
      await ctx.blobs.put(key, bytes, { contentType: args.mimeType });
      const oldKey = node.blobKey;
      await db
        .update(schema.jjNodes)
        .set({
          blobKey: key,
          mimeType: args.mimeType,
          status: "done",
          statusNote: "",
        })
        .where(eq(schema.jjNodes.id, node.id));
      // The replaced file is deleted only once the row points at the new
      // one; deleting it before the update would break the node if the
      // update then failed.
      if (
        oldKey &&
        oldKey !== key &&
        !(await blobReferencedElsewhere(db, oldKey, node.id))
      ) {
        await ctx.blobs.delete(oldKey).catch(() => undefined);
      }
      ctx.invalidateQueries();
      return { mediaUrl: await ctx.blobs.getUrl(key) };
    },
  }),

  /* 导演台节点导出存档  the desk's exported
   * preview media lives ON the jj desk node itself — at most ONE
   * video (a new video export replaces the old one; the desk asks
   * for confirmation first) and up to THREE screenshots (a fourth
   * when full, the desk asks the user which one to overwrite). Mirrors saveDeskExport on the main canvas. */
  /* 上传视频的片段截取 / 画面裁剪（2026-11-24 使用者要求，与上传
   * 图片的顶部工具条同批）：源视频字节由客户端随请求传进来（服务
   * 端读不回 blob 字节，与 jjUploadMedia 同一条路、同一个 25MB 上
   * 限），动作把字节分块写到宿主临时目录，经 ffmpeg 真处理，再把
   * 产物读回存到目标节点上。产物 blob 键沿用 uploads/ 前缀，所以
   * 截取 / 裁剪出来的新节点同样按「上传的视频」呈现（只显示视频
   * ＋顶部工具条）。处理失败时目标节点标 error 并写明原因，绝不
   * 假装成功。 */
  jjProcessVideo: defineAction({
    description:
      "Trims (by start/end seconds) or center-crops (to a target aspect ratio) an uploaded video with ffmpeg on the host and stores the processed MP4 onto a prepared target video node; the source video's bytes arrive inline from the client, and failures mark the target node as error with the real reason.",
    request: z.object({
      sourceNodeId: z.number(),
      targetNodeId: z.number(),
      op: z.enum(["trim", "crop"]),
      dataBase64: z.string().min(1).max(36_000_000),
      startSec: z.number().min(0).max(86400).optional(),
      endSec: z.number().min(0).max(86400).optional(),
      ratioW: z.number().int().positive().max(100).optional(),
      ratioH: z.number().int().positive().max(100).optional(),
    }),
    response: jjProcessVideoResponse,
    privileged: [
      privileged.writeVideoChunk,
      privileged.processVideoFile,
      privileged.removeVideoJobFiles,
      privileged.probeVideoFile,
      privileged.readVideoChunk,
    ],
    handler: async (
      ctx,
      args,
    ): Promise<z.infer<typeof jjProcessVideoResponse>> => {
      const db = ctx.db<typeof schema>();
      const source = await getNode(db, args.sourceNodeId);
      if (!source || source.kind !== "video" || !source.blobKey)
        throw new Error("源视频节点不存在或还没有视频");
      const target = await getNode(db, args.targetNodeId);
      if (!target || target.kind !== "video")
        throw new Error("目标视频节点不存在");
      if (target.projectId !== source.projectId)
        throw new Error("源视频和目标节点不在同一个项目里");
      if (args.op === "trim") {
        const s = args.startSec ?? 0;
        const e = args.endSec ?? 0;
        if (!(e > s)) throw new Error("截取的结束时间要比开始时间大");
      }
      if (args.op === "crop" && (!args.ratioW || !args.ratioH))
        throw new Error("裁剪画幅没给对");
      const opLabel = args.op === "trim" ? "片段截取" : "画面裁剪";
      await db
        .update(schema.jjNodes)
        .set({ status: "generating", statusNote: `正在${opLabel}…` })
        .where(eq(schema.jjNodes.id, target.id));
      ctx.invalidateQueries();
      const token = `job-${target.id}-${Date.now()}`;
      try {
        const bytes = base64ToBytes(args.dataBase64);
        if (bytes.length === 0) throw new Error("源视频是空的，处理不了");
        if (bytes.length > 25 * 1024 * 1024)
          throw new Error("视频太大：单个文件不能超过 25MB");
        const CHUNK = 3 * 1024 * 1024;
        for (let offset = 0; offset < bytes.length; offset += CHUNK) {
          const part = bytes.subarray(
            offset,
            Math.min(bytes.length, offset + CHUNK),
          );
          const written = await ctx.executePrivileged(
            privileged.writeVideoChunk,
            { token, offset, dataBase64: bytesToBase64(part) },
          );
          if (written.bytesWritten !== part.length)
            throw new Error("源视频没写完整，处理不了");
        }
        const processed = await ctx.executePrivileged(
          privileged.processVideoFile,
          {
            token,
            op: args.op,
            ...(args.startSec != null ? { startSec: args.startSec } : {}),
            ...(args.endSec != null ? { endSec: args.endSec } : {}),
            ...(args.ratioW != null ? { ratioW: args.ratioW } : {}),
            ...(args.ratioH != null ? { ratioH: args.ratioH } : {}),
          },
        );
        const imported = await importVideoFromPath(ctx, processed.outPath);
        const key = `uploads/node-${target.id}-${Date.now()}`;
        await ctx.blobs.put(key, imported.bytes, {
          contentType: "video/mp4",
        });
        const note =
          args.op === "trim"
            ? `由原视频截取 ${(args.startSec ?? 0).toFixed(1)}–${(args.endSec ?? 0).toFixed(1)} 秒`
            : `由原视频裁剪为 ${args.ratioW}:${args.ratioH}（画面中央取景）`;
        await db
          .update(schema.jjNodes)
          .set({
            blobKey: key,
            mimeType: "video/mp4",
            status: "done",
            statusNote: note,
            settingsJson: JSON.stringify({
              ...parseSettings(target),
              ...(imported.width > 0 && imported.height > 0
                ? {
                    videoWidth: String(imported.width),
                    videoHeight: String(imported.height),
                  }
                : {}),
            }),
          })
          .where(eq(schema.jjNodes.id, target.id));
        ctx.invalidateQueries();
        return { ok: true as const, note: `${opLabel}完成：${note}，原视频不动` };
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        await db
          .update(schema.jjNodes)
          .set({
            status: "error",
            statusNote: `${opLabel}失败：${message}`,
          })
          .where(eq(schema.jjNodes.id, target.id))
          .catch(() => undefined);
        ctx.invalidateQueries();
        throw new Error(`${opLabel}失败：${message}`);
      } finally {
        await ctx
          .executePrivileged(privileged.removeVideoJobFiles, { token })
          .catch(() => undefined);
      }
    },
  }),

  jjSaveDeskExport: defineAction({
    description:
      "Stores a director desk's exported preview (video or screenshot) onto its 九尾 desk node itself: at most one video (a new video replaces the previous one) and up to three screenshots (when full, the desk asks the user which one to overwrite; a save without that choice is refused).",
    request: z.object({
      nodeId: z.number(),
      kind: z.enum(["video", "screenshot"]),
      /* Screenshots only: index of the existing screenshot the user
         chose to overwrite in the desk's chooser dialog. Without it,
         a save onto a full node (3 screenshots) is refused — never
         silently dropped . */
      replaceIndex: z.number().int().min(0).max(2).optional(),
      dataBase64: z.string().min(1).max(36_000_000),
      mimeType: z.string().min(1).max(100),
      filename: z.string().max(200).default("export"),
    }),
    response: jjDeskExportResponse,
    handler: async (ctx, args): Promise<z.infer<typeof jjDeskExportResponse>> => {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node || node.kind !== "stage3d") throw new Error("导演台节点不存在");
      const mime = args.mimeType.toLowerCase();
      if (args.kind === "video" && !mime.startsWith("video/"))
        throw new Error("导出的视频文件类型不对，已拒绝保存");
      if (args.kind === "screenshot" && !mime.startsWith("image/"))
        throw new Error("导出的截图文件类型不对，已拒绝保存");
      const bytes = base64ToBytes(args.dataBase64);
      if (bytes.length === 0) throw new Error("导出的文件是空的");
      if (bytes.length > 25 * 1024 * 1024)
        throw new Error("文件太大：单个文件不能超过 25MB");
      /* 原子更新（与主画布 saveDeskExport 同一条回归修复）：先传
         blob，再读一次最新存档，最后用一条 json_set 只改自己那
         一半——截图只写 $.shotKeys、原样保留写入瞬间当前的
         $.videoKey；视频只写 $.videoKey。旧写法整份读改写，覆盖
         导出视频 B 还没落地时截图会把含视频 A 的旧存档整份写
         回，节点上的视频就变回 A。 */
      const pre = parseDeskExports(node.deskExportsJson);
      if (
        args.kind === "screenshot" &&
        args.replaceIndex == null &&
        pre.shotKeys.length >= 3
      )
        throw new Error("该导演台节点已经有三个截图，请先选择要覆盖哪一张");
      if (
        args.kind === "screenshot" &&
        args.replaceIndex != null &&
        args.replaceIndex >= pre.shotKeys.length
      )
        throw new Error("要覆盖的那张截图不存在");
      const key = `uploads/desk-${node.id}-${Date.now()}-${args.kind}`;
      await ctx.blobs.put(key, bytes, { contentType: args.mimeType });
      const freshNode = await getNode(db, args.nodeId);
      const cur = parseDeskExports(freshNode?.deskExportsJson ?? node.deskExportsJson);
      if (
        args.kind === "screenshot" &&
        args.replaceIndex == null &&
        cur.shotKeys.length >= 3
      )
        throw new Error("该导演台节点已经有三个截图，请先选择要覆盖哪一张");
      if (
        args.kind === "screenshot" &&
        args.replaceIndex != null &&
        args.replaceIndex >= cur.shotKeys.length
      )
        throw new Error("要覆盖的那张截图不存在");
      let replacedVideo = false;
      let droppedShot = false;
      if (args.kind === "video") {
        replacedVideo = cur.videoKey != null;
        cur.videoKey = key;
        await db
          .update(schema.jjNodes)
          .set({
            deskExportsJson: sql`json_set(CASE WHEN ${schema.jjNodes.deskExportsJson} = '' THEN '{}' ELSE ${schema.jjNodes.deskExportsJson} END, '$.videoKey', json(${JSON.stringify(key)}))`,
          })
          .where(eq(schema.jjNodes.id, node.id));
      } else {
        if (args.replaceIndex != null) {
          cur.shotKeys[args.replaceIndex] = key;
          droppedShot = true;
        } else {
          cur.shotKeys.push(key);
        }
        await db
          .update(schema.jjNodes)
          .set({
            deskExportsJson: sql`json_set(CASE WHEN ${schema.jjNodes.deskExportsJson} = '' THEN '{}' ELSE ${schema.jjNodes.deskExportsJson} END, '$.shotKeys', json(${JSON.stringify(cur.shotKeys)}))`,
          })
          .where(eq(schema.jjNodes.id, node.id));
      }
      ctx.invalidateQueries();
      return {
        ...(await jjDeskExportsOut(ctx, cur)),
        replacedVideo,
        droppedShot,
      };
    },
  }),

  jjDeleteDeskExport: defineAction({
    description:
      "Removes one exported preview from a 九尾 director desk node: its video, or the screenshot at the given index.",
    request: z.object({
      nodeId: z.number(),
      kind: z.enum(["video", "screenshot"]),
      index: z.number().int().min(0).max(2).optional(),
    }),
    response: jjDeskExportResponse,
    handler: async (ctx, args): Promise<z.infer<typeof jjDeskExportResponse>> => {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node || node.kind !== "stage3d") throw new Error("导演台节点不存在");
      /* Same atomic rule as jjSaveDeskExport: only the half being
         deleted is written, never a whole stale archive. */
      const cur = parseDeskExports(node.deskExportsJson);
      if (args.kind === "video") {
        cur.videoKey = null;
        await db
          .update(schema.jjNodes)
          .set({
            deskExportsJson: sql`json_remove(CASE WHEN ${schema.jjNodes.deskExportsJson} = '' THEN '{}' ELSE ${schema.jjNodes.deskExportsJson} END, '$.videoKey')`,
          })
          .where(eq(schema.jjNodes.id, node.id));
      } else {
        const i = args.index ?? -1;
        if (i < 0 || i >= cur.shotKeys.length) throw new Error("这张截图不存在");
        cur.shotKeys.splice(i, 1);
        await db
          .update(schema.jjNodes)
          .set({
            deskExportsJson: sql`json_set(CASE WHEN ${schema.jjNodes.deskExportsJson} = '' THEN '{}' ELSE ${schema.jjNodes.deskExportsJson} END, '$.shotKeys', json(${JSON.stringify(cur.shotKeys)}))`,
          })
          .where(eq(schema.jjNodes.id, node.id));
      }
      ctx.invalidateQueries();
      return {
        ...(await jjDeskExportsOut(ctx, cur)),
        replacedVideo: false,
        droppedShot: false,
      };
    },
  }),

  jjGenerateText: defineAction({
    description: "Generates text into a text node with Muse Spark 1.3, honoring connected reference nodes.",
    request: z.object({ nodeId: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node || node.kind !== "text") throw new Error("文本节点不存在");
      const instruction = node.prompt.trim();
      if (!instruction) throw new Error("请先在提示词框里写下要生成的内容");
      const started = Date.now();
      await db
        .update(schema.jjNodes)
        .set({
          status: "generating",
          statusNote: "",
          // Recorded so getProject can release the node if this action is
          // interrupted and the node would otherwise generate forever.
          settingsJson: JSON.stringify({
            ...parseSettings(node),
            genStartedAt: String(started),
          }),
        })
        .where(eq(schema.jjNodes.id, node.id));
      ctx.invalidateQueries();
      try {
        const { lines } = await referenceChecklist(ctx, db, node);
        const refBlock =
          lines.length > 0
            ? `\n\n已连接的参考内容（请充分参考）：\n${lines.join("\n")}`
            : "";
        const result = await ctx.inference.complete(
          `创作要求：${instruction}${refBlock}`,
          {
            system:
              "你是 Muse Spark 1.3，正在为无限画布上的文本节点写作。直接输出成品正文，不要解释、不要加标题前缀、不要用代码围栏包裹。",
            schema: z.object({ text: z.string().min(1) }),
          },
        );
        await db
          .update(schema.jjNodes)
          .set({
            content: result.text,
            status: "done",
            statusNote: "",
            genSeconds: Math.round((Date.now() - started) / 100) / 10,
          })
          .where(eq(schema.jjNodes.id, node.id));
      } catch (e) {
        await db
          .update(schema.jjNodes)
          .set({
            status: "error",
            statusNote: `生成失败：${e instanceof Error ? e.message : String(e)}`,
          })
          .where(eq(schema.jjNodes.id, node.id));
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  /* 提示词反推（2026-11-24 使用者要求，上传图片顶部工具条「更多」
   * 里的一项）：看一张图、写回一段可以直接拿去文生图的中文提示词。
   * 图片像素由客户端内联传入（服务端读不回 blob 字节，与生图参考
   * 图、对话附图同一条路），视觉模型只回提示词正文，客户端把它落
   * 成原图右侧的一个文本节点。 */
  jjDescribeImage: defineAction({
    description:
      "Reverse-engineers a ready-to-use Chinese text-to-image prompt from an image: the client inlines the image pixels (the server cannot read blob bytes back) and the vision model returns the prompt text only; the client stores it as a text node next to the source image.",
    request: z.object({
      image: z.object({
        dataBase64: z.string().min(1).max(8_000_000),
        mimeType: z.string(),
      }),
    }),
    response: z.object({ prompt: z.string() }),
    async handler(ctx, args) {
      if (
        args.image.mimeType !== "image/jpeg" &&
        args.image.mimeType !== "image/png"
      ) {
        throw new Error("只支持 JPG / PNG 图片，请换一张图再试");
      }
      const result = await ctx.inference.complete(
        "请看附带的图片，按系统要求反推它的生成提示词。",
        {
          system:
            "你是 AI 绘画提示词反推专家。看用户给的图片，写一段可以直接拿去文生图的中文提示词：把画面里的主体（人物或物件的外观、服装、动作、表情）、场景环境、构图与景别、镜头视角、光线、色彩、画面风格与质感都写具体，写成连贯的一段话，不要分条、不要解释、不要加标题。图中有人像时，把发型、五官特征、服装款式与颜色写准；不要提及图片里不存在的内容。",
          images: [
            {
              dataBase64: args.image.dataBase64,
              mimeType: args.image.mimeType as "image/jpeg" | "image/png",
              caption: "用户上传的图片（反推它的生成提示词）",
            },
          ],
          schema: z.object({ prompt: z.string().min(1) }),
          timeout_secs: 60,
        },
      );
      return { prompt: result.prompt };
    },
  }),

  jjGenerateImage: defineAction({
    description: "Generates an image into an image node with the node's selected model. Muse 图片 / Muse 图片 · 高清 go through the built-in media channel, honoring connected references as a text checklist. 外部模型 goes to the user's own OpenAI-compatible endpoint (jj_api_settings image channel; the specific model is the node's extModel setting picked from the channel's checked quick-switch list, falling back to the stored single model name): POST /images/generations for text-to-image, or POST /images/edits with the client-supplied reference images (refImages, inlined like chat attachments because the server cannot read blob bytes back) when the node has image references — so external references ARE pixel-level, unlike the Muse path. If the endpoint rejects /v1/images/* and names its async media endpoint instead (lk888's tt-image models do exactly that), the action falls back to POST /media/generate + polling GET /skills/task-status until the result image URL lands, passing the same reference images inline as data URIs.",
    request: z.object({
      nodeId: z.number(),
      /* 外部模型通道专用：客户端把连着的参考图（图片节点）内联
         传进来，服务端转 multipart 喂给 /images/edits。Muse 通道
         不用这个字段。只收 png / jpeg（edits 的通行格式）。 */
      refImages: z
        .array(
          z.object({
            dataBase64: z.string().min(1).max(8_000_000),
            mimeType: z.string(),
          }),
        )
        .max(4)
        .default([]),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node || node.kind !== "image") throw new Error("图片节点不存在");
      const base = node.prompt.trim();
      if (!base) throw new Error("请先在提示词框里写下画面描述");
      const previousBlobKey = node.blobKey;
      /* Take 定版：重新生成前先把当前结果存为 Take，不覆盖丢失。 */
      await archiveCurrentTake(db, node);
      const started = Date.now();
      await db
        .update(schema.jjNodes)
        .set({
          status: "generating",
          statusNote: "",
          settingsJson: JSON.stringify({
            ...parseSettings(node),
            genStartedAt: String(started),
          }),
        })
        .where(eq(schema.jjNodes.id, node.id));
      ctx.invalidateQueries();
      try {
        const { lines, missing } = await referenceChecklist(ctx, db, node);
        const imgSettings = parseSettings(node);
        const model = imgSettings["model"] ?? "Muse 图片";
        const aspect = imgSettings["aspect"] ?? "16:9";
        /* 角色锁定包：连线或 @ 引用的角色包锁词自动注入，快照记名。 */
        const locked = await withCharacterLocks(db, node, base);
        const withRefs =
          lines.length > 0
            ? `${locked.prompt}\n\n参考取用清单：\n${lines.join("\n")}`
            : locked.prompt;
        const notes: string[] = [];
        if (locked.packNames.length > 0) {
          notes.push(`已注入角色锁定包：${locked.packNames.join("、")}`);
        }
        if (missing.length > 0) {
          notes.push(`以下参考素材读取不到，已跳过：${missing.join("、")}`);
        }
        let resultBlobKey: string;
        let resultMime: string;
        if (model === "外部模型") {
          /* 外部生图（OpenAI 兼容）：有参考图走 edits（像素级传入），
             没参考图走 generations（纯文生图）。参考文字清单照样拼进
             提示词，两种信息都给到。用哪个模型：节点设置里存的
             extModel（节点下拉从勾选清单里逐个选的那个）优先，没存
             才回落到设置里单个存的模型名。 */
          const cfgRaw = await extConfig(db, "image");
          const pickedModel = (imgSettings["extModel"] ?? "").trim();
          const cfg = pickedModel
            ? { ...cfgRaw, model: pickedModel }
            : cfgRaw;
          if (extMissingFields(cfg).length > 0)
            throw extNotConfiguredError("image", cfg);
          const size = extImageSize(aspect);
          const refs = args.refImages.filter(
            (r) => r.mimeType === "image/png" || r.mimeType === "image/jpeg",
          );
          let res: Response;
          if (refs.length > 0) {
            const form = new FormData();
            form.append("model", cfg.model);
            form.append("prompt", withRefs);
            form.append("size", size);
            form.append("n", "1");
            refs.forEach((r, i) => {
              const buf = base64ToBytes(r.dataBase64);
              const ext = r.mimeType === "image/png" ? "png" : "jpg";
              form.append(
                "image[]",
                new Blob([buf], { type: r.mimeType }),
                `ref-${i + 1}.${ext}`,
              );
            });
            res = await extFetch(
              `${cfg.baseUrl}/images/edits`,
              cfg.apiKey,
              { method: "POST", body: form },
              300_000,
            );
          } else {
            res = await extFetch(
              `${cfg.baseUrl}/images/generations`,
              cfg.apiKey,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  model: cfg.model,
                  prompt: withRefs,
                  size,
                  n: 1,
                }),
              },
              300_000,
            );
          }
          let out: { bytes: Uint8Array; mime: string };
          let viaMedia = false;
          if (!res.ok) {
            const errText = await extHttpErrorText(res);
            /* 接口自己点名要走 /media/generate 的模型（lk888 的
               tt-image 系列对 /v1/images/* 直接回 400 并写明改用
               哪个端点）：按它说的改走异步媒体通道，不要把这句
               当普通失败报给使用者。 */
            if (
              !errText.includes("media/generate") &&
              !errText.includes("不支持 /v1/images")
            ) {
              throw new Error(errText);
            }
            viaMedia = true;
            out = await extMediaGenerateImage(cfg, withRefs, aspect, refs);
          } else {
            out = await extImageResultBytes(res);
          }
          if (out.bytes.length === 0) {
            throw new Error("外部接口带回的图片是空的（0 字节）");
          }
          resultBlobKey = `images/node-${node.id}-${Date.now()}`;
          resultMime = out.mime;
          await ctx.blobs.put(resultBlobKey, out.bytes, {
            contentType: resultMime,
          });
          notes.push(
            viaMedia
              ? `外部模型「${cfg.model}」出图：该模型不走 /images 端点，已改走 /media/generate 异步通道${refs.length > 0 ? `，参考图已以像素传入（共 ${refs.length} 张）` : ""}`
              : refs.length > 0
                ? `外部模型「${cfg.model}」出图：参考图已以像素传入（edits，共 ${refs.length} 张）`
                : `外部模型「${cfg.model}」出图（文生图）`,
          );
          if (lines.length > 0 && refs.length === 0) {
            notes.push("参考素材以文字说明传入生成，像素级参考图无法直接传入");
          }
        } else {
          const isHd = model.includes("高清");
          const qualityBlock = isHd
            ? `\n\n【${model} · 高清质量要求】以最高画质生成：超高细节、锐利清晰、高分辨率质感、电影级光影、细腻质感与色彩层次，避免模糊、低清、噪点与压缩感。`
            : "";
          const full = `${withRefs}${qualityBlock}`;
          const orientation =
            aspect === "9:16"
              ? "portrait"
              : aspect === "1:1"
                ? "square"
                : "landscape";
          const media = await ctx.tool.generate_media(full, { orientation });
          resultBlobKey = media.blobKey;
          resultMime = media.contentType;
          if (lines.length > 0) {
            notes.push("参考素材以文字说明传入生成，像素级参考图无法直接传入");
          }
        }
        await db
          .update(schema.jjNodes)
          .set({
            blobKey: resultBlobKey,
            mimeType: resultMime,
            status: "done",
            statusNote: notes.join("；"),
            genSeconds: Math.round((Date.now() - started) / 100) / 10,
          })
          .where(eq(schema.jjNodes.id, node.id));
        // The regenerated image replaces the old file; delete it once no
        // duplicated node still references it (upload / video paths already
        // do this — image generation used to leak the old blob forever).
        // Best-effort: a failed cleanup must not flip a successful
        // generation into the error state below.
        if (
          previousBlobKey &&
          previousBlobKey !== resultBlobKey &&
          !(await blobReferencedElsewhere(db, previousBlobKey, node.id))
        ) {
          await ctx.blobs.delete(previousBlobKey).catch(() => undefined);
        }
      } catch (e) {
        await db
          .update(schema.jjNodes)
          .set({
            status: "error",
            statusNote: `生成失败：${e instanceof Error ? e.message : String(e)}`,
          })
          .where(eq(schema.jjNodes.id, node.id));
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjGenerateAudio: defineAction({
    description:
      "Generates real dubbing (TTS) into an audio node through the external voice channel (jj_api_settings voice channel; the specific model is the node's extModel setting picked from the channel's checked quick-switch list, falling back to the stored single model name). The text spoken is the node's prompt, or — when the prompt is empty — the content of a connected text node. If the model declares a parameter spec (GET /skills/models/{model}: lk888's doubao-tts-2.0 / gem-3.8-tts / speech-2.8 are type=audio), the job goes through the gateway's async media channel (POST /media/generate + polling GET /skills/task-status, params built from the spec: the node's voice setting as voice_id, first available quality tier, mp3 format); otherwise it uses the plain OpenAI-compatible POST /audio/speech. The finished audio is stored as the node's blob, playable and downloadable like an upload. An unconfigured channel or a provider error lands on the node as an honest failure note.",
    request: z.object({
      nodeId: z.number(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node || node.kind !== "audio") throw new Error("音频节点不存在");
      let text = node.prompt.trim();
      let textFromTitle = "";
      if (!text) {
        /* 提示词留空时，念连进来的文本节点正文——文本节点 → 音频
           节点这条线就是「把这段文字配上音」的用法。 */
        const inEdges = await db
          .select()
          .from(schema.jjEdges)
          .where(eq(schema.jjEdges.toNodeId, node.id))
          .orderBy(asc(schema.jjEdges.id));
        for (const e of inEdges) {
          const src = await getNode(db, e.fromNodeId);
          if (!src || src.kind !== "text") continue;
          const c = (src.content || src.prompt).trim();
          if (c) {
            text = c;
            textFromTitle = src.title.trim();
            break;
          }
        }
      }
      if (!text) {
        throw new Error(
          "请先在提示词框里写下要念的文本，或连一个文本节点进来（提示词留空时念它的正文）",
        );
      }
      if (text.length > 10_000) {
        throw new Error(
          `配音文本太长（${text.length} 字）：单个音频节点一次最多念 10000 字，请拆成几个节点分段生成`,
        );
      }
      const previousBlobKey = node.blobKey;
      await archiveCurrentTake(db, node);
      const started = Date.now();
      await db
        .update(schema.jjNodes)
        .set({
          status: "generating",
          statusNote: "",
          settingsJson: JSON.stringify({
            ...parseSettings(node),
            genStartedAt: String(started),
          }),
        })
        .where(eq(schema.jjNodes.id, node.id));
      ctx.invalidateQueries();
      try {
        const audioSettings = parseSettings(node);
        const cfgRaw = await extConfig(db, "voice");
        const pickedModel = (audioSettings["extModel"] ?? "").trim();
        const cfg = pickedModel ? { ...cfgRaw, model: pickedModel } : cfgRaw;
        if (extMissingFields(cfg).length > 0)
          throw extNotConfiguredError("voice", cfg);
        const voiceId = (audioSettings["voice"] ?? "").trim();
        const spec = await extAudioModelSpec(cfg);
        let out: { bytes: Uint8Array; mime: string };
        let via: string;
        let voiceUsed = voiceId;
        if (spec && spec.params.length > 0) {
          const mediaOut = await extMediaGenerateAudio(cfg, spec, text, voiceId);
          out = mediaOut;
          voiceUsed = mediaOut.voiceUsed;
          via = "/media/generate 异步通道";
        } else {
          try {
            out = await extSpeechOpenAi(cfg, text, voiceId);
            via = "/audio/speech";
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            if (!msg.includes("media/generate")) throw e;
            /* 与生图同口径：接口点名改走异步媒体通道就照它说的走。 */
            const spec2 = await extAudioModelSpec(cfg);
            if (!spec2 || spec2.params.length === 0) throw e;
            const mediaOut = await extMediaGenerateAudio(cfg, spec2, text, voiceId);
            out = mediaOut;
            voiceUsed = mediaOut.voiceUsed;
            via = "/media/generate 异步通道（接口点名改走）";
          }
        }
        if (out.bytes.length === 0) {
          throw new Error("外部接口带回的音频是空的（0 字节）");
        }
        const resultBlobKey = `audio/node-${node.id}-${Date.now()}`;
        await ctx.blobs.put(resultBlobKey, out.bytes, {
          contentType: out.mime,
        });
        const notes = [
          `外部模型「${cfg.model}」配音（${via}）：念了 ${text.length} 字${voiceUsed ? `，音色 ${voiceUsed}` : ""}${textFromTitle ? `，文本来自连着的文本节点「${textFromTitle}」` : ""}`,
        ];
        await db
          .update(schema.jjNodes)
          .set({
            blobKey: resultBlobKey,
            mimeType: out.mime,
            status: "done",
            statusNote: notes.join("；"),
            genSeconds: Math.round((Date.now() - started) / 100) / 10,
          })
          .where(eq(schema.jjNodes.id, node.id));
        if (
          previousBlobKey &&
          previousBlobKey !== resultBlobKey &&
          !(await blobReferencedElsewhere(db, previousBlobKey, node.id))
        ) {
          await ctx.blobs.delete(previousBlobKey).catch(() => undefined);
        }
      } catch (e) {
        await db
          .update(schema.jjNodes)
          .set({
            status: "error",
            statusNote: `生成失败：${e instanceof Error ? e.message : String(e)}`,
          })
          .where(eq(schema.jjNodes.id, node.id));
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjGenerateVideo: defineAction({
    description: "Starts video generation for a video node. Muse Video models (standard or 高清) go through a background task whose result returns through jjCompleteVideoGeneration. 外部模型 (the node's extModel from the video channel's checked quick-switch list, falling back to the stored single model name) submits to the user's own gateway async media channel — POST /media/generate with params built from the model's own parameter spec (GET /skills/models/{model}: duration / aspect_ratio / resolution picked from its declared options, connected reference images inlined by the client as refImages and passed as first/last-frame or reference images) — stores the task id on the node, and jjGetProject then polls GET /skills/task-status on each read until the finished video downloads into the node. When the video channel's base URL is api.siliconflow.cn (or .com), it instead uses SiliconFlow's official async video API: POST /video/submit (model/prompt/duration 5-15s/resolution 768p/ratio/images first+last frame) and POST /video/status polling until results.videos[0].url downloads into the node. Gateways without either shape fail at submit with their real reason written onto the node.",
    request: z.object({
      nodeId: z.number(),
      /* 外部模型通道专用：客户端把连着的参考图（图片节点）内联
         传进来，服务端按模型参数表当首尾帧 / 参考图喂给
         /media/generate（服务端读不回 blob 字节，与生图同一条
         路）。Muse 通道不用这个字段。只收 png / jpeg。 */
      refImages: z
        .array(
          z.object({
            dataBase64: z.string().min(1).max(8_000_000),
            mimeType: z.string(),
          }),
        )
        .max(4)
        .optional(),
    }),
    response: z.object({ ok: z.boolean(), note: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node || node.kind !== "video") throw new Error("视频节点不存在");
      const base = node.prompt.trim();
      if (!base) throw new Error("请先在提示词框里写下视频描述");
      const settings = parseSettings(node);
      if (node.status === "generating") {
        const startedAt = Number(settings["genStartedAt"] ?? 0);
        // 外部视频任务没有后台任务可心跳：它在网关那边跑着，窗口
        // 内（15 分钟）一律拒绝重复提交，免得重复扣费；窗口外视
        // 为已死，放行重新生成（jjGetProject 的推进逻辑通常早已
        // 把它判了超时）。
        if (
          settings["extTaskId"] &&
          startedAt &&
          Date.now() - startedAt <= EXT_VIDEO_STUCK_MS
        ) {
          return {
            ok: false,
            note: "这个视频正在生成中，完成后会自动出现在节点里",
          };
        }
        // A task that is already dead must not block regeneration: check
        // its heartbeat first, and only refuse while it is genuinely
        // still running inside the (short) video window.
        const deadReason = await deadVideoTaskReason(
          ctx,
          settings["genTaskId"],
          startedAt,
        );
        if (
          !deadReason &&
          startedAt &&
          Date.now() - startedAt <= VIDEO_STUCK_MS
        ) {
          return {
            ok: false,
            note: "这个视频正在生成中，完成后会自动出现在节点里",
          };
        }
      }
      /* Take 定版 + 角色锁定包（2026-12-31）：重新生成前存档当前
         结果；连线或 @ 引用的角色包锁词注入提示词，快照记名。 */
      await archiveCurrentTake(db, node);
      const locked = await withCharacterLocks(db, node, base);
      const aspect = settings["aspect"] ?? "16:9";
      const duration = settings["duration"] ?? "5s";
      const model = settings["model"] ?? "Muse Video";
      if (model === "外部模型") {
        /* 外部生视频（2026-11-24 晚接通）：走使用者自家网关的
           /media/generate 异步媒体通道（与生图同一条），提交后把
           task_id 存进节点设置，成片由 jjGetProject 在读取时轮询
           推进、下载落节点（advanceExtVideoNode）。用哪个模型：
           节点设置里的 extModel（下拉从勾选清单里逐个选的那个）
           优先，没存才回落设置里单个存的模型名——与生图同口径。
           配置没填好、参数表拼不出、提交被拒，都如实写回节点，
           绝不假装在生成。 */
        const cfgRaw = await extConfig(db, "video");
        const pickedModel = (settings["extModel"] ?? "").trim();
        const cfg = pickedModel ? { ...cfgRaw, model: pickedModel } : cfgRaw;
        if (extMissingFields(cfg).length > 0) {
          const note = extNotConfiguredError("video", cfg).message;
          await db
            .update(schema.jjNodes)
            .set({ status: "idle", statusNote: note })
            .where(eq(schema.jjNodes.id, node.id));
          ctx.invalidateQueries();
          return { ok: false, note };
        }
        const { lines, missing } = await referenceChecklist(ctx, db, node);
        const withRefs =
          lines.length > 0
            ? `${locked.prompt}\n\n参考取用清单：\n${lines.join("\n")}`
            : locked.prompt;
        const refs = (args.refImages ?? []).filter(
          (r) => r.mimeType === "image/png" || r.mimeType === "image/jpeg",
        );
        /* 硅基流动地址走它官方的 /video/submit 异步接口（2026-12-31
           适配）；其他地址保持 lk888 式 /media/generate 不变。 */
        const siliconFlow = isSiliconFlowBaseUrl(cfg.baseUrl);
        let taskId: string;
        let usedRefs = 0;
        let refMode = "";
        let resLabel = "";
        let channelLabel = "/media/generate";
        try {
          if (siliconFlow) {
            const out = await siliconFlowVideoSubmit(
              cfg,
              withRefs,
              aspect,
              duration,
              refs,
            );
            taskId = out.taskId;
            usedRefs = out.usedRefs;
            refMode = "首尾帧";
            resLabel = `768p，${out.ratio}，${out.durationSec} 秒`;
            channelLabel = "硅基流动 /video/submit";
          } else {
            const spec = await extVideoModelSpec(cfg);
            const built = buildExtVideoParams(spec, aspect, duration, refs);
            usedRefs = built.usedRefs;
            refMode = built.refMode;
            resLabel =
              typeof built.params["resolution"] === "string"
                ? (built.params["resolution"] as string)
                : "";
            taskId = await extMediaSubmitTask(cfg, withRefs, built.params);
          }
        } catch (e) {
          const reason = e instanceof Error ? e.message : String(e);
          await db
            .update(schema.jjNodes)
            .set({
              status: "error",
              statusNote: `生成失败：${reason}`,
            })
            .where(eq(schema.jjNodes.id, node.id));
          ctx.invalidateQueries();
          return { ok: false, note: `生成失败：${reason}` };
        }
        const startedAt = Date.now();
        const startNotes: string[] = [];
        if (locked.packNames.length > 0) {
          startNotes.push(`已注入角色锁定包：${locked.packNames.join("、")}`);
        }
        if (missing.length > 0) {
          startNotes.push(
            `以下参考素材读取不到，已跳过：${missing.join("、")}`,
          );
        }
        if (lines.length > 0 && usedRefs === 0) {
          startNotes.push(
            "参考素材以文字说明传入生成；参考视频需要公网直链、像素传不进外部视频模型",
          );
        }
        const nextSettings: Record<string, string> = {
          ...settings,
          genStartedAt: String(startedAt),
          extTaskId: taskId,
          extPollAt: "0",
          extStartNote: startNotes.join("；"),
          extDoneNote: `外部模型「${cfg.model}」出片：走 ${channelLabel} 异步通道${resLabel ? `，${resLabel}` : ""}${usedRefs > 0 ? `，参考图已以像素传入（${refMode}，共 ${usedRefs} 张）` : ""}`,
          extProvider: siliconFlow ? "siliconflow" : "media",
        };
        delete nextSettings["genTaskId"];
        await db
          .update(schema.jjNodes)
          .set({
            status: "generating",
            statusNote: `外部模型「${cfg.model}」生成中：已提交到 ${channelLabel}（任务号 ${taskId}），成片好了会自动落到这个节点里`,
            settingsJson: JSON.stringify(nextSettings),
          })
          .where(eq(schema.jjNodes.id, node.id));
        ctx.invalidateQueries();
        return { ok: true, note: "视频生成中，完成后会自动出现在节点里" };
      }
      const isHd = model.includes("高清");
      const { lines, missing } = await referenceChecklist(ctx, db, node);
      const withRefs =
        lines.length > 0
          ? `${locked.prompt}\n\n参考取用清单：\n${lines.join("\n")}`
          : locked.prompt;
      const qualityBlock = isHd
        ? `\n\n【${model} · 高清质量要求】以最高画质生成：超高细节、锐利清晰、高分辨率质感、电影级光影与运动流畅度、细腻质感，避免模糊、低清、噪点与压缩感。`
        : "";
      const fullPrompt = `${withRefs}${qualityBlock}`;
      const startNotes: string[] = [];
      if (locked.packNames.length > 0) {
        startNotes.push(`已注入角色锁定包：${locked.packNames.join("、")}`);
      }
      if (missing.length > 0) {
        startNotes.push(`以下参考素材读取不到，已跳过：${missing.join("、")}`);
      }
      if (lines.length > 0) {
        startNotes.push(
          "参考素材以文字说明传入生成，像素级参考图无法直接传入；文字描述涉及身体、泳装等内容时，可能被视频平台的内容过滤拒绝——这是平台限制，不是参考图本身的问题",
        );
      }
      const startedAt = Date.now();
      await db
        .update(schema.jjNodes)
        .set({
          status: "generating",
          statusNote: startNotes.join("；"),
          settingsJson: JSON.stringify({
            ...settings,
            genStartedAt: String(startedAt),
          }),
        })
        .where(eq(schema.jjNodes.id, node.id));
      ctx.invalidateQueries();
      const message = [
        `请为「九尾」的一个视频节点生成一段视频（模型：${model}），并把成片回填到画布空间（slug: ${ctx.slug}）。`,
        `画幅：${aspect}；时长：约 ${duration}。`,
        `视频提示词：\n${fullPrompt}`,
        ``,
        `【回填方式】生成完成后，调用本空间的 jjCompleteVideoGeneration 动作回填：nodeId=${node.id}，ok=true，sourcePath 填成片文件在磁盘上的绝对路径（生成工具给你的那个 .mp4 文件路径），mimeType="video/mp4"。回填只传文件路径，不传文件内容：成片有好几 MB，转成 base64 后近千万字符，单次工具调用装不下；画布服务端会自己去读那个文件并导入。`,
        `如果生成失败——包括被内容过滤或安全政策拒绝——同样调用 jjCompleteVideoGeneration，参数 nodeId=${node.id}、ok=false、note=<失败原因>；note 里写回生成工具返回的真实失败信息，不要改写成「超时」之类的笼统说法。如果失败说明里提到某个已生成文件的路径，把那个路径原样写进 note。`,
        `说明：本通道无法指定输出分辨率，成片默认约 720p；不要声称成片是 1080p 或其他更高分辨率。`,
      ].join("\n");
      // spawnTask itself can throw (channel unavailable, task rejected
      // before it ever started). That throw must NOT escape: the node is
      // already marked "generating" above, and an escaping error would
      // leave it there with no task id to heartbeat — invisible until
      // the hard timeout, with the real cause nowhere on the node. Catch
      // it and write the failure onto the node like any other failure.
      let result: Awaited<ReturnType<typeof ctx.agent.spawnTask>>;
      try {
        result = await ctx.agent.spawnTask(message, {
          expectsAction: "jjCompleteVideoGeneration",
          // Unique per attempt: reusing one key per node would let the
          // runtime single-flight a retry onto the previous (dead) task.
          dedupeKey: `video-node-${node.id}-${startedAt}`,
        });
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        await db
          .update(schema.jjNodes)
          .set({
            status: "error",
            statusNote: `生成任务未能启动：${reason}`,
          })
          .where(eq(schema.jjNodes.id, node.id));
        ctx.invalidateQueries();
        return { ok: false, note: `生成任务未能启动：${reason}` };
      }
      if (!result.ok) {
        await db
          .update(schema.jjNodes)
          .set({
            status: "error",
            statusNote: `生成任务未能启动：${result.error}`,
          })
          .where(eq(schema.jjNodes.id, node.id));
        ctx.invalidateQueries();
        return { ok: false, note: result.error };
      }
      // Remember the task id so getProject / generateVideo can heartbeat
      // it via ctx.agent.status and surface its real failure reason.
      const fresh = await getNode(db, node.id);
      if (fresh) {
        await db
          .update(schema.jjNodes)
          .set({
            settingsJson: JSON.stringify({
              ...parseSettings(fresh),
              genTaskId: result.taskId,
            }),
          })
          .where(eq(schema.jjNodes.id, node.id));
      }
      return { ok: true, note: "视频生成中，完成后会自动出现在节点里" };
    },
  }),

  jjCompleteVideoGeneration: defineAction({
    description: "Callback for the spawned video-generation task. Preferred form: ok=true with sourcePath = the generated video file's path on this machine — the server then imports the file itself, in full, inside this same call (never pass a full-size video's bytes as base64: that payload does not fit in one tool call and the callback never lands). A small dataBase64 payload is still accepted for compatibility. ok=false records the failure reason; if that reason names a generated file's path, the video is recovered from that file instead of being lost.",
    request: z.object({
      nodeId: z.number(),
      ok: z.boolean(),
      sourcePath: z.string().max(2000).optional(),
      // Same fast-reject cap as uploadMedia: a finished video is at most
      // ~25MB, so anything past ~36M base64 chars is rejected up front.
      dataBase64: z.string().max(36_000_000).optional(),
      mimeType: z.string().max(100).optional(),
      note: z.string().max(1000).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    privileged: [privileged.probeVideoFile, privileged.readVideoChunk],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node) return { ok: true as const };
      // Which file to import, if any: an explicit sourcePath on a
      // success, or — on a failure whose note still names a generated
      // file — that file (the generation succeeded, only its reporting
      // failed; recover the video instead of losing it).
      const donePath =
        args.ok && args.sourcePath
          ? args.sourcePath
          : !args.ok && args.note
            ? extractVideoFilePath(args.note)
            : null;
      let bytes: Uint8Array | null = null;
      let res: { width: number; height: number } | null = null;
      let importError: string | null = null;
      if (donePath) {
        try {
          const imported = await importVideoFromPath(ctx, donePath);
          bytes = imported.bytes;
          if (imported.width > 0 && imported.height > 0) {
            res = { width: imported.width, height: imported.height };
          }
        } catch (e) {
          importError = e instanceof Error ? e.message : String(e);
        }
      } else if (args.ok && args.dataBase64) {
        bytes = base64ToBytes(args.dataBase64);
        res = probeMp4Resolution(bytes);
      }
      if (bytes) {
        const key = `videos/node-${node.id}-${Date.now()}`;
        await ctx.blobs.put(key, bytes, {
          contentType: args.mimeType ?? "video/mp4",
        });
        const oldKey = node.blobKey;
        // Preserve the notes captured when generation started (skipped
        // references, text-checklist disclaimer) — unless the node was
        // meanwhile released as stuck/failed, in which case that note is
        // stale and a successful late result must not keep showing it.
        const startedNote = node.status === "error" ? "" : node.statusNote;
        const startedAt = Number(parseSettings(node)["genStartedAt"] ?? 0);
        // Measure what actually came back: the channel takes no
        // resolution parameter (both model tiers land at ~720p by
        // default), so a blurry result is only visible if the file
        // itself is measured. Below-threshold results say so on the
        // node instead of silently looking broken.
        if (!res) res = probeMp4Resolution(bytes);
        const noteParts: string[] = [];
        if (startedNote) noteParts.push(startedNote);
        if (!args.ok && donePath) {
          noteParts.push("成片文件已从失败说明中提到的路径恢复导入");
        }
        if (args.note && args.ok) noteParts.push(args.note.slice(0, 500));
        if (res && Math.min(res.width, res.height) < VIDEO_LOW_RES_SHORT_SIDE) {
          noteParts.push(
            `本次成片分辨率低（实测 ${res.width}×${res.height}），画面会偏糊，可重试`,
          );
        }
        await db
          .update(schema.jjNodes)
          .set({
            blobKey: key,
            mimeType: args.mimeType ?? "video/mp4",
            status: "done",
            statusNote: noteParts.join("；"),
            settingsJson: JSON.stringify({
              ...parseSettings(node),
              ...(res
                ? {
                    videoWidth: String(res.width),
                    videoHeight: String(res.height),
                  }
                : {}),
            }),
            genSeconds: startedAt
              ? Math.round((Date.now() - startedAt) / 100) / 10
              : node.genSeconds,
          })
          .where(eq(schema.jjNodes.id, node.id));
        // Replaced file deleted after the row update, same rule as
        // uploadMedia: never delete a file a live row still points at.
        if (
          oldKey &&
          oldKey !== key &&
          !(await blobReferencedElsewhere(db, oldKey, node.id))
        ) {
          await ctx.blobs.delete(oldKey).catch(() => undefined);
        }
      } else if (donePath && importError) {
        await db
          .update(schema.jjNodes)
          .set({
            status: "error",
            statusNote: `生成失败：成片已生成在 ${donePath}，但导入失败：${importError}。可以重新生成`,
          })
          .where(eq(schema.jjNodes.id, node.id));
      } else {
        await db
          .update(schema.jjNodes)
          .set({
            status: "error",
            statusNote: `生成失败：${humanizeTaskFailure(args.note ?? "未收到成片")}`,
          })
          .where(eq(schema.jjNodes.id, node.id));
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  /* Chat attachments (对话里能上传文件） — same
   * contract as the the user's own canvas: upload first, then name the
   * stored reference on the message. */
  jjUploadChatAttachment: defineAction({
    description:
      "Uploads one file attached to a chat message (image, video, audio, document, archive — any type, up to 25MB) and returns the stored reference the send action then names on the message.",
    request: z.object({
      fileName: z.string().min(1).max(200),
      mimeType: z.string().max(120),
      dataBase64: z.string().min(1).max(36_000_000),
    }),
    response: z.object({
      blobKey: z.string(),
      name: z.string(),
      mime: z.string(),
      size: z.number(),
    }),
    async handler(ctx, args) {
      const bytes = base64ToBytes(args.dataBase64);
      if (bytes.length === 0) throw new Error("上传的文件是空的");
      if (bytes.length > 25 * 1024 * 1024)
        throw new Error("文件太大：单个文件不能超过 25MB");
      const safe =
        args.fileName.replace(/[^\w.\-]+/g, "_").slice(-80) || "file";
      const key = `uploads/jjchat-${Date.now()}-${safe}`;
      await ctx.blobs.put(key, bytes, {
        contentType: args.mimeType || "application/octet-stream",
      });
      return {
        blobKey: key,
        name: args.fileName,
        mime: args.mimeType,
        size: bytes.length,
      };
    },
  }),

  jjChatList: defineAction({
    description:
      "Lists one chat history, oldest first. scope=canvas (default) is the in-canvas chat panel's own record; scope=portal is the portal homepage 九尾Agent's separate record — the two never mix (2026-11-24 split at the user's request).",
    request: z.object({
      scope: z.enum(["canvas", "portal"]).default("canvas"),
    }),
    response: z.object({
      messages: z.array(
        z.object({
          id: z.number(),
          role: z.enum(["user", "assistant"]),
          text: z.string(),
          state: z.enum(["done", "pending", "failed"]),
          attachments: z.array(jjChatAttachmentOut),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // Take the LATEST 200 messages (desc + limit), then flip back to
      // chronological order. Asc + limit would freeze the panel on the
      // oldest 200 forever once a deployment passes 200 messages.
      const rows = await db
        .select()
        .from(schema.jjChatMessages)
        .where(eq(schema.jjChatMessages.scope, args.scope))
        .orderBy(desc(schema.jjChatMessages.id))
        .limit(200);
      rows.reverse();
      return {
        messages: await Promise.all(
          rows.map(async (r) => ({
            id: r.id,
            role: r.role,
            text: r.text,
            state: r.state,
            attachments: await jjChatAttachmentsOut(ctx, r.attachmentsJson),
            createdAt: r.createdAt.toISOString(),
          })),
        ),
      };
    },
  }),

  jjChatSend: defineAction({
    description:
      "Sends a message in one of the two chat surfaces and stores both sides of the exchange in that surface's own record: scope=canvas (default) is the in-canvas chat panel, scope=portal is the portal homepage 九尾Agent — histories, context and the auto-video options-sheet return path are all scoped, never shared. model=canvas (default): the artifact's built-in Muse （画布 Muse) answers in-call via inference. model=own: an assistant placeholder is stored as pending and the deployer's own assistant writes the reply back through jjSaveChatReply. model=external: the reply comes from the user's own OpenAI-compatible endpoint (jj_api_settings chat channel, configured on the portal's 外部模型 page) via POST /chat/completions — the optional extModel names the specific model picked in the chat dropdown from the channel's checked quick-switch list (falling back to the channel's stored single model name when omitted), with the same system prompt and skill injection as the canvas path; an unconfigured channel or a provider error lands as an honest failure reply naming the real cause. Special route: a production instruction to make a full video from a topic/script （全自动长视频， segment count computed as ceil(total seconds / 10), 60s default) spawns the auto-video pipeline task instead — it builds everything in a NEW 九尾 project and reports progress through jjUpdateChatProgress and the final report through jjSaveChatReply. There is no UI entry for this; the chat instruction is the only trigger. Ask-first rule and pipeline flow: a rough one-liner topic first gets an options sheet （风格/时间段/地点场景/时长， marked 【全自动长视频·待选】) and the user's selection routes back into the pipeline; the pipeline runs this node chain: full-length script master node (「{title}完整剧本」), per-segment script nodes, one asset-prompt text node per segment, one image node per asset prompt (all assets first), one complete storyboard-prompt node wired from ALL asset nodes, split into per-segment storyboard nodes, each pulling a video node wired to the assets it needs; nodes are auto-named from their content （九尾 has no canvas groups, so nodes are laid out in flow order instead); character voice descriptions written into segment 1's video prompts anchor every later segment verbatim, and segments with lines also get an audio node dubbed through jjGenerateAudio (the external voice channel; the same voice_id per character across all segments); the automation ends when every segment video is generated. There is deliberately NO merge/edit route in 九尾： the pipeline ends with segment nodes unstitched on the new project's canvas. Skill library （九尾空间， internal-only): enabled jj_skills act as standing instructions for the 九尾Agent — when skillIds is omitted all enabled skills apply, when provided only the listed (still-enabled) ones do; their content is injected into the reply path (system prompt for canvas, task brief for own / auto-video), capped in total length with truncation honestly reported, and the response's usedSkills plus a note line on the stored reply name the skills that actually took effect this turn.",
    request: z.object({
      text: z.string().max(2000),
      model: z.enum(["canvas", "own", "external"]).default("canvas"),
      /* 外部通道具体用哪个模型（2026-11-24 多选）：对话下拉里逐个
         列出的是设置页勾选清单里的模型名，选中哪个就把名字经这里
         传进来，本轮就用它；省略 / 空 = 用设置里单个存的模型名。 */
      extModel: z.string().max(200).optional(),
      /* 对话归属：canvas = 画布内对话面板，portal = 门户首页九尾
         Agent。消息、上下文、待选回程都只在本 scope 内读写。 */
      scope: z.enum(["canvas", "portal"]).default("canvas"),
      /* Files riding with this message (already uploaded through
         jjUploadChatAttachment). A message may be files-only. */
      attachments: z.array(jjChatAttachmentIn).max(10).default([]),
      /* For the 画布 Muse path only: image attachments inlined by
         the client so the built-in model can actually see them. */
      inlineImages: z
        .array(
          z.object({
            dataBase64: z.string().min(1).max(8_000_000),
            mimeType: z.string(),
          }),
        )
        .max(2)
        .default([]),
      /* 九尾空间指令库：本轮勾选的技能 id。省略 = 全部启用中的技能
         都用；给了数组（含空数组）= 只用数组里仍处于启用状态的。 */
      skillIds: z.array(z.number()).max(50).optional(),
    }),
    response: z.object({
      reply: z.string(),
      pending: z.boolean(),
      /* 本轮实际注入的技能名（含被截断的），与回复末尾的标注一致。 */
      usedSkills: z.array(z.string()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (!args.text.trim() && args.attachments.length === 0)
        throw new Error("消息是空的：写点什么，或者先加一个文件再发");
      await db.insert(schema.jjChatMessages).values({
        scope: args.scope,
        role: "user",
        text: args.text,
        attachmentsJson: JSON.stringify(args.attachments),
      });
      const history = await db
        .select()
        .from(schema.jjChatMessages)
        .where(
          and(
            eq(schema.jjChatMessages.state, "done"),
            eq(schema.jjChatMessages.scope, args.scope),
          ),
        )
        .orderBy(desc(schema.jjChatMessages.id))
        .limit(12);
      const transcript = history
        .reverse()
        .map(
          (m) =>
            `${m.role === "user" ? "用户" : "Muse"}：${m.text}${m.role === "user" ? jjChatAttachmentSummary(parseJjChatAttachments(m.attachmentsJson)) : ""}`,
        )
        .join("\n");
      /* 九尾空间指令库：挑出本轮生效的技能（启用中 ∩ 本轮勾选；
         skillIds 省略时 = 全部启用中的），拼成指令块。三条回复路径
         （画布 Muse 推理、自己的 Muse 后台任务、全自动长视频
         流水线）共用这一份挑选结果，保证行为一致。 */
      const enabledSkillRows = await db
        .select()
        .from(schema.jjSkills)
        .where(eq(schema.jjSkills.enabled, 1))
        .orderBy(desc(schema.jjSkills.updatedAt));
      const pickedSkills =
        args.skillIds === undefined
          ? enabledSkillRows
          : enabledSkillRows.filter((s) => args.skillIds?.includes(s.id));
      const skillInfo = buildJjSkillBlock(pickedSkills);
      const skillNote = jjSkillNote(skillInfo);
      const skillBlockForPrompt =
        skillInfo.block.length > 0
          ? [
              "以下是用户在「九尾空间」里启用并为本轮勾选的技能指令（只在本空间内生效）。回答时必须遵循这些技能的规则、流程与格式；技能之间或与用户本轮要求冲突时，以用户本轮要求为准。",
              skillInfo.block,
            ].join("\n")
          : "";
      /* 全自动长视频  a production instruction in
       * the 九尾 chat routes to the pipeline task below instead of a
       * plain reply — regardless of the chat model picker, because
       * only the the deployer's assistant can run the pipeline. No UI entry
       * exists; this chat instruction is the only trigger. There is
       * deliberately NO merge/edit route in 九尾： merging lives only
       * on the main canvas, and this pipeline ends with the segment
       * nodes standing unstitched on the new project's canvas. */
      /* 全自动长视频·选项回程  same rule as the
         main canvas — if the latest assistant reply is the options
         sheet (it carries the 待选 marker), this message is the
         user's selection and routes back into the pipeline with the
         original topic attached. A fresh query is used because this
         send path inserts its own rows in a different order than the
         main canvas's history load. */
      let jjAutoVideoText = args.text;
      let jjAutoVideo = parseJjAutoVideoRequest(args.text);
      if (!jjAutoVideo) {
        const isCancelOrQuestion =
          /[？?]/.test(args.text) ||
          /取消|算了|不要了|不做了|先不做|别做/.test(args.text);
        if (!isCancelOrQuestion) {
          const lastRows = await db
            .select()
            .from(schema.jjChatMessages)
            .where(
              and(
                eq(schema.jjChatMessages.state, "done"),
                eq(schema.jjChatMessages.scope, args.scope),
              ),
            )
            .orderBy(desc(schema.jjChatMessages.id))
            .limit(8);
          const sheetIdx = lastRows.findIndex(
            (m) =>
              m.role === "assistant" &&
              m.text.includes("【全自动长视频·待选】"),
          );
          if (
            sheetIdx >= 0 &&
            lastRows.slice(0, sheetIdx).every((m) => m.role === "user")
          ) {
            const original = lastRows
              .slice(sheetIdx + 1)
              .find((m) => m.role === "user");
            const combined = `${args.text}｜作者选定（原题材：${original ? original.text : ""}）`;
            jjAutoVideo =
              parseJjAutoVideoRequest(`${combined} 做个视频`) ??
              parseJjAutoVideoRequest(combined);
            if (jjAutoVideo) jjAutoVideoText = combined;
          }
        }
      }
      if (jjAutoVideo) {
        const { totalSec, segments } = jjAutoVideo;
        const lastSegSec = totalSec - 10 * (segments - 1);
        const inserted = await db
          .insert(schema.jjChatMessages)
          .values({
            scope: args.scope,
            role: "assistant",
            text: "",
            state: "pending",
          })
          .returning({ id: schema.jjChatMessages.id });
        const pending = inserted[0];
        if (!pending) throw new Error("消息记录失败，请重试");
        const attachSummary = jjChatAttachmentSummary(args.attachments);
        const message = [
          `用户在画布空间（slug: ${ctx.slug}）的「九尾」共享画布对话里下了一条「全自动长视频」制作指令——这是九尾的一项底层能力（与九尾主画布同源，作者 2026-11-17 令接入九尾），没有按钮、没有界面入口：用户只说题材/剧本和时长，你就全自动把整片做出来，用户什么都不用动手。这不是闲聊，不要只回一段话就结束，要真正把下面整条流水线跑完。全部动作只用九尾自己的 jj 前缀动作，只动 jj 的项目和节点。`,
          `用户原话：${jjAutoVideoText}${attachSummary}`,
          ...(skillBlockForPrompt
            ? [
                `【本轮启用的九尾空间技能】用户在「九尾空间」里启用了下列技能、本轮也勾选了，做这条片子时要遵循它们的规则、流程与格式（与本流水线的铁律冲突时以铁律为准）：\n${skillBlockForPrompt}\n最终报告（jjSaveChatReply）末尾另起一行，一字不差写上：${skillNote}`,
              ]
            : []),
          `目标：总时长约 ${totalSec} 秒，共 ${segments} 段（段数 = 总时长 ÷ 10 秒、向上取整，已经算好，不要改），每段约 10 秒。`,
          `【第零步：先确定是否开启自动化、再判断要不要先问】先看用户原话的细节说全没有——细节没说全就等于自动化还没确认开启，先问清楚再开工。四样：①画面风格 ②时间段（时段或年代）③地点场景 ④总时长。用户给了完整剧本，或四样基本说全（风格、时间段、地点场景都有；时长没明说就按目标里的时长）——直接从第一步开始做，不要多问。但若只是一句大概的题材（例如「一个女孩在雨里等车」），四样缺了两样以上：不要新建项目、不要生成任何东西，先调用 jjUpdateChatProgress(messageId=${pending.id}) 写一句「题材有点大概，先请你选几项再开工」，再调用 jjSaveChatReply(messageId=${pending.id}) 发一张选项单、本次任务到此结束。选项单写法：一句话复述题材，然后只按缺的维度逐项列选项（已说全的维度不要再问）：风格给 4–6 个贴合题材的、时间段给 4–6 个、地点场景给 4–6 个、时长给 30 秒 / 60 秒 / 90 秒 / 120 秒四档；每项编号，说明回序号或直接说想法都行；选项单最后一行必须一字不差写上「【全自动长视频·待选】」（系统凭这行标记把用户的下一条选择消息送回这条流水线、合并成完整要求重新派你来做）。若用户原话里已经带了「作者选定（原题材：…）」的选择结果，说明已经选过了，直接开工、绝不要再问一遍。`,
          `【第一步：报进度 + 新建项目】先调用本空间的 jjUpdateChatProgress 动作（messageId=${pending.id}），写一句「已经开始全自动制作：先新建项目、写完整剧本，再逐段生成…」。然后调用 jjCreateProject 新建一个九尾项目，专门放这次的全部节点和视频：项目名按题材起一个贴切的名字（不要加日期后缀，不要问用户）。之后所有动作都用这个新项目的 id，用户正在看的其他项目一点不动。`,
          `【剧本先行：先写完整剧本，再按段拆开做】进了新项目先写剧本：按总时长 ${totalSec} 秒写一份完整剧本——完整故事线、每个出场人物、全部台词、镜头顺序，内容量够演满 ${totalSec} 秒；剧本先落成一个节点留在新项目画布上：jjCreateNode(projectId=新项目, kind="text")，再 jjUpdateNode 写入标题「{按题材取的片名}完整剧本」，prompt 和 content 都写剧本全文。它是全片的主文本，后面所有分段剧本都从它拆。写完剧本再拆段：按剧本顺序拆成 ${segments} 段（每段约 10 秒能演完的内容），同时定下全片统一设定并逐字写死：每个出场人物的外貌、发型、服装，固定场景的样貌，全片画面风格与色调（统一设定须与剧本一致）。后面每一段的剧情、出图提示词和视频提示词都从这份完整剧本里来——每段剧情是剧本对应段落的展开，不许另编一套、不许和剧本对不上。每一段的出图提示词和视频提示词都原样复用统一设定描述、一字不改。`,
          `【节点命名规矩：每个节点都按自己的内容取名】这条流水线建的每一个节点，标题都不许用默认名、不许用「剧情 / 参考图 / 视频提示词」这类通用词糊弄：一律写成「第N段·{短名}」，短名从这个节点自己的内容里提炼（剧情节点按本段剧情、图片节点按画面内容、视频提示词节点和视频节点按本段内容），一眼能看出这个节点装的是什么，例如「第2段·雨夜站台等车」「第2段·湿发少女近景」。同一段的几个节点各按各自内容取、名字彼此不同；第几段的前缀保留（用户靠它认顺序）。后面步骤里凡说「标题写第N段·…」都按这条规矩执行；@ 引用时必须写被引用节点的完整真实标题，不许写记错或简化的名字。`,
          `【@ 引用规矩：提示词里必须 @ 节点】写任何出图提示词、视频提示词、分镜提示词时，都要用 @ + 节点的完整真实标题，把对应的参考节点引上——人物图、场景图、道具图、音色音频节点、上一段视频，一个都不能漏：模型只看提示词正文和 @ 引用，才知道每个参考是谁、是什么；没 @ 上，就等于没给它参考。@ 和连线配套：凡 @ 了的节点，都要用 jjCreateEdge 把它连到正在写的这个节点上（参考清单靠连线决定）。同一人物、场景、道具在后面的段落再次出现时，不许凭文字重新生成一张新的：出图提示词里 @ 它第一次建好的资产图节点、连线连过来作参考出图，保持长相和样貌一致。`,
          `【全片铁律：禁字幕、禁文字】本片所有视频一律不加字幕、不加任何文字：每段的出图提示词和视频提示词里都要明确写上「画面纯净，无任何文字、字幕、标题、标语、水印或 logo」，视频提示词还要写明「无字幕、无字幕轨」。台词只靠表演传达，绝不烧字幕、不生成字幕轨；接续检查时发现画面里乱入文字，按漂移处理、重做该段。`,
          `【九尾通道的真实边界——不许谎称】九尾没有尾帧续接通道：参考只能以文字清单的形式传入生成（节点连线决定清单内容），拿不到上一段的真实尾帧作锚点。接续靠统一设定逐字复用 + 每段提示词写明承接上一段结尾画面（人物姿态、站位、场景状态）来锁，不许对用户谎称有尾帧锚定或 100% 保证接得上。配音已接通（外部模型「配音」通道，jjGenerateAudio）：有台词的段落，每段建一个音频节点、把该段台词写进节点 prompt，再调 jjGenerateAudio 生成真配音，音频节点连到对应段的视频节点上作参考；配音通道没配置好（jjGenerateAudio 会把缺什么写回节点）或某段生成失败时，不许假装有配音——台词照常写进各段剧情与提示词，最终回复里如实说明哪几段没配上、原因是什么。`,
          `【音色锚定】配音由 jjGenerateAudio 真生成（外部配音通道），音色锚定双轨并行：①提示词层面——第 1 段的视频提示词里给每个出声角色写明的音色描述（年龄感、声线、语气特点）就是全片锚点，把「角色 → 音色描述」写进统一设定存档；第 2 段起，同一角色在每段视频提示词里的音色描述必须与第 1 段逐字一致，不许换说法、不许漂移，为的是保持声音一致。新角色在首次出场那一段定下音色描述、补进表里，之后同样锚定。②配音生成层面——同一角色每段调 jjGenerateAudio 时用同一个音色：音频节点设置里的 voice（voice_id）全程一致，角色第一次配音用哪个音色就把「角色 → voice_id」补进统一设定存档，后面每段照抄；模型没有可选 voice_id（如按音色描述生成的）就把音色描述原样写进每段音频节点的 prompt 开头。最终回复里写明每个角色锚定的音色描述与实际用的音色。连线层面同样这样走：哪一段有现成的人物音色音频节点（用户上传或已有的），就把它单独连到下一段的视频节点上做参考音色（jjCreateEdge），下一段 prompt 里用 @ + 这个音频节点的完整真实标题引作参考音色，后面每段都这样往后传；某段配音生成失败或通道未配置时，那一段就以提示词里的音色描述锚定为准并如实标注未配音，不许假装有音频参考。九尾没有主体节点，九尾只走上面这条（有音色音频节点就往下传，没有就靠提示词里的音色描述锚定）。`,
          `【全片流程：按节点链分阶段做，不要逐段交错】完整流程是：题材 → 完整剧本（主文本，已在剧本先行里做完）→ 分段剧本（分文本）→ 每段一份资产提示词文本 → 按资产提示词逐个做资产图 → 全部资产连到一个完整分镜提示词文本 → 拆成单片段分镜提示词 → 每段拉视频节点、视频节点再拉它需要的资产节点 → 生成视频。下面分两个阶段照着做，不要逐段「剧本→图→视频」交错着来，更不许资产还没出齐就开生成视频。九尾没有分组功能，节点按流程顺序分区排开、不要混作一团。`,
          `【阶段二 · 分段剧本与资产：第 1..${segments} 段逐段做，全部从完整剧本拆、按完整剧本写】`,
          `1）分段剧本文本节点（分文本）：jjCreateNode(projectId=新项目, kind="text", x/y 按段序号排开，逐段往右下错开避免重叠），再 jjUpdateNode 写入标题「第N段·{按本段剧情取的短名}」（按命名规矩），prompt 和 content 都写这一段的剧本全文——从完整剧本里拆出来的本段剧情、人物动作、台词、镜头顺序，一字对应，不许另编。用 jjCreateEdge 把完整剧本节点连到这个分段剧本节点（fromNodeId=完整剧本节点，toNodeId=分段剧本节点）。`,
          `2）资产提示词文本节点：每段从它的分段剧本节点再开一个文本节点：jjCreateNode(kind="text")，jjUpdateNode 写入标题「第N段·{按内容取的短名}」（按命名规矩），prompt 和 content 都写这一段剧本需要的全部资产提示词——人物、场景、道具逐个列全，每个资产一条完整的出图提示词（带写死的统一设定原文 + 禁文字铁律）。用 jjCreateEdge 把分段剧本节点连到这个资产提示词节点。`,
          `3）资产图节点：资产提示词是文本，要逐个变成图：按资产提示词节点里的每一条提示词建一个图片节点 jjCreateNode(kind="image")，jjUpdateNode 写入标题「第N段·{按画面内容取的短名}」（按命名规矩）、prompt 写那一条出图提示词全文；jjCreateEdge 把资产提示词节点连到每个资产图节点；再调 jjGenerateImage(图片节点 id) 出图（同步返回，出图后用 jjGetProject 确认该节点 status=done）。第 2 段起，涉及承接的资产图在提示词里写明承接上一段结尾画面。全部 ${segments} 段的资产图都生成完、逐个确认已经出图，阶段二才算完——缺哪个资产先补哪个，不许带着缺资产进分镜阶段。`,
          `【阶段三 · 分镜与视频：全部资产出来之后才开始】`,
          `4）完整分镜提示词节点：建一个文本节点 jjCreateNode(kind="text")，jjUpdateNode 写入标题（按命名规矩按内容取，例如「{片名}·完整分镜」），prompt 和 content 都写全片完整分镜提示词——依据完整剧本和全部资产，把 ${segments} 段每一段的镜头、分镜画面、运镜、台词逐段写全。用 jjCreateEdge 把全部资产图节点都连到这个节点（资产是分镜的依据，连线必须连全）。`,
          `5）单片段分镜提示词节点：把完整分镜提示词按段拆开：每段建一个文本节点 jjCreateNode(kind="text")，jjUpdateNode 写入标题「第N段·{按本段内容取的短名}」（按命名规矩），prompt 和 content 都只写这一段的分镜提示词全文（与完整分镜里本段的部分一字不差）。用 jjCreateEdge 把完整分镜提示词节点连到每个单片段节点。`,
          `6）视频节点：每个单片段分镜提示词节点拉出一个视频节点：jjCreateNode(kind="video")，jjUpdateNode 写入标题「第N段·{按本段内容取的小标题}」、prompt（与本段单片段分镜提示词节点正文一字不差，保留 @ 引用和禁文字铁律）、settingsJson 写 {"aspect":"16:9","duration":"10s","model":"Muse Video"}（只有最后一段把 duration 改成 "${lastSegSec}s"——总时长除不尽时最后一段是余数，不许凑整）；用 jjCreateEdge 把单片段分镜提示词节点连到视频节点，再把这一段视频需要的资产图节点逐个连到视频节点（参考清单靠连线决定，必须连全）；prompt 里用 @ + 资产图节点的完整真实标题逐个引用这些资产，第 2 段起再 @ 上一段视频节点的完整标题。`,
          `7）生成并等待：jjGenerateVideo(视频节点 id) 发起这一段的视频生成（后台任务回填），然后轮询 jjGetProject(新项目 id)，等这一段节点 status 变成 done 或 error 再继续——一段约 2～3 分钟，耐心等。这一段没出片之前绝对不要发起下一段，也不要并发。`,
          `8）接续检查（第 2 段起，每段出片后必做）：拿这一段的开头画面跟上一段结尾应有的画面比对（按统一设定和承接描述核对）——画幅是否一致、有没有乱入文字、人物脸型/发型/服装有没有漂移、场景有没有跳。漂了就只重做这一段：jjUpdateNode 改准它的 prompt，再 jjGenerateVideo 重新生成；最多重做 2 次。2 次后仍接不上：如实记下、继续往下做，最后在回复里点名哪一段接续弱、用户可以点开那一段单独重做——不要整条重来，更不要谎称已经接上了。`,
          `9）失败如实：某一段节点 status 是 error，或某一步动作报错，就停下整条流水线，已经建好的节点和做好的段全部留在画布上，用 jjSaveChatReply(messageId=${pending.id}) 如实报告失败在第几段、真实原因是什么。不要谎报成功，不要拿别的内容冒充成片。`,
          `10）进度：每完成一段，调用 jjUpdateChatProgress(messageId=${pending.id}) 更新一句进度（例如「第 3/${segments} 段已出片，正在做第 4 段」），让用户在对话里能看到跑到哪了；每段节点自己的生成状态也会在新项目画布上同步显示。`,
          `【收尾：不拼接、不合并】${segments} 段全部出片后，流水线到此为止：各段视频节点就一段一个、原样留在新项目画布上。九尾没有合并/剪辑功能，不要调用任何拼接、不要假装能拼。最后调用 jjSaveChatReply(messageId=${pending.id}) 写最终报告：新项目名字、${segments} 段每段的状态、哪一段接续弱或重做过几次、配音通道的如实说明，并明确写一句：各段已全部留在新项目画布上、未拼接（九尾不做合并）。这次建的全部节点、连线、每段的提示词原文和 @ 引用都必须原样留在新项目画布上，不许删除、不许事后改写——用户要逐个点开看提示词怎么写、@ 了哪些节点，照着学。`,
          `【额度】只按上面流程真实发起：不并发、不超发、没漂移的段不重做、失败不偷偷重试。`,
        ].join("\n");
        const res = await ctx.agent.spawnTask(message, {
          expectsAction: "jjSaveChatReply",
          dedupeKey: `jj-auto-video-${pending.id}`,
        });
        if (!res.ok) {
          await db
            .update(schema.jjChatMessages)
            .set({
              state: "failed",
              text: `全自动长视频这次没能启动：${res.error}。可以再发一次试试。`,
            })
            .where(eq(schema.jjChatMessages.id, pending.id));
          ctx.invalidateQueries();
          return { reply: "", pending: false, usedSkills: skillInfo.usedNames };
        }
        ctx.invalidateQueries();
        return { reply: "", pending: true, usedSkills: skillInfo.usedNames };
      }
      if (args.model === "own") {
        /* 自己的 Muse（九尾）: the the deployer's assistant answers —
         * spawn the task and leave a pending placeholder the panel
         * polls until jjSaveChatReply fills it in. */
        const inserted = await db
          .insert(schema.jjChatMessages)
          .values({
            scope: args.scope,
            role: "assistant",
            text: "",
            state: "pending",
          })
          .returning({ id: schema.jjChatMessages.id });
        const pending = inserted[0];
        if (!pending) throw new Error("消息记录失败，请重试");
        const message = [
          `用户在画布空间（slug: ${ctx.slug}）的${args.scope === "portal" ? "门户首页「九尾Agent」对话区" : "「九尾」共享画布里、通过右下角对话"}给你发消息，并特意选了「自己的 Muse」这个通道来和你本人对话。${args.scope === "portal" ? "这是首页的对话通道（与画布内对话是两份独立记录，不要混为一谈）。" : "这是画布内的对话通道（与门户首页九尾Agent 的对话是两份独立记录，不要混为一谈）。"}`,
          transcript
            ? `最近的对话记录：\n${transcript}`
            : "（这是新对话的第一条消息）",
          ...(skillBlockForPrompt
            ? [
                `【本轮启用的九尾空间技能】用户在「九尾空间」里启用了下列技能、本轮也勾选了，回复时要遵循它们的规则、流程与格式（与用户本轮要求冲突时以用户本轮要求为准）：\n${skillBlockForPrompt}\n回复的最后一行一字不差写上：${skillNote}`,
              ]
            : []),
          ...(args.attachments.length > 0
            ? [
                `对话记录里列出的附带文件已经存进这个空间的对话附件里，用户在对话气泡里能看到、能打开；但这条对话通道里你打不开文件本体，就按文件名、类型和用户聊，不要假装已经看过或听过文件内容。`,
              ]
            : []),
          `请以你平时的身份和语气回复（用简体中文）。回复写好后，只调用本空间的 jjSaveChatReply 动作回填：messageId=${pending.id}，text 填你的回复全文。`,
          `这是一次纯对话：不要因为这条消息去修改画布或生成内容，也不要假装已经动手做了。`,
          `题材例外：如果用户这条消息是在给一个视频题材 / 剧情点子——哪怕只有一句大概（例如「一个女孩在雨里等车」），没问问题、也不是闲聊——不要当普通闲聊接话，也不要动手做任何东西：只回一张选项单让用户先选。选项单写法：一句话复述题材，然后逐项列出 风格（4–6 个贴合题材的）、时间段（4–6 个）、地点场景（4–6 个）、时长（30 秒 / 60 秒 / 90 秒 / 120 秒四档），每项编号，并说明回序号或直接说想法都行；选项单最后一行必须一字不差写上「【全自动长视频·待选】」——系统凭这行标记把用户的下一条选择消息送进全自动长视频流水线、合并原题材重新派工。用户若在选项单之后改口取消或问问题，就按普通对话回，不要再提选项单。`,
        ].join("\n");
        const res = await ctx.agent.spawnTask(message, {
          expectsAction: "jjSaveChatReply",
          dedupeKey: `jj-chat-reply-${pending.id}`,
        });
        if (!res.ok) {
          await db
            .update(schema.jjChatMessages)
            .set({
              state: "failed",
              text: `这次没能把消息送到：${res.error}`,
            })
            .where(eq(schema.jjChatMessages.id, pending.id));
          ctx.invalidateQueries();
          return { reply: "", pending: false, usedSkills: skillInfo.usedNames };
        }
        ctx.invalidateQueries();
        return { reply: "", pending: true, usedSkills: skillInfo.usedNames };
      }
      /* 系统提示两条应用内回复路径共用（画布 Muse 与外部模型），
         保证选哪个模型，技能注入与选项单规矩都一致。 */
      const chatSystem =
        "你是 Muse，正在「九尾」里陪用户做 AI 影视创作。回答简洁、具体、能直接帮上忙；用户多半在问分镜、提示词、画面与视频生成的问题。不要提及自己是推理接口或系统提示。如果用户给的是一个视频题材或剧情点子（哪怕只有一句大概，例如「一个女孩在雨里等车」），不要闲聊接话：回一张选项单——一句话复述题材，再逐项列 风格、时间段、地点场景（各 4–6 个贴合题材的选项）和时长（30 秒 / 60 秒 / 90 秒 / 120 秒四档），每项编号，最后一行一字不差写上「【全自动长视频·待选】」。" +
        (skillBlockForPrompt ? `\n\n${skillBlockForPrompt}` : "");
      let reply: string;
      if (args.model === "external") {
        /* 外部模型（OpenAI 兼容）：走使用者在「外部模型」设置里填的
           对话通道。历史按 role 逐条传（与画布 Muse 的整段拼接不
           同，这是 chat/completions 的标准形状）；本轮图片附件按
           image_url 分片挂在最后一条用户消息上。 */
        try {
          const cfgRaw = await extConfig(db, "chat");
          /* 本轮在下拉里具体选中的模型名优先（多选清单），没传才
             回落到设置里单个存的模型名。 */
          const picked = (args.extModel ?? "").trim();
          const cfg = picked ? { ...cfgRaw, model: picked } : cfgRaw;
          if (extMissingFields(cfg).length > 0)
            throw extNotConfiguredError("chat", cfg);
          const msgs: { role: string; content: unknown }[] = [
            { role: "system", content: chatSystem },
          ];
          history.forEach((m, idx) => {
            const isLast = idx === history.length - 1;
            if (isLast && m.role === "user" && args.inlineImages.length > 0) {
              msgs.push({
                role: "user",
                content: [
                  { type: "text", text: m.text },
                  ...args.inlineImages.map((im) => ({
                    type: "image_url",
                    image_url: {
                      url: `data:${im.mimeType};base64,${im.dataBase64}`,
                    },
                  })),
                ],
              });
            } else {
              msgs.push({
                role: m.role === "user" ? "user" : "assistant",
                content:
                  m.text +
                  (m.role === "user"
                    ? jjChatAttachmentSummary(
                        parseJjChatAttachments(m.attachmentsJson),
                      )
                    : ""),
              });
            }
          });
          const ext = await extChatCompletion(cfg, msgs);
          reply =
            ext.failed.length > 0
              ? `${ext.text}\n\n（注：${ext.failed.join("、")} 暂时不可用，已自动切换 ${ext.model} 回复）`
              : ext.text;
        } catch (e) {
          reply = `刚才回复失败了：${e instanceof Error ? e.message : String(e)}。可以再发一次试试。`;
        }
      } else {
        try {
          const result = await ctx.inference.complete(
            `对话记录：\n${transcript}\n\n请回复用户最后一条消息。`,
            {
              system: chatSystem,
              schema: z.object({ reply: z.string().min(1) }),
              ...(args.inlineImages.length > 0
                ? {
                    images: args.inlineImages.map((im) => ({
                      dataBase64: im.dataBase64,
                      mimeType:
                        im.mimeType === "image/png"
                          ? ("image/png" as const)
                          : ("image/jpeg" as const),
                      caption: "用户这条消息附带的图片",
                    })),
                  }
                : {}),
            },
          );
          reply = result.reply;
        } catch (e) {
          reply = `刚才回复失败了：${e instanceof Error ? e.message : String(e)}。可以再发一次试试。`;
        }
      }
      /* 本轮用了技能就在回复末尾标注一行（失败回复不标），让用户
         在对话里直接核对本轮生效的技能。 */
      const storedReply =
        skillNote && !reply.startsWith("刚才回复失败了")
          ? `${reply}\n\n${skillNote}`
          : reply;
      await db.insert(schema.jjChatMessages).values({
        scope: args.scope,
        role: "assistant",
        text: storedReply,
      });
      ctx.invalidateQueries();
      return { reply: storedReply, pending: false, usedSkills: skillInfo.usedNames };
    },
  }),

  jjSaveChatReply: defineAction({
    description:
      "Callback for the deployer's own assistant: fills in its reply to one pending canvas chat message (the 「自己的 Muse」 path of jjChatSend).",
    request: z.object({
      messageId: z.number(),
      text: z.string().min(1).max(20000),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjChatMessages)
        .where(eq(schema.jjChatMessages.id, args.messageId));
      if (!rows[0]) throw new Error("对话记录不存在");
      await db
        .update(schema.jjChatMessages)
        .set({ text: args.text, state: "done" })
        .where(eq(schema.jjChatMessages.id, args.messageId));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjUpdateChatProgress: defineAction({
    description:
      "Progress callback for the deployer's assistant during a long 九尾 chat task (the auto long-video pipeline): replaces the text of a still-pending assistant chat message so the user sees live progress in the chat panel. The message stays pending; the final report still lands through jjSaveChatReply. A no-op once the message is no longer pending.",
    request: z.object({
      messageId: z.number(),
      text: z.string().min(1).max(4000),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjChatMessages)
        .where(eq(schema.jjChatMessages.id, args.messageId));
      const row = rows[0];
      if (!row) throw new Error("对话记录不存在");
      if (row.state !== "pending") return { ok: true as const };
      await db
        .update(schema.jjChatMessages)
        .set({ text: args.text })
        .where(eq(schema.jjChatMessages.id, args.messageId));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  /* ---------------- 九尾数据 / 九尾空间（2026-11-24 门户改版） -------- */


  jjStats: defineAction({
    description:
      "Aggregates production statistics for the 九尾数据 page: project / node / edge counts, per-kind node counts, finished generations, total generation seconds, chat message count, director scene count, skill count, plus recent activity (latest nodes and projects).",
    request: z.object({}),
    response: z.object({
      projectCount: z.number(),
      deletedProjectCount: z.number(),
      nodeCount: z.number(),
      edgeCount: z.number(),
      nodesByKind: z.array(
        z.object({ kind: z.string(), count: z.number() }),
      ),
      generatedCount: z.number(),
      generatedByKind: z.array(
        z.object({ kind: z.string(), count: z.number() }),
      ),
      totalGenSeconds: z.number(),
      chatMessageCount: z.number(),
      sceneCount: z.number(),
      skillCount: z.number(),
      recentNodes: z.array(
        z.object({
          id: z.number(),
          projectId: z.number(),
          projectName: z.string(),
          kind: z.string(),
          title: z.string(),
          status: z.string(),
          createdAt: z.string(),
        }),
      ),
      recentProjects: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          createdAt: z.string(),
          lastOpenedAt: z.string(),
          nodeCount: z.number(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const projects = await db.select().from(schema.jjProjects);
      const liveProjects = projects.filter((p) => p.deletedAt == null);
      const nodes = await db.select().from(schema.jjNodes);
      const edges = await db.select({ id: schema.jjEdges.id }).from(schema.jjEdges);
      const chatRows = await db
        .select({ id: schema.jjChatMessages.id })
        .from(schema.jjChatMessages);
      const scenes = await db
        .select({ id: schema.ddScenes.id })
        .from(schema.ddScenes);
      const skills = await db
        .select({ id: schema.jjSkills.id })
        .from(schema.jjSkills);
      const byKind = new Map<string, number>();
      const genByKind = new Map<string, number>();
      let generatedCount = 0;
      let totalGenSeconds = 0;
      const countByProject = new Map<number, number>();
      for (const n of nodes) {
        byKind.set(n.kind, (byKind.get(n.kind) ?? 0) + 1);
        countByProject.set(n.projectId, (countByProject.get(n.projectId) ?? 0) + 1);
        if (n.status === "done") {
          generatedCount += 1;
          genByKind.set(n.kind, (genByKind.get(n.kind) ?? 0) + 1);
        }
        if (typeof n.genSeconds === "number") totalGenSeconds += n.genSeconds;
      }
      const projectName = new Map(liveProjects.map((p) => [p.id, p.name]));
      const recentNodes = [...nodes]
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, 12)
        .map((n) => ({
          id: n.id,
          projectId: n.projectId,
          projectName: projectName.get(n.projectId) ?? "（已删除的项目）",
          kind: n.kind,
          title: n.title,
          status: n.status,
          createdAt: n.createdAt.toISOString(),
        }));
      const recentProjects = [...liveProjects]
        .sort((a, b) => b.lastOpenedAt.getTime() - a.lastOpenedAt.getTime())
        .slice(0, 8)
        .map((p) => ({
          id: p.id,
          name: p.name,
          createdAt: p.createdAt.toISOString(),
          lastOpenedAt: p.lastOpenedAt.toISOString(),
          nodeCount: countByProject.get(p.id) ?? 0,
        }));
      const toArr = (m: Map<string, number>) =>
        [...m.entries()].map(([kind, count]) => ({ kind, count }));
      return {
        projectCount: liveProjects.length,
        deletedProjectCount: projects.length - liveProjects.length,
        nodeCount: nodes.length,
        edgeCount: edges.length,
        nodesByKind: toArr(byKind),
        generatedCount,
        generatedByKind: toArr(genByKind),
        totalGenSeconds: Math.round(totalGenSeconds * 10) / 10,
        chatMessageCount: chatRows.length,
        sceneCount: scenes.length,
        skillCount: skills.length,
        recentNodes,
        recentProjects,
      };
    },
  }),

  jjGetApiSettings: defineAction({
    description:
      "Reads the external-model (OpenAI-compatible) settings for the four channels (chat / image / video / voice): base URL, the primary model name and the checked model list (models — the user's quick-switch picks from the loaded model list) in full, but the API key only as hasKey + its last 4 characters — the full key never leaves the server.",
    request: z.object({}),
    response: z.object({
      channels: z.array(
        z.object({
          channel: z.enum(["chat", "image", "video", "voice"]),
          baseUrl: z.string(),
          model: z.string(),
          models: z.array(z.string()),
          hasKey: z.boolean(),
          keyHint: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const row = await loadExtSettingsRow(db);
      const pick = (
        channel: ExtChannel,
        baseUrl: string,
        apiKey: string,
        model: string,
        modelsJson: string,
      ) => ({
        channel,
        baseUrl,
        model,
        models: parseExtModelsJson(modelsJson),
        hasKey: apiKey.length > 0,
        keyHint: apiKey.length >= 4 ? apiKey.slice(-4) : apiKey ? "已存" : "",
      });
      return {
        channels: [
          pick("chat", row?.chatBaseUrl ?? "", row?.chatApiKey ?? "", row?.chatModel ?? "", row?.chatModelsJson ?? "[]"),
          pick("image", row?.imageBaseUrl ?? "", row?.imageApiKey ?? "", row?.imageModel ?? "", row?.imageModelsJson ?? "[]"),
          pick("video", row?.videoBaseUrl ?? "", row?.videoApiKey ?? "", row?.videoModel ?? "", row?.videoModelsJson ?? "[]"),
          pick("voice", row?.voiceBaseUrl ?? "", row?.voiceApiKey ?? "", row?.voiceModel ?? "", row?.voiceModelsJson ?? "[]"),
        ],
      };
    },
  }),

  jjSaveApiSettings: defineAction({
    description:
      "Saves one channel of the external-model settings (base URL + model name + the checked quick-switch model list, and the API key when a new one is provided). Omitting models keeps the stored list; omitting apiKey or passing an empty string keeps the stored key; clearKey=true wipes it. The key is stored server-side only and used solely to call the endpoint the user configured.",
    request: z.object({
      channel: z.enum(["chat", "image", "video", "voice"]),
      baseUrl: z.string().max(500),
      model: z.string().max(200),
      /* 勾选清单（多选）：省略 = 不改已存清单；给了数组（含空
         数组）= 以这份为准。服务端去空白、去重、上限 100 条。 */
      models: z.array(z.string().max(200)).max(100).optional(),
      apiKey: z.string().max(1000).optional(),
      clearKey: z.boolean().default(false),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const baseUrl = normalizeExtBaseUrl(args.baseUrl);
      if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
        throw new Error("接口地址要以 http:// 或 https:// 开头，例如 https://api.lk888.ai/v1");
      }
      const model = args.model.trim();
      const existing = await loadExtSettingsRow(db);
      const nextKey = (current: string): string => {
        if (args.clearKey) return "";
        const provided = (args.apiKey ?? "").trim();
        return provided ? provided : current;
      };
      const values = {
        chatBaseUrl: existing?.chatBaseUrl ?? "",
        chatApiKey: existing?.chatApiKey ?? "",
        chatModel: existing?.chatModel ?? "",
        chatModelsJson: existing?.chatModelsJson ?? "[]",
        imageBaseUrl: existing?.imageBaseUrl ?? "",
        imageApiKey: existing?.imageApiKey ?? "",
        imageModel: existing?.imageModel ?? "",
        imageModelsJson: existing?.imageModelsJson ?? "[]",
        videoBaseUrl: existing?.videoBaseUrl ?? "",
        videoApiKey: existing?.videoApiKey ?? "",
        videoModel: existing?.videoModel ?? "",
        videoModelsJson: existing?.videoModelsJson ?? "[]",
        voiceBaseUrl: existing?.voiceBaseUrl ?? "",
        voiceApiKey: existing?.voiceApiKey ?? "",
        voiceModel: existing?.voiceModel ?? "",
        voiceModelsJson: existing?.voiceModelsJson ?? "[]",
      };
      const modelsJson =
        args.models === undefined
          ? null
          : JSON.stringify(normalizeExtModels(args.models));
      if (args.channel === "chat") {
        values.chatBaseUrl = baseUrl;
        values.chatModel = model;
        values.chatApiKey = nextKey(values.chatApiKey);
        if (modelsJson !== null) values.chatModelsJson = modelsJson;
      } else if (args.channel === "image") {
        values.imageBaseUrl = baseUrl;
        values.imageModel = model;
        values.imageApiKey = nextKey(values.imageApiKey);
        if (modelsJson !== null) values.imageModelsJson = modelsJson;
      } else if (args.channel === "video") {
        values.videoBaseUrl = baseUrl;
        values.videoModel = model;
        values.videoApiKey = nextKey(values.videoApiKey);
        if (modelsJson !== null) values.videoModelsJson = modelsJson;
      } else {
        values.voiceBaseUrl = baseUrl;
        values.voiceModel = model;
        values.voiceApiKey = nextKey(values.voiceApiKey);
        if (modelsJson !== null) values.voiceModelsJson = modelsJson;
      }
      if (existing) {
        await db
          .update(schema.jjApiSettings)
          .set({ ...values, updatedAt: new Date() })
          .where(eq(schema.jjApiSettings.id, existing.id));
      } else {
        await db.insert(schema.jjApiSettings).values(values);
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  /* 把本通道已保存的接口地址 + Key 复制到其他通道（2026-12-31
     使用者要求：一把硅基流动 Key 接生图 / 生视频 / 配音）。全程在
     服务端完成：Key 不回传前端、不显示；目标通道原有的模型名与
     勾选清单保留不动（为空保持为空），只换地址和 Key。源通道还
     没保存地址或 Key 时如实报错，不复制空值把目标通道冲掉。 */
  jjCopyApiChannel: defineAction({
    description:
      "Copies one external-model channel's stored base URL and API key to the chosen other channels (chat/image/video/voice), entirely server-side: the key is never returned to the client or displayed, and each target channel keeps its own stored model name and checked model list. Fails honestly when the source channel has no stored base URL or key yet.",
    request: z.object({
      from: z.enum(["chat", "image", "video", "voice"]),
      to: z
        .array(z.enum(["chat", "image", "video", "voice"]))
        .min(1)
        .max(3),
    }),
    response: z.object({
      ok: z.literal(true),
      copiedTo: z.array(z.enum(["chat", "image", "video", "voice"])),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await loadExtSettingsRow(db);
      const stored: Record<ExtChannel, { baseUrl: string; apiKey: string }> = {
        chat: {
          baseUrl: existing?.chatBaseUrl ?? "",
          apiKey: existing?.chatApiKey ?? "",
        },
        image: {
          baseUrl: existing?.imageBaseUrl ?? "",
          apiKey: existing?.imageApiKey ?? "",
        },
        video: {
          baseUrl: existing?.videoBaseUrl ?? "",
          apiKey: existing?.videoApiKey ?? "",
        },
        voice: {
          baseUrl: existing?.voiceBaseUrl ?? "",
          apiKey: existing?.voiceApiKey ?? "",
        },
      };
      const src = stored[args.from];
      if (!src.baseUrl || !src.apiKey) {
        throw new Error(
          `${EXT_CHANNEL_LABEL[args.from]}通道还没保存好接口地址和 Key（缺：${[!src.baseUrl ? "接口地址" : "", !src.apiKey ? "API Key" : ""].filter(Boolean).join("、")}），先保存这条通道再复制。`,
        );
      }
      const targets = [...new Set(args.to)].filter((t) => t !== args.from);
      if (targets.length === 0) {
        throw new Error("先勾选至少一条要复制到的通道。");
      }
      const values = {
        chatBaseUrl: existing?.chatBaseUrl ?? "",
        chatApiKey: existing?.chatApiKey ?? "",
        chatModel: existing?.chatModel ?? "",
        chatModelsJson: existing?.chatModelsJson ?? "[]",
        imageBaseUrl: existing?.imageBaseUrl ?? "",
        imageApiKey: existing?.imageApiKey ?? "",
        imageModel: existing?.imageModel ?? "",
        imageModelsJson: existing?.imageModelsJson ?? "[]",
        videoBaseUrl: existing?.videoBaseUrl ?? "",
        videoApiKey: existing?.videoApiKey ?? "",
        videoModel: existing?.videoModel ?? "",
        videoModelsJson: existing?.videoModelsJson ?? "[]",
        voiceBaseUrl: existing?.voiceBaseUrl ?? "",
        voiceApiKey: existing?.voiceApiKey ?? "",
        voiceModel: existing?.voiceModel ?? "",
        voiceModelsJson: existing?.voiceModelsJson ?? "[]",
      };
      for (const t of targets) {
        if (t === "chat") {
          values.chatBaseUrl = src.baseUrl;
          values.chatApiKey = src.apiKey;
        } else if (t === "image") {
          values.imageBaseUrl = src.baseUrl;
          values.imageApiKey = src.apiKey;
        } else if (t === "video") {
          values.videoBaseUrl = src.baseUrl;
          values.videoApiKey = src.apiKey;
        } else {
          values.voiceBaseUrl = src.baseUrl;
          values.voiceApiKey = src.apiKey;
        }
      }
      if (existing) {
        await db
          .update(schema.jjApiSettings)
          .set({ ...values, updatedAt: new Date() })
          .where(eq(schema.jjApiSettings.id, existing.id));
      } else {
        await db.insert(schema.jjApiSettings).values(values);
      }
      ctx.invalidateQueries();
      return { ok: true as const, copiedTo: targets };
    },
  }),


  /* ---- Take 定版（2026-12-31 第二批） ---- */
  jjListTakes: defineAction({
    description:
      "Lists a media node's Takes (archived previous results plus the current one, which is backfilled as Take 1 for pre-existing nodes), each with its media URL, prompt/model snapshot, whether it is the current main display and whether it is the marked final （定版）.",
    request: z.object({ nodeId: z.number() }),
    response: z.object({
      takes: z.array(
        z.object({
          id: z.number(),
          mediaUrl: z.string().nullable(),
          mimeType: z.string().nullable(),
          prompt: z.string(),
          model: z.string(),
          note: z.string(),
          isFinal: z.boolean(),
          isCurrent: z.boolean(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node) throw new Error("节点不存在");
      const rows = await ensureCurrentTake(db, node);
      return {
        takes: await Promise.all(
          rows.map(async (t) => ({
            id: t.id,
            mediaUrl: await ctx.blobs.getUrl(t.blobKey),
            mimeType: t.mimeType,
            prompt: t.prompt,
            model: t.model,
            note: t.note,
            isFinal: t.isFinal === 1,
            isCurrent: t.blobKey === node.blobKey,
            createdAt: t.createdAt.toISOString(),
          })),
        ),
      };
    },
  }),

  jjSetFinalTake: defineAction({
    description:
      "Marks one Take as the node's final version （定版） and makes it the node's main display, so downstream references, the storyboard and exports all use it. The previously displayed result stays archived as its own Take.",
    request: z.object({ nodeId: z.number(), takeId: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node) throw new Error("节点不存在");
      if (node.status === "generating")
        throw new Error("正在生成中，生成完再切换定版");
      await ensureCurrentTake(db, node);
      const rows = await db
        .select()
        .from(schema.jjNodeTakes)
        .where(eq(schema.jjNodeTakes.id, args.takeId))
        .limit(1);
      const take = rows[0];
      if (!take || take.nodeId !== node.id) throw new Error("这个 Take 不存在");
      const all = await db
        .select()
        .from(schema.jjNodeTakes)
        .where(eq(schema.jjNodeTakes.nodeId, node.id));
      for (const t of all) {
        const want = t.id === take.id ? 1 : 0;
        if (t.isFinal !== want) {
          await db
            .update(schema.jjNodeTakes)
            .set({ isFinal: want })
            .where(eq(schema.jjNodeTakes.id, t.id));
        }
      }
      await db
        .update(schema.jjNodes)
        .set({
          blobKey: take.blobKey,
          mimeType: take.mimeType,
          status: "done",
          statusNote: `已设为定版（Take，${take.model || "模型未记录"}）`,
        })
        .where(eq(schema.jjNodes.id, node.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjDeleteTake: defineAction({
    description:
      "Deletes one archived Take of a node. The current main display cannot be deleted this way (switch the final version first); the media file is removed only when nothing else references it.",
    request: z.object({ takeId: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjNodeTakes)
        .where(eq(schema.jjNodeTakes.id, args.takeId))
        .limit(1);
      const take = rows[0];
      if (!take) throw new Error("这个 Take 不存在");
      const node = await getNode(db, take.nodeId);
      if (node && node.blobKey === take.blobKey)
        throw new Error("这是节点当前显示的版本，先把别的 Take 设为定版再删它");
      await db
        .delete(schema.jjNodeTakes)
        .where(eq(schema.jjNodeTakes.id, take.id));
      if (!(await blobReferencedElsewhere(db, take.blobKey, take.nodeId))) {
        await ctx.blobs.delete(take.blobKey).catch(() => undefined);
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  /* ---- 角色锁定包（2026-12-31 第二批） ---- */
  jjListCharacterPacks: defineAction({
    description:
      "Lists the space-level character lock packs (cross-project): name, reference type, lock strength, the six appearance lock layers, negative words and reference images with URLs.",
    request: z.object({}),
    response: z.object({
      packs: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          refType: z.enum(["face", "subject", "style"]),
          lockStrength: z.enum(["weak", "medium", "strong"]),
          face: z.string(),
          hair: z.string(),
          features: z.string(),
          body: z.string(),
          outfit: z.string(),
          signature: z.string(),
          negative: z.string(),
          images: z.array(
            z.object({
              blobKey: z.string(),
              mime: z.string(),
              url: z.string().nullable(),
            }),
          ),
          updatedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjCharacterPacks)
        .orderBy(asc(schema.jjCharacterPacks.id));
      return {
        packs: await Promise.all(
          rows.map(async (r) => ({
            id: r.id,
            name: r.name,
            refType: r.refType,
            lockStrength: r.lockStrength,
            face: r.face,
            hair: r.hair,
            features: r.features,
            body: r.body,
            outfit: r.outfit,
            signature: r.signature,
            negative: r.negative,
            images: await Promise.all(
              parsePackImages(r.imagesJson).map(async (im) => ({
                blobKey: im.blobKey,
                mime: im.mime,
                url: await ctx.blobs.getUrl(im.blobKey),
              })),
            ),
            updatedAt: r.updatedAt.toISOString(),
          })),
        ),
      };
    },
  }),

  jjSaveCharacterPack: defineAction({
    description:
      "Creates or updates a character lock pack (name, reference type face/subject/style, lock strength weak/medium/strong, six appearance lock layers and negative words). Reference images are managed separately and preserved on update.",
    request: z.object({
      id: z.number().optional(),
      name: z.string().trim().min(1).max(60),
      refType: z.enum(["face", "subject", "style"]).default("subject"),
      lockStrength: z.enum(["weak", "medium", "strong"]).default("medium"),
      face: z.string().max(500).default(""),
      hair: z.string().max(500).default(""),
      features: z.string().max(500).default(""),
      body: z.string().max(500).default(""),
      outfit: z.string().max(500).default(""),
      signature: z.string().max(500).default(""),
      negative: z.string().max(500).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const values = {
        name: args.name,
        refType: args.refType,
        lockStrength: args.lockStrength,
        face: args.face.trim(),
        hair: args.hair.trim(),
        features: args.features.trim(),
        body: args.body.trim(),
        outfit: args.outfit.trim(),
        signature: args.signature.trim(),
        negative: args.negative.trim(),
        updatedAt: new Date(),
      };
      let id = args.id ?? 0;
      if (id > 0) {
        await db
          .update(schema.jjCharacterPacks)
          .set(values)
          .where(eq(schema.jjCharacterPacks.id, id));
      } else {
        const inserted = await db
          .insert(schema.jjCharacterPacks)
          .values(values)
          .returning({ id: schema.jjCharacterPacks.id });
        id = inserted[0]?.id ?? 0;
      }
      ctx.invalidateQueries();
      return { id };
    },
  }),

  jjDeleteCharacterPack: defineAction({
    description:
      "Deletes a character lock pack. Already-generated results and canvas nodes that referenced it are untouched (they simply stop injecting the lock).",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.jjCharacterPacks)
        .where(eq(schema.jjCharacterPacks.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjUploadPackImage: defineAction({
    description:
      "Uploads one reference image into a character lock pack (png/jpeg, stored as an owned blob).",
    request: z.object({
      packId: z.number(),
      dataBase64: z.string().min(1).max(8_000_000),
      mimeType: z.string().max(60),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (args.mimeType !== "image/png" && args.mimeType !== "image/jpeg")
        throw new Error("角色参考图只收 png / jpeg");
      const rows = await db
        .select()
        .from(schema.jjCharacterPacks)
        .where(eq(schema.jjCharacterPacks.id, args.packId))
        .limit(1);
      const pack = rows[0];
      if (!pack) throw new Error("角色包不存在");
      const images = parsePackImages(pack.imagesJson);
      if (images.length >= 8) throw new Error("一个角色包最多 8 张参考图");
      const bytes = base64ToBytes(args.dataBase64);
      if (bytes.length === 0) throw new Error("上传的图片是空的");
      const key = `uploads/pack-${pack.id}-${Date.now()}`;
      await ctx.blobs.put(key, bytes, { contentType: args.mimeType });
      images.push({ blobKey: key, mime: args.mimeType });
      await db
        .update(schema.jjCharacterPacks)
        .set({ imagesJson: JSON.stringify(images), updatedAt: new Date() })
        .where(eq(schema.jjCharacterPacks.id, pack.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjAddPackImageFromNode: defineAction({
    description:
      "Adds an existing image node's picture to a character lock pack as a reference image (shared blob key, no byte copy).",
    request: z.object({ packId: z.number(), nodeId: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node || node.kind !== "image" || !node.blobKey)
        throw new Error("这个图片节点还没有图片");
      const rows = await db
        .select()
        .from(schema.jjCharacterPacks)
        .where(eq(schema.jjCharacterPacks.id, args.packId))
        .limit(1);
      const pack = rows[0];
      if (!pack) throw new Error("角色包不存在");
      const images = parsePackImages(pack.imagesJson);
      if (images.some((im) => im.blobKey === node.blobKey))
        throw new Error("这张图已经在这个角色包里了");
      if (images.length >= 8) throw new Error("一个角色包最多 8 张参考图");
      images.push({
        blobKey: node.blobKey,
        mime: node.mimeType ?? "image/png",
      });
      await db
        .update(schema.jjCharacterPacks)
        .set({ imagesJson: JSON.stringify(images), updatedAt: new Date() })
        .where(eq(schema.jjCharacterPacks.id, pack.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjRemovePackImage: defineAction({
    description:
      "Removes one reference image from a character lock pack (the underlying file stays if a node or Take still references it).",
    request: z.object({ packId: z.number(), blobKey: z.string().max(400) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjCharacterPacks)
        .where(eq(schema.jjCharacterPacks.id, args.packId))
        .limit(1);
      const pack = rows[0];
      if (!pack) throw new Error("角色包不存在");
      const images = parsePackImages(pack.imagesJson).filter(
        (im) => im.blobKey !== args.blobKey,
      );
      await db
        .update(schema.jjCharacterPacks)
        .set({ imagesJson: JSON.stringify(images), updatedAt: new Date() })
        .where(eq(schema.jjCharacterPacks.id, pack.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  /* ---- 批量队列+成本预估（2026-12-31 第二批） ---- */
  jjEstimateBatch: defineAction({
    description:
      "Estimates a batch generation run without enqueueing anything: per node the channel, model, estimated yuan from the editable price table (per image / per second by node duration / per 1000 characters by script length / free / Muse quota) and skip reasons, plus the total and whether any paid task is included.",
    request: z.object({
      projectId: z.number(),
      nodeIds: z.array(z.number()).min(1).max(100),
    }),
    response: z.object({
      items: z.array(
        z.object({
          nodeId: z.number(),
          nodeTitle: z.string(),
          kind: z.string(),
          channel: z.string(),
          model: z.string(),
          estYuan: z.number(),
          priceNote: z.string(),
          skipReason: z.string(),
        }),
      ),
      totalYuan: z.number(),
      hasPaid: z.boolean(),
      runnableCount: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rules = await loadPriceRules(db);
      const items: BatchEstimateItem[] = [];
      for (const id of [...new Set(args.nodeIds)]) {
        const node = await getNode(db, id);
        if (!node || node.projectId !== args.projectId) continue;
        items.push(await estimateBatchNode(db, node, rules));
      }
      const runnable = items.filter((i) => !i.skipReason);
      const totalYuan =
        Math.round(runnable.reduce((a, i) => a + i.estYuan, 0) * 100) / 100;
      return {
        items,
        totalYuan,
        hasPaid: runnable.some((i) => i.estYuan > 0),
        runnableCount: runnable.length,
      };
    },
  }),

  jjEnqueueBatch: defineAction({
    description:
      "Enqueues the runnable nodes as persisted batch tasks (queued) with their estimated cost snapshot. Execution is driven by the canvas client at the chosen concurrency through the existing generate actions; task state survives refresh.",
    request: z.object({
      projectId: z.number(),
      nodeIds: z.array(z.number()).min(1).max(100),
    }),
    response: z.object({
      batchId: z.string(),
      enqueued: z.number(),
      totalYuan: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rules = await loadPriceRules(db);
      const batchId = `b${Date.now()}`;
      let enqueued = 0;
      let total = 0;
      for (const id of [...new Set(args.nodeIds)]) {
        const node = await getNode(db, id);
        if (!node || node.projectId !== args.projectId) continue;
        const est = await estimateBatchNode(db, node, rules);
        if (est.skipReason) continue;
        await db.insert(schema.jjBatchTasks).values({
          batchId,
          projectId: args.projectId,
          nodeId: node.id,
          nodeTitle: est.nodeTitle,
          kind: est.kind,
          channel: est.channel,
          model: est.model,
          status: "queued",
          estYuan: est.estYuan,
          priceNote: est.priceNote,
        });
        enqueued += 1;
        total += est.estYuan;
      }
      ctx.invalidateQueries();
      return {
        batchId,
        enqueued,
        totalYuan: Math.round(total * 100) / 100,
      };
    },
  }),

  jjListBatchTasks: defineAction({
    description:
      "Lists a project's batch tasks newest first (status queued/running/done/failed/cancelled, channel, model, estimated yuan, error), for the queue panel and history.",
    request: z.object({ projectId: z.number() }),
    response: z.object({
      tasks: z.array(
        z.object({
          id: z.number(),
          batchId: z.string(),
          nodeId: z.number(),
          nodeTitle: z.string(),
          kind: z.string(),
          channel: z.string(),
          model: z.string(),
          status: z.enum(["queued", "running", "done", "failed", "cancelled"]),
          error: z.string(),
          estYuan: z.number(),
          priceNote: z.string(),
          createdAt: z.string(),
          updatedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjBatchTasks)
        .where(eq(schema.jjBatchTasks.projectId, args.projectId))
        .orderBy(desc(schema.jjBatchTasks.id))
        .limit(200);
      return {
        tasks: rows.map((r) => ({
          id: r.id,
          batchId: r.batchId,
          nodeId: r.nodeId,
          nodeTitle: r.nodeTitle,
          kind: r.kind,
          channel: r.channel,
          model: r.model,
          status: r.status,
          error: r.error,
          estYuan: r.estYuan,
          priceNote: r.priceNote,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
        })),
      };
    },
  }),

  jjUpdateBatchTask: defineAction({
    description:
      "Moves one batch task to a new status (the canvas queue runner claims queued tasks as running and records done/failed with the real error).",
    request: z.object({
      id: z.number(),
      status: z.enum(["queued", "running", "done", "failed", "cancelled"]),
      error: z.string().max(1000).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.jjBatchTasks)
        .set({
          status: args.status,
          error: args.error,
          updatedAt: new Date(),
        })
        .where(eq(schema.jjBatchTasks.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjCancelBatchTasks: defineAction({
    description:
      "Cancels queued batch tasks in a project (all of them, or only the listed ids). Running tasks are left to finish; their nodes keep generating.",
    request: z.object({
      projectId: z.number(),
      ids: z.array(z.number()).max(200).optional(),
    }),
    response: z.object({ cancelled: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjBatchTasks)
        .where(eq(schema.jjBatchTasks.projectId, args.projectId));
      let cancelled = 0;
      for (const r of rows) {
        if (r.status !== "queued") continue;
        if (args.ids && !args.ids.includes(r.id)) continue;
        await db
          .update(schema.jjBatchTasks)
          .set({ status: "cancelled", updatedAt: new Date() })
          .where(eq(schema.jjBatchTasks.id, r.id));
        cancelled += 1;
      }
      ctx.invalidateQueries();
      return { cancelled };
    },
  }),

  jjRetryFailedBatch: defineAction({
    description:
      "Re-queues only the failed batch tasks of a project so the queue runner picks them up again; cancelled tasks stay cancelled. Returns how many were re-queued.",
    request: z.object({ projectId: z.number() }),
    response: z.object({ requeued: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjBatchTasks)
        .where(eq(schema.jjBatchTasks.projectId, args.projectId));
      let requeued = 0;
      const seenNodes = new Set<number>();
      for (const r of rows) {
        if (r.status !== "failed") continue;
        if (seenNodes.has(r.nodeId)) continue;
        seenNodes.add(r.nodeId);
        await db
          .update(schema.jjBatchTasks)
          .set({ status: "queued", error: "", updatedAt: new Date() })
          .where(eq(schema.jjBatchTasks.id, r.id));
        requeued += 1;
      }
      ctx.invalidateQueries();
      return { requeued };
    },
  }),

  jjListPriceRules: defineAction({
    description:
      "Lists the editable batch-estimate price table (seeded once with the known SiliconFlow/OpenRouter/Muse unit prices).",
    request: z.object({}),
    response: z.object({
      rules: z.array(
        z.object({
          id: z.number(),
          modelPattern: z.string(),
          unit: z.string(),
          priceYuan: z.number(),
          note: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rules = await loadPriceRules(db);
      return {
        rules: rules.map((r) => ({
          id: r.id,
          modelPattern: r.modelPattern,
          unit: r.unit,
          priceYuan: r.priceYuan,
          note: r.note,
        })),
      };
    },
  }),

  jjSavePriceRule: defineAction({
    description:
      "Creates or updates one price-table rule (model name substring, unit per_image/per_kchar/per_second/free/quota, yuan price).",
    request: z.object({
      id: z.number().optional(),
      modelPattern: z.string().trim().min(1).max(100),
      unit: z.enum(["per_image", "per_kchar", "per_second", "free", "quota"]),
      priceYuan: z.number().min(0).max(10000),
      note: z.string().max(200).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const values = {
        modelPattern: args.modelPattern,
        unit: args.unit,
        priceYuan: args.priceYuan,
        note: args.note.trim(),
        updatedAt: new Date(),
      };
      let id = args.id ?? 0;
      if (id > 0) {
        await db
          .update(schema.jjPriceRules)
          .set(values)
          .where(eq(schema.jjPriceRules.id, id));
      } else {
        const inserted = await db
          .insert(schema.jjPriceRules)
          .values(values)
          .returning({ id: schema.jjPriceRules.id });
        id = inserted[0]?.id ?? 0;
      }
      ctx.invalidateQueries();
      return { id };
    },
  }),

  jjDeletePriceRule: defineAction({
    description: "Deletes one price-table rule.",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.jjPriceRules)
        .where(eq(schema.jjPriceRules.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjBatchStats: defineAction({
    description:
      "Batch queue history summary for the data page: task counts by status and total estimated yuan of finished tasks.",
    request: z.object({}),
    response: z.object({
      total: z.number(),
      done: z.number(),
      failed: z.number(),
      cancelled: z.number(),
      active: z.number(),
      estYuanDone: z.number(),
      estYuanAll: z.number(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.jjBatchTasks);
      const sum = (list: typeof rows) =>
        Math.round(list.reduce((a, r) => a + r.estYuan, 0) * 100) / 100;
      return {
        total: rows.length,
        done: rows.filter((r) => r.status === "done").length,
        failed: rows.filter((r) => r.status === "failed").length,
        cancelled: rows.filter((r) => r.status === "cancelled").length,
        active: rows.filter(
          (r) => r.status === "queued" || r.status === "running",
        ).length,
        estYuanDone: sum(rows.filter((r) => r.status === "done")),
        estYuanAll: sum(rows),
      };
    },
  }),

  jjTestApiConnection: defineAction({
    description:
      "Tests one external-model channel without generating anything: GET {baseUrl}/models with the stored key. Reports honestly whether the endpoint answered, whether the key was accepted, and whether the configured model name appears in the returned model list (when the provider returns one).",
    request: z.object({
      channel: z.enum(["chat", "image", "video", "voice"]),
    }),
    response: z.object({ ok: z.boolean(), note: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const cfg = await extConfig(db, args.channel);
      const label = EXT_CHANNEL_LABEL[args.channel];
      if (!cfg.baseUrl || !cfg.apiKey) {
        const missing = extMissingFields(cfg).filter((f) => f !== "模型名");
        return {
          ok: false,
          note: `${label}通道还没法测：缺${missing.join("、")}。先填好保存，再点测试。`,
        };
      }
      let res: Response;
      try {
        res = await extFetch(`${cfg.baseUrl}/models`, cfg.apiKey, { method: "GET" }, 30_000);
      } catch (e) {
        return { ok: false, note: e instanceof Error ? e.message : String(e) };
      }
      if (!res.ok) {
        return { ok: false, note: await extHttpErrorText(res) };
      }
      let modelNote = "";
      try {
        const data = (await res.json()) as { data?: { id?: unknown }[] };
        const ids = Array.isArray(data.data)
          ? data.data.map((m) => (typeof m?.id === "string" ? m.id : "")).filter(Boolean)
          : [];
        const wanted = [...new Set([cfg.model, ...cfg.models].filter(Boolean))];
        if (ids.length > 0 && wanted.length > 0) {
          const absent = wanted.filter((m) => !ids.includes(m));
          modelNote =
            absent.length === 0
              ? `；模型列表里有你填/勾的 ${wanted.length} 个模型名，对得上。`
              : `；但模型列表里没看到「${absent.join("」、「")}」（共 ${ids.length} 个模型），用这些名字生成时可能会报模型不存在，请核对。`;
        } else if (ids.length > 0) {
          modelNote = `；接口共返回 ${ids.length} 个模型。`;
        }
      } catch {
        modelNote = "";
      }
      return {
        ok: true,
        note: `连通成功：接口有响应、Key 被接受${modelNote}`,
      };
    },
  }),

  jjListApiModels: defineAction({
    description:
      "Loads the model list of one external-model channel: GET {baseUrl}/models with the stored key and returns the model ids (deduped, sorted) so the settings page can offer them as a multi-select checklist (the checked ones are saved via jjSaveApiSettings' models field and appear one-by-one in the outside model dropdowns for quick switching) instead of making the user type a model name from memory. Generates nothing and never returns the key.",
    request: z.object({
      channel: z.enum(["chat", "image", "video", "voice"]),
    }),
    response: z.object({
      ok: z.boolean(),
      note: z.string(),
      models: z.array(z.string()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const cfg = await extConfig(db, args.channel);
      const label = EXT_CHANNEL_LABEL[args.channel];
      if (!cfg.baseUrl || !cfg.apiKey) {
        const missing = extMissingFields(cfg).filter((f) => f !== "模型名");
        return {
          ok: false,
          note: `${label}通道还没法加载模型：缺${missing.join("、")}。先填好保存，再点加载模型。`,
          models: [],
        };
      }
      let res: Response;
      try {
        res = await extFetch(`${cfg.baseUrl}/models`, cfg.apiKey, { method: "GET" }, 30_000);
      } catch (e) {
        return {
          ok: false,
          note: e instanceof Error ? e.message : String(e),
          models: [],
        };
      }
      if (!res.ok) {
        return { ok: false, note: await extHttpErrorText(res), models: [] };
      }
      let ids: string[] = [];
      try {
        const data = (await res.json()) as { data?: { id?: unknown }[] };
        if (Array.isArray(data.data)) {
          ids = [
            ...new Set(
              data.data
                .map((m) => (typeof m?.id === "string" ? m.id.trim() : ""))
                .filter(Boolean),
            ),
          ].sort((a, b) => a.localeCompare(b));
        }
      } catch {
        ids = [];
      }
      if (ids.length === 0) {
        return {
          ok: false,
          note: "接口有响应，但没返回模型列表（/models 的返回形状和 OpenAI 兼容格式对不上），模型名请照旧手填。",
          models: [],
        };
      }
      return {
        ok: true,
        note: `已加载 ${ids.length} 个模型：在列表里勾选几个常用的（可多选），再点保存设置——勾中的会逐个出现在外面的模型下拉里，随时点一下就能切换；点模型名那一行仍是把它填进上面的输入框当单个默认模型。`,
        models: ids.slice(0, 2000),
      };
    },
  }),

  jjListSkills: defineAction({
    description:
      "Lists the skills stored in 九尾空间 (the 九尾Agent's internal instruction library), most recently updated first, each with its enabled flag. Skill bodies are only included when includeContent is true; otherwise content comes back empty.",
    /* 2026-12-30 加载失败修复：技能库长到 21 条、正文合计约 50 万字后，
       首页每次打开都把全部正文拉下来（只为显示勾选框里的名字），叠加
       首屏包体积在慢网络上超时、壳层报「无法加载此空间」。默认不再
       回传正文，只有九尾空间管理页（查看/编辑/启停要用到正文）才传
       includeContent: true。 */
    request: z.object({ includeContent: z.boolean().optional() }),
    response: z.object({
      skills: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          category: z.string(),
          description: z.string(),
          content: z.string(),
          enabled: z.boolean(),
          createdAt: z.string(),
          updatedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjSkills)
        .orderBy(desc(schema.jjSkills.updatedAt));
      return {
        skills: rows.map((r) => ({
          id: r.id,
          name: r.name,
          category: r.category,
          description: r.description,
          content: args.includeContent ? r.content : "",
          enabled: r.enabled === 1,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
        })),
      };
    },
  }),

  jjCreateSkill: defineAction({
    description:
      "Stores a new skill entry in 九尾空间; new skills start enabled so the 九尾Agent can use them right away.",
    request: z.object({
      name: z.string().trim().min(1).max(80),
      category: z.string().trim().max(30).default(""),
      description: z.string().trim().max(300).default(""),
      content: z.string().max(100000).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const inserted = await db
        .insert(schema.jjSkills)
        .values({
          name: args.name,
          category: args.category,
          description: args.description,
          content: args.content,
        })
        .returning({ id: schema.jjSkills.id });
      const row = inserted[0];
      if (!row) throw new Error("createSkill: insert returned no rows");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  jjUpdateSkill: defineAction({
    description:
      "Updates a stored skill entry in 九尾空间; pass enabled to flip whether the 九尾Agent uses it (the skills page's enable/disable toggle uses this same action).",
    request: z.object({
      id: z.number(),
      name: z.string().trim().min(1).max(80),
      category: z.string().trim().max(30).default(""),
      description: z.string().trim().max(300).default(""),
      content: z.string().max(100000).default(""),
      enabled: z.boolean().optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.jjSkills)
        .set({
          name: args.name,
          category: args.category,
          description: args.description,
          content: args.content,
          ...(args.enabled !== undefined
            ? { enabled: args.enabled ? 1 : 0 }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(schema.jjSkills.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjDeleteSkill: defineAction({
    description: "Deletes a stored skill entry from 九尾空间.",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.jjSkills).where(eq(schema.jjSkills.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

};

export const Actions = {
  ...jinjieActions,
  ...directorActions,
} satisfies ActionsModule;
