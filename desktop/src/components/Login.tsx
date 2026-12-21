// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { Brand } from "./Brand";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { RecoveryFlow } from "./RecoveryFlow";
import { ServerSetup } from "./ServerSetup";
import { AuthSteps } from "./AuthSteps";
import { api, type LoginOutcome, type QuickUnlockStatus, type Shell } from "../api";
import { classifyAuthFailure } from "../workspace/authFlow";

export function Login({
  onSuccess,
  onEnrol,
  onSignup,
  onLocal,
  unlockFor,
  awaitingKey,
  lastEmail,
  version,
  onHold,
}: {
  /** 登录已成功、正在询问是否开启快速登录时为 true：请 App 先别离开登录页。 */
  onHold?: (hold: boolean) => void;
  /** This build's version, shown under the name (Brand). */
  version?: string;
  onSuccess: () => void;
  /** There is no registration form, so the only way to a first account is an
   *  invitation — and this screen is where someone holding one arrives. */
  onEnrol: () => void;
  /** No account anywhere yet. Only useful against a server that takes open
   *  sign-ups, which most will not — the screen behind this asks before it
   *  offers a form. */
  onSignup: () => void;
  /// Called after the server has been forgotten and the shell is local again.
  onLocal: () => void;
  /** Set when the session is alive but the organisation key is not: the app was
   *  restarted, and the key lives in memory for exactly as long as the process
   *  that holds it. This is the same form doing a different job — the password
   *  is what the key is derived from, so there is nothing else it could be. */
  unlockFor?: string | null;
  /** …except when there is no key on the server either, and then a password is
   *  not a slower way in but no way in. See below. */
  awaitingKey?: boolean;
  /** Who signed in here last, whether or not this is an unlock.
   *
   *  The shell has always remembered it and only the unlock screen used it, so
   *  an ordinary sign-in after a session ran out asked for an address the
   *  application could have filled in — twelve hours is short enough that this
   *  is the commonest way anyone ever sees this screen. */
  lastEmail?: string | null;
}) {
  const [email, setEmail] = useState(unlockFor ?? lastEmail ?? "");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /// Whether the last look found the key still missing, so the button can say
  /// that it looked.
  const [waited, setWaited] = useState(false);
  // The organisation wants a code: the password was right, and this is the
  // challenge to answer it against.
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState("");
  // The verification code the person letting us in will ask for, computed
  // from the key this machine made (crypto::verify_code).
  const [ownCode, setOwnCode] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (!awaitingKey) return;
    void api.ownVerifyCode().then(setOwnCode, () => setOwnCode(null));
  }, [awaitingKey]);
  const { t, resolved, say } = useI18n();
  // "Forgot password?" (docs/25): a screen of its own while it lasts.
  const [recovering, setRecovering] = useState(false);
  // 目标服务器始终显示（docs/27 A15）：登录页自己读一次 Shell，不需要 App 多传参数。
  const [server, setServer] = useState<string | null>(null);
  // 服务器是否开放注册（只用于说明，注册页自己还会再问一次）。
  const [openSignup, setOpenSignup] = useState<boolean | null>(null);
  useEffect(() => {
    void api.shell().then(
      (s) => {
        setServer(s.server_url);
        if (s.server_url) {
          void api.serverInfo(s.server_url).then((i) => setOpenSignup(i ? !!i.open_signup : null), () => setOpenSignup(null));
        }
      },
      () => setServer(null),
    );
  }, []);
  // 「更换服务器」：在本页内换成服务器设置，设置成功后按新的 Shell 重新进入登录。
  const [changingServer, setChangingServer] = useState(false);
  // 等待密钥时最近一次核对的时间，让用户知道自动检查确实在进行。
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  // 上一次失败是否已清掉秘密输入（凭据被拒）；用于告诉用户为何密码框空了。
  const [cleared, setCleared] = useState(false);

  // ---- 快速登录（Touch ID / Windows Hello，src-tauri/src/biometric.rs）----
  // 本机能否快速登录、为哪个账户开着；null 表示还没问到。
  const [quick, setQuick] = useState<QuickUnlockStatus | null>(null);
  useEffect(() => {
    void api.quickUnlockStatus().then(setQuick, () => setQuick(null));
  }, []);
  // 当前这次二次验证是快速登录发起的：密码在 Rust 里，界面上不需要也没有密码。
  const [viaQuick, setViaQuick] = useState(false);
  // 密码登录成功后询问是否开启快速登录：此时密码还在手里，开启不必再输一次。
  const [offer, setOffer] = useState(false);
  // 打开登录页时自动弹一次本人验证；取消后不再自动弹，免得反复打扰。
  const autoTried = useRef(false);
  const quickEmail = quick?.available ? quick.email : null;
  const method = quick?.kind ? t(`quick.kind.${quick.kind}`) : "";
  // 解锁时只认同一个账户；普通登录时按快速登录记住的账户登录。
  const showQuick = !!quickEmail && !challenge && (!unlockFor || unlockFor === quickEmail);
  const offerDeclinedKey = (address: string) => `xiumbrowser.quickOffer.declined.v1:${address.trim().toLowerCase()}`;

  /** 登录（或二次验证）完成后的共同收尾；返回 false 表示还停在本页。 */
  const finish = async (outcome: LoginOutcome, password: string | null): Promise<boolean> => {
    if (outcome.must_enrol_totp) {
      // Told, not blocked: the sign-in stands, and Settings has the
      // enrolment. Locking people out the day a policy changes is how
      // policies get turned off.
      sessionStorage.setItem("xiumbrowser.mustEnrolTotp", "1");
    }
    // Unlocking is not the same as signing in, and it is only the second one
    // that this call finishing means. A member whose key has not been handed
    // over signs in perfectly and unlocks nothing — so before reporting
    // success, ask what the shell now holds. Without this the screen simply
    // reappeared, blank, after a password that was in fact correct, which
    // reads as the button not working.
    if (unlockFor) {
      const after = await api.shell();
      if (!after.org_key_ready) {
        setError(t("auth.stillNoKey"));
        return false;
      }
    }
    // 用密码登录成功，本机支持快速登录、这个账户还没开、也没说过「以后再说」：先问一句再进去。
    if (password !== null && quick?.available && quick.email?.toLowerCase() !== email.trim().toLowerCase()) {
      let declined = false;
      try {
        declined = localStorage.getItem(offerDeclinedKey(email)) === "1";
      } catch {
        declined = false;
      }
      if (!declined) {
        onHold?.(true);
        setOffer(true);
        return false;
      }
    }
    onSuccess();
    return true;
  };

  /** 用快速登录：系统弹出本人验证，通过后 Rust 用钥匙串里的密码登录。 */
  const quickSignIn = async () => {
    if (!quickEmail) {
      return;
    }
    setBusy(true);
    setError(null);
    setCleared(false);
    setEmail(quickEmail);
    try {
      const outcome = await api.quickUnlockLogin(t("quick.reasonSignIn"));
      if (outcome.challenge) {
        // 组织要求验证码：密码留在 Rust 里，这里只要验证码。
        setViaQuick(true);
        setChallenge(outcome.challenge);
        setCode("");
        return;
      }
      await finish(outcome, null);
    } catch (e) {
      const code = (e as { code?: string } | null)?.code;
      if (code === "err.quickUnlockCancelled") {
        // 用户自己取消：安静地留在密码框。
        return;
      }
      if (code === "err.quickUnlockStale") {
        // 已存的密码失效，Rust 已关掉快速登录；刷新状态，按钮随之消失。
        void api.quickUnlockStatus().then(setQuick, () => {});
      }
      // 带代码的错误来自本机（状态码为 0），按代码给出说明；不能当成网络不通。
      if (code) {
        setError(say(e));
      } else {
        setError(classifyAuthFailure(e, "password").kind === "network" ? t("flow.failNetwork") : say(e));
      }
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!showQuick || autoTried.current || awaitingKey) {
      return;
    }
    autoTried.current = true;
    void quickSignIn();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showQuick, awaitingKey]);

  /** 「开启」：用刚验证过的密码开启快速登录；失败不挡登录，只是这次没开成。 */
  const acceptOffer = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.quickUnlockEnable(password, t("quick.reasonEnable"));
      setPassword("");
      onSuccess();
    } catch (e) {
      const code = (e as { code?: string } | null)?.code;
      if (code === "err.quickUnlockCancelled") {
        // 取消了本人验证：留在询问页，可以再点一次或选「以后再说」。
        return;
      }
      setError(say(e));
    } finally {
      setBusy(false);
    }
  };

  /** 「以后再说」：记住这个账户不再自动询问（设置里随时可以开）。 */
  const declineOffer = () => {
    try {
      localStorage.setItem(offerDeclinedKey(email), "1");
    } catch {
      // 存不下也无妨，下次再问一次而已。
    }
    setPassword("");
    onSuccess();
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setCleared(false);
    try {
      const outcome = challenge
        ? viaQuick
          ? await api.quickUnlockLoginTotp(challenge, code)
          : await api.loginTotp(email, password, challenge, code)
        : await api.login(email, password);
      if (outcome.challenge) {
        setChallenge(outcome.challenge);
        setCode("");
        return;
      }
      await finish(outcome, viaQuick ? null : password);
    } catch (e) {
      // The server answers identically for an unknown address and a wrong
      // password, so this message must not distinguish them either — saying
      // "no such user" here would undo that. A refusal by the organisation's
      // address list is a different thing and says so.
      //
      // Only a refusal of the credentials is "wrong password", though. Until
      // 0.5.2 everything was: a server that could not be reached, and the
      // refusal of an organisation key older than this machine has used,
      // both read as a mistyped password to somebody who had typed it right.
      const err = e as { code?: string; status?: number; message?: string } | null;
      // 被拒绝的秘密不留在内存里：错的密码或验证码清掉，邮箱与服务器保留；
      // 网络类失败什么都不清，直接再按一次即可（docs/27 A15）。
      const verdict = classifyAuthFailure(e, challenge ? "code" : "password");
      if (verdict.clearSecret) {
        if (challenge) {
          setCode("");
        } else {
          setPassword("");
        }
        setCleared(true);
      }
      if (verdict.kind === "network") {
        setError(t("flow.failNetwork"));
      } else if (err?.status === 401) {
        setError(challenge ? t("auth.wrongCode") : t("auth.wrong"));
      } else if (err?.code || err?.message) {
        // Every refusal with a code has a sentence of its own. Until 0.10.2 only
        // two were looked up here, and the sign-in throttle (too_many_sign_ins,
        // 12.12) reached a tester on 18.12 as "Request failed (403)." after
        // eight wrong passwords, which read as the server being broken.
        setError(say(e));
      } else {
        setError(challenge ? t("auth.wrongCode") : t("auth.wrong"));
      }
    } finally {
      setBusy(false);
    }
  };

  /** Out of a screen that had no way out.
   *
   *  Every other state here offers three doors and an escape hatch; the unlock
   *  state offered one button, and for the member waiting on a key it was a
   *  button that could not work. Signing out is the honest exit: it drops the
   *  session and lands on the sign-in screen, which does have the rest. */
  const signOut = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.logout();
    } finally {
      setBusy(false);
      onSuccess();
    }
  };

  /** Whether the wait is over.
   *
   *  Two ways it can be, and the second is the one worth naming: the key having
   *  appeared on the server does not put it in this process. It is sealed to a
   *  public key whose private half only this password opens, so what follows is
   *  the unlock form — which is the screen behind this one, and reached by
   *  `awaiting_key` going false. Waiting for `org_key_ready` alone would wait
   *  for ever. */
  const arrived = (s: Shell) => s.org_key_ready || !s.awaiting_key;

  /** Ask again, by hand.
   *
   *  The key arrives from somebody else's machine at a moment nobody here can
   *  predict. The poll below covers the ordinary case; this button is for the
   *  person who has just been told on the phone that it has been sent and does
   *  not want to wait ten more seconds — and it answers, rather than appearing
   *  to do nothing, which is what makes a button nobody presses twice. */
  const recheck = async () => {
    setBusy(true);
    setError(null);
    setWaited(false);
    try {
      if (arrived(await api.shell())) {
        onSuccess();
        return;
      }
      setCheckedAt(Date.now());
      setWaited(true);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  /** And without being asked, while this screen is the one on show.
   *
   *  The rest of the application polls the shell every five seconds; that poll
   *  lives behind the sign-in and does not run here. So somebody waiting for a
   *  colleague to press a button would sit in front of a screen that had
   *  already stopped being true — the key handed over, and nothing on this
   *  machine noticing until they tried something. Ten seconds, and only in this
   *  state: everywhere else this component makes no requests at all. */
  useEffect(() => {
    if (!awaitingKey) return;
    const timer = setInterval(() => {
      void api.shell().then((s) => {
        setCheckedAt(Date.now());
        if (arrived(s)) {
          onSuccess();
        }
      }, () => {});
    }, 10_000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [awaitingKey]);

  const goLocal = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.disconnectServer();
      onLocal();
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  };

  /** Enrolled, and holding nothing — waiting on somebody else.
   *
   *  A separate screen rather than a sentence above the password box, because
   *  the password box is the mistake. What this person has to do is not on this
   *  machine at all: an owner opens Users and presses "Give the key", which
   *  seals it to the public key published at enrolment. Until then there is
   *  nothing here to type, and every field offered is a field that will be
   *  filled in and rejected.
   *
   *  So: what is happening, who has to act, and the two things that are
   *  genuinely theirs to do — look again, or leave. */
  if (awaitingKey) {
    return (
      <div className="login">
        <Brand version={version} />
        {unlockFor && <p className="center">{unlockFor}</p>}
        {/* First, because it is the one thing on this screen the person can
            do something with: say it to whoever invited them. */}
        {ownCode && (
          <div className="center" style={{ margin: "var(--s-2) 0" }}>
            <div className="small">{t("auth.verifyCodeIs")}</div>
            <div className="mono" style={{ fontSize: 26, letterSpacing: 2, margin: "var(--s-1) 0", userSelect: "all" }}>
              {ownCode}
            </div>
            <div className="hint small">{t("auth.verifyCodeWhy")}</div>
          </div>
        )}
        {ownCode === null && <p className="hint small center">{t("auth.verifyCodeAfterSignIn")}</p>}
        {/* 已注册 → 等待放行 → 解锁：用户所在的是第二步，要做的事在别人那里。放在验证码下方，「上方验证码」才指得对。 */}
        <AuthSteps order={["account", "key", "unlock"]} current="key" server={server} next={t("flow.nextKeyWait")} />
        <p className="warn small center">{t("auth.awaitingKey")}</p>
        <p className="muted small center">{t("flow.keyWho")}</p>
        <p className="muted small center" aria-live="polite">
          {checkedAt
            ? t("flow.lastChecked", { time: new Date(checkedAt).toLocaleTimeString(resolved, { hour: "2-digit", minute: "2-digit", second: "2-digit" }), s: 10 })
            : t("flow.autoCheck", { s: 10 })}
        </p>
        {error && <p className="error center">{error}</p>}
        {waited && <p className="hint">{t("auth.stillWaiting")}</p>}
        <button type="button" className="primary" disabled={busy} onClick={() => void recheck()}>
          {busy ? t("auth.rechecking") : t("auth.recheck")}
        </button>
        <button type="button" className="alt" disabled={busy} onClick={() => void signOut()}>
          {t("app.signOut")}
        </button>
        <button type="button" className="quiet" disabled={busy} onClick={goLocal}>
          {t("auth.workLocally")}
        </button>
        <p className="hint">{t("auth.workLocallyNote")}</p>
      </div>
    );
  }

  if (offer) {
    // 密码登录已经成功，这里只多问一句；两个按钮都会进入应用。
    return (
      <div className="login">
        <Brand version={version} />
        <h2 className="center quickOfferTitle">{t("quick.offerTitle", { method })}</h2>
        <p className="muted small center">{t("quick.offerBody", { method })}</p>
        {error && <p className="error" role="alert">{error}</p>}
        <button type="button" className="primary" disabled={busy} autoFocus onClick={() => void acceptOffer()}>
          {t("quick.offerYes")}
        </button>
        <button type="button" className="quiet" disabled={busy} onClick={declineOffer}>
          {t("quick.offerNo")}
        </button>
      </div>
    );
  }

  if (changingServer) {
    // 换服务器沿用首次设置页；新地址保存成功后按新的 Shell 重新判断该显示哪一屏。
    return (
      <ServerSetup
        version={version}
        onDone={() => {
          setChangingServer(false);
          onSuccess();
        }}
        onSignup={onSignup}
        onEnrol={onEnrol}
        onLocal={onLocal}
        lastServer={server}
        lastEmail={email || lastEmail}
        onBack={() => setChangingServer(false)}
      />
    );
  }

  if (recovering) {
    return (
      <RecoveryFlow
        initialEmail={email}
        version={version}
        onDone={onSuccess}
        onBack={() => setRecovering(false)}
      />
    );
  }

  return (
    <form className="login" onSubmit={submit}>
      <Brand version={version} />
      {/* 有二次验证时分两步：密码已通过 → 验证码；解锁是「已注册、已放行」之后的最后一步。 */}
      <AuthSteps
        order={challenge ? ["password", "code"] : unlockFor ? ["account", "key", "unlock"] : ["password"]}
        current={challenge ? "code" : unlockFor ? "unlock" : "password"}
        server={server}
        onChangeServer={unlockFor || challenge ? undefined : () => setChangingServer(true)}
        next={challenge ? t("flow.nextCode") : unlockFor ? t("flow.nextUnlock") : t("flow.nextPassword")}
      />
      {unlockFor && <p className="muted center">{t("auth.unlockWhy")}</p>}
      {showQuick && (
        <>
          <button type="button" className="primary quickUnlock" disabled={busy} onClick={() => void quickSignIn()}>
            <QuickIcon />
            {t(unlockFor ? "quick.unlock" : "quick.signIn", { method })}
          </button>
          <p className="hint small center">{quickEmail}</p>
          <div className="quickDivider" role="separator">
            <span>{t("quick.orPassword")}</span>
          </div>
        </>
      )}
      <input
        type="email"
        placeholder={t("auth.email")}
        value={email}
        autoFocus
        onChange={(e) => setEmail(e.target.value)}
      />
      {!viaQuick && <input
        type="password"
        placeholder={t("auth.password")}
        value={password}
        autoComplete="current-password"
        disabled={challenge !== null}
        onChange={(e) => setPassword(e.target.value)}
      />}
      {cleared && !challenge && <p className="hint small">{t("flow.secretCleared")}</p>}
      {challenge && (
        <>
          <p className="muted center small">{t("auth.codeWhy")}</p>
          <input
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder={t("auth.code")}
            value={code}
            autoFocus
            maxLength={6}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
          />
        </>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {/* 有快速登录按钮时它才是主操作，密码登录退为次要样式，避免两个实心按钮并列。 */}
      <button type="submit" className={showQuick ? "alt" : undefined} disabled={busy || !email || (!password && !viaQuick) || (challenge !== null && code.length !== 6)}>
        {busy ? t("auth.signingIn") : challenge ? t("auth.confirmCode") : unlockFor ? t("auth.unlock") : t("auth.signIn")}
      </button>
      {challenge && (
        <button type="button" className="quiet" onClick={() => { setChallenge(null); setCode(""); setError(null); setViaQuick(false); }}>
          {t("ui.cancel")}
        </button>
      )}
      {!challenge && (
        <button type="button" className="quiet" disabled={busy} onClick={() => setRecovering(true)}>
          {t("rf.forgot")}
        </button>
      )}
      {!unlockFor && (
        <>
          {/* Two doors, and they are not the same one. An invitation joins a
              team that exists; a sign-up makes a new one. Someone who picks
              the wrong one ends up owning an organisation of one and wondering
              where their colleague's profiles went. */}
          <button type="button" className="alt" onClick={onEnrol}>
            {t("enrol.have")}
          </button>
          <button type="button" className="alt" onClick={onSignup}>
            {t("signup.start")}
          </button>
          {/* 服务器允许的注册方式，提前说明，免得点进去才发现只能受邀加入。 */}
          {openSignup !== null && <p className="hint">{openSignup ? t("flow.signupOpen") : t("flow.signupInviteOnly")}</p>}
          {/* The way back out, and it was missing.

              api.disconnectServer() has existed all along — and lived in
              Settings, which is behind the sign-in. So an operator who
              connected to a server once and then wanted to work alone was
              looking at the escape hatch through the door it opens. This screen
              was a dead end: sign in, join a team, or start one.

              Solo is what the README calls the default and it genuinely is —
              a fresh install with no server has never asked for an account. The
              bug was that team mode was a one-way door. */}
          <button type="button" className="quiet" onClick={goLocal} disabled={busy}>
            {t("auth.workLocally")}
          </button>
          <p className="hint">{t("auth.workLocallyNote")}</p>
        </>
      )}
      {/* And out of the unlock state too, for the same argument one comment up.
          Unlocking has exactly one button, and somebody who cannot remember the
          password behind it — or who is waiting on a key against an older
          server that cannot say so — was left with a form and no way past it. */}
      {unlockFor && (
        <>
          <button type="button" className="alt" disabled={busy} onClick={() => void signOut()}>
            {t("app.signOut")}
          </button>
          <button type="button" className="quiet" onClick={goLocal} disabled={busy}>
            {t("auth.workLocally")}
          </button>
        </>
      )}
    </form>
  );
}

/** 快速登录按钮上的指纹图标（线条风格与 Icon.tsx 一致）。 */
function QuickIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 11v3a8 8 0 0 1-1.2 4.2" />
      <path d="M8.5 9.5A3.5 3.5 0 0 1 15.5 11v1.5a12 12 0 0 1-.6 3.8" />
      <path d="M5.6 7.5A7.5 7.5 0 0 1 19.5 11v1a16 16 0 0 1-.4 3.5" />
      <path d="M5 11v1.5a7 7 0 0 1-.8 3.2" />
      <path d="M8.4 13.5a9 9 0 0 1-1.6 5.2" />
      <path d="M8.2 4.2A9.5 9.5 0 0 1 17 5.3" />
    </svg>
  );
}
