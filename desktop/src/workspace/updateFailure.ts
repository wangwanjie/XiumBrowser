// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 应用更新失败的分类（docs/27 R7 A18）：只决定怎么说明与能否直接重试。
 *
 *  签名校验仍由 Shell（src-tauri/update.rs，minisign + 发布公钥）完成，这里不参与判断是否安装。
 *  按失败前最后看到的阶段与错误文字分成：下载中断、签名未通过、安装未完成、其他。 */

export type UpdateFailure = "download" | "signature" | "install" | "other";

/** `lastStage` 是失败前轮询到的最后阶段（checking / downloading / stopping / installing）。 */
export function classifyUpdateFailure(lastStage: string | null, message: string): UpdateFailure {
  const m = message.toLowerCase();
  // 签名相关的词优先：下载阶段内的校验失败也要说成「签名未通过」，不能当作网络问题让人反复重试。
  if (/signature|minisign|verif|public key|pubkey|签名/.test(m)) {
    return "signature";
  }
  if (lastStage === "installing" || lastStage === "stopping") {
    return "install";
  }
  if (lastStage === "downloading" || /timed? ?out|connection|network|error sending request|dns|reset|eof|unreachable/.test(m)) {
    return "download";
  }
  return "other";
}

/** 下载中断与安装未完成可以直接重试；签名未通过不鼓励重试同一个包，引导去发布页核对。 */
export function retryable(kind: UpdateFailure): boolean {
  return kind !== "signature";
}
