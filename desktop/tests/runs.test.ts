// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// docs/27 R7 A17、A18：自动化运行与活动批次的对应、日志脱敏；更新失败分类。

import { test } from "node:test";
import assert from "node:assert/strict";
import { applyJob, redactLines, requestRunFocus, takeRunFocus, targetNames } from "../src/workspace/automationRuns";
import { countItems, createBatch, type Batch } from "../src/workspace/batches";
import { classifyUpdateFailure, retryable } from "../src/workspace/updateFailure";

const MARK = "XB-SECRET-MARKER-7f3a";

function tracked(): Batch {
  const b = createBatch("automation", [{ key: "team:id-1", label: "商店验收-1" }, { key: "local:id-2", label: "回归检查-2" }], 0);
  return { ...b, active: true, meta: { jobId: "job-1", title: "站点巡检" }, items: b.items.map((it) => ({ ...it, status: "running", runs: 1 })) };
}

test("A17：批次各项跟随任务状态，计数相加等于目标数；状态未变时返回同一对象", () => {
  const b = tracked();
  const same = applyJob(b, { id: "job-1", status: "running", logs: [] }, 1);
  assert.equal(same, b);
  const done = applyJob(b, { id: "job-1", status: "finished", logs: [] }, 2);
  assert.equal(done.active, false);
  assert.equal(countItems(done).done, 2);
  const stopped = applyJob(b, { id: "job-1", status: "stopped", logs: [] }, 3);
  assert.equal(countItems(stopped).cancelled, 2);
  const missing = applyJob(b, null, 4, "未知");
  assert.equal(countItems(missing).failed, 2);
  assert.equal(missing.items[0].error, "未知");
});

test("A17：失败原因与日志脱敏——代理认证段、密钥参数与长串不透明数据都不出现", () => {
  const b = tracked();
  const failed = applyJob(b, { id: "job-1", status: "failed", error: `via socks5://bob:${MARK}@exit.example.test:1080 (https://c.example.test/ip?token=${MARK})`, logs: [] }, 5);
  assert.equal(countItems(failed).failed, 2);
  assert.ok(!failed.items[0].error!.includes(MARK));
  assert.match(failed.items[0].error!, /exit\.example\.test:1080/);
  // 没有 error 字段时取最后一行错误日志
  const fromLog = applyJob(b, { id: "job-1", status: "failed", logs: ["ok", `[err] http://u:${MARK}@192.0.2.1:8080 refused`] }, 6);
  assert.ok(fromLog.items[0].error!.startsWith("[err] http://•••@192.0.2.1:8080"));
  const lines = redactLines([`Navigating to https://shop.example.test/login?session=${MARK}`, "plain line"]);
  assert.deepEqual(lines, ["Navigating to https://shop.example.test/login?session=•••", "plain line"]);
});

test("A17：任务环境写名字，不在当前列表的保留 ID；从活动中心回到运行记录只取一次", () => {
  assert.deepEqual(targetNames(["id-1", "x-9"], [{ id: "id-1", name: "商店验收-1" }]), ["商店验收-1", "x-9"]);
  requestRunFocus("job-7");
  assert.equal(takeRunFocus(), "job-7");
  assert.equal(takeRunFocus(), null);
});

test("A18：更新失败分类——签名优先、按最后阶段区分下载与安装；签名未通过不给重试", () => {
  assert.equal(classifyUpdateFailure("downloading", "error sending request for url (https://x): connection reset"), "download");
  assert.equal(classifyUpdateFailure("downloading", "signature verification failed"), "signature");
  assert.equal(classifyUpdateFailure("installing", "failed to move bundle"), "install");
  assert.equal(classifyUpdateFailure("checking", "timed out"), "download");
  assert.equal(classifyUpdateFailure("checking", "something odd"), "other");
  assert.equal(retryable("signature"), false);
  assert.equal(retryable("download"), true);
});
