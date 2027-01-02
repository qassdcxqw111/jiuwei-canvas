/* 画布专业版组件（2027-01-02）：对照开源画布一对一模仿再升级——
   React Flow（NodeToolbar/NodeResizer/helper lines）、ComfyUI
   （队列/节点库）、litegraph（右键菜单/快捷键）、Flowise/Langflow
   （节点库分类/模板）、tldraw（选择/对齐/手势）。只学功能交互，
   自研实现，未抄任何第三方代码，未引入新依赖。
   本文件只放选中即用的小组件（工具条/手柄/速建菜单/连线工具条）；
   节点库抽屉在 nodeLibrary.tsx 按需加载，不拖首屏。 */
import { useEffect, useRef, useState } from "react";

export type ProKind = "text" | "image" | "video" | "audio" | "stage3d" | "search";

export const PRO_KIND_LABEL: Record<ProKind, string> = {
  text: "文本",
  image: "图片",
  video: "视频",
  audio: "音频",
  stage3d: "导演台",
  search: "搜索",
};

export const NODE_COLORS = [
  "",
  "#5ea9b8",
  "#b06a86",
  "#d9a441",
  "#7fb069",
  "#8b7fd4",
  "#e0654f",
  "#94a3b8",
] as const;

export interface NodePreset {
  key: string;
  label: string;
  hint: string;
  kind: ProKind;
  title: string;
  prompt: string;
  content?: string;
  settings?: Record<string, string>;
}

/* 节点库预设：沿用现有六种节点类型组装，默认画风 3D国漫，
   不生成封面，出图仍走审核关。 */
export const NODE_PRESETS: NodePreset[] = [
  { key: "script", label: "剧本文本", hint: "场次/人物/台词/每镜时长", kind: "text", title: "剧本", prompt: "本集剧本：场次、人物（全员成年）、台词、每镜时长。默认画风 3D国漫。", content: "本集剧本：场次、人物（全员成年）、台词、每镜时长。默认画风 3D国漫。" },
  { key: "character", label: "角色设定", hint: "外观锁词：面部/发型/服装/标志物", kind: "text", title: "角色设定", prompt: "角色外观锁：面部轮廓、发型发色、五官、体型、服装主色、标志物。成年角色，3D国漫。", content: "角色外观锁：面部轮廓、发型发色、五官、体型、服装主色、标志物。成年角色，3D国漫。" },
  { key: "storyboard-text", label: "分镜脚本", hint: "逐镜景别/运镜/台词/时长", kind: "text", title: "分镜脚本", prompt: "逐镜写：镜号、景别、运镜、画面、台词/旁白、时长。每镜参考角色≤2+场景1+道具1。", content: "逐镜写：镜号、景别、运镜、画面、台词/旁白、时长。每镜参考角色≤2+场景1+道具1。" },
  { key: "fourview", label: "角色四视图", hint: "前后左右全身+面部特写同图", kind: "image", title: "角色四视图", prompt: "角色设定图：前后左右四视图全身+面部特写同图，同一角色同一服装，成年角色，纯色背景，3D国漫。", settings: { aspect: "16:9", model: "Muse 图片", styleName: "3D国漫" } },
  { key: "scene", label: "场景图", hint: "常驻场景空间与光影基准", kind: "image", title: "场景图", prompt: "常驻场景设定图：空间布局、出入口方位与光影基准，3D国漫，无人物。", settings: { aspect: "16:9", model: "Muse 图片", styleName: "3D国漫" } },
  { key: "shot", label: "分镜图", hint: "单镜画面，只挂必要参考", kind: "image", title: "分镜图", prompt: "本镜分镜图：只引用出场角色（≤2）+场景1+道具1，景别与动作写清，3D国漫。", settings: { aspect: "9:16", model: "Muse 图片", styleName: "3D国漫" } },
  { key: "shot-video", label: "逐镜视频", hint: "图生视频，动作运镜写清", kind: "video", title: "逐镜视频", prompt: "图生视频：动作、运镜、时长与台词对位，人物外观与参考图一致。", settings: { aspect: "9:16", duration: "5s", model: "Muse Video" } },
  { key: "voice", label: "配音台词", hint: "写要念的文本，点生成配音", kind: "audio", title: "配音", prompt: "" },
  { key: "search", label: "联网搜索", hint: "查资料/榜单/热点，结果落正文", kind: "search", title: "搜索", prompt: "" },
  { key: "desk", label: "3D 导演台", hint: "摆舞台/人物/机位/运镜", kind: "stage3d", title: "导演台", prompt: "" },
];

/* 拖线落空时按端口方向过滤可接类型（下游消费/上游供给）。 */
export function connectableKinds(
  fromKind: ProKind,
  side: "left" | "right",
): ProKind[] {
  if (side === "right") {
    switch (fromKind) {
      case "text":
        return ["image", "video", "audio", "text", "search"];
      case "image":
        return ["image", "video", "text"];
      case "video":
        return ["video", "image", "text", "audio"];
      case "audio":
        return ["video", "text", "audio"];
      case "search":
        return ["text", "image", "video"];
      case "stage3d":
        return ["image", "video", "text"];
    }
  }
  switch (fromKind) {
    case "text":
      return ["text", "search", "image"];
    case "image":
      return ["text", "image", "stage3d", "search"];
    case "video":
      return ["image", "text", "audio", "stage3d", "video"];
    case "audio":
      return ["text", "audio"];
    case "search":
      return ["text"];
    case "stage3d":
      return ["text", "image"];
  }
}

export function fuzzyMatch(query: string, text: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const t = text.toLowerCase();
  if (t.includes(q)) return true;
  let i = 0;
  for (const ch of t) {
    if (ch === q[i]) i += 1;
    if (i >= q.length) return true;
  }
  return false;
}

const btnCls =
  "min-h-9 shrink-0 rounded-full px-3 py-1.5 text-[13px] font-medium text-[var(--text)] transition-colors hover:bg-[var(--surface-alt)] disabled:opacity-40";
const sepCls = "h-4 w-px shrink-0 bg-[var(--border)]";

/* 选中浮动工具条（单选/多选共用）：复制、运行、运行下游、锁定、
   改色、折叠、置顶、分组、对齐、存模板、删除。位置由画布按
   选中框屏幕坐标定位，本组件只管按钮与色板展开。 */
export function SelectionToolbar({
  count,
  locked,
  collapsed,
  color,
  canRun,
  canRunDownstream,
  onCopy,
  onDelete,
  onToggleLock,
  onColor,
  onRun,
  onRunDownstream,
  onToggleCollapse,
  onBringFront,
  onGroup,
  onAlign,
  onDistribute,
  onSaveTemplate,
}: {
  count: number;
  locked: boolean;
  collapsed: boolean;
  color: string;
  canRun: boolean;
  canRunDownstream: boolean;
  onCopy: () => void;
  onDelete: () => void;
  onToggleLock: () => void;
  onColor: (color: string) => void;
  onRun: () => void;
  onRunDownstream: () => void;
  onToggleCollapse: () => void;
  onBringFront: () => void;
  onGroup: () => void;
  onAlign: (mode: "left" | "centerX" | "right" | "top" | "centerY" | "bottom") => void;
  onDistribute: (axis: "x" | "y") => void;
  onSaveTemplate: () => void;
}) {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [alignOpen, setAlignOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    setConfirmDelete(false);
    setPaletteOpen(false);
    setAlignOpen(false);
  }, [count]);
  return (
    <div
      role="toolbar"
      aria-label={count > 1 ? `已选 ${count} 个节点的操作工具条` : "选中节点的操作工具条"}
      className="relative flex max-w-[94vw] items-center gap-0.5 overflow-x-auto whitespace-nowrap rounded-full border border-[var(--border)] bg-[var(--surface)] px-1.5 py-1 shadow-xl [-webkit-overflow-scrolling:touch]"
      onPointerDown={(e) => e.stopPropagation()}
    >
      {count > 1 ? (
        <span className="shrink-0 px-2 text-xs font-semibold text-[var(--accent)]">
          已选 {count}
        </span>
      ) : null}
      <button type="button" aria-label="复制选中节点（快捷键 Ctrl 或 Cmd 加 D）" onClick={onCopy} className={btnCls}>
        复制
      </button>
      <button
        type="button"
        aria-label={count > 1 ? "运行选中的节点（加入队列，先预估费用）" : "运行此节点（快捷键 Ctrl 或 Cmd 加回车）"}
        disabled={!canRun}
        onClick={onRun}
        className={btnCls}
      >
        ▶ 运行
      </button>
      {count === 1 ? (
        <button
          type="button"
          aria-label="运行下游：把这个节点的全部下游节点加入队列（先预估费用）"
          disabled={!canRunDownstream}
          onClick={onRunDownstream}
          className={btnCls}
        >
          运行下游
        </button>
      ) : null}
      <span className={sepCls} aria-hidden="true" />
      <button
        type="button"
        aria-label={locked ? "解锁选中节点位置（快捷键 L）" : "锁定选中节点位置，锁定后不可拖动拉伸（快捷键 L）"}
        aria-pressed={locked}
        onClick={onToggleLock}
        className={btnCls}
      >
        {locked ? "🔓 解锁" : "🔒 锁定"}
      </button>
      <span className="relative shrink-0">
        <button
          type="button"
          aria-label="给选中节点改颜色标记"
          aria-expanded={paletteOpen}
          onClick={() => {
            setPaletteOpen((v) => !v);
            setAlignOpen(false);
          }}
          className={btnCls}
        >
          <span
            className="mr-1 inline-block size-3 rounded-full border border-[var(--border)] align-[-2px]"
            style={{ background: color || "transparent" }}
            aria-hidden="true"
          />
          改色
        </button>
        {paletteOpen ? (
          <span
            role="menu"
            aria-label="选择节点颜色"
            className="absolute left-1/2 top-full z-50 mt-2 flex -translate-x-1/2 gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface)] p-2 shadow-xl"
          >
            {NODE_COLORS.map((c) => (
              <button
                key={c || "none"}
                type="button"
                role="menuitemradio"
                aria-checked={color === c}
                aria-label={c ? `节点颜色 ${c}` : "清除节点颜色"}
                onClick={() => {
                  onColor(c);
                  setPaletteOpen(false);
                }}
                className="grid size-8 place-items-center rounded-full border border-[var(--border)] text-xs text-[var(--dim)]"
                style={{ background: c || "transparent" }}
              >
                {c ? "" : "无"}
              </button>
            ))}
          </span>
        ) : null}
      </span>
      {count === 1 ? (
        <button
          type="button"
          aria-label={collapsed ? "展开选中节点" : "折叠选中节点，只显标题"}
          aria-expanded={!collapsed}
          onClick={onToggleCollapse}
          className={btnCls}
        >
          {collapsed ? "展开" : "折叠"}
        </button>
      ) : null}
      <button type="button" aria-label="把选中节点置顶显示" onClick={onBringFront} className={btnCls}>
        置顶
      </button>
      {count > 1 ? (
        <>
          <button type="button" aria-label="把选中节点建成一个分组（快捷键 Ctrl 或 Cmd 加 G）" onClick={onGroup} className={btnCls}>
            分组
          </button>
          <span className="relative shrink-0">
            <button
              type="button"
              aria-label="对齐与分布选中节点"
              aria-expanded={alignOpen}
              onClick={() => {
                setAlignOpen((v) => !v);
                setPaletteOpen(false);
              }}
              className={btnCls}
            >
              对齐 ▾
            </button>
            {alignOpen ? (
              <span
                role="menu"
                aria-label="对齐方式"
                className="absolute left-1/2 top-full z-50 mt-2 block -translate-x-1/2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-1 shadow-xl"
              >
                {(
                  [
                    ["left", "左对齐"],
                    ["centerX", "水平居中"],
                    ["right", "右对齐"],
                    ["top", "顶对齐"],
                    ["centerY", "垂直居中"],
                    ["bottom", "底对齐"],
                  ] as const
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    role="menuitem"
                    aria-label={`把选中节点${label}`}
                    onClick={() => {
                      onAlign(mode);
                      setAlignOpen(false);
                    }}
                    className="block w-full rounded px-3 py-2 text-left text-[13px] text-[var(--text)] hover:bg-[var(--surface-alt)]"
                  >
                    {label}
                  </button>
                ))}
                {(
                  [
                    ["x", "水平等距分布"],
                    ["y", "垂直等距分布"],
                  ] as const
                ).map(([axis, label]) => (
                  <button
                    key={axis}
                    type="button"
                    role="menuitem"
                    aria-label={`把选中节点${label}（至少 3 个）`}
                    onClick={() => {
                      onDistribute(axis);
                      setAlignOpen(false);
                    }}
                    className="block w-full rounded px-3 py-2 text-left text-[13px] text-[var(--text)] hover:bg-[var(--surface-alt)]"
                  >
                    {label}
                  </button>
                ))}
              </span>
            ) : null}
          </span>
        </>
      ) : null}
      <button type="button" aria-label="把选中节点存为我的模板，可在节点库复用" onClick={onSaveTemplate} className={btnCls}>
        存模板
      </button>
      <span className={sepCls} aria-hidden="true" />
      {confirmDelete ? (
        <button
          type="button"
          aria-label={`确认删除选中的 ${count} 个节点（可按 Ctrl 加 Z 撤销）`}
          onClick={onDelete}
          className="min-h-9 shrink-0 rounded-full bg-[var(--accent)] px-3 py-1.5 text-[13px] font-semibold text-[var(--accent-text)]"
        >
          确认删除 {count} 个？
        </button>
      ) : (
        <button
          type="button"
          aria-label="删除选中节点"
          onClick={() => setConfirmDelete(true)}
          className={btnCls}
        >
          删除
        </button>
      )}
    </div>
  );
}

/* 节点拉伸手柄：四角+四边，选中且未锁定时出现。尺寸按缩放
   换算成屏幕恒定大小，手机上也抓得住。 */
export type ResizeDir = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

export function ResizeHandles({
  viewK,
  onResizeStart,
}: {
  viewK: number;
  onResizeStart: (dir: ResizeDir, e: React.PointerEvent) => void;
}) {
  const size = Math.max(10, 14 / Math.max(0.25, viewK));
  const half = size / 2;
  const dirs: { dir: ResizeDir; style: React.CSSProperties; cursor: string; label: string }[] = [
    { dir: "nw", style: { left: -half, top: -half }, cursor: "nwse-resize", label: "左上角" },
    { dir: "n", style: { left: `calc(50% - ${half}px)`, top: -half }, cursor: "ns-resize", label: "上边" },
    { dir: "ne", style: { right: -half, top: -half }, cursor: "nesw-resize", label: "右上角" },
    { dir: "e", style: { right: -half, top: `calc(50% - ${half}px)` }, cursor: "ew-resize", label: "右边" },
    { dir: "se", style: { right: -half, bottom: -half }, cursor: "nwse-resize", label: "右下角" },
    { dir: "s", style: { left: `calc(50% - ${half}px)`, bottom: -half }, cursor: "ns-resize", label: "下边" },
    { dir: "sw", style: { left: -half, bottom: -half }, cursor: "nesw-resize", label: "左下角" },
    { dir: "w", style: { left: -half, top: `calc(50% - ${half}px)` }, cursor: "ew-resize", label: "左边" },
  ];
  return (
    <>
      {dirs.map((d) => (
        <button
          key={d.dir}
          type="button"
          data-nodrag
          aria-label={`拉伸节点${d.label}：拖动改变节点宽高`}
          title="拖动拉伸节点"
          onPointerDown={(e) => {
            e.stopPropagation();
            e.preventDefault();
            onResizeStart(d.dir, e);
          }}
          className="absolute z-30 rounded-[3px] border-2 border-[var(--accent)] bg-[var(--surface)] shadow"
          style={{ ...d.style, width: size, height: size, cursor: d.cursor, touchAction: "none" }}
        />
      ))}
    </>
  );
}

/* 智能参考线（helper lines）：拖拽时与其它节点边/中心对齐吸附
   并高亮。坐标为世界坐标，渲染在世界层内，线宽屏幕恒定。 */
export interface HelperLine {
  axis: "x" | "y";
  pos: number;
  from: number;
  to: number;
}

export function HelperLines({ lines, viewK }: { lines: HelperLine[]; viewK: number }) {
  if (lines.length === 0) return null;
  const w = 1.5 / Math.max(0.25, viewK);
  return (
    <svg
      className="pointer-events-none absolute left-0 top-0 z-[900]"
      style={{ width: 1, height: 1, overflow: "visible" }}
      aria-hidden="true"
    >
      {lines.map((l, i) =>
        l.axis === "x" ? (
          <line key={i} x1={l.pos} y1={l.from} x2={l.pos} y2={l.to} stroke="#f472b6" strokeWidth={w} strokeDasharray={`${6 / viewK} ${4 / viewK}`} />
        ) : (
          <line key={i} x1={l.from} y1={l.pos} x2={l.to} y2={l.pos} stroke="#f472b6" strokeWidth={w} strokeDasharray={`${6 / viewK} ${4 / viewK}`} />
        ),
      )}
    </svg>
  );
}

/* 计算拖拽吸附：把移动节点矩形的左/中/右、上/中/下与其它节点
   对应线比对，阈值内吸附并给出参考线。候选过多时只比对视口
   附近由调用方预过滤，计算本身 O(n)。 */
export function computeSnap(
  rect: { x: number; y: number; w: number; h: number },
  others: { x: number; y: number; w: number; h: number }[],
  threshold: number,
): { dx: number; dy: number; lines: HelperLine[] } {
  let bestDx = 0;
  let bestDy = 0;
  let bestXDist = threshold + 1;
  let bestYDist = threshold + 1;
  const lines: HelperLine[] = [];
  const myXs = [rect.x, rect.x + rect.w / 2, rect.x + rect.w];
  const myYs = [rect.y, rect.y + rect.h / 2, rect.y + rect.h];
  for (const o of others) {
    const oXs = [o.x, o.x + o.w / 2, o.x + o.w];
    const oYs = [o.y, o.y + o.h / 2, o.y + o.h];
    for (const mx of myXs) {
      for (const ox of oXs) {
        const d = ox - mx;
        if (Math.abs(d) < bestXDist) {
          bestXDist = Math.abs(d);
          bestDx = d;
        }
      }
    }
    for (const my of myYs) {
      for (const oy of oYs) {
        const d = oy - my;
        if (Math.abs(d) < bestYDist) {
          bestYDist = Math.abs(d);
          bestDy = d;
        }
      }
    }
  }
  const dx = bestXDist <= threshold ? bestDx : 0;
  const dy = bestYDist <= threshold ? bestDy : 0;
  if (dx !== 0 || bestXDist === 0) {
    const snapped = [rect.x + dx, rect.x + dx + rect.w / 2, rect.x + dx + rect.w];
    for (const o of others) {
      for (const ox of [o.x, o.x + o.w / 2, o.x + o.w]) {
        if (snapped.some((sx) => Math.abs(sx - ox) < 0.6)) {
          lines.push({
            axis: "x",
            pos: ox,
            from: Math.min(rect.y + dy, o.y) - 24,
            to: Math.max(rect.y + dy + rect.h, o.y + o.h) + 24,
          });
        }
      }
    }
  }
  if (dy !== 0 || bestYDist === 0) {
    const snapped = [rect.y + dy, rect.y + dy + rect.h / 2, rect.y + dy + rect.h];
    for (const o of others) {
      for (const oy of [o.y, o.y + o.h / 2, o.y + o.h]) {
        if (snapped.some((sy) => Math.abs(sy - oy) < 0.6)) {
          lines.push({
            axis: "y",
            pos: oy,
            from: Math.min(rect.x + dx, o.x) - 24,
            to: Math.max(rect.x + dx + rect.w, o.x + o.w) + 24,
          });
        }
      }
    }
  }
  return { dx, dy, lines: lines.slice(0, 6) };
}

/* 双击速建 / 拖线落空菜单：搜索 + 最近使用 + 常用预设 + 基础类型。
   键盘上下+回车，Esc 关闭。 */
export function QuickCreateMenu({
  title,
  kinds,
  recentKinds,
  onPickKind,
  onPickPreset,
  onUpload,
  onClose,
}: {
  title: string;
  kinds: ProKind[];
  recentKinds: ProKind[];
  onPickKind: (kind: ProKind) => void;
  onPickPreset: (preset: NodePreset) => void;
  onUpload?: () => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  const presets = NODE_PRESETS.filter(
    (p) =>
      kinds.includes(p.kind) &&
      fuzzyMatch(query, `${p.label} ${p.hint} ${PRO_KIND_LABEL[p.kind]}`),
  );
  const orderedKinds = [
    ...recentKinds.filter((k) => kinds.includes(k)),
    ...kinds.filter((k) => !recentKinds.includes(k)),
  ].filter((k) => fuzzyMatch(query, `${PRO_KIND_LABEL[k]}节点 ${k}`));
  type Item = { key: string; label: string; sub: string; run: () => void };
  const items: Item[] = [
    ...presets.map((p) => ({
      key: `preset-${p.key}`,
      label: p.label,
      sub: p.hint,
      run: () => onPickPreset(p),
    })),
    ...orderedKinds.map((k) => ({
      key: `kind-${k}`,
      label: `${PRO_KIND_LABEL[k]}节点${recentKinds.includes(k) ? "（最近用过）" : ""}`,
      sub: "空白节点",
      run: () => onPickKind(k),
    })),
    ...(onUpload && fuzzyMatch(query, "上传文件")
      ? [{ key: "upload", label: "上传文件", sub: "图片/视频/音频/文本", run: onUpload }]
      : []),
  ];
  const activeItem = items[Math.min(active, Math.max(0, items.length - 1))];
  return (
    <div
      role="menu"
      aria-label={title}
      className="w-64 overflow-hidden rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] shadow-2xl"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <p className="px-3 pb-1 pt-2.5 text-xs font-semibold text-[var(--text)]">{title}</p>
      <input
        ref={inputRef}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setActive((v) => Math.min(v + 1, items.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((v) => Math.max(v - 1, 0));
          } else if (e.key === "Enter") {
            e.preventDefault();
            activeItem?.run();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
        }}
        placeholder="搜索节点类型…"
        aria-label="搜索要新建的节点类型"
        className="mx-2 mb-1.5 w-[calc(100%-16px)] rounded border border-[var(--border)] bg-[var(--bg)] px-2.5 py-2 text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
      />
      <div className="max-h-[46dvh] overflow-y-auto p-1.5">
        {items.length === 0 ? (
          <p className="px-2 py-3 text-sm text-[var(--dim)]">没有匹配的类型</p>
        ) : (
          items.map((item, i) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              aria-label={`${item.label}：${item.sub}`}
              onMouseEnter={() => setActive(i)}
              onClick={item.run}
              className={`block min-h-10 w-full rounded px-2.5 py-1.5 text-left ${
                i === Math.min(active, items.length - 1) ? "bg-[var(--surface-alt)]" : ""
              }`}
            >
              <span className="block truncate text-sm text-[var(--text)]">{item.label}</span>
              <span className="block truncate text-xs text-[var(--dim)]">{item.sub}</span>
            </button>
          ))
        )}
      </div>
      <button
        type="button"
        aria-label="取消新建节点"
        onClick={onClose}
        className="block w-full border-t border-[var(--border)] px-3 py-2 text-left text-sm text-[var(--dim)] hover:bg-[var(--surface-alt)]"
      >
        取消（Esc）
      </button>
    </div>
  );
}

/* 连线样式 */
export interface EdgeStyle {
  dash?: boolean;
  color?: string;
  width?: number;
  flow?: boolean;
  arrow?: boolean;
}

export function parseEdgeStyle(json: string | undefined): EdgeStyle {
  try {
    const v = JSON.parse(json || "{}") as EdgeStyle;
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/* 选中连线浮动小工具条：改标签/虚线/颜色/粗细/流动/箭头/反向/删除。 */
export function EdgeToolbar({
  label,
  style,
  onLabel,
  onStyle,
  onReverse,
  onDelete,
}: {
  label: string;
  style: EdgeStyle;
  onLabel: (label: string) => void;
  onStyle: (style: EdgeStyle) => void;
  onReverse: () => void;
  onDelete: () => void;
}) {
  const [draft, setDraft] = useState(label);
  useEffect(() => setDraft(label), [label]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  return (
    <div
      role="toolbar"
      aria-label="选中连线的操作工具条"
      className="flex max-w-[94vw] flex-wrap items-center justify-center gap-1 rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 shadow-xl"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (draft !== label) onLabel(draft.trim());
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") setDraft(label);
        }}
        placeholder="连线标签"
        aria-label="连线标签（回车或失焦保存）"
        maxLength={80}
        className="min-h-9 w-28 rounded-full border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-[13px] text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
      />
      <button
        type="button"
        aria-label={style.dash ? "连线改回实线" : "连线改成虚线"}
        aria-pressed={!!style.dash}
        onClick={() => onStyle({ ...style, dash: !style.dash })}
        className={btnCls}
      >
        {style.dash ? "实线" : "虚线"}
      </button>
      <span className="flex items-center gap-1 px-1" role="group" aria-label="连线颜色">
        {["", "#38bdf8", "#f472b6", "#fbbf24", "#4ade80", "#a78bfa", "#f87171"].map((c) => (
          <button
            key={c || "default"}
            type="button"
            aria-label={c ? `连线颜色 ${c}` : "连线默认颜色（按来源类型）"}
            aria-pressed={(style.color ?? "") === c}
            onClick={() => onStyle({ ...style, color: c || undefined })}
            className={`grid size-7 place-items-center rounded-full border text-[10px] text-[var(--dim)] ${
              (style.color ?? "") === c ? "border-[var(--accent)]" : "border-[var(--border)]"
            }`}
            style={{ background: c || "transparent" }}
          >
            {c ? "" : "默"}
          </button>
        ))}
      </span>
      <span className="flex items-center gap-0.5" role="group" aria-label="连线粗细">
        {[
          [1.6, "细"],
          [2.4, "中"],
          [3.6, "粗"],
        ].map(([w, labelText]) => (
          <button
            key={w}
            type="button"
            aria-label={`连线粗细${labelText}`}
            aria-pressed={(style.width ?? 2.4) === w}
            onClick={() => onStyle({ ...style, width: w as number })}
            className={`${btnCls} px-2 ${(style.width ?? 2.4) === w ? "bg-[var(--surface-alt)]" : ""}`}
          >
            {labelText}
          </button>
        ))}
      </span>
      <button
        type="button"
        aria-label={style.flow ? "关闭这条连线的流动动画" : "打开这条连线的流动动画"}
        aria-pressed={!!style.flow}
        onClick={() => onStyle({ ...style, flow: !style.flow })}
        className={btnCls}
      >
        流动{style.flow ? "开" : "关"}
      </button>
      <button
        type="button"
        aria-label={style.arrow === false ? "显示连线箭头" : "隐藏连线箭头"}
        aria-pressed={style.arrow !== false}
        onClick={() => onStyle({ ...style, arrow: style.arrow === false })}
        className={btnCls}
      >
        箭头{style.arrow === false ? "关" : "开"}
      </button>
      <button type="button" aria-label="反向这条连线（交换来源与目标）" onClick={onReverse} className={btnCls}>
        反向
      </button>
      {confirmDelete ? (
        <button
          type="button"
          aria-label="确认删除这条连线（可按 Ctrl 加 Z 撤销）"
          onClick={onDelete}
          className="min-h-9 shrink-0 rounded-full bg-[var(--accent)] px-3 py-1.5 text-[13px] font-semibold text-[var(--accent-text)]"
        >
          确认删除？
        </button>
      ) : (
        <button type="button" aria-label="删除这条连线" onClick={() => setConfirmDelete(true)} className={btnCls}>
          删除
        </button>
      )}
    </div>
  );
}
