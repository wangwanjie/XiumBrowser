// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useState } from "react";
import { api, type QuickUnlockStatus } from "../api";
import { useI18n } from "../i18n";

/** 设置 → 账户里的「使用 Touch ID / Windows Hello 快速登录」开关。
 *
 *  本机不支持时整段不显示。开启要先输入账户密码：Rust 在本机核对（打开自己的私钥，
 *  不新开会话），再弹一次本人验证，然后把密码存进钥匙串（src-tauri/src/biometric.rs）。
 *  密码框就地展开，而不是用 useAsk 的提示框：那里会去掉首尾空格，密码不能这样处理。 */
export function QuickUnlockSetting() {
  const { t, say } = useI18n();
  const [status, setStatus] = useState<QuickUnlockStatus | null>(null);
  const [asking, setAsking] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void api.quickUnlockStatus().then(setStatus, () => setStatus(null));
  }, []);

  if (!status?.available) {
    return null;
  }
  const method = status.kind ? t(`quick.kind.${status.kind}`) : "";
  const on = !!status.email;

  const enable = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setStatus(await api.quickUnlockEnable(password, t("quick.reasonEnable")));
      setAsking(false);
      setPassword("");
    } catch (err) {
      // 取消本人验证不算错误，留在原处可以再点一次。
      if ((err as { code?: string } | null)?.code !== "err.quickUnlockCancelled") {
        setError(say(err));
      }
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await api.quickUnlockDisable());
    } catch (err) {
      setError(say(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="quickUnlockSetting" style={{ marginBottom: "var(--s-3)" }}>
      <label className="row" style={{ gap: 8, margin: "var(--s-3) 0 0" }}>
        <input
          type="checkbox"
          style={{ width: 14, height: 14, accentColor: "var(--accent)" }}
          checked={on || asking}
          disabled={busy}
          onChange={(e) => {
            setError(null);
            if (e.target.checked) {
              setAsking(true);
            } else if (asking) {
              setAsking(false);
              setPassword("");
            } else {
              void disable();
            }
          }}
        />
        <span>{t("quick.setting", { method })}</span>
      </label>
      {on && <p className="hint small">{t("quick.onFor", { email: status.email ?? "" })}</p>}
      <p className="hint">{t("quick.settingHint", { method })}</p>
      {asking && !on && (
        <form className="row" style={{ gap: 8, margin: "var(--s-2) 0" }} onSubmit={enable}>
          <input
            type="password"
            autoFocus
            autoComplete="current-password"
            placeholder={t("auth.password")}
            aria-label={t("quick.enableAsk")}
            title={t("quick.enableAsk")}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            style={{ flex: 1 }}
          />
          <button type="submit" className="primary" disabled={busy || !password}>
            {t("quick.turnOn")}
          </button>
        </form>
      )}
      {asking && !on && <p className="hint small">{t("quick.enableAsk")}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}
