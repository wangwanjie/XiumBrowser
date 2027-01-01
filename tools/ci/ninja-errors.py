#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""从 ninja -k 0 的日志里整理编译错误：先列全部失败目标，再给每个目标的前几条错误。

一个头文件坏掉会让几十个文件各报二十条相同的错误，照原样截取前几百行，后面不相干的
错误就看不到了。

用法：ninja-errors.py <日志>
"""

import re
import sys

PER_TARGET = 6
CONTEXT = 5


def main():
    text = open(sys.argv[1], encoding="utf-8", errors="replace").read()
    # 每个失败目标从 FAILED: 开始，到下一条进度行或下一个 FAILED: 为止
    blocks = re.findall(r"(?ms)^FAILED: (.*?)$(.*?)(?=^\[\d+/\d+\]|^FAILED: |^ninja: |\Z)", text)
    print(f"失败目标 {len(blocks)} 个：")
    for name, _ in blocks:
        print(f"  {name.strip()}")
    for name, body in blocks:
        print(f"\n== {name.strip()}")
        lines = body.splitlines()
        errors = [i for i, l in enumerate(lines) if re.search(r"(?:^|[ :])(?:fatal )?error(?: [A-Z]+\d+)?:", l)]
        for i in errors[:PER_TARGET]:
            print("\n".join(l[:500] for l in lines[i:i + CONTEXT]))
        if len(errors) > PER_TARGET:
            print(f"  （另有 {len(errors) - PER_TARGET} 条）")
        if not errors:
            # 不是编译器报的错（脚本、资源），给出末尾几行。首行是命令本身，太长不印
            print("\n".join(l[:500] for l in lines[2:][-15:]))


if __name__ == "__main__":
    main()
