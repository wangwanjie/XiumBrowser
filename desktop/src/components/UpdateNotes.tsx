// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import type { ReactElement } from "react";
import type { Inline } from "../workspace/updateNotes";
import { parseNotes } from "../workspace/updateNotes";

function Inlines({ parts }: { parts: Inline[] }) {
  return (
    <>
      {parts.map((p, i) => {
        if (p.bold) {
          return <strong key={i}>{p.text}</strong>;
        }
        if (p.code) {
          return <code key={i}>{p.text}</code>;
        }
        return <span key={i}>{p.text}</span>;
      })}
    </>
  );
}

/** 更新说明：Markdown 先解析成纯文本块再用 React 节点渲染，不注入任何 HTML。 */
export function UpdateNotes({ markdown }: { markdown: string }) {
  const blocks = parseNotes(markdown);
  const out: ReactElement[] = [];
  let items: ReactElement[] = [];
  const flush = (key: number) => {
    if (items.length > 0) {
      out.push(<ul key={`ul${key}`}>{items}</ul>);
      items = [];
    }
  };
  blocks.forEach((b, i) => {
    if (b.kind === "li") {
      items.push(<li key={i}><Inlines parts={b.inline} /></li>);
      return;
    }
    flush(i);
    out.push(b.kind === "h" ? <h4 key={i}><Inlines parts={b.inline} /></h4> : <p key={i}><Inlines parts={b.inline} /></p>);
  });
  flush(blocks.length);
  return <div className="updateNotes">{out}</div>;
}
