// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, proxyAssetsApi, type LocalProxy, type LocalProxyReferences, type Profile } from "../api";
import { proxyVersion, summarizeRefs, type ProxyOrigin, type RefSummary } from "../proxyAssets";
import { isRoutePlaceholder } from "../routes/routeModel";

/** 代理资产页的数据（docs/27b §2 R6）：当前来源的节点、引用聚合、可见环境、钥匙串状态。
 *
 *  引用不再按父级传入的当前项目环境计数（docs/27 §1.2）：
 *  - 本机：agent 按代理 ID 聚合本机全部环境，回收站与运行中单独计数；
 *  - 团队：服务端随列表给出全组织的引用数，明细只列当前账号看得到的环境。
 *  `sessionKey` 变化（换账号、组织、服务器）时清空并重新加载，旧数据不跨会话显示。 */
export function useProxyAssets(origin: ProxyOrigin, sessionKey: string, say: (e: unknown) => string) {
  const [rows, setRows] = useState<LocalProxy[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localRefs, setLocalRefs] = useState<LocalProxyReferences | null>(null);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [denied, setDenied] = useState(false);
  /** 钥匙串打不开的本机代理名称（提示条用）。 */
  const [vaultNames, setVaultNames] = useState<string[]>([]);
  /** 密钥本身能读到，剩下打不开的就是用已经丢失的旧密钥封的：再问一次没有用，重新粘贴才行。 */
  const [vaultKeyLost, setVaultKeyLost] = useState(false);
  // 代次：来源或会话变化后，迟到的旧响应一律丢弃。
  const gen = useRef(0);
  const scope = `${sessionKey}|${origin}`;
  const scopeRef = useRef(scope);

  const load = useCallback(async () => {
    const mine = ++gen.current;
    const fresh = () => mine === gen.current;
    const [list, refs, all] = await Promise.allSettled([
      api.proxies(origin),
      origin === "local" ? proxyAssetsApi.references() : Promise.resolve(null),
      // 不带项目：当前账号能看到的全部环境（团队模式下还包括本机环境）。
      api.profiles(),
    ]);
    if (!fresh()) {
      return;
    }
    if (list.status === "fulfilled") {
      // 线路占位（R9，kind = xbroute）代表一条线路，不是节点：在「线路」页签里管理。
      setRows(list.value.filter((p) => !isRoutePlaceholder(p)));
      setError(null);
    } else {
      setError(say(list.reason));
    }
    if (refs.status === "fulfilled") {
      setLocalRefs(refs.value);
    } else {
      // 旧 agent 不认识聚合方法、或调用失败：引用按「缺失」处理，不当作零。
      setLocalRefs(null);
    }
    const status = (x: PromiseSettledResult<unknown>) => (x.status === "rejected" ? (x.reason as { status?: number } | null)?.status : undefined);
    setDenied([status(refs), status(all)].some((s) => s === 401 || s === 403));
    if (all.status === "fulfilled") {
      setProfiles(all.value);
    }
    setLoaded(true);
    if (origin === "local") {
      void api.vaultStatus().then((v) => {
        if (fresh()) {
          setVaultNames(v.unreadable);
          setVaultKeyLost(v.available);
        }
      }, () => {});
    } else {
      setVaultNames([]);
    }
  }, [origin, say]);

  // 来源或会话变化：当帧清空，再加载。
  useEffect(() => {
    scopeRef.current = scope;
    setRows([]);
    setLoaded(false);
    setLocalRefs(null);
    setProfiles([]);
    setDenied(false);
    setVaultNames([]);
    setError(null);
    void load();
  }, [scope, load]);

  const unreadable = useMemo(() => new Set(origin === "local" ? localRefs?.unreadable ?? [] : []), [origin, localRefs]);

  const refs = useMemo(() => {
    const src = { origin, local: localRefs, profiles, denied };
    const out = new Map<string, RefSummary>();
    for (const p of rows) {
      out.set(p.id, summarizeRefs(p, src));
    }
    return out;
  }, [rows, origin, localRefs, profiles, denied]);

  // 批量检测逐项派发前的核对：2 秒内复用同一次列表请求，20 个节点不会发 20 次。
  const cache = useRef<{ at: number; origin: ProxyOrigin; promise: Promise<{ rows: LocalProxy[]; unreadable: Set<string> }> } | null>(null);
  const lookup = useCallback(async (o: ProxyOrigin, id: string) => {
    const now = Date.now();
    if (!cache.current || cache.current.origin !== o || now - cache.current.at > 2000) {
      const promise = Promise.all([
        api.proxies(o),
        o === "local" ? proxyAssetsApi.references().catch(() => null) : Promise.resolve(null),
      ]).then(([list, r]) => ({ rows: list, unreadable: new Set(r?.unreadable ?? []) }));
      cache.current = { at: now, origin: o, promise };
    }
    const { rows: list, unreadable: bad } = await cache.current.promise;
    const p = list.find((x) => x.id === id);
    return p ? { version: proxyVersion(p), unreadable: bad.has(id) } : null;
  }, []);

  // 渲染时核对范围：刚切换来源、effect 尚未运行的那一帧也不显示旧来源的行。
  const current = scopeRef.current === scope;
  return {
    rows: current ? rows : EMPTY_ROWS,
    loaded: current && loaded,
    error: current ? error : null,
    setError,
    refs,
    profiles,
    unreadable,
    vaultNames,
    vaultKeyLost,
    refsMissing: origin === "local" && loaded && localRefs === null,
    denied,
    load,
    lookup,
  };
}

const EMPTY_ROWS: LocalProxy[] = [];

export type ProxyAssets = ReturnType<typeof useProxyAssets>;
