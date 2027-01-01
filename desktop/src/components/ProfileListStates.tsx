// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import type { Me, Profile } from "../api";
import type { PersonaIndex } from "../consistency";
import { useI18n } from "../i18n";
import { listEmptyState, type PendingOp, type ProfileKey } from "../profileActions";
import type { RowError } from "../hooks/useActivity";
import { ProfileTable } from "./ProfileTable";

/** 环境列表为空时的说明（docs/27 A04）。
 *
 *  范围内没有环境，与有环境但搜索、筛选无匹配，是两种不同的处境：
 *  后者给出清除筛选的入口，清除后回到原结果。 */
export function ProfilesEmpty({
  loading,
  total,
  shown,
  inProject,
  onClearFilters,
}: {
  total: number;
  shown: number;
  /** 当前是否限定在某个项目内，决定「此项目」与「全部」的措辞。 */
  inProject: boolean;
  onClearFilters: () => void;
  /** 当前范围的数据尚未返回（换项目、换账号后）：说「正在加载」，不说「没有环境」（R4）。 */
  loading?: boolean;
}) {
  const { t } = useI18n();
  if (loading && total === 0) {
    return <p className="empty pad muted" aria-busy="true">{t("ws.loading")}</p>;
  }
  if (listEmptyState("profiles", { total, shown }) === "noMatch") {
    return (
      <div className="empty pad">
        <p>{t("row.noMatch")}</p>
        <button className="ghost" onClick={onClearFilters}>
          {t("row.clearFilters")}
        </button>
      </div>
    );
  }
  return <p className="empty pad">{t(inProject ? "row.emptyProject" : "row.emptyAll")}</p>;
}

/** 「共享给我的」页：加载失败、为空、有行三种状态分开显示。
 *
 *  失败时手里的空数组不代表没人共享，所以说明原因并可单独重试。
 *  共享页没有批量动作，表格不显示选择列。 */
export function SharedProfiles({
  rows,
  error,
  onRetry,
  me,
  thisMachine,
  busy,
  pending,
  personas,
  onOpen,
  onTakeOver,
  onStop,
  rowErrors,
}: {
  rows: Profile[];
  error: string | null;
  /** 行内错误（打开、关闭失败）。 */
  rowErrors?: ReadonlyMap<ProfileKey, RowError>;
  onRetry: () => void;
  me: Me | null;
  thisMachine: string;
  busy: boolean;
  pending: ReadonlyMap<ProfileKey, PendingOp>;
  personas: PersonaIndex | null;
  onOpen: (p: Profile) => void;
  onTakeOver: (p: Profile) => void;
  onStop: (p: Profile) => void;
}) {
  const { t } = useI18n();
  const state = listEmptyState("shared", { total: rows.length, shown: rows.length, failed: error !== null });
  // 失败但手里有上一次的行（瞬时故障保留的旧快照）：照常显示，并在上方说明与单独重试。
  const failedStrip = error !== null ? (
    <div className="row sharedFailed" style={{ padding: "var(--s-2) var(--s-3)", gap: "var(--s-3)" }}>
      <span className="error">{t("shared.loadFailed", { why: error })}</span>
      <button className="ghost" onClick={onRetry}>{t("app.retry")}</button>
    </div>
  ) : null;
  if (state === "sharedFailed" && rows.length === 0) {
    // 表格自带滚动容器（.tableWrap）；空态与失败态自己套一层，外观一致。
    return (
      <div className="tableWrap">
        <div className="row" style={{ padding: "var(--s-3)", gap: "var(--s-3)" }}>
          <span className="error">{t("shared.loadFailed", { why: error ?? "" })}</span>
          <button className="ghost" onClick={onRetry}>{t("app.retry")}</button>
        </div>
      </div>
    );
  }
  if (state === "sharedEmpty") {
    return (
      <div className="tableWrap">
        <p className="muted" style={{ padding: "var(--s-3)" }}>{t("shared.empty")}</p>
      </div>
    );
  }
  return (
    <>
    {failedStrip}
    <ProfileTable
      rowErrors={rowErrors}
      profiles={rows}
      showProject
      me={me}
      thisMachine={thisMachine}
      local={false}
      busy={busy}
      pending={pending}
      personas={personas}
      onOpen={onOpen}
      onTakeOver={onTakeOver}
      onStop={onStop}
      onRecheck={onRetry}
    />
    </>
  );
}
