import { useMemo, useState } from "react";
import {
  KIND_ICON,
  KIND_LABEL,
  NODE_TEMPLATES,
  STATUS_LABEL,
  type JiuNodeData,
  type NodeKind,
  type NodeTemplate,
} from "../lib/types";

/* 借鉴 ComfyUI 队列/历史侧栏、Flowise 节点库与模板、
   xyflow/ComfyUI 双击速搜与 Ctrl+K 命令面板。 */

export interface RunJob {
  id: string;
  label: string;
  nodeIds: string[];
  status: "queued" | "running" | "done" | "error" | "cancelled";
  queuedAt: number;
  finishedAt?: number;
  ok?: number;
  total?: number;
  skipped?: number;
  current?: string;
}

export interface HistoryEntry {
  at: number;
  label: string;
  ok: number;
  total: number;
  skipped: number;
  status: string;
}

type AnyNode = { id: string; data: JiuNodeData };

export function QueuePanel(props: {
  jobs: RunJob[];
  history: HistoryEntry[];
  onCancel: (id: string) => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<"queue" | "history">("queue");
  return (
    <aside className="side-panel">
      <div className="panel-head">
        <h3>{tab === "queue" ? "运行队列" : "运行历史"}</h3>
        <button className="btn ghost" onClick={props.onClose}>收起</button>
      </div>
      <div className="chip-row">
        <button className={`chip${tab === "queue" ? " on" : ""}`} onClick={() => setTab("queue")}>
          队列（{props.jobs.filter((j) => j.status === "queued" || j.status === "running").length}）
        </button>
        <button className={`chip${tab === "history" ? " on" : ""}`} onClick={() => setTab("history")}>
          历史（{props.history.length}）
        </button>
        {tab === "queue" && <button className="chip" onClick={props.onClear}>清已完成</button>}
      </div>
      {tab === "queue" ? (
        props.jobs.length === 0 ? (
          <p className="muted small">队列空着。点「▶ 运行整链」或按 Ctrl+Enter 入队，Ctrl+Shift+Enter 插队到最前。</p>
        ) : (
          <ul className="job-list">
            {props.jobs.map((j) => (
              <li key={j.id} className={`job st-${j.status}`}>
                <div className="job-head">
                  <b>{j.label}</b>
                  <span className="muted small">
                    {j.status === "queued" && "排队中"}
                    {j.status === "running" && `运行中${j.current ? `：${j.current}` : ""}`}
                    {j.status === "done" && `完成 ${j.ok}/${j.total}${j.skipped ? `，跳过未变 ${j.skipped}` : ""}`}
                    {j.status === "error" && `有失败 ${j.ok}/${j.total}，原因写在节点上`}
                    {j.status === "cancelled" && "已中断"}
                  </span>
                </div>
                <div className="muted small">
                  {new Date(j.queuedAt).toLocaleTimeString("zh-CN", { hour12: false })} 入队 · {j.nodeIds.length} 个节点
                  {(j.status === "queued" || j.status === "running") && (
                    <button className="btn small danger" onClick={() => props.onCancel(j.id)}>中断</button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )
      ) : props.history.length === 0 ? (
        <p className="muted small">还没有运行记录。</p>
      ) : (
        <ul className="job-list">
          {props.history.map((h, i) => (
            <li key={`${h.at}-${i}`} className="job">
              <div className="job-head"><b>{h.label}</b>
                <span className="muted small">{h.status} {h.ok}/{h.total}{h.skipped ? ` 跳过${h.skipped}` : ""}</span>
              </div>
              <div className="muted small">{new Date(h.at).toLocaleString("zh-CN", { hour12: false })}</div>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

/** 分镜表 + 资产清单：按连线把分镜与其生图/视频/配音对齐成表，可导出 */
export function StoryboardPanel(props: {
  nodes: AnyNode[];
  edges: { source: string; target: string }[];
  onJump: (id: string) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<"shots" | "assets">("shots");
  const rows = useMemo(() => {
    const byId = new Map(props.nodes.map((n) => [n.id, n]));
    const down = (id: string, kind: NodeKind) =>
      props.edges.filter((e) => e.source === id)
        .map((e) => byId.get(e.target))
        .find((n) => n?.data.kind === kind);
    return props.nodes
      .filter((n) => n.data.kind === "text" && /镜|分镜/.test(n.data.title))
      .map((shot) => ({
        shot,
        image: down(shot.id, "image"),
        video: down(shot.id, "video") ?? (down(shot.id, "image") ? down(down(shot.id, "image")!.id, "video") : undefined),
        audio: down(shot.id, "audio"),
      }));
  }, [props.nodes, props.edges]);
  const assets = props.nodes.filter((n) => n.data.kind === "asset");

  function download(name: string, text: string, type: string) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    a.click();
    URL.revokeObjectURL(a.href);
  }
  const cell = (n?: AnyNode) => (n ? STATUS_LABEL[n.data.status] : "—");
  function exportCsv() {
    const lines = ["分镜,台词/内容,生图,视频,配音",
      ...rows.map((r) => [r.shot.data.title, r.shot.data.content.replace(/[\n,"]/g, " "),
        cell(r.image), cell(r.video), cell(r.audio)].map((x) => `"${x}"`).join(","))];
    download("分镜表.csv", "﻿" + lines.join("\n"), "text/csv;charset=utf-8");
  }
  function exportMd() {
    const lines = ["| 分镜 | 内容 | 生图 | 视频 | 配音 |", "|---|---|---|---|---|",
      ...rows.map((r) => `| ${r.shot.data.title} | ${r.shot.data.content.replace(/[\n|]/g, " ")} | ${cell(r.image)} | ${cell(r.video)} | ${cell(r.audio)} |`)];
    download("分镜表.md", lines.join("\n"), "text/markdown;charset=utf-8");
  }

  return (
    <aside className="side-panel wide">
      <div className="panel-head">
        <h3>{tab === "shots" ? "分镜表" : "资产清单"}</h3>
        <button className="btn ghost" onClick={props.onClose}>收起</button>
      </div>
      <div className="chip-row">
        <button className={`chip${tab === "shots" ? " on" : ""}`} onClick={() => setTab("shots")}>分镜（{rows.length}）</button>
        <button className={`chip${tab === "assets" ? " on" : ""}`} onClick={() => setTab("assets")}>资产（{assets.length}）</button>
        {tab === "shots" && rows.length > 0 && (
          <>
            <button className="chip" onClick={exportCsv}>导出 CSV</button>
            <button className="chip" onClick={exportMd}>导出 Markdown</button>
          </>
        )}
      </div>
      {tab === "shots" ? (
        rows.length === 0 ? (
          <p className="muted small">还没有分镜节点（标题带「镜/分镜」的文本节点）。走懒人入口一键铺，或从节点库加「分镜脚本」。</p>
        ) : (
          <div className="shot-table-wrap">
            <table className="shot-table">
              <thead><tr><th>分镜</th><th>生图</th><th>视频</th><th>配音</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.shot.id}>
                    <td>
                      <button className="link-btn" onClick={() => props.onJump(r.shot.id)}>{r.shot.data.title}</button>
                      <div className="muted small shot-content">{r.shot.data.content}</div>
                    </td>
                    {([r.image, r.video, r.audio] as (AnyNode | undefined)[]).map((n, i) => (
                      <td key={i}>
                        {n ? (
                          <button className={`link-btn st-${n.data.status}`} onClick={() => props.onJump(n.id)}>
                            {STATUS_LABEL[n.data.status]}
                          </button>
                        ) : "—"}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : assets.length === 0 ? (
        <p className="muted small">还没有资产节点。角色定妆、场景空镜、道具信物都放资产节点，连到分镜锁一致性。</p>
      ) : (
        <ul className="job-list">
          {assets.map((n) => (
            <li key={n.id} className="job">
              <div className="job-head">
                <button className="link-btn" onClick={() => props.onJump(n.id)}>◆ {n.data.title}</button>
                <span className="muted small">{STATUS_LABEL[n.data.status]}{n.data.mediaName ? ` · ${n.data.mediaName}` : " · 无图"}</span>
              </div>
              <div className="muted small shot-content">{n.data.content}</div>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

/** 节点库：分类模板，点击添加或拖到画布（Flowise/Langflow 节点库口径） */
export function NodeLibrary(props: {
  onAdd: (t: NodeTemplate) => void;
  onAddKind: (k: Exclude<NodeKind, "group">) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const kinds: Exclude<NodeKind, "group">[] = ["text", "asset", "image", "video", "audio"];
  const list = NODE_TEMPLATES.filter((t) => !q || `${t.title}${t.desc}${t.content}`.includes(q));
  return (
    <aside className="side-panel">
      <div className="panel-head"><h3>节点库</h3>
        <button className="btn ghost" onClick={props.onClose}>收起</button></div>
      <input placeholder="搜模板…" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="chip-row">
        {kinds.map((k) => (
          <button key={k} className="chip" draggable
            onDragStart={(e) => e.dataTransfer.setData("application/jiu-kind", k)}
            onClick={() => props.onAddKind(k)}>
            {KIND_ICON[k]} {KIND_LABEL[k]}节点
          </button>
        ))}
      </div>
      <p className="muted small">点一下加到画布中心，或拖到画布任意位置。</p>
      <ul className="job-list">
        {list.map((t) => (
          <li key={t.id} className="job template" draggable
            onDragStart={(e) => e.dataTransfer.setData("application/jiu-template", t.id)}
            onClick={() => props.onAdd(t)}>
            <div className="job-head"><b>{KIND_ICON[t.kind]} {t.title}</b>
              <span className="muted small">{t.desc}</span></div>
            <div className="muted small shot-content">{t.content}</div>
          </li>
        ))}
      </ul>
    </aside>
  );
}

export interface PaletteAction { id: string; label: string; hint?: string; run: () => void }

/** Ctrl+K 命令面板：动作 + 节点跳转合一 */
export function CommandPalette(props: {
  actions: PaletteAction[];
  nodes: AnyNode[];
  onJump: (id: string) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  const items = useMemo(() => {
    const acts = props.actions
      .filter((a) => !q || a.label.includes(q))
      .map((a) => ({ key: `a-${a.id}`, label: a.label, hint: a.hint ?? "", run: a.run }));
    const ns = props.nodes
      .filter((n) => n.data.kind !== "group" && (!q || `${n.data.title}${n.data.content}`.includes(q)))
      .slice(0, 10)
      .map((n) => ({
        key: `n-${n.id}`,
        label: `${KIND_ICON[n.data.kind]} ${n.data.title}`,
        hint: "跳转节点",
        run: () => props.onJump(n.id),
      }));
    return [...acts, ...ns].slice(0, 16);
  }, [props, q]);
  return (
    <div className="panel-overlay top" onClick={props.onClose}>
      <div className="command-palette" onClick={(e) => e.stopPropagation()}>
        <input
          autoFocus placeholder="输入命令或节点名…（↑↓ 选择，Enter 执行）" value={q}
          onChange={(e) => { setQ(e.target.value); setIdx(0); }}
          onKeyDown={(e) => {
            if (e.key === "Escape") props.onClose();
            if (e.key === "ArrowDown") { e.preventDefault(); setIdx((i) => Math.min(i + 1, items.length - 1)); }
            if (e.key === "ArrowUp") { e.preventDefault(); setIdx((i) => Math.max(i - 1, 0)); }
            if (e.key === "Enter" && items[idx]) { items[idx].run(); props.onClose(); }
          }}
        />
        {items.map((it, i) => (
          <button key={it.key} className={`palette-item${i === idx ? " on" : ""}`}
            onMouseEnter={() => setIdx(i)}
            onClick={() => { it.run(); props.onClose(); }}>
            <span>{it.label}</span><span className="muted small">{it.hint}</span>
          </button>
        ))}
        {items.length === 0 && <p className="muted small">没匹配的命令或节点</p>}
      </div>
    </div>
  );
}
