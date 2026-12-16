// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// docs/27 R4 A09：请求分区、合并、过期丢弃、会话切换与失败分类。

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accepts,
  classifyFailure,
  createCoalescer,
  createRefresher,
  looksLikeWake,
  partitionKey,
  sessionChanged,
  snapshotAfterFailure,
  type SessionIdentity,
} from "../src/workspace/requestScope";

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

test("A09：慢项目 A、快项目 B，A 最后返回——A 的结果和错误都被丢弃，只显示 B", async () => {
  const r = createRefresher();
  let shown: string[] = [];
  let error: string | null = null;
  let current = partitionKey(1, "profiles", { origin: "team", projectId: "A" });
  const slowA = deferred<string[]>();
  const fastB = deferred<string[]>();

  // 显示层：每轮返回时核对分区，过期的结果（含错误）丢弃并计数。
  const load = (partition: string, p: Promise<string[]>) =>
    r.run(partition, () => p, true).then(
      (rows) => {
        if (accepts({ epoch: 1, partition: current }, { epoch: 1, partition })) {
          shown = rows;
          error = null;
        } else {
          r.drop();
        }
      },
      (e) => {
        if (accepts({ epoch: 1, partition: current }, { epoch: 1, partition })) {
          error = String(e);
        } else {
          r.drop();
        }
      },
    );

  const a = load(current, slowA.promise);
  // 用户切到 B
  current = partitionKey(1, "profiles", { origin: "team", projectId: "B" });
  const b = load(current, fastB.promise);
  fastB.resolve(["b1", "b2"]);
  await b;
  assert.deepEqual(shown, ["b1", "b2"]);
  // A 最后返回：失败也一样丢弃
  slowA.reject(new Error("A 超时"));
  await a;
  assert.deepEqual(shown, ["b1", "b2"]);
  assert.equal(error, null, "过期请求的错误不显示");
  assert.equal(r.stats.dropped, 1);
});

test("同一分区同时只发一轮：定时轮询并入在途一轮，手动刷新排队并合并成一轮", async () => {
  const r = createRefresher();
  const key = partitionKey(1, "profiles");
  let calls = 0;
  const gates: ReturnType<typeof deferred<number>>[] = [];
  const fn = () => {
    calls += 1;
    const d = deferred<number>();
    gates.push(d);
    return d.promise;
  };
  const first = r.run(key, fn, false);
  const tick = r.run(key, fn, false);
  assert.equal(calls, 1, "定时轮询不另发");
  const m1 = r.run(key, fn, true);
  const m2 = r.run(key, fn, true);
  const m3 = r.run(key, fn, true);
  assert.equal(calls, 1, "手动刷新排在在途一轮之后");
  gates[0].resolve(1);
  assert.equal(await first, 1);
  assert.equal(await tick, 1);
  await new Promise((res) => setTimeout(res, 0));
  assert.equal(calls, 2, "三次手动刷新合并为一轮");
  gates[1].resolve(2);
  assert.deepEqual(await Promise.all([m1, m2, m3]), [2, 2, 2]);
  assert.equal(r.stats.started, 2);
  assert.equal(r.busy(key), false);
});

test("不同分区互不阻塞", () => {
  const r = createRefresher();
  let calls = 0;
  const never = () => {
    calls += 1;
    return new Promise<never>(() => {});
  };
  void r.run(partitionKey(1, "profiles", { origin: "team", projectId: "A" }), never, false);
  void r.run(partitionKey(1, "profiles", { origin: "team", projectId: "B" }), never, false);
  void r.run(partitionKey(1, "shared"), never, false);
  void r.run(partitionKey(1, "shell"), never, false);
  assert.equal(calls, 4);
});

test("会话切换：注销、换账号、换组织算新会话；启动时账号从未知到已知不算", () => {
  const base: SessionIdentity = { mode: "team", server: "https://a", signedIn: true, orgId: null, userId: null };
  const known = { ...base, orgId: "o1", userId: "u1" };
  assert.equal(sessionChanged(base, known), false, "启动加载账号");
  assert.equal(sessionChanged(known, { ...known, userId: "u2" }), true, "换账号");
  assert.equal(sessionChanged(known, { ...known, orgId: "o2" }), true, "换组织");
  assert.equal(sessionChanged(known, { ...known, signedIn: false, orgId: null, userId: null }), true, "注销");
  assert.equal(sessionChanged(known, { ...known, server: "https://b" }), true, "换服务器");
  assert.equal(sessionChanged(known, { ...known, mode: "local" }), true, "切到本机模式");
  assert.equal(sessionChanged(known, known), false);
  assert.equal(sessionChanged(null, known), false);
});

test("旧代次的结果不被采纳", () => {
  const p = partitionKey(1, "shared");
  assert.equal(accepts({ epoch: 2, partition: partitionKey(2, "shared") }, { epoch: 1, partition: p }), false);
  assert.equal(accepts({ epoch: 1, partition: p }, { epoch: 1, partition: p }), true);
});

test("失败分类：401 注销、403/404 失去权限立即清空，其余保留带时间的旧快照", () => {
  assert.equal(classifyFailure({ status: 401 }), "signedOut");
  assert.equal(classifyFailure({ status: 403 }), "forbidden");
  assert.equal(classifyFailure({ status: 503 }), "transient");
  assert.equal(classifyFailure(new Error("network")), "transient");
  const part = partitionKey(1, "profiles");
  const snap = { partition: part, data: ["a"], at: 100, failedAt: null, failure: null };
  const kept = snapshotAfterFailure(snap, part, "transient", "超时", 200, [] as string[]);
  assert.deepEqual([kept.data, kept.at, kept.failedAt], [["a"], 100, 200]);
  const cleared = snapshotAfterFailure(snap, part, "forbidden", "无权", 200, [] as string[]);
  assert.deepEqual(cleared.data, []);
  // 别的分区的旧快照不能当作本分区的数据
  const other = snapshotAfterFailure(snap, partitionKey(1, "profiles", { origin: "team", projectId: "B" }), "transient", "超时", 200, [] as string[]);
  assert.deepEqual(other.data, []);
});

test("唤醒检测与合并调度：多次触发只执行一次", async () => {
  assert.equal(looksLikeWake(0, 5_100, 5_000), false);
  assert.equal(looksLikeWake(0, 60_000, 5_000), true);
  let runs = 0;
  const c = createCoalescer(() => {
    runs += 1;
  }, 5);
  c.trigger();
  c.trigger();
  c.trigger();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(runs, 1);
  c.trigger();
  c.cancel();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(runs, 1);
});
