// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useRef, useState } from "react";
import { api, ApiError, type UpdateProgress } from "../api";
import type { Key } from "../i18n";
import { classifyUpdateFailure, type UpdateFailure } from "../workspace/updateFailure";

const FAILURE_KEY: Record<UpdateFailure, Key> = {
  download: "upd.failDownload",
  signature: "upd.failSignature",
  install: "upd.failInstall",
  other: "upd.failOther",
};

/** 应用更新：检查、按版本记住「稍后」、应用内安装与失败原因。从 App 原样移出，
 *  签名与验证流程不变（src-tauri/update.rs）。 */
export function useUpdates(t: (key: Key, vars?: Record<string, string | number>) => string) {
  // The release feed's answer, and the version the operator said "later" to.
  const [update, setUpdate] = useState<Awaited<ReturnType<typeof api.checkUpdate>> | null>(null);
  const [dismissedUpdate, setDismissedUpdate] = useState<string | null>(() => {
    try {
      return localStorage.getItem("xiumbrowser.update.dismissed");
    } catch {
      return null;
    }
  });
  // The team server's version against the newest release, for the people
  // who can update it: owners and admins of a server that is not ours. The
  // tester who runs his own heard of server updates only when told
  // (14.10.2026). A server without `server_version` predates 0.4.2.
  const [dismissedServer, setDismissedServer] = useState<string | null>(() => {
    try {
      return localStorage.getItem("xiumbrowser.serverUpdate.dismissed");
    } catch {
      return null;
    }
  });
  // An in-app install under way (src-tauri/update.rs), and why one stopped.
  const [installing, setInstalling] = useState<UpdateProgress | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  // 失败的类别：决定说明文字，以及是否给「重试」（签名未通过时不给，见 workspace/updateFailure.ts）。
  const [failure, setFailure] = useState<UpdateFailure | null>(null);
  // 失败前最后看到的阶段（轮询所得），用于区分下载中断与安装未完成。
  const lastStage = useRef<string | null>(null);
  const installUpdate = async () => {
    if (!update) return;
    setInstallError(null);
    setFailure(null);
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
      if (code === "no_signed_update") {
        // A release without a signed build: the link, as before 0.3.0.
        void api.openUrl(update.download ?? update.url ?? "");
      } else if (code === "profiles_open") {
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
  useEffect(() => {
    let off = false;
    try {
      off = localStorage.getItem("xiumbrowser.update.auto") === "off";
    } catch {
      /* default: on */
    }
    if (off) return;
    const check = () => api.checkUpdate().then(setUpdate, () => {});
    void check();
    const every = setInterval(check, 6 * 60 * 60 * 1000);
    return () => clearInterval(every);
  }, []);

  const dismissUpdate = (version: string | null) => {
    try {
      localStorage.setItem("xiumbrowser.update.dismissed", version ?? "");
    } catch {
      /* a private window: dismissed for this session only */
    }
    setDismissedUpdate(version);
  };
  const dismissServer = (version: string) => {
    try {
      localStorage.setItem("xiumbrowser.serverUpdate.dismissed", version);
    } catch {
      /* a private window: dismissed for this session only */
    }
    setDismissedServer(version);
  };
  return { update, dismissedUpdate, dismissUpdate, dismissedServer, dismissServer, installing, installError, installUpdate, failure };
}
