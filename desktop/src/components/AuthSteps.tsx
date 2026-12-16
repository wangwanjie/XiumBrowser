// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useI18n, type Key } from "../i18n";
import { stepStates } from "../workspace/authFlow";

/** 每一步对应的名称键。步骤 id 与 workspace/authFlow.ts 中的顺序一致。 */
const STEP_LABEL: Record<string, Key> = {
  password: "flow.sPassword",
  code: "flow.sCode",
  account: "flow.sAccount",
  key: "flow.sKey",
  unlock: "flow.sUnlock",
  invite: "flow.sInvite",
  letter: "flow.sLetter",
  setPassword: "flow.sSetPassword",
  recoveryKey: "flow.sRecoveryKey",
  verify: "flow.sVerify",
  wait: "flow.sWait",
  newPassword: "flow.sNewPassword",
  done: "flow.sDone",
};

/** 登录前各流程顶部的进度条（docs/27 A15）：第几步、已完成哪些、下一动作是什么。
 *
 *  只负责展示；步骤推进仍由各流程自己的状态决定。`next` 写清这一步要用户做什么，
 *  `server` 始终显示目标服务器，并在可切换时给出入口。 */
export function AuthSteps({
  order,
  current,
  next,
  server,
  onChangeServer,
}: {
  order: string[];
  current: string;
  next?: string;
  server?: string | null;
  onChangeServer?: () => void;
}) {
  const { t } = useI18n();
  const steps = stepStates(order, current);
  const at = Math.max(0, order.indexOf(current));
  return (
    <div className="authSteps">
      {server && (
        <div className="authServer small">
          {/* 地址用 bdi 隔离，阿拉伯文界面下仍从左到右显示。 */}
          <span className="muted">{t("flow.server")} </span>
          <bdi className="mono">{server}</bdi>
          {onChangeServer && (
            <button type="button" className="authLink" onClick={onChangeServer}>
              {t("flow.changeServer")}
            </button>
          )}
        </div>
      )}
      {order.length > 1 && (
        <>
          <div className="authStepOf small muted">{t("flow.stepOf", { n: at + 1, total: order.length })}</div>
          <ol className="authStepList" aria-label={t("flow.stepOf", { n: at + 1, total: order.length })}>
            {steps.map((s) => (
              <li key={s.id} className={s.state} aria-current={s.state === "current" ? "step" : undefined}>
                <span className="dot" aria-hidden="true">{s.state === "done" ? "✓" : ""}</span>
                <span>{t(STEP_LABEL[s.id] ?? "flow.sPassword")}</span>
              </li>
            ))}
          </ol>
        </>
      )}
      {next && (
        <p className="authNext small" role="status">
          <strong>{t("flow.nextLabel")}</strong> {next}
        </p>
      )}
    </div>
  );
}

/** 秘密输入的「显示 / 隐藏」切换。默认隐藏，切换只影响本机显示。 */
export function RevealToggle({ shown, onToggle }: { shown: boolean; onToggle: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" className="authLink" aria-pressed={shown} onClick={onToggle}>
      {shown ? t("flow.hide") : t("flow.show")}
    </button>
  );
}
