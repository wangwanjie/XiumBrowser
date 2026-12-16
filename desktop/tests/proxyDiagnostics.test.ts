// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// docs/27b N02–N04 的可重复部分（纯逻辑）：检测目标互斥、来源显式、团队草稿不把旧凭据
// 带到新地址、草稿代次与迟到结果、轮换后复测失败时出口待确认。数据全部虚构。

import { test } from "node:test";
import assert from "node:assert/strict";
import { settleCheck } from "../src/proxyAction";
import {
  createRequestGate,
  currentEntry,
  draftFingerprint,
  nextRevision,
  planCheck,
  profileDiagnosis,
  validateTarget,
  type CheckEntry,
  type DraftInput,
  type ProxyTarget,
  type RevisionState,
  type SavedRef,
} from "../src/proxyDiagnostics";
import { proxyUrl } from "../src/proxyUrl";

const MARKER = "XB-SECRET-MARKER-7f3a";

const teamSaved: SavedRef = {
  origin: "team", id: "px-1", kind: "socks5", host: "exit-a.example.test", port: 1080,
  username: null, secret: null, checker: null, sealed: true,
};
const localSaved: SavedRef = {
  origin: "local", id: "px-1", kind: "socks5", host: "exit-a.example.test", port: 1080,
  username: "bob", secret: MARKER, checker: null, sealed: false,
};
const draft = (over: Partial<DraftInput>): DraftInput => {
  const d: DraftInput = { origin: "team", kind: "socks5", host: "exit-a.example.test", port: "1080", user: "", secret: "", checker: "", url: "", ...over };
  return { ...d, url: proxyUrl(d.kind, d.host, d.port, d.user, d.secret) };
};

test("基线复现：旧表单检测同时带输入 URL 与已保存 ID，两种意图混在一起", () => {
  // 修复前 ProxyForm.runCheck：api.checkProxy(url, checker, editing.id)，诊断还缺来源。
  const old = { intent: "draft", origin: "team", url: proxyUrl("socks5", "exit-b.example.test", 1080, "", ""), id: "px-1" } as unknown as ProxyTarget;
  assert.equal(validateTarget(old), "err.proxyTargetInvalid");
  const noOrigin = { intent: "saved", id: "px-1" } as unknown as ProxyTarget;
  assert.equal(validateTarget(noOrigin), "err.proxyTargetInvalid", "来源缺失不再按壳的模式猜");
});

test("N02 已保存节点显式带来源与 ID；共享来源明确拒绝", () => {
  assert.equal(validateTarget({ intent: "saved", origin: "local", id: "px-1" }), null);
  assert.equal(validateTarget({ intent: "saved", origin: "team", id: "px-1" }), null);
  assert.equal(validateTarget({ intent: "saved", origin: "shared", id: "px-1" }), "err.proxySharedCheck");
  assert.equal(validateTarget({ intent: "saved", origin: "local", id: "" }), "err.proxyTargetInvalid");
  // 环境行的诊断：同名、同 ID 的本机与团队节点各自带自己的来源。
  const proxy = { id: "px-1", name: "同名节点", kind: "socks5", display: "exit-a.example.test:1080" };
  assert.deepEqual(profileDiagnosis("local", proxy).target, { intent: "saved", origin: "local", id: "px-1" });
  assert.deepEqual(profileDiagnosis("team", proxy).target, { intent: "saved", origin: "team", id: "px-1" });
});

test("N02 草稿不带 ID；借用已保存凭据只限团队、且草稿不能自带认证", () => {
  assert.equal(validateTarget({ intent: "draft", origin: "local", url: "socks5://h.example.test:1" }), null);
  assert.equal(validateTarget({ intent: "draft", origin: "local", url: "" }), "err.proxyTargetInvalid");
  assert.equal(validateTarget({ intent: "draft", origin: "team", url: "socks5://h.example.test:1", keep_credentials_of: "px-1" }), null);
  assert.equal(validateTarget({ intent: "draft", origin: "local", url: "socks5://h.example.test:1", keep_credentials_of: "px-1" }), "err.proxyTargetInvalid");
  assert.equal(validateTarget({ intent: "draft", origin: "team", url: `socks5://u:${MARKER}@h.example.test:1`, keep_credentials_of: "px-1" }), "err.proxyTargetInvalid");
});

test("N03 团队节点改了地址、凭据栏仍显示「已保存」：禁止发送", () => {
  const plan = planCheck(draft({ host: "exit-b.example.test" }), teamSaved);
  assert.deepEqual(plan, { intent: "blocked", reason: "addressChanged" });
  assert.deepEqual(planCheck(draft({ port: "1081" }), teamSaved), { intent: "blocked", reason: "addressChanged" });
  assert.deepEqual(planCheck(draft({ kind: "http" }), teamSaved), { intent: "blocked", reason: "addressChanged" });
});

test("N03 团队节点未改动：测已保存节点；只改检测服务：借用凭据测草稿，URL 不含凭据", () => {
  assert.deepEqual(planCheck(draft({}), teamSaved), { intent: "saved", target: { intent: "saved", origin: "team", id: "px-1" } });
  const plan = planCheck(draft({ checker: "https://ip.example.test/json" }), teamSaved);
  assert.equal(plan.intent, "draft");
  assert.deepEqual(plan.intent === "draft" && plan.target, {
    intent: "draft", origin: "team", url: "socks5://exit-a.example.test:1080", keep_credentials_of: "px-1",
  });
  assert.equal(plan.intent === "draft" && validateTarget(plan.target), null);
});

test("N03 团队草稿显式输入新凭据：测草稿，不借用旧凭据；只填一半：拒绝", () => {
  const plan = planCheck(draft({ host: "exit-b.example.test", user: "new", secret: MARKER }), teamSaved);
  assert.equal(plan.intent, "draft");
  if (plan.intent === "draft") {
    assert.equal(plan.keepsSaved, false);
    assert.equal((plan.target as { keep_credentials_of?: string }).keep_credentials_of, undefined);
    assert.equal((plan.target as { id?: string }).id, undefined, "草稿不带已保存 ID，原节点的记录不变");
  }
  assert.deepEqual(planCheck(draft({ host: "exit-b.example.test", user: "new" }), teamSaved), { intent: "blocked", reason: "needsBoth" });
  // WireGuard 的整段配置就是凭据，粘贴新配置即可测。
  const wg = planCheck(draft({ kind: "wireguard", host: "vpn.example.test", port: "51820", secret: "[Interface]\n" }), teamSaved);
  assert.equal(wg.intent, "draft");
});

test("N03 本机节点：与已保存一致测已保存（可更新记录），改了任何一项就测草稿（不带 ID）", () => {
  const same = draft({ origin: "local", user: "bob", secret: MARKER });
  assert.deepEqual(planCheck(same, localSaved), { intent: "saved", target: { intent: "saved", origin: "local", id: "px-1" } });
  for (const over of [{ host: "exit-b.example.test" }, { secret: "other-pass" }, { checker: "https://ip.example.test/" }]) {
    const plan = planCheck(draft({ origin: "local", user: "bob", secret: MARKER, ...over }), localSaved);
    assert.equal(plan.intent, "draft", JSON.stringify(over));
    assert.equal((plan as { target: { id?: string } }).target.id, undefined);
  }
  assert.deepEqual(planCheck(draft({ host: "" }), null), { intent: "blocked", reason: "incomplete" });
});

/** 按 useDraftCheck 的顺序模拟：渲染推进代次、点击冻结目标、返回时核对。 */
function harness() {
  let rev: RevisionState = { fp: draftFingerprint(["A"]), n: 0 };
  const gate = createRequestGate();
  let entry: CheckEntry<string> | null = null;
  return {
    render(fp: string) {
      rev = nextRevision(rev, draftFingerprint([fp]));
      return rev.n;
    },
    start() {
      return gate.begin(rev.n);
    },
    finish(ticket: ReturnType<typeof gate.begin>, result: string) {
      if (gate.accepts(ticket, rev.n)) {
        entry = { result, revision: ticket.revision, intent: "draft", at: 0 };
        return true;
      }
      return false;
    },
    shown() {
      return currentEntry(entry, rev.n)?.result ?? null;
    },
  };
}

test("N04 A 检测中改成 B，B 先返回、A 最后返回：A 被丢弃，只显示 B", () => {
  const h = harness();
  const a = h.start();
  h.render("B");
  const b = h.start();
  assert.equal(h.finish(b, "B 的出口"), true);
  assert.equal(h.finish(a, "A 的出口"), false, "迟到的 A 结果丢弃");
  assert.equal(h.shown(), "B 的出口");
});

test("N04 A 返回前改成 B 且未重新检测：A 结果不显示，预览与保存拿不到它", () => {
  const h = harness();
  const a = h.start();
  h.render("B");
  assert.equal(h.finish(a, "A 的出口"), false);
  assert.equal(h.shown(), null);
});

test("N04 已显示的结果随草稿变化失效；改回原值也不复用旧代次", () => {
  const h = harness();
  const a = h.start();
  assert.equal(h.finish(a, "A 的出口"), true);
  assert.equal(h.shown(), "A 的出口");
  const r1 = h.render("B");
  assert.equal(h.shown(), null, "从检测推断出的时区、国家、出口立即失效");
  const r2 = h.render("A");
  assert.ok(r2 > r1, "代次单调递增");
  assert.equal(h.shown(), null);
  // 同一指纹重复渲染不改变代次（严格模式双重渲染）。
  assert.equal(h.render("A"), r2);
});

test("N04 轮换成功后复测失败：当前出口显示待确认，不回退到旧出口", () => {
  const old = { ip: "198.51.100.7", country: "DE" };
  const failed = settleCheck({ ok: false, error_code: "timeout" }, { rechecking: true, previousExit: old, error: "出口待确认 · 超时" });
  assert.equal(failed.exit, null);
  assert.equal(failed.afterRotation, true);
  assert.equal(failed.status, "error");
  const rejected = settleCheck(null, { rechecking: true, previousExit: old });
  assert.equal(rejected.exit, null);
  assert.equal(rejected.afterRotation, true);
  // 普通检测失败保留原出口；成功换成新出口。
  const plain = settleCheck({ ok: false }, { rechecking: false, previousExit: old });
  assert.deepEqual(plain.exit, old);
  assert.equal(plain.afterRotation, undefined);
  const ok = settleCheck({ ok: true, ip: "203.0.113.9", country: "FR", ms: 120 }, { rechecking: true, previousExit: old });
  assert.deepEqual(ok.exit, { ip: "203.0.113.9", country: "FR", timezone: undefined });
  assert.equal(ok.status, "ok");
});
