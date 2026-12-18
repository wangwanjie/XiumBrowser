#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""生成 Tauri 在线更新源 latest.json（三个平台）。

与 tools/release/updater-feed.sh 的格式相同，多了 darwin-x86_64。每个平台的更新包
和它的 .sig 都必须在 --dir 里，缺一个就失败：少了哪个平台，那个平台的客户端就会
在检查更新时报错，而不是安静地停在旧版本。

用法：updater-feed.py --dir dist --version 0.10.2 --base <release 下载地址前缀> --notes <说明地址>
"""

import argparse
import datetime
import json
import os
import sys


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", required=True)
    ap.add_argument("--version", required=True)
    ap.add_argument("--base", required=True, help="如 https://github.com/o/r/releases/download/v1.2.3")
    ap.add_argument("--notes", default="")
    args = ap.parse_args()

    v = args.version
    # Tauri 的平台键 → release 里的资产名
    assets = {
        "darwin-aarch64": f"xiumbrowser-{v}-macos-arm64.app.tar.gz",
        "darwin-x86_64": f"xiumbrowser-{v}-macos-x86_64.app.tar.gz",
        "windows-x86_64": f"xiumbrowser-{v}-windows-x64-setup.exe",
    }
    platforms = {}
    missing = []
    for key, name in assets.items():
        path = os.path.join(args.dir, name)
        sig = path + ".sig"
        if not os.path.isfile(path):
            missing.append(name)
            continue
        if not os.path.isfile(sig):
            missing.append(name + ".sig")
            continue
        with open(sig, encoding="utf-8") as f:
            signature = f.read().strip()
        platforms[key] = {"signature": signature, "url": f"{args.base}/{name}"}
    if missing:
        print("!! 生成 latest.json 缺少：\n   " + "\n   ".join(missing), file=sys.stderr)
        return 1

    feed = {
        "version": v,
        "notes": args.notes,
        "pub_date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "platforms": platforms,
    }
    out = os.path.join(args.dir, "latest.json")
    with open(out, "w", encoding="utf-8") as f:
        json.dump(feed, f, indent=2)
        f.write("\n")
    print(f"==> 写入 {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
