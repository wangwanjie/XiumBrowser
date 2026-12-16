// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useLayoutEffect, useRef } from "react";

/** 覆盖层的键盘与焦点规则（docs/27a §6，A07）。
 *
 *  - **Esc 逐层退出**：每个菜单、弹层、检查器、确认框登记为一层，Esc 只关闭最上面
 *    一层。没有登记的旧对话框（`.scrim`）由兜底规则处理：模拟一次点击遮罩，
 *    沿用各对话框自己的「点遮罩关闭」判定（含忙碌时不关）。
 *  - **焦点回到触发项**：打开时记下触发元素，关闭后焦点落在 body 上就还给它；
 *    触发它的行已被虚拟列表卸载时，按行键请列表滚回并聚焦。
 *  - **输入法**：组合输入中的 Enter / Esc 属于输入法，只提交或取消候选字。
 *  - **焦点循环**：模态层内 Tab 不会跑到背后的页面。 */

/** 组合输入中的按键（含 Safari 在 compositionend 之后补发的 229）。 */
export function isComposing(e: KeyboardEvent | { nativeEvent: KeyboardEvent }): boolean {
  const ev = "nativeEvent" in e ? e.nativeEvent : e;
  return ev.isComposing || ev.keyCode === 229;
}

interface Layer {
  seq: number;
  onEscape: () => void;
  element: () => HTMLElement | null;
  modal: boolean;
}

const layers: Layer[] = [];
let seq = 0;
/** 最近一次指针按下或获得焦点、且不在任何覆盖层里的可聚焦元素：打开覆盖层时的「触发项」。 */
let lastTrigger: HTMLElement | null = null;

/** 元素是否位于某个覆盖层内（登记层、旧对话框遮罩、浮层）。 */
function insideOverlay(el: Element): boolean {
  return layers.some((l) => l.element()?.contains(el)) || el.closest(".scrim, .pop, .inspectorScrim, .inspector") !== null;
}
/** 列表登记的回退：触发行被卸载后按键找回。 */
let rowFocus: ((key: string) => boolean) | null = null;
/** 未登记的旧对话框（`.scrim`）出现的先后，用于与登记层比较谁在最上。 */
const scrimSeq = new WeakMap<Element, number>();
let installed = false;

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusableOf(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) {
    return null;
  }
  return target.closest<HTMLElement>(FOCUSABLE);
}

/** 当前最上层：登记层与未登记 `.scrim` 中最后出现的那个。 */
function topmost(): { layer: Layer | null; scrim: HTMLElement | null; element: HTMLElement | null } {
  let best: { layer: Layer | null; scrim: HTMLElement | null; element: HTMLElement | null; seq: number } = {
    layer: null,
    scrim: null,
    element: null,
    seq: -1,
  };
  for (const layer of layers) {
    if (layer.seq > best.seq) {
      best = { layer, scrim: null, element: layer.element(), seq: layer.seq };
    }
  }
  for (const el of document.querySelectorAll<HTMLElement>(".scrim")) {
    // 已登记层自己的遮罩不重复计算
    if (layers.some((l) => l.element()?.contains(el) || el.contains(l.element() ?? null))) {
      continue;
    }
    const s = scrimSeq.get(el) ?? 0;
    if (s > best.seq) {
      best = { layer: null, scrim: el, element: el, seq: s };
    }
  }
  return best;
}

function onKeyDown(e: KeyboardEvent) {
  if (e.defaultPrevented || isComposing(e)) {
    return;
  }
  if (e.key === "Escape") {
    const top = topmost();
    if (top.layer) {
      e.preventDefault();
      top.layer.onEscape();
    } else if (top.scrim) {
      e.preventDefault();
      // 沿用对话框自己的「点遮罩关闭」：target 与 currentTarget 相同才会关闭。
      top.scrim.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    }
    return;
  }
  if (e.key === "Tab") {
    // 模态层内循环焦点；非模态（并排检查器、菜单）不拦截
    const top = topmost();
    const root = top.element;
    const modal = top.layer ? top.layer.modal : top.scrim !== null;
    if (!root || !modal) {
      return;
    }
    const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (items.length === 0) {
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (!active || !root.contains(active)) {
      e.preventDefault();
      first.focus();
    } else if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  }
}

/** 安装一次全局监听：Esc 分层、Tab 循环、触发项记录、旧对话框的出现顺序与焦点归还。 */
export function installOverlayRules(root: HTMLElement = document.body): () => void {
  if (installed) {
    return () => {};
  }
  installed = true;
  const onPointer = (e: PointerEvent) => {
    const el = focusableOf(e.target);
    if (el && !insideOverlay(el)) {
      lastTrigger = el;
    }
  };
  const onFocus = (e: FocusEvent) => {
    const el = focusableOf(e.target);
    if (el && !insideOverlay(el)) {
      lastTrigger = el;
    }
  };
  // 旧对话框：出现时记下顺序与触发项，消失后若焦点丢失则还给触发项。
  const triggers = new WeakMap<Element, { el: HTMLElement | null; row: string | null }>();
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      r.addedNodes.forEach((n) => {
        if (n instanceof HTMLElement) {
          const scrims = n.matches(".scrim") ? [n] : [...n.querySelectorAll<HTMLElement>(".scrim")];
          for (const s of scrims) {
            scrimSeq.set(s, ++seq);
            triggers.set(s, { el: lastTrigger, row: rowKeyOf(lastTrigger) });
          }
        }
      });
      r.removedNodes.forEach((n) => {
        if (n instanceof HTMLElement) {
          const scrims = n.matches(".scrim") ? [n] : [...n.querySelectorAll<HTMLElement>(".scrim")];
          for (const s of scrims) {
            const t = triggers.get(s);
            if (t) {
              restoreFocus(t.el, t.row);
            }
          }
        }
      });
    }
  });
  observer.observe(root, { childList: true, subtree: true });
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("pointerdown", onPointer, true);
  window.addEventListener("focusin", onFocus, true);
  return () => {
    installed = false;
    observer.disconnect();
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("pointerdown", onPointer, true);
    window.removeEventListener("focusin", onFocus, true);
  };
}

function rowKeyOf(el: Element | null): string | null {
  return el?.closest("[data-key]")?.getAttribute("data-key") ?? null;
}

/** 焦点丢失（落在 body 或已卸载的节点上）时还给触发项；触发行被卸载则按键找回。 */
function restoreFocus(trigger: HTMLElement | null, row: string | null) {
  // 等本轮提交完成：被关闭的层此时才真正离开 DOM。
  setTimeout(() => {
    const active = document.activeElement;
    const lost = !active || active === document.body || !active.isConnected;
    if (!lost) {
      return;
    }
    if (trigger && trigger.isConnected) {
      trigger.focus({ preventScroll: false });
      return;
    }
    if (row && rowFocus) {
      rowFocus(row);
    }
  }, 0);
}

/** 列表登记「按键聚焦某行」的回退。返回注销函数。 */
export function registerRowFocus(fn: (key: string) => boolean): () => void {
  rowFocus = fn;
  return () => {
    if (rowFocus === fn) {
      rowFocus = null;
    }
  };
}

/** 登记一层覆盖层。`open` 为假时不登记；关闭（或卸载）后把焦点还给打开时的触发项。 */
export function useOverlayLayer(
  open: boolean,
  onEscape: () => void,
  options: { modal?: boolean; element?: () => HTMLElement | null } = {},
): void {
  const escapeRef = useRef(onEscape);
  escapeRef.current = onEscape;
  const elementRef = useRef(options.element);
  elementRef.current = options.element;
  const modal = options.modal ?? false;
  // 布局阶段登记：同一次提交里打开的层，在下一次按键前已经在栈上。
  useLayoutEffect(() => {
    if (!open) {
      return;
    }
    // 触发项：当前焦点（不在本层里时），否则最近一次层外的指针或焦点目标。
    // 开发模式下 StrictMode 会重放挂载，此时焦点可能已移入本层，需排除。
    const active = document.activeElement;
    const own = elementRef.current?.() ?? null;
    const trigger =
      active instanceof HTMLElement && active !== document.body && !(own && own.contains(active))
        ? active
        : lastTrigger;
    const layer: Layer = {
      seq: ++seq,
      onEscape: () => escapeRef.current(),
      element: () => elementRef.current?.() ?? null,
      modal,
    };
    layers.push(layer);
    const row = rowKeyOf(trigger);
    return () => {
      const i = layers.indexOf(layer);
      if (i >= 0) {
        layers.splice(i, 1);
      }
      restoreFocus(trigger, row);
    };
  }, [open, modal]);
}

/** 打开时把焦点移入容器（首个可聚焦元素，或容器本身）。 */
export function useInitialFocus(open: boolean, ref: React.RefObject<HTMLElement | null>, selector?: string): void {
  useEffect(() => {
    if (!open) {
      return;
    }
    const root = ref.current;
    if (!root) {
      return;
    }
    const target = (selector ? root.querySelector<HTMLElement>(selector) : null) ?? root.querySelector<HTMLElement>(FOCUSABLE) ?? root;
    target.focus({ preventScroll: true });
  }, [open]);
}
