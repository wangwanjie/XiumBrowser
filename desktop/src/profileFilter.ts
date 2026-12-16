// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import type { Profile } from "./api";
import { isOpenHere, type ActionContext } from "./profileActions";

/** 工具栏的搜索与筛选条件。tag / stage 的 "\u0000none" 表示「无标签 / 无阶段」。 */
export interface ProfileFilter {
  query: string;
  tag: string;
  stage: string;
  /** 只看本机使用中的环境。 */
  openOnly: boolean;
}

/** 筛选后的完整有序结果集（从 App.tsx 移出，docs/27 R1）。
 *
 *  选择、表头复选框和批量目标都以它为「可见」，包含虚拟列表尚未渲染的行。
 *  「已打开」与行上的「本机使用中」同一判定：团队环境的本机锁也算在内。 */
export function filterProfiles(profiles: Profile[], f: ProfileFilter, ctx: ActionContext): Profile[] {
  return matching(profiles, f.query)
    .filter((p) => f.tag === "" || (f.tag === "\u0000none" ? p.tags.length === 0 : p.tags.includes(f.tag)))
    .filter((p) => f.stage === "" || (f.stage === "\u0000none" ? !p.status : (p.status ?? "").trim().toLowerCase() === f.stage))
    .filter((p) => !f.openOnly || isOpenHere(p, ctx));
}

/** 名称、persona、代理和标签里的子串搜索，不区分大小写。 */
function matching(profiles: Profile[], query: string): Profile[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return profiles;
  }
  return profiles.filter((p) =>
    [p.name, p.persona_id, p.proxy?.display ?? "", ...p.tags]
      .join(" ")
      .toLowerCase()
      .includes(q),
  );
}
