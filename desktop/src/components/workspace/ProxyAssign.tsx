// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useState } from "react";
import { api, proxyAssetsApi, routesApi, type LocalProxy, type NetworkBinding, type Profile } from "../../api";
import { useI18n } from "../../i18n";
import { countryPrefix } from "../../flag";
import { groupSuffix } from "../../proxyGroups";
import { isAssignable, recheckAssignments, summarizeRefs, type ProxyOrigin, type RefSummary } from "../../proxyAssets";
import { Select } from "../Select";
import { bindBlock, isRoutePlaceholder, profileRouteId } from "../../routes/routeModel";
import { refreshRoutes, useRouteDirectory } from "../../routes/routeStore";

/** 批量栏下拉里线路项的值前缀（与节点 ID 区分）。 */
const ROUTE_VALUE = "\u0000route:";

/** 读一次某来源的节点与引用（docs/27b §2 R6）：本机用 agent 聚合，团队用服务端的全组织计数。 */
async function loadRefs(origin: ProxyOrigin): Promise<{ rows: LocalProxy[]; refs: Map<string, RefSummary>; unreadable: Set<string> }> {
  const [all, local, profiles] = await Promise.all([
    api.proxies(origin),
    origin === "local" ? proxyAssetsApi.references().catch(() => null) : Promise.resolve(null),
    api.profiles().catch(() => [] as Profile[]),
  ]);
  // 线路占位（R9）不是节点：不进入候选，线路另列一组。
  const rows = all.filter((p) => !isRoutePlaceholder(p));
  const src = { origin, local, profiles };
  return { rows, refs: new Map(rows.map((p) => [p.id, summarizeRefs(p, src)])), unreadable: new Set(local?.unreadable ?? []) };
}

/** 批量栏里的「代理」：整批设成同一个、每个环境分配一个、或去掉代理（仅本机）。
 *
 *  「每个环境分配一个」只从明确可分配的节点里挑（引用确认为零、未停用、凭据可读），
 *  不再按当前项目的环境判断「没人用」（docs/27 §1.2）。提交前重新读取并逐对核对，
 *  期间被占用、删除、停用或引用变为未知的列为冲突，不写入；保存失败的也逐个列出。 */
export function ProxyAssign({
  chosen,
  origin,
  busy,
  setBusy,
  setError,
  notify,
  onDone,
  onPicked,
}: {
  chosen: Profile[];
  origin: ProxyOrigin;
  busy: boolean;
  setBusy: (b: boolean) => void;
  setError: (e: string | null) => void;
  notify: (text: string) => void;
  /** 写入结束：清除选择并刷新列表。 */
  onDone: () => Promise<void>;
  /** 选中某一项后（关闭浮层）。 */
  onPicked: () => void;
}) {
  const { t, say } = useI18n();
  const routeDir = useRouteDirectory();
  const [data, setData] = useState<Awaited<ReturnType<typeof loadRefs>> | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    loadRefs(origin).then((d) => {
      if (live) {
        setData(d);
      }
    }, () => {
      if (live) {
        setFailed(true);
      }
    });
    return () => {
      live = false;
    };
  }, [origin]);

  if (failed) {
    return <span className="muted small">{t("pxa.refsMissing")}</span>;
  }
  if (!data || data.rows.length === 0) {
    return null;
  }
  const free = data.rows.filter((p) => isAssignable(p, data.refs.get(p.id), data.unreadable));

  /** 逐个保存；agent 与服务端读的形状不同，各给各的。 */
  const write = async (pairs: { profile: Profile; proxyId: string | null }[]) => {
    const errors: string[] = [];
    let n = 0;
    for (const { profile: p, proxyId } of pairs) {
      try {
        // 线路（R9）：绑定到线路、或把线路环境改回单节点 / 待配置，都只能走 bind_profile_network
        // （数据库触发器拒绝用保存环境改写线路绑定）。
        const routeId = proxyId?.startsWith(ROUTE_VALUE) ? proxyId.slice(ROUTE_VALUE.length) : null;
        if (origin === "local" && (routeId !== null || profileRouteId(p) !== null)) {
          const binding: NetworkBinding = routeId !== null
            ? { kind: "route", route_id: routeId }
            : proxyId
              ? { kind: "single", proxy_id: proxyId }
              : { kind: "pending" };
          await routesApi.bindProfile("local", p.id, binding);
          n++;
          continue;
        }
        await api.saveProfile(origin === "local" ? { ...p, proxy_id: proxyId ?? "", proxy: null } : { ...p, proxy: proxyId ? { id: proxyId } as Profile["proxy"] : null }, p.origin);
        n++;
      } catch (e) {
        errors.push(`${p.name}（${say(e)}）`);
      }
    }
    return { n, errors };
  };

  const run = async (mode: "each" | "none" | string) => {
    setBusy(true);
    setError(null);
    try {
      if (mode === "each") {
        // 提交前重读并逐对核对（并发冲突列出具体目标）。
        const plan = chosen.map((p, i) => ({ profile: p, proxyId: free[i]?.id ?? "" }));
        const fresh = await loadRefs(origin);
        const { ok, conflicts } = recheckAssignments(plan, fresh.rows, fresh.refs);
        const byId = new Map(chosen.map((p) => [p.id, p]));
        const res = await write(ok.map((x) => ({ profile: byId.get(x.profile.id)!, proxyId: x.proxyId })));
        const problems = [
          ...conflicts.map((c) => `${c.profileName} → ${c.proxyName}（${t(`pxa.conflict.${c.reason}` as never)}）`),
          ...res.errors,
        ];
        if (problems.length > 0) {
          setError(t("pxa.assignPartial", { n: res.n, list: problems.join("；") }));
        } else {
          notify(t("bar.proxySet", { n: res.n }));
        }
      } else {
        const res = await write(chosen.map((p) => ({ profile: p, proxyId: mode === "none" ? null : mode })));
        if (res.errors.length > 0) {
          setError(t("pxa.assignPartial", { n: res.n, list: res.errors.join("；") }));
        } else {
          notify(t("bar.proxySet", { n: res.n }));
        }
      }
    } catch (e) {
      setError(say(e));
    } finally {
      if (origin === "local" && routeDir.support !== "unsupported") {
        // 线路的引用数随绑定变化。
        void refreshRoutes();
      }
      await onDone();
      setBusy(false);
    }
  };

  const usage = (p: LocalProxy) => {
    const r = data.refs.get(p.id);
    if (p.disabled) {
      return ` · ${t("pxa.disabled")}`;
    }
    if (!r || r.kind === "missing") {
      return ` · ${t("pxa.refsMissing")}`;
    }
    return r.count ? ` · ${t("px.usedByN", { n: r.count })}` : "";
  };

  return (
    <Select
      value=""
      disabled={busy}
      onChange={(e) => {
        const v = e.target.value;
        if (v === "") {
          return;
        }
        onPicked();
        void run(v === "\u0000each" ? "each" : v === "\u0000none" ? "none" : v);
      }}
    >
      <option value="">{t("bar.proxyTo")}</option>
      <option value={"\u0000each"} disabled={free.length < chosen.length}>
        {t("bar.proxyEach", { n: free.length })}
      </option>
      {data.rows.map((x) => (
        <option key={x.id} value={x.id} disabled={!!x.disabled}>
          {countryPrefix(x.last_country)}
          {x.name}
          {/* 不同订阅的同名节点带分组名区分 */}
          {groupSuffix(x)}
          {x.last_country ? "" : ` · ${x.host}`}
          {usage(x)}
        </option>
      ))}
      {/* 线路（R9，仅本机、实验打开时）：未通过验证的线路列出原因、不可选。 */}
      {origin === "local" && routeDir.support === "on" && (routeDir.routes?.length ?? 0) > 0 && (
        <optgroup label={t("route.group")}>
          {(routeDir.routes ?? []).map((r) => {
            const block = bindBlock(r, routeDir.support);
            return (
              <option key={r.id} value={`${ROUTE_VALUE}${r.id}`} disabled={block !== null}>
                {t("route.netRoute", { name: r.name })}
                {block ? ` · ${t(block)}` : ""}
              </option>
            );
          })}
        </optgroup>
      )}
      {/* 团队环境必须有代理：服务端拒绝没有代理的团队环境。 */}
      {origin === "local" && <option value={"\u0000none"}>{t("bar.proxyNone")}</option>}
    </Select>
  );
}
