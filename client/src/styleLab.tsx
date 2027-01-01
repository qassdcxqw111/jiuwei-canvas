/* 画风实验室（2027-01-01）：画风卡库 / A/B对比 / 锚点句校验 /
   一致性清单 / 复现记录 / 权利核查。记录落 jj_style_lab_records。 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
const FIELDS = actionFields<typeof Actions>();
const btn = "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)] disabled:opacity-50";
const btnP = "rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[#10222a] disabled:opacity-50";
const card = "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4";
const input = "w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm";

/* 2D类画风卡（动态漫/二次元/水墨/Q版/日系/韩漫）已移除，不要2D；
   只留立体建模的国漫卡，历史实验室记录不删。 */
const STYLE_CARDS = [
  { name: "国漫", decide: "先定服饰纹样与建筑形制", keep: "东方五官、衣纹走向、轮廓立体", risk: "元素堆砌、时代混搭、平面化", fit: "仙侠、历史、江湖、都市", anchor: "", note: "默认基底" },
  {
    name: "半写实厚涂", decide: "先定色调一条（奶油暖调/银蓝冷调二选一）全剧统一",
    keep: "真人骨相、杏仁眼玻璃瞳、粉瓷肌体积光、笔触融合、克制珠光",
    risk: "男性群像粉嫩削力量感须降美化层；大远景群像不用；近景糊脸高发收紧质检",
    fit: "可选卡默认不启用：古风/仙侠/都市言情女主向、定妆与近景特写",
    anchor: "半写实厚涂，真人骨相，杏仁眼玻璃瞳，粉瓷肌体积光，笔触融合，柔光珠光",
    note: "风格串：3D半写实国漫插画风，精致厚涂CG质感，五官为真人立体骨相结构并做二次元精致美化，成年面孔，杏仁眼玻璃感瞳孔，柔和腮红粉润唇，粉瓷肌肤体积光渐变，笔触融合无硬线稿，柔光空气感，克制珠光高光点缀。负面词：平面二次元脸，娃娃脸幼态，照片真人脸，塑料3D感，硬线稿赛璐璐平涂，高饱和色块，硬边阴影，过度磨皮无体积，满屏闪钻亮片，影楼写真感，网红脸同脸化，文字水印边框拼格。不进懒人自动选卡，不替换在制项目基底。",
  },
];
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
    words.length < 6 || words.length > 10 ? `风格词 ${words.length} 个，应为 6-10 个` : "",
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

        <section aria-label="画风卡库" className={`${card} mt-6`}>
          <h2 className="text-lg font-bold">1. 画风卡库（立体画风，不要2D；半写实厚涂为可选卡，默认不启用）</h2>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {STYLE_CARDS.map((c) => (
              <article key={c.name} className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-3 text-sm leading-6">
                <h3 className="font-bold text-[var(--accent)]">{c.name}</h3>
                <p>先决定：{c.decide}</p><p>重点保住：{c.keep}</p>
                <p>常见风险：{c.risk}</p><p>适用题材：{c.fit}</p>
                {c.note ? <p className="text-xs leading-5 text-[var(--dim)]">{c.note}</p> : null}
                <button type="button" aria-label={`用${c.name}填锚点句`} className={`${btn} mt-2`}
                  onClick={() => setAnchor(c.anchor || `${c.name}，${c.keep}，${c.decide.replace("先定", "")}`)}>填入锚点句</button>
              </article>
            ))}
          </div>
        </section>

        <section aria-label="锚点句校验器" className={`${card} mt-5`}>
          <h2 className="text-lg font-bold">2. 锚点句校验器</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">风格词 6-10 个、含可观察描述、每镜在提示词同一位置（开头）注入。</p>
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
