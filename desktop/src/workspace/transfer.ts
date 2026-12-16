// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 跨来源转移（本机 ↔ 团队）的逐项执行与结果说明（docs/27 R7 A16，docs/27a「转移与共享」）。
 *
 *  两个方向各由两步组成，第二步可能单独失败：
 *  - 移到团队：上传副本（upload_profile）→ 删除本机原件（进本机回收站）；
 *  - 移回本机：取回（take_profile，本机得到副本）→ 服务器把团队原件移入团队回收站（left_team）。
 *  第二步失败时两边都有一份，必须如实说「两边都在」，不能算作「已移动」，也不能算作「失败」。
 *  首个第一步失败即停止（服务器不可达时继续只会制造更多同样的错误），其余记为「未尝试」。 */

export type TransferDirection = "toTeam" | "toLocal";

export type ItemResult = "moved" | "both" | "failed" | "notTried";

export interface TransferItem {
  id: string;
  name: string;
  result: ItemResult;
  /** 失败或「两边都在」的原因（已经是给人看的文字）。 */
  reason?: string;
  /** 移到团队时代理是否随之进入团队代理列表。 */
  proxyMoved?: boolean;
}

/** 单项的两步执行结果，由调用方按方向调用对应接口后填写。 */
export interface StepOutcome {
  /** 第一步（副本已在目标端）是否成功。 */
  copied: boolean;
  /** 第二步（源端原件进回收站）是否成功；第一步失败时无意义。 */
  sourceRemoved: boolean;
  reason?: string;
  proxyMoved?: boolean;
}

/** 逐项串行执行；第一步失败即停止，其余记为未尝试。`step` 自己捕获第二步的错误并写入结果。 */
export async function runTransfer(
  rows: { id: string; name: string }[],
  step: (row: { id: string; name: string }) => Promise<StepOutcome>,
  onProgress?: (items: TransferItem[]) => void,
  /** 把第一步抛出的错误转成给人看的文字（界面传入 i18n 的 say）。 */
  explain: (e: unknown) => string = (e) => (e instanceof Error ? e.message : String((e as { message?: unknown })?.message ?? e)),
): Promise<TransferItem[]> {
  const items: TransferItem[] = rows.map((r) => ({ id: r.id, name: r.name, result: "notTried" as ItemResult }));
  for (let i = 0; i < rows.length; i++) {
    let out: StepOutcome;
    try {
      out = await step(rows[i]);
    } catch (e) {
      out = { copied: false, sourceRemoved: false, reason: explain(e) };
    }
    if (!out.copied) {
      items[i] = { ...items[i], result: "failed", reason: out.reason };
      onProgress?.([...items]);
      break;
    }
    items[i] = {
      ...items[i],
      result: out.sourceRemoved ? "moved" : "both",
      reason: out.sourceRemoved ? undefined : out.reason,
      proxyMoved: out.proxyMoved,
    };
    onProgress?.([...items]);
  }
  return items;
}

export interface TransferSummary {
  total: number;
  moved: number;
  both: number;
  failed: number;
  notTried: number;
  proxyMoved: boolean;
  /** 全部移动成功为 ok；有任何一项不是 moved 为 partial；一项都没到目标端为 failed。 */
  tone: "ok" | "partial" | "failed";
}

/** 计数恒等：moved + both + failed + notTried === total。 */
export function summarizeTransfer(items: TransferItem[]): TransferSummary {
  const count = (r: ItemResult) => items.filter((i) => i.result === r).length;
  const moved = count("moved");
  const both = count("both");
  const failed = count("failed");
  const notTried = count("notTried");
  const tone = moved === items.length ? "ok" : moved + both === 0 ? "failed" : "partial";
  return { total: items.length, moved, both, failed, notTried, proxyMoved: items.some((i) => i.proxyMoved), tone };
}

type T = (key: string, vars?: Record<string, string | number>) => string;

/** 按实际返回写结果说明，每类一行；只写出现的类别。`where` 是目标项目名（移回本机且不进文件夹时为空）。 */
export function describeTransfer(dir: TransferDirection, items: TransferItem[], where: string, t: T): string[] {
  const s = summarizeTransfer(items);
  const lines: string[] = [];
  const names = (r: ItemResult) =>
    items
      .filter((i) => i.result === r)
      .map((i) => (i.reason ? t("xfer.itemWhy", { name: i.name, why: i.reason }) : i.name))
      .join(t("xfer.sep"));
  if (s.moved > 0) {
    lines.push(dir === "toTeam" ? t("xfer.movedToTeam", { n: s.moved, project: where }) : t("xfer.movedToLocal", { n: s.moved }));
    if (dir === "toTeam" && s.proxyMoved) {
      lines.push(t("xfer.proxyWent"));
    }
  }
  if (s.both > 0) {
    lines.push(t(dir === "toTeam" ? "xfer.bothToTeam" : "xfer.bothToLocal", { n: s.both, names: names("both") }));
  }
  if (s.failed > 0) {
    lines.push(t(dir === "toTeam" ? "xfer.failedToTeam" : "xfer.failedToLocal", { n: s.failed, names: names("failed") }));
  }
  if (s.notTried > 0) {
    lines.push(t("xfer.notTried", { n: s.notTried }));
  }
  return lines;
}
