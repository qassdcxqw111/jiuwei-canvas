import { memo, useEffect, useState } from "react";
import {
  Handle,
  NodeResizer,
  NodeToolbar,
  Position,
  type NodeProps,
} from "@xyflow/react";
import { KIND_ICON, KIND_LABEL, STATUS_LABEL, type JiuNodeData } from "../lib/types";
import { mediaObjectUrl } from "../lib/db";

/* 节点动作走 CustomEvent 回 App（函数不进 data，data 要能 structuredClone/落库）。
   借鉴 xyflow 官方示例：NodeToolbar 浮动工具条、NodeResizer 拉伸、
   双击节点内直接编辑（ComfyUI 节点内 widget 口径）。 */
export function nodeAction(id: string, action: string, patch?: Partial<JiuNodeData>) {
  window.dispatchEvent(new CustomEvent("jiu:node", { detail: { id, action, patch } }));
}

export const JiuNode = memo(function JiuNode({ id, data, selected }: NodeProps) {
  const d = data as JiuNodeData;
  const [url, setUrl] = useState<string | null>(null);
  const [editing, setEditing] = useState<"title" | "content" | null>(null);
  const [draft, setDraft] = useState("");

  useEffect(() => {
    let alive = true;
    if (d.mediaId) void mediaObjectUrl(d.mediaId).then((u) => alive && setUrl(u));
    else setUrl(null);
    return () => { alive = false; };
  }, [d.mediaId]);

  const commit = () => {
    if (editing) nodeAction(id, "patch", { [editing]: draft } as Partial<JiuNodeData>);
    setEditing(null);
  };

  const badges = [
    d.muted ? "静音" : "",
    d.bypass ? "旁路" : "",
    d.pinned ? "已固定" : "",
    d.versions?.length ? `${d.versions.length} 版历史` : "",
  ].filter(Boolean);

  return (
    <div
      className={`jiu-node kind-${d.kind}${selected ? " selected" : ""}${d.muted ? " is-muted" : ""}${d.bypass ? " is-bypass" : ""}`}
      style={d.color ? { borderColor: d.color } : undefined}
    >
      <NodeResizer isVisible={Boolean(selected)} minWidth={200} minHeight={70} />
      <NodeToolbar isVisible={Boolean(selected)} position={Position.Top} offset={8}>
        <div className="node-toolbar nodrag">
          <button onClick={() => nodeAction(id, "run")} title="运行此节点">▶ 运行</button>
          <button onClick={() => nodeAction(id, "duplicate")} title="复制一份 Ctrl+D">复制</button>
          <button className={d.muted ? "on" : ""} onClick={() => nodeAction(id, "mute")} title="静音 Ctrl+M">静音</button>
          <button className={d.bypass ? "on" : ""} onClick={() => nodeAction(id, "bypass")} title="旁路 Ctrl+B">旁路</button>
          <button onClick={() => nodeAction(id, "collapse")} title="折叠 Alt+C">{d.collapsed ? "展开" : "折叠"}</button>
          <button onClick={() => nodeAction(id, "delete")} title="删除（连线自动绕接）">删除</button>
        </div>
      </NodeToolbar>
      <Handle type="target" position={Position.Left} className="jiu-handle" />
      <div className="jiu-node-head">
        <span className="jiu-node-kind">{KIND_ICON[d.kind]} {KIND_LABEL[d.kind]}</span>
        <span className={`jiu-node-status st-${d.status}`}>
          {d.status === "running" && d.progress ? d.progress : STATUS_LABEL[d.status]}
        </span>
      </div>
      {editing === "title" ? (
        <input
          className="nodrag jiu-node-edit" autoFocus value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") setEditing(null); }}
        />
      ) : (
        <div
          className="jiu-node-title"
          title="双击改标题"
          onDoubleClick={() => { setDraft(d.title); setEditing("title"); }}
        >
          {d.title || "未命名"}
        </div>
      )}
      {badges.length > 0 && (
        <div className="jiu-node-badges">{badges.map((b) => <span key={b}>{b}</span>)}</div>
      )}
      {!d.collapsed && (
        <>
          {url && (d.kind === "image" || d.kind === "asset") && (
            <img className="jiu-node-media" src={url} alt={d.title} draggable={false} />
          )}
          {url && d.kind === "video" && (
            <video className="jiu-node-media nodrag" src={url} controls preload="metadata" playsInline />
          )}
          {url && d.kind === "audio" && (
            <audio className="jiu-node-audio nodrag" src={url} controls preload="metadata" />
          )}
          {editing === "content" ? (
            <textarea
              className="nodrag jiu-node-edit" autoFocus rows={6} value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => { if (e.key === "Escape") setEditing(null); }}
            />
          ) : (
            d.content && (
              <div
                className="jiu-node-content"
                title="双击改内容"
                onDoubleClick={() => { setDraft(d.content); setEditing("content"); }}
              >
                {d.content}
              </div>
            )
          )}
          {d.status === "running" && <div className="jiu-node-progress"><i /></div>}
          {d.error && <div className="jiu-node-error">{d.error}</div>}
        </>
      )}
      <Handle type="source" position={Position.Right} className="jiu-handle" />
    </div>
  );
});

/* 分组框（借鉴 xyflow SubFlow + litegraph LGraphGroup：
   标题栏+半透明底+可拉伸，拖框整组移动，框本身不参与运行） */
export const JiuGroupNode = memo(function JiuGroupNode({ id, data, selected }: NodeProps) {
  const d = data as JiuNodeData;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const color = d.groupColor || "#ff7a1a";
  return (
    <div
      className={`jiu-group${selected ? " selected" : ""}`}
      style={{ borderColor: color, background: `${color}14` }}
    >
      <NodeResizer isVisible={Boolean(selected)} minWidth={300} minHeight={200} />
      <NodeToolbar isVisible={Boolean(selected)} position={Position.Top} offset={8}>
        <div className="node-toolbar nodrag">
          <button onClick={() => nodeAction(id, "run-group")}>▶ 运行整组</button>
          <button onClick={() => nodeAction(id, "ungroup")}>解组</button>
          <button onClick={() => nodeAction(id, "delete-group")}>删框（保留节点）</button>
        </div>
      </NodeToolbar>
      <div className="jiu-group-head" style={{ background: `${color}33` }}>
        {editing ? (
          <input
            className="nodrag jiu-node-edit" autoFocus value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => { nodeAction(id, "patch", { title: draft }); setEditing(false); }}
            onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
          />
        ) : (
          <span title="双击改组名" onDoubleClick={() => { setDraft(d.title); setEditing(true); }}>
            ▢ {d.title || "分组"}
          </span>
        )}
      </div>
    </div>
  );
});
