#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# 把上游 Fury 发布的 macOS 内核换成本项目的身份：Bundle ID、显示名、图标，再重新签名、公证。
# 只动 Info.plist 与图标，Chromium 的可执行代码保持上游编好的样子，几分钟即可完成。
#
# 为什么不能原样分发上游签名的包：本机环境的 Cookie 由内核用钥匙串条目 "Chromium Safe
# Storage" 加密，该条目只授权给「标识 cn.vanjay.XiumBrowser.core + 团队 X6B6C6U6QV」。
# 换成上游签名的内核，每个老用户都会弹授权框，点了拒绝就读不出原来的 Cookie，而 Chromium
# 会删除读不出的 Cookie。签名身份不变，密钥就照常可用。
#
# 可执行文件与框架仍叫 Fury：这些名字编进了二进制，改了就找不到 helper。
#
# 用法：resign-prebuilt-core.sh <fury-core-*.tar.xz> <输出 .tar.xz> [--no-notarize]
# 身份与公证配置见 xium-signing.sh；需要 Xcode（actool、notarytool）。
set -euo pipefail

src="${1:?缺少上游内核包}"
out="${2:?缺少输出路径}"
notarize=1
if [ "${3:-}" = "--no-notarize" ]; then
  notarize=0
fi

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "${here}/../.." && pwd)"
# shellcheck source=tools/release/xium-signing.sh
source "${here}/xium-signing.sh"
identity="${APPLE_SIGNING_IDENTITY:-$(xium_find_identity)}"

old_id="dev.fury.core"
new_id="cn.vanjay.XiumBrowser.core"
name="XiumBrowser"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
echo "==> 解包 $(basename "${src}")"
tar -xf "${src}" -C "${work}"
app="${work}/Fury.app"
[ -d "${app}" ] || { echo "!! 包里没有 Fury.app" >&2; exit 1; }
codesign --verify --deep --strict "${app}"

# 先记下每个组件原来的签名标识：改了 Info.plist 之后再签，标识只换前缀
framework="$(echo "${app}/Contents/Frameworks/"*.framework)"
version_dir="$(cd "${framework}/Versions/Current" && pwd -P)"
# 由内向外：动态库、独立可执行文件、helper，然后框架，最后应用
parts=()
for p in "${version_dir}/Libraries/"*.dylib "${version_dir}/Helpers/"*; do
  parts+=("${p}")
done
parts+=("${framework}" "${app}")

echo "==> 标识与名称"
/usr/bin/python3 - "${app}" "${old_id}" "${new_id}" "${name}" <<'PY'
import os, plistlib, sys
app, old, new, name = sys.argv[1:]

def swap(v):
    if isinstance(v, str):
        return v.replace(old, new)
    if isinstance(v, list):
        return [swap(x) for x in v]
    if isinstance(v, dict):
        return {k: swap(x) for k, x in v.items()}
    return v

n = 0
for root, _, files in os.walk(app):
    for f in files:
        path = os.path.join(root, f)
        if not f.endswith("Info.plist") or os.path.islink(path):
            continue
        raw = open(path, "rb").read()
        if old.encode() not in raw:
            continue
        fmt = plistlib.FMT_BINARY if raw.startswith(b"bplist") else plistlib.FMT_XML
        d = swap(plistlib.loads(raw))
        if path == os.path.join(app, "Contents/Info.plist"):
            d["CFBundleName"] = d["CFBundleDisplayName"] = name
        open(path, "wb").write(plistlib.dumps(d, fmt=fmt, sort_keys=False))
        n += 1
# 托管策略清单以标识命名，Chromium 按标识查找
res = os.path.join(app, "Contents/Resources")
m = os.path.join(res, old + ".manifest")
if os.path.isdir(m):
    inner = os.path.join(m, "Contents/Resources", old + ".manifest")
    text = open(inner, "rb").read().replace(old.encode(), new.encode())
    open(inner, "wb").write(text)
    os.rename(inner, os.path.join(os.path.dirname(inner), new + ".manifest"))
    os.rename(m, os.path.join(res, new + ".manifest"))
print(f"    改写 {n} 个 Info.plist")
PY

echo "==> 图标"
icon="${root}/assets/icon-browser.png"
set_dir="${work}/Assets.xcassets/AppIcon.appiconset"
icns_dir="${work}/app.iconset"
mkdir -p "${set_dir}" "${icns_dir}"
images=""
for s in 16 32 128 256 512; do
  d=$((s * 2))
  sips -z "${s}" "${s}" "${icon}" --out "${icns_dir}/icon_${s}x${s}.png" > /dev/null
  sips -z "${d}" "${d}" "${icon}" --out "${icns_dir}/icon_${s}x${s}@2x.png" > /dev/null
  images="${images}{\"idiom\":\"mac\",\"size\":\"${s}x${s}\",\"scale\":\"1x\",\"filename\":\"icon_${s}x${s}.png\"},"
  images="${images}{\"idiom\":\"mac\",\"size\":\"${s}x${s}\",\"scale\":\"2x\",\"filename\":\"icon_${s}x${s}@2x.png\"},"
done
cp "${icns_dir}/"*.png "${set_dir}/"
# 文件类型的角标用名为 Icon 的图标集
cp -R "${icns_dir}" "${work}/Assets.xcassets/Icon.iconset"
echo "{\"images\":[${images%,}],\"info\":{\"version\":1,\"author\":\"xcode\"}}" > "${set_dir}/Contents.json"
echo '{"info":{"version":1,"author":"xcode"}}' > "${work}/Assets.xcassets/Contents.json"
iconutil -c icns "${icns_dir}" -o "${app}/Contents/Resources/app.icns"
mkdir -p "${work}/car"
xcrun actool --compile "${work}/car" --app-icon AppIcon --platform macosx --minimum-deployment-target 13.0 \
  --output-partial-info-plist "${work}/car/partial.plist" "${work}/Assets.xcassets" > "${work}/actool.log" 2>&1 \
  || { cat "${work}/actool.log" >&2; exit 1; }
cp "${work}/car/Assets.car" "${app}/Contents/Resources/Assets.car"

echo "==> 重新签名：${identity}"
for p in "${parts[@]}"; do
  was="$(codesign -d --verbose=1 "${p}" 2>&1 | sed -n 's/^Identifier=//p')"
  # entitlements 与 library-validation 等标志沿用上游：每个 helper 需要的各不相同，
  # 用 --deep 统一签会让渲染进程失去 JIT 权限
  codesign --force --sign "${identity}" --timestamp \
    --identifier "${was/${old_id}/${new_id}}" \
    --preserve-metadata=entitlements,flags,runtime "${p}" 2> "${work}/sign.log" \
    || { cat "${work}/sign.log" >&2; exit 1; }
done
codesign --verify --deep --strict "${app}"
said="$(codesign -dv "${app}" 2>&1)"
grep -q "^Identifier=${new_id}$" <<< "${said}"
grep -q "^TeamIdentifier=${XIUM_TEAM_ID}$" <<< "${said}"

if [ "${notarize}" = 1 ]; then
  echo "==> 公证"
  ditto -c -k --keepParent "${app}" "${work}/notary.zip"
  xcrun notarytool submit "${work}/notary.zip" --keychain-profile "${XIUM_NOTARY_PROFILE}" --wait
  rm -f "${work}/notary.zip"
  xcrun stapler staple "${app}"
  spctl --assess --type execute --verbose=2 "${app}"
fi

echo "==> 能否启动"
"${app}/Contents/MacOS/Fury" --version

mkdir -p "$(dirname "${out}")"
COPYFILE_DISABLE=1 tar -C "${work}" -cf - Fury.app | xz -T0 -6 > "${out}"
echo "==> ${out}"
echo "   sha256        $(shasum -a 256 "${out}" | cut -d ' ' -f 1)"
echo "   engine_sha256 $(shasum -a 256 "${version_dir}/Fury Framework" | cut -d ' ' -f 1)"
