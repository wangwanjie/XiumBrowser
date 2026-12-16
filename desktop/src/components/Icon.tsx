// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** The line icons the toolbars use.
 *
 *  Drawn here rather than pulled from a set, for one reason worth the fifty
 *  lines: an icon library is a dependency that ships hundreds of glyphs to draw
 *  eight, and this application is handed to people who are careful about what
 *  their browser talks to. Everything here is inline and nothing is fetched.
 *
 *  All of them are 24-unit strokes on `currentColor`, so a button decides the
 *  size and the colour and an icon never fights it.
 *
 *  THE RULE FOR USING THEM, because a row of unlabelled glyphs is worse than a
 *  row of long buttons: an icon carries an action somebody already understands
 *  — copy, delete, refresh — and never the one they came to do. The primary
 *  action keeps its words. Every icon button carries `title` and `aria-label`,
 *  so the name is a hover away and a screen reader is given a word rather than
 *  a shape. */
const P = {
  share:
    "M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7M12 3v13M12 3 8 7M12 3l4 4",
  upload: "M12 20V8M12 4 7 9M12 4l5 5M4 20h16",
  /** Supporting the project (Settings, About). */
  heart:
    "M12 20s-7-4.4-9.2-9A5 5 0 0 1 12 6.1 5 5 0 0 1 21.2 11C19 15.6 12 20 12 20Z",
  copy: "M9 9h10v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V9ZM6 15H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v1",
  cookie:
    "M21 12a9 9 0 1 1-9-9 3 3 0 0 0 3 3 3 3 0 0 0 3 3 3 3 0 0 0 3 3ZM9 10h.01M8 15h.01M13 15h.01M15 11h.01",
  trash: "M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6",
  close: "M18 6 6 18M6 6l12 12",
  probe: "M4 7h12M12 3l4 4-4 4M20 17H8M12 13l-4 4 4 4",
  refresh: "M20 11a8 8 0 1 0-.6 4M20 5v6h-6",
  pencil: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z",
  /** A puzzle piece: extensions, and what else sits on disk beside the profile. */
  puzzle:
    "M10 4a2 2 0 0 1 4 0v1h3a1 1 0 0 1 1 1v3h1a2 2 0 0 1 0 4h-1v4a1 1 0 0 1-1 1h-3v-1a2 2 0 0 0-4 0v1H7a1 1 0 0 1-1-1v-4H5a2 2 0 0 1 0-4h1V6a1 1 0 0 1 1-1h3V4Z",
  /** This machine. A laptop, because "on this machine" is what it means and a
   *  house would mean home. */
  laptop: "M4 6a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v9H4V6ZM2 18h20M9 18h6",
  /** A triangle with a mark: this row contradicts itself (consistency.ts). */
  alert: "M12 3 2 20h20L12 3ZM12 10v4M12 17h.01",
  /** Two people: somebody else holds this too. */
  people:
    "M9 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM3 20a6 6 0 0 1 12 0M16 5.5a3 3 0 0 1 0 5.8M18 20a5.5 5.5 0 0 0-2-4.2",
  /** A padlock: who may open this profile -- its access, not its secrets. */
  lock: "M7 11h10a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1ZM8.5 11V8a3.5 3.5 0 0 1 7 0v3M12 15v2",
  /** Leaving the application: a link that opens in the browser. */
  external: "M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
  mail: "M5 6h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1ZM4.5 7l7.5 6 7.5-6",
  globe:
    "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3Z",
  /** A paper plane: write to someone (Telegram). */
  tag: "M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9-9-9ZM7.5 7.5h.01",
  send: "M21 3 10 14M21 3l-7 18-4-7-7-4 18-7Z",
  // ── 工作台导航与控件（docs/27 R3）──
  /** 环境列表：三行条目。 */
  list: "M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01",
  /** 共享给我的：借入箭头，指向收件格。 */
  borrowed: "M4 14v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5M12 3v11M8 10l4 4 4-4",
  /** 代理：两点一线的网络路径。 */
  route: "M6 18a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM18 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM7.5 14.5 16.5 9.5",
  bookmark: "M6 4h12v16l-6-4-6 4V4Z",
  /** 自动化：一个播放三角与步骤线。 */
  play: "M7 5v14l11-7L7 5Z",
  /** AI 助手：四角星。 */
  sparkle: "M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2 2-6Z",
  gear: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z",
  /** 侧栏开合：带分隔的窗格。 */
  sidebar: "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1ZM9 5v14",
  plus: "M12 5v14M5 12h14",
  // 活动中心：脉搏线
  activity: "M3 12h4l3-8 4 16 3-8h4",
  /** 更多：横向三点。 */
  more: "M4.5 12a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0ZM10.5 12a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0ZM16.5 12a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0Z",
  chevronDown: "M6 9l6 6 6-6",
  folder: "M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7Z",
  command: "M9 6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6Z",
} as const;

export type IconName = keyof typeof P;

export function Icon({ name, size = 15 }: { name: IconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={P[name]} />
    </svg>
  );
}

/** A square button holding one icon, named for people who cannot see it. */
export function IconButton({
  icon,
  label,
  onClick,
  disabled,
  danger,
  title,
}: {
  icon: IconName;
  /** What it does, in words. Shown on hover and read aloud. */
  label: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  /** Overrides the hover text when there is more to say than the name —
   *  usually WHY it is disabled, which is the one thing a greyed button has to
   *  be able to explain. */
  title?: string;
}) {
  return (
    <button
      type="button"
      className={danger ? "icon danger" : "icon"}
      onClick={onClick}
      disabled={disabled}
      title={title ?? label}
      aria-label={label}
    >
      <Icon name={icon} />
    </button>
  );
}
