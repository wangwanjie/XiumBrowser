// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { IconButton } from "./Icon";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type LocalProxy, type Profile } from "../api";
import { flag } from "../flag";
import { useI18n } from "../i18n";
import { useAsk } from "./Ask";
import { ProxyForm, addedByMe, proxyLock } from "./ProxyForm";
import { ProxyPaste } from "./ProxyPaste";
import { MihomoImport } from "./MihomoImport";
import { sortRows, useSort } from "../sort";
import { SortTh } from "./SortTh";
import { proxyExit, type ProxyAction } from "../proxyAction";
import { ProxyGroupHeader, SubscriptionUpdate, regrouped } from "./ProxyGroups";
import {
  UNGROUPED,
  deleteImpact,
  groupKey,
  groupName,
  groupProxies,
  loadCollapsed,
  newGroupId,
  saveCollapsed,
  type ProxyGroupView,
} from "../proxyGroups";

const SORT_KEYS = ["name", "address", "lastSeen", "usedBy"] as const;
type SortKey = (typeof SORT_KEYS)[number];
/** 表格列数（勾选、名称、地址、出口、使用数、操作），分组表头横跨全部列。 */
const COLUMNS = 6;

/** The proxies this machine knows about.
 *
 *  A section rather than a list buried in the profile editor, because an exit
 *  outlives the profile that first needed it: the same residential IP carries
 *  three accounts, and the place to see that is here — the "used by" column is
 *  the one number that matters, since several accounts behind one address is
 *  the oldest farm signal there is. */
export function Proxies({
  profiles,
  local,
  myEmail = null,
  canCheck,
  canRotate,
  onCheckProxy,
  onRotateProxy,
  proxyActionFor,
  onCheckMany,
  onProxySaved,
}: {
  profiles: Profile[];
  local: boolean;
  myEmail?: string | null;
  canCheck: boolean;
  canRotate: boolean;
  onCheckProxy: (proxy: LocalProxy) => Promise<boolean>;
  onRotateProxy: (proxy: LocalProxy) => Promise<boolean>;
  proxyActionFor: (proxy: LocalProxy) => ProxyAction | undefined;
  /** 批量检测交给活动中心（docs/27 R4）；缺省时按原方式在本页逐个检测。 */
  onCheckMany?: (list: LocalProxy[], onProgress: (done: number, total: number) => void) => Promise<void>;
  onProxySaved: (id: string) => void;
}) {
  const { t, say } = useI18n();
  const { ask, dialog } = useAsk();
  const [rows, setRows] = useState<LocalProxy[]>([]);
  const [editing, setEditing] = useState<LocalProxy | null | undefined>(undefined);
  const [pasting, setPasting] = useState(false);
  const [subscribing, setSubscribing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState<{ done: number; total: number } | null>(null);
  // 分组视图：搜索词、勾选、折叠（折叠状态记在 localStorage，键带版本号）、正在更新订阅的分组。
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(() => loadCollapsed(globalThis.localStorage));
  const [updating, setUpdating] = useState<ProxyGroupView | null>(null);
  const [groupBusy, setGroupBusy] = useState(false);

  /** 检测一批代理：全部、某个分组、或勾选的那些。 */
  const checkMany = async (from: LocalProxy[]) => {
    const list = from.filter((proxy) => proxyActionFor(proxy)?.status !== "pending");
    if (!canCheck || list.length === 0) {
      return;
    }
    setChecking({ done: 0, total: list.length });
    if (onCheckMany) {
      // 活动中心记录本批结果；切页后仍可在活动中心查看、只重试失败项。
      try {
        await onCheckMany(list, (done, total) => setChecking({ done, total }));
      } finally {
        setChecking(null);
      }
      await load();
      return;
    }
    let done = 0;
    // Three at a time: the checker is a third party, and forty simultaneous
    // requests from one address is how a checker starts refusing.
    const queue = [...list];
    const worker = async () => {
      for (;;) {
        const p = queue.shift();
        if (!p) return;
        await onCheckProxy(p);
        done++;
        setChecking({ done, total: list.length });
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    setChecking(null);
    await load();
  };

  /** Local proxies whose password the keychain will not open now. They read
   *  back blank, and nothing used to say so: a tester re-typed every one after
   *  an update (15.10.2026). */
  const [unreadable, setUnreadable] = useState<string[]>([]);
  const [stillLocked, setStillLocked] = useState(false);

  const load = useCallback(async () => {
    try {
      const next = await api.proxies();
      setRows(next);
      // 已经不存在的代理从勾选里去掉。
      const alive = new Set(next.map((p) => p.id));
      setSelected((prev) => new Set([...prev].filter((id) => alive.has(id))));
      setError(null);
    } catch (e) {
      setError(say(e));
    }
    if (local) {
      void api.vaultStatus().then((v) => setUnreadable(v.unreadable), () => {});
    }
  }, [local]);

  useEffect(() => {
    void load();
  }, [load]);

  // Counted once, not once per row per render: forty proxies over two
  // thousand profiles is eighty thousand comparisons on every sort.
  const used = new Map<string, number>();
  for (const p of profiles) if (p.proxy) used.set(p.proxy.id, (used.get(p.proxy.id) ?? 0) + 1);
  const usedBy = (id: string) => used.get(id) ?? 0;

  const sort = useSort<SortKey>("xiumbrowser.sort.proxies", SORT_KEYS);
  const sortList = (list: LocalProxy[]) => sortRows(list, sort, (p, key) => {
    switch (key) {
      case "name":
        return p.name;
      case "address":
        return [p.host, p.port];
      case "lastSeen": {
        // Where the exit is: country, then address. After "check all" the
        // result breaks ties within one exit, faster first, failed last.
        const action = proxyActionFor(p);
        const exit = proxyExit(action, { country: p.last_country, ip: p.last_ip });
        const check = action?.action === "check" ? action : undefined;
        return [exit?.country, exit?.ip, check?.status === "error" ? Number.MAX_SAFE_INTEGER : check?.ms ?? null];
      }
      case "usedBy":
        return usedBy(p.id);
    }
  });
  // 排序只在组内生效；搜索没有命中的分组整个隐藏。
  const groups = groupProxies(rows, query, sortList);
  const chosen = useMemo(() => rows.filter((p) => selected.has(p.id)), [rows, selected]);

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

  const selectIds = (ids: string[], on: boolean) => {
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
  };

  /** 逐个保存（改名、移入分组），失败时停下并说明已完成多少。 */
  const saveEach = async (list: LocalProxy[]) => {
    setGroupBusy(true);
    let n = 0;
    try {
      for (const p of list) {
        await api.saveProxy(p);
        n++;
      }
      setError(null);
    } catch (e) {
      setError(`${t("pg.doneSome", { n })} ${say(e)}`);
    } finally {
      setGroupBusy(false);
      await load();
    }
  };

  /** 删除一批代理（软删除，与单个删除相同）。确认框里列出影响：多少节点、
   *  其中多少正被使用、引用它们的环境数。 */
  const deleteMany = async (list: LocalProxy[], title: string) => {
    if (list.length === 0) {
      return;
    }
    const impact = deleteImpact(list, profiles);
    const detail = [
      t("pg.deleteDetail", { n: impact.nodes }),
      impact.profiles > 0 ? t("pg.inUse", { used: impact.nodesInUse, profiles: impact.profiles }) : "",
    ].filter(Boolean).join(" ");
    const go = await ask({ title, detail, confirmLabel: t("ui.delete"), danger: true });
    if (go === null) {
      return;
    }
    setGroupBusy(true);
    let n = 0;
    try {
      for (const p of list) {
        await api.deleteProxy(p.id);
        n++;
      }
      setError(null);
    } catch (e) {
      setError(`${t("pg.doneSome", { n })} ${say(e)}`);
    } finally {
      setGroupBusy(false);
      await load();
    }
  };

  const renameGroup = async (group: ProxyGroupView) => {
    const name = await ask({
      title: t("pg.rename"),
      placeholder: t("pg.groupName"),
      initial: group.name ?? "",
      confirmLabel: t("pg.renameConfirm"),
    });
    if (name === null || name === group.name) {
      return;
    }
    await saveEach(group.all.map((p) => regrouped(p, group.key, name)));
  };

  /** 勾选的代理移入分组：输入已有分组的名称就并入它，新名称就新建一个分组。 */
  const moveSelected = async () => {
    const name = await ask({
      title: t("pg.moveTo"),
      detail: t("pg.moveHint"),
      placeholder: t("pg.groupName"),
      confirmLabel: t("pg.moveConfirm"),
    });
    if (name === null) {
      return;
    }
    const existing = rows.find((p) => groupKey(p) !== UNGROUPED && groupName(p) === name);
    const id = existing ? groupKey(existing) : newGroupId();
    await saveEach(chosen.map((p) => regrouped(p, id, name)));
  };

  return (
    <>
      {dialog}
      <div className="toolbar">
        <button className="primary" onClick={() => setEditing(null)}>
          {t("px.newOne")}
        </button>
        <button onClick={() => setPasting(true)}>{t("pp.paste")}</button>
        <button onClick={() => setSubscribing(true)}>{t("mh.importButton")}</button>
        {canCheck && rows.length > 0 && (
          <button className="ghost" disabled={checking !== null} onClick={() => void checkMany(rows)}>
            {checking ? t("px.checkingN", { done: checking.done, total: checking.total }) : t("px.checkAll", { n: rows.length })}
          </button>
        )}
        {!checking && rows.some((p) => proxyActionFor(p)?.action === "check") && (
          <span className="muted small">
            {t("px.checkSummary", {
              ok: rows.filter((p) => proxyActionFor(p)?.action === "check" && proxyActionFor(p)?.status === "ok").length,
              bad: rows.filter((p) => proxyActionFor(p)?.action === "check" && proxyActionFor(p)?.status === "error").length,
            })}
          </span>
        )}
        <div className="spacer" />
        {rows.length > 0 && (
          <>
            <input
              className="search"
              type="search"
              placeholder={t("pg.search")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button className="ghost" onClick={() => setAllCollapsed(collapsed.size < groups.length)}>
              {collapsed.size < groups.length ? t("pg.collapseAll") : t("pg.expandAll")}
            </button>
          </>
        )}
        <IconButton icon="refresh" label={t("bar.refresh")} onClick={() => void load()} />
        {/* 勾选后的操作单独占一行，放在工具栏里（.bulk 依赖工具栏的换行布局）。 */}
        {chosen.length > 0 && (
          <div className="bulk">
            <span className="muted small">{t("bar.selected", { n: chosen.length })}</span>
            <button className="ghost" onClick={() => setSelected(new Set())}>
              {t("bar.clearSelection")}
            </button>
            <span className="bulkGap" />
            {canCheck && (
              <button disabled={checking !== null || groupBusy} onClick={() => void checkMany(chosen)}>
                {t("pg.checkSelected", { n: chosen.length })}
              </button>
            )}
            <button disabled={groupBusy} onClick={() => void moveSelected()}>
              {t("pg.moveTo")}
            </button>
            {chosen.some((p) => groupKey(p) !== UNGROUPED) && (
              <button
                disabled={groupBusy}
                onClick={() => void saveEach(chosen.filter((p) => groupKey(p) !== UNGROUPED).map((p) => regrouped(p, "", "")))}
              >
                {t("pg.ungroup")}
              </button>
            )}
            <button
              className="danger bulkDelete"
              disabled={groupBusy}
              onClick={() => void deleteMany(chosen.filter((p) => proxyLock(p, myEmail, t) === null), t("pg.deleteSelected", { n: chosen.length }))}
            >
              {t("pg.deleteSelected", { n: chosen.length })}
            </button>
          </div>
        )}
      </div>

      {error && <div className="notice warnBar">{error}</div>}
      {unreadable.length > 0 && (
        <div className="notice warnBar">
          {t("px.vaultUnreadable", { n: unreadable.length, list: unreadable.join(", ") })}
          {stillLocked && <> {t("px.vaultStillLocked")}</>}{" "}
          <button
            className="linky"
            onClick={async () => {
              const v = await api.vaultStatus(true).catch(() => null);
              setStillLocked(v !== null && v.unreadable.length > 0);
              await load();
            }}
          >
            {t("px.vaultRetry")}
          </button>
        </div>
      )}

      <div className="tableWrap">
        {rows.length === 0 ? (
          <div className="pad">
            <p className="empty">{t("px.none")}</p>
          </div>
        ) : (
          <table className="grid">
            <thead>
              <tr>
                <th className="checkCol" aria-label={t("pg.select")} />
                <SortTh k="name" sort={sort}>{t("px.label")}</SortTh>
                <SortTh k="address" sort={sort}>{t("px.address")}</SortTh>
                <SortTh k="lastSeen" sort={sort}>{t("px.lastSeen")}</SortTh>
                <SortTh k="usedBy" sort={sort} first="desc">{t("px.usedBy")}</SortTh>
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
              // 有搜索词时一律展开，免得命中的节点藏在折叠的分组里。
              const folded = collapsed.has(group.key) && !query.trim();
              return (
                <tbody key={group.key || "\u0000ungrouped"}>
                  <ProxyGroupHeader
                    group={group}
                    colSpan={COLUMNS}
                    collapsed={folded}
                    selected={selected}
                    query={query}
                    busy={groupBusy || checking !== null}
                    canCheck={canCheck}
                    onToggle={() => toggleCollapsed(group.key)}
                    onSelect={selectIds}
                    onCheck={() => void checkMany(group.all)}
                    onUpdate={() => setUpdating(group)}
                    onRename={() => void renameGroup(group)}
                    onDelete={() => void deleteMany(
                      group.all.filter((p) => proxyLock(p, myEmail, t) === null),
                      t("pg.deleteNamed", { name: group.name ?? "" }),
                    )}
                  />
                  {!folded && group.proxies.map((p) => {
                    const action = proxyActionFor(p);
                    const check = action?.action === "check" ? action : undefined;
                    const rotation = action?.action === "rotate" ? action : undefined;
                    const exit = proxyExit(action, { ip: p.last_ip, country: p.last_country });
                    const checkLabel = check?.status === "pending" ? t("px.checking") : t("px.check");
                    const checkTitle = check?.status === "ok"
                      ? t("px.checkOk", { ms: check.ms ?? 0 })
                      : check?.status === "error"
                        ? check.error ?? t("px.checkBad")
                        : checkLabel;
                    const rotationLabel = rotation?.status === "pending" ? t("px.rotating") : t("px.rotateNow");
                    const rotationTitle = rotation?.status === "error"
                        ? rotation.error ?? t("px.rotateFailed")
                        : rotationLabel;
                    const locked = proxyLock(p, myEmail, t);
                    return (
                    <tr key={p.id}>
                      <td className="checkCol">
                        <input
                          type="checkbox"
                          checked={selected.has(p.id)}
                          aria-label={p.name}
                          onChange={(e) => selectIds([p.id], e.target.checked)}
                        />
                      </td>
                      <td>
                        <div className="name">{p.name}</div>
                        <div className="muted small">
                          {p.kind}
                          {p.added_by && <> · {addedByMe(p, myEmail) ? t("px.addedByYou") : t("px.addedBy", { who: p.added_by })}</>}
                        </div>
                      </td>
                      <td className="mono">
                        {p.host}:{p.port}
                        {p.username && <div className="muted small">{p.username}</div>}
                      </td>
                      <td className="muted small">
                        {exit?.ip ?? "—"}
                        {exit?.country && (
                          <>
                            {" · "}
                            <span className="flag">{flag(exit.country)}</span> {exit.country}
                          </>
                        )}
                        {check?.status === "pending" && check.afterRotation && <div>{t("px.checking")}</div>}
                        {check?.status === "error" && check.afterRotation && <div className="warn">{t("px.exitUnconfirmed")}</div>}
                        {check?.status === "ok" && <div className="ok">{t("px.checkOk", { ms: check.ms ?? 0 })}</div>}
                        {check?.checkerCountry && <div title={t("px.serverInWhy")}>{t("px.serverIn", { country: check.checkerCountry })}</div>}
                        {check?.checkerTimezone && <div title={t("px.checkerZoneWhy")}>{t("px.checkerZone", { tz: check.checkerTimezone })}</div>}
                        {check?.status === "error" && (
                          <div className="warn" title={check.error}>
                            {t(check.errorCode === "noIp" ? "px.checkNoIp" : "px.checkBad")}
                          </div>
                        )}
                        {rotation?.status === "error" && <div className="warn" title={rotation.error}>{rotation.error ?? t("px.rotateFailed")}</div>}
                      </td>
                      <td className="muted">
                        {usedBy(p.id) === 0 ? "—" : t("px.usedByN", { n: usedBy(p.id) })}
                      </td>
                      <td className="actions">
                        <div>
                          {/* The same two icons a profile row has, in the same
                              places: one table's pencil is every table's pencil. */}
                          {canCheck && (
                            <IconButton
                              icon="probe"
                              label={checkLabel}
                              title={checkTitle}
                              disabled={checking !== null || action?.status === "pending"}
                              onClick={() => void onCheckProxy(p)}
                            />
                          )}
                          {canRotate && !!p.rotate_url && locked === null && (
                            <IconButton
                              icon="refresh"
                              label={rotationLabel}
                              title={rotationTitle}
                              disabled={checking !== null || action?.status === "pending"}
                              onClick={() => void onRotateProxy(p)}
                            />
                          )}
                          <IconButton icon="pencil" label={t("row.edit")} onClick={() => setEditing(p)} />
                          <IconButton
                            icon="trash"
                            danger
                            label={t("row.delete")}
                            title={locked ?? undefined}
                            disabled={locked !== null}
                            onClick={async () => {
                              const go = await ask({
                                title: t("row.delete"),
                                detail: t("px.confirmDelete", { name: p.name }),
                                confirmLabel: t("ui.delete"),
                                danger: true,
                              });
                              if (go === null) return;
                              try {
                                await api.deleteProxy(p.id);
                              } catch (e) {
                                setError(say(e));
                              }
                              await load();
                            }}
                          />
                        </div>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              );
            })}
          </table>
        )}
      </div>

      {editing !== undefined && (
        <ProxyForm
          editing={editing}
          origin={local ? "local" : "team"}
          myEmail={myEmail}
          onClose={() => setEditing(undefined)}
          onSaved={async (id) => {
            onProxySaved(id);
            setEditing(undefined);
            await load();
          }}
        />
      )}

      {pasting && (
        <ProxyPaste onClose={() => setPasting(false)} onSaved={() => void load()} />
      )}

      {subscribing && (
        <MihomoImport onClose={() => setSubscribing(false)} onSaved={() => void load()} />
      )}

      {updating && (
        <SubscriptionUpdate
          group={updating}
          profiles={profiles}
          onClose={() => setUpdating(null)}
          onDone={() => void load()}
        />
      )}
    </>
  );
}
