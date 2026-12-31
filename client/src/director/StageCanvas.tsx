// Three.js stage for the director workbench: dual cameras (editor orbit
// camera + shot camera), procedural mannequins, greybox set, rain outside
// the café window, shot frustum helper, tap-select and ground-plane drag.
// Rendering/evaluation follows kunpeng-director's engine/playback split:
// the document is the single source of truth; every frame evaluates it.

import {
forwardRef,
useEffect,
useImperativeHandle,
useRef,
useState,
} from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import {
bodyTypeOf,
CAM_PATH_EDIT_ID,
CAM_TARGET_PATH_EDIT_ID,
clampToStage,
clipPathPoints,
evaluate,
evaluateShotCamera,
totalDuration,
type CamState,
type SceneDoc,
type Vec3,
} from "./director";
import { applyPose, buildMannequin, buildProp, sampleClipAction, sampleCustomAction, type MannequinRig } from "./mannequin";

export interface StageHandle {
  screenshot: () => string | null;
  /** Offscreen render of an arbitrary camera state (position / target /
      fov from `cam`, plus `rollDeg` around the view axis), for the
      camera-create dialog: its preview re-renders from this on every
      slider change so the user sees the new angle live instead of the
      static screenshot taken when the dialog opened. `aspectRatio` is
      the frame shape (16:9 or 9:16) the picture is rendered in.
      Returns a PNG data URL (long edge 480), or null when the stage
      is not ready. The main viewport is untouched (render target,
      not the canvas). */
  renderCameraPreview: (cam: CamState, rollDeg: number, aspectRatio: number) => string | null;
  /** Export recording （导出视频）: while on, every frame ALSO renders
      the camera picture （机位画面 — the same picture the top-right
      PiP preview shows, aimed by the same rule) into an offscreen 2D
      canvas at the document's frame aspect, with the frustum, the
      gizmo and ALL trajectory lines/points hidden, and beginExport
      returns that canvas for captureStream. The exported video is
      therefore the camera's picture, never the director view, and
      never carries trajectories (owner 2026-11-18). */
  beginExport: () => HTMLCanvasElement | null;
  endExport: () => void;
  seek: (t: number) => void;
  getCanvas: () => HTMLCanvasElement | null;
  /** Current director (editor) camera: position / orbit target / fov. */
  getDirectorView: () => { position: Vec3; target: Vec3; fov: number } | null;
  /** Restore the default director framing. */
  resetDirectorView: () => void;
  /** Adjust the active view's field of view by delta degrees (clamped
      15–90): the director camera in director view; in camera view the
      shot camera, committed to the document when the gesture settles. */
  adjustViewFov: (deltaDeg: number) => void;
  /** Aim the director camera at a point, keeping the view direction. */
  focusDirectorOn: (point: Vec3) => void;
  /** Touch roam drive: 1 = walk forward, -1 = back, 0 = stop. Held by
      App's on-screen roam buttons (phones have no WASD keys). */
  roamTouchMove: (dir: number) => void;
  /** Touch roam posture (owner 2026-11-18): the on-screen 蹲下 / 趴下
      buttons — same toggles as the C / Z keys, for screens with no
      keyboard. */
  roamTouchPosture: (posture: "crouch" | "prone") => void;
  /** Touch roam jump: the on-screen 跳跃 button — same take-off as
      the Space key, for screens with no keyboard. */
  roamTouchJump: () => void;
}

export type DisplayMode = "solid" | "translucent" | "gray";
export type ToolMode = "select" | "orbit" | "move" | "rotate" | "scale";
/** Path-drawing modes （即梦式）: walk = 行走路径 (gait + auto-facing),
    move = 移动路径 (glide, facing kept), trajectory = 绘制轨迹 (the
    timeline-side trajectory entry). */
export type DrawPathKind = "walk" | "move" | "trajectory";

/** Full transform committed by the three-axis gizmo on drag end. */
export interface ElementTransform {
  position: Vec3;
  rotationDeg: Vec3;
  scale: Vec3;
  /** Mannequins only: gizmo scale maps to body height. */
  heightM?: number;
}

interface StageProps {
  doc: SceneDoc;
  playing: boolean;
  viewMode: "director" | "camera";
  /** First-person roam （第一人称漫游）: the director camera becomes an
      eye-level walker — WASD moves, dragging turns the view, C crouches
      and Z goes prone (the character's pose follows the keys), and the
      eye follows the ground (stairs / platforms / roofs are stepped
      onto via a downward raycast). Roam has no zoom and no manual
      raise / lower. Implies viewMode director. */
  roam: boolean;
  /** Roam person: "first" = camera at the walker's eye; "third" =
      camera trails behind/above the walker and watches it walk.
      Movement is identical; only the render camera placement differs. */
  roamPerson: "first" | "third";
  /** The roam character （漫游角色）: roam is entered by picking a
      character and placing it in the scene (owner 2026-11-18); this
      is that mannequin element's id. The walker spawns at the
      character, the character's body follows the walker (visible in
      third person, walking / running gait while moving), and App
      removes the element again when roam ends. Null = plain
      camera-only roam (no body). */
  roamCharId: string | null;
  /** Placement mode: the next ground click chooses the roam
      character's start point instead of picking / dragging. */
  roamPlace: boolean;
  /** A ground click while placing: the (clamped) start point. */
  onRoamPlace: (p: Vec3) => void;
  /** F pressed while roaming near this openable element （窗户）:
      App toggles its `open` state in the doc. */
  onRoamInteract: (elementId: string) => void;
  /** The interact prompt for the nearest openable changed
      ("F 开窗" / "F 关窗" / null when none is in reach). */
  onRoamInteractHint: (hint: string | null) => void;
  /** Pointer lock was lost without Alt (the browser's Esc exit
      from the lock): App should leave roam mode — Esc is the roam
      exit, and while locked the browser swallows the Esc keydown
      itself, so the lock loss IS the Esc signal (owner 2026-11-18:
      game-style mouse-look restored). */
  onRoamExitRequest: () => void;
  /** Roam cursor visibility changed: while roaming the cursor is
      hidden (moving the mouse turns the view, game-style);
      pressing Alt summons it back, pressing Alt again hides it
      (owner 2026-11-18). App mirrors this to hide the OS cursor
      over the whole desk, HUD included. */
  onRoamCursorChange?: (cursorShown: boolean) => void;
  /** Pointer lock state changed: true while the stage canvas holds
      the browser's pointer lock, false when it doesn't (never
      granted by the host frame, released by Alt, dropped by Esc).
      App mirrors it so the roam HUD can say when the edge-push
      fallback is the thing turning the view. */
  onRoamLockStateChange?: (locked: boolean) => void;
  displayMode: DisplayMode;
  quadView: boolean;
  toolMode: ToolMode;
  selectedElementId: string | null;
  selectedShotId: string | null;
  /** A camera （机位） is the current selection: the three-axis gizmo
      attaches to the selected shot's camera instead of an element. */
  cameraSelected: boolean;
  /** Shots whose camera frustum is hidden in the director view （对象树眼睛）. */
  hiddenCams: Set<string>;
  /** Playback speed multiplier （时间轴倍速）. */
  playRate: number;
  /** 静态预演： evaluate the base arrangement only (no shot states). */
  staticMode: boolean;
  /** Show character name labels above heads （视口工具条眼睛）. */
  labelsOn: boolean;
  /** Transform gizmo snapping （视口工具条吸附按钮）. */
  gizmoSnap: boolean;
  /** Camera picture-in-picture window （机位小窗）. */
  pipEnabled: boolean;
  /** PiP source: "timeline" = 分镜编排 (the active shot's camera at
      the playhead), "shot" = 机位 (the SELECTED shot's camera,
      evaluated live at the playhead — it rides the camera move,
      never a frozen start framing). While PLAYING, the PiP always
      follows the timeline's active shot regardless of this setting
      (owner 2026-11-18: playback must cut through every shot's
      camera, not just the selected one); the "shot" pinning is a
      paused/editing aid only. */
  pipSource: "timeline" | "shot";
  /** Width (CSS px) of the right overlay group (panel + arrow tab) the
      PiP must stay clear of — the same measured dock width that positions
      the PiP's DOM frame in App, so the rendered PiP image follows the
      right sheet open/close instead of hiding underneath it. */
  pipDockRight: number;
  /** Split preview: director view and camera view side by side. */
  splitView: boolean;
  /** Active path drawing: clicks on the ground append waypoints to
      `pathDraft` instead of selecting / dragging elements.
      `clickOnly` （机位轨迹， owner 2026-11-18): point-by-point only —
      each click drops one waypoint and the points join into the
      trajectory; a press-drag never becomes a freehand stroke. */
  drawPath: { elementId: string; kind: DrawPathKind; clickOnly?: boolean } | null;
  /** Waypoints collected so far for the active drawing (ground points). */
  pathDraft: Vec3[];
  /** A ground click while drawing: append this (already clamped) point. */
  onPathPoint: (p: Vec3) => void;
  /** A draft point was dragged vertically while drawing a camera
      route: set its height offset (metres above the base height). */
  onDraftPointHeight?: (index: number, y: number) => void;
  /** A freehand stroke ended (pointer released after dragging in draw
      mode): the draft is complete and becomes a path right away. */
  onPathStrokeEnd: () => void;
  /** Path-point editing （点线点） for one trajectory: the draft points
      being edited (rendered as big grabbable markers instead of the
      stored path). `clipId` is an action clip's id, or the
      CAM_PATH_EDIT_ID / CAM_TARGET_PATH_EDIT_ID sentinel when the
      shot's drawn camera route / look-at route is being edited.
      Null = not editing. */
  pathEdit: { clipId: string; points: Vec3[] } | null;
  /** Index of the currently selected path point (highlight), or null. */
  pathEditSel: number | null;
  onPathPointMove: (index: number, p: Vec3) => void;
  /** A path point was dragged vertically in point editing (camera
      routes): set its height offset (metres above the base height). */
  onPathPointHeight?: (index: number, y: number) => void;
  /** A segment-midpoint marker was pressed: insert a point there (the
      caller inserts after `afterIndex`); the new point is then dragged. */
  onPathPointInsert: (afterIndex: number) => void;
  onPathPointSelect: (index: number | null) => void;
  /** Screen-space anchor (CSS px relative to the canvas) of the selected
      mannequin's head, for App's floating quick-action buttons; null when
      no mannequin is selected or it is off-screen / not in director view.
      Called only when the rounded position actually changes. */
  onSelectAnchor?: (a: { x: number; y: number } | null) => void;
  onSelectElement: (id: string | null) => void;
  /** The camera body in the viewport was clicked: select that shot's
      camera for gizmo editing. */
  onSelectCamera: (shotId: string) => void;
  onElementDragged: (id: string, position: Vec3) => void;
  onElementRotated: (id: string, rotYDeg: number) => void;
  onElementTransform: (id: string, t: ElementTransform) => void;
  onShotCameraCommitted: (shotId: string, cam: CamState) => void;
  /** Director-camera FOV changed (FOV keys / Ctrl+wheel / pinch / reset),
      so the viewport's FOV badge can follow. */
  onDirectorFovChange?: (fov: number) => void;
  onTimeChange: (t: number) => void;
  onEnded: () => void;
}

const GOLD = "#5ea9b8"; // selection / frustum highlight — cyber teal, matches the canvas skin
// Stage base color （底色）: the deep blue-black from the user's reference
// still — backdrop #263449 (sampled from the screenshot's sky band), the
// floor a darker blue-black (#1f2634, the environment effect's default
// ground tint), pale blue-white grid lines on top. The mood drives the
// lights on the elements, never the backdrop: every mood shares this
// base unless an environment preset / 背景 color sets bgColor explicitly.
const STAGE_BG = "#263449";
const STAGE_GROUND = "#1f2634";
const MOODS = {
  night: { bg: STAGE_BG, hemiSky: "#2a3242", hemiGround: "#191009", rim: "#5f7f9e", rimInt: 1.15 },
  dusk: { bg: STAGE_BG, hemiSky: "#503c46", hemiGround: "#1d130c", rim: "#c97e5a", rimInt: 1.0 },
  day: { bg: STAGE_BG, hemiSky: "#b9cadd", hemiGround: "#4c4438", rim: "#dfe9f2", rimInt: 0.7 },
} as const;

/** The document's frame aspect as a width/height ratio (16:9 or 9:16).
    Every framed render path — camera view, PiP, split view, frustum,
    screenshot, video export — derives from this, never from the canvas
    size, so switching 画幅 visibly reframes the stage. */
function docAspectRatio(doc: SceneDoc): number {
  return doc.aspect === "9:16" ? 9 / 16 : 16 / 9;
}

/** Largest centered rect of aspect `a` inside a w×h box (CSS px). */
function fitAspectRect(w: number, h: number, a: number): { x: number; y: number; w: number; h: number } {
  let fw = w;
  let fh = Math.round(w / a);
  if (fh > h) {
    fh = h;
    fw = Math.round(h * a);
  }
  return { x: Math.floor((w - fw) / 2), y: Math.floor((h - fh) / 2), w: fw, h: fh };
}

interface Rt {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  editorCam: THREE.PerspectiveCamera;
  shotCam: THREE.PerspectiveCamera;
  controls: OrbitControls;
  objects: Map<string, THREE.Object3D>;
  rigs: Map<string, MannequinRig>;
  /** Body type each live rig was built with — a mannequin whose
      bodyType changes in the props panel is rebuilt in place. */
  rigBody: Map<string, "male" | "female">;
  signature: string;
  ring: THREE.Mesh;
  frustum: THREE.Group;
  frustumLines: THREE.LineSegments;
  camBody: THREE.Mesh;
  rain: THREE.Points;
  rainVel: Float32Array;
  /** Wet street plane under the rain (café window dressing). */
  street: THREE.Mesh;
  hemi: THREE.HemisphereLight;
  key: THREE.DirectionalLight;
  fill: THREE.DirectionalLight;
  rim: THREE.DirectionalLight;
  /** Character name sprites above mannequin heads. */
  labels: Map<string, THREE.Sprite>;
  labelNames: Map<string, string>;
  time: number;
  camInteracting: boolean;
  draggingId: string | null;
  lastTs: number;
  /** Held fly-control key codes (Jimeng-style director-view
      WASD/QE/XC/JKL). */
  keys: Set<string>;
  /** First-person roam state: view yaw/pitch (radians) and the floor
      height the walker currently stands on. Roam has no manual lift
      (owner 2026-11-18: 漫游没有升高和降低） — the eye height is the
      posture's height over the floor underfoot, nothing else. */
  roamYaw: number;
  roamPitch: number;
  roamFloorY: number;
  /** Roam posture (owner 2026-11-18): C toggles 蹲下 (crouch), Z
      toggles 趴下 (prone); pressing the other key switches straight
      over, pressing the same key again stands back up. The posture
      drives the character's pose, the eye height and the move speed —
      the action follows the key that was pressed. */
  roamPosture: "stand" | "crouch" | "prone";
  /** Touch-drive direction while roaming (App's hold buttons): -1/0/1. */
  roamTouchDir: number;
  /** Active TOUCH look-drag while roaming (phones have no mouse to
      move): a one-finger drag turns the view. Mouse look is
      pointer-lock movement instead and never lands here. */
  roamLook: { id: number; x: number; y: number } | null;
  /** The walker's eye anchor while roaming: movement and ground
      follow live here; the render camera is composed from it each
      frame (at the anchor for first person, behind it for third).
      Null outside roam. */
  roamWalker: THREE.Vector3 | null;
  /** Roam character gait phase (radians), advanced while the walker
      moves so the third-person body visibly walks / runs. */
  roamGaitPhase: number;
  /** Eye height of the current walker (scaled to the roam
      character's height; ROAM_EYE_M for a plain camera roam). */
  roamEyeM: number;
  /** Roam cursor summoned by Alt: false = cursor hidden (the roam
      default — mouse movement turns the view, pointer lock held
      when the host frame grants it), true = cursor shown so the
      HUD can be clicked (pointer lock released). Toggled by Alt. */
  roamAltUnlock: boolean;
  /** Whether the stage canvas currently holds the browser pointer
      lock (kept current by the pointerlockchange listener). On the
      owner's real machine the host frame refuses the lock, so this
      stays false there and the edge-push fallback below drives the
      look instead. */
  roamLocked: boolean;
  /** Last pointer position (client coords) seen while roaming.
      The edge-push fallback in applyRoam reads it every frame:
      with no pointer lock the OS cursor stops at the screen edge
      and movement deltas die there, so a cursor parked in the
      stage's edge band keeps turning the view instead of stalling.
      Null when no position has been seen yet. */
  roamMouse: { x: number; y: number } | null;
  /** Jump physics (owner 2026-11-18: 空格跳跃）: vertical velocity
      of the walker (0 = grounded) and a queued take-off request
      from the Space key / touch 跳跃 button, consumed by applyRoam. */
  roamVelY: number;
  roamJumpQueued: boolean;
  /** Last interact hint sent to App (dedupes per-frame callbacks). */
  roamHintSent: string | null;
  /** Live hinge angles for openable windows, lerped toward each
      element's `open` state in applyFrame. */
  winAngles: Map<string, number>;
  /** Aux cameras for the quad view (top / front / right). */
  topCam: THREE.PerspectiveCamera;
  frontCam: THREE.PerspectiveCamera;
  rightCam: THREE.PerspectiveCamera;
  /** Display mode + object signature the materials were last set to. */
  displayApplied: string;
  /** Three-axis transform gizmo (Jimeng-style move / rotate / scale). */
  gizmo: TransformControls;
  /** "mode:elementId" the gizmo is currently attached as. */
  gizmoState: string;
  /** Element id currently being dragged by the gizmo, if any. */
  gizmoDragId: string | null;
  /** Per-rig root Y offset from the current pose (gizmo Y correction). */
  rigYOffset: Map<string, number>;
  ground: THREE.Mesh;
  /** Infinite shader grid (three line tiers: axis cross / major / fine). */
  grid: THREE.Mesh;
  /** Invisible proxy the gizmo attaches to when a camera is selected:
      synced to the evaluated shot camera every frame while idle. */
  camProxy: THREE.Object3D;
  /** Camera drag start state captured when a gizmo drag begins. */
  camDrag: {
    shotId: string;
    pos0: THREE.Vector3;
    target0: THREE.Vector3;
    fov0: number;
    dist: number;
    axisLocal: THREE.Vector3;
  } | null;
  /** Live camera state derived from the proxy mid-drag (frustum preview). */
  camLive: CamState | null;
  /** Shot active at the playhead in the latest evaluated frame. */
  evShotId: string | null;
  /** Overlay group for drawn paths / trajectory marks / the path draft. */
  pathGroup: THREE.Group;
  /** Export recording state (see StageHandle.beginExport). */
  exportOn: boolean;
  exportCanvas: HTMLCanvasElement | null;
  exportCtx: CanvasRenderingContext2D | null;
  exportTarget: THREE.WebGLRenderTarget | null;
  exportBuf: Uint8Array | null;
  exportImg: ImageData | null;
  /** Signature of what pathGroup currently shows (rebuild on change). */
  pathSig: string;
  /** Interactive path-edit markers currently in pathGroup (raycast targets). */
  pathMarkers: { mesh: THREE.Mesh; kind: "point" | "mid"; index: number }[];
  /** Selection outline box (line-only — selection never tints the body). */
  selBox: THREE.LineSegments;
  /** Last anchor key reported to App (selected figure's screen position). */
  anchorKey: string;
}

export const StageCanvas = forwardRef<StageHandle, StageProps>(function StageCanvas(props, ref) {
  const mountRef = useRef<HTMLDivElement>(null);
  const rtRef = useRef<Rt | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const docRef = useRef(props.doc);
  docRef.current = props.doc;
  const [error, setError] = useState<string | null>(null);
  const fovCommitTimer = useRef<number | null>(null);
  const flyCommitTimer = useRef<number | null>(null);

  // FOV adjustment （调整视野）: director view changes the editor camera
  // in place; camera view changes the shot camera live and commits to
  // the document once the gesture settles (600 ms quiet), so a wheel
  // burst or pinch becomes one committed change, not dozens. While the
  // gesture is open, camInteracting keeps the per-frame sync from
  // overwriting the shot camera with the not-yet-committed document.
  const applyViewFov = (deltaDeg: number) => {
    const rt = rtRef.current;
    if (!rt || deltaDeg === 0) return;
    const p = propsRef.current;
    if (p.viewMode === "camera") {
      const next = THREE.MathUtils.clamp(rt.shotCam.fov + deltaDeg, 15, 90);
      if (next === rt.shotCam.fov) return;
      rt.shotCam.fov = next;
      rt.shotCam.updateProjectionMatrix();
      rt.camInteracting = true;
      if (fovCommitTimer.current) window.clearTimeout(fovCommitTimer.current);
      fovCommitTimer.current = window.setTimeout(() => {
        fovCommitTimer.current = null;
        const rt2 = rtRef.current;
        if (!rt2) return;
        rt2.camInteracting = false;
        if (propsRef.current.viewMode !== "camera") return;
        const doc = docRef.current;
        const shot = doc.shots.find((s) => s.id === propsRef.current.selectedShotId) ?? doc.shots[0];
        if (shot) {
          propsRef.current.onShotCameraCommitted(shot.id, {
            position: { x: rt2.shotCam.position.x, y: rt2.shotCam.position.y, z: rt2.shotCam.position.z },
            target: { x: rt2.controls.target.x, y: rt2.controls.target.y, z: rt2.controls.target.z },
            fov: rt2.shotCam.fov,
          });
        }
      }, 600);
    } else {
      const next = THREE.MathUtils.clamp(rt.editorCam.fov + deltaDeg, 15, 90);
      if (next === rt.editorCam.fov) return;
      rt.editorCam.fov = next;
      rt.editorCam.updateProjectionMatrix();
      p.onDirectorFovChange?.(Math.round(next));
    }
  };

  useImperativeHandle(ref, () => ({
    screenshot: () => {
      const rt = rtRef.current;
      if (!rt) return null;
      const p = propsRef.current;
      const doc = docRef.current;
      const helper = rt.gizmo.getHelper();
      const wasVisible = helper.visible;
      helper.visible = false;
      const frustumWas = rt.frustum.visible;
      rt.frustum.visible = false;
      const pathWas = rt.pathGroup.visible;
      rt.pathGroup.visible = false;
      // 截图截的是机位画面（右上角分屏预览的那个画面），不是导演
      // 视角（作者 2026-11-18 定）：把镜头相机按小窗同款规则对准
      // 当前时刻的机位再渲染；视锥、手柄和全部轨迹线/点都藏起来，
      // 截出来的图里没有轨迹。渲染后恢复，下一帧主循环会重新对准。
      const ev = evaluate(doc, rt.time, { ignoreShotStates: p.staticMode });
      aimPipCamera(rt, doc, ev, p, docAspectRatio(doc));
      const cam = rt.shotCam;
      const size = rt.renderer.getSize(new THREE.Vector2());
      const prevAspect = cam.aspect;
      if (size.y > 0) {
        cam.aspect = size.x / size.y;
        cam.updateProjectionMatrix();
      }
      rt.renderer.render(rt.scene, cam);
      cam.aspect = prevAspect;
      cam.updateProjectionMatrix();
      helper.visible = wasVisible;
      rt.frustum.visible = frustumWas;
      rt.pathGroup.visible = pathWas;
      const src = rt.renderer.domElement;
      const a = docAspectRatio(doc);
      const rect = fitAspectRect(src.width, src.height, a);
      if (rect.w === src.width && rect.h === src.height) return src.toDataURL("image/png");
      const out = document.createElement("canvas");
      out.width = rect.w;
      out.height = rect.h;
      const g = out.getContext("2d");
      if (!g) return src.toDataURL("image/png");
      g.drawImage(src, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
      return out.toDataURL("image/png");
    },
    beginExport: () => {
      const rt = rtRef.current;
      if (!rt) return null;
      const a = docAspectRatio(docRef.current);
      const w = a < 1 ? 540 : 960;
      const h = Math.round(w / a);
      if (!rt.exportCanvas) {
        rt.exportCanvas = document.createElement("canvas");
        rt.exportCtx = rt.exportCanvas.getContext("2d");
      }
      if (!rt.exportCtx) return null;
      rt.exportCanvas.width = w;
      rt.exportCanvas.height = h;
      if (!rt.exportTarget || rt.exportTarget.width !== w || rt.exportTarget.height !== h) {
        rt.exportTarget?.dispose();
        rt.exportTarget = new THREE.WebGLRenderTarget(w, h);
        rt.exportTarget.texture.colorSpace = THREE.SRGBColorSpace;
        rt.exportTarget.samples = 4;
        rt.exportBuf = null;
        rt.exportImg = null;
      }
      rt.exportOn = true;
      return rt.exportCanvas;
    },
    endExport: () => {
      const rt = rtRef.current;
      if (rt) rt.exportOn = false;
    },
    renderCameraPreview: (cam: CamState, rollDeg: number, aspectRatio: number) => {
      const rt = rtRef.current;
      if (!rt) return null;
      const a = aspectRatio > 0 && Number.isFinite(aspectRatio) ? aspectRatio : 4 / 3;
      const W = a >= 1 ? 480 : Math.max(120, Math.round(480 * a));
      const H = a >= 1 ? Math.max(120, Math.round(480 / a)) : 480;
      const target = new THREE.WebGLRenderTarget(W, H);
      target.texture.colorSpace = THREE.SRGBColorSpace;
      target.samples = 4;
      const cam3 = rt.shotCam;
      // Save every piece of shot-camera state we touch, plus the two
      // editor overlays that must not appear in a camera's own picture
      // (same rule as the PiP render), and restore them all afterwards:
      // the main render loop keeps using shotCam on the very next frame.
      const prevPos = cam3.position.clone();
      const prevQuat = cam3.quaternion.clone();
      const prevUp = cam3.up.clone();
      const prevFov = cam3.fov;
      const prevAspect = cam3.aspect;
      const frustumWas = rt.frustum.visible;
      const gizmoHelper = rt.gizmo.getHelper();
      const gizmoWas = gizmoHelper.visible;
      try {
        rt.frustum.visible = false;
        gizmoHelper.visible = false;
        cam3.position.set(cam.position.x, cam.position.y, cam.position.z);
        cam3.up.set(0, 1, 0);
        cam3.fov = cam.fov;
        cam3.aspect = W / H;
        cam3.updateProjectionMatrix();
        cam3.lookAt(cam.target.x, cam.target.y, cam.target.z);
        if (rollDeg !== 0) cam3.rotateZ(THREE.MathUtils.degToRad(rollDeg));
        rt.renderer.setRenderTarget(target);
        rt.renderer.render(rt.scene, cam3);
        const buf = new Uint8Array(W * H * 4);
        rt.renderer.readRenderTargetPixels(target, 0, 0, W, H, buf);
        rt.renderer.setRenderTarget(null);
        // WebGL rows are bottom-up; flip into a 2D canvas top-down.
        const out = document.createElement("canvas");
        out.width = W;
        out.height = H;
        const g = out.getContext("2d");
        if (!g) return null;
        const img = g.createImageData(W, H);
        const rowBytes = W * 4;
        for (let y = 0; y < H; y++) {
          img.data.set(buf.subarray((H - 1 - y) * rowBytes, (H - y) * rowBytes), y * rowBytes);
        }
        g.putImageData(img, 0, 0);
        return out.toDataURL("image/png");
      } catch {
        return null;
      } finally {
        rt.renderer.setRenderTarget(null);
        cam3.position.copy(prevPos);
        cam3.quaternion.copy(prevQuat);
        cam3.up.copy(prevUp);
        cam3.fov = prevFov;
        cam3.aspect = prevAspect;
        cam3.updateProjectionMatrix();
        rt.frustum.visible = frustumWas;
        gizmoHelper.visible = gizmoWas;
        target.dispose();
      }
    },
    seek: (t: number) => {
      if (rtRef.current) rtRef.current.time = t;
    },
    getCanvas: () => rtRef.current?.renderer.domElement ?? null,
    getDirectorView: () => {
      const rt = rtRef.current;
      if (!rt) return null;
      return {
        position: { x: rt.editorCam.position.x, y: rt.editorCam.position.y, z: rt.editorCam.position.z },
        target: { x: rt.controls.target.x, y: rt.controls.target.y, z: rt.controls.target.z },
        fov: rt.editorCam.fov,
      };
    },
    resetDirectorView: () => {
      const rt = rtRef.current;
      if (!rt) return;
      rt.editorCam.position.set(4.4, 2.1, 5.2);
      rt.editorCam.fov = 46;
      rt.editorCam.updateProjectionMatrix();
      rt.controls.target.set(0, 0.95, 0);
      rt.controls.update();
      propsRef.current.onDirectorFovChange?.(46);
    },
    adjustViewFov: (deltaDeg: number) => applyViewFov(deltaDeg),
    focusDirectorOn: (point: Vec3) => {
      const rt = rtRef.current;
      if (!rt) return;
      const dir = rt.editorCam.position.clone().sub(rt.controls.target);
      if (dir.lengthSq() < 1e-6) dir.set(0.6, 0.4, 1);
      dir.normalize().multiplyScalar(4.4);
      rt.controls.target.set(point.x, point.y, point.z);
      rt.editorCam.position.set(point.x + dir.x, Math.max(point.y + dir.y, 0.4), point.z + dir.z);
      rt.controls.update();
    },
    roamTouchMove: (dir: number) => {
      const rt = rtRef.current;
      if (rt) rt.roamTouchDir = dir;
    },
    roamTouchPosture: (posture: "crouch" | "prone") => {
      const rt = rtRef.current;
      if (rt) rt.roamPosture = rt.roamPosture === posture ? "stand" : posture;
    },
    roamTouchJump: () => {
      const rt = rtRef.current;
      if (rt) rt.roamJumpQueued = true;
    },
  }));

  // ------------------------------------------------------------- init once
  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let rt: Rt | null = null;
    let raf = 0;
    try {
      const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
      // Cap the pixel ratio harder on phone-width screens: full DPR 2
      // rendering of the whole stage was a big part of the heavy settle
      // time on mobile.
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, window.innerWidth < 768 ? 1.5 : 2));
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFShadowMap;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.12;
      mount.appendChild(renderer.domElement);
      renderer.domElement.style.display = "block";
      renderer.domElement.style.width = "100%";
      renderer.domElement.style.height = "100%";
      renderer.domElement.style.touchAction = "none";

      const scene = new THREE.Scene();
      scene.background = new THREE.Color(MOODS.night.bg);
      scene.fog = new THREE.FogExp2(MOODS.night.bg, 0.028);

      const pmrem = new THREE.PMREMGenerator(renderer);
      scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

      const editorCam = new THREE.PerspectiveCamera(46, 16 / 10, 0.1, 2000);
      // Default framing sits ~6.9 m from the stage centre (was 12.3 m):
      // at the old distance a 1.75 m figure filled barely a sixth of
      // the screen height, so remodelled proportions were invisible on
      // the user's phone and every round read as "exactly the same".
      editorCam.position.set(4.4, 2.1, 5.2);
      const shotCam = new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 2000);
      shotCam.position.set(5, 2, 6);
      const topCam = new THREE.PerspectiveCamera(38, 1, 0.1, 2000);
      const frontCam = new THREE.PerspectiveCamera(38, 1, 0.1, 2000);
      const rightCam = new THREE.PerspectiveCamera(38, 1, 0.1, 2000);

      const controls = new OrbitControls(editorCam, renderer.domElement);
      // View rotation rides the RIGHT button too （机位操作， owner
      // 2026-11-18: 按住鼠标右键拖动转视角，上下俯仰、左右转向） —
      // OrbitControls rotate IS yaw + pitch around the target. The
      // left button keeps its tool-dependent jobs (pick / drag /
      // orbit under the orbit tool); right-drag used to pan, which
      // the WASD fly keys and the draw-time wheel pan now cover.
      controls.mouseButtons = {
        LEFT: THREE.MOUSE.ROTATE,
        MIDDLE: THREE.MOUSE.DOLLY,
        RIGHT: THREE.MOUSE.ROTATE,
      };
      controls.target.set(0, 0.95, 0);
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;
      controls.maxPolarAngle = Math.PI * 0.52;
      controls.minDistance = 1.2;
      controls.maxDistance = 30;

      const hemi = new THREE.HemisphereLight(MOODS.night.hemiSky, MOODS.night.hemiGround, 0.55);
      scene.add(hemi);
      const key = new THREE.DirectionalLight("#ffb46b", 2.2);
      key.position.set(-3.5, 5.2, 2.5);
      key.castShadow = true;
      key.shadow.mapSize.set(1024, 1024);
      key.shadow.camera.left = -8;
      key.shadow.camera.right = 8;
      key.shadow.camera.top = 8;
      key.shadow.camera.bottom = -8;
      key.shadow.camera.far = 20;
      key.shadow.bias = -0.0004;
      scene.add(key);
      const rim = new THREE.DirectionalLight(MOODS.night.rim, MOODS.night.rimInt);
      rim.position.set(1.5, 3.2, -7.5);
      scene.add(rim);
      // Fill light （补光）: off until the environment gives it intensity.
      const fill = new THREE.DirectionalLight("#cfe2f2", 0);
      fill.position.set(4.5, 3.2, 6.5);
      scene.add(fill);

      // Ground disc reaching to the horizon: radius 600 so its edge sits
      // far beyond the fog. The texture is a white radial falloff used as
      // a luminance mask only — the floor's actual color is the material
      // tint, which the environment effect defaults to the deep
      // blue-black base (STAGE_GROUND): dark blue-black however the
      // lights fall on it, pale blue-white grid lines on top.
      // Picking a 地面颜色 in the environment panel still tints it.
      const gc = document.createElement("canvas");
      gc.width = 256;
      gc.height = 256;
      const g2 = gc.getContext("2d")!;
      const grad = g2.createRadialGradient(128, 128, 30, 128, 128, 128);
      grad.addColorStop(0, "#ffffff");
      grad.addColorStop(0.035, "#f4f4f4");
      grad.addColorStop(0.15, "#dcdcdc");
      grad.addColorStop(1, "#8a8a8a");
      g2.fillStyle = grad;
      g2.fillRect(0, 0, 256, 256);
      const groundTex = new THREE.CanvasTexture(gc);
      const groundMat = new THREE.MeshStandardMaterial({ map: groundTex, roughness: 1 });
      const ground = new THREE.Mesh(
        new THREE.CircleGeometry(600, 64),
        groundMat,
      );
      ground.rotation.x = -Math.PI / 2;
      ground.position.y = -0.11;
      ground.receiveShadow = true;
      scene.add(ground);
      // Editor grid （环境 · 显示网格）: an infinite shader grid in the
      // Jimeng style — the lines are computed from world coordinates, so
      // the mesh only has to follow the camera and the pattern runs to
      // the horizon. Three tiers, brightest first: the central cross
      // (the two axis lines through the origin, thickest pure white),
      // medium white lines every 2 m, and a finer, fainter 0.5 m grid.
      // Each tier fades with distance (fine first, the cross last) so
      // the floor melts into the backdrop instead of ending at an edge.
      const gridMat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        uniforms: {
          uCamPos: { value: new THREE.Vector3(7.4, 0, 8.6) },
        },
        vertexShader: /* glsl */ `
          varying vec3 vWorldPos;
          void main() {
            vec4 wp = modelMatrix * vec4(position, 1.0);
            vWorldPos = wp.xyz;
            gl_Position = projectionMatrix * viewMatrix * wp;
          }
        `,
        fragmentShader: /* glsl */ `
          varying vec3 vWorldPos;
          uniform vec3 uCamPos;

          float gridIntensity(vec2 p, float spacing) {
            vec2 coord = p / spacing;
            vec2 g = abs(fract(coord - 0.5) - 0.5) / fwidth(coord);
            float line = min(g.x, g.y);
            return 1.0 - min(line, 1.0);
          }
          float axisIntensity(float v) {
            float w = fwidth(v) * 1.8;
            return 1.0 - clamp(abs(v) / max(w, 0.00001), 0.0, 1.0);
          }
          void main() {
            vec2 p = vWorldPos.xz;
            float dist = length(p - uCamPos.xz);
            float fine = gridIntensity(p, 0.5);
            float major = gridIntensity(p, 2.0);
            float axis = max(axisIntensity(p.x), axisIntensity(p.y));
            float fadeFine = 1.0 - smoothstep(14.0, 42.0, dist);
            float fadeMajor = 1.0 - smoothstep(50.0, 125.0, dist);
            float fadeAxis = 1.0 - smoothstep(85.0, 200.0, dist);
            float aFine = fine * 0.16 * fadeFine;
            float aMajor = major * 0.42 * fadeMajor;
            float aAxis = axis * 0.95 * fadeAxis;
            float alpha = max(max(aFine, aMajor), aAxis);
            if (alpha < 0.004) discard;
            // Pale blue-white lines on the deep blue-black base (the
            // reference still's grid); the three tiers read apart
            // through alpha alone (cross brightest, fine faintest).
            vec3 color = vec3(0.80, 0.87, 0.97);
            gl_FragColor = vec4(color, alpha);
            #include <tonemapping_fragment>
            #include <colorspace_fragment>
          }
        `,
      });
      const grid = new THREE.Mesh(new THREE.PlaneGeometry(1600, 1600), gridMat);
      grid.rotation.x = -Math.PI / 2;
      grid.position.y = 0.02;
      grid.renderOrder = 1;
      grid.visible = true;
      scene.add(grid);
      // street plane outside the window so the rain has somewhere to fall to
      const street = new THREE.Mesh(
        new THREE.PlaneGeometry(16, 7),
        new THREE.MeshStandardMaterial({ color: "#141a21", roughness: 0.35, metalness: 0.25 }),
      );
      street.rotation.x = -Math.PI / 2;
      street.position.set(0, -0.1, -8);
      street.receiveShadow = true;
      // Rainy-night café dressing only: hidden unless the environment
      // turns rain on (see the environment effect) — a blank stage is dry.
      street.visible = false;
      scene.add(street);

      // rain outside the window
      const RAIN = 700;
      const rainPos = new Float32Array(RAIN * 3);
      const rainVel = new Float32Array(RAIN);
      for (let i = 0; i < RAIN; i++) {
        rainPos[i * 3] = -3.4 + Math.random() * 9.5;
        rainPos[i * 3 + 1] = Math.random() * 4.2;
        rainPos[i * 3 + 2] = -7.6 + Math.random() * 2.8;
        rainVel[i] = 2.6 + Math.random() * 2.4;
      }
      const rainGeo = new THREE.BufferGeometry();
      rainGeo.setAttribute("position", new THREE.BufferAttribute(rainPos, 3));
      const rc = document.createElement("canvas");
      rc.width = 8;
      rc.height = 32;
      const r2 = rc.getContext("2d")!;
      const rg = r2.createLinearGradient(0, 0, 0, 32);
      rg.addColorStop(0, "rgba(170,200,225,0)");
      rg.addColorStop(0.5, "rgba(170,200,225,0.85)");
      rg.addColorStop(1, "rgba(170,200,225,0)");
      r2.fillStyle = rg;
      r2.fillRect(3, 0, 2, 32);
      const rainTex = new THREE.CanvasTexture(rc);
      const rain = new THREE.Points(
        rainGeo,
        new THREE.PointsMaterial({
          map: rainTex, size: 0.34, transparent: true, opacity: 0.75,
          depthWrite: false, color: "#a9c6de", sizeAttenuation: true,
        }),
      );
      rain.visible = false;
      scene.add(rain);

      // selection ring
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.34, 0.42, 40),
        new THREE.MeshBasicMaterial({ color: GOLD, transparent: true, opacity: 0.95, side: THREE.DoubleSide, depthWrite: false }),
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.02;
      ring.visible = false;
      ring.renderOrder = 5;
      scene.add(ring);

      // shot-camera frustum helper (director view)
      const frustum = new THREE.Group();
      const frustumGeo = new THREE.BufferGeometry();
      frustumGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(8 * 2 * 3 + 3 * 2), 3));
      const frustumLines = new THREE.LineSegments(
        frustumGeo,
        new THREE.LineBasicMaterial({ color: GOLD, transparent: true, opacity: 0.85 }),
      );
      frustum.add(frustumLines);
      const camBody = new THREE.Mesh(
        new THREE.BoxGeometry(0.34, 0.22, 0.5),
        new THREE.MeshStandardMaterial({ color: "#23252c", roughness: 0.45, metalness: 0.4, emissive: new THREE.Color(GOLD), emissiveIntensity: 0.12 }),
      );
      frustum.add(camBody);
      scene.add(frustum);

      // Camera gizmo proxy: an invisible anchor standing in for the
      // selected shot's camera. The render loop keeps it glued to the
      // evaluated camera (position + lookAt orientation, scale 1); the
      // gizmo drags it, and the drag is translated back into a camera
      // state — translate moves position (target follows), rotate
      // re-aims around the camera, scale drives FOV.
      const camProxy = new THREE.Object3D();
      camProxy.userData.elementId = "__camera__";
      camProxy.userData.cameraProxy = true;
      scene.add(camProxy);

      // Three-axis transform gizmo (Jimeng-style): red X / green Y /
      // blue Z translate arrows, rotate rings, scale handles. Attached
      // to the selected element while a transform tool is active.
      const gizmo = new TransformControls(editorCam, renderer.domElement);
      gizmo.setSize(0.85);
      scene.add(gizmo.getHelper());
      gizmo.addEventListener("dragging-changed", (e) => {
        if (!rt) return;
        const dragging = Boolean((e as { value?: unknown }).value);
        rt.controls.enabled = !dragging;
        rt.gizmoDragId = dragging ? (rt.gizmo.object?.userData.elementId as string | undefined) ?? null : null;
        if (!dragging) rt.gizmoDragId = null;
        if (dragging && rt.gizmo.object === rt.camProxy) {
          // Capture the camera state this drag starts from, so the drag
          // can be translated into position / target / FOV on commit.
          const doc = docRef.current;
          const ev = evaluate(doc, rt.time);
          const shotId = propsRef.current.selectedShotId ?? ev.shot?.id ?? null;
          if (shotId) {
            const pos0 = new THREE.Vector3(ev.camera.position.x, ev.camera.position.y, ev.camera.position.z);
            const target0 = new THREE.Vector3(ev.camera.target.x, ev.camera.target.y, ev.camera.target.z);
            const fwd = target0.clone().sub(pos0);
            const dist = Math.max(fwd.length(), 0.01);
            const axisLocal = fwd
              .normalize()
              .applyQuaternion(rt.camProxy.quaternion.clone().invert());
            rt.camDrag = { shotId, pos0, target0, fov0: ev.camera.fov, dist, axisLocal };
          }
        }
      });
      gizmo.addEventListener("objectChange", () => {
        if (!rt) return;
        if (rt.gizmo.object === rt.camProxy && rt.camDrag) {
          rt.camLive = computeCamLive(rt);
        }
      });
      gizmo.addEventListener("mouseUp", () => {
        if (!rt) return;
        const obj = rt.gizmo.object;
        if (obj?.userData.cameraProxy) {
          // Camera drag commit: same write path as camera-view dragging
          // (start / end / playhead keyframe, decided in App).
          const live = rt.camLive ?? computeCamLive(rt);
          const d = rt.camDrag;
          rt.camDrag = null;
          rt.camLive = null;
          if (live && d) {
            const r2 = (v: number) => Math.round(v * 100) / 100;
            const r1 = (v: number) => Math.round(v * 10) / 10;
            propsRef.current.onShotCameraCommitted(d.shotId, {
              position: { x: r2(live.position.x), y: r2(live.position.y), z: r2(live.position.z) },
              target: { x: r2(live.target.x), y: r2(live.target.y), z: r2(live.target.z) },
              fov: r1(live.fov),
            });
          }
          return;
        }
        const id = obj?.userData.elementId as string | undefined;
        if (!obj || !id) return;
        const doc = docRef.current;
        const el = doc.elements.find((x) => x.id === id);
        if (!el) return;
        const r2d = 180 / Math.PI;
        const round2 = (v: number) => Math.round(v * 100) / 100;
        const round1 = (v: number) => Math.round(v * 10) / 10;
        const isRig = rt.rigs.has(id);
        const yOff = isRig ? rt.rigYOffset.get(id) ?? 0 : 0;
        const t: ElementTransform = {
          position: {
            x: round2(obj.position.x),
            y: round2(obj.position.y - yOff),
            z: round2(obj.position.z),
          },
          rotationDeg: {
            x: round1(obj.rotation.x * r2d),
            y: round1(obj.rotation.y * r2d),
            z: round1(obj.rotation.z * r2d),
          },
          scale: {
            x: round2(Math.max(obj.scale.x, 0.05)),
            y: round2(Math.max(obj.scale.y, 0.05)),
            z: round2(Math.max(obj.scale.z, 0.05)),
          },
        };
        if (isRig) {
          // A mannequin's uniform object scale IS its height (the rig is
          // built at 1.75 m and scaled by heightM / 1.75).
          t.heightM = Math.min(2.1, Math.max(1.1, round2(obj.scale.y * 1.75)));
          t.scale = { ...el.scale };
        }
        propsRef.current.onElementTransform(id, t);
      });

      const pathGroup = new THREE.Group();
      scene.add(pathGroup);

      // Selection outline: a neutral line box around the selected
      // element (plus the ground ring). Selection is shown with lines
      // only — the figure's body is never tinted or dyed.
      const selBox = new THREE.LineSegments(
        new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
        new THREE.LineBasicMaterial({ color: 0xe8e6da, transparent: true, opacity: 0.9 }),
      );
      selBox.visible = false;
      selBox.renderOrder = 7;
      scene.add(selBox);

      rt = {
        renderer, scene, editorCam, shotCam, controls,
        objects: new Map(), rigs: new Map(), rigBody: new Map(), signature: "",
        ring, frustum, frustumLines, camBody, rain, rainVel, street,
        hemi, key, fill, rim, labels: new Map(), labelNames: new Map(),
        time: 0, camInteracting: false, draggingId: null,
        lastTs: performance.now(), keys: new Set(),
        roamYaw: 0, roamPitch: 0, roamFloorY: 0, roamPosture: "stand", roamTouchDir: 0, roamLook: null, roamWalker: null,
        roamGaitPhase: 0, roamEyeM: ROAM_EYE_M, roamAltUnlock: false, roamLocked: false, roamMouse: null, roamVelY: 0, roamJumpQueued: false, roamHintSent: null, winAngles: new Map(),
        topCam, frontCam, rightCam, displayApplied: "",
        gizmo, gizmoState: "", gizmoDragId: null, rigYOffset: new Map(),
        ground, grid,
        camProxy, camDrag: null, camLive: null, evShotId: null,
        pathGroup, pathSig: "", pathMarkers: [], selBox, anchorKey: "",
        exportOn: false, exportCanvas: null, exportCtx: null, exportTarget: null, exportBuf: null, exportImg: null,
      };
      rtRef.current = rt;

      controls.addEventListener("start", () => { if (rt) rt.camInteracting = true; });
      controls.addEventListener("end", () => {
        if (!rt) return;
        rt.camInteracting = false;
        const p = propsRef.current;
        if (p.viewMode === "camera") {
          const doc = docRef.current;
          const shot = doc.shots.find((s) => s.id === p.selectedShotId) ?? doc.shots[0];
          if (shot) {
            p.onShotCameraCommitted(shot.id, {
              position: { x: rt.shotCam.position.x, y: rt.shotCam.position.y, z: rt.shotCam.position.z },
              target: { x: rt.controls.target.x, y: rt.controls.target.y, z: rt.controls.target.z },
              fov: rt.shotCam.fov,
            });
          }
        }
      });

      // ---- Fly keys: move the ACTIVE view camera （机位操作，
      // owner 2026-11-18) ----
      // Both views share the movement keys — W front / S back /
      // A left / D right / X up / C down (Q/E stay as the older
      // down/up aliases), I/K pitch, J/L yaw, Shift boosts. In the
      // director view they glide the editor camera; in the camera
      // view they glide the SHOT camera itself (committed to the
      // document when the glide settles, like an OrbitControls
      // drag). Held keys are tracked in rt.keys and consumed by the
      // render loop, so holding a key glides continuously instead of
      // stepping once per OS repeat.
      // Vertical movement is FIXED to X up / C down (owner
      // 2026-11-18, final word): Space no longer flies up — it is
      // play/pause everywhere again (roam keeps it as jump, handled
      // by the roam key handler below) — and Ctrl no longer flies
      // down, so any Ctrl-held press is left to the browser / the
      // workbench's own shortcuts instead of gliding.
      const FLY_CODES = new Set([
        "KeyW", "KeyA", "KeyS", "KeyD", "KeyQ", "KeyE", "KeyX", "KeyC",
        "KeyI", "KeyJ", "KeyK", "KeyL", "ShiftLeft", "ShiftRight",
      ]);
      const flyGuardOk = (e: KeyboardEvent): boolean => {
        const t = e.target as HTMLElement | null;
        if (
          t &&
          (t.tagName === "INPUT" ||
            t.tagName === "TEXTAREA" ||
            t.tagName === "SELECT" ||
            t.isContentEditable)
        ) {
          return false;
        }
        if (e.ctrlKey || e.metaKey || e.altKey) return false;
        const vm = propsRef.current.viewMode;
        return vm === "director" || vm === "camera";
      };
      const onFlyDown = (e: KeyboardEvent) => {
        if (!rt || !FLY_CODES.has(e.code) || !flyGuardOk(e)) return;
        rt.keys.add(e.code);
      };
      const onFlyUp = (e: KeyboardEvent) => {
        if (rt) rt.keys.delete(e.code);
      };
      const onWinBlur = () => {
        if (rt) {
          rt.keys.clear();
          // No pointer position is trustworthy while the window is
          // unfocused — drop it so the edge-push fallback can't
          // keep turning the view on a stale edge reading.
          rt.roamMouse = null;
        }
      };
      // Capture phase, same reason as the Workbench key handler: a
      // bubble-phase stopPropagation anywhere must not starve the
      // fly/roam keys.
      window.addEventListener("keydown", onFlyDown, true);
      window.addEventListener("keyup", onFlyUp, true);
      window.addEventListener("blur", onWinBlur);

      // ---- Roam cursor & interact keys (owner 2026-11-18) ----
      // Roam mouse-look is game-style (owner 2026-11-18, latest
      // word — replaces the drag-look build): entering roam
      // pointer-locks the canvas (see the roam enter effect), the
      // cursor disappears, and plain mouse MOVEMENT turns the view
      // via onRoamMouseMove below — no button is ever held. When
      // the host frame refuses the lock (the owner's real machine
      // does), App's CSS cursor:none plus the same movementX/Y
      // deltas still give move-to-look, and the edge-push in
      // applyRoam keeps the view turning at the screen edge where
      // the deltas die; a canvas press re-asks for the lock. Alt toggles the cursor: press
      // once to summon it (the lock is released so HUD buttons can
      // be clicked), again to hide it (the lock is re-taken). F
      // interacts with the nearest openable （窗户） in reach; Esc
      // leaves roam — while locked the browser reserves Esc to drop
      // the lock, so the exit arrives via onRoamLockChange; unlocked
      // it reaches App's key handler as a plain keydown.
      const onRoamKeyDown = (e: KeyboardEvent) => {
        if (!rt || !propsRef.current.roam) return;
        if (e.code === "AltLeft" || e.code === "AltRight") {
          if (e.repeat) return;
          e.preventDefault();
          rt.roamAltUnlock = !rt.roamAltUnlock;
          propsRef.current.onRoamCursorChange?.(rt.roamAltUnlock);
          if (rt.roamAltUnlock) releaseRoamPointerLock(renderer.domElement);
          else requestRoamPointerLock(renderer.domElement);
          return;
        }
        // Jump (owner 2026-11-18): Space queues a take-off, consumed
        // by applyRoam when grounded. (App's own Space = play/pause
        // never sees it — its key handler returns early while
        // roaming.)
        if (e.code === "Space" && !e.repeat) {
          const t = e.target as HTMLElement | null;
          if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
          e.preventDefault();
          rt.roamJumpQueued = true;
          return;
        }
        // Posture keys (owner 2026-11-18): Z = 趴下 (prone), C = 蹲下
        // (crouch). Each press toggles its posture — pressing the
        // other key switches straight over, pressing the same key
        // again stands back up. The character's pose, the eye height
        // and the move speed all follow the posture in applyRoam.
        if ((e.code === "KeyZ" || e.code === "KeyC") && !e.repeat) {
          const t = e.target as HTMLElement | null;
          if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
          const next = e.code === "KeyZ" ? "prone" : "crouch";
          rt.roamPosture = rt.roamPosture === next ? "stand" : next;
          return;
        }
        if (e.code === "KeyF" && !e.repeat) {
          const t = e.target as HTMLElement | null;
          if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
          const id = nearestOpenable(rt, docRef.current);
          if (id) propsRef.current.onRoamInteract(id);
        }
      };
      window.addEventListener("keydown", onRoamKeyDown, true);

      // ---- Roam mouse-look (owner 2026-11-18: 像游戏一样） ----
      // Movement deltas turn the view whenever roaming with the
      // cursor hidden. Locked, every move targets the canvas and
      // movementX/Y are unbounded. Unlocked (lock refused), only
      // moves over the canvas itself count, so sweeping across the
      // HUD panels doesn't swing the view. While Alt has the cursor
      // summoned the mouse belongs to the HUD — no look at all.
      // Sensitivity matches the retired drag-look (0.0042 rad/px) so
      // the view turns at the pace the owner already knows.
      const onRoamMouseMove = (e: MouseEvent) => {
        if (!rt || !propsRef.current.roam) return;
        // Track the pointer's position on EVERY move while roaming,
        // whatever it is over: the edge-push fallback in applyRoam
        // reads it to keep the view turning when the cursor is
        // parked against the stage's edge (the no-lock case). The
        // look DELTAS below stay stricter — unlocked, only moves
        // over the canvas itself turn the view.
        rt.roamMouse = { x: e.clientX, y: e.clientY };
        if (rt.roamAltUnlock) return;
        const locked = document.pointerLockElement === renderer.domElement;
        if (!locked && e.target !== renderer.domElement) return;
        rt.roamYaw -= e.movementX * 0.0042;
        rt.roamPitch = THREE.MathUtils.clamp(
          rt.roamPitch - e.movementY * 0.0042,
          -1.35,
          1.35,
        );
      };
      window.addEventListener("mousemove", onRoamMouseMove);
      // The browser drops the pointer lock on Esc without ever
      // delivering the keydown: that lock loss is the roam exit
      // (owner 2026-11-18: Esc 直接退出漫游）. An Alt-summoned
      // cursor also drops the lock, but roamAltUnlock is set first
      // there, so it never reads as an exit. A lock lost while roam
      // is already off (exit released it) is likewise inert.
      const onRoamLockChange = () => {
        if (!rt) return;
        const locked = document.pointerLockElement === renderer.domElement;
        rt.roamLocked = locked;
        propsRef.current.onRoamLockStateChange?.(locked);
        if (locked) return;
        if (!propsRef.current.roam) return;
        if (rt.roamAltUnlock) return;
        propsRef.current.onRoamExitRequest();
      };
      document.addEventListener("pointerlockchange", onRoamLockChange);
      // Lock errors (refused by the host frame / post-Esc cooldown)
      // are expected and non-fatal: the movementX fallback covers
      // the look, and the next canvas press re-asks. Swallow them so
      // they never surface as page errors.
      const onRoamLockError = () => {};
      document.addEventListener("pointerlockerror", onRoamLockError);

      // ---- FOV gestures （调整视野） ----
      // Ctrl+wheel adjusts FOV instead of the browser's page zoom
      // (trackpad pinch arrives as ctrl+wheel too). Plain wheel keeps
      // OrbitControls' dolly. Touch pinch (two fingers) adjusts FOV
      // while OrbitControls is paused for the gesture.
      const onWheelFov = (e: WheelEvent) => {
        if (!rt || !(e.ctrlKey || e.metaKey)) return;
        // Roam has no zoom (owner 2026-11-18: 漫游没有放大和缩小） —
        // still swallowed, so the page itself never zooms either.
        e.preventDefault();
        if (propsRef.current.roam) return;
        applyViewFov(THREE.MathUtils.clamp(e.deltaY * 0.08, -8, 8));
      };
      renderer.domElement.addEventListener("wheel", onWheelFov, { passive: false });
      // ---- Draw-time wheel pan （绘制轨迹时滚轮移动画面，
      // owner 2026-11-18) ----
      // While a path drawing is active, the orbit controls stay
      // disabled for the WHOLE session (see onUp), so OrbitControls
      // never dollies and this handler is the only wheel behavior:
      // a plain wheel glides the director view across the ground —
      // scroll up glides forward into the scene, scroll down back;
      // Shift+wheel or a horizontal wheel glides sideways — so the
      // user can reach ground that is off-screen mid-draw (the stage
      // is bigger than one view) without leaving the drawing. Both
      // the camera and its target shift together, so the view angle
      // and distance are preserved; only where the view sits moves.
      const onWheelDrawPan = (e: WheelEvent) => {
        if (!rt) return;
        const p = propsRef.current;
        if (!p.drawPath || p.roam || p.viewMode !== "director" || p.quadView) return;
        if (e.ctrlKey || e.metaKey || e.altKey) return; // Ctrl+wheel = FOV (above)
        e.preventDefault();
        const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
        const dy = THREE.MathUtils.clamp(e.deltaY * unit, -160, 160);
        const dx = THREE.MathUtils.clamp(e.deltaX * unit, -160, 160);
        if (dy === 0 && dx === 0) return;
        const dist = rt.editorCam.position.distanceTo(rt.controls.target);
        const step = THREE.MathUtils.clamp(dist * 0.0011, 0.0015, 0.02);
        const fwd = new THREE.Vector3();
        rt.editorCam.getWorldDirection(fwd);
        fwd.y = 0;
        if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1);
        fwd.normalize();
        const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0));
        const shift = new THREE.Vector3();
        if (e.shiftKey) shift.addScaledVector(right, dy);
        else shift.addScaledVector(fwd, -dy);
        shift.addScaledVector(right, dx);
        shift.multiplyScalar(step);
        if (shift.lengthSq() === 0) return;
        rt.editorCam.position.add(shift);
        rt.controls.target.add(shift);
        rt.controls.update();
      };
      renderer.domElement.addEventListener("wheel", onWheelDrawPan, { passive: false });
      const touchPts = new Map<number, { x: number; y: number }>();
      let pinchDist = 0;
      const pinchNow = (): number => {
        const pts = [...touchPts.values()];
        const a = pts[0];
        const b = pts[1];
        return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
      };
      const onPinchDown = (e: PointerEvent) => {
        if (!rt || e.pointerType !== "touch") return;
        touchPts.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (touchPts.size === 2) {
          pinchDist = pinchNow();
          rt.controls.enabled = false;
          // The gesture is a pinch now: cancel any one-finger element
          // drag the first finger had started. It was never committed
          // (drags commit on release), so the element simply settles
          // back to its document position on the next sync — a pinch
          // must never also shove the prop it happened to start on.
          downAt = null;
          downCamShot = null;
          dragMoved = false;
          rt.draggingId = null;
        }
      };
      const onPinchMove = (e: PointerEvent) => {
        if (!rt || e.pointerType !== "touch" || !touchPts.has(e.pointerId)) return;
        touchPts.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (touchPts.size === 2 && pinchDist > 0) {
          const nd = pinchNow();
          if (nd > 0) {
            // No pinch zoom while roaming either (same rule as the
            // wheel: 漫游没有放大和缩小）.
            if (!propsRef.current.roam) applyViewFov((pinchDist - nd) * 0.06);
            pinchDist = nd;
          }
        }
      };
      const onPinchUp = (e: PointerEvent) => {
        if (!rt || e.pointerType !== "touch") return;
        if (!touchPts.delete(e.pointerId)) return;
        if (touchPts.size < 2) {
          pinchDist = 0;
          rt.controls.enabled = !propsRef.current.roam && !propsRef.current.drawPath;
        }
      };
      renderer.domElement.addEventListener("pointerdown", onPinchDown);
      renderer.domElement.addEventListener("pointermove", onPinchMove);
      renderer.domElement.addEventListener("pointerup", onPinchUp);
      renderer.domElement.addEventListener("pointercancel", onPinchUp);

      // ---- picking + ground drag ----
      const ray = new THREE.Raycaster();
      const ndc = new THREE.Vector2();
      const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
      let downAt: { x: number; y: number; id: string | null; touch: boolean } | null = null;
      let downCamShot: string | null = null;
      let drawDown: { x: number; y: number } | null = null;
      /** The draw press turned into a freehand stroke (moved > 6 px). */
      let strokeActive = false;
      /** Path-point drag in progress (point index into the edit draft). */
      let pathDrag: { index: number } | null = null;
      /** Vertical height drag in progress （轨迹点上下调高度）: started
          by pressing a draft point while drawing a camera route, or
          Shift-pressing a point marker while editing one. Vertical
          pointer movement becomes the point's height offset. */
      let heightDrag: {
        index: number;
        startClientY: number;
        startOffset: number;
        target: "draft" | "edit";
      } | null = null;
      let dragOffset = new THREE.Vector3();
      let dragMoved = false;

      /** Metres of height per vertical pixel for a height drag,
          scaled by the view distance so the drag feels the same
          zoomed in or out. */
      const heightMetersPerPixel = (): number => {
        if (!rt) return 0.01;
        const d = rt.editorCam.position.distanceTo(rt.controls.target);
        return THREE.MathUtils.clamp(d * 0.0016, 0.002, 0.03);
      };
      /** Hit-test the drawing draft's points by screen distance
          (camera routes render their points at their height offset,
          so the projection uses the same raised position). Returns
          the nearest point index within 18 px, or null. */
      const pickDraftPoint = (ev: PointerEvent): number | null => {
        if (!rt) return null;
        const rtNow = rt;
        const pts = propsRef.current.pathDraft;
        if (pts.length === 0) return null;
        const rect = renderer.domElement.getBoundingClientRect();
        const v = new THREE.Vector3();
        let best: number | null = null;
        let bestD = 18;
        pts.forEach((pt, i) => {
          v.set(pt.x, Math.max(0.02, 0.06 + (pt.y || 0)), pt.z).project(rtNow.editorCam);
          if (v.z >= 1) return;
          const sx = ((v.x + 1) / 2) * rect.width + rect.left;
          const sy = ((1 - v.y) / 2) * rect.height + rect.top;
          const d = Math.hypot(ev.clientX - sx, ev.clientY - sy);
          if (d < bestD) {
            bestD = d;
            best = i;
          }
        });
        return best;
      };

      const pick = (ev: PointerEvent): string | null => {
        if (!rt) return null;
        const rect = renderer.domElement.getBoundingClientRect();
        ndc.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
        const cam = propsRef.current.viewMode === "camera" ? rt.shotCam : rt.editorCam;
        ray.setFromCamera(ndc, cam);
        const roots = [...rt.objects.values()];
        const hits = ray.intersectObjects(roots, true);
        for (const h of hits) {
          let o: THREE.Object3D | null = h.object;
          while (o) {
            const id = o.userData.elementId as string | undefined;
            if (id) {
              // The stage floor is a giant thin box element: tapping the
              // ground used to "select the floor", which reads as tapping
              // empty space. Skip floor-sized boxes here — the floor stays
              // selectable from the element list in the scene panel.
              const el = docRef.current.elements.find((e) => e.id === id);
              if (el && el.kind === "box" && el.scale.x >= 10) break;
              return id;
            }
            o = o.parent;
          }
        }
        return null;
      };
      const groundPoint = (ev: PointerEvent): THREE.Vector3 | null => {
        if (!rt) return null;
        const rect = renderer.domElement.getBoundingClientRect();
        ndc.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
        const cam = propsRef.current.viewMode === "camera" ? rt.shotCam : rt.editorCam;
        ray.setFromCamera(ndc, cam);
        const out = new THREE.Vector3();
        return ray.ray.intersectPlane(groundPlane, out) ? out : null;
      };
      /** Raycast the interactive path-edit markers (points / midpoints). */
      const pickPathMarker = (ev: PointerEvent) => {
        if (!rt || rt.pathMarkers.length === 0) return null;
        const rect = renderer.domElement.getBoundingClientRect();
        ndc.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
        ray.setFromCamera(ndc, rt.editorCam);
        const hits = ray.intersectObjects(rt.pathMarkers.map((m) => m.mesh), false);
        if (hits.length === 0) return null;
        return rt.pathMarkers.find((m) => m.mesh === hits[0]!.object) ?? null;
      };
      const emitGroundPoint = (ev: PointerEvent) => {
        const gp = groundPoint(ev);
        if (!gp) return;
        const { pos } = clampToStage({ x: gp.x, y: 0, z: gp.z });
        const r2 = (v: number) => Math.round(v * 100) / 100;
        propsRef.current.onPathPoint({ x: r2(pos.x), y: 0, z: r2(pos.z) });
      };
      // ---- Draw-time middle-drag view rotation （绘制时按住滚轮
      // 拖动转视角， owner 2026-11-18) ----
      // While a path drawing is active the orbit controls stay
      // locked for the whole session, which froze the view angle
      // mid-draw — there was no way to look at the route from
      // another angle without finishing first. Holding the mouse
      // wheel (middle button) and dragging now orbits the director
      // view around its target: horizontal drag yaws, vertical drag
      // pitches, with the polar angle clamped to the fly keys'
      // range so the view never dives under the floor. It ONLY
      // rotates (owner's explicit word): moving the view's position
      // stays on the keys — W/S/A/D + X up / C down — which keep
      // working while drawing.
      let midDrag: { x: number; y: number } | null = null;
      const midDragOk = (): boolean => {
        const p = propsRef.current;
        return !!p.drawPath && !p.roam && p.viewMode === "director" && !p.quadView;
      };
      const onMidDown = (ev: PointerEvent) => {
        if (!rt || ev.pointerType !== "mouse" || ev.button !== 1 || !midDragOk()) return;
        ev.preventDefault();
        midDrag = { x: ev.clientX, y: ev.clientY };
        rt.controls.enabled = false;
      };
      const onMidMouseDown = (e: MouseEvent) => {
        // Keep the browser's middle-click autoscroll out of a draw.
        if (e.button === 1 && midDragOk()) e.preventDefault();
      };
      const onMidMove = (ev: PointerEvent) => {
        if (!rt || !midDrag) return;
        const dx = ev.clientX - midDrag.x;
        const dy = ev.clientY - midDrag.y;
        midDrag = { x: ev.clientX, y: ev.clientY };
        if (dx === 0 && dy === 0) return;
        const off = new THREE.Vector3().subVectors(rt.editorCam.position, rt.controls.target);
        const sph = new THREE.Spherical().setFromVector3(off);
        sph.theta -= dx * 0.0052;
        sph.phi = THREE.MathUtils.clamp(sph.phi - dy * 0.0052, 0.12, Math.PI * 0.52);
        off.setFromSpherical(sph);
        rt.editorCam.position.copy(rt.controls.target).add(off);
        rt.editorCam.lookAt(rt.controls.target);
        rt.controls.update();
      };
      const onMidUp = (ev: PointerEvent) => {
        if (ev.button === 1) midDrag = null;
      };
      renderer.domElement.addEventListener("pointerdown", onMidDown);
      renderer.domElement.addEventListener("mousedown", onMidMouseDown);
      window.addEventListener("pointermove", onMidMove);
      window.addEventListener("pointerup", onMidUp);
      window.addEventListener("pointercancel", onMidUp);
      const onDown = (ev: PointerEvent) => {
        if (!rt || ev.button !== 0 && ev.pointerType === "mouse") return;
        // Pressing the stage means "I'm working the view now": if
        // keyboard focus is still sitting in a text field somewhere
        // (a name box, the AI prompt), hand it back — otherwise every
        // shortcut key types into that field and the desk looks
        // keyboard-dead (owner report: G / WASD all silent).
        {
          const ae = document.activeElement as HTMLElement | null;
          if (
            ae &&
            ae !== document.body &&
            (ae.tagName === "INPUT" ||
              ae.tagName === "TEXTAREA" ||
              ae.tagName === "SELECT" ||
              ae.isContentEditable)
          ) {
            ae.blur();
          }
        }
        // Touch (mobile pass, owner 2026-11-17): the pinch handlers
        // above registered first and have already counted this
        // finger — a second finger never starts a pick or a drag of
        // its own; it only takes part in the pinch.
        if (ev.pointerType === "touch" && touchPts.size >= 2) return;
        // Roam placement: the press picks the roam character's start
        // point on the ground — nothing else may claim it.
        if (propsRef.current.roamPlace) {
          const gp = groundPoint(ev);
          if (gp) {
            const { pos } = clampToStage({ x: gp.x, y: 0, z: gp.z });
            const r2 = (v: number) => Math.round(v * 100) / 100;
            propsRef.current.onRoamPlace({ x: r2(pos.x), y: 0, z: r2(pos.z) });
          }
          // Ask for the pointer lock HERE, inside the very press
          // that starts roam — the strongest user-gesture position
          // there is (the roam effect asks again after the state
          // lands, but a browser that wants the request inside the
          // gesture handler itself gets it here first). If the host
          // frame still refuses, the edge-push fallback in applyRoam
          // keeps mouse-look working without the lock.
          requestRoamPointerLock(renderer.domElement);
          return;
        }
        // Roam: the pointer belongs to the view. A MOUSE press only
        // re-asks for the pointer lock (the look itself is plain
        // mouse movement — game-style, nothing is dragged); a TOUCH
        // press starts the one-finger look-drag (phones have no
        // mouse to move). Picking / element dragging / path tools
        // are all suspended while roaming.
        if (propsRef.current.roam) {
          if (ev.pointerType === "touch") {
            rt.roamLook = { id: ev.pointerId, x: ev.clientX, y: ev.clientY };
          } else if (!rt.roamAltUnlock) {
            requestRoamPointerLock(renderer.domElement);
          }
          rt.controls.enabled = false;
          return;
        }
        // Quad view is look-only; the orbit tool leaves every pointer to
        // OrbitControls (updream-style modal tools).
        if (propsRef.current.quadView) return;
        if (propsRef.current.toolMode === "orbit") return;
        // Camera view: pointers belong to OrbitControls (framing the shot
        // camera). Element picking/dragging here only caused confusion —
        // a drag meant to reframe silently moved props instead.
        if (propsRef.current.viewMode === "camera") return;
        // Path drawing: press-and-drag draws a freehand stroke on the
        // ground (the orbit is locked while the press lasts, so the
        // drag IS the line); a plain click without dragging still adds
        // a single waypoint on release. Element picking / dragging is
        // fully suspended while drawing.
        if (propsRef.current.drawPath) {
          // Camera routes （点线点）: pressing an already-placed draft
          // point and dragging vertically adjusts THAT point's
          // height instead of placing a new point （放好后直接拖这个
          // 点上下移动调高度）.
          if (propsRef.current.drawPath.clickOnly) {
            const idx = pickDraftPoint(ev);
            if (idx != null) {
              heightDrag = {
                index: idx,
                startClientY: ev.clientY,
                startOffset: propsRef.current.pathDraft[idx]?.y ?? 0,
                target: "draft",
              };
              rt.controls.enabled = false;
              return;
            }
          }
          drawDown = { x: ev.clientX, y: ev.clientY };
          strokeActive = false;
          rt.controls.enabled = false;
          return;
        }
        // Path-point editing: pressing a point marker drags that point;
        // pressing a segment-midpoint marker inserts a point there and
        // drags the new one. Pressing anywhere else just orbits (the
        // early return keeps element picking out of the way).
        if (propsRef.current.pathEdit) {
          const hit = pickPathMarker(ev);
          if (hit) {
            const pe = propsRef.current.pathEdit;
            const isCamRoute =
              pe.clipId === CAM_PATH_EDIT_ID || pe.clipId === CAM_TARGET_PATH_EDIT_ID;
            if (hit.kind === "point" && ev.shiftKey && isCamRoute) {
              // Shift+drag a camera-route point vertically: adjust
              // its height offset （已放的点也能上下拖动调高度）.
              // A plain drag keeps the ground move.
              heightDrag = {
                index: hit.index,
                startClientY: ev.clientY,
                startOffset: pe.points[hit.index]?.y ?? 0,
                target: "edit",
              };
              propsRef.current.onPathPointSelect(hit.index);
            } else if (hit.kind === "mid") {
              propsRef.current.onPathPointInsert(hit.index);
              pathDrag = { index: hit.index + 1 };
              propsRef.current.onPathPointSelect(hit.index + 1);
            } else {
              pathDrag = { index: hit.index };
              propsRef.current.onPathPointSelect(hit.index);
            }
            rt.controls.enabled = false;
          } else {
            propsRef.current.onPathPointSelect(null);
          }
          return;
        }
        const transformTool =
          propsRef.current.toolMode === "move" ||
          propsRef.current.toolMode === "rotate" ||
          propsRef.current.toolMode === "scale";
        // A press on a gizmo handle belongs to the gizmo: TransformControls
        // hit-tests its own handles (rt.gizmo.axis is the handle under the
        // pointer, from its hover raycast) and starts the drag itself.
        if (transformTool && rt.gizmo.axis) return;
        const id = pick(ev);
        let camShot: string | null = null;
        if (!id && rt.frustum.visible && rt.evShotId) {
          // Clicking the camera body selects that shot's camera (the
          // gizmo then attaches to it under a transform tool).
          const rect = renderer.domElement.getBoundingClientRect();
          ndc.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
          ray.setFromCamera(ndc, rt.editorCam);
          if (ray.intersectObject(rt.camBody, false).length > 0) {
            camShot = rt.evShotId;
          }
        }
        if (transformTool) {
          // Picking runs BEFORE the tool gate: under a transform tool a
          // press on an element or the camera body still selects it, so
          // the gizmo attaches to the new target and the active tool can
          // drag it. There is no ground drag here (the gizmo owns
          // dragging); a press on empty space keeps the old behavior —
          // OrbitControls framing, nothing selected or deselected.
          if (camShot) propsRef.current.onSelectCamera(camShot);
          else if (id) propsRef.current.onSelectElement(id);
          return;
        }
        downAt = { x: ev.clientX, y: ev.clientY, id, touch: ev.pointerType === "touch" };
        downCamShot = camShot;
        dragMoved = false;
        if (id) {
          // Grabbing an element disables orbit immediately, so one finger
          // never rotates the view AND drags the element at the same time
          // (previously the camera swung for the first few pixels of every
          // drag until the 5px threshold disabled the controls).
          rt.controls.enabled = false;
          const gp = groundPoint(ev);
          const obj = rt.objects.get(id);
          if (gp && obj) dragOffset.set(obj.position.x - gp.x, 0, obj.position.z - gp.z);
        }
      };
      const onMove = (ev: PointerEvent) => {
        if (!rt) return;
        // Roam TOUCH look-drag: horizontal drag yaws, vertical drag
        // pitches (clamped so the walker never flips over). Mouse
        // look never lands here — it is pointer-lock movement (see
        // onRoamMouseMove).
        if (rt.roamLook && ev.pointerId === rt.roamLook.id) {
          const dx = ev.clientX - rt.roamLook.x;
          const dy = ev.clientY - rt.roamLook.y;
          rt.roamLook = { id: ev.pointerId, x: ev.clientX, y: ev.clientY };
          rt.roamYaw -= dx * 0.0042;
          rt.roamPitch = THREE.MathUtils.clamp(rt.roamPitch - dy * 0.0042, -1.35, 1.35);
          return;
        }
        // Height drag: vertical pointer movement becomes the
        // point's height offset (up raises, down lowers; the offset
        // may go negative — below the base height — and playback
        // clamps the result above the floor).
        if (heightDrag) {
          const dy = heightDrag.startClientY - ev.clientY;
          const off =
            Math.round(
              THREE.MathUtils.clamp(
                heightDrag.startOffset + dy * heightMetersPerPixel(),
                -6,
                12,
              ) * 100,
            ) / 100;
          if (heightDrag.target === "draft") {
            propsRef.current.onDraftPointHeight?.(heightDrag.index, off);
          } else {
            propsRef.current.onPathPointHeight?.(heightDrag.index, off);
          }
          return;
        }
        // Freehand stroke: once the press has moved past the click
        // threshold it is a stroke — every ground sample joins the
        // draft (App thins them by distance), and releasing the press
        // turns the stroke into the path. Click-only drawing (camera
        // paths) never strokes: the press is just a click that drops
        // one waypoint on release.
        if (drawDown && propsRef.current.drawPath && !propsRef.current.drawPath.clickOnly) {
          if (!strokeActive && Math.hypot(ev.clientX - drawDown.x, ev.clientY - drawDown.y) > 6) {
            strokeActive = true;
            emitGroundPoint(ev);
          } else if (strokeActive) {
            emitGroundPoint(ev);
          }
          return;
        }
        // Path-point drag: the point follows the ground cursor; its
        // height offset is preserved (a ground move never flattens
        // a raised camera-route point).
        if (pathDrag) {
          const gp = groundPoint(ev);
          if (gp) {
            const { pos } = clampToStage({ x: gp.x, y: 0, z: gp.z });
            const r2 = (v: number) => Math.round(v * 100) / 100;
            const curY = propsRef.current.pathEdit?.points[pathDrag.index]?.y ?? 0;
            propsRef.current.onPathPointMove(pathDrag.index, { x: r2(pos.x), y: curY, z: r2(pos.z) });
          }
          return;
        }
        if (!downAt?.id) return;
        const dist = Math.hypot(ev.clientX - downAt.x, ev.clientY - downAt.y);
        // A finger's contact patch jitters several px where a mouse
        // is steady: touch gets a 10px threshold before a tap turns
        // into a drag, so deliberate taps select and deliberate drags
        // drag — the in-between wobble does neither by accident.
        if (dist > (downAt.touch ? 10 : 5) && !dragMoved) {
          dragMoved = true;
          rt.draggingId = downAt.id;
          rt.controls.enabled = false;
        }
        if (dragMoved && rt.draggingId) {
          const gp = groundPoint(ev);
          const obj = rt.objects.get(rt.draggingId);
          if (gp && obj) {
            // The ground-plane intersection runs away to hundreds of meters
            // when the view ray is nearly parallel to the floor; clamp the
            // drag target to the stage bounding box so an element can never
            // be flung off-stage (audit finding A).
            const { pos } = clampToStage({
              x: gp.x + dragOffset.x,
              y: obj.position.y,
              z: gp.z + dragOffset.z,
            });
            obj.position.set(pos.x, obj.position.y, pos.z);
          }
        }
      };
      const onUp = (ev: PointerEvent) => {
        if (!rt) return;
        if (rt.roamLook && ev.pointerId === rt.roamLook.id) {
          rt.roamLook = null;
          return;
        }
        if (heightDrag) {
          heightDrag = null;
          // Drawing sessions keep the controls off; editing hands
          // them back.
          rt.controls.enabled = !propsRef.current.drawPath;
          return;
        }
        if (drawDown) {
          const dd = drawDown;
          drawDown = null;
          // The drawing session is still active after this click /
          // stroke: the orbit controls stay OFF until the session
          // ends (the drawPath effect re-enables them), so a wheel
          // between clicks pans the view (onWheelDrawPan) instead of
          // OrbitControls dollying, and a stray drag never swings the
          // view mid-draw.
          rt.controls.enabled = !propsRef.current.drawPath;
          if (strokeActive) {
            // Stroke finished: the draft becomes the path right away.
            strokeActive = false;
            propsRef.current.onPathStrokeEnd();
          } else if (Math.hypot(ev.clientX - dd.x, ev.clientY - dd.y) <= 6) {
            // Plain click: a single waypoint.
            emitGroundPoint(ev);
          }
          return;
        }
        if (pathDrag) {
          pathDrag = null;
          rt.controls.enabled = true;
          return;
        }
        if (!downAt) return;
        const p = propsRef.current;
        if (dragMoved && rt.draggingId) {
          const obj = rt.objects.get(rt.draggingId);
          if (obj) {
            p.onElementDragged(rt.draggingId, {
              x: Math.round(obj.position.x * 100) / 100,
              y: 0,
              z: Math.round(obj.position.z * 100) / 100,
            });
            p.onSelectElement(rt.draggingId);
          }
        } else if (Math.hypot(ev.clientX - downAt.x, ev.clientY - downAt.y) <= (downAt.touch ? 10 : 5)) {
          if (downCamShot) p.onSelectCamera(downCamShot);
          else p.onSelectElement(downAt.id);
        }
        downAt = null;
        downCamShot = null;
        dragMoved = false;
        rt.draggingId = null;
        rt.controls.enabled = true;
      };
      renderer.domElement.addEventListener("pointerdown", onDown);
      renderer.domElement.addEventListener("pointermove", onMove);
      renderer.domElement.addEventListener("pointerup", onUp);
      renderer.domElement.addEventListener("pointercancel", onUp);

      const resize = () => {
        if (!rt || !mount) return;
        const w = mount.clientWidth || 1;
        const h = mount.clientHeight || 1;
        rt.renderer.setSize(w, h, false);
        rt.editorCam.aspect = w / h;
        rt.editorCam.updateProjectionMatrix();
        // The shot camera's aspect is the document's frame aspect in
        // camera view (the render loop letterboxes it into the canvas);
        // in director view it tracks the canvas until the PiP / split
        // passes aim it per-rect.
        rt.shotCam.aspect =
          propsRef.current.viewMode === "camera" ? docAspectRatio(docRef.current) : w / h;
        rt.shotCam.updateProjectionMatrix();
      };
      const ro = new ResizeObserver(resize);
      ro.observe(mount);
      resize();

      let lastSent = -1;
      let ended = false;
      const loop = () => {
        raf = requestAnimationFrame(loop);
        if (!rt) return;
        const p = propsRef.current;
        const doc = docRef.current;
        // Manual frame delta (THREE.Clock is deprecated in three 0.187).
        const nowTs = performance.now();
        const dt = Math.min((nowTs - rt.lastTs) / 1000, 0.05);
        rt.lastTs = nowTs;
        const total = totalDuration(doc);
        if (rt.time < total - 0.05) ended = false;
        if (p.playing) {
          rt.time += dt * p.playRate;
          if (rt.time >= total) {
            rt.time = total;
            if (!ended) {
              ended = true;
              p.onEnded();
            }
          }
        } else {
          ended = false;
        }
        if (Math.abs(rt.time - lastSent) > 0.06 || (!p.playing && lastSent !== rt.time)) {
          lastSent = rt.time;
          p.onTimeChange(rt.time);
        }

        syncObjects(rt, doc);
        const ev = evaluate(doc, rt.time, { ignoreShotStates: p.staticMode });
        rt.evShotId = ev.shot?.id ?? null;
        applyFrame(rt, doc, ev, p);
        syncPaths(rt, doc, p);
        /* 播放时隐藏全部轨迹（作者 2026-11-18 定）：摄像机路径、
           注视点轨迹、人物轨迹的线和点都在 pathGroup 里，播放时
           整组藏起来，暂停 / 编辑时自动恢复。导出视频录的就是
           播放过程，所以成片里也绝不会出现轨迹线和点。 */
        rt.pathGroup.visible = !p.playing;

        // Floating quick-action anchor: project the selected mannequin's
        // head position to screen space for App's overlay buttons.
        if (p.onSelectAnchor) {
          let key = "null";
          let anchor: { x: number; y: number } | null = null;
          const selEl = p.selectedElementId
            ? doc.elements.find((e) => e.id === p.selectedElementId)
            : undefined;
          if (
            selEl?.kind === "mannequin" &&
            p.viewMode === "director" &&
            !p.quadView &&
            !p.splitView &&
            !p.drawPath
          ) {
            const obj = rt.objects.get(selEl.id);
            if (obj && obj.visible) {
              const v = new THREE.Vector3(
                obj.position.x,
                obj.position.y + (selEl.heightM ?? 1.75) + 0.42,
                obj.position.z,
              ).project(rt.editorCam);
              if (v.z < 1) {
                const w = rt.renderer.domElement.clientWidth || 1;
                const h = rt.renderer.domElement.clientHeight || 1;
                anchor = {
                  x: Math.round(((v.x + 1) / 2) * w),
                  y: Math.round(((1 - v.y) / 2) * h),
                };
                key = `${anchor.x},${anchor.y}`;
              }
            }
          }
          if (key !== rt.anchorKey) {
            rt.anchorKey = key;
            p.onSelectAnchor(anchor);
          }
        }

        // Gizmo attach sync: visible only in the director view, outside
        // quad view, while a transform tool is active. A selected camera
        // wins over the element selection: the gizmo attaches to the
        // camera proxy (kept glued to the evaluated camera while idle);
        // otherwise it attaches to the selected element.
        {
          const mode =
            p.toolMode === "move" ? "translate"
            : p.toolMode === "rotate" ? "rotate"
            : p.toolMode === "scale" ? "scale"
            : null;
          let target: THREE.Object3D | null = null;
          let stateKey = "";
          if (mode && p.viewMode === "director" && !p.quadView && !p.roam) {
            if (
              p.cameraSelected &&
              p.selectedShotId &&
              ev.shot &&
              ev.shot.id === p.selectedShotId &&
              !p.hiddenCams.has(ev.shot.id)
            ) {
              if (rt.gizmoDragId !== "__camera__") {
                rt.camProxy.position.set(ev.camera.position.x, ev.camera.position.y, ev.camera.position.z);
                rt.camProxy.lookAt(ev.camera.target.x, ev.camera.target.y, ev.camera.target.z);
                rt.camProxy.scale.set(1, 1, 1);
              }
              target = rt.camProxy;
              stateKey = `${mode}:__camera__`;
            } else if (p.selectedElementId) {
              target = rt.objects.get(p.selectedElementId) ?? null;
              stateKey = target ? `${mode}:${p.selectedElementId}` : "";
            }
          }
          rt.gizmo.setTranslationSnap(p.gizmoSnap ? 0.25 : null);
          rt.gizmo.setRotationSnap(p.gizmoSnap ? Math.PI / 12 : null);
          rt.gizmo.setScaleSnap(p.gizmoSnap ? 0.05 : null);
          if (rt.gizmoState !== stateKey) {
            rt.gizmoState = stateKey;
            if (target && mode) {
              rt.gizmo.attach(target);
              rt.gizmo.setMode(mode);
            } else {
              rt.gizmo.detach();
            }
          }
          rt.gizmo.getHelper().visible = !!target;
        }

        // rain (only simulated while visible — a dry stage skips it)
        if (rt.rain.visible) {
          const pos = rt.rain.geometry.getAttribute("position") as THREE.BufferAttribute;
          const arr = pos.array as Float32Array;
          for (let i = 0; i < rt.rainVel.length; i++) {
            const y = (arr[i * 3 + 1] ?? 0) - rt.rainVel[i]! * dt;
            arr[i * 3 + 1] = y;
            arr[i * 3] = (arr[i * 3] ?? 0) + dt * 0.55;
            if (y < 0) {
              arr[i * 3 + 1] = 4.2;
              arr[i * 3] = -3.4 + Math.random() * 9.5;
            }
          }
          pos.needsUpdate = true;
        }

        // Jimeng-style held-key fly control for the director camera
        // (paused while a modal dialog is up). In roam mode the same
        // held keys drive the first-person walker instead (every frame,
        // keys or not — the eye height settles continuously).
        if (
          // Both views fly (director + camera view); quad view is a
          // director-view-only mode and pauses the held keys.
          !p.quadView &&
          // The desk's own modal dialogs pause the held keys — but NOT
          // the host shell the desk itself is mounted in when opened
          // from a canvas node (App / JinjieApp mark that portal
          // wrapper data-desk-host): counting it made every fly / roam
          // key permanently dead in node-opened desks while the
          // top-bar desk (no wrapper) worked (owner 2026-11-18).
          !document.querySelector('[role="dialog"][aria-modal="true"]:not([data-desk-host])')
        ) {
          if (p.roam) {
            applyRoam(rt, dt, doc, p);
          } else if (rt.keys.size > 0) {
            applyFlyKeys(rt, dt);
            // Camera view: the glide is moving the SHOT camera —
            // hold the per-frame sync off it and commit to the
            // document once the glide settles (600 ms quiet), the
            // same contract as an OrbitControls drag / FOV gesture.
            if (p.viewMode === "camera") {
              rt.camInteracting = true;
              if (flyCommitTimer.current) window.clearTimeout(flyCommitTimer.current);
              flyCommitTimer.current = window.setTimeout(() => {
                flyCommitTimer.current = null;
                const rt2 = rtRef.current;
                if (!rt2) return;
                rt2.camInteracting = false;
                if (propsRef.current.viewMode !== "camera") return;
                const d2 = docRef.current;
                const shot = d2.shots.find((s) => s.id === propsRef.current.selectedShotId) ?? d2.shots[0];
                if (shot) {
                  propsRef.current.onShotCameraCommitted(shot.id, {
                    position: { x: rt2.shotCam.position.x, y: rt2.shotCam.position.y, z: rt2.shotCam.position.z },
                    target: { x: rt2.controls.target.x, y: rt2.controls.target.y, z: rt2.controls.target.z },
                    fov: rt2.shotCam.fov,
                  });
                }
              }, 600);
            }
          }
        }

        if (!p.roam) rt.controls.update();

        // Infinite grid: the mesh follows the active view camera on XZ
        // (the shader pattern is world-anchored, so the lines never
        // swim), and the shader gets the camera position for its
        // distance fades.
        {
          const viewCam = p.viewMode === "camera" ? rt.shotCam : rt.editorCam;
          rt.grid.position.set(viewCam.position.x, 0.02, viewCam.position.z);
          const gu = (rt.grid.material as THREE.ShaderMaterial).uniforms.uCamPos;
          if (gu) (gu.value as THREE.Vector3).copy(viewCam.position);
        }

        // Display mode （实体 / 半透 / 全灰）: re-apply only when the mode
        // or the object set changes.
        const dispKey = `${p.displayMode}|${rt.signature}`;
        if (rt.displayApplied !== dispKey) {
          rt.displayApplied = dispKey;
          applyDisplayMode(rt, p.displayMode, doc);
        }

        if (p.quadView && p.viewMode === "director") {
          renderQuad(rt);
        } else if (p.splitView) {
          renderSplit(rt, doc, ev, p);
        } else if (p.viewMode === "camera") {
          renderCameraFramed(rt, doc);
        } else {
          rt.renderer.render(rt.scene, rt.editorCam);
          if (p.pipEnabled) renderPip(rt, doc, ev, p);
        }
        // Export recording: the camera picture, rendered clean into
        // the export canvas every frame while beginExport is on.
        if (rt.exportOn) renderExportFrame(rt, doc, ev, p);
      };
      loop();

      return () => {
        cancelAnimationFrame(raf);
        ro.disconnect();
        renderer.domElement.removeEventListener("pointerdown", onDown);
        renderer.domElement.removeEventListener("pointermove", onMove);
        renderer.domElement.removeEventListener("pointerup", onUp);
        renderer.domElement.removeEventListener("pointercancel", onUp);
        window.removeEventListener("keydown", onFlyDown, true);
        window.removeEventListener("keyup", onFlyUp, true);
        window.removeEventListener("blur", onWinBlur);
        window.removeEventListener("keydown", onRoamKeyDown, true);
        window.removeEventListener("mousemove", onRoamMouseMove);
        document.removeEventListener("pointerlockchange", onRoamLockChange);
        document.removeEventListener("pointerlockerror", onRoamLockError);
        renderer.domElement.removeEventListener("wheel", onWheelFov);
        renderer.domElement.removeEventListener("wheel", onWheelDrawPan);
        renderer.domElement.removeEventListener("pointerdown", onPinchDown);
        renderer.domElement.removeEventListener("pointermove", onPinchMove);
        renderer.domElement.removeEventListener("pointerup", onPinchUp);
        renderer.domElement.removeEventListener("pointercancel", onPinchUp);
        renderer.domElement.removeEventListener("pointerdown", onMidDown);
        renderer.domElement.removeEventListener("mousedown", onMidMouseDown);
        window.removeEventListener("pointermove", onMidMove);
        window.removeEventListener("pointerup", onMidUp);
        window.removeEventListener("pointercancel", onMidUp);
        gizmo.dispose();
        controls.dispose();
        renderer.dispose();
        mount.removeChild(renderer.domElement);
        rtRef.current = null;
      };
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ------------------------------------------------- view mode switching
  useEffect(() => {
    const rt = rtRef.current;
    if (!rt) return;
    rt.keys.clear();
    if (props.viewMode === "camera") {
      rt.controls.object = rt.shotCam;
      const doc = docRef.current;
      const ev = evaluate(doc, rt.time);
      rt.controls.target.set(ev.camera.target.x, ev.camera.target.y, ev.camera.target.z);
    } else {
      rt.controls.object = rt.editorCam;
      rt.controls.target.set(0, 0.95, 0);
    }
    rt.controls.update();
  }, [props.viewMode]);

  // ------------------------------------------ path drawing view lock
  // For the whole drawing session the orbit controls stay disabled —
  // clicks drop waypoints, the wheel pans the view (onWheelDrawPan) —
  // and they come back the moment the session ends. Roam manages the
  // controls itself and wins over this effect.
  useEffect(() => {
    const rt = rtRef.current;
    if (!rt) return;
    if (props.drawPath) rt.controls.enabled = false;
    else if (!props.roam) rt.controls.enabled = true;
  }, [props.drawPath, props.roam]);

  // ------------------------------------------------- roam enter / exit
  // Entering: keep the spot and the view direction, drop the eye to
  // standing height over whatever floor is under the camera. Exiting:
  // hand the orbit controls a target straight ahead of the eye, so the
  // director view resumes looking the same way the walker was looking.
  useEffect(() => {
    const rt = rtRef.current;
    if (!rt) return;
    if (props.roam) {
      rt.controls.enabled = false;
      rt.roamPosture = "stand";
      rt.roamLook = null;
      rt.roamGaitPhase = 0;
      rt.roamAltUnlock = false;
      rt.roamVelY = 0;
      rt.roamJumpQueued = false;
      rt.roamHintSent = null;
      const doc = docRef.current;
      const charEl = props.roamCharId
        ? doc.elements.find((e) => e.id === props.roamCharId)
        : undefined;
      if (charEl) {
        // Character roam (owner 2026-11-18): the walker IS the
        // character the user picked and placed — spawn at its spot,
        // facing its way, with the eye at its own eye height.
        rt.roamEyeM = (charEl.heightM ?? 1.75) * (ROAM_EYE_M / 1.75);
        rt.roamFloorY = roamGroundY(rt, doc, charEl.position.x, charEl.position.z, charEl.position.y + rt.roamEyeM + 1);
        rt.roamYaw = THREE.MathUtils.degToRad(charEl.rotationDeg.y) + Math.PI;
        rt.roamPitch = 0;
        rt.roamWalker = new THREE.Vector3(charEl.position.x, rt.roamFloorY + rt.roamEyeM, charEl.position.z);
        rt.editorCam.position.copy(rt.roamWalker);
      } else {
        rt.roamEyeM = ROAM_EYE_M;
        const dir = new THREE.Vector3();
        rt.editorCam.getWorldDirection(dir);
        rt.roamPitch = Math.asin(THREE.MathUtils.clamp(dir.y, -1, 1));
        rt.roamYaw = Math.atan2(-dir.x, -dir.z);
        rt.roamFloorY = roamGroundY(rt, doc, rt.editorCam.position.x, rt.editorCam.position.z, rt.editorCam.position.y);
        rt.editorCam.position.y = rt.roamFloorY + rt.roamEyeM;
        rt.roamWalker = rt.editorCam.position.clone();
      }
      // Mouse-look is game-style (owner 2026-11-18): the cursor
      // starts hidden — tell App so it can hide the OS cursor over
      // the whole desk — and the canvas takes the pointer lock so
      // plain mouse movement turns the view. Entering roam always
      // follows a click (the 漫游 button / the placement press), so
      // the lock request rides a live user gesture; if the host
      // frame still refuses it, the movementX fallback in
      // onRoamMouseMove keeps move-to-look working.
      propsRef.current.onRoamCursorChange?.(false);
      rt.roamMouse = null;
      requestRoamPointerLock(rt.renderer.domElement);
    } else {
      // Roam over: hand the cursor and the pointer lock back.
      releaseRoamPointerLock(rt.renderer.domElement);
      rt.roamLocked = false;
      rt.roamMouse = null;
      propsRef.current.onRoamCursorChange?.(false);
      if (propsRef.current.onRoamInteractHint) propsRef.current.onRoamInteractHint(null);
      rt.roamTouchDir = 0;
      rt.roamPosture = "stand";
      rt.roamVelY = 0;
      rt.roamJumpQueued = false;
      rt.roamLook = null;
      // In third person the render camera trailed behind the walker;
      // hand the orbit controls the walker's own spot back so the
      // director view resumes where the walk ended, not behind it.
      if (rt.roamWalker) {
        rt.editorCam.position.copy(rt.roamWalker);
        rt.roamWalker = null;
      }
      // Always hand the controls back (the camera view needs them for
      // framing too); only the director view needs the target fix.
      rt.controls.enabled = true;
      if (props.viewMode === "director") {
        const dir = new THREE.Vector3();
        rt.editorCam.getWorldDirection(dir);
        rt.controls.target.copy(rt.editorCam.position).addScaledVector(dir, 4);
        rt.controls.update();
      }
    }
  }, [props.roam]);

  // ------------------------------------------------------ environment
  useEffect(() => {
    const rt = rtRef.current;
    if (!rt) return;
    const env = props.doc.environment;
    const mood = MOODS[env.mood];
    const bg = env.bgColor ?? mood.bg;
    rt.scene.background = new THREE.Color(bg);
    (rt.scene.fog as THREE.FogExp2).color.set(bg);
    (rt.scene.fog as THREE.FogExp2).density = env.fogDensity;
    rt.hemi.color.set(mood.hemiSky);
    rt.hemi.groundColor.set(mood.hemiGround);
    rt.hemi.intensity = env.ambientIntensity * (env.mood === "day" ? 1.7 : 1);
    rt.key.intensity = env.keyIntensity;
    rt.key.color.set(env.keyColor);
    {
      // Key light orbit: horizontal angle + pitch （仰角） around the stage.
      const a = ((env.keyAngleDeg ?? -54) * Math.PI) / 180;
      const pitch = ((env.keyPitchDeg ?? 51) * Math.PI) / 180;
      const r = 7.2;
      rt.key.position.set(
        Math.sin(a) * Math.cos(pitch) * r,
        Math.sin(pitch) * r,
        Math.cos(a) * Math.cos(pitch) * r,
      );
      rt.key.castShadow = env.keyShadow ?? true;
    }
    // Fill （补光） and rim （轮廓光）: env values win over mood defaults.
    rt.fill.color.set(env.fillColor ?? "#cfe2f2");
    rt.fill.intensity = env.fillIntensity ?? 0;
    rt.rim.color.set(env.rimColor ?? mood.rim);
    rt.rim.intensity = env.rimIntensity ?? mood.rimInt;
    rt.renderer.toneMappingExposure = env.exposure ?? 1.12;
    // ground disc: color tint / visibility / opacity （环境属性）.
    // No explicit 地面颜色 = the deep blue-black base floor, whatever
    // the mood (the reference still's 底色）.
    const gmat = rt.ground.material as THREE.MeshStandardMaterial;
    if (env.groundColor) gmat.color.set(env.groundColor);
    else gmat.color.set(STAGE_GROUND);
    const gOp = env.groundOpacity ?? 1;
    gmat.opacity = gOp;
    gmat.transparent = gOp < 1;
    rt.ground.visible = env.showGround ?? true;
    const showGrid = env.showGrid ?? true;
    rt.grid.visible = showGrid;
    // Rain + wet street are environment dressing, not scene elements:
    // shown only when the environment says rain — the explicit 「下雨」
    // switch wins; without it, only the 「雨夜咖啡馆」 preset is rainy.
    const rainy = env.rain ?? (env.preset === "雨夜咖啡馆");
    rt.rain.visible = rainy;
    rt.street.visible = rainy;
  }, [props.doc.environment]);

  return (
    <div ref={mountRef} className="absolute inset-0">
      {error && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#14151a] p-4 text-center text-sm text-red-300">
          3D 视口初始化失败：{error}
        </div>
      )}
      {!error &&
        props.viewMode === "director" &&
        !props.quadView &&
        (props.toolMode === "move" || props.toolMode === "rotate" || props.toolMode === "scale") &&
        // Effective selection: a stale selectedElementId that names no
        // element in this doc (e.g. the initial value after switching
        // scenes) shows no gizmo and counts as "nothing selected".
        !(props.selectedElementId && props.doc.elements.some((e) => e.id === props.selectedElementId)) &&
        !props.cameraSelected && (
          <div className="pointer-events-none absolute left-1/2 top-2 z-10 hidden -translate-x-1/2 whitespace-nowrap rounded-md bg-[#131a26]/88 px-3 py-1.5 text-[12px] text-[#eae7da] backdrop-blur-sm min-[1100px]:block">
            先点一下元素或机位本体选中它，再拖三轴手柄调整
          </div>
        )}
    </div>
  );
});

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Camera gizmo: translate the proxy's transform back into a camera state
// against the drag-start snapshot. Translate moves the position and the
// target follows by the same delta (orientation kept); rotate re-aims
// around the camera position at the original target distance; scale maps
// the proxy's average scale factor onto FOV (15–90°).

function computeCamLive(rt: Rt): CamState | null {
  const d = rt.camDrag;
  if (!d) return null;
  const p = rt.camProxy;
  const mode = rt.gizmo.getMode();
  const pos = p.position;
  let target: THREE.Vector3;
  let fov = d.fov0;
  if (mode === "rotate") {
    const fwd = d.axisLocal.clone().applyQuaternion(p.quaternion);
    target = pos.clone().addScaledVector(fwd, d.dist);
  } else {
    target = d.target0.clone().add(pos.clone().sub(d.pos0));
  }
  if (mode === "scale") {
    const s = (p.scale.x + p.scale.y + p.scale.z) / 3;
    fov = THREE.MathUtils.clamp(d.fov0 * s, 15, 90);
  }
  return {
    position: { x: pos.x, y: pos.y, z: pos.z },
    target: { x: target.x, y: target.y, z: target.z },
    fov,
  };
}

// ---------------------------------------------------------------------------
// Jimeng-style fly control: translate/rotate the editor (director) camera
// while WASD/QE/JKL are held (I also pitches up). Translation moves the camera and the orbit
// target together; rotation orbits the camera around the target, with the
// polar angle clamped to the same range OrbitControls allows so the camera
// can never dive under the floor. Shift boosts (×3 move, ×2 rotate).

const _flyFwd = new THREE.Vector3();
const _flyRight = new THREE.Vector3();
const _flyMove = new THREE.Vector3();
const _flyOff = new THREE.Vector3();
const _flyQ = new THREE.Quaternion();
const WORLD_UP = new THREE.Vector3(0, 1, 0);

function applyFlyKeys(rt: Rt, dt: number) {
  const keys = rt.keys;
  const boost = keys.has("ShiftLeft") || keys.has("ShiftRight");
  // The ACTIVE view camera: the editor camera in the director view,
  // the shot camera itself in the camera view (OrbitControls' object
  // is swapped per view) — one key scheme moves whichever camera the
  // user is looking through.
  const cam = rt.controls.object as THREE.PerspectiveCamera;
  const target = rt.controls.target;

  // --- translation: W/S along the view direction, A/D strafe,
  // X up / C down (fixed, owner 2026-11-18 — Space up and Ctrl down
  // were removed; Q/E stay as the older down/up pair)
  cam.getWorldDirection(_flyFwd);
  _flyRight.crossVectors(_flyFwd, WORLD_UP).normalize();
  _flyMove.set(0, 0, 0);
  if (keys.has("KeyW")) _flyMove.add(_flyFwd);
  if (keys.has("KeyS")) _flyMove.sub(_flyFwd);
  if (keys.has("KeyD")) _flyMove.add(_flyRight);
  if (keys.has("KeyA")) _flyMove.sub(_flyRight);
  if (keys.has("KeyE") || keys.has("KeyX")) _flyMove.y += 1;
  if (keys.has("KeyQ") || keys.has("KeyC")) _flyMove.y -= 1;
  if (_flyMove.lengthSq() > 0) {
    _flyMove.normalize().multiplyScalar(3.4 * (boost ? 3 : 1) * dt);
    cam.position.add(_flyMove);
    target.add(_flyMove);
    cam.position.y = Math.max(cam.position.y, 0.25);
    target.y = Math.max(target.y, 0.05);
  }

  // --- rotation: J/L yaw around the target, I/K pitch (orbit up/down)
  const yaw = (keys.has("KeyJ") ? 1 : 0) - (keys.has("KeyL") ? 1 : 0);
  const pitch = (keys.has("KeyK") ? 1 : 0) - (keys.has("KeyI") ? 1 : 0);
  if (yaw !== 0 || pitch !== 0) {
    const rotSpeed = ((55 * (boost ? 2 : 1)) * Math.PI) / 180;
    _flyOff.copy(cam.position).sub(target);
    if (yaw !== 0) {
      _flyQ.setFromAxisAngle(WORLD_UP, yaw * rotSpeed * dt);
      _flyOff.applyQuaternion(_flyQ);
    }
    if (pitch !== 0) {
      cam.getWorldDirection(_flyFwd);
      _flyRight.crossVectors(_flyFwd, WORLD_UP).normalize();
      _flyQ.setFromAxisAngle(_flyRight, pitch * rotSpeed * dt);
      _flyOff.applyQuaternion(_flyQ);
    }
    const r = _flyOff.length();
    if (r > 1e-6) {
      const polar = Math.acos(THREE.MathUtils.clamp(_flyOff.y / r, -1, 1));
      const clamped = THREE.MathUtils.clamp(polar, 0.12, Math.PI * 0.52);
      if (clamped !== polar) {
        const horiz = Math.max(r * Math.sin(polar), 1e-6);
        const s = (r * Math.sin(clamped)) / horiz;
        _flyOff.x *= s;
        _flyOff.z *= s;
        _flyOff.y = r * Math.cos(clamped);
      }
    }
    cam.position.copy(target).add(_flyOff);
  }
}

// ---------------------------------------------------------------------------
// First-person roam （第一人称漫游）: the editor camera walks at eye
// height. WASD moves on the ground plane along the view yaw, A/D
// strafes, Shift runs, C crouches and Z goes prone (the character's
// pose follows the keys), and MOVING the mouse turns the head
// (roamYaw / roamPitch, fed by pointer-lock mouse movement —
// game-style, no press-and-drag; touch keeps a one-finger drag).
// There is no zoom and no manual raise / lower while roaming. The eye follows
// the ground: a downward raycast finds the highest standable surface
// under the walker (element tops facing up, at or below eye level),
// so stairs, platforms and rooftops are genuinely stood on; the
// stage floor (y=0) is the fallback. Walls are not collided with —
// this is a previs walkthrough, not a game — but floors are honest.

const ROAM_EYE_M = 1.6;

/** Game-style mouse-look (owner 2026-11-18, replacing drag-look):
    entering roam asks the browser to pointer-lock the stage canvas
    — the cursor disappears and every mouse movement turns the view,
    with no button held. The request can be refused (on the owner's
    real machine the host frame does refuse it, and Chrome's
    post-Esc cooldown can too): the rejection is swallowed on
    purpose, because the fallback still honours move-to-look — App
    hides the OS cursor over the whole desk via CSS, the mousemove
    handler reads movementX/Y directly, and the edge-push in
    applyRoam keeps the view turning when the free cursor is
    parked against the stage's edge, so the look never stalls.
    A canvas press while roaming re-asks for the lock, and the
    placement press that starts roam asks from inside the gesture
    itself. */
function requestRoamPointerLock(el: HTMLElement): void {
  if (document.pointerLockElement === el) return;
  try {
    const r = el.requestPointerLock() as unknown as
      | Promise<void>
      | undefined;
    if (r && typeof r.catch === "function") r.catch(() => {});
  } catch {
    /* Lock unavailable — the movementX fallback still applies. */
  }
}

/** Release the pointer lock if this element holds it (Alt summoning
    the cursor, or roam ending by button / key). */
function releaseRoamPointerLock(el: HTMLElement): void {
  if (document.pointerLockElement === el) document.exitPointerLock();
}

const _roamRay = new THREE.Raycaster();
const _roamDir = new THREE.Vector3();
const _roamOrigin = new THREE.Vector3();
const ROAM_SKIP_KINDS = new Set(["mannequin", "lamp", "window"]);

/** Highest standable surface under (x, z) as seen from `eyeY`: the top
    of any element whose up-facing surface sits at or below eye level
    (+ a small step allowance). 0 when nothing is underfoot. */
function roamGroundY(rt: Rt, doc: SceneDoc, x: number, z: number, eyeY: number): number {
  _roamOrigin.set(x, eyeY + 0.6, z);
  _roamRay.set(_roamOrigin, _roamDir.set(0, -1, 0));
  _roamRay.far = eyeY + 0.6 + 0.01;
  const hits = _roamRay.intersectObjects([...rt.objects.values()], true);
  let best = 0;
  for (const h of hits) {
    if (h.point.y > eyeY + 0.55) continue;
    if (h.point.y <= best) continue;
    const id = h.object.userData.elementId as string | undefined;
    if (!id) continue;
    const el = doc.elements.find((e) => e.id === id);
    if (!el || !el.visible || ROAM_SKIP_KINDS.has(el.kind)) continue;
    const root = rt.objects.get(id);
    if (!root || !root.visible) continue;
    // Only stand on up-facing surfaces, not wall sides.
    if (h.face) {
      const ny = h.face.normal.clone().transformDirection(h.object.matrixWorld).y;
      if (ny < 0.5) continue;
    }
    best = h.point.y;
  }
  return Math.round(best * 100) / 100;
}

const _roamFwd = new THREE.Vector3();
const _roamRight = new THREE.Vector3();
const _roamMove = new THREE.Vector3();
const _roamLook = new THREE.Vector3();

function applyRoam(rt: Rt, dt: number, doc: SceneDoc, p: StageProps) {
  const person = p.roamPerson;
  const keys = rt.keys;
  const cam = rt.editorCam;
  // The walker anchor: movement and ground follow live on this point,
  // so first and third person walk exactly the same — only the render
  // camera's placement differs (at the anchor, or trailing behind it).
  const w = rt.roamWalker ?? (rt.roamWalker = cam.position.clone());
  const boost = keys.has("ShiftLeft") || keys.has("ShiftRight");

  // --- jump take-off (owner 2026-11-18): a queued Space press (or
  // the touch 跳跃 button) takes off when grounded — roamVelY is
  // only ever non-zero while airborne, so it doubles as the
  // grounded check. Taking off stands the walker up first: nobody
  // jumps out of a crouch or a prone crawl.
  if (rt.roamJumpQueued) {
    rt.roamJumpQueued = false;
    if (rt.roamVelY === 0) {
      rt.roamPosture = "stand";
      rt.roamVelY = 4.6;
    }
  }

  // --- posture (owner 2026-11-18): Z 趴下 / C 蹲下 (toggled in the
  // roam key handler; the touch HUD buttons call the same toggle).
  // There is NO manual lift any more — Q / E / X do nothing while
  // roaming and C belongs to the crouch. The posture sets the eye
  // height over the floor and the move speed: crouched is low and
  // slow, prone is on the floor and crawls; running (Shift) exists
  // only standing up.
  const posture = rt.roamPosture;
  const eyeNow =
    posture === "prone"
      ? rt.roamEyeM * 0.22
      : posture === "crouch"
        ? rt.roamEyeM * 0.62
        : rt.roamEyeM;
  const speed =
    posture === "prone" ? 0.8 : posture === "crouch" ? 1.35 : 2.6 * (boost ? 2.1 : 1);

  // --- edge-push mouse-look (owner 2026-11-18, real-device fix):
  // on the owner's machine the host frame refuses the pointer lock,
  // so the OS cursor stays free — it runs to the screen edge, the
  // movement deltas die there, and the view used to stall mid-turn
  // (「鼠标跑旁边去了，然后就不动了」). While the cursor is parked in
  // the stage's edge band the view now keeps turning, faster the
  // deeper into the band it sits; pulling back toward the middle
  // stops the turn. Locked roam never reaches this (roamLocked),
  // an Alt-summoned cursor turns nothing, and touch has its own
  // drag-look (roamMouse only ever holds mouse positions).
  if (!rt.roamLocked && !rt.roamAltUnlock && rt.roamMouse) {
    const rect = rt.renderer.domElement.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const band = 36;
      const step = Math.min(dt, 0.05);
      const mx = rt.roamMouse.x;
      const my = rt.roamMouse.y;
      const depthL = THREE.MathUtils.clamp((band - (mx - rect.left)) / band, 0, 1);
      const depthR = THREE.MathUtils.clamp((band - (rect.right - mx)) / band, 0, 1);
      const depthT = THREE.MathUtils.clamp((band - (my - rect.top)) / band, 0, 1);
      const depthB = THREE.MathUtils.clamp((band - (rect.bottom - my)) / band, 0, 1);
      // Signs match the mousemove deltas: pushing the right edge
      // turns right (yaw decreases), pushing the top edge looks up
      // (pitch increases).
      rt.roamYaw += (depthL - depthR) * 1.9 * step;
      rt.roamPitch = THREE.MathUtils.clamp(
        rt.roamPitch + (depthT - depthB) * 1.3 * step,
        -1.35,
        1.35,
      );
    }
  }

  // --- ground-plane movement along the view yaw
  _roamFwd.set(-Math.sin(rt.roamYaw), 0, -Math.cos(rt.roamYaw));
  _roamRight.set(Math.cos(rt.roamYaw), 0, -Math.sin(rt.roamYaw));
  _roamMove.set(0, 0, 0);
  if (keys.has("KeyW") || rt.roamTouchDir > 0) _roamMove.add(_roamFwd);
  if (keys.has("KeyS") || rt.roamTouchDir < 0) _roamMove.sub(_roamFwd);
  if (keys.has("KeyD")) _roamMove.add(_roamRight);
  if (keys.has("KeyA")) _roamMove.sub(_roamRight);
  let moving = false;
  if (_roamMove.lengthSq() > 0) {
    moving = true;
    _roamMove.normalize().multiplyScalar(speed * dt);
    w.x = THREE.MathUtils.clamp(w.x + _roamMove.x, -24, 24);
    w.z = THREE.MathUtils.clamp(w.z + _roamMove.z, -24, 24);
  }

  // --- ground follow: the eye rides at the posture's height over
  // the floor under the walker (stairs / platforms / roofs are
  // stepped onto via the downward raycast in roamGroundY). While
  // airborne (a jump, or walking off a ledge) gravity integrates
  // the eye instead, until it lands back on the floor height.
  rt.roamFloorY = roamGroundY(rt, doc, w.x, w.z, w.y);
  const targetEye = rt.roamFloorY + eyeNow;
  if (rt.roamVelY !== 0 || w.y > targetEye + 0.001) {
    rt.roamVelY -= 12.5 * dt;
    w.y += rt.roamVelY * dt;
    if (w.y <= targetEye) {
      w.y = targetEye;
      rt.roamVelY = 0;
    }
  } else {
    const settle = 1 - Math.exp(-dt * 9);
    w.y += (targetEye - w.y) * settle;
  }
  if (w.y < 0.3) w.y = 0.3;

  // --- view direction from yaw / pitch, then compose the camera:
  // first person sits at the anchor; third person trails behind and
  // above it, looking past the walker in the walk direction.
  const cp = Math.cos(rt.roamPitch);
  _roamDir.set(-Math.sin(rt.roamYaw) * cp, Math.sin(rt.roamPitch), -Math.cos(rt.roamYaw) * cp);
  if (person === "third") {
    cam.position.copy(w).addScaledVector(_roamDir, -3.4);
    // The trailing camera rides lower for a crouched / prone walker,
    // so the body stays framed instead of sinking out of the bottom.
    cam.position.y += posture === "prone" ? 0.45 : posture === "crouch" ? 0.6 : 0.85;
    if (cam.position.y < 0.35) cam.position.y = 0.35;
    _roamLook.copy(w).addScaledVector(_roamDir, 2.0);
  } else {
    cam.position.copy(w);
    _roamLook.copy(w).add(_roamDir);
  }
  cam.up.set(0, 1, 0);
  cam.lookAt(_roamLook);
  // Keep the orbit target ahead of the look point so leaving roam (or
  // a stray controls.update elsewhere) never snaps the view around.
  rt.controls.target.copy(_roamLook).addScaledVector(_roamDir, 4);

  // --- the roam character's body (owner 2026-11-18): the picked
  // mannequin stands at the walker's feet, faces the view direction,
  // and its action follows the keys — it visibly walks (W) or runs
  // (W+Shift) while moving, crouches on C (squat pose, a low shuffle
  // while moving) and goes prone on Z (face-down, crawling while
  // moving). Third person watches it go; first person hides the body
  // so the head never blocks the eye. applyFrame ran earlier this
  // tick and posed it from the doc; this override is the last word
  // each frame.
  if (p.roamCharId) {
    const obj = rt.objects.get(p.roamCharId);
    const rig = rt.rigs.get(p.roamCharId);
    const el = doc.elements.find((e) => e.id === p.roamCharId);
    if (obj && rig && el) {
      const running = moving && boost && posture === "stand";
      let posed: { rootY: number; rootPitchDeg: number };
      if (posture === "prone") {
        // Crawl: the prone pose with a small slow gait paddling the
        // limbs (cycle 1.6 s, amplitude 0.45).
        if (moving) rt.roamGaitPhase += (dt * Math.PI * 2) / 1.6;
        posed = applyPose(rig, "prone", undefined, moving ? rt.roamGaitPhase : null, null, 0.45);
      } else if (posture === "crouch") {
        // Crouch-walk: the squat pose with a reduced gait overlay
        // (cycle 1.3 s, amplitude 0.5).
        if (moving) rt.roamGaitPhase += (dt * Math.PI * 2) / 1.3;
        posed = applyPose(rig, "squat", undefined, moving ? rt.roamGaitPhase : null, null, 0.5);
      } else if (moving) {
        // Walk cycle 1.1 s, run cycle 0.7 s (mannequin.ts gait data).
        rt.roamGaitPhase += (dt * Math.PI * 2) / (running ? 0.7 : 1.1);
        posed = applyPose(rig, running ? "run" : "walk", undefined, rt.roamGaitPhase, null, 1, running ? "run" : null);
      } else {
        posed = applyPose(rig, "stand", undefined, null, null);
      }
      const s = (el.heightM ?? 1.75) / 1.75;
      obj.position.set(w.x, w.y - eyeNow + posed.rootY * s, w.z);
      obj.rotation.set(posed.rootPitchDeg * (Math.PI / 180), rt.roamYaw + Math.PI, 0);
      const showBody = person === "third";
      obj.visible = showBody;
      const label = rt.labels.get(p.roamCharId);
      if (label) {
        label.visible = showBody;
        // The name rides over the body's highest point: full height
        // standing, squat-lowered crouched, just off the floor prone.
        const hM = el.heightM ?? 1.75;
        const topM =
          posture === "prone" ? 0.42 * s : posture === "crouch" ? hM + posed.rootY * s : hM;
        label.position.set(w.x, rt.roamFloorY + topM + 0.3, w.z);
      }
    }
  }

  // --- interact hint: the nearest openable （窗户） in reach gets an
  // "F …" prompt in App's roam HUD (sent only when it changes).
  const nearId = nearestOpenable(rt, doc);
  const nearEl = nearId ? doc.elements.find((e) => e.id === nearId) : undefined;
  const hint = nearEl ? (nearEl.open ? `F 关${nearEl.kind === "window" ? "窗" : "门"}` : `F 开${nearEl.kind === "window" ? "窗" : "门"}`) : null;
  if (hint !== rt.roamHintSent) {
    rt.roamHintSent = hint;
    p.onRoamInteractHint(hint);
  }
}

/** Nearest openable element （窗户） within reach of the walker
    (2.6 m on the ground plane), or null. Shared by the F key and the
    HUD hint so the prompt always matches what F would toggle. */
function nearestOpenable(rt: Rt, doc: SceneDoc): string | null {
  const w = rt.roamWalker;
  if (!w) return null;
  let best: string | null = null;
  let bestD = 2.6;
  for (const el of doc.elements) {
    if (el.kind !== "window" || !el.visible) continue;
    const d = Math.hypot(el.position.x - w.x, el.position.z - w.z);
    if (d < bestD) {
      bestD = d;
      best = el.id;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Display modes （实体 / 半透 / 全灰）, updream-style: solid keeps each
// material's own color/opacity; translucent forces 45% opacity; gray
// flattens every element material to one gray. Base values are captured
// per material on first touch so switching back restores them exactly
// (the window glass keeps its own transparency, the lamp bulb its color).

function applyDisplayMode(rt: Rt, mode: DisplayMode, doc: SceneDoc) {
  for (const [id, obj] of rt.objects) {
    const elOpacity = doc.elements.find((e) => e.id === id)?.opacity ?? 1;
    obj.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        const mat = m as THREE.MeshStandardMaterial;
        if (!mat || !("color" in mat)) continue;
        const ud = mat.userData as {
          dmBase?: number; dmOpacity?: number; dmTransparent?: boolean;
        };
        if (ud.dmBase === undefined) {
          ud.dmBase = mat.color.getHex();
          ud.dmOpacity = mat.opacity;
          ud.dmTransparent = mat.transparent;
        }
        if (mode === "translucent") {
          mat.color.setHex(ud.dmBase);
          mat.opacity = 0.45 * elOpacity;
          mat.transparent = true;
        } else if (mode === "gray") {
          mat.color.setHex(0x8b8e93);
          mat.opacity = (ud.dmOpacity ?? 1) * elOpacity;
          mat.transparent = elOpacity < 1 ? true : (ud.dmTransparent ?? false);
        } else {
          mat.color.setHex(ud.dmBase);
          mat.opacity = (ud.dmOpacity ?? 1) * elOpacity;
          mat.transparent = elOpacity < 1 ? true : (ud.dmTransparent ?? false);
        }
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Quad view: perspective / top / front / right rendered into one canvas
// with scissored viewports (WebGL viewport origin is bottom-left, so the
// top row sits at y = h/2). Look-only: picking is disabled in this mode.

function renderQuad(rt: Rt) {
  const { renderer, scene } = rt;
  const size = renderer.getSize(new THREE.Vector2());
  const w = size.x;
  const h = size.y;
  if (w < 4 || h < 4) return;
  const cx = 0;
  const cz = -0.6;
  rt.topCam.position.set(cx, 16, cz + 0.01);
  rt.topCam.lookAt(cx, 0, cz);
  rt.frontCam.position.set(cx, 1.5, cz + 15);
  rt.frontCam.lookAt(cx, 1.1, cz);
  rt.rightCam.position.set(cx + 15, 1.5, cz);
  rt.rightCam.lookAt(cx, 1.1, cz);
  const views: { x: number; y: number; cam: THREE.PerspectiveCamera }[] = [
    { x: 0, y: h / 2, cam: rt.editorCam },
    { x: w / 2, y: h / 2, cam: rt.topCam },
    { x: 0, y: 0, cam: rt.frontCam },
    { x: w / 2, y: 0, cam: rt.rightCam },
  ];
  renderer.setScissorTest(true);
  for (const v of views) {
    v.cam.aspect = w / h;
    v.cam.updateProjectionMatrix();
    renderer.setViewport(v.x, v.y, w / 2, h / 2);
    renderer.setScissor(v.x, v.y, w / 2, h / 2);
    renderer.render(scene, v.cam);
  }
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, w, h);
  rt.editorCam.aspect = w / h;
  rt.editorCam.updateProjectionMatrix();
}

// ---------------------------------------------------------------------------
// Camera picture-in-picture （机位小窗） and split preview （分屏预览）.
// The PiP rect mirrors the DOM overlay in App: top-right, inset from the
// right edge by the right sheet's dock width + 10px — when the right
// panel opens, the PiP slides left with it and is never covered; when it
// closes, the PiP returns to the top-right corner. The rect's shape is
// the document's frame aspect (16:9 or 9:16), never a fixed 16:9: for
// landscape, width min(25%, 300px, 52% of the canvas height); for
// portrait, width min(20%, 190px, 18% of the canvas height). The window
// is deliberately small and its height caps keep its bottom edge — and
// the 「分屏预览」 button on it — clear of the vertically centered
// create-shortcuts rail （模型/机位/人物） on the right edge, which the
// old taller window overlapped. WebGL viewports are bottom-left origin,
// so the rect's y is flipped.

function pipRect(w: number, h: number, dockRight: number, aspect: number): { x: number; y: number; w: number; h: number } {
  const pw = aspect < 1 ? Math.min(w * 0.2, 190, h * 0.18) : Math.min(w * 0.25, 300, h * 0.52);
  const ph = pw / aspect;
  const margin = 10;
  return { x: w - pw - margin - dockRight, y: h - ph - margin, w: pw, h: ph };
}

/**
 * Camera view （机位视角）: the shot camera renders at the document's
 * frame aspect, letterboxed into the center of the canvas — switching
 * to 9:16 visibly narrows the picture with black bars on both sides
 * instead of leaving the full-width 16:9 image untouched.
 */
function renderCameraFramed(rt: Rt, doc: SceneDoc) {
  const { renderer, scene } = rt;
  const size = renderer.getSize(new THREE.Vector2());
  const w = size.x;
  const h = size.y;
  if (w < 4 || h < 4) return;
  const a = docAspectRatio(doc);
  const rect = fitAspectRect(w, h, a);
  rt.shotCam.aspect = a;
  rt.shotCam.updateProjectionMatrix();
  // Clear the whole canvas first so the bars are clean black, then draw
  // the framed picture into the centered rect only.
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, w, h);
  renderer.clear();
  renderer.setScissorTest(true);
  renderer.setViewport(rect.x, rect.y, rect.w, rect.h);
  renderer.setScissor(rect.x, rect.y, rect.w, rect.h);
  renderer.render(scene, rt.shotCam);
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, w, h);
}

/** Aim the shot camera at the PiP/split source for this frame. */
function aimPipCamera(
  rt: Rt,
  doc: SceneDoc,
  ev: ReturnType<typeof evaluate>,
  p: StageProps,
  aspect: number,
) {
  if (p.viewMode === "camera") return; // shotCam already driven by the frame
  const sel = doc.shots.find((s) => s.id === p.selectedShotId) ?? doc.shots[0];
  // 「机位」 mode shows the selected shot's camera — evaluated at the
  // playhead, not frozen on the shot's start pose: while the playhead
  // travels through the shot, the little window rides the camera move
  // (start → keyframes → end) in real time; outside the shot it rests
  // on the nearest end of that travel (owner 2026-11-18: 机位在动时
  // 小窗要跟着当前机位实时变化）. 「分镜编排」 mode follows the
  // timeline's active shot, which is exactly ev.camera.
  // PLAYBACK always follows the timeline, whatever the PiP source
  // (owner 2026-11-18: 「很多个机位，播放的时候，右上角只动了
  // 一个分镜」): with several shots on the timeline, a playing
  // preview pinned to the SELECTED shot only ever moves while the
  // playhead crosses that one shot and sits frozen at its nearest
  // end for every other shot — the preview (and the exported video,
  // which records exactly this picture while playing) must instead
  // cut from shot to shot with the playhead, each shot through its
  // own camera. The selected-shot pinning applies only while paused
  // / editing, where it is the point of 「机位」 mode.
  let cam = ev.camera;
  if (p.pipSource === "shot" && sel && !p.playing) {
    if (ev.shot && ev.shot.id === sel.id) {
      cam = ev.camera;
    } else {
      const local = Math.min(Math.max(rt.time - sel.startSec, 0), sel.durationSec);
      cam = evaluateShotCamera(doc, sel, local);
    }
  }
  // A camera drag in flight (gizmo handles, or the camera body they are
  // attached to): the document still holds the pre-drag camera — the
  // commit lands on release — so aim the PiP at the live drag state
  // instead, and the little window tracks the drag frame by frame
  // rather than jumping when the mouse is released. Only when the drag
  // targets the shot this PiP is showing.
  if (rt.camLive && rt.camDrag) {
    const sourceShotId = p.pipSource === "shot" && !p.playing ? sel?.id : ev.shot?.id;
    if (sourceShotId && rt.camDrag.shotId === sourceShotId) cam = rt.camLive;
  }
  rt.shotCam.position.set(cam.position.x, cam.position.y, cam.position.z);
  rt.shotCam.fov = cam.fov;
  rt.shotCam.aspect = aspect;
  rt.shotCam.updateProjectionMatrix();
  rt.shotCam.lookAt(cam.target.x, cam.target.y, cam.target.z);
}

function renderPip(rt: Rt, doc: SceneDoc, ev: ReturnType<typeof evaluate>, p: StageProps) {
  const { renderer, scene } = rt;
  const size = renderer.getSize(new THREE.Vector2());
  const w = size.x;
  const h = size.y;
  if (w < 200 || h < 160) return;
  const rect = pipRect(w, h, p.pipDockRight, docAspectRatio(doc));
  aimPipCamera(rt, doc, ev, p, rect.w / rect.h);
  const frustumWas = rt.frustum.visible;
  rt.frustum.visible = false;
  // The gizmo helper must not leak into the camera's own picture (when
  // it is attached to the camera itself it would fill the PiP frame).
  const gizmoHelper = rt.gizmo.getHelper();
  const gizmoWas = gizmoHelper.visible;
  gizmoHelper.visible = false;
  renderer.setScissorTest(true);
  renderer.setViewport(rect.x, rect.y, rect.w, rect.h);
  renderer.setScissor(rect.x, rect.y, rect.w, rect.h);
  renderer.render(scene, rt.shotCam);
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, w, h);
  rt.frustum.visible = frustumWas;
  gizmoHelper.visible = gizmoWas;
  rt.shotCam.aspect = w / h;
  rt.shotCam.updateProjectionMatrix();
}

/**
 * Export frame （导出视频的每一帧）: the camera picture — aimed by
 * the exact PiP rule, so the exported video IS the top-right preview's
 * picture — rendered into the export render target with the frustum,
 * the gizmo and every trajectory line/point hidden, then copied
 * (Y-flipped) into the 2D export canvas that DeskApp records. The
 * main viewport is untouched (render target, not the canvas), and
 * every hidden overlay is restored before returning.
 */
function renderExportFrame(rt: Rt, doc: SceneDoc, ev: ReturnType<typeof evaluate>, p: StageProps) {
  const target = rt.exportTarget;
  const canvas = rt.exportCanvas;
  const g = rt.exportCtx;
  if (!target || !canvas || !g) return;
  const { renderer, scene } = rt;
  const W = target.width;
  const H = target.height;
  aimPipCamera(rt, doc, ev, p, docAspectRatio(doc));
  const frustumWas = rt.frustum.visible;
  rt.frustum.visible = false;
  const gizmoHelper = rt.gizmo.getHelper();
  const gizmoWas = gizmoHelper.visible;
  gizmoHelper.visible = false;
  const pathWas = rt.pathGroup.visible;
  rt.pathGroup.visible = false;
  const prevTarget = renderer.getRenderTarget();
  try {
    renderer.setRenderTarget(target);
    renderer.render(scene, rt.shotCam);
    if (!rt.exportBuf || rt.exportBuf.length !== W * H * 4) {
      rt.exportBuf = new Uint8Array(W * H * 4);
      rt.exportImg = g.createImageData(W, H);
    }
    const buf = rt.exportBuf;
    const img = rt.exportImg;
    if (!img) return;
    renderer.readRenderTargetPixels(target, 0, 0, W, H, buf);
    // WebGL rows are bottom-up; flip into the 2D canvas top-down.
    const rowBytes = W * 4;
    for (let y = 0; y < H; y++) {
      img.data.set(buf.subarray((H - 1 - y) * rowBytes, (H - y) * rowBytes), y * rowBytes);
    }
    g.putImageData(img, 0, 0);
  } catch {
    /* a failed export frame skips this frame; recording continues */
  } finally {
    renderer.setRenderTarget(prevTarget);
    rt.frustum.visible = frustumWas;
    gizmoHelper.visible = gizmoWas;
    rt.pathGroup.visible = pathWas;
  }
}

function renderSplit(rt: Rt, doc: SceneDoc, ev: ReturnType<typeof evaluate>, p: StageProps) {
  const { renderer, scene } = rt;
  const size = renderer.getSize(new THREE.Vector2());
  const w = size.x;
  const h = size.y;
  if (w < 8 || h < 8) return;
  const half = Math.floor(w / 2);
  const a = docAspectRatio(doc);
  aimPipCamera(rt, doc, ev, p, a);
  renderer.setScissorTest(true);
  // left: director view
  rt.editorCam.aspect = half / h;
  rt.editorCam.updateProjectionMatrix();
  renderer.setViewport(0, 0, half, h);
  renderer.setScissor(0, 0, half, h);
  renderer.render(scene, rt.editorCam);
  // right: camera view at the document's frame aspect, letterboxed
  // inside the right half (without the frustum helper inside its own
  // view) — a 9:16 split shows the tall frame centered in the half.
  const frustumWas = rt.frustum.visible;
  rt.frustum.visible = false;
  const gizmoHelper = rt.gizmo.getHelper();
  const gizmoWas = gizmoHelper.visible;
  gizmoHelper.visible = false;
  renderer.setViewport(half, 0, w - half, h);
  renderer.setScissor(half, 0, w - half, h);
  renderer.clear();
  const fit = fitAspectRect(w - half, h, a);
  renderer.setViewport(half + fit.x, fit.y, fit.w, fit.h);
  renderer.setScissor(half + fit.x, fit.y, fit.w, fit.h);
  renderer.render(scene, rt.shotCam);
  rt.frustum.visible = frustumWas;
  gizmoHelper.visible = gizmoWas;
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, w, h);
  rt.editorCam.aspect = w / h;
  rt.editorCam.updateProjectionMatrix();
  rt.shotCam.aspect = p.viewMode === "camera" ? a : w / h;
  rt.shotCam.updateProjectionMatrix();
}

function syncObjects(rt: Rt, doc: SceneDoc) {
  const sig = doc.elements
    .map((e) => `${e.id}:${e.kind}:${e.name}:${e.color}:${e.heightM ?? ""}:${e.scale.x},${e.scale.y},${e.scale.z}:${e.visible}:${e.opacity ?? 1}:${e.kind === "mannequin" ? bodyTypeOf(e) : ""}`)
    .join("|");
  if (sig === rt.signature) return;
  rt.signature = sig;
  const keep = new Set(doc.elements.map((e) => e.id));
  for (const [id, obj] of [...rt.objects]) {
    if (!keep.has(id)) {
      rt.scene.remove(obj);
      rt.objects.delete(id);
      rt.rigs.delete(id);
      rt.rigBody.delete(id);
      const label = rt.labels.get(id);
      if (label) {
        rt.scene.remove(label);
        (label.material as THREE.SpriteMaterial).map?.dispose();
        label.material.dispose();
        rt.labels.delete(id);
        rt.labelNames.delete(id);
      }
    }
  }
  for (const el of doc.elements) {
    // A mannequin whose body type changed （属性面板切换男女体型） is
    // rebuilt in place: drop the old rig so the build below re-creates
    // it with the other body's proportions.
    if (
      el.kind === "mannequin" &&
      rt.objects.has(el.id) &&
      rt.rigBody.get(el.id) !== bodyTypeOf(el)
    ) {
      const old = rt.objects.get(el.id);
      if (old) rt.scene.remove(old);
      rt.objects.delete(el.id);
      rt.rigs.delete(el.id);
      rt.rigBody.delete(el.id);
    }
    if (rt.objects.has(el.id)) continue;
    let obj: THREE.Object3D;
    if (el.kind === "mannequin") {
      const bt = bodyTypeOf(el);
      const rig = buildMannequin(el.color, el.heightM ?? 1.75, bt);
      rig.group.rotation.order = "YXZ";
      rt.rigs.set(el.id, rig);
      rt.rigBody.set(el.id, bt);
      obj = rig.group;
    } else {
      obj = buildProp(el.kind, el.color);
    }
    obj.userData.elementId = el.id;
    obj.traverse((o) => { o.userData.elementId = el.id; });
    rt.objects.set(el.id, obj);
    rt.scene.add(obj);
  }
  // Name labels for mannequins (Jimeng shows the name above the head).
  for (const el of doc.elements) {
    if (el.kind !== "mannequin") continue;
    if (rt.labelNames.get(el.id) === el.name && rt.labels.has(el.id)) continue;
    rt.labelNames.set(el.id, el.name);
    let sprite = rt.labels.get(el.id);
    if (!sprite) {
      sprite = new THREE.Sprite(
        new THREE.SpriteMaterial({ transparent: true, depthWrite: false }),
      );
      sprite.scale.set(1.5, 0.375, 1);
      sprite.renderOrder = 10;
      rt.labels.set(el.id, sprite);
      rt.scene.add(sprite);
    }
    const mat = sprite.material as THREE.SpriteMaterial;
    mat.map?.dispose();
    mat.map = makeLabelTexture(el.name);
    mat.needsUpdate = true;
  }
}

/** Canvas-texture name label (white text, soft dark outline). */
function makeLabelTexture(name: string): THREE.Texture {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 64;
  const g = c.getContext("2d")!;
  g.font = "600 30px 'PingFang SC', 'Microsoft YaHei', sans-serif";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.shadowColor = "rgba(6,10,16,0.9)";
  g.shadowBlur = 7;
  g.fillStyle = "#f2f0e6";
  g.fillText(name, 128, 32);
  g.shadowBlur = 3;
  g.fillText(name, 128, 32);
  const tex = new THREE.CanvasTexture(c);
  tex.anisotropy = 4;
  return tex;
}

function applyFrame(
  rt: Rt,
  doc: SceneDoc,
  ev: ReturnType<typeof evaluate>,
  p: StageProps,
) {
  for (const el of doc.elements) {
    const obj = rt.objects.get(el.id);
    const state = ev.elements.get(el.id);
    if (!obj || !state) continue;
    obj.visible = el.visible;
    // Openable window: swing the sash hinge toward the element's
    // `open` state (roam F interact toggles it in the doc).
    if (el.kind === "window") {
      const hinge = (obj.userData as { hinge?: THREE.Group }).hinge;
      if (hinge) {
        const target = el.open ? -1.85 : 0;
        const cur = rt.winAngles.get(el.id) ?? hinge.rotation.y;
        const next = cur + (target - cur) * 0.22;
        hinge.rotation.y = next;
        rt.winAngles.set(el.id, next);
      }
    }
    // While the gizmo drags this element, its transform belongs to the
    // gizmo; the evaluated frame must not fight it.
    if (rt.gizmoDragId === el.id) continue;
    if (rt.draggingId !== el.id) {
      obj.position.set(state.position.x, state.position.y, state.position.z);
    }
    const rig = rt.rigs.get(el.id);
    const rotYDeg = state.rotationDeg.y;
    if (rig) {
      // A procedural in-place action （招手 / 跳跃 / 推门 …) or a
      // user-generated custom action replaces the pose wholesale with
      // its sampled frame for this instant.
      const dynSample = state.dynAction
        ? sampleClipAction(state.dynAction, state.dynPhase) ??
          sampleCustomAction(doc.customActions?.[state.dynAction], state.dynPhase)
        : null;
      const pose = applyPose(
        rig,
        dynSample ? "stand" : state.poseId,
        dynSample ? dynSample.joints : el.joints,
        state.gaitPhase,
        state.wavePhase,
        state.gaitAmp,
        state.actionId,
      );
      const s = (el.heightM ?? 1.75) / 1.75;
      // A frame-sampled dynamic pose carries its own root offset.
      const rootY = state.rootY ?? dynSample?.rootY ?? pose.rootY;
      rt.rigYOffset.set(el.id, rootY * s);
      obj.position.y = state.position.y + rootY * s;
      obj.rotation.set(
        (pose.rootPitchDeg + state.rotationDeg.x) * (Math.PI / 180),
        rotYDeg * (Math.PI / 180),
        state.rotationDeg.z * (Math.PI / 180),
      );
      // el.scale.x/z act as body slimness for character presets
      // （纤瘦）; height stays driven by heightM.
      obj.scale.set(s * el.scale.x, s, s * el.scale.z);
    } else {
      obj.rotation.set(
        state.rotationDeg.x * (Math.PI / 180),
        rotYDeg * (Math.PI / 180),
        state.rotationDeg.z * (Math.PI / 180),
      );
      obj.scale.set(el.scale.x, el.scale.y, el.scale.z);
    }
  }

  // shot camera
  if (p.viewMode === "camera") {
    if (!rt.camInteracting) {
      rt.shotCam.position.set(ev.camera.position.x, ev.camera.position.y, ev.camera.position.z);
      rt.shotCam.fov = ev.camera.fov;
      rt.shotCam.updateProjectionMatrix();
      rt.controls.target.set(ev.camera.target.x, ev.camera.target.y, ev.camera.target.z);
    }
    rt.shotCam.lookAt(rt.controls.target);
    rt.frustum.visible = false;
  } else {
    // While a camera gizmo drag is live, the frustum follows the proxy.
    const camSrc = rt.camLive ?? ev.camera;
    // No shot yet (blank stage): no camera exists, so no frustum / camera
    // body is drawn at all.
    rt.frustum.visible = !!ev.shot && !p.hiddenCams.has(ev.shot.id);
    const camPos = new THREE.Vector3(camSrc.position.x, camSrc.position.y, camSrc.position.z);
    const target = new THREE.Vector3(camSrc.target.x, camSrc.target.y, camSrc.target.z);
    rt.camBody.position.copy(camPos);
    rt.camBody.lookAt(target);
    // frustum corners at the target plane — the frustum's width follows
    // the document's frame aspect, so a 9:16 shot draws a tall frustum.
    const dist = camPos.distanceTo(target);
    const half = Math.tan((camSrc.fov * Math.PI) / 360) * dist;
    const aspect = docAspectRatio(doc);
    const fwd = target.clone().sub(camPos).normalize();
    const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();
    const up = new THREE.Vector3().crossVectors(right, fwd).normalize();
    const corners = [
      target.clone().addScaledVector(right, -half * aspect).addScaledVector(up, half),
      target.clone().addScaledVector(right, half * aspect).addScaledVector(up, half),
      target.clone().addScaledVector(right, half * aspect).addScaledVector(up, -half),
      target.clone().addScaledVector(right, -half * aspect).addScaledVector(up, -half),
    ];
    const arr = (rt.frustumLines.geometry.getAttribute("position") as THREE.BufferAttribute).array as Float32Array;
    let k = 0;
    const put = (a: THREE.Vector3, b: THREE.Vector3) => {
      arr[k++] = a.x; arr[k++] = a.y; arr[k++] = a.z;
      arr[k++] = b.x; arr[k++] = b.y; arr[k++] = b.z;
    };
    for (let i = 0; i < 4; i++) put(camPos, corners[i]!);
    for (let i = 0; i < 4; i++) put(corners[i]!, corners[(i + 1) % 4]!);
    put(camPos, target);
    (rt.frustumLines.geometry.getAttribute("position") as THREE.BufferAttribute).needsUpdate = true;
  }

  // name labels above mannequin heads
  for (const el of doc.elements) {
    const label = rt.labels.get(el.id);
    if (!label) continue;
    const obj = rt.objects.get(el.id);
    const show = p.labelsOn && el.visible && !!obj && obj.visible && p.viewMode === "director";
    label.visible = show;
    if (show && obj) {
      label.position.set(obj.position.x, obj.position.y + (el.heightM ?? 1.75) + 0.32, obj.position.z);
    }
  }

  // selection ring + outline box (lines only — the selected element's
  // materials are never tinted)
  const selId = p.selectedElementId;
  const selObj = selId ? rt.objects.get(selId) : null;
  if (selObj && selId) {
    rt.ring.visible = true;
    rt.ring.position.set(selObj.position.x, 0.02, selObj.position.z);
    const el = doc.elements.find((e) => e.id === selId);
    const r = el?.kind === "mannequin" ? 0.42 : Math.max(el?.scale.x ?? 1, el?.scale.z ?? 1) * 0.72 + 0.15;
    rt.ring.scale.setScalar(r / 0.42);
    const box = new THREE.Box3().setFromObject(selObj);
    if (!box.isEmpty()) {
      const center = box.getCenter(new THREE.Vector3());
      const size = box.getSize(new THREE.Vector3());
      rt.selBox.position.copy(center);
      rt.selBox.scale.set(size.x + 0.07, size.y + 0.07, size.z + 0.07);
      rt.selBox.visible = true;
    } else {
      rt.selBox.visible = false;
    }
  } else {
    rt.ring.visible = false;
    rt.selBox.visible = false;
  }
}

// ---------------------------------------------------------------------------
// Drawn paths overlay: the selected shot's clip waypoint paths, its
// trajectory marks, and the in-progress drawing draft, as ground
// polylines with waypoint markers. Rebuilt only when a signature of the
// underlying points changes.

function syncPaths(rt: Rt, doc: SceneDoc, p: StageProps) {
  const shot = doc.shots.find((s) => s.id === p.selectedShotId) ?? null;
  const parts: string[] = [shot?.id ?? "-"];
  if (shot) {
    for (const c of shot.actions) {
      if (c.path && c.path.length >= 2) {
        // While this clip's points are being edited, the draft points
        // (below) are what render — the stored path is stale.
        if (p.pathEdit?.clipId !== c.id) {
          parts.push(`c${c.id}:${c.path.map((pt) => `${pt.x},${pt.y},${pt.z}`).join(";")}`);
        }
      }
    }
    for (const [eid, marks] of Object.entries(shot.marks ?? {})) {
      parts.push(`m${eid}:${marks.map((m) => `${m.timeSec}:${m.position.x},${m.position.y},${m.position.z}`).join(";")}`);
    }
    // While a camera route is being point-edited, the draft points
    // (the `e…` part below) are what render — the stored route is stale.
    if (shot.cameraPath && shot.cameraPath.length >= 2 && p.pathEdit?.clipId !== CAM_PATH_EDIT_ID) {
      parts.push(`cp:${shot.cameraPath.map((pt) => `${pt.x},${pt.y},${pt.z}`).join(";")}`);
    }
    if (shot.cameraTargetPath && shot.cameraTargetPath.length >= 2 && p.pathEdit?.clipId !== CAM_TARGET_PATH_EDIT_ID) {
      parts.push(`ct:${shot.cameraTargetPath.map((pt) => `${pt.x},${pt.y},${pt.z}`).join(";")}`);
    }
  }
  parts.push(
    `d${p.drawPath?.elementId ?? ""}:${p.pathDraft.map((pt) => `${pt.x},${pt.y},${pt.z}`).join(";")}`,
  );
  if (p.pathEdit) {
    parts.push(
      `e${p.pathEdit.clipId}:${p.pathEdit.points.map((pt) => `${pt.x},${pt.y},${pt.z}`).join(";")}:s${p.pathEditSel ?? "-"}`,
    );
  }
  const sig = parts.join("|");
  if (sig === rt.pathSig) return;
  rt.pathSig = sig;
  rt.pathMarkers = [];

  for (const child of [...rt.pathGroup.children]) {
    rt.pathGroup.remove(child);
    child.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mat = (mesh as THREE.Mesh).material as THREE.Material | undefined;
      if (mat) mat.dispose();
    });
  }

  const addPolyline = (
    pts: Vec3[],
    color: number,
    markerR: number,
    diamond: boolean,
    withMarkers = true,
  ) => {
    if (pts.length === 0) return;
    // A point's y is its height offset: the line and its markers
    // ride at that height, with a faint vertical guide down to the
    // ground point so the height reads at a glance. Ground routes
    // (y = 0 everywhere) render exactly as before.
    const lifted = pts.map(
      (pt) => new THREE.Vector3(pt.x, Math.max(0.02, 0.045 + (pt.y || 0)), pt.z),
    );
    if (lifted.length >= 2) {
      const geo = new THREE.BufferGeometry().setFromPoints(lifted);
      const line = new THREE.Line(
        geo,
        new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.9 }),
      );
      line.renderOrder = 5;
      rt.pathGroup.add(line);
    }
    const raised = lifted.filter((_v, i) => Math.abs(pts[i]?.y || 0) > 0.08);
    if (raised.length > 0) {
      const guidePts: THREE.Vector3[] = [];
      for (const v of raised) {
        guidePts.push(new THREE.Vector3(v.x, 0.02, v.z), new THREE.Vector3(v.x, v.y, v.z));
      }
      const guide = new THREE.LineSegments(
        new THREE.BufferGeometry().setFromPoints(guidePts),
        new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.32 }),
      );
      guide.renderOrder = 4;
      rt.pathGroup.add(guide);
    }
    if (!withMarkers) return;
    for (const v of lifted) {
      const geo = diamond
        ? new THREE.OctahedronGeometry(markerR)
        : new THREE.SphereGeometry(markerR, 12, 8);
      const m = new THREE.Mesh(
        geo,
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.95 }),
      );
      m.position.copy(v);
      m.renderOrder = 6;
      rt.pathGroup.add(m);
    }
  };

  // Interactive markers for the clip whose points are being edited:
  // big white spheres per point (the selected one turns mauve) plus a
  // small sphere at every segment midpoint — press one to insert a
  // point there and drag it.
  const addEditMarkers = (pts: Vec3[]) => {
    const mk = (
      pos: THREE.Vector3,
      r: number,
      color: number,
      kind: "point" | "mid",
      index: number,
    ) => {
      const m = new THREE.Mesh(
        new THREE.SphereGeometry(r, 14, 10),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.96 }),
      );
      m.position.copy(pos);
      m.renderOrder = 8;
      rt.pathGroup.add(m);
      rt.pathMarkers.push({ mesh: m, kind, index });
    };
    pts.forEach((pt, i) => {
      mk(
        new THREE.Vector3(pt.x, Math.max(0.02, 0.06 + (pt.y || 0)), pt.z),
        i === p.pathEditSel ? 0.095 : 0.075,
        i === p.pathEditSel ? 0xd59db4 : 0xffffff,
        "point",
        i,
      );
    });
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      mk(
        new THREE.Vector3(
          (a.x + b.x) / 2,
          Math.max(0.02, 0.05 + ((a.y + b.y) / 2 || 0)),
          (a.z + b.z) / 2,
        ),
        0.04,
        0x9fb3bd,
        "mid",
        i,
      );
    }
  };

  if (shot) {
    const pe = p.pathEdit;
    for (const c of shot.actions) {
      if (c.path && c.path.length >= 2) {
        if (pe && pe.clipId === c.id) {
          addPolyline(pe.points, 0xffffff, 0.05, false, false);
          addEditMarkers(pe.points);
        } else {
          addPolyline(clipPathPoints(c), 0x5ea9b8, 0.05, false);
        }
      }
    }
    for (const marks of Object.values(shot.marks ?? {})) {
      if (marks.length > 0) {
        addPolyline(
          [...marks].sort((a, b) => a.timeSec - b.timeSec).map((m) => m.position),
          0xb06a86,
          0.07,
          true,
        );
      }
    }
    // Drawn camera route （摄像机路径， cyan) and look-at route
    // （注视点轨迹， warm orange): the selected shot's stored paths,
    // always visible so the user can see the route the camera will
    // travel before pressing play.
    if (shot.cameraPath && shot.cameraPath.length >= 2) {
      if (pe && pe.clipId === CAM_PATH_EDIT_ID) {
        addPolyline(pe.points, 0x6fd3e0, 0.055, false, false);
        addEditMarkers(pe.points);
      } else {
        addPolyline(shot.cameraPath, 0x6fd3e0, 0.055, false);
      }
    }
    if (shot.cameraTargetPath && shot.cameraTargetPath.length >= 2) {
      if (pe && pe.clipId === CAM_TARGET_PATH_EDIT_ID) {
        addPolyline(pe.points, 0xf2a65a, 0.055, false, false);
        addEditMarkers(pe.points);
      } else {
        addPolyline(shot.cameraTargetPath, 0xf2a65a, 0.055, false);
      }
    }
  }
  if (p.drawPath && p.pathDraft.length > 0) {
    addPolyline(p.pathDraft, 0xffffff, 0.065, false);
  }
}
