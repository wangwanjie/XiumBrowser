// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 回收站按来源的纯逻辑（docs/27 R7 A19）。
 *
 *  两侧（本机 Agent、团队服务器）分别读取：一侧失败时照常显示另一侧，并说明哪一侧没读到；
 *  只要有一侧状态未知（失败或旧版壳无法区分），就暂停「清空全部」——看不到的项不能被一起清掉。
 *  单侧清空只在该侧读到时可用。恢复与清除都按行的来源走各自接口，权限由服务器（与 step-up）裁决。 */

export type Side = "local" | "team";
export type SideState = "ok" | "failed" | "unchecked";

export interface SideView {
  state: SideState;
  count: number;
  error: string | null;
}

export interface TrashView<R> {
  local: SideView;
  team: SideView;
  /** 本次看到的是否是完整的回收站（读到的每一侧都成功，且不是旧版壳）。 */
  complete: boolean;
  /** 两侧都没读到（或本机模式下本机没读到）：没有可显示的行。 */
  nothing: boolean;
  rows: R[];
}

export interface TrashResult<R> {
  rows: R[];
  local_error: string | null;
  team_checked: boolean;
  team_error: string | null;
  legacy?: boolean;
}

export function trashView<R extends { origin: string }>(r: TrashResult<R>): TrashView<R> {
  const local: SideView = {
    state: r.local_error ? "failed" : r.legacy ? "unchecked" : "ok",
    count: r.rows.filter((x) => x.origin === "local").length,
    error: r.local_error,
  };
  const team: SideView = {
    state: !r.team_checked ? "unchecked" : r.team_error ? "failed" : "ok",
    count: r.rows.filter((x) => x.origin === "team").length,
    error: r.team_error,
  };
  // 本机模式下团队一侧本来就不存在，不影响完整性；旧版壳两侧都未知。
  const complete = !r.legacy && local.state === "ok" && (team.state === "ok" || !r.team_checked);
  const nothing = local.state === "failed" && (team.state === "failed" || !r.team_checked);
  return { local, team, complete, nothing, rows: r.rows };
}

export type EmptyScope = "all" | Side;

/** 清空某个范围是否允许，以及要清的行。 */
export function emptyPlan<R extends { origin: string }>(
  v: TrashView<R>,
  scope: EmptyScope,
): { allowed: boolean; reason: "incomplete" | "sideNotLoaded" | "nothing" | null; rows: R[] } {
  if (scope === "all") {
    if (!v.complete) {
      return { allowed: false, reason: "incomplete", rows: [] };
    }
    return v.rows.length === 0 ? { allowed: false, reason: "nothing", rows: [] } : { allowed: true, reason: null, rows: v.rows };
  }
  const side = v[scope];
  if (side.state !== "ok") {
    return { allowed: false, reason: "sideNotLoaded", rows: [] };
  }
  const rows = v.rows.filter((x) => x.origin === scope);
  return rows.length === 0 ? { allowed: false, reason: "nothing", rows: [] } : { allowed: true, reason: null, rows };
}
