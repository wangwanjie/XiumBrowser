// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useId, useRef, type ReactNode } from "react";
import { useI18n } from "../../i18n";
import type { Profile } from "../../api";
import { flag } from "../../flag";
import { profileState, reasonText, type ActionContext } from "../../profileActions";
import { proxyExit, type ProxyAction } from "../../proxyAction";
import { isSuggested } from "../../status";
import { useWhenStyle, when } from "../../when";
import { useInitialFocus, useOverlayLayer } from "../../workspace/overlay";
import type { InspectorPlacement } from "../../workspace/layout";
import { Icon } from "../Icon";
import { profileRouteId } from "../../routes/routeModel";
import { RouteNetwork } from "../routes/RouteNetwork";

/** 只读检查器（docs/27a §1「检查器」）：点击名称或在名称上按 Enter 打开。
 *
 *  表格还能保留 ≥760 时并排（宽 352，非模态，可继续在列表里换行查看）；
 *  否则覆盖在右侧（宽 min(400, 92vw)），遮罩与焦点按弹层处理。两种形态都可 Esc 关闭，
 *  关闭后焦点回到触发它的行名。编辑仍走原有编辑器（单独一层）。 */
export function Inspector({
  profile: p,
  placement,
  ctx,
  proxyAction,
  onClose,
  onOpen,
  onStop,
  onEdit,
  onNetwork,
  onCheckProxy,
  onShowProxy,
}: {
  profile: Profile;
  placement: InspectorPlacement;
  ctx: ActionContext;
  proxyAction?: ProxyAction;
  onClose: () => void;
  onOpen: (p: Profile) => void;
  onStop: (p: Profile) => void;
  onEdit?: (p: Profile) => void;
  onNetwork?: (p: Profile) => void;
  onCheckProxy?: (p: Profile) => void;
  /** 在代理页查看这个环境的代理：代理页继承环境的来源（docs/27b §2 R6）。 */
  onShowProxy?: (p: Profile) => void;
}) {
  const { t, resolved } = useI18n();
  const [whenStyle] = useWhenStyle();

  const state = profileState(p, ctx);
  const why = reasonText(t, p, state);
  const exit = proxyExit(proxyAction, { country: p.proxy?.country, ip: p.proxy?.last_ip });
  const source = p.origin === "local" ? t("ws.sourceLocal") : p.origin === "team" ? t("ws.sourceTeam") : t("nav.sharedWithMe");
  const canEdit = p.permissions.includes("edit_profile");

  const presence =
    state.presence === "openHere"
      ? t("row.openHere")
      : state.presence === "elsewhere" && p.lock
        ? t("row.inUse", { who: p.lock.user_email, machine: p.lock.machine_name })
        : state.presence === "pending"
          ? t(state.pending === "stop" ? "row.closing" : "row.opening")
          : state.presence === "verifying"
            ? t("row.verifying")
            : state.presence === "needsFix"
              ? t("row.needsFix")
              : t("row.idle");

  return (
    <InspectorFrame
      placement={placement}
      title={<bdi>{p.name}</bdi>}
      onClose={onClose}
      actions={onEdit && canEdit && (
        <button type="button" className="ghost" disabled={!state.allowed.edit} onClick={() => onEdit(p)}>
          <Icon name="pencil" size={14} />
          <span>{t("row.edit")}</span>
        </button>
      )}
    >
      <div className="inspectorBody">
        <p className="muted small inspectorWhere">
          {source} / <bdi>{p.project_name ?? t("col.noProject")}</bdi>
        </p>
        <div className="inspectorState">
          <span className={`state ${state.presence === "openHere" ? "mineLock" : state.presence === "available" || state.presence === "pending" ? "free" : "lock"}`}>{presence}</span>
          {state.primary === "open" && (
            <button type="button" className="primary" onClick={() => onOpen(p)}>
              {t("row.open")}
            </button>
          )}
          {state.primary === "close" && (
            <button type="button" onClick={() => onStop(p)}>
              {t("row.close")}
            </button>
          )}
        </div>
        {why && <p className="hint">{why}</p>}

        <dl className="kv inspectorKv">
          <dt>{t("ws.network")}</dt>
          <dd>
            {profileRouteId(p) !== null ? (
              <>
                <RouteNetwork p={p} detail />
                {onShowProxy && (
                  <div className="inspectorActions">
                    <button type="button" className="ghost" onClick={() => onShowProxy(p)}>
                      {t("route.showRoute")}
                    </button>
                  </div>
                )}
              </>
            ) : p.proxy ? (
              <>
                <div className="ellipsis">{p.proxy.name || p.proxy.display}</div>
                <div className="muted small">
                  {exit?.country && (
                    <>
                      <span className="flag">{flag(exit.country)}</span> {exit.country}
                      {exit.ip && " · "}
                    </>
                  )}
                  {exit?.ip ? <span className="mono">{exit.ip}</span> : !exit?.country && t("row.proxyUnchecked")}
                </div>
                <div className="inspectorActions">
                  {onCheckProxy && (
                    <button type="button" className="ghost" disabled={proxyAction?.status === "pending"} onClick={() => onCheckProxy(p)}>
                      {proxyAction?.status === "pending" ? t("px.checking") : t("px.check")}
                    </button>
                  )}
                  {onNetwork && (
                    <button type="button" className="ghost" onClick={() => onNetwork(p)}>
                      {t("net.current")}
                    </button>
                  )}
                  {onShowProxy && (p.origin === "local" || p.origin === "team") && (
                    <button type="button" className="ghost" onClick={() => onShowProxy(p)}>
                      {t("pxa.showInProxies")}
                    </button>
                  )}
                </div>
              </>
            ) : (
              <span className="warn">
                {p.proxy_problem === "missing" ? t("row.proxyMissing") : p.allow_no_proxy ? t("row.noProxyAllowed") : t("row.noProxy")}
              </span>
            )}
          </dd>
          <dt>{t("ws.device")}</dt>
          <dd>
            <span className="mono">{p.persona_id}</span>
            {p.timezone && <div className="muted small ltr">{p.timezone}</div>}
          </dd>
          {p.tags.length > 0 && (
            <>
              <dt>{t("pd.tags")}</dt>
              <dd className="tags">
                {p.tags.map((x) => (
                  <span key={x}>{x}</span>
                ))}
              </dd>
            </>
          )}
          {p.status && (
            <>
              <dt>{t("col.status")}</dt>
              <dd>{isSuggested(p.status) ? t(`status.${p.status.trim().toLowerCase()}` as never) : p.status}</dd>
            </>
          )}
          <dt>{t("col.lastOpened")}</dt>
          <dd>{p.last_opened_at ? when(p.last_opened_at, whenStyle, resolved).text : t("row.never")}</dd>
        </dl>
      </div>
    </InspectorFrame>
  );
}

/** 检查器外框（R3 规则）：表格还能保留 ≥760 时并排（宽 352，非模态），否则覆盖在右侧
 *  （宽 min(400, 92vw)，遮罩与焦点按弹层处理）。Esc 关闭，关闭后焦点回到触发项。
 *  环境检查器与代理检查器共用。 */
export function InspectorFrame({
  placement,
  title,
  actions,
  onClose,
  children,
  className = "",
}: {
  placement: InspectorPlacement;
  title: ReactNode;
  actions?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  className?: string;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLElement>(null);
  const titleId = useId();
  const overlay = placement.mode === "overlay";
  useOverlayLayer(true, onClose, { modal: overlay, element: () => ref.current });
  // 覆盖形态：焦点移入面板；并排形态保持在列表里，便于继续用方向键换行查看。
  useInitialFocus(overlay, ref, ".inspectorClose");
  const panel = (
    <aside
      ref={ref}
      className={`inspector ${placement.mode} ${className}`.trim()}
      style={{ width: placement.width }}
      role={overlay ? "dialog" : "complementary"}
      aria-modal={overlay ? true : undefined}
      aria-labelledby={titleId}
    >
      <header className="inspectorHead">
        <h2 id={titleId} className="ellipsis">
          {title}
        </h2>
        {actions}
        <button type="button" className="iconBtn inspectorClose" onClick={onClose} aria-label={t("ws.closePanel")} title={t("ws.closePanel")}>
          <Icon name="close" size={16} />
        </button>
      </header>
      {children}
    </aside>
  );
  if (!overlay) {
    return panel;
  }
  return (
    <div className="inspectorScrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      {panel}
    </div>
  );
}
