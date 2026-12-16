#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# XiumBrowser：从 assets/src/dmg-background.svg 渲染 macOS 安装盘背景。
#
#   assets/dmg-background.png      660x400，普通屏
#   assets/dmg-background@2x.png   1320x800，Retina 屏
#
# 两张 PNG 都提交进仓库，发版时不依赖 Chrome；tools/release/make-dmg.sh 用
# tiffutil 把它们合成一张多分辨率 TIFF，Finder 按屏幕像素密度自动选用。
# 改了 SVG 之后重新运行本脚本并一起提交。
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
assets="$(cd "${here}/.." && pwd)"
svg="${here}/dmg-background.svg"

# 逻辑尺寸，与 SVG 的 viewBox、make-dmg.sh 的窗口尺寸一致
width=660
height=400

# SVG 根元素宽高为 100%，按窗口尺寸缩放，所以 2x 只需把窗口放大一倍
"${here}/render.sh" "${svg}" "${assets}/dmg-background.png" "${width}" "${height}"
"${here}/render.sh" "${svg}" "${assets}/dmg-background@2x.png" "$((width * 2))" "$((height * 2))"

# 去掉 alpha 通道并写入 DPI：1x 记 72，2x 记 144，tiffutil 靠 DPI 区分两档
magick "${assets}/dmg-background.png" -background white -alpha remove -alpha off \
  -units PixelsPerInch -density 72 "${assets}/dmg-background.png"
magick "${assets}/dmg-background@2x.png" -background white -alpha remove -alpha off \
  -units PixelsPerInch -density 144 "${assets}/dmg-background@2x.png"

for f in "${assets}/dmg-background.png" "${assets}/dmg-background@2x.png"; do
  echo "wrote ${f} ($(sips -g pixelWidth -g pixelHeight "${f}" | awk '/pixel/{printf "%s ", $2}'))"
done
