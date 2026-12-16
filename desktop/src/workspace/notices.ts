// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import type { BatchPhase } from "./batches";

/** 按影响范围放置反馈（docs/27a §2.3，docs/27 A11）。
 *
 *  - **全局**（标题行下方）：账号安全事件始终可见；当前工作被阻断（Agent 断连、内核缺失）
 *    只显示一条最高优先级的提示，并注明另有几项在活动中心；
 *  - **活动中心**：下载、更新、Agent 重启与恢复、批次——按进行中、需处理、已结束分组；
 *  - **底栏**：Agent、内核与数据时间的常驻状态，以及活动摘要；
 *  - **行内**：只影响一个环境的错误留在那一行（见 hooks/useActivity 的 rowErrors）。
 *
 *  这里只做分类与排序，不渲染；同一组事实总得到同一种放置，便于测试 A11。 */

export type SystemKind =
  | "agentDown"
  | "agentRecovered"
  | "coreMissing"
  | "coreDownload"
  | "coreStale"
  | "coreVar"
  | "appUpdate"
  | "serverUpdate";

export interface SystemEntry {
  kind: SystemKind;
  /** 是否阻断当前工作：阻断的可以占用全局位置。 */
  blocking: boolean;
  phase: BatchPhase;
  /** 越小越靠前。 */
  priority: number;
}

export interface SystemFacts {
  agentReady: boolean;
  coreReady: boolean;
  /** 内核下载正在进行。 */
  coreDownloading: boolean;
  /** 已安装但不是应用期望的版本（可继续使用）。 */
  coreStale: boolean;
  /** XIUMBROWSER_CORE 指向的内核有问题（已忽略，仅提醒）。 */
  coreVar: boolean;
  /** 应用有可用更新（未被「稍后」）或正在安装。 */
  appUpdate: "none" | "available" | "installing" | "failed";
  /** 团队服务器有更新可做（仅管理员可见、未被「稍后」）。 */
  serverUpdate: boolean;
  /** Agent 最近一次从断连中恢复的时间；无则 null。 */
  agentRecoveredAt: number | null;
}

/** 列出当前的系统活动并排序。 */
export function systemEntries(f: SystemFacts): SystemEntry[] {
  const out: SystemEntry[] = [];
  if (!f.agentReady) {
    // 壳每 5 秒探测一次并负责重启 Agent：这段时间是「进行中」，同时阻断打开。
    out.push({ kind: "agentDown", blocking: true, phase: "running", priority: 10 });
  } else {
    if (f.agentRecoveredAt !== null) {
      out.push({ kind: "agentRecovered", blocking: false, phase: "finished", priority: 90 });
    }
    if (!f.coreReady) {
      // 没有内核什么都打不开；下载中也仍然阻断。
      out.push({ kind: "coreMissing", blocking: true, phase: f.coreDownloading ? "running" : "attention", priority: 20 });
    } else if (f.coreStale) {
      out.push({ kind: "coreStale", blocking: false, phase: f.coreDownloading ? "running" : "attention", priority: 40 });
    }
    if (f.coreDownloading && f.coreReady && !f.coreStale) {
      out.push({ kind: "coreDownload", blocking: false, phase: "running", priority: 41 });
    }
    if (f.coreVar && f.coreReady) {
      out.push({ kind: "coreVar", blocking: false, phase: "attention", priority: 60 });
    }
  }
  if (f.appUpdate !== "none") {
    out.push({ kind: "appUpdate", blocking: false, phase: f.appUpdate === "installing" ? "running" : "attention", priority: 50 });
  }
  if (f.serverUpdate) {
    out.push({ kind: "serverUpdate", blocking: false, phase: "attention", priority: 70 });
  }
  return out.sort((a, b) => a.priority - b.priority);
}

/** 全局位置：最多一条阻断提示，其余（含其他阻断项）计入「另有 n 项」。 */
export function placeNotices(entries: SystemEntry[]): { global: SystemEntry | null; others: number } {
  const blocking = entries.filter((e) => e.blocking);
  const global = blocking[0] ?? null;
  // 已结束的项（如「Agent 已恢复」）只在活动中心可查，不计入待看的条数。
  const others = entries.filter((e) => e !== global && e.phase !== "finished").length;
  return { global, others };
}

/** 「Agent 已恢复」在活动中心保留的时长：之后从列表消失，状态收敛。 */
export const RECOVERED_VISIBLE_MS = 5 * 60_000;

/** 根据前后两次的 Agent 状态推进「最近恢复时间」。 */
export function nextRecoveredAt(prev: { ready: boolean | null; recoveredAt: number | null }, ready: boolean, now: number): number | null {
  if (prev.ready === false && ready) {
    return now;
  }
  if (!ready) {
    return null;
  }
  if (prev.recoveredAt !== null && now - prev.recoveredAt > RECOVERED_VISIBLE_MS) {
    return null;
  }
  return prev.recoveredAt;
}
