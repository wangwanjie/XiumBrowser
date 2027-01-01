// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useRef, useState } from "react";
import { api, ApiError, type LaunchResult, type Profile } from "../api";
import {
  createOpGate,
  profileKey,
  profileState,
  reasonText,
  sameLock,
  type ActionContext,
  type PendingOp,
  type ProfileKey,
  type ProfileState,
  type Translate,
} from "../profileActions";
import type { Activity, RowError } from "./useActivity";
import type { ItemOutcome } from "../workspace/batches";

interface Deps {
  ctx: Omit<ActionContext, "pending">;
  /** 最新渲染的快照，按 profileKey。执行前用它重新判定。 */
  latest: () => ReadonlyMap<ProfileKey, Profile>;
  /** 重新拉取列表（手动刷新，排在在途一轮之后合并）；返回新行（含共享），失败或过期时返回 null。 */
  refresh: () => Promise<Profile[] | null>;
  ask: (req: { title: string; detail?: string; confirmLabel: string; danger?: boolean }) => Promise<string | null>;
  t: Translate;
  say: (e: unknown) => string;
  /** 活动中心：批次执行与行内错误（docs/27 R4）。 */
  activity: Pick<Activity, "batches" | "start" | "setRowError">;
  /** 启动成功后的附加处理（限制说明等）。 */
  onLaunched?: (p: Profile, res: LaunchResult) => void;
}

/** 环境的打开、关闭、接管与批量执行（docs/27 R1、R4）。
 *
 *  行按钮、批量栏、命令面板和原生菜单都走这里：同一行同时只有一个在途请求；
 *  执行前按稳定键从最新快照重新判定，状态已变就不发送并在行内说明；
 *  强制接管只在用户确认、且确认后重新拉取的锁仍是确认时那一把时发送。
 *
 *  R4：单个环境的失败留在那一行（行内错误），不再占用顶部错误栏；批量打开 / 关闭
 *  交给活动中心逐项派发（首错暂停、只重试失败项、继续剩余、取消未派发项），
 *  每项完成后只请求一次合并刷新，不再逐项等待整表刷新。 */
export function useProfileOps(deps: Deps) {
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const gate = useRef(createOpGate()).current;
  const [pending, setPending] = useState<ReadonlyMap<ProfileKey, PendingOp>>(() => new Map());

  const mark = (key: ProfileKey, op: PendingOp | null) => {
    setPending((prev) => {
      const next = new Map(prev);
      if (op === null) {
        next.delete(key);
      } else {
        next.set(key, op);
      }
      return next;
    });
  };

  const rowError = (key: ProfileKey, err: RowError | null) => depsRef.current.activity.setRowError(key, err);

  /** 失败原因转成行内错误；缺代理时附带修复入口。 */
  const failure = (e: unknown): RowError => {
    const d = depsRef.current;
    const inProxy = e instanceof ApiError && (e.code === "err.noProxy" || e.code === "err.exitUnresolved");
    if (e instanceof ApiError && e.code === "err.cookieKeyLost") {
      return { text: d.say(e), fix: "cookies" };
    }
    return { text: d.say(e), fix: inProxy ? "proxy" : undefined };
  };

  /** 按稳定键取最新的行并判定。行已不在列表中时返回 null。 */
  const fresh = (p: Pick<Profile, "origin" | "id">): { row: Profile; state: ProfileState } | null => {
    const d = depsRef.current;
    const row = d.latest().get(profileKey(p));
    if (!row) {
      return null;
    }
    // 在途判断交给同步门闩：渲染期的 pending 可能比门闩晚一拍。
    return { row, state: profileState(row, d.ctx) };
  };

  const stale = (p: Profile) => {
    const d = depsRef.current;
    rowError(profileKey(p), { text: d.t("row.stateChanged", { name: p.name }) });
    void d.refresh();
  };

  /** 实际发送一次启动；门闩占位失败（重复点击）时直接返回。 */
  const send = async (row: Profile, op: "launch" | "takeOver"): Promise<boolean> => {
    const d = depsRef.current;
    const key = profileKey(row);
    if (!gate.begin(key, op)) {
      return false;
    }
    mark(key, op);
    rowError(key, null);
    try {
      const force = op === "takeOver";
      const res = await api.launch(row.id, force, row.origin).catch(async (e: unknown) => {
        // 出口位置未知：由人决定要不要照样打开。批量打开不逐个弹窗（runItem），
        // 失败留在行上，之后单独打开这一行即可确认。
        if (!(e instanceof ApiError) || e.code !== "err.exitUnresolved") {
          throw e;
        }
        const go = await d.ask({
          title: d.t("row.openAnywayTitle", { name: row.name }),
          detail: d.say(e),
          confirmLabel: d.t("row.openAnyway"),
          danger: true,
        });
        if (go === null) {
          throw e;
        }
        return api.launch(row.id, force, row.origin, true);
      });
      d.onLaunched?.(row, res);
      await d.refresh();
      return true;
    } catch (e) {
      rowError(key, failure(e));
      // 冲突（例如锁刚被别人拿走）之后刷新，让行显示新状态。
      void d.refresh();
      return false;
    } finally {
      gate.end(key);
      mark(key, null);
    }
  };

  const open = async (p: Profile) => {
    const now = fresh(p);
    if (gate.has(profileKey(p))) {
      return;
    }
    if (!now || !now.state.allowed.open) {
      const d = depsRef.current;
      const why = now ? reasonText(d.t, now.row, now.state) : null;
      if (why) {
        rowError(profileKey(p), { text: why });
      } else {
        stale(p);
      }
      return;
    }
    await send(now.row, "launch");
  };

  const takeOver = async (p: Profile) => {
    const d = depsRef.current;
    const key = profileKey(p);
    const before = fresh(p);
    if (gate.has(key) || !before || !before.state.allowed.takeOver || !before.row.lock) {
      if (!gate.has(key)) {
        stale(p);
      }
      return;
    }
    const seen = before.row.lock;
    const go = await d.ask({
      title: d.t("row.takeOverTitle", { name: before.row.name }),
      detail: d.t("row.takeOverDetail", { who: seen.user_email, machine: seen.machine_name }),
      confirmLabel: d.t("row.takeOver"),
      danger: true,
    });
    if (go === null) {
      return;
    }
    // 确认期间锁可能已释放、换人或重新上锁：重新拉取后再核对一次。
    const rows = await d.refresh();
    const after = rows?.find((r) => profileKey(r) === key);
    if (!after || !sameLock(seen, after.lock) || !profileState(after, depsRef.current.ctx).allowed.takeOver) {
      stale(p);
      return;
    }
    await send(after, "takeOver");
  };

  const stop = async (p: Profile) => {
    const d = depsRef.current;
    const now = fresh(p);
    const key = profileKey(p);
    if (!now || !now.state.allowed.close) {
      if (!gate.has(key)) {
        stale(p);
      }
      return;
    }
    if (!gate.begin(key, "stop")) {
      return;
    }
    mark(key, "stop");
    rowError(key, null);
    try {
      await api.stop(now.row.id, now.row.origin);
      await d.refresh();
    } catch (e) {
      rowError(key, failure(e));
      void d.refresh();
    } finally {
      gate.end(key);
      mark(key, null);
    }
  };

  /** 批次中的一项：轮到它时按最新快照重新判定，期间被别人打开、被关闭或被删除的
   *  不发送，计为「已跳过」并写明原因；失败写进行内错误。每项完成后只请求一次合并刷新。 */
  const runItem = async (kind: "open" | "close", key: ProfileKey): Promise<ItemOutcome> => {
    const d = depsRef.current;
    const [origin, ...rest] = key.split(":");
    const now = fresh({ origin: origin as Profile["origin"], id: rest.join(":") });
    if (!now) {
      return { ok: false, skipped: true, error: d.t("act.gone") };
    }
    const allowed = kind === "open" ? now.state.allowed.open : now.state.allowed.close;
    if (!allowed || !gate.begin(key, kind === "open" ? "launch" : "stop")) {
      const why = reasonText(d.t, now.row, now.state) ?? d.t("row.stateChanged", { name: now.row.name });
      return { ok: false, skipped: true, error: why };
    }
    mark(key, kind === "open" ? "launch" : "stop");
    rowError(key, null);
    try {
      if (kind === "open") {
        const res = await api.launch(now.row.id, false, now.row.origin);
        d.onLaunched?.(now.row, res);
      } else {
        await api.stop(now.row.id, now.row.origin);
      }
      void d.refresh();
      return { ok: true };
    } catch (e) {
      const err = failure(e);
      rowError(key, err);
      void d.refresh();
      return { ok: false, error: err.text };
    } finally {
      gate.end(key);
      mark(key, null);
    }
  };

  /** 批量打开 / 关闭：交给活动中心，串行、首错暂停。
   *  已在其他进行中批次里排队的环境不重复加入。 */
  const startBatch = (kind: "open" | "close", targets: Profile[]): Promise<unknown> => {
    const d = depsRef.current;
    const queued = new Set<string>();
    for (const b of d.activity.batches) {
      if (b.kind === "open" || b.kind === "close") {
        for (const it of b.items) {
          if (it.status === "pending" || it.status === "running") {
            queued.add(it.key);
          }
        }
      }
    }
    const list = targets.filter((p) => !queued.has(profileKey(p))).map((p) => ({ key: profileKey(p), label: p.name }));
    return d.activity.start(kind, list, (key) => runItem(kind, key), { concurrency: 1, pauseOnError: true });
  };

  return {
    pending,
    open,
    takeOver,
    stop,
    openMany: (targets: Profile[]) => startBatch("open", targets),
    closeMany: (targets: Profile[]) => startBatch("close", targets),
  };
}
