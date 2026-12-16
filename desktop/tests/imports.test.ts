// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// docs/27 R5 A14：CSV 错误行与重复项分开列出；批量创建中途失败只重试已确认失败项；结果未知先核对。

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Field } from "../src/csv";
import {
  applyReconcile,
  countItems,
  createBatch,
  markSkipped,
  runBatch,
  type Batch,
  type BatchStore,
  type ItemOutcome,
} from "../src/workspace/batches";
import { analyzeCsv, bulkOutcomes, cloneName, planCounts, rowsToImport, templateName, verdictsByName } from "../src/workspace/imports";

const fields: (Field | null)[] = ["name", "proxy", "tags", "timezone", "start_urls"];
const data = [
  ["R5 导入-1", "203.0.113.7:8080", "a", "Europe/Berlin", "https://a.example.test"],
  ["R5 导入-2", "", "b", "Mars/Base", ""],
  ["R5 导入-1", "", "c", "", ""],
  ["环境-5", "", "d", "", ""],
  ["R5 导入-3", "", "e", "", "not a url"],
  ["R5 导入-4", "", "f", "", ""],
];
const ctx = {
  hasHeader: true,
  fields,
  accounts: false,
  existingNames: ["环境-5"],
  personas: new Set(["mac-chrome"]),
  timeZones: new Set(["Europe/Berlin", "Asia/Tokyo"]),
  unnamed: (n: number) => `Row ${n}`,
};

test("A14：CSV 错误行（源行、字段、原因）与重复项（同文件同名、与已有环境同名）分开列出", () => {
  const plans = analyzeCsv(data, ctx);
  assert.deepEqual(
    plans.map((p) => [p.row, p.kind, p.issues.map((i) => `${i.field}:${i.reason}`).join(",")]),
    [
      [2, "valid", ""],
      [3, "invalid", "timezone:imp.badTimezone"],
      [4, "duplicate", "name:imp.dupRow"],
      [5, "duplicate", "name:imp.dupExisting"],
      [6, "invalid", "start_urls:imp.badUrl"],
      [7, "valid", ""],
    ],
  );
  assert.equal(plans[2].issues[0].vars?.row, 2, "重复项指出与哪一行同名");
  assert.deepEqual(planCounts(plans), { valid: 2, invalid: 2, duplicate: 2 });
  // 默认只导入有效行；明确选择后才带上重复行，错误行始终不导入。
  assert.deepEqual(rowsToImport(plans, false).map((p) => p.row), [2, 7]);
  assert.deepEqual(rowsToImport(plans, true).map((p) => p.row), [2, 4, 5, 7]);
});

test("A14：账号行按账号去重；未知机型是错误行", () => {
  const plans = analyzeCsv(
    [
      ["acc1", "pw", "ghost-device"],
      ["acc2", "pw", ""],
      ["acc2", "pw2", ""],
    ],
    { ...ctx, fields: ["login", "password", "persona"], accounts: true, existingNames: [] },
  );
  assert.deepEqual(plans.map((p) => [p.kind, p.issues[0]?.reason ?? ""]), [
    ["invalid", "imp.badPersona"],
    ["valid", ""],
    ["duplicate", "imp.dupLogin"],
  ]);
});

test("A14：命名与 agent / 桌面壳一致（预览、重试、核对用同一个名字）", () => {
  assert.equal(templateName("Shop {n}", 7), "Shop 7");
  assert.equal(templateName("Shop", 7), "Shop 7");
  assert.equal(templateName("  ", 3), "Profile 3");
  assert.equal(cloneName("", "源", 1, 1), "源 copy");
  assert.equal(cloneName("", "源", 2, 3), "源 copy 2");
  assert.equal(cloneName("复制品", "源", 1, 1), "复制品");
  assert.equal(cloneName("复制品", "源", 2, 3), "复制品 2");
  assert.equal(cloneName("复制品 {n}", "源", 2, 3), "复制品 2");
});

function memoryStore(b: Batch): BatchStore & { current: () => Batch } {
  let cur = b;
  let clock = 1000;
  return {
    get: (id) => (id === cur.id ? cur : undefined),
    put: (next) => {
      cur = next;
    },
    now: () => ++clock,
    alive: () => true,
    current: () => cur,
  };
}

test("A14：从模板批量创建 5 个、第 3 个失败——只重试失败项，已完成的不再派发", async () => {
  const keys = [1, 2, 3, 4, 5].map((i) => ({ key: `n-${i}`, label: templateName("店铺 {n}", i) }));
  const store = memoryStore(createBatch("create", keys, 1, { target: "本机", source: "模板「店铺模板」" }));
  const first = bulkOutcomes(5, { failed: [{ n: 3, error: "数据库忙" }] });
  const single: string[] = [];
  const firstRound = new Set(keys.map((k) => k.key));
  const exec = async (key: string): Promise<ItemOutcome> => {
    if (firstRound.delete(key)) {
      return first.get(Number(key.slice(2)))!;
    }
    single.push(key);
    return { ok: true };
  };
  await runBatch(store, store.current().id, "pending", exec, { concurrency: 5, pauseOnError: false });
  let c = countItems(store.current());
  assert.deepEqual([c.done, c.failed, c.pending], [4, 1, 0]);
  assert.equal(store.current().target, "本机");
  await runBatch(store, store.current().id, "failed", exec, { concurrency: 5, pauseOnError: false });
  c = countItems(store.current());
  assert.deepEqual([c.done, c.failed], [5, 0]);
  assert.deepEqual(single, ["n-3"], "重试只派发失败项");
});

test("A14：整次调用超时——全部结果未知；核对后找到的记为完成、没有的记为失败，重试只含后者", async () => {
  const keys = [1, 2, 3, 4].map((i) => ({ key: `n-${i}`, label: templateName("店铺 {n}", i) }));
  const store = memoryStore(createBatch("create", keys, 1));
  await runBatch(store, store.current().id, "pending", async () => ({ ok: false, error: "the agent did not answer", unknown: true }), {
    concurrency: 4,
    pauseOnError: false,
  });
  let c = countItems(store.current());
  assert.deepEqual([c.unknown, c.failed], [4, 0]);
  // 「只重试失败项」此时没有可派发的项：结果未知不算失败。
  const sent: string[] = [];
  await runBatch(store, store.current().id, "failed", async (k) => {
    sent.push(k);
    return { ok: true };
  }, { concurrency: 1, pauseOnError: false });
  assert.deepEqual(sent, []);
  // 核对：存储里新出现了 店铺 1、3、4（店铺 2 没写入）；旧的同名记录不被认领。
  const list = [
    { id: "old", name: "店铺 1" },
    { id: "a", name: "店铺 1" },
    { id: "b", name: "店铺 3" },
    { id: "c", name: "店铺 4" },
  ];
  const verdicts = verdictsByName(new Map(keys.map((k) => [k.key, k.label])), list, new Set(["old"]), new Set(), { found: "已建好", absent: "没有建成" });
  store.put(applyReconcile(store.current(), verdicts, 2));
  c = countItems(store.current());
  assert.deepEqual([c.done, c.failed, c.unknown], [3, 1, 0]);
  await runBatch(store, store.current().id, "failed", async (k) => {
    sent.push(k);
    return { ok: true };
  }, { concurrency: 1, pauseOnError: false });
  assert.deepEqual(sent, ["n-2"]);
  assert.equal(countItems(store.current()).done, 4);
});

test("A14：导入预览里跳过的行带原因写进批次，计数相加等于总行数", () => {
  const b = markSkipped(createBatch("import", [1, 2, 3].map((i) => ({ key: `row-${i}`, label: `第 ${i} 行` })), 1), [{ key: "row-2", reason: "时区无效" }], 2);
  const c = countItems(b);
  assert.deepEqual([c.skipped, c.pending, c.total], [1, 2, 3]);
  assert.equal(b.items[1].error, "时区无效");
});
