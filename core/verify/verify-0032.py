#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright 2026 Bogdan Shapovalov and the Fury authors
"""The WebGPU adapter's feature set — narrowed, never widened.

`navigator.gpu.requestAdapter()` then `adapter.features` is a set of strings
that differs by GPU and driver, and it is read by exactly the scripts that read
the WebGL renderer string. A persona whose WebGL says NVIDIA while its WebGPU
feature set is this Mac's has described a machine that does not exist.

The direction is the whole design, and it is the same rule as fonts (0050),
voices (0041) and devices (0060): a feature may be HIDDEN, never invented.
Hiding one is honest in its consequences — a pipeline using it fails to create,
exactly as on hardware without it. Advertising one that is not there would fail
at draw time, in a way no real machine fails.

So the two claims that matter are a narrowing that works and a widening that is
refused.

Usage: core/verify/verify-0032.py <core binary>
"""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from harness import Claims, launch  # noqa: E402

CORE = sys.argv[1]

INVENTED = "xiumbrowser-nonexistent-feature"

READ = """
(async () => {
  if (!navigator.gpu) return JSON.stringify({error: 'no webgpu'});
  const a = await navigator.gpu.requestAdapter();
  if (!a) return JSON.stringify({error: 'no adapter'});
  const info = a.info || {};
  return JSON.stringify({
    features: Array.from(a.features).sort(),
    limits: {maxTextureDimension2D: a.limits.maxTextureDimension2D},
    vendor: info.vendor, architecture: info.architecture,
  });
})()
"""


def main():
    claims = Claims("0032 — WebGPU adapter features", CORE)

    with launch(CORE, None) as s:
        bare = json.loads(s.js(READ))
        if bare.get("error"):
            print(f"\nFAIL — {bare['error']}: this host exposes no WebGPU "
                  f"adapter, so nothing below would mean anything.")
            return 1
        print(f"  unconfigured: {len(bare['features'])} features")
        print(f"    {bare['features']}")

        if len(bare["features"]) < 2:
            print(f"\nFAIL — {len(bare['features'])} features is too few to "
                  f"narrow.")
            return 1

        claims.control(len(bare["features"]) >= 2,
                       f"an unconfigured build reports the machine's own "
                       f"{len(bare['features'])} features, so a shorter list "
                       f"below came from the config")

    # A machine with no adapter: null, and not the host's own behind its GPU.
    with launch(CORE, {"gpu": {"noWebgpuAdapter": True}}) as s:
        gone = s.js("navigator.gpu.requestAdapter().then((a) => a === null)")
        print(f"  no adapter configured, requestAdapter() is null: {gone}")
        claims.check(gone is True, f"a persona with no WebGPU adapter answers null (got {gone})")

    keep = bare["features"][:2]
    with launch(CORE, {"gpu": {"webgpu": {"features": keep}}}) as s:
        got = json.loads(s.js(READ))
        print(f"  narrowed to {keep}: {got['features']}")
        # core-features-and-limits 不受名单约束：每个核心 adapter 都有它，
        # device.features 也必然带它，隐藏掉就成了 adapter 少于自己的 device。
        want = sorted(set(keep) | ({"core-features-and-limits"} & set(bare["features"])))
        claims.check(got["features"] == want,
                     f"the adapter reports the two asked for, and the core "
                     f"feature no adapter lacks "
                     f"(got {got['features']})")
        claims.check(len(got["features"]) < len(bare["features"]),
                     f"which is fewer than the hardware has "
                     f"({len(got['features'])} of {len(bare['features'])})")
        claims.check(got["limits"]["maxTextureDimension2D"]
                     == bare["limits"]["maxTextureDimension2D"],
                     "and the limits are untouched — this patch narrows the "
                     "feature set, and says so")

    # 上限只收窄 adapter；device 没有申请时仍是规范默认值，并且真的能用。
    limits = {"maxTextureDimension2D": 12288, "maxBufferSize": 2 ** 52}
    with launch(CORE, {"gpu": {"webgpu": {"limits": limits}}}) as s:
        lim = json.loads(s.js("""(async () => {
          const a = await navigator.gpu.requestAdapter();
          const d = await a.requestDevice();
          const big = await (await navigator.gpu.requestAdapter()).requestDevice({requiredLimits:
            {maxTextureDimension2D: a.limits.maxTextureDimension2D,
             maxBufferSize: a.limits.maxBufferSize}}).then(() => true, e => String(e));
          return JSON.stringify({adapter: a.limits.maxTextureDimension2D,
            device: d.limits.maxTextureDimension2D, buffer: a.limits.maxBufferSize, big});
        })()"""))
        claims.check(lim["adapter"] == 12288, f"adapter 的上限取 persona 的值（{lim['adapter']}）")
        claims.check(lim["device"] == 8192, f"默认 device 仍是规范默认值 8192（{lim['device']}）")
        claims.check(lim["buffer"] < 2 ** 52, f"高于本机的上限不会声明出去（{lim['buffer']}）")
        claims.check(lim["big"] is True, f"按 adapter 声明的上限申请 device 能成功（{lim['big']}）")

    # The direction that must not work.
    widened = bare["features"] + [INVENTED]
    with launch(CORE, {"gpu": {"webgpu": {"features": widened}}}) as s:
        more = json.loads(s.js(READ))
        print(f"  asked for an invented feature: {len(more['features'])} features")
        claims.check(INVENTED not in more["features"],
                     f"a feature the hardware does not have is NOT invented — "
                     f"it would fail at draw time in a way no real machine "
                     f"fails (got {more['features']})")
        claims.check(more["features"] == bare["features"],
                     f"and asking for everything the machine has plus one "
                     f"leaves the real list untouched "
                     f"({len(more['features'])} of {len(bare['features'])})")

    return claims.done()


if __name__ == "__main__":
    sys.exit(main())
