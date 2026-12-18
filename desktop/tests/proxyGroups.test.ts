// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// 代理分组的纯逻辑：归组、搜索、同名区分、订阅合并、删除影响、折叠状态。
// 运行：npm test（Node 内置测试器，无额外依赖）。数据全部虚构。

import { test } from "node:test";
import assert from "node:assert/strict";
import type { LocalProxy, MihomoNode, Profile } from "../src/api";
import {
  COLLAPSED_KEY,
  UNGROUPED,
  defaultGroupName,
  deleteImpact,
  groupProxies,
  groupSuffix,
  loadCollapsed,
  planMerge,
  saveCollapsed,
  subscriptionHost,
  updatedProxy,
} from "../src/proxyGroups";

function px(over: Partial<LocalProxy> & { id: string; name: string }): LocalProxy {
  return {
    kind: "mihomo",
    host: "203.0.113.1",
    port: 443,
    username: null,
    password: null,
    last_country: null,
    last_ip: null,
    rotate_url: null,
    checker_url: null,
    ...over,
  };
}

function node(name: string, server: string, port = 443, extra = ""): MihomoNode {
  return { name, kind: "vless", server, port, node: JSON.stringify({ name, server, port, extra }) };
}

const A = { group_id: "g-a", group_name: "订阅 A", source_host: "a.example" };
const B = { group_id: "g-b", group_name: "订阅 B" };

const rows: LocalProxy[] = [
  px({ id: "1", name: "HK-01", host: "hk.a.example", ...A }),
  px({ id: "2", name: "JP-01", host: "jp.a.example", ...A }),
  px({ id: "3", name: "HK-01", host: "hk.b.example", ...B }),
  px({ id: "4", name: "手动出口", kind: "socks5", host: "198.51.100.7", port: 1080 }),
  // 旧数据：字段整个缺省。
  { ...px({ id: "5", name: "老代理", kind: "http", host: "198.51.100.8", port: 8080 }), group_id: undefined },
];

test("按分组归组：分组按名称排序，未分组的放最后，组内用传入的排序", () => {
  const byName = (list: LocalProxy[]) => [...list].sort((a, b) => b.name.localeCompare(a.name));
  const groups = groupProxies(rows, "", byName);
  assert.deepEqual(groups.map((g) => g.key), ["g-a", "g-b", UNGROUPED]);
  assert.equal(groups[0].name, "订阅 A");
  assert.equal(groups[0].sourceHost, "a.example");
  assert.equal(groups[1].sourceHost, null);
  assert.deepEqual(groups[0].proxies.map((p) => p.id), ["2", "1"], "组内按传入的排序");
  assert.equal(groups[2].name, null);
  assert.deepEqual(groups[2].all.map((p) => p.id).sort(), ["4", "5"], "缺省字段与 null 都算未分组");
});

test("搜索只在组内过滤，没有命中的分组隐藏；能按分组名搜", () => {
  const hk = groupProxies(rows, "hk");
  assert.deepEqual(hk.map((g) => g.key), ["g-a", "g-b"], "未分组里没有 HK，整组隐藏");
  assert.deepEqual(hk[0].proxies.map((p) => p.id), ["1"]);
  assert.equal(hk[0].all.length, 2, "all 不受搜索影响");

  const byGroup = groupProxies(rows, "订阅 b");
  assert.deepEqual(byGroup.map((g) => g.key), ["g-b"]);

  assert.deepEqual(groupProxies(rows, "不存在"), []);
});

test("同名节点在选择框里带上分组名；未分组的保持原样", () => {
  assert.equal(`HK-01${groupSuffix(rows[0])}`, "HK-01 · 订阅 A");
  assert.equal(`HK-01${groupSuffix(rows[2])}`, "HK-01 · 订阅 B");
  assert.equal(groupSuffix(rows[3]), "");
  assert.equal(groupSuffix({ group_name: "   " }), "");
});

test("默认分组名：订阅取主机名（不带路径和 token），粘贴用标签加时间", () => {
  assert.equal(subscriptionHost("https://sub.example.com/api/v1/client?token=SECRET"), "sub.example.com");
  assert.equal(subscriptionHost("vless://abc@1.2.3.4:443"), null);
  assert.equal(defaultGroupName(" https://sub.example.com/x?token=SECRET ", "粘贴导入"), "sub.example.com");
  const at = new Date(2026, 11, 17, 9, 5);
  assert.equal(defaultGroupName("vless://abc@1.2.3.4:443#x", "粘贴导入", at), "粘贴导入 2026-12-17 09:05");
});

test("更新订阅：按配置、名称+地址、唯一名称、唯一地址依次配对", () => {
  const sameConfig = node("HK-01", "hk.a.example");
  const existing = [
    px({ id: "1", name: "HK-01", host: "hk.a.example", password: sameConfig.node, ...A }),
    px({ id: "2", name: "JP-01", host: "jp-old.a.example", password: "{}", ...A }),
    px({ id: "3", name: "US-01", host: "us.a.example", password: "{}", ...A }),
    px({ id: "4", name: "SG-01", host: "sg.a.example", password: "{}", ...A }),
  ];
  const incoming = [
    sameConfig, // 1：配置完全相同，未变
    node("JP-01", "jp-new.a.example"), // 2：服务器换了，名称唯一
    node("US-01 Premium", "us.a.example"), // 3：改名，地址唯一
    node("KR-01", "kr.a.example"), // 新增
  ];
  const plan = planMerge(existing, incoming);
  assert.deepEqual(plan.update.map((u) => [u.proxy.id, u.node.name, u.changed]), [
    ["1", "HK-01", false],
    ["2", "JP-01", true],
    ["3", "US-01 Premium", true],
  ]);
  assert.deepEqual(plan.add.map((n) => n.name), ["KR-01"]);
  assert.deepEqual(plan.gone.map((p) => p.id), ["4"]);

  // 更新后 id、分组、其他字段不变，引用它的环境不受影响。
  const next = updatedProxy(existing[1], incoming[1]);
  assert.equal(next.id, "2");
  assert.equal(next.group_id, "g-a");
  assert.equal(next.host, "jp-new.a.example");
  assert.equal(next.password, incoming[1].node);
});

test("更新订阅：同名不唯一时不靠名称配对，重复节点按顺序一一配对", () => {
  const existing = [
    px({ id: "1", name: "Auto", host: "x1.example", ...B }),
    px({ id: "2", name: "Auto", host: "x2.example", ...B }),
  ];
  // 两个都换了地址：名称不唯一，无法确定谁是谁，宁可新增 + 标记消失，也不乱配。
  const moved = planMerge(existing, [node("Auto", "y1.example"), node("Auto", "y2.example")]);
  assert.equal(moved.update.length, 0);
  assert.equal(moved.add.length, 2);
  assert.equal(moved.gone.length, 2);

  // 名称和地址都相同的重复节点，按出现顺序配对。团队代理读不到配置，一律视为可能变了。
  const dup = [px({ id: "1", name: "Auto", host: "x.example", ...B }), px({ id: "2", name: "Auto", host: "x.example", ...B })];
  const same = planMerge(dup, [node("Auto", "x.example"), node("Auto", "x.example")]);
  assert.deepEqual(same.update.map((u) => [u.proxy.id, u.changed]), [["1", true], ["2", true]]);
  assert.equal(same.add.length + same.gone.length, 0);
});

test("删除影响：节点数、被使用的节点数、引用它们的环境数", () => {
  const profiles = [
    { id: "p1", proxy: { id: "1" } },
    { id: "p2", proxy: { id: "1" } },
    { id: "p3", proxy: { id: "3" } },
    { id: "p4", proxy: null },
  ] as unknown as Profile[];
  assert.deepEqual(deleteImpact(rows.slice(0, 2), profiles), { nodes: 2, nodesInUse: 1, profiles: 2 });
  assert.deepEqual(deleteImpact([rows[3]], profiles), { nodes: 1, nodesInUse: 0, profiles: 0 });
});

test("折叠状态：带版本号的键，坏数据读作全部展开", () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  assert.equal(COLLAPSED_KEY.endsWith(".v1"), true);
  assert.equal(loadCollapsed(storage).size, 0);
  saveCollapsed(storage, new Set(["g-a", UNGROUPED]));
  assert.deepEqual([...loadCollapsed(storage)].sort(), ["", "g-a"]);
  store.set(COLLAPSED_KEY, "{not json");
  assert.equal(loadCollapsed(storage).size, 0);
  store.set(COLLAPSED_KEY, JSON.stringify({ a: 1 }));
  assert.equal(loadCollapsed(storage).size, 0);
  assert.equal(loadCollapsed(undefined).size, 0);
});

test("代理页来源：记住上次选择，首次与不可用时回退本机", async () => {
  const { ORIGIN_KEY, loadProxyOrigin, saveProxyOrigin, pickInitialOrigin } = await import("../src/proxyGroups");
  const mem = new Map<string, string>();
  const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  assert.equal(loadProxyOrigin(storage), null);
  assert.equal(pickInitialOrigin(null, true), "local");
  saveProxyOrigin(storage, "team");
  assert.equal(mem.get(ORIGIN_KEY), "team");
  assert.equal(pickInitialOrigin(loadProxyOrigin(storage), true), "team");
  assert.equal(pickInitialOrigin(loadProxyOrigin(storage), false), "local");
  mem.set(ORIGIN_KEY, "garbage");
  assert.equal(loadProxyOrigin(storage), null);
  assert.equal(loadProxyOrigin(undefined), null);
});
