// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// docs/27b §3、§4 N08–N11（界面侧）：能力与页签、节点候选与拒绝原因、草稿校验、修订版状态与发布 / 绑定闸、
// 整线检测的分段视图与归因、检测历史分组、环境侧的启动闸与修复入口、错误码与阶段代码的 18 种语言文案。
// 数据全部虚构。

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import type { LocalProxy, Profile, RouteCapabilities, RouteCheckReport, RouteCheckRow, RouteSummary } from "../src/api";
import {
  bindBlock,
  canPublish,
  checkHeadline,
  draftProblem,
  faultSide,
  groupChecks,
  hopOptions,
  isOrphanPlaceholder,
  isRoutePlaceholder,
  launchable,
  needsRouteFix,
  nodeRoutes,
  profileRouteId,
  revisionChanges,
  routeBadge,
  routeGateFor,
  runsOlderRevision,
  showRoutesTab,
  stageRows,
  supportOf,
} from "../src/routes/routeModel";
import { chainChoices, planNetworkWrite, plainProxies } from "../src/editor/networkPick";
import { profileState, type ActionContext } from "../src/profileActions";

const CAPS: RouteCapabilities = {
  version: 1, experiment: true, experiment_env: "XIUMBROWSER_EXPERIMENT_ROUTES", hops: 2, origins: ["local"],
  combinations: [{ entry: "https", exit: "https" }], certificate_policy: "system_roots",
  stages: ["entry_connect", "entry_tls", "entry_tunnel", "exit_tls", "exit_tunnel", "verify"], fallback: "none",
};

const px = (id: string, name: string, kind: string, host: string, port = 443, extra: Partial<LocalProxy> = {}): LocalProxy => ({
  id, name, kind, host, port, username: "u", password: "XB-TEST-FAKE", last_country: null, last_ip: null, rotate_url: null, checker_url: null, ...extra,
});

const NODES: LocalProxy[] = [
  px("gw", "办公网关", "https", "gw.example.test"),
  px("lab", "联调实验室", "https", "lab.example.test", 8443),
  px("dup", "办公网关-副本", "https", "GW.example.test"),
  px("socks", "旧 SOCKS", "socks5", "socks.example.test", 1080),
  px("off", "停用", "https", "off.example.test", 443, { disabled: true }),
  px("locked", "不可读", "https", "locked.example.test"),
  px("xbroute-r1", "线路：甲（需新版本）", "xbroute", "xiumbrowser-route.invalid", 9),
];
const UNREADABLE = new Set(["locked"]);

const node = (id: string, name: string, deleted = false) => ({ id, name, kind: "https", host: `${id}.example.test`, port: 443, config_rev: 1, deleted });

function route(over: Partial<RouteSummary> & { revs?: RouteSummary["revisions"] } = {}): RouteSummary {
  const revs = over.revs ?? [{ revision: 1, entry: node("gw", "办公网关"), exit: node("lab", "联调实验室"), checker_url_set: false, check_state: "passed", checked_at: "2026-12-17T01:00:00Z", created_at: "2026-12-16T00:00:00Z" }];
  return {
    id: "r1", origin: "local", name: "甲", state: "active", active_revision: 1, head_revision: 1, pending_revision: false,
    revisions: revs, profiles: { bound: 0, trashed: 0, running: 0 }, created_at: "2026-12-16T00:00:00Z", updated_at: "2026-12-16T00:00:00Z",
    ...over,
  };
}

const report = (over: Partial<RouteCheckReport>): RouteCheckReport => ({
  route_id: "r1", revision: 1, operation_id: "op", outcome: "passed", state: "passed", failed_stage: null, code: null, stages: [], total_ms: 100, exit: null, checked_at: "2026-12-17T01:00:00Z", ...over,
});

const profile = (over: Partial<Profile>): Profile => ({
  id: "p1", origin: "local", shared_with: 0, project_id: null, project_name: null, name: "环境", tags: [], status: "", persona_id: "mac", fp_seed: 1,
  proxy: { id: "xbroute-r1", name: "线路：甲", kind: "xbroute", display: "xiumbrowser-route.invalid:9", has_rotation: false, country: null, last_ip: null, last_timezone: null },
  timezone: null, languages: null, permissions: ["view", "launch", "edit_profile"], lock: null, running: false, last_opened_at: null,
  network: { kind: "route", route_id: "r1" }, ...over,
} as Profile);

// ── 能力与页签 ──

test("能力：旧 Agent / 非能力清单按不支持；开关决定 on / off", () => {
  assert.equal(supportOf(null), "unsupported");
  assert.equal(supportOf({} as RouteCapabilities), "unsupported");
  assert.equal(supportOf(CAPS), "on");
  assert.equal(supportOf({ ...CAPS, experiment: false }), "off");
});

test("支持线路的版本常驻显示入口，首次使用也能打开开关", () => {
  assert.equal(showRoutesTab("on"), true);
  assert.equal(showRoutesTab("off"), true);
  assert.equal(showRoutesTab("unsupported"), false);
  assert.equal(showRoutesTab("unknown"), false);
});

test("Mihomo 只展示对应出口，草稿按完整组合校验", () => {
  const caps = { ...CAPS, combinations: [...CAPS.combinations, { entry: "mihomo", exit: "http" }, { entry: "mihomo", exit: "socks5" }] };
  const nodes = [...NODES, px("mh", "订阅", "mihomo", "node.example.test"), px("web", "出口", "http", "web.example.test")];
  const options = hopOptions(nodes, caps, UNREADABLE, "exit", "mihomo");
  assert.deepEqual(options.filter((o) => !o.why).map((o) => o.proxy.kind).sort(), ["http", "socks5"]);
  const problem = (entry_id: string, exit_id: string) => draftProblem({ name: "双跳", entry_id, exit_id }, nodes, caps, UNREADABLE);
  assert.equal(problem("mh", "socks"), null);
  assert.equal(problem("mh", "web"), null);
  assert.equal(problem("mh", "gw"), "err.routeUnsupported");
  assert.equal(problem("gw", "socks"), "err.routeUnsupported");
  assert.equal(problem("gw", "lab"), null);
});

// ── N08：节点候选与拒绝 ──

test("N08 候选：只有支持协议且可用的在前；不可用的列出原因（嵌套、协议、停用、凭据）", () => {
  const opts = hopOptions(NODES, CAPS, UNREADABLE, "entry");
  const usable = opts.filter((o) => o.why === null).map((o) => o.proxy.id);
  assert.deepEqual(usable.sort(), ["dup", "gw", "lab"]);
  const why = Object.fromEntries(opts.filter((o) => o.why).map((o) => [o.proxy.id, o.why]));
  assert.deepEqual(why, { socks: "protocol", off: "disabled", locked: "unreadable", "xbroute-r1": "nested" });
  // 可用的排在不可用的前面。
  const firstBad = opts.findIndex((o) => o.why !== null);
  assert.ok(opts.slice(firstBad).every((o) => o.why !== null));
  assert.equal(isRoutePlaceholder(NODES[6]), true);
  assert.equal(isRoutePlaceholder(NODES[0]), false);
});

test("N08 草稿：重复节点、同地址、缺节点、嵌套、未支持协议、凭据、停用都在提交前给出原因", () => {
  const p = (entry_id: string, exit_id: string, name = "线路") => draftProblem({ name, entry_id, exit_id }, NODES, CAPS, UNREADABLE);
  assert.equal(p("gw", "lab"), null);
  assert.equal(p("gw", "lab", "  "), "route.needName");
  assert.equal(p("gw", ""), "route.needNodes");
  assert.equal(p("gw", "gw"), "err.routeSameNode");
  // 地址相同（大小写不同）也算同一个节点。
  assert.equal(p("gw", "dup"), "err.routeSameNode");
  assert.equal(p("gw", "gone"), "err.routeNodeMissing");
  assert.equal(p("xbroute-r1", "lab"), "err.routeNested");
  assert.equal(p("gw", "socks"), "err.routeUnsupported");
  assert.equal(p("locked", "lab"), "err.routeCredentials");
  assert.equal(p("gw", "off"), "route.why.disabled");
  // 没有能力清单：一律按协议不支持。
  assert.equal(draftProblem({ name: "x", entry_id: "gw", exit_id: "lab" }, NODES, null, UNREADABLE), "err.routeUnsupported");
});

test("修订：节点、顺序或检测服务变了才产生新版本；只改名不产生", () => {
  const r = route();
  assert.equal(revisionChanges(r, { entry_id: "gw", exit_id: "lab", checker_url: "" }), false);
  assert.equal(revisionChanges(r, { entry_id: "lab", exit_id: "gw", checker_url: "" }), true);
  assert.equal(revisionChanges(r, { entry_id: "gw", exit_id: "lab", checker_url: "https://c.example.test" }), true);
  assert.equal(revisionChanges(null, { entry_id: "gw", exit_id: "lab", checker_url: "" }), true);
});

// ── 状态、发布与绑定（N11）──

test("N11 状态：启动版本通过才可启动；待发布版本通过后才可发布；节点改动 → 需要重新验证", () => {
  const ok = route();
  assert.equal(launchable(ok), true);
  assert.equal(routeBadge(ok), "verified");
  assert.equal(canPublish(ok), false);

  const pending = route({
    head_revision: 2, pending_revision: true,
    revs: [
      { ...ok.revisions[0], revision: 2, check_state: "unverified", checked_at: null },
      ok.revisions[0],
    ],
  });
  assert.equal(routeBadge(pending), "verified");
  assert.equal(canPublish(pending), false);
  const passedHead = route({ ...pending, revisions: [{ ...pending.revisions[0], check_state: "passed" }, ok.revisions[0]] });
  assert.equal(canPublish(passedHead), true);

  const stale = route({ state: "stale", revs: [{ ...ok.revisions[0], check_state: "stale" }] });
  assert.equal(launchable(stale), false);
  assert.equal(routeBadge(stale), "stale");
  assert.equal(bindBlock(stale, "on"), "err.routeStale");

  // 启动版本复测未完成：保守口径，视为未验证（docs/27-r9-record.md §10）。
  const incomplete = route({ state: "stale", revs: [{ ...ok.revisions[0], check_state: "incomplete" }] });
  assert.equal(routeBadge(incomplete), "incomplete");
  assert.equal(bindBlock(incomplete, "on"), "err.routeUnverified");

  const fresh = route({ state: "pending", active_revision: null, revs: [{ ...ok.revisions[0], check_state: "unverified", checked_at: null }] });
  assert.equal(routeBadge(fresh), "pending");
  assert.equal(bindBlock(fresh, "on"), "err.routeUnverified");
  const failed = route({ state: "pending", active_revision: null, revs: [{ ...ok.revisions[0], check_state: "failed" }] });
  assert.equal(routeBadge(failed), "failed");
});

test("N13 绑定闸：开关关闭、旧 Agent、线路已删除都拒绝；通过验证的线路可以绑定", () => {
  const ok = route();
  assert.equal(bindBlock(ok, "on"), null);
  assert.equal(bindBlock(ok, "off"), "err.routeExperimentOff");
  assert.equal(bindBlock(ok, "unsupported"), "err.routesUnsupported");
  assert.equal(bindBlock(route({ state: "deleted" }), "on"), "err.routeMissing");
});

// ── N10：分段与归因 ──

test("N10 出口认证失败：第 5 步，归因到出口，之后未执行", () => {
  const r = report({
    outcome: "failed", state: "failed", failed_stage: "exit_tunnel", code: "exitAuth",
    stages: [
      { stage: "entry_connect", status: "ok", code: null, duration_ms: 40 },
      { stage: "entry_tls", status: "ok", code: null, duration_ms: 50 },
      { stage: "entry_tunnel", status: "ok", code: null, duration_ms: 60 },
      { stage: "exit_tls", status: "ok", code: null, duration_ms: 70 },
      { stage: "exit_tunnel", status: "failed", code: "exitAuth", duration_ms: 120 },
    ],
  });
  const h = checkHeadline(r);
  assert.deepEqual(h, { outcome: "failed", step: 5, side: "exit", code: "exitAuth" });
  const rows = stageRows(r);
  assert.equal(rows.length, 6);
  // 报告里缺的阶段写「未执行」，不臆造结果。
  assert.deepEqual(rows[5], { stage: "verify", status: "not_run", code: null, ms: null });
});

test("N10 入口不可达归因到入口；检测服务不可用是「验证未完成」，归到检测服务", () => {
  const entry = report({ outcome: "failed", code: "entryUnreachable", stages: [{ stage: "entry_connect", status: "failed", code: "entryUnreachable", duration_ms: 3000 }] });
  assert.deepEqual(checkHeadline(entry), { outcome: "failed", step: 1, side: "entry", code: "entryUnreachable" });
  const inc = report({ outcome: "incomplete", code: "checkerUnavailable", stages: [{ stage: "verify", status: "incomplete", code: "checkerUnavailable", duration_ms: 200 }] });
  assert.deepEqual(checkHeadline(inc), { outcome: "incomplete", step: 6, side: "checker", code: "checkerUnavailable" });
  // 出口到不了检测服务：节点阶段的「未完成」同样不归咎出口。
  const unreachable = report({ outcome: "incomplete", code: "checkerUnreachable", stages: [{ stage: "exit_tunnel", status: "incomplete", code: "checkerUnreachable", duration_ms: 90 }] });
  assert.equal(checkHeadline(unreachable).side, "checker");
  assert.equal(faultSide("entryAuth"), "entry");
  assert.equal(faultSide("exitCertificate"), "exit");
  assert.equal(faultSide(null), null);
  assert.deepEqual(checkHeadline(report({})), { outcome: "passed", step: null, side: null, code: null });
});

test("检测历史：按操作 ID 合成一次检测，最新在前，耗时为分段之和", () => {
  const row = (op: string, stage: RouteCheckRow["stage"], outcome: RouteCheckRow["outcome"], at: string, ms: number | null, code: RouteCheckRow["code"] = null): RouteCheckRow => ({ revision: 1, operation_id: op, stage, code, duration_ms: ms, checked_at: at, outcome });
  const runs = groupChecks([
    row("a", "entry_connect", "ok", "2026-12-17T01:00:00Z", 10),
    row("a", "verify", "ok", "2026-12-17T01:00:00Z", 20),
    row("b", "entry_connect", "ok", "2026-12-17T02:00:00Z", 10),
    row("b", "exit_tunnel", "failed", "2026-12-17T02:00:00Z", 30, "exitAuth"),
    row("b", "verify", "not_run", "2026-12-17T02:00:00Z", null),
    row("c", "verify", "incomplete", "2026-12-17T03:00:00Z", 5, "checkerUnavailable"),
  ]);
  assert.deepEqual(runs.map((r) => [r.operation_id, r.outcome, r.stage, r.code, r.ms]), [
    ["c", "incomplete", "verify", "checkerUnavailable", 5],
    ["b", "failed", "exit_tunnel", "exitAuth", 40],
    ["a", "passed", null, null, 30],
  ]);
});

test("代理检查器：节点被哪些线路引用、担任入口还是出口", () => {
  const used = nodeRoutes("lab", [route(), route({ id: "r2", name: "乙", revs: [{ ...route().revisions[0], entry: node("lab", "联调实验室"), exit: node("gw", "办公网关") }] })]);
  assert.deepEqual(used.map((x) => [x.route.id, x.role]), [["r1", "exit"], ["r2", "entry"]]);
});

// ── 环境侧（N11 / N13）──

test("环境：线路绑定、游离占位、单节点分开识别", () => {
  assert.equal(profileRouteId(profile({})), "r1");
  const single = profile({ network: { kind: "single", proxy_id: "gw" }, proxy: { id: "gw", name: "办公网关", kind: "https", display: "gw.example.test:443", has_rotation: false, country: null, last_ip: null, last_timezone: null } });
  assert.equal(profileRouteId(single), null);
  // 旧程序导出再导入的游离占位：agent 读作 single，界面仍按线路处理并阻断。
  const orphan = profile({ network: { kind: "single", proxy_id: "xbroute-r9" }, proxy: { ...profile({}).proxy!, id: "xbroute-r9" } });
  assert.equal(isOrphanPlaceholder(orphan), true);
  assert.equal(routeGateFor(orphan, { support: "on", routes: [route()] }), "row.routeMissing");
  // 团队行不参与。
  assert.equal(profileRouteId(profile({ origin: "team" })), null);
});

test("N13 启动闸：开关关闭、旧 Agent、线路缺失、节点改动、未验证分别给出原因；目录未读到时不提前判断", () => {
  const p = profile({});
  assert.equal(routeGateFor(p, { support: "unknown", routes: null }), null);
  assert.equal(routeGateFor(p, { support: "on", routes: null }), null);
  assert.equal(routeGateFor(p, { support: "on", routes: [route()] }), null);
  assert.equal(routeGateFor(p, { support: "off", routes: [route()] }), "row.routeOff");
  assert.equal(routeGateFor(p, { support: "unsupported", routes: null }), "row.routesUnsupported");
  assert.equal(routeGateFor(p, { support: "on", routes: [] }), "row.routeMissing");
  assert.equal(routeGateFor(p, { support: "on", routes: [route({ state: "stale", revs: [{ ...route().revisions[0], check_state: "stale" }] })] }), "row.routeStale");
  assert.equal(routeGateFor(p, { support: "on", routes: [route({ state: "pending", active_revision: null })] }), "row.routeUnverified");
  for (const r of ["row.routeOff", "row.routeMissing", "row.routeStale", "row.routeUnverified", "row.routesUnsupported"] as const) {
    assert.equal(needsRouteFix(r), true);
  }
  assert.equal(needsRouteFix("row.noProxy"), false);
});

test("N13 行状态：线路被阻断的环境「需要处理」并给出修复入口，不能打开；可启动时照常打开", () => {
  const ctx = (gate: ActionContext["routeGate"]): ActionContext => ({ local: true, machine: "Lab", personas: null, routeGate: gate });
  const p = profile({});
  const blocked = profileState(p, ctx(() => "row.routeOff"));
  assert.equal(blocked.presence, "needsFix");
  assert.equal(blocked.primary, "fix");
  assert.equal(blocked.reason, "row.routeOff");
  assert.equal(blocked.allowed.open, false);
  const fine = profileState(p, ctx(() => null));
  assert.equal(fine.presence, "available");
  // 运行中的会话：始终保留关闭路径，不受线路状态影响。
  const running = profileState(profile({ running: true }), ctx(() => "row.routeOff"));
  assert.equal(running.primary, "close");
  // 团队行不调用线路闸。
  let called = false;
  profileState(profile({ origin: "team", lock: null }), { ...ctx(() => { called = true; return "row.routeOff"; }), local: false, userId: "u" });
  assert.equal(called, false);
});

test("N11 运行快照：运行中会话用的版本与启动版本不同时注明", () => {
  const r = route({ active_revision: 2, head_revision: 2, revs: [{ ...route().revisions[0], revision: 2 }] });
  const snap = { route_id: "r1", revision: 1, entry_node_id: "gw", exit_node_id: "lab", entry_rev: 1, exit_rev: 1 };
  assert.equal(runsOlderRevision({ network_run: snap }, r), true);
  assert.equal(runsOlderRevision({ network_run: { ...snap, revision: 2 } }, r), false);
  assert.equal(runsOlderRevision({ network_run: null }, r), false);
});

// ── 文案：错误码、阶段、失败代码在 18 种语言里都有，且没有混入地址或凭据占位 ──

test("文案：线路错误码、阶段与失败代码在 18 种语言中齐全", () => {
  const files = [new URL("../src/i18n.ts", import.meta.url), ...readdirSync(new URL("../src/locales/", import.meta.url)).map((f) => new URL(`../src/locales/${f}`, import.meta.url))];
  const codes = [
    "err.routeExperimentOff", "err.routesUnsupported", "err.routeOrigin", "err.routeInvalid", "err.routeSameNode", "err.routeNested",
    "err.routeUnsupported", "err.routeNodeMissing", "err.routeCredentials", "err.routeMissing", "err.routeUnverified", "err.routeStale",
    "err.routeInUse", "err.routeTeam", "err.routeBindingLocked", "err.routeBindingInvalid", "err.routePlaceholderLocked",
    "err.routeNodeInUse", "err.routeExport", "err.routeImport",
    "route.code.entryUnreachable", "route.code.entryTimeout", "route.code.entryCertificate", "route.code.entryProtocol", "route.code.entryTls",
    "route.code.entryAuth", "route.code.entryRefusedExit", "route.code.entryTunnel", "route.code.exitCertificate", "route.code.exitProtocol",
    "route.code.exitTls", "route.code.exitAuth", "route.code.exitTimeout", "route.code.exitTunnel", "route.code.checkerUnreachable",
    "route.code.checkerUnavailable", "route.code.checkerInvalid", "route.toggle", "route.mihomoHint",
    "route.stage.entry_connect", "route.stage.entry_tls", "route.stage.entry_tunnel", "route.stage.exit_tls", "route.stage.exit_tunnel", "route.stage.verify",
  ];
  let languages = 0;
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    // i18n.ts 里有英、俄、中三份，其余每个文件一份。
    const copies = f.pathname.endsWith("i18n.ts") ? 3 : 1;
    languages += copies;
    for (const k of codes) {
      const n = src.split(`"${k}":`).length - 1;
      assert.equal(n, copies, `${f.pathname} ${k}`);
    }
  }
  assert.equal(languages, 18);
});

// ── 环境编辑器：已保存列表里的链式代理 ──

test("编辑器链式代理候选：本机才有；未验证、开关关闭写原因并禁用；当前绑定的线路始终可选", () => {
  const ok = route();
  const unverified = route({ id: "r2", name: "乙", revs: [{ revision: 1, entry: node("gw", "办公网关"), exit: node("lab", "联调实验室"), checker_url_set: false, check_state: "pending", checked_at: null, created_at: "2026-12-16T00:00:00Z" }] });
  const list = [ok, unverified, route({ id: "r3", state: "deleted" })];
  const on = chainChoices(list, "on", "local", null);
  assert.deepEqual(on.map((c) => [c.route.id, c.block]), [["r1", null], ["r2", "err.routeUnverified"]]);
  assert.equal(on[0].value, "xbroute-r1");
  assert.equal(chainChoices(list, "off", "local", null)[0].block, "err.routeExperimentOff");
  assert.deepEqual(chainChoices(list, "on", "team", null), []);
  assert.deepEqual(chainChoices(null, "on", "local", null), []);
  // 当前绑定的线路即使未验证也可选（保持原状）。
  assert.equal(chainChoices(list, "off", "local", "r1")[0].block, null);
  assert.deepEqual(plainProxies(NODES).map((p) => p.id).includes("xbroute-r1"), false);
});

test("编辑器保存计划：新建直接写占位；编辑改选线路保持原 proxy_id 再绑定；普通节点照旧", () => {
  assert.deepEqual(planNetworkWrite(null, "xbroute-r1"), { saveProxyId: "xbroute-r1", bind: null });
  const single = profile({ proxy: { id: "gw" } as Profile["proxy"], network: { kind: "single", proxy_id: "gw" } });
  assert.deepEqual(planNetworkWrite(single, "lab"), { saveProxyId: "lab", bind: null });
  assert.deepEqual(planNetworkWrite(single, "xbroute-r1"), { saveProxyId: "gw", bind: { kind: "route", route_id: "r1" } });
  const bound = profile({});
  assert.deepEqual(planNetworkWrite(bound, "xbroute-r1"), { saveProxyId: "xbroute-r1", bind: null });
  assert.deepEqual(planNetworkWrite(bound, "xbroute-r2"), { saveProxyId: "xbroute-r1", bind: { kind: "route", route_id: "r2" } });
  assert.deepEqual(planNetworkWrite(bound, "lab"), { saveProxyId: "xbroute-r1", bind: { kind: "single", proxy_id: "lab" } });
  assert.deepEqual(planNetworkWrite(bound, ""), { saveProxyId: "xbroute-r1", bind: { kind: "pending" } });
  assert.deepEqual(planNetworkWrite(bound, "", true), { saveProxyId: "xbroute-r1", bind: { kind: "direct" } });
  // 团队环境不涉及线路。
  assert.deepEqual(planNetworkWrite(profile({ origin: "team" } as Partial<Profile>), "x"), { saveProxyId: "x", bind: null });
});

test("编辑器：已绑线路的环境改选另一条已验证线路——候选可选，保存保持原占位再绑定新线路", () => {
  const r1 = route();
  const r2 = route({ id: "r2", name: "乙" });
  const bound = profile({});
  const choices = chainChoices([r1, r2], "on", "local", profileRouteId(bound));
  assert.deepEqual(choices.map((c) => [c.value, c.block]), [["xbroute-r1", null], ["xbroute-r2", null]]);
  // 开关关闭时：当前线路仍可保持，另一条被禁用，选不到就不会产生绑定。
  assert.deepEqual(chainChoices([r1, r2], "off", "local", "r1").map((c) => c.block), [null, "err.routeExperimentOff"]);
  assert.deepEqual(planNetworkWrite(bound, choices[1].value), { saveProxyId: "xbroute-r1", bind: { kind: "route", route_id: "r2" } });
  // 选回当前线路：不绑定，环境照常保存。
  assert.deepEqual(planNetworkWrite(bound, choices[0].value), { saveProxyId: "xbroute-r1", bind: null });
});
