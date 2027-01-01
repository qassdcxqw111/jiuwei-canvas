/* 电影级精品层 + 主动提问引导（2027-01-02）：
   AI 主动逐题提问串起世界观→小说→剧本→资产→分镜→预演→成片。
   精品可选、默认量产；面板按需加载（懒人页内），首页不拉数据；
   无常驻轮询，操作后手动失效查询。 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

const btn = "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm disabled:opacity-50";
const btnPrimary = "rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold disabled:opacity-50";
const inputCls = "w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)] outline-none";
const cardCls = "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4";

export interface InterviewAnswer {
  key: string; q: string; answer: string;
  source: "user" | "skip"; at: string;
}
interface Question {
  key: string; q: string; why: string;
  options: string[]; recommend: string; recommendWhy: string;
}
const QUESTIONS: Question[] = [
  { key: "story", q: "先说说：你想讲个什么故事？一句话就行，题材和主角大概是谁。", why: "这是全剧的地基，后面世界观、小说都从这句长。", options: ["武侠守护：成年匠人靠手艺与证据守护一方", "都市治愈：成年修复师在夜市修复旧物与人心", "悬疑旧物：靠证据拼真相、洗清误会"], recommend: "武侠守护：成年匠人靠手艺与证据守护一方", recommendWhy: "守护落点过审稳、钩子好做" },
  { key: "world-rule", q: "这个世界什么成立、什么不成立？比如「缆能卸兵器但不能伤人」这种一句话规则。", why: "规则能生成冲突；没规则，每集都在临时发明设定。", options: ["靠手艺/证据解决冲突，不能靠武力伤人", "有特殊能力，但每次用都有明确代价", "完全现实世界，只靠人物选择推进"], recommend: "靠手艺/证据解决冲突，不能靠武力伤人", recommendWhy: "合规稳，冲突靠证据翻案更耐看" },
  { key: "protagonist", q: "主角最想要什么、最怕什么？欲望和恐惧定了，台词才有魂。", why: "动机不明是长剧中段崩设定的主因，先定死。", options: ["想证明自己/洗清误会，怕连累身边人", "想守护重要的人和地方，怕自己来不及", "想找回失落的信物，怕真相伤人"], recommend: "想守护重要的人和地方，怕自己来不及", recommendWhy: "守护动机每集都能兑现小爽点" },
  { key: "conflict", q: "谁在拦主角？核心冲突和对手是谁、图什么？", why: "对手有诉求，冲突才不靠巧合。", options: ["对手图利益，用误会和证据压人", "对手是旧识，理念对立但不作恶", "没有坏人，冲突来自期限与自然/行业难题"], recommend: "对手图利益，用误会和证据压人", recommendWhy: "证据翻案的爽点最扎实" },
  { key: "style", q: "画风想要哪种？选了全剧统一，不逐镜跳。", why: "画风在世界观阶段就定，出图不抽卡。", options: ["3D国漫", "半写实精致厚涂", "悬疑冷峻电影感", "水墨国风", "写实真人感"], recommend: "3D国漫", recommendWhy: "免费通道适配最好、一致性最稳" },
  { key: "episodes", q: "做多少集、每集多长？", why: "集数决定小说分章和卡点位置。", options: ["12集 × 120秒", "24集 × 120秒", "40集 × 120秒", "24集 × 90秒"], recommend: "12集 × 120秒", recommendWhy: "先跑通一季，数据好再续" },
  { key: "paywall", q: "卡点集放哪？前3集立冲突、第4-8集强卡点是通行打法。", why: "卡点章在小说层就标死，不边写边忘。", options: ["第6集强卡点", "第8集强卡点", "第4集就上强卡点"], recommend: "第6集强卡点", recommendWhy: "前面攒够感情，卡点才疼" },
  { key: "tier", q: "精品还是量产？精品先建世界观+小说、预演门必过，慢但稳；量产直达剧本出图，快。", why: "门面集精品、中段量产也可以，底稿共享。", options: ["精品档", "量产档", "门面集精品+中段量产"], recommend: "精品档", recommendWhy: "你这次要的就是电影级精品路线" },
  { key: "budget", q: "预算/额度到什么程度？免费优先是铁律，付费我会先报价格等你点头。", why: "先说清，生成时不自作主张花钱。", options: ["全免费优先，付费一律先问我", "免费为主，关键镜可小额付费先报价", "只用 Muse 内置额度"], recommend: "全免费优先，付费一律先问我", recommendWhy: "免费通道够用，不烧钱" },
  { key: "ending", q: "结局往哪走？先定方向，伏笔才知道往哪收。", why: "结局方向定了，未回收伏笔有清单可查。", options: ["守护成功、误会洗清，温暖收束", "真相大白但留一个新钩子做下一季", "主角放下执念，关系升华"], recommend: "守护成功、误会洗清，温暖收束", recommendWhy: "守护落点与立意一致" },
];
const MASS_KEYS = ["story", "protagonist", "style", "episodes", "tier"];

export function InterviewWizard(props: {
  initialStory: string;
  tier: "mass" | "premium";
  onDone: (answers: InterviewAnswer[]) => void;
  onClose: () => void;
}) {
  const questions = useMemo(
    () => props.tier === "premium" ? QUESTIONS : QUESTIONS.filter((q) => MASS_KEYS.includes(q.key)),
    [props.tier],
  );
  const [answers, setAnswers] = useState<InterviewAnswer[]>(() => {
    try {
      const raw = window.localStorage.getItem("jiuwei.interviewDraft");
      const parsed = raw ? JSON.parse(raw) as InterviewAnswer[] : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  });
  const [idx, setIdx] = useState(() => {
    try {
      const raw = window.localStorage.getItem("jiuwei.interviewDraft");
      const parsed = raw ? JSON.parse(raw) as InterviewAnswer[] : [];
      return Math.min(Array.isArray(parsed) ? parsed.length : 0, questions.length);
    } catch { return 0; }
  });
  const [free, setFree] = useState("");
  const [showSummary, setShowSummary] = useState(false);
  useEffect(() => {
    try { window.localStorage.setItem("jiuwei.interviewDraft", JSON.stringify(answers)); } catch { /* 草稿存不上不挡答题 */ }
  }, [answers]);
  const q = questions[idx];
  const answerOf = (key: string) => answers.find((a) => a.key === key);
  const submit = (answer: string, source: "user" | "skip") => {
    if (!q || !answer.trim()) return;
    const next = [...answers.filter((a) => a.key !== q.key),
      { key: q.key, q: q.q, answer: answer.trim(), source, at: new Date().toISOString() }];
    /* 按题目顺序排，汇总卡好看 */
    next.sort((a, b) => questions.findIndex((x) => x.key === a.key) - questions.findIndex((x) => x.key === b.key));
    setAnswers(next);
    setFree("");
    if (idx + 1 >= questions.length) setShowSummary(true);
    else setIdx(idx + 1);
  };
  if (showSummary || idx >= questions.length) {
    return (
      <section aria-label="访谈决策汇总" className={`${cardCls} mt-3 border-[var(--accent)]`}>
        <h3 className="text-base font-bold">我问完了，这是咱们定的决策——你确认或改，确认后才开工</h3>
        <ul className="mt-2 space-y-1.5 text-sm leading-6">
          {questions.map((item, i) => {
            const a = answerOf(item.key);
            return (
              <li key={item.key} className="flex flex-wrap items-baseline gap-2">
                <span className="text-[var(--dim)]">{i + 1}. {item.q}</span>
                <strong>{a?.answer ?? "（未答）"}</strong>
                <span className="text-xs text-[var(--dim)]">{a?.source === "skip" ? "跳过·AI推荐" : "你定的"}</span>
                <button type="button" className={btn} aria-label={`改第${i + 1}题`}
                  onClick={() => { setShowSummary(false); setIdx(i); }}>改这题</button>
              </li>
            );
          })}
        </ul>
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" className={btnPrimary} aria-label="确认决策并开工"
            onClick={() => {
              try { window.localStorage.removeItem("jiuwei.interviewDraft"); } catch { /* ignore */ }
              props.onDone(answers);
            }}>
            确认，就按这个开工
          </button>
          <button type="button" className={btn} aria-label="退出访谈保存草稿" onClick={props.onClose}>
            先退出（草稿已保存，下次续答）
          </button>
        </div>
      </section>
    );
  }
  if (!q) return null;
  const existing = answerOf(q.key);
  return (
    <section aria-label="AI主动提问访谈" className={`${cardCls} mt-3 border-[var(--accent)]`}>
      <p className="text-xs text-[var(--dim)]">
        AI 主动提问 · 第 {idx + 1}/{questions.length} 题 · {props.tier === "premium" ? "精品完整访谈" : "量产精简访谈"}
      </p>
      <div className="mt-1 h-2 overflow-hidden rounded-full bg-[var(--bg)]" aria-label={`访谈进度${idx + 1}/${questions.length}`}>
        <div className="h-full bg-[var(--accent)] transition-all" style={{ width: `${((idx + 1) / questions.length) * 100}%` }} />
      </div>
      <h3 className="mt-3 text-lg font-bold leading-7">{q.q}</h3>
      <p className="mt-1 text-sm text-[var(--dim)]">为什么问：{q.why}</p>
      {existing ? <p className="mt-1 text-sm">你上次答的：<strong>{existing.answer}</strong>（可改）</p> : null}
      <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
        {q.options.map((opt) => (
          <button key={opt} type="button" aria-label={`选：${opt}`}
            className={`${btn} min-h-12 text-left ${existing?.answer === opt ? "border-[var(--accent)] font-bold" : ""}`}
            onClick={() => submit(opt, "user")}>
            {opt}{opt === q.recommend ? <span className="block text-xs text-[var(--accent)]">推荐：{q.recommendWhy}</span> : null}
          </button>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <input aria-label="自由输入你的答案" className={`${inputCls} min-w-52 flex-1`}
          placeholder={q.key === "story" && props.initialStory ? props.initialStory : "或者自己写一句…"}
          value={free} onChange={(e) => setFree(e.target.value)} />
        <button type="button" className={btnPrimary} aria-label="用我写的答案"
          disabled={!free.trim()} onClick={() => submit(free, "user")}>就这个</button>
        <button type="button" className={btn} aria-label="跳过用AI推荐"
          onClick={() => submit(q.key === "story" && props.initialStory.trim() ? props.initialStory.trim() : q.recommend, "skip")}>
          跳过，用 AI 推荐
        </button>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={btn} aria-label="返回上一题" disabled={idx === 0}
          onClick={() => setIdx(Math.max(0, idx - 1))}>← 上一题</button>
        <button type="button" className={btn} aria-label="退出访谈保存草稿" onClick={props.onClose}>
          中途退出（草稿保存，可续答）
        </button>
      </div>
    </section>
  );
}

type CineHome = ApiResponse<typeof api, "jjCineHome">;
type CineRecord = ApiResponse<typeof api, "jjCineRecords">["records"][number];
type CineKind = "cine_tier" | "cine_world" | "cine_chapter" | "cine_mapping"
  | "cine_ledger" | "cine_camera" | "cine_animatic"
  | "cine_episode_ledger" | "cine_interview";
/* 英文平台/网络报错统一映射成中文人话，绝不直出原文；
   中文业务报错（门禁/校验）保留原文。 */
function cineErrText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e ?? "");
  if (/could not confirm|deadline|timed out|timeout/i.test(m))
    return "这次没等到服务器确认，大纲和已生成内容都还在，点重试即可，不用重填。";
  if (/failed to fetch|network|load failed|connection|econn|socket/i.test(m))
    return "网络没连上，大纲和已生成内容都还在，检查网络后点重试。";
  if (/[\u4e00-\u9fff]/.test(m)) return m;
  return "暂时没成功，大纲和已生成内容都还在，点重试即可。";
}
const cineRetryDelay = (attempt: number) => Math.min(1000 * 2 ** attempt, 8000);
function dataOf<T extends Record<string, unknown>>(r: CineRecord | undefined): T {
  try {
    const v: unknown = JSON.parse(r?.dataJson || "{}");
    return (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as T;
  } catch { return {} as T; }
}
function settingsOf(settingsJson: string): Record<string, string> {
  try {
    const v: unknown = JSON.parse(settingsJson || "{}");
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>))
      if (typeof val === "string") out[k] = val;
    return out;
  } catch { return {}; }
}

const STAGES = ["世界观", "小说", "剧本", "资产", "分镜", "预演", "成片"];
const LEDGER_TYPES = [
  { key: "foreshadow", label: "伏笔" },
  { key: "timeline", label: "时间线" },
  { key: "relation", label: "人物关系" },
  { key: "prop", label: "道具状态" },
] as const;

export function CinematicPanel(props: {
  projectId: number;
  runId?: number;
  story: string;
  title: string;
  style: string;
  episodes: number;
  currentEpisode: number;
}) {
  const queryClient = useQueryClient();
  /* 轻量首屏 + 自动重试 + 保留上次成功数据：托管生成中节点在涨，
     精品区刷新/重试时不闪空、不丢大纲与已填表单；失败只在本区
     就地提示，不影响上方大纲与托管轮询。 */
  const home = useQuery({
    queryKey: ["jj-cine-home", props.projectId],
    queryFn: () => api.jjCineHome({ projectId: props.projectId }),
    staleTime: 15000,
    retry: 3,
    retryDelay: cineRetryDelay,
    /* 只保留同一项目的上次数据，切换项目不串显旧项目精品区 */
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[1] === props.projectId ? prev : undefined,
  });
  /* 记录全文分段加载：世界观/访谈首屏后拉（表单预填+决策卡），
     章节/台账/镜头卡/预演/单集台账展开对应区才拉该 kind。 */
  const [openedKinds, setOpenedKinds] = useState<CineKind[]>(["cine_world", "cine_interview"]);
  const needKind = (kind: CineKind) =>
    setOpenedKinds((prev) => (prev.includes(kind) ? prev : [...prev, kind]));
  useEffect(() => {
    if (home.data?.gates.worldFrozen && !home.data.gates.mappingConfirmed)
      needKind("cine_chapter");
  }, [home.data?.gates.worldFrozen, home.data?.gates.mappingConfirmed]);
  const recordsQuery = useQuery({
    queryKey: ["jj-cine-records", props.projectId, [...openedKinds].sort().join(",")],
    queryFn: () => api.jjCineRecords({ projectId: props.projectId, kinds: openedKinds }),
    enabled: !!home.data,
    staleTime: 15000,
    retry: 3,
    retryDelay: cineRetryDelay,
    /* 只保留同一项目的上次数据，切换项目不串显旧项目精品区 */
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[1] === props.projectId ? prev : undefined,
  });
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const act = async (label: string, fn: () => Promise<string>) => {
    setBusy(label); setNotice("");
    try {
      setNotice(await fn());
      await queryClient.invalidateQueries({ queryKey: ["jj-cine-home", props.projectId] });
      await queryClient.invalidateQueries({ queryKey: ["jj-cine-records", props.projectId] });
      await queryClient.invalidateQueries({ queryKey: ["jj-lazy-run"] });
    } catch (e) {
      setNotice(`${label}失败：${cineErrText(e)}`);
    } finally { setBusy(""); }
  };
  const data = home.data;
  const records = useMemo(() => recordsQuery.data?.records ?? [], [recordsQuery.data]);
  const byKind = (kind: string) => records.filter((r) => r.kind === kind);
  const world = byKind("cine_world").at(-1);
  const chapters = byKind("cine_chapter");
  const ledgers = byKind("cine_ledger");
  const cameras = byKind("cine_camera");
  const animatics = byKind("cine_animatic");
  const epLedger = byKind("cine_episode_ledger");
  const interview = byKind("cine_interview").at(-1);
  const answers = dataOf<{ answers?: InterviewAnswer[] }>(interview).answers ?? [];

  const [worldForm, setWorldForm] = useState({ rules: "", factions: "", forbidden: "", visual: "" });
  const worldLoaded = useRef(0);
  const worldDirty = useRef(false);
  useEffect(() => {
    if (world && worldLoaded.current !== world.id && !worldDirty.current) {
      worldLoaded.current = world.id;
      const w = dataOf<{ rules?: string; factions?: string; forbidden?: string; visual?: string }>(world);
      setWorldForm({ rules: w.rules ?? "", factions: w.factions ?? "", forbidden: w.forbidden ?? "", visual: w.visual ?? "" });
    }
  }, [world]);
  const [chapterForm, setChapterForm] = useState({ id: 0, chapter: "1", title: "", event: "", hook: "", body: "", episodeFrom: "1", episodeTo: "1", paywall: false });
  const [ledgerType, setLedgerType] = useState<string>("foreshadow");
  const [ledgerForm, setLedgerForm] = useState({ id: 0, title: "", detail: "", plantEpisode: "", payoffEpisode: "", method: "", status: "open" });
  const [extractText, setExtractText] = useState("");
  const [extractItems, setExtractItems] = useState<{ name: string; type: "character" | "scene" | "prop"; count: number; tier: string; desc: string; checked: boolean }[]>([]);
  const [cameraForm, setCameraForm] = useState({
    id: 0, name: "电影感镜头卡",
    sequence: "远景建立空间,中景交代关系,过肩反打,特写情绪,反应镜",
    lightVariants: "昼：自然光+标志色；夜：侧逆光+雾效；高潮：逆光剪影",
    cameraMotives: "推=逼近真相/情绪；拉=揭示处境；摇移=跟随信息",
    moodNodeId: "", moodNote: "",
  });
  const [animReport, setAnimReport] = useState<ApiResponse<typeof api, "jjCineAnimaticBuild">["report"] | null>(null);
  const [animIdx, setAnimIdx] = useState(0);
  const [animPlaying, setAnimPlaying] = useState(false);
  useEffect(() => {
    if (!animPlaying || !animReport) return;
    const shot = animReport.shots[animIdx];
    if (!shot) { setAnimPlaying(false); return; }
    const t = window.setTimeout(() => {
      if (animIdx + 1 >= animReport.shots.length) setAnimPlaying(false);
      else setAnimIdx(animIdx + 1);
    }, Math.min(shot.sec, 4) * 1000);
    return () => window.clearTimeout(t);
  }, [animPlaying, animIdx, animReport]);
  const [costForm, setCostForm] = useState({ episode: String(props.currentEpisode), channel: "生图", model: "", count: "1", yuan: "0", minutes: "0", note: "" });
  const [questions, setQuestions] = useState<ApiResponse<typeof api, "jjCineAskMissing">["questions"]>([]);
  const [rename, setRename] = useState<Record<number, string>>({});

  if (!data && (home.isLoading || home.isFetching))
    return (
      <section aria-label="精品流水线加载中" className="mt-4 rounded-[var(--radius)] border border-[var(--border)] p-4">
        <p className="text-sm text-[var(--dim)]">精品流水线加载中…大纲和托管进度在上方，不受影响。</p>
        <div className="mt-3 space-y-2" aria-hidden="true">
          <div className="h-3 w-2/3 animate-pulse rounded bg-[var(--surface)]" />
          <div className="h-3 w-1/2 animate-pulse rounded bg-[var(--surface)]" />
          <div className="h-3 w-3/5 animate-pulse rounded bg-[var(--surface)]" />
        </div>
      </section>
    );
  if (!data)
    return (
      <section aria-label="精品流水线" className="mt-4 rounded-[var(--radius)] border border-[var(--border)] p-4">
        <p className="text-sm leading-6">
          精品流水线暂时没加载出来。{cineErrText(home.error)}
        </p>
        <button type="button" className={`${btnPrimary} mt-3`} aria-label="重试加载精品流水线"
          disabled={home.isFetching}
          onClick={() => void home.refetch()}>
          {home.isFetching ? "重试中…" : "重试"}
        </button>
      </section>
    );

  const g = data.gates;
  const stageDone = [
    g.worldFrozen, g.mappingConfirmed,
    data.nodes.some((n) => settingsOf(n.settingsJson)["lazyRole"] === "script"),
    data.nodes.some((n) => settingsOf(n.settingsJson)["assetId"]),
    data.nodes.some((n) => settingsOf(n.settingsJson)["lazyRole"] === "shot-image"),
    g.animaticPassed,
    data.nodes.some((n) => settingsOf(n.settingsJson)["lazyRole"] === "final"),
  ];
  const assetNodes = data.nodes.filter((n) => settingsOf(n.settingsJson)["assetId"]);
  const shotNodes = data.nodes.filter((n) => settingsOf(n.settingsJson)["lazyRole"] === "shot-image");
  const saveRecord = async (kind: string, id: number, title: string, payload: Record<string, unknown>) => {
    const out = await api.jjCineSaveRecord({
      projectId: props.projectId,
      kind: kind as "cine_world",
      id, title, dataJson: JSON.stringify(payload),
    });
    return out.message;
  };

  return (
    <section aria-label="精品流水线" className="mt-4 rounded-[var(--radius)] border border-[var(--accent)] p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-bold">精品流水线 · AI 主动提问引导</h3>
        <span className="rounded-full border border-[var(--accent)] px-2.5 py-0.5 text-xs">
          {data.tier === "premium" ? `精品档 · 英雄镜配额 ${data.heroQuota}` : "量产档（默认）"}
        </span>
        {data.unrecovered > 0 ? (
          <span className="rounded-full bg-red-900 px-2.5 py-0.5 text-xs font-bold text-red-100">
            未回收伏笔 {data.unrecovered} 条
          </span>
        ) : null}
      </div>
      <ol className="mt-2 flex flex-wrap gap-x-2 gap-y-1 text-xs" aria-label="精品流水线阶段">
        {STAGES.map((s, i) => (
          <li key={s} className={stageDone[i] ? "font-bold text-[var(--accent)]" : "text-[var(--dim)]"}>
            {stageDone[i] ? "✓" : "○"} {s}{i < STAGES.length - 1 ? " →" : ""}
          </li>
        ))}
      </ol>
      <p className="mt-1 text-xs text-[var(--dim)]">
        门禁：世界观{g.worldFrozen ? "已冻结" : "未冻结"} · 章节 {g.chapterCount} · 映射{g.mappingConfirmed ? "已确认" : "未确认"} ·
        预演{g.animaticPassed ? "已通过" : g.animaticStatus === "none" ? "未拼" : "待通过"}。出图审核关照旧，封面不生成。
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className={data.tier === "premium" ? btnPrimary : btn} aria-label="切精品档"
          disabled={busy !== ""}
          onClick={() => void act("切精品档", async () => (await api.jjCineSetTier({ projectId: props.projectId, runId: props.runId ?? 0, tier: "premium", episode: 0 })).message)}>
          精品档
        </button>
        <button type="button" className={data.tier === "mass" ? btnPrimary : btn} aria-label="切量产档"
          disabled={busy !== ""}
          onClick={() => void act("切量产档", async () => (await api.jjCineSetTier({ projectId: props.projectId, runId: props.runId ?? 0, tier: "mass", episode: 0 })).message)}>
          量产档
        </button>
        <button type="button" className={btn} aria-label={`第${props.currentEpisode}集切精品档`}
          disabled={busy !== ""}
          onClick={() => void act("单集切档", async () => (await api.jjCineSetTier({ projectId: props.projectId, runId: props.runId ?? 0, tier: "premium", episode: props.currentEpisode })).message)}>
          仅第{props.currentEpisode}集精品
        </button>
        <button type="button" className={btn} aria-label="AI主动追问缺失信息"
          disabled={busy !== ""}
          onClick={() => void act("主动追问", async () => {
            const out = await api.jjCineAskMissing({ projectId: props.projectId });
            setQuestions(out.questions);
            return out.message;
          })}>
          AI 主动问我（缺什么问什么）
        </button>
      </div>
      {questions.length ? (
        <div className="mt-3 space-y-2" aria-label="主动追问问题">
          {questions.map((item) => (
            <div key={item.key} className="rounded-[var(--radius)] border border-[var(--border)] p-3 text-sm">
              <p><strong>[{item.stage}]</strong> {item.question}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {item.options.map((opt) => (
                  <button key={opt} type="button" className={btn} aria-label={`答：${opt}`}
                    disabled={busy !== ""}
                    onClick={() => void act("回答追问", async () => {
                      const next = [...answers.filter((a) => a.key !== item.key),
                        { key: item.key, q: item.question, answer: opt, source: "user" as const, at: new Date().toISOString() }];
                      const msg = await saveRecord("cine_interview", interview?.id ?? 0, "访谈决策卡", { answers: next });
                      setQuestions((prev) => prev.filter((x) => x.key !== item.key));
                      return `已记下「${opt}」，后续生成按这个走。${msg}`;
                    })}>
                    {opt}{opt === item.recommend ? "（推荐）" : ""}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {home.isError ? (
        <p role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-sm leading-6">
          精品流水线暂时没刷新出来，下面是上次加载的内容，大纲都还在。
          <button type="button" className={btn} aria-label="重试刷新精品流水线"
            disabled={home.isFetching} onClick={() => void home.refetch()}>
            {home.isFetching ? "重试中…" : "重试"}
          </button>
        </p>
      ) : null}
      {recordsQuery.isError ? (
        <p role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-sm leading-6">
          精品记录暂时没加载出来，已填内容都还在。
          <button type="button" className={btn} aria-label="重试加载精品记录"
            disabled={recordsQuery.isFetching} onClick={() => void recordsQuery.refetch()}>
            {recordsQuery.isFetching ? "重试中…" : "重试"}
          </button>
        </p>
      ) : null}
      {recordsQuery.isFetching && records.length === 0 ? (
        <p className="mt-2 text-sm text-[var(--dim)]">精品记录加载中…</p>
      ) : null}
      {notice ? <p role="status" className="mt-2 text-sm leading-6">{notice}</p> : null}

      {answers.length ? (
        <details className="mt-3">
          <summary className="cursor-pointer text-sm font-bold">决策卡（访谈答案 {answers.length} 条 · 改答案会提示牵连）</summary>
          <ul className="mt-2 space-y-1 text-sm leading-6">
            {answers.map((a) => (
              <li key={a.key}>{a.q} <strong>{a.answer}</strong>
                <span className="text-xs text-[var(--dim)]">（{a.source === "skip" ? "跳过·AI推荐" : "你定的"} · {a.at.slice(0, 10)}）</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <details className="mt-3" open={data.tier === "premium" && !g.worldFrozen} onToggle={(e) => { if (e.currentTarget.open) needKind("cine_world"); }}>
        <summary className="cursor-pointer text-sm font-bold">1. 世界观圣经卡{g.worldFrozen ? "（已冻结）" : "（未冻结——冻结前小说/剧本锁定）"}</summary>
        <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
          {([["rules", "世界规则（什么成立/不成立）"], ["factions", "势力与关系"], ["forbidden", "禁区表"], ["visual", "视觉世界（画风/主色/光影/标志符号）"]] as const).map(([k, label]) => (
            <label key={k} className="text-sm">{label}
              <textarea aria-label={label} className={`${inputCls} mt-1`} rows={3}
                value={worldForm[k]} onChange={(e) => { worldDirty.current = true; setWorldForm({ ...worldForm, [k]: e.target.value }); }} />
            </label>
          ))}
        </div>
        <p className="mt-2 text-sm text-[var(--dim)]">冻结前我先问你：规则、势力、禁区、视觉就这样定吗？改好再冻结，不替你瞎定。</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" className={btn} aria-label="AI生成世界观卡" disabled={busy !== ""}
            onClick={() => void act("生成世界观", async () => {
              const out = await api.jjCineGenerate({ projectId: props.projectId, what: "world", story: props.story, title: props.title, style: props.style, episodes: props.episodes });
              worldLoaded.current = 0;
              worldDirty.current = false;
              return out.message;
            })}>
            {busy === "生成世界观" ? "AI 生成中…" : "AI 生成世界观卡"}
          </button>
          <button type="button" className={btn} aria-label="保存世界观卡" disabled={busy !== ""}
            onClick={() => void act("保存世界观", async () =>
              saveRecord("cine_world", world?.id ?? 0, props.title || "世界观圣经",
                { ...worldForm, frozen: g.worldFrozen, nodeId: dataOf<{ nodeId?: number }>(world).nodeId ?? 0 }))}>
            保存世界观卡
          </button>
          <button type="button" className={btnPrimary} aria-label={g.worldFrozen ? "解冻世界观" : "冻结世界观"} disabled={busy !== ""}
            onClick={() => void act("世界观冻结门", async () =>
              (await api.jjCineFreezeWorld({ projectId: props.projectId, frozen: !g.worldFrozen })).message)}>
            {g.worldFrozen ? "解冻（改规则）" : "就这样，冻结世界观"}
          </button>
        </div>
      </details>

      <details className="mt-3" open={g.worldFrozen && !g.mappingConfirmed} onToggle={(e) => { if (e.currentTarget.open) needKind("cine_chapter"); }}>
        <summary className="cursor-pointer text-sm font-bold">2. 分章小说 + 章节↔集映射{g.mappingConfirmed ? "（已确认，剧本解锁）" : "（确认前剧本锁定）"}</summary>
        {chapters.length ? (
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-left text-sm" aria-label="章节集映射表">
              <thead><tr className="text-[var(--dim)]"><th className="py-1 pr-2">章</th><th className="pr-2">对应集</th><th className="pr-2">核心事件</th><th className="pr-2">章末钩子</th><th>操作</th></tr></thead>
              <tbody>
                {chapters.map((r) => {
                  const c = dataOf<{ chapter?: number; event?: string; hook?: string; episodeFrom?: number; episodeTo?: number; paywall?: boolean; body?: string }>(r);
                  return (
                    <tr key={r.id} className="border-t border-[var(--border)] align-top">
                      <td className="py-1.5 pr-2">第{c.chapter}章《{r.title}》{c.paywall ? <span className="ml-1 rounded bg-amber-900 px-1 text-xs text-amber-100">卡点章</span> : null}</td>
                      <td className="pr-2">第{c.episodeFrom}-{c.episodeTo}集</td>
                      <td className="pr-2">{c.event}</td>
                      <td className="pr-2">{c.hook}</td>
                      <td className="whitespace-nowrap">
                        <button type="button" className={btn} aria-label={`编辑第${c.chapter}章`}
                          onClick={() => setChapterForm({ id: r.id, chapter: String(c.chapter ?? 1), title: r.title, event: c.event ?? "", hook: c.hook ?? "", body: c.body ?? "", episodeFrom: String(c.episodeFrom ?? 1), episodeTo: String(c.episodeTo ?? 1), paywall: !!c.paywall })}>
                          编辑
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : <p className="mt-2 text-sm text-[var(--dim)]">还没有章节。世界观冻结后点 AI 生成分章，或手动加一章。</p>}
        <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <label className="text-sm">章号<input aria-label="章号" className={`${inputCls} mt-1`} value={chapterForm.chapter} onChange={(e) => setChapterForm({ ...chapterForm, chapter: e.target.value })} /></label>
          <label className="text-sm">章名<input {...FIELDS.jjCineSaveRecord.title} aria-label="章名" className={`${inputCls} mt-1`} value={chapterForm.title} onChange={(e) => setChapterForm({ ...chapterForm, title: e.target.value })} /></label>
          <label className="text-sm">起始集<input aria-label="起始集" className={`${inputCls} mt-1`} value={chapterForm.episodeFrom} onChange={(e) => setChapterForm({ ...chapterForm, episodeFrom: e.target.value })} /></label>
          <label className="text-sm">结束集<input aria-label="结束集" className={`${inputCls} mt-1`} value={chapterForm.episodeTo} onChange={(e) => setChapterForm({ ...chapterForm, episodeTo: e.target.value })} /></label>
        </div>
        <label className="mt-2 block text-sm">核心事件一句话<input aria-label="核心事件" className={`${inputCls} mt-1`} value={chapterForm.event} onChange={(e) => setChapterForm({ ...chapterForm, event: e.target.value })} /></label>
        <label className="mt-2 block text-sm">章末钩子<input aria-label="章末钩子" className={`${inputCls} mt-1`} value={chapterForm.hook} onChange={(e) => setChapterForm({ ...chapterForm, hook: e.target.value })} /></label>
        <label className="mt-2 block text-sm">小说段落<textarea aria-label="小说段落" className={`${inputCls} mt-1`} rows={3} value={chapterForm.body} onChange={(e) => setChapterForm({ ...chapterForm, body: e.target.value })} /></label>
        <label className="mt-2 flex items-center gap-2 text-sm">
          <input type="checkbox" aria-label="卡点章" checked={chapterForm.paywall} onChange={(e) => setChapterForm({ ...chapterForm, paywall: e.target.checked })} />
          卡点章
        </label>
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" className={btn} aria-label="AI生成分章小说" disabled={busy !== ""}
            onClick={() => void act("生成小说", async () =>
              (await api.jjCineGenerate({ projectId: props.projectId, what: "chapters", story: props.story, title: props.title, style: props.style, episodes: props.episodes })).message)}>
            {busy === "生成小说" ? "AI 分章中…" : "AI 生成分章小说"}
          </button>
          <button type="button" className={btn} aria-label="保存章节" disabled={busy !== "" || !chapterForm.title.trim()}
            onClick={() => void act("保存章节", async () => {
              const msg = await saveRecord("cine_chapter", chapterForm.id, chapterForm.title, {
                chapter: Number(chapterForm.chapter) || 1, event: chapterForm.event, hook: chapterForm.hook,
                body: chapterForm.body, episodeFrom: Number(chapterForm.episodeFrom) || 1,
                episodeTo: Number(chapterForm.episodeTo) || 1, paywall: chapterForm.paywall,
              });
              setChapterForm({ id: 0, chapter: String(chapters.length + 2), title: "", event: "", hook: "", body: "", episodeFrom: "1", episodeTo: "1", paywall: false });
              return msg;
            })}>
            保存章节
          </button>
          <button type="button" className={btnPrimary} aria-label={g.mappingConfirmed ? "撤回映射确认" : "确认章节集映射"} disabled={busy !== ""}
            onClick={() => void act("映射确认门", async () =>
              (await api.jjCineConfirmMapping({ projectId: props.projectId, confirmed: !g.mappingConfirmed })).message)}>
            {g.mappingConfirmed ? "撤回映射确认" : "映射就这样，确认解锁剧本"}
          </button>
        </div>
      </details>

      <details className="mt-3" onToggle={(e) => { if (e.currentTarget.open) needKind("cine_ledger"); }}>
        <summary className="cursor-pointer text-sm font-bold">
          3. 连续性台账（伏笔/时间线/关系/道具{data.unrecovered ? ` · 未回收伏笔 ${data.unrecovered} 条` : ""}）
        </summary>
        <div className="mt-2 flex flex-wrap gap-2" role="tablist" aria-label="台账类型">
          {LEDGER_TYPES.map((t) => (
            <button key={t.key} type="button" role="tab" aria-selected={ledgerType === t.key}
              aria-label={`${t.label}台账`} className={ledgerType === t.key ? btnPrimary : btn}
              onClick={() => setLedgerType(t.key)}>
              {t.label}（{ledgers.filter((r) => dataOf<{ ledgerType?: string }>(r).ledgerType === t.key).length}）
            </button>
          ))}
        </div>
        <ul className="mt-2 space-y-1.5 text-sm leading-6">
          {ledgers.filter((r) => dataOf<{ ledgerType?: string }>(r).ledgerType === ledgerType).map((r) => {
            const c = dataOf<{ detail?: string; plantEpisode?: number; payoffEpisode?: number; method?: string; status?: string }>(r);
            return (
              <li key={r.id} className="flex flex-wrap items-baseline gap-2 border-t border-[var(--border)] pt-1.5">
                <strong>{r.title}</strong>
                {ledgerType === "foreshadow" ? (
                  <span aria-label={`埋点回收对照 ${r.title}`}>
                    埋·第{c.plantEpisode ?? "?"}集 <span aria-hidden="true">———▶</span> 收·第{c.payoffEpisode ?? "?"}集
                    {c.method ? `（${c.method}）` : ""}
                    <span className={c.status === "done" ? "text-[var(--accent)]" : "font-bold text-red-300"}>
                      {c.status === "done" ? " 已回收" : " 未回收"}
                    </span>
                  </span>
                ) : <span>{c.detail} {c.plantEpisode ? `· 第${c.plantEpisode}集起` : ""}{c.payoffEpisode ? ` → 第${c.payoffEpisode}集` : ""}</span>}
                <button type="button" className={btn} aria-label={`编辑台账 ${r.title}`}
                  onClick={() => setLedgerForm({ id: r.id, title: r.title, detail: c.detail ?? "", plantEpisode: String(c.plantEpisode ?? ""), payoffEpisode: String(c.payoffEpisode ?? ""), method: c.method ?? "", status: c.status ?? "open" })}>
                  编辑
                </button>
                <button type="button" className={btn} aria-label={`删除台账 ${r.title}`} disabled={busy !== ""}
                  onClick={() => void act("删除台账", async () => {
                    const out = await api.jjCineDeleteRecord({ projectId: props.projectId, id: r.id });
                    return out.affectedEpisodes.length ? `已删。牵连集：第 ${out.affectedEpisodes.join("、")} 集，请回查。` : "已删。";
                  })}>
                  删除
                </button>
              </li>
            );
          })}
          {ledgers.filter((r) => dataOf<{ ledgerType?: string }>(r).ledgerType === ledgerType).length === 0
            ? <li className="text-[var(--dim)]">这一类台账还是空的，在下面加一条。</li> : null}
        </ul>
        <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
          <label className="text-sm">名称<input {...FIELDS.jjCineSaveRecord.title} aria-label="台账名称" className={`${inputCls} mt-1`} value={ledgerForm.title} onChange={(e) => setLedgerForm({ ...ledgerForm, title: e.target.value })} /></label>
          <label className="text-sm">埋点/起始集<input aria-label="埋点集" className={`${inputCls} mt-1`} value={ledgerForm.plantEpisode} onChange={(e) => setLedgerForm({ ...ledgerForm, plantEpisode: e.target.value })} /></label>
          <label className="text-sm">回收/结束集<input aria-label="回收集" className={`${inputCls} mt-1`} value={ledgerForm.payoffEpisode} onChange={(e) => setLedgerForm({ ...ledgerForm, payoffEpisode: e.target.value })} /></label>
          <label className="text-sm">回收方式/变化<input aria-label="回收方式" className={`${inputCls} mt-1`} value={ledgerForm.method} onChange={(e) => setLedgerForm({ ...ledgerForm, method: e.target.value })} /></label>
          <label className="text-sm">状态
            <select aria-label="台账状态" className={`${inputCls} mt-1`} value={ledgerForm.status} onChange={(e) => setLedgerForm({ ...ledgerForm, status: e.target.value })}>
              <option value="open">未回收/进行中</option>
              <option value="done">已回收/已定</option>
            </select>
          </label>
        </div>
        <label className="mt-2 block text-sm">详情<input aria-label="台账详情" className={`${inputCls} mt-1`} value={ledgerForm.detail} onChange={(e) => setLedgerForm({ ...ledgerForm, detail: e.target.value })} /></label>
        <button type="button" className={`${btnPrimary} mt-2`} aria-label="保存台账" disabled={busy !== "" || !ledgerForm.title.trim()}
          onClick={() => void act("保存台账", async () => {
            const msg = await saveRecord("cine_ledger", ledgerForm.id, ledgerForm.title, {
              ledgerType, detail: ledgerForm.detail, method: ledgerForm.method, status: ledgerForm.status,
              plantEpisode: Number(ledgerForm.plantEpisode) || 0,
              payoffEpisode: Number(ledgerForm.payoffEpisode) || 0,
            });
            setLedgerForm({ id: 0, title: "", detail: "", plantEpisode: "", payoffEpisode: "", method: "", status: "open" });
            return msg;
          })}>
          保存台账（改动会提示牵连集）
        </button>
      </details>

      <details className="mt-3">
        <summary className="cursor-pointer text-sm font-bold">4. 剧本资产自动提取 + ID 挂接（资产节点 {assetNodes.length} · 分镜 {shotNodes.length}）</summary>
        <label className="mt-2 block text-sm">补充剧本文本（可选，和项目剧本/小说一起扫描）
          <textarea {...FIELDS.jjCineExtractAssets.extraText} aria-label="补充剧本文本" className={`${inputCls} mt-1`} rows={3} value={extractText}
            placeholder={"角色：林澈、苏青鸾\n场景：老桥、夜市\n道具：断剑、九尾灯\n林澈：桥在，路就在。"}
            onChange={(e) => setExtractText(e.target.value)} />
        </label>
        <button type="button" className={`${btn} mt-2`} aria-label="扫描提取资产清单" disabled={busy !== ""}
          onClick={() => void act("资产提取", async () => {
            const out = await api.jjCineExtractAssets({ projectId: props.projectId, extraText: extractText });
            setExtractItems(out.items.map((i) => ({ ...i, checked: true })));
            return out.message;
          })}>
          扫描提取清单（先看再建）
        </button>
        {extractItems.length ? (
          <div className="mt-2">
            <ul className="space-y-1 text-sm leading-6">
              {extractItems.map((item, i) => (
                <li key={`${item.type}-${item.name}`} className="flex flex-wrap items-center gap-2">
                  <input type="checkbox" aria-label={`勾选资产 ${item.name}`} checked={item.checked}
                    onChange={(e) => setExtractItems(extractItems.map((x, j) => j === i ? { ...x, checked: e.target.checked } : x))} />
                  <strong>{item.name}</strong>
                  <span className="text-[var(--dim)]">{item.type === "character" ? "角色" : item.type === "scene" ? "场景" : "道具"} · 出场 {item.count} 次 · {item.tier}</span>
                </li>
              ))}
            </ul>
            <button type="button" className={`${btnPrimary} mt-2`} aria-label="一键建资产节点并挂接分镜" disabled={busy !== ""}
              onClick={() => void act("建资产节点", async () => {
                const picked = extractItems.filter((i) => i.checked);
                if (!picked.length) return "先勾选要建的资产。";
                return (await api.jjCineBuildAssets({
                  projectId: props.projectId,
                  items: picked.map(({ name, type, tier, desc }) => ({ name, type, tier, desc })),
                })).message;
              })}>
              一键建资产节点 + 分镜 ID 挂接（不自动生图）
            </button>
          </div>
        ) : null}
        {assetNodes.length ? (
          <ul className="mt-2 space-y-1.5 text-sm leading-6" aria-label="资产节点清单">
            {assetNodes.map((n) => {
              const st = settingsOf(n.settingsJson);
              return (
                <li key={n.id} className="flex flex-wrap items-center gap-2">
                  <strong>{n.title}</strong>
                  <span className="text-xs text-[var(--dim)]">{st["assetId"]} · {st["assetTier"]} · 审核{st["reviewStatus"] === "approved" ? "已通过" : "待审核"}</span>
                  <input aria-label={`改资产名 ${n.title}`} className="w-36 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-sm"
                    placeholder="改名（不断链）" value={rename[n.id] ?? ""}
                    onChange={(e) => setRename({ ...rename, [n.id]: e.target.value })} />
                  <button type="button" className={btn} aria-label={`保存资产改名 ${n.title}`} disabled={busy !== "" || !(rename[n.id] ?? "").trim()}
                    onClick={() => void act("资产改名", async () => {
                      await api.jjUpdateNode({ id: n.id, title: (rename[n.id] ?? "").trim() });
                      return `已改名为「${(rename[n.id] ?? "").trim()}」，分镜挂接认 ${st["assetId"]} 不断链。`;
                    })}>
                    改名
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}
      </details>

      <details className="mt-3" onToggle={(e) => { if (e.currentTarget.open) needKind("cine_animatic"); }}>
        <summary className="cursor-pointer text-sm font-bold">5. 预演粗剪门 animatic{g.animaticPassed ? "（已通过）" : "（精品档未通过不批量出图）"}</summary>
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" className={btn} aria-label="拼预演粗剪" disabled={busy !== ""}
            onClick={() => void act("拼预演", async () => {
              const out = await api.jjCineAnimaticBuild({ projectId: props.projectId, episode: props.currentEpisode });
              setAnimReport(out.report); setAnimIdx(0);
              return out.message;
            })}>
            拼第{props.currentEpisode}集预演粗剪
          </button>
          <button type="button" className={btnPrimary} aria-label="预演通过" disabled={busy !== ""}
            onClick={() => void act("预演门", async () =>
              (await api.jjCineAnimaticPass({ projectId: props.projectId, episode: props.currentEpisode, pass: true, skip: false })).message)}>
            预演通过，解锁批量出图
          </button>
          <button type="button" className={btn} aria-label="预演未通过" disabled={busy !== ""}
            onClick={() => void act("预演门", async () =>
              (await api.jjCineAnimaticPass({ projectId: props.projectId, episode: props.currentEpisode, pass: false, skip: false })).message)}>
            没通过，先改分镜
          </button>
          {data.tier === "mass" ? (
            <button type="button" className={btn} aria-label="量产档跳过预演" disabled={busy !== ""}
              onClick={() => void act("预演门", async () =>
                (await api.jjCineAnimaticPass({ projectId: props.projectId, episode: props.currentEpisode, pass: false, skip: true })).message)}>
              量产档跳过预演
            </button>
          ) : null}
        </div>
        {animReport ? (
          <div className="mt-3" aria-label="预演节奏报告">
            <p className="text-sm leading-6">
              节奏报告：总时长 {animReport.totalSec} 秒 · {animReport.shotCount} 镜 · 台词 {animReport.dialogueChars} 字
              （{animReport.densityPerMin} 字/分钟）· 钩子在开场 · 集末悬念约第 {animReport.cliffAtSec} 秒 ·
              临时配音覆盖 {animReport.voiceCovered}/{animReport.shotCount} 镜
            </p>
            {animReport.issues.length ? (
              <ul className="mt-1 list-disc pl-5 text-sm text-amber-200">
                {animReport.issues.map((x) => <li key={x}>{x}</li>)}
              </ul>
            ) : <p className="mt-1 text-sm text-[var(--accent)]">节奏检查无明显问题。</p>}
            <div className="mt-2 rounded-[var(--radius)] border border-[var(--border)] p-3">
              {animReport.shots[animIdx]?.mediaUrl ? (
                <img src={animReport.shots[animIdx]?.mediaUrl ?? ""} alt={`预演镜${animIdx + 1}`}
                  className="mx-auto max-h-72 rounded object-contain" />
              ) : (
                <div className="flex h-40 items-center justify-center rounded bg-[var(--bg)] text-sm text-[var(--dim)]">
                  占位图 · 镜{animIdx + 1}（分镜图未生成，按字幕计时）
                </div>
              )}
              <p className="mt-2 text-center text-sm">
                镜{animIdx + 1}/{animReport.shots.length} · {animReport.shots[animIdx]?.sec}秒 · {animReport.shots[animIdx]?.title}
              </p>
              <p className="text-center text-base font-semibold">{animReport.shots[animIdx]?.dialogue || "（无台词）"}</p>
              <div className="mt-2 flex justify-center gap-2">
                <button type="button" className={btn} aria-label="播放预演粗剪"
                  onClick={() => { setAnimIdx(0); setAnimPlaying(true); }}>
                  {animPlaying ? "播放中…" : "▶ 播放粗剪（字幕计时）"}
                </button>
                <button type="button" className={btn} aria-label="预演下一镜"
                  onClick={() => setAnimIdx(Math.min(animIdx + 1, animReport.shots.length - 1))}>下一镜</button>
              </div>
            </div>
            <ol className="mt-2 space-y-0.5 text-xs text-[var(--dim)]">
              {animReport.shots.map((s, i) => (
                <li key={s.nodeId}>镜{i + 1} {s.sec}秒 · {s.title}{s.dialogue ? `｜${s.dialogue}` : ""}</li>
              ))}
            </ol>
          </div>
        ) : Math.max(animatics.length, data.recordIndex.filter((r) => r.kind === "cine_animatic").length) ? (
          <p className="mt-2 text-sm text-[var(--dim)]">
            已有预演记录 {Math.max(animatics.length, data.recordIndex.filter((r) => r.kind === "cine_animatic").length)} 版，最新状态：{g.animaticStatus}。重新拼一版可看节奏报告。
          </p>
        ) : null}
      </details>

      <details className="mt-3" onToggle={(e) => { if (e.currentTarget.open) needKind("cine_camera"); }}>
        <summary className="cursor-pointer text-sm font-bold">6. 电影感镜头卡（景别序列/光影变体/运镜动机/氛围基准图）</summary>
        {cameras.length ? (
          <ul className="mt-2 space-y-1 text-sm leading-6">
            {cameras.map((r) => {
              const c = dataOf<{ sequence?: string[]; moodNodeId?: number }>(r);
              return <li key={r.id}><strong>{r.title}</strong>：{(c.sequence ?? []).join(" → ")}{c.moodNodeId ? ` · 氛围基准图节点${c.moodNodeId}` : ""}</li>;
            })}
          </ul>
        ) : null}
        <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="text-sm">卡名<input {...FIELDS.jjCineSaveRecord.title} aria-label="镜头卡名" className={`${inputCls} mt-1`} value={cameraForm.name} onChange={(e) => setCameraForm({ ...cameraForm, name: e.target.value })} /></label>
          <label className="text-sm">景别序列（逗号分隔）<input aria-label="景别序列" className={`${inputCls} mt-1`} value={cameraForm.sequence} onChange={(e) => setCameraForm({ ...cameraForm, sequence: e.target.value })} /></label>
          <label className="text-sm">光影变体<input aria-label="光影变体" className={`${inputCls} mt-1`} value={cameraForm.lightVariants} onChange={(e) => setCameraForm({ ...cameraForm, lightVariants: e.target.value })} /></label>
          <label className="text-sm">运镜动机词表<input aria-label="运镜动机" className={`${inputCls} mt-1`} value={cameraForm.cameraMotives} onChange={(e) => setCameraForm({ ...cameraForm, cameraMotives: e.target.value })} /></label>
          <label className="text-sm">氛围基准图槽位（选常驻场景图节点）
            <select aria-label="氛围基准图节点" className={`${inputCls} mt-1`} value={cameraForm.moodNodeId}
              onChange={(e) => setCameraForm({ ...cameraForm, moodNodeId: e.target.value })}>
              <option value="">未选</option>
              {data.nodes.filter((n) => n.kind === "image").slice(0, 60).map((n) => (
                <option key={n.id} value={n.id}>节点{n.id} · {n.title}</option>
              ))}
            </select>
          </label>
          <label className="text-sm">氛围说明（色调/光影/雾效）<input aria-label="氛围说明" className={`${inputCls} mt-1`} value={cameraForm.moodNote} onChange={(e) => setCameraForm({ ...cameraForm, moodNote: e.target.value })} /></label>
        </div>
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" className={btn} aria-label="保存镜头卡" disabled={busy !== "" || !cameraForm.name.trim()}
            onClick={() => void act("保存镜头卡", async () => {
              const msg = await saveRecord("cine_camera", cameraForm.id, cameraForm.name, {
                sequence: cameraForm.sequence.split(/[,，]/).map((x) => x.trim()).filter(Boolean),
                lightVariants: cameraForm.lightVariants.split(/[；;]/).map((x) => x.trim()).filter(Boolean),
                cameraMotives: cameraForm.cameraMotives.split(/[；;]/).map((x) => x.trim()).filter(Boolean),
                moodNodeId: Number(cameraForm.moodNodeId) || 0, moodNote: cameraForm.moodNote,
              });
              return `${msg} 镜头卡已落画布文本节点，可套用到分镜。`;
            })}>
            保存镜头卡
          </button>
          <button type="button" className={btnPrimary} aria-label="套用镜头卡到全部分镜" disabled={busy !== "" || cameras.length === 0 || shotNodes.length === 0}
            onClick={() => void act("套用镜头卡", async () => {
              const card = cameras.at(-1);
              if (!card) return "先保存一张镜头卡。";
              const out = await api.jjCineApplyCamera({
                projectId: props.projectId, cardId: card.id,
                nodeIds: shotNodes.map((n) => n.id),
              });
              return out.warnings.length ? `${out.message} 校验：${out.warnings.join("；")}` : out.message;
            })}>
            套用到全部分镜（{shotNodes.length} 镜）
          </button>
        </div>
      </details>

      <details className="mt-3" onToggle={(e) => { if (e.currentTarget.open) needKind("cine_episode_ledger"); }}>
        <summary className="cursor-pointer text-sm font-bold">7. 单集额度/工时台账（只记真实发生，无数据显空）</summary>
        {data.batchSummary.length ? (
          <p className="mt-2 text-sm leading-6">
            批量队列真实汇总：{data.batchSummary.map((b) => `${b.kind} ${b.done}/${b.count} 完成，预计 ¥${b.estYuan.toFixed(2)}`).join("；")}
          </p>
        ) : <p className="mt-2 text-sm text-[var(--dim)]">批量队列暂无记录。</p>}
        {epLedger.length ? (
          <ul className="mt-1 space-y-1 text-sm leading-6">
            {epLedger.map((r) => {
              const c = dataOf<{ episode?: number; channel?: string; model?: string; count?: number; yuan?: number; minutes?: number; note?: string }>(r);
              return <li key={r.id}>第{c.episode}集 · {c.channel} {c.model} · {c.count} 次 · ¥{c.yuan} · 工时 {c.minutes} 分钟{c.note ? ` · ${c.note}` : ""}</li>;
            })}
          </ul>
        ) : <p className="mt-1 text-sm text-[var(--dim)]">单集台账还是空的——生成真实发生后在下面记一笔，不编造。</p>}
        {epLedger.length ? (
          <p className="mt-1 text-sm font-semibold">
            汇总：{epLedger.reduce((s, r) => s + (dataOf<{ count?: number }>(r).count ?? 0), 0)} 次 ·
            ¥{epLedger.reduce((s, r) => s + (dataOf<{ yuan?: number }>(r).yuan ?? 0), 0).toFixed(2)} ·
            工时 {epLedger.reduce((s, r) => s + (dataOf<{ minutes?: number }>(r).minutes ?? 0), 0)} 分钟
          </p>
        ) : null}
        <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <label className="text-sm">集<input aria-label="台账集数" className={`${inputCls} mt-1`} value={costForm.episode} onChange={(e) => setCostForm({ ...costForm, episode: e.target.value })} /></label>
          <label className="text-sm">通道
            <select aria-label="台账通道" className={`${inputCls} mt-1`} value={costForm.channel} onChange={(e) => setCostForm({ ...costForm, channel: e.target.value })}>
              <option>生图</option><option>生视频</option><option>配音</option><option>对话</option>
            </select>
          </label>
          <label className="text-sm">模型<input aria-label="台账模型" className={`${inputCls} mt-1`} value={costForm.model} onChange={(e) => setCostForm({ ...costForm, model: e.target.value })} /></label>
          <label className="text-sm">次数<input aria-label="台账次数" className={`${inputCls} mt-1`} value={costForm.count} onChange={(e) => setCostForm({ ...costForm, count: e.target.value })} /></label>
          <label className="text-sm">费用¥<input aria-label="台账费用" className={`${inputCls} mt-1`} value={costForm.yuan} onChange={(e) => setCostForm({ ...costForm, yuan: e.target.value })} /></label>
          <label className="text-sm">工时分钟<input aria-label="台账工时" className={`${inputCls} mt-1`} value={costForm.minutes} onChange={(e) => setCostForm({ ...costForm, minutes: e.target.value })} /></label>
          <label className="text-sm">备注<input aria-label="台账备注" className={`${inputCls} mt-1`} value={costForm.note} onChange={(e) => setCostForm({ ...costForm, note: e.target.value })} /></label>
        </div>
        <button type="button" className={`${btnPrimary} mt-2`} aria-label="记一笔单集台账" disabled={busy !== ""}
          onClick={() => void act("记台账", async () =>
            saveRecord("cine_episode_ledger", 0, `第${costForm.episode}集·${costForm.channel}`, {
              episode: Number(costForm.episode) || 1, channel: costForm.channel, model: costForm.model,
              count: Number(costForm.count) || 0, yuan: Number(costForm.yuan) || 0,
              minutes: Number(costForm.minutes) || 0, note: costForm.note,
            }))}>
          记一笔
        </button>
      </details>
    </section>
  );
}
