// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 开发期验收用的 Tauri 模拟层（docs/27 §1.1 样本）。
 *
 *  只在 `vite dev` 下、地址带 `?mock` 且不在 Tauri 内时由 main.tsx 动态加载，
 *  生产构建会把这段代码整体裁掉。数据全部虚构，不连接任何服务。
 *
 *  场景参数：`?mock`（默认混合样本）、`?mock=151`（151 行）、`?mock=shared-fail`、
 *  `?mock=shared-empty`、`?mock=empty`、`?mock=local`（本机模式）；任意纯数字（如 `?mock=2000`）生成该行数。
 *
 *  代理（docs/27b R2）：本机与团队各有一个同 ID、同名的「同名节点」（px-same），本机节点口令为
 *  虚构标记串。检测按主机给出虚构出口：exit-a → DE，exit-b → FR。`&slow=exit-a&slowMs=4000`
 *  让访问 exit-a 的检测变慢，用于迟到结果；`&rotate=fail` 让轮换后的复测失败。诊断步骤故意
 *  回显请求 URL（最坏情况），用于验证界面脱敏。`window.__mockRecords` 记录本机存储写入。 */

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
      // 前两行（团队、本机各一）用同 ID 的「同名节点」，验证诊断按来源取值（docs/27b N02）。
      proxy: i <= 2
        ? { id: "px-same", name: "同名节点", kind: "socks5", display: "exit-a.example.test:1080", has_rotation: !team, country: null, last_ip: null, last_timezone: null }
        // 每 5 行有一行带已检测的出口（国家与文档用 IP），用于检查 RTL 下地址保持从左到右。
        : { id: `x${i}`, name: `测试网络 ${i}`, kind: "http", display: `192.0.2.${i}:8080`, has_rotation: false, country: i % 5 === 2 ? "DE" : null, last_ip: i % 5 === 2 ? `198.51.100.${i % 250}` : null, last_timezone: null },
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
const MARKER = "XB-SECRET-MARKER-7f3a";
const query = new URLSearchParams(location.search);
/** R2 验收样本开关：`?mock&r2`。 */
const r2 = query.has("r2");
const localProxies: LocalProxy[] = [
  { id: "px-same", name: "同名节点", kind: "socks5", host: "exit-a.example.test", port: 1080, username: "bob", password: MARKER, last_country: null, last_ip: null, rotate_url: `https://rotate.example.test/r?key=${MARKER}`, checker_url: null },
];
const teamProxies: LocalProxy[] = [
  { id: "px-same", name: "同名节点", kind: "socks5", host: "exit-a.example.test", port: 1080, username: null, password: null, sealed: true, may_change: true, added_by: ME.email, last_country: null, last_ip: null, rotate_url: null, checker_url: null },
];
// 团队节点的凭据只在「后端」里，表单拿不到。
const teamSecrets: Record<string, { user: string; pass: string }> = { "px-same": { user: "team-user", pass: MARKER } };
const records: { id: string; ip: string | null }[] = [];
const previews: (string | null)[] = [];
const checks: unknown[] = [];
let rotated = false;

type Target = { intent?: string; origin?: string; id?: string; url?: string; keep_credentials_of?: string };
const bad = (code: string) => ({ status: 0, body: null, message: code, code });

/** 与 commands.rs `parse_proxy_target` + `agent_params` 同样的规则，返回要拨的 URL 与本机记录 ID。 */
function resolveTarget(t: Target): { url: string; record: string | null } {
  if (t.origin === "shared") {
    throw bad("err.proxySharedCheck");
  }
  if (t.origin !== "local" && t.origin !== "team") {
    throw bad("err.proxyTargetInvalid");
  }
  if (t.intent === "saved") {
    if (!t.id || t.url) {
      throw bad("err.proxyTargetInvalid");
    }
    if (t.origin === "local") {
      const p = localProxies.find((x) => x.id === t.id);
      if (!p) {
        throw bad("err.proxyTargetInvalid");
      }
      return { url: `${p.kind}://${p.username}:${p.password}@${p.host}:${p.port}`, record: p.id };
    }
    const p = teamProxies.find((x) => x.id === t.id);
    const c = teamSecrets[t.id];
    if (!p || !c) {
      throw bad("err.proxyTargetInvalid");
    }
    return { url: `${p.kind}://${c.user}:${c.pass}@${p.host}:${p.port}`, record: null };
  }
  if (t.intent === "draft") {
    if (t.id || !t.url) {
      throw bad("err.proxyTargetInvalid");
    }
    if (t.keep_credentials_of) {
      const p = teamProxies.find((x) => x.id === t.keep_credentials_of);
      const c = teamSecrets[t.keep_credentials_of];
      if (t.origin !== "team" || !p || !c || t.url.includes("@")) {
        throw bad("err.proxyTargetInvalid");
      }
      if (t.url !== `${p.kind}://${p.host}:${p.port}`) {
        throw bad("err.proxyDraftAddressChanged");
      }
      return { url: `${p.kind}://${c.user}:${c.pass}@${p.host}:${p.port}`, record: null };
    }
    return { url: t.url, record: null };
  }
  throw bad("err.proxyTargetInvalid");
}

/** 按主机给虚构出口；`slow` 指定的主机按 `slowMs` 延迟。 */
async function exitFor(url: string, forceFail: boolean) {
  const host = url.split("@").pop()!.split("://").pop()!.split(":")[0];
  const slow = query.get("slow");
  await sleep(slow && host.startsWith(slow) ? Number(query.get("slowMs") ?? 4000) : 400);
  if (forceFail) {
    return null;
  }
  if (host.startsWith("exit-a")) {
    return { ip: "198.51.100.10", country: "DE", city: "Berlin", timezone: "Europe/Berlin" };
  }
  if (host.startsWith("exit-b")) {
    return { ip: "203.0.113.20", country: "FR", city: "Paris", timezone: "Europe/Paris" };
  }
  return null;
}

// 代理样本：两个订阅里有同名节点（HK-01、JP-01），一组粘贴导入，两个手动添加的代理。
// x1–x4 被上面的环境引用，用来看「使用数」和删除影响。
function mihomo(id: string, name: string, server: string, group: [string, string, string | null] | null): LocalProxy {
  return {
    id, name, kind: "mihomo", host: server, port: 443, username: null,
    password: JSON.stringify({ name, server, port: 443 }),
    last_country: null, last_ip: null, rotate_url: null, checker_url: null,
    ...(group ? { group_id: group[0], group_name: group[1], source_host: group[2] } : {}),
  };
}
const SUB_A: [string, string, string] = ["g-sub-a", "机场 A", "sub-a.example.test"];
const SUB_B: [string, string, string] = ["g-sub-b", "机场 B", "sub-b.example.test"];
const PASTED: [string, string, null] = ["g-paste", "粘贴导入 2026-12-16 10:20", null];
const proxies: LocalProxy[] = scenario === "empty" ? [] : [
  mihomo("x1", "HK-01", "hk1.sub-a.example.test", SUB_A),
  mihomo("a-hk2", "HK-02", "hk2.sub-a.example.test", SUB_A),
  mihomo("x2", "JP-01", "jp1.sub-a.example.test", SUB_A),
  mihomo("a-us1", "US-01", "us1.sub-a.example.test", SUB_A),
  mihomo("x3", "HK-01", "hk.sub-b.example.test", SUB_B),
  mihomo("b-jp1", "JP-01", "jp.sub-b.example.test", SUB_B),
  mihomo("b-sg1", "SG-01", "sg.sub-b.example.test", SUB_B),
  mihomo("p-hk1", "HK-01", "198.51.100.21", PASTED),
  mihomo("p-kr1", "KR-01", "198.51.100.22", PASTED),
  { id: "x4", name: "办公室出口", kind: "socks5", host: "192.0.2.10", port: 1080, username: "office", password: "demo",
    last_country: "DE", last_ip: "192.0.2.10", rotate_url: null, checker_url: null },
  { id: "m-res", name: "住宅 IP 德国", kind: "http", host: "192.0.2.11", port: 8080, username: null, password: null,
    last_country: null, last_ip: null, rotate_url: null, checker_url: null },
];

/** 写入约定与 agent 相同：缺省 / null 保持原值，空串清除；订阅地址只记主机名。 */
function saveProxy(input: Partial<LocalProxy>): { id: string } {
  const old = proxies.find((p) => p.id === input.id);
  const pick = (v: string | null | undefined, prev: string | null | undefined) =>
    v === undefined || v === null ? (prev ?? null) : v === "" ? null : v;
  const host = input.source_url ? new URL(input.source_url).hostname : input.source_url === "" ? null : old?.source_host ?? null;
  const next: LocalProxy = {
    ...(old ?? {}),
    ...(input as LocalProxy),
    id: old?.id ?? `new-${Math.random().toString(36).slice(2, 8)}`,
    group_id: pick(input.group_id, old?.group_id),
    group_name: pick(input.group_name, old?.group_name),
    source_host: host,
  };
  delete next.source_url;
  if (old) {
    proxies[proxies.indexOf(old)] = next;
  } else {
    proxies.push(next);
  }
  return { id: next.id };
}

/** 订阅内容：机场 A 再次拉取时 HK-02 换了服务器、US-01 消失、新增 TW-01。 */
function mihomoRead(args: Record<string, unknown>): unknown {
  const node = (name: string, server: string) => ({ name, kind: "vless", server, port: 443, node: JSON.stringify({ name, server, port: 443 }) });
  if (args.groupId === "g-sub-a" || String(args.url ?? "").includes("sub-a")) {
    return {
      nodes: [node("HK-01", "hk1.sub-a.example.test"), node("HK-02", "hk2-new.sub-a.example.test"), node("JP-01", "jp1.sub-a.example.test"), node("TW-01", "tw1.sub-a.example.test")],
      skipped: [],
    };
  }
  if (args.groupId) {
    throw { status: 0, message: "this group has no subscription address saved on this computer", body: null };
  }
  return {
    nodes: [node("HK-01", "hk.sub-c.example.test"), node("JP-01", "jp.sub-c.example.test"), node("DE-01", "de.sub-c.example.test")],
    skipped: ["line 4: not a node"],
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const calls: Record<string, number> = {};
// 暴露给验收脚本：统计调用次数、在确认期间改动锁。
Object.assign(window, { __mockCalls: calls, __mockRows: rows, __mockRecords: records, __mockChecks: checks, __mockPreviews: previews, __mockProxies: r2 ? { localProxies, teamProxies } : proxies });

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
      // 字段补齐到 Persona 的形状，环境编辑对话框才能打开（按 os 过滤机器）。
      return [{ id: "mac-chrome", name: "Mac Chrome", os: "macOS 15", gpu: "Apple M2", screen: "1512x982", weight: 1, source: null }];
    case "preview":
      // 只记录预览请求里的时区，用于核对「跟随出口」取的是哪次检测（docs/27b N04）。
      previews.push((args.spec as { timezone: string | null }).timezone);
      throw { status: 0, body: null, message: "preview not mocked" };
    case "proxies": {
      // ?r2：R2 验收用的本机/团队同 ID 节点；默认：订阅分组样本。
      if (!r2) {
        return proxies.map((p) => ({ ...p }));
      }
      const origin = (args.origin as string | null) ?? (local ? "local" : "team");
      return origin === "local" ? localProxies : teamProxies;
    }
    case "vault_status":
      return { available: true, unreadable: [] };
    case "check_proxy": {
      checks.push(args.target);
      const { url, record } = resolveTarget(args.target as Target);
      const recheckFails = rotated && query.get("rotate") === "fail";
      const exit = await exitFor(url, recheckFails);
      if (!exit) {
        return { ok: false, error: `could not connect through ${url}`, error_code: "timeout" };
      }
      if (record) {
        records.push({ id: record, ip: exit.ip });
        const p = localProxies.find((x) => x.id === record)!;
        p.last_ip = exit.ip;
        p.last_country = exit.country;
      }
      return { ok: true, ...exit, ms: 120 };
    }
    case "diagnose_proxy": {
      checks.push(args.target);
      const { url, record } = resolveTarget(args.target as Target);
      const exit = await exitFor(url, false);
      // 故意把请求 URL 和检测地址写进步骤详情：界面必须脱敏后再显示。
      const steps = [
        { step: "parse", ok: true, ms: null, detail: `parsed ${url}`, code: null },
        { step: "reach", ok: true, ms: 12, detail: "exit answers", code: null },
        exit
          ? { step: "exit", ok: true, ms: 80, detail: `${exit.ip} · ${exit.country}`, code: null }
          : { step: "exit", ok: false, ms: 80, detail: `error sending request for url (${args.checkerUrl ?? "https://ipinfo.io/json"}) via ${url}`, code: "checker_failed" },
      ];
      if (exit && record) {
        records.push({ id: record, ip: exit.ip });
      }
      return {
        ok: !!exit,
        steps,
        exit: exit ? { ...exit, region: null, org: "AS64500 Example" } : { ip: null, country: null, region: null, city: null, timezone: null, org: null },
        notes: [],
      };
    }
    case "rotate_proxy":
      await sleep(300);
      rotated = true;
      return { ok: true, status: 200 };
    case "save_proxy": {
      if (!r2) {
        await sleep(60);
        return saveProxy(args.proxy as Partial<LocalProxy>);
      }
      const proxy = args.proxy as LocalProxy;
      const list = (args.origin ?? (local ? "local" : "team")) === "local" ? localProxies : teamProxies;
      const id = proxy.id || `px-${list.length + 1}`;
      const at = list.findIndex((x) => x.id === id);
      const row = { ...(at >= 0 ? list[at] : {}), ...proxy, id } as LocalProxy;
      if (at >= 0) {
        list[at] = row;
      } else {
        list.push(row);
      }
      return { id };
    }
    case "delete_proxy": {
      await sleep(60);
      const i = proxies.findIndex((p) => p.id === args.id);
      if (i >= 0) {
        proxies.splice(i, 1);
      }
      return null;
    }
    case "mihomo_read":
      await sleep(300);
      return mihomoRead(args);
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
// 事件插件：listen 返回的取消函数会调用它；模拟层不派发原生事件，空实现即可。
(window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
