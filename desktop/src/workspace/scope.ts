// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 扩展、书签等「作用于一批环境」的选择器的纯逻辑（docs/27 R7 A17）。
 *
 *  目标：清楚列出适用范围（本机 / 团队、已打开会跳过）与排除项（无编辑权限、来源环境、
 *  不在当前列表里的旧选择）；2000 个目标时只渲染展开分组里的前一页（R3 记录的扩展页慢点）。 */

export interface PickItem {
  id: string;
  name: string;
  /** 分组键：来源 + 项目 ID。 */
  group: string;
  /** 分组显示名：项目名；没有项目时为空串，由界面给出「无项目」。 */
  groupLabel: string;
  origin: "local" | "team" | "shared";
  running: boolean;
  /** 是否可作为目标（本机环境，或有编辑权限的团队环境）。 */
  editable: boolean;
}

export interface PickGroup {
  key: string;
  label: string;
  items: PickItem[];
}

/** 每个展开分组一次渲染的行数；更多的由「显示更多」按页追加。 */
export const PAGE = 100;
/** 目标总数不超过这个值时所有分组默认展开。 */
export const EXPAND_ALL_UNDER = 60;

/** 按空白分词、逐词包含（不区分大小写）筛选，再按分组聚合，分组顺序保持首次出现的顺序。 */
export function groupItems(items: PickItem[], query: string): PickGroup[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const groups = new Map<string, PickGroup>();
  for (const it of items) {
    const hay = `${it.name} ${it.groupLabel}`.toLowerCase();
    if (words.some((w) => !hay.includes(w))) {
      continue;
    }
    let g = groups.get(it.group);
    if (!g) {
      g = { key: it.group, label: it.groupLabel, items: [] };
      groups.set(it.group, g);
    }
    g.items.push(it);
  }
  return [...groups.values()];
}

export interface ScopeSummary {
  /** 实际会作用到的目标数（已选、可编辑、不在排除集合内）。 */
  total: number;
  local: number;
  team: number;
  /** 其中正在打开、执行时会被跳过的数量。 */
  open: number;
  /** 当前列表里没有编辑权限的环境（不能作为目标）。 */
  noEdit: PickItem[];
  /** 已选但不在当前列表里的 ID 数（其他项目或已删除），保存时原样保留。 */
  outside: number;
}

/** 汇总范围与排除项。`exclude` 是本次额外排除的 ID（例如带状态复制时的来源环境）。 */
export function scopeSummary(items: PickItem[], chosen: Set<string>, exclude: Set<string> = new Set()): ScopeSummary {
  const known = new Set(items.map((i) => i.id));
  let total = 0;
  let local = 0;
  let team = 0;
  let open = 0;
  for (const it of items) {
    if (!it.editable || !chosen.has(it.id) || exclude.has(it.id)) {
      continue;
    }
    total += 1;
    if (it.origin === "local") {
      local += 1;
    } else {
      team += 1;
    }
    if (it.running) {
      open += 1;
    }
  }
  let outside = 0;
  for (const id of chosen) {
    if (!known.has(id)) {
      outside += 1;
    }
  }
  return { total, local, team, open, noEdit: items.filter((i) => !i.editable), outside };
}

/** 实际要提交的目标：已选、可编辑、未排除。不在当前列表里的 ID 不提交（看不到的不动）。 */
export function effectiveTargets(items: PickItem[], chosen: Set<string>, exclude: Set<string> = new Set()): string[] {
  return items.filter((i) => i.editable && chosen.has(i.id) && !exclude.has(i.id)).map((i) => i.id);
}

/** 分组的勾选状态：全选 / 部分 / 无（只看可编辑项）。 */
export function groupState(g: PickGroup, chosen: Set<string>): "all" | "some" | "none" {
  const editable = g.items.filter((i) => i.editable);
  const n = editable.filter((i) => chosen.has(i.id)).length;
  if (n === 0) {
    return "none";
  }
  return n === editable.length ? "all" : "some";
}

/** 把一组 ID 加入或移出选择，返回新集合（不改原集合）。只动可编辑项。 */
export function toggleMany(chosen: Set<string>, items: PickItem[], on: boolean): Set<string> {
  const next = new Set(chosen);
  for (const it of items) {
    if (!it.editable) {
      continue;
    }
    if (on) {
      next.add(it.id);
    } else {
      next.delete(it.id);
    }
  }
  return next;
}

/** 名单缩写：前 `max` 个名字，其余以数量表示。 */
export function shortList(names: string[], max = 3): { shown: string[]; rest: number } {
  return { shown: names.slice(0, max), rest: Math.max(0, names.length - max) };
}

/** 编辑是否有未保存的修改：按结构比较（顺序敏感，书签顺序本身就是内容）。 */
export function isDirty<T>(saved: T, current: T): boolean {
  return JSON.stringify(saved) !== JSON.stringify(current);
}

/** 当前页面范围的描述：全部属于同一项目时给项目名，否则给项目数。 */
export function describeRange(items: { groupLabel: string; group: string }[]): { kind: "project"; name: string; n: number } | { kind: "all"; projects: number; n: number } {
  const groups = new Set(items.map((i) => i.group));
  if (groups.size === 1 && items.length > 0) {
    return { kind: "project", name: items[0].groupLabel, n: items.length };
  }
  return { kind: "all", projects: groups.size, n: items.length };
}
