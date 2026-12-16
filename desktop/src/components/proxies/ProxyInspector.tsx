// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useRef, useState } from "react";
import { api, type Diagnosis, type LocalProxy } from "../../api";
import { useI18n } from "../../i18n";
import { redactDiagnosis } from "../../proxyDiagnostics";
import { redactText, secretsOf } from "../../redact";
import { groupName } from "../../proxyGroups";
import { hiddenCount, type CheckView, type ProxyOrigin, type RefSummary } from "../../proxyAssets";
import type { CheckRecord } from "../../hooks/useProxyActions";
import type { InspectorPlacement } from "../../workspace/layout";
import { InspectorFrame } from "../workspace/Inspector";
import { DiagnosisSteps } from "../NetworkReport";
import { Icon } from "../Icon";
import { CheckCell, RefsCell, fmtTime } from "./ProxyCells";
import { NodeRoutes } from "../routes/NodeRoutes";

/** 代理检查器（docs/27b §2 R6「检查器」）：沿用 R3 检查器的并排 / 覆盖规则。
 *
 *  上部：别名、协议、来源、是否可修改；下部依次为最近检测、引用环境（与线路）、变更影响、
 *  本次会话的检测记录。历史只读；只有点「重新诊断」才访问检测服务，并事先说明由谁检测、
 *  检测服务能看到什么。诊断结果复用 NetworkReport 的步骤、耗时、错误码与修复提示（已脱敏）。 */
export function ProxyInspector({
  proxy: p,
  origin,
  placement,
  view,
  refs,
  sameExit,
  history,
  locked,
  canCheck,
  onClose,
  onCheck,
  onEdit,
  onDelete,
  onToggleDisabled,
  onDiagnosed,
}: {
  proxy: LocalProxy;
  origin: ProxyOrigin;
  placement: InspectorPlacement;
  view: CheckView;
  refs: RefSummary | undefined;
  sameExit: { nodes: number; profiles: number | null } | null;
  history: CheckRecord[];
  /** 不能修改的原因；null 为可以修改。 */
  locked: string | null;
  canCheck: boolean;
  onClose: () => void;
  onCheck: () => void;
  onEdit: () => void;
  onDelete: () => void;
  /** 停用 / 恢复启用；团队节点暂不支持时为 undefined。 */
  onToggleDisabled?: () => void;
  onDiagnosed: (rec: { ok: boolean; ip?: string | null; country?: string | null; error?: string }) => void;
}) {
  const { t, say, resolved } = useI18n();
  const [report, setReport] = useState<Diagnosis | null>(null);
  const [diagError, setDiagError] = useState<string | null>(null);
  const [diagnosing, setDiagnosing] = useState(false);
  const [diagAt, setDiagAt] = useState<number | null>(null);
  // 换了节点：上一个节点的诊断结果不再显示；迟到的诊断结果也丢弃。
  const gen = useRef(0);
  useEffect(() => {
    gen.current += 1;
    setReport(null);
    setDiagError(null);
    setDiagnosing(false);
    setDiagAt(null);
  }, [p.id, origin]);

  const secrets = secretsOf({ password: p.password, rotateUrl: p.rotate_url, checkerUrl: p.checker_url });
  const diagnose = async () => {
    const mine = ++gen.current;
    setDiagnosing(true);
    setDiagError(null);
    setReport(null);
    try {
      // 已保存节点：来源与 ID 显式给出（docs/27b §1.2），凭据由本机按来源读取。
      const r = redactDiagnosis(await api.diagnoseProxy({ intent: "saved", origin, id: p.id }, p.checker_url), secrets);
      if (mine !== gen.current) {
        return;
      }
      setReport(r);
      setDiagAt(Date.now());
      const failed = r.steps.find((s) => !s.ok);
      onDiagnosed({ ok: r.ok, ip: r.exit.ip, country: r.exit.country, error: failed ? t(`net.step.${failed.step}` as never) : undefined });
    } catch (e) {
      if (mine !== gen.current) {
        return;
      }
      const why = redactText(say(e), secrets);
      setDiagError(why);
      onDiagnosed({ ok: false, error: why });
    } finally {
      if (mine === gen.current) {
        setDiagnosing(false);
      }
    }
  };

  // 诊断结论：只写确实可归因的环节；节点已连通而检测服务没回应时是「验证未完成」。
  const failed = report?.steps.find((s) => !s.ok);
  const verdict = !report
    ? null
    : report.ok
      ? { cls: "ok", text: t("pxa.diagOk") }
      : failed?.code === "checker_failed"
        ? { cls: "warn", text: t("pxa.diagUnverified") }
        : { cls: "error", text: t("pxa.diagFailed", { name: p.name, step: failed ? t(`net.step.${failed.step}` as never) : "?" }) };

  const group = groupName(p);
  const count = refs?.count ?? null;
  return (
    <InspectorFrame
      placement={placement}
      className="proxyInspector"
      title={<bdi>{p.name}</bdi>}
      onClose={onClose}
      actions={locked === null && (
        <button type="button" className="ghost" onClick={onEdit}>
          <Icon name="pencil" size={14} />
          <span>{t("row.edit")}</span>
        </button>
      )}
    >
      <div className="inspectorBody">
        <dl className="kv inspectorKv">
          <dt>{t("px.type")}</dt>
          <dd>{p.kind}</dd>
          <dt>{t("px.address")}</dt>
          <dd className="mono ltr ellipsis">{p.host}:{p.port}</dd>
          <dt>{t("pxa.source")}</dt>
          <dd>
            {origin === "local" ? t("ws.sourceLocal") : t("ws.sourceTeam")}
            {group && <span className="muted"> · <bdi>{group}</bdi></span>}
          </dd>
          <dt>{t("pxa.editable")}</dt>
          <dd className={locked ? "muted small" : undefined}>{locked ?? t("pxa.editableYes")}</dd>
          {p.disabled && (
            <>
              <dt>{t("pxa.state")}</dt>
              <dd className="warn">{t("pxa.disabledNote")}</dd>
            </>
          )}
        </dl>

        <h3 className="inspectorSection">{t("pxa.latestCheck")}</h3>
        <CheckCell view={view} />
        {view.run === "failed" && view.runError && <p className="hint">{view.runError}</p>}

        <h3 className="inspectorSection">{t("pxa.references")}</h3>
        <RefsCell refs={refs} />
        <p className="muted small">{refs?.scope === "org" ? t("pxa.scopeOrg") : t("pxa.scopeMachine")}</p>
        {refs && refs.visible.length > 0 && (
          <ul className="pxaNames">
            {refs.visible.slice(0, 8).map((x) => (
              <li key={x.id} className="ellipsis">
                <bdi>{x.name}</bdi>
                {x.project_name && <span className="muted small"> · <bdi>{x.project_name}</bdi></span>}
              </li>
            ))}
            {refs.visible.length > 8 && <li className="muted small">{t("pxa.andMore", { n: refs.visible.length - 8 })}</li>}
          </ul>
        )}
        {refs && hiddenCount(refs) > 0 && <p className="muted small">{t("pxa.hiddenRefs", { n: hiddenCount(refs) })}</p>}
        {/* 线路（R9）：节点被哪些线路引用。 */}
        <NodeRoutes proxyId={p.id} origin={origin} />
        <p className="small">
          {/* 「最近相同出口的环境数」与上面的引用数是两个指标；nodes 含本节点，文案写其他节点数。 */}
          {sameExit === null
            ? t("pxa.sameExitUnknown")
            : sameExit.profiles === null
              ? t("pxa.sameExitPartial", { nodes: sameExit.nodes - 1 })
              : sameExit.nodes <= 1
                ? t("pxa.sameExitAlone", { n: sameExit.profiles })
                : t("pxa.sameExit", { nodes: sameExit.nodes - 1, n: sameExit.profiles })}
        </p>

        <h3 className="inspectorSection">{t("pxa.impact")}</h3>
        <p className="small">
          {count === null
            ? t("pxa.impactUnknown")
            : count === 0
              ? t("pxa.impactNone")
              : (refs?.running ?? 0) > 0
                ? t("pxa.impactSome", { n: count, running: refs?.running ?? 0 })
                : t("pxa.impactSomeIdle", { n: count })}
        </p>

        <h3 className="inspectorSection">{t("pxa.history")}</h3>
        {history.length === 0 ? (
          <p className="muted small">{t("pxa.historyEmpty")}</p>
        ) : (
          <ul className="pxaHistory">
            {history.map((h) => (
              <li key={`${h.at}-${h.kind}`} className="small">
                <span className="muted">{fmtTime(new Date(h.at).toISOString(), resolved)}</span>{" "}
                {h.kind === "diagnose" ? t("pxa.kindDiagnose") : t("px.check")}{" · "}
                {h.ok ? (
                  <span className="ok">
                    {t("pxa.stOk")}
                    {h.country && ` · ${h.country}`}
                    {h.ip && <> · <span className="mono ltr">{h.ip}</span></>}
                    {h.ms != null && ` · ${h.ms} ms`}
                  </span>
                ) : (
                  <span className="error" title={h.error}>{t("pxa.stFailed")}{h.error && ` · ${h.error}`}</span>
                )}
              </li>
            ))}
          </ul>
        )}

        <h3 className="inspectorSection">{t("pxa.diagnose")}</h3>
        <p className="muted small">{origin === "team" ? t("pxa.checkerWhoTeam") : t("pxa.checkerWho")}</p>
        {canCheck && (
          <div className="inspectorActions">
            <button type="button" disabled={diagnosing} onClick={() => void diagnose()}>
              {diagnosing ? t("net.running") : t("pxa.rediagnose")}
            </button>
            <button type="button" className="ghost" disabled={view.run === "checking"} onClick={onCheck}>
              {view.run === "checking" ? t("px.checking") : t("px.check")}
            </button>
          </div>
        )}
        {diagError && <p className="error small">{diagError}</p>}
        {verdict && (
          <p className={`small ${verdict.cls}`} role="status">
            {verdict.text}
            {diagAt !== null && <span className="muted"> · {fmtTime(new Date(diagAt).toISOString(), resolved)}</span>}
          </p>
        )}
        {report && (
          <div className="pxaReport">
            <DiagnosisSteps report={report} />
          </div>
        )}

        {locked === null && (
          <div className="inspectorActions pxaDanger">
            {onToggleDisabled && (
              <button type="button" className="ghost" onClick={onToggleDisabled}>
                {p.disabled ? t("pxa.enable") : t("pxa.disable")}
              </button>
            )}
            <button type="button" className="ghost danger" onClick={onDelete}>
              {t("row.delete")}
            </button>
          </div>
        )}
      </div>
    </InspectorFrame>
  );
}
