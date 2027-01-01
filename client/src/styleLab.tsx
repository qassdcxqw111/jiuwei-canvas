/* 画风实验室（2027-01-01）：风格库可选卡 / A/B对比 /
   锚点句校验 / 一致性清单 / 复现记录 / 权利核查。
   风格定义与懒人/画布共用 server/src/styleLibrary.ts 一份；
   2D 类只在「待确认」区展示，未启用。记录落 jj_style_lab_records。 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import {
  STYLE_2D_PENDING,
  STYLE_CATEGORIES,
  STYLE_LIBRARY,
  type StyleDef,
} from "../../server/src/styleLibrary";
const FIELDS = actionFields<typeof Actions>();
const btn = "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)] disabled:opacity-50";
const btnP = "rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[#10222a] disabled:opacity-50";
const card = "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4";
const input = "w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm";

const CHECKS = ["剪影一致", "识别色一致", "比例一致", "服装结构一致", "关键物品可见"];
const RIGHTS = ["原站授权已核", "模型条款已核（商用）", "素材/字体/音乐授权已核", "未声明许可证模板已改写", "肖像/品牌风险已核"];

export function StyleLab({ onBack }: { onBack: () => void }) {
  const qc = useQueryClient();
  const [notice, setNotice] = useState("");
  const [anchor, setAnchor] = useState("");
  const [scene, setScene] = useState("");
  const [planA, setPlanA] = useState(""); const [planB, setPlanB] = useState("");
  const [scoreA, setScoreA] = useState(3); const [scoreB, setScoreB] = useState(3);
  const [shots, setShots] = useState(4);
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [repro, setRepro] = useState("");
  const [rights, setRights] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<StyleDef>(STYLE_LIBRARY[0] as StyleDef);
  const [query, setQuery] = useState("");
  const [cat, setCat] = useState("全部");
  const visible = STYLE_LIBRARY.filter((c) =>
    (cat === "全部" || c.category.split("/").includes(cat)) &&
    (!query.trim() || `${c.name}${c.category}${c.genre}${c.anchor}`.includes(query.trim())));
  const list = useQuery({ queryKey: ["jj-style-lab"], queryFn: () => api.jjStyleLabList({ kind: "" }) });
  const save = useMutation({
    mutationFn: (v: { kind: "ab" | "consistency" | "repro" | "rights"; title: string; dataJson: string }) => api.jjStyleLabSave(v),
    onSuccess: () => { setNotice("已保存到画风实验室记录。"); void qc.invalidateQueries({ queryKey: ["jj-style-lab"] }); },
    onError: (e) => setNotice(`保存失败：${e instanceof Error ? e.message : String(e)}`),
  });
  const del = useMutation({ mutationFn: (id: number) => api.jjStyleLabDelete({ id }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["jj-style-lab"] }) });

  const words = anchor.split(/[,，、\s]+/).filter(Boolean);
  const observable = /(线条|色|光|影|比例|质感|笔触|留白|高光|轮廓|饱和|明暗)/.test(anchor);
  const vague = /(好看|高级|精美|唯美|震撼|大片感)/.test(anchor);
  const anchorIssues = [
    words.length < 5 || words.length > 10 ? `风格词 ${words.length} 个，应为 5-10 个` : "",
    !observable ? "缺可观察描述（线条/色彩/光影/比例/质感等）" : "",
    vague ? "含含糊词（好看/高级/精美等），改成可观察描述" : "",
  ].filter(Boolean);

  return (
    <div className="min-h-dvh bg-[var(--bg)] text-[var(--text)]">
      <div className="mx-auto w-full max-w-5xl px-4 pb-16 pt-6 pt-safe sm:px-6">
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" aria-label="返回九尾首页" className={btn} onClick={onBack}>← 返回首页</button>
          <h1 className="text-2xl font-black sm:text-3xl">画风实验室</h1>
          <span className="text-sm text-[var(--dim)]">选型、对比、校验、定版</span>
        </div>
        {notice ? <p role="status" className="mt-4 rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)] px-4 py-3 text-sm">{notice}</p> : null}

        <section aria-label="风格库" className={`${card} mt-6`}>
          <h2 className="text-lg font-bold">1. 风格库（可选 {STYLE_LIBRARY.length} 种立体/写实类 · 默认 3D国漫）</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">点卡选中，锚点句与负面词可带入下方校验器和 A/B 对比；懒人新建/高级设置与画布生图用的是同一套风格。</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input aria-label="搜索风格" value={query} onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索风格/题材，如 黏土、悬疑、武侠" className="min-w-44 flex-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm" />
            {["全部", ...STYLE_CATEGORIES].map((c) => (
              <button key={c} type="button" aria-label={`风格分类${c}`} aria-pressed={cat === c}
                className={cat === c ? btnP : btn} onClick={() => setCat(c)}>{c}</button>
            ))}
          </div>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {visible.map((c) => (
              <article key={c.name}
                className={`overflow-hidden rounded-[var(--radius)] border bg-[var(--bg)] text-sm leading-6 ${selected.name === c.name ? "border-[var(--accent)]" : "border-[var(--border)]"}`}>
                <button type="button" aria-label={`选中风格${c.name}`} aria-pressed={selected.name === c.name}
                  className="block w-full text-left" onClick={() => setSelected(c)}>
                  <span className="block h-9" style={{ background: c.swatch }} />
                  <span className="block p-3">
                    <span className="font-bold text-[var(--accent)]">{c.name}{c.name === "3D国漫" ? "（默认）" : ""}{selected.name === c.name ? " · 已选中" : ""}</span>
                    <span className="block">{c.category} · 适用：{c.genre} · {c.modes.map((m) => (m === "manhua" ? "漫剧" : "短剧")).join("+")}</span>
                    <span className="block text-xs leading-5 text-[var(--dim)]">
                      一致性难度{c.difficulty} · 近景糊脸风险{c.blurRisk} · 免费通道适配{c.freeFit}<br />
                      版权/平台风险：{c.copyrightRisk}
                    </span>
                    <span className="mt-1 block text-xs leading-5">锚点：{c.anchor}</span>
                    <span className="block text-xs leading-5 text-[var(--dim)]">负面：{c.negative}</span>
                  </span>
                </button>
              </article>
            ))}
            {visible.length === 0 ? <p className="text-sm text-[var(--dim)]">这个分类/搜索下没有风格，换个词试试。</p> : null}
          </div>
          <div aria-label="已选风格操作" className="mt-3 flex flex-wrap items-center gap-2 rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--bg)] px-3 py-2 text-sm">
            <span className="font-semibold">已选：{selected.name}</span>
            <button type="button" aria-label={`用${selected.name}填锚点句`} className={btn}
              onClick={() => { setAnchor(selected.anchor); setNotice(`已把「${selected.name}」锚点句填入校验器。`); }}>填入锚点句校验</button>
            <button type="button" aria-label={`用${selected.name}填方案A`} className={btn}
              onClick={() => { setPlanA(`${selected.name}：${selected.anchor}。负面：${selected.negative}`); setNotice(`已把「${selected.name}」填入 A/B 方案A。`); }}>填入方案A</button>
            <button type="button" aria-label={`用${selected.name}填方案B`} className={btn}
              onClick={() => { setPlanB(`${selected.name}：${selected.anchor}。负面：${selected.negative}`); setNotice(`已把「${selected.name}」填入 A/B 方案B。`); }}>填入方案B</button>
          </div>
        </section>

        <section aria-label="2D类待确认风格" className={`${card} mt-5`}>
          <h2 className="text-lg font-bold">2D类 · 待确认（{STYLE_2D_PENDING.length} 种，未启用）</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">以下 2D 风格只展示供确认：不进懒人/画布可选、不进 AI 自动选卡、不设默认。确认启用后再开放选择。</p>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {STYLE_2D_PENDING.map((c) => (
              <article key={c.name} className="overflow-hidden rounded-[var(--radius)] border border-dashed border-[var(--border)] bg-[var(--bg)] text-sm leading-6 opacity-80">
                <span className="block h-8" style={{ background: c.swatch }} />
                <div className="p-3">
                  <h3 className="font-bold">{c.name}
                    <span className="ml-2 rounded-full border border-amber-400 px-1.5 py-px text-[11px] font-semibold text-amber-300">待确认，未启用</span>
                  </h3>
                  <p>适用：{c.genre}</p>
                  <p className="text-xs leading-5 text-[var(--dim)]">一致性难度{c.difficulty} · 近景糊脸风险{c.blurRisk} · 免费通道适配{c.freeFit}<br />版权/平台风险：{c.copyrightRisk}</p>
                  <p className="mt-1 text-xs leading-5">锚点：{c.anchor}</p>
                  <p className="text-xs leading-5 text-[var(--dim)]">负面：{c.negative}</p>
                </div>
              </article>
            ))}
          </div>
        </section>

        <section aria-label="锚点句校验器" className={`${card} mt-5`}>
          <h2 className="text-lg font-bold">2. 锚点句校验器</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">风格词 5-10 个、含可观察描述、每镜在提示词同一位置（开头）注入。</p>
          <textarea aria-label="锚点句" className={`${input} mt-3`} rows={2} value={anchor} onChange={(e) => setAnchor(e.target.value)}
            placeholder="例：3D国漫，粗线条，暖色光影，修长比例，水彩质感，留白构图，轮廓清晰" />
          {anchor ? (anchorIssues.length
            ? <ul className="mt-2 text-sm text-amber-300">{anchorIssues.map((i) => <li key={i}>⚠ {i}</li>)}</ul>
            : <p className="mt-2 text-sm text-emerald-300">✓ 锚点句合格（{words.length} 个风格词）。注入位置：每镜提示词开头原样粘贴，不要改写。</p>) : null}
        </section>

        <section aria-label="同场景AB对比" className={`${card} mt-5`}>
          <h2 className="text-lg font-bold">3. 同场景 A/B 对比</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">先固定剧情事实与信息清单，同一场景两方案并排评分，不以单图美观定画风。</p>
          <input aria-label="固定场景与剧情事实" className={`${input} mt-3`} value={scene} onChange={(e) => setScene(e.target.value)} placeholder="固定场景/剧情事实/必须出现的信息" />
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            {([["方案A", planA, setPlanA, scoreA, setScoreA], ["方案B", planB, setPlanB, scoreB, setScoreB]] as const).map(([label, val, setVal, score, setScore]) => (
              <div key={label} className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-3">
                <label className="text-sm font-semibold">{label}（画风/锚点句/模型）
                  <textarea aria-label={`${label}描述`} className={`${input} mt-1`} rows={2} value={val} onChange={(e) => setVal(e.target.value)} /></label>
                <label className="mt-2 block text-sm">综合评分（一致性/可读性/成本）{score}/5
                  <input aria-label={`${label}评分`} type="range" min={1} max={5} value={score} onChange={(e) => setScore(Number(e.target.value))} className="w-full" /></label>
              </div>
            ))}
          </div>
          <button type="button" aria-label="保存AB对比记录" className={`${btnP} mt-3`} disabled={!scene.trim() || save.isPending}
            onClick={() => save.mutate({ kind: "ab", title: `A/B：${scene.slice(0, 30)}`, dataJson: JSON.stringify({ scene, planA, planB, scoreA, scoreB }) })}>保存 A/B 记录</button>
        </section>

        <section aria-label="一致性检查清单" className={`${card} mt-5`}>
          <h2 className="text-lg font-bold">4. 一致性清单（逐镜打勾）</h2>
          <label className="mt-2 block text-sm">镜数
            <input aria-label="一致性检查镜数" type="number" min={1} max={24} value={shots}
              onChange={(e) => setShots(Math.max(1, Math.min(24, Number(e.target.value) || 1)))} className={`${input} mt-1 w-24`} /></label>
          <div className="mt-3 space-y-2">
            {Array.from({ length: shots }, (_, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2 text-sm">
                <span className="w-14 font-semibold">镜{i + 1}</span>
                {CHECKS.map((c) => {
                  const k = `${i}-${c}`;
                  return <label key={c} className="flex items-center gap-1">
                    <input type="checkbox" aria-label={`镜${i + 1}${c}`} checked={!!checked[k]}
                      onChange={(e) => setChecked({ ...checked, [k]: e.target.checked })} />{c}</label>;
                })}
                {CHECKS.some((c) => !checked[`${i}-${c}`]) ? <span className="text-xs text-amber-300">未全勾：异常时回溯负面词库排查（漂移/多手指/服装变化等）</span> : <span className="text-xs text-emerald-300">✓ 全过</span>}
              </div>
            ))}
          </div>
          <button type="button" aria-label="保存一致性清单" className={`${btnP} mt-3`} disabled={save.isPending}
            onClick={() => save.mutate({ kind: "consistency", title: `一致性清单 ${shots}镜`, dataJson: JSON.stringify({ shots, checked }) })}>保存清单</button>
        </section>

        <section aria-label="模型复现测试" className={`${card} mt-5`}>
          <h2 className="text-lg font-bold">5. 模型复现测试记录</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">同锚点句同场景多次生成，记录稳定性后再定版；不直接采信资料里的模型与参数说法。</p>
          <textarea {...FIELDS.jjStyleLabSave.title} aria-label="复现测试记录" className={`${input} mt-3`} rows={3} value={repro} onChange={(e) => setRepro(e.target.value)}
            placeholder="模型/参数/生成次数/稳定次数/漂移情况/结论（定版或淘汰）" />
          <button type="button" aria-label="保存复现记录" className={`${btnP} mt-3`} disabled={!repro.trim() || save.isPending}
            onClick={() => save.mutate({ kind: "repro", title: repro.slice(0, 40), dataJson: JSON.stringify({ repro, anchor }) })}>保存复现记录</button>
        </section>

        <section aria-label="权利核查" className={`${card} mt-5`}>
          <h2 className="text-lg font-bold">6. 权利核查（商用/发布前）</h2>
          <div className="mt-2 space-y-2 text-sm">
            {RIGHTS.map((r) => (
              <label key={r} className="flex items-center gap-2">
                <input type="checkbox" aria-label={r} checked={!!rights[r]} onChange={(e) => setRights({ ...rights, [r]: e.target.checked })} />{r}
              </label>
            ))}
          </div>
          {RIGHTS.every((r) => rights[r])
            ? <p className="mt-2 text-sm text-emerald-300">✓ 权利核查全过，可进入发布确认。</p>
            : <p className="mt-2 text-sm text-amber-300">未全过：许可证未声明的模板一律改写后使用，不要直接商用。</p>}
          <button type="button" aria-label="保存权利核查" className={`${btnP} mt-3`} disabled={save.isPending}
            onClick={() => save.mutate({ kind: "rights", title: "权利核查", dataJson: JSON.stringify(rights) })}>保存核查</button>
        </section>

        <section aria-label="实验室记录" className={`${card} mt-5`}>
          <h2 className="text-lg font-bold">记录</h2>
          {(list.data?.items ?? []).length === 0 ? <p className="mt-1 text-sm text-[var(--dim)]">还没有记录，上面保存后出现在这里。</p> : (
            <ul className="mt-2 space-y-2 text-sm">
              {(list.data?.items ?? []).map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2">
                  <span className="font-semibold">[{r.kind}] {r.title}</span>
                  <span className="text-xs text-[var(--dim)]">{new Date(r.createdAt).toLocaleString()}</span>
                  <button type="button" aria-label={`删除记录${r.title}`} className="ml-auto text-xs underline" onClick={() => del.mutate(r.id)}>删除</button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
