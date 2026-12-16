#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright 2026 Bogdan Shapovalov and the Fury authors
#
# Build the macOS shell: the application, then the disk image.
#
#     tools/release/build-macos.sh          # both
#     tools/release/build-macos.sh --app    # just the .app, for installing here
#
# XiumBrowser：这是本地构建（不签 Developer ID、不公证），发版用
# tools/release/sign-shell.sh --notarize --dmg。
#
# 镜像不再交给 `tauri build --bundles dmg`：同时要 app 和 dmg 两个 bundle 时
# tauri 总在 bundle_dmg.sh 处失败（17.08.2026 实测三次），分两次跑又会把 .app
# 重新构建一遍。现在 .app 只构建一次，镜像由 tools/release/make-dmg.sh 生成，
# 与发版用的是同一份排版（品牌背景、左应用右 Applications、卷图标），
# 本地看到的就是用户下载后看到的。
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$here/desktop"

# Homebrew's node is not on PATH in a non-interactive shell.
export PATH="/opt/homebrew/bin:$PATH"

# Same sweep install-macos.sh does, and needed BEFORE the build rather than
# after: a volume left mounted by an interrupted run breaks the next packaging
# step, and that is the one failure here with a known cause.
for v in /Volumes/dmg.*; do
  [ -d "$v" ] || continue
  echo "==> detaching a leftover build volume: $v"
  hdiutil detach "$v" -quiet 2>/dev/null || hdiutil detach "$v" -force >/dev/null 2>&1 || true
done
rm -f "$here/target/release/bundle/macos"/rw.*.dmg

echo "==> building the application"
npx tauri build --bundles app

if [ "${1:-}" = "--app" ]; then
  echo "==> stopping there, as asked"
  exit 0
fi

echo "==> building the disk image"
app="$here/target/release/bundle/macos/XiumBrowser.app"
version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "${app}/Contents/Info.plist")"
# 文件名与 tauri 的命名一致（aarch64 / x64），package.sh --shell 照旧能找到
case "$(uname -m)" in
  arm64) dmg_arch="aarch64" ;;
  x86_64) dmg_arch="x64" ;;
  *) dmg_arch="$(uname -m)" ;;
esac
dmg_path="$here/target/release/bundle/dmg/XiumBrowser_${version}_${dmg_arch}.dmg"
"$here/tools/release/make-dmg.sh" --app "${app}" --out "${dmg_path}"

ls -la "${dmg_path}"
