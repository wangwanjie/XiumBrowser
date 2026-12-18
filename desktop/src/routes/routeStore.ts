// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { routesApi, type Profile, type RouteCapabilities, type RouteCheckReport, type RouteSummary } from "../api";
import type { ReasonKey } from "../profileActions";
import { openProxyPage } from "../proxyAssets";
import { needsRouteFix, profileRouteId, routeGateFor, supportOf, type RouteSupport } from "./routeModel";

/** 本机线路目录（R9）：能力清单、线路列表、进行中的整线检测与最近一次结果。
 *
 *  放在模块里而不是某个页面的状态里：环境表的启动闸、环境检查器、代理检查器、线路页
 *  读的是同一份；检测进行中关闭编辑器或检查器，结果仍会回到这里，再打开时接着显示。
 *  线路只在本机（`origin = "local"`），与壳处于本机还是团队模式无关。 */

export interface RouteDirectory {
  support: RouteSupport;
  caps: RouteCapabilities | null;
  routes: RouteSummary[] | null;
  /** 列表读取失败的原始错误（界面用 say 翻译）。 */
  error: unknown;
  loadedAt: number;
  /** 进行中的整线检测：线路 ID → 版本与开始时间。 */
  running: Record<string, { revision: number | null; startedAt: number }>;
  /** 本次会话里每条线路最近一次检测的结果或错误（按线路 ID）。 */
  reports: Record<string, { report: RouteCheckReport | null; error: unknown; at: number }>;
}

let state: RouteDirectory = { support: "unknown", caps: null, routes: null, error: null, loadedAt: 0, running: {}, reports: {} };
const listeners = new Set<() => void>();
let inflight: Promise<void> | null = null;

function set(patch: Partial<RouteDirectory>) {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** 重新读取能力清单与线路列表。并发调用合并成一次。 */
export function refreshRoutes(afterToggle = false): Promise<void> {
  if (inflight) {
    // 切换开关前发出的读取可能返回旧值，等待后重新读取一次。
    return afterToggle ? inflight.then(() => refreshRoutes()) : inflight;
  }
  inflight = (async () => {
    let caps: RouteCapabilities | null = null;
    try {
      caps = await routesApi.capabilities("local");
    } catch {
      // 旧 Agent（err.routesUnsupported）或调用失败：按不支持处理，不再读列表。
      set({ support: "unsupported", caps: null, routes: null, error: null, loadedAt: Date.now() });
      return;
    }
    const support = supportOf(caps);
    if (support === "unsupported") {
      set({ support, caps: null, routes: null, error: null, loadedAt: Date.now() });
      return;
    }
    try {
      // 查看不受开关限制：关闭时现存线路仍可识别（只读）。
      const list = await routesApi.list("local", false);
      set({ support, caps, routes: Array.isArray(list?.routes) ? list.routes : [], error: null, loadedAt: Date.now() });
    } catch (e) {
      set({ support, caps, error: e, loadedAt: Date.now() });
    }
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

/** 读线路目录；第一次使用时加载。 */
export function useRouteDirectory(): RouteDirectory {
  const dir = useSyncExternalStore(subscribe, () => state);
  useEffect(() => {
    if (state.loadedAt === 0) {
      void refreshRoutes();
    }
  }, []);
  return dir;
}

/** 整线检测。结果写回目录；检测期间组件卸载也不丢。 */
export async function runRouteCheck(id: string, revision: number | null, checkerUrl?: string): Promise<RouteCheckReport | null> {
  if (state.running[id]) {
    return null;
  }
  set({ running: { ...state.running, [id]: { revision, startedAt: Date.now() } } });
  let report: RouteCheckReport | null = null;
  let error: unknown = null;
  try {
    report = await routesApi.check("local", id, revision ?? undefined, checkerUrl);
  } catch (e) {
    error = e;
  }
  const running = { ...state.running };
  delete running[id];
  set({ running, reports: { ...state.reports, [id]: { report, error, at: Date.now() } } });
  // 检测会写入版本状态：重读列表，徽标与「可发布」随之更新。
  await refreshRoutes();
  if (error) {
    throw error;
  }
  return report;
}

/** 线路被删除或改了版本后，上一次的检测结果不再显示。 */
export function forgetRouteReport(id: string) {
  if (state.reports[id]) {
    const reports = { ...state.reports };
    delete reports[id];
    set({ reports });
  }
}

/** 环境表的启动闸（App 的 ActionContext 用）。只有出现绑定线路的环境时才读目录，
 *  没有线路的用户不会因此多发请求；环境列表刷新时目录超过 10 秒就跟着重读。 */
export function useRouteGate(profiles: Profile[]): (p: Profile) => ReasonKey | null {
  const dir = useSyncExternalStore(subscribe, () => state);
  const hasRoutes = profiles.some((p) => profileRouteId(p) !== null);
  useEffect(() => {
    if (hasRoutes && Date.now() - state.loadedAt > 10_000) {
      void refreshRoutes();
    }
  }, [profiles, hasRoutes]);
  const support = dir.support;
  const routes = dir.routes;
  return useCallback((p: Profile) => routeGateFor(p, { support, routes }), [support, routes]);
}

// ── 从环境进入线路详情（与「在代理页查看」同一机制）──

let pendingRoute: string | null = null;

/** 环境行「去修复」、环境检查器「在代理页查看」遇到线路时调用；代理页挂载时取走一次。 */
export function openRoutePage(routeId: string): void {
  pendingRoute = routeId;
  // 代理页按本机来源打开：线路只在本机。
  openProxyPage("local", null);
}

export function takeRouteIntent(): string | null {
  const it = pendingRoute;
  pendingRoute = null;
  return it;
}

/** 环境的网络入口：绑定线路的去线路详情，其余去代理节点（R6 原行为）。 */
export function showNetworkOf(p: Profile): void {
  const routeId = profileRouteId(p);
  if (routeId !== null) {
    openRoutePage(routeId);
    return;
  }
  openProxyPage(p.origin === "team" ? "team" : "local", p.proxy?.id ?? null);
}

/** 「去修复」：原因属于线路时去线路详情并返回 true；其余交回调用方（编辑器）。 */
export function fixRouteOf(p: Profile, reason: ReasonKey | undefined): boolean {
  const routeId = profileRouteId(p);
  if (routeId === null || !needsRouteFix(reason)) {
    return false;
  }
  openRoutePage(routeId);
  return true;
}
