// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 编辑器里与机型、语言、时区有关的纯函数（从 ProfileDialog 原样移出，便于拆分与测试）。 */

import type { Persona } from "../api";

/** What Chrome sends for a country's install, most common first. Offered as a
 *  starting point for the languages box — the same strings the exit table in
 *  shared-rs/src/locale.rs produces, so picking one here claims exactly what a
 *  profile following that exit would have claimed. */
export const LANGUAGE_SETS = [
  "en-US, en",
  "en-GB, en-US, en",
  "de-DE, de, en-US, en",
  "fr-FR, fr, en-US, en",
  "es-ES, es, en-US, en",
  "es-419, es, en-US, en",
  "it-IT, it, en-US, en",
  "pt-BR, pt, en-US, en",
  "pt-PT, pt, en-US, en",
  "nl-NL, nl, en-US, en",
  "pl-PL, pl, en-US, en",
  "ru-RU, ru, en-US, en",
  "uk-UA, uk, ru, en-US, en",
  "tr-TR, tr, en-US, en",
  "cs-CZ, cs, en-US, en",
  "ro-RO, ro, en-US, en",
  "sv-SE, sv, en-US, en",
  "ja-JP, ja, en-US, en",
  "ko-KR, ko, en-US, en",
  "zh-CN, zh, en-US, en",
];

/** "ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11 vs_5_0 ps_5_0, D3D11)"
 *  is what the page sees; the card's name is what a person picks by. */
export function gpuName(renderer: string): string {
  const metal = /Metal Renderer: ([^,]+)/.exec(renderer);
  if (metal) {
    return metal[1];
  }
  const d3d = /^ANGLE \([^,]+, (.+?) (?:Direct3D|\(0x)/.exec(renderer);
  return d3d ? d3d[1] : renderer;
}

export function languageName(tag: string, uiLang: string): string {
  try {
    const name = new Intl.DisplayNames([uiLang], { type: "language" }).of(tag);
    return name && name !== tag ? `${tag} — ${name}` : tag;
  } catch {
    return tag;
  }
}

/** Every IANA zone the WebView knows, for the timezone box's suggestions. */
export const TIME_ZONES: string[] = (() => {
  try {
    return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone");
  } catch {
    return [];
  }
})();

/** The OS this computer runs, as a persona's `os` starts: "macOS" or
 *  "Windows"; null elsewhere. Read from the webview, which is WKWebView on a
 *  Mac and WebView2 on Windows, so it names the real machine.
 *
 *  A machine of another OS is caught: on demo.fingerprint.com on 24.10.2026 a
 *  Windows profile on a Mac and a macOS profile on Windows were both flagged as
 *  an anti-detect browser, the same profiles on their own OS were not. So new
 *  profiles get this OS's machines, they come first in the list, and picking
 *  another says why not (catalogue::pick_weighted_on does the same in bulk). */
export function hostOs(): string | null {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  if (/Macintosh|Mac OS X/.test(ua)) {
    return "macOS";
  }
  if (/Windows/.test(ua)) {
    return "Windows";
  }
  return null;
}

export const HOST_OS = hostOs();
export const osOf = (p: Persona) => p.os.split(" ")[0];
export const foreign = (p: Persona) => HOST_OS !== null && osOf(p) !== HOST_OS;

/** Pick a machine the way the bulk path does: at random, but weighted.
 *
 * The list arrives sorted by how common each machine is, and the default used
 * to be `personas[0]` — the most common one. Which sounds right and is the one
 * thing this catalogue exists to prevent: every profile made from this dialog
 * came out on the same Iris Xe, so every account on the machine shared a GPU, a
 * screen, a font list and an audio latency.
 *
 * Weighted rather than uniform, because the crowd is the point in the other
 * direction too: a profile claiming a machine one person in a thousand owns is
 * conspicuous on its own. Mirrors catalogue::pick_weighted, including
 * normalising against the catalogue's own total. */
export function pickWeighted(list: Persona[], random: () => number = Math.random): string | undefined {
  if (list.length === 0) {
    return undefined;
  }
  const total = list.reduce((sum, p) => sum + (p.weight || 0), 0);
  if (total <= 0) {
    return list[0]?.id;
  }
  let cursor = random() * total;
  for (const p of list) {
    cursor -= p.weight || 0;
    if (cursor < 0) {
      return p.id;
    }
  }
  return list[list.length - 1]?.id;
}

/** 新环境默认分到的机型：本机系统、尚未被其他环境使用的机型里按权重抽一台；都用过了再从
 *  本机系统的全部机型里抽（一台机型一个环境，直到用完）。 */
export function defaultPersona(personas: Persona[], takenIds: Iterable<string>, random: () => number = Math.random): string {
  const taken = new Set(takenIds);
  const here = personas.filter((x) => !foreign(x));
  const pool = here.length ? here : personas;
  const fresh = pool.filter((x) => !taken.has(x.id));
  return pickWeighted(fresh.length ? fresh : pool, random) ?? "";
}
