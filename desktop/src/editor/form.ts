// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 环境编辑器的草稿与保存载荷（docs/27 R5 A12，docs/27a §3「完整编辑」「保存契约」）。
 *
 *  纯逻辑，不依赖 React 与 Tauri：
 *  - `formFromProfile`：从已保存环境（或空白）得到草稿；
 *  - `changesOf`：草稿与初值逐字段比较，得到各分区的改动（导航徽标与「本次更改」）；
 *  - `blockersOf`：保存前的阻断项，每项带分区与字段 id，可跳到首个字段；
 *  - `profilePayload`：保存载荷。编辑时以原记录为底逐字段覆盖，未在表单里出现的字段原样带回
 *    （项目、种子、空值语义、未知字段），只去掉列表展示用的只读字段；
 *  - `proxyPayload` / `proxyFingerprint`：内联代理的载荷与指纹（指纹相同才可复用已保存的代理）。 */

import type { LocalProxy, MachineOverrides, MihomoNode, Profile, ProxyCheck } from "../api";

/** 编辑器的分区（docs/27a §3 展示位置）。设备分区内再分「设备 / 自定义设置」两级。 */
export type SectionId = "general" | "network" | "device" | "machine" | "logins" | "extensions" | "advanced";

/** 导航顺序。`machine` 是设备分区的第二级，导航里缩进显示。 */
export const SECTIONS: readonly SectionId[] = ["general", "network", "device", "machine", "logins", "extensions", "advanced"];

/** 旧的页签名（App 与行内错误仍按它传入初始位置）映射到分区。 */
export type LegacyTab = "General" | "Proxy" | "Device" | "Machine" | "Logins" | "Extensions" | "Advanced";
export const SECTION_OF_TAB: Record<LegacyTab, SectionId> = {
  General: "general",
  Proxy: "network",
  Device: "device",
  Machine: "machine",
  Logins: "logins",
  Extensions: "extensions",
  Advanced: "advanced",
};

/** 内联代理草稿。`node` 是从粘贴内容解析出的 Mihomo 节点。 */
export interface ProxyDraft {
  kind: string;
  host: string;
  port: string;
  user: string;
  pass: string;
  conf: string;
  node: MihomoNode | null;
  rotate: string;
  checker: string;
}

export interface EditorForm {
  where: "local" | "team";
  pickedProject: string;
  name: string;
  status: string;
  tags: string;
  startUrls: string;
  notes: string;
  blocklists: string[];
  proxyMode: "configure" | "saved";
  proxyId: string;
  allowNoProxy: boolean;
  px: ProxyDraft;
  personaId: string;
  timezone: string;
  languages: string;
  overrides: MachineOverrides;
  geoText: string;
}

export const EMPTY_PROXY: ProxyDraft = { kind: "socks5", host: "", port: "", user: "", pass: "", conf: "", node: null, rotate: "", checker: "" };

/** 草稿初值。编辑时全部取自原记录：只改名称不会清掉备注、启动页、时区等（A12）。 */
export function formFromProfile(
  editing: Profile | null,
  init: { where: "local" | "team"; pickedProject: string },
): EditorForm {
  const geo = editing?.overrides?.geolocation;
  return {
    where: init.where,
    pickedProject: init.pickedProject,
    name: editing?.name ?? "",
    status: editing?.status ?? "",
    tags: (editing?.tags ?? []).join(", "),
    startUrls: (editing?.start_urls ?? []).join("\n"),
    notes: editing?.notes ?? "",
    blocklists: editing?.blocklists ?? [],
    proxyMode: editing?.proxy ? "saved" : "configure",
    proxyId: editing?.proxy?.id ?? "",
    allowNoProxy: editing?.allow_no_proxy ?? false,
    px: EMPTY_PROXY,
    personaId: editing?.persona_id ?? "",
    timezone: editing?.timezone ?? "",
    languages: (editing?.languages ?? []).join(", "),
    overrides: editing?.overrides ?? {},
    geoText: geo ? `${geo.latitude}, ${geo.longitude}` : "",
  };
}

export function splitList(raw: string, sep = ","): string[] {
  return raw
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 「52.52, 13.405」→ 坐标；空串为 undefined（跟随出口），无法解析为 null。 */
export function parseGeo(text: string): { latitude: number; longitude: number } | null | undefined {
  if (text.trim() === "") {
    return undefined;
  }
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*[,; ]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(text);
  return m ? { latitude: Number(m[1]), longitude: Number(m[2]) } : null;
}

/** 内联代理的地址：WireGuard 取配置里的端点，Mihomo 取节点，其余取输入框。 */
export function proxyEndpoint(px: ProxyDraft, wgEndpoint: (conf: string) => { host: string; port: number } | null): { host: string; port: string } {
  if (px.kind === "wireguard") {
    const ep = wgEndpoint(px.conf);
    return { host: ep?.host ?? "", port: String(ep?.port ?? "") };
  }
  if (px.kind === "mihomo") {
    return { host: px.node?.server ?? "", port: String(px.node?.port ?? "") };
  }
  return { host: px.host, port: px.port };
}

/** 内联代理草稿的状态：空、半成品（填了东西但地址或端口不全）、完整。 */
export type ProxyDraftState = "empty" | "partial" | "complete";

export function proxyDraftState(px: ProxyDraft, endpoint: { host: string; port: string }): ProxyDraftState {
  if (endpoint.host.trim() !== "" && Number(endpoint.port) > 0) {
    return "complete";
  }
  const touched =
    px.host.trim() !== "" ||
    px.port.trim() !== "" ||
    px.user.trim() !== "" ||
    px.pass !== "" ||
    px.conf.trim() !== "" ||
    px.node !== null ||
    px.rotate.trim() !== "" ||
    px.checker.trim() !== "";
  return touched ? "partial" : "empty";
}

/** 内联代理的指纹：同一来源、同一内容才可复用已保存的代理 ID（A13）。 */
export function proxyFingerprint(px: ProxyDraft, endpoint: { host: string; port: string }, origin: string): string {
  return JSON.stringify([origin, px.kind, endpoint.host.trim(), endpoint.port, px.user, px.pass, px.conf, px.node?.node ?? "", px.rotate.trim(), px.checker.trim()]);
}

/** 内联代理的保存载荷。出口只取当前代次的检测结果（docs/27b §1.4）。 */
export function proxyPayload(
  px: ProxyDraft,
  endpoint: { host: string; port: string },
  check: ProxyCheck | null,
  id: string,
): Partial<LocalProxy> {
  const wg = px.kind === "wireguard";
  const mh = px.kind === "mihomo";
  return {
    id,
    name: (mh && px.node?.name) || `${endpoint.host.trim()}:${endpoint.port}`,
    kind: px.kind,
    host: endpoint.host.trim(),
    port: Number(endpoint.port),
    username: wg || mh ? null : px.user || null,
    password: wg ? px.conf : mh ? (px.node?.node ?? null) : px.pass || null,
    last_country: check?.ok ? (check.country ?? null) : null,
    last_ip: check?.ok ? (check.ip ?? null) : null,
    rotate_url: wg || mh ? null : px.rotate.trim() || null,
    checker_url: px.checker.trim() || null,
  };
}

/** 列表行上只供展示的字段：不回写（`proxy` 是摘要，回写会被 serde 拒绝）。 */
const READ_ONLY = ["origin", "shared_with", "bundle_bytes", "project_name", "proxy", "lock", "permissions", "running"] as const;

/** 保存载荷。
 *
 *  编辑：以原记录为底，去掉只读字段，再覆盖表单里的字段。项目、种子、最近打开时间与表单
 *  不认识的字段都原样带回；`allow_no_proxy` 只在没有代理时保留（有代理时这个开关没有意义，
 *  留着会在代理被移除那天悄悄生效）。新建：项目取当前所在或所选，种子为 0（由存储端生成）。 */
export function profilePayload(
  form: EditorForm,
  editing: Profile | null,
  ctx: { proxyId: string; projectId: string | null; fallbackName: string; geo: { latitude: number; longitude: number } | undefined },
): Record<string, unknown> {
  const base: Record<string, unknown> = {};
  if (editing) {
    for (const [k, v] of Object.entries(editing)) {
      if (!(READ_ONLY as readonly string[]).includes(k)) {
        base[k] = v;
      }
    }
  }
  const overrides: MachineOverrides = { ...form.overrides };
  if (ctx.geo) {
    overrides.geolocation = ctx.geo;
  } else {
    delete overrides.geolocation;
  }
  return {
    ...base,
    id: editing?.id ?? "",
    // 已有环境留在原来的项目；移动由专门的操作完成（docs/27a §3「常规」）。
    project_id: editing ? editing.project_id : ctx.projectId,
    name: form.name.trim() || ctx.fallbackName,
    notes: form.notes,
    status: form.status.trim(),
    tags: splitList(form.tags),
    persona_id: form.personaId,
    // 零表示「请生成一个」：种子只在创建时生成一次，之后永不改变（重新生成走单独的确认）。
    fp_seed: editing?.fp_seed ?? 0,
    proxy_id: ctx.proxyId || null,
    timezone: form.timezone.trim() || null,
    languages: form.languages.trim() ? splitList(form.languages) : null,
    overrides,
    start_urls: splitList(form.startUrls, "\n"),
    allow_no_proxy: !ctx.proxyId && form.allowNoProxy,
    blocklists: form.blocklists,
    last_opened_at: editing?.last_opened_at ?? null,
  };
}

/** 一处改动：所在分区与字段（字段 id 用于「定位」）。 */
export interface Change {
  section: SectionId;
  field: string;
  /** 字段名的文案键。 */
  label: string;
}

/** 字段 → 分区、DOM id、文案键。DOM id 与各分区组件里的 id 一致。 */
const FIELDS: { key: keyof EditorForm | "px"; section: SectionId; id: string; label: string }[] = [
  { key: "where", section: "general", id: "p-where", label: "pd.where" },
  { key: "pickedProject", section: "general", id: "p-project", label: "pd.project" },
  { key: "name", section: "general", id: "p-name", label: "pd.name" },
  { key: "status", section: "general", id: "p-status", label: "pd.status" },
  { key: "tags", section: "general", id: "p-tags", label: "pd.tags" },
  { key: "startUrls", section: "general", id: "p-urls", label: "pd.startUrls" },
  { key: "blocklists", section: "general", id: "p-lists", label: "pd.domainLists" },
  { key: "notes", section: "general", id: "p-notes", label: "pd.notes" },
  { key: "proxyMode", section: "network", id: "p-proxy-mode", label: "pd.proxy" },
  { key: "proxyId", section: "network", id: "p-proxy", label: "px.saved" },
  { key: "px", section: "network", id: "px-host", label: "px.configure" },
  { key: "allowNoProxy", section: "network", id: "p-noproxy", label: "pd.allowNoProxy" },
  { key: "personaId", section: "device", id: "p-machine", label: "pd.machine" },
  { key: "languages", section: "machine", id: "p-lang", label: "pd.languages" },
  { key: "timezone", section: "machine", id: "p-tz", label: "pd.timezone" },
  { key: "geoText", section: "machine", id: "p-geo", label: "pd.geo" },
];

/** 机型自定义覆盖里各键所属分区：网络质量、字体、画布在「高级」，其余在「自定义设置」。 */
const ADVANCED_OVERRIDES = new Set(["netinfo", "fonts_hidden", "canvas"]);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** 草稿相对初值的改动。地理位置由 `geoText` 表达，不在覆盖里重复计算。 */
export function changesOf(initial: EditorForm, current: EditorForm): Change[] {
  const out: Change[] = [];
  for (const f of FIELDS) {
    if (!same(initial[f.key as keyof EditorForm], current[f.key as keyof EditorForm])) {
      out.push({ section: f.section, field: f.id, label: f.label });
    }
  }
  const keys = new Set([...Object.keys(initial.overrides), ...Object.keys(current.overrides)]);
  keys.delete("geolocation");
  for (const k of [...keys].sort()) {
    const a = (initial.overrides as Record<string, unknown>)[k];
    const b = (current.overrides as Record<string, unknown>)[k];
    if (!same(a, b)) {
      const advanced = ADVANCED_OVERRIDES.has(k);
      out.push({ section: advanced ? "advanced" : "machine", field: OVERRIDE_FIELD[k] ?? "p-ui", label: OVERRIDE_LABEL[k] ?? "pd.tabMachine" });
    }
  }
  return out;
}

const OVERRIDE_FIELD: Record<string, string> = {
  ui_locale: "p-ui",
  screen: "p-screen",
  cores: "p-cores",
  memory_gb: "p-mem",
  gpu: "p-gpu",
  netinfo: "pd-net-type",
  fonts_hidden: "pd-fonts-hidden",
  canvas: "pd-canvas",
};
const OVERRIDE_LABEL: Record<string, string> = {
  ui_locale: "pd.uiLocale",
  screen: "pd.screen",
  cores: "pd.cores",
  memory_gb: "pd.memory",
  gpu: "pd.gpu",
  netinfo: "pd.netType",
  fonts_hidden: "pd.fontsHidden",
  canvas: "pd.canvasMode",
};

/** 保存前的阻断项。`fix` 给出除「定位」以外的显式处理（丢弃半成品代理草稿）。 */
export interface Blocker {
  id: "project" | "proxyMissing" | "proxyPartial" | "machine" | "geo" | "consistency" | "unknown";
  section: SectionId;
  field: string;
  /** 文案键。 */
  key: string;
  fix?: "discardProxy";
}

export interface BlockerContext {
  /** 新建团队环境且当前没有打开项目：要选项目。 */
  needsProject: boolean;
  /** 团队环境必须有代理。 */
  needsProxy: boolean;
  proxyState: ProxyDraftState;
  geoBad: boolean;
  /** 预览给出的不一致项数。 */
  problems: number;
  /** 上次保存结果未知、尚未核对：先核对再提交（docs/27a §3「超时且结果未知时先刷新核实」）。 */
  unknown: boolean;
}

/** 阻断项按导航顺序排列，第一项就是「定位」要去的字段。 */
export function blockersOf(form: EditorForm, ctx: BlockerContext): Blocker[] {
  const out: Blocker[] = [];
  if (ctx.unknown) {
    out.push({ id: "unknown", section: "general", field: "p-name", key: "pe5.blockUnknown" });
  }
  if (ctx.needsProject && !form.pickedProject) {
    out.push({ id: "project", section: "general", field: "p-project", key: "pe5.blockProject" });
  }
  if (form.proxyMode === "configure" && ctx.proxyState === "partial") {
    // 半成品代理：保存时既不能悄悄丢掉，也不能存一个连不上的代理。
    out.push({ id: "proxyPartial", section: "network", field: "px-host", key: "pe5.blockProxyPartial", fix: "discardProxy" });
  } else if (ctx.needsProxy) {
    const has = form.proxyMode === "saved" ? form.proxyId !== "" : ctx.proxyState === "complete";
    if (!has) {
      out.push({ id: "proxyMissing", section: "network", field: form.proxyMode === "saved" ? "p-proxy" : "px-host", key: "pe5.blockProxy" });
    }
  }
  if (!form.personaId) {
    out.push({ id: "machine", section: "device", field: "p-machine", key: "pe5.blockMachine" });
  }
  if (ctx.problems > 0) {
    out.push({ id: "consistency", section: "device", field: "p-machine", key: "pe5.blockConsistency" });
  }
  if (ctx.geoBad) {
    out.push({ id: "geo", section: "machine", field: "p-geo", key: "pe5.blockGeo" });
  }
  return out;
}

/** 分区的改动数与阻断数（导航徽标）。 */
export function sectionCounts(changes: Change[], blockers: Blocker[]): Record<SectionId, { changed: number; blocked: number }> {
  const out = Object.fromEntries(SECTIONS.map((s) => [s, { changed: 0, blocked: 0 }])) as Record<SectionId, { changed: number; blocked: number }>;
  for (const c of changes) {
    out[c.section].changed += 1;
  }
  for (const b of blockers) {
    out[b.section].blocked += 1;
  }
  return out;
}

/** 编辑器的版式（docs/27a §1 空间预算）：宽度 ≥960 三栏；更窄时摘要收进「查看变更」；
 *  <780 导航变为分区选择。 */
export type EditorLayout = "wide" | "medium" | "narrow";

export function editorLayout(width: number): EditorLayout {
  if (width >= 960) {
    return "wide";
  }
  if (width >= 780) {
    return "medium";
  }
  return "narrow";
}

/** 打开时的模式：新建且没有指定分区时用快速模式；编辑、或从网络异常进入，用完整模式。 */
export function initialMode(editing: Profile | null, initialSection: SectionId | undefined): "quick" | "full" {
  return editing || initialSection ? "full" : "quick";
}
