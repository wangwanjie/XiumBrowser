#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Client Hints 请求头与同名的 JS 属性必须给出同一个值。

服务器回一个 Accept-CH，浏览器之后的请求就会带上 Device-Memory、DPR、RTT、
Downlink、ECT。它们在 //content（导航）和 Blink（子资源）里各算各的，都不经过
navigator 的 getter：补丁只改 JS 时，头里仍是本机的内存和网络估计。

  * 导航请求、子资源请求的头都等于配置值，也等于页面里读到的值。
  * 对照：不带配置时报的是本机值。

用法：core/verify/verify-0124.py <core>
"""

import http.server
import json
import os
import sys
import threading

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from harness import Claims, launch  # noqa: E402

CORE = sys.argv[1]
HINTS = ["Sec-CH-Device-Memory", "Device-Memory", "Sec-CH-DPR", "DPR",
         "RTT", "Downlink", "ECT"]
CONFIG = {
    "navigator": {"deviceMemory": 4},
    "screen": {"devicePixelRatio": 1.25},
    "netinfo": {"effectiveType": "3g", "downlink": 1.35, "rtt": 350, "saveData": False},
}
WANT = {"Sec-CH-Device-Memory": 4, "Device-Memory": 4, "Sec-CH-DPR": 1.25,
        "DPR": 1.25, "RTT": 350, "Downlink": 1.35, "ECT": "3g"}
SEEN = {}


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        SEEN[self.path] = {h: self.headers.get(h) for h in HINTS}
        body = b"<!doctype html><title>hints</title>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Accept-CH", ", ".join(HINTS))
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


READ = """(async () => {
  await fetch('/sub', {cache: 'no-store'});
  await new Promise(r => { const f = document.createElement('iframe');
    f.src = '/nav'; f.onload = r; document.documentElement.append(f); });
  const c = navigator.connection;
  return JSON.stringify({m: navigator.deviceMemory, d: devicePixelRatio,
    r: c.rtt, l: c.downlink, e: c.effectiveType});
})()"""


def ask(config, page):
    SEEN.clear()
    with launch(CORE, config, page=page) as s:
        # 第一次加载只是收到 Accept-CH，第二次导航才会带头
        s.ws.call("Page.navigate", {"url": page + "again"}, session=s.session)
        s.js("new Promise(r => setTimeout(r, 1200))")
        js = json.loads(s.js(READ))
    return js, {k: dict(v) for k, v in SEEN.items()}


def same(value, want):
    if value is None:
        return False
    return value == want if isinstance(want, str) else abs(float(value) - want) < 1e-6


def main():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    page = f"http://127.0.0.1:{server.server_port}/"
    claims = Claims("0124 — Client Hints 请求头与 JS 同值", CORE)

    js, seen = ask(CONFIG, page)
    claims.check(js == {"m": 4, "d": 1.25, "r": 350, "l": 1.35, "e": "3g"},
                 f"页面读到的是配置值（{js}）")
    for path, what in (("/again", "顶层导航"), ("/nav", "iframe 导航"), ("/sub", "子资源请求")):
        got = seen.get(path, {})
        bad = {h: got.get(h) for h in HINTS if not same(got.get(h), WANT[h])}
        claims.check(not bad, f"{what}的七个头都等于配置值" + (f"，不符：{bad}" if bad else ""))

    bare_js, bare = ask(None, page)
    claims.control(bare_js["m"] != 4 and not same(bare["/again"]["Sec-CH-Device-Memory"], 4),
                   f"不带配置时报本机内存（JS {bare_js['m']}，头 {bare['/again']['Sec-CH-Device-Memory']}）")
    return claims.done()


if __name__ == "__main__":
    sys.exit(main())
