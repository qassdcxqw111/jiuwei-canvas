// Procedural greybox mannequin with the same 11-joint rig and pose preset
// ids as kunpeng-director packages/core (mannequin.ts / poses.ts), plus
// simple set-dressing builders for the previs stage.

import * as THREE from "three";
import type { JointName, Vec3 } from "./director";

const D2R = Math.PI / 180;
const j = (x = 0, y = 0, z = 0): Vec3 => ({ x, y, z });

export interface PoseDef {
  label: string;
  joints: Partial<Record<JointName, Vec3>>;
  /** root group y offset (meters, before height scale) */
  rootY?: number;
  /** root group pitch in degrees (lying down) */
  rootPitchDeg?: number;
}

// Pose presets mirror kunpeng poses.ts ids:
// stand / walk / run / sit / kneel / lie / wave / point / hug / lean /
// headdown / armscross. walk & run share the neutral base; the gait itself
// is procedural (see applyPose).
export const POSES: Record<string, PoseDef> = {
  stand: {
    // 标准站姿： the reference sculpt's relaxed hero stance (image-333)
    // — feet planted shoulder-width apart with the toes turned out,
    // knees soft (the figure's left knee a touch softer, like the
    // reference), arms hanging clear of the torso with a real air gap,
    // elbows gently bent so the fists sit slightly forward of the
    // thighs. The previous stand (legs together, arms hugging the
    // sides at 3.5°) collapsed the whole figure into one vertical
    // column at stage distance — its silhouette was identical to the
    // old capsule dummy no matter how the surfaces were remodelled,
    // which is why the user kept reporting "looks exactly the same".
    label: "标准站姿",
    joints: {
      hipL: j(-2, 9, 7), hipR: j(-2, -9, -7),
      kneeL: j(3, 0, 0), kneeR: j(5, 0, 0),
      shoulderL: j(-3, 0, 11), shoulderR: j(-3, 0, -11),
      elbowL: j(-13, 0, -3), elbowR: j(-13, 0, 3),
    },
  },
  walk: {
    // Real walking base (gait research): arms hang with a slight
    // natural elbow bend (~18°) — straight-armed swing reads as a
    // toy soldier. The swing itself comes from the gait overlay.
    label: "行走",
    joints: {
      shoulderL: j(0, 0, 7), shoulderR: j(0, 0, -7),
      elbowL: j(-18, 0, -2), elbowR: j(-18, 0, 2),
    },
  },
  run: {
    // Real running base (gait research): trunk leans forward ~14°
    // from the hips with the head up, elbows held at ~90° — the
    // overlay pumps them fore-aft opposite the legs. A straight-arm,
    // upright-torso run reads as fast walking, which is exactly what
    // the user called out.
    label: "奔跑",
    joints: {
      spine: j(14, 0, 0), hips: j(4, 0, 0), neck: j(-8, 0, 0),
      shoulderL: j(0, 0, 6), shoulderR: j(0, 0, -6),
      elbowL: j(-88, 0, -4), elbowR: j(-88, 0, 4),
    },
  },
  sit: {
    // Seated on a chair (sit-to-stand research): thighs horizontal
    // (hip ~92°), shins vertical (knee ~92°), trunk nearly upright
    // with a slight forward set, forearms resting forward on the
    // thighs (shoulders ~-22°, elbows ~-28°).
    label: "坐下",
    joints: {
      hipL: j(-92, 0, 0), hipR: j(-92, 0, 0),
      kneeL: j(92, 0, 0), kneeR: j(92, 0, 0),
      spine: j(8, 0, 0),
      shoulderL: j(-22, 0, 8), shoulderR: j(-22, 0, -8),
      elbowL: j(-28, 0, 0), elbowR: j(-28, 0, 0),
    },
    rootY: -0.42,
  },
  kneel: {
    // Tall kneel: thighs vertical (hip ~0°), knees folded ~124°
    // with the shins flat behind, trunk upright, arms hanging.
    label: "跪下",
    joints: {
      hipL: j(-4, 0, 0), hipR: j(-4, 0, 0),
      kneeL: j(124, 0, 0), kneeR: j(124, 0, 0),
      spine: j(6, 0, 0),
      shoulderL: j(-4, 0, 8), shoulderR: j(-4, 0, -8),
      elbowL: j(-10, 0, 0), elbowR: j(-10, 0, 0),
    },
    rootY: -0.44,
  },
  lie: {
    label: "躺下",
    joints: {
      shoulderL: j(0, 0, 12), shoulderR: j(0, 0, -12),
      elbowL: j(-8, 0, 0), elbowR: j(-8, 0, 0),
    },
    rootY: -0.68,
    rootPitchDeg: -90,
  },
  prone: {
    // 趴下 (roam Z key, owner 2026-11-18): face-down on the floor —
    // the mirror of lie (root pitched +90° tips the figure forward
    // onto its front instead of backward onto its back), forearms
    // folded under the chest, head lifted a little to look ahead.
    // rootY is NOT lie's -0.68: that number belongs to a hip-pivot
    // rig, but this rig pitches around its sole-level origin, so
    // -0.68 sank the whole body under the floor and the character
    // vanished (owner report 2026-11-18: 趴下之后人物消失了). Pitched
    // +90° about the feet, a body point's height is -z_local; the
    // chest front reaches z ≈ +0.13, so the root must sit +0.13
    // ABOVE the floor for the front to rest on it.
    label: "趴下",
    joints: {
      neck: j(-24, 0, 0),
      shoulderL: j(-38, 0, 10), shoulderR: j(-38, 0, -10),
      elbowL: j(-72, 0, 0), elbowR: j(-72, 0, 0),
      hipL: j(-3, 4, 3), hipR: j(-3, -4, -3),
      kneeL: j(6, 0, 0), kneeR: j(6, 0, 0),
    },
    rootY: 0.13,
    rootPitchDeg: 90,
  },
  wave: {
    // Real wave: arm up beside the head (shoulder abduction ~160°),
    // elbow slightly bent, and the waving motion itself is the
    // forearm swinging side to side (see the wave sampler) — not the
    // whole arm sweeping. Free arm hangs relaxed.
    label: "挥手",
    joints: {
      shoulderR: j(-6, 0, -160),
      elbowR: j(-14, 0, -16),
      shoulderL: j(0, 0, 7),
      elbowL: j(-8, 0, 0),
      spine: j(0, 0, 2),
    },
  },
  point: {
    // Pointing: arm reaches straight out at shoulder height toward
    // the target, head AND chest turn to look along the arm.
    label: "指向",
    joints: {
      shoulderR: j(-86, 0, -3),
      elbowR: j(-3, 0, 0),
      shoulderL: j(0, 0, 7),
      elbowL: j(-10, 0, 0),
      neck: j(0, -16, 0),
      spine: j(0, -6, 0),
    },
  },
  hug: {
    // Hug: both arms open wide and forward, elbows soft, trunk
    // leaning in toward the other person.
    label: "拥抱",
    joints: {
      shoulderL: j(-56, 0, 30), shoulderR: j(-56, 0, -30),
      elbowL: j(-38, 0, 0), elbowR: j(-38, 0, 0),
      spine: j(8, 0, 0),
      neck: j(4, 0, 0),
    },
  },
  lean: {
    label: "倚靠",
    joints: {
      spine: j(13, 0, 4), hips: j(-7, 0, 0),
      shoulderL: j(0, 0, 9), shoulderR: j(0, 0, -9),
      elbowL: j(-10, 0, 0), elbowR: j(-10, 0, 0),
      neck: j(-8, 0, 0),
    },
  },
  headdown: {
    // Bowed head: neck flexes ~38°, the upper back rounds a little
    // with it and the shoulders slump forward — not a stiff neck-only
    // tilt.
    label: "低头",
    joints: {
      neck: j(38, 0, 0), spine: j(14, 0, 0),
      shoulderL: j(-4, 0, 6), shoulderR: j(-4, 0, -6),
      elbowL: j(-8, 0, 0), elbowR: j(-8, 0, 0),
    },
  },
  armscross: {
    // Arms crossed: forearms folded flat across the chest, elbows
    // bent ~112° and tucked in, hands gripping the opposite arms.
    label: "抱臂",
    joints: {
      shoulderL: j(-30, 0, 14), shoulderR: j(-30, 0, -14),
      elbowL: j(-112, -34, 0), elbowR: j(-112, 34, 0),
      spine: j(3, 0, 0),
    },
  },
  squat: {
    // Deep squat (movement-screen research): hips flex ~118° and
    // knees ~136° together, trunk tips forward ~32° to keep balance
    // over the feet, arms reach forward as a counterweight, head up.
    label: "蹲下",
    joints: {
      hipL: j(-118, 0, 0), hipR: j(-118, 0, 0),
      kneeL: j(136, 0, 0), kneeR: j(136, 0, 0),
      spine: j(32, 0, 0), hips: j(6, 0, 0),
      neck: j(-14, 0, 0),
      shoulderL: j(-52, 0, 8), shoulderR: j(-52, 0, -8),
      elbowL: j(-10, 0, 0), elbowR: j(-10, 0, 0),
    },
    rootY: -0.56,
  },
};

/** Chinese labels for the 11 joints (pose editor). */
export const JOINT_LABELS: Record<JointName, string> = {
  hips: "髋部",
  spine: "脊柱",
  neck: "颈部",
  shoulderL: "左肩",
  elbowL: "左肘",
  shoulderR: "右肩",
  elbowR: "右肘",
  hipL: "左髋",
  kneeL: "左膝",
  hipR: "右髋",
  kneeR: "右膝",
};

// ---------------------------------------------------------------------------
// Dynamic actions （动态姿势）: Jimeng's preset poses are frames taken from
// playing actions, not statues. Each dynamic action below is a real
// animation — a sampler returns the FULL joint map (+ root Y offset) at
// any phase of the action, so the pose library can scrub through the
// action and freeze one frame as a static pose. The walk / run / wave
// samplers reuse the exact gait / wave math applyPose overlays during
// playback, so a frozen frame matches what playback shows at that phase.

export interface SampledPose {
  joints: Partial<Record<JointName, Vec3>>;
  rootY: number;
}

export interface DynamicActionDef {
  id: string;
  name: string;
  desc: string;
  durationSec: number;
  loop: boolean;
}

export const DYNAMIC_ACTIONS: DynamicActionDef[] = [
  // Gait cycle durations = 2 steps at the real cadence (cycle =
  // 2 × step length ÷ speed, matching LOCOMOTION in director.ts):
  // walk ≈ 112 steps/min → 1.1 s; run ≈ 171 steps/min → 0.7 s. The
  // old run value (1.1 s) cycled at walking cadence.
  { id: "dyn-walk", name: "行走", desc: "行走中的一帧：迈步、摆臂，取帧定格。", durationSec: 1.1, loop: true },
  { id: "dyn-run", name: "奔跑", desc: "奔跑中的一帧：身体前倾，步幅更大。", durationSec: 0.7, loop: true },
  { id: "dyn-wave", name: "挥手", desc: "右臂高举左右摆动，取摆动中的一帧。", durationSec: 1.8, loop: true },
  { id: "dyn-pray", name: "祈祷", desc: "双手合十、微微俯首的祈祷动作，取俯首最深的一帧。", durationSec: 3.2, loop: true },
  { id: "dyn-kneelrise", name: "跪起", desc: "从双膝跪地缓缓起身，取半跪或起身中的一帧。", durationSec: 2.6, loop: false },
  { id: "dyn-tiptoe", name: "踮脚张望", desc: "踮起脚尖、伸颈张望，取伸展到最高的一帧。", durationSec: 2.8, loop: true },
  // Self-authored procedural motions （自研程序化动作）: walk variants
  // first, then the everyday action set. No third-party motion data.
  { id: "dyn-walk-slow", name: "慢走", desc: "慢速行走：步幅小、摆臂轻，取迈步中的一帧。", durationSec: 1.25, loop: true },
  { id: "dyn-walk-fast", name: "快走", desc: "快步行走：步幅大、身体微微前倾，取迈步中的一帧。", durationSec: 0.95, loop: true },
  { id: "dyn-stroll", name: "散步", desc: "悠闲散步：步态松弛、摆臂幅度小，取帧定格。", durationSec: 1.4, loop: true },
  { id: "dyn-walk-turn", name: "边走边转身", desc: "行走中逐渐转身，取转身途中的一帧。", durationSec: 1.1, loop: true },
  { id: "dyn-walk-back", name: "后退", desc: "面朝前方、向后退步，取退步中的一帧。", durationSec: 1.35, loop: true },
  { id: "dyn-beckon", name: "招手", desc: "右手抬起向内招手（招呼人过来），取招动中的一帧。", durationSec: 1.6, loop: true },
  { id: "dyn-sitstand", name: "坐下起身", desc: "从站立坐下、停顿、再起身的全过程，取任意一帧。", durationSec: 3.0, loop: false },
  { id: "dyn-bendpick", name: "弯腰捡东西", desc: "弯腰伸手够向地面、拾起再直起身，取弯腰最深的一帧。", durationSec: 2.8, loop: false },
  { id: "dyn-turn", name: "转身", desc: "原地转身，取转到一半、身体拧转的一帧。", durationSec: 1.6, loop: false },
  { id: "dyn-jump", name: "跳跃", desc: "下蹲蓄力、腾空、落地缓冲，取腾空最高的一帧。", durationSec: 1.4, loop: false },
  { id: "dyn-squatup", name: "蹲起", desc: "站立下蹲到深蹲、再起身站直，取深蹲最低的一帧。", durationSec: 2.4, loop: false },
  { id: "dyn-nod", name: "点头", desc: "头部连续点动，取点到最低的一帧。", durationSec: 1.6, loop: true },
  { id: "dyn-shakehead", name: "摇头", desc: "头部左右摆动，取摆到一侧的一帧。", durationSec: 1.8, loop: true },
  { id: "dyn-pushdoor", name: "推门", desc: "双手前伸推门、身体前倾发力，取发力最深的一帧。", durationSec: 2.4, loop: false },
  { id: "dyn-opendoor", name: "开门", desc: "伸手握住门把、向侧拉开，取门拉开的一帧。", durationSec: 2.8, loop: false },
];

const ALL_JOINTS: JointName[] = [
  "hips", "spine", "neck",
  "shoulderL", "elbowL", "shoulderR", "elbowR",
  "hipL", "kneeL", "hipR", "kneeR",
];

function fullJoints(partial: Partial<Record<JointName, Vec3>>): Partial<Record<JointName, Vec3>> {
  const out: Partial<Record<JointName, Vec3>> = {};
  for (const name of ALL_JOINTS) out[name] = partial[name] ?? j(0, 0, 0);
  return out;
}

interface PoseKey {
  t: number;
  joints: Partial<Record<JointName, Vec3>>;
  rootY: number;
}

/** Keyframed sampler: smooth-interpolates full joint maps + rootY. */
function keyframedSampler(keys: PoseKey[]): (phase: number) => SampledPose {
  const sorted = [...keys].sort((a, b) => a.t - b.t);
  return (phase: number) => {
    const p = Math.min(1, Math.max(0, phase));
    const first = sorted[0]!;
    const last = sorted[sorted.length - 1]!;
    if (p <= first.t) return { joints: fullJoints(first.joints), rootY: first.rootY };
    if (p >= last.t) return { joints: fullJoints(last.joints), rootY: last.rootY };
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i]!;
      const b = sorted[i + 1]!;
      if (p >= a.t && p <= b.t) {
        const raw = (p - a.t) / Math.max(b.t - a.t, 0.001);
        const q = raw * raw * (3 - 2 * raw);
        const joints: Partial<Record<JointName, Vec3>> = {};
        for (const name of ALL_JOINTS) {
          const ja = a.joints[name] ?? { x: 0, y: 0, z: 0 };
          const jb = b.joints[name] ?? { x: 0, y: 0, z: 0 };
          joints[name] = {
            x: ja.x + (jb.x - ja.x) * q,
            y: ja.y + (jb.y - ja.y) * q,
            z: ja.z + (jb.z - ja.z) * q,
          };
        }
        return { joints, rootY: a.rootY + (b.rootY - a.rootY) * q };
      }
    }
    return { joints: fullJoints(last.joints), rootY: last.rootY };
  };
}

/** Gait sampler shared by the walk family: the same numbers applyPose
    adds (degrees here, radians there). Amplitudes follow published
    gait kinematics:
    - walking: hip swings +30° flexion / -10° extension, the knee
      peaks ~55-60° in swing (and only ~20° in stance), arms swing
      ~±24° opposite the same-side leg with a soft elbow, and the
      body bobs ~2× per cycle (lowest at double support).
    - running: hip reaches ~-58° flexion / +18° extension, the
      swinging knee folds past 100° while the stance knee keeps a
      ~22° spring bend, elbows stay near 90° and pump opposite the
      legs, and the bounce is bigger with a flight feel.
    Variants: `amp` scales the swing （散步 small, 快走 large),
    `reverse` steps backwards (hips swing inverted, knees bend on the
    opposite phase), `twist` progressively turns the torso across the
    cycle （边走边转身 — head leads the trunk, per turning research),
    `stroll` drops the arms to a relaxed hang. */
function gaitSampler(opts: {
  run?: boolean;
  amp?: number;
  reverse?: boolean;
  twist?: boolean;
  stroll?: boolean;
}): (phase: number) => SampledPose {
  return (phase: number) => {
    const ph = phase * Math.PI * 2;
    const s = Math.sin(ph) * (opts.reverse ? -1 : 1);
    const c = Math.cos(ph);
    const amp = (opts.amp ?? 1);
    const base = opts.run ? POSES.run!.joints : POSES.walk!.joints;
    const joints = fullJoints(base);
    if (opts.stroll) {
      joints.shoulderL = j(0, 0, 10);
      joints.shoulderR = j(0, 0, -10);
    }
    const add = (name: JointName, x: number) => {
      const cur = joints[name]!;
      joints[name] = { ...cur, x: cur.x + x };
    };
    if (opts.run) {
      // Asymmetric hip swing around a -19° bias: +19° extension at
      // toe-off, -57° flexion at terminal swing (never symmetric —
      // a symmetric ± swing is what made it read as marching).
      add("hipL", s * 38 - 19);
      add("hipR", -s * 38 - 19);
      // Swing knee folds deep; the planted knee keeps its spring.
      add("kneeL", Math.max(0, -c) * 105 + Math.max(0, c) * 22);
      add("kneeR", Math.max(0, c) * 105 + Math.max(0, -c) * 22);
      // Arms pump fore-aft opposite the same-side leg; the elbow
      // closes a little more as the hand drives forward.
      add("shoulderL", -s * 34 - 4);
      add("shoulderR", s * 34 - 4);
      add("elbowL", -Math.max(0, s) * 14);
      add("elbowR", -Math.max(0, -s) * 14);
      // Pelvis and shoulders counter-rotate.
      const hips = joints.hips!;
      joints.hips = { ...hips, y: hips.y + s * 4 };
      const spine = joints.spine!;
      joints.spine = { ...spine, y: spine.y - s * 4, z: spine.z + s * 3.2 };
      return { joints, rootY: 0.005 - Math.cos(ph * 2) * 0.03 };
    }
    add("hipL", s * 31.5 * amp);
    add("hipR", -s * 31.5 * amp);
    add("kneeL", Math.max(0, opts.reverse ? c : -c) * 52 * amp);
    add("kneeR", Math.max(0, opts.reverse ? -c : c) * 52 * amp);
    add("shoulderL", -s * 24 * amp);
    add("shoulderR", s * 24 * amp);
    // Same elbow follow-through applyPose adds (mirrored numbers):
    // the elbow closes ~10° more as its arm drives forward.
    add("elbowL", -Math.max(0, s) * 10 * amp);
    add("elbowR", -Math.max(0, -s) * 10 * amp);
    const spine = joints.spine!;
    joints.spine = {
      ...spine,
      y: spine.y + (opts.twist ? phase * 32 : 0),
      z: spine.z + s * 2.6,
    };
    if (opts.twist) {
      // Turning research: reorientation runs eyes → head → trunk →
      // pelvis, so the head leads the chest through the turn.
      const neck = joints.neck!;
      joints.neck = { ...neck, y: neck.y + phase * 20 };
    }
    return { joints, rootY: -Math.cos(ph * 2) * 0.012 };
  };
}

type MotionSampler = (phase: number) => SampledPose;

/** All procedural motions, keyed by canonical motion name — the clip
    action id for in-place actions; the pose library's dyn-* ids strip
    their prefix to land here. Every motion is authored in this file
    (keyframed joint maps / analytic samplers); no external motion data. */
const MOTION_SAMPLERS: Record<string, MotionSampler> = {
  walk: gaitSampler({}),
  run: gaitSampler({ run: true }),
  wave: (phase) => {
    const ph = phase * Math.PI * 4; // two swings per loop, like playback
    const joints = fullJoints(POSES.wave!.joints);
    // The wave lives in the forearm: it swings side to side around a
    // nearly still upper arm (small shoulder sway only).
    const elbowR = joints.elbowR!;
    joints.elbowR = { ...elbowR, z: elbowR.z + Math.sin(ph) * 24 };
    const shoulderR = joints.shoulderR!;
    joints.shoulderR = { ...shoulderR, z: shoulderR.z + Math.sin(ph) * 4.5 };
    return { joints, rootY: 0 };
  },
  pray: keyframedSampler([
    {
      // Palms together at the chest: upper arms angle down and out,
      // elbows folded ~78° so the forearms meet pointing up, head
      // bowed over the hands.
      t: 0,
      rootY: 0,
      joints: {
        shoulderL: j(-34, 0, 12), shoulderR: j(-34, 0, -12),
        elbowL: j(-78, -20, 0), elbowR: j(-78, 20, 0),
        neck: j(16, 0, 0), spine: j(6, 0, 0),
      },
    },
    {
      t: 0.5,
      rootY: 0,
      joints: {
        shoulderL: j(-38, 0, 10), shoulderR: j(-38, 0, -10),
        elbowL: j(-82, -21, 0), elbowR: j(-82, 21, 0),
        neck: j(30, 0, 0), spine: j(16, 0, 0),
      },
    },
    {
      t: 1,
      rootY: 0,
      joints: {
        shoulderL: j(-34, 0, 12), shoulderR: j(-34, 0, -12),
        elbowL: j(-78, -20, 0), elbowR: j(-78, 20, 0),
        neck: j(16, 0, 0), spine: j(6, 0, 0),
      },
    },
  ]),
  kneelrise: keyframedSampler([
    { t: 0, rootY: -0.44, joints: POSES.kneel!.joints },
    {
      // Rising from a kneel goes through a half-kneel: one foot
      // plants forward (hip ~-86°, knee ~88°) while the other knee
      // is still on the floor, trunk pitched forward over the front
      // foot — nobody rises with both legs folding symmetrically.
      t: 0.4,
      rootY: -0.3,
      joints: {
        hipL: j(-86, 0, 0), kneeL: j(88, 0, 0),
        hipR: j(-6, 0, 0), kneeR: j(112, 0, 0),
        spine: j(12, 0, 0), neck: j(-6, 0, 0),
        shoulderL: j(-20, 0, 8), shoulderR: j(-20, 0, -8),
        elbowL: j(-16, 0, 0), elbowR: j(-16, 0, 0),
      },
    },
    {
      t: 0.72,
      rootY: -0.1,
      joints: {
        hipL: j(-30, 0, 0), kneeL: j(34, 0, 0),
        hipR: j(-24, 0, 0), kneeR: j(38, 0, 0),
        spine: j(6, 0, 0),
        shoulderL: j(-10, 0, 9), shoulderR: j(-10, 0, -9),
        elbowL: j(-14, 0, 0), elbowR: j(-14, 0, 0),
      },
    },
    { t: 1, rootY: 0, joints: POSES.stand!.joints },
  ]),
  tiptoe: keyframedSampler([
    { t: 0, rootY: 0, joints: POSES.stand!.joints },
    {
      // Full heel raise lifts the body ~9 cm; knees stay straight,
      // arms float out slightly for balance, chin up looking far.
      t: 0.5,
      rootY: 0.09,
      joints: {
        spine: j(-6, 0, 0), neck: j(-18, 0, 0), hips: j(-3, 0, 0),
        shoulderL: j(-8, 0, 20), shoulderR: j(-8, 0, -20),
        elbowL: j(-6, 0, 0), elbowR: j(-6, 0, 0),
        hipL: j(-4, 0, 0), hipR: j(-4, 0, 0),
        kneeL: j(2, 0, 0), kneeR: j(2, 0, 0),
      },
    },
    { t: 1, rootY: 0, joints: POSES.stand!.joints },
  ]),
  // ---- walk variants ----
  "walk-slow": gaitSampler({ amp: 0.7 }),
  "walk-fast": gaitSampler({ amp: 1.15 }),
  stroll: gaitSampler({ amp: 0.55, stroll: true }),
  "walk-turn": gaitSampler({ amp: 0.9, twist: true }),
  "walk-back": gaitSampler({ amp: 0.7, reverse: true }),
  // ---- everyday in-place actions ----
  beckon: (phase) => {
    // "Come here": hand up at face height, and the gesture is the
    // forearm repeatedly curling toward the body (elbow sweeping
    // roughly -30°..-90°) — not a small wrist wiggle.
    const joints = fullJoints({
      shoulderR: j(-68, 0, -10), elbowR: j(-34, 0, 0),
      shoulderL: j(0, 0, 3.5), elbowL: j(-8, 0, 0),
      neck: j(0, -8, -5),
    });
    const e = joints.elbowR!;
    joints.elbowR = { ...e, x: e.x + Math.sin(phase * Math.PI * 4) * 30 - 26 };
    return { joints, rootY: 0 };
  },
  nod: (phase) => {
    const s = (Math.sin(phase * Math.PI * 4) + 1) / 2;
    const joints = fullJoints(POSES.stand!.joints);
    joints.neck = j(4 + s * 18, 0, 0);
    joints.spine = j(s * 5, 0, 0);
    return { joints, rootY: 0 };
  },
  shakehead: (phase) => {
    const joints = fullJoints(POSES.stand!.joints);
    joints.neck = j(2, Math.sin(phase * Math.PI * 4) * 27, 0);
    return { joints, rootY: 0 };
  },
  sitstand: keyframedSampler([
    { t: 0, rootY: 0, joints: POSES.stand!.joints },
    {
      // Sit-to-stand research: the movement is initiated by a big
      // forward trunk lean (the trunk reaches ~40°+ of forward
      // inclination before the buttocks leave the seat, "nose over
      // toes") with the hips and knees only starting to fold, arms
      // reaching forward — then the fold deepens into the seat.
      t: 0.18,
      rootY: -0.03,
      joints: {
        spine: j(30, 0, 0), hips: j(10, 0, 0), neck: j(-12, 0, 0),
        hipL: j(-18, 0, 0), hipR: j(-18, 0, 0),
        kneeL: j(14, 0, 0), kneeR: j(14, 0, 0),
        shoulderL: j(-26, 0, 8), shoulderR: j(-26, 0, -8),
        elbowL: j(-10, 0, 0), elbowR: j(-10, 0, 0),
      },
    },
    { t: 0.45, rootY: -0.42, joints: POSES.sit!.joints },
    { t: 0.58, rootY: -0.42, joints: POSES.sit!.joints },
    {
      // Rising mirrors it: lean first, then extend through the legs.
      t: 0.8,
      rootY: -0.05,
      joints: {
        spine: j(32, 0, 0), hips: j(10, 0, 0), neck: j(-12, 0, 0),
        hipL: j(-20, 0, 0), hipR: j(-20, 0, 0),
        kneeL: j(16, 0, 0), kneeR: j(16, 0, 0),
        shoulderL: j(-26, 0, 8), shoulderR: j(-26, 0, -8),
        elbowL: j(-10, 0, 0), elbowR: j(-10, 0, 0),
      },
    },
    { t: 1, rootY: 0, joints: POSES.stand!.joints },
  ]),
  bendpick: keyframedSampler([
    { t: 0, rootY: 0, joints: POSES.stand!.joints },
    {
      // Picking something up is a hip hinge (lifting research): the
      // pelvis rotates over the femurs — hip flexion does most of
      // the work (~-38° here, deepening to ~-62°), the spine shares
      // the rest, the knees only soften (~16-22°) and the hips drop
      // back and down. The old version bent almost purely at the
      // spine with locked hips, which reads as a stiff bow.
      t: 0.4, rootY: -0.05,
      joints: {
        spine: j(30, 0, 0), neck: j(-6, 0, 0), hips: j(14, 0, 0),
        shoulderR: j(-42, 0, -6), shoulderL: j(-36, 0, 6),
        elbowR: j(-6, 0, 0), elbowL: j(-8, 0, 0),
        hipL: j(-38, 0, 0), hipR: j(-38, 0, 0),
        kneeL: j(16, 0, 0), kneeR: j(16, 0, 0),
      },
    },
    {
      // Deepest reach: hand to the floor, head turning down to the
      // object at the bottom of the bend.
      t: 0.55, rootY: -0.1,
      joints: {
        spine: j(42, 0, 0), neck: j(6, 0, 0), hips: j(20, 0, 0),
        shoulderR: j(-68, 0, -6), shoulderL: j(-52, 0, 6),
        elbowR: j(-4, 0, 0), elbowL: j(-10, 0, 0),
        hipL: j(-62, 0, 0), hipR: j(-62, 0, 0),
        kneeL: j(22, 0, 0), kneeR: j(22, 0, 0),
      },
    },
    {
      // Coming back up holding the object: elbows bent, load close
      // to the waist.
      t: 0.8, rootY: -0.04,
      joints: {
        spine: j(24, 0, 0), neck: j(-8, 0, 0), hips: j(10, 0, 0),
        shoulderR: j(-30, 0, -6), shoulderL: j(-30, 0, 6),
        elbowR: j(-26, 0, 0), elbowL: j(-26, 0, 0),
        hipL: j(-28, 0, 0), hipR: j(-28, 0, 0),
        kneeL: j(13, 0, 0), kneeR: j(13, 0, 0),
      },
    },
    {
      t: 1, rootY: 0,
      joints: {
        ...POSES.stand!.joints,
        shoulderL: j(-16, 0, 6), shoulderR: j(-16, 0, -6),
        elbowL: j(-24, 0, 0), elbowR: j(-24, 0, 0),
      },
    },
  ]),
  turn: keyframedSampler([
    { t: 0, rootY: 0, joints: POSES.stand!.joints },
    {
      // Turning research: reorientation runs top-down — eyes, then
      // head, then trunk, then pelvis, then the feet STEP around
      // (leading foot first). So the head is always ahead of the
      // chest here, and each keyframe has one foot mid-step.
      t: 0.35, rootY: -0.03,
      joints: {
        spine: j(0, 38, 0), neck: j(0, 24, 0),
        hipL: j(-24, 0, 0), kneeL: j(26, 0, 0),
        shoulderL: j(-10, 12, 6), shoulderR: j(-6, 12, -6),
        elbowL: j(-12, 0, 0), elbowR: j(-12, 0, 0),
      },
    },
    {
      t: 0.7, rootY: -0.02,
      joints: {
        spine: j(0, 62, 0), neck: j(0, 28, 0),
        hipR: j(-20, 0, 0), kneeR: j(22, 0, 0),
        shoulderL: j(-6, 16, 5), shoulderR: j(-10, 16, -5),
        elbowL: j(-10, 0, 0), elbowR: j(-10, 0, 0),
      },
    },
    { t: 1, rootY: 0, joints: POSES.stand!.joints },
  ]),
  jump: keyframedSampler([
    { t: 0, rootY: 0, joints: POSES.stand!.joints },
    {
      // Countermovement (jump research): a real loading crouch —
      // hips ~-78°, knees ~88°, trunk tipped ~24° with the chest up,
      // and the arms swung DOWN AND BACK behind the body to load the
      // upswing.
      t: 0.26, rootY: -0.24,
      joints: {
        hipL: j(-78, 0, 0), hipR: j(-78, 0, 0),
        kneeL: j(88, 0, 0), kneeR: j(88, 0, 0),
        spine: j(24, 0, 0), hips: j(8, 0, 0), neck: j(-10, 0, 0),
        shoulderL: j(26, 0, 10), shoulderR: j(26, 0, -10),
        elbowL: j(-14, 0, 0), elbowR: j(-14, 0, 0),
      },
    },
    {
      // Flight at the peak: triple extension has straightened the
      // body (hips/knees nearly open, slight arch), arms driven
      // overhead by the upswing.
      t: 0.48, rootY: 0.36,
      joints: {
        hipL: j(-10, 0, 0), hipR: j(-10, 0, 0),
        kneeL: j(14, 0, 0), kneeR: j(14, 0, 0),
        spine: j(-5, 0, 0),
        shoulderL: j(0, 0, 155), shoulderR: j(0, 0, -155),
        elbowL: j(-8, 0, 0), elbowR: j(-8, 0, 0),
      },
    },
    {
      // Descent: legs reach back down and start to fold for the
      // landing, arms sweep down and forward.
      t: 0.64, rootY: 0.1,
      joints: {
        hipL: j(-24, 0, 0), hipR: j(-24, 0, 0),
        kneeL: j(30, 0, 0), kneeR: j(30, 0, 0),
        spine: j(4, 0, 0),
        shoulderL: j(-24, 0, 26), shoulderR: j(-24, 0, -26),
        elbowL: j(-14, 0, 0), elbowR: j(-14, 0, 0),
      },
    },
    {
      // Landing absorption: back into a crouch like the loading
      // position (hips/knees flex to soak the force), arms forward
      // for balance — never a stiff straight-legged landing.
      t: 0.8, rootY: -0.17,
      joints: {
        hipL: j(-58, 0, 0), hipR: j(-58, 0, 0),
        kneeL: j(66, 0, 0), kneeR: j(66, 0, 0),
        spine: j(18, 0, 0), neck: j(-8, 0, 0),
        shoulderL: j(-34, 0, 10), shoulderR: j(-34, 0, -10),
        elbowL: j(-16, 0, 0), elbowR: j(-16, 0, 0),
      },
    },
    { t: 1, rootY: 0, joints: POSES.stand!.joints },
  ]),
  squatup: keyframedSampler([
    { t: 0, rootY: 0, joints: POSES.stand!.joints },
    { t: 0.45, rootY: -0.52, joints: POSES.squat!.joints },
    { t: 0.6, rootY: -0.52, joints: POSES.squat!.joints },
    { t: 1, rootY: 0, joints: POSES.stand!.joints },
  ]),
  pushdoor: keyframedSampler([
    { t: 0, rootY: 0, joints: POSES.stand!.joints },
    {
      t: 0.3, rootY: 0,
      joints: {
        shoulderR: j(-72, 0, -8), elbowR: j(-8, 0, 0),
        shoulderL: j(-60, 0, 10), elbowL: j(-10, 0, 0),
        spine: j(6, 0, 0),
      },
    },
    {
      // The push is driven by body weight: trunk leans in ~17° and
      // one leg steps into it — arms alone don't push a door.
      t: 0.55, rootY: -0.01,
      joints: {
        spine: j(17, 0, 0), hips: j(6, 0, 0),
        shoulderR: j(-84, 0, -6), elbowR: j(-2, 0, 0),
        shoulderL: j(-70, 0, 8), elbowL: j(-4, 0, 0),
        hipL: j(-20, 0, 0), kneeL: j(12, 0, 0),
        hipR: j(6, 0, 0), kneeR: j(4, 0, 0),
      },
    },
    {
      t: 0.8, rootY: -0.01,
      joints: {
        spine: j(13, 0, 0), hips: j(4, 0, 0),
        shoulderR: j(-80, 0, -6), elbowR: j(-5, 0, 0),
        shoulderL: j(-66, 0, 8), elbowL: j(-7, 0, 0),
        hipL: j(-16, 0, 0), kneeL: j(9, 0, 0),
        hipR: j(5, 0, 0), kneeR: j(3, 0, 0),
      },
    },
    { t: 1, rootY: 0, joints: POSES.stand!.joints },
  ]),
  opendoor: keyframedSampler([
    { t: 0, rootY: 0, joints: POSES.stand!.joints },
    {
      t: 0.28, rootY: 0,
      joints: { shoulderR: j(-66, 0, -10), elbowR: j(-12, 0, 0), neck: j(6, 0, 0) },
    },
    {
      t: 0.55, rootY: 0,
      joints: {
        shoulderR: j(-48, 0, -34), elbowR: j(-34, 0, 0),
        spine: j(2, -14, 0), neck: j(0, 10, 0),
      },
    },
    {
      // Pulling a door open ends with a step BACK out of the swing
      // path: the near leg retreats (hip extends), weight shifts
      // away from the door.
      t: 0.8, rootY: -0.01,
      joints: {
        shoulderR: j(-30, 0, -52), elbowR: j(-40, 0, 0),
        spine: j(0, -20, 0), neck: j(0, 12, 0),
        hipL: j(-10, 0, 0), kneeL: j(6, 0, 0),
        hipR: j(10, 0, 0), kneeR: j(10, 0, 0),
      },
    },
    { t: 1, rootY: 0, joints: POSES.stand!.joints },
  ]),
};

/** Library-facing sampler map: dyn-* id → canonical motion sampler. */
const DYNAMIC_SAMPLERS: Record<string, MotionSampler> = {};
for (const a of DYNAMIC_ACTIONS) {
  const s = MOTION_SAMPLERS[a.id.replace("dyn-", "")];
  if (s) DYNAMIC_SAMPLERS[a.id] = s;
}

/** Which clip actions loop while a timeline clip plays them (the rest
    play once across the clip and hold their end frame). */
const CLIP_MOTION_LOOP: Record<string, boolean> = {
  beckon: true, nod: true, shakehead: true, pray: true, tiptoe: true,
  sitstand: false, bendpick: false, turn: false, jump: false,
  squatup: false, pushdoor: false, opendoor: false, kneelrise: false,
};

/** Sample a procedural in-place clip action at a clip-local phase
    (0..1 across the clip; looping actions wrap). Used by the stage
    during playback. Returns null for non-procedural actions. */
export function sampleClipAction(actionId: string, phase01: number): SampledPose | null {
  const sampler = MOTION_SAMPLERS[actionId];
  if (!sampler) return null;
  const p = CLIP_MOTION_LOOP[actionId]
    ? ((phase01 % 1) + 1) % 1
    : Math.min(1, Math.max(0, phase01));
  return sampler(p);
}

/** Sample one frame of a dynamic action. Phase is 0..1 across the
    action's duration (loops wrap). Returns null for unknown ids. */
export function sampleDynamicAction(id: string, phase01: number): SampledPose | null {
  const sampler = DYNAMIC_SAMPLERS[id];
  if (!sampler) return null;
  const def = DYNAMIC_ACTIONS.find((a) => a.id === id);
  const p = def?.loop
    ? ((phase01 % 1) + 1) % 1
    : Math.min(1, Math.max(0, phase01));
  return sampler(p);
}

// ---------------------------------------------------------------------------
// Custom actions （文本生成 / 本地导入）: keyframed defs stored in the scene
// doc. Samplers are cached per def object so playback doesn't rebuild
// them every frame; a def edited in place (same object mutated) is not
// a supported pattern — defs are replaced wholesale.
// ---------------------------------------------------------------------------

const customSamplers = new WeakMap<object, (phase: number) => SampledPose>();

/** Sample a custom action def at a clip-local phase (0..1). Looping
    defs wrap; one-shot defs clamp and hold their end frame. */
export function sampleCustomAction(
  def: { loop: boolean; keyframes: PoseKey[] } | undefined | null,
  phase01: number,
): SampledPose | null {
  if (!def || !Array.isArray(def.keyframes) || def.keyframes.length === 0) return null;
  let sampler = customSamplers.get(def);
  if (!sampler) {
    sampler = keyframedSampler(def.keyframes);
    customSamplers.set(def, sampler);
  }
  const p = def.loop
    ? ((phase01 % 1) + 1) % 1
    : Math.min(1, Math.max(0, phase01));
  return sampler(p);
}

export interface MannequinRig {
  group: THREE.Group;
  joints: Record<JointName, THREE.Group>;
  basePoseId: string;
}

/** Embedded joint sphere of the grey dummy (ankle — the elbow / knee /
    hip fillers are ellipsoids sized per body profile; every filler is
    sunk into the limb volumes and closed over by both segments, so it
    reads as part of the moulded surface, not a ball stuck on the
    figure). */
function ball(r: number, mat: THREE.Material): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.SphereGeometry(r, 20, 14), mat);
  m.castShadow = true;
  return m;
}

/** Ellipsoid volume (unit sphere scaled per axis): deltoids, trapezius,
    kneecaps, fist masses. */
function ellipsoid(
  rx: number, ry: number, rz: number, mat: THREE.Material,
): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 18), mat);
  m.scale.set(rx, ry, rz);
  m.castShadow = true;
  m.receiveShadow = true;
  return m;
}

/**
 * Lathed volume from a (radius, y) profile, bottom point first. Unlike a
 * capped cylinder this has no flat top disc and no sharp rim: the profile
 * itself carries the bulges and the rounded closures, which is what makes
 * the torso plates and limbs read as moulded human forms. The mesh is
 * scaled per-axis by the caller for elliptical cross-sections.
 *
 * The control profile is resampled through a Catmull-Rom spline (56
 * points, 40 radial segments) before lathing: with the raw 9–10 control
 * points the surface kinked at every ring and the silhouette showed the
 * joins, which is a large part of why the figure kept reading as the
 * old segmented dummy on the user's screen even after the proportions
 * were retuned. The spline makes each part one continuous moulded
 * surface like the reference sculpt; y is re-clamped monotonic (the
 * profiles all run bottom → top) and the radius stays positive, so the
 * closures at the poles stay shut.
 */
function lathe(
  profile: ReadonlyArray<readonly [number, number]>,
  mat: THREE.Material,
): THREE.Mesh {
  const ctrl = profile.map(
    ([r, y]) => new THREE.Vector2(Math.max(r, 0.001), y),
  );
  let pts = ctrl;
  if (ctrl.length >= 3) {
    const sampled = new THREE.SplineCurve(ctrl).getPoints(56);
    let lastY = -Infinity;
    pts = sampled.map((p) => {
      lastY = Math.max(lastY, p.y);
      return new THREE.Vector2(Math.max(p.x, 0.001), lastY);
    });
  }
  const m = new THREE.Mesh(new THREE.LatheGeometry(pts, 40), mat);
  m.castShadow = true;
  m.receiveShadow = true;
  return m;
}

/**
 * Lathe whose elliptical cross-section varies along its height: each
 * profile row carries its own (sx, sz), and every vertex is scaled by
 * the (sx, sz) interpolated at its y, with normals recomputed after
 * the displacement. A plain lathe has ONE axis scale for the whole
 * part, which forces the torso into a single ellipse from hip to
 * shoulder — the female torso needs the ellipse itself to travel
 * (wide/flat at the hips, rounder at the waist, flatter at the bust),
 * so the whole chest→waist→hip run can be ONE continuous surface
 * instead of three stacked plates.
 */
function latheRingScaled(
  profile: ReadonlyArray<readonly [number, number, number, number]>,
  mat: THREE.Material,
): THREE.Mesh {
  const m = lathe(profile.map(([r, y]) => [r, y] as const), mat);
  const geo = m.geometry as THREE.BufferGeometry;
  const pos = geo.getAttribute("position");
  const rows = [...profile].sort((a, b) => a[1] - b[1]);
  const scaleAt = (y: number): readonly [number, number] => {
    const first = rows[0]!;
    const last = rows[rows.length - 1]!;
    if (y <= first[1]) return [first[2], first[3]];
    if (y >= last[1]) return [last[2], last[3]];
    for (let i = 0; i < rows.length - 1; i++) {
      const a = rows[i]!;
      const b = rows[i + 1]!;
      if (y >= a[1] && y <= b[1]) {
        const t = (y - a[1]) / Math.max(b[1] - a[1], 0.0001);
        return [a[2] + (b[2] - a[2]) * t, a[3] + (b[3] - a[3]) * t];
      }
    }
    return [last[2], last[3]];
  };
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    const [sx, sz] = scaleAt(y);
    pos.setX(i, pos.getX(i) * sx);
    pos.setZ(i, pos.getZ(i) * sz);
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  return m;
}

/**
 * Wedge foot: an extruded side profile — flat sole, high heel / ankle at
 * the back, top line sloping down to a rounded toe at the front (+Z).
 */
function buildFoot(mat: THREE.Material): THREE.Mesh {
  const s = new THREE.Shape();
  // Long flat wedge after the reference: ~0.27 m sole, low toe, the top
  // line sloping gently down from the ankle to a rounded toe (+Z after
  // the rotation below). Short stubby feet were another trait that made
  // the figure read as the old model when zoomed out.
  s.moveTo(-0.066, 0.002);
  s.lineTo(0.178, 0.002);
  s.quadraticCurveTo(0.202, 0.004, 0.19, 0.02);
  s.lineTo(0.07, 0.04);
  s.quadraticCurveTo(0.0, 0.058, -0.02, 0.082);
  s.lineTo(-0.056, 0.082);
  s.quadraticCurveTo(-0.07, 0.04, -0.066, 0.002);
  const geo = new THREE.ExtrudeGeometry(s, {
    depth: 0.078, steps: 1,
    bevelEnabled: true, bevelThickness: 0.008, bevelSize: 0.008, bevelSegments: 2,
  });
  // Shape +X (toe direction) → world +Z; extrusion → world X, recentered.
  geo.rotateY(-Math.PI / 2);
  geo.translate(0.047, 0, 0);
  const m = new THREE.Mesh(geo, mat);
  m.castShadow = true;
  m.receiveShadow = true;
  return m;
}

function shaded(hex: string, f: number): string {
  const c = new THREE.Color(hex);
  c.multiplyScalar(f);
  return `#${c.getHexString()}`;
}

/** Body build of a grey dummy, after the two four-view references
    the user pinned as the models on 2026-11-17 (male:
    media-generation-0-3ab32369…, female:
    media-generation-0-89e50b5e…). The two references are different
    KINDS of figure and are built differently:
    - male: an articulated sculpt of LARGE moulded segments fitted
      TIGHT — a broad chest block whose under-curve nests over a
      full rounded abdomen block, the abdomen tucking into a
      brief-like pelvis, big domed deltoid caps, a trapezius slope,
      thick tapered limbs and a proud round kneecap. His seams are
      the references' own form boundaries (hairline shadows where
      one moulded volume nests into the next), never floating gaps:
      earlier builds paired this chest with a narrow drum abdomen
      and thin limbs on exposed beads, which is what read as
      "assembled from spare parts" on the user's screen.
    - female: a SMOOTH figure with no segment boundaries at all —
      one continuous lathed torso surface (chest→waist→hips flowing
      out of the pelvis, see torsoProfile) with two soft bust mounds
      displaced out of that surface itself; shoulders ≈ 13% narrower
      with smaller deltoids; waist clearly narrower than the hips
      (waist/hip ≈ 0.63); pelvis wider, rounder and SMOOTH — one
      continuous moulded hip form with a rounded bottom, no
      brief/underwear shape and no point (the reference drawing
      shows a brief; the user explicitly overruled it — 「就是一个
      模型」, no underwear); slimmer neck, arms and shins, fuller
      thighs relative to the arms, smaller fists and feet, and a
      flush kneecap that draws no outline. */
export type BodyType = "male" | "female";

interface BodyProfile {
  /** Female: the ONE continuous torso surface (see
      latheRingScaled): rows of (radius, y, scaleX, scaleZ) in
      spine-local space, bottom first — bottom rows buried inside
      the pelvis with radii matched at the junction, top rows
      carrying the shoulder slope into the neck. Male: null (he is
      built from chest + abdomen segments, below). */
  torsoProfile: ReadonlyArray<readonly [number, number, number, number]> | null;
  /** Male: chest / abdomen segment profiles (plain lathes, scaled
      by chestSX/SZ and abdomenSX/SZ). Female: null. */
  chestProfile: ReadonlyArray<readonly [number, number]> | null;
  chestSX: number;
  chestSZ: number;
  /** Male (2026-11-17, measured rebuild): ring-scaled chest profile
      (radius, y, scaleX, scaleZ) — the chest block and the
      trapezius slope up to the neck are ONE lathed mass, the way
      the pinned reference is sculpted. The previous build stacked
      a separate ellipsoid "trapezius" on top of a barrel chest:
      on screen that ellipsoid read as a flat collar disc around
      the neck and the barrel read as a pot, which is the bulk of
      what the user kept calling "still the old dummy". When set,
      it replaces chestProfile/chestSX/chestSZ. Female: null. */
  chestRings: ReadonlyArray<readonly [number, number, number, number]> | null;
  abdomenProfile: ReadonlyArray<readonly [number, number]> | null;
  abdomenSX: number;
  abdomenSZ: number;
  /** Ring-scaled pelvis (rows of radius, y, scaleX, scaleZ): used
      by the female, whose pelvis and torso share ONE silhouette
      curve (see FEMALE_PROFILE) — the pelvis rows continue up into
      the torso's height range along that same curve and the torso's
      bottom rows follow it too, 1–3 mm proud, so the two surfaces
      meet tangent instead of intersecting in a crease ring at the
      hip. Male: null (plain lathe pelvis). */
  pelvisRings: ReadonlyArray<readonly [number, number, number, number]> | null;
  /** Separate trapezius mound — now null for BOTH bodies: on the
      male it read as a collar disc around the neck (his slope is
      built into the chestRings top rows instead), and on the
      female her torso's top rows already carry the slope. Kept as
      a field so a future body type can still opt into one. */
  trap: readonly [number, number, number] | null;
  pelvisProfile: ReadonlyArray<readonly [number, number]>;
  pelvisSX: number;
  pelvisSZ: number;
  neckR: number;
  headSX: number;
  headSY: number;
  headSZ: number;
  shoulderX: number;
  deltoid: readonly [number, number, number];
  /** Deltoid centre height in shoulder-local space. The male
      reference's deltoid cap sits HIGH, its top merging into the
      trapezius slope; sunk at −0.08 it read as a ball pinned to
      the arm's side. */
  deltoidY: number;
  upperR: number;
  foreR: number;
  fistS: number;
  hipX: number;
  thighR: number;
  shinR: number;
  footSX: number;
  footSZ: number;
  bust: boolean;
  /** Kneecap ellipsoid (rx, ry, rz) and its forward offset. The male
      reference has a proud round kneecap disc; the female knee is
      smooth, so hers is nearly flush and draws no outline. */
  kneeCap: readonly [number, number, number];
  kneeCapZ: number;
  /** Joint filler radii (elbow / knee / hip / ankle). These are NOT
      exposed ball joints: each is sized to the limb cross-section at
      its pivot and both neighbouring segments close over it at near
      full radius, so the silhouette runs through the joint as one
      smooth moulded bulge instead of pinching to a bead strung
      between two cylinders — the "assembled dummy" look the user
      kept rejecting. */
  elbowJoint: number;
  kneeJoint: number;
  hipJoint: number;
  ankleJoint: number;
}

const MALE_PROFILE: BodyProfile = {
  // Measured off the pinned male four-view (silhouette scan of the
  // FRONT / SIDE panels, widths in metres at 1.75 m figure height):
  // head 0.170 wide; chest block ≈ 0.39 wide × ≈ 0.25 deep (the
  // side panel's torso span is 0.26–0.28 — the old build's chest
  // was only 0.184 deep, a flat barrel); abdomen 0.238–0.253 wide
  // (the old 0.298 block was 20% too wide and erased the
  // chest→waist taper); pelvis 0.345 wide × 0.183 deep; thigh
  // 0.149 tapering to 0.116; shin 0.101–0.110; upper arm ≈ 0.10.
  // Structure after the reference: the chest is one mass whose top
  // rows slope up into the neck (no separate trapezius disc), its
  // under-curve tucks over a distinctly narrower abdomen, and the
  // abdomen tucks into the brief pelvis.
  torsoProfile: null,
  chestProfile: null, chestSX: 1, chestSZ: 1,
  // Bottom rows retuned 2026-11-17 (photo match): the underside is
  // now a SHALLOW dish — the radius jumps to 0.108 within 18 mm of
  // the bottom pole instead of climbing a deep cone to y 0.21. The
  // deep cone is what read as a floating gap over the abdomen in
  // the user's close-up: a shadowed under-curve band between two
  // domes. The reference chest is a block whose bottom edge sits
  // right under the pecs, with the abdomen tucked up into it.
  chestRings: [
    [0.001, 0.124, 1.0, 0.82], [0.07, 0.128, 1.18, 0.88],
    [0.108, 0.142, 1.26, 0.87], [0.128, 0.175, 1.3, 0.85],
    [0.138, 0.22, 1.31, 0.85], [0.145, 0.29, 1.31, 0.85],
    [0.148, 0.35, 1.31, 0.85],
    [0.146, 0.41, 1.3, 0.84], [0.138, 0.455, 1.26, 0.82],
    [0.118, 0.485, 1.18, 0.8], [0.082, 0.505, 1.08, 0.78],
    [0.045, 0.518, 1.0, 0.76], [0.001, 0.524, 1.0, 0.75],
  ],
  // Abdomen top flattened to match: a low wide dome (0.115 wide
  // already at y 0.14) that disappears INTO the chest's shallow
  // dish, so the visible seam is the reference's hairline under
  // the pec shelf — not a groove between two stacked drums.
  // Depth scale 0.78 keeps its front inside the dish's depth.
  abdomenProfile: [
    [0.001, -0.014], [0.06, -0.011], [0.095, 0.004], [0.112, 0.038],
    [0.122, 0.085], [0.123, 0.12], [0.115, 0.14], [0.098, 0.158],
    [0.001, 0.172],
  ],
  abdomenSX: 1.0, abdomenSZ: 0.78,
  pelvisRings: null,
  trap: null,
  pelvisProfile: [
    [0.001, -0.105], [0.045, -0.102], [0.075, -0.088], [0.105, -0.055],
    [0.128, -0.01], [0.142, 0.035], [0.144, 0.065], [0.128, 0.082],
    [0.09, 0.093], [0.001, 0.097],
  ],
  pelvisSX: 1.2, pelvisSZ: 0.66,
  neckR: 1, headSX: 1, headSY: 1, headSZ: 1,
  shoulderX: 0.212,
  deltoid: [0.088, 0.125, 0.086],
  deltoidY: -0.055,
  upperR: 1, foreR: 1, fistS: 0.9,
  hipX: 0.105, thighR: 0.82, shinR: 0.85,
  footSX: 1, footSZ: 1,
  bust: false,
  // Shallower lens (rz 0.013, sitting at z 0.032): the old cap
  // (rz 0.022 at z 0.036) stood 15 mm proud of the knee filler and
  // drew its own outline ring — the "button on the leg" in the
  // user's close-up. The reference patella is a low dome that
  // swells out of the knee, not a disc pasted on it.
  kneeCap: [0.046, 0.052, 0.013], kneeCapZ: 0.032,
  elbowJoint: 0.044, kneeJoint: 0.043, hipJoint: 0.055, ankleJoint: 0.026,
};

const FEMALE_PROFILE: BodyProfile = {
  // Continuous torso, female proportions: wide flat hips emerging
  // out of the pelvis dome (radii matched at the junction so the
  // silhouette is one curve), a real waist at y 0.175–0.215 (0.245 m
  // wide against the 0.39 m pelvis), the bust line at y 0.325, then
  // the chest sloping into the neck — the shoulder slope is built
  // into the top rows (half-width holds ~0.13 out to y 0.465 before
  // narrowing to the neck). The approved female four-view is a
  // genuinely SLIM figure — the earlier pass only narrowed the male
  // numbers a few percent and the result still read as the same
  // chunky dummy, which the user called out as "nothing changed".
  // Waist / hip / arm rows retuned 2026-11-17 from a silhouette
  // scan of the pinned female four-view (metres at 1.75 m): waist
  // 0.205–0.228 (was 0.240–0.245), pelvis 0.344 (was 0.390),
  // bust-line depth 0.227, waist depth 0.193, pelvis depth 0.213.
  // Bottom rows rewritten 2026-11-17 (photo match): they now follow
  // the SAME silhouette curve as pelvisRings below (half-widths:
  // hip 0.164 → 0.153 at the old junction height → waist 0.108),
  // sitting 1–3 mm proud of the pelvis surface through the overlap
  // zone. Before, the torso bottom (half-width 0.167 at the pelvis's
  // top edge, where the pelvis dome had already closed to 0.10)
  // crossed the dome at a hard angle and drew the crease ring the
  // user kept pointing at — two surfaces following one curve meet
  // tangent and the ring disappears.
  torsoProfile: [
    [0.001, -0.04, 1.05, 0.8], [0.075, -0.038, 1.08, 0.8],
    [0.125, -0.034, 1.09, 0.8], [0.15, -0.028, 1.1, 0.8],
    [0.144, 0.0, 1.11, 0.805], [0.137, 0.015, 1.115, 0.81],
    [0.131, 0.03, 1.13, 0.84], [0.124, 0.045, 1.16, 0.79],
    [0.102, 0.11, 1.19, 0.9],
    [0.096, 0.175, 1.12, 0.88], [0.094, 0.215, 1.13, 0.87],
    [0.106, 0.27, 1.22, 0.8], [0.115, 0.325, 1.24, 0.8],
    [0.11, 0.385, 1.25, 0.78], [0.102, 0.435, 1.28, 0.76],
    [0.1, 0.465, 1.3, 0.78], [0.072, 0.49, 1.22, 0.78],
    [0.038, 0.512, 1.15, 0.8], [0.001, 0.52, 1.1, 0.8],
  ],
  chestProfile: null, chestSX: 1, chestSZ: 1,
  chestRings: null,
  abdomenProfile: null, abdomenSX: 1, abdomenSZ: 1,
  pelvisRings: [
    [0.001, -0.098, 1.02, 0.72], [0.052, -0.096, 1.1, 0.79],
    [0.088, -0.086, 1.1, 0.8], [0.117, -0.058, 1.1, 0.795],
    [0.137, -0.018, 1.1, 0.796], [0.148, 0.028, 1.1, 0.797],
    [0.149, 0.058, 1.1, 0.798], [0.142, 0.084, 1.1, 0.803],
    [0.132, 0.115, 1.115, 0.81], [0.1, 0.135, 1.12, 0.83],
    [0.001, 0.145, 1.1, 0.8],
  ],
  trap: null,
  // Smooth pelvis: one continuous rounded hip form — full at the hip
  // line, curving gently under to a broad rounded bottom. No brief
  // point, no underwear seam (user instruction).
  pelvisProfile: [
    [0.001, -0.098], [0.052, -0.096], [0.088, -0.086], [0.117, -0.058],
    [0.137, -0.018], [0.148, 0.028], [0.149, 0.058], [0.139, 0.084],
    [0.094, 0.095], [0.001, 0.097],
  ],
  pelvisSX: 1.1, pelvisSZ: 0.72,
  neckR: 0.86, headSX: 0.9, headSY: 0.96, headSZ: 0.93,
  shoulderX: 0.178,
  // Smaller and higher (2026-11-17, photo match): at rx 0.052 the
  // cap overhung her 0.039-radius upper arm by 13 mm and read as a
  // separate ball capped on the arm; at 0.046 sitting at −0.065 its
  // lower curve runs into the arm's fuller root (see mkArm) and
  // the shoulder flows the way the reference's does.
  deltoid: [0.046, 0.085, 0.046],
  deltoidY: -0.065,
  // Arms measured off her four-view: upper arm ≈ 0.074 m across,
  // forearm ≈ 0.065 — the previous 0.72 / 0.70 scales rendered
  // them ≈ 40% too thick, the main reason she still read as the
  // same chunky dummy in a dress of narrower torso numbers.
  upperR: 0.54, foreR: 0.58, fistS: 0.62,
  hipX: 0.112, thighR: 0.88, shinR: 0.78,
  footSX: 0.89, footSZ: 0.94,
  bust: true,
  kneeCap: [0.026, 0.03, 0.008], kneeCapZ: 0.03,
  elbowJoint: 0.027, kneeJoint: 0.04, hipJoint: 0.052, ankleJoint: 0.024,
};

/** Scale the radii of a lathe profile (limb / neck thickness). */
function scaleProfile(
  profile: ReadonlyArray<readonly [number, number]>,
  f: number,
): ReadonlyArray<readonly [number, number]> {
  return f === 1 ? profile : profile.map(([r, y]) => [r * f, y] as const);
}

/**
 * Builds the grey artist's dummy after the two four-view references
 * the user pinned as the models on 2026-11-17 (front / 3-4 / side /
 * back for each sex; see BodyProfile). The male is an articulated
 * sculpt of large moulded segments fitted tight (chest over abdomen
 * over brief pelvis, domed deltoid caps, proud kneecaps); the female
 * is one smooth continuous figure (single torso surface out of a
 * smooth pelvis, bust displaced out of that surface, no brief). All
 * lathed parts are spline-resampled so each reads as one continuous
 * moulded surface, not a stack of kinked rings; every limb segment
 * reaches past its joint pivot into the next segment and closes at
 * near full radius over a joint filler sized to the limb, so no
 * silhouette pinches to a bead at elbows or knees. Head is an egg
 * measured off the reference silhouette (0.170 m wide × 0.257 m
 * tall, ratio ~0.66). Limbs are lathed with a strong taper (thick
 * at the root, thin at the wrist / ankle, calf bulge on the shin).
 * Hands are fists (knuckle + curled finger masses + thumb), feet
 * are wedges. Male and female use different BodyProfiles (see
 * above) on the SAME joint pivots, so poses / gait / actions are
 * shared. Unit proportions for a 1.75 m figure; the root group is
 * scaled by heightM / 1.75. Faces +Z. The element's own color never
 * tints the figure. Joint pivots keep the exact positions the pose
 * presets and gait were tuned against.
 */
export function buildMannequin(
  _color: string,
  heightM: number,
  bodyType: BodyType = "male",
): MannequinRig {
  const P = bodyType === "female" ? FEMALE_PROFILE : MALE_PROFILE;
  const root = new THREE.Group();
  // Colour calibrated against the user's approved four-view sculpts:
  // a mid neutral grey, softly lit. Three rounds missed in opposite
  // directions: #5b5e61 rendered a step too dark, #96979a blew out
  // to near-white under this stage's key light + ACES, and #6f7275
  // STILL rendered pale in the user's own screenshots (their stage
  // runs the "day" hemi boost, brighter than the audit's framing).
  // #5e6165 with roughness 0.68 lands on the reference's lit grey
  // under that brighter rig. The
  // element's own color never tints it, and selection never dyes
  // it — selection is outline-only (StageCanvas). ONE material for
  // the whole figure, joint fillers included: a second, darker
  // material on the fillers is what used to make them read as beads
  // strung on the limbs.
  const matBody = new THREE.MeshStandardMaterial({
    color: "#5e6165", roughness: 0.68, metalness: 0.0, envMapIntensity: 0.22,
  });

  const hipsG = new THREE.Group();
  hipsG.position.y = 0.92;
  root.add(hipsG);
  // Pelvis from the body profile: the male keeps the reference's
  // brief-like plate narrowing to a rounded point; the female pelvis
  // is one smooth continuous hip form with a broad rounded bottom —
  // no brief shape (user instruction).
  // Female pelvis is ring-scaled: its rows continue past the old
  // top edge up into the torso's height range along the shared
  // silhouette curve (see FEMALE_PROFILE), so hip → waist is one
  // tangent surface run instead of a dome intersecting the torso.
  const pelvis = P.pelvisRings
    ? latheRingScaled(P.pelvisRings, matBody)
    : lathe(P.pelvisProfile, matBody);
  if (!P.pelvisRings) pelvis.scale.set(P.pelvisSX, 1, P.pelvisSZ);
  hipsG.add(pelvis);

  const spineG = new THREE.Group();
  spineG.position.y = 0.1;
  hipsG.add(spineG);
  if (P.torsoProfile) {
    // FEMALE torso: ONE continuous surface from inside the pelvis to
    // the neck base, after her pinned four-view — that figure has no
    // chest plate, no abdomen segment and no waist seam at all.
    // Every earlier female build reused the male's three stacked
    // plates with narrower numbers, so on screen she still read as
    // the same assembled dummy; this is the structural difference
    // the user kept asking where the changes went. The profile's
    // radius AND ellipse travel together (see latheRingScaled):
    // wide flat hips emerging out of the pelvis dome (radii matched
    // at the junction so the silhouette is one curve), a real waist,
    // the bust line, then the chest sloping into the neck — the
    // shoulder slope is built into the top rows, so she needs no
    // separate trapezius collar. The bottom of the lathe is buried
    // inside the pelvis volume, so no seam ring can open at the hip.
    const torso = latheRingScaled(P.torsoProfile, matBody);
    if (P.bust && heightM >= 1.58) {
      // Bust (adult builds only — child/teen-height figures stay
      // flat-chested): displaced OUT OF the torso surface itself —
      // two smooth gaussian mounds pushed forward at (±0.058,
      // 0.312), part of the same mesh and the same normals, so
      // there is no rim, no intersection line and nothing pasted
      // on. Every separate-volume attempt failed on screen: two
      // ellipsoids read as discs, one wide ellipsoid read as a
      // shelf bar, two sunk ellipsoids still showed their full
      // round outlines as balls on the chest (audit close-up).
      // A bump in the surface itself cannot draw its own outline.
      const tp = torso.geometry.getAttribute("position");
      for (let i = 0; i < tp.count; i++) {
        const vx = tp.getX(i);
        const vy = tp.getY(i);
        const vz = tp.getZ(i);
        if (vz <= 0) continue;
        let bump = 0;
        for (const cx of [0.058, -0.058]) {
          const dx = (vx - cx) / 0.052;
          const dy = (vy - 0.312) / 0.058;
          bump += Math.exp(-(dx * dx + dy * dy) * 1.6);
        }
        tp.setZ(i, vz + 0.026 * Math.min(bump, 1));
      }
      tp.needsUpdate = true;
      torso.geometry.computeVertexNormals();
    }
    spineG.add(torso);
  } else if (P.abdomenProfile && (P.chestRings || P.chestProfile)) {
    // MALE torso: the pinned reference's segments, fitted TIGHT the
    // way the sculpt fits — each volume nests into the next, so the
    // seams are the reference's own form boundaries, never floating
    // shadow gaps.
    // Abdomen: a rounded block measured at 0.248 m wide × 0.193 m
    // deep — distinctly narrower than the chest (the previous
    // 0.298 m block erased the taper), its flattened top reaching
    // UP to y 0.172 inside the chest's shallow under-dish and its
    // rounded bottom DOWN to y −0.014 inside the pelvis dome.
    const abdomen = lathe(P.abdomenProfile, matBody);
    abdomen.scale.set(P.abdomenSX, 1, P.abdomenSZ);
    spineG.add(abdomen);
    // Chest: ONE ring-scaled lathe from the under-curve (y 0.128,
    // overlapping the abdomen's top) up through the pectoral block
    // (0.388 wide × 0.252 deep — the old z-squashed lathe was only
    // 0.184 deep, a flat barrel) and on up the trapezius slope into
    // the neck base. The slope is part of the chest mass itself:
    // the separate ellipsoid "trapezius" of earlier builds sat on
    // the chest like a collar disc around the neck, the single
    // most visible non-reference feature in the user's screenshots.
    if (P.chestRings) {
      spineG.add(latheRingScaled(P.chestRings, matBody));
    } else if (P.chestProfile) {
      const chest = lathe(P.chestProfile, matBody);
      chest.scale.set(P.chestSX, 1, P.chestSZ);
      spineG.add(chest);
    }
  }
  // Trapezius: currently unused by both profiles (null) — the
  // shoulder slope is built into each torso's own top rows; a
  // separate mound read as a collar ring around the neck.
  if (P.trap) {
    const trapezius = ellipsoid(P.trap[0], P.trap[1], P.trap[2], matBody);
    trapezius.position.set(0, 0.478, -0.002);
    spineG.add(trapezius);
  }

  const neckG = new THREE.Group();
  neckG.position.y = 0.56;
  spineG.add(neckG);
  // Short slim neck with a WIDE base flowing into the trapezius —
  // the base flare (0.056) is what keeps the head from reading as a
  // peg stuck into the chest. The female neck is ~14% slimmer
  // (profile radii scaled).
  const neck = lathe(scaleProfile([
    [0.001, -0.1], [0.05, -0.098], [0.056, -0.07], [0.049, -0.03],
    [0.041, 0.0], [0.039, 0.015], [0.001, 0.02],
  ], P.neckR), matBody);
  neckG.add(neck);
  // Egg head measured off the reference photo (image-333, silhouette
  // scan): head width 0.092–0.095 of figure height, height ≈ 0.14 —
  // a width/height ratio of ~0.67. The previous head was 0.147 m wide
  // × 0.27 m tall (ratio 0.54): too narrow and too tall, a pin head
  // that by itself kept the figure reading as the old dummy. Now
  // 0.170 m wide × 0.257 m tall (ratio 0.66), widest just above the
  // middle, smooth rounded chin and domed top, no jaw corners.
  const head = lathe([
    [0.001, -0.045], [0.034, -0.043], [0.056, -0.032], [0.072, -0.01],
    [0.081, 0.025], [0.085, 0.07], [0.084, 0.11], [0.077, 0.148],
    [0.063, 0.18], [0.042, 0.2], [0.02, 0.209], [0.001, 0.212],
  ], matBody);
  head.scale.set(P.headSX, P.headSY, P.headSZ);
  // Seated 18 mm lower than the first builds: both references carry
  // the head LOW, chin close over the trapezius slope — the earlier
  // perch left a visible neck stalk between head and shoulders.
  head.position.y = -0.018;
  neckG.add(head);

  const mkArm = (side: 1 | -1) => {
    const shoulder = new THREE.Group();
    shoulder.position.set(P.shoulderX * side, 0.47, 0);
    spineG.add(shoulder);
    // Deltoid cap: a tall ellipsoid sunk DEEP into the upper arm
    // (centre at the profile's deltoidY, most of its bulk inside the
    // arm's top radius) so the two read as one moulded mass — the
    // reference's rounded shoulder. Sitting higher it showed its
    // own round outline against the chest, a ball perched on the
    // arm; sunk, only the shoulder's outer curve survives. Female
    // deltoids are smaller and the shoulder pivots sit ~13% closer
    // in (narrower shoulders).
    const deltoid = ellipsoid(P.deltoid[0], P.deltoid[1], P.deltoid[2], matBody);
    deltoid.position.set(0, P.deltoidY, 0);
    shoulder.add(deltoid);
    // Upper arm: lathed, thick at the deltoid (0.077 radius at the
    // root — full enough that the deltoid cap's lower curve runs
    // into it instead of overhanging a narrower cylinder), tapering
    // to the elbow — and reaching PAST the elbow pivot (-0.322 vs the
    // pivot at -0.30), closing at NEAR FULL radius (0.045 at -0.298)
    // instead of pinching to a point over the joint: the pinch is
    // what made every joint read as separate cylinders strung on a
    // ball. The elbow filler is sized to the limb (see BodyProfile),
    // so the silhouette runs through the joint as one moulded bulge.
    const upper = lathe(scaleProfile([
      [0.001, -0.322], [0.034, -0.319], [0.045, -0.298], [0.052, -0.25],
      [0.06, -0.18], [0.068, -0.11], [0.075, -0.05], [0.077, -0.015],
      [0.05, 0.0], [0.001, 0.002],
    ], P.upperR), matBody);
    shoulder.add(upper);
    const elbow = new THREE.Group();
    elbow.position.y = -0.3;
    shoulder.add(elbow);
    elbow.add(ellipsoid(P.elbowJoint, P.elbowJoint * 1.08, P.elbowJoint, matBody));
    // Forearm: lathed, full at the elbow (0.058), tapering hard to a
    // slim wrist like the references; its top reaches 0.024 ABOVE the
    // elbow pivot at near full radius, up inside the upper arm's
    // extension, so the two volumes overlap through the joint in any
    // bend. Its wrist end likewise closes full (0.032 at -0.258) so
    // the fist grows out of the forearm instead of hanging off a
    // pinched stalk.
    const fore = lathe(scaleProfile([
      [0.001, -0.262], [0.032, -0.258], [0.04, -0.23], [0.05, -0.16],
      [0.056, -0.09], [0.058, -0.03], [0.05, 0.0], [0.046, 0.014],
      [0.001, 0.024],
    ], P.foreR), matBody);
    elbow.add(fore);
    // Closed fist as ONE moulded mass after the reference: a single
    // rounded volume with a small thumb on the inner-front side. The
    // old two stacked ellipsoids (knuckle block + finger mass) drew
    // a seam line across the fist and read as assembled parts.
    const fist = new THREE.Group();
    fist.position.y = -0.265;
    const fistMass = ellipsoid(0.053, 0.08, 0.056, matBody);
    fistMass.position.y = -0.062;
    fist.add(fistMass);
    const thumb = ellipsoid(0.016, 0.03, 0.018, matBody);
    thumb.position.set(-0.034 * side, -0.05, 0.024);
    thumb.rotation.z = 0.35 * side;
    fist.add(thumb);
    fist.scale.setScalar(P.fistS);
    elbow.add(fist);
    return { shoulder, elbow };
  };
  const armL = mkArm(1);
  const armR = mkArm(-1);

  const mkLeg = (side: 1 | -1) => {
    const hip = new THREE.Group();
    hip.position.set(P.hipX * side, -0.03, 0);
    hipsG.add(hip);
    hip.add(ellipsoid(P.hipJoint, P.hipJoint * 0.95, P.hipJoint, matBody));
    // Thigh: lathed, full at the hip (0.090 radius), tapering steadily
    // to the knee — and reaching PAST the knee pivot (-0.452 vs the
    // pivot at -0.43), closing at near full radius (0.052 at -0.424)
    // over the knee filler, so the leg's silhouette runs continuous
    // through the knee instead of pinching at a joint ball.
    const thigh = lathe(scaleProfile([
      [0.001, -0.452], [0.04, -0.448], [0.052, -0.424], [0.056, -0.38],
      [0.065, -0.298], [0.076, -0.198], [0.086, -0.098], [0.09, -0.028],
      [0.062, -0.008], [0.001, -0.002],
    ], P.thighR), matBody);
    thigh.scale.set(1, 1, 0.95);
    hip.add(thigh);
    const knee = new THREE.Group();
    knee.position.y = -0.43;
    hip.add(knee);
    knee.add(ellipsoid(P.kneeJoint, P.kneeJoint * 1.05, P.kneeJoint, matBody));
    // Kneecap from the body profile: a proud round disc on the male
    // (his reference's most visible joint feature), nearly flush on
    // the female so her knee stays smooth.
    const kneecap = ellipsoid(P.kneeCap[0], P.kneeCap[1], P.kneeCap[2], matBody);
    kneecap.position.set(0, -0.005, P.kneeCapZ);
    knee.add(kneecap);
    // Shin: lathed with a calf bulge high up (0.064 radius), tapering
    // to a thin ankle; its top reaches 0.02 ABOVE the knee pivot at
    // near full radius, up inside the thigh's extension, mirroring
    // the forearm; the ankle end closes fuller too (0.03 at -0.417).
    const shin = lathe(scaleProfile([
      [0.001, -0.422], [0.03, -0.417], [0.036, -0.37], [0.044, -0.278],
      [0.057, -0.168], [0.064, -0.088], [0.058, -0.028], [0.05, 0.01],
      [0.001, 0.02],
    ], P.shinR), matBody);
    knee.add(shin);
    const ankle = ball(P.ankleJoint, matBody);
    ankle.position.y = -0.415;
    knee.add(ankle);
    // Wedge foot: sole on the ground, toe forward (+Z). Female feet
    // are narrower and a touch shorter.
    const foot = buildFoot(matBody);
    foot.scale.set(P.footSX, 1, P.footSZ);
    foot.position.set(0, -0.455, -0.005);
    knee.add(foot);
    return { hip, knee };
  };
  const legL = mkLeg(1);
  const legR = mkLeg(-1);

  const s = heightM / 1.75;
  root.scale.setScalar(s);

  return {
    group: root,
    basePoseId: "stand",
    joints: {
      hips: hipsG,
      spine: spineG,
      neck: neckG,
      shoulderL: armL.shoulder,
      elbowL: armL.elbow,
      shoulderR: armR.shoulder,
      elbowR: armR.elbow,
      hipL: legL.hip,
      kneeL: legL.knee,
      hipR: legR.hip,
      kneeR: legR.knee,
    },
  };
}

/** Applies a pose + optional procedural gait/wave overlays to a rig.
    `gaitAmp` scales the gait swing (locomotion variants: 散步 small,
    快走 large); 1 = the classic walk overlay. `gaitAction` is the
    governing clip's action id: "run" switches to the dedicated
    running overlay and "walk-back" reverses the step phase — the
    numbers mirror gaitSampler above (radians here, degrees there)
    and follow the same published gait kinematics. */
export function applyPose(
  rig: MannequinRig,
  poseId: string,
  jointOverrides: Partial<Record<JointName, Vec3>> | undefined,
  gaitPhase: number | null,
  wavePhase: number | null,
  gaitAmp = 1,
  gaitAction: string | null = null,
): { rootY: number; rootPitchDeg: number } {
  const def = POSES[poseId] ?? POSES.stand!;
  const merged: Partial<Record<JointName, Vec3>> = { ...def.joints, ...(jointOverrides ?? {}) };
  (Object.keys(rig.joints) as JointName[]).forEach((name) => {
    const g = rig.joints[name];
    const v = merged[name] ?? { x: 0, y: 0, z: 0 };
    g.rotation.set(v.x * D2R, v.y * D2R, v.z * D2R);
  });
  let gaitBob = 0;
  if (gaitPhase != null) {
    if (gaitAction === "run") {
      // Real running, not sped-up walking: the trunk tips ~14°
      // forward, elbows lock near 90° and pump fore-aft OPPOSITE
      // the same-side leg, the hip swing is asymmetric (+19°
      // extension at toe-off, -57° flexion at terminal swing), the
      // swinging knee folds past 100° while the planted knee keeps
      // a ~22° spring bend, and the body bounces twice per cycle.
      // The trunk / neck / elbow terms NORMALISE the joint to the
      // run base posture (the POSES.run values gaitSampler builds
      // from) instead of adding on top of whatever base pose the
      // clip carries: adding a flat -75° elbow fold over the run
      // pose's own -88° folded the forearms to ≈ -170° (owner
      // report 2026-11-18: 跑步手臂摆动姿势有问题), and the +14°
      // trunk tip doubled to ≈ 28° the same way. Normalising keeps
      // every caller (roam passes pose "run", the timeline passes
      // the element's own pose) at the same correct totals.
      const s = Math.sin(gaitPhase);
      const c = Math.cos(gaitPhase);
      const normX = (name: JointName, targetDeg: number) =>
        targetDeg * D2R - (merged[name]?.x ?? 0) * D2R;
      rig.joints.spine.rotation.x += normX("spine", 14);
      rig.joints.neck.rotation.x += normX("neck", -8);
      rig.joints.hipL.rotation.x += s * 0.66 - 0.33;
      rig.joints.hipR.rotation.x += -s * 0.66 - 0.33;
      rig.joints.kneeL.rotation.x += Math.max(0, -c) * 1.83 + Math.max(0, c) * 0.38;
      rig.joints.kneeR.rotation.x += Math.max(0, c) * 1.83 + Math.max(0, -c) * 0.38;
      rig.joints.shoulderL.rotation.x += normX("shoulderL", 0) - s * 0.59 - 0.07;
      rig.joints.shoulderR.rotation.x += normX("shoulderR", 0) + s * 0.59 - 0.07;
      rig.joints.elbowL.rotation.x += normX("elbowL", -88) - Math.max(0, s) * 0.24;
      rig.joints.elbowR.rotation.x += normX("elbowR", -88) - Math.max(0, -s) * 0.24;
      rig.joints.hips.rotation.y += s * 0.07;
      rig.joints.spine.rotation.y -= s * 0.07;
      rig.joints.spine.rotation.z += s * 0.056;
      gaitBob = 0.005 - Math.cos(gaitPhase * 2) * 0.03;
    } else {
      const s = Math.sin(gaitPhase) * (gaitAction === "walk-back" ? -1 : 1);
      const c = Math.cos(gaitPhase);
      rig.joints.hipL.rotation.x += s * 0.55 * gaitAmp;
      rig.joints.hipR.rotation.x -= s * 0.55 * gaitAmp;
      rig.joints.kneeL.rotation.x += Math.max(0, gaitAction === "walk-back" ? c : -c) * 0.9 * gaitAmp;
      rig.joints.kneeR.rotation.x += Math.max(0, gaitAction === "walk-back" ? -c : c) * 0.9 * gaitAmp;
      rig.joints.shoulderL.rotation.x -= s * 0.42 * gaitAmp;
      rig.joints.shoulderR.rotation.x += s * 0.42 * gaitAmp;
      // The elbow closes a little as its arm drives forward (the
      // left arm is forward at s > 0, the right at s < 0): with the
      // elbow frozen at its base bend the swing read as a stiff
      // pendulum (owner report 2026-11-18: 走路手臂摆动姿势有问题).
      // gaitSampler adds the same pump in degrees.
      rig.joints.elbowL.rotation.x -= Math.max(0, s) * 0.17 * gaitAmp;
      rig.joints.elbowR.rotation.x -= Math.max(0, -s) * 0.17 * gaitAmp;
      rig.joints.spine.rotation.z += Math.sin(gaitPhase) * 0.045 * gaitAmp;
      // Centre of mass rises and falls twice per cycle (~5 cm in
      // real walking, scaled down here), lowest at double support.
      gaitBob = -Math.cos(gaitPhase * 2) * 0.012 * gaitAmp;
    }
  }
  if (wavePhase != null) {
    rig.joints.elbowR.rotation.z += Math.sin(wavePhase) * 0.42;
    rig.joints.shoulderR.rotation.z += Math.sin(wavePhase) * 0.08;
  }
  return { rootY: (def.rootY ?? 0) + gaitBob, rootPitchDeg: def.rootPitchDeg ?? 0 };
}

// ---------------------------------------------------------------------------
// Set dressing builders. Each returns a group whose origin is at floor level
// (except lamp, whose origin hangs at its position height).
// ---------------------------------------------------------------------------

function std(color: string, rough = 0.8): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: 0.03 });
}

function box(w: number, h: number, d: number, color: string, rough = 0.8): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), std(color, rough));
  m.castShadow = true;
  m.receiveShadow = true;
  return m;
}

export function buildProp(kind: string, color: string): THREE.Group {
  const g = new THREE.Group();
  switch (kind) {
    case "wall": {
      const m = box(1, 1, 1, color, 0.92);
      m.position.y = 0.5;
      m.scale.set(1, 1, 1);
      g.add(m);
      return g;
    }
    case "window": {
      // The whole sash hangs on a hinge at its left edge so the roam
      // F interact key can swing it open (StageCanvas animates
      // userData.hinge.rotation.y toward the element's `open` state).
      const hinge = new THREE.Group();
      hinge.position.set(-0.5, 0, 0);
      const frame = new THREE.Group();
      frame.position.x = 0.5;
      const glass = new THREE.Mesh(
        new THREE.PlaneGeometry(1, 1),
        new THREE.MeshStandardMaterial({
          color, roughness: 0.12, metalness: 0.1, transparent: true, opacity: 0.28,
          side: THREE.DoubleSide, depthWrite: false,
        }),
      );
      glass.position.y = 0.5;
      frame.add(glass);
      const fc = shaded(color, 0.5);
      const mkBar = (w: number, h: number, x: number, y: number) => {
        const b = box(w, h, 0.05, fc, 0.6);
        b.position.set(x, y, 0);
        frame.add(b);
      };
      mkBar(1.04, 0.05, 0, 0.02);
      mkBar(1.04, 0.05, 0, 0.98);
      mkBar(0.05, 1, -0.5, 0.5);
      mkBar(0.05, 1, 0.5, 0.5);
      mkBar(0.035, 1, 0, 0.5);
      mkBar(1, 0.035, 0, 0.5);
      hinge.add(frame);
      g.add(hinge);
      g.userData.hinge = hinge;
      return g;
    }
    case "table": {
      const top = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.55, 0.05, 28), std(color, 0.55));
      top.position.y = 0.74;
      top.castShadow = true;
      top.receiveShadow = true;
      g.add(top);
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.72, 12), std(shaded(color, 0.7), 0.6));
      leg.position.y = 0.37;
      g.add(leg);
      const base = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.32, 0.04, 20), std(shaded(color, 0.7), 0.6));
      base.position.y = 0.02;
      g.add(base);
      // two coffee cups as dressing
      const cupMat = std("#e8e2d4", 0.4);
      for (const [cx, cz] of [[0.18, 0.1], [-0.22, -0.14]] as const) {
        const cup = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.035, 0.09, 14), cupMat);
        cup.position.set(cx, 0.81, cz);
        cup.castShadow = true;
        g.add(cup);
      }
      return g;
    }
    case "chair": {
      const seat = box(0.46, 0.05, 0.44, color, 0.7);
      seat.position.y = 0.46;
      g.add(seat);
      const back = box(0.46, 0.55, 0.05, color, 0.7);
      back.position.set(0, 0.76, -0.2);
      g.add(back);
      for (const [lx, lz] of [[-0.19, -0.17], [0.19, -0.17], [-0.19, 0.17], [0.19, 0.17]] as const) {
        const leg = box(0.045, 0.46, 0.045, shaded(color, 0.75), 0.7);
        leg.position.set(lx, 0.23, lz);
        g.add(leg);
      }
      return g;
    }
    case "bar": {
      const bodyM = box(1, 0.92, 1, color, 0.62);
      bodyM.position.y = 0.46;
      g.add(bodyM);
      const top = box(1.06, 0.07, 1.14, shaded(color, 1.3), 0.35);
      top.position.y = 0.96;
      g.add(top);
      const panel = box(0.9, 0.6, 0.03, shaded(color, 0.62), 0.7);
      panel.position.set(0, 0.48, 0.51);
      g.add(panel);
      // bottles on the counter
      const bottleCols = ["#7fae7a", "#c9a86a", "#7d9bb3"];
      bottleCols.forEach((bc, i) => {
        const b = new THREE.Mesh(
          new THREE.CylinderGeometry(0.035, 0.04, 0.26, 10),
          new THREE.MeshStandardMaterial({ color: bc, roughness: 0.25, transparent: true, opacity: 0.85 }),
        );
        b.position.set(-0.32 + i * 0.3, 1.12, 0.1 - (i % 2) * 0.18);
        b.castShadow = true;
        g.add(b);
      });
      return g;
    }
    case "lamp": {
      const cord = new THREE.Mesh(
        new THREE.CylinderGeometry(0.012, 0.012, 0.7, 8),
        std("#22242a", 0.6),
      );
      cord.position.y = 0.35;
      g.add(cord);
      const shade = new THREE.Mesh(
        new THREE.ConeGeometry(0.21, 0.2, 24, 1, true),
        new THREE.MeshStandardMaterial({ color: shaded(color, 0.7), roughness: 0.5, side: THREE.DoubleSide }),
      );
      shade.position.y = -0.02;
      g.add(shade);
      const bulb = new THREE.Mesh(
        new THREE.SphereGeometry(0.055, 14, 10),
        new THREE.MeshStandardMaterial({ color, emissive: new THREE.Color(color), emissiveIntensity: 2.6 }),
      );
      bulb.position.y = -0.06;
      g.add(bulb);
      const glow = new THREE.PointLight(color, 5.5, 6.5, 1.8);
      glow.position.y = -0.12;
      g.add(glow);
      return g;
    }
    case "cylinder": {
      const m = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.42, 1, 20), std(color, 0.85));
      m.position.y = 0.5;
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
      const leaves = new THREE.Mesh(
        new THREE.SphereGeometry(0.52, 14, 10),
        std(shaded(color, 1.25), 0.95),
      );
      leaves.position.y = 1.22;
      leaves.scale.y = 0.82;
      leaves.castShadow = true;
      g.add(leaves);
      return g;
    }
    // ---- model-library primitives: unit geometry, el.scale sizes them,
    // origin at floor level like the box default.
    case "sphere": {
      const m = new THREE.Mesh(new THREE.SphereGeometry(0.5, 26, 18), std(color, 0.6));
      m.position.y = 0.5;
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
      return g;
    }
    case "plane": {
      const m = box(1, 0.03, 1, color, 0.9);
      m.position.y = 0.015;
      g.add(m);
      return g;
    }
    case "cone": {
      const m = new THREE.Mesh(new THREE.ConeGeometry(0.5, 1, 26), std(color, 0.7));
      m.position.y = 0.5;
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
      return g;
    }
    case "torus": {
      const geo = new THREE.TorusGeometry(0.34, 0.15, 14, 30);
      geo.rotateX(Math.PI / 2);
      const m = new THREE.Mesh(geo, std(color, 0.6));
      m.position.y = 0.15;
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
      return g;
    }
    case "pyramid": {
      const geo = new THREE.ConeGeometry(0.55, 1, 4);
      geo.rotateY(Math.PI / 4);
      const m = new THREE.Mesh(geo, std(color, 0.75));
      m.position.y = 0.5;
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
      return g;
    }
    case "wedge": {
      // Triangular prism: right-triangle profile extruded across.
      const shape = new THREE.Shape();
      shape.moveTo(-0.5, 0);
      shape.lineTo(0.5, 0);
      shape.lineTo(-0.5, 1);
      shape.closePath();
      const geo = new THREE.ExtrudeGeometry(shape, { depth: 1, bevelEnabled: false });
      geo.translate(0, 0, -0.5);
      const m = new THREE.Mesh(geo, std(color, 0.75));
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
      return g;
    }
    case "frustum": {
      const m = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.5, 1, 24), std(color, 0.7));
      m.position.y = 0.5;
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
      return g;
    }
    case "capsule": {
      const m = new THREE.Mesh(new THREE.CapsuleGeometry(0.3, 0.4, 6, 14), std(color, 0.6));
      m.position.y = 0.5;
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
      return g;
    }
    case "column": {
      const m = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 1, 24), std(color, 0.7));
      m.position.y = 0.5;
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
      return g;
    }
    // ---- layered-scene kinds: unit-height composites (el.scale sizes
    // them), origin at floor level like the other props. The element
    // color is the FOLIAGE / main color; wood and stone parts derive
    // from it by shading, so one color drives the whole piece.
    case "tree": {
      // Trunk (lower 45%) + a three-lobed canopy, so a tree reads as a
      // tree from any angle instead of a ball on a stick.
      const trunk = new THREE.Mesh(
        new THREE.CylinderGeometry(0.045, 0.075, 0.48, 10),
        std("#5d4630", 0.9),
      );
      trunk.position.y = 0.24;
      trunk.castShadow = true;
      trunk.receiveShadow = true;
      g.add(trunk);
      const canopyMat = std(color, 0.95);
      const lobes: [number, number, number, number][] = [
        [0, 0.72, 0, 0.30],
        [0.17, 0.60, 0.08, 0.21],
        [-0.16, 0.62, -0.07, 0.20],
        [0.02, 0.58, -0.16, 0.18],
      ];
      for (const [lx, ly, lz, r] of lobes) {
        const s = new THREE.Mesh(new THREE.SphereGeometry(r, 14, 10), canopyMat);
        s.position.set(lx, ly, lz);
        s.scale.y = 0.88;
        s.castShadow = true;
        g.add(s);
      }
      return g;
    }
    case "bush": {
      // Low squashed cluster of spheres — shrub / flower bed mass.
      const mat = std(color, 0.95);
      const blobs: [number, number, number, number][] = [
        [0, 0.20, 0, 0.30],
        [0.24, 0.15, 0.10, 0.21],
        [-0.23, 0.16, -0.08, 0.22],
        [0.05, 0.15, -0.22, 0.19],
        [-0.04, 0.26, 0.14, 0.20],
      ];
      for (const [bx, by, bz, r] of blobs) {
        const s = new THREE.Mesh(new THREE.SphereGeometry(r, 12, 9), mat);
        s.position.set(bx, by, bz);
        s.scale.y = 0.72;
        s.castShadow = true;
        s.receiveShadow = true;
        g.add(s);
      }
      return g;
    }
    case "arch": {
      // Gate / moon-arch: two posts + a half-torus arch top. Walkable
      // opening ≈ 0.76 of unit width; scale (2.2, 2.2, 0.35) ≈ a real
      // courtyard gate.
      const mat = std(color, 0.85);
      for (const px of [-0.44, 0.44]) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.8, 1), mat);
        post.position.set(px, 0.4, 0);
        post.castShadow = true;
        post.receiveShadow = true;
        g.add(post);
      }
      const arcGeo = new THREE.TorusGeometry(0.44, 0.06, 10, 24, Math.PI);
      const arc = new THREE.Mesh(arcGeo, mat);
      arc.position.y = 0.8;
      arc.castShadow = true;
      g.add(arc);
      return g;
    }
    case "stairs": {
      // Five steps ascending toward local -z (away from the viewer at
      // rotation 0): walk up them in roam mode and the ground-follow
      // lifts the eye step by step. Unit = 1 m rise over 1 m run.
      const mat = std(color, 0.9);
      const STEPS = 5;
      for (let i = 0; i < STEPS; i++) {
        const h = (i + 1) / STEPS;
        const step = new THREE.Mesh(new THREE.BoxGeometry(1, h, 1 / STEPS), mat);
        step.position.set(0, h / 2, 0.5 - (i + 0.5) / STEPS);
        step.castShadow = true;
        step.receiveShadow = true;
        g.add(step);
      }
      return g;
    }
    case "roof": {
      // Gable roof: an isosceles-triangle prism (eaves at y=0, ridge at
      // y≈0.42 of unit height) — sits on top of a wall box to finish a
      // building the layered builder stacks.
      const shape = new THREE.Shape();
      shape.moveTo(-0.56, 0);
      shape.lineTo(0.56, 0);
      shape.lineTo(0, 0.42);
      shape.closePath();
      const geo = new THREE.ExtrudeGeometry(shape, { depth: 1, bevelEnabled: false });
      geo.translate(0, 0, -0.5);
      const m = new THREE.Mesh(geo, std(color, 0.85));
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
      return g;
    }
    case "fence": {
      // Railing run: five posts + two rails across the unit width,
      // ≈0.8 of unit height tall. Scale x stretches the run.
      const mat = std(color, 0.85);
      for (let i = 0; i < 5; i++) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.8, 0.055), mat);
        post.position.set(-0.5 + i * 0.25, 0.4, 0);
        post.castShadow = true;
        g.add(post);
      }
      for (const ry of [0.32, 0.64]) {
        const rail = new THREE.Mesh(new THREE.BoxGeometry(1.04, 0.06, 0.035), mat);
        rail.position.set(0, ry, 0);
        rail.castShadow = true;
        g.add(rail);
      }
      return g;
    }
    default: {
      const m = box(1, 1, 1, color, 0.75);
      m.position.y = 0.5;
      g.add(m);
      return g;
    }
  }
}
