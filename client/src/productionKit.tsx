/* 制作升级包（2027-01-01，6 项可升级项升进九尾）：
   ①设定图模板库 ②定妆 A/B 选型（风格库24种可选卡，含2D类8种）
   ③场景四视角包+360全景试点 ④方位锚点/轴线/昼夜检查
   ⑤后期工序+四视图体检 ⑥素材版本/额度台账/试产门禁/五关看板。
   出图一律停审核关；A/B 只分发免费通道，付费明示确认。 */
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { CinematicPanel } from "./cinematicKit";
const FIELDS = actionFields<typeof Actions>();

type Home = ApiResponse<typeof api, "jjKitHome">;
type KitNode = Home["pending"][number];
type RecordRow = Home["records"][number];

const btn = "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--text)] disabled:opacity-50";
const btnP = "rounded-[var(--radius)] bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[#10222a] disabled:opacity-50";
const card = "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4";
const input = "w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text)]";
const label = "block text-sm font-semibold";
const hint = "mt-1 text-sm leading-6 text-[var(--dim)]";

function settingsOf(n: KitNode): Record<string, string> {
  try {
    const v: unknown = JSON.parse(n.settingsJson || "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const out: Record<string, string> = {};
      for (const [k, val] of Object.entries(v)) if (typeof val === "string") out[k] = val;
      return out;
    }
  } catch { /* ignore */ }
  return {};
}
function dataOf<T extends Record<string, unknown>>(r: RecordRow | undefined): T {
  try {
    const v: unknown = JSON.parse(r?.dataJson || "{}");
    return (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as T;
  } catch { return {} as T; }
}
async function imageToBase64(url: string, maxSide = 1600): Promise<{ dataBase64: string; mimeType: "image/jpeg" }> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.crossOrigin = "anonymous";
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("图片加载失败，无法取像素"));
    el.src = url;
  });
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const cx = canvas.getContext("2d");
  if (!cx) throw new Error("浏览器不支持画布处理");
  cx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL("image/jpeg", 0.9);
  return { dataBase64: dataUrl.split(",")[1] ?? "", mimeType: "image/jpeg" };
}

export function ProductionKit({ onBack, onOpenCanvas }: {
  onBack: () => void;
  onOpenCanvas: (projectId: number) => void;
}) {
  const qc = useQueryClient();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [projectId, setProjectId] = useState(0);
  const home = useQuery({ queryKey: ["jj-kit-home"], queryFn: () => api.jjKitHome({}) });
  const projects = home.data?.projects ?? [];
  const pid = projectId || projects[0]?.id || 0;
  const nodesQ = useQuery({
    queryKey: ["jj-kit-nodes", pid],
    queryFn: () => api.jjKitProjectNodes({ projectId: pid }),
    enabled: pid > 0,
  });
  const boardQ = useQuery({
    queryKey: ["jj-kit-board", pid],
    queryFn: () => api.jjKitBoard({ projectId: pid }),
    enabled: pid > 0,
  });
  const quotaQ = useQuery({ queryKey: ["jj-kit-quota"], queryFn: () => api.jjKitQuota({}) });
  const nodes = nodesQ.data?.nodes ?? [];
  const imageNodes = nodes.filter((n) => n.kind === "image");
  const approvedImages = imageNodes.filter((n) => n.mediaUrl && settingsOf(n)["reviewStatus"] === "approved");

  const refresh = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["jj-kit-home"] }),
      qc.invalidateQueries({ queryKey: ["jj-kit-nodes"] }),
      qc.invalidateQueries({ queryKey: ["jj-kit-board"] }),
      qc.invalidateQueries({ queryKey: ["jj-kit-quota"] }),
      qc.invalidateQueries({ queryKey: ["jj-kit-assets"] }),
    ]);
  };
  const run = async (labelText: string, fn: () => Promise<string>) => {
    setBusy(labelText);
    try {
      const msg = await fn();
      setNotice(msg);
      await refresh();
    } catch (e) {
      setNotice(`${labelText}失败：${e instanceof Error ? e.message : String(e)}`);
    } finally { setBusy(""); }
  };
  /* 逐张生成（失败单家隔离）+ 台账记一笔。参考图像素由页面内联，
     只喂最接近机位一张，守参考上限。 */
  const generateNode = async (nodeId: number, refNode?: KitNode): Promise<string> => {
    const node = nodes.find((n) => n.id === nodeId);
    const st = node ? settingsOf(node) : {};
    let refImages: { dataBase64: string; mimeType: string }[] = [];
    if (refNode?.mediaUrl) {
      const px = await imageToBase64(refNode.mediaUrl);
      refImages = [{ dataBase64: px.dataBase64, mimeType: px.mimeType }];
    }
    try {
      await api.jjGenerateImage({ nodeId, refImages });
      await api.jjKitRecordQuota({
        projectId: pid || null, episode: 0, stage: "生图",
        providerName: st["providerName"] ?? "外部生图通道", baseUrl: "", channel: "image",
        model: st["extModel"] ?? "", count: 1, estYuan: 0, note: `节点${nodeId}生成成功，停审核关`,
      }).catch(() => undefined);
      return "已生成，停待审核";
    } catch (e) {
      await api.jjKitRecordQuota({
        projectId: pid || null, episode: 0, stage: "生图",
        providerName: st["providerName"] ?? "外部生图通道", baseUrl: "", channel: "image",
        model: st["extModel"] ?? "", count: 1, estYuan: 0,
        note: `节点${nodeId}生成失败：${e instanceof Error ? e.message : String(e)}`.slice(0, 480),
      }).catch(() => undefined);
      throw e;
    }
  };

  /* ---- 待审核 ---- */
  const [checkedPending, setCheckedPending] = useState<Record<number, boolean>>({});
  const pending = home.data?.pending ?? [];

  /* ---- 1 模板库 ---- */
  const templates = home.data?.templates ?? [];
  const latestTemplate = templates[0];
  const [layoutDraft, setLayoutDraft] = useState("");
  const [sheet, setSheet] = useState({ name: "", age: "26", hair: "", face: "", outfit: "", signature: "", styleCard: "3D国漫", extraNegative: "" });
  const [sheetResult, setSheetResult] = useState<{ nodeId: number; prompt: string; version: number } | null>(null);

  /* ---- 2 A/B ---- */
  const [abPrompt, setAbPrompt] = useState("");
  const [abMode, setAbMode] = useState<"providers" | "styles">("providers");
  const [abChecked, setAbChecked] = useState<Record<number, boolean>>({});
  const [abModel, setAbModel] = useState<Record<number, string>>({});
  const [abStyles, setAbStyles] = useState<Record<string, boolean>>({ "3D国漫": true, "半写实精致厚涂": true });
  const [abStyleProvider, setAbStyleProvider] = useState(0);
  const [confirmPaid, setConfirmPaid] = useState(false);
  const [candidates, setCandidates] = useState<{ nodeId: number; label: string; cls: string; priceNote: string; status: string }[]>([]);
  const [selectReason, setSelectReason] = useState("");
  const imageProviders = home.data?.imageProviders ?? [];
  const abItems = imageProviders.filter((p) => abChecked[p.id]).map((p) => ({
    providerId: p.id, model: abModel[p.id] || p.model,
  }));
  const abNeedConfirm = abItems.some((it) => {
    const p = imageProviders.find((x) => x.id === it.providerId);
    return p?.models.find((m) => m.model === it.model)?.cls !== "free";
  });

  /* ---- 3 场景包/全景 ---- */
  const [sceneForm, setSceneForm] = useState({ sourceNodeId: 0, sceneName: "", period: "昼" as "昼" | "夜" | "黄昏" | "清晨" });
  const [packNodes, setPackNodes] = useState<{ nodeId: number; view: string; label: string }[]>([]);
  const [packId, setPackId] = useState(0);
  const [packCheck, setPackCheck] = useState<Record<number, { fixed: boolean; markers: boolean; light: boolean }>>({});
  const [panoForm, setPanoForm] = useState({ sceneName: "", description: "", period: "昼" as "昼" | "夜" | "黄昏" | "清晨" });
  const [panoNodeId, setPanoNodeId] = useState(0);
  const [panoOffset, setPanoOffset] = useState(0);
  const panoDrag = useRef<{ x: number; offset: number } | null>(null);
  const panoNode = imageNodes.find((n) => n.id === panoNodeId && n.mediaUrl)
    ?? imageNodes.find((n) => settingsOf(n)["kitRole"] === "pano-capture" ? false : settingsOf(n)["kitRole"] === "panorama" && n.mediaUrl);

  /* ---- 4 方位锚点 ---- */
  const [anchorForm, setAnchorForm] = useState({ sceneName: "", faces: "临街面、后墙面、左墙面、右墙面", fixedItems: "", markers: "", light: "", period: "昼" as "昼" | "夜" | "黄昏" | "清晨", pairNodeId: "0", nodeId: "0" });
  const [tagForm, setTagForm] = useState({ nodeId: 0, sceneName: "", cameraFace: "", storyPeriod: "昼", refPeriod: "昼", standSide: "" });
  const [anchorIssues, setAnchorIssues] = useState<{ level: string; nodeId: number; title: string; detail: string; fix: string; fixable: boolean }[]>([]);
  const [driftForm, setDriftForm] = useState({ nodeId: 0, anchorId: 0 });
  const [driftResult, setDriftResult] = useState<string>("");
  const anchors = (home.data?.records ?? []).filter((r) => r.kind === "scene_anchor" && r.projectId === pid);

  /* ---- 5 后期/体检 ---- */
  const [retouchSrc, setRetouchSrc] = useState(0);
  const [cropPreset, setCropPreset] = useState("head");
  const [cropBox, setCropBox] = useState({ x: "0", y: "0", w: "32", h: "100" });
  const [brightness, setBrightness] = useState(100);
  const [temp, setTemp] = useState(0);
  const [aiRetouch, setAiRetouch] = useState({ type: "配饰数量修复", instruction: "", region: "" });
  const [qcNodeId, setQcNodeId] = useState(0);
  const [qcResult, setQcResult] = useState<{ pass: boolean; items: { label: string; ok: boolean; view: string; note: string; fix: string }[]; summary: string } | null>(null);
  const [packPick, setPackPick] = useState({ nodeId: 0, packId: 0 });

  /* ---- 6 流程 ---- */
  const [assetQuery, setAssetQuery] = useState({ query: "", assetType: "", style: "", tag: "" });
  const [assetApplied, setAssetApplied] = useState(assetQuery);
  const assetsQ = useQuery({
    queryKey: ["jj-kit-assets", assetApplied],
    queryFn: () => api.jjKitAssets(assetApplied),
  });
  const [metaForm, setMetaForm] = useState({ nodeId: 0, assetType: "角色" as "角色" | "场景" | "道具" | "画风" | "其他", tags: "", episodes: "", pitfalls: "", style: "", note: "" });
  const [refPeriod, setRefPeriod] = useState("");
  const [quotaForm, setQuotaForm] = useState({ stage: "生图" as "剧本" | "生图" | "图生视频" | "配音" | "搜索" | "其他", providerName: "", model: "", count: "1", episode: "0", note: "" });
  const [limitForm, setLimitForm] = useState({ quotaKey: "", limit: "" });
  const gate = home.data?.trialGate;
  const [gateDraft, setGateDraft] = useState<{ enabled: boolean; scopeNewProject: boolean; scopeStyle: boolean; scopeChannel: boolean } | null>(null);
  const gateValue = gateDraft ?? gate ?? { enabled: true, scopeNewProject: true, scopeStyle: true, scopeChannel: true };
  const [trialForm, setTrialForm] = useState({ scope: "newProject" as "newProject" | "style" | "channel", note: "" });

  const sections = [
    ["kit-review", "待审核"], ["kit-template", "1 设定图模板"], ["kit-casting", "2 定妆A/B"],
    ["kit-scene", "3 场景四视角"], ["kit-anchor", "4 方位锚点"], ["kit-retouch", "5 后期/体检"],
    ["kit-flow", "6 流程看板"],
  ] as const;

  const doLocalRetouch = async () => {
    const src = imageNodes.find((n) => n.id === retouchSrc) ?? approvedImages[0];
    if (!src?.mediaUrl) throw new Error("先选一张已审设定图");
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image(); el.crossOrigin = "anonymous";
      el.onload = () => resolve(el); el.onerror = () => reject(new Error("原图加载失败"));
      el.src = src.mediaUrl as string;
    });
    const presets: Record<string, [number, number, number, number]> = {
      head: [0, 0, 32, 100], front: [33, 0, 22, 100], side: [56, 0, 21, 100], back: [78, 0, 22, 100],
      custom: [Number(cropBox.x) || 0, Number(cropBox.y) || 0, Number(cropBox.w) || 32, Number(cropBox.h) || 100],
    };
    const [px, py, pw, ph] = presets[cropPreset] ?? presets["head"] as [number, number, number, number];
    const sx = Math.round(img.naturalWidth * px / 100), sy = Math.round(img.naturalHeight * py / 100);
    const sw = Math.max(1, Math.round(img.naturalWidth * pw / 100)), sh = Math.max(1, Math.round(img.naturalHeight * ph / 100));
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 1600 / Math.max(sw, sh));
    canvas.width = Math.round(sw * scale); canvas.height = Math.round(sh * scale);
    const cx = canvas.getContext("2d");
    if (!cx) throw new Error("浏览器不支持画布处理");
    cx.filter = `brightness(${brightness}%)`;
    cx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    if (temp !== 0) {
      const data = cx.getImageData(0, 0, canvas.width, canvas.height);
      for (let i = 0; i < data.data.length; i += 4) {
        data.data[i] = Math.max(0, Math.min(255, (data.data[i] ?? 0) + temp));
        data.data[i + 2] = Math.max(0, Math.min(255, (data.data[i + 2] ?? 0) - temp));
      }
      cx.putImageData(data, 0, 0);
    }
    const dataUrl = canvas.toDataURL("image/jpeg", 0.92);
    const presetLabel = { head: "头部特写", front: "正面全身", side: "左侧面全身", back: "背面全身", custom: "手调裁框" }[cropPreset] ?? cropPreset;
    const out = await api.jjKitSaveImageNode({
      projectId: pid, sourceNodeId: src.id,
      title: `${src.title}·已修·${presetLabel}`,
      dataBase64: dataUrl.split(",")[1] ?? "", mimeType: "image/jpeg", kitRole: "retouch",
      note: `【后期工序·已修】源图节点 ${src.id} 保留不动；裁区 ${presetLabel}（x${px}% y${py}% w${pw}% h${ph}%），亮度 ${brightness}%，色温偏移 ${temp}（全角色统一目标参数批量校正时逐张用同一数值）。产出 ${canvas.width}×${canvas.height}，停审核关，审核确认才进锁定包。`,
      extraSettingsJson: JSON.stringify({ cropPreset, brightness: String(brightness), temp: String(temp) }),
    });
    return `已修图落节点 ${out.nodeId}（${canvas.width}×${canvas.height}），原图保留，停待审核。`;
  };

  const doPanoCapture = async (direction: string, offsetPct: number) => {
    if (!panoNode?.mediaUrl) throw new Error("先选一张已生成的360全景母图");
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image(); el.crossOrigin = "anonymous";
      el.onload = () => resolve(el); el.onerror = () => reject(new Error("全景图加载失败"));
      el.src = panoNode.mediaUrl as string;
    });
    const cropW = Math.round(img.naturalWidth * 0.25);
    const startX = ((Math.round(img.naturalWidth * offsetPct / 100) % img.naturalWidth) + img.naturalWidth) % img.naturalWidth;
    const canvas = document.createElement("canvas");
    canvas.width = cropW; canvas.height = img.naturalHeight;
    const cx = canvas.getContext("2d");
    if (!cx) throw new Error("浏览器不支持画布处理");
    const firstW = Math.min(cropW, img.naturalWidth - startX);
    cx.drawImage(img, startX, 0, firstW, img.naturalHeight, 0, 0, firstW, canvas.height);
    if (firstW < cropW)
      cx.drawImage(img, 0, 0, cropW - firstW, img.naturalHeight, firstW, 0, cropW - firstW, canvas.height);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.92);
    const out = await api.jjKitSaveImageNode({
      projectId: pid, sourceNodeId: panoNode.id,
      title: `${settingsOf(panoNode)["sceneName"] ?? "场景"}·全景取景·${direction}（试点）`,
      dataBase64: dataUrl.split(",")[1] ?? "", mimeType: "image/jpeg", kitRole: "pano-capture",
      note: `【360全景取景·试点】源全景节点 ${panoNode.id}，方向 ${direction}，偏移 ${offsetPct}%，截图 ${canvas.width}×${canvas.height}。停审核关；边缘拉伸视角慎用。`,
      extraSettingsJson: JSON.stringify({ sceneName: settingsOf(panoNode)["sceneName"] ?? "", period: settingsOf(panoNode)["period"] ?? "", direction }),
    });
    return `取景截图落节点 ${out.nodeId}（${direction}），停待审核。`;
  };

  if (home.isLoading) return <div className="flex min-h-dvh items-center justify-center bg-[var(--bg)] text-sm text-[var(--dim)]">制作升级包加载中…</div>;
  if (home.isError) return (
    <div className="min-h-dvh bg-[var(--bg)] p-6 text-[var(--text)]">
      <button type="button" aria-label="返回九尾首页" className={btn} onClick={onBack}>← 返回首页</button>
      <p className="mt-4 text-sm">制作升级包加载失败：{home.error instanceof Error ? home.error.message : String(home.error)}</p>
    </div>
  );

  return (
    <div className="min-h-dvh bg-[var(--bg)] text-[var(--text)]">
      <div className="mx-auto w-full max-w-5xl px-4 pb-16 pt-6 pt-safe sm:px-6">
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" aria-label="返回九尾首页" className={btn} onClick={onBack}>← 返回首页</button>
          <h1 className="text-2xl font-black sm:text-3xl">制作升级包</h1>
          <span className="text-sm text-[var(--dim)]">流水线定位：资产/分镜/成片阶段 · 设定图 · 定妆选型 · 场景一致性 · 后期 · 流程</span>
        </div>
        <p className={hint}>出图一律停审核关，不自动锁定、不批量推进；不生成红果/抖音封面；每镜参考上限角色≤2+场景1+道具1 不放松；风格库24种可选（16立体/写实+8种2D），懒人默认仍3D国漫。</p>
        <div className="mt-4 flex flex-wrap items-end gap-3">
          <label className={label}>当前项目
            <select aria-label="当前项目" className={`${input} mt-1 w-auto min-w-52`} value={pid}
              onChange={(e) => setProjectId(Number(e.target.value))}>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}（{p.nodeCount} 节点）</option>)}
            </select></label>
          <button type="button" aria-label="在原画布打开当前项目" className={btn} disabled={!pid}
            onClick={() => onOpenCanvas(pid)}>在原画布打开</button>
          {busy ? <span className="text-sm text-[var(--accent)]">处理中：{busy}…</span> : null}
        </div>
        <nav aria-label="升级包分区" className="mt-4 flex flex-wrap gap-2">
          {sections.map(([id, text]) => (
            <a key={id} href={`#${id}`} className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-sm">{text}</a>
          ))}
        </nav>
        {notice ? <p role="status" className="mt-4 whitespace-pre-wrap rounded-[var(--radius)] border border-[var(--accent)] bg-[var(--surface)] px-4 py-3 text-sm leading-6">{notice}</p> : null}
        {projects.length === 0 ? <p className={`${card} mt-5 text-sm`}>还没有项目：先在懒人模式或画布建一个项目，再回来用升级包。</p> : null}
        {pid ? (
          <CinematicPanel projectId={pid} story="" title={projects.find((x) => x.id === pid)?.name ?? ""}
            style="3D国漫" episodes={12} currentEpisode={1} />
        ) : null}

        <section id="kit-review" aria-label="待审核" className={`${card} mt-6`}>
          <h2 className="text-lg font-bold">待审核（升级包出图）· {pending.length} 张</h2>
          <p className={hint}>样张、四视角图、设定图、已修图、取景截图都停在这里。一键通过全部待审核，或勾选批量通过；已驳回的不含在一键里。</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" aria-label="一键通过全部待审核" className={btnP} disabled={!pending.length || !!busy}
              onClick={() => void run("一键通过", async () => {
                const out = await api.jjKitReviewNodes({ nodeIds: [], approveAllPending: true, approve: true });
                return `已通过 ${out.changed} 张${out.skipped.length ? `；跳过：${out.skipped.join("；")}` : ""}。通过不等于锁定，锁定仍要选定/进包确认。`;
              })}>一键通过全部待审核（{pending.length}）</button>
            <button type="button" aria-label="批量通过所选" className={btn} disabled={!!busy}
              onClick={() => void run("批量通过", async () => {
                const ids = pending.filter((n) => checkedPending[n.id]).map((n) => n.id);
                if (!ids.length) throw new Error("先勾选要通过的图");
                const out = await api.jjKitReviewNodes({ nodeIds: ids, approveAllPending: false, approve: true });
                return `已通过 ${out.changed} 张${out.skipped.length ? `；跳过：${out.skipped.join("；")}` : ""}`;
              })}>批量通过所选</button>
            <button type="button" aria-label="驳回所选" className={btn} disabled={!!busy}
              onClick={() => void run("驳回", async () => {
                const ids = pending.filter((n) => checkedPending[n.id]).map((n) => n.id);
                if (!ids.length) throw new Error("先勾选要驳回的图");
                const out = await api.jjKitReviewNodes({ nodeIds: ids, approveAllPending: false, approve: false });
                return `已驳回 ${out.changed} 张，只重做驳回的，不带病推进。`;
              })}>驳回所选</button>
          </div>
          {pending.length === 0 ? <p className={hint}>没有待审核的升级包图片。</p> : (
            <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {pending.map((n) => (
                <label key={n.id} className={`block rounded-[var(--radius)] border bg-[var(--bg)] p-2 ${checkedPending[n.id] ? "border-[var(--accent)]" : "border-[var(--border)]"}`}>
                  {n.mediaUrl ? <img loading="lazy" decoding="async" src={n.mediaUrl} alt={n.title} className="aspect-video w-full rounded object-cover" /> : null}
                  <span className="mt-2 flex items-start gap-2 text-xs leading-5">
                    <input type="checkbox" aria-label={`勾选审核 ${n.title}`} className="mt-0.5 h-5 w-5 shrink-0"
                      checked={!!checkedPending[n.id]}
                      onChange={(e) => setCheckedPending({ ...checkedPending, [n.id]: e.target.checked })} />
                    <span>{n.title}<br /><span className="text-[var(--dim)]">节点{n.id} · {settingsOf(n)["kitRole"] ?? ""}{n.genSeconds ? ` · ${n.genSeconds.toFixed(1)}秒` : ""}</span></span>
                  </span>
                </label>
              ))}
            </div>
          )}
        </section>

        <section id="kit-template" aria-label="设定图模板库" className={`${card} mt-5`}>
          <h2 className="text-lg font-bold">1. 设定图提示词模板库</h2>
          <p className={hint}>版式段逐字锁定，拼词顺序固定：版式段→角色串→风格串→禁令串。模板编辑即升版本，旧版保留；每张设定图节点归档模板版本+变量+完整提示词。标注不进图，无文字水印。</p>
          <div className="mt-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-3 text-sm leading-6">
            <p className="font-semibold">当前模板：{latestTemplate ? latestTemplate.title : "sheet-template v1（内置版式）"}</p>
            <p className="mt-1 text-[var(--dim)]">{latestTemplate ? String(dataOf<{ layout?: string }>(latestTemplate).layout ?? "") : "纯灰背景、左头部特写+右正面/左侧面/背面全身、同一身高比例同一服装结构鞋配饰、自然直立双臂下垂、无文字水印。"}</p>
            {templates.length > 1 ? <p className="mt-1 text-xs text-[var(--dim)]">版本历史：{templates.map((t) => t.title).join(" → ")}</p> : null}
            <label className={`${label} mt-3`}>编辑版式段（保存即升新版本）
              <textarea {...FIELDS.jjKitSaveTemplate.layout} aria-label="编辑版式段" className={`${input} mt-1`} rows={3} value={layoutDraft}
                placeholder="留空用当前版式；改这里保存会生成新版本，全项目统一用新版"
                onChange={(e) => setLayoutDraft(e.target.value)} /></label>
            <button type="button" aria-label="保存模板新版本" className={`${btn} mt-2`} disabled={!layoutDraft.trim() || !!busy}
              onClick={() => void run("保存模板", async () => {
                const out = await api.jjKitSaveTemplate({ templateKey: "sheet-template", name: "人物设定图模板", layout: layoutDraft, note: "" });
                setLayoutDraft("");
                return `模板已升到 v${out.version}，后续设定图统一用新版；存量设定图归档的旧版本不动。`;
              })}>保存为新版本</button>
          </div>
          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
            {([
              ["name", "角色名", "例：沈渡"], ["age", "成年年龄（数字，≥18）", "26"],
              ["hair", "发型轮廓", "例：乌黑高束马尾，青灰发带"], ["face", "脸型须量", "例：清俊鹅蛋脸，左眉尾小痣"],
              ["outfit", "服装主色与形制", "例：深青交领长衫，窄袖束腰"], ["signature", "标志配饰", "例：腰间断剑，剑脊青金光纹"],
            ] as const).map(([key, text, ph]) => (
              <label key={key} className={label}>{text}
                <input aria-label={text} className={`${input} mt-1`} value={sheet[key]} placeholder={ph}
                  onChange={(e) => setSheet({ ...sheet, [key]: e.target.value })} /></label>
            ))}
            <label className={label}>画风卡（风格串来源）
              <select aria-label="设定图画风卡" className={`${input} mt-1`} value={sheet.styleCard}
                onChange={(e) => setSheet({ ...sheet, styleCard: e.target.value })}>
                {(home.data?.styleCards ?? []).map((c) => <option key={c.name} value={c.name}>{c.name}{c.name === "3D国漫" ? "（默认）" : ""}</option>)}
              </select></label>
            <label className={label}>项目常驻禁令（追加到禁令串，可空）
              <input {...FIELDS.jjKitBuildSheet.extraNegative} aria-label="项目常驻禁令" className={`${input} mt-1`} value={sheet.extraNegative}
                onChange={(e) => setSheet({ ...sheet, extraNegative: e.target.value })} /></label>
          </div>
          {(home.data?.styleCards ?? []).filter((c) => c.name === sheet.styleCard).map((c) => (
            <p key={c.name} className={hint}>适用：{c.fit}。{c.caution}。锚点句：{c.anchor}</p>
          ))}
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" aria-label="按模板建设定图节点" className={btnP} disabled={!pid || !!busy}
              onClick={() => void run("建设定图节点", async () => {
                const out = await api.jjKitBuildSheet({
                  projectId: pid, templateKey: "sheet-template", name: sheet.name,
                  age: Number(sheet.age) || 0, hair: sheet.hair, face: sheet.face,
                  outfit: sheet.outfit, signature: sheet.signature,
                  styleCard: sheet.styleCard, extraNegative: sheet.extraNegative,
                });
                setSheetResult({ nodeId: out.nodeId, prompt: out.prompt, version: out.templateVersion });
                setAbPrompt(out.prompt);
                return `设定图节点 ${out.nodeId} 已建（模板 v${out.templateVersion}），未生成、待审核。提示词已填到下方 A/B 区可直接选型。`;
              })}>按模板建设定图节点（不生成）</button>
            {sheetResult ? (
              <button type="button" aria-label="生成这张设定图" className={btn} disabled={!!busy}
                onClick={() => void run("生成设定图", async () => `设定图节点 ${sheetResult.nodeId} ${await generateNode(sheetResult.nodeId)}。`)}>生成这张设定图（停审核）</button>
            ) : null}
          </div>
          {sheetResult ? <pre className="mt-3 whitespace-pre-wrap rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-3 text-xs leading-5">{sheetResult.prompt}</pre> : null}
        </section>

        <section id="kit-casting" aria-label="定妆AB选型" className={`${card} mt-5`}>
          <h2 className="text-lg font-bold">2. 定妆前 A/B 选型（风格库24种，含2D类）</h2>
          <p className={hint}>同一模板提示词逐家免费通道各一张，或同角色多画风卡各一张；样张并排标注通道/模型/画风/耗时，审核通过后一键选定锁定。未选定不批量定妆。半写实精致厚涂近景糊脸风险高，男性群像须降美化层、大远景不用。</p>
          <label className={`${label} mt-3`}>选型提示词（同一套词分发）
            <textarea {...FIELDS.jjKitCastingDispatch.prompt} aria-label="选型提示词" className={`${input} mt-1`} rows={4} value={abPrompt}
              placeholder="先在上方按模板建设定图，提示词会自动填到这里；也可粘贴已有设定图提示词"
              onChange={(e) => setAbPrompt(e.target.value)} /></label>
          <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="选型模式">
            <button type="button" aria-label="按通道选型" className={abMode === "providers" ? btnP : btn} onClick={() => setAbMode("providers")}>同词多通道</button>
            <button type="button" aria-label="按画风选型" className={abMode === "styles" ? btnP : btn} onClick={() => setAbMode("styles")}>同角色多画风</button>
          </div>
          {abMode === "providers" ? (
            <div className="mt-3 space-y-2">
              {imageProviders.map((p) => (
                <div key={p.id} className="flex flex-wrap items-center gap-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm">
                  <label className="flex items-center gap-2 font-semibold">
                    <input type="checkbox" aria-label={`选通道 ${p.name}`} className="h-5 w-5"
                      checked={!!abChecked[p.id]} disabled={!p.enabled || !p.hasKey}
                      onChange={(e) => setAbChecked({ ...abChecked, [p.id]: e.target.checked })} />
                    {p.name}</label>
                  <select aria-label={`${p.name} 模型`} className="min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm"
                    value={abModel[p.id] || p.model}
                    onChange={(e) => setAbModel({ ...abModel, [p.id]: e.target.value })}>
                    {p.models.map((m) => <option key={m.model} value={m.model}>{m.model} · {m.cls === "free" ? "免费" : m.priceNote}</option>)}
                  </select>
                  {!p.enabled ? <span className="text-xs text-amber-300">已停用</span> : !p.hasKey ? <span className="text-xs text-amber-300">没填 Key</span> : null}
                  {p.quotaExhausted ? <span className="text-xs text-amber-300">额度耗尽标记中</span> : null}
                </div>
              ))}
            </div>
          ) : (
            <div className="mt-3 space-y-3">
              <label className={label}>生图通道（多画风共用一家）
                <select aria-label="多画风生图通道" className={`${input} mt-1`} value={abStyleProvider || imageProviders.find((p) => p.enabled && p.hasKey)?.id || 0}
                  onChange={(e) => setAbStyleProvider(Number(e.target.value))}>
                  {imageProviders.filter((p) => p.enabled && p.hasKey).map((p) => <option key={p.id} value={p.id}>{p.name} · {p.model}</option>)}
                </select></label>
              <div className="flex flex-wrap gap-2">
                {(home.data?.styleCards ?? []).map((c) => (
                  <label key={c.name} className="flex items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm">
                    <input type="checkbox" aria-label={`画风卡 ${c.name}`} className="h-5 w-5"
                      checked={!!abStyles[c.name]}
                      onChange={(e) => setAbStyles({ ...abStyles, [c.name]: e.target.checked })} />
                    {c.name}{c.name === "3D国漫" ? "（默认）" : ""}</label>
                ))}
              </div>
            </div>
          )}
          {abNeedConfirm && abMode === "providers" ? (
            <label className="mt-3 flex items-start gap-2 rounded-[var(--radius)] border border-amber-400 bg-[var(--bg)] px-3 py-2 text-sm">
              <input type="checkbox" aria-label="确认付费样张" className="mt-0.5 h-5 w-5" checked={confirmPaid}
                onChange={(e) => setConfirmPaid(e.target.checked)} />
              <span>所选含付费/未知价模型（价格已标在模型旁）。勾选即确认按标价生成样张；不勾只分发免费档。</span>
            </label>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-2">
            {(["分发并逐家生成", "只建样张节点"] as const).map((text) => (
              <button key={text} type="button" aria-label={text} className={text.startsWith("分发") ? btnP : btn} disabled={!pid || !!busy}
                onClick={() => void run(text, async () => {
                  const styleProviderId = abStyleProvider || imageProviders.find((p) => p.enabled && p.hasKey)?.id || 0;
                  const styleProvider = imageProviders.find((p) => p.id === styleProviderId);
                  const out = await api.jjKitCastingDispatch({
                    projectId: pid, characterName: sheet.name || "角色", prompt: abPrompt,
                    mode: abMode,
                    items: abMode === "providers" ? abItems : [{ providerId: styleProviderId, model: styleProvider?.model ?? "" }],
                    styleCards: Object.keys(abStyles).filter((k) => abStyles[k]),
                    templateVersion: sheetResult ? `v${sheetResult.version}` : "",
                    confirmPaid,
                  });
                  setCandidates(out.candidates.map((c) => ({ ...c, status: "待生成" })));
                  if (!text.startsWith("分发")) return `已建 ${out.candidates.length} 张样张节点（组 ${out.groupId}），未生成。`;
                  const results: string[] = [];
                  for (const c of out.candidates) {
                    try {
                      const msg = await generateNode(c.nodeId);
                      setCandidates((prev) => prev.map((x) => x.nodeId === c.nodeId ? { ...x, status: msg } : x));
                      results.push(`${c.label}：${msg}`);
                    } catch (e) {
                      const msg = `失败（单家隔离，可重试）：${e instanceof Error ? e.message : String(e)}`;
                      setCandidates((prev) => prev.map((x) => x.nodeId === c.nodeId ? { ...x, status: msg } : x));
                      results.push(`${c.label}：${msg}`);
                    }
                  }
                  return `A/B 组 ${out.groupId} 分发完成。\n${results.join("\n")}`;
                })}>{text}</button>
            ))}
          </div>
          {candidates.length ? (
            <div className="mt-4">
              <label className={label}>选定理由（可填，写进选型记录）
                <input {...FIELDS.jjKitCastingSelect.reason} aria-label="选定理由" className={`${input} mt-1`} value={selectReason}
                  onChange={(e) => setSelectReason(e.target.value)} placeholder="例：脸型结构最稳、四视图一致" /></label>
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                {candidates.map((c) => {
                  const node = nodes.find((n) => n.id === c.nodeId);
                  const st = node ? settingsOf(node) : {};
                  return (
                    <article key={c.nodeId} className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-3 text-sm">
                      {node?.mediaUrl ? <img loading="lazy" decoding="async" src={node.mediaUrl} alt={c.label} className="aspect-video w-full rounded object-cover" />
                        : <div className="flex aspect-video items-center justify-center rounded bg-[var(--surface)] text-[var(--dim)]">还没图</div>}
                      <p className="mt-2 font-semibold">{c.label}</p>
                      <p className="text-xs leading-5 text-[var(--dim)]">节点{c.nodeId} · {c.priceNote}{node?.genSeconds ? ` · 耗时 ${node.genSeconds.toFixed(1)}秒` : ""} · 审核 {st["reviewStatus"] ?? "待生成"}</p>
                      <p className="mt-1 text-xs leading-5">{c.status}</p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        <button type="button" aria-label={`生成样张 ${c.label}`} className={btn} disabled={!!busy}
                          onClick={() => void run(`生成样张${c.label}`, async () => {
                            const msg = await generateNode(c.nodeId);
                            setCandidates((prev) => prev.map((x) => x.nodeId === c.nodeId ? { ...x, status: msg } : x));
                            return `${c.label}：${msg}`;
                          })}>生成/重试</button>
                        <button type="button" aria-label={`选定样张 ${c.label}`} className={btnP} disabled={!!busy}
                          onClick={() => void run("选定锁定", async () => {
                            const out = await api.jjKitCastingSelect({ nodeId: c.nodeId, reason: selectReason });
                            return out.message;
                          })}>选定并锁定</button>
                      </div>
                    </article>
                  );
                })}
              </div>
            </div>
          ) : null}
        </section>

        <section id="kit-scene" aria-label="场景四视角与全景" className={`${card} mt-5`}>
          <h2 className="text-lg font-bold">3. 常驻场景四视角包 + 360 全景试点</h2>
          <p className={hint}>选一张已审通过的场景空镜（未审/不合格不可选），链式生成反向平视→45°斜俯视→90°俯视平面；每步只喂最接近机位一张参考，只锁空间结构、无人物无可读文字。三张逐张核位置、全过才成包。</p>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className={label}>已审场景空镜
              <select aria-label="已审场景空镜" className={`${input} mt-1`} value={sceneForm.sourceNodeId}
                onChange={(e) => setSceneForm({ ...sceneForm, sourceNodeId: Number(e.target.value) })}>
                <option value={0}>请选择（只列已审核通过）</option>
                {approvedImages.map((n) => <option key={n.id} value={n.id}>{n.title}（节点{n.id}）</option>)}
              </select></label>
            <label className={label}>场景名
              <input {...FIELDS.jjKitScenePackCreate.sceneName} aria-label="四视角场景名" className={`${input} mt-1`} value={sceneForm.sceneName}
                onChange={(e) => setSceneForm({ ...sceneForm, sceneName: e.target.value })} placeholder="例：客栈大堂" /></label>
            <label className={label}>时段
              <select aria-label="四视角时段" className={`${input} mt-1`} value={sceneForm.period}
                onChange={(e) => setSceneForm({ ...sceneForm, period: e.target.value as typeof sceneForm.period })}>
                {["昼", "夜", "黄昏", "清晨"].map((p) => <option key={p}>{p}</option>)}
              </select></label>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" aria-label="建四视角包链" className={btnP} disabled={!pid || !!busy}
              onClick={() => void run("建四视角包", async () => {
                const out = await api.jjKitScenePackCreate({
                  projectId: pid, sourceNodeId: sceneForm.sourceNodeId,
                  sceneName: sceneForm.sceneName, period: sceneForm.period,
                });
                setPackId(out.packId); setPackNodes(out.nodes);
                return `四视角包 ${out.packId} 已建链：${out.nodes.map((n) => n.label).join(" → ")}。逐张生成、逐张核对审核。`;
              })}>一键建四视角链（不生成）</button>
            {packNodes.length > 1 ? (
              <button type="button" aria-label="链式生成三张视角图" className={btn} disabled={!!busy}
                onClick={() => void run("链式生成视角图", async () => {
                  const results: string[] = [];
                  for (let i = 1; i < packNodes.length; i++) {
                    const cur = packNodes[i] as (typeof packNodes)[number];
                    const prev = packNodes[i - 1] as (typeof packNodes)[number];
                    const prevNode = nodes.find((n) => n.id === prev.nodeId);
                    try {
                      results.push(`${cur.label}：${await generateNode(cur.nodeId, prevNode)}`);
                    } catch (e) {
                      results.push(`${cur.label}：失败（只重做该张）：${e instanceof Error ? e.message : String(e)}`);
                      break;
                    }
                    await refresh();
                  }
                  return results.join("\n");
                })}>链式生成三张（逐张停审核）</button>
            ) : null}
          </div>
          {packNodes.length ? (
            <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
              {packNodes.map((pn) => {
                const node = nodes.find((n) => n.id === pn.nodeId);
                const check = packCheck[pn.nodeId] ?? { fixed: false, markers: false, light: false };
                return (
                  <article key={pn.nodeId} className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-3 text-sm">
                    {node?.mediaUrl ? <img loading="lazy" decoding="async" src={node.mediaUrl} alt={pn.label} className="aspect-video w-full rounded object-cover" />
                      : <div className="flex aspect-video items-center justify-center rounded bg-[var(--surface)] text-[var(--dim)]">还没图</div>}
                    <p className="mt-2 font-semibold">{pn.label} · 节点{pn.nodeId} · 审核 {node ? settingsOf(node)["reviewStatus"] ?? "未标注" : ""}</p>
                    {pn.view !== "front" ? (
                      <div className="mt-2 flex flex-wrap gap-3">
                        {([["fixed", "固定物"], ["markers", "标志物"], ["light", "光线"]] as const).map(([key, text]) => (
                          <label key={key} className="flex items-center gap-1">
                            <input type="checkbox" aria-label={`${pn.label}核对${text}`} className="h-5 w-5" checked={check[key]}
                              onChange={(e) => setPackCheck({ ...packCheck, [pn.nodeId]: { ...check, [key]: e.target.checked } })} />{text}</label>
                        ))}
                      </div>
                    ) : <p className="mt-1 text-xs text-[var(--dim)]">原空镜已审，作为正面图。</p>}
                  </article>
                );
              })}
            </div>
          ) : null}
          {packId ? (
            <button type="button" aria-label="四视角成包检查" className={`${btnP} mt-3`} disabled={!!busy}
              onClick={() => void run("成包检查", async () => {
                const checklist: Record<string, { fixed: boolean; markers: boolean; light: boolean }> = {};
                for (const [id, v] of Object.entries(packCheck)) checklist[id] = v;
                const out = await api.jjKitScenePackUpdate({ packId, checklist });
                return out.status === "complete"
                  ? `四视角包 ${packId} 已成包：四图审核通过、核对清单全过。分镜每镜只喂机位最接近的一张。`
                  : `还没成包，差：${out.missing.join("；")}。任一不过只重做该张，不带病成包。`;
              })}>核对清单保存并成包检查</button>
          ) : null}
          {(home.data?.records ?? []).filter((r) => r.kind === "scene_pack").slice(0, 6).map((r) => {
            const d = dataOf<{ status?: string; period?: string }>(r);
            return <p key={r.id} className="mt-2 text-sm">{r.title} · {d.status === "complete" ? "已成包" : "建包中"}（包{r.id}）</p>;
          })}

          <div className="mt-6 border-t border-[var(--border)] pt-4">
            <h3 className="font-bold">360 全景母场景（试点）</h3>
            <p className={hint}>试点，不进懒人默认流水线。适用同场景一集≥6镜/正反打密集；边缘拉伸视角慎用，宁可回四视角包。取景截图停审核关。</p>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className={label}>场景名
                <input {...FIELDS.jjKitPanoramaCreate.sceneName} aria-label="全景场景名" className={`${input} mt-1`} value={panoForm.sceneName}
                  onChange={(e) => setPanoForm({ ...panoForm, sceneName: e.target.value })} /></label>
              <label className={label}>时段
                <select aria-label="全景时段" className={`${input} mt-1`} value={panoForm.period}
                  onChange={(e) => setPanoForm({ ...panoForm, period: e.target.value as typeof panoForm.period })}>
                  {["昼", "夜", "黄昏", "清晨"].map((p) => <option key={p}>{p}</option>)}
                </select></label>
              <label className={`${label} sm:col-span-1`}>空间描述
                <input {...FIELDS.jjKitPanoramaCreate.description} aria-label="全景空间描述" className={`${input} mt-1`} value={panoForm.description}
                  onChange={(e) => setPanoForm({ ...panoForm, description: e.target.value })}
                  placeholder="例：客栈大堂，临街木门、柜台在东墙、楼梯在北墙" /></label>
            </div>
            <button type="button" aria-label="建360全景试点节点" className={`${btn} mt-3`} disabled={!pid || !!busy}
              onClick={() => void run("建全景节点", async () => {
                const out = await api.jjKitPanoramaCreate({ projectId: pid, ...panoForm });
                setPanoNodeId(out.nodeId);
                return `全景试点节点 ${out.nodeId} 已建，未生成。在下方生成后拖动旋转取景。`;
              })}>建全景试点节点</button>
            <label className={`${label} mt-4`}>全景母图（已生成）
              <select aria-label="全景母图" className={`${input} mt-1`} value={panoNode?.id ?? 0}
                onChange={(e) => setPanoNodeId(Number(e.target.value))}>
                <option value={0}>请选择</option>
                {imageNodes.filter((n) => settingsOf(n)["kitRole"] === "panorama").map((n) => (
                  <option key={n.id} value={n.id}>{n.title}（节点{n.id}{n.mediaUrl ? "，已生成" : "，未生成"}）</option>
                ))}
              </select></label>
            {panoNode && !panoNode.mediaUrl ? (
              <button type="button" aria-label="生成全景母图" className={`${btn} mt-2`} disabled={!!busy}
                onClick={() => void run("生成全景母图", async () => `全景节点 ${panoNode.id} ${await generateNode(panoNode.id)}。`)}>
                生成全景母图（停审核）</button>
            ) : null}
            {panoNode?.mediaUrl ? (
              <div className="mt-3">
                <div role="img" aria-label="360全景预览，拖动旋转"
                  className="h-56 w-full cursor-grab touch-none rounded-[var(--radius)] border border-[var(--border)] bg-cover active:cursor-grabbing"
                  style={{ backgroundImage: `url(${panoNode.mediaUrl})`, backgroundPosition: `${panoOffset}% 50%`, backgroundSize: "auto 100%" }}
                  onPointerDown={(e) => { panoDrag.current = { x: e.clientX, offset: panoOffset }; }}
                  onPointerMove={(e) => {
                    if (!panoDrag.current) return;
                    setPanoOffset(((panoDrag.current.offset + (panoDrag.current.x - e.clientX) / 4) % 100 + 100) % 100);
                  }}
                  onPointerUp={() => { panoDrag.current = null; }}
                  onPointerLeave={() => { panoDrag.current = null; }} />
                <p className={hint}>拖动旋转预览，当前偏移 {Math.round(panoOffset)}%。截图落场景参考节点，停审核。</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {([["前", 0], ["右", 25], ["后", 50], ["左", 75]] as const).map(([dir, off]) => (
                    <button key={dir} type="button" aria-label={`全景取景${dir}`} className={btn} disabled={!!busy}
                      onClick={() => void run(`取景${dir}`, () => doPanoCapture(dir, off))}>截{dir}视角</button>
                  ))}
                  <button type="button" aria-label="全景取景当前视角" className={btnP} disabled={!!busy}
                    onClick={() => void run("取景当前", () => doPanoCapture("当前", panoOffset))}>截当前视角</button>
                </div>
              </div>
            ) : null}
          </div>
        </section>

        <section id="kit-anchor" aria-label="方位锚点" className={`${card} mt-5`}>
          <h2 className="text-lg font-bold">4. 场景方位 + 锚点清单</h2>
          <p className={hint}>方位命名、固定物、标志物、光线锚点、昼夜配对。分镜标机位方位后做正反打轴线检查与昼夜错配拦截；漂移体检按清单逐项出结果。</p>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className={label}>场景名
              <input {...FIELDS.jjKitSaveSceneAnchor.sceneName} aria-label="锚点场景名" className={`${input} mt-1`} value={anchorForm.sceneName}
                onChange={(e) => setAnchorForm({ ...anchorForm, sceneName: e.target.value })} /></label>
            <label className={label}>方位面名（顿号分隔）
              <input aria-label="方位面名" className={`${input} mt-1`} value={anchorForm.faces}
                onChange={(e) => setAnchorForm({ ...anchorForm, faces: e.target.value })} /></label>
            <label className={label}>固定物清单（门/窗/柜台/楼梯位置）
              <input {...FIELDS.jjKitSaveSceneAnchor.fixedItems} aria-label="固定物清单" className={`${input} mt-1`} value={anchorForm.fixedItems}
                onChange={(e) => setAnchorForm({ ...anchorForm, fixedItems: e.target.value })} placeholder="例：临街木门在南墙，柜台贴东墙，楼梯在北墙" /></label>
            <label className={label}>标志物清单（招牌形制无可读文字、灯笼数量位置）
              <input {...FIELDS.jjKitSaveSceneAnchor.markers} aria-label="标志物清单" className={`${input} mt-1`} value={anchorForm.markers}
                onChange={(e) => setAnchorForm({ ...anchorForm, markers: e.target.value })} placeholder="例：门头木匾无字，门两侧各一盏红灯笼" /></label>
            <label className={label}>光线锚点（方向/时段/色调）
              <input {...FIELDS.jjKitSaveSceneAnchor.light} aria-label="光线锚点" className={`${input} mt-1`} value={anchorForm.light}
                onChange={(e) => setAnchorForm({ ...anchorForm, light: e.target.value })} placeholder="例：昼光从临街面斜入，暖色调" /></label>
            <div className="grid grid-cols-3 gap-2">
              <label className={label}>时段
                <select aria-label="锚点时段" className={`${input} mt-1`} value={anchorForm.period}
                  onChange={(e) => setAnchorForm({ ...anchorForm, period: e.target.value as typeof anchorForm.period })}>
                  {["昼", "夜", "黄昏", "清晨"].map((p) => <option key={p}>{p}</option>)}
                </select></label>
              <label className={label}>场景节点号
                <input aria-label="锚点场景节点号" className={`${input} mt-1`} value={anchorForm.nodeId}
                  onChange={(e) => setAnchorForm({ ...anchorForm, nodeId: e.target.value })} /></label>
              <label className={label}>昼夜配对节点号
                <input aria-label="昼夜配对节点号" className={`${input} mt-1`} value={anchorForm.pairNodeId}
                  onChange={(e) => setAnchorForm({ ...anchorForm, pairNodeId: e.target.value })} /></label>
            </div>
          </div>
          <button type="button" aria-label="保存方位锚点清单" className={`${btnP} mt-3`} disabled={!pid || !!busy}
            onClick={() => void run("保存锚点", async () => {
              const out = await api.jjKitSaveSceneAnchor({
                id: 0, projectId: pid, sceneName: anchorForm.sceneName,
                nodeId: Number(anchorForm.nodeId) || 0,
                faces: anchorForm.faces.split(/[、,，]/).map((s) => s.trim()).filter(Boolean),
                fixedItems: anchorForm.fixedItems, markers: anchorForm.markers,
                light: anchorForm.light, period: anchorForm.period,
                pairNodeId: Number(anchorForm.pairNodeId) || 0,
              });
              return `锚点清单 ${out.id} 已保存。`;
            })}>保存锚点清单</button>
          {anchors.map((a) => {
            const d = dataOf<{ faces?: string[]; fixedItems?: string; markers?: string; light?: string; pairNodeId?: number }>(a);
            return <p key={a.id} className="mt-2 text-sm leading-6">{a.title} · 面：{(d.faces ?? []).join("/")} · 固定物：{d.fixedItems} · 标志物：{d.markers} · 光线：{d.light} · 配对：{d.pairNodeId ? `节点${d.pairNodeId}` : "缺（提示补建）"}</p>;
          })}

          <div className="mt-5 border-t border-[var(--border)] pt-4">
            <h3 className="font-bold">分镜机位标注</h3>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className={label}>分镜节点
                <select aria-label="标注分镜节点" className={`${input} mt-1`} value={tagForm.nodeId}
                  onChange={(e) => setTagForm({ ...tagForm, nodeId: Number(e.target.value) })}>
                  <option value={0}>请选择</option>
                  {imageNodes.map((n) => <option key={n.id} value={n.id}>{n.title}（节点{n.id}）</option>)}
                </select></label>
              <label className={label}>场景名
                <input {...FIELDS.jjKitTagShotNode.sceneName} aria-label="分镜场景名" className={`${input} mt-1`} value={tagForm.sceneName}
                  onChange={(e) => setTagForm({ ...tagForm, sceneName: e.target.value })} /></label>
              <label className={label}>机位方位（引用面名）
                <input {...FIELDS.jjKitTagShotNode.cameraFace} aria-label="机位方位" className={`${input} mt-1`} value={tagForm.cameraFace}
                  onChange={(e) => setTagForm({ ...tagForm, cameraFace: e.target.value })} placeholder="例：临街面" /></label>
              <label className={label}>剧情时段
                <select aria-label="剧情时段" className={`${input} mt-1`} value={tagForm.storyPeriod}
                  onChange={(e) => setTagForm({ ...tagForm, storyPeriod: e.target.value })}>
                  {["昼", "夜", "黄昏", "清晨"].map((p) => <option key={p}>{p}</option>)}
                </select></label>
              <label className={label}>场景参考时段
                <select aria-label="参考时段" className={`${input} mt-1`} value={tagForm.refPeriod}
                  onChange={(e) => setTagForm({ ...tagForm, refPeriod: e.target.value })}>
                  {["昼", "夜", "黄昏", "清晨"].map((p) => <option key={p}>{p}</option>)}
                </select></label>
              <label className={label}>人物站位（如：甲左乙右）
                <input {...FIELDS.jjKitTagShotNode.standSide} aria-label="人物站位" className={`${input} mt-1`} value={tagForm.standSide}
                  onChange={(e) => setTagForm({ ...tagForm, standSide: e.target.value })} /></label>
            </div>
            <button type="button" aria-label="保存分镜机位标注" className={`${btn} mt-3`} disabled={!!busy}
              onClick={() => void run("保存标注", async () => {
                const out = await api.jjKitTagShotNode(tagForm);
                return out.warning || "机位标注已保存，时段一致。";
              })}>保存标注</button>
          </div>

          <div className="mt-5 flex flex-wrap gap-2">
            <button type="button" aria-label="跑方位锚点检查" className={btnP} disabled={!pid || !!busy}
              onClick={() => void run("方位检查", async () => {
                const out = await api.jjKitAnchorCheck({ projectId: pid, fix: false });
                setAnchorIssues(out.issues);
                return out.issues.length ? `检出 ${out.issues.length} 项（红 ${out.issues.filter((i) => i.level === "red").length}），逐条见下方。` : "方位检查全过：无轴线翻转、无昼夜错配、锚点齐全。";
              })}>跑方位/轴线/昼夜检查</button>
            <button type="button" aria-label="一键修复可修项" className={btn} disabled={!pid || !!busy}
              onClick={() => void run("一键修复", async () => {
                const out = await api.jjKitAnchorCheck({ projectId: pid, fix: true });
                setAnchorIssues(out.issues);
                return `已自动修 ${out.fixed} 项（提示词追加方位锚点句，只追加不改原文）；修不了的列在下方。`;
              })}>一键修复可修项</button>
          </div>
          {anchorIssues.map((i, idx) => (
            <p key={idx} className={`mt-2 rounded-[var(--radius)] border px-3 py-2 text-sm leading-6 ${i.level === "red" ? "border-red-400" : "border-amber-400"} bg-[var(--bg)]`}>
              {i.level === "red" ? "🔴" : "🟡"} {i.title}{i.nodeId ? `（节点${i.nodeId}）` : ""}：{i.detail}<br />修法：{i.fix}{i.fixable ? "（可一键修复）" : ""}
            </p>
          ))}

          <div className="mt-5 border-t border-[var(--border)] pt-4">
            <h3 className="font-bold">场景漂移专项体检（按锚点逐项）</h3>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className={label}>场景图节点
                <select aria-label="漂移体检节点" className={`${input} mt-1`} value={driftForm.nodeId}
                  onChange={(e) => setDriftForm({ ...driftForm, nodeId: Number(e.target.value) })}>
                  <option value={0}>请选择</option>
                  {imageNodes.filter((n) => n.mediaUrl).map((n) => <option key={n.id} value={n.id}>{n.title}（节点{n.id}）</option>)}
                </select></label>
              <label className={label}>锚点清单
                <select aria-label="漂移体检锚点" className={`${input} mt-1`} value={driftForm.anchorId}
                  onChange={(e) => setDriftForm({ ...driftForm, anchorId: Number(e.target.value) })}>
                  <option value={0}>请选择</option>
                  {anchors.map((a) => <option key={a.id} value={a.id}>{a.title}</option>)}
                </select></label>
            </div>
            <button type="button" aria-label="跑场景漂移体检" className={`${btn} mt-3`} disabled={!!busy}
              onClick={() => void run("漂移体检", async () => {
                const node = imageNodes.find((n) => n.id === driftForm.nodeId);
                if (!node?.mediaUrl) throw new Error("先选有图的场景节点");
                const px = await imageToBase64(node.mediaUrl);
                const out = await api.jjKitSceneDriftQc({ nodeId: node.id, anchorId: driftForm.anchorId, ...px });
                setDriftResult(out.items.map((i) => `${i.ok ? "✓" : "🔴"} ${i.label}：${i.note}${i.fix ? `｜修法：${i.fix}` : ""}`).join("\n") + `\n总评：${out.summary}`);
                return out.pass ? "漂移体检全过。" : "漂移体检有项不过，逐项见下方。";
              })}>跑漂移体检</button>
            {driftResult ? <pre className="mt-3 whitespace-pre-wrap rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-3 text-sm leading-6">{driftResult}</pre> : null}
          </div>
        </section>

        <section id="kit-retouch" aria-label="后期工序与四视图体检" className={`${card} mt-5`}>
          <h2 className="text-lg font-bold">5. 设定图后期工序 + 四视图一致性体检</h2>
          <p className={hint}>裁单人单角度、统一色温/亮度、小瑕疵局部修复；产出标注「已修」保留原图对照，审核确认才进锁定包。大改脸型五官不算修图，须重定妆重新审核。</p>
          <label className={`${label} mt-3`}>源设定图（已审优先）
            <select aria-label="后期源设定图" className={`${input} mt-1`} value={retouchSrc}
              onChange={(e) => setRetouchSrc(Number(e.target.value))}>
              <option value={0}>请选择</option>
              {imageNodes.filter((n) => n.mediaUrl).map((n) => (
                <option key={n.id} value={n.id}>{n.title}（节点{n.id}，审核 {settingsOf(n)["reviewStatus"] ?? "未标注"}）</option>
              ))}
            </select></label>
          {(() => {
            const src = imageNodes.find((n) => n.id === retouchSrc);
            const retouched = imageNodes.filter((n) => settingsOf(n)["sourceNodeId"] === String(retouchSrc) && settingsOf(n)["retouched"] === "1");
            return src?.mediaUrl ? (
              <div className="mt-3 grid grid-cols-2 gap-3">
                <figure><img loading="lazy" decoding="async" src={src.mediaUrl} alt={`原图 ${src.title}`} className="aspect-video w-full rounded object-cover" />
                  <figcaption className="mt-1 text-xs text-[var(--dim)]">原图（保留不动）</figcaption></figure>
                {retouched[retouched.length - 1]?.mediaUrl ? (
                  <figure><img loading="lazy" decoding="async" src={retouched[retouched.length - 1]?.mediaUrl ?? ""} alt="已修图" className="aspect-video w-full rounded object-cover" />
                    <figcaption className="mt-1 text-xs text-[var(--dim)]">已修图（{retouched[retouched.length - 1]?.title}，审核 {settingsOf(retouched[retouched.length - 1] as KitNode)["reviewStatus"] ?? ""}）</figcaption></figure>
                ) : <div className="flex aspect-video items-center justify-center rounded bg-[var(--bg)] text-sm text-[var(--dim)]">还没有已修图</div>}
              </div>
            ) : null;
          })()}
          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className={label}>裁区预设（按版式）
              <select aria-label="裁区预设" className={`${input} mt-1`} value={cropPreset} onChange={(e) => setCropPreset(e.target.value)}>
                <option value="head">头部特写（左）</option><option value="front">正面全身</option>
                <option value="side">左侧面全身</option><option value="back">背面全身</option>
                <option value="custom">手调裁框</option>
              </select></label>
            <label className={label}>亮度 {brightness}%
              <input aria-label="亮度" type="range" min={70} max={130} value={brightness} className="mt-2 w-full"
                onChange={(e) => setBrightness(Number(e.target.value))} /></label>
            <label className={label}>色温偏移 {temp}（全角色同一数值）
              <input aria-label="色温偏移" type="range" min={-30} max={30} value={temp} className="mt-2 w-full"
                onChange={(e) => setTemp(Number(e.target.value))} /></label>
          </div>
          {cropPreset === "custom" ? (
            <div className="mt-3 grid grid-cols-4 gap-2">
              {(["x", "y", "w", "h"] as const).map((k) => (
                <label key={k} className={label}>{k}%
                  <input aria-label={`裁框${k}`} className={`${input} mt-1`} value={cropBox[k]}
                    onChange={(e) => setCropBox({ ...cropBox, [k]: e.target.value })} /></label>
              ))}
            </div>
          ) : null}
          <button type="button" aria-label="本地裁切校正落已修节点" className={`${btnP} mt-3`} disabled={!!busy}
            onClick={() => void run("后期裁切校正", doLocalRetouch)}>裁切+色温校正，落「已修」节点（停审核）</button>

          <div className="mt-5 border-t border-[var(--border)] pt-4">
            <h3 className="font-bold">小瑕疵局部修复（AI 节点）</h3>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className={label}>修复类型
                <select aria-label="修复类型" className={`${input} mt-1`} value={aiRetouch.type}
                  onChange={(e) => setAiRetouch({ ...aiRetouch, type: e.target.value })}>
                  {["配饰数量修复", "空白表面字形清理", "手指修复", "服装纹样修复", "背景净化"].map((t) => <option key={t}>{t}</option>)}
                </select></label>
              <label className={label}>修复区域说明
                <input {...FIELDS.jjKitCreateRetouchNode.region} aria-label="修复区域" className={`${input} mt-1`} value={aiRetouch.region}
                  onChange={(e) => setAiRetouch({ ...aiRetouch, region: e.target.value })} placeholder="例：正面全身腰间" /></label>
              <label className={label}>修复指令
                <input {...FIELDS.jjKitCreateRetouchNode.instruction} aria-label="修复指令" className={`${input} mt-1`} value={aiRetouch.instruction}
                  onChange={(e) => setAiRetouch({ ...aiRetouch, instruction: e.target.value })} placeholder="例：腰间只留一把断剑，去掉多余配饰" /></label>
            </div>
            <button type="button" aria-label="建局部修复节点" className={`${btn} mt-3`} disabled={!!busy}
              onClick={() => void run("建修复节点", async () => {
                const src = imageNodes.find((n) => n.id === retouchSrc) ?? approvedImages[0];
                if (!src) throw new Error("先选源设定图");
                const out = await api.jjKitCreateRetouchNode({
                  projectId: pid, sourceNodeId: src.id, retouchType: aiRetouch.type,
                  instruction: aiRetouch.instruction, region: aiRetouch.region,
                });
                return `局部修复节点 ${out.nodeId} 已建（已修待审），在画布或下方生成后停审核关。`;
              })}>建局部修复节点（不生成）</button>
          </div>

          <div className="mt-5 border-t border-[var(--border)] pt-4">
            <h3 className="font-bold">四视图一致性专项体检</h3>
            <p className={hint}>查同一身高比例、服装结构前后、鞋配饰、发型发色，不过标红到具体视图位；结果随图归档，不过不进锁定包。</p>
            <label className={`${label} mt-3`}>设定图节点
              <select aria-label="四视图体检节点" className={`${input} mt-1`} value={qcNodeId}
                onChange={(e) => setQcNodeId(Number(e.target.value))}>
                <option value={0}>请选择</option>
                {imageNodes.filter((n) => n.mediaUrl).map((n) => <option key={n.id} value={n.id}>{n.title}（节点{n.id}）</option>)}
              </select></label>
            <button type="button" aria-label="跑四视图体检" className={`${btn} mt-3`} disabled={!!busy}
              onClick={() => void run("四视图体检", async () => {
                const node = imageNodes.find((n) => n.id === qcNodeId);
                if (!node?.mediaUrl) throw new Error("先选有图的设定图节点");
                const px = await imageToBase64(node.mediaUrl);
                const out = await api.jjKitSheetQc({ nodeId: node.id, ...px });
                setQcResult(out);
                return out.pass ? "四视图体检全过，可进锁定包候选。" : "四视图体检不过，已标红到视图位，不过不进锁定包。";
              })}>跑四视图体检</button>
            {qcResult ? (
              <div className="mt-3 space-y-2">
                {qcResult.items.map((i) => (
                  <p key={i.label} className={`rounded-[var(--radius)] border px-3 py-2 text-sm leading-6 ${i.ok ? "border-emerald-400" : "border-red-400"} bg-[var(--bg)]`}>
                    {i.ok ? "✓" : "🔴"} {i.label}（{i.view}）：{i.note}{i.fix ? `｜修法：${i.fix}` : ""}
                  </p>
                ))}
                <p className="text-sm">总评：{qcResult.summary}</p>
              </div>
            ) : null}
            <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className={label}>进锁定包的图（已审+体检未不过）
                <select aria-label="进包图片" className={`${input} mt-1`} value={packPick.nodeId}
                  onChange={(e) => setPackPick({ ...packPick, nodeId: Number(e.target.value) })}>
                  <option value={0}>请选择</option>
                  {imageNodes.filter((n) => n.mediaUrl).map((n) => <option key={n.id} value={n.id}>{n.title}（节点{n.id}）</option>)}
                </select></label>
              <label className={label}>角色锁定包
                <select aria-label="角色锁定包" className={`${input} mt-1`} value={packPick.packId}
                  onChange={(e) => setPackPick({ ...packPick, packId: Number(e.target.value) })}>
                  <option value={0}>请选择</option>
                  {(home.data?.packs ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}（{p.imageCount} 张）</option>)}
                </select></label>
            </div>
            <button type="button" aria-label="加入角色锁定包" className={`${btnP} mt-3`} disabled={!!busy}
              onClick={() => void run("进锁定包", async () => {
                const out = await api.jjKitAddNodeToPack(packPick);
                return `已进锁定包，现共 ${out.imageCount} 张参考图。`;
              })}>审核确认，加入锁定包</button>
          </div>
        </section>

        <section id="kit-flow" aria-label="流程层" className={`${card} mt-5`}>
          <h2 className="text-lg font-bold">6. 流程：五关看板 · 素材库 · 额度台账 · 试产门禁</h2>
          {boardQ.data?.lock ? <p className={hint}>项目锁定：{boardQ.data.lock}</p> : <p className={hint}>项目还没锁定生图模型/画风卡（定妆 A/B 选定后锁定）。</p>}
          {boardQ.data?.gateBlock ? <p className="mt-2 rounded-[var(--radius)] border border-amber-400 bg-[var(--bg)] px-3 py-2 text-sm leading-6">⚠ {boardQ.data.gateBlock}</p> : null}
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {(boardQ.data?.gates ?? []).map((g) => (
              <button key={g.key} type="button" aria-label={`五关${g.label}，在画布打开`} disabled={!pid}
                className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-3 text-left"
                onClick={() => onOpenCanvas(pid)}>
                <span className="block font-bold">{g.label}</span>
                <span className="mt-1 block text-2xl font-black text-[var(--accent)]">{g.done}/{g.total}</span>
                <span className="block text-xs leading-5 text-[var(--dim)]">{g.status} · 已审 {g.approved} · 待审 {g.pendingReview} · 失败 {g.errors}</span>
                {g.blocker ? <span className="block text-xs leading-5 text-amber-300">卡点：{g.blocker}</span> : null}
              </button>
            ))}
          </div>
          {(boardQ.data?.runs ?? []).map((r) => (
            <p key={r.id} className="mt-2 text-sm">托管《{r.title}》{r.status} · {r.stage} · {r.progress}%</p>
          ))}

          <div className="mt-6 border-t border-[var(--border)] pt-4">
            <h3 className="font-bold">素材库检索与版本</h3>
            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-5">
              <input {...FIELDS.jjKitAssets.query} aria-label="素材搜索词" className={input} placeholder="名称/标签/坑点" value={assetQuery.query}
                onChange={(e) => setAssetQuery({ ...assetQuery, query: e.target.value })} />
              <select aria-label="素材类型" className={input} value={assetQuery.assetType}
                onChange={(e) => setAssetQuery({ ...assetQuery, assetType: e.target.value })}>
                <option value="">全部类型</option>{["角色", "场景", "道具", "画风", "资产"].map((t) => <option key={t}>{t}</option>)}
              </select>
              <select aria-label="素材画风" className={input} value={assetQuery.style}
                onChange={(e) => setAssetQuery({ ...assetQuery, style: e.target.value })}>
                <option value="">全部画风</option>
                {(home.data?.styleCards ?? []).map((c) => <option key={c.name}>{c.name}</option>)}
              </select>
              <input {...FIELDS.jjKitAssets.tag} aria-label="素材标签" className={input} placeholder="标签" value={assetQuery.tag}
                onChange={(e) => setAssetQuery({ ...assetQuery, tag: e.target.value })} />
              <button type="button" aria-label="检索素材" className={btnP} onClick={() => setAssetApplied(assetQuery)}>检索</button>
            </div>
            <label className={`${label} mt-3`}>引用时剧情时段（昼夜拦截，可空）
              <select aria-label="引用剧情时段" className={`${input} mt-1 w-auto`} value={refPeriod}
                onChange={(e) => setRefPeriod(e.target.value)}>
                <option value="">不校验</option>{["昼", "夜", "黄昏", "清晨"].map((p) => <option key={p}>{p}</option>)}
              </select></label>
            <div className="mt-3 space-y-2">
              {(assetsQ.data?.assets ?? []).length === 0 ? <p className={hint}>没有符合的资产（资产/设定图/场景图会进素材库）。</p> : null}
              {(assetsQ.data?.assets ?? []).map((a) => (
                <div key={a.node.id} className="flex flex-wrap items-center gap-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm">
                  {a.node.mediaUrl ? <img loading="lazy" decoding="async" src={a.node.mediaUrl} alt={a.node.title} className="h-14 w-24 rounded object-cover" /> : null}
                  <span className="min-w-0 flex-1">
                    <span className="font-semibold">{a.node.title}</span>
                    <span className="block text-xs leading-5 text-[var(--dim)]">
                      {a.assetType} · 《{a.projectName}》 · v{a.version}（{a.versions} 版记录）{a.style ? ` · ${a.style}` : ""}
                      {a.episodes ? ` · 适用 ${a.episodes}` : ""} · 审核 {a.reviewStatus || "未标注"}
                      {a.pitfalls ? ` · 已知坑：${a.pitfalls}` : ""}
                    </span>
                  </span>
                  <button type="button" aria-label={`引用素材 ${a.node.title} 到当前项目`} className={btn} disabled={!pid || !!busy}
                    onClick={() => void run("引用素材", async () => {
                      const out = await api.jjKitReferenceAsset({ sourceNodeId: a.node.id, targetProjectId: pid, storyPeriod: refPeriod });
                      return `已引用到当前项目（新节点 ${out.nodeId}，共享字节不改原资产，审核状态 ${out.reviewStatus || "未标注"}）。`;
                    })}>引用到当前项目</button>
                  <button type="button" aria-label={`给素材 ${a.node.title} 记版本`} className={btn}
                    onClick={() => setMetaForm({ ...metaForm, nodeId: a.node.id })}>记版本</button>
                </div>
              ))}
            </div>
            <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className={label}>版本资产节点号
                <input aria-label="版本资产节点号" className={`${input} mt-1`} value={metaForm.nodeId || ""}
                  onChange={(e) => setMetaForm({ ...metaForm, nodeId: Number(e.target.value) || 0 })} /></label>
              <label className={label}>类型
                <select aria-label="版本资产类型" className={`${input} mt-1`} value={metaForm.assetType}
                  onChange={(e) => setMetaForm({ ...metaForm, assetType: e.target.value as typeof metaForm.assetType })}>
                  {["角色", "场景", "道具", "画风", "其他"].map((t) => <option key={t}>{t}</option>)}
                </select></label>
              <label className={label}>标签（逗号分隔）
                <input {...FIELDS.jjKitSaveAssetMeta.tags} aria-label="版本标签" className={`${input} mt-1`} value={metaForm.tags}
                  onChange={(e) => setMetaForm({ ...metaForm, tags: e.target.value })} /></label>
              <label className={label}>适用集数
                <input {...FIELDS.jjKitSaveAssetMeta.episodes} aria-label="适用集数" className={`${input} mt-1`} value={metaForm.episodes}
                  onChange={(e) => setMetaForm({ ...metaForm, episodes: e.target.value })} placeholder="例：第1-12集" /></label>
              <label className={label}>已知坑点
                <input {...FIELDS.jjKitSaveAssetMeta.pitfalls} aria-label="已知坑点" className={`${input} mt-1`} value={metaForm.pitfalls}
                  onChange={(e) => setMetaForm({ ...metaForm, pitfalls: e.target.value })} placeholder="例：远景糊、双配饰" /></label>
              <label className={label}>画风
                <input {...FIELDS.jjKitSaveAssetMeta.style} aria-label="版本画风" className={`${input} mt-1`} value={metaForm.style}
                  onChange={(e) => setMetaForm({ ...metaForm, style: e.target.value })} /></label>
            </div>
            <button type="button" aria-label="保存素材新版本" className={`${btn} mt-3`} disabled={!!busy}
              onClick={() => void run("记素材版本", async () => {
                const out = await api.jjKitSaveAssetMeta({
                  nodeId: metaForm.nodeId, assetType: metaForm.assetType,
                  tags: metaForm.tags.split(/[,，、]/).map((s) => s.trim()).filter(Boolean),
                  episodes: metaForm.episodes, pitfalls: metaForm.pitfalls,
                  style: metaForm.style, note: metaForm.note,
                });
                return `已记 v${out.version}，旧版保留可回退引用（引用旧版节点即可）。`;
              })}>保存新版本记录</button>
          </div>

          <div className="mt-6 border-t border-[var(--border)] pt-4">
            <h3 className="font-bold">环节成本 / 免费额度台账</h3>
            <p className={hint}>只记账预警，不自动扣费、不绑卡；接近限额（≥80%）提示切下一家免费通道。未知限额如实标注，不编造。</p>
            <div className="mt-3 space-y-2">
              {(quotaQ.data?.channels ?? []).map((c) => (
                <div key={c.key} className={`rounded-[var(--radius)] border px-3 py-2 text-sm leading-6 ${c.warn ? "border-amber-400" : "border-[var(--border)]"} bg-[var(--bg)]`}>
                  <span className="font-semibold">{c.label}</span>
                  <span className="text-[var(--dim)]"> · 今日 {c.usedToday} · 本月 {c.usedMonth}
                    {c.limit != null ? ` · 限额 ${c.limit}/${c.period === "day" ? "天" : c.period === "month" ? "月" : c.period === "hour" ? "小时" : c.period} · 剩余估算 ${c.remaining}` : " · 限额未知"}
                    {" "}· {c.note}</span>
                  {c.warn ? <span className="block text-amber-300">⚠ {c.suggestion}</span> : null}
                </div>
              ))}
            </div>
            {(quotaQ.data?.byStage ?? []).length ? (
              <p className="mt-2 text-sm">按环节：{(quotaQ.data?.byStage ?? []).map((s) => `${s.stage} ${s.count} 次${s.estYuan ? `（估 ¥${s.estYuan}）` : ""}`).join(" · ")}</p>
            ) : null}
            <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
              <select aria-label="台账环节" className={input} value={quotaForm.stage}
                onChange={(e) => setQuotaForm({ ...quotaForm, stage: e.target.value as typeof quotaForm.stage })}>
                {["剧本", "生图", "图生视频", "配音", "搜索", "其他"].map((s) => <option key={s}>{s}</option>)}
              </select>
              <input {...FIELDS.jjKitRecordQuota.providerName} aria-label="台账通道名" className={input} placeholder="通道名，如智谱" value={quotaForm.providerName}
                onChange={(e) => setQuotaForm({ ...quotaForm, providerName: e.target.value })} />
              <input {...FIELDS.jjKitRecordQuota.model} aria-label="台账模型" className={input} placeholder="模型" value={quotaForm.model}
                onChange={(e) => setQuotaForm({ ...quotaForm, model: e.target.value })} />
              <input {...FIELDS.jjKitRecordQuota.count} aria-label="台账次数" className={input} placeholder="次数" value={quotaForm.count}
                onChange={(e) => setQuotaForm({ ...quotaForm, count: e.target.value })} />
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" aria-label="记一笔台账" className={btn} disabled={!!busy}
                onClick={() => void run("记台账", async () => {
                  const out = await api.jjKitRecordQuota({
                    projectId: pid || null, episode: Number(quotaForm.episode) || 0,
                    stage: quotaForm.stage, providerName: quotaForm.providerName,
                    baseUrl: "", channel: "image", model: quotaForm.model,
                    count: Number(quotaForm.count) || 0, estYuan: 0, note: quotaForm.note,
                  });
                  return `台账已记（${out.quotaKey}）。`;
                })}>记一笔</button>
              <input {...FIELDS.jjKitSaveQuotaLimit.quotaKey} aria-label="限额通道键" className={`${input} w-44`} placeholder="限额键，如 openrouter-chat" value={limitForm.quotaKey}
                onChange={(e) => setLimitForm({ ...limitForm, quotaKey: e.target.value })} />
              <input {...FIELDS.jjKitSaveQuotaLimit.limit} aria-label="限额数值" className={`${input} w-32`} placeholder="限额（0=未知）" value={limitForm.limit}
                onChange={(e) => setLimitForm({ ...limitForm, limit: e.target.value })} />
              <button type="button" aria-label="保存限额口径" className={btn} disabled={!!busy}
                onClick={() => void run("保存限额", async () => {
                  await api.jjKitSaveQuotaLimit({ quotaKey: limitForm.quotaKey, limit: Number(limitForm.limit) || 0 });
                  return "限额口径已保存，只影响预警估算。";
                })}>保存限额</button>
            </div>
            {(quotaQ.data?.entries ?? []).slice(0, 8).map((e) => (
              <p key={e.id} className="mt-1 text-xs text-[var(--dim)]">{e.title} · {String(dataOf<{ day?: string }>(e).day ?? "")} · {String(dataOf<{ note?: string }>(e).note ?? "")}</p>
            ))}
          </div>

          <div className="mt-6 border-t border-[var(--border)] pt-4">
            <h3 className="font-bold">试产集门禁</h3>
            <p className={hint}>新项目/换画风/换通道默认先出试产集停审核关，通过才解锁批量（批量≤4 的试产小批量始终放行）。存量项目不受影响。配置变更记日志。</p>
            <div className="mt-3 flex flex-wrap gap-3">
              {([["enabled", "门禁总开关"], ["scopeNewProject", "新项目"], ["scopeStyle", "换画风"], ["scopeChannel", "换通道"]] as const).map(([key, text]) => (
                <label key={key} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" aria-label={text} className="h-5 w-5" checked={gateValue[key]}
                    onChange={(e) => setGateDraft({ ...gateValue, [key]: e.target.checked })} />{text}</label>
              ))}
              <button type="button" aria-label="保存门禁配置" className={btn} disabled={!!busy}
                onClick={() => void run("保存门禁", async () => {
                  await api.jjKitSaveTrialGate(gateValue);
                  setGateDraft(null);
                  return "门禁配置已保存并记日志。";
                })}>保存配置</button>
            </div>
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <label className={label}>试产通过范围
                <select aria-label="试产通过范围" className={`${input} mt-1 w-auto`} value={trialForm.scope}
                  onChange={(e) => setTrialForm({ ...trialForm, scope: e.target.value as typeof trialForm.scope })}>
                  <option value="newProject">新项目</option><option value="style">换画风</option><option value="channel">换通道</option>
                </select></label>
              <input {...FIELDS.jjKitTrialPass.note} aria-label="试产备注" className={`${input} w-56`} placeholder="备注，如第1集试产审核通过" value={trialForm.note}
                onChange={(e) => setTrialForm({ ...trialForm, note: e.target.value })} />
              <button type="button" aria-label="记录试产通过" className={btnP} disabled={!pid || !!busy}
                onClick={() => void run("记录试产通过", async () => {
                  await api.jjKitTrialPass({ projectId: pid, scope: trialForm.scope, note: trialForm.note });
                  return "试产通过已记录，该范围批量队列解锁。";
                })}>记录试产通过（当前项目）</button>
            </div>
          </div>
        </section>

        <section aria-label="升级包记录" className={`${card} mt-5`}>
          <h2 className="text-lg font-bold">记录（选型/成包/体检/门禁日志）</h2>
          {(home.data?.records ?? []).length === 0 ? <p className={hint}>还没有记录，上面操作后出现在这里。</p> : (
            <ul className="mt-2 space-y-1 text-sm leading-6">
              {(home.data?.records ?? []).slice(0, 30).map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-2">
                  <span>[{r.kind}] {r.title}</span>
                  <span className="text-xs text-[var(--dim)]">{new Date(r.createdAt).toLocaleString()}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
