// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useState } from "react";
import { api, type MihomoRead } from "../api";
import { useI18n } from "../i18n";
import { defaultGroupName, newGroupId } from "../proxyGroups";
import { Scrim } from "./Scrim";

/** Mihomo nodes from a subscription (issue #60): an address, or the text
 *  itself pasted (a Clash config, a base64 list, share links).
 *
 *  Read first, saved second: the list is shown with every node ticked, so a
 *  subscription of eighty nodes can be trimmed to the five countries that are
 *  needed before eighty rows land in Proxies. Each one is saved as its own
 *  proxy of kind "mihomo", named as the provider named it, through the same
 *  path as a proxy typed by hand, which is why this works the same for a team.
 *
 *  一次导入的节点归入同一个分组（默认名：订阅地址的主机名，粘贴则为「粘贴导入 + 时间」），
 *  不同订阅里的同名节点靠分组区分。订阅地址随节点交给 agent 密封保存，供「更新订阅」使用；
 *  团队模式下地址不上服务端。 */
export function MihomoImport({ origin, onClose, onSaved }: { origin?: "local" | "team"; onClose: () => void; onSaved: () => void }) {
  const { t, say } = useI18n();
  const [source, setSource] = useState("");
  const [read, setRead] = useState<MihomoRead | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<number | null>(null);
  // 分组名：读取后填入默认值；用户改过就不再自动覆盖。
  const [group, setGroup] = useState("");
  const [groupEdited, setGroupEdited] = useState(false);

  const isUrl = /^https?:\/\/\S+$/i.test(source.trim());

  const readIt = async () => {
    setBusy(true);
    setError(null);
    setRead(null);
    setSaved(null);
    try {
      const r = await api.mihomoRead(isUrl ? { url: source.trim() } : { text: source });
      setRead(r);
      setPicked(new Set(r.nodes.map((_, i) => i)));
      if (!groupEdited) {
        setGroup(defaultGroupName(source, t("mh.pasted")));
      }
    } catch (e) {
      setError(say(e));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!read) return;
    setBusy(true);
    setError(null);
    let n = 0;
    // 同一次导入共用一个分组标识；分组名留空时退回默认名。
    const groupId = newGroupId();
    const groupName = group.trim() || defaultGroupName(source, t("mh.pasted"));
    const sourceUrl = isUrl ? source.trim() : undefined;
    try {
      for (const [i, node] of read.nodes.entries()) {
        if (!picked.has(i)) continue;
        await api.saveProxy({
          id: "",
          name: node.name || `${node.server}:${node.port}`,
          kind: "mihomo",
          host: node.server,
          port: node.port,
          username: null,
          password: node.node,
          rotate_url: null,
          checker_url: null,
          group_id: groupId,
          group_name: groupName,
          source_url: sourceUrl,
        }, origin);
        n++;
      }
      setSaved(n);
      onSaved();
    } catch (e) {
      setError(`${t("mh.savedSome", { n })} ${say(e)}`);
      if (n > 0) onSaved();
    } finally {
      setBusy(false);
    }
  };

  const toggle = (i: number) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });

  return (
    <Scrim className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ height: "auto", maxHeight: "88vh" }} role="dialog" aria-modal="true">
        <div className="modalHead">
          <h2>{t("mh.importTitle")}</h2>
        </div>
        <div className="form" style={{ paddingTop: "var(--s-5)", overflowY: "auto" }}>
          <div className="field">
            <label htmlFor="mh-source">{t("mh.source")}</label>
            <div>
              <textarea
                id="mh-source"
                value={source}
                autoFocus
                spellCheck={false}
                autoComplete="off"
                rows={4}
                style={{ fontFamily: "var(--mono)", fontSize: 12 }}
                placeholder={"https://provider.example/sub?token=…\n\nvless://… / trojan://… / ss://… (one per line)"}
                onChange={(e) => setSource(e.target.value)}
              />
              <p className="hint">{t("mh.sourceHint")}</p>
              <div className="row">
                <button disabled={busy || !source.trim()} onClick={() => void readIt()}>
                  {busy && !read ? t("mh.reading") : t("mh.read")}
                </button>
              </div>
            </div>
          </div>

          {read && read.nodes.length > 0 && (
            <div className="field">
              <label htmlFor="mh-group">{t("mh.group")}</label>
              <div>
                <input
                  id="mh-group"
                  value={group}
                  maxLength={200}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => {
                    setGroup(e.target.value);
                    setGroupEdited(true);
                  }}
                />
                <p className="hint">{t("mh.groupHint")}</p>
              </div>
            </div>
          )}

          {read && (
            <div className="field">
              <label>{t("mh.nodes", { n: read.nodes.length })}</label>
              <div>
                {read.nodes.length > 0 && (
                  <div className="row" style={{ marginBottom: "var(--s-1)" }}>
                    <button className="ghost" onClick={() => setPicked(new Set(read.nodes.map((_, i) => i)))}>{t("mh.all")}</button>
                    <button className="ghost" onClick={() => setPicked(new Set())}>{t("mh.none")}</button>
                  </div>
                )}
                <div style={{ maxHeight: 260, overflowY: "auto", border: "1px solid var(--line)", borderRadius: "var(--r-sm, 6px)", padding: "4px 8px" }}>
                  {read.nodes.map((n, i) => (
                    <label key={i} style={{ display: "flex", gap: 8, alignItems: "center", padding: "3px 0", cursor: "pointer" }}>
                      <input type="checkbox" checked={picked.has(i)} onChange={() => toggle(i)} />
                      <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{n.name}</span>
                      <span className="muted small">{n.kind} · {n.server}:{n.port}</span>
                    </label>
                  ))}
                  {read.nodes.length === 0 && <p className="muted small">{t("mh.noNodes")}</p>}
                </div>
                {read.skipped.length > 0 && (
                  <details style={{ marginTop: "var(--s-1)" }}>
                    <summary className="small">{t("mh.skipped", { n: read.skipped.length })}</summary>
                    <ul className="small muted" style={{ margin: "4px 0", paddingInlineStart: 18 }}>
                      {read.skipped.map((s, i) => <li key={i}>{s}</li>)}
                    </ul>
                  </details>
                )}
              </div>
            </div>
          )}
        </div>
        <div className="modalFoot">
          {error && <span className="error">{error}</span>}
          {saved !== null && !error && <span className="muted">{t("mh.saved", { n: saved })}</span>}
          <div className="spacer" />
          <button className="ghost" onClick={onClose}>{saved !== null ? t("ui.close") : t("ui.cancel")}</button>
          {saved === null && (
            <button className="primary" disabled={busy || !read || picked.size === 0} onClick={() => void save()}>
              {t("mh.add", { n: picked.size })}
            </button>
          )}
        </div>
      </div>
    </Scrim>
  );
}
