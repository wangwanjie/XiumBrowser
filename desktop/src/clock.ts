// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 时区按「钟上显示几点」比较，与 agent 的 `geoip::same_clock` 同一规则。
 *
 *  名称相同不是要求：Asia/Calcutta 是 Asia/Kolkata 的旧名，底特律与纽约全年同钟。
 *  网站能读到的只有时刻与偏移，按字符串比较会把一致的环境判成矛盾并禁止打开。 */

const HALF_YEAR_MS = 182 * 24 * 3600_000;
const DAY_MS = 24 * 3600_000;

/** 某时刻该时区与 UTC 相差的分钟数；不认识的时区返回 null。 */
function offsetMinutes(zone: string, at: number): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, hourCycle: "h23",
      year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
    }).formatToParts(at);
    const n = (type: string) => Number(parts.find((x) => x.type === type)?.value);
    const shown = Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"));
    return Math.round((shown - at) / 60_000);
  } catch {
    return null;
  }
}

// 列表每行每次渲染都会比较，而 Intl 格式化器创建很慢：按时区缓存，换日后重算。
const cache = new Map<string, string | null>();
let cachedDay = -1;

/** 今天与半年后的两个偏移：不实行夏令时的时区在任一季节都能与邻居区分开。 */
function yearOf(zone: string, now: number): string | null {
  const day = Math.floor(now / DAY_MS);
  if (day !== cachedDay) {
    cache.clear();
    cachedDay = day;
  }
  const hit = cache.get(zone);
  if (hit !== undefined) {
    return hit;
  }
  // 取当天零点，同一天里先后算出的两个时区才可比（切换夏令时的那天也是）。
  const a = offsetMinutes(zone, day * DAY_MS);
  const b = offsetMinutes(zone, day * DAY_MS + HALF_YEAR_MS);
  const out = a === null || b === null ? null : `${a}|${b}`;
  cache.set(zone, out);
  return out;
}

export function sameClock(a: string, b: string, now: number = Date.now()): boolean {
  const [x, y] = [a.trim(), b.trim()];
  if (x === y) {
    return true;
  }
  const left = yearOf(x, now);
  return left !== null && left === yearOf(y, now);
}
