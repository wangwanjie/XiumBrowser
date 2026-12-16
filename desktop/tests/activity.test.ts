// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// docs/27 R4 A10：活动中心批次的计数、首错暂停、只重试失败项、继续剩余、取消只影响未派发项。

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  batchPhase,
  cancelPending,
  countItems,
  createBatch,
  openCount,
  runBatch,
  trimHistory,
  type Batch,
  type BatchStore,
  type ItemOutcome,
} from "../src/workspace/batches";

/** 内存里的批次存储，与 hook 中的实现语义相同。 */
function memoryStore(b: Batch, alive = () => true): BatchStore & { current: () => Batch } {
  let cur = b;
  let clock = 1000;
  return {
    get: (id) => (id === cur.id ? cur : undefined),
    put: (next) => {
      cur = next;
    },
    now: () => ++clock,
    alive,
    current: () => cur,
  };
}

const five = ["p1", "p2", "p3", "p4", "p5"].map((key) => ({ key, label: key.toUpperCase() }));

/** 模拟启动：记录每项被派发的次数；`fail` 里的项第一次失败。 */
function launcher(fail: Set<string>) {
  const sent: string[] = [];
  const exec = async (key: string): Promise<ItemOutcome> => {
    sent.push(key);
    await Promise.resolve();
    if (fail.has(key)) {
      fail.delete(key);
      return { ok: false, error: `${key} 启动失败` };
    }
    return { ok: true };
  };
  return { sent, exec };
}

function sum(c: ReturnType<typeof countItems>): number {
  return c.pending + c.running + c.done + c.failed + c.skipped + c.cancelled;
}

test("A10：开 5 个、第 3 个失败 → 成功 2、失败 1、待处理 2，批次暂停", async () => {
  const store = memoryStore(createBatch("open", five, 0));
  const { sent, exec } = launcher(new Set(["p3"]));
  await runBatch(store, store.current().id, "pending", exec, { concurrency: 1, pauseOnError: true });
  const c = countItems(store.current());
  assert.deepEqual([c.done, c.failed, c.pending], [2, 1, 2]);
  assert.equal(sum(c), c.total, "各状态相加等于本批目标数");
  assert.equal(store.current().paused, true);
  assert.equal(batchPhase(store.current()), "attention");
  assert.deepEqual(sent, ["p1", "p2", "p3"]);
});

test("A10：只重试失败项不会带上剩余，继续剩余不会重开已完成项；前两项只打开一次", async () => {
  const store = memoryStore(createBatch("open", five, 0));
  const { sent, exec } = launcher(new Set(["p3"]));
  const id = store.current().id;
  await runBatch(store, id, "pending", exec, { concurrency: 1, pauseOnError: true });
  // 只重试失败项
  await runBatch(store, id, "failed", exec, { concurrency: 1, pauseOnError: true });
  let c = countItems(store.current());
  assert.deepEqual([c.done, c.failed, c.pending], [3, 0, 2]);
  assert.deepEqual(sent, ["p1", "p2", "p3", "p3"]);
  // 再继续剩余
  await runBatch(store, id, "pending", exec, { concurrency: 1, pauseOnError: true });
  c = countItems(store.current());
  assert.deepEqual([c.done, c.failed, c.pending], [5, 0, 0]);
  assert.equal(batchPhase(store.current()), "finished");
  const runs = Object.fromEntries(store.current().items.map((it) => [it.key, it.runs]));
  assert.deepEqual(runs, { p1: 1, p2: 1, p3: 2, p4: 1, p5: 1 });
  assert.deepEqual(sent.filter((k) => k === "p1" || k === "p2"), ["p1", "p2"]);
});

test("A10：取消只影响尚未派发的项；已派发的照常返回", async () => {
  const store = memoryStore(createBatch("open", five, 0));
  const id = store.current().id;
  let release: () => void = () => {};
  const sent: string[] = [];
  const exec = async (key: string): Promise<ItemOutcome> => {
    sent.push(key);
    if (key === "p2") {
      // 第 2 项在途时用户点「取消」。
      await new Promise<void>((r) => {
        release = r;
      });
    }
    return { ok: true };
  };
  const running = runBatch(store, id, "pending", exec, { concurrency: 1, pauseOnError: true });
  await new Promise((r) => setTimeout(r, 0));
  store.put(cancelPending(store.current(), 2000));
  release();
  await running;
  const c = countItems(store.current());
  assert.deepEqual([c.done, c.cancelled, c.pending], [2, 3, 0]);
  assert.deepEqual(sent, ["p1", "p2"], "取消后不再派发");
  assert.equal(sum(c), c.total);
});

test("轮到时状态已变的项计为跳过，不暂停批次", async () => {
  const store = memoryStore(createBatch("close", five.slice(0, 3), 0));
  const exec = async (key: string): Promise<ItemOutcome> => (key === "p2" ? { ok: false, error: "已被他人关闭", skipped: true } : { ok: true });
  await runBatch(store, store.current().id, "pending", exec, { concurrency: 1, pauseOnError: true });
  const c = countItems(store.current());
  assert.deepEqual([c.done, c.skipped, c.pending, c.failed], [2, 1, 0, 0]);
  assert.equal(store.current().paused, false);
});

test("代理检测：并发 3、失败不暂停、全部派发", async () => {
  const targets = Array.from({ length: 7 }, (_, i) => ({ key: `local:x${i}`, label: `x${i}` }));
  const store = memoryStore(createBatch("proxyCheck", targets, 0));
  let live = 0;
  let peak = 0;
  const exec = async (key: string): Promise<ItemOutcome> => {
    live += 1;
    peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 2));
    live -= 1;
    return key.endsWith("3") ? { ok: false, error: "超时" } : { ok: true };
  };
  await runBatch(store, store.current().id, "pending", exec, { concurrency: 3, pauseOnError: false });
  const c = countItems(store.current());
  assert.deepEqual([c.done, c.failed, c.pending], [6, 1, 0]);
  assert.equal(peak, 3);
});

test("注销后（代次失效）不再派发下一项", async () => {
  let alive = true;
  const store = memoryStore(createBatch("open", five, 0), () => alive);
  const sent: string[] = [];
  const exec = async (key: string): Promise<ItemOutcome> => {
    sent.push(key);
    alive = false;
    return { ok: true };
  };
  await runBatch(store, store.current().id, "pending", exec, { concurrency: 1, pauseOnError: true });
  assert.deepEqual(sent, ["p1"]);
});

test("同一目标在一批中只出现一次；徽标只数未结束的批次；历史裁剪保留未结束的", () => {
  const b = createBatch("open", [...five, five[0]], 0);
  assert.equal(b.items.length, 5);
  const done: Batch = { ...b, items: b.items.map((it) => ({ ...it, status: "done" as const })) };
  const failed: Batch = { ...b, id: "f", items: b.items.map((it, i) => ({ ...it, status: i === 0 ? ("failed" as const) : ("done" as const) })) };
  assert.equal(openCount([done, failed, b]), 2);
  const many = [failed, ...Array.from({ length: 5 }, (_, i) => ({ ...done, id: `d${i}` }))];
  const kept = trimHistory(many, 3);
  assert.equal(kept.length, 3);
  assert.equal(kept[0].id, "f");
});
