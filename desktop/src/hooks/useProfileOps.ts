// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useRef, useState } from "react";
import { api, type LaunchResult, type Profile } from "../api";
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

interface Deps {
  ctx: Omit<ActionContext, "pending">;
  /** 最新渲染的快照，按 profileKey。执行前用它重新判定。 */
  latest: () => ReadonlyMap<ProfileKey, Profile>;
  /** 重新拉取列表；返回新行（含共享），失败时返回 null。 */
  refresh: () => Promise<Profile[] | null>;
  ask: (req: { title: string; detail?: string; confirmLabel: string; danger?: boolean }) => Promise<string | null>;
  t: Translate;
  say: (e: unknown) => string;
  setError: (text: string | null) => void;
  /** 启动成功后的附加处理（限制说明等）。 */
  onLaunched?: (p: Profile, res: LaunchResult) => void;
  /** 启动失败后的附加处理（缺代理时给出修复入口等）。 */
  onLaunchFailed?: (p: Profile, e: unknown) => void;
}

/** 环境的打开、关闭、接管与批量执行（docs/27 R1）。
 *
 *  行按钮、批量栏和命令面板都走这里：同一行同时只有一个在途请求；
 *  执行前按稳定键从最新快照重新判定，状态已变就不发送并说明；
 *  强制接管只在用户确认、且确认后重新拉取的锁仍是确认时那一把时发送。 */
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

  /** 按稳定键取最新的行并判定。行已不在列表中时返回 null。 */
  const fresh = (p: Profile): { row: Profile; state: ProfileState } | null => {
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
    d.setError(d.t("row.stateChanged", { name: p.name }));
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
    d.setError(null);
    try {
      const res = await api.launch(row.id, op === "takeOver", row.origin);
      d.onLaunched?.(row, res);
      await d.refresh();
      return true;
    } catch (e) {
      d.setError(d.say(e));
      d.onLaunchFailed?.(row, e);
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
        d.setError(`${p.name}: ${why}`);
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
    try {
      await api.stop(now.row.id, now.row.origin);
      await d.refresh();
    } catch (e) {
      d.setError(d.say(e));
      void d.refresh();
    } finally {
      gate.end(key);
      mark(key, null);
    }
  };

  /** 批量执行，逐个串行。
   *
   *  每一项在轮到它时按最新快照重新判定：期间被别人打开、被关闭或被删除的
   *  不发送，计入「状态已变」。打开时首错暂停，关闭时同样首错暂停；
   *  结束时报告完成、失败、未开始三组数量，合计等于本批目标数。 */
  const runBatch = async (kind: "open" | "close", targets: Profile[]): Promise<void> => {
    const d = depsRef.current;
    const total = targets.length;
    let done = 0;
    let changed = 0;
    if (kind === "open") {
      d.setError(d.t("bar.openingMany"));
    }
    for (let i = 0; i < targets.length; i++) {
      const p = targets[i];
      const key = profileKey(p);
      const now = fresh(p);
      const ok = now && (kind === "open" ? now.state.allowed.open : now.state.allowed.close);
      if (!now || !ok || !gate.begin(key, kind === "open" ? "launch" : "stop")) {
        changed += 1;
        continue;
      }
      mark(key, kind === "open" ? "launch" : "stop");
      try {
        if (kind === "open") {
          const res = await api.launch(now.row.id, false, now.row.origin);
          d.onLaunched?.(now.row, res);
        } else {
          await api.stop(now.row.id, now.row.origin);
        }
        done += 1;
        await d.refresh();
      } catch (e) {
        const left = total - done - changed - 1;
        d.setError(d.t(kind === "open" ? "bar.openStopped" : "bar.closeStopped", {
          done,
          total,
          name: now.row.name,
          why: d.say(e),
          left,
        }));
        if (kind === "open") {
          d.onLaunchFailed?.(now.row, e);
        }
        void d.refresh();
        return;
      } finally {
        gate.end(key);
        mark(key, null);
      }
    }
    d.setError(changed > 0 ? d.t("bar.batchChanged", { n: changed }) : null);
  };

  return {
    pending,
    open,
    takeOver,
    stop,
    openMany: (targets: Profile[]) => runBatch("open", targets),
    closeMany: (targets: Profile[]) => runBatch("close", targets),
  };
}
