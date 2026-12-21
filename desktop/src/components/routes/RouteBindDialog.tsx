// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useId, useMemo, useRef, useState } from "react";
import { routesApi, type Profile, type RouteSummary } from "../../api";
import { useI18n } from "../../i18n";
import { useInitialFocus, useOverlayLayer } from "../../workspace/overlay";
import { activeRevision, bindBlock, profileRouteId } from "../../routes/routeModel";
import { useRouteDirectory } from "../../routes/routeStore";
import { Scrim } from "../Scrim";

/** 把本机环境绑定到一条线路（docs/27b §3.2 第 3 条：首次绑定要求当前版本通过验证）。
 *
 *  逐个调用 `bind_profile_network`，后端按启动同一套规则复核（开关、启动版本、节点代次），
 *  失败的逐个列出原因、成功的照常生效。运行中的会话保持启动时的网络，下次启动才走线路。
 *  只列本机环境：线路只在本机，团队环境不支持线路。 */
export function RouteBindDialog({
  route,
  profiles,
  onClose,
  onDone,
}: {
  route: RouteSummary;
  profiles: Profile[];
  onClose: () => void;
  /** 写入结束（无论成败）：刷新环境与线路。 */
  onDone: () => void;
}) {
  const { t, say } = useI18n();
  const dir = useRouteDirectory();
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ n: number; failed: string[] } | null>(null);
  useOverlayLayer(true, onClose, { modal: true, element: () => ref.current });
  useInitialFocus(true, ref);

  const routes = dir.routes ?? [];
  const block = bindBlock(route, dir.support);
  const active = activeRevision(route);
  const local = useMemo(() => profiles.filter((p) => p.origin === "local"), [profiles]);
  const shown = local.filter((p) => !query.trim() || p.name.toLowerCase().includes(query.trim().toLowerCase()));

  /** 环境此刻的网络（只写别名与类型）。 */
  const networkOf = (p: Profile) => {
    const rid = profileRouteId(p);
    if (rid !== null) {
      const r = routes.find((x) => x.id === rid);
      return r ? t("route.netRoute", { name: r.name }) : t("row.routeMissing");
    }
    if (p.network?.kind === "direct" || (!p.proxy && p.allow_no_proxy)) {
      return t("row.noProxyAllowed");
    }
    if (p.proxy) {
      return p.proxy.name || p.proxy.kind;
    }
    return t("row.noProxy");
  };

  const toggle = (id: string, on: boolean) => {
    setChosen((prev) => {
      const next = new Set(prev);
      if (on) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  };

  const bind = async () => {
    setBusy(true);
    const failed: string[] = [];
    let n = 0;
    for (const p of local.filter((x) => chosen.has(x.id))) {
      try {
        await routesApi.bindProfile("local", p.id, { kind: "route", route_id: route.id });
        n++;
      } catch (e) {
        failed.push(`${p.name}（${say(e)}）`);
      }
    }
    setBusy(false);
    setChosen(new Set());
    setResult({ n, failed });
    onDone();
  };

  return (
    <Scrim className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} className="modal" style={{ height: "auto", maxHeight: "88vh", width: 500 }} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="modalHead">
          <h2 id={titleId}>{t("route.bindTitle", { name: route.name })}</h2>
        </div>
        <div className="form" style={{ paddingTop: "var(--s-4)", overflowY: "auto" }}>
          {block ? (
            <p className="error small" role="alert">{t(block)}</p>
          ) : (
            <p className="hint">
              {t("route.bindHint", { rev: active?.revision ?? "?", entry: active?.entry?.name ?? "?", exit: active?.exit?.name ?? "?" })}
            </p>
          )}
          <input className="search" type="search" placeholder={t("bar.search")} aria-label={t("bar.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
          <fieldset className="pxaChoices routeBindList">
            {shown.length === 0 && <p className="muted small">{t("pg.noMatch")}</p>}
            {shown.map((p) => {
              const already = p.network?.kind === "route" && p.network.route_id === route.id;
              return (
                <label key={p.id} className="pxaChoice">
                  <input type="checkbox" disabled={already || !!block || busy} checked={already || chosen.has(p.id)} onChange={(e) => toggle(p.id, e.target.checked)} />
                  <bdi className="ellipsis">{p.name}</bdi>
                  <span className="muted small ellipsis">
                    {already ? t("route.alreadyBound") : networkOf(p)}
                    {p.running && ` · ${t("row.openHere")}`}
                  </span>
                </label>
              );
            })}
          </fieldset>
          {[...chosen].some((id) => local.find((p) => p.id === id)?.running) && <p className="muted small">{t("route.bindRunning")}</p>}
          {result && (
            <p className={`small ${result.failed.length > 0 ? "warn" : "ok"}`} role="status">
              {result.failed.length > 0 ? t("route.boundSome", { n: result.n, list: result.failed.join("；") }) : t("route.bound", { n: result.n })}
            </p>
          )}
        </div>
        <div className="modalFoot">
          <div className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            {t("ui.close")}
          </button>
          <button type="button" className="primary" disabled={busy || !!block || chosen.size === 0} onClick={() => void bind()}>
            {t("route.bindN", { n: chosen.size })}
          </button>
        </div>
      </div>
    </Scrim>
  );
}
