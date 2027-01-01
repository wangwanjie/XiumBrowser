#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# 发版时取内核成品：按 core/prebuilt.json 下载，核对 sha256，改成本次发布的文件名。
#
# Windows 用上游 Fury 发布的原包；macOS arm64 是上游的包换成本项目身份重新签名后的结果
# （tools/release/resign-prebuilt-core.sh 说明原因）；上游不提供 Intel Mac 版，继续用本仓库
# 最后一次自编的那份。这里只改文件名，.sig 由调用方用本仓库的更新私钥另行生成。
#
# 用法：fetch-prebuilt-core.sh <发布版本号> <输出目录> [平台...]
#   平台缺省为清单里的全部。任何一个下载失败或哈希不符都以非零退出，不发布残缺的版本。
# 需要 curl、jq。
set -euo pipefail

version="${1:?缺少发布版本号}"
out="${2:?缺少输出目录}"
shift 2

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
manifest="${XIUM_PREBUILT_MANIFEST:-${root}/core/prebuilt.json}"

sha256_of() {
  if command -v sha256sum > /dev/null; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

platforms=("$@")
if [ "${#platforms[@]}" -eq 0 ]; then
  while read -r name; do
    platforms+=("${name}")
  done < <(jq -r '.cores | keys[]' "${manifest}")
fi

mkdir -p "${out}"
tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

fetch_one() {
  local platform="$1"
  local entry want url got pkg name
  entry="$(jq -ce --arg p "${platform}" '.cores[$p]' "${manifest}")" || {
    echo "!! ${manifest} 里没有 ${platform}" >&2
    return 1
  }
  want="$(jq -r '.sha256' <<< "${entry}")"
  url="$(jq -r '.url' <<< "${entry}")"
  pkg="${tmp}/${platform}.tar.xz"
  curl -fsSL --retry 3 --retry-delay 5 -o "${pkg}" "${url}" || {
    echo "!! ${platform}：下载失败 ${url}" >&2
    return 1
  }
  got="$(sha256_of "${pkg}")"
  if [ "${got}" != "${want}" ]; then
    echo "!! ${platform}：sha256 不符（${url}）" >&2
    echo "   清单 ${want}" >&2
    echo "   实际 ${got}" >&2
    return 1
  fi
  name="xiumbrowser-core-${version}-${platform}.tar.xz"
  mv "${pkg}" "${out}/${name}"
  echo "==> ${name} ← ${url}"
  printf -- '- %s：内核 %s，来自 %s\n' "${platform}" "$(jq -r '.core_build' <<< "${entry}")" "${url}" \
    >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
}

# 各平台互不相干，同时下载；全部等完再判断成败
pids=()
for platform in "${platforms[@]}"; do
  fetch_one "${platform}" &
  pids+=("$!")
done
failed=0
for pid in "${pids[@]}"; do
  wait "${pid}" || failed=1
done
exit "${failed}"
