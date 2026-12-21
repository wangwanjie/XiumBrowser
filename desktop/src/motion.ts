// SPDX-License-Identifier: AGPL-3.0-or-later

import { flushSync } from "react-dom";

/** 旧内核（如较早的 WebKitGTK）没有 View Transitions；按可选方法处理。 */
type TransitionDocument = Document & {
  startViewTransition?: (update: () => void) => ViewTransitionLike | undefined;
};

type ViewTransitionLike = {
  finished?: Promise<unknown>;
  ready?: Promise<unknown>;
  updateCallbackDone?: Promise<unknown>;
  skipTransition?: () => void;
};

/** 过渡的上限：正常 240ms 左右结束；超过这个时间还没结束（窗口被遮挡、渲染被挂起等）就直接跳过，
 *  免得页面长时间停在过渡的截图层上——那期间主内容区被当作一张图绘制，里面的东西都会被裁在主区里。 */
const TRANSITION_CAP_MS = 1200;

/**
 * 过渡期间挂在 <html> 上的类名；motion.css 只在它存在时给 .main 设 view-transition-name。
 *
 * view-transition-name 会让元素形成独立的层叠上下文：若常驻在 .main 上，
 * 主内容区里打开的对话框（.scrim，position: fixed）无论 z-index 多高都只能叠在 .main 内部，
 * 侧栏会盖住对话框左侧。所以只在过渡的那一小段时间里挂上它。
 */
export const VIEW_TRANSITION_CLASS = "xb-view-transition";

/**
 * 用 View Transitions 包住一次状态更新：浏览器先截下旧画面，
 * 回调里同步提交 React 更新，再由 motion.css 中的 ::view-transition-* 规则交叉过渡。
 *
 * 不支持该 API 或用户开启了"减少动态效果"时，直接执行更新，行为与原来一致。
 */
/** 尚未结束的过渡数。 */
let activeTransitions = 0;

export function withViewTransition(update: () => void): void {
  const doc = document as TransitionDocument;
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  // 窗口不可见时浏览器不出帧，过渡会一直挂着；直接更新。
  if (typeof doc.startViewTransition !== "function" || reduced || document.hidden) {
    update();
    return;
  }
  const root = document.documentElement;
  // 截旧画面之前挂上类名，让 .main 作为一个整体参与过渡。
  // 连续快速切换时上一次过渡会被打断并 resolve finished；用计数保证只有最后一次结束才摘类名。
  activeTransitions += 1;
  root.classList.add(VIEW_TRANSITION_CLASS);
  let cleared = false;
  const clear = () => {
    if (cleared) {
      return;
    }
    cleared = true;
    activeTransitions = Math.max(0, activeTransitions - 1);
    if (activeTransitions === 0) {
      root.classList.remove(VIEW_TRANSITION_CLASS);
    }
  };
  let transition: ViewTransitionLike | undefined;
  try {
    transition = doc.startViewTransition(() => {
      // 必须同步提交，浏览器才能在回调返回后截到新画面。
      flushSync(update);
    });
  } catch {
    clear();
    update();
    return;
  }
  // 被跳过（超时、连续切换）时 ready / updateCallbackDone 会以 AbortError 拒绝；这是预期情况，
  // 接住它们，免得控制台出现未处理的 Promise 拒绝。
  transition?.ready?.catch(() => {});
  transition?.updateCallbackDone?.catch(() => {});
  if (transition?.finished) {
    // 过渡结束（含被下一次切换打断、被跳过）后摘掉类名，恢复正常的层叠关系。
    const started = transition;
    const cap = window.setTimeout(() => {
      started.skipTransition?.();
      clear();
    }, TRANSITION_CAP_MS);
    const done = () => {
      window.clearTimeout(cap);
      clear();
    };
    started.finished!.then(done, done);
  } else {
    clear();
  }
}
