// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// docs/27 R3：工作台空间预算、列预算、虚拟窗口、锚点与结构共享的纯逻辑（A05、A06 的可重复部分）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectorPlacement, mainGutter, navLayout, FOOTER_H, HEADER_H, TITLE_H, TOOLBAR_H } from "../src/workspace/layout";
import { actionsWidthFor, planColumns, tierFor } from "../src/workspace/columns";
import { anchorAt, DENSITY_HEIGHT, maxScrollTop, revealRow, scrollTopFor, virtualWindow, WINDOW_FROM } from "../src/workspace/virtual";
import { reuseRows, reuseValue } from "../src/workspace/rows";

/** 主区内容宽 = 窗宽 − 导航 − 两侧留白；表格容器再扣 2 px 边框。 */
function tableWidth(windowWidth: number, collapsed = false): number {
  return windowWidth - navLayout(windowWidth, collapsed).width - 2 * mainGutter(windowWidth) - 2;
}

test("导航：≥1200 为 208 可折 60；1050–1199 为 176；更窄为 60，展开时覆盖", () => {
  assert.deepEqual([navLayout(1280, false).width, navLayout(1280, true).width], [208, 60]);
  assert.equal(navLayout(1100, false).width, 176);
  assert.equal(navLayout(900, false).width, 60);
  const over = navLayout(900, false, true);
  assert.equal(over.overlay, true);
  assert.equal(over.width, 60, "覆盖展开时不挤占主区");
});

test("A05：两种基线视口的默认列总宽不超过表格可用宽（无横向滚动），且含操作列", () => {
  for (const w of [1280, 900]) {
    const width = tableWidth(w);
    for (const showProject of [true, false]) {
      const plan = planColumns(width, { selectable: true, showProject, actionsWidth: actionsWidthFor(48) });
      assert.ok(plan.minTotal <= width, `${w}: ${plan.minTotal} > ${width}`);
      assert.ok(plan.columns.some((c) => c.id === "actions"), "主动作列始终存在");
    }
  }
});

test("A05：默认密度下完整行数 1280×800 ≥10、900×560 ≥6（固定高度预算）", () => {
  // 标题 52 + 工具 44 + 表头 36 + 底栏 28，外加主区上下留白与表格边框
  const chrome = TITLE_H + TOOLBAR_H + HEADER_H + FOOTER_H;
  const rows = (h: number, gaps: number) => Math.floor((h - chrome - gaps) / DENSITY_HEIGHT.default);
  assert.ok(rows(800, 24) >= 10);
  assert.ok(rows(560, 24) >= 6, "最小高度下总垂直空隙控制在 24 以内");
});

test("列预算按容器宽度分档：≥1000 / 760–999 / 580–759 / <580", () => {
  assert.equal(tierFor(1030), "wide");
  assert.equal(tierFor(814), "medium");
  assert.equal(tierFor(600), "narrow");
  assert.equal(tierFor(500), "compact");
  const wide = planColumns(1030, { selectable: true, showProject: true });
  assert.deepEqual(wide.columns.map((c) => c.id), ["select", "name", "project", "network", "status", "lastOpened", "actions"]);
  const inProject = planColumns(1030, { selectable: true, showProject: false });
  assert.ok(!inProject.columns.some((c) => c.id === "project"), "项目内省略项目列");
  const medium = planColumns(814, { selectable: true, showProject: true });
  assert.equal(medium.projectInName, true, "项目并入名称第二行");
  assert.ok(medium.columns.some((c) => c.id === "lastOpened"), "剩余 ≥116 时加回上次打开");
  const tight = planColumns(770, { selectable: true, showProject: true });
  assert.ok(!tight.columns.some((c) => c.id === "lastOpened"), "剩余不足 116 时省略上次打开");
  const narrow = planColumns(600, { selectable: true, showProject: true });
  assert.equal(narrow.showTags, false);
  const compact = planColumns(500, { selectable: true, showProject: true });
  assert.deepEqual(compact.columns.map((c) => c.id), ["select", "name", "actions"]);
  assert.equal(compact.summaryLine, true);
});

test("长译文让操作列变宽时逐档退让，主动作仍可见且不横滚", () => {
  const width = 770;
  const plan = planColumns(width, { selectable: true, showProject: true, actionsWidth: 170 });
  assert.ok(plan.minTotal <= width);
  assert.equal(plan.columns.find((c) => c.id === "actions")?.width, 170);
});

test("检查器：表格还能保留 ≥760 时并排 352，否则覆盖 min(400, 92vw)", () => {
  assert.deepEqual(inspectorPlacement(1200, 1440), { mode: "side", width: 352 });
  assert.deepEqual(inspectorPlacement(1032, 1280), { mode: "overlay", width: 400 });
  assert.deepEqual(inspectorPlacement(400, 420), { mode: "overlay", width: 386 });
});

test("A06：149 / 150 行整表渲染，151 行起窗口化", () => {
  for (const n of [149, 150]) {
    const w = virtualWindow({ count: n, rowHeight: 56, scrollTop: 0, viewport: 600 });
    assert.equal(w.windowed, false);
    assert.equal(w.end, n);
  }
  const w = virtualWindow({ count: 151, rowHeight: 56, scrollTop: 0, viewport: 600 });
  assert.equal(w.windowed, true);
  assert.equal(w.start, 0);
  assert.ok(w.end < 40, "首帧只挂载一屏加缓冲");
  assert.equal(WINDOW_FROM, 150);
});

test("A06：固定行高下占位精确，任意滚动位置不出现断带", () => {
  const count = 2000;
  const h = DENSITY_HEIGHT.default;
  for (const top of [0, 1, 55, 56, 5000, 111_944, count * h]) {
    const w = virtualWindow({ count, rowHeight: h, scrollTop: top, viewport: 640 });
    // 占位 + 已渲染行高 = 总高
    assert.equal(w.padTop + (w.end - w.start) * h + w.padBottom, count * h);
    // 视口完全被已渲染行覆盖
    const visibleFirst = Math.floor(Math.min(top, count * h - 1) / h);
    assert.ok(w.start <= visibleFirst && w.end >= Math.min(count, visibleFirst + Math.ceil(640 / h)), `top=${top}`);
  }
});

test("A06：数据减少时范围夹紧到新行数", () => {
  const w = virtualWindow({ count: 160, rowHeight: 56, scrollTop: 2000 * 56, viewport: 600 });
  assert.ok(w.end <= 160 && w.start < w.end);
  assert.equal(w.padBottom, (160 - w.end) * 56);
  assert.equal(maxScrollTop(160, 56, 600, 36), 160 * 56 + 36 - 600);
});

test("A06：切换密度按顶部环境键与行内比例保留锚点", () => {
  const keys = Array.from({ length: 300 }, (_, i) => `team:id-${i}`);
  const a = anchorAt(100 * 56 + 28, 56, keys);
  assert.deepEqual(a, { key: "team:id-100", ratio: 0.5 });
  assert.equal(scrollTopFor(a, 40, keys), 100 * 40 + 20);
  assert.equal(scrollTopFor(a, 64, keys), 100 * 64 + 32);
});

test("A06：静置刷新上方插入行时按键找回同一行；锚点行消失返回 null", () => {
  const keys = Array.from({ length: 300 }, (_, i) => `local:id-${i}`);
  const a = anchorAt(50 * 56, 56, keys);
  const inserted = ["local:new-1", "local:new-2", ...keys];
  assert.equal(scrollTopFor(a, 56, inserted), 52 * 56);
  assert.equal(scrollTopFor(a, 56, keys.filter((k) => k !== a!.key)), null);
});

test("键盘移动：目标行藏在粘性表头下或视口外时滚到完整可见", () => {
  // 视口 400、表头 36：可放 364 px 行
  assert.equal(revealRow(18, 56, 1000, 400, 36), 1000, "已可见不动");
  assert.equal(revealRow(5, 56, 1000, 400, 36), 280);
  assert.equal(revealRow(30, 56, 1000, 400, 36), 31 * 56 - 364);
});

test("结构共享：内容未变返回上一轮数组；只替换变化的行", () => {
  const a = [{ id: "1", n: 1 }, { id: "2", n: 2 }];
  const same = reuseRows(a, [{ id: "1", n: 1 }, { id: "2", n: 2 }], (r) => r.id);
  assert.equal(same, a);
  const next = reuseRows(a, [{ id: "1", n: 1 }, { id: "2", n: 3 }], (r) => r.id);
  assert.notEqual(next, a);
  assert.equal(next[0], a[0], "未变的行沿用旧引用");
  assert.notEqual(next[1], a[1]);
  const reordered = reuseRows(a, [{ id: "2", n: 2 }, { id: "1", n: 1 }], (r) => r.id);
  assert.notEqual(reordered, a, "顺序变化要触发渲染");
  assert.equal(reordered[0], a[1]);
  const shell = { mode: "team", ok: true };
  assert.equal(reuseValue(shell, { mode: "team", ok: true }), shell);
});
