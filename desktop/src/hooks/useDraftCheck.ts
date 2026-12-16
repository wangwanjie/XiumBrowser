// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useRef, useState } from "react";
import {
  createRequestGate,
  currentEntry,
  nextRevision,
  type CheckEntry,
  type RevisionState,
} from "../proxyDiagnostics";

/** 草稿检测的状态（docs/27b §1.4）。
 *
 *  `fingerprint` 由调用方拼出协议、地址、端口、认证、节点内容、检测服务、来源等字段；
 *  它一变，代次 `revision` 就加一，旧结果立即失去显示、预览和保存资格。发起检测时冻结
 *  目标与代次，返回时代次不吻合或已有更新的请求，结果直接丢弃。API 拒绝、超时也经
 *  `onError` 转成一条失败结果，按钮随即恢复可用。 */
export function useDraftCheck<R>(fingerprint: string, onError: (e: unknown) => R) {
  const rev = useRef<RevisionState>({ fp: fingerprint, n: 0 });
  // 渲染期间推进代次：同一指纹重复渲染不会加一，严格模式的双重渲染也一样。
  rev.current = nextRevision(rev.current, fingerprint);
  const revision = rev.current.n;
  const gate = useRef(createRequestGate());
  const [entry, setEntry] = useState<CheckEntry<R> | null>(null);
  const [inflight, setInflight] = useState<number | null>(null);

  /** 发起一次检测。返回被采纳的结果；迟到或被取代时返回 null。 */
  const run = async (intent: "saved" | "draft", request: () => Promise<R>): Promise<R | null> => {
    const ticket = gate.current.begin(revision);
    setInflight(revision);
    let result: R;
    try {
      result = await request();
    } catch (e) {
      result = onError(e);
    }
    // 返回时按最新代次核对，而不是发起时闭包里的值。
    const live = gate.current.accepts(ticket, rev.current.n);
    if (live) {
      setEntry({ result, revision: ticket.revision, intent, at: Date.now() });
    }
    if (gate.current.isLatest(ticket)) {
      setInflight(null);
    }
    return live ? result : null;
  };

  return {
    revision,
    /** 只在代次吻合时有值。 */
    entry: currentEntry(entry, revision),
    /** 当前这版草稿正在检测；旧版本的在途请求不挡住新的检测。 */
    checking: inflight === revision,
    run,
  };
}
