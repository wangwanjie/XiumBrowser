// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useId, useRef, useState } from "react";
import type { Shell } from "../../api";
import { languageNames, useI18n, type Key } from "../../i18n";
import { batchPhase, countItems, failureGroups, type Batch, type BatchPhase, type ItemStatus } from "../../workspace/batches";
import type { SystemEntry } from "../../workspace/notices";
import { useInitialFocus, useOverlayLayer } from "../../workspace/overlay";
import type { InspectorPlacement } from "../../workspace/layout";
import type { useUpdates } from "../../hooks/useUpdates";
import { Icon } from "../Icon";
import { SystemCard, type SystemActivity } from "./SystemActivity";
import { requestRunFocus } from "../../workspace/automationRuns";

const PHASES: BatchPhase[] = ["running", "attention", "finished"];
const PHASE_LABEL: Record<BatchPhase, Key> = { running: "act.running", attention: "act.attention", finished: "act.finished" };
const KIND_LABEL: Record<Batch["kind"], Key> = {
  open: "act.kindOpen",
  close: "act.kindClose",
  proxyCheck: "act.kindProxyCheck",
  automation: "act.kindAutomation",
  create: "act.kindCreate",
  import: "act.kindImport",
};
/** 代理检测失败的分组（docs/27b §2 R6「批量检测」）。 */
const GROUP_LABEL: Record<string, Key> = {
  timeout: "pxa.fgTimeout",
  unreadable: "pxa.fgUnreadable",
  permission: "pxa.fgPermission",
  checker: "pxa.fgChecker",
  changed: "pxa.fgChanged",
  other: "pxa.fgOther",
};
const STATUS_LABEL: Record<ItemStatus, Key> = {
  pending: "act.stPending",
  running: "act.stRunning",
  done: "act.stDone",
  failed: "act.stFailed",
  skipped: "act.stSkipped",
  cancelled: "act.stCancelled",
  unknown: "act.stUnknown",
};

/** 活动中心（docs/27a §2.3「活动」，docs/27 A10、A11）。
 *
 *  与检查器共用右侧位置（并排或覆盖，规则相同），互相切换保留各自上下文。
 *  按进行中、需处理、已结束分组：系统活动（Agent、内核、更新）在前，批次在后。
 *  批次显示完成 / 失败 / 待处理（及跳过、取消）计数，合计等于目标数；
 *  可「只重试失败项」「继续剩余」「取消剩余」。读屏用单一 `role=status` 汇总。 */
export function ActivityPanel({
  placement,
  batches,
  system,
  sys,
  shell,
  updates,
  setError,
  onRecheck,
  onRetry,
  onResume,
  onCancel,
  onDismiss,
  onReconcile,
  onLocate,
  onClose,
  onOpenRun,
}: {
  placement: InspectorPlacement;
  batches: Batch[];
  system: SystemEntry[];
  sys: SystemActivity;
  shell: Shell;
  updates: ReturnType<typeof useUpdates>;
  setError: (e: string | null) => void;
  onRecheck: () => void;
  onRetry: (id: string) => void;
  onResume: (id: string) => void;
  onCancel: (id: string) => void;
  onDismiss: (id: string) => void;
  /** 核对结果未知的项（批量创建、导入）。 */
  onReconcile?: (id: string) => void;
  /** 点失败项的名字：定位到那一行（打开检查器）。 */
  onLocate?: (key: string) => void;
  onClose: () => void;
  /** 自动化批次「查看运行记录」：切到自动化页（要打开的任务 ID 已记在 automationRuns）。 */
  onOpenRun?: () => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLElement>(null);
  const titleId = useId();
  const overlay = placement.mode === "overlay";
  useOverlayLayer(true, onClose, { modal: overlay, element: () => ref.current });
  useInitialFocus(overlay, ref, ".inspectorClose");

  const groups = PHASES.map((phase) => ({
    phase,
    system: system.filter((e) => e.phase === phase),
    batches: batches.filter((b) => batchPhase(b) === phase),
  })).filter((g) => g.system.length > 0 || g.batches.length > 0);

  // 读屏汇总：进行中的批次进度一句话。
  const live = batches.find((b) => batchPhase(b) === "running");
  const liveText = live ? (() => {
    const c = countItems(live);
    return `${t(KIND_LABEL[live.kind], { n: c.total, title: live.meta?.title ?? "" })} · ${t("act.counts", { done: c.done, failed: c.failed, pending: c.pending + c.running })}`;
  })() : "";

  const panel = (
    <aside
      ref={ref}
      className={`inspector activityPanel ${placement.mode}`}
      style={{ width: placement.width }}
      role={overlay ? "dialog" : "complementary"}
      aria-modal={overlay ? true : undefined}
      aria-labelledby={titleId}
      data-activity-panel
    >
      <header className="inspectorHead">
        <h2 id={titleId} className="ellipsis">
          {t("act.title")}
        </h2>
        <button type="button" className="iconBtn inspectorClose" onClick={onClose} aria-label={t("ws.closePanel")} title={t("ws.closePanel")}>
          <Icon name="close" size={16} />
        </button>
      </header>
      <div className="inspectorBody">
        <span className="srOnly" role="status">{liveText}</span>
        {groups.length === 0 && <p className="muted small">{t("act.empty")}</p>}
        {groups.map((g) => (
          <section key={g.phase} className="actGroup" data-phase={g.phase}>
            <h3 className="actGroupTitle">{t(PHASE_LABEL[g.phase])}</h3>
            {g.system.map((e) => (
              <SystemCard key={e.kind} entry={e} sys={sys} shell={shell} updates={updates} setError={setError} onRecheck={onRecheck} className="actCard" />
            ))}
            {g.batches.map((b) => (
              <BatchCard
                key={b.id}
                batch={b}
                onRetry={() => onRetry(b.id)}
                onResume={() => onResume(b.id)}
                onCancel={() => onCancel(b.id)}
                onDismiss={() => onDismiss(b.id)}
                onReconcile={onReconcile ? () => onReconcile(b.id) : undefined}
                onLocate={b.kind === "open" || b.kind === "close" || b.kind === "automation" ? onLocate : undefined}
                onOpenRun={onOpenRun}
              />
            ))}
          </section>
        ))}
      </div>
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

/** 一个批次：标题、计数、进度条、需要关注的项（失败、跳过、进行中）与动作。 */
function BatchCard({
  batch: b,
  onRetry,
  onResume,
  onCancel,
  onDismiss,
  onReconcile,
  onLocate,
  onOpenRun,
}: {
  batch: Batch;
  onRetry: () => void;
  onResume: () => void;
  onCancel: () => void;
  onDismiss: () => void;
  onReconcile?: () => void;
  onLocate?: (key: string) => void;
  onOpenRun?: () => void;
}) {
  const { t, resolved } = useI18n();
  const [all, setAll] = useState(false);
  const c = countItems(b);
  const phase = batchPhase(b);
  const time = new Date(b.createdAt).toLocaleTimeString(languageNames[resolved].tag, { hour: "2-digit", minute: "2-digit" });
  // 默认只列出值得看的项：失败、跳过、进行中；展开后列出全部。
  const shown = all ? b.items : b.items.filter((it) => it.status === "failed" || it.status === "skipped" || it.status === "running" || it.status === "unknown");
  const settled = c.done + c.failed + c.skipped + c.cancelled + c.unknown;
  return (
    <div className="actCard batchCard" data-batch={b.id} data-kind={b.kind} data-done={c.done} data-failed={c.failed} data-pending={c.pending + c.running} data-skipped={c.skipped} data-cancelled={c.cancelled} data-unknown={c.unknown}>
      <div className="batchHead">
        <strong className="ellipsis">{t(KIND_LABEL[b.kind], { n: c.total, title: b.meta?.title ?? "" })}</strong>
        <span className="muted small">{time}</span>
      </div>
      {(b.target || b.source) && (
        <div className="small muted ellipsis batchTarget" title={[b.source, b.target].filter(Boolean).join(" → ")}>
          {b.source && <bdi>{b.source}</bdi>}
          {b.source && b.target && " → "}
          {b.target && <bdi>{b.target}</bdi>}
        </div>
      )}
      <div className="small batchCounts">
        {t("act.counts", { done: c.done, failed: c.failed, pending: c.pending + c.running })}
        {c.skipped > 0 && ` · ${t("act.skipped", { n: c.skipped })}`}
        {c.cancelled > 0 && ` · ${t("act.cancelled", { n: c.cancelled })}`}
        {c.unknown > 0 && ` · ${t("act.unknown", { n: c.unknown })}`}
      </div>
      <progress className="sysProgress" value={settled} max={c.total} />
      {b.kind === "proxyCheck" && c.failed > 0 && (
        <div className="small batchGroups" data-groups>
          {failureGroups(b).map((g) => (
            <span key={g.group} className="batchGroup" data-group={g.group}>
              {t(GROUP_LABEL[g.group] ?? "pxa.fgOther")} {g.n}
            </span>
          ))}
        </div>
      )}
      {b.paused && <div className="hint">{t("act.paused")}</div>}
      {c.unknown > 0 && !b.active && <div className="hint warnText">{t("act.unknownHint")}</div>}
      {shown.length > 0 && (
        <ul className="batchItems">
          {shown.map((it) => (
            <li key={it.key} data-item={it.key} data-status={it.status}>
              {onLocate && it.status !== "cancelled" ? (
                <button type="button" className="linky ellipsis" onClick={() => onLocate(it.key)}>
                  <bdi>{it.label}</bdi>
                </button>
              ) : (
                <bdi className="ellipsis">{it.label}</bdi>
              )}
              <span className={`small ${it.status === "failed" ? "error" : "muted"}`}>{t(STATUS_LABEL[it.status])}</span>
              {it.error && <div className="small muted batchWhy" title={it.error}>{it.error}</div>}
            </li>
          ))}
        </ul>
      )}
      <div className="sysActions">
        {/* 自动化批次回到对应运行记录；它由 Agent 整体执行，不能逐项重试。 */}
        {b.kind === "automation" && b.meta?.jobId && onOpenRun && (
          <button
            type="button"
            data-act="openRun"
            className="ghost"
            onClick={() => {
              requestRunFocus(b.meta!.jobId!);
              onOpenRun();
            }}
          >
            {t("act.openRun")}
          </button>
        )}
        {!b.active && c.unknown > 0 && onReconcile && (
          <button type="button" data-act="reconcile" onClick={onReconcile}>
            {t("act.reconcile")}
          </button>
        )}
        {b.kind !== "automation" && !b.active && c.failed > 0 && (
          <button type="button" data-act="retry" onClick={onRetry}>
            {t("act.retryFailed")}
          </button>
        )}
        {b.kind !== "automation" && !b.active && c.pending > 0 && (
          <button type="button" data-act="resume" className={c.failed > 0 ? "ghost" : undefined} onClick={onResume}>
            {t("act.resume")}
          </button>
        )}
        {c.pending > 0 && (
          <button type="button" data-act="cancel" className="ghost" onClick={onCancel}>
            {t("act.cancel")}
          </button>
        )}
        {b.items.length > shown.length || all ? (
          <button type="button" className="ghost" onClick={() => setAll((x) => !x)}>
            {all ? t("act.less") : t("act.details", { n: c.total })}
          </button>
        ) : null}
        {phase !== "running" && !b.active && (
          <button type="button" className="ghost" data-act="dismiss" onClick={onDismiss}>
            {t("act.dismiss")}
          </button>
        )}
      </div>
    </div>
  );
}
