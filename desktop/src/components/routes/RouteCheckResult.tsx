// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import type { RouteCheckReport, RouteFailureCode, RouteStageName } from "../../api";
import { useI18n, type Key } from "../../i18n";
import { flag } from "../../flag";
import { checkHeadline, stageRows } from "../../routes/routeModel";
import { fmtTime } from "../proxies/ProxyCells";

/** 阶段名称的文案键。 */
export const STAGE_LABEL: Record<RouteStageName, Key> = {
  entry_connect: "route.stage.entry_connect",
  entry_tls: "route.stage.entry_tls",
  entry_tunnel: "route.stage.entry_tunnel",
  exit_tls: "route.stage.exit_tls",
  exit_tunnel: "route.stage.exit_tunnel",
  verify: "route.stage.verify",
};

/** 失败代码的文案键（带 {name}：归因到的节点别名）。 */
export function codeKey(code: RouteFailureCode): Key {
  return `route.code.${code}` as Key;
}

/** 整线检测的分段结果（docs/27b §3.2 线框「检测结果」）：结论只写确实可归因的一端，
 *  各阶段写实际结果与分段耗时，失败之后的阶段写「未执行」；节点都通过而最终验证没完成时
 *  是「验证未完成」。只用节点别名，不显示地址与凭据。 */
export function RouteCheckResult({
  report,
  entryName,
  exitName,
  onFixNode,
}: {
  report: RouteCheckReport;
  entryName: string;
  exitName: string;
  /** 「编辑节点」：失败归因到某个节点时给出入口。 */
  onFixNode?: (side: "entry" | "exit") => void;
}) {
  const { t, resolved } = useI18n();
  const head = checkHeadline(report);
  const rows = stageRows(report);
  const nameOf = (side: "entry" | "exit" | "checker" | null) => (side === "entry" ? entryName : side === "exit" ? exitName : t("route.checker"));
  const fault = head.code ? t(codeKey(head.code), { name: nameOf(head.side) }) : "";
  return (
    <div className="routeResult" data-outcome={report.outcome}>
      <p className={`small routeHeadline ${head.outcome === "passed" ? "ok" : head.outcome === "incomplete" ? "warn" : "error"}`} role="status">
        {head.outcome === "passed" && (
          <>
            {t("route.resultPassed", { ms: report.total_ms })}
            {report.exit?.country && <> · <span className="flag">{flag(report.exit.country)}</span> {report.exit.country}</>}
            {report.exit?.ip && <> · <span className="mono ltr">{report.exit.ip}</span></>}
          </>
        )}
        {head.outcome === "failed" && t("route.resultFailed", { step: head.step ?? "?", fault })}
        {head.outcome === "incomplete" && t("route.resultIncomplete", { fault })}
        {onFixNode && (head.side === "entry" || head.side === "exit") && (
          <>
            {" "}
            <button type="button" className="linky" onClick={() => onFixNode(head.side as "entry" | "exit")}>
              {t("route.fixNode")}
            </button>
          </>
        )}
      </p>
      <ol className="routeStages">
        {rows.map((r) => (
          <li key={r.stage} data-status={r.status}>
            <span className="routeStageName">{t(STAGE_LABEL[r.stage])}</span>
            <span className={`small ${r.status === "ok" ? "ok" : r.status === "failed" ? "error" : r.status === "incomplete" ? "warn" : "muted"}`}>
              {r.status === "ok" && (r.ms !== null ? t("route.stageOk", { ms: r.ms }) : t("route.stageOkNoTime"))}
              {r.status === "failed" && (r.code ? t(codeKey(r.code), { name: r.stage.startsWith("entry") ? entryName : exitName }) : t("pxa.stFailed"))}
              {r.status === "incomplete" && t("route.stageIncomplete")}
              {r.status === "not_run" && t("route.stageNotRun")}
              {(r.status === "failed" || r.status === "incomplete") && r.ms !== null && ` · ${r.ms} ms`}
            </span>
          </li>
        ))}
      </ol>
      <p className="muted small">
        {t("route.resultMeta", { rev: report.revision, time: fmtTime(report.checked_at, resolved) })}
        {" · "}
        {t("route.timingNote")}
      </p>
      {report.state === "unverified" && <p className="warn small">{t("route.resultVoid")}</p>}
    </div>
  );
}
