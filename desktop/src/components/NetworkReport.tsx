// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useId, useState } from "react";
import { api, type Diagnosis } from "../api";
import { useI18n } from "../i18n";
import {
  diagnosisHeading,
  redactDiagnosis,
  reportText,
  resultLabel,
  type HeadingSource,
  type ProxyTarget,
  type Translate,
} from "../proxyDiagnostics";
import { redactText } from "../redact";

/** What the world sees when this proxy is used, and — when it cannot be used —
 *  which step failed, in a sentence that names the fix.
 *
 *  One component for two places: the row of a profile (what network is this
 *  profile on) and the proxy form (does this proxy work). Both used to get a
 *  yes/no; the no is where the time went, and AdsPower and Kameleo both ship a
 *  step-by-step tester for that reason (docs/12).
 *
 *  Codes come from agent/src/diagnose.rs and are translated here; the agent's
 *  own English sentence is kept as a fallback for a code this file has not
 *  learned yet, so an untranslated cause beats a blank one. */
export function NetworkReport({
  target,
  label,
  secrets = [],
  checkerUrl,
  onClose,
}: {
  /** 诊断的对象（docs/27b §1.2）：已保存节点（来源 + ID）或当前草稿。调用方在点击时
   *  冻结，窗口打开期间不随表单变化。 */
  target: ProxyTarget;
  /** 标题的来源：已保存节点显示别名，草稿只显示「当前草稿」。与请求参数分开。 */
  label: HeadingSource;
  /** 表单里的已知秘密（见 redact.ts `secretsOf`），所有显示与复制的文字都会隐去它们。 */
  secrets?: string[];
  checkerUrl?: string | null;
  onClose: () => void;
}) {
  const { t, say } = useI18n();
  const [report, setReport] = useState<Diagnosis | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [finishedAt, setFinishedAt] = useState<number | null>(null);
  const titleId = useId();
  const subtitleId = useId();
  const tr = t as unknown as Translate;
  // 标题与诊断请求分开（docs/27b §1.1）：请求可以带凭据，标题只用别名或「当前草稿」，
  // 副标题只有协议与地址摘要。秘密在这里统一隐去，标题、辅助功能名称、复制内容共用。
  const heading = diagnosisHeading(tr, label, secrets);
  const targetKey = JSON.stringify(target);

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError(null);
    setFinishedAt(null);
    api
      .diagnoseProxy(target, checkerUrl ?? null)
      .then((r) => {
        if (!cancelled) {
          setReport(redactDiagnosis(r, secrets));
          setFinishedAt(Date.now());
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setError(redactText(say(e), secrets));
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey, checkerUrl]);

  const stepName = (s: string) => t(`net.step.${s}` as never);
  const code = (c: string | null | undefined, fallback: string) => {
    if (!c) return fallback;
    const key = `net.code.${c}`;
    const translated = t(key as never);
    return translated === key ? fallback : translated;
  };

  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ height: "auto", maxHeight: "88vh", width: 560 }} role="dialog" aria-modal="true"
        aria-labelledby={titleId} aria-describedby={subtitleId}>
        <div className="modalHead">
          <div>
            <h2 id={titleId}>{heading.title}</h2>
            <div id={subtitleId} className="muted small">
              {heading.subtitle}
              {/* 结果注明测的是谁、何时测的（docs/27b §1.3）。 */}
              {finishedAt !== null && <> · {resultLabel(tr, { intent: target.intent, at: finishedAt })}</>}
            </div>
          </div>
        </div>
        <div className="form" style={{ paddingTop: "var(--s-5)", overflowY: "auto" }}>
          {!report && !error && <p className="hint">{t("net.running")}</p>}
          {error && <p className="error">{error}</p>}
          {report && (
            <>
              {report.ok && (
                <dl className="kv" style={{ marginBottom: "var(--s-4)" }}>
                  <dt>{t("net.ip")}</dt>
                  <dd className="mono">{report.exit.ip ?? "?"}</dd>
                  <dt>{t("net.where")}</dt>
                  <dd>{[report.exit.country, report.exit.region, report.exit.city].filter(Boolean).join(" / ") || "?"}</dd>
                  <dt>{t("net.network")}</dt>
                  <dd className="small">{report.exit.org ?? "?"}</dd>
                  <dt>{t("net.timezone")}</dt>
                  <dd>{report.exit.timezone ?? "?"}</dd>
                </dl>
              )}
              <ol className="reportSteps">
                {report.steps.map((s) => (
                  <li key={s.step} className={s.ok ? "ok" : "bad"}>
                    <span className="stepMark">{s.ok ? "✓" : "✕"}</span>
                    <span className="stepName">{stepName(s.step)}</span>
                    <span className="stepDetail">
                      {s.ok ? s.detail : code(s.code, s.detail)}
                      {s.ms !== null && s.ms !== undefined && <span className="muted"> · {s.ms} ms</span>}
                    </span>
                    {!s.ok && s.code && s.code !== "not_a_proxy" && (
                      <div className="hint">{s.detail}</div>
                    )}
                  </li>
                ))}
              </ol>
              {report.notes.length > 0 && (
                <div style={{ marginTop: "var(--s-4)" }}>
                  {report.notes.map((n) => (
                    <p key={n.code} className="hint">
                      {code(n.code, n.detail)}
                    </p>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
        <div className="modalFoot">
          {/* 复制的摘要与屏幕上一致，同样只含允许字段。 */}
          {report && (
            <button className="ghost" onClick={() => {
              void navigator.clipboard.writeText(reportText(tr, heading, report, secrets)).then(() => {
                setCopied(true);
              }, () => {
                setCopied(false);
              });
            }}>
              {copied ? t("net.copied") : t("net.copy")}
            </button>
          )}
          <div className="spacer" />
          <button onClick={onClose}>{t("ui.close")}</button>
        </div>
      </div>
    </div>
  );
}
