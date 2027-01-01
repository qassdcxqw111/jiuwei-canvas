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

export function LearnCenter({ onBack, onOpenStyle }: { onBack: () => void; onOpenStyle?: () => void }) {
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
  const [upgradeText, setUpgradeText] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [pendingUpgrade, setPendingUpgrade] = useState<{ text: string; source: "manual" | "learn" | "rollback"; recordId: number | null } | null>(null);
  const upgrades = useQuery({
    queryKey: ["jj-upgrades"],
    queryFn: () => api.jjUpgradeList({}),
    refetchInterval: (q) => q.state.data?.items.some((i) => i.status === "running" || i.status === "queued") && (typeof document === "undefined" || document.visibilityState === "visible") ? 5000 : false,
  });
  const requestUpgrade = useMutation({
    mutationFn: (v: { text: string; source: "manual" | "learn" | "rollback"; recordId: number | null }) =>
      api.jjUpgradeRequest(v),
    onSuccess: (r) => { setNotice(r.message); setConfirming(false); setUpgradeText("");
      void queryClient.invalidateQueries({ queryKey: ["jj-upgrades"] }); invalidate(); },
    onError: (e) => setNotice(`发起升级失败：${e instanceof Error ? e.message : String(e)}`),
  });
  const retryUpgrade = useMutation({
    mutationFn: (id: number) => api.jjUpgradeRetry({ id }),
    onSuccess: (r) => { setNotice(r.message); void queryClient.invalidateQueries({ queryKey: ["jj-upgrades"] }); },
    onError: (e) => setNotice(`重试失败：${e instanceof Error ? e.message : String(e)}`),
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
            按精品流水线阶段学：世界观/小说/剧本/资产/分镜/预演/成片，只读不运行代码，沉淀成技能
          </span>
          {onOpenStyle ? <button type="button" aria-label="打开画风实验室" className={btn} onClick={onOpenStyle}>画风实验室</button> : null}
        </div>
        {notice ? (
          <p role="status" className="mt-4 rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)] px-4 py-3 text-sm leading-6">
            {notice}
          </p>
        ) : null}

        {pendingUpgrade ? (
          <div role="alertdialog" aria-label="确认代码升级改动范围" className="mt-4 rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)] px-4 py-3 text-sm leading-6">
            <p><strong>确认改动范围：</strong>{pendingUpgrade.text}</p>
            <p className="text-[var(--dim)]">只改九尾空间代码；不动项目、节点、技能、供应商与已存 Key、对话，改前改后计数对比。确认后排队，Muse 接单后自动执行。</p>
            <div className="mt-2 flex gap-2">
              <button type="button" aria-label="确认并派发代码升级" className={btnPrimary} disabled={requestUpgrade.isPending}
                onClick={() => { requestUpgrade.mutate(pendingUpgrade); setPendingUpgrade(null); }}>确认排队</button>
              <button type="button" aria-label="取消代码升级" className={btn} onClick={() => setPendingUpgrade(null)}>取消</button>
            </div>
          </div>
        ) : null}
        <section aria-label="代码升级" className={`${cardCls} mt-6`}>
          <h2 className="text-lg font-bold">代码升级 · 空间内改代码</h2>
          <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
            说一句想改什么，空间内发起、Muse 代理后台真正改代码、构建、审计、发布新版，进度全程可见，关页面不丢。
            改动范围：只改九尾空间代码；不动你的项目、节点、技能、供应商与已存 Key、对话，改前改后计数对比。
            请求里不要带任何 Key，疑似密钥会被拦截。
          </p>
          <textarea {...FIELDS.jjUpgradeRequest.text} aria-label="想升级改什么"
            className="mt-3 w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5 text-sm"
            rows={3} placeholder="例如：把首页懒人入口改得更醒目；或：画布加一个批量导出按钮"
            value={upgradeText} onChange={(e) => { setUpgradeText(e.target.value); setConfirming(false); }} />
          <div className="mt-3 flex flex-wrap gap-2">
            {!confirming ? (
              <button type="button" aria-label="发起代码升级" className={btnPrimary}
                disabled={upgradeText.trim().length < 2}
                onClick={() => setConfirming(true)}>发起升级</button>
            ) : (
              <>
                <button type="button" aria-label="确认改动范围并派发升级" className={btnPrimary}
                  disabled={requestUpgrade.isPending}
                  onClick={() => requestUpgrade.mutate({ text: upgradeText.trim(), source: "manual", recordId: null })}>
                  确认：只改代码、数据全保留，派发
                </button>
                <button type="button" aria-label="取消升级确认" className={btn} onClick={() => setConfirming(false)}>再想想</button>
              </>
            )}
            <button type="button" aria-label="请求回滚到上一版" className={btn}
              disabled={requestUpgrade.isPending}
              onClick={() => setPendingUpgrade({ text: "回滚九尾到上一个已发布版本，保留全部生产数据，说明回滚前后版本与计数", source: "rollback", recordId: null })}>
              回滚到上一版
            </button>
          </div>
          <h3 className="mt-5 font-bold">升级历史</h3>
          {(upgrades.data?.items ?? []).length === 0 ? (
            <p className="mt-1 text-sm text-[var(--dim)]">还没有升级请求。在上面说一句想改什么即可发起。</p>
          ) : (
            <ul className="mt-2 space-y-3">
              {(upgrades.data?.items ?? []).map((u) => (
                <li key={u.id} className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-3 text-sm leading-6">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong>#{u.id} {u.title}</strong>
                    <span className={u.status === "done" ? "text-emerald-300" : u.status === "failed" ? "text-red-300" : "text-[var(--accent)]"}>
                      {u.status === "queued" ? "排队中" : u.status === "running" ? "执行中" : u.status === "done" ? "已完成" : u.status === "failed" ? "失败" : "已取消"}
                    </span>
                    <span className="text-xs text-[var(--dim)]">{new Date(u.updatedAt).toLocaleString()}</span>
                    {u.status === "failed" ? (
                      <button type="button" aria-label={`重试升级请求${u.id}`} className={btn}
                        disabled={retryUpgrade.isPending} onClick={() => retryUpgrade.mutate(u.id)}>一键重试</button>
                    ) : null}
                  </div>
                  {u.step ? <p className="text-[var(--dim)]">当前步骤：{u.step}</p> : null}
                  {u.result ? <p className="whitespace-pre-wrap">{u.result}</p> : null}
                  {u.error ? <p className="text-red-300">{u.error}</p> : null}
                  {u.versionBefore ? <p className="text-xs text-[var(--dim)]">版本：{u.versionBefore}{u.versionAfter ? ` → ${u.versionAfter}` : ""}</p> : null}
                  {u.countsBefore ? <p className="text-xs text-[var(--dim)]">改前：{u.countsBefore}{u.countsAfter ? ` ｜ 改后：${u.countsAfter}` : ""}</p> : null}
                </li>
              ))}
            </ul>
          )}
        </section>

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
                  <button type="button" aria-label={`在空间内按学习记录${r.title}升级`}
                    onClick={() => setPendingUpgrade({ text: `按学习记录《${r.title}》升级方案升级`, source: "learn", recordId: r.id })}
                    className="mt-1 mr-3 text-xs font-semibold text-[var(--accent)] underline">
                    在空间内升级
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
              <button type="button" aria-label="在空间内直接按此方案升级" className={btnPrimary}
                disabled={requestUpgrade.isPending}
                onClick={() => setPendingUpgrade({ text: `按学习记录《${d.title}》升级方案升级`, source: "learn", recordId: d.id })}>
                在空间内直接升级
              </button>
              <span className="text-xs text-[var(--dim)]">
                空间内发起排队，Muse 接单后自动改代码发布，你不用离开空间；进度见上方升级历史。
              </span>
            </div>
          </section>
        ) : null}

      </div>
    </div>
  );
}
