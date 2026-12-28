#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""列出补丁改过的源文件在本平台对应的目标文件，每行一个，供 ninja 先编。

ninja 按依赖顺序编译，遇到第一个错误就停。补丁改过的文件散在四五万个目标里，一个
接口改名要编几个小时才报出来，而且一次只报一个。先单独编它们，全部错误一次看全。

用法：<ninja -t compdb 的 JSON 走标准输入> patched-objects.py <core/patches 目录>
"""

import json
import os
import pathlib
import posixpath
import sys

SOURCES = (".cc", ".mm", ".c", ".m")


def main():
    patches = pathlib.Path(sys.argv[1])
    wanted = set()
    for patch in patches.glob("*.patch"):
        for line in patch.read_text(encoding="utf-8").splitlines():
            if line.startswith("+++ b/") and line.endswith(SOURCES):
                wanted.add(line[len("+++ b/"):])

    # file 相对 out 目录（../../a/b.cc）。只在别的平台编译的文件不会出现在这里。
    found = {}
    for entry in json.load(sys.stdin):
        name = entry["file"].replace("\\", "/")
        while name.startswith("../"):
            name = name[len("../"):]
        name = posixpath.normpath(name)
        if name in wanted:
            found.setdefault(name, entry["output"].replace("\\", "/"))

    for output in sorted(set(found.values())):
        print(output)
    skipped = sorted(wanted - set(found))
    print(f"补丁源文件 {len(wanted)} 个，本平台编译 {len(found)} 个", file=sys.stderr)
    if skipped:
        print("本平台不编译：" + "、".join(os.path.basename(s) for s in skipped),
              file=sys.stderr)


if __name__ == "__main__":
    main()
