// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useState } from "react";
import { api } from "../api";
import { useI18n, type Key } from "../i18n";
import type { useUpdates } from "../hooks/useUpdates";
import { bare } from "../workspace/updatePolicy";
import { UpdateNotes } from "./UpdateNotes";
import { Scrim } from "./Scrim";

/** 更新窗口（Sparkle 式）：当前版本、新版本、更新说明；
 *  「安装并重启」「稍后提醒」「跳过此版本」；下载 / 校验 / 安装进度；失败原因与重试。
 *  手动检查时同一个窗口也报「已是最新版本」与检查失败。 */
export function UpdateDialog({
  updates,
  onCloseAll,
}: {
  updates: ReturnType<typeof useUpdates>;
  /** 关闭本机全部正在运行的环境（App 里的批量关闭），完成后返回。 */
  onCloseAll: () => Promise<unknown>;
}) {
  const { t } = useI18n();
  const { dialog, update, installing, installError, failure, manualOnly, needsClose, staged, skipped } = updates;
  const [closing, setClosing] = useState(false);
  if (!dialog) {
    return null;
  }
  const busy = !!installing || closing;

  const body = () => {
    if (dialog.kind === "current") {
      return (
        <>
          <h2>{t("upd.upToDateTitle")}</h2>
          <p>{t("upd.upToDate", { version: dialog.version })}</p>
        </>
      );
    }
    if (dialog.kind === "error") {
      return (
        <>
          <h2>{t("upd.checkFailedTitle")}</h2>
          <p>{dialog.unpublished ? t("upd.unpublished") : (dialog.message ?? t("about.unreachable"))}</p>
        </>
      );
    }
    if (!update) {
      return null;
    }
    const page = update.download ?? update.url;
    const unsigned = update.signed === false;
    const progress =
      installing && installing.stage === "downloading" && installing.total
        ? Math.min(100, Math.round((installing.received / installing.total) * 100))
        : null;
    return (
      <>
        <h2>{t("upd.newVersion", { version: bare(update.latest) })}</h2>
        <p className="hint" style={{ marginTop: 0 }}>{t("upd.versions", { current: update.current, version: bare(update.latest) })}</p>
        {skipped && bare(skipped) === bare(update.latest) && <p className="hint">{t("upd.skippedNote")}</p>}
        <h3 className="updateNotesHead">{t("upd.notesTitle")}</h3>
        <div className="updateNotesBox">
          {update.notes && update.notes.trim() ? <UpdateNotes markdown={update.notes} /> : <p className="hint">{t("upd.noNotes")}</p>}
        </div>

        {staged && !installing && !installError && <p className="hint">{t("upd.staged", { version: staged })}</p>}
        {unsigned && !installError && <p className="error" role="alert">{t("upd.noSigned")}</p>}
        {installing && (
          <div data-update="progress">
            {progress !== null && <progress max={100} value={progress} style={{ width: "100%" }} />}
            <p className="hint" style={{ margin: 0 }}>
              {progress !== null
                ? t("app.updateStage.downloading", { percent: progress })
                : t(`app.updateStage.${installing.stage === "downloading" ? "downloadingNoSize" : installing.stage}` as Key)}
            </p>
          </div>
        )}
        {installError && <p className="error" role="alert" data-update="error">{installError}</p>}
        {needsClose && (
          <div className="row">
            <button
              className="primary"
              disabled={busy}
              onClick={async () => {
                setClosing(true);
                try {
                  await onCloseAll();
                } finally {
                  setClosing(false);
                }
                void updates.installUpdate();
              }}
            >
              {t("upd.closeAndUpdate")}
            </button>
          </div>
        )}
        {(manualOnly || unsigned) && page && (
          <div className="row">
            <button className="primary" onClick={() => void api.openUrl(update.url ?? page)}>{t("upd.openRelease")}</button>
            {update.download && <button className="ghost" onClick={() => void api.openUrl(update.download!)}>{t("app.updateDownload")}</button>}
          </div>
        )}
      </>
    );
  };

  const canInstall = dialog.kind === "available" && update?.signed !== false && !manualOnly && !needsClose && failure !== "signature";
  return (
    // 压在设置页等其他对话框之上：从「设置 → 关于」手动检查时也要看得到结果。
    <Scrim className="scrim" style={{ zIndex: 40 }} onMouseDown={(e) => e.target === e.currentTarget && !busy && updates.closeDialog()}>
      <div className="modal updateDialog" style={{ height: "auto", maxHeight: "88vh", width: 520 }} role="dialog" aria-modal="true" data-update="dialog">
        <div className="form" style={{ overflowY: "auto" }}>{body()}</div>
        <div className="updateActions">
          {dialog.kind === "available" ? (
            <>
              <button className="ghost" disabled={busy} onClick={updates.skipVersion}>{t("upd.skip")}</button>
              <span style={{ flex: 1 }} />
              <button disabled={busy} onClick={updates.snooze}>{t("upd.remindLater")}</button>
              {canInstall && (
                <button className="primary" disabled={busy} onClick={() => void updates.installUpdate()}>
                  {installError ? t("upd.retry") : t("upd.installRestart")}
                </button>
              )}
            </>
          ) : (
            <>
              <span style={{ flex: 1 }} />
              <button className="primary" onClick={updates.closeDialog}>{t("upd.close")}</button>
            </>
          )}
        </div>
      </div>
    </Scrim>
  );
}
