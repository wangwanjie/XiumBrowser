// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import type { Me, Profile } from "../api";
import { useI18n } from "../i18n";
import { listEmptyState, type PendingOp, type ProfileKey } from "../profileActions";
import { ProfileTable } from "./ProfileTable";

/** 环境列表为空时的说明（docs/27 A04）。
 *
 *  范围内没有环境，与有环境但搜索、筛选无匹配，是两种不同的处境：
 *  后者给出清除筛选的入口，清除后回到原结果。 */
export function ProfilesEmpty({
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
}) {
  const { t } = useI18n();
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
}: {
  rows: Profile[];
  error: string | null;
  onRetry: () => void;
  me: Me | null;
  thisMachine: string;
  busy: boolean;
  pending: ReadonlyMap<ProfileKey, PendingOp>;
  personas: Set<string> | null;
  onOpen: (p: Profile) => void;
  onTakeOver: (p: Profile) => void;
  onStop: (p: Profile) => void;
}) {
  const { t } = useI18n();
  const state = listEmptyState("shared", { total: rows.length, shown: rows.length, failed: error !== null });
  if (state === "sharedFailed") {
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
    <ProfileTable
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
  );
}
