// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useRef, useState } from "react";
import { api } from "../../api";
import { countryPrefix } from "../../flag";
import { useI18n } from "../../i18n";
import { resultLabel, type ProxyTarget, type Translate } from "../../proxyDiagnostics";
import { groupSuffix } from "../../proxyGroups";
import { isRoutePlaceholder, launchable, routeIdOfPlaceholder } from "../../routes/routeModel";
import { useRouteDirectory } from "../../routes/routeStore";
import { spreadPastedProxy } from "../../proxyLine";
import { redactText } from "../../redact";
import type { ProfileFormState } from "../../hooks/useProfileForm";
import type { SavedProxy } from "../../editor/saveFlow";
import { MihomoNodeField } from "../MihomoNodeField";
import { Select } from "../Select";
import { WireGuardConf } from "../WireGuardConf";

/** DB-IP 与 ipinfo.io 给出的出口时区不同时，两个都给出，一键固定（05.12.2026 的案例）。 */
export function ZoneChoice({ ed }: { ed: ProfileFormState }) {
  const { t } = useI18n();
  const c = ed.pxCheck;
  if (!(c?.ok && c.timezone && c.checker_timezone)) {
    return null;
  }
  const db = c.timezone;
  const checker = c.checker_timezone;
  // 空的时区跟随出口，也就是数据库给的时区。
  const current = ed.form.timezone.trim() || db;
  const pick = (source: string, zone: string) => (
    <button
      type="button"
      className="linky"
      style={{ fontSize: 12, fontWeight: current === zone ? 600 : undefined }}
      aria-pressed={current === zone}
      onClick={() => ed.set({ timezone: zone })}
    >
      {current === zone ? "✓ " : ""}
      {source}: {zone}
    </button>
  );
  return (
    <p className="hint">
      {t("px.zonesDiffer", { db, checker })} {pick("DB-IP", db)}
      {" · "}
      {pick("ipinfo.io", checker)}
    </p>
  );
}

/** 「网络」分区（Proxy）。`compact` 用于快速模式：只保留类型、地址、认证与检测，
 *  轮换链接与检测服务留在完整配置里。 */
export function NetworkSection({ ed, compact, savedProxy }: { ed: ProfileFormState; compact?: boolean; savedProxy: SavedProxy | null }) {
  const { t, say } = useI18n();
  const { form, set, setPx, proxies, needsProxy, pxDraft, pxCheck } = ed;
  const dir = useRouteDirectory();
  // 新环境可首次绑定已验证的线路。已有环境改绑必须走专用绑定命令。
  const chains = !ed.editing && ed.target === "local" && dir.support === "on"
    ? (dir.routes ?? []).filter(launchable)
    : [];
  const px = form.px;
  const wg = px.kind === "wireguard";
  const mh = px.kind === "mihomo";
  const complete = ed.pxState === "complete";
  // 粘贴地址时嗅探到的协议，以及之后是否手动按过类型按钮（与 ProxyForm 相同）。
  const [sniffed, setSniffed] = useState<string | null>(null);
  const kindTouched = useRef(false);

  // 两种模式都提供：「允许无代理打开」是这个环境自己的许可，默认关闭（08.10.2026 的反馈）。
  const noProxyChoice = (
    <div style={{ marginTop: "var(--s-1)" }}>
      <label className="row" style={{ alignItems: "flex-start" }}>
        <input
          id="p-noproxy"
          type="checkbox"
          style={{ width: 14, height: 14, accentColor: "var(--accent)", marginTop: 3 }}
          checked={form.allowNoProxy}
          onChange={(e) => set({ allowNoProxy: e.target.checked })}
        />
        <span>{t("pd.allowNoProxy")}</span>
      </label>
      <p className={form.allowNoProxy ? "hint warn" : "hint"}>{form.allowNoProxy ? t("pd.allowNoProxyOn") : t("pd.proxyRequired")}</p>
    </div>
  );

  return (
    <fieldset className="plainFieldset" disabled={!ed.canEditProxy}>
      {!ed.canEditProxy && <p className="hint warn">{t("pe5.readOnlyProxy")}</p>}
      <div className="field">
        <label>{t("pd.proxy")}</label>
        <div>
          <div className="segmented" id="p-proxy-mode" role="group" aria-label={t("pd.proxy")}>
            <button aria-pressed={form.proxyMode === "saved"} onClick={() => set({ proxyMode: "saved" })}>
              {t("px.saved")}
            </button>
            <button aria-pressed={form.proxyMode === "configure"} onClick={() => set({ proxyMode: "configure" })}>
              {t("px.configure")}
            </button>
          </div>
          <p className="hint">{ed.target === "team" ? t("pe5.netTeamRule") : t("pe5.netLocalRule")}</p>
        </div>
      </div>

      {savedProxy && form.proxyMode === "configure" && (
        // 代理已经单独存好（A13）：说明它已生效，重试时复用同一条记录。
        <div className="field">
          <div />
          <div className="verdict good small" data-saved-proxy={savedProxy.id}>
            {t("pe5.proxySavedReuse", { name: savedProxy.name })}
          </div>
        </div>
      )}

      {form.proxyMode === "saved" && ed.editing && routeIdOfPlaceholder(form.proxyId) ? (
        // 绑定了双跳线路（R9）：线路占位不是普通代理，不能在这里改选；
        // 改绑走批量栏的代理菜单或线路详情，与后端 err.routeBindingLocked 的说法一致。
        <div className="field">
          <label>{t("px.saved")}</label>
          <p className="hint">{t("err.routeBindingLocked")}</p>
        </div>
      ) : form.proxyMode === "saved" ? (
        <div className="field">
          <label htmlFor="p-proxy">{t("px.saved")}</label>
          <div>
            <Select
              id="p-proxy"
              value={form.proxyId}
              onChange={(e) => set({ proxyId: e.target.value })}
              searchable
              searchPlaceholder={t("px.searchSaved")}
              emptySearchText={t("cmd.nothing")}
            >
              <option value="">{t("pd.proxyNone")}</option>
              {chains.length > 0 && (
                <optgroup label={t("route.group")}>
                  {chains.map((r) => (
                    <option key={r.id} value={`xbroute-${r.id}`}>{t("route.netRoute", { name: r.name })}</option>
                  ))}
                </optgroup>
              )}
              {/* 线路占位（R9）不作为单节点列出 */}
              {proxies.filter((p) => !isRoutePlaceholder(p)).map((p) => (
                <option key={p.id} value={p.id}>
                  {countryPrefix(p.last_country)}
                  {p.name}
                  {groupSuffix(p)} · {p.kind}://{p.host}:{p.port}
                </option>
              ))}
            </Select>
            {!form.proxyId && !needsProxy && noProxyChoice}
            {!form.proxyId && needsProxy && <p className="hint">{t("pd.proxyRequired")}</p>}
            {proxies.length === 0 && <p className="hint">{t("pe5.noSavedProxies")}</p>}
          </div>
        </div>
      ) : (
        <>
          <div className="field">
            <label>{t("px.type")}</label>
            <div className="segmented">
              {["socks5", "http", "https", "wireguard", "mihomo"].map((k) => (
                <button
                  key={k}
                  aria-pressed={px.kind === k}
                  onClick={() => {
                    setPx({ kind: k });
                    kindTouched.current = true;
                    setSniffed(null);
                  }}
                >
                  {k}
                </button>
              ))}
            </div>
            {sniffed && <div className="hint">{t("px.kindSniffed", { kind: sniffed })}</div>}
          </div>

          <div className="field">
            <label htmlFor={wg ? "px-conf" : mh ? "px-node" : "px-host"}>{wg ? t("px.wgConf") : mh ? t("mh.node") : t("px.address")}</label>
            <div>
              {wg && <WireGuardConf id="px-conf" value={px.conf} onChange={(v) => setPx({ conf: v })} />}
              {mh && <MihomoNodeField id="px-node" initial={px.node?.node ?? ""} onNode={(n) => setPx({ node: n })} />}
              {/* 定位用：WireGuard / Mihomo 没有地址框时，「定位」落到这个锚点。 */}
              {(wg || mh) && <span id="px-host" tabIndex={-1} />}
              <div className="row" style={wg || mh ? { marginTop: "var(--s-2)" } : undefined}>
                {!wg && !mh && (
                  <>
                    <input
                      id="px-host"
                      value={px.host}
                      placeholder="exit.provider.net"
                      onChange={(e) => setPx({ host: e.target.value })}
                      onPaste={spreadPastedProxy(
                        (p) => {
                          kindTouched.current = false;
                          setSniffed(null);
                          setPx({
                            host: p.host,
                            ...(p.port ? { port: p.port } : {}),
                            ...(p.kind ? { kind: p.kind } : {}),
                            ...(p.username !== undefined ? { user: p.username } : {}),
                            ...(p.password !== undefined ? { pass: p.password } : {}),
                          });
                        },
                        (k) => {
                          if (kindTouched.current) {
                            return;
                          }
                          setPx({ kind: k });
                          setSniffed(k);
                        },
                      )}
                    />
                    <input
                      id="px-port"
                      style={{ width: 92 }}
                      value={px.port}
                      placeholder="1080"
                      inputMode="numeric"
                      aria-label={t("pe5.port")}
                      onChange={(e) => setPx({ port: e.target.value.replace(/\D/g, "") })}
                    />
                  </>
                )}
                <button
                  style={{ whiteSpace: "nowrap" }}
                  disabled={!complete || pxDraft.checking}
                  onClick={() => {
                    // 内联字段总是草稿：URL 自带输入的口令，没有已保存节点可读。
                    // 目标在点击时冻结；返回时草稿已变就丢弃结果。
                    const draftTarget: ProxyTarget = { intent: "draft", origin: ed.target === "team" ? "team" : "local", url: ed.pxUrl() };
                    void pxDraft.run("draft", () => api.checkProxy(draftTarget, px.checker));
                  }}
                >
                  {pxDraft.checking ? t("px.checking") : t("px.checkButton")}
                </button>
              </div>
              {ed.pxState === "partial" && <p className="hint warn">{t("pe5.proxyPartialHint")}</p>}
              {needsProxy && ed.pxState === "empty" && <p className="hint">{t("pd.proxyRequired")}</p>}
              {!needsProxy && ed.pxState === "empty" && noProxyChoice}
              {pxCheck && (
                <div className={pxCheck.ok ? "verdict good" : "verdict bad"} style={{ marginTop: "var(--s-2)" }}>
                  {pxCheck.ok
                    ? [pxCheck.ip, pxCheck.country, pxCheck.city, pxCheck.timezone].filter(Boolean).join(" · ")
                    : redactText(
                        say({ code: pxCheck.error_code ? `pxc.${pxCheck.error_code}` : null, message: pxCheck.error, vars: { why: pxCheck.error_detail ?? "" } }),
                        ed.pxSecrets,
                      )}
                  {pxDraft.entry && <div className="small muted">{resultLabel(t as unknown as Translate, pxDraft.entry)}</div>}
                </div>
              )}
              {/* 出口的时区就是环境要对齐的值：检测处直接给出，不必在两个分区之间抄写。 */}
              <ZoneChoice ed={ed} />
              {pxCheck?.ok && pxCheck.timezone && form.timezone && pxCheck.timezone !== form.timezone && !pxCheck.checker_timezone && (
                <p className="hint">
                  {t("px.setTimezone", { tz: pxCheck.timezone })}{" "}
                  <button className="linky" style={{ fontSize: 12 }} onClick={() => set({ timezone: pxCheck.timezone! })}>
                    →
                  </button>
                </p>
              )}
            </div>
          </div>

          {!wg && !mh && (
            <div className="field">
              <label htmlFor="px-user">{t("px.credentials")}</label>
              <div className="row">
                <input id="px-user" value={px.user} placeholder={t("px.user")} autoComplete="off" onChange={(e) => setPx({ user: e.target.value })} />
                <input
                  value={px.pass}
                  placeholder={t("px.password")}
                  type="password"
                  autoComplete="off"
                  aria-label={t("px.password")}
                  onChange={(e) => setPx({ pass: e.target.value })}
                />
              </div>
            </div>
          )}

          {!compact && !wg && !mh && (
            <div className="field">
              <label htmlFor="px-rotate">{t("px.rotate")}</label>
              <div>
                <input
                  id="px-rotate"
                  value={px.rotate}
                  placeholder="https://provider.example/rotate?key=…"
                  autoComplete="off"
                  onChange={(e) => setPx({ rotate: e.target.value })}
                />
                <p className="hint">{t("px.rotateHint")}</p>
              </div>
            </div>
          )}

          {!compact && (
            <div className="field">
              <label htmlFor="px-checker">{t("px.checker")}</label>
              <div>
                <input
                  id="px-checker"
                  value={px.checker}
                  placeholder={t("px.checkerDefault")}
                  autoComplete="off"
                  onChange={(e) => setPx({ checker: e.target.value })}
                />
                <p className="hint">{t("px.checkerHint")}</p>
              </div>
            </div>
          )}
        </>
      )}
    </fieldset>
  );
}
