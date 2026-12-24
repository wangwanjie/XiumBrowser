// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** R9 线路页（docs/27b §3、docs/27-r9-record.md）的模拟场景，包在 tauriMock.ts 的命令处理外面。
 *
 *  只在地址带下列参数时接管命令，不带时一律交回原处理（默认行为不变）。数据全部虚构，口令是虚构标记串。
 *
 *  - `r9`：实验开关打开。本机多 9 个节点（HTTPS 可用 4 个、与办公网关同地址的副本、SOCKS5、已停用、
 *    凭据不可读、「临时节点」——保存时按「期间已被删除」拒绝），4 条线路：
 *    · 办公网关 / 联调实验室：版本 1 已验证并在用，版本 2（改了检测服务）待验证；绑定 6 个环境，2 个运行中（用版本 1）；
 *    · 联调-待验证：从未检测（检测时出口到不了检测服务 → 验证未完成）；
 *    · 测试出口线路：出口认证失败；
 *    · 实验室线路：通过过，但入口节点后来改了 → 需要重新验证；绑定 1 个环境。
 *  - `r9off`：同样的数据，实验开关关闭（只读，启动被阻断）。
 *  - `r9old`：旧 Agent：线路命令一律 `err.routesUnsupported`，环境行没有 network 字段。
 *  - `r9checkMs=900`：整线检测耗时。
 *  检测结果按节点决定：入口是「备用入口（不可达）」→ 入口不可达；出口是「测试出口」→ 出口认证失败；
 *  出口是「隔离出口」→ 验证未完成（检测服务不可用）；其余通过。
 *  运行时 `window.__mockR9`：`state`（线路与节点）、`touchNode(id)`（模拟节点被改，配置代次加一）。 */

import type { LocalProxy, Profile, RouteCheckRow, RouteCheckStage, RouteFailureCode, RouteStageName } from "../api";

type Handler = (cmd: string, args: Record<string, unknown>) => Promise<unknown>;

const query = new URLSearchParams(location.search);
const on = query.has("r9") || query.has("r9off");
const old = query.has("r9old");
let experiment = query.has("r9") && !query.has("r9off");
const combinations = [{ entry: "https", exit: "https" }, { entry: "mihomo", exit: "http" }, { entry: "mihomo", exit: "socks5" }];
const checkMs = Number(query.get("r9checkMs") ?? 900);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const refuse = (code: string, message = code) => ({ status: 0, body: null, message, code });
const FAKE = "XB-R9-FAKE-SECRET";
const now = Date.now();
const ago = (min: number) => new Date(now - min * 60_000).toISOString();

const https = (id: string, name: string, host: string, port = 443, extra: Partial<LocalProxy> = {}): LocalProxy => ({
  id, name, kind: "https", host, port, username: "r9-user", password: FAKE, last_country: null, last_ip: null, rotate_url: null, checker_url: null, group_id: "r9", group_name: "R9 线路节点", ...extra,
});

const nodes: LocalProxy[] = [
  https("r9-entry", "VMess 订阅", "vmess.example.test", 443, { kind: "mihomo" }),
  https("r9-http", "HTTP 出口", "http.example.test", 8080, { kind: "http" }),
  https("r9-gw", "办公网关", "gw.example.test"),
  https("r9-lab", "联调实验室", "lab.example.test", 8443),
  https("r9-auth", "测试出口", "exit-auth.example.test"),
  https("r9-nochk", "隔离出口", "exit-nochk.example.test"),
  https("r9-down", "备用入口（不可达）", "entry-down.example.test"),
  https("r9-dup", "办公网关-副本", "gw.example.test"),
  https("r9-vanish", "临时节点", "temp.example.test"),
  https("r9-off", "停用的 HTTPS", "off.example.test", 443, { disabled: true }),
  https("r9-unread", "凭据不可读", "locked.example.test"),
  { id: "r9-socks", name: "旧 SOCKS 节点", kind: "socks5", host: "socks.example.test", port: 1080, username: null, password: null, last_country: null, last_ip: null, rotate_url: null, checker_url: null, group_id: "r9", group_name: "R9 线路节点" },
];
const unreadable = new Set(["r9-unread"]);
/** 节点配置代次：检测通过时记下，之后节点被改就加一（线路 → 需要重新验证）。 */
const configRev: Record<string, number> = Object.fromEntries(nodes.map((n) => [n.id, 1]));
configRev["r9-lab"] = 2;

interface Rev {
  revision: number;
  entry: string;
  exit: string;
  checker: string | null;
  check_state: "unverified" | "passed" | "failed" | "incomplete";
  checked_at: string | null;
  created_at: string;
  entry_rev: number | null;
  exit_rev: number | null;
}
interface MockRoute {
  id: string;
  name: string;
  active: number | null;
  head: number;
  revisions: Rev[];
  deleted: boolean;
  created_at: string;
}

const rev = (revision: number, entry: string, exit: string, state: Rev["check_state"], checkedMin: number | null, extra: Partial<Rev> = {}): Rev => ({
  revision, entry, exit, checker: null, check_state: state, checked_at: checkedMin === null ? null : ago(checkedMin), created_at: ago(600), entry_rev: state === "passed" ? configRev[entry] : null, exit_rev: state === "passed" ? configRev[exit] : null, ...extra,
});

const routes: MockRoute[] = [
  { id: "rt-office", name: "办公网关 / 联调实验室", active: 1, head: 2, deleted: false, created_at: ago(900), revisions: [rev(1, "r9-gw", "r9-lab", "passed", 120), rev(2, "r9-gw", "r9-lab", "unverified", null, { checker: "https://checker.example.test/json?key=XB-R9-CHECKER-KEY" })] },
  { id: "rt-new", name: "联调-待验证", active: null, head: 1, deleted: false, created_at: ago(300), revisions: [rev(1, "r9-gw", "r9-nochk", "unverified", null)] },
  { id: "rt-auth", name: "测试出口线路", active: null, head: 1, deleted: false, created_at: ago(200), revisions: [rev(1, "r9-gw", "r9-auth", "failed", 45)] },
  // 通过时入口代次为 1，之后入口被改（现在是 2）→ 需要重新验证。
  { id: "rt-stale", name: "实验室线路", active: 1, head: 1, deleted: false, created_at: ago(800), revisions: [rev(1, "r9-lab", "r9-gw", "passed", 300, { entry_rev: 1 })] },
];

/** 检测历史（route_checks 的行，每次每阶段一行）。 */
const history: (RouteCheckRow & { route_id: string })[] = [];
const STAGES: RouteStageName[] = ["entry_connect", "entry_tls", "entry_tunnel", "exit_tls", "exit_tunnel", "verify"];

/** 线路绑定：环境 ID → 线路 ID；运行中会话的快照：环境 ID → 版本。 */
const bindings = new Map<string, string>();
const runs = new Map<string, number>();
const r9Profiles: Profile[] = [];

function profileRow(id: string, name: string, route: string | null, running: boolean): Profile {
  return {
    id, origin: "local", shared_with: 0, project_id: "p-local", project_name: "本地调试", name, tags: ["线路"], status: "warming", persona_id: "mac-chrome", fp_seed: [...id].reduce((n, c) => n * 31 + c.charCodeAt(0), 7) % 1e9,
    proxy: route ? { id: `xbroute-${route}`, name: `线路：${routes.find((r) => r.id === route)?.name}（需新版本 / requires a newer XiumBrowser）`, kind: "xbroute", display: "xiumbrowser-route.invalid:9", has_rotation: false, country: null, last_ip: null, last_timezone: null } : null,
    timezone: null, languages: null, lock: null, permissions: ["view", "launch", "edit_profile", "edit_fingerprint", "edit_proxy", "reveal_secrets", "export_cookies", "create_profile", "delete_profile", "manage_access"], running, last_opened_at: ago(60), allow_no_proxy: false,
  } as Profile;
}
for (let i = 1; i <= 6; i++) {
  r9Profiles.push(profileRow(`r9-p${i}`, `线路环境-${i}`, "rt-office", i <= 2));
  bindings.set(`r9-p${i}`, "rt-office");
  if (i <= 2) {
    runs.set(`r9-p${i}`, 1);
  }
}
r9Profiles.push(profileRow("r9-p7", "实验室环境", "rt-stale", false));
bindings.set("r9-p7", "rt-stale");
r9Profiles.push(profileRow("r9-p8", "待绑定环境", null, false));

function nodeSummary(id: string) {
  const n = nodes.find((x) => x.id === id);
  if (!n) {
    return { id, name: "已删除的节点", kind: "https", host: "", port: 0, config_rev: 0, deleted: true };
  }
  return { id: n.id, name: n.name, kind: n.kind, host: n.host, port: n.port, config_rev: configRev[n.id] ?? 1, deleted: false };
}

/** 与后端 `revision_state` 同样的规则：通过过、但节点代次变了 → stale。 */
function revState(r: Rev): string {
  if (r.check_state === "passed") {
    return r.entry_rev === configRev[r.entry] && r.exit_rev === configRev[r.exit] ? "passed" : "stale";
  }
  return r.check_state;
}

function describe(r: MockRoute) {
  const shown = [r.head, r.active].filter((x, i, a): x is number => x !== null && a.indexOf(x) === i);
  const revisions = shown.map((n) => {
    const v = r.revisions.find((x) => x.revision === n)!;
    return { revision: v.revision, entry: nodeSummary(v.entry), exit: nodeSummary(v.exit), checker_url_set: v.checker !== null, check_state: revState(v), checked_at: v.checked_at, created_at: v.created_at };
  });
  const activeRev = r.active === null ? null : r.revisions.find((x) => x.revision === r.active)!;
  const state = r.deleted ? "deleted" : activeRev === null ? "pending" : revState(activeRev) === "passed" ? "active" : "stale";
  const bound = [...bindings.entries()].filter(([, rid]) => rid === r.id).map(([pid]) => pid);
  return {
    id: r.id, origin: "local", name: r.name, state, active_revision: r.active, head_revision: r.head, pending_revision: r.active !== r.head,
    revisions, profiles: { bound: bound.length, trashed: 0, running: bound.filter((pid) => r9Profiles.find((p) => p.id === pid)?.running).length },
    created_at: r.created_at, updated_at: r.created_at,
  };
}

function placeholders(): LocalProxy[] {
  return routes.filter((r) => !r.deleted).map((r) => ({
    id: `xbroute-${r.id}`, name: `线路：${r.name}（需新版本 / requires a newer XiumBrowser）`, kind: "xbroute", host: "xiumbrowser-route.invalid", port: 9, username: null, password: null, last_country: null, last_ip: null, rotate_url: null, checker_url: null,
  }));
}

/** 与后端 `validate_hops` 同样的拒绝顺序。 */
function validateHops(entry: string, exit: string) {
  if (entry === exit) {
    throw refuse("err.routeSameNode");
  }
  for (const id of [entry, exit]) {
    if (id.startsWith("xbroute-")) {
      throw refuse("err.routeNested");
    }
    // 「临时节点」模拟打开编辑器之后被别人删除。
    if (id === "r9-vanish" || !nodes.some((n) => n.id === id)) {
      throw refuse("err.routeNodeMissing");
    }
    if (unreadable.has(id)) {
      throw refuse("err.routeCredentials");
    }
  }
  const e = nodes.find((n) => n.id === entry)!;
  const x = nodes.find((n) => n.id === exit)!;
  if (!combinations.some((c) => c.entry === e.kind && c.exit === x.kind)) {
    throw refuse("err.routeUnsupported");
  }
  if (e.host === x.host && e.port === x.port) {
    throw refuse("err.routeSameNode");
  }
}

function stagesFor(entry: string, exit: string): { stages: RouteCheckStage[]; outcome: "passed" | "failed" | "incomplete"; failed: RouteStageName | null; code: RouteFailureCode | null } {
  const ms = [42, 61, 118, 73, 96, 210];
  let failAt = -1;
  let code: RouteFailureCode | null = null;
  let status: RouteCheckStage["status"] = "failed";
  if (entry === "r9-down") {
    failAt = 0;
    code = "entryUnreachable";
  } else if (exit === "r9-auth") {
    failAt = 4;
    code = "exitAuth";
  } else if (exit === "r9-nochk") {
    failAt = 5;
    code = "checkerUnavailable";
    status = "incomplete";
  }
  const stages = STAGES.map((stage, i): RouteCheckStage => {
    if (entry === "r9-entry" && (stage === "entry_tls" || stage === "exit_tls")) {
      return { stage, status: "not_run", code: null, duration_ms: null };
    }
    if (failAt < 0 || i < failAt) {
      return { stage, status: "ok", code: null, duration_ms: ms[i] };
    }
    if (i === failAt) {
      return { stage, status, code, duration_ms: ms[i] };
    }
    return { stage, status: "not_run", code: null, duration_ms: null };
  });
  return { stages, outcome: failAt < 0 ? "passed" : status === "incomplete" ? "incomplete" : "failed", failed: failAt < 0 ? null : STAGES[failAt], code };
}

function live(id: unknown): MockRoute {
  const r = routes.find((x) => x.id === id && !x.deleted);
  if (!r) {
    throw refuse("err.routeMissing");
  }
  return r;
}

function requireOn() {
  if (!experiment) {
    throw refuse("err.routeExperimentOff");
  }
}

function requireLocal(args: Record<string, unknown>) {
  if (args.origin !== undefined && args.origin !== "local") {
    throw refuse("err.routeOrigin");
  }
}

/** 线路相关命令与对环境列表、代理列表的补充。 */
async function r9Command(cmd: string, args: Record<string, unknown>, base: Handler): Promise<unknown> {
  if (old) {
    if (cmd === "route_capabilities" || cmd === "list_routes" || cmd === "save_route" || cmd === "delete_route" || cmd === "check_route" || cmd === "publish_route" || cmd === "route_checks" || cmd === "bind_profile_network") {
      throw refuse("err.routesUnsupported");
    }
    return base(cmd, args);
  }
  switch (cmd) {
    case "set_routes_enabled":
      requireLocal(args);
      experiment = args.enabled === true;
      return r9Command("route_capabilities", args, base);
    case "route_capabilities":
      requireLocal(args);
      return {
        version: 1, experiment, experiment_env: "XIUMBROWSER_EXPERIMENT_ROUTES", hops: 2, origins: ["local"],
        can_toggle: true, combinations, certificate_policy: "system_roots", stages: STAGES, fallback: "none",
      };
    case "list_routes":
      requireLocal(args);
      return { experiment, routes: routes.filter((r) => !r.deleted || args.includeDeleted).map(describe) };
    case "route_checks": {
      requireLocal(args);
      const limit = Number(args.limit ?? 60);
      return history.filter((h) => h.route_id === args.id).slice(-limit).reverse().map(({ route_id: _route, ...row }) => row);
    }
    case "save_route": {
      requireLocal(args);
      requireOn();
      await sleep(120);
      const draft = args.route as { id?: string | null; name: string; entry_id: string; exit_id: string; checker_url?: string | null };
      if (!draft.name?.trim() || !draft.entry_id || !draft.exit_id) {
        throw refuse("err.routeInvalid");
      }
      validateHops(draft.entry_id, draft.exit_id);
      const checker = draft.checker_url?.trim() || null;
      if (draft.id) {
        const r = live(draft.id);
        const head = r.revisions.find((x) => x.revision === r.head)!;
        if (head.entry !== draft.entry_id || head.exit !== draft.exit_id || head.checker !== checker) {
          r.head += 1;
          r.revisions.push(rev(r.head, draft.entry_id, draft.exit_id, "unverified", null, { checker, created_at: new Date().toISOString() }));
        }
        r.name = draft.name.trim();
        return describe(r);
      }
      const r: MockRoute = { id: `rt-${routes.length + 1}`, name: draft.name.trim(), active: null, head: 1, deleted: false, created_at: new Date().toISOString(), revisions: [rev(1, draft.entry_id, draft.exit_id, "unverified", null, { checker })] };
      routes.push(r);
      return describe(r);
    }
    case "delete_route": {
      requireLocal(args);
      requireOn();
      const r = live(args.id);
      if ([...bindings.values()].includes(r.id)) {
        throw refuse("err.routeInUse");
      }
      r.deleted = true;
      return {};
    }
    case "check_route": {
      requireLocal(args);
      requireOn();
      const r = live(args.id);
      const n = typeof args.revision === "number" ? args.revision : r.head;
      const v = r.revisions.find((x) => x.revision === n);
      if (!v) {
        throw refuse("err.routeMissing");
      }
      if (!nodes.some((x) => x.id === v.entry) || !nodes.some((x) => x.id === v.exit)) {
        throw refuse("err.routeNodeMissing");
      }
      const before = [configRev[v.entry], configRev[v.exit]];
      await sleep(checkMs);
      const res = stagesFor(v.entry, v.exit);
      const at = new Date().toISOString();
      const op = `op-${Math.random().toString(36).slice(2, 10)}`;
      // 检测期间节点被改：结果不算数（state = unverified）。
      const changed = before[0] !== configRev[v.entry] || before[1] !== configRev[v.exit];
      if (!changed) {
        if (res.outcome === "passed" && r.active === null) {
          r.active = n;
        }
        v.check_state = res.outcome;
        v.checked_at = at;
        v.entry_rev = res.outcome === "passed" ? configRev[v.entry] : null;
        v.exit_rev = res.outcome === "passed" ? configRev[v.exit] : null;
      }
      for (const s of res.stages) {
        history.push({ route_id: r.id, revision: n, operation_id: op, stage: s.stage, code: s.code, duration_ms: s.duration_ms, checked_at: at, outcome: s.status });
      }
      return {
        route_id: r.id, revision: n, operation_id: op, outcome: res.outcome, state: changed ? "unverified" : res.outcome, failed_stage: res.failed, code: res.code, stages: res.stages,
        total_ms: res.stages.reduce((sum, s) => sum + (s.duration_ms ?? 0), 0) + 35,
        exit: res.outcome === "passed" ? { ip: "203.0.113.45", country: "JP", timezone: "Asia/Tokyo", location: null } : null, checked_at: at,
      };
    }
    case "publish_route": {
      requireLocal(args);
      requireOn();
      const r = live(args.id);
      const v = r.revisions.find((x) => x.revision === args.revision);
      if (!v || revState(v) !== "passed") {
        throw refuse("err.routeUnverified");
      }
      r.active = v.revision;
      return {};
    }
    case "bind_profile_network": {
      requireLocal(args);
      const binding = args.binding as { kind: string; route_id?: string; proxy_id?: string };
      const pid = String(args.profileId);
      if (binding.kind === "route") {
        requireOn();
        const r = live(binding.route_id);
        const d = describe(r);
        if (d.state !== "active") {
          throw refuse(d.state === "stale" ? "err.routeStale" : "err.routeUnverified");
        }
        await sleep(80);
        bindings.set(pid, r.id);
        const row = r9Profiles.find((p) => p.id === pid);
        if (row) {
          Object.assign(row, profileRow(row.id, row.name, r.id, row.running), { running: row.running });
        }
        return { network: { kind: "route", route_id: r.id } };
      }
      bindings.delete(pid);
      const row = r9Profiles.find((p) => p.id === pid);
      if (row) {
        const target = nodes.find((n) => n.id === binding.proxy_id);
        row.proxy = target ? { id: target.id, name: target.name, kind: target.kind, display: `${target.host}:${target.port}`, has_rotation: false, country: null, last_ip: null, last_timezone: null } : null;
      }
      return { network: binding };
    }
    case "proxies": {
      const list = (await base(cmd, args)) as LocalProxy[];
      const origin = (args.origin as string | null) ?? "local";
      return origin === "local" ? [...list, ...nodes.map((n) => ({ ...n })), ...placeholders()] : list;
    }
    case "proxy_references": {
      const refs = (await base(cmd, args)) as { scope: string; by_proxy: Record<string, unknown>; unreadable: string[] };
      return { ...refs, unreadable: [...refs.unreadable, ...unreadable] };
    }
    case "profiles": {
      const list = (await base(cmd, args)) as Profile[];
      const pid = args.projectId as string | null;
      const extra = r9Profiles.filter((p) => !pid || p.project_id === pid);
      // 每行附上网络绑定与运行快照（agent profiles.list 的 network / network_run）。
      return [...list, ...extra.map((p) => ({ ...p }))].map((p) => {
        if (p.origin !== "local") {
          return p;
        }
        const route = bindings.get(p.id);
        const network = route
          ? { kind: "route", route_id: route }
          : p.proxy
            ? { kind: "single", proxy_id: p.proxy.id }
            : p.allow_no_proxy
              ? { kind: "direct" }
              : { kind: "pending" };
        const r = route ? routes.find((x) => x.id === route) : undefined;
        const v = r ? r.revisions.find((x) => x.revision === (runs.get(p.id) ?? r.active)) : undefined;
        const networkRun = route && p.running && v ? { route_id: route, revision: v.revision, entry_node_id: v.entry, exit_node_id: v.exit, entry_rev: v.entry_rev ?? 0, exit_rev: v.exit_rev ?? 0 } : null;
        return { ...p, network, network_run: networkRun };
      });
    }
    case "launch": {
      // 线路环境的启动：与后端 plan 相同的阻断。
      const pid = String(args.profileId);
      const route = bindings.get(pid);
      if (route) {
        if (!experiment) {
          throw refuse("err.routeExperimentOff");
        }
        const r = live(route);
        const d = describe(r);
        if (d.state !== "active") {
          throw refuse(d.state === "stale" ? "err.routeStale" : "err.routeUnverified");
        }
        await sleep(400);
        const row = r9Profiles.find((p) => p.id === pid);
        if (row) {
          row.running = true;
          runs.set(pid, r.active ?? 0);
        }
        return { restrictions: {} };
      }
      return base(cmd, args);
    }
    case "stop": {
      const row = r9Profiles.find((p) => p.id === args.profileId);
      if (row) {
        await sleep(200);
        row.running = false;
        runs.delete(row.id);
        return null;
      }
      return base(cmd, args);
    }
    default:
      return base(cmd, args);
  }
}

Object.assign(window, {
  __mockR9: {
    state: { routes, nodes, bindings, configRev },
    /** 模拟节点被改（例如改了口令）：配置代次加一，引用它的已验证版本变为「需要重新验证」。 */
    touchNode: (id: string) => {
      configRev[id] = (configRev[id] ?? 1) + 1;
    },
  },
});

export function withR9(base: Handler): Handler {
  if (!on && !old) {
    return base;
  }
  return (cmd, args) => r9Command(cmd, args, base);
}
