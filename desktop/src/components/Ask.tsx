// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useCallback, useId, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { isComposing, useOverlayLayer } from "../workspace/overlay";
import { Scrim } from "./Scrim";

interface Request {
  title: string;
  detail?: string;
  /** Present for a prompt; absent for a plain confirmation. */
  placeholder?: string;
  initial?: string;
  confirmLabel: string;
  danger?: boolean;
  /** A password: typed into a field that does not show it. */
  secret?: boolean;
  /** One of these, the first unless `initial` names another; the answer is
   *  its value. */
  choices?: { value: string; label: string; detail: string }[];
}

/** Confirmations and prompts, drawn by the application.
 *
 *  Not `window.confirm`. wry ships no JavaScript dialog delegate at all — no
 *  alert, no confirm, no prompt — and WKWebView answers `false` and `null`
 *  immediately when the host does not implement those panels. So every native
 *  dialog in this app was a silent no-op: pressing Delete did nothing, and
 *  creating a project did nothing, with no error anywhere to explain it.
 *
 *  Drawing them here is what the app should have done regardless. A system
 *  dialog cannot be translated with the rest of the interface, ignores the
 *  theme, and says "localhost wants to…" in a window that is not a browser. */
export function useAsk(): {
  ask: (req: Request) => Promise<string | null>;
  dialog: React.ReactNode;
} {
  const { t } = useI18n();
  const [request, setRequest] = useState<Request | null>(null);
  const [value, setValue] = useState("");
  const resolver = useRef<((v: string | null) => void) | null>(null);

  const ask = useCallback((req: Request) => {
    setRequest(req);
    setValue(req.initial ?? req.choices?.[0].value ?? "");
    return new Promise<string | null>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  const settle = (v: string | null) => {
    setRequest(null);
    resolver.current?.(v);
    resolver.current = null;
  };

  // 登记为一层（docs/27a §6，A07）：Esc 只关闭这一层（等同取消），焦点循环在框内，
  // 关闭后焦点回到打开它的按钮；行被虚拟列表卸载时按行键找回。
  const formRef = useRef<HTMLFormElement>(null);
  const titleId = useId();
  const detailId = useId();
  useOverlayLayer(request !== null, () => settle(null), { modal: true, element: () => formRef.current?.parentElement ?? null });

  const dialog = request ? (
    <Scrim
      className="scrim"
      onMouseDown={(e) => e.target === e.currentTarget && settle(null)}
    >
      <form
        ref={formRef}
        className="palette"
        style={{ maxHeight: "none" }}
        role={request.danger ? "alertdialog" : "dialog"}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={request.detail ? detailId : undefined}
        onSubmit={(e) => {
          e.preventDefault();
          // A prompt with nothing typed is a cancel, not an empty name.
          settle(request.placeholder !== undefined || request.choices ? value.trim() || null : "");
        }}
      >
        <div style={{ padding: "var(--s-5) var(--s-5) var(--s-3)" }}>
          <div className="name" id={titleId} style={{ marginBottom: "var(--s-2)" }}>
            {request.title}
          </div>
          {request.detail && <p className="hint" id={detailId} style={{ margin: 0, whiteSpace: "pre-line" }}>{request.detail}</p>}
          {request.choices?.map((c, n) => (
            <label key={c.value} style={{ display: "flex", gap: 8, alignItems: "flex-start", marginTop: "var(--s-3)" }}>
              <input
                type="radio"
                name="ask-choice"
                style={{ width: "auto", marginTop: 3 }}
                autoFocus={n === 0}
                checked={value === c.value}
                onChange={() => setValue(c.value)}
              />
              <span>
                {c.label}
                <span className="hint" style={{ display: "block", margin: 0 }}>{c.detail}</span>
              </span>
            </label>
          ))}
          {request.placeholder !== undefined && (
            <input
              style={{ marginTop: "var(--s-3)" }}
              type={request.secret ? "password" : "text"}
              value={value}
              autoFocus
              // What is typed here is a path, a name or an export passphrase,
              // and macOS's text system would "fix" it: the WebView turned a
              // typed gui-test-phrase into Gui-test-phrase on focus loss, so a
              // backup was sealed or opened with a phrase nobody typed.
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder={request.placeholder}
              aria-labelledby={titleId}
              onChange={(e) => setValue(e.target.value)}
              // 输入法组合中的 Enter 只确认候选字，不提交表单（A07）。
              onKeyDown={(e) => {
                if (e.key === "Enter" && isComposing(e)) {
                  e.preventDefault();
                }
              }}
            />
          )}
        </div>
        <div className="modalFoot">
          <div className="spacer" />
          <button
            type="button"
            className="ghost"
            // 危险确认（删除、接管）初始焦点放在取消上：连续按 Enter
            // 不会替用户确认一个难以撤回的动作（docs/27 R1）。
            autoFocus={request.placeholder === undefined && request.danger === true}
            onClick={() => settle(null)}
          >
            {t("ui.cancel")}
          </button>
          <button
            type="submit"
            className={request.danger ? "danger" : "primary"}
            // Autofocus goes to the input when there is one; otherwise the
            // action gets it, so Enter and Escape both work with no mouse —
            // except a dangerous one, where Cancel takes it (above).
            autoFocus={request.placeholder === undefined && !request.choices && request.danger !== true}
            disabled={request.placeholder !== undefined && !value.trim()}
          >
            {request.confirmLabel}
          </button>
        </div>
      </form>
    </Scrim>
  ) : null;

  return { ask, dialog };
}
