// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useRef, useState } from "react";
import { api, type Profile, type Project } from "../api";
import type { Key } from "../i18n";

type Ask = (req: { title: string; detail?: string; placeholder?: string; initial?: string; confirmLabel: string; danger?: boolean; choices?: { value: string; label: string; detail: string }[] }) => Promise<string | null>;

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
  onExported,
}: {
  active: Project | null;
  ask: Ask;
  t: (key: Key, vars?: Record<string, string | number>) => string;
  say: (e: unknown) => string;
  /** null 收起提示。 */
  notify: (text: string | null) => void;
  setError: (e: string | null) => void;
  reload: () => Promise<void>;
  /** 所选环境导出成功后（清空勾选）。 */
  onExported: () => void;
}) {
  const running = useRef(false);
  /** 进度 0–100；没有在导出或导入时为 null。 */
  const [transferPct, setTransferPct] = useState<number | null>(null);

  /** 执行一次导出或导入，期间显示进度。同时只有一个：可能要几分钟，没有任何反馈的窗口
   *  会让人再点一次，或重启 XiumBrowser 而中断导出。 */
  const transfer = async (work: () => Promise<string>) => {
    if (running.current) {
      return;
    }
    running.current = true;
    setError(null);
    notify(t("ex.working"));
    setTransferPct(0);
    const poll = setInterval(() => {
      api.transferProgress().then(
        (r) => {
          // 结束之后才到的回答不能把进度条带回来；进度也不倒退。
          const pct = r.percent;
          if (running.current && pct !== null) {
            setTransferPct((was) => Math.max(was ?? 0, pct));
          }
        },
        () => {},
      );
    }, 700);
    try {
      notify(await work());
    } catch (e) {
      notify(null);
      setError(say(e));
    } finally {
      running.current = false;
      clearInterval(poll);
      setTransferPct(null);
    }
  };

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
    await transfer(async () => {
      const r = await api.exportProject(active.id, path, pass);
      return t("ex.done", { kb: Math.round(r.bytes / 1024), path: r.path });
    });
  };

  // 列表里勾选的环境导出成一个文件，用普通导入即可打开。
  const exportChosen = async (list: Profile[]) => {
    const stem = list.length === 1 ? list[0].name : `${list.length}-profiles`;
    // 任何文字都保留：中文名也是名字。
    const safe = stem.replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^[-.]+|[-.]+$/g, "");
    const file = `${safe || "profiles"}.xiumbrowser`;
    const where = await api.exportDir().catch(() => null);
    // 按钮文字去掉省略号：对话框就是它承诺的那一步。
    const title = t("bar.exportSelected", { n: list.length }).replace(/\s*…$/, "");
    const path = await ask({
      title,
      detail: t("ex.exportDetail"),
      placeholder: t("ex.path"),
      initial: where?.dir ? `${where.dir}${where.sep}${file}` : file,
      confirmLabel: title,
    });
    if (!path) {
      return;
    }
    const pass = await ask({
      title: t("ex.passphrase"),
      detail: t("ex.exportDetail"),
      placeholder: t("ex.passphrase"),
      confirmLabel: title,
    });
    if (!pass) {
      return;
    }
    await transfer(async () => {
      const r = await api.exportProfiles(list.map((p) => p.id), path, pass);
      onExported();
      return t("ex.done", { kb: Math.round(r.bytes / 1024), path: r.path });
    });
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
    await transfer(async () => {
      const r = await api.exportAllProjects(path, pass);
      return t("ex.doneAll", {
        projects: r.projects,
        profiles: r.profiles,
        mb: Math.max(1, Math.round(r.bytes / 1048576)),
        path: r.path,
      });
    });
  };

  /** `from`：自动备份的文件夹。从那里导入时默认是「放回原处」。 */
  const importProject = async (from?: string) => {
    const path = await ask({
      title: t("ex.importTitle"),
      detail: t("ex.importDetail"),
      placeholder: t("ex.path"),
      initial: from,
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
    const how = await ask({
      title: t("ex.modeTitle"),
      choices: [
        { value: "new", label: t("ex.modeNew"), detail: t("ex.modeNewHint") },
        { value: "replace", label: t("ex.modeReplace"), detail: t("ex.modeReplaceHint") },
      ],
      initial: from === undefined ? "new" : "replace",
      confirmLabel: t("nav.import"),
    });
    if (!how) {
      return;
    }
    await transfer(async () => {
      if (how === "replace") {
        const r = await api.importOver(path, pass);
        await reload();
        // 名单完整列出：这些环境需要人工查看。
        if (r.failed.length > 0) {
          setError(t("ex.replacedFailed", { names: r.failed.join("; ") }));
        }
        return [
          t("ex.replaced", { r: r.replaced, a: r.added }),
          r.open.length > 0 && t("ex.replacedOpen", { names: r.open.join(", ") }),
          r.trashed.length > 0 && t("ex.replacedTrash", { names: r.trashed.join(", ") }),
        ]
          .filter(Boolean)
          .join(" ");
      }
      const r = await api.importProject(path, pass);
      await reload();
      // 导入的是“全部导出”的文件夹时会建出多个项目，提示里说明项目数。
      return r.projects > 1
        ? t("ex.importedAll", { projects: r.projects, n: r.profiles })
        : t("ex.imported", { n: r.profiles });
    });
  };

  return { exportProject, exportChosen, exportAllProjects, importProject, transferPct };
}
