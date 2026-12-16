// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useI18n } from "../../i18n";
import { checkScopes, type CheckScope, type CheckState, type ProxyOrigin } from "../../proxyAssets";
import { IconButton } from "../Icon";
import { Select } from "../Select";
import { CHECK_STATE_LABEL } from "./ProxyCells";

export type RefFilter = "" | "inUse" | "unused" | "unknown" | "disabled";
const STATES: CheckState[] = ["ok", "failed", "checking", "unchecked", "expired", "unreadable"];

/** 代理页顶部（docs/27b §2 R6）：来源（本机模式只有本机；登录团队后可切换，始终写明范围）、
 *  添加 / 粘贴 / 订阅导入 / 新建分组、搜索与筛选、按范围批量检测（按钮带数量）。 */
export function ProxyToolbar({
  origin,
  canSwitch,
  onOrigin,
  total,
  shown,
  checking,
  canCheck,
  query,
  onQuery,
  stateFilter,
  onStateFilter,
  refFilter,
  onRefFilter,
  allCollapsed,
  onCollapseAll,
  onNew,
  onPaste,
  onImport,
  onNewGroup,
  onCheck,
  onRefresh,
}: {
  origin: ProxyOrigin;
  canSwitch: boolean;
  onOrigin: (o: ProxyOrigin) => void;
  total: number;
  shown: number;
  checking: { done: number; total: number } | null;
  canCheck: boolean;
  query: string;
  onQuery: (q: string) => void;
  stateFilter: CheckState | "";
  onStateFilter: (s: CheckState | "") => void;
  refFilter: RefFilter;
  onRefFilter: (f: RefFilter) => void;
  allCollapsed: boolean;
  onCollapseAll: () => void;
  onNew: () => void;
  onPaste: () => void;
  onImport: () => void;
  onNewGroup: () => void;
  onCheck: (scope: CheckScope) => void;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  // 「检测已选」在勾选栏里；这里只放当前筛选结果与全部。
  const scopes = checkScopes(total, shown, 0);
  return (
    <>
      <div className="toolbar pxaScopeBar">
        <span className="muted small">{t("pxa.scope")}</span>
        {canSwitch ? (
          <div className="segmented" role="group" aria-label={t("pxa.scope")}>
            {(["local", "team"] as const).map((o) => (
              <button key={o} type="button" aria-pressed={origin === o} data-origin={o} onClick={() => onOrigin(o)}>
                {o === "local" ? t("ws.sourceLocal") : t("ws.sourceTeam")}
              </button>
            ))}
          </div>
        ) : (
          <strong className="small">{t("ws.sourceLocal")}</strong>
        )}
        <span className="muted small">{origin === "local" ? t("pxa.scopeMachine") : t("pxa.scopeOrg")}</span>
        <div className="spacer" />
        <button className="primary" onClick={onNew}>
          {t("px.newOne")}
        </button>
        <button onClick={onPaste}>{t("pp.paste")}</button>
        <button onClick={onImport}>{t("mh.importButton")}</button>
        <button className="ghost" onClick={onNewGroup}>{t("pxa.newGroup")}</button>
      </div>
      <div className="toolbar">
        <input className="search" type="search" placeholder={t("pg.search")} value={query} onChange={(e) => onQuery(e.target.value)} />
        <Select value={stateFilter} aria-label={t("pxa.filterState")} onChange={(e) => onStateFilter(e.target.value as CheckState | "")}>
          <option value="">{t("pxa.filterState")}</option>
          {STATES.map((s) => (
            <option key={s} value={s}>{t(CHECK_STATE_LABEL[s])}</option>
          ))}
        </Select>
        <Select value={refFilter} aria-label={t("pxa.filterRefs")} onChange={(e) => onRefFilter(e.target.value as RefFilter)}>
          <option value="">{t("pxa.filterRefs")}</option>
          <option value="inUse">{t("pxa.fInUse")}</option>
          <option value="unused">{t("pxa.refsZero")}</option>
          <option value="unknown">{t("pxa.fUnknown")}</option>
          <option value="disabled">{t("pxa.disabled")}</option>
        </Select>
        <div className="spacer" />
        {canCheck && checking && <span className="muted small" role="status">{t("px.checkingN", { done: checking.done, total: checking.total })}</span>}
        {canCheck && scopes.map((x) => (
          <button key={x.scope} className="ghost" data-scope={x.scope} disabled={checking !== null} onClick={() => onCheck(x.scope)}>
            {x.scope === "filtered" ? t("pxa.checkFiltered", { n: x.n }) : t("px.checkAll", { n: x.n })}
          </button>
        ))}
        {total > 0 && (
          <button className="ghost" onClick={onCollapseAll}>
            {allCollapsed ? t("pg.expandAll") : t("pg.collapseAll")}
          </button>
        )}
        <IconButton icon="refresh" label={t("bar.refresh")} onClick={onRefresh} />
      </div>
    </>
  );
}
