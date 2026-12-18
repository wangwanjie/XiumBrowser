// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, proxyAssetsApi, routesApi, type LocalProxy, type Profile, type RouteSummary } from "../../api";
import { useI18n } from "../../i18n";
import type { ProxyOrigin } from "../../proxyAssets";
import { useElementSize, useWindowWidth } from "../../hooks/useElementSize";
import { inspectorPlacement } from "../../workspace/layout";
import {
  ROUTE_BADGE_CLASS,
  ROUTE_BADGE_LABEL,
  activeRevision,
  headRevision,
  missingHop,
  routeBadge,
} from "../../routes/routeModel";
import { forgetRouteReport, refreshRoutes, runRouteCheck, useRouteDirectory } from "../../routes/routeStore";
import { useAsk } from "../Ask";
import { IconButton } from "../Icon";
import { fmtTime } from "../proxies/ProxyCells";
import { RouteEditor } from "./RouteEditor";
import { RouteInspector } from "./RouteInspector";
import { RouteBindDialog } from "./RouteBindDialog";
import "../../styles/routes.css";

/** 本机节点、凭据不可读的节点与本机环境：选择器与关联环境用。 */
function useLocalFacts() {
  const [nodes, setNodes] = useState<LocalProxy[]>([]);
  const [unreadable, setUnreadable] = useState<Set<string>>(new Set());
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const gen = useRef(0);
  const load = useCallback(async () => {
    const mine = ++gen.current;
    const [list, refs, all] = await Promise.allSettled([api.proxies("local"), proxyAssetsApi.references(), api.profiles()]);
    if (mine !== gen.current) {
      return;
    }
    if (list.status === "fulfilled") {
      setNodes(list.value);
    }
    setUnreadable(new Set(refs.status === "fulfilled" ? refs.value?.unreadable ?? [] : []));
    if (all.status === "fulfilled") {
      setProfiles(all.value.filter((p) => p.origin === "local"));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  return { nodes, unreadable, profiles, load };
}

/** 代理页的「线路」页签（docs/27b §3.2）。
 *
 *  - 实验开关打开：新建、编辑、整线检测、发布、绑定到环境、删除；
 *  - 开关关闭：现存线路与绑定只读可见，写明「实验已关闭，启动被阻断」，不提供写操作；
 *  - 线路只在本机：当前来源是团队时说明并提供切回本机（跨来源组合由后端拒绝）。 */
export function RoutesTab({
  tabs,
  origin,
  onLocal,
  initialRouteId,
  onShowNode,
  onProfilesChanged,
}: {
  tabs: ReactNode;
  origin: ProxyOrigin;
  onLocal: () => void;
  /** 从环境「去修复」进入时直接打开的线路。 */
  initialRouteId: string | null;
  onShowNode: (id: string) => void;
  /** 绑定之后刷新环境列表（环境行的网络列随之变化）。 */
  onProfilesChanged: () => void;
}) {
  const { t, say, resolved } = useI18n();
  const { ask, dialog } = useAsk();
  const dir = useRouteDirectory();
  const facts = useLocalFacts();
  const [inspectedId, setInspectedId] = useState<string | null>(initialRouteId);
  const [editing, setEditing] = useState<RouteSummary | null | undefined>(undefined);
  const [binding, setBinding] = useState<RouteSummary | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const bodySize = useElementSize(bodyRef);
  const windowWidth = useWindowWidth();

  // 进入页签时重读目录：别处（环境页、另一个窗口）可能刚改过。
  useEffect(() => {
    void refreshRoutes();
  }, []);

  const enabled = dir.support === "on";
  const [toggling, setToggling] = useState(false);
  const toggle = async () => {
    if (enabled) {
      const confirm = await ask({ title: t("pxa.disable"), detail: t("err.routeExperimentOff"), confirmLabel: t("pxa.disable"), danger: true });
      if (confirm === null) {
        return;
      }
    }
    setToggling(true);
    setNote(null);
    try {
      await routesApi.setEnabled("local", !enabled);
      await refreshRoutes(true);
    } catch (e) {
      setNote(say(e));
    } finally {
      setToggling(false);
    }
  };
  const routes = dir.routes ?? [];
  const inspected = inspectedId ? routes.find((r) => r.id === inspectedId) ?? null : null;
  // 从环境进入但线路已不在列表里：说明原因，而不是静默打开空白。
  const missingIntent = initialRouteId !== null && dir.routes !== null && !routes.some((r) => r.id === initialRouteId);

  const remove = async (r: RouteSummary) => {
    const go = await ask({ title: t("route.deleteTitle", { name: r.name }), detail: t("route.deleteDetail"), confirmLabel: t("ui.delete"), danger: true });
    if (go === null) {
      return;
    }
    try {
      await routesApi.remove("local", r.id);
      forgetRouteReport(r.id);
      setInspectedId(null);
      setNote(t("route.deleted", { name: r.name }));
    } catch (e) {
      setNote(say(e));
    }
    await refreshRoutes();
  };

  const checkOne = async (r: RouteSummary) => {
    try {
      await runRouteCheck(r.id, r.head_revision);
    } catch (e) {
      setNote(`${r.name}：${say(e)}`);
    }
  };

  if (origin !== "local") {
    return (
      <>
        {tabs}
        <div className="pad">
          <p className="notice">
            {t("route.teamOnly")}{" "}
            <button type="button" className="linky" onClick={onLocal}>{t("route.toLocal")}</button>
          </p>
        </div>
      </>
    );
  }

  return (
    <>
      {tabs}
      <div className="toolbar pxaScopeBar">
        <span className="muted small">{t("pxa.scope")}</span>
        <strong className="small">{t("ws.sourceLocal")}</strong>
        <span className="muted small">{t("route.localOnly")}</span>
        <div className="spacer" />
        {dir.caps?.can_toggle && (
          <label className="small">
            <input type="checkbox" role="switch" checked={enabled} disabled={toggling} onChange={() => void toggle()} /> {t("route.toggle")}
          </label>
        )}
        {enabled && (
          <button className="primary" onClick={() => setEditing(null)}>
            {t("route.new")}
          </button>
        )}
        <IconButton icon="refresh" label={t("bar.refresh")} onClick={() => { void refreshRoutes(); void facts.load(); }} />
      </div>
      {dir.support === "off" && <div className="notice warnBar" role="status">{dir.caps?.can_toggle ? t("err.routeExperimentOff") : t("route.offBanner", { env: dir.caps?.experiment_env ?? "XIUMBROWSER_EXPERIMENT_ROUTES" })}</div>}
      {dir.support === "unsupported" && <div className="notice warnBar" role="status">{t("err.routesUnsupported")}</div>}
      {dir.error !== null && dir.error !== undefined && <div className="notice warnBar">{say(dir.error)}</div>}
      {missingIntent && <div className="notice warnBar">{t("row.routeMissing")}</div>}
      {note && (
        <div className="notice" role="status">
          {note}{" "}
          <button className="linky" onClick={() => setNote(null)}>{t("ui.close")}</button>
        </div>
      )}

      <div className="viewBody" ref={bodyRef}>
        <div className="tableWrap">
          {dir.routes === null ? (
            <div className="pad">
              <p className="muted">{t("pxa.loading")}</p>
            </div>
          ) : routes.length === 0 ? (
            <div className="pad">
              <p className="empty">{t("route.empty")}</p>
            </div>
          ) : (
            <table className="grid pxaGrid routeGrid">
              <thead>
                <tr>
                  <th>{t("route.name")}</th>
                  <th>{t("route.order")}</th>
                  <th>{t("route.verification")}</th>
                  <th>{t("pxa.usage")}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {routes.map((r) => {
                  const head = headRevision(r);
                  const active = activeRevision(r);
                  const shown = active ?? head;
                  const badge = routeBadge(r);
                  const missing = missingHop(head) ?? missingHop(active);
                  const running = dir.running[r.id];
                  return (
                    <tr key={r.id} data-route={r.id} className={inspectedId === r.id ? "inspected" : undefined}>
                      <td>
                        <button type="button" className="linky pxaName ellipsis" onClick={() => setInspectedId((id) => (id === r.id ? null : r.id))} title={t("pxa.openInspector")}>
                          <bdi>{r.name}</bdi>
                        </button>
                        <div className="muted small">{t("route.twoHops")}</div>
                      </td>
                      <td>
                        <div className="ellipsis">
                          <bdi>{shown?.entry && !shown.entry.deleted ? shown.entry.name : t("route.entryMissing")}</bdi>
                          {" → "}
                          <bdi>{shown?.exit && !shown.exit.deleted ? shown.exit.name : t("route.exitMissing")}</bdi>
                        </div>
                        {missing && <div className="warn small">{t("err.routeNodeMissing")}</div>}
                      </td>
                      <td>
                        <div className="pxaCheck">
                          <span className={`pxaBadge ${ROUTE_BADGE_CLASS[badge]}`}>{running ? t("route.checking") : t(ROUTE_BADGE_LABEL[badge])}</span>
                          <span className="muted small">
                            {active?.checked_at
                              ? t("route.verifiedAt", { time: fmtTime(active.checked_at, resolved) })
                              : head?.checked_at
                                ? t("route.checkedAt", { time: fmtTime(head.checked_at, resolved) })
                                : t("route.neverVerified")}
                          </span>
                          {r.pending_revision && r.active_revision !== null && <span className="small warn">{t("route.hasPending", { rev: r.head_revision })}</span>}
                        </div>
                      </td>
                      <td className="small">
                        {r.profiles.bound === 0 ? <span className="muted">{t("route.usageNone")}</span> : r.profiles.running > 0 ? t("route.usageSome", { n: r.profiles.bound, running: r.profiles.running }) : t("route.usageIdle", { n: r.profiles.bound })}
                        {r.profiles.trashed > 0 && <span className="muted"> · {t("pxa.trashed", { n: r.profiles.trashed })}</span>}
                      </td>
                      <td className="actions">
                        <div>
                          {enabled && (
                            <IconButton icon="probe" label={running ? t("route.checking") : t("route.checkAll")} disabled={!!running || !!missing} onClick={() => void checkOne(r)} />
                          )}
                          {enabled && <IconButton icon="pencil" label={t("row.edit")} onClick={() => setEditing(r)} />}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
        {inspected && (
          <RouteInspector
            route={inspected}
            placement={inspectorPlacement(bodySize.width, windowWidth)}
            profiles={facts.profiles}
            onClose={() => setInspectedId(null)}
            onEdit={() => setEditing(inspected)}
            onBind={() => setBinding(inspected)}
            onDelete={() => void remove(inspected)}
            onShowNode={onShowNode}
          />
        )}
      </div>

      {/* 对话框层：叠在覆盖式检查器之上（与节点页签一致）。 */}
      <div className="pxaLayer">
        {editing !== undefined && (
          <RouteEditor
            route={editing}
            nodes={facts.nodes}
            unreadable={facts.unreadable}
            onClose={() => setEditing(undefined)}
            onShowNode={(id) => {
              setEditing(undefined);
              onShowNode(id);
            }}
          />
        )}
        {binding && (
          <RouteBindDialog
            route={binding}
            profiles={facts.profiles}
            onClose={() => setBinding(null)}
            onDone={() => {
              void facts.load();
              void refreshRoutes();
              onProfilesChanged();
            }}
          />
        )}
        {dialog}
      </div>
    </>
  );
}
