/*
 * 九尾画布第三批升级面板（2026-12-31）：时间线轨道 / 资产库 /
 * 快捷键与开源学习帮助 / 批量进度条。
 * 只借鉴开源画布的设计（ComfyUI、React Flow、Excalidraw、
 * tldraw、OpenDirector 等），全部自研实现，未复制任何第三方
 * 代码，未引入其依赖。本文件经 React.lazy 按需加载：首页与
 * 画布首屏不拉这份代码，点开对应面板时才加载；资产库打开时
 * 才发查询，且分页取数、缩略图逐页加载，不预拉全部媒体。
 */
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

export interface PlusNode {
  id: number;
  kind: "text" | "image" | "video" | "audio" | "stage3d" | "search";
  title: string;
  prompt: string;
  content: string;
  mediaUrl: string | null;
  status: "idle" | "generating" | "done" | "error";
  settingsJson: string;
  hasFinalTake: boolean;
  takeCount: number;
  timelineOrder: number | null;
}

const KIND_LABEL: Record<string, string> = {
  text: "文本",
  image: "图片",
  video: "视频",
  audio: "音频",
  stage3d: "导演台",
  search: "搜索",
};
const KIND_DOT: Record<string, string> = {
  text: "#94a3b8",
  image: "#5ea9b8",
  video: "#b06a86",
  audio: "#d9a441",
  stage3d: "#8b7fd4",
  search: "#4fae7d",
};
const STATUS_LABEL: Record<string, string> = {
  idle: "未生成",
  generating: "生成中",
  done: "已完成",
  error: "失败",
};

function label(n: { title: string; kind: string; id: number }): string {
  return n.title.trim() || `${KIND_LABEL[n.kind] ?? n.kind}节点 ${n.id}`;
}

/* 媒体地址解析（闪退修复 2027-01-01）：图片缩略图 fetch 成
   object URL 显示，缓存上限 40 条、淘汰 revoke；视频缩略图
   绝不拉整文件，只显占位牌（旧版为 20px 小图拉几十 MB 视频，
   是安卓闪退主因之一）。 */
const thumbCache = new Map<string, { p: Promise<string>; url: string | null }>();
function useThumb(rawUrl: string | null | undefined): string | null {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!rawUrl) {
      setSrc(null);
      return;
    }
    let alive = true;
    let entry = thumbCache.get(rawUrl);
    if (!entry) {
      entry = { p: Promise.resolve(rawUrl), url: null };
      const e = entry;
      e.p = (async () => {
        const res = await fetch(rawUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        e.url = URL.createObjectURL(await res.blob());
        while (thumbCache.size > 40) {
          const oldest = thumbCache.keys().next().value as string | undefined;
          if (!oldest || oldest === rawUrl) break;
          const old = thumbCache.get(oldest);
          thumbCache.delete(oldest);
          if (old?.url) URL.revokeObjectURL(old.url);
        }
        return e.url;
      })().catch(() => {
        thumbCache.delete(rawUrl);
        return rawUrl;
      });
      thumbCache.set(rawUrl, entry);
    }
    void entry.p.then((u) => {
      if (alive) setSrc(u);
    });
    return () => {
      alive = false;
    };
  }, [rawUrl]);
  return rawUrl ? src : null;
}

function Thumb({
  kind,
  mediaUrl,
  title,
  className,
}: {
  kind: string;
  mediaUrl: string | null;
  title: string;
  className: string;
}) {
  const src = useThumb(kind === "image" ? mediaUrl : null);
  if (kind === "image" && src)
    return <img src={src} alt={`${title} 缩略图`} loading="lazy" decoding="async" className={className} />;
  if (kind === "video" && mediaUrl)
    return (
      <span
        aria-label={`${title} 视频缩略图（点开节点播放）`}
        className={`${className} grid place-items-center bg-black text-white/70`}
      >
        <span aria-hidden="true" className="text-sm leading-none">▶</span>
      </span>
    );
  return (
    <span
      className={`${className} grid place-items-center text-[11px] text-[var(--dim)]`}
      style={{ background: "var(--surface-alt)" }}
      aria-hidden="true"
    >
      {KIND_LABEL[kind] ?? kind}
    </span>
  );
}

/* 节点时长：只认节点设置里写明的 duration（如视频 5s），没有
   就如实显示未知，绝不拿生成耗时冒充媒体时长。 */
function durationLabel(n: PlusNode): string {
  try {
    const s = JSON.parse(n.settingsJson || "{}") as Record<string, unknown>;
    const d = s["duration"];
    if (typeof d === "string" && d.trim()) return d.trim();
    if (typeof d === "number" && d > 0) return `${d}s`;
  } catch {
    /* ignore */
  }
  return "时长未知";
}

/* ---------------- 时间线 / 分镜轨道 ---------------- */

export function TimelinePanel({
  nodes,
  selectedId,
  onPick,
  onReorder,
  onClose,
}: {
  /** 已按分镜顺序排好的节点（手动排序优先，其次连线拓扑）。 */
  nodes: PlusNode[];
  selectedId: number | null;
  onPick: (id: number) => void;
  onReorder: (orderedIds: number[]) => void;
  onClose: () => void;
}) {
  const [dragId, setDragId] = useState<number | null>(null);
  const tracks: { key: string; name: string; kinds: string[] }[] = [
    { key: "visual", name: "画面轨", kinds: ["image", "video"] },
    { key: "voice", name: "配音轨", kinds: ["audio"] },
    { key: "text", name: "文本轨", kinds: ["text", "search"] },
  ];
  /* 在整体顺序里与同轨相邻节点交换，再把整表顺序持久化。 */
  const move = (id: number, dir: -1 | 1) => {
    const ids = nodes.map((n) => n.id);
    const node = nodes.find((n) => n.id === id);
    if (!node) return;
    const track = tracks.find((t) => t.kinds.includes(node.kind));
    if (!track) return;
    const sameTrack = nodes.filter((n) => track.kinds.includes(n.kind));
    const ti = sameTrack.findIndex((n) => n.id === id);
    const other = sameTrack[ti + dir];
    if (!other) return;
    const a = ids.indexOf(id);
    const b = ids.indexOf(other.id);
    const tmp = ids[a];
    if (tmp == null) return;
    ids[a] = other.id;
    ids[b] = tmp;
    onReorder(ids);
  };
  const dropOn = (targetId: number) => {
    if (dragId == null || dragId === targetId) return;
    const ids = nodes.map((n) => n.id).filter((x) => x !== dragId);
    const at = ids.indexOf(targetId);
    if (at < 0) return;
    ids.splice(at, 0, dragId);
    setDragId(null);
    onReorder(ids);
  };
  return (
    <section
      aria-label="时间线分镜轨道"
      className="absolute inset-x-0 bottom-0 z-40 max-h-[46dvh] overflow-y-auto border-t border-[var(--border)] bg-[var(--surface)]/97 shadow-2xl backdrop-blur"
    >
      <div className="sticky top-0 flex flex-wrap items-center gap-2 bg-[var(--surface)] px-3 py-2">
        <h2 className="text-sm font-semibold text-[var(--text)]">
          时间线（{nodes.length} 个节点）
        </h2>
        <span className="text-[11px] text-[var(--dim)]">
          点卡片定位画布节点；←→ 或拖拽调整顺序，顺序会保存，分镜表导出按此顺序
        </span>
        <button
          type="button"
          aria-label="关闭时间线"
          onClick={onClose}
          className="ml-auto rounded-[var(--radius)] px-2 py-1.5 text-xs text-[var(--dim)] hover:bg-[var(--surface-alt)]"
        >
          ✕ 关闭
        </button>
      </div>
      {nodes.length === 0 ? (
        <p className="px-3 pb-4 text-sm text-[var(--dim)]">
          还没有图片、视频、音频或文本节点，建几个节点后这里会按分镜顺序排成轨道。
        </p>
      ) : (
        tracks.map((track) => {
          const items = nodes.filter((n) => track.kinds.includes(n.kind));
          return (
            <div key={track.key} className="px-3 pb-2">
              <p className="py-1 text-xs font-semibold text-[var(--dim)]">
                {track.name}（{items.length}）
              </p>
              {items.length === 0 ? (
                <p className="pb-1 text-[11px] text-[var(--dim)]">这一轨还没有节点</p>
              ) : (
                <div className="flex gap-2 overflow-x-auto pb-2">
                  {items.map((n, i) => (
                    <div
                      key={n.id}
                      draggable
                      onDragStart={() => setDragId(n.id)}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={() => dropOn(n.id)}
                      className={`w-32 shrink-0 rounded-[var(--radius)] border p-1.5 ${
                        selectedId === n.id
                          ? "border-[var(--accent)] bg-[var(--surface-alt)]"
                          : "border-[var(--border)] bg-[var(--bg)]"
                      }`}
                    >
                      <button
                        type="button"
                        aria-label={`定位到时间线节点 ${label(n)}`}
                        onClick={() => onPick(n.id)}
                        className="block w-full text-left"
                      >
                        <Thumb
                          kind={n.kind}
                          mediaUrl={n.mediaUrl}
                          title={label(n)}
                          className="h-16 w-full rounded object-cover"
                        />
                        <span className="mt-1 flex items-center gap-1 text-xs text-[var(--text)]">
                          <span
                            className="size-2 shrink-0 rounded-full"
                            style={{ background: KIND_DOT[n.kind] }}
                            aria-hidden="true"
                          />
                          <span className="min-w-0 flex-1 truncate">
                            {nodes.indexOf(n) + 1}. {label(n)}
                          </span>
                        </span>
                        <span className="mt-0.5 block text-[11px] text-[var(--dim)]">
                          {KIND_LABEL[n.kind]} · {durationLabel(n)} ·{" "}
                          {n.mediaUrl && n.status !== "generating" && n.status !== "error"
                            ? "已完成"
                            : (STATUS_LABEL[n.status] ?? n.status)}
                          {n.hasFinalTake ? " · 定版" : ""}
                        </span>
                      </button>
                      <span className="mt-1 flex gap-1">
                        <button
                          type="button"
                          aria-label={`把 ${label(n)} 在时间线里前移`}
                          disabled={i === 0}
                          onClick={() => move(n.id, -1)}
                          className="flex-1 rounded border border-[var(--border)] py-1 text-xs text-[var(--text)] disabled:opacity-30"
                        >
                          ← 前移
                        </button>
                        <button
                          type="button"
                          aria-label={`把 ${label(n)} 在时间线里后移`}
                          disabled={i === items.length - 1}
                          onClick={() => move(n.id, 1)}
                          className="flex-1 rounded border border-[var(--border)] py-1 text-xs text-[var(--text)] disabled:opacity-30"
                        >
                          后移 →
                        </button>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })
      )}
    </section>
  );
}

/* ---------------- 资产库 ---------------- */

export function AssetLibraryPanel({
  currentProjectId,
  projects,
  onLocate,
  onReused,
  onClose,
}: {
  currentProjectId: number;
  projects: { id: number; name: string }[];
  onLocate: (projectId: number, nodeId: number) => void;
  onReused: (nodeId: number) => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [kind, setKind] = useState<"all" | "text" | "image" | "video" | "audio" | "search">("all");
  const [projectId, setProjectId] = useState<number | null>(null);
  const [status, setStatus] = useState<"all" | "idle" | "generating" | "done" | "error">("all");
  const [query, setQuery] = useState("");
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [page, setPage] = useState(0);
  const [note, setNote] = useState("");
  const [tagDraft, setTagDraft] = useState<Record<number, string>>({});
  const PAGE = 30;
  const assets = useQuery({
    queryKey: ["jj-assets", kind, projectId, status, query, favoriteOnly, page],
    queryFn: () =>
      api.jjListAssets({
        kind,
        projectId,
        status,
        query,
        favoriteOnly,
        limit: PAGE,
        offset: page * PAGE,
      }),
  });
  const total = assets.data?.total ?? 0;
  const list = assets.data?.assets ?? [];
  const refresh = () =>
    void queryClient.invalidateQueries({ queryKey: ["jj-assets"] });
  const inputCls =
    "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-xs text-[var(--text)] outline-none";
  return (
    <div
      className="fixed inset-0 z-[70] grid place-items-center bg-black/50 px-3 py-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="资产库：跨项目检索图片视频音频文本资产"
        className="flex max-h-[92dvh] w-full max-w-4xl flex-col rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] px-4 py-3">
          <h2 className="min-w-0 flex-1 text-sm font-semibold text-[var(--text)]">
            资产库（共 {total} 个）
          </h2>
          <button
            type="button"
            aria-label="关闭资产库"
            onClick={onClose}
            className="rounded-[var(--radius)] px-2 py-1.5 text-xs text-[var(--dim)] hover:bg-[var(--surface-alt)]"
          >
            ✕
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-2 px-4 py-2">
          <input
            {...FIELDS.jjListAssets.query}
            aria-label="按关键词搜索资产（标题、提示词、标签）"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(0);
            }}
            placeholder="搜标题 / 提示词 / 标签"
            className={`${inputCls} min-w-36 flex-1`}
          />
          <select
            aria-label="按类型筛选资产"
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as typeof kind);
              setPage(0);
            }}
            className={inputCls}
          >
            <option value="all">全部类型</option>
            <option value="image">图片</option>
            <option value="video">视频</option>
            <option value="audio">音频</option>
            <option value="text">文本</option>
            <option value="search">搜索</option>
          </select>
          <select
            aria-label="按项目筛选资产"
            value={projectId == null ? "" : String(projectId)}
            onChange={(e) => {
              setProjectId(e.target.value ? Number(e.target.value) : null);
              setPage(0);
            }}
            className={inputCls}
          >
            <option value="">全部项目</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select
            aria-label="按生成状态筛选资产"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as typeof status);
              setPage(0);
            }}
            className={inputCls}
          >
            <option value="all">全部状态</option>
            <option value="done">已完成</option>
            <option value="generating">生成中</option>
            <option value="idle">未生成</option>
            <option value="error">失败</option>
          </select>
          <label className="flex items-center gap-1 text-xs text-[var(--text)]">
            <input
              type="checkbox"
              aria-label="只看收藏的资产"
              checked={favoriteOnly}
              onChange={(e) => {
                setFavoriteOnly(e.target.checked);
                setPage(0);
              }}
              className="size-4"
            />
            只看收藏
          </label>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-2">
          {assets.isPending ? (
            <p className="py-6 text-sm text-[var(--dim)]">加载资产中…</p>
          ) : assets.isError ? (
            <p className="py-6 text-sm text-[var(--text)]">
              资产加载失败，请关掉重开试试。
            </p>
          ) : list.length === 0 ? (
            <p className="py-6 text-sm text-[var(--dim)]">
              没有符合条件的资产，换个筛选或关键词试试。
            </p>
          ) : (
            <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {list.map((a) => (
                <li
                  key={a.nodeId}
                  className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-2"
                >
                  <button
                    type="button"
                    aria-label={`定位到资产 ${label({ title: a.title, kind: a.kind, id: a.nodeId })}（项目 ${a.projectName}）`}
                    onClick={() => onLocate(a.projectId, a.nodeId)}
                    className="block w-full text-left"
                  >
                    <Thumb
                      kind={a.kind}
                      mediaUrl={a.mediaUrl}
                      title={label({ title: a.title, kind: a.kind, id: a.nodeId })}
                      className="h-24 w-full rounded object-cover"
                    />
                    <span className="mt-1.5 block truncate text-sm text-[var(--text)]">
                      {label({ title: a.title, kind: a.kind, id: a.nodeId })}
                    </span>
                    <span className="block truncate text-[11px] text-[var(--dim)]">
                      {KIND_LABEL[a.kind]} · 《{a.projectName}》 ·{" "}
                      {STATUS_LABEL[a.status] ?? a.status}
                      {a.tags.length > 0 ? ` · 标签：${a.tags.join("、")}` : ""}
                    </span>
                  </button>
                  <span className="mt-1.5 flex flex-wrap gap-1">
                    <button
                      type="button"
                      aria-label={
                        a.favorite
                          ? `取消收藏资产 ${label({ title: a.title, kind: a.kind, id: a.nodeId })}`
                          : `收藏资产 ${label({ title: a.title, kind: a.kind, id: a.nodeId })}`
                      }
                      aria-pressed={a.favorite}
                      onClick={() =>
                        void api
                          .jjSetAssetMeta({ nodeId: a.nodeId, favorite: !a.favorite })
                          .then(refresh)
                          .catch((e: unknown) =>
                            setNote(`收藏失败：${e instanceof Error ? e.message : String(e)}`),
                          )
                      }
                      className="rounded border border-[var(--border)] px-2 py-1 text-xs text-[var(--text)]"
                    >
                      {a.favorite ? "★ 已收藏" : "☆ 收藏"}
                    </button>
                    <button
                      type="button"
                      aria-label={`把资产 ${label({ title: a.title, kind: a.kind, id: a.nodeId })} 复用到当前项目`}
                      onClick={() =>
                        void api
                          .jjReuseAsset({
                            sourceNodeId: a.nodeId,
                            targetProjectId: currentProjectId,
                          })
                          .then((res) => {
                            setNote("已复用到当前项目，原资产未改动。");
                            onReused(res.node.id);
                          })
                          .catch((e: unknown) =>
                            setNote(`复用失败：${e instanceof Error ? e.message : String(e)}`),
                          )
                      }
                      className="rounded border border-[var(--border)] px-2 py-1 text-xs text-[var(--text)]"
                    >
                      复用到当前项目
                    </button>
                  </span>
                  <span className="mt-1.5 flex gap-1">
                    <input
                      aria-label={`给资产 ${label({ title: a.title, kind: a.kind, id: a.nodeId })} 设置标签，多个用逗号分开`}
                      value={tagDraft[a.nodeId] ?? a.tags.join("，")}
                      onChange={(e) =>
                        setTagDraft((prev) => ({ ...prev, [a.nodeId]: e.target.value }))
                      }
                      placeholder="标签，逗号分开"
                      className={`${inputCls} min-w-0 flex-1`}
                    />
                    <button
                      type="button"
                      aria-label={`保存资产 ${label({ title: a.title, kind: a.kind, id: a.nodeId })} 的标签`}
                      onClick={() =>
                        void api
                          .jjSetAssetMeta({
                            nodeId: a.nodeId,
                            tags: (tagDraft[a.nodeId] ?? a.tags.join("，"))
                              .split(/[,，、]/)
                              .map((t) => t.trim())
                              .filter(Boolean),
                          })
                          .then(() => {
                            setNote("标签已保存。");
                            refresh();
                          })
                          .catch((e: unknown) =>
                            setNote(`保存标签失败：${e instanceof Error ? e.message : String(e)}`),
                          )
                      }
                      className="shrink-0 rounded border border-[var(--border)] px-2 py-1 text-xs text-[var(--text)]"
                    >
                      存标签
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}
          {note ? <p className="py-2 text-xs text-[var(--dim)]">{note}</p> : null}
        </div>
        <div className="flex items-center gap-2 border-t border-[var(--border)] px-4 py-2 text-xs text-[var(--dim)]">
          <button
            type="button"
            aria-label="资产库上一页"
            disabled={page === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
            className="rounded border border-[var(--border)] px-3 py-1.5 text-[var(--text)] disabled:opacity-30"
          >
            上一页
          </button>
          <span>
            第 {page + 1} 页 / 共 {Math.max(1, Math.ceil(total / PAGE))} 页（每页 {PAGE} 个，只加载本页缩略图）
          </span>
          <button
            type="button"
            aria-label="资产库下一页"
            disabled={(page + 1) * PAGE >= total}
            onClick={() => setPage((p) => p + 1)}
            className="rounded border border-[var(--border)] px-3 py-1.5 text-[var(--text)] disabled:opacity-30"
          >
            下一页
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------- 批量进度条（常驻） ---------------- */

export interface PlusBatchTask {
  id: number;
  nodeId: number;
  nodeTitle: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled" | "skipped";
  estYuan: number;
}

export function BatchProgressBar({
  tasks,
  onOpen,
  onRetryFailed,
  onCancelQueued,
  onJumpNode,
}: {
  tasks: PlusBatchTask[];
  onOpen: () => void;
  onRetryFailed: () => void;
  onCancelQueued: () => void;
  onJumpNode: (nodeId: number) => void;
}) {
  if (tasks.length === 0) return null;
  const count = (s: PlusBatchTask["status"]) =>
    tasks.filter((t) => t.status === s).length;
  const done = count("done");
  const failed = count("failed");
  const cancelled = count("cancelled");
  const skipped = count("skipped");
  const running = tasks.filter((t) => t.status === "running");
  const queued = count("queued");
  const finished = done + failed + cancelled + skipped;
  const pct = Math.round((finished / tasks.length) * 100);
  const estTotal = tasks.reduce((a, t) => a + t.estYuan, 0);
  const active = queued + running.length > 0;
  if (!active && failed === 0) return null;
  return (
    <div
      role="status"
      aria-label={`批量生成进度：共 ${tasks.length} 个，排队 ${queued}，运行 ${running.length}，完成 ${done}，失败 ${failed}，取消 ${cancelled}，已跳过 ${skipped}`}
      className="absolute left-1/2 top-14 z-40 w-[min(94vw,560px)] -translate-x-1/2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]/97 px-3 py-2 shadow-xl backdrop-blur sm:top-3"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--text)]">
        <button
          type="button"
          aria-label="打开批量队列面板查看全部任务"
          onClick={onOpen}
          className="font-semibold"
        >
          批量进度 {finished}/{tasks.length}（{pct}%）
        </button>
        <span className="text-[var(--dim)]">
          排队 {queued} · 运行 {running.length} · 完成 {done} · 失败 {failed} ·
          取消 {cancelled} · 已跳过 {skipped} · 预计 ¥{estTotal.toFixed(2)}
        </span>
        {failed > 0 ? (
          <button
            type="button"
            aria-label="一键重试全部失败的批量任务"
            onClick={onRetryFailed}
            className="rounded border border-[var(--border)] px-2 py-1"
          >
            重试失败
          </button>
        ) : null}
        {queued > 0 ? (
          <button
            type="button"
            aria-label="取消全部排队中的批量任务"
            onClick={onCancelQueued}
            className="rounded border border-[var(--border)] px-2 py-1"
          >
            取消排队
          </button>
        ) : null}
      </div>
      <div
        className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-[var(--surface-alt)]"
        aria-hidden="true"
      >
        <div
          className="h-full rounded-full bg-[var(--accent)] transition-all"
          style={{ width: `${pct}%` }}
        />
      </div>
      {running.length > 0 ? (
        <p className="mt-1 truncate text-[11px] text-[var(--dim)]">
          正在生成：
          {running.map((t) => (
            <button
              key={t.id}
              type="button"
              aria-label={`定位到正在生成的节点 ${t.nodeTitle}`}
              onClick={() => onJumpNode(t.nodeId)}
              className="ml-1 underline"
            >
              {t.nodeTitle}
            </button>
          ))}
        </p>
      ) : null}
    </div>
  );
}

/* ---------------- 快捷键帮助 + 开源学习 ---------------- */

const SHORTCUTS: [string, string][] = [
  ["Ctrl/⌘ + K 或 /", "命令面板：模糊搜命令与节点，↑↓ + Enter，Esc 关闭"],
  ["Ctrl/⌘ + G", "把框选/多选节点建成一个分组"],
  ["Ctrl/⌘ + Shift + G", "解散选中节点所在的分组"],
  ["Ctrl/⌘ + D", "复制选中节点（多选逐个复制）"],
  ["Ctrl/⌘ + A", "全选画布节点"],
  ["Delete / Backspace", "删除选中节点（多选全删）或选中连线，Ctrl+Z 可撤销"],
  ["Ctrl/⌘ + Z", "撤销：移位/对齐/拉伸/建删节点/连线"],
  ["Ctrl/⌘ + Y 或 Ctrl+Shift+Z", "重做"],
  ["Ctrl/⌘ + S", "保存（画布自动同步服务端，点一下确认）"],
  ["Ctrl/⌘ + Enter", "运行选中节点（多选进批量队列）"],
  ["Shift + Enter", "运行全部可生成节点（进批量队列，含付费先确认）"],
  ["F", "适配全图，把全部节点收进一屏"],
  ["0", "缩放回 100%（1/2/3 沿用切画布/时间线/资产库）"],
  ["1 / 2 / 3", "切换：画布 / 时间线 / 资产库（输入框里不触发）"],
  ["空格 + 拖动", "拖动画布（在节点上也平移，松开空格恢复）"],
  ["方向键", "微移选中节点 5px（Shift 加速到 50px）"],
  ["L", "锁定/解锁选中节点位置"],
  ["Ctrl/⌘ + L", "一键整理（自动布局，按类型分列，可撤销）"],
  ["Esc", "关闭面板/菜单/节点库，或取消选中"],
  ["? 或 F1", "打开/关闭本帮助面板"],
  ["Shift + 拖动", "框选多个节点（也可点左下角「框选」开关）"],
  ["双击空白处", "速建菜单：搜索+最近使用+常用预设，在该处建节点"],
  ["双击节点标题/文本", "原地编辑（Enter 确认、Esc 取消、失焦保存）"],
  ["双击图片/视频", "打开预览看大图（审核）"],
  ["拖节点圆点", "拉连线；落空弹可接类型菜单，选中建节点并自动连线"],
  ["双击连线", "编辑连线标签（删除走工具条/剪刀/Delete）"],
  ["Alt + 拖节点", "暂时关闭智能参考线吸附"],
  ["长按 / 右键节点", "节点菜单：复制/运行/锁定/改色/折叠/置顶/删除"],
];

const OSS_LEARNED: [string, string, string][] = [
  ["ComfyUI", "GPL-3.0", "分组/帧、连线按类型分色与样式、队列/历史/插队/中断、只重跑变化（dirty 检查）、节点库搜索、项目模板、快捷键与对齐分布"],
  ["React Flow（xyflow）", "MIT", "小地图、节点浮动工具条（NodeToolbar）、节点拉伸（NodeResizer）、对齐参考线（helper lines）、拖线落空建节点、双击速建、命令面板"],
  ["litegraph.js", "MIT", "节点模板/预设、右键菜单、快捷键体系"],
  ["Flowise / Langflow", "Apache-2.0 / MIT", "节点库分类搜索、模板流一键插入、运行状态徽标"],
  ["Excalidraw", "MIT", "命令面板、框选、帧与导出、快捷键体系"],
  ["tldraw", "生产使用需许可证", "只学帧/分组/绑定设计，未引入其代码与依赖"],
  ["OpenDirector", "Apache-2.0", "画布 + 时间线轨道 + 选 Take 导出的编排思路"],
  ["NodeTool / Berryon / ai-video-production-editor", "AGPL / GPL", "只学分镜→时间线、资产与批量思路，未抄码"],
  ["DramaCanvas / Storyboarder / LocalMiniDrama / ViMax / BeatDesign / Iris", "MIT / Apache-2.0 等", "分镜表导出、生成前体检、Take 定版、拆网格与尾帧续接"],
];

export function HelpPanel({ onClose }: { onClose: () => void }) {
  return (
    <div
      className="fixed inset-0 z-[70] grid place-items-center bg-black/50 px-3 py-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="快捷键帮助与开源学习说明"
        className="flex max-h-[92dvh] w-full max-w-2xl flex-col rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-[var(--border)] px-4 py-3">
          <h2 className="min-w-0 flex-1 text-sm font-semibold text-[var(--text)]">
            快捷键与开源学习
          </h2>
          <button
            type="button"
            aria-label="关闭帮助面板"
            onClick={onClose}
            className="rounded-[var(--radius)] px-2 py-1.5 text-xs text-[var(--dim)] hover:bg-[var(--surface-alt)]"
          >
            ✕
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          <h3 className="text-xs font-semibold text-[var(--text)]">快捷键全集</h3>
          <ul className="mt-2 divide-y divide-[var(--border)]/60">
            {SHORTCUTS.map(([key, desc]) => (
              <li key={key} className="flex gap-3 py-1.5 text-sm">
                <kbd className="w-36 shrink-0 rounded bg-[var(--surface-alt)] px-2 py-0.5 text-center text-xs text-[var(--text)]">
                  {key}
                </kbd>
                <span className="text-[var(--dim)]">{desc}</span>
              </li>
            ))}
          </ul>
          <h3 className="mt-4 text-xs font-semibold text-[var(--text)]">
            对齐与整理
          </h3>
          <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
            框选多个节点后，选中框上方浮出工具条（复制/运行/运行下游/锁定/改色/折叠/置顶/分组/对齐/存模板/删除），左下角也有对齐条：左/中/右、顶/中/底、横向/纵向等距分布、一键整理。拖单个节点时粉色智能参考线自动吸附边与中心（Alt 暂时关闭）。选中节点四角四边有拉伸手柄；连线可加标签、改虚线/颜色/粗细/流动/箭头、反向。左下角「节点库」可分类搜索、拖拽建节点、插入流水线模板、存取我的模板；队列面板支持插队、中断、只重跑变化与历史重跑。
          </p>
          <h3 className="mt-4 text-xs font-semibold text-[var(--text)]">
            开源学习说明
          </h3>
          <p className="mt-1 text-sm leading-6 text-[var(--dim)]">
            九尾的画布升级借鉴了下列开源项目的设计思路，全部只学设计、未抄码、未引入其代码与依赖，所有功能均为自研实现：
          </p>
          <ul className="mt-2 space-y-2">
            {OSS_LEARNED.map(([name, license, learned]) => (
              <li key={name} className="text-sm leading-6">
                <span className="font-medium text-[var(--text)]">{name}</span>
                <span className="text-[var(--dim)]">（{license}）：{learned}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
