// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 应用更新的提示策略（Sparkle 式）：纯函数，不碰界面与存储，便于测试。
 *
 *  三个按钮的含义：
 *  - 安装并重启：走 src-tauri/update.rs，签名校验与安装流程不变；
 *  - 稍后提醒：只在本次运行里不再弹窗（下次启动或下一轮定时检查若仍有新版本会再提示）；
 *  - 跳过此版本：持久化，之后自动检查不再提示该版本；手动检查仍然可见。 */

export const SKIPPED_KEY = "xiumbrowser.update.skipped";
/** 旧版本把「稍后」永久记在这个键里，语义等同于现在的「跳过此版本」，读取时沿用。 */
export const LEGACY_DISMISSED_KEY = "xiumbrowser.update.dismissed";
export const AUTO_CHECK_KEY = "xiumbrowser.update.auto";
export const AUTO_DOWNLOAD_KEY = "xiumbrowser.update.autoDownload";

/** 启动后等多久再做第一次自动检查：先让界面和 Agent 起来，别和启动抢网络。 */
export const STARTUP_DELAY_MS = 15_000;
/** 定时检查的间隔。 */
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** 版本号去掉前缀 v，便于比较与展示。 */
export function bare(version: string | null | undefined): string {
  return (version ?? "").replace(/^[vV]/, "");
}

export interface Candidate {
  status: "current" | "available" | "unpublished" | "unreachable";
  latest: string | null;
}

/** 自动检查发现新版本后要不要弹窗：已跳过的版本与本次已选「稍后」的版本都不弹。 */
export function shouldPrompt(update: Candidate | null, skipped: string | null, snoozed: string | null): boolean {
  if (!update || update.status !== "available" || !update.latest) {
    return false;
  }
  const v = bare(update.latest);
  return v !== bare(skipped) && v !== bare(snoozed);
}

/** 活动中心里的提醒卡：只对未被跳过的新版本显示（「稍后」之后仍保留一个入口）。 */
export function showReminder(update: Candidate | null, skipped: string | null): boolean {
  if (!update || update.status !== "available" || !update.latest) {
    return false;
  }
  return bare(update.latest) !== bare(skipped);
}

/** 读取已跳过的版本：优先新键，没有时沿用旧键。空字符串当作没有。 */
export function readSkipped(get: (key: string) => string | null): string | null {
  const v = get(SKIPPED_KEY) ?? get(LEGACY_DISMISSED_KEY);
  return v ? v : null;
}

/** 自动检查是否开启：只有显式关闭才算关。 */
export function autoCheckOn(get: (key: string) => string | null): boolean {
  return get(AUTO_CHECK_KEY) !== "off";
}

/** 自动下载默认关闭，需要显式打开。 */
export function autoDownloadOn(get: (key: string) => string | null): boolean {
  return get(AUTO_DOWNLOAD_KEY) === "on";
}
