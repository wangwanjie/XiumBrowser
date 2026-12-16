// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useI18n, type Key } from "../../i18n";
import type { Activity } from "../../hooks/useActivity";
import { countItems } from "../../workspace/batches";

const STATUS: Partial<Record<string, Key>> = { failed: "act.stFailed", skipped: "act.stSkipped", unknown: "act.stUnknown", done: "act.stDone" };

/** 批量创建与导入的结果（docs/27 A14）：目标位置与成功数；失败、跳过、结果未知逐项列出
 *  源行（或名称）与原因；「只重试失败项」只派发已确认失败的项，结果未知的先「核对结果」。
 *  批次本身在活动中心，关闭对话框后仍可在那里查看与重试。 */
export function BatchResult({ activity, batchId }: { activity: Activity; batchId: string }) {
  const { t } = useI18n();
  const b = activity.batches.find((x) => x.id === batchId);
  if (!b) {
    return null;
  }
  const c = countItems(b);
  const issues = b.items.filter((it) => it.status === "failed" || it.status === "skipped" || it.status === "unknown" || (it.status === "done" && it.error));
  const running = b.active || c.running > 0;
  return (
    <div className="notice batchResult" style={{ display: "block" }} role="status" data-batch-result={b.id} data-done={c.done} data-failed={c.failed} data-skipped={c.skipped} data-unknown={c.unknown}>
      <div>
        <b>{running ? t("imp.running", { done: c.done + c.failed + c.skipped + c.unknown, total: c.total }) : t("imp.created", { n: c.done })}</b>
        {b.target && (
          <>
            {" · "}
            {t("imp.into", { target: b.target })}
          </>
        )}
      </div>
      <div className="small muted">
        {t("act.counts", { done: c.done, failed: c.failed, pending: c.pending + c.running })}
        {c.skipped > 0 && ` · ${t("act.skipped", { n: c.skipped })}`}
        {c.unknown > 0 && ` · ${t("act.unknown", { n: c.unknown })}`}
        {c.cancelled > 0 && ` · ${t("act.cancelled", { n: c.cancelled })}`}
      </div>
      {issues.length > 0 && (
        <ul className="importIssues">
          {issues.map((it) => (
            <li key={it.key} data-item={it.key} data-status={it.status}>
              <span className="rowNo">
                <bdi>{it.label}</bdi>
              </span>
              <span className={it.status === "failed" ? "error" : it.status === "unknown" ? "warnText" : "muted"}>
                {t(STATUS[it.status] ?? "act.stDone")}
                {it.error ? ` · ${it.error}` : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
      {c.unknown > 0 && !running && <p className="hint warnText">{t("act.unknownHint")}</p>}
      {!running && (c.failed > 0 || c.unknown > 0) && (
        <div className="row" style={{ marginTop: "var(--s-2)" }}>
          {c.unknown > 0 && activity.canReconcile(b.id) && (
            <button type="button" data-act="reconcile" onClick={() => void activity.reconcile(b.id)}>
              {t("act.reconcile")}
            </button>
          )}
          {c.failed > 0 && (
            <button type="button" data-act="retry" onClick={() => void activity.retryFailed(b.id)}>
              {t("act.retryFailed")}
            </button>
          )}
        </div>
      )}
      <p className="hint">{t("imp.inActivity")}</p>
    </div>
  );
}
