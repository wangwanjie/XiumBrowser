// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useI18n } from "../i18n";

/** 应用图标里的 X（assets/src/icon.svg）：靛蓝与青色两片切面交叉，中间一枚白色菱形。
 *  品牌只在侧栏与登录页使用完整 X（docs/27a §5），其余界面保持干净底色。
 *  颜色取自令牌 --brand-*，与图标同源。 */
export function BrandMark({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="100 100 824 824" aria-hidden="true" className="brandMark">
      <rect x="100" y="100" width="824" height="824" rx="185" fill="var(--brand-ink)" />
      <path d="M330 300 L420 300 L694 724 L604 724 Z" fill="var(--brand-indigo)" />
      <path d="M604 300 L694 300 L420 724 L330 724 Z" fill="var(--brand-cyan)" />
      <path d="M512 442 L557 512 L512 582 L467 512 Z" fill="#FFFFFF" />
    </svg>
  );
}

/** The name at the top of every screen before signing in, with the version
 *  under it.
 *
 *  The version is there for the screenshot someone sends when they are stuck.
 *  A member waiting to be let in had no verification code on her screen
 *  (14.10.2026), and the only way to tell she was on a build from before the
 *  code existed was to recognise the wording of an old sentence. */
export function Brand({ version }: { version?: string }) {
  const { t } = useI18n();
  return (
    <>
      <div className="loginMark">
        <BrandMark size={48} />
      </div>
      <h1>XiumBrowser</h1>
      {version && <p className="loginVersion">{t("auth.version", { version })}</p>}
    </>
  );
}
