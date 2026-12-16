// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useLayoutEffect, useRef, useState } from "react";
import { api, type LocalProxy, type MirrorStatus, type Profile, type Project } from "../../api";
import { useI18n } from "../../i18n";
import { countryPrefix } from "../../flag";
import { groupSuffix } from "../../proxyGroups";
import { reasonText, type BatchPlan } from "../../profileActions";
import { Select } from "../Select";
import { Icon } from "../Icon";
import { Popover } from "./Popover";

type Ask = (req: { title: string; detail?: string; confirmLabel: string; danger?: boolean }) => Promise<string | null>;

export interface BulkBarProps {
  chosen: Profile[];
  batch: BatchPlan;
  busy: boolean;
  setBusy: (b: boolean) => void;
  local: boolean;
  projects: Project[];
  profiles: Profile[];
  proxyList: LocalProxy[] | null;
  mirror: MirrorStatus | null;
  setMirror: (m: MirrorStatus | null) => void;
  setMirrorNote: (n: string | null) => void;
  ask: Ask;
  setError: (e: string | null) => void;
  notify: (text: string) => void;
  clear: () => void;
  /** 改动后重新加载项目与列表。 */
  reload: () => Promise<void>;
  refreshProfiles: () => Promise<unknown>;
  openMany: (rows: Profile[]) => Promise<void>;
  closeMany: (rows: Profile[]) => Promise<void>;
  onShare: (rows: Profile[]) => void;
  onWarm: (rows: Profile[]) => void;
  onClone: (p: Profile) => void;
  onCookies: (p: Profile) => void;
  onAutomation: (rows: Profile[]) => void;
}

/** 选择模式下标题行中间的批量工具（docs/27a：勾选后只替换标题行中间）。
 *
 *  常驻「已选 N」「打开 n」「关闭 n」「更多操作 ▾」「清除选择」；其余动作——移动、授权、
 *  代理、养号、同步、复制、Cookie、自动化、删除——收进「更多操作」浮层，保持原有逻辑。
 *  宽度不足时整体折叠为「处理 N 个 ▾」，打开 / 关闭也进入浮层。容器高度固定，
 *  出现与消失都不改变表格位置。 */
export function BulkBar(props: BulkBarProps) {
  const { t, say } = useI18n();
  const { chosen, batch, busy, setBusy } = props;
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  // 折叠判定：内联版本溢出时折叠；宽度比折叠时多出 40 px 再尝试展开，避免来回抖动。
  const [collapsedAt, setCollapsedAt] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = rowRef.current?.parentElement;
    if (!el) {
      return;
    }
    const check = () => {
      const width = el.clientWidth;
      if (collapsedAt === null) {
        if (rowRef.current && rowRef.current.scrollWidth > width + 1) {
          setCollapsedAt(width);
        }
      } else if (width > collapsedAt + 40) {
        setCollapsedAt(null);
      }
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [collapsedAt, batch.open.length, batch.close.length, chosen.length]);
  const collapsed = collapsedAt !== null;

  const runBatch = async (run: () => Promise<void>) => {
    setBusy(true);
    try {
      await run();
    } finally {
      setBusy(false);
    }
  };

  const skippedTitle = batch.skipped
    .map(({ profile, state }) => `${profile.name}: ${reasonText(t, profile, state) ?? t(state.pending === "stop" ? "row.closing" : "row.opening")}`)
    .join("\n");

  const openClose = (
    <>
      {batch.open.length > 0 && (
        <button type="button" disabled={busy} onClick={() => void runBatch(() => props.openMany(batch.open))}>
          {t("bar.openSelected", { n: batch.open.length })}
        </button>
      )}
      {batch.close.length > 0 && (
        <button type="button" disabled={busy} onClick={() => void runBatch(() => props.closeMany(batch.close))}>
          {t("bar.closeSelected", { n: batch.close.length })}
        </button>
      )}
    </>
  );

  return (
    <div className="bulk" ref={rowRef} role="group" aria-label={t("bar.selected", { n: chosen.length })}>
      <span className="bulkCount" aria-live="polite">{t("bar.selected", { n: chosen.length })}</span>
      {!collapsed && openClose}
      <button
        ref={moreRef}
        type="button"
        className={collapsed ? undefined : "ghost"}
        aria-haspopup="dialog"
        aria-expanded={moreOpen}
        onClick={() => setMoreOpen((o) => !o)}
      >
        <span>{collapsed ? t("ws.actOn", { n: chosen.length }) : t("ws.more")}</span>
        <Icon name="chevronDown" size={14} />
      </button>
      {/* 提交前列出跳过项及原因：他人持锁、缺权限、需要修复、正在处理。 */}
      {batch.skipped.length > 0 && !collapsed && (
        <span className="muted small bulkSkipped" title={skippedTitle}>
          {t("bar.skipped", { n: batch.skipped.length })}
        </span>
      )}
      <button type="button" className="ghost" onClick={props.clear}>
        {t("bar.clearSelection")}
      </button>
      <Popover anchor={moreRef} open={moreOpen} onClose={() => setMoreOpen(false)} role="dialog" label={t("ws.more")} className="bulkMore">
        <BulkMore {...props} collapsed={collapsed} openClose={openClose} skippedTitle={skippedTitle} close={() => setMoreOpen(false)} say={say} />
      </Popover>
    </div>
  );
}

/** 「更多操作」浮层里的动作，逻辑与原批量栏一致（docs/27 R1 的判定与执行器不变）。 */
function BulkMore(
  props: BulkBarProps & {
    collapsed: boolean;
    openClose: React.ReactNode;
    skippedTitle: string;
    close: () => void;
    say: (e: unknown) => string;
  },
) {
  const { t } = useI18n();
  const { chosen, batch, busy, setBusy, local, projects, profiles, proxyList, ask, setError, say } = props;
  const done = async (work: () => Promise<void>) => {
    props.close();
    await work();
  };

  // Where the selection lives, both sides in one list. A folder on the same
  // side is a move, as before. A team project for profiles from this machine
  // is how the team gets them; the other way is the same move backwards.
  const moveSelect = (() => {
    const side = chosen.every((p) => p.origin === "local") ? "local" : chosen.every((p) => p.origin === "team") ? "team" : null;
    const here = projects.filter((p) => p.origin === "local");
    const team = projects.filter((p) => p.origin === "team");
    if (here.length + team.length === 0) {
      return null;
    }
    const sendToTeam = async (target: string) => {
      const project = projects.find((p) => p.id === target)?.name ?? "";
      const go = await ask({
        title: t("bar.moveTo"),
        detail: t("up.moveConfirm", { n: String(chosen.length), project }),
        confirmLabel: t("up.moveGo"),
      });
      if (go === null) {
        return;
      }
      setBusy(true);
      setError(null);
      let moved = 0;
      let proxyMoved = false;
      try {
        for (const p of chosen) {
          const r = await api.uploadProfile(p.id, target);
          proxyMoved = proxyMoved || r.proxy_moved;
          // Only once it is on the server: a failed send leaves the profile where it was.
          await api.deleteProfile(p.id, "local");
          moved += 1;
        }
      } catch (e) {
        setError(say(e));
      } finally {
        props.clear();
        await props.reload();
        setBusy(false);
      }
      if (moved > 0) {
        props.notify(t("up.moved", { n: moved, project }) + (proxyMoved ? " " + t("up.proxyMoved") : ""));
      }
    };
    // Values of the "here" options for a team selection, kept apart from
    // project ids by a prefix no id can start with.
    const HERE = "\u0001here:";
    const takeHere = async (target: string | null) => {
      const go = await ask({
        title: t("bar.moveTo"),
        detail: t("up.takeConfirm", { n: String(chosen.length) }),
        confirmLabel: t("up.takeGo"),
      });
      if (go === null) {
        return;
      }
      setBusy(true);
      setError(null);
      let moved = 0;
      let stayed = 0;
      try {
        for (const p of chosen) {
          const r = await api.takeProfile(p.id, target);
          moved += 1;
          if (!r.left_team) {
            stayed += 1;
          }
        }
      } catch (e) {
        setError(say(e));
      } finally {
        props.clear();
        await props.reload();
        setBusy(false);
      }
      if (moved > 0) {
        props.notify(t("up.taken", { n: moved }) + (stayed > 0 ? " " + t("up.takenStayed", { n: stayed }) : ""));
      }
    };
    return (
      <Select
        value=""
        disabled={busy || side === null}
        title={side === null ? t("bar.moveMixed") : undefined}
        onChange={async (e) => {
          const to = e.target.value;
          if (to === "") {
            return;
          }
          props.close();
          if (side === "local" && team.some((p) => p.id === to)) {
            await sendToTeam(to);
            return;
          }
          if (side === "team" && to.startsWith(HERE)) {
            await takeHere(to === HERE ? null : to.slice(HERE.length));
            return;
          }
          setBusy(true);
          try {
            // "\u0000none" rather than "" for out-of-every-folder: an empty
            // value is the placeholder.
            await api.moveProfiles(
              chosen.map((p) => p.id),
              to === "\u0000none" ? null : to,
              chosen[0].origin,
            );
            props.clear();
            await props.reload();
          } catch (err) {
            setError(say(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <option value="">{t("bar.moveTo")}</option>
        {side === "local" && (
          <optgroup label={t("app.projectsHere")}>
            {here.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
            {/* Out of every folder is a local idea: on a server a profile
                always belongs to a project. */}
            <option value={"\u0000none"}>{t("bar.moveOut")}</option>
          </optgroup>
        )}
        {side === "team" && (
          <optgroup label={t("app.projectsHere")}>
            {here.map((p) => (
              <option key={p.id} value={HERE + p.id}>
                {p.name}
              </option>
            ))}
            <option value={HERE}>{t("bar.moveHereNone")}</option>
          </optgroup>
        )}
        {team.length > 0 && (
          <optgroup label={t("app.projectsTeam")}>
            {team.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </optgroup>
        )}
      </Select>
    );
  })();

  // Proxy for the whole selection (5.7). Offered when every chosen row is on
  // the side the proxy list describes. "Each its own" hands out proxies nobody
  // uses yet, one per profile.
  const proxySelect = (() => {
    const side = local ? "local" : "team";
    if (!proxyList || proxyList.length === 0 || !chosen.every((p) => p.origin === side)) {
      return null;
    }
    const used = new Set(profiles.map((p) => p.proxy?.id).filter(Boolean));
    const free = proxyList.filter((x) => !used.has(x.id));
    const assign = async (pairs: [Profile, string | null][]) => {
      setBusy(true);
      setError(null);
      let failed = 0;
      for (const [p, id] of pairs) {
        try {
          // The agent takes the id and refuses a partial proxy object; the
          // server path reads `proxy.id`. Each side gets the shape it reads.
          await api.saveProfile(local ? { ...p, proxy_id: id ?? "", proxy: null } : { ...p, proxy: id ? { id } : null }, p.origin);
        } catch {
          failed++;
        }
      }
      props.clear();
      await props.refreshProfiles();
      setBusy(false);
      props.notify(failed > 0 ? t("bar.proxySetFailed", { n: pairs.length - failed, f: failed }) : t("bar.proxySet", { n: pairs.length }));
    };
    return (
      <Select
        value=""
        disabled={busy}
        onChange={(e) => {
          const v = e.target.value;
          if (v === "") {
            return;
          }
          props.close();
          if (v === "\u0000each") {
            void assign(chosen.map((p, i) => [p, free[i].id] as [Profile, string]));
          } else if (v === "\u0000none") {
            void assign(chosen.map((p) => [p, null] as [Profile, null]));
          } else {
            void assign(chosen.map((p) => [p, v] as [Profile, string]));
          }
        }}
      >
        <option value="">{t("bar.proxyTo")}</option>
        <option value={"\u0000each"} disabled={free.length < chosen.length}>
          {t("bar.proxyEach", { n: free.length })}
        </option>
        {proxyList.map((x) => (
          <option key={x.id} value={x.id}>
            {countryPrefix(x.last_country)}
            {x.name}
            {/* 不同订阅的同名节点带分组名区分 */}
            {groupSuffix(x)}
            {x.last_country ? "" : ` · ${x.host}`}
            {used.has(x.id) ? ` · ${t("px.usedByN", { n: profiles.filter((p) => p.proxy?.id === x.id).length })}` : ""}
          </option>
        ))}
        {/* A team profile must have a proxy: the server refuses one without. */}
        {local && <option value={"\u0000none"}>{t("bar.proxyNone")}</option>}
      </Select>
    );
  })();

  return (
    <div className="bulkMoreBody">
      {props.collapsed && (
        <div className="bulkMoreRow">
          {props.openClose}
          {batch.skipped.length > 0 && (
            <span className="muted small" title={props.skippedTitle}>
              {t("bar.skipped", { n: batch.skipped.length })}
            </span>
          )}
        </div>
      )}
      <button type="button" className="ghost" title={t("ws.runAutomation")} onClick={() => void done(async () => props.onAutomation(chosen))}>
        <Icon name="play" size={14} />
        <span>
          {t("nav.automations")} ({chosen.length})
        </span>
      </button>
      {/* To one person, by address -- not the same thing as the team. */}
      {!local && (
        <button type="button" className="ghost" disabled={busy} title={t("bar.shareWhy")} onClick={() => void done(async () => props.onShare(chosen))}>
          <Icon name="lock" size={14} />
          <span>{t("row.share")}</span>
        </button>
      )}
      {/* A team profile is warmed the way it is opened: under its lock. */}
      {chosen.every((p) => p.permissions.includes("launch")) && (
        <button type="button" className="ghost" disabled={busy} title={t("warm.why")} onClick={() => void done(async () => props.onWarm(chosen))}>
          <Icon name="sparkle" size={14} />
          <span>{t("warm.button", { n: chosen.length })}</span>
        </button>
      )}
      {chosen.length >= 2 && local && (
        <button
          type="button"
          className="ghost"
          disabled={busy}
          title={t("mir.hint")}
          onClick={() =>
            void done(async () => {
              props.setMirrorNote(null);
              try {
                const r = await api.mirrorStart(
                  chosen.map((p) => p.id),
                  props.mirror?.typing ?? true,
                );
                props.setMirror(r.status.active ? r.status : null);
                if (r.refused.length > 0) {
                  props.setMirrorNote(
                    r.refused
                      .map((x) => {
                        const name = profiles.find((p) => p.id === x.id)?.name ?? x.id;
                        return x.reason === "open_without_cdp" ? t("mir.refusedOpen", { name }) : `${name}: ${say({ code: x.code, message: x.reason })}`;
                      })
                      .join(" "),
                  );
                }
                await props.refreshProfiles();
              } catch (e) {
                props.setMirrorNote(say(e));
              }
            })
          }
        >
          <Icon name="copy" size={14} />
          <span>{t("mir.start", { n: chosen.length })}</span>
        </button>
      )}
      {/* One profile, not many: copying acts on a single source and cookies
          belong to a single jar. */}
      {chosen.length === 1 && (
        <>
          <button type="button" className="ghost" disabled={busy} onClick={() => void done(async () => props.onClone(chosen[0]))}>
            <Icon name="copy" size={14} />
            <span>{t("bar.cloneOne")}</span>
          </button>
          <button type="button" className="ghost" disabled={busy} onClick={() => void done(async () => props.onCookies(chosen[0]))}>
            <Icon name="cookie" size={14} />
            <span>{t("bar.cookiesOne")}</span>
          </button>
        </>
      )}
      {moveSelect && <div className="bulkMoreField">{moveSelect}</div>}
      {proxySelect && <div className="bulkMoreField">{proxySelect}</div>}
      <button
        type="button"
        className="danger bulkDelete"
        title={batch.close.length > 0 ? t("row.closeFirst") : undefined}
        disabled={busy || batch.close.length > 0}
        onClick={() =>
          void done(async () => {
            const go = await ask({
              title: t("bar.deleteSelected", { n: chosen.length }),
              detail: t("bar.confirmDeleteMany", { n: chosen.length }),
              confirmLabel: t("ui.delete"),
              danger: true,
            });
            if (go === null) {
              return;
            }
            setBusy(true);
            // 失败时也要解除 busy，否则整个列表停在禁用状态。
            try {
              for (const p of chosen) {
                await api.deleteProfile(p.id, p.origin);
              }
              props.clear();
            } catch (e) {
              setError(say(e));
            } finally {
              await props.reload();
              setBusy(false);
            }
          })
        }
      >
        <Icon name="trash" size={14} />
        <span>{t("bar.deleteSelected", { n: chosen.length })}</span>
      </button>
    </div>
  );
}
