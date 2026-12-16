// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import type { LaunchResult } from "./api";
import type { Key } from "./i18n";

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
