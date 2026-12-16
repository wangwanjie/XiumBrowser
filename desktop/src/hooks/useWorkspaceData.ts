// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, type LocalProxy, type Me, type Profile, type Project, type Shell } from "../api";
import { byKey, profileKey, type ProfileKey } from "../profileActions";
import { reuseRows, reuseValue } from "../workspace/rows";

/** 工作区数据：壳、账号、项目、环境、共享、设备目录与代理摘要（docs/27 §2 R3–R5「提 useWorkspaceData」）。
 *
 *  从 App 原样移出的数据通路，`api.ts` 仍是唯一的适配点。R3 只改了两件事：
 *  - **结构共享**：每轮轮询先比较内容，未变的数据沿用旧引用（workspace/rows.ts），
 *    静置时整个工作区不再每 5 秒重渲染一次；
 *  - **按需刷新目录**：设备目录与代理摘要在启动、手动刷新、写入后（`refreshCatalog`）
 *    以及每分钟低频刷新，不再跟着 5 秒轮询；窗口隐藏时暂停轮询，回到前台立刻补一次。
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
  const [profiles, setProfiles] = useState<Profile[]>([]);
  // For the row verdicts (consistency.ts): which personas exist, and which
  // exit each proxy was last seen coming out of.
  const [personaIds, setPersonaIds] = useState<Set<string> | null>(null);
  const [proxyList, setProxyList] = useState<LocalProxy[] | null>(null);
  const [shared, setShared] = useState<Profile[]>([]);
  // 共享列表加载失败的原因。失败时手里的空数组不代表「没人共享」（docs/27 A04）。
  const [sharedError, setSharedError] = useState<string | null>(null);
  /** 最近一次成功刷新的时间（取整到分钟：底栏只显示时:分，避免每轮都重渲染）。 */
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  // 最新的行快照（本机、团队与共享），按 profileKey。执行器在发送前读它重新判定。
  const latestRef = useRef<ReadonlyMap<ProfileKey, Profile>>(new Map());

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

  const load = useCallback(async () => {
    optsRef.current.setError(null);
    try {
      const list = await api.projects();
      setProjects((prev) => reuseRows(prev, list, projectKey));
      // The app opens on every profile, not on whichever project happened to
      // sort first. A project that disappears while selected drops the filter
      // rather than jumping to another one.
      setActive((current) => (current ? (list.find((p) => p.id === current.id) ?? null) : null));
      // Identity only exists with a server.
      const who = local ? null : await api.me();
      setMe((prev) => (prev && who ? reuseValue(prev, who) : who));
    } catch (e) {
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
    void api.personas().then(
      (ps) =>
        setPersonaIds((prev) => {
          const next = new Set(ps.map((x) => x.id));
          return prev && prev.size === next.size && [...next].every((id) => prev.has(id)) ? prev : next;
        }),
      () => {},
    );
    void api.proxies().then((list) => setProxyList((prev) => (prev ? reuseRows(prev, list, (x) => x.id) : list)), () => {});
  }, []);

  const activeRef = useRef(active);
  activeRef.current = active;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const meRef = useRef(me);
  meRef.current = me;
  // 定时轮询：上一轮未返回时跳过本轮，避免慢响应时请求堆积。
  // 显式调用（写入后、接管复核、手动刷新）总是发起新的一轮，拿到的是写入之后的数据。
  const inflight = useRef<Promise<Profile[] | null> | null>(null);

  // `scope` overrides which project's rows to load, for the one case the state
  // cannot answer: a caller that has just deleted the active project.
  // 返回本次拉到的行（含共享），失败时返回 null：接管确认后要按它复核锁。
  const refreshProfiles = useCallback(
    async (scope?: string | null): Promise<Profile[] | null> => {
      if (!ready) {
        setProfiles((prev) => (prev.length === 0 ? prev : []));
        return null;
      }
      const run = async (): Promise<Profile[] | null> => {
        try {
          const current0 = activeRef.current;
          // Projects come along, because their counts change whenever a
          // profile is created, deleted or restored. The shell too, on every
          // poll: shell_state is what restarts the agent if it died.
          const [rows, list, current] = await Promise.all([
            api.profiles(
              scope === undefined ? current0?.id : (scope ?? undefined),
              // Which side the chosen folder is on.
              scope === undefined ? current0?.origin : projectsRef.current.find((p) => p.id === scope)?.origin,
            ),
            api.projects(),
            api.shell(),
          ]);
          setProfiles((prev) => reuseRows(prev, rows, profileKey));
          setProjects((prev) => reuseRows(prev, list, projectKey));
          setShell(current);
          setUpdatedAt(Math.floor(Date.now() / 60_000) * 60_000);
          optsRef.current.onRefreshed?.(rows, current, meRef.current);
          // Borrowed profiles come from a different endpoint, and their
          // failure is not allowed to empty the main list.
          let borrowed: Profile[] = [];
          if (current.mode !== "local") {
            try {
              borrowed = await api.sharedWithMe();
              setSharedError(null);
            } catch (e) {
              setSharedError(optsRef.current.say(e));
            }
          } else {
            setSharedError(null);
          }
          setShared((prev) => reuseRows(prev, borrowed, profileKey));
          // 执行器按稳定键读最新快照；这里先于下一次渲染更新，批量执行的下一项即可看到。
          latestRef.current = byKey([...rows, ...borrowed]);
          return [...rows, ...borrowed];
        } catch (e) {
          if (e instanceof ApiError && e.status === 401) {
            void api.shell().then(setShell);
          } else {
            optsRef.current.setError(optsRef.current.say(e));
          }
          return null;
        }
      };
      const p = run();
      inflight.current = p;
      try {
        return await p;
      } finally {
        if (inflight.current === p) {
          inflight.current = null;
        }
      }
    },
    // active、账号变化时换一个回调，轮询随之重建并立即拉取新范围
    [active?.id, active?.origin, ready, me?.user_id, setShell],
  );

  // A browser can be closed from its own window, and in team mode a colleague
  // can take or release a lock. Either way the table has to notice without
  // being asked. 窗口隐藏时不轮询，回到前台立刻补一次。
  useEffect(() => {
    void refreshProfiles();
    const tick = () => {
      if (!document.hidden && !inflight.current) {
        void refreshProfiles();
      }
    };
    const timer = setInterval(tick, 5_000);
    const onVisible = () => {
      if (!document.hidden) {
        void refreshProfiles();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshProfiles]);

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
    setProfiles([]);
    setShared([]);
    latestRef.current = new Map();
    setShell(await api.shell());
  }, [setShell]);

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
    updatedAt,
    latestRef,
    local,
    ready,
    load,
    refreshProfiles,
    refreshCatalog,
    signOut,
  };
}

function projectKey(p: Project): string {
  return `${p.origin}:${p.id}`;
}
