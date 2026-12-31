// Minimal markdown renderer for the research report: headings, paragraphs,
// lists, tables, code blocks, blockquotes, bold / inline code / links.
// Deliberately small — the report only uses these constructs.

import { Fragment, type ReactNode } from "react";

function inline(text: string, keyBase: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    const tok = m[0];
    const key = `${keyBase}-${k++}`;
    if (tok.startsWith("**")) {
      parts.push(
        <strong key={key} className="font-semibold text-[var(--text)]">
          {tok.slice(2, -2)}
        </strong>,
      );
    } else if (tok.startsWith("`")) {
      parts.push(
        <code key={key} className="rounded bg-[var(--code-bg)] px-1 py-0.5 font-mono text-[0.85em] text-[var(--accent)]">
          {tok.slice(1, -1)}
        </code>,
      );
    } else {
      const linkM = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok);
      if (linkM) {
        parts.push(
          <a key={key} href={linkM[2]} target="_blank" rel="noreferrer" className="text-[var(--accent)] underline underline-offset-2">
            {linkM[1]}
          </a>,
        );
      } else {
        parts.push(tok);
      }
    }
    last = m.index + tok.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export function Markdown({ body }: { body: string }) {
  const lines = body.split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  const push = (node: ReactNode) => blocks.push(<Fragment key={key++}>{node}</Fragment>);

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") { i++; continue; }

    if (line.startsWith("```")) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith("```")) { buf.push(lines[i]!); i++; }
      i++;
      push(
        <pre className="my-3 overflow-x-auto rounded-lg bg-[var(--code-bg)] p-3 font-mono text-[12px] leading-relaxed text-[var(--text)]">
          {buf.join("\n")}
        </pre>,
      );
      continue;
    }

    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1]!.length;
      const cls =
        level === 1
          ? "mt-2 mb-3 text-[22px] font-bold leading-snug"
          : level === 2
            ? "mt-7 mb-2.5 border-b border-[var(--border)] pb-1.5 text-[18px] font-bold leading-snug"
            : level === 3
              ? "mt-5 mb-2 text-[16px] font-semibold leading-snug"
              : "mt-4 mb-1.5 text-[15px] font-semibold leading-snug";
      push(<div className={cls}>{inline(h[2]!, `h${key}`)}</div>);
      i++;
      continue;
    }

    if (/^\s*---+\s*$/.test(line) || /^\s*\*\*\*+\s*$/.test(line)) {
      push(<hr className="my-5 border-[var(--border)]" />);
      i++;
      continue;
    }

    if (line.trimStart().startsWith("|")) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trimStart().startsWith("|")) {
        const cells = lines[i]!.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
        rows.push(cells);
        i++;
      }
      const isSep = (r: string[]) => r.every((c) => /^:?-{2,}:?$/.test(c));
      const data = rows.filter((r) => !isSep(r));
      const head = data[0];
      const rest = data.slice(1);
      push(
        <div className="my-3 overflow-x-auto rounded-lg border border-[var(--border)]">
          <table className="w-full min-w-[520px] border-collapse text-left text-[13px] leading-relaxed">
            {head && (
              <thead>
                <tr className="bg-[var(--surface-alt)]">
                  {head.map((c, ci) => (
                    <th key={ci} className="border-b border-[var(--border)] px-2.5 py-2 font-semibold">
                      {inline(c, `th${key}-${ci}`)}
                    </th>
                  ))}
                </tr>
              </thead>
            )}
            <tbody>
              {rest.map((r, ri) => (
                <tr key={ri} className="align-top odd:bg-transparent even:bg-[var(--surface-alt)]/50">
                  {r.map((c, ci) => (
                    <td key={ci} className="border-b border-[var(--border)]/60 px-2.5 py-2 text-[var(--text)]/90">
                      {inline(c, `td${key}-${ri}-${ci}`)}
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

    if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*([-*]|\d+\.)\s+/, ""));
        i++;
      }
      const ListTag = ordered ? "ol" : "ul";
      push(
        <ListTag className={`my-2 space-y-1.5 pl-5 text-[14.5px] leading-relaxed text-[var(--text)]/92 ${ordered ? "list-decimal" : "list-disc"}`}>
          {items.map((it, ii) => (
            <li key={ii}>{inline(it, `li${key}-${ii}`)}</li>
          ))}
        </ListTag>,
      );
      continue;
    }

    if (line.trimStart().startsWith(">")) {
      const buf: string[] = [];
      while (i < lines.length && lines[i]!.trimStart().startsWith(">")) {
        buf.push(lines[i]!.trimStart().replace(/^>\s?/, ""));
        i++;
      }
      push(
        <blockquote className="my-3 border-l-[3px] border-[var(--accent)] pl-3 text-[14.5px] leading-relaxed text-[var(--text)]/85">
          {buf.map((b, bi) => (
            <p key={bi} className="my-1">{inline(b, `bq${key}-${bi}`)}</p>
          ))}
        </blockquote>,
      );
      continue;
    }

    // paragraph: gather until blank line or block start
    const buf: string[] = [line];
    i++;
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !/^(#{1,4})\s/.test(lines[i]!) &&
      !lines[i]!.trimStart().startsWith("|") &&
      !/^\s*([-*]|\d+\.)\s+/.test(lines[i]!) &&
      !lines[i]!.startsWith("```")
    ) {
      buf.push(lines[i]!);
      i++;
    }
    push(
      <p className="my-2 text-[14.5px] leading-[1.75] text-[var(--text)]/92">
        {inline(buf.join(" "), `p${key}`)}
      </p>,
    );
  }
  return <div>{blocks}</div>;
}
