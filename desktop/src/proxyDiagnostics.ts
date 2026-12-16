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

// ---------------------------------------------------------------------------
// 检测目标、草稿代次与迟到结果（docs/27b §1.2–1.4）
// ---------------------------------------------------------------------------

/** 检测 / 诊断请求的目标，与 commands.rs `ProxyTarget` 对应，两种意图互斥。
 *
 *  - `saved`：已保存节点，按来源和 ID 读取已保存的配置与凭据；
 *  - `draft`：表单里的当前草稿，结果只留在编辑器。团队草稿地址未变而凭据栏留空时，
 *    用 `keep_credentials_of` 借用已保存凭据，后端会再核对地址。 */
export type ProxyTarget =
  | { intent: "saved"; origin: "local" | "team" | "shared"; id: string }
  | { intent: "draft"; origin: "local" | "team" | "shared"; url: string; keep_credentials_of?: string | null };

/** 与后端同样的校验；不合规时返回错误码（即 i18n 键），合规返回 null。 */
export function validateTarget(target: ProxyTarget): string | null {
  const raw = target as Record<string, unknown>;
  const text = (k: string) => (typeof raw[k] === "string" ? (raw[k] as string).trim() : "");
  if (target.origin === "shared") {
    return "err.proxySharedCheck";
  }
  if (target.origin !== "local" && target.origin !== "team") {
    return "err.proxyTargetInvalid";
  }
  if (target.intent === "saved") {
    return text("id") && !text("url") && !text("keep_credentials_of") ? null : "err.proxyTargetInvalid";
  }
  if (target.intent === "draft") {
    if (text("id") || !text("url")) {
      return "err.proxyTargetInvalid";
    }
    if (text("keep_credentials_of")) {
      // 借用已保存凭据：只限团队节点，草稿 URL 自己不能再带认证段。
      const s = summaryFromUrl(text("url"));
      if (target.origin !== "team" || !s || /:\/\/[^/]*@/.test(text("url"))) {
        return "err.proxyTargetInvalid";
      }
    }
    return null;
  }
  return "err.proxyTargetInvalid";
}

/** 草稿代次：指纹（协议、地址、端口、认证、节点内容、检测服务、来源、模式）每变一次
 *  就加一，单调递增，回到旧值也不会复用旧代次。 */
export type RevisionState = { fp: string; n: number };

export function nextRevision(prev: RevisionState, fp: string): RevisionState {
  return prev.fp === fp ? prev : { fp, n: prev.n + 1 };
}

/** 指纹只在内存里比较，不显示、不记录。 */
export function draftFingerprint(parts: readonly unknown[]): string {
  return JSON.stringify(parts);
}

/** 发起时冻结的请求凭证：序号区分先后，代次说明它测的是哪一版草稿。 */
export type Ticket = { seq: number; revision: number };

/** 请求闸门：只接受最近一次发起、且草稿仍是那一版时返回的结果，其余一律丢弃。 */
export function createRequestGate() {
  let latest = 0;
  return {
    begin(revision: number): Ticket {
      latest += 1;
      return { seq: latest, revision };
    },
    isLatest(ticket: Ticket): boolean {
      return ticket.seq === latest;
    },
    accepts(ticket: Ticket, currentRevision: number): boolean {
      return ticket.seq === latest && ticket.revision === currentRevision;
    },
  };
}

/** 检测结果连同它的归属：意图、代次、完成时间。 */
export type CheckEntry<R> = { result: R; revision: number; intent: "saved" | "draft"; at: number };

/** 只有代次仍吻合的结果才能显示、参与预览和保存。 */
export function currentEntry<R>(entry: CheckEntry<R> | null, revision: number): CheckEntry<R> | null {
  return entry && entry.revision === revision ? entry : null;
}

/** 结果说明测的是谁、何时测的，例如「当前草稿 · 14:20:05」。 */
export function resultLabel(t: Translate, entry: { intent: "saved" | "draft"; at: number }): string {
  const time = new Date(entry.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return t(entry.intent === "saved" ? "px.resultSaved" : "px.resultDraft", { time });
}

/** 表单当前的草稿。`secret` 为口令栏、WireGuard 配置或 Mihomo 节点，空串表示「沿用已保存」。 */
export type DraftInput = {
  origin: "local" | "team";
  kind: string;
  host: string;
  port: string;
  user: string;
  secret: string;
  checker: string;
  /** 用表单字段拼出的完整 URL（可能带凭据），只作为请求参数。 */
  url: string;
};

/** 正在编辑的已保存节点。团队节点 `sealed`：凭据从不下发到表单。 */
export type SavedRef = {
  origin: "local" | "team";
  id: string;
  kind: string;
  host: string;
  port: number;
  username: string | null;
  secret: string | null;
  checker: string | null;
  sealed: boolean;
};

export type CheckPlan =
  | { intent: "saved"; target: ProxyTarget }
  | { intent: "draft"; target: ProxyTarget; keepsSaved: boolean }
  | { intent: "blocked"; reason: "incomplete" | "addressChanged" | "needsBoth" };

/** 这次点击要测什么。
 *
 *  草稿与已保存节点完全一致时测已保存节点（可更新它的最近结果），否则测草稿。团队节点
 *  的凭据栏留空表示沿用已保存凭据：地址没变可以借用（后端再核对一次），地址变了就拒绝，
 *  只能输入新凭据，或先保存修改走经授权的变更流程。 */
export function planCheck(draft: DraftInput, saved: SavedRef | null): CheckPlan {
  const host = draft.host.trim();
  const port = Number(draft.port);
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    return { intent: "blocked", reason: "incomplete" };
  }
  const asDraft = (): CheckPlan => ({ intent: "draft", target: { intent: "draft", origin: draft.origin, url: draft.url }, keepsSaved: false });
  if (!saved) {
    return asDraft();
  }
  const sameAddress = draft.kind === saved.kind && host.toLowerCase() === saved.host.toLowerCase() && port === saved.port;
  const sameChecker = draft.checker.trim() === (saved.checker ?? "").trim();
  const configInSecret = draft.kind === "wireguard" || draft.kind === "mihomo";
  if (saved.sealed) {
    const blank = draft.user === "" && draft.secret === "";
    if (blank) {
      if (!sameAddress) {
        return { intent: "blocked", reason: "addressChanged" };
      }
      if (sameChecker) {
        return { intent: "saved", target: { intent: "saved", origin: saved.origin, id: saved.id } };
      }
      // 只改了检测服务：借用已保存凭据测草稿，URL 只有协议、主机、端口。
      return {
        intent: "draft",
        target: { intent: "draft", origin: saved.origin, url: `${draft.kind}://${host}:${port}`, keep_credentials_of: saved.id },
        keepsSaved: true,
      };
    }
    if (!configInSecret && (draft.user === "" || draft.secret === "")) {
      // 只填了一半：另一半得从已保存凭据补，等于把旧凭据带到草稿里，不允许。
      return { intent: "blocked", reason: "needsBoth" };
    }
    return asDraft();
  }
  const sameCredentials = draft.user === (saved.username ?? "") && draft.secret === (saved.secret ?? "");
  if (sameAddress && sameCredentials && sameChecker) {
    return { intent: "saved", target: { intent: "saved", origin: saved.origin, id: saved.id } };
  }
  return asDraft();
}

/** 被阻止时给用户的说明键。 */
export function blockedReasonKey(reason: "incomplete" | "addressChanged" | "needsBoth"): string | null {
  if (reason === "addressChanged") {
    return "err.proxyDraftAddressChanged";
  }
  if (reason === "needsBoth") {
    return "px.checkNeedsBoth";
  }
  return null;
}

/** 环境行上的「网络」诊断：目标是该行代理的已保存节点，来源取环境自己的来源。
 *  共享环境的来源原样传下去，由校验给出「暂不支持」的明确状态。 */
export function profileDiagnosis(
  origin: "local" | "team" | "shared",
  proxy: { id: string; name: string; kind: string; display: string },
): { target: ProxyTarget; label: HeadingSource } {
  return {
    target: { intent: "saved", origin, id: proxy.id },
    label: { kind: "saved", name: proxy.name, summary: savedSummary(proxy.kind, proxy.display) },
  };
}
