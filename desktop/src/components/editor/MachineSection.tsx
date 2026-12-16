// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import type { MachineOverrides } from "../../api";
import { useI18n } from "../../i18n";
import { gpuName, LANGUAGE_SETS, languageName, TIME_ZONES } from "../../editor/device";
import type { ProfileFormState } from "../../hooks/useProfileForm";
import { Select } from "../Select";
import { SuggestInput } from "../SuggestInput";
import { ZoneChoice } from "./NetworkSection";

/** 「自定义设置」（Machine settings）：设备分区的第二级。 */
export function MachineSection({ ed }: { ed: ProfileFormState }) {
  const { t } = useI18n();
  const { form, set, setOv, preview } = ed;
  const overrides = form.overrides;
  const lang = document.documentElement.lang || "en";
  // 只有地理位置以外的固定项才算「改过」：重置只作用于本分区（docs/27a §3「设备」）。
  const pinned = Object.keys(overrides).filter((k) => k !== "geolocation" && !["netinfo", "fonts_hidden", "canvas"].includes(k)).length + (form.geoText.trim() ? 1 : 0);
  return (
    <>
      <p className="hint" style={{ marginTop: 0 }}>{t("pd.msIntro")}</p>
      <div className="field">
        <label htmlFor="p-lang">{t("pd.languages")}</label>
        <div>
          <input id="p-lang" value={form.languages} placeholder={t("pd.followExit")} onChange={(e) => set({ languages: e.target.value })} />
          <Select value="" style={{ marginTop: "var(--s-2)" }} onChange={(e) => e.target.value && set({ languages: e.target.value })}>
            <option value="">{t("pd.langPresets")}</option>
            {LANGUAGE_SETS.map((l) => (
              <option key={l} value={l}>
                {languageName(l.split(",")[0], lang)} · {l}
              </option>
            ))}
          </Select>
          <p className="hint">{t("pd.languagesHint")}</p>
        </div>
      </div>
      <div className="field">
        <label htmlFor="p-ui">{t("pd.uiLocale")}</label>
        <div>
          <Select id="p-ui" value={overrides.ui_locale ?? ""} onChange={(e) => setOv({ ui_locale: e.target.value || undefined })}>
            <option value="">{t("pd.asMachine", { v: preview && !overrides.ui_locale ? preview.ui_locale : "…" })}</option>
            {(preview?.options?.ui_locales ?? []).map((l) => (
              <option key={l} value={l}>
                {languageName(l, lang)}
              </option>
            ))}
          </Select>
          <p className="hint">{t("pd.uiLocaleHint")}</p>
        </div>
      </div>
      <div className="field">
        <label htmlFor="p-tz">{t("pd.timezone")}</label>
        <div>
          <SuggestInput
            id="p-tz"
            value={form.timezone}
            placeholder={t("pd.followExit")}
            onChange={(v) => set({ timezone: v })}
            suggestions={TIME_ZONES.map((z) => ({ value: z }))}
          />
          <p className="hint">{t("pd.timezoneHint")}</p>
          <ZoneChoice ed={ed} />
        </div>
      </div>
      <div className="field">
        <label htmlFor="p-geo">{t("pd.geo")}</label>
        <div>
          <input
            id="p-geo"
            value={form.geoText}
            placeholder={t("pd.followExit")}
            aria-invalid={ed.geoBad}
            onChange={(e) => set({ geoText: e.target.value })}
          />
          <p className={ed.geoBad ? "hint error" : "hint"}>{ed.geoBad ? t("pd.geoBad") : t("pd.geoHint")}</p>
        </div>
      </div>
      <div className="field">
        <label htmlFor="p-screen">{t("pd.screen")}</label>
        <div>
          <div className="row">
            <Select
              id="p-screen"
              value={overrides.screen ? `${overrides.screen.width}x${overrides.screen.height}` : ""}
              onChange={(e) => {
                if (!e.target.value) {
                  setOv({ screen: undefined });
                  return;
                }
                const [w, h] = e.target.value.split("x").map(Number);
                setOv({
                  screen: { width: w, height: h, device_pixel_ratio: overrides.screen?.device_pixel_ratio ?? preview?.base?.device_pixel_ratio ?? 1 },
                });
              }}
            >
              <option value="">{t("pd.asMonitor")}</option>
              {(preview?.options?.screens ?? []).map(([w, h]) => (
                <option key={`${w}x${h}`} value={`${w}x${h}`}>
                  {w}×{h}
                </option>
              ))}
            </Select>
            {overrides.screen && (
              <Select
                aria-label={t("pd.dpr")}
                title={t("pd.dpr")}
                value={overrides.screen?.device_pixel_ratio ?? preview?.base?.device_pixel_ratio ?? 1}
                onChange={(e) => {
                  const dpr = Number(e.target.value);
                  const [w, h] = overrides.screen ? [overrides.screen.width, overrides.screen.height] : (preview?.base?.screen ?? [0, 0]);
                  setOv({ screen: { width: w, height: h, device_pixel_ratio: dpr } });
                }}
              >
                {(preview?.options?.device_pixel_ratios ?? [1]).map((d) => (
                  <option key={d} value={d}>
                    {Math.round(d * 100)}%
                  </option>
                ))}
              </Select>
            )}
          </div>
          <p className="hint">{t("pd.screenHint")}</p>
        </div>
      </div>
      <div className="field">
        <label htmlFor="p-cores">{t("pd.cores")}</label>
        <div>
          <Select id="p-cores" value={overrides.cores ?? ""} onChange={(e) => setOv({ cores: e.target.value ? Number(e.target.value) : undefined })}>
            <option value="">{t("pd.asMachine", { v: preview?.base?.cores ?? "…" })}</option>
            {(preview?.options?.cores ?? []).map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </Select>
        </div>
      </div>
      <div className="field">
        <label htmlFor="p-mem">{t("pd.memory")}</label>
        <div>
          <Select id="p-mem" value={overrides.memory_gb ?? ""} onChange={(e) => setOv({ memory_gb: e.target.value ? Number(e.target.value) : undefined })}>
            <option value="">{t("pd.asMachine", { v: preview?.base?.memory_gb ?? "…" })}</option>
            {(preview?.options?.memory_gb ?? []).map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </Select>
          <p className="hint">{t("pd.memoryHint")}</p>
        </div>
      </div>
      <div className="field">
        <label htmlFor="p-gpu">{t("pd.gpu")}</label>
        <div>
          {preview?.host_chip && !overrides.gpu ? (
            <>
              <Select id="p-gpu" value="" disabled onChange={() => {}}>
                <option value="">{preview.host_chip}</option>
              </Select>
              <p className="hint">{t("pd.gpuHostChip", { chip: preview.host_chip })}</p>
            </>
          ) : (
            <>
              <Select id="p-gpu" value={overrides.gpu ?? ""} onChange={(e) => setOv({ gpu: e.target.value || undefined })}>
                <option value="">{t("pd.asMachine", { v: preview?.base ? gpuName(preview.base.gpu) : "…" })}</option>
                {(preview?.options?.gpus ?? []).map((g) => (
                  <option key={g.id} value={g.id}>
                    {gpuName(g.renderer)}
                  </option>
                ))}
              </Select>
              <p className="hint">{t("pd.gpuHint")}</p>
            </>
          )}
        </div>
      </div>
      {pinned > 0 && (
        <div className="field">
          <label />
          <div>
            <button
              className="ghost"
              onClick={() => {
                // 只清本分区的固定项；高级分区里的网络质量、字体、画布保留。
                const keep: MachineOverrides = {};
                for (const k of ["netinfo", "fonts_hidden", "canvas"] as const) {
                  if (overrides[k] !== undefined) {
                    (keep as Record<string, unknown>)[k] = overrides[k];
                  }
                }
                set({ overrides: keep, geoText: "" });
              }}
            >
              {t("pd.resetOverrides")}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

/** 「高级」分区：网络质量、额外隐藏字体、画布模式。 */
export function AdvancedSection({ ed }: { ed: ProfileFormState }) {
  const { t } = useI18n();
  const { setOv, machineLocked } = ed;
  const overrides = ed.form.overrides;
  type Net = NonNullable<MachineOverrides["netinfo"]>;
  return (
    <>
      <div className="field">
        <label htmlFor="pd-net-type">{t("pd.netType")}</label>
        <div>
          <select
            id="pd-net-type"
            disabled={machineLocked}
            value={overrides.netinfo?.effectiveType ?? ""}
            onChange={(e) => setOv({ netinfo: { ...overrides.netinfo, effectiveType: (e.target.value || undefined) as Net["effectiveType"] } })}
          >
            <option value="">{t("pd.netReal")}</option>
            {["slow-2g", "2g", "3g", "4g"].map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
          <p className="hint">{t("pd.netHint")}</p>
        </div>
      </div>
      {(["downlink", "rtt"] as const).map((key) => (
        <div className="field" key={key}>
          <label htmlFor={`pd-net-${key}`}>{t(key === "rtt" ? "pd.netRtt" : "pd.netDownlink")}</label>
          <input
            id={`pd-net-${key}`}
            type="number"
            min="0"
            max={key === "rtt" ? 3000 : 10}
            step={key === "rtt" ? 50 : 0.05}
            disabled={machineLocked}
            placeholder={String(key === "rtt" ? 150 : 5.5)}
            value={overrides.netinfo?.[key] ?? ""}
            onChange={(e) => setOv({ netinfo: { ...overrides.netinfo, [key]: e.target.value === "" ? undefined : Number(e.target.value) } })}
          />
        </div>
      ))}
      <div className="field">
        <label htmlFor="pd-net-save">{t("pd.netSave")}</label>
        <select
          id="pd-net-save"
          disabled={machineLocked}
          value={overrides.netinfo?.saveData === undefined ? "" : String(overrides.netinfo.saveData)}
          onChange={(e) => setOv({ netinfo: { ...overrides.netinfo, saveData: e.target.value === "" ? undefined : e.target.value === "true" } })}
        >
          <option value="">{t("pd.netReal")}</option>
          <option value="false">false</option>
          <option value="true">true</option>
        </select>
      </div>
      <div className="field">
        <label htmlFor="pd-fonts-hidden">{t("pd.fontsHidden")}</label>
        <div>
          <textarea
            id="pd-fonts-hidden"
            disabled={machineLocked}
            value={(overrides.fonts_hidden ?? []).join("\n")}
            onChange={(e) => setOv({ fonts_hidden: e.target.value ? e.target.value.split("\n") : undefined })}
            onBlur={() => setOv({ fonts_hidden: overrides.fonts_hidden?.map((s) => s.trim()).filter(Boolean) })}
          />
          <p className="hint">{t("pd.fontsHiddenHint")}</p>
        </div>
      </div>
      <div className="field">
        <label>{t("pd.noise")}</label>
        <div>
          <div className="muted small">{t("pd.noiseHint")}</div>
        </div>
      </div>
      <div className="field">
        <label htmlFor="pd-canvas">{t("pd.canvasMode")}</label>
        <div>
          <Select
            id="pd-canvas"
            value={overrides.canvas ?? "noise"}
            disabled={machineLocked}
            onChange={(e) => setOv({ canvas: e.target.value === "real" ? "real" : undefined })}
          >
            <option value="noise">{t("pd.canvasNoise")}</option>
            <option value="real">{t("pd.canvasReal")}</option>
          </Select>
          <div className="muted small">{machineLocked ? t("pd.machineLockedTeam") : t("pd.canvasHint")}</div>
        </div>
      </div>
    </>
  );
}
