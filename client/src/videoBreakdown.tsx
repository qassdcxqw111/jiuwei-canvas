/* 视频链接拆解模仿（2027-01-02）：粘贴抖音/B站/快手等视频
   链接或整段分享文案 → 公开解析 + 证据等级 A/B/C（拿不到
   如实标未拿到，不编造）→ AI 拆解 → 一对一模仿改写成原创
   （可编辑/复制）→ 落画布节点 / 存懒人草稿；历史可回看、
   删除、再次落画布。本页按需加载，首页不预拉数据。 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { STYLE_LIBRARY } from "../../server/src/styleLibrary";

const FIELDS = actionFields<typeof Actions>();

type RecordT = ApiResponse<typeof api, "jjVideoBreakdownGet">["record"];
type ParsedT = ApiResponse<typeof api, "jjVideoBreakdownParse">["parsed"];
type DataT = RecordT["data"];
type StyleName = (typeof STYLE_LIBRARY)[number]["name"] | "赛博";

const btn =
  "min-h-11 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-sm text-[var(--text)] disabled:opacity-50";
const btnPrimary =
  "min-h-12 rounded-[var(--radius)] bg-[var(--accent)] px-6 py-3 text-base font-bold text-[#10222a] disabled:opacity-50";
const cardCls =
  "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4";
const inputCls =
  "w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5 text-base text-[var(--text)]";
const labelCls = "block text-sm font-semibold text-[var(--text)]";

function evidenceBadge(level: string): string {
  if (level === "A") return "证据 A · 公开页拿到标题文案";
  if (level === "C") return "证据 C · 仅手填文本";
  return "证据 B · 仅链接元信息";
}

function rewritePlainText(data: DataT): string {
  const r = data.rewrite;
  return [
    `《${r.newTitle}》原创改写稿（画风：${data.style}，题材：${r.genre}）`,
    `新钩子：${r.newHook}`,
    "",
    "人物设定：",
    ...r.characters.map((c) => `- ${c.name}（${c.role}）：${c.look}；${c.traits}`),
    "",
    "分段脚本：",
    ...data.segments.map(
      (s, i) =>
        `第${i + 1}段（约${s.rewriteDurationSec}秒）场景：${s.rewriteScene}\n画面：${s.rewriteVisual}\n台词：${s.rewriteDialogue || "（无台词）"}\n卡点：${s.cardPoint}`,
    ),
    "",
    `合规自查：${r.complianceNote}`,
  ].join("\n");
}

export function VideoBreakdown({
  onBack,
  onOpenCanvas,
  onOpenLazy,
  initialProjectId = null,
}: {
  onBack: () => void;
  onOpenCanvas: (projectId: number) => void;
  onOpenLazy: () => void;
  /* 从画布工具栏进来时带当前项目，可直接落回当前画布。 */
  initialProjectId?: number | null;
}) {
  const queryClient = useQueryClient();
  const [input, setInput] = useState("");
  const [manualTitle, setManualTitle] = useState("");
  const [manualText, setManualText] = useState("");
  const [style, setStyle] = useState("3D国漫");
  const [targetGenre, setTargetGenre] = useState("");
  const [durationText, setDurationText] = useState("90");
  const [parsed, setParsed] = useState<ParsedT | null>(null);
  const [record, setRecord] = useState<RecordT | null>(null);
  const [draft, setDraft] = useState<DataT | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [landedProjectId, setLandedProjectId] = useState<number | null>(null);
  const [savedLazy, setSavedLazy] = useState(false);

  const history = useQuery({
    queryKey: ["jj-video-breakdown-list"],
    queryFn: () => api.jjVideoBreakdownList({}),
  });
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["jj-video-breakdown-list"] });
  };
  const fail = (prefix: string) => (e: unknown) => {
    setError(`${prefix}：${e instanceof Error ? e.message : String(e)}`);
  };
  const durationSec = Number.parseInt(durationText, 10);
  const durationOk =
    Number.isInteger(durationSec) && durationSec >= 15 && durationSec <= 300;

  const parseMut = useMutation({
    mutationFn: () =>
      api.jjVideoBreakdownParse({
        input: input.trim(),
        manualTitle: manualTitle.trim(),
        manualText: manualText.trim(),
      }),
    onMutate: () => { setError(""); setNotice(""); },
    onSuccess: (r) => {
      setParsed(r.parsed);
      setError("");
      setNotice(
        `解析完成：${evidenceBadge(r.parsed.evidenceLevel)}。${r.parsed.parseNote}`,
      );
    },
    onError: fail("解析失败"),
  });

  const analyzeMut = useMutation({
    mutationFn: () =>
      api.jjVideoBreakdownAnalyze({
        input: input.trim(),
        manualTitle: manualTitle.trim(),
        manualText: manualText.trim(),
        style: style as StyleName,
        targetGenre: targetGenre.trim(),
        durationSec: durationOk ? durationSec : 90,
      }),
    onMutate: () => { setError(""); setNotice(""); },
    onSuccess: (r) => {
      setRecord(r.record);
      setDraft(r.record.data);
      setParsed(r.record.data.parsed);
      setStyle(r.record.data.style);
      setLandedProjectId(null);
      setSavedLazy(false);
      setError("");
      setNotice(
        `拆解改写完成：《${r.record.data.rewrite.newTitle}》，${r.record.data.segments.length} 段一对一对应。${r.record.data.note}`,
      );
      invalidate();
    },
    onError: fail("拆解失败"),
  });

  const saveMut = useMutation({
    mutationFn: () => {
      if (!record || !draft) throw new Error("还没有可保存的拆解结果");
      return api.jjVideoBreakdownSave({
        id: record.id,
        style: draft.style as StyleName,
        breakdown: draft.breakdown,
        rewrite: draft.rewrite,
        segments: draft.segments,
      });
    },
    onMutate: () => setError(""),
    onSuccess: (r) => {
      setRecord(r.record);
      setDraft(r.record.data);
      setError("");
      setNotice("修改已保存，刷新不丢。");
      invalidate();
    },
    onError: fail("保存失败"),
  });

  const openMut = useMutation({
    mutationFn: (id: number) => api.jjVideoBreakdownGet({ id }),
    onMutate: () => setError(""),
    onSuccess: (r) => {
      setRecord(r.record);
      setDraft(r.record.data);
      setParsed(r.record.data.parsed);
      setStyle(r.record.data.style);
      setInput(r.record.data.parsed.url);
      setManualTitle(r.record.data.parsed.manualTitle);
      setManualText(r.record.data.parsed.manualText);
      setLandedProjectId(r.record.data.canvasProjectId);
      setSavedLazy(r.record.data.lazyRunId != null);
      setError("");
      setNotice(`已回看《${r.record.data.rewrite.newTitle}》的拆解记录。`);
    },
    onError: fail("回看失败"),
  });

  const deleteMut = useMutation({
    mutationFn: (id: number) => api.jjVideoBreakdownDelete({ id }),
    onMutate: () => setError(""),
    onSuccess: (_r, id) => {
      if (record?.id === id) {
        setRecord(null);
        setDraft(null);
      }
      setConfirmDeleteId(null);
      setError("");
      setNotice("这条拆解记录已删除（已落画布的节点与懒人草稿不受影响）。");
      invalidate();
    },
    onError: fail("删除失败"),
  });

  const toCanvasMut = useMutation({
    mutationFn: (v: { id: number; projectId: number | null }) =>
      api.jjVideoBreakdownToCanvas(v),
    onMutate: () => setError(""),
    onSuccess: (r) => {
      setLandedProjectId(r.projectId);
      setError("");
      setNotice(r.message);
      invalidate();
    },
    onError: fail("落画布失败"),
  });

  const toLazyMut = useMutation({
    mutationFn: (id: number) => api.jjVideoBreakdownToLazy({ id }),
    onMutate: () => setError(""),
    onSuccess: (r) => {
      setSavedLazy(true);
      setError("");
      setNotice(r.message);
      invalidate();
    },
    onError: fail("存懒人草稿失败"),
  });

  const busy =
    parseMut.isPending || analyzeMut.isPending || saveMut.isPending ||
    toCanvasMut.isPending || toLazyMut.isPending;

  const copyRewrite = async () => {
    if (!draft) return;
    const text = rewritePlainText(draft);
    try {
      await navigator.clipboard.writeText(text);
      setError("");
      setNotice("改写稿已复制，可粘贴到任何地方。");
    } catch {
      setError("复制被浏览器拦了：长按选中下方改写稿文字手动复制。");
    }
  };

  const patchDraft = (patch: Partial<DataT>) =>
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
  const patchSegment = (i: number, patch: Partial<DataT["segments"][number]>) =>
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            segments: prev.segments.map((s, j) =>
              j === i ? { ...s, ...patch } : s,
            ),
          }
        : prev,
    );

  return (
    <div className="min-h-dvh bg-[var(--bg)] text-[var(--text)]">
      <div className="mx-auto w-full max-w-3xl px-4 pb-20 pt-[calc(env(safe-area-inset-top,0px)+1.25rem)] sm:px-6">
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" aria-label="返回" className={btn} onClick={onBack}>
            ← 返回
          </button>
          <h1 className="text-2xl font-black sm:text-3xl">视频链接拆解模仿</h1>
        </div>
        <p className="mt-2 text-sm leading-6 text-[var(--dim)]">
          把抖音 / B站 / 快手等视频链接（或整段分享文案）丢进来，九尾自己解析、拆结构、
          一对一模仿改写成原创：段落与钩子位置对应，题材、人物、场景、台词全换新。
          只用公开方式解析，拿不到的如实标「未拿到」和证据等级，绝不编造原视频内容；
          全员成年、去军事化、默认 3D 国漫、不生成封面，出图仍先经你审核。
        </p>

        {error ? (
          <p role="alert" className="mt-4 rounded-[var(--radius)] border border-red-400/60 bg-[var(--surface)] px-4 py-3 text-sm leading-6 text-red-200">
            {error}
          </p>
        ) : null}
        {notice && !error ? (
          <p role="status" className="mt-4 rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)] px-4 py-3 text-sm leading-6">
            {notice}
          </p>
        ) : null}

        <section aria-label="粘贴视频链接" className={`${cardCls} mt-5`}>
          <label className={labelCls} htmlFor="vb-input">
            视频链接 / 整段分享文案
          </label>
          <textarea
            id="vb-input"
            aria-label="视频链接或整段分享文案"
            {...FIELDS.jjVideoBreakdownAnalyze.input}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            rows={3}
            placeholder="例：把抖音/B站/快手的分享文案整段粘贴到这里，会自动提取链接"
            className={`${inputCls} mt-1 leading-6`}
          />
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className={labelCls} htmlFor="vb-manual-title">
                手动补标题（可选兜底）
              </label>
              <input
                id="vb-manual-title"
                aria-label="手动补标题"
                {...FIELDS.jjVideoBreakdownAnalyze.manualTitle}
                value={manualTitle}
                onChange={(e) => setManualTitle(e.target.value)}
                placeholder="公开页拿不到时填这里"
                className={`${inputCls} mt-1`}
              />
            </div>
            <div>
              <label className={labelCls} htmlFor="vb-genre">
                改写换成什么题材（可选）
              </label>
              <input
                id="vb-genre"
                aria-label="改写目标题材"
                {...FIELDS.jjVideoBreakdownAnalyze.targetGenre}
                value={targetGenre}
                onChange={(e) => setTargetGenre(e.target.value)}
                placeholder="不填则 AI 换一个不同题材"
                className={`${inputCls} mt-1`}
              />
            </div>
          </div>
          <label className={`${labelCls} mt-3`} htmlFor="vb-manual-text">
            手动补文案 / 字幕（可选兜底，拆得更准）
          </label>
          <textarea
            id="vb-manual-text"
            aria-label="手动补文案或字幕"
            {...FIELDS.jjVideoBreakdownAnalyze.manualText}
            value={manualText}
            onChange={(e) => setManualText(e.target.value)}
            rows={4}
            placeholder="把原视频的简介、文案或字幕粘贴到这里。拆解只概括台词功能，改写台词全原创，不抄原文。"
            className={`${inputCls} mt-1 leading-6`}
          />
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className={labelCls} htmlFor="vb-style">改写画风（24 种可选）</label>
              <select
                id="vb-style"
                aria-label="改写画风"
                value={style}
                onChange={(e) => {
                  setStyle(e.target.value);
                  patchDraft({ style: e.target.value });
                }}
                className={`${inputCls} mt-1`}
              >
                {STYLE_LIBRARY.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}（{s.category}）
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="vb-duration">改写目标时长（秒）</label>
              <input
                id="vb-duration"
                aria-label="改写目标时长秒"
                inputMode="numeric"
                value={durationText}
                onChange={(e) => setDurationText(e.target.value)}
                className={`${inputCls} mt-1`}
              />
              {!durationOk ? (
                <p role="alert" className="mt-1 text-sm text-red-300">
                  时长填 15–300 秒的整数。
                </p>
              ) : null}
            </div>
          </div>
          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              aria-label="解析视频链接"
              className={`${btn} flex-1`}
              disabled={busy}
              onClick={() => parseMut.mutate()}
            >
              {parseMut.isPending ? "解析中…" : "先解析链接"}
            </button>
            <button
              type="button"
              aria-label="开始拆解并一对一模仿改写"
              className={`${btnPrimary} flex-[2]`}
              disabled={busy || !durationOk}
              onClick={() => analyzeMut.mutate()}
            >
              {analyzeMut.isPending ? "拆解改写中…（免费通道优先）" : "开始拆解模仿改写"}
            </button>
          </div>
          <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
            AI 通道：已配置的免费对话通道优先、自动切换，失败切九尾内置推理；不新增填 Key 的通道，付费通道不调用。
          </p>
        </section>

        {parsed ? (
          <section aria-label="解析结果与证据等级" className={`${cardCls} mt-4`}>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-bold">解析结果</h2>
              <span className="rounded-full border border-[var(--accent)] px-2.5 py-1 text-xs font-bold text-[var(--accent)]">
                {evidenceBadge(parsed.evidenceLevel)}
              </span>
              <span className="text-sm text-[var(--dim)]">
                {parsed.platform}
                {parsed.videoId ? ` · ID ${parsed.videoId}` : ""}
                {parsed.durationSec ? ` · 约 ${parsed.durationSec} 秒` : ""}
              </span>
            </div>
            <p className="mt-2 text-sm leading-6">{parsed.evidenceNote}</p>
            {parsed.url ? (
              <p className="mt-1 break-all text-sm">
                <a href={parsed.url} target="_blank" rel="noreferrer" className="text-[var(--accent)] underline">
                  {parsed.url}
                </a>
              </p>
            ) : null}
            <dl className="mt-3 space-y-2 text-sm leading-6">
              <div>
                <dt className="font-semibold">标题</dt>
                <dd>{parsed.fetchedTitle || parsed.manualTitle || "未拿到"}</dd>
              </div>
              <div>
                <dt className="font-semibold">文案 / 简介</dt>
                <dd className="whitespace-pre-wrap break-words">
                  {parsed.fetchedDesc || (parsed.manualText ? "（手填文案见上方输入框）" : "未拿到")}
                </dd>
              </div>
              <div>
                <dt className="font-semibold">章节</dt>
                <dd>{parsed.chapters.length ? parsed.chapters.join("；") : "未拿到"}</dd>
              </div>
              <div>
                <dt className="font-semibold">未拿到清单</dt>
                <dd>{parsed.missing.join("、")}</dd>
              </div>
            </dl>
            <p className="mt-2 text-sm leading-6 text-[var(--dim)]">{parsed.parseNote}</p>
          </section>
        ) : null}

        {record && draft ? (
          <>
            <section aria-label="AI拆解结构" className={`${cardCls} mt-4`}>
              <h2 className="text-lg font-bold">AI 拆解结构（可编辑）</h2>
              <p className="mt-1 text-xs text-[var(--dim)]">{draft.note}</p>
              {(
                [
                  ["hook", "开头钩子"],
                  ["rhythm", "节奏结构"],
                  ["styleGuess", "画风判断"],
                  ["dialogueFunction", "台词功能（只概括，不抄原文）"],
                  ["endingHook", "结尾留钩"],
                  ["confidenceNote", "证据与推测说明"],
                ] as const
              ).map(([key, label]) => (
                <div key={key} className="mt-3">
                  <label className={labelCls} htmlFor={`vb-b-${key}`}>{label}</label>
                  <textarea
                    id={`vb-b-${key}`}
                    aria-label={label}
                    value={draft.breakdown[key]}
                    onChange={(e) =>
                      patchDraft({
                        breakdown: { ...draft.breakdown, [key]: e.target.value },
                      })
                    }
                    rows={2}
                    className={`${inputCls} mt-1 leading-6`}
                  />
                </div>
              ))}
              <div className="mt-3">
                <label className={labelCls} htmlFor="vb-b-turning">卡点 / 转折点（一行一个）</label>
                <textarea
                  id="vb-b-turning"
                  aria-label="卡点转折点"
                  value={draft.breakdown.turningPoints.join("\n")}
                  onChange={(e) =>
                    patchDraft({
                      breakdown: {
                        ...draft.breakdown,
                        turningPoints: e.target.value.split("\n").filter(Boolean),
                      },
                    })
                  }
                  rows={3}
                  className={`${inputCls} mt-1 leading-6`}
                />
              </div>
            </section>

            <section aria-label="一对一模仿原创改写" className={`${cardCls} mt-4`}>
              <h2 className="text-lg font-bold">一对一模仿 · 原创改写（可编辑）</h2>
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className={labelCls} htmlFor="vb-new-title">新标题</label>
                  <input
                    id="vb-new-title"
                    aria-label="改写新标题"
                    value={draft.rewrite.newTitle}
                    onChange={(e) =>
                      patchDraft({ rewrite: { ...draft.rewrite, newTitle: e.target.value } })
                    }
                    className={`${inputCls} mt-1`}
                  />
                </div>
                <div>
                  <label className={labelCls} htmlFor="vb-new-genre">新题材</label>
                  <input
                    id="vb-new-genre"
                    aria-label="改写新题材"
                    value={draft.rewrite.genre}
                    onChange={(e) =>
                      patchDraft({ rewrite: { ...draft.rewrite, genre: e.target.value } })
                    }
                    className={`${inputCls} mt-1`}
                  />
                </div>
              </div>
              <div className="mt-3">
                <label className={labelCls} htmlFor="vb-new-hook">新钩子（前 3 秒）</label>
                <textarea
                  id="vb-new-hook"
                  aria-label="改写新钩子"
                  value={draft.rewrite.newHook}
                  onChange={(e) =>
                    patchDraft({ rewrite: { ...draft.rewrite, newHook: e.target.value } })
                  }
                  rows={2}
                  className={`${inputCls} mt-1 leading-6`}
                />
              </div>
              <h3 className="mt-4 font-bold">人物设定要点（全员成年）</h3>
              <ul className="mt-2 space-y-2 text-sm leading-6">
                {draft.rewrite.characters.map((c, i) => (
                  <li key={`${c.name}-${i}`} className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-2">
                    <strong>{c.name}</strong>（{c.role}）：{c.look}；{c.traits}
                  </li>
                ))}
              </ul>
              <p className="mt-3 text-sm leading-6 text-[var(--dim)]">
                合规自查：{draft.rewrite.complianceNote}
              </p>

              <h3 className="mt-5 font-bold">
                逐段对应（{draft.segments.length} 段，段落/占比/钩子位置一对一）
              </h3>
              <div className="mt-2 space-y-3">
                {draft.segments.map((s, i) => (
                  <article
                    key={i}
                    aria-label={`第${i + 1}段对应改写`}
                    className="rounded-[var(--radius)] border border-[var(--border)] p-3"
                  >
                    <p className="text-sm font-bold">
                      第{i + 1}段 {s.timeRange} · 占比约{s.durationShare}% · 改写约{s.rewriteDurationSec}秒
                    </p>
                    <label className={`${labelCls} mt-2`} htmlFor={`vb-seg-beat-${i}`}>
                      原段功能（拆解）
                    </label>
                    <textarea
                      id={`vb-seg-beat-${i}`}
                      aria-label={`第${i + 1}段原段功能`}
                      value={s.originalBeat}
                      onChange={(e) => patchSegment(i, { originalBeat: e.target.value })}
                      rows={2}
                      className={`${inputCls} mt-1 leading-6`}
                    />
                    <p className="mt-1 text-xs leading-5 text-[var(--dim)]">
                      原镜头：{s.originalShot || "未拿到"}；台词功能：{s.originalDialogueFunction || "未拿到"}；钩子/卡点位置：{s.hookPoint || "—"}
                    </p>
                    <label className={`${labelCls} mt-2`} htmlFor={`vb-seg-visual-${i}`}>
                      改写画面（新场景：{s.rewriteScene}）
                    </label>
                    <textarea
                      id={`vb-seg-visual-${i}`}
                      aria-label={`第${i + 1}段改写画面`}
                      value={s.rewriteVisual}
                      onChange={(e) => patchSegment(i, { rewriteVisual: e.target.value })}
                      rows={2}
                      className={`${inputCls} mt-1 leading-6`}
                    />
                    <label className={`${labelCls} mt-2`} htmlFor={`vb-seg-dialogue-${i}`}>
                      改写台词（全原创）
                    </label>
                    <textarea
                      id={`vb-seg-dialogue-${i}`}
                      aria-label={`第${i + 1}段改写台词`}
                      value={s.rewriteDialogue}
                      onChange={(e) => patchSegment(i, { rewriteDialogue: e.target.value })}
                      rows={2}
                      className={`${inputCls} mt-1 leading-6`}
                    />
                    <div className="mt-2 grid grid-cols-2 gap-3">
                      <div>
                        <label className={labelCls} htmlFor={`vb-seg-dur-${i}`}>本段秒数</label>
                        <input
                          id={`vb-seg-dur-${i}`}
                          aria-label={`第${i + 1}段秒数`}
                          inputMode="numeric"
                          value={String(s.rewriteDurationSec)}
                          onChange={(e) =>
                            patchSegment(i, {
                              rewriteDurationSec: Math.max(
                                1,
                                Math.min(120, Number.parseInt(e.target.value, 10) || 1),
                              ),
                            })
                          }
                          className={`${inputCls} mt-1`}
                        />
                      </div>
                      <div>
                        <label className={labelCls} htmlFor={`vb-seg-card-${i}`}>本段卡点</label>
                        <input
                          id={`vb-seg-card-${i}`}
                          aria-label={`第${i + 1}段卡点`}
                          value={s.cardPoint}
                          onChange={(e) => patchSegment(i, { cardPoint: e.target.value })}
                          className={`${inputCls} mt-1`}
                        />
                      </div>
                    </div>
                  </article>
                ))}
              </div>

              <div className="mt-4 flex flex-col gap-2">
                <button
                  type="button"
                  aria-label="保存拆解改写修改"
                  className={btn}
                  disabled={busy}
                  onClick={() => saveMut.mutate()}
                >
                  {saveMut.isPending ? "保存中…" : "保存修改"}
                </button>
                <button
                  type="button"
                  aria-label="一键复制改写稿"
                  className={btn}
                  disabled={busy}
                  onClick={() => void copyRewrite()}
                >
                  一键复制改写稿
                </button>
                {initialProjectId != null ? (
                  <button
                    type="button"
                    aria-label="落到当前画布项目"
                    className={btnPrimary}
                    disabled={busy}
                    onClick={() =>
                      toCanvasMut.mutate({ id: record.id, projectId: initialProjectId })
                    }
                  >
                    {toCanvasMut.isPending ? "落画布中…" : "落到当前画布项目"}
                  </button>
                ) : null}
                <button
                  type="button"
                  aria-label="落到画布新项目"
                  className={initialProjectId != null ? btn : btnPrimary}
                  disabled={busy}
                  onClick={() =>
                    toCanvasMut.mutate({ id: record.id, projectId: null })
                  }
                >
                  {toCanvasMut.isPending ? "落画布中…" : "一键落到画布（新项目）"}
                </button>
                {landedProjectId != null ? (
                  <button
                    type="button"
                    aria-label="打开已落地的画布项目"
                    className={btn}
                    onClick={() => onOpenCanvas(landedProjectId)}
                  >
                    打开画布看节点 →
                  </button>
                ) : null}
                <button
                  type="button"
                  aria-label="存为懒人草稿"
                  className={btn}
                  disabled={busy}
                  onClick={() => toLazyMut.mutate(record.id)}
                >
                  {toLazyMut.isPending ? "存草稿中…" : "一键存为懒人草稿"}
                </button>
                {savedLazy ? (
                  <button
                    type="button"
                    aria-label="去懒人模式继续一键生成"
                    className={btn}
                    onClick={onOpenLazy}
                  >
                    去懒人模式继续 →
                  </button>
                ) : null}
              </div>
              <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
                落画布只建脚本/分镜节点并连线展开，不自动出图；生成图片后先经你审核再批量/定版。
                存懒人草稿不自动托管、不生成封面。
              </p>
            </section>
          </>
        ) : null}

        <section aria-label="拆解历史记录" className={`${cardCls} mt-4`}>
          <h2 className="text-lg font-bold">历史记录</h2>
          {history.isPending ? (
            <p className="mt-2 text-sm text-[var(--dim)]">历史加载中…</p>
          ) : history.isError ? (
            <p role="alert" className="mt-2 text-sm text-red-300">
              历史加载失败：{history.error instanceof Error ? history.error.message : String(history.error)}
            </p>
          ) : (history.data?.records.length ?? 0) === 0 ? (
            <p className="mt-2 text-sm leading-6 text-[var(--dim)]">
              还没有拆解记录。粘贴一条视频链接，点「开始拆解模仿改写」，结果会存这里，刷新不丢。
            </p>
          ) : (
            <ul className="mt-3 space-y-2">
              {history.data?.records.map((r) => (
                <li
                  key={r.id}
                  className="rounded-[var(--radius)] border border-[var(--border)] px-3 py-3"
                >
                  <p className="font-semibold leading-6">《{r.title}》</p>
                  <p className="mt-0.5 break-words text-xs leading-5 text-[var(--dim)]">
                    {r.platform} · {evidenceBadge(r.evidenceLevel)} ·{" "}
                    {new Date(r.createdAt).toLocaleString("zh-CN", { hour12: false })}
                    {r.sourceTitle ? ` · 来源：${r.sourceTitle}` : ""}
                  </p>
                  {r.url ? (
                    <p className="break-all text-xs">
                      <a href={r.url} target="_blank" rel="noreferrer" className="text-[var(--accent)] underline">
                        {r.url}
                      </a>
                    </p>
                  ) : null}
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      type="button"
                      aria-label={`回看拆解记录 ${r.title}`}
                      className={btn}
                      disabled={busy}
                      onClick={() => openMut.mutate(r.id)}
                    >
                      回看
                    </button>
                    <button
                      type="button"
                      aria-label={`再次落画布 ${r.title}`}
                      className={btn}
                      disabled={busy}
                      onClick={() =>
                        toCanvasMut.mutate({ id: r.id, projectId: null })
                      }
                    >
                      再次落画布
                    </button>
                    {r.canvasProjectId != null ? (
                      <button
                        type="button"
                        aria-label={`打开画布项目 ${r.title}`}
                        className={btn}
                        onClick={() => onOpenCanvas(r.canvasProjectId as number)}
                      >
                        打开画布
                      </button>
                    ) : null}
                    {confirmDeleteId === r.id ? (
                      <button
                        type="button"
                        aria-label={`确认删除拆解记录 ${r.title}`}
                        className={btn}
                        disabled={busy}
                        onClick={() => deleteMut.mutate(r.id)}
                      >
                        确认删除
                      </button>
                    ) : (
                      <button
                        type="button"
                        aria-label={`删除拆解记录 ${r.title}`}
                        className={btn}
                        disabled={busy}
                        onClick={() => setConfirmDeleteId(r.id)}
                      >
                        删除
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
