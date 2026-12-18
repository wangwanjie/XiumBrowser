// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useCallback, useRef, useState } from "react";
import { api, routesApi, type Origin } from "../api";
import { useI18n } from "../i18n";
import { redactText } from "../redact";
import { planNetworkWrite } from "../editor/networkPick";
import { profilePayload, proxyFingerprint, proxyPayload } from "../editor/form";
import {
  addApplied,
  createLatch,
  EMPTY_SESSION,
  reconcile,
  runSave,
  type AppliedItem,
  type SaveDeps,
  type SaveSession,
} from "../editor/saveFlow";
import type { ProfileFormState } from "./useProfileForm";

/** 实际的写入接口。模拟层与 Tauri 都走 api.ts。 */
// 空来源（借来的环境）交给壳按自己的模式决定，与原对话框一致。
const o = (origin: string) => (origin ? (origin as Origin) : undefined);
const deps: SaveDeps = {
  saveProxy: (proxy, origin) => api.saveProxy(proxy, o(origin)),
  saveProfile: (profile, origin) => api.saveProfile(profile, o(origin)),
  listProxies: (origin) => api.proxies(o(origin)),
  listProfiles: (origin) => api.profiles(undefined, origin as Origin),
};

/** 保存的状态：同步闩防重复提交，保存会话记住已存好的代理与待核对的一步（docs/27 A13）。 */
export function useProfileSave(ed: ProfileFormState, fallbackName: string, onSaved: () => void) {
  const { t, say } = useI18n();
  const latch = useRef(createLatch());
  const sessionRef = useRef<SaveSession>(EMPTY_SESSION);
  const [session, setSessionState] = useState<SaveSession>(EMPTY_SESSION);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; step: "proxy" | "profile" | "check" } | null>(null);
  /** 账号、扩展、种子等独立生效的动作（取消外层时列出）。 */
  const [applied, setApplied] = useState<AppliedItem[]>([]);
  /** 提交次数：验收时核对「双击只提交一次」。 */
  const submits = useRef(0);

  const setSession = (s: SaveSession) => {
    sessionRef.current = s;
    setSessionState(s);
  };

  const describe = (e: unknown) => redactText(say(e), ed.pxSecrets);

  /** 核对上一次结果未知的写入。找到环境说明保存其实成功了，直接结束。 */
  const check = useCallback(async () => {
    if (!latch.current.enter()) {
      return;
    }
    setBusy(true);
    try {
      const r = await reconcile(deps, sessionRef.current);
      setSession(r.session);
      if (r.kind === "error") {
        setError({ text: t("pe5.checkFailed", { error: describe(r.error) }), step: "check" });
      } else if (r.kind === "found" && r.step === "profile") {
        setError(null);
        onSaved();
      } else {
        setError(
          r.kind === "found"
            ? { text: t("pe5.checkProxyFound"), step: "check" }
            : { text: r.step === "proxy" ? t("pe5.checkProxyAbsent") : t("pe5.checkProfileAbsent"), step: "check" },
        );
      }
    } finally {
      latch.current.leave();
      setBusy(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onSaved]);

  const submit = useCallback(async () => {
    // 同步闩：同一帧里的第二次点击、回车与点击叠加都在这里被拒绝。
    if (!latch.current.enter()) {
      return;
    }
    submits.current += 1;
    setBusy(true);
    setError(null);
    let unknownAfter = false;
    try {
      const { form, editing, target, endpoint, pxState, pxCheck, fileIn } = ed;
      const store = (editing?.origin ?? form.where) as string;
      const proxyOrigin = target === "shared" ? "" : target;
      const inline = form.proxyMode === "configure" && pxState === "complete";
      const fp = proxyFingerprint(form.px, endpoint, proxyOrigin);
      const proxy = inline ? proxyPayload(form.px, endpoint, pxCheck, "") : null;
      // 已保存模式下涉及线路的改动：环境保存时保持原 proxy_id，成功后再走绑定接口（后端不接受用保存改写线路绑定）。
      const chosen = form.proxyMode === "saved" ? form.proxyId : "";
      const netPlan = form.proxyMode === "saved" ? planNetworkWrite(editing, chosen, form.allowNoProxy) : { saveProxyId: chosen, bind: null };
      const r = await runSave(deps, sessionRef.current, {
        origin: store,
        editingId: editing?.id ?? "",
        proxy: proxy
          ? { payload: proxy as Record<string, unknown>, fingerprint: fp, origin: proxyOrigin, name: String(proxy.name), host: String(proxy.host), port: Number(proxy.port) }
          : null,
        chosenProxyId: netPlan.saveProxyId,
        profile: (proxyId) =>
          profilePayload(form, editing ? { ...editing, fp_seed: ed.seed.current } : null, { proxyId, projectId: fileIn, fallbackName, geo: ed.geo }),
      });
      setSession(r.session);
      if (r.kind === "saved") {
        if (netPlan.bind && editing) {
          try {
            await routesApi.bindProfile("local", r.id, netPlan.bind);
          } catch (e) {
            // 环境已保存、绑定失败：留在对话框里显示原因，重试会再次保存并绑定。
            setError({ text: describe(e), step: "profile" });
            return;
          }
        }
        onSaved();
        return;
      }
      if (r.kind === "unknown") {
        // 结果未知：先核对（在闩释放之后，见下），不让用户在不知情时再建一份。
        setError({ text: t("pe5.unknown", { error: describe(r.error) }), step: r.step });
        unknownAfter = true;
      } else {
        setError({ text: describe(r.error), step: r.step });
      }
    } finally {
      latch.current.leave();
      setBusy(false);
    }
    if (unknownAfter) {
      await check();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ed, fallbackName, onSaved, check]);

  return {
    submit,
    check,
    busy,
    error,
    session,
    applied,
    submits,
    note: useCallback((item: AppliedItem) => setApplied((list) => addApplied(list, item)), []),
  };
}

export type ProfileSaveState = ReturnType<typeof useProfileSave>;
