// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 侧栏里的视图。原生菜单的「显示」菜单与 ⌘1…⌘9 也按这里的顺序，
 *  所以顺序只在这一处定义，侧栏和菜单不会对不上。 */
export type View = "profiles" | "sharedWithMe" | "proxies" | "extensions" | "bookmarks" | "automations" | "assistants" | "trash" | "users";

/** 当前模式下侧栏显示的视图，按显示顺序。
 *  「与我共享」只在连着服务器时出现：只在本机工作时它永远是空的。 */
export function sidebarViews(local: boolean): readonly View[] {
  return [...WORK_VIEWS.filter((v) => v !== "sharedWithMe" || !local), ...TOOL_VIEWS];
}

/** 侧栏「工作」分组：环境、共享给我的、代理。 */
export const WORK_VIEWS: readonly View[] = ["profiles", "sharedWithMe", "proxies"];

/** 侧栏「工具与管理」分组。 */
export const TOOL_VIEWS: readonly View[] = ["extensions", "bookmarks", "automations", "assistants", "users", "trash"];
