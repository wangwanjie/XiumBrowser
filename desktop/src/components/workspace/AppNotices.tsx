// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useState } from "react";
import { api, type Me, type Profile, type Shell } from "../../api";
import { useI18n, type Key } from "../../i18n";
import { RecoveryBanners } from "../RecoveryKey";
import { OUR_SERVERS, versionNewer } from "../../defaults";
import type { useBackgroundActivity } from "../../hooks/useBackgroundActivity";
import type { useUpdates } from "../../hooks/useUpdates";

/** What the browser build the agent asks for changes, for the bar that offers
 *  it. One sentence for every build told a Mac being offered 0.3.8 about a
 *  taskbar icon, canvas fixes and "about 150 MB" (13.10.2026). A build with
 *  no line of its own gets a plain one; the size is shown by the download. */
const CORE_WHAT: Record<string, Key> = {
  "0.8.4": "app.coreWhat084",
  "0.9.0": "app.coreWhat090",
  "0.8.3": "app.coreWhat083",
  "0.8.1": "app.coreWhat081",
  "0.7.11": "app.coreWhat0711",
  "0.6.9": "app.coreWhat069",
  "0.6.8": "app.coreWhat068",
  "0.5.4": "app.coreWhat054",
  "0.4.14": "app.coreWhat0414",
  "0.4.12": "app.coreWhat0412",
  "0.3.8": "app.coreWhat038",
  "0.3.7": "app.coreWhat037",
};
function coreWhat(need: string): Key {
  return CORE_WHAT[need] ?? "app.coreWhatOther";
}

/** 标题行与工具行之间的提示区：Agent、养号、计划、同步、内核下载、应用与服务器更新、
 *  账号恢复、操作提示与错误。从 App 原样移出（R3 让 App 只做编排）；
 *  提示的位置与分级在 R4「局部反馈与活动中心」中重做。 */
export function AppNotices({
  shell,
  me,
  activity,
  updates,
  notice,
  setNotice,
  error,
  setError,
  noProxyFor,
  setNoProxyFor,
  ask,
  onOpenSettings,
  onOpenProxySettings,
}: {
  shell: Shell;
  me: Me | null;
  activity: ReturnType<typeof useBackgroundActivity>;
  updates: ReturnType<typeof useUpdates>;
  notice: { text: string; forProfile: string | null } | null;
  setNotice: (n: { text: string; forProfile: string | null } | null) => void;
  error: string | null;
  setError: (e: string | null) => void;
  noProxyFor: Profile | null;
  setNoProxyFor: (p: Profile | null) => void;
  ask: (req: { title: string; detail?: string; confirmLabel: string; danger?: boolean }) => Promise<string | null>;
  onOpenSettings: (tab: "team") => void;
  onOpenProxySettings: (p: Profile) => void;
}) {
  const { t, say } = useI18n();
  const { warm, setWarm, farms, refreshFarms, mirror, setMirror, mirrorNote, setMirrorNote } = activity;
  const { update, dismissedUpdate, dismissUpdate, dismissedServer, dismissServer, installing, installError, installUpdate } = updates;
  // Held only between the click and the first poll that sees the download
  // running, so one button press cannot become two downloads.
  const [coreBusy, setCoreBusy] = useState(false);
  // Read once per render rather than reached for in three places in the JSX.
  const dl = shell.core_download ?? null;
  return (
    <div className="notices">
    {!shell.agent_ready && (
      <div className="notice warnBar" role="status">
        {t("app.agentDown")}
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

    {/* Shown before anything is attempted, not after Launch fails. The
        application is one download and the browser is another, and somebody
        who took only the first has an app that looks entirely finished
        until the moment they press the button. Saying so on arrival turns a
        confusing failure into a five-minute errand. */}
    {/* Two different situations, and they used to share one bar.
        A browser that is not installed blocks everything and needs a
        download. A XIUMBROWSER_CORE naming a deleted build blocks nothing any more
        — it is ignored — but it is somebody's leftover and will confuse
        them again next week, so it is worth saying without shouting. */}
    {/* A button rather than a command to paste. The browser is a second,
        134 MB download — that split is deliberate and stays — but asking
        somebody to open a terminal to finish installing a desktop
        application is asking most people to give up.

        Only ever on press. Nothing here polls for versions or downloads on
        a schedule: an anti-detect browser that phones a known host at a
        predictable time is a beacon, and this is the same request the user
        would have made by visiting the releases page. See
        agent/src/core_download.rs. */}
    {shell.agent_ready && !shell.core_ready && (
      <div className="notice warnBar" role="status">
        <div style={{ flex: 1 }}>
          <strong>
            {shell.core_outdated
              ? t("app.coreOutdated", {
                  have: shell.core_outdated.have.split(".")[0],
                  need: String(shell.core_outdated.need),
                })
              : t("app.noCore")}
          </strong>
          <div className="muted" style={{ marginTop: "var(--s-1)" }}>
            {dl?.running
              ? dl.total > 0
                ? t("app.coreDownloading", {
                    done: Math.round(dl.downloaded / 1e6).toString(),
                    total: Math.round(dl.total / 1e6).toString(),
                  })
                : t("app.coreStarting")
              : (dl?.error ??
                (shell.core_outdated ? t("app.coreOutdatedHow") : null) ??
                shell.core_problem ??
                t("app.noCoreHow"))}
          </div>
          {dl?.running && dl.total > 0 && (
            <progress
              value={dl.downloaded}
              max={dl.total}
              style={{ width: "100%", marginTop: "var(--s-1)" }}
            />
          )}
        </div>
        <button
          disabled={dl?.running || coreBusy}
          onClick={async () => {
            setCoreBusy(true);
            try {
              await api.downloadCore();
            } catch (e) {
              // Said, not swallowed: a refusal here used to vanish and the
              // button looked dead (09.10.2026).
              setError(say(e));
            } finally {
              // Cleared by the next poll seeing running: true. Held only
              // for the gap between the click and that poll, so the button
              // cannot be pressed twice into two downloads.
              setTimeout(() => setCoreBusy(false), 3000);
            }
          }}
        >
          {dl?.running ? t("app.coreDownloadingShort") : t("app.coreDownload")}
        </button>
      </div>
    )}


    {/* A newer XiumBrowser. The check used to sit behind a button on the About
        screen, so nobody saw a release unless they went looking: the
        owner ran 0.2.10 for a week of releases and asked why the
        application never said (08.10.2026). Checked at start and every
        six hours; dismissed per version. From 0.3.0 the button installs a
        signed build and restarts; a release without one falls back to the
        download link. See src-tauri/update.rs. */}
    {update && update.status === "available" && update.latest !== dismissedUpdate && (
      <div className="notice" role="status">
        <div style={{ flex: 1 }}>
          <strong>{t("app.updateAvailable", { version: (update.latest ?? "").replace(/^v/, ""), current: update.current })}</strong>
          <div className="muted" style={{ marginTop: "var(--s-1)" }}>
            {installing
              ? installing.stage === "downloading" && installing.total
                ? t("app.updateStage.downloading", {
                    percent: Math.min(100, Math.round((installing.received / installing.total) * 100)),
                  })
                : t(`app.updateStage.${installing.stage === "downloading" ? "downloadingNoSize" : installing.stage}`)
              : installError ?? t("app.updateHow")}
          </div>
        </div>
        {update.url && (
          <button className="ghost" onClick={() => void api.openUrl(update.url!)}>
            {t("app.updateNotes")}
          </button>
        )}
        {installError && (update.download ?? update.url) && (
          <button className="ghost" onClick={() => void api.openUrl(update.download ?? update.url!)}>
            {t("app.updateDownload")}
          </button>
        )}
        <button className="primary" disabled={!!installing} onClick={() => void installUpdate()}>
          {t("app.updateInstall")}
        </button>
        <button
          className="ghost"
          disabled={!!installing}
          onClick={() => dismissUpdate(update.latest)}
        >
          {t("app.updateLater")}
        </button>
      </div>
    )}

    {/* Recovery (docs/25): an attempt to recover an account in this
        team, for the owner and admins who can cancel it, and the owner's
        reminder to make a recovery key. */}
    {me && shell?.mode === "team" && (
      <RecoveryBanners
        me={me}
        onOpenSettings={() => onOpenSettings("team")}
      />
    )}

    {/* The team server behind the newest release. Shown to owners and
        admins of a server we do not run, once per release; the steps are
        docs/14-team-server.md, "Обновление". */}
    {(() => {
      const latest = (update?.latest ?? update?.current ?? "").replace(/^v/, "");
      const host = (() => {
        try {
          return shell?.server_url ? new URL(shell.server_url).hostname : "";
        } catch {
          return "";
        }
      })();
      if (!me || !latest || !host || OUR_SERVERS.includes(host)) return null;
      if (me.role !== "owner" && me.role !== "admin") return null;
      if (me.server_version && !versionNewer(latest, me.server_version)) return null;
      // Without a version the server is older than 0.4.2; only worth
      // saying once a release that reports one exists.
      if (!me.server_version && !versionNewer(latest, "0.4.1")) return null;
      if (dismissedServer === latest) return null;
      return (
        <div className="notice" role="status">
          <div style={{ flex: 1 }}>
            <strong>
              {me.server_version
                ? t("app.serverUpdate", { host, version: me.server_version, latest })
                : t("app.serverUpdateUnknown", { host, latest })}
            </strong>
            <div className="muted" style={{ marginTop: "var(--s-1)" }}>{t("app.serverUpdateHow", { latest })}</div>
          </div>
          <button
            className="ghost"
            onClick={() =>
              void api.openUrl("https://github.com/wangwanjie/XiumBrowser/blob/main/docs/14-team-server.md")
            }
          >
            {t("app.serverUpdateSteps")}
          </button>
          <button
            className="ghost"
            onClick={() => dismissServer(latest)}
          >
            {t("app.updateLater")}
          </button>
        </div>
      );
    })()}

    {/* The right Chrome, an older build of it -- agent/src/main.rs,
        core_stale. Profiles keep launching; this only offers the build
        the application expects, and says what the old one lacks. A
        tester ran the 0.2.3 core for days with Chromium's icon and
        without the canvas fixes, because nothing said a newer one
        existed (02.10.2026). Same download as the bar above, on press. */}
    {shell.agent_ready && shell.core_ready && shell.core_stale && (
      <div className="notice" role="status">
        <div style={{ flex: 1 }}>
          <strong>
            {shell.core_stale.have
              ? t("app.coreStale", { have: shell.core_stale.have, need: shell.core_stale.need })
              : t("app.coreStaleUnknown", { need: shell.core_stale.need })}
          </strong>
          <div className="muted" style={{ marginTop: "var(--s-1)" }}>
            {dl?.running
              ? dl.total > 0
                ? t("app.coreDownloading", {
                    done: Math.round(dl.downloaded / 1e6).toString(),
                    total: Math.round(dl.total / 1e6).toString(),
                  })
                : t("app.coreStarting")
              : (dl?.error ?? t("app.coreStaleHow", { what: t(coreWhat(shell.core_stale.need)) }))}
          </div>
          {dl?.running && dl.total > 0 && (
            <progress
              value={dl.downloaded}
              max={dl.total}
              style={{ width: "100%", marginTop: "var(--s-1)" }}
            />
          )}
        </div>
        <button
          disabled={dl?.running || coreBusy}
          onClick={async () => {
            setCoreBusy(true);
            try {
              await api.downloadCore();
            } catch (e) {
              setError(say(e));
            } finally {
              setTimeout(() => setCoreBusy(false), 3000);
            }
          }}
        >
          {dl?.running ? t("app.coreDownloadingShort") : t("app.coreUpdate")}
        </button>
      </div>
    )}

    {shell.agent_ready && shell.core_ready && shell.core_problem && (
      <div className="notice" role="status">
        <div>
          <strong>{t("app.staleCoreVar")}</strong>
          <div className="muted" style={{ marginTop: "var(--s-1)" }}>
            {shell.core_problem}
          </div>
        </div>
      </div>
    )}

    {notice && (
      <div className="notice infoBar" role="status">
        {notice.text}
        <button className="ghost" onClick={() => setNotice(null)}>
          {t("app.dismiss")}
        </button>
      </div>
    )}

    {error && (
      <div className="notice" role="status">
        {error}
        {noProxyFor && (
          <button
            className="primary"
            onClick={() => {
              onOpenProxySettings(noProxyFor);
              setError(null);
              setNoProxyFor(null);
            }}
          >
            {t("app.openProxySettings")}
          </button>
        )}
        <button className="ghost" onClick={() => { setError(null); setNoProxyFor(null); }}>
          {t("app.dismiss")}
        </button>
      </div>
    )}

    </div>  );
}
