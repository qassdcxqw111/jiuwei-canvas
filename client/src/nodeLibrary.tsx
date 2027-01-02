/* 节点库抽屉（2027-01-02，借鉴 Flowise/Langflow 节点库分类与
   ComfyUI 节点搜索/模板设计，自研实现）：分类搜索、点击或拖拽
   到画布建节点、内置流水线模板一键插入、我的模板复用/删除。
   按需加载（React.lazy），关闭即卸载，不拖首屏。 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import {
  NODE_PRESETS,
  PRO_KIND_LABEL,
  fuzzyMatch,
  type NodePreset,
  type ProKind,
} from "./canvasPro";

const CATEGORIES: { key: string; label: string; kinds: ProKind[] }[] = [
  { key: "all", label: "全部", kinds: ["text", "image", "video", "audio", "search", "stage3d"] },
  { key: "text", label: "文本/脚本", kinds: ["text"] },
  { key: "image", label: "图片/分镜", kinds: ["image"] },
  { key: "video", label: "视频", kinds: ["video"] },
  { key: "audio", label: "配音", kinds: ["audio"] },
  { key: "tool", label: "工具", kinds: ["search", "stage3d"] },
];

const BUILTIN_TEMPLATES: {
  key: "manhua" | "fourview" | "koubo" | "product";
  label: string;
  hint: string;
}[] = [
  { key: "manhua", label: "漫剧单集流水线", hint: "剧本→四视图/场景→分镜图→配音→逐镜视频→合成检查" },
  { key: "fourview", label: "角色四视图+分镜", hint: "锁定词→四视图→分镜图×2→逐镜视频" },
  { key: "koubo", label: "短剧口播流水线", hint: "文案→配音/人物画面→成片→发布检查" },
  { key: "product", label: "产品图批量", hint: "卖点→主图/场景图/细节图→上架检查" },
];

export function NodeLibraryDrawer({
  projectId,
  insertAt,
  selectedCount,
  onInsertPreset,
  onInsertKind,
  onInsertFlow,
  onSaveSelection,
  onClose,
}: {
  projectId: number;
  insertAt: { x: number; y: number };
  selectedCount: number;
  onInsertPreset: (preset: NodePreset) => void;
  onInsertKind: (kind: ProKind) => void;
  onInsertFlow: (template: "manhua" | "fourview" | "koubo" | "product") => void;
  onSaveSelection: (name: string) => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [templateName, setTemplateName] = useState("");
  const [note, setNote] = useState("");
  const templates = useQuery({
    queryKey: ["jj-canvas-templates"],
    queryFn: () => api.jjListCanvasTemplates({}),
  });
  const insertTemplate = useMutation({
    mutationFn: (templateId: number) =>
      api.jjInsertCanvasTemplate({
        templateId,
        projectId,
        x: insertAt.x,
        y: insertAt.y,
      }),
    onSuccess: (res) => {
      setNote(res.message);
      void queryClient.invalidateQueries({ queryKey: ["jj-project", projectId] });
    },
    onError: (e) =>
      setNote(`插入模板失败：${e instanceof Error ? e.message : String(e)}`),
  });
  const deleteTemplate = useMutation({
    mutationFn: (id: number) => api.jjDeleteCanvasTemplate({ id }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["jj-canvas-templates"] });
    },
    onError: (e) =>
      setNote(`删除模板失败：${e instanceof Error ? e.message : String(e)}`),
  });
  const cat = CATEGORIES.find((c) => c.key === category) ?? CATEGORIES[0];
  const presets = NODE_PRESETS.filter(
    (p) =>
      (cat?.kinds.includes(p.kind) ?? true) &&
      fuzzyMatch(query, `${p.label} ${p.hint} ${PRO_KIND_LABEL[p.kind]}`),
  );
  const baseKinds = (cat?.kinds ?? []).filter((k) =>
    fuzzyMatch(query, `${PRO_KIND_LABEL[k]}节点`),
  );
  return (
    <div
      className="fixed inset-0 z-[70] bg-black/40"
      onClick={onClose}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="节点库：搜索节点、拖拽到画布、插入模板"
        className="absolute inset-x-0 bottom-0 flex max-h-[86dvh] flex-col rounded-t-2xl border border-[var(--border)] bg-[var(--surface)] shadow-2xl sm:inset-x-auto sm:bottom-0 sm:left-0 sm:top-0 sm:max-h-none sm:w-80 sm:rounded-none sm:border-y-0 sm:border-l-0"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-[var(--border)] px-4 py-3">
          <h2 className="min-w-0 flex-1 text-sm font-semibold text-[var(--text)]">
            节点库
          </h2>
          <span className="text-xs text-[var(--dim)]">点一下插入，或拖到画布上</span>
          <button
            type="button"
            aria-label="关闭节点库"
            onClick={onClose}
            className="min-h-9 rounded-[var(--radius)] px-2.5 py-1.5 text-sm text-[var(--dim)] hover:bg-[var(--surface-alt)]"
          >
            ✕
          </button>
        </div>
        <div className="border-b border-[var(--border)] px-4 py-2.5">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索节点（剧本 / 四视图 / 配音…）"
            aria-label="搜索节点库"
            className="w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
          />
          <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="节点分类">
            {CATEGORIES.map((c) => (
              <button
                key={c.key}
                type="button"
                aria-label={`节点分类 ${c.label}`}
                aria-pressed={category === c.key}
                onClick={() => setCategory(c.key)}
                className={`min-h-8 rounded-full border px-3 py-1 text-xs font-medium ${
                  category === c.key
                    ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-text)]"
                    : "border-[var(--border)] text-[var(--text)]"
                }`}
              >
                {c.label}
              </button>
            ))}
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 pb-safe">
          <h3 className="text-xs font-semibold text-[var(--text)]">常用节点</h3>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {presets.map((p) => (
              <button
                key={p.key}
                type="button"
                draggable
                aria-label={`插入${p.label}节点：${p.hint}（也可拖到画布）`}
                onClick={() => onInsertPreset(p)}
                onDragStart={(e) => {
                  e.dataTransfer.setData(
                    "application/x-jiuwei-preset",
                    p.key,
                  );
                  e.dataTransfer.effectAllowed = "copy";
                }}
                className="min-h-14 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-left hover:border-[var(--accent)]"
              >
                <span className="block truncate text-sm font-medium text-[var(--text)]">
                  {p.label}
                </span>
                <span className="mt-0.5 block text-xs leading-4 text-[var(--dim)]">
                  {PRO_KIND_LABEL[p.kind]} · {p.hint}
                </span>
              </button>
            ))}
            {baseKinds.map((k) => (
              <button
                key={`base-${k}`}
                type="button"
                draggable
                aria-label={`插入空白${PRO_KIND_LABEL[k]}节点（也可拖到画布）`}
                onClick={() => onInsertKind(k)}
                onDragStart={(e) => {
                  e.dataTransfer.setData("application/x-jiuwei-kind", k);
                  e.dataTransfer.effectAllowed = "copy";
                }}
                className="min-h-14 rounded-[var(--radius)] border border-dashed border-[var(--border)] px-3 py-2 text-left hover:border-[var(--accent)]"
              >
                <span className="block text-sm font-medium text-[var(--text)]">
                  空白{PRO_KIND_LABEL[k]}节点
                </span>
                <span className="mt-0.5 block text-xs text-[var(--dim)]">从零写起</span>
              </button>
            ))}
          </div>
          {presets.length === 0 && baseKinds.length === 0 ? (
            <p className="mt-2 text-sm text-[var(--dim)]">没有匹配的节点，换个关键词。</p>
          ) : null}

          <h3 className="mt-5 text-xs font-semibold text-[var(--text)]">
            流水线模板（一键插入画布）
          </h3>
          <div className="mt-2 flex flex-col gap-2">
            {BUILTIN_TEMPLATES.map((t) => (
              <button
                key={t.key}
                type="button"
                aria-label={`插入模板 ${t.label}：${t.hint}`}
                onClick={() => onInsertFlow(t.key)}
                className="min-h-12 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-left hover:border-[var(--accent)]"
              >
                <span className="block text-sm font-medium text-[var(--text)]">{t.label}</span>
                <span className="mt-0.5 block text-xs leading-4 text-[var(--dim)]">{t.hint}</span>
              </button>
            ))}
          </div>
          <p className="mt-1.5 text-xs leading-5 text-[var(--dim)]">
            模板只铺骨架连线，不自动生成、不花额度；出图仍先经你审核。
          </p>

          <h3 className="mt-5 text-xs font-semibold text-[var(--text)]">我的模板</h3>
          <div className="mt-2 flex gap-2">
            <input
              value={templateName}
              onChange={(e) => setTemplateName(e.target.value)}
              placeholder="模板名（如：我的分镜组）"
              aria-label="新模板名字"
              maxLength={60}
              className="min-w-0 flex-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
            />
            <button
              type="button"
              aria-label={
                selectedCount > 0
                  ? `把选中的 ${selectedCount} 个节点存为模板`
                  : "先在画布上选中或框选节点，再存为模板"
              }
              disabled={selectedCount === 0 || !templateName.trim()}
              onClick={() => {
                onSaveSelection(templateName.trim());
                setTemplateName("");
              }}
              className="min-h-10 shrink-0 rounded-[var(--radius)] bg-[var(--accent)] px-3 py-2 text-sm font-semibold text-[var(--accent-text)] disabled:opacity-40"
            >
              存选中{selectedCount > 0 ? `（${selectedCount}）` : ""}
            </button>
          </div>
          {selectedCount === 0 ? (
            <p className="mt-1.5 text-xs text-[var(--dim)]">
              先在画布上点选或框选节点，再回来存模板。
            </p>
          ) : null}
          <div className="mt-2 flex flex-col gap-2">
            {(templates.data?.templates ?? []).length === 0 ? (
              <p className="text-sm text-[var(--dim)]">还没有我的模板。</p>
            ) : (
              (templates.data?.templates ?? []).map((t) => (
                <div
                  key={t.id}
                  className="flex items-center gap-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-3 py-2"
                >
                  <button
                    type="button"
                    aria-label={`插入我的模板 ${t.name}（${t.nodeCount} 个节点）`}
                    disabled={insertTemplate.isPending}
                    onClick={() => insertTemplate.mutate(t.id)}
                    className="min-h-10 min-w-0 flex-1 text-left disabled:opacity-40"
                  >
                    <span className="block truncate text-sm font-medium text-[var(--text)]">
                      {t.name}
                    </span>
                    <span className="block text-xs text-[var(--dim)]">
                      {t.nodeCount} 个节点 · 点一下插入画布
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={`删除我的模板 ${t.name}`}
                    disabled={deleteTemplate.isPending}
                    onClick={() => deleteTemplate.mutate(t.id)}
                    className="min-h-9 shrink-0 rounded-[var(--radius)] border border-[var(--border)] px-2.5 py-1.5 text-xs text-[var(--dim)] disabled:opacity-40"
                  >
                    删除
                  </button>
                </div>
              ))
            )}
          </div>
          {note ? (
            <p role="status" className="mt-3 text-xs leading-5 text-[var(--dim)]">
              {note}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
