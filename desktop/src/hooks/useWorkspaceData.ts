// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, type LocalProxy, type Me, type Profile, type Project, type Shell } from "../api";
import { byKey, profileKey, type ProfileKey } from "../profileActions";
import { reuseRows, reuseValue } from "../workspace/rows";
import {
  accepts,
  classifyFailure,
  createCoalescer,
  createRefresher,
  looksLikeWake,
  partitionKey,
  sessionChanged,
  snapshotAfterFailure,
  type SessionIdentity,
  type Snapshot,
} from "../workspace/requestScope";

/** 列表轮询周期（锁刷新）：5 秒，与 R3 之前相同。 */
const POLL_MS = 5_000;
/** 窗口隐藏时壳探测降频到 30 秒：仍负责在 Agent 退出时把它拉起来。 */
const HIDDEN_SHELL_MS = 30_000;
const EMPTY_ROWS: Profile[] = [];

/** 工作区数据：壳、账号、项目、环境、共享、设备目录与代理摘要（docs/27 §2 R3–R5）。
 *
 *  R3 移出 App 并做了结构共享与按需刷新目录；R4（A09）在此基础上做**轮询隔离**：
 *  - 请求按「会话代次 + 资源种类 + 来源 + 项目」分区（workspace/requestScope.ts），
 *    同一分区同时只发一轮，手动刷新排队合并；
 *  - 每轮返回时核对代次与当前范围，过期结果连错误一起丢弃——慢项目 A 最后返回也不会
 *    盖掉已经显示的项目 B；
 *  - 注销、换账号或组织（会话身份变化）立即开始新代次：行、共享、项目、目录与最新快照清空，
 *    旧代次的请求返回后被丢弃；
 *  - 普通瞬时故障保留同一范围带时间的旧快照并标记 `stale`（检查器与底栏据此提示，
 *    接管这类依赖新锁的写操作暂停）；401 / 403 / 404 立即清空该范围；
 *  - 壳探测独立成功或失败，不再与列表绑在一起；共享列表单独失败、单独重试；
 *  - 休眠恢复、回到前台、网络恢复时安排一次合并刷新；窗口隐藏时列表暂停、壳探测降频。
 *  5 秒锁刷新与 `shell_state` 的 Agent 恢复职责保持不变。 */
export function useWorkspaceData(options: {
  say: (e: unknown) => string;
  setError: (e: string | null) => void;
  /** 每轮成功刷新后回调（App 用它让「启动受限」提示在环境关闭后消失）。 */
  onRefreshed?: (rows: Profile[], shell: Shell, me: Me | null) => void;
}) {
  // The shell answers what the interface cannot know on its own: whether this
  // installation works alone or against a server, what this machine is called,
  // and whether there is a live session.
  const [shell, setShellRaw] = useState<Shell | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [active, setActive] = useState<Project | null>(null);
  const [profilesSnap, setProfilesSnap] = useState<Snapshot<Profile[]> | null>(null);
  // For the row verdicts (consistency.ts): which personas exist, and which
  // exit each proxy was last seen coming out of.
  const [personaIds, setPersonaIds] = useState<ReadonlyMap<string, string> | null>(null);
  const [proxyList, setProxyList] = useState<LocalProxy[] | null>(null);
  // 共享列表单独一个快照：失败时保留旧行并给出原因，可单独重试（docs/27 A04、A09）。
  const [sharedSnap, setSharedSnap] = useState<Snapshot<Profile[]> | null>(null);
  // 最新的行快照（本机、团队与共享），按 profileKey。执行器在发送前读它重新判定。
  const latestRef = useRef<ReadonlyMap<ProfileKey, Profile>>(new Map());
  const refresher = useRef(createRefresher()).current;
  if (import.meta.env.DEV) {
    // 开发期验收读取：命令数、合并数、丢弃的过期响应（docs/27 §2「前后对比」）。
    (window as unknown as { __xbRefreshStats?: unknown }).__xbRefreshStats = refresher.stats;
  }

  const optsRef = useRef(options);
  optsRef.current = options;

  /** 内容相同则保留旧引用。 */
  const setShell = useCallback((next: Shell) => {
    setShellRaw((prev) => (prev ? reuseValue(prev, next) : next));
  }, []);

  useEffect(() => {
    // Caught, because this is the one call with nothing behind it. Without a
    // catch a failure here left the splash on screen for ever.
    api.shell().then(setShell, (e) => setFatal(optsRef.current.say(e)));
  }, [setShell]);

  const local = shell?.mode === "local";
  // Local mode has nobody to sign in as. Team mode does, and until it happens
  // there is nothing to show.
  const ready = shell !== null && (local || shell.signed_in);

  // ── 会话代次 ──
  // 在渲染期间推进（幂等：同一身份重复渲染不再加一），这样身份变化的那一帧
  // 派生出的分区就已经不同，旧数据当帧即不再显示；清理状态放在下面的 effect。
  const identity: SessionIdentity | null = shell
    ? { mode: shell.mode, server: shell.server_url, signedIn: shell.signed_in, orgId: me?.org_id ?? null, userId: me?.user_id ?? null }
    : null;
  const session = useRef<{ id: SessionIdentity | null; epoch: number; signedOut: boolean }>({ id: null, epoch: 0, signedOut: false });
  if (identity) {
    const prev = session.current.id;
    if (sessionChanged(prev, identity)) {
      // 模式、服务器或登录状态变了：旧账号整体失效（me 也要清掉）；
      // 只是账号或组织变了：新的 me 已经到手，保留它。
      const signedOut = prev !== null && (prev.mode !== identity.mode || prev.server !== identity.server || prev.signedIn !== identity.signedIn);
      session.current = { id: identity, epoch: session.current.epoch + 1, signedOut };
    } else {
      session.current.id = identity;
    }
  }
  const epoch = session.current.epoch;
  const epochRef = useRef(epoch);
  epochRef.current = epoch;

  // 新代次：清空与账号相关的一切，忘掉所有分区的在途请求（返回后会被丢弃）。
  const seenEpoch = useRef(epoch);
  useEffect(() => {
    if (seenEpoch.current === epoch) {
      return;
    }
    seenEpoch.current = epoch;
    refresher.reset();
    setProfilesSnap(null);
    setSharedSnap(null);
    setProjects([]);
    setActive(null);
    setPersonaIds(null);
    setProxyList(null);
    latestRef.current = new Map();
    // 注销、换服务器：旧账号的 me 不再可信。重新登录后由 load() 重新取。
    if (session.current.signedOut) {
      setMe(null);
    }
  }, [epoch, refresher]);

  const load = useCallback(async () => {
    optsRef.current.setError(null);
    const ep = epochRef.current;
    try {
      const list = await api.projects();
      if (ep !== epochRef.current) {
        return;
      }
      setProjects((prev) => reuseRows(prev, list, projectKey));
      // The app opens on every profile, not on whichever project happened to
      // sort first. A project that disappears while selected drops the filter
      // rather than jumping to another one.
      setActive((current) => (current ? (list.find((p) => p.id === current.id) ?? null) : null));
      // Identity only exists with a server.
      const who = local ? null : await api.me();
      if (ep !== epochRef.current) {
        return;
      }
      setMe((prev) => (prev && who ? reuseValue(prev, who) : who));
    } catch (e) {
      if (ep !== epochRef.current) {
        return;
      }
      if (e instanceof ApiError && e.status === 401) {
        void api.shell().then(setShell);
      } else {
        optsRef.current.setError(optsRef.current.say(e));
      }
    }
  }, [local, setShell]);

  useEffect(() => {
    if (ready) {
      void load();
    }
  }, [ready, load]);

  /** 设备目录与代理摘要：启动、手动刷新、写入后与每分钟低频刷新。 */
  const refreshCatalog = useCallback(() => {
    const ep = epochRef.current;
    void refresher.run(
      partitionKey(ep, "catalog"),
      async () => {
        const [ps, list] = await Promise.allSettled([api.personas(), api.proxies()]);
        if (ep !== epochRef.current) {
          refresher.drop();
          return;
        }
        if (ps.status === "fulfilled") {
          setPersonaIds((prev) => {
            // id → 系统：行上的提醒既要知道人设还在不在，也要知道它是哪种系统。
            const next = new Map(ps.value.map((x) => [x.id, x.os]));
            return prev && prev.size === next.size && [...next].every(([id, os]) => prev.get(id) === os) ? prev : next;
          });
        }
        if (list.status === "fulfilled") {
          setProxyList((prev) => (prev ? reuseRows(prev, list.value, (x) => x.id) : list.value));
        }
      },
      true,
    );
  }, [refresher]);

  const activeRef = useRef(active);
  activeRef.current = active;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const meRef = useRef(me);
  meRef.current = me;
  const shellRef = useRef(shell);
  shellRef.current = shell;
  const sharedRef = useRef<Profile[]>(EMPTY_ROWS);

  /** 当前要显示的列表分区。 */
  const wantedProfiles = partitionKey(epoch, "profiles", { origin: active?.origin ?? null, projectId: active?.id ?? null });
  const wantedRef = useRef(wantedProfiles);
  wantedRef.current = wantedProfiles;

  /** 壳探测：独立成功或失败。`shell_state` 顺带负责在 Agent 退出时重启它。 */
  const probeShell = useCallback(
    (manual: boolean) =>
      refresher.run(
        partitionKey(epochRef.current, "shell"),
        async () => {
          try {
            setShell(await api.shell());
          } catch {
            // 壳探测失败不影响列表；下一轮再试。
          }
        },
        manual,
      ),
    [refresher, setShell],
  );

  /** 共享给我的：单独的分区与快照，失败不清空主列表。 */
  const refreshShared = useCallback(
    async (manual: boolean): Promise<Profile[] | null> => {
      const ep = epochRef.current;
      const part = partitionKey(ep, "shared");
      if (shellRef.current?.mode !== "team") {
        setSharedSnap((prev) => (prev === null ? prev : null));
        sharedRef.current = EMPTY_ROWS;
        return EMPTY_ROWS;
      }
      return refresher.run(
        part,
        async () => {
          try {
            const rows = await api.sharedWithMe();
            if (ep !== epochRef.current) {
              refresher.drop();
              return null;
            }
            setSharedSnap((prev) => ({
              partition: part,
              data: prev && prev.partition === part ? reuseRows(prev.data, rows, profileKey) : rows,
              at: Date.now(),
              failedAt: null,
              failure: null,
            }));
            sharedRef.current = rows;
            return rows;
          } catch (e) {
            if (ep !== epochRef.current) {
              refresher.drop();
              return null;
            }
            const kind = classifyFailure(e);
            setSharedSnap((prev) => snapshotAfterFailure(prev, part, kind, optsRef.current.say(e), Date.now(), EMPTY_ROWS));
            if (kind !== "transient") {
              sharedRef.current = EMPTY_ROWS;
            }
            return null;
          }
        },
        manual,
      );
    },
    [refresher],
  );

  // `scope` overrides which project's rows to load, for the one case the state
  // cannot answer: a caller that has just deleted the active project.
  // 返回本次拉到的行（含共享），失败或过期时返回 null：接管确认后要按它复核锁。
  const refreshRows = useCallback(
    async (manual: boolean, scope?: string | null): Promise<Profile[] | null> => {
      if (!ready) {
        return null;
      }
      const ep = epochRef.current;
      const current0 = activeRef.current;
      const projectId = scope === undefined ? (current0?.id ?? null) : scope;
      // Which side the chosen folder is on.
      const origin = scope === undefined ? (current0?.origin ?? null) : (projectsRef.current.find((p) => p.id === scope)?.origin ?? null);
      const part = partitionKey(ep, "profiles", { origin, projectId });
      const sent = { epoch: ep, partition: part };
      const now = () => ({ epoch: epochRef.current, partition: wantedRef.current });
      const rowsRound = refresher.run(
        part,
        async (): Promise<Profile[] | null> => {
          // Projects come along, because their counts change whenever a
          // profile is created, deleted or restored. 项目计数失败不影响行。
          const [rowsR, listR] = await Promise.allSettled([api.profiles(projectId ?? undefined, origin ?? undefined), api.projects()]);
          if (!accepts(now(), sent)) {
            // 慢范围最后返回：结果与错误一起丢弃（A09）。
            refresher.drop();
            return null;
          }
          if (listR.status === "fulfilled") {
            setProjects((prev) => reuseRows(prev, listR.value, projectKey));
          }
          if (rowsR.status === "rejected") {
            const e = rowsR.reason;
            const kind = classifyFailure(e);
            if (kind === "signedOut") {
              // 会话已失效：壳会报告未登录，身份变化随即清空全部数据。
              void api.shell().then(setShell, () => {});
            }
            setProfilesSnap((prev) => snapshotAfterFailure(prev, part, kind, optsRef.current.say(e), Date.now(), EMPTY_ROWS));
            return null;
          }
          const rows = rowsR.value;
          setProfilesSnap((prev) => ({
            partition: part,
            data: prev && prev.partition === part ? reuseRows(prev.data, rows, profileKey) : rows,
            at: Date.now(),
            failedAt: null,
            failure: null,
          }));
          const sh = shellRef.current;
          if (sh) {
            optsRef.current.onRefreshed?.(rows, sh, meRef.current);
          }
          return rows;
        },
        manual,
      );
      const [rows, borrowed] = await Promise.all([rowsRound, refreshShared(manual)]);
      if (rows === null || ep !== epochRef.current) {
        return null;
      }
      const all = [...rows, ...(borrowed ?? sharedRef.current)];
      // 执行器按稳定键读最新快照；这里先于下一次渲染更新，批量执行的下一项即可看到。
      latestRef.current = byKey(all);
      return all;
    },
    // 范围（项目）或代次变化时换一个回调：轮询随之重建并立即拉取新范围。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ready, refresher, refreshShared, setShell, active?.id, active?.origin, epoch],
  );

  /** 手动刷新（写入后、重试、接管复核）：排在在途一轮之后，多次合并为一轮。 */
  const refreshProfiles = useCallback((scope?: string | null) => refreshRows(true, scope), [refreshRows]);

  /** 全部刷新一次：列表、共享、壳、目录。唤醒与聚焦时用，经合并调度只执行一次。 */
  const refreshAllRef = useRef<() => void>(() => {});
  refreshAllRef.current = () => {
    void refreshRows(true);
    void probeShell(true);
    if (ready) {
      refreshCatalog();
    }
  };
  const coalescer = useMemo(() => createCoalescer(() => refreshAllRef.current(), 250), []);

  // A browser can be closed from its own window, and in team mode a colleague
  // can take or release a lock. Either way the table has to notice without
  // being asked.
  // 范围（项目、账号）变化时 refreshRows 换新，定时器随之重建并立即拉取新范围。
  useEffect(() => {
    void refreshRows(true);
    let last = Date.now();
    let hiddenTicks = 0;
    const tick = () => {
      const now = Date.now();
      // 两次回调间隔远超周期：机器睡眠过，安排一次合并刷新。
      const woke = looksLikeWake(last, now, POLL_MS);
      last = now;
      if (woke) {
        coalescer.trigger();
        return;
      }
      if (document.hidden) {
        // 隐藏时列表暂停，壳探测降频（Agent 恢复仍由它负责）。
        hiddenTicks += 1;
        if (hiddenTicks * POLL_MS >= HIDDEN_SHELL_MS) {
          hiddenTicks = 0;
          void probeShell(false);
        }
        return;
      }
      hiddenTicks = 0;
      void refreshRows(false);
      void probeShell(false);
    };
    const timer = setInterval(tick, POLL_MS);
    const onVisible = () => {
      if (!document.hidden) {
        coalescer.trigger();
      }
    };
    const onFocus = () => coalescer.trigger();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onFocus);
    return () => {
      clearInterval(timer);
      coalescer.cancel();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onFocus);
    };
  }, [refreshRows, probeShell, coalescer]);

  // 目录：就绪时取一次，之后每分钟一次（窗口隐藏时跳过）。
  useEffect(() => {
    if (!ready) {
      return;
    }
    refreshCatalog();
    const timer = setInterval(() => {
      if (!document.hidden) {
        refreshCatalog();
      }
    }, 60_000);
    return () => clearInterval(timer);
  }, [ready, refreshCatalog]);

  /** 注销：立即清空账号相关的数据。 */
  const signOut = useCallback(async () => {
    await api.logout();
    setMe(null);
    setProjects([]);
    setActive(null);
    setProfilesSnap(null);
    setSharedSnap(null);
    latestRef.current = new Map();
    setShell(await api.shell());
  }, [setShell]);

  // ── 派生：只显示当前分区的数据 ──
  const rowsVisible = ready && profilesSnap !== null && profilesSnap.partition === wantedProfiles;
  const profiles = rowsVisible ? profilesSnap.data : EMPTY_ROWS;
  const wantedShared = partitionKey(epoch, "shared");
  const sharedVisible = sharedSnap !== null && sharedSnap.partition === wantedShared;
  const shared = sharedVisible ? sharedSnap.data : EMPTY_ROWS;
  const sharedError = sharedVisible ? sharedSnap.failure : null;
  /** 当前范围的数据状态：加载中、带时间的旧快照（最近一次刷新失败）。 */
  const freshness = useMemo(
    () => ({
      loading: ready && !rowsVisible,
      // 底栏只显示时:分，取整到分钟避免每轮都重渲染。
      at: rowsVisible && profilesSnap.at > 0 ? Math.floor(profilesSnap.at / 60_000) * 60_000 : null,
      failure: rowsVisible ? profilesSnap.failure : null,
    }),
    [ready, rowsVisible, profilesSnap],
  );

  return {
    shell,
    setShell,
    fatal,
    me,
    projects,
    active,
    setActive,
    profiles,
    shared,
    sharedError,
    personaIds,
    proxyList,
    /** 最近一次成功刷新的时间（取整到分钟）。 */
    updatedAt: freshness.at,
    freshness,
    /** 显示的是旧快照：依赖新锁的写操作（接管）暂停。 */
    stale: freshness.failure !== null,
    /** 会话身份键：活动中心、检测结果等按它隔离。 */
    sessionKey: identity ? `${epoch}|${identity.mode}|${identity.server ?? ""}|${identity.signedIn}` : "boot",
    latestRef,
    local,
    ready,
    load,
    refreshProfiles,
    refreshShared: () => void refreshShared(true),
    refreshCatalog,
    signOut,
    /** 刷新统计（命令数、合并数、丢弃的过期响应），供验收比较。 */
    refreshStats: refresher.stats,
  };
}

function projectKey(p: Project): string {
  return `${p.origin}:${p.id}`;
}
