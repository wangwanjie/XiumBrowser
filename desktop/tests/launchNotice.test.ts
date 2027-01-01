// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// 启动提醒、时区比较与行上的一致性提醒（纯逻辑）。数据全部虚构。

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import type { LaunchResult, Profile } from "../src/api";
import { sameClock } from "../src/clock";
import { assess, fingerprintTwins } from "../src/consistency";
import { addLaunchNotice, dropClosed, launchText } from "../src/launchNotice";

/** 只回显键与变量，断言不依赖译文。 */
const t = (key: string, vars?: Record<string, string | number>) => `${key}${vars ? JSON.stringify(vars) : ""}`;

function row(over: Partial<Profile>): Profile {
  return { id: "a", name: "A", origin: "local", persona_id: "mac", fp_seed: 1, proxy: null, timezone: null, languages: null, ...over } as Profile;
}
const proxyIn = (tz: string) => ({ id: "x", name: "x", kind: "http", display: "", has_rotation: false, country: "IN", last_ip: null, last_timezone: tz }) as Profile["proxy"];

test("时区按全年走时比较：别名与同钟城市一致，邻居与未知名称不一致", () => {
  assert.equal(sameClock("Asia/Calcutta", "Asia/Kolkata"), true);
  assert.equal(sameClock("America/Detroit", "America/New_York"), true);
  assert.equal(sameClock("America/Denver", "America/New_York"), false);
  // 只在一个季节同钟：凤凰城不实行夏令时。冬、夏两个起点都要分得开。
  for (const at of ["2026-01-15T00:00:00Z", "2026-07-15T00:00:00Z"]) {
    assert.equal(sameClock("America/Phoenix", "America/Denver", Date.parse(at)), false, at);
  }
  assert.equal(sameClock("Not/AZone", "UTC"), false);
  assert.equal(sameClock("Not/AZone", "Not/AZone"), true);
});

test("固定时区与出口同钟时不阻断，真正不符时仍阻断", () => {
  assert.equal(assess(row({ timezone: "Asia/Calcutta", proxy: proxyIn("Asia/Kolkata") }), null).level, "ok");
  const bad = assess(row({ timezone: "Europe/Berlin", proxy: proxyIn("Asia/Kolkata") }), null);
  assert.equal(bad.level, "block");
  assert.equal(bad.notes[0].key, "cons.tzMismatch");
});

test("设备系统与本机不同只提醒；系统未知时不判断", () => {
  const personas = new Map([["mac", "macOS 15"], ["win", "Windows 11"]]);
  assert.equal(assess(row({}), personas, { hostOs: "macOS" }).level, "ok");
  const other = assess(row({ persona_id: "win" }), personas, { hostOs: "macOS" });
  assert.equal(other.level, "warn");
  assert.deepEqual(other.notes, [{ key: "cons.osForeign", vars: { os: "Windows", host: "macOS" } }]);
  assert.equal(assess(row({ persona_id: "win" }), personas, { hostOs: null }).level, "ok");
  assert.equal(assess(row({ persona_id: "win" }), new Set(["win"]), { hostOs: "macOS" }).level, "ok");
});

test("指纹相同：人设与种子都相同才算，互指对方；团队行没有种子不参与", () => {
  const twins = fingerprintTwins([
    row({ id: "1", name: "一" }), row({ id: "2", name: "二" }), row({ id: "3", name: "三" }),
    row({ id: "4", fp_seed: 2 }), row({ id: "5", persona_id: "win" }),
    row({ id: "6", fp_seed: 0, origin: "team" }), row({ id: "7", fp_seed: 0, origin: "team" }),
  ]);
  assert.deepEqual([...twins], [["1", "二"], ["2", "一"], ["3", "一"]]);
  assert.equal(assess(row({}), null, { twin: "二" }).level, "warn");
});

test("启动说明：逐条翻译，未知代码与无提醒时不出声", () => {
  const res = (warnings: LaunchResult["warnings"]): LaunchResult => ({ launched: true, warnings });
  assert.equal(launchText("店", { launched: true }, t as never), null);
  assert.equal(launchText("店", res(null), t as never), null);
  assert.equal(launchText("店", res([{ code: "from_the_future" }]), t as never), null);
  const text = launchText("店", res([
    { code: "exit_changed", previous: { country: "US", timezone: null }, current: { country: "DE", timezone: "Europe/Berlin" } },
    { code: "exit_stale" },
  ]), t as never)!;
  assert.match(text, /^warn\.launched/);
  assert.ok(text.includes("DE · Europe/Berlin"), text);
  assert.ok(text.includes("warn.exitStale"), text);
  const both = launchText("店", { launched: true, restrictions: { deny_cdp: true }, warnings: [{ code: "exit_unresolved" }] }, t as never)!;
  assert.ok(both.includes("warn.exitUnresolved") && both.includes("app.launchRestricted"), both);
});

test("批量打开时说明累加且有上限；关闭或正常重开的环境退出这一行", () => {
  let n = addLaunchNotice(null, "1", "一");
  n = addLaunchNotice(n, "2", "二");
  assert.equal(n?.text, "一\n二");
  assert.equal(addLaunchNotice(n, "3", null), n, "没有要说的环境不影响别人");
  assert.equal(addLaunchNotice(n, "1", null)?.text, "二");
  assert.equal(addLaunchNotice(n, "1", "新")?.text, "二\n新");
  const four = ["3", "4"].reduce((x, id) => addLaunchNotice(x, id, id), n);
  assert.deepEqual(four?.parts?.map((x) => x.id), ["2", "3", "4"]);
  assert.equal(dropClosed(n, (id) => id === "1")?.text, "一");
  assert.equal(dropClosed(n, () => false), null);
  assert.equal(dropClosed(n, () => true), n);
  const other = { text: "已导出", forProfile: null };
  assert.equal(dropClosed(other, () => false), other);
  assert.equal(addLaunchNotice(other, "1", null), other);
  assert.equal(addLaunchNotice(other, "1", "一")?.text, "一");
});

test("文案：新键在 18 种语言中齐全", () => {
  const dir = new URL("../src/locales/", import.meta.url);
  const files = [new URL("../src/i18n.ts", import.meta.url), ...readdirSync(dir).map((f) => new URL(f, dir))];
  const keys = [
    "cons.osForeign", "cons.twin", "warn.launched", "warn.exitUnresolved", "warn.exitStale", "warn.exitChanged",
    "warn.timezoneMismatch", "row.openAnyway", "row.openAnywayTitle", "err.exitUnresolved", "err.profileOpen", "err.profileOrphaned",
  ];
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    // i18n.ts 里有英、俄、中三份。
    const copies = f.pathname.endsWith("i18n.ts") ? 3 : 1;
    for (const k of keys) {
      assert.equal(src.split(`"${k}":`).length - 1, copies, `${f.pathname} ${k}`);
    }
  }
});
