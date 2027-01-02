/* 分工模式（2027-01-02）：主流程不换主脑，只把长文拆解/批量
   改写/质检/摘要四类子任务派给空间现有免费通道打下手。失败
   自动换下一家免费通道，付费/价格未知/不可商用绝不自动派，
   Kilo 免 Key 恒兜底最后。结果带标注回流（类型/实际通道与
   模型/是否换家/额度），派发日志可核对，不含 Key。本页按需
   加载，首页只放口入口与开关状态。 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

type StatusT = ApiResponse<typeof api, "jjDispatchStatus">;
type RunT = ApiResponse<typeof api, "jjDispatchRun">;
type DispatchType = "long_split" | "batch_rewrite" | "qc" | "summary";

const btn =
  "min-h-11 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-sm text-[var(--text)] disabled:opacity-50";
const btnPrimary =
  "min-h-12 rounded-[var(--radius)] bg-[var(--accent)] px-6 py-3 text-base font-bold text-[#10222a] disabled:opacity-50";
const cardCls =
  "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4";
const inputCls =
  "w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5 text-base text-[var(--text)]";

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", { hour12: false });
}

/* 开关组件：分工页与「外部模型」设置页共用，状态服务端持久化。 */
export function DispatchToggle({ compact = false }: { compact?: boolean }) {
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: ["jj-dispatch-status"],
    queryFn: () => api.jjDispatchStatus({ logLimit: compact ? 0 : 30 }),
  });
  const [notice, setNotice] = useState("");
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api.jjDispatchSetEnabled({ enabled }),
    onSuccess: (r) => {
      setNotice(r.message);
      void queryClient.invalidateQueries({ queryKey: ["jj-dispatch-status"] });
    },
    onError: (e) =>
      setNotice(`开关保存失败：${e instanceof Error ? e.message : String(e)}`),
  });
  const enabled = status.data?.enabled ?? true;
  return (
    <div className={compact ? "" : cardCls}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-base font-bold text-[var(--text)]">
            分工模式{status.isLoading ? "（读取中…）" : enabled ? " · 已开启" : " · 已关闭"}
          </p>
          <p className="mt-0.5 text-sm leading-6 text-[var(--dim)]">
            {enabled
              ? "长文拆解/批量改写/质检/摘要自动派给现有免费通道，主流程只做决策汇总；付费不自动走。"
              : "子任务不派发，主流程直走原通道，行为与原来完全一致。"}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={enabled ? "关闭分工模式" : "打开分工模式"}
          disabled={status.isLoading || toggle.isPending}
          onClick={() => toggle.mutate(!enabled)}
          className={
            enabled
              ? "min-h-11 shrink-0 rounded-full bg-[var(--accent)] px-5 py-2.5 text-sm font-bold text-[#10222a] disabled:opacity-50"
              : "min-h-11 shrink-0 rounded-full border border-[var(--border)] bg-[var(--bg)] px-5 py-2.5 text-sm font-bold text-[var(--text)] disabled:opacity-50"
          }
        >
          {toggle.isPending ? "保存中…" : enabled ? "开 · 点此关闭" : "关 · 点此打开"}
        </button>
      </div>
      {notice ? (
        <p className="mt-2 text-sm leading-6 text-[var(--dim)]">{notice}</p>
      ) : null}
      {status.isError ? (
        <p className="mt-2 text-sm leading-6 text-red-300">
          分工状态读取失败：{status.error instanceof Error ? status.error.message : String(status.error)}
        </p>
      ) : null}
    </div>
  );
}

export function DispatchMode({ onBack }: { onBack: () => void }) {
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: ["jj-dispatch-status"],
    queryFn: () => api.jjDispatchStatus({ logLimit: 30 }),
  });
  const [type, setType] = useState<DispatchType>("summary");
  const [text, setText] = useState("");
  const [instruction, setInstruction] = useState("");
  const [error, setError] = useState("");
  const [result, setResult] = useState<RunT | null>(null);

  const run = useMutation({
    mutationFn: (simulateFirstFailure: boolean) =>
      api.jjDispatchRun({
        type,
        text: text.trim(),
        instruction: instruction.trim(),
        simulateFirstFailure,
      }),
    onSuccess: (r) => {
      setResult(r);
      setError("");
      void queryClient.invalidateQueries({ queryKey: ["jj-dispatch-status"] });
    },
    onError: (e) =>
      setError(`派发失败：${e instanceof Error ? e.message : String(e)}`),
  });

  const submit = (simulate: boolean) => {
    if (!text.trim()) {
      setError("先把要处理的文本粘进来，再派发。");
      return;
    }
    setError("");
    run.mutate(simulate);
  };

  const data: StatusT | undefined = status.data;
  const enabled = data?.enabled ?? true;

  return (
    <div className="min-h-dvh bg-[var(--bg)] text-[var(--text)]">
      <div className="mx-auto w-full max-w-3xl px-4 pb-16 pt-[calc(env(safe-area-inset-top,0px)+1.5rem)] sm:px-6">
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" aria-label="返回九尾首页" className={btn} onClick={onBack}>
            ← 返回首页
          </button>
          <h1 className="text-2xl font-black">分工模式 · 免费通道打下手</h1>
        </div>
        <p className="mt-3 text-sm leading-7 text-[var(--dim)]">
          主流程不换主脑：懒人/对话/画布照常做决策，只把长文拆解、批量改写、质检、摘要四类子任务派给空间现有的免费通道执行。
          某家 429/超时/无额度就自动换下一家免费的，Kilo 免 Key 恒排最后兜底；付费或价格未知的通道绝不自动派，要走付费必须先经你确认价格。
          结果回来带标注：这活是谁干的、换没换家、花了哪家额度。
        </p>

        <div className="mt-5">
          <DispatchToggle />
        </div>

        <section aria-label="手动派发子任务" className={`${cardCls} mt-4`}>
          <h2 className="text-lg font-bold">派一个子任务试试</h2>
          <div className="mt-3 grid grid-cols-2 gap-2" role="radiogroup" aria-label="子任务类型">
            {(data?.types ?? []).map((t) => (
              <button
                key={t.type}
                type="button"
                role="radio"
                aria-checked={type === t.type}
                aria-label={`子任务类型：${t.label}，${t.desc}`}
                onClick={() => setType(t.type as DispatchType)}
                className={
                  type === t.type
                    ? "min-h-11 rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--bg)] px-3 py-2.5 text-left"
                    : "min-h-11 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5 text-left"
                }
              >
                <span className="block text-base font-bold">{t.label}</span>
                <span className="block text-xs leading-5 text-[var(--dim)]">{t.desc}</span>
              </button>
            ))}
          </div>
          <label className="mt-4 block text-sm font-semibold" htmlFor="dispatch-text">
            待处理文本（剧本/小说/台词/文案粘进来）
          </label>
          <textarea
            id="dispatch-text"
            aria-label="待处理文本"
            {...FIELDS.jjDispatchRun.text}
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={8}
            placeholder="把长剧本、台词清单或要摘要/质检的文本粘在这里…"
            className={`${inputCls} mt-1.5`}
          />
          <label className="mt-3 block text-sm font-semibold" htmlFor="dispatch-instruction">
            额外要求（可选）
          </label>
          <input
            id="dispatch-instruction"
            aria-label="额外要求（可选）"
            {...FIELDS.jjDispatchRun.instruction}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder="如：拆成 12 集 / 台词改得更口语 / 只查错别字"
            className={`${inputCls} mt-1.5`}
          />
          {error ? <p className="mt-3 text-sm leading-6 text-red-300">{error}</p> : null}
          {!enabled ? (
            <p className="mt-3 text-sm leading-6 text-amber-200">
              分工模式现在是关的：点派发不会真派，会如实提示未派发。打开上面的开关后恢复派发。
            </p>
          ) : null}
          <div className="mt-4 flex flex-wrap gap-3">
            <button
              type="button"
              aria-label="派发子任务给免费通道"
              disabled={run.isPending}
              onClick={() => submit(false)}
              className={btnPrimary}
            >
              {run.isPending ? "派发中，免费通道干活中…" : "派发给免费通道"}
            </button>
            <button
              type="button"
              aria-label="测试换家：模拟首选通道失败，确认自动切下一家"
              disabled={run.isPending}
              onClick={() => submit(true)}
              className={btn}
            >
              测试换家（模拟首选失败）
            </button>
          </div>
          <p className="mt-2 text-xs leading-5 text-[var(--dim)]">
            「测试换家」只构造首选通道模拟失败，不真调用它、不动你的真实配置，用来确认自动切下一家并在标注里体现。
          </p>
        </section>

        {result ? (
          <section aria-label="子任务回流结果" className={`${cardCls} mt-4`}>
            <h2 className="text-lg font-bold">
              回流结果 · {result.typeLabel}
              {result.ok ? "" : "（未成）"}
            </h2>
            {result.ok ? (
              <>
                <p className="mt-2 whitespace-pre-wrap break-words text-sm leading-7">{result.result}</p>
                <p className="mt-3 rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--bg)] px-3 py-2.5 text-sm leading-6">
                  {result.annotation}
                </p>
              </>
            ) : (
              <p className="mt-2 whitespace-pre-wrap break-words text-sm leading-7 text-amber-200">
                {result.message}
              </p>
            )}
            {result.attempts.length > 0 ? (
              <div className="mt-3">
                <p className="text-sm font-semibold">尝试记录（按顺序）</p>
                <ul className="mt-1.5 space-y-1 text-sm leading-6 text-[var(--dim)]">
                  {result.attempts.map((a, i) => (
                    <li key={i} className="break-words">
                      {a.ok ? "✓" : "✗"} {a.provider} · {a.model}
                      {a.simulated ? "（模拟失败）" : ""}
                      {a.error ? `：${a.error}` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </section>
        ) : null}

        <section aria-label="四类子任务通道偏好" className={`${cardCls} mt-4`}>
          <h2 className="text-lg font-bold">四类子任务各派给谁（偏好顺序）</h2>
          <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
            只落在现有免费通道上：长文拆解优先大额度长上下文，批量改写优先快通道，质检优先稳通道，摘要优先大额度快通道；排在前面的失败就依次换后面的。
          </p>
          {status.isLoading ? (
            <p className="mt-3 text-sm text-[var(--dim)]">读取通道中…</p>
          ) : (
            <div className="mt-3 space-y-4">
              {(data?.types ?? []).map((t) => (
                <div key={t.type}>
                  <p className="text-base font-bold">{t.label}</p>
                  <p className="mt-1 break-words text-sm leading-7 text-[var(--dim)]">
                    {t.preference.length > 0
                      ? t.preference.join(" → ")
                      : "暂无可派的免费通道（先到「外部模型」启用免费通道并填 Key）"}
                  </p>
                </div>
              ))}
            </div>
          )}
          {data && data.blocked.length > 0 ? (
            <div className="mt-4 border-t border-[var(--border)] pt-3">
              <p className="text-base font-bold">不自动派的通道（付费拦截）</p>
              <ul className="mt-1.5 space-y-1 text-sm leading-6 text-[var(--dim)]">
                {data.blocked.map((b, i) => (
                  <li key={i} className="break-words">
                    {b.name} · {b.model || "（未填模型）"}：{b.reason}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>

        <section aria-label="派发日志" className={`${cardCls} mt-4`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-lg font-bold">派发记录（最近 {data?.logs.length ?? 0} 条）</h2>
            <button
              type="button"
              aria-label="清空派发日志"
              className={btn}
              onClick={() => {
                void api
                  .jjDispatchClearLogs({})
                  .then(() =>
                    queryClient.invalidateQueries({ queryKey: ["jj-dispatch-status"] }),
                  )
                  .catch((e: unknown) =>
                    setError(`清空失败：${e instanceof Error ? e.message : String(e)}`),
                  );
              }}
            >
              清空日志
            </button>
          </div>
          {data && data.logs.length === 0 ? (
            <p className="mt-3 text-sm leading-6 text-[var(--dim)]">
              还没有派发记录。派一个子任务，或在对话里说「帮我摘要这段…」带上文本，就会在这里留痕。
            </p>
          ) : (
            <ul className="mt-3 space-y-3">
              {(data?.logs ?? []).map((log) => (
                <li
                  key={log.id}
                  className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5"
                >
                  <p className="break-words text-sm leading-6">
                    <span className="font-bold">
                      {log.ok ? "✓ 成功" : "✗ 未成"} · {log.typeLabel}
                    </span>
                    <span className="text-[var(--dim)]">
                      {" "}· {log.source || "分工派发"} · {fmtTime(log.createdAt)} · 原文 {log.chars} 字
                    </span>
                  </p>
                  {log.ok ? (
                    <p className="mt-0.5 break-words text-sm leading-6 text-[var(--dim)]">
                      实际执行：{log.providerName} · {log.model}
                      {log.switched
                        ? `；发生换家（先试 ${log.attempts.filter((a) => !a.ok).map((a) => a.provider).join("、")} 未成）`
                        : "；首选一次成功"}
                      ；额度：{log.usageNote}
                    </p>
                  ) : (
                    <p className="mt-0.5 whitespace-pre-wrap break-words text-sm leading-6 text-[var(--dim)]">
                      {log.message.slice(0, 600)}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-label="自动派发说明" className={`${cardCls} mt-4`}>
          <h2 className="text-lg font-bold">哪里会自动派</h2>
          <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm leading-7 text-[var(--dim)]">
            <li>首页/画布对话：明确说「摘要/质检/批量改写/拆解」并带上待处理文本，自动派免费通道，结果带标注回来。</li>
            <li>画布文本节点：提示词明确是这四类子任务时，点生成自动派，结果落回本节点并标注通道。</li>
            <li>懒人模式：粘进来的是长文（小说/长剧本超过 2500 字）时，先派免费通道拆解，主脑拿要点做大纲与分镜；短想法不派。</li>
            <li>关掉开关后以上全部不派，主流程直走原通道，与原来完全一致。</li>
          </ul>
        </section>
      </div>
    </div>
  );
}
