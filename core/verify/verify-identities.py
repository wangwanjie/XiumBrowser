#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""恒等式：任何一台真实机器上的 Chrome 都必须成立的等式。

别的 verify 脚本问“补丁有没有生效”，这里问“补丁有没有破坏本该精确成立的关系”。
噪声只能改变机器之间本来就不同的值；已知答案的往返、左右声道相等、两条读取路径
一致这些关系与硬件无关，页面几行 JS 就能核对，一旦不成立就说明值被改过。

同一份断言可以直接拿真 Chrome 跑（第二个参数留空即不带配置），全部通过才说明
断言本身没写错。

用法：
  core/verify/verify-identities.py <core> [persona.json ...] [--seed=N ...]
  core/verify/verify-identities.py "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --bare
"""

import functools
import http.server
import json
import os
import subprocess
import sys
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from harness import Claims, launch  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(HERE))
CORE = sys.argv[1]
BARE = "--bare" in sys.argv[2:]
PERSONAS = [a for a in sys.argv[2:] if not a.startswith("--")]
SEEDS = [int(a[7:]) for a in sys.argv[2:] if a.startswith("--seed=")] or [424242]
DEFAULT_PERSONA = os.path.join(
    ROOT, "shared/personas/macos-15-m-series-1728x1117.json")

# 每条返回 {ok, detail}；异常也算不成立，并把原因带回来
CHECKS = {
    "WebGPU：默认 device.limits 是规范默认值，并且能按它创建纹理": """
      const a = await navigator.gpu.requestAdapter(), d = await a.requestDevice();
      const n = d.limits.maxTextureDimension2D;
      d.pushErrorScope('validation');
      d.createTexture({size: [n, 1], format: 'rgba8unorm', usage: 16});
      const e = await d.popErrorScope();
      return {ok: n === 8192 && !e, detail: [n, e && e.message.slice(0, 80)]};""",
    "WebGPU：能按 adapter 自己声明的上限申请 device": """
      const a = await navigator.gpu.requestAdapter();
      const want = {maxTextureDimension2D: a.limits.maxTextureDimension2D,
                    maxBufferSize: a.limits.maxBufferSize,
                    maxVertexAttributes: a.limits.maxVertexAttributes};
      const d = await a.requestDevice({requiredLimits: want});
      return {ok: Object.keys(want).every(k => d.limits[k] === want[k]), detail: want};""",
    "WebGPU：device.features 是 adapter.features 的子集，且含 core-features-and-limits": """
      const a = await navigator.gpu.requestAdapter(), d = await a.requestDevice();
      const extra = [...d.features].filter(f => !a.features.has(f));
      return {ok: !extra.length && a.features.has('core-features-and-limits'), detail: extra};""",
    "WebGL：SAMPLES / 各位深跟随上下文属性": """
      const mk = o => document.createElement('canvas').getContext('webgl', o);
      const q = g => [g.SAMPLES, g.SAMPLE_BUFFERS, g.DEPTH_BITS, g.STENCIL_BITS, g.ALPHA_BITS]
          .map(p => g.getParameter(p));
      const aa = q(mk({antialias: true, depth: true, stencil: false}));
      const no = q(mk({antialias: false, depth: false, stencil: true, alpha: false}));
      return {ok: aa[0] > 0 && aa[1] === 1 && aa[2] === 24 && aa[3] === 0 &&
                  no[0] === 0 && no[1] === 0 && no[2] === 0 && no[3] === 8, detail: [aa, no]};""",
    "WebGL：getSupportedExtensions 列出的扩展都拿得到": """
      const bad = [];
      for (const t of ['webgl', 'webgl2']) {
        const g = document.createElement('canvas').getContext(t);
        bad.push(...g.getSupportedExtensions().filter(n => !g.getExtension(n)));
      }
      return {ok: !bad.length, detail: bad};""",
    "WebGL：写进纹理的字节原样读回": """
      const g = document.createElement('canvas').getContext('webgl'), n = 64;
      const src = new Uint8Array(n * n * 4).map((_, i) => (i * 7919 + (i >> 3) * 31) & 255);
      const out = new Uint8Array(src.length);
      g.bindTexture(g.TEXTURE_2D, g.createTexture());
      const t = g.getParameter(g.TEXTURE_BINDING_2D);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, n, n, 0, g.RGBA, g.UNSIGNED_BYTE, src);
      g.bindFramebuffer(g.FRAMEBUFFER, g.createFramebuffer());
      g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, t, 0);
      g.readPixels(0, 0, n, n, g.RGBA, g.UNSIGNED_BYTE, out);
      const bad = out.reduce((c, v, i) => c + (v !== src[i]), 0);
      return {ok: bad === 0, detail: bad};""",
    "WebGL：整幅读、逐像素读、PBO 读三者一致": """
      const g = scene('webgl2'), n = 32, all = new Uint8Array(n * n * 4), px = new Uint8Array(4);
      g.readPixels(0, 0, n, n, g.RGBA, g.UNSIGNED_BYTE, all);
      let one = 0;
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
        g.readPixels(x, y, 1, 1, g.RGBA, g.UNSIGNED_BYTE, px);
        for (let c = 0; c < 4; c++) one += px[c] !== all[(y * n + x) * 4 + c];
      }
      g.bindBuffer(g.PIXEL_PACK_BUFFER, g.createBuffer());
      g.bufferData(g.PIXEL_PACK_BUFFER, all.length, g.STREAM_READ);
      g.readPixels(0, 0, n, n, g.RGBA, g.UNSIGNED_BYTE, 0);
      const pbo = new Uint8Array(all.length);
      g.getBufferSubData(g.PIXEL_PACK_BUFFER, 0, pbo);
      const p = pbo.reduce((c, v, i) => c + (v !== all[i]), 0);
      return {ok: !one && !p, detail: {one, pbo: p}};""",
    "WebGL：PACK_ROW_LENGTH 的行尾填充不被改写": """
      const g = scene('webgl2'), n = 32, row = 40;
      const plain = new Uint8Array(n * n * 4), out = new Uint8Array(row * n * 4).fill(77);
      g.readPixels(0, 0, n, n, g.RGBA, g.UNSIGNED_BYTE, plain);
      g.pixelStorei(g.PACK_ROW_LENGTH, row);
      g.readPixels(0, 0, n, n, g.RGBA, g.UNSIGNED_BYTE, out);
      let pad = 0, diff = 0;
      for (let y = 0; y < n; y++) for (let i = 0; i < row * 4; i++) {
        const v = out[y * row * 4 + i];
        if (i >= n * 4) pad += v !== 77; else diff += v !== plain[y * n * 4 + i];
      }
      return {ok: !pad && !diff, detail: {pad, diff}};""",
    "WebGL：子矩形读等于整幅读里的对应部分": """
      let bad = 0;
      for (const attrs of [{}, {premultipliedAlpha: false}, {alpha: false}]) {
        const g = scene('webgl', attrs), all = readGl(g);
        for (const [x, y, w, h] of [[0, 0, 32, 1], [3, 5, 7, 9], [10, 0, 1, 32], [31, 31, 1, 1], [1, 1, 30, 30]]) {
          const part = readGl(g, x, y, w, h);
          for (let r = 0; r < h; r++)
            bad += diff(part.subarray(r * w * 4, (r + 1) * w * 4),
                        all.subarray(((y + r) * 32 + x) * 4, ((y + r) * 32 + x + w) * 4));
        }
      }
      return {ok: !bad, detail: bad};""",
    "WebGL：越界读只写画布内的像素，PACK_SKIP_* 与对齐的空隙不动，PBO 与数组相同": """
      const g = scene('webgl2'), all = readGl(g), row = 41, skip = 3, down = 2;
      const run = (x, y, w, h) => {
        const size = (row * (h + down) + skip) * 4 + 16, out = new Uint8Array(size).fill(77);
        g.pixelStorei(g.PACK_ROW_LENGTH, row); g.pixelStorei(g.PACK_SKIP_PIXELS, skip);
        g.pixelStorei(g.PACK_SKIP_ROWS, down); g.pixelStorei(g.PACK_ALIGNMENT, 8);
        const stride = Math.ceil(row * 4 / 8) * 8, big = new Uint8Array(stride * (h + down) + 64).fill(77);
        g.readPixels(x, y, w, h, g.RGBA, g.UNSIGNED_BYTE, big);
        g.bindBuffer(g.PIXEL_PACK_BUFFER, g.createBuffer());
        g.bufferData(g.PIXEL_PACK_BUFFER, new Uint8Array(big.length).fill(77), g.STREAM_READ);
        g.readPixels(x, y, w, h, g.RGBA, g.UNSIGNED_BYTE, 0);
        const pbo = new Uint8Array(big.length); g.getBufferSubData(g.PIXEL_PACK_BUFFER, 0, pbo);
        g.bindBuffer(g.PIXEL_PACK_BUFFER, null);
        let bad = diff(big, pbo);
        const want = new Uint8Array(big.length).fill(77);
        for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
          const X = x + c, Y = y + r;
          if (X < 0 || Y < 0 || X > 31 || Y > 31) continue;
          want.set(all.subarray((Y * 32 + X) * 4, (Y * 32 + X) * 4 + 4), (r + down) * stride + (c + skip) * 4);
        }
        return bad + diff(big, want);
      };
      const bad = [run(0, 0, 32, 32), run(-4, -4, 20, 20), run(20, 20, 20, 20), run(5, 6, 9, 10), run(40, 0, 4, 4)];
      return {ok: bad.every(v => !v) && g.getError() === 0, detail: bad};""",
    "WebGL：非法的 PBO 读仍报 INVALID_OPERATION，且不写缓冲": """
      const g = scene('webgl2'), b = g.createBuffer(), errs = [];
      g.bindBuffer(g.PIXEL_PACK_BUFFER, b); g.bufferData(g.PIXEL_PACK_BUFFER, new Uint8Array(100).fill(9), g.STREAM_READ);
      g.readPixels(0, 0, 32, 32, g.RGBA, g.UNSIGNED_BYTE, 0); errs.push(g.getError());
      g.readPixels(0, 0, 4, 4, g.RGBA, g.UNSIGNED_BYTE, 60); errs.push(g.getError());
      const out = new Uint8Array(100); g.getBufferSubData(g.PIXEL_PACK_BUFFER, 0, out);
      return {ok: errs.every(e => e === 1282) && out.every(v => v === 9), detail: errs};""",
    "WebGL：预乘画布读出的 RGB 不超过 alpha": """
      let bad = 0; const a = readGl(scene('webgl'));
      for (let i = 0; i < a.length; i += 4) bad += Math.max(a[i], a[i + 1], a[i + 2]) > a[i + 3] + 1;
      return {ok: !bad, detail: bad};""",
    "WebGL：帧缓冲里 RGB 大于 alpha 的已知像素原样读回": """
      const g = document.createElement('canvas').getContext('webgl', {preserveDrawingBuffer: true});
      g.clearColor(1, .6, .2, 0); g.clear(g.COLOR_BUFFER_BIT);
      g.enable(g.SCISSOR_TEST); g.scissor(4, 4, 9, 9); g.clearColor(.2, 1, .4, 102 / 255); g.clear(g.COLOR_BUFFER_BIT);
      const a = readGl(g); let bad = 0;
      for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
        const inside = x > 3 && x < 13 && y > 3 && y < 13;
        bad += diff(a.subarray((y * 32 + x) * 4, (y * 32 + x) * 4 + 4), inside ? [51, 255, 102, 102] : [255, 153, 51, 0]);
      }
      return {ok: !bad, detail: bad};""",
    "WebGL：premultipliedAlpha:false 时着色器写的颜色不变，只有覆盖率在边缘变化": """
      const a = readGl(scene('webgl', {premultipliedAlpha: false, antialias: false})); let bad = 0;
      for (let i = 0; i < a.length; i += 4) bad += a[i + 3] !== 0 && a[i + 3] !== 255;
      return {ok: !bad, detail: bad};""",
    "WebGL：drawImage、toDataURL、toBlob、convertToBlob、createImageBitmap 与 readPixels 是同一幅画": """
      const detail = {};
      for (const [name, attrs] of [['alpha', {}], ['opaque', {alpha: false}], ['straight', {premultipliedAlpha: false}]]) {
        const g = scene('webgl2', attrs), c = g.canvas, bytes = readGl(g);
        const drawn = await viaBitmap(c);
        const im = new Image(); im.src = c.toDataURL(); await im.decode();
        const png = await new Promise(r => c.toBlob(r));
        const og = scene('webgl2', attrs, new OffscreenCanvas(32, 32));
        const d = [diff(await viaBitmap(im), drawn), diff(await viaBitmap(await decode(png)), drawn),
                   diff(await viaBitmap(await createImageBitmap(c)), drawn),
                   diff(await viaBitmap(await decode(await og.canvas.convertToBlob())), drawn),
                   diff(alphas(drawn), alphas(flip(bytes)))];
        // 不透明与直通时字节本身可比；预乘时由 getImageData 自己的除法换算
        const png8 = await straightOf(png), up = flip(bytes);
        if (name === 'opaque') d.push(diff(png8, up));
        if (name === 'straight') {
          let bad = 0;
          // 真 Chrome 在半透明像素上也经过一次预乘，按预乘后的值比
          for (let i = 0; i < up.length; i++) {
            const k = i % 4 === 3 ? 1 : up[i | 3] / 255;
            bad += Math.abs(png8[i] * k - up[i] * k) > 1.01;
          }
          d.push(bad);
        }
        if (name === 'alpha') {
          let bad = 0;
          for (let i = 0; i < up.length; i++) bad += Math.abs(Math.round(png8[i] * (i % 4 === 3 ? 255 : up[i | 3]) / 255) - up[i]) > 1;
          d.push(bad);
        }
        detail[name] = d;
      }
      return {ok: Object.values(detail).flat().every(v => !v), detail};""",
    "WebGL：Worker 里的 OffscreenCanvas 与主线程同一幅画": """
      const src = `${HELP}; onmessage = async () => { try {
          const g = scene('webgl', {}, new OffscreenCanvas(32, 32)), a = readGl(g);
          const b = await viaBitmap(g.canvas), c = await viaBitmap(await createImageBitmap(await g.canvas.convertToBlob()));
          postMessage([a, b, c]); } catch (e) { postMessage(String(e)); } }`;
      const w = new Worker(URL.createObjectURL(new Blob([src])));
      const got = await new Promise(r => { w.onmessage = e => r(e.data); w.postMessage(0); }); w.terminate();
      if (typeof got === 'string') return {ok: false, detail: got};
      const g = scene('webgl'), d = await viaBitmap(g.canvas);
      const r = [diff(got[0], readGl(g)), diff(got[1], d), diff(got[2], d)];
      return {ok: r.every(v => !v), detail: r};""",
    "WebGL：transferToImageBitmap 的位图画出来等于源画布": """
      const g = scene('webgl', {}, new OffscreenCanvas(32, 32)), a = await viaBitmap(g.canvas);
      const bad = diff(await viaBitmap(g.canvas.transferToImageBitmap()), a);
      return {ok: !bad, detail: bad};""",
    "WebGL：texImage2D(WebGL 画布) 与 VideoFrame(WebGL 画布) 等于源画布的 readPixels": """
      const s = scene('webgl'), a = flip(readGl(s)), up = src => {
        const g = document.createElement('canvas').getContext('webgl'), t = g.createTexture();
        g.bindTexture(g.TEXTURE_2D, t); g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, src);
        g.bindFramebuffer(g.FRAMEBUFFER, g.createFramebuffer());
        g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, t, 0);
        return readGl(g);
      };
      const v = new VideoFrame(s.canvas, {timestamp: 0});
      const d = [diff(up(s.canvas), a), diff(up(await createImageBitmap(s.canvas)), a), diff(up(v), a)];
      d.push(diff(await viaBitmap(v), await viaBitmap(s.canvas)));
      v.close(); return {ok: d.every(q => !q), detail: d};""",
    "WebGL：MAX_* 上限真能用": """
      const g = document.createElement('canvas').getContext('webgl2'), bad = [], q = p => g.getParameter(g[p]);
      g.bindTexture(g.TEXTURE_2D, g.createTexture());
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, q('MAX_TEXTURE_SIZE'), 1, 0, g.RGBA, g.UNSIGNED_BYTE, null);
      bad.push(g.getError());
      g.bindRenderbuffer(g.RENDERBUFFER, g.createRenderbuffer());
      g.renderbufferStorage(g.RENDERBUFFER, g.RGBA8, q('MAX_RENDERBUFFER_SIZE'), 1); bad.push(g.getError());
      const v = q('MAX_VIEWPORT_DIMS'); g.viewport(0, 0, v[0], v[1]);
      bad.push(...[...g.getParameter(g.VIEWPORT)].slice(2).map((x, i) => x - v[i]));
      const link = (vs, fs) => {
        const p = g.createProgram();
        for (const [t, s] of [[g.VERTEX_SHADER, vs], [g.FRAGMENT_SHADER, fs]]) {
          const o = g.createShader(t); g.shaderSource(o, s); g.compileShader(o); g.attachShader(p, o);
        }
        g.linkProgram(p); return g.getProgramParameter(p, g.LINK_STATUS) ? 0 : (g.getProgramInfoLog(p) || 'link');
      };
      const nv = q('MAX_VERTEX_UNIFORM_VECTORS'), nf = q('MAX_FRAGMENT_UNIFORM_VECTORS'), body = n =>
          `uniform vec4 u[${n}]; vec4 f() { vec4 s = vec4(0); for (int i = 0; i < ${n}; i++) { s += u[i]; } return s; }`;
      bad.push(link(body(nv) + 'void main(){gl_Position=f();}', 'precision mediump float;void main(){gl_FragColor=vec4(1);}'));
      bad.push(link('void main(){gl_Position=vec4(0);}', 'precision highp float;' + body(nf) + 'void main(){gl_FragColor=f();}'));
      return {ok: bad.every(x => !x), detail: bad};""",
    "2D：各种子矩形读等于整幅读的对应部分": """
      const x = text2d(), a = x.getImageData(0, 0, 64, 64).data; let bad = 0;
      for (const [X, Y, w, h] of [[0, 0, 64, 1], [5, 7, 11, 13], [63, 63, 1, 1], [20, 0, 1, 64], [-3, -3, 20, 20]]) {
        const p = x.getImageData(X, Y, w, h).data;
        for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
          const inside = X + c >= 0 && Y + r >= 0, at = ((Y + r) * 64 + X + c) * 4;
          bad += diff(p.subarray((r * w + c) * 4, (r * w + c) * 4 + 4), inside ? a.subarray(at, at + 4) : [0, 0, 0, 0]);
        }
      }
      return {ok: !bad, detail: bad};""",
    "2D：toDataURL、toBlob、convertToBlob、createImageBitmap、drawImage 与 getImageData 一致": """
      const x = text2d(), a = x.getImageData(0, 0, 64, 64).data, c = x.canvas;
      const read = s => { const y = new OffscreenCanvas(64, 64).getContext('2d'); y.drawImage(s, 0, 0);
                          return y.getImageData(0, 0, 64, 64).data; };
      const im = new Image(); im.src = c.toDataURL(); await im.decode();
      const png = await new Promise(r => c.toBlob(r)), o = new OffscreenCanvas(64, 64), y = o.getContext('2d');
      y.drawImage(c, 0, 0);
      const d = [read(im), read(await decode(png)), read(await createImageBitmap(c)), read(c),
                 read(await decode(await o.convertToBlob()))].map(q => diff(q, a));
      return {ok: d.every(v => !v), detail: d};""",
    "2D：画布导出的图解码后画回画布，读到的就是它自己（<img>、createImageBitmap(blob)、ImageDecoder）": """
      const x = text2d(), g = x.createRadialGradient(32, 32, 2, 32, 32, 30);
      g.addColorStop(0, '#f40'); g.addColorStop(1, 'rgba(0,80,255,.2)'); x.fillStyle = g; x.beginPath();
      x.arc(32, 32, 28.3, 0, 7); x.fill();
      const png = await new Promise(r => x.canvas.toBlob(r)), a = x.getImageData(0, 0, 64, 64).data;
      const read = s => { const y = new OffscreenCanvas(64, 64).getContext('2d'); y.drawImage(s, 0, 0);
                          return y.getImageData(0, 0, 64, 64).data; };
      const f = (await new ImageDecoder({data: await png.arrayBuffer(), type: 'image/png'}).decode()).image;
      const bytes = new Uint8Array(64 * 64 * 4); await f.copyTo(bytes, {format: 'RGBA', colorSpace: 'srgb'});
      const d = [read(await decode(png)), read(await createImageBitmap(png)), read(f),
                 read(await createImageBitmap(f)), bytes].map(q => diff(q, a));
      f.close(); return {ok: d.every(v => !v), detail: d};""",
    "2D：getImageData 往返经过不同画布与位图仍不变": """
      const x = text2d(), s = noise8(x), bmp = await createImageBitmap(s), out = [];
      const y = new OffscreenCanvas(64, 64).getContext('2d'); y.font = '40px serif'; y.fillText('Wg', 3, 40);
      y.globalCompositeOperation = 'copy'; y.drawImage(bmp, 0, 0);
      out.push(diff(y.getImageData(0, 0, 64, 64).data, s.data));
      const z = new OffscreenCanvas(64, 64).getContext('2d'); z.putImageData(s, 0, 0);
      out.push(diff(z.getImageData(0, 0, 64, 64).data, s.data));
      out.push(diff(z.getImageData(3, 4, 50, 9).data.subarray(0, 200), s.data.subarray((4 * 64 + 3) * 4, (4 * 64 + 53) * 4)));
      return {ok: out.every(v => !v), detail: out};""",
    "WebGPU：画布的 drawImage、toDataURL、toBlob、createImageBitmap 是同一幅画": """
      const dev = await (await navigator.gpu.requestAdapter()).requestDevice(), detail = {};
      for (const alphaMode of ['premultiplied', 'opaque']) {
        const c = document.createElement('canvas'); c.width = c.height = 32;
        const g = c.getContext('webgpu'), format = navigator.gpu.getPreferredCanvasFormat();
        g.configure({device: dev, format, alphaMode});
        const m = dev.createShaderModule({code: `
          struct O {@builtin(position) p: vec4f, @location(0) v: vec2f}
          @vertex fn vs(@builtin(vertex_index) i: u32) -> O {
            var a = array(vec2f(-.9,-.8), vec2f(.9,-.5), vec2f(.1,.9)); return O(vec4f(a[i],0,1), a[i]); }
          @fragment fn fs(o: O) -> @location(0) vec4f { return vec4f(o.v * .5 + .5, .4, 1); }`});
        const p = dev.createRenderPipeline({layout: 'auto', vertex: {module: m}, multisample: {count: 4},
                                            fragment: {module: m, targets: [{format}]}});
        const draw = () => {
          const ms = dev.createTexture({size: [32, 32], format, sampleCount: 4, usage: 16}), e = dev.createCommandEncoder();
          const r = e.beginRenderPass({colorAttachments: [{view: ms.createView(), resolveTarget: g.getCurrentTexture().createView(),
              loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0]}]});
          r.setPipeline(p); r.draw(3); r.end(); dev.queue.submit([e.finish()]);
        };
        draw(); const a = await viaBitmap(c);
        draw(); const im = new Image(); im.src = c.toDataURL(); await im.decode();
        draw(); const png = new Promise(r => c.toBlob(r));
        const bmp = createImageBitmap(c);
        detail[alphaMode] = [diff(await viaBitmap(im), a), diff(await viaBitmap(await decode(await png)), a),
                             diff(await viaBitmap(await bmp), a)];
      }
      return {ok: Object.values(detail).flat().every(v => !v), detail};""",
    "2D：画过字的画布清空后 putImageData 往返不变": """
      const x = text2d(), s = noise8(x);
      x.clearRect(0, 0, 64, 64); x.putImageData(s, 0, 0);
      const bad = x.getImageData(0, 0, 64, 64).data.reduce((c, v, i) => c + (v !== s.data[i]), 0);
      return {ok: bad === 0, detail: bad};""",
    "2D：getImageData 放回同一画布再读，结果不变": """
      const x = text2d(), a = x.getImageData(0, 0, 64, 64);
      x.putImageData(a, 0, 0);
      const bad = x.getImageData(0, 0, 64, 64).data.reduce((c, v, i) => c + (v !== a.data[i]), 0);
      return {ok: bad === 0, detail: bad};""",
    "2D：float16 读回量化后等于 8 位读回": """
      const x = text2d(), a = x.getImageData(0, 0, 64, 64).data;
      const f = x.getImageData(0, 0, 64, 64, {pixelFormat: 'rgba-float16'}).data;
      let bad = 0; for (let i = 0; i < a.length; i++) bad += Math.abs(f[i] * 255 - a[i]) > 0.75;
      return {ok: bad === 0, detail: bad};""",
    "2D：按 display-p3 读出再放进 sRGB 画布，alpha 不变、颜色只差换算的舍入": """
      const d = [];
      for (const bg of [true, false]) {
        const x = bg ? text2d() : new OffscreenCanvas(64, 64).getContext('2d', {willReadFrequently: true});
        if (!bg) { x.fillStyle = '#069'; x.font = '60px serif'; x.fillText('Wg', 0, 50); }
        const a = x.getImageData(0, 0, 64, 64).data, y = new OffscreenCanvas(64, 64).getContext('2d');
        y.putImageData(x.getImageData(0, 0, 64, 64, {colorSpace: 'display-p3'}), 0, 0);
        const b = y.getImageData(0, 0, 64, 64).data;
        // 低 alpha 处颜色经过预乘会差得多一些，真 Chrome 也是：颜色只在不透明画布上比
        d.push(diff(alphas(a), alphas(b)), bg ? diff(a, b, 2) : 0);
      }
      return {ok: d.every(q => !q), detail: d};""",
    "2D：VideoFrame 拷出的像素等于 getImageData": """
      const x = text2d(), a = x.getImageData(0, 0, 64, 64).data;
      const v = new VideoFrame(x.canvas, {timestamp: 0}), b = new Uint8Array(64 * 64 * 4);
      await v.copyTo(b, {format: 'RGBA', colorSpace: 'srgb'}); v.close();
      const bad = b.reduce((c, q, i) => c + (q !== a[i]), 0);
      return {ok: bad === 0, detail: bad};""",
    "半透明画布（2D、WebGL、不透明 WebGL）的 VideoFrame.copyTo 等于画布画出来的样子": """
      const x = new OffscreenCanvas(32, 32).getContext('2d'); x.fillStyle = 'rgba(200,100,30,.3)';
      x.font = '30px serif'; x.fillText('Wg', 0, 25); const d = [];
      for (const c of [x.canvas, scene('webgl').canvas, scene('webgl', {alpha: false}).canvas]) {
        const v = new VideoFrame(c, {timestamp: 0}), b = new Uint8Array(4096);
        await v.copyTo(b, {format: 'RGBA', colorSpace: 'srgb'}); v.close();
        d.push(diff(b, await viaBitmap(c)));
      }
      return {ok: d.every(q => !q), detail: d};""",
    "2D：texImage2D(画布) 后读回等于 getImageData": """
      const x = text2d(), a = x.getImageData(0, 0, 64, 64).data;
      const g = document.createElement('canvas').getContext('webgl');
      const t = g.createTexture(); g.bindTexture(g.TEXTURE_2D, t);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, x.canvas);
      g.bindFramebuffer(g.FRAMEBUFFER, g.createFramebuffer());
      g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, t, 0);
      const b = new Uint8Array(a.length); g.readPixels(0, 0, 64, 64, g.RGBA, g.UNSIGNED_BYTE, b);
      const bad = b.reduce((c, q, i) => c + (q !== a[i]), 0);
      return {ok: bad === 0, detail: bad};""",
    "2D：bitmaprenderer 转入已知像素后导出不变": """
      const s = noise8(text2d()), c = document.createElement('canvas'); c.width = c.height = 64;
      c.getContext('bitmaprenderer').transferFromImageBitmap(await createImageBitmap(s));
      const im = new Image(); im.src = c.toDataURL(); await im.decode();
      const x = new OffscreenCanvas(64, 64).getContext('2d'); x.drawImage(im, 0, 0);
      const bad = x.getImageData(0, 0, 64, 64).data.reduce((n, v, i) => n + (v !== s.data[i]), 0);
      return {ok: bad === 0, detail: bad};""",
    "音频：单声道进压缩器，左右声道逐位相等": """
      const b = await comp(0), L = b.getChannelData(0), R = b.getChannelData(1);
      const bad = L.reduce((c, v, i) => c + (v !== R[i]), 0);
      return {ok: bad === 0, detail: bad};""",
    "音频：未启动的 AudioContext 输出延迟为 0": """
      const c = new AudioContext(), v = c.outputLatency, s = c.state; await c.close();
      return {ok: s !== 'suspended' || v === 0, detail: [s, v]};""",
}

HELPERS = """
const scene = (type, attrs, canvas) => {
  const c = canvas || document.createElement('canvas'); c.width = c.height = 32;
  const g = c.getContext(type, {preserveDrawingBuffer: true, ...attrs});
  const sh = (t, s) => { const o = g.createShader(t); g.shaderSource(o, s); g.compileShader(o); return o; };
  const p = g.createProgram();
  g.attachShader(p, sh(g.VERTEX_SHADER, 'attribute vec2 a;varying vec2 v;void main(){v=a;gl_Position=vec4(a,0,1);}'));
  g.attachShader(p, sh(g.FRAGMENT_SHADER, 'precision mediump float;varying vec2 v;void main(){gl_FragColor=vec4(v*.5+.5,.4,1);}'));
  g.linkProgram(p); g.useProgram(p); g.bindBuffer(g.ARRAY_BUFFER, g.createBuffer());
  g.bufferData(g.ARRAY_BUFFER, new Float32Array([-.9,-.8,.9,-.5,.1,.9]), g.STATIC_DRAW);
  g.enableVertexAttribArray(0); g.vertexAttribPointer(0, 2, g.FLOAT, false, 0, 0);
  g.clearColor(0, 0, 0, 0); g.clear(g.COLOR_BUFFER_BIT); g.drawArrays(g.TRIANGLES, 0, 3); return g;
};
const readGl = (g, x = 0, y = 0, w = 32, h = 32) => {
  const a = new Uint8Array(w * h * 4); g.readPixels(x, y, w, h, g.RGBA, g.UNSIGNED_BYTE, a); return a;
};
// GL 的行自下而上，画布自上而下
const flip = (a, n = 32) => {
  const o = new Uint8ClampedArray(a.length);
  for (let y = 0; y < n; y++) o.set(a.subarray((n - 1 - y) * n * 4, (n - y) * n * 4), y * n * 4);
  return o;
};
// 预乘字节 <-> 直通字节只有经过同一个除法才可比：两边都让浏览器自己换算
const viaBitmap = async (src) => {
  const x = new OffscreenCanvas(32, 32).getContext('2d', {willReadFrequently: true});
  x.drawImage(src, 0, 0); return x.getImageData(0, 0, 32, 32).data;
};
const diff = (a, b, tol = 0) => {
  let n = Math.abs(a.length - b.length);
  for (let i = 0; i < Math.min(a.length, b.length); i++) n += Math.abs(a[i] - b[i]) > tol;
  return n;
};
const decode = async blob => {
  const im = new Image(); im.src = URL.createObjectURL(blob); await im.decode(); return im;
};
// 解析 PNG 里直通的像素，不经过预乘
const straightOf = async blob => {
  const d = new ImageDecoder({data: await blob.arrayBuffer(), type: 'image/png',
                              premultiplyAlpha: 'none', colorSpaceConversion: 'none'});
  const f = (await d.decode()).image, b = new Uint8Array(f.codedWidth * f.codedHeight * 4);
  await f.copyTo(b, {format: 'RGBA', colorSpace: 'srgb'}); f.close(); return b;
};
const alphas = a => a.filter((_, i) => i % 4 === 3);
const text2d = () => {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const x = c.getContext('2d', {willReadFrequently: true});
  x.fillStyle = '#fff'; x.fillRect(0, 0, 64, 64); x.fillStyle = '#123';
  x.font = '60px serif'; x.fillText('Wg', 0, 50); return x;
};
const noise8 = x => {
  const s = x.createImageData(64, 64);
  for (let i = 0; i < s.data.length; i++) s.data[i] = i % 4 === 3 ? 255 : (i * 7919 + (i >> 3) * 31) & 255;
  return s;
};
const comp = async delay => {
  const c = new OfflineAudioContext(2, 7680, 44100), b = c.createBuffer(1, 6000, 44100);
  b.getChannelData(0).set(Float32Array.from({length: 6000}, (_, i) => Math.sin(i * 1.3) * .9));
  const s = c.createBufferSource(), k = c.createDynamicsCompressor();
  s.buffer = b; s.connect(k).connect(c.destination); s.start(delay / 44100);
  return c.startRendering();
};
"""

# Worker 里要用同一份场景代码：把辅助函数的源码也交给页面
HELPERS += "const HELP = %s;\n" % json.dumps(HELPERS)

NOISE_PRINT = """(async () => { %s
  const x = text2d(), a = x.getImageData(0, 0, 64, 64).data, b = (await comp(0)).getChannelData(0);
  const hash = q => q.reduce((h, v) => (h * 31 + v) | 0, 7);
  return JSON.stringify([hash(a), b.reduce((h, v) => h + Math.abs(v), 0), hash(readGl(scene('webgl'))),
      hash(readGl(scene('webgl', {premultipliedAlpha: false})))]);
})()""" % HELPERS


class Quiet(http.server.BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        body = b"<!doctype html><title>identities</title><body>x"
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


def config_for(persona, seed):
    """用产品自己的推导代码生成配置，手写一份会测到没人发布的浏览器。"""
    out = subprocess.run(
        ["cargo", "run", "-q", "-p", "xiumbrowser-shared", "--example", "derive",
         "--", persona, str(seed)],
        cwd=ROOT, capture_output=True, text=True, check=True).stdout
    return json.loads(out)


def main():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Quiet)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    page = f"http://127.0.0.1:{server.server_port}/"
    claims = Claims("恒等式", CORE)

    prints = []
    configs = [None] if BARE else [
        config_for(p, n) for p in (PERSONAS or [DEFAULT_PERSONA]) for n in SEEDS]
    for config in configs:
        with launch(CORE, config, page=page) as s:
            for name, body in CHECKS.items():
                r = s.js("(async () => { %s try { %s } catch (e) "
                         "{ return {ok: false, detail: String(e)}; } })()" % (HELPERS, body))
                ok = isinstance(r, dict) and r.get("ok") is True
                claims.check(ok, name + ("" if ok else f"  -> {json.dumps(r, ensure_ascii=False)[:230]}"))
            prints.append(s.js(NOISE_PRINT))

    if BARE:
        # 真 Chrome 没有配置可对照：这一轮检验的是断言本身
        failed = [t for ok, t in claims.rows if not ok]
        print(f"\n{'FAIL' if failed else 'PASS'} — 参照浏览器，{len(claims.rows)} 条断言")
        return 1 if failed else 0

    with launch(CORE, None, page=page) as s:
        bare = s.js(NOISE_PRINT)
    # 恒等式成立不能靠“噪声没了”：带配置时画布与音频都必须仍与本机原值不同
    a, b = json.loads(prints[0]), json.loads(bare)
    claims.control(all(x != y for x, y in zip(a, b)),
                   f"噪声仍在：画布 {a[0]}/{b[0]}，音频 {a[1]:.6f}/{b[1]:.6f}，"
                   f"WebGL {a[2]}/{b[2]}，直通 WebGL {a[3]}/{b[3]}")
    return claims.done()


if __name__ == "__main__":
    sys.exit(main())
