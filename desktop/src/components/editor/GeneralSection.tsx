// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useI18n } from "../../i18n";
import { SUGGESTED } from "../../status";
import type { ProfileFormState } from "../../hooks/useProfileForm";
import { Select } from "../Select";
import { SuggestInput } from "../SuggestInput";

/** 保存位置与项目（新建时）。快速模式与完整模式共用。 */
export function PlaceFields({ ed }: { ed: ProfileFormState }) {
  const { t } = useI18n();
  const { form, set, editing } = ed;
  if (editing) {
    // 已有环境展示实际位置；移动由专门的操作完成（docs/27a §3「常规」）。
    return (
      <div className="field">
        <label>{t("pd.where")}</label>
        <div className="fieldText" id="p-where">
          <bdi>{editing.origin === "local" ? t("pd.whereLocal") : editing.origin === "team" ? t("pd.whereTeam") : t("pe5.whereShared")}</bdi>
          {editing.project_name && (
            <>
              {" · "}
              <bdi>{editing.project_name}</bdi>
            </>
          )}
        </div>
      </div>
    );
  }
  return (
    <>
      {ed.canChoose && (
        <div className="field">
          <label>{t("pd.where")}</label>
          <div>
            <div className="segmented" id="p-where" role="group" aria-label={t("pd.where")}>
              <button aria-pressed={form.where === "local"} onClick={() => set({ where: "local", proxyId: "" })}>
                {t("pd.whereLocal")}
              </button>
              <button aria-pressed={form.where === "team"} onClick={() => set({ where: "team", proxyId: "" })}>
                {t("pd.whereTeam")}
              </button>
            </div>
            <p className="hint">{form.where === "local" ? t("pd.whereLocalHint") : t("pd.whereTeamHint")}</p>
          </div>
        </div>
      )}
      {ed.needsProject && (
        <div className="field">
          <label htmlFor="p-project">{t("pd.project")}</label>
          <div>
            {ed.teamProjects.length > 0 ? (
              <Select id="p-project" value={form.pickedProject} onChange={(e) => set({ pickedProject: e.target.value })}>
                <option value="" disabled>{t("pd.projectPick")}</option>
                {ed.teamProjects.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </Select>
            ) : (
              <span id="p-project" tabIndex={-1} />
            )}
            <p className="hint">{ed.teamProjects.length > 0 ? t("pd.projectHint") : t("pd.noTeamProjects")}</p>
          </div>
        </div>
      )}
    </>
  );
}

/** 名称与最终名称预览：留空时沿用默认名，并提前说出会保存成什么（docs/27a §3）。 */
export function NameField({ ed, fallbackName, autoFocus }: { ed: ProfileFormState; fallbackName: string; autoFocus?: boolean }) {
  const { t } = useI18n();
  const { form, set } = ed;
  return (
    <div className="field">
      <label htmlFor="p-name">{t("pd.name")}</label>
      <div>
        <input id="p-name" value={form.name} autoFocus={autoFocus} placeholder={fallbackName} onChange={(e) => set({ name: e.target.value })} />
        {!form.name.trim() && <p className="hint">{t("pe5.nameDefault", { name: fallbackName })}</p>}
      </div>
    </div>
  );
}

/** 「常规」分区（General）。 */
export function GeneralSection({ ed, fallbackName }: { ed: ProfileFormState; fallbackName: string }) {
  const { t } = useI18n();
  const { form, set, lists } = ed;
  return (
    <>
      <PlaceFields ed={ed} />
      <NameField ed={ed} fallbackName={fallbackName} autoFocus={!ed.editing} />
      <div className="field">
        <label htmlFor="p-status">{t("pd.status")}</label>
        <div>
          <SuggestInput
            id="p-status"
            value={form.status}
            placeholder={t("pd.statusPlaceholder")}
            onChange={(v) => set({ status: v })}
            suggestions={SUGGESTED.map((s) => ({ value: s, label: t(`status.${s}`) }))}
          />
          <p className="hint">{t("pd.statusHint")}</p>
        </div>
      </div>
      <div className="field">
        <label htmlFor="p-tags">{t("pd.tags")}</label>
        <div>
          <input id="p-tags" value={form.tags} placeholder="de, marketplace" onChange={(e) => set({ tags: e.target.value })} />
          <p className="hint">{t("pd.tagsHint")}</p>
        </div>
      </div>
      <div className="field">
        <label htmlFor="p-urls">{t("pd.startUrls")}</label>
        <div>
          <textarea
            id="p-urls"
            rows={3}
            value={form.startUrls}
            placeholder={"https://example.com\nhttps://another.example"}
            onChange={(e) => set({ startUrls: e.target.value })}
          />
          <p className="hint">{t("pd.startUrlsHint")}</p>
        </div>
      </div>
      {lists.length > 0 && (
        <div className="field">
          <label>{t("pd.domainLists")}</label>
          <div id="p-lists" tabIndex={-1}>
            {lists.map((l) => (
              <label key={l.name} className="row" style={{ marginBottom: "var(--s-1)" }}>
                <input
                  type="checkbox"
                  style={{ width: 14, height: 14, accentColor: "var(--accent)" }}
                  // @local 列表对本机每个环境生效（agent 的 load_local_lists）：显示为已勾选，不可选。
                  checked={l.local || form.blocklists.includes(l.name)}
                  disabled={l.local}
                  onChange={(e) =>
                    set({ blocklists: e.target.checked ? [...form.blocklists, l.name] : form.blocklists.filter((n) => n !== l.name) })
                  }
                />
                {l.name}
                <span className="muted small">
                  {l.local ? t("pd.listLocal", { n: l.domains }) : l.allow_only ? t("pd.listAllowOnly", { n: l.domains }) : t("pd.listBlocks", { n: l.domains })}
                </span>
              </label>
            ))}
            <p className="hint">{t("pd.domainListsHint")}</p>
          </div>
        </div>
      )}
      <div className="field">
        <label htmlFor="p-notes">{t("pd.notes")}</label>
        <div>
          <textarea id="p-notes" rows={3} value={form.notes} onChange={(e) => set({ notes: e.target.value })} />
        </div>
      </div>
    </>
  );
}
