// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { memo } from "react";
import type { LocalProxy } from "../../api";
import { useI18n } from "../../i18n";
import type { ProxyAction } from "../../proxyAction";
import type { CheckView, RefSummary } from "../../proxyAssets";
import { IconButton } from "../Icon";
import { addedByMe } from "../ProxyForm";
import { CheckCell, RefsCell } from "./ProxyCells";

/** 代理表的一行：勾选、名称 / 协议、地址摘要、最近检测（上次 + 本次）、使用情况、行尾动作。
 *  点名称打开检查器（docs/27b §2 R6）。 */
export const ProxyRow = memo(function ProxyRow({
  p,
  view,
  action,
  refs,
  selected,
  inspected,
  locked,
  myEmail,
  canCheck,
  canRotate,
  busy,
  onSelect,
  onInspect,
  onCheck,
  onRotate,
  onEdit,
  onDelete,
}: {
  p: LocalProxy;
  view: CheckView;
  action: ProxyAction | undefined;
  refs: RefSummary | undefined;
  selected: boolean;
  inspected: boolean;
  locked: string | null;
  myEmail: string | null;
  canCheck: boolean;
  canRotate: boolean;
  busy: boolean;
  onSelect: (id: string, on: boolean) => void;
  onInspect: (p: LocalProxy) => void;
  onCheck: (p: LocalProxy) => void;
  onRotate: (p: LocalProxy) => void;
  onEdit: (p: LocalProxy) => void;
  onDelete: (p: LocalProxy) => void;
}) {
  const { t } = useI18n();
  const rotation = action?.action === "rotate" ? action : undefined;
  const pending = action?.status === "pending";
  const checkLabel = pending && action?.action === "check" ? t("px.checking") : t("px.check");
  const rotationLabel = rotation?.status === "pending" ? t("px.rotating") : t("px.rotateNow");
  return (
    <tr data-proxy={p.id} className={`${inspected ? "inspected" : ""} ${p.disabled ? "pxaDisabledRow" : ""}`.trim() || undefined}>
      <td className="checkCol">
        <input type="checkbox" checked={selected} aria-label={p.name} onChange={(e) => onSelect(p.id, e.target.checked)} />
      </td>
      <td>
        <button type="button" className="linky pxaName ellipsis" onClick={() => onInspect(p)} title={t("pxa.openInspector")}>
          <bdi>{p.name}</bdi>
        </button>
        <div className="muted small">
          {p.kind}
          {p.disabled && <> · <span className="warn">{t("pxa.disabled")}</span></>}
          {p.added_by && <> · {addedByMe(p, myEmail) ? t("px.addedByYou") : t("px.addedBy", { who: p.added_by })}</>}
          {locked !== null && <> · <span title={locked}>{t("pxa.readOnly")}</span></>}
        </div>
      </td>
      <td className="mono ltr">
        {p.host}:{p.port}
        {p.username && <div className="muted small">{p.username}</div>}
      </td>
      <td>
        <CheckCell view={view} />
        {action?.action === "check" && action.status === "error" && action.afterRotation && <div className="warn small">{t("px.exitUnconfirmed")}</div>}
        {rotation?.status === "error" && <div className="warn small" title={rotation.error}>{rotation.error ?? t("px.rotateFailed")}</div>}
      </td>
      <td>
        <RefsCell refs={refs} />
      </td>
      <td className="actions">
        <div>
          {canCheck && (
            <IconButton icon="probe" label={checkLabel} disabled={busy || pending} onClick={() => onCheck(p)} />
          )}
          {canRotate && !!p.rotate_url && locked === null && (
            <IconButton icon="refresh" label={rotationLabel} title={rotation?.error ?? rotationLabel} disabled={busy || pending} onClick={() => onRotate(p)} />
          )}
          <IconButton icon="pencil" label={t("row.edit")} onClick={() => onEdit(p)} />
          <IconButton icon="trash" danger label={t("row.delete")} title={locked ?? undefined} disabled={locked !== null} onClick={() => onDelete(p)} />
        </div>
      </td>
    </tr>
  );
});
