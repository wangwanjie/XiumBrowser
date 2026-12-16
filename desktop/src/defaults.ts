// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 首屏注册/连接团队服务器时预填的地址。
 *
 *  XiumBrowser：改为自部署在 hk_main 上的团队服务器，不再指向上游的 xium.vanjay.cn。
 *  只是预填值，用户可以清空后填自己的服务器；单机使用不需要任何服务器。
 *  服务器迁移时只改这一行。 */
export const DEFAULT_SERVER = "xium.vanjay.cn";

/** 不提示「服务器版本落后」的服务器。
 *
 *  上游用它屏蔽自己托管的服务器（用户无法升级别人的机器）。XiumBrowser 的服务器由自己维护，
 *  落后提示正好提醒升级，所以这里留空。 */
export const OUR_SERVERS: string[] = [];

/** `a` is a newer dotted version than `b`. Numeric, so 0.10.0 beats 0.9.0;
 *  a leading v and a pre-release suffix are ignored, as in src-tauri/update.rs. */
export function versionNewer(a: string, b: string): boolean {
  const parts = (v: string) =>
    v.replace(/^[vV]/, "").split(/[-+]/)[0].split(".").map((p) => parseInt(p, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return false;
}
