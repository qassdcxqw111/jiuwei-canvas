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
