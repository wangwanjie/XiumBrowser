#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# 在 GitHub 托管 runner 上删掉编译内核用不到的预装软件，腾出磁盘。
# 一次内核构建的源码树（含 out/）几十 GB，加上接力打包，默认剩余空间不够。
# 删除在后台并行进行，最后统一等待；任何一项删不掉都不算失败。
set -uo pipefail

say() {
  printf '==> %s\n' "$*"
}

say "清理前"
df -h

# 最新的正式版 Xcode（跳过 beta 和 runner 上指向同一版本的符号链接别名）
latest_xcode() {
  local best="" x
  for x in /Applications/Xcode_*.app; do
    case "${x}" in
      *[Bb]eta*)
        continue
        ;;
    esac
    if [ -L "${x}" ] || [ ! -d "${x}" ]; then
      continue
    fi
    best="$(printf '%s\n%s\n' "${best}" "${x}" | sort -V | tail -1)"
  done
  echo "${best}"
}

pids=()
remove() {
  local path
  for path in "$@"; do
    if [ -e "${path}" ]; then
      echo "   删除 ${path}"
      ( sudo rm -rf "${path}" 2>/dev/null || rm -rf "${path}" 2>/dev/null ) &
      pids+=($!)
    fi
  done
}

case "$(uname -s)" in
  Darwin)
    # 只留最新的正式版 Xcode（core-relay.sh 也选它）
    keep="$(latest_xcode)"
    for xcode in /Applications/Xcode*.app; do
      if [ -e "${xcode}" ] && [ "${xcode}" != "${keep}" ] && [ ! -L "${xcode}" ]; then
        remove "${xcode}"
      fi
    done
    echo "   保留 ${keep:-（没有 Xcode_*.app）}"
    # 模拟器运行时（每个几 GB）
    xcrun simctl runtime delete all >/dev/null 2>&1 || true
    remove /Library/Developer/CoreSimulator/Images /Library/Developer/CoreSimulator/Volumes \
      "${HOME}/Library/Developer/CoreSimulator" "${HOME}/Library/Android" /usr/local/share/dotnet \
      /usr/local/lib/node_modules "${HOME}/.dotnet" "${HOME}/.ghcup" /usr/local/miniconda \
      "${AGENT_TOOLSDIRECTORY:-/nonexistent}/CodeQL" "${AGENT_TOOLSDIRECTORY:-/nonexistent}/go" \
      "${AGENT_TOOLSDIRECTORY:-/nonexistent}/PyPy" "${AGENT_TOOLSDIRECTORY:-/nonexistent}/Ruby" \
      "${AGENT_TOOLSDIRECTORY:-/nonexistent}/Java_Temurin-Hotspot_jdk"
    ;;
  MINGW*|MSYS*|CYGWIN*)
    # 工作区在 D:（实测 windows-2022 空闲约 148 GB），够用；在 Windows 上删预装软件很慢且只腾 C:，不做
    echo "   Windows：工作区在 $(pwd -W 2>/dev/null || pwd)，不清理"
    ;;
  Linux)
    remove /usr/share/dotnet /usr/local/lib/android /opt/ghc /opt/hostedtoolcache/CodeQL /usr/local/share/boost
    ;;
esac

for pid in "${pids[@]+"${pids[@]}"}"; do
  wait "${pid}" || true
done

say "清理后"
df -h
echo "CPU：$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || echo '?') 核"
if [ "$(uname -s)" = "Darwin" ]; then
  echo "内存：$(( $(sysctl -n hw.memsize) / 1073741824 )) GB"
elif [ -r /proc/meminfo ]; then
  awk '/MemTotal/ {printf "内存：%.0f GB\n", $2 / 1048576}' /proc/meminfo
fi
exit 0
