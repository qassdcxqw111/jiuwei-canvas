/* 对话体验优化（2026-12-31 使用者反馈「不想每次进来就看见这个」）：
   历史对话里有一条助手回复的「可用技能，回复编号…」菜单长文，
   首页对话区默认整段展开、每次进空间都刷屏，且 ** 加粗符号原样
   露出（消息一直按纯文本渲染）。本模块提供三件东西，首页
   九尾Agent 与画布对话面板共用：
   ① ChatMarkdown：轻量自写 Markdown 渲染（加粗/斜体/删除线/
      行内代码/代码块/标题/列表/引用/表格/链接），全部拼 React
      节点、文本走文本节点自动转义，不用 dangerouslySetInnerHTML，
      消息里的原始 HTML/脚本只会当文字显示；链接只放行
      http/https/mailto，其余按原文显示。不引新依赖。
   ② ChatMessageView：消息气泡；认出技能菜单长消息时默认折叠成
      一行小卡，点开才看原文（历史一条不删，只是显示层折叠）。
   ③ QuickActionChips：七个常用功能改成紧凑芯片，点选把对应
      指令填进输入框（不自动发送、不花额度），不用再回复编号。
   另有 localStorage 偏好读写：面板开关、上次选的技能与快捷
   功能都记住，下次进来保持上次状态；首次进来默认收起。 */

import { Fragment, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

/* ---------- localStorage 偏好（读不到/被禁时静默回落默认值） ---------- */

export function readChatPref<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw == null) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function writeChatPref(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 存储不可用时不报错，状态只在本次会话内保持 */
  }
}

/* ---------- 轻量 Markdown 渲染 ---------- */

function inlineNodes(text: string, keyBase: string): ReactNode[] {
  /* 正则必须每次调用新建：加粗/斜体内部递归解析会共用全局
     lastIndex，互相干扰导致死循环（探针实测卡死后修）。 */
  const re =
    /(`[^`\n]+`)|(\*\*[\s\S]+?\*\*)|(~~[\s\S]+?~~)|(\*[^*\n]+?\*)|(\[[^\]\n]+\]\([^)\s]+\))/g;
  const parts: ReactNode[] = [];
  let last = 0;
  let k = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    if (m.index > last) parts.push(text.slice(last, m.index));
    const tok = m[0];
    const key = `${keyBase}-${k++}`;
    if (tok.startsWith("`")) {
      parts.push(
        <code
          key={key}
          className="rounded bg-black/20 px-1 py-px font-mono text-[0.85em]"
        >
          {tok.slice(1, -1)}
        </code>,
      );
    } else if (tok.startsWith("**")) {
      parts.push(
        <strong key={key} className="font-semibold">
          {inlineNodes(tok.slice(2, -2), key)}
        </strong>,
      );
    } else if (tok.startsWith("~~")) {
      parts.push(<del key={key}>{inlineNodes(tok.slice(2, -2), key)}</del>);
    } else if (tok.startsWith("*")) {
      parts.push(<em key={key}>{inlineNodes(tok.slice(1, -1), key)}</em>);
    } else {
      const linkM = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(tok);
      const href = linkM?.[2] ?? "";
      if (linkM && /^(https?:\/\/|mailto:)/i.test(href)) {
        parts.push(
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            {inlineNodes(linkM[1] ?? "", key)}
          </a>,
        );
      } else {
        /* 非 http/https/mailto 的链接（如 javascript:）不做成链接，
           原文当文字显示。 */
        parts.push(tok);
      }
    }
    last = m.index + tok.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

const LIST_ITEM_RE = /^\s*([-*+]|\d+[.)])\s+(.*)$/;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;

function isBlockStart(line: string): boolean {
  return (
    line.startsWith("```") ||
    HEADING_RE.test(line) ||
    /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line) ||
    line.trimStart().startsWith(">") ||
    LIST_ITEM_RE.test(line) ||
    line.trimStart().startsWith("|")
  );
}

export function ChatMarkdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  const push = (node: ReactNode) =>
    blocks.push(<Fragment key={key++}>{node}</Fragment>);

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      i++;
      continue;
    }

    if (line.trimStart().startsWith("```")) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").trimStart().startsWith("```")) {
        buf.push(lines[i] ?? "");
        i++;
      }
      i++;
      push(
        <pre className="overflow-x-auto rounded-md bg-black/25 p-2 font-mono text-xs leading-5">
          {buf.join("\n")}
        </pre>,
      );
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = (heading[1] ?? "#").length;
      const cls =
        level === 1
          ? "text-base font-bold leading-6"
          : level === 2
            ? "text-[15px] font-bold leading-6"
            : "text-sm font-semibold leading-6";
      push(<div className={cls}>{inlineNodes(heading[2] ?? "", `h${key}`)}</div>);
      i++;
      continue;
    }

    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      push(<hr className="border-current opacity-25" />);
      i++;
      continue;
    }

    if (line.trimStart().startsWith(">")) {
      const buf: string[] = [];
      while (i < lines.length && (lines[i] ?? "").trimStart().startsWith(">")) {
        buf.push((lines[i] ?? "").trimStart().replace(/^>\s?/, ""));
        i++;
      }
      push(
        <blockquote className="border-l-2 border-current pl-2.5 opacity-90">
          {buf.map((b, bi) => (
            <div key={bi}>{inlineNodes(b, `bq${key}-${bi}`)}</div>
          ))}
        </blockquote>,
      );
      continue;
    }

    /* 表格：| 列 | 列 | 后跟 |---|---| 分隔行才算表，否则按段落。 */
    const nextLine = lines[i + 1] ?? "";
    if (
      line.trimStart().startsWith("|") &&
      /^\s*\|?[\s:|-]+\|?\s*$/.test(nextLine) &&
      nextLine.includes("-")
    ) {
      const splitRow = (r: string) =>
        r
          .trim()
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((c) => c.trim());
      const head = splitRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? "").trimStart().startsWith("|")) {
        rows.push(splitRow(lines[i] ?? ""));
        i++;
      }
      push(
        <div className="overflow-x-auto">
          <table className="border-collapse text-left text-[13px] leading-5">
            <thead>
              <tr>
                {head.map((c, ci) => (
                  <th
                    key={ci}
                    className="border border-current/30 px-2 py-1 font-semibold"
                  >
                    {inlineNodes(c, `th${key}-${ci}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {r.map((c, ci) => (
                    <td key={ci} className="border border-current/30 px-2 py-1">
                      {inlineNodes(c, `td${key}-${ri}-${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    if (LIST_ITEM_RE.test(line)) {
      const first = LIST_ITEM_RE.exec(line);
      const ordered = /^\d/.test(first?.[1] ?? "");
      const startNum = ordered ? parseInt(first?.[1] ?? "1", 10) : 1;
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i] ?? "";
        const itemM = LIST_ITEM_RE.exec(cur);
        if (itemM && /^\d/.test(itemM[1] ?? "") === ordered) {
          items.push(itemM[2] ?? "");
          i++;
        } else if (
          items.length > 0 &&
          cur.trim() !== "" &&
          /^\s{2,}\S/.test(cur) &&
          !isBlockStart(cur.trimStart())
        ) {
          /* 缩进的续行并进上一项，不另起一段。 */
          items[items.length - 1] =
            `${items[items.length - 1] ?? ""}\n${cur.trim()}`;
          i++;
        } else {
          break;
        }
      }
      const ListTag = ordered ? "ol" : "ul";
      push(
        <ListTag
          start={ordered && startNum !== 1 ? startNum : undefined}
          className={`space-y-1 pl-5 ${ordered ? "list-decimal" : "list-disc"}`}
        >
          {items.map((it, ii) => (
            <li key={ii}>
              {it.split("\n").map((seg, si) => (
                <Fragment key={si}>
                  {si > 0 ? <br /> : null}
                  {inlineNodes(seg, `li${key}-${ii}-${si}`)}
                </Fragment>
              ))}
            </li>
          ))}
        </ListTag>,
      );
      continue;
    }

    const buf: string[] = [line];
    i++;
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() !== "" &&
      !isBlockStart(lines[i] ?? "")
    ) {
      buf.push(lines[i] ?? "");
      i++;
    }
    push(
      <div>
        {buf.map((seg, si) => (
          <Fragment key={si}>
            {si > 0 ? <br /> : null}
            {inlineNodes(seg, `p${key}-${si}`)}
          </Fragment>
        ))}
      </div>,
    );
  }

  return <div className="space-y-2 break-words">{blocks}</div>;
}

/* ---------- 技能菜单长消息折叠 ---------- */

const SKILL_MENU_ITEMS = [
  "全自动长视频",
  "分镜脚本",
  "文生图提示词",
  "图生视频提示词",
  "角色设定",
  "剧情扩写",
  "提示词优化",
];

/* 认出那串「可用技能，回复编号…」菜单：要么带原句式，要么七项
   命中五项以上且是编号列表。只折叠显示，原文与历史记录不动。 */
export function isSkillMenuMessage(text: string): boolean {
  const t = text.trim();
  if (t.includes("可用技能") && t.includes("回复编号")) return true;
  const hits = SKILL_MENU_ITEMS.filter((name) => t.includes(name)).length;
  return hits >= 5 && /^\s*1[.、)]/m.test(t);
}

export function ChatMessageView({
  role,
  text,
  children,
}: {
  role: "user" | "assistant";
  text: string;
  /* 附件等跟在正文后面的内容（JjChatAttView）。 */
  children?: ReactNode;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const isMenu = role === "assistant" && text !== "" && isSkillMenuMessage(text);
  return (
    <div className={role === "user" ? "text-right" : "text-left"}>
      <div
        className={`inline-block max-w-[85%] rounded-[var(--radius)] px-3 py-2 text-left text-sm leading-6 ${
          role === "user"
            ? "bg-[var(--accent)] text-[#10222a]"
            : "bg-[var(--surface-alt)] text-[var(--text)]"
        }`}
      >
        {isMenu && !menuOpen ? (
          <button
            type="button"
            aria-expanded={false}
            aria-label="技能菜单（已收起），点开看原文"
            onClick={() => setMenuOpen(true)}
            className="flex items-center gap-2 text-left text-sm text-[var(--dim)]"
          >
            <span>技能菜单（已收起）</span>
            <span aria-hidden="true" className="text-xs">
              点开看原文 ▸
            </span>
          </button>
        ) : (
          <>
            {text ? <ChatMarkdown text={text} /> : null}
            {isMenu ? (
              <button
                type="button"
                aria-expanded={true}
                aria-label="收起技能菜单"
                onClick={() => setMenuOpen(false)}
                className="mt-1.5 text-xs text-[var(--dim)] underline-offset-2 hover:underline"
              >
                收起技能菜单 ▾
              </button>
            ) : null}
          </>
        )}
        {children}
      </div>
    </div>
  );
}

/* ---------- 快捷功能芯片（替代回复编号选技能） ---------- */

export type QuickAction = {
  id: string;
  label: string;
  hint: string;
  /* 点选后填进输入框的指令开头，使用者补上内容再发送。 */
  template: string;
};

export const QUICK_ACTIONS: readonly QuickAction[] = [
  {
    id: "auto-video",
    label: "全自动长视频",
    hint: "发一句题材，自动出风格、场景、时长选项和完整分镜",
    template: "全自动长视频：题材是",
  },
  {
    id: "storyboard",
    label: "分镜脚本",
    hint: "按时长拆镜头，含景别、运镜、动作与对白",
    template: "帮我写分镜脚本：总时长约60秒，内容是",
  },
  {
    id: "text-to-image",
    label: "文生图提示词",
    hint: "生成可直接用于出图的画面提示词",
    template: "帮我写文生图提示词：画面是",
  },
  {
    id: "image-to-video",
    label: "图生视频提示词",
    hint: "根据图片或画面描述生成动态视频提示词",
    template: "帮我写图生视频提示词：画面是",
  },
  {
    id: "character",
    label: "角色设定",
    hint: "人物外貌、服装、性格及跨镜头一致性描述",
    template: "帮我做角色设定：角色是",
  },
  {
    id: "story-expand",
    label: "剧情扩写",
    hint: "完善故事梗概、冲突、反转与台词",
    template: "帮我扩写剧情：梗概是",
  },
  {
    id: "prompt-polish",
    label: "提示词优化",
    hint: "修改已有提示词，提升画面质感和稳定性",
    template: "帮我优化这条提示词：",
  },
];

export function QuickActionChips({
  pickedId,
  onPick,
}: {
  /* 上次点选的快捷功能 id（高亮显示，localStorage 记住）。 */
  pickedId: string;
  onPick: (action: QuickAction) => void;
}) {
  return (
    <div
      role="group"
      aria-label="快捷功能：点选把指令填进输入框，补上内容再发送"
      className="flex flex-wrap gap-1.5"
    >
      {QUICK_ACTIONS.map((a) => {
        const on = a.id === pickedId;
        return (
          <button
            key={a.id}
            type="button"
            aria-pressed={on}
            aria-label={`快捷功能 ${a.label}：${a.hint}（点选填入输入框）`}
            title={a.hint}
            onClick={() => onPick(a)}
            className={`rounded-full border px-2.5 py-1 text-xs leading-5 ${
              on
                ? "border-[var(--accent)] bg-[var(--accent)] font-semibold text-[#10222a]"
                : "border-[var(--border)] bg-[var(--bg)] text-[var(--text)]"
            }`}
          >
            {a.label}
          </button>
        );
      })}
    </div>
  );
}

/* ---------- 多会话：历史抽屉（2027-01-01） ----------
   首页与画布面板共用。列表只拉标题/计数/预览，点开才拉消息；
   新建是本地空白（第一条消息才落库），不产生空白历史。 */
export type ChatConvItem = {
  id: number;
  title: string;
  pinned: boolean;
  messageCount: number;
  preview: string;
  model: string;
  extModel: string;
  skillIds: number[];
  searchEnabled: boolean;
  hasSummary: boolean;
  updatedAt: string;
};

export function downloadChatMarkdown(
  title: string,
  messages: { role: string; text: string; createdAt?: string }[],
) {
  const md =
    `# ${title || "对话"}\n\n` +
    messages
      .map(
        (m) =>
          `## ${m.role === "user" ? "我" : "Muse"}${m.createdAt ? ` · ${new Date(m.createdAt).toLocaleString()}` : ""}\n\n${m.text}\n`,
      )
      .join("\n");
  const url = URL.createObjectURL(
    new Blob([md], { type: "text/markdown;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = `${(title || "对话").replace(/[\\/:*?"<>|]/g, "_")}.md`;
  a.click();
  URL.revokeObjectURL(url);
}

function convGroupLabel(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86400000);
  if (diff <= 0) return "今天";
  if (diff === 1) return "昨天";
  return "更早";
}

export function ConversationDrawer({
  scope,
  open,
  currentId,
  onClose,
  onSelect,
  onNew,
}: {
  scope: "canvas" | "portal";
  open: boolean;
  currentId: number | null;
  onClose: () => void;
  onSelect: (conv: ChatConvItem) => void;
  onNew: () => void;
}) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const list = useQuery({
    queryKey: ["jj-chat-conversations", scope, query],
    queryFn: () => api.jjChatConversations({ scope, query }),
    enabled: open,
  });
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["jj-chat-conversations"] });
    void queryClient.invalidateQueries({ queryKey: ["jj-chat"] });
  };
  const rename = useMutation({
    mutationFn: (v: { id: number; title: string }) =>
      api.jjChatRenameConversation({ scope, conversationId: v.id, title: v.title }),
    onSuccess: () => { setRenamingId(null); invalidate(); },
  });
  const pin = useMutation({
    mutationFn: (v: { id: number; pinned: boolean }) =>
      api.jjChatPinConversation({ scope, conversationId: v.id, pinned: v.pinned }),
    onSuccess: invalidate,
  });
  const del = useMutation({
    mutationFn: (id: number) =>
      api.jjChatDeleteConversation({ scope, conversationId: id }),
    onSuccess: (_r, id) => {
      setConfirmDeleteId(null);
      invalidate();
      if (id === currentId) onNew();
    },
  });
  const exportConv = async (conv: ChatConvItem) => {
    const r = await api.jjChatList({ scope, conversationId: conv.id });
    downloadChatMarkdown(conv.title, r.messages);
  };
  if (!open) return null;
  const convs = (list.data?.conversations ?? []) as ChatConvItem[];
  const groups: { label: string; items: ChatConvItem[] }[] = [];
  for (const c of convs) {
    const label = c.pinned ? "置顶" : convGroupLabel(c.updatedAt);
    const g = groups.find((x) => x.label === label);
    if (g) g.items.push(c);
    else groups.push({ label, items: [c] });
  }
  const order = ["置顶", "今天", "昨天", "更早"];
  groups.sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label));
  return (
    <div
      role="dialog"
      aria-label="对话历史"
      className="absolute inset-y-0 left-0 z-30 flex w-[min(320px,88%)] flex-col border-r border-[var(--border)] bg-[var(--surface)] shadow-xl"
    >
      <div className="flex items-center gap-2 border-b border-[var(--border)] px-3 py-2.5">
        <span className="text-sm font-semibold text-[var(--text)]">对话历史</span>
        <button
          type="button"
          aria-label="新建对话"
          onClick={() => { onNew(); onClose(); }}
          className="ml-auto rounded-[var(--radius)] bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-[#10222a]"
        >
          ＋ 新建对话
        </button>
        <button type="button" aria-label="关闭对话历史" onClick={onClose} className="px-1.5 text-[var(--dim)]">✕</button>
      </div>
      <div className="border-b border-[var(--border)] px-3 py-2">
        <input
          {...FIELDS.jjChatConversations.query}
          aria-label="搜索对话标题与正文"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索标题或正文…"
          className="w-full rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-sm text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {list.isPending ? (
          <p className="px-2 text-sm text-[var(--dim)]">加载中…</p>
        ) : convs.length === 0 ? (
          <p className="px-2 text-sm leading-6 text-[var(--dim)]">
            {query ? "没搜到对话，换个词试试。" : "还没有历史对话，点「新建对话」开始。"}
          </p>
        ) : (
          groups.map((g) => (
            <div key={g.label} className="mb-2">
              <p className="px-2 py-1 text-xs font-semibold text-[var(--dim)]">{g.label}</p>
              {g.items.map((c) => (
                <div
                  key={c.id}
                  className={`rounded-[var(--radius)] px-2 py-2 ${c.id === currentId ? "bg-[var(--bg)] outline outline-1 outline-[var(--accent)]" : ""}`}
                >
                  {renamingId === c.id ? (
                    <div className="flex gap-1.5">
                      <input
                        {...FIELDS.jjChatRenameConversation.title}
                        aria-label="重命名对话"
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        className="min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-sm text-[var(--text)] outline-none"
                      />
                      <button type="button" aria-label="保存对话名" disabled={!renameDraft.trim()}
                        onClick={() => rename.mutate({ id: c.id, title: renameDraft.trim() })}
                        className="shrink-0 rounded bg-[var(--accent)] px-2 py-1 text-xs font-semibold text-[#10222a] disabled:opacity-40">保存</button>
                      <button type="button" aria-label="取消重命名" onClick={() => setRenamingId(null)}
                        className="shrink-0 px-1 text-xs text-[var(--dim)]">取消</button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      aria-label={`打开对话 ${c.title || "未命名对话"}`}
                      onClick={() => { onSelect(c); onClose(); }}
                      className="block w-full text-left"
                    >
                      <span className="block truncate text-sm font-medium text-[var(--text)]">
                        {c.pinned ? "📌 " : ""}{c.title || "未命名对话"}
                      </span>
                      <span className="mt-0.5 block truncate text-xs text-[var(--dim)]">
                        {new Date(c.updatedAt).toLocaleString()} · {c.messageCount} 条{c.hasSummary ? " · 已摘要压缩" : ""}
                      </span>
                      {c.preview ? (
                        <span className="mt-0.5 block truncate text-xs text-[var(--dim)]">{c.preview}</span>
                      ) : null}
                    </button>
                  )}
                  {confirmDeleteId === c.id ? (
                    <div className="mt-1.5 flex items-center gap-2 text-xs">
                      <span className="text-[var(--text)]">删掉这个对话和全部消息？</span>
                      <button type="button" aria-label="确认删除对话" onClick={() => del.mutate(c.id)}
                        className="rounded bg-red-700 px-2 py-1 font-semibold text-white">确认删除</button>
                      <button type="button" aria-label="取消删除对话" onClick={() => setConfirmDeleteId(null)}
                        className="text-[var(--dim)]">取消</button>
                    </div>
                  ) : (
                    <div className="mt-1 flex gap-2 text-xs text-[var(--dim)]">
                      <button type="button" aria-label={`${c.pinned ? "取消置顶" : "置顶"}对话 ${c.title}`}
                        onClick={() => pin.mutate({ id: c.id, pinned: !c.pinned })}>{c.pinned ? "取消置顶" : "置顶"}</button>
                      <button type="button" aria-label={`重命名对话 ${c.title}`}
                        onClick={() => { setRenamingId(c.id); setRenameDraft(c.title); }}>重命名</button>
                      <button type="button" aria-label={`导出对话 ${c.title} 为 Markdown`}
                        onClick={() => void exportConv(c)}>导出</button>
                      <button type="button" aria-label={`删除对话 ${c.title}`}
                        onClick={() => setConfirmDeleteId(c.id)}>删除</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

/* 消息小操作：复制 / 重新生成 / 编辑重发 / 失败重试。 */
export function ChatMsgActions({
  role,
  text,
  failed,
  onRegenerate,
  onEditResend,
  onRetry,
}: {
  role: "user" | "assistant";
  text: string;
  failed?: boolean;
  onRegenerate?: () => void;
  onEditResend?: () => void;
  onRetry?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* 剪贴板不可用时静默 */ }
  };
  const btn = "rounded px-1.5 py-0.5 text-xs text-[var(--dim)] hover:text-[var(--text)]";
  return (
    <div className="mt-1 flex gap-1">
      <button type="button" aria-label="复制这条消息" onClick={() => void copy()} className={btn}>
        {copied ? "已复制" : "复制"}
      </button>
      {role === "assistant" && onRegenerate ? (
        <button type="button" aria-label="重新生成这条回复" onClick={onRegenerate} className={btn}>重新生成</button>
      ) : null}
      {role === "assistant" && failed && onRetry ? (
        <button type="button" aria-label="重试这条回复" onClick={onRetry} className={btn}>重试</button>
      ) : null}
      {role === "user" && onEditResend ? (
        <button type="button" aria-label="编辑这条消息并重发（会替换它后面的对话）" onClick={onEditResend} className={btn}>编辑重发</button>
      ) : null}
    </div>
  );
}
