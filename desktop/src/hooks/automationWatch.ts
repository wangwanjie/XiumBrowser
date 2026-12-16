// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 自动化任务的后台跟随：离开自动化页后，活动中心里的批次仍按任务状态推进（docs/27 R7 A17）。
 *
 *  模块级的一个定时器，只在有进行中的被跟随任务时运行；任务结束即从名单移除，名单空了停止。
 *  窗口隐藏时跳过本轮（与其他轮询一致）。 */

import { api, type ActiveJobInfo } from "../api";

type Listener = (job: ActiveJobInfo | null) => void;

const watched = new Map<string, Listener>();
let timer: number | null = null;
const INTERVAL_MS = 2000;

async function tick() {
  if (document.hidden || watched.size === 0) {
    return;
  }
  let jobs: ActiveJobInfo[];
  try {
    jobs = await api.automationsStatus();
  } catch {
    // Agent 暂时不可达：本轮不推进，下一轮再试。
    return;
  }
  for (const [id, fn] of [...watched]) {
    const job = jobs.find((j) => j.id === id) ?? null;
    fn(job);
    if (!job || job.status !== "running") {
      watched.delete(id);
    }
  }
  if (watched.size === 0 && timer !== null) {
    window.clearInterval(timer);
    timer = null;
  }
}

/** 跟随一个任务直到它结束；返回取消跟随的函数。 */
export function watchAutomationJob(jobId: string, onJob: Listener): () => void {
  watched.set(jobId, onJob);
  if (timer === null) {
    timer = window.setInterval(() => void tick(), INTERVAL_MS);
  }
  return () => {
    watched.delete(jobId);
  };
}
