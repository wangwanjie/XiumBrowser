// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// docs/27 R7 A19：回收站按来源显示、部分加载与清空保护。

import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyPlan, trashView } from "../src/workspace/trash";

const rows = [
  { id: "l-1", origin: "local" },
  { id: "l-2", origin: "local" },
  { id: "t-1", origin: "team" },
];

test("A19：两侧都读到——完整，可清空全部与任一侧", () => {
  const v = trashView({ rows, local_error: null, team_checked: true, team_error: null });
  assert.equal(v.complete, true);
  assert.deepEqual([v.local.count, v.team.count], [2, 1]);
  assert.equal(emptyPlan(v, "all").rows.length, 3);
  assert.deepEqual(emptyPlan(v, "team").rows.map((r) => r.id), ["t-1"]);
});

test("A19：团队一侧失败——只显示本机、暂停清空全部与团队清空，本机仍可单独清空", () => {
  const v = trashView({ rows: rows.slice(0, 2), local_error: null, team_checked: true, team_error: "503" });
  assert.equal(v.complete, false);
  assert.equal(v.nothing, false);
  assert.equal(v.team.state, "failed");
  assert.deepEqual(emptyPlan(v, "all"), { allowed: false, reason: "incomplete", rows: [] });
  assert.equal(emptyPlan(v, "team").reason, "sideNotLoaded");
  assert.equal(emptyPlan(v, "local").rows.length, 2);
});

test("A19：本机一侧失败、两侧都失败、本机模式与旧版壳", () => {
  const lf = trashView({ rows: rows.slice(2), local_error: "agent down", team_checked: true, team_error: null });
  assert.equal(lf.local.state, "failed");
  assert.equal(emptyPlan(lf, "local").allowed, false);
  assert.equal(emptyPlan(lf, "team").allowed, true);
  const both = trashView({ rows: [], local_error: "a", team_checked: true, team_error: "b" });
  assert.equal(both.nothing, true);
  // 本机模式：团队一侧未查询，不影响完整性
  const solo = trashView({ rows: rows.slice(0, 2), local_error: null, team_checked: false, team_error: null });
  assert.equal(solo.complete, true);
  assert.equal(solo.team.state, "unchecked");
  // 旧版壳：两侧是否读到未知，暂停清空全部
  const legacy = trashView({ rows, local_error: null, team_checked: false, team_error: null, legacy: true });
  assert.equal(legacy.complete, false);
  assert.equal(emptyPlan(legacy, "all").reason, "incomplete");
  // 空的回收站：没有可清的
  assert.equal(emptyPlan(trashView({ rows: [], local_error: null, team_checked: true, team_error: null }), "all").reason, "nothing");
});
