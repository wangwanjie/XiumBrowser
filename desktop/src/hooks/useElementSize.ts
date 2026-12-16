// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** 窗口内部宽度（CSS px，随缩放变化）。导航宽度按它决定（workspace/layout.ts）。 */
export function useWindowWidth(): number {
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const on = () => setWidth(window.innerWidth);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return width;
}

/** 元素的内容宽高（ResizeObserver）。列预算按表格容器的实际宽度计算，
 *  而不是窗口宽度：导航折叠与检查器并排都会改变它。隐藏时保留上一次的值。
 *
 *  元素可能晚于组件首帧才出现（启动时先显示启动屏），所以每次提交后核对
 *  ref 指向的元素，换了元素就重新观察。 */
export function useElementSize(ref: RefObject<HTMLElement | null>): { width: number; height: number } {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const observed = useRef<{ el: HTMLElement; ro: ResizeObserver } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (observed.current?.el === el) {
      return;
    }
    observed.current?.ro.disconnect();
    observed.current = null;
    if (!el) {
      return;
    }
    const read = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      // 隐藏（display:none）时读到 0：保留旧值，回到可见时再更新
      if (width === 0 && height === 0) {
        return;
      }
      setSize((s) => (s.width === width && s.height === height ? s : { width, height }));
    };
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    observed.current = { el, ro };
  });
  useEffect(() => {
    return () => {
      observed.current?.ro.disconnect();
      observed.current = null;
    };
  }, []);
  return size;
}
