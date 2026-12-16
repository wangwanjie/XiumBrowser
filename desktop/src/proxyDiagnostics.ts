// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 代理检测与诊断的纯逻辑（docs/27b §1）。界面组件只负责状态和渲染。 */

import type { Diagnosis } from "./api";
import { redactText, safeName, summaryFromUrl, summaryText, type AddressSummary } from "./redact";

/** 与 useI18n 的 t 兼容的翻译函数；键用字符串，便于在测试里替换。 */
export type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** 诊断标题的来源：已保存节点显示别名，草稿只显示「当前草稿」。 */
export type HeadingSource =
  | { kind: "saved"; name: string; summary: AddressSummary | null }
  | { kind: "draft"; summary: AddressSummary | null };

export type DiagnosisHeading = { title: string; subtitle: string };

/** 已保存节点的摘要：协议 + 服务器给的 `display`（团队无揭示权限时已打码）。 */
export function savedSummary(kind: string, display: string): AddressSummary | null {
  return summaryFromUrl(`${kind}://${display}`);
}

/** 诊断窗口的标题与副标题。
 *
 *  标题不再取 URL：已保存节点用别名，草稿固定为「网络诊断 · 当前草稿」；副标题只有
 *  协议与地址摘要，解析失败回退到「代理配置」。所有文字仍经 `redactText`。 */
export function diagnosisHeading(t: Translate, src: HeadingSource, secrets: readonly string[] = []): DiagnosisHeading {
  const subtitle = src.summary ? redactText(summaryText(src.summary), secrets) : t("net.configFallback");
  if (src.kind === "draft") {
    return { title: t("net.titleDraft"), subtitle };
  }
  const name = safeName(src.name, secrets) || t("net.configFallback");
  return { title: t("net.title", { name }), subtitle };
}

/** 「复制摘要」的文本：标题、出口、逐步结果与提示。每一行都经过脱敏。 */
export function reportText(
  t: Translate,
  heading: DiagnosisHeading,
  report: Diagnosis,
  secrets: readonly string[] = [],
): string {
  const lines: string[] = [heading.title, heading.subtitle, ""];
  if (report.ok) {
    const e = report.exit;
    lines.push(`${t("net.ip")}: ${e.ip ?? "?"}`);
    lines.push(`${t("net.where")}: ${[e.country, e.region, e.city].filter(Boolean).join(" / ") || "?"}`);
    lines.push(`${t("net.network")}: ${e.org ?? "?"}`);
    lines.push(`${t("net.timezone")}: ${e.timezone ?? "?"}`);
    lines.push("");
  }
  for (const s of report.steps) {
    const ms = s.ms === null || s.ms === undefined ? "" : ` · ${s.ms} ms`;
    const code = s.code ? ` [${s.code}]` : "";
    lines.push(`${s.ok ? "✓" : "✕"} ${t(`net.step.${s.step}`)}${code}: ${s.detail}${ms}`);
  }
  for (const n of report.notes) {
    lines.push(`· [${n.code}] ${n.detail}`);
  }
  return lines.map((l) => redactText(l, secrets)).join("\n");
}

/** 诊断返回里所有会显示的文字都先脱敏，再交给界面（步骤详情、提示、出口信息）。 */
export function redactDiagnosis(report: Diagnosis, secrets: readonly string[] = []): Diagnosis {
  const r = (s: string | null) => (s === null ? null : redactText(s, secrets));
  return {
    ok: report.ok,
    steps: report.steps.map((s) => ({ ...s, detail: redactText(s.detail, secrets) })),
    exit: {
      ip: r(report.exit.ip),
      country: r(report.exit.country),
      region: r(report.exit.region),
      city: r(report.exit.city),
      timezone: r(report.exit.timezone),
      org: r(report.exit.org),
    },
    notes: report.notes.map((n) => ({ ...n, detail: redactText(n.detail, secrets) })),
  };
}
