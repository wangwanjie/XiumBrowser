// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useId, useMemo, useRef, useState } from "react";
import type { LocalProxy } from "../../api";
import { useI18n } from "../../i18n";
import { planGroupMove, type GroupTarget } from "../../proxyAssets";
import { useInitialFocus, useOverlayLayer } from "../../workspace/overlay";
import { Scrim } from "../Scrim";

/** 移入分组（用户补充需求）：选中的节点移到已有分组、新建分组，或移出分组。
 *
 *  分组只影响列表显示：保存时只改 `group_id / group_name`，节点 ID 不变，
 *  引用它的环境绑定不受影响。团队节点按 `may_change` 判断，无变更权的列出并跳过。 */
export function MoveToGroup({
  chosen,
  rows,
  groups,
  lockOf,
  busy,
  onClose,
  onApply,
}: {
  chosen: LocalProxy[];
  /** 当前来源的全部节点（新分组同名时并入已有分组）。 */
  rows: LocalProxy[];
  /** 可选的已有分组（含手动新建、还没有节点的空分组）。 */
  groups: { id: string; name: string; count: number }[];
  lockOf: (p: LocalProxy) => string | null;
  busy: boolean;
  onClose: () => void;
  onApply: (target: GroupTarget) => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [choice, setChoice] = useState<string>(groups[0]?.id ?? "\u0000new");
  const [name, setName] = useState("");
  useOverlayLayer(true, onClose, { modal: true, element: () => ref.current });
  useInitialFocus(true, ref);

  const target: GroupTarget | null = choice === "\u0000none"
    ? { kind: "none" }
    : choice === "\u0000new"
      ? (name.trim() ? { kind: "new", name: name.trim() } : null)
      : (() => {
          const g = groups.find((x) => x.id === choice);
          return g ? { kind: "existing", id: g.id, name: g.name } : null;
        })();
  // 预览：固定一个占位 ID，只用来数「要改几个、跳过几个」。
  const plan = useMemo(() => (target ? planGroupMove(chosen, target, rows, lockOf, () => "\u0000preview") : null), [target, chosen, rows, lockOf]);

  return (
    <Scrim className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} className="modal" style={{ height: "auto", maxHeight: "88vh", width: 460 }} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="modalHead">
          <h2 id={titleId}>{t("pxa.moveTitle", { n: chosen.length })}</h2>
        </div>
        <div className="form" style={{ paddingTop: "var(--s-4)", overflowY: "auto" }}>
          <p className="hint">{t("pxa.moveDisplayOnly")}</p>
          <fieldset className="pxaChoices">
            {groups.map((g) => (
              <label key={g.id} className="pxaChoice">
                <input type="radio" name="pxa-group" checked={choice === g.id} onChange={() => setChoice(g.id)} />
                <bdi className="ellipsis">{g.name}</bdi>
                <span className="muted small">{t("pg.count", { n: g.count })}</span>
              </label>
            ))}
            <label className="pxaChoice">
              <input type="radio" name="pxa-group" checked={choice === "\u0000new"} onChange={() => setChoice("\u0000new")} />
              <span>{t("pxa.newGroup")}</span>
            </label>
            {choice === "\u0000new" && (
              <input
                className="pxaNewName"
                value={name}
                placeholder={t("pg.groupName")}
                aria-label={t("pg.groupName")}
                onChange={(e) => setName(e.target.value)}
              />
            )}
            <label className="pxaChoice">
              <input type="radio" name="pxa-group" checked={choice === "\u0000none"} onChange={() => setChoice("\u0000none")} />
              <span>{t("pg.ungroup")}</span>
            </label>
          </fieldset>
          {plan && (
            <p className="small" role="status">
              {t("pxa.movePlan", { n: plan.moves.length, same: plan.unchanged, locked: plan.locked.length })}
            </p>
          )}
          {plan && plan.locked.length > 0 && (
            <ul className="pxaLocked small muted">
              {plan.locked.slice(0, 6).map((x) => (
                <li key={x.proxy.id}>
                  <bdi>{x.proxy.name}</bdi>：{x.why}
                </li>
              ))}
              {plan.locked.length > 6 && <li>{t("pxa.andMore", { n: plan.locked.length - 6 })}</li>}
            </ul>
          )}
        </div>
        <div className="modalFoot">
          <div className="spacer" />
          <button type="button" className="ghost" onClick={onClose}>
            {t("ui.cancel")}
          </button>
          <button type="button" className="primary" disabled={busy || !target || !plan || plan.moves.length === 0} onClick={() => target && onApply(target)}>
            {t("pg.moveConfirm")}
          </button>
        </div>
      </div>
    </Scrim>
  );
}
