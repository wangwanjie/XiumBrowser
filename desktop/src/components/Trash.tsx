// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type Profile } from "../api";
import { useI18n } from "../i18n";
import { useAsk } from "./Ask";
import { withStepUp } from "../stepUp";
import { useWhenStyle, when } from "../when";
import { emptyPlan, trashView, type EmptyScope, type Side, type TrashView } from "../workspace/trash";

/** Deleted profiles, and the two things you can do with one.
 *
 *  Deleting hides rather than destroys because a profile holds a warmed
 *  account, and the cost of losing one to a stray click is not symmetric with
 *  the cost of keeping a row nobody wanted. Emptying is the destructive
 *  operation, so it is the one that names what goes: the browser data too.
 *
 *  R7（docs/27 A19）：两侧分开读取（trash_by_source）。一侧没读到时照常显示另一侧并说明；
 *  只要有一侧未知就暂停「清空全部」，单侧清空只在该侧读到时可用。行上写出来源与原项目，
 *  恢复、清除按来源走各自接口；团队一侧的权限与二次验证仍由服务器裁决。 */
export function Trash({ onChanged }: { onChanged: () => void }) {
  const { t, say, resolved } = useI18n();
  const [whenStyle] = useWhenStyle();
  const [view, setView] = useState<TrashView<Profile> | null>(null);
  const [busy, setBusy] = useState(false);
  // 整体读取失败（命令本身出错）时的原因；分侧失败在 view 里。
  const [error, setError] = useState<string | null>(null);
  // What emptying the trash could not remove. Not `error`, which replaces
  // the whole list: the rows that stayed are the ones the person needs to see.
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | Side>("all");
  const { ask, dialog } = useAsk();

  const load = useCallback(async () => {
    // An empty trash and an unreachable one look identical unless the failure
    // is shown. This one hid a deserialisation error for a whole release.
    try {
      setView(trashView(await api.trashBySource()));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = useMemo(() => (view ? view.rows.filter((p) => filter === "all" || p.origin === filter) : []), [view, filter]);

  if (error) {
    return (
      <div className="notice warnBar" role="status">
        {error}
        <button className="ghost" onClick={() => void load()}>
          {t("trash.retry")}
        </button>
      </div>
    );
  }
  if (!view) {
    return null;
  }

  const sideName = (s: string) => (s === "team" ? t("ws.sourceTeam") : t("ws.sourceLocal"));

  /** 清空一个范围：先确认（写明来源与数量；团队项需要删除权限且可能要求验证码），
   *  再逐项清除；单项失败不阻塞其余，留在列表里并计数。 */
  const purgeScope = async (scope: EmptyScope) => {
    const plan = emptyPlan(view, scope);
    if (!plan.allowed) {
      return;
    }
    const teamRows = plan.rows.filter((p) => p.origin === "team").length;
    const go = await ask({
      title: scope === "all" ? t("trash.purgeAll") : scope === "local" ? t("trash.emptyLocal", { n: plan.rows.length }) : t("trash.emptyTeam", { n: plan.rows.length }),
      detail: [
        scope === "all" ? t("trash.confirmPurgeAll", { n: plan.rows.length }) : t("trash.confirmEmptySide", { n: plan.rows.length, side: sideName(scope) }),
        teamRows > 0 ? t("trash.teamNeedsRight") : "",
      ]
        .filter(Boolean)
        .join("\n"),
      confirmLabel: t("ui.deleteForGood"),
      danger: true,
    });
    if (go === null) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    let failed = 0;
    let firstError: unknown = null;
    try {
      // Each row still goes through the same purge as its own button, so a team
      // profile this account may not delete is refused by the server and the
      // rest are not held up by it. The server asks for a code before the first
      // purge at most (docs/16 5.32), so the rest go straight through.
      for (const p of plan.rows) {
        try {
          // `true` rather than the purge's own answer, so that null can only
          // mean the code was not given -- then stop rather than ask again
          // for every row.
          const done = await withStepUp(ask, t, async () => {
            await api.purgeProfile(p.id, p.origin);
            return true;
          });
          if (done === null) break;
        } catch (e) {
          failed += 1;
          firstError ??= e;
        }
      }
    } finally {
      await load();
      onChanged();
      setBusy(false);
    }
    if (failed > 0) {
      setNotice(t("trash.purgeAllFailed", { n: failed, reason: say(firstError) }));
    }
  };

  const restore = async (p: Profile) => {
    setBusy(true);
    setNotice(null);
    // 失败时也要解除 busy；成功后写明恢复到哪一侧、哪个项目。
    try {
      await api.restoreProfile(p.id, p.origin);
      setNotice(t("trash.restored", { name: p.name, side: sideName(p.origin), project: p.project_name || t("scope.noProject") }));
      await load();
      onChanged();
    } catch (e) {
      setNotice(t("trash.restoreFailed", { name: p.name, why: say(e) }));
    } finally {
      setBusy(false);
    }
  };

  const sideNotice = (side: Side) => {
    const s = view[side];
    if (s.state !== "failed") {
      return null;
    }
    return (
      <div className="notice warnBar" role="status" data-trash-side={side}>
        {/* 去掉原因末尾的句号，避免与句子自己的句号叠在一起。 */}
        {t(side === "local" ? "trash.localFailed" : "trash.teamFailed", { error: (s.error ?? "").replace(/[.。]\s*$/, "") })}
        <button className="ghost" disabled={busy} onClick={() => void load()}>
          {t("trash.retry")}
        </button>
      </div>
    );
  };

  const all = emptyPlan(view, "all");
  const localPlan = emptyPlan(view, "local");
  const teamPlan = emptyPlan(view, "team");
  const teamSide = view.team.state !== "unchecked";

  return (
    <>
      {dialog}
      {/* 部分加载：哪一侧没读到、显示的是哪一侧；两侧都没读到时只有这两条说明。 */}
      {sideNotice("local")}
      {sideNotice("team")}
      {!view.complete && !view.nothing && view.local.state !== "failed" && view.team.state !== "failed" && (
        <div className="notice" role="status">{t("trash.legacy")}</div>
      )}
      {notice && (
        <div className="notice warnBar" role="status" style={{ marginBottom: "var(--s-3)" }}>
          {notice}
        </div>
      )}
      {view.nothing ? null : view.rows.length === 0 ? (
        <div className="tableWrap">
          <p className="empty pad">{t("trash.empty")}</p>
        </div>
      ) : (
        <>
          <div className="trashHead">
            <p className="hint" style={{ margin: 0 }}>
              {t("trash.hint")}
            </p>
            {teamSide && (
              <div className="segmented" role="group" aria-label={t("trash.colSource")}>
                <button aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
                  {t("trash.filterAll", { n: view.rows.length })}
                </button>
                <button aria-pressed={filter === "local"} onClick={() => setFilter("local")}>
                  {t("trash.filterLocal", { n: view.local.count })}
                </button>
                <button aria-pressed={filter === "team"} onClick={() => setFilter("team")}>
                  {t("trash.filterTeam", { n: view.team.count })}
                </button>
              </div>
            )}
          </div>
          <div className="tableWrap">
            <table className="grid">
              <thead>
                <tr>
                  <th>{t("col.name")}</th>
                  <th>{t("trash.colSource")}</th>
                  <th>{t("trash.colProject")}</th>
                  <th>{t("trash.deletedAt")}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={`${p.origin}:${p.id}`} data-trash-row={`${p.origin}:${p.id}`}>
                    <td>
                      <div className="name">{p.name}</div>
                      {p.tags.length > 0 && (
                        <div className="tags">{p.tags.map((x) => <span key={x}>{x}</span>)}</div>
                      )}
                    </td>
                    <td className="muted">{sideName(p.origin)}</td>
                    <td className="muted">{p.project_name || t("scope.noProject")}</td>
                    <td className="muted small">
                      {p.last_opened_at && (() => {
                        const w = when(p.last_opened_at, whenStyle, resolved);
                        return <span title={w.title}>{w.text}</span>;
                      })()}
                    </td>
                    <td className="actions">
                      <div>
                        <button disabled={busy} onClick={() => void restore(p)}>
                          {t("trash.restore")}
                        </button>
                        <button
                          className="danger"
                          disabled={busy}
                          onClick={async () => {
                            const go = await ask({
                              title: t("trash.purge"),
                              detail: t("trash.confirmPurge", { name: p.name }),
                              confirmLabel: t("ui.deleteForGood"),
                              danger: true,
                            });
                            if (go === null) return;
                            setBusy(true);
                            setNotice(null);
                            try {
                              // The server may ask for a code first (docs/16 5.32).
                              const done = await withStepUp(ask, t, () => api.purgeProfile(p.id, p.origin));
                              if (done !== null) {
                                await load();
                                onChanged();
                              }
                            } catch (e) {
                              setNotice(say(e));
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          {t("trash.purge")}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {/* 危险区：清空全部只在两侧都读到时可用；单侧清空只清读到的那一侧。 */}
          <div className="dangerZone" data-trash-danger>
            <h3>{t("trash.dangerZone")}</h3>
            {!view.complete && <p className="hint small">{t("trash.emptyPaused")}</p>}
            <div className="row">
              <button className="danger" disabled={busy || !all.allowed} onClick={() => void purgeScope("all")}>
                {t("trash.purgeAll")}
              </button>
              {teamSide && (
                <>
                  <button className="ghost danger" disabled={busy || !localPlan.allowed} onClick={() => void purgeScope("local")}>
                    {t("trash.emptyLocal", { n: view.local.count })}
                  </button>
                  <button className="ghost danger" disabled={busy || !teamPlan.allowed} onClick={() => void purgeScope("team")}>
                    {t("trash.emptyTeam", { n: view.team.count })}
                  </button>
                </>
              )}
            </div>
          </div>
        </>
      )}
    </>
  );
}
