// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 环境表的列预算（docs/27a §1「按表格容器宽度排列列」）。
 *
 *  输入是表格容器的实际可用宽度（CSS px，已随缩放变化），而不是窗口宽度：
 *  导航折叠、检查器并排都会改变它。表头与表体共用这份定义（`<colgroup>` +
 *  `table-layout: fixed`），名称列取弹性剩余宽度，其余列固定。
 *
 *  | 表格可用宽 | 默认列                                                   |
 *  | ≥1000     | 选择 40，名称 ≥220，项目 128，网络 184，状态 148，上次打开 116，操作 112 |
 *  | 760–999   | 选择 36，名称 ≥200，网络 172，状态 140，操作 112；项目并入名称第二行；剩余 ≥116 时加回上次打开 |
 *  | 580–759   | 选择 36，名称 ≥164，网络 144，状态 120，操作 104；省略标签行 |
 *  | <580      | 选择 32，环境摘要弹性，主动作与更多 96 |
 *
 *  操作列宽度依据当前语言最长主动作文字预留（`actionsWidth`），但不低于表中的值；
 *  若因此放不下，退到下一档，保证默认列无横向滚动、主动作始终可见。 */

export type ColumnId = "select" | "name" | "project" | "network" | "status" | "lastOpened" | "actions";
export type Tier = "wide" | "medium" | "narrow" | "compact";

export interface Column {
  id: ColumnId;
  /** 固定宽度；名称列为 null，表示取剩余宽度。 */
  width: number | null;
  /** 名称列的最小宽度；固定列与 width 相同。 */
  min: number;
}

export interface ColumnPlan {
  tier: Tier;
  columns: Column[];
  /** 项目不单列时并入名称第二行。 */
  projectInName: boolean;
  /** 名称第二行显示标签（最多两枚 + `+N`）。 */
  showTags: boolean;
  /** 名称第二行显示来源与使用状态（最窄一档，状态列已省略）。 */
  summaryLine: boolean;
  /** 全部列的最小总宽，≤ 可用宽时无横向滚动。 */
  minTotal: number;
}

export interface PlanOptions {
  selectable: boolean;
  /** 列表跨项目时显示项目信息；项目内省略。 */
  showProject: boolean;
  /** 当前语言最长主动作需要的操作列宽（含「更多」与内边距）。 */
  actionsWidth?: number;
}

const TIERS: Tier[] = ["wide", "medium", "narrow", "compact"];

export function tierFor(width: number): Tier {
  if (width >= 1000) {
    return "wide";
  }
  if (width >= 760) {
    return "medium";
  }
  if (width >= 580) {
    return "narrow";
  }
  return "compact";
}

function build(tier: Tier, width: number, opts: PlanOptions): ColumnPlan {
  const extra = opts.actionsWidth ?? 0;
  const cols: Column[] = [];
  const fixed = (id: ColumnId, w: number) => cols.push({ id, width: w, min: w });
  const flex = (min: number) => cols.push({ id: "name", width: null, min });
  let projectInName = false;
  let showTags = true;
  let summaryLine = false;

  if (tier === "wide") {
    if (opts.selectable) {
      fixed("select", 40);
    }
    flex(220);
    if (opts.showProject) {
      fixed("project", 128);
    }
    fixed("network", 184);
    fixed("status", 148);
    fixed("lastOpened", 116);
    fixed("actions", Math.max(112, extra));
  } else if (tier === "medium") {
    if (opts.selectable) {
      fixed("select", 36);
    }
    flex(200);
    fixed("network", 172);
    fixed("status", 140);
    fixed("actions", Math.max(112, extra));
    projectInName = opts.showProject;
    // 剩余宽度 ≥116 时加回上次打开（插在操作列之前）。
    const used = cols.reduce((n, c) => n + c.min, 0);
    if (width - used >= 116) {
      cols.splice(cols.length - 1, 0, { id: "lastOpened", width: 116, min: 116 });
    }
  } else if (tier === "narrow") {
    if (opts.selectable) {
      fixed("select", 36);
    }
    flex(164);
    fixed("network", 144);
    fixed("status", 120);
    fixed("actions", Math.max(104, extra));
    projectInName = opts.showProject;
    showTags = false;
  } else {
    if (opts.selectable) {
      fixed("select", 32);
    }
    flex(120);
    fixed("actions", Math.max(96, extra));
    projectInName = opts.showProject;
    showTags = false;
    summaryLine = true;
  }
  return { tier, columns: cols, projectInName, showTags, summaryLine, minTotal: cols.reduce((n, c) => n + c.min, 0) };
}

/** 按容器宽度选档；放不下（例如长译文让操作列变宽）时逐档退让，最后一档总能给出结果。 */
export function planColumns(width: number, opts: PlanOptions): ColumnPlan {
  const start = TIERS.indexOf(tierFor(width));
  for (let i = start; i < TIERS.length; i++) {
    const plan = build(TIERS[i], width, opts);
    if (plan.minTotal <= width || i === TIERS.length - 1) {
      return plan;
    }
  }
  return build("compact", width, opts);
}

/** 主动作需要的操作列宽：最长文字 + 按钮内边距与边框 + 间距 + 「更多」按钮 + 单元格内边距。 */
export function actionsWidthFor(longestLabel: number): number {
  const button = Math.ceil(longestLabel) + 2 * 10 + 2;
  return button + 4 + 28 + 2 * 8;
}
