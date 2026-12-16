// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useMemo, useState } from "react";
import type { Profile } from "../api";
import { useI18n } from "../i18n";
import {
  describeRange,
  EXPAND_ALL_UNDER,
  groupItems,
  groupState,
  PAGE,
  scopeSummary,
  shortList,
  toggleMany,
  type PickItem,
} from "../workspace/scope";

/** 环境列表转成选择项。`editable` 决定能否作为目标（扩展：本机或有编辑权；书签：本机打开的全部）。 */
export function toPickItems(profiles: Profile[], editable: (p: Profile) => boolean): PickItem[] {
  return profiles.map((p) => ({
    id: p.id,
    name: p.name,
    group: `${p.origin}:${p.project_id ?? ""}`,
    groupLabel: p.project_name ?? "",
    origin: p.origin,
    running: p.running,
    editable: editable(p),
  }));
}

/** 当前页面作用范围的一行说明：「范围：项目「X」· 6 个环境」或「全部环境 · 12 个，分属 2 个项目」。 */
export function RangeLine({ items }: { items: PickItem[] }) {
  const { t } = useI18n();
  const r = describeRange(items);
  return (
    <p className="scopeRange small muted">
      {r.kind === "project"
        ? t("scope.rangeProject", { name: r.name || t("scope.noProject"), n: r.n })
        : t("scope.rangeAll", { n: r.n, p: r.projects })}
    </p>
  );
}

/** 按项目分组、可搜索、按页渲染的目标选择器（docs/27 A17）。
 *
 *  顶部始终写出范围与排除项：会作用到几个（本机 / 团队）、几个已打开会被跳过、哪些没有编辑权、
 *  之前选过但不在当前列表里的有几个。分组默认折叠（目标少时全部展开），展开后每次只渲染一页。 */
export function ScopedPicker({
  items,
  chosen,
  onChange,
  exclude,
  excludeNote,
  openSkips = true,
}: {
  items: PickItem[];
  chosen: Set<string>;
  onChange: (next: Set<string>) => void;
  /** 本次额外排除的目标（如带状态复制的来源），不显示勾选框。 */
  exclude?: Set<string>;
  excludeNote?: string;
  /** 已打开的环境是否会被跳过（扩展安装会跳过；书签在下次打开时生效，不跳过）。 */
  openSkips?: boolean;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [pages, setPages] = useState<Record<string, number>>({});
  const skip = useMemo(() => exclude ?? new Set<string>(), [exclude]);
  const groups = useMemo(() => groupItems(items, query), [items, query]);
  const summary = useMemo(() => scopeSummary(items, chosen, skip), [items, chosen, skip]);
  const shownItems = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  // 目标少或正在搜索时全部展开，否则按用户点开的分组展开。
  const expandAll = items.length <= EXPAND_ALL_UNDER || query.trim() !== "";
  const noEdit = shortList(summary.noEdit.map((i) => i.name));

  return (
    <div className="scopePicker">
      <div className="scopeSummary" role="status">
        <strong>{t("scope.summary", { n: summary.total, local: summary.local, team: summary.team })}</strong>
        {openSkips && summary.open > 0 && <span className="muted"> · {t("scope.openSkip", { n: summary.open })}</span>}
      </div>
      {(summary.noEdit.length > 0 || summary.outside > 0 || excludeNote) && (
        <ul className="scopeExcluded small">
          {excludeNote && <li>{excludeNote}</li>}
          {summary.noEdit.length > 0 && (
            <li>
              {t("scope.excludedNoEdit", { n: summary.noEdit.length, names: noEdit.shown.join(t("xfer.sep")) + (noEdit.rest > 0 ? t("scope.andMore", { n: noEdit.rest }) : "") })}
            </li>
          )}
          {summary.outside > 0 && <li>{t("scope.outside", { n: summary.outside })}</li>}
        </ul>
      )}
      <div className="scopeTools">
        <input
          value={query}
          placeholder={t("scope.search")}
          aria-label={t("scope.search")}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="button" className="ghost" onClick={() => onChange(toggleMany(chosen, shownItems, true))}>
          {t("scope.selectShown", { n: shownItems.filter((i) => i.editable && !skip.has(i.id)).length })}
        </button>
        <button type="button" className="ghost" onClick={() => onChange(toggleMany(chosen, shownItems, false))}>
          {t("scope.clear")}
        </button>
      </div>
      <div className="scopeGroups">
        {groups.map((g) => {
          const expanded = expandAll || open.has(g.key);
          const state = groupState(g, chosen);
          const editable = g.items.filter((i) => i.editable);
          const limit = (pages[g.key] ?? 1) * PAGE;
          return (
            <div key={g.key} className="scopeGroup">
              <div className="scopeGroupHead">
                <input
                  type="checkbox"
                  aria-label={g.label || t("scope.noProject")}
                  checked={state === "all"}
                  ref={(el) => {
                    if (el) {
                      el.indeterminate = state === "some";
                    }
                  }}
                  disabled={editable.length === 0}
                  onChange={(e) => onChange(toggleMany(chosen, g.items.filter((i) => !skip.has(i.id)), e.target.checked))}
                />
                <button
                  type="button"
                  className="scopeGroupToggle"
                  aria-expanded={expanded}
                  onClick={() =>
                    setOpen((cur) => {
                      const next = new Set(cur);
                      if (next.has(g.key)) {
                        next.delete(g.key);
                      } else {
                        next.add(g.key);
                      }
                      return next;
                    })
                  }
                  disabled={expandAll}
                >
                  <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
                  <span>{g.label || t("scope.noProject")}</span>
                  <span className="muted small">
                    {g.items[0]?.origin === "team" ? t("ws.sourceTeam") : t("ws.sourceLocal")} ·{" "}
                    {t("scope.groupCount", { chosen: editable.filter((i) => chosen.has(i.id)).length, total: g.items.length })}
                  </span>
                </button>
              </div>
              {expanded && (
                <div className="scopeRows">
                  {g.items.slice(0, limit).map((p) => (
                    <label key={p.id} className={"scopeRow" + (p.editable && !skip.has(p.id) ? "" : " disabled")}>
                      <input
                        type="checkbox"
                        disabled={!p.editable || skip.has(p.id)}
                        checked={p.editable && !skip.has(p.id) && chosen.has(p.id)}
                        onChange={(e) => onChange(toggleMany(chosen, [p], e.target.checked))}
                      />
                      <span className="ellipsis">{p.name}</span>
                      {skip.has(p.id) && <span className="muted small">{t("scope.isSource")}</span>}
                      {!p.editable && <span className="muted small">{t("scope.noEditTag")}</span>}
                      {openSkips && p.running && p.editable && <span className="muted small">{t("exv.open")}</span>}
                    </label>
                  ))}
                  {g.items.length > limit && (
                    <button type="button" className="ghost small" onClick={() => setPages((cur) => ({ ...cur, [g.key]: (cur[g.key] ?? 1) + 1 }))}>
                      {t("scope.more", { n: Math.min(PAGE, g.items.length - limit), rest: g.items.length - limit })}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {groups.length === 0 && <p className="muted small">{t("scope.noMatch")}</p>}
      </div>
    </div>
  );
}
