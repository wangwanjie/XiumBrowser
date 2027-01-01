// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { api, type Me, type Shell } from "../../api";
import { useI18n } from "../../i18n";
import { RecoveryBanners } from "../RecoveryKey";
import type { useBackgroundActivity } from "../../hooks/useBackgroundActivity";
import type { useUpdates } from "../../hooks/useUpdates";
import { SystemCard, type SystemActivity } from "./SystemActivity";

/** 标题行与工具行之间的全局提示区（docs/27a §2.3，docs/27 A11）。
 *
 *  R4 按影响范围放置反馈，这里只留：
 *  - 账号安全事件（账号恢复尝试、恢复密钥提醒）：始终可见、可直接处理；
 *  - 当前工作被阻断时的**一条**最高优先级提示（Agent 断连优先于内核缺失），
 *    并注明活动中心里另有几项；
 *  - 同步输入的「停止」入口（持续醒目）、养号与计划进度；
 *  - 不属于某一行的操作提示与错误。
 *  内核下载、应用与服务器更新、Agent 恢复、批次进度都在活动中心与底栏；
 *  只影响一个环境的错误留在那一行。 */
export function AppNotices({
  shell,
  me,
  activity,
  updates,
  notice,
  setNotice,
  error,
  setError,
  ask,
  onOpenSettings,
  sys,
  onOpenActivity,
  onRecheck,
  transferPct,
  backupTrouble,
  onBackupSettings,
}: {
  shell: Shell;
  me: Me | null;
  activity: ReturnType<typeof useBackgroundActivity>;
  updates: ReturnType<typeof useUpdates>;
  notice: { text: string; forProfile: string | null } | null;
  setNotice: (n: { text: string; forProfile: string | null } | null) => void;
  error: string | null;
  setError: (e: string | null) => void;
  ask: (req: { title: string; detail?: string; confirmLabel: string; danger?: boolean }) => Promise<string | null>;
  onOpenSettings: (tab: "team") => void;
  sys: SystemActivity;
  onOpenActivity: () => void;
  onRecheck: () => void;
  /** 导出或导入的进度（0–100）；没有在进行时为 null。 */
  transferPct: number | null;
  backupTrouble: { text: string | null; dismiss: () => void };
  onBackupSettings: () => void;
}) {
  const { t } = useI18n();
  const { warm, setWarm, farms, refreshFarms, mirror, setMirror, mirrorNote, setMirrorNote } = activity;
  const { global, others } = sys.placed;
  return (
    <div className="notices">
    {/* Recovery (docs/25): an attempt to recover an account in this team, for
        the owner and admins who can cancel it, and the owner's reminder to make
        a recovery key. 安全事件排在最前，始终可见。 */}
    {me && shell?.mode === "team" && (
      <RecoveryBanners
        me={me}
        onOpenSettings={() => onOpenSettings("team")}
      />
    )}

    {/* 阻断当前工作的一条提示；其余系统活动在活动中心。 */}
    {global && (
      <SystemCard entry={global} sys={sys} shell={shell} updates={updates} setError={setError} onRecheck={onRecheck} className="globalNotice" />
    )}
    {global && others > 0 && (
      <div className="noticeMore">
        <button type="button" className="linky" onClick={onOpenActivity} data-act="more">
          {t("act.others", { n: others })}
        </button>
      </div>
    )}

    {warm.length > 0 && (
      <div className="notice" role="status" style={{ display: "block" }}>
        {warm.map((w) => (
          <div key={w.profile_id} className="row" style={{ flexWrap: "wrap", marginBottom: "var(--s-1)" }}>
            <strong>{w.name}</strong>
            <span className="muted small">
              {w.finished
                ? w.error
                  ? t("warm.failed", { err: w.error })
                  : w.stopped
                    ? t("warm.stoppedAt", { done: w.done, total: w.total })
                    : t("warm.doneAll", { total: w.total })
                : t("warm.progress", { done: w.done, total: w.total })}
              {" · "}
              {t("warm.cookies", { before: w.cookies_before, now: w.cookies_now })}
            </span>
            {w.current && <span className="mono small muted" style={{ maxWidth: 360, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{w.current}</span>}
            <div className="spacer" />
            {!w.finished && (
              <button className="ghost" onClick={() => void api.warmStop(w.profile_id)}>{t("mir.stop")}</button>
            )}
          </div>
        ))}
        {warm.every((w) => w.finished) && (
          <button className="linky" onClick={async () => { await api.warmClear(); setWarm([]); }}>{t("warm.dismiss")}</button>
        )}
      </div>
    )}

    {farms && (
      <div className="notice" role="status" style={{ display: "block" }}>
        {farms.farms.map((f) => {
          const tracks = f.targets.map((x) => f.tracks[x.id]);
          const daysDone = Math.min(...tracks.map((tr) => tr?.days_done ?? 0));
          const finished = tracks.every((tr) => (tr?.days_done ?? 0) >= f.spec.days);
          const sites = tracks.reduce((n, tr) => n + (tr?.sites ?? 0), 0);
          const running = tracks.some((tr) => tr?.sessions.some((s) => s.started_ms && !s.ended));
          const next = Math.min(
            ...tracks.flatMap((tr) => (tr?.sessions ?? []).filter((s) => !s.started_ms && !s.ended).map((s) => s.at_ms)),
          );
          const errors = f.targets
            .map((x) => ({ name: x.name, err: f.tracks[x.id]?.last_error }))
            .filter((x) => x.err);
          const when = (ms: number) => {
            const d = new Date(ms);
            const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
            return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${hm}`;
          };
          return (
            <div key={f.id} style={{ marginBottom: "var(--s-1)" }}>
              <div className="row" style={{ alignItems: "baseline" }}>
                <strong style={{ flexShrink: 0 }}>{f.spec.name || t("farm.untitled")}</strong>
                <span className="muted small" style={{ flex: 1, minWidth: 0 }}>
                  {t("farm.profiles", { n: f.targets.length })}
                  {" · "}
                  {finished ? t("farm.finished") : t("farm.dayOf", { done: daysDone, days: f.spec.days })}
                  {" · "}
                  {t("farm.sitesRead", { n: sites })}
                  {!finished && (f.paused
                    ? ` · ${t("farm.paused")}`
                    : running
                      ? ` · ${t("farm.running")}`
                      : Number.isFinite(next)
                        ? ` · ${t("farm.next", { at: when(next) })}`
                        : "")}
                </span>
                {!finished && (
                  <button className="ghost" onClick={async () => { await api.farmPause(f.id, !f.paused); await refreshFarms(); }}>
                    {f.paused ? t("farm.resume") : t("farm.pause")}
                  </button>
                )}
                <button
                  className="ghost"
                  onClick={async () => {
                    if (!finished && (await ask({ title: t("farm.deleteAsk"), detail: t("farm.deleteBody"), confirmLabel: t("farm.delete"), danger: true })) === null) return;
                    await api.farmDelete(f.id);
                    await refreshFarms();
                  }}
                >
                  {finished ? t("warm.dismiss") : t("farm.delete")}
                </button>
              </div>
              {errors.length > 0 && (
                <div className="hint" title={errors.map((x) => `${x.name}: ${x.err}`).join("\n")}>
                  {t("farm.lastError", { name: errors[0].name, err: errors[0].err ?? "" })}
                  {errors.length > 1 ? ` (+${errors.length - 1})` : ""}
                </div>
              )}
            </div>
          );
        })}
        {farms.farms.some((f) => f.targets.some((x) => x.origin !== "local")) && (
          <div className="hint">{t("farm.teamNeedsWindow")}</div>
        )}
      </div>
    )}

    {(mirror || mirrorNote) && (
      <div className="notice" role="status" style={{ display: "block" }}>
        {mirror && (
          <div className="row" style={{ flexWrap: "wrap" }}>
            <strong>{t("mir.active", { n: mirror.members.length })}</strong>
            <span className="muted small">{mirror.members.map((m) => m.name).join(" · ")}</span>
            <span className="muted small">· {t("mir.mirrored", { n: mirror.mirrored })}</span>
            <div className="spacer" />
            <label className="row" style={{ gap: 6 }}>
              <input
                type="checkbox"
                style={{ width: 14, height: 14, accentColor: "var(--accent)" }}
                checked={mirror.typing}
                onChange={async (e) => {
                  await api.mirrorTyping(e.target.checked);
                  setMirror({ ...mirror, typing: e.target.checked });
                }}
              />
              <span>{t("mir.typing")}</span>
            </label>
            <button
              className="ghost"
              onClick={async () => {
                await api.mirrorStop();
                setMirror(null);
                setMirrorNote(null);
              }}
            >
              {t("mir.stop")}
            </button>
          </div>
        )}
        {mirror && <div className="hint" style={{ marginTop: "var(--s-1)" }}>{t("mir.cost")}</div>}
        {mirrorNote && <div className="hint" style={{ marginTop: "var(--s-1)" }}>{mirrorNote}</div>}
      </div>
    )}

    {notice && (
      <div className="notice infoBar" role="status">
        {transferPct === null ? (
          <>
            {notice.text}
            <button className="ghost" onClick={() => setNotice(null)}>
              {t("app.dismiss")}
            </button>
          </>
        ) : (
          <div style={{ flex: 1 }}>
            <div className="row">
              <span style={{ flex: 1 }}>{notice.text}</span>
              <strong style={{ fontVariantNumeric: "tabular-nums" }}>{transferPct}%</strong>
            </div>
            <progress value={transferPct} max={100} style={{ width: "100%", marginTop: "var(--s-1)" }} />
          </div>
        )}
      </div>
    )}

    {backupTrouble.text && (
      <div className="notice" role="status" data-backup-trouble>
        {backupTrouble.text}
        <button className="primary" onClick={onBackupSettings}>
          {t("bk.openSettings")}
        </button>
        <button className="ghost" onClick={backupTrouble.dismiss}>
          {t("app.dismiss")}
        </button>
      </div>
    )}

    {error && (
      <div className="notice" role="status">
        {error}
        <button className="ghost" onClick={() => setError(null)}>
          {t("app.dismiss")}
        </button>
      </div>
    )}

    </div>  );
}
