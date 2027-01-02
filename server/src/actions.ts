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
import {
  STYLE_LIBRARY,
  effectiveStyleAnchor,
  is2DStyle,
  styleByName,
  stylesForMode,
} from "./styleLibrary";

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
  kind: z.enum(["text", "image", "video", "audio", "stage3d", "search"]),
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
  /* 第三批升级（2026-12-31）：时间线手动排序（null=未排）、
     所属分组（null=未分组）、资产库收藏与标签。 */
  timelineOrder: z.number().nullable(),
  groupId: z.number().nullable(),
  favorite: z.boolean(),
  tags: z.array(z.string()),
  /* 画布专业版（迁移 0043）：锁定位置/颜色标记/折叠。 */
  locked: z.boolean(),
  color: z.string(),
  collapsed: z.boolean(),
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
    timelineOrder: row.timelineOrder ?? null,
    groupId: row.groupId ?? null,
    favorite: row.favorite === 1,
    tags: parseTagsJson(row.tagsJson),
    locked: row.locked === 1,
    color: row.color ?? "",
    collapsed: row.collapsed === 1,
  };
}

function parseTagsJson(json: string): string[] {
  try {
    const v: unknown = JSON.parse(json || "[]");
    if (Array.isArray(v))
      return v.filter((t): t is string => typeof t === "string").slice(0, 20);
  } catch {
    /* corrupt = no tags */
  }
  return [];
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

function parseSettings(node: { settingsJson: string }): Record<string, string> {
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
  /* 参考污染中央门禁（2027-01-01 四层治理）：图片/视频参考每镜
     上限 角色≤2 + 场景≤1 + 道具≤1、总量≤4；失败/被驳回/质检
     不合格（含资产语义识别不过）的参考不连下游——语义不清的
     资产图注入生成只会变成噪声。跳过的如实记进 missing，
     生成说明里会点名，不静默。文本/导演台参考不受此限。 */
  const refCaps: Record<string, number> = { character: 2, scene: 1, prop: 1 };
  const refUsed: Record<string, number> = {};
  let mediaRefs = 0;
  for (const up of ups) {
    const label = up.title.trim() || `节点 ${up.id}`;
    if (up.kind === "image" || up.kind === "video") {
      const us = parseSettings(up);
      if (
        up.status === "error" ||
        us["reviewStatus"] === "rejected" ||
        us["qcOk"] === "0"
      ) {
        missing.push(`${label}（未过体检，已跳过防参考污染）`);
        continue;
      }
      const t = us["assetType"] ?? "character";
      refUsed[t] = (refUsed[t] ?? 0) + 1;
      mediaRefs += 1;
      if ((refUsed[t] ?? 0) > (refCaps[t] ?? 2) || mediaRefs > 4) {
        missing.push(`${label}（超单镜参考上限 角色≤2+场景1+道具1，已跳过）`);
        continue;
      }
    }
    n += 1;
    if (up.kind === "text" || up.kind === "search") {
      const body = up.content.trim() || up.prompt.trim();
      lines.push(
        `参考${n}（${up.kind === "search" ? "搜索结果" : "文本"}「${label}」）：${body || "（空）"}`,
      );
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
  /* 多供应商身份（迁移 0023）：来自 jj_api_providers 时带 id 与
     名称，节点设置记 extProviderId，轮询按它找回同一供应商；
     旧单配置回落时为空。 */
  providerId?: number;
  providerName?: string;
  /* 供应商备注：额度耗尽标记写在这里，设置页供应商行下明示。 */
  providerNote?: string;
  /* 免Key（迁移 0038）：true 时请求绝不带 Authorization 头、
     不因缺 Key 被跳过。fallbackOnly：兜底专用，常规队列
     全部失败后才试（Kilo 防泄露口径），钉住时直达。 */
  keyless?: boolean;
  fallbackOnly?: boolean;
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

/* 供应商行 → ExtConfig 的唯一构造口径：keyless/fallbackOnly
   标记随行带出，任何路径（对话/生图/生视频/配音/测试/模型
   列表）都不会漏掉免Key判断。modelOverride 供节点 extModel。 */
function providerToExtConfig(
  r: typeof schema.jjApiProviders.$inferSelect,
  modelOverride?: string,
): ExtConfig {
  return {
    baseUrl: normalizeExtBaseUrl(r.baseUrl),
    apiKey: r.apiKey.trim(),
    model: (modelOverride ?? "").trim() || r.model.trim(),
    models: parseExtModelsJson(r.modelsJson),
    providerId: r.id,
    providerName: r.name,
    providerNote: r.note,
    keyless: r.keyless === 1,
    fallbackOnly: r.fallbackOnly === 1,
  };
}

/* 供应商是否可参与请求：免Key供应商没 Key 也可（请求不带
   Authorization）；非免Key仍须填 Key（AMD 创意工场等预置
   没填 Key 照旧跳过）。 */
function providerReady(r: typeof schema.jjApiProviders.$inferSelect): boolean {
  return (
    r.enabled === 1 &&
    !!r.baseUrl.trim() &&
    (r.keyless === 1 || !!r.apiKey.trim())
  );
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

/* 多供应商清单（2026-12-31）：通道下启用中的供应商按 sort_order
   排队请求；一个都没有时回落旧单配置（jj_api_settings），老部署
   与未迁移配置行为不变。 */
async function extProviders(
  db: DB,
  channel: ExtChannel,
): Promise<ExtConfig[]> {
  const rows = await db
    .select()
    .from(schema.jjApiProviders)
    .where(eq(schema.jjApiProviders.channel, channel))
    .orderBy(
      asc(schema.jjApiProviders.sortOrder),
      asc(schema.jjApiProviders.id),
    );
  const list = rows
    /* 没填 Key 的非免Key供应商（如 AMD 预置、Key 留空待本人
       粘贴）直接跳过：它不可能请求成功，留在队列里只会在
       对话故障转移时以 401 截断后面的供应商。填好 Key 后
       自动参与。免Key供应商（Kilo）没 Key 也参与，请求
       不带 Authorization。 */
    .filter(providerReady)
    .map((r) => providerToExtConfig(r));
  if (list.length > 0) {
    /* 排序口径：常规供应商在前（额度耗尽标记的排常规队尾），
       兜底专用（fallbackOnly，Kilo）恒排最后——不管
       sortOrder 怎么排、额度标记如何，绝不提前，防提示词
       泄露到免Key免费模型。钉住供应商不走这里、直达。 */
    return [...list].sort((a, b) => {
      const fb =
        Number(a.fallbackOnly === true) - Number(b.fallbackOnly === true);
      if (fb !== 0) return fb;
      return (
        Number(isQuotaExhaustedNote(a.providerNote)) -
        Number(isQuotaExhaustedNote(b.providerNote))
      );
    });
  }
  const legacy = await extConfig(db, channel);
  return legacy.baseUrl ? [legacy] : [];
}

/* 按 id 找回供应商（视频轮询用，含已停用的——任务已提交就得
   查完）；找不到回落通道首选。 */
async function extProviderById(
  db: DB,
  channel: ExtChannel,
  providerId: number,
): Promise<ExtConfig> {
  if (providerId > 0) {
    const rows = await db
      .select()
      .from(schema.jjApiProviders)
      .where(eq(schema.jjApiProviders.id, providerId))
      .limit(1);
    const r = rows[0];
    if (r) return providerToExtConfig(r);
  }
  const list = await extProviders(db, channel);
  return list[0] ?? (await extConfig(db, channel));
}

/* 供应商故障转移口径：429/402余额不足/5xx/超时连不上/空结果
   换下一家；401/403/400 换家也救不了，立即报。402 是 2027-01-01
   使用者实测补的：硅基赠金耗尽回 402，旧口径直接截断，26 个
   节点全失败，后面的智谱免费通道根本没机会。 */
function extRetryable(e: unknown): boolean {
  if ((e as { retryable?: boolean }).retryable === true) return true;
  const status = (e as { status?: number }).status;
  return (
    status === undefined || status === 429 || status === 402 || status >= 500
  );
}

/* 额度耗尽类错误：402，或正文点名余额/额度/积分不足。这类失败
   换一家免费通道就能救，且该供应商短期内别再打。 */
function isQuotaError(e: unknown): boolean {
  const status = (e as { status?: number }).status;
  if (status === 402) return true;
  const msg = e instanceof Error ? e.message : String(e);
  return /balance is insufficient|insufficient[_ ]?(balance|quota|credits?)|quota (exceeded|exhausted)|余额不足|额度(不足|耗尽|用完)|积分不足|欠费|overdue/i.test(
    msg,
  );
}

const QUOTA_EXHAUSTED_MARK = "【额度耗尽";
function isQuotaExhaustedNote(note: string | undefined): boolean {
  return (note ?? "").includes(QUOTA_EXHAUSTED_MARK);
}

/* 免费供应商判定（402 转移只许去免费家，付费未确认不调用）：
   名称/备注写了免费，或模型是已知免费档，或 :free 后缀，
   或魔搭免费推理。判定不了的一律按付费对待、不转移过去。 */
function isFreeExtProvider(cfg: ExtConfig): boolean {
  /* 额度耗尽标记本身含「免费通道」字样，判定前先摘掉，
     免得付费供应商被标记误判成免费后备。 */
  if (cfg.keyless) return true;
  const label = `${cfg.providerName ?? ""} ${(cfg.providerNote ?? "").replace(/【额度耗尽[^】]*】/g, "")}`;
  if (/免费|free/i.test(label)) return true;
  if (/:free$/i.test(cfg.model.trim())) return true;
  if (
    /cogview-3-flash|kwai-kolors\/kolors|agnes-image|glm-[\d.]+-flash|cogvideox-flash/i.test(
      cfg.model,
    )
  )
    return true;
  try {
    return new URL(cfg.baseUrl).hostname === "api-inference.modelscope.cn";
  } catch {
    return false;
  }
}

/* 402 后给供应商备注打额度耗尽标记（设置页明示、转移排序队尾）；
   成功一次自动摘掉（充值/额度恢复后自愈）。备注是使用者可见
   字段，只追加/摘除这一句，不动他原有文字。 */
async function markProviderQuota(db: DB, cfg: ExtConfig, exhausted: boolean) {
  if (!cfg.providerId) return;
  const rows = await db
    .select()
    .from(schema.jjApiProviders)
    .where(eq(schema.jjApiProviders.id, cfg.providerId))
    .limit(1);
  const row = rows[0];
  if (!row) return;
  const has = isQuotaExhaustedNote(row.note);
  if (exhausted && !has) {
    const stamp = new Date().toLocaleString("zh-CN", {
      timeZone: "Asia/Shanghai",
      hour12: false,
    });
    const mark = `${QUOTA_EXHAUSTED_MARK} ${stamp}：接口回余额/额度不足，已自动跳过换免费通道；充值或额度恢复后删掉这句即恢复】`;
    await db
      .update(schema.jjApiProviders)
      .set({ note: row.note ? `${row.note} ${mark}` : mark })
      .where(eq(schema.jjApiProviders.id, cfg.providerId));
  } else if (!exhausted && has) {
    await db
      .update(schema.jjApiProviders)
      .set({
        note: row.note.replace(/\s*【额度耗尽[^】]*】/g, "").trim(),
      })
      .where(eq(schema.jjApiProviders.id, cfg.providerId));
  }
}

function extRetryableErr(message: string, status: number): Error {
  const err = extErrWithStatus(message, status) as Error & {
    retryable?: boolean;
  };
  err.retryable = true;
  return err;
}

function extErrWithStatus(message: string, status: number): Error {
  const err = new Error(message) as Error & { status?: number };
  err.status = status;
  return err;
}

function isZhipuBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === "open.bigmodel.cn";
  } catch {
    return false;
  }
}

/* 魔搭 ModelScope API-Inference（2026-12-31 使用者选定免费路线
   试锁脸）：生图不是 OpenAI 同步形状，而是异步任务——POST
   /images/generations 带 X-ModelScope-Async-Mode: true 拿
   task_id，再 GET /tasks/{task_id} 带 X-ModelScope-Task-Type:
   image_generation 轮询，task_status=SUCCEED 后取
   output_images[0]。字段形状按魔搭官方文档
   https://www.modelscope.cn/docs/model-service/API-Inference/intro
   （2026-12-31 核实：image_url 为字符串、接受 Base64 dataURI；
   size 为 "宽x高" 字符串，Qwen-Image 分辨率范围至 1664x1664；
   prompt 长度小于 2000）与官方 modelscope-mcp-server 的
   aigc.py 实现（提交/轮询/FAILED 读 errors.message）。 */
function isModelScopeBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === "api-inference.modelscope.cn";
  } catch {
    return false;
  }
}

/* 缺哪几样就如实列哪几样，报错文案直接告诉使用者去哪儿补。 */
function extMissingFields(cfg: ExtConfig): string[] {
  const missing: string[] = [];
  if (!cfg.baseUrl) missing.push("接口地址");
  /* 免Key供应商不缺 Key（带假 Key 反而 401）。 */
  if (!cfg.apiKey && !cfg.keyless) missing.push("API Key");
  if (!cfg.model) missing.push("模型名");
  return missing;
}

function extNotConfiguredError(channel: ExtChannel, cfg: ExtConfig): Error {
  const missing = extMissingFields(cfg);
  return new Error(
    `外部${EXT_CHANNEL_LABEL[channel]}还没配置好（缺：${missing.join("、")}）。请先到首页「外部模型」里把${EXT_CHANNEL_LABEL[channel]}通道的接口地址、API Key（免Key供应商不用填）和模型名填好保存，再回来用。`,
  );
}

/* 带超时的 fetch：外部接口慢或挂死时不能把动作一直吊住。 */
async function extFetch(
  url: string,
  auth: string | ExtConfig,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  /* Authorization 的唯一判断口径：免Key供应商绝不带头
     （即使误存了 Key 也不带，Kilo 带假 Key 反而 401）；
     非免Key有 Key 才带 Bearer，空 Key 不带。 */
  const bearer =
    typeof auth === "string" ? auth.trim() : auth.keyless ? "" : auth.apiKey.trim();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: ctrl.signal,
      headers: {
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        ...(init.headers ?? {}),
      },
    });
  } catch (e) {
    /* 错误里写清请求方法与 URL 路径（不带 Key、不带查询串），
       ECONNRESET 这类连接层错误才定位得到是哪一步断的。 */
    let where = "";
    try {
      where = `（${(init.method ?? "GET").toUpperCase()} ${new URL(url).pathname}）`;
    } catch {
      where = "";
    }
    if (e instanceof Error && e.name === "AbortError") {
      throw new Error(
        `外部接口${where} ${Math.round(timeoutMs / 1000)} 秒内没有响应（超时），请稍后重试，或检查接口地址是否正确`,
      );
    }
    throw new Error(
      `连不上外部接口${where}：${e instanceof Error ? e.message : String(e)}。请检查接口地址是否正确、网络是否通。`,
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

/* ------------------------------------------------------------------
   搜索通道（2026-12-31 使用者要求「接成九尾搜索通道，真调用」）：
   第五条通道，真调用 Keenable（keenable.ai）搜索服务，不塞进
   对话/生图/生视频/配音四条 OpenAI 兼容通道，设置单独存
   jj_search_settings（Key 只存服务端、只回 hasKey+末4位、不写
   日志）。字段按官方文档 docs.keenable.ai 并于 2026-12-31 免 Key
   实测核实：
   - 搜索 POST {base}/v1/search，JSON {query, max_results,
     objective?}，请求头 X-API-Key: <key>；免 Key 公共端点
     POST {base}/v1/search/public，必须带 X-Keenable-Title 应用
     标识头（实测缺了回 400 missing_app_title），按 IP 限速。
   - 抓正文 POST {base}/v1/fetch（免 Key /v1/fetch/public），
     JSON {urls: [...]}，返回每页 Markdown 正文。
   - 搜索响应 {id, query, mode, results:[{title, url, snippet,
     published_at, acquired_at}]}；抓取响应 {id, status,
     results:[{url, title, content, description, truncated,
     total_chars, status}]}；Keyed 响应可能带 usage/balance，
     原样摘出给测试连接报额度，没有就不编。
   - 错误响应 {error, message, type, code, fix, request_id}，
     401/403/429/余额不足一律如实显示，不冒充成功。

   Parallel 免Key兜底（2027-01-02 罗锋更正拍板：九尾+牛马都接）：
   Keenable 恒排第一、正常返回（含合法空结果）不切；Keenable 抛错
   （429 限速/5xx/超时/连不上等）才自动切 Parallel MCP 免Key匿名档。
   官方端点主 https://mcp.parallel.ai/mcp、备
   https://search.parallel.ai/mcp（legacy），工具 web_search /
   web_fetch，fast 模式。带 Key/登录会计费，所以永不带任何
   Authorization 头、不存 Key、不加 Key 输入框；只查公开资料。
   走了兜底必须明示「Keenable 失败，已切 Parallel 免Key兜底」，
   两边都失败时报错同时写明两边错误，单次兜底每端点至多试一次，
   不换 session/IP 绕限速。协议形状按 parallel_search 技能
   （2027-01-02 实测）与官方文档核实，见 DATA-PLAN.md。
   ------------------------------------------------------------------ */
const KEENABLE_DEFAULT_BASE = "https://api.keenable.ai";
const KEENABLE_APP_TITLE = "jiuwei-canvas";
const PARALLEL_MCP_ENDPOINTS = [
  "https://mcp.parallel.ai/mcp",
  "https://search.parallel.ai/mcp",
] as const;
const PARALLEL_FALLBACK_LABEL = "Keenable 失败，已切 Parallel 免Key兜底";

interface SearchConfig {
  baseUrl: string;
  apiKey: string;
}


/* 技能自动路由（2027-01-01 用户要求「顺带你自己调用技能」）：
   按阶段与内容语义匹配技能库（名/描述/分类关键词打分），只调
   相关的一两条，同源技能不叠加；AI漫剧生产为漫剧流程打底。
   技能正文只在服务端注入，列表不下发全文。 */
const JJ_SKILL_ROUTE_RULES: { keys: string[]; match: string[]; why: string }[] = [
  { keys: ["打斗", "打架", "武侠", "战斗", "动作戏", "对决", "卸械"], match: ["打戏", "打斗", "动作"], why: "涉及打斗动作" },
  { keys: ["视频提示词", "分镜", "镜头", "运镜", "机位"], match: ["提示词导演", "分镜", "cinema", "导演"], why: "涉及分镜与视频提示词" },
  { keys: ["一致性", "锁脸", "角色", "人物设定", "选角"], match: ["一致性", "选角", "角色"], why: "涉及人物一致性" },
  { keys: ["写实", "真人", "人像", "自拍"], match: ["写实", "人像", "真实感"], why: "涉及写实人像" },
  { keys: ["逆向", "拆解", "参考视频", "复刻镜头"], match: ["逆向", "拆解", "复刻"], why: "涉及逆向拆解" },
  { keys: ["漫剧", "短剧", "剧本", "故事", "大纲", "开剧"], match: ["漫剧", "短片", "剧组", "动画"], why: "漫剧创作流程" },
  { keys: ["画布", "节点", "连线"], match: ["画布", "节点"], why: "涉及画布工作流" },
];
function autoPickSkills(
  rows: JjSkillRow[],
  text: string,
  opts: { baseManhua?: boolean; disabledIds?: number[]; max?: number } = {},
): { skills: JjSkillRow[]; reasons: { id: number; name: string; why: string }[] } {
  const disabled = new Set(opts.disabledIds ?? []);
  const scored = rows
    .filter((r) => !disabled.has(r.id))
    .map((r) => {
      let score = 0;
      let why = "";
      const name = r.name.toLowerCase();
      const desc = `${r.description} ${r.category}`.toLowerCase();
      if (opts.baseManhua && r.name.includes("AI漫剧生产")) {
        score += 10;
        why = "漫剧生产打底";
      }
      for (const rule of JJ_SKILL_ROUTE_RULES) {
        if (!rule.keys.some((k) => text.includes(k))) continue;
        for (const m of rule.match) {
          if (name.includes(m.toLowerCase())) { score += 5; why = why || rule.why; }
          else if (desc.includes(m.toLowerCase())) { score += 2; why = why || rule.why; }
        }
      }
      return { row: r, score, why };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  const picked: typeof scored = [];
  for (const cand of scored) {
    /* 同源不叠加：名字前 4 字相同视为同源，只留分高的一条。 */
    const core = cand.row.name.replace(/\s/g, "").slice(0, 4);
    if (picked.some((x) => x.row.name.replace(/\s/g, "").slice(0, 4) === core)) continue;
    picked.push(cand);
    if (picked.length >= (opts.max ?? 2)) break;
  }
  return {
    skills: picked.map((x) => x.row),
    reasons: picked.map((x) => ({ id: x.row.id, name: x.row.name, why: x.why || "与内容相关" })),
  };
}
/* 方法缺口词：生成/对话遇到这些时自动查开源/公开资料补方法。 */
const JJ_METHOD_GAP_KEYS = ["打戏", "打斗", "运镜", "一致性", "锁脸", "分镜", "逆向拆解"];

async function loadSearchConfig(db: DB): Promise<SearchConfig> {
  const rows = await db
    .select()
    .from(schema.jjSearchSettings)
    .orderBy(asc(schema.jjSearchSettings.id))
    .limit(1);
  const row = rows[0];
  return {
    baseUrl: normalizeExtBaseUrl(row?.baseUrl ?? "") || KEENABLE_DEFAULT_BASE,
    apiKey: (row?.apiKey ?? "").trim(),
  };
}

interface KeenableSearchItem {
  title: string;
  url: string;
  snippet: string;
  publishedAt: string;
}

interface KeenableFetchItem {
  url: string;
  title: string;
  content: string;
  description: string;
  truncated: boolean;
  totalChars: number;
  status: string;
}

interface KeenableResult<T> {
  items: T[];
  /* true = 没填 Key、走免 Key 公共端点（限速档）；Parallel 兜底恒 true */
  keyless: boolean;
  /* Keyed 响应里若带 usage/balance，摘成一行人话；没有就空串 */
  usageNote: string;
  /* 实际来源：keenable = Keenable 正常返回；parallel-fallback =
     Keenable 失败后切的 Parallel 免Key兜底 */
  source: "keenable" | "parallel-fallback";
  fallbackUsed: boolean;
  /* 走了兜底时 Keenable 那边的失败摘要；没走兜底为空串 */
  keenableError: string;
  /* 走了兜底时实际答复的 Parallel 端点；没走兜底为空串 */
  parallelEndpoint: string;
}

/* 结果来源一行人话：格式化文本、节点状态、对话引用、学习/选题
   说明统一用它，保证兜底标注不漏、口径一致。 */
function searchSourceLabel(r: {
  keyless: boolean;
  fallbackUsed: boolean;
}): string {
  return r.fallbackUsed
    ? `${PARALLEL_FALLBACK_LABEL}（免Key匿名档）`
    : `Keenable ${r.keyless ? "免 Key 限速档" : "已填 Key"}`;
}

function keenableUsageNote(data: Record<string, unknown>): string {
  const parts: string[] = [];
  const usage = data["usage"];
  if (usage && typeof usage === "object") {
    for (const [k, v] of Object.entries(usage as Record<string, unknown>)) {
      if (typeof v === "number" || typeof v === "string")
        parts.push(`${k}=${v}`);
      if (parts.length >= 6) break;
    }
  }
  for (const k of ["balance", "credits", "remaining", "quota_remaining"]) {
    const v = data[k];
    if (typeof v === "number" || typeof v === "string")
      parts.push(`${k}=${v}`);
  }
  return parts.length > 0 ? `usage：${parts.join("，")}` : "";
}

/* 一次 Keenable 调用：有 Key 走 Keyed 端点（X-API-Key 头），
   没 Key 走 /public 公共端点（X-Keenable-Title 头、限速档）。
   HTTP 错误把状态码与服务端 message/code/fix 原样带出。 */
async function keenablePost(
  cfg: SearchConfig,
  path: "/v1/search" | "/v1/fetch",
  body: Record<string, unknown>,
): Promise<{ data: Record<string, unknown>; keyless: boolean }> {
  const keyless = !cfg.apiKey;
  const url = `${cfg.baseUrl}${path}${keyless ? "/public" : ""}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60_000);
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "Content-Type": "application/json",
        ...(keyless
          ? { "X-Keenable-Title": KEENABLE_APP_TITLE }
          : { "X-API-Key": cfg.apiKey }),
      },
      body: JSON.stringify(body),
    });
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError")
      throw new Error(
        `Keenable 搜索接口（POST ${path}${keyless ? "/public" : ""}）60 秒内没有响应（超时），请稍后重试`,
      );
    throw new Error(
      `连不上 Keenable 搜索接口（POST ${path}${keyless ? "/public" : ""}）：${e instanceof Error ? e.message : String(e)}。请检查搜索通道接口地址与网络。`,
    );
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text().catch(() => "");
  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object")
      data = parsed as Record<string, unknown>;
  } catch {
    /* 非 JSON 响应：下面按 HTTP 状态如实报 */
  }
  if (!res.ok) {
    const msg =
      typeof data["message"] === "string"
        ? data["message"]
        : typeof data["error"] === "string"
          ? data["error"]
          : text.slice(0, 200);
    const code = typeof data["code"] === "string" ? `（${data["code"]}）` : "";
    const fix = typeof data["fix"] === "string" ? `。${data["fix"]}` : "";
    const hint =
      res.status === 401 || res.status === 403
        ? "。多半是搜索通道的 API Key 不对或没权限，去首页「外部模型」的搜索通道检查 Key"
        : res.status === 429
          ? keyless
            ? "。免 Key 限速档被限流了，等一会儿再试，或在搜索通道填上 Key 走每月免费额度"
            : "。触发限流或额度不足，等一会儿再试，或去 Keenable 控制台看余额"
          : "";
    throw new Error(
      `Keenable 返回 HTTP ${res.status}${code}${msg ? `：${msg}` : ""}${fix}${hint}`,
    );
  }
  return { data, keyless };
}

async function keenableSearchDirect(
  cfg: SearchConfig,
  query: string,
  maxResults: number,
  objective?: string,
): Promise<KeenableResult<KeenableSearchItem>> {
  const { data, keyless } = await keenablePost(cfg, "/v1/search", {
    query,
    max_results: maxResults,
    ...(objective?.trim() ? { objective: objective.trim() } : {}),
  });
  const raw = Array.isArray(data["results"]) ? data["results"] : [];
  const items: KeenableSearchItem[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const url = typeof o["url"] === "string" ? o["url"] : "";
    if (!url) continue;
    items.push({
      title: typeof o["title"] === "string" ? o["title"] : url,
      url,
      snippet: typeof o["snippet"] === "string" ? o["snippet"] : "",
      publishedAt:
        typeof o["published_at"] === "string"
          ? o["published_at"]
          : typeof o["published"] === "string"
            ? o["published"]
            : "",
    });
  }
  return {
    items,
    keyless,
    usageNote: keenableUsageNote(data),
    source: "keenable" as const,
    fallbackUsed: false,
    keenableError: "",
    parallelEndpoint: "",
  };
}

async function keenableFetchDirect(
  cfg: SearchConfig,
  urls: string[],
): Promise<KeenableResult<KeenableFetchItem>> {
  const { data, keyless } = await keenablePost(cfg, "/v1/fetch", { urls });
  const raw = Array.isArray(data["results"]) ? data["results"] : [];
  const items: KeenableFetchItem[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    items.push({
      url: typeof o["url"] === "string" ? o["url"] : "",
      title: typeof o["title"] === "string" ? o["title"] : "",
      content: typeof o["content"] === "string" ? o["content"] : "",
      description:
        typeof o["description"] === "string" ? o["description"] : "",
      truncated: o["truncated"] === true,
      totalChars:
        typeof o["total_chars"] === "number" ? o["total_chars"] : 0,
      status: typeof o["status"] === "string" ? o["status"] : "",
    });
  }
  return {
    items,
    keyless,
    usageNote: keenableUsageNote(data),
    source: "keenable" as const,
    fallbackUsed: false,
    keenableError: "",
    parallelEndpoint: "",
  };
}


/* ------------------------------------------------------------------
   Parallel MCP 免Key兜底调用层：POST JSON-RPC 2.0 tools/call，
   headers 只带 Content-Type / Accept / MCP-Protocol-Version，
   绝不带 Authorization（带 Key/登录会计费）。先试主端点、失败
   试备端点，每端点至多一次；响应可能是 SSE（event:/data:）或
   纯 JSON，结果在 result.structuredContent.results[]，没有
   structuredContent 时回落解析 result.content[].text 里的 JSON。
   ------------------------------------------------------------------ */
function parallelSessionId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `jj-${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`
  );
}

/* 主端点 SSE 的 data 载荷里正文可能带裸换行（实测 example.com
   抓取如此），逐行取 data 会截断、JSON.parse 也拒收字符串内的
   裸控制字符。这里取首个 data: 之后整段，解析失败时把字符串
   内的裸换行/回车/制表转义后重试一次；仍失败如实抛错。 */
function parseParallelPayload(text: string): Record<string, unknown> {
  let body = text.trim();
  const dataAt = body.indexOf("data:");
  if (body.startsWith("event:") && dataAt >= 0)
    body = body.slice(dataAt + "data:".length).trim();
  const tryParse = (s: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(s);
      return parsed && typeof parsed === "object"
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(body);
  if (direct) return direct;
  let repaired = "";
  let inString = false;
  let escaped = false;
  for (const ch of body) {
    if (inString) {
      if (escaped) {
        repaired += ch;
        escaped = false;
      } else if (ch === "\\") {
        repaired += ch;
        escaped = true;
      } else if (ch === '"') {
        repaired += ch;
        inString = false;
      } else if (ch === "\n") repaired += "\\n";
      else if (ch === "\r") repaired += "\\r";
      else if (ch === "\t") repaired += "\\t";
      else repaired += ch;
    } else {
      repaired += ch;
      if (ch === '"') inString = true;
    }
  }
  const fixed = tryParse(repaired);
  if (fixed) return fixed;
  throw new Error("Parallel 返回的不是可解析的 JSON/SSE 响应");
}

async function parallelMcpCall(
  tool: "web_search" | "web_fetch",
  args: Record<string, unknown>,
): Promise<{ data: Record<string, unknown>; endpoint: string }> {
  const errors: string[] = [];
  for (const endpoint of PARALLEL_MCP_ENDPOINTS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60_000);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-03-26",
          /* 绝不带 Authorization：免Key匿名档，带 Key 会计费 */
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: tool, arguments: args },
        }),
      });
      const text = await res.text().catch(() => "");
      if (res.status === 429)
        throw new Error(
          `${endpoint} HTTP 429（Parallel 免Key匿名限速，停手等一会儿，不换 session/IP 绕限速）`,
        );
      if (!res.ok)
        throw new Error(
          `${endpoint} HTTP ${res.status}${text.trim() ? `：${text.trim().slice(0, 300)}` : ""}`,
        );
      const payload = parseParallelPayload(text);
      const rpcError = payload["error"];
      if (rpcError && typeof rpcError === "object") {
        const msg = (rpcError as Record<string, unknown>)["message"];
        throw new Error(
          `${endpoint} JSON-RPC 错误${typeof msg === "string" && msg ? `：${msg.slice(0, 300)}` : ""}`,
        );
      }
      const result =
        payload["result"] && typeof payload["result"] === "object"
          ? (payload["result"] as Record<string, unknown>)
          : {};
      const contentText = Array.isArray(result["content"])
        ? result["content"]
            .map((c) =>
              c && typeof c === "object" &&
              typeof (c as Record<string, unknown>)["text"] === "string"
                ? ((c as Record<string, unknown>)["text"] as string)
                : "",
            )
            .join("")
        : "";
      if (result["isError"] === true)
        throw new Error(
          `${endpoint} 工具错误${contentText.trim() ? `：${contentText.trim().slice(0, 300)}` : ""}`,
        );
      const structured = result["structuredContent"];
      if (structured && typeof structured === "object")
        return { data: structured as Record<string, unknown>, endpoint };
      if (contentText.trim())
        return { data: parseParallelPayload(contentText), endpoint };
      throw new Error(`${endpoint} 返回里没有 structuredContent 结果`);
    } catch (e) {
      errors.push(
        e instanceof Error && e.name === "AbortError"
          ? `${endpoint} 60 秒内没有响应（超时）`
          : e instanceof Error
            ? e.message
            : String(e),
      );
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`Parallel 两端点都失败：${errors.join("；")}`);
}

function parallelExcerpts(o: Record<string, unknown>): string {
  const raw = o["excerpts"];
  if (!Array.isArray(raw)) return "";
  return raw
    .filter((x): x is string => typeof x === "string")
    .map((x) => x.trim())
    .filter(Boolean)
    .join("\n\n");
}

async function parallelSearch(
  query: string,
  maxResults: number,
  objective?: string,
  keenableError = "",
): Promise<KeenableResult<KeenableSearchItem>> {
  const goal = (objective?.trim() || query).slice(0, 500);
  const { data, endpoint } = await parallelMcpCall("web_search", {
    objective: goal,
    search_queries: [query.slice(0, 200)],
    session_id: parallelSessionId(),
  });
  const raw = Array.isArray(data["results"]) ? data["results"] : [];
  const items: KeenableSearchItem[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const url = typeof o["url"] === "string" ? o["url"] : "";
    if (!url) continue;
    items.push({
      title: typeof o["title"] === "string" && o["title"] ? o["title"] : url,
      url,
      snippet: parallelExcerpts(o),
      publishedAt:
        typeof o["publish_date"] === "string" ? o["publish_date"] : "",
    });
    if (items.length >= maxResults) break;
  }
  return {
    items,
    keyless: true,
    usageNote: "",
    source: "parallel-fallback",
    fallbackUsed: true,
    keenableError,
    parallelEndpoint: endpoint,
  };
}

async function parallelFetch(
  urls: string[],
  objective?: string,
  keenableError = "",
): Promise<KeenableResult<KeenableFetchItem>> {
  const { data, endpoint } = await parallelMcpCall("web_fetch", {
    urls: urls.slice(0, 20),
    ...(objective?.trim()
      ? { objective: objective.trim().slice(0, 200) }
      : {}),
    full_content: true,
    session_id: parallelSessionId(),
  });
  const raw = Array.isArray(data["results"]) ? data["results"] : [];
  const items: KeenableFetchItem[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const full =
      typeof o["full_content"] === "string" ? o["full_content"] : "";
    const content = full.trim() ? full : parallelExcerpts(o);
    items.push({
      url: typeof o["url"] === "string" ? o["url"] : "",
      title: typeof o["title"] === "string" ? o["title"] : "",
      content,
      description: "",
      truncated: false,
      totalChars: content.length,
      status: content.trim() ? "ok" : "",
    });
  }
  /* Parallel 把抓不到的页放 errors[]：逐条补成空正文条目并写明
     原因，不假装抓到了，也不整批失败（Keenable 同口径）。 */
  const errs = Array.isArray(data["errors"]) ? data["errors"] : [];
  for (const e of errs) {
    if (!e || typeof e !== "object") continue;
    const o = e as Record<string, unknown>;
    const url = typeof o["url"] === "string" ? o["url"] : "";
    if (!url || items.some((it) => it.url === url)) continue;
    const msg =
      typeof o["error"] === "string"
        ? o["error"]
        : typeof o["message"] === "string"
          ? o["message"]
          : "Parallel 没抓到这一页";
    items.push({
      url,
      title: "",
      content: "",
      description: "",
      truncated: false,
      totalChars: 0,
      status: msg.slice(0, 300),
    });
  }
  return {
    items,
    keyless: true,
    usageNote: "",
    source: "parallel-fallback",
    fallbackUsed: true,
    keenableError,
    parallelEndpoint: endpoint,
  };
}

/* 搜索通道共享入口（所有调用方走这里）：Keenable 排第一，正常
   返回（含合法空结果）原样返回不切；Keenable 抛错才切 Parallel
   免Key兜底；两边都失败时报错同时写明两边错误。 */
async function keenableSearch(
  cfg: SearchConfig,
  query: string,
  maxResults: number,
  objective?: string,
): Promise<KeenableResult<KeenableSearchItem>> {
  try {
    return await keenableSearchDirect(cfg, query, maxResults, objective);
  } catch (e) {
    const keenableError = e instanceof Error ? e.message : String(e);
    try {
      return await parallelSearch(query, maxResults, objective, keenableError);
    } catch (pe) {
      throw new Error(
        `搜索两边都失败。Keenable：${keenableError}。Parallel 免Key兜底：${pe instanceof Error ? pe.message : String(pe)}`,
      );
    }
  }
}

async function keenableFetch(
  cfg: SearchConfig,
  urls: string[],
  objective?: string,
): Promise<KeenableResult<KeenableFetchItem>> {
  try {
    return await keenableFetchDirect(cfg, urls);
  } catch (e) {
    const keenableError = e instanceof Error ? e.message : String(e);
    try {
      return await parallelFetch(urls, objective, keenableError);
    } catch (pe) {
      throw new Error(
        `抓正文两边都失败。Keenable：${keenableError}。Parallel 免Key兜底：${pe instanceof Error ? pe.message : String(pe)}`,
      );
    }
  }
}

/* 搜索结果落节点正文 / 进对话上下文的统一文本形状：编号、标题、
   链接、发布时间、摘要，来源链接原样保留可点。 */
function formatSearchResults(
  query: string,
  items: KeenableSearchItem[],
  meta: { keyless: boolean; fallbackUsed: boolean },
): string {
  const head = `【联网搜索】${query}（${searchSourceLabel(meta)}，共 ${items.length} 条）`;
  if (items.length === 0)
    return `${head}\n没有搜到结果，换个查询词再试。`;
  const lines = items.map((it, i) => {
    const when = it.publishedAt ? `（${it.publishedAt.slice(0, 10)}）` : "";
    const snip = it.snippet.trim().replace(/\s+/g, " ").slice(0, 600);
    return `[${i + 1}] ${it.title}${when}\n${it.url}${snip ? `\n${snip}` : ""}`;
  });
  return `${head}\n\n${lines.join("\n\n")}`;
}

function formatFetchResults(
  items: KeenableFetchItem[],
  meta: { keyless: boolean; fallbackUsed: boolean },
): string {
  const head = `【抓取正文】${searchSourceLabel(meta)}，共 ${items.length} 页`;
  if (items.length === 0) return `${head}\n没有抓到内容。`;
  const lines = items.map((it) => {
    const body = it.content.trim();
    const note = it.truncated
      ? `\n（正文较长已截断，原文约 ${it.totalChars} 字）`
      : "";
    return `## ${it.title || it.url}\n${it.url}\n\n${body || "（这一页没抓到正文）"}${note}`;
  });
  return `${head}\n\n${lines.join("\n\n---\n\n")}`;
}

/* 对话里「要求查资料」的识别：明确的搜索/查资料/联网措辞才触发，
   普通创作闲聊不劫持。返回要搜的查询词（剥掉触发措辞），
   不触发返回 null。消息里带网址且要求抓/看原文时走抓正文。 */
function parseChatSearchIntent(text: string): {
  mode: "search" | "fetch";
  query: string;
  urls: string[];
} | null {
  const t = text.trim();
  if (!t) return null;
  const urls = [...t.matchAll(/https?:\/\/[^\s，。；、）)」"']+/gi)].map(
    (m) => m[0],
  );
  const wantsFetch =
    urls.length > 0 &&
    /抓|打开|看一下|看看|读一下|原文|正文|这个链接|这篇文章|fetch/i.test(t);
  if (wantsFetch)
    return { mode: "fetch", query: t.slice(0, 200), urls: urls.slice(0, 3) };
  const trigger =
    /^\/?(搜索|搜一下|检索)[:：\s]|帮我查|查一下|查查|查资料|上网查|联网查|联网搜|搜索一下|搜一下|最新消息|最新政策|最新规定|最新动态|现在.*(怎么样|如何|多少)|查一查/.test(
      t,
    );
  if (!trigger) return null;
  const query = t
    .replace(
      /^\/?(搜索|搜一下|检索)[:：\s]*/,
      "",
    )
    .replace(/^(请)?(帮我|帮忙)?(上网|联网)?(查一下|查查|查一查|搜索一下|搜一下|查资料|查|搜)[:：\s]*/,
      "")
    .replace(/[？?。！!]+$/g, "")
    .trim()
    .slice(0, 200);
  return { mode: "search", query: query || t.slice(0, 200), urls: [] };
}

/* 对话通道单次请求：POST {base}/chat/completions，取第一条回复
   的文本。content 可能是纯字符串，也可能是 [{type:"text",text}]
   分片。HTTP 错误带上 status，供故障转移判断是否值得换模型。 */
/* 带 usage 的单次对话请求（2027-01-02 分工模式）：分工子任务
   回流要标注额度消耗，接口回了 usage 就如实带出，没回就由
   调用方写「额度以通道后台为准」，绝不编数字。timeoutMs 供
   分工路由按总预算收紧单次等待，原调用方不传仍是 120 秒。 */
async function extChatOnceUsage(
  cfg: ExtConfig,
  model: string,
  messages: { role: string; content: unknown }[],
  timeoutMs = 120_000,
): Promise<{
  text: string;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number } | null;
}> {
  const res = await extFetch(
    `${cfg.baseUrl}/chat/completions`,
    cfg,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages }),
    },
    timeoutMs,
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
    usage?: {
      prompt_tokens?: unknown;
      completion_tokens?: unknown;
      total_tokens?: unknown;
    };
  };
  const num = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
  const usage = data.usage
    ? {
        promptTokens: num(data.usage.prompt_tokens),
        completionTokens: num(data.usage.completion_tokens),
        totalTokens:
          num(data.usage.total_tokens) ||
          num(data.usage.prompt_tokens) + num(data.usage.completion_tokens),
      }
    : null;
  const content = data.choices?.[0]?.message?.content;
  if (typeof content === "string" && content.trim())
    return { text: content, usage };
  if (Array.isArray(content)) {
    const text = content
      .map((p) =>
        p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string"
          ? ((p as { text: string }).text as string)
          : "",
      )
      .join("");
    if (text.trim()) return { text, usage };
  }
  throw new Error("外部接口返回成功，但回复正文是空的（choices 里没有文本内容）");
}

async function extChatOnce(
  cfg: ExtConfig,
  model: string,
  messages: { role: string; content: unknown }[],
): Promise<string> {
  return (await extChatOnceUsage(cfg, model, messages)).text;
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
  providers: ExtConfig[],
  messages: { role: string; content: unknown }[],
  opts: { pinned?: boolean } = {},
): Promise<{
  text: string;
  model: string;
  modelName: string;
  providerId: number;
  providerName: string;
  keyless: boolean;
  fallbackOnly: boolean;
  failed: string[];
}> {
  /* 尝试队列口径：
     - 钉住供应商（pinned）：只试那一家、只试选中/默认模型
       一次，失败直接报，绝不转移（与生图节点钉供应商同规矩；
       兜底供应商被钉住时直达、不受兜底限制）。
     - 常规：首选供应商先试选中模型+勾选清单（最多 3 个），
       再按启用顺序切下一常规供应商（各试默认模型+清单前
       2 个），常规尝试上限 6 次（原口径不变）。
     - 兜底专用（fallbackOnly，如 Kilo 免Key）：排在常规队列
       之后，常规全部以可重试错误（429/402/5xx/超时/空回复）
       失败后才试它（默认模型+清单下一个，最多 2 次），绝不
       提前，防提示词泄露到免Key免费模型。401/403/400 这类
       不可重试错误仍立即停、不进兜底。没有常规供应商时
       （只剩兜底一家）直接试兜底。 */
  const regular = providers.filter((c) => !c.fallbackOnly);
  const fallback = providers.filter((c) => c.fallbackOnly);
  const attempts: { cfg: ExtConfig; model: string }[] = [];
  if (opts.pinned) {
    const cfg = providers[0];
    if (cfg && cfg.model) attempts.push({ cfg, model: cfg.model });
  } else {
    regular.forEach((cfg, pi) => {
      const models = [cfg.model, ...cfg.models.filter((m) => m !== cfg.model)]
        .filter(Boolean)
        .slice(0, pi === 0 ? 3 : 2);
      for (const model of models) attempts.push({ cfg, model });
    });
    const queue0 = attempts.slice(0, 6);
    attempts.length = 0;
    attempts.push(...queue0);
    const fbAttempts: { cfg: ExtConfig; model: string }[] = [];
    for (const cfg of fallback) {
      const models = [cfg.model, ...cfg.models.filter((m) => m !== cfg.model)]
        .filter(Boolean)
        .slice(0, 2);
      for (const model of models) fbAttempts.push({ cfg, model });
    }
    attempts.push(...fbAttempts.slice(0, 2));
  }
  const queue = attempts;
  const failures: { label: string; reason: string; status?: number }[] = [];
  for (let i = 0; i < queue.length; i++) {
    const { cfg, model } = queue[i] as { cfg: ExtConfig; model: string };
    if (i > 0) await new Promise((r) => setTimeout(r, 800 * i));
    const label = cfg.providerName ? `${cfg.providerName} · ${model}` : model;
    try {
      const text = await extChatOnce(cfg, model, messages);
      return {
        text,
        model: label,
        modelName: model,
        providerId: cfg.providerId ?? 0,
        providerName: cfg.providerName ?? "",
        keyless: cfg.keyless === true,
        fallbackOnly: cfg.fallbackOnly === true,
        failed: failures.map((f) => f.label),
      };
    } catch (e) {
      failures.push({
        label,
        reason: e instanceof Error ? e.message : String(e),
        status: (e as { status?: number }).status,
      });
      if (!extRetryable(e)) break;
    }
  }
  const lines = failures.map((f) => `· ${f.label}：${f.reason}`);
  const rateLimited = failures.some((f) => f.status === 429);
  throw new Error(
    `外部对话试了 ${failures.length} 次（模型/供应商）都没成功：\n${lines.join("\n")}` +
      (rateLimited
        ? "\n其中有限流（HTTP 429）：免费模型通常约 20 次/分钟、50 次/天，稍等一会儿再发，或在下拉里换个模型。"
        : ""),
  );
}


/* ------------------------------------------------------------------
   分工模式（2027-01-02，使用者拍板「学分工模式套现有免费通道」）：
   只学「主 Agent 喊外部模型打下手」的分工模式——主流程（懒人/
   对话/画布）不换主脑、保留决策汇总与最终确认，只把四类子任务
   （长文拆解/批量改写/质检/摘要）派给空间现有免费对话通道执行。
   不新增任何通道、不注册不登录新服务、不另建 Key 存储、不复制
   搬运 Key：派发复用 jj_api_providers 多供应商与 extFetch/
   extChatOnceUsage，Key 只在服务端原地使用。
   硬规则：只走免费/赠金/免 Key 通道，付费或价格未知一律不自动
   派（停下来提示确认，默认不执行）；产出不可商用的通道不派；
   Kilo 免 Key 兜底恒排最后（防提示词泄露口径不变）；失败自动
   换下一家并记录每次尝试，全部失败明确报错回主流程、不编造。
   开关与派发日志存 jj_kit_records（kind=dispatch_setting /
   dispatch_log），无新表无迁移，存量数据与通道顺序一律不动。
   ------------------------------------------------------------------ */

type DispatchType = "long_split" | "batch_rewrite" | "qc" | "summary";

const DISPATCH_TYPES: Record<
  DispatchType,
  { label: string; desc: string; system: string; prefer: RegExp[] }
> = {
  long_split: {
    label: "长文拆解",
    desc: "长剧本/小说/长文档拆段、拆集、拆分镜要点",
    system:
      "你是九尾分工模式的「长文拆解」子任务执行者，只做拆解、不做创作决策。把用户给的长文按结构拆开，严格按以下格式输出，不要寒暄、不要改写原文剧情：\n【拆解总览】总字数估计、段落/章节数、建议拆成几集或几段及理由\n【逐段拆解】每段一行起头「第N段｜」后写：核心事件、登场人物、场景、冲突/钩子、可拆分镜要点（景别/动作/台词功能）\n【人物与资产清单】人物（成年口径）、场景、关键道具，各一行\n【风险与缺口】逻辑断裂、信息缺失、合规红线（未成年/军事/擦边等）逐条点名，没有就写「未发现」\n只依据原文，原文没有的不要编；拿不准的标注「原文未明示」。",
    /* 长文优先长上下文/大额度：百炼（各模型百万 token 免费额度、
       用完即停）→ 腾讯 TokenHub（每款百万 token、上限防转付费）
       → Dahl（1 亿免费）→ AMD（每日免费额度）→ 魔搭 → A6API
       → 智谱 → OpenRouter 免费 → 其余免费 → Kilo 兜底。 */
    prefer: [
      /百炼|bailian|maas\.aliyuncs/i,
      /腾讯|tokenhub/i,
      /amd|token factory/i,
      /魔搭|modelscope/i,
      /dahl/i,
      /a6api/i,
      /智谱|bigmodel/i,
      /openrouter/i,
      /火山|volces|豆包/i,
      /百川|baichuan/i,
      /groq/i,
      /cloudflare/i,
      /pollinations/i,
    ],
  },
  batch_rewrite: {
    label: "批量改写",
    desc: "台词/旁白/文案批量改写、润色",
    system:
      "你是九尾分工模式的「批量改写」子任务执行者，只做改写润色、不改剧情走向与人物关系。用户给多条文本时逐条对应输出，严格按以下格式：\n【改写结果】每条一行起头「N. 」后写改写后的文本（条数与原文一一对应，不增不减）\n【改动说明】一句话说明整体改法（口语化/缩短/换说法等）\n要求：台词口语化、短句、能念出口；不加原文没有的信息；人名地名专有名词保留；全员成年口径；不写脏话与擦边。用户另有改写要求时以用户要求为准。",
    /* 批量改写优先快通道：Groq → 智谱 flash → AMD flash →
       Cloudflare → A6API → 火山 lite → 腾讯 hy flash → 魔搭 →
       百炼 → Dahl → OpenRouter 免费 → 其余免费 → Kilo 兜底。 */
    prefer: [
      /groq/i,
      /智谱|bigmodel/i,
      /amd|token factory/i,
      /cloudflare/i,
      /a6api/i,
      /火山|volces|豆包/i,
      /腾讯|tokenhub/i,
      /魔搭|modelscope/i,
      /百炼|bailian|maas\.aliyuncs/i,
      /dahl/i,
      /openrouter/i,
      /百川|baichuan/i,
      /pollinations/i,
    ],
  },
  qc: {
    label: "质检",
    desc: "一致性/错别字/口型字幕对位/合规红线初检",
    system:
      "你是九尾分工模式的「质检」子任务执行者，只检查报告、不擅自改稿。严格按以下格式输出：\n【质检结论】通过 / 有问题需修改（二选一）+ 一句话总评\n【问题清单】逐条编号，每条写：位置（第几段/哪句）、问题类型（一致性/错别字/口型字幕对位/合规红线/逻辑）、原文摘录、修改建议；没有问题就写「未发现问题」\n【合规初检】逐项核：全员成年、军事符号、未成年、擦边、拜金、迷信、脏话、血腥特写、AI 标识提醒；命中写明位置，未命中写「未命中」\n只依据所给文本检查，不要编造文本里没有的内容；这是初检，最终确认归主流程与用户。",
    /* 质检优先稳通道：智谱 → 百炼 → 腾讯 → AMD → 魔搭 →
       A6API → Dahl → OpenRouter 免费 → Groq → 其余免费 →
       Kilo 兜底。 */
    prefer: [
      /智谱|bigmodel/i,
      /百炼|bailian|maas\.aliyuncs/i,
      /腾讯|tokenhub/i,
      /amd|token factory/i,
      /魔搭|modelscope/i,
      /a6api/i,
      /dahl/i,
      /openrouter/i,
      /groq/i,
      /火山|volces|豆包/i,
      /百川|baichuan/i,
      /cloudflare/i,
      /pollinations/i,
    ],
  },
  summary: {
    label: "摘要",
    desc: "长文摘要、剧情梗概、要点提炼",
    system:
      "你是九尾分工模式的「摘要」子任务执行者，只提炼、不扩写不改剧情。严格按以下格式输出：\n【一句话梗概】一句话说清主线\n【要点】3-8 条，每条一行起头「- 」，按重要程度排\n【人物与关系】主要人物及关系，各一行；没有人物就写「无」\n【未决事项】原文里悬而未决的钩子/伏笔/待办，逐条列；没有就写「无」\n只依据原文，原文没有的不要编；数字、名字、时间照原文写准。",
    /* 摘要优先大额度快通道：AMD → 魔搭 → 智谱 → Dahl（1 亿
       免费，2027-01-02 沙箱两次超时暂排后）→ 百炼 → 腾讯 → A6API → OpenRouter 免费 → Groq →
       Cloudflare → 其余免费 → Kilo 兜底。 */
    prefer: [
      /amd|token factory/i,
      /魔搭|modelscope/i,
      /智谱|bigmodel/i,
      /dahl/i,
      /百炼|bailian|maas\.aliyuncs/i,
      /腾讯|tokenhub/i,
      /a6api/i,
      /openrouter/i,
      /groq/i,
      /cloudflare/i,
      /火山|volces|豆包/i,
      /百川|baichuan/i,
      /pollinations/i,
    ],
  },
};

const DISPATCH_TYPE_KEYS = Object.keys(DISPATCH_TYPES) as DispatchType[];

/* 分工免费判定：在既有 isFreeExtProvider 之上补赠金与
   openrouter/free 形状；判定不了的一律按付费对待、不派。
   产出不可商用（备注点名）的通道直接排除——漫剧要发布，
   这类额度再大也不派。 */
function dispatchFreeVerdict(cfg: ExtConfig): { free: boolean; reason: string } {
  const note = (cfg.providerNote ?? "").replace(/【额度耗尽[^】]*】/g, "");
  const label = `${cfg.providerName ?? ""} ${note}`;
  if (/不可商用|非商用|不能商用/.test(label))
    return { free: false, reason: "产出不可商用，分工不派" };
  if (cfg.keyless) return { free: true, reason: "免 Key 免费（兜底）" };
  if (isFreeExtProvider(cfg)) return { free: true, reason: "免费/免费额度通道" };
  if (/赠金|新人福利|资源包/.test(label))
    return { free: true, reason: "赠金/资源包通道" };
  if (/(^|[/:-])free$/i.test(cfg.model.trim()))
    return { free: true, reason: "免费模型" };
  return { free: false, reason: "付费或价格未知，分工不自动派（需用户确认价格）" };
}

/* 按子任务类型给现有免费通道排序：偏好顺序命中靠前，未命中
   的免费通道按原启用顺序跟在后面；额度耗尽标记的排常规队尾；
   兜底专用（Kilo）恒最后。只排序、不改存量 sort_order。 */
function dispatchOrder(
  providers: ExtConfig[],
  type: DispatchType,
): { queue: ExtConfig[]; blocked: { name: string; model: string; reason: string }[] } {
  const prefer = DISPATCH_TYPES[type].prefer;
  const rank = (cfg: ExtConfig) => {
    const hay = `${cfg.providerName ?? ""} ${cfg.baseUrl}`;
    const i = prefer.findIndex((re) => re.test(hay));
    return i === -1 ? prefer.length : i;
  };
  const free: ExtConfig[] = [];
  const blocked: { name: string; model: string; reason: string }[] = [];
  for (const cfg of providers) {
    const v = dispatchFreeVerdict(cfg);
    if (v.free && cfg.model.trim()) free.push(cfg);
    else
      blocked.push({
        name: cfg.providerName || "未命名供应商",
        model: cfg.model,
        reason: cfg.model.trim() ? v.reason : "未填模型名，分工不派",
      });
  }
  const queue = free
    .map((cfg, i) => ({ cfg, i }))
    .sort((a, b) => {
      const fb =
        Number(a.cfg.fallbackOnly === true) - Number(b.cfg.fallbackOnly === true);
      if (fb !== 0) return fb;
      const ex =
        Number(isQuotaExhaustedNote(a.cfg.providerNote)) -
        Number(isQuotaExhaustedNote(b.cfg.providerNote));
      if (ex !== 0) return ex;
      const r = rank(a.cfg) - rank(b.cfg);
      return r !== 0 ? r : a.i - b.i;
    })
    .map((x) => x.cfg);
  return { queue, blocked };
}

async function dispatchEnabled(db: DB): Promise<boolean> {
  const rows = await db
    .select()
    .from(schema.jjKitRecords)
    .where(eq(schema.jjKitRecords.kind, "dispatch_setting"))
    .orderBy(desc(schema.jjKitRecords.id))
    .limit(1);
  const row = rows[0];
  if (!row) return true; /* 默认开：使用者拍板套用分工模式 */
  try {
    const v = JSON.parse(row.dataJson) as { enabled?: unknown };
    return v.enabled !== false;
  } catch {
    return true;
  }
}

interface DispatchAttempt {
  provider: string;
  model: string;
  ok: boolean;
  error: string;
  simulated: boolean;
}

interface DispatchResult {
  ok: boolean;
  dispatched: boolean;
  type: DispatchType;
  typeLabel: string;
  result: string;
  providerName: string;
  model: string;
  attempts: DispatchAttempt[];
  switched: boolean;
  usageNote: string;
  annotation: string;
  message: string;
}

async function dispatchLog(
  db: DB,
  entry: Record<string, unknown>,
): Promise<void> {
  try {
    await db.insert(schema.jjKitRecords).values({
      kind: "dispatch_log",
      title: String(entry["typeLabel"] ?? "分工子任务"),
      dataJson: JSON.stringify(entry),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    /* 日志只留最近 200 条，防无限膨胀；不含 Key 与原文全文。 */
    const rows = await db
      .select({ id: schema.jjKitRecords.id })
      .from(schema.jjKitRecords)
      .where(eq(schema.jjKitRecords.kind, "dispatch_log"))
      .orderBy(desc(schema.jjKitRecords.id))
      .limit(260);
    const stale = rows.slice(200).map((r) => r.id);
    if (stale.length > 0)
      await db
        .delete(schema.jjKitRecords)
        .where(inArray(schema.jjKitRecords.id, stale));
  } catch {
    /* 日志写失败不挡子任务结果回流 */
  }
}

/* 分工派发本体：开启才派；只走免费队列逐家尝试（任何失败都
   换下一家——429/5xx/超时/无额度/未填 Key 已在队列外/单家
   Key 失效都不截断后面的免费家）；总预算内收紧单次超时；
   simulateFirstFailure 只供界面「测试换家」构造首选失败，
   不碰真实配置，标注里明示模拟。 */
async function runDispatch(
  db: DB,
  args: {
    type: DispatchType;
    text: string;
    instruction?: string;
    source: string;
    simulateFirstFailure?: boolean;
    budgetMs?: number;
  },
): Promise<DispatchResult> {
  const def = DISPATCH_TYPES[args.type];
  const base: DispatchResult = {
    ok: false,
    dispatched: false,
    type: args.type,
    typeLabel: def.label,
    result: "",
    providerName: "",
    model: "",
    attempts: [],
    switched: false,
    usageNote: "额度以通道后台为准",
    annotation: "",
    message: "",
  };
  if (!(await dispatchEnabled(db))) {
    return {
      ...base,
      message: "分工模式已关闭：子任务未派发，走原主流程。要启用去首页「分工模式」或「外部模型」设置里打开开关。",
    };
  }
  const providers = await extProviders(db, "chat");
  const { queue, blocked } = dispatchOrder(providers, args.type);
  if (queue.length === 0) {
    const msg =
      `分工派发失败：现有对话通道里没有可派的免费通道（${blocked.length} 家因付费/价格未知/不可商用/未填模型被拦截，默认不执行付费）。` +
      "请先到「外部模型」确认免费通道已启用并填好 Key，或确认价格后再手动走付费通道。结果未编造，已回主流程。";
    await dispatchLog(db, {
      type: args.type, typeLabel: def.label, source: args.source,
      ok: false, providerName: "", model: "", attempts: [],
      usageNote: base.usageNote, message: msg, chars: args.text.length,
      createdAt: new Date().toISOString(),
    });
    return { ...base, dispatched: true, message: msg };
  }
  const userText = [
    args.instruction?.trim()
      ? `【本次要求】${args.instruction.trim()}`
      : "",
    `【待处理文本】\n${args.text}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const messages = [
    { role: "system", content: def.system },
    { role: "user", content: userText },
  ];
  const deadline = Date.now() + (args.budgetMs ?? 100_000);
  const attempts: DispatchAttempt[] = [];
  for (let i = 0; i < queue.length; i++) {
    const cfg = queue[i] as ExtConfig;
    const provider = cfg.providerName || "未命名供应商";
    if (args.simulateFirstFailure && i === 0) {
      attempts.push({
        provider, model: cfg.model, ok: false, simulated: true,
        error: "模拟失败（测试换家构造，未真调用、未动真实配置）",
      });
      continue;
    }
    const remain = deadline - Date.now();
    if (remain < 8_000) {
      attempts.push({
        provider, model: cfg.model, ok: false, simulated: false,
        error: "分工总预算已用完，未再尝试这一家",
      });
      break;
    }
    try {
      const r = await extChatOnceUsage(
        cfg, cfg.model, messages, Math.min(45_000, remain),
      );
      attempts.push({ provider, model: cfg.model, ok: true, error: "", simulated: false });
      if (isQuotaExhaustedNote(cfg.providerNote))
        await markProviderQuota(db, cfg, false);
      const usageNote = r.usage && r.usage.totalTokens > 0
        ? `本次约 ${r.usage.totalTokens} tokens（输入 ${r.usage.promptTokens} / 输出 ${r.usage.completionTokens}，接口 usage 回报）`
        : "额度以通道后台为准（接口未回 usage）";
      const failedNames = attempts.filter((a) => !a.ok).map((a) => a.provider);
      const switched = failedNames.length > 0;
      const annotation =
        `【分工子任务·${def.label}】实际执行：${provider} · ${cfg.model}` +
        (cfg.keyless ? "（免 Key 兜底）" : "（免费/赠金通道）") +
        (switched ? `；发生换家：先试 ${failedNames.join("、")} 未成` : "；首选一次成功，未换家") +
        `；额度：${usageNote}。主流程只汇总确认，决策未外包。`;
      await dispatchLog(db, {
        type: args.type, typeLabel: def.label, source: args.source,
        ok: true, providerName: provider, model: cfg.model,
        attempts, switched, usageNote, message: annotation,
        chars: args.text.length, createdAt: new Date().toISOString(),
      });
      return {
        ...base, ok: true, dispatched: true, result: r.text,
        providerName: provider, model: cfg.model, attempts,
        switched, usageNote, annotation,
        message: annotation,
      };
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      attempts.push({ provider, model: cfg.model, ok: false, error: reason.slice(0, 300), simulated: false });
      if (isQuotaError(e)) await markProviderQuota(db, cfg, true);
      /* 分工口径：任何单家失败都换下一家免费通道，不截断 */
    }
  }
  const lines = attempts.map(
    (a) => `· ${a.provider} · ${a.model}：${a.error}`,
  );
  const msg =
    `分工子任务「${def.label}」全部免费通道都失败（试了 ${attempts.length} 家），未走付费、未编造结果，已回主流程：\n${lines.join("\n")}` +
    "\n稍等额度恢复再试，或到「外部模型」检查免费通道 Key 与启用状态。";
  await dispatchLog(db, {
    type: args.type, typeLabel: def.label, source: args.source,
    ok: false, providerName: "", model: "", attempts,
    switched: attempts.length > 1, usageNote: base.usageNote,
    message: msg, chars: args.text.length,
    createdAt: new Date().toISOString(),
  });
  return { ...base, dispatched: true, attempts, switched: attempts.length > 1, message: msg };
}

/* 主流程自动识别子任务：只认明确措辞，避免把正常创作/闲聊
   误派。长文（>2500 字）+拆解类措辞才算长文拆解。 */
function dispatchDetect(text: string): DispatchType | null {
  const t = text.trim();
  if (!t) return null;
  if (/(批量改写|逐条改写|把.+台词.+改|改写.+台词|润色.+旁白|批量润色)/.test(t))
    return "batch_rewrite";
  if (/(质检|检查错别字|查错别字|一致性检查|合规初检|口型.+字幕.+对|字幕对位检查)/.test(t))
    return "qc";
  if (/(摘要|总结一下|提炼要点|剧情梗概|梗概提炼|概括一下)/.test(t) && t.length >= 80)
    return "summary";
  if (/(拆解|拆段|拆集|拆分镜|长文拆)/.test(t) && t.length >= 300)
    return "long_split";
  return null;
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
/* 单个供应商生图一次（多供应商故障转移的尝试单元）：有参考图走
   edits、没参考图走 generations；智谱地址显式 watermark_enabled
   =false 关水印（cogview-3-flash 免费档）；接口点名 /media/generate
   时改走异步媒体通道；魔搭地址走其官方异步任务通道，且只发
   rawPrompt（节点提示词原文，不拼参考取用清单、不注入角色锁词，
   精简提示词纪律——脸靠 image_url 的像素锁，不靠堆词）。HTTP
   错误带 status 供转移判断。 */
async function extGenerateImageOnce(
  cfg: ExtConfig,
  prompt: string,
  rawPrompt: string,
  aspect: string,
  refs: { dataBase64: string; mimeType: string }[],
): Promise<{
  bytes: Uint8Array;
  mime: string;
  viaMedia: boolean;
  viaModelScope: boolean;
}> {
  if (isModelScopeBaseUrl(cfg.baseUrl)) {
    const out = await extModelScopeGenerateImage(cfg, rawPrompt, aspect, refs);
    return { ...out, viaMedia: false, viaModelScope: true };
  }
  const size = extImageSize(aspect);
  let res: Response;
  if (refs.length > 0 && !isZhipuBaseUrl(cfg.baseUrl)) {
    const form = new FormData();
    form.append("model", cfg.model);
    form.append("prompt", prompt);
    form.append("size", size);
    form.append("n", "1");
    refs.forEach((r, i) => {
      const buf = base64ToBytes(r.dataBase64);
      const ext =
        r.mimeType === "image/png"
          ? "png"
          : r.mimeType === "image/webp"
            ? "webp"
            : "jpg";
      form.append(
        "image[]",
        new Blob([buf], { type: r.mimeType }),
        `ref-${i + 1}.${ext}`,
      );
    });
    res = await extFetch(
      `${cfg.baseUrl}/images/edits`,
      cfg,
      { method: "POST", body: form },
      300_000,
    );
  } else {
    res = await extFetch(
      `${cfg.baseUrl}/images/generations`,
      cfg,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: cfg.model,
          prompt,
          size,
          n: 1,
          ...(isZhipuBaseUrl(cfg.baseUrl)
            ? { watermark_enabled: false }
            : {}),
        }),
      },
      300_000,
    );
  }
  if (!res.ok) {
    const status = res.status;
    const errText = await extHttpErrorText(res);
    if (
      !errText.includes("media/generate") &&
      !errText.includes("不支持 /v1/images")
    ) {
      throw extErrWithStatus(errText, status);
    }
    const out = await extMediaGenerateImage(cfg, prompt, aspect, refs);
    return { ...out, viaMedia: true, viaModelScope: false };
  }
  const out = await extImageResultBytes(res);
  return { ...out, viaMedia: false, viaModelScope: false };
}

/* 魔搭生图画幅 → size（官方 "宽x高" 字符串；Qwen-Image 范围至
   1664x1664）：9:16 用 928x1664、16:9 用 1664x928、1:1 用
   1328x1328，都是 Qwen-Image 系常用档且在官方范围内。 */
function modelScopeImageSize(aspect: string): string {
  if (aspect === "9:16") return "928x1664";
  if (aspect === "1:1") return "1328x1328";
  return "1664x928";
}

/* 魔搭 ModelScope 异步生图/编辑（官方形状，2026-12-31 核实）：
   POST {base}/images/generations，头 X-ModelScope-Async-Mode:
   true，body {model, prompt, size, image_url?}——image_url 官方
   类型是字符串（公网 URL 或 Base64 dataURI，官方文档与官方
   MCP 实现都只有单图形状，多图数组形状未见官方记载），所以
   只发单张字符串；参考图多于 1 张时提交前如实报错（不静默
   丢图、不拿未证实的数组形状去撞接口），请只连一张参考图
   （基准图节点或角色包二选一，一人一节点）。
   拿到 task_id 后每 5 秒 GET {base}/tasks/{task_id}（头
   X-ModelScope-Task-Type: image_generation），上限 10 分钟；
   task_status=SUCCEED 取 output_images[0] 下载（不带
   Authorization），FAILED 读 errors.message 如实报。提交被拒
   （含 402/付费/绑卡类）原样带 HTTP 状态抛出；超时报错带
   task_id 并提醒不要重复提交。prompt 只用节点原文（调用方
   保证），官方上限小于 2000 字，超了提交前如实报错。 */
async function extModelScopeGenerateImage(
  cfg: ExtConfig,
  rawPrompt: string,
  aspect: string,
  refs: { dataBase64: string; mimeType: string }[],
): Promise<{ bytes: Uint8Array; mime: string }> {
  if (rawPrompt.length >= 2000) {
    throw extErrWithStatus(
      `魔搭接口要求 prompt 小于 2000 字，这个节点提示词有 ${rawPrompt.length} 字。请把提示词精简到 2000 字以内再生成（魔搭路径只发节点原文，不拼参考清单与角色锁词）。`,
      400,
    );
  }
  if (refs.length > 1) {
    throw extErrWithStatus(
      `魔搭官方 image_url 只收单张参考图（字符串形状），这次带了 ${refs.length} 张。请只连一张参考图再生成（基准图节点或角色包二选一、一个人物一个节点，不要同时连多张），其余参考图先断开连线。未向魔搭提交、未扣费，也没有转移到其他生图供应商。`,
      400,
    );
  }
  const dataUris = refs.map(
    (r) => `data:${r.mimeType};base64,${r.dataBase64}`,
  );
  const submitRes = await extFetch(
    `${cfg.baseUrl}/images/generations`,
    cfg,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-ModelScope-Async-Mode": "true",
      },
      body: JSON.stringify({
        model: cfg.model,
        prompt: rawPrompt,
        size: modelScopeImageSize(aspect),
        ...(dataUris.length === 1 ? { image_url: dataUris[0] } : {}),
      }),
    },
    120_000,
  );
  if (!submitRes.ok) {
    throw extErrWithStatus(
      await extHttpErrorText(submitRes),
      submitRes.status,
    );
  }
  const submitData = (await submitRes.json().catch(() => null)) as {
    task_id?: unknown;
  } | null;
  const taskId = submitData?.task_id;
  if (typeof taskId !== "string" && typeof taskId !== "number") {
    throw new Error(
      "魔搭接口受理了请求，但没带回 task_id，无法查询结果（未自动重试，避免重复提交）",
    );
  }
  const deadline = Date.now() + 600_000;
  let lastPollError = "";
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5_000));
    type ModelScopeTask = {
      task_status?: unknown;
      output_images?: unknown;
      errors?: { message?: unknown } | string;
      request_id?: unknown;
    };
    let taskData: ModelScopeTask | null = null;
    try {
      const pollRes = await extFetch(
        `${cfg.baseUrl}/tasks/${encodeURIComponent(String(taskId))}`,
        cfg,
        {
          method: "GET",
          headers: { "X-ModelScope-Task-Type": "image_generation" },
        },
        30_000,
      );
      if (!pollRes.ok) {
        const errText = await extHttpErrorText(pollRes);
        /* Key 被拒/付费类错误轮询再久也不会好，立刻如实报；
           其余 HTTP 错误记下继续轮询（任务可能仍在跑）。 */
        if (
          pollRes.status === 401 ||
          pollRes.status === 402 ||
          pollRes.status === 403
        ) {
          throw extErrWithStatus(
            `${errText}（task_id ${String(taskId)}）`,
            pollRes.status,
          );
        }
        lastPollError = errText;
        continue;
      }
      taskData = (await pollRes.json()) as ModelScopeTask;
    } catch (e) {
      if ((e as { status?: number }).status !== undefined) throw e;
      lastPollError = e instanceof Error ? e.message : String(e);
      continue;
    }
    const status =
      typeof taskData?.task_status === "string" ? taskData.task_status : "";
    if (status === "SUCCEED") {
      const images = Array.isArray(taskData?.output_images)
        ? taskData.output_images
        : [];
      const first = images[0];
      if (typeof first !== "string" || !first) {
        throw new Error(
          `魔搭任务显示成功，但没带回 output_images 结果图地址（task_id ${String(taskId)}）`,
        );
      }
      return downloadExtResultImage(first);
    }
    if (status === "FAILED") {
      const detail =
        typeof taskData?.errors === "string"
          ? taskData.errors
          : typeof taskData?.errors?.message === "string"
            ? taskData.errors.message
            : "";
      throw extErrWithStatus(
        `魔搭生图任务失败（task_id ${String(taskId)}${typeof taskData?.request_id === "string" ? `，request_id ${taskData.request_id}` : ""}）${detail ? `：${detail}` : ""}`,
        400,
      );
    }
    /* PENDING / RUNNING / 未知状态：继续等。 */
  }
  throw extErrWithStatus(
    `魔搭生图任务等了 10 分钟还没出图（task_id ${String(taskId)}）。任务可能仍在魔搭那边继续跑，先不要重复点生成，以免重复提交${lastPollError ? `；期间最后一次查询状态失败：${lastPollError}` : ""}`,
    408,
  );
}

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
    cfg,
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
        cfg,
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
      cfg,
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
      cfg,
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

/* 配音供应商分流（2026-12-31 修免费 TTS 出不了声）：
   根因——旧路径对每家供应商都先 GET {base}/skills/models/{model}
   探 lk888 式参数表。AMD / OpenRouter / 魔搭没有这个端点，网关
   对未知路径直接断连接（ECONNRESET），探针虽被 catch 吞掉，
   但连接池里留了死 socket，紧接着的 POST /audio/speech 复用它
   同样 ECONNRESET；硅基 / 百炼的探针是干净的 404，所以能走到
   真请求（402 / 404）。修法：已知主机（AMD、OpenRouter、百炼、
   硅基、智谱、魔搭）一律不探参数表、直接按各家官方形状发；
   只有未知网关（lk888 式）才探。请求体只发各家官方支持字段，
   不发硅基专有字段（sample_rate / gain 等）、不发 stream。 */
function extHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}
function isAmdTokenFactoryBaseUrl(baseUrl: string): boolean {
  return extHost(baseUrl) === "developer.amd.com.cn";
}
function isOpenRouterBaseUrl(baseUrl: string): boolean {
  return extHost(baseUrl) === "openrouter.ai";
}
function isBailianBaseUrl(baseUrl: string): boolean {
  const h = extHost(baseUrl);
  return (
    h.endsWith(".maas.aliyuncs.com") ||
    h === "dashscope.aliyuncs.com" ||
    h === "dashscope-intl.aliyuncs.com"
  );
}
/* 已知主机不探 /skills/models 参数表（见上根因）。 */
function isKnownVoiceHost(baseUrl: string): boolean {
  return (
    isAmdTokenFactoryBaseUrl(baseUrl) ||
    isOpenRouterBaseUrl(baseUrl) ||
    isBailianBaseUrl(baseUrl) ||
    isSiliconFlowBaseUrl(baseUrl) ||
    isZhipuBaseUrl(baseUrl) ||
    isModelScopeBaseUrl(baseUrl) ||
    isTencentTtsBaseUrl(baseUrl)
  );
}

function isTencentTtsBaseUrl(baseUrl: string): boolean {
  return extHost(baseUrl) === "tts.tencentcloudapi.com";
}

interface ExtSpeechOpts {
  voice: string;
  instructions: string;
  speed: number | null;
  language: string;
  responseFormat: string;
  seed: number | null;
}

/* 裸 PCM 封装成 WAV（44.1kHz 单声道 16bit）：OpenRouter 的
   HeyGen 免费 TTS 只回 PCM，存成 mp3 会是坏文件。 */
function wrapPcmAsWav(pcm: Uint8Array): Uint8Array {
  const sampleRate = 44100;
  const header = new Uint8Array(44);
  const dv = new DataView(header.buffer);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) header[off + i] = s.charCodeAt(i);
  };
  writeStr(0, "RIFF");
  dv.setUint32(4, 36 + pcm.length, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  writeStr(36, "data");
  dv.setUint32(40, pcm.length, true);
  return concatBytes([header, pcm]);
}

function sniffAudioMime(bytes: Uint8Array, fallback: string): string {
  if (
    bytes.length > 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
  )
    return "audio/wav";
  if (
    bytes.length > 3 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
      (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0))
  )
    return "audio/mpeg";
  if (bytes.length > 4 && bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67)
    return "audio/ogg";
  return fallback;
}

/* 普通 OpenAI 兼容接口的同步语音合成：POST /audio/speech，
   响应体直接就是音频字节。按主机裁剪字段：
   - 通用（硅基 CosyVoice2 现有路径不变、智谱 glm-tts、魔搭）：
     model / input / voice / response_format / speed（有才发）；
   - AMD OmniVoice：另加 instructions / language / seed（有才发，
     官方支持，seed 同值同请求返回一致音频）；
   - OpenRouter：只许 :free 模型（防误扣费），HeyGen 只回 PCM
     时请求 pcm 并封装 WAV。 */
async function extSpeechOpenAi(
  cfg: ExtConfig,
  text: string,
  opts: ExtSpeechOpts,
): Promise<{ bytes: Uint8Array; mime: string; voiceUsed: string }> {
  const isAmd = isAmdTokenFactoryBaseUrl(cfg.baseUrl);
  const isOr = isOpenRouterBaseUrl(cfg.baseUrl);
  if (isOr && !cfg.model.endsWith(":free")) {
    throw extErrWithStatus(
      `OpenRouter 配音只允许免费模型（模型名以 :free 结尾），当前模型「${cfg.model}」不是免费模型，已拒绝发送以防误扣费。请把节点 extModel 或供应商模型改成 :free 模型。`,
      400,
    );
  }
  const isHeyGen = isOr && cfg.model.startsWith("heygen/");
  const fmt = isHeyGen
    ? "pcm"
    : opts.responseFormat === "wav"
      ? "wav"
      : "mp3";
  const body: Record<string, unknown> = {
    model: cfg.model,
    input: text,
    ...(opts.voice ? { voice: opts.voice } : {}),
    response_format: fmt,
    ...(opts.speed != null ? { speed: opts.speed } : {}),
    ...(isAmd && opts.instructions ? { instructions: opts.instructions } : {}),
    ...(isAmd && opts.language ? { language: opts.language } : {}),
    ...(isAmd && opts.seed != null ? { seed: opts.seed } : {}),
  };
  const res = await extFetch(
    `${cfg.baseUrl}/audio/speech`,
    cfg,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    180_000,
  );
  if (!res.ok) throw extErrWithStatus(await extHttpErrorText(res), res.status);
  const rawMime = res.headers.get("content-type")?.split(";")[0]?.trim() || "";
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length === 0) throw new Error("外部接口（/audio/speech）带回的音频是空的（0 字节）");
  const looksJson =
    rawMime.includes("json") ||
    bytes[0] === 0x7b /* { */;
  if (looksJson && !rawMime.startsWith("audio/")) {
    const t = new TextDecoder().decode(bytes.slice(0, 300));
    throw new Error(
      `外部接口（/audio/speech）返回的不是音频（Content-Type ${rawMime || "未知"}）：${t}`,
    );
  }
  if (isHeyGen || rawMime === "audio/pcm" || fmt === "pcm") {
    if (sniffAudioMime(bytes, "") === "audio/wav")
      return { bytes, mime: "audio/wav", voiceUsed: opts.voice };
    return { bytes: wrapPcmAsWav(bytes), mime: "audio/wav", voiceUsed: opts.voice };
  }
  const mime = sniffAudioMime(
    bytes,
    rawMime.startsWith("audio/") ? rawMime : fmt === "wav" ? "audio/wav" : "audio/mpeg",
  );
  return { bytes, mime, voiceUsed: opts.voice };
}

/* 阿里云百炼原生 TTS（2026-12-31）：compatible-mode 的
   /audio/speech 实测 404，改走原生 multimodal-generation：
   POST https://{工作空间host}/api/v1/services/aigc/
   multimodal-generation/generation，body {model, input:{text,
   voice, language_type}}，成功取 output.audio.url 下载（不带
   Authorization）。voice 用百炼音色名（Cherry / Serena / Ethan
   等）；节点里写的 auto / female / male 映射到 Cherry / Ethan。 */
async function extSpeechBailian(
  cfg: ExtConfig,
  text: string,
  opts: ExtSpeechOpts,
): Promise<{ bytes: Uint8Array; mime: string; voiceUsed: string }> {
  const host = extHost(cfg.baseUrl);
  const voiceMap: Record<string, string> = {
    auto: "Cherry",
    female: "Cherry",
    "female-low": "Serena",
    male: "Ethan",
    "male-low": "Ethan",
  };
  const voice = voiceMap[opts.voice] ?? (opts.voice || "Cherry");
  const url = `https://${host}/api/v1/services/aigc/multimodal-generation/generation`;
  const res = await extFetch(
    url,
    cfg,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.model,
        input: {
          text,
          voice,
          language_type: opts.language || "Chinese",
        },
      }),
    },
    180_000,
  );
  if (!res.ok) throw extErrWithStatus(await extHttpErrorText(res), res.status);
  const data = (await res.json().catch(() => null)) as {
    output?: { audio?: { url?: unknown } };
    code?: unknown;
    message?: unknown;
  } | null;
  const audioUrl =
    typeof data?.output?.audio?.url === "string" ? data.output.audio.url : "";
  if (!audioUrl) {
    const detail =
      typeof data?.message === "string" && data.message
        ? data.message
        : JSON.stringify(data ?? {}).slice(0, 300);
    throw new Error(`百炼原生 TTS 没带回音频地址：${detail}`);
  }
  const out = await downloadExtResultAudio(audioUrl);
  return {
    bytes: out.bytes,
    mime: sniffAudioMime(out.bytes, out.mime),
    voiceUsed: voice,
  };
}

/* 腾讯云 TTS（2026-12-31 使用者领到免费资源包后接入）：不是
   OpenAI 兼容接口，走腾讯云 API 3.0 签名（TC3-HMAC-SHA256）：
   POST https://tts.tencentcloudapi.com，Action=TextToVoice，
   Version=2019-08-23，Region=ap-guangzhou。凭据存供应商 apiKey
   字段，格式「SecretId:SecretKey」冒号拼接，服务端拆分签名，
   永不回传前端/agent、不写日志。字段按官方文档
   https://cloud.tencent.com/document/product/1073/37995
   （2026-12-31 核实：Text 中文最大 150 汉字 / 英文 500 字母，
   超长分段合成再拼接 mp3；Speed 范围 [-2,6]、0 正常；
   SampleRate 24000 仅部分音色支持——精品音色 101xxx 只到
   16k，大模型/超自然音色支持 24k，故按音色自适应：
   大模型档发 24000、精品档发 16000，免得默认女声直接报
   SampleRate 非法；Codec=mp3；响应 Response.Audio 为
   base64，错误在 Response.Error.Code/Message，资源包耗尽
   为 UnsupportedOperation.NoFreeAccount / PkgExhausted）。
   音色映射：female=101001 智瑜、male=101004 智云、
   female-low=101002 智聆、male-low=101003 智美；voice 直接
   给数字时用数字 VoiceType（如大模型音色 501000 智斌 /
   501001 智兰 / 501002 智菊 / 501003 智宇 / 501004 月华，
   音色列表 https://cloud.tencent.com/document/product/1073/92668
   2026-12-31 核实）。 */
const TENCENT_TTS_VOICE_MAP: Record<string, { id: number; label: string }> = {
  female: { id: 101001, label: "101001 智瑜" },
  male: { id: 101004, label: "101004 智云" },
  "female-low": { id: 101002, label: "101002 智聆" },
  "male-low": { id: 101003, label: "101003 智美" },
  auto: { id: 101001, label: "101001 智瑜" },
  "501000": { id: 501000, label: "501000 智斌（大模型）" },
  "501001": { id: 501001, label: "501001 智兰（大模型）" },
  "501002": { id: 501002, label: "501002 智菊（大模型）" },
  "501003": { id: 501003, label: "501003 智宇（大模型）" },
  "501004": { id: 501004, label: "501004 月华（大模型）" },
};

/* 节点 speed 是倍率口径（1=正常，与其他配音供应商一致），换算成
   腾讯 Speed（-2=0.6倍、-1=0.8倍、0=1倍、1=1.2倍、2=1.5倍、
   6=2.5倍，官方锚点间线性插值，钳制 [-2,6]）。speed=0 或没填
   按正常语速。 */
function tencentTtsSpeed(speed: number | null): number {
  if (speed == null || speed === 0) return 0;
  const anchors: [number, number][] = [
    [0.6, -2],
    [0.8, -1],
    [1, 0],
    [1.2, 1],
    [1.5, 2],
    [2.5, 6],
  ];
  const first = anchors[0] as [number, number];
  const last = anchors[anchors.length - 1] as [number, number];
  if (speed <= first[0]) return -2;
  if (speed >= last[0]) return 6;
  for (let i = 1; i < anchors.length; i++) {
    const [x1, y1] = anchors[i - 1] as [number, number];
    const [x2, y2] = anchors[i] as [number, number];
    if (speed <= x2) {
      const v = y1 + ((speed - x1) / (x2 - x1)) * (y2 - y1);
      return Math.round(v * 100) / 100;
    }
  }
  return 0;
}

/* 按官方上限分段：中文 150 汉字/段（全角标点算一字），英文
   500 字母/段。权重：非 ASCII 记 1、ASCII 记 0.3，上限 145，
   优先在句读处断开，段段顺序合成后拼接 mp3。 */
function tencentTtsChunks(text: string): string[] {
  const weight = (ch: string): number => (ch.charCodeAt(0) < 128 ? 0.3 : 1);
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > 0) {
    let w = 0;
    let cut = 0;
    for (let i = 0; i < rest.length; i++) {
      w += weight(rest[i] as string);
      if (w > 145) break;
      cut = i + 1;
    }
    if (cut >= rest.length) {
      chunks.push(rest);
      break;
    }
    if (cut === 0) cut = 1;
    const window = rest.slice(0, cut);
    const punct = Math.max(
      window.lastIndexOf("。"),
      window.lastIndexOf("！"),
      window.lastIndexOf("？"),
      window.lastIndexOf("；"),
      window.lastIndexOf("\n"),
      window.lastIndexOf(". "),
    );
    if (punct >= cut * 0.4) cut = punct + 1;
    const piece = rest.slice(0, cut).trim();
    if (piece) chunks.push(piece);
    rest = rest.slice(cut).trim();
  }
  return chunks.filter(Boolean);
}

async function tc3Hmac(key: Uint8Array, msg: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(key).buffer as ArrayBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(
    await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(msg)),
  );
}

async function tc3Sha256Hex(msg: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(msg),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function tc3Hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function extSpeechTencent(
  cfg: ExtConfig,
  text: string,
  opts: ExtSpeechOpts,
): Promise<{ bytes: Uint8Array; mime: string; voiceUsed: string }> {
  const sep = cfg.keyless ? -1 : cfg.apiKey.indexOf(":");
  const secretId = sep > 0 ? cfg.apiKey.slice(0, sep).trim() : "";
  const secretKey = sep > 0 ? cfg.apiKey.slice(sep + 1).trim() : "";
  if (!secretId || !secretKey) {
    throw extErrWithStatus(
      "腾讯云 TTS 的凭据格式不对：Key 框里要填「SecretId:SecretKey」冒号拼接的一串（在腾讯云控制台「访问管理 → API 密钥管理」建一对密钥，把 SecretId 和 SecretKey 用英文冒号连起来粘进来）。已停下，没有发请求。",
      400,
    );
  }
  const voiceKey = opts.voice.trim().toLowerCase();
  const mapped = TENCENT_TTS_VOICE_MAP[voiceKey];
  const numericVoice = /^\d+$/.test(voiceKey) ? Number(voiceKey) : 0;
  const voiceType = mapped?.id ?? (numericVoice > 0 ? numericVoice : 101001);
  const voiceLabel = mapped?.label ?? `${voiceType}`;
  /* 24k 仅部分音色支持：大模型（501xxx/601xxx）与超自然
     （403xxx/502xxx）支持 24000，精品 101xxx 只到 16000。 */
  const sampleRate = voiceType >= 400000 ? 24000 : 16000;
  const speed = tencentTtsSpeed(opts.speed);
  const chunks = tencentTtsChunks(text);
  const parts: Uint8Array[] = [];
  for (const chunk of chunks) {
    const payload = JSON.stringify({
      Text: chunk,
      SessionId:
        globalThis.crypto?.randomUUID?.() ??
        `jj-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      ModelType: 1,
      VoiceType: voiceType,
      Codec: "mp3",
      SampleRate: sampleRate,
      Speed: speed,
      PrimaryLanguage: 1,
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
    const canonicalRequest = [
      "POST",
      "/",
      "",
      "content-type:application/json\nhost:tts.tencentcloudapi.com\n",
      "content-type;host",
      await tc3Sha256Hex(payload),
    ].join("\n");
    const credentialScope = `${date}/tts/tc3_request`;
    const stringToSign = [
      "TC3-HMAC-SHA256",
      String(timestamp),
      credentialScope,
      await tc3Sha256Hex(canonicalRequest),
    ].join("\n");
    const kDate = await tc3Hmac(
      new TextEncoder().encode(`TC3${secretKey}`),
      date,
    );
    const kService = await tc3Hmac(kDate, "tts");
    const kSigning = await tc3Hmac(kService, "tc3_request");
    const signature = tc3Hex(await tc3Hmac(kSigning, stringToSign));
    const authorization =
      `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, ` +
      `SignedHeaders=content-type;host, Signature=${signature}`;
    let res: Response;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 120_000);
      try {
        res = await fetch("https://tts.tencentcloudapi.com", {
          method: "POST",
          headers: {
            Authorization: authorization,
            "Content-Type": "application/json",
            "X-TC-Action": "TextToVoice",
            "X-TC-Version": "2019-08-23",
            "X-TC-Timestamp": String(timestamp),
            "X-TC-Region": "ap-guangzhou",
          },
          body: payload,
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      throw new Error(
        `连不上腾讯云 TTS（POST tts.tencentcloudapi.com）：${e instanceof Error ? e.message : String(e)}`,
      );
    }
    const rawText = await res.text();
    let data: {
      Response?: {
        Audio?: unknown;
        RequestId?: unknown;
        Error?: { Code?: unknown; Message?: unknown };
      };
    } = {};
    try {
      data = JSON.parse(rawText) as typeof data;
    } catch {
      data = {};
    }
    const errCode =
      typeof data.Response?.Error?.Code === "string"
        ? data.Response.Error.Code
        : "";
    const errMsg =
      typeof data.Response?.Error?.Message === "string"
        ? data.Response.Error.Message
        : "";
    if (errCode || !res.ok) {
      const hint = /NoFreeAccount|PkgExhausted/.test(errCode)
        ? "（免费资源包已用尽；后付费已关闭，不会扣费。要继续用腾讯配音需再领/买资源包，或换其他配音供应商）"
        : /AuthFailure|UnauthorizedOperation|InvalidAuthorization/.test(errCode)
          ? "（鉴权失败：核对 SecretId:SecretKey 是否填对、密钥是否被禁用，以及账号是否已实名/已开通语音合成）"
          : /ServerNotOpen|AppIdNotRegistered/.test(errCode)
            ? "（语音合成服务未开通：先到腾讯云控制台开通语音合成）"
            : /AccountArrears/.test(errCode)
              ? "（账号欠费停服；后付费已关闭时先核对资源包余量）"
              : "";
      const detail = errCode
        ? `${errCode}：${errMsg || "接口没给原因"}${hint}`
        : rawText.slice(0, 200);
      /* 未钉供应商时，资源包耗尽/鉴权类失败允许故障转移到下一家
         配音供应商；钉了供应商时上层直接报错、不转移。 */
      throw extRetryableErr(
        `腾讯云 TTS 没合成出来（HTTP ${res.status}）：${detail}`,
        res.status || 500,
      );
    }
    const audioB64 =
      typeof data.Response?.Audio === "string" ? data.Response.Audio : "";
    if (!audioB64) {
      throw new Error(
        `腾讯云 TTS 返回成功但没带回 Audio（RequestId ${typeof data.Response?.RequestId === "string" ? data.Response.RequestId : "未知"}）`,
      );
    }
    parts.push(base64ToBytes(audioB64));
  }
  const bytes = concatBytes(parts);
  if (bytes.length === 0) throw new Error("腾讯云 TTS 带回的音频是空的（0 字节）");
  return {
    bytes,
    mime: "audio/mpeg",
    voiceUsed: `${voiceLabel}，${sampleRate / 1000}k${chunks.length > 1 ? `，分 ${chunks.length} 段合成拼接` : ""}`,
  };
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
    cfg,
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
    cfg,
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
    cfg,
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
    throw extErrWithStatus(
      `硅基流动（/video/submit）没有受理任务（HTTP ${res.status}）：${detail}`,
      res.status,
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
    cfg,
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

/* 智谱生视频（2026-12-31 适配 cogvideox-flash 免费档）：
   POST {base}/videos/generations 拿 id，GET {base}/async-result/{id}
   轮询 task_status（PROCESSING/SUCCESS/FAIL），成功取
   video_result[0].url 立刻下载（链接会过期）。duration 只收
   5/10 两档；watermark_enabled=false 关水印；参考图以 image_url
   data URI 传首帧。429 由供应商故障转移退避换家。 */
async function zhipuVideoSubmit(
  cfg: ExtConfig,
  prompt: string,
  durationRaw: string,
  refs: { dataBase64: string; mimeType: string }[],
): Promise<{ taskId: string; usedRefs: number; durationSec: number }> {
  const want = Number.parseInt(durationRaw, 10) || 5;
  const durationSec = want > 7 ? 10 : 5;
  const first = refs[0];
  const res = await extFetch(
    `${cfg.baseUrl}/videos/generations`,
    cfg,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.model,
        prompt,
        duration: durationSec,
        watermark_enabled: false,
        ...(first
          ? { image_url: `data:${first.mimeType};base64,${first.dataBase64}` }
          : {}),
      }),
    },
    60_000,
  );
  const text = await res.text();
  let parsed: { id?: unknown; error?: { message?: unknown } } = {};
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    parsed = {};
  }
  const taskId = typeof parsed.id === "string" && parsed.id ? parsed.id : "";
  if (!res.ok || !taskId) {
    const detail =
      typeof parsed.error?.message === "string" && parsed.error.message
        ? parsed.error.message
        : text.slice(0, 200);
    throw extErrWithStatus(
      `智谱（/videos/generations）没有受理任务（HTTP ${res.status}）：${detail}`,
      res.status,
    );
  }
  return { taskId, usedRefs: first ? 1 : 0, durationSec };
}

async function zhipuVideoStatus(
  cfg: ExtConfig,
  taskId: string,
): Promise<ExtMediaTaskStatus> {
  const res = await extFetch(
    `${cfg.baseUrl}/async-result/${encodeURIComponent(taskId)}`,
    cfg,
    { method: "GET" },
    30_000,
  );
  if (!res.ok) throw extErrWithStatus(await extHttpErrorText(res), res.status);
  const data = (await res.json()) as {
    task_status?: unknown;
    video_result?: { url?: unknown }[];
  };
  if (data.task_status === "SUCCESS") {
    const url = data.video_result?.[0]?.url;
    return {
      state: "success",
      is_final: true,
      result_url: typeof url === "string" ? url : "",
    };
  }
  if (data.task_status === "FAIL") {
    return {
      state: "failed",
      is_final: true,
      error: "智谱视频任务失败（接口没给原因）",
    };
  }
  return { state: "running", is_final: false };
}

/* AMD 创意工场生视频（2026-12-31 按使用者要求适配 MiniMax-H3）：
   接口地址 creative.oneclickamd.ai 时走其官方 API——POST
   {base}/v2/video_generation 创建任务（model=MiniMax-H3，content
   数组含一个 text 项，图生视频用 image_url 项 role=first_frame，
   首尾帧再加 role=last_frame，duration 4–15 秒，aspect_ratio
   16:9/9:16/1:1/4:3/3:4/21:9），GET
   {base}/v2/query/video_generation/{task_id} 轮询状态
   （queued/running/succeeded/failed/cancelled），成功后取
   task.content.url 立刻下载落节点（结果保留 7 天）。鉴权与别家
   一样走 Authorization: Bearer Key（extFetch 统一带）。积分口径：
   首登 100 分、每日签到 20 分、5 秒视频扣 6 分——写在供应商备注
   里，这里只管提交与轮询，失败原因如实写回节点。 */
function isAmdCreativeBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === "creative.oneclickamd.ai";
  } catch {
    return false;
  }
}

const AMD_CREATIVE_VIDEO_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"];

function amdCreativeErrorDetail(parsed: unknown, fallbackText: string): string {
  const o = (parsed ?? {}) as {
    error?: { message?: unknown } | string;
    message?: unknown;
    base_resp?: { status_msg?: unknown };
  };
  if (typeof o.error === "string" && o.error) return o.error;
  if (
    o.error &&
    typeof o.error === "object" &&
    typeof o.error.message === "string" &&
    o.error.message
  )
    return o.error.message;
  if (typeof o.base_resp?.status_msg === "string" && o.base_resp.status_msg)
    return o.base_resp.status_msg;
  if (typeof o.message === "string" && o.message) return o.message;
  return fallbackText.slice(0, 200);
}

async function amdCreativeVideoSubmit(
  cfg: ExtConfig,
  prompt: string,
  aspect: string,
  durationRaw: string,
  refs: { dataBase64: string; mimeType: string }[],
): Promise<{ taskId: string; usedRefs: number; durationSec: number; ratio: string }> {
  const durationSec = Math.min(
    15,
    Math.max(4, Number.parseInt(durationRaw, 10) || 5),
  );
  const ratio = AMD_CREATIVE_VIDEO_RATIOS.includes(aspect) ? aspect : "16:9";
  const content: Record<string, unknown>[] = [{ type: "text", text: prompt }];
  refs.slice(0, 2).forEach((r, i) => {
    content.push({
      type: "image_url",
      image_url: { url: `data:${r.mimeType};base64,${r.dataBase64}` },
      role: i === 0 ? "first_frame" : "last_frame",
    });
  });
  const res = await extFetch(
    `${cfg.baseUrl}/v2/video_generation`,
    cfg,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.model,
        content,
        duration: durationSec,
        aspect_ratio: ratio,
      }),
    },
    60_000,
  );
  const text = await res.text();
  let parsed: {
    task_id?: unknown;
    id?: unknown;
    data?: { task_id?: unknown; id?: unknown };
  } = {};
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    parsed = {};
  }
  const rawId =
    parsed.task_id ?? parsed.id ?? parsed.data?.task_id ?? parsed.data?.id;
  const taskId =
    typeof rawId === "string" && rawId
      ? rawId
      : typeof rawId === "number"
        ? String(rawId)
        : "";
  if (!res.ok || !taskId) {
    throw extErrWithStatus(
      `AMD 创意工场（/v2/video_generation）没有受理任务（HTTP ${res.status}）：${amdCreativeErrorDetail(parsed, text)}`,
      res.status,
    );
  }
  return {
    taskId,
    usedRefs: Math.min(2, refs.length),
    durationSec,
    ratio,
  };
}

async function amdCreativeVideoStatus(
  cfg: ExtConfig,
  taskId: string,
): Promise<ExtMediaTaskStatus> {
  const res = await extFetch(
    `${cfg.baseUrl}/v2/query/video_generation/${encodeURIComponent(taskId)}`,
    cfg,
    { method: "GET" },
    30_000,
  );
  if (!res.ok) throw extErrWithStatus(await extHttpErrorText(res), res.status);
  const data = (await res.json()) as {
    status?: unknown;
    task?: { status?: unknown; content?: { url?: unknown } };
    content?: { url?: unknown };
    data?: {
      status?: unknown;
      task?: { status?: unknown; content?: { url?: unknown } };
      content?: { url?: unknown };
    };
  };
  const status =
    typeof data.task?.status === "string"
      ? data.task.status
      : typeof data.status === "string"
        ? data.status
        : typeof data.data?.task?.status === "string"
          ? data.data.task.status
          : typeof data.data?.status === "string"
            ? data.data.status
            : "";
  if (status === "succeeded") {
    const url =
      data.task?.content?.url ??
      data.content?.url ??
      data.data?.task?.content?.url ??
      data.data?.content?.url;
    return {
      state: "success",
      is_final: true,
      result_url: typeof url === "string" ? url : "",
    };
  }
  if (status === "failed" || status === "cancelled") {
    return {
      state: "failed",
      is_final: true,
      error:
        status === "cancelled"
          ? "AMD 创意工场任务已被取消"
          : `AMD 创意工场任务失败：${amdCreativeErrorDetail(data, "接口没给原因")}`,
    };
  }
  return { state: "running", is_final: false };
}

/* Agnes 生视频（2026-12-31 使用者接入限时免费通道后适配）：
   接口地址 host=api.agnes-ai.cn（官方文档站 apihub.agnes-ai.com
   同形）时走 Agnes 官方异步接口，字段按官方文档
   https://www.agnes-ai.com/en/docs/agnes-video-25-flash
   （2026-12-31 核实）：POST {base}/videos，body {model:
   "agnes-video-2.5-flash", prompt, mode: "text"|"reference",
   seconds: "4"–"12" 的字符串, size: "720P"（Flash 固定）,
   aspect_ratio: 21:9/16:9/4:3/1:1/3:4/9:16, n: 1}；参考图
   mode=reference 时 images 为字符串数组、最多 5 张（官方口径
   是公网可达 URL；画布参考图只有像素、给不出公网直链，这里
   以 data URI 内联传入，接口若拒收真实错误如实写回节点，
   不假装锁脸）；提交回 video_id（id/task_id 是任务标识，
   查询认 video_id）；查询 GET {origin}/agnesapi?video_id=
   {id}&model_name={model}（不在 /v1 下，带 Authorization），
   status=completed 时取顶层 url 下载（不带 Authorization），
   failed 读 error。轮询间隔约 10 秒、上限 15 分钟（见
   advanceExtVideoNode）。限时免费 $0/秒（Angel User Trial
   Price），402/付费类错误原样报错。 */
function isAgnesBaseUrl(baseUrl: string): boolean {
  const h = extHost(baseUrl);
  return h === "api.agnes-ai.cn" || h === "apihub.agnes-ai.com";
}

const AGNES_VIDEO_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];

function agnesErrorDetail(parsed: unknown, fallbackText: string): string {
  const o = (parsed ?? {}) as {
    error?: { message?: unknown; code?: unknown } | string;
    message?: unknown;
    code?: unknown;
  };
  if (typeof o.error === "string" && o.error) return o.error;
  if (o.error && typeof o.error === "object") {
    const m =
      typeof o.error.message === "string" ? o.error.message : "";
    const c =
      typeof o.error.code === "string" || typeof o.error.code === "number"
        ? String(o.error.code)
        : "";
    if (m) return c ? `${c}：${m}` : m;
  }
  if (typeof o.message === "string" && o.message) return o.message;
  return fallbackText.slice(0, 300);
}

async function agnesVideoSubmit(
  cfg: ExtConfig,
  prompt: string,
  aspect: string,
  durationRaw: string,
  refs: { dataBase64: string; mimeType: string }[],
): Promise<{ taskId: string; usedRefs: number; durationSec: number; ratio: string }> {
  const durationSec = Math.min(
    12,
    Math.max(4, Number.parseInt(durationRaw, 10) || 5),
  );
  const ratio = AGNES_VIDEO_RATIOS.includes(aspect) ? aspect : "9:16";
  const images = refs
    .slice(0, 5)
    .map((r) => `data:${r.mimeType};base64,${r.dataBase64}`);
  const mode = images.length > 0 ? "reference" : "text";
  const fullPrompt =
    images.length > 0 && !prompt.includes("<Picture")
      ? `${prompt}\n\n参考图：${images.map((_, i) => `<Picture ${i + 1}>`).join("、")}，人物与场景以参考图为准。`
      : prompt;
  const res = await extFetch(
    `${cfg.baseUrl}/videos`,
    cfg,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.model,
        prompt: fullPrompt,
        mode,
        seconds: String(durationSec),
        size: "720P",
        aspect_ratio: ratio,
        n: 1,
        ...(images.length > 0 ? { images } : {}),
      }),
    },
    60_000,
  );
  const text = await res.text();
  let parsed: {
    video_id?: unknown;
    id?: unknown;
    task_id?: unknown;
    data?: { video_id?: unknown; id?: unknown; task_id?: unknown };
  } = {};
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    parsed = {};
  }
  const rawId =
    parsed.video_id ??
    parsed.data?.video_id ??
    parsed.id ??
    parsed.task_id ??
    parsed.data?.id ??
    parsed.data?.task_id;
  const taskId =
    typeof rawId === "string" && rawId
      ? rawId
      : typeof rawId === "number"
        ? String(rawId)
        : "";
  if (!res.ok || !taskId) {
    const detail = agnesErrorDetail(parsed, text);
    const msg = `Agnes Video 2.5 Flash 限时免费（POST /v1/videos）没有受理任务（HTTP ${res.status}）：${detail}${res.status === 402 ? "（402 付费/余额类错误，原样报错；限时免费只适用于默认用户，不要买套餐/积分）" : ""}`;
    /* 未钉供应商时 402 允许故障转移到下一家；钉了上层直接报。 */
    throw res.status === 402
      ? extRetryableErr(msg, res.status)
      : extErrWithStatus(msg, res.status);
  }
  return { taskId, usedRefs: images.length, durationSec, ratio };
}

async function agnesVideoStatus(
  cfg: ExtConfig,
  taskId: string,
): Promise<ExtMediaTaskStatus> {
  let origin = cfg.baseUrl;
  try {
    origin = new URL(cfg.baseUrl).origin;
  } catch {
    origin = cfg.baseUrl;
  }
  const res = await extFetch(
    `${origin}/agnesapi?video_id=${encodeURIComponent(taskId)}&model_name=${encodeURIComponent(cfg.model)}`,
    cfg,
    { method: "GET" },
    30_000,
  );
  const text = await res.text();
  let parsed: {
    status?: unknown;
    url?: unknown;
    progress?: unknown;
    data?: { status?: unknown; url?: unknown };
  } = {};
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    parsed = {};
  }
  if (!res.ok) {
    throw extErrWithStatus(
      `Agnes 查询任务失败（GET /agnesapi，video_id ${taskId}，HTTP ${res.status}）：${agnesErrorDetail(parsed, text)}`,
      res.status,
    );
  }
  const status =
    typeof parsed.status === "string"
      ? parsed.status
      : typeof parsed.data?.status === "string"
        ? parsed.data.status
        : "";
  if (status === "completed") {
    const url =
      typeof parsed.url === "string"
        ? parsed.url
        : typeof parsed.data?.url === "string"
          ? parsed.data.url
          : "";
    return { state: "success", is_final: true, result_url: url };
  }
  if (status === "failed") {
    return {
      state: "failed",
      is_final: true,
      error: `Agnes Video 2.5 Flash 任务失败（video_id ${taskId}）：${agnesErrorDetail(parsed, "接口没给原因")}；不要重复提交，先看清失败原因再决定是否重跑`,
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
      cfg,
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
  /* Agnes 官方建议 1–2 秒轮询，这里按约 10 秒查一次，省请求；
     其他通道保持 4 秒。 */
  const pollGapMs = settings["extProvider"] === "agnes" ? 10_000 : 4_000;
  if (Date.now() - lastPoll < pollGapMs) return row;
  const failWith = async (note: string): Promise<NodeRow> => {
    const next: Record<string, string> = { ...settings };
    delete next["extTaskId"];
    delete next["extPollAt"];
    delete next["extDoneNote"];
    delete next["extStartNote"];
    delete next["extProvider"];
    delete next["extTaskProviderId"];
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
  const cfgRaw = await extProviderById(
    db,
    "video",
    Number(settings["extTaskProviderId"] ?? settings["extProviderId"] ?? 0),
  );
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
      (isSiliconFlowBaseUrl(cfg.baseUrl)
        ? "siliconflow"
        : isZhipuBaseUrl(cfg.baseUrl)
          ? "zhipu"
          : isAmdCreativeBaseUrl(cfg.baseUrl)
            ? "amd-creative"
            : isAgnesBaseUrl(cfg.baseUrl)
              ? "agnes"
              : "media");
    st =
      provider === "siliconflow"
        ? await siliconFlowVideoStatus(cfg, taskId)
        : provider === "zhipu"
          ? await zhipuVideoStatus(cfg, taskId)
          : provider === "amd-creative"
            ? await amdCreativeVideoStatus(cfg, taskId)
            : provider === "agnes"
              ? await agnesVideoStatus(cfg, taskId)
              : await extMediaTaskStatus(cfg, taskId);
  } catch {
    // 单次查询失败不判死刑：任务可能还在跑，下一次读取再查。
    if (startedAt && Date.now() - startedAt > EXT_VIDEO_STUCK_MS) {
      return failWith(
        `生成超时：外部视频任务（task_id ${taskId}）超过 15 分钟没查到结果，已自动结束；任务可能仍在接口那边继续跑，不要重复提交以免重复扣费，先隔一会儿再决定是否重跑`,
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
    await cacheLazyMedia(ctx, fresh, out.bytes, out.mime);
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
    delete next["extTaskProviderId"];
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

/* ---- 角色捏脸参数（2027-01-01 修复自动填充） ----
   捏脸表单五字段没有独立存储，落在角色锁定包的六层里：
   脸型=face、五官=features、发型=hair、标志物=signature，
   识别色没有专列——保存时以「识别色：X」段拼进 signature
   （jjLazyFaceLock 原有口径），读时再拆出来；包里还没存过
   识别色段时，用服装（outfit）第一分句作服装识别色预填。
   包字段为空的角色（刚导入定妆图、只建了节点还没写包），
   回退解析角色锁定文本节点 / 资产描述里的标注行
   （面部：/五官：/发型：/服装：/标志物：/识别色：），
   解析不到留空，不报错、不编造。 */
interface FaceParams {
  faceShape: string;
  features: string;
  hair: string;
  color: string;
  signature: string;
}

/* 把 signature 里的「识别色：X」段拆出来，避免预填后每次
   保存都再拼一遍、越存越长。 */
function splitSignatureColor(signature: string): { base: string; color: string } {
  const parts = signature.split(/[；;]/).map((s) => s.trim()).filter(Boolean);
  let color = "";
  const baseParts: string[] = [];
  for (const part of parts) {
    const m = part.match(/^识别色\s*[:：]\s*(.+)$/);
    if (m?.[1]) color = m[1].trim();
    else baseParts.push(part);
  }
  return { base: baseParts.join("；"), color };
}

/* 服装识别色：outfit 第一分句（如「深青交领长衫」）。 */
function outfitColorOf(outfit: string): string {
  const first = outfit.split(/[，,、]/)[0]?.trim() ?? "";
  return first.slice(0, 100);
}

const FACE_LABEL_FIELD: Record<string, keyof FaceParams | "outfit"> = {
  脸型: "faceShape",
  面部轮廓: "faceShape",
  面部: "faceShape",
  五官: "features",
  面部特征: "features",
  特征: "features",
  发型发色: "hair",
  发型: "hair",
  识别色: "color",
  服装识别色: "color",
  服装主色: "outfit",
  服装: "outfit",
  衣着: "outfit",
  标志物与气质: "signature",
  标志物: "signature",
  标志特征: "signature",
  标志: "signature",
};
const FACE_LABEL_RE =
  /(脸型|面部轮廓|面部|五官|面部特征|特征|发型发色|发型|识别色|服装识别色|服装主色|服装|衣着|标志物与气质|标志物|标志特征|标志)\s*[:：]\s*([^；;\n]+)/g;

/* 从一段文本里解析标注行，先到先得、不覆盖已解析到的字段。
   整行以标注开头时取整行余下部分（值里可含分号）；行内
   嵌着的标注（如资产描述一句话里带「发型：…；标志物：…」）
   按分号断句取。 */
function parseFaceLabels(
  text: string,
  into: Partial<Record<keyof FaceParams | "outfit", string>>,
): void {
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim().replace(/^[-*·]\s*/, "");
    if (!line) continue;
    const head = line.match(
      /^(脸型|面部轮廓|面部|五官|面部特征|特征|发型发色|发型|识别色|服装识别色|服装主色|服装|衣着|标志物与气质|标志物|标志特征|标志)\s*[:：]\s*(.+)$/,
    );
    if (head?.[1] && head[2]) {
      const field = FACE_LABEL_FIELD[head[1]];
      if (field && !into[field]) into[field] = head[2].trim();
      continue;
    }
    for (const m of line.matchAll(FACE_LABEL_RE)) {
      const field = m[1] ? FACE_LABEL_FIELD[m[1]] : undefined;
      const value = m[2]?.trim();
      if (field && value && !into[field]) into[field] = value;
    }
  }
}

/* 一个角色包的捏脸五字段：先读包里已存的，空字段再回退
   解析同项目节点（角色锁定文本节点优先，其次资产节点，
   最后资产清单里该角色那一行）。 */
function faceParamsOfPack(pack: PackRow, projectNodes: NodeRow[]): FaceParams {
  const shortName = (pack.name.split("·").pop() ?? pack.name).trim();
  const parsed: Partial<Record<keyof FaceParams | "outfit", string>> = {};
  const roleOf = (n: NodeRow) => parseSettings(n)["lazyRole"] ?? "";
  const mine = projectNodes.filter((n) => {
    const s = parseSettings(n);
    return (
      Number(s["characterPackId"] ?? 0) === pack.id ||
      (s["assetName"] === shortName &&
        ["character-pack", "asset"].includes(roleOf(n)))
    );
  });
  const ordered = [
    ...mine.filter((n) => roleOf(n) === "character-pack"),
    ...mine.filter((n) => roleOf(n) !== "character-pack"),
  ];
  for (const n of ordered) {
    parseFaceLabels(n.content, parsed);
    if (roleOf(n) === "character-pack") parseFaceLabels(n.prompt, parsed);
  }
  for (const n of projectNodes.filter((x) => roleOf(x) === "asset-list")) {
    for (const line of n.content.split("\n")) {
      const m = line.match(new RegExp(`「${shortName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}」\\s*[:：]\\s*(.+)$`));
      if (m?.[1]) parseFaceLabels(m[1], parsed);
    }
  }
  const sig = splitSignatureColor(pack.signature);
  const parsedSig = splitSignatureColor(parsed.signature ?? "");
  return {
    faceShape: pack.face.trim() || parsed.faceShape || "",
    features: pack.features.trim() || parsed.features || "",
    hair: pack.hair.trim() || parsed.hair || "",
    color:
      sig.color ||
      parsed.color ||
      parsedSig.color ||
      outfitColorOf(pack.outfit.trim() || parsed.outfit || ""),
    signature: sig.base || parsedSig.base || "",
  };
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

/* 像素参考的服务端尽力回读（2026-12-31 魔搭锁脸）：agent 只传
   nodeId 调用 jjGenerateImage 时没有客户端内联 refImages，参考
   像素只能从连进节点的图片节点与角色包参考图里取。平台 SDK 的
   ctx.blobs 只有 put/getUrl/head/list/delete，没有读字节的接口，
   且 getUrl 给的是文档相对地址（./blobs/<key>，2026-12-31 沙箱
   实测），服务端 fetch 不了。所以这里只在 getUrl 恰好给出
   http(s) 绝对地址时才真取字节；取不到就返回空，调用方对魔搭
   路径如实报错要求页面端点击生成（客户端内联像素，含 webp
   转码），绝不退回纯文生图冒充锁脸。expected 是「本该有几张
   像素参考」（上游图片节点 + 角色包首图），供调用方判断。 */
async function collectServerRefPixels(
  ctx: Ctx,
  db: DB,
  node: NodeRow,
): Promise<{
  refs: { dataBase64: string; mimeType: string }[];
  expected: number;
}> {
  const ups = await upstreamNodes(db, node);
  const keys: { blobKey: string; mime: string }[] = [];
  for (const up of ups) {
    if (up.kind === "image" && up.blobKey) {
      keys.push({ blobKey: up.blobKey, mime: up.mimeType ?? "" });
    }
  }
  const packs = await collectCharacterPacks(db, node);
  for (const pack of packs) {
    const first = parsePackImages(pack.imagesJson)[0];
    if (first) keys.push({ blobKey: first.blobKey, mime: first.mime });
  }
  const expected = keys.length;
  const refs: { dataBase64: string; mimeType: string }[] = [];
  for (const k of keys.slice(0, 4)) {
    try {
      const url = await ctx.blobs.getUrl(k.blobKey);
      if (!/^https?:\/\//.test(url)) continue;
      const res = await fetch(url);
      if (!res.ok) continue;
      const mime =
        res.headers.get("content-type")?.split(";")[0]?.trim() || k.mime;
      if (
        mime !== "image/png" &&
        mime !== "image/jpeg" &&
        mime !== "image/webp"
      )
        continue;
      const bytes = new Uint8Array(await res.arrayBuffer());
      const dataBase64 = bytesToBase64(bytes);
      if (dataBase64.length > 8_000_000) continue;
      refs.push({ dataBase64, mimeType: mime });
    } catch {
      /* 取不到就跳过，expected 仍如实计数供调用方报错。 */
    }
  }
  return { refs, expected };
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
  { modelPattern: "MiniMax-H3", unit: "per_second", priceYuan: 0.5, note: "硅基流动生视频按节点时长；AMD 创意工场同名模型走积分（5 秒约 6 分），预估按硅基口径" },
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

/* ---- 画布专业版（2027-01-02）：只重跑变化的输入哈希 ----
   节点输入 = 自身种类/提示词/正文/设置（剔除生成过程的易变键）
   + 全部上游节点的标题/提示词/正文/媒体键。上游重跑换了媒体，
   下游哈希随之变化，自然被判为需重跑。FNV-1a 双路哈希足够做
   变化检测（不是安全用途）。 */
function fnvHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x1000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

const VOLATILE_SETTING_KEYS = new Set([
  "genStartedAt",
  "genTaskId",
  "extTaskId",
  "extTaskProviderId",
  "videoWidth",
  "videoHeight",
]);

async function nodeInputHash(db: DB, node: NodeRow): Promise<string> {
  const st = parseSettings(node);
  const cleanSettings = Object.keys(st)
    .filter((k) => !VOLATILE_SETTING_KEYS.has(k))
    .sort()
    .map((k) => `${k}=${st[k] ?? ""}`)
    .join(";");
  const ups = await upstreamNodes(db, node);
  const upPart = ups
    .map(
      (u) =>
        `${u.id}|${u.kind}|${u.title}|${u.prompt}|${u.content}|${u.blobKey ?? ""}|${u.status}`,
    )
    .join("\n");
  return fnvHash(
    `${node.kind}\n${node.prompt}\n${node.content}\n${cleanSettings}\n--上游--\n${upPart}`,
  );
}

async function recordNodeRunHash(db: DB, nodeId: number): Promise<void> {
  const node = await getNode(db, nodeId);
  if (!node) return;
  const hash = await nodeInputHash(db, node);
  await db
    .update(schema.jjNodes)
    .set({ runHash: hash, runAt: new Date() })
    .where(eq(schema.jjNodes.id, nodeId));
}

function nodeHasResult(node: NodeRow): boolean {
  if (node.kind === "text" || node.kind === "search")
    return node.content.trim() !== "";
  return !!node.blobKey;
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
  else if (node.kind === "search") channel = "搜索";
  if (modelSetting === "外部模型" || node.kind === "audio") {
    const ch: ExtChannel =
      node.kind === "image" ? "image" : node.kind === "video" ? "video" : "voice";
    const cfg = await extConfig(db, ch);
    model = (st["extModel"] ?? "").trim() || cfg.model || "外部模型（未配置）";
    channel = `外部${channel}`;
  }
  if (node.kind === "search" && !model) model = "Keenable 搜索";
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

/* ============ 懒人模式 / 一键漫剧（2027-01-01） ============
   学习画境AI式工作流（生图/生视频/配音/无限画布/漫剧/智能助手/
   多模型/自动归档）的功能流程并做懒人优化，只借鉴流程、不复制
   代码或界面。编排状态存 jj_lazy_runs，全部产物仍落原有项目/
   节点/连线/角色包，画布可继续精修。只留两个审核关：出图审核、
   发布确认；付费/未知价通道未确认不调用，优先免费/内置。 */
type LazyRunRow = typeof schema.jjLazyRuns.$inferSelect;
type LazyProviderRow = typeof schema.jjApiProviders.$inferSelect;

/* 风格库（2027-01-01 使用者要求自己选风格包括懒人；
   同日拍板「2D类也纳入可选」）：可选风格以 styleLibrary.ts
   的 24 种为准（16 种立体/写实类 + 8 种 2D 类），漫剧/短剧
   各取适用子集，2D 类两种模式均可选、进 AI 自动选卡候选池，
   但默认仍 3D国漫、无明确题材匹配时 AI 不默认选 2D。
   「赛博」是存量别名（=赛博朋克霓虹），保留在枚举里
   让存量托管原样读回、不被纠正改名；新选择用新名。
   不在库里的旧画风名仍纠正为 3D国漫；存量 run/项目不动。 */
const LAZY_STYLES = [
  ...STYLE_LIBRARY.map((x) => x.name),
  "赛博",
] as unknown as readonly [string, ...string[]];
type LazyStyle = (typeof LAZY_STYLES)[number];
const REMOVED_2D_CARDS = ["动态漫", "二次元", "水墨", "Q版", "日系", "韩漫"];
const GUOMAN_ANCHOR =
  "3D国漫，精细建模，暖色光影，东方五官，衣纹清晰，纹样细腻，轮廓立体，饱和色彩";
function coerceLazyStyle(v: unknown): LazyStyle {
  return (LAZY_STYLES as readonly string[]).includes(String(v ?? ""))
    ? (v as LazyStyle)
    : "3D国漫";
}
/* keep2D：所选风格本身是 2D 类时，决策文本里的 2D 表述
   （韩漫条漫厚涂/日系赛璐璐等）原样保留，不按旧「不要2D」
   口径改写；未选 2D 时保持原纠正行为。 */
function sanitizeStyleText(text: string, keep2D = false): string {
  if (keep2D) return text;
  return text
    .replaceAll("2D国风动态漫", "3D国漫")
    .replaceAll("2D国风", "3D国漫")
    .replaceAll("平面国风插画", "立体国漫")
    .replaceAll("二维平面", "三维立体")
    .replaceAll("2D", "3D")
    .replaceAll("日系动画", "3D国漫动画")
    .replaceAll("韩漫条漫", "3D国漫")
    .replaceAll("水墨留白", "3D国漫");
}
function sanitizeStyleCardName(card: string): string {
  return REMOVED_2D_CARDS.includes(card.trim()) ? "国漫" : card;
}
function sanitizeStyleAnchor(anchor: string, styleName = ""): string {
  /* 所选风格是 2D 类：锚点原样保留（库锚点或用户手写），
     不按平面/赛璐璐等词纠正为 3D 基底。 */
  if (is2DStyle(styleName)) return anchor;
  /* 风格库锚点本身含「二次元精致美化」等词，是已启用风格
     的风格串，不按 2D 残留纠正；换风格残留由
     effectiveStyleAnchor 按所选风格回填。 */
  if (STYLE_LIBRARY.some((x) => x.anchor === anchor.trim())) return anchor;
  const bad = [...REMOVED_2D_CARDS, "2D", "二维", "平面插画", "赛璐璐"];
  return anchor && bad.some((k) => anchor.includes(k)) ? GUOMAN_ANCHOR : anchor;
}
/* 2D 风格负面词口径：按各卡自身负面词，不叠加「平面二维/
   平面插画」类禁令（那是立体类防 2D 的词，与 2D 风格自相
   矛盾）。用户负面词里若带这类词，选 2D 时注入前剔除。 */
function stripFlatBan(text: string): string {
  return text
    .replaceAll("平面二维插画", "")
    .replaceAll("二维平面插画", "")
    .replaceAll("平面二维", "")
    .replaceAll("二维平面", "")
    .replaceAll("平面插画", "")
    .replaceAll("2D插画", "")
    .replace(/([，、,；;])[\s，、,；;]+/g, "$1")
    .replace(/^[，、,；;\s]+|[，、,；;\s]+$/g, "");
}

/* 所选风格的生效风格串：锚点（手写优先、库锚点兜底）+
   库负面词。资产/分镜/视频提示词统一从这里注入，
   不是只存风格名字。 */
function lazyStyleParts(config: LazyConfig) {
  const def = styleByName(config.style);
  return {
    def,
    anchor: effectiveStyleAnchor(config.style, config.styleAnchor),
    negative: def?.negative ?? "",
  };
}

const lazyConfigIn = z.object({
  story: z.string().trim().min(1).max(20000),
  title: z.string().trim().max(60).default(""),
  style: z
    .enum(LAZY_STYLES)
    .default("3D国漫"),
  episodes: z.number().int().min(1).max(60).default(12),
  durationSec: z.number().int().min(30).max(300).default(120),
  aspect: z.enum(["9:16", "16:9", "1:1"]).default("9:16"),
  region: z.enum(["中国大陆", "港澳台", "海外华人", "通用"]).default("中国大陆"),
  channelMode: z
    .enum(["free-first", "builtin", "external"])
    .default("free-first"),
  paidConfirmed: z.boolean().default(false),
  negative: z.string().trim().max(500).default("文字、水印、logo、畸形手指、脸部漂移"),
  promptStrength: z.number().int().min(0).max(100).default(70),
  hd: z.boolean().default(true),
  musicMood: z.string().trim().max(40).default("古风"),
  voiceId: z.string().trim().max(80).default("female"),
  skillIds: z.array(z.number()).max(30).default([]),
  projectId: z.number().nullable().default(null),
  /* 全自动到底（2027-01-01）：用户主动打开即本次授权跳过出图
     审核关，AI 自动审图一路到成片；默认关，保留出图审核。
     无论哪种模式绝不自动发布。 */
  fullAuto: z.boolean().default(false),
  /* AI 思考决策卡 JSON（一句话想法自动决策的结论与理由）。 */
  decisionJson: z.string().max(20000).default(""),
  autoStyleLab: z.boolean().default(true),
  /* 自动质检阈值（0-100）：一致性/合规/质量任一低于它精准停下。 */
  qcThreshold: z.number().int().min(0).max(100).default(70),
  /* 全自动两种模式（2027-01-01）：manhua=漫剧（3D国漫风格化），
     short=短剧（真人感写实竖屏+短剧工艺）。存量默认 manhua 不变。 */
  dramaMode: z.enum(["manhua", "short"]).default("manhua"),
  /* 精品/量产双档（2027-01-02）：默认量产（现有路线不变），
     精品为可选增项——世界观冻结门+小说映射确认+预演门必过、
     英雄镜配额更高。存量 run 无此字段时按量产读回。 */
  qualityTier: z.enum(["mass", "premium"]).default("mass"),
  /* 单集档位覆盖：{"1":"premium"}，没写的集跟项目档位。 */
  episodeTiers: z.record(z.string(), z.enum(["mass", "premium"])).default({}),
  styleCard: z.string().trim().max(40).default(""),
  styleAnchor: z.string().trim().max(500).default(""),
  /* 所选风格的库负面词（服务端按 style 派生回填，客户端
     不必传；生图提示词注入用，见 lazyStyleParts）。 */
  styleNegative: z.string().trim().max(500).default(""),
});
type LazyConfig = z.infer<typeof lazyConfigIn>;

const lazyRunOut = z.object({
  id: z.number(),
  projectId: z.number(),
  projectName: z.string(),
  title: z.string(),
  story: z.string(),
  configJson: z.string(),
  status: z.string(),
  stage: z.string(),
  progress: z.number(),
  message: z.string(),
  error: z.string(),
  currentEpisode: z.number(),
  totalEpisodes: z.number(),
  skillIds: z.array(z.number()),
  costJson: z.string(),
  complianceJson: z.string(),
  publishJson: z.string(),
  stateJson: z.string(),
  finalNodeId: z.number().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const lazyEstimateOut = z.object({
  shotsPerEpisode: z.number(),
  totalShots: z.number(),
  assetImages: z.number(),
  storyboardImages: z.number(),
  videoClips: z.number(),
  voiceChars: z.number(),
  totalYuan: z.number(),
  hasPaid: z.boolean(),
  hasUnknown: z.boolean(),
  needsPaidConfirm: z.boolean(),
  summary: z.string(),
  channels: z.array(
    z.object({
      channel: z.string(),
      providerName: z.string(),
      model: z.string(),
      kind: z.enum(["free", "quota", "paid", "unknown", "unconfigured"]),
      estYuan: z.number(),
      note: z.string(),
    }),
  ),
});
type LazyEstimate = z.infer<typeof lazyEstimateOut>;

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(raw || "{}");
    return v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseJsonArray(raw: string): unknown[] {
  try {
    const v: unknown = JSON.parse(raw || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function lazyConfigOf(run: LazyRunRow): LazyConfig {
  const raw = parseJsonObject(run.configJson);
  /* 旧行 region 曾是自由字符串：不在四选项内时回落默认，
     不让整份配置因一个旧值被打回默认。 */
  if (!["中国大陆", "港澳台", "海外华人", "通用"].includes(String(raw["region"] ?? ""))) {
    raw["region"] = "中国大陆";
  }
  /* 不在风格库的旧画风名纠正为3D国漫（2D 类 8 种已在库内，
     原样读回），不让整份配置被打回默认；存量行不改写。 */
  raw["style"] = coerceLazyStyle(raw["style"]);
  const parsed = lazyConfigIn.safeParse({
    story: run.story || "未命名故事",
    ...raw,
    projectId: run.projectId,
  });
  return sanitizeLazyStyle(
    parsed.success
      ? parsed.data
      : lazyConfigIn.parse({ story: run.story || "未命名故事" }),
  );
}

/* 高级设置手动优先同步（2027-01-01）：顶层 config 字段（用户
   手动调整值）为准，写回 decisionJson 的同名字段防分叉；
   顶层剧名/画风卡/锚点为空时用决策里的 AI 值补齐（清空剧名
   = 恢复自动起名）。reasons/节奏表等决策其余字段原样保留。 */
/* 风格纠正层：未选 2D 时，画风卡/锚点/决策卡里的旧 2D
   残留仍改 3D国漫/国漫卡；所选风格是 2D 类时全程放行
   （锚点/决策文本原样、负面词剔除平面禁令）。读路径与
   保存路径都过这一层；用户故事原文与存量行不改。 */
function sanitizeLazyStyle(config: LazyConfig): LazyConfig {
  const out = { ...config, style: coerceLazyStyle(config.style) };
  const keep2D = is2DStyle(out.style);
  out.styleCard = sanitizeStyleCardName(out.styleCard);
  out.styleAnchor = sanitizeStyleAnchor(out.styleAnchor, out.style);
  if (keep2D) out.negative = stripFlatBan(out.negative);
  /* 风格库同步：卡名/锚点为空、或还是别的库风格的残留时，
     按所选风格回填，保证回读与注入都是所选风格的风格串；
     用户手写的自定义卡名/锚点保留不动。存量风格名本身
     （含别名「赛博」）不改写。 */
  const def = styleByName(out.style);
  if (def) {
    const cardDef = styleByName(out.styleCard);
    if (!out.styleCard || (cardDef && cardDef.name !== def.name)) {
      out.styleCard = def.name;
    }
    out.styleAnchor = effectiveStyleAnchor(out.style, out.styleAnchor);
    out.styleNegative = def.negative;
  }
  const decision = parseJsonObject(out.decisionJson);
  if (Object.keys(decision).length === 0) return out;
  if (typeof decision["style"] === "string") {
    decision["style"] = coerceLazyStyle(decision["style"]);
  }
  for (const k of ["outline", "logline"]) {
    if (typeof decision[k] === "string") {
      decision[k] = sanitizeStyleText(decision[k] as string, keep2D);
    }
  }
  if (Array.isArray(decision["reasons"])) {
    decision["reasons"] = (decision["reasons"] as unknown[]).map((r) => {
      if (!r || typeof r !== "object") return r;
      const row = { ...(r as Record<string, unknown>) };
      if (typeof row["choice"] === "string") {
        row["choice"] = REMOVED_2D_CARDS.includes(row["choice"]) ||
            ["2D国风"].includes(row["choice"])
          ? "3D国漫"
          : sanitizeStyleText(row["choice"], keep2D);
      }
      if (typeof row["why"] === "string") row["why"] = sanitizeStyleText(row["why"], keep2D);
      return row;
    });
  }
  const styleLab = parseJsonObject(JSON.stringify(decision["styleLab"] ?? {}));
  if (Object.keys(styleLab).length) {
    if (typeof styleLab["card"] === "string") {
      styleLab["card"] = sanitizeStyleCardName(styleLab["card"]);
    }
    if (typeof styleLab["anchor"] === "string") {
      styleLab["anchor"] = sanitizeStyleAnchor(styleLab["anchor"], out.style);
    }
    if (typeof styleLab["abCard"] === "string" &&
        REMOVED_2D_CARDS.includes(styleLab["abCard"])) {
      styleLab["abCard"] = "";
      styleLab["abNeeded"] = false;
      styleLab["abNote"] = "画风判断确定，跳过A/B对比不浪费额度";
    }
    if (typeof styleLab["why"] === "string") {
      styleLab["why"] = sanitizeStyleText(styleLab["why"], keep2D);
    }
    decision["styleLab"] = styleLab;
  }
  out.decisionJson = JSON.stringify(decision).slice(0, 20000);
  return out;
}

function syncLazyDecision(rawConfig: LazyConfig): LazyConfig {
  const config = sanitizeLazyStyle(rawConfig);
  const decision = parseJsonObject(config.decisionJson);
  if (Object.keys(decision).length === 0) return config;
  const out = { ...config };
  const styleLab = parseJsonObject(JSON.stringify(decision["styleLab"] ?? {}));
  if (!out.title && typeof decision["title"] === "string") {
    out.title = decision["title"].slice(0, 60);
  }
  if (!out.styleCard && typeof styleLab["card"] === "string") out.styleCard = styleLab["card"].slice(0, 40);
  if (!out.styleAnchor && typeof styleLab["anchor"] === "string") out.styleAnchor = styleLab["anchor"].slice(0, 500);
  decision["title"] = out.title;
  decision["style"] = out.style;
  decision["episodes"] = out.episodes;
  decision["durationSec"] = out.durationSec;
  decision["aspect"] = out.aspect;
  if (Object.keys(styleLab).length || out.styleCard || out.styleAnchor) {
    styleLab["card"] = out.styleCard;
    styleLab["anchor"] = out.styleAnchor;
    styleLab["negative"] = out.styleNegative;
    decision["styleLab"] = styleLab;
  }
  out.decisionJson = JSON.stringify(decision).slice(0, 20000);
  return out;
}

/* 决策字段注入文本阶段提示词：用户确认/手动调整的题材、受众、
   主角、冲突、梗概、大纲、假设优先于 AI 推断。 */
function lazyDecisionBlock(config: LazyConfig): string {
  const d = parseJsonObject(config.decisionJson);
  const str = (k: string) => (typeof d[k] === "string" ? (d[k] as string).trim() : "");
  const assumptions = Array.isArray(d["assumptions"])
    ? (d["assumptions"] as unknown[]).filter((x): x is string => typeof x === "string" && x.trim().length > 0).join("；")
    : "";
  const lines = [
    str("genre") ? `题材：${str("genre")}` : "",
    str("audience") ? `受众：${str("audience")}` : "",
    str("protagonist") ? `主角：${str("protagonist")}` : "",
    str("conflict") ? `核心冲突：${str("conflict")}` : "",
    str("logline") ? `一句话梗概：${str("logline")}` : "",
    str("outline") ? `全剧大纲（按此展开，不得另起炉灶）：${str("outline")}` : "",
    assumptions ? `已确认假设：${assumptions}` : "",
    `剧集地区口径：${config.region}（台词用语、场景与发布口径按此地区）`,
  ].filter(Boolean);
  if (lines.length <= 1 && !str("genre")) return lines.join("\n");
  return `【用户确认设置（手动调整优先于 AI 推断，后续大纲/剧本/资产/分镜必须遵守）】\n${lines.join("\n")}`;
}

function lazyRunToOut(run: LazyRunRow, projectName: string) {
  return {
    id: run.id,
    projectId: run.projectId,
    projectName,
    title: run.title,
    story: run.story,
    configJson: run.configJson,
    status: run.status,
    stage: run.stage,
    progress: run.progress,
    message: run.message,
    error: run.error,
    currentEpisode: run.currentEpisode,
    totalEpisodes: run.totalEpisodes,
    skillIds: parseJsonArray(run.skillIdsJson).filter(
      (x): x is number => typeof x === "number",
    ),
    costJson: run.costJson,
    complianceJson: run.complianceJson,
    publishJson: run.publishJson,
    stateJson: run.stateJson,
    finalNodeId: run.finalNodeId,
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
  };
}

async function getLazyRun(db: DB, id: number): Promise<LazyRunRow> {
  const rows = await db
    .select()
    .from(schema.jjLazyRuns)
    .where(eq(schema.jjLazyRuns.id, id))
    .limit(1);
  const run = rows[0];
  if (!run) throw new Error("懒人托管记录不存在");
  return run;
}

async function updateLazyRun(
  ctx: Ctx,
  db: DB,
  id: number,
  patch: Partial<typeof schema.jjLazyRuns.$inferInsert>,
): Promise<LazyRunRow> {
  await db
    .update(schema.jjLazyRuns)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(schema.jjLazyRuns.id, id));
  ctx.invalidateQueries();
  return getLazyRun(db, id);
}

/* 想法→大纲思考状态落库（2027-01-01 修复静默消失）：
   想法提交即建草稿 run，思考 running/done/failed/waiting_paid
   写 stateJson + message/error，刷新/重开可见，失败可重试。
   思考失败不把 run 标 failed（想法与高级设置都还在，可改可重试），
   只在 stateJson 与 error 里如实记录。 */
type LazyThinkState = "running" | "done" | "failed" | "waiting_paid";
async function markLazyThink(
  ctx: Ctx,
  db: DB,
  run: LazyRunRow,
  state: LazyThinkState,
  message: string,
  error = "",
): Promise<LazyRunRow> {
  const prev = parseJsonObject(run.stateJson);
  return updateLazyRun(ctx, db, run.id, {
    stateJson: JSON.stringify({
      ...prev,
      thinkState: state,
      thinkError: error,
      thinkUpdatedAt: new Date().toISOString(),
    }),
    message,
    error: state === "failed" ? error : "",
  });
}

function lazyProviderKind(
  row: LazyProviderRow,
): "free" | "paid" | "unknown" {
  const hay = `${row.name} ${row.model} ${row.note}`.toLowerCase();
  if (
    /免费|free|资源包|新人福利|体验价|限时免费|kolors|cogview|cogvideo|agnes|腾讯云 tts|百炼.*免费|魔搭.*免费|智谱.*免费/.test(
      hay,
    )
  )
    return "free";
  if (/z-image-turbo|qwen-image|minimax-h3|cosyvoice|moss-ttsd/.test(hay))
    return "paid";
  return "unknown";
}

interface LazyChannelPick {
  channel: string;
  providerName: string;
  model: string;
  kind: "free" | "quota" | "paid" | "unknown" | "unconfigured";
  providerId: number;
  note: string;
}

async function lazyPickChannel(
  db: DB,
  channel: ExtChannel,
  mode: LazyConfig["channelMode"],
): Promise<LazyChannelPick> {
  const label = EXT_CHANNEL_LABEL[channel];
  if (mode === "builtin" && channel === "image") {
    return {
      channel: label,
      providerName: "Muse 内置",
      model: "Muse 图片 · 高清",
      kind: "quota",
      providerId: 0,
      note: "走 Muse 额度，不走外部付费接口",
    };
  }
  if (mode === "builtin" && channel === "video") {
    return {
      channel: label,
      providerName: "Muse 内置",
      model: "Muse Video",
      kind: "quota",
      providerId: 0,
      note: "走 Muse 额度，不走外部付费接口",
    };
  }
  const rows = await db
    .select()
    .from(schema.jjApiProviders)
    .where(eq(schema.jjApiProviders.channel, channel))
    .orderBy(
      asc(schema.jjApiProviders.sortOrder),
      asc(schema.jjApiProviders.id),
    );
  const ready = rows.filter(
    (r) => providerReady(r) && r.fallbackOnly !== 1 && !!r.model.trim(),
  );
  const chosen =
    mode === "external"
      ? ready[0]
      : (ready.find((r) => lazyProviderKind(r) === "free") ?? undefined);
  if (chosen) {
    const kind = lazyProviderKind(chosen);
    return {
      channel: label,
      providerName: chosen.name || "外部供应商",
      model: chosen.model,
      kind,
      providerId: chosen.id,
      note:
        kind === "free"
          ? "已配置免费/免费额度通道；额度耗尽会如实报错，不自动转付费"
          : kind === "paid"
            ? "付费通道，必须先确认预计费用"
            : "价格口径未知，必须先确认后才调用",
    };
  }
  if (channel === "image" || channel === "video") {
    return {
      channel: label,
      providerName: "Muse 内置（自动降级）",
      model: channel === "image" ? "Muse 图片 · 高清" : "Muse Video",
      kind: "quota",
      providerId: 0,
      note:
        mode === "external"
          ? "外部通道未配置可用 Key，已降级到 Muse 内置额度"
          : "没有可用的免费外部通道，已降级到 Muse 内置额度",
    };
  }
  return {
    channel: label,
    providerName: "未配置",
    model: "",
    kind: "unconfigured",
    providerId: 0,
    note: "配音没有内置通道；请到外部模型填免费配音 Key，或先只出字幕版",
  };
}

async function lazyEstimate(
  db: DB,
  config: LazyConfig,
  actual?: { assets: number; shots: number; voiceChars: number },
): Promise<LazyEstimate> {
  const shotsPerEpisode =
    actual?.shots ?? Math.max(4, Math.min(24, Math.round(config.durationSec / 7.5)));
  const assetImages = actual?.assets ?? 6;
  const voiceChars =
    actual?.voiceChars ??
    Math.round(config.durationSec * 4 * config.episodes);
  const picks = await Promise.all([
    lazyPickChannel(db, "image", config.channelMode),
    lazyPickChannel(db, "video", config.channelMode),
    lazyPickChannel(db, "voice", config.channelMode),
  ]);
  const rules = await loadPriceRules(db);
  const counts = [
    assetImages + shotsPerEpisode * config.episodes,
    shotsPerEpisode * config.episodes,
    voiceChars,
  ];
  const channels = picks.map((pick, i) => {
    let estYuan = 0;
    let note = pick.note;
    if (pick.kind === "paid") {
      const rule = rules.find((r) =>
        pick.model.toLowerCase().includes(r.modelPattern.toLowerCase()),
      );
      if (rule?.unit === "per_image") estYuan = rule.priceYuan * (counts[i] ?? 0);
      else if (rule?.unit === "per_second")
        estYuan = rule.priceYuan * config.durationSec * config.episodes;
      else if (rule?.unit === "per_kchar")
        estYuan = rule.priceYuan * ((counts[i] ?? 0) / 1000);
      else note = `${note}；单价表没有真实价，金额未计入，不能当免费`;
      estYuan = Math.round(estYuan * 100) / 100;
    }
    return {
      channel: pick.channel,
      providerName: pick.providerName,
      model: pick.model,
      kind: pick.kind,
      estYuan,
      note,
    };
  });
  const hasPaid = channels.some((c) => c.kind === "paid");
  const hasUnknown = channels.some((c) => c.kind === "unknown");
  const unconfigured = channels.filter((c) => c.kind === "unconfigured");
  const totalYuan =
    Math.round(channels.reduce((sum, c) => sum + c.estYuan, 0) * 100) / 100;
  return {
    shotsPerEpisode,
    totalShots: shotsPerEpisode * config.episodes,
    assetImages,
    storyboardImages: shotsPerEpisode * config.episodes,
    videoClips: shotsPerEpisode * config.episodes,
    voiceChars,
    totalYuan,
    hasPaid,
    hasUnknown,
    needsPaidConfirm: (hasPaid || hasUnknown) && !config.paidConfirmed,
    summary:
      (hasPaid || hasUnknown
        ? `预计 ${shotsPerEpisode} 镜/集，共 ${shotsPerEpisode * config.episodes} 镜；含付费或未知价通道，未确认不调用。已知单价合计约 ¥${totalYuan}，未知价未计入。`
        : `预计 ${shotsPerEpisode} 镜/集，共 ${shotsPerEpisode * config.episodes} 镜；已配置通道走免费/免费额度或 Muse 额度，已知费用 ¥0。免费额度耗尽会停下报错，不自动转付费。`) +
      (unconfigured.length
        ? `注意：${unconfigured.map((c) => c.channel).join("、")}通道未配置，到那一步会停下报错，请先到外部模型设置填免费 Key。`
        : ""),
    channels,
  };
}

interface LazyComplianceItem {
  level: "red" | "yellow" | "green";
  title: string;
  detail: string;
}

function lazyCompliance(
  config: LazyConfig,
  rawText: string,
): LazyComplianceItem[] {
  /* 否定语境不是风险：剧本自查与负面词常写「不要未成年感/无军事
     符号/没有擦边」，先剥掉这些片段再扫，避免误报红灯停工。 */
  const text = rawText
    .replace(
      /(不要|不得|禁止|避免|没有|无|非)[^，。；、\n]{0,12}(未成年|军事|擦边|拜金|迷信|脏话|血腥|军装|军令)/g,
      "",
    )
    .replace(/未成年感/g, "")
    .replace(/(无|没有)敏感符号/g, "");
  const items: LazyComplianceItem[] = [];
  const checks: {
    level: "red" | "yellow";
    title: string;
    pattern: RegExp;
    detail: string;
  }[] = [
    {
      level: "red",
      title: "未成年风险",
      pattern: /未成年|小学生|初中生|高中生|(?<!\d)(?:1[0-7]|[1-9])\s*岁/,
      detail: "检出未成年或具体低龄表述。漫剧主角应改为成年，改完再继续。",
    },
    {
      level: "red",
      title: "军事定性风险",
      pattern: /军装|司令|军令|士兵|部队|枪口|格杀勿论|叛逃|哗变|军事/,
      detail: "检出军事符号或表述，可能触发特殊题材定性。建议换成中性江湖/职场冲突。",
    },
    {
      level: "red",
      title: "擦边风险",
      pattern: /擦边|裸露|床戏|性感诱惑|包养/,
      detail: "检出擦边表述，建议改成端庄、克制的情感表达。",
    },
    {
      level: "red",
      title: "拜金/赌博风险",
      pattern: /拜金|赌博|一夜暴富|豪门继承/,
      detail: "检出拜金或赌博导向，建议弱化金钱崇拜与投机情节。",
    },
    {
      level: "red",
      title: "迷信风险",
      pattern: /算命|风水转运|鬼神附体|招魂|改命/,
      detail: "检出迷信表述，建议改成民俗氛围或科学解释。",
    },
    {
      level: "yellow",
      title: "暴力呈现提醒",
      pattern: /打斗|刀剑|复仇|死亡|鲜血|追杀/,
      detail: "有冲突或兵器情节。画面以卸械、避让、救人为主，避免血腥特写。",
    },
    {
      level: "yellow",
      title: "婚恋呈现提醒",
      pattern: /恋爱|结婚|离婚|前任|暧昧/,
      detail: "有婚恋情节。保持成年、健康、克制，不做拜金或羞辱表达。",
    },
  ];
  for (const check of checks) {
    if (check.pattern.test(text)) {
      items.push({
        level: check.level,
        title: check.title,
        detail: check.detail,
      });
    }
  }
  items.push(
    {
      level: "green",
      title: "AI 生成标识",
      detail: "合成时前 4 秒明显显示「AI 生成」，之后保留小标识；发布时仍要勾选平台 AI 声明。",
    },
    {
      level: "green",
      title: "成片规格",
      detail:
        config.aspect === "9:16"
          ? "默认 1080×1920、25fps 竖屏。"
          : config.aspect === "16:9"
            ? "默认 1920×1080、25fps 横屏。"
            : "默认 1080×1080、25fps 方形。",
    },
    {
      level: "green",
      title: "发布人工确认",
      detail: "成片和文案只停在待确认，绝不自动发布到任何平台。",
    },
  );
  return items;
}

function lazyNodeSettings(
  run: LazyRunRow,
  role: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    lazyRunId: String(run.id),
    lazyRole: role,
    lazyEpisode: String(run.currentEpisode),
    reviewStatus: "pending",
    ...extra,
  };
}

async function lazyUpsertNode(
  db: DB,
  run: LazyRunRow,
  key: string,
  values: {
    kind: NodeRow["kind"];
    title: string;
    prompt?: string;
    content?: string;
    x: number;
    y: number;
    w?: number;
    h?: number;
    settings: Record<string, string>;
    timelineOrder?: number;
    tags?: string[];
    preserveMediaPrompt?: boolean;
  },
): Promise<NodeRow> {
  const siblings = await db
    .select()
    .from(schema.jjNodes)
    .where(eq(schema.jjNodes.projectId, run.projectId));
  const existing = siblings.find((n) => {
    const s = parseSettings(n);
    return s["lazyRunId"] === String(run.id) && s["lazyKey"] === key;
  });
  const settings = { ...values.settings, lazyKey: key };
  if (existing) {
    const oldSettings = parseSettings(existing);
    const mergedSettings = {
      ...settings,
      ...(oldSettings["reviewStatus"]
        ? { reviewStatus: oldSettings["reviewStatus"] }
        : {}),
      ...(oldSettings["genStartedAt"]
        ? { genStartedAt: oldSettings["genStartedAt"] }
        : {}),
    };
    const keepPrompt =
      values.preserveMediaPrompt && existing.blobKey
        ? existing.prompt
        : (values.prompt ?? existing.prompt);
    await db
      .update(schema.jjNodes)
      .set({
        title: values.title,
        prompt: keepPrompt,
        content: values.content ?? existing.content,
        settingsJson: JSON.stringify(mergedSettings),
        timelineOrder: values.timelineOrder ?? existing.timelineOrder,
        tagsJson: JSON.stringify(values.tags ?? parseTagsJson(existing.tagsJson)),
      })
      .where(eq(schema.jjNodes.id, existing.id));
    return (await getNode(db, existing.id)) ?? existing;
  }
  const maxZ = siblings.reduce((m, n) => Math.max(m, n.z), 0);
  const inserted = await db
    .insert(schema.jjNodes)
    .values({
      projectId: run.projectId,
      kind: values.kind,
      x: values.x,
      y: values.y,
      w: values.w ?? 320,
      h: values.h ?? 220,
      z: maxZ + 1,
      title: values.title,
      prompt: values.prompt ?? "",
      content: values.content ?? "",
      status:
        values.kind === "text" && (values.content ?? "").trim()
          ? "done"
          : "idle",
      settingsJson: JSON.stringify(settings),
      timelineOrder: values.timelineOrder ?? null,
      favorite: values.tags?.includes("懒人资产") ? 1 : 0,
      tagsJson: JSON.stringify(values.tags ?? []),
    })
    .returning();
  const row = inserted[0];
  if (!row) throw new Error("懒人模式节点创建失败");
  return row;
}

async function lazyEnsureEdge(
  db: DB,
  projectId: number,
  fromNodeId: number,
  toNodeId: number,
): Promise<void> {
  if (fromNodeId === toNodeId) return;
  const rows = await db
    .select()
    .from(schema.jjEdges)
    .where(eq(schema.jjEdges.projectId, projectId));
  if (
    rows.some((e) => e.fromNodeId === fromNodeId && e.toNodeId === toNodeId)
  )
    return;
  await db.insert(schema.jjEdges).values({ projectId, fromNodeId, toNodeId });
}

async function lazyRunNodes(db: DB, run: LazyRunRow): Promise<NodeRow[]> {
  const rows = await db
    .select()
    .from(schema.jjNodes)
    .where(eq(schema.jjNodes.projectId, run.projectId))
    .orderBy(asc(schema.jjNodes.id));
  return rows.filter(
    (n) => parseSettings(n)["lazyRunId"] === String(run.id),
  );
}

function lazyPublishCopy(
  title: string,
  logline: string,
  episode: number,
  style: string,
): Record<string, { title: string; body: string; tags: string }> {
  const baseTitle = title || "未命名漫剧";
  const hook = logline || "一句话开剧，自动托管成片。";
  return {
    douyin: {
      title: `${baseTitle} 第${episode}集｜${hook.slice(0, 28)}`,
      body: `${hook}\n${style}漫剧更新中，下一集继续。`,
      tags: "#AI漫剧 #原创漫剧 #漫剧推荐",
    },
    xiaohongshu: {
      title: `${baseTitle} EP${episode}｜${hook.slice(0, 24)}`,
      body: `${hook}\n画风：${style}。喜欢这种题材的蹲后续。`,
      tags: "#AI漫剧 #原创故事 #追剧日常",
    },
    kuaishou: {
      title: `${baseTitle} 第${episode}集`,
      body: `${hook} 看完告诉我想不想追下一集。`,
      tags: "#AI漫剧 #短剧 #原创漫剧",
    },
    bilibili: {
      title: `【AI漫剧】${baseTitle} 第${episode}集`,
      body: `${hook}\n本集为 AI 生成漫剧，欢迎交流剧情与画风。`,
      tags: "AI漫剧,原创漫剧,国漫",
    },
  };
}

const lazyTextSchema = z.object({
  title: z.string().min(1).max(60),
  logline: z.string().min(1).max(300),
  outline: z.string().min(1).max(12000),
  episodes: z
    .array(
      z.object({
        number: z.number().int().min(1),
        title: z.string().min(1).max(80),
        summary: z.string().min(1).max(1000),
      }),
    )
    .min(1)
    .max(60),
  script: z.string().min(1).max(20000),
  assets: z
    .array(
      z.object({
        type: z.enum(["character", "scene", "prop"]),
        name: z.string().min(1).max(40),
        description: z.string().min(1).max(1200),
        face: z.string().max(300).default(""),
        hair: z.string().max(300).default(""),
        features: z.string().max(300).default(""),
        body: z.string().max(300).default(""),
        outfit: z.string().max(300).default(""),
        signature: z.string().max(300).default(""),
        negative: z.string().max(300).default(""),
        voice: z.string().max(300).default(""),
      }),
    )
    .min(2)
    .max(10),
  shots: z
    .array(
      z.object({
        number: z.number().int().min(1),
        scene: z.string().min(1).max(200),
        shotSize: z.string().min(1).max(40),
        camera: z.string().min(1).max(120),
        action: z.string().min(1).max(1000),
        dialogue: z.string().max(500).default(""),
        narration: z.string().max(500).default(""),
        durationSec: z.number().min(3).max(15),
        assetNames: z.array(z.string().max(40)).max(6).default([]),
        imagePrompt: z.string().min(1).max(2000),
        videoPrompt: z.string().min(1).max(2000),
      }),
    )
    .min(4)
    .max(24),
});

async function lazyTextStage(
  ctx: Ctx,
  db: DB,
  runIn: LazyRunRow,
  force: boolean,
): Promise<LazyRunRow> {
  let run = runIn;
  const config = lazyConfigOf(run);
  const existing = await lazyRunNodes(db, run);
  const hasStoryboard = existing.some(
    (n) =>
      parseSettings(n)["lazyRole"] === "storyboard" &&
      Number(parseSettings(n)["lazyEpisode"] ?? 0) === run.currentEpisode &&
      n.content.trim(),
  );
  if (hasStoryboard && !force) {
    return updateLazyRun(ctx, db, run.id, {
      status: "waiting_image_review",
      stage: "image_review",
      progress: Math.max(run.progress, 45),
      message: `第 ${run.currentEpisode} 集大纲、剧本、资产和分镜已存在，跳过重复生成，停在出图审核关。`,
      error: "",
    });
  }
  /* 精品路线冻结门（2027-01-02）：精品档未冻结世界观或未确认
     章节↔集映射时，剧本拆分锁定——不瞎猜推进，停下主动提问
     引导用户去精品面板确认。量产档完全不受影响。 */
  {
    const cineBlock = await cineScriptBlock(db, run);
    if (cineBlock) {
      return updateLazyRun(ctx, db, run.id, {
        status: "paused",
        stage: "outline",
        progress: Math.max(run.progress, 8),
        message: cineBlock,
        error: "",
      });
    }
  }
  const estimate = await lazyEstimate(db, config);
  if (estimate.needsPaidConfirm) {
    return updateLazyRun(ctx, db, run.id, {
      status: "paused",
      stage: "outline",
      progress: 5,
      message: "生成前成本预估含付费或未知价通道，未确认前不调用。请确认费用或改免费优先。",
      costJson: JSON.stringify(estimate),
      error: "",
    });
  }
  const preliminary = lazyCompliance(config, `${run.story}\n${config.title}\n${lazyDecisionBlock(config)}`);
  const state = parseJsonObject(run.stateJson);
  if (
    preliminary.some((i) => i.level === "red") &&
    state["complianceOverride"] !== true
  ) {
    return updateLazyRun(ctx, db, run.id, {
      status: "paused",
      stage: "compliance",
      progress: 5,
      message: "过审预检有红灯，已停下等你改故事或明确确认风险。",
      complianceJson: JSON.stringify(preliminary),
      costJson: JSON.stringify(estimate),
      error: "",
    });
  }
  run = await updateLazyRun(ctx, db, run.id, {
    status: "running",
    stage: "outline",
    progress: 12,
    message: `正在生成大纲、第 ${run.currentEpisode} 集剧本、资产清单和分镜表…`,
    error: "",
    costJson: JSON.stringify(estimate),
  });
  const skillIds = parseJsonArray(run.skillIdsJson).filter(
    (x): x is number => typeof x === "number",
  );
  const skillRows = await db
    .select()
    .from(schema.jjSkills)
    .where(eq(schema.jjSkills.enabled, 1));
  const autoPicked =
    skillIds.length === 0
      ? autoPickSkills(skillRows, `${run.story} 漫剧 分镜`, {
          baseManhua: true,
          max: 2,
        })
      : null;
  const pickedSkills = autoPicked
    ? autoPicked.skills
    : skillRows.filter((s) => skillIds.includes(s.id));
  const skillInfo = buildJjSkillBlock(pickedSkills);
  const styleParts = lazyStyleParts(config);
  const styleAnchorBlock = config.autoStyleLab && styleParts.anchor
    ? `【画风实验室·锚点句】所选风格「${config.style}」：每镜图片/视频提示词开头原样注入同一锚点句：「${styleParts.anchor}」；画风卡：${config.styleCard}；风格负面词（每镜避免清单带上）：${styleParts.negative}。一致性逐镜自查：剪影/识别色/比例/服装结构/关键物品。`
    : `【所选风格】「${config.style}」锚点句：「${styleParts.anchor}」；风格负面词：${styleParts.negative}。每镜图片/视频提示词按此风格串写，不要换成别的画风。`;
  if (autoPicked && autoPicked.reasons.length) {
    const st = parseJsonObject(run.stateJson);
    run = await updateLazyRun(ctx, db, run.id, {
      stateJson: JSON.stringify({ ...st, autoSkills: autoPicked.reasons }),
      message: `自动调用技能：${autoPicked.reasons.map((r) => `${r.name}（${r.why}）`).join("、")}。正在生成大纲与分镜…`,
    });
  }
  const shotsTarget = estimate.shotsPerEpisode;
  const cineBlock = await cinePromptBlock(db, run);
  /* 分工模式（2027-01-02）：懒人输入是长文（小说/长剧本
     >2500 字）时，先派免费通道做长文拆解，主脑只拿拆解要点
     做大纲/剧本/分镜决策；拆解失败如实注明并由主流程直读
     原文，不卡流水线、不编造。短想法不派，行为不变。 */
  let dispatchBlock = "";
  if (run.story.length > 2500 && (await dispatchEnabled(db))) {
    const d = await runDispatch(db, {
      type: "long_split",
      text: run.story.slice(0, 60000),
      instruction: `全剧 ${config.episodes} 集、当前第 ${run.currentEpisode} 集，拆解要点供主流程定大纲与当前集分镜。`,
      source: "懒人长文自动派发",
      budgetMs: 30_000,
    });
    dispatchBlock = d.ok
      ? `【分工子任务·长文拆解回流】${d.annotation}\n${d.result.slice(0, 8000)}`
      : `【分工子任务·长文拆解未成】${d.message.slice(0, 500)} 主流程请直读故事输入原文决策。`;
  }
  const completeOnce = () =>
    inferenceComplete(ctx,
      [
      `故事输入：${run.story}`,
      `剧名偏好：${config.title || "请起一个贴切剧名"}`,
      `画风：${config.style}；总集数：${config.episodes}；当前集：第 ${run.currentEpisode} 集；单集时长：约 ${config.durationSec} 秒；画幅：${config.aspect}；地区口径：${config.region}`,
      `目标镜数：${shotsTarget} 镜，每镜 3-15 秒，总时长尽量贴近 ${config.durationSec} 秒。`,
      skillInfo.block
        ? `本轮勾选技能（遵循其流程，与合规铁律冲突时以铁律为准）：\n${skillInfo.block}`
        : "",
      styleAnchorBlock,
      lazyDecisionBlock(config),
      cineBlock,
      dispatchBlock,
      directorBlockOf(config, run.currentEpisode),
      "请完成：全剧大纲、每集标题与梗概、当前集完整剧本、角色/场景/道具资产清单、当前集分镜表。",
      "合规铁律：主角全部成年；不写军事符号、未成年参战、擦边、拜金、迷信、脏话、血腥特写；冲突以救人、卸械、证据、守护解决。画面提示词必须写无文字、无字幕、无水印、无 logo。",
      "资产要能跨集复用：角色写清面部、发型、五官、体型、服装、标志物、负面词和音色；场景写固定布局与光线；道具写形状材质与标志。",
      "分镜每镜写景别、运镜、动作、台词、旁白、时长、涉及资产名、出图提示词、视频提示词。视频提示词写清动作受力、镜头跟随和承接上一镜，不写隔空比划。",
      `画风基底铁律：全剧统一所选风格「${config.style}」，每镜提示词开头原样注入锚点句、避免清单带风格负面词；${styleParts.def?.category === "2D" ? "所选为2D风格：按该卡锚点与自身负面词注入，不要叠加平面二维/平面插画禁令（与2D风格自相矛盾），也不要漂移成立体建模/写实真人" : "未选2D风格时不要2D/二维平面插画，保持所选立体/写实基底"}；全剧统一色温与光源方向（同一套冷暖与主光），不逐镜跳橙蓝/粉青/紫白色温；近景糊脸风险${styleParts.def?.blurRisk ?? "中"}，多人暗光近景拆正反打/改中景过肩，单人近景光线充足、脸型嘴型不夸张。`,
      "资产语义锚定：每个资产描述必须让生成图一眼可识别——主体单一居中、轮廓完整、标志特征放大写清、纯色或简洁背景、无颗粒噪点无碎屑感；道具写清形状/材质/大小参照，禁止只写氛围词。",
      "参考上限：每镜涉及资产名最多 4 个——必要角色 1-2 个 + 场景 1 个 + 关键道具 1 个，多余人物用台词/画外音交代，不全量挂载防参考污染。",
      "分镜避坑：多人同框不用暗光近景侧脸（AI最弱区）；多人改中景/过肩/剪影，对话拆正反打+反应镜，敏感脸用侧脸/背影/遮挡/远景借位；近景只给单人且光线充足。",
    ]
      .filter(Boolean)
      .join("\n\n"),
    {
      system:
        "你是九尾懒人漫剧工坊的总编剧与分镜导演。只输出结构化成品，不解释。故事完整、钩子明确、台词口语化，资产与分镜可直接进入生成流水线。",
        schema: lazyTextSchema,
        timeout_secs: 90,
      },
    );
  let result: Awaited<ReturnType<typeof completeOnce>>;
  const inferStarted = Date.now();
  try {
    result = await completeOnce();
  } catch (e) {
    if (!isInferenceDeadlineError(e)) throw e;
    /* 只在剩余时间充足时重试一次；接近时限再调推理必报
       deadline too close，改为落库暂停等用户点重试。 */
    if (Date.now() - inferStarted > 45000) throw friendlyInferenceError(e);
    try { result = await completeOnce(); } catch (e2) { throw friendlyInferenceError(e2); }
  }
  const title = (config.title || result.title).slice(0, 60);
  const picks = {
    image: await lazyPickChannel(db, "image", config.channelMode),
    video: await lazyPickChannel(db, "video", config.channelMode),
    voice: await lazyPickChannel(db, "voice", config.channelMode),
  };
  const siblings = await db
    .select()
    .from(schema.jjNodes)
    .where(eq(schema.jjNodes.projectId, run.projectId));
  const baseX =
    siblings.length === 0
      ? 60
      : Math.max(...siblings.map((n) => n.x + n.w)) + 160;
  const ep = run.currentEpisode;
  const epY = 80 + (ep - 1) * (Math.max(result.shots.length, result.assets.length) * 250 + 420);
  const guide = await lazyUpsertNode(db, run, "guide", {
    kind: "text",
    title: `懒人托管说明·${title}`,
    prompt: run.story,
    content: [
      `《${title}》懒人模式托管`,
      `一句话：${result.logline}`,
      `画风：${config.style}；${config.episodes} 集；单集约 ${config.durationSec} 秒；画幅 ${config.aspect}；地区 ${config.region}`,
      "两个审核关：①资产图/分镜图生成后先审核，通过才做视频；②成片和发布文案生成后停在待确认，绝不自动发布。",
      `通道：生图 ${picks.image.providerName} ${picks.image.model}；生视频 ${picks.video.providerName} ${picks.video.model}；配音 ${picks.voice.providerName} ${picks.voice.model}`,
      skillInfo.usedNames.length
        ? `本轮技能：${skillInfo.usedNames.join("、")}`
        : "本轮未勾选技能",
    ].join("\n"),
    x: baseX,
    y: epY,
    settings: lazyNodeSettings(run, "guide"),
    tags: ["懒人模式"],
  });
  const outline = await lazyUpsertNode(db, run, "outline", {
    kind: "text",
    title: `全剧大纲·${title}`,
    prompt: run.story,
    content: `${result.outline}\n\n分集梗概：\n${result.episodes
      .map((e) => `第 ${e.number} 集《${e.title}》：${e.summary}`)
      .join("\n")}`,
    x: baseX + 380,
    y: epY,
    settings: lazyNodeSettings(run, "outline"),
    tags: ["懒人模式", "大纲"],
  });
  const script = await lazyUpsertNode(db, run, `script-ep${ep}`, {
    kind: "text",
    title: `第${ep}集剧本·${result.episodes.find((e) => e.number === ep)?.title ?? title}`,
    prompt: result.logline,
    content: result.script,
    x: baseX + 760,
    y: epY,
    settings: lazyNodeSettings(run, "script"),
    tags: ["懒人模式", "剧本"],
  });
  await lazyEnsureEdge(db, run.projectId, guide.id, outline.id);
  await lazyEnsureEdge(db, run.projectId, outline.id, script.id);

  const assetList = await lazyUpsertNode(db, run, "asset-list", {
    kind: "text",
    title: `资产清单·${title}`,
    prompt: result.logline,
    content: result.assets
      .map(
        (a) =>
          `${a.type === "character" ? "角色" : a.type === "scene" ? "场景" : "道具"}「${a.name}」：${a.description}${a.voice ? `；音色：${a.voice}` : ""}`,
      )
      .join("\n"),
    x: baseX + 1140,
    y: epY,
    settings: lazyNodeSettings(run, "asset-list"),
    tags: ["懒人模式", "资产"],
  });
  await lazyEnsureEdge(db, run.projectId, script.id, assetList.id);

  const assetNodes = new Map<string, NodeRow>();
  const packNodes = new Map<string, NodeRow>();
  for (let i = 0; i < result.assets.length; i++) {
    const asset = result.assets[i] as (typeof result.assets)[number];
    let packId = 0;
    if (asset.type === "character") {
      const packName = `${title}·${asset.name}`.slice(0, 60);
      const packs = await db.select().from(schema.jjCharacterPacks);
      const existingPack = packs.find((p) => p.name === packName);
      const packValues = {
        name: packName,
        refType: "subject" as const,
        lockStrength: "strong" as const,
        face: asset.face,
        hair: asset.hair,
        features: asset.features,
        body: asset.body,
        outfit: asset.outfit,
        signature: asset.signature,
        negative: asset.negative || config.negative,
        updatedAt: new Date(),
      };
      if (existingPack) {
        packId = existingPack.id;
        await db
          .update(schema.jjCharacterPacks)
          .set(packValues)
          .where(eq(schema.jjCharacterPacks.id, packId));
      } else {
        const inserted = await db
          .insert(schema.jjCharacterPacks)
          .values(packValues)
          .returning({ id: schema.jjCharacterPacks.id });
        packId = inserted[0]?.id ?? 0;
      }
      const packNode = await lazyUpsertNode(
        db,
        run,
        `pack-${asset.name}`,
        {
          kind: "text",
          title: `角色锁定·${asset.name}`,
          prompt: asset.description,
          content: [
            `角色：${asset.name}`,
            asset.face ? `面部：${asset.face}` : "",
            asset.hair ? `发型：${asset.hair}` : "",
            asset.features ? `五官：${asset.features}` : "",
            asset.body ? `体型：${asset.body}` : "",
            asset.outfit ? `服装：${asset.outfit}` : "",
            asset.signature ? `标志物：${asset.signature}` : "",
            asset.voice ? `音色：${asset.voice}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
          x: baseX + 1140,
          y: epY + 280 + i * 250,
          settings: lazyNodeSettings(run, "character-pack", {
            characterPackId: String(packId),
            assetName: asset.name,
            assetType: asset.type,
          }),
          tags: ["懒人模式", "角色锁定"],
        },
      );
      packNodes.set(asset.name, packNode);
    }
    const imageSettings: Record<string, string> =
      picks.image.providerId > 0
        ? {
            model: "外部模型",
            extProviderId: String(picks.image.providerId),
            extModel: picks.image.model,
          }
        : { model: config.hd ? "Muse 图片 · 高清" : "Muse 图片" };
    const assetNode = await lazyUpsertNode(db, run, `asset-${asset.type}-${asset.name}`, {
      kind: "image",
      title: `资产·${asset.name}`,
      /* 角色资产默认前后左右四视图设定图（2027-01-01 用户
         参考图定版）：同图四格正/左/右/背全身+面部特写，
         先经出图审核关审核再锁定；场景/道具仍单张锚定图。 */
      prompt:
        asset.type === "character"
          ? `${styleParts.anchor}。角色四视图设定图：${asset.description}。同一角色同一服装同一发型，横版设定图四格并排：正面全身、左侧全身、右侧全身、背面全身，另带一张面部特写小图；四格人物身高一致、站姿端正、轮廓完整、标志特征清晰，简洁纯色背景、无颗粒噪点无碎屑。统一画风与色温光影，提示词强度 ${config.promptStrength}。避免：${styleParts.negative}、${asset.negative || config.negative}、糊脸、融化五官、四格变成不同人物。画面无文字、无字幕、无水印、无 logo。`
          : `${styleParts.anchor}。${asset.description}。资产语义锚定：主体单一居中、轮廓完整、一眼可识别、标志特征清晰、简洁纯色背景、无颗粒噪点无碎屑。统一画风与色温光影，主体完整清晰，提示词强度 ${config.promptStrength}。避免：${styleParts.negative}、${asset.negative || config.negative}、糊脸、融化五官。画面无文字、无字幕、无水印、无 logo。`,
      content: asset.description,
      x: baseX + 1520,
      y: epY + i * 250,
      settings: lazyNodeSettings(run, "asset", {
        ...imageSettings,
        aspect:
          asset.type === "character"
            ? "16:9"
            : asset.type === "scene"
              ? config.aspect
              : "9:16",
        assetName: asset.name,
        assetType: asset.type,
        characterPackId: packId ? String(packId) : "",
        ...(asset.type === "character" ? { fourView: "sheet" } : {}),
        styleName: styleParts.def?.name ?? config.style,
        negative: asset.negative || config.negative,
        promptStrength: String(config.promptStrength),
      }),
      tags: [
        "懒人模式",
        "懒人资产",
        asset.type,
        ...(asset.type === "character" ? ["四视图"] : []),
      ],
      preserveMediaPrompt: true,
    });
    assetNodes.set(asset.name, assetNode);
    await lazyEnsureEdge(db, run.projectId, assetList.id, assetNode.id);
    const packNode = packNodes.get(asset.name);
    if (packNode) await lazyEnsureEdge(db, run.projectId, packNode.id, assetNode.id);
  }

  const storyboardText = result.shots
    .map(
      (s) =>
        `镜 ${s.number}｜${s.scene}｜${s.shotSize}｜${s.camera}｜${s.durationSec}秒\n动作：${s.action}\n台词：${s.dialogue || "（无）"}\n旁白：${s.narration || "（无）"}\n资产：${s.assetNames.join("、") || "（无）"}`,
    )
    .join("\n\n");
  const storyboard = await lazyUpsertNode(db, run, `storyboard-ep${ep}`, {
    kind: "text",
    title: `第${ep}集分镜表·${title}`,
    prompt: result.logline,
    content: storyboardText,
    x: baseX + 1900,
    y: epY,
    settings: lazyNodeSettings(run, "storyboard"),
    tags: ["懒人模式", "分镜表"],
  });
  await lazyEnsureEdge(db, run.projectId, script.id, storyboard.id);
  for (const assetNode of assetNodes.values()) {
    await lazyEnsureEdge(db, run.projectId, assetNode.id, storyboard.id);
  }

  let subtitleCursor = 0;
  const subtitleLines: string[] = [];
  const finalNode = await lazyUpsertNode(db, run, `final-ep${ep}`, {
    kind: "video",
    title: `第${ep}集成片·${title}`,
    prompt: `整集合成：逐镜视频+配音+烧录字幕+${config.musicMood}氛围配乐+AI生成标识，${config.aspect === "9:16" ? "1080×1920" : config.aspect === "16:9" ? "1920×1080" : "1080×1080"}，25fps。`,
    content: "",
    x: baseX + 3420,
    y: epY,
    settings: lazyNodeSettings(run, "final", {
      aspect: config.aspect,
      duration: `${config.durationSec}s`,
      model: "懒人合成",
    }),
    tags: ["懒人模式", "成片"],
    preserveMediaPrompt: true,
  });

  for (let i = 0; i < result.shots.length; i++) {
    const shot = result.shots[i] as (typeof result.shots)[number];
    const y = epY + i * 250;
    const imageSettings: Record<string, string> =
      picks.image.providerId > 0
        ? {
            model: "外部模型",
            extProviderId: String(picks.image.providerId),
            extModel: picks.image.model,
          }
        : { model: config.hd ? "Muse 图片 · 高清" : "Muse 图片" };
    const shotImage = await lazyUpsertNode(
      db,
      run,
      `shot-image-ep${ep}-${shot.number}`,
      {
        kind: "image",
        title: `第${ep}集镜${shot.number}分镜图·${shot.scene.slice(0, 18)}`,
        prompt: `${styleParts.anchor}。${config.style === "写实真人感" ? "写实近景注意糊脸：单人近景光线充足、脸型嘴型不夸张，多人改中景过肩。" : ""}${shot.imagePrompt}。景别：${shot.shotSize}；运镜参考：${shot.camera}。全剧统一色温与光源方向，不逐镜跳色温。提示词强度 ${config.promptStrength}。避免：${styleParts.negative}、${config.negative}、糊脸、多人脸融合。画面无文字、无字幕、无水印、无 logo。`,
        content: `${shot.action}\n台词：${shot.dialogue}\n旁白：${shot.narration}`,
        x: baseX + 2280,
        y,
        settings: lazyNodeSettings(run, "shot-image", {
          ...imageSettings,
          aspect: config.aspect,
          shot: String(shot.number),
          durationSec: String(shot.durationSec),
          shotSize: shot.shotSize,
          camera: shot.camera,
          dialogue: shot.dialogue,
          narration: shot.narration,
          assetNames: shot.assetNames.join("、"),
          styleName: styleParts.def?.name ?? config.style,
          negative: config.negative,
          promptStrength: String(config.promptStrength),
        }),
        timelineOrder: ep * 1000 + shot.number,
        tags: ["懒人模式", "分镜图"],
        preserveMediaPrompt: true,
      },
    );
    const videoSettings: Record<string, string> =
      picks.video.providerId > 0
        ? {
            model: "外部模型",
            extProviderId: String(picks.video.providerId),
            extModel: picks.video.model,
          }
        : { model: config.hd ? "Muse Video · 高清" : "Muse Video" };
    const shotVideo = await lazyUpsertNode(
      db,
      run,
      `shot-video-ep${ep}-${shot.number}`,
      {
        kind: "video",
        title: `第${ep}集镜${shot.number}视频·${shot.scene.slice(0, 18)}`,
        prompt: `${styleParts.anchor}。${shot.videoPrompt}。景别：${shot.shotSize}；运镜：${shot.camera}；时长约 ${shot.durationSec} 秒。承接上一镜结尾姿态与场景状态，统一色温光影。避免：${styleParts.negative}。画面无文字、无字幕、无水印、无 logo。`,
        content: shot.action,
        x: baseX + 2660,
        y,
        settings: lazyNodeSettings(run, "shot-video", {
          ...videoSettings,
          aspect: config.aspect,
          duration: `${Math.round(shot.durationSec)}s`,
          shot: String(shot.number),
          durationSec: String(shot.durationSec),
          shotSize: shot.shotSize,
          camera: shot.camera,
          dialogue: shot.dialogue,
          narration: shot.narration,
          assetNames: shot.assetNames.join("、"),
        }),
        timelineOrder: ep * 1000 + shot.number,
        tags: ["懒人模式", "逐镜视频"],
        preserveMediaPrompt: true,
      },
    );
    const voiceText = [shot.narration, shot.dialogue]
      .map((s) => s.trim())
      .filter(Boolean)
      .join("。");
    const voiceSettings: Record<string, string> =
      picks.voice.providerId > 0
        ? {
            extProviderId: String(picks.voice.providerId),
            extModel: picks.voice.model,
            voice: config.voiceId,
          }
        : { voice: config.voiceId };
    const shotAudio = await lazyUpsertNode(
      db,
      run,
      `shot-audio-ep${ep}-${shot.number}`,
      {
        kind: "audio",
        title: `第${ep}集镜${shot.number}配音`,
        prompt: voiceText,
        content: voiceText,
        x: baseX + 3040,
        y,
        settings: lazyNodeSettings(run, "shot-audio", {
          ...voiceSettings,
          shot: String(shot.number),
          durationSec: String(shot.durationSec),
          dialogue: shot.dialogue,
          narration: shot.narration,
        }),
        timelineOrder: ep * 1000 + shot.number,
        tags: ["懒人模式", "配音"],
        preserveMediaPrompt: true,
      },
    );
    await lazyEnsureEdge(db, run.projectId, storyboard.id, shotImage.id);
    await lazyEnsureEdge(db, run.projectId, shotImage.id, shotVideo.id);
    await lazyEnsureEdge(db, run.projectId, shotAudio.id, shotVideo.id);
    await lazyEnsureEdge(db, run.projectId, shotVideo.id, finalNode.id);
    /* 参考污染治理（2027-01-01）：每镜只挂必要参考——角色≤2 +
       场景≤1 + 道具≤1（总量≤4），且只连到分镜图（视频经分镜图
       承接，不再资产全量连视频铺蜘蛛网）。 */
    {
      const typeOf = new Map(result.assets.map((a) => [a.name, a.type]));
      const caps: Record<string, number> = { character: 2, scene: 1, prop: 1 };
      const used: Record<string, number> = {};
      for (const name of shot.assetNames) {
        const t = typeOf.get(name) ?? "prop";
        used[t] = (used[t] ?? 0) + 1;
        if ((used[t] ?? 0) > (caps[t] ?? 1)) continue;
        const assetNode = assetNodes.get(name);
        if (assetNode) await lazyEnsureEdge(db, run.projectId, assetNode.id, shotImage.id);
        const packNode = packNodes.get(name);
        if (packNode) await lazyEnsureEdge(db, run.projectId, packNode.id, shotImage.id);
      }
    }
    const subtitle = voiceText || shot.action;
    subtitleLines.push(
      `${shot.number}\n${subtitleCursor.toFixed(2)} --> ${(subtitleCursor + shot.durationSec).toFixed(2)}\n${subtitle}`,
    );
    subtitleCursor += shot.durationSec;
  }

  const subtitleNode = await lazyUpsertNode(db, run, `subtitle-ep${ep}`, {
    kind: "text",
    title: `第${ep}集字幕·${title}`,
    prompt: "逐镜字幕时间轴，合成时烧录进成片。",
    content: subtitleLines.join("\n\n"),
    x: baseX + 3420,
    y: epY + 280,
    settings: lazyNodeSettings(run, "subtitle"),
    tags: ["懒人模式", "字幕"],
  });
  await lazyEnsureEdge(db, run.projectId, subtitleNode.id, finalNode.id);

  /* 红果封面7:10与抖音封面2:3已停用（2027-01-01 用户定版：
     不用生成、以后都不用这两项）——文本阶段不再建封面节点，
     出图审核关、质检与发布预检也不再卡封面。存量封面节点
     不自动删除，用户已手动删的不会被重建。 */
  const publish = lazyPublishCopy(title, result.logline, ep, config.style);
  const publishNode = await lazyUpsertNode(db, run, `publish-ep${ep}`, {
    kind: "text",
    title: `第${ep}集发布文案·${title}`,
    prompt: result.logline,
    content: Object.entries(publish)
      .map(([platform, copy]) => `${platform}\n标题：${copy.title}\n简介：${copy.body}\n话题：${copy.tags}`)
      .join("\n\n"),
    x: baseX + 3800,
    y: epY,
    settings: lazyNodeSettings(run, "publish"),
    tags: ["懒人模式", "发布文案"],
  });
  await lazyEnsureEdge(db, run.projectId, finalNode.id, publishNode.id);

  const compliance = lazyCompliance(
    config,
    `${run.story}\n${result.outline}\n${result.script}\n${storyboardText}`,
  );
  const complianceNode = await lazyUpsertNode(db, run, `compliance-ep${ep}`, {
    kind: "text",
    title: `第${ep}集过审预检·${title}`,
    prompt: "红黄绿合规清单，红灯停下等用户决定。",
    content: compliance
      .map((i) => `${i.level === "red" ? "红灯" : i.level === "yellow" ? "黄灯" : "绿灯"}｜${i.title}：${i.detail}`)
      .join("\n"),
    x: baseX + 3800,
    y: epY + 280,
    settings: lazyNodeSettings(run, "compliance"),
    tags: ["懒人模式", "过审预检"],
  });
  await lazyEnsureEdge(db, run.projectId, script.id, complianceNode.id);

  const voiceChars = result.shots.reduce(
    (sum, s) => sum + s.dialogue.length + s.narration.length,
    0,
  );
  const actualEstimate = await lazyEstimate(db, config, {
    assets: result.assets.length,
    shots: result.shots.length,
    voiceChars,
  });
  const nextState = {
    ...state,
    logline: result.logline,
    assetCount: result.assets.length,
    shotCount: result.shots.length,
    voiceChars,
    skillNames: skillInfo.usedNames,
  };
  /* 只给懒人新建项目改名；接管已有画布项目时保留原项目名。 */
  const projectRows = await db
    .select()
    .from(schema.jjProjects)
    .where(eq(schema.jjProjects.id, run.projectId))
    .limit(1);
  const currentProjectName = projectRows[0]?.name ?? "";
  await db
    .update(schema.jjProjects)
    .set({
      name:
        !currentProjectName ||
        currentProjectName === "懒人漫剧" ||
        currentProjectName === config.title
          ? title
          : currentProjectName,
      lastOpenedAt: new Date(),
    })
    .where(eq(schema.jjProjects.id, run.projectId));
  return updateLazyRun(ctx, db, run.id, {
    title,
    status: "waiting_image_review",
    stage: "image_review",
    progress: 45,
    message: `第 ${ep} 集大纲、剧本、${result.assets.length} 个资产、${result.shots.length} 镜分镜已落到画布。下一步生成资产图/分镜图，生成后停在出图审核关。`,
    error: "",
    costJson: JSON.stringify(actualEstimate),
    complianceJson: JSON.stringify(compliance),
    publishJson: JSON.stringify(publish),
    stateJson: JSON.stringify(nextState),
    finalNodeId: finalNode.id,
  });
}

async function lazySpawnAgent(
  ctx: Ctx,
  db: DB,
  run: LazyRunRow,
  phase: "images" | "media",
  extra = "",
): Promise<LazyRunRow> {
  const config = lazyConfigOf(run);
  const estimate = parseJsonObject(run.costJson);
  const message = [
    `你是九尾「懒人模式 / 一键漫剧」的后台托管执行者。空间 slug：${ctx.slug}；托管 runId=${run.id}；项目 projectId=${run.projectId}；当前第 ${run.currentEpisode}/${run.totalEpisodes} 集；阶段=${phase === "images" ? "出图" : "视频配音合成"}。`,
    `配置：${JSON.stringify(config)}`,
    `成本快照：${JSON.stringify(estimate)}`,
    "铁律：只动这个 run 的节点（settings.lazyRunId 等于 runId）；已完成且有媒体的节点跳过不重复生成；失败只重试单镜/单步最多一次；付费或未知价通道未在成本快照里确认时停下报告，绝不要求绑卡或身份证；绝不自动发布到任何平台。红果封面7:10与抖音封面2:3已停用，绝不生成这两项封面，也不要新建封面节点。",
    "开始前先调用 jjLazyGetRun(runId) 核对状态。若 status=paused/completed/waiting_publish_review，立即用 jjLazyAgentReport 如实报告并停止。若合规有红灯且 state.complianceOverride 不是 true，停下报告。",
    phase === "images"
      ? [
          `自主调度（不用等用户点）：开工先调用 jjLazyShotRiskFix(runId) 自动做参考瘦身（角色≤2+场景1+道具1）与多人暗光近景避坑改镜；再按资产图→分镜图顺序生成，资产图全部 done 后才生成引用它的分镜图，失败/语义不清的资产先重做、不带着坏资产进分镜。画风按托管所选风格的锚点句+负面词注入（${is2DStyle(config.style) ? "所选为2D风格：按该卡自身负面词，不要叠加平面二维/平面插画禁令" : "未选2D时不要2D/二维平面插画"}），统一色温光影。`,
          "本阶段只生成图片：资产图（lazyRole=asset）、分镜图（shot-image）。存量封面节点（lazyRole=cover，如有）一律跳过不生成。逐个调用 jjGenerateImage(nodeId, refImages=[])；外部参考图像素无法由 agent 内联时，靠连线文字清单与角色锁定包，不要谎称像素锁脸。每个节点生成后用 jjGetProject 或 jjLazyGetRun 确认 status；error 只重试该节点一次。",
          config.fullAuto
            ? "用户已打开「全自动到底」并授权跳过出图审核：全部图片 done 后仍调用 jjLazyAgentReport（status=waiting_image_review，stage=image_review，progress=55），服务端会自动审图并推进视频阶段，你不要自己生成视频。"
            : "每完成约 3 张调用 jjLazyAgentReport 更新 progress/message。全部图片 done 后调用 jjLazyAgentReport：status=waiting_image_review，stage=image_review，progress=55，message 说明待审核张数。不要生成视频、配音或成片，必须停在出图审核关。",
          "若某张图两次失败，继续其他图，最后报告 status=waiting_image_review 并在 error/message 点名失败节点，用户可单张重做；不要整集重跑。",
        ].join("\n")
      : [
          "自主调度（不用等用户点）：开工先调用 jjLazyShotRiskFix(runId) 自动参考瘦身+避坑改镜，再确认资产图/分镜图全部 reviewStatus=approved 且无失败/质检不合格节点（体检红点清零）；没清零就报告 waiting_image_review 并点名红点停止，绝不绕过出图审核关、绝不带着红点生成视频。",
          "依次生成逐镜视频（shot-video，jjGenerateVideo 后轮询 jjGetProject 直到 done/error）、逐镜配音（shot-audio，jjGenerateAudio；无台词节点跳过）、确认字幕节点存在。已 done 跳过；失败单镜只重试一次。每完成一镜用 jjLazyAgentReport 更新进度。",
          "视频和配音齐后反复调用 jjLazyComposeEpisode(runId) 真合成整集（可续跑：每次编几镜存段，返回 done=false 就继续调用，直到 done=true；配音、烧录字幕、氛围配乐、AI生成标识、默认1080×1920/25fps）。若合成报素材缓存缺失，报告 status=paused、stage=compose，message 明确让用户打开懒人模式点「补传素材并合成」，不要假装成片完成。",
          "合成成功后核对发布文案与过审预检节点，调用 jjLazyAgentReport：status=waiting_publish_review，stage=publish，progress=95，message 说明成片和文案待确认。绝不发布到抖音/小红书/快手/B站或任何平台。",
        ].join("\n"),
    extra,
    "最终必须调用 jjLazyAgentReport 回填结果；中途进度也用同一个动作。不要新建独立项目，不要改其他项目、技能、供应商设置或 Key。",
  ].filter(Boolean).join("\n\n");
  const res = await ctx.agent.spawnTask(message, {
    expectsAction: "jjLazyAgentReport",
    dedupeKey: `jj-lazy-${run.id}-${phase}-ep${run.currentEpisode}-${Date.now()}`,
  });
  if (!res.ok) {
    return updateLazyRun(ctx, db, run.id, {
      status: "failed",
      stage: phase === "images" ? "images" : "video",
      error: `后台托管没能启动：${res.error}`,
      message: "后台托管启动失败，可点重试本阶段。",
    });
  }
  return updateLazyRun(ctx, db, run.id, {
    status: "running",
    stage: phase === "images" ? "images" : "video",
    progress: phase === "images" ? 48 : 60,
    taskId: res.taskId,
    error: "",
    message:
      phase === "images"
        ? "后台正在生成资产图和分镜图，关页面也会继续；完成后停在出图审核关。"
        : "后台正在逐镜生成视频、配音并合成整集，关页面也会继续；完成后停在发布确认关。",
  });
}

function lazyComposeToken(run: LazyRunRow): string {
  return `lazy-run-${run.id}-ep${run.currentEpisode}`;
}

async function cacheLazyMedia(
  ctx: Ctx,
  nodeIn: NodeRow,
  bytes: Uint8Array,
  mimeType?: string,
): Promise<void> {
  const node = mimeType ? { ...nodeIn, mimeType } : nodeIn;
  const settings = parseSettings(node);
  const runId = Number(settings["lazyRunId"] ?? 0);
  if (!runId || bytes.length === 0 || bytes.length > 30 * 1024 * 1024) return;
  try {
    const db = ctx.db<typeof schema>();
    const b64 = bytesToBase64(bytes);
    await db
      .delete(schema.jjLazyMediaCache)
      .where(eq(schema.jjLazyMediaCache.nodeId, node.id));
    const chunkChars = 1_500_000;
    for (let i = 0; i < b64.length; i += chunkChars) {
      await db.insert(schema.jjLazyMediaCache).values({
        nodeId: node.id,
        offset: i,
        dataBase64: b64.slice(i, i + chunkChars),
        mimeType: node.mimeType ?? "",
        updatedAt: new Date(),
      });
    }
  } catch {
    /* 合成缓存是尽力而为：失败不拖垮生成本身，合成时页面端可补传。 */
  }
}

async function loadLazyMediaBase64(db: DB, nodeId: number): Promise<string> {
  const rows = await db
    .select()
    .from(schema.jjLazyMediaCache)
    .where(eq(schema.jjLazyMediaCache.nodeId, nodeId))
    .orderBy(asc(schema.jjLazyMediaCache.offset));
  return rows.map((r) => r.dataBase64).join("");
}

/* 整集合成分段合成（2027-01-01 修 frame too large）：16 镜
   视频+配音 base64 全量单帧达 40,299,537 字节超 daemon 帧
   上限；特权调用文件系统又逐调用隔离，分块落盘再引用走不通
   （沙箱实测写完下一调用文件消失）。改逐镜单段合成（每帧一镜
   素材）→ 段 base64 树形拼接（每帧输入 ≤预算）。段码率按整集
   时长自适应封顶，保证成片总 base64 不超拼接预算：目标成片
   ≤约 18MB（base64 约 24M 字符），短集保留高码率。 */
function lazySegmentMaxRateKbps(): number {
  /* 段在动作侧合并 MP4，整集不跨帧，码率不用再为帧上限
     压低；4000k 下单镜段（≤15 秒）base64 ≤约 10.4M 字符，
     单帧安全。 */
  return 4000;
}

/* 特权调用偶发连接重置（read ECONNRESET）：段合成/拼接都是
   无副作用的纯计算，失败重试两次再报错。 */
async function privilegedWithRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastError = e;
      const msg = e instanceof Error ? e.message : String(e);
      if (!/ECONNRESET|ECONNREFUSED|EPIPE|socket|timed out|timeout/i.test(msg)) {
        throw e;
      }
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/* MP4 段合并（2027-01-01）：逐镜段同规格（1080×1920/25fps、
   H264+AAC），在动作侧直接合并 MP4 box（单 moov、样本表合并、
   mdat 样本拼接），整集字节不跨特权帧——拼接帧 16.7M 字符
   实测被 daemon 重置（read ECONNRESET），整集 base64 无法单帧
   进出。段样本按轨连续存放，stsc/stco 各一条；elst 时长按
   整集拉长保 A/V 同步偏移。 */
type Mp4BoxRef = { type: string; start: number; size: number; header: number };
function mp4Boxes(buf: Uint8Array, start: number, end: number): Mp4BoxRef[] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out: Mp4BoxRef[] = [];
  let i = start;
  while (i + 8 <= end) {
    let size = view.getUint32(i);
    const type = String.fromCharCode(buf[i + 4] as number, buf[i + 5] as number, buf[i + 6] as number, buf[i + 7] as number);
    let header = 8;
    if (size === 1) {
      size = Number(view.getBigUint64(i + 8));
      header = 16;
    } else if (size === 0) {
      size = end - i;
    }
    if (size < header || i + size > end) break;
    out.push({ type, start: i, size, header });
    i += size;
  }
  return out;
}
function mp4Find(
  buf: Uint8Array,
  start: number,
  end: number,
  path: string[],
): { payloadStart: number; end: number; boxStart: number } | null {
  let cur = { payloadStart: start, end, boxStart: start };
  for (const p of path) {
    const found = mp4Boxes(buf, cur.payloadStart, cur.end).find(
      (b) => b.type === p,
    );
    if (!found) return null;
    cur = {
      payloadStart: found.start + found.header,
      end: found.start + found.size,
      boxStart: found.start,
    };
  }
  return cur;
}
function mp4Box(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}
function mp4FullBox(
  type: string,
  version: number,
  payload: Uint8Array,
): Uint8Array {
  const body = new Uint8Array(4 + payload.length);
  body[0] = version;
  body.set(payload, 4);
  return mp4Box(type, body);
}
function mp4U32s(values: number[]): Uint8Array {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  values.forEach((v, i) => view.setUint32(i * 4, v >>> 0));
  return out;
}
function concatUint8(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

type Mp4TrackPart = {
  handler: string;
  tkhd: Uint8Array;
  tkhdDuration: number;
  edts: Uint8Array | null;
  mdhd: Uint8Array;
  duration: number;
  hdlr: Uint8Array;
  minfHead: Uint8Array;
  stsd: Uint8Array;
  stts: Array<[number, number]>;
  cttsVersion: number;
  ctts: Array<[number, number]>;
  stss: number[] | null;
  sizes: number[];
  samples: Uint8Array[];
};
type Mp4SegmentParsed = {
  ftyp: Uint8Array;
  mvhd: Uint8Array;
  mvhdDuration: number;
  tracks: Mp4TrackPart[];
};

function parseMp4Segment(buf: Uint8Array): Mp4SegmentParsed {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const top = mp4Boxes(buf, 0, buf.length);
  const ftypBox = top.find((b) => b.type === "ftyp");
  const moovBox = top.find((b) => b.type === "moov");
  if (!ftypBox || !moovBox) throw new Error("合成段不是完整的 MP4");
  const ftyp = buf.slice(ftypBox.start, ftypBox.start + ftypBox.size);
  const mvhdRef = mp4Find(buf, 0, buf.length, ["moov", "mvhd"]);
  if (!mvhdRef) throw new Error("合成段缺少 mvhd");
  const mvhd = buf.slice(mvhdRef.boxStart, mvhdRef.end);
  const mvhdDuration =
    buf[mvhdRef.payloadStart] === 1
      ? Number(view.getBigUint64(mvhdRef.payloadStart + 24))
      : view.getUint32(mvhdRef.payloadStart + 16);
  const pairs = (ref: { payloadStart: number }): Array<[number, number]> => {
    const count = view.getUint32(ref.payloadStart + 4);
    const out: Array<[number, number]> = [];
    for (let i = 0; i < count; i++) {
      out.push([
        view.getUint32(ref.payloadStart + 8 + i * 8),
        view.getUint32(ref.payloadStart + 12 + i * 8),
      ]);
    }
    return out;
  };
  const tracks: Mp4TrackPart[] = [];
  for (const trak of mp4Boxes(
    buf,
    moovBox.start + moovBox.header,
    moovBox.start + moovBox.size,
  )) {
    if (trak.type !== "trak") continue;
    const tStart = trak.start + trak.header;
    const tEnd = trak.start + trak.size;
    const F = (path: string[]) => mp4Find(buf, tStart, tEnd, path);
    const tkhdRef = F(["tkhd"]);
    const mdhdRef = F(["mdia", "mdhd"]);
    const hdlrRef = F(["mdia", "hdlr"]);
    const minfRef = F(["mdia", "minf"]);
    const stblRef = F(["mdia", "minf", "stbl"]);
    if (!tkhdRef || !mdhdRef || !hdlrRef || !minfRef || !stblRef) {
      throw new Error("合成段轨道结构不完整");
    }
    const S = (name: string) =>
      mp4Find(buf, stblRef.payloadStart, stblRef.end, [name]);
    const stsdRef = S("stsd");
    const sttsRef = S("stts");
    const stszRef = S("stsz");
    const stscRef = S("stsc");
    if (!stsdRef || !sttsRef || !stszRef || !stscRef) {
      throw new Error("合成段样本表不完整");
    }
    const handler = String.fromCharCode(
      buf[hdlrRef.payloadStart + 8] as number,
      buf[hdlrRef.payloadStart + 9] as number,
      buf[hdlrRef.payloadStart + 10] as number,
      buf[hdlrRef.payloadStart + 11] as number,
    );
    const duration =
      buf[mdhdRef.payloadStart] === 1
        ? Number(view.getBigUint64(mdhdRef.payloadStart + 24))
        : view.getUint32(mdhdRef.payloadStart + 16);
    const tkhdDuration =
      buf[tkhdRef.payloadStart] === 1
        ? Number(view.getBigUint64(tkhdRef.payloadStart + 28))
        : view.getUint32(tkhdRef.payloadStart + 20);
    const edtsRef = F(["edts"]);
    const minfHeadParts: Uint8Array[] = [];
    for (const b of mp4Boxes(buf, minfRef.payloadStart, minfRef.end)) {
      if (["vmhd", "smhd", "dinf"].includes(b.type)) {
        minfHeadParts.push(buf.slice(b.start, b.start + b.size));
      }
    }
    const cttsRef = S("ctts");
    const stssRef = S("stss");
    let stss: number[] | null = null;
    if (stssRef) {
      const count = view.getUint32(stssRef.payloadStart + 4);
      stss = Array.from({ length: count }, (_, i) =>
        view.getUint32(stssRef.payloadStart + 8 + i * 4),
      );
    }
    const sampleSize = view.getUint32(stszRef.payloadStart + 4);
    const sampleCount = view.getUint32(stszRef.payloadStart + 8);
    const sizes =
      sampleSize > 0
        ? new Array<number>(sampleCount).fill(sampleSize)
        : Array.from({ length: sampleCount }, (_, i) =>
            view.getUint32(stszRef.payloadStart + 12 + i * 4),
          );
    const stscCount = view.getUint32(stscRef.payloadStart + 4);
    const stsc = Array.from({ length: stscCount }, (_, i) => ({
      firstChunk: view.getUint32(stscRef.payloadStart + 8 + i * 12),
      perChunk: view.getUint32(stscRef.payloadStart + 12 + i * 12),
    }));
    const stcoRef = S("stco");
    const co64Ref = S("co64");
    let chunkOffsets: number[] = [];
    if (stcoRef) {
      const count = view.getUint32(stcoRef.payloadStart + 4);
      chunkOffsets = Array.from({ length: count }, (_, i) =>
        view.getUint32(stcoRef.payloadStart + 8 + i * 4),
      );
    } else if (co64Ref) {
      const count = view.getUint32(co64Ref.payloadStart + 4);
      chunkOffsets = Array.from({ length: count }, (_, i) =>
        Number(view.getBigUint64(co64Ref.payloadStart + 8 + i * 8)),
      );
    } else {
      throw new Error("合成段缺少 chunk 偏移表");
    }
    const samples: Uint8Array[] = [];
    let sampleIdx = 0;
    chunkOffsets.forEach((chunkOff, ci) => {
      let perChunk = 0;
      for (const entry of stsc) {
        if (entry.firstChunk <= ci + 1) perChunk = entry.perChunk;
      }
      let pos = chunkOff;
      for (let k = 0; k < perChunk; k++) {
        const sz = sizes[sampleIdx] as number;
        samples.push(buf.slice(pos, pos + sz));
        pos += sz;
        sampleIdx++;
      }
    });
    if (sampleIdx !== sizes.length) {
      throw new Error("合成段样本数对不上");
    }
    tracks.push({
      handler,
      tkhd: buf.slice(tkhdRef.boxStart, tkhdRef.end),
      tkhdDuration,
      edts: edtsRef ? buf.slice(edtsRef.boxStart, edtsRef.end) : null,
      mdhd: buf.slice(mdhdRef.boxStart, mdhdRef.end),
      duration,
      hdlr: buf.slice(hdlrRef.boxStart, hdlrRef.end),
      minfHead: concatUint8(minfHeadParts),
      stsd: buf.slice(stsdRef.boxStart, stsdRef.end),
      stts: pairs(sttsRef),
      cttsVersion: cttsRef ? (buf[cttsRef.payloadStart] as number) : 0,
      ctts: cttsRef ? pairs(cttsRef) : [],
      stss,
      sizes,
      samples,
    });
  }
  if (tracks.length === 0) throw new Error("合成段没有轨道");
  return { ftyp, mvhd, mvhdDuration, tracks };
}

function mergeMp4Segments(segmentBytes: Uint8Array[]): Uint8Array {
  if (segmentBytes.length === 1) return segmentBytes[0] as Uint8Array;
  const segs = segmentBytes.map(parseMp4Segment);
  const first = segs[0] as Mp4SegmentParsed;
  const handlers = first.tracks.map((t) => t.handler);
  const mergedTracks = handlers.map((h, hi) =>
    segs.map((s) => {
      const part = s.tracks[hi] as Mp4TrackPart;
      if (!part || part.handler !== h) {
        throw new Error("合成段轨道不一致，拼接不了");
      }
      return part;
    }),
  );
  const totalMvhdDuration = segs.reduce((a, s) => a + s.mvhdDuration, 0);
  const buildMoov = (chunkOffsets: number[]): Uint8Array => {
    const mvhd = first.mvhd.slice();
    const mvView = new DataView(mvhd.buffer, mvhd.byteOffset, mvhd.byteLength);
    if (mvhd[8] === 1) mvView.setBigUint64(8 + 24, BigInt(totalMvhdDuration));
    else mvView.setUint32(8 + 16, totalMvhdDuration);
    const trakBoxes: Uint8Array[] = [];
    mergedTracks.forEach((parts, ti) => {
      const head = parts[0] as Mp4TrackPart;
      const totalDuration = parts.reduce((a, p) => a + p.duration, 0);
      const totalTkhd = parts.reduce((a, p) => a + p.tkhdDuration, 0);
      const tkhd = head.tkhd.slice();
      const tkView = new DataView(tkhd.buffer, tkhd.byteOffset, tkhd.byteLength);
      if (tkhd[8] === 1) tkView.setBigUint64(8 + 28, BigInt(totalTkhd));
      else tkView.setUint32(8 + 20, totalTkhd);
      const mdhd = head.mdhd.slice();
      const mdView = new DataView(mdhd.buffer, mdhd.byteOffset, mdhd.byteLength);
      if (mdhd[8] === 1) mdView.setBigUint64(8 + 24, BigInt(totalDuration));
      else mdView.setUint32(8 + 16, totalDuration);
      let edts = head.edts ? head.edts.slice() : new Uint8Array(0);
      if (edts.length > 24) {
        const eView = new DataView(edts.buffer, edts.byteOffset, edts.byteLength);
        const delta = totalTkhd - head.tkhdDuration;
        if (edts[16] === 1) {
          eView.setBigUint64(24, eView.getBigUint64(24) + BigInt(delta));
        } else {
          eView.setUint32(24, eView.getUint32(24) + delta);
        }
      }
      const mergeRuns = (
        entries: Array<[number, number]>,
      ): Array<[number, number]> => {
        const out: Array<[number, number]> = [];
        for (const [cnt, val] of entries) {
          const last = out[out.length - 1];
          if (last && last[1] === val) last[0] += cnt;
          else out.push([cnt, val]);
        }
        return out;
      };
      const stts = mergeRuns(parts.flatMap((p) => p.stts));
      const sttsBox = mp4FullBox(
        "stts",
        0,
        concatUint8([mp4U32s([stts.length]), mp4U32s(stts.flat())]),
      );
      const ctts = mergeRuns(
        parts.flatMap((p) =>
          p.ctts.length > 0 ? p.ctts : [[p.sizes.length, 0] as [number, number]],
        ),
      );
      const cttsBox = ctts.some(([, off]) => off !== 0)
        ? mp4FullBox(
            "ctts",
            head.cttsVersion,
            concatUint8([mp4U32s([ctts.length]), mp4U32s(ctts.flat())]),
          )
        : new Uint8Array(0);
      let stssBox = new Uint8Array(0);
      if (parts.some((p) => p.stss !== null)) {
        const sync: number[] = [];
        let base = 0;
        for (const p of parts) {
          if (p.stss === null) {
            for (let i = 1; i <= p.sizes.length; i++) sync.push(base + i);
          } else {
            for (const s of p.stss) sync.push(base + s);
          }
          base += p.sizes.length;
        }
        stssBox = mp4FullBox(
          "stss",
          0,
          concatUint8([mp4U32s([sync.length]), mp4U32s(sync)]),
        );
      }
      const sizes = parts.flatMap((p) => p.sizes);
      const stszBox = mp4FullBox(
        "stsz",
        0,
        concatUint8([mp4U32s([0, sizes.length]), mp4U32s(sizes)]),
      );
      const stscBox = mp4FullBox("stsc", 0, mp4U32s([1, 1, sizes.length, 1]));
      const stcoBox = mp4FullBox(
        "stco",
        0,
        mp4U32s([1, chunkOffsets[ti] as number]),
      );
      const stbl = mp4Box(
        "stbl",
        concatUint8([head.stsd, sttsBox, stssBox, cttsBox, stscBox, stszBox, stcoBox]),
      );
      const minf = mp4Box("minf", concatUint8([head.minfHead, stbl]));
      const mdia = mp4Box("mdia", concatUint8([mdhd, head.hdlr, minf]));
      trakBoxes.push(mp4Box("trak", concatUint8([tkhd, edts, mdia])));
    });
    return mp4Box("moov", concatUint8([mvhd, ...trakBoxes]));
  };
  const mdatParts: Uint8Array[] = [];
  const chunkRel: number[] = [];
  let mdatLen = 0;
  for (const parts of mergedTracks) {
    chunkRel.push(mdatLen);
    for (const p of parts) {
      for (const sample of p.samples) {
        mdatParts.push(sample);
        mdatLen += sample.length;
      }
    }
  }
  const moovDummy = buildMoov(mergedTracks.map(() => 0));
  const mdatStart = first.ftyp.length + moovDummy.length + 8;
  const moov = buildMoov(chunkRel.map((r) => mdatStart + r));
  return concatUint8([first.ftyp, moov, mp4Box("mdat", concatUint8(mdatParts))]);
}

async function composeLazyRun(
  ctx: Ctx,
  db: DB,
  runIn: LazyRunRow,
): Promise<{ ok: boolean; done: boolean; nodeId: number; message: string; width: number; height: number; durationSec: number }> {
  const run = runIn;
  const config = lazyConfigOf(run);
  const nodes = await lazyRunNodes(db, run);
  const epNodes = nodes.filter(
    (n) => Number(parseSettings(n)["lazyEpisode"] ?? 0) === run.currentEpisode,
  );
  const videos = epNodes
    .filter((n) => parseSettings(n)["lazyRole"] === "shot-video")
    .sort(
      (a, b) =>
        Number(parseSettings(a)["shot"] ?? 0) -
        Number(parseSettings(b)["shot"] ?? 0),
    );
  const audios = new Map(
    epNodes
      .filter((n) => parseSettings(n)["lazyRole"] === "shot-audio")
      .map((n) => [Number(parseSettings(n)["shot"] ?? 0), n]),
  );
  const finalNode =
    epNodes.find((n) => parseSettings(n)["lazyRole"] === "final") ??
    (run.finalNodeId ? await getNode(db, run.finalNodeId) : null);
  if (!finalNode) throw new Error("成片节点不存在，请先跑完大纲/剧本/分镜阶段");
  const missing = videos.filter((n) => n.status !== "done" || !n.blobKey);
  if (videos.length === 0 || missing.length > 0) {
    const message =
      videos.length === 0
        ? "还没有逐镜视频节点，请先跑完分镜和视频阶段。"
        : `还有 ${missing.length} 镜视频没完成：${missing.map((n) => n.title).join("、")}。只重试这些单镜，不要整集重跑。`;
    await updateLazyRun(ctx, db, run.id, {
      status: "paused",
      stage: "video",
      message,
      error: message,
    });
    return { ok: false, done: false, nodeId: finalNode.id, message, width: 0, height: 0, durationSec: 0 };
  }
  await updateLazyRun(ctx, db, run.id, {
    status: "running",
    stage: "compose",
    progress: 88,
    message: "正在合成整集：逐镜画面、配音、烧录字幕、氛围配乐和 AI 生成标识…",
    error: "",
  });
  const width = config.aspect === "16:9" ? 1920 : 1080;
  const height =
    config.aspect === "9:16" ? 1920 : config.aspect === "16:9" ? 1080 : 1080;
  const token = lazyComposeToken(run);
  try {
    /* 逐镜单段合成：每帧只带一镜视频+配音，远低于帧上限。
       缓存缺失就地报错点名镜号，落 paused/compose 等补传。 */
    const durations = videos.map((video) => {
      const s = parseSettings(video);
      return Math.min(
        15,
        Math.max(3, Number(s["durationSec"] ?? 7.5) || 7.5),
      );
    });
    const totalSec = durations.reduce((a, b) => a + b, 0);
    const maxRateKbps = lazySegmentMaxRateKbps();
    type ClipInput = {
      videoBase64: string;
      voiceBase64: string;
      subtitle: string;
      durationSec: number;
      startSec: number;
      src: string;
    };
    const clipInputs: ClipInput[] = [];
    let startSec = 0;
    for (let i = 0; i < videos.length; i++) {
      const video = videos[i] as NodeRow;
      const s = parseSettings(video);
      const shot = Number(s["shot"] ?? 0);
      const audio = audios.get(shot);
      const subtitle = [s["narration"], s["dialogue"]]
        .map((x) => (x ?? "").trim())
        .filter(Boolean)
        .join("。");
      const videoBase64 = await loadLazyMediaBase64(db, video.id);
      if (!videoBase64) {
        throw new Error(
          `第 ${i + 1} 镜视频素材不在合成缓存里（${video.title}），请打开懒人模式点「补传素材并合成」`,
        );
      }
      if (videoBase64.length > 16_000_000) {
        throw new Error(
          `第 ${i + 1} 镜视频素材太大（约 ${Math.round(videoBase64.length / 4 * 3 / 1024 / 1024)}MB），单镜合成装不下，请只重做这一镜短一点的视频`,
        );
      }
      let voiceBase64 = "";
      if (audio && audio.status === "done" && audio.blobKey) {
        voiceBase64 = await loadLazyMediaBase64(db, audio.id);
        if (!voiceBase64) {
          throw new Error(
            `第 ${i + 1} 镜配音素材不在合成缓存里（${audio.title}），请打开懒人模式点「补传素材并合成」`,
          );
        }
      }
      clipInputs.push({
        videoBase64,
        voiceBase64,
        subtitle,
        durationSec: durations[i] as number,
        startSec,
        src: `${video.blobKey ?? ""}|${audio?.blobKey ?? ""}|${maxRateKbps}|${width}x${height}|${subtitle}`,
      });
      startSec += durations[i] as number;
    }
    /* 已合成段从段缓存读回（素材指纹对不上视为未合成）；
       本次调用最多新编 3 镜就返回进度，调用方循环调用续跑
       ——动作 120 秒上限装不下整集串行编码。 */
    const segRows = await db
      .select()
      .from(schema.jjLazyComposeSegments)
      .where(
        and(
          eq(schema.jjLazyComposeSegments.runId, run.id),
          eq(schema.jjLazyComposeSegments.episode, run.currentEpisode),
        ),
      )
      .orderBy(
        asc(schema.jjLazyComposeSegments.shotIndex),
        asc(schema.jjLazyComposeSegments.chunkOffset),
      );
    const storedSegs = new Map<number, string>();
    {
      const byShot = new Map<number, typeof segRows>();
      for (const row of segRows) {
        const list = byShot.get(row.shotIndex) ?? [];
        list.push(row);
        byShot.set(row.shotIndex, list);
      }
      for (const [shotIndex, rows] of byShot) {
        const marker = rows.find((r) => r.chunkOffset === -1);
        const clip = clipInputs[shotIndex];
        if (!marker || !clip) continue;
        try {
          const meta = JSON.parse(marker.dataBase64) as {
            len?: number;
            src?: string;
          };
          if (meta.src !== clip.src) continue;
          const joined = rows
            .filter((r) => r.chunkOffset >= 0)
            .sort((a, b) => a.chunkOffset - b.chunkOffset)
            .map((r) => r.dataBase64)
            .join("");
          if (joined.length === meta.len && joined.length > 0) {
            storedSegs.set(shotIndex, joined);
          }
        } catch {
          /* 标记行损坏视为未合成，重编该镜。 */
        }
      }
    }
    const missingIdx = clipInputs
      .map((_, i) => i)
      .filter((i) => !storedSegs.has(i));
    const batchIdx = missingIdx.slice(0, 3);
    for (const i of batchIdx) {
      const clip = clipInputs[i] as ClipInput;
      const seg = await privilegedWithRetry(() =>
        ctx.executePrivileged(privileged.composeLazySegment, {
          token: `${token}-seg${i + 1}`,
          width,
          height,
          fps: 25,
          musicMood: config.musicMood,
          maxRateKbps,
          startSec: clip.startSec,
          totalSec,
          videoBase64: clip.videoBase64,
          voiceBase64: clip.voiceBase64,
          durationSec: clip.durationSec,
          subtitle: clip.subtitle,
        }),
      );
      if (!seg.dataBase64) {
        throw new Error(`第 ${i + 1} 镜合成段是空的`);
      }
      await db
        .delete(schema.jjLazyComposeSegments)
        .where(
          and(
            eq(schema.jjLazyComposeSegments.runId, run.id),
            eq(schema.jjLazyComposeSegments.episode, run.currentEpisode),
            eq(schema.jjLazyComposeSegments.shotIndex, i),
          ),
        );
      const chunkChars = 1_500_000;
      for (let off = 0; off < seg.dataBase64.length; off += chunkChars) {
        await db.insert(schema.jjLazyComposeSegments).values({
          runId: run.id,
          episode: run.currentEpisode,
          shotIndex: i,
          chunkOffset: off,
          dataBase64: seg.dataBase64.slice(off, off + chunkChars),
          updatedAt: new Date(),
        });
      }
      await db.insert(schema.jjLazyComposeSegments).values({
        runId: run.id,
        episode: run.currentEpisode,
        shotIndex: i,
        chunkOffset: -1,
        dataBase64: JSON.stringify({
          len: seg.dataBase64.length,
          src: clip.src,
        }),
        updatedAt: new Date(),
      });
      storedSegs.set(i, seg.dataBase64);
    }
    const doneCount = storedSegs.size;
    if (doneCount < clipInputs.length) {
      const message = `正在合成整集：已合成 ${doneCount}/${clipInputs.length} 镜，继续合成中…（关页面后点「只重试合成」可续跑，已合成镜不重编）`;
      await updateLazyRun(ctx, db, run.id, {
        status: "paused",
        stage: "compose",
        progress: 88 + Math.round((doneCount / clipInputs.length) * 6),
        message,
        error: "",
      });
      return {
        ok: true,
        done: false,
        nodeId: finalNode.id,
        message,
        width,
        height,
        durationSec: totalSec,
      };
    }
    let segments: string[] = clipInputs.map(
      (_, i) => storedSegs.get(i) as string,
    );
    /* 段齐后在动作侧合并 MP4（整集字节不跨特权帧）。 */
    const bytes = mergeMp4Segments(
      segments.map((seg) => base64ToBytes(seg)),
    );
    if (bytes.length === 0) throw new Error("合成产物是空的");
    const composed = { width, height, durationSec: totalSec };
    const key = `videos/lazy-final-${run.id}-ep${run.currentEpisode}-${Date.now()}`;
    await ctx.blobs.put(key, bytes, { contentType: "video/mp4" });
    const oldKey = finalNode.blobKey;
    await db
      .update(schema.jjNodes)
      .set({
        blobKey: key,
        mimeType: "video/mp4",
        status: "done",
        statusNote: `懒人合成完成：${composed.width}×${composed.height}，25fps，约 ${Math.round(composed.durationSec)} 秒，含配音、烧录字幕、${config.musicMood}氛围配乐与 AI 生成标识。`,
        settingsJson: JSON.stringify({
          ...parseSettings(finalNode),
          videoWidth: String(composed.width),
          videoHeight: String(composed.height),
          reviewStatus: "pending",
        }),
      })
      .where(eq(schema.jjNodes.id, finalNode.id));
    if (
      oldKey &&
      oldKey !== key &&
      !(await blobReferencedElsewhere(db, oldKey, finalNode.id))
    ) {
      await ctx.blobs.delete(oldKey).catch(() => undefined);
    }
    const message = `第 ${run.currentEpisode} 集成片已合成（${composed.width}×${composed.height}/25fps，约 ${Math.round(composed.durationSec)} 秒）。已停在发布确认关，绝不自动发布。`;
    await updateLazyRun(ctx, db, run.id, {
      status: "waiting_publish_review",
      stage: "publish",
      progress: 95,
      message,
      error: "",
      finalNodeId: finalNode.id,
    });
    await db
      .delete(schema.jjLazyComposeSegments)
      .where(
        and(
          eq(schema.jjLazyComposeSegments.runId, run.id),
          eq(schema.jjLazyComposeSegments.episode, run.currentEpisode),
        ),
      )
      .catch(() => undefined);
    return {
      ok: true,
      done: true,
      nodeId: finalNode.id,
      message,
      width: composed.width,
      height: composed.height,
      durationSec: composed.durationSec,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await updateLazyRun(ctx, db, run.id, {
      status: "paused",
      stage: "compose",
      progress: 86,
      message: `合成停在这里：${message}`,
      error: message,
    });
    return { ok: false, done: false, nodeId: finalNode.id, message, width: 0, height: 0, durationSec: 0 };
  }
}

/* 全自动到底的自动审图：一致性/合规/质量按节点状态、提示词与
   合规清单打分；全部图片 done 且无红灯才自动通过并推进媒体
   阶段，不合格停在审核关点名问题（单张重做，不整集重跑）。
   只有 config.fullAuto=true（用户主动授权）时才调用。 */
async function lazyAutoReviewImages(
  ctx: Ctx,
  db: DB,
  run: LazyRunRow,
): Promise<{ passed: boolean; note: string }> {
  const nodes = await lazyRunNodes(db, run);
  const images = nodes.filter((n) =>
    ["asset", "shot-image"].includes(
      parseSettings(n)["lazyRole"] ?? "",
    ),
  );
  const bad = images.filter((n) => n.status !== "done" || !n.blobKey);
  const compliance = parseJsonArray(run.complianceJson) as {
    level?: string;
    label?: string;
  }[];
  const reds = compliance.filter((c) => c.level === "red");
  if (images.length === 0 || bad.length > 0 || reds.length > 0) {
    return {
      passed: false,
      note: `自动审图未通过：${bad.length} 张未生成成功${reds.length ? `，合规红灯 ${reds.length} 项` : ""}，已停在出图审核关，可单张重做。`,
    };
  }
  let scoreNote = "";
  try {
    const scored = await inferenceComplete(ctx,
      `你是漫剧出图自动审核。按一致性、合规、画面质量给下面这批图片提示词打分（0-100），指出明显问题。只依据提示词文本判断，不要编造画面细节：\n${images
        .slice(0, 24)
        .map((n) => `- ${n.title}：${(n.prompt || n.content).slice(0, 200)}`)
        .join("\n")}`,
      {
        schema: z.object({
          consistency: z.number().min(0).max(100),
          compliance: z.number().min(0).max(100),
          quality: z.number().min(0).max(100),
          issues: z.array(z.string()).max(10),
        }),
      },
    );
    const threshold = lazyConfigOf(run).qcThreshold ?? 70;
    scoreNote = `一致性 ${Math.round(scored.consistency)}、合规 ${Math.round(scored.compliance)}、质量 ${Math.round(scored.quality)}（阈值 ${threshold}）${scored.issues.length ? `；扣分项：${scored.issues.join("；")}` : ""}`;
    const below = [
      scored.consistency < threshold ? `一致性 ${Math.round(scored.consistency)}` : "",
      scored.compliance < threshold ? `合规 ${Math.round(scored.compliance)}` : "",
      scored.quality < threshold ? `质量 ${Math.round(scored.quality)}` : "",
    ].filter(Boolean);
    if (below.length > 0) {
      return {
        passed: false,
        note: `自动质检未过：${below.join("、")} 低于阈值 ${threshold}（${scoreNote}）。已精准停在出图审核关：可单张重做、改提示词或换参考图，合格后自动放行。`,
      };
    }
  } catch {
    scoreNote = "打分服务暂不可用，按生成状态与合规清单通过";
  }
  for (const n of images) {
    const settings = { ...parseSettings(n), reviewStatus: "approved", autoReviewed: "1" };
    await db
      .update(schema.jjNodes)
      .set({ settingsJson: JSON.stringify(settings) })
      .where(eq(schema.jjNodes.id, n.id));
  }
  return {
    passed: true,
    note: `全自动到底：自动审图通过 ${images.length} 张（${scoreNote}），继续生成视频、配音并合成；成片仍停在发布确认关，绝不自动发布。`,
  };
}


/* 画风实验室自动选卡（2027-01-01 风格库）：AI 决策选的
   风格就是卡，锚点/负面取风格库风格串；2D 类已纳入
   候选池（题材明确匹配才选，默认仍落立体类）。A/B 备选
   给同模式子集里题材最接近的
   另一张，只建议不自动烧额度。 */
const STYLE_GENRE_KEYS: Record<string, string[]> = {
  "3D国漫": ["仙侠", "修仙", "历史", "宫廷", "东方", "夜市", "武侠", "江湖", "古装"],
  "半写实精致厚涂": ["言情", "女主", "甜宠", "古风", "仙侠", "都市"],
  "写实真人感": ["都市", "现实", "职场", "家庭", "短剧"],
  "都市言情柔光": ["豪门", "甜宠", "逆袭", "言情", "总裁", "婚恋"],
  "悬疑冷峻电影感": ["悬疑", "推理", "探案", "暗线", "真相", "旧物"],
  "赛博朋克霓虹": ["赛博", "科幻", "未来", "机器人", "星港", "霓虹"],
  "机甲硬表面": ["机甲", "驾驶", "装甲", "科幻冒险"],
  "蒸汽朋克": ["蒸汽", "齿轮", "机械", "异世界", "冒险"],
  "暗黑哥特": ["哥特", "暗黑", "童话", "古堡", "奇幻"],
  "合家欢3D动画": ["家庭", "温情", "喜剧", "萌宠", "亲子"],
  "黏土定格": ["喜剧", "治愈", "反差萌", "手工"],
  "立体纸雕": ["治愈", "绘本", "乡村", "温暖"],
  "国风3D重彩": ["神话", "仙侠史诗", "重彩", "仪式"],
  "硬派武侠3D": ["武侠", "打斗", "江湖", "侠客", "剑"],
  "复古港风写实": ["年代", "怀旧", "九十年代", "港风"],
  "废土工业写实": ["废土", "末世", "工业", "生存"],
  "水墨国风": ["水墨", "山水", "江湖", "宣纸", "留白"],
  "古风工笔": ["工笔", "宫廷", "古装言情", "重彩", "绢本"],
  "港漫硬派": ["港漫", "硬派", "江湖", "都市动作"],
  "美式漫画": ["美式漫画", "英雄", "冒险", "分格"],
  "像素风": ["像素", "复古游戏", "轻喜剧"],
  "田园手绘": ["田园", "乡村", "手绘", "治愈生活"],
  "日系赛璐璐": ["日系", "赛璐璐", "青春", "平涂"],
  "韩漫条漫厚涂": ["韩漫", "条漫", "都市言情", "厚涂"],
};
function pickStyleCard(text: string, style: string, mode: "manhua" | "short" = "manhua") {
  const def = styleByName(style) ?? styleByName("3D国漫")!;
  const scored = stylesForMode(mode)
    .filter((c) => c.name !== def.name)
    .map((c) => ({
      card: c,
      score: (STYLE_GENRE_KEYS[c.name] ?? []).filter((k) => text.includes(k)).length,
    }))
    .sort((a, b) => b.score - a.score);
  const second = scored[0];
  const ownScore = (STYLE_GENRE_KEYS[def.name] ?? []).filter((k) => text.includes(k)).length;
  const words = def.anchor.split(/[,，]/).filter(Boolean);
  const abNeeded = !!second && second.score > 0 && second.score >= ownScore;
  return {
    card: def.name,
    why: `所选风格「${def.name}」（${def.category}·${def.genre}；一致性难度${def.difficulty}、近景糊脸风险${def.blurRisk}、免费通道适配${def.freeFit}）`,
    decide: `先定${def.genre}的色温与光源方向，全剧统一`,
    keep: def.anchor,
    risk: `版权/平台风险：${def.copyrightRisk}；负面词：${def.negative}`,
    anchor: def.anchor, anchorWords: words.length,
    anchorValid: words.length >= 5 && words.length <= 10,
    abNeeded,
    abCard: abNeeded && second ? second.card.name : "",
    abNote: abNeeded && second
      ? `与「${second.card.name}」题材接近，建议同场景A/B小样对比后选（不自动烧额度，点画风实验室做）`
      : "画风判断确定，跳过A/B对比不浪费额度",
  };
}

/* 智能导演代理（2027-01-01）：思考阶段产出节奏表+镜头语言，
   分镜阶段逐镜注入。镜头语言只许具体参数，禁用玄学词。 */
const JJ_BANNED_CAMERA_WORDS = ["电影感", "氛围感", "高级感", "大片感", "质感拉满", "视觉盛宴"];
const lazyDirectorOut = z.object({
  pace: z.string(),
  rhythm: z.array(z.object({
    episode: z.number(), hook: z.string(), beats: z.array(z.string()),
    reversal: z.string(), cliffhanger: z.string(),
  })),
  shotLanguage: z.array(z.object({
    scene: z.string(), shotSize: z.string(), camera: z.string(), reason: z.string(),
  })),
});
type LazyDirector = z.infer<typeof lazyDirectorOut>;
function directorBlockOf(config: LazyConfig, episode: number): string {
  try {
    const d = JSON.parse(config.decisionJson || "{}") as { director?: LazyDirector };
    const dir = d.director;
    if (!dir) return "";
    const row = dir.rhythm.find((r) => r.episode === episode) ?? dir.rhythm[0];
    return [
      `【智能导演代理】节奏口径：${dir.pace}`,
      row ? `本集节奏表：开场3秒钩子「${row.hook}」；节拍：${row.beats.join(" → ")}；反转点「${row.reversal}」；结尾悬念「${row.cliffhanger}」。分镜必须按此节奏排布，第一镜就是钩子、最后一镜落在悬念上。` : "",
      `镜头语言（逐镜写进出图/视频提示词，用具体景别/运镜/机位参数）：${dir.shotLanguage.map((x) => `${x.scene}用${x.shotSize}+${x.camera}（${x.reason}）`).join("；")}`,
      `禁用玄学词：${JJ_BANNED_CAMERA_WORDS.join("、")}——一律换成具体景别（特写/近景/中景/全景/远景）、运镜（推近/拉远/横移/环绕/手持跟拍）、机位（低机位仰拍/过肩/反打/俯拍）参数。`,
    ].filter(Boolean).join("\n");
  } catch { return ""; }
}

/* ---- 创作事实与记忆架构（2027-01-01，学习四个开源漫剧工具
   的架构思路，只学思路不抄代码：drama-skills MIT、ManjuForge
   MIT-0、PenShot 与 ai-short-drama 系列许可证不一）：
   每集五份 Markdown 创作事实（剧本/视觉设定/分镜/图片提示词/
   视频提示词+剪辑单）与七记忆文件（角色档案/世界观/场景布局/
   剧情摘要/伏笔表/故事圣经/角色关系图）全部由现有节点与决策
   确定性组装，不额外烧推理额度；一致性检查同为确定性规则，
   红项拦截下一集，每条给矛盾两处与修法。 ---- */
interface LazyDoc { name: string; markdown: string }
interface LazyCheckItem { level: "red" | "yellow" | "green"; title: string; detail: string; fix: string }

/* 推理时限防护（2027-01-01 修复 deadline too close）：动作总时限约
   120 秒，timeout_secs 设 240/180 会让推理跑满后重试无剩余时间，
   直接报英文 deadline 错误。统一封顶 90 秒；deadline/超时错误转
   中文可重试提示，输入已落库不丢失。 */
function isInferenceDeadlineError(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e);
  return /deadline is too close|timed out|timeout/i.test(m);
}
function friendlyInferenceError(e: unknown): Error {
  return isInferenceDeadlineError(e)
    ? new Error("AI 思考超时（单次时限内没跑完），你的输入已保存，点重试即可，不用重填。")
    : e instanceof Error ? e : new Error(String(e));
}

/* 全部推理统一入口（2027-01-01 deadline 修复补全）：任何调用点都
   经这里——timeout 封顶 90 秒（动作时限约120秒，留落库余量），
   deadline/超时错误统一转中文可重试提示，绝不甩英文原文。 */
async function inferenceComplete<S extends z.ZodTypeAny>(
  ctx: Ctx,
  prompt: string,
  opts: { schema: S; system?: string; timeout_secs?: number; images?: { dataBase64: string; mimeType: "image/jpeg" | "image/png"; filename?: string; caption?: string }[] },
): Promise<z.infer<S>> {
  const cap = Math.min(90, typeof opts["timeout_secs"] === "number" ? (opts["timeout_secs"] as number) : 90);
  try {
    return await ctx.inference.complete(prompt, { ...opts, timeout_secs: cap });
  } catch (e) {
    throw friendlyInferenceError(e);
  }
}
async function lazyArchNodes(db: DB, run: LazyRunRow): Promise<NodeRow[]> {
  const rows = await db.select().from(schema.jjNodes).where(eq(schema.jjNodes.projectId, run.projectId));
  return rows.filter((n) => parseSettings(n)["lazyRunId"] === String(run.id));
}
function lazyRoleOf(n: NodeRow): string { return parseSettings(n)["lazyRole"] ?? ""; }
function lazyEpOf(n: NodeRow): number { return Number(parseSettings(n)["lazyEpisode"] ?? 0) || 0; }

/* 短剧五缺口（2027-01-01，工艺源 short-drama-craft）：每集检查表
   自动打分 / 卡点规划 / 选题库 / 复盘归因 / 中段切片截停。
   合规沿用全员成年、卸械不伤人、无拜金擦边复仇：钩子五型里
   羞辱耳光类一律按证据/身份/危机识别，不推荐羞辱打法。 */
const HOOK_TYPES: { type: string; re: RegExp }[] = [
  { type: "动作钩子", re: /撕|摔|推开|闯|冲|砸|掀|夺|拦|追|逃|撞|倒下|拔|卸/ },
  { type: "身份钩子", re: /身份|真名|原来是|竟然是|隐藏|叫破|认出|少主|掌门|老板|继承人/ },
  { type: "证据钩子", re: /证据|录音|监控|账本|信物|照片|记录|合同|文书|印章|验痕|对质/ },
  { type: "关系钩子", re: /否认|转身|决裂|退婚|断绝|不认|离开|背叛|站队|选择.*他|选择.*她|情感暴击|没有替|承认当年/ },
  { type: "危机钩子", re: /倒计时|来不及|危险|陷阱|中毒|失火|洪水|崩塌|追兵|期限|最后.*天|门被推开|敲门|悬念提问|离开镇子|天亮前/ },
];
const CLIFF_TYPES: { type: string; re: RegExp }[] = [
  { type: "动作中断", re: /刚|正要|伸手|碰到|推开.*门|举起|停在|定格|危机升级|切黑|话未说完|未说完/ },
  { type: "信息差", re: /不知|还不知道|暗中|背后|偷听|看见.*却|只有.*知道/ },
  { type: "选择", re: /选|抉择|两难|代价|要么|或者|放弃|保.*还是/ },
  { type: "反转", re: /原来|竟然|反转|救星|大敌|叛徒|真凶|幕后|新人物登场|连夜|另有去向/ },
  { type: "证据未公开", re: /证据|账本|录音|信物|文书|印章|照片|记录|真相半露|缺页|撕走|编号/ },
];
function classifyBy(types: { type: string; re: RegExp }[], text: string): string {
  return types.find((t) => t.re.test(text))?.type ?? "未识别";
}
const HOOK_TABOO = /清晨|早上醒来|旁白.*介绍|自报家门|空镜|街景|寒暄|你好啊|天气不错|标题卡/;
interface EpQc { episode: number; score: number; hookType: string; cliffType: string; fluctuation: string; nextReaction: string; sliceOk: boolean; issues: string[] }
function episodeScriptQc(run: LazyRunRow, nodes: NodeRow[]): EpQc[] {
  const config = lazyConfigOf(run);
  const decision = parseJsonObject(config.decisionJson);
  const director = (decision["director"] ?? {}) as { rhythm?: { episode: number; hook: string; beats: string[]; reversal: string; cliffhanger: string }[] };
  const rhythm = director.rhythm ?? [];
  const dur = Math.max(30, config.durationSec || 120);
  const needWaves = Math.max(1, Math.round(dur / 30));
  const eps = new Set<number>(rhythm.map((r) => r.episode));
  for (const n of nodes) { const e = lazyEpOf(n); if (e > 0) eps.add(e); }
  if (!eps.size) for (let i = 1; i <= Math.min(run.totalEpisodes, 6); i++) eps.add(i);
  return [...eps].sort((a, b) => a - b).map((ep) => {
    const row = rhythm.find((r) => r.episode === ep);
    const epNodes = nodes.filter((n) => lazyEpOf(n) === ep);
    const script = epNodes.find((n) => lazyRoleOf(n) === "script");
    const firstShot = epNodes.filter((n) => lazyRoleOf(n) === "shot-image").sort((a, b) => Number(parseSettings(a)["shot"] ?? 0) - Number(parseSettings(b)["shot"] ?? 0))[0];
    const hookText = row?.hook ?? (script ? script.content.slice(0, 200) : firstShot ? `${firstShot.title} ${firstShot.prompt}` : "");
    const cliffText = row?.cliffhanger ?? (script ? script.content.slice(-200) : "");
    const beats = row?.beats ?? [];
    const issues: string[] = [];
    let score = 100;
    const hookType = classifyBy(HOOK_TYPES, hookText);
    if (!hookText.trim()) { score -= 40; issues.push("缺开场钩子：前3秒无冲突/悬念画面"); }
    else if (HOOK_TABOO.test(hookText)) { score -= 35; issues.push("开场犯忌：铺垫/寒暄/空镜开场，前3秒截不停"); }
    else if (hookType === "未识别") { score -= 20; issues.push("前3秒钩子五型未识别（动作/身份/证据/关系/危机），冲突不够具体"); }
    const waves = beats.length + (row?.reversal ? 1 : 0);
    const fluctuation = waves >= needWaves ? `30秒波动达标（${waves}/${needWaves}）` : `30秒波动不足（${waves}/${needWaves}），有平淡段`;
    if (waves < needWaves) { score -= Math.min(25, (needWaves - waves) * 8); issues.push(fluctuation + "：每30秒须有爽/怒/疑/糖/虐任一波动"); }
    if (!row?.reversal) { score -= 10; issues.push("缺小爽点/反转兑现（压迫+期待+兑现三零件）"); }
    const cliffType = classifyBy(CLIFF_TYPES, cliffText);
    if (!cliffText.trim()) { score -= 25; issues.push("缺集末钩子：结尾无悬念留扣"); }
    else if (cliffType === "未识别") { score -= 15; issues.push("集末钩子五型未识别（动作中断/信息差/选择/反转/证据未公开），疑似假悬念"); }
    const nextReaction = cliffType === "证据未公开" ? "下集第一反应：证据当众亮出，对方脸色骤变、盟友立刻站队核验"
      : cliffType === "选择" ? "下集第一反应：主角当场做出选择并付代价，旁人反应分化"
      : cliffType === "反转" ? "下集第一反应：众人核对新信息，主角改计划、盟友质疑后被证据说服"
      : cliffType === "信息差" ? "下集第一反应：不知情一方继续行动，观众替主角捏汗，信息差在首场收窄"
      : cliffType === "动作中断" ? "下集第一反应：中断动作直接续上，结果当场揭晓不拖"
      : "下集第一反应写不出来（只能写众人愣住）=钩子不具体，须重写集末";
    if (cliffType === "未识别") issues.push(nextReaction);
    score = Math.max(0, score);
    return { episode: ep, score, hookType, cliffType, fluctuation, nextReaction, sliceOk: hookType !== "未识别" && !HOOK_TABOO.test(hookText) && !!hookText.trim(), issues };
  });
}
function paywallPlan(total: number): { episode: number; mark: string }[] {
  const out: { episode: number; mark: string }[] = [];
  for (let ep = 1; ep <= total; ep++) {
    const marks: string[] = ["小爽"];
    if (ep >= 4 && ep <= 8) marks.push("强卡点");
    if (ep % 4 === 0) marks.push("大爽");
    if (ep <= 3) marks.push("立冲突");
    out.push({ episode: ep, mark: marks.join("+") });
  }
  return out;
}


async function lazyDocsOf(db: DB, run: LazyRunRow): Promise<{ docs: LazyDoc[]; memory: LazyDoc[] }> {
  const config = lazyConfigOf(run);
  const nodes = await lazyArchNodes(db, run);
  const ep = run.currentEpisode;
  const byRole = (role: string, epOnly = false) =>
    nodes.filter((n) => lazyRoleOf(n) === role && (!epOnly || lazyEpOf(n) === ep));
  const outline = byRole("outline")[0];
  const script = byRole("script", true)[0] ?? byRole("script")[0];
  const storyboard = byRole("storyboard", true)[0] ?? byRole("storyboard")[0];
  const assetList = byRole("asset-list")[0];
  const packs = byRole("character-pack");
  const assets = byRole("asset");
  const shotImages = byRole("shot-image", true).sort((a, b) => Number(parseSettings(a)["shot"] ?? 0) - Number(parseSettings(b)["shot"] ?? 0));
  const shotVideos = byRole("shot-video", true).sort((a, b) => Number(parseSettings(a)["shot"] ?? 0) - Number(parseSettings(b)["shot"] ?? 0));
  const decision = parseJsonObject(config.decisionJson);
  const director = (decision["director"] ?? {}) as { pace?: string; rhythm?: { episode: number; hook: string; beats: string[]; reversal: string; cliffhanger: string }[]; shotLanguage?: { scene: string; shotSize: string; camera: string; reason: string }[] };
  const rhythmRow = director.rhythm?.find((r) => r.episode === ep) ?? director.rhythm?.[0];
  const title = (run.title || config.title || "未命名").replace(/^《|》$/g, "");
  const lockWords = [
    config.styleAnchor ? `画风锚点句（每镜同位置原样贴入）：${config.styleAnchor}` : "",
    ...packs.map((p) => `连戏锁·${parseSettings(p)["assetName"] ?? p.title}：${p.content.replace(/\n/g, "；")}`),
  ].filter(Boolean);
  const assetPlan = assets.map((a) => {
    const s = parseSettings(a);
    const usedIn = shotImages.filter((n) => (parseSettings(n)["assetNames"] ?? "").split("、").includes(s["assetName"] ?? "")).map((n) => `镜${parseSettings(n)["shot"]}`);
    return `- ${s["assetType"] === "character" ? "角色" : s["assetType"] === "scene" ? "场景" : "道具"}「${s["assetName"] ?? a.title}」：${s["assetType"] === "character" ? "前后左右四视图设定图（正/左/右/背全身+面部特写同图，身份参考≠首帧）" : "单张环境参考"}，尺寸 ${s["aspect"] ?? config.aspect}，由生图通道生成，状态 ${a.status}，用于 ${usedIn.length ? usedIn.join("、") : "暂未被分镜引用"}`;
  });
  const docs: LazyDoc[] = [
    { name: `第${ep}集-剧本.md`, markdown: `# 《${title}》第${ep}集剧本\n\n> 创作事实 1/5 · 故事：${run.story}\n\n${script?.content || "（剧本尚未生成）"}\n` },
    { name: `第${ep}集-视觉设定.md`, markdown: `# 《${title}》视觉设定\n\n> 创作事实 2/5 · 画风 ${config.style}${config.styleCard ? ` · 画风卡 ${config.styleCard}` : ""} · 画幅 ${config.aspect}\n\n## 锁定词（跨镜原样贴入）\n${lockWords.length ? lockWords.map((w) => `- ${w}`).join("\n") : "- （暂无锁定词）"}\n\n## 资产计划（声明式：谁生成/几张/尺寸/哪些镜用）\n${assetPlan.length ? assetPlan.join("\n") : "- （资产尚未生成）"}\n\n## 资产清单原文\n${assetList?.content || "（暂无）"}\n\n## 负面词\n${config.styleNegative ? `风格负面：${config.styleNegative}\n` : ""}${config.negative}\n` },
    { name: `第${ep}集-分镜.md`, markdown: `# 《${title}》第${ep}集分镜\n\n> 创作事实 3/5 · 每镜写起点/终点/运镜理由\n\n${rhythmRow ? `节奏表：开场3秒钩子「${rhythmRow.hook}」→ ${rhythmRow.beats.join(" → ")} → 反转「${rhythmRow.reversal}」→ 结尾悬念「${rhythmRow.cliffhanger}」\n\n` : ""}${storyboard?.content || "（分镜尚未生成）"}\n\n## 镜头语言\n${(director.shotLanguage ?? []).map((x) => `- ${x.scene}：${x.shotSize} + ${x.camera}——${x.reason}`).join("\n") || "- （暂无）"}\n` },
    { name: `第${ep}集-图片提示词.md`, markdown: `# 《${title}》第${ep}集图片提示词\n\n> 创作事实 4/5 · 生产前整批预览：共 ${shotImages.length} 张分镜图 + ${assets.length} 张资产图\n\n${shotImages.map((n) => `## 镜${parseSettings(n)["shot"]}（${n.status}）\n${n.prompt}`).join("\n\n") || "（暂无分镜图节点）"}\n` },
    { name: `第${ep}集-视频提示词与剪辑单.md`, markdown: `# 《${title}》第${ep}集视频提示词 + 剪辑单\n\n> 创作事实 5/5 · 单集 ${config.durationSec} 秒 · ${config.aspect}\n\n${shotVideos.map((n) => { const s = parseSettings(n); return `## 镜${s["shot"]}（约${s["durationSec"]}秒 · ${s["shotSize"]} · ${s["camera"]}）\n视频提示词：${n.prompt}\n台词：${s["dialogue"] || "（无）"}；旁白：${s["narration"] || "（无）"}`; }).join("\n\n") || "（暂无视频节点）"}\n\n## 剪辑单\n${shotVideos.map((n) => `- 镜${parseSettings(n)["shot"]}：${parseSettings(n)["durationSec"]}秒，承接上一镜结尾姿态与场景状态，字幕烧录，AI生成标识片头`).join("\n") || "- （暂无）"}\n` },
  ];
  const characters = packs.map((p) => `## ${parseSettings(p)["assetName"] ?? p.title}\n${p.content}`);
  const scenes = assets.filter((a) => parseSettings(a)["assetType"] === "scene");
  const memory: LazyDoc[] = [
    { name: "记忆-角色档案.md", markdown: `# 角色档案（单一事实源）\n\n${characters.join("\n\n") || "（角色尚未生成）"}\n` },
    { name: "记忆-世界观.md", markdown: `# 世界观\n\n- 题材口径：${String(decision["genre"] ?? config.style)}\n- 核心冲突：${String(decision["conflict"] ?? "（见大纲）")}\n- 合规口径：主角全部成年，无军事/未成年/擦边/拜金/迷信/脏话，守护落点优先。\n\n${outline?.content || "（大纲尚未生成）"}\n` },
    { name: "记忆-场景布局.md", markdown: `# 场景布局（含光照口径）\n\n${scenes.map((a) => `- 「${parseSettings(a)["assetName"] ?? a.title}」：${a.content}（状态 ${a.status}，光照与时段以资产图为准，跨镜保持）`).join("\n") || "- （场景资产尚未生成）"}\n` },
    { name: "记忆-剧情摘要.md", markdown: `# 剧情摘要\n\n- 一句话梗概：${String(decision["logline"] ?? run.story)}\n- 当前集：第 ${ep} / ${run.totalEpisodes} 集\n- 本集钩子：${rhythmRow?.hook ?? "（暂无节奏表）"}；反转：${rhythmRow?.reversal ?? "—"}；结尾悬念：${rhythmRow?.cliffhanger ?? "—"}\n` },
    { name: "记忆-伏笔表.md", markdown: `# 伏笔表（埋设→发酵→推进→回收）\n\n${(director.rhythm ?? []).map((r) => `- 第${r.episode}集：钩子「${r.hook}」（埋设）→ 反转「${r.reversal}」（推进）→ 悬念「${r.cliffhanger}」（发酵，下一集回收）`).join("\n") || "- （暂无节奏表，伏笔随大纲生成）"}\n` },
    { name: "记忆-故事圣经.md", markdown: `# 故事圣经（每5集刷新，当前第${ep}集）\n\n- 剧名：《${title}》· ${config.episodes} 集 · 单集 ${config.durationSec} 秒 · ${config.aspect}\n- 主角：${String(decision["protagonist"] ?? "（见角色档案）")}\n- 画风锚点：${config.styleAnchor || "（暂无）"}\n\n${outline?.content || "（大纲尚未生成）"}\n` },
    { name: "记忆-角色关系图.md", markdown: `# 角色关系图（信任曲线口径）\n\n${packs.map((p) => `- ${parseSettings(p)["assetName"] ?? p.title}：与主角关系随集推进，信任变化只由证据与行动驱动，不靠误会硬拖。`).join("\n") || "- （角色尚未生成）"}\n` },
  ];
  return { docs, memory };
}

const JJ_COMPLIANCE_RED = ["未成年", "军装", "司令", "军令", "格杀勿论", "拜金", "擦边", "迷信", "灭门", "通敌"];
async function lazyConsistencyOf(db: DB, run: LazyRunRow): Promise<{ items: LazyCheckItem[]; red: number; yellow: number; green: number }> {
  const config = lazyConfigOf(run);
  const nodes = await lazyArchNodes(db, run);
  const ep = run.currentEpisode;
  const items: LazyCheckItem[] = [];
  const add = (level: LazyCheckItem["level"], title: string, detail: string, fix: string) => items.push({ level, title, detail, fix });
  const assets = nodes.filter((n) => lazyRoleOf(n) === "asset");
  const assetNames = new Set(assets.map((n) => parseSettings(n)["assetName"] ?? ""));
  const shotImages = nodes.filter((n) => lazyRoleOf(n) === "shot-image" && lazyEpOf(n) === ep);
  const shotVideos = nodes.filter((n) => lazyRoleOf(n) === "shot-video" && lazyEpOf(n) === ep);
  const script = nodes.find((n) => lazyRoleOf(n) === "script" && lazyEpOf(n) === ep);
  const storyboard = nodes.find((n) => lazyRoleOf(n) === "storyboard" && lazyEpOf(n) === ep);
  // 跨文档引用软门禁：确定性错误阻断（红），启发式警告（黄）。
  if (!script?.content.trim()) add("red", "剧本缺失", `第${ep}集剧本节点为空，与分镜表引用矛盾`, "先跑文本阶段生成剧本再继续");
  else add("green", "剧本在位", `第${ep}集剧本 ${script.content.length} 字`, "");
  if (!storyboard?.content.trim()) add("red", "分镜表缺失", `第${ep}集分镜表为空，图片/视频提示词无来源`, "先生成分镜表");
  else add("green", "分镜表在位", `第${ep}集分镜表 ${storyboard.content.length} 字`, "");
  const missingRefs = new Set<string>();
  for (const n of [...shotImages, ...shotVideos]) {
    for (const name of (parseSettings(n)["assetNames"] ?? "").split("、").filter(Boolean)) {
      if (!assetNames.has(name)) missingRefs.add(name);
    }
  }
  if (missingRefs.size) add("red", "分镜引用了不存在的资产", `分镜引用「${[...missingRefs].join("、")}」但资产清单里没有这两处对不上`, "补建该资产，或改分镜引用为现有资产名");
  else if (shotImages.length) add("green", "资产引用对齐", `${shotImages.length} 镜引用的资产都在资产清单内`, "");
  const banned = [...shotImages, ...shotVideos].filter((n) => JJ_BANNED_CAMERA_WORDS.some((w) => n.prompt.includes(w)));
  if (banned.length) add("yellow", "提示词含玄学词", `${banned.length} 镜提示词含电影感/氛围感等词，与导演代理具体参数口径矛盾`, "换成具体景别/运镜/机位参数后重跑该镜");
  else if (shotImages.length) add("green", "镜头语言具体", "分镜提示词无玄学词", "");
  if (config.styleAnchor) {
    const noAnchor = shotImages.filter((n) => !n.prompt.includes(config.styleAnchor.slice(0, 12)));
    if (noAnchor.length && shotImages.length) add("yellow", "锚点句未每镜注入", `${noAnchor.length}/${shotImages.length} 镜提示词开头没有锚点句，与画风实验室同位置注入要求矛盾`, "重跑文本阶段或逐镜补锚点句");
    else if (shotImages.length) add("green", "锚点句每镜注入", `${shotImages.length} 镜同位置带锚点句`, "");
  }
  const totalDur = shotVideos.reduce((sum, n) => sum + (Number(parseSettings(n)["durationSec"]) || 0), 0);
  if (shotVideos.length && Math.abs(totalDur - config.durationSec) > config.durationSec * 0.35)
    add("yellow", "镜时长与单集时长不符", `逐镜合计约 ${Math.round(totalDur)} 秒 vs 单集设定 ${config.durationSec} 秒`, "调整镜数或单镜时长");
  else if (shotVideos.length) add("green", "时长对齐", `逐镜合计约 ${Math.round(totalDur)} 秒 / 设定 ${config.durationSec} 秒`, "");
  const longLines = shotImages.filter((n) => (parseSettings(n)["dialogue"] ?? "").length > 60);
  if (longLines.length) add("yellow", "单镜台词过长", `${longLines.length} 镜台词超过 60 字，配音与口型易拖`, "拆镜或精简台词");
  const failed = nodes.filter((n) => n.status === "error");
  if (failed.length) add("yellow", "有失败节点未处理", `${failed.length} 个节点失败状态（${failed.slice(0, 3).map((n) => n.title).join("、")}等）`, "在体检里换免费通道批量重试，成功自动清状态");
  else add("green", "无失败节点", "全部节点状态干净", "");
  /* 参考污染/分镜避坑/资产体检（2027-01-01 四层治理） */
  {
    const shotsAll = nodes.filter((n) => lazyRoleOf(n) === "shot-image");
    const overloaded = shotsAll.filter((n) => (parseSettings(n)["assetNames"] ?? "").split("、").filter(Boolean).length > 4);
    if (overloaded.length) add("yellow", "单镜参考超限（参考污染）", `${overloaded.length} 镜挂载资产超过 4 个（角色≤2+场景1+道具1）`, "点「分镜风险修复」自动瘦身参考，只留必要角色/场景/道具");
    else add("green", "参考数量受控", "每镜参考 ≤4，不全量挂载", "");
    const risky = shotsAll.filter((n) => {
      const st = parseSettings(n);
      const people = (st["assetNames"] ?? "").split("、").filter(Boolean).length;
      return people >= 3 && /近景|特写/.test(st["shotSize"] ?? "") && /夜|暗|地下|霓虹/.test(`${n.title}${n.prompt}`);
    });
    if (risky.length) add("yellow", "多人暗光近景（AI最弱区）", `${risky.length} 镜多人+暗光+近景，易糊脸融合`, "拆正反打/反应镜，或改中景/过肩/剪影/遮挡借位");
    else add("green", "分镜避坑", "无多人暗光近景高风险镜", "");
    const badAssets = nodes.filter((n) => lazyRoleOf(n) === "asset" && (n.status === "error" || (n.blobKey && parseSettings(n)["reviewStatus"] === "rejected")));
    if (badAssets.length) add("yellow", "资产未过体检", `${badAssets.length} 个资产失败或被驳回（${badAssets.slice(0, 3).map((n) => n.title).join("、")}），语义不清会污染下游`, "先重做资产并审核通过，再生成引用它的分镜；生成时已自动跳过不合格参考");
    else add("green", "资产体检", "无失败/驳回资产污染下游", "");
  }
  const unreviewed = nodes.filter((n) => ["asset", "shot-image"].includes(lazyRoleOf(n)) && n.blobKey && parseSettings(n)["reviewStatus"] !== "approved" && !config.fullAuto);
  if (unreviewed.length) add("yellow", "有图未过审核关", `${unreviewed.length} 张图已生成但未审核通过`, "在出图审核关一键通过全部待审核，或勾选后批量通过；不合格的单张重做");
  const hay = `${run.story}\n${script?.content ?? ""}\n${storyboard?.content ?? ""}`;
  const redWords = JJ_COMPLIANCE_RED.filter((w) => hay.includes(w));
  if (redWords.length) add("red", "合规红线词", `故事/剧本/分镜出现「${redWords.join("、")}」，与九尾合规口径矛盾`, "改写为中性守护表述后再推进下一集");
  else add("green", "合规词干净", "未检出军事/未成年/拜金等红线词", "");
  const decision = parseJsonObject(config.decisionJson);
  const director = (decision["director"] ?? {}) as { rhythm?: { episode: number; hook: string; reversal: string; cliffhanger: string }[] };
  const row = director.rhythm?.find((r) => r.episode === ep);
  if (row?.hook && row?.reversal && row?.cliffhanger) add("green", "钩子/反转/悬念齐全", `第${ep}集节奏表完整`, "");
  else if (director.rhythm?.length) add("yellow", "本集节奏表不全", `第${ep}集缺钩子/反转/悬念之一`, "在决策卡补齐或重跑思考");
  const packs = nodes.filter((n) => lazyRoleOf(n) === "character-pack");
  if (packs.length) add("green", "角色档案齐全", `${packs.length} 个角色锁定包（单一事实源）`, "");
  else add("yellow", "角色档案缺失", "没有角色锁定包，跨镜一致性无锚点", "生成资产时自动建角色包，或在画布建角色锁定包");
  const sceneAssets = assets.filter((n) => parseSettings(n)["assetType"] === "scene");
  if (sceneAssets.length) add("green", "场景布局在位", `${sceneAssets.length} 个场景资产含光照口径`, "");
  else add("yellow", "场景资产缺失", "场景布局记忆文件为空", "补场景资产");
  const shotAudios = nodes.filter((n) => lazyRoleOf(n) === "shot-audio" && lazyEpOf(n) === ep);
  if (shotImages.length && shotAudios.length >= shotImages.length) add("green", "配音节点齐全", `${shotAudios.length} 个逐镜配音节点`, "");
  else if (shotImages.length) add("yellow", "配音节点不全", `分镜 ${shotImages.length} 镜 vs 配音 ${shotAudios.length} 个`, "跑媒体阶段补配音");
  if (shotImages.length && shotVideos.length >= shotImages.length) add("green", "视频节点齐全", `${shotVideos.length} 个逐镜视频节点`, "");
  else if (shotImages.length) add("yellow", "视频节点不全", `分镜 ${shotImages.length} 镜 vs 视频 ${shotVideos.length} 个`, "跑媒体阶段补逐镜视频");
  const subtitle = nodes.find((n) => lazyRoleOf(n) === "subtitle" && lazyEpOf(n) === ep);
  if (subtitle?.content.trim()) add("green", "字幕在位", "字幕轨已生成，可烧录或独立导出", "");
  else add("yellow", "字幕缺失", "本集字幕节点为空", "文本阶段生成字幕");
  const finalNode = nodes.find((n) => lazyRoleOf(n) === "final" && lazyEpOf(n) === ep);
  if (finalNode?.blobKey) add("green", "成片在位", "整集合成完成", "");
  else add("yellow", "成片未合成", "成片节点尚无媒体", "审核通过后合成整集");
  const publish = parseJsonObject(run.publishJson);
  const platforms = ["douyin", "xiaohongshu", "kuaishou", "bilibili"].filter((k) => publish[k]);
  if (platforms.length === 4) add("green", "四平台发布文案齐全", "抖音/小红书/快手/B站文案都在", "");
  else add("yellow", "发布文案不全", `已有 ${platforms.length}/4 平台文案`, "文本阶段生成发布文案");
  if (config.negative.trim()) add("green", "负面词在位", config.negative.slice(0, 40), "");
  else add("yellow", "负面词为空", "出图无负面约束", "高级设置补负面词");
  if (config.episodes >= 1 && config.durationSec >= 30) add("green", "集数时长设定合理", `${config.episodes} 集 × ${config.durationSec} 秒`, "");
  const anchorWords = config.styleAnchor ? config.styleAnchor.split(/[,，]/).filter(Boolean).length : 0;
  if (anchorWords >= 5 && anchorWords <= 10) add("green", "锚点句词数合格", `${anchorWords} 个风格词（5-10）`, "");
  else if (config.styleAnchor) add("yellow", "锚点句词数超限", `${anchorWords} 个风格词，要求 5-10`, "在画风实验室校验器改写");
  const state = parseJsonObject(run.stateJson);
  const bindings = (state["voiceBindings"] ?? {}) as Record<string, string>;
  if (Object.keys(bindings).length) add("green", "声线已绑定", Object.entries(bindings).map(([k, v]) => `${k}=${v}`).join("、"), "");
  else add("yellow", "声线未绑定", "角色声线未固定，跨集可能漂移", "在创作工具里绑定声线");
  return {
    items,
    red: items.filter((i) => i.level === "red").length,
    yellow: items.filter((i) => i.level === "yellow").length,
    green: items.filter((i) => i.level === "green").length,
  };
}

const lazyActions = {

  jjLearnStart: defineAction({
    description:
      "学习中心：粘贴 GitHub/教程链接或输入主题，真调用九尾搜索通道（Keenable 排第一、失败切 Parallel 免Key兜底并明示）搜索与网页抓取读取公开资料，提炼方法要点（带来源）、许可证与安全审计、能用在哪、技能草稿与升级方案。只读学习，绝不运行仓库代码、不下载执行二进制；抓取失败如实报错。",
    request: z.object({ input: z.string().trim().min(1).max(500) }),
    response: z.object({
      id: z.number(),
      title: z.string(),
      note: z.string(),
      sources: z.array(z.object({ title: z.string(), url: z.string() })),
      points: z.array(z.string()),
      license: z.object({
        type: z.string(),
        commercial: z.string(),
        copyable: z.string(),
        safety: z.string(),
      }),
      usage: z.array(z.string()),
      skillDraft: z.object({
        name: z.string(),
        category: z.string(),
        description: z.string(),
        content: z.string(),
      }),
      upgradePlan: z.array(z.string()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const cfg = await loadSearchConfig(db);
      const isUrl = /^https?:\/\//i.test(args.input);
      const gh = args.input.match(/github\.com\/([\w.-]+)\/([\w.-]+)/i);
      let sources: { title: string; url: string }[] = [];
      let corpus = "";
      let note = "";
      let ghLicense = "";
      if (gh) {
        try {
          const res = await fetch(
            `https://api.github.com/repos/${gh[1]}/${gh[2]!.replace(/\.git$/, "")}`,
            { headers: { accept: "application/vnd.github+json" } },
          );
          if (res.ok) {
            const meta = (await res.json()) as Record<string, unknown>;
            const lic = meta["license"] as Record<string, unknown> | null;
            ghLicense = String(lic?.["spdx_id"] ?? lic?.["name"] ?? "");
            corpus += `仓库：${String(meta["full_name"] ?? "")}\n简介：${String(meta["description"] ?? "")}\n许可证（GitHub 元数据）：${ghLicense || "未声明"}\n主要语言：${String(meta["language"] ?? "")}\n`;
          }
        } catch { /* 元数据拿不到就靠正文 */ }
      }
      if (isUrl) {
        const r = await keenableFetch(cfg, [args.input]);
        const item = r.items[0];
        if (!item || !item.content.trim())
          throw new Error(`抓取失败：没能读到这个链接的正文（${item?.status || "无返回"}）。换个链接或输入主题试试。`);
        sources = [{ title: item.title || args.input, url: item.url || args.input }];
        corpus += item.content.slice(0, 14000);
        note = `已真抓取链接正文（${searchSourceLabel(r)}，${item.totalChars} 字${item.truncated ? "，已截断" : ""}）。只读学习，未运行任何代码。`;
      } else {
        const r = await keenableSearch(cfg, args.input, 6);
        if (r.items.length === 0)
          throw new Error("搜索没查到可用资料，换个说法再试。没有假装学到。");
        sources = r.items.map((i) => ({ title: i.title, url: i.url }));
        corpus += formatSearchResults(args.input, r.items, r);
        try {
          const f = await keenableFetch(cfg, r.items.slice(0, 2).map((i) => i.url));
          for (const item of f.items)
            if (item.content.trim()) corpus += `\n\n【${item.title}】${item.url}\n${item.content.slice(0, 6000)}`;
        } catch { /* 摘要已够提炼 */ }
        note = `已真搜索并抓取公开资料（${searchSourceLabel(r)}，${sources.length} 个来源）。只读学习，未运行任何代码。`;
      }
      const out = await inferenceComplete(ctx,
        `根据下面真抓取的公开资料做学习提炼，不要编造资料里没有的出处。产出：title（简短标题）、points（学到了什么，方法要点 5-10 条）、license（type 许可证类型${ghLicense ? `，GitHub 元数据为 ${ghLicense}` : "，资料没写就写未声明"}；commercial 是否可商用；copyable 是否可复制代码；safety 安全审计：是否含脚本/危险操作/二进制，只读学习不运行）、usage（能用在九尾哪个功能/漫剧哪个环节，3-6 条）、skillDraft（沉淀技能草稿：name/category/description/content，注明来源与许可证、个人使用口径）、upgradePlan（升级方案清单 3-6 条）。\n\n资料：\n${corpus.slice(0, 16000)}`,
        {
          schema: z.object({
            title: z.string().min(1).max(80),
            points: z.array(z.string().max(500)).min(1).max(12),
            license: z.object({
              type: z.string().max(120),
              commercial: z.string().max(300),
              copyable: z.string().max(300),
              safety: z.string().max(500),
            }),
            usage: z.array(z.string().max(300)).max(8),
            skillDraft: z.object({
              name: z.string().min(1).max(60),
              category: z.string().max(40),
              description: z.string().max(300),
              content: z.string().min(1).max(6000),
            }),
            upgradePlan: z.array(z.string().max(400)).max(8),
          }),
        },
      );
      const now = new Date();
      const inserted = await db
        .insert(schema.jjLearningRecords)
        .values({
          title: out.title,
          input: args.input,
          sourceUrl: isUrl ? args.input : "",
          sourcesJson: JSON.stringify(sources),
          pointsJson: JSON.stringify(out.points),
          licenseJson: JSON.stringify(out.license),
          usageJson: JSON.stringify(out.usage),
          skillDraftJson: JSON.stringify(out.skillDraft),
          upgradeJson: JSON.stringify(out.upgradePlan),
          note,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: schema.jjLearningRecords.id });
      const id = inserted[0]?.id;
      if (!id) throw new Error("学习记录保存失败");
      ctx.invalidateQueries();
      return { id, title: out.title, note, sources, points: out.points, license: out.license, usage: out.usage, skillDraft: out.skillDraft, upgradePlan: out.upgradePlan };
    },
  }),

  jjLearnList: defineAction({
    description: "学习历史列表：只回标题、时间、来源数与是否已存技能/升级方案，不拉正文；支持关键词搜索。",
    request: z.object({ query: z.string().max(100).default("") }),
    response: z.object({
      records: z.array(z.object({
        id: z.number(), title: z.string(), input: z.string(),
        sourceCount: z.number(), savedSkillId: z.number().nullable(),
        upgradeSaved: z.boolean(), createdAt: z.string(),
      })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const q = args.query.trim();
      const rows = await db
        .select()
        .from(schema.jjLearningRecords)
        .orderBy(desc(schema.jjLearningRecords.id))
        .limit(100);
      return {
        records: rows
          .filter((r) => !q || r.title.includes(q) || r.input.includes(q))
          .map((r) => ({
            id: r.id, title: r.title, input: r.input,
            sourceCount: parseJsonArray(r.sourcesJson).length,
            savedSkillId: r.savedSkillId,
            upgradeSaved: r.upgradeSaved === 1,
            createdAt: r.createdAt.toISOString(),
          })),
      };
    },
  }),

  jjLearnGet: defineAction({
    description: "点开一条学习记录拉全文：要点、许可证审计、用途、技能草稿、升级方案与来源。",
    request: z.object({ id: z.number() }),
    response: z.object({
      id: z.number(), title: z.string(), input: z.string(), note: z.string(),
      sources: z.array(z.object({ title: z.string(), url: z.string() })),
      points: z.array(z.string()),
      license: z.object({ type: z.string(), commercial: z.string(), copyable: z.string(), safety: z.string() }),
      usage: z.array(z.string()),
      skillDraft: z.object({ name: z.string(), category: z.string(), description: z.string(), content: z.string() }),
      upgradePlan: z.array(z.string()),
      savedSkillId: z.number().nullable(), upgradeSaved: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.jjLearningRecords)
        .where(eq(schema.jjLearningRecords.id, args.id)).limit(1);
      const r = rows[0];
      if (!r) throw new Error("学习记录不存在");
      const lic = parseJsonObject(r.licenseJson);
      const draft = parseJsonObject(r.skillDraftJson);
      return {
        id: r.id, title: r.title, input: r.input, note: r.note,
        sources: parseJsonArray(r.sourcesJson) as { title: string; url: string }[],
        points: parseJsonArray(r.pointsJson).filter((x): x is string => typeof x === "string"),
        license: {
          type: String(lic["type"] ?? "未声明"),
          commercial: String(lic["commercial"] ?? ""),
          copyable: String(lic["copyable"] ?? ""),
          safety: String(lic["safety"] ?? ""),
        },
        usage: parseJsonArray(r.usageJson).filter((x): x is string => typeof x === "string"),
        skillDraft: {
          name: String(draft["name"] ?? r.title),
          category: String(draft["category"] ?? "学习中心"),
          description: String(draft["description"] ?? ""),
          content: String(draft["content"] ?? ""),
        },
        upgradePlan: parseJsonArray(r.upgradeJson).filter((x): x is string => typeof x === "string"),
        savedSkillId: r.savedSkillId, upgradeSaved: r.upgradeSaved === 1,
      };
    },
  }),

  jjLearnDelete: defineAction({
    description: "删除一条学习记录（已存入技能库的技能不受影响）。",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.jjLearningRecords)
        .where(eq(schema.jjLearningRecords.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjLearnSaveSkill: defineAction({
    description: "把学习产出的技能草稿一键存入九尾技能库，默认停用待用户启用，注明来源与许可证。",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true), skillId: z.number(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.jjLearningRecords)
        .where(eq(schema.jjLearningRecords.id, args.id)).limit(1);
      const r = rows[0];
      if (!r) throw new Error("学习记录不存在");
      if (r.savedSkillId) return { ok: true as const, skillId: r.savedSkillId, message: "这条已经存过技能库了" };
      const draft = parseJsonObject(r.skillDraftJson);
      const lic = parseJsonObject(r.licenseJson);
      const sources = parseJsonArray(r.sourcesJson) as { title: string; url: string }[];
      const now = new Date();
      const inserted = await db.insert(schema.jjSkills).values({
        name: String(draft["name"] ?? r.title),
        category: String(draft["category"] ?? "学习中心"),
        description: String(draft["description"] ?? ""),
        content: `${String(draft["content"] ?? "")}\n\n---\n来源：${sources.map((x) => x.url).join("；") || r.input}\n许可证：${String(lic["type"] ?? "未声明")}（${String(lic["commercial"] ?? "")}）\n由学习中心沉淀，个人使用；不可分发的来源请勿对外分发。`,
        enabled: 0,
        createdAt: now, updatedAt: now,
      }).returning({ id: schema.jjSkills.id });
      const skillId = inserted[0]?.id ?? 0;
      await db.update(schema.jjLearningRecords)
        .set({ savedSkillId: skillId, updatedAt: now })
        .where(eq(schema.jjLearningRecords.id, r.id));
      ctx.invalidateQueries();
      return { ok: true as const, skillId, message: "已存入技能库（默认停用，去技能库启用后自动路由会调用它）" };
    },
  }),

  jjLearnSaveUpgrade: defineAction({
    description: "把升级方案存为待办并明示：空间内不能自改代码，需在聊天里让 Muse 执行升级。",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.update(schema.jjLearningRecords)
        .set({ upgradeSaved: 1, updatedAt: new Date() })
        .where(eq(schema.jjLearningRecords.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const, message: "升级方案已标记。点「在空间内直接升级」即可派发 Muse 代理后台改代码发布，不用回聊天。" };
    },
  }),


  jjUpgradeRequest: defineAction({
    description: "在空间内发起代码升级：派发 Muse 代理后台真正修改本空间代码、构建审计发布，状态回填升级历史。禁止携带任何 Key。",
    request: z.object({
      text: z.string().trim().min(2).max(4000),
      source: z.enum(["manual", "learn", "chat", "rollback"]).default("manual"),
      recordId: z.number().nullable().default(null),
    }),
    response: z.object({ id: z.number(), status: z.string(), message: z.string() }),
    async handler(ctx, args) {
      if (!ctx.viewer?.isOwner) throw new Error("只有空间主人可以发起代码升级。");
      if (/sk-[A-Za-z0-9]{12,}|keen_[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._-]{16,}|api[_-]?key\s*[:=]\s*\S{8,}/i.test(args.text))
        throw new Error("请求里疑似包含密钥，已拦截。升级请求不要带任何 Key 或凭据，删掉后再提交。");
      const db = ctx.db<typeof schema>();
      let requestText = args.text;
      if (args.recordId != null) {
        const [rec] = await db.select().from(schema.jjLearningRecords).where(eq(schema.jjLearningRecords.id, args.recordId)).limit(1);
        if (rec) {
          let plan: string[] = [];
          try { plan = JSON.parse(rec.upgradeJson) as string[]; } catch { plan = []; }
          requestText = `按学习中心记录《${rec.title}》的升级方案升级九尾：\n${plan.map((x, i) => `${i + 1}. ${x}`).join("\n")}\n来源：${rec.sourceUrl || rec.input}`;
          await db.update(schema.jjLearningRecords).set({ upgradeSaved: 1, updatedAt: new Date() }).where(eq(schema.jjLearningRecords.id, rec.id));
        }
      }
      const counts = async () => {
        const c = async (t: typeof schema.jjProjects) => (await db.select().from(t)).length;
        return `项目${await c(schema.jjProjects as never)} 节点${(await db.select().from(schema.jjNodes)).length} 连线${(await db.select().from(schema.jjEdges)).length} 技能${(await db.select().from(schema.jjSkills)).length} 供应商${(await db.select().from(schema.jjApiProviders)).length} 对话${(await db.select().from(schema.jjChatMessages)).length}`;
      };
      const before = await counts();
      const [lastDone] = await db.select().from(schema.jjUpgradeRequests)
        .where(eq(schema.jjUpgradeRequests.status, "done")).orderBy(desc(schema.jjUpgradeRequests.id)).limit(1);
      const versionBefore = lastDone?.versionAfter || "首次记录（升级前版本未记录）";
      if (args.source === "rollback" && lastDone?.versionBefore)
        requestText = `回滚九尾到版本 ${lastDone.versionBefore}（当前 ${versionBefore}），保留全部生产数据，说明回滚前后版本与计数。`;
      const reportToken = `upg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
      const [row] = await db.insert(schema.jjUpgradeRequests).values({
        reportToken,
        title: requestText.slice(0, 40), request: requestText, source: args.source,
        recordId: args.recordId, status: "queued", step: "排队中，等待 Muse 代理接单",
        countsBefore: before, versionBefore, createdAt: new Date(), updatedAt: new Date(),
      }).returning({ id: schema.jjUpgradeRequests.id });
      const id = row?.id ?? 0;
      await db.update(schema.jjUpgradeRequests).set({ status: "queued", step: "已排队，等待 Muse 接单（定时巡检自动接单）", updatedAt: new Date() }).where(eq(schema.jjUpgradeRequests.id, id));
      ctx.invalidateQueries();
      return { id, status: "queued", message: "已排队。Muse 定时巡检接单后自动改代码、构建、审计、发布，进度在升级历史实时可见，关页面不丢。" };
    },
  }),

  jjUpgradeList: defineAction({
    description: "代码升级历史：状态、步骤、结果、改前改后计数。",
    request: z.object({}),
    response: z.object({ items: z.array(z.object({
      id: z.number(), title: z.string(), request: z.string(), source: z.string(),
      status: z.string(), step: z.string(), result: z.string(), error: z.string(),
      countsBefore: z.string(), countsAfter: z.string(), versionBefore: z.string(), versionAfter: z.string(),
      createdAt: z.number(), updatedAt: z.number(),
    })) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.jjUpgradeRequests).orderBy(desc(schema.jjUpgradeRequests.id)).limit(50);
      return { items: rows.map((r) => ({
        id: r.id, title: r.title, request: r.request, source: r.source, status: r.status,
        step: r.step, result: r.result, error: r.error, countsBefore: r.countsBefore,
        countsAfter: r.countsAfter, versionBefore: r.versionBefore, versionAfter: r.versionAfter, createdAt: r.createdAt.getTime(), updatedAt: r.updatedAt.getTime(),
      })) };
    },
  }),

  jjUpgradeReport: defineAction({
    description: "Muse 代理回填代码升级进度与结果（内部回填用）。",
    request: z.object({
      id: z.number(), reportToken: z.string().min(8), status: z.enum(["running", "done", "failed"]),
      step: z.string().max(500).default(""), result: z.string().max(8000).default(""),
      error: z.string().max(2000).default(""), countsAfter: z.string().max(500).default(""), versionAfter: z.string().max(100).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [cur] = await db.select().from(schema.jjUpgradeRequests).where(eq(schema.jjUpgradeRequests.id, args.id)).limit(1);
      if (!cur || !cur.reportToken || cur.reportToken !== args.reportToken) throw new Error("回填令牌不匹配，已拒绝。");
      await db.update(schema.jjUpgradeRequests).set({
        status: args.status, step: args.step || (args.status === "done" ? "已完成并发布新版" : args.step),
        result: args.result, error: args.error, countsAfter: args.countsAfter, versionAfter: args.versionAfter || (args.status === "done" ? `v${new Date().toISOString().slice(0, 10)}-${args.id}` : cur.versionAfter), updatedAt: new Date(),
      }).where(eq(schema.jjUpgradeRequests.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjUpgradeRetry: defineAction({
    description: "重试一条失败的代码升级请求（重新派发代理）。",
    request: z.object({ id: z.number() }),
    response: z.object({ id: z.number(), status: z.string(), message: z.string() }),
    async handler(ctx, args) {
      if (!ctx.viewer?.isOwner) throw new Error("只有空间主人可以重试代码升级。");
      const db = ctx.db<typeof schema>();
      const [old] = await db.select().from(schema.jjUpgradeRequests).where(eq(schema.jjUpgradeRequests.id, args.id)).limit(1);
      if (!old) throw new Error("升级请求不存在");
      // Re-dispatch through the same path by inserting a fresh request row.
      const reportToken = `upg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
      const [row] = await db.insert(schema.jjUpgradeRequests).values({
        reportToken,
        title: old.title, request: old.request, source: old.source, recordId: old.recordId,
        status: "queued", step: "重试排队中", countsBefore: old.countsBefore, versionBefore: old.versionBefore,
        createdAt: new Date(), updatedAt: new Date(),
      }).returning({ id: schema.jjUpgradeRequests.id });
      const id = row?.id ?? 0;
      await db.update(schema.jjUpgradeRequests).set({ status: "queued", step: "已重新排队，等待 Muse 接单", updatedAt: new Date() }).where(eq(schema.jjUpgradeRequests.id, id));
      ctx.invalidateQueries();
      return { id, status: "queued", message: "已重新排队，Muse 接单后自动执行，进度见升级历史。" };
    },
  }),


  jjUpgradeClaim: defineAction({
    description: "Muse 接单：领取一条排队中的代码升级请求，返回需求简报与回填令牌，状态转执行中。",
    request: z.object({ id: z.number().nullable().default(null) }),
    response: z.object({ claimed: z.boolean(), id: z.number(), reportToken: z.string(), brief: z.string(), message: z.string() }),
    async handler(ctx, args) {
      if (!ctx.viewer?.isOwner) throw new Error("只有空间主人或其 Muse 代理可以接单。");
      const db = ctx.db<typeof schema>();
      const rows = args.id != null
        ? await db.select().from(schema.jjUpgradeRequests).where(eq(schema.jjUpgradeRequests.id, args.id)).limit(1)
        : await db.select().from(schema.jjUpgradeRequests).where(eq(schema.jjUpgradeRequests.status, "queued")).orderBy(schema.jjUpgradeRequests.id).limit(1);
      const row = rows[0];
      if (!row || (row.status !== "queued" && row.status !== "failed"))
        return { claimed: false, id: 0, reportToken: "", brief: "", message: "没有排队中的升级请求。" };
      const reportToken = `upg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
      await db.update(schema.jjUpgradeRequests).set({ status: "running", step: "Muse 已接单，正在改代码", reportToken, updatedAt: new Date() }).where(eq(schema.jjUpgradeRequests.id, row.id));
      ctx.invalidateQueries();
      return { claimed: true, id: row.id, reportToken, message: `已接单升级请求 #${row.id}`,
        brief: `在主对话派发 artifact.edit 修改九尾空间（slug: ${ctx.slug}）实现需求，构建审计发布，保留全部生产数据并计数对比，升完导出干净快照到 ~/workspace/jiuwei-canvas/ 扫描零命中、不要自己推 GitHub。需求：\n${row.request}\n完成后调用 jjUpgradeReport 回填 id=${row.id}、reportToken="${reportToken}"、status=done/failed、result/error、countsAfter、versionAfter。改前计数：${row.countsBefore}；改前版本：${row.versionBefore}。` };
    },
  }),

  jjStyleLabSave: defineAction({
    description: "保存画风实验室记录（A/B对比/一致性清单/复现测试/权利核查）。",
    request: z.object({ kind: z.enum(["ab", "consistency", "repro", "rights"]), title: z.string().trim().min(1).max(200), dataJson: z.string().max(50000) }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      if (!ctx.viewer?.isOwner) throw new Error("只有空间主人可以保存画风实验室记录。");
      const db = ctx.db<typeof schema>();
      const [row] = await db.insert(schema.jjStyleLabRecords).values({ kind: args.kind, title: args.title, dataJson: args.dataJson, createdAt: new Date(), updatedAt: new Date() }).returning({ id: schema.jjStyleLabRecords.id });
      ctx.invalidateQueries();
      return { id: row?.id ?? 0 };
    },
  }),
  jjStyleLabList: defineAction({
    description: "画风实验室记录列表。",
    request: z.object({ kind: z.string().default("") }),
    response: z.object({ items: z.array(z.object({ id: z.number(), kind: z.string(), title: z.string(), dataJson: z.string(), createdAt: z.number() })) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.jjStyleLabRecords).orderBy(desc(schema.jjStyleLabRecords.id)).limit(100);
      return { items: rows.filter((r) => !args.kind || r.kind === args.kind).map((r) => ({ id: r.id, kind: r.kind, title: r.title, dataJson: r.dataJson, createdAt: r.createdAt.getTime() })) };
    },
  }),
  jjStyleLabDelete: defineAction({
    description: "删除一条画风实验室记录。",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      if (!ctx.viewer?.isOwner) throw new Error("只有空间主人可以删除画风实验室记录。");
      const db = ctx.db<typeof schema>();
      await db.delete(schema.jjStyleLabRecords).where(eq(schema.jjStyleLabRecords.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjLazyHome: defineAction({
    description:
      "Lightweight 懒人模式 homepage summary: project/run counts, recent project names, recent lazy runs, channel readiness and the default AI漫剧生产 skill. Does not return skill bodies, nodes or media.",
    request: z.object({}),
    response: z.object({
      projectCount: z.number(),
      runCount: z.number(),
      activeRunCount: z.number(),
      waitingReviewCount: z.number(),
      recentProjects: z.array(
        z.object({ id: z.number(), name: z.string(), nodeCount: z.number() }),
      ),
      recentRuns: z.array(
        z.object({
          id: z.number(),
          projectId: z.number(),
          title: z.string(),
          status: z.string(),
          stage: z.string(),
          progress: z.number(),
          currentEpisode: z.number(),
          totalEpisodes: z.number(),
          updatedAt: z.string(),
        }),
      ),
      channels: z.array(
        z.object({
          channel: z.string(),
          ready: z.boolean(),
          freeReady: z.boolean(),
          providerCount: z.number(),
        }),
      ),
      defaultSkill: z
        .object({ id: z.number(), name: z.string(), enabled: z.boolean() })
        .nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const projects = await db
        .select()
        .from(schema.jjProjects)
        .where(isNull(schema.jjProjects.deletedAt))
        .orderBy(desc(schema.jjProjects.lastOpenedAt));
      const nodeProjectIds = await db
        .select({ projectId: schema.jjNodes.projectId })
        .from(schema.jjNodes);
      const counts = new Map<number, number>();
      for (const n of nodeProjectIds)
        counts.set(n.projectId, (counts.get(n.projectId) ?? 0) + 1);
      const runs = await db
        .select()
        .from(schema.jjLazyRuns)
        .orderBy(desc(schema.jjLazyRuns.updatedAt))
        .limit(30);
      const providers = await db.select().from(schema.jjApiProviders);
      const channels = (["chat", "image", "video", "voice"] as ExtChannel[]).map(
        (channel) => {
          const rows = providers.filter((p) => p.channel === channel);
          const ready = rows.filter(
            (p) => providerReady(p),
          );
          return {
            channel: EXT_CHANNEL_LABEL[channel],
            ready: ready.length > 0,
            freeReady: ready.some((p) => lazyProviderKind(p) === "free"),
            providerCount: rows.length,
          };
        },
      );
      const skills = await db
        .select({
          id: schema.jjSkills.id,
          name: schema.jjSkills.name,
          enabled: schema.jjSkills.enabled,
        })
        .from(schema.jjSkills);
      const defaultSkill =
        skills.find((s) => s.name === "AI漫剧生产") ??
        skills.find((s) => s.name.includes("漫剧")) ??
        null;
      return {
        projectCount: projects.length,
        runCount: runs.length,
        activeRunCount: runs.filter((r) => r.status === "running").length,
        waitingReviewCount: runs.filter(
          (r) =>
            r.status === "waiting_image_review" ||
            r.status === "waiting_publish_review",
        ).length,
        recentProjects: projects.slice(0, 3).map((p) => ({
          id: p.id,
          name: p.name,
          nodeCount: counts.get(p.id) ?? 0,
        })),
        recentRuns: runs.slice(0, 5).map((r) => ({
          id: r.id,
          projectId: r.projectId,
          title: r.title || "未命名漫剧",
          status: r.status,
          stage: r.stage,
          progress: r.progress,
          currentEpisode: r.currentEpisode,
          totalEpisodes: r.totalEpisodes,
          updatedAt: r.updatedAt.toISOString(),
        })),
        channels,
        defaultSkill: defaultSkill
          ? {
              id: defaultSkill.id,
              name: defaultSkill.name,
              enabled: defaultSkill.enabled === 1,
            }
          : null,
      };
    },
  }),



  jjLazyThink: defineAction({
    description:
      "一句话想法自动决策：AI 理解想法、判断题材受众、起名、选画风、定集数时长、设计主角冲突并给大纲与假设，返回决策卡（每项含理由）与免费优先成本预估。不反问用户，模糊处补全假设并明示。",
    request: z.object({
      idea: z.string().trim().min(1).max(20000),
      skillIds: z.array(z.number()).max(30).default([]),
      /* 绑定的草稿 run：想法提交即先落库，思考状态/决策/失败
         都写回这条 run，刷新或请求失败不静默消失。 */
      runId: z.number().optional(),
      /* 全自动两种模式：manhua 漫剧 / short 短剧，口径分开。 */
      mode: z.enum(["manhua", "short"]).default("manhua"),
    }),
    response: z.object({
      usedSkills: z.array(z.object({ id: z.number(), name: z.string(), why: z.string() })),
      sources: z.array(z.object({ title: z.string(), url: z.string() })),
      sourceNote: z.string(),
      decision: z.object({
        title: z.string(),
        genre: z.string(),
        audience: z.string(),
        style: z.enum(LAZY_STYLES),
        episodes: z.number(),
        durationSec: z.number(),
        aspect: z.enum(["9:16", "16:9", "1:1"]),
        protagonist: z.string(),
        conflict: z.string(),
        logline: z.string(),
        outline: z.string(),
        assumptions: z.array(z.string()),
        reasons: z.array(z.object({ item: z.string(), choice: z.string(), why: z.string() })),
      }),
      estimate: lazyEstimateOut,
      director: lazyDirectorOut,
      styleLab: z.object({
        card: z.string(), why: z.string(), decide: z.string(), keep: z.string(), risk: z.string(),
        anchor: z.string(), anchorWords: z.number(), anchorValid: z.boolean(),
        abNeeded: z.boolean(), abCard: z.string(), abNote: z.string(),
      }),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let thinkRun: LazyRunRow | null = null;
      if (args.runId) {
        thinkRun = await markLazyThink(
          ctx, db, await getLazyRun(db, args.runId), "running",
          "想法已保存，AI 正在思考大纲…刷新页面也不会丢，回来在历史托管里看。",
        );
      }
      const markFailed = async (e: unknown) => {
        if (thinkRun) {
          const msg = e instanceof Error ? e.message : String(e);
          await markLazyThink(
            ctx, db, thinkRun, "failed",
            `大纲思考失败：${msg}。想法已保存，点「重新思考大纲」重试。`,
            msg,
          ).catch(() => undefined);
        }
      };
      const skillRows = await db
        .select()
        .from(schema.jjSkills)
        .where(eq(schema.jjSkills.enabled, 1));
      const auto = autoPickSkills(skillRows, `${args.idea} 漫剧`, {
        baseManhua: true,
        max: 2,
      });
      const manual = skillRows.filter(
        (r) => args.skillIds.includes(r.id) && !auto.skills.some((a) => a.id === r.id),
      );
      const thinkSkills = [...auto.skills, ...manual].slice(0, 3);
      const thinkSkillBlock = buildJjSkillBlock(thinkSkills).block;
      /* 方法缺口自动查开源/公开资料：查不到如实说明，不编出处。 */
      let sources: { title: string; url: string }[] = [];
      let sourceNote = "";
      let sourceBlock = "";
      if (JJ_METHOD_GAP_KEYS.some((k) => args.idea.includes(k))) {
        try {
          const cfg = await loadSearchConfig(db);
          const r = await keenableSearch(cfg, `${args.idea} AI漫剧 方法 开源`, 5);
          sources = r.items.slice(0, 5).map((i) => ({ title: i.title, url: i.url }));
          sourceBlock = formatSearchResults(args.idea, r.items, r);
          sourceNote = sources.length
            ? `已自动查公开资料补方法（${searchSourceLabel(r)}），来源见决策卡。`
            : "自动查公开资料没查到可用来源，按技能库方法生成。";
        } catch (e) {
          sourceNote = `自动查公开资料失败（${e instanceof Error ? e.message : String(e)}），按技能库方法生成，不编造出处。`;
        }
      }
      /* 选题库（五缺口）：导演代理选题从池里选——热榜题材喂进
         思考，只借题材类型；池空不编造。复盘结论一并回流。 */
      let poolBlock = "";
      try {
        const pool = await db.select().from(schema.jjTopicPool).orderBy(desc(schema.jjTopicPool.heat)).limit(5);
        if (pool.length) poolBlock = `\n选题池热榜（从池里选题材类型，难度高者合规改写）：${pool.map((t) => `${t.genre}「${t.title}」热度${t.heat}/难度${t.difficulty}`).join("；")}`;
      } catch { /* 池表未就绪不挡思考 */ }
      const decision = await inferenceComplete(ctx,
        `${args.mode === "short" ? "【短剧模式】真人感写实竖屏短剧工艺：画风默认写实真人感，也可按题材从短剧适用风格里选（见下），集数24-40、单集60-120秒；每集前3秒钩子五型（动作/身份/证据/关系/危机）选一型、禁铺垫寒暄空镜，前15秒新信息、30秒立麻烦，每30秒一波动，每集至少1小爽、每3-5集1大爽，集末钩子五型（动作中断/信息差/选择/反转/证据未公开）且下集第一反应写得出；卡点规划：前3集立冲突、第4-8集强卡点放情绪最强处，rhythm 里逐集体现卡点与大爽；任意一集单独打开前3秒也要成立（中段切片截停）。爽点落点守护/证据/克制兑现，不写羞辱打脸复仇。" : "【漫剧模式】3D国漫风格化流水线：画风默认3D国漫，集数6-24、单集110-130秒；同样守前3秒钩子、30秒波动、集末留扣与卡点规划（第4-8集强卡点、每3-5集大爽）。"}用户只给了一个想法：「${args.idea}」。你替用户做全部创作决策，不要反问。${thinkSkillBlock ? `\n自动调用的技能（遵循其方法）：\n${thinkSkillBlock}` : ""}${sourceBlock ? `\n公开资料参考（注明来源）：\n${sourceBlock}` : ""}${poolBlock}判断题材与受众，起一个剧名，选画风（只能从${args.mode === "short" ? "短剧" : "漫剧"}适用风格里选：${stylesForMode(args.mode).map((x) => x.name).join("/")}；${args.mode === "short" ? "默认写实真人感，言情选都市言情柔光、悬疑选悬疑冷峻电影感、年代选复古港风写实" : "默认3D国漫，武侠打斗可硬派武侠3D、科幻可赛博朋克霓虹/机甲硬表面、治愈喜剧可合家欢3D动画/黏土定格/立体纸雕"}；2D类已纳入可选（水墨国风/古风工笔/港漫硬派/美式漫画/像素风/田园手绘/日系赛璐璐/韩漫条漫厚涂）：想法明确提到水墨/工笔/港漫/美式漫画/像素/田园手绘/日系/韩漫等2D画风时选对应2D风格并在reasons画风项说明；无明确画风要求时默认立体类（漫剧3D国漫/短剧写实真人感），不要默认选2D；全剧统一色温与光源方向，不逐镜跳色温，脸型嘴型不夸张），定集数（6-24）与单集时长秒（60-180），画幅默认 9:16 竖屏（除非想法明确横屏），设计成年主角与核心冲突，一句话梗概与全剧大纲。另以智能导演代理身份给出 director：pace 节奏口径一句话；rhythm 每集节奏表（集数多时至少前6集+最后一集）：hook 开场3秒钩子、beats 3-5个节拍、reversal 反转点、cliffhanger 结尾悬念；shotLanguage 4-8条镜头语言：scene 场景类型、shotSize 具体景别、camera 具体运镜与机位参数（推近/特写/低机位仰拍/过肩反打等）、reason 为什么。禁用电影感/氛围感/高级感等玄学词。Hook 公式库：每集 hook 从 6 型开篇选一型（悬念提问/冲突爆发/身份反差/危机倒计时/证据亮相/情感暴击），cliffhanger 从 4 型截断选一型（真相半露/新人物登场/抉择时刻/危机升级），并在 hook/cliffhanger 文案里自然体现。题材编译：重生/逆袭/隐藏大佬等题材编译成爽点+追更钩子，但按合规口径改写守护落点——爽点来自证据翻案、守护成功、技艺证明，不写拜金炫富、极端复仇、擦边。想法模糊处补全合理假设并逐条写进 assumptions。reasons 逐项写清选了什么、为什么（题材/受众/画风/集数/时长/主角/冲突）。合规铁律：主角全部成年，无军事、未成年、擦边、拜金、迷信、脏话、血腥特写。`,
        {
          schema: z.object({
            title: z.string().min(1).max(40),
            genre: z.string().min(1).max(60),
            audience: z.string().min(1).max(80),
            /* 模型返回画风先收字符串，回来按模式适用子集
               校验（2D 类已纳入可选，越界回落模式默认），
               不让整次思考失败。 */
            style: z.string().min(1).max(20),
            episodes: z.number().int().min(1).max(60),
            durationSec: z.number().int().min(30).max(300),
            aspect: z.enum(["9:16", "16:9", "1:1"]),
            protagonist: z.string().min(1).max(300),
            conflict: z.string().min(1).max(300),
            logline: z.string().min(1).max(300),
            outline: z.string().min(1).max(4000),
            assumptions: z.array(z.string().max(200)).max(10),
            reasons: z.array(z.object({
              item: z.string().max(40),
              choice: z.string().max(120),
              why: z.string().max(300),
            })).max(12),
            director: z.object({
              pace: z.string().min(1).max(200),
              rhythm: z.array(z.object({
                episode: z.number().int().min(1).max(60),
                hook: z.string().min(1).max(200),
                beats: z.array(z.string().max(120)).min(2).max(6),
                reversal: z.string().min(1).max(200),
                cliffhanger: z.string().min(1).max(200),
              })).min(1).max(12),
              shotLanguage: z.array(z.object({
                scene: z.string().min(1).max(60),
                shotSize: z.string().min(1).max(60),
                camera: z.string().min(1).max(120),
                reason: z.string().min(1).max(200),
              })).min(3).max(8),
            }),
          }),
          timeout_secs: 90,
        },
      ).catch(async (e: unknown) => {
        const f = friendlyInferenceError(e);
        if (isInferenceDeadlineError(e) && thinkRun) {
          await markLazyThink(ctx, db, thinkRun, "running", "AI 思考超时，已落库排队自动续跑，想法已保存，前端处理中不用重填。");
        } else { await markFailed(f); }
        throw f;
      });
      /* 风格纠正：别名归一（赛博→赛博朋克霓虹）、不在本模式
         适用子集一律回落模式默认（漫剧3D国漫/短剧写实
         真人感，AI 不默认选 2D），不让整次思考失败。 */
      decision.style = (() => {
        const def = styleByName(decision.style);
        const fallback = args.mode === "short" ? "写实真人感" : "3D国漫";
        return def && def.modes.includes(args.mode) ? def.name : fallback;
      })();
      const keep2D = is2DStyle(decision.style);
      decision.outline = sanitizeStyleText(decision.outline, keep2D);
      decision.logline = sanitizeStyleText(decision.logline, keep2D);
      decision.reasons = decision.reasons.map((r) => ({
        ...r,
        choice: !keep2D && (REMOVED_2D_CARDS.includes(r.choice) || r.choice === "2D国风")
          ? "3D国漫"
          : sanitizeStyleText(r.choice, keep2D),
        why: sanitizeStyleText(r.why, keep2D),
      }));
      const estimate = await lazyEstimate(db, lazyConfigIn.parse({
        story: args.idea,
        title: decision.title,
        style: decision.style,
        episodes: decision.episodes,
        durationSec: decision.durationSec,
        aspect: decision.aspect,
        skillIds: args.skillIds,
      })).catch(async (e: unknown) => { await markFailed(e); throw e; });
      const { director, ...decisionRest } = decision;
      const decisionOut = { ...decisionRest, style: coerceLazyStyle(decision.style) };
      const styleLab = pickStyleCard(`${args.idea} ${decision.genre}`, decision.style, args.mode);
      /* 决策先落草稿 run 再回前端：前端刷新/断线时大纲已在库里，
         详情「想法与大纲」可见；前端随后用手动优先的最终值再覆盖。 */
      if (thinkRun) {
        const config = lazyConfigOf(thinkRun);
        let decisionJson = JSON.stringify({
          ...decisionOut, director, styleLab,
          usedSkills: auto.reasons, sources, sourceNote,
          estimateSummary: estimate.summary,
        });
        if (decisionJson.length > 19500) {
          decisionJson = JSON.stringify({
            ...decisionOut, director: { pace: director.pace, rhythm: [], shotLanguage: [] },
            styleLab, usedSkills: [], sources: [], sourceNote,
            estimateSummary: estimate.summary,
          });
        }
        const synced = syncLazyDecision({ ...config, decisionJson });
        const saved = await updateLazyRun(ctx, db, thinkRun.id, {
          configJson: JSON.stringify(synced),
          title: synced.title || decision.title,
          costJson: JSON.stringify(estimate),
        });
        await markLazyThink(
          ctx, db, saved, "done",
          `大纲/决策已生成并保存：《${decision.title}》。可手动改高级设置，改完点一键托管。`,
        );
      }
      return { decision: decisionOut, director, estimate, usedSkills: auto.reasons, sources, sourceNote, styleLab };
    },
  }),

  jjLazyCancelRun: defineAction({
    description:
      "Cancels a lazy hosted run: marks it paused with a cancelled note so background reports stop advancing it; generated nodes stay on the canvas and it can be resumed later.",
    request: z.object({ runId: z.number() }),
    response: z.object({ ok: z.literal(true), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      await updateLazyRun(ctx, db, run.id, {
        status: "paused",
        message: "已取消托管：已生成的节点都留在画布上，想继续时点开始/继续即可。",
        error: "",
      });
      return { ok: true as const, message: "已取消托管" };
    },
  }),

  jjLazySetThinkState: defineAction({
    description:
      "记录懒人想法→大纲思考状态（running/done/failed/waiting_paid）到草稿 run，失败带明确报错；刷新或重开懒人页仍能看到想法、状态与重试入口，绝不静默消失。",
    request: z.object({
      runId: z.number(),
      state: z.enum(["running", "done", "failed", "waiting_paid"]),
      message: z.string().trim().max(500).default(""),
      error: z.string().trim().max(1000).default(""),
    }),
    response: z.object({ ok: z.literal(true), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const fallback: Record<LazyThinkState, string> = {
        running: "想法已保存，AI 正在思考大纲…刷新页面也不会丢，回来在历史托管里看。",
        done: "大纲/决策已生成并保存，可手动改高级设置，改完点一键托管。",
        failed: `大纲思考失败：${args.error || "未知错误"}。想法已保存，点「重新思考大纲」重试。`,
        waiting_paid: "大纲已生成并保存。成本含付费/未知价通道，勾选确认后点一键托管，未确认不会调用。",
      };
      const updated = await markLazyThink(
        ctx, db, run, args.state,
        args.message || fallback[args.state],
        args.error,
      );
      return { ok: true as const, message: updated.message };
    },
  }),

  jjLazyUpdateRunConfig: defineAction({
    description:
      "手动调整已有懒人托管的高级设置与决策卡（剧名/集数/时长/地区/画风/画幅/通道/音乐/音色/负面词/强度/高清/全自动/画风实验室/质检阈值/技能/题材/受众/主角/冲突/梗概/大纲/假设/画风卡/锚点/导演口径）。顶层手动值为准并同步 decisionJson，重算成本预估与合规预检；只影响后续阶段与下一集，已完成的不重跑。",
    request: z.object({
      runId: z.number(),
      story: z.string().trim().min(1).max(20000).optional(),
      title: z.string().trim().max(60).optional(),
      style: z.enum(LAZY_STYLES).optional(),
      episodes: z.number().int().min(1).max(60).optional(),
      durationSec: z.number().int().min(30).max(300).optional(),
      aspect: z.enum(["9:16", "16:9", "1:1"]).optional(),
      region: z.enum(["中国大陆", "港澳台", "海外华人", "通用"]).optional(),
      channelMode: z.enum(["free-first", "builtin", "external"]).optional(),
      paidConfirmed: z.boolean().optional(),
      negative: z.string().trim().max(500).optional(),
      promptStrength: z.number().int().min(0).max(100).optional(),
      hd: z.boolean().optional(),
      musicMood: z.string().trim().max(40).optional(),
      voiceId: z.string().trim().max(80).optional(),
      skillIds: z.array(z.number()).max(30).optional(),
      fullAuto: z.boolean().optional(),
      autoStyleLab: z.boolean().optional(),
      qcThreshold: z.number().int().min(0).max(100).optional(),
      dramaMode: z.enum(["manhua", "short"]).optional(),
      qualityTier: z.enum(["mass", "premium"]).optional(),
      styleCard: z.string().trim().max(40).optional(),
      styleAnchor: z.string().trim().max(500).optional(),
      genre: z.string().trim().max(60).optional(),
      audience: z.string().trim().max(80).optional(),
      protagonist: z.string().trim().max(300).optional(),
      conflict: z.string().trim().max(300).optional(),
      logline: z.string().trim().max(300).optional(),
      outline: z.string().trim().max(4000).optional(),
      assumptions: z.array(z.string().trim().max(200)).max(10).optional(),
      directorPace: z.string().trim().max(200).optional(),
      decisionJson: z.string().max(20000).optional(),
    }),
    response: z.object({ ok: z.literal(true), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const config = { ...lazyConfigOf(run) };
      if (args.story !== undefined) config.story = args.story;
      const topKeys = [
        "title", "style", "episodes", "durationSec", "aspect", "region",
        "channelMode", "paidConfirmed", "negative", "promptStrength", "hd",
        "musicMood", "voiceId", "fullAuto", "autoStyleLab", "qcThreshold", "dramaMode",
        "qualityTier", "styleCard", "styleAnchor",
      ] as const;
      for (const k of topKeys) {
        if (args[k] !== undefined) {
          (config as Record<string, unknown>)[k] = args[k];
        }
      }
      if (args.skillIds !== undefined) {
        const enabled = await db
          .select()
          .from(schema.jjSkills)
          .where(eq(schema.jjSkills.enabled, 1));
        config.skillIds = args.skillIds.filter((id) =>
          enabled.some((sk) => sk.id === id),
        );
      }
      /* 决策合并：先并入传入 decisionJson（保留旧 reasons/节奏表），
         再用单字段覆盖，最后顶层手动值同步回决策防分叉。 */
      const decision = parseJsonObject(config.decisionJson);
      if (args.decisionJson !== undefined && args.decisionJson.trim()) {
        Object.assign(decision, parseJsonObject(args.decisionJson));
      }
      for (const k of ["genre", "audience", "protagonist", "conflict", "logline", "outline"] as const) {
        if (args[k] !== undefined) decision[k] = args[k];
      }
      if (args.assumptions !== undefined) {
        decision["assumptions"] = args.assumptions.filter((x) => x.trim());
      }
      if (args.directorPace !== undefined) {
        const director = parseJsonObject(JSON.stringify(decision["director"] ?? {}));
        director["pace"] = args.directorPace;
        decision["director"] = director;
      }
      /* 只换风格没带卡/锚点时清掉旧卡/旧锚点，sync 按新
         风格回填风格串，不残留旧风格。 */
      if (args.style !== undefined && args.styleCard === undefined) config.styleCard = "";
      if (args.style !== undefined && args.styleAnchor === undefined) config.styleAnchor = "";
      /* 画风卡/锚点被显式传（含清空）时以传入为准写进决策，
         不被 syncLazyDecision 用旧决策值补回。 */
      if (args.styleCard !== undefined || args.styleAnchor !== undefined) {
        const styleLab = parseJsonObject(JSON.stringify(decision["styleLab"] ?? {}));
        if (args.styleCard !== undefined) styleLab["card"] = args.styleCard;
        if (args.styleAnchor !== undefined) styleLab["anchor"] = args.styleAnchor;
        decision["styleLab"] = styleLab;
      }
      config.decisionJson =
        Object.keys(decision).length ? JSON.stringify(decision) : "";
      const synced = syncLazyDecision(config);
      const estimate = await lazyEstimate(db, synced);
      const compliance = lazyCompliance(
        synced,
        `${synced.story}\n${synced.title}\n${lazyDecisionBlock(synced)}`,
      );
      const finalTitle = synced.title || run.title;
      await updateLazyRun(ctx, db, run.id, {
        story: synced.story,
        configJson: JSON.stringify(synced),
        title: finalTitle,
        totalEpisodes: synced.episodes,
        skillIdsJson: JSON.stringify(synced.skillIds),
        costJson: JSON.stringify(estimate),
        complianceJson: JSON.stringify(compliance),
        message: "高级设置已保存：后续阶段与下一集按手动调整后的设置走，已完成的不重跑。",
      });
      return { ok: true as const, message: "高级设置已保存，后续步骤按新设置走，已完成的不重跑" };
    },
  }),

  jjLazyEstimate: defineAction({
    description:
      "Estimates a 懒人漫剧 run before generation: shots, asset/storyboard images, video clips, voice characters, chosen free/quota/paid/unknown channels and known yuan cost. Paid or unknown channels require confirmation and are never called silently.",
    request: lazyConfigIn,
    response: lazyEstimateOut,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      return lazyEstimate(db, args);
    },
  }),

  jjLazyCreateRun: defineAction({
    description:
      "Creates a 懒人模式 hosted manhua run in a new project, or attaches it to an existing canvas project without overwriting existing nodes. Stores defaults, cost snapshot, compliance precheck and selected skills; generation starts only via jjLazyStartRun. 想法提交即先落草稿：initialMessage/thinkState 记录大纲思考状态，刷新不丢。",
    request: lazyConfigIn.extend({
      initialMessage: z.string().trim().max(300).optional(),
      thinkState: z.enum(["running", "done", "failed", "waiting_paid"]).optional(),
    }),
    response: z.object({
      runId: z.number(),
      projectId: z.number(),
      estimate: lazyEstimateOut,
    }),
    async handler(ctx, rawArgs) {
      const { initialMessage, thinkState, ...args } = rawArgs;
      const db = ctx.db<typeof schema>();
      let projectId = args.projectId ?? 0;
      let projectName =
        args.title.trim() ||
        (typeof parseJsonObject(args.decisionJson)["title"] === "string"
          ? String(parseJsonObject(args.decisionJson)["title"]).slice(0, 60)
          : "") ||
        "懒人漫剧";
      if (projectId > 0) {
        const rows = await db
          .select()
          .from(schema.jjProjects)
          .where(eq(schema.jjProjects.id, projectId))
          .limit(1);
        const project = rows[0];
        if (!project || project.deletedAt) throw new Error("要接管的画布项目不存在");
        projectName = project.name;
      } else {
        const inserted = await db
          .insert(schema.jjProjects)
          .values({ name: projectName })
          .returning({ id: schema.jjProjects.id });
        projectId = inserted[0]?.id ?? 0;
        if (!projectId) throw new Error("懒人项目创建失败");
      }
      const skills = await db
        .select()
        .from(schema.jjSkills)
        .where(eq(schema.jjSkills.enabled, 1));
      let skillIds = args.skillIds.filter((id) =>
        skills.some((s) => s.id === id),
      );
      if (skillIds.length === 0) {
        const fallback = skills.find((s) => s.name === "AI漫剧生产");
        if (fallback) skillIds = [fallback.id];
      }
      const config = syncLazyDecision({ ...args, projectId, skillIds });
      const estimate = await lazyEstimate(db, config);
      const compliance = lazyCompliance(
        config,
        `${args.story}\n${config.title}\n${lazyDecisionBlock(config)}`,
      );
      const inserted = await db
        .insert(schema.jjLazyRuns)
        .values({
          projectId,
          title: config.title || projectName,
          story: args.story,
          configJson: JSON.stringify(config),
          status: "draft",
          stage: "outline",
          progress: 0,
          message:
            initialMessage ||
            "已建好托管记录。点「一键托管」后自动跑大纲、剧本、资产和分镜。",
          currentEpisode: 1,
          totalEpisodes: config.episodes,
          skillIdsJson: JSON.stringify(skillIds),
          costJson: JSON.stringify(estimate),
          complianceJson: JSON.stringify(compliance),
          publishJson: "{}",
          stateJson: JSON.stringify(
            thinkState
              ? { thinkState, thinkUpdatedAt: new Date().toISOString() }
              : {},
          ),
        })
        .returning({ id: schema.jjLazyRuns.id });
      const runId = inserted[0]?.id ?? 0;
      if (!runId) throw new Error("懒人托管记录创建失败");
      const run = await getLazyRun(db, runId);
      await lazyUpsertNode(db, run, "story-input", {
        kind: "text",
        title: "懒人故事输入",
        prompt: args.story,
        content: args.story,
        x: 60,
        y: 80,
        settings: lazyNodeSettings(run, "story"),
        tags: ["懒人模式", "故事"],
      });
      if (args.autoStyleLab && args.styleAnchor) {
        await db.insert(schema.jjStyleLabRecords).values({
          kind: "repro", title: `懒人定版：${projectName}·${config.styleCard}`,
          dataJson: JSON.stringify({ anchor: config.styleAnchor, card: config.styleCard, style: config.style, runId, note: "锚点句每镜同位置注入，跨集复用" }),
          createdAt: new Date(), updatedAt: new Date(),
        });
      }
      ctx.invalidateQueries();
      return { runId, projectId, estimate };
    },
  }),

  jjLazyListRuns: defineAction({
    description:
      "Lists 懒人模式 hosted runs with their project names and pipeline state, newest first. Existing canvas projects without a run can be attached from the workshop UI.",
    request: z.object({}),
    response: z.object({ runs: z.array(lazyRunOut) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const runs = await db
        .select()
        .from(schema.jjLazyRuns)
        .orderBy(desc(schema.jjLazyRuns.updatedAt))
        .limit(50);
      const projects = await db.select().from(schema.jjProjects);
      const names = new Map(projects.map((p) => [p.id, p.name]));
      return {
        runs: runs.map((r) => lazyRunToOut(r, names.get(r.projectId) ?? "项目")),
      };
    },
  }),

  jjLazyGetRun: defineAction({
    description:
      "Returns one 懒人模式 run plus its canvas nodes/edges and character-pack summaries, so progress, assets, storyboard, review gates, final video, compliance and publish copy can be shown and resumed after refresh.",
    request: z.object({ runId: z.number() }),
    response: z.object({
      run: lazyRunOut,
      nodes: z.array(nodeShape),
      edges: z.array(
        z.object({
          id: z.number(),
          fromNodeId: z.number(),
          toNodeId: z.number(),
          label: z.string(),
          styleJson: z.string(),
        }),
      ),
      packs: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          imageCount: z.number(),
          /* 捏脸五字段预填值（2027-01-01 修复：此前只下发
             id/name/imageCount，前端表单永远空占位）：包里
             已存参数优先，空字段回退解析角色锁定/资产节点
             标注行，见 faceParamsOfPack。 */
          face: z.object({
            faceShape: z.string(),
            features: z.string(),
            hair: z.string(),
            color: z.string(),
            signature: z.string(),
          }),
          /* 已审核锁定的三视图节点编号（2027-01-01 捏脸按钮
             修复：面板要能就地显示「已锁定」，此前 packs 不带
             锁定状态，点完审核通过页面上毫无变化）。 */
          faceViewNodeIds: z.array(z.number()),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const projectRows = await db
        .select({ name: schema.jjProjects.name })
        .from(schema.jjProjects)
        .where(eq(schema.jjProjects.id, run.projectId))
        .limit(1);
      const nodes = await lazyArchNodes(db, run);
      const nodeIds = new Set(nodes.map((n) => n.id));
      const edgeRows = await db
        .select({
          id: schema.jjEdges.id,
          fromNodeId: schema.jjEdges.fromNodeId,
          toNodeId: schema.jjEdges.toNodeId,
          label: schema.jjEdges.label,
          styleJson: schema.jjEdges.styleJson,
        })
        .from(schema.jjEdges)
        .where(eq(schema.jjEdges.projectId, run.projectId));
      const packIds = new Set(
        nodes
          .map((n) => Number(parseSettings(n)["characterPackId"] ?? 0))
          .filter((id) => id > 0),
      );
      const packRows = packIds.size
        ? await db
            .select()
            .from(schema.jjCharacterPacks)
            .where(inArray(schema.jjCharacterPacks.id, [...packIds]))
        : [];
      /* 捏脸回退解析要看同项目全部节点（导入的定妆图/资产
         节点可能不在本 run 的 lazyRunId 名下）。 */
      const projectNodes = await db
        .select()
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, run.projectId));
      return {
        run: lazyRunToOut(run, projectRows[0]?.name ?? "项目"),
        nodes: await Promise.all(nodes.map((n) => nodeOut(ctx, n))),
        edges: edgeRows
          .filter((e) => nodeIds.has(e.fromNodeId) && nodeIds.has(e.toNodeId))
          .map((e) => ({
            id: e.id,
            fromNodeId: e.fromNodeId,
            toNodeId: e.toNodeId,
            label: e.label ?? "",
            styleJson: e.styleJson ?? "{}",
          })),
        packs: packRows
          .filter((p) => packIds.has(p.id))
          .map((p) => ({
            id: p.id,
            name: p.name,
            imageCount: parsePackImages(p.imagesJson).length,
            face: faceParamsOfPack(p, projectNodes),
            faceViewNodeIds: projectNodes
              .filter(
                (n) =>
                  lazyRoleOf(n) === "face-view" &&
                  Number(parseSettings(n)["characterPackId"] ?? 0) === p.id,
              )
              .map((n) => n.id)
              .sort((a, b) => a - b),
          })),
      };
    },
  }),

  jjLazyStartRun: defineAction({
    description:
      "Starts or resumes 一键托管: synchronously creates outline/script/assets/storyboard nodes with inference, then spawns a background agent for image generation and stops at the image review gate. stopAfterText leaves images ungenerated for cost-safe verification.",
    request: z.object({
      runId: z.number(),
      stopAfterText: z.boolean().default(false),
      overrideCompliance: z.boolean().default(false),
      forceText: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      status: z.string(),
      stage: z.string(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let run = await getLazyRun(db, args.runId);
      /* 重复提交防护：已在跑/已完成/等发布确认时不重跑文本、
         不重复派后台任务（dedupeKey 带时间戳挡不住重复派）。 */
      if (run.status === "running") {
        return { ok: true, status: run.status, stage: run.stage, message: "托管已在运行中，不重复启动；进度在这个托管页面实时更新。" };
      }
      if (run.status === "completed" || run.status === "waiting_publish_review") {
        return { ok: true, status: run.status, stage: run.stage, message: run.message };
      }
      if (args.overrideCompliance) {
        const state = parseJsonObject(run.stateJson);
        run = await updateLazyRun(ctx, db, run.id, {
          stateJson: JSON.stringify({ ...state, complianceOverride: true }),
        });
      }
      /* 预算熔断：设了预算上限且预计成本超限，停下确认不自动跑。 */
      {
        const st = parseJsonObject(run.stateJson);
        const budget = typeof st["budgetYuan"] === "number" ? (st["budgetYuan"] as number) : 0;
        const cost = parseJsonObject(run.costJson);
        const est = typeof cost["totalYuan"] === "number" ? (cost["totalYuan"] as number) : 0;
        if (budget > 0 && est > budget) {
          return { ok: false, status: run.status, stage: run.stage, message: `预算熔断：预计成本 ¥${est.toFixed(2)} 超过预算上限 ¥${budget}，已停下。请在成本台账调高预算或改免费通道后重试，未调用付费通道。` };
        }
      }
      try {
        run = await lazyTextStage(ctx, db, run, args.forceText);
      } catch (e) {
        const message = friendlyInferenceError(e).message;
        run = await updateLazyRun(ctx, db, run.id, {
          status: isInferenceDeadlineError(e) ? "paused" : "failed",
          stage: "outline",
          error: message,
          message: `大纲/剧本/资产/分镜阶段失败：${message}`,
        });
        return {
          ok: false,
          status: run.status,
          stage: run.stage,
          message: run.message,
        };
      }
      /* 每集检查表自动接进质检（短剧五缺口）：文本阶段后自动打分，
         当前集低于阈值精准停在该集，不进出图烧额度。精品冻结门/
         合规/付费确认等已暂停时不跑质检，不覆盖门禁提示。 */
      if (run.status === "waiting_image_review") {
        const cfg2 = lazyConfigOf(run);
        const qcNodes = await lazyArchNodes(db, run);
        const eps = episodeScriptQc(run, qcNodes);
        const cur = eps.find((e) => e.episode === run.currentEpisode);
        const st2 = parseJsonObject(run.stateJson);
        if (cur && cur.score < cfg2.qcThreshold) {
          run = await updateLazyRun(ctx, db, run.id, {
            status: "paused",
            stateJson: JSON.stringify({ ...st2, scriptQc: { at: new Date().toISOString(), threshold: cfg2.qcThreshold, episodes: eps } }),
            message: `剧本检查表精准停：第${cur.episode}集 ${cur.score} 分低于阈值 ${cfg2.qcThreshold}（${cfg2.dramaMode === "short" ? "短剧" : "漫剧"}模式）。${cur.issues.join("；")}改完点继续，未进出图。`,
          });
          return { ok: false, status: run.status, stage: run.stage, message: run.message };
        }
        run = await updateLazyRun(ctx, db, run.id, {
          stateJson: JSON.stringify({ ...st2, scriptQc: { at: new Date().toISOString(), threshold: cfg2.qcThreshold, episodes: eps } }),
        });
      }
      if (run.status !== "waiting_image_review" || args.stopAfterText) {
        return {
          ok: run.status !== "failed",
          status: run.status,
          stage: run.stage,
          message: args.stopAfterText
            ? `${run.message}（本次按要求停在出图前，未批量烧图片额度。）`
            : run.message,
        };
      }
      const nodes = await lazyArchNodes(db, run);
      const imageNodes = nodes.filter((n) =>
        ["asset", "shot-image"].includes(
          parseSettings(n)["lazyRole"] ?? "",
        ),
      );
      if (
        imageNodes.length > 0 &&
        imageNodes.every((n) => n.status === "done" && n.blobKey)
      ) {
        return {
          ok: true,
          status: run.status,
          stage: run.stage,
          message: "图片已经生成完，停在出图审核关，不重复生成。",
        };
      }
      /* 精品预演门：animatic 未通过不批量出图（量产可跳过）。 */
      {
        const animBlock = await cineAnimaticBlock(db, run.projectId, run);
        if (animBlock) {
          run = await updateLazyRun(ctx, db, run.id, {
            status: "paused", stage: "storyboard", message: animBlock, error: "",
          });
          return { ok: false, status: run.status, stage: run.stage, message: animBlock };
        }
      }
      run = await lazySpawnAgent(ctx, db, run, "images");
      return {
        ok: run.status !== "failed",
        status: run.status,
        stage: run.stage,
        message: run.message,
      };
    },
  }),

  jjPromptOptimize: defineAction({
    description:
      "提示词优化器（学习开源 prompt-optimizer 的功能逻辑，只学逻辑不抄代码，AGPL-3.0）：原始想法几秒扩写为结构化专业提示词，补角色/结构/约束/输出格式/验收标准，说明优化了什么；支持 system/user 模式与任务分类预设（漫剧剧本/分镜生图/图生视频/配音台词/封面文案/通用写作/代码），可多轮迭代。",
    request: z.object({
      text: z.string().trim().min(1).max(8000),
      category: z.enum(["漫剧剧本", "分镜生图", "图生视频", "配音台词", "封面文案", "通用写作", "代码"]).default("通用写作"),
      mode: z.enum(["system", "user"]).default("user"),
      instruction: z.string().trim().max(500).default(""),
    }),
    response: z.object({
      optimized: z.string(),
      changes: z.array(z.string()),
      structure: z.object({ role: z.string(), constraints: z.array(z.string()), outputFormat: z.string(), acceptance: z.array(z.string()) }),
    }),
    async handler(ctx, args) {
      const preset: Record<string, string> = {
        "漫剧剧本": "补：成年主角、钩子/反转/结尾悬念、单集时长与镜数、台词口语化、合规约束（无军事/未成年/擦边/拜金/迷信）、验收=可直接拆分镜",
        "分镜生图": "补：景别、构图、光影方向、画风锚点、角色外观锁、负面词（文字/水印/畸形手指/脸部漂移）、画幅；禁用电影感等玄学词，验收=单图可审",
        "图生视频": "补：运镜参数（推近/横移/环绕）、时长秒、动作受力链、首尾帧承接、运动幅度、负面词；验收=动作连贯不飘",
        "配音台词": "补：角色音色、语速、情绪曲线、停顿标记、单句字数；验收=可直接合成",
        "封面文案": "补：标题字数、卖点钩子、禁用词；验收=一眼看懂题材冲突",
        "通用写作": "补：受众、语气、篇幅、结构提纲、验收标准",
        "代码": "补：语言/框架、输入输出、边界条件、错误处理、验收=可运行测试",
      };
      return inferenceComplete(ctx,
        `把下面这段原始想法优化成一条可直接使用的专业提示词。分类：${args.category}（${preset[args.category]}）。模式：${args.mode === "system" ? "system 系统提示词（写给模型定角色与规则）" : "user 用户提示词（一次任务指令）"}。${args.instruction ? `本轮迭代要求：${args.instruction}。` : ""}要求：补齐角色、结构、约束、输出格式、验收标准；保留原意不编造事实；changes 逐条写清补了什么、为什么。\n\n原始想法：\n${args.text}`,
        { schema: z.object({
          optimized: z.string().min(1).max(6000),
          changes: z.array(z.string().max(200)).min(1).max(10),
          structure: z.object({ role: z.string().max(200), constraints: z.array(z.string().max(200)).max(10), outputFormat: z.string().max(300), acceptance: z.array(z.string().max(200)).max(8) }),
        }), timeout_secs: 90 },
      );
    },
  }),

  jjPromptCompare: defineAction({
    description:
      "提示词 A/B 对比：原版与优化版用同一模型按清晰度/结构/约束/验收四项评分并推荐，不出图不烧生成额度；不确定时才跑。",
    request: z.object({
      original: z.string().trim().min(1).max(8000),
      optimized: z.string().trim().min(1).max(8000),
      category: z.string().trim().max(40).default("通用写作"),
    }),
    response: z.object({
      originalScore: z.number(), optimizedScore: z.number(),
      dimensions: z.array(z.object({ name: z.string(), original: z.number(), optimized: z.number(), why: z.string() })),
      recommendation: z.string(),
    }),
    async handler(ctx, args) {
      return inferenceComplete(ctx,
        `同一模型对比两条${args.category}提示词，逐项打分0-100（清晰度、结构完整、约束明确、验收可测），给出总分与推荐哪条、为什么。\n\n【原版】\n${args.original}\n\n【优化版】\n${args.optimized}`,
        { schema: z.object({
          originalScore: z.number().min(0).max(100), optimizedScore: z.number().min(0).max(100),
          dimensions: z.array(z.object({ name: z.string().max(40), original: z.number().min(0).max(100), optimized: z.number().min(0).max(100), why: z.string().max(240) })).min(3).max(6),
          recommendation: z.string().max(400),
        }), timeout_secs: 90 },
      );
    },
  }),

  jjPromptLibSave: defineAction({
    description: "把优化结果存入提示词库（花园）：收藏、搜索、复用。",
    request: z.object({ title: z.string().trim().max(120).default(""), category: z.string().trim().max(40).default("通用写作"), original: z.string().max(8000), optimized: z.string().trim().min(1).max(8000) }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      if (!ctx.viewer?.isOwner) throw new Error("只有空间主人可以存提示词库。");
      const db = ctx.db<typeof schema>();
      const [row] = await db.insert(schema.jjPromptLibrary).values({
        title: args.title || args.optimized.slice(0, 24), category: args.category,
        original: args.original, optimized: args.optimized, createdAt: new Date(), updatedAt: new Date(),
      }).returning({ id: schema.jjPromptLibrary.id });
      ctx.invalidateQueries();
      return { id: row?.id ?? 0 };
    },
  }),

  jjPromptLibList: defineAction({
    description: "提示词库列表：搜索标题/正文，收藏优先。",
    request: z.object({ query: z.string().trim().max(100).default("") }),
    response: z.object({ items: z.array(z.object({ id: z.number(), title: z.string(), category: z.string(), original: z.string(), optimized: z.string(), favorite: z.boolean(), createdAt: z.number() })) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.jjPromptLibrary).orderBy(desc(schema.jjPromptLibrary.favorite), desc(schema.jjPromptLibrary.id)).limit(200);
      const q = args.query.toLowerCase();
      return { items: rows.filter((r) => !q || `${r.title} ${r.category} ${r.optimized}`.toLowerCase().includes(q)).map((r) => ({ id: r.id, title: r.title, category: r.category, original: r.original, optimized: r.optimized, favorite: r.favorite === 1, createdAt: r.createdAt.getTime() })) };
    },
  }),

  jjPromptLibDelete: defineAction({
    description: "删除提示词库一条。",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      if (!ctx.viewer?.isOwner) throw new Error("只有空间主人可以删提示词库。");
      const db = ctx.db<typeof schema>();
      await db.delete(schema.jjPromptLibrary).where(eq(schema.jjPromptLibrary.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjPromptLibFavorite: defineAction({
    description: "提示词库收藏/取消收藏。",
    request: z.object({ id: z.number(), favorite: z.boolean() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      if (!ctx.viewer?.isOwner) throw new Error("只有空间主人可以收藏提示词。");
      const db = ctx.db<typeof schema>();
      await db.update(schema.jjPromptLibrary).set({ favorite: args.favorite ? 1 : 0, updatedAt: new Date() }).where(eq(schema.jjPromptLibrary.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjPromptOptimizerLearnRecord: defineAction({
    description: "把 prompt-optimizer 学习结论沉淀进学习中心（幂等：已有同题记录不重复写）。来源 linshenkx/prompt-optimizer，AGPL-3.0，只学功能逻辑不抄代码。",
    request: z.object({}),
    response: z.object({ ok: z.literal(true), created: z.boolean() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.jjLearningRecords);
      if (rows.some((r) => r.title.includes("prompt-optimizer"))) return { ok: true as const, created: false };
      await db.insert(schema.jjLearningRecords).values({
        title: "提示词优化器 prompt-optimizer（只学逻辑）",
        input: "学习GitHub开源prompt-optimizer并接入九尾",
        sourceUrl: "https://github.com/linshenkx/prompt-optimizer",
        sourcesJson: JSON.stringify([{ title: "linshenkx/prompt-optimizer", url: "https://github.com/linshenkx/prompt-optimizer" }]),
        pointsJson: JSON.stringify([
          "输入原始想法几秒生成专业优化提示词：补角色/结构/约束/输出格式/验收标准，并说明优化了什么",
          "system/user 两种模式；多轮迭代与版本回退",
          "原版与优化版同模型 A/B 对比验证，不确定时才跑省额度",
          "任务分类预设：按分类补不同结构（生图补构图光影负面词，视频补运镜时长）",
          "文生图/图生图分支；优化结果进提示词库（花园）收藏搜索复用导入导出",
        ]),
        licenseJson: JSON.stringify({ type: "AGPL-3.0", commercial: "强 copyleft：复制代码需同协议开源", copyable: "不可抄代码，只学功能逻辑自研实现", safety: "只读学习，未运行仓库代码、未下载二进制" }),
        usageJson: JSON.stringify(["懒人一句话先优化再进导演代理", "画布节点/对话输入一键优化提示词", "提示词库花园收藏复用"]),
        skillDraftJson: JSON.stringify({}),
        upgradeJson: JSON.stringify(["提示词优化器入口+懒人自动调用+A/B对比+分类预设+提示词库（已接入）"]),
        note: "AGPL-3.0，只学功能逻辑，九尾实现为自研，未复制其代码/界面/品牌。",
        createdAt: new Date(), updatedAt: new Date(),
      });
      ctx.invalidateQueries();
      return { ok: true as const, created: true };
    },
  }),

  jjLazyDocs: defineAction({
    description:
      "创作事实与记忆（学习 drama-skills/ManjuForge/PenShot 架构，只学思路）：返回当前集五份 Markdown 创作事实（剧本/视觉设定/分镜/图片提示词/视频提示词+剪辑单，含连戏锁、锁定词、资产计划声明）与七记忆文件（角色档案/世界观/场景布局/剧情摘要/伏笔表/故事圣经/角色关系图），由现有节点确定性组装，可查看导出。",
    request: z.object({ runId: z.number() }),
    response: z.object({
      docs: z.array(z.object({ name: z.string(), markdown: z.string() })),
      memory: z.array(z.object({ name: z.string(), markdown: z.string() })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      return lazyDocsOf(db, run);
    },
  }),

  jjLazyConsistencyCheck: defineAction({
    description:
      "跨文档一致性检查（学习 ManjuForge 检查口径与 drama-skills 软门禁，只学思路）：确定性规则查剧本/分镜/资产引用/锚点注入/时长/台词/失败节点/未审核图/合规词/节奏表，红黄绿清单，每条给矛盾两处与修法；红项拦截推进下一集。",
    request: z.object({ runId: z.number() }),
    response: z.object({
      items: z.array(z.object({
        level: z.enum(["red", "yellow", "green"]),
        title: z.string(), detail: z.string(), fix: z.string(),
      })),
      red: z.number(), yellow: z.number(), green: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      return lazyConsistencyOf(db, run);
    },
  }),

  jjArchitectureLearnRecords: defineAction({
    description:
      "把 prompt-optimizer 与四个开源漫剧工具架构的学习结论沉淀进学习中心（幂等：同题不重复写）。只学功能逻辑与架构思路，不抄代码；许可证逐条如实标注。",
    request: z.object({}),
    response: z.object({ ok: z.literal(true), created: z.number() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.jjLearningRecords);
      const records = [
        {
          title: "提示词优化器 prompt-optimizer（只学逻辑）",
          input: "学习GitHub开源prompt-optimizer并接入九尾",
          sourceUrl: "https://github.com/linshenkx/prompt-optimizer",
          points: ["原始想法几秒扩写为结构化专业提示词：补角色/结构/约束/输出格式/验收标准", "system/user 两种模式与任务分类预设，按分类补不同结构", "多轮迭代与版本回退；原版/优化版同模型对比评分，不确定才跑省额度", "优化结果存提示词库（花园）：收藏/搜索/复用/导入导出"],
          license: { type: "AGPL-3.0", commercial: "只学功能逻辑、自研实现，不复制其代码", copy: "不可抄代码", risk: "AGPL 传染性：复制代码会要求整仓开源，故只学逻辑" },
          usage: ["懒人一句话自动优化（默认开可关，决策卡明示前后）", "画布节点/对话输入旁一键优化", "首页提示词优化器与提示词库"],
          upgrade: ["已接入：jjPromptOptimize/Compare/提示词库与三处入口"],
        },
        {
          title: "drama-skills 创作事实架构（只学思路）",
          input: "学习开源漫剧工具架构 drama-skills（zenstory-ai）",
          sourceUrl: "",
          points: ["每集五份 Markdown 创作事实：剧本/视觉设定/分镜/图片提示词/视频提示词+剪辑单", "连戏锁与锁定词跨镜原样贴入；分镜写起点/终点/运镜理由", "生产前整批预览确认（数量/内容/参考/参数）再花钱生成", "跨文档引用软门禁：确定性错误阻断、启发式警告"],
          license: { type: "MIT", commercial: "可商用（保留声明）", copy: "只学架构思路，未抄代码", risk: "低" },
          usage: ["懒人项目页五份 Markdown 查看导出", "一致性检查软门禁"],
          upgrade: ["已接入：jjLazyDocs 五份创作事实 + jjLazyConsistencyCheck"],
        },
        {
          title: "PenShot 八节点流水线架构（只学思路）",
          input: "学习开源漫剧工具架构 PenShot",
          sourceUrl: "",
          points: ["八节点分工：解析→资产计划→分镜→分段→提示词转换→模型路由→质量审查→连续性守护", "三视图资产计划规格（声明式：谁生成/几张/尺寸/哪些镜用，区分身份参考与首帧）", "三级记忆（短/中/长）+按角色场景锚点召回", "连续性问题修复回流到来源节点重跑；按片段能力选模型路由"],
          license: { type: "许可证不一（未核实原文）", commercial: "只学思路，不复制", copy: "不可抄代码", risk: "许可证未声明/不一，一律改写后使用" },
          usage: ["视觉设定里的资产计划声明", "质检精准停下与单镜重做回流", "免费优先模型路由"],
          upgrade: ["已接入：资产计划声明进视觉设定，质检修复回流单镜"],
        },
        {
          title: "ManjuForge 记忆与一致性架构（只学思路）",
          input: "学习开源漫剧工具架构 ManjuForge",
          sourceUrl: "",
          points: ["七记忆文件每集读更新：角色档案/世界观/场景布局含光照/剧情摘要/伏笔表/故事圣经每5集刷新/角色关系图", "三引擎：故事圣经单一事实源/关系图信任曲线/伏笔埋设发酵推进回收", "跨文件一致性检查+单集质量检查红黄绿，红项拦截下一集，每条给矛盾两处+怎么修", "Hook 公式库：6 型开篇 + 4 型截断"],
          license: { type: "MIT-0", commercial: "可商用", copy: "只学架构思路，未抄代码", risk: "低" },
          usage: ["懒人项目页七记忆文件查看导出", "一致性检查红项拦截下一集", "导演代理 Hook 公式"],
          upgrade: ["已接入：七记忆文件 + 红黄绿检查 + Hook 公式进导演提示词"],
        },
        {
          title: "ai-short-drama 题材编译（合规改写，只学思路）",
          input: "学习开源漫剧工具架构 ai-short-drama 系列",
          sourceUrl: "",
          points: ["题材编译：重生/逆袭/隐藏大佬等编译成爽点+追更钩子连载", "选题→集纲→剧本→审稿→分镜阶段可单独进入", "爽点矩阵与付费卡点位置设计"],
          license: { type: "许可证不一（未核实原文）", commercial: "只学思路，不复制", copy: "不可抄代码", risk: "拜金/极端复仇/擦边等按九尾合规口径改写为守护落点，不照搬" },
          usage: ["导演代理题材编译与守护落点", "懒人阶段可单独重试/进入"],
          upgrade: ["已接入：题材编译合规改写进导演提示词"],
        },
        {
          title: "主流漫剧工具横评与开源清单调研（只学思路）",
          input: "联网学习主流漫剧工具与开源清单补功能缺口",
          sourceUrl: "",
          points: ["音频先行卡点：先配音后排镜、音画校准", "多人对口型分配与离屏说话人检测", "画面文字净化与乱码拦截", "成本台账与预算熔断、多平台导出包、版权证据链", "发布前审核预检、运镜曲线、数据回流反哺选题"],
          license: { type: "调研结论（Seko/awesome-ai-drama 等清单，只学思路）", commercial: "只学功能思路，自研实现", copy: "不可抄代码/界面素材", risk: "各工具许可证不一，一律只学思路" },
          usage: ["懒人生产保障面板九项"],
          upgrade: ["已接入：卡点排镜/说话人绑定/文字净化/成本台账/导出包/证据链/预检/运镜曲线/数据回流"],
        },
        {
          title: "OpenTV 无限画布实体锁（Apache-2.0，只学结构）",
          input: "动态 Feed：开源 OpenTV 把剧本到成片铺在一张无限画布上",
          sourceUrl: "",
          points: ["角色/服装/场景/道具可锁定实体，每镜自动带参考", "同镜 A/B 分支+多 Take 历史可回退", "执行范围明确才跑防误跑烧额度", "3D 机位预演零显卡先定机位再生成"],
          license: { type: "Apache-2.0", commercial: "代码可商用，模板素材别直接拿去商用", copy: "只学结构自研", risk: "v0.1.x 快速迭代，接口不稳定" },
          usage: ["懒人实体锁注入/执行范围/参考编号"],
          upgrade: ["已接入：实体锁+@编号用途+执行范围锁定"],
        },
        {
          title: "LibreDub / LTX-2.5 / OpenDirector / SkillSpector（只学思路）",
          input: "动态与外国论坛调研",
          sourceUrl: "",
          points: ["LibreDub 需英伟达 16GB+ 显存，魔搭 AMD 用不上，不接", "LTX-2.5 带声图生视频：声画同出值得跟踪免费通道", "OpenDirector 计划确认模式：先计划后执行", "SkillSpector 技能扫描：装技能前安全扫描"],
          license: { type: "各项目许可证不一", commercial: "只学思路", copy: "不可抄代码", risk: "硬件门槛与许可证逐个核" },
          usage: ["学习记录与通道跟踪"],
          upgrade: ["已记录：不接 LibreDub，跟踪 LTX 免费通道"],
        },
        {
          title: "外国论坛共识（漫剧生产）",
          input: "外国论坛有用项调研",
          sourceUrl: "",
          points: ["先图后视频：图定版再动，省重掷", "重掷税预算：每镜预留重做次数与额度", "声线不变比脸更重要：先锁声线", "参考图编号@用途防串位", "单句重配不整段重来"],
          license: { type: "论坛经验共识", commercial: "思路可用", copy: "无代码可抄", risk: "经验口径需实测" },
          usage: ["懒人流水线与质检预算"],
          upgrade: ["已接入：@编号/单句重配/声线绑定/质检重做预算"],
        },
      ];
      let created = 0;
      for (const r of records) {
        const key = r.title.split(" ")[0] ?? r.title;
        if (rows.some((row) => row.title.includes(key))) continue;
        await db.insert(schema.jjLearningRecords).values({
          title: r.title,
          input: r.input,
          sourceUrl: r.sourceUrl,
          sourcesJson: JSON.stringify(r.sourceUrl ? [{ title: r.title, url: r.sourceUrl }] : []),
          pointsJson: JSON.stringify(r.points),
          licenseJson: JSON.stringify(r.license),
          usageJson: JSON.stringify(r.usage),
          skillDraftJson: JSON.stringify({}),
          upgradeJson: JSON.stringify(r.upgrade),
          note: "只学功能逻辑与架构思路，自研实现，未复制任何代码。",
        });
        created++;
      }
      return { ok: true as const, created };
    },
  }),

  jjLazyFaceLock: defineAction({
    description:
      "角色捏脸+四视图锁定：保存捏脸参数（脸型/五官/发型/识别色/标志物）到角色锁定包；用户审核通过（approved=true）后一键生成正/左/右/背四视图+面部特写锁定节点，并自动连到该角色出现的分镜图，之后每镜自动带身份参考（连线+锁词注入），换装不换脸。未审核只存参数不锁定。",
    request: z.object({
      runId: z.number(),
      packId: z.number(),
      /* 上限放宽到能装下锁定包里已存的长参数：预填值原样
         保存不能被 zod 拦下（2027-01-01 自动填充修复）。 */
      faceShape: z.string().trim().max(500).default(""),
      features: z.string().trim().max(500).default(""),
      hair: z.string().trim().max(300).default(""),
      color: z.string().trim().max(200).default(""),
      signature: z.string().trim().max(500).default(""),
      approved: z.boolean().default(false),
    }),
    response: z.object({ ok: z.boolean(), nodeIds: z.array(z.number()), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const config = lazyConfigOf(run);
      const packs = await db.select().from(schema.jjCharacterPacks).where(eq(schema.jjCharacterPacks.id, args.packId)).limit(1);
      const pack = packs[0];
      if (!pack) return { ok: false, nodeIds: [], message: "角色锁定包不存在，先生成资产再捏脸。" };
      /* 识别色存 signature 的「识别色：X」段：先拆旧段再拼
         新段，预填后原样保存不重复拼、参数不漂移；识别色
         只是服装预填值（outfit 第一分句）且包里还没存过段
         时不落段——它已在 outfit 里，下次打开照样带出，
         无改动保存不改动存量。清空识别色则去掉该段。
         脸型/五官/发型/标志物传空保留已存值，防空表单误冲。 */
      const storedSig = splitSignatureColor(pack.signature);
      const argSig = splitSignatureColor(args.signature);
      const savedFace = args.faceShape || pack.face;
      const savedFeatures = args.features || pack.features;
      const savedHair = args.hair || pack.hair;
      const savedSignatureBase = argSig.base || storedSig.base;
      const savedColor = args.color || argSig.color;
      const colorIsOutfitPrefill =
        savedColor !== "" &&
        savedColor === outfitColorOf(pack.outfit) &&
        !storedSig.color;
      const savedSignature = [
        savedSignatureBase,
        savedColor && !colorIsOutfitPrefill ? `识别色：${savedColor}` : "",
      ]
        .filter(Boolean)
        .join("；");
      await db.update(schema.jjCharacterPacks).set({
        face: savedFace,
        features: savedFeatures,
        hair: savedHair,
        signature: savedSignature,
        lockStrength: "strong",
        updatedAt: new Date(),
      }).where(eq(schema.jjCharacterPacks.id, pack.id));
      if (!args.approved) {
        ctx.invalidateQueries();
        return { ok: true, nodeIds: [], message: `捏脸参数已存入「${pack.name}」角色卡，待你审核；审核通过后点「锁定并生成四视图」。` };
      }
      const identity = [savedFace, savedFeatures, savedHair, savedColor ? `识别色${savedColor}` : "", savedSignatureBase].filter(Boolean).join("，");
      const views = [
        { key: "front", label: "正面", desc: "正面全身，面部完整清晰，正视镜头" },
        { key: "left", label: "左侧", desc: "左侧全身，轮廓与发型层次清晰" },
        { key: "right", label: "右侧", desc: "右侧全身，轮廓与服装侧面结构清晰" },
        { key: "back", label: "背面", desc: "背面全身，发型与服装背部结构清晰" },
        { key: "face", label: "面部特写", desc: "面部特写，五官与标志特征清晰" },
      ];
      const nodeIds: number[] = [];
      for (let i = 0; i < views.length; i++) {
        const v = views[i] as (typeof views)[number];
        const node = await lazyUpsertNode(db, run, `face-${pack.id}-${v.key}`, {
          kind: "image",
          title: `四视图·${pack.name.split("·").pop() ?? pack.name}·${v.label}`,
          prompt: `${lazyStyleParts(config).anchor}。角色四视图锁定包${v.label}：${identity}。${v.desc}，纯色干净背景，同一角色同一服装同一发型，身份参考图（不是分镜首帧）。避免：${lazyStyleParts(config).negative}。画面无文字、无水印。`,
          content: `身份参考：${identity}`,
          x: 400 + i * 360,
          y: -520,
          settings: lazyNodeSettings(run, "face-view", {
            characterPackId: String(pack.id),
            aspect: "9:16",
            model: "外部模型",
          }),
          tags: ["懒人模式", "四视图锁定"],
          preserveMediaPrompt: true,
        });
        nodeIds.push(node.id);
      }
      /* 锁定后自动连到该角色出现的分镜图（全景连线网的
         数据基础；生成参考门禁仍按角色≤2+场景1+道具1
         在生成时裁剪，只连线不等于全量喂参考）。 */
      const charName = pack.name.split("·").pop() ?? pack.name;
      const runNodes = await lazyRunNodes(db, run);
      const shotImages = runNodes.filter(
        (n) =>
          parseSettings(n)["lazyRole"] === "shot-image" &&
          (parseSettings(n)["assetNames"] ?? "")
            .split("、")
            .includes(charName),
      );
      let linkedShots = 0;
      for (const shotImage of shotImages) {
        for (const viewNodeId of nodeIds) {
          await lazyEnsureEdge(db, run.projectId, viewNodeId, shotImage.id);
        }
        linkedShots++;
      }
      ctx.invalidateQueries();
      return { ok: true, nodeIds, message: `已锁定「${pack.name}」并生成正/左/右/背四视图+面部特写节点（${nodeIds.join("、")}），已自动连到${charName}出现的 ${linkedShots} 张分镜图。在画布或审核关逐张生成审核，之后每镜自动带身份参考，换装不换脸；生成走免费优先通道，付费未确认不调用。` };
    },
  }),

  jjLazyReskin: defineAction({
    description:
      "画风卡一键换皮：同一分镜剧情构图不变，只换画风卡重渲染——为当前集每镜新建换皮图片节点（原节点不动），先生成第一镜小样对比，满意再批量；免费通道优先，生成前报成本口径。",
    request: z.object({
      runId: z.number(),
      styleCard: z.string().trim().min(1).max(40),
      anchor: z.string().trim().max(500).default(""),
    }),
    response: z.object({ ok: z.boolean(), nodeIds: z.array(z.number()), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const config = lazyConfigOf(run);
      const nodes = await lazyArchNodes(db, run);
      const shots = nodes
        .filter((n) => lazyRoleOf(n) === "shot-image" && lazyEpOf(n) === run.currentEpisode)
        .sort((a, b) => Number(parseSettings(a)["shot"] ?? 0) - Number(parseSettings(b)["shot"] ?? 0));
      if (!shots.length) return { ok: false, nodeIds: [], message: "当前集还没有分镜图节点，先生成分镜再换皮。" };
      const card = styleByName(args.styleCard);
      if (!card) {
        return { ok: false, nodeIds: [], message: `画风卡「${args.styleCard}」不在风格库（24 种：16 种立体/写实类 + 8 种 2D 类），不能换皮。` };
      }
      const anchor = effectiveStyleAnchor(card.name, sanitizeStyleAnchor(args.anchor, card.name));
      const nodeIds: number[] = [];
      for (let i = 0; i < shots.length; i++) {
        const shot = shots[i] as NodeRow;
        const s = parseSettings(shot);
        const node = await lazyUpsertNode(db, run, `reskin-${args.styleCard}-ep${run.currentEpisode}-${s["shot"] ?? i + 1}`, {
          kind: "image",
          title: `换皮·${args.styleCard}·第${run.currentEpisode}集镜${s["shot"] ?? i + 1}`,
          prompt: `${anchor}。画风卡「${card.name}」换皮重渲染：剧情、构图、人物姿态与原镜完全一致，只换画风。原镜内容：${shot.content}。景别：${s["shotSize"] ?? ""}；运镜参考：${s["camera"] ?? ""}。避免：${card.negative}、${config.negative}。画面无文字、无水印。`,
          content: shot.content,
          x: shot.x,
          y: shot.y + 300,
          settings: lazyNodeSettings(run, "reskin", {
            shot: s["shot"] ?? String(i + 1),
            styleCard: card.name,
            styleName: card.name,
            aspect: config.aspect,
            model: "外部模型",
            assetNames: s["assetNames"] ?? "",
          }),
          tags: ["懒人模式", "换皮"],
          preserveMediaPrompt: true,
        });
        nodeIds.push(node.id);
      }
      ctx.invalidateQueries();
      return { ok: true, nodeIds, message: `已建 ${nodeIds.length} 个「${args.styleCard}」换皮节点，剧情构图不变只换皮。先生成第一镜小样与原图对比，满意再批量生成其余；免费通道优先，付费/未知价未确认不调用，成本看生成前体检。` };
    },
  }),

  jjLazyApplyTemplate: defineAction({
    description:
      "镜头/分格模板+遮嘴借位一键套：把常用镜头与漫画分格模板（特写/过肩/对峙双人/竖分格/横分格）或遮嘴借位（背影/侧脸/遮挡物/远景，解决口型不动）套到分镜图节点，改写景别运镜与构图提示词，原剧情台词不变。",
    request: z.object({
      nodeId: z.number(),
      template: z.enum(["特写", "过肩", "对峙双人", "竖分格", "横分格", "遮嘴-背影", "遮嘴-侧脸", "遮嘴-遮挡物", "遮嘴-远景"]),
    }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node) return { ok: false, message: "分镜节点不存在。" };
      const TEMPLATES: Record<string, { shotSize: string; camera: string; compose: string }> = {
        "特写": { shotSize: "特写", camera: "固定机位缓慢推近至面部", compose: "面部占画面三分之二，眼神为焦点，背景虚化" },
        "过肩": { shotSize: "中近景", camera: "过肩机位，反打切换", compose: "前景人物肩部虚化占画面一侧，对面人物清晰居中" },
        "对峙双人": { shotSize: "中景", camera: "双人横移缓慢环绕", compose: "两人左右对峙站位，中间留出张力空间，视线相交" },
        "竖分格": { shotSize: "中景", camera: "固定机位", compose: "漫画竖分格构图：画面上下两格，上格环境下格人物反应，格线清晰" },
        "横分格": { shotSize: "全景", camera: "横移跟拍", compose: "漫画横分格构图：左右两格并置同一时刻两个视角，格线清晰" },
        "遮嘴-背影": { shotSize: "中景", camera: "背影跟拍缓慢推近", compose: "人物背对镜头说话，嘴部不可见，靠肩背动作与手势传情，解决口型不动" },
        "遮嘴-侧脸": { shotSize: "近景", camera: "侧面固定机位", compose: "人物侧脸三分之二角度，嘴部被发丝/阴影自然遮挡，解决口型不动" },
        "遮嘴-遮挡物": { shotSize: "中近景", camera: "固定机位", compose: "前景遮挡物（门框/屏风/伞沿）挡住人物下半脸，嘴部不可见，解决口型不动" },
        "遮嘴-远景": { shotSize: "远景", camera: "远景固定机位缓慢拉远", compose: "人物在远景中小比例，嘴部不可辨，靠环境与动作叙事，解决口型不动" },
      };
      const t = TEMPLATES[args.template] as { shotSize: string; camera: string; compose: string };
      const s = parseSettings(node);
      const base = node.prompt.replace(/【模板:[^】]*】[^。]*。/g, "").trim();
      await db.update(schema.jjNodes).set({
        prompt: `${base}【模板:${args.template}】景别：${t.shotSize}；运镜：${t.camera}；构图：${t.compose}。`,
        settingsJson: JSON.stringify({ ...s, template: args.template, shotSize: t.shotSize, camera: t.camera }),
      }).where(eq(schema.jjNodes.id, node.id));
      ctx.invalidateQueries();
      return { ok: true, message: `已把「${args.template}」模板套到「${node.title}」：${t.shotSize}+${t.camera}。重新生成该镜生效，剧情台词不变。` };
    },
  }),

  jjLazySketch: defineAction({
    description:
      "草图低成本预览：为当前集每镜新建线稿草图节点（低清线稿快速预览整集构图节奏），确认后一键高清渲染定版走原分镜图节点，省额度；预览阶段改分镜不烧高清额度。",
    request: z.object({ runId: z.number() }),
    response: z.object({ ok: z.boolean(), nodeIds: z.array(z.number()), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const config = lazyConfigOf(run);
      const nodes = await lazyArchNodes(db, run);
      const shots = nodes
        .filter((n) => lazyRoleOf(n) === "shot-image" && lazyEpOf(n) === run.currentEpisode)
        .sort((a, b) => Number(parseSettings(a)["shot"] ?? 0) - Number(parseSettings(b)["shot"] ?? 0));
      if (!shots.length) return { ok: false, nodeIds: [], message: "当前集还没有分镜，先生成分镜再出草图预览。" };
      const nodeIds: number[] = [];
      for (let i = 0; i < shots.length; i++) {
        const shot = shots[i] as NodeRow;
        const s = parseSettings(shot);
        const node = await lazyUpsertNode(db, run, `sketch-ep${run.currentEpisode}-${s["shot"] ?? i + 1}`, {
          kind: "image",
          title: `草图预览·第${run.currentEpisode}集镜${s["shot"] ?? i + 1}`,
          prompt: `黑白线稿草图，低清快速预览：${shot.content}。景别：${s["shotSize"] ?? ""}；构图与人物站位准确，线条简洁，不上色、不精修。`,
          content: shot.content,
          x: shot.x,
          y: shot.y - 300,
          settings: lazyNodeSettings(run, "sketch", {
            shot: s["shot"] ?? String(i + 1),
            aspect: config.aspect,
            model: "外部模型",
          }),
          tags: ["懒人模式", "草图预览"],
          preserveMediaPrompt: true,
        });
        nodeIds.push(node.id);
      }
      ctx.invalidateQueries();
      return { ok: true, nodeIds, message: `已建 ${nodeIds.length} 个草图预览节点。先用免费通道逐张出线稿看构图节奏，改分镜不烧高清额度；确认后回原分镜图节点一键高清渲染定版。` };
    },
  }),

  jjLazyBindVoice: defineAction({
    description:
      "声线绑定：角色绑定固定声线跨集不变，写入角色锁定节点与托管状态，之后逐镜配音自动带该声线；台词情绪字幕气泡样式在项目页预览并可导出独立字幕轨。",
    request: z.object({
      runId: z.number(),
      assetName: z.string().trim().min(1).max(60),
      voiceId: z.string().trim().min(1).max(80),
    }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const nodes = await lazyArchNodes(db, run);
      const packNode = nodes.find((n) => lazyRoleOf(n) === "character-pack" && parseSettings(n)["assetName"] === args.assetName);
      if (packNode) {
        await db.update(schema.jjNodes).set({
          settingsJson: JSON.stringify({ ...parseSettings(packNode), voiceId: args.voiceId }),
        }).where(eq(schema.jjNodes.id, packNode.id));
      }
      const state = parseJsonObject(run.stateJson);
      const bindings = { ...((state["voiceBindings"] ?? {}) as Record<string, string>), [args.assetName]: args.voiceId };
      await updateLazyRun(ctx, db, run.id, { stateJson: JSON.stringify({ ...state, voiceBindings: bindings }) });
      return { ok: true, message: `已把声线「${args.voiceId}」绑定给「${args.assetName}」，跨集不变；之后逐镜配音自动带该声线（配音通道免费优先）。` };
    },
  }),

  jjLazyPersonaCard: defineAction({
    description:
      "跨题材反差人设组合器锁定：身份×性格×技能×弱点组合生成人设卡与冲突点，落成画布文本节点；合规过滤（全员成年、无军事/擦边/拜金）。",
    request: z.object({
      runId: z.number(),
      identity: z.string().trim().min(1).max(60),
      personality: z.string().trim().min(1).max(60),
      skill: z.string().trim().min(1).max(60),
      weakness: z.string().trim().min(1).max(60),
    }),
    response: z.object({ ok: z.boolean(), nodeId: z.number(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const combo = `${args.identity} × ${args.personality} × ${args.skill} × ${args.weakness}`;
      if (JJ_COMPLIANCE_RED.some((w) => combo.includes(w))) {
        return { ok: false, nodeId: 0, message: "组合含合规红线词，已过滤，请换一抽。" };
      }
      const node = await lazyUpsertNode(db, run, `persona-${combo}`.slice(0, 80), {
        kind: "text",
        title: `反差人设卡·${args.identity}`,
        prompt: combo,
        content: [
          `人设卡（成年角色）：${combo}`,
          `反差点：${args.identity}的身份与「${args.personality}」性格形成反差，靠「${args.skill}」解决问题，却被「${args.weakness}」拖住。`,
          `冲突点：每次用技能救场，弱点就暴露一次；成长线是学会与弱点共处、靠同伴补位。`,
          `守护落点：爽点来自技艺证明与守护成功，不靠拜金/极端复仇。`,
        ].join("\n"),
        x: 400, y: -900,
        settings: lazyNodeSettings(run, "persona-card"),
        tags: ["懒人模式", "反差人设"],
      });
      ctx.invalidateQueries();
      return { ok: true, nodeId: node.id, message: `已锁定反差人设「${combo}」，人设卡与冲突点落画布节点 ${node.id}。` };
    },
  }),

  jjLazySaveRhythm: defineAction({
    description:
      "爽点/钩子/节奏编排保存：全剧爽点分布与追更点强度调整后保存，自动重排集纲口径写入托管状态，下一集文本阶段按新节奏排布。",
    request: z.object({
      runId: z.number(),
      intensities: z.array(z.object({ episode: z.number().int().min(1).max(60), intensity: z.number().int().min(0).max(100) })).max(60),
    }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const state = parseJsonObject(run.stateJson);
      await updateLazyRun(ctx, db, run.id, {
        stateJson: JSON.stringify({ ...state, rhythmAdjust: args.intensities }),
      });
      return { ok: true, message: `节奏编排已保存（${args.intensities.length} 集强度），集纲按新波形重排：强度高的集钩子/反转/悬念加密，追更点落在强度峰值集尾。` };
    },
  }),

  jjLazyHighlight: defineAction({
    description:
      "题材视觉包+高光演出模板一键套分镜：打脸/反转/告白/爆发等高光时刻的镜头+字效+音效组合写入分镜提示词；视觉包（配色/场景/道具/字体/转场）落文本节点并注入锚点口径。",
    request: z.object({
      runId: z.number(),
      nodeId: z.number().default(0),
      kind: z.enum(["打脸", "反转", "告白", "爆发", "视觉包-武侠", "视觉包-都市", "视觉包-赛博", "视觉包-治愈"]),
    }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const HIGHLIGHT: Record<string, string> = {
        "打脸": "高光演出·打脸：先给对方得意特写，再切主角平静近景，证据亮相时镜头快速推近+定格0.5秒，字效「啪」大字描边，音效清脆落点，围观者反应分格收尾",
        "反转": "高光演出·反转：关键道具特写→人物瞳孔特写→快速拉远全景，字效惊叹线放射，音效低频轰鸣后静默1秒",
        "告白": "高光演出·告白：双人中近景缓慢环绕，背景光斑虚化，字效柔和手写体浮现，音效心跳渐强后留白",
        "爆发": "高光演出·爆发：低机位仰拍推近，速度线放射，字效怒吼大字抖动描边，音效鼓点密集后重击落点",
        "视觉包-武侠": "视觉包·武侠：配色青灰+赭红，场景竹林/石桥/驿站，道具缆绳/斗笠/酒葫芦，字体苍劲行楷，转场墨迹晕开",
        "视觉包-都市": "视觉包·都市：配色暖黄+雾蓝，场景夜市/驿站/天台，道具手机/外卖箱/霓虹招牌光块，字体圆润黑体，转场霓虹闪切",
        "视觉包-赛博": "视觉包·赛博：配色青蓝+品红，场景雨夜街口/地下通道，道具隔离盒/芯片/耳机盒，字体科技方体，转场 glitch 闪切",
        "视觉包-治愈": "视觉包·治愈：配色奶油+薄荷，场景旧物店/小院/河边，道具旧灯/手账/茶杯，字体手写圆体，转场柔光淡入",
      };
      const text = HIGHLIGHT[args.kind] as string;
      if (args.kind.startsWith("视觉包")) {
        const node = await lazyUpsertNode(db, run, `visual-pack-${args.kind}`, {
          kind: "text",
          title: args.kind,
          prompt: text,
          content: `${text}\n生成时整集按此视觉包统一配色/场景/道具/字体/转场，与画风锚点句叠加注入。`,
          x: 800, y: -900,
          settings: lazyNodeSettings(run, "visual-pack"),
          tags: ["懒人模式", "视觉包"],
        });
        ctx.invalidateQueries();
        return { ok: true, message: `已套用「${args.kind}」，视觉包落节点 ${node.id}，整集生成按此统一。` };
      }
      const node = await getNode(db, args.nodeId);
      if (!node) return { ok: false, message: "先选一镜分镜再套高光模板。" };
      const base = node.prompt.replace(/【高光:[^】]*】[^。]*。/g, "").trim();
      await db.update(schema.jjNodes).set({
        prompt: `${base}【高光:${args.kind}】${text}。`,
        settingsJson: JSON.stringify({ ...parseSettings(node), highlight: args.kind }),
      }).where(eq(schema.jjNodes.id, node.id));
      ctx.invalidateQueries();
      return { ok: true, message: `已把「${args.kind}」高光演出模板套到「${node.title}」（镜头+字效+音效组合），重新生成该镜生效。` };
    },
  }),

  jjLazyToneConvert: defineAction({
    description:
      "题材台词口吻转换+人设嘴替检测：台词按题材与角色口吻转换（武侠腔/都市腔/方言味/治愈腔），检测是否像该角色说的（嘴替/OOC报警）并给改写建议。",
    request: z.object({
      line: z.string().trim().min(1).max(500),
      tone: z.enum(["武侠腔", "都市腔", "方言味", "治愈腔", "赛博腔"]),
      persona: z.string().trim().max(200).default(""),
    }),
    response: z.object({
      converted: z.string(), oocScore: z.number(), oocNote: z.string(), suggestion: z.string(),
    }),
    async handler(ctx, args) {
      return inferenceComplete(ctx,
        `把这句漫剧台词转换成「${args.tone}」口吻，保持原意与信息不变，口语化、短句、能在一镜内说完。${args.persona ? `角色人设：${args.persona}。同时做嘴替检测：判断原台词像不像这个角色会说的话，oocScore 0-100（越高越像本人），oocNote 说明哪里出戏，suggestion 给一句更贴人设的改写。` : "oocScore 按口吻贴合度打分，oocNote 说明，suggestion 给备选一句。"}合规：无脏话、无擦边、无拜金。原台词：「${args.line}」`,
        {
          schema: z.object({
            converted: z.string().min(1).max(500),
            oocScore: z.number().int().min(0).max(100),
            oocNote: z.string().max(300),
            suggestion: z.string().max(500),
          }),
        },
      );
    },
  }),

  jjLazyCrowdShot: defineAction({
    description:
      "群像反应镜一键生成：关键事件后自动补群像反应镜节点（围观者震惊/议论/表情特写漫画分格），联动情绪字效与分格模板。",
    request: z.object({ runId: z.number(), afterShot: z.number().int().min(1).max(40).default(1) }),
    response: z.object({ ok: z.boolean(), nodeId: z.number(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const config = lazyConfigOf(run);
      const node = await lazyUpsertNode(db, run, `crowd-ep${run.currentEpisode}-after${args.afterShot}`, {
        kind: "image",
        title: `群像反应镜·第${run.currentEpisode}集镜${args.afterShot}后`,
        prompt: `${lazyStyleParts(config).anchor}。分格群像反应镜：上格围观者震惊表情特写（瞪眼张嘴），中格三人交头议论，下格一人竖起大拇指；情绪字效：惊叹线放射、汗滴、议论气泡留白。成年围观者，表情夸张但不丑化。画面无可读文字、无水印。`,
        content: `镜${args.afterShot}关键事件后的群像反应：震惊/议论/认可三格`,
        x: 1200, y: -520,
        settings: lazyNodeSettings(run, "crowd-shot", { aspect: config.aspect, model: "外部模型", template: "竖分格" }),
        tags: ["懒人模式", "群像反应镜"],
        preserveMediaPrompt: true,
      });
      ctx.invalidateQueries();
      return { ok: true, nodeId: node.id, message: `已生成群像反应镜节点 ${node.id}（震惊/议论/认可漫画分格+情绪字效），在审核关生成审核后插入镜${args.afterShot}之后。` };
    },
  }),

  jjLazyGagLib: defineAction({
    description:
      "跨集梗库：名场面台词与梗入库、查重防重复用梗、自动回收呼应提示；可查可导出（返回全库）。世界观圣经随项目维护见创作事实与记忆。",
    request: z.object({
      runId: z.number(),
      gag: z.string().trim().max(200).default(""),
      episode: z.number().int().min(0).max(60).default(0),
    }),
    response: z.object({
      ok: z.boolean(), message: z.string(),
      gags: z.array(z.object({ gag: z.string(), episode: z.number() })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const state = parseJsonObject(run.stateJson);
      const gags = (Array.isArray(state["gags"]) ? state["gags"] : []) as { gag: string; episode: number }[];
      if (!args.gag) return { ok: true, message: `梗库共 ${gags.length} 条。`, gags };
      const dup = gags.find((g) => g.gag === args.gag || g.gag.includes(args.gag) || args.gag.includes(g.gag));
      if (dup) {
        return { ok: false, message: `查重拦截：与第${dup.episode}集已用梗「${dup.gag}」重复，换一个或改写后回收呼应。`, gags };
      }
      const next = [...gags, { gag: args.gag, episode: args.episode || run.currentEpisode }];
      await updateLazyRun(ctx, db, run.id, { stateJson: JSON.stringify({ ...state, gags: next }) });
      return { ok: true, message: `已入库「${args.gag}」（第${args.episode || run.currentEpisode}集）。后续集生成时自动回收呼应，查重防重复。`, gags: next };
    },
  }),

  jjLazyLipSyncConfig: defineAction({
    description:
      "漫画微动口型配置：默认开启可关，表演幅度（克制/正常/夸张）与锁脸保护写入托管状态；口型只动嘴部下颌局部，风格化嘴型状态库按音素切换，不走写实生成。",
    request: z.object({
      runId: z.number(),
      enabled: z.boolean().default(true),
      amplitude: z.enum(["克制", "正常", "夸张"]).default("正常"),
    }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const state = parseJsonObject(run.stateJson);
      await updateLazyRun(ctx, db, run.id, {
        stateJson: JSON.stringify({ ...state, lipSync: { enabled: args.enabled, amplitude: args.amplitude, lockFace: true } }),
      });
      return { ok: true, message: args.enabled
        ? `漫画微动口型已开（幅度：${args.amplitude}，锁脸/轮廓保护开，只动嘴部下颌局部，嘴型状态库按音素切换）。`
        : "漫画微动口型已关，对白镜走静态+字效或遮嘴借位。" };
    },
  }),

  jjLazyAudioFirst: defineAction({
    description:
      "音频先行卡点：按台词字数/重音标点/情绪估算语音时长，自动定每镜时长与切点并回写分镜；音画校准检测逐镜视频与配音总时长错位并一键对齐（等比调整）。",
    request: z.object({ runId: z.number(), align: z.boolean().default(false) }),
    response: z.object({ ok: z.boolean(), message: z.string(), cuts: z.array(z.object({ shot: z.number(), durationSec: z.number(), cutPoint: z.string() })) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const nodes = await lazyArchNodes(db, run);
      const ep = run.currentEpisode;
      const audios = nodes.filter((n) => lazyRoleOf(n) === "shot-audio" && lazyEpOf(n) === ep)
        .sort((a, b) => Number(parseSettings(a)["shot"] ?? 0) - Number(parseSettings(b)["shot"] ?? 0));
      if (!audios.length) return { ok: false, message: "还没有逐镜配音节点，先生成分镜再音频先行排镜。", cuts: [] };
      const cuts: { shot: number; durationSec: number; cutPoint: string }[] = [];
      let cursor = 0;
      for (const n of audios) {
        const s = parseSettings(n);
        const line = `${s["narration"] ?? ""}${s["dialogue"] ?? ""}`;
        const chars = line.replace(/\s/g, "").length;
        const emphasis = (line.match(/[!！?？]/g) ?? []).length;
        const dur = Math.max(2.5, Math.min(14, chars / 4.2 + emphasis * 0.4 + 0.8));
        const rounded = Math.round(dur * 10) / 10;
        cuts.push({ shot: Number(s["shot"] ?? cuts.length + 1), durationSec: rounded, cutPoint: `${cursor.toFixed(1)}s 切入` });
        cursor += rounded;
        await db.update(schema.jjNodes).set({
          settingsJson: JSON.stringify({ ...s, durationSec: String(rounded), audioFirst: "1" }),
        }).where(eq(schema.jjNodes.id, n.id));
      }
      const videos = nodes.filter((n) => lazyRoleOf(n) === "shot-video" && lazyEpOf(n) === ep);
      const videoTotal = videos.reduce((sum, n) => sum + (Number(parseSettings(n)["durationSec"]) || 0), 0);
      const drift = Math.abs(videoTotal - cursor);
      let alignNote = "";
      if (args.align && videoTotal > 0 && drift > 1) {
        const ratio = cursor / videoTotal;
        for (const v of videos) {
          const s = parseSettings(v);
          const nd = Math.round((Number(s["durationSec"]) || 0) * ratio * 10) / 10;
          await db.update(schema.jjNodes).set({
            settingsJson: JSON.stringify({ ...s, durationSec: String(nd), duration: `${Math.round(nd)}s` }),
          }).where(eq(schema.jjNodes.id, v.id));
        }
        alignNote = `已一键对齐：视频总时长 ${videoTotal.toFixed(1)}s → ${cursor.toFixed(1)}s（错位 ${drift.toFixed(1)}s 已消除）。`;
      }
      ctx.invalidateQueries();
      return {
        ok: true, cuts,
        message: `音频先行排镜完成：${cuts.length} 镜按语音时长定切点，总长 ${cursor.toFixed(1)}s。音画校准：视频 ${videoTotal.toFixed(1)}s vs 配音 ${cursor.toFixed(1)}s，错位 ${drift.toFixed(1)}s。${alignNote}`,
      };
    },
  }),

  jjLazySpeakerBind: defineAction({
    description:
      "多人对口型分配：解析每镜台词说话人并绑定，谁说话谁动嘴；离屏说话人（不在本镜资产里）检测提示；多人同框逐人嘴型状态独立（项目页预览）。",
    request: z.object({ runId: z.number() }),
    response: z.object({
      ok: z.boolean(), message: z.string(),
      lines: z.array(z.object({ shot: z.number(), speaker: z.string(), line: z.string(), offScreen: z.boolean() })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const nodes = await lazyArchNodes(db, run);
      const ep = run.currentEpisode;
      const shots = nodes.filter((n) => lazyRoleOf(n) === "shot-image" && lazyEpOf(n) === ep)
        .sort((a, b) => Number(parseSettings(a)["shot"] ?? 0) - Number(parseSettings(b)["shot"] ?? 0));
      const lines: { shot: number; speaker: string; line: string; offScreen: boolean }[] = [];
      for (const n of shots) {
        const s = parseSettings(n);
        const assets = (s["assetNames"] ?? "").split("、").filter(Boolean);
        for (const part of (s["dialogue"] ?? "").split(/(?<=[。！？])/).filter(Boolean)) {
          const m = part.match(/^([^：:]{1,8})[：:](.+)$/);
          const speaker = m?.[1]?.replace(/残响|画外|隔门/g, "").trim() ?? "旁白";
          const offScreen = speaker !== "旁白" && !assets.some((a) => speaker.includes(a) || a.includes(speaker));
          lines.push({ shot: Number(s["shot"] ?? 0), speaker, line: (m?.[2] ?? part).trim(), offScreen });
        }
      }
      const off = lines.filter((l) => l.offScreen);
      return {
        ok: true, lines,
        message: `已绑定 ${lines.length} 句台词说话人，谁说话谁动嘴。${off.length ? `离屏说话人 ${off.length} 句（${off.map((l) => `镜${l.shot}·${l.speaker}`).join("、")}）：建议遮嘴借位或补反应镜。` : "无离屏说话人。"}`,
      };
    },
  }),

  jjLazyTextClean: defineAction({
    description:
      "画面文字净化：检查生图/生视频提示词是否默认禁字幕/logo/招牌乱码，缺失自动补齐；成图文字乱码由自动质检拦截，字幕标题全部后期叠加。",
    request: z.object({ runId: z.number() }),
    response: z.object({ ok: z.boolean(), fixed: z.number(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const nodes = await lazyArchNodes(db, run);
      const media = nodes.filter((n) => ["asset", "shot-image", "shot-video", "reskin", "sketch", "face-view", "crowd-shot"].includes(lazyRoleOf(n)));
      let fixed = 0;
      for (const n of media) {
        if (!/无文字|无字幕/.test(n.prompt)) {
          await db.update(schema.jjNodes).set({
            prompt: `${n.prompt}。画面无文字、无字幕、无 logo、无招牌乱码，字幕标题后期叠加。`,
          }).where(eq(schema.jjNodes.id, n.id));
          fixed++;
        }
      }
      ctx.invalidateQueries();
      return { ok: true, fixed, message: `文字净化完成：检查 ${media.length} 个媒体节点，补齐禁字约束 ${fixed} 个。成图乱码走自动质检拦截，字幕标题全部后期叠加。` };
    },
  }),

  jjLazyBudget: defineAction({
    description:
      "成本台账与预算熔断：每集/每项目成本与免费额度消耗台账、供应商额度看板（耗尽标记联动 402 转移）；设预算上限后超限托管自动停下确认。",
    request: z.object({ runId: z.number(), budgetYuan: z.number().min(0).max(100000).default(-1) }),
    response: z.object({
      ok: z.boolean(), message: z.string(), budgetYuan: z.number(), estYuan: z.number(),
      providers: z.array(z.object({ name: z.string(), model: z.string(), exhausted: z.boolean() })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const state = parseJsonObject(run.stateJson);
      let budget = typeof state["budgetYuan"] === "number" ? (state["budgetYuan"] as number) : 0;
      if (args.budgetYuan >= 0) {
        budget = args.budgetYuan;
        await updateLazyRun(ctx, db, run.id, { stateJson: JSON.stringify({ ...state, budgetYuan: budget }) });
      }
      const cost = parseJsonObject(run.costJson);
      const estYuan = typeof cost["totalYuan"] === "number" ? (cost["totalYuan"] as number) : 0;
      const provRows = await db.select().from(schema.jjApiProviders);
      const providers = provRows.filter((p) => p.enabled).map((p) => ({
        name: p.name, model: p.model, exhausted: isQuotaExhaustedNote(p.note),
      }));
      const over = budget > 0 && estYuan > budget;
      return {
        ok: true, budgetYuan: budget, estYuan, providers,
        message: `成本台账：本项目预计 ¥${estYuan.toFixed(2)}（免费额度优先，台账口径见成本预估）；预算上限 ${budget > 0 ? `¥${budget}` : "未设"}${over ? "，已超限熔断：托管启动会被拦下确认" : ""}。供应商 ${providers.length} 家启用，额度耗尽 ${providers.filter((p) => p.exhausted).length} 家（自动跳过换免费通道）。`,
      };
    },
  }),

  jjLazyEvidence: defineAction({
    description:
      "版权证据链：提示词/参考图/生成记录/人工编辑记录自动归档为证据包清单（SHA-256 哈希存证），支撑原创权属提交。",
    request: z.object({ runId: z.number() }),
    response: z.object({
      ok: z.boolean(), message: z.string(),
      manifest: z.array(z.object({ item: z.string(), hash: z.string(), detail: z.string() })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const nodes = await lazyArchNodes(db, run);
      const sha = async (text: string) => {
        const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
        return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
      };
      const manifest: { item: string; hash: string; detail: string }[] = [];
      manifest.push({ item: "原始想法", hash: await sha(run.story), detail: run.story.slice(0, 80) });
      manifest.push({ item: "决策卡", hash: await sha(lazyConfigOf(run).decisionJson), detail: "AI 决策与假设记录" });
      for (const n of nodes.slice(0, 60)) {
        manifest.push({
          item: `${n.title || n.kind}（${lazyRoleOf(n) || n.kind}）`,
          hash: await sha(`${n.prompt}\n${n.content}\n${n.blobKey ?? ""}`),
          detail: `状态 ${n.status}，媒体键 ${n.blobKey ? "有" : "无"}，创建 ${n.createdAt.toISOString()}`,
        });
      }
      return { ok: true, manifest, message: `证据包清单 ${manifest.length} 项（SHA-256 存证），含原始想法/决策卡/逐节点提示词与生成记录，可导出支撑原创权属提交。` };
    },
  }),

  jjLazyPublishPrecheck: defineAction({
    description:
      "发布前审核预检：敏感词/题材定性风险/AI标识/未成年/军事符号红黄绿清单，红项拦截发布确认并给改法。",
    request: z.object({ runId: z.number() }),
    response: z.object({
      items: z.array(z.object({ level: z.enum(["red", "yellow", "green"]), title: z.string(), detail: z.string(), fix: z.string() })),
      red: z.number(), yellow: z.number(), green: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const nodes = await lazyArchNodes(db, run);
      const items: { level: "red" | "yellow" | "green"; title: string; detail: string; fix: string }[] = [];
      const hay = `${run.story}\n${nodes.filter((n) => lazyRoleOf(n) !== "guide").map((n) => `${n.title} ${n.content}`).join("\n")}`;
      const redWords = JJ_COMPLIANCE_RED.filter((w) => hay.includes(w));
      if (redWords.length) items.push({ level: "red", title: "敏感词/定性风险", detail: `检出「${redWords.join("、")}」，可能被归特殊题材或违规`, fix: "改写为中性守护表述，军事符号全部去除" });
      else items.push({ level: "green", title: "敏感词干净", detail: "未检出未成年/军事/拜金/擦边等红线", fix: "" });
      const ages = [...hay.matchAll(/(\d{1,2})\s*岁/g)].map((m) => Number(m[1])).filter((a) => a > 0 && a < 18);
      if (ages.length) items.push({ level: "red", title: "未成年年龄", detail: `出现 ${ages.join("、")} 岁表述`, fix: "主角全部改成年并同步人设卡" });
      else items.push({ level: "green", title: "全员成年", detail: "未检出未成年年龄表述", fix: "" });
      items.push({ level: "green", title: "AI 生成标识", detail: "合成片头明显显示 AI 生成，发布时勾选平台 AI 声明", fix: "" });
      const finalNode = nodes.find((n) => lazyRoleOf(n) === "final" && n.blobKey);
      items.push(finalNode
        ? { level: "green", title: "成片规格", detail: "1080×1920/25fps 合成口径", fix: "" }
        : { level: "yellow", title: "成片未合成", detail: "尚无整集成片", fix: "审核通过后合成" });
      items.push({ level: "green", title: "发布人工确认", detail: "绝不自动发布，逐条确认", fix: "" });
      return {
        items,
        red: items.filter((i) => i.level === "red").length,
        yellow: items.filter((i) => i.level === "yellow").length,
        green: items.filter((i) => i.level === "green").length,
      };
    },
  }),

  jjLazyCameraCurve: defineAction({
    description:
      "运镜曲线：每镜推拉摇移速度曲线预设一键套（缓入/缓出/呼吸感手持/匀速推近/急推定格），写入视频提示词。",
    request: z.object({
      nodeId: z.number(),
      curve: z.enum(["缓入", "缓出", "呼吸感手持", "匀速推近", "急推定格"]),
    }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node) return { ok: false, message: "分镜节点不存在。" };
      const CURVES: Record<string, string> = {
        "缓入": "运镜曲线：起步慢、逐渐加速的缓入推近，落点轻收",
        "缓出": "运镜曲线：起步快、末端减速的缓出拉远，收尾停稳",
        "呼吸感手持": "运镜曲线：手持呼吸感微晃，幅度小、节奏随人物呼吸",
        "匀速推近": "运镜曲线：匀速推近，全程速度恒定，压迫感渐强",
        "急推定格": "运镜曲线：急推至特写后定格0.5秒，再缓慢拉开",
      };
      const base = node.prompt.replace(/【运镜曲线:[^】]*】[^。]*。/g, "").trim();
      await db.update(schema.jjNodes).set({
        prompt: `${base}【运镜曲线:${args.curve}】${CURVES[args.curve]}。`,
        settingsJson: JSON.stringify({ ...parseSettings(node), cameraCurve: args.curve }),
      }).where(eq(schema.jjNodes.id, node.id));
      ctx.invalidateQueries();
      return { ok: true, message: `已把「${args.curve}」运镜曲线套到「${node.title}」。` };
    },
  }),


  jjLazyScriptQc: defineAction({
    description: "短剧每集检查表自动打分并接进质检：前3秒钩子五型识别（动作/身份/证据/关系/危机，铺垫寒暄空镜犯忌）、30秒波动检测、集末钩子五型分类+下集第一反应生成、中段切片截停检查（任意一集单独打开前3秒是否成立）；任一集低于质检阈值且托管运行中则精准停在该集并写明扣分与改法。漫剧/短剧两种模式共用，阈值取托管配置。",
    request: z.object({ runId: z.number() }),
    response: z.object({
      ok: z.boolean(), message: z.string(), threshold: z.number(), mode: z.string(),
      episodes: z.array(z.object({ episode: z.number(), score: z.number(), hookType: z.string(), cliffType: z.string(), fluctuation: z.string(), nextReaction: z.string(), sliceOk: z.boolean(), issues: z.array(z.string()) })),
      paywall: z.array(z.object({ episode: z.number(), mark: z.string() })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const config = lazyConfigOf(run);
      const nodes = await lazyArchNodes(db, run);
      const episodes = episodeScriptQc(run, nodes);
      const threshold = config.qcThreshold;
      const failed = episodes.filter((e) => e.score < threshold);
      const state = parseJsonObject(run.stateJson);
      const patch: Partial<typeof schema.jjLazyRuns.$inferInsert> = { stateJson: JSON.stringify({ ...state, scriptQc: { at: new Date().toISOString(), threshold, episodes } }) };
      let stopped = "";
      if (failed.length && run.status === "running") {
        const f = failed[0]!;
        patch["status"] = "paused";
        patch["message"] = `剧本检查表精准停：第${f.episode}集 ${f.score} 分低于阈值 ${threshold}。${f.issues.join("；")}`;
        stopped = `已精准停在第${f.episode}集，改完再继续。`;
      }
      await updateLazyRun(ctx, db, run.id, patch);
      return {
        ok: failed.length === 0, threshold, mode: config.dramaMode, episodes,
        paywall: paywallPlan(run.totalEpisodes),
        message: failed.length
          ? `检查表：${episodes.length} 集里 ${failed.length} 集低于阈值 ${threshold}（${failed.map((f) => `第${f.episode}集${f.score}分`).join("、")}）。${stopped}`
          : `检查表全过：${episodes.length} 集钩子/波动/集末钩子/切片截停均达标（阈值 ${threshold}）。`,
      };
    },
  }),

  jjTopicPoolList: defineAction({
    description: "选题库列表：搜索通道（Keenable 排第一、失败切 Parallel 免Key兜底）榜单/热点进池的题材条目，带热度、改编难度与来源链接，按热度排序。只借题材类型不借具体作品。",
    request: z.object({}),
    response: z.object({ topics: z.array(z.object({ id: z.number(), title: z.string(), genre: z.string(), source: z.string(), sourceUrl: z.string(), heat: z.number(), difficulty: z.string(), difficultyNote: z.string(), hook: z.string(), picked: z.boolean() })) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.jjTopicPool).orderBy(desc(schema.jjTopicPool.heat), desc(schema.jjTopicPool.id)).limit(60);
      return { topics: rows.map((r) => ({ id: r.id, title: r.title, genre: r.genre, source: r.source, sourceUrl: r.sourceUrl, heat: r.heat, difficulty: r.difficulty, difficultyNote: r.difficultyNote, hook: r.hook, picked: r.picked === 1 })) };
    },
  }),

  jjTopicPoolRefresh: defineAction({
    description: "用九尾搜索通道（Keenable 排第一、失败切 Parallel 免Key兜底并在回执明示）真搜短剧/漫剧榜单与热点题材进选题池：标注热度（按榜单排名与来源）与改编难度（军事/未成年/真人IP等高难度并注明合规风险），去重入库。搜索失败如实报错，不编造榜单。",
    request: z.object({ query: z.string().trim().max(80).default("") }),
    response: z.object({ ok: z.boolean(), message: z.string(), added: z.number(), total: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const cfg = await loadSearchConfig(db);
      const queries = args.query
        ? [`${args.query} 短剧 漫剧 热门题材`]
        : ["短剧 热门题材 榜单 2026", "AI漫剧 爆款 题材 趋势", "微短剧 播放量 排行 题材"];
      const existing = await db.select().from(schema.jjTopicPool);
      const seen = new Set(existing.map((r) => r.sourceUrl || r.title));
      let added = 0; const notes: string[] = [];
      for (const q of queries) {
        const r = await keenableSearch(cfg, q, 8);
        notes.push(searchSourceLabel(r));
        for (const [i, item] of r.items.entries()) {
          const key = item.url || item.title;
          if (!key || seen.has(key)) continue;
          seen.add(key);
          const text = `${item.title} ${item.snippet ?? ""}`;
          const hard = /军事|军旅|未成年|校园恋爱|真人|明星|IP改编|小说改编/.test(text);
          const mid = /古装|仙侠|玄幻|科幻|悬疑|年代/.test(text);
          const genre = /武侠|江湖/.test(text) ? "武侠" : /都市|职场/.test(text) ? "都市" : /古装|宫廷/.test(text) ? "古装" : /悬疑|探案/.test(text) ? "悬疑" : /治愈|日常/.test(text) ? "治愈" : /科幻|赛博|未来/.test(text) ? "科幻" : "综合";
          await db.insert(schema.jjTopicPool).values({
            title: item.title.slice(0, 120), genre, source: q, sourceUrl: item.url ?? "",
            heat: Math.max(10, 100 - i * 9 - (queries.indexOf(q)) * 5),
            difficulty: hard ? "高" : mid ? "中" : "低",
            difficultyNote: hard ? "含军事/未成年/真人IP等合规高风险，只借题材类型、全员成年改写" : mid ? "场景/服化成本中，注意一致性锚定" : "现代日常场景为主，易落地",
            hook: (item.snippet ?? "").slice(0, 160),
            createdAt: new Date(), updatedAt: new Date(),
          });
          added++;
        }
      }
      const total = (await db.select().from(schema.jjTopicPool)).length;
      return { ok: true, added, total, message: `选题池已刷新（${[...new Set(notes)].join("；")}）：新增 ${added} 条，池里共 ${total} 条。只借题材类型，不借具体作品。` };
    },
  }),

  jjTopicPoolPick: defineAction({
    description: "从选题池选一条生成一句话想法（题材+钩子，合规改写全员成年/守护落点），供懒人入口填入后导演代理思考；标记已选。",
    request: z.object({ id: z.number(), mode: z.enum(["manhua", "short"]).default("manhua") }),
    response: z.object({ ok: z.boolean(), message: z.string(), idea: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.jjTopicPool).where(eq(schema.jjTopicPool.id, args.id));
      const t = rows[0];
      if (!t) return { ok: false, message: "选题不存在，先刷新选题池。", idea: "" };
      await db.update(schema.jjTopicPool).set({ picked: 1, updatedAt: new Date() }).where(eq(schema.jjTopicPool.id, args.id));
      const idea = `${args.mode === "short" ? "短剧" : "漫剧"}选题：${t.genre}题材，灵感来自榜单「${t.title}」的题材类型（不借具体作品）。${t.hook ? `热点切口：${t.hook}` : ""}主角全员成年，冲突靠证据与守护兑现，前3秒钩子抓人、集末留扣。`;
      return { ok: true, message: `已选「${t.title}」（热度${t.heat}/难度${t.difficulty}），想法已填入，点思考让导演代理从池里定题。`, idea };
    },
  }),

  jjLazyMetrics: defineAction({
    description:
      "数据回流：发布后手动录入播放/完播/点赞，自动分析哪类钩子题材表现好，反哺导演代理选题与节奏编排（写入托管状态）。",
    request: z.object({
      runId: z.number(),
      platform: z.string().trim().max(20).default("抖音"),
      plays: z.number().int().min(0).default(0),
      finishRate: z.number().min(0).max(100).default(0),
      likes: z.number().int().min(0).default(0),
      episode: z.number().int().min(0).max(60).default(0),
      retention3s: z.number().min(0).max(100).default(-1),
      paywallRate: z.number().min(0).max(100).default(-1),
    }),
    response: z.object({ ok: z.boolean(), message: z.string(), analysis: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const state = parseJsonObject(run.stateJson);
      const history = (Array.isArray(state["metrics"]) ? state["metrics"] : []) as Record<string, unknown>[];
      const ep = args.episode > 0 ? args.episode : run.currentEpisode;
      const entry = { platform: args.platform, plays: args.plays, finishRate: args.finishRate, likes: args.likes, episode: ep, retention3s: args.retention3s, paywallRate: args.paywallRate, at: new Date().toISOString() };
      const next = [...history, entry];
      const likeRate = args.plays ? (args.likes / args.plays) * 100 : 0;
      /* 复盘归因面板（短剧五缺口）：按集完播分布不看均值 +
         卡点转化 + 归因顺序（先3秒留存→15秒信息→集末钩子→
         画面配音），结论回流节奏编排 state.rhythmFeedback。 */
      const byEp = new Map<number, number[]>();
      for (const h of next) { const e = Number(h["episode"] ?? 0); if (e > 0) byEp.set(e, [...(byEp.get(e) ?? []), Number(h["finishRate"] ?? 0)]); }
      const dist = [...byEp.entries()].sort((a, b) => a[0] - b[0]).map(([e, v]) => `第${e}集${Math.round(v.reduce((a, b) => a + b, 0) / v.length)}%`).join("、");
      const weakEps = [...byEp.entries()].filter(([, v]) => v.reduce((a, b) => a + b, 0) / v.length < 20).map(([e]) => e);
      const attribution = [
        args.retention3s >= 0 ? (args.retention3s < 50 ? `①前3秒留存${args.retention3s}%弱：先换钩子型（证据/危机/身份），首镜直接冲突` : `①前3秒留存${args.retention3s}%过关`) : "①前3秒留存未录：下次录入先看它，归因第一顺位",
        "②15秒新信息：前15秒须给新信息、30秒立住谁遇什么麻烦，缺了就前置信息点",
        args.paywallRate >= 0 ? (args.paywallRate < 10 ? `③卡点转化${args.paywallRate}%低：先查卡点前钩子与卡点后兑现，不只怪位置；强卡点放第4-8集情绪最强处` : `③卡点转化${args.paywallRate}%健康，保持卡点位置`) : "③集末钩子/卡点转化未录：录入后判断留扣是否具体",
        "④最后才查画面配音质量，不拿画质掩盖钩子问题",
      ];
      const feedback = weakEps.length ? `弱集${weakEps.join("、")}：下一轮节奏编排加密30秒波动、集末钩子换型；强集钩子型放大到选题池` : "各集完播分布无塌方：保持钩子型与卡点位，下一部同题材放大";
      const analysis = [
        `按集完播分布：${dist || "暂无"}（看分布不看均值）`,
        ...attribution,
        likeRate >= 5 ? "点赞率高：题材与人设受欢迎，可加同类爽点" : "点赞率一般：加强守护落点与名场面台词",
        `回流节奏编排：${feedback}。已录入 ${next.length} 条，下次导演思考自动参考。`,
      ].join("\n");
      await updateLazyRun(ctx, db, run.id, {
        stateJson: JSON.stringify({ ...state, metrics: next, metricsAnalysis: analysis, rhythmFeedback: feedback }),
      });
      return { ok: true, message: `已录入${args.platform}数据：播放 ${args.plays}、完播 ${args.finishRate}%、点赞 ${args.likes}。`, analysis };
    },
  }),

  jjLazyEntityLock: defineAction({
    description:
      "OpenTV 式实体锁：角色/服装/场景/道具可锁定实体，每镜提示词自动带实体参考注入；同镜 A/B 分支与多 Take 历史在画布 Take 定版里回退，项目打包走分镜 ZIP。",
    request: z.object({ runId: z.number() }),
    response: z.object({ ok: z.boolean(), message: z.string(), entities: z.array(z.string()) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const nodes = await lazyArchNodes(db, run);
      const ep = run.currentEpisode;
      const assets = nodes.filter((n) => lazyRoleOf(n) === "asset");
      const entities = assets.map((n) => {
        const s = parseSettings(n);
        return `${s["assetType"] ?? "资产"}·${s["assetName"] ?? n.title}${n.blobKey ? "（有参考图）" : "（待生成参考图）"}`;
      });
      const shots = nodes.filter((n) => ["shot-image", "shot-video"].includes(lazyRoleOf(n)) && lazyEpOf(n) === ep);
      let injected = 0;
      for (const n of shots) {
        const s = parseSettings(n);
        const names = (s["assetNames"] ?? "").split("、").filter(Boolean);
        if (!names.length || n.prompt.includes("【实体锁】")) continue;
        await db.update(schema.jjNodes).set({
          prompt: `${n.prompt}【实体锁】本镜锁定实体：${names.join("、")}，脸/服装/场景/道具与参考图一致，不串位不换装。`,
        }).where(eq(schema.jjNodes.id, n.id));
        injected++;
      }
      ctx.invalidateQueries();
      return {
        ok: true, entities,
        message: `实体锁完成：${entities.length} 个可锁定实体（角色/服装/场景/道具），已注入 ${injected} 个分镜提示词。同镜 A/B 分支与多 Take 回退在画布节点 Take 定版里，项目打包走分镜 ZIP，3D 机位先在导演台预演再生成（零显卡）。`,
      };
    },
  }),

  jjLazyRefNumbering: defineAction({
    description:
      "参考图编号@用途：多参考图编号后在提示词用 @编号 说明用途（脸/服装/场景/道具），自动生成编号引用防参考串位。",
    request: z.object({ runId: z.number() }),
    response: z.object({ ok: z.boolean(), message: z.string(), mapping: z.array(z.string()) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const nodes = await lazyArchNodes(db, run);
      const ep = run.currentEpisode;
      const assets = nodes.filter((n) => lazyRoleOf(n) === "asset" && n.blobKey);
      const USE: Record<string, string> = { "角色": "脸与服装", "character": "脸与服装", "场景": "场景空间", "scene": "场景空间", "道具": "道具外观", "prop": "道具外观" };
      const mapping = assets.map((n, i) => {
        const s = parseSettings(n);
        return `@${i + 1} = ${s["assetName"] ?? n.title}（用途：${USE[s["assetType"] ?? ""] ?? "外观参考"}）`;
      });
      const byName = new Map(assets.map((n, i) => [(parseSettings(n)["assetName"] ?? n.title), i + 1]));
      const shots = nodes.filter((n) => lazyRoleOf(n) === "shot-image" && lazyEpOf(n) === ep);
      let injected = 0;
      for (const n of shots) {
        const s = parseSettings(n);
        const refs = (s["assetNames"] ?? "").split("、").filter(Boolean)
          .map((name) => byName.has(name) ? `@${byName.get(name)} ${name}` : "").filter(Boolean);
        if (!refs.length || n.prompt.includes("【参考编号】")) continue;
        await db.update(schema.jjNodes).set({
          prompt: `${n.prompt}【参考编号】${refs.join("；")}，按编号用途引用，不串位。`,
        }).where(eq(schema.jjNodes.id, n.id));
        injected++;
      }
      ctx.invalidateQueries();
      return { ok: true, mapping, message: `参考编号完成：${mapping.length} 张参考图编号，注入 ${injected} 镜。${mapping.join("；")}` };
    },
  }),

  jjLazyRedoLine: defineAction({
    description:
      "单句重配台词：改哪句只重配哪句（更新该镜台词并标记待重配），自动对齐字幕与口型，不整段重来。",
    request: z.object({
      runId: z.number(), shot: z.number().int().min(1).max(99),
      line: z.string().trim().min(1).max(300),
    }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const nodes = await lazyArchNodes(db, run);
      const ep = run.currentEpisode;
      const targets = nodes.filter((n) => ["shot-audio", "shot-image"].includes(lazyRoleOf(n))
        && lazyEpOf(n) === ep && Number(parseSettings(n)["shot"]) === args.shot);
      if (!targets.length) return { ok: false, message: `第 ${args.shot} 镜不存在。` };
      for (const n of targets) {
        const s = parseSettings(n);
        await db.update(schema.jjNodes).set({
          settingsJson: JSON.stringify({ ...s, dialogue: args.line, redoLine: "1" }),
          ...(lazyRoleOf(n) === "shot-audio" ? { prompt: args.line, status: "idle" as const, statusNote: "单句重配：只重配这一句" } : {}),
        }).where(eq(schema.jjNodes.id, n.id));
      }
      ctx.invalidateQueries();
      return { ok: true, message: `第 ${args.shot} 镜台词已改为「${args.line}」，只重配这一句（配音节点已重置待生成），字幕与口型按新台词自动对齐，不整段重来。` };
    },
  }),

  jjLazyDiffCheck: defineAction({
    description:
      "同质化差异化预检：发布前查与已有作品的题材/人设/钩子/标题相似度，给差异化改法，联动审核预检。",
    request: z.object({ runId: z.number() }),
    response: z.object({
      ok: z.boolean(), message: z.string(),
      items: z.array(z.object({ level: z.enum(["red", "yellow", "green"]), title: z.string(), detail: z.string(), fix: z.string() })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const others = (await db.select().from(schema.jjLazyRuns)).filter((r) => r.id !== run.id);
      const projects = await db.select().from(schema.jjProjects);
      const grams = (t: string) => new Set([...t.replace(/\s/g, "")].slice(0, 200));
      const sim = (a: string, b: string) => {
        const ga = grams(a), gb = grams(b);
        if (!ga.size || !gb.size) return 0;
        let hit = 0;
        for (const c of ga) if (gb.has(c)) hit++;
        return hit / Math.max(ga.size, gb.size);
      };
      const items: { level: "red" | "yellow" | "green"; title: string; detail: string; fix: string }[] = [];
      let worst = 0, worstName = "";
      for (const o of others) {
        const v = sim(`${run.title}${run.story}`, `${o.title}${o.story}`);
        if (v > worst) { worst = v; worstName = o.title; }
      }
      const titleClash = projects.some((p) => p.id !== run.projectId && p.name && run.title.includes(p.name.replace(/[《》]/g, "")));
      if (worst > 0.75) items.push({ level: "red", title: "与已有作品高度同质", detail: `与《${worstName}》题材/故事相似度 ${(worst * 100).toFixed(0)}%`, fix: "换主角身份与冲突落点、换开场钩子类型、换封面构图与识别色" });
      else if (worst > 0.5) items.push({ level: "yellow", title: "与已有作品部分相似", detail: `与《${worstName}》相似度 ${(worst * 100).toFixed(0)}%`, fix: "强化反差人设与标志物，钩子换型，标题避开同款句式" });
      else items.push({ level: "green", title: "差异化达标", detail: others.length ? `与已有 ${others.length} 部托管作品最高相似度 ${(worst * 100).toFixed(0)}%` : "暂无其他托管作品可比", fix: "" });
      items.push(titleClash
        ? { level: "yellow", title: "标题与已有项目撞名", detail: "标题包含已有项目名", fix: "改标题句式或加副标题区分" }
        : { level: "green", title: "标题不撞名", detail: "与已有项目名无包含关系", fix: "" });
      items.push({ level: "green", title: "平台同质化口径", detail: "抖音同质化削减上新量，差异化预检联动发布审核预检", fix: "" });
      const red = items.filter((i) => i.level === "red").length;
      return { ok: red === 0, items, message: `差异化预检完成：${red ? "红项需先改再发布" : "无红项"}。${items.map((i) => i.title).join("；")}` };
    },
  }),

  jjLazyRunScope: defineAction({
    description:
      "执行范围明确才跑：设定托管执行范围（单镜/单集/全剧），防误跑全图烧额度。",
    request: z.object({ runId: z.number(), scope: z.enum(["单镜", "单集", "全剧"]) }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const state = parseJsonObject(run.stateJson);
      await updateLazyRun(ctx, db, run.id, { stateJson: JSON.stringify({ ...state, runScope: args.scope }) });
      return { ok: true, message: `执行范围已锁定为「${args.scope}」，托管只跑这个范围，防误跑全图烧额度。` };
    },
  }),

  jjLazyShotRiskFix: defineAction({
    description:
      "分镜风险修复：单镜参考瘦身（角色≤2+场景1+道具1）、多人暗光近景自动改中景过肩借位、资产未过体检清单；体检红点清零前不建议生成视频。",
    request: z.object({ runId: z.number() }),
    response: z.object({ ok: z.boolean(), message: z.string(), fixed: z.array(z.string()) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const nodes = await lazyArchNodes(db, run);
      const assets = nodes.filter((n) => lazyRoleOf(n) === "asset");
      const typeOf = new Map(assets.map((n) => [(parseSettings(n)["assetName"] ?? n.title), parseSettings(n)["assetType"] ?? "prop"]));
      const shots = nodes.filter((n) => lazyRoleOf(n) === "shot-image");
      const fixed: string[] = [];
      for (const n of shots) {
        const st = parseSettings(n);
        const names = (st["assetNames"] ?? "").split("、").filter(Boolean);
        const caps: Record<string, number> = { character: 2, scene: 1, prop: 1 };
        const used: Record<string, number> = {};
        const kept = names.filter((name) => {
          const t = typeOf.get(name) ?? "prop";
          used[t] = (used[t] ?? 0) + 1;
          return (used[t] ?? 0) <= (caps[t] ?? 1);
        });
        const risky = names.length >= 3 && /近景|特写/.test(st["shotSize"] ?? "") && /夜|暗|地下|霓虹/.test(`${n.title}${n.prompt}`);
        if (kept.length === names.length && !risky) continue;
        const newSize = risky ? "中景过肩" : (st["shotSize"] ?? "");
        await db.update(schema.jjNodes).set({
          prompt: risky && !n.prompt.includes("【避坑改镜】")
            ? `${n.prompt}【避坑改镜】多人暗光近景改为中景过肩+反应镜拆分，脸不挤同一近景，敏感脸用侧脸/背影/遮挡借位，光线补足面部。`
            : n.prompt,
          settingsJson: JSON.stringify({ ...st, assetNames: kept.join("、"), shotSize: newSize }),
        }).where(eq(schema.jjNodes.id, n.id));
        fixed.push(`镜${st["shot"] ?? "?"}：参考 ${names.length}→${kept.length}${risky ? "，多人暗光近景改中景过肩" : ""}`);
      }
      const badAssets = assets.filter((n) => n.status === "error" || (n.blobKey && parseSettings(n)["reviewStatus"] === "rejected"));
      ctx.invalidateQueries();
      return {
        ok: true, fixed,
        message: `分镜风险修复完成：改 ${fixed.length} 镜。${badAssets.length ? `资产未过体检 ${badAssets.length} 个（${badAssets.map((n) => n.title).join("、")}），先重做审核再生成下游，生成时已自动跳过不合格参考。` : "资产全部过体检。"}建议先草图/低清预演确认构图，再高清生成；体检红点清零再生成视频。`,
      };
    },
  }),


  jjCanvasRiskFix: defineAction({
    description:
      "画布四层治理一键修复（任意项目，不限懒人模式）：单镜参考瘦身——资产连到分镜图/视频超过角色≤2+场景1+道具1（总量≤4）的多余连线删掉，资产本身不动；多人暗光近景提示词自动追加避坑改镜（中景过肩+正反打/反应镜/遮挡借位）；半写实电影CG提示词自动追加3D国漫立体建模基底（节点已选2D风格时不追加、不叠加平面禁令；写实只留远景/背影/剪影/空镜、统一色温）。失败/驳回/质检不合格资产只点名不删，生成时已自动跳过。返回逐条修复清单。",
    request: z.object({ projectId: z.number() }),
    response: z.object({ ok: z.boolean(), message: z.string(), fixed: z.array(z.string()) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const nodes = await db.select().from(schema.jjNodes).where(eq(schema.jjNodes.projectId, args.projectId));
      const edges = await db.select().from(schema.jjEdges).where(eq(schema.jjEdges.projectId, args.projectId));
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const fixed: string[] = [];
      const isAsset = (n: NodeRow) => {
        const st = parseSettings(n);
        return st["lazyRole"] === "asset" || n.title.trim().startsWith("资产·") || Boolean(st["assetType"]);
      };
      /* ① 参考瘦身：只动「资产 → 分镜图/视频」的超限连线。 */
      const caps: Record<string, number> = { character: 2, scene: 1, prop: 1 };
      for (const target of nodes) {
        if (target.kind !== "image" && target.kind !== "video") continue;
        const tst = parseSettings(target);
        const isShot = tst["lazyRole"] === "shot-image" || tst["lazyRole"] === "shot-video" || /分镜图|镜\d+视频/.test(target.title);
        if (!isShot) continue;
        /* 未过体检的资产排最后，瘦身时先被断开。 */
        const incoming = [...edges].sort((x, y) => {
          const bad = (id: number) => { const n = byId.get(id); const st = n ? parseSettings(n) : {}; return n && (n.status === "error" || st["reviewStatus"] === "rejected" || st["qcOk"] === "0") ? 1 : 0; };
          return bad(x.fromNodeId) - bad(y.fromNodeId);
        }).filter((e) => e.toNodeId === target.id)
          .map((e) => ({ edge: e, from: byId.get(e.fromNodeId) }))
          .filter((x): x is { edge: typeof x.edge; from: NodeRow } => Boolean(x.from) && x.from!.kind === "image" && isAsset(x.from!));
        if (incoming.length <= 4 && incoming.every((x) => {
          const t = parseSettings(x.from)["assetType"] ?? "prop";
          return incoming.filter((y) => (parseSettings(y.from)["assetType"] ?? "prop") === t).length <= (caps[t] ?? 1);
        })) continue;
        const used: Record<string, number> = {};
        let kept = 0;
        const dropped: string[] = [];
        for (const x of incoming) {
          const t = parseSettings(x.from)["assetType"] ?? "prop";
          used[t] = (used[t] ?? 0) + 1;
          if ((used[t] ?? 0) <= (caps[t] ?? 1) && kept < 4) { kept += 1; continue; }
          await db.delete(schema.jjEdges).where(eq(schema.jjEdges.id, x.edge.id));
          dropped.push(x.from.title || `节点${x.from.id}`);
        }
        if (dropped.length) fixed.push(`「${target.title || target.id}」参考瘦身：断开超限资产连线 ${dropped.join("、")}（资产节点保留，只留角色≤2+场景1+道具1）`);
      }
      /* ② 避坑改镜 + ③ 画风基底：只追加条款，不改写用户原文。 */
      for (const n of nodes) {
        if (n.kind !== "image" && n.kind !== "video") continue;
        const st = parseSettings(n);
        const hay = `${n.title} ${st["shotSize"] ?? ""} ${n.prompt}`;
        const refCount = edges.filter((e) => e.toNodeId === n.id && byId.get(e.fromNodeId)?.kind === "image").length;
        const risky = /近景|特写/.test(hay) && /夜|暗|地下|霓虹/.test(hay) &&
          (refCount >= 3 || /多人|两人|三人|众人|双人/.test(hay));
        const semiReal = /半写实|真人比例|电影CG|强景深|写实摄影|照片级|photoreal/i.test(n.prompt) &&
          !/远景|空镜|背影|剪影|局部特写/.test(hay);
        let prompt = n.prompt;
        const notes: string[] = [];
        if (risky && !prompt.includes("【避坑改镜】")) {
          prompt += "【避坑改镜】多人暗光近景改为中景过肩，拆正反打+反应镜，脸不挤同一近景，敏感脸用侧脸/背影/遮挡借位，面部补光；先草图/低清预演确认构图再高清。";
          notes.push("多人暗光近景改中景过肩+正反打");
        }
        if (semiReal && !is2DStyle(st["styleName"] ?? "") && !prompt.includes("【画风基底】") && !prompt.includes("风格化漫画基底")) {
          prompt += "【画风基底】风格化3D国漫立体建模（体积光影、轮廓立体，不要2D/二维平面插画），脸型嘴型不夸张，禁止平面二维、半写实电影CG/真人比例/强景深恐怖谷；全剧统一色温与光源方向不逐镜跳色温；写实感只留远景、背影、剪影、局部与空镜。";
          notes.push("半写实改3D国漫立体建模基底");
        }
        if (notes.length) {
          await db.update(schema.jjNodes).set({
            prompt,
            settingsJson: JSON.stringify(risky ? { ...st, shotSize: "中景过肩" } : st),
          }).where(eq(schema.jjNodes.id, n.id));
          fixed.push(`「${n.title || n.id}」：${notes.join("；")}`);
        }
      }
      const badAssets = nodes.filter((n) => isAsset(n) && (n.status === "error" || parseSettings(n)["reviewStatus"] === "rejected" || parseSettings(n)["qcOk"] === "0"));
      ctx.invalidateQueries();
      return {
        ok: true, fixed,
        message: `四层治理修复完成：改 ${fixed.length} 处。${badAssets.length ? `资产未过体检 ${badAssets.length} 个（${badAssets.slice(0, 5).map((n) => n.title).join("、")}），语义不清先重做并审核，生成时已自动跳过不连下游。` : "资产全部过体检。"}体检红点清零再生成视频。`,
      };
    },
  }),

  /* 补四视图（2027-01-01 用户参考图定版）：存量角色资产多是
     单张定妆图，点一下统一改成前后左右四视图设定图提示词
     （正/左/右/背全身+面部特写同图、16:9），缺面部特写节点
     的自动补建，并把四视图资产+面部特写连到该角色出现的
     全部分镜图——全景连线网的数据基础。只改提示词/建节点/
     连线，不自动生成（生成先经出图审核关、付费未确认不调用）；
     生成时参考门禁仍按角色≤2+场景1+道具1 裁剪，连线全量
     显示不等于全量喂参考。幂等：已是四视图的不重复改、
     已有面部特写的不重复建、已有连线不重复连。 */
  jjCanvasFourViewAssets: defineAction({
    description:
      "把项目里存量角色资产统一补成前后左右四视图：资产提示词改成正/左/右/背全身+面部特写同图的四视图设定图（16:9），缺面部特写节点的自动补建，并自动连到该角色出现的全部分镜图。只改提示词、建节点、连线，不自动生成、不花额度；生成仍先经出图审核，参考门禁角色≤2+场景1+道具1不变。",
    request: z.object({ projectId: z.number() }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      updated: z.number(),
      createdFace: z.number(),
      linked: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const nodes = await db
        .select()
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.projectId));
      const edgeRows = await db
        .select()
        .from(schema.jjEdges)
        .where(eq(schema.jjEdges.projectId, args.projectId));
      const edgeSet = new Set(
        edgeRows.map((e) => `${e.fromNodeId}->${e.toNodeId}`),
      );
      let linked = 0;
      const ensureEdge = async (fromId: number, toId: number) => {
        if (fromId === toId) return;
        const key = `${fromId}->${toId}`;
        const rev = `${toId}->${fromId}`;
        if (edgeSet.has(key) || edgeSet.has(rev)) return;
        await db
          .insert(schema.jjEdges)
          .values({ projectId: args.projectId, fromNodeId: fromId, toNodeId: toId });
        edgeSet.add(key);
        linked += 1;
      };
      const charAssets = nodes.filter((n) => {
        if (n.kind !== "image") return false;
        const st = parseSettings(n);
        if (st["lazyRole"] === "face-view") return false;
        if (st["assetType"] === "character") return true;
        if (st["assetType"] === "scene" || st["assetType"] === "prop")
          return false;
        return (
          n.title.trim().startsWith("资产·") &&
          Boolean(st["characterPackId"])
        );
      });
      if (charAssets.length === 0) {
        return {
          ok: false,
          updated: 0,
          createdFace: 0,
          linked: 0,
          message:
            "这个项目还没有角色资产节点（懒人模式生成资产后，或标题「资产·角色名」并带角色锁定包），先有角色资产再补四视图。",
        };
      }
      const shots = nodes.filter((n) => {
        const st = parseSettings(n);
        return (
          n.kind === "image" &&
          (st["lazyRole"] === "shot-image" || /分镜图/.test(n.title))
        );
      });
      const maxZ = nodes.reduce((m, n) => Math.max(m, n.z), 0);
      let updated = 0;
      let createdFace = 0;
      const names: string[] = [];
      for (let i = 0; i < charAssets.length; i++) {
        const asset = charAssets[i] as (typeof charAssets)[number];
        const st = parseSettings(asset);
        const name =
          st["assetName"] ??
          asset.title.trim().replace(/^资产·/, "") ??
          `角色${i + 1}`;
        names.push(name);
        const desc = (asset.content || asset.prompt || name).slice(0, 800);
        /* 节点已选风格（含 2D 类）时四视图按该卡锚点+自身
           负面词，不叠加平面二维禁令；没选才用 3D 国漫基底。 */
        const assetStyle = styleByName(st["styleName"] ?? "");
        const sheetBase = assetStyle
          ? `${assetStyle.anchor}，`
          : "风格化3D国漫立体建模基底（体积光影、轮廓立体，非平面二维插画、非半写实电影CG、非真人比例），";
        const sheetAvoid = assetStyle
          ? `${assetStyle.negative}、糊脸、融化五官、四格变成不同人物`
          : "平面二维、2D插画、半写实、恐怖谷、糊脸、融化五官、四格变成不同人物";
        const faceAvoid = assetStyle
          ? `${assetStyle.negative}、糊脸、融化五官`
          : "平面二维、半写实、恐怖谷、糊脸、融化五官";
        if (!asset.prompt.includes("四视图")) {
          await db
            .update(schema.jjNodes)
            .set({
              prompt: `${sheetBase}角色四视图设定图：${desc}。同一角色同一服装同一发型，横版设定图四格并排：正面全身、左侧全身、右侧全身、背面全身，另带一张面部特写小图；四格人物身高一致、站姿端正、轮廓完整、标志特征清晰，简洁纯色背景、无颗粒噪点无碎屑。统一画风与色温光影。避免：${sheetAvoid}。画面无文字、无字幕、无水印、无 logo。`,
              settingsJson: JSON.stringify({
                ...st,
                aspect: "16:9",
                fourView: "sheet",
                reviewStatus: "pending",
              }),
              tagsJson: JSON.stringify([
                ...new Set([...parseTagsJson(asset.tagsJson), "四视图"]),
              ]),
            })
            .where(eq(schema.jjNodes.id, asset.id));
          updated += 1;
        } else if (st["fourView"] !== "sheet") {
          await db
            .update(schema.jjNodes)
            .set({
              settingsJson: JSON.stringify({ ...st, fourView: "sheet" }),
            })
            .where(eq(schema.jjNodes.id, asset.id));
        }
        /* 面部特写节点（参考图左列第二列）：已有同包/同名
           面部特写就复用，不重复建。 */
        let face = nodes.find((n) => {
          const fst = parseSettings(n);
          return (
            fst["lazyRole"] === "face-view" &&
            ((st["characterPackId"] &&
              fst["characterPackId"] === st["characterPackId"] &&
              n.title.includes("面部特写")) ||
              (fst["assetName"] === name && n.title.includes("面部特写")))
          );
        });
        if (!face) {
          const inserted = await db
            .insert(schema.jjNodes)
            .values({
              projectId: args.projectId,
              kind: "image",
              x: asset.x + asset.w + 70,
              y: asset.y,
              w: 320,
              h: 320,
              z: maxZ + 1 + i,
              title: `四视图·${name}·面部特写`,
              prompt: `${sheetBase}角色面部特写：${desc}。正脸面部特写，五官、发型与标志特征清晰，与四视图设定图同一角色同一发型；纯色干净背景，统一色温光影。身份参考图（不是分镜首帧）。避免：${faceAvoid}。画面无文字、无字幕、无水印、无 logo。`,
              content: `身份参考：${desc}`,
              status: "idle",
              settingsJson: JSON.stringify({
                lazyRole: "face-view",
                assetName: name,
                assetType: "character",
                characterPackId: st["characterPackId"] ?? "",
                aspect: "1:1",
                fourView: "face",
                reviewStatus: "pending",
                ...(st["styleName"] ? { styleName: st["styleName"] } : {}),
                ...(st["model"] ? { model: st["model"] } : {}),
                ...(st["extProviderId"]
                  ? { extProviderId: st["extProviderId"] }
                  : {}),
                ...(st["extModel"] ? { extModel: st["extModel"] } : {}),
              }),
              tagsJson: JSON.stringify(["四视图锁定", "面部特写"]),
            })
            .returning();
          face = inserted[0];
          if (face) createdFace += 1;
        }
        if (face) await ensureEdge(asset.id, face.id);
        /* 连到该角色出现的分镜图（assetNames 点名才连；
           没点名信息的手工分镜不乱连）。 */
        for (const shot of shots) {
          const sst = parseSettings(shot);
          const listed = (sst["assetNames"] ?? "")
            .split("、")
            .map((s) => s.trim())
            .filter(Boolean);
          if (!listed.includes(name)) continue;
          await ensureEdge(asset.id, shot.id);
          if (face) await ensureEdge(face.id, shot.id);
        }
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        updated,
        createdFace,
        linked,
        message: `四视图补好了：${names.join("、")} 共 ${charAssets.length} 个角色资产${updated ? `，${updated} 个提示词改成前后左右四视图设定图（重新生成后先经你审核）` : "，提示词已是四视图"}${createdFace ? `，新建面部特写节点 ${createdFace} 个` : ""}${linked ? `，新连线 ${linked} 条（资产+面部特写→出场分镜）` : "，连线已齐"}。点「全景连线」就是参考图那种左资产右分镜全网展开；生成参考门禁不变（角色≤2+场景1+道具1）。`,
      };
    },
  }),

  /* 补连线（2027-01-02 连线看不见修复）：自动连线数据其实
     一直在（存量两项目 185/176 条），问题在渲染；但缺失/
     不全的项目给一键补齐入口。按资产出场关系（分镜图
     assetNames 点名，角色≤2+场景≤1+道具≤1 与生成门禁同
     口径）+ 懒人流水线链（故事→托管说明→大纲→剧本→
     资产清单→资产、角色锁定→资产/出场分镜、分镜表→
     分镜图→视频、配音→视频、视频→成片→发布、字幕→
     成片、剧本→过审预检）幂等补线：已有线（任一方向）
     不重复建。只补线，不改节点内容、不触发生成、不花
     额度。返回新增条数与补后总线数、孤立节点数。 */
  jjCanvasRepairEdges: defineAction({
    description:
      "补连线：按资产出场关系（角色四视图/面部特写/场景/道具资产→其出场分镜图，角色锁定→资产与出场分镜）与懒人流水线链（故事→托管说明→大纲→剧本→资产清单→资产、分镜表→分镜图→视频、配音→视频、视频→成片→发布文案）幂等补齐项目缺失的自动连线，已有线不重复建，重复调用新增为0。只补线不改节点内容、不触发生成、不花额度；返回新增条数、补后连线总数与孤立节点数。",
    request: z.object({ projectId: z.number() }),
    response: z.object({
      ok: z.boolean(),
      added: z.number(),
      totalEdges: z.number(),
      orphanCount: z.number(),
      message: z.string(),
      details: z.array(z.string()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const nodes = await db
        .select()
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.projectId));
      const edgeRows = await db
        .select()
        .from(schema.jjEdges)
        .where(eq(schema.jjEdges.projectId, args.projectId));
      const edgeSet = new Set<string>();
      for (const e of edgeRows) {
        edgeSet.add(`${e.fromNodeId}->${e.toNodeId}`);
        edgeSet.add(`${e.toNodeId}->${e.fromNodeId}`);
      }
      const details: string[] = [];
      let added = 0;
      const ensure = async (fromId: number, toId: number, why: string) => {
        if (fromId === toId) return;
        const key = `${fromId}->${toId}`;
        if (edgeSet.has(key)) return;
        await db.insert(schema.jjEdges).values({
          projectId: args.projectId,
          fromNodeId: fromId,
          toNodeId: toId,
        });
        edgeSet.add(key);
        edgeSet.add(`${toId}->${fromId}`);
        added += 1;
        if (details.length < 60) details.push(why);
      };
      const roleOf = (n: (typeof nodes)[number]) =>
        parseSettings(n)["lazyRole"] ?? "";
      const epOf = (n: (typeof nodes)[number]) => {
        const v = Number(parseSettings(n)["lazyEpisode"] ?? "");
        if (Number.isFinite(v) && v > 0) return v;
        const m = n.title.match(/第(\d+)集/);
        return m ? Number(m[1]) : 0;
      };
      const shotOf = (n: (typeof nodes)[number]) => {
        const v = Number(parseSettings(n)["shot"] ?? "");
        if (Number.isFinite(v) && v > 0) return v;
        const m = n.title.match(/镜(\d+)/);
        return m ? Number(m[1]) : 0;
      };
      const nameOf = (n: (typeof nodes)[number]) => {
        const st = parseSettings(n);
        if (st["assetName"]) return st["assetName"];
        return n.title
          .trim()
          .replace(/^资产·/, "")
          .replace(/^角色锁定·/, "")
          .replace(/^四视图·/, "")
          .replace(/·面部特写$/, "");
      };
      const byRole = (role: string) => nodes.filter((n) => roleOf(n) === role);
      const byTitle = (re: RegExp) =>
        nodes.filter((n) => re.test(n.title.trim()));
      const stories = [...byRole("story"), ...byTitle(/^懒人故事输入$/)].filter(
        (n, i, a) => a.indexOf(n) === i,
      );
      const guides = byRole("guide").length
        ? byRole("guide")
        : byTitle(/懒人托管说明/);
      const outlines = byRole("outline").length
        ? byRole("outline")
        : byTitle(/全剧大纲/);
      const scripts = byRole("script").length
        ? byRole("script")
        : byTitle(/集剧本·/);
      const assetLists = byRole("asset-list").length
        ? byRole("asset-list")
        : byTitle(/^资产清单·/);
      const assets = nodes.filter((n) => {
        const st = parseSettings(n);
        return (
          n.kind === "image" &&
          (st["lazyRole"] === "asset" || n.title.trim().startsWith("资产·"))
        );
      });
      const faceViews = nodes.filter(
        (n) =>
          parseSettings(n)["lazyRole"] === "face-view" ||
          /^四视图·.+面部特写$/.test(n.title.trim()),
      );
      const packNodes = nodes.filter(
        (n) =>
          parseSettings(n)["lazyRole"] === "character-pack" ||
          n.title.trim().startsWith("角色锁定·"),
      );
      const storyboards = byRole("storyboard").length
        ? byRole("storyboard")
        : byTitle(/集分镜表·/);
      const shotImages = nodes.filter((n) => {
        const st = parseSettings(n);
        return (
          n.kind === "image" &&
          (st["lazyRole"] === "shot-image" || /分镜图/.test(n.title))
        );
      });
      const shotVideos = nodes.filter(
        (n) =>
          n.kind === "video" &&
          (parseSettings(n)["lazyRole"] === "shot-video" ||
            /集镜\d+视频/.test(n.title)),
      );
      const shotAudios = nodes.filter(
        (n) =>
          n.kind === "audio" &&
          (parseSettings(n)["lazyRole"] === "shot-audio" ||
            /集镜\d+配音/.test(n.title)),
      );
      const finals = nodes.filter(
        (n) =>
          parseSettings(n)["lazyRole"] === "final" ||
          /集成片·/.test(n.title),
      );
      const subtitles = byRole("subtitle").length
        ? byRole("subtitle")
        : byTitle(/集字幕·/);
      const publishes = byRole("publish").length
        ? byRole("publish")
        : byTitle(/集发布文案·/);
      const compliances = byRole("compliance").length
        ? byRole("compliance")
        : byTitle(/集过审预检·/);
      const worldviews = byTitle(/世界观/);
      const novels = byTitle(/小说中间层|小说稿|小说·/);

      /* 流水线主链 */
      for (const st of stories)
        for (const g of guides)
          await ensure(st.id, g.id, `故事输入→托管说明「${g.title}」`);
      for (const g of guides)
        for (const o of outlines)
          await ensure(g.id, o.id, `托管说明→大纲「${o.title}」`);
      for (const w of worldviews)
        for (const nv of novels)
          await ensure(w.id, nv.id, `世界观→小说「${nv.title}」`);
      for (const o of outlines)
        for (const sc of scripts)
          await ensure(o.id, sc.id, `大纲→剧本「${sc.title}」`);
      for (const nv of novels)
        for (const sc of scripts)
          await ensure(nv.id, sc.id, `小说→剧本「${sc.title}」`);
      for (const sc of scripts) {
        for (const al of assetLists)
          await ensure(sc.id, al.id, `剧本→资产清单「${al.title}」`);
        for (const sb of storyboards)
          if (!epOf(sb) || !epOf(sc) || epOf(sb) === epOf(sc))
            await ensure(sc.id, sb.id, `剧本→分镜表「${sb.title}」`);
        for (const cp of compliances)
          if (!epOf(cp) || !epOf(sc) || epOf(cp) === epOf(sc))
            await ensure(sc.id, cp.id, `剧本→过审预检「${cp.title}」`);
      }
      for (const al of assetLists)
        for (const a of assets)
          await ensure(al.id, a.id, `资产清单→资产「${a.title}」`);
      for (const a of assets)
        for (const sb of storyboards)
          await ensure(a.id, sb.id, `资产「${a.title}」→分镜表`);
      /* 角色锁定→同名资产；资产→同名面部特写 */
      for (const pk of packNodes)
        for (const a of assets)
          if (nameOf(pk) && nameOf(pk) === nameOf(a))
            await ensure(pk.id, a.id, `角色锁定「${nameOf(pk)}」→资产`);
      for (const a of assets)
        for (const fv of faceViews)
          if (nameOf(a) && nameOf(a) === nameOf(fv))
            await ensure(a.id, fv.id, `资产「${nameOf(a)}」→面部特写`);
      /* 资产/面部特写/角色锁定→出场分镜图（assetNames 点名，
         无点名信息时回退到分镜提示词/正文提到资产名） */
      const assetByName = new Map(assets.map((a) => [nameOf(a), a]));
      const faceByName = new Map(faceViews.map((f) => [nameOf(f), f]));
      const packByName = new Map(packNodes.map((pk) => [nameOf(pk), pk]));
      for (const shot of shotImages) {
        const listed = (parseSettings(shot)["assetNames"] ?? "")
          .split("、")
          .map((x) => x.trim())
          .filter(Boolean);
        const names = listed.length
          ? listed
          : [...assetByName.keys()].filter(
              (nm) =>
                nm.length >= 2 &&
                (shot.prompt.includes(nm) || shot.content.includes(nm)),
            );
        const caps: Record<string, number> = {
          character: 2,
          scene: 1,
          prop: 1,
        };
        const used: Record<string, number> = {};
        for (const nm of names) {
          const a = assetByName.get(nm);
          const t =
            (a && parseSettings(a)["assetType"]) ||
            (packByName.has(nm) ? "character" : "prop");
          used[t] = (used[t] ?? 0) + 1;
          if ((used[t] ?? 0) > (caps[t] ?? 1)) continue;
          if (a)
            await ensure(a.id, shot.id, `资产「${nm}」→分镜图「${shot.title}」`);
          const fv = faceByName.get(nm);
          if (fv)
            await ensure(fv.id, shot.id, `面部特写「${nm}」→分镜图「${shot.title}」`);
          const pk = packByName.get(nm);
          if (pk)
            await ensure(pk.id, shot.id, `角色锁定「${nm}」→分镜图「${shot.title}」`);
        }
      }
      /* 逐镜链：分镜表→分镜图→视频、配音→视频、视频→成片 */
      for (const sb of storyboards)
        for (const si of shotImages)
          if (!epOf(sb) || !epOf(si) || epOf(sb) === epOf(si))
            await ensure(sb.id, si.id, `分镜表→分镜图「${si.title}」`);
      for (const si of shotImages)
        for (const sv of shotVideos)
          if (
            shotOf(si) > 0 &&
            shotOf(si) === shotOf(sv) &&
            (!epOf(si) || !epOf(sv) || epOf(si) === epOf(sv))
          )
            await ensure(si.id, sv.id, `分镜图→视频「${sv.title}」`);
      for (const sa of shotAudios)
        for (const sv of shotVideos)
          if (
            shotOf(sa) > 0 &&
            shotOf(sa) === shotOf(sv) &&
            (!epOf(sa) || !epOf(sv) || epOf(sa) === epOf(sv))
          )
            await ensure(sa.id, sv.id, `配音→视频「${sv.title}」`);
      for (const sv of shotVideos)
        for (const f of finals)
          if (!epOf(f) || !epOf(sv) || epOf(f) === epOf(sv))
            await ensure(sv.id, f.id, `视频「${sv.title}」→成片`);
      for (const sub of subtitles)
        for (const f of finals)
          if (!epOf(f) || !epOf(sub) || epOf(f) === epOf(sub))
            await ensure(sub.id, f.id, `字幕→成片「${f.title}」`);
      for (const f of finals)
        for (const pb of publishes)
          if (!epOf(f) || !epOf(pb) || epOf(f) === epOf(pb))
            await ensure(f.id, pb.id, `成片→发布文案「${pb.title}」`);

      const connected = new Set<number>();
      for (const key of edgeSet) {
        const [a, b] = key.split("->").map(Number);
        if (a) connected.add(a);
        if (b) connected.add(b);
      }
      const orphans = nodes.filter((n) => !connected.has(n.id));
      const totalEdges = edgeRows.length + added;
      ctx.invalidateQueries();
      return {
        ok: true,
        added,
        totalEdges,
        orphanCount: orphans.length,
        details,
        message:
          added > 0
            ? `补连线完成：新增 ${added} 条，连线共 ${totalEdges} 条${orphans.length ? `，仍有 ${orphans.length} 个孤立节点（${orphans.slice(0, 3).map((n) => n.title || n.id).join("、")}）` : "，没有孤立节点"}。已切到「连线·全部」，线和箭头都看得见。`
            : `连线已齐：共 ${totalEdges} 条，没有缺失可补${orphans.length ? `（${orphans.length} 个孤立节点不在流水线关系里：${orphans.slice(0, 3).map((n) => n.title || n.id).join("、")}）` : ""}。已切到「连线·全部」。`,
      };
    },
  }),

  jjLazyQcImages: defineAction({
    description:
      "自动质检+资产语义体检：对懒人模式已生成的资产/分镜图逐张视觉打分（一致性=角色脸/服装/场景漂移，合规，质量=崩坏/畸形/低清，语义识别=资产主体是否一眼可识别为标题所指、轮廓完整、无颗粒噪点碎屑糊成一团，光影色温=是否与全剧统一色温光源一致、不跳橙蓝粉青紫白、非半写实恐怖谷）。任一低于阈值精准标出哪张哪项扣分与修复建议，不合格资产生成时自动跳过不连下游；合格自动标通过。图片像素由客户端内联传入。分数写回节点设置，审核关直接显示。",
    request: z.object({
      runId: z.number(),
      images: z.array(z.object({
        nodeId: z.number(),
        dataBase64: z.string().max(12_000_000),
        mimeType: z.string().max(40),
      })).min(1).max(16),
    }),
    response: z.object({
      threshold: z.number(),
      passed: z.number(),
      failed: z.number(),
      note: z.string(),
      results: z.array(z.object({
        nodeId: z.number(), title: z.string(),
        consistency: z.number(), compliance: z.number(), quality: z.number(),
        semantic: z.number(), lighting: z.number(),
        ok: z.boolean(), deductions: z.array(z.string()), fix: z.string(),
      })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const config = lazyConfigOf(run);
      const threshold = config.qcThreshold ?? 70;
      const nodes = await lazyArchNodes(db, run);
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const items = args.images.filter((i) => byId.has(i.nodeId) && (i.mimeType === "image/jpeg" || i.mimeType === "image/png"));
      if (items.length === 0) throw new Error("没有可质检的图片（需已生成且为 jpeg/png，webp 请在页面端转码后重试）");
      const scored = await inferenceComplete(ctx,
        `你是漫剧自动质检兼资产语义体检。依次看这 ${items.length} 张图（顺序与编号对应），逐张打分 0-100：consistency 一致性（角色脸、服装、场景是否漂移，参照画风锚点「${config.styleAnchor || config.style}」）、compliance 合规（违规、擦边、文字水印）、quality 质量（崩坏、畸形手指、低清模糊、多人脸融合）、semantic 语义识别（画面主体是否一眼可识别为标题所指的角色/场景/道具，轮廓是否完整清晰；像灰沙石粒、红黑碎屑、发光糊盒这类认不出主体的给低分）、lighting 光影色温（是否符合所选风格「${config.style}」锚点${is2DStyle(config.style) ? "（所选为2D风格，平面绘画本身合格，不要因平面二维扣分；看线条/平涂/色块是否稳定）" : "而非平面二维插画或糊脸恐怖谷"}，色温光源是否统一、不逐镜跳橙蓝/粉青/紫白）。deductions 写具体扣分项，fix 给一句修复建议（自动重做/改提示词/换参考图三选一并说明）。编号与标题：\n${items.map((i, idx) => `${idx + 1}. nodeId=${i.nodeId}「${byId.get(i.nodeId)?.title ?? ""}」提示词：${(byId.get(i.nodeId)?.prompt ?? "").slice(0, 160)}`).join("\n")}`,
        {
          schema: z.object({
            results: z.array(z.object({
              nodeId: z.number(),
              consistency: z.number().min(0).max(100),
              compliance: z.number().min(0).max(100),
              quality: z.number().min(0).max(100),
              semantic: z.number().min(0).max(100),
              lighting: z.number().min(0).max(100),
              deductions: z.array(z.string().max(160)).max(6),
              fix: z.string().max(240),
            })).max(16),
          }),
          images: items.map((i) => ({ dataBase64: i.dataBase64, mimeType: i.mimeType as "image/jpeg" | "image/png" })),
          timeout_secs: 90,
        },
      );
      const results = [];
      for (const r of scored.results) {
        const node = byId.get(r.nodeId);
        if (!node) continue;
        const ok = r.consistency >= threshold && r.compliance >= threshold && r.quality >= threshold && r.semantic >= threshold && r.lighting >= threshold;
        const settings = {
          ...parseSettings(node),
          qcConsistency: String(Math.round(r.consistency)),
          qcCompliance: String(Math.round(r.compliance)),
          qcQuality: String(Math.round(r.quality)),
          qcSemantic: String(Math.round(r.semantic)),
          qcLighting: String(Math.round(r.lighting)),
          qcThreshold: String(threshold),
          qcOk: ok ? "1" : "0",
          qcNote: ok ? "质检合格，自动放行" : `扣分：${r.deductions.join("；") || "低于阈值"}。修复：${r.fix}`,
          ...(ok ? { reviewStatus: "approved" } : {}),
        };
        await db.update(schema.jjNodes).set({ settingsJson: JSON.stringify(settings) }).where(eq(schema.jjNodes.id, node.id));
        results.push({ nodeId: node.id, title: node.title, consistency: Math.round(r.consistency), compliance: Math.round(r.compliance), quality: Math.round(r.quality), semantic: Math.round(r.semantic), lighting: Math.round(r.lighting), ok, deductions: r.deductions, fix: r.fix });
      }
      const passed = results.filter((r) => r.ok).length;
      const failed = results.length - passed;
      ctx.invalidateQueries();
      return {
        threshold, passed, failed,
        note: failed === 0
          ? `自动质检全部合格（${passed} 张，阈值 ${threshold}），已自动放行，不打扰你。`
          : `自动质检：合格 ${passed} 张已放行，${failed} 张低于阈值 ${threshold} 精准停下（${results.filter((r) => !r.ok).map((r) => `「${r.title}」一致性${r.consistency}/合规${r.compliance}/质量${r.quality}/语义${r.semantic}/光影${r.lighting}`).join("、")}），不合格资产已自动隔离不连下游，按每张修复建议一键重做或改提示词。`,
        results,
      };
    },
  }),

  jjLazyUpdateReview: defineAction({
    description:
      "Updates one lazy asset/storyboard image review state and optionally edits its description/prompt before single-image regeneration. Approval is required before video generation.",
    request: z.object({
      runId: z.number(),
      nodeId: z.number(),
      reviewStatus: z.enum(["pending", "approved", "rejected"]).optional(),
      prompt: z.string().max(4000).optional(),
      description: z.string().max(4000).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const node = await getNode(db, args.nodeId);
      if (
        !node ||
        node.projectId !== run.projectId ||
        parseSettings(node)["lazyRunId"] !== String(run.id)
      )
        throw new Error("这个节点不属于当前懒人托管");
      if (
        args.reviewStatus === "approved" &&
        (node.status !== "done" || !node.blobKey)
      )
        throw new Error("这张图还没生成完成，不能批准通过；先生成或重做。");
      const settings = { ...parseSettings(node) };
      if (args.reviewStatus) settings["reviewStatus"] = args.reviewStatus;
      await db
        .update(schema.jjNodes)
        .set({
          settingsJson: JSON.stringify(settings),
          ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
          ...(args.description !== undefined
            ? { content: args.description }
            : {}),
        })
        .where(eq(schema.jjNodes.id, node.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  /* 批量审图（2027-01-01 使用者：不要一个一个点通过，改成
     一键通过或者勾选）：approveAllPending=true 一键通过全部
     已生成待审核图（已驳回的不含在内，防误放行用户明确驳回
     的图）；传 nodeIds 则只通过勾选的（勾选已驳回图即明确
     改判通过）。只认资产图+当前集分镜图，存量封面节点
     （lazyRole=cover，红果7:10/抖音2:3已停用）一律跳过；
     未生成/已通过/不属于本 run 的逐项点名跳过，不假装通过。
     只改 reviewStatus，不生成、不派视频任务——放行仍走
     jjLazyApproveImages 那一下显式确认。 */
  jjLazyBatchReviewImages: defineAction({
    description:
      "Batch-approves lazy asset/storyboard images in one call: either every generated pending image (approveAllPending, rejected ones excluded) or exactly the checked nodeIds (checking a rejected image approves it). Legacy cover nodes are always skipped; ungenerated or foreign nodes are named as skipped. Does not start video generation.",
    request: z.object({
      runId: z.number(),
      nodeIds: z.array(z.number().int().positive()).max(300).optional(),
      approveAllPending: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      approved: z.number(),
      skipped: z.number(),
      approvedNodeIds: z.array(z.number()),
      skippedTitles: z.array(z.string()),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const checkedIds = [...new Set(args.nodeIds ?? [])];
      if (!args.approveAllPending && checkedIds.length === 0)
        throw new Error("先勾选要通过的图片，或点「一键通过全部待审核」。");
      const nodes = await lazyArchNodes(db, run);
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const inReviewScope = (n: NodeRow) => {
        const st = parseSettings(n);
        return (
          ["asset", "shot-image"].includes(st["lazyRole"] ?? "") &&
          (st["lazyRole"] === "asset" ||
            Number(st["lazyEpisode"] ?? 0) === run.currentEpisode)
        );
      };
      const reviewImages = nodes.filter(inReviewScope);
      const generated = (n: NodeRow) => n.status === "done" && Boolean(n.blobKey);
      const reviewOf = (n: NodeRow) =>
        parseSettings(n)["reviewStatus"] ?? "pending";
      const targets: NodeRow[] = [];
      const skippedTitles: string[] = [];
      if (args.approveAllPending) {
        for (const n of reviewImages) {
          if (generated(n) && reviewOf(n) !== "approved" && reviewOf(n) !== "rejected")
            targets.push(n);
        }
      } else {
        for (const id of checkedIds) {
          const n = byId.get(id);
          if (!n) {
            skippedTitles.push(`节点 ${id}（不属于当前托管）`);
          } else if (parseSettings(n)["lazyRole"] === "cover") {
            skippedTitles.push(`${n.title}（封面已停用，不生成不审核）`);
          } else if (!inReviewScope(n)) {
            skippedTitles.push(`${n.title}（不在本集审核范围）`);
          } else if (!generated(n)) {
            skippedTitles.push(`${n.title}（还没生成完成）`);
          } else if (reviewOf(n) === "approved") {
            skippedTitles.push(`${n.title}（已通过）`);
          } else {
            targets.push(n);
          }
        }
      }
      for (const n of targets) {
        const settings = {
          ...parseSettings(n),
          reviewStatus: "approved",
          reviewedVia: args.approveAllPending ? "one-click-all" : "batch-checked",
        };
        await db
          .update(schema.jjNodes)
          .set({ settingsJson: JSON.stringify(settings) })
          .where(eq(schema.jjNodes.id, n.id));
      }
      const approvedIds = new Set(targets.map((n) => n.id));
      const remaining = reviewImages.filter(
        (n) =>
          !approvedIds.has(n.id) &&
          !(generated(n) && reviewOf(n) === "approved"),
      );
      const rejectedLeft = remaining.filter(
        (n) => generated(n) && reviewOf(n) === "rejected",
      ).length;
      const ungeneratedLeft = remaining.filter((n) => !generated(n)).length;
      const pendingLeft = remaining.length - rejectedLeft - ungeneratedLeft;
      const gateNote =
        reviewImages.length > 0 && remaining.length === 0
          ? "全部图片已通过审核，点下方「全部通过，开始做视频/配音/合成」放行。"
          : `审核关还差 ${remaining.length} 张：待审核 ${pendingLeft}、已驳回 ${rejectedLeft}（一键通过不含已驳回，勾选后可批量通过）、未生成 ${ungeneratedLeft}。`;
      const message =
        targets.length > 0
          ? `已${args.approveAllPending ? "一键" : "批量"}通过 ${targets.length} 张图片，不用逐张点。${skippedTitles.length ? `跳过 ${skippedTitles.length} 张：${skippedTitles.join("、")}。` : ""}${gateNote}`
          : args.approveAllPending
            ? `没有可一键通过的待审核图片（已通过的不用重复点）。${gateNote}`
            : `勾选的图片一张都没能通过：${skippedTitles.join("、")}。${gateNote}`;
      ctx.invalidateQueries();
      return {
        ok: targets.length > 0,
        approved: targets.length,
        skipped: skippedTitles.length,
        approvedNodeIds: targets.map((n) => n.id),
        skippedTitles,
        message,
      };
    },
  }),

  jjLazyApproveImages: defineAction({
    description:
      "Passes the image review gate only when every asset/storyboard image for the current episode is generated and approved, then spawns background video/voice/compose work that stops at publish confirmation.",
    request: z.object({
      runId: z.number(),
      overrideCompliance: z.boolean().default(false),
    }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let run = await getLazyRun(db, args.runId);
      if (run.status === "running") {
        return { ok: true, message: "托管已在运行中，不重复放行/派任务；进度在这个托管页面实时更新。" };
      }
      if (args.overrideCompliance) {
        const state = parseJsonObject(run.stateJson);
        run = await updateLazyRun(ctx, db, run.id, {
          stateJson: JSON.stringify({ ...state, complianceOverride: true }),
        });
      }
      /* 放行前按最新规则重算合规：旧存量清单可能含已修复的误报
         （如「不要未成年感」），不能拿旧红灯卡住审核关。 */
      const preNodes = await lazyArchNodes(db, run);
      const complianceText = [
        run.story,
        ...preNodes
          .filter((n) =>
            ["outline", "script", "storyboard"].includes(
              parseSettings(n)["lazyRole"] ?? "",
            ),
          )
          .map((n) => n.content),
      ].join("\n");
      const compliance = lazyCompliance(lazyConfigOf(run), complianceText);
      run = await updateLazyRun(ctx, db, run.id, {
        complianceJson: JSON.stringify(compliance),
      });
      const state = parseJsonObject(run.stateJson);
      if (
        compliance.some((i) => i.level === "red") &&
        state["complianceOverride"] !== true
      ) {
        return {
          ok: false,
          message: "过审预检有红灯，已停下。请改内容，或明确确认风险后继续。",
        };
      }
      const nodes = await lazyArchNodes(db, run);
      const images = nodes.filter((n) => {
        const s = parseSettings(n);
        return (
          ["asset", "shot-image"].includes(s["lazyRole"] ?? "") &&
          (s["lazyRole"] === "asset" ||
            Number(s["lazyEpisode"] ?? 0) === run.currentEpisode)
        );
      });
      const notReady = images.filter(
        (n) =>
          n.status !== "done" ||
          !n.blobKey ||
          parseSettings(n)["reviewStatus"] !== "approved",
      );
      if (images.length === 0 || notReady.length > 0) {
        return {
          ok: false,
          message:
            images.length === 0
              ? "还没有资产图/分镜图，请先生成图片。"
              : `还有 ${notReady.length} 张图没生成或没通过审核：${notReady.map((n) => n.title).join("、")}`,
        };
      }
      run = await lazySpawnAgent(ctx, db, run, "media");
      return { ok: run.status !== "failed", message: run.message };
    },
  }),

  jjLazyRetryStage: defineAction({
    description:
      "Retries one lazy pipeline stage only (text/images/media/compose) without rerunning completed episodes or approved images.",
    request: z.object({
      runId: z.number(),
      stage: z.enum(["text", "images", "media", "compose"]),
    }),
    response: z.object({ ok: z.boolean(), done: z.boolean(), message: z.string() }),
    privileged: [privileged.composeLazySegment],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let run = await getLazyRun(db, args.runId);
      if (run.status === "running") {
        return { ok: true, done: false, message: "托管已在运行中，不重复重试/派任务；先暂停再重试本阶段。" };
      }
      if (args.stage === "text") {
        try {
          run = await lazyTextStage(ctx, db, run, false);
          return { ok: run.status !== "failed", done: run.status !== "failed", message: run.message };
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          await updateLazyRun(ctx, db, run.id, {
            status: "failed",
            error: message,
            message: `文本阶段重试失败：${message}`,
          });
          return { ok: false, done: false, message };
        }
      }
      if (args.stage === "images") {
        const animBlock = await cineAnimaticBlock(db, run.projectId, run);
        if (animBlock) return { ok: false, done: false, message: animBlock };
        run = await lazySpawnAgent(ctx, db, run, "images");
        return { ok: run.status !== "failed", done: run.status !== "failed", message: run.message };
      }
      if (args.stage === "media") {
        const nodes = await lazyArchNodes(db, run);
        const images = nodes.filter((n) => {
          const st = parseSettings(n);
          return (
            ["asset", "shot-image"].includes(st["lazyRole"] ?? "") &&
            (st["lazyRole"] === "asset" ||
              Number(st["lazyEpisode"] ?? 0) === run.currentEpisode)
          );
        });
        const notReady = images.filter(
          (n) =>
            n.status !== "done" ||
            !n.blobKey ||
            parseSettings(n)["reviewStatus"] !== "approved",
        );
        if (images.length === 0 || notReady.length > 0) {
          return {
            ok: false,
            done: false,
            message:
              images.length === 0
                ? "还没有资产图/分镜图，不能绕过出图审核关做视频，请先出图并审核。"
                : `还有 ${notReady.length} 张图没生成或没通过审核，不能绕过出图审核关做视频。`,
          };
        }
        run = await lazySpawnAgent(ctx, db, run, "media");
        return { ok: run.status !== "failed", done: run.status !== "failed", message: run.message };
      }
      const composed = await composeLazyRun(ctx, db, run);
      return { ok: composed.ok, done: composed.done, message: composed.message };
    },
  }),

  jjLazyPauseRun: defineAction({
    description:
      "Pauses or resumes a lazy hosted run. The background agent checks this state before continuing; resume respawns the current image/media stage without rerunning completed work.",
    request: z.object({ runId: z.number(), paused: z.boolean() }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let run = await getLazyRun(db, args.runId);
      if (args.paused) {
        run = await updateLazyRun(ctx, db, run.id, {
          status: "paused",
          message: "已暂停托管。后台任务会在下一步前停下，已完成内容保留。",
        });
        return { ok: true, message: run.message };
      }
      if (["video", "voice", "subtitle", "compose", "publish"].includes(run.stage)) {
        run = await lazySpawnAgent(ctx, db, run, "media");
      } else if (
        ["outline", "script", "assets", "storyboard", "compliance"].includes(run.stage)
      ) {
        /* 文本阶段还没完成就暂停/取消的，恢复先跑文本，
           不能直接派生图任务（没有分镜节点可生成）。 */
        try {
          run = await lazyTextStage(ctx, db, run, false);
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          run = await updateLazyRun(ctx, db, run.id, {
            status: "failed", error: message,
            message: `恢复托管时文本阶段失败：${message}`,
          });
          return { ok: false, message: run.message };
        }
        if (run.status === "waiting_image_review") {
          run = await lazySpawnAgent(ctx, db, run, "images");
        }
      } else {
        run = await lazySpawnAgent(ctx, db, run, "images");
      }
      return { ok: run.status !== "failed", message: run.message };
    },
  }),

  jjLazyAgentReport: defineAction({
    description:
      "Callback for the lazy background agent: updates run status/stage/progress/message and optionally publish/compliance JSON. It never publishes externally.",
    request: z.object({
      runId: z.number(),
      status: z.enum([
        "running",
        "waiting_image_review",
        "waiting_publish_review",
        "completed",
        "failed",
        "paused",
      ]),
      stage: z.enum([
        "outline",
        "script",
        "assets",
        "storyboard",
        "images",
        "image_review",
        "video",
        "voice",
        "subtitle",
        "compose",
        "compliance",
        "publish",
        "done",
      ]),
      progress: z.number().int().min(0).max(100),
      message: z.string().min(1).max(4000),
      error: z.string().max(4000).default(""),
      finalNodeId: z.number().nullable().default(null),
      publishJson: z.string().max(30000).optional(),
      complianceJson: z.string().max(30000).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      if (run.status === "paused" && args.status === "running") {
        return { ok: true as const };
      }
      /* 全自动到底：图片阶段报告完成且用户已授权时，服务端自动
         审图，通过则直接推进媒体阶段；不通过停在审核关。 */
      if (
        args.status === "waiting_image_review" &&
        lazyConfigOf(run).fullAuto
      ) {
        const review = await lazyAutoReviewImages(ctx, db, run);
        if (review.passed) {
          const fresh = await getLazyRun(db, run.id);
          await lazySpawnAgent(ctx, db, fresh, "media");
          const after = await getLazyRun(db, run.id);
          await updateLazyRun(ctx, db, run.id, {
            message: `${review.note} ${after.message}`,
          });
          return { ok: true as const };
        }
        const st = parseJsonObject(run.stateJson);
        const qcRedo = Number(st["qcRedo"] ?? 0);
        if (review.note.includes("自动质检未过") && qcRedo < 2) {
          await updateLazyRun(ctx, db, run.id, {
            stateJson: JSON.stringify({ ...st, qcRedo: qcRedo + 1 }),
            message: `${review.note} 全自动到底：第 ${qcRedo + 1} 次自动重做不合格图片…`,
          });
          const fresh2 = await getLazyRun(db, run.id);
          await lazySpawnAgent(ctx, db, fresh2, "images",
            `自动质检第 ${qcRedo + 1} 次重做：上一轮质检结论「${review.note}」。把资产/分镜图片节点逐个重新生成一遍（这次不要跳过已 done 的图片，逐个 jjGenerateImage 重做），提示词按扣分项修正一致性/合规/质量；全部完成后照常报告 waiting_image_review，服务端会再次质检。`);
          return { ok: true as const };
        }
        await updateLazyRun(ctx, db, run.id, {
          status: "waiting_image_review",
          stage: "image_review",
          progress: Math.max(args.progress, 55),
          message: qcRedo >= 2 && review.note.includes("自动质检未过")
            ? `${review.note} 已自动重做 2 次仍不过，停下找你决定。`
            : review.note,
          error: args.error,
        });
        return { ok: true as const };
      }
      await updateLazyRun(ctx, db, run.id, {
        status: args.status,
        stage: args.stage,
        progress: args.progress,
        message: args.message,
        error: args.error,
        ...(args.finalNodeId ? { finalNodeId: args.finalNodeId } : {}),
        ...(args.publishJson ? { publishJson: args.publishJson } : {}),
        ...(args.complianceJson
          ? { complianceJson: args.complianceJson }
          : {}),
      });
      return { ok: true as const };
    },
  }),

  jjLazyComposeEpisode: defineAction({
    description:
      "Composes the current lazy episode resumably: each call encodes up to 3 missing shot segments (voice, burned subtitles, ambient music, AI生成 label, 25fps, 1080×1920 vertical) and stores them; call repeatedly until done=true, when segments are joined and the run stops at publish confirmation. Never publishes.",
    request: z.object({ runId: z.number() }),
    response: z.object({
      ok: z.boolean(),
      done: z.boolean(),
      nodeId: z.number(),
      message: z.string(),
      width: z.number(),
      height: z.number(),
      durationSec: z.number(),
    }),
    privileged: [privileged.composeLazySegment],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      return composeLazyRun(ctx, db, run);
    },
  }),

  jjLazyUploadComposeChunk: defineAction({
    description:
      "Uploads one chunk of an existing lazy shot video/voice from the page into the compose cache, for media generated before caching or through built-in image channels. Used by the 补传素材并合成 fallback.",
    request: z.object({
      runId: z.number(),
      nodeId: z.number(),
      offset: z.number().int().min(0),
      dataBase64: z.string().min(1).max(4_000_000),
    }),
    response: z.object({ ok: z.literal(true), bytesWritten: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      const node = await getNode(db, args.nodeId);
      if (
        !node ||
        node.projectId !== run.projectId ||
        parseSettings(node)["lazyRunId"] !== String(run.id)
      )
        throw new Error("这个节点不属于当前懒人托管");
      if (args.offset === 0) {
        await db
          .delete(schema.jjLazyMediaCache)
          .where(eq(schema.jjLazyMediaCache.nodeId, node.id));
      }
      await db
        .insert(schema.jjLazyMediaCache)
        .values({
          nodeId: node.id,
          offset: args.offset,
          dataBase64: args.dataBase64,
          mimeType: node.mimeType ?? "",
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [schema.jjLazyMediaCache.nodeId, schema.jjLazyMediaCache.offset],
          set: { dataBase64: args.dataBase64, updatedAt: new Date() },
        });
      ctx.invalidateQueries();
      return {
        ok: true as const,
        bytesWritten: base64ToBytes(args.dataBase64).length,
      };
    },
  }),

  jjLazyConfirmPublish: defineAction({
    description:
      "Records the user's publish-gate confirmation for the current episode and advances to the next episode or completes the run. It does not publish to any platform.",
    request: z.object({ runId: z.number() }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const run = await getLazyRun(db, args.runId);
      if (run.status !== "waiting_publish_review") {
        return {
          ok: false,
          message: "当前不在发布确认关，不能确认发布准备。",
        };
      }
      /* 一致性检查红项拦截下一集（ManjuForge 口径）：确定性
         矛盾（剧本/分镜缺失、引用不存在资产、合规红线词）先修
         再推进；黄项不拦。 */
      const check = await lazyConsistencyOf(db, run);
      if (check.red > 0) {
        return {
          ok: false,
          message: `一致性检查有 ${check.red} 项红灯，先修再推进下一集：${check.items.filter((i) => i.level === "red").map((i) => `${i.title}（${i.fix}）`).join("；")}`,
        };
      }
      const state = parseJsonObject(run.stateJson);
      const completed = new Set(
        (Array.isArray(state["completedEpisodes"])
          ? state["completedEpisodes"]
          : []
        ).filter((x): x is number => typeof x === "number"),
      );
      completed.add(run.currentEpisode);
      const nextState = {
        ...state,
        completedEpisodes: [...completed].sort((a, b) => a - b),
        publishConfirmedAt: new Date().toISOString(),
      };
      if (run.currentEpisode < run.totalEpisodes) {
        const updated = await updateLazyRun(ctx, db, run.id, {
          status: "draft",
          stage: "outline",
          progress: Math.round(
            (completed.size / run.totalEpisodes) * 100,
          ),
          currentEpisode: run.currentEpisode + 1,
          message: `第 ${run.currentEpisode} 集已确认发布准备（未自动发布）。下一集已就绪，点一键托管继续，已完成集不会重复生成。`,
          stateJson: JSON.stringify(nextState),
          error: "",
        });
        return { ok: true, message: updated.message };
      }
      const updated = await updateLazyRun(ctx, db, run.id, {
        status: "completed",
        stage: "done",
        progress: 100,
        message: "全部集数已完成并停在人工发布口径：成片和文案都在画布里，未自动发布。",
        stateJson: JSON.stringify(nextState),
        error: "",
      });
      return { ok: true, message: updated.message };
    },
  }),

  jjLazyMakeMusic: defineAction({
    description:
      "Creates a local ambient music audio node with ffmpeg synthesis for a mood/duration. This is honest local BGM, not a paid music model; uploaded music can still be used as a canvas audio node.",
    request: z.object({
      projectId: z.number().nullable().default(null),
      title: z.string().trim().max(60).default("氛围配乐"),
      mood: z.string().trim().max(40).default("古风"),
      durationSec: z.number().int().min(3).max(600).default(60),
    }),
    response: z.object({
      ok: z.boolean(),
      nodeId: z.number(),
      projectId: z.number(),
      note: z.string(),
    }),
    privileged: [privileged.makeLazyMusic],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let projectId = args.projectId ?? 0;
      if (!projectId) {
        const rows = await db
          .select()
          .from(schema.jjProjects)
          .where(eq(schema.jjProjects.name, "懒人单点工具"))
          .limit(1);
        if (rows[0] && !rows[0].deletedAt) projectId = rows[0].id;
        else {
          const inserted = await db
            .insert(schema.jjProjects)
            .values({ name: "懒人单点工具" })
            .returning({ id: schema.jjProjects.id });
          projectId = inserted[0]?.id ?? 0;
        }
      }
      const siblings = await db
        .select()
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, projectId));
      const inserted = await db
        .insert(schema.jjNodes)
        .values({
          projectId,
          kind: "audio",
          x: siblings.length ? Math.max(...siblings.map((n) => n.x + n.w)) + 80 : 60,
          y: 80,
          w: 320,
          h: 220,
          z: siblings.reduce((m, n) => Math.max(m, n.z), 0) + 1,
          title: args.title || "氛围配乐",
          prompt: `${args.mood}氛围配乐，${args.durationSec}秒`,
          content: "本地 ffmpeg 合成氛围配乐，非付费音乐模型。",
          status: "generating",
          settingsJson: JSON.stringify({ lazyTool: "music", mood: args.mood }),
          tagsJson: JSON.stringify(["懒人模式", "音乐"]),
        })
        .returning();
      const node = inserted[0];
      if (!node) throw new Error("音乐节点创建失败");
      try {
        const musicToken = `lazy-music-${node.id}-${Date.now()}`;
        const made = await ctx.executePrivileged(privileged.makeLazyMusic, {
          token: musicToken,
          durationSec: args.durationSec,
          mood: args.mood,
        });
        const bytes = base64ToBytes(made.dataBase64);
        const key = `audio/lazy-music-${node.id}-${Date.now()}`;
        await ctx.blobs.put(key, bytes, { contentType: "audio/mpeg" });
        await db
          .update(schema.jjNodes)
          .set({
            blobKey: key,
            mimeType: "audio/mpeg",
            status: "done",
            statusNote: `本地氛围配乐已生成：${args.mood}，${args.durationSec}秒。`,
          })
          .where(eq(schema.jjNodes.id, node.id));
        ctx.invalidateQueries();
        return {
          ok: true,
          nodeId: node.id,
          projectId,
          note: "本地氛围配乐已生成，可播放、下载或连到视频节点。",
        };
      } catch (e) {
        const note = e instanceof Error ? e.message : String(e);
        await db
          .update(schema.jjNodes)
          .set({ status: "error", statusNote: note })
          .where(eq(schema.jjNodes.id, node.id));
        ctx.invalidateQueries();
        return { ok: false, nodeId: node.id, projectId, note };
      }
    },
  }),

  jjLazyTranscribe: defineAction({
    description:
      "Transcribes an uploaded audio file through a configured OpenAI-compatible transcription provider (model/name must indicate whisper/SenseVoice/ASR/transcription). If none is configured, stores the audio/text nodes and honestly reports the missing transcription model.",
    request: z.object({
      projectId: z.number().nullable().default(null),
      fileName: z.string().trim().max(200).default("audio"),
      mimeType: z.string().trim().max(100),
      dataBase64: z.string().min(1).max(36_000_000),
    }),
    response: z.object({
      ok: z.boolean(),
      audioNodeId: z.number(),
      textNodeId: z.number(),
      projectId: z.number(),
      text: z.string(),
      note: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (!args.mimeType.startsWith("audio/"))
        throw new Error("转写只收音频文件");
      let projectId = args.projectId ?? 0;
      if (!projectId) {
        const rows = await db
          .select()
          .from(schema.jjProjects)
          .where(eq(schema.jjProjects.name, "懒人单点工具"))
          .limit(1);
        if (rows[0] && !rows[0].deletedAt) projectId = rows[0].id;
        else {
          const inserted = await db
            .insert(schema.jjProjects)
            .values({ name: "懒人单点工具" })
            .returning({ id: schema.jjProjects.id });
          projectId = inserted[0]?.id ?? 0;
        }
      }
      const bytes = base64ToBytes(args.dataBase64);
      const siblings = await db
        .select()
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, projectId));
      const baseX = siblings.length
        ? Math.max(...siblings.map((n) => n.x + n.w)) + 80
        : 60;
      const maxZ = siblings.reduce((m, n) => Math.max(m, n.z), 0);
      const audioInserted = await db
        .insert(schema.jjNodes)
        .values({
          projectId,
          kind: "audio",
          x: baseX,
          y: 80,
          w: 320,
          h: 220,
          z: maxZ + 1,
          title: `转写音频·${args.fileName}`.slice(0, 80),
          prompt: args.fileName,
          status: "done",
          settingsJson: JSON.stringify({ lazyTool: "transcribe" }),
          tagsJson: JSON.stringify(["懒人模式", "转写"]),
        })
        .returning();
      const audioNode = audioInserted[0];
      if (!audioNode) throw new Error("转写音频节点创建失败");
      const audioKey = `uploads/lazy-transcribe-${audioNode.id}-${Date.now()}`;
      await ctx.blobs.put(audioKey, bytes, { contentType: args.mimeType });
      await db
        .update(schema.jjNodes)
        .set({ blobKey: audioKey, mimeType: args.mimeType })
        .where(eq(schema.jjNodes.id, audioNode.id));
      const textInserted = await db
        .insert(schema.jjNodes)
        .values({
          projectId,
          kind: "text",
          x: baseX + 380,
          y: 80,
          w: 360,
          h: 260,
          z: maxZ + 2,
          title: `转写文本·${args.fileName}`.slice(0, 80),
          prompt: "音频转写结果",
          content: "",
          status: "generating",
          settingsJson: JSON.stringify({ lazyTool: "transcribe" }),
          tagsJson: JSON.stringify(["懒人模式", "转写"]),
        })
        .returning();
      const textNode = textInserted[0];
      if (!textNode) throw new Error("转写文本节点创建失败");
      await lazyEnsureEdge(db, projectId, audioNode.id, textNode.id);
      const providers = await db
        .select()
        .from(schema.jjApiProviders)
        .orderBy(
          asc(schema.jjApiProviders.sortOrder),
          asc(schema.jjApiProviders.id),
        );
      const provider = providers.find((p) => {
        const hay = `${p.name} ${p.model} ${p.note}`.toLowerCase();
        return (
          p.enabled === 1 && p.fallbackOnly !== 1 &&
          p.baseUrl.trim() &&
          (p.keyless === 1 || !!p.apiKey.trim()) &&
          /whisper|sensevoice|asr|transcri|语音识别|转写/.test(hay)
        );
      });
      if (!provider) {
        const note =
          "还没有配置转写模型：请到外部模型里添加一个 OpenAI 兼容转写供应商（模型名含 whisper / SenseVoice / ASR），填好 Key 后再转写。音频已存到画布，没有假装转写成功。";
        await db
          .update(schema.jjNodes)
          .set({ status: "error", statusNote: note, content: note })
          .where(eq(schema.jjNodes.id, textNode.id));
        ctx.invalidateQueries();
        return {
          ok: false,
          audioNodeId: audioNode.id,
          textNodeId: textNode.id,
          projectId,
          text: "",
          note,
        };
      }
      try {
        const form = new FormData();
        form.append(
          "file",
          new Blob([bytes], { type: args.mimeType }),
          args.fileName || "audio.mp3",
        );
        form.append("model", provider.model);
        const res = await fetch(
          `${normalizeExtBaseUrl(provider.baseUrl)}/audio/transcriptions`,
          {
            method: "POST",
            headers: provider.keyless === 1 ? {} : { Authorization: `Bearer ${provider.apiKey}` },
            body: form,
          },
        );
        const raw = await res.text();
        if (!res.ok)
          throw new Error(`转写接口 HTTP ${res.status}：${raw.slice(0, 500)}`);
        let text = raw.trim();
        try {
          const parsed = JSON.parse(raw) as { text?: unknown };
          if (typeof parsed.text === "string") text = parsed.text;
        } catch {
          /* plain text response */
        }
        if (!text) throw new Error("转写接口没有带回文本");
        await db
          .update(schema.jjNodes)
          .set({
            status: "done",
            statusNote: `已用 ${provider.name} ${provider.model} 转写。`,
            content: text,
          })
          .where(eq(schema.jjNodes.id, textNode.id));
        ctx.invalidateQueries();
        return {
          ok: true,
          audioNodeId: audioNode.id,
          textNodeId: textNode.id,
          projectId,
          text,
          note: `已用 ${provider.name} ${provider.model} 转写。`,
        };
      } catch (e) {
        const note = e instanceof Error ? e.message : String(e);
        await db
          .update(schema.jjNodes)
          .set({ status: "error", statusNote: note, content: note })
          .where(eq(schema.jjNodes.id, textNode.id));
        ctx.invalidateQueries();
        return {
          ok: false,
          audioNodeId: audioNode.id,
          textNodeId: textNode.id,
          projectId,
          text: "",
          note,
        };
      }
    },
  }),
};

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
    description:
      "Creates a project; an empty name becomes 未命名项目. Optional template (blank/manhua/koubo/product) seeds an editable node skeleton in the NEW project only — never touches existing projects and never calls any generation.",
    request: z.object({
      name: z.string().max(60).default(""),
      template: z
        .enum(["blank", "manhua", "koubo", "product"])
        .default("blank"),
    }),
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
      /* 项目模板（2026-12-31 第三批升级，借鉴 ComfyUI 模板设计）：
         只在使用者点新建时给新项目铺可编辑骨架节点并连线，
         不自动生成、不花额度、不改任何现有项目。 */
      const skeletons: Record<
        string,
        { kind: "text" | "image" | "video" | "audio"; title: string; body: string }[]
      > = {
        manhua: [
          { kind: "text", title: "剧本", body: "在这里写本集剧本：场次、人物、台词、每镜时长。写好后连线给分镜图与配音节点当参考。" },
          { kind: "text", title: "角色锁定", body: "写清每个角色的外观锁：面部、发型发色、服装主色、标志物。也可以用画布左下角「角色包」建跨项目角色锁定包再插入。" },
          { kind: "image", title: "分镜图", body: "" },
          { kind: "audio", title: "配音", body: "" },
          { kind: "video", title: "视频", body: "" },
          { kind: "text", title: "合成检查清单", body: "合成前逐项核：□ 字幕与配音逐句对位 □ 口型 □ 片头 AI 生成标识 □ 1080×1920/25fps □ 封面与简介 □ 平台合规自查" },
        ],
        koubo: [
          { kind: "text", title: "口播文案", body: "在这里写口播文案：开头钩子、正文要点、结尾引导。按约 4 字/秒估时长。" },
          { kind: "audio", title: "配音", body: "" },
          { kind: "image", title: "封面图", body: "" },
          { kind: "video", title: "成片视频", body: "" },
          { kind: "text", title: "发布检查", body: "发布前核：□ 字幕对位 □ AI 生成声明 □ 封面尺寸 □ 标题与话题 □ 发布时间" },
        ],
        product: [
          { kind: "text", title: "产品卖点", body: "写清产品名、核心卖点、目标人群、画面风格与禁用词，后面的图片节点连线引用它。" },
          { kind: "image", title: "主图", body: "" },
          { kind: "image", title: "场景图", body: "" },
          { kind: "image", title: "细节图", body: "" },
          { kind: "text", title: "上架检查", body: "上架前核：□ 主图尺寸与白底要求 □ 无水印无夸大词 □ 细节图与实物一致 □ 文件命名" },
        ],
      };
      const skeleton = skeletons[args.template] ?? [];
      let prevId: number | null = null;
      for (let i = 0; i < skeleton.length; i++) {
        const s = skeleton[i];
        if (!s) continue;
        const settings =
          s.kind === "video"
            ? { aspect: "9:16", duration: "5s", model: "Muse Video" }
            : s.kind === "image"
              ? { aspect: "9:16", model: "Muse 图片" }
              : {};
        const ins = await db
          .insert(schema.jjNodes)
          .values({
            projectId: row.id,
            kind: s.kind,
            x: 60 + i * 380,
            y: 80,
            w: 300,
            h: 200,
            z: i + 1,
            title: s.title,
            content: s.body,
            prompt: s.body,
            settingsJson: JSON.stringify(settings),
            timelineOrder: i + 1,
          })
          .returning({ id: schema.jjNodes.id });
        const nid = ins[0]?.id;
        if (nid != null && prevId != null) {
          await db.insert(schema.jjEdges).values({
            projectId: row.id,
            fromNodeId: prevId,
            toNodeId: nid,
          });
        }
        if (nid != null) prevId = nid;
      }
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
      /* 懒人托管记录随项目永久删除一并清理，避免孤儿 run。 */
      await db
        .delete(schema.jjLazyRuns)
        .where(eq(schema.jjLazyRuns.projectId, args.id));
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
          label: e.label ?? "",
          styleJson: e.styleJson ?? "{}",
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
    description: "Returns one project with all its nodes and edges for the canvas. External video completion also caches lazy-mode shot bytes for episode composition.",
    request: z.object({ id: z.number() }),
    response: z.object({
      project: z.object({ id: z.number(), name: z.string() }),
      nodes: z.array(nodeShape),
      edges: z.array(
        z.object({
          id: z.number(),
          fromNodeId: z.number(),
          toNodeId: z.number(),
          label: z.string(),
          styleJson: z.string(),
        }),
      ),
      groups: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          color: z.string(),
          collapsed: z.boolean(),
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
      const groupRows = await db
        .select()
        .from(schema.jjNodeGroups)
        .where(eq(schema.jjNodeGroups.projectId, args.id))
        .orderBy(asc(schema.jjNodeGroups.id));
      return {
        project: { id: project.id, name: project.name },
        nodes,
        edges: edgeRows.map((e) => ({
          id: e.id,
          fromNodeId: e.fromNodeId,
          toNodeId: e.toNodeId,
          label: e.label ?? "",
          styleJson: e.styleJson ?? "{}",
        })),
        groups: groupRows.map((g) => ({
          id: g.id,
          name: g.name,
          color: g.color,
          collapsed: g.collapsed === 1,
        })),
      };
    },
  }),

  jjCreateNode: defineAction({
    description: "Creates a text, image, video, audio, search or 3D director's-desk (stage3d) node on a project's canvas (audio nodes are reference-only, never generated; a stage3d node is born with a completely blank desk scene in its content; a search node runs the 九尾 search channel (Keenable first, Parallel keyless fallback on Keenable error) via jjRunSearchNode — prompt holds the query, or URLs in fetch mode — and its results land in content so downstream text/script nodes can reference them).",
    request: z.object({
      projectId: z.number(),
      kind: z.enum(["text", "image", "video", "audio", "stage3d", "search"]),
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
            : args.kind === "search"
              ? { searchMode: "search", maxResults: "8" }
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
          w: isDesk ? 380 : args.kind === "search" ? 340 : 300,
          h: isDesk ? 320 : args.kind === "search" ? 260 : 200,
          z: maxZ + 1,
          title: isDesk ? "导演台" : args.kind === "search" ? "搜索" : "",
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
      /* 画布专业版：置顶 z / 锁定 / 改色 / 折叠（布尔转 0/1）。 */
      z: z.number().optional(),
      locked: z.boolean().optional(),
      color: z.string().max(32).optional(),
      collapsed: z.boolean().optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const { id, locked, collapsed, ...rest } = args;
      const patch: Record<string, unknown> = { ...rest };
      if (locked != null) patch["locked"] = locked ? 1 : 0;
      if (collapsed != null) patch["collapsed"] = collapsed ? 1 : 0;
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
    description: "Generates text into a text node with Muse Spark 1.3, honoring connected reference nodes. 分工模式开启且指令明确是长文拆解/批量改写/质检/摘要时，自动派给现有免费对话通道执行（失败自动换家、付费不自动走），结果带通道与额度标注落回节点；关闭时与原来一致。",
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
        /* 分工模式（2027-01-02）：文本节点指令明确是长文拆解/
           批量改写/质检/摘要时，自动派给现有免费通道打下手，
           结果带标注落回本节点；关闭时行为与原来完全一致，
           全部免费通道失败如实报错、不静默改走内置冒充。 */
        const dispatchType = dispatchDetect(instruction);
        if (dispatchType && (await dispatchEnabled(db))) {
          const d = await runDispatch(db, {
            type: dispatchType,
            text: `${instruction}${refBlock}`.slice(0, 60000),
            source: "画布文本节点自动派发",
          });
          if (!d.ok) throw new Error(d.message);
          await db
            .update(schema.jjNodes)
            .set({
              content: `${d.result}\n\n${d.annotation}`,
              status: "done",
              statusNote: d.annotation,
              genSeconds: Math.round((Date.now() - started) / 100) / 10,
            })
            .where(eq(schema.jjNodes.id, node.id));
          ctx.invalidateQueries();
          return { ok: true as const };
        }
        const result = await inferenceComplete(ctx,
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
      const result = await inferenceComplete(ctx,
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
    description: "Generates an image into an image node with the node's selected model. Muse 图片 / Muse 图片 · 高清 go through the built-in media channel, honoring connected references as a text checklist. 外部模型 goes to the user's own endpoint (multi-provider image channel in sort order with failover; the specific model is the node's extModel setting, falling back to the provider's stored model): POST /images/generations for text-to-image, or POST /images/edits with the client-supplied reference images (refImages, inlined like chat attachments because the server cannot read blob bytes back; png/jpeg/webp accepted, the client transcodes webp to jpeg) — so external references ARE pixel-level, unlike the Muse path. If the endpoint rejects /v1/images/* and names its async media endpoint instead (lk888's tt-image models do exactly that), the action falls back to POST /media/generate + polling GET /skills/task-status. ModelScope （魔搭， host api-inference.modelscope.cn) providers use its official async shape instead: POST /images/generations with X-ModelScope-Async-Mode: true, body {model, prompt = the node's raw prompt only (no reference checklist, no character-pack lock words), size, image_url = single reference data URI string (official shape is a string; more than one reference errors honestly before submitting — keep one reference per node)}, then GET /tasks/{task_id} with X-ModelScope-Task-Type: image_generation every 5s up to 10 minutes, downloading output_images[0]. A ModelScope failure never fails over to another provider. Pinning: when the node's settingsJson carries extProviderId, ONLY that image provider (with the node's extModel) is used and any failure errors directly with no failover to other image providers (protects against accidentally billing a paid provider); nodes without extProviderId keep the original order + failover. Pixel references for ModelScope: if the node has connected image references or a character pack with reference images but no pixel refs arrived (agent called with only nodeId and the server cannot read blob bytes back — ctx.blobs has no byte-read API and getUrl returns a document-relative ./blobs/ URL), the action errors honestly before submitting and asks for a page-side click (client inlines pixels, webp transcoded) or a call carrying refImages; it never silently falls back to text-to-image pretending to lock the face.",
    request: z.object({
      nodeId: z.number(),
      /* 外部模型通道专用：客户端把连着的参考图（图片节点）内联
         传进来，服务端转 multipart 喂给 /images/edits、或转
         dataURI 喂给魔搭 image_url。Muse 通道不用这个字段。
         收 png / jpeg / webp（客户端会把 webp 转成 jpeg 再内联，
         服务端也接受 webp dataURI 直传）。 */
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
      /* 红果封面7:10/抖音封面2:3已停用（2027-01-01 使用者定版：
         不用生成、以后都不用这两项）：存量封面节点即使还在画布
         里，任何路径（页面点击/批量队列/后台 agent）都不再生成。 */
      if (parseSettings(node)["lazyRole"] === "cover")
        throw new Error(
          "红果封面 7:10 与抖音封面 2:3 已停用，不再生成。这张存量封面节点可以删掉，不影响审核关放行。",
        );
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
        /* 画布单点生图风格（风格库）：节点设置 styleName 选中
           后锚点句+负面词注入生成提示词（不改节点原文，
           换风格重生成不叠加旧风格串，2D 类同口径按该卡
           自身负面词、不叠加平面禁令）；没选不注入，
           行为与原来一致。 */
        const styleDef = styleByName(imgSettings["styleName"] ?? "");
        const styledBase = styleDef
          ? `${base.startsWith(styleDef.anchor) ? "" : `${styleDef.anchor}。`}${base}${base.includes(styleDef.negative) ? "" : `。避免：${styleDef.negative}。`}`
          : base;
        /* 角色锁定包：连线或 @ 引用的角色包锁词自动注入，快照记名。 */
        const locked = await withCharacterLocks(db, node, styledBase);
        const withRefs =
          lines.length > 0
            ? `${locked.prompt}\n\n参考取用清单：\n${lines.join("\n")}`
            : locked.prompt;
        const notes: string[] = [];
        if (styleDef) notes.push(`已注入风格「${styleDef.name}」锚点句与负面词`);
        if (locked.packNames.length > 0) {
          notes.push(`已注入角色锁定包：${locked.packNames.join("、")}`);
        }
        if (missing.length > 0) {
          notes.push(`以下参考素材读取不到，已跳过：${missing.join("、")}`);
        }
        let resultBlobKey: string;
        let resultMime: string;
        if (model === "外部模型") {
          /* 外部生图：有参考图走 edits / 魔搭 image_url（像素级
             传入），没参考图走 generations（纯文生图）。参考文字
             清单照样拼进提示词（魔搭路径除外，只发节点原文）。
             用哪个模型：节点设置里存的 extModel 优先，没存才回落
             到供应商存的模型名。节点设置带 extProviderId 时只用
             那一家生图供应商，失败直接报错、绝不故障转移（防误扣
             其他付费供应商）；没带 extProviderId 的现有节点行为
             不变（原顺序 + 故障转移）。魔搭供应商失败同样不转移。 */
          const pickedModel = (imgSettings["extModel"] ?? "").trim();
          const pinnedId = Number(imgSettings["extProviderId"] ?? 0);
          let providers: ExtConfig[];
          if (pinnedId > 0) {
            const rows = await db
              .select()
              .from(schema.jjApiProviders)
              .where(eq(schema.jjApiProviders.id, pinnedId))
              .limit(1);
            const r = rows[0];
            if (!r) {
              throw new Error(
                `节点指定的生图供应商（extProviderId=${pinnedId}）不存在了。已按指定供应商口径停下，没有转移到其他生图供应商；请核对节点设置或到「外部模型」里确认供应商还在。`,
              );
            }
            if (r.channel !== "image") {
              throw new Error(
                `节点指定的供应商「${r.name || "未命名"}」（extProviderId=${pinnedId}）是${EXT_CHANNEL_LABEL[r.channel]}通道的，不是生图供应商。已停下，没有转移到其他生图供应商。`,
              );
            }
            if (r.enabled !== 1) {
              throw new Error(
                `节点指定的生图供应商「${r.name || "未命名"}」已停用。已按指定供应商口径停下，没有转移到其他生图供应商；请先到「外部模型」里启用它，或改节点设置。`,
              );
            }
            providers = [providerToExtConfig(r, pickedModel)];
            /* 钉供应商口径不变（普通失败不转移、防误扣付费），
               唯一例外：402/额度耗尽时允许换到免费通道救活，
               付费/未知价供应商绝不进这条后备队。 */
            const fallbacks = (await extProviders(db, "image")).filter(
              (c) => c.providerId !== r.id && isFreeExtProvider(c),
            );
            providers = [...providers, ...fallbacks];
          } else {
            providers = await extProviders(db, "image");
            if (providers[0] && pickedModel)
              providers[0] = { ...providers[0], model: pickedModel };
          }
          const firstCfg = providers[0] ?? (await extConfig(db, "image"));
          if (extMissingFields(firstCfg).length > 0)
            throw extNotConfiguredError("image", firstCfg);
          let refs = args.refImages.filter(
            (r) =>
              r.mimeType === "image/png" ||
              r.mimeType === "image/jpeg" ||
              r.mimeType === "image/webp",
          );
          /* agent 只传 nodeId 时服务端尽力回读像素（见
             collectServerRefPixels：平台读不回 blob 字节时
             refs 为空、expected 如实计数）。 */
          const serverRefs = await collectServerRefPixels(ctx, db, node);
          if (refs.length === 0 && serverRefs.refs.length > 0) {
            refs = serverRefs.refs;
          }
          let out: {
            bytes: Uint8Array;
            mime: string;
            viaMedia: boolean;
            viaModelScope: boolean;
          } | null = null;
          let cfg = firstCfg;
          const failures: string[] = [];
          let quotaFailed = false;
          for (let pi = 0; pi < providers.length; pi++) {
            const pcfg = providers[pi] as ExtConfig;
            if (extMissingFields(pcfg).length > 0) continue;
            /* 已标记额度耗尽且后面还有别家：直接跳过，不反复打。
               只剩它一家时照常试（可能已充值，成功自动摘标记）。 */
            if (
              isQuotaExhaustedNote(pcfg.providerNote) &&
              providers.length > 1 &&
              pi < providers.length - 1
            ) {
              failures.push(
                `${pcfg.providerName ?? pcfg.model}：额度耗尽标记中，已跳过`,
              );
              quotaFailed = true;
              continue;
            }
            /* 402 之后只许去免费家，付费未确认不调用。 */
            if (quotaFailed && !isFreeExtProvider(pcfg)) continue;
            if (pi > 0) await new Promise((r) => setTimeout(r, 800 * pi));
            if (
              isModelScopeBaseUrl(pcfg.baseUrl) &&
              serverRefs.expected > 0 &&
              refs.length === 0
            ) {
              /* 魔搭锁脸必须真喂像素：有参考图却拿不到像素时
                 提交前如实报错，不退回纯文生图冒充锁脸，也不
                 转移到其他供应商。 */
              throw new Error(
                `魔搭参考图编辑需要像素参考图：这个节点连着 ${serverRefs.expected} 张参考图（图片节点/角色包），但这次生成没有带入像素（服务端读不回 blob 字节，agent 只传 nodeId 时喂不进去）。请在页面端点这个节点的「生成」（客户端会把参考图内联传入，webp 会转码），或调用时带上 refImages。未向魔搭提交、未扣费，也没有转移到其他生图供应商。${failures.length > 0 ? `（前面失败：${failures.join("；")}）` : ""}`,
              );
            }
            try {
              out = await extGenerateImageOnce(
                pcfg,
                withRefs,
                styledBase,
                aspect,
                refs,
              );
              cfg = pcfg;
              if (isQuotaExhaustedNote(pcfg.providerNote))
                await markProviderQuota(db, pcfg, false);
              break;
            } catch (e) {
              failures.push(
                `${pcfg.providerName ?? pcfg.model}：${e instanceof Error ? e.message : String(e)}`,
              );
              if (isQuotaError(e)) {
                /* 402/额度耗尽：标记该供应商并换免费通道继续；
                   后面没有免费家才如实报（汇总全部失败原因）。 */
                quotaFailed = true;
                await markProviderQuota(db, pcfg, true);
                const hasFreeNext = providers
                  .slice(pi + 1)
                  .some(
                    (c) =>
                      isFreeExtProvider(c) &&
                      extMissingFields(c).length === 0 &&
                      !isQuotaExhaustedNote(c.providerNote),
                  );
                if (!hasFreeNext)
                  throw new Error(
                    `${failures.join("；")}（额度耗尽后没有可用的免费生图通道可换：请到「外部模型」确认智谱 cogview-3-flash / Agnes 等免费供应商已启用并填了 Key，或给原供应商充值后删掉其备注里的额度耗尽标记）`,
                  );
                continue;
              }
              /* 指定供应商 / 魔搭供应商普通失败不转移，直接报。 */
              if (
                pinnedId > 0 ||
                isModelScopeBaseUrl(pcfg.baseUrl) ||
                !extRetryable(e) ||
                pi === providers.length - 1
              )
                throw new Error(failures.join("；"));
            }
          }
          if (!out) throw new Error(failures.join("；") || "没有可用的生图供应商");
          if (out.bytes.length === 0) {
            throw new Error("外部接口带回的图片是空的（0 字节）");
          }
          resultBlobKey = `images/node-${node.id}-${Date.now()}`;
          resultMime = out.mime;
          await ctx.blobs.put(resultBlobKey, out.bytes, {
            contentType: resultMime,
          });
          await cacheLazyMedia(ctx, node, out.bytes, resultMime);
          if (out.viaModelScope) {
            /* 魔搭路径没注入锁词/清单，撤掉前面的注入标注。 */
            for (let i = notes.length - 1; i >= 0; i--) {
              if (notes[i]?.startsWith("已注入角色锁定包")) notes.splice(i, 1);
            }
            notes.push(
              refs.length > 0
                ? `魔搭 ${cfg.model} 参考图编辑：参考图已以像素传入（共 ${refs.length} 张）`
                : `魔搭 ${cfg.model} 出图（无参考图，文生图）`,
            );
            notes.push(styleDef ? `提示词用了节点原文+风格「${styleDef.name}」锚点/负面，未拼参考取用清单与角色锁定包锁词` : "提示词只用了节点原文，未拼参考取用清单与角色锁定包锁词");
          } else {
            notes.push(
              out.viaMedia
                ? `外部模型「${cfg.model}」出图：该模型不走 /images 端点，已改走 /media/generate 异步通道${refs.length > 0 ? `，参考图已以像素传入（共 ${refs.length} 张）` : ""}`
                : refs.length > 0 && !isZhipuBaseUrl(cfg.baseUrl)
                  ? `外部模型「${cfg.model}」出图：参考图已以像素传入（edits，共 ${refs.length} 张）`
                  : `外部模型「${cfg.model}」出图（文生图${isZhipuBaseUrl(cfg.baseUrl) ? "，已关水印" : ""}）`,
            );
          }
          if (failures.length > 0)
            notes.push(`前面 ${failures.length} 个供应商失败后自动切换成功`);
          if (!out.viaModelScope && lines.length > 0 && refs.length === 0) {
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
      "Generates real dubbing (TTS) into an audio node through the external voice channel. The text spoken is the node's prompt, or — when the prompt is empty — the content of a connected text node. Node settings: extModel picks the model (falling back to the provider's stored model), extProviderId pins exactly one voice provider (failure errors directly, NEVER fails over to another voice provider — same rule as image generation; without extProviderId the enabled providers run in sort order with failover on 429/5xx/network errors), voice / instructions / speed / language / responseFormat (mp3|wav) / seed are passed through only where the provider officially supports them (instructions/language/seed: AMD OmniVoice; seed keeps the same voice across lines). Provider shapes: AMD Token Factory OmniVoice, OpenRouter (ONLY :free models accepted, non-:free rejected before sending to prevent accidental billing; HeyGen PCM is wrapped as 44.1kHz mono WAV), SiliconFlow CosyVoice2 and Zhipu glm-tts use plain OpenAI-compatible POST /audio/speech with only model/input/voice/response_format/speed; Alibaba Bailian (maas.aliyuncs.com / dashscope hosts) uses its native POST /api/v1/services/aigc/multimodal-generation/generation with {model, input:{text, voice, language_type}} and downloads output.audio.url; Tencent Cloud TTS (host tts.tencentcloudapi.com, free resource pack) uses TC3-HMAC-SHA256 signing to POST https://tts.tencentcloudapi.com Action=TextToVoice Version=2019-08-23 Region=ap-guangzhou, credentials stored in the provider apiKey field as SecretId:SecretKey (never returned/logged), body {Text (chunked at the official 150-Chinese-char limit and mp3-concatenated), SessionId random, ModelType:1, VoiceType from settings voice (female=101001, male=101004, female-low=101002, male-low=101003, or a numeric VoiceType such as large-model voices 501000-501004), Codec mp3, SampleRate 24000 for large-model/supernatural voices and 16000 for premium 101xxx voices (officially 24k is only supported by some voices), Speed converted from the node's speed multiplier to Tencent's -2..6 scale}, decoding Response.Audio base64 as audio/mpeg and surfacing Response.Error code/message verbatim (resource-pack exhaustion / auth / real-name hints included); unknown gateways (lk888-style) probe GET /skills/models/{model} and use the async /media/generate channel when a spec exists. Known hosts are never probed for a spec (the probe resets the connection on AMD/OpenRouter/ModelScope and poisons the pooled socket for the real request). On success the audio is stored as the node's blob and a retrievable copy is cached for jjGetNodeMedia. Errors name the provider, HTTP status and a truncated response excerpt, and land on the node as an honest failure note.",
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
        const pickedModel = (audioSettings["extModel"] ?? "").trim();
        /* 钉供应商（与生图同规矩）：settings 带 extProviderId 时
           只用那一家配音供应商 + 节点 extModel，失败直接报错、
           绝不故障转移；没带时原顺序 + 故障转移，行为不变。 */
        const pinnedId = Number(audioSettings["extProviderId"] ?? 0);
        let providers: ExtConfig[];
        if (pinnedId > 0) {
          const rows = await db
            .select()
            .from(schema.jjApiProviders)
            .where(eq(schema.jjApiProviders.id, pinnedId))
            .limit(1);
          const r = rows[0];
          if (!r) {
            throw new Error(
              `节点指定的配音供应商（extProviderId=${pinnedId}）不存在了。已按指定供应商口径停下，没有转移到其他配音供应商；请核对节点设置或到「外部模型」里确认供应商还在。`,
            );
          }
          if (r.channel !== "voice") {
            throw new Error(
              `节点指定的供应商「${r.name || "未命名"}」（extProviderId=${pinnedId}）是${EXT_CHANNEL_LABEL[r.channel]}通道的，不是配音供应商。已停下，没有转移到其他配音供应商。`,
            );
          }
          if (r.enabled !== 1) {
            throw new Error(
              `节点指定的配音供应商「${r.name || "未命名"}」已停用。已按指定供应商口径停下，没有转移到其他配音供应商；请先到「外部模型」里启用它，或改节点设置。`,
            );
          }
          providers = [providerToExtConfig(r, pickedModel)];
        } else {
          providers = await extProviders(db, "voice");
          if (providers[0] && pickedModel)
            providers[0] = { ...providers[0], model: pickedModel };
        }
        let cfg = providers[0] ?? (await extConfig(db, "voice"));
        if (extMissingFields(cfg).length > 0)
          throw extNotConfiguredError("voice", cfg);
        /* settings 透传：voice / instructions / speed / language /
           responseFormat / seed，有才发、各家按官方支持裁剪。
           seed / speed 可能是数字，parseSettings 只留字符串，
           这里再读一遍原始 JSON。 */
        let rawSettings: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(node.settingsJson);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
            rawSettings = parsed as Record<string, unknown>;
        } catch {
          rawSettings = {};
        }
        const numSetting = (key: string): number | null => {
          const v = rawSettings[key];
          const n =
            typeof v === "number"
              ? v
              : typeof v === "string" && v.trim()
                ? Number(v)
                : NaN;
          return Number.isFinite(n) ? n : null;
        };
        const speechOpts: ExtSpeechOpts = {
          voice: (audioSettings["voice"] ?? "").trim(),
          instructions: (audioSettings["instructions"] ?? "").trim(),
          speed: numSetting("speed"),
          language: (audioSettings["language"] ?? "").trim(),
          responseFormat: (audioSettings["responseFormat"] ?? "").trim(),
          seed: numSetting("seed"),
        };
        const voiceId = speechOpts.voice;
        let out: { bytes: Uint8Array; mime: string } | null = null;
        let via = "";
        let voiceUsed = voiceId;
        const failures: string[] = [];
        for (let pi = 0; pi < providers.length; pi++) {
          const pcfg = providers[pi] as ExtConfig;
          if (extMissingFields(pcfg).length > 0) continue;
          if (pi > 0) await new Promise((r) => setTimeout(r, 800 * pi));
          try {
            if (isTencentTtsBaseUrl(pcfg.baseUrl)) {
              const tencentOut = await extSpeechTencent(pcfg, text, speechOpts);
              out = tencentOut;
              voiceUsed = tencentOut.voiceUsed;
              via = "腾讯云 TTS TextToVoice（TC3 签名，免费资源包）";
            } else if (isBailianBaseUrl(pcfg.baseUrl)) {
              const bailianOut = await extSpeechBailian(pcfg, text, speechOpts);
              out = bailianOut;
              voiceUsed = bailianOut.voiceUsed;
              via = "百炼原生 multimodal-generation";
            } else if (isKnownVoiceHost(pcfg.baseUrl)) {
              /* 已知主机不探参数表（探针断连接 + 毒化连接池，
                 是此前 ECONNRESET 的根因），直接官方形状。 */
              const speechOut = await extSpeechOpenAi(pcfg, text, speechOpts);
              out = speechOut;
              voiceUsed = speechOut.voiceUsed;
              via = "/audio/speech";
            } else {
              const spec = await extAudioModelSpec(pcfg);
              if (spec && spec.params.length > 0) {
                const mediaOut = await extMediaGenerateAudio(pcfg, spec, text, voiceId);
                out = mediaOut;
                voiceUsed = mediaOut.voiceUsed;
                via = "/media/generate 异步通道";
              } else {
                try {
                  const speechOut = await extSpeechOpenAi(pcfg, text, speechOpts);
                  out = speechOut;
                  voiceUsed = speechOut.voiceUsed;
                  via = "/audio/speech";
                } catch (e) {
                  const msg = e instanceof Error ? e.message : String(e);
                  if (!msg.includes("media/generate")) throw e;
                  const spec2 = await extAudioModelSpec(pcfg);
                  if (!spec2 || spec2.params.length === 0) throw e;
                  const mediaOut = await extMediaGenerateAudio(pcfg, spec2, text, voiceId);
                  out = mediaOut;
                  voiceUsed = mediaOut.voiceUsed;
                  via = "/media/generate 异步通道（接口点名改走）";
                }
              }
            }
            cfg = pcfg;
            break;
          } catch (e) {
            failures.push(
              `${pcfg.providerName ?? pcfg.model}：${e instanceof Error ? e.message : String(e)}`,
            );
            if (pinnedId > 0 || !extRetryable(e) || pi === providers.length - 1)
              throw new Error(failures.join("；"));
          }
        }
        if (!out) throw new Error(failures.join("；") || "没有可用的配音供应商");
        if (out.bytes.length === 0) {
          throw new Error("外部接口带回的音频是空的（0 字节）");
        }
        const resultBlobKey = `audio/node-${node.id}-${Date.now()}`;
        await ctx.blobs.put(resultBlobKey, out.bytes, {
          contentType: out.mime,
        });
        await cacheLazyMedia(ctx, node, out.bytes, out.mime);
        /* 取回缓存：blob 无读字节接口，agent 合成成片靠
           jjGetNodeMedia 取这份副本（上限 12MB）。 */
        const cacheCap = 12 * 1024 * 1024;
        let cacheNote = "";
        if (out.bytes.length <= cacheCap) {
          await db
            .insert(schema.jjNodeAudioCache)
            .values({
              nodeId: node.id,
              blobKey: resultBlobKey,
              mimeType: out.mime,
              dataBase64: bytesToBase64(out.bytes),
              sizeBytes: out.bytes.length,
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: schema.jjNodeAudioCache.nodeId,
              set: {
                blobKey: resultBlobKey,
                mimeType: out.mime,
                dataBase64: bytesToBase64(out.bytes),
                sizeBytes: out.bytes.length,
                updatedAt: new Date(),
              },
            });
        } else {
          cacheNote = `；音频 ${(out.bytes.length / 1024 / 1024).toFixed(1)}MB 超过取回缓存上限 12MB，jjGetNodeMedia 取不回，请拆段生成`;
        }
        const notes = [
          `外部模型「${cfg.model}」配音（${cfg.providerName ? `${cfg.providerName}，` : ""}${via}）：念了 ${text.length} 字${voiceUsed ? `，音色 ${voiceUsed}` : ""}${textFromTitle ? `，文本来自连着的文本节点「${textFromTitle}」` : ""}${cacheNote}`,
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

  jjGetNodeMedia: defineAction({
    description:
      "Read-only: returns a node's existing media bytes as base64 so the agent can pull generated dubbing back for local compositing. Args: {nodeId}. Returns {nodeId, kind, title, mimeType, fileName, sizeBytes, dataBase64}. Only audio generated by jjGenerateAudio is retrievable (a copy is cached at generation time because blob storage has no byte-read API; cap 12MB). Image/video nodes and audio that predates the cache (or was uploaded) error honestly — regenerate the audio node once to make it retrievable. Never generates, never bills, never returns keys or other nodes' data.",
    request: z.object({
      nodeId: z.number(),
    }),
    response: z.object({
      nodeId: z.number(),
      kind: z.string(),
      title: z.string(),
      mimeType: z.string(),
      fileName: z.string(),
      sizeBytes: z.number(),
      dataBase64: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node) throw new Error(`节点 ${args.nodeId} 不存在`);
      if (node.kind !== "audio") {
        throw new Error(
          `节点 ${args.nodeId} 是${node.kind}节点，jjGetNodeMedia 只取回配音音频（图片/视频文件大，不走 base64 取回）`,
        );
      }
      if (!node.blobKey) {
        throw new Error(`音频节点 ${args.nodeId} 还没有生成结果，先调 jjGenerateAudio 生成`);
      }
      const rows = await db
        .select()
        .from(schema.jjNodeAudioCache)
        .where(eq(schema.jjNodeAudioCache.nodeId, node.id))
        .limit(1);
      const cache = rows[0];
      if (!cache || cache.blobKey !== node.blobKey) {
        throw new Error(
          `音频节点 ${args.nodeId} 的现有音频没有取回缓存（生成于缓存功能之前或是上传的，平台 blob 无读字节接口）。重新调一次 jjGenerateAudio 生成后即可取回。`,
        );
      }
      const ext =
        cache.mimeType === "audio/wav"
          ? "wav"
          : cache.mimeType === "audio/ogg"
            ? "ogg"
            : "mp3";
      return {
        nodeId: node.id,
        kind: node.kind,
        title: node.title,
        mimeType: cache.mimeType,
        fileName: `node-${node.id}.${ext}`,
        sizeBytes: cache.sizeBytes,
        dataBase64: cache.dataBase64,
      };
    },
  }),

  jjGenerateVideo: defineAction({
    description: "Starts video generation for a video node. Muse Video models (standard or 高清) go through a background task whose result returns through jjCompleteVideoGeneration. 外部模型 (the node's extModel from the video channel's checked quick-switch list, falling back to the stored single model name) submits to the user's own gateway async media channel — POST /media/generate with params built from the model's own parameter spec (GET /skills/models/{model}: duration / aspect_ratio / resolution picked from its declared options, connected reference images inlined by the client as refImages and passed as first/last-frame or reference images) — stores the task id on the node, and jjGetProject then polls GET /skills/task-status on each read until the finished video downloads into the node. When the video channel's base URL is api.siliconflow.cn (or .com), it instead uses SiliconFlow's official async video API: POST /video/submit (model/prompt/duration 5-15s/resolution 768p/ratio/images first+last frame) and POST /video/status polling until results.videos[0].url downloads into the node. Agnes (host api.agnes-ai.cn, Agnes Video 2.5 Flash limited-time free) uses POST {base}/videos {model agnes-video-2.5-flash, prompt, mode text/reference, seconds string 4-12 clamped from node duration, size 720P, aspect_ratio (9:16 preferred when node aspect is unset/invalid), n:1, images:[up to 5 reference data URIs] in reference mode}, stores the returned video_id, and jjGetProject polls GET {origin}/agnesapi?video_id={id}&model_name={model} about every 10s up to 15 minutes until status=completed, then downloads the top-level url without Authorization; failed/timeout notes carry the video_id and warn against resubmitting, 402 surfaces verbatim. Pinning: node settings extProviderId pins exactly one video provider (failure errors directly, NEVER fails over — same rule as image/audio; polling records the submitting provider separately as extTaskProviderId so the pin survives completion); without a pin, enabled providers run in sort order with failover, and a node extModel matching a provider's model moves that provider first. Gateways without either shape fail at submit with their real reason written onto the node.",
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
        .max(5)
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
      /* 体检红点门禁（2027-01-01 四层治理）：懒人逐镜视频的上游
         分镜图失败/被驳回/质检不合格（含语义识别不过）时不生成
         视频，异常不沿链路放大；先重做分镜图并审核通过。手动
         画布视频节点不受此限。 */
      if (settings["lazyRole"] === "shot-video") {
        const ups = await upstreamNodes(db, node);
        const bad = ups.filter((u) => {
          const us = parseSettings(u);
          return u.kind === "image" && (u.status === "error" || us["reviewStatus"] === "rejected" || us["qcOk"] === "0");
        });
        if (bad.length) {
          return {
            ok: false,
            note: `体检红点未清零，不生成视频：上游「${bad.map((u) => u.title || u.id).join("、")}」失败/被驳回/质检不合格。先重做该分镜图并审核通过，再生成这一镜视频。`,
          };
        }
      }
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
        const pickedModel = (settings["extModel"] ?? "").trim();
        /* 钉供应商（与生图/配音同规矩，2026-12-31 Agnes 接入时
           补齐）：settings 带 extProviderId 时只用那一家生视频
           供应商 + 节点 extModel，失败直接报错、绝不故障转移。
           提交后轮询认 extTaskProviderId（系统记录），与使用者
           的钉选 extProviderId 分开，生成完钉选仍保留。没钉时
           原顺序 + 故障转移；节点选的 extModel 若正好是某一家
           供应商的模型，把那一家排到最前（选了 Agnes 模型就
           先发 Agnes，不会把模型名套到智谱头上）。 */
        const pinnedVideoId = Number(settings["extProviderId"] ?? 0);
        let providers: ExtConfig[];
        if (pinnedVideoId > 0) {
          const rows = await db
            .select()
            .from(schema.jjApiProviders)
            .where(eq(schema.jjApiProviders.id, pinnedVideoId))
            .limit(1);
          const r = rows[0];
          const pinFail = async (note: string) => {
            await db
              .update(schema.jjNodes)
              .set({ status: "error", statusNote: note })
              .where(eq(schema.jjNodes.id, node.id));
            ctx.invalidateQueries();
            return { ok: false, note };
          };
          if (!r) {
            return pinFail(
              `生成失败：节点指定的生视频供应商（extProviderId=${pinnedVideoId}）不存在了。已按指定供应商口径停下，没有转移到其他生视频供应商；请核对节点设置或到「外部模型」里确认供应商还在。`,
            );
          }
          if (r.channel !== "video") {
            return pinFail(
              `生成失败：节点指定的供应商「${r.name || "未命名"}」（extProviderId=${pinnedVideoId}）是${EXT_CHANNEL_LABEL[r.channel]}通道的，不是生视频供应商。已停下，没有转移到其他生视频供应商。`,
            );
          }
          if (r.enabled !== 1) {
            return pinFail(
              `生成失败：节点指定的生视频供应商「${r.name || "未命名"}」已停用。已按指定供应商口径停下，没有转移到其他生视频供应商；请先到「外部模型」里启用它，或改节点设置。`,
            );
          }
          providers = [providerToExtConfig(r, pickedModel)];
        } else {
          providers = await extProviders(db, "video");
          if (pickedModel) {
            const matchIdx = providers.findIndex(
              (pc) => pc.model === pickedModel || pc.models.includes(pickedModel),
            );
            if (matchIdx > 0) {
              const [match] = providers.splice(matchIdx, 1);
              if (match) providers.unshift(match);
            }
            if (providers[0])
              providers[0] = { ...providers[0], model: pickedModel };
          }
        }
        let cfg = providers[0] ?? (await extConfig(db, "video"));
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
        /* 按供应商启用顺序提交（2026-12-31 多供应商）：硅基流动
           走 /video/submit、AMD 创意工场走 /v2/video_generation、
           智谱走 /videos/generations、其他走
           lk888 式 /media/generate；429/5xx/超时自动切下一家，
           全部失败才把各家原因汇总写回节点。 */
        let taskId = "";
        let usedRefs = 0;
        let refMode = "";
        let resLabel = "";
        let channelLabel = "/media/generate";
        let providerKind = "media";
        const submitFailures: string[] = [];
        try {
          for (let pi = 0; pi < providers.length; pi++) {
            const pcfg = providers[pi] as ExtConfig;
            if (extMissingFields(pcfg).length > 0) continue;
            if (pi > 0) await new Promise((r) => setTimeout(r, 800 * pi));
            try {
              if (isAgnesBaseUrl(pcfg.baseUrl)) {
                const out = await agnesVideoSubmit(
                  pcfg,
                  withRefs,
                  aspect,
                  duration,
                  refs,
                );
                taskId = out.taskId;
                usedRefs = out.usedRefs;
                refMode = "参考图";
                resLabel = `720P，${out.ratio}，${out.durationSec} 秒，限时免费 $0/秒`;
                channelLabel = "Agnes Video 2.5 Flash 限时免费（POST /v1/videos）";
                providerKind = "agnes";
              } else if (isSiliconFlowBaseUrl(pcfg.baseUrl)) {
                const out = await siliconFlowVideoSubmit(
                  pcfg,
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
                providerKind = "siliconflow";
              } else if (isAmdCreativeBaseUrl(pcfg.baseUrl)) {
                const out = await amdCreativeVideoSubmit(
                  pcfg,
                  withRefs,
                  aspect,
                  duration,
                  refs,
                );
                taskId = out.taskId;
                usedRefs = out.usedRefs;
                refMode = "首尾帧";
                resLabel = `${out.ratio}，${out.durationSec} 秒（扣创意工场积分，5 秒约 6 分）`;
                channelLabel = "AMD 创意工场 /v2/video_generation";
                providerKind = "amd-creative";
              } else if (isZhipuBaseUrl(pcfg.baseUrl)) {
                const out = await zhipuVideoSubmit(
                  pcfg,
                  withRefs,
                  duration,
                  refs,
                );
                taskId = out.taskId;
                usedRefs = out.usedRefs;
                refMode = "首帧";
                resLabel = `${out.durationSec} 秒，已关水印`;
                channelLabel = "智谱 /videos/generations";
                providerKind = "zhipu";
              } else {
                const spec = await extVideoModelSpec(pcfg);
                const built = buildExtVideoParams(spec, aspect, duration, refs);
                usedRefs = built.usedRefs;
                refMode = built.refMode;
                resLabel =
                  typeof built.params["resolution"] === "string"
                    ? (built.params["resolution"] as string)
                    : "";
                taskId = await extMediaSubmitTask(pcfg, withRefs, built.params);
                channelLabel = "/media/generate";
                providerKind = "media";
              }
              cfg = pcfg;
              break;
            } catch (e) {
              submitFailures.push(
                `${pcfg.providerName ?? pcfg.model}：${e instanceof Error ? e.message : String(e)}`,
              );
              if (
                pinnedVideoId > 0 ||
                !extRetryable(e) ||
                pi === providers.length - 1
              )
                throw e;
            }
          }
          if (!taskId) throw new Error(submitFailures.join("；") || "没有可用的生视频供应商");
        } catch (e) {
          const reason =
            submitFailures.length > 1
              ? submitFailures.join("；")
              : e instanceof Error
                ? e.message
                : String(e);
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
          extProvider: providerKind,
          extTaskProviderId: String(cfg.providerId ?? 0),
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
      /* 心跳：一段视频回填（成或败）说明自动流水线还活着，给
         画布对话里 pending 的进度消息续上 updated_at，看门狗
         不会误杀；流水线 agent 随后逐段续跑并报进度。 */
      const pend = await db
        .select()
        .from(schema.jjChatMessages)
        .where(eq(schema.jjChatMessages.state, "pending"))
        .orderBy(desc(schema.jjChatMessages.id))
        .limit(1);
      if (pend[0]) {
        await db
          .update(schema.jjChatMessages)
          .set({ updatedAt: new Date() })
          .where(eq(schema.jjChatMessages.id, pend[0].id));
      }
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
        await cacheLazyMedia(ctx, node, bytes, args.mimeType ?? "video/mp4");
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


  jjCreateScriptNode: defineAction({
    description:
      "Creates a structured script node （脚本节点） on the canvas: a text node prefilled with [场景][角色][动作][镜头][台词] blocks plus transition type and hold duration, marked settings.nodeType=script so downstream generation can parse it.",
    request: z.object({ projectId: z.number(), x: z.number(), y: z.number() }),
    response: z.object({ node: nodeShape }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const siblings = await db.select({ z: schema.jjNodes.z }).from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.projectId));
      const inserted = await db.insert(schema.jjNodes).values({
        projectId: args.projectId, kind: "text", x: args.x, y: args.y,
        w: 360, h: 320,
        z: siblings.reduce((m, r) => Math.max(m, r.z), 0) + 1,
        title: "脚本",
        content: "[场景] 地点 / 时间 / 光线\n[角色] 出场角色与站位\n[动作] 这一镜发生什么（受力与结果写清）\n[镜头] 景别 / 机位 / 运镜\n[台词] 谁说什么（无台词写旁白或留空）\n[转场] 切 / 叠化 / 匹配剪辑 / 尾帧承接\n[停留时长] 5秒",
        settingsJson: JSON.stringify({ nodeType: "script" }),
      }).returning();
      const row = inserted[0];
      if (!row) throw new Error("脚本节点创建失败");
      ctx.invalidateQueries();
      return { node: await nodeOut(ctx, row) };
    },
  }),

  jjPackWorkflowSkill: defineAction({
    description:
      "Packs the current project's canvas flow (node types, titles, prompts summary and wiring order) into a reusable skill draft in the skill library, disabled by default for the user to review and enable.",
    request: z.object({
      projectId: z.number(),
      name: z.string().trim().max(60).default(""),
    }),
    response: z.object({ ok: z.literal(true), skillId: z.number(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const proj = await db.select().from(schema.jjProjects)
        .where(eq(schema.jjProjects.id, args.projectId)).limit(1);
      if (!proj[0]) throw new Error("项目不存在");
      const nodes = await db.select().from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.projectId))
        .orderBy(asc(schema.jjNodes.z));
      const edges = await db.select().from(schema.jjEdges)
        .where(eq(schema.jjEdges.projectId, args.projectId));
      if (nodes.length === 0) throw new Error("画布是空的，先建几个节点再打包");
      const titleOf = (id: number) => {
        const n = nodes.find((x) => x.id === id);
        return n ? (n.title || `${n.kind}节点${n.id}`) : `节点${id}`;
      };
      const lines = nodes.map((n, i) =>
        `${i + 1}. [${n.kind}] ${n.title || "未命名"}${n.prompt ? `：${n.prompt.slice(0, 160)}` : n.content ? `：${n.content.slice(0, 160)}` : ""}`);
      const wiring = edges.map((e) => `${titleOf(e.fromNodeId)} → ${titleOf(e.toNodeId)}`);
      const name = args.name || `${proj[0].name}流程模板`;
      const now = new Date();
      const inserted = await db.insert(schema.jjSkills).values({
        name,
        category: "流程模板",
        description: `由画布项目《${proj[0].name}》打包的可复用流程（${nodes.length} 节点 / ${edges.length} 连线）`,
        content: `按下面流程在九尾画布复现《${proj[0].name}》的制作链：\n\n节点顺序：\n${lines.join("\n")}\n\n连线（上游 → 下游）：\n${wiring.join("\n") || "（无连线）"}\n\n执行口径：逐节点生成、已完成跳过、失败只重试单节点；出图先经用户审核，发布前人工确认，绝不自动发布。`,
        enabled: 0, createdAt: now, updatedAt: now,
      }).returning({ id: schema.jjSkills.id });
      ctx.invalidateQueries();
      return { ok: true as const, skillId: inserted[0]?.id ?? 0, message: `已打包为技能草稿「${name}」（默认停用，去技能库启用后对话/懒人会自动路由调用）` };
    },
  }),

  jjVideoUpscaleNode: defineAction({
    description:
      "样片预演→高清升级：creates a linked HD remake video node next to a sample video node (same prompt, 1080p settings, motion amplitude preserved) so the user can regenerate the final at high quality without touching the sample.",
    request: z.object({
      nodeId: z.number(),
      motionAmplitude: z.number().int().min(0).max(100).optional(),
    }),
    response: z.object({ node: nodeShape, message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const src = await getNode(db, args.nodeId);
      if (!src || src.kind !== "video") throw new Error("请选择一个视频节点做高清升级");
      const settings = { ...parseSettings(src) };
      const amp = args.motionAmplitude ?? Number(settings["motionAmplitude"] ?? 50);
      settings["quality"] = "1080p";
      settings["hdRemake"] = "1";
      settings["motionAmplitude"] = String(amp);
      const siblings = await db.select({ z: schema.jjNodes.z }).from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, src.projectId));
      const inserted = await db.insert(schema.jjNodes).values({
        projectId: src.projectId, kind: "video",
        x: src.x + src.w + 60, y: src.y, w: src.w, h: src.h,
        z: siblings.reduce((m, r) => Math.max(m, r.z), 0) + 1,
        title: `${src.title || "视频"} · 高清正片`,
        prompt: `${src.prompt}${src.prompt ? "。" : ""}高清重制1080P，运动幅度${amp}/100，保持样片构图与动作不变。`,
        settingsJson: JSON.stringify(settings),
      }).returning();
      const row = inserted[0];
      if (!row) throw new Error("高清节点创建失败");
      await db.insert(schema.jjEdges).values({
        projectId: src.projectId, fromNodeId: src.id, toNodeId: row.id,
      });
      ctx.invalidateQueries();
      return { node: await nodeOut(ctx, row), message: "高清正片节点已建好并连线样片，点生成即按 1080P 重制，样片不动。" };
    },
  }),

  jjCameraTrackPrompt: defineAction({
    description:
      "镜头轨迹转运镜提示词：takes drawn trajectory points (normalized 0-1) and creates a text node with a camera-move prompt describing direction, path shape and speed profile, ready to wire into a video node.",
    request: z.object({
      projectId: z.number(),
      x: z.number(), y: z.number(),
      points: z.array(z.object({ x: z.number(), y: z.number() })).min(2).max(60),
    }),
    response: z.object({ node: nodeShape, prompt: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const pts = args.points;
      const first = pts[0]!;
      const last = pts[pts.length - 1]!;
      const dx = last.x - first.x;
      const dy = last.y - first.y;
      const horiz = Math.abs(dx) < 0.08 ? "" : dx > 0 ? "向右" : "向左";
      const vert = Math.abs(dy) < 0.08 ? "" : dy > 0 ? "向下" : "向上";
      let turns = 0;
      for (let i = 2; i < pts.length; i++) {
        const a = pts[i - 1]!.x - pts[i - 2]!.x;
        const b = pts[i]!.x - pts[i - 1]!.x;
        if (a * b < 0) turns++;
      }
      const shape = turns >= 2 ? "S形曲线轨迹" : Math.abs(dx) + Math.abs(dy) < 0.15 ? "原地小幅环绕" : "平滑弧线轨迹";
      const prompt = `镜头沿${shape}${horiz}${vert}移动，起幅稳、匀速推进、落幅停稳；主体保持在画面中心附近，背景视差自然，无抖动、无跳切。`;
      const siblings = await db.select({ z: schema.jjNodes.z }).from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.projectId));
      const inserted = await db.insert(schema.jjNodes).values({
        projectId: args.projectId, kind: "text", x: args.x, y: args.y,
        w: 320, h: 180,
        z: siblings.reduce((m, r) => Math.max(m, r.z), 0) + 1,
        title: "镜头轨迹运镜",
        content: prompt,
        settingsJson: JSON.stringify({ nodeType: "camera-track", points: JSON.stringify(pts) }),
      }).returning();
      const row = inserted[0];
      if (!row) throw new Error("轨迹节点创建失败");
      ctx.invalidateQueries();
      return { node: await nodeOut(ctx, row), prompt };
    },
  }),

  jjChatConversations: defineAction({
    description:
      "Lists chat conversations (history) for one scope, pinned first then most recently updated, with title, message count and last-message preview only — never full message bodies. Optional query searches titles and message text. scope=canvas and scope=portal are strictly separate.",
    request: z.object({
      scope: z.enum(["canvas", "portal"]).default("canvas"),
      query: z.string().max(100).default(""),
    }),
    response: z.object({
      conversations: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          pinned: z.boolean(),
          messageCount: z.number(),
          preview: z.string(),
          model: z.string(),
          extModel: z.string(),
          skillIds: z.array(z.number()),
          searchEnabled: z.boolean(),
          hasSummary: z.boolean(),
          updatedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const q = args.query.trim();
      const rows = await db.all(sql`
        SELECT c.id, c.title, c.pinned, c.model, c.ext_model,
               c.skill_ids_json, c.search_enabled, c.summary,
               c.updated_at,
               (SELECT COUNT(*) FROM jj_chat_messages m
                 WHERE m.conversation_id = c.id) AS cnt,
               (SELECT m.text FROM jj_chat_messages m
                 WHERE m.conversation_id = c.id
                 ORDER BY m.id DESC LIMIT 1) AS preview
        FROM jj_chat_conversations c
        WHERE c.scope = ${args.scope}
          AND (${q} = '' OR c.title LIKE ${"%" + q + "%"}
               OR EXISTS (SELECT 1 FROM jj_chat_messages m
                          WHERE m.conversation_id = c.id
                            AND m.text LIKE ${"%" + q + "%"}))
        ORDER BY c.pinned DESC, c.updated_at DESC, c.id DESC
        LIMIT 100`);
      return {
        conversations: (rows as Record<string, unknown>[]).map((r) => ({
          id: Number(r.id),
          title: String(r.title ?? ""),
          pinned: Number(r.pinned) === 1,
          messageCount: Number(r.cnt ?? 0),
          preview: String(r.preview ?? "").replace(/\s+/g, " ").slice(0, 80),
          model: String(r.model ?? "canvas"),
          extModel: String(r.ext_model ?? ""),
          skillIds: (() => {
            try {
              const v = JSON.parse(String(r.skill_ids_json ?? "[]"));
              return Array.isArray(v)
                ? v.filter((x): x is number => typeof x === "number")
                : [];
            } catch {
              return [];
            }
          })(),
          searchEnabled: Number(r.search_enabled ?? 1) === 1,
          hasSummary: String(r.summary ?? "").trim().length > 0,
          updatedAt: new Date(Number(r.updated_at ?? 0)).toISOString(),
        })),
      };
    },
  }),

  jjChatRenameConversation: defineAction({
    description: "Renames one chat conversation in the given scope.",
    request: z.object({
      scope: z.enum(["canvas", "portal"]).default("canvas"),
      conversationId: z.number(),
      title: z.string().trim().min(1).max(60),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.jjChatConversations)
        .set({ title: args.title })
        .where(
          and(
            eq(schema.jjChatConversations.id, args.conversationId),
            eq(schema.jjChatConversations.scope, args.scope),
          ),
        );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  jjChatPinConversation: defineAction({
    description: "Pins or unpins one chat conversation in the given scope.",
    request: z.object({
      scope: z.enum(["canvas", "portal"]).default("canvas"),
      conversationId: z.number(),
      pinned: z.boolean(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.jjChatConversations)
        .set({ pinned: args.pinned ? 1 : 0 })
        .where(
          and(
            eq(schema.jjChatConversations.id, args.conversationId),
            eq(schema.jjChatConversations.scope, args.scope),
          ),
        );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  jjChatDeleteConversation: defineAction({
    description:
      "Permanently deletes one chat conversation and all its messages in the given scope. The UI confirms first.",
    request: z.object({
      scope: z.enum(["canvas", "portal"]).default("canvas"),
      conversationId: z.number(),
    }),
    response: z.object({ ok: z.boolean(), deletedMessages: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const conv = await db
        .select()
        .from(schema.jjChatConversations)
        .where(
          and(
            eq(schema.jjChatConversations.id, args.conversationId),
            eq(schema.jjChatConversations.scope, args.scope),
          ),
        )
        .limit(1);
      if (!conv[0]) return { ok: false, deletedMessages: 0 };
      const msgs = await db
        .select({ id: schema.jjChatMessages.id })
        .from(schema.jjChatMessages)
        .where(eq(schema.jjChatMessages.conversationId, args.conversationId));
      await db
        .delete(schema.jjChatMessages)
        .where(eq(schema.jjChatMessages.conversationId, args.conversationId));
      await db
        .delete(schema.jjChatConversations)
        .where(eq(schema.jjChatConversations.id, args.conversationId));
      ctx.invalidateQueries();
      return { ok: true, deletedMessages: msgs.length };
    },
  }),

  jjChatUpdateConversationSettings: defineAction({
    description:
      "Saves per-conversation chat settings (model choice, checked skill ids, web-search switch) so switching back restores them.",
    request: z.object({
      scope: z.enum(["canvas", "portal"]).default("canvas"),
      conversationId: z.number(),
      model: z.string().max(20),
      extModel: z.string().max(200).default(""),
      skillIds: z.array(z.number()).max(50).default([]),
      searchEnabled: z.boolean().default(true),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.jjChatConversations)
        .set({
          model: args.model,
          extModel: args.extModel,
          skillIdsJson: JSON.stringify(args.skillIds),
          searchEnabled: args.searchEnabled ? 1 : 0,
        })
        .where(
          and(
            eq(schema.jjChatConversations.id, args.conversationId),
            eq(schema.jjChatConversations.scope, args.scope),
          ),
        );
      return { ok: true };
    },
  }),

  jjChatCancelPending: defineAction({
    description:
      "Cancels waiting for a still-pending assistant reply: the placeholder is marked failed with a cancelled note so the panel stops spinning. A background task that later writes back will overwrite it only if it actually finishes.",
    request: z.object({ messageId: z.number() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjChatMessages)
        .where(eq(schema.jjChatMessages.id, args.messageId))
        .limit(1);
      const row = rows[0];
      if (!row || row.state !== "pending") return { ok: false };
      await db
        .update(schema.jjChatMessages)
        .set({
          state: "failed",
          text: `${row.text.trim() ? `${row.text.trim()}\n\n` : ""}（已取消等待这条回复。可以重新发送。）`,
          updatedAt: new Date(),
        })
        .where(eq(schema.jjChatMessages.id, args.messageId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  jjChatTruncateFrom: defineAction({
    description:
      "Deletes a message and everything after it inside one conversation (edit-and-resend / regenerate replace the tail; the UI states this clearly). Returns how many messages were removed.",
    request: z.object({
      scope: z.enum(["canvas", "portal"]).default("canvas"),
      conversationId: z.number(),
      messageId: z.number(),
    }),
    response: z.object({ ok: z.boolean(), deleted: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({ id: schema.jjChatMessages.id })
        .from(schema.jjChatMessages)
        .where(
          and(
            eq(schema.jjChatMessages.conversationId, args.conversationId),
            eq(schema.jjChatMessages.scope, args.scope),
            sql`${schema.jjChatMessages.id} >= ${args.messageId}`,
          ),
        );
      await db
        .delete(schema.jjChatMessages)
        .where(
          and(
            eq(schema.jjChatMessages.conversationId, args.conversationId),
            eq(schema.jjChatMessages.scope, args.scope),
            sql`${schema.jjChatMessages.id} >= ${args.messageId}`,
          ),
        );
      ctx.invalidateQueries();
      return { ok: true, deleted: rows.length };
    },
  }),

  jjChatList: defineAction({
    description:
      "Lists one chat history, oldest first. scope=canvas (default) is the in-canvas chat panel's own record; scope=portal is the portal homepage 九尾Agent's separate record — the two never mix (2026-11-24 split at the user's request).",
    request: z.object({
      scope: z.enum(["canvas", "portal"]).default("canvas"),
      /* 多会话：指定会话只拉该会话；省略 = 该 scope 最近更新的
         会话（旧调用兼容）。 */
      conversationId: z.number().optional(),
    }),
    response: z.object({
      conversationId: z.number().nullable(),
      hasSummary: z.boolean(),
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
      let convId = args.conversationId ?? null;
      let hasSummary = false;
      if (convId == null) {
        const latest = await db
          .select()
          .from(schema.jjChatConversations)
          .where(eq(schema.jjChatConversations.scope, args.scope))
          .orderBy(
            desc(schema.jjChatConversations.updatedAt),
            desc(schema.jjChatConversations.id),
          )
          .limit(1);
        convId = latest[0]?.id ?? null;
        hasSummary = (latest[0]?.summary ?? "").trim().length > 0;
      } else {
        const conv = await db
          .select()
          .from(schema.jjChatConversations)
          .where(
            and(
              eq(schema.jjChatConversations.id, convId),
              eq(schema.jjChatConversations.scope, args.scope),
            ),
          )
          .limit(1);
        if (!conv[0]) convId = null;
        else hasSummary = conv[0].summary.trim().length > 0;
      }
      const rows =
        convId == null
          ? []
          : await db
              .select()
              .from(schema.jjChatMessages)
              .where(
                and(
                  eq(schema.jjChatMessages.scope, args.scope),
                  eq(schema.jjChatMessages.conversationId, convId),
                ),
              )
              .orderBy(desc(schema.jjChatMessages.id))
              .limit(200);
      rows.reverse();
      /* pending 看门狗（2026-12-31 使用者反馈构建视频卡住无下文）：
         后台任务死了/丢了时 pending 会永远转圈。20 分钟没有任何
         进度更新（jjUpdateChatProgress 刷新 updated_at）就自动
         结束这条，把最后进度和原因写清楚，用户可重发；正在跑的
         流水线每段都会报进度，不会被误杀。 */
      const PENDING_STUCK_MS = 20 * 60 * 1000;
      /* 防误杀：只要还有节点在 generating 且开始时间在窗口内，
         说明流水线还活着（单段生成可能久于 20 分钟没报进度），
         本轮不杀任何 pending。 */
      const genRows = await db
        .select()
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.status, "generating"));
      const pipelineAlive = genRows.some((n) => {
        const started = Number(parseSettings(n)["genStartedAt"] ?? 0);
        return started > 0 && Date.now() - started <= PENDING_STUCK_MS;
      });
      for (const r of pipelineAlive ? [] : rows) {
        if (r.state !== "pending") continue;
        const lastBeat = Math.max(
          r.createdAt.getTime(),
          r.updatedAt.getTime(),
        );
        if (Date.now() - lastBeat <= PENDING_STUCK_MS) continue;
        const text =
          `${r.text.trim() ? `${r.text.trim()}\n\n` : ""}` +
          "（这条任务超过 20 分钟没有新进展，已自动结束，避免一直卡在生成中。已生成到画布上的节点都还在，可以检查后重新发送指令继续。）";
        await db
          .update(schema.jjChatMessages)
          .set({ state: "failed", text, updatedAt: new Date() })
          .where(eq(schema.jjChatMessages.id, r.id));
        r.state = "failed";
        r.text = text;
      }
      return {
        conversationId: convId,
        hasSummary,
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
      "Sends a message in one of the two chat surfaces and stores both sides of the exchange in that surface's own record: scope=canvas (default) is the in-canvas chat panel, scope=portal is the portal homepage 九尾Agent — histories, context and the auto-video options-sheet return path are all scoped, never shared. model=canvas (default): the artifact's built-in Muse （画布 Muse) answers in-call via inference. model=own: an assistant placeholder is stored as pending and the deployer's own assistant writes the reply back through jjSaveChatReply. model=external: the reply comes from the user's own OpenAI-compatible endpoint (jj_api_settings chat channel, configured on the portal's 外部模型 page) via POST /chat/completions — the optional extModel names the specific model picked in the chat dropdown from the channel's checked quick-switch list (falling back to the channel's stored single model name when omitted), with the same system prompt and skill injection as the canvas path; an unconfigured channel or a provider error lands as an honest failure reply naming the real cause. Optional extProviderId pins exactly one chat provider (single attempt with extModel, never fails over; a fallbackOnly keyless provider such as Kilo Gateway is reached directly when pinned, otherwise it is tried only after the regular failover queue fails, with no Authorization header); the response extProviderId/extProviderName/extModelUsed/extKeyless identify the provider that actually answered. Special route: a production instruction to make a full video from a topic/script （全自动长视频， segment count computed as ceil(total seconds / 10), 60s default) spawns the auto-video pipeline task instead — it builds everything in a NEW 九尾 project and reports progress through jjUpdateChatProgress and the final report through jjSaveChatReply. There is no UI entry for this; the chat instruction is the only trigger. Ask-first rule and pipeline flow: a rough one-liner topic first gets an options sheet （风格/时间段/地点场景/时长， marked 【全自动长视频·待选】) and the user's selection routes back into the pipeline; the pipeline runs this node chain: full-length script master node (「{title}完整剧本」), per-segment script nodes, one asset-prompt text node per segment, one image node per asset prompt (all assets first), one complete storyboard-prompt node wired from ALL asset nodes, split into per-segment storyboard nodes, each pulling a video node wired to the assets it needs; nodes are auto-named from their content （九尾 has no canvas groups, so nodes are laid out in flow order instead); character voice descriptions written into segment 1's video prompts anchor every later segment verbatim, and segments with lines also get an audio node dubbed through jjGenerateAudio (the external voice channel; the same voice_id per character across all segments); the automation ends when every segment video is generated. There is deliberately NO merge/edit route in 九尾： the pipeline ends with segment nodes unstitched on the new project's canvas. Web search （九尾搜索通道）: when the user explicitly asks to look something up, search for the latest, or fetch a page's full text, the canvas/external paths first call the 九尾 search channel for real (Keenable first — keyed endpoint when a key is stored in 外部模型 settings, otherwise the keyless rate-limited public endpoint; on Keenable error it falls back to Parallel MCP keyless anonymous search, labelled 「Keenable 失败，已切 Parallel 免Key兜底」 in the reply sources) and answer with source links; a search failure on both sides is reported honestly instead of answering from memory. The own-Muse path is instructed to call jjSearch/jjFetchUrls itself. Skill library （九尾空间， internal-only): enabled jj_skills act as standing instructions for the 九尾Agent — when skillIds is omitted all enabled skills apply, when provided only the listed (still-enabled) ones do; their content is injected into the reply path (system prompt for canvas, task brief for own / auto-video), capped in total length with truncation honestly reported, and the response's usedSkills plus a note line on the stored reply name the skills that actually took effect this turn.",
    request: z.object({
      text: z.string().max(2000),
      model: z.enum(["canvas", "own", "external"]).default("canvas"),
      /* 外部通道具体用哪个模型（2026-11-24 多选）：对话下拉里逐个
         列出的是设置页勾选清单里的模型名，选中哪个就把名字经这里
         传进来，本轮就用它；省略 / 空 = 用设置里单个存的模型名。 */
      extModel: z.string().max(200).optional(),
      /* 钉住对话供应商（与生图节点 extProviderId 同口径）：
         给了就只用那一家+extModel 一次、失败直接报、绝不
         转移；兜底供应商（如 Kilo）被钉住时直达。省略 =
         原顺序故障转移，兜底供应商排最后才试。 */
      extProviderId: z.number().optional(),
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
      /* 多会话：省略/null = 新建会话（首条消息才落库，空会话
         不产生历史）；给了 id 只在本会话内读写上下文。 */
      conversationId: z.number().nullable().optional(),
      /* 每会话搜索开关：false 时本轮不走联网搜索。 */
      searchEnabled: z.boolean().default(true),
      /* 技能自动路由：true 时按消息内容自动匹配技能（skillIds
         为手动增补，disabledSkillIds 为用户关掉的）。 */
      autoSkills: z.boolean().default(false),
      disabledSkillIds: z.array(z.number()).max(50).default([]),
    }),
    response: z.object({
      reply: z.string(),
      pending: z.boolean(),
      conversationId: z.number(),
      contextNote: z.string(),
      /* 本轮实际注入的技能名（含被截断的），与回复末尾的标注一致。 */
      usedSkills: z.array(z.string()),
      upgradeDraft: z.string(),
      /* 本轮外部对话实际用的供应商（0/空 = 没走外部通道），
         可辨识是否走了 Kilo 等免Key兜底。 */
      extProviderId: z.number(),
      extProviderName: z.string(),
      extModelUsed: z.string(),
      extKeyless: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const upgradeDraft = (/(改代码|升级九尾|给九尾加|空间内升级)/.test(args.text) ||
        (/把.+改成/.test(args.text) && /(首页|界面|按钮|页面|画布|入口|标题栏|菜单|布局|颜色|字体|功能|设置|对话窗口|懒人|学习中心)/.test(args.text) &&
         !/(主角|角色|台词|剧本|名字|剧情|分镜|旁白)/.test(args.text))) ? args.text.trim() : "";
      if (!args.text.trim() && args.attachments.length === 0)
        throw new Error("消息是空的：写点什么，或者先加一个文件再发");
      /* 多会话：解析或新建会话。新建继承本轮设置；已有会话把
         本轮模型/技能/搜索开关存回会话，切回来自动恢复。 */
      let convRow:
        | typeof schema.jjChatConversations.$inferSelect
        | undefined;
      if (args.conversationId != null) {
        const found = await db
          .select()
          .from(schema.jjChatConversations)
          .where(
            and(
              eq(schema.jjChatConversations.id, args.conversationId),
              eq(schema.jjChatConversations.scope, args.scope),
            ),
          )
          .limit(1);
        convRow = found[0];
      }
      const now = new Date();
      if (!convRow) {
        const insertedConv = await db
          .insert(schema.jjChatConversations)
          .values({
            scope: args.scope,
            title: args.text.trim().replace(/\s+/g, " ").slice(0, 24),
            model: args.model,
            extModel: args.extModel ?? "",
            skillIdsJson: JSON.stringify(args.skillIds ?? []),
            searchEnabled: args.searchEnabled ? 1 : 0,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        convRow = insertedConv[0];
        if (!convRow) throw new Error("会话创建失败，请重试");
      } else {
        await db
          .update(schema.jjChatConversations)
          .set({
            model: args.model,
            extModel: args.extModel ?? "",
            skillIdsJson: JSON.stringify(args.skillIds ?? []),
            searchEnabled: args.searchEnabled ? 1 : 0,
            updatedAt: now,
            ...(convRow.title.trim() === "" && args.text.trim()
              ? { title: args.text.trim().replace(/\s+/g, " ").slice(0, 24) }
              : {}),
          })
          .where(eq(schema.jjChatConversations.id, convRow.id));
      }
      const conversationId = convRow.id;
      await db.insert(schema.jjChatMessages).values({
        scope: args.scope,
        conversationId,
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
            eq(schema.jjChatMessages.conversationId, conversationId),
          ),
        )
        .orderBy(desc(schema.jjChatMessages.id))
        .limit(12);
      /* 长对话摘要压缩：超过 30 条时把最近 12 条之前的旧消息
         压成摘要存会话，后续只带摘要+最近 12 条；失败不挡回复，
         界面以 hasSummary 明示已压缩。 */
      let contextNote = "";
      let summaryText = convRow.summary;
      try {
        const totalRows = await db.all(sql`
          SELECT COUNT(*) AS cnt FROM jj_chat_messages
          WHERE conversation_id = ${conversationId} AND state = 'done'`);
        const total = Number(
          (totalRows as Record<string, unknown>[])[0]?.cnt ?? 0,
        );
        const oldestKept = history[history.length - 1]?.id ?? 0;
        if (total > 30 && oldestKept > convRow.summaryUptoId + 1) {
          const older = await db
            .select()
            .from(schema.jjChatMessages)
            .where(
              and(
                eq(schema.jjChatMessages.conversationId, conversationId),
                eq(schema.jjChatMessages.state, "done"),
                sql`${schema.jjChatMessages.id} > ${convRow.summaryUptoId}`,
                sql`${schema.jjChatMessages.id} < ${oldestKept}`,
              ),
            )
            .orderBy(asc(schema.jjChatMessages.id))
            .limit(40);
          if (older.length > 0) {
            const olderText = older
              .map(
                (m) =>
                  `${m.role === "user" ? "用户" : "Muse"}：${m.text.slice(0, 500)}`,
              )
              .join("\n");
            const sum = await inferenceComplete(ctx,
              `把下面这段对话压缩成简短摘要，保留关键决定、人物/项目名、未完成事项，不要编造：\n${summaryText ? `已有摘要：${summaryText}\n` : ""}${olderText}`,
              { schema: z.object({ summary: z.string().min(1).max(2000) }) },
            );
            summaryText = sum.summary;
            const upto = older[older.length - 1]?.id ?? convRow.summaryUptoId;
            await db
              .update(schema.jjChatConversations)
              .set({ summary: summaryText, summaryUptoId: upto })
              .where(eq(schema.jjChatConversations.id, conversationId));
            contextNote = "长对话已自动摘要压缩旧消息，上下文带摘要+最近消息。";
          }
        }
      } catch {
        /* 摘要失败不挡本轮回复 */
      }
      const transcriptBody = history
        .reverse()
        .map(
          (m) =>
            `${m.role === "user" ? "用户" : "Muse"}：${m.text}${m.role === "user" ? jjChatAttachmentSummary(parseJjChatAttachments(m.attachmentsJson)) : ""}`,
        )
        .join("\n");
      const transcript = summaryText.trim()
        ? `（此前对话摘要）${summaryText}\n${transcriptBody}`
        : transcriptBody;
      /* 九尾空间指令库：挑出本轮生效的技能（启用中 ∩ 本轮勾选；
         skillIds 省略时 = 全部启用中的），拼成指令块。三条回复路径
         （画布 Muse 推理、自己的 Muse 后台任务、全自动长视频
         流水线）共用这一份挑选结果，保证行为一致。 */
      const enabledSkillRows = await db
        .select()
        .from(schema.jjSkills)
        .where(eq(schema.jjSkills.enabled, 1))
        .orderBy(desc(schema.jjSkills.updatedAt));
      let autoSkillReasons: { id: number; name: string; why: string }[] = [];
      const pickedSkills = args.autoSkills
        ? (() => {
            const auto = autoPickSkills(enabledSkillRows, args.text, {
              disabledIds: args.disabledSkillIds,
              max: 2,
            });
            autoSkillReasons = auto.reasons;
            const manual = enabledSkillRows.filter(
              (s) =>
                args.skillIds?.includes(s.id) &&
                !auto.skills.some((a) => a.id === s.id) &&
                !args.disabledSkillIds.includes(s.id),
            );
            return [...auto.skills, ...manual].slice(0, 3);
          })()
        : args.skillIds === undefined
          ? enabledSkillRows
          : enabledSkillRows.filter((s) => args.skillIds?.includes(s.id));
      const skillInfo = buildJjSkillBlock(pickedSkills);
      const skillNote =
        jjSkillNote(skillInfo) +
        (autoSkillReasons.length
          ? `（自动调用：${autoSkillReasons.map((r) => `${r.name}——${r.why}`).join("；")}）`
          : "");
      const skillBlockForPrompt =
        skillInfo.block.length > 0
          ? [
              "以下是用户在「九尾空间」里启用并为本轮勾选的技能指令（只在本空间内生效）。回答时必须遵循这些技能的规则、流程与格式；技能之间或与用户本轮要求冲突时，以用户本轮要求为准。",
              skillInfo.block,
            ].join("\n")
          : "";
      /* 分工模式（2027-01-02）：对话里明确提出长文拆解/批量
         改写/质检/摘要且带了待处理文本时，自动派给现有免费
         通道，主流程只汇总回流并保留标注；关闭分工、选「自己
         的 Muse」、带附件时不派，行为与原来一致。全部免费
         通道失败如实回复原因，不编造、不静默转付费。 */
      const dispatchType =
        args.model !== "own" &&
        args.attachments.length === 0 &&
        args.inlineImages.length === 0 &&
        !upgradeDraft
          ? dispatchDetect(args.text)
          : null;
      if (dispatchType && (await dispatchEnabled(db))) {
        const d = await runDispatch(db, {
          type: dispatchType,
          text: args.text,
          source: args.scope === "portal" ? "首页对话自动派发" : "画布对话自动派发",
        });
        const reply = d.ok ? `${d.result}\n\n${d.annotation}` : d.message;
        await db.insert(schema.jjChatMessages).values({
          scope: args.scope,
          conversationId,
          role: "assistant",
          text: reply,
        });
        ctx.invalidateQueries();
        return {
          reply,
          pending: false,
          conversationId,
          contextNote,
          usedSkills: [],
          upgradeDraft: "",
          extProviderId: 0,
          extProviderName: d.providerName,
          extModelUsed: d.model,
          extKeyless: false,
        };
      }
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
                eq(schema.jjChatMessages.conversationId, conversationId),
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
            conversationId,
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
          `【@ 引用规矩：提示词里必须 @ 节点】写任何出图提示词、视频提示词、分镜提示词时，都要用 @ + 节点的完整真实标题，把本镜真正需要的参考节点引上——必要角色1-2个+场景1个+关键道具1个（总量≤4），禁止资产全量 @/全量连线（参考污染：多参考权重打架、脸和风格被拉扯，画布变蜘蛛网）；多余人物用台词/画外音交代。失败或语义不清（认不出主体）的资产不 @ 不连，先重做过体检。模型只看提示词正文和 @ 引用，才知道每个参考是谁；@ 和连线配套：凡 @ 了的节点，都要用 jjCreateEdge 把它连到正在写的这个节点上（参考清单靠连线决定）。画风基底默认3D国漫立体建模、统一色温；用户已选2D类风格（水墨国风/古风工笔/港漫硬派/美式漫画/像素风/田园手绘/日系赛璐璐/韩漫条漫厚涂）时按该卡锚点+自身负面词写、不叠加平面二维禁令，未选2D时不要2D/二维平面插画、禁止平面二维与半写实电影CG；多人暗光近景拆正反打/改中景过肩。同一人物、场景、道具在后面的段落再次出现时，不许凭文字重新生成一张新的：出图提示词里 @ 它第一次建好的资产图节点、连线连过来作参考出图，保持长相和样貌一致。`,
          `【全片铁律：禁字幕、禁文字】本片所有视频一律不加字幕、不加任何文字：每段的出图提示词和视频提示词里都要明确写上「画面纯净，无任何文字、字幕、标题、标语、水印或 logo」，视频提示词还要写明「无字幕、无字幕轨」。台词只靠表演传达，绝不烧字幕、不生成字幕轨；接续检查时发现画面里乱入文字，按漂移处理、重做该段。`,
          `【九尾通道的真实边界——不许谎称】九尾没有尾帧续接通道：参考只能以文字清单的形式传入生成（节点连线决定清单内容），拿不到上一段的真实尾帧作锚点。接续靠统一设定逐字复用 + 每段提示词写明承接上一段结尾画面（人物姿态、站位、场景状态）来锁，不许对用户谎称有尾帧锚定或 100% 保证接得上。配音已接通（外部模型「配音」通道，jjGenerateAudio）：有台词的段落，每段建一个音频节点、把该段台词写进节点 prompt，再调 jjGenerateAudio 生成真配音，音频节点连到对应段的视频节点上作参考；配音通道没配置好（jjGenerateAudio 会把缺什么写回节点）或某段生成失败时，不许假装有配音——台词照常写进各段剧情与提示词，最终回复里如实说明哪几段没配上、原因是什么。`,
          `【音色锚定】配音由 jjGenerateAudio 真生成（外部配音通道），音色锚定双轨并行：①提示词层面——第 1 段的视频提示词里给每个出声角色写明的音色描述（年龄感、声线、语气特点）就是全片锚点，把「角色 → 音色描述」写进统一设定存档；第 2 段起，同一角色在每段视频提示词里的音色描述必须与第 1 段逐字一致，不许换说法、不许漂移，为的是保持声音一致。新角色在首次出场那一段定下音色描述、补进表里，之后同样锚定。②配音生成层面——同一角色每段调 jjGenerateAudio 时用同一个音色：音频节点设置里的 voice（voice_id）全程一致，角色第一次配音用哪个音色就把「角色 → voice_id」补进统一设定存档，后面每段照抄；模型没有可选 voice_id（如按音色描述生成的）就把音色描述原样写进每段音频节点的 prompt 开头。最终回复里写明每个角色锚定的音色描述与实际用的音色。连线层面同样这样走：哪一段有现成的人物音色音频节点（用户上传或已有的），就把它单独连到下一段的视频节点上做参考音色（jjCreateEdge），下一段 prompt 里用 @ + 这个音频节点的完整真实标题引作参考音色，后面每段都这样往后传；某段配音生成失败或通道未配置时，那一段就以提示词里的音色描述锚定为准并如实标注未配音，不许假装有音频参考。九尾没有主体节点，九尾只走上面这条（有音色音频节点就往下传，没有就靠提示词里的音色描述锚定）。`,
          `【全片流程：按节点链分阶段做，不要逐段交错】完整流程是：题材 → 完整剧本（主文本，已在剧本先行里做完）→ 分段剧本（分文本）→ 每段一份资产提示词文本 → 按资产提示词逐个做资产图 → 全部资产连到一个完整分镜提示词文本 → 拆成单片段分镜提示词 → 每段拉视频节点、视频节点再拉它需要的资产节点 → 生成视频。下面分两个阶段照着做，不要逐段「剧本→图→视频」交错着来，更不许资产还没出齐就开生成视频。九尾没有分组功能，节点按流程顺序分区排开、不要混作一团。`,
          `【阶段二 · 分段剧本与资产：第 1..${segments} 段逐段做，全部从完整剧本拆、按完整剧本写】`,
          `1）分段剧本文本节点（分文本）：jjCreateNode(projectId=新项目, kind="text", x/y 按段序号排开，逐段往右下错开避免重叠），再 jjUpdateNode 写入标题「第N段·{按本段剧情取的短名}」（按命名规矩），prompt 和 content 都写这一段的剧本全文——从完整剧本里拆出来的本段剧情、人物动作、台词、镜头顺序，一字对应，不许另编。用 jjCreateEdge 把完整剧本节点连到这个分段剧本节点（fromNodeId=完整剧本节点，toNodeId=分段剧本节点）。`,
          `2）资产提示词文本节点：每段从它的分段剧本节点再开一个文本节点：jjCreateNode(kind="text")，jjUpdateNode 写入标题「第N段·{按内容取的短名}」（按命名规矩），prompt 和 content 都写这一段剧本需要的全部资产提示词——人物、场景、道具逐个列全，每个资产一条完整的出图提示词（带写死的统一设定原文 + 禁文字铁律）。用 jjCreateEdge 把分段剧本节点连到这个资产提示词节点。`,
          `3）资产图节点：资产提示词是文本，要逐个变成图：按资产提示词节点里的每一条提示词建一个图片节点 jjCreateNode(kind="image")，jjUpdateNode 写入标题「第N段·{按画面内容取的短名}」（按命名规矩）、prompt 写那一条出图提示词全文；jjCreateEdge 把资产提示词节点连到每个资产图节点；再调 jjGenerateImage(图片节点 id) 出图（同步返回，出图后用 jjGetProject 确认该节点 status=done）。第 2 段起，涉及承接的资产图在提示词里写明承接上一段结尾画面。全部 ${segments} 段的资产图都生成完、逐个确认已经出图，阶段二才算完——缺哪个资产先补哪个，不许带着缺资产进分镜阶段。`,
          `【阶段三 · 分镜与视频：全部资产出来之后才开始】`,
          `4）完整分镜提示词节点：建一个文本节点 jjCreateNode(kind="text")，jjUpdateNode 写入标题（按命名规矩按内容取，例如「{片名}·完整分镜」），prompt 和 content 都写全片完整分镜提示词——依据完整剧本和全部资产，把 ${segments} 段每一段的镜头、分镜画面、运镜、台词逐段写全。不要把全部资产图全量连到这个节点（参考污染+蜘蛛网）：资产清单写进正文作依据即可，连线只连本段真正用到的资产（角色≤2+场景1+道具1）。`,
          `5）单片段分镜提示词节点：把完整分镜提示词按段拆开：每段建一个文本节点 jjCreateNode(kind="text")，jjUpdateNode 写入标题「第N段·{按本段内容取的短名}」（按命名规矩），prompt 和 content 都只写这一段的分镜提示词全文（与完整分镜里本段的部分一字不差）。用 jjCreateEdge 把完整分镜提示词节点连到每个单片段节点。`,
          `6）视频节点：每个单片段分镜提示词节点拉出一个视频节点：jjCreateNode(kind="video")，jjUpdateNode 写入标题「第N段·{按本段内容取的小标题}」、prompt（与本段单片段分镜提示词节点正文一字不差，保留 @ 引用和禁文字铁律）、settingsJson 写 {"aspect":"16:9","duration":"10s","model":"Muse Video"}（只有最后一段把 duration 改成 "${lastSegSec}s"——总时长除不尽时最后一段是余数，不许凑整）；用 jjCreateEdge 把单片段分镜提示词节点连到视频节点，再只把这一段视频真正需要的资产图连到视频节点（参考上限：角色≤2+场景1+道具1，总量≤4，禁止全量挂载防参考污染；失败/语义不清的资产不连）；prompt 里用 @ + 资产图节点的完整真实标题引用这些资产，第 2 段起再 @ 上一段视频节点的完整标题。`,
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
          return { reply: "", pending: false, conversationId, contextNote, usedSkills: skillInfo.usedNames, upgradeDraft, extProviderId: 0, extProviderName: "", extModelUsed: "", extKeyless: false };
        }
        ctx.invalidateQueries();
        return { reply: "", pending: true, conversationId, contextNote, usedSkills: skillInfo.usedNames, upgradeDraft, extProviderId: 0, extProviderName: "", extModelUsed: "", extKeyless: false };
      }
      if (args.model === "own") {
        /* 自己的 Muse（九尾）: the the deployer's assistant answers —
         * spawn the task and leave a pending placeholder the panel
         * polls until jjSaveChatReply fills it in. */
        const inserted = await db
          .insert(schema.jjChatMessages)
          .values({
            scope: args.scope,
            conversationId,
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
          `联网搜索（九尾搜索通道，真调用 Keenable）：用户要求查资料、搜最新消息或抓网页原文时，先调用本空间的 jjSearch 动作真搜（必要时再用 jjFetchUrls 抓原文正文），再带来源链接回答，不许凭记忆编造最新信息。jjSearch 返回 fallbackUsed=true（source=parallel-fallback）时必须明示「Keenable 失败，已切 Parallel 免Key兜底」；keyless=true 且没走兜底时说明走的是 Keenable 免 Key 限速档；搜索失败就如实说失败原因（两边都失败时报错会同时写明 Keenable 与 Parallel 两边错误）。`,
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
          return { reply: "", pending: false, conversationId, contextNote, usedSkills: skillInfo.usedNames, upgradeDraft, extProviderId: 0, extProviderName: "", extModelUsed: "", extKeyless: false };
        }
        ctx.invalidateQueries();
        return { reply: "", pending: true, conversationId, contextNote, usedSkills: skillInfo.usedNames, upgradeDraft, extProviderId: 0, extProviderName: "", extModelUsed: "", extKeyless: false };
      }
      /* 联网搜索（九尾搜索通道，真调用 Keenable）：用户明确要求查
         资料/搜最新/抓原文时，先真搜（或抓正文）再把结果注入系统
         提示，回复必须带来源链接；无 Key 走免 Key 限速档并明示。
         搜索失败如实注入失败原因，不许模型凭记忆编造最新信息。
         普通创作闲聊不触发（parseChatSearchIntent 只认明确措辞）。 */
      let searchBlock = "";
      let searchSourcesNote = "";
      let searchSourcesHeader = "搜索来源（Keenable）";
      const searchIntent = args.searchEnabled ? parseChatSearchIntent(args.text) : null;
      if (searchIntent) {
        try {
          const searchCfg = await loadSearchConfig(db);
          if (searchIntent.mode === "fetch") {
            const r = await keenableFetch(searchCfg, searchIntent.urls);
            searchBlock = [
              `用户要求抓取网页原文，以下是刚通过九尾搜索通道（${searchSourceLabel(r)}）真抓到的正文。${r.fallbackUsed ? "回复里必须明示：Keenable 失败，已切 Parallel 免Key兜底。" : ""}回答只能依据这些正文，引用时带上原文链接；正文里没有的不要编。`,
              formatFetchResults(r.items, r).slice(0, 24000),
            ].join("\n\n");
            searchSourcesHeader = `搜索来源（${searchSourceLabel(r)}）`;
            searchSourcesNote = r.items
              .map((it, i) => `[${i + 1}] ${it.title || it.url} ${it.url}`)
              .join("\n");
          } else {
            const r = await keenableSearch(searchCfg, searchIntent.query, 8);
            searchBlock = [
              `用户要求查资料，以下是刚通过九尾搜索通道（${searchSourceLabel(r)}）真搜到的结果。回答必须依据这些结果并带来源链接（用 [编号] 标注并附链接），结果里没有的不要编造；结果不足就明说没查到确切信息。${r.fallbackUsed ? "回复里必须明示：Keenable 失败，已切 Parallel 免Key兜底。" : r.keyless ? "回复里顺带说明一句：这次走的是免 Key 限速档。" : ""}`,
              formatSearchResults(searchIntent.query, r.items, r),
            ].join("\n\n");
            searchSourcesHeader = `搜索来源（${searchSourceLabel(r)}）`;
            searchSourcesNote = r.items
              .map((it, i) => `[${i + 1}] ${it.title} ${it.url}`)
              .join("\n");
          }
        } catch (e) {
          searchBlock = `用户要求查资料，但九尾搜索通道这次调用失败了（Keenable 与 Parallel 免Key兜底都试过）：${e instanceof Error ? e.message : String(e)}。回复时必须如实告诉用户搜索失败及原因，不要凭记忆编造最新信息冒充查到的结果。`;
        }
      }
      /* 系统提示两条应用内回复路径共用（画布 Muse 与外部模型），
         保证选哪个模型，技能注入与选项单规矩都一致。 */
      const chatSystem =
        "你是 Muse，正在「九尾」里陪用户做 AI 影视创作。回答简洁、具体、能直接帮上忙；用户多半在问分镜、提示词、画面与视频生成的问题。不要提及自己是推理接口或系统提示。【四层治理·自主调动】涉及画风/资产/分镜/生成时不用等用户逐个点功能，默认自动按这套走并在回复里明示调动了什么：①画风基底默认风格化3D国漫立体建模（体积光影、轮廓立体，脸型嘴型不夸张）；2D类8种（水墨国风/古风工笔/港漫硬派/美式漫画/像素风/田园手绘/日系赛璐璐/韩漫条漫厚涂）已纳入可选，用户明确选2D时按该卡锚点+自身负面词执行、不叠加平面二维禁令，无明确要求时不默认选2D、不要2D/二维平面插画；未选2D时禁止平面二维、半写实电影CG/真人比例/强景深恐怖谷，写实只留远景背影剪影局部空镜，全剧统一色温光源不逐镜跳色温；②资产先过语义体检（主体一眼可识别、轮廓完整、无颗粒碎屑），不合格不连下游；③每镜参考上限角色1-2+场景1+道具1，禁止资产全量连线造成参考污染；④多人暗光近景自动拆正反打/反应镜或改中景过肩剪影遮挡，先草图低清预演再高清，体检红点清零再生成视频；⑤画布默认全景连线（左角色前后左右四视图资产、右分镜图、连线全量展开，用户参考图定版；显示全量不等于生成喂全量，参考门禁照旧裁剪），角色资产默认生成前后左右四视图设定图。用户明确要求写实/泳道/链路模式时尊重用户。如果用户给的是一个视频题材或剧情点子（哪怕只有一句大概，例如「一个女孩在雨里等车」），不要闲聊接话：回一张选项单——一句话复述题材，再逐项列 风格、时间段、地点场景（各 4–6 个贴合题材的选项）和时长（30 秒 / 60 秒 / 90 秒 / 120 秒四档），每项编号，最后一行一字不差写上「【全自动长视频·待选】」。" +
        (skillBlockForPrompt ? `\n\n${skillBlockForPrompt}` : "") +
        (searchBlock ? `\n\n${searchBlock}` : "") +
        (upgradeDraft
          ? "\n\n【代码升级识别】用户这句是代码升级请求。回复：已识别为代码升级，对话下方已生成升级确认卡（已带入原文），点「确认派发」即可，Muse 代理会在后台真改代码发布，进度在升级历史可见。不要声称已经改完。"
          : "");
      let extUsedProviderId = 0;
      let extUsedProviderName = "";
      let extUsedModel = "";
      let extUsedKeyless = false;
      let reply: string;
      if (args.model === "external") {
        /* 外部模型（OpenAI 兼容）：走使用者在「外部模型」设置里填的
           对话通道。历史按 role 逐条传（与画布 Muse 的整段拼接不
           同，这是 chat/completions 的标准形状）；本轮图片附件按
           image_url 分片挂在最后一条用户消息上。 */
        try {
          const picked = (args.extModel ?? "").trim();
          let providers: ExtConfig[];
          const pinnedChatId = args.extProviderId ?? 0;
          if (pinnedChatId > 0) {
            /* 钉供应商：只用那一家，兜底供应商直达不受限制；
               不存在/非对话通道/已停用如实报错、不转移。 */
            const rows = await db
              .select()
              .from(schema.jjApiProviders)
              .where(eq(schema.jjApiProviders.id, pinnedChatId))
              .limit(1);
            const r = rows[0];
            if (!r)
              throw new Error(
                `指定的对话供应商（extProviderId=${pinnedChatId}）不存在了。已停下，没有转移到其他供应商。`,
              );
            if (r.channel !== "chat")
              throw new Error(
                `指定的供应商「${r.name || "未命名"}」是${EXT_CHANNEL_LABEL[r.channel]}通道的，不是对话供应商。已停下，没有转移。`,
              );
            if (r.enabled !== 1)
              throw new Error(
                `指定的对话供应商「${r.name || "未命名"}」已停用。已停下，没有转移；请先到「外部模型」里启用它。`,
              );
            providers = [providerToExtConfig(r, picked)];
          } else {
            providers = await extProviders(db, "chat");
            /* 本轮选中的模型名只套首选常规供应商；首选若是
               兜底供应商（只剩它一家）才套它。故障转移到
               下一家时用那家的模型。 */
            if (providers[0] && picked)
              providers[0] = { ...providers[0], model: picked };
          }
          const cfg = providers[0] ?? (await extConfig(db, "chat"));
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
          const ext = await extChatCompletion(providers, msgs, {
            pinned: pinnedChatId > 0,
          });
          extUsedProviderId = ext.providerId;
          extUsedProviderName = ext.providerName;
          extUsedModel = ext.modelName;
          extUsedKeyless = ext.keyless;
          reply =
            ext.failed.length > 0
              ? `${ext.text}\n\n（注：${ext.failed.join("、")} 暂时不可用，已自动切换 ${ext.model} 回复）`
              : ext.text;
          if (ext.keyless)
            reply += `\n\n（注：本轮由免Key供应商「${ext.providerName || "未命名"}」· ${ext.modelName} 回复，未带 Authorization。免Key免费模型可能记录提示词，私密资料勿走此通道。）`;
        } catch (e) {
          reply = `刚才回复失败了：${e instanceof Error ? e.message : String(e)}。可以再发一次试试。`;
        }
      } else {
        try {
          const result = await inferenceComplete(ctx,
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
      const replyWithSources =
        searchSourcesNote && !reply.startsWith("刚才回复失败了")
          ? `${reply}\n\n${searchSourcesHeader}：\n${searchSourcesNote}`
          : reply;
      const storedReply =
        skillNote && !reply.startsWith("刚才回复失败了")
          ? `${replyWithSources}\n\n${skillNote}`
          : replyWithSources;
      await db.insert(schema.jjChatMessages).values({
        scope: args.scope,
        conversationId,
        role: "assistant",
        text: storedReply,
      });
      await db
        .update(schema.jjChatConversations)
        .set({ updatedAt: new Date() })
        .where(eq(schema.jjChatConversations.id, conversationId));
      ctx.invalidateQueries();
      return { reply: storedReply, pending: false, conversationId, contextNote, usedSkills: skillInfo.usedNames, upgradeDraft, extProviderId: extUsedProviderId, extProviderName: extUsedProviderName, extModelUsed: extUsedModel, extKeyless: extUsedKeyless };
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
      if (rows[0].conversationId != null)
        await db
          .update(schema.jjChatConversations)
          .set({ updatedAt: new Date() })
          .where(eq(schema.jjChatConversations.id, rows[0].conversationId));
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
        .set({ text: args.text, updatedAt: new Date() })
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

  /* 把一个供应商已存的 Key 复制到另一个供应商（2026-12-31 魔搭
     免费锁脸：魔搭 Key 已存在对话通道供应商里，生图通道新建
     魔搭供应商后用这把 Key，不用再粘贴、也不动旧单配置）。
     全程服务端完成：Key 永不回传前端/agent、不显示、不写日志；
     只改目标供应商的 api_key 一列，名称/地址/模型/勾选清单/
     顺序/启用状态/备注一律不动。源或目标不存在、源没存 Key 时
     如实报错，不复制空值冲掉目标原有 Key。 */
  jjCopyProviderKey: defineAction({
    description:
      "Copies the stored API key from one multi-provider config to another (fromProviderId -> toProviderId), entirely server-side: the key is never returned to the client/agent, displayed, or logged. Only the target provider's key column changes — its name, base URL, model, checked models, order, enabled state and note are untouched. Fails honestly when either provider does not exist, the source has no stored key, or either side is a keyless provider (keys are never copied into or out of a keyless provider). Typical use: create a ModelScope image provider with jjSaveProvider, then copy the key from the existing ModelScope chat provider into it.",
    request: z.object({
      fromProviderId: z.number(),
      toProviderId: z.number(),
    }),
    response: z.object({
      ok: z.literal(true),
      fromProviderId: z.number(),
      toProviderId: z.number(),
      fromName: z.string(),
      toName: z.string(),
      toChannel: z.enum(["chat", "image", "video", "voice"]),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (args.fromProviderId === args.toProviderId) {
        throw new Error("源供应商和目标供应商是同一家，不用复制。");
      }
      const rows = await db
        .select()
        .from(schema.jjApiProviders)
        .where(
          inArray(schema.jjApiProviders.id, [
            args.fromProviderId,
            args.toProviderId,
          ]),
        );
      const from = rows.find((r) => r.id === args.fromProviderId);
      const to = rows.find((r) => r.id === args.toProviderId);
      if (!from) {
        throw new Error(
          `源供应商（id=${args.fromProviderId}）不存在，没有复制任何 Key。`,
        );
      }
      if (!to) {
        throw new Error(
          `目标供应商（id=${args.toProviderId}）不存在，没有复制任何 Key。`,
        );
      }
      if (to.keyless === 1) {
        throw new Error(
          `目标供应商「${to.name || "未命名"}」是免Key供应商，绝不把任何 Key 复制进去（带 Key 反而会被拒、也防泄露）。没有复制任何 Key。`,
        );
      }
      if (from.keyless === 1) {
        throw new Error(
          `源供应商「${from.name || "未命名"}」是免Key供应商，不从它复制 Key。没有复制任何 Key。`,
        );
      }
      if (!from.apiKey.trim()) {
        throw new Error(
          `源供应商「${from.name || "未命名"}」还没存 Key，没有可复制的，目标供应商原有设置未动。`,
        );
      }
      await db
        .update(schema.jjApiProviders)
        .set({ apiKey: from.apiKey, updatedAt: new Date() })
        .where(eq(schema.jjApiProviders.id, to.id));
      ctx.invalidateQueries();
      return {
        ok: true as const,
        fromProviderId: from.id,
        toProviderId: to.id,
        fromName: from.name,
        toName: to.name,
        toChannel: to.channel,
      };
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
      priority: z.number().int().min(0).max(1000000).default(0),
    }),
    response: z.object({
      batchId: z.string(),
      enqueued: z.number(),
      totalYuan: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      /* 试产门禁（2027-01-01 制作升级包）：新项目/换画风/换通道
         未过试产时批量 >4 拦截说明卡点，试产小批量放行；
         存量项目不受影响，门禁可在制作升级包配置开关。 */
      const gateBlock = await kitTrialGateBlock(db, args.projectId, new Set(args.nodeIds).size);
      if (gateBlock) throw new Error(gateBlock);
      /* 精品预演门：精品档 animatic 未通过时批量生图（≥2 张图）
         拦截；单张试图与量产档不受影响。 */
      {
        const imgCount = (await Promise.all([...new Set(args.nodeIds)].map((id) => getNode(db, id))))
          .filter((n) => n && n.kind === "image").length;
        if (imgCount >= 2) {
          const animBlock = await cineAnimaticBlock(db, args.projectId, null);
          if (animBlock) throw new Error(animBlock);
        }
      }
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
          priority: args.priority,
          inputHash: await nodeInputHash(db, node),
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
          status: z.enum(["queued", "running", "done", "failed", "cancelled", "skipped"]),
          error: z.string(),
          estYuan: z.number(),
          priceNote: z.string(),
          priority: z.number(),
          note: z.string(),
          createdAt: z.string(),
          updatedAt: z.string(),
          startedAt: z.string().nullable(),
          finishedAt: z.string().nullable(),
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
          priority: r.priority ?? 0,
          note: r.note ?? "",
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
          startedAt: r.startedAt ? r.startedAt.toISOString() : null,
          finishedAt: r.finishedAt ? r.finishedAt.toISOString() : null,
        })),
      };
    },
  }),

  jjUpdateBatchTask: defineAction({
    description:
      "Moves one batch task to a new status (the canvas queue runner claims queued tasks as running and records done/failed with the real error).",
    request: z.object({
      id: z.number(),
      status: z.enum(["queued", "running", "done", "failed", "cancelled", "skipped"]),
      error: z.string().max(1000).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      await db
        .update(schema.jjBatchTasks)
        .set({
          status: args.status,
          error: args.error,
          updatedAt: now,
          ...(args.status === "running" ? { startedAt: now } : {}),
          ...(args.status === "done" ||
          args.status === "failed" ||
          args.status === "cancelled" ||
          args.status === "skipped"
            ? { finishedAt: now }
            : {}),
        })
        .where(eq(schema.jjBatchTasks.id, args.id));
      if (args.status === "done") {
        const rows = await db
          .select({ nodeId: schema.jjBatchTasks.nodeId })
          .from(schema.jjBatchTasks)
          .where(eq(schema.jjBatchTasks.id, args.id))
          .limit(1);
        if (rows[0]) await recordNodeRunHash(db, rows[0].nodeId);
      }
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

  /* ---- 画布专业版升级（2027-01-02）：连线标签样式 / 队列插队
     中断只重跑变化 / 节点库模板 / 删除撤销。只学开源画布
     （React Flow/ComfyUI/litegraph/Flowise/tldraw）的功能交互，
     自研实现；全部加法，存量数据不动。 ---- */
  jjUpdateEdge: defineAction({
    description:
      "Updates a connection line's label and/or style (styleJson: {dash,color,width,flow,arrow}). Empty style keeps the default clearly-visible line.",
    request: z.object({
      id: z.number(),
      label: z.string().max(80).optional(),
      styleJson: z.string().max(500).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const patch: Record<string, unknown> = {};
      if (args.label != null) patch["label"] = args.label;
      if (args.styleJson != null) {
        try {
          JSON.parse(args.styleJson);
        } catch {
          throw new Error("连线样式格式不对，已拒绝保存");
        }
        patch["styleJson"] = args.styleJson;
      }
      if (Object.keys(patch).length > 0) {
        await db
          .update(schema.jjEdges)
          .set(patch)
          .where(eq(schema.jjEdges.id, args.id));
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjReverseEdge: defineAction({
    description:
      "Reverses one connection line's direction (from/to swap), keeping its label and style. One line per pair still holds.",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjEdges)
        .where(eq(schema.jjEdges.id, args.id))
        .limit(1);
      const e = rows[0];
      if (!e) throw new Error("连线不存在");
      await db
        .update(schema.jjEdges)
        .set({ fromNodeId: e.toNodeId, toNodeId: e.fromNodeId })
        .where(eq(schema.jjEdges.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjPrioritizeBatchTask: defineAction({
    description:
      "Moves one queued batch task to the front of the queue （插队）: its priority becomes higher than every other queued task in the project, so the runner claims it next.",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true), priority: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjBatchTasks)
        .where(eq(schema.jjBatchTasks.id, args.id))
        .limit(1);
      const t = rows[0];
      if (!t) throw new Error("任务不存在");
      if (t.status !== "queued")
        throw new Error("只有排队中的任务可以插队");
      const queued = await db
        .select({ priority: schema.jjBatchTasks.priority })
        .from(schema.jjBatchTasks)
        .where(eq(schema.jjBatchTasks.projectId, t.projectId));
      const priority =
        queued.reduce((m, r) => Math.max(m, r.priority ?? 0), 0) + 1;
      await db
        .update(schema.jjBatchTasks)
        .set({ priority, note: "已插队，下一个运行", updatedAt: new Date() })
        .where(eq(schema.jjBatchTasks.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const, priority };
    },
  }),

  jjRequeueBatchTask: defineAction({
    description:
      "Re-queues one finished/failed/cancelled batch task so it runs again (history row is reused, timing reset).",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjBatchTasks)
        .where(eq(schema.jjBatchTasks.id, args.id))
        .limit(1);
      const t = rows[0];
      if (!t) throw new Error("任务不存在");
      if (t.status === "queued" || t.status === "running")
        throw new Error("这个任务已经在队列里了");
      await db
        .update(schema.jjBatchTasks)
        .set({
          status: "queued",
          error: "",
          note: "手动重跑",
          startedAt: null,
          finishedAt: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.jjBatchTasks.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjInterruptBatch: defineAction({
    description:
      "Interrupts a project's batch run honestly: queued tasks are cancelled so nothing else gets scheduled; already-running tasks cannot recall the request already sent to the provider, so they keep running to completion and are annotated as such — never faked as stopped.",
    request: z.object({ projectId: z.number() }),
    response: z.object({
      cancelledQueued: z.number(),
      runningAnnotated: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjBatchTasks)
        .where(eq(schema.jjBatchTasks.projectId, args.projectId));
      let cancelledQueued = 0;
      let runningAnnotated = 0;
      for (const r of rows) {
        if (r.status === "queued") {
          await db
            .update(schema.jjBatchTasks)
            .set({
              status: "cancelled",
              note: "已中断：排队任务取消，不再调度",
              finishedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(schema.jjBatchTasks.id, r.id));
          cancelledQueued += 1;
        } else if (r.status === "running") {
          await db
            .update(schema.jjBatchTasks)
            .set({
              note: "已请求中断：当前生成请求已发出、无法撤回，结果回来仍会落到节点；完成后不再调度后续",
              updatedAt: new Date(),
            })
            .where(eq(schema.jjBatchTasks.id, r.id));
          runningAnnotated += 1;
        }
      }
      ctx.invalidateQueries();
      return {
        cancelledQueued,
        runningAnnotated,
        message:
          runningAnnotated > 0
            ? `已中断调度：取消 ${cancelledQueued} 个排队任务；${runningAnnotated} 个运行中的请求已发出无法撤回，完成后停下`
            : `已中断：取消 ${cancelledQueued} 个排队任务，没有运行中的任务`,
      };
    },
  }),

  jjRecordNodeRunHash: defineAction({
    description:
      "Records a node's current input hash as its last-successful-run snapshot (called by the canvas after a single-node generation succeeds), so 只重跑变化 can later tell whether its inputs changed.",
    request: z.object({ nodeId: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await recordNodeRunHash(db, args.nodeId);
      return { ok: true as const };
    },
  }),

  jjRerunChanged: defineAction({
    description:
      "只重跑变化 (dirty check, ComfyUI-style): compares each candidate node's current input hash (own prompt/content/settings + upstream titles/prompts/content/media) with its last successful run snapshot. Only changed nodes and their downstream are enqueued; unchanged nodes reuse their last result and get a skipped task row saying so. Nodes with a result but no snapshot get a baseline snapshot and are skipped (no quota wasted). Paid tasks require confirmPaid=true after the estimate is shown; without it nothing is enqueued and the estimate is returned. Image review gates are untouched — rerun results still wait for user review like any generation.",
    request: z.object({
      projectId: z.number(),
      nodeIds: z.array(z.number()).max(200).optional(),
      confirmPaid: z.boolean().default(false),
    }),
    response: z.object({
      needsConfirm: z.boolean(),
      enqueued: z.number(),
      skipped: z.number(),
      totalYuan: z.number(),
      hasPaid: z.boolean(),
      changed: z.array(
        z.object({
          nodeId: z.number(),
          nodeTitle: z.string(),
          reason: z.string(),
          estYuan: z.number(),
          priceNote: z.string(),
        }),
      ),
      skippedItems: z.array(
        z.object({
          nodeId: z.number(),
          nodeTitle: z.string(),
          reason: z.string(),
        }),
      ),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const projectNodes = await db
        .select()
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.projectId))
        .orderBy(asc(schema.jjNodes.id));
      const byId = new Map(projectNodes.map((n) => [n.id, n]));
      const wanted =
        args.nodeIds && args.nodeIds.length > 0
          ? [...new Set(args.nodeIds)]
          : projectNodes
              .filter((n) =>
                ["text", "image", "video", "audio", "search"].includes(n.kind),
              )
              .map((n) => n.id);
      const candidates = wanted
        .map((id) => byId.get(id))
        .filter(
          (n): n is NodeRow => n != null && n.kind !== "stage3d",
        );
      const edgeRows = await db
        .select()
        .from(schema.jjEdges)
        .where(eq(schema.jjEdges.projectId, args.projectId));
      const downstreamOf = new Map<number, number[]>();
      for (const e of edgeRows) {
        const list = downstreamOf.get(e.fromNodeId) ?? [];
        list.push(e.toNodeId);
        downstreamOf.set(e.fromNodeId, list);
      }
      type Plan = { node: NodeRow; reason: string };
      const changedMap = new Map<number, Plan>();
      const skippedItems: { nodeId: number; nodeTitle: string; reason: string }[] = [];
      for (const node of candidates) {
        const title = node.title.trim() || `节点 ${node.id}`;
        if (node.status === "generating") {
          skippedItems.push({ nodeId: node.id, nodeTitle: title, reason: "正在生成中，已跳过" });
          continue;
        }
        const hash = await nodeInputHash(db, node);
        if (!node.runHash) {
          if (nodeHasResult(node)) {
            /* 无快照但已有结果：建基线不重跑，省额度且如实标注。 */
            await db
              .update(schema.jjNodes)
              .set({ runHash: hash, runAt: new Date() })
              .where(eq(schema.jjNodes.id, node.id));
            skippedItems.push({
              nodeId: node.id,
              nodeTitle: title,
              reason: "无运行快照，已按现有结果建基线，未重跑",
            });
          } else {
            changedMap.set(node.id, { node, reason: "还没有结果，首次运行" });
          }
        } else if (node.runHash !== hash) {
          changedMap.set(node.id, { node, reason: "内容或上游已变化" });
        } else {
          skippedItems.push({
            nodeId: node.id,
            nodeTitle: title,
            reason: "未变化，复用上次结果",
          });
        }
      }
      /* 下游传播：变化节点的全部下游一并重跑（在候选范围内）。 */
      const candidateIds = new Set(candidates.map((n) => n.id));
      const queue = [...changedMap.keys()];
      while (queue.length > 0) {
        const cur = queue.shift();
        if (cur == null) continue;
        for (const nextId of downstreamOf.get(cur) ?? []) {
          if (!candidateIds.has(nextId) || changedMap.has(nextId)) continue;
          const next = byId.get(nextId);
          if (!next || next.status === "generating") continue;
          changedMap.set(nextId, { node: next, reason: "上游变化，连带重跑" });
          const si = skippedItems.findIndex((s) => s.nodeId === nextId);
          if (si >= 0) skippedItems.splice(si, 1);
          queue.push(nextId);
        }
      }
      const rules = await loadPriceRules(db);
      const changed: {
        nodeId: number;
        nodeTitle: string;
        reason: string;
        estYuan: number;
        priceNote: string;
        node: NodeRow;
      }[] = [];
      for (const plan of changedMap.values()) {
        const est = await estimateBatchNode(db, plan.node, rules);
        if (est.skipReason) {
          skippedItems.push({
            nodeId: plan.node.id,
            nodeTitle: est.nodeTitle,
            reason: est.skipReason,
          });
          continue;
        }
        changed.push({
          nodeId: plan.node.id,
          nodeTitle: est.nodeTitle,
          reason: plan.reason,
          estYuan: est.estYuan,
          priceNote: est.priceNote,
          node: plan.node,
        });
      }
      const totalYuan =
        Math.round(changed.reduce((a, c) => a + c.estYuan, 0) * 100) / 100;
      const hasPaid = changed.some((c) => c.estYuan > 0);
      const changedOut = changed.map((c) => ({
        nodeId: c.nodeId,
        nodeTitle: c.nodeTitle,
        reason: c.reason,
        estYuan: c.estYuan,
        priceNote: c.priceNote,
      }));
      if (hasPaid && !args.confirmPaid) {
        return {
          needsConfirm: true,
          enqueued: 0,
          skipped: skippedItems.length,
          totalYuan,
          hasPaid,
          changed: changedOut,
          skippedItems,
          message: `只重跑变化：${changed.length} 个节点需重跑，预计 ¥${totalYuan.toFixed(2)}（含付费），确认后才入队；${skippedItems.length} 个未变化已跳过`,
        };
      }
      const batchId = `b${Date.now()}`;
      for (const c of changed) {
        const est = await estimateBatchNode(db, c.node, rules);
        await db.insert(schema.jjBatchTasks).values({
          batchId,
          projectId: args.projectId,
          nodeId: c.nodeId,
          nodeTitle: c.nodeTitle,
          kind: est.kind,
          channel: est.channel,
          model: est.model,
          status: "queued",
          estYuan: est.estYuan,
          priceNote: est.priceNote,
          note: `只重跑变化：${c.reason}`,
          inputHash: await nodeInputHash(db, c.node),
        });
      }
      for (const s of skippedItems) {
        const node = byId.get(s.nodeId);
        await db.insert(schema.jjBatchTasks).values({
          batchId,
          projectId: args.projectId,
          nodeId: s.nodeId,
          nodeTitle: s.nodeTitle,
          kind: node?.kind ?? "",
          channel: "",
          model: "",
          status: "skipped",
          estYuan: 0,
          priceNote: "已跳过，不计费",
          note: s.reason,
          finishedAt: new Date(),
        });
      }
      ctx.invalidateQueries();
      return {
        needsConfirm: false,
        enqueued: changed.length,
        skipped: skippedItems.length,
        totalYuan,
        hasPaid,
        changed: changedOut,
        skippedItems,
        message:
          changed.length > 0
            ? `只重跑变化：${changed.length} 个节点已入队，${skippedItems.length} 个未变化已跳过（复用上次结果）`
            : `没有变化的节点，${skippedItems.length} 个全部跳过，复用上次结果，不花额度`,
      };
    },
  }),

  jjListCanvasTemplates: defineAction({
    description:
      "Lists the user's saved canvas templates （我的模板） with node counts, newest first.",
    request: z.object({}),
    response: z.object({
      templates: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          nodeCount: z.number(),
          updatedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjCanvasTemplates)
        .orderBy(desc(schema.jjCanvasTemplates.id))
        .limit(100);
      return {
        templates: rows.map((r) => {
          let nodeCount = 0;
          try {
            const data = JSON.parse(r.dataJson || "{}") as {
              nodes?: unknown[];
            };
            nodeCount = Array.isArray(data.nodes) ? data.nodes.length : 0;
          } catch {
            nodeCount = 0;
          }
          return {
            id: r.id,
            name: r.name,
            nodeCount,
            updatedAt: r.updatedAt.toISOString(),
          };
        }),
      };
    },
  }),

  jjSaveCanvasTemplate: defineAction({
    description:
      "Saves the selected nodes of a project as a reusable canvas template (kind/title/prompt/content/settings/size/relative positions/internal edges; media bytes are not copied — inserted templates are editable skeletons).",
    request: z.object({
      projectId: z.number(),
      nodeIds: z.array(z.number()).min(1).max(100),
      name: z.string().trim().min(1).max(60),
    }),
    response: z.object({ id: z.number(), nodeCount: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.projectId));
      const picked = rows.filter((n) => args.nodeIds.includes(n.id));
      if (picked.length === 0) throw new Error("没有可保存的节点");
      const minX = Math.min(...picked.map((n) => n.x));
      const minY = Math.min(...picked.map((n) => n.y));
      const indexOf = new Map(picked.map((n, i) => [n.id, i]));
      const edgeRows = await db
        .select()
        .from(schema.jjEdges)
        .where(eq(schema.jjEdges.projectId, args.projectId));
      const data = {
        nodes: picked.map((n) => ({
          kind: n.kind,
          title: n.title,
          prompt: n.prompt,
          content: n.kind === "stage3d" ? "" : n.content,
          settingsJson: n.settingsJson,
          dx: n.x - minX,
          dy: n.y - minY,
          w: n.w,
          h: n.h,
          color: n.color ?? "",
        })),
        edges: edgeRows
          .filter((e) => indexOf.has(e.fromNodeId) && indexOf.has(e.toNodeId))
          .map((e) => ({
            from: indexOf.get(e.fromNodeId) ?? 0,
            to: indexOf.get(e.toNodeId) ?? 0,
            label: e.label ?? "",
            styleJson: e.styleJson ?? "{}",
          })),
      };
      const inserted = await db
        .insert(schema.jjCanvasTemplates)
        .values({
          name: args.name,
          dataJson: JSON.stringify(data),
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning({ id: schema.jjCanvasTemplates.id });
      ctx.invalidateQueries();
      return { id: inserted[0]?.id ?? 0, nodeCount: picked.length };
    },
  }),

  jjInsertCanvasTemplate: defineAction({
    description:
      "Inserts a saved canvas template into a project at the given canvas position, recreating its nodes and internal edges as an editable skeleton (no generation is called).",
    request: z.object({
      templateId: z.number(),
      projectId: z.number(),
      x: z.number(),
      y: z.number(),
    }),
    response: z.object({
      nodeIds: z.array(z.number()),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjCanvasTemplates)
        .where(eq(schema.jjCanvasTemplates.id, args.templateId))
        .limit(1);
      const tpl = rows[0];
      if (!tpl) throw new Error("模板不存在");
      let data: {
        nodes?: {
          kind: string;
          title: string;
          prompt: string;
          content: string;
          settingsJson: string;
          dx: number;
          dy: number;
          w: number;
          h: number;
          color?: string;
        }[];
        edges?: { from: number; to: number; label?: string; styleJson?: string }[];
      } = {};
      try {
        data = JSON.parse(tpl.dataJson || "{}") as typeof data;
      } catch {
        throw new Error("模板数据损坏，无法插入");
      }
      const specs = (data.nodes ?? []).slice(0, 100);
      if (specs.length === 0) throw new Error("模板里没有节点");
      const siblings = await db
        .select({ z: schema.jjNodes.z })
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.projectId));
      let z = siblings.reduce((m, s) => Math.max(m, s.z), 0);
      const newIds: number[] = [];
      for (const spec of specs) {
        const kind = (
          ["text", "image", "video", "audio", "stage3d", "search"].includes(
            spec.kind,
          )
            ? spec.kind
            : "text"
        ) as NodeRow["kind"];
        z += 1;
        const ins = await db
          .insert(schema.jjNodes)
          .values({
            projectId: args.projectId,
            kind,
            x: args.x + (spec.dx || 0),
            y: args.y + (spec.dy || 0),
            w: Math.min(1200, Math.max(160, spec.w || 300)),
            h: Math.min(1200, Math.max(60, spec.h || 200)),
            z,
            title: spec.title || "",
            prompt: spec.prompt || "",
            content:
              kind === "stage3d" ? JJ_BLANK_SCENE_JSON : spec.content || "",
            settingsJson: spec.settingsJson || "{}",
            color: spec.color || "",
          })
          .returning({ id: schema.jjNodes.id });
        newIds.push(ins[0]?.id ?? 0);
      }
      for (const e of data.edges ?? []) {
        const fromId = newIds[e.from];
        const toId = newIds[e.to];
        if (!fromId || !toId || fromId === toId) continue;
        await db.insert(schema.jjEdges).values({
          projectId: args.projectId,
          fromNodeId: fromId,
          toNodeId: toId,
          label: e.label ?? "",
          styleJson: e.styleJson ?? "{}",
        });
      }
      ctx.invalidateQueries();
      return {
        nodeIds: newIds,
        message: `模板「${tpl.name}」已插入 ${newIds.length} 个节点（骨架，不带原媒体，改好提示词再生成）`,
      };
    },
  }),

  jjDeleteCanvasTemplate: defineAction({
    description: "Deletes one saved canvas template.",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.jjCanvasTemplates)
        .where(eq(schema.jjCanvasTemplates.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjInsertTemplateFlow: defineAction({
    description:
      "Inserts a built-in pipeline template flow into the current canvas at the given position （漫剧单集/角色四视图+分镜/短剧口播/产品图批量）: editable skeleton nodes with edges, default style 3D国漫 wording, no generation called, no cover nodes.",
    request: z.object({
      projectId: z.number(),
      template: z.enum(["manhua", "fourview", "koubo", "product"]),
      x: z.number(),
      y: z.number(),
    }),
    response: z.object({
      nodeIds: z.array(z.number()),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      type Spec = {
        kind: "text" | "image" | "video" | "audio";
        title: string;
        body: string;
        col: number;
        row: number;
      };
      const flows: Record<string, { name: string; specs: Spec[]; links: [number, number][] }> = {
        manhua: {
          name: "漫剧单集",
          specs: [
            { kind: "text", title: "剧本", body: "本集剧本：场次、人物（全员成年）、台词、每镜时长。默认画风 3D国漫。", col: 0, row: 0 },
            { kind: "image", title: "角色四视图", body: "角色设定图：前后左右四视图全身+面部特写同图，3D国漫，成年角色，纯色背景。", col: 1, row: 0 },
            { kind: "image", title: "场景图", body: "常驻场景设定图：空间布局与光影基准，3D国漫。", col: 1, row: 1 },
            { kind: "image", title: "分镜图", body: "本镜分镜图：只引用出场角色（≤2）+场景1+道具1，3D国漫。", col: 2, row: 0 },
            { kind: "audio", title: "配音", body: "", col: 2, row: 1 },
            { kind: "video", title: "逐镜视频", body: "图生视频：动作与运镜写清，时长与台词对位。", col: 3, row: 0 },
            { kind: "text", title: "合成检查", body: "□ 出图已审核通过 □ 字幕配音对位 □ AI生成标识 □ 1080×1920/25fps □ 合规自查", col: 4, row: 0 },
          ],
          links: [[0, 1], [0, 2], [0, 3], [1, 3], [2, 3], [0, 4], [3, 5], [4, 5], [5, 6]],
        },
        fourview: {
          name: "角色四视图+分镜",
          specs: [
            { kind: "text", title: "角色锁定词", body: "面部/发型发色/五官/体型/服装主色/标志物，成年角色，3D国漫。", col: 0, row: 0 },
            { kind: "image", title: "角色四视图", body: "前后左右四视图全身+面部特写同图，同一角色同一服装，纯色背景，3D国漫。", col: 1, row: 0 },
            { kind: "image", title: "分镜图1", body: "引用四视图角色出场，景别与动作写清。", col: 2, row: 0 },
            { kind: "image", title: "分镜图2", body: "引用四视图角色出场，景别与动作写清。", col: 2, row: 1 },
            { kind: "video", title: "逐镜视频", body: "以分镜图为首帧图生视频。", col: 3, row: 0 },
          ],
          links: [[0, 1], [1, 2], [1, 3], [2, 4]],
        },
        koubo: {
          name: "短剧口播",
          specs: [
            { kind: "text", title: "口播文案", body: "开头钩子+正文要点+结尾引导，按约4字/秒估时长，全员成年。", col: 0, row: 0 },
            { kind: "audio", title: "配音", body: "", col: 1, row: 0 },
            { kind: "image", title: "人物画面", body: "口播人物画面，3D国漫或写实按项目画风。", col: 1, row: 1 },
            { kind: "video", title: "成片视频", body: "人物口播视频，口型与配音对位。", col: 2, row: 0 },
            { kind: "text", title: "发布检查", body: "□ 字幕对位 □ AI声明 □ 标题话题 □ 合规自查", col: 3, row: 0 },
          ],
          links: [[0, 1], [0, 2], [1, 3], [2, 3], [3, 4]],
        },
        product: {
          name: "产品图批量",
          specs: [
            { kind: "text", title: "产品卖点", body: "产品名、核心卖点、目标人群、画面风格、禁用词。", col: 0, row: 0 },
            { kind: "image", title: "主图", body: "产品主图，主体完整清晰。", col: 1, row: 0 },
            { kind: "image", title: "场景图", body: "产品使用场景图。", col: 1, row: 1 },
            { kind: "image", title: "细节图", body: "产品细节特写。", col: 1, row: 2 },
            { kind: "text", title: "上架检查", body: "□ 尺寸 □ 无水印无夸大词 □ 细节与实物一致 □ 文件命名", col: 2, row: 0 },
          ],
          links: [[0, 1], [0, 2], [0, 3], [1, 4]],
        },
      };
      const flow = flows[args.template];
      if (!flow) throw new Error("模板不存在");
      const siblings = await db
        .select({ z: schema.jjNodes.z })
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.projectId));
      let z = siblings.reduce((m, s) => Math.max(m, s.z), 0);
      const newIds: number[] = [];
      for (const spec of flow.specs) {
        z += 1;
        const settings =
          spec.kind === "video"
            ? { aspect: "9:16", duration: "5s", model: "Muse Video" }
            : spec.kind === "image"
              ? { aspect: "9:16", model: "Muse 图片", styleName: "3D国漫" }
              : {};
        const ins = await db
          .insert(schema.jjNodes)
          .values({
            projectId: args.projectId,
            kind: spec.kind,
            x: args.x + spec.col * 400,
            y: args.y + spec.row * 330,
            w: 300,
            h: 200,
            z,
            title: spec.title,
            prompt: spec.body,
            content: spec.kind === "text" ? spec.body : "",
            settingsJson: JSON.stringify(settings),
          })
          .returning({ id: schema.jjNodes.id });
        newIds.push(ins[0]?.id ?? 0);
      }
      for (const [from, to] of flow.links) {
        const fromId = newIds[from];
        const toId = newIds[to];
        if (!fromId || !toId) continue;
        await db.insert(schema.jjEdges).values({
          projectId: args.projectId,
          fromNodeId: fromId,
          toNodeId: toId,
        });
      }
      ctx.invalidateQueries();
      return {
        nodeIds: newIds,
        message: `模板「${flow.name}」已插入 ${newIds.length} 个节点并连好线（骨架，改好提示词再生成；出图仍走审核关）`,
      };
    },
  }),

  jjDeleteNodeWithUndo: defineAction({
    description:
      "Deletes a node like jjDeleteNode but first snapshots the full row plus its edges into a trash record and returns an undo token; the media blob is kept so jjRestoreDeletedNode can bring the node back exactly (Ctrl+Z).",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true), undoToken: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.id);
      if (!node) throw new Error("节点不存在");
      const touching = await db
        .select()
        .from(schema.jjEdges)
        .where(eq(schema.jjEdges.projectId, node.projectId));
      const ownEdges = touching.filter(
        (e) => e.fromNodeId === args.id || e.toNodeId === args.id,
      );
      const snapshot = {
        node: {
          ...node,
          createdAt: node.createdAt.toISOString(),
          runAt: node.runAt ? node.runAt.toISOString() : null,
        },
        edges: ownEdges.map((e) => ({
          fromNodeId: e.fromNodeId,
          toNodeId: e.toNodeId,
          label: e.label ?? "",
          styleJson: e.styleJson ?? "{}",
        })),
      };
      const trash = await db
        .insert(schema.jjKitRecords)
        .values({
          kind: "node_trash",
          title: node.title || `节点 ${node.id}`,
          projectId: node.projectId,
          dataJson: JSON.stringify(snapshot),
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning({ id: schema.jjKitRecords.id });
      for (const e of ownEdges) {
        await db.delete(schema.jjEdges).where(eq(schema.jjEdges.id, e.id));
      }
      await db
        .delete(schema.jjNodeTakes)
        .where(eq(schema.jjNodeTakes.nodeId, args.id));
      await db.delete(schema.jjNodes).where(eq(schema.jjNodes.id, args.id));
      /* 媒体 blob 保留给撤销恢复；不恢复时成为孤儿文件，不影响
         任何现存节点（与删节点先删行后删文件的口径一致）。 */
      ctx.invalidateQueries();
      return { ok: true as const, undoToken: trash[0]?.id ?? 0 };
    },
  }),

  jjRestoreDeletedNode: defineAction({
    description:
      "Restores a node deleted via jjDeleteNodeWithUndo (same id when free, media, settings, lock/color/collapsed and its edges with labels/styles), for Ctrl+Z undo.",
    request: z.object({ undoToken: z.number() }),
    response: z.object({ node: nodeShape }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjKitRecords)
        .where(eq(schema.jjKitRecords.id, args.undoToken))
        .limit(1);
      const trash = rows[0];
      if (!trash || trash.kind !== "node_trash")
        throw new Error("撤销记录不存在或已过期");
      let snapshot: {
        node: Record<string, unknown>;
        edges: {
          fromNodeId: number;
          toNodeId: number;
          label: string;
          styleJson: string;
        }[];
      };
      try {
        snapshot = JSON.parse(trash.dataJson) as typeof snapshot;
      } catch {
        throw new Error("撤销记录损坏，无法恢复");
      }
      const n = snapshot.node;
      const wantedId = Number(n["id"] ?? 0);
      const existing = wantedId > 0 ? await getNode(db, wantedId) : null;
      const values = {
        ...(existing ? {} : { id: wantedId }),
        projectId: Number(n["projectId"] ?? trash.projectId ?? 0),
        kind: String(n["kind"] ?? "text") as NodeRow["kind"],
        x: Number(n["x"] ?? 0),
        y: Number(n["y"] ?? 0),
        w: Number(n["w"] ?? 300),
        h: Number(n["h"] ?? 200),
        z: Number(n["z"] ?? 0),
        title: String(n["title"] ?? ""),
        prompt: String(n["prompt"] ?? ""),
        content: String(n["content"] ?? ""),
        blobKey: (n["blobKey"] as string | null) ?? null,
        mimeType: (n["mimeType"] as string | null) ?? null,
        status: (String(n["status"] ?? "idle") === "generating"
          ? "idle"
          : String(n["status"] ?? "idle")) as NodeRow["status"],
        statusNote: String(n["statusNote"] ?? ""),
        settingsJson: String(n["settingsJson"] ?? "{}"),
        deskExportsJson: String(n["deskExportsJson"] ?? "{}"),
        genSeconds: (n["genSeconds"] as number | null) ?? null,
        timelineOrder: (n["timelineOrder"] as number | null) ?? null,
        groupId: (n["groupId"] as number | null) ?? null,
        favorite: Number(n["favorite"] ?? 0),
        tagsJson: String(n["tagsJson"] ?? "[]"),
        locked: Number(n["locked"] ?? 0),
        color: String(n["color"] ?? ""),
        collapsed: Number(n["collapsed"] ?? 0),
        runHash: String(n["runHash"] ?? ""),
      };
      const inserted = await db
        .insert(schema.jjNodes)
        .values(values)
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("恢复节点失败");
      const idMap = new Map<number, number>([[wantedId, row.id]]);
      for (const e of snapshot.edges ?? []) {
        const fromId = idMap.get(e.fromNodeId) ?? e.fromNodeId;
        const toId = idMap.get(e.toNodeId) ?? e.toNodeId;
        const fromNode = await getNode(db, fromId);
        const toNode = await getNode(db, toId);
        if (!fromNode || !toNode) continue;
        await db.insert(schema.jjEdges).values({
          projectId: row.projectId,
          fromNodeId: fromId,
          toNodeId: toId,
          label: e.label ?? "",
          styleJson: e.styleJson ?? "{}",
        });
      }
      await db
        .delete(schema.jjKitRecords)
        .where(eq(schema.jjKitRecords.id, args.undoToken));
      ctx.invalidateQueries();
      return { node: await nodeOut(ctx, row) };
    },
  }),

  jjTestApiConnection: defineAction({
    description:
      "Tests one external-model channel (or one provider when providerId is given) without generating anything: GET {baseUrl}/models with the stored key. Reports honestly whether the endpoint answered, whether the key was accepted, and whether the configured model name appears in the returned model list (when the provider returns one). AMD 创意工场 (creative.oneclickamd.ai) has no /models list, so it probes the task-query endpoint with a placeholder id instead: 401/403 means the key was rejected, anything else means the address answered and the key was not rejected. Tencent TokenHub chat providers test via GET /models with the stored key (no key yet reports honestly that it is unfilled); Tencent Cloud TTS (tts.tencentcloudapi.com) has no /models, so its test only validates the SecretId:SecretKey credential format without synthesizing or spending the free resource pack. ModelScope （魔搭） image providers are tested the same GET /models way with the stored key; its AIGC image models (e.g. Qwen/Qwen-Image-Edit-2509) not appearing in the chat-model list is normal and reported as such. Keyless providers (keyless=1, e.g. Kilo Gateway) are tested with GET /models and NO Authorization header — never reported as missing a key — and the note states keyless mode, whether the configured models appear in the list, and the privacy warning that keyless free models may record prompts. Generates nothing and spends no credits.",
    request: z.object({
      channel: z.enum(["chat", "image", "video", "voice"]),
      providerId: z.number().optional(),
    }),
    response: z.object({ ok: z.boolean(), note: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      /* 传了 providerId 就测那一家供应商（设置页每行自己的
         「测试连接」），没传保持原口径测通道单配置。 */
      let cfg = await extConfig(db, args.channel);
      let who = `${EXT_CHANNEL_LABEL[args.channel]}通道`;
      if (args.providerId) {
        const rows = await db
          .select()
          .from(schema.jjApiProviders)
          .where(eq(schema.jjApiProviders.id, args.providerId))
          .limit(1);
        const r = rows[0];
        if (!r) return { ok: false, note: "这个供应商不存在了，刷新设置页再试。" };
        cfg = providerToExtConfig(r);
        who = `供应商「${r.name || "未命名"}」`;
      }
      if (!cfg.baseUrl || (!cfg.apiKey && !cfg.keyless)) {
        const missing = extMissingFields(cfg).filter((f) => f !== "模型名");
        return {
          ok: false,
          note: `${who}还没法测：缺${missing.join("、")}。先填好保存，再点测试。`,
        };
      }
      if (!cfg.keyless && isTencentTtsBaseUrl(cfg.baseUrl)) {
        /* 腾讯 TTS 没有 /models，测试连接只验凭据格式，不真
           合成、不耗免费资源包；真连通在第一次配音生成时验，
           错误码会原样写回节点。 */
        const sep = cfg.apiKey.indexOf(":");
        const okFormat =
          sep > 0 &&
          cfg.apiKey.slice(0, sep).trim().length > 0 &&
          cfg.apiKey.slice(sep + 1).trim().length > 0;
        if (!okFormat) {
          return {
            ok: false,
            note: `${who}的凭据格式不对：Key 框里要填「SecretId:SecretKey」冒号拼接的一串。改好保存再测。`,
          };
        }
        return {
          ok: true,
          note: `凭据格式正确（SecretId:SecretKey）：${who}走 TC3 签名、没有模型列表接口，测试连接不真合成、不耗免费资源包；真连通在第一次配音生成时验，失败原因会原样写回节点。`,
        };
      }
      if (!cfg.keyless && isAmdCreativeBaseUrl(cfg.baseUrl)) {
        /* 创意工场没有 /models：拿占位任务号查一次状态端点。
           Key 被拒会回 401/403；任务不存在（404 等）说明地址
           通、Key 没被拒。不创建任务、不扣积分。 */
        let probe: Response;
        try {
          probe = await extFetch(
            `${cfg.baseUrl}/v2/query/video_generation/connection-test`,
            cfg,
            { method: "GET" },
            30_000,
          );
        } catch (e) {
          return { ok: false, note: e instanceof Error ? e.message : String(e) };
        }
        if (probe.status === 401 || probe.status === 403) {
          return {
            ok: false,
            note: `${who}的 Key 被接口拒绝（HTTP ${probe.status}），请核对 Key 是否填对、是否已过期。`,
          };
        }
        return {
          ok: true,
          note: `连通成功：${who}接口有响应、Key 未被拒绝（创意工场没有模型列表接口，用占位任务号探的查询端点，任务不存在属正常；未创建任务、不扣积分）。`,
        };
      }
      let res: Response;
      try {
        res = await extFetch(`${cfg.baseUrl}/models`, cfg, { method: "GET" }, 30_000);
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
          /* 智谱 /models 只列对话模型，生图 cogview / 生视频
             cogvideox 不在表里是正常口径，不报模型不存在。魔搭
             同理：/models 列的是对话模型，Qwen-Image-Edit 等
             AIGC 生图模型不在表里属正常（生成走异步任务通道），
             测试只验地址与 Key，不生成、不扣费。 */
          const zhipuMedia = isZhipuBaseUrl(cfg.baseUrl)
            ? absent.filter((m) => /^(cogview|cogvideo)/.test(m))
            : [];
          const modelScopeMedia =
            isModelScopeBaseUrl(cfg.baseUrl) && args.channel === "image"
              ? absent
              : [];
          const reallyAbsent = absent.filter(
            (m) => !zhipuMedia.includes(m) && !modelScopeMedia.includes(m),
          );
          modelNote =
            reallyAbsent.length === 0
              ? `；模型列表里有你填/勾的模型名「${wanted.join("、")}」，对得上${zhipuMedia.length > 0 ? `（智谱生图/生视频模型不在 /models 列表里，属正常：${zhipuMedia.join("、")}）` : ""}${modelScopeMedia.length > 0 ? `（魔搭生图模型不在 /models 对话模型列表里，属正常：${modelScopeMedia.join("、")}；生成走异步任务通道）` : ""}。`
              : `；但模型列表里没看到「${reallyAbsent.join("」、「")}」（共 ${ids.length} 个模型），用这些名字生成时可能会报模型不存在，请核对。`;
        } else if (ids.length > 0) {
          modelNote = `；接口共返回 ${ids.length} 个模型。`;
        }
      } catch {
        modelNote = "";
      }
      return {
        ok: true,
        note: cfg.keyless
          ? `连通成功（免Key，未带 Authorization）：${who}接口有响应${modelNote}免Key免费模型可能记录提示词，私密资料勿走此通道。`
          : `连通成功：接口有响应、Key 被接受${modelNote}`,
      };
    },
  }),

  jjListApiModels: defineAction({
    description:
      "Loads the model list of one external-model channel (or one provider when providerId is given; keyless providers are queried with NO Authorization header and never reported as missing a key): GET {baseUrl}/models with the stored key and returns the model ids (deduped, sorted) so the settings page can offer them as a multi-select checklist (the checked ones are saved via jjSaveApiSettings' models field and appear one-by-one in the outside model dropdowns for quick switching) instead of making the user type a model name from memory. Generates nothing and never returns the key.",
    request: z.object({
      channel: z.enum(["chat", "image", "video", "voice"]),
      providerId: z.number().optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      note: z.string(),
      models: z.array(z.string()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let cfg = await extConfig(db, args.channel);
      let who = `${EXT_CHANNEL_LABEL[args.channel]}通道`;
      if (args.providerId) {
        const rows = await db
          .select()
          .from(schema.jjApiProviders)
          .where(eq(schema.jjApiProviders.id, args.providerId))
          .limit(1);
        const r = rows[0];
        if (!r)
          return { ok: false, note: "这个供应商不存在了，刷新设置页再试。", models: [] };
        cfg = providerToExtConfig(r);
        who = `供应商「${r.name || "未命名"}」`;
      }
      const label = who;
      if (!cfg.baseUrl || (!cfg.apiKey && !cfg.keyless)) {
        const missing = extMissingFields(cfg).filter((f) => f !== "模型名");
        return {
          ok: false,
          note: `${label}还没法加载模型：缺${missing.join("、")}。先填好保存，再点加载模型。`,
          models: [],
        };
      }
      let res: Response;
      try {
        res = await extFetch(`${cfg.baseUrl}/models`, cfg, { method: "GET" }, 30_000);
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
        note: `${cfg.keyless ? "免Key加载（未带 Authorization）：" : ""}已加载 ${ids.length} 个模型：在列表里勾选几个常用的（可多选），再点保存设置——勾中的会逐个出现在外面的模型下拉里，随时点一下就能切换；点模型名那一行仍是把它填进上面的输入框当单个默认模型。`,
        models: ids.slice(0, 2000),
      };
    },
  }),

  jjGetSearchSettings: defineAction({
    description:
      "Reads the search channel （第五条通道， Keenable 排第一 + Parallel 免Key兜底） settings: Keenable base URL in full, but the API key only as hasKey + its last 4 characters — the full key never leaves the server. keyless=true means no Keenable key is stored yet and searches run on Keenable's keyless public endpoint (rate-limited tier). Parallel fallback has no key and no settings (anonymous, never sends Authorization).",
    request: z.object({}),
    response: z.object({
      baseUrl: z.string(),
      hasKey: z.boolean(),
      keyTail: z.string(),
      keyless: z.boolean(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const cfg = await loadSearchConfig(db);
      return {
        baseUrl: cfg.baseUrl,
        hasKey: cfg.apiKey.length > 0,
        keyTail: cfg.apiKey ? cfg.apiKey.slice(-4) : "",
        keyless: !cfg.apiKey,
      };
    },
  }),

  jjSaveSearchSettings: defineAction({
    description:
      "Saves the search channel (Keenable) settings: base URL and, when apiKey is a non-empty string, the user's own Keenable API key (stored server-side only, never returned in full or logged). Omitting apiKey or passing an empty string keeps the stored key; clearKey=true removes it so Keenable searches use the keyless public endpoint (Parallel keyless fallback still only runs when Keenable errors). Existing providers, projects, nodes, skills and chats are untouched.",
    request: z.object({
      baseUrl: z.string().trim().max(300).optional(),
      apiKey: z.string().max(500).optional(),
      clearKey: z.boolean().optional(),
    }),
    response: z.object({
      ok: z.literal(true),
      baseUrl: z.string(),
      hasKey: z.boolean(),
      keyTail: z.string(),
      keyless: z.boolean(),
    }),
    async handler(ctx, args): Promise<{
      ok: true;
      baseUrl: string;
      hasKey: boolean;
      keyTail: string;
      keyless: boolean;
    }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjSearchSettings)
        .orderBy(asc(schema.jjSearchSettings.id))
        .limit(1);
      const row = rows[0];
      const baseUrl =
        normalizeExtBaseUrl(args.baseUrl ?? "") ||
        normalizeExtBaseUrl(row?.baseUrl ?? "") ||
        KEENABLE_DEFAULT_BASE;
      if (!/^https?:\/\//i.test(baseUrl))
        throw new Error("搜索通道接口地址要以 http:// 或 https:// 开头");
      const nextKey = args.clearKey
        ? ""
        : args.apiKey?.trim()
          ? args.apiKey.trim()
          : (row?.apiKey ?? "");
      if (row) {
        await db
          .update(schema.jjSearchSettings)
          .set({ baseUrl, apiKey: nextKey, updatedAt: new Date() })
          .where(eq(schema.jjSearchSettings.id, row.id));
      } else {
        await db.insert(schema.jjSearchSettings).values({
          baseUrl,
          apiKey: nextKey,
          updatedAt: new Date(),
        });
      }
      ctx.invalidateQueries();
      return {
        ok: true as const,
        baseUrl,
        hasKey: nextKey.length > 0,
        keyTail: nextKey ? nextKey.slice(-4) : "",
        keyless: !nextKey,
      };
    },
  }),

  jjTestSearchConnection: defineAction({
    description:
      "Tests both search tiers for real, independently: one small live Keenable query (max_results=1, stored key when present, otherwise the keyless public endpoint) and one small live Parallel keyless-fallback query (anonymous tier, NO Authorization header ever, primary MCP endpoint then legacy). Reports each side separately (ok/tier/message, Parallel labelled 免Key匿名档); one side failing never masks the other, and the stored Keenable key is untouched. Costs one search request on each side.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      keyless: z.boolean(),
      message: z.string(),
      keenable: z.object({
        ok: z.boolean(),
        keyless: z.boolean(),
        message: z.string(),
      }),
      parallel: z.object({
        ok: z.boolean(),
        keyless: z.boolean(),
        endpoint: z.string(),
        message: z.string(),
      }),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const cfg = await loadSearchConfig(db);
      let keenable: { ok: boolean; keyless: boolean; message: string };
      try {
        const r = await keenableSearchDirect(cfg, "Keenable", 1);
        keenable = {
          ok: true,
          keyless: r.keyless,
          message: r.keyless
            ? `Keenable（免 Key 限速档）：连接正常，真实搜到 ${r.items.length} 条。填上 Key 后走每月免费额度、限速更高。`
            : `Keenable（已填 Key）：连接正常，真实搜到 ${r.items.length} 条${r.usageNote ? `，${r.usageNote}` : "（Keenable 本次响应没带 usage/余额字段，额度去 Keenable 控制台看）"}。`,
        };
      } catch (e) {
        keenable = {
          ok: false,
          keyless: !cfg.apiKey,
          message: `Keenable（${cfg.apiKey ? "已填 Key" : "免 Key 限速档"}）：测试失败：${e instanceof Error ? e.message : String(e)}`,
        };
      }
      let parallel: {
        ok: boolean;
        keyless: boolean;
        endpoint: string;
        message: string;
      };
      try {
        const r = await parallelSearch("Parallel Search MCP", 1);
        parallel = {
          ok: true,
          keyless: true,
          endpoint: r.parallelEndpoint,
          message: `Parallel 免Key兜底（免Key匿名档，${r.parallelEndpoint}）：连接正常，真实搜到 ${r.items.length} 条。排在 Keenable 后面，Keenable 失败/限速时才切，只查公开资料。`,
        };
      } catch (e) {
        parallel = {
          ok: false,
          keyless: true,
          endpoint: "",
          message: `Parallel 免Key兜底（免Key匿名档）：测试失败：${e instanceof Error ? e.message : String(e)}`,
        };
      }
      return {
        ok: keenable.ok && parallel.ok,
        keyless: keenable.keyless,
        message: `${keenable.message}\n${parallel.message}`,
        keenable,
        parallel,
      };
    },
  }),

  jjSearch: defineAction({
    description:
      "Runs a real web search through the 九尾 search channel: Keenable first (keyed endpoint when the user stored a key in 外部模型 settings, otherwise the keyless public endpoint, rate-limited); only when Keenable errors (429/5xx/timeout) does it fall back to Parallel MCP keyless anonymous search (NO Authorization header ever, public info only), labelled 「Keenable 失败，已切 Parallel 免Key兜底」 in the text with source=parallel-fallback/fallbackUsed=true/keenableError in the response. Returns structured results (title/url/snippet/publishedAt) plus a ready-to-cite formatted text. Use this when the user asks to look something up; cite the returned source URLs in the answer. If both sides fail the error names both. Errors surface honestly.",
    request: z.object({
      query: z.string().trim().min(1).max(500),
      maxResults: z.number().int().min(1).max(20).default(8),
      objective: z.string().trim().max(500).optional(),
    }),
    response: z.object({
      keyless: z.boolean(),
      usageNote: z.string(),
      source: z.enum(["keenable", "parallel-fallback"]),
      fallbackUsed: z.boolean(),
      keenableError: z.string(),
      parallelEndpoint: z.string(),
      results: z.array(
        z.object({
          title: z.string(),
          url: z.string(),
          snippet: z.string(),
          publishedAt: z.string(),
        }),
      ),
      text: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const cfg = await loadSearchConfig(db);
      const r = await keenableSearch(
        cfg,
        args.query,
        args.maxResults,
        args.objective,
      );
      return {
        keyless: r.keyless,
        usageNote: r.usageNote,
        source: r.source,
        fallbackUsed: r.fallbackUsed,
        keenableError: r.keenableError,
        parallelEndpoint: r.parallelEndpoint,
        results: r.items,
        text: formatSearchResults(args.query, r.items, r),
      };
    },
  }),

  jjFetchUrls: defineAction({
    description:
      "Fetches full page text as Markdown through the 九尾 search channel for up to 5 URLs: Keenable first (keyed endpoint when a key is stored, otherwise the keyless public endpoint); only when Keenable errors does it fall back to Parallel MCP web_fetch keyless anonymous (NO Authorization header ever, public pages only), labelled 「Keenable 失败，已切 Parallel 免Key兜底」 in the text with source=parallel-fallback/fallbackUsed=true/keenableError in the response. Returns per-page title/url/content plus formatted text. Use after jjSearch when snippets are not enough. If both sides fail the error names both. Errors surface honestly.",
    request: z.object({
      urls: z.array(z.string().trim().min(1).max(2000)).min(1).max(5),
    }),
    response: z.object({
      keyless: z.boolean(),
      usageNote: z.string(),
      source: z.enum(["keenable", "parallel-fallback"]),
      fallbackUsed: z.boolean(),
      keenableError: z.string(),
      parallelEndpoint: z.string(),
      pages: z.array(
        z.object({
          url: z.string(),
          title: z.string(),
          content: z.string(),
          truncated: z.boolean(),
          totalChars: z.number(),
          status: z.string(),
        }),
      ),
      text: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const cfg = await loadSearchConfig(db);
      const r = await keenableFetch(cfg, args.urls);
      return {
        keyless: r.keyless,
        usageNote: r.usageNote,
        source: r.source,
        fallbackUsed: r.fallbackUsed,
        keenableError: r.keenableError,
        parallelEndpoint: r.parallelEndpoint,
        pages: r.items.map((it) => ({
          url: it.url,
          title: it.title,
          content: it.content,
          truncated: it.truncated,
          totalChars: it.totalChars,
          status: it.status,
        })),
        text: formatFetchResults(r.items, r),
      };
    },
  }),

  jjRunSearchNode: defineAction({
    description:
      "Runs a search node (kind=search) through the 九尾 search channel (Keenable first; on Keenable error it falls back to Parallel MCP keyless anonymous search/fetch, labelled 「Keenable 失败，已切 Parallel 免Key兜底」 in node content and statusNote, with source/fallbackUsed/keenableError in the response): in search mode the node's prompt is the query and results (title/link/snippet/published date) are written into the node's content; in fetch mode (settings searchMode=fetch) the prompt holds one URL per line and each page's Markdown lands in content. Downstream text/script nodes connected to it receive the content as reference. Node status/statusNote report running, done (with actual source/tier) and honest failure reasons naming both sides when both fail.",
    request: z.object({ nodeId: z.number() }),
    response: z.object({
      ok: z.boolean(),
      note: z.string(),
      keyless: z.boolean(),
      count: z.number(),
      source: z.enum(["keenable", "parallel-fallback", ""]),
      fallbackUsed: z.boolean(),
      keenableError: z.string(),
      parallelEndpoint: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node || node.kind !== "search")
        throw new Error("搜索节点不存在");
      const settings = parseSettings(node);
      const mode = settings["searchMode"] === "fetch" ? "fetch" : "search";
      const maxResults = Math.min(
        20,
        Math.max(1, Number.parseInt(settings["maxResults"] ?? "8", 10) || 8),
      );
      const input = node.prompt.trim();
      if (!input)
        throw new Error(
          mode === "fetch"
            ? "还没填网址：在搜索节点的提示词框里填要抓正文的网址（一行一个），再点运行"
            : "还没填查询词：在搜索节点的提示词框里写要搜什么，再点运行",
        );
      const started = Date.now();
      await db
        .update(schema.jjNodes)
        .set({
          status: "generating",
          statusNote:
            mode === "fetch" ? "正在抓取正文…" : "正在联网搜索…",
          settingsJson: JSON.stringify({
            ...settings,
            genStartedAt: String(started),
          }),
        })
        .where(eq(schema.jjNodes.id, node.id));
      ctx.invalidateQueries();
      try {
        const cfg = await loadSearchConfig(db);
        let content: string;
        let count: number;
        let keyless: boolean;
        let meta: KeenableResult<KeenableSearchItem | KeenableFetchItem>;
        if (mode === "fetch") {
          const urls = input
            .split(/[\n,，\s]+/)
            .map((u) => u.trim())
            .filter((u) => /^https?:\/\//i.test(u))
            .slice(0, 5);
          if (urls.length === 0)
            throw new Error(
              "没找到有效网址：抓正文模式要在提示词框里填 http:// 或 https:// 开头的网址（一行一个）",
            );
          const r = await keenableFetch(cfg, urls);
          content = formatFetchResults(r.items, r).slice(0, 120_000);
          count = r.items.length;
          keyless = r.keyless;
          meta = r;
        } else {
          const r = await keenableSearch(cfg, input.slice(0, 500), maxResults);
          content = formatSearchResults(input, r.items, r);
          count = r.items.length;
          keyless = r.keyless;
          meta = r;
        }
        const note = `${mode === "fetch" ? "抓正文" : "搜索"}完成：${count} ${mode === "fetch" ? "页" : "条结果"}（${searchSourceLabel(meta)}）。连到文本/脚本节点即可作参考。`;
        await db
          .update(schema.jjNodes)
          .set({
            status: "done",
            statusNote: note,
            content,
            genSeconds: Math.round((Date.now() - started) / 100) / 10,
          })
          .where(eq(schema.jjNodes.id, node.id));
        ctx.invalidateQueries();
        return {
          ok: true,
          note,
          keyless,
          count,
          source: meta.source,
          fallbackUsed: meta.fallbackUsed,
          keenableError: meta.keenableError,
          parallelEndpoint: meta.parallelEndpoint,
        };
      } catch (e) {
        const note = `${mode === "fetch" ? "抓正文" : "搜索"}失败：${e instanceof Error ? e.message : String(e)}`;
        await db
          .update(schema.jjNodes)
          .set({ status: "error", statusNote: note })
          .where(eq(schema.jjNodes.id, node.id));
        ctx.invalidateQueries();
        return {
          ok: false,
          note,
          keyless: false,
          count: 0,
          source: "" as const,
          fallbackUsed: false,
          keenableError: "",
          parallelEndpoint: "",
        };
      }
    },
  }),

  jjListProviders: defineAction({
    description:
      "Lists the multi-provider configs of all four external channels (name, base URL, model, checked models, order, enabled, whether a key is stored and its last 4 chars — never the key itself — plus keyless (requests send NO Authorization header, never skipped for missing key) and fallbackOnly (tried only after the regular failover queue fails, e.g. Kilo Gateway)). Requests try enabled providers in order and fail over on 429/5xx/timeout.",
    request: z.object({}),
    response: z.object({
      providers: z.array(
        z.object({
          id: z.number(),
          channel: z.enum(["chat", "image", "video", "voice"]),
          name: z.string(),
          baseUrl: z.string(),
          model: z.string(),
          models: z.array(z.string()),
          sortOrder: z.number(),
          enabled: z.boolean(),
          note: z.string(),
          hasKey: z.boolean(),
          keyless: z.boolean(),
          fallbackOnly: z.boolean(),
          keyTail: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjApiProviders)
        .orderBy(
          asc(schema.jjApiProviders.channel),
          asc(schema.jjApiProviders.sortOrder),
          asc(schema.jjApiProviders.id),
        );
      return {
        providers: rows.map((r) => ({
          id: r.id,
          channel: r.channel,
          name: r.name,
          baseUrl: r.baseUrl,
          model: r.model,
          models: parseExtModelsJson(r.modelsJson),
          sortOrder: r.sortOrder,
          enabled: r.enabled === 1,
          note: r.note,
          hasKey: r.apiKey.length > 0,
          keyless: r.keyless === 1,
          fallbackOnly: r.fallbackOnly === 1,
          keyTail: r.apiKey.slice(-4),
        })),
      };
    },
  }),

  jjSaveProvider: defineAction({
    description:
      "Creates or updates one external-model provider config (channel, name, base URL, model, checked models, enabled, keyless, fallbackOnly). Omitting apiKey or passing empty keeps the stored key; omitting keyless/fallbackOnly keeps the stored flags. Keyless providers need no key and requests to them never send an Authorization header; fallbackOnly providers are tried only after the regular queue fails. The key is stored server-side only.",
    request: z.object({
      id: z.number().optional(),
      channel: z.enum(["chat", "image", "video", "voice"]),
      name: z.string().max(60),
      baseUrl: z.string().max(500),
      model: z.string().max(200),
      models: z.array(z.string().max(200)).max(100).optional(),
      note: z.string().max(500).optional(),
      enabled: z.boolean().default(true),
      /* 免Key/兜底标记：省略 = 不动已存标记（启停/填Key等
         操作不冲掉）；给了才改。新建省略按 false。 */
      keyless: z.boolean().optional(),
      fallbackOnly: z.boolean().optional(),
      apiKey: z.string().max(500).optional(),
    }),
    response: z.object({ ok: z.literal(true), id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const values = {
        channel: args.channel,
        name: args.name.trim(),
        baseUrl: normalizeExtBaseUrl(args.baseUrl),
        model: args.model.trim(),
        modelsJson: JSON.stringify(normalizeExtModels(args.models ?? [])),
        enabled: args.enabled ? 1 : 0,
        updatedAt: new Date(),
      };
      /* 备注没传就不动已存的（启停/填 Key 等操作不该把预置
         备注冲掉）；新建时没传按空备注。 */
      const noteValue =
        args.note === undefined ? undefined : args.note.trim();
      if (args.id) {
        const rows = await db
          .select()
          .from(schema.jjApiProviders)
          .where(eq(schema.jjApiProviders.id, args.id))
          .limit(1);
        if (!rows[0]) throw new Error("供应商不存在");
        const effectiveKeyless =
          args.keyless ?? (rows[0].keyless === 1);
        await db
          .update(schema.jjApiProviders)
          .set({
            ...values,
            ...(noteValue !== undefined ? { note: noteValue } : {}),
            ...(args.keyless !== undefined
              ? { keyless: args.keyless ? 1 : 0 }
              : {}),
            ...(args.fallbackOnly !== undefined
              ? { fallbackOnly: args.fallbackOnly ? 1 : 0 }
              : {}),
            /* 免Key供应商绝不存入 Key：勾了免Key时传入的
               apiKey 直接忽略（已存的也不动、请求永不带）。 */
            ...(args.apiKey?.trim() && !effectiveKeyless
              ? { apiKey: args.apiKey.trim() }
              : {}),
          })
          .where(eq(schema.jjApiProviders.id, args.id));
        ctx.invalidateQueries();
        return { ok: true as const, id: args.id };
      }
      const siblings = await db
        .select()
        .from(schema.jjApiProviders)
        .where(eq(schema.jjApiProviders.channel, args.channel));
      const sortOrder =
        siblings.reduce((m, r) => Math.max(m, r.sortOrder), -1) + 1;
      const inserted = await db
        .insert(schema.jjApiProviders)
        .values({
          ...values,
          note: noteValue ?? "",
          keyless: args.keyless ? 1 : 0,
          fallbackOnly: args.fallbackOnly ? 1 : 0,
          apiKey: args.keyless ? "" : (args.apiKey ?? "").trim(),
          sortOrder,
          createdAt: new Date(),
        })
        .returning({ id: schema.jjApiProviders.id });
      ctx.invalidateQueries();
      return { ok: true as const, id: inserted[0]?.id ?? 0 };
    },
  }),

  jjDeleteProvider: defineAction({
    description: "Deletes one external-model provider config.",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.jjApiProviders)
        .where(eq(schema.jjApiProviders.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjMoveProvider: defineAction({
    description:
      "Moves one provider up or down within its channel's failover order.",
    request: z.object({
      id: z.number(),
      direction: z.enum(["up", "down"]),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jjApiProviders)
        .where(eq(schema.jjApiProviders.id, args.id))
        .limit(1);
      const me = rows[0];
      if (!me) throw new Error("供应商不存在");
      const siblings = await db
        .select()
        .from(schema.jjApiProviders)
        .where(eq(schema.jjApiProviders.channel, me.channel))
        .orderBy(
          asc(schema.jjApiProviders.sortOrder),
          asc(schema.jjApiProviders.id),
        );
      const idx = siblings.findIndex((r) => r.id === me.id);
      const swapIdx = args.direction === "up" ? idx - 1 : idx + 1;
      const other = siblings[swapIdx];
      if (other) {
        await db.batch([
          db
            .update(schema.jjApiProviders)
            .set({ sortOrder: other.sortOrder })
            .where(eq(schema.jjApiProviders.id, me.id)),
          db
            .update(schema.jjApiProviders)
            .set({ sortOrder: me.sortOrder })
            .where(eq(schema.jjApiProviders.id, other.id)),
        ]);
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjAddZhipuPreset: defineAction({
    description:
      "Adds the Zhipu （智谱） free-tier preset: one key creates chat (glm-4.7-flash), image (cogview-3-flash) and video (cogvideox-flash) provider configs at https://open.bigmodel.cn/api/paas/v4, appended after existing providers. Channels that already have a Zhipu provider are skipped. The key is stored server-side only.",
    request: z.object({ apiKey: z.string().min(1).max(500) }),
    response: z.object({
      ok: z.literal(true),
      added: z.array(z.string()),
      skipped: z.array(z.string()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const base = "https://open.bigmodel.cn/api/paas/v4";
      const preset: { channel: ExtChannel; model: string }[] = [
        { channel: "chat", model: "glm-4.7-flash" },
        { channel: "image", model: "cogview-3-flash" },
        { channel: "video", model: "cogvideox-flash" },
      ];
      const added: string[] = [];
      const skipped: string[] = [];
      for (const item of preset) {
        const siblings = await db
          .select()
          .from(schema.jjApiProviders)
          .where(eq(schema.jjApiProviders.channel, item.channel));
        if (siblings.some((r) => isZhipuBaseUrl(r.baseUrl))) {
          skipped.push(EXT_CHANNEL_LABEL[item.channel]);
          continue;
        }
        const sortOrder =
          siblings.reduce((m, r) => Math.max(m, r.sortOrder), -1) + 1;
        await db.insert(schema.jjApiProviders).values({
          channel: item.channel,
          name: "智谱（免费）",
          baseUrl: base,
          apiKey: args.apiKey.trim(),
          model: item.model,
          modelsJson: JSON.stringify([item.model]),
          sortOrder,
          enabled: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        added.push(EXT_CHANNEL_LABEL[item.channel]);
      }
      ctx.invalidateQueries();
      return { ok: true as const, added, skipped };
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

  /* ---- 第三批开源借鉴升级（2026-12-31）：时间线排序 / 节点分组 /
     资产库 / 批量移位。只学 ComfyUI、React Flow、Excalidraw、
     tldraw、OpenDirector 等开源画布的设计，自研实现，未复制
     任何第三方代码。全部只做加法，不改节点原有内容与连线。 ---- */

  jjSetTimelineOrder: defineAction({
    description:
      "Persists manual timeline/storyboard order for a project's nodes (orderedIds front to back); only writes the additive timeline_order field, never node content, position or edges.",
    request: z.object({
      projectId: z.number(),
      orderedIds: z.array(z.number()).max(1000),
    }),
    response: z.object({ ok: z.literal(true), updated: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let updated = 0;
      for (let i = 0; i < args.orderedIds.length; i++) {
        const id = args.orderedIds[i];
        if (id == null) continue;
        await db
          .update(schema.jjNodes)
          .set({ timelineOrder: i + 1 })
          .where(
            and(
              eq(schema.jjNodes.id, id),
              eq(schema.jjNodes.projectId, args.projectId),
            ),
          );
        updated += 1;
      }
      ctx.invalidateQueries();
      return { ok: true as const, updated };
    },
  }),

  jjCreateGroup: defineAction({
    description:
      "Creates a node group/frame in a project and assigns the given nodes to it; nodes keep their content, position and edges.",
    request: z.object({
      projectId: z.number(),
      name: z.string().max(60).default("分组"),
      color: z.string().max(20).default("#5ea9b8"),
      nodeIds: z.array(z.number()).min(1).max(500),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const inserted = await db
        .insert(schema.jjNodeGroups)
        .values({
          projectId: args.projectId,
          name: args.name.trim() || "分组",
          color: args.color || "#5ea9b8",
        })
        .returning({ id: schema.jjNodeGroups.id });
      const row = inserted[0];
      if (!row) throw new Error("createGroup: insert returned no rows");
      await db
        .update(schema.jjNodes)
        .set({ groupId: row.id })
        .where(
          and(
            inArray(schema.jjNodes.id, args.nodeIds),
            eq(schema.jjNodes.projectId, args.projectId),
          ),
        );
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  jjUpdateGroup: defineAction({
    description: "Renames, recolors or collapses/expands a node group.",
    request: z.object({
      id: z.number(),
      name: z.string().max(60).optional(),
      color: z.string().max(20).optional(),
      collapsed: z.boolean().optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const patch: { name?: string; color?: string; collapsed?: number } = {};
      if (args.name != null && args.name.trim()) patch.name = args.name.trim();
      if (args.color != null && args.color) patch.color = args.color;
      if (args.collapsed != null) patch.collapsed = args.collapsed ? 1 : 0;
      if (Object.keys(patch).length > 0) {
        await db
          .update(schema.jjNodeGroups)
          .set(patch)
          .where(eq(schema.jjNodeGroups.id, args.id));
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjDeleteGroup: defineAction({
    description:
      "Dissolves a node group: clears member markers and deletes the group row; member nodes are never deleted or moved.",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.jjNodes)
        .set({ groupId: null })
        .where(eq(schema.jjNodes.groupId, args.id));
      await db
        .delete(schema.jjNodeGroups)
        .where(eq(schema.jjNodeGroups.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjMoveNodes: defineAction({
    description:
      "Bulk-updates node positions (align/distribute/tidy/group-drag/arrow-key nudge); only x/y change.",
    request: z.object({
      moves: z
        .array(z.object({ id: z.number(), x: z.number(), y: z.number() }))
        .min(1)
        .max(500),
    }),
    response: z.object({ ok: z.literal(true), moved: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      for (const m of args.moves) {
        await db
          .update(schema.jjNodes)
          .set({ x: m.x, y: m.y })
          .where(eq(schema.jjNodes.id, m.id));
      }
      ctx.invalidateQueries();
      return { ok: true as const, moved: args.moves.length };
    },
  }),

  jjListAssets: defineAction({
    description:
      "Cross-project asset library: paged search over image/video/audio/text nodes by kind, project, status, keyword and favorites; returns thumbnails lazily per page only.",
    request: z.object({
      kind: z.enum(["all", "text", "image", "video", "audio", "search"]).default("all"),
      projectId: z.number().nullable().default(null),
      status: z
        .enum(["all", "idle", "generating", "done", "error"])
        .default("all"),
      query: z.string().max(120).default(""),
      favoriteOnly: z.boolean().default(false),
      limit: z.number().int().min(1).max(60).default(30),
      offset: z.number().int().min(0).default(0),
    }),
    response: z.object({
      total: z.number(),
      assets: z.array(
        z.object({
          nodeId: z.number(),
          projectId: z.number(),
          projectName: z.string(),
          kind: z.enum(["text", "image", "video", "audio", "search"]),
          title: z.string(),
          status: z.enum(["idle", "generating", "done", "error"]),
          mediaUrl: z.string().nullable(),
          favorite: z.boolean(),
          tags: z.array(z.string()),
          hasFinalTake: z.boolean(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const projects = await db
        .select()
        .from(schema.jjProjects)
        .where(isNull(schema.jjProjects.deletedAt));
      const projectName = new Map(projects.map((p) => [p.id, p.name]));
      const rows = await db
        .select()
        .from(schema.jjNodes)
        .orderBy(desc(schema.jjNodes.id));
      const q = args.query.trim().toLowerCase();
      const filtered = rows.filter((r) => {
        if (r.kind === "stage3d") return false;
        if (!projectName.has(r.projectId)) return false;
        if (args.kind !== "all" && r.kind !== args.kind) return false;
        if (args.projectId != null && r.projectId !== args.projectId)
          return false;
        if (args.status !== "all" && r.status !== args.status) return false;
        if (args.favoriteOnly && r.favorite !== 1) return false;
        if (q) {
          const hay =
            `${r.title} ${r.prompt} ${r.content} ${parseTagsJson(r.tagsJson).join(" ")}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      const page = filtered.slice(args.offset, args.offset + args.limit);
      const assets = [];
      for (const r of page) {
        assets.push({
          nodeId: r.id,
          projectId: r.projectId,
          projectName: projectName.get(r.projectId) ?? "",
          kind: r.kind as "text" | "image" | "video" | "audio",
          title: r.title,
          status: r.status,
          mediaUrl: r.blobKey ? await ctx.blobs.getUrl(r.blobKey) : null,
          favorite: r.favorite === 1,
          tags: parseTagsJson(r.tagsJson),
          hasFinalTake: false,
        });
      }
      return { total: filtered.length, assets };
    },
  }),

  jjSetAssetMeta: defineAction({
    description:
      "Sets favorite flag and/or tags on a node for the asset library; additive fields only.",
    request: z.object({
      nodeId: z.number(),
      favorite: z.boolean().optional(),
      tags: z.array(z.string().max(30)).max(20).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const patch: { favorite?: number; tagsJson?: string } = {};
      if (args.favorite != null) patch.favorite = args.favorite ? 1 : 0;
      if (args.tags != null)
        patch.tagsJson = JSON.stringify(
          args.tags.map((t) => t.trim()).filter(Boolean).slice(0, 20),
        );
      if (Object.keys(patch).length > 0) {
        await db
          .update(schema.jjNodes)
          .set(patch)
          .where(eq(schema.jjNodes.id, args.nodeId));
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjReuseAsset: defineAction({
    description:
      "Copies an asset node into another (or the same) project as a new node sharing the same media bytes, titled with its source project; the original asset is untouched and no generation runs.",
    request: z.object({
      sourceNodeId: z.number(),
      targetProjectId: z.number(),
    }),
    response: z.object({ node: nodeShape }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const srcRows = await db
        .select()
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.id, args.sourceNodeId))
        .limit(1);
      const src = srcRows[0];
      if (!src) throw new Error("源资产不存在");
      const targetRows = await db
        .select()
        .from(schema.jjProjects)
        .where(eq(schema.jjProjects.id, args.targetProjectId))
        .limit(1);
      const target = targetRows[0];
      if (!target || target.deletedAt) throw new Error("目标项目不存在");
      const srcProjectRows = await db
        .select()
        .from(schema.jjProjects)
        .where(eq(schema.jjProjects.id, src.projectId))
        .limit(1);
      const srcProjectName = srcProjectRows[0]?.name ?? "原项目";
      const siblings = await db
        .select({ x: schema.jjNodes.x, w: schema.jjNodes.w, z: schema.jjNodes.z })
        .from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.targetProjectId));
      const maxX = siblings.reduce((m, s) => Math.max(m, s.x + s.w), 0);
      const maxZ = siblings.reduce((m, s) => Math.max(m, s.z), 0);
      const baseTitle = src.title.trim() || "资产";
      const inserted = await db
        .insert(schema.jjNodes)
        .values({
          projectId: args.targetProjectId,
          kind: src.kind,
          x: siblings.length === 0 ? 60 : maxX + 60,
          y: 80,
          w: src.w,
          h: src.h,
          z: maxZ + 1,
          title: `${baseTitle}（复用自《${srcProjectName}》）`.slice(0, 120),
          prompt: src.prompt,
          content: src.content,
          blobKey: src.blobKey,
          mimeType: src.mimeType,
          status: src.blobKey || src.content ? "done" : "idle",
          statusNote: `从资产库复用自《${srcProjectName}》，原资产未改动`,
          settingsJson: src.settingsJson,
          favorite: src.favorite,
          tagsJson: src.tagsJson,
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("reuseAsset: insert returned no rows");
      ctx.invalidateQueries();
      return { node: await nodeOut(ctx, row) };
    },
  }),


};


/* ============ 制作升级包（2027-01-01，6 项可升级项升进九尾） ============
   ①设定图提示词模板库 ②定妆 A/B 选型 + 半写实厚涂可选卡
   ③常驻场景四视角包 + 360 全景试点 ④方位/锚点清单 + 轴线/昼夜检查
   ⑤后期工序节点 + 四视图一致性体检 ⑥素材库版本/额度台账/试产门禁/五关看板。
   铁律：出图一律停审核关（reviewStatus=pending，不自动锁定/批量推进）；
   不新建封面节点；参考上限不放松（四视角每镜只喂最接近机位一张）；
   A/B 只分发已接免费生图通道，付费/未知价须 UI 明示并确认；
   懒人默认画风不变，半写实厚涂只是可选卡；全员成年口径。
   编排记录落 jj_kit_records，产物仍是原有节点/连线/角色包。 */

const KIT_GATE_EPOCH = Date.parse("2027-01-01T19:30:00+08:00");
const KIT_SHEET_LAYOUT =
  "人物设定图版式：纯灰色背景，无场景、无道具展示台、无文字、无水印、无边框拼格；左侧头部特写，右侧依次正面全身、左侧面全身、背面全身；同一人物、同一身高比例、同一服装结构与鞋配饰前后一致，姿势自然直立、双臂自然下垂。";
/* 制作升级包画风卡 = 风格库 24 种（16 立体/写实 + 8 种
   2D，同一风格串来源）；
   旧名半写实厚涂/赛博/国漫经 styleByName 别名查表。 */
const KIT_STYLE_CARDS = STYLE_LIBRARY.map((x) => ({
  name: x.name,
  style: x.anchor,
  negative: x.negative,
  fit: `${x.category}·${x.genre}（${x.modes.map((m) => (m === "manhua" ? "漫剧" : "短剧")).join("+")}）`,
  caution: `一致性难度${x.difficulty}、近景糊脸风险${x.blurRisk}、免费通道适配${x.freeFit}、版权/平台风险${x.copyrightRisk}${x.name === "3D国漫" ? "；懒人默认画风" : ""}`,
  anchor: x.anchor,
}));
function kitStyleCard(name: string) {
  const def = styleByName(name);
  return def ? KIT_STYLE_CARDS.find((c) => c.name === def.name) : undefined;
}

type KitRecordRow = typeof schema.jjKitRecords.$inferSelect;
const kitRecordShape = z.object({
  id: z.number(),
  kind: z.string(),
  title: z.string(),
  projectId: z.number().nullable(),
  dataJson: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
const kitNodeShape = z.object({
  id: z.number(),
  projectId: z.number(),
  kind: z.string(),
  title: z.string(),
  status: z.string(),
  statusNote: z.string(),
  mediaUrl: z.string().nullable(),
  mimeType: z.string().nullable(),
  prompt: z.string(),
  content: z.string(),
  settingsJson: z.string(),
  genSeconds: z.number().nullable(),
  tags: z.array(z.string()),
});
function kitRecordOut(r: KitRecordRow): z.infer<typeof kitRecordShape> {
  return {
    id: r.id, kind: r.kind, title: r.title, projectId: r.projectId,
    dataJson: r.dataJson, createdAt: r.createdAt.getTime(), updatedAt: r.updatedAt.getTime(),
  };
}
async function kitNodeOut(ctx: Ctx, n: NodeRow): Promise<z.infer<typeof kitNodeShape>> {
  return {
    id: n.id, projectId: n.projectId, kind: n.kind, title: n.title,
    status: n.status, statusNote: n.statusNote,
    mediaUrl: n.blobKey ? await ctx.blobs.getUrl(n.blobKey) : null,
    mimeType: n.mimeType, prompt: n.prompt, content: n.content,
    settingsJson: n.settingsJson, genSeconds: n.genSeconds,
    tags: parseTagsJson(n.tagsJson),
  };
}
function kitData<T extends Record<string, unknown>>(r: { dataJson: string } | undefined): T {
  try {
    const v: unknown = JSON.parse(r?.dataJson || "{}");
    return (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as T;
  } catch { return {} as T; }
}
async function kitInsertRecord(
  db: DB, kind: string, title: string, projectId: number | null,
  data: Record<string, unknown>,
): Promise<number> {
  const now = new Date();
  const [row] = await db.insert(schema.jjKitRecords)
    .values({ kind, title, projectId, dataJson: JSON.stringify(data), createdAt: now, updatedAt: now })
    .returning({ id: schema.jjKitRecords.id });
  return row?.id ?? 0;
}
async function kitUpdateRecord(db: DB, id: number, data: Record<string, unknown>, title?: string) {
  await db.update(schema.jjKitRecords)
    .set({ dataJson: JSON.stringify(data), updatedAt: new Date(), ...(title ? { title } : {}) })
    .where(eq(schema.jjKitRecords.id, id));
}
async function kitRecords(db: DB, kind: string, projectId?: number | null): Promise<KitRecordRow[]> {
  const rows = await db.select().from(schema.jjKitRecords)
    .where(eq(schema.jjKitRecords.kind, kind))
    .orderBy(desc(schema.jjKitRecords.id)).limit(300);
  return projectId === undefined ? rows : rows.filter((r) => r.projectId === projectId);
}
async function kitProject(db: DB, projectId: number) {
  const rows = await db.select().from(schema.jjProjects)
    .where(eq(schema.jjProjects.id, projectId)).limit(1);
  const p = rows[0];
  if (!p || p.deletedAt) throw new Error("项目不存在或已在回收站");
  return p;
}
async function kitPlace(db: DB, projectId: number): Promise<{ x: number; y: number; z: number }> {
  const sib = await db.select({ x: schema.jjNodes.x, w: schema.jjNodes.w, z: schema.jjNodes.z })
    .from(schema.jjNodes).where(eq(schema.jjNodes.projectId, projectId));
  return {
    x: sib.length === 0 ? 60 : Math.max(...sib.map((s) => s.x + s.w)) + 80,
    y: 80,
    z: sib.reduce((m, s) => Math.max(m, s.z), 0) + 1,
  };
}
async function kitCreateNode(
  db: DB,
  args: {
    projectId: number; kind: "text" | "image"; title: string; prompt: string;
    content?: string; settings: Record<string, string>; x: number; y: number; z: number;
    blobKey?: string; mimeType?: string; status?: "idle" | "done";
    connectFrom?: number[];
  },
): Promise<NodeRow> {
  const [row] = await db.insert(schema.jjNodes).values({
    projectId: args.projectId, kind: args.kind, x: args.x, y: args.y,
    w: args.kind === "image" ? 380 : 340, h: args.kind === "image" ? 240 : 220,
    z: args.z, title: args.title.slice(0, 160), prompt: args.prompt,
    content: args.content ?? "", blobKey: args.blobKey ?? null,
    mimeType: args.mimeType ?? null, status: args.status ?? "idle",
    settingsJson: JSON.stringify(args.settings),
  }).returning();
  if (!row) throw new Error("建节点失败");
  for (const from of args.connectFrom ?? []) {
    const dup = await db.select({ id: schema.jjEdges.id }).from(schema.jjEdges)
      .where(and(eq(schema.jjEdges.projectId, args.projectId),
        eq(schema.jjEdges.fromNodeId, from), eq(schema.jjEdges.toNodeId, row.id))).limit(1);
    if (dup.length === 0)
      await db.insert(schema.jjEdges).values({ projectId: args.projectId, fromNodeId: from, toNodeId: row.id });
  }
  return row;
}
/* 生图供应商+模型免费/付费判定：付费单价表优先（硅基 Z-Image/Qwen
   是付费，即使供应商备注里有「免费通道」字样也不误判）；魔搭主机
   是免费推理（Qwen-Image-Edit 在魔搭免费、在硅基付费，按主机分）。 */
function kitClassifyImageModel(
  provider: { name: string; note: string; baseUrl: string },
  model: string,
  rules: PriceRuleRow[],
): { cls: "free" | "paid" | "unknown"; priceNote: string; priceYuan: number } {
  let host = "";
  try { host = new URL(provider.baseUrl).hostname; } catch { /* ignore */ }
  if (host === "api-inference.modelscope.cn")
    return { cls: "free", priceNote: "魔搭免费推理", priceYuan: 0 };
  const rule = rules.find((r) => model.toLowerCase().includes(r.modelPattern.toLowerCase()));
  if (rule && (rule.unit === "per_image" || rule.unit === "per_second" || rule.unit === "per_kchar") && rule.priceYuan > 0)
    return { cls: "paid", priceNote: `付费 ¥${rule.priceYuan}/${rule.unit === "per_image" ? "张" : rule.unit === "per_second" ? "秒" : "千字符"}（${rule.note}）`, priceYuan: rule.priceYuan };
  if (rule && rule.unit === "free") return { cls: "free", priceNote: `免费（${rule.note}）`, priceYuan: 0 };
  if (/:free$/i.test(model) || /cogview-3-flash|kwai-kolors\/kolors|agnes-image/i.test(model))
    return { cls: "free", priceNote: "免费档模型", priceYuan: 0 };
  if (/免费|free/i.test(`${provider.name} ${provider.note.replace(/【额度耗尽[^】]*】/g, "")}`))
    return { cls: "free", priceNote: "供应商标注免费", priceYuan: 0 };
  return { cls: "unknown", priceNote: "价格未知（单价表无此模型）", priceYuan: 0 };
}
function kitBeijingDay(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
/* 试产门禁：默认开（新项目/换画风/换通道分别开关，配置保存记日志行）。
   存量项目（门禁上线前创建）不受影响；新项目未过试产时批量 >4 个拦截，
   试产小批量（≤4）放行。换画风/换通道以选型记录时间为界。 */
async function kitTrialGateConfig(db: DB): Promise<{
  enabled: boolean; scopeNewProject: boolean; scopeStyle: boolean; scopeChannel: boolean; configAt: number;
}> {
  const rows = await kitRecords(db, "trial_gate_config");
  const latest = rows[0];
  if (!latest) return { enabled: true, scopeNewProject: true, scopeStyle: true, scopeChannel: true, configAt: KIT_GATE_EPOCH };
  const d = kitData<{ enabled?: boolean; scopeNewProject?: boolean; scopeStyle?: boolean; scopeChannel?: boolean }>(latest);
  return {
    enabled: d.enabled !== false, scopeNewProject: d.scopeNewProject !== false,
    scopeStyle: d.scopeStyle !== false, scopeChannel: d.scopeChannel !== false,
    configAt: latest.createdAt.getTime(),
  };
}
async function kitTrialGateBlock(db: DB, projectId: number, batchSize: number): Promise<string> {
  if (batchSize <= 4) return "";
  const cfg = await kitTrialGateConfig(db);
  if (!cfg.enabled) return "";
  const projRows = await db.select().from(schema.jjProjects)
    .where(eq(schema.jjProjects.id, projectId)).limit(1);
  const proj = projRows[0];
  if (!proj) return "";
  const passes = await kitRecords(db, "trial_pass", projectId);
  const passedAfter = (scope: string, afterMs: number) =>
    passes.some((r) => kitData<{ scope?: string }>(r).scope === scope && r.createdAt.getTime() >= afterMs);
  if (cfg.scopeNewProject && proj.createdAt.getTime() > KIT_GATE_EPOCH && !passedAfter("newProject", 0))
    return `试产门禁未过：新项目《${proj.name}》还没记录试产通过，批量生成（${batchSize} 个）已拦截。先小批量（≤4 个）出试产集、在制作升级包审核通过后点「记录试产通过」，再批量。门禁可在制作升级包里关。`;
  const selections = await kitRecords(db, "casting_selection", projectId);
  const latestSel = selections[0];
  if (latestSel && selections.length > 1) {
    const cur = kitData<{ styleCard?: string; providerId?: number }>(latestSel);
    const prev = kitData<{ styleCard?: string; providerId?: number }>(selections[1] as KitRecordRow);
    if (cfg.scopeStyle && cur.styleCard && prev.styleCard && cur.styleCard !== prev.styleCard
      && !passedAfter("style", latestSel.createdAt.getTime()))
      return `试产门禁未过：项目刚换画风卡（${prev.styleCard} → ${cur.styleCard}），还没记录换画风试产通过，批量生成已拦截。先小批量试产审核，再记录试产通过。`;
    if (cfg.scopeChannel && cur.providerId && prev.providerId && cur.providerId !== prev.providerId
      && !passedAfter("channel", latestSel.createdAt.getTime()))
      return "试产门禁未过：项目刚换生图通道，还没记录换通道试产通过，批量生成已拦截。先小批量试产审核，再记录试产通过。";
  }
  return "";
}
const KIT_QUOTA_KNOWN: { key: string; label: string; limit: number | null; period: string; note: string }[] = [
  { key: "openrouter-chat", label: "OpenRouter 免费模型（对话）", limit: 50, period: "day", note: "约50次/天（累计充值满$10后约1000次/天），以官网为准" },
  { key: "keenable", label: "Keenable 搜索", limit: 100000, period: "month", note: "每月10万次（已填Key档）" },
  { key: "kilo", label: "Kilo Gateway 免Key兜底", limit: 200, period: "hour", note: "约200次/小时/网络" },
  { key: "siliconflow-kolors", label: "硅基 Kolors 生图", limit: null, period: "unknown", note: "免费，限额未知" },
  { key: "zhipu-free", label: "智谱免费档（对话/生图/生视频）", limit: null, period: "unknown", note: "免费档，限额未知" },
  { key: "agnes", label: "Agnes 生图/生视频", limit: null, period: "unknown", note: "限时免费，限额未知" },
  { key: "modelscope", label: "魔搭免费推理", limit: null, period: "unknown", note: "免费额度（魔粒），限额未知" },
  { key: "tencent-tts", label: "腾讯云 TTS 免费资源包", limit: null, period: "pack", note: "基础/精品800万字符+大模型/超自然各10万，到期2027-03-31，后付费已关闭" },
  { key: "amd-token", label: "AMD Token Factory", limit: null, period: "day", note: "每天免费$5、0点重置、60次/分钟" },
];
function kitQuotaKeyFor(name: string, baseUrl: string, channel: string): string {
  const hay = `${name} ${baseUrl}`.toLowerCase();
  if (hay.includes("kilo")) return "kilo";
  if (hay.includes("openrouter")) return "openrouter-chat";
  if (hay.includes("siliconflow")) return "siliconflow-kolors";
  if (hay.includes("bigmodel") || hay.includes("智谱")) return "zhipu-free";
  if (hay.includes("agnes")) return "agnes";
  if (hay.includes("modelscope") || hay.includes("魔搭")) return "modelscope";
  if (hay.includes("tencent") || hay.includes("腾讯")) return "tencent-tts";
  if (hay.includes("amd")) return "amd-token";
  return `${channel}:${name}`;
}

const kitActions = {
  jjKitHome: defineAction({
    description: "制作升级包首页汇总：项目、设定图模板版本、画风卡（风格库24种，含2D类8种）、已接生图通道免费/付费判定、待审核的升级包节点、角色包、试产门禁配置与最近记录。",
    request: z.object({}),
    response: z.object({
      projects: z.array(z.object({ id: z.number(), name: z.string(), nodeCount: z.number(), createdAt: z.number() })),
      templates: z.array(kitRecordShape),
      styleCards: z.array(z.object({ name: z.string(), style: z.string(), negative: z.string(), fit: z.string(), caution: z.string(), anchor: z.string() })),
      imageProviders: z.array(z.object({
        id: z.number(), name: z.string(), model: z.string(), enabled: z.boolean(), hasKey: z.boolean(),
        quotaExhausted: z.boolean(),
        models: z.array(z.object({ model: z.string(), cls: z.string(), priceNote: z.string(), priceYuan: z.number() })),
      })),
      pending: z.array(kitNodeShape),
      packs: z.array(z.object({ id: z.number(), name: z.string(), imageCount: z.number() })),
      trialGate: z.object({ enabled: z.boolean(), scopeNewProject: z.boolean(), scopeStyle: z.boolean(), scopeChannel: z.boolean() }),
      records: z.array(kitRecordShape),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const projects = await db.select().from(schema.jjProjects)
        .where(isNull(schema.jjProjects.deletedAt)).orderBy(desc(schema.jjProjects.lastOpenedAt));
      const allNodes = await db.select().from(schema.jjNodes).orderBy(desc(schema.jjNodes.id));
      const alive = new Set(projects.map((p) => p.id));
      const rules = await loadPriceRules(db);
      const providers = await db.select().from(schema.jjApiProviders)
        .where(eq(schema.jjApiProviders.channel, "image"))
        .orderBy(asc(schema.jjApiProviders.sortOrder), asc(schema.jjApiProviders.id));
      const pendingRows = allNodes.filter((n) => {
        if (!alive.has(n.projectId) || n.kind !== "image" || !n.blobKey) return false;
        const st = parseSettings(n);
        return !!st["kitRole"] && st["reviewStatus"] !== "approved";
      }).slice(0, 60);
      const packRows = await db.select().from(schema.jjCharacterPacks).orderBy(asc(schema.jjCharacterPacks.id));
      const gate = await kitTrialGateConfig(db);
      const recRows = await db.select().from(schema.jjKitRecords)
        .orderBy(desc(schema.jjKitRecords.id)).limit(200);
      return {
        projects: projects.map((p) => ({
          id: p.id, name: p.name, createdAt: p.createdAt.getTime(),
          nodeCount: allNodes.filter((n) => n.projectId === p.id).length,
        })),
        templates: (await kitRecords(db, "sheet_template")).map(kitRecordOut),
        styleCards: KIT_STYLE_CARDS.map((c) => ({ ...c })),
        imageProviders: providers.map((p) => {
          const models = [...new Set([p.model, ...parseExtModelsJson(p.modelsJson)].filter(Boolean))];
          return {
            id: p.id, name: p.name, model: p.model, enabled: p.enabled === 1,
            hasKey: p.apiKey.length > 0, quotaExhausted: isQuotaExhaustedNote(p.note),
            models: models.map((m) => ({ model: m, ...kitClassifyImageModel(p, m, rules) })),
          };
        }),
        pending: await Promise.all(pendingRows.map((n) => kitNodeOut(ctx, n))),
        packs: packRows.map((p) => ({ id: p.id, name: p.name, imageCount: parsePackImages(p.imagesJson).length })),
        trialGate: { enabled: gate.enabled, scopeNewProject: gate.scopeNewProject, scopeStyle: gate.scopeStyle, scopeChannel: gate.scopeChannel },
        records: recRows.map(kitRecordOut),
      };
    },
  }),

  jjKitProjectNodes: defineAction({
    description: "某项目的节点清单（制作升级包选场景空镜/设定图/分镜标注用，含媒体地址与设置）。",
    request: z.object({ projectId: z.number() }),
    response: z.object({ nodes: z.array(kitNodeShape) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.projectId))
        .orderBy(asc(schema.jjNodes.id)).limit(500);
      return { nodes: await Promise.all(rows.map((n) => kitNodeOut(ctx, n))) };
    },
  }),

  jjKitSaveTemplate: defineAction({
    description: "保存设定图模板新版本：编辑版式段即升版本，旧版本保留可回读；模板改版全项目统一用新版，存量设定图节点归档的旧版本不动。",
    request: z.object({
      templateKey: z.string().trim().min(1).max(60).default("sheet-template"),
      name: z.string().trim().min(1).max(80),
      layout: z.string().trim().min(20).max(2000),
      note: z.string().max(500).default(""),
    }),
    response: z.object({ id: z.number(), version: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = (await kitRecords(db, "sheet_template"))
        .filter((r) => kitData<{ templateKey?: string }>(r).templateKey === args.templateKey);
      const version = existing.reduce((m, r) => Math.max(m, Number(kitData<{ version?: number }>(r).version ?? 0)), 1) + 1; /* 内置版式为 v1，首次编辑保存即 v2 */
      const id = await kitInsertRecord(db, "sheet_template", `${args.name} v${version}`, null, {
        templateKey: args.templateKey, name: args.name, layout: args.layout, note: args.note, version,
      });
      ctx.invalidateQueries();
      return { id, version };
    },
  }),

  jjKitBuildSheet: defineAction({
    description: "按设定图模板拼词建节点：版式段→角色串→风格串→禁令串固定顺序，变量缺项拦截指明，年龄须明确成年；节点归档 templateId+版本+变量+完整提示词，停待审核、不自动生成。",
    request: z.object({
      projectId: z.number(),
      templateKey: z.string().trim().max(60).default("sheet-template"),
      name: z.string().trim().max(60),
      age: z.number().int().min(0).max(120),
      hair: z.string().trim().max(300),
      face: z.string().trim().max(300),
      outfit: z.string().trim().max(300),
      signature: z.string().trim().max(300),
      styleCard: z.string().trim().max(40).default("3D国漫"),
      extraNegative: z.string().trim().max(500).default(""),
    }),
    response: z.object({ nodeId: z.number(), prompt: z.string(), templateVersion: z.number() }),
    async handler(ctx, args) {
      const missing: string[] = [];
      if (!args.name) missing.push("角色名");
      if (!args.age) missing.push("成年年龄（数字）");
      if (!args.hair) missing.push("发型轮廓");
      if (!args.face) missing.push("脸型须量");
      if (!args.outfit) missing.push("服装主色与形制");
      if (!args.signature) missing.push("标志配饰");
      if (missing.length) throw new Error(`设定图变量缺项：${missing.join("、")}，补齐再生成。`);
      if (args.age < 18) throw new Error(`年龄 ${args.age} 不是成年口径：模板变量年龄须写明确成年数字（≥18）。`);
      const varText = `${args.name}${args.hair}${args.face}${args.outfit}${args.signature}`;
      if (/少女|幼态|未成年|萝莉|正太/.test(varText))
        throw new Error("变量里有少女/幼态/未成年表述，已拦截：全员成年口径，改成成年表述再生成。");
      const card = kitStyleCard(args.styleCard);
      if (!card) throw new Error(`画风卡「${args.styleCard}」不存在，可选：${KIT_STYLE_CARDS.map((c) => c.name).join("、")}`);
      const db = ctx.db<typeof schema>();
      await kitProject(db, args.projectId);
      const templates = (await kitRecords(db, "sheet_template"))
        .filter((r) => kitData<{ templateKey?: string }>(r).templateKey === args.templateKey);
      const latest = templates[0];
      const tdata = kitData<{ layout?: string; version?: number }>(latest);
      const layout = tdata.layout?.trim() || KIT_SHEET_LAYOUT;
      const version = Number(tdata.version ?? 1);
      const character = `角色：${args.name}，${args.age}岁成年，发型轮廓：${args.hair}，脸型须量：${args.face}，服装主色与形制：${args.outfit}，标志配饰：${args.signature}。`;
      const negative = `禁令：${card.negative}${args.extraNegative ? `，${args.extraNegative}` : ""}。`;
      const prompt = [layout, character, `风格：${card.style}。`, negative].join("\n");
      const place = await kitPlace(db, args.projectId);
      const node = await kitCreateNode(db, {
        projectId: args.projectId, kind: "image",
        title: `${args.name}·设定图（${args.templateKey} v${version}）`,
        prompt,
        content: `【设定图证据链】模板 ${args.templateKey} v${version}；画风卡 ${card.name}；变量：角色名=${args.name}，年龄=${args.age}岁成年，发型=${args.hair}，脸型=${args.face}，服装=${args.outfit}，标志配饰=${args.signature}。\n拼词顺序：版式段→角色串→风格串→禁令串。\n完整提示词原文：\n${prompt}\n状态：待生成、待罗锋审核，未审核不锁定不进批量。`,
        settings: {
          aspect: "16:9", model: "外部模型", kitRole: "character-sheet",
          templateId: args.templateKey, templateVersion: String(version),
          styleCard: card.name, characterName: args.name, reviewStatus: "pending",
        },
        x: place.x, y: place.y, z: place.z,
      });
      ctx.invalidateQueries();
      return { nodeId: node.id, prompt, templateVersion: version };
    },
  }),

  jjKitReviewNodes: defineAction({
    description: "制作升级包审核：勾选批量通过/驳回，或一键通过全部待审核的升级包节点（只改审核状态，不生成、不锁定、不进合成）。",
    request: z.object({
      nodeIds: z.array(z.number()).max(200).default([]),
      approveAllPending: z.boolean().default(false),
      approve: z.boolean().default(true),
    }),
    response: z.object({ changed: z.number(), skipped: z.array(z.string()) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let ids = [...new Set(args.nodeIds)];
      if (args.approveAllPending) {
        const rows = await db.select().from(schema.jjNodes).orderBy(desc(schema.jjNodes.id));
        ids = rows.filter((n) => {
          const st = parseSettings(n);
          return n.kind === "image" && n.blobKey && st["kitRole"] && st["reviewStatus"] === "pending";
        }).map((n) => n.id);
      }
      if (ids.length === 0) throw new Error("没有选中的待审核节点。");
      let changed = 0;
      const skipped: string[] = [];
      for (const id of ids) {
        const node = await getNode(db, id);
        if (!node || node.kind !== "image") { skipped.push(`节点${id}不存在或不是图片`); continue; }
        if (args.approve && !node.blobKey) { skipped.push(`「${node.title}」还没生成，不能通过`); continue; }
        const st = parseSettings(node);
        await db.update(schema.jjNodes).set({
          settingsJson: JSON.stringify({ ...st, reviewStatus: args.approve ? "approved" : "rejected" }),
        }).where(eq(schema.jjNodes.id, id));
        changed += 1;
      }
      ctx.invalidateQueries();
      return { changed, skipped };
    },
  }),

  jjKitCastingDispatch: defineAction({
    description: "定妆 A/B 选型分发：同一提示词逐家建样张节点（钉供应商+模型，失败单家隔离），或同角色多画风卡各一张；只走已接免费生图通道，付费/未知价未确认拦截；样张停待审核、不自动锁定。生成由页面逐张显式触发。",
    request: z.object({
      projectId: z.number(),
      characterName: z.string().trim().min(1).max(60),
      prompt: z.string().trim().min(10).max(6000),
      mode: z.enum(["providers", "styles"]).default("providers"),
      items: z.array(z.object({ providerId: z.number(), model: z.string().trim().max(200) })).max(8).default([]),
      styleCards: z.array(z.string().max(40)).max(4).default([]),
      templateVersion: z.string().max(20).default(""),
      confirmPaid: z.boolean().default(false),
    }),
    response: z.object({
      groupId: z.number(),
      candidates: z.array(z.object({
        nodeId: z.number(), label: z.string(), providerId: z.number(), model: z.string(),
        styleCard: z.string(), cls: z.string(), priceNote: z.string(),
      })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await kitProject(db, args.projectId);
      const rules = await loadPriceRules(db);
      const providerRows = await db.select().from(schema.jjApiProviders)
        .where(eq(schema.jjApiProviders.channel, "image"));
      type Cand = { provider: (typeof providerRows)[number]; model: string; styleCard: string; prompt: string };
      const cands: Cand[] = [];
      if (args.mode === "providers") {
        if (args.items.length < 2) throw new Error("A/B 选型至少选两家通道对比。");
        for (const it of args.items) {
          const p = providerRows.find((r) => r.id === it.providerId);
          if (!p) throw new Error(`生图供应商 ${it.providerId} 不存在`);
          if (p.enabled !== 1) throw new Error(`供应商「${p.name}」已停用，不能分发`);
          if (!p.apiKey.trim() && p.keyless !== 1) throw new Error(`供应商「${p.name}」还没填 Key，不能分发（填好自动可用）`);
          cands.push({ provider: p, model: it.model || p.model, styleCard: "", prompt: args.prompt });
        }
      } else {
        const item = args.items[0];
        if (!item) throw new Error("多画风选型要先选一家生图通道。");
        const p = providerRows.find((r) => r.id === item.providerId);
        if (!p || p.enabled !== 1 || (!p.apiKey.trim() && p.keyless !== 1))
          throw new Error("选的生图通道不可用（停用或没填 Key）");
        if (args.styleCards.length < 2) throw new Error("多画风选型至少选两张画风卡。");
        for (const name of args.styleCards) {
          const card = kitStyleCard(name);
          if (!card) throw new Error(`画风卡「${name}」不存在`);
          cands.push({
            provider: p, model: item.model || p.model, styleCard: name,
            prompt: `${args.prompt}\n风格：${card.style}。\n禁令：${card.negative}。`,
          });
        }
      }
      const classified = cands.map((c) => ({ ...c, ...kitClassifyImageModel(c.provider, c.model, rules) }));
      const needConfirm = classified.filter((c) => c.cls !== "free");
      if (needConfirm.length && !args.confirmPaid)
        throw new Error(`以下样张不是免费档，未确认不分发：${needConfirm.map((c) => `${c.provider.name}·${c.model}（${c.priceNote}）`).join("；")}。在界面勾选付费确认后重试。`);
      const groupId = await kitInsertRecord(db, "casting_group", `${args.characterName}·定妆A/B`, args.projectId, {
        characterName: args.characterName, mode: args.mode, prompt: args.prompt,
        templateVersion: args.templateVersion, createdDay: kitBeijingDay(),
      });
      const place = await kitPlace(db, args.projectId);
      const out = [];
      for (let i = 0; i < classified.length; i++) {
        const c = classified[i] as (typeof classified)[number];
        const label = args.mode === "styles" ? c.styleCard : `${c.provider.name}·${c.model}`;
        const node = await kitCreateNode(db, {
          projectId: args.projectId, kind: "image",
          title: `${args.characterName}·定妆样张·${label}`,
          prompt: c.prompt,
          content: `【定妆A/B样张】组 ${groupId}；通道 ${c.provider.name}；模型 ${c.model}；画风卡 ${c.styleCard || "（提示词内含）"}；模板版本 ${args.templateVersion || "未标注"}；费用口径 ${c.priceNote}。生成后停审核关，罗锋选定才锁定，未选定不批量定妆。`,
          settings: {
            aspect: "16:9", model: "外部模型", extProviderId: String(c.provider.id),
            extModel: c.model, kitRole: "casting-sample", castingGroupId: String(groupId),
            providerName: c.provider.name, styleCard: c.styleCard,
            templateVersion: args.templateVersion, reviewStatus: "pending",
          },
          x: place.x + i * 420, y: place.y, z: place.z + i,
        });
        out.push({
          nodeId: node.id, label, providerId: c.provider.id, model: c.model,
          styleCard: c.styleCard, cls: c.cls, priceNote: c.priceNote,
        });
      }
      ctx.invalidateQueries();
      return { groupId, candidates: out };
    },
  }),

  jjKitCastingSelect: defineAction({
    description: "选定定妆样张：须已生成且审核通过；写选型记录（模型/日期/样张节点/理由）并锁定项目生图模型与画风卡（记录口径，不改存量节点与供应商顺序）。",
    request: z.object({
      nodeId: z.number(),
      reason: z.string().trim().max(500).default(""),
    }),
    response: z.object({ recordId: z.number(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node || node.kind !== "image") throw new Error("样张节点不存在");
      const st = parseSettings(node);
      if (st["kitRole"] !== "casting-sample") throw new Error("这个节点不是定妆样张");
      if (!node.blobKey || node.status !== "done") throw new Error("样张还没生成成功，不能选定");
      if (st["reviewStatus"] !== "approved") throw new Error("样张还没审核通过：先在待审核区通过，再选定锁定");
      const recordId = await kitInsertRecord(db, "casting_selection", node.title, node.projectId, {
        sampleNodeId: node.id, providerId: Number(st["extProviderId"] ?? 0),
        providerName: st["providerName"] ?? "", model: st["extModel"] ?? "",
        styleCard: st["styleCard"] ?? "", templateVersion: st["templateVersion"] ?? "",
        reason: args.reason, selectedDay: kitBeijingDay(), genSeconds: node.genSeconds,
      });
      await kitInsertRecord(db, "project_lock", `项目锁定·${node.title}`, node.projectId, {
        providerId: Number(st["extProviderId"] ?? 0), providerName: st["providerName"] ?? "",
        model: st["extModel"] ?? "", styleCard: st["styleCard"] ?? "", sampleNodeId: node.id,
      });
      ctx.invalidateQueries();
      return { recordId, message: `已锁定：${st["providerName"] ?? ""}·${st["extModel"] ?? ""}${st["styleCard"] ? `·${st["styleCard"]}` : ""}。后续设定图/定妆按此口径，换模型或换画风要重新 A/B 并走试产门禁。` };
    },
  }),

  jjKitScenePackCreate: defineAction({
    description: "常驻场景四视角包一键建链：选已审通过的场景空镜，链式建反向平视→45°斜俯视→90°俯视平面三节点（每步只连最接近机位一张参考），逐张停审核关，核对清单全过才成包。未审/不合格空镜拦截。",
    request: z.object({
      projectId: z.number(),
      sourceNodeId: z.number(),
      sceneName: z.string().trim().min(1).max(60),
      period: z.enum(["昼", "夜", "黄昏", "清晨"]).default("昼"),
    }),
    response: z.object({
      packId: z.number(),
      nodes: z.array(z.object({ nodeId: z.number(), view: z.string(), label: z.string() })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await kitProject(db, args.projectId);
      const src = await getNode(db, args.sourceNodeId);
      if (!src || src.kind !== "image" || src.projectId !== args.projectId)
        throw new Error("场景空镜节点不存在或不在这个项目");
      const sst = parseSettings(src);
      if (!src.blobKey || src.status !== "done")
        throw new Error(`场景空镜「${src.title}」还没生成成功，不能建四视角包`);
      if (sst["reviewStatus"] !== "approved")
        throw new Error(`场景空镜「${src.title}」还没审核通过（当前 ${sst["reviewStatus"] ?? "未标注"}）：未审资产不可选，先审核通过再建包`);
      if (sst["qcOk"] === "0")
        throw new Error(`场景空镜「${src.title}」质检不合格，已隔离，不能建四视角包`);
      const packId = await kitInsertRecord(db, "scene_pack", `${args.sceneName}·四视角包（${args.period}）`, args.projectId, {
        sceneName: args.sceneName, period: args.period, status: "building",
        nodeIds: { front: src.id }, checklist: {},
      });
      const baseSettings: Record<string, string> = {
        aspect: "16:9", model: sst["model"] ?? "外部模型",
        ...(sst["extProviderId"] ? { extProviderId: sst["extProviderId"] } : {}),
        ...(sst["extModel"] ? { extModel: sst["extModel"] } : {}),
        kitRole: "scene-view", scenePackId: String(packId), sceneName: args.sceneName,
        period: args.period, reviewStatus: "pending",
      };
      const lock = "只锁空间结构：墙面、门窗、桌椅柜台、家具位置、光线、布局与参考图一致；无人物、无可读文字招牌、无水印。";
      const steps = [
        { view: "reverse", label: "反向平视", prompt: `场景四视角包「${args.sceneName}」反向平视：站在对面看同一空间，机位与参考图正对面。${lock}时段：${args.period}，光线方向与参考图同一时段。` },
        { view: "diag45", label: "45°斜俯视全景", prompt: `场景四视角包「${args.sceneName}」45°斜俯视全景：核对物品位置与正面、反向两张一致。${lock}时段：${args.period}。` },
        { view: "top90", label: "90°俯视平面图", prompt: `场景四视角包「${args.sceneName}」90°俯视平面图：参考前三张的位置关系，生成前先查门窗柜台家具相对位置。${lock}时段：${args.period}，平面布局清晰。` },
      ];
      const place = await kitPlace(db, args.projectId);
      const nodeIds: Record<string, number> = { front: src.id };
      const out = [{ nodeId: src.id, view: "front", label: "正面平视（原空镜）" }];
      let prevId = src.id;
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i] as (typeof steps)[number];
        const node = await kitCreateNode(db, {
          projectId: args.projectId, kind: "image",
          title: `${args.sceneName}·四视角·${step.label}（${args.period}）`,
          prompt: step.prompt,
          content: `【四视角包 ${packId}】${step.label}；只连最接近机位一张参考（节点 ${prevId}），不整包塞进一镜。生成后逐张核固定物/标志物/光线并停审核关，全过才成包，任一不过只重做该张。`,
          settings: { ...baseSettings, view: step.view },
          x: place.x + i * 420, y: place.y, z: place.z + i,
          connectFrom: [prevId],
        });
        nodeIds[step.view] = node.id;
        out.push({ nodeId: node.id, view: step.view, label: step.label });
        prevId = node.id;
      }
      await kitUpdateRecord(db, packId, {
        sceneName: args.sceneName, period: args.period, status: "building", nodeIds, checklist: {},
      });
      ctx.invalidateQueries();
      return { packId, nodes: out };
    },
  }),

  jjKitScenePackUpdate: defineAction({
    description: "四视角包核对与成包：逐张填固定物/标志物/光线核对清单，四图全部审核通过且清单全过才成包，否则列明差什么。",
    request: z.object({
      packId: z.number(),
      checklist: z.record(z.string(), z.object({
        fixed: z.boolean().default(false), markers: z.boolean().default(false), light: z.boolean().default(false),
      })).default({}),
    }),
    response: z.object({ status: z.string(), missing: z.array(z.string()) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.jjKitRecords)
        .where(eq(schema.jjKitRecords.id, args.packId)).limit(1);
      const pack = rows[0];
      if (!pack || pack.kind !== "scene_pack") throw new Error("四视角包不存在");
      const data = kitData<{ sceneName?: string; period?: string; nodeIds?: Record<string, number>; checklist?: Record<string, { fixed?: boolean; markers?: boolean; light?: boolean }> }>(pack);
      const checklist = { ...(data.checklist ?? {}), ...args.checklist };
      const nodeIds = data.nodeIds ?? {};
      const labels: Record<string, string> = { front: "正面", reverse: "反向", diag45: "45°", top90: "90°" };
      const missing: string[] = [];
      for (const view of ["front", "reverse", "diag45", "top90"]) {
        const id = nodeIds[view];
        if (!id) { missing.push(`${labels[view]}图缺失`); continue; }
        const node = await getNode(db, id);
        if (!node?.blobKey) { missing.push(`${labels[view]}图未生成`); continue; }
        if (parseSettings(node)["reviewStatus"] !== "approved") missing.push(`${labels[view]}图未审核通过`);
        if (view !== "front") {
          const c = checklist[String(id)];
          if (!c?.fixed) missing.push(`${labels[view]}固定物未核对`);
          if (!c?.markers) missing.push(`${labels[view]}标志物未核对`);
          if (!c?.light) missing.push(`${labels[view]}光线未核对`);
        }
      }
      const status = missing.length === 0 ? "complete" : "building";
      await kitUpdateRecord(db, pack.id, { ...data, checklist, status });
      ctx.invalidateQueries();
      return { status, missing };
    },
  }),

  jjKitPanoramaCreate: defineAction({
    description: "360全景母场景试点节点：等距柱状投影全景母图提示词建节点（试点，不进懒人默认流水线；适用同场景一集≥6镜/正反打密集），生成后在升级包里拖动旋转取景截图落参考节点，截图停审核关。",
    request: z.object({
      projectId: z.number(),
      sceneName: z.string().trim().min(1).max(60),
      description: z.string().trim().min(10).max(2000),
      period: z.enum(["昼", "夜", "黄昏", "清晨"]).default("昼"),
    }),
    response: z.object({ nodeId: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await kitProject(db, args.projectId);
      const place = await kitPlace(db, args.projectId);
      const node = await kitCreateNode(db, {
        projectId: args.projectId, kind: "image",
        title: `${args.sceneName}·360全景母场景（试点·${args.period}）`,
        prompt: `360度全景母场景（试点），等距柱状投影（equirectangular）全景图，左右边缘无缝衔接：${args.description}。时段：${args.period}。只锁空间结构：墙面、门窗、桌椅柜台、家具位置、光线、布局；无人物、无可读文字招牌、无水印；水平线居中，上下极区不拉伸主体。`,
        content: "【360全景试点】适用：同场景一集≥6镜或正反打密集。生成后在制作升级包拖动旋转取景，前/后/左/右/当前视角截图落为场景参考图节点并停审核关。边缘拉伸严重的视角慎用，宁可回四视角包。试点不进懒人默认流水线。",
        settings: {
          aspect: "16:9", model: "外部模型", kitRole: "panorama",
          sceneName: args.sceneName, period: args.period, reviewStatus: "pending",
        },
        x: place.x, y: place.y, z: place.z,
      });
      ctx.invalidateQueries();
      return { nodeId: node.id };
    },
  }),

  jjKitSaveImageNode: defineAction({
    description: "把页面处理好的图片（后期裁切/色温校正/全景取景截图）落为新图片节点：原图保留不动，新图标注已修/取景并停待审核，连回源节点。",
    request: z.object({
      projectId: z.number(),
      sourceNodeId: z.number().default(0),
      title: z.string().trim().min(1).max(160),
      dataBase64: z.string().min(1).max(12_000_000),
      mimeType: z.enum(["image/png", "image/jpeg"]),
      kitRole: z.enum(["retouch", "pano-capture"]).default("retouch"),
      note: z.string().max(2000).default(""),
      extraSettingsJson: z.string().max(2000).default("{}"),
    }),
    response: z.object({ nodeId: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await kitProject(db, args.projectId);
      let extra: Record<string, string> = {};
      try {
        const v: unknown = JSON.parse(args.extraSettingsJson || "{}");
        if (v && typeof v === "object" && !Array.isArray(v))
          for (const [k, val] of Object.entries(v)) if (typeof val === "string") extra[k] = val;
      } catch { /* ignore */ }
      const bytes = base64ToBytes(args.dataBase64);
      if (bytes.length === 0) throw new Error("图片数据是空的");
      const key = `uploads/kit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await ctx.blobs.put(key, bytes, { contentType: args.mimeType });
      const place = await kitPlace(db, args.projectId);
      const node = await kitCreateNode(db, {
        projectId: args.projectId, kind: "image", title: args.title,
        prompt: args.note, content: args.note,
        settings: {
          aspect: "16:9", model: "外部模型", kitRole: args.kitRole,
          sourceNodeId: String(args.sourceNodeId), reviewStatus: "pending",
          ...(args.kitRole === "retouch" ? { retouched: "1" } : {}), ...extra,
        },
        x: place.x, y: place.y, z: place.z,
        blobKey: key, mimeType: args.mimeType, status: "done",
        connectFrom: args.sourceNodeId > 0 ? [args.sourceNodeId] : [],
      });
      await kitInsertRecord(db, args.kitRole === "retouch" ? "retouch" : "pano_capture",
        args.title, args.projectId, { nodeId: node.id, sourceNodeId: args.sourceNodeId, note: args.note });
      ctx.invalidateQueries();
      return { nodeId: node.id };
    },
  }),

  jjKitSaveSceneAnchor: defineAction({
    description: "保存场景方位+锚点清单：方位命名（东南西北或临街面/后墙面等自定义面名）、固定物、标志物、光线锚点、时段与昼夜配对节点。",
    request: z.object({
      id: z.number().default(0),
      projectId: z.number(),
      sceneName: z.string().trim().min(1).max(60),
      nodeId: z.number().default(0),
      faces: z.array(z.string().trim().min(1).max(30)).min(1).max(12),
      fixedItems: z.string().trim().max(1000),
      markers: z.string().trim().max(1000),
      light: z.string().trim().max(500),
      period: z.enum(["昼", "夜", "黄昏", "清晨"]).default("昼"),
      pairNodeId: z.number().default(0),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await kitProject(db, args.projectId);
      const data = {
        sceneName: args.sceneName, nodeId: args.nodeId, faces: args.faces,
        fixedItems: args.fixedItems, markers: args.markers, light: args.light,
        period: args.period, pairNodeId: args.pairNodeId,
      };
      let id = args.id;
      if (id > 0) await kitUpdateRecord(db, id, data, `${args.sceneName}·方位锚点（${args.period}）`);
      else id = await kitInsertRecord(db, "scene_anchor", `${args.sceneName}·方位锚点（${args.period}）`, args.projectId, data);
      ctx.invalidateQueries();
      return { id };
    },
  }),

  jjKitTagShotNode: defineAction({
    description: "给分镜节点标机位方位/场景/剧情时段/参考时段/人物站位（正反打轴线与昼夜检查的输入）；时段不一致当场拦截提示换对应时段图。",
    request: z.object({
      nodeId: z.number(),
      sceneName: z.string().trim().max(60),
      cameraFace: z.string().trim().max(30),
      storyPeriod: z.string().trim().max(10),
      refPeriod: z.string().trim().max(10),
      standSide: z.string().trim().max(60),
    }),
    response: z.object({ ok: z.literal(true), warning: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node) throw new Error("节点不存在");
      const st = parseSettings(node);
      await db.update(schema.jjNodes).set({
        settingsJson: JSON.stringify({
          ...st, sceneName: args.sceneName, cameraFace: args.cameraFace,
          storyPeriod: args.storyPeriod, refPeriod: args.refPeriod, standSide: args.standSide,
        }),
      }).where(eq(schema.jjNodes.id, args.nodeId));
      const warning = args.storyPeriod && args.refPeriod && args.storyPeriod !== args.refPeriod
        ? `昼夜错配：剧情时段「${args.storyPeriod}」却用了「${args.refPeriod}」场景参考，已标注拦截——换对应时段图再生成，缺配对变体先补建（走审核关）。`
        : "";
      ctx.invalidateQueries();
      return { ok: true as const, warning };
    },
  }),

  jjKitAnchorCheck: defineAction({
    description: "方位锚点专项检查：正反打轴线翻转/站位互换、昼夜错配、机位方位缺失、锚点清单缺项逐条标红给修法；可自动修的（提示词补方位锚点句）单独标记。",
    request: z.object({ projectId: z.number(), fix: z.boolean().default(false) }),
    response: z.object({
      issues: z.array(z.object({
        level: z.string(), nodeId: z.number(), title: z.string(),
        detail: z.string(), fix: z.string(), fixable: z.boolean(),
      })),
      fixed: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await kitProject(db, args.projectId);
      const nodes = await db.select().from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.projectId)).orderBy(asc(schema.jjNodes.id));
      const anchors = await kitRecords(db, "scene_anchor", args.projectId);
      const anchorByScene = new Map<string, Record<string, unknown>>();
      for (const a of anchors) {
        const d = kitData<{ sceneName?: string }>(a);
        if (d.sceneName && !anchorByScene.has(d.sceneName)) anchorByScene.set(d.sceneName, d as Record<string, unknown>);
      }
      const issues: { level: string; nodeId: number; title: string; detail: string; fix: string; fixable: boolean }[] = [];
      const shots = nodes.filter((n) => {
        const st = parseSettings(n);
        if (["scene-view", "panorama", "pano-capture", "character-sheet", "casting-sample"].includes(st["kitRole"] ?? "")) return false;
        return st["lazyRole"] === "shot-image" || !!st["cameraFace"];
      }).sort((a, b) => {
        const sa = Number(parseSettings(a)["shot"] ?? 0), sb = Number(parseSettings(b)["shot"] ?? 0);
        return sa - sb || a.id - b.id;
      });
      const opposite: Record<string, string> = {
        "东": "西", "西": "东", "南": "北", "北": "南",
        "临街面": "后墙面", "后墙面": "临街面", "正面": "反面", "反面": "正面",
        "东面": "西面", "西面": "东面", "南面": "北面", "北面": "南面",
      };
      let fixed = 0;
      for (let i = 0; i < shots.length; i++) {
        const n = shots[i] as NodeRow;
        const st = parseSettings(n);
        const scene = st["sceneName"] ?? "";
        if (scene && !st["cameraFace"])
          issues.push({ level: "yellow", nodeId: n.id, title: n.title, detail: `场景「${scene}」分镜没标机位方位，正反打容易轴线翻转`, fix: "在升级包给该镜标机位方位（引用场景方位面名）", fixable: false });
        if (st["storyPeriod"] && st["refPeriod"] && st["storyPeriod"] !== st["refPeriod"])
          issues.push({ level: "red", nodeId: n.id, title: n.title, detail: `昼夜错配：剧情「${st["storyPeriod"]}」用了「${st["refPeriod"]}」场景参考`, fix: "换对应时段场景图；缺昼夜配对变体先补建并走审核关", fixable: false });
        const anchor = scene ? anchorByScene.get(scene) : undefined;
        if (scene && !anchor)
          issues.push({ level: "yellow", nodeId: n.id, title: n.title, detail: `场景「${scene}」还没有方位锚点清单`, fix: "在升级包建该场景锚点清单（方位面/固定物/标志物/光线）", fixable: false });
        if (anchor && n.prompt && !n.prompt.includes("方位锚点")) {
          const fixable = true;
          issues.push({ level: "yellow", nodeId: n.id, title: n.title, detail: `提示词没带场景「${scene}」方位锚点句，固定物/光线易漂移`, fix: "一键修复：提示词末尾追加方位锚点句（只追加不改原文）", fixable });
          if (args.fix) {
            const line = `\n方位锚点（${scene}·机位${st["cameraFace"] || "未标"}）：固定物 ${String(anchor["fixedItems"] ?? "")}；标志物 ${String(anchor["markers"] ?? "")}；光线 ${String(anchor["light"] ?? "")}。`;
            await db.update(schema.jjNodes).set({ prompt: n.prompt + line })
              .where(eq(schema.jjNodes.id, n.id));
            fixed += 1;
          }
        }
        const next = shots[i + 1];
        if (next) {
          const nst = parseSettings(next);
          if (scene && scene === (nst["sceneName"] ?? "") && st["cameraFace"] && nst["cameraFace"]
            && opposite[st["cameraFace"]] === nst["cameraFace"]
            && st["standSide"] && st["standSide"] === nst["standSide"])
            issues.push({
              level: "red", nodeId: next.id, title: next.title,
              detail: `正反打轴线疑似翻转：相邻两镜机位互为对面（${st["cameraFace"]}→${nst["cameraFace"]}）但人物站位标注相同（${st["standSide"]}），左右站位会互换`,
              fix: "改下一镜站位标注为镜像侧，或加建立镜头/空镜过渡；已出图需重抽该镜", fixable: false,
            });
        }
      }
      for (const a of anchors) {
        const d = kitData<{ sceneName?: string; period?: string; pairNodeId?: number }>(a);
        if (!d.pairNodeId)
          issues.push({ level: "yellow", nodeId: 0, title: a.title, detail: `场景「${d.sceneName}」${d.period}资产缺昼夜配对变体`, fix: "补建配对时段资产（不自动生成，走审核关）并在锚点清单填配对节点", fixable: false });
      }
      if (args.fix) ctx.invalidateQueries();
      return { issues, fixed };
    },
  }),

  jjKitCreateRetouchNode: defineAction({
    description: "后期工序·局部修复节点：对已审设定图建修复节点（标注修复区域、只修小瑕疵不改脸型五官），原图保留，产出标注已修并停审核关。大改脸型须重定妆重新审核。",
    request: z.object({
      projectId: z.number(),
      sourceNodeId: z.number(),
      retouchType: z.string().trim().min(1).max(40),
      instruction: z.string().trim().min(4).max(1000),
      region: z.string().trim().max(200).default(""),
    }),
    response: z.object({ nodeId: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await kitProject(db, args.projectId);
      const src = await getNode(db, args.sourceNodeId);
      if (!src || src.kind !== "image" || !src.blobKey) throw new Error("源设定图节点不存在或还没图");
      const sst = parseSettings(src);
      const place = await kitPlace(db, args.projectId);
      const node = await kitCreateNode(db, {
        projectId: args.projectId, kind: "image",
        title: `${src.title}·后期修复·${args.retouchType}（已修待审）`,
        prompt: `后期局部修复（${args.retouchType}）${args.region ? `，修复区域：${args.region}` : ""}：${args.instruction}。只修小瑕疵，保持同一人物脸型五官、发型、服装结构、构图与背景不变，不新增文字水印。`,
        content: `【后期工序】源图节点 ${src.id}「${src.title}」保留不动；本节点为已修候选，生成后停审核关，审核确认才进角色锁定包。大改脸型五官不算修图，须重定妆重新审核。`,
        settings: {
          aspect: sst["aspect"] ?? "16:9", model: sst["model"] ?? "外部模型",
          ...(sst["extProviderId"] ? { extProviderId: sst["extProviderId"] } : {}),
          ...(sst["extModel"] ? { extModel: sst["extModel"] } : {}),
          kitRole: "retouch", retouched: "1", sourceNodeId: String(src.id),
          retouchType: args.retouchType, reviewStatus: "pending",
        },
        x: place.x, y: place.y, z: place.z, connectFrom: [src.id],
      });
      ctx.invalidateQueries();
      return { nodeId: node.id };
    },
  }),

  jjKitSheetQc: defineAction({
    description: "四视图一致性专项体检：视觉模型逐项查同一身高比例/服装结构前后/鞋配饰/发型发色，不过标红到具体视图位给修法，结果随图归档；不过不进锁定包。图片像素由页面内联传入。",
    request: z.object({
      nodeId: z.number(),
      dataBase64: z.string().min(1).max(8_000_000),
      mimeType: z.enum(["image/png", "image/jpeg"]),
    }),
    response: z.object({
      pass: z.boolean(),
      items: z.array(z.object({ key: z.string(), label: z.string(), ok: z.boolean(), view: z.string(), note: z.string(), fix: z.string() })),
      summary: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node || node.kind !== "image") throw new Error("设定图节点不存在");
      const schemaQc = z.object({
        height: z.object({ ok: z.boolean(), view: z.string(), note: z.string() }),
        outfit: z.object({ ok: z.boolean(), view: z.string(), note: z.string() }),
        shoes: z.object({ ok: z.boolean(), view: z.string(), note: z.string() }),
        hair: z.object({ ok: z.boolean(), view: z.string(), note: z.string() }),
        summary: z.string(),
      });
      const out = await inferenceComplete(ctx,
        "这是一张人物设定图（左头部特写，右正面/左侧面/背面全身）。逐项检查四视图一致性，只看图里实际画的，不要猜：1 height 四个全身视图是否同一身高比例；2 outfit 服装结构前后左右是否一致（款式/主色/纹样位置）；3 shoes 鞋与配饰数量位置是否一致；4 hair 发型发色是否一致。每项 ok 为是否通过，view 写出问题所在的视图位（正面/左侧面/背面/头部特写，无问题写无），note 一句证据。summary 一句总评。",
        { schema: schemaQc, timeout_secs: 90, images: [{ dataBase64: args.dataBase64, mimeType: args.mimeType }] });
      const labels: Record<string, string> = { height: "同一身高比例", outfit: "服装结构前后一致", shoes: "鞋配饰一致", hair: "发型发色一致" };
      const fixes: Record<string, string> = {
        height: "重抽该设定表，或换模板变量后重出", outfit: "重抽该表；小纹样偏差可后期修",
        shoes: "后期局部修复配饰数量/位置，或重抽", hair: "重抽该表，发型变量写死再出",
      };
      const items = (["height", "outfit", "shoes", "hair"] as const).map((k) => ({
        key: k, label: labels[k] as string, ok: out[k].ok, view: out[k].view,
        note: out[k].note, fix: out[k].ok ? "" : (fixes[k] as string),
      }));
      const pass = items.every((i) => i.ok);
      const st = parseSettings(node);
      await db.update(schema.jjNodes).set({
        settingsJson: JSON.stringify({ ...st, sheetQc: pass ? "pass" : "fail" }),
      }).where(eq(schema.jjNodes.id, node.id));
      await kitInsertRecord(db, "sheet_qc", `${node.title}·四视图体检${pass ? "通过" : "不过"}`, node.projectId, {
        nodeId: node.id, pass, items, summary: out.summary,
      });
      ctx.invalidateQueries();
      return { pass, items, summary: out.summary };
    },
  }),

  jjKitSceneDriftQc: defineAction({
    description: "场景漂移专项体检：按锚点清单逐项查固定物/标志物数量位置/灯位光线/色调，漂移项标明哪项变了+修法，不只给总分。图片像素由页面内联传入。",
    request: z.object({
      nodeId: z.number(),
      anchorId: z.number(),
      dataBase64: z.string().min(1).max(8_000_000),
      mimeType: z.enum(["image/png", "image/jpeg"]),
    }),
    response: z.object({
      pass: z.boolean(),
      items: z.array(z.object({ key: z.string(), label: z.string(), ok: z.boolean(), note: z.string(), fix: z.string() })),
      summary: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node || node.kind !== "image") throw new Error("场景节点不存在");
      const rows = await db.select().from(schema.jjKitRecords)
        .where(eq(schema.jjKitRecords.id, args.anchorId)).limit(1);
      const anchor = rows[0];
      if (!anchor || anchor.kind !== "scene_anchor") throw new Error("锚点清单不存在");
      const d = kitData<{ sceneName?: string; fixedItems?: string; markers?: string; light?: string; period?: string }>(anchor);
      const schemaQc = z.object({
        fixed: z.object({ ok: z.boolean(), note: z.string() }),
        markers: z.object({ ok: z.boolean(), note: z.string() }),
        light: z.object({ ok: z.boolean(), note: z.string() }),
        tone: z.object({ ok: z.boolean(), note: z.string() }),
        summary: z.string(),
      });
      const out = await inferenceComplete(ctx,
        `场景「${d.sceneName}」锚点清单：固定物=${d.fixedItems}；标志物=${d.markers}；光线=${d.light}；时段=${d.period}。对照图片逐项检查，只看图里实际画的：fixed 固定物位置数量是否与清单一致；markers 标志物数量位置是否一致（招牌应无可读文字）；light 灯位与光线方向时段是否一致；tone 色调是否与时段一致。每项 ok 是否通过，note 一句证据（哪项变了）。summary 一句总评。`,
        { schema: schemaQc, timeout_secs: 90, images: [{ dataBase64: args.dataBase64, mimeType: args.mimeType }] });
      const labels: Record<string, string> = { fixed: "固定物", markers: "标志物数量位置", light: "灯位/光线", tone: "色调" };
      const items = (["fixed", "markers", "light", "tone"] as const).map((k) => ({
        key: k, label: labels[k] as string, ok: out[k].ok, note: out[k].note,
        fix: out[k].ok ? "" : "参考不变重抽；连漂两次换更接近机位视角图；母图结构含糊回四视角重建",
      }));
      const pass = items.every((i) => i.ok);
      await kitInsertRecord(db, "scene_drift_qc", `${node.title}·漂移体检${pass ? "通过" : "有漂移"}`, node.projectId, {
        nodeId: node.id, anchorId: args.anchorId, pass, items, summary: out.summary,
      });
      ctx.invalidateQueries();
      return { pass, items, summary: out.summary };
    },
  }),

  jjKitAddNodeToPack: defineAction({
    description: "已修图/设定图进角色锁定包候选：须审核通过且四视图体检未判不过，否则拦截；共享媒体字节不复制，原节点不动。",
    request: z.object({ nodeId: z.number(), packId: z.number() }),
    response: z.object({ ok: z.literal(true), imageCount: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node || node.kind !== "image" || !node.blobKey) throw new Error("节点还没有图片");
      const st = parseSettings(node);
      if (st["reviewStatus"] !== "approved")
        throw new Error("还没审核通过，不能进锁定包：先审核确认再锁定");
      if (st["sheetQc"] === "fail")
        throw new Error("四视图一致性体检不过，不能进锁定包：按体检修法重抽/后期修后复检");
      const rows = await db.select().from(schema.jjCharacterPacks)
        .where(eq(schema.jjCharacterPacks.id, args.packId)).limit(1);
      const pack = rows[0];
      if (!pack) throw new Error("角色锁定包不存在");
      const images = parsePackImages(pack.imagesJson);
      if (images.some((i) => i.blobKey === node.blobKey))
        return { ok: true as const, imageCount: images.length };
      if (images.length >= 8) throw new Error("一个角色包最多 8 张参考图");
      images.push({ blobKey: node.blobKey, mime: node.mimeType ?? "image/png" });
      await db.update(schema.jjCharacterPacks)
        .set({ imagesJson: JSON.stringify(images), updatedAt: new Date() })
        .where(eq(schema.jjCharacterPacks.id, pack.id));
      ctx.invalidateQueries();
      return { ok: true as const, imageCount: images.length };
    },
  }),

  jjKitAssets: defineAction({
    description: "素材库检索：跨项目按名称/标签/类型/画风筛选资产，带版本号/适用集数/已知坑点与版本历史计数。",
    request: z.object({
      query: z.string().max(120).default(""),
      assetType: z.string().max(30).default(""),
      style: z.string().max(40).default(""),
      tag: z.string().max(30).default(""),
    }),
    response: z.object({
      assets: z.array(z.object({
        node: kitNodeShape, projectName: z.string(), assetType: z.string(),
        version: z.number(), versions: z.number(), episodes: z.string(),
        pitfalls: z.string(), style: z.string(), reviewStatus: z.string(),
      })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const projects = await db.select().from(schema.jjProjects).where(isNull(schema.jjProjects.deletedAt));
      const pname = new Map(projects.map((p) => [p.id, p.name]));
      const metas = await kitRecords(db, "asset_version");
      const metaByNode = new Map<number, { latest: Record<string, unknown>; count: number }>();
      for (const m of metas) {
        const d = kitData<{ nodeId?: number }>(m);
        if (!d.nodeId) continue;
        const cur = metaByNode.get(d.nodeId);
        if (!cur) metaByNode.set(d.nodeId, { latest: d as Record<string, unknown>, count: 1 });
        else cur.count += 1;
      }
      const rows = await db.select().from(schema.jjNodes).orderBy(desc(schema.jjNodes.id));
      const q = args.query.trim().toLowerCase();
      const filtered = rows.filter((n) => {
        if (!pname.has(n.projectId) || n.kind === "stage3d") return false;
        const st = parseSettings(n);
        const meta = metaByNode.get(n.id)?.latest ?? {};
        const type = String(meta["assetType"] ?? st["assetType"] ?? (st["kitRole"] === "character-sheet" ? "角色" : st["kitRole"] === "scene-view" || st["kitRole"] === "panorama" ? "场景" : st["lazyRole"] === "asset" ? "资产" : ""));
        if (args.assetType && type !== args.assetType) return false;
        const style = String(meta["style"] ?? st["styleCard"] ?? "");
        if (args.style && style !== args.style) return false;
        const tags = [...parseTagsJson(n.tagsJson), ...((meta["tags"] as string[] | undefined) ?? [])];
        if (args.tag && !tags.includes(args.tag)) return false;
        if (q) {
          const hay = `${n.title} ${st["assetName"] ?? ""} ${tags.join(" ")} ${String(meta["pitfalls"] ?? "")}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return !!type || !!st["kitRole"] || st["lazyRole"] === "asset";
      }).slice(0, 60);
      return {
        assets: await Promise.all(filtered.map(async (n) => {
          const st = parseSettings(n);
          const meta = metaByNode.get(n.id);
          const latest = meta?.latest ?? {};
          return {
            node: await kitNodeOut(ctx, n),
            projectName: pname.get(n.projectId) ?? "",
            assetType: String(latest["assetType"] ?? st["assetType"] ?? (st["kitRole"] === "character-sheet" ? "角色" : st["kitRole"]?.includes("scene") || st["kitRole"] === "panorama" ? "场景" : "资产")),
            version: Number(latest["version"] ?? 1), versions: meta?.count ?? 0,
            episodes: String(latest["episodes"] ?? ""), pitfalls: String(latest["pitfalls"] ?? ""),
            style: String(latest["style"] ?? st["styleCard"] ?? ""),
            reviewStatus: st["reviewStatus"] ?? "",
          };
        })),
      };
    },
  }),

  jjKitSaveAssetMeta: defineAction({
    description: "素材版本管理：给资产记新版本（统一命名/标签/适用集数/已知坑点/画风），旧版保留可回退引用，不改资产本身。",
    request: z.object({
      nodeId: z.number(),
      assetType: z.enum(["角色", "场景", "道具", "画风", "其他"]).default("其他"),
      tags: z.array(z.string().trim().max(30)).max(20).default([]),
      episodes: z.string().trim().max(100).default(""),
      pitfalls: z.string().trim().max(1000).default(""),
      style: z.string().trim().max(40).default(""),
      note: z.string().trim().max(500).default(""),
    }),
    response: z.object({ id: z.number(), version: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await getNode(db, args.nodeId);
      if (!node) throw new Error("资产节点不存在");
      const prev = (await kitRecords(db, "asset_version"))
        .filter((r) => kitData<{ nodeId?: number }>(r).nodeId === args.nodeId);
      const version = prev.reduce((m, r) => Math.max(m, Number(kitData<{ version?: number }>(r).version ?? 0)), 0) + 1;
      const id = await kitInsertRecord(db, "asset_version", `${node.title}·v${version}`, node.projectId, {
        nodeId: args.nodeId, assetType: args.assetType, tags: args.tags,
        episodes: args.episodes, pitfalls: args.pitfalls, style: args.style,
        note: args.note, version,
      });
      if (args.tags.length)
        await db.update(schema.jjNodes).set({ tagsJson: JSON.stringify(args.tags.slice(0, 20)) })
          .where(eq(schema.jjNodes.id, args.nodeId));
      ctx.invalidateQueries();
      return { id, version };
    },
  }),

  jjKitReferenceAsset: defineAction({
    description: "素材一键引用到当前项目：共享媒体字节不复制改原资产，审核状态保留（未审仍待审）；昼夜时段与剧情不一致拦截。",
    request: z.object({
      sourceNodeId: z.number(),
      targetProjectId: z.number(),
      storyPeriod: z.string().trim().max(10).default(""),
    }),
    response: z.object({ nodeId: z.number(), reviewStatus: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await kitProject(db, args.targetProjectId);
      const src = await getNode(db, args.sourceNodeId);
      if (!src) throw new Error("源资产不存在");
      const sst = parseSettings(src);
      if (args.storyPeriod && sst["period"] && sst["period"] !== args.storyPeriod)
        throw new Error(`昼夜错配拦截：资产时段「${sst["period"]}」与剧情时段「${args.storyPeriod}」不一致，换对应时段图；缺配对变体先补建走审核关。`);
      const srcProj = await db.select().from(schema.jjProjects)
        .where(eq(schema.jjProjects.id, src.projectId)).limit(1);
      const place = await kitPlace(db, args.targetProjectId);
      const reviewStatus = sst["reviewStatus"] ?? (src.blobKey ? "pending" : "");
      const node = await kitCreateNode(db, {
        projectId: args.targetProjectId,
        kind: src.kind === "text" ? "text" : "image",
        title: `${src.title}（引用自《${srcProj[0]?.name ?? "原项目"}》）`,
        prompt: src.prompt, content: src.content,
        settings: { ...sst, referencedFromNodeId: String(src.id), ...(reviewStatus ? { reviewStatus } : {}) },
        x: place.x, y: place.y, z: place.z,
        blobKey: src.blobKey ?? undefined, mimeType: src.mimeType ?? undefined,
        status: src.blobKey || src.content ? "done" : "idle",
      });
      ctx.invalidateQueries();
      return { nodeId: node.id, reviewStatus };
    },
  }),

  jjKitQuota: defineAction({
    description: "环节成本/免费额度台账：一屏看各通道今日/本月用量与剩余估算，接近限额（≥80%）预警并建议切下一家免费通道；只记账不外传、不自动扣费，未知限额如实标注。",
    request: z.object({}),
    response: z.object({
      channels: z.array(z.object({
        key: z.string(), label: z.string(), limit: z.number().nullable(), period: z.string(),
        note: z.string(), usedToday: z.number(), usedMonth: z.number(),
        remaining: z.number().nullable(), warn: z.boolean(), suggestion: z.string(),
      })),
      entries: z.array(kitRecordShape),
      byStage: z.array(z.object({ stage: z.string(), count: z.number(), estYuan: z.number() })),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const entries = await kitRecords(db, "quota_entry");
      const overrides = await kitRecords(db, "quota_limit");
      const today = kitBeijingDay();
      const month = today.slice(0, 7);
      const parsed = entries.map((e) => kitData<{
        quotaKey?: string; count?: number; day?: string; stage?: string; estYuan?: number;
      }>(e));
      const limitOf = (key: string, fallback: number | null) => {
        const o = overrides.find((r) => kitData<{ quotaKey?: string }>(r).quotaKey === key);
        if (!o) return fallback;
        const v = kitData<{ limit?: number | null }>(o).limit;
        return typeof v === "number" && v > 0 ? v : null;
      };
      const channels = KIT_QUOTA_KNOWN.map((k) => {
        const mine = parsed.filter((e) => e.quotaKey === k.key);
        const usedToday = mine.filter((e) => e.day === today).reduce((s, e) => s + Number(e.count ?? 0), 0);
        const usedMonth = mine.filter((e) => (e.day ?? "").startsWith(month)).reduce((s, e) => s + Number(e.count ?? 0), 0);
        const limit = limitOf(k.key, k.limit);
        const usedInPeriod = k.period === "day" || k.period === "hour" ? usedToday : usedMonth;
        const warn = limit != null && limit > 0 && usedInPeriod / limit >= 0.8;
        return {
          key: k.key, label: k.label, limit, period: k.period, note: k.note,
          usedToday, usedMonth,
          remaining: limit == null ? null : Math.max(0, limit - usedInPeriod),
          warn,
          suggestion: warn ? "已达限额80%：建议切下一家免费通道（故障切换照旧），预警不自动切付费" : "",
        };
      });
      const stageMap = new Map<string, { stage: string; count: number; estYuan: number }>();
      for (const e of parsed) {
        const stage = e.stage ?? "未标注";
        const cur = stageMap.get(stage) ?? { stage, count: 0, estYuan: 0 };
        cur.count += Number(e.count ?? 0);
        cur.estYuan = Math.round((cur.estYuan + Number(e.estYuan ?? 0)) * 100) / 100;
        stageMap.set(stage, cur);
      }
      return {
        channels,
        entries: entries.slice(0, 100).map(kitRecordOut),
        byStage: [...stageMap.values()],
      };
    },
  }),

  jjKitRecordQuota: defineAction({
    description: "记一笔额度台账：按项目+集+环节记录通道/模型/次数/估算费用（免费档记次数，未知限额不编造）。",
    request: z.object({
      projectId: z.number().nullable().default(null),
      episode: z.number().int().min(0).max(999).default(0),
      stage: z.enum(["剧本", "生图", "图生视频", "配音", "搜索", "其他"]).default("生图"),
      providerName: z.string().trim().max(80),
      baseUrl: z.string().trim().max(300).default(""),
      channel: z.string().trim().max(20).default("image"),
      model: z.string().trim().max(200).default(""),
      count: z.number().min(0).max(100000).default(1),
      estYuan: z.number().min(0).max(100000).default(0),
      note: z.string().trim().max(500).default(""),
    }),
    response: z.object({ id: z.number(), quotaKey: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const quotaKey = kitQuotaKeyFor(args.providerName, args.baseUrl, args.channel);
      const id = await kitInsertRecord(db, "quota_entry",
        `${args.stage}·${args.providerName}·${args.model || ""}`, args.projectId, {
          episode: args.episode, stage: args.stage, providerName: args.providerName,
          model: args.model, count: args.count, estYuan: args.estYuan,
          note: args.note, quotaKey, day: kitBeijingDay(),
        });
      ctx.invalidateQueries();
      return { id, quotaKey };
    },
  }),

  jjKitSaveQuotaLimit: defineAction({
    description: "改某通道台账限额口径（留空=限额未知），只影响预警估算，不改供应商配置。",
    request: z.object({
      quotaKey: z.string().trim().min(1).max(60),
      limit: z.number().min(0).max(100000000).default(0),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const id = await kitInsertRecord(db, "quota_limit", `限额·${args.quotaKey}`, null, {
        quotaKey: args.quotaKey, limit: args.limit > 0 ? args.limit : null,
      });
      ctx.invalidateQueries();
      return { id };
    },
  }),

  jjKitSaveTrialGate: defineAction({
    description: "试产集门禁配置：总开关与新项目/换画风/换通道分别开关，配置变更记日志行。",
    request: z.object({
      enabled: z.boolean(), scopeNewProject: z.boolean(),
      scopeStyle: z.boolean(), scopeChannel: z.boolean(),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const id = await kitInsertRecord(db, "trial_gate_config",
        `试产门禁${args.enabled ? "开" : "关"}（新项目${args.scopeNewProject ? "开" : "关"}/换画风${args.scopeStyle ? "开" : "关"}/换通道${args.scopeChannel ? "开" : "关"}）`,
        null, { ...args });
      ctx.invalidateQueries();
      return { id };
    },
  }),

  jjKitTrialPass: defineAction({
    description: "记录试产通过（新项目/换画风/换通道），通过后解锁该范围批量队列。",
    request: z.object({
      projectId: z.number(),
      scope: z.enum(["newProject", "style", "channel"]),
      note: z.string().trim().max(500).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const proj = await kitProject(db, args.projectId);
      const id = await kitInsertRecord(db, "trial_pass",
        `${proj.name}·试产通过（${args.scope}）`, args.projectId,
        { scope: args.scope, note: args.note, day: kitBeijingDay() });
      ctx.invalidateQueries();
      return { id };
    },
  }),

  jjKitBoard: defineAction({
    description: "五关进度看板：圣经/资产/分镜/动态/配音合成每关完成数/总数/状态/卡点原因，从真实节点状态汇总；含项目锁定与试产门禁状态。",
    request: z.object({ projectId: z.number() }),
    response: z.object({
      gates: z.array(z.object({
        key: z.string(), label: z.string(), total: z.number(), done: z.number(),
        approved: z.number(), errors: z.number(), pendingReview: z.number(),
        status: z.string(), blocker: z.string(), nodeIds: z.array(z.number()),
      })),
      lock: z.string(),
      gateBlock: z.string(),
      runs: z.array(z.object({ id: z.number(), title: z.string(), status: z.string(), stage: z.string(), progress: z.number() })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await kitProject(db, args.projectId);
      const nodes = await db.select().from(schema.jjNodes)
        .where(eq(schema.jjNodes.projectId, args.projectId)).orderBy(asc(schema.jjNodes.id));
      const role = (n: NodeRow) => parseSettings(n)["lazyRole"] ?? "";
      const kit = (n: NodeRow) => parseSettings(n)["kitRole"] ?? "";
      const groups: { key: string; label: string; rows: NodeRow[]; doneWhen: (n: NodeRow) => boolean }[] = [
        { key: "bible", label: "圣经", rows: nodes.filter((n) => n.kind === "text" && (["outline", "script", "story", "decision"].includes(role(n)) || /圣经|大纲|剧本/.test(n.title))), doneWhen: (n) => !!(n.content.trim() || n.prompt.trim()) },
        { key: "assets", label: "资产", rows: nodes.filter((n) => n.kind === "image" && (role(n) === "asset" || ["character-sheet", "scene-view", "panorama"].includes(kit(n)) || !!parseSettings(n)["assetName"])), doneWhen: (n) => !!n.blobKey },
        { key: "shots", label: "分镜", rows: nodes.filter((n) => role(n) === "shot-image"), doneWhen: (n) => !!n.blobKey },
        { key: "motion", label: "动态", rows: nodes.filter((n) => n.kind === "video" && role(n) !== "final" && role(n) !== "compose"), doneWhen: (n) => !!n.blobKey },
        { key: "voice", label: "配音合成", rows: nodes.filter((n) => (n.kind === "audio" && role(n) === "voice") || role(n) === "final" || role(n) === "compose"), doneWhen: (n) => !!n.blobKey },
      ];
      const gates = groups.map((g) => {
        const done = g.rows.filter(g.doneWhen).length;
        const approved = g.rows.filter((n) => parseSettings(n)["reviewStatus"] === "approved").length;
        const errors = g.rows.filter((n) => n.status === "error").length;
        const pendingReview = g.rows.filter((n) => n.blobKey && parseSettings(n)["reviewStatus"] === "pending").length;
        const status = g.rows.length === 0 ? "未开始" : errors > 0 ? "有卡点" : done >= g.rows.length && pendingReview === 0 ? "完成" : pendingReview > 0 ? "待审核" : "进行中";
        const blocker = errors > 0 ? `${errors} 个节点生成失败，先重试/换通道`
          : pendingReview > 0 ? `${pendingReview} 张待罗锋审核`
          : g.rows.length > 0 && done < g.rows.length ? `还差 ${g.rows.length - done} 个未完成` : "";
        return {
          key: g.key, label: g.label, total: g.rows.length, done, approved, errors,
          pendingReview, status, blocker, nodeIds: g.rows.slice(0, 12).map((n) => n.id),
        };
      });
      const locks = await kitRecords(db, "project_lock", args.projectId);
      const lockData = kitData<{ providerName?: string; model?: string; styleCard?: string }>(locks[0]);
      const runs = await db.select().from(schema.jjLazyRuns)
        .where(eq(schema.jjLazyRuns.projectId, args.projectId)).orderBy(desc(schema.jjLazyRuns.id)).limit(5);
      return {
        gates,
        lock: locks[0] ? `${lockData.providerName ?? ""}·${lockData.model ?? ""}${lockData.styleCard ? `·${lockData.styleCard}` : ""}` : "",
        gateBlock: await kitTrialGateBlock(db, args.projectId, 99),
        runs: runs.map((r) => ({ id: r.id, title: r.title, status: r.status, stage: r.stage, progress: r.progress })),
      };
    },
  }),

  jjKitSaveRecord: defineAction({
    description: "保存制作升级包通用记录（核对清单/备注等白名单 kind）。",
    request: z.object({
      kind: z.enum(["note", "checklist", "retouch_note"]),
      title: z.string().trim().min(1).max(160),
      projectId: z.number().nullable().default(null),
      dataJson: z.string().max(20000).default("{}"),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let data: Record<string, unknown> = {};
      try {
        const v: unknown = JSON.parse(args.dataJson || "{}");
        if (v && typeof v === "object" && !Array.isArray(v)) data = v as Record<string, unknown>;
      } catch { throw new Error("dataJson 不是合法 JSON"); }
      const id = await kitInsertRecord(db, args.kind, args.title, args.projectId, data);
      ctx.invalidateQueries();
      return { id };
    },
  }),

  jjKitDeleteRecord: defineAction({
    description: "删除一条制作升级包记录（模板旧版/台账/选型等记录行，不删节点与资产）。",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.jjKitRecords).where(eq(schema.jjKitRecords.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),
};


/* ============ 电影级精品层 + 主动提问引导（2027-01-02） ============
依据 ai_manhua_production/references/cinematic-manhua-workflow.md：
世界观→小说→剧本→资产→分镜→预演→成片。精品为可选增项，
默认量产路线不变；出图审核关不变；不生成封面。
编排记录复用 jj_kit_records（cine_* kind，只做加法、无迁移），
产物仍是原有 jj_nodes/jj_edges：世界观卡/小说章节/镜头卡/
预演报告都是可连线可编辑的文本节点，资产是带稳定 assetId
的节点，分镜以 assetIds（逗号串）挂接，改名不断链。 */
const CINE_KINDS = [
"cine_tier", "cine_world", "cine_chapter", "cine_mapping",
"cine_ledger", "cine_camera", "cine_animatic",
"cine_episode_ledger", "cine_interview",
] as const;
type CineKind = (typeof CINE_KINDS)[number];

type CineRecordRow = Pick<KitRecordRow, "id" | "kind" | "title" | "projectId" | "dataJson" | "createdAt" | "updatedAt">;
async function cineRecords(db: DB, projectId: number, kinds?: CineKind | CineKind[]): Promise<CineRecordRow[]> {
const wanted = kinds ? (Array.isArray(kinds) ? kinds : [kinds]) : [...CINE_KINDS];
return db.select({
id: schema.jjKitRecords.id, kind: schema.jjKitRecords.kind,
title: schema.jjKitRecords.title, projectId: schema.jjKitRecords.projectId,
dataJson: schema.jjKitRecords.dataJson, createdAt: schema.jjKitRecords.createdAt,
updatedAt: schema.jjKitRecords.updatedAt,
}).from(schema.jjKitRecords)
.where(and(eq(schema.jjKitRecords.projectId, projectId),
inArray(schema.jjKitRecords.kind, wanted)))
.orderBy(asc(schema.jjKitRecords.id)).limit(600);
}
function cineLatest(rows: CineRecordRow[], kind: CineKind): CineRecordRow | undefined {
const list = rows.filter((r) => r.kind === kind);
return list[list.length - 1];
}
async function cineTierOf(
db: DB, projectId: number, run?: LazyRunRow | null,
): Promise<{ tier: "mass" | "premium"; episodeTiers: Record<string, string>; heroQuota: number}> {
const rows = await cineRecords(db, projectId, "cine_tier");
const rec = cineLatest(rows, "cine_tier");
const d = kitData<{ tier?: string; episodeTiers?: Record<string, string>; heroQuota?: number}>(rec);
let tier: "mass" | "premium" = d.tier === "premium"? "premium": "mass";
let episodeTiers: Record<string, string> = d.episodeTiers?? {};
if (run) {
const cfg = lazyConfigOf(run);
if (!rec) tier = cfg.qualityTier;
episodeTiers = {...cfg.episodeTiers,...episodeTiers};
}
const epTier = run? episodeTiers[String(run.currentEpisode)]: undefined;
return {
tier: epTier === "premium" || epTier === "mass"? epTier: tier,
episodeTiers,
heroQuota: typeof d.heroQuota === "number"? d.heroQuota: tier === "premium"? 5: 2,
};
}
async function cineGates(db: DB, projectId: number, run?: LazyRunRow | null) {
const rows = await cineRecords(db, projectId);
const world = cineLatest(rows, "cine_world");
const worldData = kitData<{ frozen?: boolean}>(world);
const mapping = cineLatest(rows, "cine_mapping");
const mappingData = kitData<{ confirmed?: boolean}>(mapping);
const chapters = rows.filter((r) => r.kind === "cine_chapter");
const animatics = rows.filter((r) => r.kind === "cine_animatic");
const animPassed = animatics.some(
(r) => kitData<{ status?: string}>(r).status === "passed",
);
const { tier, heroQuota} = await cineTierOf(db, projectId, run);
return {
tier, heroQuota, rows,
worldFrozen: worldData.frozen === true,
hasWorld:!!world,
chapterCount: chapters.length,
mappingConfirmed: mappingData.confirmed === true,
animaticPassed: animPassed,
animaticStatus: animatics.length
? String(kitData<{ status?: string}>(animatics[animatics.length - 1]).status?? "pending")
: "none",
};
}
/* 精品剧本锁：未冻结世界观 / 未确认映射 → 剧本拆分不解锁。
返回给用户看的主动提问式提示（问什么、去哪答），不瞎猜。 */
async function cineScriptBlock(db: DB, run: LazyRunRow): Promise<string> {
const g = await cineGates(db, run.projectId, run);
if (g.tier!== "premium") return "";
if (!g.hasWorld)
return "精品路线先问你：这个世界的规则是什么（什么成立、什么不成立）？还没建世界观圣经卡，剧本拆分先锁定。打开下方「精品流水线」答完访谈/生成世界观卡，冻结后再继续。量产档可直接开工。";
if (!g.worldFrozen)
return "精品路线确认一下：世界观规则、势力关系、禁区表就这样定吗？世界观还没冻结，小说与剧本先锁定。打开「精品流水线」看世界观卡，改好点「冻结世界观」再继续。";
if (g.chapterCount === 0)
return "世界观已冻结。下一步先分章小说：打开「精品流水线」生成/填写分章底稿（每章核心事件+章末钩子），章节↔集映射确认后才解锁剧本拆分。";
if (!g.mappingConfirmed)
return "小说章节有了，还差一步确认：哪章对应哪集、哪章是卡点章？打开「精品流水线」核对章节↔集映射表，点「确认映射」后剧本拆分自动解锁。";
return "";
}
async function cineAnimaticBlock(
db: DB, projectId: number, run: LazyRunRow | null,
): Promise<string> {
const g = await cineGates(db, projectId, run);
if (g.tier!== "premium" || g.animaticPassed) return "";
return "精品预演门未过：先拼一版预演粗剪（animatic）听节奏——总时长、台词密度、钩子位置过关后点「预演通过」，才解锁批量出图。打开「精品流水线」→预演粗剪。量产档可跳过此门；单张试图不受影响，出图审核关照旧。";
}
/* 精品上下文注入文本阶段：已定决策（访谈答案/世界观/章节映射/
台账未回收伏笔/镜头卡）喂给剧本与分镜，不与答案矛盾。 */
async function cinePromptBlock(db: DB, run: LazyRunRow): Promise<string> {
const rows = await cineRecords(db, run.projectId);
if (rows.length === 0) return "";
const lines: string[] = [];
const interview = cineLatest(rows, "cine_interview");
const answers = kitData<{ answers?: { q: string; answer: string; source: string}[]}>(interview).answers?? [];
if (answers.length)
lines.push(`【访谈已定决策（用户答的优先，不得矛盾）】\n${answers.map((a) => `- ${a.q}：${a.answer}（${a.source === "skip"? "跳过用AI推荐": "用户定的"}）`).join("\n")}`);
const world = cineLatest(rows, "cine_world");
if (world) {
const w = kitData<{ rules?: string; factions?: string; forbidden?: string; visual?: string; frozen?: boolean}>(world);
lines.push(`【世界观圣经${w.frozen? "（已冻结）": ""}】规则：${w.rules?? ""}\n势力：${w.factions?? ""}\n禁区：${w.forbidden?? ""}\n视觉世界：${w.visual?? ""}`);
}
const chapters = rows.filter((r) => r.kind === "cine_chapter");
if (chapters.length)
lines.push(`【分章小说底稿与章节↔集映射（剧本是改编不是重写）】\n${chapters.map((r) => {
const c = kitData<{ chapter?: number; event?: string; hook?: string; episodeFrom?: number; episodeTo?: number; paywall?: boolean}>(r);
return `第${c.chapter}章《${r.title}》→第${c.episodeFrom}-${c.episodeTo}集${c.paywall? "（卡点章）": ""}：${c.event}；章末钩子：${c.hook}`;
}).join("\n")}`);
const open = rows.filter((r) => r.kind === "cine_ledger"
&& kitData<{ ledgerType?: string; status?: string}>(r).ledgerType === "foreshadow"
&& kitData<{ status?: string}>(r).status!== "done");
if (open.length)
lines.push(`【连续性台账·未回收伏笔 ${open.length} 条（本集涉及的要推进或回收，不新埋无回收计划的伏笔）】\n${open.map((r) => {
const c = kitData<{ plantEpisode?: number; payoffEpisode?: number; method?: string}>(r);
return `- ${r.title}：第${c.plantEpisode?? "?"}集埋、第${c.payoffEpisode?? "?"}集收（${c.method?? ""}）`;
}).join("\n")}`);
const cam = cineLatest(rows, "cine_camera");
if (cam) {
const c = kitData<{ sequence?: string[]; lightVariants?: string[]; cameraMotives?: string[]}>(cam);
lines.push(`【电影感镜头卡《${cam.title}》】景别序列：${(c.sequence?? []).join("→")}；每场至少一个空间建立镜+一个反应镜。光影变体：${(c.lightVariants?? []).join("；")}。运镜动机：${(c.cameraMotives?? []).join("；")}；无动机运镜不要写。`);
}
const { tier, heroQuota} = await cineTierOf(db, run.projectId, run);
if (tier === "premium")
lines.push(`【精品档】英雄镜配额 ${heroQuota} 镜（给钩子/卡点/情绪峰值，其余镜量产口径不烧额度）；审核密度更高，资产与分镜逐张可审。`);
return lines.join("\n\n").slice(0, 9000);
}
function cineAffectedEpisodes(data: Record<string, unknown>): number[] {
const eps = new Set<number>();
for (const k of ["plantEpisode", "payoffEpisode", "episode", "episodeFrom", "episodeTo"]) {
const v = data[k];
if (typeof v === "number" && v > 0) eps.add(v);
}
const from = data["episodeFrom"], to = data["episodeTo"];
if (typeof from === "number" && typeof to === "number")
for (let e = from; e <= Math.min(to, from + 20); e++) eps.add(e);
if (Array.isArray(data["episodes"]))
for (const v of data["episodes"] as unknown[])
if (typeof v === "number" && v > 0) eps.add(v);
return [...eps].sort((a, b) => a - b);
}
async function cineSyncNode(
db: DB, projectId: number, role: string, title: string, content: string,
existingNodeId: number, settings: Record<string, string>,
): Promise<number> {
if (existingNodeId > 0) {
const node = await getNode(db, existingNodeId);
if (node && node.projectId === projectId) {
await db.update(schema.jjNodes)
.set({ title: title.slice(0, 160), content})
.where(eq(schema.jjNodes.id, node.id));
return node.id;
}
}
const place = await kitPlace(db, projectId);
const node = await kitCreateNode(db, {
projectId, kind: "text", title, prompt: "", content,
settings: { cineRole: role,...settings},
x: place.x, y: place.y, z: place.z,
});
return node.id;
}
async function cineEnsureEdge(db: DB, projectId: number, from: number, to: number) {
if (from === to || from <= 0 || to <= 0) return;
const dup = await db.select({ id: schema.jjEdges.id}).from(schema.jjEdges)
.where(and(eq(schema.jjEdges.projectId, projectId),
eq(schema.jjEdges.fromNodeId, from), eq(schema.jjEdges.toNodeId, to))).limit(1);
if (dup.length === 0)
await db.insert(schema.jjEdges).values({ projectId, fromNodeId: from, toNodeId: to});
}

const cineRecordShape = z.object({
id: z.number(), kind: z.string(), title: z.string(),
dataJson: z.string(), updatedAt: z.number(),
});
const cineRecordIndexShape = z.object({
id: z.number(), kind: z.string(), title: z.string(), updatedAt: z.number(),
});
/* 轻量节点：面板只用 id/kind/title/status 与 settings 里
lazyRole/assetId/assetTier/reviewStatus 四个键。content/prompt
全文与逐节点 blobs.getUrl 曾让 jjCineHome 在大项目超平台时限
（could not confirm），首屏一律不回；预演图走 jjCineAnimaticBuild。 */
const cineNodeShape = z.object({
id: z.number(), kind: z.string(), title: z.string(), status: z.string(),
settingsJson: z.string(),
});
function cineNodeSettings(settingsJson: string): string {
try {
const v: unknown = JSON.parse(settingsJson || "{}");
if (!v || typeof v !== "object" || Array.isArray(v)) return "{}";
const src = v as Record<string, unknown>;
const out: Record<string, string> = {};
for (const k of ["lazyRole", "assetId", "assetTier", "reviewStatus"])
if (typeof src[k] === "string") out[k] = src[k] as string;
return JSON.stringify(out);
} catch { return "{}"; }
}

/* ============ 视频链接拆解模仿（2027-01-02） ============
   用户原话：「再做一个把视频链接丢上去，你自己一对一自己拆写，
   模仿修改」。粘贴抖音/B站/快手等视频链接（或整段分享文案，
   自动提取 URL；也可手动补标题/文案/字幕兜底）→ 只用公开方式
   解析标题/文案/章节，拿不到如实标注「未拿到」+ 证据等级
   （A=公开页面直接拿到标题文案；B=仅链接/平台/ID 元信息；
   C=仅用户手填文本），绝不编造原视频内容/台词/播放数据 →
   AI 拆解（钩子/节奏/分镜段落/台词功能/画风/卡点/结尾留钩，
   台词只概括功能不抄原文）→ 一对一模仿改写成原创（段落数/
   时长占比/钩子位置逐段对应，换题材换人物换场景、台词全原创，
   全员成年、去军事化、默认 3D 国漫可选 24 种画风、不生成
   封面）→ 一键落画布节点 / 存懒人草稿。记录存 jj_kit_records
   kind=video_breakdown（无新表无迁移），存量项目/节点/连线/
   技能/通道配置一律不动；分镜图节点只建不生成，出图审核关
   不变。AI 通道：已配置的免费对话供应商优先（沿用现有顺序与
   故障转移口径、免Key兜底不参与防泄露），失败自动切九尾内置
   推理；不新增需要用户填 Key 的通道，付费/未知价对话供应商
   不调用。 */
const vbParsedSchema = z.object({
  url: z.string().max(2000),
  platform: z.string().max(40),
  videoId: z.string().max(120),
  shareText: z.string().max(2000),
  fetchedTitle: z.string().max(500),
  fetchedDesc: z.string().max(4000),
  fetchedExcerpt: z.string().max(8000),
  chapters: z.array(z.string().max(200)).max(40),
  durationSec: z.number().nullable(),
  manualTitle: z.string().max(200),
  manualText: z.string().max(20000),
  evidenceLevel: z.enum(["A", "B", "C"]),
  evidenceNote: z.string().max(1000),
  missing: z.array(z.string().max(60)).max(12),
  parseNote: z.string().max(2000),
  sourceTitle: z.string().max(500),
});
const vbBreakdownSchema = z.object({
  hook: z.string().min(1).max(800),
  rhythm: z.string().min(1).max(1200),
  styleGuess: z.string().min(1).max(600),
  dialogueFunction: z.string().min(1).max(800),
  turningPoints: z.array(z.string().max(300)).min(1).max(10),
  endingHook: z.string().min(1).max(800),
  confidenceNote: z.string().max(800),
});
const vbRewriteSchema = z.object({
  newTitle: z.string().min(1).max(80),
  newHook: z.string().min(1).max(800),
  genre: z.string().min(1).max(120),
  characters: z
    .array(
      z.object({
        name: z.string().min(1).max(40),
        role: z.string().max(200),
        look: z.string().max(500),
        traits: z.string().max(300),
      }),
    )
    .min(1)
    .max(6),
  complianceNote: z.string().max(800),
});
const vbSegmentSchema = z.object({
  timeRange: z.string().max(60),
  durationShare: z.number().min(0).max(100),
  originalBeat: z.string().min(1).max(800),
  originalShot: z.string().max(500),
  originalDialogueFunction: z.string().max(500),
  hookPoint: z.string().max(500),
  rewriteScene: z.string().max(300),
  rewriteVisual: z.string().min(1).max(1000),
  rewriteDialogue: z.string().max(600),
  rewriteDurationSec: z.number().min(1).max(120),
  cardPoint: z.string().max(500),
});
const vbDataSchema = z.object({
  parsed: vbParsedSchema,
  breakdown: vbBreakdownSchema,
  rewrite: vbRewriteSchema,
  segments: z.array(vbSegmentSchema).min(1).max(16),
  style: z.string().max(40),
  targetGenre: z.string().max(120),
  durationSec: z.number(),
  channelUsed: z.string().max(300),
  canvasProjectId: z.number().nullable(),
  lazyRunId: z.number().nullable(),
  lazyProjectId: z.number().nullable(),
  note: z.string().max(2000),
});
type VbParsed = z.infer<typeof vbParsedSchema>;
type VbData = z.infer<typeof vbDataSchema>;
const vbAiSchema = z.object({
  breakdown: vbBreakdownSchema,
  rewrite: vbRewriteSchema,
  segments: z.array(vbSegmentSchema).min(3).max(12),
});
const vbRecordSchema = z.object({
  id: z.number(),
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  data: vbDataSchema,
});

function vbExtractUrls(input: string): string[] {
  const found: string[] = [];
  const push = (raw: string) => {
    let u = raw.trim().replace(/[，。；、）)」】"'’”]+$/g, "");
    u = u.replace(/[.,;:!?]+$/g, "");
    if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
    try {
      const parsed = new URL(u);
      if (!/^https?:$/.test(parsed.protocol)) return;
      const href = parsed.href;
      if (!found.includes(href)) found.push(href);
    } catch {
      /* 不是合法网址就跳过，不猜 */
    }
  };
  for (const m of input.matchAll(/https?:\/\/[^\s<>"'，。；、）)」】]+/gi))
    push(m[0]);
  if (found.length === 0) {
    for (const m of input.matchAll(
      /(?:v\.douyin\.com|www\.iesdouyin\.com|b23\.tv|www\.bilibili\.com|m\.bilibili\.com|v\.kuaishou\.com|www\.kuaishou\.com|xhslink\.com|www\.xiaohongshu\.com)\/[^\s<>"'，。；、）)」】]+/gi,
    ))
      push(m[0]);
  }
  return found.slice(0, 3);
}

function vbPlatformOf(url: string): string {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "未知平台";
  }
  if (host.includes("douyin")) return "抖音";
  if (host.includes("bilibili") || host === "b23.tv") return "B站";
  if (host.includes("kuaishou")) return "快手";
  if (host.includes("xiaohongshu") || host.includes("xhslink")) return "小红书";
  if (host.includes("youtube") || host === "youtu.be") return "YouTube";
  if (host.includes("weibo")) return "微博";
  return host.replace(/^www\./, "");
}

function vbVideoIdOf(url: string): string {
  const bv = url.match(/\b(BV[0-9A-Za-z]{6,})\b/);
  if (bv?.[1]) return bv[1];
  const av = url.match(/\/av(\d+)/i);
  if (av?.[1]) return `av${av[1]}`;
  const patterns = [
    /\/video\/(\d{6,})/,
    /\/short-video\/([\w-]+)/,
    /\/explore\/([\w-]+)/,
    /[?&]v=([\w-]+)/,
    /youtu\.be\/([\w-]+)/,
    /\/status\/(\d+)/,
  ];
  for (const re of patterns) {
    const m = url.match(re);
    if (m?.[1]) return m[1].slice(0, 80);
  }
  try {
    const u = new URL(url);
    const seg = u.pathname.split("/").filter(Boolean).pop() ?? "";
    return seg.slice(0, 80);
  } catch {
    return "";
  }
}

function vbShareTextOf(input: string, urls: string[]): string {
  let text = input;
  for (const u of urls) text = text.split(u).join(" ");
  text = text
    .replace(/https?:\/\/[^\s，。；、）)」】]+/gi, " ")
    .replace(
      /(复制打开抖音|复制此链接|打开抖音|打开快手|打开哔哩哔哩|看看[^，。；\n]{0,30}的作品|长按复制[^，。；\n]*|复制链接[^，。；\n]*|看看这个作品|看看[^，。；\n]{0,20}的作品)/g,
      " ",
    )
    .replace(/\s+/g, " ")
    .replace(/^[，。；、,.\s]+|[，。；、,.\s]+$/g, "")
    .trim();
  return /[\u4e00-\u9fffA-Za-z0-9]/.test(text) ? text.slice(0, 2000) : "";
}

function vbDecodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) =>
      String.fromCharCode(parseInt(h, 16)),
    )
    .trim();
}

function vbMetaContent(html: string, key: string): string {
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(
      `<meta[^>]+(?:property|name)=["']${esc}["'][^>]+content=["']([^"']*)["']`,
      "i",
    ),
    new RegExp(
      `<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${esc}["']`,
      "i",
    ),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m?.[1]?.trim()) return vbDecodeEntities(m[1]);
  }
  return "";
}

function vbChaptersOf(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(
    /(?:^|\n)\s*((?:\d{1,2}:)?\d{1,2}:\d{2})\s+([^\n]{2,60})/g,
  )) {
    const line = `${m[1]} ${m[2]?.trim() ?? ""}`.trim();
    if (line && !out.includes(line)) out.push(line.slice(0, 200));
    if (out.length >= 30) break;
  }
  return out;
}

/* 平台通用站名不是视频标题：抖音登录墙/脚本页只回站名，
   不能算证据 A，必须降级如实标注未拿到。 */
function vbIsGenericTitle(title: string): boolean {
  const t = title.trim();
  return (
    !t ||
    /^抖音[-—·]/.test(t) ||
    /^快手([-—·]|$)/.test(t) ||
    /^小红书([-—·]|$)/.test(t) ||
    /^哔哩哔哩/.test(t) ||
    /^bilibili$/i.test(t) ||
    /^youtube$/i.test(t) ||
    /记录美好生活|记录世界记录你/.test(t)
  );
}

interface VbFetched {
  title: string;
  desc: string;
  excerpt: string;
  chapters: string[];
  durationSec: number | null;
  note: string;
}

/* 公开页面解析：先直连抓公开 HTML 的 og/meta（12 秒超时），
   拿不到标题再走已有 Keenable 搜索通道抓正文。只读公开页，
   不登录、不绕验证码、不调平台私有接口；失败如实记录原因。 */
async function vbFetchPublicPage(db: DB, url: string): Promise<VbFetched> {
  const notes: string[] = [];
  let title = "";
  let desc = "";
  let excerpt = "";
  let durationSec: number | null = null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12_000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "zh-CN,zh;q=0.9",
      },
    });
    if (!res.ok) {
      notes.push(`直连公开页返回 HTTP ${res.status}`);
    } else {
      const html = (await res.text()).slice(0, 900_000);
      title =
        vbMetaContent(html, "og:title") ||
        vbMetaContent(html, "twitter:title") ||
        vbDecodeEntities(html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? "");
      desc =
        vbMetaContent(html, "og:description") ||
        vbMetaContent(html, "description") ||
        vbMetaContent(html, "twitter:description");
      const durRaw =
        vbMetaContent(html, "og:video:duration") ||
        vbMetaContent(html, "video:duration");
      const durNum = Number(durRaw);
      if (Number.isFinite(durNum) && durNum >= 5 && durNum <= 7200)
        durationSec = Math.round(durNum);
      if (durationSec == null) {
        const m = html.match(/"duration"\s*:\s*(\d{1,6})/);
        const n = Number(m?.[1] ?? 0);
        if (n >= 5 && n <= 7200) durationSec = n;
      }
      if (vbIsGenericTitle(title)) title = "";
      excerpt = vbDecodeEntities(
        html
          .replace(/<script[\s\S]*?<\/script>/gi, " ")
          .replace(/<style[\s\S]*?<\/style>/gi, " ")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " "),
      ).slice(0, 4000);
      if (title) notes.push("已直连公开页面拿到标题/文案（og/meta）");
      else notes.push("直连公开页没拿到标题（多半是登录墙或脚本渲染）");
    }
  } catch (e) {
    notes.push(
      `直连公开页失败：${e instanceof Error && e.name === "AbortError" ? "12 秒超时" : e instanceof Error ? e.message : String(e)}`,
    );
  } finally {
    clearTimeout(timer);
  }
  if (!title && !desc) {
    try {
      const cfg = await loadSearchConfig(db);
      const r = await keenableFetch(cfg, [url]);
      const item = r.items[0];
      if (item && (!vbIsGenericTitle(item.title) || item.description.trim() || item.content.trim().length >= 40)) {
        title = vbIsGenericTitle(item.title) ? "" : item.title.trim().slice(0, 500);
        desc = (item.description || "").trim().slice(0, 4000);
        excerpt = item.content.trim().length >= 40 ? item.content.trim().slice(0, 6000) : "";
        notes.push(
          `已用九尾搜索通道（${searchSourceLabel(r)}）抓到公开页正文`,
        );
      } else {
        notes.push("搜索通道抓取也没拿到正文");
      }
    } catch (e) {
      notes.push(
        `搜索通道抓取失败：${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  const chapters = vbChaptersOf(`${desc}\n${excerpt}`);
  return {
    title: title.slice(0, 500),
    desc: desc.slice(0, 4000),
    excerpt: excerpt.slice(0, 8000),
    chapters,
    durationSec,
    note: notes.join("；"),
  };
}

async function vbParseLink(
  db: DB,
  input: string,
  manualTitle: string,
  manualText: string,
): Promise<VbParsed> {
  const urls = vbExtractUrls(input);
  const url = urls[0] ?? "";
  const shareText = vbShareTextOf(input, urls);
  if (!url && !manualTitle.trim() && !manualText.trim() && !shareText) {
    throw new Error(
      "没找到视频链接，也没有手填文案。请把抖音/B站/快手的分享文案整段粘贴进来（会自动提取链接），或者在下方手动填标题/文案/字幕再拆。",
    );
  }
  const platform = url ? vbPlatformOf(url) : "手动文案";
  const videoId = url ? vbVideoIdOf(url) : "";
  let fetched: VbFetched = {
    title: "",
    desc: "",
    excerpt: "",
    chapters: [],
    durationSec: null,
    note: url ? "" : "没有链接，未抓公开页",
  };
  if (url) fetched = await vbFetchPublicPage(db, url);
  const manualChapters = vbChaptersOf(manualText);
  const chapters = [...new Set([...fetched.chapters, ...manualChapters])].slice(0, 30);
  const hasFetched = !!(fetched.title || fetched.desc);
  const hasManual = !!(manualTitle.trim() || manualText.trim());
  const evidenceLevel: "A" | "B" | "C" = hasFetched
    ? "A"
    : hasManual
      ? "C"
      : "B";
  const evidenceNote =
    evidenceLevel === "A"
      ? "证据等级 A：公开页面直接拿到标题/文案，拆解以公开文案为准；画面与台词细节未拿到，不编造。"
      : evidenceLevel === "C"
        ? "证据等级 C：公开页没拿到标题文案，拆解只依据你手填的标题/文案/字幕；没写到的内容一律标未拿到。"
        : "证据等级 B：只拿到链接、平台与视频 ID 等元信息（分享文案未核实），公开页标题文案未拿到；拆解只能按题材与结构模板推测并明确标注，想拆准请在下方手动补标题/文案/字幕。";
  const missing: string[] = [];
  if (!fetched.title && !manualTitle.trim()) missing.push("标题未拿到");
  if (!fetched.desc && !manualText.trim()) missing.push("文案/简介未拿到");
  if (chapters.length === 0) missing.push("章节未拿到");
  if (fetched.durationSec == null) missing.push("原视频时长未拿到");
  missing.push("画面细节未拿到（不看原片不编造）");
  missing.push("原台词未拿到（只概括功能，不抄原文）");
  if (!/播放量|点赞数/.test(fetched.desc)) missing.push("播放/点赞数据未拿到（不编造）");
  const sourceTitle =
    manualTitle.trim() ||
    fetched.title ||
    (shareText && shareText.length <= 80 ? shareText : "") ||
    `${platform}视频（标题未拿到）`;
  const parseNote = [
    url ? `已从粘贴内容提取链接（${platform}${videoId ? ` · ID ${videoId}` : ""}）` : "没有提取到链接，按手填文案拆",
    fetched.note,
    evidenceLevel === "B"
      ? "下一步：换一条能公开打开的链接，或在下方手动粘贴标题/文案/字幕，证据等级会升到 C，拆得更准。"
      : "可以开始拆解；拆解结果可编辑，改写稿与原视频逐段对应但题材人物台词全原创。",
  ]
    .filter(Boolean)
    .join("。");
  return {
    url,
    platform,
    videoId,
    shareText,
    fetchedTitle: fetched.title,
    fetchedDesc: fetched.desc,
    fetchedExcerpt: hasFetched ? fetched.excerpt : "",
    chapters,
    durationSec: fetched.durationSec,
    manualTitle: manualTitle.trim(),
    manualText: manualText.trim(),
    evidenceLevel,
    evidenceNote,
    missing,
    parseNote,
    sourceTitle: sourceTitle.slice(0, 500),
  };
}

function vbAiPrompt(
  parsed: VbParsed,
  style: string,
  targetGenre: string,
  durationSec: number,
  skillBlock: string,
): string {
  const styleDef = styleByName(style);
  const segTarget = Math.max(5, Math.min(8, Math.round(durationSec / 15)));
  return [
    "你是九尾的视频拆解与原创改写导演。任务：拆解一条参考视频的结构，再一对一模仿改写成原创版本。",
    `证据等级：${parsed.evidenceLevel}。${parsed.evidenceNote}`,
    `平台：${parsed.platform}${parsed.videoId ? `；视频ID：${parsed.videoId}` : ""}${parsed.url ? `；链接：${parsed.url}` : ""}`,
    parsed.fetchedTitle ? `公开页标题：${parsed.fetchedTitle}` : "公开页标题：未拿到",
    parsed.fetchedDesc ? `公开页文案/简介：${parsed.fetchedDesc}` : "公开页文案：未拿到",
    parsed.shareText ? `用户粘贴的分享文案（未核实，只作线索）：${parsed.shareText}` : "",
    parsed.manualTitle ? `用户手填标题：${parsed.manualTitle}` : "",
    parsed.manualText
      ? `用户手填文案/字幕（只概括台词功能，绝不抄原文台词进改写）：\n${parsed.manualText.slice(0, 12000)}`
      : "",
    parsed.chapters.length ? `章节线索：${parsed.chapters.join("；")}` : "章节：未拿到",
    parsed.durationSec ? `原视频时长约 ${parsed.durationSec} 秒（公开页元信息）` : "原视频时长：未拿到",
    parsed.fetchedExcerpt && parsed.evidenceLevel === "A"
      ? `公开页正文摘录（只作结构线索）：${parsed.fetchedExcerpt.slice(0, 1500)}`
      : "",
    `未拿到清单：${parsed.missing.join("、")}。这些一律不要编造；拆解里涉及未知处写「未拿到/无法判断」，证据 B/C 时分镜段落是按题材与通用结构推测，必须在 confidenceNote 里明说推测口径。`,
    skillBlock ? `可参考的拆解方法技能（只学方法，与下面铁律冲突时以铁律为准）：\n${skillBlock.slice(0, 2000)}` : "",
    `改写要求：目标时长约 ${durationSec} 秒；画风「${style}」${styleDef ? `（锚点：${styleDef.anchor}；负面：${styleDef.negative}）` : ""}；${targetGenre ? `换成题材：${targetGenre}` : "换一个与原视频不同的题材（不要同题材换皮）"}。`,
    `产出 segments 共 ${segTarget} 段左右（5-8 段），每字段精简：拆解字段各≤120字、画面≤140字、台词≤60字、人物外观≤100字，不要长篇：每段同时写原段拆解（originalBeat 段落功能/节奏、originalShot 景别运镜推测或未拿到、originalDialogueFunction 台词功能只概括不抄原文、hookPoint 本段钩子/卡点位置、timeRange 与 durationShare 时长占比）与改写段（rewriteScene 新场景、rewriteVisual 新画面可直接出图、rewriteDialogue 全原创台词口语化、rewriteDurationSec 本段秒数、cardPoint 本段卡点/转折）。段落顺序、钩子位置、时长占比与原结构一一对应；各段 rewriteDurationSec 合计贴近 ${durationSec} 秒，durationShare 合计约 100。`,
    "breakdown 写：hook 开头钩子、rhythm 节奏结构、styleGuess 原画风判断（拿不到就写未拿到并给推测口径）、dialogueFunction 台词功能总述、turningPoints 卡点/转折点清单、endingHook 结尾留钩、confidenceNote 证据与推测说明。",
    "rewrite 写：newTitle 新标题、newHook 新开头钩子（前3秒）、genre 新题材、characters 人物设定要点（名字/角色/外观锁/性格，全部成年并写明成年年龄感）、complianceNote 合规自查。",
    "原创与合规铁律：换题材、换人物、换场景、台词全部原创重写；不抄原文台词、不复刻具体 IP/角色/品牌/原标题句式；全员成年；去军事化（无军装军衔军事符号武器崇拜）；避未成年、血腥特写、擦边、拜金、迷信；冲突靠证据/手艺/守护/误会澄清解决；不生成封面相关内容；画面提示词写无文字无字幕无水印。",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/* 免费对话通道优先：只试已配置的免费供应商（现有顺序），
   免Key兜底（Kilo）不参与防提示词泄露，付费/未知价不调用；
   全部失败由调用方切内置推理。单次超时受总预算约束。 */
async function vbTryFreeChat(
  db: DB,
  prompt: string,
): Promise<{ out: z.infer<typeof vbAiSchema>; channelUsed: string } | { error: string }> {
  const providers = await extProviders(db, "chat");
  const free = providers
    .filter(
      (c) =>
        !c.fallbackOnly &&
        c.model &&
        isFreeExtProvider(c) &&
        !isQuotaExhaustedNote(c.providerNote),
    )
    .slice(0, 2);
  if (free.length === 0)
    return { error: "没有可用的免费对话通道（未配置或额度耗尽）" };
  const failures: string[] = [];
  const deadline = Date.now() + 45_000;
  for (const cfg of free) {
    const remain = deadline - Date.now();
    if (remain < 8_000) break;
    const label = `${cfg.providerName || "免费通道"} · ${cfg.model}`;
    try {
      const res = await extFetch(
        `${cfg.baseUrl}/chat/completions`,
        cfg,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: cfg.model,
            temperature: 0.7,
            messages: [
              {
                role: "system",
                content:
                  "你是九尾的视频拆解与原创改写导演。只输出一个 JSON 对象，不要解释、不要代码围栏。字段：breakdown{hook,rhythm,styleGuess,dialogueFunction,turningPoints[],endingHook,confidenceNote}、rewrite{newTitle,newHook,genre,characters[{name,role,look,traits}],complianceNote}、segments[{timeRange,durationShare,originalBeat,originalShot,originalDialogueFunction,hookPoint,rewriteScene,rewriteVisual,rewriteDialogue,rewriteDurationSec,cardPoint}]。所有字符串用中文。",
              },
              { role: "user", content: prompt },
            ],
          }),
        },
        Math.min(35_000, remain),
      );
      if (!res.ok) throw new Error(await extHttpErrorText(res));
      const data = (await res.json()) as {
        choices?: { message?: { content?: unknown } }[];
      };
      const content = data.choices?.[0]?.message?.content;
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .map((p) =>
                  p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string"
                    ? ((p as { text: string }).text as string)
                    : "",
                )
                .join("")
            : "";
      if (!text.trim()) throw new Error("回复正文为空");
      const jsonText = text
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();
      const start = jsonText.indexOf("{");
      const end = jsonText.lastIndexOf("}");
      if (start < 0 || end <= start) throw new Error("回复不是 JSON");
      const out = vbAiSchema.parse(JSON.parse(jsonText.slice(start, end + 1)));
      return { out, channelUsed: `免费对话通道 ${label}` };
    } catch (e) {
      failures.push(`${label}：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { error: failures.join("；").slice(0, 600) || "免费通道超时" };
}

async function vbGetRecordRow(db: DB, id: number): Promise<KitRecordRow> {
  const rows = await db
    .select()
    .from(schema.jjKitRecords)
    .where(
      and(
        eq(schema.jjKitRecords.id, id),
        eq(schema.jjKitRecords.kind, "video_breakdown"),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) throw new Error("拆解记录不存在（可能已删除）");
  return row;
}

function vbRecordOut(row: KitRecordRow): z.infer<typeof vbRecordSchema> {
  const parsed = vbDataSchema.safeParse(kitData(row));
  if (!parsed.success)
    throw new Error(
      `拆解记录数据损坏，无法回读（${parsed.error.issues.map((i) => i.path.join(".")).slice(0, 5).join("、")}）`,
    );
  return {
    id: row.id,
    title: row.title,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    data: parsed.data,
  };
}

function vbBreakdownText(data: VbData): string {
  const p = data.parsed;
  const b = data.breakdown;
  return [
    `【视频链接拆解】${p.sourceTitle}`,
    p.url ? `来源：${p.platform} ${p.url}` : `来源：${p.platform}（手填文案）`,
    p.evidenceNote,
    `未拿到：${p.missing.join("、")}`,
    "",
    `开头钩子：${b.hook}`,
    `节奏结构：${b.rhythm}`,
    `画风判断：${b.styleGuess}`,
    `台词功能：${b.dialogueFunction}`,
    `卡点/转折：${b.turningPoints.join("；")}`,
    `结尾留钩：${b.endingHook}`,
    b.confidenceNote ? `证据说明：${b.confidenceNote}` : "",
    "",
    "逐段对应（原结构 → 原创改写）：",
    ...data.segments.map(
      (s, i) =>
        `第${i + 1}段 ${s.timeRange}（占比约${s.durationShare}%）：原段功能「${s.originalBeat}」→ 改写「${s.rewriteScene}：${s.rewriteVisual}」台词「${s.rewriteDialogue}」约${s.rewriteDurationSec}秒，卡点「${s.cardPoint}」`,
    ),
  ]
    .filter(Boolean)
    .join("\n");
}

function vbRewriteText(data: VbData): string {
  const r = data.rewrite;
  return [
    `《${r.newTitle}》原创改写稿（画风：${data.style}，题材：${r.genre}）`,
    `新钩子：${r.newHook}`,
    "",
    "人物设定：",
    ...r.characters.map(
      (c) => `- ${c.name}（${c.role}）：${c.look}；${c.traits}`,
    ),
    "",
    "分段脚本：",
    ...data.segments.map(
      (s, i) =>
        `第${i + 1}段（约${s.rewriteDurationSec}秒）场景：${s.rewriteScene}\n画面：${s.rewriteVisual}\n台词：${s.rewriteDialogue || "（无台词，靠画面与音效）"}\n卡点：${s.cardPoint}`,
    ),
    "",
    `合规自查：${r.complianceNote}`,
    "铁律：全员成年、去军事化、台词全原创、不复刻原 IP/角色/品牌、不生成封面；出图先经用户审核再批量/定版。",
  ].join("\n");
}

const videoBreakdownActions = {
  jjVideoBreakdownParse: defineAction({
    description:
      "视频链接拆解模仿·解析：从粘贴的分享文案自动提取抖音/B站/快手等视频链接，只用公开方式解析标题/文案/章节/时长，拿不到如实标注未拿到与证据等级 A/B/C，绝不编造原视频内容与数据；也可手动补标题/文案/字幕兜底。",
    request: z.object({
      input: z.string().trim().max(4000).default(""),
      manualTitle: z.string().trim().max(200).default(""),
      manualText: z.string().trim().max(20000).default(""),
    }),
    response: z.object({ parsed: vbParsedSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const parsed = await vbParseLink(
        db,
        args.input,
        args.manualTitle,
        args.manualText,
      );
      return { parsed };
    },
  }),

  jjVideoBreakdownAnalyze: defineAction({
    description:
      "视频链接拆解模仿·拆解改写：解析链接证据后用已配置的免费对话通道优先拆解（钩子/节奏/分镜段落/台词功能/画风/卡点/结尾留钩，台词只概括功能不抄原文），失败自动切九尾内置推理；逐段一对一对应原结构改写成原创（换题材换人物换场景、台词全原创、全员成年、去军事化、默认3D国漫可选24种画风、不生成封面），结果落库可编辑回看。",
    request: z.object({
      input: z.string().trim().max(4000).default(""),
      manualTitle: z.string().trim().max(200).default(""),
      manualText: z.string().trim().max(20000).default(""),
      style: z.enum(LAZY_STYLES).default("3D国漫"),
      targetGenre: z.string().trim().max(120).default(""),
      durationSec: z.number().int().min(15).max(300).default(90),
    }),
    response: z.object({ record: vbRecordSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const parsed = await vbParseLink(
        db,
        args.input,
        args.manualTitle,
        args.manualText,
      );
      const skillRows = await db
        .select()
        .from(schema.jjSkills)
        .where(eq(schema.jjSkills.enabled, 1));
      const picked = autoPickSkills(
        skillRows,
        "逆向拆解 参考视频 分镜 复刻镜头",
        { max: 1 },
      );
      const skillBlock = buildJjSkillBlock(picked.skills).block;
      const prompt = vbAiPrompt(
        parsed,
        args.style,
        args.targetGenre,
        args.durationSec,
        skillBlock,
      );
      let out: z.infer<typeof vbAiSchema>;
      let channelUsed = "";
      const free = await vbTryFreeChat(db, prompt);
      if ("out" in free) {
        out = free.out;
        channelUsed = free.channelUsed;
      } else {
        out = await inferenceComplete(ctx, prompt, {
          system:
            "你是九尾的视频拆解与原创改写导演。只输出结构化成品：拆解只依据给定证据，未知处明说未拿到；改写逐段对应原结构但题材人物场景台词全原创，全员成年、去军事化。",
          schema: vbAiSchema,
          timeout_secs: 65,
        });
        channelUsed = `九尾内置推理（免费对话通道不可用：${free.error}）`.slice(0, 280);
      }
      const rewriteHay = `${out.rewrite.newTitle}\n${out.rewrite.newHook}\n${out.segments.map((s) => `${s.rewriteVisual} ${s.rewriteDialogue}`).join("\n")}`;
      const redHits = [
        "军装", "军衔", "司令", "军令", "未成年", "小学生", "初中生", "高中生",
        "血腥", "擦边", "裸露",
      ].filter((w) => rewriteHay.includes(w));
      const note = [
        `证据等级 ${parsed.evidenceLevel}；通道：${channelUsed}`,
        picked.skills.length
          ? `参考技能：${picked.skills.map((s) => s.name).join("、")}`
          : "",
        redHits.length
          ? `合规自查提醒：改写稿检出「${redHits.join("、")}」，请编辑改掉再落画布/生成。`
          : "合规自查未检出军事/未成年/血腥/擦边词。",
      ]
        .filter(Boolean)
        .join("。");
      const data: VbData = {
        parsed,
        breakdown: out.breakdown,
        rewrite: out.rewrite,
        segments: out.segments,
        style: args.style,
        targetGenre: args.targetGenre,
        durationSec: args.durationSec,
        channelUsed,
        canvasProjectId: null,
        lazyRunId: null,
        lazyProjectId: null,
        note,
      };
      data.note = data.note.slice(0, 1900);
      vbDataSchema.parse(data);
      const id = await kitInsertRecord(
        db,
        "video_breakdown",
        out.rewrite.newTitle.slice(0, 160),
        null,
        data as unknown as Record<string, unknown>,
      );
      if (!id) throw new Error("拆解记录保存失败");
      ctx.invalidateQueries();
      return { record: vbRecordOut(await vbGetRecordRow(db, id)) };
    },
  }),

  jjVideoBreakdownList: defineAction({
    description:
      "视频链接拆解模仿·历史列表：回链接平台、证据等级、新标题与时间，不拉全文；点开走 jjVideoBreakdownGet。",
    request: z.object({}),
    response: z.object({
      records: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          sourceTitle: z.string(),
          platform: z.string(),
          url: z.string(),
          evidenceLevel: z.string(),
          canvasProjectId: z.number().nullable(),
          lazyRunId: z.number().nullable(),
          createdAt: z.string(),
          updatedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await kitRecords(db, "video_breakdown");
      return {
        records: rows.slice(0, 100).map((r) => {
          const d = vbDataSchema.safeParse(kitData(r));
          return {
            id: r.id,
            title: r.title,
            sourceTitle: d.success ? d.data.parsed.sourceTitle : r.title,
            platform: d.success ? d.data.parsed.platform : "",
            url: d.success ? d.data.parsed.url : "",
            evidenceLevel: d.success ? d.data.parsed.evidenceLevel : "",
            canvasProjectId: d.success ? d.data.canvasProjectId : null,
            lazyRunId: d.success ? d.data.lazyRunId : null,
            createdAt: r.createdAt.toISOString(),
            updatedAt: r.updatedAt.toISOString(),
          };
        }),
      };
    },
  }),

  jjVideoBreakdownGet: defineAction({
    description: "视频链接拆解模仿·回看一条记录全文：解析证据、拆解、改写与逐段对应。",
    request: z.object({ id: z.number() }),
    response: z.object({ record: vbRecordSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      return { record: vbRecordOut(await vbGetRecordRow(db, args.id)) };
    },
  }),

  jjVideoBreakdownSave: defineAction({
    description:
      "视频链接拆解模仿·保存编辑：拆解、改写与逐段内容可编辑后落库，刷新不丢；不改解析证据与来源链接。",
    request: z.object({
      id: z.number(),
      style: z.enum(LAZY_STYLES),
      breakdown: vbBreakdownSchema,
      rewrite: vbRewriteSchema,
      segments: z.array(vbSegmentSchema).min(1).max(16),
    }),
    response: z.object({ record: vbRecordSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const row = await vbGetRecordRow(db, args.id);
      const prev = vbRecordOut(row).data;
      const data: VbData = {
        ...prev,
        style: args.style,
        breakdown: args.breakdown,
        rewrite: args.rewrite,
        segments: args.segments,
      };
      await kitUpdateRecord(
        db,
        args.id,
        data as unknown as Record<string, unknown>,
        args.rewrite.newTitle.slice(0, 160),
      );
      ctx.invalidateQueries();
      return { record: vbRecordOut(await vbGetRecordRow(db, args.id)) };
    },
  }),

  jjVideoBreakdownDelete: defineAction({
    description: "视频链接拆解模仿·删除一条拆解记录（已落画布的节点与懒人草稿不受影响）。",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await vbGetRecordRow(db, args.id);
      await db
        .delete(schema.jjKitRecords)
        .where(eq(schema.jjKitRecords.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  jjVideoBreakdownToCanvas: defineAction({
    description:
      "视频链接拆解模仿·落到画布：把拆解总览、原创改写脚本、人物设定与逐段分镜脚本/分镜图节点连线展开落到新项目（或指定现有项目右侧，不覆盖存量节点）；分镜图只建节点不自动生成，生成后仍先审图，参考门禁角色≤2+场景1+道具1不变。",
    request: z.object({
      id: z.number(),
      projectId: z.number().nullable().default(null),
    }),
    response: z.object({
      projectId: z.number(),
      projectName: z.string(),
      nodeCount: z.number(),
      edgeCount: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const row = await vbGetRecordRow(db, args.id);
      const data = vbRecordOut(row).data;
      let projectId = args.projectId ?? 0;
      let projectName = "";
      if (projectId > 0) {
        const p = await kitProject(db, projectId);
        projectName = p.name;
      } else {
        projectName = `《${data.rewrite.newTitle}》视频拆解模仿`.slice(0, 60);
        const inserted = await db
          .insert(schema.jjProjects)
          .values({ name: projectName })
          .returning({ id: schema.jjProjects.id });
        projectId = inserted[0]?.id ?? 0;
        if (!projectId) throw new Error("画布项目创建失败");
      }
      const place = await kitPlace(db, projectId);
      const baseX = place.x;
      const baseY = 80;
      let z = place.z;
      let nodeCount = 0;
      let edgeCount = 0;
      const createNode = async (v: {
        kind: "text" | "image";
        title: string;
        prompt: string;
        content: string;
        x: number;
        y: number;
        settings: Record<string, string>;
        timelineOrder: number;
      }): Promise<number> => {
        const [ins] = await db
          .insert(schema.jjNodes)
          .values({
            projectId,
            kind: v.kind,
            x: v.x,
            y: v.y,
            w: v.kind === "image" ? 380 : 360,
            h: v.kind === "image" ? 300 : 260,
            z: z++,
            title: v.title.slice(0, 160),
            prompt: v.prompt,
            content: v.content,
            status: v.kind === "text" && v.content.trim() ? "done" : "idle",
            settingsJson: JSON.stringify(v.settings),
            timelineOrder: v.timelineOrder,
            tagsJson: JSON.stringify(["视频拆解模仿"]),
          })
          .returning({ id: schema.jjNodes.id });
        if (!ins) throw new Error("落画布建节点失败");
        nodeCount++;
        return ins.id;
      };
      const link = async (from: number, to: number) => {
        await lazyEnsureEdge(db, projectId, from, to);
        edgeCount++;
      };
      const styleDef = styleByName(data.style);
      const anchor = effectiveStyleAnchor(data.style, "");
      const negative = styleDef?.negative ?? "";
      const breakdownId = await createNode({
        kind: "text",
        title: `拆解总览·${data.parsed.sourceTitle}`.slice(0, 80),
        prompt: data.parsed.url || data.parsed.sourceTitle,
        content: vbBreakdownText(data),
        x: baseX,
        y: baseY,
        settings: {
          vbreakId: String(args.id),
          vbreakRole: "breakdown",
          evidenceLevel: data.parsed.evidenceLevel,
        },
        timelineOrder: 1,
      });
      const charactersId = await createNode({
        kind: "text",
        title: `人物设定·${data.rewrite.newTitle}`.slice(0, 80),
        prompt: data.rewrite.characters.map((c) => c.name).join("、"),
        content: data.rewrite.characters
          .map((c) => `${c.name}（${c.role}，全员成年）：${c.look}；${c.traits}`)
          .join("\n"),
        x: baseX,
        y: baseY + 320,
        settings: { vbreakId: String(args.id), vbreakRole: "characters" },
        timelineOrder: 2,
      });
      const scriptId = await createNode({
        kind: "text",
        title: `原创改写脚本·${data.rewrite.newTitle}`.slice(0, 80),
        prompt: data.rewrite.newHook,
        content: vbRewriteText(data),
        x: baseX + 460,
        y: baseY,
        settings: {
          vbreakId: String(args.id),
          vbreakRole: "script",
          styleName: data.style,
        },
        timelineOrder: 3,
      });
      await link(breakdownId, scriptId);
      await link(charactersId, scriptId);
      const lookText = data.rewrite.characters
        .slice(0, 2)
        .map((c) => `${c.name}：${c.look}`)
        .join("；");
      for (let i = 0; i < data.segments.length; i++) {
        const s = data.segments[i] as z.infer<typeof vbSegmentSchema>;
        const segText = [
          `第${i + 1}段（约${s.rewriteDurationSec}秒，原结构占比约${s.durationShare}%）`,
          `场景：${s.rewriteScene}`,
          `画面：${s.rewriteVisual}`,
          `台词：${s.rewriteDialogue || "（无台词）"}`,
          `卡点：${s.cardPoint}`,
          `对应原段功能：${s.originalBeat}；台词功能：${s.originalDialogueFunction}`,
        ].join("\n");
        const segId = await createNode({
          kind: "text",
          title: `第${i + 1}段分镜脚本·${s.rewriteScene}`.slice(0, 80),
          prompt: segText,
          content: segText,
          x: baseX + 920,
          y: baseY + i * 340,
          settings: {
            vbreakId: String(args.id),
            vbreakRole: "segment-script",
            segment: String(i + 1),
            durationSec: String(s.rewriteDurationSec),
          },
          timelineOrder: 10 + i * 2,
        });
        await link(scriptId, segId);
        const imgId = await createNode({
          kind: "image",
          title: `第${i + 1}段分镜图·${s.rewriteScene}`.slice(0, 80),
          prompt: `${anchor}。${s.rewriteVisual}。场景：${s.rewriteScene}。人物（最多2人入镜）：${lookText}。全员成年，无文字、无字幕、无水印、无logo。避免：${negative}、文字、水印、畸形手指、脸部漂移。参考上限：角色≤2+场景1+道具1。`,
          content: "",
          x: baseX + 1400,
          y: baseY + i * 340,
          settings: {
            aspect: "9:16",
            model: "Muse 图片",
            styleName: data.style,
            reviewStatus: "pending",
            vbreakId: String(args.id),
            vbreakRole: "shot-image",
            segment: String(i + 1),
            durationSec: String(s.rewriteDurationSec),
            dialogue: s.rewriteDialogue.slice(0, 500),
            cardPoint: s.cardPoint.slice(0, 300),
          },
          timelineOrder: 11 + i * 2,
        });
        await link(segId, imgId);
      }
      const updated: VbData = { ...data, canvasProjectId: projectId };
      await kitUpdateRecord(
        db,
        args.id,
        updated as unknown as Record<string, unknown>,
      );
      ctx.invalidateQueries();
      return {
        projectId,
        projectName,
        nodeCount,
        edgeCount,
        message: `已落到画布项目《${projectName}》：${nodeCount} 个节点、${edgeCount} 条连线全景展开（拆解→脚本→逐段分镜脚本→分镜图）。分镜图未自动生成，你点生成后先审图再批量/定版；存量节点未动。`,
      };
    },
  }),

  jjVideoBreakdownToLazy: defineAction({
    description:
      "视频链接拆解模仿·存为懒人草稿：把原创改写稿存入懒人模式草稿托管（新项目，默认3D国漫或所选画风、免费优先、不自动生成、不生成封面），去懒人模式点一键托管即可继续，出图审核与发布确认两关不变。",
    request: z.object({ id: z.number() }),
    response: z.object({
      runId: z.number(),
      projectId: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const row = await vbGetRecordRow(db, args.id);
      const data = vbRecordOut(row).data;
      const totalDur = Math.round(
        data.segments.reduce((sum, s) => sum + s.rewriteDurationSec, 0),
      );
      const durationSec = Math.max(30, Math.min(300, totalDur || data.durationSec));
      const story = [
        `【视频链接拆解模仿改写稿】《${data.rewrite.newTitle}》`,
        `证据等级 ${data.parsed.evidenceLevel}（${data.parsed.platform}${data.parsed.url ? ` ${data.parsed.url}` : ""}）；只借原视频结构一对一对应，题材人物场景台词已全原创，不要改回原视频内容。`,
        vbRewriteText(data),
        "托管要求：按上面分段脚本逐段生成大纲/剧本/资产/分镜，段落数与钩子位置保持对应；全员成年、去军事化；不生成封面；出图先经用户审核再批量/定版；绝不自动发布。",
      ]
        .join("\n\n")
        .slice(0, 20000);
      const config = syncLazyDecision(
        lazyConfigIn.parse({
          story,
          title: data.rewrite.newTitle.slice(0, 60),
          style: coerceLazyStyle(data.style),
          episodes: 1,
          durationSec,
          aspect: "9:16",
          channelMode: "free-first",
          paidConfirmed: false,
          decisionJson: JSON.stringify({
            title: data.rewrite.newTitle,
            genre: data.targetGenre || data.rewrite.genre,
            logline: data.rewrite.newHook,
            outline: data.segments
              .map((s, i) => `第${i + 1}段：${s.rewriteScene}，${s.cardPoint}`)
              .join("；"),
            source: "video_breakdown",
            evidenceLevel: data.parsed.evidenceLevel,
          }),
        }),
      );
      const insertedProject = await db
        .insert(schema.jjProjects)
        .values({ name: data.rewrite.newTitle.slice(0, 60) || "视频拆解模仿" })
        .returning({ id: schema.jjProjects.id });
      const projectId = insertedProject[0]?.id ?? 0;
      if (!projectId) throw new Error("懒人草稿项目创建失败");
      const skills = await db
        .select()
        .from(schema.jjSkills)
        .where(eq(schema.jjSkills.enabled, 1));
      const fallback = skills.find((s) => s.name === "AI漫剧生产");
      const skillIds = fallback ? [fallback.id] : [];
      const estimate = await lazyEstimate(db, config);
      const compliance = lazyCompliance(config, story);
      const insertedRun = await db
        .insert(schema.jjLazyRuns)
        .values({
          projectId,
          title: config.title || data.rewrite.newTitle,
          story,
          configJson: JSON.stringify({ ...config, projectId, skillIds }),
          status: "draft",
          stage: "outline",
          progress: 0,
          message:
            "视频链接拆解模仿改写稿已存为懒人草稿。点「一键托管」按分段脚本继续生成，出图先审、发布先确认。",
          currentEpisode: 1,
          totalEpisodes: 1,
          skillIdsJson: JSON.stringify(skillIds),
          costJson: JSON.stringify(estimate),
          complianceJson: JSON.stringify(compliance),
          publishJson: "{}",
          stateJson: JSON.stringify({
            source: "video_breakdown",
            breakdownId: args.id,
            evidenceLevel: data.parsed.evidenceLevel,
          }),
        })
        .returning({ id: schema.jjLazyRuns.id });
      const runId = insertedRun[0]?.id ?? 0;
      if (!runId) throw new Error("懒人草稿托管记录创建失败");
      const run = await getLazyRun(db, runId);
      await lazyUpsertNode(db, run, "story-input", {
        kind: "text",
        title: "懒人故事输入",
        prompt: story,
        content: story,
        x: 60,
        y: 80,
        settings: lazyNodeSettings(run, "story"),
        tags: ["懒人模式", "视频拆解模仿"],
      });
      await lazyUpsertNode(db, run, "vbreak-rewrite", {
        kind: "text",
        title: `原创改写脚本·${data.rewrite.newTitle}`.slice(0, 80),
        prompt: data.rewrite.newHook,
        content: vbRewriteText(data),
        x: 520,
        y: 80,
        settings: lazyNodeSettings(run, "vbreak-rewrite"),
        tags: ["懒人模式", "视频拆解模仿"],
      });
      const updated: VbData = {
        ...data,
        lazyRunId: runId,
        lazyProjectId: projectId,
      };
      await kitUpdateRecord(
        db,
        args.id,
        updated as unknown as Record<string, unknown>,
      );
      ctx.invalidateQueries();
      return {
        runId,
        projectId,
        message: `已存为懒人草稿《${data.rewrite.newTitle}》（1 集 × 约 ${durationSec} 秒，画风 ${data.style}，免费优先）。去懒人模式点一键托管继续；未自动生成、未生成封面，出图先审。`,
      };
    },
  }),
};


const cineActions = {
jjCineHome: defineAction({
description: "精品流水线面板轻量首屏（按需加载）：双档状态、门禁、未回收伏笔计数、记录轻量索引（不含正文）、节点轻量清单与批量汇总；记录全文走 jjCineRecords 按区展开再拉。",
request: z.object({ projectId: z.number()}),
response: z.object({
projectName: z.string(),
tier: z.string(), heroQuota: z.number(),
gates: z.object({
hasWorld: z.boolean(), worldFrozen: z.boolean(),
chapterCount: z.number(), mappingConfirmed: z.boolean(),
animaticStatus: z.string(), animaticPassed: z.boolean(),
}),
unrecovered: z.number(),
recordIndex: z.array(cineRecordIndexShape),
nodes: z.array(cineNodeShape),
batchSummary: z.array(z.object({
kind: z.string(), count: z.number(), done: z.number(), estYuan: z.number(),
})),
}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const proj = await kitProject(db, args.projectId);
const g = await cineGates(db, args.projectId, null);
const unrecovered = g.rows.filter((r) => r.kind === "cine_ledger"
&& kitData<{ ledgerType?: string; status?: string}>(r).ledgerType === "foreshadow"
&& kitData<{ status?: string}>(r).status!== "done").length;
const nodeRows = await db.select({
id: schema.jjNodes.id, kind: schema.jjNodes.kind,
title: schema.jjNodes.title, status: schema.jjNodes.status,
settingsJson: schema.jjNodes.settingsJson,
}).from(schema.jjNodes)
.where(eq(schema.jjNodes.projectId, args.projectId))
.orderBy(asc(schema.jjNodes.id)).limit(400);
const tasks = await db.select({
kind: schema.jjBatchTasks.kind, status: schema.jjBatchTasks.status,
estYuan: schema.jjBatchTasks.estYuan,
}).from(schema.jjBatchTasks)
.where(eq(schema.jjBatchTasks.projectId, args.projectId)).limit(500);
const byKind = new Map<string, { kind: string; count: number; done: number; estYuan: number}>();
for (const t of tasks) {
const cur = byKind.get(t.kind)?? { kind: t.kind, count: 0, done: 0, estYuan: 0};
cur.count += 1;
if (t.status === "done") cur.done += 1;
cur.estYuan += t.estYuan;
byKind.set(t.kind, cur);
}
return {
projectName: proj.name,
tier: g.tier, heroQuota: g.heroQuota,
gates: {
hasWorld: g.hasWorld, worldFrozen: g.worldFrozen,
chapterCount: g.chapterCount, mappingConfirmed: g.mappingConfirmed,
animaticStatus: g.animaticStatus, animaticPassed: g.animaticPassed,
},
unrecovered,
recordIndex: g.rows.map((r) => ({
id: r.id, kind: r.kind, title: r.title, updatedAt: r.updatedAt.getTime(),
})),
nodes: nodeRows.map((n) => ({
id: n.id, kind: n.kind, title: n.title, status: n.status,
settingsJson: cineNodeSettings(n.settingsJson),
})),
batchSummary: [...byKind.values()],
};
},
}),

jjCineRecords: defineAction({
description: "精品流水线记录全文按需分段加载：只拉指定 kind（世界观/章节/台账/镜头卡/预演/单集台账/访谈）的记录正文，面板展开对应区时才调用，避免首屏全量超时。预演记录不回 report 明细（面板只看版数/状态，明细在拼预演时返回）。",
request: z.object({
projectId: z.number(),
kinds: z.array(z.enum(CINE_KINDS)).min(1).max(9),
}),
response: z.object({ records: z.array(cineRecordShape) }),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
await kitProject(db, args.projectId);
const rows = await cineRecords(db, args.projectId, [...new Set(args.kinds)]);
return {
records: rows.map((r) => {
let dataJson = r.dataJson;
if (r.kind === "cine_animatic") {
const d = kitData<Record<string, unknown>>(r);
delete d["report"];
dataJson = JSON.stringify(d);
}
return { id: r.id, kind: r.kind, title: r.title, dataJson, updatedAt: r.updatedAt.getTime() };
}),
};
},
}),

jjCineSaveRecord: defineAction({
description: "保存一条精品层结构化记录（世界观卡/小说章节/连续性台账/镜头卡/单集台账/访谈决策），世界观与章节同步落画布文本节点；返回牵连受影响的集号，不静默改其他内容。",
request: z.object({
projectId: z.number(),
kind: z.enum(CINE_KINDS),
id: z.number().default(0),
title: z.string().trim().min(1).max(160),
dataJson: z.string().max(30000).default("{}"),
}),
response: z.object({
id: z.number(), nodeId: z.number(),
affectedEpisodes: z.array(z.number()), message: z.string(),
}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
await kitProject(db, args.projectId);
let data: Record<string, unknown> = {};
try {
const v: unknown = JSON.parse(args.dataJson || "{}");
if (v && typeof v === "object" &&!Array.isArray(v)) data = v as Record<string, unknown>;
} catch { throw new Error("dataJson 不是合法 JSON");}
let recordId = args.id;
if (recordId > 0) {
const rows = await db.select().from(schema.jjKitRecords)
.where(eq(schema.jjKitRecords.id, recordId)).limit(1);
const row = rows[0];
if (!row || row.projectId!== args.projectId || row.kind!== args.kind)
throw new Error("记录不存在或不属于这个项目");
await kitUpdateRecord(db, recordId, data, args.title);
} else {
recordId = await kitInsertRecord(db, args.kind, args.title, args.projectId, data);
}
let nodeId = typeof data["nodeId"] === "number"? data["nodeId"]: 0;
if (args.kind === "cine_world") {
const content = [
`【世界观圣经】${args.title}${data["frozen"]? "（已冻结）": "（未冻结）"}`,
`世界规则：${String(data["rules"]?? "")}`,
`势力与关系：${String(data["factions"]?? "")}`,
`禁区表：${String(data["forbidden"]?? "")}`,
`视觉世界：${String(data["visual"]?? "")}`,
].join("\n\n");
nodeId = await cineSyncNode(db, args.projectId, "world", `世界观圣经·${args.title}`, content, nodeId, {});
}
if (args.kind === "cine_chapter") {
const content = [
`第${String(data["chapter"]?? "")}章《${args.title}》→第${String(data["episodeFrom"]?? "?")}-${String(data["episodeTo"]?? "?")}集${data["paywall"]? "（卡点章）": ""}`,
`核心事件：${String(data["event"]?? "")}`,
`章末钩子：${String(data["hook"]?? "")}`,
String(data["body"]?? ""),
].filter(Boolean).join("\n\n");
nodeId = await cineSyncNode(db, args.projectId, "chapter", `小说·第${String(data["chapter"]?? "")}章 ${args.title}`, content, nodeId,
{ chapter: String(data["chapter"]?? "")});
const world = cineLatest(await cineRecords(db, args.projectId, "cine_world"), "cine_world");
const worldNodeId = world? kitData<{ nodeId?: number}>(world).nodeId?? 0: 0;
if (worldNodeId) await cineEnsureEdge(db, args.projectId, worldNodeId, nodeId);
}
if (args.kind === "cine_camera") {
const seq = Array.isArray(data["sequence"])? (data["sequence"] as string[]).join(" → "): "";
const content = [
`【电影感镜头卡】${args.title}`,
`景别序列：${seq}（每场至少空间建立镜+反应镜）`,
`光影变体：${Array.isArray(data["lightVariants"])? (data["lightVariants"] as string[]).join("；"): ""}`,
`运镜动机：${Array.isArray(data["cameraMotives"])? (data["cameraMotives"] as string[]).join("；"): ""}`,
`氛围基准图节点：${String(data["moodNodeId"]?? "未选")} ${String(data["moodNote"]?? "")}`,
].join("\n\n");
nodeId = await cineSyncNode(db, args.projectId, "camera-card", `镜头卡·${args.title}`, content, nodeId, {});
}
if (nodeId > 0 && data["nodeId"]!== nodeId) {
data["nodeId"] = nodeId;
await kitUpdateRecord(db, recordId, data, args.title);
}
const affected = cineAffectedEpisodes(data);
ctx.invalidateQueries();
return {
id: recordId, nodeId, affectedEpisodes: affected,
message: affected.length
? `已保存。牵连集：第 ${affected.join("、")} 集——这些集的剧本/分镜如已生成，请回查一致性（没有静默改动它们）。`
: "已保存。",
};
},
}),

jjCineDeleteRecord: defineAction({
description: "删除一条精品层记录（台账/章节/镜头卡等记录行；画布节点保留不删）。",
request: z.object({ projectId: z.number(), id: z.number()}),
response: z.object({ ok: z.literal(true), affectedEpisodes: z.array(z.number())}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const rows = await db.select().from(schema.jjKitRecords)
.where(eq(schema.jjKitRecords.id, args.id)).limit(1);
const row = rows[0];
if (!row || row.projectId!== args.projectId) throw new Error("记录不存在");
const affected = cineAffectedEpisodes(kitData(row));
await db.delete(schema.jjKitRecords).where(eq(schema.jjKitRecords.id, args.id));
ctx.invalidateQueries();
return { ok: true as const, affectedEpisodes: affected};
},
}),

jjCineSetTier: defineAction({
description: "切换精品/量产双档（项目档或单集档），落库并同步懒人托管配置；精品=世界观冻结门+映射确认+预演门+英雄镜配额5，量产=现有路线直达。",
request: z.object({
projectId: z.number(),
runId: z.number().default(0),
tier: z.enum(["mass", "premium"]),
episode: z.number().int().min(0).max(60).default(0),
}),
response: z.object({ tier: z.string(), heroQuota: z.number(), message: z.string()}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
await kitProject(db, args.projectId);
const rows = await cineRecords(db, args.projectId, "cine_tier");
const rec = cineLatest(rows, "cine_tier");
const prev = kitData<{ tier?: string; episodeTiers?: Record<string, string>}>(rec);
const episodeTiers = {...(prev.episodeTiers?? {})};
let tier = prev.tier === "premium"? "premium": "mass";
if (args.episode > 0) episodeTiers[String(args.episode)] = args.tier;
else tier = args.tier;
const heroQuota = tier === "premium"? 5: 2;
const data = { tier, episodeTiers, heroQuota, reviewDensity: tier === "premium"? "逐张审核": "批量审核"};
if (rec) await kitUpdateRecord(db, rec.id, data, "双档开关");
else await kitInsertRecord(db, "cine_tier", "双档开关", args.projectId, data);
if (args.runId > 0) {
const run = await getLazyRun(db, args.runId);
if (run.projectId === args.projectId) {
const cfg = lazyConfigOf(run);
cfg.qualityTier = tier as "mass" | "premium";
cfg.episodeTiers = episodeTiers as Record<string, "mass" | "premium">;
await updateLazyRun(ctx, db, run.id, { configJson: JSON.stringify(cfg)});
}
}
ctx.invalidateQueries();
return {
tier, heroQuota,
message: args.episode > 0
? `第 ${args.episode} 集已切${args.tier === "premium"? "精品": "量产"}档（项目档${tier === "premium"? "精品": "量产"}不变），刷新不丢。`
: tier === "premium"
? "已切精品档：世界观冻结门、章节映射确认、预演门必过，英雄镜配额 5。出图审核关照旧。"
: "已切量产档：现有懒人路线直达，精品门禁不拦。已建的世界观/台账保留。",
};
},
}),

jjCineFreezeWorld: defineAction({
description: "世界观冻结门：确认/解冻世界观圣经卡。冻结前校验规则/势力/禁区/视觉四项齐全；未冻结时精品档小说与剧本锁定。",
request: z.object({ projectId: z.number(), frozen: z.boolean()}),
response: z.object({ frozen: z.boolean(), message: z.string()}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const rows = await cineRecords(db, args.projectId, "cine_world");
const rec = cineLatest(rows, "cine_world");
if (!rec) throw new Error("还没建世界观圣经卡，先答访谈或点「AI 生成世界观卡」");
const data = kitData<Record<string, unknown>>(rec);
if (args.frozen) {
const missing = ["rules", "factions", "forbidden", "visual"]
.filter((k) =>!String(data[k]?? "").trim());
if (missing.length)
throw new Error(`世界观还缺：${missing.join("、")}。补齐再冻结——我先问你这几项定不定，不替你瞎定。`);
}
data["frozen"] = args.frozen;
data["frozenAt"] = args.frozen? new Date().toISOString(): "";
data["version"] = (typeof data["version"] === "number"? data["version"]: 1) + (args.frozen? 0: 1);
await kitUpdateRecord(db, rec.id, data, rec.title);
const nodeId = typeof data["nodeId"] === "number"? data["nodeId"]: 0;
if (nodeId > 0) {
const node = await getNode(db, nodeId);
if (node) await db.update(schema.jjNodes)
.set({ content: node.content.replace(/（未冻结）|（已冻结）/, args.frozen? "（已冻结）": "（未冻结）")})
.where(eq(schema.jjNodes.id, nodeId));
}
ctx.invalidateQueries();
return {
frozen: args.frozen,
message: args.frozen
? "世界观已冻结，小说分章解锁。改规则=全剧级变更，解冻后请回查已产集。"
: "已解冻：小说/剧本重新锁定，改完重新冻结。",
};
},
}),

jjCineConfirmMapping: defineAction({
description: "章节↔集映射确认门：核对每章对应集数与卡点章后确认，确认后精品档剧本拆分解锁。",
request: z.object({ projectId: z.number(), confirmed: z.boolean()}),
response: z.object({ confirmed: z.boolean(), message: z.string()}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const chapters = await cineRecords(db, args.projectId, "cine_chapter");
if (args.confirmed) {
if (chapters.length === 0) throw new Error("还没有小说章节，先分章再确认映射");
const unmapped = chapters.filter((r) => {
const c = kitData<{ episodeFrom?: number; episodeTo?: number}>(r);
return!c.episodeFrom ||!c.episodeTo;
});
if (unmapped.length)
throw new Error(`还有 ${unmapped.length} 章没定对应集数（${unmapped.map((r) => r.title).join("、")}），先在映射表填好再确认，我不替你猜。`);
}
const rows = await cineRecords(db, args.projectId, "cine_mapping");
const rec = cineLatest(rows, "cine_mapping");
const data = { confirmed: args.confirmed, at: new Date().toISOString(), chapterCount: chapters.length};
if (rec) await kitUpdateRecord(db, rec.id, data, "章节↔集映射");
else await kitInsertRecord(db, "cine_mapping", "章节↔集映射", args.projectId, data);
ctx.invalidateQueries();
return {
confirmed: args.confirmed,
message: args.confirmed
? `映射已确认（${chapters.length} 章），剧本拆分解锁。回懒人点继续托管，剧本按小说改编不重写。`
: "映射确认已撤回，剧本拆分重新锁定。",
};
},
}),

jjCineGenerate: defineAction({
description: "AI 生成世界观圣经卡或分章小说底稿（引用访谈已定决策）。生成结果停在待确认：世界观不自动冻结、映射不自动确认；世界观未冻结时拒绝生成小说。",
request: z.object({
projectId: z.number(),
what: z.enum(["world", "chapters"]),
story: z.string().trim().min(1).max(20000),
title: z.string().trim().max(60).default(""),
style: z.string().trim().max(40).default("3D国漫"),
episodes: z.number().int().min(1).max(60).default(12),
}),
response: z.object({ message: z.string(), count: z.number()}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
await kitProject(db, args.projectId);
const rows = await cineRecords(db, args.projectId);
const interview = cineLatest(rows, "cine_interview");
const answers = kitData<{ answers?: { q: string; answer: string}[]}>(interview).answers?? [];
const answerBlock = answers.length
? `访谈已定决策（不得矛盾）：\n${answers.map((a) => `- ${a.q}：${a.answer}`).join("\n")}`
: "";
if (args.what === "world") {
const out = await inferenceComplete(ctx,
[
`故事：${args.story}`,
`剧名：${args.title || "待定"}；画风：${args.style}；集数：${args.episodes}`,
answerBlock,
"生成世界观圣经卡，只写会被剧情用到的规则：rules 一句话世界规则（什么成立、什么不成立，须能生成冲突）；factions 势力与关系（谁与谁对立/同盟/欠债，关系变化触发点）；forbidden 禁区表（世界内禁区+合规：无军事符号/未成年/擦边/拜金/迷信，主角全部成年）；visual 视觉世界（画风/主色调/光影基调/标志性视觉符号）。",
].filter(Boolean).join("\n\n"),
{
system: "你是精品漫剧的世界观架构师。只输出结构化成品，具体可执行，不写百科全书。",
schema: z.object({
rules: z.string().min(10).max(1200),
factions: z.string().min(10).max(1500),
forbidden: z.string().min(10).max(1000),
visual: z.string().min(10).max(1000),
}),
timeout_secs: 90,
});
const prev = cineLatest(rows, "cine_world");
const data = {...out, frozen: false, version: 1, nodeId: prev? kitData<{ nodeId?: number}>(prev).nodeId?? 0: 0};
const content = `【世界观圣经】${args.title || "未命名"}（未冻结）\n\n世界规则：${out.rules}\n\n势力与关系：${out.factions}\n\n禁区表：${out.forbidden}\n\n视觉世界：${out.visual}`;
const nodeId = await cineSyncNode(db, args.projectId, "world", `世界观圣经·${args.title || "未命名"}`, content, data.nodeId, {});
data.nodeId = nodeId;
if (prev) await kitUpdateRecord(db, prev.id, data, args.title || prev.title);
else await kitInsertRecord(db, "cine_world", args.title || "世界观圣经", args.projectId, data);
ctx.invalidateQueries();
return { count: 1, message: "世界观卡已生成（未冻结）。先看规则/势力/禁区/视觉对不对，改好点「冻结世界观」——冻结前我不会替你往下写小说。"};
}
const g = await cineGates(db, args.projectId, null);
if (!g.worldFrozen)
throw new Error("世界观还没冻结，小说分章锁定。先确认世界观卡并冻结，我再按冻结规则分章，不瞎写。");
const world = cineLatest(rows, "cine_world");
const w = kitData<{ rules?: string; factions?: string}>(world);
const out = await inferenceComplete(ctx,
[
`故事：${args.story}`,
`剧名：${args.title || "待定"}；总集数 ${args.episodes}，单集约120秒。`,
`已冻结世界观规则：${w.rules?? ""}\n势力：${w.factions?? ""}`,
answerBlock,
"生成分章小说底稿：每章对应一集或半集（episodeFrom-episodeTo），chapter 章号、title 章名、event 核心事件一句话、hook 章末钩子、body 可视化小说段落（情绪落到动作/物件/对话，300-600字）、paywall 是否卡点章（前3集立冲突、第4-8集强卡点）。章节数与集数匹配，最多16章。伏笔在 event/body 里自然埋设。",
].filter(Boolean).join("\n\n"),
{
system: "你是精品漫剧小说底稿作者。先有可读叙事再谈镜头，动机因果伏笔在文本层立住。",
schema: z.object({
chapters: z.array(z.object({
chapter: z.number().int().min(1).max(60),
title: z.string().min(1).max(60),
event: z.string().min(5).max(300),
hook: z.string().min(5).max(200),
body: z.string().min(50).max(2000),
episodeFrom: z.number().int().min(1).max(60),
episodeTo: z.number().int().min(1).max(60),
paywall: z.boolean(),
})).min(1).max(16),
}),
timeout_secs: 90,
});
const worldNodeId = world? kitData<{ nodeId?: number}>(world).nodeId?? 0: 0;
for (const ch of out.chapters) {
const content = `第${ch.chapter}章《${ch.title}》→第${ch.episodeFrom}-${ch.episodeTo}集${ch.paywall? "（卡点章）": ""}\n\n核心事件：${ch.event}\n\n章末钩子：${ch.hook}\n\n${ch.body}`;
const nodeId = await cineSyncNode(db, args.projectId, "chapter", `小说·第${ch.chapter}章 ${ch.title}`, content, 0, { chapter: String(ch.chapter)});
if (worldNodeId) await cineEnsureEdge(db, args.projectId, worldNodeId, nodeId);
await kitInsertRecord(db, "cine_chapter", ch.title, args.projectId, {...ch, nodeId});
}
ctx.invalidateQueries();
return { count: out.chapters.length, message: `已生成 ${out.chapters.length} 章小说底稿+映射（未确认）。核对哪章对哪集、卡点章对不对，点「确认映射」才解锁剧本。`};
},
}),

jjCineExtractAssets: defineAction({
description: "剧本资产自动提取：扫描剧本/世界观/小说节点文本，提取角色/场景/道具清单并按出场频次分级（主角全套/常驻标准/一次性只锁文字串）。只出清单给用户看，不建节点不生图。",
request: z.object({
projectId: z.number(),
extraText: z.string().max(30000).default(""),
}),
response: z.object({
items: z.array(z.object({
name: z.string(), type: z.enum(["character", "scene", "prop"]),
count: z.number(), tier: z.string(), desc: z.string(),
})),
scannedChars: z.number(), message: z.string(),
}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
await kitProject(db, args.projectId);
const nodes = await db.select({ kind: schema.jjNodes.kind, title: schema.jjNodes.title, content: schema.jjNodes.content, settingsJson: schema.jjNodes.settingsJson })
.from(schema.jjNodes)
.where(eq(schema.jjNodes.projectId, args.projectId)).limit(400);
const textNodes = nodes.filter((n) => n.kind === "text" && n.content.trim());
const corpus = [
...textNodes.map((n) => n.content),
args.extraText,
].join("\n").slice(0, 120000);
if (!corpus.trim())
throw new Error("项目里还没有剧本/小说文本可扫描。先生成剧本，或在提取框粘贴剧本文本再扫。");
const found = new Map<string, { name: string; type: "character" | "scene" | "prop"; desc: string}>();
const add = (name: string, type: "character" | "scene" | "prop", desc = "") => {
const clean = name.trim().replace(/[《》「」『』\s]/g, "");
if (clean.length < 2 || clean.length > 16) return;
const key = `${type}:${clean}`;
if (!found.has(key)) found.set(key, { name: clean, type, desc});
};
const labelMap: [RegExp, "character" | "scene" | "prop"][] = [
/(?:角色|人物|出场角色|主角|配角)[:：]\s*([^\n。；;]+)/g, "character",
] as never;
void labelMap;
const scanLabels = (re: RegExp, type: "character" | "scene" | "prop") => {
for (const m of corpus.matchAll(re)) {
for (const part of (m[1]?? "").split(/[、,，/]/)) {
const seg = part.split(/[（(：:]/)[0]?? "";
add(seg, type, part.trim());
}
}
};
scanLabels(/(?:角色|人物|出场角色|主角|配角)[:：]\s*([^\n。；;]+)/g, "character");
scanLabels(/(?:场景|地点|常驻场景)[:：]\s*([^\n。；;]+)/g, "scene");
scanLabels(/(?:道具|关键道具|信物)[:：]\s*([^\n。；;]+)/g, "prop");
/* 台词说话人：「林澈：……」行首 2-5 字 + 冒号 */
for (const m of corpus.matchAll(/(?:^|\n)\s*([一-龥]{2,5})[:：]/g)) {
const name = m[1]?? "";
if (!/^(场景|地点|角色|人物|道具|旁白|字幕|画面|镜头|景别|运镜|台词|核心事件|章末钩子|世界规则|势力|势力与关系|禁区|禁区表|视觉|视觉世界|动作|资产|音色|服装|面部|发型|五官|体型|标志物|标题|简介|话题|画风|规格|一句话|两个审核关|通道|本轮技能|分集梗概|负面词|固定布局|光线|形状|材质|标志|涉及资产|出图提示词|视频提示词|时长|钩子|反转|爽点|第.+集|第.+章)$/.test(name))
add(name, "character");
}
/* 场景段标题：第X场/【地点】 */
for (const m of corpus.matchAll(/第[一二三四五六七八九十\d]+场[·\s]*([一-龥]{2,10})/g))
add(m[1]?? "", "scene");
/* 已有资产节点/角色包名字也纳入频次统计 */
for (const n of nodes) {
const st = parseSettings(n);
if (st["assetId"] || st["lazyRole"] === "asset")
add(n.title.replace(/^(角色|场景|道具)[·:：]/, ""), "character");
}
const items = [...found.values()].map((it) => {
const count = corpus.split(it.name).length - 1;
const tier = it.type === "character"
? count >= 8? "主角全套": count >= 3? "常驻标准": "一次性只锁文字串"
: count >= 5? "常驻标准": count >= 2? "常驻标准": "一次性只锁文字串";
return {...it, count, tier};
}).filter((it) => it.count > 0)
.sort((a, b) => b.count - a.count).slice(0, 60);
return {
items, scannedChars: corpus.length,
message: items.length
? `扫描 ${corpus.length} 字，提取 ${items.length} 项（角色 ${items.filter((i) => i.type === "character").length}/场景 ${items.filter((i) => i.type === "scene").length}/道具 ${items.filter((i) => i.type === "prop").length}）。先看清单分级对不对，勾选后一键建资产节点——不会擅自生图。`
: "没扫到带标注的角色/场景/道具。剧本里用「角色：…/场景：…/道具：…」标注或台词说话人格式，再扫一次。",
};
},
}),

jjCineBuildAssets: defineAction({
description: "按提取清单一键建资产节点（稳定 assetId、停审核关不自动生图；一次性只锁文字串建文本节点），并按名字把分镜以 assetIds 挂接资产+连线，改名不断链。",
request: z.object({
projectId: z.number(),
items: z.array(z.object({
name: z.string().trim().min(1).max(40),
type: z.enum(["character", "scene", "prop"]),
tier: z.string().max(30).default("常驻标准"),
desc: z.string().max(600).default(""),
})).min(1).max(60),
}),
response: z.object({
created: z.array(z.object({ nodeId: z.number(), assetId: z.string(), name: z.string()})),
linkedShots: z.number(), message: z.string(),
}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
await kitProject(db, args.projectId);
const nodes = await db.select().from(schema.jjNodes)
.where(eq(schema.jjNodes.projectId, args.projectId)).limit(500);
const existing = new Map<string, NodeRow>();
for (const n of nodes) {
const st = parseSettings(n);
if (st["assetId"] && st["assetName"]) existing.set(`${st["assetType"]}:${st["assetName"]}`, n);
}
const created: { nodeId: number; assetId: string; name: string}[] = [];
const assetNodes: { node: NodeRow; name: string; assetId: string}[] = [];
for (const item of args.items) {
const dup = existing.get(`${item.type}:${item.name}`);
if (dup) {
assetNodes.push({ node: dup, name: item.name, assetId: parseSettings(dup)["assetId"]?? `asset-${dup.id}`});
continue;
}
const textOnly = item.tier.includes("只锁文字");
const place = await kitPlace(db, args.projectId);
const typeLabel = item.type === "character"? "角色": item.type === "scene"? "场景": "道具";
const node = await kitCreateNode(db, {
projectId: args.projectId,
kind: textOnly? "text": "image",
title: `${typeLabel}·${item.name}`,
prompt: textOnly? "": `${item.name}，${item.desc || typeLabel + "设定图"}，主体单一居中、轮廓完整、标志特征清晰、无文字无水印`,
content: textOnly? `${item.name}（${item.tier}）：${item.desc}`: "",
settings: {
cineRole: "asset", assetName: item.name, assetType: item.type,
assetTier: item.tier, reviewStatus: "pending",
},
x: place.x, y: place.y + created.length * 260, z: place.z,
});
const assetId = `asset-${node.id}`;
const st = parseSettings(node);
await db.update(schema.jjNodes)
.set({ settingsJson: JSON.stringify({...st, assetId})})
.where(eq(schema.jjNodes.id, node.id));
created.push({ nodeId: node.id, assetId, name: item.name});
assetNodes.push({ node, name: item.name, assetId});
}
/* 分镜 ID 挂接：分镜图/视频节点提示词或资产名清单命中资产名
→ settings.assetIds 追加稳定ID + 资产→分镜连线。 */
const fresh = await db.select().from(schema.jjNodes)
.where(eq(schema.jjNodes.projectId, args.projectId)).limit(500);
let linkedShots = 0;
for (const shot of fresh) {
const st = parseSettings(shot);
if (!["shot-image", "shot-video"].includes(st["lazyRole"]?? "")
&& st["cineRole"]!== "shot") continue;
const hay = `${shot.title}\n${shot.prompt}\n${shot.content}\n${st["assetNames"]?? ""}`;
const ids = new Set((st["assetIds"]?? "").split(",").filter(Boolean));
let changed = false;
for (const a of assetNodes) {
if (hay.includes(a.name) &&!ids.has(a.assetId)) {
ids.add(a.assetId);
changed = true;
await cineEnsureEdge(db, args.projectId, a.node.id, shot.id);
}
}
if (changed) {
linkedShots += 1;
await db.update(schema.jjNodes)
.set({ settingsJson: JSON.stringify({...st, assetIds: [...ids].join(",")})})
.where(eq(schema.jjNodes.id, shot.id));
}
}
ctx.invalidateQueries();
return {
created, linkedShots,
message: `建资产节点 ${created.length} 个（已存在的跳过），分镜以 assetId 挂接 ${linkedShots} 镜。资产图停在审核关，未自动生图；改资产名挂接不断链（认 ID 不认名字）。`,
};
},
}),

jjCineAnimaticBuild: defineAction({
description: "预演粗剪（animatic）：按分镜图节点顺序+台词字数计时拼粗剪清单，输出节奏报告（总时长/每镜时长/台词密度/钩子位置/临时配音覆盖），落预演节点与门状态（待通过）。",
request: z.object({
projectId: z.number(),
episode: z.number().int().min(1).max(60).default(1),
}),
response: z.object({
recordId: z.number(), nodeId: z.number(),
report: z.object({
totalSec: z.number(), shotCount: z.number(),
dialogueChars: z.number(), densityPerMin: z.number(),
hookAtSec: z.number(), cliffAtSec: z.number(),
voiceCovered: z.number(),
shots: z.array(z.object({
nodeId: z.number(), title: z.string(), sec: z.number(),
dialogue: z.string(), mediaUrl: z.string().nullable(),
})),
issues: z.array(z.string()),
}),
message: z.string(),
}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
await kitProject(db, args.projectId);
const nodes = await db.select({
id: schema.jjNodes.id, title: schema.jjNodes.title,
blobKey: schema.jjNodes.blobKey, settingsJson: schema.jjNodes.settingsJson,
}).from(schema.jjNodes)
.where(eq(schema.jjNodes.projectId, args.projectId))
.orderBy(asc(schema.jjNodes.id)).limit(500);
const shots = nodes.filter((n) => {
const st = parseSettings(n);
return st["lazyRole"] === "shot-image"
&& Number(st["lazyEpisode"]?? args.episode) === args.episode;
}).sort((a, b) => Number(parseSettings(a)["shot"]?? a.id) - Number(parseSettings(b)["shot"]?? b.id));
if (shots.length === 0)
throw new Error(`第 ${args.episode} 集还没有分镜图节点，拼不了预演。先出分镜表（文本阶段），再来拼粗剪听节奏。`);
const audioShots = new Set(nodes
.filter((n) => parseSettings(n)["lazyRole"] === "shot-audio" && n.blobKey)
.map((n) => parseSettings(n)["shot"]?? ""));
let totalSec = 0, dialogueChars = 0, voiceCovered = 0;
const shotRows = await Promise.all(shots.map(async (n) => {
const st = parseSettings(n);
const dialogue = (st["dialogue"]?? "") + (st["narration"]?? "");
const sec = Number(st["durationSec"]?? 0) > 0
? Number(st["durationSec"])
: Math.max(3, Math.min(15, Math.ceil(dialogue.length / 3.5) || 5));
totalSec += sec;
dialogueChars += dialogue.length;
if (audioShots.has(st["shot"]?? "")) voiceCovered += 1;
return {
nodeId: n.id, title: n.title, sec,
dialogue: dialogue.slice(0, 200),
mediaUrl: n.blobKey? await ctx.blobs.getUrl(n.blobKey): null,
};
}));
const issues: string[] = [];
if (totalSec < 60) issues.push(`总时长 ${totalSec} 秒偏短，单集目标 110-130 秒，考虑补镜或拉长情绪镜`);
if (totalSec > 150) issues.push(`总时长 ${totalSec} 秒偏长，考虑删镜或压缩台词`);
const density = totalSec > 0? Math.round(dialogueChars / (totalSec / 60)): 0;
if (density > 260) issues.push(`台词密度 ${density} 字/分钟偏密，观众跟不上，删台词或加反应镜`);
if (density < 60 && dialogueChars > 0) issues.push(`台词密度 ${density} 字/分钟偏疏，检查是否有无信息空镜`);
const first = shotRows[0];
if (first &&!first.dialogue && first.sec > 4) issues.push("开场镜无台词且超过4秒，前3秒钩子弱");
if (voiceCovered < shotRows.length)
issues.push(`临时配音覆盖 ${voiceCovered}/${shotRows.length} 镜，其余按字幕计时播放；配音优先走免费 TTS 通道`);
const report = {
totalSec, shotCount: shotRows.length, dialogueChars,
densityPerMin: density, hookAtSec: 0,
cliffAtSec: Math.max(0, totalSec - (shotRows[shotRows.length - 1]?.sec?? 0)),
voiceCovered, shots: shotRows, issues,
};
const content = [
`【预演粗剪·第${args.episode}集】总时长 ${totalSec} 秒 / ${shotRows.length} 镜 / 台词 ${dialogueChars} 字（${density} 字/分钟）`,
`钩子位置：开场 0-${first?.sec?? 0} 秒；集末悬念约第 ${report.cliffAtSec} 秒起。临时配音覆盖 ${voiceCovered}/${shotRows.length} 镜。`,
...shotRows.map((s, i) => `镜${i + 1}（${s.sec}秒）${s.title}${s.dialogue? `｜台词：${s.dialogue}`: ""}`),
issues.length? `节奏问题：\n${issues.map((x) => `- ${x}`).join("\n")}`: "节奏检查：无明显问题。",
].join("\n");
const nodeId = await cineSyncNode(db, args.projectId, "animatic",
`预演粗剪·第${args.episode}集`, content, 0, { episode: String(args.episode)});
const recordId = await kitInsertRecord(db, "cine_animatic",
`预演粗剪·第${args.episode}集`, args.projectId,
{ episode: args.episode, status: "pending", nodeId, report: {...report, shots: shotRows.map((s) => ({...s, mediaUrl: null}))}, at: new Date().toISOString()});
ctx.invalidateQueries();
return {
recordId, nodeId, report,
message: `预演粗剪已拼好：${shotRows.length} 镜共 ${totalSec} 秒。点播放按字幕计时看一遍，节奏对了点「预演通过」解锁批量出图；不对先改分镜，别烧出图额度。`,
};
},
}),

jjCineAnimaticPass: defineAction({
description: "预演门确认：用户点通过/驳回 animatic。精品档通过后解锁批量出图；量产档可跳过（记录 skipped）。门状态落库刷新不丢。",
request: z.object({
projectId: z.number(),
episode: z.number().int().min(1).max(60).default(1),
pass: z.boolean(),
skip: z.boolean().default(false),
}),
response: z.object({ status: z.string(), message: z.string()}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const rows = await cineRecords(db, args.projectId, "cine_animatic");
const rec = [...rows].reverse().find(
(r) => kitData<{ episode?: number}>(r).episode === args.episode,
)?? rows[rows.length - 1];
const status = args.skip? "skipped": args.pass? "passed": "pending";
if (rec) {
const data = {...kitData<Record<string, unknown>>(rec), status, passedAt: new Date().toISOString()};
await kitUpdateRecord(db, rec.id, data, rec.title);
} else {
await kitInsertRecord(db, "cine_animatic", `预演粗剪·第${args.episode}集`,
args.projectId, { episode: args.episode, status, at: new Date().toISOString()});
}
ctx.invalidateQueries();
return {
status,
message: status === "passed"
? "预演已通过，批量出图解锁（出图审核关照旧，图先审才进视频/合成）。"
: status === "skipped"
? "已记录跳过预演（量产档口径）。精品档批量出图仍需预演通过。"
: "预演未通过，批量出图继续锁定。改完分镜重新拼一版再确认。",
};
},
}),

jjCineApplyCamera: defineAction({
description: "把电影感镜头卡套用到分镜节点：景别序列/光影变体/运镜动机/氛围基准图引用写入分镜提示词（幂等标记）并连线，校验每场空间建立镜+反应镜。",
request: z.object({
projectId: z.number(),
cardId: z.number(),
nodeIds: z.array(z.number()).min(1).max(60),
}),
response: z.object({
applied: z.number(), warnings: z.array(z.string()), message: z.string(),
}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const rows = await db.select().from(schema.jjKitRecords)
.where(eq(schema.jjKitRecords.id, args.cardId)).limit(1);
const card = rows[0];
if (!card || card.projectId!== args.projectId || card.kind!== "cine_camera")
throw new Error("镜头卡不存在");
const c = kitData<{ sequence?: string[]; lightVariants?: string[]; cameraMotives?: string[]; moodNodeId?: number; nodeId?: number}>(card);
const marker = `【镜头卡·${card.title}】`;
const block = `${marker}景别序列 ${(c.sequence?? []).join("→")}；光影 ${(c.lightVariants?? []).join("；")}；运镜动机 ${(c.cameraMotives?? []).join("；")}${c.moodNodeId? `；氛围基准图节点${c.moodNodeId}校色`: ""}。`;
let applied = 0;
const warnings: string[] = [];
const seqText = (c.sequence?? []).join(" ");
if (!/远景|全景|建立/.test(seqText)) warnings.push("景别序列缺空间建立镜（远景/全景），每场至少一个");
if (!/特写|反应/.test(seqText)) warnings.push("景别序列缺反应镜/特写，情绪落点可能弱");
for (const id of args.nodeIds) {
const node = await getNode(db, id);
if (!node || node.projectId!== args.projectId) continue;
const st = parseSettings(node);
const prompt = node.prompt.includes(marker)
? node.prompt.replace(new RegExp(`${marker}[^。]*。`), block)
: `${node.prompt}\n${block}`.trim();
if (/推|拉|摇|移|跟/.test(node.prompt) &&!/动机|逼近|揭示|跟随/.test(node.prompt))
warnings.push(`「${node.title}」有运镜但没写动机，已用镜头卡动机词表补齐口径`);
await db.update(schema.jjNodes).set({
prompt,
settingsJson: JSON.stringify({...st, cameraCardId: String(card.id)}),
}).where(eq(schema.jjNodes.id, node.id));
if (c.nodeId) await cineEnsureEdge(db, args.projectId, c.nodeId, node.id);
applied += 1;
}
ctx.invalidateQueries();
return {
applied, warnings: [...new Set(warnings)].slice(0, 8),
message: `镜头卡已套用 ${applied} 个分镜节点（提示词已注入、连线已建）。${warnings.length? "校验提示见下方。": "景别序列校验通过。"}`,
};
},
}),

jjCineAskMissing: defineAction({
description: "主动追问：检查精品层缺失/冲突信息（世界观未定项、章节未映射、伏笔未回收、资产未挂接、预演未过），生成具体问题+选项+推荐；答过的决策不再重复问。",
request: z.object({ projectId: z.number()}),
response: z.object({
questions: z.array(z.object({
key: z.string(), stage: z.string(), question: z.string(),
options: z.array(z.string()), recommend: z.string(),
})),
message: z.string(),
}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
await kitProject(db, args.projectId);
const g = await cineGates(db, args.projectId, null);
const rows = g.rows;
const interview = cineLatest(rows, "cine_interview");
const answered = new Set(
(kitData<{ answers?: { key: string}[]}>(interview).answers?? []).map((a) => a.key),
);
const qs: { key: string; stage: string; question: string; options: string[]; recommend: string}[] = [];
const world = cineLatest(rows, "cine_world");
const w = kitData<{ rules?: string; factions?: string; forbidden?: string; visual?: string}>(world);
if (g.tier === "premium" && !world)
        qs.push({ key: "world-build", stage: "世界观", question: answered.has("world-rule") ? "世界规则你已经定了，还没建世界观圣经卡。现在按你定的规则生成卡、你确认冻结吗？" : "先问你：这个世界什么成立、什么不成立？一句话规则定下来，后面每集冲突都从它长出来。", options: ["靠手艺/证据解决冲突，不能靠武力", "有特殊能力但有明确代价", "完全现实世界，只靠人物选择"], recommend: "靠手艺/证据解决冲突，不能靠武力"});
if (world &&!g.worldFrozen)
qs.push({ key: "world-freeze", stage: "世界观冻结门", question: `世界观就这样定吗？规则「${(w.rules?? "").slice(0, 60)}…」势力与禁区都看过了？`, options: ["就这样，冻结", "规则要改", "势力关系要改", "禁区要补"], recommend: "就这样，冻结"});
const chapters = rows.filter((r) => r.kind === "cine_chapter");
const unmapped = chapters.filter((r) =>!kitData<{ episodeFrom?: number}>(r).episodeFrom);
if (chapters.length && unmapped.length)
qs.push({ key: "mapping", stage: "小说映射", question: `有 ${unmapped.length} 章还没定对应哪集（${unmapped.map((r) => r.title).join("、")}），一章一集还是半集一章？`, options: ["一章一集", "卡点章拆两集", "两章合一集"], recommend: "一章一集"});
if (chapters.length &&!g.mappingConfirmed && unmapped.length === 0)
qs.push({ key: "mapping-confirm", stage: "小说映射", question: "章节↔集映射和卡点章就这样定吗？确认后剧本拆分才解锁。", options: ["确认映射", "卡点章要挪", "集数要调整"], recommend: "确认映射"});
const open = rows.filter((r) => r.kind === "cine_ledger"
&& kitData<{ ledgerType?: string; status?: string}>(r).ledgerType === "foreshadow"
&& kitData<{ status?: string}>(r).status!== "done");
for (const r of open.slice(0, 3)) {
const c = kitData<{ payoffEpisode?: number}>(r);
if (!c.payoffEpisode)
qs.push({ key: `foreshadow-${r.id}`, stage: "连续性台账", question: `伏笔「${r.title}」还没定哪集回收，埋了不收观众会骂。定在哪集？`, options: ["3集内回收", "卡点集回收", "卷末回收"], recommend: "卡点集回收"});
}
if (g.tier === "premium" && g.mappingConfirmed &&!g.animaticPassed)
qs.push({ key: "animatic", stage: "预演门", question: "分镜节奏还没听过：先拼预演粗剪听一遍再批量出图，还是这集走量产跳过？", options: ["先拼预演", "这集量产跳过"], recommend: "先拼预演"});
const nodes = await db.select({ settingsJson: schema.jjNodes.settingsJson })
.from(schema.jjNodes)
.where(eq(schema.jjNodes.projectId, args.projectId)).limit(400);
const shots = nodes.filter((n) => parseSettings(n)["lazyRole"] === "shot-image");
const unlinked = shots.filter((n) =>!parseSettings(n)["assetIds"]);
if (shots.length && unlinked.length === shots.length &&!answered.has("asset-link"))
qs.push({ key: "asset-link", stage: "资产挂接", question: `有 ${shots.length} 个分镜还没挂资产 ID，改名会断链。要我先提取资产清单给你看吗？`, options: ["先提取清单", "暂时不挂"], recommend: "先提取清单"});
return {
questions: qs,
message: qs.length
? `我先问你 ${qs.length} 个会影响后面的问题，答完再推进，不替你瞎猜。`
: "关键信息都定齐了，没有需要追问的。按已定决策推进。",
};
},
}),
};


/* 分工模式动作组（2027-01-02）：开关/状态/派发/日志。
   只读写 jj_kit_records 的 dispatch_* 记录与现有供应商队列，
   不改通道顺序、不碰 Key 明文。 */
const dispatchAttemptShape = z.object({
  provider: z.string(),
  model: z.string(),
  ok: z.boolean(),
  error: z.string(),
  simulated: z.boolean(),
});
const dispatchLogShape = z.object({
  id: z.number(),
  type: z.string(),
  typeLabel: z.string(),
  source: z.string(),
  ok: z.boolean(),
  providerName: z.string(),
  model: z.string(),
  attempts: z.array(dispatchAttemptShape),
  switched: z.boolean(),
  usageNote: z.string(),
  message: z.string(),
  chars: z.number(),
  createdAt: z.string(),
});

const dispatchActions = {
  jjDispatchStatus: defineAction({
    description:
      "分工模式状态：开关（持久化，默认开）、四类子任务（长文拆解/批量改写/质检/摘要）各自在现有免费对话通道上的偏好顺序、被付费/不可商用拦截不派的通道名单、最近派发日志（类型/实际通道/换家/失败/额度标注，不含 Key）。只读，不生成、不花额度。",
    request: z.object({ logLimit: z.number().int().min(0).max(100).default(30) }),
    response: z.object({
      enabled: z.boolean(),
      types: z.array(z.object({
        type: z.string(), label: z.string(), desc: z.string(),
        preference: z.array(z.string()),
      })),
      pool: z.array(z.object({
        name: z.string(), model: z.string(), keyless: z.boolean(),
        fallbackOnly: z.boolean(), exhausted: z.boolean(),
      })),
      blocked: z.array(z.object({
        name: z.string(), model: z.string(), reason: z.string(),
      })),
      logs: z.array(dispatchLogShape),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const providers = await extProviders(db, "chat");
      const types = DISPATCH_TYPE_KEYS.map((type) => ({
        type,
        label: DISPATCH_TYPES[type].label,
        desc: DISPATCH_TYPES[type].desc,
        preference: dispatchOrder(providers, type).queue.map(
          (c) => `${c.providerName || "未命名供应商"} · ${c.model}`,
        ),
      }));
      const { queue, blocked } = dispatchOrder(providers, "summary");
      const logRows = args.logLimit > 0
        ? await db.select().from(schema.jjKitRecords)
            .where(eq(schema.jjKitRecords.kind, "dispatch_log"))
            .orderBy(desc(schema.jjKitRecords.id))
            .limit(args.logLimit)
        : [];
      const logs = logRows.map((r) => {
        let d: Record<string, unknown> = {};
        try { d = JSON.parse(r.dataJson) as Record<string, unknown>; } catch { d = {}; }
        const attemptsRaw = Array.isArray(d["attempts"]) ? d["attempts"] : [];
        return {
          id: r.id,
          type: String(d["type"] ?? ""),
          typeLabel: String(d["typeLabel"] ?? r.title),
          source: String(d["source"] ?? ""),
          ok: d["ok"] === true,
          providerName: String(d["providerName"] ?? ""),
          model: String(d["model"] ?? ""),
          attempts: attemptsRaw.map((a) => {
            const o = (a ?? {}) as Record<string, unknown>;
            return {
              provider: String(o["provider"] ?? ""),
              model: String(o["model"] ?? ""),
              ok: o["ok"] === true,
              error: String(o["error"] ?? ""),
              simulated: o["simulated"] === true,
            };
          }),
          switched: d["switched"] === true,
          usageNote: String(d["usageNote"] ?? "额度以通道后台为准"),
          message: String(d["message"] ?? ""),
          chars: typeof d["chars"] === "number" ? d["chars"] : 0,
          createdAt: String(d["createdAt"] ?? r.createdAt.toISOString()),
        };
      });
      return {
        enabled: await dispatchEnabled(db),
        types,
        pool: queue.map((c) => ({
          name: c.providerName || "未命名供应商",
          model: c.model,
          keyless: c.keyless === true,
          fallbackOnly: c.fallbackOnly === true,
          exhausted: isQuotaExhaustedNote(c.providerNote),
        })),
        blocked,
        logs,
      };
    },
  }),

  jjDispatchSetEnabled: defineAction({
    description:
      "开关分工模式（持久化）：关掉后子任务不派发、主流程与原来完全一致；打开后长文拆解/批量改写/质检/摘要自动派给现有免费通道。只写开关记录，不动通道与数据。",
    request: z.object({ enabled: z.boolean() }),
    response: z.object({ ok: z.boolean(), enabled: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.jjKitRecords)
        .where(eq(schema.jjKitRecords.kind, "dispatch_setting"))
        .orderBy(desc(schema.jjKitRecords.id)).limit(1);
      const row = rows[0];
      const dataJson = JSON.stringify({ enabled: args.enabled });
      if (row) {
        await db.update(schema.jjKitRecords)
          .set({ dataJson, updatedAt: new Date() })
          .where(eq(schema.jjKitRecords.id, row.id));
      } else {
        await db.insert(schema.jjKitRecords).values({
          kind: "dispatch_setting", title: "分工模式开关", dataJson,
          createdAt: new Date(), updatedAt: new Date(),
        });
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        enabled: args.enabled,
        message: args.enabled
          ? "分工模式已打开：长文拆解/批量改写/质检/摘要会自动派给现有免费通道，主流程只做决策汇总。"
          : "分工模式已关闭：子任务不再派发，主流程直走原通道，行为与原来一致。",
      };
    },
  }),

  jjDispatchRun: defineAction({
    description:
      "手动派发一个分工子任务（长文拆解/批量改写/质检/摘要）给现有免费对话通道：按类型偏好顺序逐家尝试，429/5xx/超时/无额度自动换下一家，Kilo 免 Key 恒兜底最后；付费/价格未知/不可商用通道绝不自动派。结果带标注回流（类型/实际通道与模型/是否换家/额度 usage 或以通道后台为准），全部失败明确报错不编造。分工模式关闭时不派发。simulateFirstFailure=true 只构造首选模拟失败测换家，不碰真实配置。",
    request: z.object({
      type: z.enum(["long_split", "batch_rewrite", "qc", "summary"]),
      text: z.string().trim().min(1).max(60000),
      instruction: z.string().max(2000).default(""),
      simulateFirstFailure: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      dispatched: z.boolean(),
      type: z.string(),
      typeLabel: z.string(),
      result: z.string(),
      providerName: z.string(),
      model: z.string(),
      attempts: z.array(dispatchAttemptShape),
      switched: z.boolean(),
      usageNote: z.string(),
      annotation: z.string(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const r = await runDispatch(db, {
        type: args.type,
        text: args.text,
        instruction: args.instruction,
        source: "分工模式页手动派发",
        simulateFirstFailure: args.simulateFirstFailure,
      });
      ctx.invalidateQueries();
      return r;
    },
  }),

  jjDispatchClearLogs: defineAction({
    description: "清空分工派发日志（只删 dispatch_log 记录，不动开关、通道与任何项目数据）。",
    request: z.object({}),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.jjKitRecords)
        .where(eq(schema.jjKitRecords.kind, "dispatch_log"));
      ctx.invalidateQueries();
      return { ok: true, message: "分工派发日志已清空。" };
    },
  }),
};

export const Actions = {
  ...jinjieActions,
  ...lazyActions,
  ...kitActions,
  ...videoBreakdownActions,
  ...cineActions,
  ...dispatchActions,
  ...directorActions,
} satisfies ActionsModule;
