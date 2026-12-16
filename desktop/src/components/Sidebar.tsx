// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { memo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import type { Me, Project, Shell } from "../api";
import { BrandMark } from "./Brand";
import { Icon, type IconName } from "./Icon";
import { Popover } from "./workspace/Popover";
import { useOverlayLayer } from "../workspace/overlay";
import type { NavMode } from "../workspace/layout";

export type View = "profiles" | "sharedWithMe" | "proxies" | "extensions" | "bookmarks" | "automations" | "assistants" | "trash" | "users";

/** 每个视图的图标：窄栏只显示图标，可访问名与悬浮说明保留文字。 */
const VIEW_ICON: Record<View, IconName> = {
  profiles: "list",
  sharedWithMe: "borrowed",
  proxies: "route",
  extensions: "puzzle",
  bookmarks: "bookmark",
  automations: "play",
  assistants: "sparkle",
  users: "people",
  trash: "trash",
};

/** 「工作」组：找、看、开环境的三处。其余归入「工具与管理」，可折叠（docs/27a 线框）。 */
const WORK: readonly View[] = ["profiles", "sharedWithMe", "proxies"];
const TOOLS: readonly View[] = ["extensions", "bookmarks", "automations", "assistants", "users", "trash"];

const TOOLS_KEY = "xiumbrowser.nav.tools.v1";

function SidebarImpl({
  projects,
  active,
  shell,
  me,
  onSelect,
  onNewProject,
  onSendProject,
  onShareProject,
  onRenameProject,
  onDeleteProject,
  view,
  onView,
  onSettings,
  mode,
  overlay,
  onToggle,
}: {
  projects: Project[];
  active: Project | null;
  shell: Shell;
  me: Me | null;
  onSelect: (p: Project | null) => void;
  onNewProject: (origin: "local" | "team") => void;
  /** Copy every profile in a local folder onto the server, into a project of
   *  the same name. */
  onSendProject: (p: Project) => void;
  /** Give every profile currently in a server project to somebody. */
  onShareProject: (p: Project) => void;
  onRenameProject: (p: Project) => void;
  onDeleteProject: (p: Project) => void;
  view: View;
  onView: (v: View) => void;
  onSettings: () => void;
  /** 导航形态（workspace/layout.ts）：完整 208、中等 176、窄栏 60。 */
  mode: NavMode;
  /** 窄窗口里临时展开、覆盖在内容上。 */
  overlay: boolean;
  /** 折叠 / 展开。 */
  onToggle: () => void;
}) {
  const { t } = useI18n();
  const local = shell.mode === "local";
  const rail = mode === "rail";
  const asideRef = useRef<HTMLElement>(null);
  // 工具组默认展开；折叠状态按版本化键保存，读取失败回到默认。
  const [toolsOpen, setToolsOpen] = useState(() => {
    try {
      return localStorage.getItem(TOOLS_KEY) !== "closed";
    } catch {
      return true;
    }
  });
  // 覆盖展开时是一层弹层：Esc 收起，焦点回到展开按钮。
  useOverlayLayer(overlay, onToggle, { modal: true, element: () => asideRef.current });

  const go = (v: View) => {
    // Choosing Profiles clears the filter. It is the master list: every
    // profile on this machine, whatever project it is in.
    if (v === "profiles") {
      onSelect(null);
    }
    onView(v);
    if (overlay) {
      onToggle();
    }
  };

  const navButton = (v: View) => (
    <button
      key={v}
      type="button"
      data-view={v}
      // Profiles is only "the current section" when no project is filtering
      // it. With one chosen, the highlight belongs on the project — otherwise
      // two rows claim to be where you are.
      className={view === v && !(v === "profiles" && active) ? "nav active" : "nav"}
      aria-current={view === v && !(v === "profiles" && active) ? "page" : undefined}
      aria-label={rail ? t(`nav.${v}` as never) : undefined}
      title={rail ? t(`nav.${v}` as never) : undefined}
      onClick={() => go(v)}
    >
      <Icon name={VIEW_ICON[v]} size={16} />
      {!rail && <span className="ellipsis navLabel">{t(`nav.${v}` as never)}</span>}
    </button>
  );

  // "Shared with me" only when there is a server to be shared from. On a
  // machine working alone it would be a permanently empty room.
  const work = WORK.filter((v) => v !== "sharedWithMe" || !local);

  return (
    <>
      {overlay && <div className="navScrim" onMouseDown={onToggle} />}
      <aside ref={asideRef} className={`sidebar ${rail ? "rail" : mode}${overlay ? " overlay" : ""}`} aria-label={t("nav.groupWork")}>
        <div className="brandRow">
          <BrandMark size={22} />
          {!rail && <span className="brandName">XiumBrowser</span>}
          <button
            type="button"
            className="iconBtn navToggle"
            onClick={onToggle}
            aria-expanded={!rail}
            aria-label={rail ? t("nav.expand") : t("nav.collapse")}
            title={rail ? t("nav.expand") : t("nav.collapse")}
          >
            <Icon name="sidebar" size={16} />
          </button>
        </div>

        <nav>
          {!rail && <div className="section">{t("nav.groupWork")}</div>}
          {work.map(navButton)}

          {/* A heading per world, each with an ordinary +. 窄栏省略项目列表：
              项目选择移到标题前部（TitleRow 的范围菜单）。 */}
          {!rail &&
            (local
              ? ([["local", "app.projects"]] as const)
              : ([
                  ["team", "app.projectsTeam"],
                  ["local", "app.projectsHere"],
                ] as const)
            ).map(([side, label]) => (
              <div key={side} className="navGroup">
                <div className="section">
                  <span className="ellipsis">{t(label as never)}</span>
                  <button
                    type="button"
                    className="iconBtn sectionAdd"
                    onClick={() => onNewProject(side)}
                    aria-label={t(side === "local" ? "app.newProjectHere" : "app.newProject")}
                    title={t(side === "local" ? "app.newProjectHere" : "app.newProject")}
                  >
                    <Icon name="plus" size={14} />
                  </button>
                </div>
                {projects.filter((p) => p.origin === side).length === 0 && (
                  <div className="empty">{side === "team" ? t("app.nothingShared") : t("app.noFoldersHere")}</div>
                )}
                {projects
                  .filter((p) => p.origin === side)
                  .map((p) => (
                    <ProjectRow
                      key={p.id}
                      project={p}
                      current={p.id === active?.id && view === "profiles"}
                      local={local}
                      onOpen={() => {
                        onSelect(p);
                        onView("profiles");
                        if (overlay) {
                          onToggle();
                        }
                      }}
                      onRename={() => onRenameProject(p)}
                      onSend={() => onSendProject(p)}
                      onShare={() => onShareProject(p)}
                      onDelete={() => onDeleteProject(p)}
                    />
                  ))}
              </div>
            ))}

          {rail ? (
            <div className="railTools">{TOOLS.map(navButton)}</div>
          ) : (
            <div className="navGroup">
              <button
                type="button"
                className="section sectionToggle"
                aria-expanded={toolsOpen}
                onClick={() => {
                  const next = !toolsOpen;
                  setToolsOpen(next);
                  try {
                    localStorage.setItem(TOOLS_KEY, next ? "open" : "closed");
                  } catch {
                    // 只在本窗口记住
                  }
                }}
              >
                <span className="ellipsis">{t("nav.groupTools")}</span>
                <Icon name="chevronDown" size={14} />
              </button>
              {/* 收起时当前所在的工具页仍然列出，避免「我在哪」丢失 */}
              {TOOLS.filter((v) => toolsOpen || v === view).map(navButton)}
            </div>
          )}
        </nav>

        <div className="foot">
          {/* docs/12 wants connection state permanently visible. Who and where
              matter for the same reason: on a machine that can reach two
              organisations, sending work to the wrong one is a mistake that only
              surfaces much later. 窄栏只保留设置按钮，账号与服务器在其悬浮说明里。 */}
          {!rail && (
            <div className="footWho">
              {me && <div className="who ellipsis">{me.email}</div>}
              <div className="muted small ellipsis" title={shell.server_url ?? ""}>
                {local ? t("app.workingLocally") : shell.server_url}
              </div>
              <div className="muted small ellipsis" title={shell.machine_name}>
                {shell.machine_name}
                {!shell.native && ` · ${t("app.browserDev")}`}
              </div>
            </div>
          )}
          <button
            type="button"
            className="iconBtn"
            onClick={onSettings}
            title={rail ? `${t("app.settings")} · ${me?.email ?? t("app.workingLocally")} · ${shell.machine_name}` : t("app.settings")}
            aria-label={t("app.settings")}
          >
            <Icon name="gear" size={16} />
          </button>
        </div>
      </aside>
    </>
  );
}

/** 项目行：点击切换范围；常驻 ⋯、右键、菜单键与 Shift+F10 打开同一个菜单。 */
function ProjectRow({
  project: p,
  current,
  local,
  onOpen,
  onRename,
  onSend,
  onShare,
  onDelete,
}: {
  project: Project;
  current: boolean;
  local: boolean;
  onOpen: () => void;
  onRename: () => void;
  onSend: () => void;
  onShare: () => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const item = (label: string, run: () => void, danger = false) => (
    <button
      type="button"
      role="menuitem"
      className={`menuItem${danger ? " danger" : ""}`}
      onClick={() => {
        setOpen(false);
        requestAnimationFrame(run);
      }}
    >
      <span>{label}</span>
    </button>
  );
  return (
    <div className={`projectRow${current ? " current" : ""}`}>
      <button
        type="button"
        className={current ? "nav active" : "nav"}
        aria-current={current ? "page" : undefined}
        onClick={onOpen}
        onContextMenu={(e) => {
          e.preventDefault();
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <Icon name="folder" size={15} />
        <span className="ellipsis navLabel">{p.name}</span>
        <span className="count">{p.profile_count}</span>
      </button>
      <button
        ref={more}
        type="button"
        className="iconBtn projectMore"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("nav.projectMenu", { name: p.name })}
        title={t("nav.projectMenu", { name: p.name })}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="more" size={15} />
      </button>
      <Popover anchor={more} open={open} onClose={() => setOpen(false)} role="menu" label={p.name} className="menu">
        {item(t("proj.rename"), onRename)}
        {/* Whole-folder actions, because per profile does not scale. */}
        {!local && p.origin === "local" && item(t("proj.sendAll"), onSend)}
        {!local && p.origin === "team" && item(t("proj.shareAll"), onShare)}
        {item(t("proj.delete"), onDelete, true)}
      </Popover>
    </div>
  );
}

/** 记忆化：每 5 秒的轮询若没改变项目与账号，侧栏不重画。 */
export const Sidebar = memo(SidebarImpl);
