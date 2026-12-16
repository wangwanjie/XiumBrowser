// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useRef, useState } from "react";
import { routesApi, type Profile, type RouteSummary } from "../../api";
import { useI18n } from "../../i18n";
import type { InspectorPlacement } from "../../workspace/layout";
import {
  ROUTE_BADGE_CLASS,
  ROUTE_BADGE_LABEL,
  activeRevision,
  activeStale,
  bindBlock,
  canPublish,
  groupChecks,
  headRevision,
  missingHop,
  routeBadge,
  runsOlderRevision,
  type CheckRun,
} from "../../routes/routeModel";
import { refreshRoutes, runRouteCheck, useRouteDirectory } from "../../routes/routeStore";
import { InspectorFrame } from "../workspace/Inspector";
import { Icon } from "../Icon";
import { fmtTime } from "../proxies/ProxyCells";
import { RouteCheckResult, STAGE_LABEL, codeKey } from "./RouteCheckResult";

/** 线路检查器（docs/27b §3.2 第 2–4 条）：两个节点的别名与协议、启动版本与待发布版本、
 *  验证时间、关联环境与运行中数量（运行中的会话按启动时的版本，不随发布切换）、
 *  整线检测、发布、绑定到环境、检测历史（route_checks，只读）。不显示地址与凭据。 */
export function RouteInspector({
  route,
  placement,
  profiles,
  onClose,
  onEdit,
  onBind,
  onDelete,
  onShowNode,
}: {
  route: RouteSummary;
  placement: InspectorPlacement;
  /** 本机环境（用来列出关联环境的名称与运行中版本）。 */
  profiles: Profile[];
  onClose: () => void;
  onEdit: () => void;
  onBind: () => void;
  onDelete: () => void;
  onShowNode?: (id: string) => void;
}) {
  const { t, say, resolved } = useI18n();
  const dir = useRouteDirectory();
  const [history, setHistory] = useState<CheckRun[] | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const gen = useRef(0);

  const running = dir.running[route.id];
  const result = dir.reports[route.id];
  // 检测历史：换线路或检测结束后重读；迟到的旧响应丢弃。
  useEffect(() => {
    const mine = ++gen.current;
    setHistoryError(null);
    routesApi.checks("local", route.id, 120).then((rows) => {
      if (mine === gen.current) {
        setHistory(groupChecks(Array.isArray(rows) ? rows : []));
      }
    }, (e) => {
      if (mine === gen.current) {
        setHistory(null);
        setHistoryError(say(e));
      }
    });
  }, [route.id, result?.at, say]);
  useEffect(() => {
    setError(null);
  }, [route.id]);

  const head = headRevision(route);
  const active = activeRevision(route);
  const shown = active ?? head;
  const badge = routeBadge(route);
  const missing = missingHop(head) ?? missingHop(active);
  const block = bindBlock(route, dir.support);
  const enabled = dir.support === "on";
  const bound = profiles.filter((p) => p.origin === "local" && p.network?.kind === "route" && p.network.route_id === route.id);
  const older = bound.filter((p) => p.running && runsOlderRevision(p, route));
  const inUse = route.profiles.bound > 0 || route.profiles.running > 0;

  const check = async () => {
    setError(null);
    try {
      await runRouteCheck(route.id, route.head_revision);
    } catch (e) {
      setError(say(e));
    }
  };

  const publish = async () => {
    setBusy(true);
    setError(null);
    try {
      await routesApi.publish("local", route.id, route.head_revision);
      await refreshRoutes();
    } catch (e) {
      setError(say(e));
    } finally {
      setBusy(false);
    }
  };

  const hop = (side: "entry" | "exit") => {
    const node = shown?.[side];
    if (!node || node.deleted) {
      return <span className="warn">{t(side === "entry" ? "route.entryMissing" : "route.exitMissing")}</span>;
    }
    return (
      <>
        {onShowNode ? (
          <button type="button" className="linky" onClick={() => onShowNode(node.id)} title={t("route.showNode")}>
            <bdi>{node.name}</bdi>
          </button>
        ) : (
          <bdi>{node.name}</bdi>
        )}
        <span className="muted small"> · {node.kind.toUpperCase()}</span>
      </>
    );
  };

  return (
    <InspectorFrame
      placement={placement}
      className="routeInspector"
      title={<bdi>{route.name}</bdi>}
      onClose={onClose}
      actions={enabled && (
        <button type="button" className="ghost" onClick={onEdit}>
          <Icon name="pencil" size={14} />
          <span>{t("row.edit")}</span>
        </button>
      )}
    >
      <div className="inspectorBody">
        <dl className="kv inspectorKv">
          <dt>{t("pxa.source")}</dt>
          <dd>{t("ws.sourceLocal")}</dd>
          <dt>{t("route.entry")}</dt>
          <dd>{hop("entry")}</dd>
          <dt>{t("route.exit")}</dt>
          <dd>{hop("exit")}</dd>
          <dt>{t("pxa.state")}</dt>
          <dd>
            <span className={`pxaBadge ${ROUTE_BADGE_CLASS[badge]}`}>{t(ROUTE_BADGE_LABEL[badge])}</span>
          </dd>
          <dt>{t("route.activeRevision")}</dt>
          <dd>
            {active ? t("route.revN", { rev: active.revision }) : <span className="muted">{t("route.noActive")}</span>}
            {active?.checked_at && <span className="muted small"> · {t("route.verifiedAt", { time: fmtTime(active.checked_at, resolved) })}</span>}
          </dd>
          {route.pending_revision && head && (
            <>
              <dt>{t("route.pendingRevision")}</dt>
              <dd>
                {t("route.revN", { rev: head.revision })}
                <span className="muted small"> · {t(`route.state.${head.check_state}` as never)}</span>
                {head.checked_at && <span className="muted small"> · {fmtTime(head.checked_at, resolved)}</span>}
              </dd>
            </>
          )}
        </dl>
        {dir.support === "off" && <p className="warn small">{t("route.offShort")}</p>}
        {missing && <p className="warn small">{t("err.routeNodeMissing")}</p>}
        {activeStale(route) && <p className="warn small">{t("route.staleHint")}</p>}

        <h3 className="inspectorSection">{t("route.usage")}</h3>
        <p className="small">
          {route.profiles.bound === 0
            ? t("route.usageNone")
            : route.profiles.running > 0
              ? t("route.usageSome", { n: route.profiles.bound, running: route.profiles.running })
              : t("route.usageIdle", { n: route.profiles.bound })}
          {route.profiles.trashed > 0 && <span className="muted"> · {t("pxa.trashed", { n: route.profiles.trashed })}</span>}
        </p>
        {bound.length > 0 && (
          <ul className="pxaNames">
            {bound.slice(0, 8).map((p) => (
              <li key={p.id} className="ellipsis">
                <bdi>{p.name}</bdi>
                {p.running && <span className="muted small"> · {p.network_run ? t("route.runningRev", { rev: p.network_run.revision }) : t("row.openHere")}</span>}
              </li>
            ))}
            {bound.length > 8 && <li className="muted small">{t("pxa.andMore", { n: bound.length - 8 })}</li>}
          </ul>
        )}
        {older.length > 0 && <p className="hint">{t("route.olderRuns", { n: older.length })}</p>}
        {enabled && (
          <div className="inspectorActions">
            <button type="button" disabled={block !== null} title={block ? t(block) : undefined} onClick={onBind}>
              {t("route.bind")}
            </button>
          </div>
        )}
        {enabled && block && <p className="muted small">{t(block)}</p>}

        <h3 className="inspectorSection">{t("route.checkSection")}</h3>
        <p className="muted small">{t("route.checkWhoShort")}</p>
        {enabled && (
          <div className="inspectorActions">
            <button type="button" disabled={!!running || !!missing} onClick={() => void check()}>
              {running ? t("route.checking") : route.pending_revision ? t("route.checkRev", { rev: route.head_revision }) : t("route.checkAll")}
            </button>
            {canPublish(route) && (
              <button type="button" className="primary" disabled={busy} onClick={() => void publish()}>
                {t("route.publish", { rev: route.head_revision })}
              </button>
            )}
          </div>
        )}
        {canPublish(route) && <p className="muted small">{t("route.publishHint")}</p>}
        {error && <p className="error small" role="alert">{error}</p>}
        {result?.report && !running && (
          <RouteCheckResult
            report={result.report}
            entryName={head?.entry?.name ?? "?"}
            exitName={head?.exit?.name ?? "?"}
            onFixNode={onShowNode ? (side) => {
              const id = head?.[side]?.id;
              if (id) {
                onShowNode(id);
              }
            } : undefined}
          />
        )}

        <h3 className="inspectorSection">{t("route.history")}</h3>
        {historyError ? (
          <p className="muted small">{historyError}</p>
        ) : !history ? (
          <p className="muted small">{t("pxa.loading")}</p>
        ) : history.length === 0 ? (
          <p className="muted small">{t("route.historyEmpty")}</p>
        ) : (
          <ul className="pxaHistory">
            {history.slice(0, 10).map((h) => (
              <li key={h.operation_id} className="small">
                <span className="muted">{fmtTime(h.checked_at, resolved)}</span>{" · "}
                {t("route.revN", { rev: h.revision })}{" · "}
                {h.outcome === "passed" ? (
                  <span className="ok">{t("route.badge.verified")}</span>
                ) : (
                  <span className={h.outcome === "incomplete" ? "warn" : "error"}>
                    {h.outcome === "incomplete" ? t("route.badge.incomplete") : t("pxa.stFailed")}
                    {h.stage && ` · ${t(STAGE_LABEL[h.stage])}`}
                    {h.code && ` · ${t(codeKey(h.code), { name: h.code.startsWith("entry") ? head?.entry?.name ?? "?" : head?.exit?.name ?? "?" })}`}
                  </span>
                )}
                {h.ms !== null && <span className="muted"> · {h.ms} ms</span>}
              </li>
            ))}
          </ul>
        )}

        {enabled && (
          <div className="inspectorActions pxaDanger">
            <button type="button" className="ghost danger" disabled={inUse} title={inUse ? t("err.routeInUse") : undefined} onClick={onDelete}>
              {t("row.delete")}
            </button>
          </div>
        )}
        {enabled && inUse && <p className="muted small">{t("err.routeInUse")}</p>}
      </div>
    </InspectorFrame>
  );
}
