import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  MiniMap,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  addEdge,
  reconnectEdge,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type FinalConnectionState,
  type Node,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { JiuGroupNode, JiuNode } from "./components/JiuNode";
import { JiuEdge } from "./components/JiuEdge";
import { LazyPanel, type Decision } from "./components/LazyPanel";
import { StylePanel } from "./components/StylePanel";
import { SettingsPanel } from "./components/SettingsPanel";
import {
  CommandPalette,
  NodeLibrary,
  QueuePanel,
  StoryboardPanel,
  type HistoryEntry,
  type RunJob,
} from "./components/Panels";
import { styleByName } from "./data/styles";
import {
  loadProviderConfigs,
  saveProviderConfigs,
  usableList,
  type Channel,
  type ProviderConfig,
} from "./data/providers";
import {
  ApiError,
  blobToDataUri,
  chatComplete,
  generateImage,
  generateVideo,
  synthesizeSpeech,
} from "./lib/api";
import {
  deleteMedia,
  deleteProject,
  listProjects,
  loadMedia,
  loadProject,
  saveMedia,
  saveProject,
} from "./lib/db";
import {
  KIND_COLOR,
  KIND_LABEL,
  NODE_TEMPLATES,
  STATUS_LABEL,
  hashText,
  uid,
  type JiuNodeData,
  type NodeKind,
  type NodeStatus,
  type NodeTemplate,
  type ProjectDoc,
} from "./lib/types";

/* 九尾网页版 v2：一对一模仿开源节点画布补齐——
   xyflow 官方示例（NodeToolbar/NodeResizer/SubFlow 分组/拖线落空建节点/
   防环校验/节点库拖拽）、ComfyUI+litegraph（运行队列与历史/Ctrl+Enter/
   Ctrl+G 分组/Ctrl+M 静音/Ctrl+B 旁路/Alt+C 折叠/P 固定/L 藏线/
   双击速搜/只重跑变化节点）、Flowise/Langflow（节点库+模板/分镜表）。
   只学功能交互，不抄受限代码。 */
const nodeTypes = { jiu: JiuNode, group: JiuGroupNode };
const edgeTypes = { jiu: JiuEdge };
const defaultEdgeOptions = {
  type: "jiu",
  markerEnd: { type: MarkerType.ArrowClosed, color: "#ff7a1a", width: 18, height: 18 },
};
const LANES: Exclude<NodeKind, "group">[] = ["text", "asset", "image", "video", "audio"];
const HISTORY_KEY = "jiuwei-web-history-v1";

type JNode = Node<JiuNodeData>;
type PanelKind = "lazy" | "style" | "settings" | "help" | "queue" | "shots" | "library" | "palette" | "more" | null;

function makeNode(kind: NodeKind, title: string, content: string, x: number, y: number): JNode {
  return {
    id: uid(kind),
    type: kind === "group" ? "group" : "jiu",
    position: { x, y },
    style: kind === "group" ? { width: 640, height: 480 } : { width: 240 },
    data: {
      kind, title, content, status: "draft",
      ...(kind === "video" ? { duration: 5, aspect: "9:16" } : {}),
      ...(kind === "audio" ? { voice: "anna", speed: 1 } : {}),
      ...(kind === "image" ? { size: "768x1344" } : {}),
    },
  };
}

/** 父节点必须排在子节点前面（xyflow SubFlow 要求） */
function parentsFirst(nodes: JNode[]): JNode[] {
  const groups = nodes.filter((n) => n.data.kind === "group");
  const rest = nodes.filter((n) => n.data.kind !== "group");
  return [...groups, ...rest];
}

function demoProject(): { nodes: JNode[]; edges: Edge[] } {
  const nodes = [
    makeNode("text", "立项：《桥上卸剑》", "修桥匠用一根缆绳卸掉所有人的兵器，守一座桥。立意：止戈守护。", 40, 180),
    makeNode("asset", "角色：陆横江（27岁）", "修桥匠，沉稳，缆法卸械不伤人。点「生成定妆图」锁定一致性。", 380, 60),
    makeNode("asset", "场景：横江索桥", "清晨云雾，木石索桥，远山层叠。", 380, 340),
    makeNode("text", "镜1 分镜", "生图提示词：全景，索桥横跨江面，陆横江立于桥心，缆绳垂落。台词：「桥在，路就在。」", 720, 180),
    makeNode("image", "镜1 生图", "索桥桥心，修桥匠手持缆绳，晨雾，竖屏构图", 1060, 180),
    makeNode("video", "镜1 视频", "镜头缓慢推进，缆绳轻摆，江雾流动，结尾定格。", 1400, 180),
    makeNode("audio", "镜1 配音", "桥在，路就在。", 1060, 480),
  ];
  const link = (a: number, b: number): Edge => ({
    id: uid("e"), source: nodes[a].id, target: nodes[b].id, ...defaultEdgeOptions,
  });
  return { nodes, edges: [link(0, 1), link(0, 2), link(1, 3), link(2, 3), link(3, 4), link(4, 5), link(3, 6)] };
}

function loadHistory(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (raw) return JSON.parse(raw) as HistoryEntry[];
  } catch { /* 忽略 */ }
  return [];
}

function CanvasApp() {
  const [nodes, setNodes, onNodesChange] = useNodesState<JNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [projectId, setProjectId] = useState("");
  const [projectName, setProjectName] = useState("未命名项目");
  const [styleName, setStyleName] = useState("3D国漫");
  const [projects, setProjects] = useState<ProjectDoc[]>([]);
  const [layout, setLayout] = useState<"panorama" | "swimlane">("panorama");
  const [panel, setPanel] = useState<PanelKind>(null);
  const [configs, setConfigs] = useState<Record<string, ProviderConfig>>(() => loadProviderConfigs());
  const [toast, setToast] = useState("");
  const [saveState, setSaveState] = useState("本地保存");
  const [search, setSearch] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; nodeId?: string; flowX: number; flowY: number } | null>(null);
  const [quickAdd, setQuickAdd] = useState<{
    x: number; y: number; flowX: number; flowY: number;
    fromId?: string; fromType?: string;
  } | null>(null);
  const [quickQ, setQuickQ] = useState("");
  const [jobs, setJobs] = useState<RunJob[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>(() => loadHistory());
  const [linksVisible, setLinksVisible] = useState(true);
  const [runAll, setRunAll] = useState(false);
  const flow = useReactFlow();
  const loadedRef = useRef(false);
  const panoramaRef = useRef<Map<string, { x: number; y: number; parentId?: string }>>(new Map());
  const historyRef = useRef<{ nodes: JNode[]; edges: Edge[] }[]>([]);
  const futureRef = useRef<{ nodes: JNode[]; edges: Edge[] }[]>([]);
  const clipboardRef = useRef<JNode[]>([]);
  const importRef = useRef<HTMLInputElement>(null);
  const uploadRef = useRef<HTMLInputElement>(null);
  const nodesRef = useRef<JNode[]>([]);
  const edgesRef = useRef<Edge[]>([]);
  const jobsRef = useRef<RunJob[]>([]);
  const processingRef = useRef(false);
  const abortRef = useRef<Map<string, AbortController>>(new Map());
  nodesRef.current = nodes;
  edgesRef.current = edges;
  jobsRef.current = jobs;

  const selectedNodes = useMemo(() => nodes.filter((n) => n.selected), [nodes]);
  const selected = selectedNodes.length === 1 ? selectedNodes[0] : null;
  const selectedEdge = useMemo(() => edges.find((e) => e.selected) ?? null, [edges]);
  const style = styleByName(styleName);
  const coarse = useMemo(
    () => typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches,
    [],
  );
  const doneCount = nodes.filter((n) => n.data.kind !== "group" && n.data.status === "done").length;
  const totalCount = nodes.filter((n) => n.data.kind !== "group").length;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(""), 4200);
  }, []);

  const absPos = useCallback((n: JNode, all: JNode[] = nodesRef.current) => {
    if (!n.parentId) return { ...n.position };
    const parent = all.find((x) => x.id === n.parentId);
    return parent
      ? { x: parent.position.x + n.position.x, y: parent.position.y + n.position.y }
      : { ...n.position };
  }, []);

  /* ---------- 本地持久化 ---------- */
  useEffect(() => {
    void (async () => {
      const list = await Promise.race([
        listProjects().catch(() => [] as ProjectDoc[]),
        new Promise<ProjectDoc[]>((r) => window.setTimeout(() => r([]), 1500)),
      ]);
      setProjects(list);
      const first = list[0];
      if (first) {
        setProjectId(first.id);
        setProjectName(first.name);
        setStyleName(first.styleName || "3D国漫");
        setNodes(parentsFirst((first.nodes as JNode[]) ?? []));
        setEdges((first.edges as Edge[]) ?? []);
      } else {
        const demo = demoProject();
        setProjectId(uid("proj"));
        setProjectName("示例：《桥上卸剑》");
        setNodes(demo.nodes);
        setEdges(demo.edges);
      }
      loadedRef.current = true;
      window.setTimeout(() => flow.fitView({ padding: 0.15 }), 80);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!loadedRef.current || !projectId) return;
    setSaveState("保存中…");
    const t = window.setTimeout(() => {
      void Promise.race([
        saveProject({
          id: projectId, name: projectName, styleName, mode: "manhua",
          nodes: nodes as unknown[], edges: edges as unknown[], updatedAt: Date.now(),
        }),
        new Promise((_, reject) => window.setTimeout(() => reject(new Error("timeout")), 4000)),
      ]).then(async () => {
        setSaveState(`已存 ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`);
        setProjects(await listProjects().catch(() => []));
      }).catch(() => setSaveState("保存失败，先导出备份"));
    }, 600);
    return () => window.clearTimeout(t);
  }, [nodes, edges, projectName, styleName, projectId]);

  useEffect(() => saveProviderConfigs(configs), [configs]);
  useEffect(() => {
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(0, 50))); } catch { /* 忽略 */ }
  }, [history]);

  /* ---------- 撤销/重做 ---------- */
  const snapshot = useCallback(() => {
    historyRef.current.push({ nodes: structuredClone(nodesRef.current), edges: structuredClone(edgesRef.current) });
    if (historyRef.current.length > 80) historyRef.current.shift();
    futureRef.current = [];
  }, []);

  const undo = useCallback(() => {
    const prev = historyRef.current.pop();
    if (!prev) { showToast("没有可撤销的了"); return; }
    futureRef.current.push({ nodes: structuredClone(nodesRef.current), edges: structuredClone(edgesRef.current) });
    setNodes(prev.nodes); setEdges(prev.edges);
  }, [setEdges, setNodes, showToast]);

  const redo = useCallback(() => {
    const next = futureRef.current.pop();
    if (!next) { showToast("没有可重做的了"); return; }
    historyRef.current.push({ nodes: structuredClone(nodesRef.current), edges: structuredClone(edgesRef.current) });
    setNodes(next.nodes); setEdges(next.edges);
  }, [setEdges, setNodes, showToast]);

  /* ---------- 节点基础操作 ---------- */
  const patchNode = useCallback((id: string, part: Partial<JiuNodeData>) => {
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...part } } : n)));
  }, [setNodes]);

  const addNodeAt = useCallback((
    kind: NodeKind, title: string, content: string, at: { x: number; y: number },
  ): JNode => {
    const node = makeNode(kind, title, content, at.x, at.y);
    setNodes((ns) => parentsFirst([...ns.map((n) => ({ ...n, selected: false })), { ...node, selected: true }]));
    return node;
  }, [setNodes]);

  const addNode = useCallback((kind: Exclude<NodeKind, "group">, at?: { x: number; y: number }) => {
    snapshot();
    const pos = at ?? flow.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
    addNodeAt(kind, `新${KIND_LABEL[kind]}节点`, "", { x: pos.x - 120, y: pos.y - 60 });
  }, [addNodeAt, flow, snapshot]);

  const addTemplate = useCallback((t: NodeTemplate, at?: { x: number; y: number }) => {
    snapshot();
    const pos = at ?? flow.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
    addNodeAt(t.kind, t.title, t.content, { x: pos.x - 120, y: pos.y - 60 });
    showToast(`已添加模板「${t.title}」`);
  }, [addNodeAt, flow, showToast, snapshot]);

  /* 解组：子节点恢复绝对坐标（保留节点） */
  const ungroup = useCallback((groupId: string, withSnapshot = true) => {
    if (withSnapshot) snapshot();
    setNodes((ns) => {
      const group = ns.find((n) => n.id === groupId);
      if (!group) return ns;
      return ns
        .filter((n) => n.id !== groupId)
        .map((n) => n.parentId === groupId
          ? { ...n, parentId: undefined, extent: undefined,
              position: { x: group.position.x + n.position.x, y: group.position.y + n.position.y } }
          : n);
    });
  }, [setNodes, snapshot]);

  /* 删除：分组只删框；普通节点删时连线自动绕接（ComfyUI keep links） */
  const deleteNodes = useCallback((ids: string[]) => {
    if (!ids.length) return;
    snapshot();
    const all = nodesRef.current;
    const groupIds = ids.filter((id) => all.find((n) => n.id === id)?.data.kind === "group");
    const realIds = ids.filter((id) => !groupIds.includes(id));
    for (const gid of groupIds) ungroup(gid, false);
    if (realIds.length) {
      setEdges((es) => {
        const kept = es.filter((e) => !realIds.includes(e.source) && !realIds.includes(e.target));
        const bypass: Edge[] = [];
        for (const id of realIds) {
          const ins = es.filter((e) => e.target === id && !realIds.includes(e.source));
          const outs = es.filter((e) => e.source === id && !realIds.includes(e.target));
          for (const i of ins) for (const o of outs) {
            if (i.source !== o.target && !kept.some((e) => e.source === i.source && e.target === o.target))
              bypass.push({ id: uid("e"), source: i.source, target: o.target, ...defaultEdgeOptions });
          }
        }
        return [...kept, ...bypass];
      });
      setNodes((ns) => ns.filter((n) => !realIds.includes(n.id)));
    }
  }, [setEdges, setNodes, snapshot, ungroup]);

  const duplicateNodes = useCallback((list: JNode[]) => {
    const real = list.filter((n) => n.data.kind !== "group");
    if (!real.length) return;
    snapshot();
    const all = nodesRef.current;
    const copies = real.map((n) => {
      const p = absPos(n, all);
      return {
        ...structuredClone(n), id: uid(n.data.kind), parentId: undefined, extent: undefined,
        position: { x: p.x + 44, y: p.y + 44 }, selected: true,
        data: { ...structuredClone(n.data), status: "draft" as NodeStatus, inputHash: undefined },
      };
    });
    setNodes((ns) => parentsFirst([...ns.map((n) => ({ ...n, selected: false })), ...copies]));
  }, [absPos, setNodes, snapshot]);

  /* 分组（Ctrl+G）：选中节点包进分组框，子坐标转相对 */
  const groupSelected = useCallback(() => {
    const sel = nodesRef.current.filter((n) => n.selected && n.data.kind !== "group" && !n.parentId);
    if (sel.length < 2) { showToast("先框选至少 2 个未分组节点再按 Ctrl+G"); return; }
    snapshot();
    const pad = 36;
    const minX = Math.min(...sel.map((n) => n.position.x)) - pad;
    const minY = Math.min(...sel.map((n) => n.position.y)) - pad - 34;
    const maxX = Math.max(...sel.map((n) => n.position.x + (Number(n.style?.width) || 240))) + pad;
    const maxY = Math.max(...sel.map((n) => n.position.y + 210)) + pad;
    const group = makeNode("group", `分组 ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`, "", minX, minY);
    group.style = { width: maxX - minX, height: maxY - minY };
    group.data.groupColor = "#ff7a1a";
    const selIds = new Set(sel.map((n) => n.id));
    setNodes((ns) => parentsFirst([
      { ...group, selected: true },
      ...ns.map((n) => selIds.has(n.id)
        ? { ...n, parentId: group.id, selected: false,
            position: { x: n.position.x - minX, y: n.position.y - minY } }
        : { ...n, selected: false }),
    ]));
    showToast(`已分组 ${sel.length} 个节点，拖框整组移动`);
  }, [setNodes, showToast, snapshot]);

  /* 对齐 / 分布（借鉴 xyflow helper lines 的整理口径，按钮版） */
  const alignSelected = useCallback((mode: "left" | "top" | "dist-x" | "dist-y") => {
    const sel = nodesRef.current.filter((n) => n.selected && n.data.kind !== "group");
    if (sel.length < 2) return;
    snapshot();
    const all = nodesRef.current;
    const abs = new Map(sel.map((n) => [n.id, absPos(n, all)]));
    const target = new Map<string, { x: number; y: number }>();
    if (mode === "left") {
      const x = Math.min(...sel.map((n) => abs.get(n.id)!.x));
      sel.forEach((n) => target.set(n.id, { x, y: abs.get(n.id)!.y }));
    } else if (mode === "top") {
      const y = Math.min(...sel.map((n) => abs.get(n.id)!.y));
      sel.forEach((n) => target.set(n.id, { x: abs.get(n.id)!.x, y }));
    } else {
      const axis = mode === "dist-x" ? "x" : "y";
      const sorted = [...sel].sort((a, b) => abs.get(a.id)![axis] - abs.get(b.id)![axis]);
      const first = abs.get(sorted[0].id)![axis];
      const last = abs.get(sorted[sorted.length - 1].id)![axis];
      const step = sorted.length > 1 ? (last - first) / (sorted.length - 1) : 0;
      sorted.forEach((n, i) => {
        const p = { ...abs.get(n.id)! };
        p[axis] = first + step * i;
        target.set(n.id, p);
      });
    }
    setNodes((ns) => ns.map((n) => {
      const t = target.get(n.id);
      if (!t) return n;
      if (!n.parentId) return { ...n, position: t };
      const parent = ns.find((x) => x.id === n.parentId);
      return parent
        ? { ...n, position: { x: t.x - parent.position.x, y: t.y - parent.position.y } }
        : { ...n, position: t };
    }));
  }, [absPos, setNodes, snapshot]);

  const toggleFlag = useCallback((ids: string[], flag: "muted" | "bypass" | "collapsed" | "pinned") => {
    if (!ids.length) return;
    snapshot();
    setNodes((ns) => ns.map((n) => {
      if (!ids.includes(n.id) || n.data.kind === "group") return n;
      const next = !n.data[flag];
      return {
        ...n,
        draggable: flag === "pinned" ? !next : n.draggable,
        data: { ...n.data, [flag]: next,
          ...(flag === "muted" && next ? { bypass: false } : {}),
          ...(flag === "bypass" && next ? { muted: false } : {}) },
      };
    }));
  }, [setNodes, snapshot]);

  /* ---------- 布局：全景 / 泳道 / 一键整理（拓扑分层） ---------- */
  const applyLayout = useCallback((next: "panorama" | "swimlane") => {
    if (next === layout) { flow.fitView({ padding: 0.15 }); return; }
    snapshot();
    if (next === "swimlane") {
      panoramaRef.current = new Map(nodesRef.current.map((n) => [n.id, { ...n.position, parentId: n.parentId }]));
      const counters = new Map<NodeKind, number>();
      setNodes((ns) => {
        const groups = ns.filter((n) => n.data.kind === "group");
        const groupPos = new Map(groups.map((g) => [g.id, g.position]));
        return ns
          .filter((n) => n.data.kind !== "group")
          .map((n) => {
            const col = LANES.indexOf(n.data.kind as Exclude<NodeKind, "group">);
            const row = counters.get(n.data.kind) ?? 0;
            counters.set(n.data.kind, row + 1);
            void groupPos;
            return { ...n, parentId: undefined, extent: undefined,
              position: { x: 40 + col * 340, y: 40 + row * 250 } };
          });
      });
      showToast("泳道模式：分组框先收起，切回全景恢复");
    } else {
      setNodes((ns) => {
        const restored = ns.map((n) => {
          const p = panoramaRef.current.get(n.id);
          return p ? { ...n, position: { x: p.x, y: p.y }, parentId: p.parentId } : n;
        });
        /* 分组框在泳道里被收起的，按子节点包围盒重建 */
        const parentIds = new Set(restored.map((n) => n.parentId).filter(Boolean) as string[]);
        const missing = [...parentIds].filter((id) => !restored.some((n) => n.id === id));
        const rebuilt: JNode[] = missing.map((id) => {
          const kids = restored.filter((n) => n.parentId === id);
          const g = makeNode("group", "分组（恢复）", "", 0, 0);
          g.id = id;
          const minX = Math.min(...kids.map((k) => k.position.x)) - 36;
          const minY = Math.min(...kids.map((k) => k.position.y)) - 70;
          g.position = { x: minX, y: minY };
          g.style = {
            width: Math.max(...kids.map((k) => k.position.x + 240)) - minX + 36,
            height: Math.max(...kids.map((k) => k.position.y + 210)) - minY + 36,
          };
          return g;
        });
        return parentsFirst([...rebuilt, ...restored]);
      });
    }
    setLayout(next);
    window.setTimeout(() => flow.fitView({ padding: 0.12 }), 60);
  }, [flow, layout, setNodes, showToast, snapshot]);

  /* 一键整理：按拓扑深度分层、层内按上游重心排序（dagre 式分层，自实现） */
  const autoLayout = useCallback(() => {
    const all = nodesRef.current.filter((n) => n.data.kind !== "group");
    if (!all.length) return;
    snapshot();
    const ids = new Set(all.map((n) => n.id));
    const depth = new Map<string, number>();
    const visit = (id: string, seen: Set<string>): number => {
      if (depth.has(id)) return depth.get(id)!;
      if (seen.has(id)) return 0;
      seen.add(id);
      const ups = edgesRef.current.filter((e) => e.target === id && ids.has(e.source));
      const d = ups.length ? Math.max(...ups.map((e) => visit(e.source, seen))) + 1 : 0;
      depth.set(id, d);
      return d;
    };
    all.forEach((n) => visit(n.id, new Set()));
    const layers = new Map<number, JNode[]>();
    all.forEach((n) => {
      const d = depth.get(n.id) ?? 0;
      layers.set(d, [...(layers.get(d) ?? []), n]);
    });
    const pos = new Map<string, { x: number; y: number }>();
    [...layers.keys()].sort((a, b) => a - b).forEach((d) => {
      const layer = layers.get(d)!;
      layer.sort((a, b) => {
        const bary = (n: JNode) => {
          const ups = edgesRef.current.filter((e) => e.target === n.id && pos.has(e.source));
          return ups.length
            ? ups.reduce((s, e) => s + pos.get(e.source)!.y, 0) / ups.length
            : absPos(n, nodesRef.current).y;
        };
        return bary(a) - bary(b);
      });
      layer.forEach((n, i) => pos.set(n.id, { x: 40 + d * 360, y: 40 + i * 260 }));
    });
    setNodes((ns) => {
      const groups = new Map(ns.filter((n) => n.data.kind === "group").map((g) => [g.id, g]));
      return parentsFirst(ns.map((n) => {
        const p = pos.get(n.id);
        if (!p) return n;
        if (!n.parentId) return { ...n, position: p };
        const parent = groups.get(n.parentId);
        return parent
          ? { ...n, position: { x: p.x - parent.position.x, y: p.y - parent.position.y } }
          : { ...n, position: p };
      }));
    });
    window.setTimeout(() => flow.fitView({ padding: 0.12 }), 60);
    showToast("已按流水线方向整理（Ctrl+Z 可撤销）");
  }, [absPos, flow, setNodes, showToast, snapshot]);

  /* ---------- 连线：防自连/重复/成环/连分组 ---------- */
  const createsCycle = useCallback((source: string, target: string): boolean => {
    const stack = [target];
    const seen = new Set<string>();
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === source) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      edgesRef.current.filter((e) => e.source === cur).forEach((e) => stack.push(e.target));
    }
    return false;
  }, []);

  const isValidConnection = useCallback((c: Connection | Edge) => {
    if (!c.source || !c.target || c.source === c.target) return false;
    const s = nodesRef.current.find((n) => n.id === c.source);
    const t = nodesRef.current.find((n) => n.id === c.target);
    if (!s || !t || s.data.kind === "group" || t.data.kind === "group") return false;
    if (edgesRef.current.some((e) => e.source === c.source && e.target === c.target)) return false;
    return !createsCycle(c.source, c.target);
  }, [createsCycle]);

  const onConnect = useCallback((c: Connection) => {
    snapshot();
    setEdges((es) => addEdge({ ...c, ...defaultEdgeOptions }, es));
  }, [setEdges, snapshot]);

  const onReconnect = useCallback((oldEdge: Edge, c: Connection) => {
    snapshot();
    setEdges((es) => reconnectEdge(oldEdge, c, es));
  }, [setEdges, snapshot]);

  /* 拖线落到空白处：弹出速建菜单，建节点并自动连线（xyflow Add Node On Edge Drop） */
  const onConnectEnd = useCallback((event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
    if (state.isValid || !state.fromNode) return;
    const target = event.target as HTMLElement;
    if (!target.classList.contains("react-flow__pane")) return;
    const clientX = "clientX" in event ? event.clientX : event.changedTouches[0]?.clientX ?? 0;
    const clientY = "clientY" in event ? event.clientY : event.changedTouches[0]?.clientY ?? 0;
    const p = flow.screenToFlowPosition({ x: clientX, y: clientY });
    setQuickQ("");
    setQuickAdd({
      x: clientX, y: clientY, flowX: p.x, flowY: p.y,
      fromId: state.fromNode.id,
      fromType: state.fromHandle?.type ?? "source",
    });
  }, [flow]);

  const quickCreate = useCallback((kind: Exclude<NodeKind, "group">, title?: string, content?: string) => {
    if (!quickAdd) return;
    snapshot();
    const node = addNodeAt(kind, title ?? `新${KIND_LABEL[kind]}节点`, content ?? "",
      { x: quickAdd.flowX - 120, y: quickAdd.flowY - 40 });
    if (quickAdd.fromId) {
      const [source, target] = quickAdd.fromType === "target"
        ? [node.id, quickAdd.fromId]
        : [quickAdd.fromId, node.id];
      if (!createsCycle(source, target))
        setEdges((es) => addEdge({ id: uid("e"), source, target, ...defaultEdgeOptions }, es));
    }
    setQuickAdd(null);
  }, [addNodeAt, createsCycle, quickAdd, setEdges, snapshot]);

  /* ---------- AI 运行引擎（队列+故障转移+只重跑变化） ---------- */
  const upstreamNodes = useCallback((id: string, all: JNode[], es: Edge[]): JNode[] => {
    const out: JNode[] = [];
    for (const e of es.filter((x) => x.target === id)) {
      const up = all.find((n) => n.id === e.source);
      if (!up || up.data.muted) continue;
      if (up.data.bypass) out.push(...upstreamNodes(up.id, all, es));
      else out.push(up);
    }
    return out;
  }, []);

  const inputHashOf = useCallback((node: JNode, all: JNode[], es: Edge[]): string => {
    const ups = upstreamNodes(node.id, all, es)
      .map((n) => `${n.data.title}:${n.data.content}:${n.data.mediaId ?? ""}`).join("|");
    return hashText(`${styleName}|${node.data.kind}|${node.data.title}|${node.data.content}|${node.data.voice ?? ""}|${node.data.duration ?? ""}|${ups}`);
  }, [styleName, upstreamNodes]);

  const pushVersion = useCallback((node: JNode, note: string) => {
    if (!node.data.content && !node.data.mediaId) return;
    const versions = [
      ...(node.data.versions ?? []),
      { at: Date.now(), content: node.data.content, mediaId: node.data.mediaId, mediaName: node.data.mediaName, note },
    ].slice(-8);
    patchNode(node.id, { versions });
  }, [patchNode]);

  const runNode = useCallback(async (
    nodeId: string,
    opts: { force?: boolean; assetImage?: boolean; signal?: AbortSignal } = {},
  ): Promise<"ok" | "fail" | "skip"> => {
    const all = nodesRef.current;
    const es = edgesRef.current;
    const node = all.find((n) => n.id === nodeId);
    if (!node || node.data.kind === "group") return "skip";
    if (node.data.muted || node.data.bypass) return "skip";
    const hash = inputHashOf(node, all, es);
    const hasResult = node.data.kind === "text" || node.data.kind === "asset"
      ? Boolean(node.data.content.trim())
      : Boolean(node.data.mediaId);
    if (!opts.force && !opts.assetImage && node.data.status === "done" && hasResult && node.data.inputHash === hash)
      return "skip";

    const ups = upstreamNodes(node.id, all, es);
    const upText = ups.map((n) => `【${n.data.title}】${n.data.content}`).join("\n");
    const kind = opts.assetImage ? "image" : node.data.kind;
    const channel: Channel =
      kind === "image" ? "image" : kind === "video" ? "video" : kind === "audio" ? "voice" : "chat";
    const usable = usableList(channel, configs);
    if (!usable.length) {
      patchNode(node.id, {
        status: "error",
        error: `没有可用的${{ chat: "对话", image: "生图", video: "生视频", voice: "配音" }[channel]}通道：去 API 设置点顶部「一键启用免Key通道」（对话走 Kilo 免 Key，不用填 Key）；生图/生视频/配音需填对应免费 Key（硅基 Kolors、智谱 cogview/cogvideox-flash 免费档）`,
      });
      return "fail";
    }

    patchNode(node.id, { status: "running", error: undefined, progress: "生成中…" });
    pushVersion(node, "生成前");
    const errors: string[] = [];

    for (const { preset, config } of usable) {
      try {
        if (kind === "text" || kind === "asset") {
          const text = await chatComplete(config, [
            { role: "system", content: `你是 AI 漫剧编剧/策划。画风：${styleName}（${style?.anchor ?? ""}）。成年角色，打斗卸械不伤人。直接给成品内容，不要解释。` },
            { role: "user", content: `${upText ? `上游内容：\n${upText}\n\n` : ""}请完成这个节点「${node.data.title}」：${node.data.content || "（按标题发挥）"}` },
          ], opts.signal);
          patchNode(node.id, { status: "done", content: text, error: undefined, progress: undefined, inputHash: hash });
          return "ok";
        }
        if (kind === "image") {
          const assetDesc = ups.filter((n) => n.data.kind === "asset")
            .map((n) => n.data.content).join("；");
          const prompt = `${style?.anchor ?? ""}，${node.data.content || node.data.title}${assetDesc ? `。一致性参考：${assetDesc}` : ""}。避免：${style?.negative ?? ""}`;
          const blob = await generateImage(config, prompt, node.data.size || "768x1344", opts.signal);
          const mediaId = uid("media");
          await saveMedia({ id: mediaId, blob, name: `${node.data.title}.png`, type: blob.type || "image/png" });
          patchNode(node.id, { status: "done", mediaId, mediaName: `${node.data.title}.png`, error: undefined, progress: undefined, inputHash: hash });
          return "ok";
        }
        if (kind === "video") {
          let firstFrame: string | undefined;
          const imgUp = ups.find((n) => (n.data.kind === "image" || n.data.kind === "asset") && n.data.mediaId);
          if (imgUp?.data.mediaId) {
            const rec = await loadMedia(imgUp.data.mediaId).catch(() => undefined);
            if (rec) firstFrame = await blobToDataUri(rec.blob);
          }
          const prompt = `${style?.anchor ?? ""}，${node.data.content || node.data.title}。避免：${style?.negative ?? ""}`;
          const blob = await generateVideo(config, prompt, {
            duration: node.data.duration ?? 5,
            aspect: node.data.aspect || "9:16",
            firstFrame,
            signal: opts.signal,
            onProgress: (msg, taskId) => patchNode(node.id, { progress: msg, taskId }),
          });
          const mediaId = uid("media");
          await saveMedia({ id: mediaId, blob, name: `${node.data.title}.mp4`, type: blob.type || "video/mp4" });
          patchNode(node.id, { status: "done", mediaId, mediaName: `${node.data.title}.mp4`, error: undefined, progress: undefined, inputHash: hash });
          return "ok";
        }
        /* audio 配音：台词取本节点内容，没有就取上游分镜的台词行 */
        let line = node.data.content.trim();
        if (!line || line.includes("在这里写")) {
          const m = /台词[:：]\s*「?([^」\n]+)」?/.exec(upText);
          line = m ? m[1].trim() : "";
        }
        line = line.replace(/^台词[:：]\s*/, "").replace(/^[「"]|[」"]$/g, "").trim();
        if (!line) throw new ApiError("config", "配音节点没有台词：在节点内容里写要念的话，或连一个带台词的分镜节点");
        const blob = await synthesizeSpeech(config, line,
          { voice: node.data.voice, speed: node.data.speed }, opts.signal);
        const mediaId = uid("media");
        await saveMedia({ id: mediaId, blob, name: `${node.data.title}.mp3`, type: blob.type || "audio/mpeg" });
        patchNode(node.id, { status: "done", mediaId, mediaName: `${node.data.title}.mp3`, error: undefined, progress: undefined, inputHash: hash });
        return "ok";
      } catch (e) {
        if (e instanceof ApiError && e.kind === "abort") {
          patchNode(node.id, { status: "draft", progress: undefined, error: "已中断" });
          return "fail";
        }
        errors.push(`${preset.name}：${e instanceof Error ? e.message : String(e)}`);
        /* 配置类错误（如没台词）换家也没用，直接报 */
        if (e instanceof ApiError && e.kind === "config") break;
      }
    }
    patchNode(node.id, { status: "error", progress: undefined, error: errors.join("；") });
    return "fail";
  }, [configs, inputHashOf, patchNode, pushVersion, style, styleName, upstreamNodes]);

  const topoOrder = useCallback((ids: string[]): string[] => {
    const wanted = new Set(ids);
    const order: string[] = [];
    const seen = new Set<string>();
    const visit = (id: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      for (const e of edgesRef.current.filter((x) => x.target === id && wanted.has(x.source)))
        visit(e.source);
      order.push(id);
    };
    ids.forEach(visit);
    return order;
  }, []);

  const processQueue = useCallback(async () => {
    if (processingRef.current) return;
    processingRef.current = true;
    try {
      for (;;) {
        const job = jobsRef.current.find((j) => j.status === "queued");
        if (!job) break;
        const controller = new AbortController();
        abortRef.current.set(job.id, controller);
        setJobs((js) => js.map((j) => j.id === job.id ? { ...j, status: "running" } : j));
        const order = topoOrder(job.nodeIds);
        let ok = 0, fail = 0, skipped = 0;
        for (const id of order) {
          if (controller.signal.aborted) break;
          const title = nodesRef.current.find((n) => n.id === id)?.data.title ?? "";
          setJobs((js) => js.map((j) => j.id === job.id ? { ...j, current: title } : j));
          const r = await runNode(id, { force: runAll || job.nodeIds.length === 1, signal: controller.signal });
          if (r === "ok") ok++;
          else if (r === "skip") skipped++;
          else fail++;
        }
        const cancelled = controller.signal.aborted;
        const status: RunJob["status"] = cancelled ? "cancelled" : fail ? "error" : "done";
        setJobs((js) => js.map((j) => j.id === job.id
          ? { ...j, status, ok, total: order.length - skipped, skipped, finishedAt: Date.now(), current: undefined }
          : j));
        setHistory((h) => [{
          at: Date.now(), label: job.label, ok,
          total: order.length - skipped, skipped,
          status: cancelled ? "已中断" : fail ? "有失败" : "完成",
        }, ...h].slice(0, 50));
        abortRef.current.delete(job.id);
        showToast(cancelled
          ? `「${job.label}」已中断`
          : `「${job.label}」完成：成功 ${ok}${skipped ? `，跳过未变 ${skipped}` : ""}${fail ? `，失败 ${fail}（原因在节点上）` : ""}`);
      }
    } finally {
      processingRef.current = false;
    }
  }, [runAll, runNode, showToast, topoOrder]);

  const enqueue = useCallback((ids: string[], label: string, front = false) => {
    const real = ids.filter((id) => {
      const n = nodesRef.current.find((x) => x.id === id);
      return n && n.data.kind !== "group" && !n.data.muted && !n.data.bypass;
    });
    if (!real.length) { showToast("没有可运行的节点（静音/旁路的不跑）"); return; }
    const job: RunJob = {
      id: uid("job"), label, nodeIds: real, status: "queued", queuedAt: Date.now(),
    };
    setJobs((js) => {
      const queued = js.filter((j) => j.status === "queued");
      const rest = js.filter((j) => j.status !== "queued");
      return front ? [...rest, job, ...queued] : [...js, job];
    });
    showToast(`已入队「${label}」${real.length} 个节点${front ? "（插队最前）" : ""}`);
    window.setTimeout(() => void processQueue(), 30);
  }, [processQueue, showToast]);

  const runChain = useCallback((front = false) => {
    enqueue(nodesRef.current.map((n) => n.id), "运行整链", front);
  }, [enqueue]);

  const cancelJob = useCallback((id: string) => {
    abortRef.current.get(id)?.abort();
    setJobs((js) => js.map((j) => j.id === id && j.status === "queued"
      ? { ...j, status: "cancelled", finishedAt: Date.now() } : j));
  }, []);

  /* ---------- 懒人决策卡铺画布（整组框住流水线） ---------- */
  const applyDecision = useCallback((d: Decision, mode: "replace" | "append") => {
    snapshot();
    const st = styleByName(d.styleName);
    const offsetX = mode === "append" && nodesRef.current.length
      ? Math.max(...nodesRef.current.map((n) => absPos(n).x + 300)) + 160
      : 0;
    const created: JNode[] = [];
    const links: Edge[] = [];
    const link = (a: JNode, b: JNode) => links.push({ id: uid("e"), source: a.id, target: b.id, ...defaultEdgeOptions });
    const root = makeNode("text", `立项：《${d.title}》`,
      `${d.logline}\n题材：${d.genre}｜规模：${d.episodes}｜画风：${d.styleName}\n锚点：${st?.anchor ?? ""}\n负面：${st?.negative ?? ""}`,
      offsetX + 40, 320);
    created.push(root);
    const charNodes = d.characters.map((c, i) => {
      const n = makeNode("asset", `角色：${c.name}`,
        `${c.desc}。定妆提示词：${st?.anchor ?? ""}，${c.desc}，成年面孔，全身定妆图`,
        offsetX + 380, 60 + i * 250);
      link(root, n); created.push(n); return n;
    });
    d.shots.forEach((s, i) => {
      const y = 40 + i * 260;
      const shot = makeNode("text", s.title, `生图提示词：${s.prompt}\n台词：${s.dialogue}`, offsetX + 720, y);
      const img = makeNode("image", `${s.title} 生图`, s.prompt, offsetX + 1060, y);
      const vid = makeNode("video", `${s.title} 视频`, "镜头缓慢推进，动作连贯，结尾定格。", offsetX + 1400, y);
      const aud = makeNode("audio", `${s.title} 配音`, s.dialogue.replace(/^[「"]|[」"]$/g, ""), offsetX + 1060, y + 160);
      charNodes.forEach((c) => link(c, shot));
      link(shot, img); link(img, vid); link(shot, aud);
      created.push(shot, img, vid, aud);
    });
    /* 整条流水线包进分组框 */
    const pad = 36;
    const minX = Math.min(...created.map((n) => n.position.x)) - pad;
    const minY = Math.min(...created.map((n) => n.position.y)) - pad - 34;
    const maxX = Math.max(...created.map((n) => n.position.x + 240)) + pad;
    const maxY = Math.max(...created.map((n) => n.position.y + 220)) + pad;
    const group = makeNode("group", `《${d.title}》第1集流水线`, "", minX, minY);
    group.style = { width: maxX - minX, height: maxY - minY };
    group.data.groupColor = "#ff7a1a";
    const grouped = created.map((n) => ({
      ...n, parentId: group.id,
      position: { x: n.position.x - minX, y: n.position.y - minY },
    }));
    if (mode === "replace") {
      setProjectName(`《${d.title}》`);
      setStyleName(d.styleName);
      setNodes(parentsFirst([group, ...grouped]));
      setEdges(links);
    } else {
      setNodes((ns) => parentsFirst([...ns, group, ...grouped]));
      setEdges((es) => [...es, ...links]);
    }
    setPanel(null);
    showToast(`已铺好《${d.title}》流水线：${created.length} 个节点（已分组）`);
    window.setTimeout(() => flow.fitView({ padding: 0.1 }), 80);
  }, [absPos, flow, setEdges, setNodes, showToast, snapshot]);

  /* ---------- 导入 / 导出 ---------- */
  const exportJson = useCallback(() => {
    const doc = {
      format: "jiuwei-web", version: 2, exportedAt: new Date().toISOString(),
      project: { name: projectName, styleName, styleAnchor: style?.anchor ?? "", styleNegative: style?.negative ?? "" },
      nodes, edges,
      note: "媒体本体在浏览器 IndexedDB（Blob），不在此 JSON 内；节点 mediaId 仅本机有效。Key 永不导出。",
    };
    const blob = new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${projectName.replace(/[\\/:*?"<>|]/g, "_")}.jiuwei.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    showToast("已导出 JSON（不含 Key、不含媒体本体）");
  }, [edges, nodes, projectName, showToast, style, styleName]);

  const importJson = useCallback(async (file: File) => {
    try {
      const doc = JSON.parse(await file.text()) as Record<string, unknown>;
      const inner = (doc.data as Record<string, unknown>) ?? doc;
      const rawNodes = (inner.nodes as Record<string, unknown>[]) ?? [];
      const rawEdges = (inner.edges as Record<string, unknown>[]) ?? [];
      if (!rawNodes.length) throw new Error("文件里没有节点");
      snapshot();
      const imported: JNode[] = rawNodes.map((n, i) => {
        const data = (n.data as Record<string, unknown>) ?? {};
        const kindRaw = String(data.kind ?? n.kind ?? n.type ?? "text");
        const kind = (["text", "image", "video", "audio", "asset", "group"].includes(kindRaw)
          ? kindRaw : "text") as NodeKind;
        const pos = (n.position as { x?: number; y?: number }) ?? {};
        const nodeStyle = (n.style as Record<string, unknown>) ?? {};
        return {
          id: String(n.id ?? uid(kind)),
          type: kind === "group" ? "group" : "jiu",
          position: { x: Number(pos.x ?? (i % 5) * 340), y: Number(pos.y ?? Math.floor(i / 5) * 260) },
          parentId: n.parentId ? String(n.parentId) : undefined,
          style: {
            width: Number(nodeStyle.width ?? (kind === "group" ? 640 : 240)),
            ...(kind === "group" ? { height: Number(nodeStyle.height ?? 480) } : {}),
          },
          data: {
            ...(data as Partial<JiuNodeData>),
            kind,
            title: String(data.title ?? n.title ?? n.label ?? `节点${i + 1}`),
            content: String(data.content ?? n.content ?? n.prompt ?? ""),
            status: (String(data.status ?? "draft") as NodeStatus),
            mediaId: data.mediaId ? String(data.mediaId) : undefined,
            mediaName: data.mediaName ? String(data.mediaName) : undefined,
          },
        } as JNode;
      });
      const ids = new Set(imported.map((n) => n.id));
      imported.forEach((n) => { if (n.parentId && !ids.has(n.parentId)) n.parentId = undefined; });
      const importedEdges: Edge[] = rawEdges
        .filter((e) => ids.has(String(e.source)) && ids.has(String(e.target)))
        .map((e) => ({
          id: String(e.id ?? uid("e")), source: String(e.source), target: String(e.target),
          label: typeof e.label === "string" ? e.label : undefined,
          data: (e.data as Record<string, unknown>) ?? undefined,
          ...defaultEdgeOptions,
        }));
      const proj = (inner.project as Record<string, unknown>) ?? {};
      if (proj.name) setProjectName(String(proj.name));
      if (proj.styleName && styleByName(String(proj.styleName))) setStyleName(String(proj.styleName));
      setNodes(parentsFirst(imported));
      setEdges(importedEdges);
      showToast(`已导入 ${imported.length} 个节点、${importedEdges.length} 条连线`);
      window.setTimeout(() => flow.fitView({ padding: 0.12 }), 80);
    } catch (e) {
      showToast(`导入失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [flow, setEdges, setNodes, showToast, snapshot]);

  /* ---------- 项目 ---------- */
  const newProject = useCallback(() => {
    snapshot();
    setProjectId(uid("proj"));
    setProjectName("未命名项目");
    setNodes([]); setEdges([]);
    setPanel("lazy");
  }, [setEdges, setNodes, snapshot]);

  const switchProject = useCallback(async (id: string) => {
    const p = await loadProject(id).catch(() => undefined);
    if (!p) return;
    setProjectId(p.id); setProjectName(p.name); setStyleName(p.styleName || "3D国漫");
    setNodes(parentsFirst((p.nodes as JNode[]) ?? []));
    setEdges((p.edges as Edge[]) ?? []);
    window.setTimeout(() => flow.fitView({ padding: 0.12 }), 80);
  }, [flow, setEdges, setNodes]);

  const jumpTo = useCallback((id: string) => {
    const n = nodesRef.current.find((x) => x.id === id);
    if (!n) return;
    setNodes((ns) => ns.map((x) => ({ ...x, selected: x.id === id })));
    const p = absPos(n);
    flow.setCenter(p.x + 120, p.y + 90, { zoom: Math.max(flow.getZoom(), 0.9), duration: 400 });
    setSearch(null);
  }, [absPos, flow, setNodes]);

  /* 节点工具条动作（CustomEvent） */
  useEffect(() => {
    const onAction = (e: Event) => {
      const { id, action, patch } = (e as CustomEvent).detail as {
        id: string; action: string; patch?: Partial<JiuNodeData>;
      };
      const node = nodesRef.current.find((n) => n.id === id);
      if (!node) return;
      if (action === "patch" && patch) patchNode(id, patch);
      else if (action === "run") enqueue([id], `运行「${node.data.title}」`);
      else if (action === "duplicate") duplicateNodes([node]);
      else if (action === "mute") toggleFlag([id], "muted");
      else if (action === "bypass") toggleFlag([id], "bypass");
      else if (action === "collapse") toggleFlag([id], "collapsed");
      else if (action === "delete") deleteNodes([id]);
      else if (action === "ungroup" || action === "delete-group") ungroup(id);
      else if (action === "run-group") {
        const kids = nodesRef.current.filter((n) => n.parentId === id).map((n) => n.id);
        enqueue(kids, `运行整组「${node.data.title}」`);
      }
    };
    window.addEventListener("jiu:node", onAction);
    return () => window.removeEventListener("jiu:node", onAction);
  }, [deleteNodes, duplicateNodes, enqueue, patchNode, toggleFlag, ungroup]);

  /* ---------- 快捷键（ComfyUI 口径） ---------- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "f") { e.preventDefault(); setSearch(""); return; }
      if (mod && e.key.toLowerCase() === "k") { e.preventDefault(); setPanel("palette"); return; }
      if (e.key === "Escape") {
        setPanel(null); setMenu(null); setQuickAdd(null); setSearch(null);
        setNodes((ns) => ns.map((n) => ({ ...n, selected: false })));
        return;
      }
      if (typing) return;
      const selIds = nodesRef.current.filter((n) => n.selected).map((n) => n.id);
      if (mod && e.key === "Enter" && e.altKey) {
        e.preventDefault();
        jobsRef.current.filter((j) => j.status === "running").forEach((j) => cancelJob(j.id));
      } else if (mod && e.key === "Enter") { e.preventDefault(); runChain(e.shiftKey); }
      else if (mod && e.key.toLowerCase() === "z" && !e.shiftKey) { e.preventDefault(); undo(); }
      else if (mod && (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey))) { e.preventDefault(); redo(); }
      else if (mod && e.key.toLowerCase() === "a") {
        e.preventDefault();
        setNodes((ns) => ns.map((n) => ({ ...n, selected: true })));
      } else if (mod && e.key.toLowerCase() === "s") { e.preventDefault(); exportJson(); }
      else if (mod && e.key.toLowerCase() === "o") { e.preventDefault(); importRef.current?.click(); }
      else if (mod && e.key.toLowerCase() === "g" && e.shiftKey) {
        e.preventDefault();
        selIds.filter((id) => nodesRef.current.find((n) => n.id === id)?.data.kind === "group")
          .forEach((id) => ungroup(id));
      } else if (mod && e.key.toLowerCase() === "g") { e.preventDefault(); groupSelected(); }
      else if (mod && e.key.toLowerCase() === "m") { e.preventDefault(); toggleFlag(selIds, "muted"); }
      else if (mod && e.key.toLowerCase() === "b") { e.preventDefault(); toggleFlag(selIds, "bypass"); }
      else if (e.altKey && e.key.toLowerCase() === "c") { e.preventDefault(); toggleFlag(selIds, "collapsed"); }
      else if (mod && e.key.toLowerCase() === "c") {
        clipboardRef.current = structuredClone(nodesRef.current.filter((n) => n.selected && n.data.kind !== "group"));
      } else if (mod && e.key.toLowerCase() === "v" && clipboardRef.current.length) {
        duplicateNodes(clipboardRef.current);
      } else if (mod && e.key.toLowerCase() === "d") {
        e.preventDefault();
        duplicateNodes(nodesRef.current.filter((n) => n.selected));
      } else if (e.key === "Delete" || e.key === "Backspace") {
        const selEdges = edgesRef.current.filter((x) => x.selected).map((x) => x.id);
        if (selEdges.length) { snapshot(); setEdges((es) => es.filter((x) => !selEdges.includes(x.id))); }
        deleteNodes(selIds);
      } else if (e.key.toLowerCase() === "p" && !mod) toggleFlag(selIds, "pinned");
      else if (e.key.toLowerCase() === "l" && !mod) setLinksVisible((v) => !v);
      else if (e.key.toLowerCase() === "q" && !mod) setPanel((p) => p === "queue" ? null : "queue");
      else if (e.key === ".") {
        const sel = nodesRef.current.filter((n) => n.selected);
        flow.fitView({ padding: 0.15, ...(sel.length ? { nodes: sel } : {}) });
      } else if (e.key.startsWith("Arrow") && selIds.length) {
        e.preventDefault();
        const step = e.shiftKey ? 20 : 4;
        const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
        const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
        setNodes((ns) => ns.map((n) => selIds.includes(n.id) && !n.data.pinned
          ? { ...n, position: { x: n.position.x + dx, y: n.position.y + dy } } : n));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cancelJob, deleteNodes, duplicateNodes, exportJson, flow, groupSelected, redo, runChain,
      setEdges, setNodes, snapshot, toggleFlag, undo, ungroup]);

  const searchHits = useMemo(() => {
    if (!search?.trim()) return [];
    const q = search.trim();
    return nodes.filter((n) => `${n.data.title}${n.data.content}`.includes(q)).slice(0, 12);
  }, [nodes, search]);

  const displayEdges = useMemo(
    () => (linksVisible ? edges : edges.map((e) => ({ ...e, hidden: true }))),
    [edges, linksVisible],
  );

  const paletteActions = useMemo(() => [
    { id: "lazy", label: "懒人入口（访谈→决策卡）", run: () => setPanel("lazy") },
    { id: "run", label: "运行整链", hint: "Ctrl+Enter", run: () => runChain() },
    { id: "queue", label: "运行队列 / 历史", hint: "Q", run: () => setPanel("queue") },
    { id: "shots", label: "分镜表 / 资产清单", run: () => setPanel("shots") },
    { id: "library", label: "节点库 / 模板", run: () => setPanel("library") },
    { id: "layout", label: "一键整理画布", run: autoLayout },
    { id: "group", label: "分组选中节点", hint: "Ctrl+G", run: groupSelected },
    { id: "style", label: "换画风", run: () => setPanel("style") },
    { id: "settings", label: "API 设置", run: () => setPanel("settings") },
    { id: "export", label: "导出 JSON", hint: "Ctrl+S", run: exportJson },
    { id: "import", label: "导入 JSON", hint: "Ctrl+O", run: () => importRef.current?.click() },
    { id: "fit", label: "全图适配", hint: ".", run: () => flow.fitView({ padding: 0.12 }) },
  ], [autoLayout, exportJson, flow, groupSelected, runChain]);

  const downloadMedia = useCallback(async (node: JNode) => {
    if (!node.data.mediaId) return;
    const rec = await loadMedia(node.data.mediaId).catch(() => undefined);
    if (!rec) { showToast("本地媒体找不到了（可能被浏览器清过）"); return; }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(rec.blob);
    a.download = rec.name;
    a.click();
    URL.revokeObjectURL(a.href);
  }, [showToast]);

  const upstreamOf = selected ? upstreamNodes(selected.id, nodes, edges) : [];
  const downstreamOf = selected
    ? edges.filter((e) => e.source === selected.id)
        .map((e) => nodes.find((n) => n.id === e.target)).filter(Boolean) as JNode[]
    : [];

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">🦊 九尾<span>网页版</span></div>
        <input className="project-name" value={projectName} onChange={(e) => setProjectName(e.target.value)} aria-label="项目名" />
        <select className="desktop-only" value={projectId} onChange={(e) => void switchProject(e.target.value)} aria-label="切换项目">
          {!projects.some((p) => p.id === projectId) && <option value={projectId}>{projectName}（当前）</option>}
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <button className="btn desktop-only" onClick={newProject}>新项目</button>
        <button className="btn primary" onClick={() => setPanel("lazy")}>懒人入口</button>
        <button className="btn" onClick={() => setPanel("style")}>画风：{styleName}</button>
        <button className="btn" onClick={() => setPanel("settings")}>API 设置</button>
        <div className="seg desktop-only">
          <button className={layout === "panorama" ? "on" : ""} onClick={() => applyLayout("panorama")}>全景</button>
          <button className={layout === "swimlane" ? "on" : ""} onClick={() => applyLayout("swimlane")}>泳道</button>
        </div>
        <button className="btn primary" onClick={() => runChain()} title="Ctrl+Enter 入队">▶ 运行整链</button>
        <button className="btn desktop-only" onClick={() => setPanel(panel === "queue" ? null : "queue")}>
          队列{jobs.some((j) => j.status === "running" || j.status === "queued")
            ? `（${jobs.filter((j) => j.status === "running" || j.status === "queued").length}）` : ""}
        </button>
        <button className="btn desktop-only" onClick={() => setPanel(panel === "shots" ? null : "shots")}>分镜表</button>
        <button className="btn desktop-only" onClick={autoLayout}>整理</button>
        <button className="btn desktop-only" onClick={exportJson}>导出</button>
        <button className="btn desktop-only" onClick={() => importRef.current?.click()}>导入</button>
        <button className="btn ghost desktop-only" onClick={() => setPanel("help")}>快捷键</button>
        <span className="save-state">
          {saveState} · {totalCount} 节点 {edges.length} 连线 · 完成 {doneCount}/{totalCount}
        </span>
        <input ref={importRef} type="file" accept=".json,application/json" hidden
          onChange={(e) => { const f = e.target.files?.[0]; if (f) void importJson(f); e.target.value = ""; }} />
      </header>

      {layout === "swimlane" && (
        <div className="lane-bar">
          {LANES.map((k) => <span key={k}>{KIND_LABEL[k]}泳道 · {nodes.filter((n) => n.data.kind === k).length}</span>)}
        </div>
      )}

      <div className="main">
        <aside className="toolbar">
          {LANES.map((k) => (
            <button key={k} className="tool-btn" draggable
              onDragStart={(e) => e.dataTransfer.setData("application/jiu-kind", k)}
              onClick={() => addNode(k)} title={`添加${KIND_LABEL[k]}节点（可拖到画布）`}>
              {KIND_LABEL[k]}
            </button>
          ))}
          <div className="toolbar-sep" />
          <button className="tool-btn" onClick={() => setPanel(panel === "library" ? null : "library")} title="节点库/模板">节点库</button>
          <button className="tool-btn" onClick={undo} title="Ctrl+Z">撤销</button>
          <button className="tool-btn" onClick={redo} title="Ctrl+Shift+Z">重做</button>
          <button className="tool-btn" onClick={() => flow.fitView({ padding: 0.12 })} title=".">全图</button>
          <button className="tool-btn" onClick={() => setSearch("")} title="Ctrl+F">查找</button>
          <button className="tool-btn" onClick={() => setPanel("palette")} title="Ctrl+K">命令</button>
        </aside>

        {panel === "library" && (
          <NodeLibrary
            onAdd={(t) => addTemplate(t)}
            onAddKind={(k) => addNode(k)}
            onClose={() => setPanel(null)}
          />
        )}
        {panel === "queue" && (
          <QueuePanel
            jobs={jobs} history={history}
            onCancel={cancelJob}
            onClear={() => setJobs((js) => js.filter((j) => j.status === "queued" || j.status === "running"))}
            onClose={() => setPanel(null)}
          />
        )}
        {panel === "shots" && (
          <StoryboardPanel nodes={nodes} edges={edges} onJump={jumpTo} onClose={() => setPanel(null)} />
        )}

        <div
          className="canvas-wrap"
          onClick={() => setMenu(null)}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            const p = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
            const tplId = e.dataTransfer.getData("application/jiu-template");
            const kind = e.dataTransfer.getData("application/jiu-kind") as Exclude<NodeKind, "group">;
            const tpl = NODE_TEMPLATES.find((t) => t.id === tplId);
            if (tpl) addTemplate(tpl, p);
            else if (LANES.includes(kind)) addNode(kind, p);
          }}
        >
          <ReactFlow
            nodes={nodes}
            edges={displayEdges}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onConnectEnd={onConnectEnd}
            onReconnect={onReconnect}
            isValidConnection={isValidConnection}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            defaultEdgeOptions={defaultEdgeOptions}
            connectionLineStyle={{ stroke: "#ffb020", strokeWidth: 2.5, strokeDasharray: "6 5" }}
            onlyRenderVisibleElements
            snapToGrid
            snapGrid={[20, 20]}
            fitView
            minZoom={0.06}
            maxZoom={2.5}
            deleteKeyCode={null}
            multiSelectionKeyCode="Shift"
            selectionOnDrag={!coarse}
            panOnDrag={coarse ? true : [1, 2]}
            zoomOnPinch
            onPaneContextMenu={(e) => {
              e.preventDefault();
              const p = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
              setMenu({ x: e.clientX, y: e.clientY, flowX: p.x, flowY: p.y });
            }}
            onNodeContextMenu={(e, node) => {
              e.preventDefault();
              setNodes((ns) => ns.map((n) => ({ ...n, selected: n.id === node.id })));
              setMenu({ x: e.clientX, y: e.clientY, nodeId: node.id, flowX: node.position.x, flowY: node.position.y });
            }}
            onPaneClick={() => { setMenu(null); setQuickAdd(null); }}
            onDoubleClick={(e) => {
              const target = e.target as HTMLElement;
              if (!target.classList.contains("react-flow__pane")) return;
              const p = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
              setQuickQ("");
              setQuickAdd({ x: e.clientX, y: e.clientY, flowX: p.x, flowY: p.y });
            }}
            proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={24} size={1.4} color="#3a3f4a" />
            <Controls position="bottom-left" />
            <MiniMap
              position="bottom-right"
              pannable
              zoomable
              nodeColor={(n) => KIND_COLOR[(n.data as JiuNodeData).kind] ?? "#888"}
              maskColor="rgba(10,12,16,0.72)"
            />
            {selectedNodes.length >= 2 && (
              <Panel position="top-center">
                <div className="multi-bar nodrag">
                  <span>已选 {selectedNodes.length}</span>
                  <button onClick={() => enqueue(selectedNodes.map((n) => n.id), "运行选中")}>▶ 运行</button>
                  <button onClick={groupSelected}>分组 Ctrl+G</button>
                  <button onClick={() => alignSelected("left")}>左对齐</button>
                  <button onClick={() => alignSelected("top")}>顶对齐</button>
                  <button onClick={() => alignSelected("dist-x")}>横分布</button>
                  <button onClick={() => alignSelected("dist-y")}>纵分布</button>
                  <button onClick={() => toggleFlag(selectedNodes.map((n) => n.id), "muted")}>静音</button>
                  <button onClick={() => toggleFlag(selectedNodes.map((n) => n.id), "bypass")}>旁路</button>
                  <button onClick={() => duplicateNodes(selectedNodes)}>复制</button>
                  <button onClick={() => deleteNodes(selectedNodes.map((n) => n.id))}>删除</button>
                </div>
              </Panel>
            )}
          </ReactFlow>

          {nodes.length === 0 && (
            <div className="empty-state">
              <h2>🦊 画布空着</h2>
              <p>一问一答访谈，一键铺成漫剧流水线；或从节点库拖模板进来。</p>
              <div className="panel-actions center">
                <button className="btn primary" onClick={() => setPanel("lazy")}>懒人入口开始</button>
                <button className="btn" onClick={() => setPanel("library")}>打开节点库</button>
                <button className="btn" onClick={() => importRef.current?.click()}>导入 JSON</button>
              </div>
            </div>
          )}

          {search !== null && (
            <div className="search-box">
              <input autoFocus placeholder="查找节点（标题/内容）…" value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setSearch(null);
                  if (e.key === "Enter" && searchHits[0]) jumpTo(searchHits[0].id);
                }} />
              {searchHits.map((n) => (
                <button key={n.id} onClick={() => jumpTo(n.id)}>
                  {KIND_LABEL[n.data.kind]} · {n.data.title}
                </button>
              ))}
              {search.trim() && searchHits.length === 0 && <span className="muted small">没找到</span>}
            </div>
          )}

          {quickAdd && (
            <div className="context-menu quick-add" style={{ left: quickAdd.x, top: quickAdd.y }}
              onClick={(e) => e.stopPropagation()}>
              <input autoFocus placeholder="速建节点：搜模板或选类型…" value={quickQ}
                onChange={(e) => setQuickQ(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Escape") setQuickAdd(null); }} />
              {LANES.filter((k) => !quickQ || KIND_LABEL[k].includes(quickQ)).map((k) => (
                <button key={k} onClick={() => quickCreate(k)}>
                  {quickAdd.fromId ? "连到新" : "添加"}{KIND_LABEL[k]}节点
                </button>
              ))}
              {NODE_TEMPLATES
                .filter((t) => !quickQ || `${t.title}${t.desc}`.includes(quickQ))
                .slice(0, 6)
                .map((t) => (
                  <button key={t.id} onClick={() => quickCreate(t.kind, t.title, t.content)}>
                    模板：{t.title}
                  </button>
                ))}
            </div>
          )}

          {menu && (
            <div className="context-menu" style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
              {menu.nodeId ? (
                <>
                  <button onClick={() => { const n = nodes.find((x) => x.id === menu.nodeId); if (n) enqueue([n.id], `运行「${n.data.title}」`); setMenu(null); }}>▶ 运行此节点</button>
                  <button onClick={() => { duplicateNodes(nodes.filter((n) => n.id === menu.nodeId)); setMenu(null); }}>复制一份（Ctrl+D）</button>
                  <button onClick={() => { toggleFlag([menu.nodeId!], "muted"); setMenu(null); }}>静音/取消（Ctrl+M）</button>
                  <button onClick={() => { toggleFlag([menu.nodeId!], "bypass"); setMenu(null); }}>旁路/取消（Ctrl+B）</button>
                  <button onClick={() => { toggleFlag([menu.nodeId!], "pinned"); setMenu(null); }}>固定/取消（P）</button>
                  <button onClick={() => { deleteNodes([menu.nodeId!]); setMenu(null); }}>删除（连线自动绕接）</button>
                </>
              ) : (
                <>
                  {LANES.map((k) => (
                    <button key={k} onClick={() => { addNode(k, { x: menu.flowX, y: menu.flowY }); setMenu(null); }}>
                      在此添加{KIND_LABEL[k]}节点
                    </button>
                  ))}
                  <button onClick={() => { setPanel("library"); setMenu(null); }}>打开节点库…</button>
                  <button onClick={() => { autoLayout(); setMenu(null); }}>一键整理画布</button>
                </>
              )}
            </div>
          )}
        </div>

        {selectedEdge && !selected && (
          <aside className="inspector">
            <div className="panel-head"><h3>连线</h3>
              <button className="btn ghost" onClick={() => setEdges((es) => es.map((e) => ({ ...e, selected: false })))}>收起</button>
            </div>
            <p className="muted small">
              {nodes.find((n) => n.id === selectedEdge.source)?.data.title ?? "?"} →{" "}
              {nodes.find((n) => n.id === selectedEdge.target)?.data.title ?? "?"}
            </p>
            <label className="field"><span>标签</span>
              <input value={typeof selectedEdge.label === "string" ? selectedEdge.label : ""}
                placeholder="如：锁脸参考 / 台词"
                onChange={(e) => setEdges((es) => es.map((x) => x.id === selectedEdge.id ? { ...x, label: e.target.value } : x))} />
            </label>
            <label className="field"><span>走向</span>
              <select
                value={String((selectedEdge.data as { pathType?: string })?.pathType ?? "bezier")}
                onChange={(e) => setEdges((es) => es.map((x) => x.id === selectedEdge.id
                  ? { ...x, data: { ...(x.data as object), pathType: e.target.value } } : x))}>
                <option value="bezier">曲线</option>
                <option value="step">折线</option>
                <option value="straight">直线</option>
              </select>
            </label>
            <label className="switch">
              <input type="checkbox"
                checked={Boolean((selectedEdge.data as { animated?: boolean })?.animated)}
                onChange={(e) => setEdges((es) => es.map((x) => x.id === selectedEdge.id
                  ? { ...x, data: { ...(x.data as object), animated: e.target.checked } } : x))} />
              流动动画
            </label>
            <div className="inspector-actions">
              <button className="btn danger" onClick={() => {
                snapshot();
                setEdges((es) => es.filter((x) => x.id !== selectedEdge.id));
              }}>删除连线</button>
            </div>
            <p className="muted small">拖连线端点可改接到别的节点；成环/重复连线会被拦下。</p>
          </aside>
        )}

        {selected && selected.data.kind !== "group" && (
          <aside className="inspector">
            <div className="panel-head">
              <h3>{KIND_LABEL[selected.data.kind]}节点</h3>
              <button className="btn ghost" onClick={() => setNodes((ns) => ns.map((n) => ({ ...n, selected: false })))}>收起</button>
            </div>
            <label className="field"><span>标题</span>
              <input value={selected.data.title} onChange={(e) => patchNode(selected.id, { title: e.target.value })} />
            </label>
            <label className="field"><span>{
              selected.data.kind === "image" ? "生图提示词" :
              selected.data.kind === "video" ? "生视频提示词（上游图片作首帧）" :
              selected.data.kind === "audio" ? "台词（要念的话）" : "内容 / 说明"
            }</span>
              <textarea rows={6} value={selected.data.content}
                onChange={(e) => patchNode(selected.id, { content: e.target.value })} />
            </label>
            {selected.data.kind === "video" && (
              <div className="field-row">
                <label className="field"><span>时长（秒）</span>
                  <input type="number" min={3} max={15} value={selected.data.duration ?? 5}
                    onChange={(e) => patchNode(selected.id, { duration: Number(e.target.value) })} />
                </label>
                <label className="field"><span>画幅</span>
                  <select value={selected.data.aspect ?? "9:16"}
                    onChange={(e) => patchNode(selected.id, { aspect: e.target.value })}>
                    {["9:16", "16:9", "1:1", "3:4", "4:3", "21:9"].map((a) => <option key={a} value={a}>{a}</option>)}
                  </select>
                </label>
              </div>
            )}
            {selected.data.kind === "audio" && (
              <div className="field-row">
                <label className="field"><span>音色（硅基：anna/bella/charles…）</span>
                  <input value={selected.data.voice ?? ""}
                    onChange={(e) => patchNode(selected.id, { voice: e.target.value })} />
                </label>
                <label className="field"><span>语速</span>
                  <input type="number" min={0.5} max={2} step={0.1} value={selected.data.speed ?? 1}
                    onChange={(e) => patchNode(selected.id, { speed: Number(e.target.value) })} />
                </label>
              </div>
            )}
            {selected.data.kind === "image" && (
              <label className="field"><span>尺寸</span>
                <select value={selected.data.size ?? "768x1344"}
                  onChange={(e) => patchNode(selected.id, { size: e.target.value })}>
                  {["768x1344", "1024x1024", "1344x768", "720x1280", "1080x1920"].map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </label>
            )}
            <label className="field"><span>状态</span>
              <select value={selected.data.status}
                onChange={(e) => patchNode(selected.id, { status: e.target.value as NodeStatus })}>
                {(Object.keys(STATUS_LABEL) as NodeStatus[]).map((s) => (
                  <option key={s} value={s}>{STATUS_LABEL[s]}</option>
                ))}
              </select>
            </label>
            <div className="chip-row">
              {(["", "#ff7a1a", "#4da3ff", "#2ecc71", "#b06bff", "#ff5a5a"] as const).map((c) => (
                <button key={c || "none"} className="color-dot" title={c || "无标记"}
                  style={{ background: c || "transparent", borderColor: c || "#555" }}
                  onClick={() => patchNode(selected.id, { color: c || undefined })} />
              ))}
              <button className={`chip${selected.data.muted ? " on" : ""}`} onClick={() => toggleFlag([selected.id], "muted")}>静音</button>
              <button className={`chip${selected.data.bypass ? " on" : ""}`} onClick={() => toggleFlag([selected.id], "bypass")}>旁路</button>
              <button className={`chip${selected.data.pinned ? " on" : ""}`} onClick={() => toggleFlag([selected.id], "pinned")}>固定</button>
              <button className={`chip${selected.data.collapsed ? " on" : ""}`} onClick={() => toggleFlag([selected.id], "collapsed")}>折叠</button>
            </div>
            {(selected.data.kind === "image" || selected.data.kind === "video") && style && (
              <p className="muted small">生成自动带画风「{styleName}」锚点：{style.anchor}；避开：{style.negative}</p>
            )}
            {selected.data.progress && <p className="warn small">{selected.data.progress}</p>}
            {selected.data.error && <p className="warn small">{selected.data.error}</p>}
            <div className="inspector-actions">
              <button className="btn primary" onClick={() => enqueue([selected.id], `运行「${selected.data.title}」`)}>
                {selected.data.kind === "image" ? "AI 生图（免费通道）" :
                 selected.data.kind === "video" ? "AI 生视频（异步轮询）" :
                 selected.data.kind === "audio" ? "AI 配音合成" : "AI 生成内容"}
              </button>
              {selected.data.kind === "asset" && (
                <button className="btn" onClick={() => void runNode(selected.id, { force: true, assetImage: true })}>
                  生成定妆图（生图通道）
                </button>
              )}
              <button className="btn" onClick={() => uploadRef.current?.click()}>上传文件到此节点</button>
              {selected.data.mediaId && (
                <>
                  <button className="btn" onClick={() => void downloadMedia(selected)}>下载媒体（{selected.data.mediaName ?? "文件"}）</button>
                  <button className="btn" onClick={async () => {
                    if (selected.data.mediaId) await deleteMedia(selected.data.mediaId).catch(() => undefined);
                    patchNode(selected.id, { mediaId: undefined, mediaName: undefined, status: "draft", inputHash: undefined });
                  }}>清除媒体</button>
                </>
              )}
              <button className="btn" onClick={() => duplicateNodes([selected])}>复制一份</button>
              <button className="btn danger" onClick={() => deleteNodes([selected.id])}>删除节点</button>
            </div>
            <input ref={uploadRef} type="file" hidden
              accept={selected.data.kind === "image" || selected.data.kind === "asset" ? "image/*" : selected.data.kind === "video" ? "video/*" : selected.data.kind === "audio" ? "audio/*" : "*/*"}
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (!f) return;
                const mediaId = uid("media");
                await saveMedia({ id: mediaId, blob: f, name: f.name, type: f.type });
                patchNode(selected.id, { mediaId, mediaName: f.name, status: "done", error: undefined });
                showToast(`已存入本地：${f.name}`);
              }} />
            {(upstreamOf.length > 0 || downstreamOf.length > 0) && (
              <div className="link-list">
                {upstreamOf.length > 0 && <p className="muted small">上游：{upstreamOf.map((n) => (
                  <button key={n.id} className="link-btn" onClick={() => jumpTo(n.id)}>{n.data.title}</button>
                ))}</p>}
                {downstreamOf.length > 0 && <p className="muted small">下游：{downstreamOf.map((n) => (
                  <button key={n.id} className="link-btn" onClick={() => jumpTo(n.id)}>{n.data.title}</button>
                ))}</p>}
              </div>
            )}
            {selected.data.versions && selected.data.versions.length > 0 && (
              <div className="version-list">
                <h4>历史版本（{selected.data.versions.length}）</h4>
                {[...selected.data.versions].reverse().map((v, i) => (
                  <div key={`${v.at}-${i}`} className="version-row">
                    <span className="muted small">
                      {new Date(v.at).toLocaleTimeString("zh-CN", { hour12: false })} {v.note ?? ""}
                      {v.mediaName ? ` · ${v.mediaName}` : ""}
                    </span>
                    <button className="btn ghost small" onClick={() => patchNode(selected.id, {
                      content: v.content ?? selected.data.content,
                      mediaId: v.mediaId, mediaName: v.mediaName, status: "done", inputHash: undefined,
                    })}>回退到此版</button>
                  </div>
                ))}
              </div>
            )}
            <p className="muted small">双击节点标题/内容可直接在节点上改；选中后上方有浮动工具条，边角可拉伸。</p>
          </aside>
        )}
      </div>

      {/* 手机底栏 */}
      <nav className="mobile-bar">
        <button onClick={() => setPanel("lazy")}>懒人</button>
        <button onClick={() => setPanel(panel === "library" ? null : "library")}>加节点</button>
        <button className="primary" onClick={() => runChain()}>▶ 运行</button>
        <button onClick={() => setPanel(panel === "queue" ? null : "queue")}>队列</button>
        <button onClick={() => setPanel("more")}>更多</button>
      </nav>

      {panel === "more" && (
        <div className="panel-overlay" onClick={() => setPanel(null)}>
          <div className="panel" onClick={(e) => e.stopPropagation()}>
            <div className="panel-head"><h2>更多</h2>
              <button className="btn ghost" onClick={() => setPanel(null)}>关闭</button></div>
            <div className="more-grid">
              <button className="btn" onClick={() => { setPanel("shots"); }}>分镜表 / 资产</button>
              <button className="btn" onClick={() => { autoLayout(); setPanel(null); }}>一键整理</button>
              <button className="btn" onClick={() => { applyLayout(layout === "panorama" ? "swimlane" : "panorama"); setPanel(null); }}>
                {layout === "panorama" ? "切泳道布局" : "切全景布局"}
              </button>
              <button className="btn" onClick={() => { exportJson(); setPanel(null); }}>导出 JSON</button>
              <button className="btn" onClick={() => { setPanel(null); importRef.current?.click(); }}>导入 JSON</button>
              <button className="btn" onClick={newProject}>新项目</button>
              <button className="btn" onClick={() => setPanel("help")}>快捷键与说明</button>
              <label className="switch">
                <input type="checkbox" checked={runAll} onChange={(e) => setRunAll(e.target.checked)} />
                整链运行全部（关=只重跑变化的）
              </label>
            </div>
            <label className="field"><span>切换项目</span>
              <select value={projectId} onChange={(e) => void switchProject(e.target.value)}>
                {!projects.some((p) => p.id === projectId) && <option value={projectId}>{projectName}（当前）</option>}
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
          </div>
        </div>
      )}

      {panel === "lazy" && (
        <LazyPanel styleName={styleName} onStyleChange={setStyleName} configs={configs}
          onApply={applyDecision} onClose={() => setPanel(null)} />
      )}
      {panel === "style" && (
        <StylePanel styleName={styleName} onPick={(name) => { setStyleName(name); showToast(`画风已换：${name}`); }}
          onClose={() => setPanel(null)} />
      )}
      {panel === "settings" && (
        <SettingsPanel configs={configs} onChange={setConfigs} onClose={() => setPanel(null)} />
      )}
      {panel === "palette" && (
        <CommandPalette actions={paletteActions} nodes={nodes} onJump={jumpTo} onClose={() => setPanel(null)} />
      )}
      {panel === "help" && (
        <div className="panel-overlay" onClick={() => setPanel(null)}>
          <div className="panel" onClick={(e) => e.stopPropagation()}>
            <div className="panel-head"><h2>操作与快捷键</h2>
              <button className="btn ghost" onClick={() => setPanel(null)}>关闭</button></div>
            <ul className="help-list">
              <li>运行：Ctrl+Enter 整链入队 · Ctrl+Shift+Enter 插队最前 · Ctrl+Alt+Enter 中断 · Q 队列/历史</li>
              <li>整链默认只重跑变化的节点（内容/上游/画风变了才跑），「更多」里可切全部重跑</li>
              <li>分组：框选后 Ctrl+G 成组，拖框整组走，Ctrl+Shift+G 解组；选中多节点顶部可对齐/分布</li>
              <li>节点：Ctrl+M 静音 · Ctrl+B 旁路（上游直通）· Alt+C 折叠 · P 固定 · 双击标题/内容直接改</li>
              <li>建节点：双击空白速建 · 拖线落到空白处建节点并自动连线 · 节点库模板可拖拽</li>
              <li>连线：拖右侧圆点到左侧；拖端点改接；成环/重复会被拦；点连线可改标签/走向/动画；L 藏/显连线</li>
              <li>编辑：Ctrl+K 命令面板 · Ctrl+F 查找 · Ctrl+A 全选 · Ctrl+C/V/D 复制 · 方向键微移（Shift 大步）· . 全图/选中适配</li>
              <li>文件：Ctrl+S 导出 · Ctrl+O 导入 · 数据只存本机浏览器，Key 永不导出</li>
              <li>生视频：智谱 cogvideox-flash 免费 / Agnes 限时免费 / 硅基 MiniMax-H3 付费慎开；上游图片自动作首帧</li>
              <li>配音：硅基 CosyVoice 合成，音色 anna/bella/charles 等；台词写在音频节点里</li>
            </ul>
            <label className="switch">
              <input type="checkbox" checked={runAll} onChange={(e) => setRunAll(e.target.checked)} />
              整链运行全部节点（关=只重跑变化的，省额度）
            </label>
            <div className="panel-actions">
              <button className="btn danger" onClick={async () => {
                if (!window.confirm(`删除项目「${projectName}」？本地数据删了找不回。`)) return;
                await deleteProject(projectId).catch(() => undefined);
                setPanel(null); newProject();
              }}>删除当前项目</button>
            </div>
          </div>
        </div>
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

export default function App() {
  return (
    <ReactFlowProvider>
      <CanvasApp />
    </ReactFlowProvider>
  );
}
