// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useState } from "react";
import { api, type Assistants, type AssistantsTeam } from "../api";
import { useI18n } from "../i18n";

/** AI assistants: XiumBrowser as an MCP server, connected with one button.
 *
 *  In the sidebar rather than inside Settings, because the person who wants it
 *  is looking for it by name. MCP existed for weeks as a README paragraph and
 *  a Python script; a tester searched the application for it "like AdsPower
 *  has", found nothing, and said that is where people get lost (08.10.2026).
 *
 *  The server is `xiumbrowser-agent mcp` (agent/src/mcp.rs); this screen writes the
 *  client configs (src-tauri/assistants.rs). Nothing here talks to a model:
 *  the assistant, its account and its key are the person's own. */
export function AssistantsView() {
  const { t, say } = useI18n();
  const [st, setSt] = useState<Assistants | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Whether the assistant may reach team profiles (src-tauri/broker.rs). Off
  // until the person turns it on: the socket it opens is one any program of
  // theirs can reach.
  const [team, setTeam] = useState<AssistantsTeam | null>(null);
  // 连接或断开后尚未重启的客户端（docs/27 A18：重启要求写清楚）。只在本次打开期间记住：
  // 本页无法得知客户端是否已重启，所以不落盘，也不假装知道。
  const [restart, setRestart] = useState<Record<string, "connect" | "disconnect">>({});

  useEffect(() => {
    api.assistants().then(setSt, (e) => setError(say(e)));
    api.assistantsTeam().then(setTeam, () => setTeam(null));
  }, []);

  const setTeamAccess = async (on: boolean) => {
    setError(null);
    try {
      setTeam(await api.assistantsTeam(on));
    } catch (e) {
      setError(say(e));
    }
  };

  const run = async (f: () => Promise<Assistants>, done: string, after?: () => void) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      setSt(await f());
      setNote(done);
      after?.();
    } catch (e) {
      setError(say(e));
    } finally {
      setBusy(false);
    }
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNote(t("ai.copied"));
    } catch {
      setError(t("ai.copyFailed"));
    }
  };

  const name = (id: string) => (id === "claude_desktop" ? "Claude Desktop" : "Cursor");

  return (
    <div className="settings" style={{ overflowY: "auto", paddingBottom: "var(--s-6)" }}>
      <div className="settingsGroup">
        <p>{t("ai.what")}</p>
        <ul className="hint" style={{ margin: "0 0 var(--s-3)", paddingLeft: 18 }}>
          <li>{t("ai.example1")}</li>
          <li>{t("ai.example2")}</li>
          <li>{t("ai.example3")}</li>
        </ul>
        <p className="hint">{t("ai.private")}</p>
      </div>

      {note && <div className="notice" style={{ maxWidth: 620 }}>{note}</div>}
      {error && <div className="notice warnBar" style={{ maxWidth: 620 }}>{error}</div>}
      {st?.agent_problem === "not_installed" && (
        <div className="notice warnBar" style={{ maxWidth: 620 }}>{t("ai.moveToApplications")}</div>
      )}

      {st && (
        <>
          <div className="settingsGroup">
            <h2>{t("ai.connect")}</h2>
            <p>{t("ai.connectHint")}</p>
            {st.clients.map((c) => (
              <div key={c.id} className="row" style={{ alignItems: "center", marginBottom: "var(--s-2)" }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div>
                    <strong>{name(c.id)}</strong>{" "}
                    <span className="muted small">
                      {c.connected
                        ? t("ai.connected")
                        : c.stale
                          ? t("ai.stale")
                          : c.installed
                            ? t("ai.notConnected")
                            : t("ai.notFound")}
                    </span>
                  </div>
                  {restart[c.id] && (
                    <div className="warn small" data-restart={c.id}>
                      {restart[c.id] === "connect" ? t("ai.restartToUse", { app: name(c.id) }) : t("ai.restartToDrop", { app: name(c.id) })}
                    </div>
                  )}
                  <div className="muted small mono" style={{ overflowWrap: "anywhere" }}>{c.config}</div>
                  {/* 作用域：写的是本机当前用户的这份客户端配置文件，其他电脑与其他用户不变。 */}
                  <div className="muted small">{t("ai.scopeClient", { app: name(c.id) })}</div>
                </div>
                {c.connected ? (
                  <button
                    className="ghost"
                    disabled={busy}
                    onClick={() => run(() => api.assistantsDisconnect(c.id), t("ai.disconnectedNote", { app: name(c.id) }), () => setRestart((r) => ({ ...r, [c.id]: "disconnect" })))}
                  >
                    {t("ai.disconnect")}
                  </button>
                ) : (
                  <button
                    className="primary"
                    disabled={busy || st.agent_problem !== null}
                    onClick={() => run(() => api.assistantsConnect(c.id), t("ai.connectedNote", { app: name(c.id) }), () => setRestart((r) => ({ ...r, [c.id]: "connect" })))}
                  >
                    {c.stale ? t("ai.reconnect") : t("ai.connectButton")}
                  </button>
                )}
              </div>
            ))}
          </div>

          {st.claude_code && (
            <div className="settingsGroup">
              <h2>Claude Code</h2>
              <p>{t("ai.claudeCodeHint")}</p>
              <div className="row" style={{ alignItems: "center", marginBottom: "var(--s-2)" }}>
                <code className="mono" style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>{st.claude_code}</code>
                <button className="ghost" onClick={() => void copy(st.claude_code!)}>{t("ai.copy")}</button>
              </div>
              {/* 复制前说明内容敏感性：只有本机程序路径（可能含用户名），没有密钥或口令。 */}
              <p className="hint small">{t("ai.copySensitivity")}</p>
              <div className="row" style={{ alignItems: "center" }}>
                <span className="muted small" style={{ flex: 1 }}>
                  {st.skill_installed ? t("ai.skillInstalled", { path: st.skill_path }) : t("ai.skillHint")}
                </span>
                <button
                  className="ghost"
                  disabled={busy}
                  onClick={() => run(() => api.assistantsInstallSkill(), t("ai.skillDone", { path: st.skill_path }))}
                >
                  {st.skill_installed ? t("ai.skillUpdate") : t("ai.skillInstall")}
                </button>
              </div>
            </div>
          )}

          {st.snippet && (
            <div className="settingsGroup">
              <h2>{t("ai.other")}</h2>
              <p>{t("ai.otherHint")}</p>
              <pre className="mono" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: "0 0 var(--s-2)" }}>
                {st.snippet}
              </pre>
              <p className="hint small">{t("ai.copySensitivity")}</p>
              <button className="ghost" onClick={() => void copy(st.snippet!)}>{t("ai.copy")}</button>
            </div>
          )}

          {team && (
            <div className="settingsGroup">
              <h2>{t("ai.team")}</h2>
              {team.team ? (
                <>
                  <label className="row" style={{ gap: 8, margin: "var(--s-2) 0" }}>
                    <input
                      type="checkbox"
                      style={{ width: 14, height: 14, accentColor: "var(--accent)" }}
                      checked={team.on}
                      onChange={(e) => void setTeamAccess(e.target.checked)}
                    />
                    <span>{t("ai.teamToggle")}</span>
                  </label>
                  <p className="hint">{t("ai.teamHint")}</p>
                  {/* 作用域与生效时机：保存在本机 XiumBrowser 设置里，立即生效、无需重启；关掉即停止新的请求。 */}
                  <p className="hint small" data-scope="team">{t("ai.teamScope")}</p>
                </>
              ) : (
                <p className="hint">{t("ai.teamNoServer")}</p>
              )}
            </div>
          )}

          <div className="settingsGroup">
            <h2>{t("ai.can")}</h2>
            <p>{t("ai.canList")}</p>
            <p className="hint">{t("ai.cannot")}</p>
          </div>
        </>
      )}
    </div>
  );
}
