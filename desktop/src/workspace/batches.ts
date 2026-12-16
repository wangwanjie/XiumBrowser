// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 活动中心的批次（docs/27 A10，docs/27a §2.3）。
 *
 *  一个批次是一组目标与每项的结果。规则：
 *  - 每项只有一个状态：待处理、进行中、已完成、失败、已跳过（轮到时状态已变）、已取消；
 *    各状态数量相加恒等于本批目标数；
 *  - 串行批次（打开、关闭）首错暂停：失败项之后的目标保持「待处理」；
 *  - 「只重试失败项」只派发失败项；「继续剩余」只派发待处理项；已完成的永不再派发；
 *  - 取消只把尚未派发的待处理项改为已取消，已派发的照常返回。
 *
 *  纯逻辑：状态推进是不可变更新，执行器由调用方注入，Node 测试直接重放 A10。 */

/** automation：自动化运行（R7）。由 Agent 作为一个任务执行，界面只跟随任务状态，不由本模块派发。 */
export type BatchKind = "open" | "close" | "proxyCheck" | "automation";

export type ItemStatus = "pending" | "running" | "done" | "failed" | "skipped" | "cancelled";

export interface BatchItem {
  /** 目标的稳定键（环境用 profileKey，代理用 proxyActionKey）。 */
  key: string;
  /** 显示名，只用于活动面板。 */
  label: string;
  status: ItemStatus;
  /** 失败或跳过的原因（已脱敏、已翻译的文字）。 */
  error?: string;
  /** 实际派发次数：已完成的项不会再被派发（A10「前两项只打开一次」）。 */
  runs: number;
  /** 失败的分组（代理检测：超时、凭据不可读、权限、检测服务不可用……，docs/27b §2 R6），
   *  活动面板按组汇总。缺省为未分组。 */
  group?: string;
}

export interface Batch {
  id: string;
  kind: BatchKind;
  createdAt: number;
  updatedAt: number;
  items: BatchItem[];
  /** 正在派发（runner 未退出）。 */
  active: boolean;
  /** 首错暂停后等待用户决定。 */
  paused: boolean;
  /** 附加信息：自动化批次关联的 Agent 任务 ID 与脚本名（R7，docs/27 A17「运行历史关联批次」）。 */
  meta?: { jobId?: string; title?: string };
}

export interface BatchCounts {
  total: number;
  pending: number;
  running: number;
  done: number;
  failed: number;
  skipped: number;
  cancelled: number;
}

export function countItems(b: Pick<Batch, "items">): BatchCounts {
  const c: BatchCounts = { total: b.items.length, pending: 0, running: 0, done: 0, failed: 0, skipped: 0, cancelled: 0 };
  for (const it of b.items) {
    c[it.status] += 1;
  }
  return c;
}

/** 活动面板的分组：进行中、需处理、已结束（docs/27a §2.3）。 */
export type BatchPhase = "running" | "attention" | "finished";

export function batchPhase(b: Batch): BatchPhase {
  const c = countItems(b);
  if (b.active || c.running > 0) {
    return "running";
  }
  if (c.failed > 0 || c.pending > 0) {
    return "attention";
  }
  return "finished";
}

let seq = 0;

export function createBatch(kind: BatchKind, targets: { key: string; label: string }[], now: number): Batch {
  seq += 1;
  return {
    id: `b${now.toString(36)}-${seq}`,
    kind,
    createdAt: now,
    updatedAt: now,
    // 同一目标在一批里只出现一次。
    items: dedupe(targets).map((t) => ({ key: t.key, label: t.label, status: "pending", runs: 0 })),
    active: false,
    paused: false,
  };
}

function dedupe<T extends { key: string }>(list: T[]): T[] {
  const seen = new Set<string>();
  return list.filter((x) => {
    if (seen.has(x.key)) {
      return false;
    }
    seen.add(x.key);
    return true;
  });
}

export function setItem(b: Batch, key: string, patch: Partial<Pick<BatchItem, "status" | "error" | "group">>, now: number): Batch {
  return {
    ...b,
    updatedAt: now,
    items: b.items.map((it) => {
      if (it.key !== key) {
        return it;
      }
      const next = { ...it, ...patch };
      if (patch.status === "running") {
        next.runs = it.runs + 1;
        delete next.error;
        delete next.group;
      }
      return next;
    }),
  };
}

/** 取消：只影响尚未派发的待处理项。 */
export function cancelPending(b: Batch, now: number): Batch {
  if (!b.items.some((it) => it.status === "pending")) {
    return b;
  }
  return {
    ...b,
    updatedAt: now,
    paused: false,
    items: b.items.map((it) => (it.status === "pending" ? { ...it, status: "cancelled" as const } : it)),
  };
}

/** 本轮要派发的项：重试只取失败项，继续只取待处理项。 */
export type RunMode = "pending" | "failed";

export function runnable(b: Batch, mode: RunMode): string[] {
  return b.items.filter((it) => it.status === mode).map((it) => it.key);
}

/** 执行一项的结果：成功、失败（带原因）、或轮到时状态已变（跳过，带原因）。 */
export type ItemOutcome = { ok: true } | { ok: false; error: string; skipped?: boolean; group?: string };

export interface RunOptions {
  /** 同时派发的数量；打开 / 关闭为 1（串行），代理检测为 3。 */
  concurrency: number;
  /** 首错暂停：之后的项保持待处理，等用户「继续剩余」。 */
  pauseOnError: boolean;
}

/** 批次存储：runner 通过它读写批次，React hook 与测试各自实现。 */
export interface BatchStore {
  get: (id: string) => Batch | undefined;
  put: (b: Batch) => void;
  now: () => number;
  /** 代次是否仍有效（注销、换账号后旧批次停止派发）。 */
  alive: () => boolean;
}

/** 派发一轮。
 *
 *  每次取下一项前都重新读批次：取消、注销会在下一项生效；被重试的失败项先改回待派发。
 *  `mode = "failed"` 时只派发此刻的失败项，不会顺带继续剩余。 */
export async function runBatch(
  store: BatchStore,
  id: string,
  mode: RunMode,
  exec: (key: string) => Promise<ItemOutcome>,
  opts: RunOptions,
): Promise<void> {
  const first = store.get(id);
  if (!first || first.active) {
    return;
  }
  // 本轮的目标在开始时确定：重试轮次不会把「待处理」也带上。
  const queue = runnable(first, mode);
  if (queue.length === 0) {
    return;
  }
  store.put({ ...first, active: true, paused: false, updatedAt: store.now() });
  let halted = false;

  const worker = async () => {
    for (;;) {
      if (halted || !store.alive()) {
        return;
      }
      const key = queue.shift();
      if (key === undefined) {
        return;
      }
      const b = store.get(id);
      const item = b?.items.find((it) => it.key === key);
      // 已被取消或状态已不是本轮要派发的（例如别处已完成），跳过。
      if (!b || !item || item.status !== mode) {
        continue;
      }
      store.put(setItem(b, key, { status: "running" }, store.now()));
      let outcome: ItemOutcome;
      try {
        outcome = await exec(key);
      } catch (e) {
        outcome = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      const after = store.get(id);
      if (!after) {
        return;
      }
      if (outcome.ok) {
        store.put(setItem(after, key, { status: "done" }, store.now()));
      } else if (outcome.skipped) {
        store.put(setItem(after, key, { status: "skipped", error: outcome.error, group: outcome.group }, store.now()));
      } else {
        store.put(setItem(after, key, { status: "failed", error: outcome.error, group: outcome.group }, store.now()));
        if (opts.pauseOnError) {
          halted = true;
        }
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, () => worker()));
  } finally {
    const last = store.get(id);
    if (last) {
      const c = countItems(last);
      // 首错暂停且仍有待处理项：标记暂停，等用户「继续剩余」或「取消」。
      store.put({ ...last, active: false, paused: halted && c.pending > 0, updatedAt: store.now() });
    }
  }
}

/** 活动入口的徽标数：进行中与需处理的批次数。 */
export function openCount(batches: readonly Batch[]): number {
  return batches.filter((b) => batchPhase(b) !== "finished").length;
}

/** 历史上限：超过时先丢最早的已结束批次，进行中与需处理的永远保留。 */
export function trimHistory(batches: Batch[], max: number): Batch[] {
  if (batches.length <= max) {
    return batches;
  }
  const out = [...batches];
  for (let i = 0; i < out.length && out.length > max; ) {
    if (batchPhase(out[i]) === "finished") {
      out.splice(i, 1);
    } else {
      i += 1;
    }
  }
  return out;
}

/** 失败项按分组计数（活动面板「超时 3 · 凭据不可读 1」），按数量从多到少。 */
export function failureGroups(b: Pick<Batch, "items">): { group: string; n: number }[] {
  const counts = new Map<string, number>();
  for (const it of b.items) {
    if (it.status === "failed" && it.group) {
      counts.set(it.group, (counts.get(it.group) ?? 0) + 1);
    }
  }
  return [...counts].map(([group, n]) => ({ group, n })).sort((a, b) => b.n - a.n || a.group.localeCompare(b.group));
}
