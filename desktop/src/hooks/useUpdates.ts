// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, type UpdateProgress } from "../api";
import type { Key } from "../i18n";
import { classifyUpdateFailure, type UpdateFailure } from "../workspace/updateFailure";
import {
  AUTO_DOWNLOAD_KEY,
  CHECK_INTERVAL_MS,
  SKIPPED_KEY,
  STARTUP_DELAY_MS,
  autoCheckOn,
  autoDownloadOn,
  readSkipped,
  shouldPrompt,
} from "../workspace/updatePolicy";

const FAILURE_KEY: Record<UpdateFailure, Key> = {
  download: "upd.failDownload",
  signature: "upd.failSignature",
  install: "upd.failInstall",
  other: "upd.failOther",
};

type Check = Awaited<ReturnType<typeof api.checkUpdate>>;

/** 更新窗口显示什么：有新版本、已是最新、检查失败（含尚未发布）。 */
export type UpdateDialog = { kind: "available" } | { kind: "current"; version: string } | { kind: "error"; message: string | null; unpublished: boolean };

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 隐私窗口：只在本次运行里生效 */
  }
}

/** 应用更新（Sparkle 式）：启动后延迟检查 + 定时检查、更新窗口、稍后提醒 / 跳过此版本、
 *  后台下载并在退出时安装（可选）、应用内安装与失败原因。
 *  签名校验与安装流程不变（src-tauri/update.rs）。策略判断在 workspace/updatePolicy.ts。 */
export function useUpdates(t: (key: Key, vars?: Record<string, string | number>) => string) {
  // The release feed's answer.
  const [update, setUpdate] = useState<Check | null>(null);
  // 持久化的「跳过此版本」；「稍后提醒」只记在内存里。
  const [skipped, setSkipped] = useState<string | null>(() => readSkipped(read));
  const [snoozed, setSnoozed] = useState<string | null>(null);
  const [dialog, setDialog] = useState<UpdateDialog | null>(null);
  const [checking, setChecking] = useState(false);
  // 自动下载（并在退出时安装）：默认关闭，显式打开。
  const [autoDownload, setAutoDownloadState] = useState(() => autoDownloadOn(read));
  const [staged, setStaged] = useState<string | null>(null);
  // The team server's version against the newest release, for the people
  // who can update it: owners and admins of a server that is not ours. The
  // tester who runs his own heard of server updates only when told
  // (14.10.2026). A server without `server_version` predates 0.4.2.
  const [dismissedServer, setDismissedServer] = useState<string | null>(() => read("xiumbrowser.serverUpdate.dismissed"));
  // An in-app install under way (src-tauri/update.rs), and why one stopped.
  const [installing, setInstalling] = useState<UpdateProgress | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  // 失败的类别：决定说明文字，以及是否给「重试」（签名未通过时不给，见 workspace/updateFailure.ts）。
  const [failure, setFailure] = useState<UpdateFailure | null>(null);
  // 重试没有意义、只能去发布页的原因：更新源读不到，或没有本机的签名包。
  const [manualOnly, setManualOnly] = useState<"feed_unavailable" | "no_signed_update" | null>(null);
  // 因为有环境在运行而没装：窗口给「关闭全部环境后更新」。
  const [needsClose, setNeedsClose] = useState(false);
  // 失败前最后看到的阶段（轮询所得），用于区分下载中断与安装未完成。
  const lastStage = useRef<string | null>(null);

  // 定时器里读最新值，避免闭包拿到旧状态。
  const skippedRef = useRef(skipped);
  skippedRef.current = skipped;
  const snoozedRef = useRef(snoozed);
  snoozedRef.current = snoozed;
  const installingRef = useRef(installing);
  installingRef.current = installing;
  const autoDownloadRef = useRef(autoDownload);
  autoDownloadRef.current = autoDownload;

  const stage = useCallback((r: Check) => {
    if (r.status !== "available" || r.signed === false) {
      return;
    }
    api.stageUpdate().then((v) => setStaged(v), () => {});
  }, []);

  /** 检查更新。自动检查只在值得打扰时弹窗；手动检查一定给结果（有新版本、已是最新或失败原因）。 */
  const checkNow = useCallback(
    async (manual: boolean): Promise<Check | null> => {
      if (installingRef.current) {
        return null;
      }
      if (manual) {
        setChecking(true);
      }
      let r: Check;
      try {
        r = await api.checkUpdate();
      } catch (e: any) {
        r = { current: "", latest: null, url: null, download: null, notes: null, signed: null, status: "unreachable", message: e?.message ?? String(e) };
      } finally {
        if (manual) {
          setChecking(false);
        }
      }
      setUpdate(r);
      if (manual) {
        if (r.status === "available") {
          setDialog({ kind: "available" });
        } else if (r.status === "current") {
          setDialog({ kind: "current", version: r.current });
        } else {
          setDialog({ kind: "error", message: r.message, unpublished: r.status === "unpublished" });
        }
      } else if (shouldPrompt(r, skippedRef.current, snoozedRef.current)) {
        setDialog({ kind: "available" });
      }
      // 自动下载只对没被跳过的新版本做。
      if (r.status === "available" && autoDownloadRef.current && shouldPrompt(r, skippedRef.current, null)) {
        stage(r);
      }
      return r;
    },
    [stage],
  );

  // 启动后延迟一会儿检查，之后定时检查；设置里关掉「自动检查」就一次都不发。
  useEffect(() => {
    if (!autoCheckOn(read)) {
      return;
    }
    const first = setTimeout(() => void checkNow(false), STARTUP_DELAY_MS);
    const every = setInterval(() => void checkNow(false), CHECK_INTERVAL_MS);
    return () => {
      clearTimeout(first);
      clearInterval(every);
    };
  }, [checkNow]);

  // 把「退出时安装」推给壳；已经下载好的版本也在此同步。
  useEffect(() => {
    void api.setUpdatePolicy(autoDownload).catch(() => {});
    if (autoDownload) {
      api.stagedUpdate().then(setStaged, () => {});
    }
  }, [autoDownload]);

  const setAutoDownload = (on: boolean) => {
    write(AUTO_DOWNLOAD_KEY, on ? "on" : "off");
    setAutoDownloadState(on);
    // 刚打开时，若已知有新版本就立刻开始下载。
    if (on && update?.status === "available") {
      stage(update);
    }
  };

  const installUpdate = async () => {
    if (!update) {
      return;
    }
    setInstallError(null);
    setFailure(null);
    setManualOnly(null);
    setNeedsClose(false);
    lastStage.current = "checking";
    setInstalling({ stage: "checking", received: 0, total: null, error: null });
    const poll = setInterval(() => {
      api.updateProgress().then((p) => {
        if (p.stage !== "idle" && p.stage !== "failed") {
          lastStage.current = p.stage;
        }
        setInstalling(p);
      }, () => {});
    }, 300);
    try {
      await api.installUpdate();
    } catch (e: any) {
      const code = e instanceof ApiError ? e.code : null;
      if (code === "no_signed_update" || code === "feed_unavailable") {
        // 更新源或签名包有问题：说清楚并给发布页入口，不再悄悄打开链接。
        setManualOnly(code);
        setInstallError(t(code === "feed_unavailable" ? "upd.feedUnavailable" : "upd.noSigned"));
      } else if (code === "profiles_open") {
        setNeedsClose(true);
        setInstallError(t("app.updateCloseProfiles"));
      } else {
        // 说明哪一步失败、当前版本是否保持不变，再附原因；签名校验与安装流程本身不变。
        const message = e?.message ?? String(e);
        const kind = classifyUpdateFailure(lastStage.current, message);
        setFailure(kind);
        setInstallError(`${t(FAILURE_KEY[kind])} ${t("app.updateFailed", { message })}`);
      }
      setInstalling(null);
    } finally {
      clearInterval(poll);
    }
  };

  /** 稍后提醒：本次运行里不再弹窗，活动中心保留一张提醒卡。 */
  const snooze = () => {
    if (update?.latest) {
      setSnoozed(update.latest);
    }
    setDialog(null);
  };
  /** 跳过此版本：持久化；之后自动检查不再提示它，手动检查仍可见。 */
  const skipVersion = () => {
    if (update?.latest) {
      write(SKIPPED_KEY, update.latest);
      setSkipped(update.latest);
    }
    setDialog(null);
  };
  const closeDialog = () => setDialog(null);
  const openDialog = () => {
    if (update?.status === "available") {
      setDialog({ kind: "available" });
    }
  };

  const dismissServer = (version: string) => {
    write("xiumbrowser.serverUpdate.dismissed", version);
    setDismissedServer(version);
  };
  return {
    update,
    skipped,
    snoozed,
    dialog,
    checking,
    checkNow,
    snooze,
    skipVersion,
    closeDialog,
    openDialog,
    autoDownload,
    setAutoDownload,
    staged,
    dismissedServer,
    dismissServer,
    installing,
    installError,
    installUpdate,
    failure,
    manualOnly,
    needsClose,
  };
}
