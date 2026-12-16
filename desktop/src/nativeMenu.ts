// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 原生菜单（macOS 菜单栏、状态栏图标、Dock 右键菜单）的内容。
 *
 *  纯函数：输入当前的外壳状态、环境行和翻译函数，输出推给 Rust 的整份菜单状态
 *  （见 src-tauri/src/native_menu.rs 的 NativeMenu）。文案、「本机已打开」和
 *  「能不能打开」的判定都只在前端有一份，Rust 只负责画。 */

import type { Profile, Shell } from "./api";
import type { Key } from "./i18n";
import { isOpenHere, profileKey, profileState, type ActionContext, type Translate } from "./profileActions";
import { sidebarViews, type View } from "./views";

/** Rust 菜单用到的文案键（去掉 `nm.` 前缀传过去）。 */
export const MENU_LABELS = [
  "about", "checkUpdates", "settings", "services", "hide", "hideOthers", "showAll", "quit",
  "file", "newProfile", "addMany", "importCsv", "importAntidetect", "importProject", "closeWindow",
  "edit", "undo", "redo", "cut", "copy", "paste", "selectAll",
  "view", "palette", "refresh", "fullscreen",
  "profile", "openRecent", "openedHere", "openHere", "closeAll", "noneOpen", "noneRecent", "closeProfile", "recent",
  "window", "minimize", "zoom", "mainWindow", "bringAllToFront", "showMain",
  "help", "docs", "openLog", "reportIssue",
] as const;

/** 「最近使用」最多列几个：菜单再长就该用命令面板了。 */
export const RECENT_LIMIT = 8;

export interface MenuEntry {
  id: string;
  label: string;
}

export interface NativeMenuPayload {
  labels: Record<string, string>;
  views: MenuEntry[];
  open: MenuEntry[];
  recent: MenuEntry[];
  status: string[];
  ready: boolean;
  imports: boolean;
}

/** 工作区是否可用：本机模式，或已登录且持有组织密钥。与 App 的登录分支一致。 */
export function workspaceReady(shell: Shell | null): boolean {
  if (!shell) {
    return false;
  }
  return shell.mode === "local" || (shell.signed_in && shell.org_key_ready);
}

/** 状态行：本地后台服务一行，浏览器内核一行（服务不在时内核状态无从得知，不显示）。 */
export function statusLines(shell: Shell | null, t: Translate): string[] {
  if (!shell) {
    return [];
  }
  const lines: string[] = [t(shell.agent_ready ? "nm.agentOk" : "nm.agentDown")];
  if (shell.agent_ready) {
    const dl = shell.core_download;
    if (dl?.running) {
      const pct = dl.total > 0 ? Math.floor((dl.downloaded / dl.total) * 100) : 0;
      lines.push(t("nm.coreDownloading", { pct }));
    } else {
      lines.push(t(shell.core_ready ? "nm.coreOk" : "nm.coreMissing"));
    }
  }
  if (shell.mode !== "local" && !workspaceReady(shell)) {
    lines.push(t("nm.signedOut"));
  }
  return lines;
}

/** 本机打开的环境，按名称排序。 */
export function openHere(rows: Profile[], ctx: ActionContext): Profile[] {
  return dedupe(rows)
    .filter((p) => isOpenHere(p, ctx))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** 最近打开过、当前能直接打开的环境，最近的在前。
 *  被别人占用、缺权限、需要修复的不列：菜单里点了也只能得到一句错误。 */
export function recentProfiles(rows: Profile[], ctx: ActionContext, limit = RECENT_LIMIT): Profile[] {
  return dedupe(rows)
    .filter((p) => p.last_opened_at !== null && !isOpenHere(p, ctx) && profileState(p, ctx).allowed.open)
    .sort((a, b) => (b.last_opened_at ?? "").localeCompare(a.last_opened_at ?? ""))
    .slice(0, limit);
}

/** 同一环境可能同时出现在自己的列表和「与我共享」里，按稳定键去重。 */
function dedupe(rows: Profile[]): Profile[] {
  const seen = new Set<string>();
  const out: Profile[] = [];
  for (const p of rows) {
    const key = profileKey(p);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(p);
  }
  return out;
}

export function buildNativeMenu(input: {
  shell: Shell | null;
  rows: Profile[];
  ctx: ActionContext;
  t: Translate;
  /** CSV 与其他反检测导入是否可用（只导入到本机）。 */
  imports: boolean;
}): NativeMenuPayload {
  const { shell, rows, ctx, t } = input;
  const ready = workspaceReady(shell);
  const labels: Record<string, string> = {};
  for (const k of MENU_LABELS) {
    labels[k] = t(`nm.${k}` as Key);
  }
  const views: MenuEntry[] = sidebarViews(shell?.mode === "local").map((v: View) => ({
    id: v,
    label: t(`nav.${v}` as Key),
  }));
  const entry = (p: Profile): MenuEntry => ({ id: profileKey(p), label: p.name });
  return {
    labels,
    views,
    open: ready ? openHere(rows, ctx).map(entry) : [],
    recent: ready ? recentProfiles(rows, ctx).map(entry) : [],
    status: statusLines(shell, t),
    ready,
    imports: input.imports,
  };
}
