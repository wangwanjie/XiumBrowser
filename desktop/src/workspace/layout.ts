// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 工作台的空间预算（docs/27a §1「空间预算」）。纯函数，单位均为 CSS px。
 *
 *  导航宽度按窗口宽度决定；列表的列按表格容器宽度决定（见 columns.ts），
 *  两者分开，导航折叠或检查器打开时列表只看自己实际拿到的宽度。 */

export type NavMode = "full" | "medium" | "rail";

export interface NavLayout {
  /** 侧栏占据的栏宽（覆盖展开时仍按窄栏 60 占位）。 */
  width: number;
  mode: NavMode;
  /** 窄窗口里临时展开：覆盖在内容之上，宽 208，遮罩与返回焦点按弹层处理。 */
  overlay: boolean;
  /** 当前宽度下是否允许用户折叠 / 展开。 */
  canToggle: boolean;
}

export const NAV_FULL = 208;
export const NAV_MEDIUM = 176;
export const NAV_RAIL = 60;

/** 窗宽 ≥1200 默认 208，可折为 60；1050–1199 默认 176，可折为 60；
 *  更窄默认 60，展开时覆盖。 */
export function navLayout(windowWidth: number, collapsed: boolean, overlayOpen = false): NavLayout {
  if (windowWidth >= 1200) {
    return collapsed
      ? { width: NAV_RAIL, mode: "rail", overlay: false, canToggle: true }
      : { width: NAV_FULL, mode: "full", overlay: false, canToggle: true };
  }
  if (windowWidth >= 1050) {
    return collapsed
      ? { width: NAV_RAIL, mode: "rail", overlay: false, canToggle: true }
      : { width: NAV_MEDIUM, mode: "medium", overlay: false, canToggle: true };
  }
  return overlayOpen
    ? { width: NAV_RAIL, mode: "full", overlay: true, canToggle: true }
    : { width: NAV_RAIL, mode: "rail", overlay: false, canToggle: true };
}

/** 主区两侧留白：常规 20，紧凑 12（窄窗口）。 */
export function mainGutter(windowWidth: number): number {
  return windowWidth >= 1050 ? 20 : 12;
}

/** 固定高度：标题 52、工具 44、表头 36、底栏 28。 */
export const TITLE_H = 52;
export const TOOLBAR_H = 44;
export const HEADER_H = 36;
export const FOOTER_H = 28;

export const INSPECTOR_SIDE = 352;
export const INSPECTOR_MIN_TABLE = 760;

export interface InspectorPlacement {
  mode: "side" | "overlay";
  width: number;
}

/** 检查器：打开后表格还能保留 ≥760 时并排（常规宽 352），否则覆盖，宽 `min(400, 92vw)`。
 *  `mainWidth` 是主区内容宽（已扣两侧留白），`gap` 是表格与检查器的间距。 */
export function inspectorPlacement(mainWidth: number, viewportWidth: number, gap = 12): InspectorPlacement {
  if (mainWidth - INSPECTOR_SIDE - gap >= INSPECTOR_MIN_TABLE) {
    return { mode: "side", width: INSPECTOR_SIDE };
  }
  return { mode: "overlay", width: Math.min(400, Math.floor(viewportWidth * 0.92)) };
}
