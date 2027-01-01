// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import type { ExitPlace, LaunchResult, LaunchWarning } from "./api";
import type { Key } from "./i18n";

type T = (key: Key, vars?: Record<string, string | number>) => string;

/** 窗口顶部的一行说明；`forProfile` 是它说的那个环境，关闭后随之消失。 */
export interface Notice {
  text: string;
  forProfile: string | null;
  /** 仅启动提醒：逐个环境的原文，批量打开时累加。 */
  parts?: { id: string; text: string }[];
}

/** 批量打开时最多同时说几个环境：再多就是一堵没人读的墙。 */
const KEEP = 3;

/** 把一次启动的说明并入现有的那一行。
 *
 *  批量打开时每个环境各有自己的提醒，直接覆盖会只剩最后一个，而「出口变了」恰恰是
 *  针对某个账号的。同一环境重新打开时替换它自己的那条；别的来源的说明照旧被替换。 */
export function addLaunchNotice(prev: Notice | null, id: string, text: string | null): Notice | null {
  const others = (prev?.parts ?? []).filter((x) => x.id !== id);
  if (text === null) {
    // 这次没有要说的：去掉它上次的那条，其余不动。
    if (!prev?.parts || others.length === prev.parts.length) {
      return prev;
    }
    return joined(others);
  }
  return joined([...others, { id, text }].slice(-KEEP));
}

function joined(parts: { id: string; text: string }[]): Notice | null {
  if (parts.length === 0) {
    return null;
  }
  return { text: parts.map((x) => x.text).join("\n"), forProfile: parts[parts.length - 1].id, parts };
}

/** 列表刷新后，去掉已经关闭的环境的启动说明；其余说明原样保留。 */
export function dropClosed(n: Notice | null, isOpen: (id: string) => boolean): Notice | null {
  if (n === null || n.forProfile === null) {
    return n;
  }
  const parts = n.parts ?? [{ id: n.forProfile, text: n.text }];
  const kept = parts.filter((x) => isOpen(x.id));
  return kept.length === parts.length ? n : joined(kept);
}

/** 启动后要对人说的全部：出口提醒与权限限制，每条一行。都没有时返回 null。
 *  用换行而不是标点连接：18 种语言的句读各不相同。 */
export function launchText(name: string, res: LaunchResult, t: T): string | null {
  const list = (res.warnings ?? []).map((w) => warningText(w, t)).filter((x) => x !== null);
  const warned = list.length > 0 ? t("warn.launched", { name, list: list.join("\n") }) : null;
  return [warned, restrictionsText(res, t)].filter((x) => x !== null).join("\n") || null;
}

function warningText(w: LaunchWarning, t: T): string | null {
  switch (w.code) {
    case "exit_unresolved":
      return t("warn.exitUnresolved");
    case "exit_stale":
      return t("warn.exitStale", { place: placeText(w) });
    case "exit_changed":
      return t("warn.exitChanged", { from: placeText(w.previous), to: placeText(w.current) });
    case "timezone_mismatch":
      return t("warn.timezoneMismatch", { pinned: w.pinned ?? "?", exit: w.exit ?? "?" });
    default:
      // 新 agent 的新代码：旧界面没有对应文字，宁可不说也不显示原始代码。
      return null;
  }
}

function placeText(p: ExitPlace | undefined): string {
  return [p?.country, p?.timezone].filter(Boolean).join(" · ") || "?";
}

/** 启动后生效的限制，写成一句话（从 App 移出）。
 *
 *  Restrictions are the technical half of "an operator cannot take the data
 *  home", and they are applied silently. Saying which ones landed is the
 *  difference between a browser that behaves oddly and one whose limits were
 *  explained. Named in words, not in flags: the field names off the wire read
 *  as five things having gone wrong. 无限制时返回 null。 */
export function restrictionsText(res: LaunchResult, t: (key: Key, vars?: Record<string, string | number>) => string): string | null {
  const applied = Object.entries(res.restrictions ?? {})
    .filter(([, on]) => on)
    .map(([k]) => t(restrictionKey(k)))
    .filter(Boolean);
  return applied.length > 0 ? t("app.launchRestricted", { list: applied.join("; ") }) : null;
}

/** A restriction as a sentence, from the flag the server sends.
 *
 *  Spelled out rather than composed as `restrict.${k}`: the flags arrive as
 *  free text over the wire, and a key built from one would neither typecheck
 *  nor fail visibly — it would render the key, which is the thing this exists
 *  to stop. An unknown flag falls back to `restrict.other`, so a server that
 *  learns a new one says something true rather than something raw. */
function restrictionKey(
  flag: string,
): "restrict.autofillOnly" | "restrict.denyCdp" | "restrict.lockDataExport" | "restrict.lockDevtools" | "restrict.wipeOnExit" | "restrict.other" {
  switch (flag) {
    case "autofill_only":
      return "restrict.autofillOnly";
    case "deny_cdp":
      return "restrict.denyCdp";
    case "lock_data_export":
      return "restrict.lockDataExport";
    case "lock_devtools":
      return "restrict.lockDevtools";
    case "wipe_on_exit":
      return "restrict.wipeOnExit";
    default:
      return "restrict.other";
  }
}
