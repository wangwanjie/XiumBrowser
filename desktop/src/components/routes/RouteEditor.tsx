// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useId, useMemo, useRef, useState } from "react";
import { routesApi, type LocalProxy, type RouteSummary } from "../../api";
import { useI18n } from "../../i18n";
import { useInitialFocus, useOverlayLayer } from "../../workspace/overlay";
import {
  HOP_WHY_LABEL,
  canPublish,
  draftProblem,
  headRevision,
  hopOptions,
  revisionChanges,
  type HopOption,
} from "../../routes/routeModel";
import { forgetRouteReport, refreshRoutes, runRouteCheck, useRouteDirectory } from "../../routes/routeStore";
import { Select } from "../Select";
import { RouteCheckResult } from "./RouteCheckResult";
import { Scrim } from "../Scrim";

/** 自定义检测地址只显示主机名：路径与查询里可能带密钥，用户名口令更不能上屏。 */
export function checkerHost(url: string): string | null {
  try {
    return new URL(url.trim()).host || null;
  } catch {
    return null;
  }
}

/** 新建 / 编辑线路（docs/27b §3.2 线框「新建线路」）。
 *
 *  - 两个选择器只列本机节点：支持的协议且可用的在前，不可用的列出原因（嵌套、协议、停用、凭据）；
 *  - 交换顺序用显式按钮，并写出新顺序与「需要重新验证」；
 *  - 检测前写明将访问的检测服务与对象；检测要针对已保存的版本，有未保存的改动时按钮写成
 *    「保存并检测」，先存为待验证版本再检测（后端不接受草稿检测）；
 *  - 保存结构有效的未测配置即「待验证」；只有当前版本通过后才出现「发布」；
 *  - 全程原生控件与 Select（方向键、Enter、Esc），键盘可完成。 */
export function RouteEditor({
  route,
  nodes,
  unreadable,
  onClose,
  onShowNode,
}: {
  /** 编辑的线路；新建时为 null。 */
  route: RouteSummary | null;
  /** 本机代理列表（含线路占位，占位作为「不能嵌套」列出）。 */
  nodes: LocalProxy[];
  unreadable: ReadonlySet<string>;
  onClose: () => void;
  /** 「编辑节点」：回到节点页签并打开该节点。 */
  onShowNode?: (id: string) => void;
}) {
  const { t, say } = useI18n();
  const dir = useRouteDirectory();
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const head = route ? headRevision(route) : undefined;
  const [saved, setSaved] = useState<RouteSummary | null>(route);
  const [name, setName] = useState(route?.name ?? "");
  const [entryId, setEntryId] = useState(head?.entry?.id ?? "");
  const [exitId, setExitId] = useState(head?.exit?.id ?? "");
  // 已保存的自定义检测地址不会回传给界面：编辑时要保留就得重新填写。
  const [checkerMode, setCheckerMode] = useState<"default" | "custom">(head?.checker_url_set ? "custom" : "default");
  const [checkerUrl, setCheckerUrl] = useState("");
  const [swapped, setSwapped] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  useOverlayLayer(true, onClose, { modal: true, element: () => ref.current });
  useInitialFocus(true, ref);

  const caps = dir.caps;
  const entryOptions = useMemo(() => hopOptions(nodes, caps, unreadable, "entry"), [nodes, caps, unreadable]);
  const byId = useMemo(() => new Map(nodes.map((p) => [p.id, p])), [nodes]);
  const entry = byId.get(entryId);
  const exit = byId.get(exitId);
  const exitOptions = useMemo(() => hopOptions(nodes, caps, unreadable, "exit", entry?.kind), [nodes, caps, unreadable, entry?.kind]);
  const canSwap = !!entry && !!exit && caps?.combinations?.some((c) => c.entry === exit.kind && c.exit === entry.kind);
  const changeEntry = (id: string) => {
    const next = byId.get(id);
    if (next && exit && !caps?.combinations?.some((c) => c.entry === next.kind && c.exit === exit.kind)) {
      setExitId("");
    }
    setEntryId(id);
    setSwapped(false);
  };
  // 目录里的最新状态（检测、发布会改它）。
  const current = saved ? dir.routes?.find((r) => r.id === saved.id) ?? saved : null;
  const checker = checkerMode === "custom" ? checkerUrl.trim() : "";
  const draft = { name, entry_id: entryId, exit_id: exitId, checker_url: checker };
  const problem = (() => {
    const p = draftProblem(draft, nodes, caps, unreadable);
    if (p) {
      return t(p);
    }
    if (checkerMode === "custom" && !checkerHost(checker)) {
      return t(head?.checker_url_set && !checker ? "route.checkerReenter" : "route.checkerInvalid");
    }
    return null;
  })();
  const changesRevision = revisionChanges(current, draft);
  const dirty = !current || current.name !== name.trim() || changesRevision;
  const running = current ? dir.running[current.id] : undefined;
  const result = current ? dir.reports[current.id] : undefined;
  const enabled = dir.support === "on";

  /** 保存；返回保存后的线路（失败时 null，原因写在对话框里）。 */
  const save = async (): Promise<RouteSummary | null> => {
    if (problem) {
      setError(problem);
      return null;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await routesApi.save("local", { id: current?.id, name: name.trim(), entry_id: entryId, exit_id: exitId, checker_url: checker || null });
      if (changesRevision && current) {
        // 新版本：上一个版本的检测结果不再代表当前配置。
        forgetRouteReport(current.id);
      }
      setSaved(next);
      setSwapped(false);
      const h = headRevision(next);
      setNote(h && h.check_state !== "passed" ? t("route.savedPending", { rev: next.head_revision }) : t("route.saved"));
      await refreshRoutes();
      return next;
    } catch (e) {
      setError(say(e));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const check = async () => {
    const target = dirty ? await save() : current;
    if (!target) {
      return;
    }
    setError(null);
    setNote(null);
    try {
      await runRouteCheck(target.id, target.head_revision);
    } catch (e) {
      setError(say(e));
    }
  };

  const publish = async () => {
    if (!current) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await routesApi.publish("local", current.id, current.head_revision);
      setNote(t("route.published", { rev: current.head_revision }));
      await refreshRoutes();
    } catch (e) {
      setError(say(e));
    } finally {
      setBusy(false);
    }
  };

  const swap = () => {
    setEntryId(exitId);
    setExitId(entryId);
    setSwapped((s) => !s);
  };

  const optionLabel = (o: HopOption) => `${o.proxy.name} · ${o.proxy.kind.toUpperCase()}${o.why ? ` · ${t(HOP_WHY_LABEL[o.why])}` : ""}`;
  const picker = (side: "entry" | "exit", value: string, onChange: (v: string) => void, options: HopOption[]) => {
    const usable = options.filter((o) => o.why === null);
    const unusable = options.filter((o) => o.why !== null);
    return (
      <Select value={value} aria-label={t(side === "entry" ? "route.entry" : "route.exit")} disabled={!enabled || busy} onChange={(e) => onChange(e.target.value)} className={`routePick routePick-${side}`}>
        <option value="">{t("route.pickNode")}</option>
        {usable.length > 0 && (
          <optgroup label={t("route.usableNodes")}>
            {usable.map((o) => (
              <option key={o.proxy.id} value={o.proxy.id}>{optionLabel(o)}</option>
            ))}
          </optgroup>
        )}
        {unusable.length > 0 && (
          <optgroup label={t("route.unusableNodes")}>
            {unusable.map((o) => (
              <option key={o.proxy.id} value={o.proxy.id} disabled>{optionLabel(o)}</option>
            ))}
          </optgroup>
        )}
      </Select>
    );
  };

  const bound = current?.profiles.bound ?? 0;
  const checkerLabel = checker ? checkerHost(checker) ?? t("route.checkerCustom") : head?.checker_url_set && checkerMode === "custom" ? t("route.checkerSaved") : t("route.checkerDefault");

  return (
    <Scrim className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} className="modal routeEditor" style={{ height: "auto", maxHeight: "90vh", width: 560 }} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="modalHead">
          <h2 id={titleId}>{route ? t("route.editTitle") : t("route.newTitle")}</h2>
          <div className="spacer" />
          <span className="muted small">{t("route.savedWhere")}</span>
        </div>
        <div className="form" style={{ paddingTop: "var(--s-4)", overflowY: "auto" }}>
          <label className="routeField">
            <span>{t("route.name")}</span>
            <input value={name} maxLength={80} disabled={!enabled || busy} placeholder={t("route.namePlaceholder")} onChange={(e) => setName(e.target.value)} />
          </label>

          <div className="routeHops" role="group" aria-label={t("route.order")}>
            <div className="routeHopRow">
              <span className="routeHopLabel">{t("route.entry")}</span>
              {picker("entry", entryId, changeEntry, entryOptions)}
            </div>
            <div className="routeSwap">
              <button type="button" className="ghost" disabled={!enabled || busy || !canSwap} onClick={swap} aria-describedby={swapped ? `${titleId}-swap` : undefined}>
                {t("route.swap")}
              </button>
            </div>
            <div className="routeHopRow">
              <span className="routeHopLabel">{t("route.exit")}</span>
              {picker("exit", exitId, setExitId, exitOptions)}
            </div>
          </div>
          {entry?.kind === "mihomo" && (
            <p className="hint">{t("route.mihomoHint")}</p>
          )}
          {swapped && entry && exit && (
            <p id={`${titleId}-swap`} className="hint" role="status">
              {t("route.swapped", { entry: entry.name, exit: exit.name })}
            </p>
          )}

          <label className="routeField">
            <span>{t("route.checkerService")}</span>
            <Select value={checkerMode} aria-label={t("route.checkerService")} disabled={!enabled || busy} onChange={(e) => setCheckerMode(e.target.value as "default" | "custom")}>
              <option value="default">{t("route.checkerDefault")}</option>
              <option value="custom">{t("route.checkerCustom")}</option>
            </Select>
          </label>
          {checkerMode === "custom" && (
            <label className="routeField">
              <span className="muted small">{t("route.checkerUrl")}</span>
              <input
                type="url"
                className="mono ltr"
                value={checkerUrl}
                autoComplete="off"
                spellCheck={false}
                disabled={!enabled || busy}
                placeholder={head?.checker_url_set ? t("route.checkerSavedPlaceholder") : "https://checker.example/json"}
                onChange={(e) => setCheckerUrl(e.target.value)}
              />
            </label>
          )}

          {entry && exit && <p className="muted small">{t("route.checkWho", { entry: entry.name, exit: exit.name, checker: checkerLabel })}</p>}

          {current && bound > 0 && changesRevision && (
            <p className="hint" role="note">{t("route.revisionImpact", { n: bound, running: current.profiles.running })}</p>
          )}

          {problem && (entryId || exitId || name) && <p className="error small" role="alert">{problem}</p>}
          {error && error !== problem && <p className="error small" role="alert">{error}</p>}
          {note && !error && <p className="ok small" role="status">{note}</p>}

          {running && <p className="muted small" role="status">{t("route.checking")}</p>}
          {result?.report && !running && (
            <RouteCheckResult
              report={result.report}
              entryName={entry?.name ?? "?"}
              exitName={exit?.name ?? "?"}
              onFixNode={onShowNode ? (side) => onShowNode(side === "entry" ? entryId : exitId) : undefined}
            />
          )}
        </div>
        <div className="modalFoot">
          <button type="button" className="ghost" onClick={onClose}>
            {t("ui.close")}
          </button>
          <div className="spacer" />
          <button type="button" disabled={!enabled || busy || !!running || !!problem} onClick={() => void check()}>
            {dirty ? t("route.saveAndCheck") : t("route.checkAll")}
          </button>
          <button type="button" className={current && canPublish(current) ? undefined : "primary"} disabled={!enabled || busy || !!problem || !dirty} onClick={() => void save()}>
            {t("route.save")}
          </button>
          {current && canPublish(current) && !dirty && (
            <button type="button" className="primary" disabled={!enabled || busy} onClick={() => void publish()}>
              {t("route.publish", { rev: current.head_revision })}
            </button>
          )}
        </div>
      </div>
    </Scrim>
  );
}
