// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// 环境编辑器「已保存」代理选择里的链式代理（R9 线路）：候选与禁用原因、保存时走哪个接口。
// 纯逻辑，不依赖 React。

import type { NetworkBinding, Profile, RouteSummary } from "../api";
import type { Key } from "../i18n";
import { bindBlock, isRoutePlaceholder, profileRouteId, routeIdOfPlaceholder, type RouteSupport } from "../routes/routeModel";

/** 线路在选择器里的取值：与线路占位节点 ID 一致，新建环境直接写入 proxy_id。 */
export const routeValue = (routeId: string): string => `xbroute-${routeId}`;

export interface ChainChoice {
  route: RouteSummary;
  value: string;
  /** 不可选的原因（文案键）；null 为可选。 */
  block: Key | null;
}

/** 链式代理分组的候选。只在本机环境出现；当前已绑定的那条线路始终可选（保持原状）。 */
export function chainChoices(
  routes: RouteSummary[] | null | undefined,
  support: RouteSupport,
  target: string,
  currentRouteId: string | null,
): ChainChoice[] {
  if (target !== "local" || !routes) {
    return [];
  }
  return routes
    .filter((r) => r.state !== "deleted" || r.id === currentRouteId)
    .map((r) => ({ route: r, value: routeValue(r.id), block: r.id === currentRouteId ? null : bindBlock(r, support) }));
}

export interface NetworkWritePlan {
  /** 随环境一起保存的 proxy_id。线路环境的 proxy_id 只能走绑定接口改，保存时保持原值。 */
  saveProxyId: string;
  /** 保存成功后要调用 profiles.bindNetwork 的绑定；null 表示不需要。 */
  bind: NetworkBinding | null;
}

/** 已保存模式下，选中的 chosen（占位 / 普通节点 ID / 空）该怎么写。
 *  新建：占位直接写 proxy_id（后端新建时按绑定规则核对）。
 *  编辑已有本机环境：涉及线路（原来绑定线路，或改选线路）时保存保持原 proxy_id，再走绑定接口；其余照旧。 */
export function planNetworkWrite(editing: Pick<Profile, "origin" | "network" | "proxy"> | null, chosen: string, allowNoProxy = false): NetworkWritePlan {
  if (!editing || editing.origin !== "local") {
    return { saveProxyId: chosen, bind: null };
  }
  const chosenRoute = routeIdOfPlaceholder(chosen);
  const currentRoute = profileRouteId(editing);
  if (chosenRoute === null && currentRoute === null) {
    return { saveProxyId: chosen, bind: null };
  }
  if (chosenRoute !== null && chosenRoute === currentRoute) {
    return { saveProxyId: editing.proxy?.id ?? chosen, bind: null };
  }
  const original = editing.proxy?.id ?? "";
  const bind: NetworkBinding = chosenRoute !== null
    ? { kind: "route", route_id: chosenRoute }
    : chosen
      ? { kind: "single", proxy_id: chosen }
      : allowNoProxy
        ? { kind: "direct" }
        : { kind: "pending" };
  return { saveProxyId: original, bind };
}

/** 选择器里的普通节点：线路占位不当作单节点列出。 */
export function plainProxies<T extends { id: string; kind: string }>(list: T[]): T[] {
  return list.filter((p) => !isRoutePlaceholder(p));
}
