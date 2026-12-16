// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 首次使用与团队登录的纯逻辑（docs/27 R7 A15）。
 *
 *  界面只做展示与引导：密钥交接、恢复流程、二次验证仍由 Shell 与服务器裁决，
 *  这里只决定「失败后哪些输入保留、哪些秘密清掉」「当前在第几步」「等待到何时」。 */

/** 一次失败属于哪一类，决定重试时保留哪些输入。 */
export type FailureKind = "credentials" | "code" | "network" | "policy" | "other";

export interface FailureVerdict {
  kind: FailureKind;
  /** 是否清掉本步的秘密输入（密码、验证码、恢复密钥）。
   *  被服务器明确拒绝的秘密不再留在内存里；网络类失败保留，方便直接重试。 */
  clearSecret: boolean;
}

/** 按错误形状分类。`stage` 说明这一步提交的秘密是什么。
 *
 *  - 401：凭据或验证码被拒绝，清掉秘密，保留邮箱、服务器地址等非敏感输入；
 *  - status 0 或 5xx：请求没到或服务器故障，什么都不清，重试即可；
 *  - 403 / 已知策略代码（IP 名单、旧组织密钥）：不是输错，秘密保留但提示原因；
 *  - 其余：按服务器原话显示，秘密清掉（保守）。 */
export function classifyAuthFailure(err: unknown, stage: "password" | "code" | "key"): FailureVerdict {
  const e = err as { status?: unknown; code?: unknown } | null;
  const status = typeof e?.status === "number" ? e.status : 0;
  const code = typeof e?.code === "string" ? e.code : null;
  if (code === "err.ipNotAllowed" || code === "err.staleOrgKey" || status === 403) {
    return { kind: "policy", clearSecret: false };
  }
  if (status === 401) {
    return { kind: stage === "password" ? "credentials" : "code", clearSecret: true };
  }
  if (status === 0 || status >= 500) {
    return { kind: "network", clearSecret: false };
  }
  return { kind: "other", clearSecret: true };
}

export type StepState = "done" | "current" | "todo";

export interface FlowStep {
  id: string;
  state: StepState;
}

/** 把有序步骤与当前步骤编成「已完成 / 当前 / 未开始」。当前步不在列表里时全部视为完成。 */
export function stepStates(order: string[], current: string): FlowStep[] {
  const at = order.indexOf(current);
  return order.map((id, i) => {
    if (at < 0 || i < at) {
      return { id, state: "done" as StepState };
    }
    if (i === at) {
      return { id, state: "current" as StepState };
    }
    return { id, state: "todo" as StepState };
  });
}

/** 受邀加入的步骤：有邮箱核对时多一步「邮件验证码」。 */
export function enrolSteps(emailCheck: boolean): string[] {
  return emailCheck ? ["invite", "letter", "setPassword"] : ["invite", "setPassword"];
}

/** 找回密码的步骤：第二步按服务器选择的方式命名（验证码 / 邮件 / 等待）。 */
export function recoverySteps(factor: "totp" | "email" | "wait" | null): string[] {
  return ["recoveryKey", factor === "wait" ? "wait" : "verify", "newPassword", "done"];
}

export interface WaitClock {
  /** 本地绝对时间，带时区缩写（如 GMT+8）。 */
  absolute: string;
  /** 本机时区名（如 Asia/Shanghai），读不到时为空。 */
  zone: string;
  /** 剩余毫秒，已到时为 0。 */
  remainingMs: number;
  done: boolean;
}

/** 等待到 `readyAt` 的时钟：绝对时间按本地时区与语言格式化，剩余时间不为负。 */
export function waitClock(readyAt: string | null | undefined, now: number, locale?: string): WaitClock | null {
  if (!readyAt) {
    return null;
  }
  const at = Date.parse(readyAt);
  if (Number.isNaN(at)) {
    return null;
  }
  let absolute: string;
  try {
    // dateStyle / timeStyle 不能与 timeZoneName 同用（会抛 TypeError），这里逐项写出字段。
    absolute = new Date(at).toLocaleString(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "short",
    });
  } catch {
    absolute = new Date(at).toISOString();
  }
  let zone = "";
  try {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
    zone = "";
  }
  const remainingMs = Math.max(0, at - now);
  return { absolute, zone, remainingMs, done: remainingMs === 0 };
}

/** 剩余时间拆成小时与分钟（向上取整到分钟，避免还差几秒时显示 0 分）。 */
export function splitRemaining(ms: number): { h: number; m: number } {
  const minutes = Math.ceil(Math.max(0, ms) / 60_000);
  return { h: Math.floor(minutes / 60), m: minutes % 60 };
}
