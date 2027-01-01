// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import type { Profile } from "./api";
import type { Key } from "./i18n";
import { assess, type PersonaIndex, type Verdict } from "./consistency";

/** 环境行的状态与可执行动作（docs/27 R1）。
 *
 *  行按钮、筛选计数、批量栏和命令面板曾各自读 `running` 或 `isOpenHere`，
 *  团队行的 `running` 恒为 false，于是同一个环境在行上显示「关闭」、在批量栏
 *  显示「打开 1 个」。这里是唯一的判定入口：四个入口都调用 `profileState`，
 *  执行前再按稳定键对最新快照调用一次。服务器仍是最终裁决者，这里只决定
 *  界面给出什么动作、为什么不给。 */

/** 选择和去重用的稳定键。本机与团队是两个 id 空间，单用 id 可能撞键。 */
export type ProfileKey = string;

export function profileKey(p: Pick<Profile, "origin" | "id">): ProfileKey {
  return `${p.origin}:${p.id}`;
}

/** 行上正在进行、尚未返回的请求。 */
export type PendingOp = "launch" | "takeOver" | "stop";

export interface ActionContext {
  /** 本机模式（未连接服务器）。 */
  local: boolean;
  /** 当前账号；团队模式下身份尚未加载时为 undefined。 */
  userId?: string;
  /** 本机的机器名，与锁上的 machine_name 比较。 */
  machine: string;
  /** 在途操作，按 profileKey。 */
  pending?: ReadonlyMap<ProfileKey, PendingOp>;
  /** 设备目录（persona id，附系统）；未知时为 null。 */
  personas: PersonaIndex | null;
  /** 本机系统，用于提醒设备与本机不同；见 editor/device.ts hostOs。 */
  hostOs?: string | null;
  /** 指纹完全相同的环境：id → 另一个的名称（consistency.ts fingerprintTwins）。 */
  twins?: ReadonlyMap<string, string>;
  /** 显示的是旧快照（最近一次刷新失败，docs/27 R4）：锁的归属可能已变，
   *  依赖新锁的写操作（接管）暂停，等刷新成功再给。 */
  stale?: boolean;
  /** 绑定线路的本机环境此刻能否打开（R9）：返回原因即阻断；没有线路目录时不提供。 */
  routeGate?: (p: Profile) => ReasonKey | null;
}

/** 行的可见状态，按判定顺序排列。 */
export type Presence =
  | "pending"   // 有未完成请求
  | "openHere"  // 本机使用中
  | "elsewhere" // 锁在其他设备（含本人另一台机器）
  | "verifying" // 身份或锁的归属尚无法判断
  | "needsFix"  // 空闲，但缺权限、设备校验阻断或缺必要配置
  | "available"; // 空闲且可打开

/** 行主按钮对应的动作。 */
export type PrimaryAction = "close" | "open" | "takeOver" | "fix" | "refresh" | "none";

/** 不能执行主动作时的原因，均为 i18n 键。 */
export type ReasonKey =
  | "row.noLaunchPerm"
  | "row.fixFirst"
  | "row.noProxy"
  | "row.proxyMissing"
  | "row.proxyDisabled"
  | "row.routeOff"
  | "row.routeMissing"
  | "row.routeStale"
  | "row.routeUnverified"
  | "row.routesUnsupported"
  | "row.verifying"
  | "row.askThem"
  | "row.staleLock";

export interface ProfileState {
  key: ProfileKey;
  presence: Presence;
  pending?: PendingOp;
  primary: PrimaryAction;
  /** 各动作单独判断，不从「可打开」推出其他权限。 */
  allowed: {
    open: boolean;
    close: boolean;
    takeOver: boolean;
    edit: boolean;
    delete: boolean;
    share: boolean;
  };
  reason?: ReasonKey;
  /** 一致性校验结果（设备校验），行内提示和阻断打开都用它。 */
  verdict: Verdict;
}

/** 这个环境是否在本机打开。
 *
 *  本机来源看 agent 报告的进程；团队与共享看锁，且要求用户和机器同时匹配：
 *  只比用户时，同一个人在笔记本上的锁会在台式机上显示为「本机使用中」，
 *  关闭会释放一把浏览器仍在别处运行的锁。身份未知时返回 false，
 *  需要区分「未知」时用 `profileState` 的 verifying。 */
export function isOpenHere(
  p: Profile,
  where: { local: boolean; userId?: string; machine: string },
): boolean {
  if (where.local || p.origin === "local") {
    return p.running;
  }
  return (
    p.lock !== null &&
    where.userId !== undefined &&
    p.lock.user_id === where.userId &&
    p.lock.machine_name === where.machine
  );
}

/** 判定一行。纯函数：相同输入总得到相同结果，便于四个入口共用和测试。 */
export function profileState(p: Profile, ctx: ActionContext): ProfileState {
  const key = profileKey(p);
  const perms = new Set(p.permissions);
  const canLaunch = perms.has("launch");
  const canEdit = perms.has("edit_profile");
  const verdict = assess(p, ctx.personas, { hostOs: ctx.hostOs, twin: ctx.twins?.get(p.id) });
  const open = isOpenHere(p, ctx);
  const pending = ctx.pending?.get(key);
  // 锁只对服务器上的环境有意义；本机来源一律按进程判断。
  const teamSide = !ctx.local && p.origin !== "local";
  const locked = teamSide && p.lock !== null;

  const base = {
    key,
    verdict,
    allowed: {
      open: false,
      close: false,
      takeOver: false,
      edit: canEdit && pending === undefined,
      // 打开中的环境先关闭再删除，与原有行为一致。
      delete: perms.has("delete_profile") && !open && pending === undefined,
      share: p.origin === "local" || perms.has("manage_access"),
    },
  };

  // 1. 有在途请求：同一行的任何新动作都等它返回，其他行不受影响。
  if (pending !== undefined) {
    return { ...base, presence: "pending", pending, primary: "none" };
  }

  // 2. 本机使用中：始终保留关闭路径，即使设备校验会阻断新的启动。
  if (open) {
    return { ...base, presence: "openHere", primary: "close", allowed: { ...base.allowed, close: true } };
  }

  if (locked) {
    // 3. 身份尚未加载：无法判断这把锁是不是本机的，先核对。
    if (ctx.userId === undefined) {
      return { ...base, presence: "verifying", primary: "refresh", reason: "row.verifying" };
    }
    // 4. 锁在其他设备。接管需要强制接管权限，并满足启动条件；
    //    快照过期时锁可能已经换人或释放，先刷新再接管（R4）。
    const mayTakeOver = perms.has("manage_access") && canLaunch && verdict.level !== "block";
    const takeOver = mayTakeOver && !ctx.stale;
    return {
      ...base,
      presence: "elsewhere",
      primary: takeOver ? "takeOver" : mayTakeOver ? "refresh" : "none",
      reason: takeOver ? undefined : mayTakeOver ? "row.staleLock" : "row.askThem",
      allowed: { ...base.allowed, takeOver },
    };
  }

  // 5. 空闲，但无法打开：缺权限、设备校验阻断、或本机来源缺代理。
  if (!canLaunch) {
    return { ...base, presence: "needsFix", primary: "none", reason: "row.noLaunchPerm" };
  }
  if (verdict.level === "block") {
    return { ...base, presence: "needsFix", primary: canEdit ? "fix" : "none", reason: "row.fixFirst" };
  }
  // 只对本机来源提前判断：agent 对本机环境的规则是「无代理且未允许直连则拒绝」，
  // 行上的数据足以判断。团队环境的代理由服务器下发，仍以启动时的拒绝为准。
  // 绑定的代理已删除或停用（R6）：即使允许无代理打开也阻断，agent 启动时同样拒绝。
  if (p.origin === "local" && p.proxy_problem) {
    return { ...base, presence: "needsFix", primary: canEdit ? "fix" : "none", reason: p.proxy_problem === "missing" ? "row.proxyMissing" : "row.proxyDisabled" };
  }
  // 绑定线路（R9）：实验关闭、线路缺失、节点已改或未通过验证时阻断，修复入口在线路详情。
  const routeReason = p.origin === "local" ? ctx.routeGate?.(p) ?? null : null;
  if (routeReason) {
    return { ...base, presence: "needsFix", primary: canEdit ? "fix" : "none", reason: routeReason };
  }
  if (p.origin === "local" && p.proxy === null && !p.allow_no_proxy) {
    return { ...base, presence: "needsFix", primary: canEdit ? "fix" : "none", reason: "row.noProxy" };
  }

  // 6. 可打开。警告级校验结果不阻断，由行内图标说明。
  return { ...base, presence: "available", primary: "open", allowed: { ...base.allowed, open: true } };
}

/** 批量栏的预览：哪些会打开、哪些会关闭、哪些跳过及原因。
 *  三组互不相交，且合起来正好是所选环境。 */
export interface BatchPlan {
  open: Profile[];
  close: Profile[];
  skipped: { profile: Profile; state: ProfileState }[];
}

export function planBatch(chosen: Profile[], ctx: ActionContext): BatchPlan {
  const plan: BatchPlan = { open: [], close: [], skipped: [] };
  for (const p of chosen) {
    const state = profileState(p, ctx);
    if (state.allowed.close) {
      plan.close.push(p);
    } else if (state.allowed.open) {
      plan.open.push(p);
    } else {
      // 他人持锁的环境不进入批量：接管必须逐个确认。
      plan.skipped.push({ profile: p, state });
    }
  }
  return plan;
}

/** 表头复选框的状态。只统计当前可见（筛选后的完整结果集，包含虚拟列表
 *  尚未渲染的行）中被选中的数量；比较集合长度会把另一组同样数量的选择
 *  误报为全选。 */
export function selectionSummary(
  visibleKeys: readonly ProfileKey[],
  selected: ReadonlySet<ProfileKey>,
): { count: number; all: boolean; some: boolean } {
  let count = 0;
  for (const k of visibleKeys) {
    if (selected.has(k)) {
      count += 1;
    }
  }
  const all = visibleKeys.length > 0 && count === visibleKeys.length;
  return { count, all, some: count > 0 && !all };
}

/** 表头复选框：已全选时取消可见行，否则选中全部可见行。 */
export function toggleAllKeys(
  visibleKeys: readonly ProfileKey[],
  selected: ReadonlySet<ProfileKey>,
): Set<ProfileKey> {
  if (selectionSummary(visibleKeys, selected).all) {
    const next = new Set(selected);
    for (const k of visibleKeys) {
      next.delete(k);
    }
    return next;
  }
  const next = new Set(selected);
  for (const k of visibleKeys) {
    next.add(k);
  }
  return next;
}

/** 筛选变化时把选择收缩到可见交集。没有变化时返回原集合，避免多余渲染。 */
export function intersectKeys(
  selected: ReadonlySet<ProfileKey>,
  visibleKeys: readonly ProfileKey[],
): ReadonlySet<ProfileKey> {
  const visible = new Set(visibleKeys);
  let changed = false;
  const next = new Set<ProfileKey>();
  for (const k of selected) {
    if (visible.has(k)) {
      next.add(k);
    } else {
      changed = true;
    }
  }
  return changed ? next : selected;
}

/** 接管前后核对锁是否仍是确认时看到的那一把。 */
export function sameLock(a: Profile["lock"], b: Profile["lock"]): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return a.user_id === b.user_id && a.machine_name === b.machine_name && a.acquired_at === b.acquired_at;
}

/** 在途操作的同步门闩。
 *
 *  React 的 state 在下一次渲染才生效，连续两次点击会在同一帧里都读到「没有
 *  在途请求」，于是发出两次启动。门闩在调用当时就占位，第二次直接返回 false。 */
export interface OpGate {
  /** 占位成功返回 true；该行已有在途操作时返回 false。 */
  begin: (key: ProfileKey, op: PendingOp) => boolean;
  end: (key: ProfileKey) => void;
  has: (key: ProfileKey) => boolean;
}

export function createOpGate(): OpGate {
  const inFlight = new Map<ProfileKey, PendingOp>();
  return {
    begin: (key, op) => {
      if (inFlight.has(key)) {
        return false;
      }
      inFlight.set(key, op);
      return true;
    },
    end: (key) => {
      inFlight.delete(key);
    },
    has: (key) => inFlight.has(key),
  };
}

/** 选择集合随范围和筛选变化的规则（docs/27 R1）。
 *
 *  - 范围（账号、来源、项目）变化：整体清空。
 *  - 筛选（搜索、标签、阶段、仅看已打开）变化：收缩到可见交集；
 *    之后清除筛选也不会把被收缩掉的行找回来。
 *  - 其他情况（轮询刷新）：保持不变，批量目标仍按可见交集计算。 */
export function reconcileSelection(
  selected: ReadonlySet<ProfileKey>,
  change: { scopeChanged: boolean; filterChanged: boolean },
  visibleKeys: readonly ProfileKey[],
): ReadonlySet<ProfileKey> {
  if (change.scopeChanged) {
    return selected.size === 0 ? selected : new Set<ProfileKey>();
  }
  if (change.filterChanged) {
    return intersectKeys(selected, visibleKeys);
  }
  return selected;
}

/** 列表为空时显示哪一种说明。五种状态必须可以区分：
 *  范围内没有环境、有环境但筛选无匹配、共享为空、共享加载失败、有行。 */
export type ListEmpty = "rows" | "emptyScope" | "noMatch" | "sharedEmpty" | "sharedFailed";

export function listEmptyState(
  list: "profiles" | "shared",
  counts: { total: number; shown: number; failed?: boolean },
): ListEmpty {
  if (list === "shared") {
    // 加载失败优先于「为空」：失败时手里的空数组不代表没人共享。
    if (counts.failed) {
      return "sharedFailed";
    }
    return counts.total === 0 ? "sharedEmpty" : "rows";
  }
  if (counts.total === 0) {
    return "emptyScope";
  }
  return counts.shown === 0 ? "noMatch" : "rows";
}

/** 按稳定键索引行，供执行器读取最新快照。 */
export function byKey(rows: readonly Profile[]): Map<ProfileKey, Profile> {
  const map = new Map<ProfileKey, Profile>();
  for (const p of rows) {
    map.set(profileKey(p), p);
  }
  return map;
}

/** i18n 的 t 函数签名。 */
export type Translate = (key: Key, vars?: Record<string, string | number>) => string;

/** 状态的说明文字。行、批量预览、命令面板共用，保证同一原因只有一种说法。 */
export function reasonText(t: Translate, p: Profile, state: ProfileState): string | null {
  switch (state.reason) {
    case "row.askThem":
      return p.lock
        ? `${t("row.inUse", { who: p.lock.user_email, machine: p.lock.machine_name })} · ${t("row.askThem")}`
        : t("row.askThem");
    case "row.fixFirst": {
      const notes = state.verdict.notes.map((n) => t(n.key, n.vars)).join(" · ");
      return notes ? `${t("row.fixFirst")}: ${notes}` : t("row.fixFirst");
    }
    case undefined:
      return null;
    default:
      return t(state.reason);
  }
}

/** 这个原因要去代理页签修：缺代理、绑定的代理已删除或停用。 */
export function needsProxyFix(reason: ReasonKey | undefined): boolean {
  return reason === "row.noProxy" || reason === "row.proxyMissing" || reason === "row.proxyDisabled";
}
