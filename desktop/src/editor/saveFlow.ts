// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 编辑器的保存边界（docs/27 R5 A13，docs/27a §3「保存契约」）。
 *
 *  一次「保存」可能分两步写入：先存内联代理，再存环境。两步之间的失败要分清楚：
 *  - 代理一旦存成功，立即记下 ID、来源与草稿指纹（`SaveSession.proxy`）。之后环境保存失败、
 *    用户重试，只要来源与代理草稿没变就直接复用这个 ID，不会再建第二个代理；草稿变了就按
 *    这个 ID 更新同一条记录；来源换了才新建（旧的那条列为「已生效项」）。
 *  - 失败分两种：明确失败（服务端或 Agent 给了拒绝）与结果未知（超时、连接中断）。只有
 *    「新建」的结果未知需要核对：先列出目标位置的记录，与提交前的快照比较，找到就采用它的 ID，
 *    找不到才算确认失败。按 ID 更新是幂等的，结果未知直接重试即可。
 *  - 草稿始终保留在表单里；失败不会清空任何输入。
 *
 *  `createLatch` 是同步闩：同一帧里的第二次点击直接被拒绝（与 profileActions 的 createOpGate
 *  同样思路），不依赖 React 状态何时生效。 */

/** 同步闩：进入成功返回 true；未离开前再次进入返回 false。 */
export interface Latch {
  enter: () => boolean;
  leave: () => void;
  held: () => boolean;
}

export function createLatch(): Latch {
  let held = false;
  return {
    enter: () => {
      if (held) {
        return false;
      }
      held = true;
      return true;
    },
    leave: () => {
      held = false;
    },
    held: () => held,
  };
}

/** 失败的种类：明确失败，或请求可能已经生效但没拿到回答。 */
export type FailureKind = "failed" | "unknown";

/** 把一次写入的异常归类。
 *
 *  结果未知：网关超时（408/502/504）、Agent 没有回答、请求超时或连接中途断开。
 *  带应用错误码（`err.*`）的、4xx 与其余 5xx 都是对方明确的拒绝。宁可多核对一次，
 *  不把「可能已经建好」当成失败去重建。 */
export function failureKind(e: unknown): FailureKind {
  const err = e as { status?: unknown; message?: unknown; code?: unknown } | null;
  const status = typeof err?.status === "number" ? err.status : 0;
  if (status === 408 || status === 502 || status === 504) {
    return "unknown";
  }
  if (status !== 0) {
    return "failed";
  }
  if (typeof err?.code === "string" && err.code) {
    return "failed";
  }
  const msg = typeof err?.message === "string" ? err.message : String(e ?? "");
  return /did not answer|timed? ?out|timeout|connection (was )?(closed|reset|aborted)|broken pipe|Cannot reach|Request failed:/i.test(msg)
    ? "unknown"
    : "failed";
}

/** 已存好的内联代理：重试时复用的依据。 */
export interface SavedProxy {
  id: string;
  origin: string;
  fingerprint: string;
  name: string;
}

/** 结果未知、等待核对的一步。`before` 是提交前目标位置已有记录的 ID。 */
export interface PendingCheck {
  step: "proxy" | "profile";
  origin: string;
  before: string[] | null;
  /** 用来认出新记录的字段。 */
  match: { name: string; host?: string; port?: number };
  fingerprint?: string;
}

export interface SaveSession {
  proxy: SavedProxy | null;
  /** 新建环境已确认存在（核对找到了它）：之后的保存按这个 ID 更新，不再新建。 */
  profileId: string | null;
  pending: PendingCheck | null;
}

export const EMPTY_SESSION: SaveSession = { proxy: null, profileId: null, pending: null };

export interface SaveDeps {
  saveProxy: (proxy: Record<string, unknown>, origin: string) => Promise<{ id: string }>;
  saveProfile: (profile: Record<string, unknown>, origin: string) => Promise<{ id: string }>;
  listProxies: (origin: string) => Promise<{ id: string; name: string; host: string; port: number }[]>;
  listProfiles: (origin: string) => Promise<{ id: string; name: string; project_id: string | null }[]>;
}

/** 一次保存请求。`proxy` 为空表示不存内联代理（选了已保存代理，或没有代理）。 */
export interface SaveRequest {
  /** 环境保存到哪里。 */
  origin: string;
  /** 已有环境的 ID；新建为空。 */
  editingId: string;
  proxy: { payload: Record<string, unknown>; fingerprint: string; origin: string; name: string; host: string; port: number } | null;
  /** 给定代理 ID，得到环境载荷。 */
  profile: (proxyId: string) => Record<string, unknown>;
  /** 选了已保存代理时用它的 ID。 */
  chosenProxyId: string;
}

export type SaveResult =
  | { kind: "saved"; id: string; session: SaveSession }
  | { kind: "failed"; step: "proxy" | "profile"; error: unknown; session: SaveSession }
  | { kind: "unknown"; step: "proxy" | "profile"; error: unknown; session: SaveSession };

/** 本次要怎么处理内联代理：复用、按 ID 更新、新建。 */
export function proxyPlan(session: SaveSession, draft: { fingerprint: string; origin: string }): { action: "reuse" | "update"; id: string } | { action: "create" } {
  const saved = session.proxy;
  if (saved && saved.origin === draft.origin) {
    return saved.fingerprint === draft.fingerprint ? { action: "reuse", id: saved.id } : { action: "update", id: saved.id };
  }
  return { action: "create" };
}

/** 提交前取快照；取不到时为 null（核对时只能按字段匹配，找到多个就不采用）。 */
async function snapshot<T extends { id: string }>(list: () => Promise<T[]>): Promise<string[] | null> {
  try {
    return (await list()).map((x) => x.id);
  } catch {
    return null;
  }
}

/** 执行一次保存。调用方负责同步闩；本函数不修改传入的 session，返回新的。 */
export async function runSave(deps: SaveDeps, session: SaveSession, req: SaveRequest): Promise<SaveResult> {
  let s: SaveSession = { ...session };
  let proxyId = req.chosenProxyId;

  if (req.proxy) {
    const plan = proxyPlan(s, req.proxy);
    if (plan.action === "reuse") {
      proxyId = plan.id;
    } else {
      const create = plan.action === "create";
      const before = create ? await snapshot(() => deps.listProxies(req.proxy!.origin)) : null;
      try {
        const saved = await deps.saveProxy({ ...req.proxy.payload, id: create ? "" : plan.id }, req.proxy.origin);
        // 存成功的这一刻就记下：之后无论环境保存成败，重试都从这里继续。
        s = { ...s, proxy: { id: saved.id, origin: req.proxy.origin, fingerprint: req.proxy.fingerprint, name: req.proxy.name } };
        proxyId = saved.id;
      } catch (error) {
        if (create && failureKind(error) === "unknown") {
          s = {
            ...s,
            pending: {
              step: "proxy",
              origin: req.proxy.origin,
              before,
              match: { name: req.proxy.name, host: req.proxy.host, port: req.proxy.port },
              fingerprint: req.proxy.fingerprint,
            },
          };
          return { kind: "unknown", step: "proxy", error, session: s };
        }
        return { kind: "failed", step: "proxy", error, session: s };
      }
    }
  }

  const id = req.editingId || s.profileId || "";
  const payload: Record<string, unknown> = { ...req.profile(proxyId), id };
  const create = id === "";
  const before = create ? await snapshot(() => deps.listProfiles(req.origin)) : null;
  try {
    const saved = await deps.saveProfile(payload, req.origin);
    return { kind: "saved", id: saved.id || id, session: { ...s, profileId: saved.id || id, pending: null } };
  } catch (error) {
    if (create && failureKind(error) === "unknown") {
      s = {
        ...s,
        pending: {
          step: "profile",
          origin: req.origin,
          before,
          match: { name: String(payload.name ?? "") },
        },
      };
      return { kind: "unknown", step: "profile", error, session: s };
    }
    return { kind: "failed", step: "profile", error, session: s };
  }
}

export type ReconcileResult =
  /** 找到了：代理已存在（记下 ID）或环境已建好（保存其实成功了）。 */
  | { kind: "found"; step: "proxy" | "profile"; id: string; session: SaveSession }
  /** 确认没有：可以放心重试。 */
  | { kind: "absent"; step: "proxy" | "profile"; session: SaveSession }
  /** 核对本身失败：保持「结果未知」，不允许提交。 */
  | { kind: "error"; error: unknown; session: SaveSession };

/** 在一组记录里找出提交后新出现、且字段吻合的那一条。 */
export function findNew<T extends { id: string; name: string }>(
  list: T[],
  before: string[] | null,
  match: (x: T) => boolean,
): T | null {
  const old = new Set(before ?? []);
  const hits = list.filter((x) => !old.has(x.id) && match(x));
  if (before === null && hits.length !== 1) {
    // 没有快照时只接受唯一匹配：同名的旧记录不能被当成刚建的。
    return null;
  }
  return hits[0] ?? null;
}

/** 核对结果未知的那一步。 */
export async function reconcile(deps: SaveDeps, session: SaveSession): Promise<ReconcileResult> {
  const p = session.pending;
  if (!p) {
    return { kind: "absent", step: "profile", session };
  }
  try {
    if (p.step === "proxy") {
      const list = await deps.listProxies(p.origin);
      const hit = findNew(list, p.before, (x) => x.host === p.match.host && x.port === p.match.port && x.name === p.match.name);
      if (hit) {
        const proxy: SavedProxy = { id: hit.id, origin: p.origin, fingerprint: p.fingerprint ?? "", name: hit.name };
        return { kind: "found", step: "proxy", id: hit.id, session: { ...session, proxy, pending: null } };
      }
      return { kind: "absent", step: "proxy", session: { ...session, pending: null } };
    }
    const list = await deps.listProfiles(p.origin);
    const hit = findNew(list, p.before, (x) => x.name === p.match.name);
    if (hit) {
      return { kind: "found", step: "profile", id: hit.id, session: { ...session, profileId: hit.id, pending: null } };
    }
    return { kind: "absent", step: "profile", session: { ...session, pending: null } };
  } catch (error) {
    return { kind: "error", error, session };
  }
}

/** 已经生效、取消外层也不会撤销的动作（docs/27a §3「用户取消外层时提示已生效项」）。 */
export interface AppliedItem {
  kind: "proxy" | "login" | "loginRemoved" | "extension" | "extensionRemoved" | "seed";
  label: string;
}

/** 追加一项；同类同名只保留一条（反复保存同一个账号不会列出多次）。 */
export function addApplied(list: AppliedItem[], item: AppliedItem): AppliedItem[] {
  if (list.some((x) => x.kind === item.kind && x.label === item.label)) {
    return list;
  }
  return [...list, item];
}

/** 取消外层时的已生效项：代理只在环境没保存成功时才算「独立生效」。 */
export function appliedOnCancel(session: SaveSession, applied: AppliedItem[]): AppliedItem[] {
  const out = [...applied];
  if (session.proxy) {
    out.unshift({ kind: "proxy", label: session.proxy.name });
  }
  return out;
}
