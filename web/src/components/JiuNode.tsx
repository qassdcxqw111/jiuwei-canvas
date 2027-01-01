import { memo, useEffect, useState } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { KIND_ICON, KIND_LABEL, STATUS_LABEL, type JiuNodeData } from "../lib/types";
import { mediaObjectUrl } from "../lib/db";

/* 自定义节点：memo + 模块级注册（借鉴 React Flow 官方性能做法：
   nodeTypes 定义在组件外、节点组件 memo，拖动时只重渲染被拖的节点）。
   媒体只存 mediaId，显示时从 IndexedDB 取 Blob 转 objectURL。 */
export const JiuNode = memo(function JiuNode({ data, selected }: NodeProps) {
  const d = data as JiuNodeData;
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    if (d.mediaId) void mediaObjectUrl(d.mediaId).then((u) => alive && setUrl(u));
    else setUrl(null);
    return () => { alive = false; };
  }, [d.mediaId]);

  return (
    <div className={`jiu-node kind-${d.kind}${selected ? " selected" : ""}`}>
      <Handle type="target" position={Position.Left} className="jiu-handle" />
      <div className="jiu-node-head">
        <span className="jiu-node-kind">{KIND_ICON[d.kind]} {KIND_LABEL[d.kind]}</span>
        <span className={`jiu-node-status st-${d.status}`}>{STATUS_LABEL[d.status]}</span>
      </div>
      <div className="jiu-node-title">{d.title || "未命名"}</div>
      {url && d.kind === "image" && <img className="jiu-node-media" src={url} alt={d.title} draggable={false} />}
      {url && d.kind === "video" && <video className="jiu-node-media nodrag" src={url} controls preload="metadata" />}
      {url && d.kind === "audio" && <audio className="jiu-node-audio nodrag" src={url} controls preload="metadata" />}
      {d.content && <div className="jiu-node-content">{d.content}</div>}
      {d.error && <div className="jiu-node-error">{d.error}</div>}
      <Handle type="source" position={Position.Right} className="jiu-handle" />
    </div>
  );
});
