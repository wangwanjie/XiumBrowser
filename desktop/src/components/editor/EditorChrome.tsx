// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useRef } from "react";
import { useI18n, type Key } from "../../i18n";
import { SECTIONS, type Blocker, type Change, type SectionId } from "../../editor/form";
import type { AppliedItem } from "../../editor/saveFlow";
import { Scrim } from "../Scrim";

export const SECTION_LABEL: Record<SectionId, Key> = {
  general: "pd.tabGeneral",
  network: "pd.tabProxy",
  device: "pd.tabDevice",
  machine: "pd.tabMachine",
  logins: "pd.tabLogins",
  extensions: "pd.tabExtensions",
  advanced: "pd.tabAdvanced",
};

/** 账号与扩展各自即时生效（docs/27a §3「账号与扩展」）。 */
const INSTANT: ReadonlySet<SectionId> = new Set(["logins", "extensions"]);

type Counts = Record<SectionId, { changed: number; blocked: number }>;

/** 分区导航：宽度足够时竖排（152），<780 时换成分区选择框。 */
export function SectionNav({
  current,
  counts,
  narrow,
  onPick,
}: {
  current: SectionId;
  counts: Counts;
  narrow: boolean;
  onPick: (s: SectionId) => void;
}) {
  const { t } = useI18n();
  const label = (s: SectionId) => {
    const c = counts[s];
    const extra = [c.blocked > 0 ? t("pe5.navBlocked", { n: c.blocked }) : "", c.changed > 0 ? t("pe5.navChanged", { n: c.changed }) : ""].filter(Boolean).join(" · ");
    return extra ? `${t(SECTION_LABEL[s])} (${extra})` : t(SECTION_LABEL[s]);
  };
  if (narrow) {
    return (
      <div className="editorNavSelect">
        <select aria-label={t("pe5.section")} value={current} onChange={(e) => onPick(e.target.value as SectionId)}>
          {SECTIONS.map((s) => (
            <option key={s} value={s}>
              {s === "machine" ? "— " : ""}
              {label(s)}
            </option>
          ))}
        </select>
      </div>
    );
  }
  return (
    <nav className="editorNav" aria-label={t("pe5.section")}>
      {SECTIONS.map((s) => {
        const c = counts[s];
        return (
          <button
            key={s}
            type="button"
            className={`editorNavItem${s === "machine" ? " sub" : ""}`}
            aria-current={s === current ? "page" : undefined}
            data-section={s}
            onClick={() => onPick(s)}
          >
            <span className="ellipsis">{t(SECTION_LABEL[s])}</span>
            {c.blocked > 0 ? (
              <span className="navBadge warn" title={t("pe5.navBlocked", { n: c.blocked })}>
                {c.blocked}
              </span>
            ) : c.changed > 0 ? (
              <span className="navDot" title={t("pe5.navChanged", { n: c.changed })} aria-label={t("pe5.navChanged", { n: c.changed })} />
            ) : null}
            {INSTANT.has(s) && <span className="navInstant">{t("pe5.instant")}</span>}
          </button>
        );
      })}
    </nav>
  );
}

const APPLIED_LABEL: Record<AppliedItem["kind"], Key> = {
  proxy: "pe5.appliedProxy",
  login: "pe5.appliedLogin",
  loginRemoved: "pe5.appliedLoginRemoved",
  extension: "pe5.appliedExt",
  extensionRemoved: "pe5.appliedExtRemoved",
  seed: "pe5.appliedSeed",
};

/** 已生效项清单：取消外层也不会撤销。 */
export function AppliedList({ items }: { items: AppliedItem[] }) {
  const { t } = useI18n();
  return (
    <ul className="appliedList">
      {items.map((x, i) => (
        <li key={`${x.kind}-${x.label}-${i}`} data-applied={x.kind}>
          {t(APPLIED_LABEL[x.kind], { name: x.label })}
        </li>
      ))}
    </ul>
  );
}

/** 变更摘要（宽屏常驻 248，较窄时收进「查看变更」）：本次更改、需处理、已生效。 */
export function ChangeSummary({
  changes,
  blockers,
  applied,
  onLocate,
  onDiscardProxy,
}: {
  changes: Change[];
  blockers: Blocker[];
  applied: AppliedItem[];
  onLocate: (section: SectionId, field: string) => void;
  onDiscardProxy: () => void;
}) {
  const { t } = useI18n();
  const bySection = SECTIONS.map((s) => ({ s, list: changes.filter((c) => c.section === s) })).filter((g) => g.list.length > 0);
  return (
    <div className="changeSummary" data-changes={changes.length} data-blockers={blockers.length}>
      {blockers.length > 0 && (
        <section className="sumBlock" aria-label={t("pe5.attention", { n: blockers.length })}>
          <h3 className="warnText">{t("pe5.attention", { n: blockers.length })}</h3>
          <ul className="blockerList">
            {blockers.map((b) => (
              <li key={b.id} data-blocker={b.id}>
                <span>{t(b.key as Key)}</span>
                <span className="row">
                  <button type="button" className="linky" onClick={() => onLocate(b.section, b.field)}>
                    {t("pe5.locate")}
                  </button>
                  {b.fix === "discardProxy" && (
                    <button type="button" className="linky" onClick={onDiscardProxy}>
                      {t("pe5.discardProxy")}
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="sumBlock">
        <h3>{t("pe5.changes")}</h3>
        {bySection.length === 0 ? (
          <p className="muted small">{t("pe5.noChanges")}</p>
        ) : (
          <ul className="changeList">
            {bySection.map((g) => (
              <li key={g.s}>
                <span className="muted">{t(SECTION_LABEL[g.s])}</span>{" "}
                {g.list.map((c, i) => (
                  <span key={c.field + i}>
                    <button type="button" className="linky" onClick={() => onLocate(c.section, c.field)}>
                      {t(c.label as Key)}
                    </button>
                  </span>
                ))}
              </li>
            ))}
          </ul>
        )}
      </section>
      {applied.length > 0 && (
        <section className="sumBlock">
          <h3>{t("pe5.applied")}</h3>
          <AppliedList items={applied} />
          <p className="hint">{t("pe5.appliedHint")}</p>
        </section>
      )}
    </div>
  );
}

/** 离开保护（docs/27a §3）：有改动时「继续编辑 / 放弃未保存更改 / 保存」，焦点在继续编辑；
 *  有已生效项时逐项列出——它们不会因取消而撤销。 */
export function LeavePrompt({
  dirty,
  changes,
  applied,
  canSave,
  onStay,
  onDiscard,
  onSave,
}: {
  dirty: boolean;
  changes: number;
  applied: AppliedItem[];
  canSave: boolean;
  onStay: () => void;
  onDiscard: () => void;
  onSave: () => void;
}) {
  const { t } = useI18n();
  const stay = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    stay.current?.focus();
  }, []);
  return (
    <Scrim className="scrim leaveScrim" onMouseDown={(e) => e.target === e.currentTarget && onStay()}>
      <div className="leavePrompt" role="alertdialog" aria-modal="true" aria-labelledby="leave-title" data-leave-prompt>
        <h3 id="leave-title">{dirty ? t("pe5.leaveDirty", { n: changes }) : t("pe5.leaveApplied")}</h3>
        {dirty && <p className="small muted">{t("pe5.leaveDirtyHint")}</p>}
        {applied.length > 0 && (
          <>
            <p className="small">{t("pe5.leaveAppliedHint")}</p>
            <AppliedList items={applied} />
          </>
        )}
        <div className="row leaveActions">
          <button ref={stay} type="button" data-act="stay" onClick={onStay}>
            {t("pe5.keepEditing")}
          </button>
          <div className="spacer" />
          <button type="button" className={dirty ? "ghost danger" : "ghost"} data-act="discard" onClick={onDiscard}>
            {dirty ? t("pe5.discard") : t("ui.close")}
          </button>
          {dirty && (
            <button type="button" className="primary" data-act="save" disabled={!canSave} onClick={onSave}>
              {t("ui.save")}
            </button>
          )}
        </div>
      </div>
    </Scrim>
  );
}
