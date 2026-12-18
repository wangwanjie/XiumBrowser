// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import type {
  LocalProxy,
  Profile,
  RouteCapabilities,
  RouteCheckReport,
  RouteCheckRow,
  RouteCheckStage,
  RouteFailureCode,
  RouteRevisionSummary,
  RouteStageName,
  RouteSummary,
} from "../api";
import type { Key } from "../i18n";
import type { ReasonKey } from "../profileActions";

/** 线路页的纯逻辑（docs/27b §3、docs/27-r9-record.md）：能力判断、节点候选与拒绝原因、
 *  草稿校验、修订版状态、整线检测的分段视图、检测历史分组、环境侧的启动闸。
 *
 *  不发请求、不读界面状态，便于单元测试；所有文案都以 i18n 键返回。 */

// ── 能力 ──

/** 线路功能在当前 Agent 上的状态。
 *  - unknown：还没问过（不提前下结论）；
 *  - unsupported：旧 Agent 不认识线路命令，或能力清单读不出来；
 *  - off：实验开关关闭（现存线路与绑定只读可见，启动被阻断）；
 *  - on：实验开关打开。 */
export type RouteSupport = "unknown" | "unsupported" | "off" | "on";

/** 由能力清单推出状态。`caps` 不是一份能力清单（旧壳、模拟层返回 null）时按不支持处理。 */
export function supportOf(caps: RouteCapabilities | null | undefined): RouteSupport {
  if (!caps || typeof caps !== "object" || typeof caps.experiment !== "boolean") {
    return "unsupported";
  }
  return caps.experiment ? "on" : "off";
}

/** 即使还没有线路，本机开关也要可见。 */
export function showRoutesTab(support: RouteSupport): boolean {
  return support === "on" || support === "off";
}

// ── 线路占位节点 ──

const PLACEHOLDER_PREFIX = "xbroute-";
/** 与 api.ts 的 `ROUTE_PROXY_KIND` 相同；这里不从 api.ts 取值，纯逻辑模块只依赖类型，单元测试才能直接加载。 */
const ROUTE_PROXY_KIND = "xbroute";

/** 代理列表里的线路占位行（`kind = xbroute`）：代表一条线路，不是可单独使用的节点。 */
export function isRoutePlaceholder(p: { id: string; kind: string }): boolean {
  return p.kind === ROUTE_PROXY_KIND || p.id.startsWith(PLACEHOLDER_PREFIX);
}

/** 占位节点 ID → 线路 ID。 */
export function routeIdOfPlaceholder(id: string): string | null {
  return id.startsWith(PLACEHOLDER_PREFIX) ? id.slice(PLACEHOLDER_PREFIX.length) : null;
}

// ── 节点候选（入口 / 出口选择器）──

/** 节点不能作为这一跳的原因：嵌套（线路占位）、协议不在能力清单里、已停用、凭据不可读。 */
export type HopWhy = "nested" | "protocol" | "disabled" | "unreadable";

export const HOP_WHY_LABEL: Record<HopWhy, Key> = {
  nested: "route.why.nested",
  protocol: "route.why.protocol",
  disabled: "route.why.disabled",
  unreadable: "route.why.unreadable",
};

export interface HopOption {
  proxy: LocalProxy;
  /** null 为可用。 */
  why: HopWhy | null;
}

/** 能力清单允许这一跳使用的协议；没有能力清单时一律不允许。 */
export function allowedKinds(caps: RouteCapabilities | null, side: "entry" | "exit"): Set<string> {
  return new Set((caps?.combinations ?? []).map((c) => (side === "entry" ? c.entry : c.exit)));
}

/** 某个节点作为这一跳是否可用；不可用时给出原因。判断顺序与后端 `usable_hop` 一致：
 *  先看是不是线路（嵌套），再看协议，再看停用与凭据。 */
export function hopWhy(p: LocalProxy, kinds: Set<string>, unreadable: ReadonlySet<string>): HopWhy | null {
  if (isRoutePlaceholder(p)) {
    return "nested";
  }
  if (!kinds.has(p.kind)) {
    return "protocol";
  }
  if (p.disabled) {
    return "disabled";
  }
  if (unreadable.has(p.id)) {
    return "unreadable";
  }
  return null;
}

/** 选择器的候选：只列当前来源（本机）的节点；可用的在前，不可用的在后并带原因。 */
export function hopOptions(
  proxies: LocalProxy[],
  caps: RouteCapabilities | null,
  unreadable: ReadonlySet<string>,
  side: "entry" | "exit",
  entryKind?: string,
): HopOption[] {
  const kinds = side === "exit" && entryKind
    ? new Set(caps?.combinations?.filter((c) => c.entry === entryKind).map((c) => c.exit))
    : allowedKinds(caps, side);
  const out = proxies.map((proxy) => ({ proxy, why: hopWhy(proxy, kinds, unreadable) }));
  return out.sort((a, b) => {
    if ((a.why === null) !== (b.why === null)) {
      return a.why === null ? -1 : 1;
    }
    return a.proxy.name.localeCompare(b.proxy.name, undefined, { numeric: true, sensitivity: "base" });
  });
}

// ── 草稿校验（N08）──

export interface RouteDraftView {
  name: string;
  entry_id: string;
  exit_id: string;
}

/** 草稿在界面上就能判定的拒绝原因（与后端错误码同一份文案）；null 为可以提交。
 *  后端仍会再挡一遍，这里只为了在提交前把原因写清楚。 */
export function draftProblem(
  draft: RouteDraftView,
  proxies: LocalProxy[],
  caps: RouteCapabilities | null,
  unreadable: ReadonlySet<string>,
): Key | null {
  if (!draft.name.trim()) {
    return "route.needName";
  }
  if (!draft.entry_id || !draft.exit_id) {
    return "route.needNodes";
  }
  if (draft.entry_id === draft.exit_id) {
    return "err.routeSameNode";
  }
  const entry = proxies.find((p) => p.id === draft.entry_id);
  const exit = proxies.find((p) => p.id === draft.exit_id);
  if (!entry || !exit) {
    return "err.routeNodeMissing";
  }
  // 地址相同的两跳与同一节点等价：后端同样拒绝。
  if (entry.host.toLowerCase() === exit.host.toLowerCase() && entry.port === exit.port) {
    return "err.routeSameNode";
  }
  for (const [p, side] of [[entry, "entry"], [exit, "exit"]] as const) {
    const why = hopWhy(p, allowedKinds(caps, side), unreadable);
    if (why === "nested") {
      return "err.routeNested";
    }
    if (why === "protocol") {
      return "err.routeUnsupported";
    }
    if (why === "unreadable") {
      return "err.routeCredentials";
    }
    if (why === "disabled") {
      return "route.why.disabled";
    }
  }
  if (!caps?.combinations?.some((c) => c.entry === entry.kind && c.exit === exit.kind)) {
    return "err.routeUnsupported";
  }
  return null;
}

/** 节点或检测服务变了：保存会产生新的待验证版本（只改名不产生）。 */
export function revisionChanges(route: RouteSummary | null, draft: { entry_id: string; exit_id: string; checker_url: string }): boolean {
  if (!route) {
    return true;
  }
  const head = headRevision(route);
  if (!head) {
    return true;
  }
  return head.entry?.id !== draft.entry_id || head.exit?.id !== draft.exit_id || head.checker_url_set !== !!draft.checker_url.trim();
}

// ── 修订版与状态 ──

export function headRevision(r: RouteSummary): RouteRevisionSummary | undefined {
  return r.revisions.find((x) => x.revision === r.head_revision);
}

export function activeRevision(r: RouteSummary): RouteRevisionSummary | undefined {
  return r.active_revision === null ? undefined : r.revisions.find((x) => x.revision === r.active_revision);
}

/** 列表与检查器的状态徽标。 */
export type RouteBadge = "verified" | "pending" | "failed" | "incomplete" | "stale" | "deleted";

export const ROUTE_BADGE_LABEL: Record<RouteBadge, Key> = {
  verified: "route.badge.verified",
  pending: "route.badge.pending",
  failed: "route.badge.failed",
  incomplete: "route.badge.incomplete",
  stale: "route.badge.stale",
  deleted: "route.badge.deleted",
};

export const ROUTE_BADGE_CLASS: Record<RouteBadge, string> = {
  verified: "ok",
  pending: "muted",
  failed: "error",
  incomplete: "warn",
  stale: "warn",
  deleted: "muted",
};

/** 线路的启动版本能不能用：保守口径（docs/27-r9-record.md §10）——
 *  启动版本最近一次检测必须是「通过」，未完成、失败、节点已改都算不能用。 */
export function launchable(r: RouteSummary): boolean {
  if (r.state !== "active") {
    return false;
  }
  return activeRevision(r)?.check_state === "passed";
}

export function routeBadge(r: RouteSummary): RouteBadge {
  if (r.state === "deleted") {
    return "deleted";
  }
  if (launchable(r)) {
    return "verified";
  }
  // 没有可启动版本：按启动版本（若有）或最新版本的检测状态写。
  const rev = activeRevision(r) ?? headRevision(r);
  switch (rev?.check_state) {
    case "failed":
      return "failed";
    case "incomplete":
      return "incomplete";
    case "stale":
      return "stale";
    default:
      return "pending";
  }
}

/** 最新版本通过验证、且还不是启动版本：可以发布。 */
export function canPublish(r: RouteSummary): boolean {
  const head = headRevision(r);
  return r.state !== "deleted" && head?.check_state === "passed" && r.active_revision !== r.head_revision;
}

/** 绑定到环境前的拦截原因（文案键）；null 为可以绑定。首次绑定要求启动版本通过验证。 */
export function bindBlock(r: RouteSummary, support: RouteSupport): Key | null {
  if (support === "unsupported" || support === "unknown") {
    return "err.routesUnsupported";
  }
  if (support === "off") {
    return "err.routeExperimentOff";
  }
  if (r.state === "deleted") {
    return "err.routeMissing";
  }
  if (!launchable(r)) {
    return activeStale(r) ? "err.routeStale" : "err.routeUnverified";
  }
  return null;
}

/** 启动版本通过过、但节点后来改了（后端 `revision_state` = stale）。
 *  后端的线路 `state = stale` 也覆盖「启动版本复测未完成 / 未通过」，这里只认节点改动这一种。 */
export function activeStale(r: RouteSummary): boolean {
  return r.state === "stale" && activeRevision(r)?.check_state === "stale";
}

/** 两个节点里有已删除或缺失的：线路需要修（N08 缺节点）。 */
export function missingHop(rev: RouteRevisionSummary | undefined): "entry" | "exit" | null {
  if (!rev) {
    return null;
  }
  if (!rev.entry || rev.entry.deleted) {
    return "entry";
  }
  if (!rev.exit || rev.exit.deleted) {
    return "exit";
  }
  return null;
}

// ── 整线检测的分段视图（N10）──

export const ROUTE_STAGES: RouteStageName[] = ["entry_connect", "entry_tls", "entry_tunnel", "exit_tls", "exit_tunnel", "verify"];

/** 失败代码归到哪一端：入口、出口，或检测服务（= 验证未完成，无法区分出口与检测服务）。 */
export function faultSide(code: RouteFailureCode | null): "entry" | "exit" | "checker" | null {
  if (!code) {
    return null;
  }
  if (code.startsWith("entry")) {
    return "entry";
  }
  if (code.startsWith("exit")) {
    return "exit";
  }
  return "checker";
}

export interface StageRow {
  stage: RouteStageName;
  status: RouteCheckStage["status"];
  code: RouteFailureCode | null;
  ms: number | null;
}

/** 六个阶段按固定顺序排好；报告里缺的阶段记为「未执行」，不臆造结果。 */
export function stageRows(report: Pick<RouteCheckReport, "stages">): StageRow[] {
  return ROUTE_STAGES.map((stage) => {
    const s = report.stages.find((x) => x.stage === stage);
    return s ? { stage, status: s.status, code: s.code, ms: s.duration_ms } : { stage, status: "not_run", code: null, ms: null };
  });
}

export interface CheckHeadline {
  outcome: RouteCheckReport["outcome"];
  /** 第几步需要处理（从 1 起）；通过时为 null。 */
  step: number | null;
  side: "entry" | "exit" | "checker" | null;
  code: RouteFailureCode | null;
}

/** 检测结论：只写确实可归因的那一端；节点都通过而最终验证没完成时是「验证未完成」。 */
export function checkHeadline(report: RouteCheckReport): CheckHeadline {
  if (report.outcome === "passed") {
    return { outcome: "passed", step: null, side: null, code: null };
  }
  const rows = stageRows(report);
  const at = rows.findIndex((r) => r.status === "failed" || r.status === "incomplete");
  const code = report.code ?? (at >= 0 ? rows[at].code : null);
  const side = report.outcome === "incomplete" ? "checker" : faultSide(code);
  return { outcome: report.outcome, step: at >= 0 ? at + 1 : null, side, code };
}

// ── 检测历史（route_checks）──

export interface CheckRun {
  operation_id: string;
  revision: number;
  checked_at: string;
  outcome: "passed" | "failed" | "incomplete";
  stage: RouteStageName | null;
  code: RouteFailureCode | null;
  /** 各阶段耗时之和（分段测得）；没有任何耗时时为 null。 */
  ms: number | null;
}

/** 每次检测每个阶段一行 → 按操作 ID 合成一次检测，最新的在前。 */
export function groupChecks(rows: RouteCheckRow[]): CheckRun[] {
  const byOp = new Map<string, RouteCheckRow[]>();
  for (const r of rows) {
    const list = byOp.get(r.operation_id) ?? [];
    list.push(r);
    byOp.set(r.operation_id, list);
  }
  const out: CheckRun[] = [];
  for (const [op, list] of byOp) {
    const bad = list.find((r) => r.outcome === "failed") ?? list.find((r) => r.outcome === "incomplete");
    const timed = list.filter((r) => r.duration_ms !== null);
    out.push({
      operation_id: op,
      revision: list[0].revision,
      checked_at: list.reduce((at, r) => (r.checked_at > at ? r.checked_at : at), list[0].checked_at),
      outcome: !bad ? "passed" : bad.outcome === "failed" ? "failed" : "incomplete",
      stage: bad?.stage ?? null,
      code: bad?.code ?? null,
      ms: timed.length > 0 ? timed.reduce((sum, r) => sum + (r.duration_ms ?? 0), 0) : null,
    });
  }
  return out.sort((a, b) => (a.checked_at < b.checked_at ? 1 : a.checked_at > b.checked_at ? -1 : 0));
}

// ── 节点被哪些线路引用（代理检查器）──

export function nodeRoutes(proxyId: string, routes: RouteSummary[]): { route: RouteSummary; role: "entry" | "exit" }[] {
  const out: { route: RouteSummary; role: "entry" | "exit" }[] = [];
  for (const route of routes) {
    for (const rev of route.revisions) {
      const role = rev.entry?.id === proxyId ? "entry" : rev.exit?.id === proxyId ? "exit" : null;
      if (role && !out.some((x) => x.route.id === route.id)) {
        out.push({ route, role });
      }
    }
  }
  return out;
}

// ── 环境侧 ──

/** 环境绑定的线路 ID；没有绑定线路时为 null。 */
export function profileRouteId(p: Pick<Profile, "origin" | "network" | "proxy">): string | null {
  if (p.origin !== "local") {
    return null;
  }
  if (p.network?.kind === "route") {
    return p.network.route_id;
  }
  // 旧程序导出再导入留下的「游离占位」：agent 读作 single，但它指向的是一个线路占位。
  if (p.proxy && isRoutePlaceholder(p.proxy)) {
    return routeIdOfPlaceholder(p.proxy.id) ?? p.proxy.id;
  }
  return null;
}

/** 游离占位：绑定读作单节点、代理却是线路占位（启动时 agent 报 `err.routeMissing`）。 */
export function isOrphanPlaceholder(p: Pick<Profile, "origin" | "network" | "proxy">): boolean {
  return p.origin === "local" && p.network?.kind !== "route" && !!p.proxy && isRoutePlaceholder(p.proxy);
}

export interface RouteDirectoryView {
  support: RouteSupport;
  /** 线路列表；还没读到时为 null（不提前判断）。 */
  routes: RouteSummary[] | null;
}

/** 绑定线路的本机环境此刻能不能打开（启动闸）。目录还没读到时返回 null，交给 agent 判断。 */
export function routeGateFor(p: Pick<Profile, "origin" | "network" | "proxy">, dir: RouteDirectoryView): ReasonKey | null {
  const id = profileRouteId(p);
  if (id === null) {
    return null;
  }
  if (isOrphanPlaceholder(p)) {
    return "row.routeMissing";
  }
  if (dir.support === "unknown") {
    return null;
  }
  if (dir.support === "unsupported") {
    return "row.routesUnsupported";
  }
  if (dir.support === "off") {
    return "row.routeOff";
  }
  if (dir.routes === null) {
    return null;
  }
  const route = dir.routes.find((r) => r.id === id);
  if (!route || route.state === "deleted") {
    return "row.routeMissing";
  }
  if (!launchable(route)) {
    return activeStale(route) ? "row.routeStale" : "row.routeUnverified";
  }
  return null;
}

/** 这个原因要去线路详情修（与线路检查器同一个入口）。 */
export function needsRouteFix(reason: ReasonKey | undefined): boolean {
  return reason === "row.routeOff" || reason === "row.routeMissing" || reason === "row.routeStale" || reason === "row.routeUnverified" || reason === "row.routesUnsupported";
}

/** 运行中会话用的版本与线路的启动版本不同：关闭后下次启动才用新版本。 */
export function runsOlderRevision(p: Pick<Profile, "network_run">, r: RouteSummary): boolean {
  return !!p.network_run && p.network_run.route_id === r.id && r.active_revision !== null && p.network_run.revision !== r.active_revision;
}
