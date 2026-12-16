// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { languageNames, useI18n, type Key, type Resolved } from "../../i18n";
import { flag } from "../../flag";
import { hiddenCount, type CheckState, type CheckView, type RefSummary } from "../../proxyAssets";

/** 六种检测状态的文案键（列表徽标、筛选、检查器共用）。 */
export const CHECK_STATE_LABEL: Record<CheckState, Key> = {
  ok: "pxa.stOk",
  failed: "pxa.stFailed",
  checking: "pxa.stChecking",
  unchecked: "pxa.stUnchecked",
  expired: "pxa.stExpired",
  unreadable: "pxa.stUnreadable",
};

const STATE_CLASS: Record<CheckState, string> = {
  ok: "ok",
  failed: "error",
  checking: "muted",
  unchecked: "muted",
  expired: "warn",
  unreadable: "warn",
};

/** 时间：今天只写时分，其余写月日时分。 */
export function fmtTime(iso: string, language: Resolved): string {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return d.toLocaleString(languageNames[language].tag, sameDay
    ? { hour: "2-digit", minute: "2-digit" }
    : { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** 「最近检测」单元格：第一行状态徽标，第二行「上次」已确认的结果（缺时间写「时间未知」），
 *  有本次运行时第三行写「本次」。两个字段分开，避免把旧结果当作刚测的。 */
export function CheckCell({ view }: { view: CheckView }) {
  const { t, resolved } = useI18n();
  const last = view.last;
  return (
    <div className="pxaCheck" data-state={view.state}>
      <span className={`pxaBadge ${STATE_CLASS[view.state]}`}>{t(CHECK_STATE_LABEL[view.state])}</span>
      <div className="muted small">
        {last ? (
          <>
            {t("pxa.lastLabel")}{" "}
            {last.country && (
              <>
                <span className="flag">{flag(last.country)}</span> {last.country}
              </>
            )}
            {last.ip && <> · <span className="mono ltr">{last.ip}</span></>}
            {" · "}
            {last.timeKnown && last.at ? fmtTime(last.at, resolved) : t("pxa.timeUnknown")}
          </>
        ) : (
          t("pxa.neverConfirmed")
        )}
      </div>
      {view.run !== "idle" && (
        <div className="small">
          {t("pxa.runLabel")}{" "}
          {view.run === "checking" && <span className="muted">{t("pxa.stChecking")}</span>}
          {view.run === "ok" && <span className="ok">{t("pxa.stOk")}{view.runMs !== undefined && ` · ${view.runMs} ms`}</span>}
          {view.run === "failed" && <span className="error" title={view.runError}>{t("pxa.stFailed")}</span>}
        </div>
      )}
    </div>
  );
}

/** 「使用情况」单元格：引用数与口径；缺失、无权查看、确认为零分开写。 */
export function RefsCell({ refs }: { refs: RefSummary | undefined }) {
  const { t } = useI18n();
  if (!refs || refs.kind === "missing") {
    return <span className="warn small" data-refs="missing">{t("pxa.refsMissing")}</span>;
  }
  if (refs.kind === "zero") {
    return <span className="muted small" data-refs="zero">{t("pxa.refsZero")}</span>;
  }
  if (refs.kind === "noAccess") {
    return (
      <span className="small" data-refs="noAccess">
        {refs.count === null ? t("pxa.refsDenied") : t("pxa.refsNoAccess", { n: refs.count })}
      </span>
    );
  }
  const hidden = hiddenCount(refs);
  return (
    <span className="small" data-refs="some">
      {t("px.usedByN", { n: refs.count ?? 0 })}
      {hidden > 0 && <span className="muted"> · {t("pxa.visibleOf", { n: refs.visible.length })}</span>}
      {(refs.running ?? 0) > 0 && <span className="muted"> · {t("pxa.running", { n: refs.running ?? 0 })}</span>}
      {(refs.trashed ?? 0) > 0 && <span className="muted"> · {t("pxa.trashed", { n: refs.trashed ?? 0 })}</span>}
    </span>
  );
}
