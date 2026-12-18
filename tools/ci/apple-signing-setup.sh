#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# 在 macOS runner 上按 GitHub Secrets 准备签名与公证环境，结果写进 GITHUB_ENV：
#   XIUM_SIGNED=1/0            是否导入了 Developer ID 证书
#   XIUM_NOTARIZE=1/0          是否具备公证凭据
#   APPLE_SIGNING_IDENTITY     证书名（签名时 Tauri、sidecar.mjs、sign-*.sh 都读它）
#   XIUMBROWSER_NOTARY_*       sign-core.sh / sign-shell.sh 认的公证参数
#
# 读的 secrets（以环境变量传入）：
#   APPLE_CERTIFICATE（p12 的 base64）、APPLE_CERTIFICATE_PASSWORD、APPLE_SIGNING_IDENTITY、APPLE_TEAM_ID
#   公证二选一：APPLE_API_KEY（.p8 内容）+ APPLE_API_KEY_ID + APPLE_API_ISSUER，
#             或 APPLE_ID + APPLE_PASSWORD（App 专用密码）
#
# 缺证书时不报错：写 XIUM_SIGNED=0，由调用方走 ad-hoc 签名并在 summary 里提示。
set -euo pipefail

env_out() {
  printf '%s=%s\n' "$1" "$2" >> "${GITHUB_ENV:-/dev/null}"
}

summary() {
  printf '%s\n' "$*" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
}

team="${APPLE_TEAM_ID:-X6B6C6U6QV}"
env_out XIUM_TEAM_ID "${team}"

if [ -z "${APPLE_CERTIFICATE:-}" ]; then
  echo "!! 没有 APPLE_CERTIFICATE：本次只做 ad-hoc 签名，产物不能直接分发（Gatekeeper 会拒绝）"
  env_out XIUM_SIGNED 0
  env_out XIUM_NOTARIZE 0
  # 证书不在时 identity 也不能留着，否则 Tauri / sidecar.mjs 会去钥匙串里找一个不存在的证书
  env_out APPLE_SIGNING_IDENTITY ""
  summary "> [!WARNING]"
  summary "> $(uname -m) 没有配置 \`APPLE_CERTIFICATE\`，macOS 产物只做了 ad-hoc 签名、未公证，下载后会被 Gatekeeper 拦截。"
  exit 0
fi

keychain="${RUNNER_TEMP}/xium-signing.keychain-db"
kc_pass="$(openssl rand -hex 16)"
p12="${RUNNER_TEMP}/xium-cert.p12"
printf '%s' "${APPLE_CERTIFICATE}" | base64 --decode > "${p12}"

security create-keychain -p "${kc_pass}" "${keychain}"
security set-keychain-settings -lut 21600 "${keychain}"
security unlock-keychain -p "${kc_pass}" "${keychain}"
security import "${p12}" -k "${keychain}" -P "${APPLE_CERTIFICATE_PASSWORD:-}" -T /usr/bin/codesign -T /usr/bin/security -T /usr/bin/productbuild
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "${kc_pass}" "${keychain}" >/dev/null
# 加进搜索列表（保留原有的），codesign / Tauri 才找得到
existing="$(security list-keychains -d user | tr -d '"' | xargs)"
# shellcheck disable=SC2086
security list-keychains -d user -s "${keychain}" ${existing}
rm -f "${p12}"

identity="${APPLE_SIGNING_IDENTITY:-}"
if [ -z "${identity}" ] || ! security find-identity -v -p codesigning "${keychain}" | grep -qF "${identity}"; then
  identity="$(security find-identity -v -p codesigning "${keychain}" \
    | sed -n 's/.*"\(Developer ID Application: .*\)".*/\1/p' | head -1)"
fi
if [ -z "${identity}" ]; then
  echo "!! 导入的证书里没有 Developer ID Application 身份：" >&2
  security find-identity -v -p codesigning "${keychain}" >&2 || true
  exit 1
fi
echo "==> 签名身份：${identity}"
env_out APPLE_SIGNING_IDENTITY "${identity}"
env_out XIUM_SIGNED 1

if [ -n "${APPLE_API_KEY:-}" ] && [ -n "${APPLE_API_KEY_ID:-}" ] && [ -n "${APPLE_API_ISSUER:-}" ]; then
  p8="${RUNNER_TEMP}/AuthKey_${APPLE_API_KEY_ID}.p8"
  printf '%s\n' "${APPLE_API_KEY}" > "${p8}"
  env_out XIUMBROWSER_NOTARY_KEY "${p8}"
  env_out XIUMBROWSER_NOTARY_KEY_ID "${APPLE_API_KEY_ID}"
  env_out XIUMBROWSER_NOTARY_ISSUER "${APPLE_API_ISSUER}"
  env_out XIUM_NOTARIZE 1
  echo "==> 公证：App Store Connect API 密钥 ${APPLE_API_KEY_ID}"
elif [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_PASSWORD:-}" ]; then
  env_out XIUMBROWSER_NOTARY_APPLE_ID "${APPLE_ID}"
  env_out XIUMBROWSER_NOTARY_PASSWORD "${APPLE_PASSWORD}"
  env_out XIUM_NOTARIZE 1
  echo "==> 公证：Apple ID"
else
  env_out XIUM_NOTARIZE 0
  echo "!! 没有公证凭据：签名但不公证"
  summary "> [!WARNING]"
  summary "> $(uname -m) 已用 Developer ID 签名，但没有公证凭据（APPLE_API_KEY* 或 APPLE_ID/APPLE_PASSWORD），产物未公证。"
fi
