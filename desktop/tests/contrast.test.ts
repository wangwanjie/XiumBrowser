// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// docs/27 R3 / A08：令牌对比度自检。直接读 src/styles/tokens.css，
// 按 sRGB 计算深浅两套主题的实际叠加结果。数值改动后此测试即复验。

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { contrast } from "../src/workspace/contrast";

const css = readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8");

/** 取出某个选择器块里的 `--name: value;`。 */
function block(selector: string): Record<string, string> {
  const at = css.indexOf(`${selector} {`);
  assert.ok(at >= 0, `找不到 ${selector}`);
  const body = css.slice(at, css.indexOf("\n}", at));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/--([\w-]+):\s*([^;]+);/g)) {
    out[m[1]] = m[2].trim();
  }
  return out;
}

const dark = block(":root");
const light = { ...dark, ...block(':root[data-theme="light"]') };
const themes = { dark, light } as const;

for (const [name, v] of Object.entries(themes)) {
  const rows = [v.bg, v.surface, v.raised, v.hover, v.selected];

  test(`${name}：正文与次级文字（含表头）在全部表面与选中行上 ≥4.5:1`, () => {
    for (const bg of rows) {
      assert.ok(contrast(v.text, bg) >= 4.5, `text on ${bg}`);
      assert.ok(contrast(v["text-muted"], bg) >= 4.5, `text-muted on ${bg}: ${contrast(v["text-muted"], bg).toFixed(2)}`);
    }
  });

  test(`${name}：主按钮文字在常态与悬停底色上 ≥4.5:1`, () => {
    assert.ok(contrast(v["action-fg"], v["action-bg"]) >= 4.5);
    assert.ok(contrast(v["action-fg"], v["action-hover"]) >= 4.5);
  });

  test(`${name}：状态文字在表面与选中行上 ≥4.5:1`, () => {
    for (const key of ["success-text", "warning-text", "danger-text"]) {
      for (const bg of [v.surface, v.bg, v.selected]) {
        assert.ok(contrast(v[key], bg) >= 4.5, `${key} on ${bg}: ${contrast(v[key], bg).toFixed(2)}`);
      }
    }
    assert.ok(contrast(v["danger-text"], v["danger-bg"]) >= 4.5, "危险按钮文字");
  });

  test(`${name}：焦点环与控件边界 ≥3:1（非文本）`, () => {
    for (const bg of [v.bg, v.surface, v.raised]) {
      assert.ok(contrast(v.focus, bg) >= 3, `focus on ${bg}`);
      assert.ok(contrast(v["control-border"], bg) >= 3, `control-border on ${bg}: ${contrast(v["control-border"], bg).toFixed(2)}`);
    }
    // 主按钮本身相对表面也须可辨（非文本 3:1）
    assert.ok(contrast(v["action-bg"], v.surface) >= 3);
  });
}

test("基线复现：旧深色主按钮白字对橙底 3.81:1、悬停 3.16:1，旧表头 3.79 / 4.10:1（docs/27 §1.2）", () => {
  assert.equal(contrast("#ffffff", "#e0552f").toFixed(2), "3.81");
  assert.equal(contrast("#ffffff", "#ef6640").toFixed(2), "3.16");
  assert.equal(contrast("#6b7480", "#14171c").toFixed(2), "3.79");
  assert.equal(contrast("#767e8a", "#ffffff").toFixed(2), "4.10");
});

test("主色取自图标靛蓝，警告色不再兼任主色", () => {
  assert.notEqual(dark["action-bg"], dark["warning-text"]);
  assert.notEqual(light["action-bg"], light["warning-text"]);
  assert.equal(dark["brand-indigo"].toLowerCase(), "#5b6cff");
  assert.equal(dark["brand-cyan"].toLowerCase(), "#2ed3b7");
  const icon = readFileSync(new URL("../../assets/src/icon.svg", import.meta.url), "utf8");
  assert.ok(icon.includes('fill="#5B6CFF"') && icon.includes('fill="#2ED3B7"'), "图标颜色已变化，请同步令牌");
});
