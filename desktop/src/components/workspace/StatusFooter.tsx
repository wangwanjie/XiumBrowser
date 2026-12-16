// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { memo } from "react";
import { languageNames, useI18n } from "../../i18n";

/** 底栏（固定 28 px）：左侧本页数量与数据时间，右侧 Agent 与内核状态。
 *  状态用圆点加文字，颜色只表状态；时间按界面语言格式化。 */
function StatusFooterImpl({
  count,
  updatedAt,
  agentReady,
  coreReady,
}: {
  /** 本页条数；无列表的页面不显示。 */
  count?: number;
  /** 最近一次成功刷新的时间戳（毫秒）。 */
  updatedAt: number | null;
  agentReady: boolean;
  coreReady: boolean;
}) {
  const { t, resolved } = useI18n();
  const time = updatedAt
    ? new Date(updatedAt).toLocaleTimeString(languageNames[resolved].tag, { hour: "2-digit", minute: "2-digit" })
    : null;
  return (
    <footer className="statusFooter">
      <span className="footLeft ellipsis">
        {count !== undefined && t("app.profileCount", { n: count })}
        {count !== undefined && time && " · "}
        {time && t("ws.updatedAt", { time })}
      </span>
      <span className="footRight">
        <span className={`state ${agentReady ? "mineLock" : "lock"}`}>{agentReady ? t("ws.agentOk") : t("ws.agentDown")}</span>
        {agentReady && (
          <span className={`state ${coreReady ? "mineLock" : "lock"}`}>{coreReady ? t("ws.coreReady") : t("ws.coreMissing")}</span>
        )}
      </span>
    </footer>
  );
}

export const StatusFooter = memo(StatusFooterImpl);
