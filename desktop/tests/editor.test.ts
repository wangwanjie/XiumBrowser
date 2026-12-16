// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// docs/27 R5 A12、A13：编辑保留原记录、阻断项可定位、内联代理只建一次、结果未知先核对、同步闩。

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Profile } from "../src/api";
import {
  blockersOf,
  changesOf,
  editorLayout,
  EMPTY_PROXY,
  formFromProfile,
  initialMode,
  profilePayload,
  proxyDraftState,
  proxyFingerprint,
  sectionCounts,
  type EditorForm,
} from "../src/editor/form";
import {
  addApplied,
  appliedOnCancel,
  createLatch,
  EMPTY_SESSION,
  failureKind,
  findNew,
  proxyPlan,
  reconcile,
  runSave,
  type SaveDeps,
  type SaveRequest,
} from "../src/editor/saveFlow";

/** 一条已保存的本机环境：项目、备注、启动页、种子、允许无代理、未知字段都有值。 */
const saved = {
  id: "id-2",
  origin: "local",
  shared_with: 0,
  project_id: "p-local",
  project_name: "本地调试",
  name: "回归检查-2",
  notes: "保留这段备注",
  start_urls: ["https://example.test/a", "https://example.test/b"],
  status: "warming",
  tags: ["本周", "开发"],
  persona_id: "mac-chrome",
  fp_seed: 987654321,
  proxy: null,
  allow_no_proxy: true,
  timezone: null,
  languages: null,
  overrides: { cores: 8, geolocation: { latitude: 52.52, longitude: 13.405 } },
  blocklists: ["ads"],
  lock: null,
  permissions: ["view", "launch", "edit_profile"],
  running: false,
  last_opened_at: "2026-12-15T08:00:00Z",
  // 表单不认识的字段：必须原样带回。
  future_field: { keep: true },
} as unknown as Profile;

const geoOf = (f: EditorForm) => {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*[,; ]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(f.geoText);
  return m ? { latitude: Number(m[1]), longitude: Number(m[2]) } : undefined;
};

test("A12：只改名称，保存载荷保留项目、备注、启动页、种子、无代理许可、最近打开时间与未知字段", () => {
  const form = { ...formFromProfile(saved, { where: "local", pickedProject: "" }), name: "回归检查-2 改" };
  const p = profilePayload(form, saved, { proxyId: "", projectId: "p-other", fallbackName: "未命名", geo: geoOf(form) });
  assert.equal(p.id, "id-2");
  assert.equal(p.name, "回归检查-2 改");
  // 项目取原记录，而不是当前打开的项目。
  assert.equal(p.project_id, "p-local");
  assert.equal(p.notes, "保留这段备注");
  assert.deepEqual(p.start_urls, ["https://example.test/a", "https://example.test/b"]);
  assert.equal(p.fp_seed, 987654321);
  assert.equal(p.allow_no_proxy, true);
  assert.equal(p.status, "warming");
  assert.deepEqual(p.tags, ["本周", "开发"]);
  assert.deepEqual(p.blocklists, ["ads"]);
  assert.equal(p.timezone, null, "空值语义：跟随出口仍为 null");
  assert.equal(p.languages, null);
  assert.deepEqual(p.overrides, { cores: 8, geolocation: { latitude: 52.52, longitude: 13.405 } });
  assert.equal(p.last_opened_at, "2026-12-15T08:00:00Z");
  assert.deepEqual((p as Record<string, unknown>).future_field, { keep: true });
  // 只读展示字段不回写。
  for (const k of ["proxy", "lock", "permissions", "running", "origin", "project_name", "shared_with"]) {
    assert.equal(k in p, false, k);
  }
});

test("A12：编辑已有环境后切换分区不产生改动；只改名称只算一处改动", () => {
  const initial = formFromProfile(saved, { where: "local", pickedProject: "" });
  assert.deepEqual(changesOf(initial, { ...initial }), []);
  const c = changesOf(initial, { ...initial, name: "x" });
  assert.deepEqual(c.map((x) => [x.section, x.field]), [["general", "p-name"]]);
  const counts = sectionCounts(c, []);
  assert.equal(counts.general.changed, 1);
  assert.equal(counts.network.changed, 0);
});

test("A12：有代理时不保留「允许无代理」；新建时项目取当前所在，种子为 0", () => {
  const form = formFromProfile(null, { where: "local", pickedProject: "" });
  const p = profilePayload({ ...form, allowNoProxy: true, personaId: "mac-chrome" }, null, { proxyId: "px-1", projectId: "p-local", fallbackName: "未命名", geo: undefined });
  assert.equal(p.allow_no_proxy, false);
  assert.equal(p.project_id, "p-local");
  assert.equal(p.fp_seed, 0);
  assert.equal(p.name, "未命名", "名称留空用默认名");
  assert.equal(p.last_opened_at, null);
});

test("A12：团队缺项目、缺代理、半成品代理分别给出可定位的阻断项", () => {
  const base = { ...formFromProfile(null, { where: "team", pickedProject: "" }), personaId: "mac-chrome" };
  const ctx = { needsProject: true, needsProxy: true, proxyState: "empty" as const, geoBad: false, problems: 0, unknown: false };
  const b = blockersOf({ ...base, proxyMode: "saved" }, ctx);
  assert.deepEqual(b.map((x) => [x.id, x.section, x.field]), [
    ["project", "general", "p-project"],
    ["proxyMissing", "network", "p-proxy"],
  ]);
  // 选好项目与代理后没有阻断：一次提交。
  assert.deepEqual(blockersOf({ ...base, proxyMode: "saved", pickedProject: "p-team", proxyId: "px-1" }, ctx), []);
  // 现配代理只填了一半：提示补全或丢弃。
  const partial = blockersOf({ ...base, pickedProject: "p-team", proxyMode: "configure" }, { ...ctx, proxyState: "partial" });
  assert.deepEqual(partial.map((x) => [x.id, x.field, x.fix]), [["proxyPartial", "px-host", "discardProxy"]]);
  // 本机快速创建：默认路径没有阻断项。
  assert.deepEqual(blockersOf({ ...base, where: "local" }, { ...ctx, needsProject: false, needsProxy: false }), []);
});

test("A12：内联代理草稿的三种状态；编辑器版式与打开模式", () => {
  const ep = (h: string, p: string) => ({ host: h, port: p });
  assert.equal(proxyDraftState(EMPTY_PROXY, ep("", "")), "empty");
  assert.equal(proxyDraftState({ ...EMPTY_PROXY, user: "u" }, ep("", "")), "partial");
  assert.equal(proxyDraftState({ ...EMPTY_PROXY, host: "h" }, ep("h", "")), "partial");
  assert.equal(proxyDraftState({ ...EMPTY_PROXY, host: "h", port: "1080" }, ep("h", "1080")), "complete");
  assert.equal(editorLayout(1040), "wide");
  assert.equal(editorLayout(960), "wide");
  assert.equal(editorLayout(959), "medium");
  assert.equal(editorLayout(780), "medium");
  assert.equal(editorLayout(779), "narrow");
  assert.equal(initialMode(null, undefined), "quick");
  assert.equal(initialMode(saved, undefined), "full");
  assert.equal(initialMode(null, "network"), "full");
});

/** 模拟存储：代理与环境各一张表，可注入失败。 */
function fakeStore() {
  const proxies: { id: string; name: string; host: string; port: number }[] = [];
  const profiles: { id: string; name: string; project_id: string | null }[] = [{ id: "old", name: "同名", project_id: null }];
  const calls = { saveProxy: 0, saveProfile: 0 };
  let failProfile: null | (() => unknown) = null;
  let failProxy: null | (() => unknown) = null;
  let n = 0;
  const deps: SaveDeps = {
    saveProxy: async (p) => {
      calls.saveProxy += 1;
      const id = String(p.id || `px-${++n}`);
      const row = { id, name: String(p.name), host: String(p.host), port: Number(p.port) };
      const at = proxies.findIndex((x) => x.id === id);
      if (at >= 0) {
        proxies[at] = row;
      } else {
        proxies.push(row);
      }
      if (failProxy) {
        throw failProxy();
      }
      return { id };
    },
    saveProfile: async (p) => {
      calls.saveProfile += 1;
      if (failProfile) {
        const f = failProfile;
        // 超时这种情况：写入已经发生，只是没拿到回答。
        if ((f() as { lands?: boolean }).lands) {
          profiles.push({ id: `pf-${++n}`, name: String(p.name), project_id: null });
        }
        throw f();
      }
      const id = String(p.id || `pf-${++n}`);
      if (!profiles.some((x) => x.id === id)) {
        profiles.push({ id, name: String(p.name), project_id: null });
      }
      return { id };
    },
    listProxies: async () => proxies.map((x) => ({ ...x })),
    listProfiles: async () => profiles.map((x) => ({ ...x })),
  };
  return {
    deps,
    proxies,
    profiles,
    calls,
    failProfileWith: (f: null | (() => unknown)) => {
      failProfile = f;
    },
    failProxyWith: (f: null | (() => unknown)) => {
      failProxy = f;
    },
  };
}

const request = (fp = "fp-1", name = "新环境"): SaveRequest => ({
  origin: "local",
  editingId: "",
  proxy: { payload: { name: "exit-b.example.test:1080", host: "exit-b.example.test", port: 1080 }, fingerprint: fp, origin: "local", name: "exit-b.example.test:1080", host: "exit-b.example.test", port: 1080 },
  profile: (proxyId) => ({ name, proxy_id: proxyId }),
  chosenProxyId: "",
});

test("A13：内联代理成功、环境保存失败、重试——代理只建一次，重试复用其 ID", async () => {
  const s = fakeStore();
  s.failProfileWith(() => ({ status: 0, message: "no persona \"x\"", body: null }));
  const first = await runSave(s.deps, EMPTY_SESSION, request());
  assert.equal(first.kind, "failed");
  assert.equal(first.kind === "failed" && first.step, "profile");
  assert.equal(s.calls.saveProxy, 1);
  assert.equal(first.session.proxy?.id, "px-1");
  assert.equal(s.proxies.length, 1);

  s.failProfileWith(null);
  const retry = await runSave(s.deps, first.session, request());
  assert.equal(retry.kind, "saved");
  assert.equal(s.calls.saveProxy, 1, "重试没有再存代理");
  assert.equal(s.proxies.length, 1, "代理只有一条");
  const made = s.profiles.find((x) => x.name === "新环境");
  assert.ok(made);
});

test("A13：重试前改了代理草稿——按已保存的 ID 更新同一条，不新建", async () => {
  const s = fakeStore();
  s.failProfileWith(() => ({ status: 409, message: "conflict", body: null }));
  const first = await runSave(s.deps, EMPTY_SESSION, request("fp-1"));
  s.failProfileWith(null);
  assert.deepEqual(proxyPlan(first.session, { fingerprint: "fp-2", origin: "local" }), { action: "update", id: "px-1" });
  const retry = await runSave(s.deps, first.session, request("fp-2"));
  assert.equal(retry.kind, "saved");
  assert.equal(s.calls.saveProxy, 2);
  assert.equal(s.proxies.length, 1);
  // 来源换了才新建。
  assert.deepEqual(proxyPlan(retry.session, { fingerprint: "fp-2", origin: "team" }), { action: "create" });
});

test("A13：环境保存超时、结果未知——先核对：已建好则采用其 ID，不再新建第二个", async () => {
  const s = fakeStore();
  s.failProfileWith(() => ({ status: 0, message: "the agent did not answer", body: null, lands: true }));
  const first = await runSave(s.deps, EMPTY_SESSION, request("fp-1", "同名"));
  assert.equal(first.kind, "unknown");
  assert.ok(first.session.pending);
  // 未核对时阻断提交。
  const b = blockersOf({ ...formFromProfile(null, { where: "local", pickedProject: "" }), personaId: "m" }, {
    needsProject: false,
    needsProxy: false,
    proxyState: "empty",
    geoBad: false,
    problems: 0,
    unknown: true,
  });
  assert.equal(b[0].id, "unknown");
  s.failProfileWith(null);
  const r = await reconcile(s.deps, first.session);
  assert.equal(r.kind, "found");
  // 已有的同名旧环境（old）没有被当成刚建的。
  assert.notEqual(r.kind === "found" && r.id, "old");
  assert.equal(s.profiles.filter((x) => x.name === "同名").length, 2);
  assert.equal(r.session.pending, null);
  assert.equal(r.session.profileId, r.kind === "found" ? r.id : null);
});

test("A13：超时但确实没有写入——核对为「没有」，之后重试只建一个", async () => {
  const s = fakeStore();
  s.failProfileWith(() => ({ status: 504, message: "gateway timeout", body: null }));
  const first = await runSave(s.deps, EMPTY_SESSION, request());
  assert.equal(first.kind, "unknown");
  const r = await reconcile(s.deps, first.session);
  assert.equal(r.kind, "absent");
  s.failProfileWith(null);
  const retry = await runSave(s.deps, r.session, request());
  assert.equal(retry.kind, "saved");
  assert.equal(s.profiles.filter((x) => x.name === "新环境").length, 1);
  assert.equal(s.calls.saveProxy, 1);
});

test("A13：代理保存超时——核对找到它后复用，不建第二个代理", async () => {
  const s = fakeStore();
  s.failProxyWith(() => ({ status: 0, message: "operation timed out", body: null }));
  const first = await runSave(s.deps, EMPTY_SESSION, request());
  assert.equal(first.kind, "unknown");
  assert.equal(first.kind === "unknown" && first.step, "proxy");
  s.failProxyWith(null);
  const r = await reconcile(s.deps, first.session);
  assert.equal(r.kind, "found");
  const retry = await runSave(s.deps, r.session, request());
  assert.equal(retry.kind, "saved");
  assert.equal(s.proxies.length, 1);
  assert.equal(s.calls.saveProxy, 1);
});

test("A13：失败分类——超时、网关、Agent 无回答为未知；4xx、应用错误码为明确失败", () => {
  assert.equal(failureKind({ status: 504 }), "unknown");
  assert.equal(failureKind({ status: 502 }), "unknown");
  assert.equal(failureKind({ status: 0, message: "the agent did not answer" }), "unknown");
  assert.equal(failureKind({ status: 0, message: "Request failed: operation timed out" }), "unknown");
  assert.equal(failureKind({ status: 409, message: "conflict" }), "failed");
  assert.equal(failureKind({ status: 500, message: "db" }), "failed");
  assert.equal(failureKind({ status: 0, message: "x", code: "err.teamProfileNeedsProxy" }), "failed");
  assert.equal(failureKind({ status: 0, message: "no persona \"x\"" }), "failed");
});

test("A13：没有快照时只接受唯一的新匹配", () => {
  const list = [{ id: "a", name: "同名" }, { id: "b", name: "同名" }];
  assert.equal(findNew(list, null, (x) => x.name === "同名"), null);
  assert.equal(findNew(list, ["a"], (x) => x.name === "同名")?.id, "b");
});

test("A13：同步闩——同一帧的第二次提交被拒绝，离开后可再次提交", () => {
  const latch = createLatch();
  assert.equal(latch.enter(), true);
  assert.equal(latch.enter(), false);
  latch.leave();
  assert.equal(latch.enter(), true);
});

test("A13：已生效项——账号保存与扩展各列一次，已存好的代理排在最前", () => {
  let list = addApplied([], { kind: "login", label: "shop.example" });
  list = addApplied(list, { kind: "login", label: "shop.example" });
  list = addApplied(list, { kind: "extension", label: "Wallet" });
  assert.equal(list.length, 2);
  const out = appliedOnCancel({ ...EMPTY_SESSION, proxy: { id: "px-1", origin: "local", fingerprint: "f", name: "exit-b:1080" } }, list);
  assert.deepEqual(out.map((x) => x.kind), ["proxy", "login", "extension"]);
  assert.deepEqual(appliedOnCancel(EMPTY_SESSION, []), []);
});

test("A13：内联代理的指纹随来源与内容变化", () => {
  const ep = { host: "h", port: "1" };
  const a = proxyFingerprint({ ...EMPTY_PROXY, host: "h", port: "1" }, ep, "local");
  assert.equal(a, proxyFingerprint({ ...EMPTY_PROXY, host: "h", port: "1" }, ep, "local"));
  assert.notEqual(a, proxyFingerprint({ ...EMPTY_PROXY, host: "h", port: "1" }, ep, "team"));
  assert.notEqual(a, proxyFingerprint({ ...EMPTY_PROXY, host: "h", port: "1", pass: "p" }, ep, "local"));
});
