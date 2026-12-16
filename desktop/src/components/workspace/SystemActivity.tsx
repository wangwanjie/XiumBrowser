// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Me, type Shell } from "../../api";
import { languageNames, useI18n, type Key } from "../../i18n";
import { OUR_SERVERS, versionNewer } from "../../defaults";
import type { useUpdates } from "../../hooks/useUpdates";
import { nextRecoveredAt, placeNotices, systemEntries, type SystemEntry } from "../../workspace/notices";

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

type Updates = ReturnType<typeof useUpdates>;

/** 团队服务器是否有更新可提醒：只对我们不托管的服务器的所有者与管理员，按版本「稍后」。
 *  The steps are docs/14-team-server.md, "Обновление". */
export function serverUpdateDue(me: Me | null, shell: Shell | null, updates: Updates): { host: string; latest: string; version: string | null } | null {
  const { update, dismissedServer } = updates;
  const latest = (update?.latest ?? update?.current ?? "").replace(/^v/, "");
  let host = "";
  try {
    host = shell?.server_url ? new URL(shell.server_url).hostname : "";
  } catch {
    host = "";
  }
  if (!me || !latest || !host || OUR_SERVERS.includes(host)) {
    return null;
  }
  if (me.role !== "owner" && me.role !== "admin") {
    return null;
  }
  if (me.server_version && !versionNewer(latest, me.server_version)) {
    return null;
  }
  // Without a version the server is older than 0.4.2; only worth saying once
  // a release that reports one exists.
  if (!me.server_version && !versionNewer(latest, "0.4.1")) {
    return null;
  }
  if (dismissedServer === latest) {
    return null;
  }
  return { host, latest, version: me.server_version ?? null };
}

/** 系统活动（Agent、内核、应用与服务器更新）的分类与共享状态（docs/27 A11）。
 *  全局提示区与活动中心都读它，同一组事实只得出一种放置。 */
export function useSystemActivity({ shell, me, updates }: { shell: Shell | null; me: Me | null; updates: Updates }) {
  // 壳尚未就绪（启动画面）时按「一切正常」处理：此时没有可放置的提示。
  const agentReady = shell?.agent_ready ?? true;
  // Held only between the click and the first poll that sees the download
  // running, so one button press cannot become two downloads.
  const [coreBusy, setCoreBusy] = useState(false);
  // Agent 从断连中恢复的时间：恢复后在活动中心「已结束」里保留一段时间，然后收敛消失。
  const agent = useRef<{ ready: boolean | null; recoveredAt: number | null }>({ ready: null, recoveredAt: null });
  const [recoveredAt, setRecoveredAt] = useState<number | null>(null);
  useEffect(() => {
    const at = nextRecoveredAt(agent.current, agentReady, Date.now());
    agent.current = { ready: agentReady, recoveredAt: at };
    setRecoveredAt(at);
  }, [agentReady]);
  // 「已恢复」到期后从列表消失。
  useEffect(() => {
    if (recoveredAt === null) {
      return;
    }
    const timer = setTimeout(() => {
      agent.current = { ...agent.current, recoveredAt: null };
      setRecoveredAt(null);
    }, 5 * 60_000);
    return () => clearTimeout(timer);
  }, [recoveredAt]);

  const { update, dismissedUpdate, installing, installError } = updates;
  const appUpdate: "none" | "available" | "installing" | "failed" =
    update && update.status === "available" && update.latest !== dismissedUpdate
      ? installing
        ? "installing"
        : installError
          ? "failed"
          : "available"
      : "none";
  const server = serverUpdateDue(me, shell, updates);
  const dl = shell?.core_download ?? null;
  const entries = useMemo(
    () =>
      systemEntries({
        agentReady,
        coreReady: shell?.core_ready ?? true,
        coreDownloading: !!dl?.running,
        coreStale: !!shell?.core_stale,
        coreVar: !!shell?.core_problem,
        appUpdate,
        serverUpdate: server !== null,
        agentRecoveredAt: recoveredAt,
      }),
    [agentReady, shell?.core_ready, dl?.running, shell?.core_stale, shell?.core_problem, appUpdate, server !== null, recoveredAt],
  );
  const placed = useMemo(() => placeNotices(entries), [entries]);
  return { entries, placed, coreBusy, setCoreBusy, recoveredAt, server };
}

export type SystemActivity = ReturnType<typeof useSystemActivity>;

/** 一条系统活动：全局位置（阻断项）与活动中心共用同一渲染，按钮与原提示条相同。 */
export function SystemCard({
  entry,
  sys,
  shell,
  updates,
  setError,
  onRecheck,
  className,
}: {
  entry: SystemEntry;
  sys: SystemActivity;
  shell: Shell;
  updates: Updates;
  setError: (e: string | null) => void;
  /** Agent 断连时的「重新检查」：立即探测一次壳（壳负责重启 Agent）。 */
  onRecheck: () => void;
  className?: string;
}) {
  const { t, say, resolved } = useI18n();
  const dl = shell.core_download ?? null;
  const { coreBusy, setCoreBusy } = sys;
  const { update, installing, installError, installUpdate, dismissUpdate, dismissServer, failure } = updates;

  // A button rather than a command to paste. The browser is a second, 134 MB
  // download — that split is deliberate and stays. Only ever on press: an
  // anti-detect browser that phones a known host at a predictable time is a
  // beacon. See agent/src/core_download.rs.
  const download = async () => {
    setCoreBusy(true);
    try {
      await api.downloadCore();
    } catch (e) {
      // Said, not swallowed: a refusal here used to vanish and the button
      // looked dead (09.10.2026).
      setError(say(e));
    } finally {
      // Cleared by the next poll seeing running: true. Held only for the gap
      // between the click and that poll, so the button cannot be pressed twice.
      setTimeout(() => setCoreBusy(false), 3000);
    }
  };
  const progressText = dl?.running
    ? dl.total > 0
      ? t("app.coreDownloading", { done: Math.round(dl.downloaded / 1e6).toString(), total: Math.round(dl.total / 1e6).toString() })
      : t("app.coreStarting")
    : null;
  const progressBar = dl?.running && dl.total > 0 ? <progress value={dl.downloaded} max={dl.total} className="sysProgress" /> : null;
  const cls = `notice sysCard${className ? ` ${className}` : ""}`;

  switch (entry.kind) {
    case "agentDown":
      return (
        <div className={`${cls} warnBar`} role="status" data-sys="agentDown">
          <div className="sysText">
            <strong>{t("app.agentDown")}</strong>
          </div>
          <button className="ghost" onClick={onRecheck}>
            {t("act.recheck")}
          </button>
        </div>
      );
    case "agentRecovered":
      return (
        <div className={cls} role="status" data-sys="agentRecovered">
          <div className="sysText">
            {t("act.agentRecovered", {
              time: new Date(sys.recoveredAt ?? Date.now()).toLocaleTimeString(languageNames[resolved].tag, { hour: "2-digit", minute: "2-digit" }),
            })}
          </div>
        </div>
      );
    case "coreMissing":
      // Shown before anything is attempted, not after Launch fails: the
      // application is one download and the browser is another.
      return (
        <div className={`${cls} warnBar`} role="status" data-sys="coreMissing">
          <div className="sysText">
            <strong>
              {shell.core_outdated
                ? t("app.coreOutdated", { have: shell.core_outdated.have.split(".")[0], need: String(shell.core_outdated.need) })
                : t("app.noCore")}
            </strong>
            <div className="muted">
              {progressText ?? dl?.error ?? (shell.core_outdated ? t("app.coreOutdatedHow") : null) ?? shell.core_problem ?? t("app.noCoreHow")}
            </div>
            {progressBar}
          </div>
          <button disabled={dl?.running || coreBusy} onClick={() => void download()}>
            {dl?.running ? t("app.coreDownloadingShort") : t("app.coreDownload")}
          </button>
        </div>
      );
    case "coreStale":
    case "coreDownload":
      // The right Chrome, an older build of it (agent/src/main.rs, core_stale).
      // Profiles keep launching; this only offers the build the application expects.
      return (
        <div className={cls} role="status" data-sys={entry.kind}>
          <div className="sysText">
            <strong>
              {shell.core_stale
                ? shell.core_stale.have
                  ? t("app.coreStale", { have: shell.core_stale.have, need: shell.core_stale.need })
                  : t("app.coreStaleUnknown", { need: shell.core_stale.need })
                : t("app.coreDownloadingShort")}
            </strong>
            <div className="muted">
              {progressText ?? dl?.error ?? (shell.core_stale ? t("app.coreStaleHow", { what: t(coreWhat(shell.core_stale.need)) }) : null)}
            </div>
            {progressBar}
          </div>
          {shell.core_stale && (
            <button disabled={dl?.running || coreBusy} onClick={() => void download()}>
              {dl?.running ? t("app.coreDownloadingShort") : t("app.coreUpdate")}
            </button>
          )}
        </div>
      );
    case "coreVar":
      return (
        <div className={cls} role="status" data-sys="coreVar">
          <div className="sysText">
            <strong>{t("app.staleCoreVar")}</strong>
            <div className="muted">{shell.core_problem}</div>
          </div>
        </div>
      );
    case "appUpdate":
      if (!update) {
        return null;
      }
      // A newer XiumBrowser, checked at start and every six hours; dismissed per
      // version. The button installs a signed build and restarts (src-tauri/update.rs).
      return (
        <div className={cls} role="status" data-sys="appUpdate">
          <div className="sysText">
            <strong>{t("app.updateAvailable", { version: (update.latest ?? "").replace(/^v/, ""), current: update.current })}</strong>
            <div className="muted">
              {installing
                ? installing.stage === "downloading" && installing.total
                  ? t("app.updateStage.downloading", { percent: Math.min(100, Math.round((installing.received / installing.total) * 100)) })
                  : t(`app.updateStage.${installing.stage === "downloading" ? "downloadingNoSize" : installing.stage}`)
                : (installError ?? t("app.updateHow"))}
            </div>
            {installing?.stage === "downloading" && installing.total ? <progress value={installing.received} max={installing.total} className="sysProgress" /> : null}
          </div>
          <div className="sysActions">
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
            {/* 失败后同一个按钮重试（下载中断、安装未完成）；签名未通过时不再提供重试，只留手动下载核对。 */}
            {failure !== "signature" && (
              <button className="primary" disabled={!!installing} onClick={() => void installUpdate()}>
                {installError ? t("upd.retry") : t("app.updateInstall")}
              </button>
            )}
            <button className="ghost" disabled={!!installing} onClick={() => dismissUpdate(update.latest)}>
              {t("app.updateLater")}
            </button>
          </div>
        </div>
      );
    case "serverUpdate": {
      const s = sys.server;
      if (!s) {
        return null;
      }
      return (
        <div className={cls} role="status" data-sys="serverUpdate">
          <div className="sysText">
            <strong>
              {s.version
                ? t("app.serverUpdate", { host: s.host, version: s.version, latest: s.latest })
                : t("app.serverUpdateUnknown", { host: s.host, latest: s.latest })}
            </strong>
            <div className="muted">{t("app.serverUpdateHow", { latest: s.latest })}</div>
          </div>
          <div className="sysActions">
            <button className="ghost" onClick={() => void api.openUrl("https://github.com/wangwanjie/XiumBrowser/blob/main/docs/14-team-server.md")}>
              {t("app.serverUpdateSteps")}
            </button>
            <button className="ghost" onClick={() => dismissServer(s.latest)}>
              {t("app.updateLater")}
            </button>
          </div>
        </div>
      );
    }
    default:
      return null;
  }
}
