// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 自动化运行与活动中心批次的对应（docs/27 R7 A17）。
 *
 *  Agent 把一次运行作为一个任务执行（多个环境、一份日志），界面没有逐环境结果。
 *  所以批次各项一起跟随任务状态：进行中 → 全部进行中；完成 → 全部完成；失败 → 全部失败并带
 *  已脱敏的原因；停止 → 全部取消。日志与原因一律经过 redact.ts（代理凭据、密钥形状的参数）。 */

import { redactText } from "../redact";
import type { Batch, ItemStatus } from "./batches";

/** 与 api.ts 的 ActiveJobInfo 同形，这里只取用到的字段，便于 Node 测试。 */
export interface JobLike {
  id: string;
  status: "running" | "finished" | "failed" | "stopped";
  error?: string;
  logs: string[];
}

const STATUS_OF: Record<JobLike["status"], ItemStatus> = {
  running: "running",
  finished: "done",
  failed: "failed",
  stopped: "cancelled",
};

/** 按任务状态推进批次；状态未变时返回原对象（结构共享，避免无谓渲染）。 */
export function applyJob(b: Batch, job: JobLike | null, now: number, missingText = "job-missing"): Batch {
  // 任务在 Agent 里已不存在（Agent 重启）：结果未知，按失败处理并说明。
  const status: ItemStatus = job ? STATUS_OF[job.status] : "failed";
  const error = job ? (job.status === "failed" ? redactText(job.error ?? lastError(job.logs) ?? "") || undefined : undefined) : missingText;
  const active = job?.status === "running";
  if (b.active === active && b.items.every((it) => it.status === status && it.error === error)) {
    return b;
  }
  return { ...b, active, updatedAt: now, items: b.items.map((it) => ({ ...it, status, error })) };
}

/** 日志里最后一行错误（没有 error 字段时作为原因）。 */
function lastError(logs: string[]): string | null {
  for (let i = logs.length - 1; i >= 0; i--) {
    if (logs[i].startsWith("[err]") || /error:|FAILED/.test(logs[i])) {
      return logs[i];
    }
  }
  return null;
}

/** 逐行脱敏；`secrets` 是本次运行已知的秘密（如批量粘贴的代理）。 */
export function redactLines(lines: string[], secrets: readonly string[] = []): string[] {
  return lines.map((l) => redactText(l, secrets));
}

/** 任务涉及的环境：能在当前列表找到的给名字，找不到的保留 ID（可能是其他项目）。 */
export function targetNames(ids: string[], profiles: { id: string; name: string }[]): string[] {
  const byId = new Map(profiles.map((p) => [p.id, p.name]));
  return ids.map((id) => byId.get(id) ?? id);
}

// ── 从活动中心「查看运行记录」回到对应任务 ──
// 活动面板写入要打开的任务 ID 后切到自动化页；页面挂载时取走并打开日志。模块级，只存一个 ID。
let focusJob: string | null = null;

export function requestRunFocus(jobId: string): void {
  focusJob = jobId;
}

export function takeRunFocus(): string | null {
  const id = focusJob;
  focusJob = null;
  return id;
}
