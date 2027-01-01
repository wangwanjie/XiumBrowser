#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# 发版时取内核包：从 core-build.yml 某次运行的 artifact（core-macos-arm64 等）下载，
# 改成本次发布的版本号放进输出目录。内核编一次要一两天，发版不等它，复用最近编好的。
#
# 用法：collect-core.sh <run-id[,run-id...]|空> <发布版本号> <输出目录>
#   可给多个 run id（逗号分隔），每个平台取第一个带该平台内核包的运行，
#   便于某个平台单独重编后与其他平台的旧运行组合发版。
#   run-id 为空时，从最近的 core build 运行里找第一个带内核包的（优先三个平台齐全的）。
#
# 一个都找不到时不失败：release 不带内核包，Agent 会从更早的 release 里找内核
# （agent/src/core_download.rs 遍历 release 列表取最新带内核包的那个），并在 summary 里提示。
# 需要 GH_TOKEN（actions: read）。
set -euo pipefail

run_id="${1:-}"
version="${2:?缺少发布版本号}"
out="${3:?缺少输出目录}"
repo="${GITHUB_REPOSITORY:?}"
assets=(macos-arm64 macos-x86_64 windows-x64)

summary() {
  printf '%s\n' "$*" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
}

# 某次运行里还没过期的内核 artifact 名。重跑失败的任务会连打包一起重做，同一次运行里
# 于是有两份同名的包，这里去重，免得把两个平台各两份当成三个平台齐全
artifacts_of() {
  gh api "repos/${repo}/actions/runs/$1/artifacts?per_page=100" \
    --jq '.artifacts[] | select(.expired == false) | select(.name | startswith("core-macos") or startswith("core-windows")) | .name' \
    | sort -u
}

# 下载某次运行里最新的一份 core-<平台> 并解到目录。同名时 `gh run download` 取哪份没有保证，
# 而 macOS 每次打包都重新签名，agent/src/main.rs 里的引擎哈希只对得上其中一份
download_latest() {
  local run="$1" asset="$2" dir="$3"
  local id
  id="$(gh api "repos/${repo}/actions/runs/${run}/artifacts?per_page=100&name=core-${asset}" \
    --jq '[.artifacts[] | select(.expired == false)] | max_by(.id) | .id')"
  mkdir -p "${dir}"
  gh api "repos/${repo}/actions/artifacts/${id}/zip" > "${dir}/artifact.zip"
  unzip -q "${dir}/artifact.zip" -d "${dir}"
  rm -f "${dir}/artifact.zip"
  echo "   artifact ${id}"
}

if [ -z "${run_id}" ]; then
  best=""
  best_n=0
  for id in $(gh run list -R "${repo}" -w core-build.yml -L 30 --json databaseId,status \
                --jq '.[] | select(.status == "completed") | .databaseId'); do
    n="$(artifacts_of "${id}" | wc -l | tr -d ' ')"
    if [ "${n}" -gt "${best_n}" ]; then
      best="${id}"
      best_n="${n}"
    fi
    if [ "${n}" -ge "${#assets[@]}" ]; then
      break
    fi
  done
  run_id="${best}"
fi

mkdir -p "${out}"
if [ -z "${run_id}" ]; then
  echo "!! 没有找到带内核包的 core build 运行"
  summary "> [!WARNING]"
  summary "> 本次 release 不带内核包：没有找到编完的 core build 运行。Agent 会继续使用更早 release 里的内核；编完后可用 core-build.yml 的 release_tag 补传。"
  exit 0
fi

IFS=',' read -r -a run_ids <<< "${run_id}"
echo "==> 内核来自 core build 运行 ${run_id}"
summary "### 内核包来自 core build 运行 ${run_id}"
tmp="$(mktemp -d)"
for asset in "${assets[@]}"; do
  # 按给出的顺序找第一个带该平台内核包的运行
  src=""
  for id in "${run_ids[@]}"; do
    if artifacts_of "${id}" | grep -qx "core-${asset}"; then
      src="${id}"
      break
    fi
  done
  if [ -z "${src}" ]; then
    echo "!! 运行 ${run_id} 都没有 core-${asset}"
    summary "- ${asset}：缺失"
    continue
  fi
  echo "==> ${asset} 取自运行 ${src}"
  download_latest "${src}" "${asset}" "${tmp}/${asset}"
  pkg="$(ls "${tmp}/${asset}"/xiumbrowser-core-*-"${asset}".tar.xz | head -1)"
  name="xiumbrowser-core-${version}-${asset}.tar.xz"
  mv "${pkg}" "${out}/${name}"
  # 签名针对文件内容，改名不影响校验
  if [ -f "${pkg}.sig" ]; then
    mv "${pkg}.sig" "${out}/${name}.sig"
    summary "- ${asset}：$(basename "${pkg}") → ${name}"
  else
    summary "- ${asset}：${name}（**没有 .sig，Agent 不会安装它**）"
  fi
done
rm -rf "${tmp}"
ls -la "${out}"
