// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n, type Key } from "./i18n";
import { api, ApiError, type LocalProxy, type Me, type MirrorStatus, type Profile, type Project, type Shell, type UpdateProgress, type WarmProgress, type Farm } from "./api";
import { Login } from "./components/Login";
import { ProfileDialog } from "./components/ProfileDialog";
import { BulkProfiles } from "./components/BulkProfiles";
import { Cookies } from "./components/Cookies";
import { Extensions } from "./components/Extensions";
import { RecoveryBanners } from "./components/RecoveryKey";
import { NetworkReport } from "./components/NetworkReport";
import { BookmarksView } from "./components/BookmarksView";
import { ExtensionsView } from "./components/ExtensionsView";
import { AssistantsView } from "./components/AssistantsView";
import { AutomationsView } from "./components/AutomationsView";
import { WarmDialog } from "./components/WarmDialog";
import { useAsk } from "./components/Ask";
import { CommandPalette, type Command } from "./components/CommandPalette";
import { ProfileTable } from "./components/ProfileTable";
import { ProfilesEmpty, SharedProfiles } from "./components/ProfileListStates";
import { byKey, isOpenHere, planBatch, profileKey, profileState, type ActionContext, type ProfileKey } from "./profileActions";
import { profileCommands } from "./profileCommands";
import { filterProfiles } from "./profileFilter";
import { useProfileSelection } from "./hooks/useProfileSelection";
import { useProfileOps } from "./hooks/useProfileOps";
import { Proxies } from "./components/Proxies";
import { Trash } from "./components/Trash";
import { Users } from "./components/Users";
import { ServerSetup } from "./components/ServerSetup";
import { Enrol } from "./components/Enrol";
import { Signup } from "./components/Signup";
import { Settings } from "./components/Settings";
import { Sidebar, type View } from "./components/Sidebar";
import { ShareDialog } from "./components/ShareDialog";
import { CsvImport } from "./components/CsvImport";
import { AntidetectImport } from "./components/AntidetectImport";
import { useTheme } from "./theme";
import { exitSharing } from "./consistency";
import { setStage as saveStage } from "./status";
import { OUR_SERVERS, versionNewer } from "./defaults";
import { proxyActionKey, type ProxyAction } from "./proxyAction";
import { TitleRow } from "./components/workspace/TitleRow";
import { BulkBar } from "./components/workspace/BulkBar";
import { ProfilesToolbar } from "./components/workspace/ProfilesToolbar";
import { StatusFooter } from "./components/workspace/StatusFooter";
import { inspectorPlacement, mainGutter, navLayout } from "./workspace/layout";
import { useElementSize, useWindowWidth } from "./hooks/useElementSize";
import { Inspector } from "./components/workspace/Inspector";
import type { Density } from "./workspace/virtual";
import { installOverlayRules, isComposing } from "./workspace/overlay";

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

export function App() {
  // The shell answers what the interface cannot know on its own: whether this
  // installation works alone or against a server, what this machine is called,
  // and whether there is a live session. In local mode there is no session and
  // no account — that is the point of it.
  const [shell, setShell] = useState<Shell | null>(null);
  // Redeeming an invitation is reachable from the sign-in screen and, unlike
  // it, works before this machine has a server configured — the code carries
  // the address. So it is its own state rather than a branch of `signed_in`.
  const [enrolling, setEnrolling] = useState(false);
  // Held only between the click and the first poll that sees the download
  // running, so one button press cannot become two downloads.
  const [coreBusy, setCoreBusy] = useState(false);
  const [signingUp, setSigningUp] = useState(false);
  const [me, setMe] = useState<Me | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [active, setActive] = useState<Project | null>(null);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  // For the row verdicts (consistency.ts): which personas exist, and which
  // exit each proxy was last seen coming out of. Both are cheap lists the
  // agent already keeps; refreshed with the rows.
  const [personaIds, setPersonaIds] = useState<Set<string> | null>(null);
  const [proxyList, setProxyList] = useState<LocalProxy[] | null>(null);
  const [proxyActions, setProxyActions] = useState<Map<string, ProxyAction>>(new Map());
  const proxyScope = `${shell?.mode ?? "boot"}:${shell?.server_url ?? ""}:${shell?.signed_in ?? false}:${me?.org_id ?? ""}:${me?.user_id ?? ""}`;
  const proxyScopeRef = useRef(proxyScope);
  const activeProxyActions = useRef(new Set<string>());
  const [shared, setShared] = useState<Profile[]>([]);
  // 最新的行快照（本机、团队与共享），按 profileKey。执行器在发送前读它重新判定。
  const latestRef = useRef<ReadonlyMap<ProfileKey, Profile>>(new Map());
  // 共享列表加载失败的原因。失败时手里的空数组不代表「没人共享」（docs/27 A04）。
  const [sharedError, setSharedError] = useState<string | null>(null);
  /** The profiles a share dialog is open for, or null. */
  const [sharing, setSharing] = useState<Profile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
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
  // The synchronised group, polled while it runs so the banner's counter and
  // membership stay true to the agent rather than to the click that started it.
  const [mirror, setMirror] = useState<MirrorStatus | null>(null);
  const [mirrorNote, setMirrorNote] = useState<string | null>(null);
  // Warm-ups in progress, polled while any runs.
  const [warmFor, setWarmFor] = useState<Profile[] | null>(null);
  const [warm, setWarm] = useState<WarmProgress[]>([]);
  useEffect(() => {
    if (!shell?.agent_ready) return;
    let stop = false;
    const tick = async () => {
      try {
        const s = await api.warmStatus();
        if (!stop) setWarm(s);
      } catch {
        if (!stop) setWarm([]);
      }
    };
    void tick();
    const h = setInterval(() => void tick(), 3000);
    return () => {
      stop = true;
      clearInterval(h);
    };
  }, [shell?.agent_ready]);
  // Farming plans (agent/src/farm.rs). The agent starts local sessions on
  // its own; a team one needs this window -- the lock and the keys are here --
  // so while it is open it claims the due ones and starts them the way the
  // Warm button does. It also sets the stage a finished profile asked for.
  const [farms, setFarms] = useState<{ now_ms: number; farms: Farm[] } | null>(null);
  const profilesNow = useRef<Profile[]>([]);
  profilesNow.current = profiles;
  useEffect(() => {
    if (!shell?.agent_ready) return;
    let stop = false;
    const tick = async () => {
      try {
        for (const d of await api.farmDue()) {
          let plan;
          try {
            plan = await api.farmClaim(d.farm_id, d.profile_id);
          } catch {
            continue; // no longer due: another window, or the hours ran out
          }
          try {
            const r = await api.warmStart([{ id: d.profile_id, origin: d.origin }], plan);
            const refused = r.refused.find((x) => x.id === d.profile_id);
            if (refused) await api.farmFail(d.farm_id, d.profile_id, say({ code: refused.code, message: refused.reason }));
          } catch (e) {
            await api.farmFail(d.farm_id, d.profile_id, say(e));
          }
        }
        const list = await api.farmList();
        for (const f of list.farms) {
          for (const [pid, tr] of Object.entries(f.tracks)) {
            if (!tr.stage_pending) continue;
            const p = profilesNow.current.find((x) => x.id === pid);
            if (!p) continue; // not in the list being shown; next time
            // Only over the stage the plan set: one the operator changed by
            // hand since ("banned") is theirs.
            if ((p.status ?? "") === "warming") {
              try {
                await saveStage(p, tr.stage_pending);
              } catch {
                continue;
              }
            }
            await api.farmStageApplied(f.id, pid);
          }
        }
        if (!stop) setFarms(list.farms.length > 0 ? list : null);
      } catch {
        if (!stop) setFarms(null);
      }
    };
    void tick();
    const h = setInterval(() => void tick(), 20_000);
    return () => {
      stop = true;
      clearInterval(h);
    };
  }, [shell?.agent_ready]);
  const refreshFarms = async () => {
    const list = await api.farmList();
    setFarms(list.farms.length > 0 ? list : null);
  };
  useEffect(() => {
    if (!shell?.agent_ready) return;
    let stop = false;
    const tick = async () => {
      try {
        const s = await api.mirrorStatus();
        if (!stop) setMirror(s.active ? s : null);
      } catch {
        if (!stop) setMirror(null);
      }
    };
    void tick();
    const h = setInterval(() => void tick(), 2000);
    return () => {
      stop = true;
      clearInterval(h);
    };
  }, [shell?.agent_ready]);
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
  /** 最近一次成功刷新的时间，底栏显示「数据更新于」。 */
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  /** A line of information at the top of the window, and — when it is about a
   *  launch — which profile it is about.
   *
   *  One piece of state rather than two, so the sentence and the thing it
   *  describes cannot get out of step. `forProfile` is null for a notice with
   *  no lifetime: an export that finished, an import that landed. */
  const [notice, setNotice] = useState<{ text: string; forProfile: string | null } | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** Which settings tab opens. "Connect a server" in Users means the team
   *  tab; it opened on General, one more click away from the only field that
   *  matters there, and a tester could not find where to sign in (14.10.2026). */
  const [settingsTab, setSettingsTab] = useState<"general" | "team" | "about">("general");
  // Applied at the root before anything renders, so the first paint is already
  // the right theme rather than a flash of the wrong one.
  useTheme();
  const { t, say } = useI18n();
  const { ask, dialog: askDialog } = useAsk();

  const [fatal, setFatal] = useState<string | null>(null);

  // A team check cannot be stored on the server yet, so keep its observation
  // while this account is open. A different server, account or organisation
  // starts a new scope instead of showing an old account's exit beside a new
  // one.
  useEffect(() => {
    proxyScopeRef.current = proxyScope;
    setProxyActions(new Map());
  }, [proxyScope]);
  const visibleProxyActions = proxyScopeRef.current === proxyScope ? proxyActions : new Map<string, ProxyAction>();

  useEffect(() => {
    // Caught, because this is the one call with nothing behind it. Without a
    // catch a failure here left the splash on screen for ever — an application
    // that looks like it is still starting, and never will.
    api.shell().then(setShell, (e) => setFatal(say(e)));
  }, []);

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

  const local = shell?.mode === "local";
  // Where a NEW profile is made: the open project's world, else the shell's.
  // With no project open on a connected shell the dialogs ask instead.
  const newOrigin: "local" | "team" =
    active?.origin === "local" || active?.origin === "team" ? active.origin : local ? "local" : "team";
  const canChooseOrigin = !local && !active;
  // The CSV and anti-detect imports file profiles on this computer.
  const importsHere = local || !active || active.origin === "local";
  // Local mode has nobody to sign in as. Team mode does, and until it happens
  // there is nothing to show.
  const ready = shell !== null && (local || shell.signed_in);

  const load = useCallback(async () => {
    setError(null);
    try {
      const list = await api.projects();
      setProjects(list);
      // The app opens on every profile, not on whichever project happened to
      // sort first. A project is a filter the operator chooses; choosing one
      // for them hides the rest of their work behind a click they did not know
      // they had to make. A project that disappears while selected drops the
      // filter rather than jumping to another one.
      setActive((current) => (current ? (list.find((p) => p.id === current.id) ?? null) : null));
      // Identity only exists with a server.
      setMe(local ? null : await api.me());
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) void api.shell().then(setShell);
      else setError(say(e));
    }
  }, [local]);

  useEffect(() => {
    if (ready) void load();
  }, [ready, load]);

  // `scope` overrides which project's rows to load, for the one case the state
  // cannot answer: a caller that has just deleted the active project. React
  // applies setActive on the next render, so this callback still closes over
  // the old value and would ask the server for a project that no longer
  // exists — which answers 404, and 404 renders as "not found, or you no
  // longer have access" next to a delete that in fact worked.
  // 返回本次拉到的行（含共享），失败时返回 null：接管确认后要按它复核锁。
  const refreshProfiles = useCallback(async (scope?: string | null): Promise<Profile[] | null> => {
    if (!ready) {
      setProfiles([]);
      return null;
    }
    try {
      // Projects come along, because their counts change whenever a profile is
      // created, deleted or restored — including from another window or from
      // the agent directly. Refreshing only the rows left the sidebar showing a
      // number the table contradicted.
      // No project selected means every profile on this machine. That is the
      // Profiles view: the master list an operator actually works from, with a
      // project as a filter over it rather than the only way in.
      const [rows, list, current] = await Promise.all([
        api.profiles(
          scope === undefined ? active?.id : (scope ?? undefined),
          // Which side the chosen folder is on. A local folder's contents come
          // from the agent; asking the server about it returns "not found"
          // about a project it has never heard of.
          scope === undefined ? active?.origin : projects.find((p) => p.id === scope)?.origin,
        ),
        api.projects(),
        // The shell too, on every poll rather than only at startup.
        //
        // shell_state is what restarts the agent if it died, and it was called
        // once, on mount. So an agent that stopped while the app was open — a
        // crash, a machine waking from sleep — left the warning on screen for
        // ever and every persona list, launch and proxy call failing, with
        // nothing trying to fix it.
        api.shell(),
      ]);
      setProfiles(rows);
      setProjects(list);
      setShell(current);
      setUpdatedAt(Date.now());
      // Not awaited with the rows: a failure here costs the verdicts, not
      // the list.
      void api.personas().then((ps) => setPersonaIds(new Set(ps.map((x) => x.id))), () => {});
      void api.proxies().then(setProxyList, () => {});
      // A launch notice outlives its launch by exactly one poll.
      //
      // Here rather than in the Close button, because the browser is closed
      // from its own window at least as often as from ours, and a message that
      // only clears when you press the right button is the same bug with a
      // narrower door. A profile that has left the list entirely counts as
      // closed too.
      setNotice((n) => {
        if (n?.forProfile == null) return n;
        const row = rows.find((p) => p.id === n.forProfile);
        const stillOpen =
          row !== undefined &&
          isOpenHere(row, {
            local: current.mode === "local",
            userId: me?.user_id,
            machine: current.machine_name,
          });
        return stillOpen ? n : null;
      });
      // Borrowed profiles come from a different endpoint and a different
      // account's organisation, so they are fetched separately and their
      // failure is not allowed to empty the main list -- a server that answers
      // about your own profiles and stumbles on somebody else's grant should
      // cost you the borrowed ones only.
      let borrowed: Profile[] = [];
      if (current.mode !== "local") {
        try {
          borrowed = await api.sharedWithMe();
          setSharedError(null);
        } catch (e) {
          setSharedError(say(e));
        }
      } else {
        setSharedError(null);
      }
      setShared(borrowed);
      // 执行器按稳定键读最新快照；这里先于下一次渲染更新，批量执行的下一项即可看到。
      latestRef.current = byKey([...rows, ...borrowed]);
      return [...rows, ...borrowed];
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) void api.shell().then(setShell);
      else setError(say(e));
      return null;
    }
  }, [active, ready, me?.user_id]);

  useEffect(() => {
    void refreshProfiles();
    // A browser can be closed from its own window, and in team mode a colleague
    // can take or release a lock. Either way the table has to notice without
    // being asked, or "is this open?" becomes a chat message — the problem the
    // column exists to remove.
    const timer = setInterval(() => void refreshProfiles(), 5_000);
    return () => clearInterval(timer);
  }, [refreshProfiles]);

  // ── 环境状态、选择与执行（docs/27 R1）──
  // 放在所有提前返回之前：hook 的调用顺序必须固定。
  const actionCtx: ActionContext = {
    local,
    userId: me?.user_id,
    machine: shell?.machine_name ?? "",
    personas: personaIds,
  };
  // 筛选后的完整有序结果集：选择、表头和批量都以它为「可见」。
  const shown = filterProfiles(profiles, { query, tag, stage, openOnly }, actionCtx);
  // 工具行用到的派生值：标签、阶段及其计数、本机使用中数量。只在行数据变化时重算。
  const toolbarFacts = useMemo(() => {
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
    return { tags, stages, stageCounts };
  }, [profiles]);
  const selection = useProfileSelection(
    shown.map(profileKey),
    // 账号、来源、项目变化：清空选择。
    `${shell?.mode ?? ""}|${shell?.server_url ?? ""}|${me?.org_id ?? ""}|${me?.user_id ?? ""}|${active?.origin ?? ""}:${active?.id ?? ""}`,
    // 搜索与筛选变化：收缩到可见交集。
    JSON.stringify([query, tag, stage, openOnly]),
  );
  latestRef.current = byKey([...profiles, ...shared]);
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

  const signOut = async () => {
    await api.logout();
    setMe(null);
    setProjects([]);
    setActive(null);
    setShell(await api.shell());
  };

  // Exit sharing over EVERY profile, not the filtered view: the question is
  // how many accounts a site sees from one address.
  const exitCounts = exitSharing(profiles, proxyList);

  const runProxyAction = async (
    action: "check" | "rotate",
    origin: "local" | "team",
    proxyId: string,
  ): Promise<boolean> => {
    const key = proxyActionKey(origin, proxyId);
    const scope = proxyScopeRef.current;
    const activeKey = `${scope}:${key}`;
    if (activeProxyActions.current.has(activeKey)) return false;
    activeProxyActions.current.add(activeKey);
    const previousExit = proxyActions.get(key)?.exit;
    setProxyActions((actions) => new Map(actions).set(key, {
      action,
      status: "pending",
      exit: previousExit,
    }));
    let rechecking = false;
    try {
      if (action === "rotate") {
        const rotated = await api.rotateProxy(proxyId, origin);
        if (!rotated.ok) {
          if (scope === proxyScopeRef.current) {
            setProxyActions((actions) => new Map(actions).set(key, {
              action,
              status: "error",
              exit: previousExit,
              error: say({
                code: rotated.error_code ? `px.${rotated.error_code}` : null,
                message: rotated.error ?? t("px.rotateFailed"),
                vars: { status: rotated.status ?? "" },
              }),
            }));
          }
          return false;
        }
        rechecking = true;
        if (scope === proxyScopeRef.current) {
          setProxyActions((actions) => new Map(actions).set(key, {
            action: "check",
            status: "pending",
            exit: null,
            afterRotation: true,
          }));
        }
      }
      const result = await api.checkProxy("", null, proxyId, origin);
      if (scope === proxyScopeRef.current) {
        setProxyActions((actions) => new Map(actions).set(key, {
          action: "check",
          status: result.ok ? "ok" : "error",
          exit: result.ok
            ? { ip: result.ip, country: result.country, timezone: result.timezone }
            : rechecking ? null : previousExit,
          ms: result.ms,
          checkerCountry: result.checker_country,
          checkerTimezone: result.checker_timezone,
          error: result.ok
            ? undefined
            : say({
              code: result.error_code ? `pxc.${result.error_code}` : null,
              message: result.error,
              vars: { why: result.error_detail ?? "" },
            }),
          errorCode: result.ok ? null : result.error_code,
        }));
      }
      return result.ok;
    } catch (e) {
      if (scope === proxyScopeRef.current) {
        setProxyActions((actions) => new Map(actions).set(key, {
          action: rechecking ? "check" : action,
          status: "error",
          exit: rechecking ? null : previousExit,
          error: say(e),
        }));
      }
      return false;
    } finally {
      activeProxyActions.current.delete(activeKey);
    }
  };

  const checkProfileProxy = async (p: Profile) => {
    if (!p.proxy || (p.origin !== "local" && p.origin !== "team")) return;
    await runProxyAction("check", p.origin, p.proxy.id);
  };

  const rotateProfileProxy = async (p: Profile) => {
    if (!p.proxy || p.origin !== "local") return;
    await runProxyAction("rotate", p.origin, p.proxy.id);
  };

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

  // Read once per render rather than reached for in three places in the JSX.
  const dl = shell?.core_download ?? null;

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
        onSettings={() => { setSettingsTab("general"); setSettingsOpen(true); }}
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
              onClick={() => {
                try {
                  localStorage.setItem("xiumbrowser.update.dismissed", update.latest ?? "");
                } catch {
                  /* a private window: dismissed for this session only */
                }
                setDismissedUpdate(update.latest);
              }}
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
            onOpenSettings={() => { setSettingsTab("team"); setSettingsOpen(true); }}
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
                onClick={() => {
                  try {
                    localStorage.setItem("xiumbrowser.serverUpdate.dismissed", latest);
                  } catch {
                    /* a private window: dismissed for this session only */
                  }
                  setDismissedServer(latest);
                }}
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
                  setEditTab("Proxy");
                  setEditing(noProxyFor);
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

        </div>

        {view === "profiles" && (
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
            onRefresh={() => void refreshProfiles()}
          />
        )}

        {/* No project selected is not the same as a project with no profiles,
            and saying the latter to someone who has been granted nothing sends
            them looking for a profile list that was never theirs. */}
        {view === "proxies" && (
          <Proxies
            profiles={profiles}
            local={local}
            myEmail={me?.email ?? null}
            canCheck={local || me?.role === "owner" || me?.role === "admin"}
            onCheckProxy={(proxy) => runProxyAction("check", local ? "local" : "team", proxy.id)}
            onRotateProxy={(proxy) => runProxyAction("rotate", "local", proxy.id)}
            canRotate={local}
            proxyActionFor={(proxy) => visibleProxyActions.get(proxyActionKey(local ? "local" : "team", proxy.id))}
            onProxySaved={(id) => {
              const key = proxyActionKey(local ? "local" : "team", id);
              setProxyActions((actions) => {
                if (!actions.has(key)) return actions;
                const next = new Map(actions);
                next.delete(key);
                return next;
              });
            }}
          />
        )}
        {view === "extensions" && <ExtensionsView profiles={profiles} />}
        {view === "bookmarks" && <BookmarksView profiles={profiles} />}
        {view === "automations" && <AutomationsView profiles={profiles} initialProfileIds={automationTargetProfiles} />}
        {view === "assistants" && <AssistantsView />}

        {view === "users" && (
          <Users
            projects={projects}
            local={local}
            serverUrl={shell.server_url}
            onSignOut={signOut}
            onConnect={() => { setSettingsTab("team"); setSettingsOpen(true); }}
          />
        )}

        {view === "trash" && (
          <Trash
            onChanged={async () => {
              await load();
              await refreshProfiles();
            }}
          />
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

        {view === "profiles" && (
          <div className="viewBody profilesBody" ref={bodyRef}>
            <ProfileTable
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
              onCheckProxy={checkProfileProxy}
              onRotateProxy={rotateProfileProxy}
              proxyActions={visibleProxyActions}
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
            {inspected && (
              <Inspector
                profile={inspected}
                placement={inspectorPlacement(bodySize.width, windowWidth)}
                ctx={{ ...actionCtx, pending: ops.pending }}
                proxyAction={inspected.proxy && (inspected.origin === "local" || inspected.origin === "team") ? visibleProxyActions.get(proxyActionKey(inspected.origin, inspected.proxy.id)) : undefined}
                onClose={() => setInspectedKey(null)}
                onOpen={ops.open}
                onStop={ops.stop}
                onEdit={(p) => { setEditTab(undefined); setEditing(p); }}
                onNetwork={setNetFor}
                onCheckProxy={checkProfileProxy}
              />
            )}
          </div>
        )}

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
          <NetworkReport proxy={netFor.proxy} onClose={() => setNetFor(null)} />
        )}
        {extFor && (
          <Extensions
            profile={extFor}
            running={isOpenHere(extFor, actionCtx)}
            onClose={() => setExtFor(null)}
          />
        )}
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
