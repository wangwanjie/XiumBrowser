#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""给 Chromium 官方源码包补齐编译所需、但源码包里没有的二进制依赖。

官方源码包（chromium-<版本>[-lite].tar.xz）是在 Linux 上导出的，按平台下载的东西
一概不带：clang、rust 工具链、gn、ninja、Node 二进制、dsymutil、rc.exe 和 macOS /
Windows 的 PGO 配置文件。gclient 的检出靠 DEPS 里的 gcs / cipd 依赖和 hooks 拿这些，
而源码包没有 .gclient，也不能跑 gclient sync。

这里直接读源码包自带的 DEPS，按目标平台挑出那几项，从同样的公开地址下载：
  - gcs 依赖：https://storage.googleapis.com/<bucket>/<object>，按 DEPS 里的 sha256 校验
  - cipd 依赖：https://chrome-infra-packages.appspot.com/dl/<package>/+/<version>
  - sha1 钩子（dsymutil、rc）：https://storage.googleapis.com/<bucket>/<sha1>
  - PGO：chrome/build/<target>.pgo.txt 指定的文件，来自 chromium-optimization-profiles

版本全部取自 DEPS，所以上游一升级，这里不用改任何版本号。

用法：
  chromium-tarball-deps.py --src core/src --target-os mac --target-cpu arm64
"""

import argparse
import hashlib
import io
import os
import platform
import shutil
import stat
import subprocess
import sys
import tarfile
import time
import urllib.request
import zipfile

GCS = "https://storage.googleapis.com"
CIPD = "https://chrome-infra-packages.appspot.com/dl"

# 按条件取 DEPS 里全部 gcs / cipd 依赖，只排除下面这些与编译 chrome 无关的：测试数据、
# 其他平台的工具、更新器与企业组件的预编译包、远程编译 / 测试基础设施。
# 起初只按白名单取，结果每轮 CI 都会在 gn gen 或 ninja 时撞上一个新漏掉的依赖
# （自带 CPython、angle-metal 着色器缓存……），所以改成黑名单。
SKIPPED = (
    "src/base/tracing/test/",
    "src/buildtools/reclient",
    "src/buildtools/linux64",
    "src/buildtools/mac-format",
    "src/buildtools/mac_arm64-format",
    "src/buildtools/win-format",
    "src/chrome/test/",
    "src/components/variations/test_data/",
    "src/content/test/",
    "src/third_party/apache-",
    "src/third_party/blink/renderer/core/css/perftest_data",
    "src/third_party/cpython3/linux-amd64",
    "src/third_party/dawn/third_party/ninja",
    "src/third_party/dawn/tools/",
    "src/third_party/enterprise_companion/",
    "src/third_party/js_code_coverage/",
    "src/third_party/node/linux",
    "src/third_party/opus/tests/",
    "src/third_party/screen-ai/",
    "src/third_party/siso/",
    "src/third_party/test_fonts/",
    "src/third_party/typescript/linux-amd64/",
    "src/third_party/updater/",
    "src/tools/luci-go",
    "src/tools/perf/",
    "src/tools/resultdb",
    "src/tools/skia_goldctl/",
)


def wanted(path):
    if path.startswith(SKIPPED):
        return False
    # 子项目（angle、dawn 等）里的测试数据与性能回放（angle/traces 还是受限包，匿名下载 403）
    parts = path.split("/")
    return not any(p in ("test", "tests", "testing", "traces", "perf_tests", "webgpu-cts") for p in parts)




def log(msg):
    print(f"==> {msg}", flush=True)


def host_info():
    """返回 (host_os, host_cpu)，取值与 gclient 的同名变量一致。"""
    system = platform.system()
    if system == "Darwin":
        host_os = "mac"
    elif system == "Windows" or system.startswith(("MINGW", "MSYS", "CYGWIN")):
        host_os = "win"
    else:
        host_os = "linux"
    machine = platform.machine().lower()
    if machine in ("arm64", "aarch64"):
        host_cpu = "arm64"
    else:
        host_cpu = "x64"
    return host_os, host_cpu


class Missing(dict):
    """DEPS 条件里没定义的变量一律当 False，和 gclient 的默认行为一致。"""

    def __missing__(self, key):
        return False


def load_deps(directory, parent_vars=None):
    """执行一个 DEPS 文件。子项目的 DEPS 里 Var() 找不到时回落到父项目的变量。"""
    path = os.path.join(directory, "DEPS")
    with open(path, encoding="utf-8") as f:
        code = f.read()
    scope = {}

    def var(name):
        own = scope.get("vars", {})
        if name in own:
            return own[name]
        return (parent_vars or {})[name]

    def str_(value):
        return value

    scope.update({"Var": var, "Str": str_})
    exec(compile(code, path, "exec"), scope)
    return scope


def to_bool(value):
    if isinstance(value, str) and value in ("True", "False"):
        return value == "True"
    return value


def make_env(deps_scope, host_os, host_cpu, target_os):
    env = Missing()
    for key, value in deps_scope.get("vars", {}).items():
        env[key] = to_bool(value)
    env.update({
        "host_os": host_os,
        "host_cpu": host_cpu,
        "checkout_mac": target_os == "mac",
        "checkout_win": target_os == "win",
        "checkout_linux": False,
        "checkout_android": False,
        "checkout_ios": False,
        "checkout_fuchsia": False,
        "checkout_chromeos": False,
        "checkout_pgo_profiles": True,
        "non_git_source": True,
    })
    return env


def cond_ok(cond, env):
    if not cond:
        return True
    return bool(eval(cond, {"__builtins__": {}}, env))


DRY_RUN = False


class DryRun(Exception):
    """--dry-run 时代替真正的下载，只把要下载的地址打印出来。"""


def fetch(url, retries=5):
    """下载并返回字节；网络抖动时退避重试。"""
    if DRY_RUN:
        print(f"   [dry-run] {url}", flush=True)
        raise DryRun()
    delay = 5
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "xiumbrowser-ci"})
            with urllib.request.urlopen(req, timeout=300) as resp:
                return resp.read()
        except Exception as exc:  # noqa: BLE001 - 任何网络错误都重试
            if attempt == retries:
                raise RuntimeError(f"下载失败：{url}: {exc}") from exc
            print(f"   下载出错（第 {attempt} 次）：{exc}，{delay}s 后重试", flush=True)
            time.sleep(delay)
            delay *= 2
    raise AssertionError("unreachable")


def safe_extract_tar(data, dest):
    """解压 tar 包，保留权限和修改时间；Windows 上把符号链接换成实体文件。"""
    os.makedirs(dest, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        members = tar.getmembers()
        links = []
        for m in members:
            if m.issym() or m.islnk():
                links.append(m)
                continue
            # Python 3.12+ 要求显式给 filter；旧版本没有这个参数
            if hasattr(tarfile, "tar_filter"):
                tar.extract(m, dest, filter="tar")
            else:
                tar.extract(m, dest)
        for m in links:
            target = os.path.join(dest, m.name)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            if os.path.lexists(target):
                os.remove(target)
            if os.name == "nt":
                # 链接目标相对链接本身所在目录（软链接）或相对包根目录（硬链接）
                if m.issym():
                    source = os.path.normpath(os.path.join(os.path.dirname(target), m.linkname))
                else:
                    source = os.path.join(dest, m.linkname)
                if os.path.isfile(source):
                    shutil.copy2(source, target)
            elif m.issym():
                os.symlink(m.linkname, target)
            else:
                os.link(os.path.join(dest, m.linkname), target)


def extract_zip(data, dest):
    """cipd 包是 zip；zipfile 不还原权限和时间，这里手动补上。"""
    os.makedirs(dest, exist_ok=True)
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        for info in zf.infolist():
            if info.filename.startswith(".cipdpkg/"):
                continue
            path = zf.extract(info, dest)
            mode = (info.external_attr >> 16) & 0o777
            if mode:
                os.chmod(path, mode)
            elif not info.is_dir():
                # cipd 的 zip 有时不带权限位，可执行文件按名字补 +x
                base = os.path.basename(path)
                if base in ("gn", "ninja", "node", "dsymutil") or "." not in base:
                    os.chmod(path, 0o755)
            # 固定成 zip 里记录的时间，接力续编时不会因为重新下载而触发重编
            ts = time.mktime(info.date_time + (0, 0, -1)) if info.date_time[0] > 1980 else 315532800
            os.utime(path, (ts, ts))


def stamp_path(dest):
    return os.path.join(dest, ".xium_ci_stamp")


def already(dest, key):
    try:
        with open(stamp_path(dest), encoding="utf-8") as f:
            return key in f.read().splitlines()
    except OSError:
        return False


def mark(dest, key):
    with open(stamp_path(dest), "a", encoding="utf-8") as f:
        f.write(key + "\n")


def gcs_dep(root, path, dep, env):
    dest = os.path.join(root, path)
    bucket = dep["bucket"]
    for obj in dep.get("objects", []):
        if not cond_ok(obj.get("condition"), env):
            continue
        name = obj["object_name"]
        key = f"gcs:{bucket}/{name}"
        if already(dest, key):
            log(f"{path}: {name} 已存在")
            continue
        log(f"{path}: 下载 {name}（{obj.get('size_bytes', 0) / 1e6:.0f} MB）")
        try:
            data = fetch(f"{GCS}/{bucket}/{name}")
        except DryRun:
            continue
        digest = hashlib.sha256(data).hexdigest()
        if obj.get("sha256sum") and digest != obj["sha256sum"]:
            raise RuntimeError(f"{name} 的 sha256 不符：{digest} != {obj['sha256sum']}")
        if tarfile.is_tarfile(io.BytesIO(data)):
            safe_extract_tar(data, dest)
        else:
            os.makedirs(dest, exist_ok=True)
            out = os.path.join(dest, obj.get("output_file") or os.path.basename(name))
            with open(out, "wb") as f:
                f.write(data)
            os.chmod(out, 0o755)
        mark(dest, key)


def cipd_platform(host_os, host_cpu):
    os_name = {"mac": "mac", "win": "windows", "linux": "linux"}[host_os]
    arch = "arm64" if host_cpu == "arm64" else "amd64"
    return f"{os_name}-{arch}", arch


def cipd_dep(root, path, dep, env, host_os, host_cpu):
    dest = os.path.join(root, path)
    plat, arch = cipd_platform(host_os, host_cpu)
    for pkg in dep.get("packages", []):
        if not cond_ok(pkg.get("condition"), env):
            continue
        name = pkg["package"].replace("${{platform}}", plat).replace("${{arch}}", arch)
        version = pkg["version"]
        key = f"cipd:{name}@{version}"
        if already(dest, key):
            log(f"{path}: {name} 已存在")
            continue
        log(f"{path}: 下载 cipd {name} {version}")
        try:
            data = fetch(f"{CIPD}/{name}/+/{version}")
        except DryRun:
            continue
        extract_zip(data, dest)
        mark(dest, key)


def sha1_download(root, sha1_file, bucket, output):
    """仿 download_from_google_storage.py -s：.sha1 里是对象名，下载后校验 sha1。"""
    sha1_path = os.path.join(root, sha1_file)
    if not os.path.isfile(sha1_path):
        log(f"跳过：没有 {sha1_file}")
        return
    with open(sha1_path, encoding="utf-8") as f:
        sha1 = f.read().strip()
    out = os.path.join(root, output)
    if os.path.isfile(out):
        with open(out, "rb") as f:
            if hashlib.sha1(f.read()).hexdigest() == sha1:
                log(f"{output} 已存在")
                return
    log(f"下载 {output}")
    data = fetch(f"{GCS}/{bucket}/{sha1}")
    if hashlib.sha1(data).hexdigest() != sha1:
        raise RuntimeError(f"{output} 的 sha1 不符")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "wb") as f:
        f.write(data)
    os.chmod(out, 0o755)


def pgo_profile(root, target):
    """仿 tools/update_pgo_profiles.py update：读 <target>.pgo.txt，把配置文件放进 pgo_profiles/。"""
    txt = os.path.join(root, "src/chrome/build", f"{target}.pgo.txt")
    if not os.path.isfile(txt):
        raise RuntimeError(f"没有 {txt}：这个 Chromium 版本不提供 {target} 的 PGO 配置")
    with open(txt, encoding="utf-8") as f:
        name = f.read().strip()
    out_dir = os.path.join(root, "src/chrome/build/pgo_profiles")
    out = os.path.join(out_dir, name)
    if os.path.isfile(out) and os.path.getsize(out) > 0:
        log(f"PGO {name} 已存在")
        return
    log(f"下载 PGO 配置 {name}")
    data = fetch(f"{GCS}/chromium-optimization-profiles/pgo_profiles/{name}")
    os.makedirs(out_dir, exist_ok=True)
    with open(out, "wb") as f:
        f.write(data)


def git_dep(root, path, url):
    """源码包是在 Linux 上导出的，只在 Windows / macOS 检出的 git 依赖（gperf、perl、
    microsoft_dxheaders 等）不在包里，按 DEPS 钉住的提交浅拉取。"""
    dest = os.path.join(root, path)
    repo, _, rev = url.partition("@")
    key = f"git:{repo}@{rev}"
    if already(dest, key):
        log(f"{path}: 已存在")
        return
    log(f"{path}: git 拉取 {repo} @ {rev[:12]}")
    if DRY_RUN:
        return
    os.makedirs(dest, exist_ok=True)

    def git(*args):
        subprocess.run(["git", "-C", dest, *args], check=True)

    if not os.path.isdir(os.path.join(dest, ".git")):
        git("init", "-q")
    for attempt in range(1, 6):
        try:
            git("fetch", "-q", "--depth", "1", repo, rev)
            break
        except subprocess.CalledProcessError:
            if attempt == 5:
                raise RuntimeError(f"拉取失败：{repo}@{rev}")
            time.sleep(10 * attempt)
    git("checkout", "-q", "-f", "FETCH_HEAD")
    mark(dest, key)


def fetch_deps(root, scope, env, prefix, host_os, host_cpu, depth):
    """下载一个 DEPS 里需要的 gcs / cipd 依赖，再递归处理它的 recursedeps。

    子项目（如 devtools-frontend）自己的 DEPS 里也有二进制依赖，devtools 的 esbuild 就在那里。
    gclient 的规则：子项目 use_relative_paths 时路径相对子项目目录；变量以父项目为准。
    """
    relative = bool(scope.get("use_relative_paths"))
    for path, dep in scope.get("deps", {}).items():
        full = os.path.join(prefix, path).replace("\\", "/") if (prefix and relative) else path
        if not isinstance(dep, dict) or not wanted(full):
            continue
        if not cond_ok(dep.get("condition"), env):
            continue
        kind = dep.get("dep_type")
        try:
            if depth == 0 and "url" in dep and "dep_type" not in dep:
                # 只补按平台条件检出的 git 依赖；无条件的那些源码包里本来就有
                cond = dep.get("condition", "")
                if ("checkout_win" in cond or "checkout_mac" in cond) and "internal" not in cond:
                    git_dep(root, full, dep["url"])
            elif kind == "gcs":
                gcs_dep(root, full, dep, env)
            elif kind == "cipd":
                cipd_dep(root, full, dep, env, host_os, host_cpu)
        except RuntimeError as exc:
            # 主 DEPS 的依赖必须齐；子项目的依赖多是它自己的开发工具，下不到时记下继续，
            # 真缺了 ninja 会在编译时指出来
            if depth == 0:
                raise
            print(f"!! 跳过子项目依赖 {full}：{exc}", flush=True)
    if depth >= 2:
        return
    for sub in scope.get("recursedeps", []):
        if isinstance(sub, (list, tuple)):
            sub = sub[0]
        sub_full = os.path.join(prefix, sub).replace("\\", "/") if (prefix and relative) else sub
        sub_dir = os.path.join(root, sub_full)
        if not wanted(sub_full) or not os.path.isfile(os.path.join(sub_dir, "DEPS")):
            continue
        log(f"子项目 {sub_full}")
        sub_scope = load_deps(sub_dir, parent_vars=dict(env))
        sub_env = Missing()
        for key, value in sub_scope.get("vars", {}).items():
            sub_env[key] = to_bool(value)
        # 父项目的变量（含 build_with_chromium、host_os 等）覆盖子项目的默认值
        sub_env.update(env)
        fetch_deps(root, sub_scope, sub_env, sub_full, host_os, host_cpu, depth + 1)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--src", required=True, help="Chromium 源码目录（含 DEPS）")
    ap.add_argument("--target-os", required=True, choices=["mac", "win"])
    ap.add_argument("--target-cpu", required=True, choices=["arm64", "x64"])
    ap.add_argument("--dry-run", action="store_true", help="只列出要下载的地址")
    args = ap.parse_args()
    global DRY_RUN
    DRY_RUN = args.dry_run

    src = os.path.abspath(args.src)
    # DEPS 里的路径都以 "src/" 开头，以源码目录的上一级为根
    root = os.path.dirname(src)
    if os.path.basename(src) != "src":
        raise SystemExit("!! --src 必须是名为 src 的目录（DEPS 里的路径以 src/ 开头）")

    host_os, host_cpu = host_info()
    log(f"宿主 {host_os}-{host_cpu}，目标 {args.target_os}-{args.target_cpu}")
    scope = load_deps(src)
    env = make_env(scope, host_os, host_cpu, args.target_os)

    fetch_deps(root, scope, env, "", host_os, host_cpu, depth=0)

    if DRY_RUN:
        # dry-run 只演示依赖解析，后面的单文件下载和自检都需要真实文件
        return 0

    # hooks 里的单文件下载
    if host_os == "mac":
        sha1_download(root, f"src/tools/clang/dsymutil/bin/dsymutil.{host_cpu}.sha1",
                      "chromium-browser-clang", "src/tools/clang/dsymutil/bin/dsymutil")
    if host_os == "win":
        sha1_download(root, "src/build/toolchain/win/rc/win/rc.exe.sha1",
                      "chromium-browser-clang/rc", "src/build/toolchain/win/rc/win/rc.exe")

    # PGO：与 core/args 里的 chrome_pgo_phase = 2 对应
    if args.target_os == "mac":
        pgo_profile(root, "mac-arm" if args.target_cpu == "arm64" else "mac")
    else:
        pgo_profile(root, "win64")

    # 最基本的自检：缺了这几样，gn gen 会报出很难看懂的错
    exe = ".exe" if host_os == "win" else ""
    must = [
        f"src/third_party/llvm-build/Release+Asserts/bin/clang{'-cl' if host_os == 'win' else ''}{exe}",
        f"src/third_party/rust-toolchain/bin/rustc{exe}",
        f"src/buildtools/{'win' if host_os == 'win' else 'mac'}/gn{exe}",
        f"src/third_party/ninja/ninja{exe}",
        f"src/third_party/cpython3/host/bin/python3{exe}",
    ]
    bad = [p for p in must if not os.path.isfile(os.path.join(root, p))]
    if bad:
        raise SystemExit("!! 依赖下载后仍缺少：\n   " + "\n   ".join(bad))
    log("工具链齐了")


if __name__ == "__main__":
    sys.exit(main())
