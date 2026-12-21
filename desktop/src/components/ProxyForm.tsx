// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useRef, useState } from "react";
import { api, type LocalProxy, type MihomoNode, type ProxyCheck } from "../api";
import { Icon } from "./Icon";
import { NetworkReport } from "./NetworkReport";
import { useI18n } from "../i18n";
import { spreadPastedProxy } from "../proxyLine";
import { proxyUrl, wgEndpoint } from "../proxyUrl";
import { redactText, secretsOf, summaryFromFields, urlCarriesSecret } from "../redact";
import {
  blockedReasonKey,
  draftFingerprint,
  planCheck,
  resultLabel,
  type HeadingSource,
  type ProxyTarget,
  type Translate,
} from "../proxyDiagnostics";
import { useDraftCheck } from "../hooks/useDraftCheck";
import { WireGuardConf } from "./WireGuardConf";
import { MihomoNodeField } from "./MihomoNodeField";
import { Scrim } from "./Scrim";

const KINDS = ["socks5", "http", "https", "wireguard", "mihomo"] as const;

export const addedByMe = (p: LocalProxy, myEmail: string | null) =>
  !!p.added_by && !!myEmail && p.added_by.toLowerCase() === myEmail.toLowerCase();

/** Why this account may not change a team proxy, as a sentence, or null when
 *  it may. The server's rule (`may_change_proxy`), as the list reports it, so
 *  nobody types every field in again to learn it from the Save button
 *  (tester, 20.10.2026). */
export function proxyLock(
  p: LocalProxy,
  myEmail: string | null,
  t: ReturnType<typeof useI18n>["t"],
): string | null {
  if (p.may_change !== false) return null;
  if (addedByMe(p, myEmail)) {
    return t("px.lockedLostRight", { right: t("perm.edit_proxy") });
  }
  return p.added_by ? t("px.lockedBy", { who: p.added_by }) : t("px.lockedUnknown");
}

/** The proxy fields, as a dialog.
 *
 *  The same set the profile editor shows inline — deliberately the same, so
 *  someone who learned them in one place recognises them in the other. The
 *  check is here for the same reason it is there: a proxy that does not work
 *  becomes a profile that will not open, and finding that out at launch is the
 *  wrong moment. */
export function ProxyForm({
  editing,
  origin,
  myEmail = null,
  onClose,
  onSaved,
}: {
  editing: LocalProxy | null;
  /** 这张表单属于哪个来源；缺省时团队节点（sealed）视为团队，其余视为本机。 */
  origin?: "local" | "team";
  myEmail?: string | null;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const { t, say } = useI18n();
  const locked = editing ? proxyLock(editing, myEmail, t) : null;
  const [name, setName] = useState(editing?.name ?? "");
  const [kind, setKind] = useState(editing?.kind ?? "socks5");
  /** The type the pasted address answered on, while it is still the one set. */
  const [sniffed, setSniffed] = useState<string | null>(null);
  /** A type button pressed after the paste outranks what the address said. */
  const kindTouched = useRef(false);
  const [typedHost, setHost] = useState(editing?.host ?? "");
  const [typedPort, setPort] = useState(String(editing?.port ?? ""));
  /** A WireGuard proxy's whole .conf. Stored where a password goes. */
  const [conf, setConf] = useState(editing?.kind === "wireguard" ? (editing.password ?? "") : "");
  const wg = kind === "wireguard";
  /** A Mihomo node: its settings as JSON, stored where a password goes, and
   *  its server as the address. Read from what was pasted (MihomoNodeField). */
  const mh = kind === "mihomo";
  const [node, setNode] = useState<MihomoNode | null>(null);
  const storedNode = editing?.kind === "mihomo" ? (editing.password ?? "") : "";
  // On a team server the node never reaches the form; an edit that pastes
  // nothing keeps the stored one and its address, as a WireGuard config does.
  const keepNode = mh && !node && editing?.kind === "mihomo";
  // For WireGuard the address is the config's Endpoint, not something typed.
  const endpoint = wg ? wgEndpoint(conf) : null;
  // On a team server the form never receives the stored config, so an edit
  // that does not paste a new one keeps the old one (save_proxy reads an
  // empty secret on an edit as "leave it") and its address.
  const keepConf = wg && conf.trim() === "" && editing?.kind === "wireguard";
  const host = wg
    ? (endpoint?.host ?? (keepConf ? editing!.host : ""))
    : mh ? (node?.server ?? (keepNode ? editing!.host : "")) : typedHost;
  const port = wg
    ? String(endpoint?.port ?? (keepConf ? editing!.port : ""))
    : mh ? String(node?.port ?? (keepNode ? editing!.port : "")) : typedPort;
  /** What rides in the password slot: the .conf, the node, or the password. */
  const secret = (k: string) => (k === "wireguard" ? conf : k === "mihomo" ? (node?.node ?? storedNode) : pass);
  const [user, setUser] = useState(editing?.username ?? "");
  const [pass, setPass] = useState(editing?.password ?? "");
  const [rotate, setRotate] = useState(editing?.rotate_url ?? "");
  const [checker, setChecker] = useState(editing?.checker_url ?? "");
  const world: "local" | "team" = origin ?? (editing?.sealed ? "team" : "local");
  /** 打开的诊断窗口：目标与标题在点击时冻结。 */
  const [diagnosing, setDiagnosing] = useState<{ target: ProxyTarget; label: HeadingSource; secrets: string[] } | null>(null);
  /** 「换成建议的协议再测」：等新协议落到下一次渲染后再发起，避免带着旧代次。 */
  const [recheck, setRecheck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const complete = host.trim() !== "" && Number(port) > 0;
  /** The address as typed. `k` is passed explicitly when a check follows a
   *  change of protocol in the same click: setKind lands on the next render and
   *  the request would otherwise go out under the kind that just failed. */
  const url = (k = kind) => proxyUrl(k, host, port, user, secret(k));
  /** 表单里的全部秘密：显示检测结果、诊断报告和保存错误前都要隐去（docs/27b §1.1）。 */
  const secrets = secretsOf({ password: pass, conf, node: node?.node ?? storedNode, rotateUrl: rotate, checkerUrl: checker });

  // 草稿指纹：协议、地址、端口、认证、节点内容、检测服务、来源。任何一项变了，旧的
  // 检测结果立即失效，在途请求返回后也会被丢弃（docs/27b §1.4）。
  const fingerprint = draftFingerprint([world, kind, host.trim(), port, user, secret(kind), checker.trim()]);
  const draftCheck = useDraftCheck<ProxyCheck>(fingerprint, (e) => ({ ok: false, error: say(e) }));
  const check = draftCheck.entry?.result ?? null;
  // 这次点击测什么：与已保存节点一致时测已保存节点，否则测当前草稿；团队草稿改了地址
  // 却仍沿用已保存凭据时禁止发送（docs/27b §1.3）。
  const plan = planCheck(
    { origin: world, kind, host, port, user, secret: secret(kind), checker, url: url() },
    editing
      ? {
        origin: world, id: editing.id, kind: editing.kind, host: editing.host, port: editing.port,
        username: editing.username, secret: editing.password, checker: editing.checker_url, sealed: !!editing.sealed,
      }
      : null,
  );
  const blockedKey = plan.intent === "blocked" ? blockedReasonKey(plan.reason) : null;
  const label: HeadingSource = plan.intent === "saved" && editing
    ? { kind: "saved", name: editing.name, summary: summaryFromFields(editing.kind, editing.host, editing.port) }
    : { kind: "draft", summary: summaryFromFields(kind, host, port) };

  const runCheck = async () => {
    if (plan.intent === "blocked") {
      return;
    }
    const target = plan.target;
    await draftCheck.run(plan.intent, () => api.checkProxy(target, checker));
  };

  useEffect(() => {
    if (recheck) {
      setRecheck(false);
      void runCheck();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recheck]);

  return (
    <Scrim className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ height: "auto", maxHeight: "88vh" }} role="dialog" aria-modal="true">
        <div className="modalHead">
          <h2>{locked ? t("px.view") : editing ? t("px.edit") : t("px.new")}</h2>
        </div>

        {locked && (
          <div className="modalNotice" role="status">
            <Icon name="lock" size={16} />
            <div>
              <strong>{t("px.lockedTitle")}</strong>
              <p>{locked}</p>
            </div>
          </div>
        )}

        {/* Locked: the fields still show the proxy and the check still runs,
            but nothing reads as editable that Save would only refuse. */}
        <div className={locked ? "form locked" : "form"} style={{ paddingTop: "var(--s-5)" }}>
          <div className="field">
            <label>{t("px.type")}</label>
            <div className="segmented">
              {KINDS.map((k) => (
                <button key={k} aria-pressed={kind === k} disabled={locked !== null && kind !== k}
                  onClick={() => { setKind(k); kindTouched.current = true; setSniffed(null); }}>
                  {k}
                </button>
              ))}
            </div>
            {sniffed && <div className="hint">{t("px.kindSniffed", { kind: sniffed })}</div>}
          </div>

          <div className="field">
            <label htmlFor={wg ? "f-conf" : mh ? "f-node" : "f-host"}>{wg ? t("px.wgConf") : mh ? t("mh.node") : t("px.address")}</label>
            <div>
              {wg && <WireGuardConf id="f-conf" value={conf} onChange={setConf} readOnly={locked !== null} />}
              {mh && <MihomoNodeField id="f-node" initial={storedNode} onNode={setNode} readOnly={locked !== null} />}
              <div className="row" style={wg || mh ? { marginTop: "var(--s-2)" } : undefined}>
                {!wg && !mh && <>
                <input id="f-host" value={host} autoFocus={!locked} readOnly={locked !== null} placeholder="exit.provider.net"
                  onChange={(e) => setHost(e.target.value)}
                  onPaste={spreadPastedProxy((p) => {
                    kindTouched.current = false;
                    setSniffed(null);
                    setHost(p.host);
                    if (p.port) setPort(p.port);
                    if (p.kind) setKind(p.kind as (typeof KINDS)[number]);
                    if (p.username !== undefined) setUser(p.username);
                    if (p.password !== undefined) setPass(p.password);
                  }, (k) => {
                    if (kindTouched.current) return;
                    setKind(k);
                    setSniffed(k);
                  })} />
                <input style={{ width: 92 }} value={port} readOnly={locked !== null} placeholder="1080" inputMode="numeric"
                  onChange={(e) => setPort(e.target.value.replace(/\D/g, ""))} />
                </>}
                {/* 文案随意图变化：编辑时说明测的是已保存节点还是当前草稿。 */}
                <button style={{ whiteSpace: "nowrap" }} disabled={busy || !complete || draftCheck.checking || plan.intent === "blocked"}
                  onClick={() => runCheck()}>
                  {draftCheck.checking
                    ? t("px.checking")
                    : !editing ? t("px.checkButton") : plan.intent === "saved" ? t("px.checkSaved") : t("px.checkDraft")}
                </button>
                <button style={{ whiteSpace: "nowrap" }} className="ghost" disabled={busy || !complete || plan.intent === "blocked"}
                  onClick={() => {
                    if (plan.intent !== "blocked") {
                      setDiagnosing({ target: plan.target, label, secrets });
                    }
                  }}>
                  {t("net.diagnose")}
                </button>
              </div>
              {blockedKey && <p className="hint warn" role="status">{t(blockedKey as never)}</p>}
              {diagnosing && (
                <NetworkReport
                  target={diagnosing.target}
                  label={diagnosing.label}
                  secrets={diagnosing.secrets}
                  checkerUrl={checker}
                  onClose={() => setDiagnosing(null)}
                />
              )}
              {check && draftCheck.entry && (
                <div className={check.ok ? "verdict good" : "verdict bad"} style={{ marginTop: "var(--s-2)" }}>
                  {check.ok
                    ? [check.ip, check.country, check.city, check.timezone].filter(Boolean).join(" · ")
                    : redactText(say({ code: check.error_code ? `pxc.${check.error_code}` : null, message: check.error, vars: { why: check.error_detail ?? "" } }), secrets)}
                  {check.ok && check.checker_country && (
                    <div className="small" title={t("px.serverInWhy")}>
                      {t("px.serverIn", { country: check.checker_country })}
                    </div>
                  )}
                  {check.ok && check.checker_timezone && (
                    <div className="small" title={t("px.checkerZoneWhy")}>
                      {t("px.checkerZone", { tz: check.checker_timezone })}
                    </div>
                  )}
                  <div className="small muted">{resultLabel(t as unknown as Translate, draftCheck.entry)}</div>
                </div>
              )}
              {/* A provider hands out `host:port:user:pass`, which says nothing
                  about the protocol, so the form has to guess and is wrong
                  about half the time. Being wrong looks identical to a dead
                  proxy — the check waits out its timeout and reports silence —
                  and the fix is one dropdown away. So say which one, and move
                  it from here. */}
              {check && !check.ok && check.suggested_kind && (
                <div className="hint" style={{ marginTop: "var(--s-1)" }}>
                  {t("px.wrongKind", { kind: check.suggested_kind, was: kind })}
                  <button className="ghost" style={{ marginLeft: "var(--s-2)", whiteSpace: "nowrap" }}
                    disabled={busy || draftCheck.checking}
                    onClick={() => {
                      const k = check.suggested_kind as string;
                      setKind(k);
                      setSniffed(null);
                      setRecheck(true);
                    }}>
                    {t("px.switchKind", { kind: check.suggested_kind })}
                  </button>
                </div>
              )}
            </div>
          </div>

          {!wg && !mh && <div className="field">
            <label htmlFor="f-user">{t("px.credentials")}</label>
            <div>
              <div className="row">
                <input id="f-user" value={user} readOnly={locked !== null} placeholder={editing?.sealed ? t("px.savedUser") : t("px.user")} autoComplete="off"
                  onChange={(e) => setUser(e.target.value)} />
                <input value={pass} readOnly={locked !== null} placeholder={editing?.sealed ? t("px.savedPassword") : t("px.password")} type="password" autoComplete="off"
                  onChange={(e) => setPass(e.target.value)} />
              </div>
              {/* A team proxy's login and password never reach this form, and
                  two empty fields read as "the update lost them". */}
              {editing?.sealed && !locked && <p className="hint">{t("px.savedHint")}</p>}
            </div>
          </div>}

          <div className="field">
            <label htmlFor="f-name">{t("px.label")}</label>
            <div>
              <input id="f-name" value={name} readOnly={locked !== null}
                placeholder={mh && node?.name ? node.name : host ? `${host}:${port || "…"}` : "EU residential"}
                onChange={(e) => setName(e.target.value)} />
              {!locked && <p className="hint">{t("px.labelHint")}</p>}
            </div>
          </div>

          {/* A tunnel or a node has no rotation link: its exit is the server's. */}
          {!wg && !mh && <div className="field">
            <label htmlFor="f-rotate">{t("px.rotate")}</label>
            <div>
              <input id="f-rotate" value={rotate} readOnly={locked !== null} autoComplete="off"
                placeholder={locked ? "—" : "https://provider.example/rotate?key=…"}
                onChange={(e) => setRotate(e.target.value)} />
              {!locked && <p className="hint">{t("px.rotateHint")}</p>}
            </div>
          </div>}

          <div className="field">
            <label htmlFor="f-checker">{t("px.checker")}</label>
            <div>
              <input id="f-checker" value={checker} readOnly={locked !== null} autoComplete="off"
                placeholder={t("px.checkerDefault")}
                onChange={(e) => setChecker(e.target.value)} />
              {!locked && <p className="hint">{t("px.checkerHint")}</p>}
              {/* 检测地址里带密钥（如 ?token=）：提醒它不会出现在报告和错误里。 */}
              {urlCarriesSecret(checker) && <p className="hint">{t("px.checkerHasSecret")}</p>}
            </div>
          </div>
        </div>

        <div className="modalFoot">
          {error && <span className="error">{error}</span>}
          <div className="spacer" />
          <button className={locked ? undefined : "ghost"} onClick={onClose}>{locked ? t("ui.close") : t("ui.cancel")}</button>
          {!locked && <button className="primary" disabled={busy || !complete}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                const saved = await api.saveProxy({
                  id: editing?.id ?? "",
                  name: name.trim() || (mh && node?.name) || `${host.trim()}:${port}`,
                  kind, host: host.trim(), port: Number(port),
                  username: wg || mh ? null : (user || null),
                  password: wg ? (conf || null) : mh ? (node?.node ?? null) : (pass || null),
                  last_country: check?.country ?? editing?.last_country ?? null,
                  last_ip: check?.ip ?? editing?.last_ip ?? null,
                  rotate_url: wg || mh ? null : (rotate.trim() || null),
                  checker_url: checker.trim() || null,
                }, world);
                onSaved(saved.id);
              } catch (e) {
                setError(redactText(say(e), secrets));
              } finally {
                setBusy(false);
              }
            }}>
            {editing ? t("ui.save") : t("px.add")}
          </button>}
        </div>
      </div>
    </Scrim>
  );
}
