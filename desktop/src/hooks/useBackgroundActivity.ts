// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useRef, useState } from "react";
import { api, type Farm, type MirrorStatus, type Profile, type WarmProgress } from "../api";
import { setStage as saveStage } from "../status";
import { reuseValue } from "../workspace/rows";

/** 后台活动：养号进度、养号计划（farm）与同步输入组的轮询，从 App 原样移出。
 *
 *  轮询频率不变（3 s / 20 s / 2 s）；结果先比较内容，未变时保留旧引用，
 *  空转的轮询不再让整个窗口每隔几秒重渲染一次（R3 切页卡顿的来源之一）。 */
export function useBackgroundActivity({
  agentReady,
  profiles,
  say,
}: {
  agentReady: boolean;
  profiles: Profile[];
  say: (e: unknown) => string;
}) {
  const shell = { agent_ready: agentReady };
  // The synchronised group, polled while it runs so the banner's counter and
  // membership stay true to the agent rather than to the click that started it.
  const [mirror, setMirror] = useState<MirrorStatus | null>(null);
  const [mirrorNote, setMirrorNote] = useState<string | null>(null);
  // Warm-ups in progress, polled while any runs.
  const [warm, setWarm] = useState<WarmProgress[]>([]);
  useEffect(() => {
    if (!shell.agent_ready) return;
    let stop = false;
    const tick = async () => {
      try {
        const s = await api.warmStatus();
        // 内容不变时保留旧引用：每 3 秒一轮的空转不再触发重渲染。
        if (!stop) setWarm((prev) => reuseValue(prev, s));
      } catch {
        if (!stop) setWarm((prev) => (prev.length === 0 ? prev : []));
      }
    };
    void tick();
    const h = setInterval(() => void tick(), 3000);
    return () => {
      stop = true;
      clearInterval(h);
    };
  }, [shell.agent_ready]);
  // Farming plans (agent/src/farm.rs). The agent starts local sessions on
  // its own; a team one needs this window -- the lock and the keys are here --
  // so while it is open it claims the due ones and starts them the way the
  // Warm button does. It also sets the stage a finished profile asked for.
  const [farms, setFarms] = useState<{ now_ms: number; farms: Farm[] } | null>(null);
  const profilesNow = useRef<Profile[]>([]);
  profilesNow.current = profiles;
  useEffect(() => {
    if (!shell.agent_ready) return;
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
        if (!stop) setFarms((prev) => reuseValue(prev, list.farms.length > 0 ? list : null));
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
  }, [shell.agent_ready]);
  const refreshFarms = async () => {
    const list = await api.farmList();
    setFarms(list.farms.length > 0 ? list : null);
  };
  useEffect(() => {
    if (!shell.agent_ready) return;
    let stop = false;
    const tick = async () => {
      try {
        const s = await api.mirrorStatus();
        if (!stop) setMirror((prev) => reuseValue(prev, s.active ? s : null));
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
  }, [shell.agent_ready]);

  return { mirror, setMirror, mirrorNote, setMirrorNote, warm, setWarm, farms, refreshFarms };
}
