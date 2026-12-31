import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../../server/src/actions";
import { StageCanvas, type DisplayMode, type DrawPathKind, type ElementTransform, type StageHandle, type ToolMode } from "./StageCanvas";
import { ReportPage, PlanPage } from "./ReportPages";
import {
ACTION_LABELS,
applyCameraMove,
blankSceneDoc,
bodyTypeOf,
CAMERA_MOVES,
CAM_PATH_EDIT_ID,
CAM_TARGET_PATH_EDIT_ID,
clampToStage,
clipPathLength,
defaultNodePosition,
evaluate,
evalShotCamera,
isOutsideStage,
LOCOMOTION,
PROCEDURAL_ACTIONS,
retimeShots,
simplifyPathPoints,
totalDuration,
uid,
v3,
type ActionClip,
type CamState,
type CustomActionDef,
type DirectorElement,
type JointName,
type PathMark,
type SceneDoc,
type Shot,
type Vec3,
} from "./director";
import { DYNAMIC_ACTIONS, JOINT_LABELS, POSES, sampleCustomAction, sampleDynamicAction } from "./mannequin";

const FIELDS = actionFields<typeof Actions>();

const PALETTE = ["#7d9bb3", "#b0563f", "#c2a15c", "#5f7f5a", "#8a7bb5", "#c7c9cd", "#4f5a68", "#a86a8a"];

/** Display name for a clip action id: the built-in label, else the
    custom action's own name （文本生成 / 导入）, else the raw id. */
function actionDisplayName(doc: SceneDoc, id: string): string {
  return ACTION_LABELS[id] ?? doc.customActions?.[id]?.name ?? id;
}

const CUSTOM_JOINTS: JointName[] = [
  "hips", "spine", "neck",
  "shoulderL", "elbowL", "shoulderR", "elbowR",
  "hipL", "kneeL", "hipR", "kneeR",
];

const clampVal = (v: unknown, lo: number, hi: number, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;

/**
 * Validate + normalize a custom action coming from the generator or a
 * local JSON file. Anything unusable returns null; fixable values are
 * clamped (joint angles ±180°, rootY -1..0.4, duration 0.4..12 s,
 * travel 0..6 m, keyframe times sorted into 0..1 with both ends held).
 */
function sanitizeCustomAction(raw: unknown): CustomActionDef | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === "string" && r.name.trim() ? r.name.trim().slice(0, 24) : null;
  if (!name) return null;
  const rawKeys = Array.isArray(r.keyframes) ? r.keyframes : [];
  const keys: CustomActionDef["keyframes"] = [];
  for (const k of rawKeys) {
    if (!k || typeof k !== "object") continue;
    const kk = k as Record<string, unknown>;
    const joints: Partial<Record<JointName, Vec3>> = {};
    const rawJoints = (kk.joints ?? {}) as Record<string, unknown>;
    for (const jn of CUSTOM_JOINTS) {
      const jv = rawJoints[jn] as { x?: unknown; y?: unknown; z?: unknown } | undefined;
      if (jv && typeof jv === "object") {
        joints[jn] = {
          x: clampVal(jv.x, -180, 180, 0),
          y: clampVal(jv.y, -180, 180, 0),
          z: clampVal(jv.z, -180, 180, 0),
        };
      }
    }
    keys.push({
      t: clampVal(kk.t, 0, 1, 0),
      joints,
      rootY: clampVal(kk.rootY, -1, 0.4, 0),
    });
  }
  if (keys.length === 0) return null;
  keys.sort((a, b) => a.t - b.t);
  if (keys[0]!.t > 0) keys.unshift({ ...keys[0]!, t: 0 });
  const lastKey = keys[keys.length - 1]!;
  if (lastKey.t < 1) keys.push({ ...lastKey, t: 1 });
  return {
    id: typeof r.id === "string" && r.id.startsWith("custom-") ? r.id : uid("custom"),
    name,
    durationSec: clampVal(r.durationSec, 0.4, 12, 2.5),
    loop: r.loop === true,
    travelM: clampVal(r.travelM, 0, 6, 0),
    keyframes: keys.slice(0, 12),
  };
}

/** Movement speeds for the trajectory-based action generation tab. */
// Trajectory speeds anchored to real gait: 缓速 ≈ slow walk, 匀速 =
// normal walking (1.4 m/s), 快速 ≈ brisk walking, 极速 = running
// (3.0 m/s) — running must come out faster than any walking档.
const TRACK_SPEEDS = [
  { id: "xslow", label: "极慢", v: 0.4 },
  { id: "slow", label: "缓速", v: 0.8 },
  { id: "normal", label: "匀速", v: 1.4 },
  { id: "fast", label: "快速", v: 1.85 },
  { id: "xfast", label: "极速", v: 3.0 },
] as const;

/** Download a JSON payload as a local file (action / model export). */
function downloadJsonFile(payload: unknown, filename: string) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
const KEY_COLORS = ["#ffb46b", "#ffe9c9", "#cfe2f2", "#8fb4cc"];

function cloneDoc(doc: SceneDoc): SceneDoc {
  return JSON.parse(JSON.stringify(doc)) as SceneDoc;
}



// ---------------------------------------------------------- prompt plans
// The bottom describe box sends the user's prompt to the interpretPrompt
// action, which returns a validated plan in the stage's own vocabulary.
// The helpers below turn plan pieces into real scene-document objects,
// clamping every number into the stage's safe ranges so a plan can never
// push an element off stage or hand the renderer a broken camera.

type ScenePlan = ApiResponse<typeof api, "ddInterpretPrompt">;
type PlanElement = ScenePlan["elements"][number];
type PlanShot = ScenePlan["shots"][number];
type PlanClip = ScenePlan["shots"][number]["actions"][number];
type PlanAddClip = ScenePlan["addActions"][number];

const clampNum = (v: number, lo: number, hi: number) =>
  Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const KIND_FALLBACK_COLORS: Record<string, string> = {
  box: "#8a8f98", wall: "#3d434f", window: "#8fb4cc", column: "#7a8087",
  cylinder: "#3f5a3a", table: "#6b4e30", chair: "#54402a", bar: "#5d4128",
  lamp: "#ffb46b", plane: "#4a4e57",
  tree: "#3f5a3a", bush: "#46603e", arch: "#7a7d78", stairs: "#7a7d78",
  roof: "#8a4a3a", fence: "#6e5844",
};

/** Plan positions clamp to just inside the stage (floor slabs may dip). */
function planPosition(p: Vec3): Vec3 {
  return {
    x: clampNum(p.x, -7.5, 7.5),
    y: clampNum(p.y, -0.5, 6),
    z: clampNum(p.z, -5.5, 5.5),
  };
}

function planElementToDoc(pe: PlanElement, colorSeed: number): DirectorElement {
  const el: DirectorElement = {
    id: uid("el"),
    kind: pe.kind,
    name: pe.name,
    position: planPosition(pe.position),
    rotationDeg: v3(0, pe.rotationY, 0),
    scale: v3(
      clampNum(pe.scale.x, 0.05, 14),
      clampNum(pe.scale.y, 0.05, 8),
      clampNum(pe.scale.z, 0.05, 14),
    ),
    color: HEX_COLOR.test(pe.color)
      ? pe.color
      : (KIND_FALLBACK_COLORS[pe.kind] ?? PALETTE[colorSeed % PALETTE.length]!),
    visible: true,
  };
  if (pe.kind === "mannequin") {
    el.poseId = pe.poseId ?? "stand";
    el.joints = {};
    el.heightM = clampNum(pe.heightM ?? 1.72, 1.4, 2.0);
    el.bodyType = pe.bodyType ?? bodyTypeOf(el);
  }
  return el;
}

function planCamToDoc(c: PlanShot["cameraStart"]): CamState {
  return {
    position: {
      x: clampNum(c.position.x, -14, 14),
      y: clampNum(c.position.y, 0.3, 9),
      z: clampNum(c.position.z, -14, 14),
    },
    target: {
      x: clampNum(c.target.x, -8, 8),
      y: clampNum(c.target.y, 0, 6),
      z: clampNum(c.target.z, -6, 6),
    },
    fov: clampNum(c.fov, 15, 90),
  };
}

interface PlanTarget {
  id: string;
  position: Vec3;
  rotationY: number;
}

function planClipToDoc(
  ac: PlanClip,
  shot: Shot,
  resolve: (name: string) => PlanTarget | undefined,
): ActionClip | null {
  const who = resolve(ac.elementName);
  if (!who) return null;
  const from = shot.elementStates[who.id]?.position ?? who.position;
  const fromRotY = shot.elementStates[who.id]?.rotationDeg.y ?? who.rotationY;
  const isMove = ac.action === "walk" || ac.action === "run";
  let to = { ...from };
  if (isMove) {
    if (ac.toPos) to = planPosition(ac.toPos);
    else if (ac.toName) {
      const target = resolve(ac.toName);
      if (target) to = { x: target.position.x, y: 0, z: target.position.z };
    }
    to = { ...to, y: 0 };
  }
  const startSec = clampNum(ac.startSec, 0, Math.max(shot.durationSec - 0.4, 0));
  const toRotY = isMove
    ? Math.round((Math.atan2(to.x - from.x, to.z - from.z) * 180) / Math.PI)
    : fromRotY;
  return {
    id: uid("act"),
    elementId: who.id,
    action: ac.action,
    startSec,
    durationSec: clampNum(ac.durationSec, 0.4, Math.max(shot.durationSec - startSec, 0.4)),
    from: { ...from },
    to,
    fromRotY,
    toRotY,
  };
}

function planShotToDoc(
  ps: PlanShot,
  resolve: (name: string) => PlanTarget | undefined,
): Shot {
  const shot: Shot = {
    id: uid("shot"),
    name: ps.name,
    startSec: 0,
    durationSec: clampNum(ps.durationSec, 1, 30),
    cameraMove: ps.cameraMove,
    cameraStart: planCamToDoc(ps.cameraStart),
    cameraEnd: planCamToDoc(ps.cameraEnd),
    cameraKeyframes: [],
    elementStates: {},
    actions: [],
    notes: "由提示词生成",
  };
  for (const st of ps.states) {
    const target = resolve(st.elementName);
    if (!target) continue;
    shot.elementStates[target.id] = {
      position: planPosition(st.position),
      rotationDeg: v3(0, st.rotationY, 0),
      poseId: st.poseId ?? undefined,
    };
  }
  for (const ac of ps.actions) {
    const clip = planClipToDoc(ac, shot, resolve);
    if (clip) shot.actions.push(clip);
  }
  return shot;
}

// ------------------------------------------------- 本地快速通道（免模型）
// Speed: a full model round-trip takes seconds, but a large share of
// describe-box prompts are unambiguous single-step instructions — add a
// person / prop, walk to somewhere, take a pose, delete something, open
// a new camera, switch the mood. Those are parsed locally into the exact
// same ScenePlan shape the model returns and applied through the same
// applyScenePlan path, so the result is identical, just instant. The
// parser is deliberately conservative: it only fires when the target
// element / role / prop is named unambiguously; anything else (a whole
// new scene, compound or vague requests) returns null and goes to the
// model as before.

type PlanPoseId = NonNullable<PlanElement["poseId"]>;

const POSE_KEYWORDS: { re: RegExp; pose: PlanPoseId; label: string }[] = [
  { re: /抱臂|抱胸|双手交叉/, pose: "armscross", label: "抱臂" },
  { re: /挥手|招手/, pose: "wave", label: "挥手" },
  { re: /指向|指着|指一下/, pose: "point", label: "指向" },
  { re: /跪下|跪着|下跪/, pose: "kneel", label: "跪下" },
  { re: /躺下|躺着/, pose: "lie", label: "躺下" },
  { re: /拥抱|抱一下|抱住/, pose: "hug", label: "拥抱" },
  { re: /倚靠|靠着|靠在/, pose: "lean", label: "倚靠" },
  { re: /低头/, pose: "headdown", label: "低头" },
  { re: /坐下|坐着|坐到|坐在/, pose: "sit", label: "坐下" },
  { re: /站立|站着|站好|起立/, pose: "stand", label: "站立" },
];

const ROLE_WORDS = [
  "服务员", "顾客", "客人", "店员", "厨师", "警察", "路人", "老人", "小孩",
  "男人", "女人", "男子", "女子", "男生", "女生", "男孩", "女孩",
];

const PROP_KEYWORDS: { re: RegExp; kind: PlanElement["kind"]; label: string; scale: Vec3; y: number }[] = [
  { re: /吧台|柜台/, kind: "bar", label: "吧台", scale: v3(2.6, 1, 0.9), y: 0 },
  { re: /吊灯|台灯|灯/, kind: "lamp", label: "吊灯", scale: v3(1, 1, 1), y: 2.6 },
  { re: /圆桌|餐桌|桌子|桌/, kind: "table", label: "圆桌", scale: v3(1, 1, 1), y: 0 },
  { re: /椅子|椅/, kind: "chair", label: "椅子", scale: v3(1, 1, 1), y: 0 },
  { re: /大树|树木|一棵树|种树/, kind: "tree", label: "大树", scale: v3(2.2, 3.2, 2.2), y: 0 },
  { re: /灌木|花丛|草丛/, kind: "bush", label: "灌木丛", scale: v3(1.4, 0.7, 1.1), y: 0 },
  { re: /楼梯|台阶/, kind: "stairs", label: "楼梯", scale: v3(1.8, 1.5, 3), y: 0 },
  { re: /拱门|月洞门/, kind: "arch", label: "拱门", scale: v3(2.2, 2.2, 0.35), y: 0 },
  { re: /围栏|栏杆|栅栏/, kind: "fence", label: "围栏", scale: v3(3, 1, 0.1), y: 0 },
  { re: /绿植|盆栽|植物/, kind: "cylinder", label: "绿植", scale: v3(0.55, 1.15, 0.55), y: 0 },
  { re: /沙发/, kind: "box", label: "沙发", scale: v3(1.9, 0.8, 0.85), y: 0 },
  { re: /窗户|窗/, kind: "window", label: "窗", scale: v3(2.2, 2.4, 0.06), y: 0 },
  { re: /柱子|立柱/, kind: "column", label: "立柱", scale: v3(0.4, 3, 0.4), y: 0 },
];

const MOOD_PRESETS: {
  re: RegExp;
  label: string;
  env: NonNullable<ScenePlan["environment"]>;
}[] = [
  {
    re: /夜晚|晚上|夜里|黑夜/,
    label: "夜晚",
    env: { mood: "night", keyIntensity: 2.2, ambientIntensity: 0.55, fogDensity: 0.028, keyColor: "#ffb46b" },
  },
  {
    re: /黄昏|傍晚|夕阳|日落/,
    label: "黄昏",
    env: { mood: "dusk", keyIntensity: 2.3, ambientIntensity: 0.65, fogDensity: 0.012, keyColor: "#ff9e5e" },
  },
  {
    re: /白天|白日|晴天|日间/,
    label: "白天",
    env: { mood: "day", keyIntensity: 2.6, ambientIntensity: 0.9, fogDensity: 0.004, keyColor: "#fff2df" },
  },
];

/** Longest element name appearing in the text (names can share prefixes). */
function findNamedElement(text: string, doc: SceneDoc, inPart?: string): DirectorElement | null {
  const hay = inPart ?? text;
  let best: DirectorElement | null = null;
  for (const el of doc.elements) {
    if (el.name && hay.includes(el.name) && (!best || el.name.length > best.name.length)) {
      best = el;
    }
  }
  return best;
}

/** Landmark words → the element they refer to （窗边/吧台/桌边…）. */
function findLandmark(text: string, doc: SceneDoc): DirectorElement | null {
  const rules: { re: RegExp; test: (e: DirectorElement) => boolean }[] = [
    { re: /窗/, test: (e) => e.kind === "window" || e.name.includes("窗") },
    { re: /门/, test: (e) => e.name.includes("门") },
    { re: /吧台|柜台/, test: (e) => e.kind === "bar" || e.name.includes("吧台") },
    { re: /桌/, test: (e) => e.kind === "table" || e.name.includes("桌") },
    { re: /椅/, test: (e) => e.kind === "chair" },
    { re: /灯/, test: (e) => e.kind === "lamp" },
  ];
  for (const r of rules) {
    if (r.re.test(text)) {
      const hit = doc.elements.find(r.test);
      if (hit) return hit;
    }
  }
  return null;
}

/** A ground spot ~`dist` m from `anchor`, on the side facing `from`. */
function spotNear(anchor: Vec3, from: Vec3, dist: number): Vec3 {
  const dx = from.x - anchor.x;
  const dz = from.z - anchor.z;
  const len = Math.hypot(dx, dz) || 1;
  return planPosition({
    x: anchor.x + (dx / len) * dist,
    y: 0,
    z: anchor.z + (dz / len) * dist,
  });
}

function freeSpot(doc: SceneDoc): Vec3 {
  const candidates = [
    v3(-3.4, 0, -1.2), v3(3.2, 0, 2.4), v3(0, 0, 2.8), v3(-2.6, 0, 2.4),
    v3(2.8, 0, -2.8), v3(-4.6, 0, 1.6), v3(4.8, 0, 0.6), v3(0, 0, -3.4),
  ];
  for (const c of candidates) {
    if (doc.elements.every((e) => Math.hypot(e.position.x - c.x, e.position.z - c.z) > 0.9)) {
      return c;
    }
  }
  return v3(0, 0, 0);
}

function emptyPlan(reply: string): ScenePlan {
  return {
    reply,
    mode: "modify",
    sceneName: null,
    environment: null,
    elements: [],
    removeElementNames: [],
    shots: [],
    addActions: [],
  };
}

/** Slim scene summary for the model (shared by the text-prompt and the
    image flows): names / kinds / rounded positions are all the planner
    needs to reference existing elements. */
function buildSlimSceneJson(doc: SceneDoc): string {
  const r1 = (n: number) => Math.round(n * 10) / 10;
  return JSON.stringify({
    name: doc.name,
    mood: doc.environment.mood,
    elements: doc.elements.map((e) => ({
      name: e.name,
      kind: e.kind,
      pos: [r1(e.position.x), r1(e.position.y), r1(e.position.z)],
      ...(e.kind === "mannequin" ? { pose: e.poseId ?? "stand" } : {}),
    })),
    shots: doc.shots.map((s) => ({ name: s.name, move: s.cameraMove, dur: s.durationSec })),
  });
}

/**
 * Normalizes any picked image file into the JPEG base64 payload the
 * vision inference accepts: everything is re-encoded through a canvas
 * (long side capped at `maxSide`, default 640 px), so HEIC / WebP /
 * BMP uploads and multi-megabyte phone photos all arrive as a bounded
 * JPEG — kept small on purpose: the picture only needs to be read for
 * layout, and a smaller payload uploads and infers faster （读图超时
 * 修复第三轮，作者 2026-11-17 三报：读图改为两步短请求后，发图再从
 * 768 压到 640，读布局足够、视觉 token 更少、上传更快；第一步失败
 * 时调用方会用 512 再压一档重试）。Rejects when the browser cannot
 * decode the file at all.
 */
async function fileToInferenceImage(
  file: File,
  maxSide = 640,
): Promise<{ dataBase64: string; mimeType: string }> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("image decode failed"));
      i.src = url;
    });
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight, 1));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const g = canvas.getContext("2d");
    if (!g) throw new Error("canvas unavailable");
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.72);
    const dataBase64 = dataUrl.split(",")[1] ?? "";
    if (!dataBase64) throw new Error("image encode failed");
    return { dataBase64, mimeType: "image/jpeg" };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Blob → base64 (no data: prefix), for shipping a recorded WebM
    through an action's dataBase64 field. */
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = typeof reader.result === "string" ? reader.result : "";
      const b64 = s.split(",")[1] ?? "";
      if (b64) resolve(b64);
      else reject(new Error("blob encode failed"));
    };
    reader.onerror = () => reject(new Error("blob read failed"));
    reader.readAsDataURL(blob);
  });
}

function localPlanForPrompt(
  rawText: string,
  doc: SceneDoc,
  selectedShotName: string | null,
): ScenePlan | null {
  const text = rawText.replace(/[\s。！!；;，,]+$/g, "");
  if (!text) return null;
  const shot = doc.shots.find((s) => s.name === selectedShotName) ?? doc.shots[0];
  const shotName = shot?.name ?? null;

  // --- walk / run to a target -------------------------------------------
  const moveVerb = text.match(/走到|走去|走向|走过去|跑到|跑去|跑向|跑过去|移动到|挪到|来到/);
  if (moveVerb && moveVerb.index != null) {
    const mover = findNamedElement(text, doc, text.slice(0, moveVerb.index + 2));
    if (mover && mover.kind === "mannequin") {
      const rest = text.slice(moveVerb.index + moveVerb[0].length);
      const action: PlanPoseId = moveVerb[0].startsWith("跑") ? "run" : "walk";
      let toPos: Vec3 | null = null;
      let targetLabel = "";
      if (/中央|中间|正中/.test(rest)) {
        toPos = v3(0, 0, 0);
        targetLabel = "舞台中央";
      } else {
        const target = findNamedElement(rest, doc) ?? findLandmark(rest, doc);
        if (target && target.id !== mover.id) {
          toPos = spotNear(target.position, mover.position, target.kind === "mannequin" ? 0.85 : 1.0);
          targetLabel = target.name;
        }
      }
      if (toPos) {
        const dist = Math.hypot(toPos.x - mover.position.x, toPos.z - mover.position.z);
        const plan = emptyPlan(`已让${mover.name}${action === "run" ? "跑" : "走"}到${targetLabel}。`);
        plan.addActions.push({
          elementName: mover.name,
          action,
          startSec: 0.3,
          durationSec: Math.round(Math.min(6, Math.max(0.8, dist / 1.3)) * 10) / 10,
          toName: null,
          toPos,
          shotName,
        });
        return plan;
      }
    }
    return null; // a move we cannot ground — let the model handle it
  }

  // --- delete ------------------------------------------------------------
  if (/删掉|删除|去掉|移除|拿掉/.test(text)) {
    const el = findNamedElement(text, doc) ?? findLandmark(text, doc);
    if (!el) return null;
    const plan = emptyPlan(`已删除${el.name}。`);
    plan.removeElementNames.push(el.name);
    return plan;
  }

  // --- mood / environment -------------------------------------------------
  const mood = MOOD_PRESETS.find((m) => m.re.test(text));
  if (mood && (/改成|换成|变成|调成|换到|切换|调到/.test(text) || text.length <= 7)) {
    const plan = emptyPlan(`已把氛围换成${mood.label}。`);
    plan.environment = mood.env;
    return plan;
  }

  // --- add a person ---------------------------------------------------------
  const addVerb = /加|添加|新增|多加|放|摆|来/.test(text);
  if (addVerb) {
    const role = ROLE_WORDS.find((w) => text.includes(w));
    const capture = text.match(/(?:加|添加|新增|来)(?:一)?(?:个|名|位)([^\s，。、]{1,5})/);
    const captured = capture?.[1];
    // Camera words are never a person's name: 「加一个机位」 must reach
    // the new-camera branch below, not become a mannequin named 机位.
    const isCameraWord = !!captured && /机位|镜头|摄影机|摄像机/.test(captured);
    const isPerson =
      !isCameraWord &&
      (!!role || /人/.test(text) ||
        (!!captured && !PROP_KEYWORDS.some((p) => p.re.test(captured))));
    if (isPerson) {
      const name = role ?? (captured && captured !== "人" ? captured : "人物");
      const anchor = findLandmark(text, doc);
      const position = anchor
        ? spotNear(anchor.position, v3(0, 0, 0), 1.1)
        : freeSpot(doc);
      const pose = POSE_KEYWORDS.find((p) => p.re.test(text));
      const plan = emptyPlan(
        `已添加${name}${anchor ? `（在${anchor.name}旁）` : ""}${pose ? `，${pose.label}` : ""}。`,
      );
      plan.elements.push({
        kind: "mannequin",
        name,
        position,
        rotationY: Math.round((Math.atan2(-position.x, -position.z) * 180) / Math.PI),
        scale: v3(1, 1, 1),
        color: PALETTE[doc.elements.length % PALETTE.length]!,
        poseId: pose?.pose ?? "stand",
        heightM: 1.72,
      });
      return plan;
    }
    // --- add a prop ------------------------------------------------------
    const prop = PROP_KEYWORDS.find((p) => p.re.test(text));
    if (prop) {
      const anchor = findLandmark(text.replace(prop.label, ""), doc);
      const base = anchor
        ? spotNear(anchor.position, v3(0, 0, 0), 1.2)
        : freeSpot(doc);
      const plan = emptyPlan(`已添加${prop.label}${anchor ? `（在${anchor.name}旁）` : ""}。`);
      plan.elements.push({
        kind: prop.kind,
        name: prop.label,
        position: { x: base.x, y: prop.y, z: base.z },
        rotationY: 0,
        scale: prop.scale,
        color: KIND_FALLBACK_COLORS[prop.kind] ?? "#8a8f98",
        poseId: null,
        heightM: null,
      });
      return plan;
    }
  }

  // --- pose for a named person ---------------------------------------------
  const pose = POSE_KEYWORDS.find((p) => p.re.test(text));
  if (pose) {
    const who = findNamedElement(text, doc);
    if (who && who.kind === "mannequin") {
      const plan = emptyPlan(`已让${who.name}${pose.label}。`);
      plan.addActions.push({
        elementName: who.name,
        action: pose.pose,
        startSec: 0.3,
        durationSec: 3,
        toName: null,
        toPos: null,
        shotName,
      });
      return plan;
    }
    return null;
  }

  // --- new camera / shot ------------------------------------------------------
  if (/镜头|机位/.test(text) && /新|加|建|创建|来一|开一/.test(text)) {
    const move = CAMERA_MOVES.find((m) => m.id !== "static" && text.includes(m.label));
    const moveId = (move?.id ?? "static") as PlanShot["cameraMove"];
    const subject =
      doc.elements.find((e) => e.kind === "mannequin") ?? doc.elements[0];
    const target = subject
      ? v3(subject.position.x, 1.1, subject.position.z)
      : v3(0, 1.1, 0);
    const dir = { x: 0.55, z: 0.83 };
    const start = {
      position: v3(target.x + dir.x * 5.2, 2.0, target.z + dir.z * 5.2),
      target,
      fov: 40,
    };
    let end = { position: { ...start.position }, target, fov: 40 };
    if (moveId === "push" || moveId === "zoom-in") {
      end = { position: v3(target.x + dir.x * 2.1, 1.5, target.z + dir.z * 2.1), target, fov: 36 };
    } else if (moveId === "pull") {
      end = { position: v3(target.x + dir.x * 8, 2.6, target.z + dir.z * 8), target, fov: 44 };
    } else if (moveId === "orbit" || moveId === "arc-left" || moveId === "arc-right") {
      const ang = ((moveId === "arc-right" ? -55 : 55) * Math.PI) / 180;
      const dx = start.position.x - target.x;
      const dz = start.position.z - target.z;
      end = {
        position: v3(
          target.x + dx * Math.cos(ang) - dz * Math.sin(ang),
          2.0,
          target.z + dx * Math.sin(ang) + dz * Math.cos(ang),
        ),
        target,
        fov: 40,
      };
    } else if (moveId === "crane-up") {
      end = { position: v3(start.position.x, 4.2, start.position.z), target, fov: 40 };
    } else if (moveId === "truck-left" || moveId === "pan-left") {
      end = { position: v3(start.position.x - 2.4, 2.0, start.position.z), target, fov: 40 };
    } else if (moveId === "truck-right" || moveId === "pan-right") {
      end = { position: v3(start.position.x + 2.4, 2.0, start.position.z), target, fov: 40 };
    }
    const plan = emptyPlan(`已新建镜头（${move?.label ?? "固定"}机位）。`);
    plan.shots.push({
      name: `镜头${doc.shots.length + 1} · ${move?.label ?? "固定"}`,
      durationSec: 4,
      cameraMove: moveId,
      cameraStart: start,
      cameraEnd: end,
      states: [],
      actions: [],
    });
    return plan;
  }

  return null;
}

export function DirectorDeskApp({
  onExit,
  canvasProjectId,
  nodeAssetId,
  jinjieProjectId,
  exitLabel = "返回九尾",
  roamEnabled = true,
}: {
  onExit: () => void;
  /* The way-back button's wording: the desk also opens from 九尾
     nodes (owner 2026-11-18), where home is 九尾， not the main
     canvas. Defaults to the main canvas's label. */
  exitLabel?: string;
  /* 漫游 (first/third-person roam) switch. The main canvas's desk
     （九尾白模） keeps it; 九尾's desk does not need it (owner
     2026-11-18: 「九尾的导演台不需要漫游」), so JinjieApp passes
     false — the roam entry points (view-menu item, the always-on
     bottom-right button) disappear there and roam can never start,
     while every other desk feature stays identical. */
  roamEnabled?: boolean;
  canvasProjectId?: number;
  /* Per-node independence (owner 2026-11-17): when the desk is
     opened from a canvas director NODE, it shows THAT node's own
     stage and nothing else's — every node is its own desk with its
     own scenes (dd_scenes rows stamped with the node's asset id),
     never shared with other nodes or with the standalone desk.
     Omitted (the header 「3D导演台」 switch) = the standalone desk
     pool, likewise walled off from every node. */
  nodeAssetId?: number;
  /* 九尾 node mode only: the jj project the desk's node lives in.
     JinjieApp passes it so 「导出视频」 can land the recording back
     on the 九尾 canvas (a new video node beside the desk node)
     instead of downloading — only the standalone desk （白模）
     downloads (owner 2026-11-18). The jj node id itself is
     nodeAssetId − JJ_DESK_OWNER_BASE (see JinjieApp). */
  jinjieProjectId?: number;
}) {
  const [tab, setTab] = useState<"stage" | "report" | "plan">("stage");
  const queryClient = useQueryClient();
  const ownerScope = nodeAssetId ?? null;
  const sceneKey = ["scene", ownerScope ?? 0] as const;
  const scenesKey = ["scenes", ownerScope ?? 0] as const;
  const scopeArgs =
    ownerScope != null ? { ownerAssetId: ownerScope } : {};

  const sceneQuery = useQuery({
    queryKey: sceneKey,
    queryFn: () => api.ddGetScene(scopeArgs),
  });
  const scenesQuery = useQuery({
    queryKey: scenesKey,
    queryFn: () => api.ddListScenes(scopeArgs),
  });
  // A scene explicitly picked in the switcher (or freshly created via
  // 「新建」). When set it overrides the default most-recent scene; every
  // stored scene stays reachable by id, so creating a new blank stage
  // never overwrites or deletes the previous one.
  const [picked, setPicked] = useState<{ id: number; doc: SceneDoc } | null>(null);
  const [creating, setCreating] = useState(false);
  const [sceneError, setSceneError] = useState<string | null>(null);

  const handleSceneSaved = useCallback(() => {
    /* 跟手优化（作者 2026-11-17）：自动保存每 ~900ms 就落一次，
     * 以前每次保存后连 ["scene"] 一起作废——把刚存好的整场场景
     * 又从服务端全量拉一遍，白白一趟往返还可能顶掉手头编辑的
     * 渲染。工作台手里就是最新场景，不需要回拉；只刷新场景
     * 列表（名字 / 更新时间）即可。 */
    queryClient.invalidateQueries({ queryKey: ["scenes", ownerScope ?? 0] });
  }, [queryClient, ownerScope]);

  // 「新建」: persist a fresh blank stage as its OWN scene row first
  // (empty timeline, zero shots, 16:9, the default deep blue-black grid
  // stage from blankSceneDoc), then switch to it. The previous scene's
  // row is untouched and stays in the switcher list.
  const handleNewScene = useCallback(async () => {
    if (creating) return;
    setCreating(true);
    setSceneError(null);
    try {
      const blank = blankSceneDoc();
      const sameName = (scenesQuery.data?.scenes ?? []).filter(
        (s) => s.name === blank.name || s.name.startsWith(`${blank.name} `),
      ).length;
      if (sameName > 0) blank.name = `${blank.name} ${sameName + 1}`;
      const res = await api.ddSaveScene({
        id: null,
        name: blank.name,
        doc: JSON.stringify(blank),
        ...(ownerScope != null ? { ownerAssetId: ownerScope } : {}),
      });
      setForceBlank(false);
      setPicked({ id: res.id, doc: blank });
      queryClient.invalidateQueries({ queryKey: ["scenes", ownerScope ?? 0] });
      queryClient.invalidateQueries({ queryKey: ["scene", ownerScope ?? 0] });
    } catch {
      setSceneError("新建失败，请检查网络后重试（当前场景没有改动）");
    } finally {
      setCreating(false);
    }
  }, [creating, queryClient, scenesQuery.data, ownerScope]);

  const handleSwitchScene = useCallback(
    async (id: number) => {
      setSceneError(null);
      try {
        const res = await api.ddGetSceneById({ id });
        if (!res.scene) {
          setSceneError("这个场景已经不存在了");
          queryClient.invalidateQueries({ queryKey: ["scenes", ownerScope ?? 0] });
          return;
        }
        const parsed = JSON.parse(res.scene.doc) as SceneDoc;
        retimeShots(parsed);
        setForceBlank(false);
        setPicked({ id: res.scene.id, doc: parsed });
      } catch {
        setSceneError("切换场景失败，请检查网络后重试");
      }
    },
    [queryClient],
  );
  const seedMut = useMutation({
    mutationFn: () => api.ddSeedContent({}),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["scene", ownerScope ?? 0] }),
  });

  useEffect(() => {
    if (sceneQuery.data && sceneQuery.data.scene === null && !seedMut.isPending && !seedMut.isSuccess) {
      seedMut.mutate();
    }
  }, [sceneQuery.data, seedMut]);

  /* Node mode (owner 2026-11-17, independence): a node that has no
     scene of its own yet gets its OWN blank stage created on first
     entry — stamped with the node's asset id, invisible to every
     other desk. Until that row exists the stage tab shows a loading
     / retry state, never another scope's scene and never an
     unscoped blank whose saves would land in the shared pool. */
  const [nodeInitFailed, setNodeInitFailed] = useState(false);
  const nodeInitTriedRef = useRef(false);
  const initNodeScene = useCallback(async () => {
    if (ownerScope == null) return;
    const blank = blankSceneDoc();
    try {
      const res = await api.ddSaveScene({
        id: null,
        name: blank.name,
        doc: JSON.stringify(blank),
        ownerAssetId: ownerScope,
      });
      setNodeInitFailed(false);
      setPicked({ id: res.id, doc: blank });
      queryClient.invalidateQueries({ queryKey: ["scenes", ownerScope] });
      queryClient.invalidateQueries({ queryKey: ["scene", ownerScope] });
    } catch {
      setNodeInitFailed(true);
    }
  }, [ownerScope, queryClient]);
  useEffect(() => {
    if (ownerScope == null) return;
    if (!sceneQuery.data || sceneQuery.data.scene !== null) return;
    if (picked !== null || nodeInitTriedRef.current) return;
    nodeInitTriedRef.current = true;
    void initNodeScene();
  }, [ownerScope, sceneQuery.data, picked, initNodeScene]);

  const doc = useMemo<SceneDoc | null>(() => {
    const raw = sceneQuery.data?.scene?.doc;
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as SceneDoc;
      retimeShots(parsed);
      return parsed;
    } catch {
      return null;
    }
  }, [sceneQuery.data]);
  const sceneId = sceneQuery.data?.scene?.id ?? null;
  // Nothing stored (or the stored doc failed to parse and the user chose
  // to start over): open on a blank stage — no demo scene is preloaded
  // any more; the user builds the scene themselves.
  const [forceBlank, setForceBlank] = useState(false);
  const blankDoc = useMemo(() => blankSceneDoc(), []);

  // 删除场景：删掉的是当前正在看的场景时，自动切到剩下的最近一个
  // 场景；一个都不剩时回到空白舞台。删的不是当前场景则画面不动，
  // 只刷新列表把它去掉。
  const handleDeleteScene = useCallback(
    async (id: number) => {
      setSceneError(null);
      try {
        const res = await api.ddDeleteScene({
          id,
          ...(ownerScope != null ? { ownerAssetId: ownerScope } : {}),
        });
        const currentId = picked?.id ?? sceneId;
        if (currentId === id) {
          const next = res.scenes[0];
          if (next) {
            const full = await api.ddGetSceneById({ id: next.id });
            if (full.scene) {
              const parsed = JSON.parse(full.scene.doc) as SceneDoc;
              retimeShots(parsed);
              setForceBlank(false);
              setPicked({ id: full.scene.id, doc: parsed });
            } else {
              setPicked(null);
              setForceBlank(true);
            }
          } else {
            setPicked(null);
            setForceBlank(true);
          }
        }
        queryClient.invalidateQueries({ queryKey: ["scenes", ownerScope ?? 0] });
        queryClient.invalidateQueries({ queryKey: ["scene", ownerScope ?? 0] });
      } catch {
        setSceneError("删除场景失败，请检查网络后重试");
        queryClient.invalidateQueries({ queryKey: ["scenes", ownerScope ?? 0] });
      }
    },
    [picked, sceneId, queryClient, ownerScope],
  );

  // One merged top row: on the stage tab the workbench's own top strip
  // carries the tab nav and the PHASE tag alongside the project name,
  // aspect, save state, preview switch and export buttons — everything
  // in a single row. The standalone header below only renders when no
  // workbench is on screen (report / plan tabs, stage loading / failed),
  // so the nav never disappears.
  const stageLoading =
    sceneQuery.isPending ||
    (sceneQuery.data?.scene === null && !seedMut.isSuccess && !seedMut.isError);
  const workbenchShown =
    tab === "stage" &&
    (picked !== null ||
      forceBlank ||
      doc !== null ||
      /* The unscoped blank-stage fallback exists only for the
         standalone desk; in node mode a node with no scene of its
         own shows the init state below instead (independence). */
      (ownerScope == null &&
        !stageLoading &&
        sceneQuery.data?.scene === null));
  const sceneSwitcherProps = {
    scenes: scenesQuery.data?.scenes ?? [],
    onNewScene: handleNewScene,
    onSwitchScene: handleSwitchScene,
    onDeleteScene: handleDeleteScene,
    onSceneSaved: handleSceneSaved,
    creating,
  };

  const tabButtons = (
    <>
      {/* 回画布：导演台以页内视图的形式放在九尾空间里，所以导航里带一个返回按钮。 */}
      <button
        type="button"
        onClick={onExit}
        data-tip={`${exitLabel}：离开导演台，回到画布`}
        data-tip-pos="below"
        aria-label={`${exitLabel}画布`}
        className="min-h-[34px] shrink-0 whitespace-nowrap rounded-md px-3 text-[13.5px] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)]/60 sm:px-4"
      >
        ← {exitLabel}
      </button>
      {(
        [
          ["stage", "导演台"],
          ["report", "研究报告"],
          ["plan", "实施计划"],
        ] as const
      ).map(([id, label]) => (
        <button
          key={id}
          type="button"
          onClick={() => setTab(id)}
          data-tip={
            id === "stage"
              ? "导演台：3D 舞台，在这里摆站位、机位和灯光"
              : id === "report"
                ? "研究报告：看 3D 导演台升级的调研报告"
                : "实施计划：看 3D 导演台的实施计划"
          }
          data-tip-pos="below"
          aria-pressed={tab === id}
          className={`min-h-[34px] rounded-md px-3 text-[13.5px] transition-colors sm:px-4 ${
            tab === id
              ? "bg-[var(--surface-alt)] font-medium text-[var(--text)] shadow-[inset_0_0_0_1px_var(--border)]"
              : "text-[var(--dim)] hover:bg-[var(--surface-alt)]/60 hover:text-[var(--text)]"
          }`}
        >
          {label}
        </button>
      ))}
    </>
  );
  const phaseTag = (
    <span className="ml-auto hidden font-mono text-[10.5px] tracking-[0.14em] text-[var(--dim)] sm:block">
      3D 导演台 · 已并入九尾
    </span>
  );

  return (
    <div
      className={
        tab === "stage"
          ? // 导演台打开就是全屏：整页占满视口高度、不整页滚动，
            // 3D 视口弹性撑满，控制区在视口下方自己的滚动区里。
            "director-scope flex h-dvh flex-col bg-[var(--bg)] text-[var(--text)]"
          : "director-scope min-h-screen bg-[var(--bg)] text-[var(--text)]"
      }
    >
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      {!workbenchShown && (
        <header className="sticky top-0 z-30 shrink-0 border-b border-[var(--border)] bg-[var(--surface)] pt-safe">
          <nav aria-label="主导航" className="desk-touch flex items-center gap-1 px-3 py-1.5">
            {tabButtons}
            {phaseTag}
          </nav>
        </header>
      )}

      <main
        className={
          tab === "stage"
            ? "flex min-h-0 w-full flex-1 flex-col"
            : "mx-auto w-full max-w-[1100px] px-3 pb-12 sm:px-4"
        }
      >
        {sceneError && tab === "stage" && (
          <div
            role="alert"
            className="flex shrink-0 items-center gap-3 border-b border-[var(--border)] bg-[#4a2b33] px-3 py-1.5 text-[13px] text-[#f3d9de] sm:px-4"
          >
            <span className="min-w-0 flex-1">{sceneError}</span>
            <button
              type="button"
              aria-label="关闭提示"
              data-tip="关闭提示：关掉这条错误提示"
              data-tip-pos="below"
              onClick={() => setSceneError(null)}
              className="min-h-[28px] shrink-0 rounded px-2 text-[var(--dim)] hover:text-[var(--text)]"
            >
              ✕
            </button>
          </div>
        )}
        {tab === "stage" &&
          (picked ? (
            <Workbench key={`picked-${picked.id}`} initialDoc={picked.doc} sceneId={picked.id} headerNav={tabButtons} headerTag={phaseTag} {...sceneSwitcherProps} canvasProjectId={canvasProjectId} ownerAssetId={ownerScope} jinjieProjectId={jinjieProjectId} onExitDesk={onExit} roamEnabled={roamEnabled} />
          ) : forceBlank ? (
            <Workbench key="blank" initialDoc={blankDoc} sceneId={null} headerNav={tabButtons} headerTag={phaseTag} {...sceneSwitcherProps} canvasProjectId={canvasProjectId} ownerAssetId={ownerScope} jinjieProjectId={jinjieProjectId} onExitDesk={onExit} roamEnabled={roamEnabled} />
          ) : sceneQuery.isPending ||
            (sceneQuery.data?.scene === null && !seedMut.isSuccess && !seedMut.isError) ? (
            <div className="py-20 text-center text-[var(--dim)]">
              <p className="text-[15px]">正在载入导演台…</p>
              <p className="mt-2 text-[13px]">打开就是空白舞台，场景由你自己搭；研究报告在上方页签里。</p>
            </div>
          ) : doc ? (
            <Workbench key={sceneId ?? 0} initialDoc={doc} sceneId={sceneId} headerNav={tabButtons} headerTag={phaseTag} {...sceneSwitcherProps} canvasProjectId={canvasProjectId} ownerAssetId={ownerScope} jinjieProjectId={jinjieProjectId} onExitDesk={onExit} roamEnabled={roamEnabled} />
          ) : ownerScope != null ? (
            /* Node mode with no scene of its own yet: the init above
               is creating this node's blank stage (or failed and is
               offering a retry). Never fall through to the shared
               blank workbench — that would save into the standalone
               pool and break the node's independence. */
            nodeInitFailed ? (
              <div className="py-20 text-center text-[var(--dim)]">
                <p>这个导演台节点自己的舞台初始化失败。</p>
                <button
                  type="button"
                  className="mt-3 min-h-[44px] rounded-md bg-[var(--accent)] px-4 py-2 font-medium text-white"
                  data-tip="重试：重新给这个导演台节点初始化它自己的舞台"
                  onClick={() => void initNodeScene()}
                >
                  重试
                </button>
              </div>
            ) : (
              <div className="py-20 text-center text-[var(--dim)]">
                <p className="text-[15px]">正在打开这个导演台节点自己的舞台…</p>
                <p className="mt-2 text-[13px]">每个导演台节点都完全独立：这里只显示这个节点自己的内容。</p>
              </div>
            )
          ) : sceneQuery.data?.scene === null ? (
            <Workbench key="blank" initialDoc={blankDoc} sceneId={null} headerNav={tabButtons} headerTag={phaseTag} {...sceneSwitcherProps} canvasProjectId={canvasProjectId} ownerAssetId={ownerScope} jinjieProjectId={jinjieProjectId} onExitDesk={onExit} roamEnabled={roamEnabled} />
          ) : (
            <div className="py-20 text-center text-[var(--dim)]">
              <p>场景载入失败。</p>
              <button
                type="button"
                className="mt-3 rounded-md bg-[var(--accent)] px-4 py-2 font-medium text-white"
                data-tip="用空白舞台打开：不加载失败的场景，直接开一个空白舞台"
                onClick={() => setForceBlank(true)}
              >
                用空白舞台打开
              </button>
            </div>
          ))}
        {tab === "report" && <ReportPage />}
        {tab === "plan" && <PlanPage />}
      </main>
    </div>
  );
}

// ===========================================================================

interface SceneListItem {
  id: number;
  name: string;
  updated_at: string;
}

function Workbench({
  initialDoc,
  sceneId: initialSceneId,
  headerNav,
  headerTag,
  scenes,
  onNewScene,
  onSwitchScene,
  onDeleteScene,
  onSceneSaved,
  creating,
  canvasProjectId,
  ownerAssetId,
  jinjieProjectId,
  onExitDesk,
  roamEnabled,
}: {
  initialDoc: SceneDoc;
  sceneId: number | null;
  headerNav: ReactNode;
  headerTag: ReactNode;
  scenes: SceneListItem[];
  onNewScene: () => void;
  onSwitchScene: (id: number) => void;
  onDeleteScene: (id: number) => void;
  onSceneSaved: () => void;
  creating: boolean;
  /* 「新建节点」用：进入导演台时所在的画布项目（从画布节点进入
     才有），与离开导演台的出口（建好节点后「回到画布查看」）。 */
  canvasProjectId?: number;
  /* Per-node independence (owner 2026-11-17): the canvas director
     node this desk belongs to (null = the standalone desk). Scene
     creates stamp it so a scene born inside this desk — autosave of
     a fresh blank, a demo reset, the copy made for 「新建节点」 —
     belongs to this node alone and to no other desk. */
  ownerAssetId?: number | null;
  /* 九尾 node mode only: the jj project id, threaded from
     DirectorDeskApp — with it, 「导出视频」 lands the recording on
     the 九尾 canvas instead of downloading. */
  jinjieProjectId?: number;
  onExitDesk: () => void;
  /* 漫游开关， from DirectorDeskApp: false （九尾） hides every roam
     entry point and enterRoam refuses to start. */
  roamEnabled: boolean;
}) {
  const [doc, setDoc] = useState<SceneDoc>(initialDoc);
  const [sceneId, setSceneId] = useState<number | null>(initialSceneId);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [viewMode, setViewMode] = useState<"director" | "camera">("director");
  // 漫游 (Atlas-style Explore): a layer on top of the director
  // view — WASD walks the eye through the scene at standing height.
  // 第一人称 = the camera IS the eye; 第三人称 = the camera trails
  // behind the walker and watches it move. V switches while roaming.
  const [roam, setRoam] = useState(false);
  const [roamPerson, setRoamPerson] = useState<"first" | "third">("first");
  // Roam entry flow (owner 2026-11-18): click 漫游 → a dialog picks
  // the character → the user clicks a ground point in the scene as
  // its start → roam controls that character. The character is a
  // real (temporary) mannequin element: it is created on placement
  // and removed again when roam ends （退出漫游，角色跟随消失）.
  const [roamPickOpen, setRoamPickOpen] = useState(false);
  const [roamPlacing, setRoamPlacing] = useState<CharacterPreset | null>(null);
  const [roamCharId, setRoamCharId] = useState<string | null>(null);
  /** "F 开窗 / F 关窗" prompt from StageCanvas (nearest openable). */
  const [roamHint, setRoamHint] = useState<string | null>(null);
  /** Roam cursor (owner 2026-11-18): hidden while roaming — moving
      the mouse turns the view (game-style pointer lock); Alt summons the cursor (StageCanvas
      reports the toggle here so the whole desk, HUD included, can
      hide / show the OS cursor together). */
  const [roamCursorShown, setRoamCursorShown] = useState(false);
  /** Whether the stage canvas actually holds the browser pointer
      lock (owner 2026-11-18, real-device report: on the owner's
      machine the host frame refuses the lock, so this stays false
      there — StageCanvas then turns the view by movement deltas
      plus edge-push, and the roam HUD says so). */
  const [roamLocked, setRoamLocked] = useState(false);
  // 取景框 (Viewfinder): rule-of-thirds / safe-frame overlay shown over
  // the camera view; the readout follows FOV changes live.
  const [viewfinderOn, setViewfinderOn] = useState(true);
  const [selectedElementId, setSelectedElementId] = useState<string | null>(
    () => initialDoc.elements.find((e) => e.kind === "mannequin")?.id ?? initialDoc.elements[0]?.id ?? null,
  );
  const [selectedShotId, setSelectedShotId] = useState<string | null>(initialDoc.shots[0]?.id ?? null);
  const [panel, setPanel] = useState<"props" | "shots" | "actions" | "env" | "ai">("props");
  const [toast, setToast] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [recording, setRecording] = useState(false);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  /* 节点模式导出中：录好的 WebM 正在往导演台节点上存。 */
  const [exporting, setExporting] = useState(false);
  /* 节点模式截图中：截图 PNG 正在往导演台节点上存。 */
  const [snapUploading, setSnapUploading] = useState(false);
  /* 截图已满（3 张）选择框：待存的截图 + 节点上现有三张的地址，
     作者选覆盖哪一张或取消（作者 2026-11-18 定）。 */
  const [shotChoice, setShotChoice] = useState<{ dataBase64: string; urls: string[] } | null>(null);
  /* 视频覆盖确认框：节点上已有导出视频时，再点导出视频先弹它，
     作者确认后才覆盖导出（作者 2026-11-18 定）。 */
  const [overwriteOpen, setOverwriteOpen] = useState(false);
  const [resetArm, setResetArm] = useState(false);
  // 场景切换下拉（自定义面板，原生 select 的选项里放不下删除键）：
  // 每行一个已有场景，行尾带「删除」；点删除先在行内变确认态，
  // 确认后才真删。deletingId 标记正在删除的那一行防重复点。
  const [switcherOpen, setSwitcherOpen] = useState(false);
  /* 手机顶栏收起（作者 2026-11-19）：手机上顶部控制面板默认收起成
     一条窄条（只留场景名 + 展开箭头），点箭头展开整块面板、再点
     收起；收起后 3D 视野占满。只影响 <sm 的显示，桌面版恒展开、
     不受这个状态影响。 */
  const [topBarOpen, setTopBarOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  // 快捷键说明弹窗（工具行「⌨ 快捷键」按键或按 ? 打开）。
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // 「新建节点」弹窗（顶栏按键，作者 2026-11-17 定做成真功能）：把
  // 当前导演台场景新建为画布上的导演台节点（stage3d 资产 + 它自己
  // 的场景行，场景行里写进当前场景的人物/道具/机位/灯光内容，与
  // 画布里新建导演台节点同款），落在所选项目画布的正中心
  // （director.ts 的通用落点规则 defaultNodePosition）。
  // canvasProjectId 是从画布节点进入导演台时带进来的所在项目，作
  // 预选；从顶栏「3D导演台」进入时没有，默认选最近更新的项目。
  // 作者 2026-11-18 定：这个功能只属于独立导演台（右上角白模，
  // 作者自己的空间）；从画布节点双击打开的导演台是该节点独立的
  // 一台，里面不出现「新建节点」——按键与弹窗在 ownerAssetId
  // 非空（节点模式）时都不渲染，下面的状态在节点模式下永不触发。
  const [nodeDialogOpen, setNodeDialogOpen] = useState(false);
  const [nodeName, setNodeName] = useState("");
  const [nodeProjectId, setNodeProjectId] = useState<number | null>(null);
  const [nodeError, setNodeError] = useState("");
  const [nodeCreated, setNodeCreated] = useState<{ projectTitle: string; title: string; contentError: string } | null>(null);
  const queryClient = useQueryClient();
  const canvasProjectsQuery = useQuery({
    queryKey: ["canvasProjects"],
    queryFn: () => api.jjListProjects({}),
    enabled: nodeDialogOpen,
  });
  // 九尾的项目没有只读 / 归档之分（jjListProjects 只返回未删除的
  // 项目），列出来的项目都能往里新建节点。
  const nodeProjects = canvasProjectsQuery.data?.projects ?? [];
  const openNodeDialog = () => {
    setNodeName(doc.name);
    setNodeError("");
    setNodeCreated(null);
    setNodeProjectId(canvasProjectId ?? null);
    setNodeDialogOpen(true);
  };
  // 项目列表到达后补预选：优先进入导演台时所在的项目，否则最近
  // 更新的项目（listProjects 最新在前）；已选且仍有效则不动。
  useEffect(() => {
    if (!nodeDialogOpen || nodeProjects.length === 0) return;
    if (nodeProjectId != null && nodeProjects.some((p) => p.id === nodeProjectId)) return;
    const preferred = nodeProjects.find((p) => p.id === canvasProjectId) ?? nodeProjects[0];
    if (preferred) setNodeProjectId(preferred.id);
  }, [nodeDialogOpen, nodeProjects, nodeProjectId, canvasProjectId]);
  /* 预选的稳妥版（修：弹窗确认键一直灰着点不动——上一轮审核探针
     就因此没点到确认键）：effect 补预选若没落上，nodeProjectId
     一直是 null，确认键就一直禁用，可下拉框靠浏览器默认显示着
     第一个项目，看着像选好了。这里直接按同一规则在渲染时算出
     有效项目：手动选过且仍在列表里就用它，否则进入导演台时所
     在的项目，再否则列表第一个。下拉框显示、确认键可用与真正
     新建用的项目全走这个值，不再单靠 effect 有没有跑到。 */
  const effectiveNodeProjectId =
    nodeProjectId != null && nodeProjects.some((p) => p.id === nodeProjectId)
      ? nodeProjectId
      : (nodeProjects.find((p) => p.id === canvasProjectId)?.id ??
        nodeProjects[0]?.id ??
        null);
  /* 回画布零等待（作者 2026-11-17：「我点新建节点的时候画布就已经
     新建了，我回到画布的时候就在，不要回到画布了还得等一会节点才
     出来」）：节点在服务端一建好，就立刻把这条节点塞进画布那份
     [\"assets\", 项目] 缓存（缓存里还没有它时），并在后台把该项目
     的节点列表重新拉一遍对齐权威数据——用户还留在导演台里时就
     备好了，点「回到画布查看」或退出导演台，节点第一帧就在画布
     上，不再等画布自己慢慢刷新。若该项目还没进过画布、缓存不
     存在，就预拉一份完整列表暖好缓存，效果一样。 */
  type CanvasNodeRow = ApiResponse<typeof api, "jjGetProject">["nodes"][number];
  const seedCanvasAsset = (projectId: number, entry: CanvasNodeRow) => {
    const key = ["jj-project", projectId] as const;
    const cached = queryClient.getQueryData<{ nodes: CanvasNodeRow[] }>([
      ...key,
    ]);
    if (cached) {
      if (!cached.nodes.some((a) => a.id === entry.id)) {
        queryClient.setQueryData<{ nodes: CanvasNodeRow[] }>([...key], {
          ...cached,
          nodes: [...cached.nodes, entry],
        });
      }
      void queryClient.refetchQueries({ queryKey: [...key], type: "all" });
    } else {
      void queryClient.fetchQuery({
        queryKey: [...key],
        queryFn: () => api.jjGetProject({ id: projectId }),
      });
    }
  };
  const createNodeMut = useMutation({
    mutationFn: async () => {
      const targetProjectId = effectiveNodeProjectId;
      if (targetProjectId == null) throw new Error("先选一个画布项目");
      const title = nodeName.trim() || doc.name;
      const pos = defaultNodePosition();
      const { node: createdNode } = await api.jjCreateNode({
        projectId: targetProjectId,
        kind: "stage3d",
        /* 落点按通用规则取画布正中心，卡片中心对齐该点。 */
        x: pos.x - 176,
        y: pos.y - 192,
      });
      /* 名称与导演台节点的标准大卡尺寸（352×384）随后补上：
         jjCreateNode 出生时是默认名与默认尺寸，再用 jjUpdateNode
         改到弹窗里定的名字与尺寸。 */
      await api.jjUpdateNode({ id: createdNode.id, title, w: 352, h: 384 });
      const asset: CanvasNodeRow = { ...createdNode, title, w: 352, h: 384 };
      /* 节点在服务端已经建好了——这一刻就把它放进画布缓存，不等
         下面场景内容写完，更不等用户回到画布（见 seedCanvasAsset
         的注释）。jjCreateNode 返回的节点行就是画布缓存要的
         形状，z 由服务端按最大值 +1 定好，权威值随后由后台
         刷新对齐。 */
      seedCanvasAsset(targetProjectId, asset);
      /* 把当前场景的内容写进新节点的场景行（作者 2026-11-17 定：
         点了新建节点就和在画布里新建一样落在画布中央，而且这个
         新建的导演台里面的内容就是刚刚在导演台内做的）。转换按
         视口当前时刻的求值状态做——人物（站位/朝向/姿势/动作/
         轨迹）、道具、墙体、每个分镜的机位、三灯与环境都带过去；
         节点连线 / @ 给生成当参考时，用的就是这份内容。写入失败
         时节点仍在，如实把原因带回弹窗，不假装写进去了。 */
      let contentError = "";
      try {
        /* Independence (owner 2026-11-17): the new node's own desk
           stage is a full COPY of the current scene, stamped as that
           node's own — opening the node later shows exactly what was
           just built here, and from then on the node's desk and this
           desk evolve separately, never shared. In 九尾 the stamp
           is the JJ_DESK_OWNER_BASE-offset id — the same scope the
           canvas uses when it opens this node's desk — and this
           scene copy is also what generation reads as the node's
           reference. */
        await api.ddSaveScene({
          id: null,
          name: doc.name,
          doc: JSON.stringify(doc),
          ownerAssetId: 1_000_000_000 + asset.id,
        });
      } catch (e) {
        contentError = e instanceof Error ? e.message : "场景内容写入失败";
      }
      const project = nodeProjects.find((p) => p.id === targetProjectId);
      return { projectTitle: project?.name ?? "", title, contentError };
    },
    onSuccess: (r) => {
      setNodeCreated(r);
      setNodeError("");
      queryClient.invalidateQueries({ queryKey: ["jj-project"] });
      /* 场景行也趁用户还留在导演台时在后台拉好：回到画布点开这个
         新节点进导演台时，它的场景直接就是写好的内容，不再等。 */
      if (effectiveNodeProjectId != null) {
        void queryClient.refetchQueries({
          queryKey: ["jj-project", effectiveNodeProjectId],
          type: "all",
        });
      }
    },
    onError: (e) => setNodeError(e instanceof Error ? e.message : "新建失败，请重试"),
  });
  // 「导演视角操作」说明弹窗（即梦式键位图：WASD/QE 移动、JKL 旋转、
  // Shift 加速），工具行按键打开。
  const [viewHelpOpen, setViewHelpOpen] = useState(false);
  // Director-camera FOV (the axis widget badge follows it; the stage
  // reports changes from FOV keys / Ctrl+wheel / pinch / reset).
  const [directorFov, setDirectorFov] = useState(46);
  // updream 式视口 chrome 状态：工具模式 / 显示模式 / 四视图 / 模型库 /
  // 摄影机创建 / 底部 AI 描述框。
  const [toolMode, setToolMode] = useState<ToolMode>("select");
  // 机位选中：对象树点机位行或视口点摄影机本体时置真，三轴手柄改挂到
  // 选中镜头的机位上（移动/旋转/缩放分别改位置/朝向/视野）；选中任何
  // 元素时自动清掉（下面的 effect 与各选择入口保证互斥）。
  const [camSelected, setCamSelected] = useState(false);
  const [displayMode, setDisplayMode] = useState<DisplayMode>("solid");
  const [quadView, setQuadView] = useState(false);
  const [modelLibOpen, setModelLibOpen] = useState(false);
  const [camCreate, setCamCreate] = useState<{
    view: { position: Vec3; target: Vec3; fov: number };
    preview: string | null;
  } | null>(null);
  const [aiText, setAiText] = useState("");
  const [aiMode, setAiMode] = useState<"ask" | "do">("do");
  const [aiBusy, setAiBusy] = useState(false);
  const [aiReply, setAiReply] = useState<string | null>(null);
  // The prompt box is collapsed by default: only the 「AI 对话」 toggle
  // floats over the viewport; the box itself opens above the viewport on
  // demand and never resizes it.
  const [aiChatOpen, setAiChatOpen] = useState(false);
  // Live progress line while the model path runs (the local fast path is
  // instant and never sets this).
  const [aiStatus, setAiStatus] = useState<string | null>(null);
  // Jimeng-style additions: shots whose frustum is hidden via the object
  // tree eye toggle, and the preset-pose / pose-editor dialogs.
  const [hiddenCams, setHiddenCams] = useState<Set<string>>(new Set());
  const [poseLibElId, setPoseLibElId] = useState<string | null>(null);
  const [poseEditElId, setPoseEditElId] = useState<string | null>(null);
  // 即梦式绘制路径：drawPath 非空时视口点击地面往 pathDraft 里加点，
  // 完成时把折线落成当前镜头里该元素的一条带 path 的动作片段。
  const [drawPath, setDrawPath] = useState<{ elementId: string; kind: DrawPathKind; clickOnly?: boolean } | null>(null);
  const [pathDraft, setPathDraft] = useState<Vec3[]>([]);
  // 机位轨迹绘制 (owner 2026-11-18): while non-null, the active
  // click-only drawing (drawPath with the "__camera__" sentinel)
  // collects waypoints for this shot's camera position path or
  // look-at path; finishing writes cameraPath / cameraTargetPath.
  const [camDraw, setCamDraw] = useState<{ shotId: string; which: "position" | "target" } | null>(null);
  // 画轨迹选动作 (owner 2026-11-18): when a drawn trajectory lands on
  // a character that has NO action clip to bind to, the path is held
  // here while a dialog asks which action performs along it — never
  // a silent default to 行走. The picked action is written into the
  // new clip, and the clip's action stays changeable afterwards
  // (the timeline clip editor's 动作 select).
  const [pathPick, setPathPick] = useState<{
    elementId: string;
    shotId: string;
    pts: Vec3[];
    startSec: number;
  } | null>(null);
  const [pathPickAction, setPathPickAction] = useState("");
  // 标记轨迹模式：时间轴对象行里开启后，「标记当前帧」把元素此刻的站位
  // 按播放头时间记进当前镜头的 marks。
  const [markModeElId, setMarkModeElId] = useState<string | null>(null);
  // 添加动作 dialog: opened by the timeline's ＋ 添加动作 / object-row ＋ /
  // double-click / 将动作添加到时间轴 — the user picks from the full
  // action list first; nothing is added silently.
  const [addDlg, setAddDlg] = useState<{ elId: string; action: string } | null>(null);
  // 添加动作弹窗的生成页签状态：文本生成 / 根据轨迹生成 / 本地导入。
  const [addTab, setAddTab] = useState<"preset" | "text" | "track">("preset");
  const [genPrompt, setGenPrompt] = useState("");
  const [genBusy, setGenBusy] = useState(false);
  const [genDef, setGenDef] = useState<CustomActionDef | null>(null);
  const [genReply, setGenReply] = useState("");
  const [trackPrompt, setTrackPrompt] = useState("");
  const [trackSrcKey, setTrackSrcKey] = useState<string>("");
  const [trackSpeedId, setTrackSpeedId] = useState<string>("normal");
  const [trackBusy, setTrackBusy] = useState(false);
  const [trackDef, setTrackDef] = useState<CustomActionDef | null>(null);
  const [trackReply, setTrackReply] = useState("");
  // 生成动作预览：在视口人物身上实时采样播放（写关节 + 关闭时恢复快照，
  // 与姿势库取帧预览同一套办法）。
  const [genPreview, setGenPreview] = useState<{
    elId: string;
    def: CustomActionDef;
    playing: boolean;
    phase: number;
    startedAt: number;
    basePhase: number;
  } | null>(null);
  const genSnapshotRef = useRef<{
    elId: string;
    joints: Partial<Record<JointName, Vec3>> | undefined;
    poseRootY: number | undefined;
    shotState: Shot["elementStates"][string] | undefined;
  } | null>(null);
  // 文本生成模型弹窗（模型库里打开）。
  const [modelGenOpen, setModelGenOpen] = useState(false);
  const [modelGenPrompt, setModelGenPrompt] = useState("");
  const [modelGenBusy, setModelGenBusy] = useState(false);
  // 根据图片创建空间： the picked image lives in its own state,
  // separate from whether the dialog is open, so closing the dialog
  // and reopening it keeps the uploaded picture (preview + mode)
  // instead of starting from an empty picker （作者 2026-11-17:
  // 「关闭再打开，要保留我上传的图片」). The image itself is only
  // read when 生成 is pressed.
  const [imgDlg, setImgDlg] = useState<{
    file: File | null;
    url: string | null;
    mode: "replace" | "insert";
  }>({ file: null, url: null, mode: "replace" });
  const [imgDlgOpen, setImgDlgOpen] = useState(false);
  const [imgBusy, setImgBusy] = useState(false);
  // 选图框拖拽高亮：作者从文件管理器把图片直接拖进来时，框边亮起
  // 提示「松手放下即可」，drop 后走与点选文件完全相同的入库路径。
  const [imgDragOver, setImgDragOver] = useState(false);
  const pickImgFile = useCallback((f: File | null | undefined) => {
    if (!f) return;
    if (!f.type.startsWith("image/")) {
      setImgError(`「${f.name}」不是图片文件，请拖入或选择一张图片（场景照片、效果图、截图都可以）。`);
      return;
    }
    setImgError(null);
    setImgDlg((cur) => {
      if (cur.url) URL.revokeObjectURL(cur.url);
      return { ...cur, file: f, url: URL.createObjectURL(f) };
    });
  }, []);
  // Last image-build failure, shown inside the dialog itself: a failed
  // run used to just reset the button with one transient toast, which
  // read as "没反应" — the real reason now stays visible until retry.
  const [imgError, setImgError] = useState<string | null>(null);
  // Live mirror of the open dialog for the async build: the user may
  // close the dialog mid-build （搭建 continues in the background), so
  // runImageScene checks this ref on completion instead of assuming
  // the dialog is still open. Null whenever the dialog is closed.
  const imgDlgRef = useRef<typeof imgDlg | null>(null);
  useEffect(() => {
    imgDlgRef.current = imgDlgOpen ? imgDlg : null;
  }, [imgDlg, imgDlgOpen]);
  // Closing the dialog NEVER cancels a running build: the picked file
  // and mode were captured when 生成 was pressed, the build finishes
  // in the background and applies itself to the stage when done.
  // Closing also keeps the picked image: the preview object URL is
  // only revoked when a different picture replaces it, so reopening
  // the dialog shows the same uploaded picture again.
  const closeImgDlg = useCallback(() => {
    setImgDlgOpen(false);
    setImgError(null);
    setImgDragOver(false);
  }, []);
  // 选中人物头顶的屏幕锚点（StageCanvas 投影回传），浮动快捷钮定位用。
  const [selAnchor, setSelAnchor] = useState<{ x: number; y: number } | null>(null);
  // 打开动作素材库前的姿势快照：取帧预览会实时改人物，取消时按快照还原。
  const poseLibSnapshotRef = useRef<{
    elId: string;
    poseId?: string;
    joints?: Partial<Record<JointName, Vec3>>;
    poseRootY?: number;
    shotState?: { position: Vec3; rotationDeg: Vec3; poseId?: string; rootY?: number };
  } | null>(null);
  // 双预演 （静态 / 动态）: static edits and shows the base arrangement;
  // switching static -> dynamic asks first (Jimeng's confirm dialog).
  const [previewMode, setPreviewMode] = useState<"static" | "dynamic">("dynamic");
  const [staticDlg, setStaticDlg] = useState(false);
  const [staticOk, setStaticOk] = useState(false);
  // Timeline: loop / frame rate / speed / zoom (px per second).
  const [loop, setLoop] = useState(false);
  const loopRef = useRef(false);
  loopRef.current = loop;
  const [fps, setFps] = useState(30);
  const [speed, setSpeed] = useState(1);
  const [tlZoom, setTlZoom] = useState(90);
  // The timeline clip currently selected (edge-drag / × / Delete target).
  const [selectedClip, setSelectedClip] = useState<{ shotId: string; clipId: string } | null>(null);
  // Path-point editing （点线点）: the clip whose waypoints are being
  // edited in the viewport, with the draft points (committed on 完成）.
  const [pathEdit, setPathEdit] = useState<{ shotId: string; clipId: string; points: Vec3[] } | null>(null);
  const [pathEditSel, setPathEditSel] = useState<number | null>(null);
  // Camera PiP window （机位小窗） + split preview （分屏预览）.
  const [pipOpen, setPipOpen] = useState(true);
  const [pipSource, setPipSource] = useState<"timeline" | "shot">("shot");
  // Collapsible rails: left assets / right object+properties / bottom
  // timeline all start OPEN; each rail's edge arrow button collapses it
  // to just the arrow tab flush against that edge (and back).
  /* All three sheets start CLOSED at every screen size (owner
     2026-11-17, same rule as the main canvas rails): opening the
     desk shows only the three edge arrows; a sheet opens only when
     its arrow is clicked. Under 1024px the two side sheets are
     mutually exclusive (see their toggles). */
  const [leftOpen, setLeftOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(false);
  const [bottomOpen, setBottomOpen] = useState(false);
  // Measured height of the bottom overlay (arrow tab + timeline sheet).
  // The viewport stays full-bleed underneath; only its bottom-anchored
  // chrome (prompt box, view switch, axis widget) docks above the sheet
  // via the --dock CSS variable, so nothing is ever covered by it.
  const [dockH, setDockH] = useState(0);
  const bottomDockRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = bottomDockRef.current;
    if (!el) return;
    const measure = () => setDockH(Math.round(el.getBoundingClientRect().height));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Same docking horizontally: the measured widths of the left / right
  // overlay groups (panel + arrow tab) feed --dock-l / --dock-r, and the
  // viewport's edge chrome shifts clear of whichever sheet is open.
  const [dockL, setDockL] = useState(0);
  const [dockR, setDockR] = useState(0);
  const leftDockRef = useRef<HTMLDivElement>(null);
  const rightDockRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const l = leftDockRef.current;
    const r = rightDockRef.current;
    if (!l || !r) return;
    const measure = () => {
      // Narrow screens: an open sheet covers most of the stage, so the
      // chrome does not chase it (that pushed the prompt box off the
      // right edge) — docking counts only the 24px arrow tab, and the
      // sheet simply covers the chrome beneath it until closed.
      const narrow = window.innerWidth < 1024;
      setDockL(narrow ? 24 : Math.round(l.getBoundingClientRect().width));
      setDockR(narrow ? 24 : Math.round(r.getBoundingClientRect().width));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(l);
    ro.observe(r);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  // Narrow screens: the two side sheets together are wider than the
  // viewport itself, so both cannot stay open at once — the right sheet
  // starts closed (left assets + timeline stay open by default, as on
  // desktop) and opening one side closes the other.
  useEffect(() => {
    if (window.innerWidth < 1024) {
      setRightOpen(false);
    }
  }, []);
  const [splitView, setSplitView] = useState(false);
  const [pipMenuOpen, setPipMenuOpen] = useState(false);
  // Viewport chrome: name labels （眼睛）, gizmo snap （吸附）, view menu.
  const [labelsOn, setLabelsOn] = useState(true);
  const [gizmoSnap, setGizmoSnap] = useState(false);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const importFileRef = useRef<HTMLInputElement>(null);

  const stageRef = useRef<StageHandle>(null);
  const historyRef = useRef<string[]>([]);
  const futureRef = useRef<string[]>([]);
  const [, setHistTick] = useState(0);
  const skipSaveRef = useRef(true);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);

  const total = totalDuration(doc);
  const selectedShot = doc.shots.find((s) => s.id === selectedShotId) ?? null;
  const selectedElement = doc.elements.find((e) => e.id === selectedElementId) ?? null;
  // Selecting any element (tree, viewport, add flows) ends the camera
  // selection, so the gizmo never has two masters.
  useEffect(() => {
    if (selectedElementId) setCamSelected(false);
  }, [selectedElementId]);
  const currentShotInfo = useMemo(() => {
    const ev = evaluate(doc, time);
    return { shot: ev.shot, index: ev.shotIndex, local: ev.shotLocal, camFov: Math.round(ev.camera.fov) };
  }, [doc, time]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2800);
  }, []);

  // Slider drags fire dozens of updates per gesture. With a gestureKey,
  // only the first update of a burst (same key, <1.5 s apart) pushes an
  // undo snapshot, so one slider drag = one undo step. Previously every
  // slider passed { history: false } and could never be undone at all.
  const gestureRef = useRef<{ key: string; at: number } | null>(null);

  const updateDoc = useCallback(
    (fn: (d: SceneDoc) => void, opts?: { history?: boolean; gestureKey?: string }) => {
      const now = Date.now();
      let push = opts?.history !== false;
      if (opts?.gestureKey) {
        const g = gestureRef.current;
        if (push && g && g.key === opts.gestureKey && now - g.at < 1500) push = false;
        gestureRef.current = { key: opts.gestureKey, at: now };
      } else if (push) {
        gestureRef.current = null;
      }
      const doPush = push;
      setDoc((prev) => {
        if (doPush) {
          historyRef.current.push(JSON.stringify(prev));
          if (historyRef.current.length > 50) historyRef.current.shift();
          futureRef.current = [];
          setHistTick((t) => t + 1);
        }
        const next = cloneDoc(prev);
        fn(next);
        retimeShots(next);
        return next;
      });
      setDirty(true);
    },
    [],
  );

  const undo = useCallback(() => {
    const prev = historyRef.current.pop();
    if (!prev) return;
    setDoc((cur) => {
      futureRef.current.push(JSON.stringify(cur));
      return JSON.parse(prev) as SceneDoc;
    });
    setDirty(true);
    setHistTick((t) => t + 1);
  }, []);

  const redo = useCallback(() => {
    const next = futureRef.current.pop();
    if (!next) return;
    setDoc((cur) => {
      historyRef.current.push(JSON.stringify(cur));
      return JSON.parse(next) as SceneDoc;
    });
    setDirty(true);
    setHistTick((t) => t + 1);
  }, []);

  // ------------------------------------------- replace whole doc (undoable)
  const replaceDoc = useCallback(
    (next: SceneDoc, msg: string) => {
      setDoc((prev) => {
        historyRef.current.push(JSON.stringify(prev));
        if (historyRef.current.length > 50) historyRef.current.shift();
        futureRef.current = [];
        return cloneDoc(next);
      });
      setHistTick((t) => t + 1);
      setDirty(true);
      setPlaying(false);
      setSelectedShotId(next.shots[0]?.id ?? null);
      setSelectedElementId(next.elements.find((e) => e.kind === "mannequin")?.id ?? null);
      stageRef.current?.seek(0);
      setTime(0);
      showToast(msg);
    },
    [showToast],
  );

  const resetMut = useMutation({
    mutationFn: () =>
      api.ddResetDemoScene(
        ownerAssetId != null ? { ownerAssetId } : {},
      ),
    onSuccess: (res) => {
      try {
        const parsed = JSON.parse(res.doc) as SceneDoc;
        retimeShots(parsed);
        setSceneId(res.id);
        onSceneSaved();
        replaceDoc(parsed, "已恢复演示场景《雨夜咖啡馆》（可用撤销回到刚才的场景）");
      } catch {
        showToast("恢复失败：演示场景数据异常");
      }
    },
    onError: () => showToast("恢复失败，请检查网络后重试"),
  });

  const importJson = useCallback(
    (file: File) => {
      file
        .text()
        .then((text) => {
          try {
            const raw = JSON.parse(text) as Partial<SceneDoc>;
            if (!raw || !Array.isArray(raw.elements) || !Array.isArray(raw.shots)) {
              throw new Error("shape");
            }
            for (const el of raw.elements) {
              if (!el.id || !el.position || isOutsideStage(el.position)) {
                throw new Error("bounds");
              }
            }
            const next: SceneDoc = {
              version: 2,
              name: typeof raw.name === "string" && raw.name ? raw.name : "导入场景",
              aspect: raw.aspect === "9:16" ? "9:16" : "16:9",
              environment: raw.environment ?? {
                mood: "night",
                keyIntensity: 2.2,
                ambientIntensity: 0.55,
                fogDensity: 0.028,
                keyColor: "#ffb46b",
              },
              elements: raw.elements,
              shots: raw.shots.map((s) => ({
                ...s,
                cameraKeyframes: s.cameraKeyframes ?? [],
                elementStates: s.elementStates ?? {},
                actions: s.actions ?? [],
              })),
            };
            retimeShots(next);
            replaceDoc(next, `已导入场景「${next.name}」（可用撤销回到刚才的场景）`);
          } catch {
            showToast("导入失败：文件不是有效的场景 JSON，或有元素位置超出舞台范围");
          }
        })
        .catch(() => showToast("导入失败：读不到所选文件"));
    },
    [replaceDoc, showToast],
  );

  // ------------------------------------------------------------ autosave
  const saveMut = useMutation({
    mutationFn: (args: { id: number | null; name: string; doc: string }) =>
      api.ddSaveScene({
        id: args.id,
        name: args.name,
        doc: args.doc,
        ...(ownerAssetId != null ? { ownerAssetId } : {}),
      }),
    onSuccess: (res) => {
      setSceneId(res.id);
      setSavedAt(new Date(res.updated_at).toLocaleTimeString("zh-CN", { hour12: false }));
      setDirty(false);
      onSceneSaved();
    },
    onError: () => {
      // Keep the doc marked dirty so the unmount/pagehide flush retries
      // the save instead of silently dropping the edit (audit S3-4).
      dirtyRef.current = true;
      setDirty(true);
      showToast("保存失败，请检查网络后重试");
    },
  });
  const saveMutRef = useRef(saveMut);
  saveMutRef.current = saveMut;
  const sceneIdRef = useRef(sceneId);
  sceneIdRef.current = sceneId;
  // Latest doc + dirty flag in refs, so a pending debounced save can be
  // flushed when the workbench unmounts (switching to the report/plan tab
  // unmounts it). Without this flush, an edit made inside the 900 ms
  // debounce window — e.g. a freshly placed camera keyframe — was silently
  // lost and never reached the server (audit finding B).
  const latestDocRef = useRef(doc);
  const dirtyRef = useRef(false);

  useEffect(() => {
    latestDocRef.current = doc;
    if (skipSaveRef.current) {
      skipSaveRef.current = false;
      return;
    }
    dirtyRef.current = true;
    const h = window.setTimeout(() => {
      dirtyRef.current = false;
      saveMutRef.current.mutate({
        id: sceneIdRef.current,
        name: doc.name,
        doc: JSON.stringify(doc),
      });
    }, 900);
    return () => window.clearTimeout(h);
  }, [doc]);

  useEffect(() => {
    const flush = () => {
      if (!dirtyRef.current) return;
      dirtyRef.current = false;
      const latest = latestDocRef.current;
      void saveMutRef.current
        .mutateAsync({
          id: sceneIdRef.current,
          name: latest.name,
          doc: JSON.stringify(latest),
        })
        .catch(() => undefined);
    };
    // pagehide covers closing/refreshing the page itself — the unmount
    // flush alone only covered switching tabs inside the app (S3-4).
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, []);

  // ------------------------------------------------------------ transport
  const seek = useCallback((t: number) => {
    const clamped = Math.min(Math.max(t, 0), totalDuration(doc));
    stageRef.current?.seek(clamped);
    setTime(clamped);
  }, [doc]);

  const togglePlay = useCallback(() => {
    if (!playing && time >= total - 0.05) seek(0);
    setPlaying((p) => !p);
  }, [playing, time, total, seek]);

  const selectShot = useCallback(
    (shot: Shot, opts?: { seekTo?: boolean }) => {
      setSelectedShotId(shot.id);
      if (opts?.seekTo !== false) seek(shot.startSec + 0.01);
    },
    [seek],
  );

  // ------------------------------------------------------- stage callbacks
  const onElementDragged = useCallback(
    (id: string, rawPosition: Vec3) => {
      // Bounding-box guard (audit finding A): a runaway ground-plane
      // intersection once put the left wall at x=-515 in shot 1. Anything
      // outside the stage box is clamped here and the user is warned.
      const { pos: position, clamped } = clampToStage(rawPosition);
      if (clamped) {
        showToast("拖动超出场景范围，已限制在舞台包围盒内");
      }
      updateDoc((d) => {
        const shot = d.shots.find((s) => s.id === selectedShotId);
        const el = d.elements.find((e) => e.id === id);
        if (!el) return;
        if (shot) {
          const prev = shot.elementStates[id];
          shot.elementStates[id] = {
            position,
            rotationDeg: prev?.rotationDeg ?? { ...el.rotationDeg },
            poseId: prev?.poseId ?? el.poseId,
          };
        } else {
          el.position = position;
        }
      });
    },
    [selectedShotId, updateDoc, showToast],
  );

  const onShotCameraCommitted = useCallback(
    (shotId: string, cam: CamState, opts?: { gestureKey?: string }) => {
      // Dragging in camera view now means "this framing, at this moment":
      // it writes a camera keyframe at the playhead (or the start/end
      // state when the playhead sits at an edge). Previously the drag
      // delta shifted cameraStart, cameraEnd AND every keyframe, so one
      // small reframing silently moved the whole move.
      let where = "";
      updateDoc((d) => {
        const shot = d.shots.find((s) => s.id === shotId);
        if (!shot) return;
        const local = Math.min(Math.max(time - shot.startSec, 0), shot.durationSec);
        const state: CamState = {
          position: { ...cam.position },
          target: { ...cam.target },
          fov: cam.fov,
        };
        if (local <= 0.05) {
          shot.cameraStart = state;
          where = "已更新本镜头的起始机位";
        } else if (local >= shot.durationSec - 0.05) {
          shot.cameraEnd = state;
          where = "已更新本镜头的结束机位";
        } else {
          const tSec = Math.round(local * 10) / 10;
          const existing = shot.cameraKeyframes.find((k) => Math.abs(k.timeSec - tSec) < 0.06);
          if (existing) {
            existing.position = state.position;
            existing.target = state.target;
            existing.fov = state.fov;
          } else {
            shot.cameraKeyframes.push({ id: uid("k"), timeSec: tSec, ...state });
            shot.cameraKeyframes.sort((a, b) => a.timeSec - b.timeSec);
          }
          where = `已把 ${tSec.toFixed(1)}s 处的机位存为关键帧`;
        }
      }, opts?.gestureKey ? { gestureKey: opts.gestureKey } : undefined);
      if (where) showToast(where);
    },
    [time, updateDoc, showToast],
  );

  // ------------------------------------------- updream chrome helpers
  const onElementRotated = useCallback(
    (id: string, rotYDeg: number) => {
      updateDoc((d) => {
        const shot = d.shots.find((s) => s.id === selectedShotId);
        const el = d.elements.find((e) => e.id === id);
        if (!el) return;
        if (shot) {
          const prev = shot.elementStates[id];
          shot.elementStates[id] = {
            position: prev?.position ?? { ...el.position },
            rotationDeg: { ...(prev?.rotationDeg ?? el.rotationDeg), y: rotYDeg },
            poseId: prev?.poseId ?? el.poseId,
          };
        } else {
          el.rotationDeg = { ...el.rotationDeg, y: rotYDeg };
        }
      });
    },
    [selectedShotId, updateDoc],
  );

  // Three-axis gizmo commit: full position / rotation XYZ written like a
  // drag (per-shot state when a shot is selected, else the element);
  // scale is element-level; a mannequin's gizmo scale arrives as heightM.
  const onElementTransform = useCallback(
    (id: string, t: ElementTransform) => {
      const { pos: position, clamped } = clampToStage(t.position);
      if (clamped) {
        showToast("变换超出场景范围，已限制在舞台包围盒内");
      }
      updateDoc((d) => {
        const el = d.elements.find((e) => e.id === id);
        if (!el) return;
        const shot = d.shots.find((s) => s.id === selectedShotId);
        if (shot) {
          const prev = shot.elementStates[id];
          shot.elementStates[id] = {
            position,
            rotationDeg: { ...t.rotationDeg },
            poseId: prev?.poseId ?? el.poseId,
          };
        } else {
          el.position = position;
          el.rotationDeg = { ...t.rotationDeg };
        }
        if (t.heightM != null) el.heightM = t.heightM;
        else if (el.kind !== "mannequin") el.scale = { ...t.scale };
      });
    },
    [selectedShotId, updateDoc, showToast],
  );

  const addCharacter = useCallback(
    (preset: CharacterPreset) => {
      const id = uid("el");
      const same = doc.elements.filter((e) => e.name.startsWith(preset.name)).length;
      const name = same > 0 ? `${preset.name}${same + 1}` : preset.name;
      updateDoc((d) => {
        d.elements.push({
          id,
          kind: "mannequin",
          name,
          position: v3((Math.random() - 0.5) * 1.6, 0, 1.4),
          rotationDeg: v3(0, 0, 0),
          scale: v3(preset.slim, 1, preset.slim),
          color: preset.color,
          visible: true,
          poseId: "stand",
          joints: {},
          heightM: preset.heightM,
          bodyType: preset.body,
        });
      });
      setSelectedElementId(id);
      setPanel("props");
      showToast(`已添加角色「${name}」，拖动它摆位`);
    },
    [doc.elements, updateDoc, showToast],
  );

  const applyEnvPreset = useCallback(
    (preset: EnvPreset) => {
      updateDoc((d) => {
        Object.assign(d.environment, preset.env);
      });
      showToast(`已应用环境「${preset.name}」，细节可在「环境」面板里调`);
    },
    [updateDoc, showToast],
  );

  // Camera presets （资产 · 机位）: frame the selected character (or the
  // first one) from the preset's direction / distance / height, and
  // create a real shot from it.
  const createCameraPreset = useCallback(
    (presetId: string, presetName: string) => {
      const subject =
        (selectedElement?.kind === "mannequin" ? selectedElement : null) ??
        doc.elements.find((e) => e.kind === "mannequin") ??
        null;
      const sp = subject?.position ?? v3(0, 0, 0);
      const ry = ((subject?.rotationDeg.y ?? 0) * Math.PI) / 180;
      const dir = { x: Math.sin(ry), z: Math.cos(ry) };
      const right = { x: dir.z, z: -dir.x };
      const H = subject?.heightM ?? 1.75;
      const at = (fx: number, rx: number, y: number): Vec3 => ({
        x: Math.round((sp.x + dir.x * fx + right.x * rx) * 100) / 100,
        y,
        z: Math.round((sp.z + dir.z * fx + right.z * rx) * 100) / 100,
      });
      let cam: CamState | null = null;
      let move = "static";
      switch (presetId) {
        case "front-mid":
          cam = { position: at(3.2, 0, 1.5), target: at(0, 0, H * 0.62), fov: 40 };
          break;
        case "front-close":
          cam = { position: at(1.15, 0, H * 0.88), target: at(0, 0, H * 0.9), fov: 36 };
          break;
        case "front-wide":
          cam = { position: at(6.4, 0, 2.0), target: at(0, 0, H * 0.55), fov: 44 };
          break;
        case "side-track":
          cam = { position: at(0, 3.4, 1.5), target: at(0, 0, H * 0.6), fov: 40 };
          move = "follow";
          break;
        case "side-close":
          cam = { position: at(0, 1.5, H * 0.86), target: at(0, 0, H * 0.72), fov: 38 };
          break;
        case "back-mid":
          cam = { position: at(-3.2, 0, 1.5), target: at(0, 0, H * 0.62), fov: 40 };
          break;
        case "top-wide":
          cam = {
            position: { x: Math.round((sp.x + 0.01) * 100) / 100, y: 7.6, z: Math.round((sp.z + 0.6) * 100) / 100 },
            target: at(0, 0, 0),
            fov: 46,
          };
          break;
        case "top45":
          cam = { position: at(3.0, 3.0, 3.4), target: at(0, 0, H * 0.55), fov: 42 };
          break;
        case "low-up":
          cam = { position: at(2.6, 0, 0.35), target: at(0, 0, H * 0.78), fov: 40 };
          break;
        case "low-wide":
          cam = { position: at(1.7, 0, 0.3), target: at(0, 0, H * 0.7), fov: 62 };
          break;
        case "over-shoulder": {
          const other = doc.elements.find((e) => e.kind === "mannequin" && e.id !== subject?.id);
          cam = {
            position: at(-1.15, 0.55, H * 0.9),
            target: other
              ? {
                  x: other.position.x,
                  y: Math.round((other.heightM ?? 1.75) * 0.75 * 100) / 100,
                  z: other.position.z,
                }
              : at(4, 0, H * 0.75),
            fov: 38,
          };
          break;
        }
        default:
          break;
      }
      if (!cam) return;
      const ns: Shot = {
        id: uid("shot"),
        name: `机位 · ${presetName}`,
        startSec: 0,
        durationSec: 4,
        cameraMove: move,
        cameraStart: cam,
        cameraEnd: JSON.parse(JSON.stringify(cam)) as CamState,
        cameraKeyframes: [],
        elementStates: {},
        actions: [],
        notes: subject
          ? `机位预设「${presetName}」，拍摄对象：${subject.name}`
          : `机位预设「${presetName}」（场景暂无角色，按舞台中心取景）`,
      };
      updateDoc((d) => {
        d.shots.push(ns);
      });
      setSelectedShotId(ns.id);
      showToast(
        subject
          ? `已按「${presetName}」新建机位，拍摄对象 ${subject.name}`
          : `已按「${presetName}」新建机位（场景暂无角色，按舞台中心取景）`,
      );
    },
    [doc.elements, selectedElement, updateDoc, showToast],
  );

  // Preset-pose library apply: pose goes to the current shot's state (or
  // the element itself), custom actions also restore their joint set.
  // Frame-sampled dynamic poses pass a full joint map + rootY (a number
  // sets the root offset, null clears it, undefined leaves it alone).
  const applyLibraryPose = useCallback(
    (elId: string, poseId: string, joints?: Partial<Record<JointName, Vec3>>, rootY?: number | null) => {
      updateDoc((d) => {
        const t = d.elements.find((x) => x.id === elId);
        if (!t) return;
        if (joints) {
          t.joints = JSON.parse(JSON.stringify(joints)) as Partial<Record<JointName, Vec3>>;
        }
        if (rootY !== undefined) t.poseRootY = rootY ?? undefined;
        const shot = d.shots.find((s) => s.id === selectedShotId);
        if (shot) {
          const prev = shot.elementStates[elId];
          shot.elementStates[elId] = {
            position: prev?.position ?? { ...t.position },
            rotationDeg: prev?.rotationDeg ?? { ...t.rotationDeg },
            poseId,
            rootY: rootY === undefined ? prev?.rootY : (rootY ?? undefined),
          };
        } else {
          t.poseId = poseId;
        }
      });
    },
    [selectedShotId, updateDoc],
  );

  // Opening the pose library snapshots the figure's current pose setup:
  // frame scrubbing previews live on the figure, and cancelling the
  // dialog restores this snapshot exactly.
  const openPoseLibrary = useCallback(
    (elId: string) => {
      const el = doc.elements.find((e) => e.id === elId);
      if (!el) return;
      const shot = doc.shots.find((s) => s.id === selectedShotId);
      poseLibSnapshotRef.current = {
        elId,
        poseId: el.poseId,
        joints: el.joints ? (JSON.parse(JSON.stringify(el.joints)) as Partial<Record<JointName, Vec3>>) : undefined,
        poseRootY: el.poseRootY,
        shotState: shot?.elementStates[elId]
          ? (JSON.parse(JSON.stringify(shot.elementStates[elId])) as { position: Vec3; rotationDeg: Vec3; poseId?: string; rootY?: number })
          : undefined,
      };
      setSelectedElementId(elId);
      setPoseLibElId(elId);
    },
    [doc, selectedShotId],
  );

  const restorePoseSnapshot = useCallback(() => {
    const snap = poseLibSnapshotRef.current;
    poseLibSnapshotRef.current = null;
    if (!snap) return;
    updateDoc((d) => {
      const t = d.elements.find((x) => x.id === snap.elId);
      if (!t) return;
      t.poseId = snap.poseId;
      t.joints = snap.joints;
      t.poseRootY = snap.poseRootY;
      const shot = d.shots.find((s) => s.id === selectedShotId);
      if (shot) {
        if (snap.shotState) shot.elementStates[snap.elId] = snap.shotState;
        else delete shot.elementStates[snap.elId];
      }
    });
  }, [selectedShotId, updateDoc]);

  const addPerson = useCallback(() => {
    const id = uid("el");
    const n = doc.elements.filter((e) => e.kind === "mannequin").length + 1;
    updateDoc((d) => {
      d.elements.push({
        id,
        kind: "mannequin",
        name: `人物${n}`,
        position: v3((Math.random() - 0.5) * 1.6, 0, 1.6),
        rotationDeg: v3(0, 0, 0),
        scale: v3(1, 1, 1),
        color: PALETTE[d.elements.length % PALETTE.length]!,
        visible: true,
        poseId: "stand",
        joints: {},
        heightM: 1.72,
      });
    });
    setSelectedElementId(id);
    setPanel("props");
    showToast(`已创建人物${n}，拖动它摆位`);
  }, [doc.elements, updateDoc, showToast]);

  const addModelElement = useCallback(
    (item: ModelItem) => {
      const id = uid("el");
      const same = doc.elements.filter((e) => e.name.startsWith(item.name)).length;
      const name = same > 0 ? `${item.name}${same + 1}` : item.name;
      updateDoc((d) => {
        d.elements.push({
          id,
          kind: item.kind,
          name,
          position: v3(
            (Math.random() - 0.5) * 1.2,
            item.y ?? 0,
            0.9 + (Math.random() - 0.5) * 0.8,
          ),
          rotationDeg: v3(0, 0, 0),
          scale: v3(item.scale[0], item.scale[1], item.scale[2]),
          color: item.color,
          visible: true,
        });
      });
      setSelectedElementId(id);
      showToast(`已放入「${name}」，拖动它摆位`);
    },
    [doc.elements, updateDoc, showToast],
  );

  const openCamCreate = useCallback(() => {
    const view = stageRef.current?.getDirectorView();
    if (!view) {
      showToast("3D 视口还没就绪，稍等一下再试");
      return;
    }
    setCamCreate({ view, preview: stageRef.current?.screenshot() ?? null });
  }, [showToast]);

  // Live preview for the camera-create dialog: re-render the would-be
  // camera offscreen on every slider change, so the dialog's preview
  // follows 水平 / 俯仰 / 横滚 instead of staying the opening screenshot.
  const renderCamPreview = useCallback(
    (cam: CamState, rollDeg: number, aspectRatio: number) =>
      stageRef.current?.renderCameraPreview(cam, rollDeg, aspectRatio) ?? null,
    [],
  );

  /** Enter point-by-point drawing for a shot's camera route: the
      draft starts at the camera's own start spot (position path) or
      at its start target (look-at path), and every further ground
      click drops one more waypoint. Finishing (banner 完成 / Enter)
      writes the polyline onto the shot. */
  const startCamDraw = useCallback(
    (shot: Shot, which: "position" | "target") => {
      const seedSrc = which === "position" ? shot.cameraStart.position : shot.cameraStart.target;
      const seed = {
        x: Math.round(seedSrc.x * 100) / 100,
        y: 0,
        z: Math.round(seedSrc.z * 100) / 100,
      };
      setSelectedShotId(shot.id);
      setCamDraw({ shotId: shot.id, which });
      setDrawPath({ elementId: "__camera__", kind: "trajectory", clickOnly: true });
      setPathDraft([seed]);
      setPlaying(false);
      showToast(
        which === "position"
          ? `给「${shot.name}」绘制摄像机路径：在地面上逐个点击放点，点与点连成轨迹，最后点「完成」`
          : `给「${shot.name}」绘制注视点轨迹：在地面上逐个点击放点（沿人物要走的路线点），最后点「完成」`,
      );
    },
    [showToast],
  );

  const createShotFromView = useCallback(
    (
      cam: CamState,
      nameSuffix: string,
      notes: string,
      frameAspect?: "16:9" | "9:16",
      opts?: { move?: string; thenDraw?: "position" | "target" },
    ) => {
      const ns: Shot = {
        id: uid("shot"),
        name: `机位${doc.shots.length + 1} · ${nameSuffix}`,
        startSec: 0,
        durationSec: 4,
        cameraMove: "static",
        cameraStart: cam,
        cameraEnd: JSON.parse(JSON.stringify(cam)) as CamState,
        cameraKeyframes: [],
        elementStates: {},
        actions: [],
        notes,
      };
      // 添加运镜 chosen in the dialog: the preset derives the end
      // framing from the start, like the 镜头 panel's 运镜 select.
      if (opts?.move) applyCameraMove(ns, opts.move);
      updateDoc((d) => {
        d.shots.push(ns);
        // 画幅 is scene-wide in this app (the header toggle sets the
        // same field): the dialog's 画幅 choice lands here on create.
        if (frameAspect) d.aspect = frameAspect;
      });
      setSelectedShotId(ns.id);
      setCamCreate(null);
      if (opts?.thenDraw) {
        startCamDraw(ns, opts.thenDraw);
      } else if (opts?.move) {
        const moveLabel = CAMERA_MOVES.find((m) => m.id === opts.move)?.label ?? opts.move;
        showToast(`已创建${ns.name}（运镜：${moveLabel}）`);
      } else {
        showToast(`已创建${ns.name}（固定机位，可在镜头面板改运镜）`);
      }
    },
    [doc.shots.length, updateDoc, showToast, startCamDraw],
  );

  const focusSelected = useCallback(() => {
    if (!selectedElementId) {
      showToast("先选中一个元素，再聚焦");
      return;
    }
    const ev = evaluate(doc, time);
    const st = ev.elements.get(selectedElementId);
    const el = doc.elements.find((e) => e.id === selectedElementId);
    const p = st?.position ?? el?.position;
    if (p) {
      stageRef.current?.focusDirectorOn({
        x: p.x,
        y: p.y + (el?.kind === "mannequin" ? 0.9 : 0.3),
        z: p.z,
      });
    }
  }, [doc, selectedElementId, time, showToast]);

  // Bottom describe box: the prompt goes to the interpretPrompt action,
  // which has the model turn it into a structured scene plan in the
  // stage's own vocabulary; the plan is then applied to the real document
  // — a scene description ("一个公交站台") rebuilds the stage as that
  // scene, while modification prompts add people / cameras / action
  // clips or remove elements. 「询问」 mode shows the plan's summary
  // without touching the document. Applying is one undoable step.
  const applyScenePlan = useCallback(
    (plan: ScenePlan, promptText: string) => {
      if (plan.mode === "replace") {
        const targets = new Map<string, PlanTarget>();
        const elements = plan.elements.map((pe, i) => {
          const el = planElementToDoc(pe, i);
          targets.set(pe.name, { id: el.id, position: el.position, rotationY: el.rotationDeg.y });
          return el;
        });
        const resolve = (name: string) => targets.get(name);
        const shots = plan.shots.map((ps) => planShotToDoc(ps, resolve));
        if (shots.length === 0) {
          shots.push({
            id: uid("shot"),
            name: "镜头1 · 全景",
            startSec: 0,
            durationSec: 5,
            cameraMove: "static",
            cameraStart: { position: v3(6.8, 3.4, 8.2), target: v3(0, 1, 0), fov: 42 },
            cameraEnd: { position: v3(6.8, 3.4, 8.2), target: v3(0, 1, 0), fov: 42 },
            cameraKeyframes: [],
            elementStates: {},
            actions: [],
            notes: "由提示词生成",
          });
        }
        const next: SceneDoc = {
          version: 2,
          name: plan.sceneName?.trim() || promptText.slice(0, 24),
          aspect: doc.aspect,
          environment: plan.environment ?? doc.environment,
          elements,
          shots,
        };
        retimeShots(next);
        replaceDoc(next, plan.reply);
        setAiReply(plan.reply);
        return;
      }
      // modify: removals, additions, new shots and extra action clips in
      // a single undoable update.
      let firstNewShotId: string | null = null;
      updateDoc((d) => {
        if (plan.environment) d.environment = plan.environment;
        const targets = new Map<string, PlanTarget>();
        for (const e of d.elements) {
          targets.set(e.name, { id: e.id, position: e.position, rotationY: e.rotationDeg.y });
        }
        if (plan.removeElementNames.length > 0) {
          const removeNames = new Set(plan.removeElementNames);
          const removedIds = new Set(
            d.elements.filter((e) => removeNames.has(e.name)).map((e) => e.id),
          );
          if (removedIds.size > 0) {
            d.elements = d.elements.filter((e) => !removedIds.has(e.id));
            for (const s of d.shots) {
              for (const rid of removedIds) delete s.elementStates[rid];
              s.actions = s.actions.filter((a) => !removedIds.has(a.elementId));
            }
            for (const name of removeNames) targets.delete(name);
          }
        }
        plan.elements.forEach((pe, i) => {
          const el = planElementToDoc(pe, d.elements.length + i);
          // Keep names unique in the doc; the plan-name mapping below
          // still points actions at the element the plan just added.
          if (d.elements.some((e) => e.name === el.name)) {
            let n = 2;
            while (d.elements.some((e) => e.name === `${el.name}${n}`)) n += 1;
            el.name = `${el.name}${n}`;
          }
          d.elements.push(el);
          targets.set(pe.name, { id: el.id, position: el.position, rotationY: el.rotationDeg.y });
        });
        const resolve = (name: string) => targets.get(name);
        for (const ps of plan.shots) {
          const shot = planShotToDoc(ps, resolve);
          d.shots.push(shot);
          firstNewShotId ??= shot.id;
        }
        for (const aa of plan.addActions as PlanAddClip[]) {
          const shot =
            (aa.shotName ? d.shots.find((s) => s.name === aa.shotName) : undefined) ??
            d.shots.find((s) => s.id === selectedShotId) ??
            d.shots[0];
          if (!shot) continue;
          const clip = planClipToDoc(aa, shot, resolve);
          if (clip) shot.actions.push(clip);
        }
      });
      if (firstNewShotId) setSelectedShotId(firstNewShotId);
      setAiReply(plan.reply);
      showToast("已按提示词修改场景（可撤销，会自动保存）");
    },
    [doc.aspect, doc.environment, replaceDoc, selectedShotId, updateDoc, showToast],
  );

  const runDescribe = useCallback(async () => {
    const text = aiText.trim();
    if (!text || aiBusy) return;
    // Fast path first (执行 mode only): unambiguous single-step
    // instructions execute locally as a plan — no model round-trip, so
    // they land instantly. 询问 mode always asks the model (it narrates
    // without touching the scene).
    if (aiMode === "do") {
      const local = localPlanForPrompt(text, doc, selectedShot?.name ?? null);
      if (local) {
        applyScenePlan(local, text);
        setAiText("");
        return;
      }
    }
    setAiBusy(true);
    setAiStatus("正在理解提示词…");
    try {
      const plan = await api.ddInterpretPrompt({ prompt: text, scene: buildSlimSceneJson(doc) });
      if (aiMode === "ask") {
        setAiReply(`未执行（询问模式）：${plan.reply}`);
        return;
      }
      setAiStatus("正在搭建场景…");
      applyScenePlan(plan, text);
      setAiText("");
    } catch {
      showToast("这次没能把提示词变成场景，场景没有改动；换个说法再试一次");
    } finally {
      setAiBusy(false);
      setAiStatus(null);
    }
  }, [aiText, aiBusy, aiMode, doc, selectedShot, applyScenePlan, showToast]);

  // 根据图片创建空间： TWO short requests instead of one long one
  // （读图超时第三轮，作者真机上单请求连精简重试都超时） —
  // step 1 describeImage reads the picture and returns only a compact
  // sketch (a few hundred tokens out, seconds back); step 2
  // planFromSketch expands the sketch into the build plan with
  // text-only inference. Each step retries once on its own: step 1
  // with a smaller 512 px re-encode, step 2 with the same sketch (the
  // picture is never re-read). The plan is applied through
  // applyScenePlan — replace swaps the whole stage for the pictured
  // scene (one undoable replaceDoc), insert merges the picture's main
  // elements into the current stage (one undoable updateDoc, nothing
  // removed). Failures keep the dialog open with the reason inside.
  const runImageScene = useCallback(async () => {
    if (!imgDlg.file || imgBusy) return;
    const { file, mode, url } = imgDlg;
    setImgBusy(true);
    setImgError(null);
    setAiStatus("AI 正在读图…");
    try {
      // Step 1: picture → compact sketch.
      let sketch: ApiResponse<typeof api, "ddDescribeImage">;
      try {
        sketch = await api.ddDescribeImage({ image: await fileToInferenceImage(file) });
      } catch {
        sketch = await api.ddDescribeImage({ image: await fileToInferenceImage(file, 512) });
      }
      setAiStatus("AI 正在按图搭建场景…");
      // Step 2: sketch → build plan (text-only). In replace mode the
      // plan rebuilds the stage from the sketch alone, so the current
      // scene JSON is dead weight in the request — send just the
      // scene name. Insert mode still needs the real scene so new
      // elements avoid existing ones.
      const planArgs = {
        sketch,
        mode,
        scene:
          mode === "replace"
            ? JSON.stringify({ name: doc.name, elements: [], shots: [] })
            : buildSlimSceneJson(doc),
      };
      let plan: ApiResponse<typeof api, "ddPlanFromSketch">;
      try {
        plan = await api.ddPlanFromSketch(planArgs);
      } catch {
        plan = await api.ddPlanFromSketch(planArgs);
      }
      // The build is decoupled from the dialog: if the user closed
      // the dialog while waiting, the finished plan still applies
      // itself to the stage — no second click needed.
      applyScenePlan(plan, "根据图片创建");
      const dlgNow = imgDlgRef.current;
      if (dlgNow && dlgNow.url === url) {
        // Dialog still open on this same run: close it as before.
        // The picked image is kept, so reopening the dialog still
        // shows the uploaded picture.
        setImgDlgOpen(false);
        setAiChatOpen(true);
      } else if (!dlgNow) {
        showToast("图片场景已在后台搭好，已生成到舞台上");
      }
    } catch (e) {
      // Keep the dialog open and put the real reason in it — the old
      // behavior (swallow the error, one fading toast, button quietly
      // back to idle) is exactly what the user reported as 没反应.
      // If the user already closed the dialog, the reason goes in the
      // toast instead (there is no dialog to read it in).
      const raw = e instanceof Error ? e.message : "";
      const reason =
        /abort|timeout|timed out|超时/i.test(raw)
          ? "读图超时了：已经分两步、每步都自动重试过一次，还是没等到 AI 返回，场景没有改动。网络好一点时再点一次生成试试。"
          : /decode|encode|canvas|图片/i.test(raw)
            ? "这张图片没能读进来，场景没有改动。换一张 JPG / PNG 再试一次。"
            : "这次没能把图片变成场景，场景没有改动。可以直接再点一次生成；连试两次都不行就换一张图。";
      const dlgNow = imgDlgRef.current;
      if (dlgNow && dlgNow.url === url) {
        setImgError(reason);
        showToast("图片生成失败，原因已写在弹窗里");
      } else if (!dlgNow) {
        showToast(`图片生成失败：${reason}`);
      }
    } finally {
      setImgBusy(false);
      setAiStatus(null);
    }
  }, [imgDlg, imgBusy, doc, applyScenePlan, showToast]);

  // ------------------------------------------- 双预演 （静态 / 动态）
  // 覆盖并切换： copy the static (base) arrangement into every shot's
  // per-shot states — positions and rotations only. The timeline itself
  // (shot order, durations, action clips) is preserved, and character
  // poses are NOT copied: each shot keeps the pose it already had.
  const applyStaticToDynamic = useCallback(() => {
    updateDoc((d) => {
      for (const shot of d.shots) {
        for (const el of d.elements) {
          const prev = shot.elementStates[el.id];
          shot.elementStates[el.id] = {
            position: { ...el.position },
            rotationDeg: { ...el.rotationDeg },
            poseId: prev?.poseId ?? el.poseId,
          };
        }
      }
    });
    showToast("已把静态预演的布置覆盖到动态预演（时间轴与角色姿势保留）");
  }, [updateDoc, showToast]);

  const requestDynamic = useCallback(() => {
    if (previewMode === "dynamic") return;
    setStaticOk(false);
    setStaticDlg(true);
  }, [previewMode]);

  // 分镜编排轨道 +: add a shot that uses the selected camera (shot).
  const addShotFromCamera = useCallback(() => {
    const camShot = selectedShot ?? doc.shots[0];
    const cam: CamState = camShot
      ? (JSON.parse(JSON.stringify(camShot.cameraStart)) as CamState)
      : { position: v3(5, 2, 6), target: v3(0, 1.1, 0), fov: 40 };
    const ns: Shot = {
      id: uid("shot"),
      name: `分镜${doc.shots.length + 1}`,
      startSec: 0,
      durationSec: 4,
      cameraMove: "static",
      cameraStart: cam,
      cameraEnd: JSON.parse(JSON.stringify(cam)) as CamState,
      cameraKeyframes: [],
      elementStates: {},
      actions: [],
      notes: camShot ? `选用机位：${camShot.name}` : "",
    };
    updateDoc((d) => {
      d.shots.push(ns);
    });
    setSelectedShotId(ns.id);
    showToast(camShot ? `已用机位「${camShot.name}」添加分镜` : "已添加分镜");
  }, [doc.shots, selectedShot, updateDoc, showToast]);

  // 时间轴总时长： adjust the last shot so the total matches.
  const setTotalDuration = useCallback(
    (target: number) => {
      const last = doc.shots[doc.shots.length - 1];
      if (!last || !Number.isFinite(target)) return;
      const nd = Math.min(30, Math.max(1.5, last.durationSec + (target - total)));
      if (Math.abs(nd - last.durationSec) < 0.05) return;
      updateDoc((d) => {
        const s = d.shots[d.shots.length - 1];
        if (s) s.durationSec = Math.round(nd * 10) / 10;
      });
    },
    [doc.shots, total, updateDoc],
  );

  // ------------------------------------------------------------- exports
  /* 导出目的地（作者 2026-11-18 定）：从画布导演台节点打开的导演台，
     导出视频和截图都不下载到本机、也不另建节点，而是直接存到
     导演台节点自己身上——节点上最多 1 个视频、3 张截图（截图满
     3 张时再截，先弹框让作者选覆盖哪一张或取消；已有视频时再
     导出视频，先弹框确认覆盖，确认后才覆盖）。另一画布走 exportToCanvas，九尾走
     exportToJinjie（ownerAssetId 是 JJ_DESK_OWNER_BASE 偏移的
     jj 节点 id，项目由 jinjieProjectId 给）。只有右上角切换进去
     的独立导演台（白模，两个 id 都没有）才是下载到本机。导出不
     锁定导演台：场景都不动，退出去能在节点上看到导出的视频和
     截图，随时能再进导演台修改、再导出。 */
  const exportToCanvas =
    ownerAssetId != null && canvasProjectId != null
      ? { ownerAssetId, projectId: canvasProjectId }
      : null;
  const JJ_OWNER_BASE = 1_000_000_000; // mirrors JJ_DESK_OWNER_BASE in JinjieApp
  const exportToJinjie =
    ownerAssetId != null && ownerAssetId >= JJ_OWNER_BASE && jinjieProjectId != null
      ? { nodeId: ownerAssetId - JJ_OWNER_BASE, projectId: jinjieProjectId }
      : null;
  const landsOnCanvas = exportToCanvas != null || exportToJinjie != null;

  /* 当前导演台节点上已有的导出截图地址（节点模式专用）。 */
  const currentDeskShotUrls = async (): Promise<string[]> => {
    if (exportToCanvas) {
      const proj = await api.jjGetProject({ id: exportToCanvas.projectId });
      return proj.nodes.find((x) => x.id === exportToCanvas.ownerAssetId)?.deskShotUrls ?? [];
    }
    if (exportToJinjie) {
      const proj = await api.jjGetProject({ id: exportToJinjie.projectId });
      return proj.nodes.find((x) => x.id === exportToJinjie.nodeId)?.deskShotUrls ?? [];
    }
    return [];
  };

  /* 把一张截图存到导演台节点身上（replaceIndex 给了就是覆盖那一张）。 */
  const saveScreenshotToNode = async (dataBase64: string, replaceIndex?: number) => {
    if (exportToCanvas) {
      const target = exportToCanvas;
      const res = await api.jjSaveDeskExport({
        nodeId: target.ownerAssetId,
        kind: "screenshot",
        filename: `${doc.name}-预演截图.png`,
        mimeType: "image/png",
        dataBase64,
        ...(replaceIndex != null ? { replaceIndex } : {}),
      });
      queryClient.invalidateQueries({ queryKey: ["jj-project", target.projectId] });
      showToast(
        res.droppedShot
          ? "截图已覆盖存到导演台节点上，退出导演台就能在节点上看到；导演台没锁定，改完还能再截"
          : "截图已存到导演台节点上，退出导演台就能在节点上看到；导演台没锁定，改完还能再截",
      );
    } else if (exportToJinjie) {
      const target = exportToJinjie;
      const res = await api.jjSaveDeskExport({
        nodeId: target.nodeId,
        kind: "screenshot",
        dataBase64,
        mimeType: "image/png",
        filename: `${doc.name}-预演截图.png`,
        ...(replaceIndex != null ? { replaceIndex } : {}),
      });
      queryClient.invalidateQueries({ queryKey: ["jj-project", target.projectId] });
      showToast(
        res.droppedShot
          ? "截图已覆盖存到导演台节点上，退出导演台就能在节点上看到；导演台没锁定，改完还能再截"
          : "截图已存到导演台节点上，退出导演台就能在节点上看到；导演台没锁定，改完还能再截",
      );
    }
  };

  const exportScreenshot = () => {
    const url = stageRef.current?.screenshot();
    if (!url) return;
    if (landsOnCanvas) {
      /* 节点模式：截图存到导演台节点自己身上，不下载到本机（与
         导出视频同一条规矩）。节点上已有 3 张截图时，先弹框让
         作者选覆盖哪一张、或取消（作者 2026-11-18 定），绝不
         静默顶掉。 */
      const dataBase64 = url.split(",")[1] ?? "";
      if (!dataBase64) {
        showToast("截图失败，请再试一次");
        return;
      }
      setSnapUploading(true);
      void (async () => {
        try {
          const urls = await currentDeskShotUrls();
          if (urls.length >= 3) {
            setShotChoice({ dataBase64, urls });
            return;
          }
          await saveScreenshotToNode(dataBase64);
        } catch {
          showToast("截图存到导演台节点失败，请检查网络后重新点一次「截图」");
        } finally {
          setSnapUploading(false);
        }
      })();
      return;
    }
    const a = document.createElement("a");
    a.href = url;
    a.download = `${doc.name}-预演截图.png`;
    a.click();
    showToast("预演截图已导出（PNG）");
  };

  /* 截图已满选择框里选了覆盖哪一张：按选中的位置覆盖保存。 */
  const confirmShotOverwrite = (index: number) => {
    const pending = shotChoice;
    if (!pending) return;
    setShotChoice(null);
    setSnapUploading(true);
    void (async () => {
      try {
        await saveScreenshotToNode(pending.dataBase64, index);
      } catch {
        showToast("截图存到导演台节点失败，请检查网络后重新点一次「截图」");
      } finally {
        setSnapUploading(false);
      }
    })();
  };

  const exportJson = useCallback(() => {
    const blob = new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${doc.name}.director.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("场景 JSON 已导出（本空间自定义结构，受 Kunpeng DirectorSceneFile v2 启发）");
  }, [doc, showToast]);

  const startRecording = useCallback(() => {
    const stage = stageRef.current;
    if (!stage || recording) return;
    try {
      // 导出的视频就是右上角分屏预览的机位画面（作者 2026-11-18
      // 定）：舞台在导出模式下每帧把机位画面单独渲染到一块离屏
      // 画布（文档画幅 16:9 960×540 / 9:16 540×960，视锥、手柄和
      // 全部轨迹线/点都藏起来），录的就是那块画布——不是导演
      // 视角，成片里不会出现轨迹。
      const exportCanvas = stage.beginExport();
      if (!exportCanvas) {
        showToast("当前浏览器不支持画布录制，已取消");
        return;
      }
      const stream = exportCanvas.captureStream(30);
      const rec = new MediaRecorder(stream, { mimeType: "video/webm" });
      const chunks: Blob[] = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      rec.onstop = () => {
        stage.endExport();
        setRecording(false);
        setPlaying(false);
        const blob = new Blob(chunks, { type: "video/webm" });
        if (exportToCanvas) {
          /* 节点模式：把录好的 WebM 存到导演台节点自己身上（节点
             上最多 1 个视频；已有视频时点导出前已弹框确认过覆盖）。
             不给下载链接、不下载到本机（作者 2026-11-18 定）。 */
          const target = exportToCanvas;
          setExporting(true);
          void (async () => {
            try {
              const dataBase64 = await blobToBase64(blob);
              const res = await api.jjSaveDeskExport({
                nodeId: target.ownerAssetId,
                kind: "video",
                filename: `${doc.name}-预演.webm`,
                mimeType: "video/webm",
                dataBase64,
              });
              queryClient.invalidateQueries({ queryKey: ["jj-project", target.projectId] });
              showToast(
                res.replacedVideo
                  ? "预演视频已覆盖存到导演台节点上，退出导演台就能在节点上看到；导演台没锁定，改完还能再导出"
                  : "预演视频已存到导演台节点上，退出导演台就能在节点上看到；导演台没锁定，改完还能再导出",
              );
            } catch {
              showToast("视频存到导演台节点失败，请检查网络后重新点一次「导出视频」");
            } finally {
              setExporting(false);
            }
          })();
          return;
        }
        if (exportToJinjie) {
          /* 九尾节点模式：同样存到九尾导演台节点自己身上，不下载
             到本机（作者 2026-11-18 定：只有白模才另外下载）。 */
          const target = exportToJinjie;
          setExporting(true);
          void (async () => {
            try {
              const dataBase64 = await blobToBase64(blob);
              const res = await api.jjSaveDeskExport({
                nodeId: target.nodeId,
                kind: "video",
                dataBase64,
                mimeType: "video/webm",
                filename: `${doc.name}-预演.webm`,
              });
              queryClient.invalidateQueries({ queryKey: ["jj-project", target.projectId] });
              showToast(
                res.replacedVideo
                  ? "预演视频已覆盖存到导演台节点上，退出导演台就能在节点上看到；导演台没锁定，改完还能再导出"
                  : "预演视频已存到导演台节点上，退出导演台就能在节点上看到；导演台没锁定，改完还能再导出",
              );
            } catch {
              showToast("视频存到导演台节点失败，请检查网络后重新点一次「导出视频」");
            } finally {
              setExporting(false);
            }
          })();
          return;
        }
        const url = URL.createObjectURL(blob);
        setVideoUrl(url);
        // Download immediately, the way the screenshot export does —
        // the old flow only set state and toasted 「点下方链接下载」,
        // but the link lived buried in the right panel's utility row
        // (and vanished entirely when that panel was collapsed), so
        // the owner could never find it. The persistent download bar
        // rendered next to the toast stays as the fallback for when
        // the browser blocks this programmatic download.
        const a = document.createElement("a");
        a.href = url;
        a.download = `${doc.name}-预演.webm`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        showToast("预演视频已录好（WebM），已开始下载；没下载下来就点屏幕下方「下载视频」按钮");
      };
      recorderRef.current = rec;
      setVideoUrl(null);
      seek(0);
      setPlaying(true);
      rec.start();
      setRecording(true);
      window.setTimeout(() => {
        if (recorderRef.current?.state === "recording") recorderRef.current.stop();
      }, total * 1000 + 400);
    } catch {
      stage.endExport();
      showToast("当前浏览器不支持画布录制，已取消");
    }
  }, [recording, seek, total, showToast, doc.name, exportToCanvas, exportToJinjie, queryClient]);

  /* 「导出视频」入口（作者 2026-11-18 定）：节点模式下，导演台节点
     上已经有一个导出视频时，先弹框提示「导出视频会覆盖上个视频，
     是否导出」，作者确认后才开始录制覆盖；没有旧视频直接录。
     独立导演台（白模）是下载到本机、没有覆盖一说，直接录。 */
  const recordVideo = useCallback(() => {
    if (recording || exporting) return;
    if (!landsOnCanvas) {
      startRecording();
      return;
    }
    void (async () => {
      try {
        let hasVideo = false;
        if (exportToCanvas) {
          const proj = await api.jjGetProject({ id: exportToCanvas.projectId });
          hasVideo =
            proj.nodes.find((x) => x.id === exportToCanvas.ownerAssetId)?.deskVideoUrl != null;
        } else if (exportToJinjie) {
          const proj = await api.jjGetProject({ id: exportToJinjie.projectId });
          hasVideo =
            proj.nodes.find((x) => x.id === exportToJinjie.nodeId)?.deskVideoUrl != null;
        }
        if (hasVideo) setOverwriteOpen(true);
        else startRecording();
      } catch {
        /* 查不到旧视频状态时照常录：真存不进去，保存那一步会报。 */
        startRecording();
      }
    })();
  }, [recording, exporting, landsOnCanvas, exportToCanvas, exportToJinjie, startRecording]);

  // ------------------------------------------------- 快捷指令（本地命令层）
  const applyAiCommand = useCallback(
    (cmd: { tool: string; args: Record<string, unknown> }, label: string) => {
      const args = cmd.args as {
        elementId?: string; poseId?: string; to?: Vec3; rotY?: number;
        shotId?: string; move?: string; kind?: string; name?: string;
      };
      // Validate against the live doc first: a command whose target was
      // deleted must say so, not toast "已执行" over a no-op (that fake
      // success was one of the reported honesty bugs).
      if ((cmd.tool === "set_pose" || cmd.tool === "move_element") && args.elementId) {
        if (!doc.elements.some((e) => e.id === args.elementId)) {
          showToast("未执行：目标人物已不在场景中（可能已被删除）");
          return;
        }
      }
      if ((cmd.tool === "set_camera_move" || cmd.tool === "add_camera_keyframe") && args.shotId) {
        if (!doc.shots.some((s) => s.id === args.shotId)) {
          showToast("未执行：目标镜头不存在");
          return;
        }
      }
      updateDoc((d) => {
        if (cmd.tool === "set_pose" && args.elementId && args.poseId) {
          const shot = d.shots.find((s) => s.id === selectedShotId);
          const el = d.elements.find((e) => e.id === args.elementId);
          if (shot && el) {
            const prev = shot.elementStates[args.elementId];
            shot.elementStates[args.elementId] = {
              position: prev?.position ?? { ...el.position },
              rotationDeg: prev?.rotationDeg ?? { ...el.rotationDeg },
              poseId: args.poseId,
            };
          } else if (el) {
            el.poseId = args.poseId;
          }
        }
        if (cmd.tool === "move_element" && args.elementId && args.to) {
          const el = d.elements.find((e) => e.id === args.elementId);
          if (el) {
            el.position = clampToStage(args.to).pos;
            if (args.rotY != null) el.rotationDeg = { ...el.rotationDeg, y: args.rotY };
          }
        }
        if (cmd.tool === "set_camera_move" && args.shotId && args.move) {
          const shot = d.shots.find((s) => s.id === args.shotId);
          if (shot) applyCameraMove(shot, args.move);
        }
        if (cmd.tool === "add_camera_keyframe" && args.shotId) {
          const shot = d.shots.find((s) => s.id === args.shotId);
          if (shot) {
            const local = Math.min(Math.max(time - shot.startSec, 0), shot.durationSec);
            const cam = evalShotCamera(d, shot, local);
            const tSec = Math.round(local * 10) / 10;
            const existing = shot.cameraKeyframes.find((k) => Math.abs(k.timeSec - tSec) < 0.06);
            if (existing) {
              existing.position = cam.position;
              existing.target = cam.target;
              existing.fov = cam.fov;
            } else {
              shot.cameraKeyframes.push({ id: uid("k"), timeSec: tSec, ...cam });
              shot.cameraKeyframes.sort((a, b) => a.timeSec - b.timeSec);
            }
          }
        }
        if (cmd.tool === "add_element") {
          // Honor the kind/name args (the old version ignored them and
          // always added a mannequin named 服务员）.
          const wantName = typeof args.name === "string" && args.name ? args.name : "服务员";
          const sameName = d.elements.filter((e) => e.name.startsWith(wantName)).length;
          d.elements.push({
            id: uid("el"),
            kind: "mannequin",
            name: sameName > 0 ? `${wantName}${sameName + 1}` : wantName,
            position: v3(-3.4, 0, -1.2),
            rotationDeg: v3(0, 80, 0),
            scale: v3(1, 1, 1),
            color: "#5f7f5a",
            visible: true,
            poseId: "stand",
            joints: {},
            heightM: 1.72,
          });
        }
      });
      showToast(`已执行「${label}」`);
    },
    [doc, selectedShotId, time, updateDoc, showToast],
  );

  // ------------------------------------------------------------ 快捷键
  // One global keydown handler for the whole workbench. Guards:
  // - never fires while typing in an input / textarea / select /
  //   contentEditable (sliders and selects keep their native keys);
  // - Ctrl/Cmd combos other than undo/redo are left to the browser;
  // - while a dialog is open only Esc works (closes it);
  // - Space on a focused button stays the button's native activation,
  //   so it never double-fires with the click.
  // The Jimeng-style director-view fly keys (WASD move, Q/E down/up,
  // JKL rotate, Shift boost, all hold-to-move) live in StageCanvas,
  // which owns the camera; Q/E no longer rotate the selected element.
  // Jimeng key map: 1/2/3 switch edit tools (shots switch with , / .
  // only), G drops the selected element to the ground (snap is the
  // toolbar button only), - / = adjust the view FOV.
  const deleteSelectedElement = useCallback(() => {
    if (!selectedElementId) return;
    const el = doc.elements.find((e) => e.id === selectedElementId);
    if (!el) return;
    updateDoc((d) => {
      d.elements = d.elements.filter((x) => x.id !== el.id);
      for (const s of d.shots) {
        delete s.elementStates[el.id];
        s.actions = s.actions.filter((a) => a.elementId !== el.id);
      }
    });
    setSelectedElementId(null);
    showToast(`已删除 ${el.name}（Ctrl+Z 可撤销）`);
  }, [doc, selectedElementId, updateDoc, showToast]);

  // Delete the selected shot (the timeline's Delete-key branch and the
  // ✕ on the selected timeline block both land here). The selection
  // moves to a neighbouring shot; times re-pack via updateDoc's retime.
  const deleteSelectedShot = useCallback(() => {
    const shot = doc.shots.find((s) => s.id === selectedShotId);
    if (!shot) return;
    const idx = doc.shots.findIndex((s) => s.id === shot.id);
    const neighbour = doc.shots[idx + 1] ?? doc.shots[idx - 1] ?? null;
    updateDoc((d) => {
      d.shots = d.shots.filter((x) => x.id !== shot.id);
    });
    setSelectedShotId(neighbour?.id ?? null);
    setCamSelected(false);
    if (neighbour) {
      stageRef.current?.seek(neighbour.startSec);
      setTime(neighbour.startSec);
    } else {
      stageRef.current?.seek(0);
      setTime(0);
    }
    showToast(`已删除镜头「${shot.name}」（Ctrl+Z 可撤销）`);
  }, [doc, selectedShotId, updateDoc, showToast]);

  // ------------------------------------------------------------ 绘制路径
  // Jimeng-style path drawing: entering a mode suspends element picking
  // in the viewport; ground clicks append waypoints to the draft (the
  // first point is the element's current ground position); finishing
  // writes the polyline as an action clip on the selected shot.
  const startDrawPath = useCallback(
    (elementId: string, kind: DrawPathKind) => {
      const el = doc.elements.find((e) => e.id === elementId);
      if (!el) return;
      if (!selectedShot) {
        showToast("还没有镜头：先在时间轴或镜头页新建一个镜头，再绘制路径");
        return;
      }
      const ev = evaluate(doc, time);
      const cur = ev.elements.get(elementId)?.position ?? el.position;
      setSelectedElementId(elementId);
      setCamSelected(false);
      setDrawPath({ elementId, kind });
      setPathDraft([{ x: Math.round(cur.x * 100) / 100, y: 0, z: Math.round(cur.z * 100) / 100 }]);
      setPlaying(false);
      showToast(
        kind === "walk"
          ? `给「${el.name}」绘制行走路径：按住鼠标在地面上划出路线，松手自动生成；也可以逐个点击加点后点「完成」`
          : kind === "move"
            ? `给「${el.name}」绘制移动路径：按住鼠标在地面上划出路线，松手自动生成；也可以逐个点击加点后点「完成」`
            : `给「${el.name}」绘制轨迹：按住鼠标在地面上划出路线，松手自动生成；也可以逐个点击加点后点「完成」`,
      );
    },
    [doc, selectedShot, time, showToast],
  );

  const handlePathPoint = useCallback((p: Vec3) => {
    setPathDraft((prev) => {
      const last = prev[prev.length - 1];
      if (last && Math.hypot(p.x - last.x, p.z - last.z) < 0.08) return prev;
      return [...prev, p];
    });
  }, []);

  const cancelDrawPath = useCallback(() => {
    setDrawPath(null);
    setPathDraft([]);
    setCamDraw(null);
  }, []);

  const finishDrawPath = useCallback(() => {
    if (!drawPath) return;
    // Camera routes land on the shot itself, not on an element clip.
    if (camDraw) {
      const shot = doc.shots.find((s) => s.id === camDraw.shotId);
      if (!shot) {
        setCamDraw(null);
        setDrawPath(null);
        setPathDraft([]);
        return;
      }
      if (pathDraft.length < 2) {
        showToast("轨迹至少要两个点：在地面上逐个点击放点，或点「取消」退出");
        return;
      }
      const pts = simplifyPathPoints(pathDraft.map((p) => ({ x: p.x, y: p.y, z: p.z })));
      const which = camDraw.which;
      updateDoc((d) => {
        const s = d.shots.find((x) => x.id === camDraw.shotId);
        if (!s) return;
        if (which === "position") s.cameraPath = pts;
        else s.cameraTargetPath = pts;
      });
      setCamDraw(null);
      setDrawPath(null);
      setPathDraft([]);
      showToast(
        which === "position"
          ? `已生成「${shot.name}」的摄像机路径（${pts.length} 个点）：播放时机位沿这条线走`
          : `已生成「${shot.name}」的注视点轨迹（${pts.length} 个点）：播放时机位一路看向这条线`,
      );
      return;
    }
    const el = doc.elements.find((e) => e.id === drawPath.elementId);
    const shot = doc.shots.find((s) => s.id === selectedShotId);
    if (!el || !shot || pathDraft.length < 2) {
      if (pathDraft.length < 2) showToast("路径至少要两个点：再在地面上点一下，或点「取消」退出");
      return;
    }
    // A freehand stroke arrives as hundreds of samples: simplify it
    // into an editable point-line-point polyline (shape kept, points
    // spaced so every stretch stays grabbable). Click-drawn drafts
    // pass through nearly untouched.
    const pts = simplifyPathPoints(pathDraft.map((p) => ({ x: p.x, y: 0, z: p.z })));
    const probe: ActionClip = {
      id: "probe", elementId: el.id, action: "stand", startSec: 0, durationSec: 1,
      from: pts[0]!, to: pts[pts.length - 1]!, path: pts,
    };
    const len = clipPathLength(probe);
    const local = Math.min(Math.max(time - shot.startSec, 0), shot.durationSec - 0.4);
    const speed = drawPath.kind === "walk" ? (LOCOMOTION.walk?.speed ?? 1.4) : 1.5;
    const durationSec = Math.round(Math.min(Math.max(len / speed, 0.8), Math.max(shot.durationSec - local, 0.4)) * 10) / 10;
    const segAngle = (a: Vec3, b: Vec3) => Math.round((Math.atan2(b.x - a.x, b.z - a.z) * 180) / Math.PI);
    const curRotY = shot.elementStates[el.id]?.rotationDeg.y ?? el.rotationDeg.y;
    // If this element already has an enabled action clip in this shot
    // that the drawn span touches — the playhead sits inside it, or
    // the spans overlap — the trajectory BINDS to that clip instead
    // of stacking a second 「行走 · 路径」 clip on top of the user's
    // own action (owner's complaint, 2026-11-17: "我绘制轨迹，你怎么
    // 又加了一个动作和我加的动作重叠了"). The bound clip keeps its
    // action （奔跑 stays 奔跑） and its timing; it only gains the
    // route. A fresh clip is created only when nothing is there to
    // bind to.
    const newStart = Math.round(local * 10) / 10;
    const bindTarget = (() => {
      const mine = shot.actions.filter(
        (a) => a.elementId === el.id && a.enabled !== false,
      );
      const containing = mine.find(
        (a) => local >= a.startSec - 0.001 && local <= a.startSec + a.durationSec + 0.001,
      );
      if (containing) return containing;
      return mine.find(
        (a) => newStart < a.startSec + a.durationSec && newStart + durationSec > a.startSec,
      );
    })();
    if (bindTarget) {
      const boundId = bindTarget.id;
      const boundLabel = actionDisplayName(doc, bindTarget.action);
      updateDoc((d) => {
        const s = d.shots.find((x) => x.id === shot.id);
        const c = s?.actions.find((a) => a.id === boundId);
        if (!c) return;
        c.path = pts;
        c.from = { ...pts[0]! };
        c.to = { ...pts[pts.length - 1]! };
        if (el.kind === "mannequin") {
          c.fromRotY = segAngle(pts[0]!, pts[1]!);
          c.toRotY = segAngle(pts[pts.length - 2]!, pts[pts.length - 1]!);
        }
      });
      setDrawPath(null);
      setPathDraft([]);
      showToast(
        `轨迹已绑到「${el.name}」的「${boundLabel}」片段上（${pts.length} 个点）：沿这条轨迹走，没有另加动作`,
      );
      return;
    }
    // A drawn path under a PERSON becomes a clip that performs an
    // action along the route (gait + path-tangent heading), not the
    // figure's static pose — a pose-labelled clip ("标准站姿 · 路径")
    // is exactly what read as "drew a trajectory and the figure just
    // stood there". WHICH action is the user's call (owner
    // 2026-11-18: 没添加动作时直接画轨迹，不要默认走路，给个弹框选
    // 动作）: hold the path and open the picker; the clip is created
    // only when an action is chosen. Objects keep the pose-label
    // behaviour (they have no gait and no action to pick).
    const isWalk = el.kind === "mannequin";
    if (isWalk) {
      setPathPick({ elementId: el.id, shotId: shot.id, pts, startSec: newStart });
      setPathPickAction("");
      setDrawPath(null);
      setPathDraft([]);
      return;
    }
    const clip: ActionClip = {
      id: uid("act"),
      elementId: el.id,
      action: shot.elementStates[el.id]?.poseId ?? el.poseId ?? "stand",
      startSec: Math.round(local * 10) / 10,
      durationSec,
      from: { ...pts[0]! },
      to: { ...pts[pts.length - 1]! },
      fromRotY: curRotY,
      toRotY: curRotY,
      path: pts,
      enabled: true,
    };
    updateDoc((d) => {
      const s = d.shots.find((x) => x.id === shot.id);
      if (s) s.actions.push(clip);
    });
    setDrawPath(null);
    setPathDraft([]);
    showToast(
      `已生成「${el.name}」的${drawPath.kind === "move" ? "移动路径" : "轨迹"}（${pts.length} 个点，${durationSec.toFixed(1)} 秒）`,
    );
  }, [drawPath, camDraw, doc, pathDraft, selectedShotId, time, updateDoc, showToast]);

  // 画轨迹选动作 confirm: create the held path's clip with the picked
  // action. Duration follows the action's own speed (locomotion
  // speeds from LOCOMOTION; anything else glides at 1.5 m/s), and the
  // heading follows the path tangent, like every drawn route.
  const confirmPathPick = useCallback(() => {
    if (!pathPick || !pathPickAction) return;
    const el = doc.elements.find((e) => e.id === pathPick.elementId);
    const shot = doc.shots.find((s) => s.id === pathPick.shotId);
    if (!el || !shot) {
      setPathPick(null);
      return;
    }
    const pts = pathPick.pts;
    const probe: ActionClip = {
      id: "probe", elementId: el.id, action: "stand", startSec: 0, durationSec: 1,
      from: pts[0]!, to: pts[pts.length - 1]!, path: pts,
    };
    const len = clipPathLength(probe);
    const speed = LOCOMOTION[pathPickAction]?.speed ?? 1.5;
    const durationSec = Math.round(
      Math.min(Math.max(len / speed, 0.8), Math.max(shot.durationSec - pathPick.startSec, 0.4)) * 10,
    ) / 10;
    const segAngle = (a: Vec3, b: Vec3) => Math.round((Math.atan2(b.x - a.x, b.z - a.z) * 180) / Math.PI);
    const clip: ActionClip = {
      id: uid("act"),
      elementId: el.id,
      action: pathPickAction,
      startSec: pathPick.startSec,
      durationSec,
      from: { ...pts[0]! },
      to: { ...pts[pts.length - 1]! },
      fromRotY: segAngle(pts[0]!, pts[1]!),
      toRotY: segAngle(pts[pts.length - 2]!, pts[pts.length - 1]!),
      path: pts,
      enabled: true,
    };
    updateDoc((d) => {
      const s = d.shots.find((x) => x.id === shot.id);
      if (s) s.actions.push(clip);
    });
    const label = actionDisplayName(doc, pathPickAction);
    setPathPick(null);
    setPathPickAction("");
    showToast(
      `已生成「${el.name}」的「${label}」轨迹（${pts.length} 个点，${durationSec.toFixed(1)} 秒）：选中片段后，在时间轴片段的「动作」里还能改`,
    );
  }, [pathPick, pathPickAction, doc, updateDoc, showToast]);

  // A freehand stroke (press-drag-release in draw mode) becomes the
  // path immediately — no separate 完成 step for strokes.
  const handlePathStrokeEnd = useCallback(() => {
    if (pathDraft.length >= 2) finishDrawPath();
  }, [pathDraft, finishDrawPath]);

  // ------------------------------------------- 时间轴片段：拉边 / 删除
  // Edge-drag commit from the timeline: one updateDoc = one undo step,
  // and the dirty flag drives the normal autosave.
  const resizeClip = useCallback(
    (shotId: string, clipId: string, startSec: number, durationSec: number) => {
      updateDoc((d) => {
        const s = d.shots.find((x) => x.id === shotId);
        const c = s?.actions.find((a) => a.id === clipId);
        if (c) {
          c.startSec = startSec;
          c.durationSec = durationSec;
        }
      });
    },
    [updateDoc],
  );

  // Delete exactly one clip; its track and sibling clips are untouched.
  const deleteClip = useCallback(
    (shotId: string, clipId: string) => {
      updateDoc((d) => {
        const s = d.shots.find((x) => x.id === shotId);
        if (s) s.actions = s.actions.filter((a) => a.id !== clipId);
      });
      setSelectedClip((cur) =>
        cur && cur.shotId === shotId && cur.clipId === clipId ? null : cur,
      );
      setPathEdit((cur) =>
        cur && cur.shotId === shotId && cur.clipId === clipId ? null : cur,
      );
      showToast("已删除这个动作片段（轨道和其他片段不受影响，可撤销）");
    },
    [updateDoc, showToast],
  );

  // Delete ONLY a clip's trajectory (owner 2026-11-18: 轨迹不能删除）:
  // until now the drawn path could not be removed on its own — points
  // could be deleted one by one but never below two, and the only way
  // to get rid of the line was deleting the whole clip, action and
  // all (worst when the path had been bound onto the user's own
  // action). The clip keeps its action and timing and performs in
  // place at the route's start point.
  const deleteClipPath = useCallback(
    (shotId: string, clipId: string) => {
      updateDoc((d) => {
        const s = d.shots.find((x) => x.id === shotId);
        const c = s?.actions.find((a) => a.id === clipId);
        if (!c || !c.path || c.path.length < 2) return;
        const start = { ...c.path[0]! };
        c.path = undefined;
        c.from = start;
        c.to = { ...start };
        if (c.fromRotY != null) c.toRotY = c.fromRotY;
      });
      setPathEdit((cur) =>
        cur && cur.shotId === shotId && cur.clipId === clipId ? null : cur,
      );
      setPathEditSel(null);
      showToast("轨迹已删除（动作片段保留，在原地表演；Ctrl+Z 可撤销）");
    },
    [updateDoc, showToast],
  );

  // ------------------------------------------- 路径点编辑（点线点）
  const enterPathEdit = useCallback(
    (shotId: string, clipId: string) => {
      const shot = doc.shots.find((s) => s.id === shotId);
      const clip = shot?.actions.find((a) => a.id === clipId);
      if (!shot || !clip || !clip.path || clip.path.length < 2) return;
      // The viewport renders the edited path on the selected shot.
      selectShot(shot, { seekTo: false });
      setPathEdit({ shotId, clipId, points: clip.path.map((p) => ({ ...p })) });
      setPathEditSel(null);
      showToast("编辑路径点：拖动白点改位置，点线段中点的小点加点，选中点后可删点；点「完成」写入");
    },
    [doc, selectShot, showToast],
  );

  // Enter point editing for a drawn CAMERA route （修改机位轨迹）:
  // same point editor as clip paths, keyed by a sentinel clip id.
  const enterCamPathEdit = useCallback(
    (shotId: string, which: "position" | "target") => {
      const shot = doc.shots.find((s) => s.id === shotId);
      const route = which === "position" ? shot?.cameraPath : shot?.cameraTargetPath;
      if (!shot || !route || route.length < 2) return;
      selectShot(shot, { seekTo: false });
      setPathEdit({
        shotId,
        clipId: which === "position" ? CAM_PATH_EDIT_ID : CAM_TARGET_PATH_EDIT_ID,
        points: route.map((p) => ({ ...p })),
      });
      setPathEditSel(null);
      showToast(
        which === "position"
          ? "编辑摄像机路径：拖动白点改位置，点线段中点的小点加点，选中点后可删点；改的只是轨迹，机位的起止位置不动"
          : "编辑注视点轨迹：拖动白点改位置，点线段中点的小点加点，选中点后可删点；改的只是轨迹，机位的起止位置不动",
      );
    },
    [doc, selectShot, showToast],
  );

  // Delete ONLY a drawn camera route （删除机位轨迹）: the shot and its
  // camera stay exactly where they are — cameraStart / cameraEnd (the
  // camera's fixed positions) are never touched; playback falls back
  // to the plain start→end interpolation.
  const deleteCamPath = useCallback(
    (shotId: string, which: "position" | "target") => {
      updateDoc((d) => {
        const s = d.shots.find((x) => x.id === shotId);
        if (!s) return;
        if (which === "position") s.cameraPath = undefined;
        else s.cameraTargetPath = undefined;
      });
      setPathEdit((cur) =>
        cur &&
        cur.shotId === shotId &&
        cur.clipId === (which === "position" ? CAM_PATH_EDIT_ID : CAM_TARGET_PATH_EDIT_ID)
          ? null
          : cur,
      );
      setPathEditSel(null);
      showToast(
        which === "position"
          ? "摄像机路径已删除（机位和它的起止位置都保留，播放改回按起止机位插值；Ctrl+Z 可撤销）"
          : "注视点轨迹已删除（机位和它的起止位置都保留，播放改回按起止插值；Ctrl+Z 可撤销）",
      );
    },
    [updateDoc, showToast],
  );

  const finishPathEdit = useCallback(() => {
    if (!pathEdit) return;
    const pts = simplifyPathPoints(pathEdit.points);
    if (pts.length < 2) {
      showToast("路径至少要保留两个点");
      return;
    }
    // Camera routes: write ONLY the route back — the camera's fixed
    // start / end positions stay exactly as they were.
    if (pathEdit.clipId === CAM_PATH_EDIT_ID || pathEdit.clipId === CAM_TARGET_PATH_EDIT_ID) {
      const which = pathEdit.clipId === CAM_PATH_EDIT_ID ? "position" : "target";
      updateDoc((d) => {
        const s = d.shots.find((x) => x.id === pathEdit.shotId);
        if (!s) return;
        if (which === "position") s.cameraPath = pts;
        else s.cameraTargetPath = pts;
      });
      setPathEdit(null);
      setPathEditSel(null);
      showToast(`机位轨迹已更新（${pts.length} 个点；机位的起止位置没有动，可撤销）`);
      return;
    }
    const segAngle = (a: Vec3, b: Vec3) =>
      Math.round((Math.atan2(b.x - a.x, b.z - a.z) * 180) / Math.PI);
    updateDoc((d) => {
      const s = d.shots.find((x) => x.id === pathEdit.shotId);
      const c = s?.actions.find((a) => a.id === pathEdit.clipId);
      if (!c) return;
      c.path = pts;
      c.from = { ...pts[0]! };
      c.to = { ...pts[pts.length - 1]! };
      if (LOCOMOTION[c.action]) {
        c.fromRotY = segAngle(pts[0]!, pts[1]!);
        c.toRotY = segAngle(pts[pts.length - 2]!, pts[pts.length - 1]!);
      }
    });
    setPathEdit(null);
    setPathEditSel(null);
    showToast(`路径已更新（${pts.length} 个点，可撤销）`);
  }, [pathEdit, updateDoc, showToast]);

  const cancelPathEdit = useCallback(() => {
    setPathEdit(null);
    setPathEditSel(null);
  }, []);

  const deletePathEditPoint = useCallback(() => {
    setPathEdit((cur) => {
      if (!cur || pathEditSel == null || cur.points.length <= 2) return cur;
      return { ...cur, points: cur.points.filter((_, i) => i !== pathEditSel) };
    });
    setPathEditSel(null);
  }, [pathEditSel]);

  // ------------------------------------------- 对象树行尾 ＋ / 浮动钮共用
  const handleQuickAction = useCallback(
    (el: DirectorElement, action: "add-action" | "walk-path" | "move-path" | "pose") => {
      setSelectedElementId(el.id);
      setCamSelected(false);
      if (action === "pose") {
        openPoseLibrary(el.id);
      } else if (action === "walk-path") {
        startDrawPath(el.id, "walk");
      } else if (action === "move-path") {
        startDrawPath(el.id, "move");
      } else {
        // 将动作添加到时间轴：直接弹添加动作框选动作（确认后按放法
        // 落轨：当前分镜没动作进当前分镜、已有动作才开新分镜），和
        // 时间轴上的「＋ 添加动作」同一个框。
        if (!selectedShot) {
          showToast("还没有镜头：先新建一个镜头，再给人物排动作");
          return;
        }
        setAddDlg({ elId: el.id, action: el.kind === "mannequin" ? "walk" : "stand" });
      }
    },
    [openPoseLibrary, selectedShot, showToast, startDrawPath],
  );

  // ------------------------------------------- 时间轴动作轨道（对象行）
  // The timeline's ＋ 添加动作 / object-row ＋ / double-click all land
  // here: they open the 添加动作 dialog so the user picks the action
  // from the full list — an earlier version silently dropped in a walk
  // clip, which is exactly what the user called out.
  const quickAddClipFor = useCallback(
    (elementId: string) => {
      const el = doc.elements.find((e) => e.id === elementId);
      const shot = doc.shots.find((s) => s.id === selectedShotId);
      if (!el || !shot) {
        if (!shot) showToast("还没有选中的镜头，先建一个镜头再添加动作");
        return;
      }
      setSelectedElementId(elementId);
      setCamSelected(false);
      setAddTab("preset");
      setAddDlg({ elId: elementId, action: el.kind === "mannequin" ? "walk" : "stand" });
    },
    [doc, selectedShotId, showToast],
  );

  // 添加动作 placement (owner's rule, revised 2026-11-17): if the
  // current shot has NO action clips yet, the new clip goes INTO the
  // current shot and spans it fully (start 0, duration = the shot's
  // duration — the first action belongs in the first shot, and a clip
  // is as long as its shot by default). Only when the current shot
  // already holds actions does confirming auto-open a fresh shot
  // directly after it — reusing the source shot's camera wholesale,
  // carrying its per-element arrangement forward, and starting the
  // acting element from wherever its previous action left it at the
  // source shot's end. Existing actions are never overwritten.
  const buildActionShot = useCallback(
    (source: Shot, clip: ActionClip, el: DirectorElement, from: Vec3, endRot: Vec3): Shot => ({
      id: uid("shot"),
      name: `分镜${doc.shots.length + 1}`,
      startSec: source.startSec + source.durationSec,
      // The auto-opened shot is exactly as long as its clip: an action
      // clip spans its whole shot by default (owner's rule — clips kept
      // coming out shorter than their shot).
      durationSec: Math.round(Math.min(Math.max(clip.durationSec, 0.5), 12.5) * 10) / 10,
      cameraMove: source.cameraMove,
      cameraStart: JSON.parse(JSON.stringify(source.cameraStart)) as CamState,
      cameraEnd: JSON.parse(JSON.stringify(source.cameraEnd)) as CamState,
      cameraKeyframes: JSON.parse(JSON.stringify(source.cameraKeyframes)) as Shot["cameraKeyframes"],
      elementStates: (() => {
        const states = JSON.parse(JSON.stringify(source.elementStates)) as Shot["elementStates"];
        const prev = states[el.id];
        states[el.id] = {
          position: { x: from.x, y: 0, z: from.z },
          rotationDeg: { ...endRot },
          poseId: prev?.poseId ?? el.poseId ?? "stand",
          ...(prev?.rootY != null ? { rootY: prev.rootY } : {}),
        };
        return states;
      })(),
      actions: [clip],
      notes: `沿用机位：${source.name}`,
    }),
    [doc.shots.length],
  );

  /** Insert a built action shot right after its source shot, then
      select it and move the playhead to its start. */
  const insertActionShot = useCallback(
    (source: Shot, ns: Shot) => {
      updateDoc((d) => {
        const idx = d.shots.findIndex((x) => x.id === source.id);
        if (idx >= 0) d.shots.splice(idx + 1, 0, ns);
        else d.shots.push(ns);
      });
      selectShot(ns);
    },
    [updateDoc, selectShot],
  );

  // Dialog confirm, two branches (owner's rule, revised 2026-11-17):
  //  · the selected shot has NO actions yet → the clip lands IN this
  //    shot, spanning it fully (duration = shot duration), starting
  //    from where the element stands at this shot's start;
  //  · the shot already has actions → the clip starts a brand-new
  //    shot after it (see buildActionShot), from where the element
  //    ends the source shot.
  // Movement comes ONLY from a trajectory the user set (owner's rule,
  // 2026-11-17): a marked trajectory （标记轨迹） in the shot becomes
  // the clip's path; otherwise the action plays IN PLACE where the
  // element stands — adding 奔跑 must not invent a forward
  // destination out of speed × duration ("我只添加了动作没设置轨迹
  // 你怎么自己往前走"). A custom action's own travelM is part of
  // that action's definition and still applies; 转身 / 边走边转身
  // keep their turns, now in place.
  const confirmAddClip = useCallback(() => {
    if (!addDlg) return;
    const el = doc.elements.find((e) => e.id === addDlg.elId);
    const shot = doc.shots.find((s) => s.id === selectedShotId);
    if (!el || !shot) {
      setAddDlg(null);
      return;
    }
    const action = addDlg.action;
    const customDef = doc.customActions?.[action];
    const intoCurrent = shot.actions.length === 0;
    // Anchor moment: the shot's start when filling this shot, its end
    // when the clip opens the follow-up shot.
    const evAnchor = evaluate(
      doc,
      intoCurrent ? shot.startSec + 0.001 : shot.startSec + shot.durationSec - 0.001,
    );
    const stAnchor = evAnchor.elements.get(el.id);
    const from = stAnchor ? { x: stAnchor.position.x, y: 0, z: stAnchor.position.z } : { ...el.position, y: 0 };
    const anchorRot: Vec3 = stAnchor ? { ...stAnchor.rotationDeg } : { ...el.rotationDeg };
    const rotY = anchorRot.y;
    // The clip spans its shot: the current-shot branch ALWAYS takes
    // the shot's duration (custom actions included — their sampler
    // stretches across the clip); the follow-up shot is built exactly
    // as long as the clip, built-ins take the source shot's duration
    // so the new shot matches too, and custom actions keep their own
    // duration there (the new shot is sized to them instead).
    let durationSec = customDef
      ? Math.min(Math.max(customDef.durationSec, 0.5), 12)
      : Math.round(shot.durationSec * 10) / 10;
    if (intoCurrent) durationSec = Math.round(shot.durationSec * 10) / 10;
    // Only a user-set trajectory moves the figure: the shot's marked
    // trajectory （标记轨迹） becomes the clip's path. Built-in
    // locomotion without marks stays in place (to == from; the
    // evaluator cycles the gait by elapsed time). A custom action
    // moves only by its own definition's travel （位移跟随动画自身）.
    const isMove = !!LOCOMOTION[action] || (customDef != null && customDef.travelM > 0.05);
    const marks = (shot.marks?.[el.id] ?? []).slice().sort((a, b) => a.timeSec - b.timeSec);
    let to = { ...from };
    let toRotY = rotY;
    let path: Vec3[] | undefined;
    if (isMove && marks.length >= 2) {
      path = marks.map((m) => ({ x: m.position.x, y: 0, z: m.position.z }));
      to = { ...path[path.length - 1]! };
    } else if (customDef != null && customDef.travelM > 0.05) {
      const rad = (rotY * Math.PI) / 180;
      to = clampToStage({
        x: Math.round((from.x + Math.sin(rad) * customDef.travelM) * 100) / 100,
        y: 0,
        z: Math.round((from.z + Math.cos(rad) * customDef.travelM) * 100) / 100,
      }).pos;
    }
    if (action === "turn") {
      toRotY = rotY + 180;
    } else if (action === "walk-turn") {
      toRotY = rotY + 90;
    }
    const clip: ActionClip = {
      id: uid("act"),
      elementId: el.id,
      action,
      startSec: 0,
      durationSec,
      from, to, fromRotY: rotY, toRotY, enabled: true,
      ...(path ? { path } : {}),
    };
    const label = actionDisplayName(doc, action);
    if (intoCurrent) {
      updateDoc((d) => {
        const s = d.shots.find((x) => x.id === shot.id);
        if (s) s.actions.push(clip);
      });
      setAddDlg(null);
      showToast(
        path
          ? `已把「${el.name}」的「${label}」放进当前分镜「${shot.name}」，沿标记轨迹走，片段和分镜一样长（${durationSec.toFixed(1)} 秒）`
          : `已把「${el.name}」的「${label}」放进当前分镜「${shot.name}」，片段和分镜一样长（${durationSec.toFixed(1)} 秒）`,
      );
      return;
    }
    const ns = buildActionShot(shot, clip, el, from, anchorRot);
    insertActionShot(shot, ns);
    setAddDlg(null);
    showToast(
      path
        ? `「${shot.name}」里已有动作，已新建分镜「${ns.name}」（接在后面）：「${el.name}」的「${label}」沿标记轨迹走，原分镜的动作没动`
        : `「${shot.name}」里已有动作，已新建分镜「${ns.name}」（接在后面）：「${el.name}」的「${label}」放进新分镜，原分镜的动作没动`,
    );
  }, [addDlg, doc, selectedShotId, updateDoc, showToast, buildActionShot, insertActionShot]);

  // ---------------------------------------------------------------------
  // 自定义动作：文本生成 / 根据轨迹生成 / 本地导入 + 预览
  // ---------------------------------------------------------------------

  /** Write one sampled frame of a custom action onto the figure
      (preview only — the snapshot restore undoes it on close). */
  const writeGenFrame = useCallback(
    (elId: string, def: CustomActionDef, phase: number) => {
      const s = sampleCustomAction(def, phase);
      if (!s) return;
      updateDoc(
        (d) => {
          const t = d.elements.find((x) => x.id === elId);
          if (!t) return;
          t.joints = JSON.parse(JSON.stringify(s.joints)) as Partial<Record<JointName, Vec3>>;
          t.poseRootY = s.rootY;
          const shot = d.shots.find((x) => x.id === selectedShotId);
          if (shot) {
            const prev = shot.elementStates[elId];
            shot.elementStates[elId] = {
              position: prev?.position ?? { ...t.position },
              rotationDeg: prev?.rotationDeg ?? { ...t.rotationDeg },
              poseId: "stand",
              rootY: s.rootY,
            };
          }
        },
        { gestureKey: `genpreview-${elId}` },
      );
    },
    [updateDoc, selectedShotId],
  );

  const startGenPreview = useCallback(
    (elId: string, def: CustomActionDef) => {
      if (genSnapshotRef.current?.elId !== elId) {
        const el = doc.elements.find((e) => e.id === elId);
        const shot = doc.shots.find((s) => s.id === selectedShotId);
        genSnapshotRef.current = {
          elId,
          joints: el?.joints
            ? (JSON.parse(JSON.stringify(el.joints)) as Partial<Record<JointName, Vec3>>)
            : undefined,
          poseRootY: el?.poseRootY,
          shotState: shot?.elementStates[elId]
            ? (JSON.parse(JSON.stringify(shot.elementStates[elId])) as Shot["elementStates"][string])
            : undefined,
        };
      }
      writeGenFrame(elId, def, 0);
      setGenPreview({ elId, def, playing: true, phase: 0, startedAt: performance.now(), basePhase: 0 });
    },
    [doc, selectedShotId, writeGenFrame],
  );

  const stopGenPreview = useCallback(
    (restore: boolean) => {
      setGenPreview(null);
      const snap = genSnapshotRef.current;
      genSnapshotRef.current = null;
      if (!restore || !snap) return;
      updateDoc((d) => {
        const t = d.elements.find((x) => x.id === snap.elId);
        if (t) {
          t.joints = snap.joints;
          t.poseRootY = snap.poseRootY;
        }
        const shot = d.shots.find((x) => x.id === selectedShotId);
        if (shot) {
          if (snap.shotState) shot.elementStates[snap.elId] = snap.shotState;
          else delete shot.elementStates[snap.elId];
        }
      });
    },
    [updateDoc, selectedShotId],
  );

  // Preview playback clock: while playing, sample frames onto the figure.
  useEffect(() => {
    if (!genPreview?.playing) return;
    const iv = setInterval(() => {
      setGenPreview((cur) => {
        if (!cur?.playing) return cur;
        const elapsed = (performance.now() - cur.startedAt) / 1000;
        let phase = cur.basePhase + elapsed / Math.max(cur.def.durationSec, 0.05);
        let playing = true;
        if (phase >= 1) {
          if (cur.def.loop) phase = phase % 1;
          else {
            phase = 1;
            playing = false;
          }
        }
        writeGenFrame(cur.elId, cur.def, phase);
        return { ...cur, phase, playing };
      });
    }, 33);
    return () => clearInterval(iv);
  }, [genPreview?.playing, genPreview?.elId, writeGenFrame]);

  /** Close the add-action dialog: stop any preview and put the figure
      back exactly as it was before the preview touched it. */
  const closeAddDlg = useCallback(() => {
    stopGenPreview(true);
    setAddDlg(null);
    setGenDef(null);
    setTrackDef(null);
  }, [stopGenPreview]);

  /** Store a custom action def in the scene doc so clips can use it. */
  const registerCustomAction = useCallback(
    (def: CustomActionDef) => {
      updateDoc((d) => {
        d.customActions = { ...(d.customActions ?? {}), [def.id]: def };
      });
    },
    [updateDoc],
  );

  /** 文本生成页签：prompt → model choreographs a keyframed action. */
  const runGenerateActionText = useCallback(async () => {
    const prompt = genPrompt.trim();
    if (!prompt || genBusy) return;
    setGenBusy(true);
    try {
      const out = await api.ddGenerateAction({ prompt });
      const def = sanitizeCustomAction({ ...out, id: uid("custom") });
      if (!def) {
        showToast("生成结果不完整，请换个描述再试");
        return;
      }
      setGenDef(def);
      setGenReply(out.reply);
      if (addDlg) startGenPreview(addDlg.elId, def);
    } catch (err) {
      showToast(`动作生成失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setGenBusy(false);
    }
  }, [genPrompt, genBusy, api, showToast, addDlg, startGenPreview]);

  /** 轨迹来源：所选人物在本镜头里的路径片段 + 标记轨迹。 */
  const trackSources = useCallback(
    (elId: string, shot: Shot): { key: string; label: string; points: Vec3[]; len: number }[] => {
      const out: { key: string; label: string; points: Vec3[]; len: number }[] = [];
      for (const c of shot.actions) {
        if (c.elementId !== elId || !c.path || c.path.length < 2) continue;
        out.push({
          key: `clip:${c.id}`,
          label: `轨迹片段「${actionDisplayName(doc, c.action)}」${c.path.length} 点`,
          points: c.path,
          len: clipPathLength(c),
        });
      }
      const marks = (shot.marks?.[elId] ?? []).slice().sort((a, b) => a.timeSec - b.timeSec);
      if (marks.length >= 2) {
        const points = marks.map((m) => ({ x: m.position.x, y: 0, z: m.position.z }));
        let len = 0;
        for (let i = 1; i < points.length; i++) {
          len += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.z - points[i - 1]!.z);
        }
        out.push({ key: "marks", label: `标记轨迹 ${points.length} 点`, points, len });
      }
      return out;
    },
    [doc],
  );

  /** 根据轨迹生成页签：prompt → action joints; the clip's duration is
      trajectory length ÷ chosen speed, computed here, not by the model. */
  const runGenerateActionTrack = useCallback(async () => {
    const prompt = trackPrompt.trim();
    if (!prompt || trackBusy) return;
    setTrackBusy(true);
    try {
      const out = await api.ddGenerateAction({ prompt });
      const def = sanitizeCustomAction({ ...out, id: uid("custom") });
      if (!def) {
        showToast("生成结果不完整，请换个描述再试");
        return;
      }
      setTrackDef(def);
      setTrackReply(out.reply);
      if (addDlg) startGenPreview(addDlg.elId, def);
    } catch (err) {
      showToast(`动作生成失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTrackBusy(false);
    }
  }, [trackPrompt, trackBusy, api, showToast, addDlg, startGenPreview]);

  /** Build a clip for a custom action, with the same placement rule
      as confirmAddClip: into the current shot when it has no actions
      yet (clip capped at the shot's length), otherwise into a NEW
      shot after the selected one — existing actions never touched.
      `path` binds the clip to a trajectory (duration already computed
      by the caller) and the clip then starts at the trajectory's
      first point; without a path, the clip starts where the element
      stands at the anchor moment (shot start when filling this shot,
      shot end when opening the follow-up) and the def's own travel
      applies along its facing there. */
  const addCustomClip = useCallback(
    (def: CustomActionDef, opts?: { path?: Vec3[]; durationSec?: number }) => {
      if (!addDlg) return;
      const el = doc.elements.find((e) => e.id === addDlg.elId);
      const shot = doc.shots.find((s) => s.id === selectedShotId);
      if (!el || !shot) return;
      stopGenPreview(true);
      registerCustomAction(def);
      const intoCurrent = shot.actions.length === 0;
      const evAnchor = evaluate(
        doc,
        intoCurrent ? shot.startSec + 0.001 : shot.startSec + shot.durationSec - 0.001,
      );
      const stAnchor = evAnchor.elements.get(el.id);
      const anchorFrom = stAnchor ? { x: stAnchor.position.x, y: 0, z: stAnchor.position.z } : { ...el.position, y: 0 };
      const anchorRot: Vec3 = stAnchor ? { ...stAnchor.rotationDeg } : { ...el.rotationDeg };
      const rotY = anchorRot.y;
      let from = anchorFrom;
      let to = { ...from };
      let toRotY = rotY;
      if (opts?.path && opts.path.length >= 2) {
        from = { ...opts.path[0]! };
        to = { ...opts.path[opts.path.length - 1]! };
      } else if (def.travelM > 0.05) {
        const rad = (rotY * Math.PI) / 180;
        to = clampToStage({
          x: Math.round((from.x + Math.sin(rad) * def.travelM) * 100) / 100,
          y: 0,
          z: Math.round((from.z + Math.cos(rad) * def.travelM) * 100) / 100,
        }).pos;
      }
      let durationSec = Math.min(Math.max(opts?.durationSec ?? def.durationSec, 0.5), 12);
      // Filling an empty shot: the clip spans the whole shot like
      // every other add path (the sampler stretches across it); the
      // follow-up-shot branch keeps the def / trajectory duration
      // and the new shot is built exactly that long.
      if (intoCurrent) durationSec = Math.round(shot.durationSec * 10) / 10;
      const clip: ActionClip = {
        id: uid("act"),
        elementId: el.id,
        action: def.id,
        startSec: 0,
        durationSec,
        from, to, fromRotY: rotY, toRotY, enabled: true,
        ...(opts?.path ? { path: opts.path } : {}),
      };
      const name = el.name;
      setGenDef(null);
      setTrackDef(null);
      setAddDlg(null);
      if (intoCurrent) {
        updateDoc((d) => {
          const s = d.shots.find((x) => x.id === shot.id);
          if (s) s.actions.push(clip);
        });
        showToast(
          opts?.path
            ? `已把「${name}」的「${def.name}」放进当前分镜「${shot.name}」，沿轨迹生成（${clip.durationSec.toFixed(1)} 秒）`
            : `已把「${name}」的生成动作「${def.name}」放进当前分镜「${shot.name}」（${clip.durationSec.toFixed(1)} 秒）`,
        );
        return;
      }
      const ns = buildActionShot(shot, clip, el, from, anchorRot);
      insertActionShot(shot, ns);
      showToast(
        opts?.path
          ? `「${shot.name}」里已有动作，已新建分镜「${ns.name}」（接在后面）：「${name}」的「${def.name}」沿轨迹生成（${clip.durationSec.toFixed(1)} 秒），原分镜的动作没动`
          : `「${shot.name}」里已有动作，已新建分镜「${ns.name}」（接在后面）：「${name}」的生成动作「${def.name}」放进新分镜，原分镜的动作没动`,
      );
    },
    [addDlg, doc, selectedShotId, updateDoc, showToast, stopGenPreview, registerCustomAction, buildActionShot, insertActionShot],
  );

  /** 导入动作文件：a JSON custom-action file becomes a selectable
      action in 我的动作. */
  const importActionFile = useCallback(
    async (file: File) => {
      try {
        const text = await file.text();
        const def = sanitizeCustomAction(JSON.parse(text));
        if (!def) {
          showToast("这个文件不是可用的动作文件（缺名称或关键帧）");
          return;
        }
        registerCustomAction(def);
        setAddTab("preset");
        setAddDlg((cur) => (cur ? { ...cur, action: def.id } : cur));
        showToast(`已导入动作「${def.name}」，已在「我的动作」里选中`);
      } catch {
        showToast("动作文件读取失败，请确认是导出的 JSON 动作文件");
      }
    },
    [registerCustomAction, showToast],
  );

  // ---------------------------------------------------------------------
  // 模型：文本生成 / 本地导入
  // ---------------------------------------------------------------------

  /** Place generated/imported model parts as real stage elements,
      grouped around a free spot near the stage centre. */
  const addModelParts = useCallback(
    (modelName: string, parts: { kind: DirectorElement["kind"]; name: string; position: Vec3; rotationY: number; scale: Vec3; color: string }[]) => {
      const spot = freeSpot(doc);
      const ids: string[] = [];
      updateDoc((d) => {
        for (const p of parts) {
          const el: DirectorElement = {
            id: uid("el"),
            kind: p.kind,
            name: parts.length > 1 ? `${modelName}·${p.name}` : modelName,
            position: clampToStage({
              x: Math.round((spot.x + p.position.x) * 100) / 100,
              y: Math.max(p.position.y, 0),
              z: Math.round((spot.z + p.position.z) * 100) / 100,
            }).pos,
            rotationDeg: { x: 0, y: p.rotationY, z: 0 },
            scale: {
              x: clampVal(p.scale.x, 0.05, 8, 1),
              y: clampVal(p.scale.y, 0.05, 8, 1),
              z: clampVal(p.scale.z, 0.05, 8, 1),
            },
            color: p.color,
            visible: true,
            ...(p.kind === "mannequin" ? { poseId: "stand", joints: {}, heightM: 1.75 } : {}),
          };
          ids.push(el.id);
          d.elements.push(el);
        }
      });
      if (ids[0]) setSelectedElementId(ids[0]);
      setCamSelected(false);
    },
    [doc, updateDoc],
  );

  const runGenerateModel = useCallback(async () => {
    const prompt = modelGenPrompt.trim();
    if (!prompt || modelGenBusy) return;
    setModelGenBusy(true);
    try {
      const out = await api.ddGenerateModel({ prompt });
      addModelParts(out.name, out.parts);
      setModelGenOpen(false);
      setModelLibOpen(false);
      showToast(out.reply);
    } catch (err) {
      showToast(`模型生成失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setModelGenBusy(false);
    }
  }, [modelGenPrompt, modelGenBusy, api, addModelParts, showToast]);

  const importModelFile = useCallback(
    async (file: File) => {
      try {
        const raw = JSON.parse(await file.text()) as Record<string, unknown>;
        const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 30) : "导入模型";
        const rawParts = Array.isArray(raw.parts) ? raw.parts : [raw];
        const parts: { kind: DirectorElement["kind"]; name: string; position: Vec3; rotationY: number; scale: Vec3; color: string }[] = [];
        const kinds = new Set(["mannequin", "box", "wall", "window", "cylinder", "table", "chair", "bar", "lamp", "sphere", "plane", "cone", "torus", "pyramid", "wedge", "frustum", "capsule", "column"]);
        for (const rp of rawParts.slice(0, 8)) {
          if (!rp || typeof rp !== "object") continue;
          const p = rp as Record<string, unknown>;
          if (typeof p.kind !== "string" || !kinds.has(p.kind)) continue;
          const pos = (p.position ?? {}) as { x?: unknown; y?: unknown; z?: unknown };
          const scl = (p.scale ?? {}) as { x?: unknown; y?: unknown; z?: unknown };
          parts.push({
            kind: p.kind as DirectorElement["kind"],
            name: typeof p.name === "string" ? p.name.slice(0, 30) : "部件",
            position: { x: clampVal(pos.x, -6, 6, 0), y: clampVal(pos.y, 0, 6, 0), z: clampVal(pos.z, -6, 6, 0) },
            rotationY: clampVal(p.rotationY, -360, 360, 0),
            scale: { x: clampVal(scl.x, 0.05, 8, 1), y: clampVal(scl.y, 0.05, 8, 1), z: clampVal(scl.z, 0.05, 8, 1) },
            color: typeof p.color === "string" ? p.color : "#8a8f94",
          });
        }
        if (parts.length === 0) {
          showToast("这个文件里没有可用的模型部件");
          return;
        }
        addModelParts(name, parts);
        setModelLibOpen(false);
        showToast(`已导入模型「${name}」（${parts.length} 个部件）`);
      } catch {
        showToast("模型文件读取失败，请确认是导出的 JSON 模型文件");
      }
    },
    [addModelParts, showToast],
  );
  const toggleElementTrack = useCallback(
    (elementId: string) => {
      const shot = doc.shots.find((s) => s.id === selectedShotId);
      if (!shot) return;
      const clips = shot.actions.filter((a) => a.elementId === elementId);
      if (clips.length === 0) return;
      const next = !clips.some((c) => c.enabled !== false);
      updateDoc((d) => {
        const s = d.shots.find((x) => x.id === shot.id);
        if (!s) return;
        for (const c of s.actions) {
          if (c.elementId === elementId) c.enabled = next;
        }
      });
      showToast(next ? "这条动作轨道已生效" : "这条动作轨道已设为未生效（播放时跳过）");
    },
    [doc, selectedShotId, updateDoc, showToast],
  );

  // The object row's trash: remove the element's clips AND marks in the
  // selected shot (the element itself stays in the scene).
  const deleteElementTrack = useCallback(
    (elementId: string) => {
      const shot = doc.shots.find((s) => s.id === selectedShotId);
      const el = doc.elements.find((e) => e.id === elementId);
      if (!shot || !el) return;
      updateDoc((d) => {
        const s = d.shots.find((x) => x.id === shot.id);
        if (!s) return;
        s.actions = s.actions.filter((a) => a.elementId !== elementId);
        if (s.marks) delete s.marks[elementId];
      });
      if (markModeElId === elementId) setMarkModeElId(null);
      showToast(`已删除「${el.name}」在「${shot.name}」里的动作轨道（Ctrl+Z 可撤销）`);
    },
    [doc, markModeElId, selectedShotId, updateDoc, showToast],
  );

  // 标记轨迹： record the element's current evaluated position at the
  // playhead into the selected shot's marks for that element.
  const markNowFor = useCallback(
    (elementId: string) => {
      const shot = doc.shots.find((s) => s.id === selectedShotId);
      const el = doc.elements.find((e) => e.id === elementId);
      if (!shot || !el) return;
      const ev = evaluate(doc, time);
      const st = ev.elements.get(elementId);
      if (!st) return;
      const local = Math.round(Math.min(Math.max(time - shot.startSec, 0), shot.durationSec) * 10) / 10;
      const mark: PathMark = {
        timeSec: local,
        position: {
          x: Math.round(st.position.x * 100) / 100,
          y: 0,
          z: Math.round(st.position.z * 100) / 100,
        },
      };
      updateDoc((d) => {
        const s = d.shots.find((x) => x.id === shot.id);
        if (!s) return;
        const list = [...(s.marks?.[elementId] ?? [])].filter((m) => Math.abs(m.timeSec - local) > 0.05);
        list.push(mark);
        list.sort((a, b) => a.timeSec - b.timeSec);
        s.marks = { ...(s.marks ?? {}), [elementId]: list };
      });
      showToast(`已在 ${local.toFixed(1)}s 标记「${el.name}」的轨迹点`);
    },
    [doc, selectedShotId, time, updateDoc, showToast],
  );

  const clearMarksFor = useCallback(
    (elementId: string) => {
      const shot = doc.shots.find((s) => s.id === selectedShotId);
      if (!shot) return;
      updateDoc((d) => {
        const s = d.shots.find((x) => x.id === shot.id);
        if (s?.marks) delete s.marks[elementId];
      });
      showToast("已清除这条标记轨迹");
    },
    [doc, selectedShotId, updateDoc, showToast],
  );

  const nudgeSelected = useCallback(
    (dx: number, dz: number) => {
      if (viewMode === "camera") {
        // 机位视角：方向键平移当前镜头的机位（位置与目标一起平移），
        // 落点规则与拖动画面一致——写入播放头时刻的机位。
        const shot = currentShotInfo.shot;
        if (!shot) return;
        const cam = evaluate(doc, time).camera;
        onShotCameraCommitted(
          shot.id,
          {
            position: { ...cam.position, x: cam.position.x + dx, z: cam.position.z + dz },
            target: { ...cam.target, x: cam.target.x + dx, z: cam.target.z + dz },
            fov: cam.fov,
          },
          { gestureKey: `kbd-cam-${shot.id}` },
        );
        return;
      }
      if (!selectedElementId) return;
      updateDoc(
        (d) => {
          const el = d.elements.find((e) => e.id === selectedElementId);
          if (!el) return;
          const shot = d.shots.find((s) => s.id === selectedShotId);
          const cur = shot?.elementStates[el.id]?.position ?? el.position;
          const next = clampToStage({ x: cur.x + dx, y: cur.y, z: cur.z + dz }).pos;
          if (shot) {
            const prev = shot.elementStates[el.id];
            shot.elementStates[el.id] = {
              position: next,
              rotationDeg: prev?.rotationDeg ?? { ...el.rotationDeg },
              poseId: prev?.poseId ?? el.poseId,
            };
          } else {
            el.position = next;
          }
        },
        { gestureKey: `kbd-nudge-${selectedElementId}` },
      );
    },
    [viewMode, currentShotInfo.shot, doc, time, onShotCameraCommitted, selectedElementId, selectedShotId, updateDoc],
  );

  // 落到地面 (G / 工具条「落至地面」按钮): the selected element drops
  // AND stands back up — position Y goes to 0 (feet on the floor;
  // element origins sit at sole level) and the tilt is cleared
  // (rotation X/Z → 0, facing Y kept), however high or crooked it
  // was dragged. The old version only zeroed Y and even skipped
  // entirely when Y was already 0, so a figure knocked sideways at
  // ground level stayed sideways — the user's screenshot case.
  // Written to the selected shot's state like the arrow-key nudge,
  // or to the base arrangement when no shot is selected.
  const dropSelectedToGround = useCallback(() => {
    if (viewMode === "camera" || !selectedElementId) return;
    const el = doc.elements.find((e) => e.id === selectedElementId);
    if (!el) return;
    updateDoc(
      (d) => {
        const target = d.elements.find((x) => x.id === el.id);
        if (!target) return;
        const shot = d.shots.find((s) => s.id === selectedShotId);
        const prev = shot?.elementStates[target.id];
        const curPos = prev?.position ?? target.position;
        const curRot = prev?.rotationDeg ?? target.rotationDeg;
        const nextPos = { ...curPos, y: 0 };
        const nextRot = { x: 0, y: curRot.y, z: 0 };
        if (shot) {
          shot.elementStates[target.id] = {
            position: nextPos,
            rotationDeg: nextRot,
            poseId: prev?.poseId ?? target.poseId,
          };
        } else {
          target.position = nextPos;
          target.rotationDeg = nextRot;
        }
      },
      { gestureKey: `kbd-drop-${selectedElementId}` },
    );
    showToast(`${el.name} 已落到地面站好`);
  }, [viewMode, doc, selectedElementId, selectedShotId, updateDoc, showToast]);

  // Roam lives inside the director view only: any switch to the camera
  // view leaves it, and entering it clears view layouts / tools that
  // would fight the walker (quad / split / path drawing).
  useEffect(() => {
    if (viewMode === "camera" && roam) setRoam(false);
  }, [viewMode, roam]);

  const enterRoam = useCallback(() => {
    // 九尾's desk has roam switched off (roamEnabled=false): entering
    // is impossible there even if a stale caller fires.
    if (!roamEnabled) return;
    // Owner: the roam entry must work from ANY state — a dialog or
    // menu open, the camera view, an empty stage with nothing in it —
    // so entering first closes every overlay that could sit on top of
    // the walker, then drops into the director view and starts roam.
    setShortcutsOpen(false);
    setViewHelpOpen(false);
    setModelLibOpen(false);
    setCamCreate(null);
    setPoseLibElId(null);
    setPoseEditElId(null);
    setStaticDlg(false);
    setNodeDialogOpen(false);
    setViewMode("director");
    setQuadView(false);
    setSplitView(false);
    setDrawPath(null);
    setPathDraft([]);
    setCamDraw(null);
    setPathEdit(null);
    setViewMenuOpen(false);
    // New flow (owner 2026-11-18): entering roam first asks WHO —
    // the character-pick dialog opens; placement and the actual
    // roam start follow from there (see pickRoamPreset /
    // handleRoamPlace below).
    setRoamPickOpen(true);
  }, [showToast, roamEnabled]);

  /** Step 2 of the roam flow: a character was picked — now the user
      clicks a ground point in the scene to place it there. */
  const pickRoamPreset = useCallback(
    (preset: CharacterPreset) => {
      setRoamPickOpen(false);
      setRoamPlacing(preset);
      showToast(`在场景里点一下地面，把「${preset.name}」放在那里开始漫游（Esc 取消）`);
    },
    [showToast],
  );

  /** Step 3: the placement click — create the roam character at the
      point and start roaming as it (third person by default, so the
      user sees their character walk; V switches). */
  const handleRoamPlace = useCallback(
    (p: Vec3) => {
      const preset = roamPlacing;
      if (!preset) return;
      const id = uid("el");
      const same = doc.elements.filter((e) => e.name.startsWith(preset.name)).length;
      const name = same > 0 ? `${preset.name}${same + 1}` : preset.name;
      updateDoc((d) => {
        d.elements.push({
          id,
          kind: "mannequin",
          name,
          position: v3(p.x, 0, p.z),
          rotationDeg: v3(0, 0, 0),
          scale: v3(preset.slim, 1, preset.slim),
          color: preset.color,
          visible: true,
          poseId: "stand",
          joints: {},
          heightM: preset.heightM,
          bodyType: preset.body,
        });
      });
      setRoamPlacing(null);
      setRoamCharId(id);
      setRoamPerson("third");
      setRoam(true);
      showToast("已进入漫游：移动鼠标转视角（鼠标已隐藏，按 Alt 显示/隐藏），W 走路、W+Shift 跑步，空格跳跃，C 蹲下、Z 趴下，F 互动（开窗/关窗），V 切换第一/第三人称，Esc 退出");
    },
    [roamPlacing, doc.elements, updateDoc, showToast],
  );

  /** F interact (StageCanvas found the nearest openable): toggle
      the window's open state in the doc; StageCanvas animates it. */
  const handleRoamInteract = useCallback(
    (elementId: string) => {
      const el = doc.elements.find((e) => e.id === elementId);
      if (!el) return;
      const opening = !el.open;
      updateDoc((d) => {
        const t = d.elements.find((e) => e.id === elementId);
        if (t) t.open = opening;
      });
      showToast(opening ? "窗户已打开" : "窗户已关上");
    },
    [doc.elements, updateDoc, showToast],
  );

  // Leaving roam removes the roam character again （退出漫游，自己的
  // 角色跟随消失） — it only ever existed to be walked around as.
  useEffect(() => {
    if (roam || !roamCharId) return;
    const id = roamCharId;
    setRoamCharId(null);
    setRoamHint(null);
    updateDoc((d) => {
      d.elements = d.elements.filter((e) => e.id !== id);
    });
    if (selectedElementId === id) setSelectedElementId(null);
  }, [roam, roamCharId, updateDoc, selectedElementId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (roamPlacing) {
        // Choosing the roam start point: Esc cancels back to the
        // director view (and stops here — the node host's own Esc
        // listener must not close the whole desk for it).
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setRoamPlacing(null);
          showToast("已取消漫游");
        }
        return;
      }
      if (drawPath) {
        // While drawing a path, Esc cancels and Enter finishes; other
        // workbench keys stay out of the way.
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cancelDrawPath();
        } else if (e.key === "Enter") {
          e.preventDefault();
          finishDrawPath();
        }
        return;
      }
      if (pathEdit) {
        // Path-point editing: Esc cancels, Enter commits, Delete removes
        // the selected point (never the clip / element / shot).
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cancelPathEdit();
        } else if (e.key === "Enter") {
          e.preventDefault();
          finishPathEdit();
        } else if ((e.key === "Delete" || e.key === "Backspace") && pathEditSel != null) {
          e.preventDefault();
          deletePathEditPoint();
        }
        return;
      }
      if (shortcutsOpen || viewHelpOpen || modelLibOpen || camCreate || poseLibElId || poseEditElId || staticDlg || nodeDialogOpen || roamPickOpen || pathPick) {
        if (e.key === "Escape") {
          e.stopPropagation();
          setPathPick(null);
          setRoamPickOpen(false);
          setNodeDialogOpen(false);
          setShortcutsOpen(false);
          setViewHelpOpen(false);
          setModelLibOpen(false);
          setCamCreate(null);
          if (poseLibElId) restorePoseSnapshot();
          setPoseLibElId(null);
          setPoseEditElId(null);
          setStaticDlg(false);
        }
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (mod && (e.key === "z" || e.key === "Z")) {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if (mod && (e.key === "y" || e.key === "Y")) {
        e.preventDefault();
        redo();
        return;
      }
      if (mod || e.altKey) return;

      // While roaming, the keyboard belongs to the walker (StageCanvas
      // reads WASD and the C / Z posture keys itself): no nudging /
      // deleting / tool switching under the user's feet. Esc leaves
      // roam mode.
      if (roam) {
        if (e.key === "Escape") {
          // Consumed: exit roam only — the node host's Esc listener
          // (bubble phase) must not also close the whole desk.
          e.stopPropagation();
          setRoam(false);
        } else if (e.key === "v" || e.key === "V") {
          setRoamPerson((p) => (p === "first" ? "third" : "first"));
          showToast(
            roamPerson === "first"
              ? "第三人称：镜头跟在身后，看着自己往前走"
              : "第一人称：走进场景里看",
          );
        }
        return;
      }

      const step = e.shiftKey ? 0.5 : 0.1;
      switch (e.key) {
        case " ":
          if (target?.closest("button, a")) return;
          e.preventDefault();
          togglePlay();
          break;
        case "Escape":
          if (selectedElementId) {
            // Consumed (deselect only): the node host's Esc listener
            // must not read this as "close the whole desk".
            e.stopPropagation();
            setSelectedElementId(null);
          }
          break;
        case "Delete":
        case "Backspace":
          if (
            selectedClip &&
            doc.shots.some(
              (s) => s.id === selectedClip.shotId && s.actions.some((a) => a.id === selectedClip.clipId),
            )
          ) {
            // A selected timeline clip wins over element / shot deletion.
            e.preventDefault();
            deleteClip(selectedClip.shotId, selectedClip.clipId);
          } else if (selectedElementId && doc.elements.some((x) => x.id === selectedElementId)) {
            e.preventDefault();
            deleteSelectedElement();
          } else if (selectedShotId) {
            // No (live) element selection: Delete removes the selected
            // shot — the timeline path the user expects to work.
            e.preventDefault();
            deleteSelectedShot();
          }
          break;
        case "ArrowLeft":
          e.preventDefault();
          nudgeSelected(-step, 0);
          break;
        case "ArrowRight":
          e.preventDefault();
          nudgeSelected(step, 0);
          break;
        case "ArrowUp":
          e.preventDefault();
          nudgeSelected(0, -step);
          break;
        case "ArrowDown":
          e.preventDefault();
          nudgeSelected(0, step);
          break;
        case ",":
        case ".": {
          const idx = doc.shots.findIndex((s) => s.id === selectedShotId);
          const next =
            e.key === ","
              ? doc.shots[idx - 1]
              : doc.shots[idx >= 0 ? idx + 1 : 0];
          if (next) selectShot(next);
          break;
        }
        case "v":
        case "V":
          setViewMode((m) => (m === "director" ? "camera" : "director"));
          break;
        case "f":
        case "F":
          focusSelected();
          break;
        case "0":
          setToolMode("select");
          break;
        case "1":
          setToolMode("move");
          break;
        case "2":
          setToolMode("rotate");
          break;
        case "3":
          setToolMode("scale");
          break;
        case "g":
        case "G":
          dropSelectedToGround();
          break;
        case "-":
        case "_":
          stageRef.current?.adjustViewFov(4);
          break;
        case "=":
        case "+":
          stageRef.current?.adjustViewFov(-4);
          break;
        case "?":
          setShortcutsOpen(true);
          break;
      }
    };
    // Capture phase: the desk's keys must still land even if some
    // bubble-phase handler elsewhere in the page stops propagation
    // (a focused field under an overlay was silencing every shortcut).
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [
    shortcutsOpen, viewHelpOpen, modelLibOpen, camCreate, poseLibElId, poseEditElId, staticDlg, nodeDialogOpen, undo, redo,
    togglePlay, selectedElementId, focusSelected,
    deleteSelectedElement, deleteSelectedShot, nudgeSelected, dropSelectedToGround, doc.shots, doc.elements,
    selectedShotId, selectShot, drawPath, cancelDrawPath, finishDrawPath, restorePoseSnapshot,
    pathEdit, pathEditSel, cancelPathEdit, finishPathEdit, deletePathEditPoint,
    selectedClip, deleteClip, roam, roamPerson, showToast,
    roamPlacing, roamPickOpen, pathPick,
  ]);

  // ------------------------------------------------------------ render
  const shotLocal = selectedShot
    ? Math.min(Math.max(time - selectedShot.startSec, 0), selectedShot.durationSec)
    : 0;
  const fovShown = viewMode === "camera" ? currentShotInfo.camFov : directorFov;

  return (
    <div
      className={`flex min-h-0 flex-1 flex-col${roam && !roamCursorShown ? " roam-cursor-hidden" : ""}`}
      style={roam && !roamCursorShown ? { cursor: "none" } : undefined}
    >
      {/* top strip （即梦式）: the single merged header row — left =
          tab nav + project + save state, center = 静态 / 动态预演
          switch, right = export actions + PHASE tag. It carries the
          old standalone header's surface / border styling so the stage
          tab shows exactly one top bar. */}
      {/* 手机收起态窄条（作者 2026-11-19，只在 <sm 显示）：顶部面板
          收起时只剩这一条——场景名 + 展开箭头，3D 视野占满屏幕。 */}
      {!topBarOpen && (
        <div className="desk-touch flex items-center gap-2 border-b border-[var(--border)] bg-[var(--surface)] px-3 pb-1.5 pt-[calc(0.375rem+env(safe-area-inset-top))] sm:hidden">
          <span className="min-w-0 flex-1 truncate text-[14.5px] font-semibold">
            {doc.name}
          </span>
          <button
            type="button"
            aria-label="展开顶部面板"
            aria-expanded={false}
            data-tip="展开顶部面板：显示返回、页签、场景切换和导出等全部顶部控制"
            data-tip-pos="below"
            onClick={() => setTopBarOpen(true)}
            className="flex min-h-[36px] shrink-0 items-center gap-1 rounded-md border border-[var(--border)] px-3 text-[13px] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--surface-alt)]/60"
          >
            展开
            <span aria-hidden="true" className="text-[11px]">▾</span>
          </button>
        </div>
      )}
      <div
        className={`desk-touch flex-wrap items-center gap-2 border-b border-[var(--border)] bg-[var(--surface)] px-3 pb-1.5 pt-[calc(0.375rem+env(safe-area-inset-top))] sm:flex sm:px-4 ${
          topBarOpen ? "flex" : "hidden"
        }`}
      >
        <nav aria-label="主导航" className="flex items-center gap-1">
          {headerNav}
        </nav>
        <input
          {...FIELDS.ddSaveScene.name}
          aria-label="项目名称"
          defaultValue={doc.name}
          key={doc.name}
          onBlur={(e) => {
            const name = e.target.value.trim();
            if (name && name !== doc.name) updateDoc((d) => { d.name = name; });
          }}
          className="min-h-[34px] w-44 rounded-md border border-transparent bg-transparent px-2 text-[14.5px] font-semibold transition-colors hover:border-[var(--border)] focus:border-[var(--accent)] focus:bg-[var(--surface)] focus:outline-none"
        />
        {/* 场景切换 + 新建 + 删除：每个场景是独立存档，切换只是换一份
            文档，新建另存一行；下拉里每个已有场景行尾有「删除」，点后
            先行内确认，确认才删——删的是当前场景会自动切到剩下的
            最近一个（App 的 onDeleteScene 处理）。 */}
        <div className="flex items-center gap-1.5">
          <div className="relative">
            <button
              type="button"
              aria-label="切换场景"
              data-tip="切换场景：打开场景列表，切换到另一个已保存的场景"
              data-tip-pos="below"
              aria-haspopup="listbox"
              aria-expanded={switcherOpen}
              onClick={() => {
                setSwitcherOpen((v) => !v);
                setConfirmDeleteId(null);
              }}
              className="flex min-h-[32px] max-w-[168px] items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2 text-[12.5px] text-[var(--text)] transition-colors hover:border-[var(--accent)]"
            >
              <span className="min-w-0 flex-1 truncate text-left">
                {scenes.find((s) => s.id === sceneId)?.name ?? doc.name}
                {sceneId === null ? "（未保存）" : ""}
              </span>
              <span aria-hidden="true" className="shrink-0 text-[10px] text-[var(--dim)]">▾</span>
            </button>
            {switcherOpen && (
              <>
                <div
                  aria-hidden="true"
                  className="fixed inset-0 z-40"
                  onClick={() => {
                    setSwitcherOpen(false);
                    setConfirmDeleteId(null);
                  }}
                />
                <div
                  role="listbox"
                  aria-label="已有场景"
                  className="absolute left-0 top-[calc(100%+4px)] z-50 max-h-[320px] w-[248px] overflow-y-auto rounded-md border border-[var(--border)] bg-[var(--surface)] py-1 shadow-[0_12px_32px_rgba(0,0,0,0.45)]"
                >
                  {scenes.length === 0 && (
                    <p className="px-3 py-2 text-[12.5px] text-[var(--dim)]">还没有已保存的场景</p>
                  )}
                  {scenes.map((s) => (
                    <div
                      key={s.id}
                      role="option"
                      aria-selected={s.id === sceneId}
                      className={`flex items-center gap-1 px-1.5 py-0.5 ${s.id === sceneId ? "bg-[var(--surface-alt)]" : ""}`}
                    >
                      {confirmDeleteId === s.id ? (
                        <>
                          <span className="min-w-0 flex-1 truncate px-1.5 text-[12.5px] text-[#f0b9c2]">
                            删除「{s.name}」？
                          </span>
                          <button
                            type="button"
                            aria-label={`确认删除场景 ${s.name}`}
                            data-tip={`确认删除：真的删掉场景「${s.name}」，删了不能恢复`}
                            data-tip-pos="below"
                            disabled={deletingId === s.id}
                            onClick={() => {
                              setDeletingId(s.id);
                              onDeleteScene(s.id);
                              setSwitcherOpen(false);
                              setConfirmDeleteId(null);
                              setDeletingId(null);
                            }}
                            className="min-h-[28px] shrink-0 rounded bg-[#a33b4c] px-2 text-[12px] font-semibold text-white transition-opacity disabled:opacity-50"
                          >
                            删除
                          </button>
                          <button
                            type="button"
                            aria-label="取消删除"
                            data-tip="取消删除：不删了，回到场景列表"
                            data-tip-pos="below"
                            onClick={() => setConfirmDeleteId(null)}
                            className="min-h-[28px] shrink-0 rounded border border-[var(--border)] px-2 text-[12px] text-[var(--dim)] hover:text-[var(--text)]"
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            aria-label={`切换到场景 ${s.name}`}
                            data-tip={`切换到场景：打开场景「${s.name}」`}
                            data-tip-pos="below"
                            onClick={() => {
                              setSwitcherOpen(false);
                              if (s.id !== sceneId) onSwitchScene(s.id);
                            }}
                            className="min-h-[30px] min-w-0 flex-1 truncate rounded px-1.5 text-left text-[12.5px] text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)]"
                          >
                            {s.name}
                            {s.id === sceneId ? " ·当前" : ""}
                          </button>
                          <button
                            type="button"
                            aria-label={`删除场景 ${s.name}`}
                            data-tip={`删除场景：删掉场景「${s.name}」（会先让你再确认一次）`}
                            data-tip-pos="below"
                            onClick={() => setConfirmDeleteId(s.id)}
                            className="min-h-[28px] shrink-0 rounded px-2 text-[12px] text-[#e39aa6] transition-colors hover:bg-[#4a2b33] hover:text-[#f3d9de]"
                          >
                            删除
                          </button>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
          <button
            type="button"
            onClick={onNewScene}
            disabled={creating}
            data-tip="新建场景：新建一个空白场景（空时间轴、零镜头、16:9），当前场景会保留，可随时切换回来"
            data-tip-pos="below"
            className="min-h-[32px] shrink-0 rounded-md bg-[var(--accent)] px-3 text-[12.5px] font-semibold text-[#10222a] transition-opacity disabled:opacity-50"
          >
            {creating ? "新建中…" : "＋ 新建"}
          </button>
        </div>
        <div className="flex overflow-hidden rounded-md border border-[var(--border)]" role="group" aria-label="画幅">
          {(["16:9", "9:16"] as const).map((a) => (
            <button
              key={a}
              type="button"
              aria-pressed={doc.aspect === a}
              data-tip={a === "16:9" ? "画幅 16:9：横屏宽画幅" : "画幅 9:16：竖屏画幅"}
              data-tip-pos="below"
              onClick={() => updateDoc((d) => { d.aspect = a; })}
              className={`min-h-[32px] px-3 font-mono text-[12px] ${doc.aspect === a ? "bg-[var(--accent)] font-semibold text-[#10222a]" : "bg-[var(--surface)] text-[var(--dim)] hover:text-[var(--text)]"}`}
            >
              {a}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setShortcutsOpen(true)}
          data-tip="使用教程：打开导演台的操作说明和全部快捷键"
          data-tip-pos="below"
          className="min-h-[32px] rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 text-[12.5px] text-[var(--dim)] transition-colors hover:text-[var(--text)]"
        >
          使用教程
        </button>
        <span className="flex items-center font-mono text-[12px] text-[var(--dim)]" aria-live="polite">
          {!dirty && savedAt && (
            <span className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
          )}
          {saveMut.isPending ? "保存中…" : dirty ? "未保存" : savedAt ? `已保存 ${savedAt}` : "已载入"}
        </span>

        {/* 静态预演 / 动态预演 （即梦式二段开关） */}
        <div
          className="mx-auto flex rounded-lg border border-[var(--border)] bg-[var(--code-bg)] p-1"
          role="group"
          aria-label="预演模式"
        >
          {(
            [
              ["static", "静态预演"],
              ["dynamic", "动态预演"],
            ] as const
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              aria-pressed={previewMode === mode}
              data-tip={
                mode === "static"
                  ? "静态预演：编辑场景布置、基础站位和姿势"
                  : "动态预演：按时间轴播放演出，看动作和镜头运动"
              }
              data-tip-pos="below"
              onClick={() => {
                if (mode === "static") {
                  setPreviewMode("static");
                  setPlaying(false);
                } else {
                  requestDynamic();
                }
              }}
              className={`min-h-[32px] rounded-md px-4 text-[13px] transition-colors ${
                previewMode === mode
                  ? "bg-[var(--surface-alt)] font-semibold text-[var(--text)] shadow-[inset_0_0_0_1px_var(--border)]"
                  : "text-[var(--dim)] hover:text-[var(--text)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="ml-auto flex items-center gap-1.5 lg:ml-0">
          <button
            type="button"
            onClick={exportScreenshot}
            data-tip={landsOnCanvas ? "截图：把当前视口画面截下来，存到导演台节点上（最多 3 张，满了先选覆盖哪一张）" : "截图：把当前视口画面存成一张图片下载"}
            data-tip-pos="below"
            disabled={snapUploading}
            className="min-h-[32px] rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 text-[12.5px] text-[var(--dim)] transition-colors hover:text-[var(--text)] disabled:opacity-50"
          >
            {snapUploading ? "截图中…" : "截图"}
          </button>
          <button
            type="button"
            onClick={recordVideo}
            data-tip={landsOnCanvas ? "导出视频：把动态预演从头录下来，录好直接存到导演台节点上（最多 1 个，已有视频时先确认覆盖）；导演台不锁定，改完可以再导出" : "导出视频：把动态预演从头录下来，导出成视频文件下载到本机"}
            data-tip-pos="below"
            disabled={recording || exporting}
            className="min-h-[32px] rounded-md bg-[var(--accent)] px-3.5 text-[12.5px] font-semibold text-[#10222a] transition-opacity disabled:opacity-50"
          >
            {recording ? "● 录制中…" : exporting ? "导出中…" : "导出视频"}
          </button>
          {/* 「新建节点」：把当前导演台场景新建为画布上的导演台
              节点（与导出视频分开并排；点开弹窗选项目 + 节点名，
              确认即真建，作者 2026-11-17 定）。只在独立导演台
              （右上角白模切换进的作者空间）里出现；从画布节点双击
              打开的导演台是那个节点自己的、完全独立，节点里面不
              该新建节点（作者 2026-11-18 定），故节点模式
              （ownerAssetId 非空）不渲染这个按键，弹窗也打不开。 */}
          {ownerAssetId == null && (
            <button
              type="button"
              onClick={openNodeDialog}
              data-tip="新建节点：把当前导演台场景新建为画布上的导演台节点（落在所选项目画布正中心，带着刚摆好的内容）"
              data-tip-pos="below"
              className="min-h-[32px] rounded-md border border-[var(--accent-2)] px-3.5 text-[12.5px] font-semibold text-[var(--accent-2)] transition-colors hover:bg-[var(--accent-2)] hover:text-[#fdf3f0]"
            >
              新建节点
            </button>
          )}
        </div>
        {headerTag}
        {/* 手机收起键（只在 <sm 显示）：展开态下点它把整块顶部面板
            收回成窄条；桌面版不渲染、恒展开。 */}
        <button
          type="button"
          aria-label="收起顶部面板"
          aria-expanded={true}
          data-tip="收起顶部面板：只留场景名一条窄条，3D 视野占满屏幕"
          data-tip-pos="below"
          onClick={() => setTopBarOpen(false)}
          className="flex min-h-[32px] shrink-0 items-center gap-1 rounded-md border border-[var(--border)] px-3 text-[12.5px] text-[var(--dim)] transition-colors hover:text-[var(--text)] sm:hidden"
        >
          收起
          <span aria-hidden="true" className="text-[11px]">▴</span>
        </button>
      </div>

      {/* 舞台区（即梦式）: 导演台视口在最底层、整块区域全屏铺满，
          尺寸永不变化；左资产 / 右对象+属性 / 底部时间轴都是浮在
          视口上面的盖板（绝对定位），打开不挤压视口、视口不変形。
          三栏默认收起，每栏边上有箭头按键：点一下展开、再点收起、只剩箭头
          贴着边，再点展开 */}
      <div
        className="relative min-h-0 flex-1 overflow-hidden"
        style={{ "--dock": `${dockH}px`, "--dock-l": `${dockL}px`, "--dock-r": `${dockR}px` } as CSSProperties}
      >
      {/* left: assets panel — overlay sheet + its edge arrow tab */}
      <div ref={leftDockRef} className="desk-touch absolute inset-y-0 left-0 z-30 flex">
      {leftOpen && (
      <aside className="h-full w-[min(248px,82vw)] overflow-y-auto overscroll-contain border-r border-[var(--border)] bg-[var(--surface)] px-3 pb-[calc(var(--dock,0px)+12px)] pt-3 shadow-[12px_0_32px_rgba(0,0,0,0.35)] sm:px-4 lg:px-3.5">
        <AssetsPanel
          onAddCharacter={addCharacter}
          onAddPerson={addPerson}
          onAddModel={(item) => addModelElement(item)}
          onApplyEnvPreset={applyEnvPreset}
          onApplyFlatBg={(color) =>
            updateDoc((d) => {
              d.environment.bgColor = color;
              d.environment.preset = "平面背景";
            })
          }
          onCameraPreset={createCameraPreset}
          onOpenCamCreate={openCamCreate}
        />
      </aside>
      )}
      <button
        type="button"
        aria-label={leftOpen ? "收起资产栏" : "展开资产栏"}
        aria-expanded={leftOpen}
        data-tip={leftOpen ? "资产栏：点一下收起，只留一个箭头" : "资产栏：点一下展开，角色、物体、背景、机位素材都在这里"}
        data-tip-pos="right"
        onClick={() => {
          const opening = !leftOpen;
          setLeftOpen(opening);
          // Narrow screens: side sheets are mutually exclusive.
          if (opening && window.innerWidth < 1024) setRightOpen(false);
        }}
        className="flex w-6 shrink-0 items-center justify-center border-r border-[var(--border)] bg-[var(--surface)] text-[15px] text-[var(--dim)] transition-colors hover:text-[var(--text)]"
      >
        <span aria-hidden="true">{leftOpen ? "‹" : "›"}</span>
      </button>
      </div>

      {/* center: the director viewport — the bottom layer of the stage
          region, always filling it edge to edge. Panels open and close
          above it; this box never resizes, so the 3D view never warps. */}
      <div className="absolute inset-0 overflow-hidden bg-[#1c2635] [container-type:size]">
        <StageCanvas
          ref={stageRef}
          doc={doc}
          playing={playing && previewMode === "dynamic"}
          playRate={speed}
          staticMode={previewMode === "static"}
          labelsOn={labelsOn}
          gizmoSnap={gizmoSnap}
          pipEnabled={pipOpen && viewMode === "director" && !splitView}
          pipSource={pipSource}
          pipDockRight={dockR}
          splitView={splitView}
          viewMode={viewMode}
          roam={roam}
          roamPerson={roamPerson}
          roamCharId={roamCharId}
          roamPlace={roamPlacing != null}
          onRoamPlace={handleRoamPlace}
          onRoamInteract={handleRoamInteract}
          onRoamInteractHint={setRoamHint}
          onRoamExitRequest={() => setRoam(false)}
          onRoamCursorChange={setRoamCursorShown}
          onRoamLockStateChange={setRoamLocked}
          displayMode={displayMode}
          quadView={quadView}
          toolMode={toolMode}
          selectedElementId={selectedElementId}
          selectedShotId={selectedShotId}
          cameraSelected={camSelected}
          hiddenCams={hiddenCams}
          onSelectElement={(id) => {
            setSelectedElementId(id);
            setCamSelected(false);
          }}
          onSelectCamera={(shotId) => {
            const s = doc.shots.find((x) => x.id === shotId);
            setSelectedElementId(null);
            setCamSelected(true);
            if (s) selectShot(s);
            showToast("已选中机位：切移动 / 旋转 / 缩放工具（1 / 2 / 3）拖三轴手柄调位置 / 朝向 / 视野");
          }}
          onElementDragged={onElementDragged}
          onElementRotated={onElementRotated}
          onElementTransform={onElementTransform}
          onShotCameraCommitted={onShotCameraCommitted}
          drawPath={drawPath}
          pathDraft={pathDraft}
          onPathPoint={handlePathPoint}
          onDraftPointHeight={(index, y) =>
            setPathDraft((prev) => prev.map((pt, i) => (i === index ? { ...pt, y } : pt)))
          }
          onPathPointHeight={(index, y) =>
            setPathEdit((cur) =>
              cur
                ? { ...cur, points: cur.points.map((pt, i) => (i === index ? { ...pt, y } : pt)) }
                : cur,
            )
          }
          onPathStrokeEnd={handlePathStrokeEnd}
          pathEdit={pathEdit ? { clipId: pathEdit.clipId, points: pathEdit.points } : null}
          pathEditSel={pathEditSel}
          onPathPointMove={(index, p) =>
            setPathEdit((cur) =>
              cur ? { ...cur, points: cur.points.map((pt, i) => (i === index ? p : pt)) } : cur,
            )
          }
          onPathPointInsert={(afterIndex) =>
            setPathEdit((cur) => {
              if (!cur) return cur;
              const a = cur.points[afterIndex];
              const b = cur.points[afterIndex + 1];
              if (!a || !b) return cur;
              const r2 = (v: number) => Math.round(v * 100) / 100;
              const mid: Vec3 = { x: r2((a.x + b.x) / 2), y: 0, z: r2((a.z + b.z) / 2) };
              const points = [...cur.points];
              points.splice(afterIndex + 1, 0, mid);
              return { ...cur, points };
            })
          }
          onPathPointSelect={setPathEditSel}
          onSelectAnchor={setSelAnchor}
          onDirectorFovChange={setDirectorFov}
          onTimeChange={setTime}
          onEnded={() => {
            if (loopRef.current) {
              stageRef.current?.seek(0);
              setTime(0);
            } else {
              setPlaying(false);
            }
          }}
        />
        {/* Floating quick actions on the selected figure （即梦式）: four
            round buttons ride above the character's head — add action to
            timeline / draw walk path / preset pose / drop to ground. The
            anchor is the head position projected by StageCanvas each
            frame.
            NOTE (sync fix): the hover fill below uses the literal accent
            hex (#5ea9b8, the value of --accent in this app) instead of
            hover:bg-[var(--accent)] — the host app's theme.css carries a
            global [class*="bg-[var(--accent)]"] { color: #10222a } rule
            that substring-matches the hover class too, which painted
            these icons near-black on the near-black button at rest
            (four black circles, owner 2026-11-17). The standalone test
            space has no such rule, which is why it only broke after the
            v65 sync. The same literal-hex swap was applied to the other
            variant-prefixed accent fills in this file whose resting
            text must stay light: the roam touch buttons (active:) and
            the two tab underlines (after:). */}
        {selectedElement?.kind === "mannequin" && selAnchor && viewMode === "director" && !roam && !quadView && !drawPath && !pathEdit && (
          <div
            className="desk-touch absolute z-20 flex -translate-x-1/2 gap-1.5"
            style={{
              // Clamp the centred toolbar (178px wide, four buttons)
              // inside the viewport: a character near the left/right
              // edge would otherwise push its first/last button
              // off-screen.
              left: `clamp(94px, ${selAnchor.x}px, calc(100% - 94px))`,
              top: Math.max(selAnchor.y - 52, 4),
            }}
            role="toolbar"
            aria-label={`${selectedElement.name} 快捷操作`}
          >
            {(
              [
                {
                  action: "add-action" as const,
                  label: "将动作添加到时间轴",
                  icon: (
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
                      <rect x="3" y="5" width="18" height="14" rx="2" />
                      <path d="M3 9h18M7.5 5v14M16.5 5v14" />
                    </svg>
                  ),
                },
                {
                  action: "walk-path" as const,
                  label: "绘制行走路径",
                  icon: (
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M4 19c3-1 4-4 4-7" />
                      <path d="M9 5.5c2.5 2 6 2.5 9 1.5" />
                      <circle cx="4" cy="19" r="1.4" fill="currentColor" stroke="none" />
                      <circle cx="18.5" cy="6.5" r="1.4" fill="currentColor" stroke="none" />
                      <path d="M8 12.5c2 .5 3.5 2 4.5 4" strokeDasharray="2.5 2.5" />
                    </svg>
                  ),
                },
                {
                  action: "pose" as const,
                  label: "预设姿势",
                  icon: (
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                      <circle cx="12" cy="5.4" r="2.4" />
                      <path d="M12 9v5M12 10.8L9.2 12.8M12 10.8l2.8 2M12 14l-2.5 5.2M12 14l2.5 5.2" />
                    </svg>
                  ),
                },
              ]
            ).map((b) => (
              <button
                key={b.action}
                type="button"
                aria-label={b.label}
                data-tip={
                  b.action === "add-action"
                    ? "将动作添加到时间轴：给这个人物挑一个动作，放进时间轴里演出"
                    : b.action === "walk-path"
                      ? "绘制行走路径：在地面上划出路线，人物沿着这条路线走"
                      : "预设姿势：从姿势库里给这个人物摆一个静态姿势"
                }
                onClick={() => handleQuickAction(selectedElement, b.action)}
                className="flex h-10 w-10 items-center justify-center rounded-full border border-white/15 bg-[#131a26]/92 text-[#eae7da] shadow-lg backdrop-blur-sm transition-colors hover:bg-[#5ea9b8] hover:text-[#10222a]"
              >
                {b.icon}
              </button>
            ))}
            {/* 落到地面：人物被拖到空中 / 拖歪时，一键落回地面站好
                （作者 2026-11-17 令，与左工具条按钮、G 键同效）。 */}
            <button
              type="button"
              aria-label="落到地面（快捷键 G）"
              data-tip="落至地面（G）：人物落回地面站好，脚底贴地、倾斜清零"
              onClick={dropSelectedToGround}
              className="flex h-10 w-10 items-center justify-center rounded-full border border-white/15 bg-[#131a26]/92 text-[#eae7da] shadow-lg backdrop-blur-sm transition-colors hover:bg-[#5ea9b8] hover:text-[#10222a]"
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 3v11" />
                <path d="M7.5 10.5L12 15l4.5-4.5" />
                <path d="M4.5 20.5h15" />
              </svg>
            </button>
          </div>
        )}
        {/* Path-drawing banner: while a drawing is active the viewport
            clicks add waypoints; finish / cancel live here (Enter / Esc
            work too). */}
        {drawPath && (
          <div className="absolute left-1/2 top-2 z-30 flex w-[min(560px,calc(100%-16px))] -translate-x-1/2 flex-wrap items-center gap-2 rounded-lg border border-[var(--accent)]/60 bg-[#131a26]/94 px-3 py-2 shadow-xl backdrop-blur-sm">
            <span className="min-w-0 flex-1 text-[12.5px] leading-snug text-[#eae7da]">
              {camDraw ? (
                <>
                  正在给镜头「{doc.shots.find((s) => s.id === camDraw.shotId)?.name ?? ""}」
                  {camDraw.which === "position" ? "绘制摄像机路径" : "绘制注视点轨迹"}
                  ：在地面上逐个点击放点，点与点连成轨迹（已 {pathDraft.length} 点），点完点「完成」。
                  {camDraw.which === "position"
                    ? "播放时，机位沿这条线平稳移动。"
                    : "播放时，机位的注视点沿这条线移动，镜头一路看着它走。"}
                  点先落在地面上定前后左右；放好后按住这个点往上拖抬高、往下拖降低（高度是叠加在机位原高度上的偏移）。绘制时按住滚轮（中键）拖动只转视角角度（上下俯仰、左右转向），移动画面用按键（W/S/A/D 前后左右、X 上升 / C 下降），滚轮滚动也能平移画面，够到画面外的地面再接着点。
                </>
              ) : (
                <>
                  正在给「{doc.elements.find((e) => e.id === drawPath.elementId)?.name ?? ""}」
                  {drawPath.kind === "walk" ? "绘制行走路径" : drawPath.kind === "move" ? "绘制移动路径" : "绘制轨迹"}
                  ：按住鼠标在地面上划出路线，松手后生成（已 {pathDraft.length} 点）；也可以逐个点击加点后点「完成」。没有可绑定的动作时会先弹框选动作。绘制时按住滚轮（中键）拖动只转视角角度（上下俯仰、左右转向），移动画面用按键（W/S/A/D 前后左右、X 上升 / C 下降），滚轮滚动也能平移画面，够到画面外的地面。
                </>
              )}
            </span>
            <button
              type="button"
              onClick={finishDrawPath}
              data-tip="完成绘制：按划出的路线生成路径"
              disabled={pathDraft.length < 2}
              className="min-h-[34px] rounded-md bg-[var(--accent)] px-3.5 text-[13px] font-semibold text-[#10222a] disabled:opacity-40"
            >
              完成（Enter）
            </button>
            <button
              type="button"
              onClick={cancelDrawPath}
              data-tip="取消绘制：不生成路径，退出绘制"
              className="min-h-[34px] rounded-md border border-white/15 px-3 text-[13px] text-[#eae7da]"
            >
              取消（Esc）
            </button>
          </div>
        )}
        {/* Path-point editing banner （点线点）: drag points, insert via
            segment midpoints, delete the selected point; 完成 commits
            as one undoable edit. */}
        {pathEdit && !drawPath && (
          <div className="absolute left-1/2 top-2 z-30 flex w-[min(560px,calc(100%-16px))] -translate-x-1/2 flex-wrap items-center gap-2 rounded-lg border border-[var(--accent-2)]/60 bg-[#131a26]/94 px-3 py-2 shadow-xl backdrop-blur-sm">
            <span className="min-w-0 flex-1 text-[12.5px] leading-snug text-[#eae7da]">
              正在编辑路径点（共 {pathEdit.points.length} 点）：拖动白点改位置，点线段中点的小点加点
              {pathEditSel != null ? `，已选中第 ${pathEditSel + 1} 点` : ""}
              {(pathEdit.clipId === CAM_PATH_EDIT_ID || pathEdit.clipId === CAM_TARGET_PATH_EDIT_ID)
                ? "。这是机位的轨迹：改的只是轨迹，机位本身和它的起止位置不动；选中点后，Shift+按住点上下拖（或用下面的高度滑杆）调这个点的高度"
                : ""}
            </span>
            {(pathEdit.clipId === CAM_PATH_EDIT_ID || pathEdit.clipId === CAM_TARGET_PATH_EDIT_ID) &&
              pathEditSel != null && (
                <label className="flex items-center gap-1.5 text-[12.5px] text-[#eae7da]">
                  高度 {(pathEdit.points[pathEditSel]?.y ?? 0) >= 0 ? "+" : ""}
                  {(pathEdit.points[pathEditSel]?.y ?? 0).toFixed(1)}m
                  <input
                    type="range"
                    min={-6}
                    max={12}
                    step={0.1}
                    aria-label="选中轨迹点的高度偏移"
                    value={pathEdit.points[pathEditSel]?.y ?? 0}
                    onChange={(e) => {
                      const y = Number(e.target.value);
                      setPathEdit((cur) =>
                        cur
                          ? {
                              ...cur,
                              points: cur.points.map((pt, i) =>
                                i === pathEditSel ? { ...pt, y } : pt,
                              ),
                            }
                          : cur,
                      );
                    }}
                    className="w-24 accent-[#5ea9b8]"
                  />
                </label>
              )}
            <button
              type="button"
              onClick={deletePathEditPoint}
              data-tip="删除选中点：删掉路径上选中的那个点"
              disabled={pathEditSel == null || pathEdit.points.length <= 2}
              className="min-h-[34px] rounded-md bg-[#3d2620] px-3 text-[13px] font-medium text-[#dfa08c] disabled:opacity-40"
            >
              删除选中点
            </button>
            <button
              type="button"
              onClick={() => {
                if (pathEdit.clipId === CAM_PATH_EDIT_ID) deleteCamPath(pathEdit.shotId, "position");
                else if (pathEdit.clipId === CAM_TARGET_PATH_EDIT_ID) deleteCamPath(pathEdit.shotId, "target");
                else deleteClipPath(pathEdit.shotId, pathEdit.clipId);
              }}
              data-tip={
                pathEdit.clipId === CAM_PATH_EDIT_ID || pathEdit.clipId === CAM_TARGET_PATH_EDIT_ID
                  ? "删除整条轨迹：把这条机位轨迹整个删掉，机位和它的起止位置都保留"
                  : "删除整条轨迹：把这条轨迹整个删掉，动作片段保留、在原地表演"
              }
              className="min-h-[34px] rounded-md bg-[#3d2620] px-3 text-[13px] font-semibold text-[#dfa08c] ring-1 ring-[#dfa08c]/60"
            >
              删除整条轨迹
            </button>
            <button
              type="button"
              onClick={finishPathEdit}
              data-tip="完成编辑：保存这次对路径点的修改"
              className="min-h-[34px] rounded-md bg-[var(--accent)] px-3.5 text-[13px] font-semibold text-[#10222a]"
            >
              完成（Enter）
            </button>
            <button
              type="button"
              onClick={cancelPathEdit}
              data-tip="取消编辑：不保存，路径恢复成原来的样子"
              className="min-h-[34px] rounded-md border border-white/15 px-3 text-[13px] text-[#eae7da]"
            >
              取消（Esc）
            </button>
          </div>
        )}
        {/* No frame-aspect overlay in the director view: the main stage
            always fills the whole viewport whatever the 画幅 is. The
            aspect only shapes the camera itself — its frustum, the PiP
            window, the camera view (letterboxed render), and the
            screenshot / video export sizes. */}
        {/* top-left stack: current shot chip + focus / quad / display */}
        <div className="absolute left-[calc(var(--dock-l,0px)+8px)] top-2 z-10 flex max-w-[calc(100%-var(--dock-l,0px)-var(--dock-r,0px)-16px)] flex-col items-start gap-1.5">
          <div className="pointer-events-none w-[min(300px,60vw)] rounded-md bg-[#131a26]/88 px-2.5 py-1.5 text-[12.5px] leading-snug text-[#eae7da] backdrop-blur-sm">
            {previewMode === "static" && (
              <span className="mr-1.5 rounded bg-[var(--accent)]/25 px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--accent)]">静态</span>
            )}
            {currentShotInfo.shot ? (
              <>
                <span className="truncate font-medium">{currentShotInfo.shot.name}</span>
                <span className="ml-1.5 font-mono text-[11px] text-[var(--accent)]">
                  {CAMERA_MOVES.find((m) => m.id === currentShotInfo.shot!.cameraMove)?.label ?? currentShotInfo.shot.cameraMove}
                </span>
              </>
            ) : (
              "自由场景"
            )}
            {recording && <span className="ml-2 font-semibold text-[#e06c4f]">● REC</span>}
          </div>
          <div className="flex flex-wrap gap-1">
            <button
              type="button"
              onClick={focusSelected}
              data-tip="聚焦（F）：把导演视角对准选中的元素"
              className="min-h-[30px] rounded-md border border-white/10 bg-[#131a26]/88 px-2.5 text-[12px] text-[#eae7da] backdrop-blur-sm"
            >
              聚焦 <span className="ml-0.5 rounded-[3px] border border-white/20 border-b-2 bg-white/10 px-1 font-mono text-[9.5px]">F</span>
            </button>
            <button
              type="button"
              aria-pressed={quadView}
              onClick={() => setQuadView((q) => !q)}
              data-tip="四视图：透视 / 顶 / 前 / 右 四个视角同屏（只看不编辑）"
              className={`min-h-[30px] rounded-md border px-2.5 text-[12px] backdrop-blur-sm ${
                quadView
                  ? "border-[var(--accent)] bg-[var(--accent)] font-semibold text-[#10222a]"
                  : "border-white/10 bg-[#131a26]/88 text-[#eae7da]"
              }`}
            >
              四视图
            </button>
            <div className="flex overflow-hidden rounded-md border border-white/10 bg-[#131a26]/88 backdrop-blur-sm" role="group" aria-label="显示模式">
              {(
                [
                  ["solid", "实体"],
                  ["translucent", "半透"],
                  ["gray", "全灰"],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={displayMode === mode}
                  data-tip={
                    mode === "solid"
                      ? "显示模式 · 实体：按真实材质和颜色显示"
                      : mode === "translucent"
                        ? "显示模式 · 半透：半透明显示，方便看清遮挡关系"
                        : "显示模式 · 全灰：全部显示成灰色，只看形体和站位"
                  }
                  onClick={() => setDisplayMode(mode)}
                  className={`min-h-[30px] px-2.5 text-[12px] ${displayMode === mode ? "bg-[var(--accent)] font-semibold text-[#10222a]" : "text-[#eae7da]"}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
        {/* left tool rail （即梦式）: transform tools 0-3 + snap + labels eye + drop-to-ground */}
        <div
          className="desk-touch absolute bottom-[calc(var(--dock,0px)+10px)] left-[calc(var(--dock-l,0px)+8px)] top-auto z-20 flex max-h-[calc(100%-16px)] flex-col gap-1 overflow-y-auto rounded-lg border border-white/10 bg-[#131a26]/88 p-1 backdrop-blur-sm min-[640px]:bottom-auto min-[640px]:top-[118px] min-[640px]:max-h-[calc(100%-126px)]"
          role="toolbar"
          aria-label="视口工具"
        >
          {(
            [
              ["select", "➤", "0", "选择工具"],
              ["move", "✥", "1", "移动工具（三轴手柄，快捷键 1）"],
              ["rotate", "↻", "2", "旋转工具（三轴手柄，快捷键 2）"],
              ["scale", "⤢", "3", "缩放工具（三轴手柄，快捷键 3）"],
            ] as const
          ).map(([mode, icon, badge, label]) => (
            <button
              key={mode}
              type="button"
              aria-pressed={toolMode === mode}
              aria-label={`${label}（${badge}）`}
              data-tip={
                mode === "select"
                  ? "选择工具（0）：点选元素，不出三轴手柄"
                  : mode === "move"
                    ? "移动工具（1）：拖三轴箭头移动选中的元素"
                    : mode === "rotate"
                      ? "旋转工具（2）：拖三色环旋转选中的元素"
                      : "缩放工具（3）：拖三色方块缩放选中的元素"
              }
              data-tip-pos="right"
              onClick={() => setToolMode(mode)}
              className={`relative flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-[16px] ${
                toolMode === mode ? "bg-[var(--accent)] text-[#10222a]" : "text-[#eae7da] hover:bg-white/10"
              }`}
            >
              {icon}
              <span
                className={`absolute right-0.5 top-0.5 rounded-[3px] border-b-2 px-[3px] font-mono text-[8.5px] leading-tight ${
                  toolMode === mode ? "border-black/30 bg-black/25 text-white" : "border-white/20 bg-white/10 text-[#eae7da]"
                }`}
              >
                {badge}
              </span>
            </button>
          ))}
          <div className="mx-1 border-t border-white/10" aria-hidden="true" />
          <button
            type="button"
            aria-pressed={gizmoSnap}
            aria-label="吸附开关"
            data-tip="吸附：打开后拖三轴手柄按 0.25 米 / 15° 步进，不会拖过头"
            data-tip-pos="right"
            onClick={() => setGizmoSnap((s) => !s)}
            className={`relative flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-[15px] ${
              gizmoSnap ? "bg-[var(--accent)] text-[#10222a]" : "text-[#eae7da] hover:bg-white/10"
            }`}
          >
            ⌖
          </button>
          <button
            type="button"
            aria-pressed={labelsOn}
            aria-label={labelsOn ? "隐藏角色名字标签" : "显示角色名字标签"}
            data-tip={labelsOn ? "名字标签：点一下隐藏角色头顶的名字标签" : "名字标签：点一下显示角色头顶的名字标签"}
            data-tip-pos="right"
            onClick={() => setLabelsOn((s) => !s)}
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-[15px] ${
              labelsOn ? "text-[#eae7da] hover:bg-white/10" : "text-[#7d8590] hover:bg-white/10"
            }`}
          >
            {labelsOn ? "👁" : "⊘"}
          </button>
          <div className="mx-1 border-t border-white/10" aria-hidden="true" />
          {/* 落至地面：常驻可见按钮（作者 2026-11-17 令）——把选中对象
              一键落回地面站好（脚底贴地 + 扶正），G 键同效。没选中
              对象时禁用并写明，避免点了没反应。 */}
          <button
            type="button"
            aria-label="落到地面（快捷键 G）"
            data-tip={selectedElementId && viewMode !== "camera" ? "落至地面（G）：把选中对象落回地面站好，脚底贴地、倾斜清零" : "落至地面（G）：先选中一个对象才能用"}
            data-tip-pos="right"
            disabled={!selectedElementId || viewMode === "camera"}
            onClick={dropSelectedToGround}
            className={`relative flex h-10 w-10 shrink-0 items-center justify-center rounded-md ${
              selectedElementId && viewMode !== "camera"
                ? "text-[#eae7da] hover:bg-white/10"
                : "cursor-not-allowed text-[#7d8590] opacity-50"
            }`}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 3v11" />
              <path d="M7.5 10.5L12 15l4.5-4.5" />
              <path d="M4.5 20.5h15" />
            </svg>
            <span className="absolute right-0.5 top-0.5 rounded-[3px] border-b-2 border-white/20 bg-white/10 px-[3px] font-mono text-[8.5px] leading-tight text-[#eae7da]">
              G
            </span>
          </button>
        </div>
        {/* create shortcuts rail (right-center). z-20, NOT z-10: the
            bottom-right axis / view-switch cluster is also z-10 and
            comes later in the DOM, so on shorter viewports (tall
            timeline + cluster reaching up the right edge) it painted
            over this rail's lower buttons and swallowed their clicks —
            the user found only the top-left corner of the 图片 button
            still clickable （作者 2026-11-17 报）. The rail must sit
            above every same-layer viewport chrome so each button's
            whole rectangle takes clicks; the side sheets (z-30) still
            cover it when open, as designed. */}
        <div
          className="desk-touch absolute right-[calc(var(--dock-r,0px)+8px)] top-1/2 z-20 flex -translate-y-1/2 flex-col gap-1 rounded-lg border border-white/10 bg-[#131a26]/88 p-1 backdrop-blur-sm"
          role="toolbar"
          aria-label="创建入口"
        >
          <button
            type="button"
            aria-label="打开模型库"
            data-tip="模型库：打开免费几何体模型库，挑一个放进舞台"
            data-tip-pos="left"
            onClick={() => setModelLibOpen(true)}
            className="flex h-11 w-10 shrink-0 flex-col items-center justify-center gap-0.5 rounded-md text-[#eae7da] hover:bg-white/10"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z" />
              <path d="M12 12l8-4.5M12 12L4 7.5M12 12v9" />
            </svg>
            <span className="text-[9px] leading-none opacity-80">模型</span>
          </button>
          <button
            type="button"
            aria-label="创建机位"
            data-tip="创建机位：从当前导演视角创建一个新机位"
            data-tip-pos="left"
            onClick={openCamCreate}
            className="flex h-11 w-10 shrink-0 flex-col items-center justify-center gap-0.5 rounded-md text-[#eae7da] hover:bg-white/10"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="7" width="12" height="10" rx="1.5" />
              <path d="M15 10.5l6-3v9l-6-3" />
            </svg>
            <span className="text-[9px] leading-none opacity-80">机位</span>
          </button>
          <button
            type="button"
            aria-label="创建人物"
            data-tip="创建人物：在场景中央创建一个人物"
            data-tip-pos="left"
            onClick={addPerson}
            className="flex h-11 w-10 shrink-0 flex-col items-center justify-center gap-0.5 rounded-md text-[#eae7da] hover:bg-white/10"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
              <circle cx="12" cy="5.6" r="2.5" />
              <path d="M12 9v5M12 10.8L9.2 12.8M12 10.8l2.8 2M12 14l-2.5 5.2M12 14l2.5 5.2" />
            </svg>
            <span className="text-[9px] leading-none opacity-80">人物</span>
          </button>
          <button
            type="button"
            aria-label="根据图片创建空间"
            data-tip="图片创建空间：上传一张图片，按图里的布局、人物、场景搭出舞台（可选覆盖或插入当前舞台）"
            data-tip-pos="left"
            onClick={() => setImgDlgOpen(true)}
            className="flex h-11 w-10 shrink-0 flex-col items-center justify-center gap-0.5 rounded-md text-[#eae7da] hover:bg-white/10"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="5" width="18" height="14" rx="2" />
              <circle cx="9" cy="10" r="1.6" />
              <path d="M4 18l5.5-5 3.5 3.5L17 12l3 3.5" />
            </svg>
            <span className="text-[9px] leading-none opacity-80">图片</span>
          </button>
        </div>
        {/* camera PiP window （机位小窗）: the WebGL PiP renders into
            exactly this rect; the DOM frame carries its controls */}
        {pipOpen && !splitView && viewMode === "director" && (
          <div
            className="pointer-events-none absolute right-[calc(var(--dock-r,0px)+10px)] top-[10px] z-10 rounded-lg border border-white/15 shadow-xl"
            style={{
              aspectRatio: doc.aspect === "9:16" ? "9 / 16" : "16 / 9",
              width: doc.aspect === "9:16" ? "min(20%,190px,18cqh)" : "min(25%,300px,52cqh)",
            }}
          >
            <div className="absolute left-1.5 top-1.5 flex items-center gap-1">
              <span className="px-0.5 text-[11px] tracking-widest text-white/50" aria-hidden="true">⠿</span>
              <div className="relative">
                <button
                  type="button"
                  aria-haspopup="listbox"
                  aria-expanded={pipMenuOpen}
                  data-tip="小窗画面来源：切换小窗里显示机位画面，还是分镜编排"
                  data-tip-pos="below"
                  onClick={() => setPipMenuOpen((o) => !o)}
                  className="pointer-events-auto flex min-h-[28px] items-center gap-1 rounded-md bg-[#131a26]/88 px-2.5 text-[12.5px] text-[#eae7da] backdrop-blur-sm"
                >
                  {pipSource === "shot" ? "机位" : "分镜编排"}
                  <span className="text-[9px] opacity-70">▾</span>
                </button>
                {pipMenuOpen && (
                  <div className="pointer-events-auto absolute left-0 top-[32px] w-32 overflow-hidden rounded-md border border-white/10 bg-[#1b2331] shadow-xl" role="listbox" aria-label="小窗画面来源">
                    {(
                      [
                        ["timeline", "分镜编排"],
                        ["shot", "机位"],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        role="option"
                        aria-selected={pipSource === id}
                        data-tip={id === "timeline" ? "分镜编排：小窗按时间轴的分镜顺序显示画面" : "机位：小窗显示当前机位拍到的画面"}
                        data-tip-pos="below"
                        onClick={() => {
                          setPipSource(id);
                          setPipMenuOpen(false);
                        }}
                        className={`flex min-h-[34px] w-full items-center justify-between px-3 text-[13px] ${
                          pipSource === id ? "bg-[var(--surface-alt)] font-medium text-[var(--text)]" : "text-[var(--dim)] hover:text-[var(--text)]"
                        }`}
                      >
                        {label}
                        {pipSource === id && <span aria-hidden="true">✓</span>}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <button
              type="button"
              aria-label="收起机位小窗"
              data-tip="收起机位小窗：把右上角的小窗关掉"
              onClick={() => setPipOpen(false)}
              className="pointer-events-auto absolute right-1.5 top-1.5 flex h-7 w-7 items-center justify-center rounded-md bg-[#131a26]/88 text-[13px] text-[#eae7da] backdrop-blur-sm"
            >
              ^
            </button>
            <button
              type="button"
              onClick={() => setSplitView(true)}
              data-tip="分屏预览：导演视角和机位视角左右同屏对照"
              className="pointer-events-auto absolute bottom-1.5 right-1.5 min-h-[28px] rounded-md bg-[#131a26]/88 px-2.5 text-[12px] text-[#eae7da] backdrop-blur-sm"
            >
              分屏预览 ⤢
            </button>
          </div>
        )}
        {splitView && (
          <>
            <div className="pointer-events-none absolute inset-y-0 left-1/2 z-[5] w-px bg-white/25" aria-hidden="true" />
            <span className="absolute left-[calc(var(--dock-l,0px)+8px)] top-[52px] z-10 rounded bg-[#131a26]/88 px-1.5 py-0.5 text-[11px] text-[#eae7da]">导演视角</span>
            <span className="absolute right-[calc(var(--dock-r,0px)+8px)] top-[52px] z-10 rounded bg-[#131a26]/88 px-1.5 py-0.5 text-[11px] text-[#eae7da]">机位视角</span>
            <button
              type="button"
              onClick={() => setSplitView(false)}
              data-tip="退出分屏：回到单个导演视角"
              className="absolute right-[calc(var(--dock-r,0px)+8px)] top-2 z-10 min-h-[30px] rounded-md border border-white/10 bg-[#131a26]/88 px-2.5 text-[12px] text-[#eae7da] backdrop-blur-sm"
            >
              退出分屏
            </button>
          </>
        )}
        {!pipOpen && !splitView && viewMode === "director" && (
          <button
            type="button"
            onClick={() => setPipOpen(true)}
            data-tip="机位小窗：打开右上角的机位画面小窗，边摆边看成片视角"
            className="absolute right-[calc(var(--dock-r,0px)+8px)] top-2 z-10 min-h-[30px] rounded-md border border-white/10 bg-[#131a26]/88 px-2.5 text-[12px] text-[#eae7da] backdrop-blur-sm"
          >
            机位小窗
          </button>
        )}
        {/* quad view labels */}
        {quadView && viewMode === "director" && (
          <div className="pointer-events-none absolute inset-0 z-[5] grid grid-cols-2 grid-rows-2" aria-hidden="true">
            {["透视", "顶视图", "前视图", "右视图"].map((l) => (
              <span key={l} className="m-1.5 self-start justify-self-start rounded bg-[#131a26]/88 px-1.5 py-0.5 text-[11px] text-[#eae7da]">
                {l}
              </span>
            ))}
          </div>
        )}
        {/* Viewfinder （取景框）: thirds grid + safe frame + live focal
            readout over the camera view. The frame rect is the largest
            centered rect of the doc's aspect inside the stage container
            (container-type: size, so cqw/cqh track it exactly) — the
            same rect renderCameraFramed letterboxes the shot into.
            Readout reads the evaluated shot camera, so dragging FOV /
            angle sliders moves the numbers as the preview moves. */}
        {viewMode === "camera" && viewfinderOn && !splitView && currentShotInfo.shot && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
            <div
              className="relative"
              style={{
                aspectRatio: doc.aspect === "9:16" ? "9 / 16" : "16 / 9",
                width: doc.aspect === "9:16" ? "min(100cqw, 56.25cqh)" : "min(100cqw, 177.78cqh)",
              }}
            >
              {/* rule-of-thirds */}
              <div className="absolute inset-y-0 w-px bg-white/25" style={{ left: "33.333%" }} />
              <div className="absolute inset-y-0 w-px bg-white/25" style={{ left: "66.666%" }} />
              <div className="absolute inset-x-0 h-px bg-white/25" style={{ top: "33.333%" }} />
              <div className="absolute inset-x-0 h-px bg-white/25" style={{ top: "66.666%" }} />
              {/* center cross */}
              <div className="absolute left-1/2 top-1/2 h-4 w-px -translate-x-1/2 -translate-y-1/2 bg-white/50" />
              <div className="absolute left-1/2 top-1/2 h-px w-4 -translate-x-1/2 -translate-y-1/2 bg-white/50" />
              {/* safe frame (90%) */}
              <div className="absolute border border-dashed border-white/30" style={{ inset: "5%" }} />
              {/* corner brackets */}
              <div className="absolute left-0 top-0 h-5 w-5 border-l-2 border-t-2 border-white/70" />
              <div className="absolute right-0 top-0 h-5 w-5 border-r-2 border-t-2 border-white/70" />
              <div className="absolute bottom-0 left-0 h-5 w-5 border-b-2 border-l-2 border-white/70" />
              <div className="absolute bottom-0 right-0 h-5 w-5 border-b-2 border-r-2 border-white/70" />
              {/* live readout */}
              <div className="absolute left-2 top-2 flex items-center gap-2 rounded-md bg-black/45 px-2 py-1 font-mono text-[11px] text-[#eae7da]">
                <span className="h-1.5 w-1.5 rounded-full bg-[#e5484d]" aria-hidden="true" />
                <span className="max-w-[180px] truncate">{currentShotInfo.shot.name}</span>
                <span>FOV {Math.round(currentShotInfo.camFov)}°</span>
                <span>≈{Math.max(10, Math.round(12 / Math.tan((currentShotInfo.camFov * Math.PI) / 360)))}mm</span>
              </div>
              <div className="absolute bottom-2 right-2 rounded-md bg-black/45 px-2 py-1 font-mono text-[11px] text-[#eae7da]">
                {doc.aspect}
              </div>
            </div>
          </div>
        )}
        {/* Roam HUD: status chip + exit, plus touch drive buttons on
            small screens (no WASD keys on a phone). */}
        {roam && (
          <>
            <div className="absolute left-1/2 top-2 z-20 flex max-w-[calc(100%-16px)] -translate-x-1/2 items-center gap-2 rounded-full border border-white/10 bg-[#131a26]/92 py-1.5 pl-3.5 pr-1.5 text-[12.5px] text-[#eae7da] shadow-xl backdrop-blur">
              <span aria-hidden="true">🚶</span>
              <span className="font-medium">{roamPerson === "first" ? "第一人称漫游" : "第三人称漫游"}</span>
              <span className="hidden text-[#9fb6bd] min-[900px]:inline">
                移动鼠标转视角（鼠标已隐藏） · W 走路 · W+Shift 跑步 · A/D 侧移 · 空格 跳跃 · C 蹲下 · Z 趴下 · V 切换第一/第三人称 · Alt 显示/隐藏鼠标 · 台阶和屋顶能站上去
              </span>
              {!roamLocked && !roamCursorShown && (
                <span className="hidden shrink-0 text-[#e8c87a] min-[900px]:inline">
                  浏览器没锁住鼠标：把鼠标推到画面边缘可继续转视角
                </span>
              )}
              {roamHint && (
                <span className="shrink-0 rounded-full bg-[var(--accent)] px-2.5 py-0.5 font-medium text-[#10222a]">
                  {roamHint}
                </span>
              )}
              <button
                type="button"
                onClick={() => setRoamPerson((p) => (p === "first" ? "third" : "first"))}
                data-tip="切换视角（V）：第一人称走进场景里看 / 第三人称镜头跟在身后看"
                className="min-h-[30px] shrink-0 rounded-full border border-white/15 px-3 text-[12.5px] text-[#eae7da]"
              >
                {roamPerson === "first" ? "第三人称（V）" : "第一人称（V）"}
              </button>
              <button
                type="button"
                onClick={() => setRoam(false)}
                data-tip="退出漫游（Esc）：离开第一人称漫游，回到导演视角"
                className="min-h-[30px] shrink-0 rounded-full bg-[var(--accent)] px-3 text-[12.5px] font-semibold text-[#10222a]"
              >
                退出（Esc）
              </button>
            </div>
            <div className="absolute bottom-[calc(var(--dock,0px)+12px)] left-1/2 z-20 flex -translate-x-1/2 gap-2 min-[900px]:hidden">
              {(
                [
                  [1, "▲ 前进"],
                  [-1, "▼ 后退"],
                ] as const
              ).map(([dir, label]) => (
                <button
                  key={dir}
                  type="button"
                  aria-label={dir > 0 ? "漫游前进（按住）" : "漫游后退（按住）"}
                  data-tip={dir > 0 ? "漫游前进：按住不放往前走" : "漫游后退：按住不放往后退"}
                  className="min-h-[44px] touch-none select-none rounded-full border border-white/15 bg-[#131a26]/92 px-5 text-[13.5px] text-[#eae7da] shadow-xl backdrop-blur active:bg-[#5ea9b8] active:text-[#10222a]"
                  onPointerDown={(e) => {
                    e.preventDefault();
                    stageRef.current?.roamTouchMove(dir);
                  }}
                  onPointerUp={() => stageRef.current?.roamTouchMove(0)}
                  onPointerCancel={() => stageRef.current?.roamTouchMove(0)}
                  onPointerLeave={() => stageRef.current?.roamTouchMove(0)}
                  onContextMenu={(e) => e.preventDefault()}
                >
                  {label}
                </button>
              ))}
              {(
                [
                  ["crouch", "蹲下 C"],
                  ["prone", "趴下 Z"],
                ] as const
              ).map(([posture, label]) => (
                <button
                  key={posture}
                  type="button"
                  aria-label={posture === "crouch" ? "漫游蹲下（点一下蹲下，再点一下站起来）" : "漫游趴下（点一下趴下，再点一下站起来）"}
                  data-tip={posture === "crouch" ? "蹲下（C）：点一下蹲下，再点一下站起来" : "趴下（Z）：点一下趴下，再点一下站起来"}
                  className="min-h-[44px] touch-none select-none rounded-full border border-white/15 bg-[#131a26]/92 px-5 text-[13.5px] text-[#eae7da] shadow-xl backdrop-blur active:bg-[#5ea9b8] active:text-[#10222a]"
                  onClick={() => stageRef.current?.roamTouchPosture(posture)}
                >
                  {label}
                </button>
              ))}
              <button
                type="button"
                aria-label="漫游跳跃"
                data-tip="跳跃（空格）：点一下跳一下"
                className="min-h-[44px] touch-none select-none rounded-full border border-white/15 bg-[#131a26]/92 px-5 text-[13.5px] text-[#eae7da] shadow-xl backdrop-blur active:bg-[#5ea9b8] active:text-[#10222a]"
                onClick={() => stageRef.current?.roamTouchJump()}
              >
                跳跃 空格
              </button>
            </div>
          </>
        )}
        {/* Roam placement prompt: after picking a character, the
            next ground click in the scene is its start point. */}
        {roamPlacing && (
          <div className="absolute left-1/2 top-2 z-20 flex max-w-[calc(100%-16px)] -translate-x-1/2 items-center gap-2 rounded-full border border-[var(--accent)] bg-[#131a26]/94 px-4 py-2 text-[12.5px] text-[#eae7da] shadow-xl backdrop-blur">
            <span aria-hidden="true">📍</span>
            <span>
              把「{roamPlacing.name}」放在哪儿？在场景里点一下地面作为漫游起点
            </span>
            <button
              type="button"
              onClick={() => setRoamPlacing(null)}
              data-tip="取消漫游（Esc）：不放角色，回到导演视角"
              className="min-h-[30px] shrink-0 rounded-full border border-white/15 px-3 text-[12.5px] text-[#eae7da]"
            >
              取消（Esc）
            </button>
          </div>
        )}
        {/* bottom-right axis widget （即梦式）: XYZ triad + FOV + reset */}
        <div className={`absolute right-[calc(var(--dock-r,0px)+10px)] z-10 flex flex-col items-center gap-1.5 ${aiChatOpen ? "bottom-[calc(var(--dock,0px)+198px)] lg:bottom-[calc(var(--dock,0px)+10px)]" : "bottom-[calc(var(--dock,0px)+10px)]"}`}>
          <div className="flex flex-col items-center rounded-lg border border-white/10 bg-[#131a26]/88 px-2 pb-1.5 pt-1 backdrop-blur-sm">
            <svg width="52" height="46" viewBox="0 0 56 50" role="img" aria-label="坐标轴：X 红、Y 绿、Z 蓝" className="drop-shadow">
              <line x1="28" y1="26" x2="45" y2="33" stroke="#e5484d" strokeWidth="2" />
              <line x1="28" y1="26" x2="28" y2="7" stroke="#46a758" strokeWidth="2" />
              <line x1="28" y1="26" x2="12" y2="35" stroke="#3e8ef7" strokeWidth="2" />
              <circle cx="28" cy="26" r="3" fill="#2a2c33" stroke="#ece7db" strokeWidth="1" />
              <circle cx="47" cy="34" r="8" fill="#e5484d" />
              <text x="47" y="37.5" textAnchor="middle" fontSize="9" fontWeight="700" fill="#fff">X</text>
              <circle cx="28" cy="5" r="8" fill="#46a758" />
              <text x="28" y="8.5" textAnchor="middle" fontSize="9" fontWeight="700" fill="#fff">Y</text>
              <circle cx="10" cy="37" r="8" fill="#3e8ef7" />
              <text x="10" y="40.5" textAnchor="middle" fontSize="9" fontWeight="700" fill="#fff">Z</text>
            </svg>
            <span className="rounded-full bg-black/35 px-2 py-0.5 font-mono text-[10.5px] text-[#eae7da]">
              FOV {fovShown}°
            </span>
          </div>
          {/* 导演视角下拉在左 + 重置视角按钮在右，并排一行 */}
          <div className="flex items-center gap-1.5">
          {/* view switch （即梦式下拉）: 导演视角 / 机位 — lives in this
              bottom-right cluster with the axis widget / FOV / reset, flush
              to the viewport edge instead of floating over the scene
              center. The menu opens upward from the button. */}
          <div className="relative">
            <button
              type="button"
              aria-haspopup="listbox"
              aria-expanded={viewMenuOpen}
              data-tip={roamEnabled ? "切换视角：导演视角 / 机位视角 / 漫游" : "切换视角：导演视角 / 机位视角"}
              onClick={() => setViewMenuOpen((o) => !o)}
              className="flex min-h-[38px] items-center gap-2 rounded-lg border border-white/10 bg-[#131a26]/92 px-4 text-[13.5px] text-[#eae7da] shadow-xl backdrop-blur"
            >
              <span aria-hidden="true">{roam ? "🚶" : viewMode === "director" ? "◎" : "📷"}</span>
              {roam ? "漫游" : viewMode === "director" ? "导演视角" : "机位"}
              <span className="text-[10px] opacity-70">▾</span>
            </button>
            {viewMenuOpen && (
              <div className="absolute bottom-[44px] right-0 w-40 overflow-hidden rounded-lg border border-white/10 bg-[#1b2331] shadow-2xl" role="listbox" aria-label="视角切换">
                {(
                  [
                    ["director", "◎", "导演视角"],
                    ["camera", "📷", "机位"],
                  ] as const
                ).map(([id, icon, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="option"
                    aria-selected={!roam && viewMode === id}
                    data-tip={id === "director" ? "导演视角：自由看整个舞台，摆站位、调机位都用这个视角" : "机位视角：从当前机位看出去，就是成片的画面"}
                    onClick={() => {
                      setRoam(false);
                      setViewMode(id);
                      setViewMenuOpen(false);
                    }}
                    className={`flex min-h-[40px] w-full items-center gap-2 px-3.5 text-[13.5px] ${
                      !roam && viewMode === id ? "bg-[var(--surface-alt)] font-medium text-[var(--text)]" : "text-[var(--dim)] hover:text-[var(--text)]"
                    }`}
                  >
                    <span aria-hidden="true">{icon}</span>
                    {label}
                    {!roam && viewMode === id && <span className="ml-auto" aria-hidden="true">✓</span>}
                  </button>
                ))}
                {roamEnabled && (
                <button
                  type="button"
                  role="option"
                  aria-selected={roam}
                  data-tip="漫游：先选人物，再在场景里点一下地面选起点，控制这个角色逛（第一人称 / 第三人称按 V 切换）"
                  onClick={enterRoam}
                  className={`flex min-h-[40px] w-full items-center gap-2 border-t border-white/10 px-3.5 text-[13.5px] ${
                    roam ? "bg-[var(--surface-alt)] font-medium text-[var(--text)]" : "text-[var(--dim)] hover:text-[var(--text)]"
                  }`}
                >
                  <span aria-hidden="true">🚶</span>
                  漫游（第一 / 第三人称）
                  <span className="ml-auto flex items-center gap-1">
                    {roam && <span aria-hidden="true">✓</span>}
                    <kbd>WASD</kbd>
                  </span>
                </button>
                )}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => stageRef.current?.resetDirectorView()}
            data-tip="重置视角：把导演视角恢复到默认机位"
            className="min-h-[38px] whitespace-nowrap rounded-md border border-white/10 bg-[#131a26]/88 px-3 text-[12.5px] text-[#eae7da] backdrop-blur-sm"
          >
            ⟲ 重置视角
          </button>
          {/* 漫游常驻键 (owner): always here, in every state — camera
              view, dialogs just closed, an empty stage — one click
              walks in; while roaming it is the way out. Hidden where
              the desk runs with roamEnabled=false （九尾）. */}
          {roamEnabled && (
          <button
            type="button"
            aria-pressed={roam}
            onClick={() => (roam ? setRoam(false) : enterRoam())}
            data-tip="漫游：点一下先选人物，再在场景里点一下地面选起点开始漫游（控制这个角色走/跑，F 开窗，Esc 退出且角色消失）"
            className={`min-h-[38px] whitespace-nowrap rounded-md border px-3 text-[12.5px] backdrop-blur-sm ${
              roam
                ? "border-[var(--accent)] bg-[var(--accent)]/25 text-[#eae7da]"
                : "border-white/10 bg-[#131a26]/88 text-[#eae7da]"
            }`}
          >
            🚶 {roam ? "退出漫游" : "漫游"}
          </button>
          )}
          {viewMode === "camera" && (
            <button
              type="button"
              aria-pressed={viewfinderOn}
              onClick={() => setViewfinderOn((v) => !v)}
              data-tip="取景框：三分线 / 安全框叠加在机位画面上，焦距读数实时跟随"
              className={`min-h-[38px] whitespace-nowrap rounded-md border px-3 text-[12.5px] backdrop-blur-sm ${
                viewfinderOn
                  ? "border-[var(--accent)] bg-[var(--accent)]/25 text-[#eae7da]"
                  : "border-white/10 bg-[#131a26]/88 text-[#eae7da]"
              }`}
            >
              ▦ 取景框
            </button>
          )}
          </div>
        </div>
        {/* bottom-left AI chat toggle: the prompt box stays collapsed by
            default so it never blocks the view; only this button floats
            over the viewport. Clicking opens the prompt box as an overlay
            above the viewport (it never resizes the viewport). */}
        {!aiChatOpen && (
          <button
            type="button"
            aria-label="打开 AI 对话"
            aria-expanded={false}
            data-tip="AI 对话：打开对话框，用一句话建场景 / 改场景"
            onClick={() => setAiChatOpen(true)}
            className="absolute bottom-[calc(var(--dock,0px)+10px)] left-[calc(var(--dock-l,0px)+8px)] z-10 flex min-h-[40px] items-center gap-2 rounded-full border border-white/10 bg-[#131a26]/92 py-2 pl-3.5 pr-4 text-[13.5px] font-medium text-[#eae7da] shadow-xl backdrop-blur hover:bg-[#1b2637]/95 max-[639px]:left-[calc(var(--dock-l,0px)+64px)] lg:left-[calc(var(--dock-l,0px)+54px)]"
          >
            <span aria-hidden="true">💬</span>
            AI 对话
            {aiBusy ? (
              <span className="text-[11.5px] font-normal text-[#9fb6bd]">{aiStatus ?? "AI 正在生成场景…"}</span>
            ) : aiReply ? (
              <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[var(--accent)]" />
            ) : null}
          </button>
        )}
        {/* bottom-left prompt box (prompt-driven scene builder), opened by
            the AI 对话 toggle above */}
        {aiChatOpen && (
        <div className="absolute bottom-[calc(var(--dock,0px)+10px)] left-[calc(var(--dock-l,0px)+8px)] right-[calc(var(--dock-r,0px)+8px)] z-10 rounded-xl border border-white/10 bg-[#131a26]/94 p-2 shadow-xl backdrop-blur max-[639px]:left-[calc(var(--dock-l,0px)+64px)] lg:left-[calc(var(--dock-l,0px)+54px)] lg:right-auto lg:w-[min(500px,52%)]">
          {aiReply && (
            <div className="mb-1 flex items-start gap-2 rounded-lg bg-white/5 px-2.5 py-2">
              <p className="max-h-[84px] min-w-0 flex-1 overflow-y-auto text-[12.5px] leading-relaxed text-[#cfd6de]">{aiReply}</p>
              <button
                type="button"
                aria-label="关闭这条回复"
                data-tip="关闭这条回复：把这条 AI 回复收起来"
                onClick={() => setAiReply(null)}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[13px] text-[#9aa1ab] hover:bg-white/10 hover:text-white"
              >
                ✕
              </button>
            </div>
          )}
          <label className="sr-only" htmlFor="ai-describe">
            描述场景效果
          </label>
          <textarea
            {...FIELDS.ddInterpretPrompt.prompt}
            id="ai-describe"
            autoFocus
            rows={2}
            value={aiText}
            onChange={(e) => setAiText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void runDescribe();
              }
            }}
            placeholder="描述你想要的场景"
            className="w-full resize-none bg-transparent px-1.5 pt-0.5 text-[13.5px] leading-snug text-[#eae7da] placeholder:text-[#848b96] focus:outline-none"
          />
          <div className="mt-0.5 flex items-center gap-1.5">
            <button
              type="button"
              aria-label="添加模型"
              data-tip="添加模型：打开模型库，挑一个模型放进舞台"
              onClick={() => setModelLibOpen(true)}
              className="flex h-8 w-8 items-center justify-center rounded-full text-[16px] text-[#eae7da] hover:bg-white/10"
            >
              ＋
            </button>
            <button
              type="button"
              aria-label="根据图片创建空间"
              data-tip="图片创建空间：上传图片，按图里的场景搭舞台（可选覆盖或插入当前舞台）"
              onClick={() => setImgDlgOpen(true)}
              className="flex h-8 w-8 items-center justify-center rounded-full text-[15px] text-[#eae7da] hover:bg-white/10"
            >
              <span aria-hidden="true">🖼</span>
            </button>
            <button
              type="button"
              aria-label={aiMode === "ask" ? "当前为询问模式，点击切换为执行" : "当前为执行模式，点击切换为询问"}
              data-tip={aiMode === "ask" ? "询问模式：只说理解、不改场景；点一下切换成执行模式" : "执行模式：按提示词真的搭场景 / 改场景；点一下切换成询问模式"}
              onClick={() => setAiMode((m) => (m === "ask" ? "do" : "ask"))}
              className="min-h-[32px] rounded-full px-2.5 text-[13px] text-[#eae7da] hover:bg-white/10"
            >
              {aiMode === "ask" ? "询问" : "执行"} <span className="text-[10px] opacity-70">▾</span>
            </button>
            <span className="ml-auto text-[11px] text-[#848b96]">
              {aiBusy ? (aiStatus ?? "AI 正在生成场景…") : "AI 按提示词 / 图片建场景"}
            </span>
            <button
              type="button"
              aria-label="发送描述"
              data-tip="发送：把这段描述发出去，按它建场景 / 改场景"
              onClick={() => void runDescribe()}
              disabled={!aiText.trim() || aiBusy}
              className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--accent)] text-[16px] font-bold text-[#10222a] disabled:opacity-40"
            >
              {aiBusy ? "…" : "↑"}
            </button>
            <button
              type="button"
              aria-label="收起 AI 对话框"
              data-tip="收起对话框：关掉对话框，只留「AI 对话」按钮"
              onClick={() => setAiChatOpen(false)}
              className="flex h-8 w-8 items-center justify-center rounded-full text-[13px] text-[#9aa1ab] hover:bg-white/10 hover:text-white"
            >
              ✕
            </button>
          </div>
        </div>
        )}
      </div>

      {/* right column: object tree + properties — overlay sheet floating
          above the viewport, with its edge arrow tab on the seam */}
      <div ref={rightDockRef} className="desk-touch absolute inset-y-0 right-0 z-30 flex">
      <button
        type="button"
        aria-label={rightOpen ? "收起对象与属性栏" : "展开对象与属性栏"}
        aria-expanded={rightOpen}
        data-tip={rightOpen ? "对象与属性栏：点一下收起，只留一个箭头" : "对象与属性栏：点一下展开，对象树、属性、镜头、动作、环境都在这里"}
        data-tip-pos="left"
        onClick={() => {
          const opening = !rightOpen;
          setRightOpen(opening);
          // Narrow screens: side sheets are mutually exclusive.
          if (opening && window.innerWidth < 1024) setLeftOpen(false);
        }}
        className="flex w-6 shrink-0 items-center justify-center border-l border-[var(--border)] bg-[var(--surface)] text-[15px] text-[var(--dim)] transition-colors hover:text-[var(--text)]"
      >
        <span aria-hidden="true">{rightOpen ? "›" : "‹"}</span>
      </button>
      {rightOpen && (
      <aside className="flex h-full w-[min(288px,86vw)] flex-col overflow-y-auto overscroll-contain border-l border-[var(--border)] bg-[var(--surface)] px-3 pb-[calc(var(--dock,0px)+12px)] pt-3 shadow-[-12px_0_32px_rgba(0,0,0,0.35)] sm:px-4 lg:px-4 lg:pt-3.5">
      {/* utility row */}
      <div className="flex flex-wrap gap-1.5">
        <UtilBtn label="↩ 撤销" kbd="Ctrl+Z" tip="撤销（Ctrl+Z）：退回上一步操作" disabled={historyRef.current.length === 0} onClick={undo} />
        <UtilBtn label="↪ 重做" kbd="Ctrl+Shift+Z" tip="重做（Ctrl+Shift+Z）：把刚撤销的一步再做回来" disabled={futureRef.current.length === 0} onClick={redo} />
        <UtilBtn label="快捷键" kbd="?" tip="快捷键：打开全部快捷键和操作说明" onClick={() => setShortcutsOpen(true)} />
        <UtilBtn label="导演视角操作" tip="导演视角操作：看导演视角的鼠标和键盘操作说明" onClick={() => setViewHelpOpen(true)} />
        <UtilBtn label="导出场景 JSON" tip="导出场景 JSON：把当前场景存成一个 JSON 文件下载下来" onClick={exportJson} />
        <UtilBtn label="导入场景 JSON" tip="导入场景 JSON：选一个之前导出的 JSON 文件，把那个场景导进来" onClick={() => importFileRef.current?.click()} />
        <UtilBtn
          label={resetArm ? "⚠ 再点一次确认恢复" : "↺ 恢复演示场景"}
          tip="恢复演示场景：把舞台恢复成演示场景（点一次先确认，再点一次才真的恢复）"
          disabled={resetMut.isPending}
          onClick={() => {
            if (!resetArm) {
              setResetArm(true);
              window.setTimeout(() => setResetArm(false), 3500);
              return;
            }
            setResetArm(false);
            resetMut.mutate();
          }}
        />
        <input
          ref={importFileRef}
          type="file"
          accept="application/json,.json"
          aria-label="导入场景 JSON 文件"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) importJson(f);
            e.target.value = "";
          }}
        />
        {videoUrl && (
          <a
            href={videoUrl}
            download={`${doc.name}-预演.webm`}
            data-tip="下载预演视频：把刚录好的预演视频（WebM）下载到本地"
            className="flex min-h-[38px] items-center rounded-md border border-[var(--accent)] px-3 text-[13.5px] font-medium text-[var(--accent)]"
          >
            下载预演视频（WebM）
          </a>
        )}
      </div>

      <div className="mt-3.5 border-t border-[var(--border)] pt-3">
        <ObjectTree
          doc={doc}
          selectedElement={selectedElement}
          selectedShot={selectedShot}
          onSelect={setSelectedElementId}
          onSelectShot={(s) => {
            // Clicking a camera row selects that camera for gizmo
            // editing: playhead seeks to the shot start so the frustum
            // on stage IS this camera.
            setSelectedElementId(null);
            setCamSelected(true);
            selectShot(s);
          }}
          hiddenCams={hiddenCams}
          onToggleCam={(id) =>
            setHiddenCams((prev) => {
              const next = new Set(prev);
              if (next.has(id)) next.delete(id);
              else next.add(id);
              return next;
            })
          }
          updateDoc={updateDoc}
          showToast={showToast}
          onQuickAction={handleQuickAction}
        />
      </div>

      {/* panel tabs — editor-style underline tab bar */}
      <div className="mt-3.5 flex gap-0.5 overflow-x-auto border-b border-[var(--border)]" role="tablist" aria-label="编辑面板">
        {(
          [
            ["props", "属性"],
            ["shots", "镜头"],
            ["actions", "动作"],
            ["env", "环境"],
            ["ai", "快捷指令"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={panel === id}
            data-tip={
              id === "props"
                ? "属性：选中对象的属性；没选中对象时是场景环境与三灯"
                : id === "shots"
                  ? "镜头：每个镜头的机位、运镜和时长设置"
                  : id === "actions"
                    ? "动作：给人物安排动作和走位"
                    : id === "env"
                      ? "环境：环境预设、背景地面、曝光、网格和三灯"
                      : "快捷指令：一句话让场景增删改"
            }
            onClick={() => setPanel(id)}
            className={`relative min-h-[38px] shrink-0 px-3.5 text-[13.5px] transition-colors ${
              panel === id
                ? "font-medium text-[var(--text)] after:absolute after:inset-x-3 after:bottom-[-1px] after:h-[2px] after:rounded-full after:bg-[#5ea9b8]"
                : "text-[var(--dim)] hover:text-[var(--text)]"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <section className="pt-3.5">
        {panel === "props" &&
          (selectedElement ? (
            <ElementProps
              doc={doc}
              selectedElement={selectedElement}
              selectedShot={selectedShot}
              updateDoc={updateDoc}
              showToast={showToast}
              onOpenPoseLibrary={openPoseLibrary}
              onOpenPoseEditor={(id) => setPoseEditElId(id)}
              onGoEnv={() => setPanel("env")}
            />
          ) : (
            <div>
              {camSelected && selectedShot ? (
                /* 选中机位时的属性（owner 2026-11-18）：在对象树里
                   点了机位，下面直接给这个已有机位绘制轨迹的入口，
                   不用新建机位，也不用切到「镜头」页。 */
                <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-3">
                  <p className="text-[13.5px] font-medium">机位：{selectedShot.name}</p>
                  <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--dim)]">
                    播放头已跳到这个镜头开头。给这个机位加轨迹，点下面任意一个就在地面上逐个点击放点：
                  </p>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => startCamDraw(selectedShot, "position")}
                      data-tip={
                        selectedShot.cameraPath
                          ? "重绘摄像机路径：给这个机位重新画一条机位轨迹，完成会替换现在这条，不新建机位"
                          : "绘制摄像机路径：给这个机位画一条机位轨迹，在地面上逐个点击放点，不新建机位"
                      }
                      className="min-h-[38px] rounded-md bg-[var(--surface)] px-3 text-[13.5px]"
                    >
                      ⌖ {selectedShot.cameraPath ? "重绘摄像机路径" : "绘制摄像机路径"}
                    </button>
                    <button
                      type="button"
                      onClick={() => startCamDraw(selectedShot, "target")}
                      data-tip={
                        selectedShot.cameraTargetPath
                          ? "重绘注视点轨迹：给这个机位重新画一条注视点轨迹，完成会替换现在这条，不新建机位"
                          : "绘制注视点轨迹：给这个机位画一条注视点轨迹，沿人物要走的路线点，机位一路跟着看，不新建机位"
                      }
                      className="min-h-[38px] rounded-md bg-[var(--surface)] px-3 text-[13.5px]"
                    >
                      ◎ {selectedShot.cameraTargetPath ? "重绘注视点轨迹" : "绘制注视点轨迹"}
                    </button>
                  </div>
                  {(selectedShot.cameraPath || selectedShot.cameraTargetPath) && (
                    <p className="mt-2 text-[12.5px] text-[var(--dim)]">
                      已有轨迹：到「镜头」页的「机位轨迹」里可以编辑点或删除轨迹。
                    </p>
                  )}
                </div>
              ) : (
                <p className="text-[13px] leading-relaxed text-[var(--dim)]">
                  未选中对象：这里显示场景环境与三灯（主光 / 补光 / 轮廓光）。在对象树或视口里点选一个角色或物体，这里会换成它的对象 / 姿势属性。
                </p>
              )}
              <div className="mt-3">
                <EnvPanel doc={doc} updateDoc={updateDoc} />
              </div>
            </div>
          ))}
        {panel === "shots" && (
          <ShotsPanel
            doc={doc}
            selectedShot={selectedShot}
            shotLocal={shotLocal}
            totalShots={doc.shots.length}
            onSelectShot={(s) => selectShot(s, { seekTo: false })}
            updateDoc={updateDoc}
            seek={seek}
            showToast={showToast}
            onEditCamPath={enterCamPathEdit}
            onDeleteCamPath={deleteCamPath}
            onStartCamDraw={startCamDraw}
          />
        )}
        {panel === "actions" && (
          <ActionsPanel
            doc={doc}
            selectedShot={selectedShot}
            onSelectShot={(s) => selectShot(s, { seekTo: false })}
            updateDoc={updateDoc}
            time={time}
            showToast={showToast}
            onCreatePerson={addPerson}
            onCreateCamera={openCamCreate}
          />
        )}
        {panel === "env" && <EnvPanel doc={doc} updateDoc={updateDoc} />}
        {panel === "ai" && (
          <AiPanel doc={doc} selectedShot={selectedShot} applyAiCommand={applyAiCommand} />
        )}
      </section>

      <p className="mt-4 border-t border-[var(--border)] pt-3 text-[12px] leading-relaxed text-[var(--dim)]">
        操作提示：布局与流程按即梦导演台：导演台视口在最底层全屏铺满，左资产、右对象+属性、底部时间轴都是浮在视口上面的盖板，三栏默认收起、只剩箭头贴着边，点各栏边上的箭头按键展开 / 收起（左、右箭头在各栏接缝处，时间轴的箭头在它的上沿）；盖板开合不改变视口的大小和比例。静态预演编辑场景布置（基础站位与姿势），动态预演按时间轴演出（每镜头站位覆盖）；从静态切到动态会先问是否把静态布置覆盖过去。选中对象后切移动 / 旋转 / 缩放工具（工具条编号 1 / 2 / 3，按数字键 1 / 2 / 3 切换），对象身上出现三轴手柄：移动是红 X、绿 Y、蓝 Z 箭头，旋转是三色环，缩放是三色方块，拖哪根轴沿哪根轴改，松手写入（可撤销）；机位同样能这样调：在对象树点机位行、或在视口点摄影机本体选中机位（播放头会跳到该镜头开头），再切移动 / 旋转 / 缩放工具拖三轴手柄——移动改机位位置（目标点跟着平移）、旋转绕机位改朝向、缩放改视野（FOV），拖动时视锥实时跟随，松手按播放头时刻写入（镜头首尾写起止机位、中间存关键帧，可撤销）；选中任何角色 / 物体后手柄回到该对象身上。舞台是即梦式纯黑无限网格舞台：打开默认就是空白舞台，不预置任何场景和元素；纯黑背景 + 纯黑地面上，白网格一直铺到天边，线条分三档——穿过原点的十字主轴线最粗最亮、2 米一档的中线次之、0.5 米的细线最淡（环境页「显示网格」可关）；雨和窗外街面不是场景元素、删不掉，只在环境页「下雨」打开时出现（「雨夜咖啡馆」预设自带下雨，其余预设默认不下），氛围只决定灯光、不改黑底；想要浅色天空底，选环境预设「白天外景」。工具条「吸附」按钮开后按步进拖。属性页可填位置 / 旋转 / 缩放 XYZ、颜色、不透明度；姿势页从动作素材库选一帧作静态姿势，或进编辑姿势逐关节调。环境页含环境预设、背景 / 地面、曝光、网格与三灯（主光带水平角度 / 仰角 / 阴影）。键盘：1 / 2 / 3 切移动 / 旋转 / 缩放工具，方向键移动选中对象，G 落到地面站好（左工具条「落至地面」按钮、选中人物头顶的浮动按钮同效：脚底贴地并扶正，拖多高多歪都行）；导演视角：左键拖画面空白处转视角（上下左右都转），W 前 / S 后 / A 左 / D 右移动、X 上升 / C 下降，滚轮拉近拉远，J/K/L 也能转视角，Shift 加速；机位视角：右键拖动转视角（上下俯仰、左右转向），W / S / A / D / X / C 六个方向直接移动机位本体（松手后写入当前时刻的机位）；Ctrl+滚轮 / 双指捏合 / - / = 调整视野；, / . 切分镜，Ctrl+Z 撤销，Delete / Backspace 删除，? 全部快捷键。视口左下角的「AI 对话」按钮打开提示词对话框（默认收起，只留按钮不挡视野，点开后浮在视口上面）：写场景名整场搭出来，写增删改真的执行；加人、加道具、让某人走到某处、摆姿势、删元素、新建机位、换氛围这类简单指令本地直接执行、立刻生效，整场新场景和复杂要求才走 AI 生成。
      </p>
      </aside>
      )}
      </div>

      {/* bottom timeline （即梦式）: an overlay sheet floating above the
          viewport's bottom edge — it never resizes the viewport. Its
          arrow tab rides the sheet's top seam, the same switch pattern
          as the two side panels; collapsed, only the tab strip remains,
          flush with the bottom edge. */}
      <div ref={bottomDockRef} className="desk-touch absolute inset-x-0 bottom-0 z-30 flex flex-col">
      <button
        type="button"
        aria-label={bottomOpen ? "收起时间轴" : "展开时间轴"}
        aria-expanded={bottomOpen}
        data-tip={bottomOpen ? "时间轴：点一下收起，只留一条" : "时间轴：点一下展开，镜头、动作轨道和播放控制都在这里"}
        onClick={() => setBottomOpen((v) => !v)}
        className="flex h-8 shrink-0 items-center justify-center gap-1.5 border-t border-[var(--border)] bg-[var(--surface)] text-[12px] text-[var(--dim)] shadow-[0_-8px_24px_rgba(0,0,0,0.3)] transition-colors hover:text-[var(--text)]"
      >
        <span aria-hidden="true">{bottomOpen ? "▾" : "▴"}</span>
        时间轴
      </button>
      {bottomOpen && (
      <TimelineBar
        doc={doc}
        time={time}
        total={total}
        playing={playing}
        loop={loop}
        fps={fps}
        speed={speed}
        zoom={tlZoom}
        staticMode={previewMode === "static"}
        selectedShotId={selectedShotId}
        onTogglePlay={() => {
          if (previewMode === "static") {
            requestDynamic();
            return;
          }
          togglePlay();
        }}
        onSeek={seek}
        onSelectShot={(s) => {
          // Clicking a timeline block makes the SHOT the selection: any
          // stale element selection is cleared, so Delete afterwards
          // deletes this shot instead of silently hitting an old target.
          setSelectedElementId(null);
          setCamSelected(false);
          setSelectedClip(null);
          selectShot(s);
        }}
        selectedClip={selectedClip}
        onSelectClip={setSelectedClip}
        onResizeClip={resizeClip}
        onDeleteClip={deleteClip}
        onEditPathClip={enterPathEdit}
        onDeleteClipPath={deleteClipPath}
        onDeleteShot={deleteSelectedShot}
        onQuickAddClip={quickAddClipFor}
        onToggleTrack={toggleElementTrack}
        onDeleteTrack={deleteElementTrack}
        onStartDraw={(elId, kind) => startDrawPath(elId, kind)}
        markModeElId={markModeElId}
        onToggleMarkMode={(elId) => setMarkModeElId((cur) => (cur === elId ? null : elId))}
        onMarkNow={markNowFor}
        onClearMarks={clearMarksFor}
        onAddCamera={openCamCreate}
        onAddShot={addShotFromCamera}
        onLoopChange={setLoop}
        onFpsChange={setFps}
        onSpeedChange={setSpeed}
        onZoomChange={setTlZoom}
        onTotalChange={setTotalDuration}
      />
      )}
      </div>
      </div>

      {/* 画轨迹选动作弹窗 (owner 2026-11-18): a trajectory drawn on a
          character with no action to bind to lands here first — pick
          the action that performs along the route; nothing is
          created (and nothing defaults to 行走） until one is picked.
          Cancelling discards the drawn path. */}
      {pathPick && (() => {
        const el = doc.elements.find((e) => e.id === pathPick.elementId);
        if (!el) return null;
        const customIds = Object.keys(doc.customActions ?? {});
        const groups: { title: string; ids: string[] }[] = [
          { title: "行走移动", ids: Object.keys(LOCOMOTION) },
          { title: "常用动作", ids: Object.keys(PROCEDURAL_ACTIONS) },
          {
            title: "姿势造型",
            ids: Object.keys(ACTION_LABELS).filter((id) => !LOCOMOTION[id] && !PROCEDURAL_ACTIONS[id]),
          },
          ...(customIds.length > 0
            ? [{ title: "我的动作（生成 / 导入）", ids: customIds }]
            : []),
        ];
        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="path-pick-title"
            onClick={() => setPathPick(null)}
          >
            <div
              className="flex max-h-[86vh] w-full max-w-[560px] flex-col rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-baseline gap-2">
                <h2 id="path-pick-title" className="text-[16px] font-semibold">给这条轨迹选个动作</h2>
                <span className="min-w-0 truncate text-[12.5px] text-[var(--dim)]">
                  {el.name} · 轨迹 {pathPick.pts.length} 个点
                </span>
                <button
                  type="button"
                  aria-label="取消选动作（不保存这条轨迹）"
                  data-tip="取消：不生成片段，这条轨迹也不保存"
                  onClick={() => setPathPick(null)}
                  className="ml-auto flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[15px] text-[var(--dim)] hover:bg-[var(--surface-alt)] hover:text-[var(--text)]"
                >
                  ✕
                </button>
              </div>
              <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--dim)]">
                「{el.name}」会沿这条轨迹表演选中的动作。选好后随时能改：选中时间轴上的片段，在片段的「动作」里换。
              </p>
              <div className="mt-3 min-h-0 flex-1 overflow-y-auto pr-1">
                {groups.map((g) => (
                  <div key={g.title} className="mb-3">
                    <p className="mb-1.5 text-[12px] font-medium text-[var(--dim)]">{g.title}</p>
                    <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={g.title}>
                      {g.ids.map((id) => {
                        const sel = pathPickAction === id;
                        return (
                          <button
                            key={id}
                            type="button"
                            role="radio"
                            aria-checked={sel}
                            onClick={() => setPathPickAction(id)}
                            className={`min-h-[34px] rounded-md px-3 text-[13px] ${
                              sel
                                ? "bg-[var(--accent)] font-semibold text-[#10222a]"
                                : "bg-[var(--surface-alt)] text-[var(--text)] hover:ring-1 hover:ring-[var(--accent)]/60"
                            }`}
                          >
                            {actionDisplayName(doc, id)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
              <div className="mt-3 flex items-center justify-end gap-2 border-t border-[var(--border)] pt-3">
                <button
                  type="button"
                  onClick={() => setPathPick(null)}
                  data-tip="取消：不生成片段，这条轨迹也不保存"
                  className="min-h-[38px] rounded-md border border-[var(--border)] px-4 text-[13px]"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={confirmPathPick}
                  disabled={!pathPickAction}
                  data-tip={pathPickAction ? "生成片段：人物沿轨迹表演这个动作" : "先在上面选一个动作"}
                  className="min-h-[38px] rounded-md bg-[var(--accent)] px-4 text-[13px] font-semibold text-[#10222a] disabled:opacity-40"
                >
                  {pathPickAction ? `用「${actionDisplayName(doc, pathPickAction)}」生成片段` : "先选一个动作"}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* 添加动作弹窗：时间轴「＋ 添加动作」/ 对象行 ＋ / 双击轨道 /
          将动作添加到时间轴 都打开这个框。三个页签：预设动作（31 条
          词表 + 我的动作）、文本生成（写提示词生成动作，最长 12 秒，
          位移跟随动画自身）、根据轨迹生成（选轨迹 + 写描述 + 选速度，
          时长按轨迹距离 ÷ 速度自动算）。生成的动作先在视口人物身上
          真预览，确认后再落轨；关框会把人物恢复成预览前的样子。 */}
      {addDlg && (() => {
        const el = doc.elements.find((e) => e.id === addDlg.elId);
        const shot = doc.shots.find((s) => s.id === selectedShotId);
        if (!el || !shot) return null;
        const customIds = Object.keys(doc.customActions ?? {});
        const groups: { title: string; ids: string[] }[] = [
          { title: "行走移动", ids: Object.keys(LOCOMOTION) },
          { title: "常用动作", ids: Object.keys(PROCEDURAL_ACTIONS) },
          {
            title: "姿势造型",
            ids: Object.keys(ACTION_LABELS).filter((id) => !LOCOMOTION[id] && !PROCEDURAL_ACTIONS[id]),
          },
          ...(customIds.length > 0
            ? [{ title: "我的动作（生成 / 导入）", ids: customIds }]
            : []),
        ];
        const totalCount =
          Object.keys(ACTION_LABELS).length + customIds.length;
        const marksCount = shot.marks?.[el.id]?.length ?? 0;
        // Placement rule shown on the confirm buttons: an empty shot
        // takes the clip itself; a shot with actions opens a new one.
        const shotHasActions = shot.actions.length > 0;
        const targetShotLabel = shotHasActions ? "新分镜" : "当前分镜";
        const sources = trackSources(el.id, shot);
        const selSrc = sources.find((s) => s.key === trackSrcKey) ?? sources[0];
        const speed = TRACK_SPEEDS.find((s) => s.id === trackSpeedId) ?? TRACK_SPEEDS[2]!;
        const trackDur = selSrc ? selSrc.len / speed.v : 0;
        const previewing = genPreview && genPreview.elId === el.id ? genPreview : null;
        const tabs = [
          { id: "preset" as const, label: "预设动作" },
          { id: "text" as const, label: "文本生成" },
          { id: "track" as const, label: "根据轨迹生成" },
        ];
        const previewControls = previewing ? (
          <div className="mt-3 rounded-lg border border-[var(--accent)]/50 bg-[var(--bg)] p-3">
            <div className="flex items-center gap-2">
              <button
                type="button"
                aria-label={previewing.playing ? "暂停预览" : "播放预览"}
                data-tip={previewing.playing ? "暂停预览：停下这个动作的预览" : "播放预览：在人物身上播放这个动作，先看效果再决定加不加"}
                onClick={() => {
                  if (previewing.playing) {
                    setGenPreview({ ...previewing, playing: false, basePhase: previewing.phase });
                  } else {
                    setGenPreview({
                      ...previewing,
                      playing: true,
                      startedAt: performance.now(),
                      basePhase: previewing.phase >= 1 ? 0 : previewing.phase,
                      phase: previewing.phase >= 1 ? 0 : previewing.phase,
                    });
                  }
                }}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-[14px] text-[#10222a]"
              >
                {previewing.playing ? "⏸" : "▶"}
              </button>
              <input
                type="range"
                min={0}
                max={1000}
                value={Math.round(previewing.phase * 1000)}
                aria-label="预览进度"
                onChange={(e) => {
                  const v = Number(e.target.value) / 1000;
                  setGenPreview({ ...previewing, playing: false, phase: v, basePhase: v });
                  writeGenFrame(el.id, previewing.def, v);
                }}
                className="min-w-0 flex-1 accent-[var(--accent)]"
              />
              <span className="shrink-0 font-mono text-[12px] text-[var(--dim)]">
                {(previewing.phase * previewing.def.durationSec).toFixed(1)} / {previewing.def.durationSec.toFixed(1)}s
              </span>
            </div>
            <p className="mt-1.5 text-[12px] text-[var(--dim)]">
              正在「{el.name}」身上预览「{previewing.def.name}」；关掉这个框会恢复成预览前的姿势。
            </p>
          </div>
        ) : null;
        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="add-action-title"
            onClick={closeAddDlg}
          >
            <div
              className="flex max-h-[86vh] w-full max-w-[560px] flex-col rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-baseline gap-2">
                <h2 id="add-action-title" className="text-[16px] font-semibold">添加动作</h2>
                <span className="min-w-0 truncate text-[12.5px] text-[var(--dim)]">
                  {el.name} · {shotHasActions ? `「${shot.name}」已有动作，添加后自动开新分镜` : `添加到当前分镜「${shot.name}」`}
                </span>
                <button
                  type="button"
                  aria-label="关闭添加动作"
                  data-tip="关闭：关掉添加动作框（正在预览的动作会恢复成原来的姿势）"
                  onClick={closeAddDlg}
                  className="ml-auto flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[15px] text-[var(--dim)] hover:bg-[var(--surface-alt)] hover:text-[var(--text)]"
                >
                  ✕
                </button>
              </div>
              <div className="mt-3 flex gap-1.5" role="tablist" aria-label="添加动作方式">
                {tabs.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    role="tab"
                    aria-selected={addTab === t.id}
                    data-tip={
                      t.id === "preset"
                        ? "预设动作：从现成的动作库里挑一个"
                        : t.id === "text"
                          ? "文本生成：写一句话，让 AI 编排一个新动作"
                          : "根据轨迹生成：沿着画好的轨迹，边走边做动作"
                    }
                    onClick={() => setAddTab(t.id)}
                    className={`min-h-[36px] rounded-md px-3.5 text-[13px] ${
                      addTab === t.id
                        ? "bg-[var(--accent)] font-semibold text-[#10222a]"
                        : "bg-[var(--surface-alt)] text-[var(--text)] hover:ring-1 hover:ring-[var(--accent)]"
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              {addTab === "preset" && (
                <>
                  <div className="mt-3 min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
                    {groups.map((g) => (
                      <div key={g.title}>
                        <p className="mb-1.5 text-[12px] font-medium text-[var(--dim)]">{g.title}</p>
                        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={g.title}>
                          {g.ids.map((id) => (
                            <button
                              key={id}
                              type="button"
                              role="radio"
                              aria-checked={addDlg.action === id}
                              data-tip={`动作「${actionDisplayName(doc, id)}」：点一下选中它，确认后放进时间轴`}
                              onClick={() => setAddDlg({ elId: el.id, action: id })}
                              className={`min-h-[36px] rounded-md px-3 text-[13px] ${
                                addDlg.action === id
                                  ? "bg-[var(--accent)] font-semibold text-[#10222a]"
                                  : "bg-[var(--surface-alt)] text-[var(--text)] hover:ring-1 hover:ring-[var(--accent)]"
                              }`}
                            >
                              {actionDisplayName(doc, id)}
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                  <p className="mt-3 text-[12.5px] leading-relaxed text-[var(--dim)]">
                    {LOCOMOTION[addDlg.action]
                      ? marksCount >= 2
                        ? "这个人物在本镜头有标记轨迹：行走类动作会沿这条轨迹走，朝向跟着轨迹转。"
                        : `行走类动作在原地表演，不会自己往前走（片段和所在分镜一样长，${shot.durationSec.toFixed(1)} 秒）。想让人物走起来：先给这个人物画一条「绘制轨迹」——轨迹会直接绑到这个片段上、不会再叠一个新动作；或先用「标记轨迹」打点，动作沿标记走。`
                      : doc.customActions?.[addDlg.action]
                        ? `生成 / 导入的动作：本身时长 ${doc.customActions[addDlg.action]!.durationSec.toFixed(1)} 秒${doc.customActions[addDlg.action]!.travelM > 0.05 ? `，自带位移 ${doc.customActions[addDlg.action]!.travelM.toFixed(1)} 米（沿当前朝向）` : "，原地表演"}${shotHasActions ? "；放进新分镜时新分镜就按这个时长建" : `；放进当前分镜时片段拉到和分镜一样长（${shot.durationSec.toFixed(1)} 秒）`}。`
                        : shotHasActions
                          ? "姿势与常用动作在原地表演，不带位移。当前分镜里已有动作，片段会放进自动新建的分镜（接在当前分镜后面、沿用当前机位），当前分镜里的动作原样保留。"
                          : `姿势与常用动作在原地表演，不带位移。当前分镜里还没有动作，片段直接放进当前分镜，和分镜一样长（${shot.durationSec.toFixed(1)} 秒）。`}
                  </p>
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <label className="inline-flex min-h-[40px] cursor-pointer items-center rounded-md border border-[var(--border)] px-3.5 text-[13px] hover:border-[var(--accent)]">
                      导入动作文件
                      <input
                        type="file"
                        accept=".json,application/json"
                        aria-label="导入动作文件"
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          e.target.value = "";
                          if (f) void importActionFile(f);
                        }}
                      />
                    </label>
                    <span className="text-[12px] text-[var(--dim)]">共 {totalCount} 个动作</span>
                    <span className="flex-1" />
                    <button
                      type="button"
                      onClick={closeAddDlg}
                      data-tip="取消：关掉这个框，不添加动作"
                      className="min-h-[40px] rounded-md border border-[var(--border)] px-4 text-[13.5px]"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      data-tip={`确认添加：把这个动作放进${targetShotLabel}，人物在时间轴里做这个动作`}
                      onClick={() => {
                        stopGenPreview(true);
                        confirmAddClip();
                      }}
                      className="min-h-[40px] rounded-md bg-[var(--accent)] px-4 text-[13.5px] font-semibold text-[#10222a]"
                    >
                      添加「{actionDisplayName(doc, addDlg.action)}」到{targetShotLabel}
                    </button>
                  </div>
                </>
              )}

              {addTab === "text" && (
                <>
                  <div className="mt-3 min-h-0 flex-1 overflow-y-auto pr-1">
                    <label className="block text-[12.5px] font-medium text-[var(--dim)]" htmlFor="gen-action-prompt">
                      动作描述（写提示词生成，动作最长 12 秒）
                    </label>
                    <textarea
                      {...FIELDS.ddGenerateAction.prompt}
                      id="gen-action-prompt"
                      value={genPrompt}
                      onChange={(e) => setGenPrompt(e.target.value)}
                      rows={3}
                      placeholder="例如：先抱拳行礼，然后向前走三步，停下回头招手"
                      className="mt-1.5 w-full rounded-md border border-[var(--border)] bg-[var(--bg)] p-2.5 text-[13.5px] leading-relaxed outline-none focus:border-[var(--accent)]"
                    />
                    <button
                      type="button"
                      disabled={!genPrompt.trim() || genBusy}
                      data-tip="生成动作：让 AI 按上面的描述编排一个动作，先在人物身上预览"
                      onClick={() => void runGenerateActionText()}
                      className="mt-2 min-h-[40px] rounded-md bg-[var(--accent)] px-4 text-[13.5px] font-semibold text-[#10222a] disabled:opacity-40"
                    >
                      {genBusy ? "AI 正在编排动作…" : genDef ? "重新生成" : "生成动作"}
                    </button>
                    {genDef && previewing?.def === genDef && (
                      <div className="mt-3">
                        <p className="text-[13.5px]">
                          「{genDef.name}」· {genDef.durationSec.toFixed(1)} 秒 · {genDef.loop ? "循环" : "单次"}
                          {genDef.travelM > 0.05 ? ` · 自带位移 ${genDef.travelM.toFixed(1)} 米` : " · 原地"}
                        </p>
                        {genReply && (
                          <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--dim)]">{genReply}</p>
                        )}
                        {previewControls}
                        <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
                          位移跟随动画自身：带位移的动作沿人物当前朝向走，不依赖轨迹；要沿路线走，用「根据轨迹生成」页签。
                        </p>
                      </div>
                    )}
                  </div>
                  <div className="mt-4 flex flex-wrap justify-end gap-2">
                    {genDef && previewing?.def === genDef && (
                      <button
                        type="button"
                        onClick={() => downloadJsonFile(genDef, `${genDef.name}.json`)}
                        data-tip="导出动作文件：把这个生成的动作存成 JSON 文件，以后还能再导入"
                        className="min-h-[40px] rounded-md border border-[var(--border)] px-4 text-[13.5px]"
                      >
                        导出动作文件
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={closeAddDlg}
                      data-tip="取消：关掉这个框，不添加动作"
                      className="min-h-[40px] rounded-md border border-[var(--border)] px-4 text-[13.5px]"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={!genDef || previewing?.def !== genDef}
                      data-tip={`确认添加：把这个生成的动作放进${targetShotLabel}`}
                      onClick={() => genDef && addCustomClip(genDef)}
                      className="min-h-[40px] rounded-md bg-[var(--accent)] px-4 text-[13.5px] font-semibold text-[#10222a] disabled:opacity-40"
                    >
                      添加到{targetShotLabel}
                    </button>
                  </div>
                </>
              )}

              {addTab === "track" && (
                <>
                  <div className="mt-3 min-h-0 flex-1 overflow-y-auto pr-1">
                    <p className="text-[12.5px] font-medium text-[var(--dim)]">选择「{el.name}」的轨迹</p>
                    {sources.length === 0 ? (
                      <div className="mt-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg)] p-3">
                        <p className="text-[13px] leading-relaxed text-[var(--dim)]">
                          这个人物在本镜头还没有轨迹。先关掉这个框，用左侧「绘制轨迹」给人物划一条线，或用「标记轨迹」打点，再回来生成。
                        </p>
                      </div>
                    ) : (
                      <div className="mt-1.5 flex flex-wrap gap-1.5" role="radiogroup" aria-label="选择轨迹">
                        {sources.map((s) => (
                          <button
                            key={s.key}
                            type="button"
                            role="radio"
                            aria-checked={selSrc?.key === s.key}
                            data-tip={`选择轨迹：让人物沿「${s.label}」这条轨迹走`}
                            onClick={() => setTrackSrcKey(s.key)}
                            className={`min-h-[36px] rounded-md px-3 text-[13px] ${
                              selSrc?.key === s.key
                                ? "bg-[var(--accent)] font-semibold text-[#10222a]"
                                : "bg-[var(--surface-alt)] text-[var(--text)] hover:ring-1 hover:ring-[var(--accent)]"
                            }`}
                          >
                            {s.label} · {s.len.toFixed(1)} 米
                          </button>
                        ))}
                      </div>
                    )}
                    <p className="mt-3.5 text-[12.5px] font-medium text-[var(--dim)]">移动速度</p>
                    <div className="mt-1.5 flex flex-wrap gap-1.5" role="radiogroup" aria-label="移动速度">
                      {TRACK_SPEEDS.map((s) => (
                        <button
                          key={s.id}
                          type="button"
                          role="radio"
                          aria-checked={trackSpeedId === s.id}
                          data-tip={`移动速度：用「${s.label}」的速度沿轨迹走，速度决定片段时长`}
                          onClick={() => setTrackSpeedId(s.id)}
                          className={`min-h-[36px] rounded-md px-3 text-[13px] ${
                            trackSpeedId === s.id
                              ? "bg-[var(--accent)] font-semibold text-[#10222a]"
                              : "bg-[var(--surface-alt)] text-[var(--text)] hover:ring-1 hover:ring-[var(--accent)]"
                          }`}
                        >
                          {s.label}
                        </button>
                      ))}
                    </div>
                    {selSrc && (
                      <p className="mt-2 text-[12.5px] text-[var(--dim)]">
                        轨迹 {selSrc.len.toFixed(1)} 米 ÷ {speed.label}（{speed.v} 米/秒）→ 片段时长约 {trackDur.toFixed(1)} 秒，{shotHasActions ? "当前分镜里已有动作，会放进自动新建的分镜" : "当前分镜里还没有动作，直接放进当前分镜"}。
                      </p>
                    )}
                    <label className="mt-3.5 block text-[12.5px] font-medium text-[var(--dim)]" htmlFor="track-action-prompt">
                      动作描述（沿轨迹移动时表演的动作）
                    </label>
                    <textarea
                      {...FIELDS.ddGenerateAction.prompt}
                      id="track-action-prompt"
                      value={trackPrompt}
                      onChange={(e) => setTrackPrompt(e.target.value)}
                      rows={3}
                      placeholder="例如：一边走一边四处张望，最后停下挥手"
                      className="mt-1.5 w-full rounded-md border border-[var(--border)] bg-[var(--bg)] p-2.5 text-[13.5px] leading-relaxed outline-none focus:border-[var(--accent)]"
                    />
                    <button
                      type="button"
                      disabled={!trackPrompt.trim() || trackBusy || !selSrc}
                      data-tip="生成动作：让 AI 编排一个沿轨迹边走边做的动作"
                      onClick={() => void runGenerateActionTrack()}
                      className="mt-2 min-h-[40px] rounded-md bg-[var(--accent)] px-4 text-[13.5px] font-semibold text-[#10222a] disabled:opacity-40"
                    >
                      {trackBusy ? "AI 正在编排动作…" : trackDef ? "重新生成" : "生成动作"}
                    </button>
                    {trackDef && previewing?.def === trackDef && (
                      <div className="mt-3">
                        <p className="text-[13.5px]">
                          「{trackDef.name}」· 沿轨迹 {trackDur.toFixed(1)} 秒表演
                        </p>
                        {trackReply && (
                          <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--dim)]">{trackReply}</p>
                        )}
                        {previewControls}
                        <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
                          预览是原地表演；添加后，人物会沿所选轨迹移动并转身，边走边做这个动作。
                        </p>
                      </div>
                    )}
                  </div>
                  <div className="mt-4 flex flex-wrap justify-end gap-2">
                    {trackDef && previewing?.def === trackDef && (
                      <button
                        type="button"
                        onClick={() => downloadJsonFile(trackDef, `${trackDef.name}.json`)}
                        data-tip="导出动作文件：把这个生成的动作存成 JSON 文件，以后还能再导入"
                        className="min-h-[40px] rounded-md border border-[var(--border)] px-4 text-[13.5px]"
                      >
                        导出动作文件
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={closeAddDlg}
                      data-tip="取消：关掉这个框，不添加动作"
                      className="min-h-[40px] rounded-md border border-[var(--border)] px-4 text-[13.5px]"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={!trackDef || !selSrc || previewing?.def !== trackDef}
                      data-tip={`确认添加：人物沿选中的轨迹走，边走边做这个动作，放进${targetShotLabel}`}
                      onClick={() => {
                        if (trackDef && selSrc) {
                          addCustomClip(trackDef, { path: selSrc.points, durationSec: trackDur });
                        }
                      }}
                      className="min-h-[40px] rounded-md bg-[var(--accent)] px-4 text-[13.5px] font-semibold text-[#10222a] disabled:opacity-40"
                    >
                      沿轨迹添加到{targetShotLabel}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        );
      })()}

      {/* 根据图片创建空间弹窗：上传图片 → 读图描述成场景 → 走文本转场景
          同一套计划生成搭舞台。覆盖 = 整场换成图里的场景（可撤销）；
          插入 = 只把图里的主要元素补进当前舞台，不删现有元素。
          选好的图片存在 imgDlg 状态里、与弹窗开关分开：关掉再打开
          弹窗，上传的图片和放入方式都还在。 */}
      {imgDlgOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="img-scene-title"
          onClick={closeImgDlg}
          onDragOver={(e) => {
            // 弹窗开着时拖文件经过页面任意处都拦下默认行为，避免
            // 浏览器把拖进来的图片当成导航打开。
            if (e.dataTransfer.types.includes("Files")) e.preventDefault();
          }}
          onDrop={(e) => {
            // 落在选图框外（弹窗其他区域）也接住同一张图，并阻止
            // 浏览器打开文件；选图框自己的 drop 会先 stopPropagation。
            if (!e.dataTransfer.files?.length) return;
            e.preventDefault();
            pickImgFile(e.dataTransfer.files[0]);
          }}
        >
          <div
            className="flex max-h-[86vh] w-full max-w-[520px] flex-col rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-baseline gap-2">
              <h2 id="img-scene-title" className="text-[16px] font-semibold">根据图片创建空间</h2>
              <span className="min-w-0 truncate text-[12.5px] text-[var(--dim)]">
                读图里的布局、人物、场景，在舞台上搭出来
              </span>
              <button
                type="button"
                aria-label="关闭根据图片创建空间"
                data-tip={imgBusy ? "关闭：关掉弹窗，搭建在后台继续" : "关闭：关掉这个弹窗"}
                onClick={closeImgDlg}
                className="ml-auto flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[15px] text-[var(--dim)] hover:bg-[var(--surface-alt)] hover:text-[var(--text)]"
              >
                ✕
              </button>
            </div>
            <label
              className={`mt-3 flex min-h-[120px] cursor-pointer flex-col items-center justify-center gap-2 overflow-hidden rounded-lg border border-dashed bg-[var(--bg)] px-3 py-3 text-center ${
                imgDragOver
                  ? "border-[var(--accent)] bg-[var(--accent)]/10"
                  : "border-[var(--border)]"
              } ${imgBusy ? "pointer-events-none opacity-60" : "hover:border-[var(--accent)]"}`}
              onDragOver={(e) => {
                // 必须 preventDefault，浏览器才允许 drop；只对文件
                // 拖拽亮框，拖别的东西不打扰。
                if (!e.dataTransfer.types.includes("Files")) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "copy";
                setImgDragOver(true);
              }}
              onDragLeave={(e) => {
                // 移到框内子元素上也会触发 dragleave，relatedTarget
                // 还在框内时不取消高亮，避免闪烁。
                if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
                setImgDragOver(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setImgDragOver(false);
                pickImgFile(e.dataTransfer.files?.[0]);
              }}
            >
              {imgDlg.url ? (
                <>
                  <img
                    src={imgDlg.url}
                    alt="将用来创建空间的图片预览"
                    className="max-h-[240px] w-auto max-w-full rounded-md object-contain"
                  />
                  <span className="text-[12px] text-[var(--dim)]">
                    {imgDlg.file?.name ?? "已选图片"} · 点这里换一张，或把新图片拖进来
                  </span>
                </>
              ) : (
                <>
                  <span className="text-[26px]" aria-hidden="true">🖼</span>
                  <span className="text-[13.5px] font-medium">
                    {imgDragOver ? "松手放下这张图片" : "点这里选择一张图片，或把图片拖进来"}
                  </span>
                  <span className="text-[12px] leading-relaxed text-[var(--dim)]">
                    场景照片、效果图、截图都可以；图里有什么，舞台就按什么搭
                  </span>
                </>
              )}
              <input
                type="file"
                accept="image/*"
                aria-label="选择图片"
                className="sr-only"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  pickImgFile(f);
                }}
              />
            </label>
            <div className="mt-3 grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="图片场景的放入方式">
              {(
                [
                  { id: "replace", title: "覆盖当前舞台", desc: "整场换成图里的场景，旧场景可撤销找回" },
                  { id: "insert", title: "插入当前舞台", desc: "只把图里的主要元素补进来，不删现有元素" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={imgDlg.mode === opt.id}
                  data-tip={opt.id === "replace" ? "覆盖当前舞台：整场换成图里的场景，旧场景可撤销找回" : "插入当前舞台：只把图里的主要元素补进来，不删现有元素"}
                  disabled={imgBusy}
                  onClick={() => setImgDlg((cur) => ({ ...cur, mode: opt.id }))}
                  className={`rounded-lg border px-3 py-2.5 text-left disabled:opacity-50 ${
                    imgDlg.mode === opt.id
                      ? "border-[var(--accent)] bg-[var(--accent)]/15"
                      : "border-[var(--border)] bg-[var(--surface-alt)] hover:border-[var(--accent)]"
                  }`}
                >
                  <span className="block text-[13.5px] font-medium">{opt.title}</span>
                  <span className="mt-0.5 block text-[11.5px] leading-snug text-[var(--dim)]">{opt.desc}</span>
                </button>
              ))}
            </div>
            <p className="mt-3 text-[12.5px] leading-relaxed text-[var(--dim)]">
              生成时 AI 先把图片按层读清——地面与庭院、建筑（屋顶 / 门窗 / 台阶）、植物、道具、人物、光线氛围——再照图里的方位分层搭舞台，不会只搭一个人，也不会把图片本身贴进场景。搭好后可在「环境」面板一键换风格（阳光 / 雨天 / 灯笼夜 / 水粉 / 青绿动漫）{roamEnabled ? "，或切到第一人称漫游走进去看" : ""}。
            </p>
            {imgError && (
              <p role="alert" className="mt-3 rounded-md border border-[#b06a86] bg-[#b06a86]/15 px-3 py-2 text-[12.5px] leading-relaxed text-[#eec9d6]">
                {imgError}
              </p>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={closeImgDlg}
                data-tip={imgBusy ? "关闭：关掉弹窗，搭建在后台继续" : "取消：不生成，关掉这个弹窗"}
                className="min-h-[40px] rounded-md border border-[var(--border)] px-4 text-[13.5px]"
              >
                {imgBusy ? "关闭（后台继续）" : "取消"}
              </button>
              <button
                type="button"
                disabled={!imgDlg.file || imgBusy}
                data-tip="开始生成：AI 读这张图，按图里的布局、人物和场景在舞台上搭出来"
                onClick={() => void runImageScene()}
                className="min-h-[40px] rounded-md bg-[var(--accent)] px-4 text-[13.5px] font-semibold text-[#10222a] disabled:opacity-40"
              >
                {imgBusy ? "AI 正在读图并搭建…" : imgDlg.mode === "replace" ? "按图片覆盖生成" : "按图片插入生成"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 静态 → 动态确认弹窗 （即梦式） */}
      {staticDlg && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="static-switch-title"
          onClick={() => setStaticDlg(false)}
        >
          <div
            className="w-full max-w-[520px] rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <h2 id="static-switch-title" className="text-[19px] font-semibold leading-snug">
                将静态预演场景应用于动态预演？
              </h2>
              <button
                type="button"
                aria-label="关闭"
                data-tip="关闭：不切换，留在静态预演"
                onClick={() => setStaticDlg(false)}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-[16px] text-[var(--dim)] hover:bg-[var(--surface-alt)]"
              >
                ✕
              </button>
            </div>
            <p className="mt-2.5 text-[13.5px] leading-relaxed text-[var(--dim)]">
              复制静态预演中的内容，保留演出时间轴，不复制角色姿势。时间轴中的角色须仍在静态预演中。
            </p>
            <label className="mt-4 flex min-h-[52px] cursor-pointer items-center gap-3 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-4">
              <input
                type="checkbox"
                checked={staticOk}
                onChange={(e) => setStaticOk(e.target.checked)}
                className="h-[18px] w-[18px] shrink-0 accent-[var(--accent)]"
              />
              <span className="text-[14px] font-medium">确认覆盖动态预演场景</span>
            </label>
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setStaticDlg(false);
                  setPreviewMode("dynamic");
                }}
                data-tip="不同步，直接切换：不复制静态布置，直接切到动态预演"
                className="min-h-[42px] rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-5 font-medium"
              >
                不同步，直接切换
              </button>
              <button
                type="button"
                disabled={!staticOk}
                data-tip="覆盖并切换：把静态预演的布置复制到动态预演，再切换过去（先勾上面的确认）"
                onClick={() => {
                  applyStaticToDynamic();
                  setStaticDlg(false);
                  setPreviewMode("dynamic");
                }}
                className="min-h-[42px] rounded-md bg-[var(--accent)] px-5 font-semibold text-[#10222a] disabled:opacity-40"
              >
                覆盖并切换
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 快捷键说明弹窗：工具行「⌨ 快捷键」或按 ? 打开，Esc 关闭 */}
      {/* Roam step 1 (owner 2026-11-18): pick WHO to roam as. Roam
          creates a fresh character from a preset and the user walks
          as it; leaving roam removes it again. */}
      {roamPickOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="roam-pick-title"
          onClick={() => setRoamPickOpen(false)}
        >
          <div
            className="max-h-[86dvh] w-full max-w-[520px] overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3">
              <h2 id="roam-pick-title" className="text-[17px] font-semibold">
                选择漫游人物
              </h2>
              <button
                type="button"
                aria-label="取消选择漫游人物"
                onClick={() => setRoamPickOpen(false)}
                className="min-h-[36px] min-w-[36px] rounded-md border border-[var(--border)] text-[15px] text-[var(--dim)] hover:text-[var(--text)]"
              >
                ✕
              </button>
            </div>
            <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
              漫游相当于新建一个角色由你控制：选好人物后，在场景里点一下地面把它放在那里开始漫游；退出漫游时这个角色会消失。
            </p>
            <div className="mt-4 grid grid-cols-2 gap-2">
              {CHARACTER_PRESETS.map((preset) => (
                <button
                  key={preset.name}
                  type="button"
                  onClick={() => pickRoamPreset(preset)}
                  data-tip={`用「${preset.name}」漫游：选好后在场景里点地面选起点`}
                  className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2.5 text-left transition-colors hover:border-[var(--accent)]"
                >
                  <span className="block text-[13.5px] font-medium">{preset.name}</span>
                  <span className="mt-0.5 block text-[11.5px] leading-snug text-[var(--dim)]">
                    {preset.desc} · {preset.heightM} 米
                  </span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
      {shortcutsOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="shortcuts-dialog-title"
          onClick={() => setShortcutsOpen(false)}
        >
          <div
            className="max-h-[86dvh] w-full max-w-[430px] overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="shortcuts-dialog-title" className="text-[17px] font-semibold">
              快捷键
            </h2>
            <div className="mt-4 space-y-3 text-[13.5px]">
              {/* 即梦式排版：动作在左、键帽在右 */}
              <div className="flex items-center justify-between gap-3">
                <span>切换编辑工具（0 选择 · 1 移动 · 2 旋转 · 3 缩放）</span>
                <span className="flex shrink-0 items-center gap-1.5">
                  <kbd>1</kbd><span className="text-[var(--dim)]">/</span><kbd>2</kbd><span className="text-[var(--dim)]">/</span><kbd>3</kbd>
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>移动所选对象 (X / Z)</span>
                <kbd className="shrink-0">↑ ↓ ← →</kbd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>落到地面</span>
                <kbd className="shrink-0">G</kbd>
              </div>
              <div className="border-t border-[var(--border)] pt-3">
                <p className="text-[13px] font-medium text-[var(--dim)]">视角控制</p>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>移动视角 / 机位（前 / 后 / 左 / 右）</span>
                <span className="grid shrink-0 grid-cols-3 justify-items-center gap-1">
                  <kbd>Q</kbd><kbd>W</kbd><kbd>E</kbd>
                  <kbd>A</kbd><kbd>S</kbd><kbd>D</kbd>
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>上升 / 下降（X / C；E / Q 同效）</span>
                <span className="flex shrink-0 items-center gap-1.5">
                  <kbd>X</kbd><span className="text-[var(--dim)]">升</span>
                  <kbd>C</kbd><span className="text-[var(--dim)]">降</span>
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>导演视角转视角（拖画面空白处）</span>
                <span className="flex shrink-0 items-center gap-1.5">
                  <kbd>左键拖拽</kbd>
                  <span className="text-[var(--dim)]">或</span><kbd>J</kbd><kbd>K</kbd><kbd>L</kbd>
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>机位视角转视角（上下俯仰、左右转向）</span>
                <kbd className="shrink-0">右键拖拽</kbd>
              </div>
              {roamEnabled && (
              <div className="flex flex-col gap-1.5">
                <span>漫游（右下角「漫游」键：选人物 → 点地面选起点）</span>
                <span className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[var(--dim)]">移动鼠标转视角（鼠标隐藏）·</span>
                  <kbd>W</kbd>
                  <span className="text-[var(--dim)]">走路 ·</span>
                  <kbd>W</kbd><span className="text-[var(--dim)]">+</span><kbd>Shift</kbd>
                  <span className="text-[var(--dim)]">跑步 ·</span>
                  <kbd>空格</kbd>
                  <span className="text-[var(--dim)]">跳跃 ·</span>
                  <kbd>C</kbd>
                  <span className="text-[var(--dim)]">蹲下 ·</span>
                  <kbd>Z</kbd>
                  <span className="text-[var(--dim)]">趴下 ·</span>
                  <kbd>F</kbd>
                  <span className="text-[var(--dim)]">互动（开窗/关窗）·</span>
                  <kbd>V</kbd>
                  <span className="text-[var(--dim)]">切换第一/第三人称 ·</span>
                  <kbd>Alt</kbd>
                  <span className="text-[var(--dim)]">显示/隐藏鼠标 ·</span>
                  <kbd>Esc</kbd>
                  <span className="text-[var(--dim)]">退出（角色消失）</span>
                </span>
              </div>
              )}
              <div className="flex items-center justify-between gap-3">
                <span>调整视野</span>
                <span className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                  <kbd>Ctrl</kbd><span className="text-[var(--dim)]">+</span><kbd>滚轮</kbd>
                  <span className="text-[var(--dim)]">或</span><kbd>双指捏合</kbd>
                  <span className="text-[var(--dim)]">或</span><kbd>-</kbd><span className="text-[var(--dim)]">/</span><kbd>=</kbd>
                </span>
              </div>
              <div className="border-t border-[var(--border)] pt-3">
                <p className="text-[13px] font-medium text-[var(--dim)]">其他</p>
              </div>
              {(
                [
                  ["空格", "播放 / 暂停预演（焦点在按钮上时空格仍是点按该按钮；漫游时空格是跳跃）"],
                  [", / .", "上一个 / 下一个镜头（切镜头只走这两个键）"],
                  ["Shift + 方向键", "大步移动选中对象（0.5 米，普通 0.1 米）"],
                  ["Shift（配合视角键）", "加速移动或旋转视角"],
                  ["滑动滚轮", "拉近 / 拉远视角（推拉镜头）"],
                  ["F", "聚焦：导演视角对准选中的元素"],
                  ["V", "切换导演视角 / 机位视角"],
                  ["Ctrl+Z", "撤销（Mac 用 Cmd+Z）"],
                  ["Ctrl+Shift+Z / Ctrl+Y", "重做"],
                  ["Delete / Backspace", "删除选中的动作片段；没选中片段时删除选中的元素；再没选中时删除选中的镜头（在输入框里打字时不触发）"],
                  ["Esc", "取消选中 / 关闭弹窗"],
                  ["?", "打开这份快捷键说明"],
                ] as const
              ).map(([keys, desc]) => (
                <div key={keys} className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 text-[var(--dim)]">{desc}</span>
                  <kbd className="shrink-0">{keys}</kbd>
                </div>
              ))}
            </div>
            <p className="mt-3 text-[12.5px] leading-relaxed text-[var(--dim)]">
              在输入框、滑杆、下拉里操作时快捷键不触发；连续按方向键微调只算一步撤销。
            </p>
            <button
              type="button"
              onClick={() => {
                setShortcutsOpen(false);
                setViewHelpOpen(true);
              }}
              data-tip="导演视角操作：打开键位图，看视角怎么移动和旋转"
              className="mt-4 min-h-[40px] w-full rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-4 font-medium"
            >
              看「导演视角操作」键位图
            </button>
            <button
              type="button"
              onClick={() => setShortcutsOpen(false)}
              data-tip="知道了：关掉快捷键说明"
              className="mt-2 min-h-[40px] w-full rounded-md bg-[var(--accent)] px-4 font-semibold text-white"
            >
              知道了（Esc）
            </button>
          </div>
        </div>
      )}

      {/* 导演视角操作弹窗（即梦式键位图）：工具行「🧭 导演视角操作」打开，
          Esc / 点遮罩 / 右下「知道了」关闭 */}
      {viewHelpOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="view-help-title"
          onClick={() => setViewHelpOpen(false)}
        >
          <div
            className="max-h-[86dvh] w-full max-w-[600px] overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl sm:p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="view-help-title" className="text-[20px] font-semibold">
                  导演视角操作
                </h2>
                <p className="mt-1 text-[13.5px] text-[var(--dim)]">
                  使用键盘在场景中移动和旋转视角（仅导演视角下生效）
                </p>
              </div>
              <button
                type="button"
                aria-label="关闭导演视角操作说明"
                data-tip="关闭：关掉导演视角操作说明"
                onClick={() => setViewHelpOpen(false)}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-[16px] text-[var(--dim)] hover:bg-[var(--surface-alt)]"
              >
                ✕
              </button>
            </div>

            <div className="mt-5 grid gap-3 sm:grid-cols-2">
              {/* 移动视角 */}
              <div className="rounded-lg bg-[var(--surface-alt)] p-4">
                <h3 className="text-[15px] font-semibold">↗ 移动视角</h3>
                <p className="mt-0.5 text-[12.5px] text-[var(--dim)]">按住按键即可持续移动</p>
                <div className="mt-4 grid grid-cols-3 justify-items-center gap-x-2 gap-y-1 text-center">
                  <span className="text-[12px] text-[var(--dim)]">下降</span>
                  <span className="text-[12px] text-[var(--dim)]">前进</span>
                  <span className="text-[12px] text-[var(--dim)]">上升</span>
                  <KeyCap>Q</KeyCap>
                  <KeyCap>W</KeyCap>
                  <KeyCap>E</KeyCap>
                  <KeyCap>A</KeyCap>
                  <KeyCap>S</KeyCap>
                  <KeyCap>D</KeyCap>
                  <span className="text-[12px] text-[var(--dim)]">向左</span>
                  <span className="text-[12px] text-[var(--dim)]">后退</span>
                  <span className="text-[12px] text-[var(--dim)]">向右</span>
                </div>
                <p className="mt-3 text-center text-[12px] text-[var(--dim)]">
                  <kbd>X</kbd> 上升 · <kbd>C</kbd> 下降（与 E / Q 同效）
                </p>
              </div>
              {/* 旋转视角 */}
              <div className="rounded-lg bg-[var(--surface-alt)] p-4">
                <h3 className="text-[15px] font-semibold">⟳ 旋转视角</h3>
                <p className="mt-0.5 text-[12.5px] text-[var(--dim)]">按住按键即可持续旋转，也可左键拖拽</p>
                <div className="mt-4 grid grid-cols-3 justify-items-center gap-x-2 gap-y-1 text-center">
                  <KeyCap>J</KeyCap>
                  <KeyCap>K</KeyCap>
                  <KeyCap>L</KeyCap>
                  <span className="text-[12px] text-[var(--dim)]">左转</span>
                  <span className="text-[12px] text-[var(--dim)]">下转</span>
                  <span className="text-[12px] text-[var(--dim)]">右转</span>
                </div>
              </div>
            </div>

            {/* 平移 / 视野 */}
            <p className="mt-4 text-[12.5px] leading-relaxed text-[var(--dim)]">
              右键拖拽平移视角 · 滑动滚轮拉近 / 拉远 · Ctrl+滚轮、双指捏合或 - / = 调整视野
            </p>

            {/* Shift 加速 */}
            <div className="mt-4 flex items-center gap-3.5">
              <span className="flex h-[46px] min-w-[76px] items-center justify-center rounded-md border border-[var(--border)] border-b-[3px] bg-[var(--surface-alt)] px-3 font-mono text-[14px] font-semibold">
                Shift
              </span>
              <div>
                <p className="text-[14.5px] font-semibold">加速移动</p>
                <p className="text-[12.5px] text-[var(--dim)]">移动或旋转时按住 Shift</p>
              </div>
            </div>

            <div className="mt-6 flex justify-end border-t border-[var(--border)] pt-4">
              <button
                type="button"
                onClick={() => setViewHelpOpen(false)}
                data-tip="知道了：关掉导演视角操作说明"
                className="min-h-[42px] rounded-md bg-[var(--accent)] px-6 font-semibold text-white"
              >
                知道了
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 模型库弹窗：视口工具条 🧊 / AI 描述框 ＋ 打开 */}
      {modelLibOpen && (
        <ModelLibraryDialog
          count={doc.elements.length}
          onAdd={(item) => {
            addModelElement(item);
            setModelLibOpen(false);
          }}
          onTextGen={() => setModelGenOpen(true)}
          onImportFile={(f) => void importModelFile(f)}
          onClose={() => setModelLibOpen(false)}
        />
      )}

      {/* 文本生成模型弹窗：写提示词 → AI 把模型拆成基础几何部件拼出来 */}
      {modelGenOpen && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="model-gen-title"
          onClick={() => !modelGenBusy && setModelGenOpen(false)}
        >
          <div
            className="w-full max-w-[520px] rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-baseline gap-2">
              <h2 id="model-gen-title" className="text-[16px] font-semibold">文本生成模型</h2>
              <span className="text-[12.5px] text-[var(--dim)]">写提示词，生成舞台模型</span>
              <button
                type="button"
                aria-label="关闭文本生成模型"
                data-tip="关闭：关掉文本生成模型框"
                disabled={modelGenBusy}
                onClick={() => setModelGenOpen(false)}
                className="ml-auto flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[15px] text-[var(--dim)] hover:bg-[var(--surface-alt)] hover:text-[var(--text)] disabled:opacity-40"
              >
                ✕
              </button>
            </div>
            <label className="mt-3 block text-[12.5px] font-medium text-[var(--dim)]" htmlFor="model-gen-prompt">
              模型描述
            </label>
            <textarea
              {...FIELDS.ddGenerateModel.prompt}
              id="model-gen-prompt"
              value={modelGenPrompt}
              onChange={(e) => setModelGenPrompt(e.target.value)}
              rows={3}
              placeholder="例如：一辆复古自行车，带前车筐；或：一张四人餐桌，配四把椅子"
              className="mt-1.5 w-full rounded-md border border-[var(--border)] bg-[var(--bg)] p-2.5 text-[13.5px] leading-relaxed outline-none focus:border-[var(--accent)]"
            />
            <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
              AI 会把模型拆成基础几何部件（方体 / 圆柱 / 球等）在舞台上拼出来，生成后每个部件都是可拖动、可改尺寸颜色的真实元素。
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                disabled={modelGenBusy}
                onClick={() => setModelGenOpen(false)}
                data-tip="取消：不生成，关掉这个框"
                className="min-h-[40px] rounded-md border border-[var(--border)] px-4 text-[13.5px] disabled:opacity-40"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!modelGenPrompt.trim() || modelGenBusy}
                data-tip="生成模型：让 AI 按描述把模型拆成基础几何部件，在舞台上拼出来"
                onClick={() => void runGenerateModel()}
                className="min-h-[40px] rounded-md bg-[var(--accent)] px-4 text-[13.5px] font-semibold text-[#10222a] disabled:opacity-40"
              >
                {modelGenBusy ? "AI 正在搭建模型…" : "生成模型"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 摄影机创建弹窗：视口工具条 🎥 / 空状态「创建机位」打开 */}
      {camCreate && (
        <CameraCreateDialog
          view={camCreate.view}
          preview={camCreate.preview}
          aspect={doc.aspect}
          onRenderPreview={renderCamPreview}
          onCreate={createShotFromView}
          onClose={() => setCamCreate(null)}
        />
      )}

      {/* 预设姿势弹窗（即梦式）：从动作素材库选一帧作静态姿势，或转去
          编辑姿势调关节 */}
      {poseLibElId && doc.elements.find((e) => e.id === poseLibElId) && (
        <PoseLibraryDialog
          element={doc.elements.find((e) => e.id === poseLibElId)!}
          inShot={!!selectedShot}
          onApply={(poseId, joints, rootY) => {
            applyLibraryPose(poseLibElId, poseId, joints, rootY);
            poseLibSnapshotRef.current = null;
            setPoseLibElId(null);
            showToast("已应用为静态姿势");
          }}
          onPreview={(poseId, joints, rootY) => {
            // Frame scrubbing previews on the figure live; the whole
            // scrub is one gesture, and cancelling restores the snapshot
            // taken when the dialog opened.
            updateDoc(
              (d) => {
                const t = d.elements.find((x) => x.id === poseLibElId);
                if (!t) return;
                if (joints) {
                  t.joints = JSON.parse(JSON.stringify(joints)) as Partial<Record<JointName, Vec3>>;
                }
                if (rootY !== undefined) t.poseRootY = rootY ?? undefined;
                const shot = d.shots.find((s) => s.id === selectedShotId);
                if (shot) {
                  const prev = shot.elementStates[poseLibElId];
                  shot.elementStates[poseLibElId] = {
                    position: prev?.position ?? { ...t.position },
                    rotationDeg: prev?.rotationDeg ?? { ...t.rotationDeg },
                    poseId,
                    rootY: rootY === undefined ? prev?.rootY : (rootY ?? undefined),
                  };
                } else {
                  t.poseId = poseId;
                }
              },
              { gestureKey: `poseframe-${poseLibElId}` },
            );
          }}
          onEditPose={() => {
            setPoseEditElId(poseLibElId);
            setPoseLibElId(null);
          }}
          onClose={() => {
            restorePoseSnapshot();
            setPoseLibElId(null);
          }}
        />
      )}

      {/* 编辑姿势弹窗：11 关节逐个调角度 */}
      {poseEditElId && doc.elements.find((e) => e.id === poseEditElId) && (
        <PoseEditorDialog
          element={doc.elements.find((e) => e.id === poseEditElId)!}
          updateDoc={updateDoc}
          onClose={() => setPoseEditElId(null)}
        />
      )}

      {/* 「新建节点」弹窗：选画布项目 + 节点名，确认后真的在该项目
          画布正中心新建导演台节点（stage3d 资产 + 它自己的空白场景
          行）。Esc / 点遮罩 / 取消可关；建好后可直接回到画布查看。
          只属于独立导演台（白模空间）：节点模式（ownerAssetId 非
          空）连渲染都不渲染，节点自己的导演台里没有新建节点。 */}
      {nodeDialogOpen && ownerAssetId == null && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="new-node-dialog-title"
          onClick={() => setNodeDialogOpen(false)}
        >
          <div
            className="w-full max-w-[380px] rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="new-node-dialog-title" className="text-[16px] font-semibold">
              新建节点
            </h2>
            {nodeCreated ? (
              <>
                <p className="mt-3 text-[13.5px] leading-relaxed text-[var(--dim)]">
                  {nodeCreated.contentError
                    ? `已在《${nodeCreated.projectTitle}》画布正中心新建导演台节点「${nodeCreated.title}」，但当前场景的内容写入失败：${nodeCreated.contentError}。节点本身能正常打开使用。`
                    : `已在《${nodeCreated.projectTitle}》画布正中心新建导演台节点「${nodeCreated.title}」，当前场景的人物站位、道具、机位和灯光都写进这个节点了。回到画布点它，就能再进导演台。`}
                </p>
                <div className="mt-5 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setNodeDialogOpen(false)}
                    data-tip="留在导演台：关掉这个框，继续在导演台里摆"
                    className="min-h-[34px] rounded-md border border-[var(--border)] px-4 text-[13px] text-[var(--text)] transition-colors hover:text-[var(--accent)]"
                  >
                    留在导演台
                  </button>
                  <button
                    type="button"
                    data-tip="回到画布查看：回主画布，看刚建好的导演台节点"
                    onClick={() => {
                      setNodeDialogOpen(false);
                      onExitDesk();
                    }}
                    className="min-h-[34px] rounded-md bg-[var(--accent)] px-4 text-[13px] font-semibold text-[#10222a] transition-opacity hover:opacity-90"
                  >
                    回到画布查看
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
                  把当前场景「{doc.name}」新建为画布上的导演台节点，落在所选项目画布的正中心；刚刚摆好的人物站位、道具、机位和灯光会一起写进这个节点。
                </p>
                <label className="mt-4 block text-[12.5px] text-[var(--dim)]" htmlFor="new-node-project">
                  画布项目
                </label>
                {canvasProjectsQuery.isPending ? (
                  <p className="mt-1.5 text-[13px] text-[var(--dim)]">项目加载中…</p>
                ) : nodeProjects.length === 0 ? (
                  <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--dim)]">
                    还没有可用的画布项目。先回画布建一个项目，再回来新建节点。
                  </p>
                ) : (
                  <select
                    id="new-node-project"
                    value={effectiveNodeProjectId ?? ""}
                    onChange={(e) => setNodeProjectId(Number(e.target.value))}
                    className="mt-1.5 min-h-[36px] w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-2.5 text-[13.5px] text-[var(--text)]"
                  >
                    {nodeProjects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                )}
                <label className="mt-4 block text-[12.5px] text-[var(--dim)]" htmlFor="new-node-name">
                  节点名称
                </label>
                <input
                  id="new-node-name"
                  value={nodeName}
                  onChange={(e) => setNodeName(e.target.value)}
                  maxLength={200}
                  className="mt-1.5 min-h-[36px] w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-2.5 text-[13.5px] text-[var(--text)]"
                />
                {nodeError && (
                  <p className="mt-3 text-[13px] leading-relaxed text-[#e08a8a]">{nodeError}</p>
                )}
                <div className="mt-5 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setNodeDialogOpen(false)}
                    data-tip="取消：不新建节点，关掉这个框"
                    className="min-h-[34px] rounded-md border border-[var(--border)] px-4 text-[13px] text-[var(--text)] transition-colors hover:text-[var(--accent)]"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={createNodeMut.isPending || effectiveNodeProjectId == null}
                    data-tip="新建节点：把当前场景建成所选项目画布正中心的导演台节点"
                    onClick={() => createNodeMut.mutate()}
                    className="min-h-[34px] rounded-md bg-[var(--accent)] px-4 text-[13px] font-semibold text-[#10222a] transition-opacity hover:opacity-90 disabled:opacity-40"
                  >
                    {createNodeMut.isPending ? "新建中…" : "新建节点"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* 视频覆盖确认框（节点模式）：节点上已有导出视频时再导出，
          先问作者（作者 2026-11-18 定「导出视频会覆盖上个视频，
          是否导出」），确认才开始录制覆盖，取消就什么都不做。 */}
      {overwriteOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 px-4" role="dialog" aria-modal="true" aria-label="导出视频覆盖确认">
          <div className="w-full max-w-sm rounded-xl bg-[var(--surface)] p-5 shadow-2xl ring-1 ring-[var(--border)]">
            <p className="text-[15px] font-semibold leading-relaxed text-[var(--text)]">
              导出视频会覆盖上个视频，是否导出？
            </p>
            <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
              这个导演台节点上已经有一个导出的视频。确认后开始录制，录完的新视频会替换节点上原来的那个视频。
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setOverwriteOpen(false)}
                className="min-h-[38px] rounded-md border border-[var(--border)] px-4 text-[13.5px] text-[var(--text)] transition-colors hover:text-[var(--accent)]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  setOverwriteOpen(false);
                  startRecording();
                }}
                className="min-h-[38px] rounded-md bg-[var(--accent)] px-4 text-[13.5px] font-semibold text-[#10222a] transition-opacity hover:opacity-90"
              >
                确认导出
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 截图已满选择框（节点模式）：节点上已有 3 张截图时再截图，
          让作者选覆盖哪一张、或取消（作者 2026-11-18 定）。 */}
      {shotChoice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 px-4" role="dialog" aria-modal="true" aria-label="截图已满，选择覆盖哪一张">
          <div className="w-full max-w-md rounded-xl bg-[var(--surface)] p-5 shadow-2xl ring-1 ring-[var(--border)]">
            <p className="text-[15px] font-semibold leading-relaxed text-[var(--text)]">
              该主体导演台节点已经有三个截图，是否继续截图，将会覆盖其中一个
            </p>
            <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
              点下面任意一张的「覆盖这张」，新截图就替换它；不想截了就点取消。
            </p>
            <div className="mt-3 flex gap-2">
              {shotChoice.urls.map((u, i) => (
                <div key={u} className="min-w-0 flex-1">
                  <img src={u} alt={`导演台节点上的截图 ${i + 1}`} className="h-20 w-full rounded-md object-cover ring-1 ring-[var(--border)]" />
                  <button
                    type="button"
                    aria-label={`覆盖截图 ${i + 1}：用新截图替换这一张`}
                    disabled={snapUploading}
                    onClick={() => confirmShotOverwrite(i)}
                    className="mt-1.5 min-h-[34px] w-full rounded-md border border-[var(--accent)] px-2 text-[12.5px] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent)] hover:text-[#10222a] disabled:opacity-50"
                  >
                    覆盖这张
                  </button>
                </div>
              ))}
            </div>
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={() => setShotChoice(null)}
                className="min-h-[38px] rounded-md border border-[var(--border)] px-4 text-[13.5px] text-[var(--text)] transition-colors hover:text-[var(--accent)]"
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 录好的预演视频下载条：常驻屏幕底部中央，直到作者点关闭。
          以前下载链接只藏在右栏顶部的小按钮排里（右栏收起就没了），
          提示却说「点下方链接下载」，作者找不到——这里就是那个
          「下方链接」，录完立刻出现、一直留着。只在独立导演台
          （白模，下载到本机）出现：videoUrl 只在那条路上赋值，
          节点模式导出是落回画布、永不赋值。 */}
      {videoUrl && (
        <div className="fixed inset-x-0 bottom-16 z-40 mx-auto flex w-fit max-w-[92vw] items-center gap-3 rounded-lg bg-[var(--surface-alt)] px-4 py-2.5 shadow-xl ring-1 ring-[var(--accent)]" role="region" aria-label="预演视频下载">
          <span className="text-[13.5px] text-[var(--text)]">预演视频已录好</span>
          <a
            href={videoUrl}
            download={`${doc.name}-预演.webm`}
            className="flex min-h-[36px] items-center rounded-md bg-[var(--accent)] px-4 text-[13.5px] font-semibold text-[#10222a] transition-opacity hover:opacity-90"
          >
            ⬇ 下载视频（WebM）
          </a>
          <button
            type="button"
            aria-label="关闭下载提示"
            onClick={() => setVideoUrl(null)}
            className="flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md text-[15px] text-[var(--dim)] transition-colors hover:text-[var(--text)]"
          >
            ✕
          </button>
        </div>
      )}

      {toast && (
        <div className="fixed inset-x-0 bottom-5 z-40 mx-auto w-fit max-w-[92vw] rounded-lg bg-[var(--surface-alt)] px-4 py-2.5 text-[13.5px] text-[var(--text)] shadow-xl ring-1 ring-[var(--border)]" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}

/** Key cap used by the 「导演视角操作」 key-map dialog (Jimeng-style). */
function KeyCap({ children }: { children: string }) {
  return (
    <span className="flex h-[46px] w-[46px] items-center justify-center rounded-md border border-[var(--border)] border-b-[3px] bg-[var(--surface-alt)] font-mono text-[15px] font-semibold">
      {children}
    </span>
  );
}

function UtilBtn({ label, kbd, onClick, disabled, tip }: { label: string; kbd?: string; onClick: () => void; disabled?: boolean; tip?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      data-tip={tip ?? label}
      className="flex min-h-[32px] items-center rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-2.5 text-[12.5px] text-[var(--dim)] transition-colors hover:text-[var(--text)] disabled:opacity-40"
    >
      {label}
      {kbd && <kbd className="ml-1.5">{kbd}</kbd>}
    </button>
  );
}

// ===========================================================================
// Model library (updream-style free geometry library)
// ===========================================================================

interface ModelItem {
  kind: DirectorElement["kind"];
  name: string;
  sub: string;
  cat: string;
  tris: string;
  scale: [number, number, number];
  color: string;
  y?: number;
  propKey?: string;
  glyph: string;
}

const MODEL_CATEGORIES = [
  "全部", "通用几何体", "家具", "建筑结构", "城市景观", "车辆交通", "常用道具", "自然元素",
] as const;

const GEO_WHITE = "#ccd0d6";
const MODEL_ITEMS: ModelItem[] = [
  // 通用几何体 — the ten free primitives from the updream library
  { kind: "plane", name: "平面", sub: "平面", cat: "通用几何体", tris: "12 tris", scale: [2.2, 1, 2.2], color: GEO_WHITE, propKey: "平面", glyph: "plane" },
  { kind: "box", name: "方体", sub: "方体", cat: "通用几何体", tris: "12 tris", scale: [1, 1, 1], color: GEO_WHITE, propKey: "方体", glyph: "box" },
  { kind: "sphere", name: "球体", sub: "球体", cat: "通用几何体", tris: "80 tris", scale: [1, 1, 1], color: GEO_WHITE, propKey: "球", glyph: "sphere" },
  { kind: "column", name: "圆柱", sub: "圆柱体", cat: "通用几何体", tris: "60 tris", scale: [1, 1, 1], color: GEO_WHITE, propKey: "圆柱", glyph: "column" },
  { kind: "cone", name: "圆锥", sub: "圆锥体", cat: "通用几何体", tris: "22 tris", scale: [1, 1, 1], color: GEO_WHITE, propKey: "圆锥", glyph: "cone" },
  { kind: "torus", name: "圆环", sub: "圆环体", cat: "通用几何体", tris: "256 tris", scale: [1, 1, 1], color: GEO_WHITE, propKey: "圆环", glyph: "torus" },
  { kind: "pyramid", name: "四棱锥", sub: "棱锥体", cat: "通用几何体", tris: "6 tris", scale: [1, 1, 1], color: GEO_WHITE, propKey: "四棱锥", glyph: "pyramid" },
  { kind: "wedge", name: "楔形体", sub: "棱柱体", cat: "通用几何体", tris: "8 tris", scale: [1, 1, 1], color: GEO_WHITE, propKey: "楔形", glyph: "wedge" },
  { kind: "frustum", name: "圆台", sub: "圆柱体", cat: "通用几何体", tris: "60 tris", scale: [1, 1, 1], color: GEO_WHITE, propKey: "圆台", glyph: "frustum" },
  { kind: "capsule", name: "胶囊体", sub: "胶囊体", cat: "通用几何体", tris: "220 tris", scale: [1, 1, 1], color: GEO_WHITE, propKey: "胶囊", glyph: "capsule" },
  // 家具 — the café set pieces
  { kind: "table", name: "圆桌", sub: "家具", cat: "家具", tris: "—", scale: [1, 1, 1], color: "#6b4e30", propKey: "桌", glyph: "table" },
  { kind: "chair", name: "椅子", sub: "家具", cat: "家具", tris: "—", scale: [1, 1, 1], color: "#54402a", propKey: "椅", glyph: "chair" },
  { kind: "bar", name: "吧台", sub: "家具", cat: "家具", tris: "—", scale: [1, 1, 1], color: "#5d4128", propKey: "吧台", glyph: "bar" },
  { kind: "lamp", name: "吊灯", sub: "家具", cat: "家具", tris: "—", scale: [1, 1, 1], color: "#ffb46b", y: 2.6, propKey: "灯", glyph: "lamp" },
  // 建筑结构
  { kind: "wall", name: "墙体", sub: "建筑", cat: "建筑结构", tris: "—", scale: [2.6, 3, 0.18], color: "#3d434f", propKey: "墙", glyph: "wall" },
  { kind: "window", name: "落地窗", sub: "建筑", cat: "建筑结构", tris: "—", scale: [2.6, 2.8, 0.06], color: "#8fb4cc", propKey: "窗", glyph: "window" },
  { kind: "plane", name: "地台", sub: "建筑", cat: "建筑结构", tris: "—", scale: [3.4, 1, 2.6], color: "#4a4e57", glyph: "plane" },
  { kind: "arch", name: "拱门", sub: "建筑", cat: "建筑结构", tris: "—", scale: [2.2, 2.2, 0.35], color: "#7a7d78", glyph: "arch" },
  { kind: "stairs", name: "楼梯", sub: "建筑", cat: "建筑结构", tris: "—", scale: [1.8, 1.5, 3], color: "#7a7d78", glyph: "stairs" },
  { kind: "roof", name: "双坡屋顶", sub: "建筑", cat: "建筑结构", tris: "—", scale: [4.6, 1.3, 3.6], color: "#8a4a3a", y: 2.6, glyph: "roof" },
  { kind: "fence", name: "围栏", sub: "建筑", cat: "建筑结构", tris: "—", scale: [3, 1, 0.1], color: "#6e5844", glyph: "fence" },
  // 城市景观
  { kind: "box", name: "高楼", sub: "城市", cat: "城市景观", tris: "—", scale: [1.6, 6, 1.6], color: "#565d68", glyph: "tower" },
  { kind: "lamp", name: "路灯", sub: "城市", cat: "城市景观", tris: "—", scale: [1, 1, 1], color: "#ffd9a0", y: 2.6, glyph: "lamp" },
  { kind: "column", name: "立柱", sub: "城市", cat: "城市景观", tris: "—", scale: [0.5, 3, 0.5], color: "#7a8087", glyph: "column" },
  // 常用道具
  { kind: "box", name: "道具箱", sub: "道具", cat: "常用道具", tris: "—", scale: [0.8, 0.8, 0.8], color: "#8a6f4d", glyph: "box" },
  { kind: "sphere", name: "圆球道具", sub: "道具", cat: "常用道具", tris: "—", scale: [0.6, 0.6, 0.6], color: "#b0563f", glyph: "sphere" },
  { kind: "torus", name: "圆环道具", sub: "道具", cat: "常用道具", tris: "—", scale: [0.8, 0.8, 0.8], color: "#c2a15c", glyph: "torus" },
  // 自然元素
  { kind: "cylinder", name: "绿植柱", sub: "自然", cat: "自然元素", tris: "—", scale: [0.6, 1.2, 0.6], color: "#3f5a3a", glyph: "plant" },
  { kind: "sphere", name: "灌木球", sub: "自然", cat: "自然元素", tris: "—", scale: [0.9, 0.75, 0.9], color: "#46603e", glyph: "sphere" },
  { kind: "cone", name: "松树", sub: "自然", cat: "自然元素", tris: "—", scale: [1.1, 2.2, 1.1], color: "#39543a", glyph: "cone" },
  { kind: "tree", name: "大树", sub: "自然", cat: "自然元素", tris: "—", scale: [2.2, 3.2, 2.2], color: "#3f5a3a", glyph: "tree" },
  { kind: "bush", name: "灌木丛", sub: "自然", cat: "自然元素", tris: "—", scale: [1.4, 0.7, 1.1], color: "#46603e", glyph: "bush" },
];

/** Tiny line-art glyphs for the model-library cards. */
function GlyphSvg({ glyph }: { glyph: string }) {
  const s = { fill: "#d8dbe0", stroke: "#d8dbe0", strokeWidth: 1.6, strokeLinejoin: "round" as const };
  const common = "h-14 w-14";
  switch (glyph) {
    case "plane":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><polygon points="8,30 24,20 42,26 26,37" fill="#d8dbe0" opacity="0.9" /></svg>);
    case "sphere":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><circle cx="24" cy="24" r="13" fill="#d8dbe0" /><ellipse cx="24" cy="24" rx="13" ry="5" fill="none" stroke="#24262c" strokeWidth="1" opacity="0.35" /></svg>);
    case "column":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><path d="M14 14 a10 3.4 0 0 1 20 0 v18 a10 3.4 0 0 1 -20 0 z" fill="#d8dbe0" /><ellipse cx="24" cy="14" rx="10" ry="3.4" fill="#eef0f2" /></svg>);
    case "cone":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><polygon points="24,9 36,36 12,36" fill="#d8dbe0" /><ellipse cx="24" cy="36" rx="12" ry="3" fill="#b9bdc4" /></svg>);
    case "torus":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><circle cx="24" cy="24" r="13" fill="none" stroke="#d8dbe0" strokeWidth="7" /></svg>);
    case "pyramid":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><polygon points="24,10 40,36 8,36" fill="#d8dbe0" /><polyline points="24,10 24,36" stroke="#24262c" strokeWidth="1" opacity="0.3" fill="none" /></svg>);
    case "wedge":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><polygon points="10,36 38,36 10,14" fill="#d8dbe0" /></svg>);
    case "frustum":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><path d="M17 13 h14 l4 23 h-22 z" fill="#d8dbe0" /><ellipse cx="24" cy="13" rx="7" ry="2.4" fill="#eef0f2" /></svg>);
    case "capsule":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><rect x="17" y="9" width="14" height="30" rx="7" fill="#d8dbe0" /></svg>);
    case "table":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><ellipse cx="24" cy="15" rx="15" ry="4.5" fill="#d8dbe0" /><line x1="24" y1="19" x2="24" y2="36" {...s} fill="none" /><line x1="15" y1="38" x2="33" y2="38" {...s} fill="none" /></svg>);
    case "chair":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><path d="M16 8 v16 h17 M16 24 v14 M33 24 v14 M16 31 h17" stroke="#d8dbe0" strokeWidth="3" fill="none" strokeLinecap="round" /></svg>);
    case "bar":
    case "tower":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><rect x={glyph === "tower" ? 16 : 9} y={glyph === "tower" ? 6 : 16} width={glyph === "tower" ? 16 : 30} height={glyph === "tower" ? 36 : 20} fill="#d8dbe0" /></svg>);
    case "lamp":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><line x1="24" y1="4" x2="24" y2="16" {...s} fill="none" /><polygon points="14,28 34,28 27,15 21,15" fill="#d8dbe0" /><circle cx="24" cy="31" r="3.4" fill="#ffd9a0" /></svg>);
    case "wall":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><rect x="7" y="12" width="34" height="24" fill="#d8dbe0" /></svg>);
    case "window":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><rect x="11" y="7" width="26" height="34" fill="none" stroke="#d8dbe0" strokeWidth="2.4" /><line x1="24" y1="7" x2="24" y2="41" {...s} fill="none" /><line x1="11" y1="24" x2="37" y2="24" {...s} fill="none" /></svg>);
    case "plant":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><path d="M17 26 h14 l-2 14 h-10 z" fill="#d8dbe0" /><circle cx="24" cy="17" r="10" fill="#8fae7a" /></svg>);
    case "tree":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><line x1="24" y1="26" x2="24" y2="42" stroke="#d8dbe0" strokeWidth="3.4" /><circle cx="24" cy="16" r="10" fill="#8fae7a" /><circle cx="15" cy="21" r="6.5" fill="#8fae7a" /><circle cx="33" cy="21" r="6.5" fill="#8fae7a" /></svg>);
    case "bush":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><circle cx="17" cy="30" r="8" fill="#8fae7a" /><circle cx="30" cy="28" r="10" fill="#8fae7a" /><circle cx="24" cy="34" r="8" fill="#8fae7a" /></svg>);
    case "arch":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><path d="M12 42 V22 a12 12 0 0 1 24 0 V42 h-6 V22 a6 6 0 0 0 -12 0 V42 z" fill="#d8dbe0" /></svg>);
    case "stairs":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><path d="M6 42 h9 v-8 h9 v-8 h9 v-8 h9 V42 z" fill="#d8dbe0" /></svg>);
    case "roof":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><path d="M24 10 L42 28 H35 L24 17 L13 28 H6 z" fill="#d8dbe0" /></svg>);
    case "fence":
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><path d="M10 14 h4 v22 h-4 z M22 14 h4 v22 h-4 z M34 14 h4 v22 h-4 z" fill="#d8dbe0" /><rect x="7" y="19" width="34" height="3" fill="#d8dbe0" /><rect x="7" y="28" width="34" height="3" fill="#d8dbe0" /></svg>);
    default:
      return (<svg viewBox="0 0 48 48" className={common} aria-hidden="true"><polygon points="24,8 40,17 40,33 24,42 8,33 8,17" fill="#d8dbe0" /><polyline points="8,17 24,25 40,17 M24,25 24,42" stroke="#24262c" strokeWidth="1" opacity="0.3" fill="none" /></svg>);
  }
}

function ModelLibraryDialog({
  count, onAdd, onTextGen, onImportFile, onClose,
}: {
  count: number;
  onAdd: (item: ModelItem) => void;
  onTextGen: () => void;
  onImportFile: (file: File) => void;
  onClose: () => void;
}) {
  const [cat, setCat] = useState<string>("全部");
  const items = MODEL_ITEMS.filter((it) => cat === "全部" || it.cat === cat);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="model-lib-title"
      onClick={onClose}
    >
      <div
        className="flex max-h-[88dvh] w-full max-w-[720px] flex-col rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-baseline gap-3">
          <h2 id="model-lib-title" className="text-[18px] font-semibold">
            模型库
          </h2>
          <span className="text-[12.5px] text-[var(--dim)]">
            模型使用免费 · 场景物件 {count}/200
          </span>
          <button
            type="button"
            aria-label="关闭模型库"
            data-tip="关闭：关掉模型库"
            onClick={onClose}
            className="ml-auto flex h-9 w-9 items-center justify-center rounded-md text-[16px] text-[var(--dim)] hover:bg-[var(--surface-alt)]"
          >
            ✕
          </button>
        </div>
        <div className="mt-3.5 flex flex-wrap gap-1.5" role="group" aria-label="模型分类">
          {MODEL_CATEGORIES.map((c) => (
            <button
              key={c}
              type="button"
              aria-pressed={cat === c}
              data-tip={`模型分类：看「${c}」这一类的模型`}
              onClick={() => setCat(c)}
              className={`min-h-[32px] rounded-md border px-3 text-[12.5px] ${
                cat === c
                  ? "border-[var(--accent)] bg-[var(--accent)] font-semibold text-white"
                  : "border-[var(--border)] text-[var(--dim)]"
              }`}
            >
              {c}
            </button>
          ))}
        </div>
        <div className="mt-4 min-h-0 flex-1 overflow-y-auto">
          {items.length === 0 ? (
            <p className="py-10 text-center text-[13.5px] text-[var(--dim)]">
              该分类暂无可用模型，试试「通用几何体」。
            </p>
          ) : (
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4">
              {items.map((it, i) => (
                <button
                  key={`${it.cat}-${it.name}-${i}`}
                  type="button"
                  onClick={() => onAdd(it)}
                  data-tip={`放入场景：把「${it.name}」放到场景中央并选中，接着拖动摆位`}
                  aria-label={`把${it.name}放入场景`}
                  className="rounded-lg border border-[var(--border)] bg-[var(--bg)] p-3 text-left transition hover:border-[var(--accent)]"
                >
                  <span className="flex h-[76px] items-center justify-center rounded-md bg-[#101114]">
                    <GlyphSvg glyph={it.glyph} />
                  </span>
                  <span className="mt-2 block text-[14px] font-medium">{it.name}</span>
                  <span className="mt-0.5 flex justify-between text-[11.5px] text-[var(--dim)]">
                    <span>{it.sub}</span>
                    <span className="font-mono">{it.tris}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onTextGen}
            data-tip="文本生成模型：写一句话，让 AI 生成一个模型放进舞台"
            className="min-h-[38px] rounded-md bg-[var(--accent)] px-3.5 text-[13px] font-semibold text-[#10222a]"
          >
            ✨ 文本生成模型
          </button>
          <label className="inline-flex min-h-[38px] cursor-pointer items-center rounded-md border border-[var(--border)] px-3.5 text-[13px] hover:border-[var(--accent)]">
            导入模型文件
            <input
              type="file"
              accept=".json,application/json"
              aria-label="导入模型文件"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) onImportFile(f);
              }}
            />
          </label>
          <span className="text-[12px] text-[var(--dim)]">库里没有的，写一句话生成，或导入 JSON 模型文件。</span>
        </div>
        <p className="mt-3 text-[12px] text-[var(--dim)]">
          点任意模型即放入场景中央并选中，拖动摆位；尺寸与颜色可在「场景」面板里调。
        </p>
      </div>
    </div>
  );
}

// ===========================================================================
// Camera creation (updream-style: create a shot from the director view)
// ===========================================================================

const CAMERA_BODIES = ["数字电影机", "胶片电影机", "高速摄影机"];
const LENS_SERIES = ["定焦镜头", "变焦镜头", "广角镜头"];
const FOCALS = [
  { mm: 24, label: "广角" },
  { mm: 35, label: "人文" },
  { mm: 50, label: "标准" },
  { mm: 85, label: "人像" },
  { mm: 135, label: "长焦" },
] as const;
const APERTURES = [
  { v: "f/1.4", label: "浅景深" },
  { v: "f/2.8", label: "标准景深" },
  { v: "f/5.6", label: "较深景深" },
  { v: "f/8", label: "深景深" },
] as const;
/** 画幅设置：画面形状（横屏 / 竖屏），与顶部画幅切换是同一个场景级
    设置。焦距的视场角一律按全画幅（传感器高 24mm）换算，画幅只改
    画面横竖形状、不改焦距口径——与舞台里机位视角的渲染口径一致
    （shotCam 的 aspect 取场景画幅、fov 是竖直视场角）。 */
const FRAME_ASPECTS = [
  { name: "16:9", desc: "横屏", ratio: 16 / 9 },
  { name: "9:16", desc: "竖屏", ratio: 9 / 16 },
] as const;
const FULL_FRAME_SENSOR_H = 24;

/** Vertical FOV (degrees) for a focal length on a sensor of height h mm. */
function vfovFor(focalMm: number, sensorH: number): number {
  return Math.round((2 * Math.atan(sensorH / 2 / focalMm) * 180) / Math.PI * 10) / 10;
}

function Stepper({
  label, value, sub, onPrev, onNext,
}: {
  label: string;
  value: string;
  sub?: string;
  onPrev: () => void;
  onNext: () => void;
}) {
  return (
    <div className="rounded-lg bg-[var(--surface-alt)] px-3 py-2.5 text-center">
      <span className="block text-[12px] text-[var(--dim)]">{label}</span>
      <span className="mt-0.5 flex items-center justify-between">
        <button
          type="button"
          aria-label={`${label}上一个`}
          data-tip={`${label}：往前换一个`}
          onClick={onPrev}
          className="flex h-8 w-8 items-center justify-center rounded-md text-[16px] text-[var(--dim)] hover:bg-[var(--surface)]"
        >
          ‹
        </button>
        <span className="text-[16px] font-semibold">{value}</span>
        <button
          type="button"
          aria-label={`${label}下一个`}
          data-tip={`${label}：往后换一个`}
          onClick={onNext}
          className="flex h-8 w-8 items-center justify-center rounded-md text-[16px] text-[var(--dim)] hover:bg-[var(--surface)]"
        >
          ›
        </button>
      </span>
      {sub && <span className="block text-[11.5px] text-[var(--dim)]">{sub}</span>}
    </div>
  );
}

function CameraCreateDialog({
  view, preview, aspect, onRenderPreview, onCreate, onClose,
}: {
  view: { position: Vec3; target: Vec3; fov: number };
  preview: string | null;
  /** The scene's current frame aspect; the dialog's 画幅设置 starts
      here and the chosen value is handed back on create. */
  aspect: "16:9" | "9:16";
  /** Live offscreen render of the camera being dialed in (see
      StageHandle.renderCameraPreview); null keeps the previous frame. */
  onRenderPreview: (cam: CamState, rollDeg: number, aspectRatio: number) => string | null;
  /** `opts.move` （添加运镜） applies that camera-move preset to the
      new shot; `opts.thenDraw` creates the shot and immediately
      enters point-by-point drawing of its camera position path or
      look-at path. */
  onCreate: (
    cam: CamState,
    nameSuffix: string,
    notes: string,
    frameAspect: "16:9" | "9:16",
    opts?: { move?: string; thenDraw?: "position" | "target" },
  ) => void;
  onClose: () => void;
}) {
  const [bodyIdx, setBodyIdx] = useState(0);
  const [lensIdx, setLensIdx] = useState(0);
  const [focalIdx, setFocalIdx] = useState(2); // 50mm
  const [apIdx, setApIdx] = useState(1); // f/2.8
  const [moveId, setMoveId] = useState("static");
  const [aspectIdx, setAspectIdx] = useState(() => (aspect === "9:16" ? 1 : 0));
  const dir0 = {
    x: view.target.x - view.position.x,
    y: view.target.y - view.position.y,
    z: view.target.z - view.position.z,
  };
  const dist = Math.max(Math.hypot(dir0.x, dir0.y, dir0.z), 0.5);
  const [yaw, setYaw] = useState(() =>
    Math.round((Math.atan2(dir0.x, dir0.z) * 180) / Math.PI),
  );
  const [pitch, setPitch] = useState(() =>
    Math.round((Math.asin(dir0.y / dist) * 180) / Math.PI),
  );
  const [roll, setRoll] = useState(0);

  const focal = FOCALS[focalIdx]!;
  const frameAspect = FRAME_ASPECTS[aspectIdx]!;
  const aperture = APERTURES[apIdx]!;
  const vfov = vfovFor(focal.mm, FULL_FRAME_SENSOR_H);
  const cyc = (i: number, n: number, d: number) => (i + d + n) % n;

  // The camera the current settings describe: position stays at the
  // director view, 水平 / 俯仰 retarget it at the same distance, 焦距
  // sets the FOV （画幅只改画面形状，不进这个计算）。Both the live
  // preview and 创建 use this one computation, so what the preview
  // shows is exactly what gets created.
  const cam = useMemo<CamState>(() => {
    const yr = (yaw * Math.PI) / 180;
    const pr = (pitch * Math.PI) / 180;
    const dir = {
      x: Math.sin(yr) * Math.cos(pr),
      y: Math.sin(pr),
      z: Math.cos(yr) * Math.cos(pr),
    };
    return {
      position: { ...view.position },
      target: {
        x: Math.round((view.position.x + dir.x * dist) * 100) / 100,
        y: Math.round((view.position.y + dir.y * dist) * 100) / 100,
        z: Math.round((view.position.z + dir.z * dist) * 100) / 100,
      },
      fov: vfov,
    };
  }, [yaw, pitch, vfov, view, dist]);

  // Live preview: starts as the opening screenshot, then re-renders
  // offscreen whenever the dialed-in camera (or 横滚 / 画幅） changes —
  // one render per animation frame at most, so dragging a slider
  // streams frames instead of queueing a render per input event.
  const [livePreview, setLivePreview] = useState<string | null>(preview);
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      const url = onRenderPreview(cam, roll, frameAspect.ratio);
      if (url) setLivePreview(url);
    });
    return () => cancelAnimationFrame(raf);
  }, [cam, roll, frameAspect, onRenderPreview]);

  const create = (thenDraw?: "position" | "target") => {
    const moveLabel = CAMERA_MOVES.find((m) => m.id === moveId)?.label;
    const notes =
      `${CAMERA_BODIES[bodyIdx]} · ${LENS_SERIES[lensIdx]} · ${focal.mm}mm · ` +
      `${aperture.v} · 画幅 ${frameAspect.name} · 横滚 ${roll}°` +
      (moveId !== "static" && moveLabel ? ` · 运镜 ${moveLabel}` : "");
    onCreate(cam, `${focal.mm}mm ${CAMERA_BODIES[bodyIdx]}`, notes, frameAspect.name, {
      move: moveId === "static" ? undefined : moveId,
      thenDraw,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cam-create-title"
      onClick={onClose}
    >
      <div
        className="max-h-[88dvh] w-full max-w-[880px] overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-2xl sm:p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 id="cam-create-title" className="text-[18px] font-semibold">
            摄影机创建
          </h2>
          <button
            type="button"
            aria-label="关闭摄影机创建"
            data-tip="关闭：不创建机位，关掉这个框"
            onClick={onClose}
            className="flex h-9 w-9 items-center justify-center rounded-md text-[16px] text-[var(--dim)] hover:bg-[var(--surface-alt)]"
          >
            ✕
          </button>
        </div>

        <div className="mt-4 grid gap-5 md:grid-cols-[240px_1fr_1fr]">
          {/* preview */}
          <div>
            {livePreview ? (
              <img
                src={livePreview}
                alt="新机位实时预览"
                style={{ aspectRatio: `${frameAspect.ratio}` }}
                className={`rounded-lg border border-[var(--border)] object-cover ${
                  frameAspect.ratio >= 1 ? "w-full" : "mx-auto max-h-[340px]"
                }`}
              />
            ) : (
              <div
                style={{ aspectRatio: `${frameAspect.ratio}` }}
                className={`flex items-center justify-center rounded-lg border border-[var(--border)] bg-[#101114] text-[13px] text-[var(--dim)] ${
                  frameAspect.ratio >= 1 ? "w-full" : "mx-auto max-h-[340px]"
                }`}
              >
                预览不可用
              </div>
            )}
            <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
              预览实时跟随右侧的水平 / 俯仰 / 横滚与焦距、画幅变化，所见就是新机位调完后的视角。
            </p>
          </div>

          {/* 机位属性 */}
          <div>
            <h3 className="text-[14.5px] font-semibold">机位属性</h3>
            <div className="mt-2.5 grid grid-cols-2 gap-2">
              <Stepper
                label="摄影机"
                value={CAMERA_BODIES[bodyIdx]!}
                onPrev={() => setBodyIdx((i) => cyc(i, CAMERA_BODIES.length, -1))}
                onNext={() => setBodyIdx((i) => cyc(i, CAMERA_BODIES.length, 1))}
              />
              <Stepper
                label="镜头系列"
                value={LENS_SERIES[lensIdx]!}
                onPrev={() => setLensIdx((i) => cyc(i, LENS_SERIES.length, -1))}
                onNext={() => setLensIdx((i) => cyc(i, LENS_SERIES.length, 1))}
              />
              <Stepper
                label="焦距"
                value={`${focal.mm}mm`}
                sub={`${focal.label} · ${vfov.toFixed(1)}°`}
                onPrev={() => setFocalIdx((i) => cyc(i, FOCALS.length, -1))}
                onNext={() => setFocalIdx((i) => cyc(i, FOCALS.length, 1))}
              />
              <Stepper
                label="光圈"
                value={aperture.v}
                sub={aperture.label}
                onPrev={() => setApIdx((i) => cyc(i, APERTURES.length, -1))}
                onNext={() => setApIdx((i) => cyc(i, APERTURES.length, 1))}
              />
            </div>
            <label className="mt-3 block">
              <span className="mb-1 block text-[13px] text-[var(--dim)]">画幅设置</span>
              <select
                aria-label="画幅设置"
                value={aspectIdx}
                onChange={(e) => setAspectIdx(Number(e.target.value))}
                className="min-h-[40px] w-full rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-3 text-[14px]"
              >
                {FRAME_ASPECTS.map((f, i) => (
                  <option key={f.name} value={i}>
                    {f.name}（{f.desc}）
                  </option>
                ))}
              </select>
            </label>
            <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
              机型 / 镜头系列 / 光圈 / 横滚会记进新镜头的备注；焦距换算出的视场角（FOV {vfov.toFixed(1)}°）真实写入机位；画幅决定画面是横屏还是竖屏，创建时会设为本场画幅（与顶部画幅切换是同一个设置），左侧预览会立刻按这个形状显示。
            </p>
          </div>

          {/* 位置信息 */}
          <div>
            <h3 className="text-[14.5px] font-semibold">位置信息</h3>
            <p className="mt-2.5 flex justify-between text-[13px]">
              <span className="text-[var(--dim)]">当前导演视角</span>
              <span className="font-mono tabular-nums">
                {view.position.x.toFixed(1)} / {view.position.y.toFixed(1)} / {view.position.z.toFixed(1)}
              </span>
            </p>
            <div className="mt-3 space-y-3">
              <Slider label="水平" value={yaw} min={-180} max={180} step={1} unit="°" onCommit={setYaw} />
              <Slider label="俯仰" value={pitch} min={-60} max={60} step={1} unit="°" onCommit={setPitch} />
              <Slider label="横滚" value={roll} min={-45} max={45} step={1} unit="°" onCommit={setRoll} />
            </div>
            <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
              水平 / 俯仰按当前视线方向初始化，拖动会改新机位的朝向、左侧预览同步跟着变；机位位置取当前导演视角坐标。
            </p>
          </div>
        </div>

        {/* 运镜与轨迹 (owner 2026-11-18): pick a camera move for the
            new shot, or create it and draw its routes point by point. */}
        <div className="mt-6 border-t border-[var(--border)] pt-4">
          <h3 className="text-[14.5px] font-semibold">运镜与轨迹</h3>
          <div className="mt-2.5 flex flex-wrap items-end gap-2.5">
            <label className="block min-w-[180px] flex-1 sm:flex-none">
              <span className="mb-1 block text-[13px] text-[var(--dim)]">添加运镜</span>
              <select
                aria-label="添加运镜"
                value={moveId}
                onChange={(e) => setMoveId(e.target.value)}
                className="min-h-[40px] w-full rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-3 text-[14px]"
              >
                {CAMERA_MOVES.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}（{m.id}）</option>
                ))}
              </select>
            </label>
            <button
              type="button"
              onClick={() => create("position")}
              data-tip="绘制摄像机路径：先按当前设置创建机位，然后在地面上逐个点击放点，点与点连成机位要走的轨迹"
              className="min-h-[40px] rounded-md bg-[var(--surface-alt)] px-4 text-[14px]"
            >
              ⌖ 绘制摄像机路径
            </button>
            <button
              type="button"
              onClick={() => create("target")}
              data-tip="绘制注视点轨迹：先按当前设置创建机位，然后在地面上逐个点击放点，机位一路看向这条轨迹（沿人物路线点，就能跟着人物走）"
              className="min-h-[40px] rounded-md bg-[var(--surface-alt)] px-4 text-[14px]"
            >
              ◎ 绘制注视点轨迹
            </button>
          </div>
          <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
            运镜会在创建时按起始机位推导结束机位；跟随类预设（横拍 / 跟随拍 / 怼脸倒退拍 / 斜侧跟拍 / 环绕跟拍）会按人物动作片段的路线把机位摆到人物身侧 / 身后 / 正面 / 斜侧，播放时跟着人物走，镜头里有人物的动作片段时才跟得动。两条轨迹都是创建后在地面上点线点画出来：摄像机路径决定机位怎么走，注视点轨迹决定机位一路看向哪里（沿人物的路线画，机位就跟着人物走）。
          </p>
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-3 border-t border-[var(--border)] pt-4">
          <p className="min-w-0 flex-1 text-[12.5px] text-[var(--dim)]">
            位置与旋转取自当前导演视角；焦距决定视场角，画幅决定画面横竖形状。
          </p>
          <button
            type="button"
            onClick={() => create()}
            data-tip="创建机位：按现在的机型、焦距和朝向，从当前视角建一个新机位"
            className="min-h-[42px] shrink-0 rounded-md bg-[var(--accent)] px-5 font-semibold text-white"
          >
            从当前视角创建机位
          </button>
        </div>
      </div>
    </div>
  );
}


// ===========================================================================
// Jimeng-style presets: characters / environments / cameras / action library
// ===========================================================================

interface CharacterPreset {
  name: string;
  heightM: number;
  /** scale.x/z multiplier — body slimness （纤瘦） */
  slim: number;
  /** Sculpted body build: male / female proportions differ for real
      (shoulder width, waist/hip, limb thickness) in buildMannequin. */
  body: "male" | "female";
  color: string;
  desc: string;
}

const CHARACTER_PRESETS: CharacterPreset[] = [
  { name: "男性·标准", heightM: 1.78, slim: 1, body: "male", color: "#8fa3b8", desc: "成年男性 · 标准体型" },
  { name: "女性·标准", heightM: 1.65, slim: 0.94, body: "female", color: "#b08a94", desc: "成年女性 · 标准体型" },
  { name: "男性·少年", heightM: 1.55, slim: 0.9, body: "male", color: "#93b8a4", desc: "少年体型" },
  { name: "女性·少年", heightM: 1.5, slim: 0.88, body: "female", color: "#c2a15c", desc: "少女体型" },
  { name: "男性·儿童", heightM: 1.25, slim: 0.85, body: "male", color: "#a89bc0", desc: "儿童体型" },
  { name: "女性·儿童", heightM: 1.2, slim: 0.85, body: "female", color: "#c48aa0", desc: "儿童体型" },
  { name: "男性·纤瘦", heightM: 1.8, slim: 0.78, body: "male", color: "#7d9bb3", desc: "高挑纤瘦体型" },
  { name: "女性·纤瘦", heightM: 1.68, slim: 0.76, body: "female", color: "#b0563f", desc: "纤瘦体型" },
];

interface EnvPreset {
  id: string;
  name: string;
  desc: string;
  env: Partial<SceneDoc["environment"]>;
}

const ENV_PRESETS: EnvPreset[] = [
  {
    id: "studio", name: "影棚", desc: "中性深灰背景 · 白色主光",
    env: {
      preset: "影棚", mood: "night", bgColor: "#171717", groundColor: "#242424",
      showGround: true, groundOpacity: 0.5, exposure: 1.05, showGrid: true, rain: false,
      keyColor: "#ffffff", keyIntensity: 3.4, keyAngleDeg: -34, keyPitchDeg: 51, keyShadow: true,
      fillColor: "#ffffff", fillIntensity: 2.1, rimColor: "#ffffff", rimIntensity: 1.1,
      fogDensity: 0, ambientIntensity: 0.55,
    },
  },
  {
    id: "cafe", name: "雨夜咖啡馆", desc: "当前演示场景的夜景氛围",
    env: {
      preset: "雨夜咖啡馆", mood: "night", bgColor: undefined, groundColor: undefined,
      showGround: true, groundOpacity: 1, exposure: 1.12, showGrid: false, rain: true,
      keyColor: "#ffb46b", keyIntensity: 2.2, keyAngleDeg: undefined,
      fogDensity: 0.028, ambientIntensity: 0.55,
    },
  },
  {
    id: "dusk", name: "黄昏", desc: "暖橙低角度光 · 薄雾",
    env: {
      preset: "黄昏", mood: "dusk", bgColor: undefined, groundColor: undefined,
      showGround: true, groundOpacity: 1, exposure: 1.05, showGrid: false, rain: false,
      keyColor: "#ffb46b", keyIntensity: 2.4, keyAngleDeg: -50,
      fogDensity: 0.012, ambientIntensity: 0.5,
    },
  },
  {
    id: "day", name: "白天外景", desc: "明亮日光 · 低雾",
    env: {
      // 舞台默认是深色网格（即梦式空舞台）；白天外景预设显式保留浅色
      // 天空背景，选它才有亮底。
      preset: "白天外景", mood: "day", bgColor: "#77808c", groundColor: undefined,
      showGround: true, groundOpacity: 1, exposure: 1.0, showGrid: false, rain: false,
      keyColor: "#ffe9c9", keyIntensity: 2.6, keyAngleDeg: 35,
      fogDensity: 0.004, ambientIntensity: 0.7,
    },
  },
];

/** 平面背景纯色卡（即梦的图片背景素材本空间没有，先用纯色代替）。 */
const FLAT_BG_COLORS: { name: string; color: string }[] = [
  { name: "深灰", color: "#171717" },
  { name: "中灰", color: "#3a3f46" },
  { name: "浅灰", color: "#9aa1ab" },
  { name: "米白", color: "#ddd6c4" },
  { name: "墨蓝", color: "#1d2733" },
  { name: "酒红", color: "#3a2326" },
];

const CAMERA_PRESET_CARDS: { id: string; name: string; desc: string }[] = [
  { id: "front-mid", name: "正面中景", desc: "选择拍摄对象" },
  { id: "front-close", name: "正面特写", desc: "选择拍摄对象" },
  { id: "front-wide", name: "正面全景", desc: "选择拍摄对象" },
  { id: "side-track", name: "侧面跟拍", desc: "选择拍摄对象" },
  { id: "side-close", name: "侧面近景", desc: "选择拍摄对象" },
  { id: "back-mid", name: "背面中景", desc: "选择拍摄对象" },
  { id: "top-wide", name: "俯拍全景", desc: "选择拍摄对象" },
  { id: "top45", name: "45°俯拍", desc: "选择拍摄对象" },
  { id: "low-up", name: "低角度仰拍", desc: "选择拍摄对象" },
  { id: "low-wide", name: "低角度广角", desc: "选择拍摄对象" },
  { id: "over-shoulder", name: "过肩镜头", desc: "选择前景角色和注视点" },
];

interface ActionLibItem {
  id: string;
  name: string;
  desc: string;
  poseId: string;
  /** Dynamic action id: the pose is a FRAME of this playing action,
      scrubbed in the library dialog （姿势是动态的）. */
  dynamicId?: string;
}

/** 动作素材库预设：只用导演台自带的动作词表，不虚构即梦的素材。带
    dynamicId 的是动态动作——在弹窗里拖进度取一帧作静态姿势。 */
const ACTION_LIBRARY: ActionLibItem[] = [
  { id: "lib-stand", name: "标准站姿", desc: "人物的默认站姿：双臂自然下垂贴在身体两侧、握拳，双脚与肩同宽，脊背挺直，头正视前方。", poseId: "stand" },
  { id: "lib-walk", name: "行走", desc: "动态动作：拖动取帧，定格迈步中的一帧。", poseId: "stand", dynamicId: "dyn-walk" },
  { id: "lib-run", name: "奔跑", desc: "动态动作：拖动取帧，定格奔跑中的一帧。", poseId: "stand", dynamicId: "dyn-run" },
  { id: "lib-wave", name: "挥手", desc: "动态动作：拖动取帧，定格挥手摆动中的一帧。", poseId: "stand", dynamicId: "dyn-wave" },
  { id: "lib-pray", name: "祈祷", desc: "动态动作：双手合十、微微俯首，取俯首最深的一帧。", poseId: "stand", dynamicId: "dyn-pray" },
  { id: "lib-kneelrise", name: "跪起", desc: "动态动作：从双膝跪地缓缓起身，取半跪或起身中的一帧。", poseId: "stand", dynamicId: "dyn-kneelrise" },
  { id: "lib-tiptoe", name: "踮脚张望", desc: "动态动作：踮脚伸颈张望，取伸展到最高的一帧。", poseId: "stand", dynamicId: "dyn-tiptoe" },
  // Self-authored procedural motions （自研程序化动作）: more walks…
  { id: "lib-walk-slow", name: "慢走", desc: "动态动作：步幅小、摆臂轻的慢速行走，取帧定格。", poseId: "stand", dynamicId: "dyn-walk-slow" },
  { id: "lib-walk-fast", name: "快走", desc: "动态动作：步幅大、身体微前倾的快步行走，取帧定格。", poseId: "stand", dynamicId: "dyn-walk-fast" },
  { id: "lib-stroll", name: "散步", desc: "动态动作：悠闲散步，步态松弛、摆臂幅度小，取帧定格。", poseId: "stand", dynamicId: "dyn-stroll" },
  { id: "lib-walk-turn", name: "边走边转身", desc: "动态动作：行走中逐渐转身，取转身途中的一帧。", poseId: "stand", dynamicId: "dyn-walk-turn" },
  { id: "lib-walk-back", name: "后退", desc: "动态动作：面朝前方、向后退步，取退步中的一帧。", poseId: "stand", dynamicId: "dyn-walk-back" },
  // …and the everyday action set.
  { id: "lib-beckon", name: "招手", desc: "动态动作：右手抬起向内招手（招呼人过来），取招动中的一帧。", poseId: "stand", dynamicId: "dyn-beckon" },
  { id: "lib-sitstand", name: "坐下起身", desc: "动态动作：从站立坐下、停顿、再起身的全过程，取任意一帧。", poseId: "stand", dynamicId: "dyn-sitstand" },
  { id: "lib-bendpick", name: "弯腰捡东西", desc: "动态动作：弯腰伸手够向地面、拾起再直起身，取弯腰最深的一帧。", poseId: "stand", dynamicId: "dyn-bendpick" },
  { id: "lib-turn", name: "转身", desc: "动态动作：原地转身，取转到一半、身体拧转的一帧。", poseId: "stand", dynamicId: "dyn-turn" },
  { id: "lib-jump", name: "跳跃", desc: "动态动作：下蹲蓄力、腾空、落地缓冲，取腾空最高的一帧。", poseId: "stand", dynamicId: "dyn-jump" },
  { id: "lib-squatup", name: "蹲起", desc: "动态动作：站立下蹲到深蹲、再起身站直，取深蹲最低的一帧。", poseId: "stand", dynamicId: "dyn-squatup" },
  { id: "lib-nod", name: "点头", desc: "动态动作：头部连续点动，取点到最低的一帧。", poseId: "stand", dynamicId: "dyn-nod" },
  { id: "lib-shakehead", name: "摇头", desc: "动态动作：头部左右摆动，取摆到一侧的一帧。", poseId: "stand", dynamicId: "dyn-shakehead" },
  { id: "lib-pushdoor", name: "推门", desc: "动态动作：双手前伸推门、身体前倾发力，取发力最深的一帧。", poseId: "stand", dynamicId: "dyn-pushdoor" },
  { id: "lib-opendoor", name: "开门", desc: "动态动作：伸手握住门把、向侧拉开，取门拉开的一帧。", poseId: "stand", dynamicId: "dyn-opendoor" },
  { id: "lib-sit", name: "坐姿", desc: "坐在椅面高度，髋膝弯曲，双臂放松。", poseId: "sit" },
  { id: "lib-squat", name: "蹲下", desc: "深蹲姿势：髋膝全屈，身体下沉贴近地面。", poseId: "squat" },
  { id: "lib-kneel", name: "跪姿", desc: "双膝跪地，脊背直立。", poseId: "kneel" },
  { id: "lib-lie", name: "躺姿", desc: "平躺于地面，四肢放松。", poseId: "lie" },
  { id: "lib-point", name: "指向", desc: "右臂向前指出，头部随指尖方向。", poseId: "point" },
  { id: "lib-hug", name: "拥抱", desc: "双臂前伸环抱，身体微微前倾。", poseId: "hug" },
  { id: "lib-lean", name: "倚靠", desc: "身体侧倾倚靠，髋部微沉。", poseId: "lean" },
  { id: "lib-headdown", name: "低头", desc: "低头含胸的站姿。", poseId: "headdown" },
  { id: "lib-armscross", name: "抱臂", desc: "双臂交叉抱于胸前。", poseId: "armscross" },
];

interface CustomAction {
  id: string;
  name: string;
  desc: string;
  poseId: string;
  joints: Partial<Record<JointName, Vec3>>;
}

const CUSTOM_ACTIONS_KEY = "director-custom-actions-v1";

function loadCustomActions(): CustomAction[] {
  try {
    const raw = window.localStorage.getItem(CUSTOM_ACTIONS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as CustomAction[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveCustomActions(list: CustomAction[]) {
  try {
    window.localStorage.setItem(CUSTOM_ACTIONS_KEY, JSON.stringify(list));
  } catch {
    // localStorage unavailable: custom actions simply don't persist.
  }
}

/** iOS-style switch used by the environment panel （显示地面 / 显示网格）. */
function Toggle({
  label, checked, onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex min-h-[40px] items-center justify-between gap-3">
      <span className="text-[13.5px]">{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        data-tip={`${label}：当前${checked ? "开着" : "关着"}，点一下切换`}
        onClick={() => onChange(!checked)}
        className={`relative h-[26px] w-[46px] shrink-0 rounded-full transition-colors ${checked ? "bg-[var(--accent)]" : "bg-[#3a3d44]"}`}
      >
        <span
          className={`absolute top-[3px] h-5 w-5 rounded-full bg-white shadow transition-all ${checked ? "left-[23px]" : "left-[3px]"}`}
        />
      </button>
    </div>
  );
}

const AXIS_COLORS = { x: "#e5484d", y: "#46a758", z: "#3e8ef7" } as const;

/** One numeric axis input (Jimeng 属性 style: colored axis letter + value
    + unit). Commits on blur / Enter. */
function AxisInput({
  axis, value, unit, step, onCommit,
}: {
  axis: "x" | "y" | "z";
  value: number;
  unit: string;
  step: number;
  onCommit: (v: number) => void;
}) {
  const shown = Math.round(value * 1000) / 1000;
  return (
    <label className="flex min-h-[38px] min-w-0 flex-1 items-center gap-1.5 rounded-md bg-[var(--surface-alt)] px-2">
      <span className="font-mono text-[12px] font-bold uppercase" style={{ color: AXIS_COLORS[axis] }}>
        {axis}
      </span>
      <input
        type="number"
        aria-label={`${axis.toUpperCase()} 轴数值`}
        defaultValue={shown}
        key={shown}
        step={step}
        onBlur={(e) => {
          const v = parseFloat(e.target.value);
          if (Number.isFinite(v) && v !== shown) onCommit(v);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
        className="min-w-0 flex-1 bg-transparent text-right font-mono text-[13px] tabular-nums focus:outline-none"
      />
      <span className="shrink-0 text-[11px] text-[var(--dim)]">{unit}</span>
    </label>
  );
}

function Vec3Field({
  label, value, unit, step, onCommit,
}: {
  label: string;
  value: Vec3;
  unit: string;
  step: number;
  onCommit: (v: Vec3) => void;
}) {
  return (
    <div>
      <span className="mb-1.5 block text-[13px] text-[var(--dim)]">{label}</span>
      <div className="flex gap-1.5">
        {(["x", "y", "z"] as const).map((axis) => (
          <AxisInput
            key={axis}
            axis={axis}
            value={value[axis]}
            unit={unit}
            step={step}
            onCommit={(v) => onCommit({ ...value, [axis]: v })}
          />
        ))}
      </div>
    </div>
  );
}

// ===========================================================================
// Panels
// ===========================================================================

type UpdateDoc = (fn: (d: SceneDoc) => void, opts?: { history?: boolean; gestureKey?: string }) => void;

const KIND_LABELS: Record<string, string> = {
  mannequin: "人物",
  bar: "吧台",
  table: "圆桌",
  chair: "椅子",
  wall: "墙体",
  window: "落地窗",
  cylinder: "圆柱",
  lamp: "吊灯",
  box: "立方体",
  sphere: "球体",
  plane: "平面",
  cone: "圆锥",
  torus: "圆环",
  pyramid: "四棱锥",
  wedge: "楔形体",
  frustum: "圆台",
  capsule: "胶囊体",
  column: "圆柱",
};

function Slider({
  label, value, min, max, step, unit, onCommit,
}: {
  label: string; value: number; min: number; max: number; step: number; unit?: string;
  onCommit: (v: number) => void;
}) {
  return (
    <label className="block">
      <span className="mb-1 flex justify-between text-[13px] text-[var(--dim)]">
        <span>{label}</span>
        <span className="font-mono tabular-nums text-[var(--text)]">
          {value.toFixed(step < 0.1 ? 2 : 1)}{unit ?? ""}
        </span>
      </span>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onCommit(parseFloat(e.target.value))}
        className="w-full accent-[var(--accent)]"
      />
    </label>
  );
}

function ObjectTree({
  doc, selectedElement, selectedShot, onSelect, onSelectShot, hiddenCams, onToggleCam, updateDoc, showToast, onQuickAction,
}: {
  doc: SceneDoc;
  selectedElement: DirectorElement | null;
  selectedShot: Shot | null;
  onSelect: (id: string | null) => void;
  onSelectShot: (s: Shot) => void;
  hiddenCams: Set<string>;
  onToggleCam: (id: string) => void;
  updateDoc: UpdateDoc;
  showToast: (m: string) => void;
  onQuickAction: (el: DirectorElement, action: "add-action" | "walk-path" | "move-path" | "pose") => void;
}) {
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [menuElId, setMenuElId] = useState<string | null>(null);
  const el = selectedElement;

  const q = query.trim();
  const match = (name: string) => !q || name.includes(q);
  const mannequins = doc.elements.filter((e) => e.kind === "mannequin" && match(e.name));
  const objects = doc.elements.filter((e) => e.kind !== "mannequin" && match(e.name));
  const shots = doc.shots.filter((s) => match(s.name));

  const toggleGroup = (g: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g);
      else next.add(g);
      return next;
    });

  const addElement = (kind: DirectorElement["kind"]) => {
    const id = uid("el");
    const jitter = (Math.random() - 0.5) * 1.6;
    const base: DirectorElement = {
      id,
      kind,
      name: kind === "mannequin" ? `人物${doc.elements.filter((e) => e.kind === "mannequin").length + 1}` : KIND_LABELS[kind] ?? kind,
      position: v3(jitter, 0, 1.6 + jitter),
      rotationDeg: v3(0, 0, 0),
      scale: v3(1, 1, 1),
      color: PALETTE[doc.elements.length % PALETTE.length]!,
      visible: true,
    };
    if (kind === "mannequin") {
      base.poseId = "stand";
      base.joints = {};
      base.heightM = 1.72;
    }
    if (kind === "wall") base.scale = v3(2.6, 3, 0.18);
    if (kind === "window") base.scale = v3(2.6, 2.8, 0.06);
    if (kind === "box") base.scale = v3(0.8, 0.8, 0.8);
    if (kind === "lamp") base.position = v3(jitter, 2.6, 1.2);
    if (kind === "cylinder") base.scale = v3(0.6, 1.2, 0.6);
    updateDoc((d) => { d.elements.push(base); });
    onSelect(id);
    showToast(`已添加${base.name}，拖动它摆位`);
  };

  const eyeBtn = (label: string, visibleNow: boolean, onToggle: () => void) => (
    <button
      type="button"
      aria-label={label}
      aria-pressed={visibleNow}
      data-tip={visibleNow ? "显隐开关：点一下在舞台上隐藏它（数据还在）" : "显隐开关：点一下在舞台上显示它"}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[14px] ${visibleNow ? "text-[var(--dim)] hover:text-[var(--text)]" : "text-[#5c626c]"}`}
    >
      {visibleNow ? "👁" : "⊘"}
    </button>
  );

  // Row-end ＋ quick menu （即梦式）: add action to timeline, draw a walk /
  // move path, or open the preset-pose library for this element.
  const quickBtn = (e: DirectorElement) => {
    const items: { action: "add-action" | "walk-path" | "move-path" | "pose"; label: string; icon: string }[] =
      e.kind === "mannequin"
        ? [
            { action: "add-action", label: "将动作添加到时间轴", icon: "🎞" },
            { action: "walk-path", label: "绘制行走路径", icon: "👣" },
            { action: "move-path", label: "绘制移动路径", icon: "↗" },
            { action: "pose", label: "预设姿势", icon: "🧍" },
          ]
        : [{ action: "move-path", label: "绘制移动路径", icon: "↗" }];
    return (
      <div className="relative shrink-0">
        <button
          type="button"
          aria-label={`${e.name} 快捷菜单`}
          aria-haspopup="menu"
          aria-expanded={menuElId === e.id}
          data-tip={`快捷操作：给「${e.name}」加动作、画路径或摆姿势`}
          onClick={(ev) => {
            ev.stopPropagation();
            onSelect(e.id);
            setMenuElId((cur) => (cur === e.id ? null : e.id));
          }}
          className="flex h-8 w-8 items-center justify-center rounded-md text-[16px] text-[var(--dim)] hover:bg-[var(--surface)] hover:text-[var(--text)]"
        >
          ＋
        </button>
        {menuElId === e.id && (
          <>
          {/* Click-away layer: any click outside the menu closes it. */}
          <div
            className="fixed inset-0 z-30 cursor-default"
            onClick={() => setMenuElId(null)}
          />
          <div
            role="menu"
            aria-label={`${e.name} 快捷操作`}
            className="absolute right-0 top-[34px] z-40 w-52 overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--surface)] py-1 shadow-2xl"
          >
            {items.map((it) => (
              <button
                key={it.action}
                type="button"
                role="menuitem"
                data-tip={
                  it.action === "add-action"
                    ? "将动作添加到时间轴：给它挑一个动作放进时间轴演出"
                    : it.action === "walk-path"
                      ? "绘制行走路径：在地面上划出路线，它沿着走"
                      : it.action === "move-path"
                        ? "绘制移动路径：在地面上划出路线，它沿着移动"
                        : "预设姿势：从姿势库里给它摆一个静态姿势"
                }
                onClick={() => {
                  setMenuElId(null);
                  onQuickAction(e, it.action);
                }}
                className="flex min-h-[38px] w-full items-center gap-2.5 px-3 text-left text-[13.5px] hover:bg-[var(--surface-alt)]"
              >
                <span className="w-5 shrink-0 text-center text-[13px]" aria-hidden="true">{it.icon}</span>
                {it.label}
              </button>
            ))}
          </div>
          </>
        )}
      </div>
    );
  };

  const groupHeader = (g: string, label: string, count: number) => (
    <button
      type="button"
      onClick={() => toggleGroup(g)}
      data-tip={`分组「${label}」：点一下${collapsed.has(g) ? "展开" : "收起"}这一组`}
      aria-expanded={!collapsed.has(g)}
      className="flex min-h-[36px] w-full items-center gap-1.5 px-1 text-left text-[13.5px] font-medium"
    >
      <span className="text-[10px] text-[var(--dim)]">{collapsed.has(g) ? "▸" : "▾"}</span>
      {label}
      <span className="ml-auto font-mono text-[12px] text-[var(--dim)]">{count}</span>
    </button>
  );

  return (
    <div>
      {/* 对象树（即梦式）：按机位 / 角色 / 物体分组，带数量与眼睛显隐 */}
      <div className="flex items-center gap-2">
        <h3 className="text-[14.5px] font-semibold">对象</h3>
        <span className="text-[11.5px] text-[var(--dim)]">眼睛开关控制显隐</span>
      </div>
      <label className="sr-only" htmlFor="object-search">搜索对象</label>
      <input
        id="object-search"
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="搜索对象"
        className="mt-2 min-h-[38px] w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-3 text-[13.5px] focus:border-[var(--accent)] focus:outline-none"
      />
      <div className="mt-1.5">
        {groupHeader("cams", "📷 机位", doc.shots.length)}
        {!collapsed.has("cams") &&
          shots.map((s) => (
            <div
              key={s.id}
              className={`flex items-center gap-1 rounded-md pr-1 ${selectedShot?.id === s.id ? "bg-[var(--surface-alt)]" : ""}`}
            >
              <button
                type="button"
                onClick={() => onSelectShot(s)}
                data-tip={`选中机位：选中「${s.name}」，播放头跳到这个镜头开头，能拖三轴手柄调它`}
                aria-pressed={selectedShot?.id === s.id}
                className="min-h-[36px] min-w-0 flex-1 truncate px-2 text-left text-[13.5px]"
              >
                {s.name}
              </button>
              {eyeBtn(
                hiddenCams.has(s.id) ? `显示机位 ${s.name} 的视锥` : `隐藏机位 ${s.name} 的视锥`,
                !hiddenCams.has(s.id),
                () => onToggleCam(s.id),
              )}
            </div>
          ))}
        {groupHeader("chars", "🧍 角色", doc.elements.filter((e) => e.kind === "mannequin").length)}
        {!collapsed.has("chars") &&
          mannequins.map((e) => (
            <div
              key={e.id}
              className={`flex items-center gap-1 rounded-md pr-1 ${el?.id === e.id ? "bg-[var(--surface-alt)]" : ""}`}
            >
              <button
                type="button"
                onClick={() => onSelect(e.id)}
                data-tip={`选中：选中「${e.name}」，下面就是它的属性`}
                aria-pressed={el?.id === e.id}
                className="flex min-h-[36px] min-w-0 flex-1 items-center gap-2 px-2 text-left text-[13.5px]"
              >
                <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: e.color }} />
                <span className="truncate">{e.name}</span>
              </button>
              {eyeBtn(e.visible ? `隐藏 ${e.name}` : `显示 ${e.name}`, e.visible, () =>
                updateDoc((d) => {
                  const t = d.elements.find((x) => x.id === e.id);
                  if (t) t.visible = !t.visible;
                }),
              )}
              {quickBtn(e)}
            </div>
          ))}
        {groupHeader("objs", "🧊 物体", doc.elements.filter((e) => e.kind !== "mannequin").length)}
        {!collapsed.has("objs") &&
          objects.map((e) => (
            <div
              key={e.id}
              className={`flex items-center gap-1 rounded-md pr-1 ${el?.id === e.id ? "bg-[var(--surface-alt)]" : ""}`}
            >
              <button
                type="button"
                onClick={() => onSelect(e.id)}
                data-tip={`选中：选中「${e.name}」，下面就是它的属性`}
                aria-pressed={el?.id === e.id}
                className="flex min-h-[36px] min-w-0 flex-1 items-center gap-2 px-2 text-left text-[13.5px]"
              >
                <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: e.color }} />
                <span className="truncate">{e.name}</span>
                <span className="shrink-0 text-[11.5px] text-[var(--dim)]">{KIND_LABELS[e.kind] ?? e.kind}</span>
              </button>
              {eyeBtn(e.visible ? `隐藏 ${e.name}` : `显示 ${e.name}`, e.visible, () =>
                updateDoc((d) => {
                  const t = d.elements.find((x) => x.id === e.id);
                  if (t) t.visible = !t.visible;
                }),
              )}
              {quickBtn(e)}
            </div>
          ))}
        {q && shots.length === 0 && mannequins.length === 0 && objects.length === 0 && (
          <p className="px-1 py-2 text-[12.5px] text-[var(--dim)]">没有名字带「{q}」的对象。</p>
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        <span className="text-[13px] text-[var(--dim)]">快速添加：</span>
        {(["mannequin", "table", "chair", "bar", "wall", "window", "cylinder", "lamp", "box"] as const).map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => addElement(k)}
            data-tip={`快速添加：往舞台上加一个${KIND_LABELS[k] ?? k}并选中它`}
            className="min-h-[34px] rounded-md bg-[var(--surface-alt)] px-2.5 text-[12.5px]"
          >
            ＋{KIND_LABELS[k]}
          </button>
        ))}
        <span className="w-full text-[11.5px] text-[var(--dim)]">角色 / 物体 / 背景 / 机位预设在左侧「资产」栏里。</span>
      </div>
    </div>
  );
}

function ElementProps({
  selectedElement, selectedShot, updateDoc, showToast, onOpenPoseLibrary, onOpenPoseEditor, onGoEnv,
}: {
  doc: SceneDoc;
  selectedElement: DirectorElement;
  selectedShot: Shot | null;
  updateDoc: UpdateDoc;
  showToast: (m: string) => void;
  onOpenPoseLibrary: (id: string) => void;
  onOpenPoseEditor: (id: string) => void;
  onGoEnv: () => void;
}) {
  const [attrTab, setAttrTab] = useState<"object" | "pose">("object");
  const el = selectedElement;
  const inShot = !!selectedShot;
  const shotState = selectedShot ? selectedShot.elementStates[el.id] : undefined;
  const effPos = shotState?.position ?? el.position;
  const effRot = shotState?.rotationDeg ?? el.rotationDeg;
  const effPose = shotState?.poseId ?? el.poseId ?? "stand";

  const setTransform = (patch: { position?: Vec3; rotation?: Vec3 }, gestureKey: string) => {
    updateDoc((d) => {
      const target = d.elements.find((e) => e.id === el.id);
      if (!target) return;
      const shot = d.shots.find((s) => s.id === selectedShot?.id);
      if (shot) {
        const prev = shot.elementStates[el.id];
        const base = {
          position: prev?.position ?? { ...target.position },
          rotationDeg: prev?.rotationDeg ?? { ...target.rotationDeg },
          poseId: prev?.poseId ?? target.poseId,
        };
        if (patch.position) base.position = patch.position;
        if (patch.rotation) base.rotationDeg = patch.rotation;
        shot.elementStates[el.id] = base;
      } else {
        if (patch.position) target.position = patch.position;
        if (patch.rotation) target.rotationDeg = patch.rotation;
      }
    }, { gestureKey });
  };

  const setPose = (poseId: string) => {
    updateDoc((d) => {
      const t = d.elements.find((x) => x.id === el.id);
      if (!t) return;
      const shot = d.shots.find((s) => s.id === selectedShot?.id);
      if (shot) {
        const prev = shot.elementStates[el.id];
        shot.elementStates[el.id] = {
          position: prev?.position ?? { ...t.position },
          rotationDeg: prev?.rotationDeg ?? { ...t.rotationDeg },
          poseId,
        };
      } else {
        t.poseId = poseId;
      }
    });
  };

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-[14.5px] font-semibold">属性</h3>
        <input
          aria-label="元素名称"
          defaultValue={el.name}
          key={el.id + el.name}
          onBlur={(e) => {
            const name = e.target.value.trim();
            if (name && name !== el.name) updateDoc((d) => {
              const t = d.elements.find((x) => x.id === el.id);
              if (t) t.name = name;
            });
          }}
          className="min-h-[36px] w-32 rounded-md border border-[var(--border)] bg-[var(--bg)] px-2.5 text-[13.5px] font-medium"
        />
        <span className="rounded bg-[var(--surface-alt)] px-2 py-1 text-[12px] text-[var(--dim)]">
          {KIND_LABELS[el.kind]}{inShot ? ` · ${selectedShot!.name.split("·")[0]} 内站位` : " · 场景布置"}
        </span>
        <button
          type="button"
          onClick={onGoEnv}
          data-tip="场景环境与灯光：去环境页调背景、地面、曝光和三灯"
          className="min-h-[30px] rounded-md px-2 text-[12.5px] text-[var(--accent)] hover:bg-[var(--surface-alt)]"
        >
          场景环境与灯光 →
        </button>
      </div>

      {/* 属性页签：对象 / 姿势（即梦式） */}
      <div className="mt-3 flex rounded-md bg-[var(--code-bg)] p-1" role="tablist" aria-label="属性页签">
        {(
          [
            ["object", "对象"],
            ["pose", "姿势"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={attrTab === id}
            data-tip={id === "object" ? "对象：位置、旋转、缩放、颜色、不透明度" : "姿势：给这个人物选静态姿势，或逐个关节调角度"}
            onClick={() => setAttrTab(id)}
            className={`min-h-[34px] flex-1 rounded px-3 text-[13.5px] ${
              attrTab === id ? "bg-[var(--surface-alt)] font-medium" : "text-[var(--dim)]"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {attrTab === "object" && (
        <div className="mt-3 space-y-3">
          <Vec3Field
            label="位置"
            value={effPos}
            unit="m"
            step={0.1}
            onCommit={(v) => setTransform({ position: v }, `pos-${el.id}`)}
          />
          <Vec3Field
            label="旋转"
            value={effRot}
            unit="°"
            step={1}
            onCommit={(v) => setTransform({ rotation: v }, `rot-${el.id}`)}
          />
          {el.kind === "mannequin" ? (
            <>
              <div>
                <span className="mb-1.5 block text-[13px] text-[var(--dim)]">缩放（X / Z 为体型宽窄，身高单独调）</span>
                <div className="flex gap-1.5">
                  <AxisInput axis="x" value={el.scale.x} unit="×" step={0.05}
                    onCommit={(v) => updateDoc((d) => {
                      const t = d.elements.find((x) => x.id === el.id);
                      if (t) t.scale = { ...t.scale, x: Math.min(2, Math.max(0.3, v)) };
                    }, { gestureKey: `scalex-${el.id}` })} />
                  <AxisInput axis="z" value={el.scale.z} unit="×" step={0.05}
                    onCommit={(v) => updateDoc((d) => {
                      const t = d.elements.find((x) => x.id === el.id);
                      if (t) t.scale = { ...t.scale, z: Math.min(2, Math.max(0.3, v)) };
                    }, { gestureKey: `scalez-${el.id}` })} />
                </div>
              </div>
              <Slider label="身高" value={el.heightM ?? 1.75} min={1.1} max={2.1} step={0.02} unit="m"
                onCommit={(v) => updateDoc((d) => {
                  const t = d.elements.find((x) => x.id === el.id);
                  if (t) t.heightM = v;
                }, { gestureKey: `height-${el.id}` })} />
              <div>
                <span className="mb-1.5 block text-[13px] text-[var(--dim)]">体型（男女按真实比例分别建模：肩宽、腰臀、四肢粗细都不同）</span>
                <div className="flex gap-1.5" role="group" aria-label="体型">
                  {([
                    { v: "male" as const, label: "男性体型" },
                    { v: "female" as const, label: "女性体型" },
                  ]).map((o) => {
                    const active = bodyTypeOf(el) === o.v;
                    return (
                      <button
                        key={o.v}
                        type="button"
                        aria-pressed={active}
                        data-tip={`体型：换成${o.label}，肩宽、腰臀、四肢粗细按真实比例重建`}
                        onClick={() => updateDoc((d) => {
                          const t = d.elements.find((x) => x.id === el.id);
                          if (t) t.bodyType = o.v;
                        })}
                        className={`min-h-8 flex-1 rounded-md border px-2 text-[13px] ${active
                          ? "border-[var(--accent)] bg-[var(--surface-alt)] text-[var(--text)]"
                          : "border-[var(--border)] text-[var(--dim)]"}`}
                      >
                        {o.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          ) : (
            <Vec3Field
              label="缩放"
              value={el.scale}
              unit="×"
              step={0.05}
              onCommit={(v) => updateDoc((d) => {
                const t = d.elements.find((x) => x.id === el.id);
                if (t) t.scale = {
                  x: Math.min(14, Math.max(0.05, v.x)),
                  y: Math.min(8, Math.max(0.05, v.y)),
                  z: Math.min(14, Math.max(0.05, v.z)),
                };
              }, { gestureKey: `scale-${el.id}` })}
            />
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="w-10 text-[13px] text-[var(--dim)]">颜色</span>
            <input
              type="color"
              aria-label="自定义颜色"
              value={el.color}
              onChange={(e) => updateDoc((d) => {
                const t = d.elements.find((x) => x.id === el.id);
                if (t) t.color = e.target.value;
              }, { gestureKey: `color-${el.id}` })}
              className="h-9 w-11 cursor-pointer rounded-md border border-[var(--border)] bg-transparent p-0.5"
            />
            <span className="rounded bg-[var(--surface-alt)] px-2 py-1.5 font-mono text-[12px] uppercase">{el.color}</span>
            {PALETTE.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={`颜色 ${c}`}
                aria-pressed={el.color === c}
                data-tip={`颜色：把这个对象染成 ${c}`}
                onClick={() => updateDoc((d) => {
                  const t = d.elements.find((x) => x.id === el.id);
                  if (t) t.color = c;
                })}
                className={`h-7 w-7 rounded-md border-2 ${el.color === c ? "border-[var(--text)]" : "border-transparent"}`}
                style={{ background: c }}
              />
            ))}
          </div>
          <Slider
            label="不透明度"
            value={Math.round((el.opacity ?? 1) * 100)}
            min={5}
            max={100}
            step={1}
            unit="%"
            onCommit={(v) => updateDoc((d) => {
              const t = d.elements.find((x) => x.id === el.id);
              if (t) t.opacity = v / 100;
            }, { gestureKey: `opacity-${el.id}` })}
          />
          <p className="text-[12px] leading-relaxed text-[var(--dim)]">
            位置 / 旋转在选中镜头时写入该镜头的站位，否则写场景布置；缩放、颜色、不透明度作用于对象本身。视口里切移动 / 旋转 / 缩放工具（数字键 1 / 2 / 3）可用三轴手柄拖改同样的数值。
          </p>
        </div>
      )}

      {attrTab === "pose" &&
        (el.kind === "mannequin" ? (
          <div className="mt-3">
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => onOpenPoseLibrary(el.id)}
                data-tip="动作素材库：选一个动作，取其中一帧作静态姿势"
                className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-3 text-left transition-colors hover:border-[var(--accent)]"
              >
                <span className="block text-[14px] font-medium">从动作素材库中选择</span>
                <span className="mt-0.5 block text-[12px] leading-relaxed text-[var(--dim)]">选择一个动作，再取其中一帧作为静态姿势</span>
              </button>
              <button
                type="button"
                onClick={() => onOpenPoseEditor(el.id)}
                data-tip="编辑姿势：逐个关节调角度，摆出想要的姿势"
                className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-3 text-left transition-colors hover:border-[var(--accent)]"
              >
                <span className="block text-[14px] font-medium">编辑姿势</span>
                <span className="mt-0.5 block text-[12px] leading-relaxed text-[var(--dim)]">进入所选角色的姿势编辑，逐个关节调角度</span>
              </button>
            </div>
            <span className="mb-1.5 mt-4 block text-[13px] text-[var(--dim)]">
              快捷预设{inShot ? "（作用于当前镜头）" : ""}—— 11 关节预设，与 kunpeng poses 同名
            </span>
            <div className="flex flex-wrap gap-1.5">
              {Object.entries(POSES).map(([id, def]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={effPose === id}
                  data-tip={`快捷姿势：把人物摆成「${def.label}」`}
                  onClick={() => setPose(id)}
                  className={`min-h-[36px] rounded-md px-3 text-[13.5px] ${
                    effPose === id ? "bg-[var(--accent)] font-semibold text-[#10222a]" : "bg-[var(--surface-alt)]"
                  }`}
                >
                  {def.label}
                </button>
              ))}
            </div>
            {el.joints && Object.keys(el.joints).length > 0 && (
              <p className="mt-2.5 text-[12.5px] leading-relaxed text-[var(--dim)]">
                该角色有自定义关节调整（在预设姿势之上叠加，作用于所有镜头）；在「编辑姿势」里可继续调或一键重置。
              </p>
            )}
          </div>
        ) : (
          <p className="mt-3 text-[13px] leading-relaxed text-[var(--dim)]">
            物体没有姿势。姿势只对角色（人物素模）可用：选中一个角色后，这里能从动作素材库选静态姿势，或进编辑姿势逐个关节调角度。
          </p>
        ))}

      <div className="mt-4 flex flex-wrap gap-1.5 border-t border-[var(--border)] pt-3">
        <button
          type="button"
          className="min-h-[38px] rounded-md bg-[var(--surface-alt)] px-3 text-[13.5px]"
          data-tip="复制：复制一份这个对象，放在它旁边"
          onClick={() => {
            const copy: DirectorElement = JSON.parse(JSON.stringify(el)) as DirectorElement;
            copy.id = uid("el");
            copy.name = `${el.name}·副本`;
            copy.position = { ...copy.position, x: copy.position.x + 0.7, z: copy.position.z + 0.4 };
            updateDoc((d) => { d.elements.push(copy); });
          }}
        >
          复制
        </button>
        <button
          type="button"
          data-tip="删除（Delete）：删掉这个对象，它在各镜头的站位和动作一起删掉"
          className="min-h-[38px] rounded-md bg-[#3d2620] px-3 text-[13.5px] text-[#dfa08c]"
          onClick={() => {
            updateDoc((d) => {
              d.elements = d.elements.filter((x) => x.id !== el.id);
              for (const s of d.shots) {
                delete s.elementStates[el.id];
                s.actions = s.actions.filter((a) => a.elementId !== el.id);
              }
            });
            showToast(`已删除 ${el.name}`);
          }}
        >
          删除
        </button>
        {inShot && shotState && (
          <button
            type="button"
            className="min-h-[38px] rounded-md bg-[var(--surface-alt)] px-3 text-[13.5px]"
            data-tip="清除本镜头站位覆盖：这个镜头里不再单独摆，恢复用场景布置的站位"
            onClick={() => updateDoc((d) => {
              const shot = d.shots.find((s) => s.id === selectedShot?.id);
              if (shot) delete shot.elementStates[el.id];
            })}
          >
            清除本镜头站位覆盖
          </button>
        )}
      </div>
    </div>
  );
}

function ShotsPanel({
  doc, selectedShot, shotLocal, onSelectShot, updateDoc, seek, showToast,
  onEditCamPath, onDeleteCamPath, onStartCamDraw,
}: {
  doc: SceneDoc;
  selectedShot: Shot | null;
  shotLocal: number;
  totalShots: number;
  onSelectShot: (s: Shot) => void;
  updateDoc: UpdateDoc;
  seek: (t: number) => void;
  showToast: (m: string) => void;
  /** 机位轨迹：进点编辑改轨迹 / 只删轨迹（机位和起止位置都保留）。 */
  onEditCamPath: (shotId: string, which: "position" | "target") => void;
  onDeleteCamPath: (shotId: string, which: "position" | "target") => void;
  /** 给已有的机位直接绘制轨迹（不新建机位）。 */
  onStartCamDraw: (shot: Shot, which: "position" | "target") => void;
}) {
  const shot = selectedShot;
  const addShot = () => {
    const last = doc.shots[doc.shots.length - 1];
    const ns: Shot = {
      id: uid("shot"),
      name: `镜头${doc.shots.length + 1} · 新镜头`,
      startSec: 0,
      durationSec: 4,
      cameraMove: "push",
      cameraStart: last
        ? JSON.parse(JSON.stringify(last.cameraEnd)) as CamState
        : { position: v3(5, 2, 6), target: v3(0, 1.1, 0), fov: 40 },
      cameraEnd: last
        ? { position: v3(3.4, 1.7, 3.6), target: v3(0, 1.1, -0.6), fov: 36 }
        : { position: v3(3.4, 1.7, 3.6), target: v3(0, 1.1, -0.6), fov: 36 },
      cameraKeyframes: [],
      elementStates: {},
      actions: [],
      notes: "",
    };
    updateDoc((d) => { d.shots.push(ns); });
    onSelectShot(ns);
    showToast("已新增镜头，可在下方调运镜与时长");
  };

  /** One-click camera moves: same preset machinery as the 运镜 select
      (applyCameraMove derives the end framing from the start), exposed
      as the three Atlas-style buttons — 推近 / 环绕 / 升起. */
  const applyMove = (move: string) => {
    if (!shot) return;
    const hadKf = shot.cameraKeyframes.length > 0;
    const moveLabel = CAMERA_MOVES.find((m) => m.id === move)?.label ?? move;
    updateDoc((d) => {
      const s = d.shots.find((x) => x.id === shot.id);
      if (s) applyCameraMove(s, move);
    });
    showToast(
      hadKf
        ? `已按「${moveLabel}」重设起止机位（原相机关键帧已清除）`
        : `已按「${moveLabel}」重设起止机位`,
    );
  };

  const addKeyframeHere = () => {
    if (!shot) return;
    updateDoc((d) => {
      const s = d.shots.find((x) => x.id === shot.id);
      if (!s) return;
      const cam = evalShotCamera(d, s, shotLocal);
      const tSec = Math.round(shotLocal * 10) / 10;
      const existing = s.cameraKeyframes.find((k) => Math.abs(k.timeSec - tSec) < 0.06);
      if (existing) {
        existing.position = cam.position;
        existing.target = cam.target;
        existing.fov = cam.fov;
      } else {
        s.cameraKeyframes.push({ id: uid("k"), timeSec: tSec, ...cam });
        s.cameraKeyframes.sort((a, b) => a.timeSec - b.timeSec);
      }
    });
    showToast(`已在 ${shotLocal.toFixed(1)}s 处打相机关键帧`);
  };

  return (
    <div>
      <div className="space-y-1.5">
        {doc.shots.map((s, i) => (
          <button
            key={s.id}
            type="button"
            onClick={() => onSelectShot(s)}
            data-tip={`选中镜头：选中「${s.name}」，下面调它的运镜、时长和相机关键帧`}
            aria-pressed={shot?.id === s.id}
            className={`flex w-full min-h-[46px] items-center gap-2 rounded-md border px-3 text-left ${
              shot?.id === s.id ? "border-[var(--accent)] bg-[var(--surface-alt)]" : "border-[var(--border)]"
            }`}
          >
            <span className="font-mono text-[12px] text-[var(--dim)]">{s.startSec.toFixed(1)}s</span>
            <span className="min-w-0 flex-1 truncate text-[14px] font-medium">{s.name}</span>
            <span className="shrink-0 text-[12.5px] text-[var(--dim)]">
              {CAMERA_MOVES.find((m) => m.id === s.cameraMove)?.label} · {s.durationSec.toFixed(1)}s
              {s.cameraKeyframes.length > 0 && <span className="ml-1 text-[var(--accent)]">◆{s.cameraKeyframes.length}</span>}
            </span>
            <span className="sr-only">镜头 {i + 1}</span>
          </button>
        ))}
      </div>
      <button type="button" onClick={addShot} data-tip="新增镜头：接在最后新建一个镜头，用上一个镜头的结束机位起步" className="mt-2.5 min-h-[40px] rounded-md bg-[var(--accent)] px-4 font-medium text-white">
        ＋ 新增镜头
      </button>

      {shot && (
        <div className="mt-4 border-t border-[var(--border)] pt-3.5">
          <input
            {...FIELDS.ddSaveScene.name}
            aria-label="镜头名称"
            defaultValue={shot.name}
            key={shot.id + shot.name}
            onBlur={(e) => {
              const name = e.target.value.trim();
              if (name && name !== shot.name) updateDoc((d) => {
                const s = d.shots.find((x) => x.id === shot.id);
                if (s) s.name = name;
              });
            }}
            className="min-h-[38px] w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-2.5 font-medium"
          />
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <span className="text-[13px] text-[var(--dim)]">一键运镜</span>
            {(
              [
                ["push", "推近 Push in"],
                ["orbit", "环绕 Orbit"],
                ["crane-up", "升起 Crane up"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={shot.cameraMove === id}
                data-tip={
                  id === "push"
                    ? "一键运镜 · 推近：按当前起始机位，生成整段慢慢推近的运镜"
                    : id === "orbit"
                      ? "一键运镜 · 环绕：机位绕着拍摄对象转"
                      : "一键运镜 · 升起：机位从低处升起来"
                }
                onClick={() => applyMove(id)}
                className={`min-h-[36px] rounded-md px-3 text-[13px] ${
                  shot.cameraMove === id
                    ? "bg-[var(--accent)] font-semibold text-[#10222a]"
                    : "bg-[var(--surface-alt)] hover:text-[var(--text)]"
                }`}
              >
                {label}
              </button>
            ))}
            <span className="text-[12px] text-[var(--dim)]">点一下按当前起始机位生成整段运镜，切到「机位」视角开取景框看效果</span>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2.5 sm:grid-cols-3">
            <Slider label="时长" value={shot.durationSec} min={1.5} max={12} step={0.5} unit="s"
              onCommit={(v) => updateDoc((d) => {
                const s = d.shots.find((x) => x.id === shot.id);
                if (s) s.durationSec = v;
              }, { gestureKey: `shotdur-${shot.id}` })} />
            <Slider label="焦距感（FOV）" value={shot.cameraStart.fov} min={22} max={70} step={1} unit="°"
              onCommit={(v) => updateDoc((d) => {
                const s = d.shots.find((x) => x.id === shot.id);
                if (!s) return;
                s.cameraStart.fov = v;
                s.cameraEnd.fov = v;
                for (const k of s.cameraKeyframes) k.fov = v;
              }, { gestureKey: `shotfov-${shot.id}` })} />
            <label className="block">
              <span className="mb-1 block text-[13px] text-[var(--dim)]">运镜</span>
              <select
                aria-label="运镜方式"
                value={shot.cameraMove}
                onChange={(e) => applyMove(e.target.value)}
                className="min-h-[38px] w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-2"
              >
                {CAMERA_MOVES.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}（{m.id}）</option>
                ))}
              </select>
            </label>
          </div>

          <div className="mt-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13.5px] font-medium">相机关键帧</span>
              <span className="text-[12.5px] text-[var(--dim)]">播放头在本镜头 {shotLocal.toFixed(1)}s</span>
              <button type="button" onClick={addKeyframeHere} data-tip="打关键帧：把播放头这一刻的机位存成一个相机关键帧，相机按关键帧依次走" className="ml-auto min-h-[38px] rounded-md bg-[var(--accent)] px-3 text-[13.5px] font-semibold text-white">
                ◆ 在此处打关键帧
              </button>
            </div>
            {shot.cameraKeyframes.length > 0 ? (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {shot.cameraKeyframes.map((k) => (
                  <span key={k.id} className="flex items-center gap-1 rounded-full bg-[var(--surface-alt)] py-1 pl-3 pr-1.5 text-[12.5px]">
                    <button type="button" onClick={() => seek(shot.startSec + k.timeSec)} data-tip="跳到关键帧：播放头跳到这个关键帧的时刻" aria-label={`跳到关键帧 ${k.timeSec} 秒`}>
                      ◆ {k.timeSec.toFixed(1)}s · FOV {Math.round(k.fov)}
                    </button>
                    <button
                      type="button"
                      aria-label={`删除关键帧 ${k.timeSec} 秒`}
                      data-tip="删除关键帧：删掉这个相机关键帧"
                      onClick={() => updateDoc((d) => {
                        const s = d.shots.find((x) => x.id === shot.id);
                        if (s) s.cameraKeyframes = s.cameraKeyframes.filter((x) => x.id !== k.id);
                      })}
                      className="flex h-6 w-6 items-center justify-center rounded-full text-[var(--dim)]"
                    >
                      ✕
                    </button>
                  </span>
                ))}
                <button
                  type="button"
                  className="min-h-[32px] rounded-full px-2.5 text-[12.5px] text-[var(--dim)] underline underline-offset-2"
                  data-tip="清除全部：删掉这个镜头的全部相机关键帧"
                  onClick={() => updateDoc((d) => {
                    const s = d.shots.find((x) => x.id === shot.id);
                    if (s) s.cameraKeyframes = [];
                  })}
                >
                  清除全部
                </button>
              </div>
            ) : (
              <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--dim)]">
                暂无关键帧：本镜头按「起始机位 → 结束机位」自动插值（球面插值）。切换上方「运镜」会按该运镜的预设、由起始机位推导出结束机位，每种运镜播出来都不一样。切到机位视角拖动画面，是把当前时刻的机位存成关键帧；打下关键帧后，相机改按「起始机位 → 关键帧 → 结束机位」的控制点序列走。
              </p>
            )}
          </div>

          <div className="mt-3.5">
            <span className="text-[13.5px] font-medium">机位轨迹</span>
            {/* 给已有的机位直接加轨迹（owner 2026-11-18）：不用再走
                新建机位的「摄影机创建」，点一下就对当前机位进入
                点线点绘制；已有轨迹时是重绘，完成会替换旧轨迹。 */}
            <div className="mt-2 flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => onStartCamDraw(shot, "position")}
                data-tip={
                  shot.cameraPath
                    ? "重绘摄像机路径：给当前机位重新画一条机位轨迹，完成会替换现在这条，不新建机位"
                    : "绘制摄像机路径：给当前机位画一条机位轨迹，在地面上逐个点击放点，不新建机位"
                }
                className="min-h-[38px] rounded-md bg-[var(--surface-alt)] px-3 text-[13.5px]"
              >
                ⌖ {shot.cameraPath ? "重绘摄像机路径" : "绘制摄像机路径"}
              </button>
              <button
                type="button"
                onClick={() => onStartCamDraw(shot, "target")}
                data-tip={
                  shot.cameraTargetPath
                    ? "重绘注视点轨迹：给当前机位重新画一条注视点轨迹，完成会替换现在这条，不新建机位"
                    : "绘制注视点轨迹：给当前机位画一条注视点轨迹，沿人物要走的路线点，机位一路跟着看，不新建机位"
                }
                className="min-h-[38px] rounded-md bg-[var(--surface-alt)] px-3 text-[13.5px]"
              >
                ◎ {shot.cameraTargetPath ? "重绘注视点轨迹" : "绘制注视点轨迹"}
              </button>
            </div>
            {shot.cameraPath || shot.cameraTargetPath ? (
              <div className="mt-1.5 space-y-1.5">
                {shot.cameraPath && (
                  <p className="flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--dim)]">
                    <span>摄像机路径：{shot.cameraPath.length} 个点，播放时机位沿这条线走（舞台上青色线）</span>
                    <button
                      type="button"
                      className="min-h-[30px] rounded-full px-2.5 underline underline-offset-2"
                      data-tip="编辑摄像机路径：在舞台上拖动轨迹的点改路线（加点、删点都可以），机位的起止位置不动"
                      aria-label="编辑摄像机路径"
                      onClick={() => onEditCamPath(shot.id, "position")}
                    >
                      编辑点
                    </button>
                    <button
                      type="button"
                      className="min-h-[30px] rounded-full px-2.5 underline underline-offset-2"
                      data-tip="删除摄像机路径：只删这条机位轨迹，机位和它的起止位置都保留，播放恢复按起止机位插值"
                      aria-label="删除摄像机路径"
                      onClick={() => onDeleteCamPath(shot.id, "position")}
                    >
                      删除轨迹
                    </button>
                  </p>
                )}
                {shot.cameraTargetPath && (
                  <p className="flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--dim)]">
                    <span>注视点轨迹：{shot.cameraTargetPath.length} 个点，播放时机位一路看向这条线（舞台上橙色线）</span>
                    <button
                      type="button"
                      className="min-h-[30px] rounded-full px-2.5 underline underline-offset-2"
                      data-tip="编辑注视点轨迹：在舞台上拖动轨迹的点改路线（加点、删点都可以），机位的起止位置不动"
                      aria-label="编辑注视点轨迹"
                      onClick={() => onEditCamPath(shot.id, "target")}
                    >
                      编辑点
                    </button>
                    <button
                      type="button"
                      className="min-h-[30px] rounded-full px-2.5 underline underline-offset-2"
                      data-tip="删除注视点轨迹：只删这条轨迹，机位和它的起止位置都保留，注视点恢复按起止插值"
                      aria-label="删除注视点轨迹"
                      onClick={() => onDeleteCamPath(shot.id, "target")}
                    >
                      删除轨迹
                    </button>
                  </p>
                )}
              </div>
            ) : (
              <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--dim)]">
                暂无轨迹：点上面的「绘制摄像机路径」或「绘制注视点轨迹」，在地面上逐个点击放点就能给当前机位画出要走的路线，不用新建机位。
              </p>
            )}
          </div>

          <div className="mt-3.5 flex flex-wrap gap-1.5">
            <button
              type="button"
              className="min-h-[38px] rounded-md bg-[var(--surface-alt)] px-3 text-[13.5px]"
              data-tip="前移：把这个镜头往前挪一位"
              onClick={() => {
                const idx = doc.shots.findIndex((x) => x.id === shot.id);
                if (idx <= 0) return;
                updateDoc((d) => {
                  const [s] = d.shots.splice(idx, 1);
                  if (s) d.shots.splice(idx - 1, 0, s);
                });
              }}
            >
              ↑ 前移
            </button>
            <button
              type="button"
              className="min-h-[38px] rounded-md bg-[var(--surface-alt)] px-3 text-[13.5px]"
              data-tip="后移：把这个镜头往后挪一位"
              onClick={() => {
                const idx = doc.shots.findIndex((x) => x.id === shot.id);
                if (idx < 0 || idx >= doc.shots.length - 1) return;
                updateDoc((d) => {
                  const [s] = d.shots.splice(idx, 1);
                  if (s) d.shots.splice(idx + 1, 0, s);
                });
              }}
            >
              ↓ 后移
            </button>
            <button
              type="button"
              className="min-h-[38px] rounded-md bg-[#3d2620] px-3 text-[13.5px] text-[#dfa08c]"
              data-tip="删除镜头：删掉这个镜头（至少要留一个镜头）"
              disabled={doc.shots.length <= 1}
              onClick={() => {
                updateDoc((d) => { d.shots = d.shots.filter((x) => x.id !== shot.id); });
                showToast("已删除镜头");
              }}
            >
              删除镜头
            </button>
          </div>
          {shot.notes && <p className="mt-3 text-[13px] leading-relaxed text-[var(--dim)]">场记：{shot.notes}</p>}
        </div>
      )}
    </div>
  );
}

function ActionsPanel({
  doc, selectedShot, onSelectShot, updateDoc, time, showToast, onCreatePerson, onCreateCamera,
}: {
  doc: SceneDoc;
  selectedShot: Shot | null;
  onSelectShot: (s: Shot) => void;
  updateDoc: UpdateDoc;
  time: number;
  showToast: (m: string) => void;
  onCreatePerson: () => void;
  onCreateCamera: () => void;
}) {
  const [newEl, setNewEl] = useState("");
  const [newAction, setNewAction] = useState("walk");
  const [newDur, setNewDur] = useState(2.5);
  const shot = selectedShot;
  const mannequins = doc.elements.filter((e) => e.kind === "mannequin");

  if (!shot) {
    return (
      <div>
        <p className="text-[14px] text-[var(--dim)]">先选一个镜头，再给它排动作。</p>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {doc.shots.map((s) => (
            <button key={s.id} type="button" onClick={() => onSelectShot(s)} data-tip={`选中镜头：给「${s.name}」排动作`} className="min-h-[38px] rounded-md bg-[var(--surface-alt)] px-3 text-[13.5px]">
              {s.name}
            </button>
          ))}
        </div>
      </div>
    );
  }

  const capturePoint = (clip: ActionClip, which: "from" | "to") => {
    const ev = evaluate(doc, time);
    const st = ev.elements.get(clip.elementId);
    if (!st) return;
    updateDoc((d) => {
      const s = d.shots.find((x) => x.id === shot.id);
      const c = s?.actions.find((a) => a.id === clip.id);
      if (!c) return;
      if (which === "from") {
        c.from = { ...st.position };
        c.fromRotY = Math.round(st.rotationDeg.y);
      } else {
        c.to = { ...st.position };
        c.toRotY = Math.round(st.rotationDeg.y);
      }
    });
    showToast(which === "from" ? "已把人物当前站位记为动作起点" : "已把人物当前站位记为动作终点");
  };

  const addClip = () => {
    const elId = newEl || mannequins[0]?.id;
    if (!elId) return;
    const el = doc.elements.find((e) => e.id === elId);
    if (!el) return;
    // Same placement rule as the 添加动作 dialog: this shot has no
    // actions yet → the clip goes INTO this shot and spans it fully;
    // it already has actions → a NEW shot right after (same camera),
    // starting from where the element ends THIS shot. Existing clips
    // are never overwritten or joined.
    const intoCurrent = shot.actions.length === 0;
    const evAnchor = evaluate(
      doc,
      intoCurrent ? shot.startSec + 0.001 : shot.startSec + shot.durationSec - 0.001,
    );
    const stAnchor = evAnchor.elements.get(elId);
    const from = stAnchor ? { x: stAnchor.position.x, y: 0, z: stAnchor.position.z } : { ...el.position, y: 0 };
    const anchorRot: Vec3 = stAnchor ? { ...stAnchor.rotationDeg } : { ...el.rotationDeg };
    const rotY = anchorRot.y;
    // Clip length: filling this shot → the shot's own duration; the
    // follow-up shot → the form's duration, and the new shot is built
    // exactly that long (clip and shot always the same length).
    const clipDur = intoCurrent
      ? Math.round(shot.durationSec * 10) / 10
      : Math.min(Math.max(newDur, 0.4), 12);
    // No trajectory is set from this form, so the action plays IN
    // PLACE (owner's rule, 2026-11-17): to == from even for locomotion
    // — the figure performs where it stands and only moves along a
    // trajectory the user draws or marks. 转身 turns 180° in place
    // via fromRotY→toRotY; 边走边转身 turns 90° in place.
    const to = { ...from };
    const toRotY =
      newAction === "turn" ? rotY + 180 : newAction === "walk-turn" ? rotY + 90 : rotY;
    const clip: ActionClip = {
      id: uid("act"),
      elementId: elId,
      action: newAction,
      startSec: 0,
      durationSec: clipDur,
      from,
      to,
      fromRotY: rotY,
      toRotY,
    };
    if (intoCurrent) {
      updateDoc((d) => {
        const s = d.shots.find((x) => x.id === shot.id);
        if (s) s.actions.push(clip);
      });
      showToast(`已把 ${el.name} 的「${ACTION_LABELS[newAction]}」放进当前分镜「${shot.name}」，片段和分镜一样长（${clipDur.toFixed(1)} 秒）`);
      return;
    }
    const states = JSON.parse(JSON.stringify(shot.elementStates)) as Shot["elementStates"];
    const prev = states[elId];
    states[elId] = {
      position: { x: from.x, y: 0, z: from.z },
      rotationDeg: { ...anchorRot },
      poseId: prev?.poseId ?? el.poseId ?? "stand",
      ...(prev?.rootY != null ? { rootY: prev.rootY } : {}),
    };
    const ns: Shot = {
      id: uid("shot"),
      name: `分镜${doc.shots.length + 1}`,
      startSec: shot.startSec + shot.durationSec,
      durationSec: Math.round(Math.min(Math.max(clipDur, 0.5), 12.5) * 10) / 10,
      cameraMove: shot.cameraMove,
      cameraStart: JSON.parse(JSON.stringify(shot.cameraStart)) as CamState,
      cameraEnd: JSON.parse(JSON.stringify(shot.cameraEnd)) as CamState,
      cameraKeyframes: JSON.parse(JSON.stringify(shot.cameraKeyframes)) as Shot["cameraKeyframes"],
      elementStates: states,
      actions: [clip],
      notes: `沿用机位：${shot.name}`,
    };
    updateDoc((d) => {
      const idx = d.shots.findIndex((x) => x.id === shot.id);
      if (idx >= 0) d.shots.splice(idx + 1, 0, ns);
      else d.shots.push(ns);
    });
    onSelectShot(ns);
    showToast(`「${shot.name}」里已有动作，已新建分镜「${ns.name}」（接在后面）：${el.name} 的「${ACTION_LABELS[newAction]}」放进新分镜，原分镜的动作没动`);
  };

  return (
    <div>
      <p className="text-[13.5px] text-[var(--dim)]">
        当前镜头：<span className="font-medium text-[var(--text)]">{shot.name}</span>（{shot.durationSec.toFixed(1)}s）。动作片段在镜头时间轴内起止，行走/奔跑自动生成步态。
      </p>
      <div className="mt-3 space-y-2">
        {shot.actions.length === 0 && (
          <div className="rounded-md border border-dashed border-[var(--border)] px-4 py-4 text-center">
            <p className="text-[14px] font-medium">当前没有可编排对象</p>
            <p className="mt-1 text-[12.5px] text-[var(--dim)]">
              本镜头暂无动作片段。先创建机位或人物，完成后会自动返回这里开始编排；也可以用下方表单直接添加动作。
            </p>
            <div className="mt-2.5 flex justify-center gap-1.5">
              <button
                type="button"
                onClick={onCreatePerson}
                data-tip="创建人物：在场景中央新建一个人物"
                className="min-h-[36px] rounded-md border border-[var(--border)] bg-[var(--surface)] px-3.5 text-[13px]"
              >
                ＋ 创建人物
              </button>
              <button
                type="button"
                onClick={onCreateCamera}
                data-tip="创建机位：从当前导演视角新建一个机位"
                className="min-h-[36px] rounded-md border border-[var(--border)] bg-[var(--surface)] px-3.5 text-[13px]"
              >
                ＋ 创建机位
              </button>
            </div>
          </div>
        )}
        {shot.actions.map((clip) => {
          const el = doc.elements.find((e) => e.id === clip.elementId);
          return (
            <div key={clip.id} className="rounded-md border border-[var(--border)] bg-[var(--bg)] p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{el?.name ?? "?"}</span>
                <span className="rounded bg-[var(--accent)]/15 px-2 py-0.5 text-[12.5px] font-medium text-[var(--accent)]">
                  {actionDisplayName(doc, clip.action)}
                </span>
                <span className="font-mono text-[12px] text-[var(--dim)]">
                  {clip.startSec.toFixed(1)}s → {(clip.startSec + clip.durationSec).toFixed(1)}s
                </span>
                <button
                  type="button"
                  aria-label={`删除动作 ${actionDisplayName(doc, clip.action)}`}
                  data-tip="删除动作：删掉这个动作片段"
                  className="ml-auto flex h-8 w-8 items-center justify-center rounded-full text-[var(--dim)]"
                  onClick={() => updateDoc((d) => {
                    const s = d.shots.find((x) => x.id === shot.id);
                    if (s) s.actions = s.actions.filter((a) => a.id !== clip.id);
                  })}
                >
                  ✕
                </button>
              </div>
              <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
                <Slider label="开始" value={clip.startSec} min={0} max={Math.max(shot.durationSec - 0.5, 0)} step={0.1} unit="s"
                  onCommit={(v) => updateDoc((d) => {
                    const c = d.shots.find((x) => x.id === shot.id)?.actions.find((a) => a.id === clip.id);
                    if (c) c.startSec = v;
                  }, { gestureKey: `clipstart-${clip.id}` })} />
                <Slider label="时长" value={clip.durationSec} min={0.4} max={shot.durationSec} step={0.1} unit="s"
                  onCommit={(v) => updateDoc((d) => {
                    const c = d.shots.find((x) => x.id === shot.id)?.actions.find((a) => a.id === clip.id);
                    if (c) c.durationSec = v;
                  }, { gestureKey: `clipdur-${clip.id}` })} />
                <label className="block">
                  <span className="mb-1 block text-[13px] text-[var(--dim)]">动作</span>
                  <select
                    aria-label="动作类型"
                    value={clip.action}
                    onChange={(e) => updateDoc((d) => {
                      const c = d.shots.find((x) => x.id === shot.id)?.actions.find((a) => a.id === clip.id);
                      if (c) c.action = e.target.value;
                    })}
                    className="min-h-[38px] w-full rounded-md border border-[var(--border)] bg-[var(--surface)] px-2"
                  >
                    {Object.entries(ACTION_LABELS).map(([id, label]) => (
                      <option key={id} value={id}>{label}</option>
                    ))}
                  </select>
                </label>
                <div className="flex items-end gap-1.5 pb-0.5">
                  <button type="button" onClick={() => capturePoint(clip, "from")} data-tip="起点＝当前站位：把人物现在的站位记成这个动作的起点" className="min-h-[38px] flex-1 rounded-md bg-[var(--surface-alt)] px-2 text-[12.5px]">
                    起点＝当前站位
                  </button>
                  <button type="button" onClick={() => capturePoint(clip, "to")} data-tip="终点＝当前站位：把人物现在的站位记成这个动作的终点（先把人物拖到目标点再点）" className="min-h-[38px] flex-1 rounded-md bg-[var(--surface-alt)] px-2 text-[12.5px]">
                    终点＝当前站位
                  </button>
                </div>
              </div>
              <p className="mt-1.5 font-mono text-[11.5px] text-[var(--dim)]">
                {clip.from.x.toFixed(1)}, {clip.from.z.toFixed(1)} → {clip.to.x.toFixed(1)}, {clip.to.z.toFixed(1)}（地面坐标，米）
              </p>
            </div>
          );
        })}
      </div>

      <div className="mt-4 border-t border-[var(--border)] pt-3.5">
        <span className="text-[13.5px] font-medium">新增动作片段</span>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className="block">
            <span className="mb-1 block text-[12.5px] text-[var(--dim)]">人物</span>
            <select
              aria-label="动作人物"
              value={newEl || mannequins[0]?.id || ""}
              onChange={(e) => setNewEl(e.target.value)}
              className="min-h-[40px] rounded-md border border-[var(--border)] bg-[var(--bg)] px-2"
            >
              {mannequins.map((m) => (
                <option key={m.id} value={m.id}>{m.name}</option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-[12.5px] text-[var(--dim)]">动作</span>
            <select
              aria-label="新动作类型"
              value={newAction}
              onChange={(e) => setNewAction(e.target.value)}
              className="min-h-[40px] rounded-md border border-[var(--border)] bg-[var(--bg)] px-2"
            >
              {Object.entries(ACTION_LABELS).map(([id, label]) => (
                <option key={id} value={id}>{label}</option>
              ))}
            </select>
          </label>
          <label className="block w-28">
            <span className="mb-1 block text-[12.5px] text-[var(--dim)]">时长（秒）</span>
            <input
              type="number"
              aria-label="新动作时长"
              min={0.4}
              max={12}
              step={0.1}
              value={newDur}
              onChange={(e) => setNewDur(parseFloat(e.target.value) || 1)}
              className="min-h-[40px] w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-2"
            />
          </label>
          <button type="button" onClick={addClip} data-tip="添加动作：把选的人物和动作加进分镜（放当前分镜还是新分镜，看下面说明）" className="min-h-[40px] rounded-md bg-[var(--accent)] px-4 font-semibold text-[#10222a]">
            ＋ 添加动作
          </button>
        </div>
        <p className="mt-2 text-[12.5px] leading-relaxed text-[var(--dim)]">
          点「＋ 添加动作」：当前分镜里还没有动作时，新动作直接放进当前分镜、和分镜一样长；已有动作时，才在后面自动新建一个分镜（沿用当前机位）放新动作，人物从本分镜结束时的站位接着演，原分镜里的动作原样保留、不会被覆盖（这时上面的时长决定新片段和新分镜的长度）。行走类动作（散步、慢走、行走、快走、奔跑、后退、边走边转身）默认在原地表演，不会自己往前走；给人物画了轨迹，人物才沿轨迹移动——在已有动作片段上画轨迹，轨迹直接绑到那个片段上（动作和时长不变），不会再叠出一个新动作；没有动作片段时画轨迹，会先弹框让你选动作（不默认行走），选好才新建带轨迹的片段，选好的动作之后还能在片段的「动作」里改。转身原地转 180°。想走直线，先把人物拖到目标点，再对片段点「终点＝当前站位」；带路径的片段在时间轴选中后点「✎ 编辑点」改路线，点「删除轨迹」只删轨迹、片段保留。时间轴上按住片段左右拖可以整段移动（时长不变），拖片段左右两边改时长。
        </p>
      </div>
    </div>
  );
}

/** One-click scene styles （一键换风格，Atlas-style): each style is a
    bundle of the environment's own light / color / fog fields — the
    look changes through lighting, palette and fog only; no element is
    touched and nothing is re-textured. */
const SCENE_STYLES: { id: string; name: string; desc: string; env: Partial<SceneDoc["environment"]> }[] = [
  {
    id: "sunny", name: "阳光", desc: "明亮日光 · 低雾 · 通透",
    env: {
      mood: "day", keyColor: "#fff3d6", keyIntensity: 3.0, keyAngleDeg: 35, keyPitchDeg: 58,
      ambientIntensity: 0.95, fogDensity: 0.003, bgColor: "#5b7a99", groundColor: "#2c3644",
      exposure: 1.08, rain: false, fillColor: "#dfeaf5", fillIntensity: 0.7, rimColor: "#ffe9c4", rimIntensity: 0.7,
    },
  },
  {
    id: "rainy", name: "雨天", desc: "落雨 · 湿冷灰蓝 · 浓雾",
    env: {
      mood: "night", keyColor: "#9db8cc", keyIntensity: 1.5, keyAngleDeg: -40, keyPitchDeg: 48,
      ambientIntensity: 0.5, fogDensity: 0.03, bgColor: "#2c3a4a", groundColor: "#141a21",
      exposure: 0.95, rain: true, fillColor: "#aebfd0", fillIntensity: 0.5, rimColor: "#7d9db5", rimIntensity: 0.9,
    },
  },
  {
    id: "lantern", name: "灯笼夜", desc: "暖橙夜光 · 灯火氛围",
    env: {
      mood: "night", keyColor: "#ff9a3c", keyIntensity: 2.4, keyAngleDeg: -30, keyPitchDeg: 42,
      ambientIntensity: 0.34, fogDensity: 0.02, bgColor: "#241a2e", groundColor: "#1a1420",
      exposure: 1.16, rain: false, fillColor: "#ff8a5c", fillIntensity: 0.55, rimColor: "#ff7a4d", rimIntensity: 1.3,
    },
  },
  {
    id: "gouache", name: "水粉", desc: "柔和粉彩 · 哑光纸感",
    env: {
      mood: "day", keyColor: "#ffe8d9", keyIntensity: 2.2, keyAngleDeg: 20, keyPitchDeg: 52,
      ambientIntensity: 1.05, fogDensity: 0.007, bgColor: "#a8bfc9", groundColor: "#8a927f",
      exposure: 1.22, rain: false, fillColor: "#ffffff", fillIntensity: 0.9, rimColor: "#f5d9c4", rimIntensity: 0.5,
    },
  },
  {
    id: "anime", name: "青绿动漫风", desc: "青绿山水色 · 清亮",
    env: {
      mood: "day", keyColor: "#eafff2", keyIntensity: 2.8, keyAngleDeg: 42, keyPitchDeg: 55,
      ambientIntensity: 0.9, fogDensity: 0.009, bgColor: "#5f8f7a", groundColor: "#3f6b52",
      exposure: 1.18, rain: false, fillColor: "#d9ffe9", fillIntensity: 0.7, rimColor: "#b8ffd9", rimIntensity: 1.0,
    },
  },
];

function EnvPanel({ doc, updateDoc }: { doc: SceneDoc; updateDoc: UpdateDoc }) {
  const env = doc.environment;
  // Sliders pass a gestureKey (one undo step per drag); discrete picks
  // (preset, toggles, colors) omit it and each push their own undo step.
  // Any manual environment edit clears the one-click style marker (the
  // look no longer matches the style exactly); applying a style passes
  // `style` in the patch itself.
  const set = (patch: Partial<SceneDoc["environment"]>, gestureKey?: string) =>
    updateDoc((d) => {
      Object.assign(d.environment, patch);
      if (!("style" in patch)) d.environment.style = undefined;
    }, gestureKey ? { gestureKey } : undefined);
  // Every mood's backdrop is pure black （黑底）— the mood drives lights,
  // not the background color.
  const MOOD_BG: Record<SceneDoc["environment"]["mood"], string> = {
    night: "#263449",
    dusk: "#263449",
    day: "#263449",
  };
  const presetId = ENV_PRESETS.find((p) => p.name === env.preset)?.id ?? "cafe";
  return (
    <div>
      <div>
        <span className="mb-1 block text-[13px] text-[var(--dim)]">场景风格（一键换）</span>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="场景风格">
          {SCENE_STYLES.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-pressed={env.style === s.id}
              data-tip={`场景风格 · ${s.name}：${s.desc}，点一下整场换氛围`}
              onClick={() => set({ ...s.env, style: s.id, preset: undefined })}
              className={`min-h-[38px] rounded-md px-3.5 text-[13.5px] ${
                env.style === s.id
                  ? "bg-[var(--accent)] font-semibold text-[#10222a]"
                  : "bg-[var(--surface-alt)] hover:text-[var(--text)]"
              }`}
            >
              {s.name}
            </button>
          ))}
        </div>
        <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--dim)]">
          点一下整场换氛围：靠灯光、配色和雾效实现，不动场景里的任何元素，也不是贴图重建。手动改下面的环境项后，风格标记自动取消。
        </p>
      </div>

      <label className="mt-4 block">
        <span className="mb-1 block text-[13px] text-[var(--dim)]">环境预设</span>
        <select
          aria-label="环境预设"
          value={presetId}
          onChange={(e) => {
            const preset = ENV_PRESETS.find((p) => p.id === e.target.value);
            if (preset) set({ ...preset.env });
          }}
          className="min-h-[40px] w-full rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-3 text-[14px]"
        >
          {ENV_PRESETS.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
          {env.preset === "平面背景" && <option value="flat">平面背景（纯色）</option>}
        </select>
      </label>

      <div className="mt-3.5 space-y-2.5">
        <div className="flex items-center gap-2">
          <span className="w-[72px] shrink-0 text-[13.5px]">背景颜色</span>
          <input
            type="color"
            aria-label="背景颜色"
            value={env.bgColor ?? MOOD_BG[env.mood]}
            onChange={(e) => set({ bgColor: e.target.value, preset: undefined }, "env-bg")}
            className="h-9 w-11 shrink-0 cursor-pointer rounded-md border border-[var(--border)] bg-transparent p-0.5"
          />
          <span className="rounded bg-[var(--surface-alt)] px-2 py-1.5 font-mono text-[12px] uppercase">
            {env.bgColor ?? MOOD_BG[env.mood]}
          </span>
          {env.bgColor && (
            <button
              type="button"
              className="text-[12px] text-[var(--dim)] underline underline-offset-2"
              data-tip="回氛围色：背景颜色恢复成跟着氛围走"
              onClick={() => set({ bgColor: undefined })}
            >
              回氛围色
            </button>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className="w-[72px] shrink-0 text-[13.5px]">地面颜色</span>
          <input
            type="color"
            aria-label="地面颜色"
            value={env.groundColor ?? "#1f2634"}
            onChange={(e) => set({ groundColor: e.target.value }, "env-ground")}
            className="h-9 w-11 shrink-0 cursor-pointer rounded-md border border-[var(--border)] bg-transparent p-0.5"
          />
          <span className="rounded bg-[var(--surface-alt)] px-2 py-1.5 font-mono text-[12px] uppercase">
            {env.groundColor ?? "默认"}
          </span>
          {env.groundColor && (
            <button
              type="button"
              className="text-[12px] text-[var(--dim)] underline underline-offset-2"
              data-tip="回默认：地面颜色恢复默认"
              onClick={() => set({ groundColor: undefined })}
            >
              回默认
            </button>
          )}
        </div>
      </div>

      <div className="mt-2 divide-y divide-[var(--border)]">
        <Toggle label="显示地面" checked={env.showGround ?? true} onChange={(v) => set({ showGround: v })} />
        <Toggle label="显示网格" checked={env.showGrid ?? true} onChange={(v) => set({ showGrid: v })} />
        <Toggle
          label="下雨"
          checked={env.rain ?? (env.preset === "雨夜咖啡馆")}
          onChange={(v) => set({ rain: v })}
        />
      </div>

      <div className="mt-3 space-y-3">
        <Slider label="地面不透明度" value={Math.round((env.groundOpacity ?? 1) * 100)} min={0} max={100} step={1} unit="%"
          onCommit={(v) => set({ groundOpacity: v / 100 }, "env-gop")} />
        <Slider label="曝光" value={env.exposure ?? 1.12} min={0.3} max={2} step={0.01}
          onCommit={(v) => set({ exposure: v }, "env-exp")} />
      </div>

      <h3 className="mt-5 border-t border-[var(--border)] pt-3.5 text-[14.5px] font-semibold">主光</h3>
      <div className="mt-2.5 flex items-center gap-2">
        <span className="w-[72px] shrink-0 text-[13.5px]">灯光颜色</span>
        <input
          type="color"
          aria-label="主光颜色"
          value={env.keyColor}
          onChange={(e) => set({ keyColor: e.target.value }, "env-keycolor")}
          className="h-9 w-11 shrink-0 cursor-pointer rounded-md border border-[var(--border)] bg-transparent p-0.5"
        />
        <span className="rounded bg-[var(--surface-alt)] px-2 py-1.5 font-mono text-[12px] uppercase">{env.keyColor}</span>
        {KEY_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            aria-label={`主光色 ${c}`}
            aria-pressed={env.keyColor === c}
            data-tip={`主光颜色：把主光染成 ${c}`}
            onClick={() => set({ keyColor: c })}
            className={`h-7 w-7 rounded-md border-2 ${env.keyColor === c ? "border-[var(--text)]" : "border-transparent"}`}
            style={{ background: c }}
          />
        ))}
      </div>
      <div className="mt-3 space-y-3">
        <Slider label="强度" value={env.keyIntensity} min={0} max={5} step={0.1}
          onCommit={(v) => set({ keyIntensity: v }, "env-key")} />
        <Slider label="水平角度" value={env.keyAngleDeg ?? -54} min={-180} max={180} step={1} unit="°"
          onCommit={(v) => set({ keyAngleDeg: v }, "env-keyangle")} />
        <Slider label="仰角" value={env.keyPitchDeg ?? 51} min={5} max={85} step={1} unit="°"
          onCommit={(v) => set({ keyPitchDeg: v }, "env-keypitch")} />
      </div>
      <div className="mt-1">
        <Toggle label="阴影" checked={env.keyShadow ?? true} onChange={(v) => set({ keyShadow: v })} />
      </div>

      <h3 className="mt-5 border-t border-[var(--border)] pt-3.5 text-[14.5px] font-semibold">补光</h3>
      <div className="mt-2.5 flex items-center gap-2">
        <span className="w-[72px] shrink-0 text-[13.5px]">灯光颜色</span>
        <input
          type="color"
          aria-label="补光颜色"
          value={env.fillColor ?? "#ffffff"}
          onChange={(e) => set({ fillColor: e.target.value }, "env-fillcolor")}
          className="h-9 w-11 shrink-0 cursor-pointer rounded-md border border-[var(--border)] bg-transparent p-0.5"
        />
        <span className="rounded bg-[var(--surface-alt)] px-2 py-1.5 font-mono text-[12px] uppercase">{env.fillColor ?? "#FFFFFF"}</span>
      </div>
      <div className="mt-3">
        <Slider label="强度" value={env.fillIntensity ?? 0} min={0} max={4} step={0.1}
          onCommit={(v) => set({ fillIntensity: v }, "env-fill")} />
      </div>
      <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">补光从主光对侧打来，提亮暗部；强度为 0 时关闭（默认）。</p>

      <h3 className="mt-5 border-t border-[var(--border)] pt-3.5 text-[14.5px] font-semibold">轮廓光</h3>
      <div className="mt-2.5 flex items-center gap-2">
        <span className="w-[72px] shrink-0 text-[13.5px]">灯光颜色</span>
        <input
          type="color"
          aria-label="轮廓光颜色"
          value={env.rimColor ?? "#ffffff"}
          onChange={(e) => set({ rimColor: e.target.value }, "env-rimcolor")}
          className="h-9 w-11 shrink-0 cursor-pointer rounded-md border border-[var(--border)] bg-transparent p-0.5"
        />
        <span className="rounded bg-[var(--surface-alt)] px-2 py-1.5 font-mono text-[12px] uppercase">{env.rimColor ?? "随氛围"}</span>
        {env.rimColor && (
          <button
            type="button"
            className="text-[12px] text-[var(--dim)] underline underline-offset-2"
            data-tip="回氛围默认：轮廓光的颜色和强度恢复成跟着氛围走"
            onClick={() => set({ rimColor: undefined, rimIntensity: undefined })}
          >
            回氛围默认
          </button>
        )}
      </div>
      <div className="mt-3">
        <Slider label="强度" value={env.rimIntensity ?? 1.1} min={0} max={4} step={0.1}
          onCommit={(v) => set({ rimIntensity: v }, "env-rim")} />
      </div>
      <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">轮廓光从场景后方打来，勾出人物与物体的边缘；不设时跟随氛围（雨夜偏蓝、黄昏偏橙）。</p>

      <h3 className="mt-5 border-t border-[var(--border)] pt-3.5 text-[14.5px] font-semibold">氛围</h3>
      <div className="mt-2.5 flex flex-wrap gap-1.5" role="group" aria-label="时段氛围">
        {(
          [
            ["night", "🌙 雨夜"],
            ["dusk", "🌇 黄昏"],
            ["day", "☀️ 白天"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={env.mood === id}
            data-tip={
              id === "night"
                ? "氛围 · 雨夜：夜里偏蓝的灯光氛围（背景保持黑底）"
                : id === "dusk"
                  ? "氛围 · 黄昏：暖橙低角度的黄昏氛围"
                  : "氛围 · 白天：明亮的日光氛围"
            }
            onClick={() => set({ mood: id })}
            className={`min-h-[38px] rounded-md px-3.5 text-[13.5px] ${env.mood === id ? "bg-[var(--accent)] font-semibold text-[#10222a]" : "bg-[var(--surface-alt)]"}`}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="mt-3 grid grid-cols-1 gap-x-5 gap-y-3 sm:grid-cols-2">
        <Slider label="环境光强度" value={env.ambientIntensity} min={0} max={1.2} step={0.05}
          onCommit={(v) => set({ ambientIntensity: v }, "env-amb")} />
        <Slider label="雾浓度" value={env.fogDensity} min={0} max={0.08} step={0.004}
          onCommit={(v) => set({ fogDensity: v }, "env-fog")} />
      </div>
      <p className="mt-3 text-[12.5px] leading-relaxed text-[var(--dim)]">
        以上全部实时作用于 3D 视口：背景 / 地面颜色、地面显隐与不透明度、曝光、网格开关，以及三灯系统——主光（颜色 / 强度 / 水平角度 / 仰角 / 阴影）、补光与轮廓光（颜色 / 强度）。
      </p>
    </div>
  );
}

interface QuickCommand {
  label: string;
  desc: string;
  cmd: { tool: string; args: Record<string, unknown> };
  /** Set when the command's target no longer exists — button disabled. */
  unavailable?: string;
}

function AiPanel({
  doc, selectedShot, applyAiCommand,
}: {
  doc: SceneDoc;
  selectedShot: Shot | null;
  applyAiCommand: (cmd: { tool: string; args: Record<string, unknown> }, label: string) => void;
}) {
  // Commands resolve their targets against the CURRENT scene: if 林晚 was
  // deleted, her command is disabled with the reason shown, instead of
  // executing as a no-op and still toasting success.
  const linwan = doc.elements.find((e) => e.id === "el-linwan") ?? doc.elements.find((e) => e.name === "林晚");
  const chenmo = doc.elements.find((e) => e.id === "el-chenmo") ?? doc.elements.find((e) => e.name === "陈默");
  const commands: QuickCommand[] = [
    {
      label: "让林晚在本镜头挥手",
      desc: "set_pose → 当前镜头的姿态覆盖",
      cmd: { tool: "set_pose", args: { elementId: linwan?.id ?? "el-linwan", poseId: "wave" } },
      unavailable: linwan ? undefined : "林晚已不在场景中",
    },
    {
      label: "让陈默走到窗前",
      desc: "move_element → 场景级位置（1.3, -2.2），朝向林晚",
      cmd: { tool: "move_element", args: { elementId: chenmo?.id ?? "el-chenmo", to: { x: 1.3, y: 0, z: -2.2 }, rotY: -35 } },
      unavailable: chenmo ? undefined : "陈默已不在场景中",
    },
    {
      label: "把选中镜头改成环绕运镜",
      desc: "set_camera_move → orbit（按环绕预设重设起止机位，清除关键帧）",
      cmd: { tool: "set_camera_move", args: { shotId: selectedShot?.id ?? "", move: "orbit" } },
      unavailable: selectedShot ? undefined : "未选中镜头",
    },
    {
      label: "在播放头处给选中镜头打相机关键帧",
      desc: "add_camera_keyframe → 抓取当前评估机位",
      cmd: { tool: "add_camera_keyframe", args: { shotId: selectedShot?.id ?? "" } },
      unavailable: selectedShot ? undefined : "未选中镜头",
    },
    {
      label: "在吧台旁新增一名服务员",
      desc: "add_element → mannequin 素模（参数 kind/name 真实生效）",
      cmd: { tool: "add_element", args: { kind: "mannequin", name: "服务员" } },
    },
  ];
  return (
    <div>
      <p className="text-[13.5px] leading-relaxed text-[var(--dim)]">
        先说清楚：这里是<strong className="text-[var(--text)]">预置的一键快捷指令</strong>，每条都是结构化 JSON 命令（参照 kunpeng-director <code className="font-mono text-[var(--accent)]">packages/mcp-server</code> 的工具 schema 形状、由本页本地命令层执行，无 MCP 服务在跑），点「执行」就真实改场景（可撤销、可自动保存）。目标人物被删除后，对应指令会自动停用并写明原因，不会假装执行。想自由描述就点视口左下角的「AI 对话」按钮打开提示词对话框：写一个场景名（如「一个公交站台」）会整场搭出来，写人物、机位、动作也会按提示词真的执行——那条通道是模型解析后下发同一形状的结构化计划再落到场景上。人工锁定（<code className="font-mono text-[var(--accent)]">locked</code>）规则留待正式版（P5）沿用 kunpeng 口径。
      </p>
      <div className="mt-3 space-y-2">
        {commands.map((item) => {
          const disabled = !!item.unavailable;
          return (
            <div key={item.label} className="rounded-md border border-[var(--border)] bg-[var(--bg)] p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{item.label}</span>
                <span className="text-[12.5px] text-[var(--dim)]">{item.desc}</span>
                {item.unavailable && (
                  <span className="text-[12.5px] font-medium text-[#e8a58f]">不可用：{item.unavailable}</span>
                )}
                <button
                  type="button"
                  disabled={disabled}
                  data-tip={disabled ? `执行不了：${item.unavailable}` : "执行：真的执行这条指令改场景（可撤销）"}
                  onClick={() => applyAiCommand(item.cmd, item.label)}
                  className="ml-auto min-h-[38px] rounded-md bg-[var(--accent)] px-4 font-semibold text-white disabled:opacity-40"
                >
                  执行
                </button>
              </div>
              <pre className="mt-2 overflow-x-auto rounded bg-[var(--code-bg)] p-2 font-mono text-[11.5px] leading-relaxed text-[var(--text)]/85">
                {JSON.stringify(item.cmd, null, 1)}
              </pre>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ===========================================================================
// Assets column （资产， Jimeng-style left rail content): four tabs —
// 角色 / 物体 / 背景 / 机位 presets. Character and camera cards use this
// space's own presets; the background tab is honest about having no image
// assets (environment presets + flat colors instead).

function FigureGlyph({ heightM, slim, color }: { heightM: number; slim: number; color: string }) {
  const h = 34 + (heightM - 1.2) * 26;
  const w = 16 * slim + 6;
  return (
    <svg width="44" height="52" viewBox="0 0 44 52" aria-hidden="true">
      <ellipse cx="22" cy="49" rx="16" ry="2.4" fill="rgba(0,0,0,0.45)" />
      <g transform={`translate(22 50) scale(${w / 16} ${h / 44})`} fill={color}>
        <circle cx="0" cy="-41" r="3.4" />
        <rect x="-2.4" y="-37" width="4.8" height="13" rx="2.2" />
        <rect x="-8.5" y="-36" width="3.4" height="12" rx="1.6" transform="rotate(10 -6 -30)" />
        <rect x="5.1" y="-36" width="3.4" height="12" rx="1.6" transform="rotate(-10 6 -30)" />
        <rect x="-4.4" y="-24" width="3.8" height="15" rx="1.8" />
        <rect x="0.6" y="-24" width="3.8" height="15" rx="1.8" />
      </g>
    </svg>
  );
}

function AssetsPanel({
  onAddCharacter, onAddPerson, onAddModel, onApplyEnvPreset, onApplyFlatBg, onCameraPreset, onOpenCamCreate,
}: {
  onAddCharacter: (preset: CharacterPreset) => void;
  onAddPerson: () => void;
  onAddModel: (item: ModelItem) => void;
  onApplyEnvPreset: (preset: EnvPreset) => void;
  onApplyFlatBg: (color: string) => void;
  onCameraPreset: (id: string, name: string) => void;
  onOpenCamCreate: () => void;
}) {
  const [tab, setTab] = useState<"char" | "obj" | "bg" | "cam">("char");
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"all" | "mine">("all");
  const [collapsed, setCollapsed] = useState(false);
  const q = query.trim();
  const hit = (name: string) => !q || name.includes(q);

  const cardBtn =
    "flex flex-col rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-2 text-left transition-colors hover:border-[var(--accent)]";

  return (
    <div>
      <div className="flex items-center gap-2">
        <h2 className="font-display text-[14px] font-semibold tracking-wide">资产</h2>
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-label={collapsed ? "展开资产栏" : "收起资产栏"}
          data-tip={collapsed ? "展开资产内容：把下面的资产列表展开" : "收起资产内容：只留「资产」标题这一行"}
          onClick={() => setCollapsed((c) => !c)}
          className="ml-auto flex h-8 w-8 items-center justify-center rounded-md text-[var(--dim)] hover:bg-[var(--surface-alt)] hover:text-[var(--text)]"
        >
          {collapsed ? "▸" : "▾"}
        </button>
      </div>
      {!collapsed && (
        <>
          <div className="mt-2 flex border-b border-[var(--border)]" role="tablist" aria-label="资产分类">
            {(
              [
                ["char", "🧍", "角色"],
                ["obj", "🧊", "物体"],
                ["bg", "🖼", "背景"],
                ["cam", "📷", "机位"],
              ] as const
            ).map(([id, icon, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                aria-label={label}
                data-tip={
                  id === "char"
                    ? "角色：人物预设，点一张卡就往舞台上加一个人"
                    : id === "obj"
                      ? "物体：家具、建筑、道具这些模型"
                      : id === "bg"
                        ? "背景：环境预设和纯色背景"
                        : "机位：机位预设，选拍摄对象一键摆机位"
                }
                onClick={() => setTab(id)}
                className={`relative flex min-h-[42px] flex-1 flex-col items-center justify-center gap-0.5 text-[15px] ${
                  tab === id
                    ? "text-[var(--text)] after:absolute after:inset-x-4 after:bottom-[-1px] after:h-[2px] after:rounded-full after:bg-[#5ea9b8]"
                    : "text-[var(--dim)] hover:text-[var(--text)]"
                }`}
              >
                <span aria-hidden="true">{icon}</span>
                <span className="text-[10px] leading-none">{label}</span>
              </button>
            ))}
          </div>
          <label className="sr-only" htmlFor="asset-search">搜索素材</label>
          <input
            id="asset-search"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索素材"
            className="mt-2.5 min-h-[38px] w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-3 text-[13.5px] focus:border-[var(--accent)] focus:outline-none"
          />
          {(tab === "char" || tab === "obj") && (
            <div className="mt-2.5 flex gap-1.5" role="group" aria-label="素材范围">
              {(
                [
                  ["all", "全部"],
                  ["mine", "我的"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={scope === id}
                  data-tip={id === "all" ? "素材范围 · 全部：内置预设都显示" : "素材范围 · 我的：只看我自己的素材"}
                  onClick={() => setScope(id)}
                  className={`min-h-[30px] rounded-full px-3.5 text-[12.5px] ${
                    scope === id ? "bg-[var(--surface-alt)] font-medium ring-1 ring-[var(--border)]" : "text-[var(--dim)] hover:text-[var(--text)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          {tab === "char" && (
            <div className="mt-3">
              <h3 className="text-[12px] font-medium text-[var(--dim)]">我的</h3>
              <button
                type="button"
                onClick={onAddPerson}
                data-tip="添加角色：在场景中央新建一个人物"
                className="mt-1.5 min-h-[42px] w-full rounded-lg border border-dashed border-[var(--border)] text-[13.5px] text-[var(--dim)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text)]"
              >
                ＋ 添加角色
              </button>
              {scope === "all" && (
                <>
                  <h3 className="mt-4 text-[12px] font-medium text-[var(--dim)]">预设</h3>
                  <div className="mt-1.5 grid grid-cols-2 gap-2">
                    {CHARACTER_PRESETS.filter((p) => hit(p.name)).map((p) => (
                      <button key={p.name} type="button" onClick={() => onAddCharacter(p)} className={cardBtn}
                        data-tip={`添加角色：把「${p.name}」（${p.desc}）加到舞台上`}
                        aria-label={`添加角色预设 ${p.name}`}>
                        <span className="flex h-[64px] items-end justify-center rounded-md bg-gradient-to-b from-[#10151f] to-[#2a3446] pb-1">
                          <FigureGlyph heightM={p.heightM} slim={p.slim} color={p.color} />
                        </span>
                        <span className="mt-1.5 text-[13px] font-medium leading-tight">{p.name}</span>
                        <span className="text-[11px] text-[var(--dim)]">预设 · {p.desc}</span>
                      </button>
                    ))}
                  </div>
                  {q && CHARACTER_PRESETS.every((p) => !hit(p.name)) && (
                    <p className="py-2 text-[12.5px] text-[var(--dim)]">没有名字带「{q}」的角色预设。</p>
                  )}
                </>
              )}
            </div>
          )}

          {tab === "obj" && (
            <div className="mt-3">
              {scope === "mine" ? (
                <p className="text-[12.5px] leading-relaxed text-[var(--dim)]">
                  本空间没有上传的自有物体素材；下面是内置的免费几何体预设（在「全部」里）。
                </p>
              ) : (
                <>
                  <h3 className="text-[12px] font-medium text-[var(--dim)]">预设 · 几何体</h3>
                  <div className="mt-1.5 grid grid-cols-2 gap-2">
                    {MODEL_ITEMS.filter((it) => hit(it.name)).map((it) => (
                      <button key={it.name} type="button" onClick={() => onAddModel(it)} className={cardBtn}
                        data-tip={`添加物体：把「${it.name}」放到场景中央并选中`}
                        aria-label={`添加物体 ${it.name}`}>
                        <span className="flex h-[56px] items-center justify-center rounded-md bg-gradient-to-b from-[#10151f] to-[#2a3446] text-[26px]" style={{ color: it.color }}>
                          {it.glyph}
                        </span>
                        <span className="mt-1.5 text-[13px] font-medium leading-tight">{it.name}</span>
                        <span className="text-[11px] text-[var(--dim)]">{it.cat} · {it.sub}</span>
                      </button>
                    ))}
                  </div>
                  {q && MODEL_ITEMS.every((it) => !hit(it.name)) && (
                    <p className="py-2 text-[12.5px] text-[var(--dim)]">没有名字带「{q}」的物体预设。</p>
                  )}
                </>
              )}
            </div>
          )}

          {tab === "bg" && (
            <div className="mt-3">
              <h3 className="text-[12px] font-medium text-[var(--dim)]">全景背景</h3>
              <div className="mt-1.5 grid grid-cols-2 gap-2">
                {ENV_PRESETS.filter((p) => hit(p.name)).map((p) => (
                  <button key={p.id} type="button" onClick={() => onApplyEnvPreset(p)} className={cardBtn}
                    data-tip={`应用背景：整场换成「${p.name}」的氛围（${p.desc}）`}
                    aria-label={`应用全景背景 ${p.name}`}>
                    <span
                      className="flex h-[52px] items-end rounded-md p-1.5 text-[11px] text-white/85"
                      style={{
                        background: `linear-gradient(160deg, ${p.env.bgColor ?? "#2b3446"} 0%, ${p.env.groundColor ?? "#1a2130"} 78%)`,
                      }}
                    >
                      {p.env.mood === "night" ? "🌙" : p.env.mood === "dusk" ? "🌇" : "☀️"}
                    </span>
                    <span className="mt-1.5 text-[13px] font-medium leading-tight">{p.name}</span>
                    <span className="text-[11px] leading-snug text-[var(--dim)]">{p.desc}</span>
                  </button>
                ))}
              </div>
              <h3 className="mt-4 text-[12px] font-medium text-[var(--dim)]">平面背景</h3>
              <div className="mt-1.5 grid grid-cols-3 gap-2">
                {FLAT_BG_COLORS.filter((c) => hit(c.name)).map((c) => (
                  <button key={c.color} type="button" onClick={() => onApplyFlatBg(c.color)} className={cardBtn}
                    data-tip={`平面背景：把背景换成纯色「${c.name}」`}
                    aria-label={`应用平面背景 ${c.name}`}>
                    <span className="h-[38px] rounded-md border border-white/10" style={{ background: c.color }} />
                    <span className="mt-1.5 text-[12.5px] font-medium leading-tight">{c.name}</span>
                    <span className="font-mono text-[10.5px] uppercase text-[var(--dim)]">{c.color}</span>
                  </button>
                ))}
              </div>
              <p className="mt-3 text-[12px] leading-relaxed text-[var(--dim)]">
                说明：即梦那样的图片背景素材本空间没有，这里先用环境预设（全景氛围）与纯色平面背景代替；网格地面可在右侧「环境」里开关。
              </p>
            </div>
          )}

          {tab === "cam" && (
            <div className="mt-3">
              <h3 className="text-[12px] font-medium text-[var(--dim)]">预设</h3>
              <div className="mt-1.5 grid grid-cols-2 gap-2">
                <button type="button" onClick={onOpenCamCreate} className={cardBtn} data-tip="创建机位：用当前导演视角新建机位，可调焦距和画幅" aria-label="从当前视角创建机位">
                  <span className="flex h-[52px] items-center justify-center rounded-md bg-gradient-to-b from-[#10151f] to-[#2a3446] text-[22px]">🎥</span>
                  <span className="mt-1.5 text-[13px] font-medium leading-tight">当前视角</span>
                  <span className="text-[11px] leading-snug text-[var(--dim)]">用导演视角新建机位，可调焦距 / 画幅</span>
                </button>
                {CAMERA_PRESET_CARDS.filter((c) => hit(c.name)).map((c) => (
                  <button key={c.id} type="button" onClick={() => onCameraPreset(c.id, c.name)} className={cardBtn}
                    data-tip={`机位预设 · ${c.name}：以选中的角色为拍摄对象，一键摆出这个机位并新建镜头`}
                    aria-label={`添加机位预设 ${c.name}`}>
                    <span className="flex h-[52px] items-center justify-center rounded-md bg-gradient-to-b from-[#10151f] to-[#2a3446] text-[22px]">📷</span>
                    <span className="mt-1.5 text-[13px] font-medium leading-tight">{c.name}</span>
                    <span className="text-[11px] leading-snug text-[var(--dim)]">{c.desc}</span>
                  </button>
                ))}
              </div>
              <p className="mt-3 text-[12px] leading-relaxed text-[var(--dim)]">
                机位预设以当前选中的角色为拍摄对象（没选中时用场景里的第一个角色），点一下就新建一个镜头并切过去。
              </p>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ===========================================================================
// Pose library dialog （从动作素材库中选择）: preset cards from this space's
// own pose vocabulary + user-saved custom actions (localStorage). Picking
// a card and pressing 应用 takes that action's pose as a static pose.

interface PoseSelection {
  name: string;
  poseId: string;
  joints?: Partial<Record<JointName, Vec3>>;
  rootY?: number | null;
  dynamicId?: string;
}

function PoseLibraryDialog({
  element, inShot, onApply, onPreview, onEditPose, onClose,
}: {
  element: DirectorElement;
  inShot: boolean;
  onApply: (poseId: string, joints?: Partial<Record<JointName, Vec3>>, rootY?: number | null) => void;
  /** Live preview while picking / scrubbing a frame; cancelling the
      dialog restores the pre-dialog pose (parent snapshot). */
  onPreview: (poseId: string, joints?: Partial<Record<JointName, Vec3>>, rootY?: number | null) => void;
  onEditPose: () => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [customs, setCustoms] = useState<CustomAction[]>(() => loadCustomActions());
  const [selected, setSelected] = useState<PoseSelection | null>(null);
  const [framePct, setFramePct] = useState(50);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  // The figure's joint offsets as they were when the dialog opened:
  // static presets preview with these (preset + existing offsets, the
  // established model), dynamic frames replace them wholesale.
  const initialJointsRef = useRef(element.joints);
  const q = query.trim();
  const hit = (name: string, desc: string) => !q || name.includes(q) || desc.includes(q);

  const selectStatic = (name: string, poseId: string, joints?: Partial<Record<JointName, Vec3>>) => {
    const sel: PoseSelection = { name, poseId, joints: joints ?? initialJointsRef.current, rootY: null };
    setSelected(sel);
    onPreview(sel.poseId, sel.joints, sel.rootY);
  };

  const selectDynamic = (item: ActionLibItem, pct: number) => {
    if (!item.dynamicId) return;
    const sampled = sampleDynamicAction(item.dynamicId, pct / 100);
    if (!sampled) return;
    const sel: PoseSelection = {
      name: item.name,
      poseId: "stand",
      joints: sampled.joints,
      rootY: sampled.rootY,
      dynamicId: item.dynamicId,
    };
    setSelected(sel);
    onPreview(sel.poseId, sel.joints, sel.rootY);
  };

  const saveCurrentAsAction = () => {
    const name = newName.trim();
    if (!name) return;
    const item: CustomAction = {
      id: uid("act"),
      name,
      desc: `由「${element.name}」当前的姿势保存（${POSES[element.poseId ?? "stand"]?.label ?? "站立"} + 关节调整）。`,
      poseId: element.poseId ?? "stand",
      joints: JSON.parse(JSON.stringify(element.joints ?? {})) as Partial<Record<JointName, Vec3>>,
    };
    const next = [item, ...customs];
    setCustoms(next);
    saveCustomActions(next);
    setNewName("");
    setCreating(false);
    selectStatic(item.name, item.poseId, item.joints);
  };

  const cardCls = (active: boolean) =>
    `flex flex-col rounded-lg border p-3 text-left transition-colors ${
      active ? "border-[var(--accent)] bg-[var(--surface-alt)] ring-1 ring-[var(--accent)]" : "border-[var(--border)] bg-[var(--surface-alt)] hover:border-[var(--accent)]"
    }`;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-labelledby="pose-lib-title" onClick={onClose}>
      <div
        className="flex max-h-[92dvh] w-full max-w-[680px] flex-col rounded-t-2xl border border-[var(--border)] bg-[var(--surface)] shadow-2xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-5">
          <div>
            <h2 id="pose-lib-title" className="text-[18px] font-semibold">动作素材库</h2>
            <p className="mt-0.5 text-[12.5px] text-[var(--dim)]">
              为「{element.name}」选一个动作，取其中一帧作为静态姿势{inShot ? "（应用到当前镜头）" : ""}。
            </p>
          </div>
          <button type="button" aria-label="关闭动作素材库" data-tip="关闭：关掉动作素材库（预览会恢复成打开前的姿势）" onClick={onClose}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-[16px] text-[var(--dim)] hover:bg-[var(--surface-alt)]">
            ✕
          </button>
        </div>

        <div className="grid grid-cols-2 gap-2 px-5 pt-3">
          <div className="rounded-lg border border-[var(--accent)] bg-[var(--surface-alt)] px-3 py-3">
            <span className="block text-[14px] font-medium">从动作素材库中选择</span>
            <span className="mt-0.5 block text-[12px] leading-relaxed text-[var(--dim)]">当前就在这里：选一张卡片，点下方「应用为静态姿势」</span>
          </div>
          <button type="button" onClick={onEditPose} data-tip="编辑姿势：不用预设，逐个关节手动调这个人物的姿势"
            className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-3 text-left transition-colors hover:border-[var(--accent)]">
            <span className="block text-[14px] font-medium">编辑姿势</span>
            <span className="mt-0.5 block text-[12px] leading-relaxed text-[var(--dim)]">不用预设，逐个关节手动调「{element.name}」的姿势</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 px-5 pt-4">
          <span className="text-[13px] text-[var(--dim)]">
            预设 · {ACTION_LIBRARY.length}
            {customs.length > 0 && <span className="ml-2">我的 · {customs.length}</span>}
          </span>
          <label className="sr-only" htmlFor="pose-lib-search">搜索动作</label>
          <input
            id="pose-lib-search"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索动作"
            className="min-h-[38px] min-w-[140px] flex-1 rounded-md border border-[var(--border)] bg-[var(--bg)] px-3 text-[13.5px] focus:border-[var(--accent)] focus:outline-none"
          />
          <button type="button" onClick={() => setCreating((c) => !c)} aria-expanded={creating} data-tip="新建动作：把这个角色现在的姿势存成一个「我的动作」，以后随时取用"
            className="min-h-[38px] rounded-md bg-[var(--surface-alt)] px-3.5 text-[13.5px]">
            ＋ 新建动作
          </button>
        </div>
        {creating && (
          <div className="mx-5 mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-3">
            <label className="sr-only" htmlFor="new-action-name">新动作名称</label>
            <input
              id="new-action-name"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="给这个动作起个名字"
              className="min-h-[38px] min-w-[160px] flex-1 rounded-md border border-[var(--border)] bg-[var(--bg)] px-3 text-[13.5px] focus:border-[var(--accent)] focus:outline-none"
            />
            <button type="button" onClick={saveCurrentAsAction} disabled={!newName.trim()} data-tip="保存：把当前姿势存成自定义动作，存在本机浏览器里"
              className="min-h-[38px] rounded-md bg-[var(--accent)] px-4 font-semibold text-[#10222a] disabled:opacity-40">
              保存「{element.name}」当前姿势
            </button>
            <span className="w-full text-[12px] text-[var(--dim)]">
              把该角色现在的预设姿势 + 关节调整存成一个自定义动作，存在本机浏览器里，之后随时取用。
            </span>
          </div>
        )}

        <div className="mt-3 grid min-h-0 flex-1 grid-cols-2 gap-2 overflow-y-auto px-5 pb-2 sm:grid-cols-3">
          {customs.filter((c) => hit(c.name, c.desc)).map((c) => (
            <button key={c.id} type="button" onClick={() => selectStatic(c.name, c.poseId, c.joints)}
              data-tip={`选择动作：预览「${c.name}」，点「应用为静态姿势」定格`}
              aria-pressed={selected?.name === c.name && !selected?.dynamicId}
              className={cardCls(selected?.name === c.name && !selected?.dynamicId)}>
              <span className="flex items-center gap-1.5 text-[14px] font-medium">
                {c.name}
                <span className="rounded bg-[var(--accent)]/20 px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--accent)]">我的</span>
              </span>
              <span className="mt-1 text-[12px] leading-relaxed text-[var(--dim)]">{c.desc}</span>
            </button>
          ))}
          {ACTION_LIBRARY.filter((a) => hit(a.name, a.desc)).map((a) => (
            <button key={a.id} type="button"
              onClick={() => (a.dynamicId ? selectDynamic(a, framePct) : selectStatic(a.name, a.poseId))}
              data-tip={a.dynamicId ? `选择动作：预览「${a.name}」，拖下面的进度取一帧定格` : `选择动作：预览「${a.name}」，点「应用为静态姿势」定格`}
              aria-pressed={selected?.name === a.name}
              className={cardCls(selected?.name === a.name)}>
              <span className="flex items-center gap-1.5 text-[14px] font-medium">
                {a.name}
                {a.dynamicId && (
                  <span className="rounded bg-[var(--accent-2)]/25 px-1.5 py-0.5 text-[10.5px] font-semibold text-[#d59db4]">动态 · 取帧</span>
                )}
              </span>
              <span className="mt-1 text-[12px] leading-relaxed text-[var(--dim)]">{a.desc}</span>
            </button>
          ))}
          {q && ACTION_LIBRARY.every((a) => !hit(a.name, a.desc)) && customs.every((c) => !hit(c.name, c.desc)) && (
            <p className="col-span-full py-3 text-[13px] text-[var(--dim)]">没有名字或描述带「{q}」的动作。</p>
          )}
        </div>

        {selected?.dynamicId && (() => {
          const def = DYNAMIC_ACTIONS.find((a) => a.id === selected.dynamicId);
          if (!def) return null;
          const item = ACTION_LIBRARY.find((a) => a.dynamicId === selected.dynamicId);
          return (
            <div className="mx-5 mt-1 rounded-lg border border-[var(--accent-2)]/50 bg-[var(--surface-alt)] px-3.5 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13.5px] font-medium">取一帧：「{selected.name}」是动态动作</span>
                <span className="font-mono text-[12px] text-[var(--dim)]">
                  {((framePct / 100) * def.durationSec).toFixed(2)}s / {def.durationSec.toFixed(1)}s{def.loop ? "（循环）" : ""}
                </span>
              </div>
              <p className="mt-1 text-[12px] leading-relaxed text-[var(--dim)]">
                拖动进度选一帧，人物身上实时预览这一帧的样子；点「应用为静态姿势」就把这一帧定格下来，点「取消」回到打开弹窗前的姿势。
              </p>
              <label className="sr-only" htmlFor="pose-frame-scrub">动作取帧进度</label>
              <input
                id="pose-frame-scrub"
                type="range"
                min={0}
                max={100}
                step={1}
                value={framePct}
                onChange={(e) => {
                  const pct = parseInt(e.target.value, 10);
                  setFramePct(pct);
                  if (item) selectDynamic(item, pct);
                }}
                className="mt-2 w-full accent-[var(--accent-2)]"
              />
              <div className="flex justify-between font-mono text-[10.5px] text-[var(--dim)]">
                <span>0%</span>
                <span>{framePct}%</span>
                <span>100%</span>
              </div>
            </div>
          );
        })()}

        <p className="px-5 pt-2 text-[12px] leading-relaxed text-[var(--dim)]">
          素材说明：预设来自导演台自带的动作词表（{ACTION_LIBRARY.length} 条，其中 {DYNAMIC_ACTIONS.length} 条是可取帧的动态动作）；即梦动作库里的成百上千条素材本空间没有，不虚报。
        </p>
        <div className="flex flex-wrap items-center justify-end gap-2 px-5 py-4">
          <span className="mr-auto text-[13px] text-[var(--dim)]">
            {selected
              ? `已选：${selected.name}${selected.dynamicId ? ` · 第 ${framePct}% 帧` : ""}`
              : "先点一张动作卡片"}
          </span>
          <button type="button" onClick={onClose} data-tip="取消：不应用，人物恢复成打开弹窗前的姿势" className="min-h-[42px] rounded-md border border-[var(--border)] px-5">
            取消
          </button>
          <button
            type="button"
            disabled={!selected}
            data-tip="应用为静态姿势：把选中的动作 / 那一帧定格成静态姿势"
            onClick={() => selected && onApply(selected.poseId, selected.joints, selected.rootY)}
            className="min-h-[42px] rounded-md bg-[var(--accent)] px-5 font-semibold text-[#10222a] disabled:opacity-40"
          >
            应用为静态姿势
          </button>
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
// Pose editor dialog （编辑姿势）: 11 joints × XYZ sliders. Edits land on
// the element's own joint offsets (on top of its preset pose, all shots).

function PoseEditorDialog({
  element, updateDoc, onClose,
}: {
  element: DirectorElement;
  updateDoc: UpdateDoc;
  onClose: () => void;
}) {
  const el = element;
  const poseId = el.poseId ?? "stand";
  const baseJoints = POSES[poseId]?.joints ?? {};
  const jointNames = Object.keys(JOINT_LABELS) as JointName[];

  const setJoint = (joint: JointName, axis: "x" | "y" | "z", v: number) => {
    updateDoc((d) => {
      const t = d.elements.find((x) => x.id === el.id);
      if (!t) return;
      const cur = { ...(t.joints?.[joint] ?? baseJoints[joint] ?? { x: 0, y: 0, z: 0 }) };
      cur[axis] = v;
      t.joints = { ...(t.joints ?? {}), [joint]: cur };
    }, { gestureKey: `joint-${el.id}-${joint}-${axis}` });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-labelledby="pose-edit-title" onClick={onClose}>
      <div
        className="flex max-h-[92dvh] w-full max-w-[560px] flex-col rounded-t-2xl border border-[var(--border)] bg-[var(--surface)] shadow-2xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-5">
          <div>
            <h2 id="pose-edit-title" className="text-[18px] font-semibold">编辑姿势 · {el.name}</h2>
            <p className="mt-0.5 text-[12.5px] leading-relaxed text-[var(--dim)]">
              基础预设是「{POSES[poseId]?.label ?? poseId}」，下面调的是在它之上叠加的关节角度（度），作用于所有镜头。
            </p>
          </div>
          <button type="button" aria-label="关闭姿势编辑" data-tip="关闭：关掉姿势编辑（关节改动已经实时生效）" onClick={onClose}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-[16px] text-[var(--dim)] hover:bg-[var(--surface-alt)]">
            ✕
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
          {jointNames.map((joint) => {
            const eff = { ...(baseJoints[joint] ?? { x: 0, y: 0, z: 0 }), ...(el.joints?.[joint] ?? {}) };
            const custom = !!el.joints?.[joint];
            return (
              <div key={joint} className="border-b border-[var(--border)] py-3 last:border-b-0">
                <div className="flex items-center gap-2">
                  <span className="text-[13.5px] font-medium">{JOINT_LABELS[joint]}</span>
                  {custom && <span className="rounded bg-[var(--accent)]/20 px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--accent)]">已自定义</span>}
                </div>
                <div className="mt-1.5 grid grid-cols-3 gap-2">
                  {(["x", "y", "z"] as const).map((axis) => (
                    <Slider
                      key={axis}
                      label={axis.toUpperCase()}
                      value={Math.round(eff[axis])}
                      min={-120}
                      max={120}
                      step={1}
                      unit="°"
                      onCommit={(v) => setJoint(joint, axis, v)}
                    />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 px-5 py-4">
          <button
            type="button"
            onClick={() => updateDoc((d) => {
              const t = d.elements.find((x) => x.id === el.id);
              if (t) t.joints = {};
            })}
            data-tip="重置关节：清掉全部关节调整，回到预设姿势"
            className="mr-auto min-h-[42px] rounded-md border border-[var(--border)] px-4 text-[13.5px]"
          >
            重置关节（回到预设姿势）
          </button>
          <button type="button" onClick={onClose} data-tip="完成：关掉姿势编辑" className="min-h-[42px] rounded-md bg-[var(--accent)] px-5 font-semibold text-[#10222a]">
            完成
          </button>
        </div>
      </div>
    </div>
  );
}

// ===========================================================================
// Bottom timeline （时间轴， Jimeng-style): transport + frame readout,
// fps / total-duration / zoom / speed controls, a seconds ruler with a
// draggable playhead, and two tracks — 机位 and 分镜编排.

type DivPointerEvent = import("react").PointerEvent<HTMLElement>;

interface ClipDragState {
  shotId: string;
  clipId: string;
  /** "l"/"r" retime one edge; "move" drags the whole clip along the
      track, keeping its duration. */
  edge: "l" | "r" | "move";
  startX: number;
  origStart: number;
  origEnd: number;
  /** Shot-local clamp bounds: neighbours + the shot's own edges. */
  minStart: number;
  maxEnd: number;
  curStart: number;
  curEnd: number;
}

function TimelineBar({
  doc, time, total, playing, loop, fps, speed, zoom, staticMode, selectedShotId,
  onTogglePlay, onSeek, onSelectShot, onAddCamera, onAddShot, onLoopChange, onFpsChange,
  onSpeedChange, onZoomChange, onTotalChange, onDeleteShot, onQuickAddClip, onToggleTrack,
  onDeleteTrack, onStartDraw, markModeElId, onToggleMarkMode, onMarkNow, onClearMarks,
  selectedClip, onSelectClip, onResizeClip, onDeleteClip, onEditPathClip, onDeleteClipPath,
}: {
  doc: SceneDoc;
  time: number;
  total: number;
  playing: boolean;
  loop: boolean;
  fps: number;
  speed: number;
  zoom: number;
  staticMode: boolean;
  selectedShotId: string | null;
  onTogglePlay: () => void;
  onSeek: (t: number) => void;
  onSelectShot: (s: Shot) => void;
  onAddCamera: () => void;
  onAddShot: () => void;
  onLoopChange: (v: boolean) => void;
  onFpsChange: (v: number) => void;
  onSpeedChange: (v: number) => void;
  onZoomChange: (v: number) => void;
  onTotalChange: (v: number) => void;
  /** Delete the currently selected shot (the ✕ on its timeline block). */
  onDeleteShot: () => void;
  /** The timeline clip currently selected (edge-drag / delete target). */
  selectedClip: { shotId: string; clipId: string } | null;
  onSelectClip: (sel: { shotId: string; clipId: string } | null) => void;
  /** Edge-drag commit: new shot-local start / duration for one clip. */
  onResizeClip: (shotId: string, clipId: string, startSec: number, durationSec: number) => void;
  /** Delete exactly one clip (its track and siblings stay). */
  onDeleteClip: (shotId: string, clipId: string) => void;
  /** Open path-point editing for a clip that has a waypoint path. */
  onEditPathClip: (shotId: string, clipId: string) => void;
  /** Delete ONLY a clip's trajectory (the clip and its action stay). */
  onDeleteClipPath: (shotId: string, clipId: string) => void;
  /** Object-row ＋ / lane ＋添加动作 / double-click: open the 添加动作
      dialog for this element (pick an action; it lands in the current
      shot when that shot has no actions yet, otherwise in a NEW shot
      auto-opened after the selected one) — never a silent quick-add,
      never an overwrite of the current shot's actions. */
  onQuickAddClip: (elId: string) => void;
  /** 动作轨道 生效 / 未生效 toggle (the element's clips in the selected shot). */
  onToggleTrack: (elId: string) => void;
  /** Object-row trash: drop the element's clips + marks in the selected shot. */
  onDeleteTrack: (elId: string) => void;
  /** 绘制轨迹 entry on the object row. */
  onStartDraw: (elId: string, kind: DrawPathKind) => void;
  markModeElId: string | null;
  onToggleMarkMode: (elId: string) => void;
  onMarkNow: (elId: string) => void;
  onClearMarks: (elId: string) => void;
}) {
  const LABEL_W = 148;
  const laneWidth = Math.max(total * zoom, 320);
  // Per-character track folding: each character's 轨迹行 + 动作行 collapse
  // to just its header row. Pure view state — never written to the doc.
  const [collapsedTracks, setCollapsedTracks] = useState<ReadonlySet<string>>(new Set());
  const toggleTrackCollapsed = (elId: string) =>
    setCollapsedTracks((cur) => {
      const next = new Set(cur);
      if (next.has(elId)) next.delete(elId);
      else next.add(elId);
      return next;
    });
  // Wheel shortcuts (owner 2026-11-18): Ctrl+wheel zooms the
  // timeline (anchored on the time under the cursor, so the moment
  // being looked at stays put), Alt+wheel pans it left / right.
  // The listener is non-passive: Ctrl+wheel must not turn into the
  // browser's page zoom while the pointer is over the tracks.
  const tlScrollRef = useRef<HTMLDivElement | null>(null);
  const tlZoomRef = useRef(zoom);
  tlZoomRef.current = zoom;
  const tlOnZoomRef = useRef(onZoomChange);
  tlOnZoomRef.current = onZoomChange;
  const tlAnchorRef = useRef<{ t: number; cx: number } | null>(null);
  useEffect(() => {
    const el = tlScrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) {
        e.preventDefault();
        const z = tlZoomRef.current;
        const nz = Math.round(Math.min(200, Math.max(40, z * (e.deltaY < 0 ? 1.12 : 1 / 1.12))));
        if (nz === z) return;
        const rect = el.getBoundingClientRect();
        const cx = e.clientX - rect.left;
        tlAnchorRef.current = { t: (el.scrollLeft + cx - LABEL_W) / z, cx };
        tlOnZoomRef.current(nz);
      } else if (e.altKey) {
        e.preventDefault();
        el.scrollLeft += Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [LABEL_W]);
  useEffect(() => {
    const el = tlScrollRef.current;
    const a = tlAnchorRef.current;
    if (!el || !a) return;
    tlAnchorRef.current = null;
    el.scrollLeft = Math.max(0, LABEL_W + a.t * zoom - a.cx);
  }, [zoom, LABEL_W]);

  const frame = Math.round(time * fps);
  const fmtT = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, "0")}`;
  const fmtTotal = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;
  const ticks: number[] = [];
  for (let t = 0; t <= total + 0.001; t += 0.5) ticks.push(Math.round(t * 10) / 10);

  const scrub = (clientX: number, target: HTMLElement) => {
    const rect = target.getBoundingClientRect();
    const x = clientX - rect.left - LABEL_W;
    const raw = Math.min(Math.max(x / zoom, 0), total);
    onSeek(Math.round(raw * fps) / fps);
  };

  // ---- clip dragging （整段拖动 + 拉片段左右边改时长）------------------
  // The whole body of every action / path clip drags along the track
  // (duration kept), and both edges retime it. Every drag is
  // frame-snapped, clamped to the shot's span and to the neighbouring
  // clips of the same element (no overlap), previewed live with a
  // start/end frame readout, and committed once on release. A body
  // drag that actually moved suppresses the click that follows it, so
  // the playhead doesn't also jump.
  const [clipDrag, setClipDrag] = useState<ClipDragState | null>(null);
  const suppressClipClickRef = useRef(false);
  const frameSec = 1 / Math.max(fps, 1);

  const beginClipDrag = (e: DivPointerEvent, s: Shot, c: ActionClip, edge: "l" | "r" | "move") => {
    e.stopPropagation();
    e.preventDefault();
    onSelectClip({ shotId: s.id, clipId: c.id });
    let minStart = 0;
    let maxEnd = s.durationSec;
    for (const o of s.actions) {
      if (o.elementId !== c.elementId || o.id === c.id) continue;
      const oEnd = o.startSec + o.durationSec;
      if (oEnd <= c.startSec + 1e-6) minStart = Math.max(minStart, oEnd);
      if (o.startSec >= c.startSec + c.durationSec - 1e-6) maxEnd = Math.min(maxEnd, o.startSec);
    }
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setClipDrag({
      shotId: s.id, clipId: c.id, edge, startX: e.clientX,
      origStart: c.startSec, origEnd: c.startSec + c.durationSec,
      minStart, maxEnd, curStart: c.startSec, curEnd: c.startSec + c.durationSec,
    });
  };

  const moveClipDrag = (e: DivPointerEvent) => {
    if (!clipDrag) return;
    e.stopPropagation();
    const ds = Math.round(((e.clientX - clipDrag.startX) / zoom) / frameSec) * frameSec;
    setClipDrag((cur) => {
      if (!cur) return cur;
      const r3 = (v: number) => Math.round(v * 1000) / 1000;
      if (cur.edge === "move") {
        const shift = Math.max(
          cur.minStart - cur.origStart,
          Math.min(ds, cur.maxEnd - cur.origEnd),
        );
        return { ...cur, curStart: r3(cur.origStart + shift), curEnd: r3(cur.origEnd + shift) };
      }
      if (cur.edge === "l") {
        const ns = Math.min(Math.max(cur.origStart + ds, cur.minStart), cur.origEnd - frameSec);
        return { ...cur, curStart: r3(ns) };
      }
      const ne = Math.max(Math.min(cur.origEnd + ds, cur.maxEnd), cur.origStart + frameSec);
      return { ...cur, curEnd: r3(ne) };
    });
  };

  const endClipDrag = (e: DivPointerEvent) => {
    if (!clipDrag) return;
    e.stopPropagation();
    const d = clipDrag;
    setClipDrag(null);
    if (Math.abs(d.curStart - d.origStart) > 0.001 || Math.abs(d.curEnd - d.origEnd) > 0.001) {
      if (d.edge === "move") suppressClipClickRef.current = true;
      onResizeClip(
        d.shotId,
        d.clipId,
        Math.round(d.curStart * 1000) / 1000,
        Math.round((d.curEnd - d.curStart) * 1000) / 1000,
      );
    }
  };

  const blockCls = (active: boolean) =>
    `absolute top-1 flex h-[calc(100%-8px)] items-center overflow-hidden rounded px-2 text-left text-[12px] leading-tight ${
      active
        ? "bg-[var(--accent)] font-semibold text-[#10222a]"
        : "bg-[var(--surface-alt)] text-[var(--text)] ring-1 ring-[var(--border)] hover:ring-[var(--accent)]"
    }`;

  return (
    <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)]">
      {/* transport row */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 px-3 py-1 sm:px-4">
        <span className="flex items-center gap-1.5 text-[13px] font-medium">
          🎞 时间轴
          {staticMode && <span className="rounded bg-[var(--accent)]/20 px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--accent)]">静态预演</span>}
        </span>
        <button
          type="button"
          onClick={onTogglePlay}
          aria-label={playing ? "暂停" : staticMode ? "切到动态预演并播放" : "播放"}
          data-tip={staticMode ? "播放：静态预演不播放，点这里先问是否切到动态预演" : playing ? "暂停（空格）：暂停播放" : "播放（空格）：播放动态预演"}
          className="flex h-8 w-8 items-center justify-center rounded-md bg-[var(--surface-alt)] text-[14px]"
        >
          {playing ? "⏸" : "▶"}
        </button>
        <button
          type="button"
          aria-pressed={loop}
          aria-label="循环播放"
          data-tip="循环播放：播到结尾自动从头再来"
          onClick={() => onLoopChange(!loop)}
          className={`flex h-8 w-8 items-center justify-center rounded-md text-[14px] ${loop ? "bg-[var(--accent)] text-[#10222a]" : "bg-[var(--surface-alt)] text-[var(--dim)]"}`}
        >
          🔁
        </button>
        <span className="font-mono text-[12.5px] tabular-nums text-[var(--dim)]" aria-live="off">
          {fmtT(time)} · {frame}f / {fmtTotal(total)}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <label className="flex items-center gap-1.5 text-[12.5px] text-[var(--dim)]">
            帧率
            <select
              aria-label="帧率"
              value={fps}
              onChange={(e) => onFpsChange(parseInt(e.target.value, 10))}
              className="min-h-[32px] rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-1.5 font-mono text-[12.5px] text-[var(--text)]"
            >
              {[24, 25, 30, 60].map((f) => (
                <option key={f} value={f}>{f}</option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1.5 text-[12.5px] text-[var(--dim)]">
            总时长
            <input
              type="number"
              aria-label="总时长（秒）"
              defaultValue={Math.round(total * 10) / 10}
              key={Math.round(total * 10) / 10}
              min={2}
              max={120}
              step={0.5}
              onBlur={(e) => {
                const v = parseFloat(e.target.value);
                if (Number.isFinite(v)) onTotalChange(v);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              }}
              className="min-h-[32px] w-[64px] rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-2 text-right font-mono text-[12.5px] text-[var(--text)]"
            />
            秒
          </label>
          <div className="flex items-center gap-1.5 text-[12.5px] text-[var(--dim)]">
            <button type="button" aria-label="缩小时间轴" data-tip="缩小时间轴：轨道横向压窄，一眼看更长的时间（按住 Ctrl 滚轮也可以）" onClick={() => onZoomChange(Math.max(40, zoom - 20))}
              className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--surface-alt)] text-[15px] text-[var(--text)]">−</button>
            <label className="sr-only" htmlFor="tl-zoom">时间轴缩放</label>
            <input
              id="tl-zoom"
              type="range"
              min={40}
              max={200}
              step={5}
              value={zoom}
              onChange={(e) => onZoomChange(parseInt(e.target.value, 10))}
              className="w-24 accent-[var(--accent)]"
            />
            <button type="button" aria-label="放大时间轴" data-tip="放大时间轴：轨道横向拉宽，拖片段更精细（按住 Ctrl 滚轮也可以）" onClick={() => onZoomChange(Math.min(200, zoom + 20))}
              className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--surface-alt)] text-[15px] text-[var(--text)]">＋</button>
          </div>
          <label className="flex items-center gap-1.5 text-[12.5px] text-[var(--dim)]">
            <span className="sr-only">播放倍速</span>
            <select
              aria-label="播放倍速"
              value={speed}
              onChange={(e) => onSpeedChange(parseFloat(e.target.value))}
              className="min-h-[32px] rounded-md border border-[var(--border)] bg-[var(--surface-alt)] px-1.5 font-mono text-[12.5px] text-[var(--text)]"
            >
              {[0.5, 1, 1.5, 2].map((s) => (
                <option key={s} value={s}>{s}×</option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {/* tracks: one scroll box handles BOTH axes — horizontal for long
          timelines, vertical for the per-character tracks. The height
          is capped so at most TWO characters' track groups are ever
          visible at once (owner's rule, 2026-11-17): ruler 24 + 机位
          37 + 分镜编排 41 + 2 × （对象行 37 + 动作行 37) = 250px; a
          third character's tracks are reached by scrolling the box.
          The ruler row is sticky to the top of this box, so the time
          scale — and the playhead cap riding in it — stay put while
          the tracks scroll underneath. */}
      <div
        ref={tlScrollRef}
        data-tip="Ctrl+滚轮：放大 / 缩小时间轴；Alt+滚轮：左右翻动时间轴"
        className="max-h-[250px] overflow-auto border-t border-[var(--border)]"
      >
        <div
          className="relative"
          style={{ width: LABEL_W + laneWidth }}
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest("button")) return;
            (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
            scrub(e.clientX, e.currentTarget as HTMLElement);
          }}
          onPointerMove={(e) => {
            if (e.buttons & 1 && !(e.target as HTMLElement).closest("button")) {
              scrub(e.clientX, e.currentTarget as HTMLElement);
            }
          }}
        >
          {/* playhead line: spans the FULL content height on purpose — at
              any vertical scroll offset the visible slice is the same 1px
              line at the same x, so the line never appears to move while
              the track list scrolls. Its cap lives in the sticky ruler. */}
          <div
            className="pointer-events-none absolute bottom-0 top-0 z-20 w-px bg-[var(--accent)]"
            style={{ left: LABEL_W + time * zoom }}
            aria-hidden="true"
          />

          {/* ruler (sticky: the time scale stays fixed while tracks scroll) */}
          <div className="sticky top-0 z-30 flex h-6 items-stretch bg-[var(--surface)]">
            <div className="sticky left-0 z-10 flex w-[148px] shrink-0 items-center bg-[var(--surface)] px-3 text-[11px] text-[var(--dim)]">
              当前时间
            </div>
            <div className="relative flex-1">
              {ticks.map((t) => (
                <span key={t} className="absolute bottom-0 top-0" style={{ left: t * zoom }} aria-hidden="true">
                  <span className={`absolute bottom-0 w-px bg-[var(--border)] ${Number.isInteger(t) ? "h-2.5" : "h-1.5"}`} />
                  {(zoom >= 70 || Number.isInteger(t)) && (
                    <span className="absolute left-1 top-0.5 font-mono text-[10px] text-[var(--dim)]">{t}s</span>
                  )}
                </span>
              ))}
              {/* playhead cap: rides inside the sticky ruler so it stays
                  visible and fixed while the track list scrolls. */}
              <span
                className="absolute top-0 z-20 h-2.5 w-[11px] rounded-b bg-[var(--accent)]"
                style={{ left: time * zoom - 5 }}
                aria-hidden="true"
              />
            </div>
          </div>

          {/* camera track */}
          <div className="flex h-9 items-stretch border-t border-[var(--border)]">
            <div className="sticky left-0 z-10 flex w-[148px] shrink-0 items-center gap-1 bg-[var(--surface)] px-3 text-[12.5px]">
              <span aria-hidden="true">📷</span> 机位
              <button type="button" aria-label="添加机位" data-tip="添加机位：从当前导演视角添加一个机位" onClick={onAddCamera}
                className="ml-auto flex h-7 w-7 items-center justify-center rounded-md text-[15px] text-[var(--dim)] hover:bg-[var(--surface-alt)] hover:text-[var(--text)]">
                ＋
              </button>
            </div>
            <div className="relative flex-1">
              {doc.shots.map((s) => (
                <Fragment key={s.id}>
                  <button
                    type="button"
                    onClick={() => onSelectShot(s)}
                    aria-pressed={selectedShotId === s.id}
                    aria-label={`机位 ${s.name}`}
                    data-tip={`选中镜头：选中「${s.name}」，调它的机位和动作`}
                    className={blockCls(selectedShotId === s.id)}
                    style={{ left: s.startSec * zoom + 1, width: Math.max(s.durationSec * zoom - 2, 14) }}
                  >
                    <span className="truncate">📷 {s.name.split("·")[0]}</span>
                  </button>
                  {selectedShotId === s.id && (
                    <button
                      type="button"
                      aria-label={`删除镜头 ${s.name}`}
                      data-tip="删除镜头：删掉这个镜头（Delete 键也可以）"
                      onClick={onDeleteShot}
                      className="absolute top-1 z-10 flex h-[calc(100%-8px)] w-[22px] items-center justify-center rounded bg-[#3d2620] text-[12px] font-bold text-[#dfa08c]"
                      style={{ left: s.startSec * zoom + Math.max(s.durationSec * zoom - 2, 14) - 21 }}
                    >
                      ✕
                    </button>
                  )}
                </Fragment>
              ))}
              {doc.shots.length === 0 && (
                <span className="absolute left-2 top-1/2 -translate-y-1/2 text-[12px] text-[var(--dim)]">还没有机位，点左侧 ＋ 添加</span>
              )}
            </div>
          </div>

          {/* storyboard track */}
          <div className="flex h-10 items-stretch border-t border-[var(--border)]">
            <div className="sticky left-0 z-10 flex w-[148px] shrink-0 items-center gap-1 bg-[var(--surface)] px-2.5 text-[12.5px]">
              分镜编排
              <button type="button" aria-label="选择机位并添加分镜" data-tip="添加分镜：用选中的机位添加一个分镜" onClick={onAddShot}
                className="ml-auto flex h-7 w-7 items-center justify-center rounded-md text-[15px] text-[var(--dim)] hover:bg-[var(--surface-alt)] hover:text-[var(--text)]">
                ＋
              </button>
            </div>
            <div className="relative flex-1">
              {doc.shots.map((s) => (
                <Fragment key={s.id}>
                  <button
                    type="button"
                    onClick={() => onSelectShot(s)}
                    aria-pressed={selectedShotId === s.id}
                    aria-label={`分镜 ${s.name}，时长 ${s.durationSec} 秒`}
                    data-tip={`选中分镜：选中「${s.name}」，调它的机位和动作`}
                    className={blockCls(selectedShotId === s.id)}
                    style={{ left: s.startSec * zoom + 1, width: Math.max(s.durationSec * zoom - 2, 14) }}
                  >
                    <span className="min-w-0">
                      <span className="block truncate">{s.name}</span>
                      <span className="block font-mono text-[10px] opacity-75">{s.durationSec}s</span>
                    </span>
                  </button>
                  {selectedShotId === s.id && (
                    <button
                      type="button"
                      aria-label={`删除分镜 ${s.name}`}
                      data-tip="删除分镜：删掉这个镜头（Delete 键也可以）"
                      onClick={onDeleteShot}
                      className="absolute top-1 z-10 flex h-[calc(100%-8px)] w-[22px] items-center justify-center rounded bg-[#3d2620] text-[12px] font-bold text-[#dfa08c]"
                      style={{ left: s.startSec * zoom + Math.max(s.durationSec * zoom - 2, 14) - 21 }}
                    >
                      ✕
                    </button>
                  )}
                </Fragment>
              ))}
              {doc.shots.length === 0 && (
                <span className="absolute left-2 top-1/2 -translate-y-1/2 text-[12px] text-[var(--dim)]">选择机位并添加分镜</span>
              )}
            </div>
          </div>

          {/* object action tracks （即梦式）: one header row + one
              动作轨道 row per character (and per object that already has
              clips / marks in the selected shot). */}
          {(() => {
            const selShot = doc.shots.find((s) => s.id === selectedShotId) ?? null;
            const trackEls = doc.elements.filter(
              (e) =>
                e.kind === "mannequin" ||
                (selShot != null &&
                  (selShot.actions.some((a) => a.elementId === e.id) ||
                    (selShot.marks?.[e.id]?.length ?? 0) > 0)),
            );
            return trackEls.map((el) => {
              const selClips = selShot ? selShot.actions.filter((a) => a.elementId === el.id) : [];
              const selMarks = selShot ? (selShot.marks?.[el.id] ?? []) : [];
              const trackEnabled = selClips.some((c) => c.enabled !== false);
              const pathClip = selClips.find((c) => c.path && c.path.length >= 2);
              const pathCount = pathClip?.path?.length ?? 0;
              const marking = markModeElId === el.id;
              const collapsed = collapsedTracks.has(el.id);
              return (
                <div key={el.id}>
                  {/* object header row */}
                  <div className="flex h-9 items-stretch border-t border-[var(--border)]">
                    <div className="sticky left-0 z-10 flex w-[148px] shrink-0 items-center gap-0.5 bg-[var(--surface)] px-2 text-[12.5px]">
                      <button
                        type="button"
                        aria-expanded={!collapsed}
                        aria-label={collapsed ? `展开 ${el.name} 的轨道` : `收起 ${el.name} 的轨道`}
                        data-tip={collapsed ? `展开轨道：展开「${el.name}」的轨迹行和动作行` : `收起轨道：收起「${el.name}」的轨迹行和动作行，只留这一行`}
                        onClick={() => toggleTrackCollapsed(el.id)}
                        className="flex h-7 w-5 shrink-0 items-center justify-center rounded text-[10px] text-[var(--dim)] hover:bg-[var(--surface-alt)] hover:text-[var(--text)]"
                      >
                        <span aria-hidden="true">{collapsed ? "▸" : "▾"}</span>
                      </button>
                      <span aria-hidden="true">{el.kind === "mannequin" ? "🧍" : "🧊"}</span>
                      <span className="min-w-0 flex-1 truncate font-medium">{el.name}</span>
                      <button
                        type="button"
                        aria-label={`给 ${el.name} 添加动作`}
                        data-tip="添加动作：给它挑一个动作；当前分镜没动作时放进当前分镜，已有动作时自动新建分镜，不覆盖原有动作"
                        onClick={() => onQuickAddClip(el.id)}
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[15px] text-[var(--dim)] hover:bg-[var(--surface-alt)] hover:text-[var(--text)]"
                      >
                        ＋
                      </button>
                      {(selClips.length > 0 || selMarks.length > 0) && (
                        <button
                          type="button"
                          aria-label={`删除 ${el.name} 在当前镜头的动作轨道`}
                          data-tip="删除轨道：删掉这个对象在当前镜头里的全部动作与轨迹标记"
                          onClick={() => onDeleteTrack(el.id)}
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[13px] text-[var(--dim)] hover:bg-[#3d2620] hover:text-[#dfa08c]"
                        >
                          🗑
                        </button>
                      )}
                    </div>
                    {!collapsed && (
                    <div
                      className="relative flex flex-1 items-center gap-2 px-2 text-[12px]"
                      onDoubleClick={() => onQuickAddClip(el.id)}
                      title="双击空白处给这个对象新建一个动作"
                    >
                      {selMarks.length > 0 ? (
                        <span className="text-[#d59db4]">标记轨迹 {selMarks.length} 点</span>
                      ) : pathCount > 0 ? (
                        <span className="text-[var(--accent)]">轨迹 {pathCount} 点</span>
                      ) : (
                        <span className="text-[var(--dim)]">暂无轨迹</span>
                      )}
                      <button
                        type="button"
                        onClick={() => onStartDraw(el.id, "trajectory")}
                        data-tip="绘制轨迹：在地面上划一条路线，它沿着这条路线走"
                        className="min-h-[26px] rounded px-1.5 font-medium text-[var(--accent)] hover:bg-[var(--surface-alt)]"
                      >
                        ✎ 绘制轨迹
                      </button>
                      <button
                        type="button"
                        aria-pressed={marking}
                        data-tip="标记轨迹：逐点打点记轨迹——把对象摆好、拖播放头到时刻，点「标记当前帧」"
                        onClick={() => onToggleMarkMode(el.id)}
                        className={`min-h-[26px] rounded px-1.5 font-medium ${marking ? "bg-[var(--accent-2)]/30 text-[#d59db4]" : "text-[#d59db4] hover:bg-[var(--surface-alt)]"}`}
                      >
                        ◆ 标记轨迹
                      </button>
                      {marking && (
                        <>
                          <button
                            type="button"
                            onClick={() => onMarkNow(el.id)}
                            data-tip="标记当前帧：把对象现在的位置记成轨迹上的一个点"
                            className="min-h-[26px] rounded bg-[var(--accent-2)]/30 px-2 font-medium text-[#e8c3d2]"
                          >
                            标记当前帧（{selShot ? Math.min(Math.max(time - selShot.startSec, 0), selShot.durationSec).toFixed(1) : "0.0"}s）
                          </button>
                          {selMarks.length > 0 && (
                            <button
                              type="button"
                              onClick={() => onClearMarks(el.id)}
                              data-tip="清除标记：清掉这个对象的全部轨迹标记点"
                              className="min-h-[26px] rounded px-1.5 text-[var(--dim)] underline underline-offset-2"
                            >
                              清除标记
                            </button>
                          )}
                          <span className="hidden text-[var(--dim)] min-[900px]:inline">
                            把对象摆到位置、拖播放头到时刻，点「标记当前帧」逐点记下轨迹
                          </span>
                        </>
                      )}
                    </div>
                    )}
                  </div>
                  {/* action track row (hidden wholesale when this character
                      is folded — header row above stays as the strip) */}
                  {!collapsed && (
                  <div className="flex h-9 items-stretch border-t border-[var(--border)]/60">
                    <div className="sticky left-0 z-10 flex w-[148px] shrink-0 items-center gap-1 bg-[var(--surface)] px-2 pl-4 text-[12px]">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={trackEnabled}
                        aria-label={`${el.name} 的动作轨道${trackEnabled ? "已生效" : "未生效"}，点击切换`}
                        data-tip={selClips.length === 0 ? "动作轨道：还没有动作片段" : trackEnabled ? "动作轨道已生效：点一下设为未生效，播放时跳过" : "动作轨道未生效：点一下生效，播放时才演"}
                        disabled={selClips.length === 0}
                        onClick={() => onToggleTrack(el.id)}
                        className={`h-3.5 w-3.5 shrink-0 rounded-full border ${trackEnabled ? "border-[var(--accent)] bg-[var(--accent)]" : "border-[var(--dim)] bg-transparent"} disabled:opacity-40`}
                      />
                      <span className="truncate">动作轨道</span>
                      <span className={`ml-auto shrink-0 text-[11px] ${selClips.length === 0 ? "text-[var(--dim)]" : trackEnabled ? "text-[var(--accent)]" : "text-[var(--dim)]"}`}>
                        {selClips.length === 0 ? "无片段" : trackEnabled ? "生效" : "未生效"}
                      </span>
                    </div>
                    <div className="relative flex-1">
                      {doc.shots.flatMap((s) =>
                        s.actions
                          .filter((a) => a.elementId === el.id)
                          .map((c) => {
                            const label = actionDisplayName(doc, c.action);
                            const isSel = selectedClip?.shotId === s.id && selectedClip?.clipId === c.id;
                            const draggingThis = !!clipDrag && clipDrag.clipId === c.id;
                            const dispStart = draggingThis ? clipDrag.curStart : c.startSec;
                            const dispDur = draggingThis ? clipDrag.curEnd - clipDrag.curStart : c.durationSec;
                            const hasPath = !!c.path && c.path.length >= 2;
                            return (
                              <Fragment key={c.id}>
                                <button
                                  type="button"
                                  data-tip={`${s.name} · ${label}${c.enabled === false ? "（未生效）" : ""}：点一下选中并跳到这段；按住左右拖整段移动（时长不变）；拖左右两边改时长`}
                                  aria-label={`${el.name} 在 ${s.name} 的动作 ${label}`}
                                  aria-pressed={isSel}
                                  onPointerDown={(e) => {
                                    if (e.pointerType === "mouse" && e.button !== 0) return;
                                    beginClipDrag(e, s, c, "move");
                                  }}
                                  onPointerMove={moveClipDrag}
                                  onPointerUp={endClipDrag}
                                  onPointerCancel={endClipDrag}
                                  onClick={() => {
                                    if (suppressClipClickRef.current) {
                                      suppressClipClickRef.current = false;
                                      return;
                                    }
                                    onSelectShot(s);
                                    onSelectClip({ shotId: s.id, clipId: c.id });
                                    onSeek(s.startSec + c.startSec);
                                  }}
                                  className={`absolute top-1 flex h-[calc(100%-8px)] cursor-grab touch-none items-center overflow-hidden rounded px-2 text-left text-[11.5px] leading-tight active:cursor-grabbing ${
                                    c.enabled === false
                                      ? "bg-[var(--bg)] text-[var(--dim)] ring-1 ring-[var(--border)]"
                                      : "bg-[var(--surface-alt)] text-[var(--text)] ring-1 ring-[var(--accent)]/50 hover:ring-[var(--accent)]"
                                  } ${isSel ? "z-10 ring-2 ring-[#e8e6da]" : ""}`}
                                  style={{
                                    left: (s.startSec + dispStart) * zoom + 1,
                                    width: Math.max(dispDur * zoom - 2, 16),
                                  }}
                                >
                                  <span className="truncate">
                                    {label}
                                    {hasPath ? " · 路径" : ""}
                                  </span>
                                </button>
                                {/* edge grips: drag either side to retime
                                    this clip (frame-snapped, clamped). */}
                                <div
                                  aria-hidden="true"
                                  title="拖动改开始时间"
                                  className="absolute top-1 z-20 flex h-[calc(100%-8px)] w-[13px] cursor-ew-resize touch-none items-center justify-center"
                                  style={{ left: (s.startSec + dispStart) * zoom - 5 }}
                                  onPointerDown={(e) => beginClipDrag(e, s, c, "l")}
                                  onPointerMove={moveClipDrag}
                                  onPointerUp={endClipDrag}
                                  onPointerCancel={endClipDrag}
                                >
                                  <span className="h-[68%] w-[3px] rounded bg-white/75" />
                                </div>
                                <div
                                  aria-hidden="true"
                                  title="拖动改结束时间"
                                  className="absolute top-1 z-20 flex h-[calc(100%-8px)] w-[13px] cursor-ew-resize touch-none items-center justify-center"
                                  style={{ left: (s.startSec + dispStart + dispDur) * zoom - 8 }}
                                  onPointerDown={(e) => beginClipDrag(e, s, c, "r")}
                                  onPointerMove={moveClipDrag}
                                  onPointerUp={endClipDrag}
                                  onPointerCancel={endClipDrag}
                                >
                                  <span className="h-[68%] w-[3px] rounded bg-white/75" />
                                </div>
                                {draggingThis && (
                                  <div
                                    className="pointer-events-none absolute -top-[17px] z-30 whitespace-nowrap rounded bg-black/85 px-2 py-0.5 font-mono text-[11px] text-[#eae7da]"
                                    style={{ left: Math.max((s.startSec + dispStart) * zoom, 0) }}
                                    aria-hidden="true"
                                  >
                                    起 {Math.round(dispStart * fps)}f · 止 {Math.round((dispStart + dispDur) * fps)}f（{dispDur.toFixed(2)}s）
                                  </div>
                                )}
                                {isSel && (
                                  <button
                                    type="button"
                                    aria-label={`删除动作片段 ${label}`}
                                    data-tip="删除片段：删掉这个动作片段（Delete 键也可以；只删这一段）"
                                    onClick={() => onDeleteClip(s.id, c.id)}
                                    className="absolute top-1 z-20 flex h-[calc(100%-8px)] w-[22px] items-center justify-center rounded bg-[#3d2620] text-[12px] font-bold text-[#dfa08c]"
                                    style={{ left: (s.startSec + dispStart + dispDur) * zoom - 21 }}
                                  >
                                    ✕
                                  </button>
                                )}
                                {isSel && hasPath && (
                                  <div
                                    className="absolute top-1 z-20 flex h-[calc(100%-8px)] items-stretch gap-1"
                                    style={{ left: (s.startSec + dispStart + dispDur) * zoom + 3 }}
                                  >
                                    <button
                                      type="button"
                                      aria-label={`编辑 ${label} 的路径点`}
                                      data-tip="编辑路径点：拖动点改位置、点线段中点加点、选中点可删"
                                      onClick={() => onEditPathClip(s.id, c.id)}
                                      className="flex items-center justify-center whitespace-nowrap rounded bg-[var(--surface-alt)] px-2 text-[11px] font-medium text-[var(--accent)] ring-1 ring-[var(--accent)]/60"
                                    >
                                      ✎ 编辑点
                                    </button>
                                    <button
                                      type="button"
                                      aria-label={`删除 ${label} 的轨迹`}
                                      data-tip="删除轨迹：只删这条轨迹线，动作片段保留、在原地表演"
                                      onClick={() => onDeleteClipPath(s.id, c.id)}
                                      className="flex items-center justify-center whitespace-nowrap rounded bg-[#3d2620] px-2 text-[11px] font-medium text-[#dfa08c] ring-1 ring-[#dfa08c]/50"
                                    >
                                      删除轨迹
                                    </button>
                                  </div>
                                )}
                              </Fragment>
                            );
                          }),
                      )}
                      {selClips.length === 0 && (
                        <button
                          type="button"
                          onClick={() => onQuickAddClip(el.id)}
                          data-tip="添加动作：给它挑一个动作放进时间轴"
                          className="absolute left-2 top-1/2 flex min-h-[26px] -translate-y-1/2 items-center rounded-md border border-dashed border-[var(--border)] px-2.5 text-[12px] text-[var(--dim)] hover:border-[var(--accent)] hover:text-[var(--text)]"
                        >
                          ＋ 添加动作
                        </button>
                      )}
                    </div>
                  </div>
                  )}
                </div>
              );
            });
          })()}
        </div>
      </div>
    </div>
  );
}
