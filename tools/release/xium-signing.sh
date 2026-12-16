#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# XiumBrowser 的签名默认值，由 sign-shell.sh 与 sign-core.sh 引入（source）。
#
# 做法参考 Lumen 的 Scripts/build_dmg.sh：
#   - 按团队 ID 精确匹配「Developer ID Application」身份。本机钥匙串里还有其他
#     公司的 Developer ID，不能退而取第一个；
#   - 公证默认使用 notarytool 钥匙串配置 vanjay_mac_stapler；
#   - 都可用环境变量覆盖：APPLE_SIGNING_IDENTITY、XIUM_TEAM_ID、XIUM_NOTARY_PROFILE，
#     上游的 XIUMBROWSER_NOTARY_* 变量仍然生效。

# 默认团队 ID：与 Lumen 的 DEVELOPMENT_TEAM 相同
XIUM_TEAM_ID="${XIUM_TEAM_ID:-X6B6C6U6QV}"
# 默认 notarytool 钥匙串配置名；XIUMBROWSER_NOTARY_PROFILE 优先，兼容上游用法
XIUM_NOTARY_PROFILE="${XIUMBROWSER_NOTARY_PROFILE:-${XIUM_NOTARY_PROFILE:-vanjay_mac_stapler}}"

# 输出团队 ${XIUM_TEAM_ID} 的 Developer ID Application 身份全名；找不到时返回非零
xium_find_identity() {
    local line
    line="$(security find-identity -v -p codesigning 2>/dev/null \
        | grep "\"Developer ID Application: .*(${XIUM_TEAM_ID})\"" | head -1 || true)"
    if [[ -z "${line}" ]]; then
        return 1
    fi
    # 取引号里的身份名，例如 Developer ID Application: Wan Jie Wang (X6B6C6U6QV)
    printf '%s\n' "${line}" | sed -E 's/^[^"]*"([^"]+)".*$/\1/'
}

# 更新签名私钥（tauri signer 生成，带密码）。密码默认从钥匙串条目 xium-updater-key 读取，
# 也可用 TAURI_SIGNING_PRIVATE_KEY_PASSWORD 直接给出。XIUMBROWSER_UPDATER_KEY 兼容上游写法。
XIUM_UPDATER_KEY="${XIUMBROWSER_UPDATER_KEY:-${XIUM_UPDATER_KEY:-${HOME}/.private_keys/xium-updater.key}}"

# 用更新私钥给文件生成 <文件>.sig（minisign 格式，base64 包裹）。
# 自动更新包和内核包都用它签：desktop 的 updater 与 agent 的内核下载用同一把公钥校验。
# 参数：$1 待签名文件，$2 desktop 目录（用其中的 tauri CLI）
xium_sign_file() {
    local file="${1:?xium_sign_file 需要文件路径}"
    # 签名时会 cd 到 desktop 目录，相对路径先转成绝对路径
    file="$(cd "$(dirname "${file}")" && pwd)/$(basename "${file}")"
    local desktop_dir="${2:?xium_sign_file 需要 desktop 目录}"
    local password="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"
    if [[ ! -f "${XIUM_UPDATER_KEY}" ]]; then
        echo "!! no updater key at ${XIUM_UPDATER_KEY}" >&2
        return 1
    fi
    if [[ -z "${password}" ]]; then
        password="$(security find-generic-password -s xium-updater-key -w 2>/dev/null || true)"
    fi
    if [[ -z "${password}" ]]; then
        echo "!! updater key password not found (keychain item xium-updater-key or TAURI_SIGNING_PRIVATE_KEY_PASSWORD)" >&2
        return 1
    fi
    rm -f "${file}.sig"
    (cd "${desktop_dir}" && \
        TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${password}" npx tauri signer sign -f "${XIUM_UPDATER_KEY}" "${file}" >/dev/null)
    if [[ ! -s "${file}.sig" ]]; then
        echo "!! no signature written for ${file}" >&2
        return 1
    fi
}
