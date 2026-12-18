#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# 接力编译各段都要的小工具：zstd、GNU tar（边打包边删）、Pillow（macOS 图标脚本用）。
# Windows 上顺便关掉 Defender 实时扫描——几十万个小文件的解包和编译会被它拖慢数倍。
set -euo pipefail

case "$(uname -s)" in
  Darwin)
    missing=()
    if ! command -v zstd >/dev/null 2>&1; then
      missing+=(zstd)
    fi
    if ! command -v gtar >/dev/null 2>&1; then
      missing+=(gnu-tar)
    fi
    if [ "${#missing[@]}" -gt 0 ]; then
      HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 brew install "${missing[@]}"
    fi
    python3 -m pip install --quiet pillow
    ;;
  MINGW*|MSYS*|CYGWIN*)
    if ! command -v zstd >/dev/null 2>&1; then
      choco install zstandard -y --no-progress
    fi
    powershell.exe -NoProfile -Command "Set-MpPreference -DisableRealtimeMonitoring \$true" || true
    ;;
esac
zstd --version
tar --version | head -1
