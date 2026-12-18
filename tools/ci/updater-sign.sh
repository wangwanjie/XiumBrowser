#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# 用更新私钥（minisign，`tauri signer sign`）给文件生成同目录的 <文件>.sig。
# 客户端在线更新与 Agent 下载内核都只认这把密钥签过的文件。
#
# 用法：updater-sign.sh <文件>...
# 环境：TAURI_SIGNING_PRIVATE_KEY（私钥文件内容）、TAURI_SIGNING_PRIVATE_KEY_PASSWORD
# 没有私钥时不生成 .sig、返回 0，并在 summary 里写明（调用方决定是否允许发布）。
set -euo pipefail

if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
  echo "!! 没有 TAURI_SIGNING_PRIVATE_KEY：不生成 .sig"
  printf '> [!WARNING]\n> 没有配置 `TAURI_SIGNING_PRIVATE_KEY`，%s 没有 .sig，客户端在线更新和 Agent 都不会接受它。\n' "$*" \
    >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
  exit 0
fi

# @tauri-apps/cli 与 desktop/package.json 同一大版本；npx 会缓存，多次调用只下载一次
cli="@tauri-apps/cli@^2.12.4"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"
for file in "$@"; do
  [ -f "${file}" ] || { echo "!! 没有 ${file}" >&2; exit 1; }
  rm -f "${file}.sig"
  npx --yes "${cli}" signer sign "${file}" >/dev/null
  [ -s "${file}.sig" ] || { echo "!! 没有生成 ${file}.sig" >&2; exit 1; }
  echo "==> 已签名 $(basename "${file}").sig"
done
