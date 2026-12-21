// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useRef, useState } from "react";
import type { Profile, Project } from "../api";
import { useI18n } from "../i18n";
import { editorLayout, initialMode, SECTION_OF_TAB, sectionCounts, type LegacyTab, type SectionId } from "../editor/form";
import { appliedOnCancel } from "../editor/saveFlow";
import { useElementSize } from "../hooks/useElementSize";
import { useProfileForm } from "../hooks/useProfileForm";
import { useProfileSave } from "../hooks/useProfileSave";
import { Logins } from "./Logins";
import { ProfileExtensions } from "./ProfileExtensions";
import { Icon } from "./Icon";
import { ChangeSummary, LeavePrompt, SECTION_LABEL, SectionNav } from "./editor/EditorChrome";
import { DeviceSection, DeviceSummary } from "./editor/DeviceSection";
import { FingerprintOverview } from "./editor/FingerprintOverview";
import { GeneralSection, NameField, PlaceFields } from "./editor/GeneralSection";
import { AdvancedSection, MachineSection } from "./editor/MachineSection";
import { NetworkSection } from "./editor/NetworkSection";
import { Scrim } from "./Scrim";

export type Tab = LegacyTab;
// CsvImport 等仍从这里取本机系统判断。
export { hostOs } from "../editor/device";

/** 快速模式里能直接定位到的字段；其余字段的「定位」会先展开完整配置。 */
const QUICK_FIELDS = new Set(["p-where", "p-project", "p-name", "p-proxy-mode", "p-proxy", "px-host", "p-noproxy", "p-machine"]);

/** 新建与编辑环境（docs/27 R5 A12、A13，docs/27a §3）。
 *
 *  同一份草稿有两种呈现：
 *  - 快速模式（新建默认）：保存位置、名称、网络、设备摘要，一屏选好就能「创建环境」；
 *    「完整配置」在同一份草稿上展开全部分区，已输入的内容不丢。
 *  - 完整模式（编辑默认）：152 分区导航 · 弹性表单 · 248 变更摘要；宽度 <960 时摘要收进
 *    「查看变更」，<780 时导航换成分区选择框。底部保存栏常驻，阻断项可一键定位。
 *
 *  保存边界：内联代理先存，存好即记下 ID；环境保存失败后重试复用该代理；结果未知先核对；
 *  同步闩防重复提交。账号、扩展、重新生成指纹即时生效，取消外层时逐项列出。 */
export function ProfileDialog({
  projectId,
  teamProjects,
  editing,
  origin,
  canChoose,
  initialTab,
  onClose,
  onSaved,
}: {
  /** Null when Profiles is unfiltered: a new local profile then belongs to no project. */
  projectId: string | null;
  /** The server's projects this person can see, offered when a new team profile is made with none open. */
  teamProjects: Project[];
  editing: Profile | null;
  /** Where a NEW profile is made: the open project's world, or the shell's when no project is open. */
  origin: "local" | "team";
  /** No project open and a server connected: either world is a fair answer. */
  canChoose: boolean;
  /** Where to open: "Proxy" when the launch was refused for having none. */
  initialTab?: Tab;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useI18n();
  const ed = useProfileForm({ projectId, teamProjects, editing, origin, canChoose });
  // 名称留空时保存的默认名（随界面语言）。
  const fallbackName = t("pe5.defaultName");
  const save = useProfileSave(ed, fallbackName, onSaved);
  const initialSection = initialTab ? SECTION_OF_TAB[initialTab] : undefined;
  const [mode, setMode] = useState<"quick" | "full">(() => initialMode(editing, initialSection));
  const [section, setSection] = useState<SectionId>(initialSection ?? "general");
  // 账号、扩展分区第一次打开时才挂载（它们一挂载就读取数据），之后保持挂载、保留滚动位置。
  const [visited, setVisited] = useState<ReadonlySet<SectionId>>(() => new Set([initialSection ?? "general"]));
  const [leaving, setLeaving] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [focusField, setFocusField] = useState<string | null>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const { width } = useElementSize(modalRef);
  const layout = editorLayout(width || Math.min(1040, window.innerWidth * 0.96));

  const blockers = ed.blockers(!!save.session.pending);
  const counts = sectionCounts(ed.changes, blockers);
  const applied = appliedOnCancel(save.session, save.applied);
  const dirty = ed.changes.length > 0;

  const pick = (s: SectionId) => {
    setSection(s);
    setVisited((v) => (v.has(s) ? v : new Set([...v, s])));
  };

  // 定位：切到分区（快速模式里没有的字段先展开完整配置），渲染后滚到字段并聚焦。
  const locate = (s: SectionId, field: string) => {
    if (mode === "quick" && !QUICK_FIELDS.has(field)) {
      setMode("full");
    }
    pick(s);
    setSheet(false);
    setFocusField(field);
  };
  useEffect(() => {
    if (!focusField) {
      return;
    }
    const id = requestAnimationFrame(() => {
      const el = document.getElementById(focusField);
      if (el) {
        el.scrollIntoView({ block: "center" });
        el.focus({ preventScroll: true });
      }
      setFocusField(null);
    });
    return () => cancelAnimationFrame(id);
  }, [focusField, section, mode]);

  // 提交：有阻断项时不提交，直接定位到第一项（docs/27a §3「列出阻断项并可跳转到首个字段」）。
  const trySubmit = () => {
    if (blockers.length > 0) {
      locate(blockers[0].section, blockers[0].field);
      return;
    }
    void save.submit();
  };

  // 遮罩、Esc（经覆盖层规则派发到遮罩）、取消、× 共用同一个退出判定。
  const requestClose = () => {
    if (save.busy) {
      return;
    }
    if (dirty || applied.length > 0) {
      setLeaving(true);
      return;
    }
    onClose();
  };

  const title = editing ? t("pe5.editTitle", { name: editing.name }) : t("pd.new");
  const primary = editing ? t("pe5.saveChanges") : t("pe5.create");
  const pending = !!save.session.pending;
  const note = (kind: "login" | "loginRemoved" | "extension" | "extensionRemoved", label: string) => save.note({ kind, label });

  const status = (() => {
    if (save.busy) {
      return <span className="muted">{pending ? t("pe5.checking") : t("ui.saving")}</span>;
    }
    if (save.error) {
      return (
        <>
          <span className="error" data-save-error={save.error.step}>
            {save.error.text}
          </span>
          {save.session.proxy && save.error.step === "profile" && <span className="muted"> · {t("pe5.proxyKept", { name: save.session.proxy.name })}</span>}
          {pending && (
            <button type="button" className="linky" data-act="check" onClick={() => void save.check()}>
              {t("pe5.check")}
            </button>
          )}
        </>
      );
    }
    if (blockers.length > 0) {
      const first = blockers[0];
      return (
        <>
          <span className="warnText" data-blockers={blockers.length}>
            {t("pe5.attention", { n: blockers.length })} · {t(first.key as never)}
          </span>
          <button type="button" className="linky" data-act="locate" onClick={() => locate(first.section, first.field)}>
            {t("pe5.locate")}
          </button>
          {first.fix === "discardProxy" && (
            <button type="button" className="linky" onClick={ed.discardProxyDraft}>
              {t("pe5.discardProxy")}
            </button>
          )}
        </>
      );
    }
    if (mode === "full" && dirty) {
      return <span className="muted">{t("pe5.changedCount", { n: ed.changes.length })}</span>;
    }
    return null;
  })();

  const summary = (
    <ChangeSummary changes={ed.changes} blockers={blockers} applied={applied} onLocate={locate} onDiscardProxy={ed.discardProxyDraft} />
  );

  const pane = (id: SectionId, body: React.ReactNode) => (
    <section
      key={id}
      className={id === "device" ? "form fill editorPane" : "form editorPane"}
      hidden={section !== id}
      aria-label={t(SECTION_LABEL[id])}
      data-pane={id}
    >
      {body}
    </section>
  );

  return (
    <Scrim className="scrim editorScrim" onMouseDown={(e) => e.target === e.currentTarget && requestClose()}>
      <div
        ref={modalRef}
        className={`modal editor ${mode} ${layout}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="pd-title"
        data-editor-mode={mode}
        data-editor-layout={layout}
      >
        <div className="modalHead editorHead">
          <h2 id="pd-title" className="ellipsis">
            <bdi>{title}</bdi>
          </h2>
          <div className="spacer" />
          {!editing && (
            <button type="button" className="ghost" data-act="mode" onClick={() => setMode(mode === "quick" ? "full" : "quick")}>
              {mode === "quick" ? t("pe5.fullMode") : t("pe5.quickMode")}
            </button>
          )}
          <button type="button" className="iconBtn" onClick={requestClose} aria-label={t("ui.close")} title={t("ui.close")}>
            <Icon name="close" size={16} />
          </button>
        </div>

        {mode === "quick" ? (
          <div className="form editorQuick">
            <PlaceFields ed={ed} />
            <NameField ed={ed} fallbackName={fallbackName} autoFocus />
            <NetworkSection ed={ed} compact savedProxy={save.session.proxy} />
            <DeviceSummary
              ed={ed}
              onMore={() => {
                setMode("full");
                pick("device");
              }}
            />
            <p className="hint">{t("pe5.quickHint")}</p>
          </div>
        ) : (
          <div className={`editorBody ${layout}`}>
            {layout !== "narrow" && <SectionNav current={section} counts={counts} narrow={false} onPick={pick} />}
            <div className="editorMain">
              {layout === "narrow" && <SectionNav current={section} counts={counts} narrow onPick={pick} />}
              {pane("general", <fieldset className="plainFieldset" disabled={!ed.canEditProfile}>
                {!ed.canEditProfile && <p className="hint warn">{t("pe5.readOnlyProfile")}</p>}
                <GeneralSection ed={ed} fallbackName={fallbackName} />
              </fieldset>)}
              {pane("network", <NetworkSection ed={ed} savedProxy={save.session.proxy} />)}
              {pane("device", <DeviceSection ed={ed} busy={save.busy} onReseeded={() => save.note({ kind: "seed", label: "" })} />)}
              {pane("machine", <MachineSection ed={ed} />)}
              {visited.has("logins") &&
                pane(
                  "logins",
                  <>
                    <p className="hint instantNote">{t("pe5.instantHint")}</p>
                    {editing?.id ? <Logins profileId={editing.id} onApplied={note} /> : <p className="hint">{t("pd.loginsAfterSave")}</p>}
                  </>,
                )}
              {visited.has("extensions") &&
                pane(
                  "extensions",
                  <>
                    <p className="hint instantNote">{t("pe5.instantHint")}</p>
                    {editing?.id ? <ProfileExtensions profile={editing} onApplied={note} /> : <p className="hint">{t("pd.extAfterSave")}</p>}
                  </>,
                )}
              {pane("advanced", <AdvancedSection ed={ed} />)}
            </div>
            {layout === "wide" && (
              <aside className="editorSummary" aria-label={t("pe5.changes")}>
                {summary}
                <FingerprintOverview ed={ed} />
              </aside>
            )}
          </div>
        )}

        <div className="modalFoot saveBar">
          <div className="saveStatus" role="status">
            {status}
          </div>
          <div className="spacer" />
          {mode === "full" && layout !== "wide" && (
            <button type="button" className="ghost" data-act="sheet" onClick={() => setSheet(true)}>
              {t("pe5.viewChanges", { n: ed.changes.length + blockers.length })}
            </button>
          )}
          <button type="button" className="ghost" onClick={requestClose} disabled={save.busy}>
            {t("ui.cancel")}
          </button>
          <button type="button" className="primary" data-act="save" disabled={save.busy || pending} aria-busy={save.busy} onClick={trySubmit}>
            {save.busy ? t("ui.saving") : primary}
          </button>
        </div>

        {sheet && (
          <Scrim className="scrim sheetScrim" onMouseDown={(e) => e.target === e.currentTarget && setSheet(false)}>
            <aside className="editorSheet" role="dialog" aria-modal="true" aria-label={t("pe5.changes")}>
              <div className="row sheetHead">
                <div className="spacer" />
                <button type="button" className="iconBtn" onClick={() => setSheet(false)} aria-label={t("ui.close")}>
                  <Icon name="close" size={16} />
                </button>
              </div>
              {summary}
              <FingerprintOverview ed={ed} />
            </aside>
          </Scrim>
        )}

        {leaving && (
          <LeavePrompt
            dirty={dirty}
            changes={ed.changes.length}
            applied={applied}
            canSave={!pending && !save.busy}
            onStay={() => setLeaving(false)}
            onDiscard={onClose}
            onSave={() => {
              setLeaving(false);
              trySubmit();
            }}
          />
        )}
      </div>
    </Scrim>
  );
}
