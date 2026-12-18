// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 轮询隔离（docs/27 §2 R3–R5 第二、三条，A09）。
 *
 *  请求按「会话代次 + 资源种类 + 来源 + 项目」分区：
 *  - 同一分区同时只发一轮；定时轮询遇到在途的一轮直接并入它；
 *  - 手动刷新（写入后、重试、接管复核）排在在途的一轮之后，多次手动只合并成一轮；
 *  - 返回时核对分区是否仍是当前要显示的那个，不是就连结果带错误一起丢弃；
 *  - 注销、换账号或组织时代次加一，旧代次发出的所有请求一律作废。
 *
 *  纯逻辑，不依赖 React，便于在 Node 测试里重放「慢项目 A、快项目 B、A 最后返回」。 */

/** 决定数据归属的会话身份。团队模式下账号在壳之后才加载，未知时为 null。 */
export interface SessionIdentity {
  mode: string;
  server: string | null;
  signedIn: boolean;
  orgId: string | null;
  userId: string | null;
}

/** 身份是否变了（要求清空数据、开始新代次）。
 *
 *  模式、服务器、登录状态任一变化都算；账号与组织只在「已知 → 另一个已知」或
 *  「已知 → 未知」时算——启动时从「尚未加载」到「已加载」是同一个会话，
 *  不应该把刚拉到的行清掉再拉一遍。 */
export function sessionChanged(prev: SessionIdentity | null, next: SessionIdentity): boolean {
  if (prev === null) {
    return false;
  }
  if (prev.mode !== next.mode || prev.server !== next.server || prev.signedIn !== next.signedIn) {
    return true;
  }
  if (prev.userId !== null && prev.userId !== next.userId) {
    return true;
  }
  if (prev.orgId !== null && prev.orgId !== next.orgId) {
    return true;
  }
  return false;
}

/** 资源种类：列表（含项目计数）、共享给我的、壳探测、设备与代理目录。 */
export type ResourceKind = "profiles" | "shared" | "shell" | "catalog";

/** 分区键。项目为 null 表示「全部环境」。 */
export function partitionKey(
  epoch: number,
  kind: ResourceKind,
  scope?: { origin?: string | null; projectId?: string | null },
): string {
  const where = scope ? `${scope.origin ?? ""}:${scope.projectId ?? "*"}` : "-";
  return `${epoch}|${kind}|${where}`;
}

/** 统计：每分钟命令数与丢弃的过期响应数（docs/27 §2「前后对比」）。 */
export interface RefreshStats {
  /** 实际发出的轮次。 */
  started: number;
  /** 并入在途一轮、没有另发请求的次数。 */
  merged: number;
  /** 返回时分区或代次已过期、被丢弃的结果（含错误）。 */
  dropped: number;
}

interface Lane<T> {
  inflight: Promise<T> | null;
  /** 排在在途一轮之后的手动刷新；多个手动请求共用它。 */
  queued: Promise<T> | null;
}

/** 分区刷新器：同一分区同时一轮，手动刷新排队合并。 */
export function createRefresher() {
  const lanes = new Map<string, Lane<unknown>>();
  const stats: RefreshStats = { started: 0, merged: 0, dropped: 0 };

  const lane = <T>(key: string): Lane<T> => {
    let l = lanes.get(key) as Lane<T> | undefined;
    if (!l) {
      l = { inflight: null, queued: null };
      lanes.set(key, l as Lane<unknown>);
    }
    return l;
  };

  const start = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const l = lane<T>(key);
    stats.started += 1;
    const p = fn();
    l.inflight = p;
    const settle = () => {
      if (l.inflight === p) {
        l.inflight = null;
      }
    };
    p.then(settle, settle);
    return p;
  };

  /** 发起或并入一轮。
   *
   *  - `manual=false`（定时轮询）：有在途的一轮就并入它，不另发；
   *  - `manual=true`：有在途的一轮时排在它之后再发一轮（拿到的是写入之后的数据），
   *    排队期间再来的手动请求并入同一轮。 */
  const run = <T>(key: string, fn: () => Promise<T>, manual: boolean): Promise<T> => {
    const l = lane<T>(key);
    if (!l.inflight) {
      return start(key, fn);
    }
    if (!manual) {
      stats.merged += 1;
      return l.inflight;
    }
    if (l.queued) {
      stats.merged += 1;
      return l.queued;
    }
    const after = l.inflight.then(
      () => undefined,
      () => undefined,
    );
    const q = after.then(() => {
      l.queued = null;
      return start(key, fn);
    });
    l.queued = q;
    return q;
  };

  return {
    run,
    /** 该分区是否有在途的一轮。 */
    busy: (key: string) => lanes.get(key)?.inflight != null,
    /** 记一次被丢弃的过期结果。 */
    drop: () => {
      stats.dropped += 1;
    },
    stats,
    /** 新代次：忘掉所有分区（旧请求返回后照常被丢弃，不会再触发排队的一轮）。 */
    reset: () => {
      lanes.clear();
    },
  };
}

/** 结果是否仍可采纳：代次相同、且分区就是当前要显示的那个。 */
export function accepts(now: { epoch: number; partition: string }, sent: { epoch: number; partition: string }): boolean {
  return now.epoch === sent.epoch && now.partition === sent.partition;
}

/** 失败的种类：失去授权要立即清除；其余按瞬时故障保留带时间的旧快照。 */
export type FailureKind = "signedOut" | "forbidden" | "transient";

export function classifyFailure(e: unknown): FailureKind {
  const status = (e as { status?: unknown } | null)?.status;
  if (status === 401) {
    return "signedOut";
  }
  if (status === 403 || status === 404) {
    // 项目被删或权限被收回：这个范围的旧行不能继续显示。
    return "forbidden";
  }
  return "transient";
}

/** 快照：数据、所属分区、成功时间与最近一次失败。 */
export interface Snapshot<T> {
  partition: string;
  data: T;
  /** 最近一次成功的时间（毫秒）。 */
  at: number;
  /** 最近一次失败的时间；成功后清空。有值表示当前显示的是旧快照。 */
  failedAt: number | null;
  failure: string | null;
}

/** 按失败种类推进快照：瞬时故障保留数据并标记，失去授权清空数据。 */
export function snapshotAfterFailure<T>(
  snap: Snapshot<T> | null,
  partition: string,
  kind: FailureKind,
  why: string,
  now: number,
  empty: T,
): Snapshot<T> {
  if (kind !== "transient" || snap === null || snap.partition !== partition) {
    return { partition, data: empty, at: 0, failedAt: now, failure: why };
  }
  return { ...snap, failedAt: now, failure: why };
}

/** 唤醒检测：两次定时器回调之间的间隔远大于周期，说明机器睡眠过或页面被冻结。 */
export function looksLikeWake(lastTick: number, now: number, periodMs: number): boolean {
  return now - lastTick > periodMs * 3;
}

/** 合并调度：短时间内多次触发（唤醒、聚焦、上线）只执行一次。 */
export function createCoalescer(run: () => void, delayMs: number, timers: { set: typeof setTimeout; clear: typeof clearTimeout } = {
  // WebView 校验原生计时器的接收者，直接作为 timers 的方法调用会触发 Illegal invocation。
  set: globalThis.setTimeout.bind(globalThis),
  clear: globalThis.clearTimeout.bind(globalThis),
}) {
  let handle: ReturnType<typeof setTimeout> | null = null;
  return {
    trigger: () => {
      if (handle !== null) {
        return;
      }
      handle = timers.set(() => {
        handle = null;
        run();
      }, delayMs);
    },
    cancel: () => {
      if (handle !== null) {
        timers.clear(handle);
        handle = null;
      }
    },
  };
}
