#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# GitHub 托管 runner 上「分段接力」编译内核的各个步骤。
#
# 托管 runner 单个 job 最长 6 小时，一次完整的 Chromium 官方构建要 15–40 小时，
# 所以拆成多段：每段编到时间预算用完就让 ninja 停下，把整个源码树（含 out/）
# 打包上传成 artifact，下一段下载解开后接着编。ninja 靠 .ninja_log / .ninja_deps
# 判断哪些已经编过，解包保留修改时间，所以续编不会重复已完成的工作。
#
# 用法（工作流里按顺序调用，仓库根目录执行）：
#   tools/ci/core-relay.sh prepare  <target> <chromium-version>   下载源码包、工具链、打补丁、gn gen
#   tools/ci/core-relay.sh build    <target> <deadline-epoch>     编到期限为止
#   tools/ci/core-relay.sh pack     <target> <dir>                打包源码树到 dir（边打包边删）
#   tools/ci/core-relay.sh unpack   <target> <dir>                从 dir 解包（边解边删分卷）
#   tools/ci/core-relay.sh product  <target> <dir>                编完后收集产物到 dir
#   tools/ci/core-relay.sh env      <target>                      只配置编译环境（续编段用）
#
# target：macos-arm64 | macos-x64 | windows-x64（与 core/args/<target>.gn 同名）
set -euo pipefail

# Windows 控制台默认 cp1252，Python 打印中文会直接抛 UnicodeEncodeError
export PYTHONUTF8=1
export PYTHONIOENCODING=utf-8

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
core="${here}/core"
src="${core}/src"

say() {
  printf '==> %s\n' "$*"
}

die() {
  printf '!! %s\n' "$*" >&2
  exit 1
}

# 写 GitHub Actions 的 step 输出；本地运行时没有这个文件，直接打印
gh_output() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf '%s=%s\n' "$1" "$2" >> "${GITHUB_OUTPUT}"
  fi
  printf '   output %s=%s\n' "$1" "$2"
}

gh_summary() {
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    printf '%s\n' "$*" >> "${GITHUB_STEP_SUMMARY}"
  fi
}

is_windows() {
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
      return 0
      ;;
  esac
  return 1
}

# 目标名 → gn 的 target_os / target_cpu 与输出目录
resolve_target() {
  target="${1:?缺少 target}"
  case "${target}" in
    macos-arm64)
      target_os="mac"
      target_cpu="arm64"
      ;;
    macos-x64)
      target_os="mac"
      target_cpu="x64"
      ;;
    windows-x64)
      target_os="win"
      target_cpu="x64"
      ;;
    *)
      die "未知 target：${target}"
      ;;
  esac
  out_rel="out/${target}.noindex"
  out_dir="${src}/${out_rel}"
  args_file="${core}/args/${target}.gn"
  [ -f "${args_file}" ] || die "缺少 ${args_file}"
}

# Windows：告诉 Chromium 用 runner 上装好的 Visual Studio 与 Windows SDK（逻辑同 core/build/build.sh）
setup_windows_env() {
  export DEPOT_TOOLS_WIN_TOOLCHAIN=0
  if [ -z "${vs2022_install:-}" ]; then
    local candidate
    for candidate in \
      "/c/Program Files/Microsoft Visual Studio/2022/Enterprise" \
      "/c/Program Files/Microsoft Visual Studio/2022/Professional" \
      "/c/Program Files/Microsoft Visual Studio/2022/Community" \
      "/c/Program Files (x86)/Microsoft Visual Studio/2022/BuildTools" \
      "/c/Program Files/Microsoft Visual Studio/2022/BuildTools"; do
      if [ -d "${candidate}" ]; then
        vs2022_install="$(cygpath -w "${candidate}")"
        export vs2022_install
        break
      fi
    done
  fi
  [ -n "${vs2022_install:-}" ] || die "runner 上找不到 Visual Studio 2022"
  say "vs2022_install=${vs2022_install}"
  if [ -z "${WINDOWSSDKDIR:-}" ] && [ -d "/c/Program Files (x86)/Windows Kits/10" ]; then
    WINDOWSSDKDIR="$(cygpath -w "/c/Program Files (x86)/Windows Kits/10")"
    export WINDOWSSDKDIR
  fi
  # .gn 里 script_executable = "python3"，Windows 版 Python 只有 python.exe
  if ! command -v python3.exe >/dev/null 2>&1; then
    local py
    py="$(command -v python.exe || true)"
    [ -n "${py}" ] || die "PATH 里没有 python.exe"
    cp "${py}" "$(dirname "${py}")/python3.exe"
  fi
}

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

# Windows：装上 Chromium 指定版本的 Windows SDK（build/vs_toolchain.py 的 SDK_VERSION）。
# runner 镜像通常落后一个版本（windows-2022 实测只有 10.0.26100），而 setup_toolchain.py
# 只认这个确切版本。安装包地址从 winget-pkgs 的清单里取，免得写死；每段都是新机器，每段都要装。
ensure_windows_sdk() {
  local want build kits
  want="$(sed -n "s/^SDK_VERSION = '\(.*\)'/\1/p" "${src}/build/vs_toolchain.py" | head -1)"
  [ -n "${want}" ] || die "读不到 build/vs_toolchain.py 里的 SDK_VERSION"
  kits="/c/Program Files (x86)/Windows Kits/10"
  if [ -d "${kits}/Include/${want}/um" ] && [ -f "${kits}/Debuggers/x64/dbghelp.dll" ]; then
    say "Windows SDK ${want} 已安装"
    return 0
  fi
  build="$(echo "${want}" | cut -d. -f3)"
  local dir="manifests/m/Microsoft/WindowsSDK/10/0/${build}"
  local ver
  ver="$(gh api "repos/microsoft/winget-pkgs/contents/${dir}" --jq '.[].name' | sort -V | tail -1)"
  [ -n "${ver}" ] || die "winget-pkgs 里没有 Windows SDK ${build}"
  local url
  url="$(gh api "repos/microsoft/winget-pkgs/contents/${dir}/${ver}/Microsoft.WindowsSDK.10.0.${build}.installer.yaml" \
    --jq .content | base64 -d | sed -n 's/^ *InstallerUrl: *//p' | head -1)"
  [ -n "${url}" ] || die "Windows SDK ${ver} 的清单里没有 InstallerUrl"
  say "安装 Windows SDK ${ver}（${url}）"
  local setup="${RUNNER_TEMP:-/tmp}/winsdksetup.exe"
  curl -fsSL --retry 5 -o "${setup}" "${url}"
  # 只装桌面 C++ 头文件与库、调试工具（Chromium 要其中的 dbghelp.dll）
  powershell.exe -NoProfile -Command "\$p = Start-Process -Wait -PassThru -FilePath '$(cygpath -w "${setup}")' -ArgumentList '/features OptionId.DesktopCPPx64 OptionId.DesktopCPPx86 OptionId.WindowsDesktopDebuggers /quiet /norestart /ceip off'; exit \$p.ExitCode" \
    || die "Windows SDK 安装失败"
  [ -d "${kits}/Include/${want}/um" ] || die "装完仍没有 ${kits}/Include/${want}/um"
  say "Windows SDK ${want} 安装完成"
}

# macOS：选 runner 上最新的 Xcode，各段必须一致，否则 gn 记下的 SDK 路径会变
setup_macos_env() {
  local xcode
  xcode="${XIUM_XCODE:-}"
  if [ -z "${xcode}" ]; then
    xcode="$(latest_xcode)"
  fi
  if [ -n "${xcode}" ] && [ -d "${xcode}" ]; then
    sudo xcode-select -s "${xcode}/Contents/Developer"
  fi
  say "Xcode：$(xcode-select -p)，SDK $(xcrun --sdk macosx --show-sdk-version)"
}

setup_env() {
  if [ "${target_os}" = "win" ]; then
    setup_windows_env
    if [ -f "${src}/build/vs_toolchain.py" ]; then
      ensure_windows_sdk
    fi
  else
    setup_macos_env
  fi
}

# 下载一次并解包到 core/src；失败返回非零。放在 if 条件里调用，靠 pipefail 判断成败
unpack_tarball() {
  local url="$1"
  if is_windows; then
    # Windows 上 tar 处理不了源码包里的符号链接，交给 Python 流式解包并把链接换成副本
    python "${here}/tools/ci/extract-tarball.py" "${url}" "${src}"
  else
    if command -v xz >/dev/null 2>&1; then
      curl -fsSL --retry 5 --retry-delay 10 "${url}" | xz -dc -T0 | tar -x -C "${src}" --strip-components=1
    else
      # macOS 自带的 bsdtar 能自己识别 xz
      curl -fsSL --retry 5 --retry-delay 10 "${url}" | tar -x -C "${src}" --strip-components=1
    fi
  fi
}

# 下载并解开官方源码包到 core/src（去掉顶层 chromium-<版本>/ 目录）
fetch_tarball() {
  local version="$1"
  local flavor="${XIUM_TARBALL_FLAVOR:-lite}"
  local name="chromium-${version}"
  if [ "${flavor}" = "lite" ]; then
    name="${name}-lite"
  fi
  local url="https://commondatastorage.googleapis.com/chromium-browser-official/${name}.tar.xz"
  say "下载并解包 ${url}"
  mkdir -p "${src}"
  # 边下边解，连接中途断开时 curl 接不上已经喂给 tar 的数据，只能清空重来
  local attempt
  for attempt in 1 2 3 4; do
    if unpack_tarball "${url}"; then
      break
    fi
    if [ "${attempt}" = 4 ]; then
      die "源码包下载 ${attempt} 次都失败：${url}"
    fi
    say "第 ${attempt} 次下载中断，清空后重试"
    rm -rf "${src}"
    mkdir -p "${src}"
    sleep $((attempt * 20))
  done
  [ -f "${src}/DEPS" ] || die "解包后没有 ${src}/DEPS"
  echo "${version}" > "${src}/.xium_chromium_version"
}

cmd_prepare() {
  resolve_target "$1"
  local version="${2:?缺少 Chromium 版本}"
  setup_env

  if [ -f "${src}/.xium_chromium_version" ] && [ "$(cat "${src}/.xium_chromium_version")" = "${version}" ]; then
    say "源码树已是 ${version}，跳过下载"
  else
    rm -rf "${src}"
    fetch_tarball "${version}"
  fi

  # core/build/apply.sh 用 git -C src apply；源码包不是 git 仓库，而 src 又在本仓库目录里，
  # 不单独 init 的话 git 会把补丁路径当成相对 XiumBrowser 仓库根目录，补丁全部打不上
  if [ ! -d "${src}/.git" ]; then
    git -C "${src}" init -q
  fi

  if [ "${target_os}" = "win" ]; then
    ensure_windows_sdk
  fi

  say "补齐工具链（clang / rust / gn / ninja / node / PGO）"
  python3 "${here}/tools/ci/chromium-tarball-deps.py" --src "${src}" --target-os "${target_os}" --target-cpu "${target_cpu}"

  say "套用补丁系列"
  "${core}/build/apply.sh"

  say "替换图标"
  if [ "${target_os}" = "mac" ]; then
    "${core}/build/link-icons.sh"
  else
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$(cygpath -w "${core}/build/link-icons-windows.ps1")"
  fi

  say "gn gen ${out_rel}"
  mkdir -p "${out_dir}"
  cp "${args_file}" "${out_dir}/args.gn"
  {
    printf '\n# 以下由 tools/ci/core-relay.sh 在 CI 上追加\n'
    if [ -n "${XIUM_CC_WRAPPER:-}" ]; then
      printf 'cc_wrapper = "%s"\n' "${XIUM_CC_WRAPPER}"
    fi
    if [ -n "${XIUM_EXTRA_GN_ARGS:-}" ]; then
      printf '%s\n' "${XIUM_EXTRA_GN_ARGS}"
    fi
  } >> "${out_dir}/args.gn"
  cat "${out_dir}/args.gn" | grep -v '^#' | grep -v '^$'
  local gn="${src}/buildtools/mac/gn"
  if [ "${target_os}" = "win" ]; then
    gn="${src}/buildtools/win/gn.exe"
  fi
  (cd "${src}" && "${gn}" gen "${out_rel}")
  say "准备完成，源码树 $(du -sh "${src}" 2>/dev/null | cut -f1)"
}

# 本段要编的 ninja 目标。macOS 顺带编出签名流水线（sign-core.sh 用），省得打包 job 再要整棵树
set_ninja_targets() {
  if [ "${target_os}" = "mac" ]; then
    ninja_targets=(chrome chrome/installer/mac:copy_signing chrome:entitlements)
  else
    ninja_targets=(chrome)
  fi
}

# 结束 ninja 及其子进程。ninja 收到 SIGINT 会自己停掉子进程并写好日志；
# 已写到一半、没记进 .ninja_log 的产物下一段会因「日志里没有这条命令」而重编
stop_ninja() {
  local pid="$1"
  if is_windows; then
    local winpid
    winpid="$(cat "/proc/${pid}/winpid" 2>/dev/null || true)"
    if [ -n "${winpid}" ]; then
      taskkill //F //T //PID "${winpid}" >/dev/null 2>&1 || true
    fi
    kill "${pid}" 2>/dev/null || true
    return 0
  fi
  kill -INT "${pid}" 2>/dev/null || true
  local waited=0
  while kill -0 "${pid}" 2>/dev/null; do
    if [ "${waited}" -ge 180 ]; then
      pkill -9 -P "${pid}" 2>/dev/null || true
      kill -9 "${pid}" 2>/dev/null || true
      break
    fi
    sleep 5
    waited=$((waited + 5))
  done
}

# 跑一次 ninja 并按截止时间看守，结果写进 cmd_build 的 status 与 timed_out。
# ninja 后台跑；输出完整写日志，控制台只抽样进度行，避免日志过大
run_ninja() {
  (cd "${src}" && exec "${ninja}" -C "${out_rel}" "${jobs_arg[@]+"${jobs_arg[@]}"}" "$@") > "${log}" 2>&1 &
  local pid=$!
  local last_report=0
  local now
  while kill -0 "${pid}" 2>/dev/null; do
    now="$(date +%s)"
    if [ "${now}" -ge "${deadline}" ]; then
      say "到达本段截止时间，停止 ninja"
      timed_out=1
      stop_ninja "${pid}"
      break
    fi
    if [ $((now - last_report)) -ge 300 ]; then
      last_report="${now}"
      printf '   %s %s\n' "$(date -u +%H:%M:%S)" "$(grep -a -o '^\[[0-9]*/[0-9]*\]' "${log}" | tail -1 || true)"
    fi
    sleep 10
  done
  status=0
  wait "${pid}" || status=$?
}

# 先用 -k 0 编补丁改过的文件：接口对不上时一次报出全部错误，不必编几个小时才看到
# 第一个。通过后留下标记，后面的段不再重复；补丁变了是从头编，标记自然不在。
preflight_patched() {
  local marker="${out_dir}/relay-preflight.ok"
  if [ -f "${marker}" ]; then
    return 0
  fi
  local list="${out_dir}/relay-preflight.txt"
  (cd "${src}" && "${ninja}" -C "${out_rel}" -t compdb cxx objcxx cc objc) \
    | sed -n '/^\[/,$p' \
    | python3 "${here}/tools/ci/patched-objects.py" "${core}/patches" > "${list}"
  local objects=()
  local line
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [ -n "${line}" ]; then
      objects+=("${line}")
    fi
  done < "${list}"
  if [ "${#objects[@]}" -eq 0 ]; then
    die "没有找到补丁文件对应的编译目标"
  fi
  say "预检：先编补丁改过的 ${#objects[@]} 个文件"
  run_ninja -k 0 "${objects[@]}"
  if [ "${timed_out}" = 1 ]; then
    return 0
  fi
  if [ "${status}" -ne 0 ]; then
    echo "---- 预检错误 ----" >&2
    python3 "${here}/tools/ci/ninja-errors.py" "${log}" >&2 || true
    die "预检失败：补丁文件编译不过（退出码 ${status}）"
  fi
  say "预检通过"
  touch "${marker}"
}

cmd_build() {
  resolve_target "$1"
  local deadline="${2:?缺少截止时间（epoch 秒）}"
  setup_env
  [ -f "${out_dir}/build.ninja" ] || die "没有 ${out_dir}/build.ninja，先 prepare"

  local ninja="${src}/third_party/ninja/ninja"
  if [ "${target_os}" = "win" ]; then
    ninja="${src}/third_party/ninja/ninja.exe"
  fi
  local jobs_arg=()
  if [ -n "${XIUM_NINJA_JOBS:-}" ]; then
    jobs_arg=(-j "${XIUM_NINJA_JOBS}")
  fi

  local now
  now="$(date +%s)"
  local budget=$((deadline - now))
  if [ "${budget}" -le 300 ]; then
    die "剩余时间不足 5 分钟（${budget}s），本段不编"
  fi
  say "本段编译预算 $((budget / 60)) 分钟"

  local log="${out_dir}/relay-build.log"
  local timed_out=0
  local status=0
  preflight_patched
  if [ "${timed_out}" = 0 ]; then
    local ninja_targets=()
    set_ninja_targets
    run_ninja "${ninja_targets[@]}"
  fi

  local progress
  progress="$(grep -a -o '^\[[0-9]*/[0-9]*\]' "${log}" | tail -1 || true)"
  say "ninja 退出码 ${status}，进度 ${progress:-未知}"
  gh_summary "- ${target}：本段结束于 ${progress:-未知}（退出码 ${status}，超时停止=${timed_out}）"

  if [ "${timed_out}" = 1 ]; then
    gh_output finished false
    gh_output progress "${progress}"
    return 0
  fi
  if [ "${status}" -ne 0 ] || grep -a -qE 'FAILED: |ninja: build stopped' "${log}"; then
    echo "---- ninja 日志末尾 ----" >&2
    grep -a -v '^\[[0-9]*/[0-9]*\]' "${log}" | tail -150 >&2 || true
    die "编译失败（退出码 ${status}）"
  fi
  gh_output finished true
  gh_output progress "${progress}"
}

# 用 GNU tar：--remove-files 边打包边删，磁盘峰值约等于源码树本身，而不是两倍
gnu_tar() {
  if command -v gtar >/dev/null 2>&1; then
    echo gtar
  else
    echo tar
  fi
}

cmd_pack() {
  resolve_target "$1"
  local dir="${2:?缺少输出目录}"
  mkdir -p "${dir}"
  rm -f "${dir}"/state.tar.zst.*
  local tar_bin
  tar_bin="$(gnu_tar)"
  "${tar_bin}" --version | head -1
  say "打包源码树（$(du -sh "${src}" 2>/dev/null | cut -f1)）到 ${dir}"
  local start
  start="$(date +%s)"
  # 进度日志不进包：下一段会重新写；.git 只是空仓库，留着让 apply.sh 判断「已打过」
  "${tar_bin}" -C "${core}" --remove-files -cf - src \
    | zstd -T0 -3 -q \
    | split -b 1900m -a 3 - "${dir}/state.tar.zst."
  say "打包完成，用时 $(( $(date +%s) - start ))s，$(du -sh "${dir}" | cut -f1)，$(ls "${dir}" | wc -l | tr -d ' ') 个分卷"
}

cmd_unpack() {
  resolve_target "$1"
  local dir="${2:?缺少分卷目录}"
  ls "${dir}"/state.tar.zst.* >/dev/null 2>&1 || die "${dir} 里没有 state.tar.zst.* 分卷"
  rm -rf "${src}"
  mkdir -p "${core}"
  local tar_bin
  tar_bin="$(gnu_tar)"
  say "解包 $(du -sh "${dir}" | cut -f1) 到 ${src}"
  local start
  start="$(date +%s)"
  # 按顺序读一卷删一卷，磁盘峰值约等于解开后的源码树
  local part
  for part in $(ls "${dir}"/state.tar.zst.* | sort); do
    cat "${part}"
    rm -f "${part}"
  done | zstd -d -q | "${tar_bin}" -C "${core}" -xf -
  say "解包完成，用时 $(( $(date +%s) - start ))s"
  [ -f "${out_dir}/build.ninja" ] || die "解包后没有 ${out_dir}/build.ninja"
}

# 编完后只收集打包签名需要的文件，供下一个 job（有签名 secret 的那个）使用
cmd_product() {
  resolve_target "$1"
  local dir="${2:?缺少输出目录}"
  mkdir -p "${dir}"
  if [ "${target_os}" = "mac" ]; then
    [ -d "${out_dir}/XiumBrowser.app" ] || die "没有 ${out_dir}/XiumBrowser.app"
    [ -d "${out_dir}/XiumBrowser Packaging" ] || die "没有 ${out_dir}/XiumBrowser Packaging"
    say "收集 macOS 产物"
    # sign-core.sh 需要：app、Packaging 目录、生成的 entitlements，以及源码里的几份签名脚本
    (cd "${core}" && tar -cf "${dir}/product.tar" \
      "src/${out_rel}/XiumBrowser.app" \
      "src/${out_rel}/XiumBrowser Packaging" \
      "src/${out_rel}/gen/chrome/app-entitlements.plist" \
      "src/${out_rel}/args.gn" \
      src/chrome/installer/mac/sign_chrome.py \
      src/chrome/installer/mac/rebrand_chrome.py \
      src/chrome/installer/mac/universalizer.py \
      src/chrome/installer/mac/pkg-dmg \
      src/chrome/installer/mac/pkg_preinstall.in \
      src/chrome/installer/mac/pkg_postinstall.in \
      src/chrome/app/helper-gpu-entitlements.plist \
      src/chrome/app/helper-renderer-entitlements.plist \
      src/chrome/app/helper-plugin-entitlements.plist)
  else
    say "收集 Windows 产物（tools/release/pack-core-windows.sh）"
    # pack-core-windows.sh 按 core/CHROMIUM_VERSION 找 <版本>.manifest；以实际编译的版本为准
    if [ -f "${src}/.xium_chromium_version" ]; then
      cp "${src}/.xium_chromium_version" "${core}/CHROMIUM_VERSION"
    fi
    OUT_DIR="${out_dir}" DIST="${dir}" "${here}/tools/release/pack-core-windows.sh"
    rm -rf "${here}/dist-core"
  fi
  ls -la "${dir}"
}

cmd="${1:-}"
shift || true
case "${cmd}" in
  prepare)
    cmd_prepare "$@"
    ;;
  build)
    cmd_build "$@"
    ;;
  pack)
    cmd_pack "$@"
    ;;
  unpack)
    cmd_unpack "$@"
    ;;
  product)
    cmd_product "$@"
    ;;
  env)
    resolve_target "$1"
    setup_env
    ;;
  *)
    sed -n '2,20p' "$0"
    exit 2
    ;;
esac
