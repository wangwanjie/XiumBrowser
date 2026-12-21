// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type LocalProxy, type Profile } from "../api";
import { useI18n } from "../i18n";
import { hostOs } from "../editor/device";
import { TIME_ZONES } from "../editor/device";
import { failureKind } from "../editor/saveFlow";
import type { Activity } from "../hooks/useActivity";
import { analyzeCsv, planCounts, rowsToImport, verdictsByName, type CsvRowPlan } from "../workspace/imports";
import { BatchResult } from "./editor/BatchResult";
import {
  ACCOUNT_FIELDS,
  ACCOUNT_LINE,
  type Field,
  emailSite,
  isBarSeparated,
  looksLikeHeader,
  mapHeader,
  parseCookieCell,
  parseCsv,
  SECRET_FIELDS,
  splitMulti,
} from "../csv";
import { Scrim } from "./Scrim";

const ALL_FIELDS: Field[] = [
  "name", "proxy", "tags", "status", "notes", "start_urls", "timezone", "languages", "persona", ...ACCOUNT_FIELDS,
];

/** Profiles from a spreadsheet (docs/16 5.7). One row, one profile.
 *
 *  The column a proxy arrives in takes either the name of a proxy already
 *  here or a proxy line in any shape the paste dialog accepts — the same
 *  parser, so `host:port:user:pass` is read the same way in both places.
 *  Lines that are not yet proxies are created first, once each; two rows
 *  with the same line share one proxy, which is what the person meant.
 *
 *  A row without a persona is spread over the catalogue by how common each
 *  machine is, as the batch dialog does. Seeds are never in a CSV: each
 *  profile gets its own on creation, and a column for it would be a column
 *  for linking accounts.
 *
 *  A row can be an account too (`id|password|secret|cookies|token|email|…`, or
 *  the same as columns). What it logs in with goes where a login typed by hand
 *  goes, the profile's logins, and its cookies into the browser, not into
 *  notes: importing cookies opens the browser, which needs a proxy, so a row
 *  without one keeps them in its login and says so. Nothing is dropped.
 *
 *  Local mode only. A team profile's proxy carries sealed credentials on the
 *  server, and importing those is a different dialog with a different
 *  warning; this one says so rather than half-working. */
export function CsvImport({
  projectId,
  activity,
  onDone,
  onClose,
}: {
  projectId: string | null;
  /** 活动中心：导入作为一个批次执行，逐行结果、重试与核对都在那里（docs/27 A14）。 */
  activity: Activity;
  onDone: (created: number) => void;
  onClose: () => void;
}) {
  const { t, say } = useI18n();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [batchId, setBatchId] = useState<string | null>(null);
  // 预览时检查重复与机型：目标位置已有的环境名、已知机型。取不到时不做这两项检查。
  const [existing, setExisting] = useState<Profile[]>([]);
  const [personaIds, setPersonaIds] = useState<ReadonlySet<string> | null>(null);
  const [projectName, setProjectName] = useState<string | null>(null);
  const [includeDuplicates, setIncludeDuplicates] = useState(false);
  useEffect(() => {
    void api.profiles(undefined, "local").then(setExisting).catch(() => setExisting([]));
    void api.personas().then((p) => setPersonaIds(new Set(p.map((x) => x.id)))).catch(() => setPersonaIds(null));
    if (projectId) {
      void api.projects().then((list) => setProjectName(list.find((p) => p.id === projectId)?.name ?? null)).catch(() => {});
    }
  }, [projectId]);
  // 目标位置：本机，且在当前项目里（或不属于任何项目）。
  const target = projectName ? `${t("pd.whereLocal")} · ${projectName}` : t("pd.whereLocal");
  const [overrides, setOverrides] = useState<Record<number, Field | null>>({});
  const [site, setSite] = useState("https://www.facebook.com");
  const [proxyLines, setProxyLines] = useState("");
  const [error, setError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);

  const parsed = useMemo(() => {
    const rows = parseCsv(text);
    if (rows.length === 0) return null;
    const hasHeader = looksLikeHeader(rows[0]);
    const bars = !hasHeader && isBarSeparated(text);
    const read: (Field | null)[] = hasHeader
      ? mapHeader(rows[0])
      : rows[0].map((_, i) => (bars ? ACCOUNT_LINE[i] ?? null : i === 0 ? "name" : i === 1 ? "proxy" : null));
    const fields = read.map((f, i) => (i in overrides ? overrides[i] : f));
    const data = hasHeader ? rows.slice(1) : rows;
    return { hasHeader, bars, fields, data, header: hasHeader ? rows[0] : null };
  }, [text, overrides]);

  const accounts = !!parsed && parsed.fields.some((f) => f && ACCOUNT_FIELDS.includes(f));
  const extraProxies = useMemo(() => proxyLines.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), [proxyLines]);

  // 逐行检查：有效、错误（源行、字段、原因）、重复（同文件同名或同账号、与目标位置已有环境同名）。
  const plans = useMemo<CsvRowPlan[]>(() => {
    if (!parsed) {
      return [];
    }
    const here = existing.filter((p) => (projectId ? p.project_id === projectId : true)).map((p) => p.name);
    return analyzeCsv(parsed.data, {
      hasHeader: parsed.hasHeader,
      fields: parsed.fields,
      accounts,
      existingNames: here,
      personas: personaIds,
      timeZones: TIME_ZONES.length > 0 ? new Set([...TIME_ZONES, "UTC"]) : null,
      unnamed: (n) => t("csv.unnamed", { n }),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsed, accounts, existing, personaIds, projectId]);
  const counts = planCounts(plans);
  const chosen = rowsToImport(plans, includeDuplicates);
  const issueText = (p: CsvRowPlan) =>
    p.issues.map((i) => `${i.field ? `${t(`csv.f.${i.field}` as never)}: ` : ""}${t(i.reason as never, i.vars)}`).join("; ");

  const get = (row: string[], f: Field) => {
    const i = parsed?.fields.indexOf(f) ?? -1;
    return i >= 0 ? (row[i] ?? "").trim() : "";
  };

  /** A row's logins and cookies, once its profile exists. A failure here is the
   *  account's, not the profile's: it comes back as words beside a profile that
   *  was made, and what could not go in its place stays in the login's notes. */
  const saveAccount = async (row: string[], profileId: string, proxyId: string | null): Promise<string[]> => {
    const warnings: string[] = [];
    const notes: string[] = [];
    const token = get(row, "token");
    if (token) notes.push(`Access token: ${token}`);

    const cookies = get(row, "cookies");
    if (cookies) {
      const list = parseCookieCell(cookies, site, Math.floor(Date.now() / 1000));
      if (!list) {
        notes.push(`Cookies: ${cookies}`);
        warnings.push(t("csv.cookiesUnread"));
      } else if (!proxyId) {
        notes.push(`Cookies: ${cookies}`);
        warnings.push(t("csv.cookiesNoProxy"));
      } else {
        try {
          await api.importCookies(profileId, list);
        } catch (e) {
          notes.push(`Cookies: ${cookies}`);
          warnings.push(t("csv.cookiesFailed", { error: say(e) }));
        }
      }
    }

    const login = get(row, "login");
    const password = get(row, "password");
    const totp = get(row, "totp");
    if (login || password || totp || notes.length > 0) {
      const credential = {
        id: "",
        profile_id: profileId,
        label: site.trim().replace(/^https?:\/\/(www\.)?/i, "").replace(/\/.*$/, ""),
        site: site.trim(),
        username: login || null,
        password: password || null,
        totp: totp || null,
        notes: notes.join("\n"),
      };
      try {
        await api.saveCredential(credential);
      } catch (e) {
        // A seed that does not parse must not cost the password beside it.
        await api.saveCredential({ ...credential, totp: null, notes: [...notes, `2FA: ${totp}`].join("\n") });
        warnings.push(t("csv.totpFailed", { error: say(e) }));
      }
    }

    const email = get(row, "email");
    if (email) {
      const backup = get(row, "backup_email");
      await api.saveCredential({
        id: "",
        profile_id: profileId,
        label: email.slice(email.lastIndexOf("@") + 1),
        site: emailSite(email),
        username: email,
        password: get(row, "email_password") || null,
        totp: null,
        notes: backup ? `Backup email: ${backup}` : "",
      });
    }
    return warnings;
  };

  const run = async () => {
    if (!parsed || chosen.length === 0) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const [proxies, personas, before] = await Promise.all([api.proxies(), api.personas(), api.profiles(undefined, "local")]);
      const byName = new Map<string, LocalProxy>(proxies.map((p) => [p.name.trim().toLowerCase(), p]));
      const byAddr = new Map<string, LocalProxy>(proxies.map((p) => [`${p.host}:${p.port}`, p]));

      // Proxy lines that are neither a known name nor a known address are
      // created first, once each, through the same parser the paste dialog
      // uses. Only for the rows being imported: a skipped row creates nothing.
      // One proxy per account, in order. Never handed round: two accounts behind
      // one exit is what gets both of them closed, so rows past the end of the
      // list go without one and say so.
      const proxyCell = (r: string[], i: number) => get(r, "proxy") || (accounts ? extraProxies[i] ?? "" : "");
      const wanted = [...new Set(chosen.map((p) => proxyCell(parsed.data[p.index], p.index)).filter(Boolean))];
      const unknown = wanted.filter((w) => !byName.has(w.toLowerCase()));
      const lineToId = new Map<string, string>();
      const lineError = new Map<string, string>();
      if (unknown.length > 0) {
        const imported = await api.importProxies(unknown.join("\n"), t("csv.proxyPrefix"), "local");
        for (const s of imported.saved) {
          const line = unknown[s.line - 1];
          // The same address under a different spelling is the proxy already
          // here: use it, and drop the copy the import just made.
          const existingProxy = byAddr.get(`${s.host}:${s.port}`);
          if (existingProxy) {
            await api.deleteProxy(s.id, "local").catch(() => {});
          }
          lineToId.set(line, existingProxy?.id ?? s.id);
        }
        for (const r of imported.rejected) {
          lineError.set(unknown[r.line - 1], r.error);
        }
      }
      const proxyIdFor = (cell: string): { id: string | null; error?: string } => {
        if (!cell) {
          return { id: null };
        }
        const named = byName.get(cell.toLowerCase());
        if (named) {
          return { id: named.id };
        }
        if (lineToId.has(cell)) {
          return { id: lineToId.get(cell)! };
        }
        return { id: null, error: lineError.get(cell) ?? t("csv.badProxy") };
      };

      // Weighted pick over this computer's OS's machines for rows that name no
      // persona — the same spread the batch dialog uses (agent: pick_weighted_on).
      const host = hostOs();
      const same = personas.filter((p) => p.os.startsWith(host ?? "\u0000"));
      const pool = same.length > 0 ? same : personas;
      const total = pool.reduce((s, p) => s + p.weight, 0);
      const pick = (): string => {
        let r = Math.random() * total;
        for (const p of pool) {
          r -= p.weight;
          if (r <= 0) {
            return p.id;
          }
        }
        return pool[pool.length - 1]?.id ?? "";
      };

      // 每行一项：键是源行号，标签带名称。完成的行记下新环境的 ID，核对时不会被重复认领。
      const byKey = new Map(plans.map((p) => [`row-${p.row}`, p]));
      const beforeIds = new Set(before.map((p) => p.id));
      const created = new Set<string>();
      const exec = async (key: string) => {
        const plan = byKey.get(key)!;
        const row = parsed.data[plan.index];
        const px = proxyIdFor(proxyCell(row, plan.index));
        if (px.error) {
          return { ok: false as const, error: `${t("csv.f.proxy")}: ${px.error}` };
        }
        const personaCell = get(row, "persona");
        const languages = splitMulti(get(row, "languages"));
        const startUrls = splitMulti(get(row, "start_urls"));
        let saved: { id: string };
        try {
          saved = await api.saveProfile({
            id: "",
            project_id: projectId,
            name: plan.name,
            notes: get(row, "notes"),
            status: get(row, "status"),
            tags: splitMulti(get(row, "tags")),
            persona_id: personaCell || pick(),
            fp_seed: 0,
            proxy_id: px.id,
            timezone: get(row, "timezone") || null,
            languages: languages.length > 0 ? languages : null,
            start_urls: startUrls.length > 0 || !accounts ? startUrls : [site.trim()].filter(Boolean),
            blocklists: [],
          }, "local");
        } catch (e) {
          // 超时等结果未知：不当作失败重试（可能已经建好），先核对。
          return failureKind(e) === "unknown" ? { ok: false as const, unknown: true, error: say(e) } : { ok: false as const, error: say(e) };
        }
        created.add(saved.id);
        // 账号与 Cookie 的问题属于账号，不影响环境已建好：作为这一行的说明。
        const warnings = accounts ? await saveAccount(row, saved.id, px.id).catch((e) => [say(e)]) : [];
        return warnings.length > 0 ? { ok: true as const, note: warnings.join("; ") } : { ok: true as const };
      };
      const reconcile = async (keys: string[]) => {
        const list = await api.profiles(undefined, "local");
        const expected = new Map(keys.map((k) => [k, byKey.get(k)!.name]));
        return verdictsByName(expected, list, beforeIds, created, {
          found: accounts ? t("imp.foundNoAccount") : t("imp.found"),
          absent: t("imp.absent"),
        });
      };
      const take = new Set(chosen.map((p) => p.row));
      await activity.start(
        "import",
        plans.map((p) => ({ key: `row-${p.row}`, label: t("imp.rowLabel", { row: p.row, name: p.name }) })),
        exec,
        { concurrency: 1, pauseOnError: false },
        undefined,
        {
          meta: { source: "CSV", target },
          // 没有导入的行（错误行、默认跳过的重复行）带原因写进结果。
          skipped: plans.filter((p) => !take.has(p.row)).map((p) => ({ key: `row-${p.row}`, reason: issueText(p) })),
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

  const recognised = parsed?.fields.filter(Boolean).length ?? 0;

  return (
    <Scrim className="scrim" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal importDialog" style={{ height: "auto", maxHeight: "90vh", width: "min(760px, 96vw)" }} role="dialog" aria-modal="true">
        <div className="modalHead">
          <h2>{t("csv.title")}</h2>
        </div>
        <div className="form" style={{ paddingTop: "var(--s-5)", overflowY: "auto" }}>
          <p className="hint">{t("csv.why")}</p>
          <p className="hint mono small" style={{ whiteSpace: "pre-wrap" }}>{t("csv.columns")}</p>
          <div className="field">
            <label htmlFor="csv-text">{t("csv.paste")}</label>
            <div>
              <textarea
                id="csv-text"
                readOnly={!!batchId}
                rows={8}
                value={text}
                spellCheck={false}
                style={{ width: "100%", fontFamily: "var(--mono)", fontSize: 12 }}
                placeholder={"name,proxy,tags,status\nShop 1,http://user:pass@1.2.3.4:8080,de;shop,warming\nShop 2,Residential DE,de,new"}
                onChange={(e) => {
                  setText(e.target.value);
                  setOverrides({});
                }}
              />
              <div className="row" style={{ marginTop: "var(--s-2)" }}>
                <input
                  ref={file}
                  type="file"
                  accept=".csv,.tsv,.txt,text/csv"
                  style={{ display: "none" }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) {
                      setOverrides({});
                      void f.text().then(setText);
                    }
                  }}
                />
                <button className="ghost" disabled={busy} onClick={() => file.current?.click()}>{t("csv.chooseFile")}</button>
              </div>
            </div>
          </div>
          {parsed && (
            <div className="field">
              <label>{t("csv.preview")}</label>
              <div>
                <p className="hint">
                  {parsed.hasHeader
                    ? t("csv.headerFound", { n: recognised, m: parsed.fields.length })
                    : parsed.bars
                      ? t("csv.barsFound")
                      : t("csv.noHeader")}
                  {" · "}
                  {t("csv.rows", { n: parsed.data.length })}
                </p>
                <div className="tableWrap" style={{ maxHeight: 220 }}>
                  <table className="grid">
                    <thead>
                      <tr>
                        {parsed.fields.map((f, i) => (
                          <th key={i} className={f ? undefined : "dim"}>
                            <select
                              aria-label={parsed.header?.[i] ?? t("csv.column", { n: i + 1 })}
                              value={f ?? ""}
                              onChange={(e) => setOverrides({ ...overrides, [i]: (e.target.value || null) as Field | null })}
                            >
                              <option value="">{t("csv.ignored")}</option>
                              {ALL_FIELDS.map((x) => (
                                <option key={x} value={x}>{t(`csv.f.${x}` as never)}</option>
                              ))}
                            </select>
                            {parsed.header && <div className="muted small mono">{parsed.header[i]}</div>}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {parsed.data.slice(0, 5).map((r, i) => (
                        <tr key={i}>
                          {parsed.fields.map((f, j) => (
                            <td key={j} className="small" style={{ maxWidth: 200, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {f && SECRET_FIELDS.includes(f) && r[j] ? "••••••" : r[j]}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
          {accounts && (
            <>
              <div className="field">
                <label htmlFor="csv-site">{t("csv.site")}</label>
                <div>
                  <input id="csv-site" value={site} spellCheck={false} onChange={(e) => setSite(e.target.value)} />
                  <p className="hint">{t("csv.siteHint")}</p>
                </div>
              </div>
              {!parsed?.fields.includes("proxy") && (
                <div className="field">
                  <label htmlFor="csv-proxies">{t("csv.proxies")}</label>
                  <div>
                    <textarea
                      id="csv-proxies"
                      rows={4}
                      value={proxyLines}
                      spellCheck={false}
                      style={{ width: "100%", fontFamily: "var(--mono)", fontSize: 12 }}
                      placeholder={"host:port:user:pass"}
                      onChange={(e) => setProxyLines(e.target.value)}
                    />
                    <p className="hint">
                      {t("csv.proxiesHint")}
                      {extraProxies.length < (parsed?.data.length ?? 0) && (
                        <> {t("csv.proxiesShort", { n: extraProxies.length, m: parsed?.data.length ?? 0 })}</>
                      )}
                    </p>
                  </div>
                </div>
              )}
            </>
          )}
          {parsed && !batchId && plans.length > 0 && (
            <div className="field">
              <label>{t("imp.check")}</label>
              <div data-import-plan data-valid={counts.valid} data-invalid={counts.invalid} data-duplicate={counts.duplicate}>
                <p className="importTarget">{t("imp.target", { target })}</p>
                <div className="importSummary">
                  <span>{t("imp.valid", { n: counts.valid })}</span>
                  <span className={counts.invalid > 0 ? "error" : "muted"}>{t("imp.invalid", { n: counts.invalid })}</span>
                  <span className={counts.duplicate > 0 ? "warnText" : "muted"}>{t("imp.duplicate", { n: counts.duplicate })}</span>
                </div>
                {counts.invalid > 0 && (
                  <>
                    <p className="hint">{t("imp.invalidHint")}</p>
                    <ul className="importIssues" data-issues="invalid">
                      {plans.filter((p) => p.kind === "invalid").map((p) => (
                        <li key={p.row}>
                          <span className="rowNo">{t("imp.row", { row: p.row })}</span>
                          <span className="error">{issueText(p)}</span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {counts.duplicate > 0 && (
                  <>
                    <ul className="importIssues" data-issues="duplicate">
                      {plans.filter((p) => p.kind === "duplicate").map((p) => (
                        <li key={p.row}>
                          <span className="rowNo">{t("imp.row", { row: p.row })}</span>
                          <span className="warnText">
                            <bdi>{p.name}</bdi> · {issueText(p)}
                          </span>
                        </li>
                      ))}
                    </ul>
                    <label className="row" style={{ marginTop: "var(--s-2)" }}>
                      <input
                        type="checkbox"
                        style={{ width: 14, height: 14, accentColor: "var(--accent)" }}
                        checked={includeDuplicates}
                        onChange={(e) => setIncludeDuplicates(e.target.checked)}
                      />
                      <span className="small">{t("imp.includeDuplicates")}</span>
                    </label>
                  </>
                )}
              </div>
            </div>
          )}
          {batchId && <BatchResult activity={activity} batchId={batchId} />}
          {error && <p className="error">{error}</p>}
        </div>
        <div className="modalFoot">
          <span className="muted small">{t("csv.seeds")}</span>
          <div className="spacer" />
          <button className="ghost" disabled={busy} onClick={onClose}>{batchId ? t("ui.close") : t("ui.cancel")}</button>
          {!batchId && (
            <button className="primary" data-act="import" disabled={busy || !parsed || chosen.length === 0} onClick={() => void run()}>
              {busy ? t("bp.working") : t("csv.go", { n: chosen.length })}
            </button>
          )}
        </div>
      </div>
    </Scrim>
  );
}
