// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useI18n } from "../../i18n";
import { foreign, HOST_OS, osOf, pickWeighted } from "../../editor/device";
import type { ProfileFormState } from "../../hooks/useProfileForm";
import { choosePersona, unusedPersonas } from "./DeviceSection";

/** 「将呈现的信息」：浏览器实际会声称的值，随输入实时重算（原对话框右栏，原样保留）。
 *
 *  机型是整体选择的，这一栏在保存前就证明它产出了什么：市面上的反检测浏览器让人用一堆
 *  独立下拉框拼指纹却从不展示结果，于是有人得到「macOS 的 UA 报 NVIDIA 显卡」。 */
export function FingerprintOverview({ ed }: { ed: ProfileFormState }) {
  const { t } = useI18n();
  const { preview, problems, form, proxies, editing, machineLocked } = ed;
  const chosen = ed.personas.find((p) => p.id === form.personaId);
  const sharedWith = ed.usedBy.get(form.personaId) ?? [];
  const unused = unusedPersonas(ed);
  const pxCheck = ed.pxCheck;
  return (
    <div className="fpOverview">
      <h3>{t("pd.overview")}</h3>
      {/* 放在这里而不是机型列表下：列表会滚动，这一栏在每个分区旁边，警告不会被滚走。 */}
      {chosen && foreign(chosen) && (
        <div className="verdict bad" style={{ marginBottom: "var(--s-3)" }}>
          {t("pd.osMismatch", { host: HOST_OS ?? "", os: osOf(chosen) })}
        </div>
      )}
      {/* 事实而非警告：目录里的机型是很多真实电脑共有的型号（22.11.2026 的反馈）。 */}
      {chosen && sharedWith.length > 0 && (
        <div className="muted small" style={{ marginBottom: "var(--s-3)" }}>
          {t("pd.machineShared", { names: sharedWith.join(", ") })}
          {!machineLocked && unused.length > 0 && (
            <div style={{ marginTop: "var(--s-2)" }}>
              <button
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
            </div>
          )}
        </div>
      )}
      {chosen && (
        <dl className="kv" style={{ marginBottom: "var(--s-2)" }}>
          <dt>{t("pd.ovMachine")}</dt>
          <dd className="small">
            {/* 网站看到的显卡：自定义设置里选的显卡替换机型自带的（05.12.2026 的反馈）。 */}
            {chosen.os} · {chosen.screen} · {form.overrides.gpu && preview ? preview.gpu_renderer : chosen.gpu}
            <div className="muted mono small">{chosen.id}</div>
          </dd>
        </dl>
      )}
      {preview ? (
        <>
          <dl className="kv">
            <dt>{t("pd.ovPlatform")}</dt>
            <dd>{preview.platform}</dd>
            <dt>{t("pd.ovUserAgent")}</dt>
            <dd className="mono small">{preview.user_agent}</dd>
            <dt>{t("pd.ovChrome")}</dt>
            <dd>{preview.chrome_version}</dd>
            <dt>{t("pd.ovClientHints")}</dt>
            <dd className="small">{preview.client_hints}</dd>
            <dt>{t("pd.ovScreen")}</dt>
            <dd>
              {preview.screen ?? t("pd.ovScreenMonitor")}
              <span className="muted small">
                {" "}
                {preview.screen
                  ? t("pd.ovScreenDetail", { avail: preview.avail ?? "", dpr: preview.device_pixel_ratio ?? "", depth: preview.color_depth })
                  : t("pd.ovScreenDepth", { depth: preview.color_depth })}
              </span>
              {!preview.screen && preview.base && (
                <div className="muted small">{t("pd.ovScreenBase", { size: `${preview.base.screen[0]}×${preview.base.screen[1]}` })}</div>
              )}
            </dd>
            <dt>{t("pd.ovGpu")}</dt>
            <dd className="small">
              {preview.gpu_renderer}
              <div className="muted">
                {preview.gpu_vendor} · {t("pd.ovWebglExt", { n: preview.webgl_extensions })}
              </div>
            </dd>
            <dt>{t("pd.ovWebgpu")}</dt>
            <dd>{preview.webgpu ?? t("pd.ovFollowsHost")}</dd>
            <dt>{t("pd.ovCpuRam")}</dt>
            <dd>
              {t("pd.ovCores", { n: preview.hardware_concurrency, gb: preview.device_memory })}
              {preview.js_heap_gb !== null && <span className="muted small"> · {t("pd.ovHeap", { gb: preview.js_heap_gb })}</span>}
            </dd>
            <dt>{t("pd.ovTouch")}</dt>
            <dd>{preview.max_touch_points}</dd>
            <dt>{t("pd.ovTimezone")}</dt>
            <dd>
              {form.timezone.trim()
                ? preview.timezone
                : t("pd.ovFollowsExit", {
                    tz: pxCheck?.timezone ?? proxies.find((x) => x.id === form.proxyId)?.last_timezone ?? editing?.proxy?.last_timezone ?? "?",
                  })}
            </dd>
            <dt>{t("pd.ovLanguages")}</dt>
            <dd>
              {preview.languages.join(", ")}
              <span className="muted small"> · {t("pd.ovUiLocale", { l: preview.ui_locale })}</span>
            </dd>
            <dt>{t("pd.ovFonts")}</dt>
            <dd>{preview.fonts}</dd>
            <dt>{t("pd.ovAudio")}</dt>
            <dd>{t("pd.ovAudioRate", { hz: preview.audio_sample_rate })}</dd>
            <dt>{t("pd.ovVoices")}</dt>
            <dd>{preview.voices ?? t("pd.ovFollowsHost")}</dd>
            <dt>{t("pd.ovMedia")}</dt>
            <dd>{preview.media_devices ?? t("pd.ovFollowsHost")}</dd>
            <dt>{t("pd.ovWebrtc")}</dt>
            <dd className="small">{preview.webrtc}</dd>
            <dt>{t("pd.ovGeo")}</dt>
            <dd className="small">
              {preview.geolocation
                ? t("pd.ovGeoPinned", { lat: preview.geolocation.latitude, lng: preview.geolocation.longitude })
                : t("pd.ovGeoFollows")}
            </dd>
            <dt>{t("pd.ovSource")}</dt>
            <dd className="small">
              {preview.persona_source === "measured" ? t("pd.measured") : t("pd.derived")}
              {" · "}
              {t("pd.ovWeight", { pct: (preview.persona_weight * 100).toFixed(1) })}
            </dd>
            <dt>{t("pd.ovNoise")}</dt>
            <dd>
              {[preview.noise.canvas && t("pd.noiseCanvas"), preview.noise.audio && t("pd.noiseAudio"), preview.noise.client_rects && t("pd.noiseGeometry")]
                .filter(Boolean)
                .join(", ") || t("pd.noiseNone")}
            </dd>
          </dl>
          <div style={{ marginTop: "var(--s-4)" }}>
            {problems.length === 0 ? (
              <div className="verdict good">{t("pd.consistent")}</div>
            ) : (
              <div className="verdict bad">
                {problems.map((p) => (
                  <div key={p}>{p}</div>
                ))}
              </div>
            )}
          </div>
        </>
      ) : (
        <p className="muted small">{t("pd.pickMachine")}</p>
      )}
    </div>
  );
}
