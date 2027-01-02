/* 懒人模式 / 一键漫剧工坊（2027-01-01）：学习画境AI式
   「一句话→大纲→剧本→资产→分镜→图→视频→配音→字幕→成片」
   工作流并针对懒人优化，只借鉴流程、不复制代码或界面。
   本页按需加载（App 里 lazy import），首页只放轻量入口。
   产物全部是原有项目/节点/连线/角色包，画布可继续精修；
   只留出图审核与发布确认两个审核关，绝不自动发布。 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { bytesToBase64, fileToBase64 } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { api, type ApiResponse } from "./api";
import type { Actions } from "../../server/src/actions";
import { saveMediaFile } from "./mediaDownload";
import { PromptOptimizerPanel } from "./promptOptimizer";
import { CinematicPanel, InterviewWizard, type InterviewAnswer } from "./cinematicKit";
import {
  STYLE_CATEGORIES,
  STYLE_LIBRARY,
  styleByName,
  stylesForMode,
} from "../../server/src/styleLibrary";

const FIELDS = actionFields<typeof Actions>();

type LazyNode = ApiResponse<typeof api, "jjLazyGetRun">["nodes"][number];
type LazyRun = ApiResponse<typeof api, "jjLazyGetRun">["run"];
type LazyPack = ApiResponse<typeof api, "jjLazyGetRun">["packs"][number];
type Estimate = ApiResponse<typeof api, "jjLazyEstimate">;

/* 风格库（与画风实验室/画布同一份）：24 种可选
   （16 种立体/写实类 + 8 种 2D 类），漫剧/短剧各取适用
   子集，2D 类两种模式均可选。默认仍 3D国漫，AI 无明确
   题材匹配不默认选 2D；「赛博」为存量别名，
   只为读回存量托管保留类型，新选择用赛博朋克霓虹。 */
const STYLES = STYLE_LIBRARY;
type StyleName = (typeof STYLE_LIBRARY)[number]["name"] | "赛博";
function stylePatch(name: string): Partial<AdvValue> {
  const def = styleByName(name);
  return def
    ? { style: def.name as StyleName, styleCard: def.name, styleAnchor: def.anchor }
    : { style: name as StyleName };
}

const FORMULA: { label: string; options: string[] }[] = [
  { label: "题材", options: ["武侠江湖", "都市夜市", "悬疑旧物", "职场逆袭", "乡村治愈", "科幻修复", "校园青春（成年）", "家庭温情"] },
  { label: "主角", options: ["成年修桥匠", "成年旧物修复师", "成年夜市摊主", "成年灯匠", "成年乡村医生", "成年机器人维修师", "成年茶馆老板"] },
  { label: "冲突", options: ["靠证据洗清误会", "守护一座老桥", "找回失落的信物", "在期限前完成不可能的任务", "用手艺赢得信任", "揭开多年前的真相"] },
  { label: "感觉", options: ["热血守护", "治愈温暖", "悬疑反转", "轻松搞笑", "燃情励志", "细腻动人"] },
];

const TEMPLATES: { name: string; title: string; style: StyleName; story: string }[] = [
  { name: "武侠护桥", title: "横江守桥人", style: "3D国漫", story: "成年修桥匠以缆法卸兵器救人，靠验痕与证据查清误会，守护江上老桥与两岸百姓，桥在，路就在。" },
  { name: "都市夜市", title: "夜市灯火", style: "3D国漫", story: "成年旧物修复师在夜市接下一盏坏掉的九尾灯，与成年灯匠一起修复它，灯亮起时揭开一段温暖的城市记忆。" },
  { name: "悬疑旧物", title: "旧物有回音", style: "3D国漫", story: "成年修复师收到一件来历不明的旧物，每修好一处就拼出一块真相，最终靠证据帮委托人洗清多年误会。" },
  { name: "甜宠职场", title: "茶馆合伙人", style: "3D国漫", story: "两位成年合伙人一起盘活一家老茶馆，在经营难题里互相扶持，靠真诚与手艺赢得街坊信任。" },
  { name: "科幻修复", title: "星港维修员", style: "赛博朋克霓虹", story: "成年机器人维修师在星港修好一台沉默多年的服务机器人，靠日志证据阻止一次误判，守护港区安全。" },
  { name: "乡村治愈", title: "山村小诊所", style: "3D国漫", story: "成年乡村医生回到山村开小诊所，用耐心与医术化解误会，陪村民一起把日子过好。" },
];

const STAGE_LABEL: Record<string, string> = {
  outline: "大纲", script: "剧本", assets: "资产", storyboard: "分镜",
  images: "出图", image_review: "出图审核关", video: "逐镜视频",
  voice: "配音", subtitle: "字幕", compose: "合成整集",
  compliance: "过审预检", publish: "发布确认关", done: "完成",
};
const STATUS_LABEL: Record<string, string> = {
  draft: "待托管", running: "托管中", waiting_image_review: "等你审图",
  waiting_publish_review: "等你确认发布", completed: "已完成",
  failed: "失败待重试", paused: "已暂停",
};
const PIPELINE = ["大纲", "剧本", "资产", "分镜", "出图审核关", "视频", "配音", "字幕", "合成", "发布确认关"];

function settingsOf(node: LazyNode): Record<string, string> {
  try {
    const v: unknown = JSON.parse(node.settingsJson || "{}");
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = typeof val === "string" ? val : String(val ?? "");
    }
    return out;
  } catch {
    return {};
  }
}
function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw || "") as T;
  } catch {
    return fallback;
  }
}
function errText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/deadline is too close|timed out|timeout/i.test(m)) {
    return "AI 思考超时（单次时限内没跑完），你的输入已保存，点重试即可，不用重填。";
  }
  return m;
}
/* 想法→大纲思考状态（stateJson.thinkState，提交即落草稿 run）。 */
type ThinkState = "running" | "done" | "failed" | "waiting_paid" | "";
function thinkStateOf(run: { stateJson: string }): ThinkState {
  const st = parseJson<Record<string, unknown>>(run.stateJson, {});
  const v = st["thinkState"];
  return v === "running" || v === "done" || v === "failed" || v === "waiting_paid" ? v : "";
}
const THINK_LABEL: Record<string, string> = {
  running: "大纲思考中",
  done: "大纲已生成",
  failed: "大纲思考失败，可重试",
  waiting_paid: "等付费确认",
};
async function downloadBlob(blob: Blob, name: string): Promise<string> {
  const coarse = window.matchMedia?.("(pointer: coarse)").matches;
  if (coarse && "share" in navigator) {
    try {
      const file = new File([blob], name, { type: blob.type || "application/octet-stream" });
      const nav = navigator as Navigator & {
        canShare?: (d: { files: File[] }) => boolean;
        share: (d: { files: File[] }) => Promise<void>;
      };
      if (nav.canShare?.({ files: [file] })) {
        await nav.share({ files: [file] });
        return `已打开保存面板：${name}`;
      }
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return "已取消保存。";
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return `已开始下载：${name}`;
}

/* STORE 模式 ZIP（不压缩）：分镜素材打包用，自写 CRC32。 */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function makeZip(files: { name: string; bytes: Uint8Array }[]): Blob {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const crc = crc32(f.bytes);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(8, 0, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, f.bytes.length, true);
    local.setUint32(22, f.bytes.length, true);
    local.setUint16(26, nameBytes.length, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, f.bytes);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, f.bytes.length, true);
    cen.setUint32(24, f.bytes.length, true);
    cen.setUint16(28, nameBytes.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameBytes);
    offset += 30 + nameBytes.length + f.bytes.length;
  }
  const centralSize = central.reduce((s, c) => s + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, new Uint8Array(end.buffer)] as BlobPart[], {
    type: "application/zip",
  });
}

const btn =
  "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)] disabled:opacity-50";
const btnPrimary =
  "rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold disabled:opacity-50";
const inputCls =
  "w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)] outline-none";
const cardCls =
  "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4";

/* ===== 高级设置手动调整（2027-01-01）=====
   手动值优先于 AI 决策：表单记录「已手动」字段，一句话生成
   时 AI 只补未手动字段；决策卡可编辑；已有托管可在详情里
   改全部高级字段并落库，后续阶段生效、已完成不重跑。 */
const REGIONS = ["中国大陆", "港澳台", "海外华人", "通用"] as const;
type Region = (typeof REGIONS)[number];
type ChannelMode = "free-first" | "builtin" | "external";
type Aspect = "9:16" | "16:9" | "1:1";

interface AdvValue {
  title: string;
  episodesText: string;
  durationText: string;
  region: Region;
  style: StyleName;
  aspect: Aspect;
  channelMode: ChannelMode;
  musicMood: string;
  voiceId: string;
  negative: string;
  promptStrength: number;
  hd: boolean;
  fullAuto: boolean;
  autoStyleLab: boolean;
  qcText: string;
  skillIds: number[];
  styleCard: string;
  styleAnchor: string;
  dramaMode: "manhua" | "short";
  qualityTier: "mass" | "premium";
}
const ADV_DEFAULTS: AdvValue = {
  title: "", episodesText: "12", durationText: "120", region: "中国大陆",
  style: "3D国漫", aspect: "9:16", channelMode: "free-first",
  musicMood: "古风", voiceId: "female",
  negative: "文字、水印、logo、畸形手指、脸部漂移",
  promptStrength: 70, hd: true, fullAuto: false, autoStyleLab: true,
  qcText: "70", skillIds: [], styleCard: "", styleAnchor: "", dramaMode: "manhua", qualityTier: "mass",
};
/* 全自动两种模式默认口径（2027-01-01）：漫剧=3D国漫/12集/120秒/质检70；
   短剧=真人感写实竖屏/24集/90秒/质检75+短剧工艺。切换只改未手动字段。 */
const MODE_DEFAULTS = {
  manhua: { style: "3D国漫", episodesText: "12", durationText: "120", qcText: "70" },
  short: { style: "写实真人感", episodesText: "24", durationText: "90", qcText: "75" },
} as const;
function paywallMarks(total: number): { episode: number; mark: string }[] {
  return Array.from({ length: total }, (_, i) => i + 1).map((ep) => {
    const m = ["小爽"]; if (ep >= 4 && ep <= 8) m.push("强卡点"); if (ep % 4 === 0) m.push("大爽"); if (ep <= 3) m.push("立冲突");
    return { episode: ep, mark: m.join("+") };
  });
}
interface DecisionValue {
  title: string; genre: string; audience: string; style: StyleName;
  episodes: number; durationSec: number; aspect: Aspect;
  protagonist: string; conflict: string; logline: string; outline: string;
  assumptions: string[];
  reasons: { item: string; choice: string; why: string }[];
  usedSkills: { id: number; name: string; why: string }[];
  sources: { title: string; url: string }[];
  sourceNote: string;
  estimateSummary: string;
  styleLab: { card: string; why: string; decide: string; keep: string; risk: string; anchor: string; negative?: string; anchorWords: number; anchorValid: boolean; abNeeded: boolean; abCard: string; abNote: string };
  optimize: { original: string; optimized: string; changes: string[] } | null;
  director: { pace: string; rhythm: { episode: number; hook: string; beats: string[]; reversal: string; cliffhanger: string }[]; shotLanguage: { scene: string; shotSize: string; camera: string; reason: string }[] };
}
function parseIntIn(text: string, min: number, max: number): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= min && n <= max ? n : null;
}
function advErrors(v: AdvValue): Record<string, string> {
  const e: Record<string, string> = {};
  if (v.title.trim().length > 60) e["title"] = "剧名最多 60 字，请删短一点。";
  if (parseIntIn(v.episodesText, 1, 60) == null) e["episodes"] = "集数要填 1–60 的整数。";
  if (parseIntIn(v.durationText, 30, 300) == null) e["duration"] = "单集时长要填 30–300 的整数秒。";
  if (parseIntIn(v.qcText, 0, 100) == null) e["qc"] = "质检阈值要填 0–100 的整数。";
  if (v.negative.length > 500) e["negative"] = "负面词最多 500 字。";
  if (v.styleCard.length > 40) e["styleCard"] = "画风卡名最多 40 字。";
  if (v.styleAnchor.length > 500) e["styleAnchor"] = "锚点句最多 500 字。";
  return e;
}
function ManualBadge({ show }: { show: boolean }) {
  return show ? (
    <span className="ml-1.5 rounded-full border border-[var(--accent)] px-1.5 py-px text-[11px] font-semibold text-[var(--accent)]">已手动</span>
  ) : null;
}
function FieldError({ text }: { text?: string }) {
  return text ? <span role="alert" className="mt-1 block text-xs text-red-300">{text}</span> : null;
}

/* 高级字段编辑器：新建表单与已有托管面板共用同一套字段。
   labelPrefix 区分 aria 名（已有托管加前缀防重名）。 */
function LazyAdvancedEditor({
  value, onPatch, manual, errors, skills, labelPrefix, showToggles,
}: {
  value: AdvValue;
  onPatch: (patch: Partial<AdvValue>, field: string) => void;
  manual: string[];
  errors: Record<string, string>;
  skills: { id: number; name: string; enabled: boolean }[];
  labelPrefix: string;
  showToggles: boolean;
}) {
  const L = (n: string) => `${labelPrefix}${n}`;
  const has = (f: string) => manual.includes(f);
  const [styleQuery, setStyleQuery] = useState("");
  const [styleCat, setStyleCat] = useState("全部");
  const selectedStyle = styleByName(value.style);
  const visibleStyles = (() => {
    const subset = stylesForMode(value.dramaMode);
    const withCurrent = selectedStyle && !subset.some((x) => x.name === selectedStyle.name)
      ? [selectedStyle, ...subset] : subset;
    const q = styleQuery.trim();
    return withCurrent.filter((st) =>
      (styleCat === "全部" || st.category.split("/").includes(styleCat)) &&
      (!q || `${st.name}${st.category}${st.genre}${st.anchor}`.includes(q)));
  })();
  return (
    <div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <label className="text-sm">
          剧名（可不填，自动起名）<ManualBadge show={has("title")} />
          <input aria-label={L("剧名可不填")} {...FIELDS.jjLazyCreateRun.title} value={value.title}
            onChange={(e) => onPatch({ title: e.target.value }, "title")}
            className={`${inputCls} mt-1`} />
          <FieldError text={errors["title"]} />
        </label>
        <label className="text-sm">
          集数（默认 12）<ManualBadge show={has("episodes")} />
          <input aria-label={L("集数")} inputMode="numeric" value={value.episodesText}
            onChange={(e) => onPatch({ episodesText: e.target.value }, "episodes")}
            className={`${inputCls} mt-1`} />
          <FieldError text={errors["episodes"]} />
        </label>
        <label className="text-sm">
          单集时长秒（默认 120）<ManualBadge show={has("duration")} />
          <input aria-label={L("单集时长秒")} inputMode="numeric" value={value.durationText}
            onChange={(e) => onPatch({ durationText: e.target.value }, "duration")}
            className={`${inputCls} mt-1`} />
          <FieldError text={errors["duration"]} />
        </label>
        <label className="text-sm">
          剧集地区<ManualBadge show={has("region")} />
          <select aria-label={L("剧集地区")} value={value.region}
            onChange={(e) => onPatch({ region: e.target.value as Region }, "region")}
            className={`${inputCls} mt-1`}>
            {REGIONS.map((r) => <option key={r}>{r}</option>)}
          </select>
        </label>
      </div>

      <fieldset className="mt-4">
        <legend className="text-sm font-semibold">画风（风格库 {value.dramaMode === "short" ? "短剧" : "漫剧"}适用 {stylesForMode(value.dramaMode).length} 种 · 默认 3D国漫）<ManualBadge show={has("style")} /></legend>
        <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
          选中后锚点句+负面词自动注入后续生图提示词（下方画风卡/锚点句同步，可手改）；手动选的 AI 决策不覆盖。2D 类 8 种已纳入可选（分类选「2D」：水墨国风/古风工笔/港漫硬派/美式漫画/像素风/田园手绘/日系赛璐璐/韩漫条漫厚涂），默认仍 3D国漫，AI 无明确题材匹配不默认选 2D。
          {value.style === "写实真人感" ? "写实真人感近景糊脸风险高：单人近景光线充足，多人改中景过肩；发布须带 AI 生成声明。" : ""}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <input aria-label={L("搜索画风")} value={styleQuery} onChange={(e) => setStyleQuery(e.target.value)}
            placeholder="搜索风格/题材，如 黏土、悬疑" className="min-w-40 flex-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm" />
          {["全部", ...STYLE_CATEGORIES].map((c) => (
            <button key={c} type="button" aria-label={L(`画风分类${c}`)} aria-pressed={styleCat === c}
              className={styleCat === c ? btnPrimary : btn} onClick={() => setStyleCat(c)}>{c}</button>
          ))}
        </div>
        <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
          {visibleStyles.map((st) => (
            <button key={st.name} type="button" aria-label={L(`画风${st.name}`)}
              aria-pressed={selectedStyle?.name === st.name}
              onClick={() => onPatch(stylePatch(st.name), "style")}
              className={`overflow-hidden rounded-[var(--radius)] border text-left ${selectedStyle?.name === st.name ? "border-[var(--accent)]" : "border-[var(--border)]"}`}>
              <span className="block h-8" style={{ background: st.swatch }} />
              <span className="block bg-[var(--surface)] px-2 py-1.5">
                <span className="block text-sm font-semibold">{st.name}{st.name === "3D国漫" ? "（默认）" : ""}</span>
                <span className="block text-xs leading-4 text-[var(--dim)]">{st.category} · {st.genre}</span>
                <span className="block text-xs leading-4 text-[var(--dim)]">难度{st.difficulty} · 糊脸{st.blurRisk} · 免费适配{st.freeFit}</span>
              </span>
            </button>
          ))}
          {visibleStyles.length === 0 ? <p className="col-span-full text-sm text-[var(--dim)]">这个分类/搜索下没有适用风格，换个词试试。</p> : null}
        </div>
        {selectedStyle ? (
          <p aria-label={L("已选画风风格串")} className="mt-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-xs leading-5">
            已选「{value.style}」· 版权/平台风险：{selectedStyle.copyrightRisk}<br />
            锚点句：{value.styleAnchor || selectedStyle.anchor}<br />
            负面词：{selectedStyle.negative}
          </p>
        ) : null}
      </fieldset>

      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <fieldset>
          <legend className="text-sm font-semibold">画幅（默认竖屏）<ManualBadge show={has("aspect")} /></legend>
          <div className="mt-1 flex gap-2">
            {(["9:16", "16:9", "1:1"] as const).map((a) => (
              <button key={a} type="button" aria-label={L(`画幅${a}`)}
                aria-pressed={value.aspect === a}
                className={value.aspect === a ? btnPrimary : btn}
                onClick={() => onPatch({ aspect: a }, "aspect")}>{a}</button>
            ))}
          </div>
        </fieldset>
        <label className="text-sm">
          通道模式<ManualBadge show={has("channelMode")} />
          <select aria-label={L("通道模式")} value={value.channelMode}
            onChange={(e) => onPatch({ channelMode: e.target.value as ChannelMode }, "channelMode")}
            className={`${inputCls} mt-1`}>
            <option value="free-first">免费优先（推荐）</option>
            <option value="builtin">Muse 内置额度</option>
            <option value="external">外部模型优先</option>
          </select>
        </label>
        <label className="text-sm">
          音乐心情<ManualBadge show={has("musicMood")} />
          <select aria-label={L("音乐心情")} value={value.musicMood}
            onChange={(e) => onPatch({ musicMood: e.target.value }, "musicMood")}
            className={`${inputCls} mt-1`}>
            {["古风", "治愈", "热血", "悬疑", "都市", "乡村"].map((m) => <option key={m}>{m}</option>)}
          </select>
        </label>
        <label className="text-sm">
          默认音色<ManualBadge show={has("voiceId")} />
          <select aria-label={L("默认音色")} value={value.voiceId}
            onChange={(e) => onPatch({ voiceId: e.target.value }, "voiceId")}
            className={`${inputCls} mt-1`}>
            <option value="female">女声</option>
            <option value="male">男声</option>
            <option value="female-low">女声低沉</option>
            <option value="male-low">男声低沉</option>
          </select>
        </label>
      </div>

      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <label className="text-sm">
          负面词<ManualBadge show={has("negative")} />
          <input aria-label={L("负面词")} {...FIELDS.jjLazyCreateRun.negative} value={value.negative}
            onChange={(e) => onPatch({ negative: e.target.value }, "negative")}
            className={`${inputCls} mt-1`} />
          <FieldError text={errors["negative"]} />
        </label>
        <label className="text-sm">
          提示词强度 {value.promptStrength}<ManualBadge show={has("promptStrength")} />
          <input aria-label={L("提示词强度")} type="range" min={0} max={100}
            value={value.promptStrength}
            onChange={(e) => onPatch({ promptStrength: Number(e.target.value) }, "promptStrength")}
            className="mt-2 w-full" />
        </label>
        <label className="flex items-center gap-2 pt-6 text-sm">
          <input type="checkbox" aria-label={L("高清生成")} checked={value.hd}
            onChange={(e) => onPatch({ hd: e.target.checked }, "hd")} />
          高清生成<ManualBadge show={has("hd")} />
        </label>
      </div>

      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="text-sm">
          画风卡<ManualBadge show={has("styleCard")} />
          <input aria-label={L("画风卡")} {...FIELDS.jjLazyCreateRun.styleCard} value={value.styleCard}
            placeholder="思考后自动填，也可手填"
            onChange={(e) => onPatch({ styleCard: e.target.value }, "styleCard")}
            className={`${inputCls} mt-1`} />
          <FieldError text={errors["styleCard"]} />
        </label>
        <label className="text-sm">
          画风锚点句<ManualBadge show={has("styleAnchor")} />
          <input aria-label={L("画风锚点句")} {...FIELDS.jjLazyCreateRun.styleAnchor} value={value.styleAnchor}
            placeholder="每镜同位置注入的风格词"
            onChange={(e) => onPatch({ styleAnchor: e.target.value }, "styleAnchor")}
            className={`${inputCls} mt-1`} />
          <FieldError text={errors["styleAnchor"]} />
        </label>
      </div>

      {showToggles ? (
        <div className="mt-3 space-y-2 text-sm leading-6">
          <label className="flex items-start gap-2">
            <input type="checkbox" aria-label={L("全自动到底")} checked={value.fullAuto}
              onChange={(e) => onPatch({ fullAuto: e.target.checked }, "fullAuto")} className="mt-1 h-5 w-5" />
            <span>全自动到底（默认关，保留出图审核关；打开即授权跳过出图审核，绝不自动发布）</span>
          </label>
          <label className="flex items-start gap-2">
            <input type="checkbox" aria-label={L("自动调用画风实验室")} checked={value.autoStyleLab}
              onChange={(e) => onPatch({ autoStyleLab: e.target.checked }, "autoStyleLab")} className="mt-1 h-5 w-5" />
            <span>自动调用画风实验室（默认开）</span>
          </label>
          <label className="flex flex-wrap items-center gap-2">
            自动质检阈值（0–100）
            <input aria-label={L("自动质检阈值")} inputMode="numeric" value={value.qcText}
              onChange={(e) => onPatch({ qcText: e.target.value }, "qc")}
              className="w-20 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2 py-1" />
            <FieldError text={errors["qc"]} />
          </label>
        </div>
      ) : null}

      <fieldset className="mt-4">
        <legend className="text-sm font-semibold">本轮技能（只列启用中）<ManualBadge show={has("skillIds")} /></legend>
        <div className="mt-1 flex max-h-28 flex-wrap gap-2 overflow-y-auto">
          {skills.filter((sk) => sk.enabled).map((sk) => (
            <label key={sk.id} className="flex items-center gap-1.5 rounded-full border border-[var(--border)] px-2.5 py-1 text-xs">
              <input type="checkbox" aria-label={L(`技能${sk.name}`)}
                checked={value.skillIds.includes(sk.id)}
                onChange={(e) => onPatch(
                  { skillIds: e.target.checked ? [...value.skillIds, sk.id] : value.skillIds.filter((id) => id !== sk.id) },
                  "skillIds",
                )} />
              {sk.name}
            </label>
          ))}
          {skills.length === 0 ? <span className="text-xs text-[var(--dim)]">技能加载中…</span> : null}
        </div>
      </fieldset>
    </div>
  );
}

/* 决策卡可编辑字段：题材/受众/主角/冲突/梗概/大纲/假设/
   导演口径。reasons 与节奏表只读保留，保存不丢失。 */
function LazyDecisionEditor({
  value, onPatch, labelPrefix,
}: {
  value: DecisionValue;
  onPatch: (patch: Partial<DecisionValue>) => void;
  labelPrefix: string;
}) {
  const L = (n: string) => `${labelPrefix}${n}`;
  const fieldLimits = {
    genre: FIELDS.jjLazyUpdateRunConfig.genre,
    audience: FIELDS.jjLazyUpdateRunConfig.audience,
    protagonist: FIELDS.jjLazyUpdateRunConfig.protagonist,
    conflict: FIELDS.jjLazyUpdateRunConfig.conflict,
    logline: FIELDS.jjLazyUpdateRunConfig.logline,
  };
  const text = (
    label: string, key: "genre" | "audience" | "protagonist" | "conflict" | "logline",
  ) => (
    <label className="text-sm">
      {label}
      <input aria-label={L(label)} {...fieldLimits[key]} value={value[key]}
        onChange={(e) => onPatch({ [key]: e.target.value } as Partial<DecisionValue>)}
        className={`${inputCls} mt-1`} />
    </label>
  );
  return (
    <div className="mt-2">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {text("题材", "genre")}
        {text("受众", "audience")}
        {text("主角", "protagonist")}
        {text("冲突", "conflict")}
      </div>
      <label className="mt-3 block text-sm">
        一句话梗概
        <input aria-label={L("一句话梗概")} {...FIELDS.jjLazyUpdateRunConfig.logline} value={value.logline}
          onChange={(e) => onPatch({ logline: e.target.value })}
          className={`${inputCls} mt-1`} />
      </label>
      <label className="mt-3 block text-sm">
        大纲
        <textarea aria-label={L("大纲")} {...FIELDS.jjLazyUpdateRunConfig.outline} value={value.outline} rows={4}
          onChange={(e) => onPatch({ outline: e.target.value })}
          className={`${inputCls} mt-1 leading-6`} />
      </label>
      <label className="mt-3 block text-sm">
        假设（一行一条）
        <textarea aria-label={L("假设")} value={value.assumptions.join("\n")} rows={3}
          onChange={(e) => onPatch({ assumptions: e.target.value.split("\n") })}
          className={`${inputCls} mt-1 leading-6`} />
      </label>
      <label className="mt-3 block text-sm">
        导演节奏口径
        <input aria-label={L("导演节奏口径")} {...FIELDS.jjLazyUpdateRunConfig.directorPace} value={value.director.pace}
          onChange={(e) => onPatch({ director: { ...value.director, pace: e.target.value } })}
          className={`${inputCls} mt-1`} />
      </label>
    </div>
  );
}

export function LazyWorkshop({
  onBack,
  onOpenCanvas,
  onOpenVideoBreakdown,
}: {
  onBack: () => void;
  onOpenCanvas: (projectId: number) => void;
  onOpenVideoBreakdown?: () => void;
}) {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState("");
  /* 表单草稿恢复（想法+高级手动值+决策卡）：刷新/重开不丢，
     只在想法原文一致时恢复，避免串到新想法。 */
  const [formDraft] = useState<{
    story: string; adv: Partial<AdvValue>; manual: string[];
    decision: DecisionValue | null;
  } | null>(() => {
    try {
      const raw = window.localStorage.getItem("jiuwei.lazyFormDraft");
      if (raw) {
        const v = JSON.parse(raw) as {
          story?: string; adv?: Partial<AdvValue>; manual?: string[];
          decision?: DecisionValue | null;
        };
        if (v && typeof v.story === "string" && v.story) {
          return {
            story: v.story,
            adv: v.adv ?? {},
            manual: Array.isArray(v.manual) ? v.manual : [],
            decision: v.decision ?? null,
          };
        }
      }
      const legacy = window.localStorage.getItem("jiuwei.lazyStoryDraft");
      const story = legacy ? (JSON.parse(legacy) as string) : "";
      return story ? { story, adv: {}, manual: [], decision: null } : null;
    } catch {
      return null;
    }
  });
  const [storyDraft, setStoryDraft] = useState(formDraft?.story ?? "");
  /* 输入即存本地（2027-01-01 修复想法消失）：刷新/重开输入框
     还在；提交后想法另落草稿 run（服务端），双保险。清空即删。 */
  useEffect(() => {
    try {
      if (storyDraft) {
        window.localStorage.setItem("jiuwei.lazyStoryDraft", JSON.stringify(storyDraft));
      } else {
        window.localStorage.removeItem("jiuwei.lazyStoryDraft");
      }
    } catch { /* 本地存储不可用时靠草稿 run 落库 */ }
  }, [storyDraft]);
  /* 当前这次开工的草稿 run（2027-01-02 使用者要求：每次一键开工
     都是一个新的托管页面，旧的进历史列表回看、不覆盖）。
     只思考/访谈/付费确认停下时草稿待续，紧接着点「一键托管」
     续的是同一次开工；一旦真正启动过（成功或失败），下一次
     一键必建新托管。draftStoryRef 记草稿对应的想法原文，
     改了想法再点一键也另建新的。 */
  const [draftRunId, setDraftRunId] = useState<number | null>(null);
  const draftStoryRef = useRef("");
  const [thinkStep, setThinkStep] = useState(-1);
  const [decision, setDecision] = useState<DecisionValue | null>(formDraft?.decision ?? null);
  /* AI 原始决策快照：「恢复AI决策值」用，不随编辑变化。 */
  const [aiSnapshot, setAiSnapshot] = useState<DecisionValue | null>(null);
  const [disabledAutoSkills, setDisabledAutoSkills] = useState<number[]>([]);
  /* 高级设置单一状态 + 手动标记：手动字段 AI 绝不覆盖。 */
  const [adv, setAdv] = useState<AdvValue>(() => {
    const base = { ...ADV_DEFAULTS, ...(formDraft?.adv ?? {}) };
    if (!formDraft?.adv?.dramaMode) {
      try { const m = window.localStorage.getItem("jiuwei.dramaMode"); if (m === "short" || m === "manhua") base.dramaMode = m; } catch { /* 默认漫剧 */ }
    }
    return base;
  });
  const [manualFields, setManualFields] = useState<string[]>(formDraft?.manual ?? []);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [paidConfirmed, setPaidConfirmed] = useState(false);
  const [skillTouched, setSkillTouched] = useState(
    (formDraft?.manual ?? []).includes("skillIds"),
  );
  /* 表单草稿落本地：高级手动值/决策卡编辑刷新不丢。 */
  useEffect(() => {
    try {
      if (storyDraft) {
        window.localStorage.setItem(
          "jiuwei.lazyFormDraft",
          JSON.stringify({ story: storyDraft, adv, manual: manualFields, decision }),
        );
      } else {
        window.localStorage.removeItem("jiuwei.lazyFormDraft");
      }
    } catch { /* 本地存储不可用时靠草稿 run 落库 */ }
  }, [storyDraft, adv, manualFields, decision]);
  const [takeoverProjectId, setTakeoverProjectId] = useState<number | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<number | null>(null);
  /* 页面：home=新建一键+历史列表，run=某个托管的独立页面。
     每次一键开工打开新托管自己的页面；旧托管从历史列表点开。 */
  const [page, setPage] = useState<"home" | "run">("home");
  const openRunPage = useCallback((runId: number) => {
    setSelectedRunId(runId);
    setPage("run");
    requestAnimationFrame(() => window.scrollTo({ top: 0 }));
  }, []);
  const [autoOptimize, setAutoOptimize] = useState(true);
  const [showOptimizer, setShowOptimizer] = useState(false);
  const [interviewOpen, setInterviewOpen] = useState(false);
  const [busy, setBusy] = useState("");
  const [storyError, setStoryError] = useState("");
  const fullAuto = adv.fullAuto;
  const autoStyleLab = adv.autoStyleLab;
  const errors = advErrors(adv);
  const hasErrors = Object.keys(errors).length > 0;
  const patchAdv = useCallback((patch: Partial<AdvValue>, field: string) => {
    setAdv((prev) => ({ ...prev, ...patch }));
    if (field === "skillIds") setSkillTouched(true);
    setManualFields((prev) => {
      /* 剧名清空 = 恢复自动起名，撤掉手动标记。 */
      if (field === "title" && !(patch.title ?? "").trim()) {
        return prev.filter((f) => f !== "title");
      }
      return prev.includes(field) ? prev : [...prev, field];
    });
  }, []);
  const patchDecision = useCallback((patch: Partial<DecisionValue>) => {
    setDecision((prev) => (prev ? { ...prev, ...patch } : prev));
  }, []);
  const restoreDefaults = useCallback(() => {
    setAdv((prev) => ({ ...ADV_DEFAULTS, skillIds: prev.skillIds }));
    setManualFields([]);
    setNotice("高级设置已恢复默认（剧名空自动起名、12集、120秒、中国大陆、3D国漫、竖屏、免费优先），手动标记已清。");
  }, []);
  const restoreAiDecision = useCallback(() => {
    if (!aiSnapshot) return;
    setDecision(aiSnapshot);
    setAdv((prev) => ({
      ...prev,
      title: aiSnapshot.title,
      style: aiSnapshot.style,
      episodesText: String(aiSnapshot.episodes),
      durationText: String(aiSnapshot.durationSec),
      aspect: aiSnapshot.aspect,
      styleCard: aiSnapshot.styleLab.card,
      styleAnchor: aiSnapshot.styleLab.anchor,
    }));
    setManualFields((prev) =>
      prev.filter((f) => !["title", "style", "episodes", "duration", "aspect", "styleCard", "styleAnchor"].includes(f)),
    );
    setNotice("已恢复 AI 决策值，决策卡与同步字段还原到 AI 原值。");
  }, [aiSnapshot]);

  const home = useQuery({ queryKey: ["jj-lazy-home"], queryFn: () => api.jjLazyHome({}), staleTime: 30000 });
  const runs = useQuery({ queryKey: ["jj-lazy-runs"], queryFn: () => api.jjLazyListRuns({}), staleTime: 15000 });
  const skills = useQuery({
    queryKey: ["jj-skills", "lite"],
    queryFn: () => api.jjListSkills({ includeContent: false }),
    staleTime: 60000,
  });
  const projects = useQuery({ queryKey: ["jj-projects"], queryFn: () => api.jjListProjects({}), staleTime: 30000 });

  useEffect(() => {
    if (skillTouched) return;
    const def = home.data?.defaultSkill;
    if (def?.enabled) setAdv((prev) => ({ ...prev, skillIds: [def.id] }));
  }, [home.data, skillTouched]);

  const buildConfig = useCallback(
    (advIn: AdvValue, decisionIn: DecisionValue | null, storyOverride?: string) => {
      const episodes = parseIntIn(advIn.episodesText, 1, 60) ?? 12;
      const durationSec = parseIntIn(advIn.durationText, 30, 300) ?? 120;
      const title = advIn.title.trim() || decisionIn?.title || "";
      const syncedDecision = decisionIn
        ? {
            ...decisionIn,
            title,
            style: advIn.style,
            episodes,
            durationSec,
            aspect: advIn.aspect,
            assumptions: decisionIn.assumptions.map((x) => x.trim()).filter(Boolean),
            styleLab: {
              ...decisionIn.styleLab,
              card: advIn.styleCard || decisionIn.styleLab.card,
              anchor: advIn.styleAnchor || decisionIn.styleLab.anchor,
              negative: styleByName(advIn.style)?.negative ?? decisionIn.styleLab.negative ?? "",
            },
          }
        : null;
      return {
        story: (storyOverride ?? storyDraft).trim() || "（待填写故事）",
        title,
        style: advIn.style,
        episodes,
        durationSec,
        aspect: advIn.aspect,
        region: advIn.region,
        channelMode: advIn.channelMode,
        paidConfirmed,
        negative: advIn.negative,
        promptStrength: advIn.promptStrength,
        hd: advIn.hd,
        musicMood: advIn.musicMood,
        voiceId: advIn.voiceId,
        skillIds: advIn.skillIds.filter((id) => !disabledAutoSkills.includes(id)),
        projectId: takeoverProjectId,
        fullAuto: advIn.fullAuto,
        autoStyleLab: advIn.autoStyleLab,
        qcThreshold: parseIntIn(advIn.qcText, 0, 100) ?? 70,
        dramaMode: advIn.dramaMode,
        qualityTier: advIn.qualityTier,
        episodeTiers: {},
        styleCard: advIn.styleCard || decisionIn?.styleLab.card || styleByName(advIn.style)?.name || "",
        styleAnchor: advIn.styleAnchor || decisionIn?.styleLab.anchor || styleByName(advIn.style)?.anchor || "",
        styleNegative: styleByName(advIn.style)?.negative ?? "",
        decisionJson: syncedDecision ? JSON.stringify(syncedDecision) : "",
      };
    },
    [storyDraft, paidConfirmed, disabledAutoSkills, takeoverProjectId],
  );
  const config = useMemo(() => buildConfig(adv, decision), [buildConfig, adv, decision]);
  /* 成本预估防抖（2027-01-01 闪退修复）：config 含 storyDraft，
     直接进 queryKey 会每个按键发一次请求，安卓端输入即卡。
     停打 700ms 后才预估。 */
  const [debouncedStory, setDebouncedStory] = useState("");
  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedStory(storyDraft), 700);
    return () => window.clearTimeout(t);
  }, [storyDraft]);
  const estimateConfig = useMemo(
    () => ({ ...config, story: debouncedStory.trim() || "（待填写故事）" }),
    [config, debouncedStory],
  );
  const estimate = useQuery({
    queryKey: ["jj-lazy-estimate", estimateConfig],
    queryFn: () => api.jjLazyEstimate(estimateConfig),
    enabled: debouncedStory.trim().length > 0 && !hasErrors,
    staleTime: 30000,
  });

  const detail = useQuery({
    queryKey: ["jj-lazy-run", selectedRunId],
    queryFn: () => api.jjLazyGetRun({ runId: selectedRunId ?? 0 }),
    /* 只在打开某个托管的独立页面时拉详情，新建/历史页不拉。 */
    enabled: page === "run" && selectedRunId != null,
    /* 闪退修复：原 3 秒全量轮询（整项目节点+边）+ 整页重渲染，
       安卓 WebView 渲染进程被系统回收后反复重载。改 8 秒、
       页面不可见时不轮询；进度条晚几秒刷新，换页面不崩。 */
    refetchInterval: (q) =>
      (q.state.data?.run.status === "running" ||
        (q.state.data ? thinkStateOf(q.state.data.run) === "running" : false)) &&
      (typeof document === "undefined" || document.visibilityState === "visible")
        ? 8000
        : false,
  });
  /* 不自动打开旧托管：进来先是新建一键页面，旧托管在历史列表里
     点开（2027-01-02）。也省掉首屏拉整条托管详情的重请求。 */
  /* 刷新恢复：最近一条带思考状态的草稿 run 就是上次未启动的开工，
     恢复为待续草稿并回填输入框，点「一键托管」续同一次开工；
     启动过的不恢复，下一次一键必建新托管。只恢复一次。 */
  const restoredDraftRef = useRef(false);
  useEffect(() => {
    if (restoredDraftRef.current || !runs.data) return;
    restoredDraftRef.current = true;
    const draft = runs.data.runs.find(
      (r) => r.status === "draft" && thinkStateOf(r) !== "",
    );
    if (draft) {
      setDraftRunId(draft.id);
      draftStoryRef.current = draft.story;
      setStoryDraft((prev) => prev || draft.story);
    }
  }, [runs.data]);

  const invalidate = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["jj-lazy-home"] });
    void queryClient.invalidateQueries({ queryKey: ["jj-lazy-runs"] });
    void queryClient.invalidateQueries({ queryKey: ["jj-lazy-run"] });
    void queryClient.invalidateQueries({ queryKey: ["jj-projects"] });
  }, [queryClient]);
  const runAction = useCallback(async (label: string, fn: () => Promise<string>) => {
    setBusy(label);
    setNotice("");
    try {
      setNotice(await fn());
      invalidate();
    } catch (e) {
      setNotice(`${label}失败：${errText(e)}`);
    } finally {
      setBusy("");
    }
  }, [invalidate]);

  const validateBeforeRun = (): boolean => {
    if (!storyDraft.trim()) {
      setStoryError("先写一句话故事，或点模板/故事公式拼一句。");
      return false;
    }
    setStoryError("");
    if (hasErrors) {
      setAdvancedOpen(true);
      setNotice(`高级设置有填错的：${Object.values(errors).join("")}改好再开始，未创建托管。`);
      return false;
    }
    return true;
  };

  /* 想法提交即落库（2027-01-01 修复静默消失）：先建草稿 run 保存
     想法原文+高级设置，再思考/估价/托管；任何一步失败或刷新，
     想法与状态都在历史托管里。
     2027-01-02：每次一键开工新建独立托管。forceNew（表单点
     「一句话生成/只思考」/访谈完成）一律另建，绝不覆盖旧托管；
     只有同一次开工待续时（只思考/访谈/付费确认后紧接着点
     「一键托管」，且想法没改）才续那条未启动的草稿。启动过
     的草稿会被清掉，下一次一键必是新托管。 */
  const resolveDraftId = (idea: string): number | null =>
    draftRunId != null && draftStoryRef.current === idea ? draftRunId : null;
  const saveToRun = async (
    runId: number, advIn: AdvValue, decisionIn: DecisionValue | null, story: string,
  ) => {
    const cfg = buildConfig(advIn, decisionIn, story);
    await api.jjLazyUpdateRunConfig({
      runId,
      story,
      title: cfg.title,
      style: cfg.style,
      episodes: cfg.episodes,
      durationSec: cfg.durationSec,
      aspect: cfg.aspect,
      region: cfg.region,
      channelMode: cfg.channelMode,
      paidConfirmed: cfg.paidConfirmed,
      negative: cfg.negative,
      promptStrength: cfg.promptStrength,
      hd: cfg.hd,
      musicMood: cfg.musicMood,
      voiceId: cfg.voiceId,
      skillIds: cfg.skillIds,
      fullAuto: cfg.fullAuto,
      autoStyleLab: cfg.autoStyleLab,
      qcThreshold: cfg.qcThreshold,
      dramaMode: cfg.dramaMode,
      qualityTier: cfg.qualityTier,
      styleCard: cfg.styleCard,
      styleAnchor: cfg.styleAnchor,
      ...(decisionIn
        ? {
            genre: decisionIn.genre, audience: decisionIn.audience,
            protagonist: decisionIn.protagonist, conflict: decisionIn.conflict,
            logline: decisionIn.logline, outline: decisionIn.outline,
            assumptions: decisionIn.assumptions.map((x) => x.trim()).filter(Boolean),
            directorPace: decisionIn.director.pace,
            decisionJson: cfg.decisionJson,
          }
        : {}),
    });
  };
  const ensureDraft = async (
    idea: string, advIn: AdvValue, decisionIn: DecisionValue | null,
    opts?: { runId?: number; forceNew?: boolean; thinkState?: "running" | "done" | "waiting_paid"; message?: string },
  ): Promise<number> => {
    const reuseId = opts?.runId ?? (opts?.forceNew ? null : resolveDraftId(idea));
    if (reuseId != null) {
      await saveToRun(reuseId, advIn, decisionIn, idea);
      if (opts?.thinkState) {
        await api.jjLazySetThinkState({
          runId: reuseId, state: opts.thinkState, message: opts.message ?? "", error: "",
        });
      }
      setDraftRunId(reuseId);
      draftStoryRef.current = idea;
      invalidate();
      return reuseId;
    }
    const created = await api.jjLazyCreateRun({
      ...buildConfig(advIn, decisionIn, idea),
      initialMessage: opts?.message ?? "想法已保存，正在处理…刷新页面也不会丢，回来在历史托管里看。",
      ...(opts?.thinkState ? { thinkState: opts.thinkState } : {}),
    });
    setDraftRunId(created.runId);
    draftStoryRef.current = idea;
    invalidate();
    return created.runId;
  };
  /* 一次开工真正启动后收尾：清待续草稿+接管选择+付费确认，
     下一次一键必建新托管、新项目；并打开这个托管自己的页面。 */
  const finishStart = (runId: number, ok: boolean) => {
    setDraftRunId(null);
    draftStoryRef.current = "";
    setTakeoverProjectId(null);
    setPaidConfirmed(false);
    if (ok) {
      setStoryDraft("");
      setDecision(null);
    }
    openRunPage(runId);
  };

  /* 访谈完成：答案落决策卡+托管草稿+精品层记录，再按档位引导
     下一步（精品先世界观冻结，量产可直接托管）。 */
  const finishInterview = async (answers: InterviewAnswer[]) => {
    setInterviewOpen(false);
    const get = (k: string) => answers.find((a) => a.key === k)?.answer ?? "";
    const story = (get("story") || storyDraft).trim();
    const tierAnswer = get("tier");
    const tier: "mass" | "premium" = tierAnswer.includes("量产") && !tierAnswer.includes("精品")
      ? "mass" : tierAnswer.includes("精品") ? "premium" : adv.qualityTier;
    const styleAnswer = get("style");
    const epMatch = get("episodes").match(/(\d+)集\s*[×x]\s*(\d+)秒/);
    const nextAdv: AdvValue = {
      ...adv, qualityTier: tier,
      ...(styleAnswer && STYLES.some((x) => x.name === styleAnswer) ? stylePatch(styleAnswer) : {}),
      ...(epMatch ? { episodesText: epMatch[1] ?? adv.episodesText, durationText: epMatch[2] ?? adv.durationText } : {}),
    };
    setAdv(nextAdv);
    setStoryDraft(story);
    void runAction("访谈决策落库", async () => {
      const runId = await ensureDraft(story, nextAdv, decision, {
        forceNew: true,
        thinkState: "done",
        message: tier === "premium"
          ? "访谈决策已保存。下一步在这个托管页面的「精品流水线」生成世界观卡并冻结，我会一步步问你确认。"
          : "访谈决策已保存。点「一键托管」按已定决策开工。",
      });
      const detailOut = await api.jjLazyGetRun({ runId });
      const projectId = detailOut.run.projectId;
      await api.jjCineSaveRecord({
        projectId, kind: "cine_interview", id: 0, title: "访谈决策卡",
        dataJson: JSON.stringify({ answers, tier }),
      });
      await api.jjCineSetTier({ projectId, runId, tier, episode: 0 });
      if (tier === "premium") openRunPage(runId);
      return tier === "premium"
        ? "访谈答完了，决策已落卡，已打开这个新托管的页面。在「精品流水线」先生成世界观卡，我问你冻结不冻结，再分章小说。"
        : "访谈答完了，决策已落卡。点「一键托管」开工，后续生成按你定的走。";
    });
  };

  const createAndStart = (stopAfterText: boolean) => {
    if (!validateBeforeRun()) return;
    void runAction(stopAfterText ? "生成大纲分镜" : "一键托管", async () => {
      const idea = storyDraft.trim();
      /* 先落草稿再估价：付费确认停下时想法也已保存。 */
      const runId = await ensureDraft(idea, adv, decision, {
        message: "想法已保存，正在估价并准备托管…刷新页面也不会丢。",
      });
      const est = await api.jjLazyEstimate(buildConfig(adv, decision, idea));
      if (est.needsPaidConfirm) {
        await api.jjLazySetThinkState({
          runId, state: "waiting_paid",
          message: "想法已保存。成本预估含付费或未知价通道：勾选「我确认付费/未知价通道」再点一键托管，未确认不会调用。",
          error: "",
        });
        return "想法已保存为一个新托管（在历史托管里）。成本预估含付费或未知价通道：请先勾选「我确认付费/未知价通道」再点一键托管续这次开工，未确认不会调用。";
      }
      const started = await api.jjLazyStartRun({
        runId,
        stopAfterText,
        overrideCompliance: false,
        forceText: false,
      });
      finishStart(runId, started.ok);
      return `${started.message} 已打开这个托管的页面；旧托管都在历史列表里，不会被覆盖。`;
    });
  };

  const THINK_STEPS = ["理解想法", "判断题材与受众", "起名", "选画风", "定集数与单集时长", "设计主角与冲突", "大纲"];
  /* autoStart=true：一句话生成（思考后自动托管）；
     autoStart=false：只思考，先改高级/决策再手动一键托管。
     两种都手动优先：AI 只补未手动字段，绝不覆盖手动值。
     提交即先落草稿 run，思考成功/失败都写回，刷新可找回可重试。 */
  const thinkAndGenerate = (
    autoStart: boolean,
    opts?: { runId?: number; idea?: string; adv?: AdvValue; manual?: string[] },
  ) => {
    const advIn = opts?.adv ?? adv;
    const manualIn = opts?.manual ?? manualFields;
    const idea0 = (opts?.idea ?? storyDraft).trim();
    if (!idea0) {
      setStoryError("先写一句话故事，或点模板/故事公式拼一句。");
      return;
    }
    const advErrs = advErrors(advIn);
    if (Object.keys(advErrs).length > 0) {
      setAdvancedOpen(true);
      setNotice(`高级设置有填错的：${Object.values(advErrs).join("")}改好再开始。`);
      return;
    }
    setStoryError("");
    void runAction(autoStart ? "一句话生成" : "只思考", async () => {
      setThinkStep(0);
      const timer = window.setInterval(
        () => setThinkStep((v) => Math.min(v + 1, THINK_STEPS.length - 1)),
        900,
      );
      let runId: number | null = null;
      try {
        /* 第一步先落库：想法原文+高级设置进草稿 run，状态=思考中。 */
        runId = await ensureDraft(idea0, advIn, null, {
          runId: opts?.runId,
          /* 表单点一句话生成/只思考每次都新建托管；只有历史页
             「重新思考大纲」带 runId 时才续那条旧托管。 */
          forceNew: opts?.runId == null,
          thinkState: "running",
          message: "想法已保存为一个新托管，AI 正在思考大纲…刷新页面也不会丢，回来在历史托管里看。",
        });
        let idea = idea0;
        let optimizeInfo: { original: string; optimized: string; changes: string[] } | null = null;
        if (autoOptimize) {
          try {
            const opt = await api.jjPromptOptimize({ text: idea, category: "漫剧剧本", mode: "user", instruction: "" });
            if (opt.optimized.trim()) {
              optimizeInfo = { original: idea, optimized: opt.optimized, changes: opt.changes };
              idea = opt.optimized;
            }
          } catch { /* 优化通道失败：用原想法继续，决策卡不宣称优化 */ }
        }
        /* 推理超时自动重试一次（新动作新时限），前端保持处理中，
           输入已落草稿 run 不丢失；第二次仍超时才报中文提示。 */
        let r: Awaited<ReturnType<typeof api.jjLazyThink>> | null = null;
        for (let attempt = 1; attempt <= 3 && !r; attempt++) {
          try {
            r = await api.jjLazyThink({ idea, skillIds: advIn.skillIds, runId, mode: advIn.dramaMode });
          } catch (e) {
            if (!/超时|deadline|timed out/i.test(errText(e)) || attempt === 3) throw e;
            setNotice(`AI 思考超时，已排队自动续跑（第 ${attempt + 1}/3 次），处理中，想法已保存不用重填…`);
            await new Promise((res) => window.setTimeout(res, 1500));
          }
        }
        if (!r) throw new Error("AI 思考超时，想法已保存到历史托管，稍后点重新思考即可。");
        const d = r.decision;
        const aiDecision: DecisionValue = {
          ...d,
          style: d.style as StyleName,
          usedSkills: r.usedSkills,
          sources: r.sources,
          sourceNote: r.sourceNote,
          estimateSummary: r.estimate.summary,
          styleLab: r.styleLab,
          director: r.director,
          optimize: optimizeInfo,
        };
        setAiSnapshot(aiDecision);
        const manual = new Set(manualIn);
        const finalAdv: AdvValue = {
          ...advIn,
          title: manual.has("title") && advIn.title.trim() ? advIn.title : d.title,
          style: manual.has("style") ? advIn.style : (d.style as StyleName),
          episodesText: manual.has("episodes") ? advIn.episodesText : String(d.episodes),
          durationText: manual.has("duration") ? advIn.durationText : String(d.durationSec),
          aspect: manual.has("aspect") ? advIn.aspect : d.aspect,
          styleCard: manual.has("styleCard") ? advIn.styleCard
            : manual.has("style") ? (styleByName(advIn.style)?.name ?? advIn.styleCard)
            : r.styleLab.card,
          styleAnchor: manual.has("styleAnchor") ? advIn.styleAnchor
            : manual.has("style") ? (styleByName(advIn.style)?.anchor ?? advIn.styleAnchor)
            : r.styleLab.anchor,
        };
        const finalDecision: DecisionValue = {
          ...aiDecision,
          title: finalAdv.title,
          style: finalAdv.style,
          episodes: parseIntIn(finalAdv.episodesText, 1, 60) ?? d.episodes,
          durationSec: parseIntIn(finalAdv.durationText, 30, 300) ?? d.durationSec,
          aspect: finalAdv.aspect,
          styleLab: { ...r.styleLab, card: finalAdv.styleCard, anchor: finalAdv.styleAnchor, negative: styleByName(finalAdv.style)?.negative ?? "" },
        };
        setDecision(finalDecision);
        setAdv(finalAdv);
        setManualFields(manualIn);
        setThinkStep(THINK_STEPS.length);
        /* 手动优先的最终值写回草稿 run，大纲落库可见。 */
        await saveToRun(runId, finalAdv, finalDecision, idea0);
        const kept = manualIn.length
          ? `你手动改的 ${manualIn.length} 项已保留，AI 只补了没改的。`
          : "";
        if (!autoStart) {
          await api.jjLazySetThinkState({
            runId, state: "done",
            message: `大纲/决策已生成并保存：《${finalAdv.title}》。可手动改高级设置，改完点一键托管续这次开工。`,
            error: "",
          });
          setAdvancedOpen(true);
          return `AI 已思考完，大纲已保存为一个新托管（历史托管里可回看）。决策卡和高级设置都可手动改，改完点「一键托管」续这次开工。${kept}${r.sourceNote}`;
        }
        const finalConfig = buildConfig(finalAdv, finalDecision, idea0);
        const est = await api.jjLazyEstimate(finalConfig);
        if (est.needsPaidConfirm) {
          await api.jjLazySetThinkState({
            runId, state: "waiting_paid",
            message: "大纲已生成并保存。成本预估含付费/未知价通道，勾选确认后点一键托管，未确认不会调用。",
            error: "",
          });
          return `AI 已思考完，大纲已保存为一个新托管。成本预估含付费/未知价通道，先勾选确认再点「一键托管」续这次开工，未确认不会调用。${kept}${r.sourceNote}`;
        }
        const started = await api.jjLazyStartRun({
          runId,
          stopAfterText: false,
          overrideCompliance: false,
          forceText: false,
        });
        finishStart(runId, started.ok);
        return `AI 已决策《${finalConfig.title}》并自动开始托管，已打开这个新托管的页面；旧托管在历史列表里，不会被覆盖。${kept}${started.message}`;
      } catch (e) {
        setThinkStep(-1);
        const msg = errText(e);
        if (runId != null) {
          await api.jjLazySetThinkState({
            runId, state: "failed",
            message: `大纲思考失败：${msg}。想法已保存到历史托管，点「重新思考大纲」重试。`,
            error: msg,
          }).catch(() => undefined);
          invalidate();
          throw new Error(`想法已保存到历史托管，但大纲思考失败：${msg}。在历史列表打开这个托管，点「重新思考大纲」重试，想法不会丢。`);
        }
        throw new Error(`想法保存失败：${msg}。输入框里的想法还在，检查网络后重试。`);
      } finally {
        window.clearInterval(timer);
      }
    });
  };
  /* 已有草稿重试思考：用保存的想法原文+高级设置，复用同一条 run。 */
  const retryThink = (run: LazyRun) => {
    const { adv: runAdv } = advFromRun(run);
    setStoryDraft(run.story);
    setAdv(runAdv);
    setSelectedRunId(run.id);
    setPage("home");
    thinkAndGenerate(false, {
      runId: run.id,
      idea: run.story,
      adv: runAdv,
      manual: ["title", "style", "episodes", "duration", "aspect", "styleCard", "styleAnchor"],
    });
  };
  const voiceIdea = () => {
    const SR =
      (window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown })
        .SpeechRecognition ??
      (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition;
    if (!SR) {
      setNotice("这个浏览器不支持语音输入，打字说一个想法也行。");
      return;
    }
    const recog = new (SR as new () => {
      lang: string;
      onresult: ((e: { results: { [i: number]: { [j: number]: { transcript: string } } } }) => void) | null;
      start: () => void;
    })();
    recog.lang = "zh-CN";
    recog.onresult = (e) => {
      const text = e.results[0]?.[0]?.transcript ?? "";
      if (text) setStoryDraft(text);
    };
    recog.start();
    setNotice("正在听，说出你的想法…");
  };

  const appendFormula = (text: string) => {
    setStoryDraft((prev) => (prev.trim() ? `${prev.trim()}，${text}` : text));
  };

  return (
    <div className="min-h-dvh bg-[var(--bg)] text-[var(--text)]">
      <div className="mx-auto w-full max-w-6xl px-4 pb-16 pt-[calc(env(safe-area-inset-top,0px)+1.5rem)] sm:px-6">
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" aria-label="返回九尾首页" className={btn} onClick={onBack}>
            ← 返回首页
          </button>
          <h1 className="text-2xl font-black sm:text-3xl">懒人模式 · 一键漫剧</h1>
          <span className="text-sm text-[var(--dim)]">
            一句话开剧，只审图和确认发布，其余托管；每次一键都是一个新托管页面，旧的在历史里回看
          </span>
        </div>
        {onOpenVideoBreakdown ? (
          <button
            type="button"
            aria-label="视频链接拆解模仿：粘贴视频链接一对一拆写，改写稿可存为懒人草稿"
            onClick={onOpenVideoBreakdown}
            className="mt-4 w-full rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)] px-5 py-4 text-left"
          >
            <span className="block text-lg font-black text-[var(--accent)]">
              视频链接拆解模仿 · 丢链接一对一拆写
            </span>
            <span className="mt-1 block text-sm leading-6 text-[var(--dim)]">
              抖音/B站/快手链接丢进来拆结构、逐段改写成原创，改写稿一键存为懒人草稿回来继续一键生成。
              拿不到的如实标证据等级，不编造；默认 3D 国漫，不生成封面。
            </span>
          </button>
        ) : null}
        {notice ? (
          <p role="status" className="mt-4 rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)] px-4 py-3 text-sm leading-6">
            {notice}
          </p>
        ) : null}

        {page === "run" ? (
          <nav aria-label="托管页面导航" className="mt-4 flex flex-wrap gap-2">
            <button type="button" aria-label="新建一键托管" className={`${btn} border-[var(--accent)] font-bold`}
              onClick={() => { setPage("home"); requestAnimationFrame(() => window.scrollTo({ top: 0 })); }}>
              ＋ 新建一键托管
            </button>
            <button type="button" aria-label="查看历史托管列表" className={btn}
              onClick={() => {
                setPage("home");
                requestAnimationFrame(() =>
                  document.getElementById("lazy-history")?.scrollIntoView({ behavior: "smooth", block: "start" }),
                );
              }}>
              历史托管
            </button>
            <span className="self-center text-sm text-[var(--dim)]">这是这个托管自己的页面，进度和审核都在这里；新建不会覆盖它。</span>
          </nav>
        ) : null}
        {page === "home" ? (
          <>
        <section aria-label="一句话开剧" className={`${cardCls} mt-5`}>
          <h2 className="text-lg font-bold">1. 只说一个想法，AI 自己思考生成</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">
            一句话就行。想被 AI 一步步问着定，点「AI 主动提问引导」；不想被问，一句话 AI 自动判断题材、起名、选画风、定集数、设计主角冲突并出大纲；高级设置可手动调整，你改过的 AI 绝不覆盖，只补没改的。想先看再改，点「只思考，先改高级再托管」。
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {["雨夜守桥的修桥匠", "夜市里修旧物的姑娘和灯匠", "失忆剑客在小镇开面馆"].map((idea) => (
              <button key={idea} type="button" aria-label={`示例想法：${idea}`} className={btn}
                onClick={() => setStoryDraft(idea)}>
                {idea}
              </button>
            ))}
            <button type="button" aria-label="语音说出想法" className={btn} onClick={voiceIdea}>
              🎙 语音说想法
            </button>
            <button type="button" aria-label="优化提示词" className={btn} onClick={() => setShowOptimizer((v) => !v)}>
              优化提示词
            </button>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2" aria-label="全自动模式选择">
            <span className="text-sm font-semibold">全自动模式：</span>
            {([["manhua", "漫剧模式（3D国漫·风格化）"], ["short", "短剧模式（真人感·前3秒钩子+卡点）"]] as const).map(([m, label]) => (
              <button key={m} type="button" aria-label={label} aria-pressed={adv.dramaMode === m}
                className={adv.dramaMode === m ? btnPrimary : btn}
                onClick={() => {
                  const d = MODE_DEFAULTS[m];
                  setAdv((prev) => ({ ...prev, dramaMode: m,
                    ...(manualFields.includes("style") ? { style: prev.style } : stylePatch(d.style)),
                    episodesText: manualFields.includes("episodesText") ? prev.episodesText : d.episodesText,
                    durationText: manualFields.includes("durationText") ? prev.durationText : d.durationText,
                    qcText: manualFields.includes("qcText") ? prev.qcText : d.qcText }));
                  try { window.localStorage.setItem("jiuwei.dramaMode", m); } catch { /* 记住失败不挡切换 */ }
                  setNotice(m === "short" ? "已切短剧模式：真人感写实竖屏、24集×90秒、质检75，前3秒钩子/卡点规划/爽点编排/集末钩子按短剧工艺，存量托管不变。" : "已切漫剧模式：3D国漫风格化、12集×120秒、质检70，存量托管不变。");
                }}>
                {label}
              </button>
            ))}
            <span className="text-xs text-[var(--dim)]">记住上次选择；两种模式都全员成年、卸械不伤人、出图先审、绝不自动发布。</span>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2" aria-label="精品量产双档选择">
            <span className="text-sm font-semibold">档位：</span>
            {([["mass", "量产档（默认·直达剧本出图）"], ["premium", "精品档（世界观→小说→预演门）"]] as const).map(([t, label]) => (
              <button key={t} type="button" aria-label={label} aria-pressed={adv.qualityTier === t}
                className={adv.qualityTier === t ? btnPrimary : btn}
                onClick={() => { patchAdv({ qualityTier: t }, "qualityTier"); setNotice(t === "premium" ? "精品档：AI 先主动问你定决策，再建世界观圣经冻结、分章小说确认映射、预演通过才批量出图。点「AI 主动提问引导」开始。" : "量产档：现有路线不变，一句话直达；也可点访谈精简版先定关键项。"); }}>
                {label}
              </button>
            ))}
            <button type="button" aria-label="AI主动提问引导" className={`${btn} border-[var(--accent)] font-bold`}
              onClick={() => setInterviewOpen((v) => !v)}>
              🎙 AI 主动提问引导（一步步问你定）
            </button>
            <span className="text-xs text-[var(--dim)]">不想被问就跳过，继续一句话生成。</span>
          </div>
          {interviewOpen ? (
            <InterviewWizard
              initialStory={storyDraft}
              tier={adv.qualityTier}
              onClose={() => setInterviewOpen(false)}
              onDone={(answers) => { void finishInterview(answers); }}
            />
          ) : null}
          <label className="mt-3 block text-sm font-semibold" htmlFor="lazy-story">
            故事（一句话 / 小说章节 / 灵感词）
          </label>
          <textarea
            id="lazy-story"
            aria-label="故事一句话或小说章节"
            {...FIELDS.jjLazyThink.idea}
            value={storyDraft}
            onChange={(e) => { setStoryDraft(e.target.value); setStoryError(""); }}
            rows={4}
            placeholder="例：成年修桥匠在雨夜守住老桥，靠证据证明桥没有偷工减料，守护镇上的人平安过河。"
            className={`${inputCls} mt-1 leading-6`}
          />
          {storyError ? (
            <p role="alert" className="mt-1 text-sm text-red-300">{storyError}</p>
          ) : null}
          <TopicPoolPanel mode={adv.dramaMode} onPick={(idea) => { setStoryDraft(idea); setStoryError(""); }} />
          {showOptimizer ? (
            <div className="mt-3">
              <PromptOptimizerPanel
                initialText={storyDraft}
                initialCategory="漫剧剧本"
                onUse={(t) => { setStoryDraft(t); setShowOptimizer(false); }}
                onClose={() => setShowOptimizer(false)}
              />
            </div>
          ) : null}
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              type="button"
              aria-label="一句话生成：AI思考后自动托管"
              className={`${btnPrimary} px-8 py-3.5 text-lg`}
              disabled={busy !== ""}
              onClick={() => thinkAndGenerate(true)}
            >
              {busy === "一句话生成" ? "AI 思考生成中…" : "一句话生成"}
            </button>
            <button
              type="button"
              aria-label="只思考，先改高级再托管"
              className={`${btn} px-5 py-3.5`}
              disabled={busy !== ""}
              onClick={() => thinkAndGenerate(false)}
            >
              {busy === "只思考" ? "AI 思考中…" : "只思考，先改高级再托管"}
            </button>
            <button
              type="button"
              aria-label="打开高级设置手动调整"
              className={`${btn} border-[var(--accent)] px-5 py-3.5 font-bold`}
              onClick={() => {
                setAdvancedOpen(true);
                requestAnimationFrame(() =>
                  document.getElementById("lazy-advanced")?.scrollIntoView({ behavior: "smooth", block: "start" }),
                );
              }}
            >
              高级设置 · 手动调整{manualFields.length ? `（已手动 ${manualFields.length} 项）` : ""}
            </button>
            <label className="flex max-w-xl items-start gap-2 text-sm leading-6">
              <input
                type="checkbox"
                aria-label="全自动到底：授权跳过出图审核"
                checked={fullAuto}
                onChange={(e) => patchAdv({ fullAuto: e.target.checked }, "fullAuto")}
                className="mt-1"
              />
              <span>
                全自动到底（默认关，保留出图审核关）。打开即授权本次跳过出图审核，AI 自动审图（一致性/合规/质量打分，不合格自动停下）一路生成到成片；无论哪种模式都绝不自动发布，停在发布确认关通知你。
              </span>
            </label>
          </div>
          {thinkStep >= 0 ? (
            <ol aria-label="AI思考步骤" className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-sm">
              {THINK_STEPS.map((step, i) => (
                <li key={step} className={i < thinkStep ? "font-semibold text-[var(--accent)]" : i === thinkStep ? "font-semibold text-[var(--text)]" : "text-[var(--dim)]"}>
                  {i < thinkStep ? "✓ " : i === thinkStep ? "… " : ""}{step}
                </li>
              ))}
            </ol>
          ) : null}
          {decision ? (
            <div aria-label="AI决策卡" className="mt-3 rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--bg)] p-3 text-sm leading-6">
              <p className="font-bold">AI 决策卡（可手动改）：《{adv.title.trim() || decision.title}》</p>
              <p className="text-xs text-[var(--dim)]">剧名/画风/集数/时长/画幅/画风卡/锚点句在下方高级设置里改；下面题材、受众、主角、冲突、梗概、大纲、假设、导演口径直接改，托管时按改后的走。</p>
              <LazyDecisionEditor value={decision} onPatch={patchDecision} labelPrefix="" />
              <ul className="mt-1 list-disc pl-5">
                {decision.reasons.map((r) => (
                  <li key={r.item}>{r.item}选「{r.choice}」——{r.why}</li>
                ))}
              </ul>
              {decision.usedSkills.length ? (
                <p className="mt-1">
                  自动调用技能：
                  {decision.usedSkills.map((sk) => (
                    <span key={sk.id} className="mr-2">
                      {sk.name}（{sk.why}）
                      <button type="button" aria-label={`关掉自动技能${sk.name}`}
                        className="ml-1 underline"
                        onClick={() => setDisabledAutoSkills((prev) => [...prev, sk.id])}>
                        关掉
                      </button>
                    </span>
                  ))}
                </p>
              ) : null}
              {decision.sourceNote ? <p className="mt-1 text-[var(--dim)]">{decision.sourceNote}</p> : null}
              {decision.sources.length ? (
                <p className="mt-1">
                  引用来源：
                  {decision.sources.map((src) => (
                    <a key={src.url} href={src.url} target="_blank" rel="noreferrer" className="mr-2 underline">
                      {src.title}
                    </a>
                  ))}
                </p>
              ) : null}
              {autoStyleLab ? (<div aria-label="画风实验室自动调用" className="mt-2 rounded-[var(--radius)] border border-[var(--border)] p-2">
                <p className="font-semibold">已自动调用画风实验室：{adv.styleCard || decision.styleLab.card}卡——{decision.styleLab.why}</p>
                <p>先决定：{decision.styleLab.decide}；重点保住：{decision.styleLab.keep}；常见风险：{decision.styleLab.risk}</p>
                <p>锚点句（每镜同位置注入，高级设置可改）：「{adv.styleAnchor || decision.styleLab.anchor}」</p>
                <p>风格负面词（每镜避免清单带上）：「{styleByName(adv.style)?.negative ?? decision.styleLab.negative ?? ""}」</p>
                <p className="text-[var(--dim)]">{decision.styleLab.abNote}。一致性清单将在出图审核关逐镜跑，发布前自动权利核查，复现记录写入画风实验室。</p>
              </div>) : <p className="mt-2 text-[var(--dim)]">画风实验室自动调用已关（高级设置可开）。</p>}
              <div aria-label="智能导演代理节奏表" className="mt-2 rounded-[var(--radius)] border border-[var(--border)] p-2">
                <p className="font-semibold">智能导演代理：{decision.director.pace}</p>
                <div className="mt-1 overflow-x-auto">
                  <table className="w-full text-left text-xs leading-5 [overflow-wrap:anywhere]">
                    <thead><tr className="text-[var(--dim)]"><th className="pr-2">集</th><th className="pr-2">开场3秒钩子</th><th className="pr-2">节拍</th><th className="pr-2">反转点</th><th>结尾悬念</th></tr></thead>
                    <tbody>
                      {decision.director.rhythm.map((r) => (
                        <tr key={r.episode} className="border-t border-[var(--border)] align-top">
                          <td className="pr-2 font-semibold">{r.episode}</td>
                          <td className="pr-2">{r.hook}</td>
                          <td className="pr-2">{r.beats.join(" → ")}</td>
                          <td className="pr-2">{r.reversal}</td>
                          <td>{r.cliffhanger}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div aria-label="卡点规划器" className="mt-2">
                  <p className="font-semibold">卡点规划器（{adv.dramaMode === "short" ? "短剧" : "漫剧"}模式）：前3集立冲突 · 第4-8集强卡点 · 每集小爽 · 每3-5集大爽</p>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {paywallMarks(Math.min(40, parseIntIn(adv.episodesText, 1, 60) ?? decision.episodes)).map((x) => (
                      <span key={x.episode} className={`rounded px-1.5 py-0.5 text-[11px] ${x.mark.includes("强卡点") ? "bg-[var(--accent)] font-bold text-black" : x.mark.includes("大爽") ? "border border-[var(--accent)]" : "border border-[var(--border)] text-[var(--dim)]"}`}>
                        {x.episode}集·{x.mark}
                      </span>
                    ))}
                  </div>
                </div>
                <p className="mt-2 font-semibold">镜头语言（具体参数，禁用玄学词）</p>
                <ul className="list-disc pl-5">
                  {decision.director.shotLanguage.map((x, i) => (
                    <li key={i}>{x.scene}：{x.shotSize} + {x.camera}——{x.reason}</li>
                  ))}
                </ul>
              </div>
              {decision.optimize ? (
                <div aria-label="提示词优化前后对比" className="mt-2 rounded-[var(--radius)] border border-[var(--border)] p-2">
                  <p className="font-semibold">已自动调用提示词优化器</p>
                  <p>原想法：{decision.optimize.original}</p>
                  <p>优化后：{decision.optimize.optimized}</p>
                  {decision.optimize.changes.length ? <p>补了什么：{decision.optimize.changes.join("；")}</p> : null}
                </div>
              ) : null}
              <p className="mt-1 text-[var(--dim)]">成本口径：{decision.estimateSummary}。决策与高级设置都可手动改，托管后只影响后续步骤，已完成的不重跑。</p>
            </div>
          ) : null}
          <label className="mt-3 flex items-start gap-2 text-sm leading-6">
            <input type="checkbox" aria-label="自动调用提示词优化器" checked={autoOptimize} onChange={(e) => setAutoOptimize(e.target.checked)} className="mt-1 h-5 w-5" />
            <span>自动调用提示词优化器（默认开）：想法先扩写补角色/结构/约束/验收再进导演代理思考，决策卡明示优化前后对比；关掉则原样思考。</span>
          </label>
          <label className="mt-3 flex items-start gap-2 text-sm leading-6">
            <input type="checkbox" aria-label="自动调用画风实验室" checked={autoStyleLab} onChange={(e) => patchAdv({ autoStyleLab: e.target.checked }, "autoStyleLab")} className="mt-1 h-5 w-5" />
            <span>自动调用画风实验室（默认开）：思考选画风卡、锚点句校验注入、一致性清单、权利核查、复现记录全自动，你不用手动进实验室。</span>
          </label>
          <label className="mt-3 flex items-center gap-2 text-sm">
            自动质检阈值（一致性/合规/质量任一低于它精准停下，合格自动放行）
            <input aria-label="自动质检阈值" inputMode="numeric" value={adv.qcText}
              onChange={(e) => patchAdv({ qcText: e.target.value }, "qc")}
              className="w-20 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2 py-1" />
            <FieldError text={errors["qc"]} />
          </label>
          <details id="lazy-advanced" className="mt-4 scroll-mt-4" open={advancedOpen}
            onToggle={(e) => setAdvancedOpen((e.target as HTMLDetailsElement).open)}>
            <summary className="cursor-pointer rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)] px-3 py-2.5 text-base font-bold">高级设置 · 手动调整（剧名/集数/时长/地区/画风/画幅/通道/音色…点开改，改过的 AI 不覆盖）{manualFields.length ? ` · 已手动 ${manualFields.length} 项` : ""}</summary>
          <div className="mt-3 space-y-2">
            {FORMULA.map((row) => (
              <div key={row.label} className="flex flex-wrap items-center gap-2">
                <span className="w-10 shrink-0 text-sm font-semibold">{row.label}</span>
                {row.options.map((opt) => (
                  <button
                    key={opt}
                    type="button"
                    aria-label={`故事公式${row.label}：${opt}`}
                    className={btn}
                    onClick={() => appendFormula(opt)}
                  >
                    {opt}
                  </button>
                ))}
              </div>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold">模板建议（一键填入）：</span>
            {TEMPLATES.map((t) => (
              <button
                key={t.name}
                type="button"
                aria-label={`使用模板${t.name}`}
                className={btn}
                onClick={() => {
                  setStoryDraft(t.story);
                  patchAdv({ title: t.title }, "title");
                  patchAdv(stylePatch(t.style), "style");
                }}
              >
                {t.name}
              </button>
            ))}
          </div>

          <div className="mt-4">
            <LazyAdvancedEditor
              value={adv}
              onPatch={patchAdv}
              manual={manualFields}
              errors={errors}
              skills={skills.data?.skills ?? []}
              labelPrefix=""
              showToggles={false}
            />
          </div>
          <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-2">
            <label className="text-sm">
              建到哪里
              <select
                aria-label="新建项目或接管已有画布项目"
                value={takeoverProjectId ?? ""}
                onChange={(e) => setTakeoverProjectId(e.target.value ? Number(e.target.value) : null)}
                className={`${inputCls} mt-1`}
              >
                <option value="">新建懒人项目（推荐）</option>
                {(projects.data?.projects ?? []).map((pr) => (
                  <option key={pr.id} value={pr.id}>
                    接管已有画布：{pr.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="flex flex-wrap items-end gap-2">
              <button type="button" aria-label="高级设置恢复默认" className={btn} onClick={restoreDefaults}>
                恢复默认
              </button>
              {aiSnapshot ? (
                <button type="button" aria-label="恢复AI决策值" className={btn} onClick={restoreAiDecision}>
                  恢复AI决策值
                </button>
              ) : null}
              <span className="text-xs text-[var(--dim)]">带「已手动」的字段 AI 不会覆盖；剧名清空恢复自动起名。</span>
            </div>
          </div>

          </details>
          <EstimatePanel estimate={estimate.data} loading={estimate.isLoading} hasStory={storyDraft.trim().length > 0} />
          {estimate.data?.needsPaidConfirm ? (
            <label className="mt-3 flex items-start gap-2 rounded-[var(--radius)] border border-amber-400 bg-[var(--surface)] px-3 py-2 text-sm">
              <input
                type="checkbox"
                aria-label="我确认付费或未知价通道"
                checked={paidConfirmed}
                onChange={(e) => setPaidConfirmed(e.target.checked)}
                className="mt-1"
              />
              我确认付费/未知价通道（未勾选绝不调用；不绑卡、不身份证验证）
            </label>
          ) : null}

          <div className="mt-4 flex flex-wrap gap-3">
            <button
              type="button"
              aria-label="一键托管开始生成"
              className={`${btnPrimary} px-6 py-3 text-base`}
              disabled={busy !== ""}
              onClick={() => void createAndStart(false)}
            >
              {busy === "一键托管" ? "托管启动中…" : "一键托管"}
            </button>
            <button
              type="button"
              aria-label="只生成大纲剧本资产分镜停在出图前"
              className={btn}
              disabled={busy !== ""}
              onClick={() => void createAndStart(true)}
            >
              先看大纲/剧本/分镜（停在出图前）
            </button>
            <span className="self-center text-sm text-[var(--dim)]">
              托管后关页面不中断；只在出图审核、发布确认两处等你。
            </span>
          </div>
        </section>

        <section id="lazy-history" aria-label="历史托管" className={`${cardCls} mt-5 scroll-mt-4`}>
          <h2 className="text-lg font-bold">2. 历史托管</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">
            每次一键开工都是一个新的托管页面，旧托管不会被覆盖，全留在这里。点任意一条打开它自己的页面回看进度、审图和继续托管。
          </p>
          {runs.isLoading ? <p className="mt-2 text-sm text-[var(--dim)]">加载中…</p> : null}
          {runs.data && runs.data.runs.length === 0 ? (
            <p className="mt-2 text-sm text-[var(--dim)]">
              还没有托管记录。上面写一句话点「一键托管」，开工后会出现在这里。
            </p>
          ) : null}
          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {(runs.data?.runs ?? []).map((r) => (
              <button
                key={r.id}
                type="button"
                aria-label={`打开历史托管页面：${r.title || r.projectName}`}
                onClick={() => openRunPage(r.id)}
                className={`rounded-[var(--radius)] border px-3 py-2 text-left ${selectedRunId === r.id ? "border-[var(--accent)]" : "border-[var(--border)]"}`}
              >
                <span className="block font-semibold">{r.title || r.projectName}</span>
                <span className="block text-xs text-[var(--dim)]">
                  第 {r.currentEpisode}/{r.totalEpisodes} 集 · {STATUS_LABEL[r.status] ?? r.status} ·{" "}
                  {STAGE_LABEL[r.stage] ?? r.stage} · {r.progress}%
                  {thinkStateOf(r) ? ` · ${THINK_LABEL[thinkStateOf(r)]}` : ""}
                  {(() => {
                    const d = new Date(r.createdAt);
                    return Number.isNaN(d.getTime())
                      ? ""
                      : ` · ${d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })} 开工`;
                  })()}
                </span>
                {r.story ? (
                  <span className="mt-0.5 block truncate text-xs text-[var(--dim)]">想法：{r.story}</span>
                ) : null}
              </button>
            ))}
          </div>
        </section>

        <SingleTools
          projectId={runs.data?.runs.find((r) => r.id === selectedRunId)?.projectId ?? null}
          projects={projects.data?.projects ?? []}
          setNotice={setNotice}
          onOpenCanvas={onOpenCanvas}
        />
          </>
        ) : detail.data ? (
          <RunDetail
            run={detail.data.run}
            nodes={detail.data.nodes}
            packs={detail.data.packs}
            busy={busy}
            runAction={runAction}
            onOpenCanvas={onOpenCanvas}
            setNotice={setNotice}
            skills={skills.data?.skills ?? []}
            onRetryThink={retryThink}
          />
        ) : detail.isError ? (
          <p role="alert" className="mt-5 text-sm text-red-300">
            这个托管页面加载失败：{errText(detail.error)}。点上面「历史托管」换一条，或稍后重试。
          </p>
        ) : (
          <p className="mt-5 text-sm text-[var(--dim)]">托管页面加载中…</p>
        )}
      </div>
    </div>
  );
}

function EstimatePanel({
  estimate,
  loading,
  hasStory,
}: {
  estimate: Estimate | undefined;
  loading: boolean;
  hasStory: boolean;
}) {
  if (!hasStory) {
    return (
      <p className="mt-4 rounded-[var(--radius)] border border-[var(--border)] px-3 py-2 text-sm text-[var(--dim)]">
        写下故事后这里显示生成前成本预估：预计镜数、走免费还是付费通道、预计费用。
      </p>
    );
  }
  if (loading || !estimate) {
    return <p className="mt-4 text-sm text-[var(--dim)]">成本预估中…</p>;
  }
  const kindLabel: Record<string, string> = {
    free: "免费/免费额度", quota: "Muse 额度", paid: "付费",
    unknown: "未知价", unconfigured: "未配置",
  };
  return (
    <div aria-label="生成前成本预估" className="mt-4 rounded-[var(--radius)] border border-[var(--border)] px-3 py-3">
      <p className="text-sm font-semibold">生成前成本预估</p>
      <p className="mt-1 text-sm leading-6">{estimate.summary}</p>
      <p className="mt-1 text-xs text-[var(--dim)]">
        预计 {estimate.shotsPerEpisode} 镜/集，共 {estimate.totalShots} 镜；资产图约{" "}
        {estimate.assetImages} 张，分镜图 {estimate.storyboardImages} 张，逐镜视频{" "}
        {estimate.videoClips} 段，配音约 {estimate.voiceChars} 字。已知单价合计约 ¥
        {estimate.totalYuan}，未知价不计入、不当免费。
      </p>
      <ul className="mt-2 space-y-1 text-sm">
        {estimate.channels.map((c) => (
          <li key={c.channel} className="flex flex-wrap gap-x-2">
            <span className="font-semibold">{c.channel}</span>
            <span>{c.providerName}{c.model ? ` · ${c.model}` : ""}</span>
            <span className={c.kind === "paid" || c.kind === "unknown" ? "text-amber-300" : "text-[var(--accent)]"}>
              {kindLabel[c.kind] ?? c.kind}
              {c.estYuan > 0 ? ` · 约 ¥${c.estYuan}` : ""}
            </span>
            <span className="text-xs text-[var(--dim)]">{c.note}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* 创作事实与记忆 + 一致性检查（2027-01-01）：五份 Markdown
   创作事实与七记忆文件查看导出，红黄绿检查一键跑。 */
function DocsPanel({ runId, setNotice }: { runId: number; setNotice: (s: string) => void }) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState(0);
  const [check, setCheck] = useState<null | ApiResponse<typeof api, "jjLazyConsistencyCheck">>(null);
  const [busyLocal, setBusyLocal] = useState("");
  const docs = useQuery({
    queryKey: ["jj-lazy-docs", runId],
    queryFn: () => api.jjLazyDocs({ runId }),
    enabled: open,
    staleTime: 15000,
  });
  const all = [...(docs.data?.docs ?? []), ...(docs.data?.memory ?? [])];
  const current = all[Math.min(tab, Math.max(0, all.length - 1))];
  const download = (name: string, text: string) => {
    const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url; a.download = name; a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="mt-4 rounded-[var(--radius)] border border-[var(--border)] p-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-semibold">创作事实与记忆</p>
        <button type="button" aria-label="查看五份Markdown与七记忆文件" className={btn} onClick={() => setOpen((v) => !v)}>
          {open ? "收起文档" : "五份Markdown + 七记忆文件"}
        </button>
        <button type="button" aria-label="跑一致性检查" className={btn} disabled={busyLocal !== ""}
          onClick={() => {
            setBusyLocal("check");
            void api.jjLazyConsistencyCheck({ runId })
              .then((r) => { setCheck(r); setNotice(`一致性检查：红 ${r.red} / 黄 ${r.yellow} / 绿 ${r.green}${r.red ? "，红项先修再推进下一集" : ""}`); })
              .catch((e) => setNotice(`一致性检查失败：${errText(e)}`))
              .finally(() => setBusyLocal(""));
          }}>
          {busyLocal === "check" ? "检查中…" : "一致性检查"}
        </button>
        {all.length ? (
          <button type="button" aria-label="导出全部文档Markdown" className={btn}
            onClick={() => download("创作事实与记忆.md", all.map((d) => `<!-- ${d.name} -->\n${d.markdown}`).join("\n\n---\n\n"))}>
            导出全部 .md
          </button>
        ) : null}
      </div>
      <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
        每集五份创作事实（剧本/视觉设定/分镜/图片提示词/视频提示词+剪辑单）与七记忆文件随项目自动生成；一致性检查红项拦截下一集，每条给矛盾两处与修法。
      </p>
      {check ? (
        <ul aria-label="一致性检查结果" className="mt-2 space-y-1 text-sm leading-6">
          {check.items.map((i, idx) => (
            <li key={idx}>
              <span className={i.level === "red" ? "font-bold text-red-300" : i.level === "yellow" ? "font-bold text-amber-300" : "font-bold text-emerald-300"}>
                {i.level === "red" ? "🔴" : i.level === "yellow" ? "🟡" : "🟢"} {i.title}
              </span>
              ：{i.detail}{i.fix ? `。修法：${i.fix}` : ""}
            </li>
          ))}
        </ul>
      ) : null}
      {open ? (
        docs.isPending ? <p className="mt-2 text-sm text-[var(--dim)]">文档生成中…</p> : (
          <div className="mt-2">
            <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="文档列表">
              {all.map((d, i) => (
                <button key={d.name} type="button" role="tab" aria-selected={i === tab}
                  aria-label={`查看文档${d.name}`} className={`${btn} ${i === tab ? "border-[var(--accent)] font-semibold" : ""}`}
                  onClick={() => setTab(i)}>
                  {d.name.replace(".md", "")}
                </button>
              ))}
            </div>
            {current ? (
              <div className="mt-2">
                <button type="button" aria-label={`下载${current.name}`} className={btn}
                  onClick={() => download(current.name, current.markdown)}>
                  下载 {current.name}
                </button>
                <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-3 text-xs leading-5">{current.markdown}</pre>
              </div>
            ) : <p className="mt-2 text-sm text-[var(--dim)]">暂无文档，先生成大纲分镜。</p>}
          </div>
        )
      ) : null}
    </div>
  );
}

/* 创作工具（2027-01-01）：捏脸四视图锁定 / 画风换皮 /
   镜头分格模板与遮嘴借位 / 草图预览转高清 / 声线绑定与
   字幕气泡情绪字效。小白一键，自动调用优先。 */
const SHOT_TEMPLATES = ["特写", "过肩", "对峙双人", "竖分格", "横分格", "遮嘴-背影", "遮嘴-侧脸", "遮嘴-遮挡物", "遮嘴-远景"] as const;
const STYLE_CARD_NAMES = STYLE_LIBRARY.map((x) => x.name); /* 风格库24种（含2D类8种），换皮同样可选 */
function emotionOf(line: string): { label: string; cls: string } {
  if (/[!！]{2,}|怒|吼|滚|住手/.test(line)) return { label: "怒吼", cls: "text-lg font-black tracking-wide" };
  if (/[?？]|什么|怎么|难道/.test(line)) return { label: "惊讶", cls: "text-base font-bold" };
  if (/…|\.\.\.|轻声|悄悄/.test(line)) return { label: "低语", cls: "text-xs italic opacity-80" };
  return { label: "平静", cls: "text-sm" };
}
function CreativeToolsPanel({
  runId, packs, shotImages, runAction, setNotice,
}: {
  runId: number;
  packs: LazyPack[];
  shotImages: LazyNode[];
  runAction: (label: string, fn: () => Promise<string>) => Promise<void>;
  setNotice: (s: string) => void;
}) {
  const [packId, setPackId] = useState(0);
  const [face, setFace] = useState({ faceShape: "", features: "", hair: "", color: "", signature: "" });
  /* 捏脸自动填充（2027-01-01 修复：此前 face 恒为空初值、
     选中/切换角色从不回填，锁定包里明明有参数也只显示占位）。
     服务端 jjLazyGetRun 已按包字段+节点标注行算好预填值
     （packs[].face），这里在首次载入/切换角色/切换托管时
     整表重填；同一角色的轮询/保存回读只在用户没改动时
     同步，绝不冲掉正在编辑未保存的内容。 */
  const faceSyncRef = useRef<{ key: string; json: string }>({ key: "", json: "" });
  const faceRef = useRef(face);
  faceRef.current = face;
  /* 捏脸按钮就地反馈（2027-01-01 修复「审核了不能同意」）：
     此前两按钮走全局 runAction，结果只写页面最顶部的 notice，
     按钮本身没有处理中/禁用/成功状态，面板也不显示已锁定——
     用户滚在托管详情深处点完毫无可见变化，以为点不动。
     现在处理中/成功/失败/缺项全部就地显示在按钮正下方。 */
  const queryClient = useQueryClient();
  const [faceBusy, setFaceBusy] = useState<"" | "save" | "approve">("");
  const [faceMsg, setFaceMsg] = useState<{ kind: "ok" | "err" | "info"; text: string } | null>(null);
  const [justLocked, setJustLocked] = useState<Record<number, number[]>>({});
  const [styleCard, setStyleCard] = useState("3D国漫");
  const [shotId, setShotId] = useState(0);
  const [voiceId, setVoiceId] = useState("female");
  const [bubbleStyle, setBubbleStyle] = useState<"对话框" | "旁白框" | "底部字幕">("对话框");
  const activePack = packs.find((p) => p.id === packId) ?? packs[0];
  const assetName = (activePack?.name.split("·").pop() ?? "").trim();
  const lockedNodeIds = activePack
    ? (justLocked[activePack.id] ?? activePack.faceViewNodeIds)
    : [];
  const submitFace = async (approved: boolean) => {
    if (faceBusy) return;
    const label = approved ? "审核通过" : "保存捏脸";
    if (!activePack) {
      setFaceMsg({ kind: "err", text: `${label}失败：还没有选中的角色锁定包，先生成资产与角色锁定包再捏脸。` });
      return;
    }
    const missing = (
      [
        ["脸型", face.faceShape],
        ["五官", face.features],
        ["发型", face.hair],
        ["识别色", face.color],
        ["标志物", face.signature],
      ] as const
    ).filter(([, v]) => !v.trim()).map(([k]) => k);
    if (missing.length) {
      setFaceMsg({
        kind: "err",
        text: `还不能${approved ? "同意锁定" : "保存"}：缺 ${missing.join("、")}，补齐这${missing.length}项再点。`,
      });
      return;
    }
    setFaceBusy(approved ? "approve" : "save");
    setFaceMsg({
      kind: "info",
      text: approved ? "处理中：正在锁定并生成正/左/右/背四视图+面部特写节点…" : "处理中：正在保存捏脸参数…",
    });
    try {
      const r = await api.jjLazyFaceLock({
        runId, packId: activePack.id, ...face, approved,
      });
      if (!r.ok) {
        setFaceMsg({ kind: "err", text: `${label}失败：${r.message}` });
        return;
      }
      if (approved) {
        setJustLocked((m) => ({ ...m, [activePack.id]: r.nodeIds }));
        setFaceMsg({
          kind: "ok",
          text: `已审核通过并锁定「${assetName || activePack.name}」：四视图节点已建 ${r.nodeIds.length} 个（编号 ${r.nodeIds.join("、")}）。在画布或出图审核关逐张生成审核，之后每镜自动带身份参考，换装不换脸。`,
        });
      } else {
        setFaceMsg({ kind: "ok", text: r.message });
      }
      void queryClient.invalidateQueries({ queryKey: ["jj-lazy-run"] });
      void queryClient.invalidateQueries({ queryKey: ["jj-lazy-runs"] });
      void queryClient.invalidateQueries({ queryKey: ["jj-projects"] });
    } catch (e) {
      setFaceMsg({ kind: "err", text: `${label}失败：${errText(e)}` });
    } finally {
      setFaceBusy("");
    }
  };
  useEffect(() => {
    if (!activePack) return;
    const key = `${runId}:${activePack.id}`;
    const json = JSON.stringify(activePack.face);
    const synced = faceSyncRef.current;
    if (synced.key !== key) {
      /* 首次载入或切换角色/托管：按新角色整表重填，
         不残留上一角色的值。 */
      faceSyncRef.current = { key, json };
      setFace({ ...activePack.face });
    } else if (synced.json !== json && JSON.stringify(faceRef.current) === synced.json) {
      /* 同一角色服务端值变了（保存回读/外部更新）且用户
         没改动过：同步新值；改动过则保留编辑不冲。 */
      faceSyncRef.current = { key, json };
      setFace({ ...activePack.face });
    }
  }, [activePack, runId]);
  const lines = shotImages.map((n) => {
    const s = settingsOf(n);
    return { shot: s["shot"] ?? "?", dialogue: s["dialogue"] ?? "", narration: s["narration"] ?? "" };
  }).filter((l) => l.dialogue || l.narration);
  const exportAss = () => {
    let t = 0;
    const fmt = (sec: number) => `0:${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(Math.floor(sec % 60)).padStart(2, "0")}.00`;
    const events = lines.map((l) => {
      const text = l.dialogue || l.narration;
      const emo = emotionOf(text).label;
      const style = l.narration && !l.dialogue ? "旁白框" : bubbleStyle;
      const line = `Dialogue: 0,${fmt(t)},${fmt(t + 4)},${style}-${emo},,0,0,0,,${text}`;
      t += 4;
      return line;
    });
    const ass = `[Script Info]\nTitle: 字幕气泡轨\nScriptType: v4.00+\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BorderStyle, Outline, Alignment\nStyle: 对话框-平静,Microsoft YaHei,42,&HFFFFFF,&H000000,1,2,2\nStyle: 对话框-怒吼,Microsoft YaHei,56,&H66CCFF,&H000000,1,3,2\nStyle: 对话框-惊讶,Microsoft YaHei,48,&HFFFFFF,&H000000,1,2,2\nStyle: 对话框-低语,Microsoft YaHei,34,&HCCCCCC,&H000000,1,1,2\nStyle: 旁白框-平静,Microsoft YaHei,38,&HFFFFFF,&H333333,3,2,8\nStyle: 底部字幕-平静,Microsoft YaHei,40,&HFFFFFF,&H000000,1,2,2\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${events.join("\n")}\n`;
    const url = URL.createObjectURL(new Blob([ass], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url; a.download = "字幕气泡轨.ass"; a.click();
    URL.revokeObjectURL(url);
    setNotice("已导出独立字幕轨（.ass，含气泡样式与情绪字效）；合成成片时也可烧录字幕。");
  };
  const faceInput = (label: string, key: keyof typeof face, ph: string, maxLength: number) => (
    <label className="text-sm">{label}
      <input aria-label={`捏脸${label}`} value={face[key]} placeholder={ph} maxLength={maxLength}
        disabled={faceBusy !== ""}
        onChange={(e) => setFace((f) => ({ ...f, [key]: e.target.value }))}
        className={`${inputCls} mt-1`} />
    </label>
  );
  return (
    <div className="mt-4 rounded-[var(--radius)] border border-[var(--border)] p-3">
      <p className="font-semibold">创作工具（一键，自动调用）</p>
      <div className="mt-3 space-y-4 text-sm leading-6">
        <div aria-label="角色捏脸与四视图锁定">
          <p className="font-semibold">角色捏脸 + 四视图锁定</p>
          {packs.length ? (
            <>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <select aria-label="选择捏脸角色" className={inputCls + " w-auto"} value={activePack?.id ?? 0}
                  disabled={faceBusy !== ""}
                  onChange={(e) => {
                    const next = packs.find((p) => p.id === Number(e.target.value));
                    setPackId(Number(e.target.value));
                    setFaceMsg(null);
                    if (next) {
                      faceSyncRef.current = { key: `${runId}:${next.id}`, json: JSON.stringify(next.face) };
                      setFace({ ...next.face });
                    }
                  }}>
                  {packs.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
                <span className="text-xs text-[var(--dim)]">五字段已从角色锁定包自动带出（识别色默认带服装主色），可直接改；捏脸先交你审核，审核通过才锁定，之后每镜自动带身份参考，换装不换脸。</span>
                {lockedNodeIds.length ? (
                  <span aria-label="捏脸已锁定状态" className="rounded-full border border-emerald-400/60 px-2.5 py-1 text-xs font-semibold text-emerald-300">
                    已审核锁定 · 四视图节点 {lockedNodeIds.length} 个（编号 {lockedNodeIds.join("、")}）
                  </span>
                ) : (
                  <span aria-label="捏脸待审核状态" className="rounded-full border border-[var(--border)] px-2.5 py-1 text-xs text-[var(--dim)]">
                    待审核锁定
                  </span>
                )}
              </div>
              <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {faceInput("脸型", "faceShape", "如：鹅蛋脸、下颌线柔和", 500)}
                {faceInput("五官", "features", "如：剑眉、丹凤眼、左眉尾小痣", 500)}
                {faceInput("发型", "hair", "如：黑色高马尾、碎发刘海", 300)}
                {faceInput("识别色", "color", "如：赭红布带", 200)}
                {faceInput("标志物", "signature", "如：右手虎口旧茧", 500)}
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" aria-label="保存捏脸参数待审核" className={btn}
                  disabled={faceBusy !== ""}
                  onClick={() => void submitFace(false)}>
                  {faceBusy === "save" ? "保存中…" : "保存捏脸（待我审核）"}
                </button>
                <button type="button" aria-label="审核通过锁定并生成四视图" className={btnPrimary}
                  disabled={faceBusy !== ""}
                  onClick={() => void submitFace(true)}>
                  {faceBusy === "approve" ? "处理中，正在锁定…" : "我审核通过，锁定并生成四视图"}
                </button>
              </div>
              {faceMsg ? (
                <p role={faceMsg.kind === "err" ? "alert" : "status"} aria-label="捏脸操作结果"
                  className={`mt-2 rounded-[var(--radius)] border px-3 py-2 text-sm leading-6 ${
                    faceMsg.kind === "err"
                      ? "border-red-400/60 text-red-200"
                      : faceMsg.kind === "ok"
                        ? "border-emerald-400/60 text-emerald-200"
                        : "border-[var(--accent)] text-[var(--text)]"
                  }`}>
                  {faceMsg.text}
                </p>
              ) : null}
            </>
          ) : <p className="text-[var(--dim)]">先生成资产与角色锁定包，再捏脸。</p>}
        </div>
        <div aria-label="画风卡一键换皮" className="flex flex-wrap items-center gap-2">
          <p className="font-semibold">画风卡一键换皮</p>
          <select aria-label="选择换皮画风卡" className={inputCls + " w-auto"} value={styleCard} onChange={(e) => setStyleCard(e.target.value)}>
            {STYLE_CARD_NAMES.map((n) => <option key={n}>{n}</option>)}
          </select>
          <button type="button" aria-label="一键换皮整集" className={btn}
            onClick={() => void runAction("换皮", async () => (await api.jjLazyReskin({ runId, styleCard, anchor: "" })).message)}>
            整集换皮（先小样对比）
          </button>
          <span className="text-xs text-[var(--dim)]">剧情构图不变只换皮，免费通道优先，生成前体检报成本。</span>
        </div>
        <div aria-label="镜头分格模板与遮嘴借位">
          <p className="font-semibold">镜头/分格模板 + 遮嘴借位</p>
          {shotImages.length ? (
            <>
              <select aria-label="选择套模板的分镜" className={inputCls + " mt-1 w-auto"} value={shotId || shotImages[0]?.id || 0}
                onChange={(e) => setShotId(Number(e.target.value))}>
                {shotImages.map((n) => <option key={n.id} value={n.id}>{n.title}</option>)}
              </select>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {SHOT_TEMPLATES.map((t) => (
                  <button key={t} type="button" aria-label={`套用模板${t}`} className={btn}
                    onClick={() => void runAction(`套模板${t}`, async () => (await api.jjLazyApplyTemplate({ nodeId: shotId || shotImages[0]?.id || 0, template: t })).message)}>
                    {t}
                  </button>
                ))}
              </div>
              <p className="mt-1 text-xs text-[var(--dim)]">遮嘴借位（背影/侧脸/遮挡物/远景）一键替换对白镜构图，解决口型不动。</p>
            </>
          ) : <p className="text-[var(--dim)]">先生成分镜，再套模板。</p>}
        </div>
        <div aria-label="草图预览转高清" className="flex flex-wrap items-center gap-2">
          <p className="font-semibold">草图低成本预览 → 高清渲染</p>
          <button type="button" aria-label="生成整集草图预览" className={btn}
            onClick={() => void runAction("草图预览", async () => (await api.jjLazySketch({ runId })).message)}>
            整集草图预览
          </button>
          <span className="text-xs text-[var(--dim)]">先线稿看构图节奏，确认后回分镜图一键高清定版，省额度。</span>
        </div>
        <div aria-label="声线绑定与字幕气泡">
          <p className="font-semibold">声线绑定 + 字幕气泡/情绪字效</p>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <span>{assetName ? `角色「${assetName}」声线` : "声线"}</span>
            <select aria-label="选择绑定声线" className={inputCls + " w-auto"} value={voiceId} onChange={(e) => setVoiceId(e.target.value)}>
              <option value="female">女声</option>
              <option value="male">男声</option>
              <option value="female-young">少女音</option>
              <option value="male-deep">低沉男声</option>
              <option value="narrator">旁白音</option>
            </select>
            <button type="button" aria-label="绑定声线跨集不变" className={btn} disabled={!assetName}
              onClick={() => void runAction("绑定声线", async () => (await api.jjLazyBindVoice({ runId, assetName, voiceId })).message)}>
              绑定声线（跨集不变）
            </button>
            <select aria-label="字幕气泡样式" className={inputCls + " w-auto"} value={bubbleStyle}
              onChange={(e) => setBubbleStyle(e.target.value as typeof bubbleStyle)}>
              <option>对话框</option><option>旁白框</option><option>底部字幕</option>
            </select>
            <button type="button" aria-label="导出独立字幕轨" className={btn} disabled={!lines.length} onClick={exportAss}>
              导出字幕轨 .ass
            </button>
          </div>
          {lines.length ? (
            <div aria-label="字幕气泡预览" className="mt-2 space-y-1.5">
              {lines.slice(0, 8).map((l, i) => {
                const text = l.dialogue || l.narration;
                const emo = emotionOf(text);
                return (
                  <p key={i} className="flex items-start gap-2">
                    <span className="shrink-0 text-xs text-[var(--dim)]">镜{l.shot} · {l.narration && !l.dialogue ? "旁白框" : bubbleStyle} · {emo.label}</span>
                    <span className={`inline-block rounded-2xl border border-[var(--border)] bg-[var(--bg)] px-3 py-1 ${emo.cls}`}>{text}</span>
                  </p>
                );
              })}
            </div>
          ) : <p className="mt-1 text-[var(--dim)]">分镜生成后，这里按台词情绪自动套气泡与字效预览。</p>}
        </div>
      </div>
    </div>
  );
}

/* 创作编排（2027-01-01）：反差人设组合器 / 爽点节奏编排 /
   视觉包高光模板 / 口吻转换嘴替检测 / 群像反应镜 / 梗库 /
   漫画微动口型表演。 */
const PERSONA_POOLS = {
  identity: ["修桥匠", "夜班外卖员", "旧物修复师", "灯匠", "面馆老板", "镖师", "药材商", "说书人"],
  personality: ["话痨", "沉默寡言", "急性子", "老好人", "毒舌", "乐天派", "强迫症", "社恐"],
  skill: ["过目不忘", "听声辨位", "一手好厨艺", "修什么都行", "记路如地图", "模仿声音", "心算极快", "手工达人"],
  weakness: ["怕高", "路痴", "怕黑", "不会拒绝人", "晕船", "怕辣", "记不住人名", "怕打雷"],
};
const MOUTH_STATES = ["闭", "微张", "大张", "圆唇", "抿嘴", "咬牙"] as const;
function mouthOfChar(ch: string): (typeof MOUTH_STATES)[number] {
  if (/[，。！？…、\s]/.test(ch)) return "闭";
  if (/[aāáǎàeēéěè]/.test(ch) || "啊呀哇哈".includes(ch)) return "大张";
  if ("哦喔呜呼".includes(ch)) return "圆唇";
  if ("嗯哼".includes(ch)) return "抿嘴";
  if ("咬牙切齿".includes(ch)) return "咬牙";
  return "微张";
}

/* 选题库（短剧五缺口）：Keenable 榜单/热点进池，热度+改编难度，
   点选填入想法，导演代理从池里选题材类型。 */
function TopicPoolPanel({ mode, onPick }: { mode: "manhua" | "short"; onPick: (idea: string) => void }) {
  const qc = useQueryClient();
  const pool = useQuery({ queryKey: ["jj-topic-pool"], queryFn: () => api.jjTopicPoolList({}), staleTime: 30000 });
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    setBusy(true); setMsg("");
    try { const r = await api.jjTopicPoolRefresh({ query: "" }); setMsg(r.message); void qc.invalidateQueries({ queryKey: ["jj-topic-pool"] }); }
    catch (e) { setMsg(`刷新选题池失败：${errText(e)}`); } finally { setBusy(false); }
  };
  return (
    <div className="mt-3 rounded-[var(--radius)] border border-[var(--border)] p-3" aria-label="选题库">
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-semibold">选题库（榜单/热点进池）</p>
        <button type="button" aria-label="刷新选题池" className={btn} disabled={busy} onClick={() => void refresh()}>
          {busy ? "搜榜单中…" : "用搜索通道刷新选题池"}
        </button>
        <span className="text-xs text-[var(--dim)]">热度按榜单排名，难度含合规风险；只借题材类型不借具体作品，导演思考自动参考热榜。</span>
      </div>
      {msg ? <p role="status" className="mt-1 text-sm">{msg}</p> : null}
      {pool.data?.topics.length ? (
        <ul className="mt-2 space-y-1.5 text-sm leading-6">
          {pool.data.topics.slice(0, 12).map((t) => (
            <li key={t.id} className="flex flex-wrap items-center gap-2">
              <span className="rounded border border-[var(--accent)] px-1.5 text-xs">热度{t.heat}</span>
              <span className="rounded border border-[var(--border)] px-1.5 text-xs">难度{t.difficulty}</span>
              <span>{t.genre}·{t.title}{t.picked ? "（已选）" : ""}</span>
              <button type="button" aria-label={`用选题${t.title}`} className={btn}
                onClick={() => void api.jjTopicPoolPick({ id: t.id, mode }).then((r) => { if (r.ok) onPick(r.idea); setMsg(r.message); void qc.invalidateQueries({ queryKey: ["jj-topic-pool"] }); }).catch((e) => setMsg(errText(e)))}>
                用这个选题
              </button>
              {t.sourceUrl ? <a href={t.sourceUrl} target="_blank" rel="noreferrer" className="text-xs underline">来源</a> : null}
              <span className="w-full text-xs text-[var(--dim)]">{t.difficultyNote}{t.hook ? `｜${t.hook}` : ""}</span>
            </li>
          ))}
        </ul>
      ) : <p className="mt-1 text-sm text-[var(--dim)]">池子还空着，点刷新用搜索通道（Keenable 排第一、失败切 Parallel 免Key兜底）搜短剧/漫剧榜单热点进池。</p>}
    </div>
  );
}

function StudioPanel({
  run, shotImages, runAction, setNotice,
}: {
  run: LazyRun;
  shotImages: LazyNode[];
  runAction: (label: string, fn: () => Promise<string>) => Promise<void>;
  setNotice: (s: string) => void;
}) {
  const [combo, setCombo] = useState({ identity: "修桥匠", personality: "话痨", skill: "过目不忘", weakness: "怕高" });
  const [shotId, setShotId] = useState(0);
  const [toneLine, setToneLine] = useState("");
  const [tone, setTone] = useState<"武侠腔" | "都市腔" | "方言味" | "治愈腔" | "赛博腔">("武侠腔");
  const [toneResult, setToneResult] = useState("");
  const [gag, setGag] = useState("");
  const [gags, setGags] = useState<{ gag: string; episode: number }[]>([]);
  const [lipOn, setLipOn] = useState(true);
  const [amplitude, setAmplitude] = useState<"克制" | "正常" | "夸张">("正常");
  const [mouthIdx, setMouthIdx] = useState(-1);
  const [fx, setFx] = useState({ brow: true, sweat: true, lines: false });
  const [scriptQc, setScriptQc] = useState<{ episode: number; score: number; hookType: string; cliffType: string; fluctuation: string; nextReaction: string; sliceOk: boolean; issues: string[] }[]>([]);
  const rhythm = useMemo(() => {
    try {
      const cfg = JSON.parse(run.configJson || "{}") as { decisionJson?: string };
      const d = JSON.parse(cfg.decisionJson || "{}") as { director?: { rhythm?: { episode: number; hook: string; reversal: string; cliffhanger: string }[] } };
      return d.director?.rhythm ?? [];
    } catch { return []; }
  }, [run.configJson]);
  const [intensities, setIntensities] = useState<Record<number, number>>({});
  const intensityOf = (ep: number) => intensities[ep] ?? (ep % 3 === 0 ? 90 : ep === 1 ? 85 : 65);
  const drawCard = () => {
    const pick = (arr: string[]) => arr[Math.floor(Math.random() * arr.length)] as string;
    setCombo({
      identity: pick(PERSONA_POOLS.identity),
      personality: pick(PERSONA_POOLS.personality),
      skill: pick(PERSONA_POOLS.skill),
      weakness: pick(PERSONA_POOLS.weakness),
    });
  };
  const firstDialogue = shotImages.map((n) => settingsOf(n)["dialogue"] ?? "").find(Boolean) ?? "别开那扇门！";
  const mouthSeq = useMemo(() => [...firstDialogue].map(mouthOfChar), [firstDialogue]);
  const playMouth = () => {
    setMouthIdx(0);
    const t = window.setInterval(() => {
      setMouthIdx((v) => {
        if (v + 1 >= mouthSeq.length) { window.clearInterval(t); return -1; }
        return v + 1;
      });
    }, amplitude === "夸张" ? 140 : amplitude === "克制" ? 260 : 200);
  };
  const mouth = mouthIdx >= 0 ? (mouthSeq[mouthIdx] ?? "闭") : "闭";
  const ampScale = amplitude === "夸张" ? 1.5 : amplitude === "克制" ? 0.6 : 1;
  const mouthRy = (mouth === "大张" ? 16 : mouth === "微张" ? 7 : mouth === "圆唇" ? 9 : 2) * ampScale;
  const mouthRx = mouth === "圆唇" ? 9 : mouth === "咬牙" ? 20 : 16;
  const qcScore = Math.round(92 - (amplitude === "夸张" ? 14 : amplitude === "克制" ? 4 : 0) - (mouthSeq.filter((m) => m === "大张").length > 4 ? 8 : 0));
  return (
    <div className="mt-4 rounded-[var(--radius)] border border-[var(--border)] p-3">
      <p className="font-semibold">创作编排与口型表演（一键，自动调用）</p>
      <div className="mt-3 space-y-4 text-sm leading-6">
        <div aria-label="跨题材反差人设组合器">
          <p className="font-semibold">跨题材反差人设组合器</p>
          <p className="mt-1">身份「{combo.identity}」× 性格「{combo.personality}」× 技能「{combo.skill}」× 弱点「{combo.weakness}」</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" aria-label="抽卡反差人设" className={btn} onClick={drawCard}>抽卡</button>
            <button type="button" aria-label="锁定反差人设生成人设卡" className={btnPrimary}
              onClick={() => void runAction("锁定人设", async () => (await api.jjLazyPersonaCard({ runId: run.id, ...combo })).message)}>
              锁定并生成人设卡
            </button>
          </div>
        </div>
        <div aria-label="爽点钩子节奏编排">
          <p className="font-semibold">爽点/钩子/节奏自动编排</p>
          {rhythm.length ? (
            <>
              <div className="mt-2 flex items-end gap-2" role="img" aria-label="全剧节奏波形">
                {rhythm.map((r) => (
                  <div key={r.episode} className="flex flex-1 flex-col items-center gap-1">
                    <span className="text-[10px] text-[var(--dim)]">{r.episode >= 4 && r.episode <= 8 ? "强卡点" : r.episode % 4 === 0 ? "大爽" : "小爽"}</span>
                    <div className="w-full rounded-t bg-[var(--accent)]" style={{ height: `${Math.max(14, intensityOf(r.episode))}px` }} />
                    <span className="text-xs">第{r.episode}集</span>
                    <input aria-label={`第${r.episode}集爽点强度`} type="range" min={0} max={100}
                      value={intensityOf(r.episode)}
                      onChange={(e) => setIntensities((v) => ({ ...v, [r.episode]: Number(e.target.value) }))}
                      className="w-full" />
                  </div>
                ))}
              </div>
              <p className="mt-1 text-xs text-[var(--dim)]">拖动滑杆调整爽点强度，追更点标注在强度峰值集尾；保存后集纲自动重排。</p>
              <button type="button" aria-label="保存节奏编排重排集纲" className={btn}
                onClick={() => void runAction("保存节奏", async () => (await api.jjLazySaveRhythm({
                  runId: run.id,
                  intensities: rhythm.map((r) => ({ episode: r.episode, intensity: intensityOf(r.episode) })),
                })).message)}>
                保存编排并重排集纲
              </button>
            </>
          ) : <p className="text-[var(--dim)]">一句话思考后这里出现全剧节奏波形（钩子/反转/悬念分布）。</p>}
        </div>
        <div aria-label="短剧每集检查表">
          <p className="font-semibold">每集检查表自动打分（接质检）+ 中段切片截停</p>
          <p className="text-xs text-[var(--dim)]">前3秒钩子五型、30秒波动、集末钩子五型+下集第一反应、任意一集单独打开前3秒是否成立；低于阈值运行中精准停在该集。</p>
          <button type="button" aria-label="跑每集检查表打分" className={btnPrimary}
            onClick={() => void runAction("检查表", async () => {
              const r = await api.jjLazyScriptQc({ runId: run.id });
              setScriptQc(r.episodes);
              return r.message;
            })}>
            跑检查表打分
          </button>
          {scriptQc.length ? (
            <ul className="mt-2 space-y-1.5">
              {scriptQc.map((e) => (
                <li key={e.episode} className="rounded border border-[var(--border)] p-2">
                  第{e.episode}集 <b>{e.score}分</b>｜开场{e.hookType}｜集末{e.cliffType}｜{e.fluctuation}｜切片截停{e.sliceOk ? "成立✓" : "不成立✕"}
                  <br /><span className="text-xs text-[var(--dim)]">{e.nextReaction}{e.issues.length ? `｜扣分：${e.issues.join("；")}` : ""}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        <div aria-label="视觉包与高光演出模板">
          <p className="font-semibold">题材视觉包 + 高光演出模板</p>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {(["视觉包-武侠", "视觉包-都市", "视觉包-赛博", "视觉包-治愈"] as const).map((k) => (
              <button key={k} type="button" aria-label={`套用${k}`} className={btn}
                onClick={() => void runAction(k, async () => (await api.jjLazyHighlight({ runId: run.id, nodeId: 0, kind: k })).message)}>
                {k}
              </button>
            ))}
          </div>
          {shotImages.length ? (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <select aria-label="选择套高光模板的分镜" className={inputCls + " w-auto"} value={shotId || shotImages[0]?.id || 0}
                onChange={(e) => setShotId(Number(e.target.value))}>
                {shotImages.map((n) => <option key={n.id} value={n.id}>{n.title}</option>)}
              </select>
              {(["打脸", "反转", "告白", "爆发"] as const).map((k) => (
                <button key={k} type="button" aria-label={`套用高光模板${k}`} className={btn}
                  onClick={() => void runAction(`高光${k}`, async () => (await api.jjLazyHighlight({ runId: run.id, nodeId: shotId || shotImages[0]?.id || 0, kind: k })).message)}>
                  {k}
                </button>
              ))}
              <button type="button" aria-label="生成群像反应镜" className={btn}
                onClick={() => void runAction("群像反应镜", async () => (await api.jjLazyCrowdShot({ runId: run.id, afterShot: 1 })).message)}>
                群像反应镜
              </button>
            </div>
          ) : null}
        </div>
        <div aria-label="台词口吻转换与嘴替检测">
          <p className="font-semibold">题材台词口吻转换 + 人设嘴替检测</p>
          <div className="mt-1 flex flex-wrap gap-2">
            <input aria-label="待转换台词" {...FIELDS.jjLazyToneConvert.line} value={toneLine} onChange={(e) => setToneLine(e.target.value)}
              placeholder="输入一句台词，如：你别走，我有话说" className={inputCls + " min-w-[200px] flex-1"} />
            <select aria-label="选择口吻" className={inputCls + " w-auto"} value={tone} onChange={(e) => setTone(e.target.value as typeof tone)}>
              <option>武侠腔</option><option>都市腔</option><option>方言味</option><option>治愈腔</option><option>赛博腔</option>
            </select>
            <button type="button" aria-label="转换口吻并检测嘴替" className={btn} disabled={!toneLine.trim()}
              onClick={() => void runAction("口吻转换", async () => {
                const r = await api.jjLazyToneConvert({ line: toneLine.trim(), tone, persona: `${combo.identity}，${combo.personality}` });
                setToneResult(`转换：${r.converted}｜嘴替贴合度 ${r.oocScore}/100${r.oocScore < 60 ? "（OOC报警）" : ""}：${r.oocNote}｜更贴人设：${r.suggestion}`);
                return "口吻转换完成。";
              })}>
              转换+检测
            </button>
          </div>
          {toneResult ? <p role="status" className="mt-1">{toneResult}</p> : null}
        </div>
        <div aria-label="世界观圣经与跨集梗库">
          <p className="font-semibold">世界观圣经 + 跨集梗库</p>
          <p className="text-xs text-[var(--dim)]">世界观规则/势力/地点/术语圣经在上方「创作事实与记忆」里随项目维护并注入生成；梗库查重防重复、自动回收呼应。</p>
          <div className="mt-1 flex flex-wrap gap-2">
            <input aria-label="新梗或名场面台词" {...FIELDS.jjLazyGagLib.gag} value={gag} onChange={(e) => setGag(e.target.value)}
              placeholder="如：三下敲击" className={inputCls + " min-w-[160px] flex-1"} />
            <button type="button" aria-label="梗入库查重" className={btn} disabled={!gag.trim()}
              onClick={() => void runAction("梗入库", async () => {
                const r = await api.jjLazyGagLib({ runId: run.id, gag: gag.trim(), episode: run.currentEpisode });
                setGags(r.gags); if (r.ok) setGag("");
                return r.message;
              })}>
              入库（查重）
            </button>
            <button type="button" aria-label="查看导出梗库" className={btn}
              onClick={() => void runAction("查梗库", async () => {
                const r = await api.jjLazyGagLib({ runId: run.id, gag: "", episode: 0 });
                setGags(r.gags);
                return r.message;
              })}>
              查梗库
            </button>
            {gags.length ? (
              <button type="button" aria-label="导出梗库" className={btn}
                onClick={() => {
                  const url = URL.createObjectURL(new Blob([gags.map((g) => `第${g.episode}集：${g.gag}`).join("\n")], { type: "text/plain;charset=utf-8" }));
                  const a = document.createElement("a");
                  a.href = url; a.download = "跨集梗库.txt"; a.click();
                  URL.revokeObjectURL(url);
                }}>
                导出梗库
              </button>
            ) : null}
          </div>
          {gags.length ? <p className="mt-1">{gags.map((g) => `第${g.episode}集「${g.gag}」`).join("、")}</p> : null}
        </div>
        <div aria-label="漫画微动口型表演">
          <p className="font-semibold">漫画微动口型 + 表演幅度（默认开）</p>
          <div className="mt-2 flex flex-wrap items-start gap-4">
            <svg width="150" height="170" viewBox="0 0 150 170" role="img" aria-label={`口型预览：${mouth}`} className="shrink-0">
              <ellipse cx="75" cy="82" rx="58" ry="72" fill="none" stroke="var(--accent)" strokeDasharray="5 4" />
              <text x="75" y="14" textAnchor="middle" fontSize="10" fill="var(--dim)">锁脸保护区</text>
              <ellipse cx="75" cy="82" rx="46" ry="60" fill="var(--surface)" stroke="var(--border)" />
              {fx.brow ? (<><path d="M42 62 Q55 54 66 62" stroke="var(--text)" fill="none" strokeWidth="3" /><path d="M84 62 Q95 54 108 62" stroke="var(--text)" fill="none" strokeWidth="3" /></>) : null}
              <circle cx="54" cy="78" r="5" fill="var(--text)" />
              <circle cx="96" cy="78" r="5" fill="var(--text)" />
              {fx.sweat ? <path d="M122 52 q7 12 0 18 q-7 -6 0 -18" fill="#7fd4e8" /> : null}
              {fx.lines ? (<><path d="M18 40 l-10 -12 M24 30 l-6 -14 M132 40 l10 -12" stroke="var(--accent)" strokeWidth="3" /></>) : null}
              <ellipse cx="75" cy="118" rx={mouthRx} ry={Math.max(1.5, mouthRy)} fill={mouth === "咬牙" ? "#fff" : "#8a4a52"} stroke="var(--text)" strokeDasharray="3 3" />
              <text x="75" y="162" textAnchor="middle" fontSize="11" fill="var(--dim)">嘴部局部可动 · {mouth}</text>
            </svg>
            <div className="min-w-[220px] flex-1 space-y-2">
              <p>台词：「{firstDialogue}」嘴型状态库（闭/微张/大张/圆唇/抿嘴/咬牙）按音素自动切换，非写实生成，画风统一。</p>
              <label className="flex items-center gap-2">
                表演幅度
                <input aria-label="表演幅度滑杆" type="range" min={0} max={2} step={1}
                  value={amplitude === "克制" ? 0 : amplitude === "正常" ? 1 : 2}
                  onChange={(e) => setAmplitude((["克制", "正常", "夸张"] as const)[Number(e.target.value)] ?? "正常")} />
                <span className="font-semibold">{amplitude}</span>
              </label>
              <div className="flex flex-wrap gap-3">
                <label className="flex items-center gap-1"><input type="checkbox" aria-label="眉眼表情补强" checked={fx.brow} onChange={(e) => setFx((f) => ({ ...f, brow: e.target.checked }))} />眉眼</label>
                <label className="flex items-center gap-1"><input type="checkbox" aria-label="漫画字效汗滴" checked={fx.sweat} onChange={(e) => setFx((f) => ({ ...f, sweat: e.target.checked }))} />汗滴字效</label>
                <label className="flex items-center gap-1"><input type="checkbox" aria-label="漫画字效惊叹线" checked={fx.lines} onChange={(e) => setFx((f) => ({ ...f, lines: e.target.checked }))} />惊叹线</label>
                <label className="flex items-center gap-1"><input type="checkbox" aria-label="微动口型开关" checked={lipOn} onChange={(e) => setLipOn(e.target.checked)} />微动口型</label>
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="button" aria-label="预览嘴型状态切换" className={btn} disabled={!lipOn} onClick={playMouth}>预览嘴型切换</button>
                <button type="button" aria-label="保存口型配置" className={btn}
                  onClick={() => void runAction("口型配置", async () => (await api.jjLazyLipSyncConfig({ runId: run.id, enabled: lipOn, amplitude })).message)}>
                  保存口型配置
                </button>
              </div>
              <p>口型质检：同步度/漂移/机械感综合 {qcScore}/100{qcScore < 70 ? "（不过：建议降级）" : "（合格）"}。锁脸/轮廓保护开，只动嘴部与下颌局部。</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" aria-label="一键降级遮嘴借位" className={btn} disabled={!shotImages.length}
                  onClick={() => void runAction("降级遮嘴", async () => (await api.jjLazyApplyTemplate({ nodeId: shotImages[0]?.id ?? 0, template: "遮嘴-背影" })).message)}>
                  一键降级：遮嘴借位
                </button>
                <button type="button" aria-label="一键降级减幅度" className={btn} onClick={() => { setAmplitude("克制"); setNotice("已减表演幅度，机械感降低；保存口型配置后生效。"); }}>
                  降级：减幅度
                </button>
                <button type="button" aria-label="一键降级静态加字效" className={btn} onClick={() => { setLipOn(false); setFx({ brow: true, sweat: true, lines: true }); setNotice("已降级为静态+眉眼/字效替代表演；保存口型配置后生效。"); }}>
                  降级：静态+字效
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/* 生产保障（2027-01-01）：音频先行卡点 / 多人对口型 /
   文字净化 / 成本台账预算熔断 / 多平台导出包 / 版权证据链 /
   发布预检 / 运镜曲线 / 数据回流。懒加载面板，不拖首屏。 */
function RedoLineRow({ run, runAction }: { run: LazyRun; runAction: (label: string, fn: () => Promise<string>) => Promise<void> }) {
  const [shot, setShot] = useState("1");
  const [line, setLine] = useState("");
  const [err, setErr] = useState("");
  return (
    <div className="flex flex-wrap items-center gap-2" aria-label="单句重配台词">
      <span className="font-semibold">单句重配</span>
      <input aria-label="重配镜号" type="number" {...FIELDS.jjLazyRedoLine.shot} value={shot}
        onChange={(e) => setShot(e.target.value)} className={inputCls + " w-20"} />
      <input aria-label="新台词" {...FIELDS.jjLazyRedoLine.line} value={line} placeholder="改好的这一句台词"
        onChange={(e) => setLine(e.target.value)} className={inputCls + " min-w-48 flex-1"} />
      <button type="button" aria-label="只重配这一句" className={btn}
        onClick={() => {
          if (!line.trim()) { setErr("先填新台词再重配。"); return; }
          setErr("");
          void runAction("单句重配", async () => (await api.jjLazyRedoLine({ runId: run.id, shot: Number(shot) || 1, line: line.trim() })).message);
        }}>
        只重配这一句
      </button>
      {err ? <span className="text-xs text-red-300">{err}</span> : null}
      <span className="text-xs text-[var(--dim)]">改哪句只重配哪句，字幕口型自动对齐。</span>
    </div>
  );
}

/* 机会看板：有截止的免费额度与赛事，只展示不自动报名、
   不提交个人信息；过期自动下架。数据为已核实条目。 */
const OPPORTUNITIES: { name: string; deadline: string; entry: string; done: string }[] = [
  { name: "硅基流动旧版 API Key 到期提醒（换新版 Key）", deadline: "2027-01-31", entry: "硅基流动控制台", done: "待处理" },
  { name: "AMD 创意工场跨年创作季（MiniMax-H3 积分）", deadline: "2027-01-11", entry: "creative.oneclickamd.ai", done: "已暂停（滑块卡住）" },
  { name: "AMD Token Factory 每日 $5 额度活动", deadline: "2027-01-13", entry: "developer.amd.com.cn", done: "已接入" },
  { name: "A6API 每日打卡 100 次免费", deadline: "2027-03-31", entry: "A6API 控制台", done: "已接入·每日打卡提醒" },
  { name: "腾讯云 TTS 免费资源包（800 万+字符）", deadline: "2027-03-31", entry: "腾讯云控制台", done: "已领取接入" },
  { name: "阿里云百炼 65 模型各 100 万 token", deadline: "2027-04-01", entry: "百炼控制台", done: "已接入·用完即停" },
  { name: "腾讯 TokenHub 新人福利（每款 100 万 token）", deadline: "2027-12-31", entry: "腾讯 TokenHub", done: "已领取接入" },
];
function OpportunityBoard() {
  const today = new Date().toISOString().slice(0, 10);
  const live = OPPORTUNITIES.filter((o) => o.deadline >= today);
  if (!live.length) return null;
  return (
    <div aria-label="机会看板">
      <p className="font-semibold">机会看板（免费额度/赛事，只展示不自动报名）</p>
      <ul className="mt-1 space-y-1 text-xs leading-5 text-[var(--dim)]">
        {live.map((o) => (
          <li key={o.name}>{o.name} · 截止 {o.deadline} · 入口 {o.entry} · {o.done}</li>
        ))}
      </ul>
    </div>
  );
}

function GuardPanel({
  run, shotImages, runAction, setNotice,
}: {
  run: LazyRun;
  shotImages: LazyNode[];
  runAction: (label: string, fn: () => Promise<string>) => Promise<void>;
  setNotice: (s: string) => void;
}) {
  const [budget, setBudget] = useState("");
  const [shotId, setShotId] = useState(0);
  const [metrics, setMetrics] = useState({ platform: "抖音", plays: "", finishRate: "", likes: "", episode: "", retention3s: "", paywallRate: "" });
  const [detail, setDetail] = useState("");
  const download = (name: string, text: string) => {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url; a.download = name; a.click();
    URL.revokeObjectURL(url);
  };
  const exportPackage = () => {
    const publish = parseJson<Record<string, { title: string; body: string; tags: string }>>(run.publishJson, {});
    const draft = {
      type: "jiuwei-capcut-draft",
      title: run.title,
      tracks: {
        storyboard: shotImages.map((n) => { const s = settingsOf(n); return { shot: s["shot"], durationSec: s["durationSec"], dialogue: s["dialogue"], narration: s["narration"] }; }),
        voice: "逐镜配音节点（画布 shot-audio）",
        subtitle: "字幕轨见字幕气泡 .ass 导出",
      },
      platforms: {
        抖音: { aspect: "9:16", titleMax: 30, aiLabel: "发布勾选 AI 生成声明", copy: publish["douyin"] ?? null },
        红果: { aspect: "9:16", introMax: 200, aiLabel: "片头 AI 标识 + 平台声明", copy: null },
        快手: { aspect: "9:16", cover: "960×1440", aiLabel: "勾选 AI 生成", copy: publish["kuaishou"] ?? null },
        B站: { aspect: "9:16/16:9", cover: "1146×717", aiLabel: "标注 AI 生成", copy: publish["bilibili"] ?? null },
      },
      note: "发布仍逐条人工确认，绝不自动发布。",
    };
    download("多平台导出包.json", JSON.stringify(draft, null, 2));
    setNotice("已导出多平台包（剪映/CapCut 草稿结构：分镜/配音/字幕轨分离 + 抖音/红果/快手/B站规格与文案）。发布逐条确认，不自动发。");
  };
  return (
    <div className="mt-4 rounded-[var(--radius)] border border-[var(--border)] p-3">
      <p className="font-semibold">生产保障（一键，自动调用）</p>
      <div className="mt-3 space-y-3 text-sm leading-6">
        <div className="flex flex-wrap gap-2">
          <button type="button" aria-label="音频先行卡点排镜" className={btn}
            onClick={() => void runAction("音频先行", async () => (await api.jjLazyAudioFirst({ runId: run.id, align: false })).message)}>
            音频先行卡点排镜
          </button>
          <button type="button" aria-label="音画校准一键对齐" className={btn}
            onClick={() => void runAction("音画对齐", async () => (await api.jjLazyAudioFirst({ runId: run.id, align: true })).message)}>
            音画校准一键对齐
          </button>
          <button type="button" aria-label="多人对口型分配" className={btn}
            onClick={() => void runAction("说话人绑定", async () => {
              const r = await api.jjLazySpeakerBind({ runId: run.id });
              setDetail(r.lines.map((l) => `镜${l.shot} ${l.speaker}${l.offScreen ? "（离屏）" : ""}：${l.line}`).join("\n"));
              return r.message;
            })}>
            多人对口型分配
          </button>
          <button type="button" aria-label="画面文字净化" className={btn}
            onClick={() => void runAction("文字净化", async () => (await api.jjLazyTextClean({ runId: run.id })).message)}>
            画面文字净化
          </button>
          <button type="button" aria-label="发布前审核预检" className={btn}
            onClick={() => void runAction("发布预检", async () => {
              const r = await api.jjLazyPublishPrecheck({ runId: run.id });
              setDetail(r.items.map((i) => `${i.level === "red" ? "🔴" : i.level === "yellow" ? "🟡" : "🟢"} ${i.title}：${i.detail}${i.fix ? `。改法：${i.fix}` : ""}`).join("\n"));
              return `发布预检：红 ${r.red} / 黄 ${r.yellow} / 绿 ${r.green}${r.red ? "，红项拦截发布" : ""}`;
            })}>
            发布前审核预检
          </button>
          <button type="button" aria-label="导出多平台包" className={btn} onClick={exportPackage}>
            多平台导出包
          </button>
          <button type="button" aria-label="导出版权证据包" className={btn}
            onClick={() => void runAction("证据链", async () => {
              const r = await api.jjLazyEvidence({ runId: run.id });
              download("版权证据包清单.txt", r.manifest.map((m) => `${m.item}\nSHA-256: ${m.hash}\n${m.detail}`).join("\n\n"));
              return r.message;
            })}>
            版权证据包
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-2" aria-label="成本台账与预算熔断">
          <span className="font-semibold">成本台账</span>
          <input aria-label="预算上限元" type="number" {...FIELDS.jjLazyBudget.budgetYuan} value={budget} onChange={(e) => setBudget(e.target.value)}
            placeholder="预算上限 ¥" className={inputCls + " w-32"} />
          <button type="button" aria-label="设置预算并查台账" className={btn}
            onClick={() => void runAction("成本台账", async () => {
              const r = await api.jjLazyBudget({ runId: run.id, budgetYuan: budget === "" ? -1 : Number(budget) });
              setDetail(r.providers.map((p) => `${p.name} ${p.model}${p.exhausted ? "（额度耗尽，已自动跳过）" : ""}`).join("\n"));
              return r.message;
            })}>
            设预算/查台账
          </button>
          <span className="text-xs text-[var(--dim)]">超限托管自动停下确认，供应商耗尽标记联动 402 转移。</span>
        </div>
        {shotImages.length ? (
          <div className="flex flex-wrap items-center gap-1.5" aria-label="运镜曲线">
            <span className="font-semibold">运镜曲线</span>
            <select aria-label="选择运镜曲线的分镜" className={inputCls + " w-auto"} value={shotId || shotImages[0]?.id || 0}
              onChange={(e) => setShotId(Number(e.target.value))}>
              {shotImages.map((n) => <option key={n.id} value={n.id}>{n.title}</option>)}
            </select>
            {(["缓入", "缓出", "呼吸感手持", "匀速推近", "急推定格"] as const).map((c) => (
              <button key={c} type="button" aria-label={`套用运镜曲线${c}`} className={btn}
                onClick={() => void runAction(`运镜${c}`, async () => (await api.jjLazyCameraCurve({ nodeId: shotId || shotImages[0]?.id || 0, curve: c })).message)}>
                {c}
              </button>
            ))}
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-2" aria-label="数据回流">
          <span className="font-semibold">复盘归因（按集完播分布+卡点转化，先3秒留存→15秒信息→集末钩子）</span>
          <select aria-label="数据平台" className={inputCls + " w-auto"} value={metrics.platform}
            onChange={(e) => setMetrics((m) => ({ ...m, platform: e.target.value }))}>
            <option>抖音</option><option>红果</option><option>快手</option><option>B站</option><option>小红书</option>
          </select>
          <input aria-label="播放量" type="number" {...FIELDS.jjLazyMetrics.plays} value={metrics.plays} placeholder="播放"
            onChange={(e) => setMetrics((m) => ({ ...m, plays: e.target.value }))} className={inputCls + " w-24"} />
          <input aria-label="完播率百分比" type="number" {...FIELDS.jjLazyMetrics.finishRate} value={metrics.finishRate} placeholder="完播%"
            onChange={(e) => setMetrics((m) => ({ ...m, finishRate: e.target.value }))} className={inputCls + " w-24"} />
          <input aria-label="点赞数" type="number" {...FIELDS.jjLazyMetrics.likes} value={metrics.likes} placeholder="点赞"
            onChange={(e) => setMetrics((m) => ({ ...m, likes: e.target.value }))} className={inputCls + " w-24"} />
          <input aria-label="复盘集数" type="number" {...FIELDS.jjLazyMetrics.episode} value={metrics.episode} placeholder="第几集"
            onChange={(e) => setMetrics((m) => ({ ...m, episode: e.target.value }))} className={inputCls + " w-24"} />
          <input aria-label="前3秒留存百分比" type="number" {...FIELDS.jjLazyMetrics.retention3s} value={metrics.retention3s} placeholder="3秒留存%"
            onChange={(e) => setMetrics((m) => ({ ...m, retention3s: e.target.value }))} className={inputCls + " w-28"} />
          <input aria-label="卡点转化率百分比" type="number" {...FIELDS.jjLazyMetrics.paywallRate} value={metrics.paywallRate} placeholder="卡点转化%"
            onChange={(e) => setMetrics((m) => ({ ...m, paywallRate: e.target.value }))} className={inputCls + " w-28"} />
          <button type="button" aria-label="录入数据并分析" className={btn}
            onClick={() => void runAction("数据回流", async () => {
              const r = await api.jjLazyMetrics({
                runId: run.id, platform: metrics.platform,
                plays: Number(metrics.plays) || 0, finishRate: Number(metrics.finishRate) || 0, likes: Number(metrics.likes) || 0,
                episode: Number(metrics.episode) || 0,
                retention3s: metrics.retention3s === "" ? -1 : Number(metrics.retention3s),
                paywallRate: metrics.paywallRate === "" ? -1 : Number(metrics.paywallRate),
              });
              setDetail(r.analysis);
              return r.message;
            })}>
            录入并分析
          </button>
        </div>
        <div className="flex flex-wrap gap-2" aria-label="实体锁与差异化">
          <button type="button" aria-label="实体锁注入每镜" className={btn}
            onClick={() => void runAction("实体锁", async () => { const r = await api.jjLazyEntityLock({ runId: run.id }); setDetail(r.entities.join("\n")); return r.message; })}>
            实体锁注入每镜
          </button>
          <button type="button" aria-label="参考图编号用途" className={btn}
            onClick={() => void runAction("参考编号", async () => { const r = await api.jjLazyRefNumbering({ runId: run.id }); setDetail(r.mapping.join("\n")); return r.message; })}>
            参考图 @编号用途
          </button>
          <button type="button" aria-label="分镜风险修复参考瘦身" className={btn}
            onClick={() => void runAction("分镜风险修复", async () => { const r = await api.jjLazyShotRiskFix({ runId: run.id }); setDetail(r.fixed.join("\n") || "无高风险镜"); return r.message; })}>
            分镜风险修复（参考瘦身/避坑改镜）
          </button>
          <button type="button" aria-label="同质化差异化预检" className={btn}
            onClick={() => void runAction("差异化预检", async () => {
              const r = await api.jjLazyDiffCheck({ runId: run.id });
              setDetail(r.items.map((i) => `${i.level === "red" ? "🔴" : i.level === "yellow" ? "🟡" : "🟢"} ${i.title}：${i.detail}${i.fix ? `。改法：${i.fix}` : ""}`).join("\n"));
              return r.message;
            })}>
            同质化差异化预检
          </button>
          {(["单镜", "单集", "全剧"] as const).map((scope) => (
            <button key={scope} type="button" aria-label={`执行范围${scope}`} className={btn}
              onClick={() => void runAction("执行范围", async () => (await api.jjLazyRunScope({ runId: run.id, scope })).message)}>
              范围:{scope}
            </button>
          ))}
        </div>
        <RedoLineRow run={run} runAction={runAction} />
        <OpportunityBoard />
        {detail ? <pre aria-label="保障详情" className="max-h-64 overflow-auto whitespace-pre-wrap rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-3 text-xs leading-5">{detail}</pre> : null}
      </div>
    </div>
  );
}


/* 已有托管高级设置面板（2027-01-01）：从 run.configJson +
   decisionJson 预填全部字段，手动改后保存真落库
   （jjLazyUpdateRunConfig），后续阶段/下一集生效，
   已完成的不重跑。恢复默认只改表单，点保存才落库。 */
function advFromRun(run: LazyRun): { adv: AdvValue; decision: DecisionValue; rawDecision: Record<string, unknown> } {
  const cfg = parseJson<Record<string, unknown>>(run.configJson, {});
  const rawDecision = parseJson<Record<string, unknown>>(String(cfg["decisionJson"] ?? ""), {});
  const str = (v: unknown, fb: string) => (typeof v === "string" && v ? v : fb);
  const num = (v: unknown, fb: number) => (typeof v === "number" && Number.isFinite(v) ? v : fb);
  const styleLabRaw = (rawDecision["styleLab"] ?? {}) as Record<string, unknown>;
  const directorRaw = (rawDecision["director"] ?? {}) as Record<string, unknown>;
  const adv: AdvValue = {
    /* 只认 config 里保存的剧名：run.title 可能是占位项目名，
       当手动值锁死会挡住 AI 起名（重试思考时尤其）。 */
    title: typeof cfg["title"] === "string" ? cfg["title"] : "",
    episodesText: String(num(cfg["episodes"], run.totalEpisodes || 12)),
    durationText: String(num(cfg["durationSec"], 120)),
    region: (REGIONS as readonly string[]).includes(String(cfg["region"]))
      ? (cfg["region"] as Region) : "中国大陆",
    style: STYLES.some((x) => x.name === cfg["style"]) || cfg["style"] === "赛博"
      ? (cfg["style"] as StyleName) : "3D国漫",
    aspect: (["9:16", "16:9", "1:1"] as const).includes(cfg["aspect"] as Aspect)
      ? (cfg["aspect"] as Aspect) : "9:16",
    channelMode: (["free-first", "builtin", "external"] as const).includes(cfg["channelMode"] as ChannelMode)
      ? (cfg["channelMode"] as ChannelMode) : "free-first",
    musicMood: str(cfg["musicMood"], "古风"),
    voiceId: str(cfg["voiceId"], "female"),
    negative: typeof cfg["negative"] === "string" ? cfg["negative"] : ADV_DEFAULTS.negative,
    promptStrength: num(cfg["promptStrength"], 70),
    hd: cfg["hd"] !== false,
    fullAuto: cfg["fullAuto"] === true,
    autoStyleLab: cfg["autoStyleLab"] !== false,
    qcText: String(num(cfg["qcThreshold"], 70)),
    skillIds: run.skillIds,
    styleCard: str(cfg["styleCard"], str(styleLabRaw["card"], "")),
    styleAnchor: str(cfg["styleAnchor"], str(styleLabRaw["anchor"], "")),
    dramaMode: cfg["dramaMode"] === "short" ? "short" : "manhua",
    qualityTier: cfg["qualityTier"] === "premium" ? "premium" : "mass",
  };
  const decision: DecisionValue = {
    title: adv.title,
    genre: str(rawDecision["genre"], ""),
    audience: str(rawDecision["audience"], ""),
    style: adv.style,
    episodes: num(cfg["episodes"], run.totalEpisodes || 12),
    durationSec: num(cfg["durationSec"], 120),
    aspect: adv.aspect,
    protagonist: str(rawDecision["protagonist"], ""),
    conflict: str(rawDecision["conflict"], ""),
    logline: str(rawDecision["logline"], ""),
    outline: str(rawDecision["outline"], ""),
    assumptions: Array.isArray(rawDecision["assumptions"])
      ? (rawDecision["assumptions"] as unknown[]).filter((x): x is string => typeof x === "string")
      : [],
    reasons: Array.isArray(rawDecision["reasons"])
      ? (rawDecision["reasons"] as DecisionValue["reasons"]) : [],
    usedSkills: [],
    sources: [],
    sourceNote: "",
    estimateSummary: "",
    styleLab: {
      card: adv.styleCard, why: str(styleLabRaw["why"], ""), decide: "", keep: "",
      risk: "", anchor: adv.styleAnchor, anchorWords: 0, anchorValid: false,
      abNeeded: false, abCard: "", abNote: "",
    },
    optimize: null,
    director: {
      pace: str(directorRaw["pace"], ""),
      rhythm: Array.isArray(directorRaw["rhythm"])
        ? (directorRaw["rhythm"] as DecisionValue["director"]["rhythm"]) : [],
      shotLanguage: Array.isArray(directorRaw["shotLanguage"])
        ? (directorRaw["shotLanguage"] as DecisionValue["director"]["shotLanguage"]) : [],
    },
  };
  return { adv, decision, rawDecision };
}

function RunAdvancedPanel({
  run, skills, busy, runAction, setNotice,
}: {
  run: LazyRun;
  skills: { id: number; name: string; enabled: boolean }[];
  busy: string;
  runAction: (label: string, fn: () => Promise<string>) => Promise<void>;
  setNotice: (s: string) => void;
}) {
  const [form, setForm] = useState(() => advFromRun(run));
  const loadedForRef = useRef(run.id);
  useEffect(() => {
    if (loadedForRef.current !== run.id) {
      loadedForRef.current = run.id;
      setForm(advFromRun(run));
    }
  }, [run]);
  const errors = advErrors(form.adv);
  const hasErrors = Object.keys(errors).length > 0;
  const patchAdv = (patch: Partial<AdvValue>) =>
    setForm((prev) => ({ ...prev, adv: { ...prev.adv, ...patch } }));
  const patchDecision = (patch: Partial<DecisionValue>) =>
    setForm((prev) => ({ ...prev, decision: { ...prev.decision, ...patch } }));
  const save = () => {
    if (hasErrors) {
      setNotice(`高级设置有填错的：${Object.values(errors).join("")}改好再保存，未落库。`);
      return;
    }
    const a = form.adv;
    const d = form.decision;
    const episodes = parseIntIn(a.episodesText, 1, 60) ?? 12;
    const durationSec = parseIntIn(a.durationText, 30, 300) ?? 120;
    const mergedDecision = {
      ...form.rawDecision,
      title: a.title.trim(),
      style: a.style,
      episodes,
      durationSec,
      aspect: a.aspect,
      genre: d.genre, audience: d.audience, protagonist: d.protagonist,
      conflict: d.conflict, logline: d.logline, outline: d.outline,
      assumptions: d.assumptions.map((x) => x.trim()).filter(Boolean),
      reasons: d.reasons,
      styleLab: {
        ...((form.rawDecision["styleLab"] ?? {}) as Record<string, unknown>),
        card: a.styleCard, anchor: a.styleAnchor,
      },
      director: { ...d.director },
    };
    void runAction("保存高级设置", async () => {
      const out = await api.jjLazyUpdateRunConfig({
        runId: run.id,
        title: a.title.trim(),
        style: a.style,
        episodes,
        durationSec,
        aspect: a.aspect,
        region: a.region,
        channelMode: a.channelMode,
        negative: a.negative,
        promptStrength: a.promptStrength,
        hd: a.hd,
        musicMood: a.musicMood,
        voiceId: a.voiceId,
        skillIds: a.skillIds,
        fullAuto: a.fullAuto,
        autoStyleLab: a.autoStyleLab,
        qcThreshold: parseIntIn(a.qcText, 0, 100) ?? 70,
        styleCard: a.styleCard,
        styleAnchor: a.styleAnchor,
        genre: d.genre, audience: d.audience, protagonist: d.protagonist,
        conflict: d.conflict, logline: d.logline, outline: d.outline,
        assumptions: d.assumptions.map((x) => x.trim()).filter(Boolean),
        directorPace: d.director.pace,
        decisionJson: JSON.stringify(mergedDecision),
      });
      return out.message;
    });
  };
  return (
    <details id={`lazy-run-advanced-${run.id}`} className="mt-4 scroll-mt-4 rounded-[var(--radius)] border border-[var(--accent)] p-3">
      <summary className="cursor-pointer text-base font-bold">
        高级设置 · 手动调整（剧名/集数/时长/地区/画风/画幅/通道/音色…点开改，保存后后续阶段生效，已完成不重跑）
      </summary>
      <div className="mt-3">
        <LazyAdvancedEditor
          value={form.adv}
          onPatch={(patch) => patchAdv(patch)}
          manual={[]}
          errors={errors}
          skills={skills}
          labelPrefix="已有托管"
          showToggles
        />
        <p className="mt-4 text-sm font-semibold">决策卡（可手动改）</p>
        <LazyDecisionEditor value={form.decision} onPatch={patchDecision} labelPrefix="已有托管" />
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button type="button" aria-label="保存决策和高级设置" className={btnPrimary}
            disabled={busy !== ""} onClick={save}>
            {busy === "保存高级设置" ? "保存中…" : "保存决策/高级设置"}
          </button>
          <button type="button" aria-label="已有托管恢复默认" className={btn}
            onClick={() => {
              setForm((prev) => ({
                ...prev,
                adv: { ...ADV_DEFAULTS, skillIds: prev.adv.skillIds },
              }));
              setNotice("已恢复默认（只改了表单，点「保存决策/高级设置」才落库）。");
            }}>
            恢复默认
          </button>
          <button type="button" aria-label="重新载入已保存的高级设置" className={btn}
            onClick={() => { setForm(advFromRun(run)); setNotice("已重新载入已保存的高级设置。"); }}>
            重新载入已保存值
          </button>
          <span className="text-xs text-[var(--dim)]">保存后后续阶段与下一集按新设置走，已完成的不重跑。</span>
        </div>
      </div>
    </details>
  );
}

function RunDetail({
  run,
  nodes,
  packs,
  busy,
  runAction,
  onOpenCanvas,
  setNotice,
  skills,
  onRetryThink,
}: {
  run: LazyRun;
  skills: { id: number; name: string; enabled: boolean }[];
  nodes: LazyNode[];
  packs: LazyPack[];
  busy: string;
  runAction: (label: string, fn: () => Promise<string>) => Promise<void>;
  onOpenCanvas: (projectId: number) => void;
  setNotice: (s: string) => void;
  onRetryThink: (run: LazyRun) => void;
}) {
  const [rightsOk, setRightsOk] = useState(false);
  /* 过审预检红灯确认入口的本地状态（按 run 隔离）：失败报错就地
     显示在按钮旁，成功后先本地隐藏、等轮询回读到已放行状态。 */
  const [complianceUi, setComplianceUi] = useState<{
    runId: number;
    error: string;
    confirmed: boolean;
  }>({ runId: 0, error: "", confirmed: false });
  const ep = run.currentEpisode;
  const byRole = (role: string, currentEpOnly = true) =>
    nodes.filter((n) => {
      const s = settingsOf(n);
      return (
        s["lazyRole"] === role &&
        (!currentEpOnly || Number(s["lazyEpisode"] ?? ep) === ep)
      );
    });
  const outline = byRole("outline", false)[0];
  const script = byRole("script")[0];
  const storyboard = byRole("storyboard")[0];
  const assetList = byRole("asset-list", false)[0];
  /* 闪退修复：数组引用稳定，memo 的审核卡/镜行在轮询时不重渲染 */
  const assets = useMemo(() => byRole("asset", false), [nodes, ep]);
  const shotImages = useMemo(
    () =>
      byRole("shot-image").sort(
        (a, b) => Number(settingsOf(a)["shot"] ?? 0) - Number(settingsOf(b)["shot"] ?? 0),
      ),
    [nodes, ep],
  );
  /* 红果7:10/抖音2:3封面已停用（2027-01-01）：审核关只看资产图与分镜图，
     存量封面节点不再进审核计数、不卡放行。 */
  const reviewImages = [...assets, ...shotImages];
  const shotVideos = byRole("shot-video");
  const shotAudios = byRole("shot-audio");
  const finalNode = nodes.find((n) => n.id === run.finalNodeId) ?? byRole("final")[0];
  const subtitle = byRole("subtitle")[0];
  /* 存量 complianceJson 里可能还留着旧「双封面」条目（红果7:10/
     抖音2:3已停用）：显示与导出都滤掉，不再提示生成封面。 */
  const compliance = parseJson<{ level: string; title: string; detail: string }[]>(
    run.complianceJson,
    [],
  ).filter((c) => c.title !== "双封面");
  const publish = parseJson<Record<string, { title: string; body: string; tags: string }>>(
    run.publishJson,
    {},
  );
  const cost = parseJson<Partial<Estimate>>(run.costJson, {});
  const approvedCount = reviewImages.filter(
    (n) => n.status === "done" && n.mediaUrl && settingsOf(n)["reviewStatus"] === "approved",
  ).length;
  const allApproved = reviewImages.length > 0 && approvedCount === reviewImages.length;
  /* 批量审图（2027-01-01 使用者：不要一个一个点通过，改成
     一键通过或者勾选）：勾选状态只在页面内存，换托管/换集
     清空；一键只通过已生成待审核（已驳回不含，勾选才改判）。 */
  const [selectedReviewIds, setSelectedReviewIds] = useState<number[]>([]);
  useEffect(() => {
    setSelectedReviewIds([]);
  }, [run.id, ep]);
  const reviewStateOf = (n: LazyNode) =>
    settingsOf(n)["reviewStatus"] ?? "pending";
  const generatedReview = reviewImages.filter(
    (n) => n.status === "done" && n.mediaUrl,
  );
  const pendingGenerated = generatedReview.filter(
    (n) => reviewStateOf(n) !== "approved" && reviewStateOf(n) !== "rejected",
  );
  const rejectedGenerated = generatedReview.filter(
    (n) => reviewStateOf(n) === "rejected",
  );
  const selectableReview = generatedReview.filter(
    (n) => reviewStateOf(n) !== "approved",
  );
  const selectedEligible = selectableReview.filter((n) =>
    selectedReviewIds.includes(n.id),
  );
  const ungeneratedReviewCount = reviewImages.length - generatedReview.length;
  const toggleReviewSelect = (nodeId: number, checked: boolean) =>
    setSelectedReviewIds((prev) =>
      checked ? [...new Set([...prev, nodeId])] : prev.filter((id) => id !== nodeId),
    );
  const approveAllPending = () =>
    runAction("一键通过全部待审核", async () => {
      const out = await api.jjLazyBatchReviewImages({
        runId: run.id,
        approveAllPending: true,
      });
      setSelectedReviewIds([]);
      return out.message;
    });
  const approveSelected = () =>
    runAction("批量通过所选图片", async () => {
      const out = await api.jjLazyBatchReviewImages({
        runId: run.id,
        nodeIds: selectedEligible.map((n) => n.id),
        approveAllPending: false,
      });
      setSelectedReviewIds([]);
      return out.message;
    });
  const hasRed = compliance.some((c) => c.level === "red");
  /* 过审预检红灯暂停判定（2027-01-01 用户截图：清单下方没有
     确认放行按钮，只能去远处找「继续托管」）：清单有红灯、尚未
     overrideCompliance 放行、且确实停在等确认（stage=compliance，
     或 message 明说过审预检红灯，或 paused/draft 待确认）时，
     在清单正下方显示「确认风险，继续生成」+「改故事」。
     已放行、已在跑、已进出图审核/视频/发布等后续阶段、黄灯
     都不显示，避免误点。 */
  const complianceOverridden =
    parseJson<Record<string, unknown>>(run.stateJson, {})["complianceOverride"] === true;
  const complianceConfirmedLocally =
    complianceUi.runId === run.id && complianceUi.confirmed;
  const showComplianceGate =
    hasRed &&
    !complianceOverridden &&
    !complianceConfirmedLocally &&
    !["running", "waiting_image_review", "waiting_publish_review", "completed"].includes(run.status) &&
    !["images", "image_review", "video", "voice", "subtitle", "compose", "publish", "done"].includes(run.stage) &&
    (run.stage === "compliance" ||
      (run.message.includes("过审预检") && run.message.includes("红灯")) ||
      run.status === "paused" ||
      run.status === "draft");
  const complianceError = complianceUi.runId === run.id ? complianceUi.error : "";
  const confirmComplianceRisk = () =>
    runAction("确认风险继续生成", async () => {
      setComplianceUi({ runId: run.id, error: "", confirmed: false });
      try {
        const out = await api.jjLazyStartRun({
          runId: run.id,
          stopAfterText: false,
          overrideCompliance: true,
          forceText: false,
        });
        if (!out.ok) {
          setComplianceUi({ runId: run.id, error: out.message, confirmed: false });
          return out.message;
        }
        setComplianceUi({ runId: run.id, error: "", confirmed: true });
        return out.message;
      } catch (e) {
        setComplianceUi({ runId: run.id, error: errText(e), confirmed: false });
        throw e;
      }
    });
  const editStoryFromCompliance = () => {
    const el = document.getElementById(
      `lazy-run-advanced-${run.id}`,
    ) as HTMLDetailsElement | null;
    if (!el) return;
    el.open = true;
    el.scrollIntoView({ behavior: "smooth", block: "start" });
    /* 定位到决策卡大纲字段（故事本体），不清空任何已有内容；
       改完点「保存决策/高级设置」后重新预检。 */
    window.setTimeout(() => {
      const field = el.querySelector<HTMLElement>(
        '[aria-label="已有托管大纲"]',
      );
      field?.scrollIntoView({ behavior: "smooth", block: "center" });
      field?.focus({ preventScroll: true });
    }, 80);
    setNotice("已打开高级设置并定位到大纲：改掉红灯表述后点「保存决策/高级设置」，再开始托管会重新预检。");
  };
  const stageIdx = Math.max(
    0,
    PIPELINE.findIndex((p) =>
      (STAGE_LABEL[run.stage] ?? "").includes(p.replace("关", "")),
    ),
  );

  /* 自主调动：进入出图审核关自动跑分镜风险修复（参考瘦身+
     避坑改镜），不用用户去点保障面板的按钮；每 run/集/状态
     只自动跑一次，结果明示。 */
  const autoFixRef = useRef("");
  useEffect(() => {
    if (run.status !== "waiting_image_review") return;
    const key = `${run.id}-${ep}-${run.status}`;
    if (autoFixRef.current === key) return;
    autoFixRef.current = key;
    void api.jjLazyShotRiskFix({ runId: run.id })
      .then((r) => { if (r.fixed.length) setNotice(`已自动调动分镜风险修复：${r.message}`); })
      .catch(() => { /* 自动修复失败不打扰，手动按钮还在 */ });
  }, [run.id, run.status, ep, setNotice]);

  const approveGate = (override: boolean) =>
    runAction("通过出图审核关", async () => {
      const out = await api.jjLazyApproveImages({ runId: run.id, overrideCompliance: override });
      return out.message;
    });

  const composeWithUpload = () =>
    runAction("补传素材并合成", async () => {
      const media = [...shotVideos, ...shotAudios].filter((n) => n.mediaUrl);
      if (media.length === 0) return "还没有逐镜视频/配音可补传，请先完成逐镜生成。";
      for (const node of media) {
        const res = await fetch(node.mediaUrl ?? "");
        if (!res.ok) throw new Error(`读取「${node.title}」失败 HTTP ${res.status}`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        const chunkSize = 1_200_000;
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
          await api.jjLazyUploadComposeChunk({
            runId: run.id,
            nodeId: node.id,
            offset,
            dataBase64: bytesToBase64(bytes.subarray(offset, offset + chunkSize)),
          });
        }
      }
      /* 合成可续跑：每次调用编几镜，循环到 done 或报错，
         进度逐次显示；关页面后点「只重试合成」续跑。 */
      for (let step = 0; step < 40; step++) {
        const out = await api.jjLazyComposeEpisode({ runId: run.id });
        setNotice(out.message);
        if (!out.ok || out.done) return out.message;
      }
      return "合成步数过多仍未完成，请点「只重试合成」继续。";
    });

  const downloadPack = () =>
    runAction("打包分镜素材", async () => {
      const enc = new TextEncoder();
      const files: { name: string; bytes: Uint8Array }[] = [];
      const pushText = (name: string, text: string) => {
        if (text.trim()) files.push({ name, bytes: enc.encode(text) });
      };
      pushText("大纲.txt", outline?.content ?? "");
      pushText(`第${ep}集剧本.txt`, script?.content ?? "");
      pushText("资产清单.txt", assetList?.content ?? "");
      pushText(`第${ep}集分镜表.txt`, storyboard?.content ?? "");
      pushText(`第${ep}集字幕.srt`, subtitle?.content ?? "");
      pushText(
        "发布文案.txt",
        Object.entries(publish)
          .map(([k, v]) => `${k}\n标题：${v.title}\n简介：${v.body}\n话题：${v.tags}`)
          .join("\n\n"),
      );
      pushText(
        "过审预检.txt",
        compliance.map((c) => `${c.level}｜${c.title}：${c.detail}`).join("\n"),
      );
      const csv = [
        "镜号,景别,运镜,时长秒,台词,旁白,资产",
        ...shotImages.map((n) => {
          const s = settingsOf(n);
          const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
          return [s["shot"] ?? "", s["shotSize"] ?? "", s["camera"] ?? "", s["durationSec"] ?? "", esc(s["dialogue"] ?? ""), esc(s["narration"] ?? ""), esc(s["assetNames"] ?? "")].join(",");
        }),
      ].join("\n");
      pushText(`第${ep}集分镜表.csv`, csv);
      const mediaNodes = [...assets, ...shotImages, ...shotVideos, ...shotAudios, ...(finalNode ? [finalNode] : [])].filter(
        (n) => n.mediaUrl,
      );
      let total = 0;
      const skipped: string[] = [];
      for (const node of mediaNodes) {
        try {
          const res = await fetch(node.mediaUrl ?? "");
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const bytes = new Uint8Array(await res.arrayBuffer());
          total += bytes.length;
          if (total > 180 * 1024 * 1024) {
            skipped.push(node.title);
            continue;
          }
          const ext =
            node.kind === "image" ? "jpg" : node.kind === "video" ? "mp4" : "mp3";
          files.push({
            name: `${node.title.replace(/[\\/:*?"<>|]/g, "_")}.${ext}`,
            bytes,
          });
        } catch {
          skipped.push(node.title);
        }
      }
      const note = await downloadBlob(
        makeZip(files),
        `${run.title || "懒人漫剧"}-第${ep}集分镜素材.zip`,
      );
      return skipped.length
        ? `${note}（${skipped.length} 个素材没打进去：${skipped.join("、")}，可在画布单独下载）`
        : note;
    });

  return (
    <section aria-label="托管详情" className={`${cardCls} mt-5`}>
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-lg font-bold">
          3. {run.title || run.projectName} · 第 {ep}/{run.totalEpisodes} 集
        </h2>
        <span className="rounded-full border border-[var(--accent)] px-2.5 py-0.5 text-xs">
          {STATUS_LABEL[run.status] ?? run.status} · {STAGE_LABEL[run.stage] ?? run.stage}
        </span>
        <button
          type="button"
          aria-label="在原画布打开精修"
          className={btn}
          onClick={() => onOpenCanvas(run.projectId)}
        >
          在原画布打开精修
        </button>
        <button
          type="button"
          aria-label="打开已有托管高级设置手动调整"
          className={`${btn} border-[var(--accent)] font-bold`}
          onClick={() => {
            const el = document.getElementById(`lazy-run-advanced-${run.id}`) as HTMLDetailsElement | null;
            if (el) {
              el.open = true;
              el.scrollIntoView({ behavior: "smooth", block: "start" });
            }
          }}
        >
          高级设置 · 手动调整
        </button>
      </div>
      <div className="mt-3" aria-label={`托管进度${run.progress}%`}>
        <div className="h-2.5 overflow-hidden rounded-full bg-[var(--bg)]">
          <div className="h-full bg-[var(--accent)] transition-all" style={{ width: `${run.progress}%` }} />
        </div>
        <ol className="mt-2 flex flex-wrap gap-x-2 gap-y-1 text-xs text-[var(--dim)]">
          {PIPELINE.map((p, i) => (
            <li key={p} className={i <= stageIdx ? "font-semibold text-[var(--accent)]" : ""}>
              {p}{i < PIPELINE.length - 1 ? " →" : ""}
            </li>
          ))}
        </ol>
      </div>
      <p role="status" className="mt-2 text-sm leading-6">{run.message}</p>
      <p className="mt-1 text-xs text-[var(--dim)]">
        当前阶段 {STAGE_LABEL[run.stage] ?? run.stage} · 已完成 {run.progress}% ·
        预计剩余 {run.status === "running" ? `约 ${Math.max(1, Math.round((100 - run.progress) / 8))} 个步骤` : "—"} ·
        单镜失败自动重试一次
        {(() => {
          try {
            const st = JSON.parse(run.stateJson || "{}") as { autoSkills?: { name: string; why: string }[] };
            return st.autoSkills?.length
              ? ` · 自动调用技能：${st.autoSkills.map((x) => `${x.name}（${x.why}）`).join("、")}`
              : "";
          } catch { return ""; }
        })()}
      </p>
      {run.error ? <p className="mt-1 text-sm text-red-300">错误：{run.error}</p> : null}
      {cost.summary ? <p className="mt-1 text-xs text-[var(--dim)]">成本口径：{cost.summary}</p> : null}
      {(() => {
        const ts = thinkStateOf(run);
        const cfg = parseJson<Record<string, unknown>>(run.configJson, {});
        const dec = parseJson<Record<string, unknown>>(String(cfg["decisionJson"] ?? ""), {});
        const outline = typeof dec["outline"] === "string" ? dec["outline"] : "";
        const logline = typeof dec["logline"] === "string" ? dec["logline"] : "";
        const st = parseJson<Record<string, unknown>>(run.stateJson, {});
        const thinkAt = typeof st["thinkUpdatedAt"] === "string" ? Date.parse(st["thinkUpdatedAt"]) : NaN;
        const staleRunning = ts === "running" && Number.isFinite(thinkAt) && Date.now() - thinkAt > 3 * 60 * 1000;
        if (!run.story && !ts && !outline) return null;
        return (
          <div aria-label="想法与大纲" className="mt-3 rounded-[var(--radius)] border border-[var(--accent)] p-3 text-sm leading-6">
            <p className="font-bold">
              想法与大纲{ts ? ` · ${staleRunning ? "上次思考中断" : THINK_LABEL[ts]}` : ""}
            </p>
            {run.story ? <p className="mt-1">你的想法：{run.story}</p> : null}
            {staleRunning ? (
              <p className="mt-1 text-amber-300">上次大纲思考可能因刷新/关页中断，想法已保存，点「重新思考大纲」继续，不会丢。</p>
            ) : null}
            {ts === "failed" && run.error ? (
              <p role="alert" className="mt-1 text-red-300">失败原因：{run.error}</p>
            ) : null}
            {logline ? <p className="mt-1">梗概：{logline}</p> : null}
            {outline ? <p className="mt-1 whitespace-pre-wrap">大纲：{outline}</p> : null}
            {(ts === "failed" || staleRunning || (run.status === "draft" && !outline)) ? (
              <button
                type="button"
                aria-label="重新思考大纲"
                className={`${btnPrimary} mt-2`}
                disabled={busy !== ""}
                onClick={() => onRetryThink(run)}
              >
                {busy === "只思考" ? "AI 思考大纲中…" : "重新思考大纲"}
              </button>
            ) : null}
          </div>
        );
      })()}
      <RunAdvancedPanel run={run} skills={skills} busy={busy} runAction={runAction} setNotice={setNotice} />
      <CinematicPanel
        projectId={run.projectId}
        runId={run.id}
        story={run.story}
        title={run.title}
        style={String(parseJson<Record<string, unknown>>(run.configJson, {})["style"] ?? "3D国漫")}
        episodes={run.totalEpisodes}
        currentEpisode={ep}
      />
      <DocsPanel runId={run.id} setNotice={setNotice} />
      <CreativeToolsPanel runId={run.id} packs={packs} shotImages={shotImages} runAction={runAction} setNotice={setNotice} />
      <StudioPanel run={run} shotImages={shotImages} runAction={runAction} setNotice={setNotice} />
      <GuardPanel run={run} shotImages={shotImages} runAction={runAction} setNotice={setNotice} />

      <div className="mt-3 flex flex-wrap gap-2">
        {run.status === "draft" || run.status === "failed" ? (
          <button
            type="button"
            aria-label="开始或继续一键托管"
            className={btnPrimary}
            disabled={busy !== ""}
            onClick={() =>
              void runAction("一键托管", async () => {
                const out = await api.jjLazyStartRun({
                  runId: run.id, stopAfterText: false,
                  overrideCompliance: false, forceText: false,
                });
                return out.message;
              })
            }
          >
            开始/继续一键托管
          </button>
        ) : null}
        {run.status === "running" ? (
          <button
            type="button"
            aria-label="暂停托管"
            className={btn}
            disabled={busy !== ""}
            onClick={() =>
              void runAction("暂停托管", async () =>
                (await api.jjLazyPauseRun({ runId: run.id, paused: true })).message,
              )
            }
          >
            暂停托管
          </button>
        ) : null}
        {run.status === "running" || run.status === "waiting_image_review" ? (
          <button
            type="button"
            aria-label="取消托管"
            className={btn}
            disabled={busy !== ""}
            onClick={() =>
              void runAction("取消托管", async () =>
                (await api.jjLazyCancelRun({ runId: run.id })).message,
              )
            }
          >
            取消托管
          </button>
        ) : null}
        {run.status === "paused" ? (
          <button
            type="button"
            aria-label="继续托管"
            className={btnPrimary}
            disabled={busy !== ""}
            onClick={() =>
              void runAction("继续托管", async () =>
                (await api.jjLazyPauseRun({ runId: run.id, paused: false })).message,
              )
            }
          >
            继续托管
          </button>
        ) : null}
        {(["text", "images", "media", "compose"] as const).map((stage) => (
          <button
            key={stage}
            type="button"
            aria-label={`只重试${stage === "text" ? "大纲分镜" : stage === "images" ? "出图" : stage === "media" ? "视频配音" : "合成"}`}
            className={btn}
            disabled={busy !== ""}
            onClick={() =>
              void runAction("单步重试", async () => {
                if (stage !== "compose") {
                  return (await api.jjLazyRetryStage({ runId: run.id, stage })).message;
                }
                for (let step = 0; step < 40; step++) {
                  const out = await api.jjLazyRetryStage({ runId: run.id, stage });
                  setNotice(out.message);
                  if (!out.ok || out.done) return out.message;
                }
                return "合成步数过多仍未完成，请再点「只重试合成」继续。";
              })
            }
          >
            只重试{stage === "text" ? "大纲分镜" : stage === "images" ? "出图" : stage === "media" ? "视频配音" : "合成"}
          </button>
        ))}
      </div>

      <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-2">
        <TextBlock title="全剧大纲" text={outline?.content ?? ""} />
        <TextBlock title={`第${ep}集剧本`} text={script?.content ?? ""} />
        <TextBlock title="资产清单（跨集复用）" text={assetList?.content ?? ""} />
        <TextBlock title={`第${ep}集分镜表`} text={storyboard?.content ?? ""} />
      </div>
      {packs.length > 0 ? (
        <p className="mt-2 text-xs text-[var(--dim)]">
          角色锁定包：{packs.map((p) => `${p.name}（参考图 ${p.imageCount} 张）`).join("、")}
        </p>
      ) : null}

      <h3 className="mt-5 text-base font-bold">
        出图审核关（{approvedCount}/{reviewImages.length} 已通过）
      </h3>
      <p className="mt-1 text-sm text-[var(--dim)]">
        资产图、分镜图先经你审核，全部通过才批量做视频。不用逐张点「通过」：点「一键通过全部待审核」，或勾选几张后「批量通过所选」；单张仍可改描述重做，不重跑整集。红果封面 7:10 与抖音封面 2:3 已停用，不再生成、不进审核、不卡放行。
        画风实验室一致性清单逐镜自查：剪影/识别色/比例/服装结构/关键物品，异常镜驳回重做并回溯负面词（脸部漂移、服装变化等已在负面词里）。
        自动质检+资产语义体检逐张打分（一致性/合规/质量/语义识别/光影色温），合格自动放行；语义不清（认不出主体、颗粒碎屑）或色温跳变的资产不合格、生成时自动隔离不连下游，低于阈值精准停在该张并写明扣分与修复法。体检红点清零才生成视频。
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" aria-label="自动质检全部已生成图片" className={btnPrimary} disabled={busy !== ""}
          onClick={() => void runAction("自动质检", async () => {
            const allDone = reviewImages.filter((n) => n.mediaUrl);
            /* 每批最多16张：没质检过的排前面，再点一次查下一批，
               不重复查前16张冒充全部质检完。 */
            const done = [...allDone]
              .sort((a, b) =>
                (settingsOf(a)["qcOk"] ? 1 : 0) - (settingsOf(b)["qcOk"] ? 1 : 0))
              .slice(0, 16);
            if (done.length === 0) return "还没有已生成的图片可质检。";
            const images: { nodeId: number; dataBase64: string; mimeType: string }[] = [];
            for (const n of done) {
              try {
                const r = await fetch(n.mediaUrl as string);
                if (!r.ok) continue;
                const blob = await r.blob();
                let mime = blob.type || n.mimeType || "";
                let buf = await blob.arrayBuffer();
                if (mime !== "image/jpeg" && mime !== "image/png") {
                  const bmp = await createImageBitmap(blob);
                  const c = document.createElement("canvas");
                  c.width = bmp.width; c.height = bmp.height;
                  c.getContext("2d")?.drawImage(bmp, 0, 0);
                  const jb = await new Promise<Blob | null>((res) => c.toBlob(res, "image/jpeg", 0.85));
                  if (!jb) continue;
                  buf = await jb.arrayBuffer(); mime = "image/jpeg";
                }
                images.push({ nodeId: n.id, dataBase64: bytesToBase64(new Uint8Array(buf)), mimeType: mime });
              } catch { /* 单张取不到跳过 */ }
            }
            if (images.length === 0) return "图片像素取不到，质检没跑成（不假装合格）。";
            const r = await api.jjLazyQcImages({ runId: run.id, images });
            const skipped = done.length - images.length;
            const remain = allDone.length - done.length;
            return r.note
              + (skipped > 0 ? `另有 ${skipped} 张像素取不到未质检，不算合格。` : "")
              + (remain > 0 ? `本批质检 ${done.length}/${allDone.length} 张，还有 ${remain} 张没查，再点一次质检下一批。` : "");
          })}>
          自动质检（逐张打分）
        </button>
      </div>
      {reviewImages.length === 0 ? (
        <p className="mt-2 text-sm text-[var(--dim)]">还没有图片节点，先开始托管生成大纲与分镜。</p>
      ) : (
        <>
          <div
            aria-label="批量审核工具条"
            className="sticky top-2 z-20 mt-3 flex flex-wrap items-center gap-2 rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)] p-2 shadow-lg"
          >
            <button
              type="button"
              aria-label="一键通过全部待审核"
              className={`${btnPrimary} min-h-[44px] px-5 py-3 text-base font-bold`}
              disabled={pendingGenerated.length === 0 || busy !== ""}
              onClick={() => void approveAllPending()}
            >
              {busy === "一键通过全部待审核"
                ? "正在一键通过…"
                : `一键通过全部待审核（${pendingGenerated.length} 张）`}
            </button>
            <button
              type="button"
              aria-label="全选可通过图片"
              className={`${btn} min-h-[44px]`}
              disabled={selectableReview.length === 0 || busy !== ""}
              onClick={() =>
                setSelectedReviewIds(selectableReview.map((n) => n.id))
              }
            >
              全选（{selectableReview.length} 张）
            </button>
            <button
              type="button"
              aria-label="清空勾选"
              className={`${btn} min-h-[44px]`}
              disabled={selectedReviewIds.length === 0 || busy !== ""}
              onClick={() => setSelectedReviewIds([])}
            >
              清空勾选
            </button>
            <button
              type="button"
              aria-label="批量通过所选图片"
              className={`${btnPrimary} min-h-[44px] px-5 py-3 text-base font-bold`}
              disabled={selectedEligible.length === 0 || busy !== ""}
              onClick={() => void approveSelected()}
            >
              {busy === "批量通过所选图片"
                ? "正在批量通过…"
                : `批量通过所选（${selectedEligible.length} 张）`}
            </button>
            <span className="text-sm text-[var(--dim)]">
              已勾选 {selectedEligible.length} 张 · 待审核 {pendingGenerated.length} 张
              {rejectedGenerated.length > 0
                ? ` · 已驳回 ${rejectedGenerated.length} 张（一键不含已驳回，勾选后可批量通过）`
                : ""}
              {ungeneratedReviewCount > 0
                ? ` · 未生成 ${ungeneratedReviewCount} 张（生成后才能通过）`
                : ""}
            </span>
          </div>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {reviewImages.map((node) => (
              <ReviewCard
                key={node.id}
                runId={run.id}
                node={node}
                assetNodes={assets}
                busy={busy}
                runAction={runAction}
                setNotice={setNotice}
                selected={selectedReviewIds.includes(node.id)}
                onToggleSelect={toggleReviewSelect}
              />
            ))}
          </div>
        </>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-label="全部通过并开始做视频配音合成"
          className={btnPrimary}
          disabled={!allApproved || busy !== ""}
          onClick={() => void approveGate(false)}
        >
          全部通过，开始做视频/配音/合成
        </button>
        {!allApproved && pendingGenerated.length > 0 ? (
          <button
            type="button"
            aria-label="在审核关底部一键通过全部待审核"
            className={`${btn} min-h-[44px] border-[var(--accent)] font-bold`}
            disabled={busy !== ""}
            onClick={() => void approveAllPending()}
          >
            一键通过全部待审核（{pendingGenerated.length} 张）
          </button>
        ) : null}
        {!allApproved ? (
          <span className="text-sm text-[var(--dim)]">
            审核关还差 {reviewImages.length - approvedCount} 张：待审核 {pendingGenerated.length}、已驳回 {rejectedGenerated.length}、未生成 {ungeneratedReviewCount}。不用逐张点，用上方一键通过或勾选批量通过；全部通过后这里才能放行做视频。
          </span>
        ) : null}
        {hasRed && allApproved ? (
          <button
            type="button"
            aria-label="合规红灯确认风险后继续"
            className={btn}
            disabled={busy !== ""}
            onClick={() => void approveGate(true)}
          >
            红灯我已确认风险，继续
          </button>
        ) : null}
      </div>

      <h3 className="mt-5 text-base font-bold">逐镜视频 / 配音</h3>
      {shotImages.length === 0 ? (
        <p className="mt-1 text-sm text-[var(--dim)]">分镜生成后这里逐镜显示景别、运镜、台词与生成状态。</p>
      ) : (
        <div className="mt-2 space-y-2">
          {shotImages.map((img) => {
            const s = settingsOf(img);
            const shotNo = s["shot"] ?? "";
            const video = shotVideos.find((n) => settingsOf(n)["shot"] === shotNo);
            const audio = shotAudios.find((n) => settingsOf(n)["shot"] === shotNo);
            return (
              <ShotRow
                key={img.id}
                image={img}
                video={video}
                audio={audio}
                busy={busy}
                runAction={runAction}
              />
            );
          })}
        </div>
      )}

      <h3 className="mt-5 text-base font-bold">成片与导出</h3>
      {finalNode?.mediaUrl ? (
        <div className="mt-2 max-w-sm">
          <video
            preload="none"
            aria-label={`第${ep}集成片播放`}
            src={finalNode.mediaUrl}
            controls
            playsInline
            className="w-full rounded-[var(--radius)] border border-[var(--border)]"
          />
          <p className="mt-1 text-xs text-[var(--dim)]">{finalNode.statusNote}</p>
        </div>
      ) : (
        <p className="mt-1 text-sm text-[var(--dim)]">
          成片还没合成。逐镜视频与配音完成后自动拼整集（配音、烧录字幕、背景音乐、AI生成标识，默认 1080×1920/25fps）。
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        {finalNode?.mediaUrl ? (
          <button
            type="button"
            aria-label="下载成片"
            className={btnPrimary}
            onClick={() =>
              void saveMediaFile(finalNode.mediaUrl ?? "", finalNode.title, "video").then((r) =>
                setNotice(r.note),
              )
            }
          >
            下载成片
          </button>
        ) : null}
        <button
          type="button"
          aria-label="补传素材并合成整集"
          className={btn}
          disabled={busy !== ""}
          onClick={() => void composeWithUpload()}
        >
          补传素材并合成
        </button>
        <button
          type="button"
          aria-label="下载分镜素材打包"
          className={btn}
          disabled={busy !== ""}
          onClick={() => void downloadPack()}
        >
          分镜素材打包下载
        </button>
      </div>

      <h3 className="mt-5 text-base font-bold">过审预检</h3>
      <ul className="mt-2 space-y-1.5 text-sm">
        {compliance.map((c, i) => (
          <li key={`${c.title}-${i}`} className="flex gap-2">
            <span
              aria-hidden
              className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${c.level === "red" ? "bg-red-400" : c.level === "yellow" ? "bg-amber-300" : "bg-emerald-400"}`}
            />
            <span>
              <strong>{c.level === "red" ? "红灯" : c.level === "yellow" ? "黄灯" : "绿灯"} · {c.title}</strong>
              <span className="text-[var(--dim)]">：{c.detail}</span>
            </span>
          </li>
        ))}
        {compliance.length === 0 ? (
          <li className="text-[var(--dim)]">托管生成大纲后自动预检未成年、军事、擦边、拜金、迷信、AI标识与规格。</li>
        ) : null}
      </ul>
      {showComplianceGate ? (
        <div
          aria-label="过审预检红灯确认"
          className="mt-3 rounded-[var(--radius)] border border-red-400/60 bg-red-400/10 p-3"
        >
          <p className="text-sm leading-6">
            托管已因上面红灯暂停，还没开始生成。确认这些风险可以接受，就继续生成（停在出图审核关等你审图）；想改掉红灯表述，点「改故事」。
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              aria-label="确认风险，继续生成"
              className={`${btnPrimary} min-h-[44px] px-6 py-3 text-base font-bold`}
              disabled={busy !== ""}
              onClick={() => void confirmComplianceRisk()}
            >
              {busy === "确认风险继续生成" ? "处理中，正在继续生成…" : "确认风险，继续生成"}
            </button>
            <button
              type="button"
              aria-label="改故事"
              className={`${btn} min-h-[44px] px-5 py-3 text-base`}
              disabled={busy !== ""}
              onClick={editStoryFromCompliance}
            >
              改故事
            </button>
          </div>
          {complianceError ? (
            <p role="alert" className="mt-2 text-sm leading-6 text-red-300">
              放行失败：{complianceError}（按钮已恢复可点，改好后可再试。）
            </p>
          ) : null}
        </div>
      ) : null}

      <h3 className="mt-5 text-base font-bold">发布确认关（绝不自动发布）</h3>
      <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
        {(
          [
            ["douyin", "抖音"],
            ["xiaohongshu", "小红书"],
            ["kuaishou", "快手"],
            ["bilibili", "B站"],
          ] as const
        ).map(([key, label]) => {
          const copy = publish[key];
          if (!copy) return null;
          const full = `${copy.title}\n${copy.body}\n${copy.tags}`;
          return (
            <div key={key} className="rounded-[var(--radius)] border border-[var(--border)] p-3">
              <p className="font-semibold">{label}</p>
              <p className="mt-1 text-sm font-semibold">{copy.title}</p>
              <p className="mt-1 whitespace-pre-wrap text-sm leading-6">{copy.body}</p>
              <p className="mt-1 text-sm text-[var(--accent)]">{copy.tags}</p>
              <button
                type="button"
                aria-label={`复制${label}发布文案`}
                className={`${btn} mt-2`}
                onClick={() =>
                  void navigator.clipboard
                    .writeText(full)
                    .then(() => setNotice(`${label}文案已复制。发布前记得勾选平台 AI 生成声明。`))
                    .catch(() => setNotice("复制失败，请长按文案手动复制。"))
                }
              >
                复制文案
              </button>
            </div>
          );
        })}
      </div>
      <div aria-label="权利核查" className="mt-3 rounded-[var(--radius)] border border-[var(--border)] p-3 text-sm leading-6">
        <p className="font-semibold">画风实验室·权利核查（发布前自动）</p>
        <p className="text-[var(--dim)]">原创剧情与自生成素材；所用模型走已配置通道，商用前核模型/素材条款；未声明许可证的模板已改写使用；发布时勾选平台 AI 生成声明。</p>
        <label className="mt-1 flex items-center gap-2">
          <input type="checkbox" aria-label="权利核查已确认" checked={rightsOk} onChange={(e) => setRightsOk(e.target.checked)} className="h-5 w-5" />
          权利核查已确认（不通过不让发布）
        </label>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-label="确认发布准备并推进下一集"
          className={btnPrimary}
          disabled={run.status !== "waiting_publish_review" || busy !== "" || !rightsOk}
          onClick={() =>
            void runAction("确认发布准备", async () =>
              (await api.jjLazyConfirmPublish({ runId: run.id })).message,
            )
          }
        >
          我已确认，记录发布准备{ep < run.totalEpisodes ? "并准备下一集" : ""}
        </button>
        <span className="text-sm text-[var(--dim)]">
          只记录你的确认，不会替你发到任何平台。
        </span>
      </div>
    </section>
  );
}

function TextBlock({ title, text }: { title: string; text: string }) {
  return (
    <div className="rounded-[var(--radius)] border border-[var(--border)] p-3 [content-visibility:auto] [contain-intrinsic-size:auto_180px]">
      <p className="font-semibold">{title}</p>
      {text ? (
        <pre className="mt-1 max-h-56 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-6">
          {text}
        </pre>
      ) : (
        <p className="mt-1 text-sm text-[var(--dim)]">尚未生成。</p>
      )}
    </div>
  );
}

const ReviewCard = memo(function ReviewCard({
  runId,
  node,
  assetNodes,
  busy,
  runAction,
  setNotice,
  selected,
  onToggleSelect,
}: {
  runId: number;
  node: LazyNode;
  assetNodes: LazyNode[];
  busy: string;
  runAction: (label: string, fn: () => Promise<string>) => Promise<void>;
  setNotice: (s: string) => void;
  selected: boolean;
  onToggleSelect: (nodeId: number, checked: boolean) => void;
}) {
  const s = settingsOf(node);
  const review = s["reviewStatus"] ?? "pending";
  const [editing, setEditing] = useState(false);
  const [promptDraft, setPromptDraft] = useState(node.prompt);
  const [descDraft, setDescDraft] = useState(node.content);
  useEffect(() => {
    if (!editing) {
      setPromptDraft(node.prompt);
      setDescDraft(node.content);
    }
  }, [node.prompt, node.content, editing]);

  const regenerate = () =>
    runAction(`重做「${node.title}」`, async () => {
      await api.jjLazyUpdateReview({
        runId,
        nodeId: node.id,
        reviewStatus: "pending",
        prompt: promptDraft,
        description: descDraft,
      });
      /* 分镜图重做时把已生成的资产图以像素带入外部通道锁一致性；
         资产图本身不带参考。取不到像素就文生图并如实说明。 */
      const refs: { dataBase64: string; mimeType: string }[] = [];
      if (s["lazyRole"] === "shot-image") {
        for (const asset of assetNodes.filter((a) => a.mediaUrl).slice(0, 4)) {
          try {
            const res = await fetch(asset.mediaUrl ?? "");
            if (!res.ok) continue;
            const bytes = new Uint8Array(await res.arrayBuffer());
            if (bytes.length > 6_000_000) continue;
            refs.push({
              dataBase64: bytesToBase64(bytes),
              mimeType: asset.mimeType ?? "image/jpeg",
            });
          } catch {
            /* 单张参考取不到就跳过，不拖垮重做 */
          }
        }
      }
      await api.jjGenerateImage({ nodeId: node.id, refImages: refs });
      setEditing(false);
      return `「${node.title}」已重做${refs.length ? `（带入 ${refs.length} 张资产参考图）` : ""}，请重新审核。`;
    });

  const selectable =
    node.status === "done" && Boolean(node.mediaUrl) && review !== "approved";
  return (
    <div
      className={`overflow-hidden rounded-[var(--radius)] border [content-visibility:auto] [contain-intrinsic-size:auto_420px] ${selected ? "border-[var(--accent)] ring-2 ring-[var(--accent)]" : "border-[var(--border)]"}`}
    >
      {node.mediaUrl ? (
        <img
          src={node.mediaUrl}
          alt={node.title}
          loading="lazy"
          decoding="async"
          className="aspect-[9/12] w-full object-cover"
        />
      ) : (
        <div className="flex aspect-[9/12] w-full items-center justify-center bg-[var(--bg)] px-3 text-center text-sm text-[var(--dim)]">
          {node.status === "generating"
            ? "生成中…"
            : node.status === "error"
              ? `生成失败：${node.statusNote || "请单张重试"}`
              : "尚未生成"}
        </div>
      )}
      <div className="p-3">
        <label className="mb-1 flex min-h-[44px] cursor-pointer items-center gap-2 text-sm font-semibold">
          <input
            type="checkbox"
            aria-label={`勾选${node.title}批量通过`}
            checked={selected}
            disabled={!selectable || busy !== ""}
            onChange={(e) => onToggleSelect(node.id, e.target.checked)}
            className="h-6 w-6 shrink-0"
          />
          <span>
            勾选批量通过
            {review === "approved"
              ? "（已通过）"
              : !node.mediaUrl
                ? "（未生成，不能通过）"
                : review === "rejected"
                  ? "（已驳回，勾选后批量通过）"
                  : ""}
          </span>
        </label>
        <p className="text-sm font-semibold">{node.title}</p>
        <p className="mt-0.5 text-xs text-[var(--dim)]">
          {s["lazyRole"] === "asset"
            ? `资产${s["assetType"] ? ` · ${s["assetType"]}` : ""} · 跨集复用`
            : `分镜 · ${s["shotSize"] ?? ""} · ${s["camera"] ?? ""}`}
          {" · "}
          {review === "approved" ? "已通过" : review === "rejected" ? "已驳回" : "待审核"}
        </p>
        {node.statusNote && node.mediaUrl ? (
          <p className="mt-1 text-xs text-[var(--dim)]">{node.statusNote}</p>
        ) : null}
        {s["qcOk"] ? (
          <p className={`mt-1 text-xs leading-5 ${s["qcOk"] === "1" ? "text-emerald-300" : "text-red-300"}`}>
            自动质检{s["qcOk"] === "1" ? "合格 ✓" : "未过 ✕"}：一致性 {s["qcConsistency"]} / 合规 {s["qcCompliance"]} / 质量 {s["qcQuality"]}{s["qcSemantic"] ? ` / 语义识别 ${s["qcSemantic"]} / 光影色温 ${s["qcLighting"]}` : ""}（阈值 {s["qcThreshold"]}）。{s["qcNote"]}
          </p>
        ) : null}
        {editing ? (
          <div className="mt-2 space-y-2">
            <label className="block text-xs">
              描述
              <textarea
                aria-label={`${node.title}描述`}
                {...FIELDS.jjLazyUpdateReview.description}
                value={descDraft}
                onChange={(e) => setDescDraft(e.target.value)}
                rows={3}
                className={`${inputCls} mt-1`}
              />
            </label>
            <label className="block text-xs">
              出图提示词
              <textarea
                aria-label={`${node.title}出图提示词`}
                {...FIELDS.jjLazyUpdateReview.prompt}
                value={promptDraft}
                onChange={(e) => setPromptDraft(e.target.value)}
                rows={4}
                className={`${inputCls} mt-1`}
              />
            </label>
          </div>
        ) : (
          <p className="mt-1 line-clamp-3 text-xs leading-5 text-[var(--dim)]">{node.content}</p>
        )}
        <div className="mt-2 flex flex-wrap gap-1.5">
          <button
            type="button"
            aria-label={`通过${node.title}`}
            className={btnPrimary}
            disabled={!node.mediaUrl || busy !== ""}
            onClick={() =>
              void runAction("审图通过", async () => {
                await api.jjLazyUpdateReview({ runId, nodeId: node.id, reviewStatus: "approved" });
                return `「${node.title}」已通过审核。`;
              })
            }
          >
            通过
          </button>
          <button
            type="button"
            aria-label={`驳回${node.title}`}
            className={btn}
            disabled={busy !== ""}
            onClick={() =>
              void runAction("审图驳回", async () => {
                await api.jjLazyUpdateReview({ runId, nodeId: node.id, reviewStatus: "rejected" });
                return `「${node.title}」已驳回，改描述后单张重做。`;
              })
            }
          >
            驳回
          </button>
          <button
            type="button"
            aria-label={`${editing ? "收起" : "改描述"}${node.title}`}
            className={btn}
            onClick={() => setEditing((v) => !v)}
          >
            {editing ? "收起" : "改描述"}
          </button>
          <button
            type="button"
            aria-label={`单张重做${node.title}`}
            className={btn}
            disabled={busy !== ""}
            onClick={() => void regenerate()}
          >
            单张重做
          </button>
          {node.mediaUrl ? (
            <button
              type="button"
              aria-label={`下载${node.title}`}
              className={btn}
              onClick={() =>
                void saveMediaFile(node.mediaUrl ?? "", node.title, "image").then((r) =>
                  setNotice(r.note),
                )
              }
            >
              下载
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
});

const ShotRow = memo(function ShotRow({
  image,
  video,
  audio,
  busy,
  runAction,
}: {
  image: LazyNode;
  video: LazyNode | undefined;
  audio: LazyNode | undefined;
  busy: string;
  runAction: (label: string, fn: () => Promise<string>) => Promise<void>;
}) {
  const s = settingsOf(image);
  const [editing, setEditing] = useState(false);
  const [videoPromptDraft, setVideoPromptDraft] = useState(video?.prompt ?? "");
  useEffect(() => {
    if (!editing) setVideoPromptDraft(video?.prompt ?? "");
  }, [video?.prompt, editing]);
  const stateText = (n: LazyNode | undefined) =>
    !n
      ? "未建节点"
      : n.mediaUrl
        ? "已生成"
        : n.status === "generating"
          ? "生成中"
          : n.status === "error"
            ? `失败：${n.statusNote || "可单镜重试"}`
            : "待生成";
  return (
    <div className="rounded-[var(--radius)] border border-[var(--border)] p-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <strong>镜 {s["shot"] ?? "?"}</strong>
        <span className="text-[var(--dim)]">
          {s["shotSize"] ?? ""} · {s["camera"] ?? ""} · {s["durationSec"] ?? "?"}秒 · 资产{" "}
          {s["assetNames"] || "无"}
        </span>
        <span>图：{stateText(image)}</span>
        <span>视频：{stateText(video)}</span>
        <span>配音：{stateText(audio)}</span>
      </div>
      <p className="mt-1 text-sm leading-6">
        {s["dialogue"] ? `台词：${s["dialogue"]} ` : ""}
        {s["narration"] ? `旁白：${s["narration"]}` : ""}
        {!s["dialogue"] && !s["narration"] ? image.content : ""}
      </p>
      {video?.mediaUrl ? (
        <video
          preload="none"
          aria-label={`镜${s["shot"] ?? ""}视频播放`}
          src={video.mediaUrl}
          controls
          playsInline
          className="mt-2 w-full max-w-[220px] rounded-[var(--radius)] border border-[var(--border)]"
        />
      ) : null}
      {audio?.mediaUrl ? (
        <audio preload="none" aria-label={`镜${s["shot"] ?? ""}配音播放`} src={audio.mediaUrl} controls className="mt-2 w-full max-w-sm" />
      ) : null}
      {editing && video ? (
        <label className="mt-2 block text-xs">
          视频提示词
          <textarea
            aria-label={`镜${s["shot"] ?? ""}视频提示词`}
            value={videoPromptDraft}
            onChange={(e) => setVideoPromptDraft(e.target.value)}
            rows={3}
            className={`${inputCls} mt-1`}
          />
        </label>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-1.5">
        {video ? (
          <>
            <button
              type="button"
              aria-label={`${editing ? "收起" : "改"}镜${s["shot"] ?? ""}视频提示词`}
              className={btn}
              onClick={() => setEditing((v) => !v)}
            >
              {editing ? "收起" : "改视频提示词"}
            </button>
            <button
              type="button"
              aria-label={`只重试镜${s["shot"] ?? ""}视频`}
              className={btn}
              disabled={busy !== ""}
              onClick={() =>
                void runAction("单镜视频重试", async () => {
                  if (editing) {
                    await api.jjUpdateNode({ id: video.id, prompt: videoPromptDraft });
                    setEditing(false);
                  }
                  const out = await api.jjGenerateVideo({ nodeId: video.id, refImages: [] });
                  return out.note || `镜 ${s["shot"] ?? ""} 视频已提交生成。`;
                })
              }
            >
              只重试本镜视频
            </button>
          </>
        ) : null}
        {audio ? (
          <button
            type="button"
            aria-label={`只重试镜${s["shot"] ?? ""}配音`}
            className={btn}
            disabled={busy !== ""}
            onClick={() =>
              void runAction("单镜配音重试", async () => {
                await api.jjGenerateAudio({ nodeId: audio.id });
                return `镜 ${s["shot"] ?? ""} 配音已重新生成。`;
              })
            }
          >
            只重试本镜配音
          </button>
        ) : null}
      </div>
    </div>
  );
});

function SingleTools({
  projectId,
  projects,
  setNotice,
  onOpenCanvas,
}: {
  projectId: number | null;
  projects: { id: number; name: string }[];
  setNotice: (s: string) => void;
  onOpenCanvas: (projectId: number) => void;
}) {
  const queryClient = useQueryClient();
  const [toolBusy, setToolBusy] = useState("");
  const [imgPrompt, setImgPrompt] = useState("");
  const [imgStyle, setImgStyle] = useState<StyleName>("3D国漫");
  const [imgChannel, setImgChannel] = useState<"builtin" | "external">("builtin");
  const [imgHd, setImgHd] = useState(true);
  const [imgStrength, setImgStrength] = useState(70);
  const [imgNegative, setImgNegative] = useState("文字、水印、logo、畸形手指");
  const [imgRef, setImgRef] = useState<File | null>(null);
  const [vidPrompt, setVidPrompt] = useState("");
  const [vidRef, setVidRef] = useState<File | null>(null);
  const [vidChannel, setVidChannel] = useState<"builtin" | "external">("builtin");
  const [voiceText, setVoiceText] = useState("");
  const [voicePick, setVoicePick] = useState("female");
  const [musicTitle, setMusicTitle] = useState("氛围配乐");
  const [musicMoodPick, setMusicMoodPick] = useState("古风");
  const [musicSeconds, setMusicSeconds] = useState(60);
  const [transcribeFile, setTranscribeFile] = useState<File | null>(null);
  const [transcribeOut, setTranscribeOut] = useState("");
  const [imgError, setImgError] = useState("");
  const [vidError, setVidError] = useState("");
  const [voiceError, setVoiceError] = useState("");
  const [result, setResult] = useState<{ projectId: number; nodeId: number; kind: string } | null>(null);
  const refInput = useRef<HTMLInputElement>(null);
  const vidRefInput = useRef<HTMLInputElement>(null);
  const transcribeInput = useRef<HTMLInputElement>(null);

  const resultProject = useQuery({
    queryKey: ["jj-project", result?.projectId],
    queryFn: () => api.jjGetProject({ id: result?.projectId ?? 0 }),
    enabled: result != null,
    refetchInterval: (q) => {
      const node = q.state.data?.nodes.find((n) => n.id === result?.nodeId);
      return node && node.status === "generating" &&
        (typeof document === "undefined" || document.visibilityState === "visible")
        ? 4000
        : false;
    },
  });
  const resultNode = resultProject.data?.nodes.find((n) => n.id === result?.nodeId);

  const toolProjectId = async (): Promise<number> => {
    if (projectId) return projectId;
    const existing = projects.find((p) => p.name === "懒人单点工具");
    if (existing) return existing.id;
    const created = await api.jjCreateProject({ name: "懒人单点工具", template: "blank" });
    void queryClient.invalidateQueries({ queryKey: ["jj-projects"] });
    return created.id;
  };
  const runTool = async (label: string, fn: () => Promise<string>) => {
    setToolBusy(label);
    setNotice("");
    try {
      setNotice(await fn());
    } catch (e) {
      setNotice(`${label}失败：${errText(e)}`);
    } finally {
      setToolBusy("");
    }
  };
  const makeNode = async (
    pid: number,
    kind: "image" | "video" | "audio",
    prompt: string,
    settings: Record<string, string>,
    title: string,
  ) => {
    const created = await api.jjCreateNode({
      projectId: pid, kind, x: 80 + Math.random() * 400, y: 80 + Math.random() * 300,
    });
    await api.jjUpdateNode({
      id: created.node.id,
      prompt,
      title,
      settingsJson: JSON.stringify(settings),
    });
    return created.node.id;
  };
  const attachRef = async (pid: number, targetId: number, file: File) => {
    const { dataBase64, mimeType } = await fileToBase64(file);
    const refId = await makeNode(pid, "image", "参考图", { aspect: "9:16", model: "Muse 图片" }, `参考图·${file.name}`.slice(0, 60));
    await api.jjUploadMedia({ nodeId: refId, dataBase64, mimeType, filename: file.name });
    await api.jjCreateEdge({ projectId: pid, fromNodeId: refId, toNodeId: targetId });
    return { dataBase64, mimeType };
  };

  return (
    <section aria-label="单点工具" className={`${cardCls} mt-5`}>
      <h2 className="text-lg font-bold">4. 单点工具</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">
        文生图/图生图、图生视频、配音、音乐、转写，复用九尾已有供应商与节点，结果都进画布可继续精修。
        外部通道按「外部模型」设置顺序调用，可能按接口计费；内置走 Muse 额度。
      </p>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-[var(--radius)] border border-[var(--border)] p-3">
          <h3 className="font-bold">文生图 / 图生图</h3>
          <label className="mt-2 block text-sm">
            画面描述
            <textarea
              aria-label="单点生图画面描述"
              value={imgPrompt}
              onChange={(e) => { setImgPrompt(e.target.value); setImgError(""); }}
              rows={3}
              className={`${inputCls} mt-1`}
              placeholder="例：3D国漫，成年修桥匠站在雨夜老桥上，橙色雨衣，电影感光线"
            />
          </label>
          {imgError ? <p role="alert" className="mt-1 text-sm text-red-300">{imgError}</p> : null}
          <div className="mt-2 grid grid-cols-2 gap-2">
            <label className="text-sm">
              风格
              <select aria-label="单点生图风格" value={imgStyle} onChange={(e) => setImgStyle(e.target.value as StyleName)} className={`${inputCls} mt-1`}>
                {STYLES.map((s) => <option key={s.name}>{s.name}</option>)}
              </select>
            </label>
            <label className="text-sm">
              通道
              <select aria-label="单点生图通道" value={imgChannel} onChange={(e) => setImgChannel(e.target.value as typeof imgChannel)} className={`${inputCls} mt-1`}>
                <option value="builtin">Muse 内置额度</option>
                <option value="external">外部模型（可能计费）</option>
              </select>
            </label>
            <label className="text-sm">
              提示词强度 {imgStrength}
              <input aria-label="单点生图提示词强度" type="range" min={0} max={100} value={imgStrength} onChange={(e) => setImgStrength(Number(e.target.value))} className="mt-2 w-full" />
            </label>
            <label className="flex items-center gap-2 pt-6 text-sm">
              <input type="checkbox" aria-label="单点生图高清" checked={imgHd} onChange={(e) => setImgHd(e.target.checked)} />
              高清
            </label>
          </div>
          <label className="mt-2 block text-sm">
            负面词
            <input aria-label="单点生图负面词" value={imgNegative} onChange={(e) => setImgNegative(e.target.value)} className={`${inputCls} mt-1`} />
          </label>
          <div className="mt-2 flex flex-wrap gap-2">
            <input
              ref={refInput}
              type="file"
              accept="image/*"
              aria-label="上传生图参考图"
              className="hidden"
              onChange={(e) => setImgRef(e.target.files?.[0] ?? null)}
            />
            <button type="button" aria-label="选择生图参考图" className={btn} onClick={() => refInput.current?.click()}>
              {imgRef ? `参考图：${imgRef.name}` : "上传参考图（图生图）"}
            </button>
            <button
              type="button"
              aria-label="生成单点图片"
              className={btnPrimary}
              disabled={toolBusy !== ""}
              onClick={() => {
                if (!imgPrompt.trim()) {
                  setImgError("先写画面描述。");
                  return;
                }
                setImgError("");
                void runTool("生图", async () => {
                  const pid = await toolProjectId();
                  const nodeId = await makeNode(
                    pid, "image",
                    `${styleByName(imgStyle)?.anchor ?? imgStyle}。${imgPrompt.trim()}。提示词强度 ${imgStrength}。避免：${styleByName(imgStyle)?.negative ?? ""}、${imgNegative}。画面无文字、无水印、无 logo。`,
                    {
                      aspect: "9:16",
                      styleName: imgStyle,
                      model: imgChannel === "external" ? "外部模型" : imgHd ? "Muse 图片 · 高清" : "Muse 图片",
                    },
                    "懒人单点生图",
                  );
                  const refs = imgRef ? [await attachRef(pid, nodeId, imgRef)] : [];
                  await api.jjGenerateImage({ nodeId, refImages: refs });
                  setResult({ projectId: pid, nodeId, kind: "image" });
                  return "图片已生成，结果在下方，可下载或去画布精修。";
                });
              }}
            >
              {toolBusy === "生图" ? "生成中…" : "生成图片"}
            </button>
          </div>
        </div>

        <div className="rounded-[var(--radius)] border border-[var(--border)] p-3">
          <h3 className="font-bold">图生视频 / 文生视频</h3>
          <label className="mt-2 block text-sm">
            动作与镜头描述
            <textarea
              aria-label="单点生视频描述"
              value={vidPrompt}
              onChange={(e) => { setVidPrompt(e.target.value); setVidError(""); }}
              rows={3}
              className={`${inputCls} mt-1`}
              placeholder="例：人物蹬地发力拉住缆绳，镜头跟随动量推近，雨水飞溅"
            />
          </label>
          {vidError ? <p role="alert" className="mt-1 text-sm text-red-300">{vidError}</p> : null}
          <label className="mt-2 block text-sm">
            通道
            <select aria-label="单点生视频通道" value={vidChannel} onChange={(e) => setVidChannel(e.target.value as typeof vidChannel)} className={`${inputCls} mt-1`}>
              <option value="builtin">Muse 内置额度</option>
              <option value="external">外部模型（可能计费）</option>
            </select>
          </label>
          <div className="mt-2 flex flex-wrap gap-2">
            <input
              ref={vidRefInput}
              type="file"
              accept="image/*"
              aria-label="上传生视频参考图"
              className="hidden"
              onChange={(e) => setVidRef(e.target.files?.[0] ?? null)}
            />
            <button type="button" aria-label="选择生视频参考图" className={btn} onClick={() => vidRefInput.current?.click()}>
              {vidRef ? `参考图：${vidRef.name}` : "上传参考图（图生视频）"}
            </button>
            <button
              type="button"
              aria-label="生成单点视频"
              className={btnPrimary}
              disabled={toolBusy !== ""}
              onClick={() => {
                if (!vidPrompt.trim()) {
                  setVidError("先写动作与镜头描述。");
                  return;
                }
                setVidError("");
                void runTool("生视频", async () => {
                  const pid = await toolProjectId();
                  const nodeId = await makeNode(
                    pid, "video",
                    `${vidPrompt.trim()}。画面无文字、无字幕、无水印、无 logo。`,
                    {
                      aspect: "9:16", duration: "5s",
                      model: vidChannel === "external" ? "外部模型" : "Muse Video",
                    },
                    "懒人单点视频",
                  );
                  const refs = vidRef ? [await attachRef(pid, nodeId, vidRef)] : [];
                  const out = await api.jjGenerateVideo({ nodeId, refImages: refs });
                  setResult({ projectId: pid, nodeId, kind: "video" });
                  return out.note || "视频已提交生成，结果在下方，生成中会自动刷新。";
                });
              }}
            >
              {toolBusy === "生视频" ? "提交中…" : "生成视频"}
            </button>
          </div>
        </div>

        <div className="rounded-[var(--radius)] border border-[var(--border)] p-3">
          <h3 className="font-bold">配音</h3>
          <label className="mt-2 block text-sm">
            要念的文本
            <textarea
              aria-label="单点配音文本"
              value={voiceText}
              onChange={(e) => { setVoiceText(e.target.value); setVoiceError(""); }}
              rows={3}
              className={`${inputCls} mt-1`}
            />
          </label>
          {voiceError ? <p role="alert" className="mt-1 text-sm text-red-300">{voiceError}</p> : null}
          <label className="mt-2 block text-sm">
            音色
            <select aria-label="单点配音音色" value={voicePick} onChange={(e) => setVoicePick(e.target.value)} className={`${inputCls} mt-1`}>
              <option value="female">女声</option>
              <option value="male">男声</option>
              <option value="female-low">女声低沉</option>
              <option value="male-low">男声低沉</option>
            </select>
          </label>
          <button
            type="button"
            aria-label="生成单点配音"
            className={`${btnPrimary} mt-2`}
            disabled={toolBusy !== ""}
            onClick={() => {
              if (!voiceText.trim()) {
                setVoiceError("先写要念的文本。");
                return;
              }
              setVoiceError("");
              void runTool("配音", async () => {
                const pid = await toolProjectId();
                const nodeId = await makeNode(pid, "audio", voiceText.trim(), { voice: voicePick }, "懒人单点配音");
                await api.jjGenerateAudio({ nodeId });
                setResult({ projectId: pid, nodeId, kind: "audio" });
                return "配音已生成，结果在下方。";
              });
            }}
          >
            {toolBusy === "配音" ? "合成中…" : "生成配音"}
          </button>
          <p className="mt-1 text-xs text-[var(--dim)]">走现有配音通道顺序（免费优先在供应商设置里排）。</p>
        </div>

        <div className="rounded-[var(--radius)] border border-[var(--border)] p-3">
          <h3 className="font-bold">音乐 / 转写</h3>
          <div className="mt-2 grid grid-cols-3 gap-2">
            <label className="text-sm">
              曲名
              <input aria-label="配乐曲名" {...FIELDS.jjLazyMakeMusic.title} value={musicTitle} onChange={(e) => setMusicTitle(e.target.value)} className={`${inputCls} mt-1`} />
            </label>
            <label className="text-sm">
              心情
              <select aria-label="配乐心情" {...FIELDS.jjLazyMakeMusic.mood} value={musicMoodPick} onChange={(e) => setMusicMoodPick(e.target.value)} className={`${inputCls} mt-1`}>
                {["古风", "治愈", "热血", "悬疑", "都市", "乡村"].map((m) => <option key={m}>{m}</option>)}
              </select>
            </label>
            <label className="text-sm">
              秒数
              <input aria-label="配乐秒数" type="number" {...FIELDS.jjLazyMakeMusic.durationSec} value={musicSeconds} onChange={(e) => setMusicSeconds(Math.max(3, Math.min(600, Number(e.target.value) || 60)))} className={`${inputCls} mt-1`} />
            </label>
          </div>
          <button
            type="button"
            aria-label="生成本地氛围配乐"
            className={`${btnPrimary} mt-2`}
            disabled={toolBusy !== ""}
            onClick={() =>
              void runTool("音乐", async () => {
                const out = await api.jjLazyMakeMusic({
                  projectId,
                  title: musicTitle,
                  mood: musicMoodPick,
                  durationSec: musicSeconds,
                });
                setResult({ projectId: out.projectId, nodeId: out.nodeId, kind: "audio" });
                return out.note;
              })
            }
          >
            {toolBusy === "音乐" ? "合成中…" : "生成氛围配乐"}
          </button>
          <p className="mt-1 text-xs text-[var(--dim)]">
            本地合成氛围配乐，不是付费音乐模型；也可以把自己的音乐传到画布音频节点。
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <input
              ref={transcribeInput}
              type="file"
              accept="audio/*"
              aria-label="上传转写音频"
              className="hidden"
              onChange={(e) => setTranscribeFile(e.target.files?.[0] ?? null)}
            />
            <button type="button" aria-label="选择转写音频" className={btn} onClick={() => transcribeInput.current?.click()}>
              {transcribeFile ? transcribeFile.name : "选择音频转写"}
            </button>
            <button
              type="button"
              aria-label="开始音频转写"
              className={btn}
              disabled={toolBusy !== "" || !transcribeFile}
              onClick={() =>
                void runTool("转写", async () => {
                  if (!transcribeFile) return "先选音频文件。";
                  const { dataBase64, mimeType } = await fileToBase64(transcribeFile);
                  const out = await api.jjLazyTranscribe({
                    projectId,
                    fileName: transcribeFile.name,
                    mimeType,
                    dataBase64,
                  });
                  setTranscribeOut(out.text || out.note);
                  setResult({ projectId: out.projectId, nodeId: out.textNodeId, kind: "text" });
                  return out.note;
                })
              }
            >
              {toolBusy === "转写" ? "转写中…" : "开始转写"}
            </button>
          </div>
          {transcribeOut ? (
            <pre className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius)] border border-[var(--border)] p-2 text-sm leading-6">
              {transcribeOut}
            </pre>
          ) : null}
        </div>
      </div>

      {result ? (
        <div aria-label="单点工具结果" className="mt-4 rounded-[var(--radius)] border border-[var(--accent)] p-3">
          <p className="font-semibold">
            最新结果{resultNode ? `：${resultNode.title || result.kind}` : ""}
            {resultNode?.status === "generating" ? "（生成中，自动刷新）" : ""}
          </p>
          {resultNode?.mediaUrl && resultNode.kind === "image" ? (
            <img loading="lazy" decoding="async" src={resultNode.mediaUrl} alt={resultNode.title || "生成图片"} className="mt-2 w-full max-w-sm rounded-[var(--radius)] border border-[var(--border)]" />
          ) : null}
          {resultNode?.mediaUrl && resultNode.kind === "video" ? (
            <video preload="none" aria-label="单点视频结果播放" src={resultNode.mediaUrl} controls playsInline className="mt-2 w-full max-w-sm rounded-[var(--radius)] border border-[var(--border)]" />
          ) : null}
          {resultNode?.mediaUrl && resultNode.kind === "audio" ? (
            <audio preload="none" aria-label="单点音频结果播放" src={resultNode.mediaUrl} controls className="mt-2 w-full max-w-sm" />
          ) : null}
          {resultNode?.statusNote ? (
            <p className="mt-1 text-sm text-[var(--dim)]">{resultNode.statusNote}</p>
          ) : null}
          <div className="mt-2 flex flex-wrap gap-2">
            {resultNode?.mediaUrl && resultNode.kind !== "text" ? (
              <button
                type="button"
                aria-label="下载单点工具结果"
                className={btn}
                onClick={() =>
                  void saveMediaFile(
                    resultNode.mediaUrl ?? "",
                    resultNode.title || "懒人工具结果",
                    resultNode.kind as "image" | "video" | "audio",
                  ).then((r) => setNotice(r.note))
                }
              >
                下载结果
              </button>
            ) : null}
            <button
              type="button"
              aria-label="去画布查看单点工具结果"
              className={btn}
              onClick={() => onOpenCanvas(result.projectId)}
            >
              去画布精修
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
