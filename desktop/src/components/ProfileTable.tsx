// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PersonaIndex } from "../consistency";
import { HOST_OS } from "../editor/device";
import { flag } from "../flag";
import { useI18n, type Key } from "../i18n";
import { Icon, IconButton } from "./Icon";
import type { Me, Profile } from "../api";
import { platformOf } from "../platform";
import {
  isOpenHere,
  profileKey,
  profileState,
  reasonText,
  selectionSummary,
  type ActionContext,
  type PendingOp,
  type ProfileKey,
} from "../profileActions";
import { isSuggested, statusHue } from "../status";
import { sortRows, useSort } from "../sort";
import { useWhenStyle, when, type WhenStyle } from "../when";
import { SortTh } from "./SortTh";
import { MenuButton, type MenuItem } from "./workspace/Popover";
import { proxyActionKey, proxyExit, type ProxyAction } from "../proxyAction";
import { actionsWidthFor, planColumns, type ColumnId, type ColumnPlan } from "../workspace/columns";
import { anchorAt, DENSITY_HEIGHT, revealRow, scrollTopFor, virtualWindow, type Anchor, type Density } from "../workspace/virtual";
import { HEADER_H } from "../workspace/layout";
import { useElementSize } from "../hooks/useElementSize";
import type { RowError } from "../hooks/useActivity";
import { isComposing, registerRowFocus } from "../workspace/overlay";
import { profileRouteId } from "../routes/routeModel";
import { RouteNetwork } from "./routes/RouteNetwork";
import { useRouteGate } from "../routes/routeStore";

const SORT_KEYS = ["name", "project", "proxy", "status", "lastOpened"] as const;
type SortKey = (typeof SORT_KEYS)[number];

/** Every row's controls follow the permissions the SERVER resolved. Hiding a
 *  button is presentation, not protection — the server refuses regardless — but
 *  showing a control that will always fail is its own kind of lie.
 *
 *  每一行的状态与动作由 profileActions.profileState 判定（docs/27 R1），
 *  筛选、批量栏和命令面板读的是同一份结果。
 *
 *  R3 工作台（docs/27a §1–§2）：
 *  - 列按表格容器实宽编排（workspace/columns.ts），表头与表体共用 `<colgroup>`；
 *  - 行高按密度固定（56 / 40 / 64），超过 150 行窗口化，占位按实际列数合并；
 *  - 切换密度保留顶部环境键与行内比例，换项目回顶，数据减少时夹紧；
 *  - 选择、键盘移动、焦点恢复都按 profileKey 定位；
 *  - 行组件记忆化，轮询内容不变时不重画。 */

/** 5.4 MB, 820 KB: one decimal under ten, none above. */
function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

/** 行动作的回调集合。由表格经 ref 转发，引用稳定，记忆化的行不因父组件重渲染而重画。 */
interface RowHandlers {
  onOpen: (p: Profile) => void;
  onTakeOver: (p: Profile) => void;
  onStop: (p: Profile) => void;
  onFix?: (p: Profile) => void;
  onRecheck?: () => void;
  onEdit?: (p: Profile) => void;
  onEditProxy?: (p: Profile) => void;
  onCheckProxy?: (p: Profile) => void;
  onRotateProxy?: (p: Profile) => void;
  onDelete?: (p: Profile) => void;
  onExtensions?: (p: Profile) => void;
  onShare?: (p: Profile) => void;
  onNetwork?: (p: Profile) => void;
  onClone?: (p: Profile) => void;
  onInspect?: (p: Profile) => void;
  onToggle?: (key: ProfileKey) => void;
  /** 行内错误的修复入口（缺代理时打开代理页签，Cookie 密钥丢失时询问是否放弃旧 Cookie）。 */
  onRowErrorFix?: (p: Profile) => void;
  /** 关闭行内错误。 */
  onRowErrorDismiss?: (p: Profile) => void;
}

type HandlerName = keyof RowHandlers;

export interface ProfileTableProps extends RowHandlers {
  profiles: Profile[];
  me: Me | null;
  thisMachine: string;
  local: boolean;
  busy: boolean;
  /** 在途操作，按 profileKey：只有对应行的按钮等待。 */
  pending?: ReadonlyMap<ProfileKey, PendingOp>;
  proxyActions?: Map<string, ProxyAction>;
  /** The catalogue's persona ids, so a row on a persona that no longer exists
   *  says so before Open is pressed. Null while unknown. */
  personas?: PersonaIndex | null;
  /** 指纹完全相同的环境：id → 另一个的名称（consistency.ts）。 */
  twins?: ReadonlyMap<string, string>;
  /** Profile id → how many profiles come out of the same exit (consistency.ts). */
  sharing?: Map<string, number>;
  /** 勾选状态，按 profileKey。三个都缺省时不显示选择列（共享页）。 */
  selected?: ReadonlySet<ProfileKey>;
  onToggleAll?: () => void;
  /** Shift 点击：按当前可见排序选中一段连续范围。 */
  onSelectMany?: (keys: ProfileKey[]) => void;
  /** Shown when the list spans projects — inside one, the column would repeat
   *  the same value on every row. */
  showProject: boolean;
  /** 列表为空时显示的内容；由调用方区分「范围内没有」与「筛选无匹配」。 */
  empty?: React.ReactNode;
  density?: Density;
  /** 范围（账号、来源、项目）变化时回到顶部。 */
  scopeKey?: string;
  /** 检查器当前查看的环境：该行加标记。 */
  inspectedKey?: ProfileKey | null;
  /** 隐藏（切到其他视图但保持挂载）时不测量、不滚动。 */
  hidden?: boolean;
  /** 只影响一行的失败（docs/27a §2.3「行内」），按 profileKey。 */
  rowErrors?: ReadonlyMap<ProfileKey, RowError>;
  /** 显示的是旧快照（最近一次刷新失败）：接管等依赖新锁的动作暂停。 */
  stale?: boolean;
}

export function ProfileTable(props: ProfileTableProps) {
  const {
    profiles: given,
    me,
    thisMachine,
    local,
    busy,
    pending,
    proxyActions,
    personas,
    twins,
    sharing,
    selected,
    onToggleAll,
    onSelectMany,
    showProject,
    empty,
    density = "default",
    scopeKey,
    inspectedKey,
    hidden,
    rowErrors,
    stale,
  } = props;
  const { t, resolved } = useI18n();
  const [whenStyle] = useWhenStyle();
  // Marked whenever there IS a server: the question the source mark answers
  // is "is this on the server", and it exists as soon as there is a server.
  const hasServer = !local;
  // 绑定线路的环境（R9）：与 App 的 ActionContext 同一个启动闸，行上的「去修复」才与网络列一致。
  const routeGate = useRouteGate(given);
  const ctx: ActionContext = useMemo(
    () => ({ local, userId: me?.user_id, machine: thisMachine, pending, personas: personas ?? null, hostOs: HOST_OS, twins, stale, routeGate }),
    [local, me?.user_id, thisMachine, pending, personas, twins, stale, routeGate],
  );
  const selectable = selected !== undefined && props.onToggle !== undefined && onToggleAll !== undefined;
  const canCheckRole = me?.role === "owner" || me?.role === "admin";

  // 回调经 ref 转发：行拿到的是引用稳定的包装函数。
  const handlersRef = useRef<RowHandlers>(props);
  handlersRef.current = props;
  const handlers = useMemo(() => {
    const names: HandlerName[] = [
      "onOpen", "onTakeOver", "onStop", "onFix", "onRecheck", "onEdit", "onEditProxy", "onCheckProxy",
      "onRotateProxy", "onDelete", "onExtensions", "onShare", "onNetwork", "onClone", "onInspect", "onToggle",
      "onRowErrorFix", "onRowErrorDismiss",
    ];
    const out: Record<string, unknown> = {};
    for (const n of names) {
      out[n] = (...args: unknown[]) => (handlersRef.current[n] as ((...a: unknown[]) => void) | undefined)?.(...args);
    }
    return out as unknown as Required<RowHandlers>;
  }, []);
  // 哪些可选动作存在：决定菜单项是否出现（不随回调身份变化）。
  const has = {
    fix: !!props.onFix,
    recheck: !!props.onRecheck,
    edit: !!props.onEdit,
    editProxy: !!props.onEditProxy,
    checkProxy: !!props.onCheckProxy,
    rotateProxy: !!props.onRotateProxy,
    del: !!props.onDelete,
    extensions: !!props.onExtensions,
    share: !!props.onShare,
    network: !!props.onNetwork,
    clone: !!props.onClone,
    inspect: !!props.onInspect,
  };
  const hasKey = Object.entries(has).filter(([, v]) => v).map(([k]) => k).join(",");
  // eslint 风格的依赖：只在可用动作的集合变化时换新对象
  const available = useMemo(() => has, [hasKey]);

  // Sorted here, before windowing, so the window is a slice of the sorted
  // list. Selection is by key, so a re-sort keeps what was ticked.
  const sort = useSort<SortKey>("xiumbrowser.sort.profiles", SORT_KEYS);
  const profiles = useMemo(
    () =>
      sortRows(given, sort, (p, key) => {
        switch (key) {
          case "name":
            return p.name;
          case "project":
            return [p.project_name, p.name];
          case "proxy": {
            // Exit country first, then the saved label that identifies it.
            const action = p.proxy && (p.origin === "local" || p.origin === "team") ? proxyActions?.get(proxyActionKey(p.origin, p.proxy.id)) : undefined;
            const exit = proxyExit(action, { country: p.proxy?.country, ip: p.proxy?.last_ip });
            return [exit?.country, p.proxy?.name || p.proxy?.display, p.name];
          }
          case "status": {
            // The account's stage first: that is what a farm sorts by. Then
            // open here, in use elsewhere, idle.
            const open = isOpenHere(p, ctx);
            return [(p.status ?? "").trim().toLowerCase(), open ? 0 : p.lock ? 1 : 2, p.name];
          }
          case "lastOpened":
            return p.last_opened_at ? Date.parse(p.last_opened_at) : null;
        }
      }),
    [given, sort.key, sort.dir, proxyActions, ctx],
  );
  const keys = useMemo(() => profiles.map(profileKey), [profiles]);

  // ── 尺寸与列预算 ──
  const wrapRef = useRef<HTMLDivElement>(null);
  const size = useElementSize(wrapRef);
  // 操作列按当前语言最长的主动作文字预留，「打开中」等状态切换时按钮宽度不变。
  const labelWidth = useMemo(() => measureLongest([
    t("row.open"), t("row.close"), t("row.takeOver"), t("row.fix"), t("row.opening"), t("row.closing"), t("bar.refresh"),
  ]), [t]);
  const plan = useMemo(
    () => planColumns(size.width || 1000, { selectable, showProject, actionsWidth: actionsWidthFor(labelWidth) }),
    [size.width, selectable, showProject, labelWidth],
  );

  // ── 行高：按密度固定；缩放或辅助字体导致内容溢出时提高到实测值 ──
  const nominal = DENSITY_HEIGHT[density];
  const [measured, setMeasured] = useState<{ density: Density; height: number } | null>(null);
  const rowHeight = measured && measured.density === density ? Math.max(nominal, measured.height) : nominal;

  // ── 滚动、窗口与锚点 ──
  const [scrollTop, setScrollTop] = useState(0);
  const anchorRef = useRef<Anchor | null>(null);
  const viewport = Math.max(0, size.height - HEADER_H);
  const win = virtualWindow({ count: profiles.length, rowHeight, scrollTop, viewport });

  const keysRef = useRef(keys);
  keysRef.current = keys;
  const windowedRef = useRef(win.windowed);
  windowedRef.current = win.windowed;
  // 滚动时总是记下锚点（切换密度、静置刷新要用）；只有窗口化时才需要重渲染。
  const onScroll = useCallback(() => {
    const el = wrapRef.current;
    if (!el) {
      return;
    }
    anchorRef.current = anchorAt(el.scrollTop, rowHeight, keysRef.current);
    if (windowedRef.current) {
      setScrollTop(el.scrollTop);
    }
  }, [rowHeight]);

  // 行高变化（切换密度）或行序变化（排序、筛选、静置刷新）：按锚点键找回同一行。
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el || hidden) {
      return;
    }
    const target = scrollTopFor(anchorRef.current, rowHeight, keys);
    if (target !== null && Math.abs(target - el.scrollTop) > 1) {
      el.scrollTop = target;
    }
    // 数据减少后浏览器已夹紧 scrollTop：同步到状态，窗口随之夹紧
    if (el.scrollTop !== scrollTop) {
      setScrollTop(el.scrollTop);
    }
  }, [rowHeight, keys]);

  // 换范围（项目、来源、账号）：回到顶部，锚点作废。
  const firstScope = useRef(true);
  useLayoutEffect(() => {
    if (firstScope.current) {
      firstScope.current = false;
      return;
    }
    anchorRef.current = null;
    if (wrapRef.current) {
      wrapRef.current.scrollTop = 0;
    }
    setScrollTop(0);
  }, [scopeKey]);

  // 实测首行高度：比密度额定值高（大字号、150% 缩放）时以实测为准，再按它窗口化。
  useLayoutEffect(() => {
    if (hidden) {
      return;
    }
    const first = wrapRef.current?.querySelector<HTMLTableRowElement>("tbody tr[data-row]");
    if (!first) {
      return;
    }
    const h = Math.round(first.getBoundingClientRect().height);
    if (h > nominal + 1 && (!measured || measured.density !== density || Math.abs(measured.height - h) > 1)) {
      setMeasured({ density, height: h });
    } else if (h <= nominal + 1 && measured && measured.density === density) {
      setMeasured(null);
    }
  }, [density, plan, resolved, hidden, profiles.length > 0]);

  // ── 键盘移动与按键聚焦 ──
  const pendingFocus = useRef<{ key: string; part: "name" | "check" } | null>(null);
  const lastKeys = useRef<readonly string[]>(keys);
  const focusRow = useCallback(
    (key: string, part: "name" | "check" = "name"): boolean => {
      const el = wrapRef.current;
      const list = keysRef.current;
      let index = list.indexOf(key);
      if (index < 0) {
        // 行已不在（被删除或筛掉）：定位到原位置的下一行，没有则表头。
        const old = lastKeys.current.indexOf(key);
        if (old < 0 || list.length === 0) {
          el?.querySelector<HTMLElement>("thead button, thead input")?.focus();
          return false;
        }
        index = Math.min(old, list.length - 1);
        key = list[index];
      }
      if (el) {
        el.scrollTop = revealRow(index, rowHeight, el.scrollTop, el.clientHeight, HEADER_H);
        setScrollTop(el.scrollTop);
        // 目标行已在 DOM 中：立即聚焦；否则等窗口挂载它之后在布局阶段聚焦。
        const row = el.querySelector<HTMLElement>(`tr[data-key="${CSS.escape(key)}"]`);
        const target = row?.querySelector<HTMLElement>(part === "check" ? "input[type=checkbox]" : ".rowName");
        if (target) {
          target.focus({ preventScroll: true });
          return true;
        }
      }
      pendingFocus.current = { key, part };
      return true;
    },
    [rowHeight],
  );
  useLayoutEffect(() => {
    const want = pendingFocus.current;
    if (!want) {
      return;
    }
    const row = wrapRef.current?.querySelector<HTMLElement>(`tr[data-key="${CSS.escape(want.key)}"]`);
    const target = row?.querySelector<HTMLElement>(want.part === "check" ? "input[type=checkbox]" : ".rowName");
    if (target) {
      pendingFocus.current = null;
      target.focus({ preventScroll: true });
    }
  });
  useEffect(() => {
    lastKeys.current = keys;
  }, [keys]);
  // 覆盖层关闭时触发行若已被虚拟列表卸载，overlay.ts 经这里按键找回。
  useEffect(() => {
    if (hidden) {
      return;
    }
    return registerRowFocus((key) => focusRow(key));
  }, [focusRow, hidden]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (isComposing(e)) {
      return;
    }
    const target = e.target as HTMLElement;
    const row = target.closest<HTMLElement>("tr[data-key]");
    // ⌘/Ctrl+A 只在列表导航焦点内全选匹配结果（输入框里保持原义）
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a" && !target.closest("input:not([type=checkbox]), textarea")) {
      if (selectable) {
        e.preventDefault();
        if (!summary?.all) {
          onToggleAll?.();
        }
      }
      return;
    }
    if (!row) {
      return;
    }
    const key = row.getAttribute("data-key")!;
    const index = keys.indexOf(key);
    const part = target.matches("input[type=checkbox]") ? "check" : "name";
    let next = -1;
    if (e.key === "ArrowDown") {
      next = Math.min(keys.length - 1, index + 1);
    } else if (e.key === "ArrowUp") {
      next = Math.max(0, index - 1);
    } else if (e.key === "Home" && (e.ctrlKey || e.metaKey || part === "name")) {
      next = 0;
    } else if (e.key === "End" && (e.ctrlKey || e.metaKey || part === "name")) {
      next = keys.length - 1;
    }
    if (next >= 0 && (target.matches(".rowName") || part === "check")) {
      e.preventDefault();
      focusRow(keys[next], part);
    }
  };

  // Shift 点击复选框：从上一次点击的行到这一行，按当前排序连续选中。
  const rangeFrom = useRef<string | null>(null);
  const onToggleRow = useCallback(
    (key: ProfileKey, shift: boolean) => {
      const list = keysRef.current;
      if (shift && rangeFrom.current && handlersRef.current.onToggle) {
        const a = list.indexOf(rangeFrom.current);
        const b = list.indexOf(key);
        if (a >= 0 && b >= 0 && onSelectManyRef.current) {
          const [lo, hi] = a < b ? [a, b] : [b, a];
          onSelectManyRef.current(list.slice(lo, hi + 1));
          rangeFrom.current = key;
          return;
        }
      }
      // 排序或筛选变化后锚点失效则按普通点击处理
      rangeFrom.current = key;
      handlersRef.current.onToggle?.(key);
    },
    [],
  );
  const onSelectManyRef = useRef(onSelectMany);
  onSelectManyRef.current = onSelectMany;
  useEffect(() => {
    // 排序与筛选变化：清除失效的范围起点
    if (rangeFrom.current && !keys.includes(rangeFrom.current)) {
      rangeFrom.current = null;
    }
  }, [keys]);

  // 表头复选框按可见结果集（排序后的完整列表，含窗口外的行）计算。
  const summary = selectable ? selectionSummary(keys, selected) : null;
  const visible = win.windowed ? profiles.slice(win.start, win.end) : profiles;
  const now = useNow();

  return (
    <div
      ref={wrapRef}
      className={`tableWrap density-${density} tier-${plan.tier}`}
      style={{ "--row-h": `${rowHeight}px` } as React.CSSProperties}
      onScroll={onScroll}
      hidden={hidden}
    >
      {profiles.length === 0 ? (
        (empty ?? <p className="empty pad">{t("row.emptyProject")}</p>)
      ) : (
        <table className="grid profileGrid" aria-rowcount={profiles.length + 1} onKeyDown={onKeyDown}>
          <colgroup>
            {plan.columns.map((c) => (
              <col key={c.id} style={c.width === null ? undefined : { width: c.width }} />
            ))}
          </colgroup>
          <thead>
            <tr aria-rowindex={1}>
              {plan.columns.map((c) => (
                <HeaderCell key={c.id} id={c.id} sort={sort} summary={summary} onToggleAll={onToggleAll} t={t} />
              ))}
            </tr>
          </thead>
          <tbody>
            {win.padTop > 0 && (
              <tr aria-hidden="true" className="spacer" style={{ height: win.padTop }}>
                <td colSpan={plan.columns.length} />
              </tr>
            )}
            {visible.map((p, i) => {
              const key = keys[win.start + i];
              const proxyAction = p.proxy && (p.origin === "local" || p.origin === "team") ? proxyActions?.get(proxyActionKey(p.origin, p.proxy.id)) : undefined;
              return (
                <ProfileRow
                  key={key}
                  p={p}
                  rowKey={key}
                  index={win.start + i}
                  plan={plan}
                  ctx={ctx}
                  picked={selectable && selected!.has(key)}
                  selectable={selectable}
                  inspected={inspectedKey === key}
                  busy={busy}
                  hasServer={hasServer}
                  canCheckRole={canCheckRole}
                  proxyAction={proxyAction}
                  sharedExit={sharing?.get(p.id) ?? 0}
                  handlers={handlers}
                  onToggleRow={onToggleRow}
                  available={available}
                  primaryWidth={Math.ceil(labelWidth) + 22}
                  whenStyle={whenStyle}
                  now={now}
                  rowError={rowErrors?.get(key)}
                />
              );
            })}
            {win.padBottom > 0 && (
              <tr aria-hidden="true" className="spacer" style={{ height: win.padBottom }}>
                <td colSpan={plan.columns.length} />
              </tr>
            )}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** 「x 分钟前」按分钟刷新一次即可；行组件以它为依赖，不在每次轮询时重算。 */
function useNow(): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 60_000));
  useEffect(() => {
    const h = setInterval(() => setNow(Math.floor(Date.now() / 60_000)), 30_000);
    return () => clearInterval(h);
  }, []);
  return now;
}

let measureCanvas: HTMLCanvasElement | null = null;
/** 用画布按正文字体测量最长的文字宽度（CSS px）。 */
function measureLongest(labels: string[]): number {
  try {
    measureCanvas ??= document.createElement("canvas");
    const g = measureCanvas.getContext("2d");
    if (!g) {
      return 56;
    }
    const family = getComputedStyle(document.body).fontFamily || "system-ui";
    g.font = `400 13px ${family}`;
    return Math.max(...labels.map((l) => g.measureText(l).width));
  } catch {
    return 56;
  }
}

const COLUMN_TITLE: Partial<Record<ColumnId, Key>> = {
  name: "col.name",
  project: "col.project",
  network: "col.proxy",
  status: "col.status",
  lastOpened: "col.lastOpened",
};

const COLUMN_SORT: Partial<Record<ColumnId, SortKey>> = {
  name: "name",
  project: "project",
  network: "proxy",
  status: "status",
  lastOpened: "lastOpened",
};

function HeaderCell({
  id,
  sort,
  summary,
  onToggleAll,
  t,
}: {
  id: ColumnId;
  sort: ReturnType<typeof useSort<SortKey>>;
  summary: { all: boolean; some: boolean } | null;
  onToggleAll?: () => void;
  t: (key: Key, vars?: Record<string, string | number>) => string;
}) {
  if (id === "select") {
    return (
      <th className="checkCol">
        {summary && (
          <input
            type="checkbox"
            aria-label={t("row.selectAll")}
            checked={summary.all}
            // Neither on nor off: some rows are picked.
            ref={(el) => {
              if (el) {
                el.indeterminate = summary.some;
              }
            }}
            onChange={onToggleAll}
          />
        )}
      </th>
    );
  }
  if (id === "actions") {
    return <th className="actionsCol" aria-label={t("ws.more")} />;
  }
  const k = COLUMN_SORT[id]!;
  return (
    <SortTh k={k} sort={sort} first={k === "lastOpened" ? "desc" : "asc"}>
      {t(COLUMN_TITLE[id]!)}
    </SortTh>
  );
}

interface RowProps {
  p: Profile;
  rowKey: ProfileKey;
  index: number;
  plan: ColumnPlan;
  ctx: ActionContext;
  picked: boolean;
  selectable: boolean;
  inspected: boolean;
  busy: boolean;
  hasServer: boolean;
  canCheckRole: boolean;
  proxyAction: ProxyAction | undefined;
  sharedExit: number;
  handlers: Required<RowHandlers>;
  onToggleRow: (key: ProfileKey, shift: boolean) => void;
  available: Record<string, boolean>;
  primaryWidth: number;
  whenStyle: WhenStyle;
  /** 分钟级时间戳：「x 分钟前」随它更新。 */
  now: number;
  rowError?: RowError;
}

/** 一行环境。记忆化：只有这一行的数据、勾选、在途操作或代理检测结果变化时重画。 */
const ProfileRow = memo(function ProfileRow({
  p,
  rowKey: key,
  index,
  plan,
  ctx,
  picked,
  selectable,
  inspected,
  busy,
  hasServer,
  canCheckRole,
  proxyAction,
  sharedExit: shared,
  handlers: h,
  onToggleRow,
  available,
  primaryWidth,
  whenStyle,
  rowError,
}: RowProps) {
  const { t, resolved } = useI18n();
  const state = profileState(p, ctx);
  const canReveal = p.permissions.includes("reveal_secrets");
  const canEdit = p.permissions.includes("edit_profile");
  const check = proxyAction?.action === "check" ? proxyAction : undefined;
  const rotation = proxyAction?.action === "rotate" ? proxyAction : undefined;
  const canCheckProxy = (p.origin === "local" || p.origin === "team") && (p.origin === "local" || canCheckRole);
  const canRotateProxy = p.origin === "local" && !!p.proxy?.has_rotation && canEdit;
  const checkLabel = check?.status === "pending" ? t("px.checking") : t("px.check");
  const checkTitle = check?.status === "ok" ? t("px.checkOk", { ms: check.ms ?? 0 }) : check?.status === "error" ? (check.error ?? t("px.checkBad")) : checkLabel;
  const rotationLabel = rotation?.status === "pending" ? t("px.rotating") : t("px.rotateNow");
  const rotationTitle = rotation?.status === "error" ? (rotation.error ?? t("px.rotateFailed")) : rotationLabel;
  const exit = proxyExit(proxyAction, { country: p.proxy?.country, ip: p.proxy?.last_ip });
  const open = state.presence === "openHere";
  const why = reasonText(t, p, state);
  // What the row says about itself (docs/12 B). A red verdict disables Open
  // with the reason: the contradiction is the ban, not the fingerprint.
  const verdict = state.verdict;
  const verdictText = verdict.notes.map((n) => t(n.key, n.vars)).join(" · ");
  const source = p.origin === "local" ? t("ws.sourceLocal") : t("ws.sourceTeam");

  // 使用状态：与操作列、筛选计数、批量栏同源（profileState）。
  const presence = (() => {
    if (state.presence === "pending") {
      return <span className="state free pending">{t(state.pending === "stop" ? "row.closing" : "row.opening")}</span>;
    }
    if (open) {
      return <span className="state mineLock">{t("row.openHere")}</span>;
    }
    if (state.presence === "elsewhere" && p.lock) {
      const text = t("row.inUse", { who: p.lock.user_email, machine: p.lock.machine_name });
      return (
        <span className="state lock" title={text}>
          {text}
        </span>
      );
    }
    if (state.presence === "verifying") {
      return <span className="state lock">{t("row.verifying")}</span>;
    }
    if (state.presence === "needsFix") {
      return (
        <span className="state lock" title={why ?? undefined}>
          {t("row.needsFix")}
        </span>
      );
    }
    return <span className="state free">{t("row.idle")}</span>;
  })();

  // 行内错误：只影响这一行的失败留在原行，点原因去修（缺代理打开代理页签，Cookie 密钥丢失询问是否放弃），× 关闭。
  const errorLine = rowError ? (
    <span className="rowError small" role="alert" data-row-error>
      {rowError.fix ? (
        <button type="button" className="linky ellipsis" title={rowError.text} onClick={() => h.onRowErrorFix(p)}>
          {rowError.text}
        </button>
      ) : (
        <span className="ellipsis" title={rowError.text}>{rowError.text}</span>
      )}
      <button type="button" className="rowErrorClose" aria-label={t("app.dismiss")} title={t("app.dismiss")} onClick={() => h.onRowErrorDismiss(p)}>
        ×
      </button>
    </span>
  ) : null;

  // The account's own stage beside the lock's state (5.5). 色相交给样式按主题取明暗。
  const stage = p.status
    ? (() => {
        const hue = statusHue(p.status);
        return (
          <span className={hue === null ? "stage" : "stage hued"} style={hue === null ? undefined : ({ "--stage-h": hue } as React.CSSProperties)}>
            {isSuggested(p.status) ? t(`status.${p.status.trim().toLowerCase()}` as never) : p.status}
          </span>
        );
      })()
    : null;

  const tags =
    p.tags.length > 0 ? (
      <span className="tags">
        {p.tags.slice(0, 2).map((x) => (
          <span key={x}>{x}</span>
        ))}
        {p.tags.length > 2 && <span title={p.tags.slice(2).join(", ")}>+{p.tags.length - 2}</span>}
      </span>
    ) : null;

  const project = p.project_name ?? t("col.noProject");

  // 名称第二行：按列预算决定放标签、项目或摘要。
  // 最窄一档没有状态列：第二行显示来源与使用状态（docs/27a 列预算 <580）。
  const nameLine2 = errorLine && plan.summaryLine ? (
    <span className="line2 ellipsis">{errorLine}</span>
  ) : plan.summaryLine ? (
    <span className="line2 small ellipsis summaryLine" title={`${source} · ${project}`}>
      <span className="muted">{source} · </span>
      {presence}
    </span>
  ) : plan.projectInName || plan.showTags ? (
    <span className="line2 muted small ellipsis">
      {plan.projectInName && <span className="projectInline">{project}</span>}
      {plan.projectInName && plan.showTags && tags && <span aria-hidden="true"> · </span>}
      {plan.showTags && tags}
    </span>
  ) : hasServer ? (
    <span className="line2 muted small ellipsis">{source}</span>
  ) : null;

  const menu: MenuItem[] = [];
  if (available.edit && canEdit) {
    menu.push({ key: "edit", label: t("row.edit"), icon: "pencil", disabled: busy || !state.allowed.edit, onSelect: () => h.onEdit(p) });
  }
  if (available.clone && canEdit) {
    menu.push({ key: "clone", label: t("bp.clone"), icon: "copy", disabled: busy, onSelect: () => h.onClone(p) });
  }
  // 绑定线路的环境（R9）：单节点的「编辑代理 / 检测 / 轮换」不适用，线路在代理页「线路」页签里管理。
  const onRoute = profileRouteId(p) !== null;
  if (available.editProxy && canEdit && p.proxy && !onRoute) {
    menu.push({ key: "proxy", label: t("px.edit"), icon: "route", disabled: busy, onSelect: () => h.onEditProxy(p) });
  }
  if (available.share && state.allowed.share) {
    menu.push({ key: "share", label: t("row.shareShort"), title: t("row.shareHint"), icon: "lock", disabled: busy, groupStart: menu.length > 0, onSelect: () => h.onShare(p) });
  }
  const dataStart = menu.length;
  if (available.extensions && canEdit) {
    menu.push({ key: "ext", label: t("ext.extensions"), icon: "puzzle", disabled: busy || !state.allowed.edit, onSelect: () => h.onExtensions(p) });
  }
  if (available.network && p.proxy) {
    menu.push({ key: "net", label: t("net.current"), icon: "globe", onSelect: () => h.onNetwork(p) });
  }
  if (available.checkProxy && canCheckProxy && p.proxy && !onRoute) {
    menu.push({ key: "check", label: checkLabel, title: checkTitle, icon: "probe", disabled: busy || proxyAction?.status === "pending", onSelect: () => h.onCheckProxy(p) });
  }
  if (available.rotateProxy && canRotateProxy && !onRoute) {
    menu.push({ key: "rotate", label: rotationLabel, title: rotationTitle, icon: "refresh", disabled: busy || proxyAction?.status === "pending", onSelect: () => h.onRotateProxy(p) });
  }
  if (menu.length > dataStart && dataStart > 0) {
    menu[dataStart] = { ...menu[dataStart], groupStart: true };
  }
  if (available.del && p.permissions.includes("delete_profile")) {
    menu.push({
      key: "delete",
      label: t("row.delete"),
      icon: "trash",
      danger: true,
      groupStart: menu.length > 0,
      title: open ? t("row.closeFirst") : undefined,
      disabled: busy || !state.allowed.delete,
      onSelect: () => h.onDelete(p),
    });
  }

  const cells: Record<ColumnId, React.ReactNode> = {
    select: (
      <td className="checkCol" key="select">
        {selectable && (
          <input
            type="checkbox"
            aria-label={p.name}
            checked={picked}
            onChange={() => {}}
            onClick={(e) => onToggleRow(key, e.shiftKey)}
            onKeyDown={(e) => {
              // Space 由浏览器切换并触发 click；这里不额外处理
              if (e.key === "Enter") {
                e.preventDefault();
              }
            }}
          />
        )}
      </td>
    ),
    name: (
      <td className="nameCell" key="name">
        <div className="cellLines">
          <span className="nameLine">
            {/* Where the profile opens, as a two-letter badge in the
                platform's colour. Derived from the start URLs, never fetched. */}
            {(() => {
              const pl = platformOf(p.start_urls);
              return pl ? (
                <span className="platform" title={pl.name} style={{ background: `hsl(${pl.hue} 45% 30%)`, color: `hsl(${pl.hue} 80% 88%)` }}>
                  {pl.mark}
                </span>
              ) : null;
            })()}
            {available.inspect ? (
              <button type="button" className="rowName ellipsis" onClick={() => h.onInspect(p)} aria-haspopup="dialog">
                <bdi>{p.name}</bdi>
              </button>
            ) : (
              <span className="rowName ellipsis" tabIndex={-1}>
                <bdi>{p.name}</bdi>
              </span>
            )}
            {/* 来源标记：本机用笔记本，团队用双人。图形只表来源，读屏读出文字。 */}
            {hasServer && (
              <span className="mark" title={p.origin === "local" ? t("col.onlyHereWhy") : source} role="img" aria-label={source}>
                <Icon name={p.origin === "local" ? "laptop" : "people"} size={13} />
              </span>
            )}
            {p.shared_with > 0 && (
              <span className="mark" title={t("col.sharedWith", { n: String(p.shared_with) })}>
                <Icon name="share" size={13} />
                <span className="markN">{p.shared_with}</span>
              </span>
            )}
            {/* The consistency verdict, only when there is one to give. */}
            {verdict.level !== "ok" && (
              <span className={`mark verdict ${verdict.level}`} title={verdictText} role="img" aria-label={verdictText}>
                <Icon name="alert" size={13} />
              </span>
            )}
          </span>
          {nameLine2}
        </div>
      </td>
    ),
    project: (
      <td className="muted" key="project">
        <span className="ellipsis cellOne">{p.project_name ?? <span className="dim">{t("col.noProject")}</span>}</span>
      </td>
    ),
    network: (
      <td key="network">
        {profileRouteId(p) !== null ? (
          <RouteNetwork p={p} />
        ) : p.proxy ? (
          <div className="cellLines proxyCell">
            <span className="proxyLabelRow">
              {available.checkProxy && canCheckProxy && (
                <span className={`proxyCheck proxyCheck-${check?.status ?? "idle"}`}>
                  <IconButton icon="probe" label={checkLabel} title={checkTitle} disabled={busy || proxyAction?.status === "pending"} onClick={() => h.onCheckProxy(p)} />
                </span>
              )}
              {available.rotateProxy && canRotateProxy && (
                <span className={`proxyRotate proxyRotate-${rotation?.status ?? "idle"}`}>
                  <IconButton icon="refresh" label={rotationLabel} title={rotationTitle} disabled={busy || proxyAction?.status === "pending"} onClick={() => h.onRotateProxy(p)} />
                </span>
              )}
              {available.network ? (
                <button type="button" className="proxyLabel linkish ellipsis" title={`${p.proxy.name || p.proxy.display} · ${t("net.current")}`} onClick={() => h.onNetwork(p)}>
                  {p.proxy.name || p.proxy.display}
                </button>
              ) : (
                <span className="proxyLabel ellipsis" title={p.proxy.name}>
                  {p.proxy.name || p.proxy.display}
                </span>
              )}
            </span>
            {/* 第二行只放一条：失败优先，其次出口，再次「尚未检测」。 */}
            {check?.status === "error" ? (
              <span className="line2 warn small ellipsis" title={check.error}>
                {t(check.errorCode === "noIp" ? "px.checkNoIp" : "px.checkBad")}
              </span>
            ) : rotation?.status === "error" ? (
              <span className="line2 warn small ellipsis" title={rotation.error}>
                {rotation.error ?? t("px.rotateFailed")}
              </span>
            ) : check?.status === "pending" && check.afterRotation ? (
              <span className="line2 muted small">{t("px.checking")}</span>
            ) : exit?.country || exit?.ip || !canReveal || shared >= 2 ? (
              <span className="line2 muted small ellipsis">
                {exit?.country && (
                  <>
                    <span className="flag">{flag(exit.country)}</span> {exit.country}
                  </>
                )}
                {exit?.country && exit?.ip && " · "}
                {exit?.ip && <span className="mono">{exit.ip}</span>}
                {!canReveal && (
                  <>
                    {(exit?.country || exit?.ip) && " · "}
                    {t("row.masked")}
                  </>
                )}
                {shared >= 2 && (
                  <span>
                    {(exit?.country || exit?.ip || !canReveal) && " · "}
                    {t("row.sharedExit", { n: shared })}
                  </span>
                )}
              </span>
            ) : (
              <span className="line2 muted small">{t("row.proxyUnchecked")}</span>
            )}
          </div>
        ) : (
          // Not cosmetic: the agent refuses to launch without one, unless this
          // profile has been given permission — and then the row says so.
          <span className="warn ellipsis cellOne">{p.proxy_problem === "missing" ? t("row.proxyMissing") : p.allow_no_proxy ? t("row.noProxyAllowed") : t("row.noProxy")}</span>
        )}
      </td>
    ),
    status: (
      <td key="status">
        <div className="cellLines">
          <span className="ellipsis">{presence}</span>
          {errorLine ? <span className="line2">{errorLine}</span> : stage && <span className="line2">{stage}</span>}
        </div>
      </td>
    ),
    lastOpened: (
      <td className="muted small" key="lastOpened">
        <div className="cellLines">
          {/* docs/12: the metric that matters is which profiles have gone stale. */}
          <span className="ellipsis">
            {p.last_opened_at
              ? (() => {
                  const w = when(p.last_opened_at, whenStyle, resolved);
                  return <span title={w.title}>{w.text}</span>;
                })()
              : t("row.never")}
          </span>
          {p.origin === "team" && p.bundle_bytes != null && (
            <span className="line2 ellipsis" title={t("row.onServerWhat")}>
              {t("row.onServer", { size: formatSize(p.bundle_bytes) })}
            </span>
          )}
        </div>
      </td>
    ),
    actions: (
      <td className="actions" key="actions">
        <div className="rowActions">
          {state.presence === "pending" && (
            <button type="button" className="rowPrimary" disabled aria-busy="true" style={{ minWidth: primaryWidth }}>
              {t(state.pending === "stop" ? "row.closing" : "row.opening")}
            </button>
          )}
          {state.primary === "open" && (
            <button
              type="button"
              className="rowPrimary"
              disabled={busy}
              style={{ minWidth: primaryWidth }}
              title={verdict.level === "warn" ? verdictText : undefined}
              aria-label={`${t("row.open")} ${p.name}`}
              onClick={() => h.onOpen(p)}
            >
              {t("row.open")}
            </button>
          )}
          {state.primary === "close" && (
            <button type="button" className="rowPrimary ghost" disabled={busy} style={{ minWidth: primaryWidth }} aria-label={`${t("row.close")} ${p.name}`} onClick={() => h.onStop(p)}>
              {t("row.close")}
            </button>
          )}
          {state.primary === "takeOver" && (
            <button type="button" className="rowPrimary danger" disabled={busy} style={{ minWidth: primaryWidth }} aria-label={`${t("row.takeOver")} ${p.name}`} onClick={() => h.onTakeOver(p)}>
              {t("row.takeOver")}
            </button>
          )}
          {state.primary === "fix" && available.fix && (
            <button type="button" className="rowPrimary ghost" disabled={busy} style={{ minWidth: primaryWidth }} title={why ?? undefined} onClick={() => h.onFix(p)}>
              {t("row.fix")}
            </button>
          )}
          {state.primary === "refresh" && available.recheck && (
            <button type="button" className="rowPrimary ghost" disabled={busy} style={{ minWidth: primaryWidth }} title={why ?? undefined} onClick={() => h.onRecheck()}>
              {t("bar.refresh")}
            </button>
          )}
          {/* 没有可执行的主动作：给出与批量预览、命令面板相同的原因。 */}
          {state.presence !== "pending" && (state.primary === "none" || (state.primary === "fix" && !available.fix)) && why && (
            <span className="rowReason muted small ellipsis" style={{ width: primaryWidth }} title={why}>
              {state.reason === "row.askThem" ? t("row.askThem") : t(state.reason ?? "row.needsFix")}
            </span>
          )}
          {menu.length > 0 ? (
            <MenuButton label={t("ws.rowMenu", { name: p.name })} iconOnly className="icon rowMore" items={menu}>
              <Icon name="more" size={16} />
            </MenuButton>
          ) : (
            <span className="rowMoreGap" />
          )}
        </div>
      </td>
    ),
  };

  return (
    <tr
      data-row
      data-key={key}
      aria-rowindex={index + 2}
      aria-selected={selectable ? picked : undefined}
      className={`${picked ? "picked" : ""}${inspected ? " inspected" : ""}`}
    >
      {plan.columns.map((c) => cells[c.id])}
    </tr>
  );
});
