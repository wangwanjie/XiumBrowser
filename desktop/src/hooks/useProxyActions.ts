// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useRef, useState } from "react";
import { api, type Me, type Profile, type Shell } from "../api";
import type { Key } from "../i18n";
import { proxyActionKey, type ProxyAction } from "../proxyAction";

/** 代理检测与轮换（行内与代理页共用），从 App 原样移出。
 *
 *  团队检测结果暂不能存到服务器，只在当前账号范围内保留；换服务器、账号或组织
 *  即开始新的范围，旧账号的出口不会出现在新账号旁边。 */
export function useProxyActions({
  shell,
  me,
  t,
  say,
}: {
  shell: Shell | null;
  me: Me | null;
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

  return { visibleProxyActions, runProxyAction, checkProfileProxy, rotateProfileProxy, forgetProxy };
}

const EMPTY = new Map<string, ProxyAction>();
