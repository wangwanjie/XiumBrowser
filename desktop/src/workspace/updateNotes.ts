// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 更新说明（GitHub release 正文，Markdown）转成可安全渲染的块。
 *
 *  只产出纯文本片段，由界面用 React 节点渲染，绝不把 HTML 塞进页面：
 *  正文来自网络，哪怕仓库被改动，也只能显示文字。支持标题、列表、段落，
 *  行内只认 **粗体** 与 `代码`；链接只保留文字；HTML 标签与注释一律丢弃。 */

export type Inline = { text: string; bold?: boolean; code?: boolean };
export type Block =
  | { kind: "h"; inline: Inline[] }
  | { kind: "li"; inline: Inline[] }
  | { kind: "p"; inline: Inline[] };

/** 正文过长时截断，避免一个异常大的 release 说明撑坏对话框。 */
export const NOTES_LIMIT = 8000;

export function parseInline(line: string): Inline[] {
  // 链接 [文字](url) 与图片 ![alt](url) 只留文字
  const flat = line.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
  const out: Inline[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(flat)) !== null) {
    if (m.index > last) {
      out.push({ text: flat.slice(last, m.index) });
    }
    const tok = m[0];
    if (tok.startsWith("**")) {
      out.push({ text: tok.slice(2, -2), bold: true });
    } else {
      out.push({ text: tok.slice(1, -1), code: true });
    }
    last = m.index + tok.length;
  }
  if (last < flat.length) {
    out.push({ text: flat.slice(last) });
  }
  return out;
}

export function parseNotes(markdown: string | null | undefined): Block[] {
  if (!markdown) {
    return [];
  }
  const cleaned = markdown
    .slice(0, NOTES_LIMIT)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^>\n]+>/g, "")
    .replace(/\r\n?/g, "\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length > 0) {
      blocks.push({ kind: "p", inline: parseInline(para.join(" ")) });
      para = [];
    }
  };
  for (const raw of cleaned.split("\n")) {
    const line = raw.trim();
    if (line === "") {
      flush();
      continue;
    }
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) {
      flush();
      blocks.push({ kind: "h", inline: parseInline(h[1]) });
      continue;
    }
    const li = /^[-*+]\s+(.*)$/.exec(line) ?? /^\d+[.)]\s+(.*)$/.exec(line);
    if (li) {
      flush();
      blocks.push({ kind: "li", inline: parseInline(li[1]) });
      continue;
    }
    para.push(line);
  }
  flush();
  return blocks;
}
