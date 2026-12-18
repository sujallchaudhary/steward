/**
 * Steward writes chat replies as plain text for Telegram and WhatsApp: line breaks, "•" bullets,
 * "1)" numbering. Markdown would fold those lines into one paragraph, so turn them into markdown
 * the renderer understands (lists, hard line breaks), leaving fenced code and real markdown alone.
 */
const BULLET = /^\s*[•·▪◦‣∙]\s+/;
const DASH = /^\s*[-*+]\s+/;
const NUMBERED = /^\s*(\d{1,3})[.)]\s+/;

const isListItem = (line: string) => BULLET.test(line) || DASH.test(line) || NUMBERED.test(line);

export function toChatMarkdown(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (/^\s*(```|~~~)/.test(raw)) {
      inFence = !inFence;
      out.push(raw);
      continue;
    }
    if (inFence) {
      out.push(raw);
      continue;
    }
    // "Results: • CGPA 9.37 • Rank 9 • Sem 1: 9.00" written on one line → a list.
    const inline = raw.split(/\s+[•·▪]\s+/);
    if (inline.length >= 3 && !BULLET.test(raw)) {
      const [head, ...items] = inline;
      const prevLine = out.length ? out[out.length - 1]! : "";
      if (prevLine.trim()) out.push("");
      if (head!.trim()) out.push(head!.trim(), "");
      for (const it of items) out.push(`- ${it.trim()}`);
      if (lines[i + 1]?.trim()) out.push("");
      continue;
    }
    if (BULLET.test(raw) && raw.split(/\s+[•·▪]\s+/).length >= 2) {
      const prevLine = out.length ? out[out.length - 1]! : "";
      if (prevLine.trim() && !isListItem(prevLine)) out.push("");
      for (const it of raw.replace(BULLET, "").split(/\s+[•·▪]\s+/)) out.push(`- ${it.trim()}`);
      if (lines[i + 1]?.trim() && !isListItem(lines[i + 1]!)) out.push("");
      continue;
    }
    let line = raw.replace(BULLET, "- ").replace(NUMBERED, (_m, n: string) => `${n}. `);
    const prev = out.length ? out[out.length - 1]! : "";
    const list = isListItem(line);
    const prevList = isListItem(prev);
    // A list needs a blank line before it, and text after a list needs one too (no lazy continuation).
    if (line.trim() && prev.trim() && list !== prevList) out.push("");
    const next = lines[i + 1];
    // Keep the author's line breaks inside a paragraph (markdown hard break: two trailing spaces).
    if (!list && line.trim() && next !== undefined && next.trim() && !isListItem(next) && !/^\s*(```|~~~|#)/.test(next)) line = `${line.trimEnd()}  `;
    out.push(line);
  }
  return out.join("\n");
}
