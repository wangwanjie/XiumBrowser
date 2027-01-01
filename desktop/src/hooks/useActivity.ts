// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  applyReconcile,
  cancelPending,
  markSkipped,
  countItems,
  createBatch,
  runBatch,
  trimHistory,
  type Batch,
  type BatchCounts,
  type BatchKind,
  type BatchStore,
  type ItemOutcome,
  type ReconcileVerdict,
  type RunMode,
  type RunOptions,
} from "../workspace/batches";

/** 行内错误：只影响一个环境的失败留在那一行（docs/27a §2.3「行内」）。 */
export interface RowError {
  text: string;
  /** 点原因时去哪里修：缺代理打开代理页签，Cookie 密钥丢失询问是否放弃旧 Cookie，其余只说明。 */
  fix?: "proxy" | "cookies";
}

interface Runner {
  exec: (key: string) => Promise<ItemOutcome>;
  opts: RunOptions;
  onProgress?: (c: BatchCounts) => void;
  /** 结果未知的项如何核对（批量创建、导入）：返回每项的结论。 */
  reconcile?: (keys: string[]) => Promise<Map<string, ReconcileVerdict>>;
  /** 每轮派发或核对结束后调用（如刷新列表）。 */
  after?: () => void;
}

/** `start` 的附加选项（docs/27 A14）。 */
export interface StartExtra {
  meta?: { target?: string; source?: string };
  /** 预先跳过的项及原因。 */
  skipped?: { key: string; reason: string }[];
  reconcile?: Runner["reconcile"];
  after?: Runner["after"];
  /** 批次建好、开始派发前回调其 id（对话框据此显示实时结果）。 */
  onCreated?: (id: string) => void;
}

/** 历史上限：超过后先丢最早的已结束批次。 */
const MAX_BATCHES = 30;

/** 活动中心的状态：批次（打开、关闭、代理检测）与行内错误（docs/27 A10）。
 *
 *  - 批次保存在本窗口内存里，切页、关闭面板后再回来仍可查看与处理；
 *  - 账号、组织、服务器变化（`session` 变化）时整体清空，并让在途批次停止派发下一项，
 *    执行器与进度回调一并丢弃——旧账号的名字与失败原因不会出现在新账号下；
 *  - 只存显示名、状态与已脱敏的原因，不落盘（隐私：环境名与错误属于账号数据）。 */
export function useActivity(session: string) {
  const [batches, setBatches] = useState<Batch[]>([]);
  const batchesRef = useRef<Batch[]>([]);
  const runners = useRef(new Map<string, Runner>());
  const [rowErrors, setRowErrors] = useState<ReadonlyMap<string, RowError>>(() => new Map());
  // 代次：会话变化即加一，旧代次的 runner 在下一项前退出。
  const epoch = useRef(0);
  const sessionRef = useRef(session);

  useEffect(() => {
    if (sessionRef.current === session) {
      return;
    }
    sessionRef.current = session;
    epoch.current += 1;
    runners.current.clear();
    batchesRef.current = [];
    setBatches([]);
    setRowErrors(new Map());
  }, [session]);

  const commit = useCallback((next: Batch[]) => {
    batchesRef.current = next;
    setBatches(next);
  }, []);

  /** 给 runner 用的存储：读写都走 ref，写入后同步到渲染状态。 */
  const storeFor = useCallback(
    (gen: number): BatchStore => ({
      get: (id) => batchesRef.current.find((b) => b.id === id),
      put: (b) => {
        if (gen !== epoch.current) {
          return;
        }
        commit(batchesRef.current.map((x) => (x.id === b.id ? b : x)));
        runners.current.get(b.id)?.onProgress?.(countItems(b));
      },
      now: () => Date.now(),
      alive: () => gen === epoch.current,
    }),
    [commit],
  );

  const run = useCallback(
    async (id: string, mode: RunMode) => {
      const r = runners.current.get(id);
      if (!r) {
        return;
      }
      await runBatch(storeFor(epoch.current), id, mode, r.exec, r.opts);
      r.after?.();
    },
    [storeFor],
  );

  /** 新建一个批次并开始派发。返回批次 id。 */
  const start = useCallback(
    async (
      kind: BatchKind,
      targets: { key: string; label: string }[],
      exec: (key: string) => Promise<ItemOutcome>,
      opts: RunOptions,
      onProgress?: (c: BatchCounts) => void,
      extra: StartExtra = {},
    ): Promise<string | null> => {
      if (targets.length === 0) {
        return null;
      }
      let b = createBatch(kind, targets, Date.now(), extra.meta);
      if (extra.skipped && extra.skipped.length > 0) {
        b = markSkipped(b, extra.skipped, Date.now());
      }
      runners.current.set(b.id, { exec, opts, onProgress, reconcile: extra.reconcile, after: extra.after });
      commit(trimHistory([b, ...batchesRef.current], MAX_BATCHES));
      extra.onCreated?.(b.id);
      await run(b.id, "pending");
      return b.id;
    },
    [commit, run],
  );

  /** 登记一个由外部执行的批次（自动化任务）：各项初始为「进行中」，之后由 `sync` 按任务状态推进。
   *  不登记执行器，所以不会被「重试」「继续」派发。返回批次 id。 */
  const track = useCallback(
    (kind: BatchKind, targets: { key: string; label: string }[], meta: Batch["meta"]): string | null => {
      if (targets.length === 0) {
        return null;
      }
      const now = Date.now();
      const created = createBatch(kind, targets, now);
      const b: Batch = { ...created, meta, active: true, items: created.items.map((it) => ({ ...it, status: "running", runs: 1 })) };
      commit(trimHistory([b, ...batchesRef.current], MAX_BATCHES));
      return b.id;
    },
    [commit],
  );
  /** 更新外部批次：`fn` 返回新批次；批次已不在（换账号后清空、被移除）时什么都不做。 */
  const sync = useCallback(
    (id: string, fn: (b: Batch) => Batch) => {
      const b = batchesRef.current.find((x) => x.id === id);
      if (!b) {
        return;
      }
      const next = fn(b);
      if (next !== b) {
        commit(batchesRef.current.map((x) => (x.id === id ? next : x)));
      }
    },
    [commit],
  );
  /** 核对结果未知的项：找到的改为完成，确认没有的改为失败（之后可「只重试失败项」）。 */
  const reconcileUnknown = useCallback(
    async (id: string) => {
      const r = runners.current.get(id);
      const b = batchesRef.current.find((x) => x.id === id);
      if (!r?.reconcile || !b || b.active) {
        return;
      }
      const keys = b.items.filter((it) => it.status === "unknown").map((it) => it.key);
      if (keys.length === 0) {
        return;
      }
      const gen = epoch.current;
      commit(batchesRef.current.map((x) => (x.id === id ? { ...x, active: true } : x)));
      let verdicts = new Map<string, ReconcileVerdict>();
      try {
        verdicts = await r.reconcile(keys);
      } catch {
        // 核对本身失败（列表取不到）：各项保持「结果未知」，用户可再次核对。
      } finally {
        if (gen === epoch.current) {
          const cur = batchesRef.current.find((x) => x.id === id);
          if (cur) {
            commit(batchesRef.current.map((x) => (x.id === id ? { ...applyReconcile(cur, verdicts, Date.now()), active: false } : x)));
          }
          r.after?.();
        }
      }
    },
    [commit],
  );

  /** 只重试失败项。 */
  const retryFailed = useCallback((id: string) => run(id, "failed"), [run]);
  /** 继续剩余（待处理）项。 */
  const resume = useCallback((id: string) => run(id, "pending"), [run]);
  /** 取消：只影响尚未派发的项。 */
  const cancel = useCallback(
    (id: string) => {
      const b = batchesRef.current.find((x) => x.id === id);
      if (b) {
        commit(batchesRef.current.map((x) => (x.id === id ? cancelPending(b, Date.now()) : x)));
      }
    },
    [commit],
  );
  /** 从列表移除一个已结束的批次。 */
  const dismiss = useCallback(
    (id: string) => {
      const b = batchesRef.current.find((x) => x.id === id);
      if (!b || b.active) {
        return;
      }
      runners.current.delete(id);
      commit(batchesRef.current.filter((x) => x.id !== id));
    },
    [commit],
  );

  const setRowError = useCallback((key: string, err: RowError | null) => {
    setRowErrors((prev) => {
      if (err === null ? !prev.has(key) : prev.get(key)?.text === err.text && prev.get(key)?.fix === err.fix) {
        return prev;
      }
      const next = new Map(prev);
      if (err === null) {
        next.delete(key);
      } else {
        next.set(key, err);
      }
      return next;
    });
  }, []);

  // 会话刚变、effect 尚未运行的那一帧也不显示旧数据。
  const visible = sessionRef.current === session;
  return useMemo(
    () => ({
      batches: visible ? batches : EMPTY_BATCHES,
      rowErrors: visible ? rowErrors : EMPTY_ERRORS,
      start,
      retryFailed,
      resume,
      cancel,
      dismiss,
      reconcile: reconcileUnknown,
      /** 这个批次能否核对（登记了核对方式）。 */
      canReconcile: (id: string) => !!runners.current.get(id)?.reconcile,
      setRowError,
      track,
      sync,
    }),
    [visible, batches, rowErrors, start, retryFailed, resume, cancel, dismiss, reconcileUnknown, setRowError, track, sync],
  );
}

const EMPTY_BATCHES: Batch[] = [];
const EMPTY_ERRORS: ReadonlyMap<string, RowError> = new Map();

export type Activity = ReturnType<typeof useActivity>;
