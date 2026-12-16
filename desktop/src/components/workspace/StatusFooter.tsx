// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { memo } from "react";
import { languageNames, useI18n, type Key } from "../../i18n";
import type { BatchKind } from "../../workspace/batches";

const KIND_SHORT: Record<BatchKind, Key> = {
  open: "act.footOpen",
  close: "act.footClose",
  proxyCheck: "act.footCheck",
  automation: "act.footAutomation",
  create: "act.footCreate",
  import: "act.footImport",
};

/** 底栏（固定 28 px）：左侧本页数量与数据时间，中间活动摘要，右侧 Agent 与内核状态。
 *  状态用圆点加文字，颜色只表状态；时间按界面语言格式化。
 *
 *  R4：最近一次刷新失败时，时间改为「刷新失败 · 数据为 hh:mm」并可重试（带时间的旧快照）；
 *  批次进度按项显示「正在打开 3/5」，需处理的数量可点开活动中心。 */
function StatusFooterImpl({
  count,
  updatedAt,
  failure,
  onRetry,
  agentReady,
  coreReady,
  running,
  attention,
  onOpenActivity,
}: {
  /** 本页条数；无列表的页面不显示。 */
  count?: number;
  /** 最近一次成功刷新的时间戳（毫秒）。 */
  updatedAt: number | null;
  /** 最近一次刷新失败的原因；成功后为 null。 */
  failure?: string | null;
  onRetry?: () => void;
  agentReady: boolean;
  coreReady: boolean;
  /** 正在派发的批次：种类与已结束 / 总数。 */
  running?: { kind: BatchKind; settled: number; total: number } | null;
  /** 需处理的活动数（含系统活动）。 */
  attention?: number;
  onOpenActivity?: () => void;
}) {
  const { t, resolved } = useI18n();
  const time = updatedAt
    ? new Date(updatedAt).toLocaleTimeString(languageNames[resolved].tag, { hour: "2-digit", minute: "2-digit" })
    : null;
  return (
    <footer className="statusFooter">
      <span className="footLeft ellipsis">
        {count !== undefined && t("app.profileCount", { n: count })}
        {count !== undefined && (time || failure) && " · "}
        {failure ? (
          <button type="button" className="linky footStale" title={failure} onClick={onRetry} data-stale>
            {time ? t("ws.staleAt", { time }) : t("ws.stale")}
          </button>
        ) : (
          time && t("ws.updatedAt", { time })
        )}
      </span>
      <span className="footRight">
        {running && (
          <button type="button" className="linky footActivity" onClick={onOpenActivity} data-foot="running">
            {t(KIND_SHORT[running.kind], { done: running.settled, total: running.total })}
          </button>
        )}
        {!running && attention !== undefined && attention > 0 && (
          <button type="button" className="linky footActivity warnText" onClick={onOpenActivity} data-foot="attention">
            {t("act.footAttention", { n: attention })}
          </button>
        )}
        <span className={`state ${agentReady ? "mineLock" : "lock"}`}>{agentReady ? t("ws.agentOk") : t("ws.agentDown")}</span>
        {agentReady && (
          <span className={`state ${coreReady ? "mineLock" : "lock"}`}>{coreReady ? t("ws.coreReady") : t("ws.coreMissing")}</span>
        )}
      </span>
    </footer>
  );
}

export const StatusFooter = memo(StatusFooterImpl);
