// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import type { Profile } from "./api";
import type { Command } from "./components/CommandPalette";
import { profileKey, profileState, reasonText, type ActionContext, type Translate } from "./profileActions";

/** 命令面板里每个环境的一条命令（docs/27 R1）。
 *
 *  与行按钮同一判定：本机使用中给「关闭」，可打开给「打开」；其他状态
 *  （他人使用、缺权限、需要修复、正在处理）列出原因，执行时只在错误栏说明，
 *  不发送请求。接管必须在行上逐个确认，这里不提供。 */
export function profileCommands(
  profiles: Profile[],
  ctx: ActionContext,
  t: Translate,
  run: { open: (p: Profile) => void; stop: (p: Profile) => void; explain: (text: string) => void },
): Command[] {
  return profiles.map((p) => {
    const state = profileState(p, ctx);
    const why = reasonText(t, p, state);
    const verb = state.primary === "close" ? t("cmd.closeProfile") : t("cmd.openProfile");
    const actionable = state.primary === "close" || state.primary === "open";
    return {
      id: `run:${profileKey(p)}`,
      label: `${verb} ${p.name}`,
      hint: actionable ? p.proxy?.display : (why ?? undefined),
      run: () => {
        if (state.primary === "close") {
          run.stop(p);
        } else if (state.primary === "open") {
          run.open(p);
        } else {
          run.explain(`${p.name}: ${why ?? t(state.pending === "stop" ? "row.closing" : "row.opening")}`);
        }
      },
    };
  });
}
