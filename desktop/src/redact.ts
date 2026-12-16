// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 代理相关文字的脱敏（docs/27b §1.1）。
 *
 *  诊断请求和展示名称分开：请求里可以有带凭据的 URL，屏幕上只能出现这里允许的字段——
 *  协议、主机、端口、别名。标题、副标题、错误详情、复制的摘要、辅助功能文本、通知都先
 *  经过 `redactText`，它做两件事：
 *  1. 去掉已知秘密：表单里正在编辑的口令、WireGuard 配置、Mihomo 节点、轮换链接与检测
 *     地址中的密钥，连同它们的 base64url / URL 编码形式；
 *  2. 按形状去掉未知秘密：`scheme://user:pass@` 里的认证段、URL 查询里名字像密钥的参数、
 *     长串 base64 一类的不透明数据。
 *
 *  只依赖标准库，便于在 Node 测试里直接运行。 */

/** 被隐去内容的占位符。 */
export const REDACTED = "•••";

/** 允许公开的地址摘要：协议 + 主机 + 端口。 */
export type AddressSummary = { kind: string; host: string; port: number };

// 主机名只允许域名、IPv4、方括号 IPv6 的字符，以及服务器打码用的 *；
// 出现 @、/、空白等说明不是单纯地址。
const HOST_RE = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9._*-]+)$/;
const KIND_RE = /^[a-z][a-z0-9+.-]{0,15}$/;

/** 从协议、主机、端口三个字段得到摘要；任何一项不像地址就返回 null，由调用方回退到「代理配置」。 */
export function summaryFromFields(kind: string, host: string, port: string | number): AddressSummary | null {
  const k = kind.trim().toLowerCase();
  const h = host.trim();
  const p = Number(port);
  if (!KIND_RE.test(k) || !HOST_RE.test(h)) {
    return null;
  }
  if (!Number.isInteger(p) || p <= 0 || p > 65535) {
    return null;
  }
  return { kind: k, host: h, port: p };
}

/** 从代理 URL 解析摘要，认证段（包括 WireGuard 配置、Mihomo 节点）一律丢弃。 */
export function summaryFromUrl(url: string): AddressSummary | null {
  const m = url.trim().match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/s);
  if (!m) {
    return null;
  }
  // 认证段里可能含 @，与 agent 的 parse_upstream 一致取最后一个 @ 之后的部分。
  const rest = m[2];
  const at = rest.lastIndexOf("@");
  const hostPort = at >= 0 ? rest.slice(at + 1) : rest;
  const colon = hostPort.lastIndexOf(":");
  if (colon <= 0) {
    return null;
  }
  return summaryFromFields(m[1], hostPort.slice(0, colon), hostPort.slice(colon + 1));
}

/** 摘要的显示形式，例如 `socks5 · exit.example:1080`。 */
export function summaryText(s: AddressSummary): string {
  return `${s.kind} · ${s.host}:${s.port}`;
}

// 查询参数名像密钥时，值一律隐去。
const SECRET_PARAM = /^(.*key.*|.*token.*|.*secret.*|pass(word)?|pwd|auth.*|sig(nature)?|session.*|credential.*|access.*|code|hash)$/i;

function base64url(text: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64std(text: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin);
}

/** URL 中值得当成秘密的片段：认证段、全部查询参数值、较长的路径段。 */
function urlSecrets(url: string, wholeIsSecret: boolean): string[] {
  const out: string[] = [];
  const text = url.trim();
  if (!text) {
    return out;
  }
  if (wholeIsSecret) {
    out.push(text);
  }
  let parsed: URL | null = null;
  try {
    parsed = new URL(text);
  } catch {
    parsed = null;
  }
  if (!parsed) {
    // 不是合法 URL（例如本地 MMDB 路径）：查询串部分仍按密钥处理。
    const q = text.indexOf("?");
    if (q >= 0) {
      for (const pair of text.slice(q + 1).split("&")) {
        const v = pair.split("=").slice(1).join("=");
        if (v) {
          out.push(v);
        }
      }
    }
    return out;
  }
  if (parsed.username) {
    out.push(decodeURIComponent(parsed.username));
  }
  if (parsed.password) {
    out.push(decodeURIComponent(parsed.password));
  }
  for (const [, v] of parsed.searchParams) {
    if (v) {
      out.push(v);
    }
  }
  if (wholeIsSecret) {
    // 轮换链接常把令牌放在路径里：较长的路径段都当成秘密。
    for (const seg of parsed.pathname.split("/")) {
      if (seg.length >= 8) {
        out.push(decodeURIComponent(seg));
      }
    }
  }
  return out;
}

/** WireGuard 配置或 Mihomo 节点里单独可能出现在报错中的值。 */
function configSecrets(blob: string): string[] {
  const out: string[] = [];
  const text = blob.trim();
  if (!text) {
    return out;
  }
  // Mihomo 节点：JSON 里除服务器、类型、名称、端口外的字符串值。
  if (text.startsWith("{")) {
    try {
      const walk = (v: unknown, key: string) => {
        if (typeof v === "string") {
          if (!["server", "type", "name", "network"].includes(key) && v.length >= 6) {
            out.push(v);
          }
        } else if (v && typeof v === "object") {
          for (const [k, inner] of Object.entries(v as Record<string, unknown>)) {
            walk(inner, k);
          }
        }
      };
      walk(JSON.parse(text), "");
    } catch {
      // 不是 JSON 时按整段处理即可。
    }
  }
  // WireGuard 配置：`Key = Value` 行里名字含 key 的值（PrivateKey、PresharedKey 等）。
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z]+)\s*=\s*(.+?)\s*$/);
    if (m && /key/i.test(m[1]) && m[2].length >= 8) {
      out.push(m[2]);
    }
  }
  return out;
}

/** 表单里与秘密有关的字段。 */
export type SecretFields = {
  /** 口令；WireGuard / Mihomo 时为整段配置或节点。 */
  password?: string | null;
  /** WireGuard 配置（与 password 分开传入的情况）。 */
  conf?: string | null;
  /** Mihomo 节点 JSON。 */
  node?: string | null;
  /** 轮换链接：通常整条就是带密钥的接口地址，整条当作秘密。 */
  rotateUrl?: string | null;
  /** 自定义检测地址：主机可以显示，认证段和查询参数值隐去。 */
  checkerUrl?: string | null;
};

/** 汇总一组字段里的秘密，供 `redactText` 使用。 */
export function secretsOf(fields: SecretFields): string[] {
  const out: string[] = [];
  for (const blob of [fields.password, fields.conf, fields.node]) {
    if (blob) {
      out.push(blob, ...configSecrets(blob));
    }
  }
  if (fields.rotateUrl) {
    out.push(...urlSecrets(fields.rotateUrl, true));
  }
  if (fields.checkerUrl) {
    out.push(...urlSecrets(fields.checkerUrl, false));
  }
  // 太短的值（如 "1"）替换后会把正常文字打碎，且本身不足以构成凭据。
  return Array.from(new Set(out.map((s) => s.trim()).filter((s) => s.length >= 4)));
}

/** 检测地址或轮换链接是否携带密钥（认证段或名字像密钥的查询参数）。 */
export function urlCarriesSecret(url: string | null | undefined): boolean {
  const text = (url ?? "").trim();
  if (!text) {
    return false;
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\s]*@/.test(text)) {
    return true;
  }
  const q = text.indexOf("?");
  if (q < 0) {
    return false;
  }
  return text
    .slice(q + 1)
    .split("&")
    .some((pair) => {
      const [name, ...v] = pair.split("=");
      return SECRET_PARAM.test(name) && v.join("=") !== "";
    });
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 把一段要显示、复制或记录的文字脱敏。`secrets` 为已知秘密，见 `secretsOf`。 */
export function redactText(text: string | null | undefined, secrets: readonly string[] = []): string {
  let out = text ?? "";
  if (!out) {
    return out;
  }
  // 1. 已知秘密及其常见编码形式，长的先替换，避免短串把长串打断。
  const forms = new Set<string>();
  for (const s of secrets) {
    if (s.length < 4) {
      continue;
    }
    forms.add(s);
    try {
      forms.add(base64url(s));
      forms.add(base64std(s));
    } catch {
      // 编码失败的值不会以编码形式出现。
    }
    forms.add(encodeURIComponent(s));
  }
  for (const f of [...forms].filter((f) => f.length >= 4).sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(escapeRe(f), "g"), REDACTED);
  }
  // 2. URL 认证段：`scheme://任意@` → `scheme://•••@`。认证段可能含 @，取到主机前最后一个 @。
  out = out.replace(/\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/?#"'<>]*@/g, `$1${REDACTED}@`);
  // 3. 查询参数里名字像密钥的值。
  out = out.replace(/([?&;])([A-Za-z0-9_.-]+)=([^&#\s"'<>)]*)/g, (all, sep: string, name: string, value: string) => {
    return SECRET_PARAM.test(name) && value ? `${sep}${name}=${REDACTED}` : all;
  });
  // 4. 长串不透明数据（base64 / base64url / 十六进制密钥），IP、域名、时间不会这么长。
  out = out.replace(/[A-Za-z0-9+/_-]{40,}={0,2}/g, REDACTED);
  return out;
}

/** 别名用作标题前同样脱敏；别名本身若带 URL 认证或密钥，也只留安全部分。 */
export function safeName(name: string | null | undefined, secrets: readonly string[] = []): string {
  return redactText((name ?? "").trim(), secrets);
}
