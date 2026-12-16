// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** WCAG 2.x 对比度计算（docs/27a §5）。纯函数，供令牌自检测试使用。
 *
 *  颜色支持 `#RGB`、`#RRGGBB` 与 `rgba(r, g, b, a)`；半透明颜色先按 sRGB
 *  叠加到给定底色上，再计算相对亮度，即「以实际叠加结果复验」。 */

export type Rgb = [number, number, number];

export function parseColor(input: string): { rgb: Rgb; alpha: number } {
  const s = input.trim().toLowerCase();
  if (s.startsWith("#")) {
    let hex = s.slice(1);
    if (hex.length === 3) {
      hex = hex.split("").map((c) => c + c).join("");
    }
    const n = parseInt(hex.slice(0, 6), 16);
    return { rgb: [(n >> 16) & 255, (n >> 8) & 255, n & 255], alpha: 1 };
  }
  const m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (!m) {
    throw new Error(`无法解析颜色：${input}`);
  }
  const parts = m[1].split(",").map((x) => parseFloat(x));
  return { rgb: [parts[0], parts[1], parts[2]], alpha: parts.length > 3 ? parts[3] : 1 };
}

/** 半透明前景叠加到不透明底色上（sRGB 线性插值，与浏览器合成一致）。 */
export function blend(fg: string, bg: string): Rgb {
  const f = parseColor(fg);
  const b = parseColor(bg).rgb;
  return [0, 1, 2].map((i) => Math.round(f.rgb[i] * f.alpha + b[i] * (1 - f.alpha))) as Rgb;
}

function channel(v: number): number {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function luminance(rgb: Rgb): number {
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

/** 前景在底色上的对比度；前景可以半透明，底色须为不透明色。 */
export function contrast(fg: string, bg: string): number {
  const a = luminance(blend(fg, bg));
  const b = luminance(parseColor(bg).rgb);
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return (hi + 0.05) / (lo + 0.05);
}
