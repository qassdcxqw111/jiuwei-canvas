/* 学习中心（2027-01-01）：粘贴 GitHub/教程链接或输入主题，
   真调用搜索与抓取读公开资料，只读学习不运行仓库代码。
   产出要点、许可证与安全审计、能用在哪、技能草稿、升级方案；
   历史列表只拉标题，点开才拉正文。 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

const btn =
  "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)] disabled:opacity-50";
const btnPrimary =
  "rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[#10222a] disabled:opacity-50";
const cardCls =
  "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4";

export function LearnCenter({ onBack }: { onBack: () => void }) {
  const queryClient = useQueryClient();
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [notice, setNotice] = useState("");
  const list = useQuery({
    queryKey: ["jj-learn-list", query],
    queryFn: () => api.jjLearnList({ query }),
  });
  const detail = useQuery({
    queryKey: ["jj-learn-get", selectedId],
    queryFn: () => api.jjLearnGet({ id: selectedId ?? 0 }),
    enabled: selectedId != null,
  });
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["jj-learn-list"] });
    void queryClient.invalidateQueries({ queryKey: ["jj-learn-get"] });
    void queryClient.invalidateQueries({ queryKey: ["jj-skills"] });
  };
  const learn = useMutation({
    mutationFn: () => api.jjLearnStart({ input: input.trim() }),
    onSuccess: (r) => {
      setSelectedId(r.id);
      setNotice(r.note);
      invalidate();
    },
    onError: (e) =>
      setNotice(`学习失败：${e instanceof Error ? e.message : String(e)}`),
  });
  const saveSkill = useMutation({
    mutationFn: (id: number) => api.jjLearnSaveSkill({ id }),
    onSuccess: (r) => { setNotice(r.message); invalidate(); },
    onError: (e) => setNotice(`存技能失败：${e instanceof Error ? e.message : String(e)}`),
  });
  const saveUpgrade = useMutation({
    mutationFn: (id: number) => api.jjLearnSaveUpgrade({ id }),
    onSuccess: (r) => { setNotice(r.message); invalidate(); },
  });
  const del = useMutation({
    mutationFn: (id: number) => api.jjLearnDelete({ id }),
    onSuccess: (_r, id) => {
      if (id === selectedId) setSelectedId(null);
      invalidate();
    },
  });
  const d = detail.data;
  return (
    <div className="min-h-dvh bg-[var(--bg)] text-[var(--text)]">
      <div className="mx-auto w-full max-w-5xl px-4 pb-16 pt-6 pt-safe sm:px-6">
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" aria-label="返回九尾首页" className={btn} onClick={onBack}>
            ← 返回首页
          </button>
          <h1 className="text-2xl font-black sm:text-3xl">学习中心</h1>
          <span className="text-sm text-[var(--dim)]">
            学开源与教程，只读不运行代码，沉淀成技能
          </span>
        </div>
        {notice ? (
          <p role="status" className="mt-4 rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)] px-4 py-3 text-sm leading-6">
            {notice}
          </p>
        ) : null}
        <section aria-label="开始学习" className={`${cardCls} mt-5`}>
          <label className="block text-sm font-semibold" htmlFor="learn-input">
            GitHub 仓库链接 / 教程链接 / 想学的主题
          </label>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row">
            <input
              {...FIELDS.jjLearnStart.input}
              id="learn-input"
              aria-label="学习链接或主题"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && input.trim() && !learn.isPending) learn.mutate();
              }}
              placeholder="例：https://github.com/owner/repo 或 AI漫剧打戏"
              className="min-w-0 flex-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5 text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
            />
            <button
              type="button"
              aria-label="开始学习"
              className={btnPrimary}
              disabled={!input.trim() || learn.isPending}
              onClick={() => learn.mutate()}
            >
              {learn.isPending ? "真抓取学习中…" : "开始学习"}
            </button>
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            {["AI漫剧打戏", "无限画布连线", "人物一致性锁脸"].map((t) => (
              <button key={t} type="button" aria-label={`学习主题${t}`} className={btn}
                onClick={() => setInput(t)}>
                {t}
              </button>
            ))}
          </div>
          <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
            真调用搜索通道与网页抓取读 README/文档正文（没 Key 走免 Key 限速档并明示）。只读学习：绝不运行仓库代码、不下载执行二进制。
          </p>
        </section>

        <section aria-label="学习历史" className={`${cardCls} mt-5`}>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-bold">学习历史</h2>
            <input
              {...FIELDS.jjLearnList.query}
              aria-label="搜索学习历史"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索主题/标题…"
              className="ml-auto w-52 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
            />
          </div>
          {list.isPending ? (
            <p className="mt-2 text-sm text-[var(--dim)]">加载中…</p>
          ) : (list.data?.records.length ?? 0) === 0 ? (
            <p className="mt-2 text-sm text-[var(--dim)]">还没有学习记录，上面输入链接或主题开始。</p>
          ) : (
            <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
              {(list.data?.records ?? []).map((r) => (
                <div key={r.id} className={`rounded-[var(--radius)] border px-3 py-2 ${r.id === selectedId ? "border-[var(--accent)]" : "border-[var(--border)]"}`}>
                  <button type="button" aria-label={`查看学习记录${r.title}`}
                    onClick={() => setSelectedId(r.id)} className="block w-full text-left">
                    <span className="block truncate font-semibold">{r.title}</span>
                    <span className="block truncate text-xs text-[var(--dim)]">
                      {r.input} · {r.sourceCount} 个来源 · {new Date(r.createdAt).toLocaleString()}
                      {r.savedSkillId ? " · 已存技能" : ""}{r.upgradeSaved ? " · 升级待办" : ""}
                    </span>
                  </button>
                  <button type="button" aria-label={`删除学习记录${r.title}`}
                    onClick={() => del.mutate(r.id)}
                    className="mt-1 text-xs text-[var(--dim)] underline">
                    删除
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        {d ? (
          <section aria-label="学习产出" className={`${cardCls} mt-5 text-sm leading-6`}>
            <h2 className="text-lg font-bold">{d.title}</h2>
            <p className="mt-1 text-xs text-[var(--dim)]">{d.note}</p>
            <h3 className="mt-4 font-bold">学到了什么</h3>
            <ul className="mt-1 list-disc pl-5">
              {d.points.map((pt, i) => <li key={i}>{pt}</li>)}
            </ul>
            <p className="mt-2">
              来源：
              {d.sources.map((src) => (
                <a key={src.url} href={src.url} target="_blank" rel="noreferrer" className="mr-2 underline">
                  {src.title}
                </a>
              ))}
            </p>
            <h3 className="mt-4 font-bold">许可证与安全审计</h3>
            <ul className="mt-1 list-disc pl-5">
              <li>许可证：{d.license.type}</li>
              <li>商用：{d.license.commercial}</li>
              <li>复制代码：{d.license.copyable}</li>
              <li>安全：{d.license.safety}</li>
            </ul>
            <h3 className="mt-4 font-bold">能用在哪</h3>
            <ul className="mt-1 list-disc pl-5">
              {d.usage.map((u, i) => <li key={i}>{u}</li>)}
            </ul>
            <h3 className="mt-4 font-bold">技能草稿：{d.skillDraft.name}</h3>
            <p className="text-[var(--dim)]">{d.skillDraft.category} · {d.skillDraft.description}</p>
            <pre className="mt-2 max-h-64 overflow-y-auto whitespace-pre-wrap rounded-[var(--radius)] bg-[var(--bg)] p-3 text-xs leading-5">
              {d.skillDraft.content}
            </pre>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" aria-label="一键存入技能库（默认停用）" className={btnPrimary}
                disabled={saveSkill.isPending || d.savedSkillId != null}
                onClick={() => saveSkill.mutate(d.id)}>
                {d.savedSkillId ? "已存入技能库" : "一键存入技能库（默认停用）"}
              </button>
            </div>
            <h3 className="mt-4 font-bold">升级方案</h3>
            <ol className="mt-1 list-decimal pl-5">
              {d.upgradePlan.map((u, i) => <li key={i}>{u}</li>)}
            </ol>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button type="button" aria-label="交给Claude升级（存为待办）" className={btn}
                disabled={saveUpgrade.isPending}
                onClick={() => saveUpgrade.mutate(d.id)}>
                交给 Muse 升级
              </button>
              <span className="text-xs text-[var(--dim)]">
                空间内不能自改代码：存为待办后，在聊天里让 Muse 按方案执行升级。
              </span>
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
