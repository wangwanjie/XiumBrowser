// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// docs/27 R1 验收用例 A01–A04 的可重复部分（纯逻辑）。
// 运行：npm test（Node 内置测试器，无额外依赖）。数据全部虚构。

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Profile, Perm } from "../src/api";
import {
  createOpGate,
  isOpenHere,
  listEmptyState,
  planBatch,
  profileKey,
  profileState,
  reasonText,
  reconcileSelection,
  sameLock,
  selectionSummary,
  toggleAllKeys,
  type ActionContext,
} from "../src/profileActions";
import { filterProfiles } from "../src/profileFilter";

const ME = "u-me";
const MACHINE = "Lab-Mac";
const ALL: Perm[] = [
  "view", "launch", "edit_profile", "edit_fingerprint", "edit_proxy",
  "reveal_secrets", "export_cookies", "create_profile", "delete_profile", "manage_access",
];
const PERSONAS = new Set(["mac-chrome"]);

function lock(user: string, machine: string, at = "2026-12-16T06:00:00Z"): Profile["lock"] {
  return { user_id: user, user_email: `${user}@example.test`, machine_name: machine, acquired_at: at, expires_at: "2026-12-16T07:00:00Z" };
}

function row(over: Partial<Profile> & { id: string; name: string }): Profile {
  return {
    origin: "local",
    shared_with: 0,
    project_id: "p1",
    project_name: "产品验收",
    tags: ["本周", "验收"],
    status: "testing",
    persona_id: "mac-chrome",
    fp_seed: 1,
    proxy: { id: "x1", name: "测试网络 1", kind: "http", display: "192.0.2.1:8080", has_rotation: false, country: null, last_ip: null, last_timezone: null },
    timezone: null,
    languages: null,
    lock: null,
    permissions: ALL,
    running: false,
    last_opened_at: null,
    ...over,
  } as Profile;
}

/** docs/27 §1.1 样本：团队模式、owner、两个项目各 6 个环境，本机与团队交替。
 *  第一行是本人在本机持锁的团队环境（running=false）；第二行空闲本机；第四行运行中本机。 */
function sample(): Profile[] {
  const rows: Profile[] = [];
  for (let i = 1; i <= 12; i++) {
    const team = i % 2 === 1;
    rows.push(row({
      id: `id-${i}`,
      name: i === 1 ? "商店验收-1" : i === 2 ? "回归检查-2" : `环境-${i}`,
      origin: team ? "team" : "local",
      project_id: i <= 6 ? "p1" : "p2",
      lock: i === 1 ? lock(ME, MACHINE) : null,
      running: i === 4,
    }));
  }
  return rows;
}

const ctx = (over: Partial<ActionContext> = {}): ActionContext => ({
  local: false, userId: ME, machine: MACHINE, personas: PERSONAS, ...over,
});

// ---------------------------------------------------------------- A01

test("A01 基线复现：旧公式在混合样本上自相矛盾", () => {
  const rows = sample();
  const first = rows[0];
  // 旧行按钮：isOpenHere → 关闭
  assert.equal(isOpenHere(first, ctx()), true);
  // 旧筛选计数与旧批量都直接读 running
  assert.equal(rows.filter((p) => p.running).length, 1, "旧筛选显示「已打开（1）」");
  assert.equal(first.running, false, "旧批量把第一行算进「打开 1 个」");
});

test("A01 行、筛选、批量、命令面板对第一行给出同一结论", () => {
  const rows = sample();
  const states = rows.map((p) => profileState(p, ctx()));
  const openHere = states.filter((s) => s.presence === "openHere");
  assert.equal(openHere.length, 2, "本机使用中为 2");
  // 行
  assert.equal(states[0].presence, "openHere");
  assert.equal(states[0].primary, "close");
  // 批量：勾第一行
  const plan = planBatch([rows[0]], ctx());
  assert.deepEqual(plan.close.map((p) => p.id), ["id-1"], "批量提供关闭 1 个");
  assert.equal(plan.open.length, 0);
  // 第四行（运行中本机）同样是关闭
  assert.equal(states[3].primary, "close");
  // 第二行空闲本机：打开
  assert.equal(states[1].primary, "open");
});

test("A01 「已打开」筛选与行状态同源：团队本机锁计入", () => {
  const shown = filterProfiles(sample(), { query: "", tag: "", stage: "", openOnly: true }, ctx());
  assert.deepEqual(shown.map((p) => p.id), ["id-1", "id-4"]);
});

test("A03 搜索只剩 B 时可见集合只有 B", () => {
  const shown = filterProfiles(sample(), { query: "回归检查-2", tag: "", stage: "", openOnly: false }, ctx());
  assert.deepEqual(shown.map((p) => p.id), ["id-2"]);
  assert.equal(filterProfiles(sample(), { query: "无匹配项", tag: "", stage: "", openOnly: false }, ctx()).length, 0);
});

test("A01 批量三组互不相交且合计等于所选", () => {
  const rows = sample();
  rows[2] = { ...rows[2], lock: lock("u-colleague", "QA-Mac") };
  const plan = planBatch(rows, ctx());
  assert.equal(plan.open.length + plan.close.length + plan.skipped.length, rows.length);
  assert.deepEqual(plan.skipped.map((s) => s.profile.id), ["id-3"]);
  assert.equal(plan.skipped[0].state.presence, "elsewhere");
});

// ---------------------------------------------------------------- A02

test("A02 本人在另一台机器持锁：他处使用，不显示关闭", () => {
  const p = row({ id: "a", name: "a", origin: "team", lock: lock(ME, "Home-PC") });
  const s = profileState(p, ctx());
  assert.equal(s.presence, "elsewhere");
  assert.equal(s.allowed.close, false);
  assert.equal(s.allowed.takeOver, true, "owner 有 manage_access，可单独确认接管");
});

test("A02 同事持锁且无接管权限：说明原因，批量跳过", () => {
  const p = row({ id: "b", name: "b", origin: "team", lock: lock("u-colleague", "QA-Mac"), permissions: ["view", "launch"] });
  const s = profileState(p, ctx());
  assert.equal(s.presence, "elsewhere");
  assert.equal(s.primary, "none");
  assert.equal(s.reason, "row.askThem");
  assert.equal(planBatch([p], ctx()).skipped.length, 1);
});

test("A02 接管同样受启动条件约束", () => {
  const p = row({ id: "b2", name: "b2", origin: "team", lock: lock("u-colleague", "QA-Mac"), persona_id: "gone" });
  assert.equal(profileState(p, ctx()).allowed.takeOver, false);
});

test("A02 无启动权限：需要处理，原因为缺少权限", () => {
  const p = row({ id: "c", name: "c", origin: "team", permissions: ["view", "edit_profile"] });
  const s = profileState(p, ctx());
  assert.equal(s.presence, "needsFix");
  assert.equal(s.reason, "row.noLaunchPerm");
  assert.equal(s.allowed.open, false);
  assert.equal(s.allowed.edit, true, "编辑权限单独判断");
});

test("A02 设备校验阻断：可修复者得到修复入口，其他人只看原因", () => {
  const p = row({ id: "d", name: "d", persona_id: "gone" });
  const editor = profileState(p, ctx());
  assert.equal(editor.presence, "needsFix");
  assert.equal(editor.reason, "row.fixFirst");
  assert.equal(editor.primary, "fix");
  const viewer = profileState({ ...p, origin: "team", permissions: ["view", "launch"] }, ctx());
  assert.equal(viewer.primary, "none");
});

test("A02 本机使用中即使设备校验阻断也保留关闭", () => {
  const p = row({ id: "e", name: "e", persona_id: "gone", running: true });
  const s = profileState(p, ctx());
  assert.equal(s.presence, "openHere");
  assert.equal(s.allowed.close, true);
});

test("A02 本机环境缺代理：需要处理；允许直连则可打开", () => {
  const p = row({ id: "f", name: "f", proxy: null });
  assert.equal(profileState(p, ctx()).reason, "row.noProxy");
  assert.equal(profileState({ ...p, allow_no_proxy: true }, ctx()).presence, "available");
});

test("A02 身份未加载时团队锁待核对", () => {
  const p = row({ id: "g", name: "g", origin: "team", lock: lock(ME, MACHINE) });
  const s = profileState(p, ctx({ userId: undefined }));
  assert.equal(s.presence, "verifying");
  assert.equal(s.primary, "refresh");
});

test("A02 重复启动只放行一次；在途时整行等待", () => {
  const gate = createOpGate();
  const k = profileKey(sample()[1]);
  assert.equal(gate.begin(k, "launch"), true);
  assert.equal(gate.begin(k, "launch"), false, "双击的第二次被拦下");
  assert.equal(gate.begin("local:other", "launch"), true, "其他行不受影响");
  const s = profileState(sample()[1], ctx({ pending: new Map([[k, "launch"]]) }));
  assert.equal(s.presence, "pending");
  assert.equal(s.allowed.open, false);
  assert.equal(s.allowed.delete, false);
  gate.end(k);
  assert.equal(gate.begin(k, "launch"), true);
});

test("A02 确认前锁发生变化：核对不通过", () => {
  const seen = lock("u-colleague", "QA-Mac", "2026-12-16T06:00:00Z");
  assert.equal(sameLock(seen, lock("u-colleague", "QA-Mac", "2026-12-16T06:00:00Z")), true);
  assert.equal(sameLock(seen, null), false, "已释放");
  assert.equal(sameLock(seen, lock("u-other", "QA-Mac")), false, "换人");
  assert.equal(sameLock(seen, lock("u-colleague", "QA-Mac", "2026-12-16T06:30:00Z")), false, "重新上锁");
});

test("A02 行、批量预览、命令面板的原因文字同源", () => {
  const t = (key: string, vars?: Record<string, string | number>) => `${key}${vars ? JSON.stringify(vars) : ""}`;
  const p = row({ id: "h", name: "h", origin: "team", lock: lock("u-colleague", "QA-Mac"), permissions: ["view", "launch"] });
  const fromRow = reasonText(t as never, p, profileState(p, ctx()));
  const fromBatch = planBatch([p], ctx()).skipped.map((s) => reasonText(t as never, s.profile, s.state))[0];
  assert.equal(fromRow, fromBatch);
  assert.match(fromRow ?? "", /QA-Mac/);
});

// ---------------------------------------------------------------- A03

test("A03 基线复现：比较集合长度会把另一组选择误报为全选", () => {
  // 旧表头：selected.size > 0 && selected.size === profiles.length
  const selected = new Set(["id-1"]);
  const shownAfterSearch = [sample()[1]];
  assert.equal(selected.size > 0 && selected.size === shownAfterSearch.length, true, "旧表头显示已全选");
});

test("A03 勾 A 后只搜 B：B 与表头均未选；清除搜索后 A 保持取消", () => {
  const rows = sample();
  const A = profileKey(rows[0]);
  const B = profileKey(rows[1]);
  let selected: ReadonlySet<string> = new Set([A]);
  // 搜索「回归检查-2」
  selected = reconcileSelection(selected, { scopeChanged: false, filterChanged: true }, [B]);
  const s = selectionSummary([B], selected);
  assert.equal(s.all, false);
  assert.equal(s.some, false);
  assert.equal(selected.has(B), false);
  // 清除搜索
  const allKeys = rows.map(profileKey);
  selected = reconcileSelection(selected, { scopeChanged: false, filterChanged: true }, allKeys);
  assert.equal(selected.has(A), false, "收缩结果保持");
});

test("A03 跨 151 行全选按结果集，不按已渲染窗口", () => {
  const keys = Array.from({ length: 151 }, (_, i) => `team:r${i}`);
  const selected = toggleAllKeys(keys, new Set());
  assert.equal(selected.size, 151);
  assert.deepEqual(selectionSummary(keys, selected), { count: 151, all: true, some: false });
  assert.equal(toggleAllKeys(keys, selected).size, 0, "再点一次全部取消");
  const partial = selectionSummary(keys, new Set(keys.slice(0, 3)));
  assert.equal(partial.some, true);
});

test("A03 切项目后零选择", () => {
  const selected = new Set(["team:id-1", "local:id-2"]);
  const next = reconcileSelection(selected, { scopeChanged: true, filterChanged: false }, ["team:id-1"]);
  assert.equal(next.size, 0);
});

test("A03 轮询刷新不改变选择", () => {
  const selected = new Set(["team:id-1"]);
  assert.equal(reconcileSelection(selected, { scopeChanged: false, filterChanged: false }, []), selected);
});

test("A03 本机与团队同 id 不撞键", () => {
  assert.notEqual(profileKey({ origin: "local", id: "7" }), profileKey({ origin: "team", id: "7" }));
});

// ---------------------------------------------------------------- A04

test("A04 五种列表状态可区分", () => {
  assert.equal(listEmptyState("profiles", { total: 0, shown: 0 }), "emptyScope");
  assert.equal(listEmptyState("profiles", { total: 12, shown: 0 }), "noMatch");
  assert.equal(listEmptyState("shared", { total: 0, shown: 0 }), "sharedEmpty");
  assert.equal(listEmptyState("shared", { total: 0, shown: 0, failed: true }), "sharedFailed");
  assert.equal(listEmptyState("shared", { total: 2, shown: 2 }), "rows");
  assert.equal(listEmptyState("profiles", { total: 12, shown: 3 }), "rows");
});
