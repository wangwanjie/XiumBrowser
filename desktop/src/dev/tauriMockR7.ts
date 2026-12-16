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

/** 把 R7 场景包在原处理外面；没有任何 R7 参数时原样返回 `base`。 */
export function withR7(base: Handler): Handler {
  if (!auth && !role && !xfer && noManage.size === 0 && noEdit.size === 0 && !ext) {
    return base;
  }
  return async (cmd, args) => {
    if (auth) {
      return authCommand(cmd, args, (c, a) => teamCommand(c, a, base));
    }
    return teamCommand(cmd, args, base);
  };
}
