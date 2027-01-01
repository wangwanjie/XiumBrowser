// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, proxyAssetsApi, type LocalProxy, type Me, type Shell } from "../api";
import { HOST_OS } from "../editor/device";
import { useI18n } from "../i18n";
import { useAsk } from "./Ask";
import { ProxyForm, proxyLock } from "./ProxyForm";
import { ProxyPaste } from "./ProxyPaste";
import { MihomoImport } from "./MihomoImport";
import { sortRows, useSort } from "../sort";
import { SortTh } from "./SortTh";
import { proxyActionKey, proxyExit } from "../proxyAction";
import { ProxyGroupHeader, SubscriptionUpdate } from "./ProxyGroups";
import { UNGROUPED, groupKey, groupProxies, loadCollapsed, loadProxyOrigin, newGroupId, pickInitialOrigin, saveCollapsed, saveProxyOrigin, type ProxyGroupView } from "../proxyGroups";
import {
  checkView,
  deletePreview,
  loadEmptyGroups,
  planGroupMove,
  proxyVersion,
  pruneEmptyGroups,
  saveEmptyGroups,
  sameExitProfiles,
  takeProxyIntent,
  type CheckScope,
  type CheckState,
  type EmptyGroup,
  type GroupTarget,
  type ProxyOrigin,
} from "../proxyAssets";
import type { ProxyActions } from "../hooks/useProxyActions";
import { useProxyAssets } from "../hooks/useProxyAssets";
import { useElementSize, useWindowWidth } from "../hooks/useElementSize";
import { inspectorPlacement } from "../workspace/layout";
import { ProxyRow } from "./proxies/ProxyRow";
import { ProxyToolbar, type RefFilter } from "./proxies/ProxyToolbar";
import { ProxyInspector } from "./proxies/ProxyInspector";
import { MoveToGroup } from "./proxies/MoveToGroup";
import { ProxyTabs, type ProxyTab } from "./routes/ProxyTabs";
import { RoutesTab } from "./routes/RoutesTab";
import { showRoutesTab } from "../routes/routeModel";
import { takeRouteIntent, useRouteDirectory } from "../routes/routeStore";
import "../styles/proxies.css";

const SORT_KEYS = ["name", "address", "lastSeen", "usedBy"] as const;
type SortKey = (typeof SORT_KEYS)[number];
/** 表格列数（勾选、名称、地址、最近检测、使用情况、操作），分组表头横跨全部列。 */
const COLUMNS = 6;

/** 前几个名字：几百个全列出来会把表格挤出屏幕。 */
function someOf(names: string[]): string {
  const once = [...new Set(names)];
  return once.length > 6 ? `${once.slice(0, 5).join(", ")} … +${once.length - 5}` : once.join(", ");
}

/** 代理资产页（docs/27b §2 R6）。
 *
 *  - 来源：本机模式只显示本机；登录团队后可在「本机 / 团队」间切换，从环境进入时继承它的来源；
 *  - 引用：本机由 agent 按代理 ID 聚合本机全部环境，团队用服务端的全组织计数，
 *    不再按父级传入的当前项目环境计数；缺失、无权查看、确认为零分开显示；
 *  - 检测：上次已确认结果与本次运行状态分开，批量检测按「当前筛选 / 已选 / 全部」进入活动中心；
 *  - 检查器：别名、来源、可否修改、最近检测、引用明细、变更影响、本次会话历史、重新诊断；
 *  - 删除前预览来源与引用，后端按预览时的引用数复核；本机节点可停用（可恢复）；
 *  - 分组：选中节点移入已有分组 / 新分组 / 移出分组，只影响显示，不碰环境绑定。 */
export function Proxies({
  local,
  shell,
  me,
  proxy,
  onProxySaved,
}: {
  /** 壳处于本机模式（未连接团队服务器）。 */
  local: boolean;
  shell: Shell;
  me: Me | null;
  proxy: ProxyActions;
  /** 节点写入之后（保存、删除、停用、移入分组）：旧检测结果作废，刷新代理目录与环境列表
   *  （删除 / 停用会让引用它的环境变成「网络待修复」）。 */
  onProxySaved: (origin: ProxyOrigin, id: string) => void;
}) {
  const { t, say } = useI18n();
  const { ask, dialog } = useAsk();
  const myEmail = me?.email ?? null;
  const canSwitch = !local && me !== null;
  // 从环境检查器进入：继承那个环境的来源，并直接打开它的代理。
  const [intent] = useState(() => takeProxyIntent());
  // 从环境「去修复」进入线路（R9）：直接打开线路页签与那条线路。
  const [routeIntent] = useState(() => takeRouteIntent());
  const [tab, setTab] = useState<ProxyTab>(routeIntent ? "routes" : "nodes");
  const routeDir = useRouteDirectory();
  const [origin, setOrigin] = useState<ProxyOrigin>(() => {
    if (intent && (canSwitch || intent.origin === "local")) {
      return intent.origin;
    }
    // 记住用户上次选的来源；首次或来源不可用（未加入团队）时回退到本机。
    return pickInitialOrigin(loadProxyOrigin(typeof localStorage === "undefined" ? undefined : localStorage), canSwitch);
  });
  const originChosen = useRef(intent !== null);
  // 用户主动切换来源时写入偏好；初始回退不覆盖已记住的值。
  const chooseOrigin = useCallback((o: ProxyOrigin) => {
    originChosen.current = true;
    setOrigin(o);
    saveProxyOrigin(typeof localStorage === "undefined" ? undefined : localStorage, o);
  }, []);
  // 账号信息晚于首屏加载时，canSwitch 稍后才变为 true：此时若记住的是团队来源且用户尚未手动选择，再切过去。
  useEffect(() => {
    if (canSwitch && !originChosen.current && loadProxyOrigin(typeof localStorage === "undefined" ? undefined : localStorage) === "team") {
      originChosen.current = true;
      setOrigin("team");
    }
  }, [canSwitch]);
  const sessionKey = `${shell.mode}|${shell.server_url ?? ""}|${me?.org_id ?? ""}|${me?.user_id ?? ""}`;
  const assets = useProxyAssets(origin, sessionKey, say);
  const { rows, refs, unreadable } = assets;
  // 团队节点的检测需要 owner / admin（服务端按权限取凭据）；本机节点总可以检测。
  const canCheck = origin === "local" || me?.role === "owner" || me?.role === "admin";
  const canRotate = origin === "local";

  const [editing, setEditing] = useState<LocalProxy | null | undefined>(undefined);
  const [pasting, setPasting] = useState(false);
  const [subscribing, setSubscribing] = useState(false);
  const [moving, setMoving] = useState(false);
  const [checking, setChecking] = useState<{ done: number; total: number } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [stateFilter, setStateFilter] = useState<CheckState | "">("");
  const [refFilter, setRefFilter] = useState<RefFilter>("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(() => loadCollapsed(globalThis.localStorage));
  const [updating, setUpdating] = useState<ProxyGroupView | null>(null);
  const [groupBusy, setGroupBusy] = useState(false);
  const [emptyGroups, setEmptyGroups] = useState<EmptyGroup[]>(() => loadEmptyGroups(globalThis.localStorage));
  const [inspectedId, setInspectedId] = useState<string | null>(intent?.proxyId ?? null);
  const [stillLocked, setStillLocked] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  // 换来源：勾选、检查器、提示全部清空，旧来源的对象不会被带到新来源里操作。
  const firstOrigin = useRef(true);
  useEffect(() => {
    if (firstOrigin.current) {
      firstOrigin.current = false;
      return;
    }
    setSelected(new Set());
    setInspectedId(null);
    setNote(null);
  }, [origin, sessionKey]);

  // 已经不存在的代理从勾选里去掉；有节点的空分组不再单独保存。
  useEffect(() => {
    const alive = new Set(rows.map((p) => p.id));
    setSelected((prev) => (([...prev].every((id) => alive.has(id))) ? prev : new Set([...prev].filter((id) => alive.has(id)))));
    if (assets.loaded) {
      setEmptyGroups((prev) => {
        const next = pruneEmptyGroups(prev, { [origin]: rows });
        if (next.length !== prev.length) {
          saveEmptyGroups(globalThis.localStorage, next);
        }
        return next.length !== prev.length ? next : prev;
      });
    }
    setNow(Date.now());
  }, [rows, assets.loaded, origin]);

  // 「结果已过期」按时间推进：每分钟重算一次。
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  const actionFor = useCallback((p: LocalProxy) => proxy.visibleProxyActions.get(proxyActionKey(origin, p.id)), [proxy.visibleProxyActions, origin]);
  const lockOf = useCallback((p: LocalProxy) => proxyLock(p, myEmail, t), [myEmail, t]);
  const views = useMemo(() => new Map(rows.map((p) => [p.id, checkView(p, actionFor(p), unreadable.has(p.id), now)])), [rows, actionFor, unreadable, now]);

  const sort = useSort<SortKey>("xiumbrowser.sort.proxies", SORT_KEYS);
  const sortList = (list: LocalProxy[]) => sortRows(list, sort, (p, key) => {
    switch (key) {
      case "name":
        return p.name;
      case "address":
        return [p.host, p.port];
      case "lastSeen": {
        // 出口所在：国家、地址；本次检测结果按耗时排，失败的排后面。
        const action = actionFor(p);
        const exit = proxyExit(action, { country: p.last_country, ip: p.last_ip });
        const check = action?.action === "check" ? action : undefined;
        return [exit?.country, exit?.ip, check?.status === "error" ? Number.MAX_SAFE_INTEGER : check?.ms ?? null];
      }
      case "usedBy":
        // 引用未知的排在最后，不当作零。
        return refs.get(p.id)?.count ?? -1;
    }
  });

  // 筛选：检测状态、引用；搜索与分组沿用 proxyGroups。
  const passes = (p: LocalProxy) => {
    if (stateFilter && views.get(p.id)?.state !== stateFilter) {
      return false;
    }
    const r = refs.get(p.id);
    switch (refFilter) {
      case "inUse":
        return r?.kind === "some" || r?.kind === "noAccess";
      case "unused":
        return r?.kind === "zero";
      case "unknown":
        return !r || r.kind === "missing";
      case "disabled":
        return !!p.disabled;
      default:
        return true;
    }
  };
  const filtering = !!query.trim() || stateFilter !== "" || refFilter !== "";
  const groups = (() => {
    const out = groupProxies(rows, query, sortList)
      .map((g) => ({ ...g, proxies: g.proxies.filter(passes) }))
      .filter((g) => g.proxies.length > 0 || !filtering);
    // 手动新建、还没有节点的分组排在已有分组之后、未分组之前。
    if (!filtering) {
      const placeholders = emptyGroups
        .filter((g) => g.origin === origin && !out.some((x) => x.key === g.id))
        .map((g): ProxyGroupView => ({ key: g.id, name: g.name, sourceHost: null, proxies: [], all: [] }));
      const at = out.findIndex((g) => g.key === UNGROUPED);
      out.splice(at < 0 ? out.length : at, 0, ...placeholders);
    }
    return out;
  })();
  const shownRows = groups.flatMap((g) => g.proxies);
  const chosen = useMemo(() => rows.filter((p) => selected.has(p.id)), [rows, selected]);
  const inspected = inspectedId ? rows.find((p) => p.id === inspectedId) ?? null : null;

  const selectIds = useCallback((ids: string[], on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (on) {
          next.add(id);
        } else {
          next.delete(id);
        }
      }
      return next;
    });
  }, []);

  const toggleCollapsed = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      saveCollapsed(globalThis.localStorage, next);
      return next;
    });
  };

  const setAllCollapsed = (on: boolean) => {
    const next = on ? new Set(groups.map((g) => g.key)) : new Set<string>();
    saveCollapsed(globalThis.localStorage, next);
    setCollapsed(next);
  };

  // ── 检测（N06）──

  /** 批量检测：按「来源 + 对象 + 版本」去重，已在活动中心排队或进行中的不再加入；
   *  逐项派发前核对版本，切页后批次留在活动中心。 */
  const checkList = async (list: LocalProxy[]) => {
    if (!canCheck || list.length === 0) {
      return;
    }
    setChecking({ done: 0, total: list.length });
    setNote(null);
    try {
      await proxy.checkMany(list.map((p) => ({ origin, id: p.id, label: p.name, version: proxyVersion(p) })), {
        onProgress: (done, total) => setChecking({ done, total }),
        lookup: assets.lookup,
        onQueued: (r) => {
          if (r.deduped > 0) {
            setNote(t("pxa.deduped", { n: r.deduped }));
          }
        },
      });
    } finally {
      setChecking(null);
    }
    await assets.load();
  };
  const checkScope = (scope: CheckScope) => {
    void checkList(scope === "filtered" ? shownRows : scope === "selected" ? chosen : rows);
  };
  const checkOne = useCallback((p: LocalProxy) => {
    void proxy.runProxyAction("check", origin, p.id).then(() => assets.load());
  }, [proxy, origin, assets]);
  const rotateOne = useCallback((p: LocalProxy) => {
    void proxy.runProxyAction("rotate", "local", p.id).then(() => assets.load());
  }, [proxy, assets]);

  // ── 分组（只影响显示）──

  /** 逐个保存，失败时停下并说明已完成多少。 */
  const saveEach = async (list: LocalProxy[]) => {
    setGroupBusy(true);
    let n = 0;
    try {
      for (const p of list) {
        await api.saveProxy(p, origin);
        n++;
      }
      assets.setError(null);
    } catch (e) {
      assets.setError(`${t("pg.doneSome", { n })} ${say(e)}`);
    } finally {
      setGroupBusy(false);
      await assets.load();
    }
  };

  const groupChoices = useMemo(() => {
    const seen = new Map<string, { id: string; name: string; count: number }>();
    for (const p of rows) {
      const key = groupKey(p);
      if (key === UNGROUPED) {
        continue;
      }
      const g = seen.get(key) ?? { id: key, name: p.group_name?.trim() || t("pg.unnamed"), count: 0 };
      g.count++;
      seen.set(key, g);
    }
    for (const g of emptyGroups) {
      if (g.origin === origin && !seen.has(g.id)) {
        seen.set(g.id, { id: g.id, name: g.name, count: 0 });
      }
    }
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  }, [rows, emptyGroups, origin, t]);

  const applyMove = async (target: GroupTarget) => {
    const plan = planGroupMove(chosen, target, rows, lockOf);
    setMoving(false);
    await saveEach(plan.moves);
    // 移完清除勾选：下一次操作从新的选择开始，不会把这一批又带进去。
    setSelected(new Set());
    setNote(plan.locked.length > 0
      ? t("pxa.movedSkipped", { n: plan.moves.length, locked: plan.locked.length, names: plan.locked.slice(0, 5).map((x) => x.proxy.name).join("、") })
      : t("pxa.moved", { n: plan.moves.length }));
  };

  const newGroup = async () => {
    const name = (await ask({ title: t("pxa.newGroup"), detail: t("pxa.newGroupHint"), placeholder: t("pg.groupName"), confirmLabel: t("ui.create") }))?.trim();
    if (!name) {
      return;
    }
    if (groupChoices.some((g) => g.name.toLowerCase() === name.toLowerCase())) {
      setNote(t("pxa.groupExists", { name }));
      return;
    }
    const next = [...emptyGroups, { origin, id: newGroupId(), name }];
    saveEmptyGroups(globalThis.localStorage, next);
    setEmptyGroups(next);
  };

  const renameGroup = async (group: ProxyGroupView) => {
    const name = (await ask({ title: t("pg.rename"), placeholder: t("pg.groupName"), initial: group.name ?? "", confirmLabel: t("pg.renameConfirm") }))?.trim();
    if (!name || name === group.name) {
      return;
    }
    if (group.all.length === 0) {
      // 空分组只在本机界面里，直接改名。
      const next = emptyGroups.map((g) => (g.id === group.key ? { ...g, name } : g));
      saveEmptyGroups(globalThis.localStorage, next);
      setEmptyGroups(next);
      return;
    }
    const plan = planGroupMove(group.all, { kind: "existing", id: group.key, name }, rows, lockOf);
    await saveEach(plan.moves);
    if (plan.locked.length > 0) {
      setNote(t("pxa.movedSkipped", { n: plan.moves.length, locked: plan.locked.length, names: plan.locked.slice(0, 5).map((x) => x.proxy.name).join("、") }));
    }
  };

  // ── 删除与停用（N07）──

  /** 删除前预览来源与引用；后端按预览时的引用数复核，数量变了就不删并列出。 */
  const deleteMany = async (list: LocalProxy[], title: string) => {
    if (list.length === 0) {
      return;
    }
    const preview = deletePreview(list, refs, lockOf);
    const source = origin === "local" ? t("ws.sourceLocal") : t("ws.sourceTeam");
    const parts = [t("pxa.delSource", { source, n: preview.nodes })];
    if (preview.profiles !== null && preview.profiles > 0) {
      parts.push(t("pxa.delInUse", { used: preview.nodesInUse, n: preview.profiles, names: preview.names.slice(0, 5).join("、") || "—" }));
    }
    if (preview.running > 0) {
      parts.push(t("pxa.delRunning", { n: preview.running }));
    }
    if (preview.unknown > 0) {
      parts.push(t("pxa.delUnknown", { n: preview.unknown }));
    }
    if (preview.trashed > 0) {
      parts.push(t("pxa.delTrashed", { n: preview.trashed }));
    }
    if (preview.locked.length > 0) {
      parts.push(t("pxa.delLocked", { n: preview.locked.length }));
    }
    if (preview.nodes === 0) {
      setNote(parts.slice(-1)[0] ?? null);
      return;
    }
    if (origin === "local") {
      parts.push(t("pxa.delOrDisable"));
    }
    const go = await ask({ title, detail: parts.join(" "), confirmLabel: t("ui.delete"), danger: true });
    if (go === null) {
      return;
    }
    setGroupBusy(true);
    const failed: string[] = [];
    let n = 0;
    for (const x of preview.targets) {
      try {
        await proxyAssetsApi.deleteProxy(x.proxy.id, origin, x.expect);
        n++;
      } catch (e) {
        failed.push(`${x.proxy.name}（${say(e)}）`);
      }
    }
    setGroupBusy(false);
    setSelected(new Set());
    if (inspectedId && preview.targets.some((x) => x.proxy.id === inspectedId) && failed.length === 0) {
      setInspectedId(null);
    }
    setNote(failed.length > 0 ? t("pxa.delPartial", { n, list: failed.join("；") }) : t("pxa.deleted", { n }));
    for (const x of preview.targets) {
      onProxySaved(origin, x.proxy.id);
    }
    await assets.load();
  };

  const toggleDisabled = async (list: LocalProxy[], disable: boolean) => {
    const targets = list.filter((p) => !!p.disabled !== disable && lockOf(p) === null);
    if (targets.length === 0) {
      return;
    }
    if (disable) {
      const n = targets.reduce((sum, p) => sum + (refs.get(p.id)?.count ?? 0), 0);
      const running = targets.reduce((sum, p) => sum + (refs.get(p.id)?.running ?? 0), 0);
      const go = await ask({ title: t("pxa.disableTitle", { n: targets.length }), detail: t("pxa.disableDetail", { n, running }), confirmLabel: t("pxa.disable") });
      if (go === null) {
        return;
      }
    }
    setGroupBusy(true);
    try {
      for (const p of targets) {
        await proxyAssetsApi.setDisabled(p.id, disable);
        onProxySaved(origin, p.id);
      }
      assets.setError(null);
    } catch (e) {
      assets.setError(say(e));
    } finally {
      setGroupBusy(false);
      await assets.load();
    }
  };

  // ── 检查器位置：与环境页同一规则（docs/27a §1）──
  const bodyRef = useRef<HTMLDivElement>(null);
  const bodySize = useElementSize(bodyRef);
  const windowWidth = useWindowWidth();
  const onInspect = useCallback((p: LocalProxy) => setInspectedId((id) => (id === p.id ? null : p.id)), []);
  const onDeleteOne = (p: LocalProxy) => void deleteMany([p], t("row.delete"));
  const busy = checking !== null || groupBusy;

  // 「节点 / 线路」页签（R9）：支持线路的版本常驻显示；从环境进入线路时也显示以便说明原因。
  const routesVisible = showRoutesTab(routeDir.support) || routeIntent !== null;
  const tabs = routesVisible ? <ProxyTabs tab={tab} nodes={rows.length} routes={routeDir.routes?.length ?? 0} onTab={setTab} /> : null;
  if (routesVisible && tab === "routes") {
    return (
      <RoutesTab
        tabs={tabs}
        origin={origin}
        onLocal={() => chooseOrigin("local")}
        initialRouteId={routeIntent}
        onShowNode={(id) => {
          setOrigin("local");
          setInspectedId(id);
          setTab("nodes");
        }}
        onProfilesChanged={() => onProxySaved("local", "")}
      />
    );
  }

  return (
    <>
      {tabs}
      <ProxyToolbar
        origin={origin}
        canSwitch={canSwitch}
        onOrigin={chooseOrigin}
        total={rows.length}
        shown={shownRows.length}
        checking={checking}
        canCheck={canCheck}
        query={query}
        onQuery={setQuery}
        stateFilter={stateFilter}
        onStateFilter={setStateFilter}
        refFilter={refFilter}
        onRefFilter={setRefFilter}
        allCollapsed={collapsed.size >= groups.length && groups.length > 0}
        onCollapseAll={() => setAllCollapsed(collapsed.size < groups.length)}
        onNew={() => setEditing(null)}
        onPaste={() => setPasting(true)}
        onImport={() => setSubscribing(true)}
        onNewGroup={() => void newGroup()}
        onCheck={checkScope}
        onRefresh={() => void assets.load()}
      />
      {chosen.length > 0 && (
        <div className="toolbar">
          <div className="bulk" data-pxa-bulk>
            <span className="muted small">{t("bar.selected", { n: chosen.length })}</span>
            <button className="ghost" onClick={() => setSelected(new Set())}>
              {t("bar.clearSelection")}
            </button>
            <span className="bulkGap" />
            {canCheck && (
              <button disabled={busy} data-scope="selected" onClick={() => checkScope("selected")}>
                {t("pg.checkSelected", { n: chosen.length })}
              </button>
            )}
            <button disabled={busy} onClick={() => setMoving(true)}>
              {t("pg.moveTo")}
            </button>
            {chosen.some((p) => groupKey(p) !== UNGROUPED) && (
              <button disabled={busy} onClick={() => void applyMove({ kind: "none" })}>
                {t("pg.ungroup")}
              </button>
            )}
            {origin === "local" && chosen.some((p) => !p.disabled) && (
              <button disabled={busy} onClick={() => void toggleDisabled(chosen, true)}>
                {t("pxa.disable")}
              </button>
            )}
            {origin === "local" && chosen.some((p) => p.disabled) && (
              <button disabled={busy} onClick={() => void toggleDisabled(chosen, false)}>
                {t("pxa.enable")}
              </button>
            )}
            <button className="danger bulkDelete" disabled={busy} onClick={() => void deleteMany(chosen, t("pg.deleteSelected", { n: chosen.length }))}>
              {t("pg.deleteSelected", { n: chosen.length })}
            </button>
          </div>
        </div>
      )}

      {assets.error && <div className="notice warnBar">{assets.error}</div>}
      {note && (
        <div className="notice" role="status">
          {note}{" "}
          <button className="linky" onClick={() => setNote(null)}>{t("ui.close")}</button>
        </div>
      )}
      {assets.refsMissing && <div className="notice warnBar">{t("pxa.refsMissingAll")}</div>}
      {assets.vaultNames.length > 0 && (
        <div className="notice warnBar">
          {t(assets.vaultKeyLost ? "px.vaultLost" : "px.vaultUnreadable", { n: assets.vaultNames.length, list: someOf(assets.vaultNames), button: t("pp.paste") })}
          {!assets.vaultKeyLost && stillLocked && <> {t(HOST_OS === "Windows" ? "px.vaultStillLockedWin" : "px.vaultStillLocked")}</>}{" "}
          {!assets.vaultKeyLost && <button
            className="linky"
            onClick={async () => {
              const v = await api.vaultStatus(true).catch(() => null);
              setStillLocked(v !== null && v.unreadable.length > 0);
              await assets.load();
            }}
          >
            {t("px.vaultRetry")}
          </button>}
        </div>
      )}

      <div className="viewBody" ref={bodyRef}>
        <div className="tableWrap">
          {!assets.loaded ? (
            <div className="pad">
              <p className="muted">{t("pxa.loading")}</p>
            </div>
          ) : rows.length === 0 && groups.length === 0 ? (
            <div className="pad">
              <p className="empty">{t("px.none")}</p>
            </div>
          ) : (
            <table className="grid pxaGrid">
              <thead>
                <tr>
                  <th className="checkCol" aria-label={t("pg.select")} />
                  <SortTh k="name" sort={sort}>{t("px.label")}</SortTh>
                  <SortTh k="address" sort={sort}>{t("px.address")}</SortTh>
                  <SortTh k="lastSeen" sort={sort}>{t("pxa.latestCheck")}</SortTh>
                  <SortTh k="usedBy" sort={sort} first="desc">
                    <span title={origin === "local" ? t("pxa.scopeMachine") : t("pxa.scopeOrg")}>{t("pxa.usage")}</span>
                  </SortTh>
                  <th />
                </tr>
              </thead>
              {groups.length === 0 && (
                <tbody>
                  <tr>
                    <td colSpan={COLUMNS} className="muted">{t("pg.noMatch")}</td>
                  </tr>
                </tbody>
              )}
              {groups.map((group) => {
                // 有搜索或筛选时一律展开，免得命中的节点藏在折叠的分组里。
                const folded = collapsed.has(group.key) && !filtering;
                const empty = group.all.length === 0;
                return (
                  <tbody key={group.key || "\u0000ungrouped"}>
                    <ProxyGroupHeader
                      group={group}
                      colSpan={COLUMNS}
                      collapsed={folded}
                      selected={selected}
                      query={query}
                      busy={busy}
                      canCheck={canCheck && !empty}
                      onToggle={() => toggleCollapsed(group.key)}
                      onSelect={selectIds}
                      onCheck={() => void checkList(group.all)}
                      onUpdate={empty ? undefined : () => setUpdating(group)}
                      onRename={() => void renameGroup(group)}
                      onDelete={() => {
                        if (empty) {
                          const next = emptyGroups.filter((g) => g.id !== group.key);
                          saveEmptyGroups(globalThis.localStorage, next);
                          setEmptyGroups(next);
                          return;
                        }
                        void deleteMany(group.all, t("pg.deleteNamed", { name: group.name ?? "" }));
                      }}
                    />
                    {!folded && empty && (
                      <tr>
                        <td colSpan={COLUMNS} className="muted small">{t("pxa.emptyGroup")}</td>
                      </tr>
                    )}
                    {!folded && group.proxies.map((p) => (
                      <ProxyRow
                        key={p.id}
                        p={p}
                        view={views.get(p.id)!}
                        action={actionFor(p)}
                        refs={refs.get(p.id)}
                        selected={selected.has(p.id)}
                        inspected={inspectedId === p.id}
                        locked={lockOf(p)}
                        myEmail={myEmail}
                        canCheck={canCheck}
                        canRotate={canRotate}
                        busy={busy}
                        onSelect={(id, on) => selectIds([id], on)}
                        onInspect={onInspect}
                        onCheck={checkOne}
                        onRotate={rotateOne}
                        onEdit={setEditing}
                        onDelete={onDeleteOne}
                      />
                    ))}
                  </tbody>
                );
              })}
            </table>
          )}
        </div>
        {inspected && (
          <ProxyInspector
            proxy={inspected}
            origin={origin}
            placement={inspectorPlacement(bodySize.width, windowWidth)}
            view={views.get(inspected.id)!}
            refs={refs.get(inspected.id)}
            sameExit={sameExitProfiles(inspected, rows, refs)}
            history={proxy.history.get(proxyActionKey(origin, inspected.id)) ?? []}
            locked={lockOf(inspected)}
            canCheck={canCheck}
            onClose={() => setInspectedId(null)}
            onCheck={() => checkOne(inspected)}
            onEdit={() => setEditing(inspected)}
            onDelete={() => void deleteMany([inspected], t("row.delete"))}
            onToggleDisabled={origin === "local" ? () => void toggleDisabled([inspected], !inspected.disabled) : undefined}
            onDiagnosed={(rec) => proxy.recordDiagnosis(origin, inspected.id, rec)}
          />
        )}
      </div>

      {/* 对话框层（表单、粘贴、导入、移入分组、更新订阅、确认框）：叠在覆盖式检查器之上。 */}
      <div className="pxaLayer">
      {editing !== undefined && (
        <ProxyForm
          editing={editing}
          origin={origin}
          myEmail={myEmail}
          onClose={() => setEditing(undefined)}
          onSaved={async (id) => {
            onProxySaved(origin, id);
            setEditing(undefined);
            await assets.load();
          }}
        />
      )}
      {pasting && <ProxyPaste origin={origin} onClose={() => setPasting(false)} onSaved={() => void assets.load()} />}
      {subscribing && <MihomoImport origin={origin} onClose={() => setSubscribing(false)} onSaved={() => void assets.load()} />}
      {moving && (
        <MoveToGroup chosen={chosen} rows={rows} groups={groupChoices} lockOf={lockOf} busy={groupBusy} onClose={() => setMoving(false)} onApply={(target) => void applyMove(target)} />
      )}
      {updating && (
        <SubscriptionUpdate
          group={updating}
          origin={origin}
          impactOf={(list) => {
            const p = deletePreview(list, refs, () => null);
            return { nodesInUse: p.nodesInUse, profiles: p.profiles };
          }}
          onClose={() => setUpdating(null)}
          onDone={() => void assets.load()}
        />
      )}
      {dialog}
      </div>
    </>
  );
}
