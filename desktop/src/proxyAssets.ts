// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 代理资产页（docs/27b §2 R6）的纯逻辑：引用口径、检测状态、版本指纹、
 *  可分配集合与提交复核、批量检测目标、失败分组、移入分组、删除预览。
 *
 *  不依赖 React，测试见 tests/proxyAssets.test.ts。 */

import type { LocalProxy, LocalProxyReferences, Profile } from "./api";
import type { ProxyAction } from "./proxyAction";
import { UNGROUPED, groupKey, groupName, newGroupId } from "./proxyGroups";

export type ProxyOrigin = "local" | "team";

// ---- 引用口径（N05）-----------------------------------------------------------

/** 引用的三种结果加「有引用」：缺失（拿不到数据）、无权查看明细、确认为零、有引用。 */
export type RefKind = "missing" | "noAccess" | "zero" | "some";

export interface RefSummary {
  kind: RefKind;
  /** 有效引用数（不含回收站）；`missing` 时为 null。 */
  count: number | null;
  /** 统计口径：本机全部环境（machine）或服务端按整个组织（org）。 */
  scope: "machine" | "org";
  /** 回收站里引用它的环境数；只有本机口径有。 */
  trashed: number | null;
  /** 有效引用中此刻在本机运行的环境数；只有本机口径有。 */
  running: number | null;
  /** 当前账号看得到明细的引用环境（名称、项目）。 */
  visible: Profile[];
}

/** 引用聚合的来源数据：本机来自 agent，团队来自代理列表的 `shared_with_profiles`。 */
export interface RefSource {
  origin: ProxyOrigin;
  /** 本机聚合；null 表示没拿到（旧 agent、调用失败）。 */
  local: LocalProxyReferences | null;
  /** 当前账号能看到的全部环境（不随项目过滤），用于列出明细。 */
  profiles: Profile[];
  /** 加载引用时被拒绝（401 / 403）：整页按「没有权限」处理。 */
  denied?: boolean;
}

export function summarizeRefs(p: LocalProxy, src: RefSource): RefSummary {
  const visible = src.profiles.filter((x) => x.origin === src.origin && (x.proxy?.id === p.id || x.proxy_id === p.id));
  if (src.origin === "local") {
    if (src.denied) {
      return { kind: "noAccess", count: null, scope: "machine", trashed: null, running: null, visible };
    }
    if (!src.local) {
      return { kind: "missing", count: null, scope: "machine", trashed: null, running: null, visible };
    }
    // 聚合覆盖本机全部环境：没出现在 by_proxy 里就是确认为零。
    const r = src.local.by_proxy[p.id];
    const count = r?.profiles ?? 0;
    const ids = new Set(r?.profile_ids ?? []);
    const named = src.profiles.filter((x) => x.origin === "local" && ids.has(x.id));
    return {
      kind: count === 0 ? "zero" : "some",
      count,
      scope: "machine",
      trashed: r?.trashed ?? 0,
      running: r?.running ?? 0,
      visible: named.length > 0 ? named : visible,
    };
  }
  if (src.denied) {
    return { kind: "noAccess", count: null, scope: "org", trashed: null, running: null, visible };
  }
  const count = typeof p.shared_with_profiles === "number" ? p.shared_with_profiles : null;
  if (count === null) {
    return { kind: "missing", count: null, scope: "org", trashed: null, running: null, visible };
  }
  if (count === 0) {
    return { kind: "zero", count, scope: "org", trashed: null, running: null, visible: [] };
  }
  // 服务端按整个组织统计；看不到任何一个引用环境时，明细属于无权查看的项目。
  return { kind: visible.length === 0 ? "noAccess" : "some", count, scope: "org", trashed: null, running: null, visible };
}

/** 有引用但只看得到一部分：界面写「N 个，可查看 M 个」。 */
export function hiddenCount(r: RefSummary): number {
  return r.count === null ? 0 : Math.max(0, r.count - r.visible.length);
}

/** 「最近相同出口的环境数」：与「被几个环境引用」是两个指标。
 *  取各节点最近一次检测的出口 IP，把出口相同的节点的有效引用加起来（含本节点）。
 *  本节点没有出口记录时为 null。 */
export function sameExitProfiles(p: LocalProxy, rows: LocalProxy[], refs: Map<string, RefSummary>): { nodes: number; profiles: number | null } | null {
  const ip = p.last_ip?.trim();
  if (!ip) {
    return null;
  }
  const peers = rows.filter((x) => x.last_ip?.trim() === ip);
  let total = 0;
  for (const x of peers) {
    const r = refs.get(x.id);
    if (!r || r.count === null) {
      // 任何一个节点的引用未知，总数就不能确定。
      return { nodes: peers.length, profiles: null };
    }
    total += r.count;
  }
  return { nodes: peers.length, profiles: total };
}

// ---- 检测状态：上次已确认结果 + 本次运行状态（docs/27b §2「来源与列表」）---------------

export type CheckState = "checking" | "ok" | "failed" | "unchecked" | "expired" | "unreadable";

/** 上次结果超过这个时长即视为过期（出口会变：住宅、移动代理尤其如此）。 */
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

export interface CheckView {
  /** 列表徽标与「检测状态」筛选用的单一状态。 */
  state: CheckState;
  /** 最后一次已确认的结果（成功测得的出口）。null 表示从未测到。 */
  last: { ip: string | null; country: string | null; at: string | null; timeKnown: boolean } | null;
  /** 本次会话里这个节点的运行状态。 */
  run: "idle" | "checking" | "ok" | "failed";
  runError?: string;
  runMs?: number;
}

/** 判定顺序：本次正在检测 > 本次结果 > 凭据不可读 > 上次结果（新鲜 / 过期，时间未知按过期）> 尚未检测。
 *  时间未知的旧结果无法判断是否仍然有效，保守地归入「结果已过期」，文字另写「时间未知」。 */
export function checkView(p: LocalProxy, action: ProxyAction | undefined, unreadable: boolean, now: number, staleAfter = STALE_AFTER_MS): CheckView {
  const check = action?.action === "check" || action?.action === "rotate" ? action : undefined;
  const run: CheckView["run"] = !check ? "idle" : check.status === "pending" ? "checking" : check.status === "ok" ? "ok" : "failed";
  const ip = p.last_ip ?? null;
  const country = p.last_country ?? null;
  const at = p.last_checked_at ?? null;
  const parsed = at ? Date.parse(at) : NaN;
  const timeKnown = Number.isFinite(parsed);
  const last = ip || country ? { ip, country, at: timeKnown ? at : null, timeKnown } : null;
  const view: CheckView = { state: "unchecked", last, run };
  if (check?.status === "error") {
    view.runError = check.error;
  }
  if (check?.status === "ok" && check.ms !== undefined) {
    view.runMs = check.ms;
  }
  if (run === "checking") {
    view.state = "checking";
  } else if (run === "failed") {
    view.state = "failed";
  } else if (run === "ok") {
    view.state = "ok";
  } else if (unreadable) {
    view.state = "unreadable";
  } else if (last) {
    view.state = timeKnown && now - parsed <= staleAfter ? "ok" : "expired";
  }
  return view;
}

// ---- 版本指纹：去重与重试前核对（N06）----------------------------------------------

/** 影响检测结果的字段的指纹。名称、分组只用于显示，不算在内。
 *  口令参与计算但只以 32 位散列出现，不会显示或记录。 */
export function proxyVersion(p: LocalProxy): string {
  const text = [p.kind, p.host, String(p.port), p.username ?? "", p.password ?? "", p.checker_url ?? "", p.rotate_url ?? "", p.disabled ? "off" : "on"].join("\u0001");
  // FNV-1a 32 位。
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/** 批量检测的目标键：来源 + 对象 + 版本。同一版本在途时不重复加入。 */
export function checkTargetKey(origin: ProxyOrigin, id: string, version: string): string {
  return `${origin}:${id}@${version}`;
}

export function parseCheckTargetKey(key: string): { origin: ProxyOrigin; id: string; version: string } | null {
  const m = /^(local|team):(.*)@([^@]*)$/.exec(key);
  if (!m) {
    return null;
  }
  return { origin: m[1] as ProxyOrigin, id: m[2], version: m[3] };
}

/** 去掉重复目标与已在途的目标（同来源、同对象、同版本）。 */
export function dedupeTargets<T extends { key: string }>(targets: T[], inFlight: ReadonlySet<string>): T[] {
  const seen = new Set<string>();
  return targets.filter((x) => {
    if (seen.has(x.key) || inFlight.has(x.key)) {
      return false;
    }
    seen.add(x.key);
    return true;
  });
}

/** 检测失败的分组（活动中心按组显示）：超时、凭据不可读、权限、检测服务不可用、其他。 */
export type FailureGroup = "timeout" | "unreadable" | "permission" | "checker" | "changed" | "other";

export function classifyFailure(input: { code?: string | null; status?: number | null }): FailureGroup {
  const code = input.code ?? "";
  if (input.status === 401 || input.status === 403 || /^err\.(proxyNotYours|proxySharedCheck|stepUpRequired)$/.test(code) || code === "denied") {
    return "permission";
  }
  if (code === "timeout" || code === "pxc.timeout" || input.status === 504 || input.status === 408) {
    return "timeout";
  }
  if (/^(pxc\.)?(noIp|checker_failed)$/.test(code) || input.status === 502 || input.status === 503) {
    return "checker";
  }
  if (code === "unreadable") {
    return "unreadable";
  }
  if (code === "changed") {
    return "changed";
  }
  return "other";
}

// ---- 每个环境分配一个：可分配集合与提交复核（N05）-------------------------------------

/** 明确可分配：引用确认为零、未停用、凭据可读。引用缺失或无权查看的一律排除。 */
export function isAssignable(p: LocalProxy, r: RefSummary | undefined, unreadable: ReadonlySet<string>): boolean {
  return !!r && r.kind === "zero" && !p.disabled && !unreadable.has(p.id);
}

export interface AssignConflict {
  profileId: string;
  profileName: string;
  proxyId: string;
  proxyName: string;
  reason: "taken" | "gone" | "disabled" | "unknown";
}

/** 提交前用最新数据重新核对每一对：节点仍在、未停用、引用仍为零，且同一批里不重复分配。 */
export function recheckAssignments(
  pairs: { profile: Pick<Profile, "id" | "name">; proxyId: string }[],
  fresh: LocalProxy[],
  refs: Map<string, RefSummary>,
): { ok: { profile: Pick<Profile, "id" | "name">; proxyId: string }[]; conflicts: AssignConflict[] } {
  const byId = new Map(fresh.map((p) => [p.id, p]));
  const ok: { profile: Pick<Profile, "id" | "name">; proxyId: string }[] = [];
  const conflicts: AssignConflict[] = [];
  const used = new Set<string>();
  for (const pair of pairs) {
    const p = byId.get(pair.proxyId);
    const r = refs.get(pair.proxyId);
    const base = { profileId: pair.profile.id, profileName: pair.profile.name, proxyId: pair.proxyId, proxyName: p?.name ?? pair.proxyId };
    if (!p) {
      conflicts.push({ ...base, reason: "gone" });
    } else if (p.disabled) {
      conflicts.push({ ...base, reason: "disabled" });
    } else if (!r || r.count === null) {
      // 引用缺失或整页无权查看：数量不确定，不能分配。
      conflicts.push({ ...base, reason: "unknown" });
    } else if (r.kind !== "zero" || used.has(pair.proxyId)) {
      conflicts.push({ ...base, reason: "taken" });
    } else {
      used.add(pair.proxyId);
      ok.push(pair);
    }
  }
  return { ok, conflicts };
}

// ---- 移入分组（用户补充：只影响显示，不碰环境绑定）-------------------------------------

export type GroupTarget = { kind: "existing"; id: string; name: string } | { kind: "new"; name: string } | { kind: "none" };

export interface GroupMovePlan {
  /** 要保存的节点（只改了 group_id / group_name，id 不变，环境绑定不受影响）。 */
  moves: LocalProxy[];
  /** 无变更权限而跳过的节点及原因。 */
  locked: { proxy: LocalProxy; why: string }[];
  /** 已在目标分组、无需改动的节点数。 */
  unchanged: number;
  /** 实际写入的分组；移出分组时为 null。 */
  group: { id: string; name: string } | null;
}

/** 新分组名与已有分组同名（忽略大小写与首尾空白）时并入已有分组，避免出现两个同名分组。 */
export function resolveGroupTarget(target: GroupTarget, rows: LocalProxy[], makeId: () => string = newGroupId): { id: string; name: string } | null {
  if (target.kind === "none") {
    return null;
  }
  if (target.kind === "existing") {
    return { id: target.id, name: target.name };
  }
  const name = target.name.trim();
  const same = rows.find((p) => groupKey(p) !== UNGROUPED && (groupName(p) ?? "").trim().toLowerCase() === name.toLowerCase());
  return same ? { id: groupKey(same), name: groupName(same) ?? name } : { id: makeId(), name };
}

export function planGroupMove(
  chosen: LocalProxy[],
  target: GroupTarget,
  rows: LocalProxy[],
  lockOf: (p: LocalProxy) => string | null,
  makeId: () => string = newGroupId,
): GroupMovePlan {
  const group = resolveGroupTarget(target, rows, makeId);
  const moves: LocalProxy[] = [];
  const locked: { proxy: LocalProxy; why: string }[] = [];
  let unchanged = 0;
  for (const p of chosen) {
    const here = groupKey(p);
    if ((group === null && here === UNGROUPED) || (group !== null && here === group.id && groupName(p) === group.name)) {
      unchanged++;
      continue;
    }
    const why = lockOf(p);
    if (why !== null) {
      locked.push({ proxy: p, why });
      continue;
    }
    // 写入约定：空串表示清除（移出分组）。只改分组两列，其余字段原样带回。
    moves.push({ ...p, group_id: group?.id ?? "", group_name: group?.name ?? "" });
  }
  return { moves, locked, unchanged, group };
}

/** 手动新建、还没有节点的分组：只存在本机界面（localStorage），按来源分开。
 *  节点移入后它就成了普通分组；用户也可以直接删掉这个空分组。 */
export const EMPTY_GROUPS_KEY = "xiumbrowser.proxyGroups.empty.v1";

export interface EmptyGroup {
  origin: ProxyOrigin;
  id: string;
  name: string;
}

export function loadEmptyGroups(storage: Pick<Storage, "getItem"> | undefined): EmptyGroup[] {
  try {
    const raw = storage?.getItem(EMPTY_GROUPS_KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(list)) {
      return [];
    }
    return list.filter((g): g is EmptyGroup =>
      !!g && typeof g === "object" && (g.origin === "local" || g.origin === "team") && typeof g.id === "string" && typeof g.name === "string");
  } catch {
    return [];
  }
}

export function saveEmptyGroups(storage: Pick<Storage, "setItem"> | undefined, list: EmptyGroup[]): void {
  try {
    storage?.setItem(EMPTY_GROUPS_KEY, JSON.stringify(list));
  } catch {
    // 存储不可用时空分组只在本次会话里存在，不影响节点本身。
  }
}

/** 已经有节点的空分组不再单独保存。 */
export function pruneEmptyGroups(list: EmptyGroup[], rowsByOrigin: Partial<Record<ProxyOrigin, LocalProxy[]>>): EmptyGroup[] {
  return list.filter((g) => {
    const rows = rowsByOrigin[g.origin];
    return !rows || !rows.some((p) => groupKey(p) === g.id);
  });
}

// ---- 删除预览（N07）-------------------------------------------------------------

export interface DeletePreview {
  nodes: number;
  /** 有引用的节点数、引用环境总数（有效引用）。任何一个节点的引用未知时为 null。 */
  nodesInUse: number;
  profiles: number | null;
  running: number;
  trashed: number;
  /** 引用未知 / 无权查看的节点数：确认框要说明影响无法完全确定。 */
  unknown: number;
  /** 能看到名称的引用环境（最多列几个）。 */
  names: string[];
  /** 无变更权而不会删除的节点。 */
  locked: { proxy: LocalProxy; why: string }[];
  /** 将删除的节点，带预览时的引用数（提交时交给后端复核）。 */
  targets: { proxy: LocalProxy; expect: number | null }[];
}

export function deletePreview(list: LocalProxy[], refs: Map<string, RefSummary>, lockOf: (p: LocalProxy) => string | null): DeletePreview {
  const out: DeletePreview = { nodes: 0, nodesInUse: 0, profiles: 0, running: 0, trashed: 0, unknown: 0, names: [], locked: [], targets: [] };
  const names = new Set<string>();
  for (const p of list) {
    const why = lockOf(p);
    if (why !== null) {
      out.locked.push({ proxy: p, why });
      continue;
    }
    const r = refs.get(p.id);
    out.nodes++;
    out.targets.push({ proxy: p, expect: r?.count ?? null });
    if (!r || r.count === null) {
      out.unknown++;
      out.profiles = null;
      continue;
    }
    if (r.count > 0) {
      out.nodesInUse++;
    }
    if (out.profiles !== null) {
      out.profiles += r.count;
    }
    out.running += r.running ?? 0;
    out.trashed += r.trashed ?? 0;
    for (const v of r.visible) {
      names.add(v.name);
    }
  }
  out.names = [...names];
  return out;
}

// ---- 批量检测范围（N06）---------------------------------------------------------

export type CheckScope = "filtered" | "selected" | "all";

/** 「检测当前筛选结果」只在筛选或搜索确实收窄了列表时出现。 */
export function checkScopes(all: number, filtered: number, selected: number): { scope: CheckScope; n: number }[] {
  const out: { scope: CheckScope; n: number }[] = [];
  if (filtered > 0 && filtered < all) {
    out.push({ scope: "filtered", n: filtered });
  }
  if (selected > 0) {
    out.push({ scope: "selected", n: selected });
  }
  if (all > 0) {
    out.push({ scope: "all", n: all });
  }
  return out;
}

// ---- 从环境进入代理页：继承来源（docs/27b §2「从环境进入继承来源」）----------------------

let pendingIntent: { origin: ProxyOrigin; proxyId: string | null } | null = null;

/** 环境检查器「在代理页查看」时调用，代理页挂载时取走一次。 */
export function openProxyPage(origin: ProxyOrigin, proxyId: string | null): void {
  pendingIntent = { origin, proxyId };
}

export function takeProxyIntent(): { origin: ProxyOrigin; proxyId: string | null } | null {
  const it = pendingIntent;
  pendingIntent = null;
  return it;
}
