export type NodeKind = "text" | "image" | "video" | "audio" | "asset";
export type NodeStatus = "draft" | "ready" | "running" | "done" | "error";

export interface JiuNodeData extends Record<string, unknown> {
  kind: NodeKind;
  title: string;
  content: string;
  status: NodeStatus;
  /** IndexedDB media store id；媒体本体是 Blob，绝不 base64 进状态 */
  mediaId?: string;
  mediaName?: string;
  error?: string;
}

export interface ProjectDoc {
  id: string;
  name: string;
  styleName: string;
  mode: "manhua" | "short";
  nodes: unknown[];
  edges: unknown[];
  updatedAt: number;
}

export const KIND_LABEL: Record<NodeKind, string> = {
  text: "文本",
  image: "图片",
  video: "视频",
  audio: "音频",
  asset: "资产",
};

export const KIND_ICON: Record<NodeKind, string> = {
  text: "✎",
  image: "▦",
  video: "▶",
  audio: "♪",
  asset: "◆",
};

export const STATUS_LABEL: Record<NodeStatus, string> = {
  draft: "草稿",
  ready: "待生成",
  running: "生成中",
  done: "完成",
  error: "失败",
};

export function uid(prefix = "n"): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}
