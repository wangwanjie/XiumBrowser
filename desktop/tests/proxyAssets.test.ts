// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// docs/27b §2 R6、§4 N05–N07：引用口径、可分配集合与提交复核、检测状态双字段、
// 批量检测去重与版本核对、失败分组、删除预览、移入分组。数据全部虚构。

import { test } from "node:test";
import assert from "node:assert/strict";
import type { LocalProxy, LocalProxyReferences, Profile } from "../src/api";
import {
  STALE_AFTER_MS,
  checkScopes,
  checkTargetKey,
  checkView,
  classifyFailure,
  dedupeTargets,
  deletePreview,
  hiddenCount,
  isAssignable,
  loadEmptyGroups,
  parseCheckTargetKey,
  planGroupMove,
  proxyVersion,
  pruneEmptyGroups,
  recheckAssignments,
  sameExitProfiles,
  saveEmptyGroups,
  summarizeRefs,
  type RefSummary,
} from "../src/proxyAssets";
import { cancelPending, countItems, createBatch, failureGroups, runBatch, type Batch, type BatchStore, type ItemOutcome } from "../src/workspace/batches";

function px(over: Partial<LocalProxy> & { id: string }): LocalProxy {
  return {
    name: over.id,
    kind: "socks5",
    host: `${over.id}.example.test`,
    port: 1080,
    username: null,
    password: null,
    last_country: null,
    last_ip: null,
    rotate_url: null,
    checker_url: null,
    ...over,
  };
}

function profile(id: string, origin: "local" | "team", proxyId: string | null, project: string): Profile {
  return {
    id,
    origin,
    name: id,
    project_id: project,
    project_name: project,
    tags: [],
    persona_id: "x",
    fp_seed: 1,
    proxy: proxyId ? { id: proxyId, name: proxyId, kind: "socks5", display: "h:1", has_rotation: false, country: null, last_ip: null, last_timezone: null } : null,
    timezone: null,
    languages: null,
    permissions: [],
    lock: null,
    running: false,
    last_opened_at: null,
    shared_with: 0,
  } as unknown as Profile;
}

function refMap(rows: LocalProxy[], src: Parameters<typeof summarizeRefs>[1]): Map<string, RefSummary> {
  return new Map(rows.map((p) => [p.id, summarizeRefs(p, src)]));
}

// ---- N05 引用口径 ----------------------------------------------------------

test("N05：本机引用按代理 ID 覆盖本机全部环境，不随当前项目；回收站与运行中单独计数", () => {
  const shared = px({ id: "px-ab" });
  const idle = px({ id: "px-idle" });
  // 当前在项目 A，但聚合来自 agent：A 1 个、B 2 个。
  const local: LocalProxyReferences = {
    scope: "machine",
    by_proxy: { "px-ab": { profiles: 3, trashed: 1, running: 1, profile_ids: ["a1", "b1", "b2"] } },
    unreadable: [],
  };
  const all = [profile("a1", "local", "px-ab", "A"), profile("b1", "local", "px-ab", "B"), profile("b2", "local", "px-ab", "B")];
  const r = summarizeRefs(shared, { origin: "local", local, profiles: all });
  assert.equal(r.kind, "some");
  assert.equal(r.count, 3, "项目 B 的引用也要算上");
  assert.equal(r.scope, "machine");
  assert.equal(r.trashed, 1);
  assert.equal(r.running, 1);
  assert.deepEqual(r.visible.map((x) => x.id).sort(), ["a1", "b1", "b2"]);
  // 没出现在聚合里的代理：确认为零。
  assert.equal(summarizeRefs(idle, { origin: "local", local, profiles: all }).kind, "zero");
  // 旧 agent / 调用失败：引用缺失，而不是零。
  assert.equal(summarizeRefs(idle, { origin: "local", local: null, profiles: all }).kind, "missing");
});

test("N05：团队引用用服务端全组织计数；受限成员只看得到部分或看不到明细", () => {
  const p = px({ id: "t-1", shared_with_profiles: 3 });
  // 受限成员只看得到项目 A 的 1 个。
  const visible = [profile("a1", "team", "t-1", "A")];
  const r = summarizeRefs(p, { origin: "team", local: null, profiles: visible });
  assert.equal(r.kind, "some");
  assert.equal(r.scope, "org");
  assert.equal(r.count, 3);
  assert.equal(hiddenCount(r), 2, "另 2 个在无权查看的项目");
  // 一个都看不到：无权查看明细，但数量仍然确定。
  const none = summarizeRefs(p, { origin: "team", local: null, profiles: [] });
  assert.equal(none.kind, "noAccess");
  assert.equal(none.count, 3);
  // 旧服务端没有这个字段：缺失。
  assert.equal(summarizeRefs(px({ id: "t-2" }), { origin: "team", local: null, profiles: [] }).kind, "missing");
  // 确认为零。
  assert.equal(summarizeRefs(px({ id: "t-3", shared_with_profiles: 0 }), { origin: "team", local: null, profiles: [] }).kind, "zero");
  // 整页被拒绝（403）：没有权限，数量未知。
  const denied = summarizeRefs(p, { origin: "team", local: null, profiles: [], denied: true });
  assert.equal(denied.kind, "noAccess");
  assert.equal(denied.count, null);
});

test("N05：只有确认为零、未停用、凭据可读的节点进入「每个环境分配一个」的候选", () => {
  const rows = [
    px({ id: "free" }),
    px({ id: "used", shared_with_profiles: 2 }),
    px({ id: "unknown" }),
    px({ id: "off", shared_with_profiles: 0, disabled: true }),
    px({ id: "locked", shared_with_profiles: 0 }),
    px({ id: "hidden", shared_with_profiles: 1 }),
  ];
  rows[0].shared_with_profiles = 0;
  const refs = refMap(rows, { origin: "team", local: null, profiles: [] });
  const unreadable = new Set(["locked"]);
  const free = rows.filter((p) => isAssignable(p, refs.get(p.id), unreadable)).map((p) => p.id);
  assert.deepEqual(free, ["free"], "引用未知、无权查看、停用、凭据不可读的一律排除");
});

test("N05：提交时重新核对，期间被占用、删除、停用、变成未知的列为冲突", () => {
  const pairs = [
    { profile: { id: "e1", name: "环境-1" }, proxyId: "a" },
    { profile: { id: "e2", name: "环境-2" }, proxyId: "b" },
    { profile: { id: "e3", name: "环境-3" }, proxyId: "c" },
    { profile: { id: "e4", name: "环境-4" }, proxyId: "d" },
    { profile: { id: "e5", name: "环境-5" }, proxyId: "e" },
    { profile: { id: "e6", name: "环境-6" }, proxyId: "a" },
  ];
  // 最新数据：b 已被别人绑定、c 已删除、d 已停用、e 引用未知。
  const fresh = [px({ id: "a", shared_with_profiles: 0 }), px({ id: "b", shared_with_profiles: 1 }), px({ id: "d", shared_with_profiles: 0, disabled: true }), px({ id: "e" })];
  const refs = refMap(fresh, { origin: "team", local: null, profiles: [] });
  const { ok, conflicts } = recheckAssignments(pairs, fresh, refs);
  assert.deepEqual(ok.map((x) => x.profile.id), ["e1"]);
  assert.deepEqual(conflicts.map((c) => [c.profileName, c.reason]), [
    ["环境-2", "taken"],
    ["环境-3", "gone"],
    ["环境-4", "disabled"],
    ["环境-5", "unknown"],
    ["环境-6", "taken"],
  ]);
});

test("「被几个环境引用」与「最近相同出口的环境数」是两个指标", () => {
  const rows = [
    px({ id: "a", last_ip: "198.51.100.7", shared_with_profiles: 1 }),
    px({ id: "b", last_ip: "198.51.100.7", shared_with_profiles: 2 }),
    px({ id: "c", last_ip: "198.51.100.8", shared_with_profiles: 5 }),
    px({ id: "d", shared_with_profiles: 0 }),
  ];
  const refs = refMap(rows, { origin: "team", local: null, profiles: [] });
  assert.equal(refs.get("a")?.count, 1);
  assert.deepEqual(sameExitProfiles(rows[0], rows, refs), { nodes: 2, profiles: 3 });
  assert.equal(sameExitProfiles(rows[3], rows, refs), null, "没有出口记录");
  const partial = refMap([...rows, px({ id: "e", last_ip: "198.51.100.7" })], { origin: "team", local: null, profiles: [] });
  assert.deepEqual(sameExitProfiles(rows[0], [...rows, px({ id: "e", last_ip: "198.51.100.7" })], partial), { nodes: 3, profiles: null });
});

// ---- 检测状态：上次已确认结果 + 本次运行状态 --------------------------------------

test("检测状态分六种：成功、失败、检测中、尚未检测、结果已过期、凭据不可读；缺时间戳为「时间未知」", () => {
  const now = Date.parse("2026-12-17T12:00:00Z");
  const fresh = px({ id: "f", last_ip: "198.51.100.1", last_country: "DE", last_checked_at: "2026-12-17T11:00:00Z" });
  const old = px({ id: "o", last_ip: "198.51.100.2", last_checked_at: new Date(now - STALE_AFTER_MS - 1).toISOString() });
  const noTime = px({ id: "n", last_country: "FR" });
  assert.equal(checkView(fresh, undefined, false, now).state, "ok");
  assert.equal(checkView(old, undefined, false, now).state, "expired");
  const nt = checkView(noTime, undefined, false, now);
  assert.equal(nt.state, "expired", "时间未知的旧结果不能当作新鲜的成功");
  assert.equal(nt.last?.timeKnown, false);
  assert.equal(checkView(px({ id: "u" }), undefined, false, now).state, "unchecked");
  assert.equal(checkView(fresh, undefined, true, now).state, "unreadable");
  // 本次运行优先，上次结果仍保留在第二个字段。
  const running = checkView(fresh, { action: "check", status: "pending" }, false, now);
  assert.equal(running.state, "checking");
  assert.equal(running.last?.ip, "198.51.100.1");
  const failed = checkView(fresh, { action: "check", status: "error", error: "超时" }, false, now);
  assert.equal(failed.state, "failed");
  assert.equal(failed.run, "failed");
  assert.equal(failed.last?.country, "DE", "失败不抹掉上次已确认的结果");
});

// ---- N06 批量检测 --------------------------------------------------------------

test("N06：版本指纹只随影响检测的字段变化，名称和分组不算", () => {
  const p = px({ id: "v", password: "XB-FAKE-1" });
  assert.equal(proxyVersion(p), proxyVersion({ ...p, name: "改名", group_id: "g", group_name: "分组" }));
  assert.notEqual(proxyVersion(p), proxyVersion({ ...p, port: 1081 }));
  assert.notEqual(proxyVersion(p), proxyVersion({ ...p, password: "XB-FAKE-2" }));
  assert.ok(!proxyVersion(p).includes("XB-FAKE"), "指纹里不出现口令原文");
  const key = checkTargetKey("team", "px@1", "abc");
  assert.deepEqual(parseCheckTargetKey(key), { origin: "team", id: "px@1", version: "abc" });
});

test("N06：按来源、对象、版本去重，已在途的目标不再加入", () => {
  const t = (o: "local" | "team", id: string, v: string) => ({ key: checkTargetKey(o, id, v), label: id });
  const list = [t("local", "a", "1"), t("local", "a", "1"), t("team", "a", "1"), t("local", "a", "2"), t("local", "b", "1")];
  const out = dedupeTargets(list, new Set([checkTargetKey("local", "b", "1")]));
  assert.deepEqual(out.map((x) => x.key), ["local:a@1", "team:a@1", "local:a@2"]);
});

test("N06：失败按超时、凭据不可读、权限、检测服务不可用分组", () => {
  assert.equal(classifyFailure({ code: "timeout" }), "timeout");
  assert.equal(classifyFailure({ status: 403 }), "permission");
  assert.equal(classifyFailure({ code: "err.proxyNotYours" }), "permission");
  assert.equal(classifyFailure({ code: "noIp" }), "checker");
  assert.equal(classifyFailure({ code: "unreadable" }), "unreadable");
  assert.equal(classifyFailure({ code: "socksAuth" }), "other");
});

test("N06：检测范围按钮带数量；筛选没有收窄时不出现「当前结果」", () => {
  assert.deepEqual(checkScopes(20, 8, 3), [{ scope: "filtered", n: 8 }, { scope: "selected", n: 3 }, { scope: "all", n: 20 }]);
  assert.deepEqual(checkScopes(20, 20, 0), [{ scope: "all", n: 20 }]);
});

function memoryStore(b: Batch): BatchStore & { current: () => Batch } {
  let cur = b;
  let clock = 0;
  return { get: (id) => (id === cur.id ? cur : undefined), put: (n) => { cur = n; }, now: () => ++clock, alive: () => true, current: () => cur };
}

test("N06：20 个节点批测——并发不超过 3、取消剩余、终态守恒、失败分组、重试前核对版本、成功项不再派发", async () => {
  const targets = Array.from({ length: 20 }, (_, i) => ({ key: checkTargetKey("local", `n${i + 1}`, "v1"), label: `节点-${i + 1}` }));
  const store = memoryStore(createBatch("proxyCheck", targets, 0));
  const id = store.current().id;
  let active = 0;
  let peak = 0;
  const sent: string[] = [];
  // 当前版本：n5 在批次创建后被改过。
  const versions = new Map(targets.map((x) => [parseCheckTargetKey(x.key)!.id, "v1"]));
  versions.set("n5", "v2");
  const failing = new Map([["n2", "timeout"], ["n3", "unreadable"], ["n7", "permission"], ["n8", "checker"]]);
  let cancelAfter = 10;
  const exec = async (key: string): Promise<ItemOutcome> => {
    const t = parseCheckTargetKey(key)!;
    sent.push(t.id);
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 1));
    active--;
    if ((cancelAfter -= 1) === 0) {
      // 用户在第 10 项完成时点「取消剩余」：只影响尚未派发的项。
      store.put(cancelPending(store.current(), 0));
    }
    if (versions.get(t.id) !== t.version) {
      return { ok: false, skipped: true, error: "配置已变更", group: "changed" };
    }
    const g = failing.get(t.id);
    if (g) {
      return { ok: false, error: `模拟${g}`, group: g };
    }
    return { ok: true };
  };
  await runBatch(store, id, "pending", exec, { concurrency: 3, pauseOnError: false });
  const c = countItems(store.current());
  assert.ok(peak <= 3, `并发峰值 ${peak}`);
  assert.equal(c.done + c.failed + c.skipped + c.cancelled + c.pending + c.running, 20, "终态守恒");
  assert.ok(c.cancelled > 0, "取消剩余生效");
  assert.equal(c.failed, 4);
  assert.equal(c.skipped, 1, "n5 版本已变：跳过并说明");
  assert.deepEqual(failureGroups(store.current()).map((g) => g.group).sort(), ["checker", "permission", "timeout", "unreadable"]);

  // 只重试失败项：此时 n2 的配置也被改了，重试前核对版本 → 跳过；其余照常；成功项不再派发。
  versions.set("n2", "v9");
  failing.clear();
  const before = sent.length;
  await runBatch(store, id, "failed", exec, { concurrency: 3, pauseOnError: false });
  const retried = sent.slice(before).sort();
  assert.deepEqual(retried, ["n2", "n3", "n7", "n8"]);
  const after = countItems(store.current());
  assert.equal(after.failed, 0);
  assert.equal(after.skipped, 2);
  assert.equal(after.done, c.done + 3);
  assert.equal(after.done + after.failed + after.skipped + after.cancelled + after.pending + after.running, 20);
});

// ---- N07 删除预览 --------------------------------------------------------------

test("N07：删除预览给出来源内的引用、运行中、回收站、未知与无权删除，并带上预览时的引用数", () => {
  const rows = [px({ id: "a" }), px({ id: "b" }), px({ id: "c" }), px({ id: "d" })];
  const local: LocalProxyReferences = {
    scope: "machine",
    by_proxy: { a: { profiles: 2, trashed: 1, running: 1, profile_ids: ["e1", "e2"] } },
    unreadable: [],
  };
  const refs = refMap(rows.slice(0, 3), { origin: "local", local, profiles: [profile("e1", "local", "a", "A"), profile("e2", "local", "a", "B")] });
  const p = deletePreview(rows, refs, (x) => (x.id === "c" ? "别人添加的" : null));
  assert.equal(p.nodes, 3);
  assert.equal(p.locked.length, 1);
  assert.equal(p.nodesInUse, 1);
  assert.equal(p.profiles, null, "d 的引用未知，总数不确定");
  assert.equal(p.unknown, 1);
  assert.equal(p.running, 1);
  assert.equal(p.trashed, 1);
  assert.deepEqual(p.names.sort(), ["e1", "e2"]);
  assert.deepEqual(p.targets.map((x) => [x.proxy.id, x.expect]), [["a", 2], ["b", 0], ["d", null]]);
});

// ---- 移入分组（用户补充）----------------------------------------------------------

test("移入分组：已有分组 / 新分组（同名并入）/ 移出分组；无变更权的跳过；只改分组两列", () => {
  const rows = [
    px({ id: "u1" }),
    px({ id: "u2", may_change: false }),
    px({ id: "g1", group_id: "g-a", group_name: "机场 A" }),
  ];
  const lockOf = (p: LocalProxy) => (p.may_change === false ? "只有添加者能改" : null);
  const toA = planGroupMove([rows[0], rows[1], rows[2]], { kind: "existing", id: "g-a", name: "机场 A" }, rows, lockOf);
  assert.deepEqual(toA.moves.map((p) => [p.id, p.group_id, p.group_name]), [["u1", "g-a", "机场 A"]]);
  assert.equal(toA.unchanged, 1);
  assert.deepEqual(toA.locked.map((x) => x.proxy.id), ["u2"]);
  // 节点 ID 与其他字段不变：环境绑定不受影响。
  assert.equal(toA.moves[0].id, "u1");
  assert.equal(toA.moves[0].host, rows[0].host);

  const same = planGroupMove([rows[0]], { kind: "new", name: " 机场 a " }, rows, lockOf, () => "new-id");
  assert.equal(same.group?.id, "g-a", "新分组名与已有分组同名时并入");
  const fresh = planGroupMove([rows[0]], { kind: "new", name: "手动分组" }, rows, lockOf, () => "new-id");
  assert.deepEqual(fresh.group, { id: "new-id", name: "手动分组" });

  const out = planGroupMove([rows[2], rows[0]], { kind: "none" }, rows, lockOf);
  assert.deepEqual(out.moves.map((p) => [p.id, p.group_id, p.group_name]), [["g1", "", ""]], "空串表示清除");
  assert.equal(out.unchanged, 1);
});

test("手动新建的空分组按来源保存在本机；有节点后不再单独保存", () => {
  const mem = new Map<string, string>();
  const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  saveEmptyGroups(storage, [{ origin: "local", id: "e1", name: "待整理" }, { origin: "team", id: "e2", name: "团队待整理" }]);
  const list = loadEmptyGroups(storage);
  assert.equal(list.length, 2);
  const pruned = pruneEmptyGroups(list, { local: [px({ id: "x", group_id: "e1", group_name: "待整理" })] });
  assert.deepEqual(pruned.map((g) => g.id), ["e2"]);
  mem.set("xiumbrowser.proxyGroups.empty.v1", "{坏数据");
  assert.deepEqual(loadEmptyGroups(storage), []);
});
