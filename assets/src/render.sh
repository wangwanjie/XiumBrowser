#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# XiumBrowser：assets/src/*.svg 的渲染工具，generate-logo.py 调用
# 用 Chrome 无头模式把 SVG 渲染成透明底 PNG：$1 svg  $2 输出 png  $3 宽  $4 高
set -euo pipefail
svg="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --disable-gpu --hide-scrollbars \
  --default-background-color=00000000 --window-size="${3},${4}" --screenshot="$2" "file://${svg}" >/dev/null 2>&1
