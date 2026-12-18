// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** R7（docs/27 A15–A19）的模拟场景，包在 tauriMock.ts 的命令处理外面。
 *
 *  只在地址带对应参数时接管命令，不带参数时一律交回原处理（其他人的场景行为不变）。数据全部虚构。
 *
 *  登录前（A15）`auth=`：
 *  - `setup`：首次使用（无服务器、未登录）；
 *  - `signin`：已有服务器登录。密码 `wrong` → 401；`offline` → 连不上（status 0）；邮箱含 `2fa` → 要验证码，
 *    验证码 `000000` → 401；
 *  - `awaiting`：已注册、等待管理员放行（`keyAfterMs` 毫秒后密钥到达，默认不到达）；
 *  - `invite`：受邀加入，邀请码 `bad` → 404；服务器要求邮件核对，邮件码 `123456`；
 *  - `recovery`：找回密码，恢复密钥核对后进入 24 小时等待期。
 *  团队（A16）：`role=member|admin` 当前用户的角色；`xfer=partial` 跨来源转移时第 2 项第二步失败
 *  （两边都在），第 3 项第一步失败，其余未尝试；`noManage=id-3` 去掉该团队环境的「管理访问」。 */

type Handler = (cmd: string, args: Record<string, unknown>) => Promise<unknown>;

const query = new URLSearchParams(location.search);
const auth = query.get("auth");
const role = query.get("role");
const xfer = query.get("xfer");
/** `noManage=id-3,id-5`：这些团队环境去掉「管理访问」权限（授权时应列为排除项）。 */
const noManage = new Set((query.get("noManage") ?? "").split(",").filter(Boolean));
/** `noEdit=id-3,id-5`：这些团队环境去掉「编辑」权限（扩展目标应列为排除项）。 */
const noEdit = new Set((query.get("noEdit") ?? "").split(",").filter(Boolean));
/** `ext=1`：扩展页与书签页的样本数据（A17）。 */
const ext = query.has("ext");
/** `auto=1`：自动化脚本与任务（A17）。运行 `runMs` 毫秒后以失败结束，日志与错误里故意带代理凭据与密钥参数。 */
const autoOn = query.has("auto");
/** `updfail=download`：应用更新第一次下载中断，第二次成功（A18）；`updfail=signature`：签名未通过。 */
const updfail = query.get("updfail");
/** `assist=1`：AI 助手两个客户端与团队开关（A18）。 */
const assist = query.has("assist");
/** `trash=1`：回收站两侧各两项（A19）；`trashFail=team|local`：该侧读取失败（可用 `__mockR7Trash.fail` 运行时改）。 */
const trashOn = query.has("trash");
const trashCtl = { fail: query.get("trashFail") as "team" | "local" | null };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const refuse = (status: number, message: string, code?: string) => ({ status, body: null, message, code: code ?? null });

// ── 登录前状态 ──
const authState = {
  server: auth === "setup" ? (null as string | null) : "https://team.example.test",
  signedIn: auth === "awaiting",
  awaitingKey: auth === "awaiting",
  keyAt: query.has("keyAfterMs") ? Date.now() + Number(query.get("keyAfterMs")) : Infinity,
  local: false,
  /** 找回：等待期结束时间。 */
  readyAt: new Date(Date.now() + 23 * 3600_000 + 12 * 60_000).toISOString(),
};

/** 记录给验收脚本：每次登录请求带的邮箱（不记录密码）。 */
const log: { cmd: string; email?: string }[] = [];
Object.assign(window, { __mockR7: { authState, log } });

async function authCommand(cmd: string, args: Record<string, unknown>, base: Handler): Promise<unknown> {
  switch (cmd) {
    case "shell_state": {
      const shell = (await base(cmd, args)) as Record<string, unknown>;
      if (authState.local) {
        return { ...shell, mode: "local", server_url: null, signed_in: false };
      }
      const keyArrived = Date.now() >= authState.keyAt;
      return {
        ...shell,
        mode: "team",
        server_url: authState.server,
        signed_in: authState.signedIn,
        org_key_ready: authState.signedIn && (!authState.awaitingKey || keyArrived),
        awaiting_key: authState.awaitingKey && !keyArrived,
        last_email: auth === "setup" ? null : "me@example.test",
        last_server: auth === "setup" ? null : authState.server,
      };
    }
    case "server_info":
      return { open_signup: false, email_check: true };
    case "set_server": {
      await sleep(300);
      const url = String(args.url ?? "");
      if (url.includes("typo")) {
        throw refuse(0, "Could not reach the server.");
      }
      authState.server = url.startsWith("http") ? url : `https://${url}`;
      return authCommand("shell_state", {}, base);
    }
    case "disconnect_server":
      authState.local = true;
      return authCommand("shell_state", {}, base);
    case "login": {
      await sleep(300);
      const email = String(args.email ?? "");
      log.push({ cmd, email });
      if (args.password === "offline") {
        throw refuse(0, "Could not reach the server.");
      }
      if (args.password === "wrong") {
        throw refuse(401, "Session expired. Sign in again.");
      }
      if (email.includes("2fa")) {
        return { me: null, challenge: "ch-1", must_enrol_totp: false };
      }
      authState.signedIn = true;
      return base(cmd, args);
    }
    case "login_totp": {
      await sleep(300);
      log.push({ cmd, email: String(args.email ?? "") });
      if (args.code === "000000") {
        throw refuse(401, "wrong code");
      }
      authState.signedIn = true;
      return base("login", args);
    }
    case "logout":
      authState.signedIn = false;
      return base(cmd, args);
    case "own_verify_code":
      return "4821 0937";
    case "invitation": {
      await sleep(300);
      if (String(args.code ?? "").trim() === "bad") {
        throw refuse(404, "Not found, or you no longer have access.");
      }
      return { email: "new@example.test", organization: "示例团队", role: "member", creates_org_key: false, email_check: true };
    }
    case "invitation_email":
      return { sent: true, retry_after: 30 };
    case "invitation_email_verify":
      if (String(args.emailCode ?? "").replace(/\D/g, "") !== "123456") {
        throw refuse(400, "that is not the code in the letter");
      }
      return { email_proof: "proof-1" };
    case "enrol":
      await sleep(300);
      throw refuse(0, "Could not reach the server.");
    case "recovery_start":
      await sleep(300);
      if (String(args.code ?? "").startsWith("bad")) {
        throw refuse(401, "that recovery key does not match");
      }
      return { factor: "wait", ready: false, ready_at: authState.readyAt };
    case "recovery_poll":
      return { factor: "wait", ready: false, ready_at: authState.readyAt };
    case "recovery_abandon":
      return null;
    default:
      return base(cmd, args);
  }
}

// ── 团队（A16） ──
const MEMBERS = [
  { user_id: "u-owner", email: "owner@example.test", role: "owner", public_key: "", has_key: true, joined_at: "2026-12-01T00:00:00Z" },
  { user_id: "u-me", email: "me@example.test", role: role ?? "owner", public_key: "", has_key: true, joined_at: "2026-12-02T00:00:00Z" },
  { user_id: "u-new", email: "new@example.test", role: "member", public_key: "pk", has_key: false, joined_at: "2026-12-16T00:00:00Z" },
];
/** 转移计数：按调用顺序决定第几项出什么结果（xfer=partial）。 */
let uploads = 0;
let takes = 0;
/** 书签样本：一个指定环境的集合（含一个不在当前列表里的旧 ID），一个「全部环境」集合。 */
const bookmarkSets = [
  { id: "bm-1", name: "常用后台", nodes: [{ title: "后台", children: [{ title: "订单", url: "https://admin.example.test/orders" }] }, { title: "帮助", url: "https://help.example.test/" }], profiles: ["id-1", "id-2", "id-gone"], all_profiles: false },
  { id: "bm-2", name: "全员导航", nodes: [{ title: "首页", url: "https://example.test/" }], profiles: [], all_profiles: true },
];
/** 给验收脚本读的计数。 */
const counts = { upload: 0 };
Object.assign(window, { __mockR7Counts: counts });

async function teamCommand(cmd: string, args: Record<string, unknown>, base: Handler): Promise<unknown> {
  switch (cmd) {
    case "me": {
      const me = (await base(cmd, args)) as Record<string, unknown>;
      return role ? { ...me, role } : me;
    }
    case "org_members":
      if (!role) {
        return base(cmd, args);
      }
      return {
        members: MEMBERS.filter((m) => m.user_id !== "u-owner" || role !== "owner").map((m) => ({ ...m, is_you: m.user_id === "u-me" })),
        invited: [{ email: "later@example.test", role: "member", expires_at: "2026-12-20T00:00:00Z" }],
      };
    case "upload_profile": {
      if (xfer !== "partial") {
        return base(cmd, args);
      }
      uploads += 1;
      counts.upload += 1;
      await sleep(250);
      if (uploads === 3) {
        throw refuse(503, "服务器暂不可用（模拟）");
      }
      return { id: `team-copy-${args.id}`, bytes: 1024, proxy_moved: uploads === 1 };
    }
    case "delete_profile": {
      // 第 2 项：副本已到团队，本机原件删除失败（两边都在）。
      if (xfer === "partial" && uploads === 2 && args.origin === "local") {
        throw refuse(0, "本机原件正在被浏览器使用（模拟）");
      }
      return base(cmd, args);
    }
    case "take_profile": {
      if (xfer !== "partial") {
        return base(cmd, args);
      }
      takes += 1;
      await sleep(250);
      if (takes === 3) {
        throw refuse(409, "该环境正在另一台机器上打开（模拟）");
      }
      return takes === 2
        ? { id: `local-copy-${args.id}`, left_team: false, team_error: "服务器拒绝移入回收站（模拟）", proxy_reused: false }
        : { id: `local-copy-${args.id}`, left_team: true, proxy_reused: false };
    }
    case "profiles": {
      const rows = (await base(cmd, args)) as { id: string; origin: string; permissions: string[] }[];
      return rows.map((r) => {
        if (r.origin !== "team") {
          return r;
        }
        let perms = r.permissions;
        if (noManage.has(r.id)) {
          perms = perms.filter((p) => p !== "manage_access");
        }
        if (noEdit.has(r.id)) {
          perms = perms.filter((p) => p !== "edit_profile");
        }
        return perms === r.permissions ? r : { ...r, permissions: perms };
      });
    }
    case "all_extensions_with": {
      if (!ext) {
        return base(cmd, args);
      }
      // 一个扩展装在前 40 个环境里（含团队环境与无编辑权的 id-3），第二个只在 id-2。
      const rows = (await teamCommand("profiles", { projectId: null }, base)) as { id: string; name: string }[];
      return [
        { id: "a".repeat(32), name: "示例钱包", version: "1.2.0", profiles: rows.slice(0, 40).map((r, i) => ({ id: r.id, name: r.name, version: i === 1 ? "1.1.0" : "1.2.0" })) },
        { id: "b".repeat(32), name: "验证码助手", version: "0.9.1", profiles: rows.slice(1, 2).map((r) => ({ id: r.id, name: r.name, version: "0.9.1" })) },
      ];
    }
    case "remove_extension":
      await sleep(60);
      if (ext && args.profileId === "id-5") {
        throw refuse(0, "该环境正在打开（模拟）");
      }
      return null;
    case "bookmarks_list": {
      if (!ext) {
        return base(cmd, args);
      }
      return { sets: bookmarkSets };
    }
    case "bookmarks_save": {
      if (!ext) {
        return base(cmd, args);
      }
      const set = args.set as { id: string };
      const i = bookmarkSets.findIndex((x) => x.id === set.id);
      if (i >= 0) {
        bookmarkSets[i] = set as (typeof bookmarkSets)[number];
      } else {
        bookmarkSets.push({ ...(set as (typeof bookmarkSets)[number]), id: `bm-${bookmarkSets.length + 1}` });
      }
      return { id: set.id || `bm-${bookmarkSets.length}` };
    }
    case "profile_shares":
      return [];
    case "share_profile":
      await sleep(200);
      // xfer=partial：刚复制上去的副本授权失败（副本已在团队、原件在本机、对方尚未获得访问）。
      if (xfer === "partial" && String(args.profileId ?? "").startsWith("team-copy")) {
        throw refuse(503, "授权服务暂不可用（模拟）");
      }
      return { ok: true };
    case "create_project":
      if (!xfer) {
        return base(cmd, args);
      }
      return { id: `p-new-${String(args.name ?? "")}` };
    default:
      return base(cmd, args);
  }
}

// ── 自动化（A17） ──
const MARK = "XB-SECRET-MARKER-7f3a";
type Job = { id: string; automation_id: string; automation_name: string; profile_ids: string[]; started_at_ms: number; status: "running" | "finished" | "failed" | "stopped"; logs: string[]; error?: string };
const jobs: Job[] = [];
const MANIFEST = {
  id: "site-check", name: "站点巡检", summary: "依次打开站点并截图", description: "", version: "1.0.0", author: "XiumBrowser",
  requires: [], entry: "main.js", licence: "MIT", xiumbrowser: ">=0.1.0", path: "/builtin/site-check", is_builtin: true, inputs: [],
};
function jobView(j: Job): Job {
  const runMs = Number(query.get("runMs") ?? 5000);
  if (j.status === "running" && Date.now() - j.started_at_ms > runMs) {
    j.status = "failed";
    j.logs.push(`[err] proxy socks5://bob:${MARK}@exit-a.example.test:1080 refused`);
    j.error = `could not connect via socks5://bob:${MARK}@exit-a.example.test:1080 (https://checker.example.test/ip?token=${MARK})`;
  }
  return { ...j, logs: [...j.logs] };
}
async function autoCommand(cmd: string, args: Record<string, unknown>, base: Handler): Promise<unknown> {
  switch (cmd) {
    case "automations_list":
      return [MANIFEST];
    case "automations_review":
      return { source: "builtin", digest: "d1", files: [] };
    case "automations_status":
      return jobs.map(jobView);
    case "automations_run": {
      const req = args.req as { profile_ids: string[]; automation_id: string };
      const j: Job = {
        id: `job-${jobs.length + 1}-${Date.now().toString(36)}`,
        automation_id: req.automation_id, automation_name: MANIFEST.name, profile_ids: req.profile_ids,
        started_at_ms: Date.now(), status: "running",
        logs: ["Connected to browser", `Navigating to https://shop.example.test/login?session=${MARK}`, `proxy http://office:${MARK}@192.0.2.10:8080 ok`],
      };
      jobs.push(j);
      return jobView(j);
    }
    case "automations_stop": {
      const j = jobs.find((x) => x.id === args.jobId);
      if (j) {
        j.status = "stopped";
      }
      return null;
    }
    default:
      return base(cmd, args);
  }
}

// ── 应用更新（A18） ──
let installs = 0;
let installing: { startedAt: number; fail: string | null } | null = null;
async function updateCommand(cmd: string, args: Record<string, unknown>, base: Handler): Promise<unknown> {
  switch (cmd) {
    case "check_update":
      return { current: "0.1.0", latest: "v0.2.0", url: "https://example.test/release", download: "https://example.test/release/XiumBrowser.dmg", notes: null, signed: true, status: "available", message: null };
    case "install_update": {
      installs += 1;
      const fail = updfail === "signature" ? "signature verification failed: the archive is not signed by the release key" : installs === 1 ? "error sending request for url (https://example.test/release/XiumBrowser.app.tar.gz): connection reset by peer" : null;
      installing = { startedAt: Date.now(), fail };
      await sleep(2500);
      installing = null;
      if (fail) {
        throw { status: 0, body: null, message: fail, code: "update_failed" };
      }
      // 第二次成功：真实壳会在这里重启进入新版本；模拟层只返回。
      return null;
    }
    case "update_progress": {
      const u = installing;
      const total = 90_000_000;
      return u
        ? { stage: "downloading", received: Math.min(total, Math.round(((Date.now() - u.startedAt) / 2500) * total * 0.6)), total, error: null }
        : { stage: "idle", received: 0, total: null, error: null };
    }
    default:
      return base(cmd, args);
  }
}

// ── AI 助手（A18） ──
const assistState = {
  agent: "/Applications/XiumBrowser.app/Contents/MacOS/xiumbrowser-agent", agent_problem: null,
  clients: [
    { id: "claude_desktop", installed: true, connected: false, stale: false, config: "~/Library/Application Support/Claude/claude_desktop_config.json" },
    { id: "cursor", installed: true, connected: true, stale: false, config: "~/.cursor/mcp.json" },
  ],
  claude_code: 'claude mcp add --scope user xiumbrowser -- "/Applications/XiumBrowser.app/Contents/MacOS/xiumbrowser-agent" mcp',
  snippet: '{\n  "mcpServers": { "xiumbrowser": { "command": "/Applications/XiumBrowser.app/Contents/MacOS/xiumbrowser-agent", "args": ["mcp"] } }\n}',
  skill_installed: false, skill_path: "~/.claude/skills/xiumbrowser/SKILL.md",
};
let assistTeam = false;
async function assistCommand(cmd: string, args: Record<string, unknown>, base: Handler): Promise<unknown> {
  switch (cmd) {
    case "assistants_state":
      return structuredClone(assistState);
    case "assistants_connect":
    case "assistants_disconnect": {
      await sleep(200);
      const c = assistState.clients.find((x) => x.id === args.client);
      if (c) {
        c.connected = cmd === "assistants_connect";
      }
      return structuredClone(assistState);
    }
    case "assistants_team":
      if (typeof args.on === "boolean") {
        assistTeam = args.on;
      }
      return { on: assistTeam, team: true };
    default:
      return base(cmd, args);
  }
}

// ── 回收站（A19） ──
const trashRows = [
  { id: "l-1", origin: "local", name: "旧环境-A", project_id: "p-local", project_name: "本地调试" },
  { id: "l-2", origin: "local", name: "旧环境-B", project_id: null, project_name: null },
  { id: "t-1", origin: "team", name: "团队旧环境-C", project_id: "p-team", project_name: "产品验收" },
  { id: "t-2", origin: "team", name: "团队旧环境-D", project_id: "p-gone", project_name: "已删除的项目" },
].map((r) => ({ ...r, tags: [], status: "", persona_id: "mac-chrome", fp_seed: 1, proxy: null, timezone: null, languages: null, lock: null, permissions: [], running: false, shared_with: 0, last_opened_at: "2026-12-16T09:00:00Z" }));
Object.assign(window, { __mockR7Trash: trashCtl });
async function trashCommand(cmd: string, args: Record<string, unknown>, base: Handler): Promise<unknown> {
  switch (cmd) {
    case "trash_by_source": {
      await sleep(150);
      const local = trashCtl.fail === "local" ? [] : trashRows.filter((r) => r.origin === "local");
      const team = trashCtl.fail === "team" ? [] : trashRows.filter((r) => r.origin === "team");
      return {
        rows: [...local, ...team].map((r) => ({ ...r })),
        local_error: trashCtl.fail === "local" ? "the local agent is not running" : null,
        team_checked: true,
        team_error: trashCtl.fail === "team" ? "Request failed (503)." : null,
      };
    }
    case "trash":
      return trashRows.map((r) => ({ ...r }));
    case "restore_profile": {
      await sleep(150);
      if (args.id === "t-2") {
        throw refuse(400, "the project this profile was in has been deleted. Restore the project first");
      }
      const i = trashRows.findIndex((r) => r.id === args.id && r.origin === (args.origin ?? r.origin));
      if (i >= 0) {
        trashRows.splice(i, 1);
      }
      return null;
    }
    case "purge_profile": {
      await sleep(150);
      // 团队一项没有删除权限：服务器拒绝，留在回收站。
      if (args.id === "t-2") {
        throw { status: 403, body: { error: "denied", missing_permission: "delete_profile" }, message: "denied" };
      }
      const i = trashRows.findIndex((r) => r.id === args.id);
      if (i >= 0) {
        trashRows.splice(i, 1);
      }
      return null;
    }
    default:
      return base(cmd, args);
  }
}

/** 新命令 trash_by_source 在原模拟层里没有：按原 trash 的结果补上（两侧都读到），其余命令原样交出。 */
function withTrashFallback(next: Handler): Handler {
  return async (cmd, args) => {
    if (cmd === "trash_by_source") {
      const shell = (await next("shell_state", {})) as { mode?: string };
      return { rows: await next("trash", {}), local_error: null, team_checked: shell.mode !== "local", team_error: null };
    }
    return next(cmd, args);
  };
}

/** 把 R7 场景包在原处理外面；没有任何 R7 参数时只补上新命令 trash_by_source（按旧 trash 结果给出两侧都成功）。 */
export function withR7(base: Handler): Handler {
  if (!auth && !role && !xfer && noManage.size === 0 && noEdit.size === 0 && !ext && !autoOn && !updfail && !assist && !trashOn) {
    return withTrashFallback(base);
  }
  // 由内到外：团队 → 自动化 → 更新 → 助手 → 登录前。未开启的层直接交给下一层。
  let inner: Handler = (c, a) => teamCommand(c, a, base);
  if (autoOn) {
    const next = inner;
    inner = (c, a) => autoCommand(c, a, next);
  }
  if (updfail) {
    const next = inner;
    inner = (c, a) => updateCommand(c, a, next);
  }
  if (assist) {
    const next = inner;
    inner = (c, a) => assistCommand(c, a, next);
  }
  if (trashOn) {
    const next = inner;
    inner = (c, a) => trashCommand(c, a, next);
  }
  if (auth) {
    const next = inner;
    inner = (c, a) => authCommand(c, a, next);
  }
  return trashOn ? inner : withTrashFallback(inner);
}
