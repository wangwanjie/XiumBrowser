// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import type { Profile } from "../../api";
import { useI18n } from "../../i18n";
import {
  ROUTE_BADGE_CLASS,
  ROUTE_BADGE_LABEL,
  activeRevision,
  isOrphanPlaceholder,
  profileRouteId,
  routeBadge,
  routeGateFor,
  runsOlderRevision,
} from "../../routes/routeModel";
import { useRouteDirectory } from "../../routes/routeStore";
import "../../styles/routes.css";

/** 环境行与环境检查器的网络列：绑定线路时写线路名与验证状态（R9，docs/27b §3.2 第 4 条）。
 *
 *  第一行线路名（目录未读到时写「线路」），第二行：可启动时写「已验证 · 入口 → 出口」，
 *  不能启动时写原因（与行上「去修复」同一个原因，修复入口在线路详情）。
 *  运行中会话用的是旧版本时注明。只用别名，不显示地址。 */
export function RouteNetwork({ p, detail = false }: { p: Profile; detail?: boolean }) {
  const { t } = useI18n();
  const dir = useRouteDirectory();
  const id = profileRouteId(p);
  const route = id !== null ? dir.routes?.find((r) => r.id === id) : undefined;
  const gate = routeGateFor(p, { support: dir.support, routes: dir.routes });
  const orphan = isOrphanPlaceholder(p);
  const active = route ? activeRevision(route) : undefined;
  const badge = route ? routeBadge(route) : null;
  const name = route?.name ?? (orphan ? p.proxy?.name ?? t("route.one") : t("route.one"));
  return (
    <div className="cellLines proxyCell routeCell" data-route-cell={id ?? ""}>
      <span className="proxyLabelRow">
        <span className="routeMark" aria-hidden>⇉</span>
        <span className="proxyLabel ellipsis" title={t("route.netRoute", { name })}>
          <bdi>{name}</bdi>
        </span>
      </span>
      {gate ? (
        <span className="line2 warn small ellipsis" title={t(gate)}>{t(gate)}</span>
      ) : route && badge ? (
        <span className={`line2 small ellipsis ${ROUTE_BADGE_CLASS[badge]}`}>
          {t(ROUTE_BADGE_LABEL[badge])}
          {active?.entry && active.exit && (
            <span className="muted">
              {" · "}
              <bdi>{active.entry.name}</bdi> → <bdi>{active.exit.name}</bdi>
            </span>
          )}
          {route.pending_revision && detail && <span className="muted"> · {t("route.hasPending", { rev: route.head_revision })}</span>}
        </span>
      ) : (
        <span className="line2 muted small">{t("route.statusUnknown")}</span>
      )}
      {route && p.running && runsOlderRevision(p, route) && <span className="line2 muted small">{t("route.runningRev", { rev: p.network_run?.revision ?? "?" })}</span>}
    </div>
  );
}
