// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useRef, useState } from "react";
import { api, type Me, type Profile, type Shell } from "../api";
import type { Key } from "../i18n";
import { proxyActionKey, settleCheck, type ProxyAction } from "../proxyAction";
import { redactText } from "../redact";
import type { Activity } from "./useActivity";
import type { ItemOutcome } from "../workspace/batches";
import { checkTargetKey, classifyFailure, dedupeTargets, type ProxyOrigin } from "../proxyAssets";

/** 本次会话里一个节点的一次检测或诊断（docs/27b §2：历史先按会话保存，只读）。 */
export interface CheckRecord {
  at: number;
  kind: "check" | "diagnose";
  ok: boolean;
  ip?: string | null;
  country?: string | null;
  ms?: number | null;
  /** 已脱敏、已翻译的原因。 */
  error?: string;
}

/** 每个节点最多保留的历史条数。 */
const HISTORY_MAX = 10;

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
  activity?: Pick<Activity, "start" | "batches">;
  t: (key: Key, vars?: Record<string, string | number>) => string;
  say: (e: unknown) => string;
}) {
  const [proxyActions, setProxyActions] = useState<Map<string, ProxyAction>>(new Map());
  const [history, setHistory] = useState<Map<string, CheckRecord[]>>(new Map());
  const proxyScope = `${shell?.mode ?? "boot"}:${shell?.server_url ?? ""}:${shell?.signed_in ?? false}:${me?.org_id ?? ""}:${me?.user_id ?? ""}`;
  const proxyScopeRef = useRef(proxyScope);
  const activeProxyActions = useRef(new Set<string>());
  // 批量检测的全局并发闸（docs/27b §2「沿用现有最多 3 个并发」）：几个批次同时在跑时，
  // 合起来也只有 3 个请求发往检测服务。等待中的项排队，按先来后到放行。
  const gate = useRef<{ active: number; waiting: (() => void)[] }>({ active: 0, waiting: [] });
  const withSlot = async <T,>(work: () => Promise<T>): Promise<T> => {
    const g = gate.current;
    if (g.active >= CHECK_CONCURRENCY) {
      await new Promise<void>((resolve) => g.waiting.push(resolve));
    } else {
      g.active += 1;
    }
    try {
      return await work();
    } finally {
      const next = g.waiting.shift();
      if (next) {
        // 名额直接交给下一个等待者，active 不变。
        next();
      } else {
        g.active -= 1;
      }
    }
  };
  useEffect(() => {
    proxyScopeRef.current = proxyScope;
    setProxyActions(new Map());
    setHistory(new Map());
  }, [proxyScope]);

  /** 记一条历史（换账号后旧范围的记录不再写入）。 */
  const remember = (scope: string, key: string, rec: CheckRecord) => {
    if (scope !== proxyScopeRef.current) {
      return;
    }
    setHistory((prev) => new Map(prev).set(key, [rec, ...(prev.get(key) ?? [])].slice(0, HISTORY_MAX)));
  };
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
      remember(scope, key, result.ok
        ? { at: Date.now(), kind: "check", ok: true, ip: result.ip ?? null, country: result.country ?? null, ms: result.ms ?? null }
        : { at: Date.now(), kind: "check", ok: false, error: why });
      return result.ok ? { ok: true } : { ok: false, error: why, group: classifyFailure({ code: result.error_code }) };
    } catch (e) {
      const why = redactText(say(e));
      const err = e as { code?: string | null; status?: number | null } | null;
      remember(scope, key, { at: Date.now(), kind: "check", ok: false, error: why });
      if (scope === proxyScopeRef.current) {
        setProxyActions((actions) => new Map(actions).set(key, rechecking
          ? settleCheck(null, { rechecking, previousExit, error: `${t("px.exitUnconfirmed")} · ${why}` })
          : { action, status: "error", exit: previousExit, error: why }));
      }
      return { ok: false, error: why, group: classifyFailure({ code: err?.code, status: err?.status }) };
    } finally {
      activeProxyActions.current.delete(activeKey);
    }
  };

  const runProxyAction = async (action: "check" | "rotate", origin: "local" | "team", proxyId: string): Promise<boolean> =>
    (await runDetailed(action, origin, proxyId)).ok;

  /** 批量检测：作为活动中心的一个批次，三个一组并发（检测服务是第三方，
   *  同一地址同时几十个请求会被拒绝），失败不暂停；切页后结果仍在活动中心。
   *  `onProgress` 让发起页显示「检测中 n/m」。
   *
   *  R6（docs/27b §2「批量检测」）：目标带版本时按「来源 + 对象 + 版本」去重，已在其他批次
   *  待处理或进行中的同一目标不再加入；每项派发前（包括「只重试失败项」）用 `lookup`
   *  核对此刻的版本——节点已删除或配置已改的跳过并说明，凭据不可读的直接记为失败。
   *  返回实际加入的数量与被去重的数量。 */
  const checkMany = async (
    targets: { origin: ProxyOrigin; id: string; label: string; version?: string }[],
    opts: {
      onProgress?: (done: number, total: number) => void;
      lookup?: (origin: ProxyOrigin, id: string) => Promise<{ version: string; unreadable: boolean } | null>;
      /** 去重完成、开始派发前回调：发起页据此马上说明「n 个已在排队或检测中」。 */
      onQueued?: (r: { queued: number; deduped: number }) => void;
    } = {},
  ): Promise<{ queued: number; deduped: number }> => {
    const { onProgress, lookup, onQueued } = opts;
    const keyed = targets.map((x) => ({ ...x, key: x.version ? checkTargetKey(x.origin, x.id, x.version) : proxyActionKey(x.origin, x.id) }));
    const inFlight = new Set<string>();
    for (const b of activity?.batches ?? []) {
      if (b.kind !== "proxyCheck") {
        continue;
      }
      for (const it of b.items) {
        if (it.status === "pending" || it.status === "running") {
          inFlight.add(it.key);
        }
      }
    }
    const list = dedupeTargets(keyed, inFlight);
    const byKey = new Map(list.map((x) => [x.key, x]));
    const exec = async (key: string): Promise<ItemOutcome> => {
      const x = byKey.get(key);
      if (!x) {
        return { ok: false, skipped: true, error: "" };
      }
      if (lookup && x.version) {
        const now = await lookup(x.origin, x.id).catch(() => undefined);
        if (now === null) {
          return { ok: false, skipped: true, error: t("pxa.goneNow"), group: "changed" };
        }
        if (now && now.version !== x.version) {
          return { ok: false, skipped: true, error: t("pxa.changedNow"), group: "changed" };
        }
        if (now?.unreadable) {
          return { ok: false, error: t("pxa.unreadableNow"), group: "unreadable" };
        }
      }
      return runDetailed("check", x.origin, x.id);
    };
    const result = { queued: list.length, deduped: keyed.length - list.length };
    onQueued?.(result);
    if (list.length === 0) {
      return result;
    }
    if (!activity) {
      for (const x of list) {
        await exec(x.key);
      }
      return result;
    }
    // 批次内并发 3，派发时再经全局闸：多个批次合计也不超过 3。
    await activity.start("proxyCheck", list.map((x) => ({ key: x.key, label: x.label })), (key) => withSlot(() => exec(key)), { concurrency: CHECK_CONCURRENCY, pauseOnError: false }, (c) =>
      onProgress?.(c.done + c.failed + c.skipped + c.cancelled, c.total),
    );
    return result;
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

  /** 诊断结果也记进本次会话的历史（代理检查器「重新诊断」）。 */
  const recordDiagnosis = (origin: ProxyOrigin, id: string, rec: Omit<CheckRecord, "kind" | "at">) =>
    remember(proxyScopeRef.current, proxyActionKey(origin, id), { ...rec, kind: "diagnose", at: Date.now() });
  const visibleHistory = proxyScopeRef.current === proxyScope ? history : EMPTY_HISTORY;

  return { visibleProxyActions, runProxyAction, checkMany, checkProfileProxy, rotateProfileProxy, forgetProxy, history: visibleHistory, recordDiagnosis };
}

const EMPTY = new Map<string, ProxyAction>();
/** 同时发往检测服务的请求上限。 */
const CHECK_CONCURRENCY = 3;
const EMPTY_HISTORY = new Map<string, CheckRecord[]>();

export type ProxyActions = ReturnType<typeof useProxyActions>;
