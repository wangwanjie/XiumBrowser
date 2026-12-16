// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useI18n } from "../../i18n";
import { nodeRoutes } from "../../routes/routeModel";
import { useRouteDirectory } from "../../routes/routeStore";

/** 代理检查器里的「被哪些线路使用」（R9）：本机节点列出引用它的线路与角色（入口 / 出口）。
 *  被线路引用的节点不能删除（后端 `err.routeNodeInUse`），先在线路里换掉。 */
export function NodeRoutes({ proxyId, origin }: { proxyId: string; origin: "local" | "team" }) {
  const { t } = useI18n();
  const dir = useRouteDirectory();
  if (origin !== "local" || dir.support === "unsupported" || dir.support === "unknown") {
    return <p className="muted small">{t("pxa.routesPending")}</p>;
  }
  const used = nodeRoutes(proxyId, dir.routes ?? []);
  if (used.length === 0) {
    return <p className="muted small">{t("route.nodeUnused")}</p>;
  }
  return (
    <p className="small" data-node-routes={used.length}>
      {t("route.nodeUsedBy", { n: used.length })}{" "}
      {used.map((x, i) => (
        <span key={x.route.id}>
          {i > 0 && "、"}
          <bdi>{x.route.name}</bdi>
          <span className="muted">（{t(x.role === "entry" ? "route.entry" : "route.exit")}）</span>
        </span>
      ))}
    </p>
  );
}
