// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// docs/27 R4 A11：按影响范围放置反馈；旧快照时暂停依赖新锁的接管。

import { test } from "node:test";
import assert from "node:assert/strict";
import { nextRecoveredAt, placeNotices, RECOVERED_VISIBLE_MS, systemEntries, type SystemFacts } from "../src/workspace/notices";
import { profileState } from "../src/profileActions";
import type { Profile } from "../src/api";

const calm: SystemFacts = {
  agentReady: true,
  coreReady: true,
  coreDownloading: false,
  coreStale: false,
  coreVar: false,
  appUpdate: "none",
  serverUpdate: false,
  agentRecoveredAt: null,
};

test("A11：内核下载、更新、Agent 重启同时出现时，全局只占一条阻断提示，其余进活动中心", () => {
  // Agent 断连期间：内核状态未知，只报 Agent；更新照常在活动中心
  const down = systemEntries({ ...calm, agentReady: false, coreReady: false, coreDownloading: true, appUpdate: "installing", serverUpdate: true });
  assert.deepEqual(down.map((e) => e.kind), ["agentDown", "appUpdate", "serverUpdate"]);
  const placed = placeNotices(down);
  assert.equal(placed.global?.kind, "agentDown");
  assert.equal(placed.others, 2);

  // Agent 恢复后：内核缺失（下载中）成为全局那一条；「已恢复」只在活动中心「已结束」
  const back = systemEntries({ ...calm, coreReady: false, coreDownloading: true, appUpdate: "installing", agentRecoveredAt: 1 });
  const p2 = placeNotices(back);
  assert.equal(p2.global?.kind, "coreMissing");
  assert.equal(p2.global?.phase, "running");
  assert.equal(p2.others, 1, "已结束的「Agent 已恢复」不计入待看条数");
  assert.equal(back.find((e) => e.kind === "agentRecovered")?.phase, "finished");

  // 全部恢复：没有全局提示，状态收敛
  assert.deepEqual(placeNotices(systemEntries(calm)), { global: null, others: 0 });
});

test("非阻断的内核更新与下载只在活动中心", () => {
  const e = systemEntries({ ...calm, coreStale: true, coreDownloading: true });
  assert.equal(placeNotices(e).global, null);
  assert.equal(e[0].kind, "coreStale");
  assert.equal(e[0].phase, "running");
});

test("Agent 恢复时间：断连 → 恢复记下时间，保留一段时间后清除；再次断连清除", () => {
  assert.equal(nextRecoveredAt({ ready: false, recoveredAt: null }, true, 1000), 1000);
  assert.equal(nextRecoveredAt({ ready: true, recoveredAt: 1000 }, true, 2000), 1000);
  assert.equal(nextRecoveredAt({ ready: true, recoveredAt: 1000 }, true, 1000 + RECOVERED_VISIBLE_MS + 1), null);
  assert.equal(nextRecoveredAt({ ready: true, recoveredAt: 1000 }, false, 2000), null);
  assert.equal(nextRecoveredAt({ ready: null, recoveredAt: null }, true, 1000), null, "启动时就绪不算恢复");
});

test("旧快照（刷新失败）时不给接管：主动作改为刷新并说明原因", () => {
  const row = {
    id: "p", origin: "team", name: "x", tags: [], status: "", persona_id: "mac", fp_seed: 1, proxy: null,
    timezone: null, languages: null, shared_with: 0, project_id: "pr", project_name: "pr",
    lock: { user_id: "u-other", user_email: "o@example.test", machine_name: "M2", acquired_at: "", expires_at: "" },
    permissions: ["view", "launch", "manage_access"], running: false, last_opened_at: null,
  } as unknown as Profile;
  const ctx = { local: false, userId: "u-me", machine: "M1", personas: null };
  assert.equal(profileState(row, ctx).allowed.takeOver, true);
  const stale = profileState(row, { ...ctx, stale: true });
  assert.equal(stale.allowed.takeOver, false);
  assert.equal(stale.primary, "refresh");
  assert.equal(stale.reason, "row.staleLock");
});
