/* 提示词优化器（2027-01-01）：学习开源 prompt-optimizer 的
   功能逻辑（AGPL-3.0，只学逻辑、自研实现，不抄代码）。
   原始想法→结构化专业提示词，显示补了什么，可多轮迭代、
   回退版本、原版/优化版同模型评分对比、存提示词库（花园）。 */
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

const CATEGORIES = ["漫剧剧本", "分镜生图", "图生视频", "配音台词", "封面文案", "通用写作", "代码"] as const;
type Category = (typeof CATEGORIES)[number];

const btn = "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-sm text-[var(--text)] disabled:opacity-50";
const btnPrimary = "rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2 text-sm font-semibold disabled:opacity-50";
const inputCls = "w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text)]";

export function PromptOptimizerPanel({
  initialText = "",
  initialCategory = "通用写作",
  onUse,
  onClose,
}: {
  initialText?: string;
  initialCategory?: Category;
  onUse?: (optimized: string) => void;
  onClose?: () => void;
}) {
  const queryClient = useQueryClient();
  const [text, setText] = useState(initialText);
  const [category, setCategory] = useState<Category>(initialCategory);
  const [mode, setMode] = useState<"system" | "user">("user");
  const [instruction, setInstruction] = useState("");
  const [versions, setVersions] = useState<string[]>([]);
  const [changes, setChanges] = useState<string[]>([]);
  const [compare, setCompare] = useState<null | {
    originalScore: number; optimizedScore: number;
    dimensions: { name: string; original: number; optimized: number; why: string }[];
    recommendation: string;
  }>(null);
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState("");
  const [libQuery, setLibQuery] = useState("");
  const [textError, setTextError] = useState("");
  const optimized = versions[versions.length - 1] ?? "";

  const lib = useQuery({
    queryKey: ["jj-prompt-lib", libQuery],
    queryFn: () => api.jjPromptLibList({ query: libQuery }),
    staleTime: 15000,
  });
  const refreshLib = () => void queryClient.invalidateQueries({ queryKey: ["jj-prompt-lib"] });

  const run = async (label: string, fn: () => Promise<string>) => {
    setBusy(label); setNote("");
    try { setNote(await fn()); } catch (e) {
      setNote(`${label}失败：${e instanceof Error ? e.message : String(e)}`);
    } finally { setBusy(""); }
  };

  const optimize = (iterate: boolean) =>
    run(iterate ? "多轮迭代" : "优化提示词", async () => {
      const src = iterate && optimized ? optimized : text;
      if (!src.trim()) { setTextError("先写原始想法，一句话就行。"); return "先写原始想法。"; }
      setTextError("");
      const r = await api.jjPromptOptimize({
        text: src, category, mode,
        instruction: iterate ? instruction : "",
      });
      setVersions((v) => [...v, r.optimized]);
      setChanges(r.changes);
      setCompare(null);
      return `已优化（补了 ${r.changes.length} 处）。角色：${r.structure.role}；输出格式：${r.structure.outputFormat}`;
    });

  const exportLib = () => {
    const items = lib.data?.items ?? [];
    const blob = new Blob([JSON.stringify(items, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "jiuwei-prompt-library.json";
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const importLib = async (file: File) => {
    const raw = JSON.parse(await file.text()) as { title?: string; category?: string; original?: string; optimized?: string }[];
    let n = 0;
    for (const it of Array.isArray(raw) ? raw.slice(0, 100) : []) {
      if (!it.optimized) continue;
      await api.jjPromptLibSave({
        title: it.title ?? "", category: it.category ?? "通用写作",
        original: it.original ?? "", optimized: it.optimized,
      });
      n++;
    }
    refreshLib();
    setNote(`已导入 ${n} 条到提示词库。`);
  };

  return (
    <div aria-label="提示词优化器" className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 text-[var(--text)]">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="flex-1 text-base font-bold">提示词优化器</h3>
        <select aria-label="任务分类" value={category} onChange={(e) => setCategory(e.target.value as Category)} className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm">
          {CATEGORIES.map((c) => <option key={c}>{c}</option>)}
        </select>
        <select aria-label="优化模式" value={mode} onChange={(e) => setMode(e.target.value as "system" | "user")} className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm">
          <option value="user">user 模式</option>
          <option value="system">system 模式</option>
        </select>
        {onClose ? <button type="button" aria-label="关闭提示词优化器" className={btn} onClick={onClose}>关闭</button> : null}
      </div>
      <label className="mt-3 block text-sm font-semibold" htmlFor="po-original">原始想法</label>
      <textarea id="po-original" aria-label="原始想法" rows={3} {...FIELDS.jjPromptOptimize.text} value={text} onChange={(e) => { setText(e.target.value); setTextError(""); }}
        placeholder="例：一个外卖员雨夜送餐的故事" className={`${inputCls} mt-1`} />
      {textError ? <p role="alert" className="mt-1 text-sm text-red-300">{textError}</p> : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" aria-label="一键优化提示词" className={btnPrimary} disabled={busy !== ""} onClick={() => void optimize(false)}>
          {busy === "优化提示词" ? "优化中…" : "优化提示词"}
        </button>
        {optimized ? (
          <>
            <input aria-label="迭代要求" {...FIELDS.jjPromptOptimize.instruction} value={instruction} onChange={(e) => setInstruction(e.target.value)}
              placeholder="迭代要求，如：更短、加反转" className="min-w-[160px] flex-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm" />
            <button type="button" aria-label="多轮迭代优化" className={btn} disabled={busy !== ""} onClick={() => void optimize(true)}>再迭代一轮</button>
            {versions.length > 1 ? (
              <button type="button" aria-label="回退到上一版" className={btn} onClick={() => setVersions((v) => v.slice(0, -1))}>
                回退版本（{versions.length} 版）
              </button>
            ) : null}
          </>
        ) : null}
      </div>
      {optimized ? (
        <div className="mt-3">
          <p className="text-sm font-semibold">优化版（第 {versions.length} 版）</p>
          <pre className="mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-3 text-sm leading-6">{optimized}</pre>
          {changes.length ? (
            <p className="mt-2 text-sm leading-6">优化了什么：{changes.join("；")}</p>
          ) : null}
          <div className="mt-2 flex flex-wrap gap-2">
            {onUse ? (
              <button type="button" aria-label="使用优化版提示词" className={btnPrimary} onClick={() => onUse(optimized)}>用这一版</button>
            ) : null}
            <button type="button" aria-label="原版优化版对比评分" className={btn} disabled={busy !== ""}
              onClick={() => void run("A/B对比", async () => {
                const r = await api.jjPromptCompare({ original: text, optimized, category });
                setCompare(r);
                return `同模型评分对比（不出图、省额度）：原版 ${Math.round(r.originalScore)}，优化版 ${Math.round(r.optimizedScore)}。${r.recommendation}`;
              })}>
              A/B 对比评分
            </button>
            <button type="button" aria-label="存入提示词库" className={btn} disabled={busy !== ""}
              onClick={() => void run("存提示词库", async () => {
                await api.jjPromptLibSave({ title: "", category, original: text, optimized });
                refreshLib();
                return "已存入提示词库（花园），可搜索复用。";
              })}>
              存提示词库
            </button>
            <button type="button" aria-label="复制优化版" className={btn}
              onClick={() => void navigator.clipboard?.writeText(optimized).then(() => setNote("已复制优化版。"))}>
              复制
            </button>
          </div>
          {compare ? (
            <ul className="mt-2 list-disc pl-5 text-sm leading-6">
              {compare.dimensions.map((d) => (
                <li key={d.name}>{d.name}：原版 {Math.round(d.original)} → 优化版 {Math.round(d.optimized)}（{d.why}）</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {note ? <p role="status" className="mt-2 text-sm leading-6">{note}</p> : null}

      <div className="mt-4 border-t border-[var(--border)] pt-3">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="flex-1 text-sm font-bold">提示词库（花园）</h4>
          <input aria-label="搜索提示词库" {...FIELDS.jjPromptLibList.query} value={libQuery} onChange={(e) => setLibQuery(e.target.value)}
            placeholder="搜索" className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-sm" />
          <button type="button" aria-label="导出提示词库" className={btn} onClick={exportLib}>导出</button>
          <label className={`${btn} cursor-pointer`}>
            导入
            <input aria-label="导入提示词库文件" type="file" accept="application/json" className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) void importLib(f); }} />
          </label>
        </div>
        <ul className="mt-2 space-y-1.5">
          {(lib.data?.items ?? []).map((it) => (
            <li key={it.id} className="flex flex-wrap items-center gap-2 rounded-[var(--radius)] border border-[var(--border)] px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 truncate">{it.favorite ? "★ " : ""}[{it.category}] {it.title}</span>
              <button type="button" aria-label={`复用提示词${it.title}`} className={btn}
                onClick={() => { setText(it.original || it.optimized); setVersions([it.optimized]); setCategory((CATEGORIES as readonly string[]).includes(it.category) ? (it.category as Category) : "通用写作"); }}>
                复用
              </button>
              <button type="button" aria-label={`${it.favorite ? "取消收藏" : "收藏"}提示词${it.title}`} className={btn}
                onClick={() => void api.jjPromptLibFavorite({ id: it.id, favorite: !it.favorite }).then(refreshLib)}>
                {it.favorite ? "取消收藏" : "收藏"}
              </button>
              <button type="button" aria-label={`删除提示词${it.title}`} className={btn}
                onClick={() => void api.jjPromptLibDelete({ id: it.id }).then(refreshLib)}>
                删除
              </button>
            </li>
          ))}
          {(lib.data?.items ?? []).length === 0 ? (
            <li className="text-sm text-[var(--dim)]">库里还没有，优化一条存进来。</li>
          ) : null}
        </ul>
      </div>
    </div>
  );
}
