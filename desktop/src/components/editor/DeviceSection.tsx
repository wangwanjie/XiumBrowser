// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { useI18n } from "../../i18n";
import { foreign, gpuName, osOf, pickWeighted } from "../../editor/device";
import type { ProfileFormState } from "../../hooks/useProfileForm";

/** 换机型：系统不同时，从旧机型带来的屏幕与显卡固定值一并清掉（新系统的列表不同，留着只会被拒绝）。 */
export function choosePersona(ed: ProfileFormState, id: string) {
  const was = ed.personas.find((x) => x.id === ed.form.personaId);
  const next = ed.personas.find((x) => x.id === id);
  if (was && next && osOf(was) !== osOf(next)) {
    ed.setOv({ gpu: undefined, screen: undefined });
  }
  ed.set({ personaId: id });
}

/** 未被本机其他环境使用、且是本机系统的机型（新环境默认就从这里抽）。 */
export function unusedPersonas(ed: ProfileFormState) {
  return ed.personas.filter((p) => !foreign(p) && !ed.usedBy.has(p.id) && p.id !== ed.form.personaId);
}

/** 「设备」分区：机型目录与指纹种子。 */
export function DeviceSection({ ed, busy, onReseeded }: { ed: ProfileFormState; busy: boolean; onReseeded: () => void }) {
  const { t, say } = useI18n();
  const { personas, usedBy, machineLocked, editing } = ed;
  const personaId = ed.form.personaId;
  // 选中的机型是随机抽的，通常不在可见范围内：滚到它，否则「选中了看不见的卡片」等于没选。
  const selectedCard = useRef<HTMLButtonElement | null>(null);
  const [reseedArmed, setReseedArmed] = useState(false);
  // 每次询问都从不勾选开始：勾上会让环境在所有网站退出登录。
  const [reseedClear, setReseedClear] = useState(false);
  const [reseedBusy, setReseedBusy] = useState(false);
  const [reseedError, setReseedError] = useState<string | null>(null);
  const [reseeded, setReseeded] = useState(false);

  useEffect(() => {
    selectedCard.current?.scrollIntoView({ block: "nearest" });
  }, [personas.length, personaId]);

  return (
    <>
      <div className="field grow">
        <label>{t("pd.machine")}</label>
        <div className="personaList" id="p-machine" tabIndex={-1}>
          {/* 自己的机型在目录之上，单独一组（13.10.2026 的反馈）。 */}
          {[
            { own: true, title: t("pd.ownMachines") },
            { own: false, title: t("pd.catalogue") },
          ].map((g) => {
            // 本机系统的机型在前，其余保持原顺序。
            const list = personas.filter((p) => !!p.own === g.own).sort((x, y) => Number(foreign(x)) - Number(foreign(y)));
            if (list.length === 0) {
              return null;
            }
            return (
              <div key={String(g.own)}>
                {personas.some((p) => p.own) && <div className="muted small personaGroup">{g.title}</div>}
                {list.map((p) => (
                  <button
                    key={p.id}
                    ref={p.id === personaId ? selectedCard : undefined}
                    className="personaCard"
                    aria-pressed={p.id === personaId}
                    disabled={machineLocked && p.id !== personaId}
                    onClick={() => choosePersona(ed, p.id)}
                  >
                    <div className="name" title={osOf(p) === "Android" ? undefined : t("pd.ovScreenBase", { size: p.screen })}>
                      {p.os} · {p.screen}
                    </div>
                    <div className="muted small sub">
                      <span className="gpu">{p.gpu}</span>
                      <span className="share">
                        {/* 自己的机型没有占比：权重只是占位。 */}
                        {p.own ? t("pd.captured") : t("pd.share", { pct: (p.weight * 100).toFixed(1) })}
                        {p.source === "measured" ? ` · ${t("pd.measured")}` : ""}
                        {foreign(p) && <span className="otherOs">{` · ${t("pd.otherOs")}`}</span>}
                        {usedBy.has(p.id) && (
                          <span className="inUse" title={usedBy.get(p.id)!.join(", ")}>
                            {` · ${t("pd.inUse", { n: usedBy.get(p.id)!.length })}`}
                          </span>
                        )}
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            );
          })}
          <p className="hint">{machineLocked ? t("pd.machineLockedTeam") : t("pd.machineHint")}</p>
        </div>
      </div>
      {editing && editing.origin !== "team" && (
        <div className="field" style={{ marginTop: "var(--s-4)" }}>
          <label>{t("pd.seed")}</label>
          <div>
            <p className="hint">{t("pd.seedHint")}</p>
            {!reseedArmed ? (
              // 两次点击：第一次说明代价，第二次执行。对话框上再叠确认框读起来像出错。
              <button
                className="ghost"
                disabled={busy || reseedBusy || editing.running}
                title={editing.running ? t("row.closeFirst") : undefined}
                onClick={() => {
                  setReseedClear(false);
                  setReseedArmed(true);
                }}
              >
                {t("pd.reseed")}
              </button>
            ) : (
              <div className="verdict bad">
                <div>{t("pd.reseedWarn")}</div>
                <label className="row" style={{ marginTop: "var(--s-2)", alignItems: "flex-start" }}>
                  <input
                    type="checkbox"
                    checked={reseedClear}
                    disabled={reseedBusy}
                    onChange={(e) => setReseedClear(e.target.checked)}
                  />
                  <span>{t("pd.reseedClear")}</span>
                </label>
                <div className="row" style={{ marginTop: "var(--s-2)" }}>
                  <button
                    className="danger"
                    disabled={busy || reseedBusy}
                    onClick={async () => {
                      setReseedBusy(true);
                      setReseedError(null);
                      try {
                        const r = await api.reseedProfile(editing.id, editing.origin, reseedClear);
                        setReseeded(true);
                        setReseedArmed(false);
                        // 新种子是新的噪声流：刷新预览，并记为「已生效」（取消外层不会撤销）。
                        ed.reseeded(r.fp_seed);
                        onReseeded();
                      } catch (e) {
                        setReseedError(say(e));
                      } finally {
                        setReseedBusy(false);
                      }
                    }}
                  >
                    {t("pd.reseedConfirm")}
                  </button>
                  <button className="ghost" onClick={() => setReseedArmed(false)}>
                    {t("ui.cancel")}
                  </button>
                </div>
              </div>
            )}
            {reseeded && <p className="hint">{t("pd.reseeded")}</p>}
            {reseedError && <p className="error">{reseedError}</p>}
          </div>
        </div>
      )}
    </>
  );
}

/** 快速模式里的设备摘要：说出分到的机型，可换一台未使用的，或去完整配置里挑。 */
export function DeviceSummary({ ed, onMore }: { ed: ProfileFormState; onMore: () => void }) {
  const { t } = useI18n();
  const p = ed.personas.find((x) => x.id === ed.form.personaId);
  const unused = unusedPersonas(ed);
  const shared = p ? (ed.usedBy.get(p.id) ?? []) : [];
  return (
    <div className="field">
      <label>{t("pd.ovMachine")}</label>
      <div id="p-machine" tabIndex={-1}>
        <div className="fieldText">
          {p ? (
            <>
              {p.os} · {p.screen} · <span className="muted">{gpuName(p.gpu)}</span>
            </>
          ) : (
            <span className="muted">{t("pd.pickMachine")}</span>
          )}
        </div>
        <p className="hint">
          {p && foreign(p) ? t("pe5.deviceForeign") : shared.length > 0 ? t("pd.machineShared", { names: shared.join(", ") }) : t("pe5.deviceAuto")}
        </p>
        <div className="row" style={{ marginTop: "var(--s-1)" }}>
          {unused.length > 0 && (
            <button
              type="button"
              className="ghost"
              onClick={() => {
                const id = pickWeighted(unused);
                if (id) {
                  choosePersona(ed, id);
                }
              }}
            >
              {t("pd.pickUnused")}
            </button>
          )}
          <button type="button" className="linky" onClick={onMore}>
            {t("pe5.deviceMore")}
          </button>
        </div>
        {ed.problems.length > 0 && (
          <div className="verdict bad" style={{ marginTop: "var(--s-2)" }}>
            {ed.problems.map((x) => (
              <div key={x}>{x}</div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
