#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""流式下载并解开 Chromium 源码包（Windows 用）。

Git Bash 的 tar 在 Windows 上建不了符号链接，遇到源码包里的一百来个链接会报错；
这里边下载边解压（不落地 1 GB 的压缩包），去掉顶层 chromium-<版本>/ 目录，
链接在最后统一换成目标文件的副本（目标是目录的链接都在测试数据里，直接跳过）。

用法：extract-tarball.py <url> <目标目录>
"""

import os
import shutil
import sys
import tarfile
import time
import urllib.request


def strip_first(name):
    parts = name.split("/", 1)
    return parts[1] if len(parts) > 1 else ""


def main():
    url, dest = sys.argv[1], os.path.abspath(sys.argv[2])
    os.makedirs(dest, exist_ok=True)
    req = urllib.request.Request(url, headers={"User-Agent": "xiumbrowser-ci"})
    links = []
    count = 0
    start = time.time()
    with urllib.request.urlopen(req, timeout=600) as resp:
        with tarfile.open(fileobj=resp, mode="r|xz") as tar:
            for m in tar:
                rel = strip_first(m.name)
                if not rel:
                    continue
                m.name = rel
                if m.issym() or m.islnk():
                    links.append((rel, m.linkname, m.issym()))
                    continue
                if hasattr(tarfile, "tar_filter"):
                    tar.extract(m, dest, filter="tar")
                else:
                    tar.extract(m, dest)
                count += 1
                if count % 50000 == 0:
                    print(f"   {count} 个文件，{time.time() - start:.0f}s", flush=True)
    copied = 0
    for rel, linkname, is_sym in links:
        target = os.path.join(dest, rel)
        if is_sym:
            source = os.path.normpath(os.path.join(os.path.dirname(target), linkname))
        else:
            source = os.path.join(dest, strip_first(linkname))
        if os.path.isfile(source):
            os.makedirs(os.path.dirname(target), exist_ok=True)
            shutil.copy2(source, target)
            copied += 1
    print(f"==> 解包完成：{count} 个文件，{copied}/{len(links)} 个链接换成副本，{time.time() - start:.0f}s", flush=True)


if __name__ == "__main__":
    main()
