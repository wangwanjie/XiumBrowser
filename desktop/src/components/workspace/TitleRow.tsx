// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { memo, type ReactNode } from "react";
import { useI18n } from "../../i18n";
import type { Project } from "../../api";
import { Icon } from "../Icon";
import { MenuButton, type MenuItem } from "./Popover";

/** 标题行（固定 52 px，docs/27a §1）。
 *
 *  左：页名与范围；中：命令入口或批量工具；右：新建环境。
 *  **勾选后只替换中间的内容**：左侧标题与右侧主动作保持原坐标，行高不变，
 *  表格上沿不随选择移动（A05）。中间容器固定、溢出裁切，批量按钮按需折叠。 */
function TitleRowImpl({
  title,
  scope,
  count,
  middle,
  onCommand,
  commandHidden,
  activity,
  newProfile,
}: {
  title: string;
  /** 环境页的范围：完整导航时是文字，窄栏时是项目菜单（项目选择移到标题前部）。 */
  scope?: {
    current: Project | null;
    projects: Project[];
    asMenu: boolean;
    onSelect: (p: Project | null) => void;
  };
  count?: number;
  middle?: ReactNode;
  onCommand: () => void;
  /** 选择模式：命令入口归入「更多」，键盘 ⌘K 保留。 */
  commandHidden: boolean;
  /** 活动入口（docs/27a §1「活动 2」）：徽标为进行中与需处理的数量；与检查器共用右侧位置。 */
  activity?: { count: number; running: boolean; open: boolean; onToggle: () => void };
  newProfile: {
    /** 是否为本页唯一的高强调动作；其他页面降为普通按钮。 */
    primary: boolean;
    onNew: () => void;
    more: MenuItem[];
  };
}) {
  const { t } = useI18n();
  const scopeLabel = scope ? (scope.current?.name ?? t("ws.allProfiles")) : null;
  return (
    <header className="titleRow">
      <div className="titleScope">
        <h1 className="ellipsis">{title}</h1>
        {scope && (
          <>
            <span className="titleSep" aria-hidden="true">/</span>
            {scope.asMenu ? (
              <MenuButton
                label={t("ws.scope")}
                className="ghost scopeButton"
                items={[
                  { key: "all", label: t("ws.allProfiles"), onSelect: () => scope.onSelect(null) },
                  ...scope.projects.map((p, i) => ({
                    key: p.id,
                    label: p.name,
                    icon: "folder" as const,
                    groupStart: i === 0,
                    onSelect: () => scope.onSelect(p),
                  })),
                ]}
              >
                <span className="ellipsis">{scopeLabel}</span>
                <Icon name="chevronDown" size={14} />
              </MenuButton>
            ) : (
              <span className="scopeText ellipsis">{scopeLabel}</span>
            )}
          </>
        )}
        {count !== undefined && <span className="titleCount">{count}</span>}
      </div>
      <div className="titleMiddle">{middle}</div>
      <div className="titleEnd">
        {!commandHidden && (
          <button type="button" className="ghost commandButton" onClick={onCommand} title="⌘K / Ctrl+K">
            <Icon name="command" size={14} />
            <span>{t("ws.command")}</span>
          </button>
        )}
        {activity && (
          <button
            type="button"
            className={`ghost activityButton${activity.open ? " active" : ""}`}
            onClick={activity.onToggle}
            aria-pressed={activity.open}
            aria-label={activity.count > 0 ? `${t("act.title")} ${activity.count}` : t("act.title")}
            data-activity-button
          >
            <span className={activity.running ? "activityIcon live" : "activityIcon"} aria-hidden="true">
              <Icon name="activity" size={14} />
            </span>
            <span className="activityLabel">{t("act.title")}</span>
            {activity.count > 0 && <span className="badge">{activity.count}</span>}
          </button>
        )}
        <div className="splitButton">
          <button type="button" className={newProfile.primary ? "primary" : undefined} onClick={newProfile.onNew}>
            <Icon name="plus" size={14} />
            <span>{t("bar.newProfile")}</span>
          </button>
          {newProfile.more.length > 0 && (
            <MenuButton label={t("ws.newMenu")} iconOnly className={newProfile.primary ? "primary splitMore" : "splitMore"} items={newProfile.more}>
              <Icon name="chevronDown" size={14} />
            </MenuButton>
          )}
        </div>
      </div>
    </header>
  );
}

export const TitleRow = memo(TitleRowImpl);
