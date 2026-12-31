// Actions for the integrated 3D director's desk: its actions are all
// dd-prefixed and only ever touch the dd_* tables.
//
// Data model: one scene row = one director project whose `doc` is the full
// scene JSON. The doc shape is a CUSTOM structure inspired by
// kunpeng-director's DirectorSceneFile v2 — it is not isomorphic to v2:
// top-level `shots` instead of `plans`, no `groups`/`exports`, extra
// `name`/`environment` fields, and extra element kinds (window/bar/table/
// chair/lamp) that v2 does not have. Carrying data into the main canvas or
// into real Kunpeng v2 requires the schema mapping layer (plan task P1.5).
// The phase-1 research report is stored verbatim as a report row.

import { defineAction, z, type ActionsModule } from "@hatch/space-sdk";
import { asc, desc, eq, isNull } from "drizzle-orm";
import * as schema from "./directorSchema";
import { PHASE1_REPORT_MD, SCHEMA_MAP_MD } from "./director-report-data";
import directorImportData from "./director-import-data.json";

// ---------------------------------------------------------------------------
// Demo scene: 《雨夜咖啡馆》 — greybox previs, 3 shots / 12 seconds.
// Coordinates in meters, y-up. Element/shot field names follow kunpeng core.
// ---------------------------------------------------------------------------

const v3 = (x: number, y: number, z: number) => ({ x, y, z });

export const DEMO_SCENE_DOC = {
  version: 2,
  name: "雨夜咖啡馆 · 预演",
  aspect: "16:9" as const,
  origin: {
    kind: "free",
    title: "第一阶段可行性验证演示场景",
  },
  environment: {
    mood: "night" as const,
    keyIntensity: 2.2,
    ambientIntensity: 0.55,
    fogDensity: 0.028,
    keyColor: "#ffb46b",
  },
  elements: [
    // --- set ---
    { id: "el-floor", kind: "box", name: "木地板", position: v3(0, -0.05, 0), rotationDeg: v3(0, 0, 0), scale: v3(13, 0.1, 9), color: "#4a3423", visible: true },
    { id: "el-wall-back", kind: "wall", name: "后墙·左段", position: v3(-4.4, 1.7, -4.4), rotationDeg: v3(0, 0, 0), scale: v3(4.2, 3.4, 0.18), color: "#3d434f", visible: true },
    { id: "el-wall-back2", kind: "wall", name: "后墙·右段", position: v3(4.4, 1.7, -4.4), rotationDeg: v3(0, 0, 0), scale: v3(4.2, 3.4, 0.18), color: "#3d434f", visible: true },
    { id: "el-window", kind: "window", name: "落地窗（雨）", position: v3(0, 1.75, -4.45), rotationDeg: v3(0, 0, 0), scale: v3(4.4, 3.3, 0.06), color: "#8fb4cc", visible: true },
    { id: "el-wall-left", kind: "wall", name: "左侧墙", position: v3(-6.4, 1.7, 0), rotationDeg: v3(0, 90, 0), scale: v3(9, 3.4, 0.18), color: "#363c47", visible: true },
    { id: "el-bar", kind: "bar", name: "吧台", position: v3(-4.6, 0, -2.2), rotationDeg: v3(0, 18, 0), scale: v3(3.4, 1.08, 0.8), color: "#5d4128", visible: true },
    { id: "el-table1", kind: "table", name: "圆桌 A", position: v3(1.4, 0, -0.6), rotationDeg: v3(0, 0, 0), scale: v3(1, 1, 1), color: "#6b4e30", visible: true },
    { id: "el-table2", kind: "table", name: "圆桌 B", position: v3(3.6, 0, 1.8), rotationDeg: v3(0, 0, 0), scale: v3(1, 1, 1), color: "#6b4e30", visible: true },
    { id: "el-chair1", kind: "chair", name: "椅子 A1", position: v3(0.55, 0, -0.55), rotationDeg: v3(0, 115, 0), scale: v3(1, 1, 1), color: "#54402a", visible: true },
    { id: "el-chair2", kind: "chair", name: "椅子 A2", position: v3(2.25, 0, -0.7), rotationDeg: v3(0, -115, 0), scale: v3(1, 1, 1), color: "#54402a", visible: true },
    { id: "el-lamp1", kind: "lamp", name: "吊灯·吧台", position: v3(-4.6, 2.6, -2.2), rotationDeg: v3(0, 0, 0), scale: v3(1, 1, 1), color: "#ffb46b", visible: true },
    { id: "el-lamp2", kind: "lamp", name: "吊灯·圆桌", position: v3(1.4, 2.6, -0.6), rotationDeg: v3(0, 0, 0), scale: v3(1, 1, 1), color: "#ffb46b", visible: true },
    { id: "el-plant", kind: "cylinder", name: "绿植柱", position: v3(5.6, 0, -3.4), rotationDeg: v3(0, 0, 0), scale: v3(0.55, 1.15, 0.55), color: "#3f5a3a", visible: true },
    // --- cast ---
    { id: "el-linwan", kind: "mannequin", name: "林晚", position: v3(3.4, 0, 3.4), rotationDeg: v3(0, -140, 0), scale: v3(1, 1, 1), color: "#7d9bb3", visible: true, poseId: "stand", joints: {}, heightM: 1.68, bodyType: "female" },
    { id: "el-chenmo", kind: "mannequin", name: "陈默", position: v3(0.55, 0, -0.55), rotationDeg: v3(0, 115, 0), scale: v3(1, 1, 1), color: "#b0563f", visible: true, poseId: "sit", joints: {}, heightM: 1.78, bodyType: "male" },
  ],
  shots: [
    {
      id: "shot-1",
      name: "镜头1 · 林晚进店走向窗边",
      startSec: 0,
      durationSec: 5,
      cameraMove: "follow",
      cameraStart: { position: v3(5.6, 2.1, 5.8), target: v3(1.8, 1.1, 1.2), fov: 42 },
      cameraEnd: { position: v3(3.4, 1.8, 2.6), target: v3(0.2, 1.2, -2.4), fov: 38 },
      cameraKeyframes: [],
      elementStates: {},
      actions: [
        { id: "act-1a", elementId: "el-linwan", action: "walk", startSec: 0.4, durationSec: 4.2, from: v3(3.4, 0, 3.4), to: v3(0.4, 0, -3.2), fromRotY: -140, toRotY: -168 },
      ],
      notes: "跟拍：林晚穿过店内走到落地窗前停下。",
    },
    {
      id: "shot-2",
      name: "镜头2 · 陈默抬头招手",
      startSec: 5,
      durationSec: 3.5,
      cameraMove: "push",
      cameraStart: { position: v3(3.1, 1.6, 1.9), target: v3(0.7, 1.0, -0.6), fov: 40 },
      cameraEnd: { position: v3(2.0, 1.45, 0.9), target: v3(0.6, 1.05, -0.55), fov: 34 },
      cameraKeyframes: [],
      elementStates: {},
      actions: [
        { id: "act-2a", elementId: "el-chenmo", action: "wave", startSec: 0.5, durationSec: 2.4, from: v3(0.55, 0, -0.55), to: v3(0.55, 0, -0.55), fromRotY: 115, toRotY: 128 },
      ],
      notes: "缓推近景：陈默坐在圆桌旁，抬头向窗边招手。",
    },
    {
      id: "shot-3",
      name: "镜头3 · 窗前对话",
      startSec: 8.5,
      durationSec: 3.5,
      cameraMove: "orbit",
      cameraStart: { position: v3(-2.6, 1.7, -0.6), target: v3(0.5, 1.15, -2.9), fov: 44 },
      cameraEnd: { position: v3(2.8, 1.9, -0.8), target: v3(0.5, 1.15, -2.9), fov: 40 },
      // One real keyframe: the spherical-interpolation midpoint of this
      // orbit at t=1.75s (audit finding B — keyframes must exist in data,
      // not only in UI claims).
      cameraKeyframes: [
        { id: "kf-shot3-mid", timeSec: 1.75, position: v3(0.32, 1.82, 0.58), target: v3(0.5, 1.15, -2.9), fov: 42 },
      ],
      elementStates: {
        "el-chenmo": { position: v3(1.3, 0, -2.2), rotationDeg: v3(0, -35, 0), poseId: "stand" },
      },
      actions: [
        { id: "act-3a", elementId: "el-linwan", action: "point", startSec: 0.6, durationSec: 2.2, from: v3(0.4, 0, -3.2), to: v3(0.4, 0, -3.2), fromRotY: -168, toRotY: -152 },
      ],
      notes: "缓环绕：两人在窗前相对，林晚抬手指向窗外的雨。",
    },
  ],
};

// ---------------------------------------------------------------------------
// Bounding-box guard (audit finding A). The stage floor is 13×9 m; a
// ground-plane raycast glitch once saved the left wall at x=-515.7,
// z=-376.1 in shot 1's elementStates — 638 m off stage. Any element /
// per-shot state / action endpoint position far outside the stage box is
// rejected on save, and the seed/repair pass cleans rows already stored.
// ---------------------------------------------------------------------------

const POS_LIMIT = { absX: 20, absZ: 20, minY: -5, maxY: 15 };

type LooseVec = { x?: unknown; y?: unknown; z?: unknown };

function posOutOfBounds(p: LooseVec | undefined | null): boolean {
  if (!p || typeof p !== "object") return false;
  const { x, y, z } = p as { x: unknown; y: unknown; z: unknown };
  if (typeof x === "number" && Math.abs(x) > POS_LIMIT.absX) return true;
  if (typeof z === "number" && Math.abs(z) > POS_LIMIT.absZ) return true;
  if (typeof y === "number" && (y < POS_LIMIT.minY || y > POS_LIMIT.maxY)) return true;
  return false;
}

function findOutOfBounds(doc: unknown): string | null {
  if (!doc || typeof doc !== "object") return null;
  const d = doc as {
    elements?: { id?: unknown; position?: LooseVec }[];
    shots?: {
      id?: unknown;
      elementStates?: Record<string, { position?: LooseVec }>;
      actions?: { from?: LooseVec; to?: LooseVec; path?: LooseVec[] }[];
      marks?: Record<string, { position?: LooseVec }[]>;
    }[];
  };
  for (const el of d.elements ?? []) {
    if (posOutOfBounds(el.position)) return `元素 ${String(el.id)}`;
  }
  for (const shot of d.shots ?? []) {
    for (const [eid, st] of Object.entries(shot.elementStates ?? {})) {
      if (posOutOfBounds(st?.position)) return `镜头 ${String(shot.id)} 的元素状态 ${eid}`;
    }
    for (const clip of shot.actions ?? []) {
      if (posOutOfBounds(clip.from) || posOutOfBounds(clip.to)) {
        return `镜头 ${String(shot.id)} 的动作起止点`;
      }
      for (const pt of clip.path ?? []) {
        if (posOutOfBounds(pt)) return `镜头 ${String(shot.id)} 的路径点`;
      }
    }
    for (const list of Object.values(shot.marks ?? {})) {
      for (const m of list ?? []) {
        if (posOutOfBounds(m?.position)) return `镜头 ${String(shot.id)} 的轨迹标记`;
      }
    }
  }
  return null;
}

// The shot-3 keyframe added by the repair pass (same value as the seed).
const SHOT3_KEYFRAME = {
  id: "kf-shot3-mid",
  timeSec: 1.75,
  position: { x: 0.32, y: 1.82, z: 0.58 },
  target: { x: 0.5, y: 1.15, z: -2.9 },
  fov: 42,
};

/**
 * Targeted repair of already-stored scene docs (audit findings A + B):
 * - shot-1's corrupted per-shot overrides for the left wall and the floor
 *   are removed, restoring the elements' base positions for that shot;
 * - any per-shot element state whose position is outside the stage
 *   bounding box is removed (base position applies again);
 * - shot-3 gains its real camera keyframe when it has none.
 * Nothing else is touched; legitimate in-bounds edits are preserved.
 * Returns true when the doc changed.
 */
function repairSceneDoc(doc: unknown): boolean {
  if (!doc || typeof doc !== "object") return false;
  const d = doc as {
    shots?: {
      id?: unknown;
      elementStates?: Record<string, { position?: LooseVec }>;
      cameraKeyframes?: unknown[];
    }[];
  };
  if (!Array.isArray(d.shots)) return false;
  let changed = false;
  for (const shot of d.shots) {
    const states = shot.elementStates;
    if (states && typeof states === "object") {
      for (const eid of Object.keys(states)) {
        const st = states[eid];
        const namedCorruption =
          shot.id === "shot-1" && (eid === "el-wall-left" || eid === "el-floor");
        if (namedCorruption || posOutOfBounds(st?.position)) {
          delete states[eid];
          changed = true;
        }
      }
    }
    if (
      shot.id === "shot-3" &&
      Array.isArray(shot.cameraKeyframes) &&
      shot.cameraKeyframes.length === 0
    ) {
      shot.cameraKeyframes.push({ ...SHOT3_KEYFRAME });
      changed = true;
    }
  }
  return changed;
}

const sceneSummary = z.object({
  id: z.number(),
  name: z.string(),
  updated_at: z.string(),
});

// ---------------------------------------------------------------------------
// Prompt → scene plan (the describe box in the workbench).
//
// The old describe box ran a local regex parser that only understood five
// hard-coded phrasings; anything else ("一个公交站台") got "没解析出可执行
// 动作". Now the prompt goes to the model, which returns a structured plan
// in the stage's own vocabulary (element kinds / poses / camera moves), and
// the client applies that plan to the real scene document — building a
// whole new scene for scene descriptions, or adding people / cameras /
// action clips for modification prompts. The plan schema doubles as the
// inference schema, so what the client receives is already validated.
// ---------------------------------------------------------------------------

const planVec = z.object({ x: z.number(), y: z.number(), z: z.number() });
const planCam = z.object({ position: planVec, target: planVec, fov: z.number() });

const PLAN_ELEMENT_KINDS = [
  "mannequin", "box", "wall", "window", "cylinder", "table", "chair", "bar",
  "lamp", "sphere", "plane", "cone", "torus", "pyramid", "wedge", "frustum",
  "capsule", "column",
  // Layered-scene kinds: plants / architecture / fencing composites.
  "tree", "bush", "arch", "stairs", "roof", "fence",
] as const;

const PLAN_POSES = [
  "stand", "walk", "run", "sit", "wave", "point", "kneel", "lie", "hug",
  "lean", "headdown", "armscross", "squat",
] as const;

const PLAN_CAMERA_MOVES = [
  "static", "push", "pull", "truck-left", "truck-right", "pan-left",
  "pan-right", "tilt-up", "crane-up", "orbit", "arc-left", "arc-right",
  "follow", "tracking", "handheld", "zoom-in", "dolly-zoom",
] as const;

const planElement = z.object({
  kind: z.enum(PLAN_ELEMENT_KINDS),
  name: z.string().min(1).max(40),
  position: planVec,
  rotationY: z.number(),
  scale: planVec,
  color: z.string(),
  poseId: z.enum(PLAN_POSES).nullable(),
  heightM: z.number().nullable(),
  bodyType: z.enum(["male", "female"]).nullish(),
});

const planClip = z.object({
  elementName: z.string().min(1).max(40),
  action: z.enum(PLAN_POSES),
  startSec: z.number(),
  durationSec: z.number(),
  toName: z.string().nullable(),
  toPos: planVec.nullable(),
});

const planShot = z.object({
  name: z.string().min(1).max(60),
  durationSec: z.number(),
  cameraMove: z.enum(PLAN_CAMERA_MOVES),
  cameraStart: planCam,
  cameraEnd: planCam,
  states: z.array(
    z.object({
      elementName: z.string().min(1).max(40),
      position: planVec,
      rotationY: z.number(),
      poseId: z.enum(PLAN_POSES).nullable(),
    }),
  ).max(30),
  actions: z.array(planClip).max(12),
});

const scenePlan = z.object({
  reply: z.string().min(1).max(300),
  mode: z.enum(["replace", "modify"]),
  sceneName: z.string().nullable(),
  environment: z
    .object({
      mood: z.enum(["night", "dusk", "day"]),
      keyIntensity: z.number(),
      ambientIntensity: z.number(),
      fogDensity: z.number(),
      keyColor: z.string(),
    })
    .nullable(),
  elements: z.array(planElement).max(40),
  removeElementNames: z.array(z.string()).max(20),
  shots: z.array(planShot).max(6),
  addActions: z.array(planClip.extend({ shotName: z.string().nullable() })).max(12),
});

const SCENE_BUILDER_SYSTEM = `你是 3D 导演台的场景搭建引擎。用户用一句话描述想要的场景或修改，你输出结构化建场景计划，系统照计划在 3D 舞台上真实搭建。

输入格式：当前场景是精简 JSON——elements 每项 {name, kind, pos:[x,y,z]}，人物另有 pose；shots 每项 {name, move, dur}；mood 是当前氛围。引用现有元素时用 name 原名。

舞台坐标（米）：地面 x∈[-6.5,6.5]、z∈[-4.5,4.5]，y 向上、地面 y=0；+z 前侧、-z 背景侧。元素 position 是底部中心（lamp 除外），站立元素 y=0，元素不重叠、留走动通道。地面/台面用 box（如 scale=(11,0.12,7)、y=-0.06，顶面齐 y=0）。

元素 kind：mannequin 人物（heightM 1.6~1.85，poseId 姿势，bodyType 体型——男性 male、女性 female，按人物性别给，男女是两套不同的真实比例建模）；box 方体（地面/台面/长椅/站牌/顶棚配 scale）；wall 墙 scale=(长,高,0.18)；window 玻璃窗 scale=(宽,高,0.06)；column 圆柱（立柱/站牌杆）scale=(直径,高,直径)；cylinder 绿植柱（盆栽）；table 圆桌高约 0.76；chair 椅子高约 1、面朝 rotationY；bar 吧台约 1×1.1×1 按 scale 拉伸；lamp 灯，position 是悬挂点、y 取 2.4~2.8；plane 薄平面 scale=(宽,1,深)；sphere/cone/torus/pyramid/wedge/frustum/capsule 装饰几何体，大小约等于 scale。
分层复合件（搭庭院/建筑/园林时优先用这些，不要只堆 box）：
- tree 树（树干+树冠一体）：scale=(冠幅, 总高, 冠幅)，如 (2.2,3.2,2.2)；color 给树冠绿。
- bush 灌木丛（贴地团块）：scale=(宽, 高, 深)，如 (1.4,0.7,1.1)；color 给叶色。
- arch 拱门/月洞门（双柱+拱顶，中间可穿行）：scale=(宽, 高, 厚)，如 (2.2,2.2,0.35)（实高约 2.9 米），rotationY 决定门朝向。
- stairs 楼梯/台阶（5 级，向 -z 方向升高，rotationY 转向）：scale=(宽, 总高, 总进深)，如 (1.8,1.5,3)；要上到高处平台/屋顶时用它接平台。
- roof 双坡屋顶（三角棱柱，position 是檐口线高度 y=屋顶底边）：scale=(宽, 高, 进深)，如 (5,1.4,4)；必须压在墙体/方体建筑顶上用，y = 建筑高度。
- fence 围栏/栏杆（柱+双横杆一联）：scale=(长, 1, 0.1)，多联并排成排。

姿势/动作：stand、walk、run、sit、wave、point、kneel、lie、hug、lean、headdown、armscross。walk/run 必须给 toName 或 toPos；其余原地表演，toName/toPos 给 null。

运镜 cameraMove：static、push、pull、truck-left、truck-right、pan-left、pan-right、tilt-up、crane-up、orbit、arc-left、arc-right、follow、tracking、handheld、zoom-in、dolly-zoom。非 static 时 cameraEnd 与 cameraStart 拉开相符差距；static 两者相同。机位 position y 一般 1.2~3.5（可略出舞台），target 看向主体（y 约 1），fov 24~60（叙事 35~45）。

模式：
- replace：描述新场景/新地点（「一个公交站台」「一间教室」）或明确重建。elements 给完整场景，按下面的「分层搭建」组织，一般 10~24 个。人物按描述，没提给 0~2 个。shots 给 1~3 个看清场景的镜头，environment 按氛围给（day/dusk/night），sceneName 起中文名。

分层搭建（replace 必须按层组织，顺序只是组织方式、不是堆叠顺序）：
1. 地面层：一块地面/庭院铺地（box 大薄板，顶面齐 y=0），有院子时再给院内小径/台面分区。
2. 建筑层：主体建筑用 wall/box 搭墙体，有屋顶的压 roof（y=墙高），门洞位置留空或用 arch，窗用 window 嵌在墙面同侧，台阶/楼梯用 stairs 接地面与高处。
3. 植物层：tree 点景（角落/门旁/院中，1~4 棵）、bush 沿墙根/路边成排、花坛用 box 矮台 + bush。
4. 道具层：桌椅、灯（院里用 lamp 挂在 arch/柱上或立柱 column 顶）、围栏 fence 围合边界、标志性小品按场景补。
5. 人物层：按描述放人物，站在通道/门前/树下等合理位置，不挡门洞。
布局对应：描述里说「左/右/前/后/中央」时严格映射到舞台坐标（左=-x、右=+x、前=+z、后=-z），前后层次拉开（前景道具靠 +z、背景建筑靠 -z），不要把所有东西挤在中心一圈。
- modify：现有场景增删改。elements 只放新增；removeElementNames 放要删的现有元素原名；shots 只放新增镜头；addActions 放追加到已有镜头的动作（shotName 用现有镜头名，不确定给 null）。只为一个动作不要重建整场。
- 判断：出现完整新地点用 replace；动词性增删改用 modify。

引用规则：states/actions/addActions 的 elementName 与 toName 必须与 elements 或当前场景元素名一字不差；元素名用简短中文、不重名。无变化的字段给空数组/null，不要复述当前场景。

reply：一到两句中文说明搭了什么/改了什么，不提 JSON、schema 等实现词。`;

// ---------------------------------------------------------------------------
// Image-build TWO-STEP lane (2026-11-17, 作者三报「读图超时了」).
//
// History: (1) the original flow ran two serial inference calls inside
// ONE action request and died at ~60 s on the user's device; (2) the
// single-call fast lane (lean schema, 60 s budget, one lean retry)
// shipped, and the user STILL timed out on both attempts with the
// real 768 px photo — while the same action succeeded in the sandbox
// on a small test image. The pattern points at a per-REQUEST ceiling
// on the user's path (device → gateway → action): any single HTTP
// request that stays open too long gets cut, no matter how the server
// budgets its inference. The fix is therefore structural — split the
// work across TWO short requests, each designed to finish in seconds:
// - describeImage (vision): reads the picture and returns only a
//   compact SKETCH — scene name, setting line, mood, and at most 20
//   items with kind / 9-grid zone / rough scale / color / pose. The
//   output is a few hundred tokens, so the vision call ends fast.
// - planFromSketch (text-only): expands the sketch into the lean
//   scene plan (imageScenePlan: max 24 elements, max 2 camera-only
//   shots). Text-only generation of this size is far quicker than
//   vision+plan in one call, and if it ever fails the client retries
//   THIS step alone — the picture never has to be re-read.
// Each step gets a 50 s server budget, safely under the apparent
// per-request ceiling. The client drives the two calls in sequence
// and applies the returned plan exactly as before.
// ---------------------------------------------------------------------------

const imageScenePlan = z.object({
  reply: z.string().min(1).max(160),
  mode: z.enum(["replace", "modify"]),
  sceneName: z.string().nullable(),
  environment: z
    .object({
      mood: z.enum(["night", "dusk", "day"]),
      keyIntensity: z.number(),
      ambientIntensity: z.number(),
      fogDensity: z.number(),
      keyColor: z.string(),
    })
    .nullable(),
  elements: z.array(planElement).max(24),
  removeElementNames: z.array(z.string()).max(20),
  shots: z
    .array(
      z.object({
        name: z.string().min(1).max(60),
        durationSec: z.number(),
        cameraMove: z.enum(PLAN_CAMERA_MOVES),
        cameraStart: planCam,
        cameraEnd: planCam,
      }),
    )
    .max(2),
});

const IMAGE_PLAN_FROM_SKETCH_SYSTEM = `你是 3D 导演台的搭建引擎。上一步已经把用户图片读成了一份场景清单（JSON：场所、氛围、每样东西的种类/九宫格方位/大致尺寸/颜色/姿势），你按清单把场景在 3D 舞台上搭出来，输出结构化搭建计划。只输出计划本身，不输出描述文字。

舞台坐标（米）：地面 x∈[-6.5,6.5]、z∈[-4.5,4.5]，y 向上、地面 y=0；+z 是画面近处、-z 是远处，左=-x、右=+x。元素 position 是底部中心（lamp 除外），站立元素 y=0，元素不重叠、留走动通道。地面/台面用 box（如 scale=(11,0.12,7)、y=-0.06，顶面齐 y=0）。

元素 kind：mannequin 人物（heightM 1.6~1.85，poseId 姿势，bodyType 按性别给 male/female）；box 方体（地面/床/柜/台面等，按 scale 拉伸）；wall 墙 scale=(长,高,0.18)；window 玻璃窗 scale=(宽,高,0.06)，嵌在墙面同侧；column 圆柱 scale=(直径,高,直径)；cylinder 圆柱体（盆栽等）；table 圆桌高约 0.76；chair 椅子高约 1、面朝 rotationY；bar 吧台按 scale 拉伸；lamp 灯，position 是悬挂点、y 取 2.4~2.8；plane 薄平面 scale=(宽,1,深)；sphere/cone/torus/pyramid/wedge/frustum/capsule 装饰几何体，大小约等于 scale。
分层复合件（庭院/建筑优先用）：tree 树 scale=(冠幅,总高,冠幅)、color 给树冠绿；bush 灌木 scale=(宽,高,深)、color 给叶色；arch 拱门 scale=(宽,高,厚)，rotationY 决定朝向；stairs 楼梯（向 -z 升高）scale=(宽,总高,总进深)；roof 双坡屋顶 scale=(宽,高,进深)，压在墙体顶上、y=墙高；fence 围栏 scale=(长,1,0.1)，多联并排。

姿势 poseId：stand、walk、run、sit、wave、point、kneel、lie、hug、lean、headdown、armscross、squat。
运镜 cameraMove：static、push、pull、pan-left、pan-right、orbit、crane-up、handheld 等；非 static 时 cameraEnd 与 cameraStart 拉开相符差距，static 两者相同。机位 position y 一般 1.2~3.5，target 看向主体（y 约 1），fov 24~60。

展开方法（按清单逐项落实）：
1. 先按清单的 setting 补齐场景骨架：地面（室内给地板/地砖大薄板、室外给庭院铺地）、场所需要的围合墙面/边界——清单里列了的墙窗门照单放，室内场景默认补后墙与左右墙把房间围起来（窗嵌在清单所指的墙上）。
2. 清单每项按 zone 映射坐标：左=-x、右=+x、远=-z、近=+z，同区多项沿该区错开、不要叠在一起；scale 按清单给的大致尺寸（清单没给的按常识补）；color 照清单。
3. 人物按清单的 poseId 与 bodyType 放，站在家具/通道旁的合理位置，不挡门洞。
4. environment 按清单 mood 落实：night 给低照度暖/冷光按清单光色，dusk 偏暖低角度，day 明亮；sceneName 用清单给的名字。
只搭清单里有的东西（骨架地面墙面除外），不凭空加清单外的大件。

输出纪律（重要，超时就是输出太长害的）：
- elements 只给主要元素，总数不超过 20 个：地面、主要建筑/墙面门窗、标志性家具道具、植物、人物优先；细碎小摆设合并或舍去，不要为了齐全堆数量。
- shots 只给 1~2 个能看清布局的镜头，只给机位（cameraStart/cameraEnd），不要给逐元素状态、不要给动作片段。
- reply 一句话说清搭了什么，不提 JSON 等实现词。
- mode 按调用方在用户消息里的模式要求给；removeElementNames 在覆盖模式给空数组。`;

// ---------------------------------------------------------------------------
// Image SKETCH (step 1 of the two-step lane): the vision model reads
// the picture and returns ONLY this compact inventory — a few hundred
// tokens of output, so the request finishes in seconds instead of
// riding the per-request ceiling. Step 2 (planFromSketch) expands it.
// ---------------------------------------------------------------------------

const imageSketch = z.object({
  sceneName: z.string().min(1).max(30),
  setting: z.string().min(1).max(80),
  mood: z.enum(["night", "dusk", "day"]),
  lightHint: z.string().min(1).max(30),
  items: z
    .array(
      z.object({
        name: z.string().min(1).max(20),
        kind: z.enum(PLAN_ELEMENT_KINDS),
        zone: z.enum([
          "左远", "中远", "右远",
          "左中", "正中", "右中",
          "左近", "中近", "右近",
        ]),
        scale: planVec.nullable(),
        color: z.string().min(1).max(9),
        poseId: z.enum(PLAN_POSES).nullable(),
        bodyType: z.enum(["male", "female"]).nullable(),
      }),
    )
    .max(20),
});

const IMAGE_SKETCH_SYSTEM = `你是 3D 导演台的读图员。用户给你一张图片（照片、效果图、截图都可以），你只做一件事：把图里的场景读成一份简短清单输出。不要输出搭建计划、不要写长描述——清单越短越好，这是为了让请求快速返回。

清单字段：
- sceneName：按场景内容起一个简短中文名（如「深夜宿舍」「山间庭院」）。
- setting：一句话说清场所与地面（如「室内夜晚小卧室，旧木地板，四面旧墙」），不超过 40 字。
- mood：night / dusk / day，按图里光线给。
- lightHint：一句话光色（如「台灯暖黄光，窗外蓝夜」），不超过 15 字。
- items：图里看得见的主要东西，最多 20 件，按「地面/建筑（墙、门、窗、屋顶、台阶）→ 植物 → 家具道具 → 人物」的顺序列。每件给：
  - name：简短中文名，不重名；
  - kind：box 方体（地面/床/柜/台面/地板等）、wall 墙、window 窗、column 圆柱、cylinder 圆柱体、table 圆桌、chair 椅子、bar 吧台、lamp 灯、plane 薄平面（地毯/挂画等）、sphere/cone/torus/pyramid/wedge/frustum/capsule 装饰几何体、mannequin 人物、tree 树、bush 灌木、arch 拱门/门洞、stairs 楼梯台阶、roof 屋顶、fence 围栏；
  - zone：九宫格方位——画面左/中/右 × 远/中/近，九个值之一：左远、中远、右远、左中、正中、右中、左近、中近、右近（远=画面深处、近=靠近镜头）；
  - scale：大致尺寸（米，宽/高/深），拿不准给 null（灯给 null 即可，人物给 null）；
  - color：主色十六进制（如 #6b4a2f）；
  - poseId：只有人物给（stand/walk/run/sit/wave/point/kneel/lie/hug/lean/headdown/armscross/squat），其余给 null；
  - bodyType：只有人物按性别给 male/female，其余给 null。
只列看得见的主要东西：细碎小摆设（书本、瓶罐、杂物）合并成一件或舍去；地面本身不用列（写进 setting）；图里没有的人物不要列。`;

const ACTION_GEN_SYSTEM = `你是 3D 导演台的动作编排引擎。用户用一句话描述想要的人物动作，你把它编排成一段关键帧动画，系统照关键帧在灰色素模身上真实播放。

关节（11 个，角度制，每帧只给动到的关节、没给的按 0）：hips 骨盆、spine 脊柱、neck 脖子、shoulderL/shoulderR 肩、elbowL/elbowR 肘、hipL/hipR 髋（大腿）、kneeL/kneeR 膝。每关节 {x,y,z} 是绕三轴的旋转角度（度），约定：
- shoulder.x 负 = 手臂向前摆/抬（-84 约水平前指，-160 约上举过头）；shoulder.z 左正右负 = 手臂向侧方抬起（右臂 z=-158 是举到头侧挥手位，左臂 z=+158 对称）；elbow.x 负 = 小臂向前弯。
- hip.x 负 = 大腿向前抬（-88 约坐姿水平）；knee.x 正 = 小腿向后折（坐姿 86、跪姿 118）。
- spine.x 正 = 上身前倾（跑步 10、鞠躬 40~70）；spine.y = 上身左右转；neck.y = 头左右转（负向左）；hips.x 微调骨盆前倾。
- rootY 是整个人下沉量（米，≤0）：站立 0、坐下 -0.42、跪 -0.44、蹲下约 -0.35、跳起瞬间可 +0.15。

锚点例子：挥手 = shoulderR(0,0,-158) elbowR(0,0,-12)；指向 = shoulderR(-84,0,-4)；坐下 = hipL/hipR(-88,0,0) kneeL/kneeR(86,0,0) rootY -0.42。

编排要求：
- keyframes 给 3~8 帧，t 从 0 到 1（首帧 t=0、末帧 t=1 必须有）；loop=true 的动作末帧要回到首帧姿势（循环无缝），loop=false 的动作末帧停在结束姿势。
- durationSec 0.4~12 秒，按动作自然节奏给（挥手 2~3 秒、跳跃 1~1.5 秒、鞠躬 2.5 秒、舞蹈片段 6~10 秒）。
- travelM：动作自身带的前进位移（米）。「向前走三步」「冲过去」这类给位移（步行约 0.7 米/步）；原地动作给 0。位移由系统沿人物朝向执行，你只管关节动画；带位移的行走/奔跑要把腿的摆动编进去（左右腿交替 hip.x 正负摆动、膝盖配合、手臂反向摆）。
- name 起简短中文名（2~8 字，如「抱拳行礼」「原地踏步」）。reply 一句中文说明编了什么，不提 JSON 等实现词。`;

const generatedAction = z.object({
  reply: z.string().min(1).max(200),
  name: z.string().min(1).max(24),
  durationSec: z.number().min(0.4).max(12),
  loop: z.boolean(),
  travelM: z.number().min(0).max(6),
  keyframes: z
    .array(
      z.object({
        t: z.number().min(0).max(1),
        joints: z.record(z.string(), planVec),
        rootY: z.number().min(-1).max(0.4),
      }),
    )
    .min(2)
    .max(10),
});

const MODEL_GEN_SYSTEM = `你是 3D 导演台的模型搭建引擎。用户用一句话描述想要的一个模型（道具 / 家具 / 布景物件），你把它拆成 1~8 个基础几何部件，系统照部件在舞台上拼出这个模型。

部件 kind：box 方体、wall 墙板、window 玻璃、column 圆柱、cylinder 圆柱体、table 圆桌、chair 椅子、bar 吧台、lamp 吊灯、sphere 球、plane 薄板、cone 圆锥、torus 圆环、pyramid 金字塔、wedge 楔形、frustum 圆台、capsule 胶囊、mannequin 人物素模、tree 树（干+冠一体）、bush 灌木丛、arch 拱门、stairs 楼梯、roof 双坡屋顶、fence 围栏。

坐标：以模型中心地面为原点，dx 向右、dz 向前、dy 向上（米）。每个部件给 position 偏移 {x:dx, y:dy, z:dz}（position 是部件底部中心，lamp 是悬挂点）、scale 尺寸（米）、rotationY 朝向（度）、color 十六进制色（灰模道具多用中性色，可按描述给色）。

例子：「一张书桌」= 桌面 box scale(1.4,0.05,0.7) dy 0.73 + 四条桌腿 box scale(0.05,0.73,0.05) 分置四角 + 一个抽屉 box。「一棵树」= 树干 cylinder scale(0.18,1.6,0.18) + 树冠 sphere scale(1.6,1.8,1.6) dy 1.8。

name 起简短中文名；reply 一句中文说明拼了什么，不提 JSON 等实现词。部件不要重叠穿插得太离谱，比例按真实物件常识。`;

const generatedModel = z.object({
  reply: z.string().min(1).max(200),
  name: z.string().min(1).max(30),
  parts: z
    .array(
      z.object({
        kind: z.enum(PLAN_ELEMENT_KINDS),
        name: z.string().min(1).max(30),
        position: planVec,
        rotationY: z.number(),
        scale: planVec,
        color: z.string(),
      }),
    )
    .min(1)
    .max(8),
});

export const directorActions = {
  ddGetScene: defineAction({
    description: "Returns the current director scene document for one desk scope (the most recently updated scene in that scope), or null when that scope has none yet. ownerAssetId scopes to one canvas director node's own stage; omitted = the standalone desk pool (scenes owned by no node). Scopes never see each other's scenes — every desk is independent.",
    request: z.object({
      ownerAssetId: z.number().int().positive().optional(),
    }),
    response: z.object({
      scene: z
        .object({
          id: z.number(),
          name: z.string(),
          doc: z.string(),
          updated_at: z.string(),
        })
        .nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.ddScenes)
        .where(
          args.ownerAssetId != null
            ? eq(schema.ddScenes.ownerAssetId, args.ownerAssetId)
            : isNull(schema.ddScenes.ownerAssetId),
        )
        .orderBy(desc(schema.ddScenes.updatedAt))
        .limit(1);
      const row = rows[0];
      return {
        scene: row
          ? {
              id: row.id,
              name: row.name,
              doc: row.doc,
              updated_at: row.updatedAt.toISOString(),
            }
          : null,
      };
    },
  }),

  ddListScenes: defineAction({
    description: "Lists the stored director scenes of one desk scope (id, name, last-updated time), most recently updated first — the scene switcher reads this so older scenes stay reachable after a new one is created. ownerAssetId scopes to one canvas node's own scenes; omitted = the standalone desk pool only.",
    request: z.object({
      ownerAssetId: z.number().int().positive().optional(),
    }),
    response: z.object({
      scenes: z.array(sceneSummary),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.ddScenes)
        .where(
          args.ownerAssetId != null
            ? eq(schema.ddScenes.ownerAssetId, args.ownerAssetId)
            : isNull(schema.ddScenes.ownerAssetId),
        )
        .orderBy(desc(schema.ddScenes.updatedAt));
      return {
        scenes: rows.map((r) => ({
          id: r.id,
          name: r.name,
          updated_at: r.updatedAt.toISOString(),
        })),
      };
    },
  }),

  ddGetSceneById: defineAction({
    description: "Returns one stored director scene document by id (used when switching back to an older scene), or null when that id no longer exists.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      scene: z
        .object({
          id: z.number(),
          name: z.string(),
          doc: z.string(),
          updated_at: z.string(),
        })
        .nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.ddScenes)
        .where(eq(schema.ddScenes.id, args.id))
        .limit(1);
      const row = rows[0];
      return {
        scene: row
          ? {
              id: row.id,
              name: row.name,
              doc: row.doc,
              updated_at: row.updatedAt.toISOString(),
            }
          : null,
      };
    },
  }),

  ddSaveScene: defineAction({
    description: "Saves (creates or updates) a director scene document JSON and returns its id and save time. On create, ownerAssetId stamps the new scene as one canvas director node's own stage (omitted = the standalone desk pool); updates by id never move a scene between scopes.",
    request: z.object({
      id: z.number().int().positive().nullable(),
      name: z.string().min(1).max(120),
      doc: z.string().min(2).max(400_000),
      ownerAssetId: z.number().int().positive().optional(),
    }),
    response: z.object({
      id: z.number(),
      updated_at: z.string(),
    }),
    async handler(ctx, args) {
      // Validate the payload is real JSON before persisting it.
      const parsed: unknown = JSON.parse(args.doc);
      // Bounding-box guard: refuse to persist positions far off stage
      // (a raycast glitch once stored a wall 638 m away).
      const offender = findOutOfBounds(parsed);
      if (offender) {
        throw new Error(
          `保存被拦截：${offender} 的位置超出场景包围盒（舞台约 13×9 米），请把元素拖回舞台范围内再保存。`,
        );
      }
      const db = ctx.db<typeof schema>();
      const now = new Date();
      if (args.id != null) {
        const updated = await db
          .update(schema.ddScenes)
          .set({ name: args.name, doc: args.doc, updatedAt: now })
          .where(eq(schema.ddScenes.id, args.id))
          .returning({ id: schema.ddScenes.id });
        if (updated[0]) {
          ctx.invalidateQueries();
          return { id: updated[0].id, updated_at: now.toISOString() };
        }
      }
      const inserted = await db
        .insert(schema.ddScenes)
        .values({
          name: args.name,
          doc: args.doc,
          ownerAssetId: args.ownerAssetId ?? null,
          updatedAt: now,
        })
        .returning({ id: schema.ddScenes.id });
      const row = inserted[0];
      if (!row) throw new Error("saveScene: insert returned no rows");
      ctx.invalidateQueries();
      return { id: row.id, updated_at: now.toISOString() };
    },
  }),

  ddResetDemoScene: defineAction({
    description: "Restores the current director scene of one desk scope to the bundled demo scene (《雨夜咖啡馆》), overwriting that scope's most recently updated scene row, and returns the restored document so the client can swap it in (the restore itself is undoable client-side). ownerAssetId scopes to one canvas node's own stage; omitted = the standalone desk pool. A reset in one scope never touches another scope's scenes.",
    request: z.object({
      ownerAssetId: z.number().int().positive().optional(),
    }),
    response: z.object({
      id: z.number(),
      doc: z.string(),
      updated_at: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const doc = JSON.stringify(DEMO_SCENE_DOC);
      const rows = await db
        .select()
        .from(schema.ddScenes)
        .where(
          args.ownerAssetId != null
            ? eq(schema.ddScenes.ownerAssetId, args.ownerAssetId)
            : isNull(schema.ddScenes.ownerAssetId),
        )
        .orderBy(desc(schema.ddScenes.updatedAt))
        .limit(1);
      const row = rows[0];
      if (row) {
        await db
          .update(schema.ddScenes)
          .set({ name: DEMO_SCENE_DOC.name, doc, updatedAt: now })
          .where(eq(schema.ddScenes.id, row.id));
        ctx.invalidateQueries();
        return { id: row.id, doc, updated_at: now.toISOString() };
      }
      const inserted = await db
        .insert(schema.ddScenes)
        .values({
          name: DEMO_SCENE_DOC.name,
          doc,
          ownerAssetId: args.ownerAssetId ?? null,
          updatedAt: now,
        })
        .returning({ id: schema.ddScenes.id });
      const ins = inserted[0];
      if (!ins) throw new Error("resetDemoScene: insert returned no rows");
      ctx.invalidateQueries();
      return { id: ins.id, doc, updated_at: now.toISOString() };
    },
  }),

  ddDeleteScene: defineAction({
    description: "Deletes one stored director scene by id and returns the remaining scene summaries of the caller's desk scope (most recently updated first), so the switcher drops the deleted scene and the client can move to another scene of the SAME scope when the deleted one was on screen. ownerAssetId scopes the returned list to one canvas node's scenes; omitted = the standalone desk pool.",
    request: z.object({
      id: z.number().int().positive(),
      ownerAssetId: z.number().int().positive().optional(),
    }),
    response: z.object({
      deleted: z.boolean(),
      scenes: z.array(sceneSummary),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const removed = await db
        .delete(schema.ddScenes)
        .where(eq(schema.ddScenes.id, args.id))
        .returning({ id: schema.ddScenes.id });
      const rows = await db
        .select()
        .from(schema.ddScenes)
        .where(
          args.ownerAssetId != null
            ? eq(schema.ddScenes.ownerAssetId, args.ownerAssetId)
            : isNull(schema.ddScenes.ownerAssetId),
        )
        .orderBy(desc(schema.ddScenes.updatedAt));
      if (removed.length > 0) ctx.invalidateQueries();
      return {
        deleted: removed.length > 0,
        scenes: rows.map((r) => ({
          id: r.id,
          name: r.name,
          updated_at: r.updatedAt.toISOString(),
        })),
      };
    },
  }),

  ddListReports: defineAction({
    description: "Lists stored research reports (slug + title), in insertion order.",
    request: z.object({}),
    response: z.object({
      reports: z.array(
        z.object({ slug: z.string(), title: z.string() }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({ slug: schema.ddReports.slug, title: schema.ddReports.title })
        .from(schema.ddReports)
        .orderBy(asc(schema.ddReports.id));
      return { reports: rows };
    },
  }),

  ddGetReport: defineAction({
    description: "Returns one research report's full markdown body by slug.",
    request: z.object({ slug: z.string().min(1) }),
    response: z.object({
      report: z
        .object({ slug: z.string(), title: z.string(), body: z.string() })
        .nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.ddReports)
        .where(eq(schema.ddReports.slug, args.slug))
        .limit(1);
      const row = rows[0];
      return {
        report: row
          ? { slug: row.slug, title: row.title, body: row.body }
          : null,
      };
    },
  }),

  ddSeedContent: defineAction({
    description: "Seeds the phase-1 research report and the schema mapping table (schema-map-v1, shown as the plan-page appendix) when missing and keeps their stored copies in step with the shipped text (reports have no in-app editor), and applies the targeted audit repair to stored scene docs: removes shot-1's corrupted wall/floor overrides and any out-of-bounding-box element states, and adds shot-3's camera keyframe when missing. It deliberately does NOT seed any scene: the stage opens blank by default and scenes are created by the user.",
    request: z.object({}),
    response: z.object({
      seeded_scene: z.boolean(),
      seeded_report: z.boolean(),
      repaired_scene: z.boolean(),
      scenes: z.array(sceneSummary),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      // No scene seeding: the stage opens blank by default — preloading
      // the 《雨夜咖啡馆》 demo scene is exactly what the user asked to
      // stop. Stored user scenes are left untouched (the repair pass
      // below still applies to them).
      const seededScene = false;
      let seededReport = false;
      let repairedScene = false;

      const reportRows = await db.select({ id: schema.ddReports.id }).from(schema.ddReports).limit(1);
      if (reportRows.length === 0) {
        await db.insert(schema.ddReports).values({
          slug: "phase1-report",
          title: "第一阶段综合报告 · 源码审查与技术选型",
          body: PHASE1_REPORT_MD,
          updatedAt: new Date(),
        });
        seededReport = true;
      } else {
        // The report is bundled reference content with no in-app editor, so
        // keep the stored copy in step with the bundled text: published
        // corrections to the report reach readers instead of being masked
        // by the first seed.
        const existing = await db
          .select()
          .from(schema.ddReports)
          .where(eq(schema.ddReports.slug, "phase1-report"))
          .limit(1);
        const row = existing[0];
        if (row && row.body !== PHASE1_REPORT_MD) {
          await db
            .update(schema.ddReports)
            .set({
              title: "第一阶段综合报告 · 源码审查与技术选型",
              body: PHASE1_REPORT_MD,
              updatedAt: new Date(),
            })
            .where(eq(schema.ddReports.id, row.id));
          seededReport = true;
        }
      }

      // The schema mapping table (schema-映射表-v1.md) is bundled reference
      // content with no in-app editor, rendered as an appendix on the plan
      // page; keep its stored copy in step with the bundled text the same
      // way as the phase-1 report.
      {
        const mapRows = await db
          .select()
          .from(schema.ddReports)
          .where(eq(schema.ddReports.slug, "schema-map-v1"))
          .limit(1);
        const mapRow = mapRows[0];
        if (!mapRow) {
          await db.insert(schema.ddReports).values({
            slug: "schema-map-v1",
            title: "附录 · schema 映射表 v1（Kunpeng v1 → 主画布 stage_scenes）",
            body: SCHEMA_MAP_MD,
            updatedAt: new Date(),
          });
          seededReport = true;
        } else if (mapRow.body !== SCHEMA_MAP_MD) {
          await db
            .update(schema.ddReports)
            .set({
              title: "附录 · schema 映射表 v1（Kunpeng v1 → 主画布 stage_scenes）",
              body: SCHEMA_MAP_MD,
              updatedAt: new Date(),
            })
            .where(eq(schema.ddReports.id, mapRow.id));
          seededReport = true;
        }
      }

      // Targeted repair of stored scene docs (audit findings A + B). Runs
      // on every stored scene but only writes back when the narrow repair
      // rules actually change something.
      const storedScenes = await db.select().from(schema.ddScenes);
      for (const row of storedScenes) {
        try {
          const doc: unknown = JSON.parse(row.doc);
          if (repairSceneDoc(doc)) {
            await db
              .update(schema.ddScenes)
              .set({ doc: JSON.stringify(doc), updatedAt: new Date() })
              .where(eq(schema.ddScenes.id, row.id));
            repairedScene = true;
          }
        } catch {
          // Unparseable stored doc: leave it untouched.
        }
      }

      const all = await db
        .select()
        .from(schema.ddScenes)
        .orderBy(desc(schema.ddScenes.updatedAt));
      if (seededScene || seededReport || repairedScene) ctx.invalidateQueries();
      return {
        seeded_scene: seededScene,
        seeded_report: seededReport,
        repaired_scene: repairedScene,
        scenes: all.map((r) => ({
          id: r.id,
          name: r.name,
          updated_at: r.updatedAt.toISOString(),
        })),
      };
    },
  }),

  ddInterpretPrompt: defineAction({
    description: "Interprets a natural-language director prompt with the model and returns a structured scene plan (build a whole new scene, or add people / cameras / action clips to the current one) for the client to apply to the 3D stage.",
    request: z.object({
      /* 无字数限制（作者 2026-11-18）：提示词想写多长写多长。 */
      prompt: z.string().min(1),
      scene: z.string().max(30_000),
    }),
    response: scenePlan,
    async handler(ctx, args): Promise<z.infer<typeof scenePlan>> {
      const plan = await ctx.inference.complete(
        `当前场景（JSON）：\n${args.scene}\n\n用户提示词：${args.prompt}`,
        { system: SCENE_BUILDER_SYSTEM, schema: scenePlan, timeout_secs: 120 },
      );
      return plan;
    },
  }),

  ddDescribeImage: defineAction({
    description: "Step 1 of image-to-scene: reads an uploaded image with the vision model and returns ONLY a compact scene sketch (scene name, setting line, mood, light hint, and at most 20 items with kind / 9-grid zone / rough scale / color / pose). The tiny output keeps this request short — it exists because a single vision call that also emits the full build plan times out on the user's device. Feed the result to planFromSketch.",
    request: z.object({
      image: z.object({
        dataBase64: z.string().min(1).max(8_000_000),
        mimeType: z.string(),
      }),
    }),
    response: imageSketch,
    async handler(ctx, args): Promise<z.infer<typeof imageSketch>> {
      if (args.image.mimeType !== "image/jpeg" && args.image.mimeType !== "image/png") {
        throw new Error("只支持 JPG / PNG 图片，请换一张图再试");
      }
      return await ctx.inference.complete(
        "请看附带的图片，按系统要求输出场景清单。只输出清单，不要输出搭建计划。",
        {
          system: IMAGE_SKETCH_SYSTEM,
          images: [
            {
              dataBase64: args.image.dataBase64,
              mimeType: args.image.mimeType as "image/jpeg" | "image/png",
              caption: "用户上传的场景参考图",
            },
          ],
          schema: imageSketch,
          timeout_secs: 50,
        },
      );
    },
  }),

  ddPlanFromSketch: defineAction({
    description: "Step 2 of image-to-scene: expands a compact image sketch (from describeImage) into the lean structured scene plan the client applies — text-only inference, no image attached, so this request is short too. Rebuilds the stage from the pictured scene (replace) or adds its main elements into the current stage (insert); the user's chosen mode is enforced on the returned plan.",
    request: z.object({
      sketch: imageSketch,
      mode: z.enum(["replace", "insert"]),
      scene: z.string().max(30_000),
    }),
    response: scenePlan,
    async handler(ctx, args): Promise<z.infer<typeof scenePlan>> {
      const directive =
        args.mode === "replace"
          ? "模式要求（必须遵守）：用 replace 模式，把清单里的场景搭成一个新场景。清单里的建筑（含屋顶/门窗/台阶）、植物（树和灌木用 tree/bush）、道具、人物都要有对应元素，方位按清单的九宫格 zone 映射（左=-x、右=+x、近=+z、远=-z）。environment 按清单的 mood 与 lightHint 给，sceneName 用清单的 sceneName，removeElementNames 给空数组。"
          : "模式要求（必须遵守）：用 modify 模式，把清单里的主要元素补进当前舞台——elements 只放清单里有、当前场景还没有的元素（建筑、植物、道具优先，方位按清单的九宫格 zone 大致对应、避开当前场景已有元素）；removeElementNames 必须给空数组，不许删除或重建现有元素；shots 可给空数组。";
      const runLean = (extra: string) =>
        ctx.inference.complete(
          `当前场景（JSON）：\n${args.scene}\n\n图片场景清单（JSON）：\n${JSON.stringify(args.sketch)}\n\n请按系统要求把清单展开成搭建计划。\n\n${directive}${extra}`,
          {
            system: IMAGE_PLAN_FROM_SKETCH_SYSTEM,
            schema: imageScenePlan,
            timeout_secs: 50,
          },
        );
      let lean: z.infer<typeof imageScenePlan>;
      try {
        lean = await runLean("");
      } catch {
        // One automatic retry, essentials only: fewer elements and a
        // single shot shrink the output further. This step is
        // text-only, so a retry here never re-reads the picture.
        lean = await runLean(
          "\n\n快速模式（必须遵守）：只搭最重要的元素，总数不超过 12 个（地面、主体建筑/墙面、一两件标志性家具、有人物才放人物）；shots 只给 1 个镜头；reply 只给一句话。",
        );
      }
      // Expand the lean plan to the full scenePlan shape the client
      // applies: pictured-scene shots are viewing cameras, so their
      // per-element states and action clips are empty by design.
      // Enforce the chosen mode whatever the planner returned: insert
      // never deletes anything, replace always rebuilds.
      return {
        reply: lean.reply,
        mode: args.mode === "replace" ? ("replace" as const) : ("modify" as const),
        sceneName: lean.sceneName,
        environment: lean.environment,
        elements: lean.elements,
        removeElementNames: args.mode === "insert" ? [] : lean.removeElementNames,
        shots: lean.shots.map((s) => ({ ...s, states: [], actions: [] })),
        addActions: [],
      };
    },
  }),

  ddGenerateAction: defineAction({
    description: "Generates a custom figure action from a text prompt: the model choreographs keyframed joint animation (max 12 s, optional self-travel in meters) that the client stores in the scene doc and plays on the mannequin.",
    request: z.object({
      /* 无字数限制（作者 2026-11-18）。 */
      prompt: z.string().min(1),
    }),
    response: generatedAction,
    async handler(ctx, args): Promise<z.infer<typeof generatedAction>> {
      const out = await ctx.inference.complete(
        `用户想要的动作：${args.prompt}`,
        { system: ACTION_GEN_SYSTEM, schema: generatedAction, timeout_secs: 120 },
      );
      return out;
    },
  }),

  ddGenerateModel: defineAction({
    description: "Generates a stage model from a text prompt: the model decomposes the described object into 1–8 primitive parts (kind / offset / scale / color) that the client assembles into real stage elements.",
    request: z.object({
      /* 无字数限制（作者 2026-11-18）。 */
      prompt: z.string().min(1),
    }),
    response: generatedModel,
    async handler(ctx, args): Promise<z.infer<typeof generatedModel>> {
      const out = await ctx.inference.complete(
        `用户想要的模型：${args.prompt}`,
        { system: MODEL_GEN_SYSTEM, schema: generatedModel, timeout_secs: 120 },
      );
      return out;
    },
  }),
  ddImportTestSpace: defineAction({
    description: "One-time import of the director scenes the owner built in the standalone 导演台测试空间 (snapshotted verbatim into director-import-data.json at port time). Runs only while dd_scenes is completely empty, so it can never overwrite or duplicate scenes created inside this space; returns how many scenes it imported (0 when the import already happened or there was nothing to import).",
    request: z.object({}),
    response: z.object({
      imported: z.number(),
      skipped: z.boolean(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select({ id: schema.ddScenes.id })
        .from(schema.ddScenes)
        .limit(1);
      if (existing.length > 0) {
        return { imported: 0, skipped: true };
      }
      const rows = (
        directorImportData as {
          scenes?: { name: string; doc: string; updated_at: string }[];
        }
      ).scenes ?? [];
      let imported = 0;
      for (const row of rows) {
        // Keep only rows whose doc is real JSON; a corrupt snapshot
        // row is skipped rather than imported broken.
        try {
          JSON.parse(row.doc);
        } catch {
          continue;
        }
        const when = new Date(row.updated_at);
        await db.insert(schema.ddScenes).values({
          name: row.name,
          doc: row.doc,
          updatedAt: Number.isNaN(when.getTime()) ? new Date() : when,
        });
        imported += 1;
      }
      if (imported > 0) ctx.invalidateQueries();
      return { imported, skipped: false };
    },
  }),
} satisfies ActionsModule;
