import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  addEdge,
  reconnectEdge,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { JiuNode } from "./components/JiuNode";
import { JiuEdge } from "./components/JiuEdge";
import { LazyPanel, type Decision } from "./components/LazyPanel";
import { StylePanel } from "./components/StylePanel";
import { SettingsPanel } from "./components/SettingsPanel";
import { styleByName } from "./data/styles";
import {
  firstUsable,
  loadProviderConfigs,
  saveProviderConfigs,
  type ProviderConfig,
} from "./data/providers";
import { chatComplete, generateImage } from "./lib/api";
import {
  deleteProject,
  listProjects,
  loadProject,
  saveMedia,
  saveProject,
} from "./lib/db";
import {
  KIND_LABEL,
  STATUS_LABEL,
  uid,
  type JiuNodeData,
  type NodeKind,
  type NodeStatus,
  type ProjectDoc,
} from "./lib/types";

/* nodeTypes/edgeTypes 模块级定义（React Flow 官方性能做法：
   身份不变才不会整画布重挂载）；onlyRenderVisibleElements
   只渲染视口内节点（借鉴 ComfyUI/大图编辑器的可见性裁剪）。 */
const nodeTypes = { jiu: JiuNode };
const edgeTypes = { jiu: JiuEdge };
const defaultEdgeOptions = {
  type: "jiu",
  markerEnd: { type: MarkerType.ArrowClosed, color: "#ff7a1a", width: 18, height: 18 },
};
const LANES: NodeKind[] = ["text", "asset", "image", "video", "audio"];

type JNode = Node<JiuNodeData>;

function makeNode(kind: NodeKind, title: string, content: string, x: number, y: number): JNode {
  return {
    id: uid(kind),
    type: "jiu",
    position: { x, y },
    data: { kind, title, content, status: "draft" },
  };
}

function demoProject(): { nodes: JNode[]; edges: Edge[] } {
  const nodes = [
    makeNode("text", "立项：《桥上卸剑》", "修桥匠用一根缆绳卸掉所有人的兵器，守一座桥。立意：止戈守护。", 40, 180),
    makeNode("asset", "角色：陆横江（27岁）", "修桥匠，沉稳，缆法卸械不伤人。定妆图放这里锁定一致性。", 380, 60),
    makeNode("asset", "场景：横江索桥", "清晨云雾，木石索桥，远山层叠。", 380, 320),
    makeNode("text", "镜1 分镜", "全景：索桥横跨江面，陆横江立于桥心，缆绳垂落。台词：「桥在，路就在。」", 720, 180),
    makeNode("image", "镜1 生图", "点右侧面板「AI 生图」用免费通道生成，或上传图片。", 1060, 180),
    makeNode("video", "镜1 视频", "图生视频节点（本版先占位接线，生成走空间版/免费通道）。", 1400, 180),
    makeNode("audio", "镜1 配音", "上传配音或后续接免费 TTS。", 1060, 460),
  ];
  const link = (a: number, b: number): Edge => ({
    id: uid("e"), source: nodes[a].id, target: nodes[b].id, ...defaultEdgeOptions,
  });
  return { nodes, edges: [link(0, 1), link(0, 2), link(1, 3), link(2, 3), link(3, 4), link(4, 5), link(3, 6)] };
}

function CanvasApp() {
  const [nodes, setNodes, onNodesChange] = useNodesState<JNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [projectId, setProjectId] = useState("");
  const [projectName, setProjectName] = useState("未命名项目");
  const [styleName, setStyleName] = useState("3D国漫");
  const [projects, setProjects] = useState<ProjectDoc[]>([]);
  const [layout, setLayout] = useState<"panorama" | "swimlane">("panorama");
  const [panel, setPanel] = useState<"lazy" | "style" | "settings" | "help" | null>(null);
  const [configs, setConfigs] = useState<Record<string, ProviderConfig>>(() => loadProviderConfigs());
  const [toast, setToast] = useState("");
  const [saveState, setSaveState] = useState("本地保存");
  const [search, setSearch] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; nodeId?: string; flowX: number; flowY: number } | null>(null);
  const flow = useReactFlow();
  const loadedRef = useRef(false);
  const panoramaRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  const historyRef = useRef<{ nodes: JNode[]; edges: Edge[] }[]>([]);
  const futureRef = useRef<{ nodes: JNode[]; edges: Edge[] }[]>([]);
  const clipboardRef = useRef<JNode[]>([]);
  const importRef = useRef<HTMLInputElement>(null);
  const uploadRef = useRef<HTMLInputElement>(null);

  const selected = useMemo(() => nodes.find((n) => n.selected) ?? null, [nodes]);
  const style = styleByName(styleName);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(""), 3600);
  }, []);

  /* ---------- 本地持久化（IndexedDB，防抖自动保存） ---------- */
  useEffect(() => {
    void (async () => {
      /* IndexedDB 偶发不回（无头/隐私模式）：1.5 秒超时先上示例，
         不让首屏空白等死；之后自动保存照常尝试落库。 */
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
        setNodes((first.nodes as JNode[]) ?? []);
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
        setSaveState(`已存本地 ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`);
        setProjects(await listProjects().catch(() => []));
      }).catch(() => setSaveState("本地保存超时/失败（浏览器存储受限，先导出 JSON 备份）"));
    }, 600);
    return () => window.clearTimeout(t);
  }, [nodes, edges, projectName, styleName, projectId]);

  useEffect(() => saveProviderConfigs(configs), [configs]);

  /* ---------- 历史（撤销/重做，借鉴 tldraw/Excalidraw 的键盘优先） ---------- */
  const snapshot = useCallback(() => {
    historyRef.current.push({ nodes: structuredClone(nodes), edges: structuredClone(edges) });
    if (historyRef.current.length > 60) historyRef.current.shift();
    futureRef.current = [];
  }, [nodes, edges]);

  const undo = useCallback(() => {
    const prev = historyRef.current.pop();
    if (!prev) return;
    futureRef.current.push({ nodes: structuredClone(nodes), edges: structuredClone(edges) });
    setNodes(prev.nodes); setEdges(prev.edges);
  }, [nodes, edges, setNodes, setEdges]);

  const redo = useCallback(() => {
    const next = futureRef.current.pop();
    if (!next) return;
    historyRef.current.push({ nodes: structuredClone(nodes), edges: structuredClone(edges) });
    setNodes(next.nodes); setEdges(next.edges);
  }, [nodes, edges, setNodes, setEdges]);

  /* ---------- 节点操作 ---------- */
  const addNode = useCallback((kind: NodeKind, at?: { x: number; y: number }) => {
    snapshot();
    const pos = at ?? flow.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
    const node = makeNode(kind, `新${KIND_LABEL[kind]}节点`, "", pos.x - 110, pos.y - 60);
    setNodes((ns) => [...ns.map((n) => ({ ...n, selected: false })), { ...node, selected: true }]);
  }, [flow, setNodes, snapshot]);

  const patchNode = useCallback((id: string, part: Partial<JiuNodeData>) => {
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...part } } : n)));
  }, [setNodes]);

  /* 删除节点时保留连线：入边×出边自动绕接（借鉴 ComfyUI
     「Keep all links when deleting nodes」） */
  const deleteNodes = useCallback((ids: string[]) => {
    if (!ids.length) return;
    snapshot();
    setEdges((es) => {
      const kept = es.filter((e) => !ids.includes(e.source) && !ids.includes(e.target));
      const bypass: Edge[] = [];
      for (const id of ids) {
        const ins = es.filter((e) => e.target === id && !ids.includes(e.source));
        const outs = es.filter((e) => e.source === id && !ids.includes(e.target));
        for (const i of ins) for (const o of outs) {
          if (i.source !== o.target && !kept.some((e) => e.source === i.source && e.target === o.target))
            bypass.push({ id: uid("e"), source: i.source, target: o.target, ...defaultEdgeOptions });
        }
      }
      return [...kept, ...bypass];
    });
    setNodes((ns) => ns.filter((n) => !ids.includes(n.id)));
  }, [setEdges, setNodes, snapshot]);

  const duplicateSelected = useCallback(() => {
    const sel = nodes.filter((n) => n.selected);
    if (!sel.length) return;
    snapshot();
    const copies = sel.map((n) => ({
      ...structuredClone(n), id: uid(n.data.kind),
      position: { x: n.position.x + 40, y: n.position.y + 40 }, selected: true,
    }));
    setNodes((ns) => [...ns.map((n) => ({ ...n, selected: false })), ...copies]);
  }, [nodes, setNodes, snapshot]);

  /* ---------- 布局：全景 / 泳道 ---------- */
  const applyLayout = useCallback((next: "panorama" | "swimlane") => {
    if (next === layout) { flow.fitView({ padding: 0.15 }); return; }
    if (next === "swimlane") {
      panoramaRef.current = new Map(nodes.map((n) => [n.id, { ...n.position }]));
      const counters = new Map<NodeKind, number>();
      setNodes((ns) => ns.map((n) => {
        const col = LANES.indexOf(n.data.kind);
        const row = counters.get(n.data.kind) ?? 0;
        counters.set(n.data.kind, row + 1);
        return { ...n, position: { x: 40 + col * 340, y: 40 + row * 240 } };
      }));
    } else {
      setNodes((ns) => ns.map((n) => {
        const p = panoramaRef.current.get(n.id);
        return p ? { ...n, position: p } : n;
      }));
    }
    setLayout(next);
    window.setTimeout(() => flow.fitView({ padding: 0.12 }), 60);
  }, [flow, layout, nodes, setNodes]);

  /* ---------- 连线 ---------- */
  const isValidConnection = useCallback((c: Connection | Edge) => {
    if (c.source === c.target) return false;
    return !edges.some((e) => e.source === c.source && e.target === c.target);
  }, [edges]);

  const onConnect = useCallback((c: Connection) => {
    snapshot();
    setEdges((es) => addEdge({ ...c, ...defaultEdgeOptions }, es));
  }, [setEdges, snapshot]);

  const onReconnect = useCallback((oldEdge: Edge, c: Connection) => {
    snapshot();
    setEdges((es) => reconnectEdge(oldEdge, c, es));
  }, [setEdges, snapshot]);

  /* ---------- AI 生成（直连免费通道） ---------- */
  const upstreamText = useCallback((id: string): string => {
    const ins = edges.filter((e) => e.target === id).map((e) => nodes.find((n) => n.id === e.source)).filter(Boolean) as JNode[];
    return ins.map((n) => `【${n.data.title}】${n.data.content}`).join("\n");
  }, [edges, nodes]);

  const runNode = useCallback(async (node: JNode): Promise<boolean> => {
    if (node.data.kind === "image") {
      const usable = firstUsable("image", configs);
      if (!usable) { patchNode(node.id, { status: "error", error: "没有可用的生图通道：去 API 设置启用一家并填 Key（硅基 Kolors / 智谱 cogview 免费）" }); return false; }
      patchNode(node.id, { status: "running", error: undefined });
      try {
        const prompt = `${style?.anchor ?? ""}，${node.data.content || node.data.title}。避免：${style?.negative ?? ""}`;
        const blob = await generateImage(usable.config, prompt);
        const mediaId = uid("media");
        await saveMedia({ id: mediaId, blob, name: `${node.data.title}.png`, type: blob.type || "image/png" });
        patchNode(node.id, { status: "done", mediaId, mediaName: `${node.data.title}.png`, error: undefined });
        return true;
      } catch (e) {
        patchNode(node.id, { status: "error", error: e instanceof Error ? e.message : String(e) });
        return false;
      }
    }
    if (node.data.kind === "text" || node.data.kind === "asset") {
      const usable = firstUsable("chat", configs);
      if (!usable) { patchNode(node.id, { status: "error", error: "没有可用的对话通道：去 API 设置启用一家（Kilo 免 Key 可直接开）" }); return false; }
      patchNode(node.id, { status: "running", error: undefined });
      try {
        const up = upstreamText(node.id);
        const text = await chatComplete(usable.config, [
          { role: "system", content: `你是 AI 漫剧编剧/策划。画风：${styleName}（${style?.anchor ?? ""}）。成年角色，打斗卸械不伤人。直接给成品内容，不要解释。` },
          { role: "user", content: `${up ? `上游内容：\n${up}\n\n` : ""}请完成这个节点「${node.data.title}」：${node.data.content || "（按标题发挥）"}` },
        ]);
        patchNode(node.id, { status: "done", content: text, error: undefined });
        return true;
      } catch (e) {
        patchNode(node.id, { status: "error", error: e instanceof Error ? e.message : String(e) });
        return false;
      }
    }
    patchNode(node.id, { status: "error", error: "视频/音频生成本版未接直连（异步接口待接），可先上传文件占位" });
    return false;
  }, [configs, patchNode, style, styleName, upstreamText]);

  /* 运行整链：按拓扑序逐个跑文本/图片节点（借鉴 ComfyUI 队列） */
  const runChain = useCallback(async () => {
    const runnable = nodes.filter((n) => n.data.kind === "text" || n.data.kind === "image" || n.data.kind === "asset");
    if (!runnable.length) { showToast("画布上没有可运行的文本/图片节点"); return; }
    const order: JNode[] = [];
    const seen = new Set<string>();
    const visit = (n: JNode) => {
      if (seen.has(n.id)) return;
      seen.add(n.id);
      for (const e of edges.filter((e) => e.target === n.id)) {
        const up = nodes.find((x) => x.id === e.source);
        if (up && runnable.includes(up)) visit(up);
      }
      order.push(n);
    };
    runnable.forEach(visit);
    showToast(`开始运行 ${order.length} 个节点（拓扑序）…`);
    let ok = 0;
    for (const n of order) if (await runNode(n)) ok++;
    showToast(`运行完成：${ok}/${order.length} 成功，失败原因写在节点上`);
  }, [edges, nodes, runNode, showToast]);

  /* ---------- 懒人决策卡铺画布 ---------- */
  const applyDecision = useCallback((d: Decision) => {
    snapshot();
    setProjectName(`《${d.title}》`);
    setStyleName(d.styleName);
    const st = styleByName(d.styleName);
    const created: JNode[] = [];
    const links: Edge[] = [];
    const link = (a: JNode, b: JNode) => links.push({ id: uid("e"), source: a.id, target: b.id, ...defaultEdgeOptions });
    const root = makeNode("text", `立项：《${d.title}》`, `${d.logline}\n题材：${d.genre}｜规模：${d.episodes}｜画风：${d.styleName}\n锚点：${st?.anchor ?? ""}\n负面：${st?.negative ?? ""}`, 40, 320);
    created.push(root);
    const charNodes = d.characters.map((c, i) => {
      const n = makeNode("asset", `角色：${c.name}`, `${c.desc}。定妆提示词：${st?.anchor ?? ""}，${c.desc}，成年面孔，全身定妆图`, 380, 60 + i * 240);
      link(root, n); created.push(n); return n;
    });
    d.shots.forEach((s, i) => {
      const y = 40 + i * 250;
      const shot = makeNode("text", s.title, `生图提示词：${s.prompt}\n台词：${s.dialogue}`, 720, y);
      const img = makeNode("image", `${s.title} 生图`, s.prompt, 1060, y);
      const vid = makeNode("video", `${s.title} 视频`, "图生视频（待接免费通道）", 1400, y);
      const aud = makeNode("audio", `${s.title} 配音`, s.dialogue, 1060, y + 150);
      charNodes.forEach((c) => link(c, shot));
      link(shot, img); link(img, vid); link(shot, aud);
      created.push(shot, img, vid, aud);
    });
    setNodes(created);
    setEdges(links);
    setPanel(null);
    showToast(`已铺好《${d.title}》流水线：${created.length} 个节点`);
    window.setTimeout(() => flow.fitView({ padding: 0.1 }), 80);
  }, [flow, setEdges, setNodes, showToast, snapshot]);

  /* ---------- 导入 / 导出（与空间版互通的 JSON） ---------- */
  const exportJson = useCallback(() => {
    const doc = {
      format: "jiuwei-web", version: 1, exportedAt: new Date().toISOString(),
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
      /* 兼容三种形状：jiuwei-web 导出 / 通用 {nodes,edges} /
         空间版风格 {project:{...},nodes,edges} 与 {data:{nodes,edges}} */
      const inner = (doc.data as Record<string, unknown>) ?? doc;
      const rawNodes = (inner.nodes as Record<string, unknown>[]) ?? [];
      const rawEdges = (inner.edges as Record<string, unknown>[]) ?? [];
      if (!rawNodes.length) throw new Error("文件里没有节点");
      snapshot();
      const imported: JNode[] = rawNodes.map((n, i) => {
        const data = (n.data as Record<string, unknown>) ?? {};
        const kind = (["text", "image", "video", "audio", "asset"].includes(String(data.kind ?? n.kind ?? n.type))
          ? String(data.kind ?? n.kind ?? n.type) : "text") as NodeKind;
        const pos = (n.position as { x?: number; y?: number }) ?? {};
        return {
          id: String(n.id ?? uid(kind)), type: "jiu",
          position: { x: Number(pos.x ?? (i % 5) * 340), y: Number(pos.y ?? Math.floor(i / 5) * 240) },
          data: {
            kind,
            title: String(data.title ?? n.title ?? n.label ?? `节点${i + 1}`),
            content: String(data.content ?? n.content ?? n.prompt ?? ""),
            status: (String(data.status ?? "draft") as NodeStatus),
            mediaId: data.mediaId ? String(data.mediaId) : undefined,
            mediaName: data.mediaName ? String(data.mediaName) : undefined,
          },
        };
      });
      const ids = new Set(imported.map((n) => n.id));
      const importedEdges: Edge[] = rawEdges
        .filter((e) => ids.has(String(e.source)) && ids.has(String(e.target)))
        .map((e) => ({ id: String(e.id ?? uid("e")), source: String(e.source), target: String(e.target), ...defaultEdgeOptions }));
      const proj = (inner.project as Record<string, unknown>) ?? {};
      if (proj.name) setProjectName(String(proj.name));
      if (proj.styleName && styleByName(String(proj.styleName))) setStyleName(String(proj.styleName));
      setNodes(imported); setEdges(importedEdges);
      showToast(`已导入 ${imported.length} 个节点、${importedEdges.length} 条连线`);
      window.setTimeout(() => flow.fitView({ padding: 0.12 }), 80);
    } catch (e) {
      showToast(`导入失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [flow, setEdges, setNodes, showToast, snapshot]);

  /* ---------- 项目切换 ---------- */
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
    setNodes((p.nodes as JNode[]) ?? []); setEdges((p.edges as Edge[]) ?? []);
    window.setTimeout(() => flow.fitView({ padding: 0.12 }), 80);
  }, [flow, setEdges, setNodes]);

  /* ---------- 快捷键 ---------- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") { e.preventDefault(); setSearch(""); return; }
      if (typing) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) { e.preventDefault(); undo(); }
      else if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey))) { e.preventDefault(); redo(); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
        clipboardRef.current = structuredClone(nodes.filter((n) => n.selected));
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v" && clipboardRef.current.length) {
        snapshot();
        const copies = clipboardRef.current.map((n) => ({
          ...structuredClone(n), id: uid(n.data.kind),
          position: { x: n.position.x + 50, y: n.position.y + 50 }, selected: true,
        }));
        setNodes((ns) => [...ns.map((n) => ({ ...n, selected: false })), ...copies]);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") { e.preventDefault(); duplicateSelected(); }
      else if (e.key === "Delete" || e.key === "Backspace") {
        const selEdges = edges.filter((x) => x.selected).map((x) => x.id);
        if (selEdges.length) { snapshot(); setEdges((es) => es.filter((x) => !selEdges.includes(x.id))); }
        deleteNodes(nodes.filter((n) => n.selected).map((n) => n.id));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [deleteNodes, duplicateSelected, edges, nodes, redo, setEdges, setNodes, snapshot, undo]);

  const searchHits = useMemo(() => {
    if (!search?.trim()) return [];
    const q = search.trim();
    return nodes.filter((n) => `${n.data.title}${n.data.content}`.includes(q)).slice(0, 12);
  }, [nodes, search]);

  const jumpTo = useCallback((n: JNode) => {
    setNodes((ns) => ns.map((x) => ({ ...x, selected: x.id === n.id })));
    flow.setCenter(n.position.x + 120, n.position.y + 80, { zoom: 1.1, duration: 400 });
    setSearch(null);
  }, [flow, setNodes]);

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">🦊 九尾<span>网页版</span></div>
        <input className="project-name" value={projectName} onChange={(e) => setProjectName(e.target.value)} aria-label="项目名" />
        <select value={projectId} onChange={(e) => void switchProject(e.target.value)} aria-label="切换项目">
          {!projects.some((p) => p.id === projectId) && <option value={projectId}>{projectName}（当前）</option>}
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <button className="btn" onClick={newProject}>新项目</button>
        <button className="btn primary" onClick={() => setPanel("lazy")}>懒人入口</button>
        <button className="btn" onClick={() => setPanel("style")}>画风：{styleName}</button>
        <button className="btn" onClick={() => setPanel("settings")}>API 设置</button>
        <div className="seg">
          <button className={layout === "panorama" ? "on" : ""} onClick={() => applyLayout("panorama")}>全景</button>
          <button className={layout === "swimlane" ? "on" : ""} onClick={() => applyLayout("swimlane")}>泳道</button>
        </div>
        <button className="btn" onClick={() => void runChain()}>▶ 运行整链</button>
        <button className="btn" onClick={exportJson}>导出</button>
        <button className="btn" onClick={() => importRef.current?.click()}>导入</button>
        <button className="btn ghost" onClick={() => setPanel("help")}>快捷键</button>
        <span className="save-state">{saveState} · {nodes.length} 节点 {edges.length} 连线</span>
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
            <button key={k} className="tool-btn" onClick={() => addNode(k)} title={`添加${KIND_LABEL[k]}节点`}>
              {KIND_LABEL[k]}
            </button>
          ))}
          <div className="toolbar-sep" />
          <button className="tool-btn" onClick={undo} title="Ctrl+Z">撤销</button>
          <button className="tool-btn" onClick={redo} title="Ctrl+Shift+Z">重做</button>
          <button className="tool-btn" onClick={() => flow.fitView({ padding: 0.12 })}>全图</button>
          <button className="tool-btn" onClick={() => setSearch("")} title="Ctrl+F">查找</button>
        </aside>

        <div className="canvas-wrap" onClick={() => setMenu(null)}>
          <ReactFlow
            nodes={nodes}
            edges={edges}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onReconnect={onReconnect}
            isValidConnection={isValidConnection}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            defaultEdgeOptions={defaultEdgeOptions}
            onlyRenderVisibleElements
            snapToGrid
            snapGrid={[20, 20]}
            fitView
            minZoom={0.08}
            maxZoom={2.5}
            deleteKeyCode={null}
            multiSelectionKeyCode="Shift"
            selectionOnDrag
            panOnDrag={[1, 2]}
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
            onPaneClick={() => setMenu(null)}
            proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={24} size={1.4} color="#3a3f4a" />
            <Controls position="bottom-left" />
            <MiniMap
              position="bottom-right"
              pannable
              zoomable
              nodeColor={(n) => ({ text: "#4da3ff", image: "#ff7a1a", video: "#b06bff", audio: "#2ecc71", asset: "#ffb020" }[(n.data as JiuNodeData).kind] ?? "#888")}
              maskColor="rgba(10,12,16,0.72)"
            />
          </ReactFlow>

          {search !== null && (
            <div className="search-box">
              <input autoFocus placeholder="查找节点（标题/内容）…" value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setSearch(null);
                  if (e.key === "Enter" && searchHits[0]) jumpTo(searchHits[0]);
                }} />
              {searchHits.map((n) => (
                <button key={n.id} onClick={() => jumpTo(n)}>
                  {KIND_LABEL[n.data.kind]} · {n.data.title}
                </button>
              ))}
              {search.trim() && searchHits.length === 0 && <span className="muted small">没找到</span>}
            </div>
          )}

          {menu && (
            <div className="context-menu" style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
              {menu.nodeId ? (
                <>
                  <button onClick={() => { const n = nodes.find((x) => x.id === menu.nodeId); if (n) void runNode(n); setMenu(null); }}>▶ 运行此节点</button>
                  <button onClick={() => { duplicateSelected(); setMenu(null); }}>复制一份（Ctrl+D）</button>
                  <button onClick={() => { deleteNodes([menu.nodeId!]); setMenu(null); }}>删除（连线自动绕接）</button>
                </>
              ) : (
                LANES.map((k) => (
                  <button key={k} onClick={() => { addNode(k, { x: menu.flowX, y: menu.flowY }); setMenu(null); }}>
                    在此添加{KIND_LABEL[k]}节点
                  </button>
                ))
              )}
            </div>
          )}
        </div>

        {selected && (
          <aside className="inspector">
            <div className="panel-head">
              <h3>{KIND_LABEL[selected.data.kind]}节点</h3>
              <button className="btn ghost" onClick={() => setNodes((ns) => ns.map((n) => ({ ...n, selected: false })))}>收起</button>
            </div>
            <label className="field"><span>标题</span>
              <input value={selected.data.title} onChange={(e) => patchNode(selected.id, { title: e.target.value })} />
            </label>
            <label className="field"><span>{selected.data.kind === "image" ? "生图提示词" : "内容 / 台词 / 说明"}</span>
              <textarea rows={7} value={selected.data.content}
                onChange={(e) => patchNode(selected.id, { content: e.target.value })} />
            </label>
            <label className="field"><span>状态</span>
              <select value={selected.data.status}
                onChange={(e) => patchNode(selected.id, { status: e.target.value as NodeStatus })}>
                {(Object.keys(STATUS_LABEL) as NodeStatus[]).map((s) => (
                  <option key={s} value={s}>{STATUS_LABEL[s]}</option>
                ))}
              </select>
            </label>
            {selected.data.kind === "image" && style && (
              <p className="muted small">生图自动带画风「{styleName}」锚点：{style.anchor}；避开：{style.negative}</p>
            )}
            {selected.data.error && <p className="warn small">{selected.data.error}</p>}
            <div className="inspector-actions">
              {(selected.data.kind === "text" || selected.data.kind === "asset") && (
                <button className="btn primary" onClick={() => void runNode(selected)}>AI 生成内容</button>
              )}
              {selected.data.kind === "image" && (
                <button className="btn primary" onClick={() => void runNode(selected)}>AI 生图（免费通道）</button>
              )}
              <button className="btn" onClick={() => uploadRef.current?.click()}>上传文件到此节点</button>
              <button className="btn" onClick={duplicateSelected}>复制一份</button>
              <button className="btn danger" onClick={() => deleteNodes([selected.id])}>删除节点</button>
            </div>
            <input ref={uploadRef} type="file" hidden
              accept={selected.data.kind === "image" ? "image/*" : selected.data.kind === "video" ? "video/*" : selected.data.kind === "audio" ? "audio/*" : "*/*"}
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (!f) return;
                const mediaId = uid("media");
                await saveMedia({ id: mediaId, blob: f, name: f.name, type: f.type });
                patchNode(selected.id, { mediaId, mediaName: f.name, status: "done", error: undefined });
                showToast(`已存入本地：${f.name}`);
              }} />
            <p className="muted small">上游连入：{edges.filter((e) => e.target === selected.id).length} 条 · 下游连出：{edges.filter((e) => e.source === selected.id).length} 条。拖节点右侧圆点到另一节点左侧即可连线；拖已有连线端点可改接。</p>
          </aside>
        )}
      </div>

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
      {panel === "help" && (
        <div className="panel-overlay" onClick={() => setPanel(null)}>
          <div className="panel" onClick={(e) => e.stopPropagation()}>
            <div className="panel-head"><h2>操作与快捷键</h2>
              <button className="btn ghost" onClick={() => setPanel(null)}>关闭</button></div>
            <ul className="help-list">
              <li>拖动画布：中键/右键拖，或滚轮缩放；左键拖框多选，Shift 点选加选</li>
              <li>连线：拖节点右侧圆点 → 另一节点左侧圆点；拖已有连线端点改接</li>
              <li>右键画布：在此加节点；右键节点：运行/复制/删除</li>
              <li>Ctrl+F 查找节点并跳转 · Ctrl+Z 撤销 · Ctrl+Shift+Z 重做</li>
              <li>Ctrl+C / Ctrl+V 复制粘贴节点 · Ctrl+D 复制一份 · Delete 删除（连线自动绕接）</li>
              <li>数据只存这台设备的浏览器（IndexedDB + localStorage），换设备用导出/导入 JSON 搬家</li>
              <li>Key 只存本地，导出文件永不含 Key</li>
            </ul>
            <button className="btn danger" onClick={async () => {
              if (!window.confirm(`删除项目「${projectName}」？本地数据删了找不回。`)) return;
              await deleteProject(projectId).catch(() => undefined);
              setPanel(null); newProject();
            }}>删除当前项目</button>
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
