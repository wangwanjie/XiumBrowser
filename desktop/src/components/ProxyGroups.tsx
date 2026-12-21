// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 代理页的分组：分组表头行，以及「更新订阅」对话框。
 *  纯逻辑（归组、合并、删除影响）在 ../proxyGroups.ts。 */

import { useEffect, useRef, useState } from "react";
import { api, type LocalProxy, type MihomoRead } from "../api";
import { useI18n } from "../i18n";
import { IconButton } from "./Icon";
import {
  UNGROUPED,
  nodeName,
  planMerge,
  subscriptionHost,
  updatedProxy,
  type MergePlan,
  type ProxyGroupView,
} from "../proxyGroups";
import { Scrim } from "./Scrim";

/** 分组表头：一整行横跨表格。折叠、勾选本组、检测本组、更新订阅、改名、删除。 */
export function ProxyGroupHeader({
  group,
  colSpan,
  collapsed,
  selected,
  query,
  busy,
  canCheck,
  onToggle,
  onSelect,
  onCheck,
  onUpdate,
  onRename,
  onDelete,
}: {
  group: ProxyGroupView;
  colSpan: number;
  collapsed: boolean;
  /** 当前已勾选的代理 id。 */
  selected: Set<string>;
  query: string;
  busy: boolean;
  canCheck: boolean;
  onToggle: () => void;
  /** 勾选 / 取消勾选本组当前可见的节点。 */
  onSelect: (ids: string[], on: boolean) => void;
  onCheck: () => void;
  /** 更新订阅；手动新建、还没有节点的空分组没有这一项。 */
  onUpdate?: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const box = useRef<HTMLInputElement>(null);
  const ids = group.proxies.map((p) => p.id);
  const picked = ids.filter((id) => selected.has(id)).length;
  const all = ids.length > 0 && picked === ids.length;

  // 部分勾选显示为半选；indeterminate 只能通过 DOM 属性设置。
  useEffect(() => {
    if (box.current) {
      box.current.indeterminate = picked > 0 && !all;
    }
  }, [picked, all]);

  const grouped = group.key !== UNGROUPED;
  const name = group.name ?? (grouped ? t("pg.unnamed") : t("pg.ungrouped"));
  const count = query.trim() && group.proxies.length !== group.all.length
    ? t("pg.countOf", { shown: group.proxies.length, n: group.all.length })
    : t("pg.count", { n: group.all.length });

  return (
    <tr className="groupHead">
      <td colSpan={colSpan}>
        <div className="groupHeadRow">
          <button
            type="button"
            className="groupToggle"
            aria-expanded={!collapsed}
            title={collapsed ? t("pg.expand") : t("pg.collapse")}
            onClick={onToggle}
          >
            <svg className={collapsed ? "groupChevron" : "groupChevron open"} width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <path d="M4 2.5 7.5 6 4 9.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          <input
            ref={box}
            type="checkbox"
            checked={all}
            disabled={ids.length === 0}
            aria-label={t("pg.selectGroup")}
            title={t("pg.selectGroup")}
            onChange={() => onSelect(ids, !all)}
          />
          <button type="button" className="groupName linky" onClick={onToggle}>
            {name}
          </button>
          <span className="muted small">{count}</span>
          {group.sourceHost && <span className="muted small mono" title={t("pg.sourceHost")}>{group.sourceHost}</span>}
          <span className="spacer" />
          <div className="groupActions">
            {canCheck && (
              <IconButton icon="probe" label={t("pg.checkGroup")} disabled={busy || group.all.length === 0} onClick={onCheck} />
            )}
            {grouped && (
              <>
                {onUpdate && (
                  <button type="button" className="ghost small" disabled={busy} onClick={onUpdate}>
                    {t("pg.update")}
                  </button>
                )}
                <IconButton icon="pencil" label={t("pg.rename")} disabled={busy} onClick={onRename} />
                <IconButton icon="trash" danger label={t("pg.delete")} disabled={busy} onClick={onDelete} />
              </>
            )}
          </div>
        </div>
      </td>
    </tr>
  );
}

/** 更新订阅：重新拉取（本机保存了地址时直接拉，否则粘贴地址或内容），
 *  按节点身份合并——已有的更新（id 不变，环境引用不断）、新的添加、
 *  消失的可选删除（软删除，与单个删除相同）。 */
export function SubscriptionUpdate({
  group,
  origin,
  impactOf,
  onClose,
  onDone,
}: {
  group: ProxyGroupView;
  /** 节点所在的来源（docs/27b §2 R6：代理页可在本机 / 团队间切换），保存与删除都写到这里。 */
  origin: "local" | "team";
  /** 删除这些节点的影响：按引用聚合计算（不再按当前项目的环境计数）；引用未知时 profiles 为 null。 */
  impactOf: (list: LocalProxy[]) => { nodesInUse: number; profiles: number | null };
  onClose: () => void;
  onDone: () => void;
}) {
  const { t, say } = useI18n();
  const [source, setSource] = useState("");
  // 没有保存的地址（粘贴导入、团队代理、钥匙串打不开）时要用户提供来源。
  const [needSource, setNeedSource] = useState(!group.sourceHost);
  const [read, setRead] = useState<MihomoRead | null>(null);
  const [plan, setPlan] = useState<MergePlan | null>(null);
  const [removeGone, setRemoveGone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ update: number; add: number; gone: number } | null>(null);
  const isUrl = subscriptionHost(source) !== null;

  const readFrom = async (from: { groupId?: string; url?: string; text?: string }) => {
    setBusy(true);
    setError(null);
    setRead(null);
    setPlan(null);
    try {
      const r = await api.mihomoRead(from);
      setRead(r);
      setPlan(planMerge(group.all, r.nodes));
    } catch (e) {
      setError(say(e));
      // 保存的地址读不到（地址失效、钥匙串拒绝）时，退回到手动提供来源。
      if (from.groupId) {
        setNeedSource(true);
      }
    } finally {
      setBusy(false);
    }
  };

  // 有保存的地址就直接拉取；地址只在 agent 里，界面只传分组。
  useEffect(() => {
    if (group.sourceHost) {
      void readFrom({ groupId: group.key });
    }
    // 只在打开时拉一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const apply = async () => {
    if (!plan) {
      return;
    }
    setBusy(true);
    setError(null);
    const count = { update: 0, add: 0, gone: 0 };
    // 粘贴了新的订阅地址时一并记下（仅本机代理生效；团队模式下壳层不会把它发给服务端）。
    const sourceUrl = needSource && isUrl ? source.trim() : undefined;
    try {
      for (const { proxy, node, changed } of plan.update) {
        if (!changed && !sourceUrl) {
          continue;
        }
        await api.saveProxy({ ...updatedProxy(proxy, node), source_url: sourceUrl }, origin);
        count.update++;
      }
      for (const node of plan.add) {
        await api.saveProxy({
          id: "",
          name: nodeName(node),
          kind: "mihomo",
          host: node.server,
          port: node.port,
          username: null,
          password: node.node,
          rotate_url: null,
          checker_url: null,
          group_id: group.key,
          group_name: group.name ?? "",
          source_url: sourceUrl,
        }, origin);
        count.add++;
      }
      if (removeGone) {
        for (const proxy of plan.gone) {
          await api.deleteProxy(proxy.id, origin);
          count.gone++;
        }
      }
      setDone(count);
      onDone();
    } catch (e) {
      setError(`${t("pg.appliedSome", count)} ${say(e)}`);
      onDone();
    } finally {
      setBusy(false);
    }
  };

  const same = plan ? plan.update.filter((u) => !u.changed).length : 0;
  const goneImpact = plan ? impactOf(plan.gone) : null;

  return (
    <Scrim className="scrim" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal" style={{ height: "auto", maxHeight: "88vh" }} role="dialog" aria-modal="true">
        <div className="modalHead">
          <h2>{t("pg.updateTitle", { name: group.name ?? "" })}</h2>
        </div>
        <div className="form" style={{ paddingTop: "var(--s-5)", overflowY: "auto" }}>
          {!needSource && group.sourceHost && (
            <p className="hint">{t("pg.updateFromSaved", { host: group.sourceHost })}</p>
          )}
          {needSource && (
            <div className="field">
              <label htmlFor="pg-source">{t("mh.source")}</label>
              <div>
                <textarea
                  id="pg-source"
                  value={source}
                  autoFocus
                  spellCheck={false}
                  autoComplete="off"
                  rows={4}
                  style={{ fontFamily: "var(--mono)", fontSize: 12 }}
                  placeholder={"https://provider.example/sub?token=…\n\nvless://… / trojan://… / ss://…"}
                  onChange={(e) => setSource(e.target.value)}
                />
                <p className="hint">{t("pg.updateNeedsSource")}</p>
                <div className="row">
                  <button
                    disabled={busy || !source.trim()}
                    onClick={() => void readFrom(isUrl ? { url: source.trim() } : { text: source })}
                  >
                    {busy && !read ? t("mh.reading") : t("mh.read")}
                  </button>
                </div>
              </div>
            </div>
          )}
          {busy && !read && !needSource && <p className="muted">{t("mh.reading")}</p>}

          {plan && read && (
            <div className="field">
              <label>{t("mh.nodes", { n: read.nodes.length })}</label>
              <div>
                <p style={{ marginTop: 0 }}>
                  {t("pg.updatePlan", { update: plan.update.length - same, same, add: plan.add.length, gone: plan.gone.length })}
                </p>
                {plan.add.length > 0 && (
                  <details>
                    <summary className="small">{t("pg.newNodes", { n: plan.add.length })}</summary>
                    <ul className="small muted" style={{ margin: "4px 0", paddingInlineStart: 18 }}>
                      {plan.add.map((n, i) => <li key={i}>{nodeName(n)} · {n.server}:{n.port}</li>)}
                    </ul>
                  </details>
                )}
                {plan.gone.length > 0 && (
                  <>
                    <details>
                      <summary className="small">{t("pg.goneNodes", { n: plan.gone.length })}</summary>
                      <ul className="small muted" style={{ margin: "4px 0", paddingInlineStart: 18 }}>
                        {plan.gone.map((p) => <li key={p.id}>{p.name} · {p.host}:{p.port}</li>)}
                      </ul>
                    </details>
                    <label style={{ display: "flex", gap: 8, alignItems: "center", marginTop: "var(--s-2)", cursor: "pointer" }}>
                      <input type="checkbox" checked={removeGone} onChange={(e) => setRemoveGone(e.target.checked)} />
                      <span>{t("pg.removeGone", { n: plan.gone.length })}</span>
                    </label>
                    {removeGone && goneImpact && goneImpact.profiles === null && (
                      <p className="warn small">{t("pxa.impactUnknown")}</p>
                    )}
                    {removeGone && goneImpact && goneImpact.profiles !== null && goneImpact.profiles > 0 && (
                      <p className="warn small">{t("pg.inUse", { used: goneImpact.nodesInUse, profiles: goneImpact.profiles })}</p>
                    )}
                  </>
                )}
                {read.skipped.length > 0 && (
                  <details style={{ marginTop: "var(--s-1)" }}>
                    <summary className="small">{t("mh.skipped", { n: read.skipped.length })}</summary>
                    <ul className="small muted" style={{ margin: "4px 0", paddingInlineStart: 18 }}>
                      {read.skipped.map((s, i) => <li key={i}>{s}</li>)}
                    </ul>
                  </details>
                )}
              </div>
            </div>
          )}
        </div>
        <div className="modalFoot">
          {error && <span className="error">{error}</span>}
          {done && !error && <span className="muted">{t("pg.applied", done)}</span>}
          <div className="spacer" />
          <button className="ghost" disabled={busy && !done} onClick={onClose}>{done ? t("ui.close") : t("ui.cancel")}</button>
          {!done && (
            <button
              className="primary"
              disabled={busy || !plan || (plan.update.length === same && plan.add.length === 0 && !(removeGone && plan.gone.length > 0) && !(needSource && isUrl))}
              onClick={() => void apply()}
            >
              {t("pg.apply")}
            </button>
          )}
        </div>
      </div>
    </Scrim>
  );
}

/** 代理在列表里需要的分组字段之外的部分保持不动，只改分组。 */
export function regrouped(p: LocalProxy, groupId: string, groupName: string): LocalProxy {
  return { ...p, group_id: groupId, group_name: groupName };
}
