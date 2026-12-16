#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# XiumBrowser：把 XiumBrowser.app 做成带拖拽安装界面的 DMG。
#
#     tools/release/make-dmg.sh --app path/to/XiumBrowser.app --out path/to/XiumBrowser.dmg
#
# 只负责「排版 + 压缩」，不签名、不公证：sign-shell.sh --dmg 拿到产物后再签名、
# 公证、钉合；build-macos.sh 用它出本地测试包。
#
# 做法参考 Lumen 的 create_pretty_dmg.sh（hdiutil + Finder AppleScript），不依赖
# create-dmg 之类的第三方工具，任何装了 Xcode 命令行工具的 Mac 都能跑：
#   1. 建一个可写的空白镜像并挂载；
#   2. 放入应用、/Applications 快捷方式、隐藏的背景图和卷图标；
#   3. 让 Finder 打开这个卷，设置窗口大小、图标大小、背景和图标位置，
#      Finder 把这些写进卷根目录的 .DS_Store；
#   4. 卸载后转成只读压缩镜像（UDZO）。
#
# 背景图是 assets/dmg-background.png 与 @2x 两张，由 assets/src/generate-dmg-background.sh
# 从 SVG 生成。这里用 tiffutil 合成多分辨率 TIFF，Retina 屏上自动用 2x 那张。
#
# 注意：第 3 步要驱动 Finder，必须在有图形会话的机器上运行；第一次运行时
# 系统可能弹出「允许终端控制 Finder」的自动化授权，需要点允许。
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

app=""
out=""
volname="XiumBrowser"

# 窗口内容区尺寸，与背景图逻辑尺寸一致（assets/src/dmg-background.svg 的 viewBox）
WIN_W=660
WIN_H=400
# 窗口左上角在屏幕上的位置，只影响首次打开时出现在哪里
WIN_X=200
WIN_Y=120
# 图标尺寸与文字字号
ICON_SIZE=112
TEXT_SIZE=13
# 图标中心坐标（相对内容区左上角），与 SVG 里两个落点卡片的中心对齐
APP_X=165
APPS_X=495
ICON_Y=205
# 标题栏高度补偿：Finder 的 bounds 含标题栏。28 是 Big Sur 以来无工具栏窗口的标题栏高度，
# macOS 27 实测为 32，此时背景底部被裁掉 4 点，裁掉的是留白；反过来取大了会在底部露出一条空白
TITLEBAR_H=28

usage() {
  cat <<'EOF'
usage: make-dmg.sh --app PATH --out PATH [--volname NAME]

  --app PATH       要装进镜像的 XiumBrowser.app
  --out PATH       输出的 .dmg 路径（已存在则覆盖）
  --volname NAME   挂载后的卷名，默认 XiumBrowser
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --app)     app="${2:?--app needs a path}"; shift 2 ;;
    --out)     out="${2:?--out needs a path}"; shift 2 ;;
    --volname) volname="${2:?--volname needs a value}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ -z "${app}" ] || [ -z "${out}" ]; then
  usage >&2
  exit 2
fi
if [ ! -d "${app}" ]; then
  echo "!! no such bundle: ${app}" >&2
  exit 1
fi

bg_1x="${here}/assets/dmg-background.png"
bg_2x="${here}/assets/dmg-background@2x.png"
for f in "${bg_1x}" "${bg_2x}"; do
  if [ ! -f "${f}" ]; then
    echo "!! missing ${f} — run assets/src/generate-dmg-background.sh" >&2
    exit 1
  fi
done

app_name="$(basename "${app}")"
mkdir -p "$(dirname "${out}")"
out="$(cd "$(dirname "${out}")" && pwd)/$(basename "${out}")"

work="$(mktemp -d "${TMPDIR:-/tmp}/xium-dmg.XXXXXX")"
rw_image="${work}/rw.dmg"
mnt=""
device=""

# 无论成功失败都卸载临时卷、删掉工作目录：残留的挂载会让下一次打包失败
cleanup() {
  if [ -n "${mnt}" ] && [ -d "${mnt}" ]; then
    hdiutil detach "${mnt}" -quiet 2>/dev/null || hdiutil detach "${device:-${mnt}}" -force -quiet 2>/dev/null || true
  fi
  rm -rf "${work}"
}
trap cleanup EXIT

echo "==> background"
# 1x 与 2x 合成一张多分辨率 TIFF；-cathidpicheck 会检查两张尺寸是否恰好 1:2
tiffutil -cathidpicheck "${bg_1x}" "${bg_2x}" -out "${work}/background.tiff" 2>/dev/null

echo "==> writable image"
# 容量 = 应用大小 + 40 MB 余量（放背景、卷图标和 .DS_Store），最后会转成压缩镜像，空余不占体积
app_kb="$(du -sk "${app}" | awk '{print $1}')"
size_kb=$((app_kb + 40 * 1024))
hdiutil create -size "${size_kb}k" -fs HFS+ -volname "${volname}" -type UDIF -layout SPUD -ov "${rw_image}" >/dev/null

# 必须让 Finder 看得到这个卷（不能加 -nobrowse），否则下面的 AppleScript 找不到它。
# 同名卷已挂载时系统会挂到「/Volumes/XiumBrowser 1」，所以挂载点从输出里取，不按卷名拼。
attach_out="$(hdiutil attach -readwrite -noverify -noautoopen "${rw_image}")"
device="$(printf '%s\n' "${attach_out}" | awk -F '\t' '/\/Volumes\// {gsub(/[ \t]+$/, "", $1); print $1; exit}')"
mnt="$(printf '%s\n' "${attach_out}" | awk -F '\t' '/\/Volumes\// {print $NF; exit}')"
if [ -z "${mnt}" ] || [ ! -d "${mnt}" ]; then
  echo "!! failed to mount the writable image:" >&2
  printf '%s\n' "${attach_out}" >&2
  exit 1
fi
echo "    mounted at ${mnt}"

echo "==> contents"
# ditto 保留扩展属性和符号链接，签名封印不会被破坏（cp -R 可能丢 xattr）
ditto "${app}" "${mnt}/${app_name}"
ln -s /Applications "${mnt}/Applications"
mkdir -p "${mnt}/.background"
cp "${work}/background.tiff" "${mnt}/.background/background.tiff"

# 不让 Spotlight 和 fseventsd 往镜像里写东西
mkdir -p "${mnt}/.fseventsd"
touch "${mnt}/.fseventsd/no_log"
mdutil -i off "${mnt}" >/dev/null 2>&1 || true

# 隐藏辅助文件，Finder 里只剩应用和 Applications 两个图标
chflags hidden "${mnt}/.background" "${mnt}/.fseventsd" 2>/dev/null || true

echo "==> finder layout"
# AppleScript 字符串里的反斜杠和双引号需要转义
as_escape() {
  local v="${1}"
  v="${v//\\/\\\\}"
  v="${v//\"/\\\"}"
  printf '%s' "${v}"
}
mnt_as="$(as_escape "${mnt}")"
app_as="$(as_escape "${app_name}")"

# bounds 是整个窗口（含标题栏）的 {左, 上, 右, 下}，高度加上标题栏才等于背景图高度
win_right=$((WIN_X + WIN_W))
win_bottom=$((WIN_Y + WIN_H + TITLEBAR_H))

# 用挂载路径的 alias 指定磁盘，避免同名卷时操作到别的卷。
# 先 close 再 open 一次再 update，是让 Finder 把视图设置落盘到 .DS_Store 的惯用做法
finder_status=0
osascript <<EOF || finder_status=$?
tell application "Finder"
  set dmgDisk to disk (POSIX file "${mnt_as}" as alias)
  tell dmgDisk
    open
    delay 1
    set current view of container window to icon view
    set toolbar visible of container window to false
    set statusbar visible of container window to false
    set the bounds of container window to {${WIN_X}, ${WIN_Y}, ${win_right}, ${win_bottom}}
    set viewOptions to the icon view options of container window
    set arrangement of viewOptions to not arranged
    set icon size of viewOptions to ${ICON_SIZE}
    set text size of viewOptions to ${TEXT_SIZE}
    set shows item info of viewOptions to false
    set shows icon preview of viewOptions to true
    set label position of viewOptions to bottom
    set background picture of viewOptions to file ".background:background.tiff"
    set position of item "${app_as}" of container window to {${APP_X}, ${ICON_Y}}
    set position of item "Applications" of container window to {${APPS_X}, ${ICON_Y}}
    -- 隐藏文件挪到可视区域之外，用户开启「显示隐藏文件」时也不会压在图标上
    try
      set position of item ".background" of container window to {${APP_X}, 900}
    end try
    try
      set position of item ".fseventsd" of container window to {${APPS_X}, 900}
    end try
    close
    open
    update without registering applications
    delay 2
    close
  end tell
end tell
EOF
if [ "${finder_status}" -ne 0 ]; then
  echo "!! Finder layout failed (status ${finder_status})." >&2
  echo "   Allow this terminal to control Finder: System Settings > Privacy & Security > Automation." >&2
  exit 1
fi

# 等 Finder 把 .DS_Store 写进卷里；没有它镜像打开就是默认的白底列表
for _ in $(seq 1 20); do
  if [ -f "${mnt}/.DS_Store" ]; then
    break
  fi
  sleep 0.5
done
if [ ! -f "${mnt}/.DS_Store" ]; then
  echo "!! Finder did not write .DS_Store into ${mnt}; the layout would be lost" >&2
  exit 1
fi

echo "==> volume icon"
# 卷图标：直接用应用自己的图标，挂载后桌面和 Finder 侧栏显示 XiumBrowser 图标。
# 必须放在 Finder 排版之后：实测（macOS 27）Finder 打开卷并写 .DS_Store 时会删掉
# 已存在的 .VolumeIcon.icns，先放进去的图标最后不会留在镜像里
icon_file="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIconFile' "${app}/Contents/Info.plist" 2>/dev/null || true)"
if [ -n "${icon_file}" ]; then
  icon_path="${app}/Contents/Resources/${icon_file%.icns}.icns"
  if [ -f "${icon_path}" ]; then
    cp "${icon_path}" "${mnt}/.VolumeIcon.icns"
    # 卷根目录打上「有自定义图标」标记（FinderInfo 第 8 字节 0x04 = kHasCustomIcon）。
    # 优先用 SetFile，没装 Xcode 时退回直接写扩展属性，效果相同
    if xcrun -f SetFile >/dev/null 2>&1; then
      "$(xcrun -f SetFile)" -a C "${mnt}"
    else
      xattr -wx com.apple.FinderInfo \
        "0000000000000000040000000000000000000000000000000000000000000000" "${mnt}"
    fi
    chflags hidden "${mnt}/.VolumeIcon.icns" 2>/dev/null || true
  fi
fi

# 去掉卷上可能被写入的回收站等杂项，然后落盘
rm -rf "${mnt}/.Trashes" 2>/dev/null || true
sync

echo "==> detach"
# Finder 刚关窗口时偶尔还占着卷，重试几次再强制卸载
detached=0
for _ in 1 2 3 4 5; do
  if hdiutil detach "${mnt}" -quiet 2>/dev/null; then
    detached=1
    break
  fi
  sleep 2
done
if [ "${detached}" -ne 1 ]; then
  hdiutil detach "${device:-${mnt}}" -force -quiet
fi
mnt=""

echo "==> compress"
rm -f "${out}"
# UDZO（zlib）兼容 tauri.conf.json 里声明的最低系统 10.15；level 9 换更小的下载体积
hdiutil convert "${rw_image}" -format UDZO -imagekey zlib-level=9 -o "${out}" >/dev/null

echo "    $(du -h "${out}" | awk '{print $1}')  ${out}"
