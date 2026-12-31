/* 懒人模式 / 一键漫剧工坊（2027-01-01）：学习画境AI式
   「一句话→大纲→剧本→资产→分镜→图→视频→配音→字幕→成片」
   工作流并针对懒人优化，只借鉴流程、不复制代码或界面。
   本页按需加载（App 里 lazy import），首页只放轻量入口。
   产物全部是原有项目/节点/连线/角色包，画布可继续精修；
   只留出图审核与发布确认两个审核关，绝不自动发布。 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { bytesToBase64, fileToBase64 } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { api, type ApiResponse } from "./api";
import type { Actions } from "../../server/src/actions";
import { saveMediaFile } from "./mediaDownload";

const FIELDS = actionFields<typeof Actions>();

type LazyNode = ApiResponse<typeof api, "jjLazyGetRun">["nodes"][number];
type LazyRun = ApiResponse<typeof api, "jjLazyGetRun">["run"];
type Estimate = ApiResponse<typeof api, "jjLazyEstimate">;

const STYLES = [
  { name: "3D国漫", desc: "立体国漫，推荐默认", swatch: "linear-gradient(135deg,#2b6f7e,#7fb069 55%,#e9c46a)" },
  { name: "2D国风", desc: "平面国风插画", swatch: "linear-gradient(135deg,#264653,#2a9d8f 55%,#f4a261)" },
  { name: "日系", desc: "日系动画感", swatch: "linear-gradient(135deg,#4361ee,#4cc9f0 55%,#f72585)" },
  { name: "韩漫", desc: "韩漫条漫感", swatch: "linear-gradient(135deg,#5a189a,#9d4edd 55%,#ff8fab)" },
  { name: "写实真人感", desc: "写实人物与场景", swatch: "linear-gradient(135deg,#3a3a3a,#8a7967 55%,#d9c7a7)" },
  { name: "水墨", desc: "水墨留白", swatch: "linear-gradient(135deg,#111111,#5c6770 55%,#e8e3d9)" },
  { name: "赛博", desc: "赛博霓虹", swatch: "linear-gradient(135deg,#0f0c29,#302b63 55%,#00f5d4)" },
] as const;
type StyleName = (typeof STYLES)[number]["name"];

const FORMULA: { label: string; options: string[] }[] = [
  { label: "题材", options: ["武侠江湖", "都市夜市", "悬疑旧物", "职场逆袭", "乡村治愈", "科幻修复", "校园青春（成年）", "家庭温情"] },
  { label: "主角", options: ["成年修桥匠", "成年旧物修复师", "成年夜市摊主", "成年灯匠", "成年乡村医生", "成年机器人维修师", "成年茶馆老板"] },
  { label: "冲突", options: ["靠证据洗清误会", "守护一座老桥", "找回失落的信物", "在期限前完成不可能的任务", "用手艺赢得信任", "揭开多年前的真相"] },
  { label: "感觉", options: ["热血守护", "治愈温暖", "悬疑反转", "轻松搞笑", "燃情励志", "细腻动人"] },
];

const TEMPLATES: { name: string; title: string; style: StyleName; story: string }[] = [
  { name: "武侠护桥", title: "横江守桥人", style: "3D国漫", story: "成年修桥匠以缆法卸兵器救人，靠验痕与证据查清误会，守护江上老桥与两岸百姓，桥在，路就在。" },
  { name: "都市夜市", title: "夜市灯火", style: "3D国漫", story: "成年旧物修复师在夜市接下一盏坏掉的九尾灯，与成年灯匠一起修复它，灯亮起时揭开一段温暖的城市记忆。" },
  { name: "悬疑旧物", title: "旧物有回音", style: "2D国风", story: "成年修复师收到一件来历不明的旧物，每修好一处就拼出一块真相，最终靠证据帮委托人洗清多年误会。" },
  { name: "甜宠职场", title: "茶馆合伙人", style: "韩漫", story: "两位成年合伙人一起盘活一家老茶馆，在经营难题里互相扶持，靠真诚与手艺赢得街坊信任。" },
  { name: "科幻修复", title: "星港维修员", style: "赛博", story: "成年机器人维修师在星港修好一台沉默多年的服务机器人，靠日志证据阻止一次误判，守护港区安全。" },
  { name: "乡村治愈", title: "山村小诊所", style: "2D国风", story: "成年乡村医生回到山村开小诊所，用耐心与医术化解误会，陪村民一起把日子过好。" },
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
  return e instanceof Error ? e.message : String(e);
}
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

export function LazyWorkshop({
  onBack,
  onOpenCanvas,
}: {
  onBack: () => void;
  onOpenCanvas: (projectId: number) => void;
}) {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState("");
  const [storyDraft, setStoryDraft] = useState(() => {
    try {
      const raw = window.localStorage.getItem("jiuwei.lazyStoryDraft");
      const v = raw ? (JSON.parse(raw) as string) : "";
      if (v) window.localStorage.removeItem("jiuwei.lazyStoryDraft");
      return v || "";
    } catch {
      return "";
    }
  });
  const [fullAuto, setFullAuto] = useState(false);
  const [autoStyleLab, setAutoStyleLab] = useState(true);
  const [thinkStep, setThinkStep] = useState(-1);
  const [decision, setDecision] = useState<null | {
    title: string; genre: string; audience: string; style: StyleName;
    episodes: number; durationSec: number; aspect: "9:16" | "16:9" | "1:1";
    protagonist: string; conflict: string; logline: string; outline: string;
    assumptions: string[];
    reasons: { item: string; choice: string; why: string }[];
    usedSkills: { id: number; name: string; why: string }[];
    sources: { title: string; url: string }[];
    sourceNote: string;
    estimateSummary: string;
    styleLab: { card: string; why: string; decide: string; keep: string; risk: string; anchor: string; anchorWords: number; anchorValid: boolean; abNeeded: boolean; abCard: string; abNote: string };
  }>(null);
  const [disabledAutoSkills, setDisabledAutoSkills] = useState<number[]>([]);
  const [titleDraft, setTitleDraft] = useState("");
  const [styleName, setStyleName] = useState<StyleName>("3D国漫");
  const [episodeCount, setEpisodeCount] = useState(12);
  const [durationSec, setDurationSec] = useState(120);
  const [aspect, setAspect] = useState<"9:16" | "16:9" | "1:1">("9:16");
  const [region, setRegion] = useState("中国大陆");
  const [channelMode, setChannelMode] = useState<"free-first" | "builtin" | "external">("free-first");
  const [paidConfirmed, setPaidConfirmed] = useState(false);
  const [negativeDraft, setNegativeDraft] = useState("文字、水印、logo、畸形手指、脸部漂移");
  const [promptStrength, setPromptStrength] = useState(70);
  const [hd, setHd] = useState(true);
  const [musicMood, setMusicMood] = useState("古风");
  const [voiceId, setVoiceId] = useState("female");
  const [skillIds, setSkillIds] = useState<number[]>([]);
  const [skillTouched, setSkillTouched] = useState(false);
  const [takeoverProjectId, setTakeoverProjectId] = useState<number | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<number | null>(null);
  const [busy, setBusy] = useState("");
  const [storyError, setStoryError] = useState("");

  const home = useQuery({ queryKey: ["jj-lazy-home"], queryFn: () => api.jjLazyHome({}) });
  const runs = useQuery({ queryKey: ["jj-lazy-runs"], queryFn: () => api.jjLazyListRuns({}) });
  const skills = useQuery({
    queryKey: ["jj-skills", "lite"],
    queryFn: () => api.jjListSkills({ includeContent: false }),
  });
  const projects = useQuery({ queryKey: ["jj-projects"], queryFn: () => api.jjListProjects({}) });

  useEffect(() => {
    if (skillTouched) return;
    const def = home.data?.defaultSkill;
    if (def?.enabled) setSkillIds([def.id]);
  }, [home.data, skillTouched]);

  const config = useMemo(
    () => ({
      story: storyDraft.trim() || "（待填写故事）",
      title: titleDraft.trim(),
      style: styleName,
      episodes: episodeCount,
      durationSec,
      aspect,
      region,
      channelMode,
      paidConfirmed,
      negative: negativeDraft,
      promptStrength,
      hd,
      musicMood,
      voiceId,
      skillIds: skillIds.filter((id) => !disabledAutoSkills.includes(id)),
      projectId: takeoverProjectId,
      fullAuto,
      autoStyleLab,
      styleCard: decision?.styleLab.card ?? "",
      styleAnchor: decision?.styleLab.anchor ?? "",
      decisionJson: decision ? JSON.stringify(decision) : "",
    }),
    [storyDraft, titleDraft, styleName, episodeCount, durationSec, aspect, region, channelMode, paidConfirmed, negativeDraft, promptStrength, hd, musicMood, voiceId, skillIds, takeoverProjectId, fullAuto, autoStyleLab, decision, disabledAutoSkills],
  );
  const estimate = useQuery({
    queryKey: ["jj-lazy-estimate", config],
    queryFn: () => api.jjLazyEstimate(config),
    enabled: storyDraft.trim().length > 0,
  });

  const detail = useQuery({
    queryKey: ["jj-lazy-run", selectedRunId],
    queryFn: () => api.jjLazyGetRun({ runId: selectedRunId ?? 0 }),
    enabled: selectedRunId != null,
    refetchInterval: (q) =>
      q.state.data?.run.status === "running" ? 3000 : false,
  });
  useEffect(() => {
    if (selectedRunId == null && runs.data?.runs[0]) {
      setSelectedRunId(runs.data.runs[0].id);
    }
  }, [runs.data, selectedRunId]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["jj-lazy-home"] });
    void queryClient.invalidateQueries({ queryKey: ["jj-lazy-runs"] });
    void queryClient.invalidateQueries({ queryKey: ["jj-lazy-run"] });
    void queryClient.invalidateQueries({ queryKey: ["jj-projects"] });
  };
  const runAction = async (label: string, fn: () => Promise<string>) => {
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
  };

  const createAndStart = (stopAfterText: boolean) => {
    if (!storyDraft.trim()) {
      setStoryError("先写一句话故事，或点模板/故事公式拼一句。");
      return;
    }
    setStoryError("");
    void runAction(stopAfterText ? "生成大纲分镜" : "一键托管", async () => {
      const est = estimate.data;
      if (est?.needsPaidConfirm) {
        return "成本预估含付费或未知价通道：请先勾选「我确认付费/未知价通道」再开始，未确认不会调用。";
      }
      const created = await api.jjLazyCreateRun(config);
      setSelectedRunId(created.runId);
      const started = await api.jjLazyStartRun({
        runId: created.runId,
        stopAfterText,
        overrideCompliance: false,
        forceText: false,
      });
      return started.message;
    });
  };

  const THINK_STEPS = ["理解想法", "判断题材与受众", "起名", "选画风", "定集数与单集时长", "设计主角与冲突", "大纲"];
  const thinkAndGenerate = () => {
    if (!storyDraft.trim()) {
      setStoryError("先说一个想法，一句话就行。");
      return;
    }
    setStoryError("");
    void runAction("一句话生成", async () => {
      setThinkStep(0);
      const timer = window.setInterval(
        () => setThinkStep((v) => Math.min(v + 1, THINK_STEPS.length - 1)),
        900,
      );
      try {
        const r = await api.jjLazyThink({ idea: storyDraft.trim(), skillIds });
        const d = r.decision;
        setDecision({
          ...d,
          style: d.style as StyleName,
          usedSkills: r.usedSkills,
          sources: r.sources,
          sourceNote: r.sourceNote,
          estimateSummary: r.estimate.summary,
          styleLab: r.styleLab,
        });
        setTitleDraft(d.title);
        setStyleName(d.style as StyleName);
        setEpisodeCount(d.episodes);
        setDurationSec(d.durationSec);
        setAspect(d.aspect);
        setThinkStep(THINK_STEPS.length);
        if (r.estimate.needsPaidConfirm && !paidConfirmed) {
          return `AI 已思考完并给出决策卡。成本预估含付费/未知价通道，先勾选确认再点「一键托管」，未确认不会调用。${r.sourceNote}`;
        }
        const created = await api.jjLazyCreateRun({
          ...config,
          title: d.title,
          style: d.style as StyleName,
          episodes: d.episodes,
          durationSec: d.durationSec,
          aspect: d.aspect,
          fullAuto,
          autoStyleLab,
          styleCard: r.styleLab.card,
          styleAnchor: r.styleLab.anchor,
          decisionJson: JSON.stringify({ ...d, usedSkills: r.usedSkills, sources: r.sources, styleLab: r.styleLab }),
        });
        setSelectedRunId(created.runId);
        const started = await api.jjLazyStartRun({
          runId: created.runId,
          stopAfterText: false,
          overrideCompliance: false,
          forceText: false,
        });
        return `AI 已决策《${d.title}》并自动开始托管。${started.message}`;
      } finally {
        window.clearInterval(timer);
      }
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
      <div className="mx-auto w-full max-w-6xl px-4 pb-16 pt-6 pt-safe sm:px-6">
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" aria-label="返回九尾首页" className={btn} onClick={onBack}>
            ← 返回首页
          </button>
          <h1 className="text-2xl font-black sm:text-3xl">懒人模式 · 一键漫剧</h1>
          <span className="text-sm text-[var(--dim)]">
            一句话开剧，只审图和确认发布，其余托管
          </span>
        </div>
        {notice ? (
          <p role="status" className="mt-4 rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)] px-4 py-3 text-sm leading-6">
            {notice}
          </p>
        ) : null}

        <section aria-label="一句话开剧" className={`${cardCls} mt-5`}>
          <h2 className="text-lg font-bold">1. 只说一个想法，AI 自己思考生成</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">
            一句话就行。AI 自动判断题材、起名、选画风、定集数、设计主角冲突并出大纲，不反问你；画风/集数/时长等都在高级设置里，默认不用选。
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
          </div>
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
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              type="button"
              aria-label="一句话生成：AI思考后自动托管"
              className={`${btnPrimary} px-8 py-3.5 text-lg`}
              disabled={busy !== ""}
              onClick={thinkAndGenerate}
            >
              {busy === "一句话生成" ? "AI 思考生成中…" : "一句话生成"}
            </button>
            <label className="flex max-w-xl items-start gap-2 text-sm leading-6">
              <input
                type="checkbox"
                aria-label="全自动到底：授权跳过出图审核"
                checked={fullAuto}
                onChange={(e) => setFullAuto(e.target.checked)}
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
              <p className="font-bold">AI 决策卡：《{decision.title}》· {decision.genre} · 受众 {decision.audience}</p>
              <p>{decision.logline}</p>
              <p>主角：{decision.protagonist}；冲突：{decision.conflict}</p>
              <ul className="mt-1 list-disc pl-5">
                {decision.reasons.map((r) => (
                  <li key={r.item}>{r.item}选「{r.choice}」——{r.why}</li>
                ))}
              </ul>
              {decision.assumptions.length ? (
                <p className="mt-1">AI 补全的假设：{decision.assumptions.join("；")}</p>
              ) : null}
              <p className="mt-1">大纲：{decision.outline}</p>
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
                <p className="font-semibold">已自动调用画风实验室：{decision.styleLab.card}卡——{decision.styleLab.why}</p>
                <p>先决定：{decision.styleLab.decide}；重点保住：{decision.styleLab.keep}；常见风险：{decision.styleLab.risk}</p>
                <p>锚点句（每镜同位置注入）：「{decision.styleLab.anchor}」校验{decision.styleLab.anchorValid ? `✓ 通过（${decision.styleLab.anchorWords}个风格词）` : "未通过"}</p>
                <p className="text-[var(--dim)]">{decision.styleLab.abNote}。一致性清单将在出图审核关逐镜跑，发布前自动权利核查，复现记录写入画风实验室。</p>
              </div>) : <p className="mt-2 text-[var(--dim)]">画风实验室自动调用已关（高级设置可开）。</p>}
              <p className="mt-1 text-[var(--dim)]">成本口径：{decision.estimateSummary}。决策可在高级设置改，只影响后续步骤，已完成的不重跑。</p>
            </div>
          ) : null}
          <label className="mt-3 flex items-start gap-2 text-sm leading-6">
            <input type="checkbox" aria-label="自动调用画风实验室" checked={autoStyleLab} onChange={(e) => setAutoStyleLab(e.target.checked)} className="mt-1 h-5 w-5" />
            <span>自动调用画风实验室（默认开）：思考选画风卡、锚点句校验注入、一致性清单、权利核查、复现记录全自动，你不用手动进实验室。</span>
          </label>
          <details className="mt-4">
            <summary className="cursor-pointer text-sm font-semibold">高级设置（画风/集数/时长/横竖屏/模型/技能，默认不用选）</summary>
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
                  setTitleDraft(t.title);
                  setStyleName(t.style);
                }}
              >
                {t.name}
              </button>
            ))}
          </div>

          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="text-sm">
              剧名（可不填，自动起名）
              <input
                aria-label="剧名可不填"
                {...FIELDS.jjLazyCreateRun.title}
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                className={`${inputCls} mt-1`}
              />
            </label>
            <label className="text-sm">
              集数（默认 12）
              <input
                aria-label="集数"
                type="number"
                {...FIELDS.jjLazyCreateRun.episodes}
                value={episodeCount}
                onChange={(e) => setEpisodeCount(Math.max(1, Math.min(60, Number(e.target.value) || 12)))}
                className={`${inputCls} mt-1`}
              />
            </label>
            <label className="text-sm">
              单集时长秒（默认 120）
              <input
                aria-label="单集时长秒"
                type="number"
                {...FIELDS.jjLazyCreateRun.durationSec}
                value={durationSec}
                onChange={(e) => setDurationSec(Math.max(30, Math.min(300, Number(e.target.value) || 120)))}
                className={`${inputCls} mt-1`}
              />
            </label>
            <label className="text-sm">
              剧集地区
              <select
                aria-label="剧集地区"
                {...FIELDS.jjLazyCreateRun.region}
                value={region}
                onChange={(e) => setRegion(e.target.value)}
                className={`${inputCls} mt-1`}
              >
                <option>中国大陆</option>
                <option>港澳台</option>
                <option>海外华人</option>
                <option>通用</option>
              </select>
            </label>
          </div>

          <fieldset className="mt-4">
            <legend className="text-sm font-semibold">画风（默认 3D国漫）</legend>
            <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
              {STYLES.map((s) => (
                <button
                  key={s.name}
                  type="button"
                  aria-label={`画风${s.name}`}
                  aria-pressed={styleName === s.name}
                  onClick={() => setStyleName(s.name)}
                  className={`overflow-hidden rounded-[var(--radius)] border text-left ${styleName === s.name ? "border-[var(--accent)]" : "border-[var(--border)]"}`}
                >
                  <span className="block h-10" style={{ background: s.swatch }} />
                  <span className="block bg-[var(--surface)] px-2 py-1.5">
                    <span className="block text-sm font-semibold">{s.name}</span>
                    <span className="block text-xs text-[var(--dim)]">{s.desc}</span>
                  </span>
                </button>
              ))}
            </div>
          </fieldset>

          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <fieldset>
              <legend className="text-sm font-semibold">画幅（默认竖屏）</legend>
              <div className="mt-1 flex gap-2">
                {(["9:16", "16:9", "1:1"] as const).map((a) => (
                  <button
                    key={a}
                    type="button"
                    aria-label={`画幅${a}`}
                    aria-pressed={aspect === a}
                    className={aspect === a ? btnPrimary : btn}
                    onClick={() => setAspect(a)}
                  >
                    {a}
                  </button>
                ))}
              </div>
            </fieldset>
            <label className="text-sm">
              通道模式
              <select
                aria-label="通道模式"
                value={channelMode}
                onChange={(e) => setChannelMode(e.target.value as typeof channelMode)}
                className={`${inputCls} mt-1`}
              >
                <option value="free-first">免费优先（推荐）</option>
                <option value="builtin">Muse 内置额度</option>
                <option value="external">外部模型优先</option>
              </select>
            </label>
            <label className="text-sm">
              音乐心情
              <select
                aria-label="音乐心情"
                {...FIELDS.jjLazyCreateRun.musicMood}
                value={musicMood}
                onChange={(e) => setMusicMood(e.target.value)}
                className={`${inputCls} mt-1`}
              >
                {["古风", "治愈", "热血", "悬疑", "都市", "乡村"].map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              默认音色
              <select
                aria-label="默认音色"
                {...FIELDS.jjLazyCreateRun.voiceId}
                value={voiceId}
                onChange={(e) => setVoiceId(e.target.value)}
                className={`${inputCls} mt-1`}
              >
                <option value="female">女声</option>
                <option value="male">男声</option>
                <option value="female-low">女声低沉</option>
                <option value="male-low">男声低沉</option>
              </select>
            </label>
          </div>

          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="text-sm sm:col-span-1">
              负面词
              <input
                aria-label="负面词"
                {...FIELDS.jjLazyCreateRun.negative}
                value={negativeDraft}
                onChange={(e) => setNegativeDraft(e.target.value)}
                className={`${inputCls} mt-1`}
              />
            </label>
            <label className="text-sm">
              提示词强度 {promptStrength}
              <input
                aria-label="提示词强度"
                type="range"
                {...FIELDS.jjLazyCreateRun.promptStrength}
                value={promptStrength}
                onChange={(e) => setPromptStrength(Number(e.target.value))}
                className="mt-2 w-full"
              />
            </label>
            <label className="flex items-center gap-2 pt-6 text-sm">
              <input
                type="checkbox"
                aria-label="高清生成"
                checked={hd}
                onChange={(e) => setHd(e.target.checked)}
              />
              高清生成
            </label>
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
                {(projects.data?.projects ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    接管已有画布：{p.name}
                  </option>
                ))}
              </select>
            </label>
            <fieldset>
              <legend className="text-sm font-semibold">
                本轮技能（默认预勾 AI漫剧生产，只列启用中）
              </legend>
              <div className="mt-1 flex max-h-28 flex-wrap gap-2 overflow-y-auto">
                {(skills.data?.skills ?? [])
                  .filter((s) => s.enabled)
                  .map((s) => (
                    <label key={s.id} className="flex items-center gap-1.5 rounded-full border border-[var(--border)] px-2.5 py-1 text-xs">
                      <input
                        type="checkbox"
                        aria-label={`技能${s.name}`}
                        checked={skillIds.includes(s.id)}
                        onChange={(e) => {
                          setSkillTouched(true);
                          setSkillIds((prev) =>
                            e.target.checked ? [...prev, s.id] : prev.filter((id) => id !== s.id),
                          );
                        }}
                      />
                      {s.name}
                    </label>
                  ))}
                {skills.isLoading ? <span className="text-xs text-[var(--dim)]">技能加载中…</span> : null}
              </div>
            </fieldset>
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

        <section aria-label="我的托管" className={`${cardCls} mt-5`}>
          <h2 className="text-lg font-bold">2. 我的托管</h2>
          {runs.isLoading ? <p className="mt-2 text-sm text-[var(--dim)]">加载中…</p> : null}
          {runs.data && runs.data.runs.length === 0 ? (
            <p className="mt-2 text-sm text-[var(--dim)]">
              还没有托管记录。上面写一句话点「一键托管」，或接管已有画布项目查看进度。
            </p>
          ) : null}
          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {(runs.data?.runs ?? []).map((r) => (
              <button
                key={r.id}
                type="button"
                aria-label={`查看托管${r.title || r.projectName}`}
                aria-pressed={selectedRunId === r.id}
                onClick={() => setSelectedRunId(r.id)}
                className={`rounded-[var(--radius)] border px-3 py-2 text-left ${selectedRunId === r.id ? "border-[var(--accent)]" : "border-[var(--border)]"}`}
              >
                <span className="block font-semibold">{r.title || r.projectName}</span>
                <span className="block text-xs text-[var(--dim)]">
                  第 {r.currentEpisode}/{r.totalEpisodes} 集 · {STATUS_LABEL[r.status] ?? r.status} ·{" "}
                  {STAGE_LABEL[r.stage] ?? r.stage} · {r.progress}%
                </span>
              </button>
            ))}
          </div>
        </section>

        {detail.data ? (
          <RunDetail
            run={detail.data.run}
            nodes={detail.data.nodes}
            packs={detail.data.packs}
            busy={busy}
            runAction={runAction}
            onOpenCanvas={onOpenCanvas}
            setNotice={setNotice}
          />
        ) : selectedRunId != null ? (
          <p className="mt-5 text-sm text-[var(--dim)]">托管详情加载中…</p>
        ) : null}

        <SingleTools
          projectId={detail.data?.run.projectId ?? null}
          projects={projects.data?.projects ?? []}
          setNotice={setNotice}
          onOpenCanvas={onOpenCanvas}
        />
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

function RunDetail({
  run,
  nodes,
  packs,
  busy,
  runAction,
  onOpenCanvas,
  setNotice,
}: {
  run: LazyRun;
  nodes: LazyNode[];
  packs: { id: number; name: string; imageCount: number }[];
  busy: string;
  runAction: (label: string, fn: () => Promise<string>) => Promise<void>;
  onOpenCanvas: (projectId: number) => void;
  setNotice: (s: string) => void;
}) {
  const [rightsOk, setRightsOk] = useState(false);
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
  const assets = byRole("asset", false);
  const shotImages = byRole("shot-image").sort(
    (a, b) => Number(settingsOf(a)["shot"] ?? 0) - Number(settingsOf(b)["shot"] ?? 0),
  );
  const covers = byRole("cover");
  const reviewImages = [...assets, ...shotImages, ...covers];
  const shotVideos = byRole("shot-video");
  const shotAudios = byRole("shot-audio");
  const finalNode = nodes.find((n) => n.id === run.finalNodeId) ?? byRole("final")[0];
  const subtitle = byRole("subtitle")[0];
  const compliance = parseJson<{ level: string; title: string; detail: string }[]>(
    run.complianceJson,
    [],
  );
  const publish = parseJson<Record<string, { title: string; body: string; tags: string }>>(
    run.publishJson,
    {},
  );
  const cost = parseJson<Partial<Estimate>>(run.costJson, {});
  const approvedCount = reviewImages.filter(
    (n) => n.status === "done" && n.mediaUrl && settingsOf(n)["reviewStatus"] === "approved",
  ).length;
  const allApproved = reviewImages.length > 0 && approvedCount === reviewImages.length;
  const hasRed = compliance.some((c) => c.level === "red");
  const stageIdx = Math.max(
    0,
    PIPELINE.findIndex((p) =>
      (STAGE_LABEL[run.stage] ?? "").includes(p.replace("关", "")),
    ),
  );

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
      const out = await api.jjLazyComposeEpisode({ runId: run.id });
      return out.message;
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
      const mediaNodes = [...assets, ...shotImages, ...covers, ...shotVideos, ...shotAudios, ...(finalNode ? [finalNode] : [])].filter(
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
              void runAction("单步重试", async () =>
                (await api.jjLazyRetryStage({ runId: run.id, stage })).message,
              )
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
        资产图、分镜图、封面先经你审核，全部通过才批量做视频。单张可改描述重做，不重跑整集。
        画风实验室一致性清单逐镜自查：剪影/识别色/比例/服装结构/关键物品，异常镜驳回重做并回溯负面词（脸部漂移、服装变化等已在负面词里）。
      </p>
      {reviewImages.length === 0 ? (
        <p className="mt-2 text-sm text-[var(--dim)]">还没有图片节点，先开始托管生成大纲与分镜。</p>
      ) : (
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
            />
          ))}
        </div>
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
        {!allApproved ? (
          <span className="text-sm text-[var(--dim)]">
            还有 {reviewImages.length - approvedCount} 张没生成或没通过，审核关未放行。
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
        {covers.map((cover) => {
          const ratio = settingsOf(cover)["coverRatio"] ?? "";
          const isHongguo = ratio === "7:10";
          return (
            <button
              key={cover.id}
              type="button"
              aria-label={`下载${isHongguo ? "红果7比10" : "抖音2比3"}封面`}
              className={btn}
              disabled={!cover.mediaUrl}
              onClick={() =>
                void cropCover(
                  cover.mediaUrl ?? "",
                  isHongguo ? 1050 : 960,
                  isHongguo ? 1500 : 1440,
                  `${run.title || "封面"}-${isHongguo ? "红果7x10" : "抖音2x3"}.jpg`,
                ).then(setNotice)
              }
            >
              {isHongguo ? "红果封面 7:10" : "抖音封面 2:3"}
            </button>
          );
        })}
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
          <li className="text-[var(--dim)]">托管生成大纲后自动预检未成年、军事、擦边、拜金、迷信、AI标识、规格与双封面。</li>
        ) : null}
      </ul>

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
    <div className="rounded-[var(--radius)] border border-[var(--border)] p-3">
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

async function cropCover(
  url: string,
  w: number,
  h: number,
  name: string,
): Promise<string> {
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const bmp = await createImageBitmap(blob);
    const scale = Math.max(w / bmp.width, h / bmp.height);
    const sw = w / scale;
    const sh = h / scale;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("浏览器不支持画布裁切");
    ctx.drawImage(bmp, (bmp.width - sw) / 2, (bmp.height - sh) / 2, sw, sh, 0, 0, w, h);
    const out = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.92),
    );
    if (!out) throw new Error("封面导出失败");
    return downloadBlob(out, name);
  } catch (e) {
    return `封面下载失败：${errText(e)}`;
  }
}

function ReviewCard({
  runId,
  node,
  assetNodes,
  busy,
  runAction,
  setNotice,
}: {
  runId: number;
  node: LazyNode;
  assetNodes: LazyNode[];
  busy: string;
  runAction: (label: string, fn: () => Promise<string>) => Promise<void>;
  setNotice: (s: string) => void;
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

  return (
    <div className="overflow-hidden rounded-[var(--radius)] border border-[var(--border)]">
      {node.mediaUrl ? (
        <img
          src={node.mediaUrl}
          alt={node.title}
          loading="lazy"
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
        <p className="text-sm font-semibold">{node.title}</p>
        <p className="mt-0.5 text-xs text-[var(--dim)]">
          {s["lazyRole"] === "asset"
            ? `资产${s["assetType"] ? ` · ${s["assetType"]}` : ""} · 跨集复用`
            : s["lazyRole"] === "cover"
              ? `封面 ${s["coverRatio"] ?? ""}`
              : `分镜 · ${s["shotSize"] ?? ""} · ${s["camera"] ?? ""}`}
          {" · "}
          {review === "approved" ? "已通过" : review === "rejected" ? "已驳回" : "待审核"}
        </p>
        {node.statusNote && node.mediaUrl ? (
          <p className="mt-1 text-xs text-[var(--dim)]">{node.statusNote}</p>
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
}

function ShotRow({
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
          aria-label={`镜${s["shot"] ?? ""}视频播放`}
          src={video.mediaUrl}
          controls
          playsInline
          className="mt-2 w-full max-w-[220px] rounded-[var(--radius)] border border-[var(--border)]"
        />
      ) : null}
      {audio?.mediaUrl ? (
        <audio aria-label={`镜${s["shot"] ?? ""}配音播放`} src={audio.mediaUrl} controls className="mt-2 w-full max-w-sm" />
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
}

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
      return node && node.status === "generating" ? 3000 : false;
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
                    `${imgStyle}，${imgPrompt.trim()}。提示词强度 ${imgStrength}。避免：${imgNegative}。画面无文字、无水印、无 logo。`,
                    {
                      aspect: "9:16",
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
            <img src={resultNode.mediaUrl} alt={resultNode.title || "生成图片"} className="mt-2 w-full max-w-sm rounded-[var(--radius)] border border-[var(--border)]" />
          ) : null}
          {resultNode?.mediaUrl && resultNode.kind === "video" ? (
            <video aria-label="单点视频结果播放" src={resultNode.mediaUrl} controls playsInline className="mt-2 w-full max-w-sm rounded-[var(--radius)] border border-[var(--border)]" />
          ) : null}
          {resultNode?.mediaUrl && resultNode.kind === "audio" ? (
            <audio aria-label="单点音频结果播放" src={resultNode.mediaUrl} controls className="mt-2 w-full max-w-sm" />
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
