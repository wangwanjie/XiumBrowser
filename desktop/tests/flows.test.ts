// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// docs/27 R7 A15、A16：登录前失败分类与步骤、等待时钟；跨来源转移的逐项结果与说明。

import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyAuthFailure, enrolSteps, recoverySteps, splitRemaining, stepStates, waitClock } from "../src/workspace/authFlow";
import { describeTransfer, runTransfer, summarizeTransfer } from "../src/workspace/transfer";

test("A15：凭据被拒清掉秘密，网络失败保留全部输入，策略拒绝不清秘密", () => {
  assert.deepEqual(classifyAuthFailure({ status: 401 }, "password"), { kind: "credentials", clearSecret: true });
  assert.deepEqual(classifyAuthFailure({ status: 401 }, "code"), { kind: "code", clearSecret: true });
  assert.deepEqual(classifyAuthFailure({ status: 0, message: "Could not reach the server." }, "password"), { kind: "network", clearSecret: false });
  assert.deepEqual(classifyAuthFailure({ status: 503 }, "key"), { kind: "network", clearSecret: false });
  assert.deepEqual(classifyAuthFailure({ status: 400, code: "err.ipNotAllowed" }, "password"), { kind: "policy", clearSecret: false });
  assert.deepEqual(classifyAuthFailure({ status: 400 }, "key"), { kind: "other", clearSecret: true });
  // 没有 status 的错误（Shell 层的字符串）按网络类处理：不清输入，便于重试
  assert.equal(classifyAuthFailure(new Error("x"), "password").clearSecret, false);
});

test("A15：步骤条按顺序标出已完成、当前、未开始", () => {
  assert.deepEqual(
    stepStates(enrolSteps(true), "letter").map((s) => `${s.id}:${s.state}`),
    ["invite:done", "letter:current", "setPassword:todo"],
  );
  assert.deepEqual(enrolSteps(false), ["invite", "setPassword"]);
  assert.deepEqual(recoverySteps("wait"), ["recoveryKey", "wait", "newPassword", "done"]);
  assert.deepEqual(recoverySteps("totp"), ["recoveryKey", "verify", "newPassword", "done"]);
  // 当前步不在列表中：全部视为完成
  assert.ok(stepStates(["a", "b"], "z").every((s) => s.state === "done"));
});

test("A15：恢复等待显示本地绝对时间、时区与不为负的剩余时间", () => {
  const now = Date.parse("2026-12-17T01:00:00Z");
  const c = waitClock("2026-12-18T00:12:00Z", now, "en-US");
  assert.ok(c);
  assert.equal(c.remainingMs, 23 * 3600_000 + 12 * 60_000);
  assert.equal(c.done, false);
  assert.match(c.absolute, /2026/);
  assert.deepEqual(splitRemaining(c.remainingMs), { h: 23, m: 12 });
  // 还差几秒时显示 1 分钟，而不是 0
  assert.deepEqual(splitRemaining(5_000), { h: 0, m: 1 });
  const past = waitClock("2026-12-16T00:00:00Z", now);
  assert.equal(past?.remainingMs, 0);
  assert.equal(past?.done, true);
  assert.equal(waitClock(null, now), null);
  assert.equal(waitClock("not a date", now), null);
});

const rows = [1, 2, 3, 4, 5].map((i) => ({ id: `id-${i}`, name: `环境-${i}` }));

test("A16：部分成功——已移动、两边都在、失败、未尝试分开计数，相加等于目标数", async () => {
  const calls: string[] = [];
  const items = await runTransfer(rows, async (r) => {
    calls.push(r.id);
    if (r.id === "id-2") {
      return { copied: true, sourceRemoved: false, reason: "原件删除失败" };
    }
    if (r.id === "id-3") {
      throw new Error("服务器不可用");
    }
    return { copied: true, sourceRemoved: true, proxyMoved: r.id === "id-1" };
  });
  // 第一步失败即停止：id-4、id-5 从未派发
  assert.deepEqual(calls, ["id-1", "id-2", "id-3"]);
  assert.deepEqual(items.map((i) => i.result), ["moved", "both", "failed", "notTried", "notTried"]);
  const s = summarizeTransfer(items);
  assert.equal(s.moved + s.both + s.failed + s.notTried, s.total);
  assert.equal(s.tone, "partial");
  assert.equal(s.proxyMoved, true);
  assert.equal(items[2].reason, "服务器不可用");
});

test("A16：结果说明按实际返回逐类写出，只写出现的类别", async () => {
  const t = (k: string, v?: Record<string, string | number>) => `${k}${v ? JSON.stringify(v) : ""}`;
  const items = await runTransfer(rows.slice(0, 3), async (r) =>
    r.id === "id-3" ? { copied: true, sourceRemoved: false, reason: "服务器保留" } : { copied: true, sourceRemoved: true },
  );
  const lines = describeTransfer("toLocal", items, "", t);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^xfer\.movedToLocal\{"n":2\}/);
  assert.match(lines[1], /^xfer\.bothToLocal/);
  assert.match(lines[1], /环境-3/);
  assert.equal(summarizeTransfer(items).tone, "partial");
  // 一项都没到目标端：失败
  const none = await runTransfer(rows.slice(0, 2), async () => ({ copied: false, sourceRemoved: false, reason: "x" }));
  assert.equal(summarizeTransfer(none).tone, "failed");
  assert.deepEqual(none.map((i) => i.result), ["failed", "notTried"]);
  // 全部成功
  const all = await runTransfer(rows.slice(0, 2), async () => ({ copied: true, sourceRemoved: true }));
  assert.equal(summarizeTransfer(all).tone, "ok");
});
