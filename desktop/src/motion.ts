// SPDX-License-Identifier: AGPL-3.0-or-later

import { flushSync } from "react-dom";

/** 旧内核（如较早的 WebKitGTK）没有 View Transitions；按可选方法处理。 */
type TransitionDocument = Document & {
  startViewTransition?: (update: () => void) => unknown;
};

/**
 * 用 View Transitions 包住一次状态更新：浏览器先截下旧画面，
 * 回调里同步提交 React 更新，再由 motion.css 中的 ::view-transition-* 规则交叉过渡。
 *
 * 不支持该 API 或用户开启了"减少动态效果"时，直接执行更新，行为与原来一致。
 */
export function withViewTransition(update: () => void): void {
  const doc = document as TransitionDocument;
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  if (typeof doc.startViewTransition !== "function" || reduced) {
    update();
    return;
  }
  doc.startViewTransition(() => {
    // 必须同步提交，浏览器才能在回调返回后截到新画面。
    flushSync(update);
  });
}
