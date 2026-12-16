// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useRef, useState } from "react";
import { api, type Me, type Profile, type Shell } from "../api";
import type { Key } from "../i18n";
import { proxyActionKey, settleCheck, type ProxyAction } from "../proxyAction";
import { redactText } from "../redact";
import type { Activity } from "./useActivity";
import type { ItemOutcome } from "../workspace/batches";

/** 代理检测与轮换（行内与代理页共用），从 App 原样移出。
 *
 *  团队检测结果暂不能存到服务器，只在当前账号范围内保留；换服务器、账号或组织
 *  即开始新的范围，旧账号的出口不会出现在新账号旁边。 */
export function useProxyActions({
  shell,
  me,
  t,
  say,
  activity,
}: {
  shell: Shell | null;
  me: Me | null;
  /** 活动中心：批量检测作为一个批次记录（docs/27 R4「先接代理检测」）。 */
  activity?: Pick<Activity, "start">;
  t: (key: Key, vars?: Record<string, string | number>) => string;
  say: (e: unknown) => string;
}) {
  const [proxyActions, setProxyActions] = useState<Map<string, ProxyAction>>(new Map());
  const proxyScope = `${shell?.mode ?? "boot"}:${shell?.server_url ?? ""}:${shell?.signed_in ?? false}:${me?.org_id ?? ""}:${me?.user_id ?? ""}`;
  const proxyScopeRef = useRef(proxyScope);
  const activeProxyActions = useRef(new Set<string>());
  useEffect(() => {
    proxyScopeRef.current = proxyScope;
    setProxyActions(new Map());
  }, [proxyScope]);
  const visibleProxyActions = proxyScopeRef.current === proxyScope ? proxyActions : EMPTY;

  /** 执行一次检测或轮换，返回结果与（已脱敏的）失败原因。 */
  const runDetailed = async (
    action: "check" | "rotate",
    origin: "local" | "team",
    proxyId: string,
  ): Promise<ItemOutcome> => {
    const key = proxyActionKey(origin, proxyId);
    const scope = proxyScopeRef.current;
    const activeKey = `${scope}:${key}`;
    if (activeProxyActions.current.has(activeKey)) {
      return { ok: false, skipped: true, error: t("px.checking") };
    }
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
          const why = say({
            code: rotated.error_code ? `px.${rotated.error_code}` : null,
            message: rotated.error ?? t("px.rotateFailed"),
            vars: { status: rotated.status ?? "" },
          });
          if (scope === proxyScopeRef.current) {
            setProxyActions((actions) => new Map(actions).set(key, {
              action,
              status: "error",
              exit: previousExit,
              error: why,
            }));
          }
          return { ok: false, error: why };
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
      // 已保存节点，来源与 ID 显式给出（docs/27b §1.2）；轮换后复测失败时出口「待确认」。
      const result = await api.checkProxy({ intent: "saved", origin, id: proxyId });
      const why = redactText(say({ code: result.error_code ? `pxc.${result.error_code}` : null, message: result.error, vars: { why: result.error_detail ?? "" } }));
      if (scope === proxyScopeRef.current) {
        setProxyActions((actions) => new Map(actions).set(key, settleCheck(result, { rechecking, previousExit, error: rechecking ? `${t("px.exitUnconfirmed")} · ${why}` : why })));
      }
      return result.ok ? { ok: true } : { ok: false, error: why };
    } catch (e) {
      const why = redactText(say(e));
      if (scope === proxyScopeRef.current) {
        setProxyActions((actions) => new Map(actions).set(key, rechecking
          ? settleCheck(null, { rechecking, previousExit, error: `${t("px.exitUnconfirmed")} · ${why}` })
          : { action, status: "error", exit: previousExit, error: why }));
      }
      return { ok: false, error: why };
    } finally {
      activeProxyActions.current.delete(activeKey);
    }
  };

  const runProxyAction = async (action: "check" | "rotate", origin: "local" | "team", proxyId: string): Promise<boolean> =>
    (await runDetailed(action, origin, proxyId)).ok;

  /** 批量检测：作为活动中心的一个批次，三个一组并发（检测服务是第三方，
   *  同一地址同时几十个请求会被拒绝），失败不暂停；切页后结果仍在活动中心。
   *  `onProgress` 让发起页显示「检测中 n/m」。 */
  const checkMany = async (
    targets: { origin: "local" | "team"; id: string; label: string }[],
    onProgress?: (done: number, total: number) => void,
  ): Promise<void> => {
    const list = targets.map((x) => ({ key: proxyActionKey(x.origin, x.id), label: x.label }));
    const byKey = new Map(targets.map((x) => [proxyActionKey(x.origin, x.id), x]));
    const exec = (key: string): Promise<ItemOutcome> => {
      const x = byKey.get(key);
      return x ? runDetailed("check", x.origin, x.id) : Promise.resolve({ ok: false, skipped: true, error: "" });
    };
    if (!activity) {
      for (const x of list) {
        await exec(x.key);
      }
      return;
    }
    await activity.start("proxyCheck", list, exec, { concurrency: 3, pauseOnError: false }, (c) =>
      onProgress?.(c.done + c.failed + c.skipped + c.cancelled, c.total),
    );
  };

  const checkProfileProxy = async (p: Profile) => {
    if (!p.proxy || (p.origin !== "local" && p.origin !== "team")) return;
    await runProxyAction("check", p.origin, p.proxy.id);
  };

  const rotateProfileProxy = async (p: Profile) => {
    if (!p.proxy || p.origin !== "local") return;
    await runProxyAction("rotate", p.origin, p.proxy.id);
  };


  /** 代理保存后：该代理的旧检测结果作废。 */
  const forgetProxy = (key: string) => {
    setProxyActions((actions) => {
      if (!actions.has(key)) {
        return actions;
      }
      const next = new Map(actions);
      next.delete(key);
      return next;
    });
  };

  return { visibleProxyActions, runProxyAction, checkMany, checkProfileProxy, rotateProfileProxy, forgetProxy };
}

const EMPTY = new Map<string, ProxyAction>();
