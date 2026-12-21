// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useState } from "react";
import { api, createProfileExact, type BatchExtensionResult, type CatalogueEntry, type LocalProxy, type Profile, type ProfileTemplate, type TemplateExtension } from "../api";
import { failureKind } from "../editor/saveFlow";
import type { Activity } from "../hooks/useActivity";
import type { ItemOutcome } from "../workspace/batches";
import { bulkOutcomes, cloneName, templateName as nameFromPattern, verdictsByName } from "../workspace/imports";
import { BatchResult } from "./editor/BatchResult";
import { useI18n } from "../i18n";
import { countryPrefix } from "../flag";
import { SUGGESTED } from "../status";
import { keyNote, PackageButtons, packageError, skipReason } from "./ExtensionPackage";
import { Select } from "./Select";
import { SuggestInput } from "./SuggestInput";
import { groupSuffix } from "../proxyGroups";
import { Scrim } from "./Scrim";

// `created` is only ever counted. Locally the agent returns ids; on a team
// server each entry is whatever the create endpoint answered, and pinning that
// shape here would make this file break whenever the server's does.
type Made = { created: unknown[]; failed?: { n: number; error: string }[]; extensions?: BatchExtensionResult[] };

const extKey = (x: TemplateExtension) => ("stash" in x ? x.stash : x.store_id);

/** Making many profiles at once, and copying one.
 *
 *  Two shapes of the same screen, because the two are the same decision seen
 *  from either end: "give me twenty of these" starting from nothing, and "give
 *  me twenty more of that one". Splitting them into two dialogs would mean
 *  saying the same three things twice.
 *
 *  What is NOT offered here is a shared seed. Every profile made on this screen
 *  gets its own, and there is no control to change that: two profiles with one
 *  seed produce byte-identical canvas, audio and geometry readings, so the
 *  accounts are linked to each other for as long as they exist. That is the one
 *  thing bulk creation could get catastrophically wrong, so it is not a setting. */
export function BulkProfiles({
  cloneOf,
  projectId,
  origin,
  canChoose,
  activity,
  onClose,
  onDone,
}: {
  /** Present when copying an existing profile rather than making new ones. */
  cloneOf: Profile | null;
  projectId: string | null;
  /** Where new profiles are made: the open project's world, or the shell's
   *  when none is open (see ProfileDialog). A team profile must have a
   *  project and a proxy — the server refuses otherwise, and refusing here
   *  means one sentence instead of N identical failures. */
  origin: "local" | "team";
  /** No project open and a server connected: the person picks the world. */
  canChoose: boolean;
  /** 活动中心：批量创建作为一个批次，逐项结果、只重试失败项与核对都在那里（docs/27 A14）。 */
  activity: Activity;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t, say } = useI18n();
  const cloning = cloneOf !== null;

  const [count, setCount] = useState("10");
  const [pattern, setPattern] = useState(
    cloning ? `${cloneOf.name} {n}` : "Profile {n}",
  );
  const [proxyId, setProxyId] = useState("");
  const [tags, setTags] = useState("");
  // The rest of what a batch shares (5.6): stage, sites, languages, zone,
  // a note. Each is optional; empty means the profile's own default.
  const [status, setStatus] = useState("");
  const [startUrls, setStartUrls] = useState("");
  const [languages, setLanguages] = useState("");
  const [timezone, setTimezone] = useState("");
  const [notes, setNotes] = useState("");
  const [more, setMore] = useState(false);
  // Installed into every profile of the batch (tester, 04.12.2026: "a
  // template that puts the extension from a folder into every profile").
  const [extensions, setExtensions] = useState<TemplateExtension[]>([]);
  const [catalogue, setCatalogue] = useState<CatalogueEntry[]>([]);
  const [fromCatalogue, setFromCatalogue] = useState("");
  const [extBusy, setExtBusy] = useState(false);
  const [extNote, setExtNote] = useState<string | null>(null);
  // Saved templates: the same answers under a name, kept by the agent.
  const [templates, setTemplates] = useState<ProfileTemplate[]>([]);
  const [templateName, setTemplateName] = useState("");
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<Made | null>(null);
  const [batchId, setBatchId] = useState<string | null>(null);
  // Loaded here rather than passed in: the list is only needed while this
  // dialog is open, and threading it through the screen behind would make
  // every profile view refetch proxies it never shows.
  const [proxies, setProxies] = useState<LocalProxy[]>([]);
  const [where, setWhere] = useState<"local" | "team">(origin);
  useEffect(() => {
    if (cloning) return;
    void api.templates().then(setTemplates).catch(() => setTemplates([]));
    void api.extensionCatalogue().then(setCatalogue).catch(() => setCatalogue([]));
  }, [cloning]);
  // The proxies of the world the batch goes to, not of the shell's mode.
  useEffect(() => {
    if (cloning) return;
    void api.proxies(where).then(setProxies).catch(() => setProxies([]));
  }, [cloning, where]);

  const split = (s: string) => s.split(/[,;\n]/).map((x) => x.trim()).filter(Boolean);
  const current = (name: string): ProfileTemplate => ({
    name,
    pattern,
    proxy_id: proxyId,
    tags: split(tags),
    status: status.trim(),
    start_urls: split(startUrls),
    languages: split(languages),
    timezone: timezone.trim(),
    notes,
    extensions,
  });
  const apply = (tp: ProfileTemplate) => {
    setPattern(tp.pattern || "Profile {n}");
    setProxyId(tp.proxy_id ?? "");
    setTags(tp.tags.join(", "));
    setStatus(tp.status ?? "");
    setStartUrls(tp.start_urls.join("\n"));
    setLanguages(tp.languages.join(", "));
    setTimezone(tp.timezone ?? "");
    setNotes(tp.notes ?? "");
    setExtensions(tp.extensions ?? []);
    setTemplateName(tp.name);
    if (tp.status || tp.start_urls.length || tp.languages.length || tp.timezone || tp.notes) setMore(true);
  };

  const n = Number(count);
  const inRange = Number.isInteger(n) && n >= 1 && n <= 500;
  // On a team server the project is what carries access and the proxy is what
  // the browser goes through; the create endpoint requires both.
  const missing = cloning || where === "local"
    ? null
    : !projectId
      ? t("bp.needProject")
      : !proxyId
        ? t("bp.needProxy")
        : null;
  const valid = inRange && missing === null;
  // {n} is substituted by the agent, so the preview has to do the same
  // substitution or it would promise a name nobody gets.
  const preview = (i: number) => (cloning ? cloneName(pattern, cloneOf.name, i, n) : nameFromPattern(pattern, i));

  /** 开始批量创建。第一轮仍是一次调用（agent 一次循环建完、装好模板扩展），返回映射到逐项；
   *  调用整体超时则全部记为「结果未知」，先核对。之后「只重试失败项」逐项创建，名称与第一次预期一致。 */
  const start = async () => {
    const where0 = cloning ? cloneOf.origin : where;
    const count = n;
    const names = new Map<string, string>();
    for (let i = 1; i <= count; i++) {
      names.set(`n-${i}`, preview(i));
    }
    const template = {
      id: "",
      project_id: projectId,
      name: "",
      notes,
      status: status.trim(),
      tags: split(tags),
      // Empty means "spread them over the catalogue by how common each
      // machine is" — see the agent.
      persona_id: "",
      fp_seed: 0,
      proxy: proxyId ? (proxies.find((p) => p.id === proxyId) ?? null) : null,
      // Absent means the profile follows its exit.
      timezone: timezone.trim() || null,
      languages: split(languages).length > 0 ? split(languages) : null,
      start_urls: split(startUrls),
      last_opened_at: null,
    };
    const exts = extensions;
    const pat = pattern;
    // 开始前目标位置已有的环境：核对时只认新出现的。
    const before = new Set((await api.profiles(undefined, where0).catch(() => [] as Profile[])).map((p) => p.id));
    const claimed = new Set<string>();
    let first: Promise<Map<number, ItemOutcome>> | null = null;
    const firstRound = new Set(names.keys());
    const bulk = () => {
      first ??= (async () => {
        try {
          const r = cloning ? await api.cloneProfile(cloneOf.id, count, pat, cloneOf.origin) : await api.createProfiles(count, pat, template, where0, exts);
          setMade(r);
          return bulkOutcomes(count, r);
        } catch (e) {
          // 整体失败：超时等结果未知则逐项核对；明确拒绝则全部失败（之后可重试）。
          const unknown = failureKind(e) === "unknown";
          const out = new Map<number, ItemOutcome>();
          for (let i = 1; i <= count; i++) {
            out.set(i, { ok: false, error: say(e), unknown });
          }
          return out;
        }
      })();
      return first;
    };
    const exec = async (key: string): Promise<ItemOutcome> => {
      const i = Number(key.slice(2));
      if (firstRound.has(key)) {
        firstRound.delete(key);
        return (await bulk()).get(i)!;
      }
      // 重试：只建这一个，名称原样。
      try {
        const r = cloning
          ? await api.cloneProfile(cloneOf.id, 1, names.get(key)!, cloneOf.origin)
          : await createProfileExact(names.get(key)!, template, where0, exts);
        const failed = r.failed?.[0];
        return failed ? { ok: false, error: failed.error } : { ok: true };
      } catch (e) {
        return { ok: false, error: say(e), unknown: failureKind(e) === "unknown" };
      }
    };
    const reconcile = async (keys: string[]) => {
      const list = await api.profiles(undefined, where0);
      // 已完成项对应的记录先认领掉，避免同名时被重复计算。
      for (const p of list) {
        if (!before.has(p.id) && [...names.entries()].some(([k, name]) => name === p.name && !keys.includes(k))) {
          claimed.add(p.id);
        }
      }
      return verdictsByName(new Map(keys.map((k) => [k, names.get(k)!])), list, before, claimed, { found: t("imp.found"), absent: t("imp.absent") });
    };
    const projectName = projectId ? (await api.projects().catch(() => [])).find((p) => p.id === projectId)?.name : null;
    const place = where0 === "local" ? t("pd.whereLocal") : where0 === "team" ? t("pd.whereTeam") : t("pe5.whereShared");
    await activity.start(
      "create",
      [...names.entries()].map(([key, label]) => ({ key, label })),
      exec,
      // 第一轮所有项同时「派发」（同一次调用）；重试逐项进行。
      { concurrency: count, pauseOnError: false },
      undefined,
      {
        meta: { source: cloning ? t("bp.cloneTitle", { name: cloneOf.name }) : templateName ? t("imp.fromTemplate", { name: templateName }) : t("bp.title"), target: projectName ? `${place} · ${projectName}` : place },
        reconcile,
        after: onDone,
        onCreated: setBatchId,
      },
    );
  };

  return (
    <Scrim className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ height: "auto", maxHeight: "88vh" }} role="dialog" aria-modal="true">
        <div className="modalHead">
          <h2>{cloning ? t("bp.cloneTitle", { name: cloneOf.name }) : t("bp.title")}</h2>
        </div>

        <div className="form" style={{ paddingTop: "var(--s-5)", overflowY: "auto" }}>
          {/* "Why are there two different windows for a profile?" (a user,
              10.10.2026): the batch window says what it is for, and that the
              single one is the button on the left. */}
          {!batchId && !cloning && <p className="hint" style={{ marginTop: 0 }}>{t("bp.what")}</p>}
          {!batchId && (
            <>
              {!cloning && (templates.length > 0 || saving) && (
                <div className="field">
                  <label htmlFor="bp-template">{t("bp.template")}</label>
                  <div>
                    <div className="row">
                      <Select
                        id="bp-template"
                        value={templateName}
                        onChange={(e) => {
                          const tp = templates.find((x) => x.name === e.target.value);
                          if (tp) apply(tp);
                          else setTemplateName("");
                        }}
                      >
                        <option value="">{t("bp.noTemplate")}</option>
                        {templates.map((x) => (
                          <option key={x.name} value={x.name}>{x.name}</option>
                        ))}
                      </Select>
                      {templateName && templates.some((x) => x.name === templateName) && (
                        <button
                          className="ghost danger"
                          disabled={busy}
                          onClick={async () => {
                            await api.deleteTemplate(templateName).catch(() => {});
                            setTemplates(await api.templates().catch(() => []));
                            setTemplateName("");
                          }}
                        >
                          {t("row.delete")}
                        </button>
                      )}
                    </div>
                    <p className="hint">{t("bp.templateHint")}</p>
                  </div>
                </div>
              )}
              {canChoose && !cloning && (
                <div className="field">
                  <label>{t("pd.where")}</label>
                  <div>
                    <div className="segmented">
                      <button aria-pressed={where === "local"} onClick={() => { setWhere("local"); setProxyId(""); }}>
                        {t("pd.whereLocal")}
                      </button>
                      <button aria-pressed={where === "team"} onClick={() => { setWhere("team"); setProxyId(""); }}>
                        {t("pd.whereTeam")}
                      </button>
                    </div>
                    <p className="hint">{where === "local" ? t("pd.whereLocalHint") : t("pd.whereTeamHint")}</p>
                  </div>
                </div>
              )}
              <div className="field">
                <label htmlFor="bp-count">{t("bp.count")}</label>
                <div>
                  <input
                    id="bp-count"
                    value={count}
                    autoFocus
                    inputMode="numeric"
                    style={{ width: 92 }}
                    onChange={(e) => setCount(e.target.value)}
                  />
                  {!inRange && count !== "" && <p className="error">{t("bp.countRange")}</p>}
                </div>
              </div>

              <div className="field">
                <label htmlFor="bp-pattern">{t("bp.names")}</label>
                <div>
                  <input
                    id="bp-pattern"
                    value={pattern}
                    spellCheck={false}
                    onChange={(e) => setPattern(e.target.value)}
                  />
                  <p className="hint">
                    {t("bp.namesHint")}{" "}
                    {inRange && (
                      <span className="mono">
                        {preview(1)} … {preview(n)}
                      </span>
                    )}
                  </p>
                </div>
              </div>

              {!cloning && (
                <>
                  <div className="field">
                    <label htmlFor="bp-proxy">{t("bp.proxy")}</label>
                    <div>
                      <Select
                        id="bp-proxy"
                        value={proxyId}
                        onChange={(e) => setProxyId(e.target.value)}
                        searchable
                        searchPlaceholder={t("px.searchSaved")}
                        emptySearchText={t("cmd.nothing")}
                      >
                        <option value="">{t("bp.noProxy")}</option>
                        {proxies.map((p) => (
                          <option key={p.id} value={p.id}>
                            {countryPrefix(p.last_country)}{p.name}{groupSuffix(p)} · {p.kind}://{p.host}:{p.port}
                          </option>
                        ))}
                      </Select>
                      <p className="hint">{t("bp.proxyHint")}</p>
                    </div>
                  </div>

                  <div className="field">
                    <label htmlFor="bp-tags">{t("bp.tags")}</label>
                    <div>
                      <input
                        id="bp-tags"
                        value={tags}
                        placeholder="etsy, batch-3"
                        onChange={(e) => setTags(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="field">
                    <label>{t("bp.extensions")}</label>
                    <div>
                      {extensions.length > 0 && (
                        <ul className="hint" style={{ paddingLeft: 0, listStyle: "none", margin: "0 0 var(--s-2)" }}>
                          {extensions.map((x) => (
                            <li key={extKey(x)} className="row" style={{ alignItems: "baseline" }}>
                              <span style={{ color: "var(--text)" }}>
                                {x.name}
                                {"version" in x && x.version ? <span className="muted"> {x.version}</span> : null}
                              </span>
                              <button
                                className="linky"
                                disabled={busy}
                                onClick={() => setExtensions(extensions.filter((y) => extKey(y) !== extKey(x)))}
                              >
                                {t("row.delete")}
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                      <div className="row">
                        <Select value={fromCatalogue} onChange={(e) => setFromCatalogue(e.target.value)} disabled={busy || extBusy}>
                          <option value="">{t("pe.choose")}</option>
                          {catalogue
                            .filter((c) => !extensions.some((x) => extKey(x) === c.id))
                            .map((c) => (
                              <option key={c.id} value={c.id}>{c.name}</option>
                            ))}
                        </Select>
                        <button
                          disabled={busy || extBusy || !fromCatalogue}
                          onClick={() => {
                            const c = catalogue.find((x) => x.id === fromCatalogue);
                            if (c) setExtensions([...extensions, { store_id: c.id, name: c.name }]);
                            setFromCatalogue("");
                          }}
                        >
                          {t("pe.add")}
                        </button>
                      </div>
                      <div className="row" style={{ marginTop: "var(--s-2)" }}>
                        <PackageButtons
                          disabled={busy || extBusy}
                          fileLabel={t("ext.addFile")}
                          folderLabel={t("ext.addFolder")}
                          onError={(e) => setError(packageError(t, say, e))}
                          onPicked={async (pkg, label) => {
                            setExtBusy(true);
                            setError(null);
                            setExtNote(null);
                            try {
                              const kept = await api.stashExtension(pkg);
                              const one: TemplateExtension = { stash: kept.stash, name: kept.name || label, version: kept.version };
                              setExtensions([...extensions.filter((x) => extKey(x) !== kept.stash), one]);
                              setExtNote(keyNote(t, kept.key_source, one.name, kept.stash) || null);
                            } catch (e) {
                              setError(packageError(t, say, e));
                            } finally {
                              setExtBusy(false);
                            }
                          }}
                        />
                      </div>
                      {extNote && <p className="hint">{extNote}</p>}
                      <p className="hint">{t("bp.extensionsHint")}</p>
                    </div>
                  </div>
                  {!more ? (
                    <div className="field">
                      <div />
                      <div>
                        <button className="linky" onClick={() => setMore(true)}>{t("bp.more")}</button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="field">
                        <label htmlFor="bp-status">{t("pd.status")}</label>
                        <div>
                          <SuggestInput
                            id="bp-status"
                            value={status}
                            placeholder={t("pd.statusPlaceholder")}
                            onChange={setStatus}
                            suggestions={SUGGESTED.map((x) => ({ value: x, label: t(`status.${x}`) }))}
                          />
                        </div>
                      </div>
                      <div className="field">
                        <label htmlFor="bp-urls">{t("bp.startUrls")}</label>
                        <div>
                          <textarea id="bp-urls" rows={2} value={startUrls} spellCheck={false} placeholder={"https://www.facebook.com/"} onChange={(e) => setStartUrls(e.target.value)} />
                        </div>
                      </div>
                      <div className="field">
                        <label htmlFor="bp-langs">{t("bp.languages")}</label>
                        <div>
                          <input id="bp-langs" value={languages} spellCheck={false} placeholder="de-DE, de, en" onChange={(e) => setLanguages(e.target.value)} />
                          <p className="hint">{t("bp.followExit")}</p>
                        </div>
                      </div>
                      <div className="field">
                        <label htmlFor="bp-tz">{t("bp.timezone")}</label>
                        <div>
                          <input id="bp-tz" value={timezone} spellCheck={false} placeholder="Europe/Berlin" onChange={(e) => setTimezone(e.target.value)} />
                        </div>
                      </div>
                      <div className="field">
                        <label htmlFor="bp-notes">{t("pd.notes")}</label>
                        <div>
                          <textarea id="bp-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
                        </div>
                      </div>
                    </>
                  )}
                  {/* Save these answers under a name, for next time. */}
                  <div className="field">
                    <div />
                    <div>
                      {!saving ? (
                        <button className="linky" onClick={() => setSaving(true)}>{t("bp.saveTemplate")}</button>
                      ) : (
                        <div className="row">
                          <input
                            value={templateName}
                            placeholder={t("bp.templateName")}
                            style={{ width: 220 }}
                            onChange={(e) => setTemplateName(e.target.value)}
                          />
                          <button
                            className="primary"
                            disabled={busy || !templateName.trim()}
                            onClick={async () => {
                              try {
                                await api.saveTemplate(current(templateName.trim()));
                                setTemplates(await api.templates());
                                setSaving(false);
                              } catch (e) {
                                setError(say(e));
                              }
                            }}
                          >
                            {t("set.listSave")}
                          </button>
                          <button className="ghost" onClick={() => setSaving(false)}>{t("ui.cancel")}</button>
                        </div>
                      )}
                    </div>
                  </div>
                </>
              )}

              {/* The device, said rather than chosen. Not a control, because
                  the useful answer is always "spread them", and the harmful
                  one — put two hundred accounts on one unusual machine — is
                  the one a dropdown would make easy. */}
              <p className="hint">
                {cloning ? t("bp.cloneKeeps") : t("bp.personas")}
              </p>
              <p className="hint">{t("bp.seeds")}</p>
              {missing && <p className="error">{missing}</p>}
            </>
          )}

          {batchId && <BatchResult activity={activity} batchId={batchId} />}
          {batchId && made && (
            <>
              {(made.extensions ?? []).map((r) => {
                const name = r.extension?.name || r.spec.name;
                const skipped = (r.skipped ?? []).map((x) => skipReason(t, x.reason));
                return (
                  <div key={extKey(r.spec)}>
                    {(r.installed?.length ?? 0) > 0 && (
                      <p className="hint">{t("exv.installed", { name, n: r.installed?.length ?? 0 })}</p>
                    )}
                    {(r.error || skipped.length > 0) && (
                      <p className="error">
                        {t("bp.extFailed", { name, why: r.error ? say(r.error) : [...new Set(skipped)].join("; ") })}
                      </p>
                    )}
                  </div>
                );
              })}
            </>
          )}

          {error && <p className="error">{error}</p>}
        </div>

        <div className="modalFoot">
          <div className="spacer" />
          {batchId ? (
            <button
              className="primary"
              onClick={() => {
                onDone();
                onClose();
              }}
            >
              {t("ui.done")}
            </button>
          ) : (
            <>
              <button onClick={onClose}>{t("ui.cancel")}</button>
              <button
                className="primary"
                disabled={busy || !valid}
                onClick={async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    await start();
                  } catch (e) {
                    setError(say(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {busy
                  ? t("bp.working")
                  : cloning
                    ? t("bp.cloneGo", { n })
                    : t("bp.go", { n })}
              </button>
            </>
          )}
        </div>
      </div>
    </Scrim>
  );
}
