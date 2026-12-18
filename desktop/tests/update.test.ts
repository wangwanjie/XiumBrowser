// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// 在线更新（Sparkle 式）：跳过 / 稍后 / 手动检查的提示策略，以及更新说明的安全解析。

import { test } from "node:test";
import assert from "node:assert/strict";
import { autoCheckOn, autoDownloadOn, bare, readSkipped, shouldPrompt, showReminder, LEGACY_DISMISSED_KEY, SKIPPED_KEY } from "../src/workspace/updatePolicy";
import { parseNotes } from "../src/workspace/updateNotes";

const avail = (latest: string) => ({ status: "available" as const, latest });

test("自动检查发现新版本时弹窗；已跳过或本次已选稍后的同一版本不再弹", () => {
  assert.equal(shouldPrompt(avail("v0.10.3"), null, null), true);
  assert.equal(shouldPrompt(avail("v0.10.3"), "0.10.3", null), false, "跳过的版本带不带 v 前缀都算同一个");
  assert.equal(shouldPrompt(avail("v0.10.3"), null, "v0.10.3"), false);
});

test("跳过了旧版本，更新的版本照常提示", () => {
  assert.equal(shouldPrompt(avail("v0.10.4"), "v0.10.3", null), true);
});

test("没有更新、未发布、不可达时不弹窗", () => {
  assert.equal(shouldPrompt({ status: "current", latest: "v0.10.2" }, null, null), false);
  assert.equal(shouldPrompt({ status: "unpublished", latest: null }, null, null), false);
  assert.equal(shouldPrompt({ status: "unreachable", latest: null }, null, null), false);
  assert.equal(shouldPrompt(null, null, null), false);
});

test("提醒卡：稍后之后仍保留入口，跳过之后消失", () => {
  assert.equal(showReminder(avail("v0.10.3"), null), true);
  assert.equal(showReminder(avail("v0.10.3"), "v0.10.3"), false);
  assert.equal(showReminder({ status: "current", latest: "v0.10.2" }, null), false);
});

test("读取跳过的版本：新键优先，旧的永久「稍后」键沿用，空串当作没有", () => {
  const store = (o: Record<string, string>) => (k: string) => o[k] ?? null;
  assert.equal(readSkipped(store({ [SKIPPED_KEY]: "v1", [LEGACY_DISMISSED_KEY]: "v0" })), "v1");
  assert.equal(readSkipped(store({ [LEGACY_DISMISSED_KEY]: "v0" })), "v0");
  assert.equal(readSkipped(store({ [LEGACY_DISMISSED_KEY]: "" })), null);
  assert.equal(readSkipped(store({})), null);
});

test("自动检查默认开，自动下载默认关", () => {
  assert.equal(autoCheckOn(() => null), true);
  assert.equal(autoCheckOn((k) => (k.endsWith(".auto") ? "off" : null)), false);
  assert.equal(autoDownloadOn(() => null), false);
  assert.equal(autoDownloadOn(() => "on"), true);
  assert.equal(bare("V1.2.3"), "1.2.3");
});

test("更新说明：标题、列表、段落、粗体与代码；链接只留文字", () => {
  const blocks = parseNotes("## 新增\n- **代理**：支持 `HTTP`\n- 见 [文档](https://x.test)\n\n普通段落\n第二行");
  assert.deepEqual(blocks.map((b) => b.kind), ["h", "li", "li", "p"]);
  assert.deepEqual(blocks[1].inline, [{ text: "代理", bold: true }, { text: "：支持 " }, { text: "HTTP", code: true }]);
  assert.equal(blocks[2].inline.map((i) => i.text).join(""), "见 文档");
  assert.equal(blocks[3].inline.map((i) => i.text).join(""), "普通段落 第二行");
});

test("更新说明：HTML 标签与注释被丢弃，只剩文字", () => {
  const blocks = parseNotes('<!-- hidden -->\n<img src=x onerror=alert(1)>\n- ok<script>alert(1)</script>');
  const text = blocks.map((b) => b.inline.map((i) => i.text).join("")).join("|");
  assert.ok(!text.includes("<"), text);
  assert.ok(!text.includes("hidden"));
  assert.equal(parseNotes(null).length, 0);
});
