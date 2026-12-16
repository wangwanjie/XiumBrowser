// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 开发期验收用的 Tauri 模拟层（docs/27 §1.1 样本）。
 *
 *  只在 `vite dev` 下、地址带 `?mock` 且不在 Tauri 内时由 main.tsx 动态加载，
 *  生产构建会把这段代码整体裁掉。数据全部虚构，不连接任何服务。
 *
 *  场景参数：`?mock`（默认混合样本）、`?mock=151`（151 行）、`?mock=shared-fail`、
 *  `?mock=shared-empty`、`?mock=empty`、`?mock=local`（本机模式）；任意纯数字（如 `?mock=2000`）生成该行数。 */

import type { LocalProxy, Profile, Project } from "../api";

const scenario = new URLSearchParams(location.search).get("mock") ?? "";
const ME = { user_id: "u-me", email: "me@example.test", org_id: "org-1", role: "owner" as const, server_version: "0.1.0" };
const MACHINE = "Lab-Mac";
const local = scenario === "local";
const ALL = ["view", "launch", "edit_profile", "edit_fingerprint", "edit_proxy", "reveal_secrets", "export_cookies", "create_profile", "delete_profile", "manage_access"];

const projects: Project[] = [
  ...(local ? [] : [{ origin: "team" as const, id: "p-team", name: "产品验收", profile_count: 6 }]),
  { origin: "local", id: "p-local", name: "本地调试", profile_count: 6 },
];

function makeRows(n: number): Profile[] {
  const rows: Profile[] = [];
  for (let i = 1; i <= n; i++) {
    const team = !local && i % 2 === 1;
    rows.push({
      id: `id-${i}`,
      origin: team ? "team" : "local",
      shared_with: 0,
      project_id: team ? "p-team" : "p-local",
      project_name: team ? "产品验收" : "本地调试",
      name: i === 1 ? "商店验收-1" : i === 2 ? "回归检查-2" : i === 3 ? "演示站点-3" : `环境-${i}`,
      tags: ["本周", team ? "验收" : "开发"],
      status: team ? "testing" : "warming",
      persona_id: "mac-chrome",
      fp_seed: 1,
      // 每 5 行有一行带已检测的出口（国家与文档用 IP），用于检查 RTL 下地址保持从左到右。
      proxy: { id: `x${i}`, name: `测试网络 ${i}`, kind: "http", display: `192.0.2.${i}:8080`, has_rotation: false, country: i % 5 === 2 ? "DE" : null, last_ip: i % 5 === 2 ? `198.51.100.${i % 250}` : null, last_timezone: null },
      timezone: null,
      languages: null,
      lock: i === 1 && team
        ? { user_id: ME.user_id, user_email: ME.email, machine_name: MACHINE, acquired_at: "2026-12-16T06:00:00Z", expires_at: "2026-12-16T07:00:00Z" }
        : i === 3 && team
          ? { user_id: "u-qa", user_email: "qa@example.test", machine_name: "QA-Mac", acquired_at: "2026-12-16T05:00:00Z", expires_at: "2026-12-16T07:00:00Z" }
          : null,
      permissions: ALL as Profile["permissions"],
      running: i === 4,
      last_opened_at: i % 3 === 0 ? null : "2026-12-15T08:00:00Z",
    } as Profile);
  }
  return rows;
}

// 纯数字场景（149、150、151、2000……）生成对应行数，供虚拟列表阈值与性能验收使用（docs/27 A06）。
const rowCount = /^\d+$/.test(scenario) ? Math.min(Number(scenario), 20000) : 12;
const rows: Profile[] = scenario === "empty" ? [] : makeRows(rowCount);
const shared: Profile[] = scenario === "shared-empty" || scenario === "shared-fail" ? [] : [
  { ...makeRows(2)[1], id: "s-1", origin: "shared", name: "借用店铺-A", project_name: "lender@example.test", permissions: ["view", "launch"] as Profile["permissions"], lock: null, running: false },
];
const proxies: LocalProxy[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const calls: Record<string, number> = {};
// 暴露给验收脚本：统计调用次数、在确认期间改动锁。
Object.assign(window, { __mockCalls: calls, __mockRows: rows });

async function handle(cmd: string, args: Record<string, unknown>): Promise<unknown> {
  calls[cmd] = (calls[cmd] ?? 0) + 1;
  switch (cmd) {
    case "shell_state":
      return {
        server_url: local ? null : "https://team.example.test", machine_name: MACHINE, signed_in: !local, native: true,
        mode: local ? "local" : "team", agent_ready: true, core_ready: true, core_problem: null, remember_org_key: false,
        version: "0.1.0", org_key_ready: true, last_email: ME.email, awaiting_key: false,
      };
    case "me":
      return ME;
    case "projects":
      return projects;
    case "profiles": {
      const pid = args.projectId as string | null;
      return pid ? rows.filter((r) => r.project_id === pid) : rows;
    }
    case "shared_with_me":
      if (scenario === "shared-fail") {
        throw { status: 503, message: "共享服务暂不可用（模拟）", body: null };
      }
      return shared;
    case "personas":
      // 字段与 api.ts 的 Persona 一致：编辑器按 os 分组，缺字段会让对话框崩溃。
      return [{ id: "mac-chrome", name: "Mac Chrome", os: "macos 14", gpu: "Apple M2", screen: "1512x982", weight: 1, source: null }];
    case "proxies":
      return proxies;
    case "launch": {
      await sleep(800);
      const p = [...rows, ...shared].find((r) => r.id === args.profileId);
      if (!p) {
        throw { status: 404, message: "not found", body: null };
      }
      if (p.origin === "local") {
        p.running = true;
      } else {
        if (p.lock && p.lock.user_id !== ME.user_id && !args.force) {
          throw { status: 409, message: "locked", body: null };
        }
        p.lock = { user_id: ME.user_id, user_email: ME.email, machine_name: MACHINE, acquired_at: new Date().toISOString(), expires_at: "2026-12-16T09:00:00Z" };
      }
      return { restrictions: {} };
    }
    case "stop": {
      await sleep(400);
      const p = [...rows, ...shared].find((r) => r.id === args.profileId);
      if (p) {
        p.running = false;
        p.lock = null;
      }
      return null;
    }
    case "check_update":
      return null;
    // 其他页面的列表命令：名字不以 s / _list 结尾，单独给空数组，避免切页时页面因 null 崩溃。
    case "all_extensions_with":
    case "extension_catalogue":
    case "trash":
      return [];
    case "bookmarks_list":
      return { sets: [] };
    case "org_members":
      return {
        members: [{ user_id: ME.user_id, email: ME.email, role: "owner", public_key: "", has_key: true, joined_at: "2026-12-01T00:00:00Z", is_you: true }],
        invited: [],
      };
    case "grants":
      return { granted: [], implicit: [] };
    default:
      if (cmd.startsWith("plugin:")) {
        return null;
      }
      console.warn("[tauriMock] unhandled command", cmd, args);
      // 列表类命令给空数组，其余给 null，界面按「暂无数据」处理。
      return /(s|_list)$/.test(cmd) ? [] : null;
  }
}

let callbackId = 0;
(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (cmd: string, args: Record<string, unknown> = {}) => handle(cmd, args),
  transformCallback: () => ++callbackId,
  metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
};
