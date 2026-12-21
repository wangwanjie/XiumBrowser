// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useMemo, useState } from "react";
import { api, type LocalProxy, type Persona, type Vendor, type VendorProfile } from "../api";
import { useI18n } from "../i18n";
import { failureKind } from "../editor/saveFlow";
import type { Activity } from "../hooks/useActivity";
import { verdictsByName } from "../workspace/imports";
import { BatchResult } from "./editor/BatchResult";
import { Select } from "./Select";
import { Scrim } from "./Scrim";

/** Profiles and their cookies out of another anti-detect browser, through
 *  its own API (agent/src/import_antidetect/ says what is read and why).
 *
 *  Each profile is made the way CsvImport makes one: its proxy through the
 *  paste parser, deduplicated by address, then `saveProfile`, then the cookies
 *  through the ordinary import, which opens the profile and closes it again.
 *  The fingerprint does not travel: the new profile gets a machine of the
 *  same OS from the catalogue, and the dialog says so before anything runs.
 *
 *  The token lives in this component's state and nowhere else. Local mode
 *  only, for the reason CsvImport gives. */

const OS_PREFIX: Record<string, string> = { win: "Windows", mac: "macOS", android: "Android" };

/** What each source needs from the person. `local` is the address its API
 *  answers on when the app is running; null for a cloud API. */
const VENDORS: { id: Vendor; name: string; token: "required" | "optional" | "none"; local: string | null }[] = [
  { id: "gologin", name: "GoLogin", token: "required", local: null },
  { id: "dolphin", name: "Dolphin Anty", token: "required", local: null },
  { id: "adspower", name: "AdsPower", token: "optional", local: "http://127.0.0.1:50325" },
  { id: "undetectable", name: "Undetectable", token: "none", local: "http://127.0.0.1:25325" },
  { id: "kameleo", name: "Kameleo", token: "none", local: "http://localhost:5050" },
  { id: "vision", name: "Vision", token: "required", local: null },
  // Cloud API for the profiles; `local` is the Octo app, which the cookies
  // are read through (octo.rs says why).
  { id: "octo", name: "Octo Browser", token: "required", local: "http://localhost:58888" },
];

export function AntidetectImport({
  projectId,
  activity,
  onDone,
  onClose,
}: {
  projectId: string | null;
  /** 活动中心：导入作为一个批次执行，逐项结果、重试与核对都在那里（docs/27 A14）。 */
  activity: Activity;
  onDone: (created: number) => void;
  onClose: () => void;
}) {
  const { t, say } = useI18n();
  const [vendor, setVendor] = useState<Vendor>("gologin");
  const [token, setToken] = useState("");
  const [base, setBase] = useState("");
  const [list, setList] = useState<VendorProfile[] | null>(null);
  const spec = VENDORS.find((v) => v.id === vendor)!;
  const baseArg = spec.local && base.trim() && base.trim() !== spec.local ? base.trim() : null;
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [batchId, setBatchId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 本机已有环境的名称：同名的来源环境标出来，默认不勾选（导入同名只提示，不覆盖）。 */
  const [existing, setExisting] = useState<ReadonlySet<string>>(new Set());

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!list) return [];
    if (!q) return list;
    return list.filter((p) => p.name.toLowerCase().includes(q) || p.tags.some((x) => x.toLowerCase().includes(q)));
  }, [list, filter]);

  const load = async () => {
    setBusy(true);
    setError(null);
    try {
      const [got, here] = await Promise.all([
        api.vendorList(vendor, token.trim(), baseArg),
        api.profiles(undefined, "local").catch(() => []),
      ]);
      const names = new Set(here.filter((p) => (projectId ? p.project_id === projectId : true)).map((p) => p.name.trim().toLowerCase()));
      setExisting(names);
      setList(got);
      setPicked(new Set(got.filter((p) => !names.has((p.name || p.id).trim().toLowerCase())).map((p) => p.id)));
    } catch (e) {
      setError(say(e));
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    if (!list) {
      return;
    }
    const todo = list.filter((p) => picked.has(p.id));
    setBusy(true);
    setError(null);
    try {
      const [proxies, personas, before] = await Promise.all([api.proxies(), api.personas(), api.profiles(undefined, "local")]);
      const byAddr = new Map<string, string>(proxies.map((p: LocalProxy) => [`${p.host}:${p.port}`, p.id]));

      // The same weighted spread as the batch dialog, narrowed to the OS the
      // source profile claimed: that is the part an account remembers.
      const pick = (os: string): string => {
        const prefix = OS_PREFIX[os];
        const pool: Persona[] = (prefix && personas.filter((p) => p.os.startsWith(prefix))) || [];
        const from = pool.length > 0 ? pool : personas;
        let r = Math.random() * from.reduce((s, p) => s + p.weight, 0);
        for (const p of from) {
          r -= p.weight;
          if (r <= 0) {
            return p.id;
          }
        }
        return from[from.length - 1]?.id ?? "";
      };

      const byKey = new Map(todo.map((g) => [g.id, g]));
      const beforeIds = new Set(before.map((p) => p.id));
      const created = new Set<string>();
      // 每个来源环境一项：读取详情、代理按地址去重、建环境，再导入 Cookie。
      const exec = async (key: string) => {
        const g = byKey.get(key)!;
        const notes: string[] = [];
        let d;
        try {
          d = await api.vendorProfile(vendor, token.trim(), baseArg, g);
        } catch (e) {
          return { ok: false as const, error: say(e) };
        }
        let proxy_id: string | null = null;
        if (d.proxy_line) {
          try {
            const imported = await api.importProxies(d.proxy_line, spec.name, "local");
            const s = imported.saved[0];
            if (s) {
              const addr = `${s.host}:${s.port}`;
              const existingProxy = byAddr.get(addr);
              if (existingProxy && existingProxy !== s.id) {
                await api.deleteProxy(s.id, "local").catch(() => {});
                proxy_id = existingProxy;
              } else {
                byAddr.set(addr, s.id);
                proxy_id = s.id;
              }
            } else {
              notes.push(t("gl.proxyRefused", { error: imported.rejected[0]?.error ?? "" }));
            }
          } catch (e) {
            notes.push(t("gl.proxyRefused", { error: say(e) }));
          }
        } else if (d.proxy_note) {
          notes.push(d.proxy_note);
        }
        // Said whenever the catalogue has no device of that OS (docs/18).
        const os = d.os || g.os;
        const prefix = OS_PREFIX[os];
        if (os && !(prefix && personas.some((p) => p.os.startsWith(prefix)))) {
          notes.push(t("gl.osSubstituted", { os }));
        }
        let saved: { id: string };
        try {
          saved = await api.saveProfile({
            id: "",
            project_id: projectId,
            name: g.name || g.id,
            notes: g.notes,
            status: "",
            tags: g.tags,
            persona_id: pick(os),
            fp_seed: 0,
            proxy_id,
            timezone: null,
            languages: null,
            start_urls: d.start_url ? [d.start_url] : [],
            blocklists: [],
          }, "local");
        } catch (e) {
          // 超时等结果未知：先核对，避免重试时建出第二个。
          return failureKind(e) === "unknown" ? { ok: false as const, unknown: true, error: say(e) } : { ok: false as const, error: say(e) };
        }
        created.add(saved.id);
        if (d.cookie_note) {
          notes.push(d.cookie_note);
        }
        let cookies = 0;
        if (d.cookies.length > 0) {
          try {
            cookies = (await api.importCookies(saved.id, d.cookies)).imported;
          } catch (e) {
            notes.push(t("gl.cookiesFailed", { error: say(e) }));
          }
        }
        return { ok: true as const, note: [t("gl.rowOk", { n: cookies }), ...notes].join(" · ") };
      };
      const reconcile = async (keys: string[]) => {
        const now = await api.profiles(undefined, "local");
        const expected = new Map(keys.map((k) => [k, byKey.get(k)!.name || k]));
        return verdictsByName(expected, now, beforeIds, created, { found: t("imp.foundNoCookies"), absent: t("imp.absent") });
      };
      const projectName = projectId ? before.find((p) => p.project_id === projectId)?.project_name : null;
      await activity.start(
        "import",
        todo.map((g) => ({ key: g.id, label: g.name || g.id })),
        exec,
        { concurrency: 1, pauseOnError: false },
        undefined,
        {
          meta: { source: spec.name, target: projectName ? `${t("pd.whereLocal")} · ${projectName}` : t("pd.whereLocal") },
          reconcile,
          after: () => onDone(0),
          onCreated: (id) => {
            setBatchId(id);
            setBusy(false);
          },
        },
      );
    } catch (e) {
      setError(say(e));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (id: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const allShown = shown.length > 0 && shown.every((p) => picked.has(p.id));

  return (
    <Scrim className="scrim" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal importDialog" style={{ height: "auto", maxHeight: "90vh", width: "min(760px, 96vw)" }} role="dialog" aria-modal="true">
        <div className="modalHead">
          <h2>{t("gl.title", { vendor: spec.name })}</h2>
        </div>
        <div className="form" style={{ paddingTop: "var(--s-5)", overflowY: "auto" }}>
          <p className="hint">{t("gl.why")}</p>
          <p className="hint">{t("gl.notCarried")}</p>

          {!list && (
            <>
              <div className="field">
                <label htmlFor="gl-vendor">{t("gl.source")}</label>
                <div>
                  <Select
                    id="gl-vendor"
                    value={vendor}
                    onChange={(e) => {
                      setVendor(e.target.value as Vendor);
                      setToken("");
                      setBase("");
                      setError(null);
                    }}
                  >
                    {VENDORS.map((v) => (
                      <option key={v.id} value={v.id}>{v.name}</option>
                    ))}
                  </Select>
                  <p className="hint small">{t(`gl.how.${vendor}` as never)}</p>
                </div>
              </div>
              {spec.token !== "none" && (
                <div className="field">
                  <label htmlFor="gl-token">{spec.token === "optional" ? t("gl.tokenOptional") : t("gl.token")}</label>
                  <div>
                    <input
                      id="gl-token"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && !busy && (token.trim() || spec.token !== "required") && void load()}
                    />
                    <p className="hint small">{t("gl.tokenKept")}</p>
                  </div>
                </div>
              )}
              {spec.local && (
                <div className="field">
                  <label htmlFor="gl-base">{t("gl.base")}</label>
                  <div>
                    <input
                      id="gl-base"
                      spellCheck={false}
                      placeholder={spec.local}
                      value={base}
                      onChange={(e) => setBase(e.target.value)}
                    />
                    <p className="hint small">{t("gl.baseHint", { vendor: spec.name })}</p>
                  </div>
                </div>
              )}
            </>
          )}

          {list && !batchId && (
            <div className="field">
              <label>{t("gl.found", { n: list.length, vendor: spec.name })}</label>
              <div>
                <input
                  className="search"
                  placeholder={t("bar.search")}
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
                <div className="tableWrap" style={{ maxHeight: 320, marginTop: "var(--s-2)" }}>
                  <table className="grid">
                    <thead>
                      <tr>
                        <th style={{ width: 28 }}>
                          <input
                            type="checkbox"
                            checked={allShown}
                            onChange={() =>
                              setPicked((s) => {
                                const n = new Set(s);
                                for (const p of shown) {
                                  if (allShown) n.delete(p.id);
                                  else n.add(p.id);
                                }
                                return n;
                              })
                            }
                          />
                        </th>
                        <th>{t("csv.f.name")}</th>
                        <th>{t("gl.os")}</th>
                        <th>{t("csv.f.proxy")}</th>
                        <th>{t("csv.f.tags")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((p) => (
                        <tr key={p.id} onClick={() => toggle(p.id)} style={{ cursor: "pointer" }}>
                          <td>
                            <input type="checkbox" checked={picked.has(p.id)} onChange={() => toggle(p.id)} onClick={(e) => e.stopPropagation()} />
                          </td>
                          <td className="small">
                            {p.name || p.id}
                            {existing.has((p.name || p.id).trim().toLowerCase()) && <span className="warnText"> · {t("imp.dupExisting")}</span>}
                          </td>
                          <td className="small mono">{p.os}</td>
                          <td className="small mono">{p.proxy ?? "—"}</td>
                          <td className="small">{p.tags.join(", ")}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {batchId && <BatchResult activity={activity} batchId={batchId} />}
          {error && <p className="error">{error}</p>}
        </div>
        <div className="modalFoot">
          <span className="muted small">{t("gl.slow")}</span>
          <div className="spacer" />
          <button className="ghost" disabled={busy} onClick={onClose}>{batchId ? t("ui.close") : t("ui.cancel")}</button>
          {!list && (
            <button className="primary" disabled={busy || (spec.token === "required" && !token.trim())} onClick={() => void load()}>
              {busy ? t("bp.working") : t("gl.load")}
            </button>
          )}
          {list && !batchId && (
            <button className="primary" disabled={busy || picked.size === 0} onClick={() => void run()}>
              {t("gl.go", { n: picked.size })}
            </button>
          )}
        </div>
      </div>
    </Scrim>
  );
}
