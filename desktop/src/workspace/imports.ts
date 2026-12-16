// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 导入与批量创建的纯逻辑（docs/27 R5 A14，docs/27a §3「批量创建与导入」）。
 *
 *  - `analyzeCsv`：逐行检查，分成有效、错误、重复三类。错误行列出源行号、字段与原因；
 *    重复分为「与前面某行同名 / 同账号」和「与目标位置已有环境同名」。默认只导入有效行，
 *    跳过的行带原因写进结果。
 *  - `templateName` / `cloneName`：与 agent、桌面壳一致的命名规则，预览、重试与核对都用它。
 *  - `bulkOutcomes`：一次批量调用的返回映射到逐项结果；调用整体超时则全部「结果未知」。
 *  - `verdictsByName`：结果未知的项按名称在新出现的记录里核对。 */

import type { Field } from "../csv";
import type { ItemOutcome, ReconcileVerdict } from "./batches";

export interface RowIssue {
  /** 字段（文案键 csv.f.*），整行问题为 null。 */
  field: Field | null;
  /** 原因的文案键与参数。 */
  reason: string;
  vars?: Record<string, string | number>;
}

export interface CsvRowPlan {
  /** 源文件里的行号（含表头时从 2 开始）。 */
  row: number;
  /** 在数据行里的下标。 */
  index: number;
  /** 将要使用的名称（名称列、否则账号、否则「第 n 行」）。 */
  name: string;
  kind: "valid" | "invalid" | "duplicate";
  issues: RowIssue[];
}

export interface CsvContext {
  hasHeader: boolean;
  fields: (Field | null)[];
  /** 是否是账号行（有账号类列）。 */
  accounts: boolean;
  /** 目标位置已有环境的名称。 */
  existingNames: readonly string[];
  /** 已知机型 ID；null 表示不检查。 */
  personas: ReadonlySet<string> | null;
  /** 已知时区；null 表示不检查（WebView 不支持列举时）。 */
  timeZones: ReadonlySet<string> | null;
  /** 名称为空时的默认名（第 n 行）。 */
  unnamed: (row: number) => string;
}

const norm = (s: string) => s.trim().toLowerCase();

/** 启动页：http(s) 地址或裸域名。 */
function looksLikeUrl(s: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    try {
      new URL(s);
      return true;
    } catch {
      return false;
    }
  }
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/\S*)?$/i.test(s);
}

/** 多值单元格的拆分与 csv.splitMulti 一致。 */
function splitMulti(s: string): string[] {
  return s
    .split(/[;|\n]|,\s*/)
    .map((x) => x.trim())
    .filter(Boolean);
}

export function analyzeCsv(data: string[][], ctx: CsvContext): CsvRowPlan[] {
  const col = (f: Field) => ctx.fields.indexOf(f);
  const get = (row: string[], f: Field) => {
    const i = col(f);
    return i >= 0 ? (row[i] ?? "").trim() : "";
  };
  const existing = new Set(ctx.existingNames.map(norm));
  const seenNames = new Map<string, number>();
  const seenLogins = new Map<string, number>();
  return data.map((r, index) => {
    const row = index + (ctx.hasHeader ? 2 : 1);
    const name = get(r, "name") || get(r, "login") || ctx.unnamed(row);
    const issues: RowIssue[] = [];

    // 错误：值不合格，导入了也打不开或不是用户想要的。
    const persona = get(r, "persona");
    if (persona && ctx.personas && !ctx.personas.has(persona)) {
      issues.push({ field: "persona", reason: "imp.badPersona", vars: { value: persona } });
    }
    const tz = get(r, "timezone");
    if (tz && ctx.timeZones && !ctx.timeZones.has(tz)) {
      issues.push({ field: "timezone", reason: "imp.badTimezone", vars: { value: tz } });
    }
    const bad = splitMulti(get(r, "start_urls")).find((u) => !looksLikeUrl(u));
    if (bad) {
      issues.push({ field: "start_urls", reason: "imp.badUrl", vars: { value: bad } });
    }
    if (issues.length > 0) {
      return { row, index, name, kind: "invalid" as const, issues };
    }

    // 重复：同一文件里同名或同一账号；或与目标位置已有环境同名（只提示，不覆盖）。
    const key = norm(name);
    const login = norm(get(r, "login"));
    const dupName = seenNames.get(key);
    const dupLogin = login ? seenLogins.get(login) : undefined;
    if (!seenNames.has(key)) {
      seenNames.set(key, row);
    }
    if (login && !seenLogins.has(login)) {
      seenLogins.set(login, row);
    }
    if (ctx.accounts && dupLogin !== undefined) {
      return { row, index, name, kind: "duplicate" as const, issues: [{ field: "login", reason: "imp.dupLogin", vars: { row: dupLogin } }] };
    }
    if (dupName !== undefined) {
      return { row, index, name, kind: "duplicate" as const, issues: [{ field: "name", reason: "imp.dupRow", vars: { row: dupName } }] };
    }
    if (existing.has(key)) {
      return { row, index, name, kind: "duplicate" as const, issues: [{ field: "name", reason: "imp.dupExisting" }] };
    }
    return { row, index, name, kind: "valid" as const, issues: [] };
  });
}

/** 预览统计。 */
export function planCounts(plans: readonly CsvRowPlan[]): { valid: number; invalid: number; duplicate: number } {
  const c = { valid: 0, invalid: 0, duplicate: 0 };
  for (const p of plans) {
    c[p.kind] += 1;
  }
  return c;
}

/** 本次要导入的行：有效行，加上用户明确选择导入的重复行。 */
export function rowsToImport(plans: readonly CsvRowPlan[], includeDuplicates: boolean): CsvRowPlan[] {
  return plans.filter((p) => p.kind === "valid" || (includeDuplicates && p.kind === "duplicate"));
}

/** 与桌面壳 `naming` 和 agent `profiles.createMany` 相同的命名：含 {n} 就替换，
 *  否则在末尾加序号；空模式为 `Profile {n}`。 */
export function templateName(pattern: string, i: number): string {
  const p = pattern.trim();
  const full = p.includes("{n}") ? p : p ? `${p} {n}` : "Profile {n}";
  return full.split("{n}").join(String(i));
}

/** 与 agent `profiles.clone` 相同的命名：含 {n} 就替换；只复制一份时原样；否则加序号。 */
export function cloneName(pattern: string, sourceName: string, i: number, count: number): string {
  const p = pattern.trim();
  if (!p) {
    return count === 1 ? `${sourceName} copy` : `${sourceName} copy ${i}`;
  }
  if (p.includes("{n}")) {
    return p.split("{n}").join(String(i));
  }
  return count === 1 ? p : `${p} ${i}`;
}

/** 一次批量调用的返回映射到各项：`failed` 里列出的序号失败，其余完成。 */
export function bulkOutcomes(count: number, result: { failed?: { n: number; error: string }[] }): Map<number, ItemOutcome> {
  const failed = new Map((result.failed ?? []).map((f) => [f.n, f.error]));
  const out = new Map<number, ItemOutcome>();
  for (let i = 1; i <= count; i++) {
    const why = failed.get(i);
    out.set(i, why === undefined ? { ok: true } : { ok: false, error: why });
  }
  return out;
}

/** 按名称核对结果未知的项。
 *
 *  `before` 是开始前目标位置已有记录的 ID，`claimed` 是本批已经确认属于某一项的 ID（避免
 *  两项同名时被同一条记录认领两次）。找到的记为完成，没有找到的记为确认失败（可重试）。 */
export function verdictsByName(
  expected: ReadonlyMap<string, string>,
  list: readonly { id: string; name: string }[],
  before: ReadonlySet<string>,
  claimed: Set<string>,
  texts: { found: string; absent: string },
): Map<string, ReconcileVerdict> {
  const out = new Map<string, ReconcileVerdict>();
  for (const [key, name] of expected) {
    const hit = list.find((x) => x.name === name && !before.has(x.id) && !claimed.has(x.id));
    if (hit) {
      claimed.add(hit.id);
      out.set(key, { found: true, note: texts.found });
    } else {
      out.set(key, { found: false, error: texts.absent });
    }
  }
  return out;
}
