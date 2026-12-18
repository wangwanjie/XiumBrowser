// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, isDesktop, type Profile, type Shell } from "../api";
import { useI18n } from "../i18n";
import { buildNativeMenu, workspaceReady } from "../nativeMenu";
import { byKey, isOpenHere, profileKey, type ActionContext } from "../profileActions";
import type { View } from "../views";
import type { useProfileOps } from "./useProfileOps";

/** 菜单里需要界面配合的动作，由 App 提供（都是现成的状态切换）。 */
export interface NativeMenuHandlers {
  view: (v: View) => void;
  newProfile: () => void;
  addMany: () => void;
  importCsv: () => void;
  importAntidetect: () => void;
  importProject: () => void;
  settings: (tab: "general" | "about") => void;
  palette: () => void;
  refresh: () => void;
  /** 菜单「检查更新…」：手动检查，结果（新版本 / 已是最新 / 失败）显示在更新窗口里。 */
  checkUpdates: () => void;
}

interface Deps {
  shell: Shell | null;
  /** App 当前列表里的行。选中项目时只是该项目的行。 */
  profiles: Profile[];
  shared: Profile[];
  /** 是否按项目筛选：是的话「本机已打开」「最近使用」要另取全部环境。 */
  scoped: boolean;
  ctx: Omit<ActionContext, "pending">;
  ops: ReturnType<typeof useProfileOps>;
  /** CSV 与其他反检测导入是否可用。 */
  imports: boolean;
  run: NativeMenuHandlers;
}

/** 选中项目时，单独取全部环境的间隔。App 自己每 5 秒刷新当前列表，这里放慢一些。 */
const SCOPED_POLL_MS = 10_000;

/** 原生菜单栏、状态栏图标与 Dock 右键菜单。
 *
 *  每次渲染算出整份菜单状态，和上次推送的不同才推给 Rust（set_native_menu），
 *  Rust 重建菜单；点击回来的事件（menu://navigate、menu://action）在这里分发：
 *  打开、关闭环境走 useProfileOps，与行按钮、命令面板同一套判定和防重。 */
export function useNativeMenu(deps: Deps) {
  const { t } = useI18n();
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const ready = workspaceReady(deps.shell);

  // 选中项目时 App 的列表只有该项目，菜单要的是本机全部环境：另取一份。
  const [allRows, setAllRows] = useState<Profile[] | null>(null);
  useEffect(() => {
    if (!isDesktop || !ready || !deps.scoped) {
      setAllRows(null);
      return;
    }
    let off = false;
    const tick = () => {
      api.profiles().then(
        (rows) => {
          if (!off) {
            setAllRows(rows);
          }
        },
        () => {},
      );
    };
    tick();
    const timer = setInterval(tick, SCOPED_POLL_MS);
    return () => {
      off = true;
      clearInterval(timer);
    };
  }, [ready, deps.scoped]);

  const rows = [...(deps.scoped && allRows ? allRows : deps.profiles), ...deps.shared];
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  const payload = buildNativeMenu({ shell: deps.shell, rows, ctx: deps.ctx, t, imports: deps.imports });
  const pushed = useRef<string>("");
  const json = JSON.stringify(payload);
  useEffect(() => {
    // 外壳状态还没拿到时不推：Rust 保持系统默认菜单，避免先画一份空的再闪一下。
    if (!isDesktop || !deps.shell || json === pushed.current) {
      return;
    }
    pushed.current = json;
    void api.setNativeMenu(JSON.parse(json)).catch(() => {
      // 推送失败（旧版外壳没有这个命令）时下次渲染再试。
      pushed.current = "";
    });
  }, [json, deps.shell]);

  useEffect(() => {
    if (!isDesktop) {
      return;
    }
    const find = (key: string | null | undefined): Profile | undefined =>
      key ? byKey(rowsRef.current).get(key) : undefined;

    /** 从托盘或 Dock 打开环境：成功时不打扰；没打开（缺代理、被占用等）就把主窗口叫出来，
     *  错误栏在那里。 */
    const openFromMenu = async (p: Profile) => {
      const d = depsRef.current;
      await d.ops.open(p);
      // 等这次刷新渲染进 rowsRef 再判断。
      setTimeout(() => {
        const now = find(profileKey(p));
        const ctx = depsRef.current.ctx;
        if (!now || !isOpenHere(now, ctx)) {
          void api.showMainWindow().catch(() => {});
        }
      }, 300);
    };

    const offNav = listen<string>("menu://navigate", (e) => {
      depsRef.current.run.view(e.payload as View);
    });
    const offAction = listen<{ action: string; key: string | null }>("menu://action", (e) => {
      const d = depsRef.current;
      const { action, key } = e.payload;
      // 未就绪（未登录等）时与环境相关的动作都不执行；菜单里这些项本来也是灰的。
      const needsReady = action !== "settings" && action !== "checkUpdates";
      if (needsReady && !workspaceReady(d.shell)) {
        return;
      }
      switch (action) {
        case "newProfile": {
          d.run.newProfile();
          break;
        }
        case "addMany": {
          d.run.addMany();
          break;
        }
        case "importCsv": {
          if (d.imports) {
            d.run.importCsv();
          }
          break;
        }
        case "importAntidetect": {
          if (d.imports) {
            d.run.importAntidetect();
          }
          break;
        }
        case "importProject": {
          try {
            d.run.importProject();
          } catch {
            // App 停在登录、注册等分支时，主界面里的 importProject 还没定义；此时无从导入，忽略。
          }
          break;
        }
        case "settings": {
          d.run.settings("general");
          break;
        }
        case "checkUpdates": {
          // 手动检查：有新版本弹更新窗口，没有则提示「已是最新版本」。
          d.run.checkUpdates();
          break;
        }
        case "palette": {
          d.run.palette();
          break;
        }
        case "refresh": {
          d.run.refresh();
          break;
        }
        case "open": {
          const p = find(key);
          if (p) {
            void openFromMenu(p);
          }
          break;
        }
        case "close": {
          const p = find(key);
          if (p) {
            void d.ops.stop(p);
          }
          break;
        }
        case "closeAll": {
          const targets = rowsRef.current.filter((p) => isOpenHere(p, d.ctx));
          if (targets.length > 0) {
            void d.ops.closeMany(targets);
          }
          break;
        }
        default: {
          break;
        }
      }
    });
    return () => {
      void offNav.then((off) => off());
      void offAction.then((off) => off());
    };
  }, []);
}
