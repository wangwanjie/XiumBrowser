// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// docs/27 R7 A17：扩展与书签的作用范围、排除项、分组与未保存修改。

import { test } from "node:test";
import assert from "node:assert/strict";
import { describeRange, effectiveTargets, groupItems, groupState, isDirty, scopeSummary, toggleMany, type PickItem } from "../src/workspace/scope";

const item = (id: string, over: Partial<PickItem> = {}): PickItem => ({
  id,
  name: `环境-${id}`,
  group: "local:p1",
  groupLabel: "本地调试",
  origin: "local",
  running: false,
  editable: true,
  ...over,
});

const items: PickItem[] = [
  item("1"),
  item("2", { running: true }),
  item("3", { group: "team:p2", groupLabel: "产品验收", origin: "team" }),
  item("4", { group: "team:p2", groupLabel: "产品验收", origin: "team", editable: false }),
];

test("A17：范围按本机 / 团队计数，已打开单列，无编辑权与列表外的旧选择列为排除项", () => {
  const chosen = new Set(["1", "2", "3", "4", "gone"]);
  const s = scopeSummary(items, chosen);
  assert.equal(s.total, 3);
  assert.equal(s.local, 2);
  assert.equal(s.team, 1);
  assert.equal(s.open, 1);
  assert.deepEqual(s.noEdit.map((i) => i.id), ["4"]);
  assert.equal(s.outside, 1);
  // 提交的目标不含无编辑权、列表外、复制来源
  assert.deepEqual(effectiveTargets(items, chosen, new Set(["1"])), ["2", "3"]);
});

test("A17：换项目（列表只剩一个项目）时范围写项目名，全部环境时写项目数", () => {
  assert.deepEqual(describeRange(items.slice(0, 2)), { kind: "project", name: "本地调试", n: 2 });
  assert.deepEqual(describeRange(items), { kind: "all", projects: 2, n: 4 });
});

test("A17：分组筛选逐词包含；分组勾选只动可编辑项，保留列表外的旧选择", () => {
  const g = groupItems(items, "产品 环境-3");
  assert.equal(g.length, 1);
  assert.deepEqual(g[0].items.map((i) => i.id), ["3"]);
  const all = groupItems(items, "");
  assert.deepEqual(all.map((x) => x.key), ["local:p1", "team:p2"]);
  const next = toggleMany(new Set(["gone"]), all[1].items, true);
  assert.deepEqual([...next].sort(), ["3", "gone"]);
  assert.equal(groupState(all[1], next), "all");
  assert.equal(groupState(all[0], next), "none");
  assert.equal(groupState(all[0], new Set(["1"])), "some");
});

test("A17：撤销编辑——结构相同即无修改，顺序变化算修改", () => {
  const saved = { name: "a", nodes: [{ title: "x" }, { title: "y" }], profiles: ["1"] };
  assert.equal(isDirty(saved, structuredClone(saved)), false);
  assert.equal(isDirty(saved, { ...saved, nodes: [saved.nodes[1], saved.nodes[0]] }), true);
  assert.equal(isDirty(saved, { ...saved, profiles: ["1", "2"] }), true);
});
