// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useState } from "react";
import { api, ApiError, type UpdateProgress } from "../api";
import type { Key } from "../i18n";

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
  const installUpdate = async () => {
    if (!update) return;
    setInstallError(null);
    setInstalling({ stage: "checking", received: 0, total: null, error: null });
    const poll = setInterval(() => {
      api.updateProgress().then(setInstalling, () => {});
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
        setInstallError(t("app.updateFailed", { message: e?.message ?? String(e) }));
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
  return { update, dismissedUpdate, dismissUpdate, dismissedServer, dismissServer, installing, installError, installUpdate };
}
