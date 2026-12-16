// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useState } from "react";
import { api, type RecoveryStep } from "../api";
import { useI18n } from "../i18n";
import { Brand } from "./Brand";
import { CodeReveal } from "./RecoveryKey";
import { AuthSteps, RevealToggle } from "./AuthSteps";
import { classifyAuthFailure, recoverySteps, splitRemaining, waitClock } from "../workspace/authFlow";

/** 界面阶段到步骤条 id 的对应（workspace/authFlow.ts recoverySteps）。 */
const STEP_OF: Record<Stage, string> = { key: "recoveryKey", code: "verify", wait: "wait", password: "newPassword", done: "done" };

type Stage = "key" | "code" | "wait" | "password" | "done";

/** "Forgot password?" (docs/25).
 *
 *  The address and the recovery key; then whatever second step the server
 *  chose -- the authenticator code, an emailed code, or a 24-hour wait the
 *  team's owner and admins are told about and can cancel; then a new password.
 *  The key is spent by the recovery, so the last screen shows its successor,
 *  once, before signing in. */
export function RecoveryFlow({
  initialEmail,
  version,
  onDone,
  onBack,
}: {
  initialEmail: string;
  version?: string;
  onDone: () => void;
  onBack: () => void;
}) {
  const { t, say, resolved } = useI18n();
  const [stage, setStage] = useState<Stage>("key");
  const [email, setEmail] = useState(initialEmail);
  const [key, setKey] = useState("");
  const [step, setStep] = useState<RecoveryStep | null>(null);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [newKey, setNewKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 恢复密钥默认遮住（docs/27 A15「秘密值受保护」），需要核对时可临时显示。
  const [showKey, setShowKey] = useState(false);
  // 等待阶段：最近一次核对时间与用于倒计时的当前时间。
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());

  const advance = (s: RecoveryStep) => {
    setStep(s);
    setCode("");
    setStage(s.ready ? "password" : s.factor === "wait" ? "wait" : "code");
  };

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      const err = e as { code?: string } | null;
      setError(say(e));
      // 被拒绝的秘密清掉；网络类失败保留，直接重试。邮箱始终保留。
      if (classifyAuthFailure(e, stage === "key" ? "key" : "code").clearSecret) {
        if (stage === "key") {
          setKey("");
        } else if (stage === "code") {
          setCode("");
        }
      }
      // A cancelled or lapsed attempt cannot be continued: back to the key.
      if (err?.code === "err.recoveryClosed") setStage("key");
    } finally {
      setBusy(false);
    }
  };

  // The wait is polled once a minute while this screen is open.
  useEffect(() => {
    if (stage !== "wait") return;
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    const timer = setInterval(() => {
      void api.recoveryPoll().then((s) => {
        setCheckedAt(Date.now());
        advance(s);
      }, (e) => {
        setError(say(e));
        setStage("key");
      });
    }, 60_000);
    return () => {
      clearInterval(timer);
      clearInterval(tick);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage]);

  const leave = async () => {
    await api.recoveryAbandon().catch(() => {});
    onBack();
  };

  // 可恢复时间：本地绝对时间 + 时区 + 剩余时长（docs/27a「恢复」）。
  const clock = waitClock(step?.ready_at, now, resolved);
  const when = clock ? `${clock.absolute}${clock.zone ? ` (${clock.zone})` : ""}` : "";
  const left = clock ? splitRemaining(clock.remainingMs) : null;
  const next =
    stage === "key"
      ? t("flow.nextRecoveryKey")
      : stage === "code"
        ? step?.factor === "totp"
          ? t("flow.nextCode")
          : t("flow.nextLetter", { email })
        : stage === "wait"
          ? t("flow.nextWait")
          : stage === "password"
            ? t("flow.nextNewPassword")
            : t("flow.nextSaveKey");

  return (
    <form className="login" onSubmit={(e) => e.preventDefault()}>
      <Brand version={version} />
      <h3 className="center" style={{ margin: 0 }}>{t("rf.title")}</h3>
      <AuthSteps order={recoverySteps(step?.factor ?? null)} current={STEP_OF[stage]} next={next} />

      {stage === "key" && (
        <>
          <p className="muted small center">{t("rf.keyWhy")}</p>
          <input type="email" placeholder={t("auth.email")} value={email} onChange={(e) => setEmail(e.target.value)} />
          <textarea
            className="mono"
            rows={3}
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            placeholder="xxxx-xxxx-xxxx-…"
            value={key}
            autoFocus
            // 遮住输入：WebKit 的 text-security 对 textarea 有效（WKWebView 与 WebView2 均支持）。
            style={showKey ? undefined : ({ WebkitTextSecurity: "disc" } as React.CSSProperties)}
            onChange={(e) => setKey(e.target.value)}
          />
          <div className="center">
            <RevealToggle shown={showKey} onToggle={() => setShowKey((v) => !v)} />
          </div>
          <button
            type="submit"
            disabled={busy || !email || key.replace(/[^0-9a-z]/gi, "").length < 52}
            onClick={() => void run(async () => advance(await api.recoveryStart(email, key, resolved)))}
          >
            {busy ? t("ck.working") : t("rf.continue")}
          </button>
          <p className="hint small">{t("rf.noKey")}</p>
        </>
      )}

      {stage === "code" && step && (
        <>
          <p className="muted small center">{step.factor === "totp" ? t("rf.totpWhy") : t("rf.emailWhy", { email })}</p>
          <input
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder={t("auth.code")}
            value={code}
            autoFocus
            maxLength={6}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
          />
          <button type="submit" disabled={busy || code.length !== 6} onClick={() => void run(async () => advance(await api.recoveryVerify(code)))}>
            {busy ? t("ck.working") : t("auth.confirmCode")}
          </button>
        </>
      )}

      {stage === "wait" && (
        <>
          <p className="warn small center">{t("rf.waitWhy", { when })}</p>
          {left && !clock?.done && <p className="center small">{t("flow.waitLeft", { h: left.h, m: left.m })}</p>}
          {/* 已完成的步骤与等待原因分开写：密钥已通过，剩下的是团队管理员可取消的等待期。 */}
          <p className="muted small center">{t("flow.waitDoneSoFar")}</p>
          <p className="hint small">{t("rf.waitNote")}</p>
          <p className="muted small center" aria-live="polite">
            {checkedAt
              ? t("flow.lastChecked", { time: new Date(checkedAt).toLocaleTimeString(resolved, { hour: "2-digit", minute: "2-digit" }), s: 60 })
              : t("flow.autoCheck", { s: 60 })}
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const s = await api.recoveryPoll();
                setCheckedAt(Date.now());
                setNow(Date.now());
                advance(s);
              })
            }
          >
            {busy ? t("auth.rechecking") : t("auth.recheck")}
          </button>
        </>
      )}

      {stage === "password" && (
        <>
          <p className="muted small center">{t("rf.passwordWhy")}</p>
          <input type="password" autoComplete="new-password" placeholder={t("rf.newPassword")} value={password} autoFocus onChange={(e) => setPassword(e.target.value)} />
          <input type="password" autoComplete="new-password" placeholder={t("rf.repeat")} value={again} onChange={(e) => setAgain(e.target.value)} />
          {password.length > 0 && password.length < 8 && <p className="hint small">{t("rf.short")}</p>}
          {again.length > 0 && again !== password && <p className="hint small">{t("rf.mismatch")}</p>}
          <button
            type="submit"
            disabled={busy || password.length < 8 || password !== again}
            onClick={() =>
              void run(async () => {
                const r = await api.recoveryFinish(password);
                setNewKey(r.code);
                setStage("done");
              })
            }
          >
            {busy ? t("ck.working") : t("rf.setPassword")}
          </button>
        </>
      )}

      {stage === "done" && newKey && (
        <>
          <p className="center">{t("rf.doneWhy")}</p>
          <CodeReveal compact code={newKey} email={email} onDone={onDone} />
        </>
      )}

      {error && <p className="error" role="alert">{error}</p>}
      {stage !== "done" && (
        <button type="button" className="quiet" disabled={busy} onClick={() => void leave()}>
          {t("flow.cancelRecovery")}
        </button>
      )}
    </form>
  );
}
