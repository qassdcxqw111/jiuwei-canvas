export type NodeKind = "text" | "image" | "video" | "audio" | "asset" | "group";
export type NodeStatus = "draft" | "ready" | "running" | "done" | "error";

/** 节点历史版本（借鉴 ComfyUI 历史：每次生成留一版，可回退） */
export interface NodeVersion {
  at: number;
  content?: string;
  mediaId?: string;
  mediaName?: string;
  note?: string;
}

export interface JiuNodeData extends Record<string, unknown> {
  kind: NodeKind;
  title: string;
  content: string;
  status: NodeStatus;
  /** IndexedDB media store id；媒体本体是 Blob，绝不 base64 进状态 */
  mediaId?: string;
  mediaName?: string;
  error?: string;
  /** ComfyUI/litegraph 执行模式：静音=不跑且下游拿不到；旁路=不跑但上游直通下游 */
  muted?: boolean;
  bypass?: boolean;
  /** 固定（P）：不可拖动；折叠（Alt+C）：只剩标题 */
  pinned?: boolean;
  collapsed?: boolean;
  color?: string;
  note?: string;
  /** 生成参数 */
  voice?: string;
  speed?: number;
  duration?: number;
  aspect?: string;
  size?: string;
  /** 异步任务与进度（生视频轮询） */
  taskId?: string;
  progress?: string;
  /** 上次成功运行的输入指纹：整链只重跑变化的节点（ComfyUI 缓存口径） */
  inputHash?: string;
  versions?: NodeVersion[];
  groupColor?: string;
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
  text: "文本", image: "图片", video: "视频", audio: "音频", asset: "资产", group: "分组",
};

export const KIND_ICON: Record<NodeKind, string> = {
  text: "✎", image: "▦", video: "▶", audio: "♪", asset: "◆", group: "▢",
};

export const KIND_COLOR: Record<NodeKind, string> = {
  text: "#4da3ff", image: "#ff7a1a", video: "#b06bff",
  audio: "#2ecc71", asset: "#ffb020", group: "#8a93a5",
};

export const STATUS_LABEL: Record<NodeStatus, string> = {
  draft: "草稿", ready: "待生成", running: "生成中", done: "完成", error: "失败",
};

/** 节点库模板（借鉴 Flowise/Langflow 模板库：预置漫剧流水线节点） */
export interface NodeTemplate {
  id: string;
  kind: Exclude<NodeKind, "group">;
  title: string;
  content: string;
  desc: string;
}

export const NODE_TEMPLATES: NodeTemplate[] = [
  { id: "tpl-logline", kind: "text", title: "立项：一句话故事", content: "主角（成年）+ 目标 + 冲突 + 立意，一句话说清。", desc: "立项" },
  { id: "tpl-character", kind: "asset", title: "角色定妆", content: "成年面孔，全身定妆图：发型、服装、标志物写死，后续每镜引用本节点锁一致性。", desc: "资产" },
  { id: "tpl-scene", kind: "asset", title: "场景空镜", content: "无人物空镜：地点、时段、光线、标志建筑，后续每镜引用本节点。", desc: "资产" },
  { id: "tpl-prop", kind: "asset", title: "道具信物", content: "关键道具特写：材质、刻痕、颜色，全剧不换样。", desc: "资产" },
  { id: "tpl-shot", kind: "text", title: "分镜脚本", content: "景别+机位+动作受力链+台词。生图提示词：… 台词：「…」", desc: "分镜" },
  { id: "tpl-image", kind: "image", title: "分镜生图", content: "竖屏构图，成年面孔，动作落点清晰。", desc: "生图" },
  { id: "tpl-video", kind: "video", title: "图生视频", content: "镜头缓慢推进，人物动作连贯，击中瞬间顿挫，结尾定格。", desc: "生视频" },
  { id: "tpl-voice", kind: "audio", title: "角色配音", content: "在这里写要念的台词，一句一行。", desc: "配音" },
  { id: "tpl-narrate", kind: "audio", title: "旁白", content: "旁白文案写这里，语速平稳。", desc: "配音" },
  { id: "tpl-check", kind: "text", title: "合规自查", content: "全员成年、无军事符号、无血腥特写、打斗卸械不伤人、AI 标识片头。逐项核对后标完成。", desc: "质检" },
];

export function uid(prefix = "n"): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** 简单字符串指纹（只判变化，不做安全用途） */
export function hashText(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
