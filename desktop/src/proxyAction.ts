// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

export type ProxyExit = { ip?: string | null; country?: string | null; timezone?: string | null };

export type ProxyAction = {
  action: "check" | "rotate";
  status: "pending" | "ok" | "error";
  /** `null` means a successful rotation invalidated the old exit. */
  exit?: ProxyExit | null;
  ms?: number;
  checkerCountry?: string | null;
  checkerTimezone?: string | null;
  error?: string;
  errorCode?: string | null;
  /** The displayed exit predates a completed rotation and is being replaced. */
  afterRotation?: boolean;
};

export const proxyActionKey = (origin: "local" | "team", id: string) => `${origin}:${id}`;

/** An in-session observation takes precedence over the saved exit. */
export const proxyExit = (action: ProxyAction | undefined, saved: ProxyExit): ProxyExit | null =>
  action?.exit === undefined ? saved : action.exit;

/** 一次已保存节点检测的返回（与 api.ts `ProxyCheck` 的相关字段一致）。 */
export type CheckReply = {
  ok: boolean;
  ip?: string;
  country?: string;
  timezone?: string;
  ms?: number;
  checker_country?: string | null;
  checker_timezone?: string | null;
  error_code?: string | null;
};

/** 检测结束后的状态（docs/27b §1.4）。
 *
 *  成功：出口换成这次测得的值。失败且发生在轮换成功之后：旧出口已作废，新出口没有测到，
 *  保留 `afterRotation`，界面显示「出口待确认」，不把旧出口当成当前值。其他失败：保留原出口。
 *  `reply` 为 null 表示请求本身被拒绝（API 错误、超时）。 */
export function settleCheck(
  reply: CheckReply | null,
  opts: { rechecking: boolean; previousExit: ProxyExit | null | undefined; error?: string },
): ProxyAction {
  if (reply?.ok) {
    return {
      action: "check",
      status: "ok",
      exit: { ip: reply.ip, country: reply.country, timezone: reply.timezone },
      ms: reply.ms,
      checkerCountry: reply.checker_country,
      checkerTimezone: reply.checker_timezone,
    };
  }
  return {
    action: "check",
    status: "error",
    exit: opts.rechecking ? null : opts.previousExit,
    error: opts.error,
    errorCode: reply?.error_code ?? null,
    afterRotation: opts.rechecking || undefined,
  };
}
