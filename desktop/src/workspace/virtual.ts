// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 环境表的虚拟窗口（docs/27 §2 R3–R5）。纯函数。
 *
 *  行高按密度固定（默认 56、紧凑 40、舒展 64），所以占位高度是精确值：
 *  滚到底、改排序或筛选都不会出现空白断带或错行。≤150 行整表渲染，
 *  超过才窗口化（与原阈值一致）。数据减少时范围随行数夹紧，不依赖旧状态。
 *
 *  锚点用「顶部环境键 + 行内比例」表示：切换密度、静置刷新后按键找回同一行，
 *  而不是按像素——像素在行高变化或上方插入行时会指向别的环境。 */

export type Density = "compact" | "default" | "spacious";

export const DENSITY_HEIGHT: Record<Density, number> = {
  compact: 40,
  default: 56,
  spacious: 64,
};

/** 不超过该行数整表渲染。 */
export const WINDOW_FROM = 150;
/** 视口上下各多挂载的行数：滚轮一格或键盘移到边界时，下一行已在 DOM 中。 */
export const BUFFER = 8;

export interface VirtualWindow {
  windowed: boolean;
  start: number;
  /** 不含。 */
  end: number;
  padTop: number;
  padBottom: number;
}

export function virtualWindow(input: {
  count: number;
  rowHeight: number;
  /** 表体顶部相对滚动容器内容顶部的距离（粘性表头高度），滚动距离先扣除它。 */
  bodyOffset?: number;
  scrollTop: number;
  viewport: number;
  buffer?: number;
  threshold?: number;
}): VirtualWindow {
  const { count, rowHeight } = input;
  const threshold = input.threshold ?? WINDOW_FROM;
  if (count <= threshold || rowHeight <= 0) {
    return { windowed: false, start: 0, end: count, padTop: 0, padBottom: 0 };
  }
  const buffer = input.buffer ?? BUFFER;
  // 视口高度未知（隐藏或尚未布局）时按一屏 800 估算，避免首帧挂载全部行。
  const viewport = input.viewport > 0 ? input.viewport : 800;
  const total = count * rowHeight;
  const top = clamp((input.scrollTop ?? 0) - (input.bodyOffset ?? 0), 0, Math.max(0, total - 1));
  const first = Math.floor(top / rowHeight);
  const last = Math.ceil((top + viewport) / rowHeight);
  const start = clamp(first - buffer, 0, count);
  const end = clamp(last + buffer, start, count);
  return { windowed: true, start, end, padTop: start * rowHeight, padBottom: (count - end) * rowHeight };
}

export interface Anchor {
  key: string;
  /** 顶部可见部分在该行内的比例，0–1。 */
  ratio: number;
}

/** 当前滚动位置对应的顶部环境与行内比例。 */
export function anchorAt(scrollTop: number, rowHeight: number, keys: readonly string[]): Anchor | null {
  if (keys.length === 0 || rowHeight <= 0) {
    return null;
  }
  const top = Math.max(0, scrollTop);
  const index = Math.min(keys.length - 1, Math.floor(top / rowHeight));
  const ratio = Math.min(1, Math.max(0, (top - index * rowHeight) / rowHeight));
  return { key: keys[index], ratio };
}

/** 锚点在新行高、新顺序下的滚动位置；锚点行已不存在时返回 null（调用方保留当前位置并夹紧）。 */
export function scrollTopFor(anchor: Anchor | null, rowHeight: number, keys: readonly string[]): number | null {
  if (!anchor) {
    return null;
  }
  const index = keys.indexOf(anchor.key);
  if (index < 0) {
    return null;
  }
  return Math.round(index * rowHeight + anchor.ratio * rowHeight);
}

/** 让第 index 行完整落入视口所需的滚动位置；已完整可见时原样返回。
 *  `stickyTop` 是粘性表头高度，行不能藏在它下面。 */
export function revealRow(index: number, rowHeight: number, scrollTop: number, viewport: number, stickyTop = 0): number {
  const rowTop = index * rowHeight;
  const rowBottom = rowTop + rowHeight;
  const visibleTop = scrollTop;
  const visibleBottom = scrollTop + viewport - stickyTop;
  if (rowTop < visibleTop) {
    return rowTop;
  }
  if (rowBottom > visibleBottom) {
    return rowBottom - (viewport - stickyTop);
  }
  return scrollTop;
}

/** 可滚动范围内的最大 scrollTop：数据变少时据此夹紧。 */
export function maxScrollTop(count: number, rowHeight: number, viewport: number, stickyTop = 0): number {
  return Math.max(0, count * rowHeight + stickyTop - viewport);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
