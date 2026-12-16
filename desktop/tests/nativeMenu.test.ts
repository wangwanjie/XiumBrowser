// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// 原生菜单内容（nativeMenu.ts）：本机已打开、最近使用、视图顺序、状态行。数据全部虚构。

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Perm, Profile, Shell } from "../src/api";
import { buildNativeMenu, MENU_LABELS, openHere, recentProfiles, statusLines, workspaceReady } from "../src/nativeMenu";
import type { ActionContext } from "../src/profileActions";

const ME = "u-me";
const MACHINE = "Lab-Mac";
const ALL: Perm[] = [
  "view", "launch", "edit_profile", "edit_fingerprint", "edit_proxy",
  "reveal_secrets", "export_cookies", "create_profile", "delete_profile", "manage_access",
];

function row(over: Partial<Profile> & { id: string; name: string }): Profile {
  return {
    origin: "local",
    shared_with: 0,
    project_id: "p1",
    project_name: "产品验收",
    tags: [],
    status: "",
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

function shell(over: Partial<Shell> = {}): Shell {
  return {
    server_url: null,
    machine_name: MACHINE,
    signed_in: false,
    native: true,
    mode: "local",
    agent_ready: true,
    core_ready: true,
    core_problem: null,
    remember_org_key: true,
    version: "0.0.0",
    org_key_ready: false,
    ...over,
  } as Shell;
}

const ctx = (over: Partial<ActionContext> = {}): ActionContext => ({
  local: true, userId: undefined, machine: MACHINE, personas: new Set(["mac-chrome"]), ...over,
});

// 翻译函数直接回显键和变量，便于断言用了哪个键。
const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}${JSON.stringify(vars)}` : key;

test("本机已打开：只列运行中的，按名称排序，重复行去重", () => {
  const rows = [
    row({ id: "b", name: "乙", running: true }),
    row({ id: "a", name: "甲", running: true }),
    row({ id: "c", name: "丙" }),
    row({ id: "a", name: "甲", running: true }),
  ];
  assert.deepEqual(openHere(rows, ctx()).map((p) => p.name), ["甲", "乙"].sort((x, y) => x.localeCompare(y)));
});

test("最近使用：最近的在前，排除已打开、从未打开和不能打开的，限制条数", () => {
  const rows = [
    row({ id: "old", name: "旧", last_opened_at: "2026-12-01T00:00:00Z" }),
    row({ id: "new", name: "新", last_opened_at: "2026-12-16T00:00:00Z" }),
    row({ id: "open", name: "开着", running: true, last_opened_at: "2026-12-17T00:00:00Z" }),
    row({ id: "never", name: "没开过" }),
    row({ id: "noperm", name: "无权限", permissions: ["view"], last_opened_at: "2026-12-15T00:00:00Z" }),
  ];
  assert.deepEqual(recentProfiles(rows, ctx()).map((p) => p.id), ["new", "old"]);
  assert.deepEqual(recentProfiles(rows, ctx(), 1).map((p) => p.id), ["new"]);
});

test("团队模式：别人在用的不算本机已打开，也不进最近使用", () => {
  const theirs = row({
    id: "t1",
    name: "团队",
    origin: "team",
    last_opened_at: "2026-12-16T00:00:00Z",
    lock: { user_id: "u-other", user_email: "o@example.test", machine_name: "Other", acquired_at: "2026-12-16T06:00:00Z", expires_at: "2026-12-16T07:00:00Z" },
  });
  const mine = row({
    id: "t2",
    name: "我的",
    origin: "team",
    lock: { user_id: ME, user_email: "me@example.test", machine_name: MACHINE, acquired_at: "2026-12-16T06:00:00Z", expires_at: "2026-12-16T07:00:00Z" },
  });
  const c = ctx({ local: false, userId: ME });
  assert.deepEqual(openHere([theirs, mine], c).map((p) => p.id), ["t2"]);
  assert.deepEqual(recentProfiles([theirs, mine], c), []);
});

test("工作区就绪：本机模式即可；团队模式要登录且持有组织密钥", () => {
  assert.equal(workspaceReady(null), false);
  assert.equal(workspaceReady(shell()), true);
  assert.equal(workspaceReady(shell({ mode: "team", signed_in: true, org_key_ready: false })), false);
  assert.equal(workspaceReady(shell({ mode: "team", signed_in: true, org_key_ready: true })), true);
});

test("状态行：服务不在时不报内核；下载中给百分比；团队未登录加一行", () => {
  assert.deepEqual(statusLines(shell({ agent_ready: false }), t), ["nm.agentDown"]);
  assert.deepEqual(statusLines(shell(), t), ["nm.agentOk", "nm.coreOk"]);
  assert.deepEqual(
    statusLines(shell({ core_ready: false, core_download: { running: true, downloaded: 25, total: 100, installed: null, error: null } }), t),
    ["nm.agentOk", 'nm.coreDownloading{"pct":25}'],
  );
  assert.deepEqual(statusLines(shell({ mode: "team" }), t), ["nm.agentOk", "nm.coreOk", "nm.signedOut"]);
});

test("整份菜单：视图顺序与侧栏一致，文案键齐全，未就绪时不列环境", () => {
  const rows = [row({ id: "a", name: "甲", running: true })];
  const local = buildNativeMenu({ shell: shell(), rows, ctx: ctx(), t, imports: true });
  assert.equal(local.views[0].id, "profiles");
  assert.ok(!local.views.some((v) => v.id === "sharedWithMe"));
  assert.equal(Object.keys(local.labels).length, MENU_LABELS.length);
  assert.equal(local.labels.quit, "nm.quit");
  assert.deepEqual(local.open, [{ id: "local:a", label: "甲" }]);

  const team = buildNativeMenu({ shell: shell({ mode: "team" }), rows, ctx: ctx({ local: false }), t, imports: false });
  assert.equal(team.views[1].id, "sharedWithMe");
  assert.equal(team.ready, false);
  assert.deepEqual(team.open, []);
});
