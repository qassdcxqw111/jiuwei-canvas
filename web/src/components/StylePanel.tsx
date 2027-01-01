import { useMemo, useState } from "react";
import { STYLE_CATEGORIES, STYLE_LIBRARY } from "../data/styles";

/* 风格库 24 种：数据从九尾空间 styleLibrary.ts 原样迁移
   （锚点句 / 负面词 / 难度 / 风险），网页版与空间版同一份。 */
export function StylePanel(props: {
  styleName: string;
  onPick: (name: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [cat, setCat] = useState("全部");
  const list = useMemo(
    () =>
      STYLE_LIBRARY.filter(
        (s) =>
          (cat === "全部" || s.category.split("/").includes(cat)) &&
          (!query.trim() || `${s.name}${s.category}${s.genre}${s.anchor}`.includes(query.trim())),
      ),
    [query, cat],
  );
  return (
    <div className="panel-overlay" onClick={props.onClose}>
      <div className="panel wide-panel" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <h2>画风库 · {STYLE_LIBRARY.length} 种</h2>
          <button className="btn ghost" onClick={props.onClose}>关闭</button>
        </div>
        <p className="muted">点卡选中为当前项目画风，生图提示词自动带锚点句、避开负面词。默认 3D国漫；2D 类可选。</p>
        <div className="filter-row">
          <input placeholder="搜画风 / 题材 / 锚点…" value={query} onChange={(e) => setQuery(e.target.value)} />
          <div className="chip-row">
            {["全部", ...STYLE_CATEGORIES].map((c) => (
              <button key={c} className={`chip${cat === c ? " on" : ""}`} onClick={() => setCat(c)}>{c}</button>
            ))}
          </div>
        </div>
        <div className="style-grid">
          {list.map((s) => (
            <button
              key={s.name}
              className={`style-card${props.styleName === s.name ? " on" : ""}`}
              onClick={() => props.onPick(s.name)}
            >
              <span className="style-swatch" style={{ background: s.swatch }} />
              <span className="style-name">{s.name}{props.styleName === s.name ? " ✓ 当前" : ""}</span>
              <span className="style-meta">{s.category} · {s.genre} · 一致性{s.difficulty} · 近景糊脸{s.blurRisk}</span>
              <span className="style-anchor">锚点：{s.anchor}</span>
              <span className="style-negative">负面：{s.negative}</span>
            </button>
          ))}
          {list.length === 0 && <p className="muted">没搜到，换个词试试。</p>}
        </div>
      </div>
    </div>
  );
}
