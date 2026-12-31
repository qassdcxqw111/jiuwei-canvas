// Scene document model + playback evaluation.
// This is a custom structure inspired by Kunpeng DirectorSceneFile v2 —
// NOT isomorphic to it (top-level `shots` instead of `plans`, no
// `groups`/`exports`, extra `name`/`environment`, extra element kinds).
// Field names and semantics borrow from kunpeng-director packages/core
// (types.ts / playback.ts): elements with kinds, mannequins with 11 named
// joints and pose presets, sequence shots with start/duration, camera
// start/end + keyframes, and per-element action clips on a shot timeline.
// Porting to real Kunpeng v2 requires the schema mapping layer (see the
// plan page, task P1.5).

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export type JointName =
  | "hips" | "spine" | "neck"
  | "shoulderL" | "elbowL" | "shoulderR" | "elbowR"
  | "hipL" | "kneeL" | "hipR" | "kneeR";

export type ElementKind =
  | "mannequin" | "box" | "wall" | "window" | "cylinder"
  | "table" | "chair" | "bar" | "lamp"
  // Model-library primitives (updream-style free geometry set). "column"
  // is a plain cylinder; the older "cylinder" kind is the café plant pot.
  | "sphere" | "plane" | "cone" | "torus" | "pyramid" | "wedge"
  | "frustum" | "capsule" | "column"
  // Layered-scene kinds (Atlas-style image→space upgrade): real composite
  // set pieces so a pictured courtyard reads in layers — plants (tree /
  // bush), architecture (arch gate / stairs / gable roof), fencing.
  | "tree" | "bush" | "arch" | "stairs" | "roof" | "fence";

export interface DirectorElement {
  id: string;
  kind: ElementKind;
  name: string;
  position: Vec3;
  rotationDeg: Vec3;
  scale: Vec3;
  color: string;
  visible: boolean;
  /** 0..1, default 1 — rendered opacity (Jimeng-style 属性 · 不透明度）. */
  opacity?: number;
  /** Openable elements （窗户）: true = swung open on its hinge.
      Toggled by the roam F interact key (owner 2026-11-18: F 是交互，
      比如开门开窗户）; StageCanvas animates the hinge toward it. */
  open?: boolean;
  poseId?: string;
  joints?: Partial<Record<JointName, Vec3>>;
  /** Root Y offset (meters) captured with a frame-sampled dynamic pose;
      overrides the pose preset's own rootY when set. */
  poseRootY?: number;
  heightM?: number;
  /** Body build for mannequins: the male and female grey dummies are
      sculpted with genuinely different proportions (shoulder width,
      waist/hip ratio, limb thickness), not one body rescaled. Unset on
      legacy elements — bodyTypeOf() then infers from the name. */
  bodyType?: "male" | "female";
}

/** Effective body type of a mannequin element: the explicit field
    wins; otherwise infer from the name (character presets are named
    男性·… / 女性·…, and role names like 女服务员 carry the marker);
    default male. */
export function bodyTypeOf(el: Pick<DirectorElement, "bodyType" | "name">): "male" | "female" {
  if (el.bodyType) return el.bodyType;
  if (/女/.test(el.name)) return "female";
  return "male";
}

export interface CamState {
  position: Vec3;
  target: Vec3;
  fov: number;
}

export interface CameraKeyframe {
  id: string;
  timeSec: number; // relative to shot start
  position: Vec3;
  target: Vec3;
  fov: number;
}

export interface ActionClip {
  id: string;
  elementId: string;
  action: string; // pose/action id: stand walk run sit wave point kneel lie hug lean headdown armscross
  startSec: number; // relative to shot start
  durationSec: number;
  from: Vec3;
  to: Vec3;
  fromRotY?: number;
  toRotY?: number;
  /** Drawn waypoint path (ground points, y=0). When it has ≥2 points the
      clip travels the polyline instead of the straight from→to segment;
      `from`/`to` stay in sync with the first/last waypoints. Produced by
      the viewport path drawing （行走路径 / 移动路径 / 绘制轨迹）. */
  path?: Vec3[];
  /** Timeline action-track switch （生效 / 未生效）: false = the evaluator
      skips this clip entirely. Absent = enabled. */
  enabled?: boolean;
}

/** One trajectory mark （标记轨迹）: the element's position recorded at a
    shot-local time. Marks live on the shot, keyed by element id. */
export interface PathMark {
  timeSec: number; // relative to shot start
  position: Vec3;
}

export interface ElementState {
  position: Vec3;
  rotationDeg: Vec3;
  poseId?: string;
  /** Root Y offset for a frame-sampled dynamic pose in this shot. */
  rootY?: number;
}

/** One keyframe of a user-generated custom action （文本生成 / 本地导入）:
    a full joint pose at normalized time t (0..1 across the action). */
export interface CustomActionKey {
  t: number;
  joints: Partial<Record<JointName, Vec3>>;
  rootY: number;
}

/**
 * A custom action authored outside the built-in vocabulary — generated
 * from a text prompt by the model, or imported from a local JSON file.
 * Stored in the scene doc (SceneDoc.customActions) so clips can keep
 * referencing it by id across saves. `travelM` is the action's own
 * forward displacement in meters (0 = in place): a clip created from
 * the action travels that far along the figure's facing, independent
 * of any drawn trajectory.
 */
export interface CustomActionDef {
  id: string;
  name: string;
  durationSec: number; // 0.4..12
  loop: boolean;
  travelM: number;
  keyframes: CustomActionKey[];
}

/** Sentinel "clip ids" for the point-editing session (DeskApp's
    pathEdit state, StageCanvas's pathEdit prop): editing a drawn
    camera route reuses the exact clip-path editor — drag points,
    insert at segment midpoints, delete points — but the draft belongs
    to the shot's cameraPath / cameraTargetPath, not to an action
    clip. Finishing writes ONLY that route back; the camera's fixed
    start / end positions are never touched by trajectory editing or
    deletion. */
export const CAM_PATH_EDIT_ID = "__camera_path__";
export const CAM_TARGET_PATH_EDIT_ID = "__camera_target_path__";

export interface Shot {
  id: string;
  name: string;
  startSec: number;
  durationSec: number;
  cameraMove: string;
  cameraStart: CamState;
  cameraEnd: CamState;
  cameraKeyframes: CameraKeyframe[];
  /** User-drawn camera position path （绘制摄像机路径， owner
      2026-11-18): waypoints the camera travels along across the
      shot, in order, smoothed (Catmull-Rom, arc-length
      parameterised by the shot's smoothed progress). Each point's
      x/z is its ground position; its y is a HEIGHT OFFSET (metres,
      may be negative) added on top of the start/end height
      interpolation — points are placed on the ground (y = 0) and
      dragged up or down to raise / lower the camera there, so the
      route can climb and dip without disturbing the shot's base
      heights (playback clamps the result above the floor). */
  cameraPath?: Vec3[];
  /** User-drawn look-at path （绘制注视点轨迹）: waypoints the
      camera's target travels along across the shot — draw it along
      a character's route and the camera keeps watching that route.
      Same height-offset rule for each point's y. */
  cameraTargetPath?: Vec3[];
  elementStates: Record<string, ElementState>;
  actions: ActionClip[];
  /** Trajectory marks per element id （标记轨迹）: when an element has
      marks here and no governing action clip, its position follows the
      marks across the shot. */
  marks?: Record<string, PathMark[]>;
  notes?: string;
}

export interface SceneDoc {
  version: 2;
  name: string;
  aspect: "16:9" | "9:16";
  origin?: { kind: string; title: string };
  environment: {
    mood: "night" | "dusk" | "day";
    keyIntensity: number;
    ambientIntensity: number;
    fogDensity: number;
    keyColor: string;
    // Jimeng-style environment properties (all optional; absent = the
    // mood's built-in defaults, so older scene docs render unchanged).
    /** Environment preset name （影棚 / 雨夜咖啡馆 / 黄昏 / 白天外景）. */
    preset?: string;
    /** Solid backdrop color override; absent = mood background. */
    bgColor?: string;
    /** Ground disc tint; absent = built-in café floor gradient. */
    groundColor?: string;
    showGround?: boolean;
    /** 0..1 */
    groundOpacity?: number;
    /** Renderer tone-mapping exposure; absent = 1.12. */
    exposure?: number;
    showGrid?: boolean;
    /** Rain + wet street dressing (the café window set pieces built into
        the stage renderer). Absent = follows the preset: only the
        「雨夜咖啡馆」 preset turns it on; every other state is dry, so a
        blank stage never rains. The env panel's 「下雨」 switch writes
        this field explicitly. */
    rain?: boolean;
    /** One-click scene style currently applied （场景风格： 阳光 / 雨天 /
        灯笼夜 / 水粉 / 青绿动漫）. A style is only a bundle of the light /
        color / fog fields above — this marker just lets the env panel
        highlight the active style; any manual env edit clears it. */
    style?: string;
    /** Key light horizontal angle in degrees; absent = built-in position. */
    keyAngleDeg?: number;
    /** Key light pitch （仰角） in degrees; absent = built-in (~51°). */
    keyPitchDeg?: number;
    /** Key light shadow toggle; absent = on. */
    keyShadow?: boolean;
    // Three-light system （主光 above; 补光 / 轮廓光 here). Absent fill =
    // light off; absent rim = the mood's built-in rim light.
    fillColor?: string;
    fillIntensity?: number;
    rimColor?: string;
    rimIntensity?: number;
  };
  elements: DirectorElement[];
  shots: Shot[];
  /** User-generated / imported custom actions, by id. Clips reference
      them through ActionClip.action exactly like built-in ids. */
  customActions?: Record<string, CustomActionDef>;
}

export const v3 = (x = 0, y = 0, z = 0): Vec3 => ({ x, y, z });

// Stage bounding box (meters). The demo stage floor is 13×9 m; element
// positions must stay near it. A ground-plane raycast can intersect
// hundreds of meters away when the ray runs nearly parallel to the floor
// (that is how a wall once ended up at x=-515 in shot 1), so every drag
// result is clamped to this box before it is committed or saved.
export const STAGE_BOUNDS = { minX: -8, maxX: 8, minY: 0, maxY: 6, minZ: -6, maxZ: 6 };

export function clampToStage(p: Vec3): { pos: Vec3; clamped: boolean } {
  const pos: Vec3 = {
    x: Math.min(STAGE_BOUNDS.maxX, Math.max(STAGE_BOUNDS.minX, p.x)),
    y: Math.min(STAGE_BOUNDS.maxY, Math.max(STAGE_BOUNDS.minY, p.y)),
    z: Math.min(STAGE_BOUNDS.maxZ, Math.max(STAGE_BOUNDS.minZ, p.z)),
  };
  return { pos, clamped: pos.x !== p.x || pos.y !== p.y || pos.z !== p.z };
}

export function isOutsideStage(p: Vec3): boolean {
  return clampToStage(p).clamped;
}

// ---------------------------------------------------------------------------
// 画布节点落点规则（通用规则）
//
// 通用规则：所有不是固定位置新建的节点，默认都放在画布正中心。
// 导演台顶栏「新建节点」按键（作者 2026-11-17 定做成真功能）新建
// 导演台节点时，未指定落点一律用 defaultNodePosition() 取落点——
// 即画布中心 CANVAS_CENTER，不得散落随机位置或沿用上一个节点的
// 位置。
// 只有调用方明确给出固定落点时，才允许覆盖这个默认。
// ---------------------------------------------------------------------------

export interface CanvasPoint {
  x: number;
  y: number;
}

/** 画布正中心（画布坐标原点）。 */
export const CANVAS_CENTER: CanvasPoint = { x: 0, y: 0 };

/** 未指定固定位置新建节点时的默认落点：画布正中心。 */
export function defaultNodePosition(): CanvasPoint {
  return { ...CANVAS_CENTER };
}

export function totalDuration(doc: SceneDoc): number {
  return doc.shots.reduce((s, sh) => s + sh.durationSec, 0);
}

/** Recompute cumulative startSec from shot order. Mutates the passed doc. */
export function retimeShots(doc: SceneDoc): void {
  let t = 0;
  for (const sh of doc.shots) {
    sh.startSec = t;
    t += sh.durationSec;
  }
}

/**
 * The default document when the stage opens with nothing stored: a truly
 * blank stage — no elements, no set dressing, no rain, and no shots: the
 * timeline starts completely empty and the user adds their own cameras.
 * Just the dark infinite-grid floor. The user builds from here (by hand
 * or by prompt); nothing is pre-placed for them. Frame aspect defaults
 * to 16:9 until the user picks 9:16.
 */
export function blankSceneDoc(): SceneDoc {
  return {
    version: 2,
    name: "空白舞台",
    aspect: "16:9",
    origin: { kind: "free", title: "空白舞台（默认）" },
    environment: {
      mood: "night",
      keyIntensity: 2.2,
      ambientIntensity: 0.55,
      fogDensity: 0.012,
      keyColor: "#ffb46b",
      showGround: true,
      showGrid: true,
      rain: false,
    },
    elements: [],
    shots: [],
  };
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const smooth = (p: number) => {
  const t = clamp01(p);
  return t * t * (3 - 2 * t);
};
const lerp = (a: number, b: number, p: number) => a + (b - a) * p;
const lerpV = (a: Vec3, b: Vec3, p: number): Vec3 => ({
  x: lerp(a.x, b.x, p),
  y: lerp(a.y, b.y, p),
  z: lerp(a.z, b.z, p),
});

export interface EvalElement {
  position: Vec3;
  rotationDeg: Vec3;
  poseId: string;
  /** Root Y offset from a frame-sampled pose; null = the pose preset's. */
  rootY: number | null;
  /** walk/run gait phase in radians, null when not gaiting */
  gaitPhase: number | null;
  /** Gait overlay amplitude scale (locomotion variant), 1 = normal. */
  gaitAmp: number;
  /** wave oscillation phase in radians, null when not waving */
  wavePhase: number | null;
  /** Procedural in-place action being performed (beckon / jump / …):
      the stage samples its joints at `dynPhase` (0..1 across the clip,
      1 = held end frame after the clip finishes). */
  dynAction: string | null;
  dynPhase: number;
  actionId: string | null;
}

export interface Evaluated {
  shotIndex: number;
  shot: Shot | null;
  shotLocal: number;
  camera: CamState;
  elements: Map<string, EvalElement>;
}

/** Sample a ground-plane polyline at progress p (0..1) by arc
    length, so the camera travels the drawn route at even speed
    regardless of how the waypoints are spaced. */
function samplePolyline(pts: Vec3[], p: number): Vec3 {
  if (pts.length === 0) return { x: 0, y: 0, z: 0 };
  if (pts.length === 1) return { ...pts[0]! };
  const segs: number[] = [];
  let total = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const len = Math.hypot(pts[i + 1]!.x - pts[i]!.x, pts[i + 1]!.z - pts[i]!.z);
    segs.push(len);
    total += len;
  }
  if (total <= 0.0001) return { ...pts[0]! };
  let d = Math.min(Math.max(p, 0), 1) * total;
  for (let i = 0; i < segs.length; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    if (d <= segs[i]! || i === segs.length - 1) {
      const q = segs[i]! > 0.0001 ? d / segs[i]! : 0;
      return {
        x: a.x + (b.x - a.x) * q,
        y: a.y + (b.y - a.y) * q,
        z: a.z + (b.z - a.z) * q,
      };
    }
    d -= segs[i]!;
  }
  return { ...pts[pts.length - 1]! };
}

/** Sample a drawn camera route SMOOTHLY （平稳地走， owner
    2026-11-18): the waypoints are threaded with a Catmull-Rom spline
    (densified, then arc-length sampled), so the camera glides around
    corners instead of kinking at every point the way the raw
    point-to-point polyline did. The returned y is the waypoints'
    height offset interpolated along the same curve. */
function sampleSmoothRoute(pts: Vec3[], p: number): Vec3 {
  if (pts.length < 3) return samplePolyline(pts, p);
  const dense: Vec3[] = [];
  const cr = (p0: number, p1: number, p2: number, p3: number, t: number) => {
    const t2 = t * t;
    const t3 = t2 * t;
    return (
      0.5 *
      (2 * p1 +
        (-p0 + p2) * t +
        (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
        (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
    );
  };
  const STEPS = 20;
  for (let i = 0; i < pts.length - 1; i++) {
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p0 = pts[i - 1] ?? p1;
    const p3 = pts[i + 2] ?? p2;
    for (let k = 0; k < STEPS; k++) {
      const t = k / STEPS;
      dense.push({
        x: cr(p0.x, p1.x, p2.x, p3.x, t),
        y: cr(p0.y, p1.y, p2.y, p3.y, t),
        z: cr(p0.z, p1.z, p2.z, p3.z, t),
      });
    }
  }
  dense.push({ ...pts[pts.length - 1]! });
  return samplePolyline(dense, p);
}

/** Camera moves that track the primary action's performer: the
    generic 跟拍 plus the five follow presets （横拍 / 跟随拍 /
    怼脸倒退拍 / 斜侧跟拍 / 环绕跟拍）. */
const FOLLOW_MOVE_IDS = new Set([
  "follow",
  "follow-side",
  "follow-back",
  "follow-front",
  "follow-diag",
  "follow-orbit",
]);

function evalCamera(shot: Shot, local: number, doc: SceneDoc): CamState {
  const base = evalCameraBase(shot, local, doc);
  const hasPosPath = !!shot.cameraPath && shot.cameraPath.length >= 2;
  const hasTgtPath = !!shot.cameraTargetPath && shot.cameraTargetPath.length >= 2;
  if (!hasPosPath && !hasTgtPath) return base;
  // Drawn routes take over the travel （沿着轨迹平稳地走， owner
  // 2026-11-18): the position glides along the smoothed route, and
  // the route points' heights ride on top of the base height
  // interpolation as offsets, so an existing 起止机位 setup (and its
  // 高度变化） survives drawing a ground route.
  const dur = Math.max(shot.durationSec, 0.001);
  const p = smooth(clamp01(local / dur));
  let position = base.position;
  let target = base.target;
  if (hasPosPath) {
    const gp = sampleSmoothRoute(shot.cameraPath!, p);
    // Height offsets may be negative (fly lower than the base
    // height) but the camera never sinks through the floor.
    position = { x: gp.x, y: Math.max(0.25, base.position.y + gp.y), z: gp.z };
  }
  if (hasTgtPath) {
    const gp = sampleSmoothRoute(shot.cameraTargetPath!, p);
    target = { x: gp.x, y: Math.max(0.05, base.target.y + gp.y), z: gp.z };
  } else if (hasPosPath) {
    // No look-at route drawn: the camera must NOT swing on its own
    // （不要自己转来转去） — the base start→end target interpolation
    // would keep re-aiming it while it travels. Lock the heading to
    // the shot's opening framing instead: the target keeps its
    // initial offset from the camera, so the view direction stays
    // dead steady and the camera purely translates along its route.
    const off = {
      x: shot.cameraStart.target.x - shot.cameraStart.position.x,
      y: shot.cameraStart.target.y - shot.cameraStart.position.y,
      z: shot.cameraStart.target.z - shot.cameraStart.position.z,
    };
    target = {
      x: position.x + off.x,
      y: position.y + off.y,
      z: position.z + off.z,
    };
  }
  return { position, target, fov: base.fov };
}

function evalCameraBase(shot: Shot, local: number, doc: SceneDoc): CamState {
  const dur = Math.max(shot.durationSec, 0.001);
  const p = clamp01(local / dur);
  const kfs = [...shot.cameraKeyframes].sort((a, b) => a.timeSec - b.timeSec);
  if (kfs.length >= 1) {
    // Keyframes act as control points between cameraStart (t=0) and
    // cameraEnd (t=duration): the camera travels start → keyframes → end.
    // (The previous rule froze the camera on a lone keyframe for the whole
    // shot, which made a single keyframe useless.)
    const pts: { timeSec: number; cam: CamState }[] = [
      { timeSec: 0, cam: shot.cameraStart },
      ...kfs.map((k) => ({
        timeSec: Math.min(Math.max(k.timeSec, 0), dur),
        cam: { position: k.position, target: k.target, fov: k.fov } as CamState,
      })),
      { timeSec: dur, cam: shot.cameraEnd },
    ];
    if (local <= pts[0]!.timeSec) {
      const c = pts[0]!.cam;
      return { position: { ...c.position }, target: { ...c.target }, fov: c.fov };
    }
    const lastPt = pts[pts.length - 1]!;
    if (local >= lastPt.timeSec) {
      const c = lastPt.cam;
      return { position: { ...c.position }, target: { ...c.target }, fov: c.fov };
    }
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      if (local >= a.timeSec && local <= b.timeSec) {
        const q = smooth((local - a.timeSec) / Math.max(b.timeSec - a.timeSec, 0.001));
        return {
          position: lerpV(a.cam.position, b.cam.position, q),
          target: lerpV(a.cam.target, b.cam.target, q),
          fov: lerp(a.cam.fov, b.cam.fov, q),
        };
      }
    }
  }
  // Start/end interpolation in spherical space around the target, so
  // push/pull/orbit/arc all read as real camera moves.
  const s = smooth(p);
  const a = shot.cameraStart;
  const b = shot.cameraEnd;
  if (shot.cameraMove === "static") {
    return { position: { ...a.position }, target: { ...a.target }, fov: a.fov };
  }
  const target = lerpV(a.target, b.target, s);
  const offA = { x: a.position.x - a.target.x, y: a.position.y - a.target.y, z: a.position.z - a.target.z };
  const offB = { x: b.position.x - b.target.x, y: b.position.y - b.target.y, z: b.position.z - b.target.z };
  const sph = (o: Vec3) => {
    const r = Math.hypot(o.x, o.y, o.z) || 0.001;
    return { r, theta: Math.atan2(o.x, o.z), phi: Math.acos(Math.min(1, Math.max(-1, o.y / r))) };
  };
  const sa = sph(offA);
  const sb = sph(offB);
  let dTheta = sb.theta - sa.theta;
  while (dTheta > Math.PI) dTheta -= Math.PI * 2;
  while (dTheta < -Math.PI) dTheta += Math.PI * 2;
  const r = lerp(sa.r, sb.r, s);
  const theta = sa.theta + dTheta * s;
  const phi = lerp(sa.phi, sb.phi, s);
  let position: Vec3 = {
    x: target.x + r * Math.sin(phi) * Math.sin(theta),
    y: target.y + r * Math.cos(phi),
    z: target.z + r * Math.sin(phi) * Math.cos(theta),
  };
  let camTarget = target;
  // follow: shift camera with the primary action's performer. The
  // five follow presets （横拍 / 跟随拍 / 怼脸倒退拍 / 斜侧跟拍 /
  // 环绕跟拍， owner 2026-11-18) track at full strength — their
  // geometry was placed around the performer by applyCameraMove, so
  // the camera must move exactly as far as the performer does; the
  // older generic 跟拍 keeps its softer 0.85 lag.
  if (FOLLOW_MOVE_IDS.has(shot.cameraMove) && shot.actions.length > 0) {
    const primary = shot.actions[0]!;
    const at0 = evalActionPosition(primary, 0);
    const atT = evalActionPosition(primary, local);
    const k = shot.cameraMove === "follow" ? 0.85 : 1;
    const dx = (atT.x - at0.x) * k;
    const dz = (atT.z - at0.z) * k;
    position = { x: position.x + dx, y: position.y, z: position.z + dz };
    camTarget = { x: camTarget.x + dx, y: camTarget.y, z: camTarget.z + dz };
  }
  // follow-orbit （环绕跟拍）: while tracking the performer, the
  // camera also sweeps around them — the offset from the (already
  // shifted) target rotates ~120° across the shot, so the framing
  // travels from the performer's side toward their front.
  if (shot.cameraMove === "follow-orbit") {
    const ang = s * ((Math.PI * 2) / 3);
    const ox = position.x - camTarget.x;
    const oz = position.z - camTarget.z;
    const c = Math.cos(ang);
    const sn = Math.sin(ang);
    position = {
      x: camTarget.x + ox * c + oz * sn,
      y: position.y,
      z: camTarget.z - ox * sn + oz * c,
    };
  }
  // handheld: deterministic micro-shake on top of the interpolated path,
  // so 手持 actually reads differently from a locked-off move.
  if (shot.cameraMove === "handheld") {
    position = {
      x: position.x + Math.sin(local * 1.9) * 0.04,
      y: position.y + Math.sin(local * 2.7 + 1.3) * 0.03,
      z: position.z + Math.cos(local * 1.6) * 0.04,
    };
    camTarget = {
      x: camTarget.x + Math.sin(local * 1.9 + 0.4) * 0.015,
      y: camTarget.y + Math.sin(local * 2.7 + 1.7) * 0.012,
      z: camTarget.z + Math.cos(local * 1.6 + 0.4) * 0.015,
    };
  }
  void doc;
  return { position, target: camTarget, fov: lerp(a.fov, b.fov, s) };
}

/**
 * Realize a camera-move preset: derive cameraEnd from cameraStart so the
 * chosen move is what playback actually does. (Previously the move id was
 * only a label — every move played the same start→end interpolation, which
 * is why 15 of the 17 moves looked identical.) Keyframes are cleared,
 * because the evaluated path would otherwise keep following the old
 * control points instead of the new start/end pair.
 */
export function applyCameraMove(shot: Shot, moveId: string): void {
  const s = shot.cameraStart;
  const start: CamState = {
    position: { ...s.position },
    target: { ...s.target },
    fov: s.fov,
  };
  const end: CamState = {
    position: { ...s.position },
    target: { ...s.target },
    fov: s.fov,
  };
  const off: Vec3 = {
    x: s.position.x - s.target.x,
    y: s.position.y - s.target.y,
    z: s.position.z - s.target.z,
  };
  const dist = Math.hypot(off.x, off.y, off.z) || 6;
  const horiz = Math.hypot(off.x, off.z) || 0.001;
  const fwdH = { x: -off.x / horiz, z: -off.z / horiz }; // toward target, horizontal
  const rightH = { x: -fwdH.z, z: fwdH.x };
  const rotY = (v: Vec3, deg: number): Vec3 => {
    const r = (deg * Math.PI) / 180;
    const c = Math.cos(r);
    const sn = Math.sin(r);
    return { x: v.x * c + v.z * sn, y: v.y, z: -v.x * sn + v.z * c };
  };
  const shiftBoth = (dx: number, dz: number) => {
    end.position = { ...end.position, x: end.position.x + dx, z: end.position.z + dz };
    end.target = { ...end.target, x: end.target.x + dx, z: end.target.z + dz };
  };
  switch (moveId) {
    case "push":
      end.position = {
        x: s.target.x + off.x * 0.55,
        y: s.target.y + off.y * 0.55,
        z: s.target.z + off.z * 0.55,
      };
      break;
    case "pull":
      end.position = {
        x: s.target.x + off.x * 1.7,
        y: s.target.y + off.y * 1.7,
        z: s.target.z + off.z * 1.7,
      };
      break;
    case "truck-left":
      shiftBoth(rightH.x * -dist * 0.4, rightH.z * -dist * 0.4);
      break;
    case "truck-right":
      shiftBoth(rightH.x * dist * 0.4, rightH.z * dist * 0.4);
      break;
    case "tracking":
      shiftBoth(rightH.x * dist * 0.65, rightH.z * dist * 0.65);
      break;
    case "pan-left": {
      const dirT: Vec3 = {
        x: s.target.x - s.position.x,
        y: s.target.y - s.position.y,
        z: s.target.z - s.position.z,
      };
      const r = rotY(dirT, 28);
      end.target = { x: s.position.x + r.x, y: s.position.y + r.y, z: s.position.z + r.z };
      break;
    }
    case "pan-right": {
      const dirT: Vec3 = {
        x: s.target.x - s.position.x,
        y: s.target.y - s.position.y,
        z: s.target.z - s.position.z,
      };
      const r = rotY(dirT, -28);
      end.target = { x: s.position.x + r.x, y: s.position.y + r.y, z: s.position.z + r.z };
      break;
    }
    case "tilt-up":
      end.target = { ...end.target, y: end.target.y + dist * 0.3 };
      break;
    case "crane-up":
      end.position = { ...end.position, y: end.position.y + dist * 0.28 };
      end.target = { ...end.target, y: end.target.y + dist * 0.18 };
      break;
    case "orbit": {
      const r = rotY(off, 55);
      end.position = { x: s.target.x + r.x, y: s.target.y + r.y, z: s.target.z + r.z };
      break;
    }
    case "arc-left": {
      const r = rotY(off, 30);
      end.position = { x: s.target.x + r.x, y: s.target.y + r.y, z: s.target.z + r.z };
      break;
    }
    case "arc-right": {
      const r = rotY(off, -30);
      end.position = { x: s.target.x + r.x, y: s.target.y + r.y, z: s.target.z + r.z };
      break;
    }
    case "zoom-in":
      end.fov = Math.max(18, Math.round(s.fov * 0.6));
      break;
    case "dolly-zoom": {
      end.position = {
        x: s.target.x + off.x * 0.55,
        y: s.target.y + off.y * 0.55,
        z: s.target.z + off.z * 0.55,
      };
      const halfRad = (s.fov * Math.PI) / 360;
      const widened = (2 * Math.atan(Math.tan(halfRad) / 0.55) * 180) / Math.PI;
      end.fov = Math.min(80, Math.round(widened));
      break;
    }
    case "follow-side":
    case "follow-back":
    case "follow-front":
    case "follow-diag":
    case "follow-orbit": {
      // Follow presets （跟随人物拍摄， owner 2026-11-18): place the
      // camera around the SUBJECT in the preset's geometry — the
      // subject is the primary action's performer at its start (its
      // route gives the facing the geometry hangs on); with no
      // action clip, the subject is the current target and the
      // facing is the camera's own view direction. End = start: the
      // tracking itself comes from the evaluator, which shifts the
      // camera with the performer (and sweeps it around, for
      // follow-orbit).
      const clip = shot.actions.find((a) => a.enabled !== false) ?? shot.actions[0];
      let subj = { x: s.target.x, z: s.target.z };
      let dir = { x: fwdH.x, z: fwdH.z };
      if (clip) {
        const p0 = evalActionPosition(clip, 0);
        const p1 = evalActionPosition(clip, clip.startSec + clip.durationSec);
        subj = { x: p0.x, z: p0.z };
        const tx = p1.x - p0.x;
        const tz = p1.z - p0.z;
        const tl = Math.hypot(tx, tz);
        if (tl > 0.05) {
          dir = { x: tx / tl, z: tz / tl };
        } else if (typeof clip.fromRotY === "number") {
          const r = (clip.fromRotY * Math.PI) / 180;
          dir = { x: Math.sin(r), z: Math.cos(r) };
        }
      }
      const right = { x: -dir.z, z: dir.x };
      const place = (offX: number, offZ: number, camY: number, tgtY: number, ahead = 0) => {
        start.position = { x: subj.x + offX, y: camY, z: subj.z + offZ };
        start.target = { x: subj.x + dir.x * ahead, y: tgtY, z: subj.z + dir.z * ahead };
        end.position = { ...start.position };
        end.target = { ...start.target };
      };
      if (moveId === "follow-side") {
        // 横拍：directly beside the performer, travelling parallel.
        place(right.x * 3.4, right.z * 3.4, 1.5, 1.35);
      } else if (moveId === "follow-back") {
        // 跟随拍：behind the performer, looking past them ahead.
        place(-dir.x * 3.6, -dir.z * 3.6, 1.75, 1.35, 1.2);
      } else if (moveId === "follow-front") {
        // 怼脸倒退拍：close in front at face height, retreating as
        // the performer advances (the evaluator's shift does the
        // retreating).
        place(dir.x * 1.7, dir.z * 1.7, 1.55, 1.5);
      } else if (moveId === "follow-diag") {
        // 斜侧跟拍：front-side diagonal, ~45° off the facing.
        const dl = Math.hypot(dir.x + right.x, dir.z + right.z) || 1;
        place(((dir.x + right.x) / dl) * 3.2, ((dir.z + right.z) / dl) * 3.2, 1.6, 1.35);
      } else {
        // 环绕跟拍：starts beside the performer; the evaluator
        // sweeps the offset around them while tracking.
        place(right.x * 3.4, right.z * 3.4, 1.6, 1.35);
      }
      break;
    }
    default:
      // static / follow / handheld: end = start; follow & handheld get
      // their motion from the evaluator, static stays locked off.
      break;
  }
  shot.cameraStart = start;
  shot.cameraEnd = end;
  shot.cameraMove = moveId;
  shot.cameraKeyframes = [];
  // A preset redefines the whole move from the start pose: drawn
  // camera / look-at paths from a previous setup go with the old
  // keyframes, or playback would keep following the stale route.
  shot.cameraPath = undefined;
  shot.cameraTargetPath = undefined;
}

/** The points a clip travels: its drawn waypoint path when present,
    otherwise the straight from→to segment. */
export function clipPathPoints(clip: ActionClip): Vec3[] {
  return clip.path && clip.path.length >= 2 ? clip.path : [clip.from, clip.to];
}

/** Total travel length of a clip (polyline length when it has a path). */
export function clipPathLength(clip: ActionClip): number {
  const pts = clipPathPoints(clip);
  let len = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    len += Math.hypot(b.x - a.x, b.z - a.z);
  }
  return len;
}

/**
 * Turn a raw freehand stroke (hundreds of ground samples) into an
 * editable waypoint polyline: Douglas–Peucker keeps the stroke's shape
 * (5 cm tolerance), interpolated points are inserted so no segment is
 * longer than 0.6 m (every stretch of the line stays grabbable), and the
 * result is capped so the point count stays manageable. Click-drawn
 * paths pass through nearly untouched (their corners deviate far more
 * than the tolerance). Endpoints are always preserved.
 */
export function simplifyPathPoints(pts: Vec3[], maxPoints = 56): Vec3[] {
  if (pts.length <= 2) return pts.map((p) => ({ x: p.x, y: p.y, z: p.z }));
  const distToSeg = (p: Vec3, a: Vec3, b: Vec3): number => {
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const lenSq = dx * dx + dz * dz;
    const t = lenSq <= 1e-9
      ? 0
      : Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.z - a.z) * dz) / lenSq));
    return Math.hypot(p.x - (a.x + dx * t), p.z - (a.z + dz * t));
  };
  const keep = new Array<boolean>(pts.length).fill(false);
  keep[0] = true;
  keep[pts.length - 1] = true;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length > 0) {
    const [i0, i1] = stack.pop()!;
    let maxD = 0;
    let idx = -1;
    for (let i = i0 + 1; i < i1; i++) {
      const d = distToSeg(pts[i]!, pts[i0]!, pts[i1]!);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (idx >= 0 && maxD > 0.05) {
      keep[idx] = true;
      stack.push([i0, idx], [idx, i1]);
    }
  }
  let out = pts.filter((_, i) => keep[i]);
  const spaced: Vec3[] = [];
  for (let i = 0; i < out.length; i++) {
    const a = out[i]!;
    spaced.push(a);
    const b = out[i + 1];
    if (!b) break;
    const segLen = Math.hypot(b.x - a.x, b.z - a.z);
    const n = Math.floor(segLen / 0.6);
    for (let k = 1; k <= n; k++) {
      const q = k / (n + 1);
      spaced.push({
        x: a.x + (b.x - a.x) * q,
        y: a.y + (b.y - a.y) * q,
        z: a.z + (b.z - a.z) * q,
      });
    }
  }
  out = spaced;
  if (out.length > maxPoints) {
    const resampled: Vec3[] = [];
    for (let i = 0; i < maxPoints; i++) {
      resampled.push(out[Math.round((i * (out.length - 1)) / (maxPoints - 1))]!);
    }
    out = resampled;
  }
  const r2 = (v: number) => Math.round(v * 100) / 100;
  return out.map((p) => ({ x: r2(p.x), y: r2(p.y), z: r2(p.z) }));
}

/** Point at a given arc-length distance along a clip's path. */
function pointAtArc(clip: ActionClip, dist: number): Vec3 {
  const pts = clipPathPoints(clip);
  const last = pts[pts.length - 1]!;
  if (dist <= 0) return { ...pts[0]! };
  let remaining = dist;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const segLen = Math.hypot(b.x - a.x, b.z - a.z);
    if (remaining <= segLen || i === pts.length - 2) {
      const q = segLen <= 0.001 ? 0 : Math.min(remaining / segLen, 1);
      return lerpV(a, b, q);
    }
    remaining -= segLen;
  }
  return { ...last };
}

/** Eased travel distance (meters along the path) at a shot-local time. */
function evalActionDist(clip: ActionClip, local: number): number {
  const totalLen = clipPathLength(clip);
  if (local <= clip.startSec) return 0;
  if (local >= clip.startSec + clip.durationSec) return totalLen;
  return smooth((local - clip.startSec) / clip.durationSec) * totalLen;
}

function evalActionPosition(clip: ActionClip, local: number): Vec3 {
  return pointAtArc(clip, evalActionDist(clip, local));
}

/**
 * Heading (rotationDeg.y, degrees) along a clip's path at a shot-local
 * time: the direction from the current point toward a look-ahead point
 * ~0.3 m further along the path, so the figure's face and body always
 * point along the path tangent and corners turn smoothly instead of
 * snapping at each waypoint (or drifting from fromRotY to toRotY while
 * the path bends — the sideways-walking bug). Returns null when the
 * path has no travel direction (single point / zero length).
 */
export function evalActionHeading(clip: ActionClip, local: number): number | null {
  const pts = clipPathPoints(clip);
  if (pts.length < 2) return null;
  const totalLen = clipPathLength(clip);
  if (totalLen <= 0.01) return null;
  const d = evalActionDist(clip, local);
  const here = pointAtArc(clip, d);
  const ahead = pointAtArc(clip, Math.min(d + 0.3, totalLen));
  let dx = ahead.x - here.x;
  let dz = ahead.z - here.z;
  if (Math.hypot(dx, dz) < 0.01) {
    // At (or within a hair of) the path end: face along the last segment.
    const a = pts[pts.length - 2]!;
    const b = pts[pts.length - 1]!;
    dx = b.x - a.x;
    dz = b.z - a.z;
    if (Math.hypot(dx, dz) < 0.01) return null;
  }
  return Math.round(((Math.atan2(dx, dz) * 180) / Math.PI) * 10) / 10;
}

/** Position along a shot's trajectory marks （标记轨迹） at a shot-local
    time: clamped to the end marks, smooth-interpolated between them. */
export function evalMarksPosition(marks: PathMark[], local: number): Vec3 {
  const sorted = [...marks].sort((a, b) => a.timeSec - b.timeSec);
  const first = sorted[0]!;
  const lastM = sorted[sorted.length - 1]!;
  if (local <= first.timeSec) return { ...first.position };
  if (local >= lastM.timeSec) return { ...lastM.position };
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (local >= a.timeSec && local <= b.timeSec) {
      const q = smooth((local - a.timeSec) / Math.max(b.timeSec - a.timeSec, 0.001));
      return lerpV(a.position, b.position, q);
    }
  }
  return { ...lastM.position };
}

/**
 * One shot's camera at a shot-local time — the same start → keyframes
 * → end travel the timeline evaluation produces. The stage's camera
 * PiP uses this in 「机位」 mode so the little window follows the
 * selected shot's camera move in real time instead of freezing on
 * the shot's start pose (owner 2026-11-18).
 */
export function evaluateShotCamera(doc: SceneDoc, shot: Shot, localSec: number): CamState {
  return evalCamera(shot, localSec, doc);
}

export function evaluate(
  doc: SceneDoc,
  timeSec: number,
  opts?: { ignoreShotStates?: boolean },
): Evaluated {
  const total = totalDuration(doc);
  const t = Math.min(Math.max(timeSec, 0), Math.max(total - 0.001, 0));
  let shotIndex = doc.shots.length - 1;
  for (let i = 0; i < doc.shots.length; i++) {
    const sh = doc.shots[i]!;
    if (t < sh.startSec + sh.durationSec || i === doc.shots.length - 1) {
      shotIndex = i;
      break;
    }
  }
  const shot = doc.shots[shotIndex] ?? null;
  const elements = new Map<string, EvalElement>();
  if (!shot) {
    for (const el of doc.elements) {
      elements.set(el.id, {
        position: { ...el.position },
        rotationDeg: { ...el.rotationDeg },
        poseId: el.poseId ?? "stand",
        rootY: el.poseRootY ?? null,
        gaitPhase: null,
        gaitAmp: 1,
        wavePhase: null,
        dynAction: null,
        dynPhase: 0,
        actionId: null,
      });
    }
    return {
      shotIndex: -1,
      shot: null,
      shotLocal: 0,
      camera: { position: v3(7, 3.4, 8), target: v3(0, 1, 0), fov: 42 },
      elements,
    };
  }
  const local = t - shot.startSec;
  for (const el of doc.elements) {
    // Static preview （静态预演）: show the base arrangement only — no
    // per-shot states, no action clips; poses come from the elements.
    const st = opts?.ignoreShotStates ? undefined : shot.elementStates[el.id];
    let position = st ? { ...st.position } : { ...el.position };
    let rotationDeg = st ? { ...st.rotationDeg } : { ...el.rotationDeg };
    let poseId = st?.poseId ?? el.poseId ?? "stand";
    const rootY = st?.rootY ?? el.poseRootY ?? null;
    let gaitPhase: number | null = null;
    let gaitAmp = 1;
    let wavePhase: number | null = null;
    let dynAction: string | null = null;
    let dynPhase = 0;
    let actionId: string | null = null;

    // Disabled clips （时间轴动作轨道「未生效」) never govern.
    const clips = opts?.ignoreShotStates
      ? []
      : shot.actions.filter((a) => a.elementId === el.id && a.enabled !== false);
    // The clip that governs now: active one, else the last finished one
    // (element stays where the clip left it), else a future one has no effect.
    let governing: ActionClip | null = null;
    for (const c of clips) {
      if (local >= c.startSec && local <= c.startSec + c.durationSec) governing = c;
    }
    if (!governing) {
      const finished = clips
        .filter((c) => local > c.startSec + c.durationSec)
        .sort((a, b) => b.startSec - a.startSec)[0];
      if (finished) governing = finished;
    }
    if (!governing) {
      // A future clip pre-positions the element at the clip's start point,
      // so a performer waits where their action will begin.
      const future = clips
        .filter((c) => local < c.startSec)
        .sort((a, b) => a.startSec - b.startSec)[0];
      if (future) {
        position = { ...clipPathPoints(future)[0]! };
        // Waiting at the path's start: face along the path's first
        // stretch (fall back to the clip's stored fromRotY).
        const fh = evalActionHeading(future, future.startSec);
        if (fh != null) {
          rotationDeg = { ...rotationDeg, y: fh };
        } else if (future.fromRotY != null) {
          rotationDeg = { ...rotationDeg, y: future.fromRotY };
        }
      } else if (!opts?.ignoreShotStates) {
        // No clip governs: trajectory marks （标记轨迹） carry the element
        // across the shot when it has any.
        const marks = shot.marks?.[el.id];
        if (marks && marks.length > 0) {
          position = evalMarksPosition(marks, local);
          // Face where the marks are taking the element: toward the
          // position a moment later, so turns at marks swing smoothly
          // instead of the body sliding sideways along the line.
          if (marks.length >= 2) {
            const lastT = Math.max(...marks.map((m) => m.timeSec));
            const ahead = evalMarksPosition(marks, Math.min(local + 0.2, lastT));
            const dx = ahead.x - position.x;
            const dz = ahead.z - position.z;
            if (Math.hypot(dx, dz) > 0.01) {
              rotationDeg = {
                ...rotationDeg,
                y: Math.round(((Math.atan2(dx, dz) * 180) / Math.PI) * 10) / 10,
              };
            }
            // A person travelling a marked trajectory WALKS it: while
            // the marks are actually moving the figure (and its pose is
            // a standing-family one), the legs step with the travelled
            // distance — same stride as the walk gait — instead of the
            // figure gliding along the line frozen in its base pose.
            // A deliberately posed figure (sit / kneel / lie …) keeps
            // its pose and just travels.
            if (
              el.kind === "mannequin" &&
              (poseId === "stand" || poseId === "walk" || poseId === "run")
            ) {
              const sorted = [...marks].sort((a, b) => a.timeSec - b.timeSec);
              const t0 = sorted[0]!.timeSec;
              const tEnd = sorted[sorted.length - 1]!.timeSec;
              if (local > t0 && local < tEnd) {
                const aheadNow = evalMarksPosition(sorted, Math.min(local + 0.15, tEnd));
                const speed =
                  Math.hypot(aheadNow.x - position.x, aheadNow.z - position.z) / 0.15;
                if (speed > 0.08) {
                  let dist = 0;
                  let prev = evalMarksPosition(sorted, t0);
                  const steps = Math.max(1, Math.ceil((local - t0) / 0.1));
                  for (let i = 1; i <= steps; i++) {
                    const p = evalMarksPosition(sorted, t0 + ((local - t0) * i) / steps);
                    dist += Math.hypot(p.x - prev.x, p.z - prev.z);
                    prev = p;
                  }
                  poseId = "stand";
                  gaitPhase = (dist / 0.75) * Math.PI;
                  gaitAmp = 1;
                }
              }
            }
          }
        }
      }
    }
    if (governing) {
      const c = governing;
      const active = local >= c.startSec && local <= c.startSec + c.durationSec;
      const pos = evalActionPosition(c, local);
      position = pos;
      // A clip with a drawn path turns WITH the path: heading is the
      // path tangent at the current point (look-ahead smoothed), never
      // the fromRotY→toRotY drift that left bodies walking sideways.
      const pathHeading =
        c.path && c.path.length >= 2 ? evalActionHeading(c, local) : null;
      if (pathHeading != null) {
        rotationDeg = { ...rotationDeg, y: pathHeading };
      } else if (c.fromRotY != null || c.toRotY != null) {
        const p = active
          ? smooth((local - c.startSec) / Math.max(c.durationSec, 0.001))
          : local > c.startSec
            ? 1
            : 0;
        rotationDeg = { ...rotationDeg, y: lerp(c.fromRotY ?? rotationDeg.y, c.toRotY ?? c.fromRotY ?? rotationDeg.y, p) };
      }
      actionId = c.action;
      if (active || local > c.startSec) {
        // A clip carrying a drawn path is a ROUTE, whatever its stored
        // action says: scenes saved by older builds hold trajectory
        // clips whose action is the figure's pose at draw time (e.g.
        // 标准站姿 · 路径） — those must still WALK the route (gait +
        // tangent heading), not glide along it frozen in that pose.
        // So a mannequin clip with a path and a non-procedural action
        // travels with the default walk gait when its action isn't
        // already a locomotion variant.
        const hasPath = !!c.path && c.path.length >= 2;
        const loco =
          LOCOMOTION[c.action] ??
          (hasPath && el.kind === "mannequin" && !PROCEDURAL_ACTIONS[c.action] && !doc.customActions?.[c.action]
            ? { stride: 0.75, amp: 1, speed: 1.4 }
            : undefined);
        if (loco) {
          // Locomotion: travel the path with the variant's gait. The
          // position already follows the whole path across the clip's
          // duration, so stretching the clip slows the walk and
          // squeezing it speeds it up; the step cycle follows the
          // travelled distance, so the feet keep pace either way.
          //
          // But a route never RE-POSES the figure at its boundaries:
          // at the clip's first instant (the frame a trajectory was
          // just drawn on) and after the walk has ended, the figure
          // holds its authored pose at the path position — drawing a
          // trajectory adds route points only, it must not snap the
          // figure into 标准站姿. The stand-based gait applies only
          // while the walk is actually in progress.
          const finishedClip = local > c.startSec + c.durationSec;
          const atClipStart = active && local - c.startSec <= 0.05;
          if (finishedClip || atClipStart) {
            gaitPhase = null;
          } else {
            poseId = "stand";
            const distTotal = clipPathLength(c);
            const p = smooth((local - c.startSec) / Math.max(c.durationSec, 0.001));
            // A clip with NO travel (no drawn path, from == to: an
            // action the user added without setting any trajectory)
            // performs IN PLACE — the figure must not drift forward
            // on its own. Its gait still cycles, driven by the
            // variant's real speed over elapsed time (treadmill-style),
            // so 奔跑 reads as running where it stands. Only a
            // trajectory the user actually set (drawn path, marked
            // trajectory, or a hand-set endpoint) moves the figure,
            // and then the step cycle follows the travelled distance.
            const traveled =
              distTotal > 0.02
                ? distTotal * p
                : loco.speed * Math.max(local - c.startSec, 0);
            gaitPhase = (traveled / loco.stride) * Math.PI;
            gaitAmp = loco.amp;
          }
        } else if (PROCEDURAL_ACTIONS[c.action] || doc.customActions?.[c.action]) {
          // Procedural in-place action (built-in vocabulary or a
          // user-generated / imported custom action): the stage samples
          // the motion's joints at dynPhase (looping handled by the
          // sampler). Position still follows the clip's path/from→to
          // above, so a custom action with travel — or one bound to a
          // trajectory — moves while its own keyframes play.
          poseId = "stand";
          dynAction = c.action;
          dynPhase = active
            ? (local - c.startSec) / Math.max(c.durationSec, 0.001)
            : 1;
        } else {
          poseId = c.action;
        }
        if (c.action === "wave" && active) {
          wavePhase = (local - c.startSec) * 6.0;
        }
      }
    }
    elements.set(el.id, { position, rotationDeg, poseId, rootY, gaitPhase, gaitAmp, wavePhase, dynAction, dynPhase, actionId });
  }
  return {
    shotIndex,
    shot,
    shotLocal: local,
    camera: evalCamera(shot, local, doc),
    elements,
  };
}

/** Camera state of one shot at a local time (for keyframe capture / preview). */
export function evalShotCamera(doc: SceneDoc, shot: Shot, local: number): CamState {
  return evalCamera(shot, local, doc);
}

export const CAMERA_MOVES: { id: string; label: string }[] = [
  { id: "static", label: "固定" },
  { id: "push", label: "推" },
  { id: "pull", label: "拉" },
  { id: "truck-left", label: "左移" },
  { id: "truck-right", label: "右移" },
  { id: "pan-left", label: "左摇" },
  { id: "pan-right", label: "右摇" },
  { id: "tilt-up", label: "上摇" },
  { id: "crane-up", label: "升" },
  { id: "orbit", label: "环绕" },
  { id: "arc-left", label: "左弧" },
  { id: "arc-right", label: "右弧" },
  { id: "follow", label: "跟拍" },
  { id: "follow-side", label: "横拍（侧面跟拍）" },
  { id: "follow-back", label: "跟随拍（背后跟拍）" },
  { id: "follow-front", label: "怼脸倒退拍（正面倒退拍）" },
  { id: "follow-diag", label: "斜侧跟拍" },
  { id: "follow-orbit", label: "环绕跟拍" },
  { id: "tracking", label: "移跟" },
  { id: "handheld", label: "手持" },
  { id: "zoom-in", label: "变焦推" },
  { id: "dolly-zoom", label: "希区柯克变焦" },
];

export const ACTION_LABELS: Record<string, string> = {
  stand: "标准站姿",
  walk: "行走",
  run: "奔跑",
  sit: "坐下",
  wave: "挥手",
  point: "指向",
  kneel: "跪下",
  lie: "躺下",
  hug: "拥抱",
  lean: "倚靠",
  headdown: "低头",
  armscross: "抱臂",
  squat: "蹲下",
  // Locomotion variants （自研程序化步态）: all travel the clip's path.
  "walk-slow": "慢走",
  "walk-fast": "快走",
  stroll: "散步",
  "walk-turn": "边走边转身",
  "walk-back": "后退",
  // Procedural in-place actions （自研程序化动作）: joints are sampled
  // per frame by mannequin.ts (sampleClipAction).
  beckon: "招手",
  sitstand: "坐下起身",
  bendpick: "弯腰捡东西",
  turn: "转身",
  jump: "跳跃",
  squatup: "蹲起",
  nod: "点头",
  shakehead: "摇头",
  pushdoor: "推门",
  opendoor: "开门",
  pray: "祈祷",
  kneelrise: "跪起",
  tiptoe: "踮脚张望",
};

/** Locomotion clip actions: the element travels the clip's path / from→to
    line while the gait overlay steps. `stride` is the real STEP length in
    meters (one footfall to the next — gait phase advances by travelled
    distance, so step cadence falls out as speed ÷ stride automatically);
    `amp` scales the gait overlay's swing amplitudes; `speed` is the real
    ground speed in m/s, used when a clip is created to size its travel
    distance (distance = speed × clip duration), so a run really does
    cover ground faster than a walk.
    Real-world gait data (published biomechanics averages, adult):
    - stroll 散步 ≈ 0.8 m/s, step ≈ 0.55 m → ≈ 87 steps/min
    - slow walk 慢走 ≈ 1.0 m/s, step ≈ 0.62 m → ≈ 97 steps/min
    - normal walk 行走 ≈ 1.4 m/s (5 km/h), step ≈ 0.75 m → ≈ 112 steps/min
    - brisk walk 快走 ≈ 1.85 m/s (6.7 km/h), step ≈ 0.86 m → ≈ 129 steps/min
    - backward walk 后退 ≈ 0.75 m/s, step ≈ 0.5 m → ≈ 90 steps/min
    - running 奔跑 ≈ 3.0 m/s (10.8 km/h), step ≈ 1.05 m → ≈ 171 steps/min
    Running MUST be faster than walking — an earlier build travelled
    every locomotion clip the same fixed 2.2 m over the same 2.5 s, so
    the run moved at walking speed (0.88 m/s) with only a longer stride. */
export const LOCOMOTION: Record<string, { stride: number; amp: number; speed: number }> = {
  walk: { stride: 0.75, amp: 1, speed: 1.4 },
  run: { stride: 1.05, amp: 1, speed: 3.0 },
  "walk-slow": { stride: 0.62, amp: 0.7, speed: 1.0 },
  "walk-fast": { stride: 0.86, amp: 1.15, speed: 1.85 },
  stroll: { stride: 0.55, amp: 0.55, speed: 0.8 },
  "walk-turn": { stride: 0.72, amp: 0.9, speed: 1.3 },
  "walk-back": { stride: 0.5, amp: 0.7, speed: 0.75 },
};

/** Procedural in-place clip actions: no travel; the pose is sampled from
    the action's own keyframes each frame (mannequin.ts MOTION_SAMPLERS
    carries the matching sampler for every id listed here). */
export const PROCEDURAL_ACTIONS: Record<string, true> = {
  beckon: true,
  sitstand: true,
  bendpick: true,
  turn: true,
  jump: true,
  squatup: true,
  nod: true,
  shakehead: true,
  pushdoor: true,
  opendoor: true,
  pray: true,
  kneelrise: true,
  tiptoe: true,
};

let uidCounter = 0;
export function uid(prefix: string): string {
  uidCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${uidCounter}`;
}
