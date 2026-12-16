// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { useI18n } from "./i18n";
import { api, ApiError, type Profile } from "./api";
import { Login } from "./components/Login";
import { useAsk } from "./components/Ask";
import { CommandPalette, type Command } from "./components/CommandPalette";
import { ProfileTable } from "./components/ProfileTable";
import { ProfilesEmpty, SharedProfiles } from "./components/ProfileListStates";
import { byKey, isOpenHere, planBatch, profileKey, profileState, type ActionContext, type ProfileKey } from "./profileActions";
import { profileCommands } from "./profileCommands";
import { filterProfiles } from "./profileFilter";
import { useProfileSelection } from "./hooks/useProfileSelection";
import { useProfileOps } from "./hooks/useProfileOps";
import { ServerSetup } from "./components/ServerSetup";
import { Enrol } from "./components/Enrol";
import { Signup } from "./components/Signup";
import { Sidebar, type View } from "./components/Sidebar";
import { useTheme } from "./theme";
import { exitSharing } from "./consistency";
import { proxyActionKey } from "./proxyAction";
import { TitleRow } from "./components/workspace/TitleRow";
import { BulkBar } from "./components/workspace/BulkBar";
import { ProfilesToolbar } from "./components/workspace/ProfilesToolbar";
import { StatusFooter } from "./components/workspace/StatusFooter";
import { AppNotices } from "./components/workspace/AppNotices";
import { inspectorPlacement, mainGutter, navLayout } from "./workspace/layout";
import { useElementSize, useWindowWidth } from "./hooks/useElementSize";
import { installOverlayRules, isComposing } from "./workspace/overlay";
import { Inspector } from "./components/workspace/Inspector";
import type { Density } from "./workspace/virtual";
import { useWorkspaceData } from "./hooks/useWorkspaceData";
import { useBackgroundActivity } from "./hooks/useBackgroundActivity";
import { useUpdates } from "./hooks/useUpdates";
import { useProxyActions } from "./hooks/useProxyActions";
import { useNativeMenu } from "./hooks/useNativeMenu";
import { profileDiagnosis } from "./proxyDiagnostics";

// ── 按需加载的页面与对话框（R3 切页提速）──
// 环境页常驻；其余页面与对话框拆成独立代码块，首次打开时才解析执行，
// 启动后在空闲时预取，第一次切过去也不必等待。
const loaders = {
  Proxies: () => import("./components/Proxies").then((m) => ({ default: m.Proxies })),
  ExtensionsView: () => import("./components/ExtensionsView").then((m) => ({ default: m.ExtensionsView })),
  BookmarksView: () => import("./components/BookmarksView").then((m) => ({ default: m.BookmarksView })),
  AutomationsView: () => import("./components/AutomationsView").then((m) => ({ default: m.AutomationsView })),
  AssistantsView: () => import("./components/AssistantsView").then((m) => ({ default: m.AssistantsView })),
  Users: () => import("./components/Users").then((m) => ({ default: m.Users })),
  Trash: () => import("./components/Trash").then((m) => ({ default: m.Trash })),
  Settings: () => import("./components/Settings").then((m) => ({ default: m.Settings })),
  ProfileDialog: () => import("./components/ProfileDialog").then((m) => ({ default: m.ProfileDialog })),
  BulkProfiles: () => import("./components/BulkProfiles").then((m) => ({ default: m.BulkProfiles })),
  CsvImport: () => import("./components/CsvImport").then((m) => ({ default: m.CsvImport })),
  AntidetectImport: () => import("./components/AntidetectImport").then((m) => ({ default: m.AntidetectImport })),
  Cookies: () => import("./components/Cookies").then((m) => ({ default: m.Cookies })),
  WarmDialog: () => import("./components/WarmDialog").then((m) => ({ default: m.WarmDialog })),
  NetworkReport: () => import("./components/NetworkReport").then((m) => ({ default: m.NetworkReport })),
  Extensions: () => import("./components/Extensions").then((m) => ({ default: m.Extensions })),
  ShareDialog: () => import("./components/ShareDialog").then((m) => ({ default: m.ShareDialog })),
};
/** React.lazy 的包装：预取完成后直接渲染真实组件，不再经过 Suspense，
 *  已预取的页面第一次切过去也是同步绘制（lazy 自身即使模块已加载也会挂起一帧）。 */
function lazyView<P extends object>(loader: () => Promise<{ default: ComponentType<P> }>): ComponentType<P> & { preload: () => Promise<unknown> } {
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<{ default: ComponentType<P> }> | null = null;
  const load = () => {
    pending ??= loader().then((m) => {
      loaded = m.default;
      return m;
    });
    return pending;
  };
  const Lazy = lazy(load);
  const View = (props: P) => {
    const C = loaded;
    return C ? <C {...props} /> : <Lazy {...props} />;
  };
  View.preload = () => load();
  return View;
}
const Proxies = lazyView(loaders.Proxies);
const ExtensionsView = lazyView(loaders.ExtensionsView);
const BookmarksView = lazyView(loaders.BookmarksView);
const AutomationsView = lazyView(loaders.AutomationsView);
const AssistantsView = lazyView(loaders.AssistantsView);
const Users = lazyView(loaders.Users);
const Trash = lazyView(loaders.Trash);
const Settings = lazyView(loaders.Settings);
const ProfileDialog = lazyView(loaders.ProfileDialog);
const BulkProfiles = lazyView(loaders.BulkProfiles);
const CsvImport = lazyView(loaders.CsvImport);
const AntidetectImport = lazyView(loaders.AntidetectImport);
const Cookies = lazyView(loaders.Cookies);
const WarmDialog = lazyView(loaders.WarmDialog);
const NetworkReport = lazyView(loaders.NetworkReport);
const Extensions = lazyView(loaders.Extensions);
const ShareDialog = lazyView(loaders.ShareDialog);
const lazyViews = [Proxies, ExtensionsView, BookmarksView, AutomationsView, AssistantsView, Users, Trash, Settings, ProfileDialog, BulkProfiles, CsvImport, AntidetectImport, Cookies, WarmDialog, NetworkReport, Extensions, ShareDialog];

/** 页面级加载占位：空白、不闪烁；`data-view-loading` 供切页测量识别。 */
function Lazy({ children }: { children: ReactNode }) {
  return <Suspense fallback={<div className="viewLoading" data-view-loading />}>{children}</Suspense>;
}

export function App() {
  // Redeeming an invitation is reachable from the sign-in screen and, unlike
  // it, works before this machine has a server configured — the code carries
  // the address. So it is its own state rather than a branch of `signed_in`.
  const [enrolling, setEnrolling] = useState(false);
  const [signingUp, setSigningUp] = useState(false);
  /** The profiles a share dialog is open for, or null. */
  const [sharing, setSharing] = useState<Profile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** A line of information at the top of the window, and — when it is about a
   *  launch — which profile it is about. One piece of state rather than two,
   *  so the sentence and the thing it describes cannot get out of step. */
  const [notice, setNotice] = useState<{ text: string; forProfile: string | null } | null>(null);
  // Applied at the root before anything renders, so the first paint is already
  // the right theme rather than a flash of the wrong one.
  useTheme();
  const { t, say } = useI18n();
  const { ask, dialog: askDialog } = useAsk();

  // 数据通路（壳、账号、项目、环境、共享、目录）与轮询，见 hooks/useWorkspaceData.ts。
  const data = useWorkspaceData({
    say,
    setError,
    // A launch notice outlives its launch by exactly one poll: a profile that
    // has left the list, or is no longer open here, clears it.
    onRefreshed: (rows, current, who) =>
      setNotice((n) => {
        if (n?.forProfile == null) {
          return n;
        }
        const row = rows.find((p) => p.id === n.forProfile);
        const stillOpen =
          row !== undefined && isOpenHere(row, { local: current.mode === "local", userId: who?.user_id, machine: current.machine_name });
        return stillOpen ? n : null;
      }),
  });
  const { shell, setShell, fatal, me, projects, active, setActive, profiles, shared, sharedError, personaIds, proxyList, updatedAt, latestRef, local, load, refreshProfiles, refreshCatalog, signOut } = data;
  const updates = useUpdates(t);
  const activity = useBackgroundActivity({ agentReady: !!shell?.agent_ready, profiles, say });
  const proxy = useProxyActions({ shell, me, t, say });

  const [editing, setEditing] = useState<Profile | null | undefined>(undefined);
  // The tab the profile dialog opens on; set only by the no-proxy refusal.
  const [editTab, setEditTab] = useState<"Proxy" | undefined>(undefined);
  // A launch refused for having no proxy: the bar then offers the way out
  // instead of describing where it is ("нашёл) неочевидно)))", 17.11.2026).
  const [noProxyFor, setNoProxyFor] = useState<Profile | null>(null);
  const [query, setQuery] = useState("");
  const [tag, setTag] = useState("");
  // The stage filter (5.5): "" is every stage, "\u0000none" is no stage.
  const [stage, setStage] = useState("");
  const [automationTargetProfiles, setAutomationTargetProfiles] = useState<string[] | undefined>();
  /** `undefined` closed, `null` making new ones, a profile means copying it. */
  const [bulk, setBulk] = useState<Profile | null | undefined>(undefined);
  const [csv, setCsv] = useState(false);
  const [gologin, setGologin] = useState(false);
  const [cookiesFor, setCookiesFor] = useState<Profile | null>(null);
  const [extFor, setExtFor] = useState<Profile | null>(null);
  const [netFor, setNetFor] = useState<Profile | null>(null);
  // 换服务器、账号或组织时关掉打开着的网络诊断，旧账号的结果不留在新账号下（docs/27b N02）。
  useEffect(() => {
    setNetFor(null);
  }, [shell?.mode, shell?.server_url, me?.org_id, me?.user_id]);
  const [warmFor, setWarmFor] = useState<Profile[] | null>(null);
  const { mirror, setMirror, setMirrorNote } = activity;
  const [view, setView] = useState<View>("profiles");
  const [openOnly, setOpenOnly] = useState(false);
  // 导航形态（docs/27a 空间预算）：宽窗口记住用户的折叠选择；窄窗口默认窄栏，展开时覆盖。
  const windowWidth = useWindowWidth();
  const [navCollapsed, setNavCollapsed] = useState(() => {
    try {
      return localStorage.getItem("xiumbrowser.nav.collapsed.v1") === "1";
    } catch {
      return false;
    }
  });
  const [navOverlay, setNavOverlay] = useState(false);
  const nav = navLayout(windowWidth, navCollapsed, navOverlay);
  const toggleNav = useCallback(() => {
    if (window.innerWidth < 1050) {
      setNavOverlay((o) => !o);
      return;
    }
    setNavCollapsed((c) => {
      try {
        localStorage.setItem("xiumbrowser.nav.collapsed.v1", c ? "0" : "1");
      } catch {
        // 只在本窗口记住
      }
      return !c;
    });
  }, []);
  // 窗口变宽后覆盖层不再需要
  useEffect(() => {
    if (windowWidth >= 1050) {
      setNavOverlay(false);
    }
  }, [windowWidth]);
  // 行密度（默认 56、紧凑 40、舒展 64），按版本化键保存，读取失败回到默认。
  const [density, setDensityState] = useState<Density>(() => {
    try {
      const v = localStorage.getItem("xiumbrowser.density.v1");
      return v === "compact" || v === "spacious" ? v : "default";
    } catch {
      return "default";
    }
  });
  const setDensity = useCallback((d: Density) => {
    setDensityState(d);
    try {
      localStorage.setItem("xiumbrowser.density.v1", d);
    } catch {
      // 只在本窗口记住
    }
  }, []);
  // 检查器查看的环境（按 profileKey，数据刷新后仍指向同一环境）。
  const [inspectedKey, setInspectedKey] = useState<ProfileKey | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const bodySize = useElementSize(bodyRef);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** Which settings tab opens. "Connect a server" in Users means the team
   *  tab; it opened on General, one more click away from the only field that
   *  matters there, and a tester could not find where to sign in (14.10.2026). */
  const [settingsTab, setSettingsTab] = useState<"general" | "team" | "about">("general");
  const openSettings = useCallback((tab: "general" | "team" | "about") => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);
  const openSettingsGeneral = useCallback(() => openSettings("general"), [openSettings]);

  // 覆盖层规则只装一次：Esc 逐层退出、模态内 Tab 循环、关闭后焦点回到触发项（docs/27a §6）。
  useEffect(() => installOverlayRules(), []);

  // ⌘K, or Ctrl+K where there is no command key. Registered on the window so it
  // works from anywhere, including with focus in the search field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 组合输入中跳过快捷键；编辑器、密钥、二次确认等对话框打开时停用全局面板（docs/27a §2.1）。
      if (isComposing(e)) {
        return;
      }
      const modalOpen = document.querySelector(".scrim:not(.paletteScrim)") !== null;
      if (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey)) {
        if (modalOpen) {
          return;
        }
        e.preventDefault();
        setPaletteOpen((open) => !open);
      } else if (e.key.toLowerCase() === "f" && (e.metaKey || e.ctrlKey) && !modalOpen && searchRef.current) {
        // ⌘/Ctrl+F 聚焦当前列表的搜索框
        e.preventDefault();
        searchRef.current.focus();
        searchRef.current.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Where a NEW profile is made: the open project's world, else the shell's.
  // With no project open on a connected shell the dialogs ask instead.
  const newOrigin: "local" | "team" =
    active?.origin === "local" || active?.origin === "team" ? active.origin : local ? "local" : "team";
  const canChooseOrigin = !local && !active;
  // The CSV and anti-detect imports file profiles on this computer.
  const importsHere = local || !active || active.origin === "local";

  // ── 环境状态、选择与执行（docs/27 R1）──
  // 放在所有提前返回之前：hook 的调用顺序必须固定。派生值按依赖记忆，
  // 轮询内容不变时（结构共享）整条链都不重算。
  const actionCtx: ActionContext = useMemo(
    () => ({ local, userId: me?.user_id, machine: shell?.machine_name ?? "", personas: personaIds }),
    [local, me?.user_id, shell?.machine_name, personaIds],
  );
  // 筛选后的完整有序结果集：选择、表头和批量都以它为「可见」。
  const shown = useMemo(() => filterProfiles(profiles, { query, tag, stage, openOnly }, actionCtx), [profiles, query, tag, stage, openOnly, actionCtx]);
  const shownKeys = useMemo(() => shown.map(profileKey), [shown]);
  // 工具行用到的派生值：标签、阶段及其计数、本机使用中数量。
  const toolbarFacts = useMemo(() => {
    // Tags in use: projects carry access, tags sort.
    const tags = Array.from(new Set(profiles.flatMap((p) => p.tags))).sort();
    const stageCounts = new Map<string, number>();
    for (const p of profiles) {
      const x = (p.status ?? "").trim().toLowerCase();
      if (x) {
        stageCounts.set(x, (stageCounts.get(x) ?? 0) + 1);
      }
    }
    // Stages in use, lower-cased so "Banned" and "banned" are one filter.
    const stages = Array.from(stageCounts.keys()).sort();
    const openCount = profiles.filter((p) => isOpenHere(p, actionCtx)).length;
    return { tags, stages, stageCounts, openCount };
  }, [profiles, actionCtx]);
  // Exit sharing over EVERY profile, not the filtered view: the question is
  // how many accounts a site sees from one address.
  const exitCounts = useMemo(() => exitSharing(profiles, proxyList), [profiles, proxyList]);
  const selection = useProfileSelection(
    shownKeys,
    // 账号、来源、项目变化：清空选择。
    `${shell?.mode ?? ""}|${shell?.server_url ?? ""}|${me?.org_id ?? ""}|${me?.user_id ?? ""}|${active?.origin ?? ""}:${active?.id ?? ""}`,
    // 搜索与筛选变化：收缩到可见交集。
    JSON.stringify([query, tag, stage, openOnly]),
  );
  const latest = useMemo(() => byKey([...profiles, ...shared]), [profiles, shared]);
  latestRef.current = latest;
  const ops = useProfileOps({
    ctx: actionCtx,
    latest: () => latestRef.current,
    refresh: () => refreshProfiles(),
    ask,
    t,
    say,
    setError,
    onLaunched: (profile, res) => {
      setNoProxyFor(null);
      // Restrictions are the technical half of "an operator cannot take the
      // data home", and they are applied silently. Saying which ones landed is
      // the difference between a browser that behaves oddly and one whose
      // limits were explained. Named in words, not in flags: the field names
      // off the wire read as five things having gone wrong.
      const applied = Object.entries(res.restrictions ?? {})
        .filter(([, on]) => on)
        .map(([k]) => t(restrictionKey(k)))
        .filter(Boolean);
      if (applied.length > 0) {
        setNotice({
          text: t("app.launchRestricted", { list: applied.join("; ") }),
          forProfile: profile.id,
        });
      }
    },
    onLaunchFailed: (profile, e) => {
      if (e instanceof ApiError && e.code === "err.noProxy") {
        setNoProxyFor(profile);
      }
    },
  });
  // 原生菜单栏、状态栏图标与 Dock 菜单（hooks/useNativeMenu.ts）。importProject 在下方定义，事件触发时才调用。
  useNativeMenu({
    shell, profiles, shared, scoped: active !== null, ctx: actionCtx, ops, imports: importsHere,
    run: {
      view: (v) => { if (v === "profiles") { setActive(null); } setView(v); },
      newProfile: () => setEditing(null),
      addMany: () => setBulk(null),
      importCsv: () => setCsv(true),
      importAntidetect: () => setGologin(true),
      importProject: () => void importProject(),
      settings: (tab) => { setSettingsTab(tab); setSettingsOpen(true); },
      palette: () => setPaletteOpen((open) => !open),
      refresh: () => void refreshProfiles(),
    },
  });

  // 手动刷新：列表与目录一起（引用稳定，记忆化的工具行不因此重画）。
  const refreshAll = useCallback(() => {
    void refreshProfiles();
    refreshCatalog();
  }, [refreshProfiles, refreshCatalog]);

  // 启动后空闲时预取其余页面的代码块：第一次切过去时无需等待解析。
  useEffect(() => {
    const idle = (window as unknown as { requestIdleCallback?: (cb: () => void) => number }).requestIdleCallback ?? ((cb: () => void) => window.setTimeout(cb, 1500));
    idle(() => {
      for (const v of lazyViews) {
        void v.preload().catch(() => {});
      }
    });
  }, []);

  if (fatal) {
    return (
      <div className="splash">
        <div>XiumBrowser</div>
        <p className="error" style={{ maxWidth: 460, marginTop: "var(--s-4)" }}>
          {fatal}
        </p>
        <button className="ghost" onClick={() => window.location.reload()}>
          {t("app.retry")}
        </button>
      </div>
    );
  }

  if (!shell) return <div className="splash">XiumBrowser</div>;

  if (signingUp) {
    return (
      <Signup
        version={shell.version}
        onDone={() => {
          setSigningUp(false);
          void api.shell().then(setShell);
        }}
        onCancel={() => setSigningUp(false)}
        serverUrl={shell.server_url}
      />
    );
  }

  if (enrolling) {
    return (
      <Enrol
        version={shell.version}
        onDone={() => {
          setEnrolling(false);
          void api.shell().then(setShell);
        }}
        onCancel={() => setEnrolling(false)}
        serverUrl={shell.server_url}
      />
    );
  }

  if (!local && !shell.signed_in) {
    return shell.server_url ? (
      <Login
        version={shell.version}
        onSuccess={() => void api.shell().then(setShell)}
        onEnrol={() => setEnrolling(true)}
        onSignup={() => setSigningUp(true)}
        onLocal={() => void api.shell().then(setShell)}
        lastEmail={shell.last_email}
      />
    ) : (
      <ServerSetup
        version={shell.version}
        onDone={setShell}
        onSignup={() => setSigningUp(true)}
        onEnrol={() => setEnrolling(true)}
        onLocal={() => void api.shell().then(setShell)}
        lastServer={shell.last_server}
        lastEmail={shell.last_email}
      />
    );
  }

  // Signed in and holding nothing that can open a profile.
  //
  // With the key remembered — the default — this does not happen: it comes
  // back from the keychain with the session. It is reached by someone who
  // turned that off, and by a member who has not been handed the key yet, and
  // for the second the password is not the answer. Both are told which.
  if (!local && !shell.org_key_ready) {
    return (
      <Login
        version={shell.version}
        onSuccess={() => void api.shell().then(setShell)}
        onEnrol={() => setEnrolling(true)}
        onSignup={() => setSigningUp(true)}
        onLocal={() => void api.shell().then(setShell)}
        unlockFor={shell.last_email}
        awaitingKey={shell.awaiting_key}
      />
    );
  }

  // 批量目标取可见交集；打开、关闭、跳过三组由同一判定得出（docs/27 R1）。
  const chosen = shown.filter((p) => selection.selected.has(profileKey(p)));
  const batch = planBatch(chosen, { ...actionCtx, pending: ops.pending });
  // 检查器跟随最新数据；环境消失（删除、换范围）时自动关闭。
  const inspected = inspectedKey ? (shown.find((p) => profileKey(p) === inspectedKey) ?? null) : null;

  const commands: Command[] = [
    { id: "act:new", label: t("cmd.newProfile"), run: () => setEditing(null) },
    { id: "act:settings", label: t("cmd.settings"), run: () => { setSettingsTab("general"); setSettingsOpen(true); } },
    { id: "act:trash", label: t("cmd.trash"), run: () => setView("trash") },
  ];


  // Lives here rather than in Settings because it needs the active project, the
  // ask() dialog and the notice bar — all of which belong to this screen.
  const exportProject = async () => {
          if (!active) return;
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
          if (!path) return;
          const pass = await ask({
            title: t("ex.passphrase"),
            detail: t("ex.exportDetail"),
            placeholder: t("ex.passphrase"),
            confirmLabel: t("nav.export"),
          });
          if (!pass) return;
          try {
            const r = await api.exportProject(active.id, path, pass);
            setNotice({
              text: t("ex.done", { kb: Math.round(r.bytes / 1024), path: r.path }),
              forProfile: null,
            });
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
          if (!path) return;
          const pass = await ask({
            title: t("ex.passphrase"),
            placeholder: t("ex.passphrase"),
            confirmLabel: t("nav.import"),
          });
          if (!pass) return;
          try {
            const r = await api.importProject(path, pass);
            setNotice({ text: t("ex.imported", { n: r.profiles }), forProfile: null });
            await load();
          } catch (e) {
            setError(say(e));
          }
  };

  const viewTitle =
    view === "trash"
      ? t("trash.title")
      : view === "profiles"
        ? t("nav.profiles")
        : t(`nav.${view}` as never);
  const newMore = [
    { key: "many", label: t("bp.button"), onSelect: () => setBulk(null) },
    // CSV and the other antidetect import into this computer only: a team
    // profile's proxy carries sealed credentials on the server -- see CsvImport.
    ...(importsHere
      ? [
          { key: "csv", label: t("csv.button"), onSelect: () => setCsv(true) },
          { key: "antidetect", label: t("gl.button"), onSelect: () => setGologin(true) },
        ]
      : []),
  ];

  return (
    <div
      className="app"
      style={{ "--nav-w": `${nav.width}px`, "--gutter": `${mainGutter(windowWidth)}px` } as React.CSSProperties}
    >
      {askDialog}
      <Sidebar
        mode={nav.mode}
        overlay={nav.overlay}
        onToggle={toggleNav}
        projects={projects}
        active={active}
        shell={shell}
        me={me}
        onSelect={setActive}
        view={view}
        onView={setView}
        onSettings={openSettingsGeneral}
        onRenameProject={async (p) => {
          const name = await ask({
            title: t("proj.rename"),
            placeholder: t("proj.newName"),
            initial: p.name,
            confirmLabel: t("ui.save"),
          });
          if (!name) return;
          await api.renameProject(p.id, name, p.origin);
          await load();
          await refreshProfiles();
        }}
        onDeleteProject={async (p) => {
          const go = await ask({
            title: t("proj.delete"),
            // Naming the number is the difference between a warning someone
            // reads and one they click through.
            detail:
              p.profile_count > 0
                ? t("proj.confirmDelete", { name: p.name, n: p.profile_count })
                : t("proj.confirmDeleteEmpty", { name: p.name }),
            confirmLabel: t("ui.delete"),
            danger: true,
          });
          if (go === null) return;
          try {
            await api.deleteProject(p.id, p.origin);
          } catch (e) {
            // Reported rather than swallowed. Without this the delete failed
            // in silence and the project simply stayed in the sidebar, which
            // is indistinguishable from a click that did not register.
            setError(say(e));
            return;
          }
          setActive(null);
          await load();
          // The rows change too, not just the sidebar: every profile that was
          // in this project is now in none, and until this ran the table went
          // on naming a project that no longer exists.
          //
          // `null` explicitly: see refreshProfiles.
          await refreshProfiles(null);
        }}
        /* Which side the new folder goes on is now the caller's to say, and
           the sidebar offers both when there is a server. Connected to one, the
           + used to make a project ON IT and there was no way to make a local
           folder at all -- so a local profile had nowhere to be filed, and
           "why is a local folder not being created" was the right question with
           the answer "it never was". */
        /* A whole local folder onto the server, in one action: make a project
           of the same name, then send everything in it. Per profile was the
           only way and does not survive somebody with dozens of folders. */
        onSendProject={async (p) => {
          const rows = await api.profiles(p.id, "local");
          if (rows.length === 0) return;
          const go = await ask({
            title: t("proj.sendAll"),
            detail: t("proj.sendAllConfirm", { n: String(rows.length), name: p.name }),
            confirmLabel: t("up.send"),
          });
          if (go === null) return;
          setBusy(true);
          try {
            const made = await api.createProjectIn(p.name, "team");
            const target = (made as { id: string }).id;
            // Counted, and the first failure named rather than swallowed.
            //
            // This was a bare loop that stopped on the first error and reported
            // it alone: the folder had been created by then, so the sidebar
            // showed a team project with nothing in it and a message about a
            // request, and the two did not obviously belong to each other. What
            // an operator needs to know is how many of the n arrived — and if
            // none did, that the empty folder on the server is the reason.
            let sent = 0;
            let failure: string | null = null;
            for (const row of rows) {
              try {
                await api.uploadProfile(row.id, target);
                sent++;
              } catch (e) {
                failure ??= `${row.name}: ${say(e)}`;
              }
            }
            setError(
              failure === null
                ? t("proj.sendAllDone", { n: String(sent), name: p.name })
                : t("proj.sendAllPartly", {
                    sent: String(sent),
                    n: String(rows.length),
                    name: p.name,
                    why: failure,
                  }),
            );
          } catch (e) {
            setError(say(e));
          } finally {
            setBusy(false);
            await load();
            await refreshProfiles();
          }
        }}
        /* And the other end: everything in a server project, to one person.
           The dialog says what it cannot do -- a profile added tomorrow is not
           covered, because each carries its own key. */
        onShareProject={async (p) => {
          const rows = await api.profiles(p.id, "team");
          if (rows.length === 0) return;
          setError(t("proj.shareAllNote", { n: String(rows.length) }));
          setSharing(rows);
        }}
        onNewProject={async (origin) => {
          const name = await ask({
            title: origin === "local" ? t("app.newProjectHere") : t("app.newProject"),
            placeholder: t("app.projectName"),
            confirmLabel: t("ui.create"),
          });
          if (!name) return;
          await api.createProjectIn(name, origin);
          await load();
        }}
      />
      <main className="main">
        <TitleRow
          title={viewTitle}
          scope={
            view === "profiles"
              ? { current: active, projects, asMenu: nav.mode === "rail", onSelect: setActive }
              : undefined
          }
          count={view === "profiles" ? profiles.length : view === "sharedWithMe" ? shared.length : undefined}
          commandHidden={view === "profiles" && chosen.length > 0}
          onCommand={() => setPaletteOpen(true)}
          newProfile={{ primary: view === "profiles", onNew: () => setEditing(null), more: newMore }}
          middle={
            view === "profiles" && chosen.length > 0 ? (
              <BulkBar
                chosen={chosen}
                batch={batch}
                busy={busy}
                setBusy={setBusy}
                local={local}
                projects={projects}
                profiles={profiles}
                proxyList={proxyList}
                mirror={mirror}
                setMirror={setMirror}
                setMirrorNote={setMirrorNote}
                ask={ask}
                setError={setError}
                notify={(text) => setNotice({ text, forProfile: null })}
                clear={selection.clear}
                reload={async () => {
                  await load();
                  await refreshProfiles();
                }}
                refreshProfiles={() => refreshProfiles()}
                openMany={ops.openMany}
                closeMany={ops.closeMany}
                onShare={setSharing}
                onWarm={setWarmFor}
                onClone={(p) => setBulk(p)}
                onCookies={setCookiesFor}
                onAutomation={(rows) => {
                  setAutomationTargetProfiles(rows.map((p) => p.id));
                  setView("automations");
                }}
              />
            ) : null
          }
        />

        <AppNotices
          shell={shell}
          me={me}
          activity={activity}
          updates={updates}
          notice={notice}
          setNotice={setNotice}
          error={error}
          setError={setError}
          noProxyFor={noProxyFor}
          setNoProxyFor={setNoProxyFor}
          ask={ask}
          onOpenSettings={openSettings}
          onOpenProxySettings={(p) => {
            setEditTab("Proxy");
            setEditing(p);
          }}
        />

        {/* 环境页保持挂载、切走时只隐藏（R3 切页提速）：回来时不重建整表，
            滚动位置、勾选与检查器上下文都还在。 */}
        <div className="profilesView" hidden={view !== "profiles"}>
          <ProfilesToolbar
            query={query}
            onQuery={setQuery}
            tags={toolbarFacts.tags}
            tag={tag}
            onTag={setTag}
            stages={toolbarFacts.stages}
            stageCounts={toolbarFacts.stageCounts}
            stage={stage}
            onStage={setStage}
            openOnly={openOnly}
            openCount={profiles.filter((p) => isOpenHere(p, actionCtx)).length}
            onOpenOnly={setOpenOnly}
            shown={shown.length}
            total={profiles.length}
            density={density}
            onDensity={setDensity}
            searchRef={searchRef}
            onRefresh={refreshAll}
          />
          <div className="viewBody profilesBody" ref={bodyRef}>
            <ProfileTable
              hidden={view !== "profiles"}
              density={density}
              scopeKey={`${shell?.mode ?? ""}|${me?.user_id ?? ""}|${active?.origin ?? ""}:${active?.id ?? ""}`}
              inspectedKey={inspectedKey}
              onInspect={(p) => setInspectedKey((k) => (k === profileKey(p) ? null : profileKey(p)))}
              onSelectMany={selection.selectMany}
              profiles={shown}
              showProject={active === null}
              selected={selection.selected}
              onToggle={selection.toggle}
              onToggleAll={selection.toggleAll}
              empty={
                <ProfilesEmpty
                  total={profiles.length}
                  shown={shown.length}
                  inProject={active !== null}
                  onClearFilters={() => {
                    setQuery("");
                    setTag("");
                    setStage("");
                    setOpenOnly(false);
                  }}
                />
              }
              me={me}
              thisMachine={shell.machine_name}
              local={local}
              busy={busy}
              pending={ops.pending}
              onOpen={ops.open}
              onTakeOver={ops.takeOver}
              onStop={ops.stop}
              onRecheck={() => void refreshProfiles()}
              onFix={(p) => {
                // 缺代理时直接定位到代理页签，其余问题打开编辑器首页。
                setEditTab(profileState(p, actionCtx).reason === "row.noProxy" ? "Proxy" : undefined);
                setEditing(p);
              }}
              onEdit={(p) => { setEditTab(undefined); setEditing(p); }}
              onEditProxy={(p) => { setEditTab("Proxy"); setEditing(p); }}
              onCheckProxy={proxy.checkProfileProxy}
              onRotateProxy={proxy.rotateProfileProxy}
              proxyActions={proxy.visibleProxyActions}
              onExtensions={setExtFor}
              onShare={local ? undefined : (p) => setSharing([p])}
              onNetwork={setNetFor}
              onClone={(p) => setBulk(p)}
              personas={personaIds}
              sharing={exitCounts}
              /* Offered always, and gated per row rather than per mode.
                 It used to be handed over only in local mode, so connecting to
                 a server removed the delete button from EVERY row -- including
                 the local ones now shown beside the server's, which the server
                 has no say over at all. The table shows it when the row's own
                 permissions allow it, and a local row carries all of them. */
              onDelete={
                (async (p) => {
                      const go = await ask({
                        title: t("row.delete"),
                        detail: t("row.confirmDelete", { name: p.name }),
                        confirmLabel: t("ui.delete"),
                        danger: true,
                      });
                      if (go === null) return;
                      await api.deleteProfile(p.id, p.origin);
                      await refreshProfiles();
                })
              }
            />
            {inspected && view === "profiles" && (
              <Inspector
                profile={inspected}
                placement={inspectorPlacement(bodySize.width, windowWidth)}
                ctx={{ ...actionCtx, pending: ops.pending }}
                proxyAction={inspected.proxy && (inspected.origin === "local" || inspected.origin === "team") ? proxy.visibleProxyActions.get(proxyActionKey(inspected.origin, inspected.proxy.id)) : undefined}
                onClose={() => setInspectedKey(null)}
                onOpen={ops.open}
                onStop={ops.stop}
                onEdit={(p) => { setEditTab(undefined); setEditing(p); }}
                onNetwork={setNetFor}
                onCheckProxy={proxy.checkProfileProxy}
              />
            )}
          </div>
        </div>

        {/* No project selected is not the same as a project with no profiles,
            and saying the latter to someone who has been granted nothing sends
            them looking for a profile list that was never theirs. */}
        {/* 其余页面按需加载（React.lazy），空闲时预取；加载期间留空白占位，避免闪烁。 */}
        {view === "proxies" && (
          <Lazy>
            <Proxies
              profiles={profiles}
              local={local}
              myEmail={me?.email ?? null}
              canCheck={local || me?.role === "owner" || me?.role === "admin"}
              onCheckProxy={(p) => proxy.runProxyAction("check", local ? "local" : "team", p.id)}
              onRotateProxy={(p) => proxy.runProxyAction("rotate", "local", p.id)}
              canRotate={local}
              proxyActionFor={(p) => proxy.visibleProxyActions.get(proxyActionKey(local ? "local" : "team", p.id))}
              onProxySaved={(id) => {
                proxy.forgetProxy(proxyActionKey(local ? "local" : "team", id));
                refreshCatalog();
              }}
            />
          </Lazy>
        )}
        {view === "extensions" && (
          <Lazy>
            <ExtensionsView profiles={profiles} />
          </Lazy>
        )}
        {view === "bookmarks" && (
          <Lazy>
            <BookmarksView profiles={profiles} />
          </Lazy>
        )}
        {view === "automations" && (
          <Lazy>
            <AutomationsView profiles={profiles} initialProfileIds={automationTargetProfiles} />
          </Lazy>
        )}
        {view === "assistants" && (
          <Lazy>
            <AssistantsView />
          </Lazy>
        )}

        {view === "users" && (
          <Lazy>
          <Users
            projects={projects}
            local={local}
            serverUrl={shell.server_url}
            onSignOut={signOut}
            onConnect={() => openSettings("team")}
          />
          </Lazy>
        )}

        {view === "trash" && (
          <Lazy>
          <Trash
            onChanged={async () => {
              await load();
              await refreshProfiles();
            }}
          />
          </Lazy>
        )}

        {/* Borrowed profiles, in a room of their own.
            Not merged into the main list, and deliberately: one of these can be
            taken back while you are looking at it, its name was chosen by
            somebody else, and two people can both have a "Shop DE". The column
            that shows a project shows who lent it instead. */}
        {view === "sharedWithMe" && (
          <SharedProfiles
              rows={shared}
              error={sharedError}
              onRetry={() => void refreshProfiles()}
              me={me}
              thisMachine={shell.machine_name}
              busy={busy}
              pending={ops.pending}
              personas={personaIds}
              onOpen={ops.open}
              onTakeOver={ops.takeOver}
              onStop={ops.stop}
            />
        )}



        <Suspense fallback={null}>
        {sharing && (
          <ShareDialog
            profiles={sharing}
            onClose={() => {
              setSharing(null);
              void refreshProfiles();
            }}
          />
        )}

        {paletteOpen && (
          <CommandPalette
            actions={[
              ...commands,
              ...profileCommands(profiles, { ...actionCtx, pending: ops.pending }, t, {
                open: (p) => void ops.open(p),
                stop: (p) => void ops.stop(p),
                explain: setError,
              }),
              ...projects.map((p) => ({
                id: `go:${p.id}`,
                label: p.name,
                hint: t("app.projects"),
                run: () => {
                  setActive(p);
                  setView("profiles");
                },
              })),
            ]}
            onClose={() => setPaletteOpen(false)}
          />
        )}

        {settingsOpen && (
          <Settings
            shell={shell}
            initialTab={settingsTab}
            hasProject={active !== null}
            onExport={exportProject}
            onImport={importProject}
            onChanged={setShell}
            onEnrol={() => {
              setSettingsOpen(false);
              setEnrolling(true);
            }}
            onSignup={() => {
              setSettingsOpen(false);
              setSigningUp(true);
            }}
            onClose={() => setSettingsOpen(false)}
          />
        )}

        {editing !== undefined && (
          <ProfileDialog
            projectId={active?.id ?? null}
            teamProjects={projects.filter((p) => p.origin === "team")}
            editing={editing}
            origin={newOrigin}
            canChoose={canChooseOrigin}
            initialTab={editTab}
            onClose={() => { setEditing(undefined); setEditTab(undefined); }}
            onSaved={async () => {
              setEditing(undefined);
              setEditTab(undefined);
              await load();
              await refreshProfiles();
              // 编辑可能新建了代理或换了设备：目录随写入失效
              refreshCatalog();
            }}
          />
        )}

        {bulk !== undefined && (
          <BulkProfiles
            cloneOf={bulk}
            projectId={active?.id ?? null}
            origin={newOrigin}
            canChoose={canChooseOrigin}
            onClose={() => setBulk(undefined)}
            onDone={async () => {
              selection.clear();
              await load();
              await refreshProfiles();
            }}
          />
        )}
        {csv && (
          <CsvImport
            projectId={active?.origin === "local" ? active.id : null}
            onDone={() => void refreshProfiles()}
            onClose={() => setCsv(false)}
          />
        )}

        {gologin && (
          <AntidetectImport
            projectId={active?.origin === "local" ? active.id : null}
            onDone={() => void refreshProfiles()}
            onClose={() => setGologin(false)}
          />
        )}

        {cookiesFor && (
          <Cookies profile={cookiesFor} onClose={() => setCookiesFor(null)} />
        )}
        {warmFor && (
          <WarmDialog
            profiles={warmFor}
            onStarted={(note) => {
              setMirrorNote(note);
              void refreshProfiles();
            }}
            onClose={() => setWarmFor(null)}
          />
        )}
        {netFor && netFor.proxy && (
          <NetworkReport {...profileDiagnosis(netFor.origin, netFor.proxy)} onClose={() => setNetFor(null)} />
        )}
        {extFor && (
          <Extensions
            profile={extFor}
            running={isOpenHere(extFor, actionCtx)}
            onClose={() => setExtFor(null)}
          />
        )}
        </Suspense>
        <StatusFooter
          count={view === "profiles" ? shown.length : view === "sharedWithMe" ? shared.length : undefined}
          updatedAt={updatedAt}
          agentReady={shell.agent_ready}
          coreReady={shell.core_ready}
        />
      </main>
    </div>
  );
}

/** Search across the three things someone actually looks a profile up by. */
/** A restriction as a sentence, from the flag the server sends.
 *
 *  Spelled out rather than composed as `restrict.${k}`: the flags arrive as
 *  free text over the wire, and a key built from one would neither typecheck
 *  nor fail visibly — it would render the key, which is the thing this exists
 *  to stop. An unknown flag falls back to `restrict.other`, so a server that
 *  learns a new one says something true rather than something raw. */
function restrictionKey(
  flag: string,
): "restrict.autofillOnly" | "restrict.denyCdp" | "restrict.lockDataExport" | "restrict.lockDevtools" | "restrict.wipeOnExit" | "restrict.other" {
  switch (flag) {
    case "autofill_only":
      return "restrict.autofillOnly";
    case "deny_cdp":
      return "restrict.denyCdp";
    case "lock_data_export":
      return "restrict.lockDataExport";
    case "lock_devtools":
      return "restrict.lockDevtools";
    case "wipe_on_exit":
      return "restrict.wipeOnExit";
    default:
      return "restrict.other";
  }
}
