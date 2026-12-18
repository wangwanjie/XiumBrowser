// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 代理分组（订阅导入 / 粘贴导入）的纯逻辑：归组、搜索、同名区分、订阅合并、删除影响。
 *
 *  分组信息存在每个代理自己身上（`group_id` 稳定标识 + `group_name` 显示名），
 *  没有单独的分组表：本机库和团队服务端都只多两列可空字段，旧数据读作未分组。
 *  订阅地址只存在本机（agent 用 vault 密封），界面只看得到 `source_host`。
 *
 *  这里不依赖 React，测试见 tests/proxyGroups.test.ts。 */

import type { LocalProxy, MihomoNode, Profile } from "./api";

/** 未分组（手动添加、旧数据、旧服务端）的分组键。 */
export const UNGROUPED = "";

/** 一个分组在列表里的样子。 */
export interface ProxyGroupView {
  /** `group_id`；未分组为 `UNGROUPED`。 */
  key: string;
  /** 显示名；未分组为 null，由界面显示「未分组 / 手动添加」。 */
  name: string | null;
  /** 订阅地址的主机名（只在本机代理上有）。有它才能直接「更新订阅」。 */
  sourceHost: string | null;
  /** 当前搜索下可见的节点，已按列表排序。 */
  proxies: LocalProxy[];
  /** 分组里全部节点（不受搜索影响），批量操作和计数用。 */
  all: LocalProxy[];
}

export function groupKey(p: Pick<LocalProxy, "group_id">): string {
  return p.group_id?.trim() || UNGROUPED;
}

export function groupName(p: Pick<LocalProxy, "group_name">): string | null {
  return p.group_name?.trim() || null;
}

/** 选择框里节点名后面的分组后缀，例如「HK-01 · 订阅 A」。未分组时为空串，
 *  这样手动添加的代理在下拉框里和以前一模一样。 */
export function groupSuffix(p: Pick<LocalProxy, "group_name">): string {
  const name = groupName(p);
  return name ? ` · ${name}` : "";
}

/** 搜索：名称、地址、类型、用户名、分组名，大小写不敏感，空格分隔的每个词都要命中。 */
export function proxyMatches(p: LocalProxy, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return true;
  }
  const hay = [p.name, p.host, `${p.host}:${p.port}`, p.kind, p.username ?? "", groupName(p) ?? "", p.last_country ?? "", p.last_ip ?? ""]
    .join("\n")
    .toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** 把代理按分组归好。
 *
 *  - 分组按名称排序，未分组的放在最后；
 *  - `sort` 只在组内排序（列表表头的排序就是它）；
 *  - 有搜索词时，没有命中节点的分组整个隐藏；没有搜索词时空组不会出现（分组只由节点构成）。 */
export function groupProxies(
  rows: LocalProxy[],
  query: string,
  sort: (list: LocalProxy[]) => LocalProxy[] = (list) => list,
): ProxyGroupView[] {
  const byKey = new Map<string, LocalProxy[]>();
  for (const p of rows) {
    const key = groupKey(p);
    const list = byKey.get(key);
    if (list) {
      list.push(p);
    } else {
      byKey.set(key, [p]);
    }
  }
  const groups: ProxyGroupView[] = [];
  for (const [key, all] of byKey) {
    const shown = all.filter((p) => proxyMatches(p, query));
    if (shown.length === 0 && query.trim()) {
      continue;
    }
    groups.push({
      key,
      // 同一分组的名称本应一致；不一致时（改名中途失败）取第一个非空的，界面上改一次名即可统一。
      name: key === UNGROUPED ? null : all.map(groupName).find((n) => n !== null) ?? null,
      sourceHost: all.map((p) => p.source_host ?? null).find((h) => !!h) ?? null,
      proxies: sort(shown),
      all,
    });
  }
  groups.sort((a, b) => {
    if (a.key === UNGROUPED || b.key === UNGROUPED) {
      return a.key === UNGROUPED ? (b.key === UNGROUPED ? 0 : 1) : -1;
    }
    return (a.name ?? "").localeCompare(b.name ?? "", undefined, { numeric: true, sensitivity: "base" })
      || a.key.localeCompare(b.key);
  });
  return groups;
}

/** 订阅地址的主机名，只用于默认分组名和显示；路径、查询串（常带 token）一律不要。 */
export function subscriptionHost(source: string): string | null {
  const text = source.trim();
  if (!/^https?:\/\/\S+$/i.test(text)) {
    return null;
  }
  try {
    return new URL(text).hostname || null;
  } catch {
    return null;
  }
}

/** 导入时的默认分组名：订阅地址取主机名；粘贴的文本用「粘贴导入 + 时间」。 */
export function defaultGroupName(source: string, pastedLabel: string, now: Date = new Date()): string {
  const host = subscriptionHost(source);
  if (host) {
    return host;
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  return `${pastedLabel} ${stamp}`;
}

/** 新分组的稳定标识。 */
export function newGroupId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === "function") {
    return c.randomUUID();
  }
  return `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// ---- 更新订阅：按节点身份合并 -------------------------------------------------

export interface MergePlan {
  /** 已有节点与新读到的节点配对。`changed` 为 false 表示内容没变，可以跳过保存。 */
  update: { proxy: LocalProxy; node: MihomoNode; changed: boolean }[];
  /** 新出现的节点。 */
  add: MihomoNode[];
  /** 订阅里已经没有的旧节点。 */
  gone: LocalProxy[];
}

/** 新节点保存成代理时的名称，与导入时一致。 */
export function nodeName(node: MihomoNode): string {
  return node.name || `${node.server}:${node.port}`;
}

/** 把重新读到的订阅节点和分组里已有的节点对上。
 *
 *  身份按可信程度依次配对，每一轮配上的两边都不再参与后面的轮次：
 *  1. 节点配置（JSON）完全相同——本机代理才有（团队代理的配置在服务端密封着）；
 *  2. 名称 + 服务器 + 端口都相同；
 *  3. 名称相同且在两边都唯一——服务商换了服务器地址；
 *  4. 服务器 + 端口相同且在两边都唯一——服务商改了节点名。
 *  配上的节点更新原记录（id 不变，引用它的环境不受影响）；剩下的新节点新增，
 *  剩下的旧节点归入 `gone`，由用户决定是否删除。 */
export function planMerge(existing: LocalProxy[], incoming: MihomoNode[]): MergePlan {
  const leftOld = new Set(existing.map((_, i) => i));
  const leftNew = new Set(incoming.map((_, i) => i));
  const pairs: { o: number; n: number }[] = [];

  const pass = (keyOld: (p: LocalProxy) => string | null, keyNew: (n: MihomoNode) => string | null, unique: boolean) => {
    const olds = new Map<string, number[]>();
    for (const i of leftOld) {
      const k = keyOld(existing[i]);
      if (k !== null) {
        olds.set(k, [...(olds.get(k) ?? []), i]);
      }
    }
    const news = new Map<string, number[]>();
    for (const i of leftNew) {
      const k = keyNew(incoming[i]);
      if (k !== null) {
        news.set(k, [...(news.get(k) ?? []), i]);
      }
    }
    for (const [k, ns] of news) {
      const os = olds.get(k);
      if (!os) {
        continue;
      }
      if (unique && (os.length !== 1 || ns.length !== 1)) {
        continue;
      }
      // 非唯一键按出现顺序一一配对（订阅里同名同地址的重复节点）。
      const count = Math.min(os.length, ns.length);
      for (let j = 0; j < count; j++) {
        pairs.push({ o: os[j], n: ns[j] });
        leftOld.delete(os[j]);
        leftNew.delete(ns[j]);
      }
    }
  };

  pass((p) => (p.password ? p.password : null), (n) => n.node, false);
  pass((p) => `${p.name}\n${p.host}\n${p.port}`, (n) => `${nodeName(n)}\n${n.server}\n${n.port}`, false);
  pass((p) => p.name, (n) => nodeName(n), true);
  pass((p) => `${p.host}\n${p.port}`, (n) => `${n.server}\n${n.port}`, true);

  pairs.sort((a, b) => a.n - b.n);
  return {
    update: pairs.map(({ o, n }) => {
      const proxy = existing[o];
      const node = incoming[n];
      const changed = proxy.name !== nodeName(node)
        || proxy.host !== node.server
        || proxy.port !== node.port
        // 团队代理读不到配置（password 为 null），只能当作可能变了，重新密封保存。
        || proxy.password !== node.node;
      return { proxy, node, changed };
    }),
    add: [...leftNew].sort((a, b) => a - b).map((i) => incoming[i]),
    gone: [...leftOld].sort((a, b) => a - b).map((i) => existing[i]),
  };
}

/** 已有代理按新节点内容更新后的样子：id、分组、轮换链接、检测地址都保持。 */
export function updatedProxy(proxy: LocalProxy, node: MihomoNode): LocalProxy {
  return {
    ...proxy,
    name: nodeName(node),
    kind: "mihomo",
    host: node.server,
    port: node.port,
    password: node.node,
  };
}

// ---- 删除影响 -----------------------------------------------------------------

export interface DeleteImpact {
  /** 将删除的节点数。 */
  nodes: number;
  /** 其中正被环境使用的节点数。 */
  nodesInUse: number;
  /** 引用这些节点的环境数（一个环境只算一次）。 */
  profiles: number;
}

export function deleteImpact(proxies: LocalProxy[], profiles: Profile[]): DeleteImpact {
  const ids = new Set(proxies.map((p) => p.id));
  const used = new Set<string>();
  let count = 0;
  for (const profile of profiles) {
    const id = profile.proxy?.id;
    if (id && ids.has(id)) {
      used.add(id);
      count++;
    }
  }
  return { nodes: proxies.length, nodesInUse: used.size, profiles: count };
}

// ---- 折叠状态 -----------------------------------------------------------------

/** 折叠状态存在 localStorage，键带版本号：结构变了就换键，不去解析旧格式。 */
export const COLLAPSED_KEY = "xiumbrowser.proxyGroups.collapsed.v1";

export function loadCollapsed(storage: Pick<Storage, "getItem"> | undefined): Set<string> {
  try {
    const raw = storage?.getItem(COLLAPSED_KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(list) ? list.filter((v): v is string => typeof v === "string") : []);
  } catch {
    return new Set();
  }
}

export function saveCollapsed(storage: Pick<Storage, "setItem"> | undefined, collapsed: Set<string>): void {
  try {
    storage?.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
  } catch {
    // 存储不可用（隐私模式、配额满）时只是记不住折叠状态，不影响使用。
  }
}

// ---- 代理页来源（本机 / 团队）-----------------------------------------------------

/** 代理页上次选择的来源，键带版本号。 */
export const ORIGIN_KEY = "xiumbrowser.proxies.origin.v1";

/** 读取记住的来源：没有记录或值非法时返回 null。 */
export function loadProxyOrigin(storage: Pick<Storage, "getItem"> | undefined): "local" | "team" | null {
  try {
    const raw = storage?.getItem(ORIGIN_KEY);
    return raw === "local" || raw === "team" ? raw : null;
  } catch {
    return null;
  }
}

export function saveProxyOrigin(storage: Pick<Storage, "setItem"> | undefined, origin: "local" | "team"): void {
  try {
    storage?.setItem(ORIGIN_KEY, origin);
  } catch {
    // 存储不可用时只是记不住来源，不影响使用。
  }
}

/** 决定代理页初始来源：记住的来源可用才采用，否则（含首次）用本机。团队来源要求已加入团队（canSwitch）。 */
export function pickInitialOrigin(saved: "local" | "team" | null, canSwitch: boolean): "local" | "team" {
  if (saved === "team" && canSwitch) {
    return "team";
  }
  return "local";
}
