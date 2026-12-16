// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// docs/27b N01：诊断标题、辅助功能名称、通知、复制的报告里不得出现凭据。
// 只用专门的虚构标记串 XB-SECRET-MARKER-7f3a，断言它及其编码形式都不出现。

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Diagnosis } from "../src/api";
import { proxyUrl } from "../src/proxyUrl";
import { diagnosisHeading, redactDiagnosis, reportText, savedSummary } from "../src/proxyDiagnostics";
import { redactText, secretsOf, summaryFromFields, summaryFromUrl, urlCarriesSecret } from "../src/redact";

const MARKER = "XB-SECRET-MARKER-7f3a";
const b64url = (s: string) => Buffer.from(s).toString("base64url");

// 测试用翻译：键原样带出变量，便于断言。
const t = (key: string, vars?: Record<string, string | number>) => {
  const zh: Record<string, string> = {
    "net.title": "网络 — {name}",
    "net.titleDraft": "网络诊断 · 当前草稿",
    "net.configFallback": "代理配置",
  };
  let s = zh[key] ?? key;
  for (const [k, v] of Object.entries(vars ?? {})) {
    s = s.replace(`{${k}}`, String(v));
  }
  return s;
};

/** 一段文字里是否残留标记或其编码。 */
function leaks(text: string): boolean {
  return [MARKER, b64url(MARKER), encodeURIComponent(MARKER)].some((f) => text.includes(f));
}

const WG_CONF = `[Interface]\nPrivateKey = ${MARKER}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\nAddress = 10.2.0.2/32\n\n[Peer]\nPublicKey = QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI=\nEndpoint = vpn.example.test:51820\n`;
const NODE = JSON.stringify({ type: "vless", server: "node.example.test", port: 443, uuid: `${MARKER}-uuid`, name: "演示节点" });

test("基线复现：旧标题公式在新建代理时直接显示带口令的 URL", () => {
  const url = proxyUrl("socks5", "exit.example.test", 1080, "bob", MARKER);
  // NetworkReport 修复前：t("net.title", { name: proxy?.name ?? proxy?.display ?? url })，新建时 proxy 为 null。
  const proxy = null as { name?: string; display?: string } | null;
  const oldTitle = `网络 — ${proxy?.name ?? proxy?.display ?? url}`;
  assert.ok(leaks(oldTitle), "修复前标题含口令");
});

test("N01 草稿标题固定为「当前草稿」，副标题只有协议与地址", () => {
  for (const url of [
    proxyUrl("socks5", "exit.example.test", 1080, "bob", MARKER),
    proxyUrl("http", "exit.example.test", 8080, MARKER, MARKER),
    proxyUrl("wireguard", "vpn.example.test", 51820, null, WG_CONF),
    proxyUrl("mihomo", "node.example.test", 443, null, NODE),
  ]) {
    const secrets = secretsOf({ password: MARKER, conf: WG_CONF, node: NODE });
    const h = diagnosisHeading(t, { kind: "draft", summary: summaryFromUrl(url) }, secrets);
    assert.equal(h.title, "网络诊断 · 当前草稿");
    assert.ok(!leaks(h.title) && !leaks(h.subtitle), `${h.title} / ${h.subtitle}`);
    assert.match(h.subtitle, /^(socks5|http|wireguard|mihomo) · [a-z.]+:\d+$/);
  }
});

test("N01 地址解析失败时回退到「代理配置」", () => {
  for (const url of ["", "not a proxy", `${MARKER}@exit:1080`, "socks5://exit.example.test", "socks5://a b:1"]) {
    const h = diagnosisHeading(t, { kind: "draft", summary: summaryFromUrl(url) });
    assert.equal(h.subtitle, "代理配置", url);
  }
  assert.equal(summaryFromFields("socks5", `bob:${MARKER}@exit`, "1080"), null, "主机栏里粘贴了认证段");
});

test("N01 已保存节点用别名；别名本身带 URL 认证或密钥时也隐去", () => {
  const h = diagnosisHeading(t, {
    kind: "saved",
    name: `socks5://bob:${MARKER}@exit.example.test:1080`,
    summary: savedSummary("socks5", "exi***a1b2.example.test:1080"),
  });
  assert.ok(!leaks(h.title), h.title);
  assert.equal(h.subtitle, "socks5 · exi***a1b2.example.test:1080", "服务器打码后的地址照常显示");
  const plain = diagnosisHeading(t, { kind: "saved", name: "欧洲住宅 1", summary: null });
  assert.equal(plain.title, "网络 — 欧洲住宅 1");
  assert.equal(plain.subtitle, "代理配置");
});

test("N01 错误详情、复制的报告按同一清单脱敏：口令、配置、节点、检测地址与轮换链接", () => {
  const checker = `https://ip.example.test/json?token=${MARKER}`;
  const rotate = `https://provider.example.test/rotate/${MARKER}?key=${MARKER}`;
  const secrets = secretsOf({ password: MARKER, conf: WG_CONF, node: NODE, rotateUrl: rotate, checkerUrl: checker });
  const report: Diagnosis = {
    ok: false,
    steps: [
      { step: "parse", ok: true, ms: null, detail: `socks5 proxy exit.example.test:1080, with credentials`, code: null },
      { step: "reach", ok: true, ms: 12, detail: `expected scheme://, got "bob:${MARKER}@exit:1080"`, code: null },
      { step: "tunnel", ok: false, ms: 30, detail: `"PrivateKey: ${MARKER}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" is not Key = Value`, code: "wg_config" },
      { step: "exit", ok: false, ms: 40, detail: `error sending request for url (${checker})`, code: "checker_failed" },
    ],
    exit: { ip: null, country: null, region: null, city: null, timezone: null, org: null },
    notes: [{ code: "x", detail: `mihomo://node:${b64url(NODE)}@node.example.test:443 · ${rotate}` }],
  };
  const shown = redactDiagnosis(report, secrets);
  for (const s of shown.steps) {
    assert.ok(!leaks(s.detail), s.detail);
  }
  assert.ok(!leaks(shown.notes[0].detail), shown.notes[0].detail);
  const h = diagnosisHeading(t, { kind: "draft", summary: summaryFromFields("socks5", "exit.example.test", 1080) }, secrets);
  const copied = reportText(t, h, report, secrets);
  assert.ok(!leaks(copied), copied);
  assert.ok(copied.includes("exit.example.test"), "允许字段保留");
});

test("N01 没有已知秘密时，按形状隐去 URL 认证段、密钥参数和长串数据", () => {
  const text = `failed: http://bob:${MARKER}@exit.example.test:8080 via https://ip.example.test/?api_key=${MARKER}&lang=zh ${b64url(MARKER + MARKER)}`;
  const out = redactText(text);
  assert.ok(!leaks(out), out);
  assert.ok(out.includes("lang=zh") && out.includes("exit.example.test:8080"), out);
});

test("检测地址与轮换链接里的密钥可被识别", () => {
  assert.equal(urlCarriesSecret("https://ipinfo.io/json"), false);
  assert.equal(urlCarriesSecret(`https://ipinfo.io/json?token=${MARKER}`), true);
  assert.equal(urlCarriesSecret(`https://u:${MARKER}@ip.example.test/`), true);
  assert.equal(urlCarriesSecret("/Users/me/dbip-city.mmdb"), false);
  assert.equal(urlCarriesSecret("https://ip.example.test/?lang=zh"), false);
});
