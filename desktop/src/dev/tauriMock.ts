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
 *  回显请求 URL（最坏情况），用于验证界面脱敏。`window.__mockRecords` 记录本机存储写入。
 *
 *  R4（A09–A11）场景参数，可组合：
 *  - `slowProject=p-team&slowMs=3000`：该项目的列表请求变慢（`slowFail=1` 时慢请求最后以失败返回）；
 *  - `fail=id-5,id-7&failTimes=1`：这些环境的启动前 N 次失败；`launchMs=800` 启动耗时；
 *  - `exitWarn=id-2,id-4`：这些环境启动成功但带出口提醒（出口变了、固定时区不符）；
 *    `exitAsk=id-6`：出口未知，第一次启动被拒绝，确认「仍然打开」后成功；
 *    `twins=1`：前几行指纹相同；`otherOs=1`：设备是 Windows 系统（在 Mac 上看黄色提醒）；
 *  - `core=missing|stale`：内核缺失 / 版本偏旧，点下载后 10 秒内逐步完成；
 *  - `update=1|current|unpublished|unsigned|nonotes|fail`：应用更新检查结果（启动 15 秒后自动弹窗；安装 4 秒，
 *    第一次下载中断、第二次成功；`updscn=feed|nosigned|profiles` 让安装以对应错误码失败）；
 *  - `recovery=1`：团队里有一个账号恢复尝试（安全提醒，可取消）；
 *  - `agentDownAt=2000&agentDownMs=8000`：载入后第 2 秒起 Agent 断连 8 秒（模拟重启）。
 *  运行时控制：`window.__mockCtl`（profilesDelay、sharedFail、agentDownUntil），
 *  `login` / `logout` 可切换账号：邮箱以 other 开头的登录为另一个组织的另一个用户。
 *  快速登录：`quick=off|on|cancel|stale|totp`（默认本机支持 Touch ID、未开启；on 已开启；
 *  cancel 验证被取消；stale 已存的密码被拒；totp 登录还要验证码）；`quickKind=windows_hello` 换验证方式。
 *
 *  R6（docs/27b §2、N05–N07）样本开关 `&r6`，可组合：
 *  - 本机多一个项目「本地回归」（回归-B1、回归-B2 用 HK-01），回收站里有引用 HK-01 的环境与引用已删节点的「缺节点-T2」；
 *    HK-01 上次检测已过期、办公室出口刚测过、住宅 IP 德国有国家但没有时间；US-01 已停用；
 *  - 团队来源有自己的节点：引用数按服务端全组织口径（含无权查看项目里的 2 个），t-old 来自旧服务端（无引用字段）；
 *  - `&member`：以受限成员登录（只能改自己添加的团队节点）；`&unreadable=x4`：该本机节点凭据不可读；
 *  - `&px20`：本机多 20 个「批测」节点，主机名带 timeout / noip 的检测失败，检测耗时 `checkMs`（默认 600）；
 *  运行时：`__mockCtl.bind(profileId, proxyId)` 模拟期间有人改绑（删除复核 / 分配复核冲突），
 *  `__mockCtl.checkPeak` 为检测并发峰值。
 *
 *  R5（A12–A14）场景参数，需带 `r5`，可组合：
 *  - `r5`：预览返回完整对象（编辑器右栏可见）；环境、代理、账号的写入进入内存，列表随之变化；
 *  - `saveFail=1`：前 N 次保存环境明确失败（内联代理已存好，验证重试复用代理 ID）；
 *  - `saveTimeout=1`：前 N 次保存环境超时（Agent 没有回答）；`saveLands=1` 时超时前其实已经写入；
 *  - `bulkFail=3,5`：从模板批量创建时这些序号失败；`bulkTimeout=1`：整次调用超时（失败序号以外都已写入）；
 *  - `csvFail=名称,…`：导入这些名称时明确失败；`csvTimeout=名称,…`：超时（`saveLands=1` 时已写入）；
 *  - 其他反检测浏览器导入：`vendor_list` 给出三个来源环境（「环境-6」与本机同名，「来源-C」写入超时）。
 *  `window.__mockR5` 记录每次写入（环境、代理、账号、批量调用），供验收脚本核对次数。 */

import type { LocalProxy, Profile, Project } from "../api";
// R7 场景（auth / role / xfer 等参数）包在外层，不带这些参数时不改变任何现有行为。
import { withR7 } from "./tauriMockR7";
// R9 线路场景（r9 / r9off / r9old）同样包在外层，不带参数时直接交回。
import { withR9 } from "./tauriMockR9";

const scenario = new URLSearchParams(location.search).get("mock") ?? "";
const ME = { user_id: "u-me", email: "me@example.test", org_id: "org-1", role: "owner" as const, server_version: "0.1.0" };
// 另一个组织的另一个用户：换账号后只能看到自己的数据（A09）。
const OTHER = { user_id: "u-other", email: "other@example.test", org_id: "org-2", role: "member" as const, server_version: "0.1.0" };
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
      // 每行不同；`twins=1` 时前四行相同，用于查看「指纹相同」的提醒。团队行没有种子。
      fp_seed: team ? 0 : new URLSearchParams(location.search).has("twins") && i <= 4 ? 1 : 1000 + i,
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
const r6 = query.has("r6");
const r2Local: LocalProxy[] = [
  { id: "px-same", name: "同名节点", kind: "socks5", host: "exit-a.example.test", port: 1080, username: "bob", password: MARKER, last_country: null, last_ip: null, rotate_url: `https://rotate.example.test/r?key=${MARKER}`, checker_url: null },
];
const r2Team: LocalProxy[] = [
  { id: "px-same", name: "同名节点", kind: "socks5", host: "exit-a.example.test", port: 1080, username: null, password: null, sealed: true, may_change: true, added_by: ME.email, last_country: null, last_ip: null, rotate_url: null, checker_url: null },
];
// 团队节点的凭据只在「后端」里，表单拿不到。R6 团队样本统一用一组虚构凭据。
const teamSecrets: Record<string, { user: string; pass: string }> = { "px-same": { user: "team-user", pass: MARKER } };
const TEAM_FAKE = { user: "team-user", pass: "XB-FAKE-TEAM" };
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
      return { url: `${p.kind}://${p.username ?? "u"}:${p.password ?? "p"}@${p.host}:${p.port}`, record: p.id };
    }
    const p = teamProxies.find((x) => x.id === t.id);
    const c = teamSecrets[t.id] ?? (p && !r2 ? TEAM_FAKE : undefined);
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
    last_country: r6 ? "DE" : null, last_ip: null, rotate_url: null, checker_url: null },
  // 20 个批测节点：主机名带 timeout / noip 的检测失败（N06）。
  ...(query.has("px20") ? Array.from({ length: 20 }, (_, i): LocalProxy => {
    const n = String(i + 1).padStart(2, "0");
    const host = i === 2 || i === 9 || i === 15 ? `timeout-${n}.example.test` : i === 6 ? `noip-${n}.example.test` : `batch-${n}.example.test`;
    return { id: `b${n}`, name: `批测-${n}`, kind: "socks5", host, port: 1080, username: "u", password: "XB-FAKE-BATCH",
      last_country: null, last_ip: null, rotate_url: null, checker_url: null, group_id: "g-batch", group_name: "批测分组" };
  }) : []),
];
if (r6) {
  const hour = 3600_000;
  const at = (id: string, patch: Partial<LocalProxy>) => Object.assign(proxies.find((p) => p.id === id) ?? {}, patch);
  at("x1", { last_ip: "203.0.113.31", last_country: "HK", last_checked_at: new Date(Date.now() - 72 * hour).toISOString() });
  at("x4", { last_checked_at: new Date(Date.now() - hour).toISOString() });
  at("a-us1", { disabled: true });
}
// R6 团队样本：引用数按服务端全组织口径（hiddenRefs 是无权查看项目里的引用）。
const teamSample: LocalProxy[] = [
  { id: "x3", name: "团队 HK 出口", kind: "socks5", host: "hk.team.example.test", port: 1080, username: null, password: null, sealed: true, may_change: true, added_by: ME.email,
    last_country: "HK", last_ip: "198.51.100.33", rotate_url: null, checker_url: null, group_id: "g-team", group_name: "团队订阅", last_checked_at: new Date(Date.now() - 600_000).toISOString() },
  { id: "x5", name: "团队 JP 出口", kind: "socks5", host: "jp.team.example.test", port: 1080, username: null, password: null, sealed: true, may_change: false, added_by: "qa@example.test",
    last_country: null, last_ip: null, rotate_url: null, checker_url: null, group_id: "g-team", group_name: "团队订阅" },
  { id: "x7", name: "团队 US 出口", kind: "http", host: "us.team.example.test", port: 8080, username: null, password: null, sealed: true, may_change: true, added_by: ME.email,
    last_country: null, last_ip: null, rotate_url: null, checker_url: null },
  { id: "t-idle", name: "团队空闲节点", kind: "http", host: "idle.team.example.test", port: 8080, username: null, password: null, sealed: true, may_change: true, added_by: ME.email,
    last_country: null, last_ip: null, rotate_url: null, checker_url: null },
  { id: "t-hidden", name: "其他项目在用", kind: "http", host: "hidden.team.example.test", port: 8080, username: null, password: null, sealed: true, may_change: false, added_by: "qa@example.test",
    last_country: null, last_ip: null, rotate_url: null, checker_url: null },
  { id: "t-old", name: "旧服务端节点", kind: "socks5", host: "old.team.example.test", port: 1080, username: null, password: null, sealed: true, may_change: true, added_by: null,
    last_country: null, last_ip: null, rotate_url: null, checker_url: null },
];
const hiddenRefs: Record<string, number> = { x3: 2, "t-hidden": 2 };
const localProxies: LocalProxy[] = r2 ? r2Local : proxies;
const teamProxies: LocalProxy[] = r2 ? r2Team : teamSample;
/** 回收站（R6）：引用 HK-01 的环境，和引用已删节点 x-gone 的「缺节点-T2」。 */
const trashRows: Profile[] = [];
/** 已删除的本机节点（删除后引用它的环境显示「网络待修复」）。 */
const goneLocal = new Set<string>(["x-gone"]);
const unreadableIds = new Set((query.get("unreadable") ?? "").split(",").filter(Boolean));
function r6Row(id: string, name: string, project: [string, string], proxyId: string): Profile {
  return { ...makeRows(2)[1], id, name, project_id: project[0], project_name: project[1], running: false, lock: null,
    proxy: { id: proxyId, name: proxyId, kind: "mihomo", display: `${proxyId}.example.test:443`, has_rotation: false, country: null, last_ip: null, last_timezone: null } } as Profile;
}
if (r6) {
  // 同一节点 HK-01（x1）被两个本机项目引用：在「本地调试」里打开代理页，也要算上「本地回归」的 2 个（N05）。
  projects.push({ origin: "local", id: "p-local-b", name: "本地回归", profile_count: 2 });
  rows.push(r6Row("b-1", "回归-B1", ["p-local-b", "本地回归"], "x1"), r6Row("b-2", "回归-B2", ["p-local-b", "本地回归"], "x1"));
  const r0 = rows.find((r) => r.id === "id-6");
  if (r0) {
    r0.proxy = { id: "x1", name: "HK-01", kind: "mihomo", display: "hk1.sub-a.example.test:443", has_rotation: false, country: null, last_ip: null, last_timezone: null };
  }
  trashRows.push(r6Row("t-1", "已删除-T1", ["p-local", "本地调试"], "x1"), r6Row("t-2", "缺节点-T2", ["p-local", "本地调试"], "x-gone"));
}
/** 本机引用聚合：与 agent `proxies.references` 同一形状（覆盖全部本机环境，回收站与运行中单独计数）。 */
function localReferences() {
  const by: Record<string, { profiles: number; trashed: number; running: number; profile_ids: string[] }> = {};
  const alive = new Set(localProxies.map((p) => p.id));
  const slot = (id: string) => (by[id] ??= { profiles: 0, trashed: 0, running: 0, profile_ids: [] });
  for (const r of rows) {
    const id = r.proxy?.id;
    if (r.origin === "local" && id && alive.has(id)) {
      const e = slot(id);
      e.profiles++;
      e.profile_ids.push(r.id);
      if (r.running) {
        e.running++;
      }
    }
  }
  for (const r of trashRows) {
    const id = r.proxy?.id;
    if (id && alive.has(id)) {
      slot(id).trashed++;
    }
  }
  return { scope: "machine", by_proxy: by, unreadable: localProxies.filter((p) => unreadableIds.has(p.id)).map((p) => p.id) };
}
/** 团队引用：服务端按整个组织统计（含无权查看项目里的引用）。旧服务端节点不带这个字段。 */
function teamShared(p: LocalProxy): number | undefined {
  if (p.id === "t-old") {
    return undefined;
  }
  return rows.filter((r) => r.origin === "team" && r.proxy?.id === p.id).length + (hiddenRefs[p.id] ?? 0);
}
/** 本机环境的代理问题：绑定的节点已删除或已停用。 */
function proxyProblem(r: Profile): "missing" | "disabled" | null {
  if (r.origin !== "local" || !r.proxy) {
    return (r as Profile & { proxy_problem?: "missing" | "disabled" | null }).proxy_problem ?? null;
  }
  const p = localProxies.find((x) => x.id === r.proxy!.id);
  if (!p) {
    // 只有确实删掉的节点才算缺失；其他样本行引用的是样本外的节点，照旧显示。
    return goneLocal.has(r.proxy.id) ? "missing" : null;
  }
  return p.disabled ? "disabled" : null;
}

/** 写入约定与 agent 相同：缺省 / null 保持原值，空串清除；订阅地址只记主机名。 */
function saveProxy(input: Partial<LocalProxy>, list: LocalProxy[] = proxies): { id: string } {
  const old = list.find((p) => p.id === input.id);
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
    list[list.indexOf(old)] = next;
  } else {
    list.push(next);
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
// ── R4 场景状态 ──
let me: typeof ME | typeof OTHER = query.has("member") ? { ...ME, role: "member" as const } as unknown as typeof ME : ME;
/** 每次启动请求的环境 id，按发出顺序（A10「前两项只打开一次」）。 */
const launches: string[] = [];
let signedIn = !local && query.get("signedOut") === null;
// 快速登录的模拟状态（见文件头的 quick 参数）。
let quickEmail: string | null = query.get("quick") && query.get("quick") !== "off" ? ME.email : null;
function quickStatus() {
  const kind = query.get("quickKind") ?? "touch_id";
  const available = kind !== "none";
  return { available, kind: available ? kind : null, email: quickEmail };
}
const t0 = Date.now();
const ctl = {
  profilesDelay: 0,
  sharedFail: scenario === "shared-fail",
  agentDownUntil: query.has("agentDownAt") ? t0 + Number(query.get("agentDownAt")) + Number(query.get("agentDownMs") ?? 8000) : 0,
  agentDownFrom: query.has("agentDownAt") ? t0 + Number(query.get("agentDownAt")) : 0,
  /** 过期响应：请求发出时的用户与返回时不同的次数（只统计，界面应全部丢弃）。 */
  crossUser: 0,
  /** R6：检测并发（当前、峰值）。 */
  checkActive: 0,
  checkPeak: 0,
  /** R6：模拟期间有人把某个环境改绑到另一个代理。 */
  bind: (profileId: string, proxyId: string | null) => {
    const row = rows.find((r) => r.id === profileId);
    if (row) {
      row.proxy = proxyId ? { id: proxyId, name: proxyId, kind: "socks5", display: "h:1", has_rotation: false, country: null, last_ip: null, last_timezone: null } : null;
    }
  },
};
const failing = new Map((query.get("fail") ?? "").split(",").filter(Boolean).map((id) => [id, Number(query.get("failTimes") ?? 1)]));
const core = {
  ready: query.get("core") !== "missing",
  stale: query.get("core") === "stale",
  dl: null as null | { running: boolean; downloaded: number; total: number; installed: string | null; error: string | null; startedAt: number },
};
let updateInstall: null | { startedAt: number } = null;
let updateInstalls = 0;
let updateStaged: string | null = null;
const MOCK_NOTES = "## 新增\n- **在线更新**：启动后自动检查，发现新版本弹出更新窗口\n- 支持 `跳过此版本` 与「稍后提醒」\n\n## 修复\n- 修复代理列表在切换项目后短暂显示旧数据\n\n<script>alert(1)</script>普通段落，含 [链接](https://example.test)。";
const attempts = query.has("recovery")
  ? [{ id: "rec-1", email: "qa@example.test", factor: "wait" as const, created_at: "2026-12-17T01:00:00Z", ready_at: "2026-12-18T01:00:00Z", ip: "203.0.113.9", machine_name: "Unknown-PC" }]
  : [];
const otherRows: Profile[] = makeRows(3).map((r, i) => ({ ...r, id: `o-${i + 1}`, origin: "team", name: `其他组织-${i + 1}`, project_id: "p-other", project_name: "他人项目", lock: null }));
/** 下载进度按时间推进：10 秒完成。 */
function coreDownload() {
  const d = core.dl;
  if (d && d.running) {
    const frac = Math.min(1, (Date.now() - d.startedAt) / 10_000);
    d.downloaded = Math.round(d.total * frac);
    if (frac >= 1) {
      d.running = false;
      d.installed = "0.9.0";
      core.ready = true;
      core.stale = false;
    }
  }
  return d ? { running: d.running, downloaded: d.downloaded, total: d.total, installed: d.installed, error: d.error } : null;
}
// 暴露给验收脚本：统计调用次数、在确认期间改动锁。
Object.assign(window, { __mockLaunches: launches, __mockCtl: ctl, __mockCalls: calls, __mockRows: rows, __mockRecords: records, __mockChecks: checks, __mockPreviews: previews, __mockProxies: r2 ? { localProxies, teamProxies } : proxies, __mockTeamProxies: teamProxies, __mockTrash: trashRows });

// ── R5 场景状态 ──
const r5 = query.has("r5");
if (r5) {
  // 第二个团队项目：没有打开项目时新建团队环境要先选项目（A12「团队缺项目」）。
  if (!local) {
    projects.push({ origin: "team", id: "p-team2", name: "回归项目", profile_count: 0 });
  }
  // 「回归检查-2」带齐编辑时必须保留的字段（A12）。
  const two = rows.find((r) => r.id === "id-2");
  if (two) {
    Object.assign(two, {
      notes: "R5 备注：不要清掉",
      start_urls: ["https://shop.example.test/", "https://mail.example.test/"],
      fp_seed: 918273645,
      allow_no_proxy: false,
      overrides: { cores: 8 },
      blocklists: [],
      timezone: null,
      languages: null,
    });
  }
  // 「环境-5」（团队）：授权不含修改代理，编辑器的网络分区只读（A12「已有权限」）。
  const five = rows.find((r) => r.id === "id-5");
  if (five && five.origin === "team") {
    five.permissions = ALL.filter((x) => x !== "edit_proxy") as Profile["permissions"];
  }
}
const r5log = { payloads: [] as Record<string, unknown>[], saveProfile: [] as { name: string; id: string; outcome: string }[], saveProxy: [] as string[], credentials: [] as string[], bulk: [] as string[] };
let saveFailLeft = Number(query.get("saveFail") ?? 0);
let saveTimeoutLeft = Number(query.get("saveTimeout") ?? 0);
const lands = query.has("saveLands");
const csvFail = new Set((query.get("csvFail") ?? "").split(",").filter(Boolean));
const csvTimeout = new Set((query.get("csvTimeout") ?? "").split(",").filter(Boolean));
const bulkFail = new Set((query.get("bulkFail") ?? "").split(",").filter(Boolean).map(Number));
let bulkTimeoutLeft = Number(query.get("bulkTimeout") ?? 0);
const creds: { id: string; profile_id: string; label: string; site: string; username: string | null; password: string | null; totp: string | null; notes: string }[] = [];
let r5seq = 100;
Object.assign(window, { __mockR5: r5log });

/** 写入一个环境（新建或更新），与列表共用同一份 rows。 */
function upsertRow(input: Record<string, unknown>, origin: string): string {
  const id = String(input.id || `id-${++r5seq}`);
  const old = rows.find((r) => r.id === id);
  const proxyId = input.proxy_id as string | null;
  const px = proxyId ? proxies.find((p) => p.id === proxyId) : null;
  const project = projects.find((p) => p.id === input.project_id);
  const next = {
    ...(old ?? { lock: null, running: false, shared_with: 0, permissions: ALL, last_opened_at: null }),
    ...input,
    id,
    origin: old?.origin ?? origin,
    project_name: project?.name ?? null,
    fp_seed: old?.fp_seed || Number(input.fp_seed) || 4242,
    proxy: px ? { id: px.id, name: px.name, kind: px.kind, display: `${px.host}:${px.port}`, has_rotation: false, country: px.last_country, last_ip: px.last_ip, last_timezone: null } : old && !proxyId ? null : (old?.proxy ?? null),
  } as unknown as Profile;
  if (old) {
    rows[rows.indexOf(old)] = next;
  } else {
    rows.push(next);
  }
  return id;
}

const AGENT_SILENT = () => ({ status: 0, body: null, message: "the agent did not answer" });

/** 预览：给出完整对象，编辑器右栏与「自定义设置」的选项可见。 */
function mockPreview(spec: { persona_id: string; timezone: string | null; languages: string[] | null; overrides: Record<string, unknown> }) {
  const geo = spec.overrides?.geolocation as { latitude: number; longitude: number } | undefined;
  return {
    user_agent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    platform: "MacIntel", languages: spec.languages ?? ["en-US", "en"], timezone: spec.timezone ?? "Europe/Berlin",
    hardware_concurrency: Number(spec.overrides?.cores ?? 8), device_memory: 8, screen: null, gpu_vendor: "Apple", gpu_renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)",
    client_hints_platform: "macOS", chrome_version: "142.0.7444.60", client_hints: "\"Chromium\";v=\"142\", \"Google Chrome\";v=\"142\"", avail: null, device_pixel_ratio: null,
    color_depth: 30, max_touch_points: 0, webgpu: "apple · metal-3", webgl_extensions: 37, audio_sample_rate: 48000, voices: 176, media_devices: "1 mic · 1 speaker · 1 camera",
    ui_locale: "en-US", webrtc: "proxied, no local address", js_heap_gb: 4, persona_source: "measured", persona_weight: 0.034, fonts: 214,
    noise: { canvas: true, audio: true, client_rects: true }, problems: [],
    options: { ui_locales: ["en-US", "de-DE", "zh-CN"], screens: [[1512, 982], [1920, 1080]], device_pixel_ratios: [1, 2], cores: [8, 10], memory_gb: [8, 16], gpus: [] },
    host_chip: null, base: { screen: [1512, 982], device_pixel_ratio: 2, cores: 8, memory_gb: 8, gpu: "Apple M2" },
    geolocation: geo ?? null,
  };
}

/** 本机 / 团队 R5 命令；返回 undefined 表示交给原有处理。 */
async function handleR5(cmd: string, args: Record<string, unknown>): Promise<unknown> {
  switch (cmd) {
    case "preview":
      previews.push((args.spec as { timezone: string | null }).timezone);
      return mockPreview(args.spec as never);
    case "save_profile": {
      await sleep(250);
      const p = args.profile as Record<string, unknown>;
      r5log.payloads.push(JSON.parse(JSON.stringify(p)));
      const name = String(p.name);
      const origin = String(args.origin ?? (local ? "local" : "team"));
      if (saveFailLeft > 0 && !p.id) {
        saveFailLeft -= 1;
        r5log.saveProfile.push({ name, id: "", outcome: "failed" });
        throw { status: 0, body: null, message: "模拟：环境保存失败（存储暂时拒绝写入）" };
      }
      if ((saveTimeoutLeft > 0 && !p.id) || csvTimeout.has(name)) {
        saveTimeoutLeft = Math.max(0, saveTimeoutLeft - 1);
        csvTimeout.delete(name);
        const id = lands ? upsertRow(p, origin) : "";
        r5log.saveProfile.push({ name, id, outcome: lands ? "timeout-landed" : "timeout" });
        await sleep(600);
        throw AGENT_SILENT();
      }
      if (csvFail.has(name)) {
        // 只失败一次：「只重试失败项」时能成功。
        csvFail.delete(name);
        r5log.saveProfile.push({ name, id: "", outcome: "failed" });
        throw { status: 0, body: null, message: `模拟：${name} 的代理不可用，已拒绝` };
      }
      const id = upsertRow(p, origin);
      r5log.saveProfile.push({ name, id, outcome: "saved" });
      return { id };
    }
    case "save_proxy": {
      await sleep(120);
      const saved = saveProxy(args.proxy as Partial<LocalProxy>);
      r5log.saveProxy.push(saved.id);
      return saved;
    }
    case "reseed_profile":
      return { id: args.id, fp_seed: 777 };
    case "credentials":
      return creds.filter((c) => c.profile_id === args.profileId);
    case "save_credential": {
      const c = args.credential as (typeof creds)[number];
      const id = c.id || `cred-${++r5seq}`;
      const at = creds.findIndex((x) => x.id === id);
      if (at >= 0) {
        creds[at] = { ...c, id };
      } else {
        creds.push({ ...c, id });
      }
      r5log.credentials.push(c.label);
      return { id };
    }
    case "delete_credential": {
      const at = creds.findIndex((x) => x.id === args.id);
      if (at >= 0) {
        creds.splice(at, 1);
      }
      return null;
    }
    case "templates":
      return [{ name: "店铺模板", pattern: "店铺 {n}", proxy_id: "x4", tags: ["批量"], status: "warming", start_urls: [], languages: [], timezone: "", notes: "", extensions: [] }];
    case "import_proxies": {
      const lines = String(args.text).split("\n");
      const saved: { id: string; line: number; host: string; port: number; shape: string }[] = [];
      const rejected: { line: number; error: string }[] = [];
      lines.forEach((l, i) => {
        const m = /^(?:[a-z0-9]+:\/\/)?(?:[^@\s]+@)?([\w.-]+):(\d+)/i.exec(l.trim());
        if (!m) {
          rejected.push({ line: i + 1, error: "not a proxy line" });
          return;
        }
        const r = saveProxy({ id: "", name: `${args.namePrefix} ${m[1]}:${m[2]}`, kind: "http", host: m[1], port: Number(m[2]), username: null, password: null, last_country: null, last_ip: null, rotate_url: null, checker_url: null });
        saved.push({ id: r.id, line: i + 1, host: m[1], port: Number(m[2]), shape: "HostPort" });
      });
      return { saved, rejected };
    }
    case "create_profiles": {
      const count = Number(args.count);
      const exact = !!args.nameExact && count === 1;
      const pattern = String(args.namePattern ?? "").trim();
      const full = exact ? pattern : pattern.includes("{n}") ? pattern : pattern ? `${pattern} {n}` : "Profile {n}";
      r5log.bulk.push(`${count}:${full}`);
      const tpl = args.template as Record<string, unknown>;
      const origin = String(args.origin ?? (local ? "local" : "team"));
      const created: string[] = [];
      const failed: { n: number; error: string }[] = [];
      for (let i = 1; i <= count; i++) {
        await sleep(120);
        const name = full.split("{n}").join(String(i));
        // 重试（name_exact）时不再按序号失败。
        if (!exact && bulkFail.has(i)) {
          failed.push({ n: i, error: `模拟：第 ${i} 个写入失败（数据库忙）` });
          continue;
        }
        created.push(upsertRow({ ...tpl, id: "", name, persona_id: "mac-chrome", proxy_id: (tpl.proxy as { id?: string } | null)?.id ?? null }, origin));
      }
      if (!exact && bulkTimeoutLeft > 0) {
        bulkTimeoutLeft -= 1;
        throw AGENT_SILENT();
      }
      return { created, failed };
    }
    case "clone_profile": {
      const src = rows.find((r) => r.id === args.id)!;
      const count = Number(args.count);
      const created: string[] = [];
      for (let i = 1; i <= count; i++) {
        const nm = String(args.name ?? "");
        const name = nm.includes("{n}") ? nm.split("{n}").join(String(i)) : count === 1 ? nm || `${src.name} copy` : `${nm || `${src.name} copy`} ${i}`;
        created.push(upsertRow({ ...src, id: "", name, proxy_id: src.proxy?.id ?? null }, src.origin));
      }
      return { created, failed: [] };
    }
    // 其他反检测浏览器导入：三个来源环境，其中一个与本机已有环境同名；「来源-C」写入超时（saveLands 时已写入）。
    case "vendor_list":
      await sleep(200);
      return [
        { id: "v-a", name: "来源-A", notes: "", tags: ["导入"], os: "mac", proxy: "198.51.100.30:8000", extra: null },
        { id: "v-b", name: "环境-6", notes: "", tags: [], os: "win", proxy: null, extra: null },
        { id: "v-c", name: "来源-C", notes: "", tags: [], os: "mac", proxy: null, extra: null },
      ];
    case "vendor_profile": {
      await sleep(150);
      const vp = args.profile as { id: string; name: string };
      if (vp.id === "v-c") {
        csvTimeout.add(vp.name);
      }
      return { proxy_line: vp.id === "v-a" ? "198.51.100.30:8000" : null, proxy_note: null, start_url: null, cookies: [] };
    }
    default:
      return undefined;
  }
}

const backup = {
  enabled: query.get("backup") === "fail", hours: 24, keep: 5, dir: "/Users/demo/XiumBrowser Backups", has_passphrase: false,
  problem: query.get("backup") === "fail" ? { kind: "folder", detail: "No space left on device" } : null,
  running: false, profiles: 12, copied: 0, open: 1, last: null as number | null, bytes: 0, failed: [] as unknown[],
};
let transferPct = 0;

async function handle(cmd: string, args: Record<string, unknown>): Promise<unknown> {
  calls[cmd] = (calls[cmd] ?? 0) + 1;
  if (r5) {
    const out = await handleR5(cmd, args);
    if (out !== undefined) {
      return out;
    }
  }
  switch (cmd) {
    case "shell_state": {
      const now = Date.now();
      const agentReady = !(now >= ctl.agentDownFrom && now < ctl.agentDownUntil);
      const dl = coreDownload();
      return {
        server_url: local ? null : "https://team.example.test", machine_name: MACHINE, signed_in: signedIn, native: true,
        mode: local ? "local" : "team", agent_ready: agentReady, core_ready: core.ready, core_problem: null, remember_org_key: false,
        version: "0.1.0", org_key_ready: true, last_email: me.email, awaiting_key: false,
        core_stale: core.stale ? { have: "0.8.3", need: "0.9.0" } : null,
        core_download: dl,
      };
    }
    case "me":
      return me;
    case "login": {
      const email = String(args.email ?? "");
      me = email.startsWith("other") ? OTHER : ME;
      signedIn = true;
      return { me, challenge: null, must_enrol_totp: false };
    }
    case "logout":
      signedIn = false;
      return null;
    case "quick_unlock_status":
      return quickStatus();
    case "quick_unlock_enable":
      await sleep(400);
      if (String(args.password ?? "") === "wrong") {
        throw { status: 0, code: "err.wrongPassword", message: "That is not the password of this account." };
      }
      quickEmail = me.email;
      return quickStatus();
    case "quick_unlock_disable":
      quickEmail = null;
      return quickStatus();
    case "quick_unlock_login": {
      await sleep(600);
      const q = query.get("quick");
      if (q === "cancel") {
        throw { status: 0, code: "err.quickUnlockCancelled", message: "Verification was cancelled." };
      }
      if (q === "stale") {
        quickEmail = null;
        throw { status: 0, code: "err.quickUnlockStale", message: "The saved password was refused." };
      }
      if (q === "totp") {
        return { me: null, challenge: "mock-challenge", must_enrol_totp: false };
      }
      signedIn = true;
      return { me, challenge: null, must_enrol_totp: false };
    }
    case "quick_unlock_login_totp":
      if (String(args.code) !== "123456") {
        throw { status: 401, message: "wrong code" };
      }
      signedIn = true;
      return { me, challenge: null, must_enrol_totp: false };
    case "download_core":
      core.dl = { running: true, downloaded: 0, total: 140_000_000, installed: null, error: null, startedAt: Date.now() };
      return null;
    case "check_update": {
      // update=1 有新版本；update=current 已是最新；update=unpublished 尚无正式发布；
      // update=unsigned 有新版本但无签名包；update=nonotes 无说明；update=fail 检查失败。
      const u = query.get("update");
      const base = { current: "0.10.2", latest: "v0.10.3", url: "https://example.test/release", download: "https://example.test/release/XiumBrowser.dmg", notes: MOCK_NOTES, signed: true as boolean | null, status: "available", message: null as string | null };
      if (u === null) {
        return null;
      }
      switch (u) {
        case "current":
          return { ...base, latest: "v0.10.2", status: "current" };
        case "unpublished":
          return { ...base, latest: null, url: null, download: null, notes: null, signed: null, status: "unpublished" };
        case "fail":
          return { ...base, latest: null, url: null, download: null, notes: null, signed: null, status: "unreachable", message: "Could not reach the release feed: connection timed out" };
        case "unsigned":
          return { ...base, signed: false };
        case "nonotes":
          return { ...base, notes: null };
        default:
          return base;
      }
    }
    case "stage_update":
      await sleep(1200);
      updateStaged = "0.10.3";
      return updateStaged;
    case "staged_update":
      return updateStaged;
    case "set_update_policy":
      (window as unknown as { __mockUpdatePolicy?: unknown }).__mockUpdatePolicy = args.installOnQuit;
      return null;
    case "install_update": {
      // updscn=feed|nosigned|profiles：安装直接以对应错误码失败；默认：第一次下载中断，第二次成功。
      const scn = query.get("updscn");
      updateInstalls += 1;
      if (scn === "feed" || scn === "nosigned") {
        throw { status: 0, body: null, message: "mock", code: scn === "feed" ? "feed_unavailable" : "no_signed_update" };
      }
      if (scn === "profiles" && updateInstalls === 1) {
        throw { status: 0, body: null, message: "1 profile(s) are open; close them first", code: "profiles_open" };
      }
      updateInstall = { startedAt: Date.now() };
      await sleep(4000);
      updateInstall = null;
      if (!scn && updateInstalls === 1) {
        throw { status: 0, body: null, message: "error sending request: connection reset by peer", code: "update_failed" };
      }
      return null;
    }
    case "update_progress": {
      const u = updateInstall;
      const total = 90_000_000;
      return u
        ? { stage: "downloading", received: Math.min(total, Math.round(((Date.now() - u.startedAt) / 4000) * total)), total, error: null }
        : { stage: "idle", received: 0, total: null, error: null };
    }
    case "recovery_status":
      return { has_key: true, created_at: null, pending: [] };
    case "org_recoveries":
      return attempts;
    case "recovery_cancel": {
      const i = attempts.findIndex((a) => a.id === args.id);
      if (i >= 0) {
        attempts.splice(i, 1);
      }
      return null;
    }
    case "projects":
      return projects;
    case "profiles": {
      const pid = args.projectId as string | null;
      // 结果按发出时的用户计算：慢响应在换账号后返回，就是「旧会话的数据」。
      const who = me.user_id;
      const out = who === OTHER.user_id ? otherRows : pid ? rows.filter((r) => r.project_id === pid) : rows;
      const slow = query.get("slowProject");
      const delay = slow && pid === slow ? Number(query.get("slowMs") ?? 3000) : ctl.profilesDelay;
      if (delay > 0) {
        await sleep(delay);
        if (who !== me.user_id) {
          ctl.crossUser += 1;
        }
        if (slow && pid === slow && query.has("slowFail")) {
          throw { status: 504, message: "项目 A 超时（模拟）", body: null };
        }
      }
      return out.map((r) => {
        const problem = proxyProblem(r);
        // 绑定的节点已删除：agent 的列表里没有代理对象，只有原因。
        return problem === "missing" ? { ...r, proxy: null, proxy_problem: problem } : { ...r, proxy_problem: problem };
      });
    }
    case "shared_with_me":
      if (ctl.sharedFail) {
        throw { status: 503, message: "共享服务暂不可用（模拟）", body: null };
      }
      return me.user_id === OTHER.user_id ? [] : shared;
    case "personas":
      // 字段补齐到 Persona 的形状，环境编辑对话框才能打开（按 os 过滤机器）。
      return [{ id: "mac-chrome", name: "Mac Chrome", os: query.has("otherOs") ? "Windows 11" : "macOS 15", gpu: "Apple M2", screen: "1512x982", weight: 1, source: null }];
    case "preview":
      // 只记录预览请求里的时区，用于核对「跟随出口」取的是哪次检测（docs/27b N04）。
      previews.push((args.spec as { timezone: string | null }).timezone);
      throw { status: 0, body: null, message: "preview not mocked" };
    case "proxies": {
      // ?r2：R2 验收用的本机/团队同 ID 节点；默认：本机为订阅分组样本，团队为 R6 团队样本。
      const origin = (args.origin as string | null) ?? (local ? "local" : "team");
      if (origin === "local") {
        return localProxies.map((p) => ({ ...p }));
      }
      return teamProxies.map((p) => (r2 ? { ...p } : { ...p, shared_with_profiles: teamShared(p) }));
    }
    // 自动备份、批量导出与覆盖导入（上游 0.10.10–0.11.1）。`?mock=local&backup=fail` 显示备份停止的提示。
    case "backup_status":
      return { ...backup };
    case "backup_set":
      Object.assign(backup, { enabled: args.enabled, hours: args.hours, keep: args.keep, dir: args.dir, problem: null });
      if (args.passphrase) {
        backup.has_passphrase = true;
      }
      return { ...backup };
    case "backup_run":
      Object.assign(backup, { copied: backup.profiles, last: Math.floor(Date.now() / 1000), bytes: 48_000_000 });
      return { ...backup };
    case "export_dir":
      return { dir: "/Users/demo/Downloads", sep: "/" };
    case "transfer_progress":
      transferPct = Math.min(95, transferPct + 20);
      return { percent: transferPct };
    case "export_profiles":
      transferPct = 0;
      await new Promise((r) => setTimeout(r, 2500));
      return { path: args.path, bytes: 2_400_000 };
    case "import_project":
      transferPct = 0;
      await new Promise((r) => setTimeout(r, 1500));
      return args.replace
        ? { replaced: 2, added: 1, open: ["已打开的环境"], trashed: [], failed: [] }
        : { project_id: "p-import", projects: 1, profiles: 3 };
    case "lost_cookies":
      return args.forget ? { forgotten: [], failed: [] } : { profiles: ["a"] };
    case "vault_status":
      return { available: true, unreadable: localProxies.filter((p) => unreadableIds.has(p.id)).map((p) => p.name) };
    case "proxy_references":
      return localReferences();
    case "set_proxy_disabled": {
      const p = localProxies.find((x) => x.id === args.id);
      if (!p) {
        throw { status: 0, body: null, message: "no such proxy" };
      }
      p.disabled = !!args.disabled;
      return { id: p.id, disabled: p.disabled };
    }
    case "save_profile": {
      // 批量分配代理（BulkBar）：新绑定到已停用的节点由「后端」拒绝。
      const input = args.profile as Profile & { proxy_id?: string };
      const row = rows.find((r) => r.id === input.id);
      if (!row) {
        throw { status: 404, body: null, message: "not found" };
      }
      const want = input.proxy_id ?? input.proxy?.id ?? "";
      const list = row.origin === "local" ? localProxies : teamProxies;
      const target = list.find((x) => x.id === want);
      if (want && target?.disabled && row.proxy?.id !== want) {
        throw { status: 0, body: null, message: "disabled", code: "err.proxyDisabled" };
      }
      await sleep(40);
      row.proxy = target ? { id: target.id, name: target.name, kind: target.kind, display: `${target.host}:${target.port}`, has_rotation: false, country: target.last_country, last_ip: target.last_ip, last_timezone: null } : null;
      return { id: row.id };
    }
    case "trash":
      return trashRows.map((r) => ({ ...r }));
    case "restore_profile": {
      const i = trashRows.findIndex((r) => r.id === args.id);
      if (i < 0) {
        throw { status: 404, body: null, message: "not found" };
      }
      const [row] = trashRows.splice(i, 1);
      rows.push(row);
      return { proxy_problem: proxyProblem(row) };
    }
    case "check_proxy": {
      checks.push(args.target);
      const { url, record } = resolveTarget(args.target as Target);
      if (!r2 && (url.includes("timeout-") || url.includes("noip-") || url.includes("batch-") || query.has("px20"))) {
        // R6 批测：统计并发峰值，按主机名给出超时 / 检测服务无 IP / 成功。
        ctl.checkActive++;
        ctl.checkPeak = Math.max(ctl.checkPeak, ctl.checkActive);
        try {
          await sleep(Number(query.get("checkMs") ?? 600));
        } finally {
          ctl.checkActive--;
        }
        if (url.includes("timeout-")) {
          return { ok: false, error: "timed out", error_code: "timeout" };
        }
        if (url.includes("noip-")) {
          return { ok: false, error: "no ip", error_code: "noIp", error_detail: "rate limited" };
        }
        if (record) {
          const p = localProxies.find((x) => x.id === record);
          if (p) {
            p.last_ip = "198.51.100.77";
            p.last_country = "SG";
            p.last_checked_at = new Date().toISOString();
          }
        }
        return { ok: true, ip: "198.51.100.77", country: "SG", city: "Singapore", timezone: "Asia/Singapore", ms: 180 };
      }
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
        p.last_checked_at = new Date().toISOString();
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
        const origin = (args.origin as string | null) ?? (local ? "local" : "team");
        const input = args.proxy as Partial<LocalProxy>;
        // 团队节点：无变更权的由「服务端」拒绝（受限成员改别人添加的节点）。
        const old = teamProxies.find((x) => x.id === input.id);
        if (origin === "team" && old && old.may_change === false && query.has("member")) {
          throw { status: 403, body: { error: "refused", reason: "proxy_not_yours" }, message: "refused", code: "err.proxyNotYours" };
        }
        return saveProxy(input, origin === "local" ? localProxies : teamProxies);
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
      const origin = (args.origin as string | null) ?? (local ? "local" : "team");
      const list = origin === "local" ? localProxies : teamProxies;
      const i = list.findIndex((p) => p.id === args.id);
      if (i < 0) {
        return null;
      }
      // 删除复核（N07）：确认框预览时的引用数与此刻不同就拒绝，什么都不删。
      const used = origin === "local" ? (localReferences().by_proxy[String(args.id)]?.profiles ?? 0) : teamShared(list[i]) ?? 0;
      if (typeof args.expectRefs === "number" && args.expectRefs !== used) {
        throw { status: 409, body: { error: "conflict", message: "proxy_refs_changed" }, message: "conflict", code: "err.proxyRefsChanged" };
      }
      if (origin === "local") {
        goneLocal.add(list[i].id);
      }
      list.splice(i, 1);
      return null;
    }
    case "mihomo_read":
      await sleep(300);
      return mihomoRead(args);
    case "launch": {
      launches.push(String(args.profileId));
      await sleep(Number(query.get("launchMs") ?? 800));
      const p = [...rows, ...shared].find((r) => r.id === args.profileId);
      if (!p) {
        throw { status: 404, message: "not found", body: null };
      }
      const left = failing.get(p.id) ?? 0;
      if (left > 0) {
        failing.set(p.id, left - 1);
        throw { status: 0, message: `${p.name} 的浏览器启动失败（模拟）`, body: null };
      }
      const listed = (name: string) => (query.get(name) ?? "").split(",").includes(p.id);
      if (listed("exitAsk") && !args.allowUnresolvedExit) {
        throw bad("err.exitUnresolved");
      }
      const warnings = listed("exitAsk")
        ? [{ code: "exit_unresolved" }]
        : listed("exitWarn")
          ? [
              { code: "exit_changed", previous: { country: "US", timezone: "America/New_York" }, current: { country: "DE", timezone: "Europe/Berlin" } },
              { code: "timezone_mismatch", pinned: "America/New_York", exit: "Europe/Berlin" },
            ]
          : [];
      if (p.origin === "local") {
        p.running = true;
      } else {
        if (p.lock && p.lock.user_id !== ME.user_id && !args.force) {
          throw { status: 409, message: "locked", body: null };
        }
        p.lock = { user_id: ME.user_id, user_email: ME.email, machine_name: MACHINE, acquired_at: new Date().toISOString(), expires_at: "2026-12-16T09:00:00Z" };
      }
      return { restrictions: {}, warnings };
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
    // 其他页面的列表命令：名字不以 s / _list 结尾，单独给空数组，避免切页时页面因 null 崩溃。
    case "all_extensions_with":
    case "extension_catalogue":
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
const dispatch = withR9(withR7(handle));
(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
  invoke: (cmd: string, args: Record<string, unknown> = {}) => dispatch(cmd, args),
  transformCallback: () => ++callbackId,
  metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
};
// 事件插件：listen 返回的取消函数会调用它；模拟层不派发原生事件，空实现即可。
(window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
