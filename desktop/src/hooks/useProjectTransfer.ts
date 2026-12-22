// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { api, type Project } from "../api";
import type { Key } from "../i18n";

type Ask = (req: { title: string; detail?: string; placeholder?: string; initial?: string; confirmLabel: string; danger?: boolean }) => Promise<string | null>;

/** 项目的导出（单个 / 全部）与导入（设置页与原生菜单调用）。从 App 原样移出（R4 让 App 不再增长）：
 *  它需要当前项目、ask() 对话框与提示栏，这些都属于主窗口。 */
export function useProjectTransfer({
  active,
  ask,
  t,
  say,
  notify,
  setError,
  reload,
}: {
  active: Project | null;
  ask: Ask;
  t: (key: Key, vars?: Record<string, string | number>) => string;
  say: (e: unknown) => string;
  notify: (text: string) => void;
  setError: (e: string | null) => void;
  reload: () => Promise<void>;
}) {
  const exportProject = async () => {
    // 导出由本机 agent 完成，只认识「在本机」的项目；团队项目在服务器上，不走这里。
    if (!active || active.origin !== "local") {
      return;
    }
    // The whole path, not a bare name: a bare name used to land in the
    // agent's working directory, where nobody would look for it. The
    // agent still sends a bare name to Downloads if one is typed.
    const file = `${active.name.replace(/[^\w.-]+/g, "-")}.xiumbrowser`;
    const where = await api.exportDir().catch(() => null);
    const path = await ask({
      title: t("ex.exportTitle"),
      detail: t("ex.exportDetail"),
      placeholder: t("ex.path"),
      initial: where?.dir ? `${where.dir}${where.sep}${file}` : file,
      confirmLabel: t("nav.export"),
    });
    if (!path) {
      return;
    }
    const pass = await ask({
      title: t("ex.passphrase"),
      detail: t("ex.exportDetail"),
      placeholder: t("ex.passphrase"),
      confirmLabel: t("nav.export"),
    });
    if (!pass) {
      return;
    }
    try {
      const r = await api.exportProject(active.id, path, pass);
      notify(t("ex.done", { kb: Math.round(r.bytes / 1024), path: r.path }));
    } catch (e) {
      setError(say(e));
    }
  };

  // Every project at once, for a backup before an update or a move. A folder
  // of ordinary .xiumbrowser files: the agent says why not one file.
  const exportAllProjects = async () => {
    const stamp = new Date().toISOString().slice(0, 10);
    const where = await api.exportDir().catch(() => null);
    const folder = `XiumBrowser-backup-${stamp}`;
    const path = await ask({
      title: t("ex.exportAllTitle"),
      detail: t("ex.exportAllDetail"),
      placeholder: t("ex.folder"),
      initial: where?.dir ? `${where.dir}${where.sep}${folder}` : folder,
      confirmLabel: t("ex.exportAllConfirm"),
    });
    if (!path) {
      return;
    }
    const pass = await ask({
      title: t("ex.passphrase"),
      detail: t("ex.exportDetail"),
      placeholder: t("ex.passphrase"),
      confirmLabel: t("ex.exportAllConfirm"),
    });
    if (!pass) {
      return;
    }
    try {
      const r = await api.exportAllProjects(path, pass);
      notify(
        t("ex.doneAll", {
          projects: r.projects,
          profiles: r.profiles,
          mb: Math.max(1, Math.round(r.bytes / 1048576)),
          path: r.path,
        }),
      );
    } catch (e) {
      setError(say(e));
    }
  };

  const importProject = async () => {
    const path = await ask({
      title: t("ex.importTitle"),
      detail: t("ex.importDetail"),
      placeholder: t("ex.path"),
      confirmLabel: t("nav.import"),
    });
    if (!path) {
      return;
    }
    const pass = await ask({
      title: t("ex.passphrase"),
      placeholder: t("ex.passphrase"),
      confirmLabel: t("nav.import"),
    });
    if (!pass) {
      return;
    }
    try {
      const r = await api.importProject(path, pass);
      // 导入的是“全部导出”的文件夹时会建出多个项目，提示里说明项目数。
      notify(
        r.projects > 1
          ? t("ex.importedAll", { projects: r.projects, n: r.profiles })
          : t("ex.imported", { n: r.profiles }),
      );
      await reload();
    } catch (e) {
      setError(say(e));
    }
  };

  return { exportProject, exportAllProjects, importProject };
}
