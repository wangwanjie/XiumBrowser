// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { isComposing, useInitialFocus, useOverlayLayer } from "../../workspace/overlay";
import { Icon, type IconName } from "../Icon";

/** 锚定在触发按钮上的浮层（菜单、批量「更多操作」、视图选项）。
 *
 *  挂到 body 上、用固定坐标定位，浮在滚动容器之外（docs/27a：菜单浮在滚动容器外）。
 *  按阅读方向对齐末端，空间不足时向上翻。Esc 逐层关闭、点外部关闭、
 *  关闭后焦点回到触发按钮（overlay.ts）。从触发点淡入并纵向 4→0，减弱动效时零位移。 */
export function Popover({
  anchor,
  open,
  onClose,
  children,
  className,
  role,
  label,
  initialFocus,
}: {
  anchor: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  role?: "menu" | "dialog";
  label?: string;
  /** 打开时聚焦的选择器；缺省为首个可聚焦元素。 */
  initialFocus?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; up: boolean } | null>(null);
  useOverlayLayer(open, onClose, { element: () => ref.current });
  useInitialFocus(open && pos !== null, ref, initialFocus);

  // 先按锚点定位，再按自身尺寸修正：超出底部则翻到锚点上方，超出两侧则夹回窗口内。
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const place = () => {
      const a = anchor.current?.getBoundingClientRect();
      const self = ref.current?.getBoundingClientRect();
      if (!a) {
        return;
      }
      const w = self?.width ?? 240;
      const h = self?.height ?? 200;
      const rtl = document.documentElement.dir === "rtl";
      // 末端对齐：LTR 右沿对齐锚点右沿，RTL 左沿对齐锚点左沿
      let left = rtl ? a.left : a.right - w;
      left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
      const below = a.bottom + 4;
      const up = below + h > window.innerHeight - 8 && a.top - 4 - h >= 8;
      const top = up ? a.top - 4 - h : Math.min(below, Math.max(8, window.innerHeight - h - 8));
      setPos((p) => (p && p.top === top && p.left === left && p.up === up ? p : { top, left, up }));
    };
    place();
    // 首帧以估算尺寸定位后，用真实尺寸再算一次
    const raf = requestAnimationFrame(place);
    window.addEventListener("resize", place);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", place);
    };
  }, [open, anchor]);

  // 点外部关闭。Select、日期选择的列表也挂在 body 上，点它们不算外部。
  useLayoutEffect(() => {
    if (!open) {
      return;
    }
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || anchor.current?.contains(t)) {
        return;
      }
      if (t instanceof Element && t.closest(".selectPop, .datePop")) {
        return;
      }
      onClose();
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [open, onClose, anchor]);

  if (!open) {
    return null;
  }
  return createPortal(
    <div
      ref={ref}
      className={`pop${pos?.up ? " up" : ""}${className ? ` ${className}` : ""}`}
      role={role}
      aria-label={label}
      style={{ top: pos?.top ?? -9999, left: pos?.left ?? -9999, visibility: pos ? "visible" : "hidden" }}
    >
      {children}
    </div>,
    document.body,
  );
}

export interface MenuItem {
  key: string;
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  danger?: boolean;
  /** 禁用原因或补充说明。 */
  title?: string;
  icon?: IconName;
  /** 与上一项之间画分组线。 */
  groupStart?: boolean;
}

/** 文字或图标触发的菜单按钮（aria-haspopup=menu）。方向键在菜单项间移动，
 *  Home/End 到首尾，Enter/Space 执行；执行前先关菜单，焦点回到按钮，再执行动作——
 *  动作若打开对话框，对话框关闭后焦点仍回到这个按钮。 */
export function MenuButton({
  label,
  items,
  className,
  children,
  disabled,
  title,
  iconOnly,
}: {
  /** 可访问名；无 children 时也作为按钮文字。 */
  label: string;
  /** children 只有图标：用 label 作可访问名与悬浮说明。 */
  iconOnly?: boolean;
  items: MenuItem[];
  className?: string;
  children?: ReactNode;
  disabled?: boolean;
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const close = () => setOpen(false);
  const run = (item: MenuItem) => {
    setOpen(false);
    // 下一帧执行：先让菜单卸载、焦点归还，再打开可能的对话框
    requestAnimationFrame(() => item.onSelect());
  };
  const move = (e: React.KeyboardEvent) => {
    if (isComposing(e)) {
      return;
    }
    const nodes = [...(list.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];
    const at = nodes.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (e.key === "ArrowDown") {
      next = at < 0 ? 0 : (at + 1) % nodes.length;
    } else if (e.key === "ArrowUp") {
      next = at <= 0 ? nodes.length - 1 : at - 1;
    } else if (e.key === "Home") {
      next = 0;
    } else if (e.key === "End") {
      next = nodes.length - 1;
    } else if (e.key === "Tab") {
      // 菜单不是对话框：Tab 关闭并继续正常的焦点顺序
      setOpen(false);
      return;
    }
    if (next >= 0 && nodes[next]) {
      e.preventDefault();
      nodes[next].focus();
    }
  };
  return (
    <>
      <button
        ref={button}
        type="button"
        className={className}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={children && !iconOnly ? undefined : label}
        title={title ?? (children && !iconOnly ? undefined : label)}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {children ?? label}
      </button>
      <Popover anchor={button} open={open} onClose={close} role="menu" label={label} className="menu" initialFocus='[role="menuitem"]:not(:disabled)'>
        <div ref={list} onKeyDown={move}>
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              className={`menuItem${item.danger ? " danger" : ""}${item.groupStart ? " groupStart" : ""}`}
              disabled={item.disabled}
              title={item.title}
              onClick={() => run(item)}
            >
              {item.icon && <Icon name={item.icon} size={15} />}
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      </Popover>
    </>
  );
}
