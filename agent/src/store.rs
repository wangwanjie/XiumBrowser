// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

//! The local store — what one machine knows without a server.
//!
//! Solo use is the default mode (docs/01), and it has to be complete on its own:
//! projects, profiles, proxies. The schema deliberately mirrors the server's,
//! field for field where they overlap, because the two directions that matter
//! both depend on it — pushing a local project up to a team server, and pulling
//! a shared project down to work offline.
//!
//! What is *not* here is anything about people. There are no users, no
//! passwords and no permissions in local mode, because there is nobody to
//! distinguish: whoever can read this file is the owner. Asking for an email
//! and a password with no server to authenticate against would be theatre.

use std::path::Path;

use serde::{Deserialize, Serialize};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::{Row, SqlitePool};

/// R9 双跳线路的存储（线路、修订版、检测记录、占位节点与触发器）。
pub mod routes;

#[derive(Clone)]
pub struct Store {
    pool: SqlitePool,
    /// Seals the two columns that are secrets: a proxy password, and a rotation
    /// link that usually embeds an API key. Shared rather than owned, because
    /// the key is per machine and a second one would seal values the first
    /// could not open.
    vault: std::sync::Arc<crate::vault::Vault>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub notes: String,
    pub profile_count: i64,
}

/// A login stored beside a profile.
///
/// The password and the TOTP seed are sealed in the database and travel to the
/// UI in the clear, which is the same trade the proxy password makes: there is
/// nobody on this machine to hide them from, and an operator who cannot see
/// what they typed cannot fix it. A team server is where masking becomes a real
/// distinction, and it has `reveal_secrets` for it.
#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct Credential {
    #[serde(default)]
    pub id: String,
    pub profile_id: String,
    pub label: String,
    #[serde(default)]
    pub site: String,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    /// An `otpauth://` URI once stored. Accepts a bare base32 secret on the way
    /// in; see `upsert_credential` for why it does not stay that way.
    #[serde(default)]
    pub totp: Option<String>,
    #[serde(default)]
    pub notes: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Proxy {
    pub id: String,
    pub name: String,
    /// "http" | "https" | "socks5" | "wireguard" | "mihomo". For "wireguard"
    /// the whole .conf is in `password` and host/port are its Endpoint, for
    /// display; for "mihomo" the node's settings as JSON, and its server.
    pub kind: String,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    /// Present in local mode: there is nobody to hide it from, and the operator
    /// has to be able to check what they typed. A team server masks this for
    /// anyone without `reveal_secrets`; that distinction only exists there.
    pub password: Option<String>,
    pub last_country: Option<String>,
    pub last_ip: Option<String>,
    /// The timezone of the exit, as the checker reported it.
    ///
    /// This is what a profile with no timezone of its own follows. A browser
    /// claiming Europe/Berlin while its traffic leaves in Amsterdam is one
    /// subtraction away from being noticed, and it is the cheapest check a
    /// detector runs.
    #[serde(default)]
    pub last_timezone: Option<String>,
    /// Where the exit says it is, as "lat,lng". The same lookup that answers
    /// with a timezone answers with this; a profile whose clock follows Berlin
    /// while its geolocation follows the host is the contradiction the timezone
    /// work existed to remove, one field over.
    pub last_location: Option<String>,
    /// A URL that makes the provider hand out a new exit IP.
    ///
    /// Mobile and rotating residential proxies are sold this way, and an
    /// operator who has to leave the app to curl a link will forget to. Stored
    /// with the proxy because it usually embeds an API key — which is also why
    /// a team server will have to encrypt it rather than show it around.
    #[serde(default)]
    pub rotate_url: Option<String>,
    /// Where to ask what the exit looks like. `None` uses the default.
    #[serde(default)]
    pub checker_url: Option<String>,
    /// 所属分组（订阅导入 / 粘贴导入），平铺在 JSON 里。装箱是为了不让 `Proxy` 变大：
    /// `ipc::dispatch` 里有几百个 `Proxy` / `Profile` 临时值，debug 构建下每个都占一份栈，
    /// 直接加四个 `Option<String>` 会让测试线程 2 MB 的栈溢出。`None` 与各字段全空等价。
    #[serde(flatten, default)]
    pub group: Option<Box<ProxyGroup>>,
}

/// 一条「环境 → 代理」绑定（见 `Store::proxy_bindings`）。
#[derive(Debug, Clone)]
pub struct ProxyBinding {
    pub profile_id: String,
    pub proxy_id: String,
    /// 环境在回收站里。
    pub profile_trashed: bool,
    /// 代理已删除（软删除）或不存在。
    pub proxy_gone: bool,
    /// 代理已停用。
    pub proxy_disabled: bool,
}

/// 代理所属的分组。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProxyGroup {
    /// 所属分组的稳定标识：从同一次订阅导入（或同一次粘贴导入）得到的节点共用一个，
    /// 导入时由界面生成。`None` 表示未分组（手动添加的代理、旧数据）。
    ///
    /// 写入时的约定（`group_name`、`source_url` 相同）：缺省或 `null` 表示「保持原值」，
    /// 空字符串表示「清除」。这样不认识分组的旧界面或其他调用方保存代理时不会把分组抹掉。
    #[serde(default)]
    pub group_id: Option<String>,
    /// 分组的显示名，可改名；同一分组内的节点保持一致。
    #[serde(default)]
    pub group_name: Option<String>,
    /// 订阅地址。地址里通常带 token，因此只写不读：落库时和密码一样经 vault 密封，
    /// 列表里不返回（`skip_serializing`），只给界面看 `source_host`。
    /// 「更新订阅」由 agent 按 `group_id` 自己取出地址再拉取（`proxies.mihomoRead`）。
    #[serde(default, skip_serializing)]
    pub source_url: Option<String>,
    /// 订阅地址的主机名，仅用于显示；读取列表时由 `source_url` 算出，写入时忽略。
    #[serde(default)]
    pub source_host: Option<String>,
}

impl ProxyGroup {
    fn is_empty(&self) -> bool {
        self.group_id.is_none() && self.group_name.is_none() && self.source_url.is_none() && self.source_host.is_none()
    }
}

impl Proxy {
    /// The upstream URL the relay takes.
    pub fn url(&self) -> String {
        // A WireGuard proxy keeps its whole config where a password goes —
        // sealed like one here and on a team server — and the URL carries it
        // the same way (`wireguard::url`).
        if self.kind == "wireguard" {
            return crate::wireguard::url(self.password.as_deref().unwrap_or(""), &self.host, self.port);
        }
        // A Mihomo node the same way: the node's settings as JSON where the
        // password goes (`mihomo::url`).
        if self.kind == "mihomo" {
            return crate::mihomo::url(self.password.as_deref().unwrap_or(""), &self.host, self.port);
        }
        match (&self.username, &self.password) {
            (Some(u), Some(p)) => format!("{}://{u}:{p}@{}:{}", self.kind, self.host, self.port),
            _ => format!("{}://{}:{}", self.kind, self.host, self.port),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InlineList {
    pub name: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Profile {
    pub id: String,
    /// `None` when the profile is in no project. The Profiles list is the
    /// master list — every profile, whatever it is filed under — and a project
    /// is a grouping the profile can be put into or taken out of.
    pub project_id: Option<String>,
    /// Filled in by the listing so the flat view can show where a profile is
    /// filed without a second request per row. Not stored.
    #[serde(default)]
    pub project_name: Option<String>,
    pub name: String,
    pub notes: String,
    pub tags: Vec<String>,
    /// The account's own stage — "warming", "banned", whatever the operator
    /// calls it. Free text; empty is none. Distinct from tags (membership) and
    /// from the lock (who has it open). docs/16 5.5.
    #[serde(default)]
    pub status: String,
    /// Names of blocklists the relay refuses connections against. Empty for a
    /// profile that blocks nothing, which is the default and costs one
    /// `is_empty` per connection. See `blocklist.rs`.
    #[serde(default)]
    pub blocklists: Vec<String>,
    /// Lists that arrive with the profile rather than by name: the
    /// organisation's, attached to the caller's grant and folded into the
    /// launch spec by the server (docs/16, 5.19). Never stored here — a team
    /// profile's record lives on the server — and applied on top of
    /// `blocklists` at launch with the same parser.
    #[serde(default)]
    pub inline_lists: Vec<InlineList>,
    pub persona_id: String,
    pub fp_seed: i64,
    /// The proxy in full, for a caller that is READING a profile: the list
    /// wants a name and a country to show without a second request per row.
    ///
    /// Optional on the way in, and that is the whole point of the field below.
    /// Writing a profile never used anything here but the id — see
    /// `upsert_profile` — while serde required the entire struct, so a client
    /// that sent `{"proxy": {"id": "..."}}` was refused with `missing field
    /// \`name\``. Which is exactly what the desktop dialog sent, so creating a
    /// profile with a proxy from it had never once worked. The error named a
    /// field the caller had never heard of, on a form where the visible name
    /// box was filled in.
    /// May this profile open with no proxy at all?
    ///
    /// Off for every profile that does not say otherwise, and the refusal it
    /// lifts is the oldest rule here: everything a profile does goes out
    /// through its proxy, and without one it goes out through this machine.
    /// That is the right default and it stays the default.
    ///
    /// A per-profile flag rather than a setting, because it is a property of
    /// the work: a throwaway profile for reading documentation and a warmed
    /// account are not the same thing and must not share a switch. A team
    /// profile cannot set it at all — the server refuses a profile with no
    /// proxy outright, because that one opens on somebody else's machine and
    /// "this machine" would be theirs.
    #[serde(default)]
    pub allow_no_proxy: bool,
    #[serde(default)]
    pub proxy: Option<Proxy>,
    /// What a caller WRITING a profile supplies: which proxy, and nothing else.
    ///
    /// Takes precedence over `proxy` above. A profile that carried a whole
    /// proxy on the way in could also rewrite that proxy's host and password as
    /// a side effect of being saved, which is not a thing saving a profile
    /// should be able to do.
    #[serde(default)]
    pub proxy_id: Option<String>,
    /// `None` means "follow the proxy's exit": resolved at every launch in
    /// `ipc.rs` (timezone, languages and position, from one lookup), never
    /// written back here, so a proxy that moves moves the profile with it.
    pub timezone: Option<String>,
    pub languages: Option<Vec<String>>,
    /// Machine fields pinned by hand over the persona. Empty for almost every
    /// profile, and applied — and re-validated — at every launch, never baked
    /// into the persona id.
    #[serde(default)]
    pub overrides: xiumbrowser_shared::overrides::MachineOverrides,
    pub start_urls: Vec<String>,
    pub last_opened_at: Option<String>,
}

/// 一次启动的出口（`launch_exits`）。IP 只存不读：比较和提醒都用不到它。
#[derive(Debug, Clone, PartialEq)]
pub struct LaunchExit {
    pub proxy_id: Option<String>,
    pub country: Option<String>,
    pub timezone: Option<String>,
}

impl Store {
    pub async fn open(path: &Path) -> anyhow::Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
            // Off by default in SQLite, and the profiles→proxies ON DELETE SET
            // NULL is load-bearing: without this it silently does nothing.
            .foreign_keys(true);

        let pool = SqlitePoolOptions::new()
            .max_connections(4)
            .connect_with(options)
            .await?;

        // The file holds proxy credentials and, next to it, cookie jars for live
        // accounts. Nothing else on the machine has any business reading it.
        //
        // Best effort on both platforms — an unwritable ACL is not a reason to
        // refuse to start — but it is ATTEMPTED on both, which a `#[cfg(unix)]`
        // here would not have been.
        let _ = xiumbrowser_platform::perms::owner_only_file(path);

        let store = Self {
            pool,
            vault: std::sync::Arc::new(crate::vault::Vault::open()),
        };
        store.migrate().await?;
        Ok(store)
    }

    /// A store whose vault key is a constant, so tests exercise sealing without
    /// asking the machine's keychain for anything — no permission dialog in the
    /// middle of `cargo test`, and nothing left behind on the machine that ran
    /// it.
    #[cfg(test)]
    pub async fn open_for_tests(path: &std::path::Path) -> anyhow::Result<Self> {
        let store = Self::open(path).await?;
        Ok(Self {
            pool: store.pool.clone(),
            vault: std::sync::Arc::new(crate::vault::Vault::for_tests([42u8; 32])),
        })
    }

    async fn migrate(&self) -> anyhow::Result<()> {
        sqlx::raw_sql(
            r#"
            CREATE TABLE IF NOT EXISTS projects (
                id          TEXT PRIMARY KEY,
                name        TEXT NOT NULL,
                notes       TEXT NOT NULL DEFAULT '',
                created_at  TEXT NOT NULL,
                deleted_at  TEXT
            );

            CREATE TABLE IF NOT EXISTS proxies (
                id            TEXT PRIMARY KEY,
                name          TEXT NOT NULL,
                kind          TEXT NOT NULL,
                host          TEXT NOT NULL,
                port          INTEGER NOT NULL,
                username      TEXT,
                password      TEXT,
                rotate_url    TEXT,
                checker_url   TEXT,
                last_ip       TEXT,
                last_country  TEXT,
                checked_at    TEXT,
                created_at    TEXT NOT NULL,
                deleted_at    TEXT
            );

            CREATE TABLE IF NOT EXISTS profiles (
                id             TEXT PRIMARY KEY,
                -- Nullable, and SET NULL rather than CASCADE. A project is a
                -- way of grouping profiles, not the thing that owns them: the
                -- profile is the asset, and deleting a folder must never be a
                -- way to lose a warmed account. NULL means "not in a project",
                -- which the Profiles list shows like any other.
                project_id     TEXT REFERENCES projects(id) ON DELETE SET NULL,
                name           TEXT NOT NULL,
                notes          TEXT NOT NULL DEFAULT '',
                tags           TEXT NOT NULL DEFAULT '[]',
                persona_id     TEXT NOT NULL,
                fp_seed        INTEGER NOT NULL,
                -- SET NULL rather than CASCADE: deleting a proxy must not delete
                -- the profiles that used it. A warmed account is worth more than
                -- the exit it happened to go out through.
                proxy_id       TEXT REFERENCES proxies(id) ON DELETE SET NULL,
                timezone       TEXT,
                languages      TEXT,
                start_urls     TEXT NOT NULL DEFAULT '[]',
                last_opened_at TEXT,
                created_at     TEXT NOT NULL,
                -- Soft delete: a profile holding a warmed account must not be
                -- lost to a stray click (docs/12).
                deleted_at     TEXT
            );

            CREATE INDEX IF NOT EXISTS profiles_by_project ON profiles(project_id);

            -- What a shared account needs besides the browser: the login, and
            -- the two-factor seed that goes with it.
            --
            -- Sealed with the machine key, like a proxy password, and for the
            -- same reason: this file sits beside the profile directories and is
            -- backed up with them. A seed in the clear here is a seed in every
            -- backup, forever.
            --
            -- One row per login rather than one per profile, because an account
            -- often has a second one — a mail login for the recovery address,
            -- a separate seed for the admin panel — and the alternative is
            -- operators putting all of it in `notes`.
            CREATE TABLE IF NOT EXISTS credentials (
                id          TEXT PRIMARY KEY,
                profile_id  TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
                label       TEXT NOT NULL,
                site        TEXT NOT NULL DEFAULT '',
                username    TEXT,
                -- Sealed. NULL means "not stored", which is different from an
                -- empty password and has to stay different.
                password    TEXT,
                -- Sealed. The base32 seed, or the whole otpauth:// URI — both
                -- are accepted on the way in and normalised to a URI so the
                -- digits, period and hash travel with it.
                totp        TEXT,
                notes       TEXT NOT NULL DEFAULT '',
                created_at  TEXT NOT NULL,
                updated_at  TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS credentials_by_profile ON credentials(profile_id);

            -- 每个环境上一次启动时的出口，供下一次启动比较「出口变了没有」。
            -- 单独一张表而不是 profiles 的列：团队环境不在 profiles 里，也要比较。
            -- 只存在这台机器上，不随导出、上传离开。
            CREATE TABLE IF NOT EXISTS launch_exits (
                profile_id  TEXT PRIMARY KEY,
                -- 当时走的代理，直连为 NULL：换了代理就不能再拿旧地点顶替。
                proxy_id    TEXT,
                ip          TEXT,
                country     TEXT,
                timezone    TEXT,
                at          TEXT NOT NULL
            );

            -- Added after the first release of the schema. SQLite has no
            -- IF NOT EXISTS for columns, so these run through a separate path
            -- below; see add_column().
            "#,
        )
        .execute(&self.pool)
        .await?;

        // Columns added after the first schema shipped. SQLite cannot express
        // "add if absent", and a failed ADD COLUMN on an existing column is the
        // expected case rather than an error worth surfacing.
        //
        // `group_name` was one of these and is gone. The column is deliberately
        // *not* dropped from databases that already have it: removing a column
        // in SQLite means rebuilding the table, and rebuilding a table that
        // holds warmed accounts to reclaim a few unused bytes is a bad trade.
        for stmt in [
            "ALTER TABLE proxies ADD COLUMN rotate_url TEXT",
            "ALTER TABLE proxies ADD COLUMN checker_url TEXT",
            "ALTER TABLE proxies ADD COLUMN last_timezone TEXT",
            // "lat,lng" exactly as the checker reports it. Stored as text rather
            // than two reals because it is only ever handed on whole, and a pair
            // of columns invites one of them being set without the other.
            "ALTER TABLE proxies ADD COLUMN last_location TEXT",
            // Which blocklists this profile refuses connections to. Names, not
            // contents: a list is a hundred thousand domains and belongs in a
            // file that several profiles share, not copied into every row.
            "ALTER TABLE profiles ADD COLUMN blocklists TEXT NOT NULL DEFAULT '[]'",
            // The account's stage, beside the lock's state. See Profile.status.
            "ALTER TABLE profiles ADD COLUMN status TEXT NOT NULL DEFAULT ''",
            // Permission to open with no proxy, per profile. Defaulting to 0
            // is the whole point: every profile that existed before this
            // column keeps the old refusal, and nothing changes for anybody
            // who does not go and tick it.
            "ALTER TABLE profiles ADD COLUMN allow_no_proxy INTEGER NOT NULL DEFAULT 0",
            // Machine fields set by hand, as one JSON object. '{}' is "as the
            // persona has it", which is every profile made before this.
            "ALTER TABLE profiles ADD COLUMN overrides TEXT NOT NULL DEFAULT '{}'",
            // The key a local profile's cookies are under, when they are under
            // one of its own rather than this machine's: a profile that came in
            // from a project export (#67). Sealed by the vault. NULL for every
            // other local profile, which keeps using the machine's key.
            "ALTER TABLE profiles ADD COLUMN cookie_key TEXT",
            // 代理所属的分组（订阅导入 / 粘贴导入）。旧数据三列都是 NULL，读作「未分组」。
            // source_url 是订阅地址，带 token，和密码一样密封存放。
            "ALTER TABLE proxies ADD COLUMN group_id TEXT",
            "ALTER TABLE proxies ADD COLUMN group_name TEXT",
            "ALTER TABLE proxies ADD COLUMN source_url TEXT",
            // R9：节点配置代次。协议、地址、登录、口令、检测地址变化时由触发器加一
            // （routes::SCHEMA），线路据此判断验证是否失效。旧数据从 1 开始。
            "ALTER TABLE proxies ADD COLUMN config_rev INTEGER NOT NULL DEFAULT 1",
            // 停用（docs/27b §2 R6）：可逆，非空表示停用时间。停用的代理不接受新绑定，
            // 绑定它的环境也不能启动；已有绑定保留，恢复启用后照常使用。
            "ALTER TABLE proxies ADD COLUMN disabled_at TEXT",
        ] {
            let _ = sqlx::query(stmt).execute(&self.pool).await;
        }

        self.allow_profiles_without_a_project().await?;
        // 线路表与触发器放在最后：触发器引用上面加的 config_rev，也引用 profiles 的
        // 最终结构（上面的重建会丢掉 profiles 上的触发器，所以必须在它之后）。
        self.migrate_routes().await?;
        Ok(())
    }

    /// Relax `profiles.project_id` to nullable on databases that predate it.
    ///
    /// SQLite cannot alter a column constraint, so this is the documented
    /// twelve-step rebuild — and it is worth the risk exactly once, because the
    /// alternative is that deleting a project keeps taking its profiles with
    /// it. Columns are named explicitly: a database from before the groups
    /// removal still carries `group_name`, and `INSERT INTO ... SELECT *` would
    /// line the columns up wrongly and quietly move data between fields.
    ///
    /// Idempotent — it inspects the existing schema and returns immediately
    /// once the column is already nullable, which is every start after the
    /// first.
    async fn allow_profiles_without_a_project(&self) -> anyhow::Result<()> {
        let notnull: Option<i64> = sqlx::query_scalar(
            "SELECT \"notnull\" FROM pragma_table_info('profiles') WHERE name = 'project_id'",
        )
        .fetch_optional(&self.pool)
        .await?;
        if notnull != Some(1) {
            return Ok(());
        }

        tracing::info!("migrating: a profile may now live outside a project");
        // Foreign keys off for the swap, and the whole thing in one
        // transaction: a database left holding profiles_new and no profiles is
        // an application that will not start again.
        sqlx::raw_sql("PRAGMA foreign_keys = OFF").execute(&self.pool).await?;
        let result = sqlx::raw_sql(
            r#"
            BEGIN;
            CREATE TABLE profiles_new (
                id             TEXT PRIMARY KEY,
                project_id     TEXT REFERENCES projects(id) ON DELETE SET NULL,
                name           TEXT NOT NULL,
                notes          TEXT NOT NULL DEFAULT '',
                tags           TEXT NOT NULL DEFAULT '[]',
                persona_id     TEXT NOT NULL,
                fp_seed        INTEGER NOT NULL,
                proxy_id       TEXT REFERENCES proxies(id) ON DELETE SET NULL,
                timezone       TEXT,
                languages      TEXT,
                start_urls     TEXT NOT NULL DEFAULT '[]',
                last_opened_at TEXT,
                created_at     TEXT NOT NULL,
                deleted_at     TEXT
            );
            INSERT INTO profiles_new
                (id, project_id, name, notes, tags, persona_id, fp_seed, proxy_id,
                 timezone, languages, start_urls, last_opened_at, created_at, deleted_at)
            SELECT
                 id, project_id, name, notes, tags, persona_id, fp_seed, proxy_id,
                 timezone, languages, start_urls, last_opened_at, created_at, deleted_at
            FROM profiles;
            DROP TABLE profiles;
            ALTER TABLE profiles_new RENAME TO profiles;
            CREATE INDEX IF NOT EXISTS profiles_by_project ON profiles(project_id);
            COMMIT;
            "#,
        )
        .execute(&self.pool)
        .await;
        sqlx::raw_sql("PRAGMA foreign_keys = ON").execute(&self.pool).await?;
        result?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // projects
    // -----------------------------------------------------------------------

    pub async fn projects(&self) -> anyhow::Result<Vec<Project>> {
        let rows = sqlx::query(
            "SELECT p.id, p.name, p.notes,
                    (SELECT count(*) FROM profiles f
                      WHERE f.project_id = p.id AND f.deleted_at IS NULL) AS n
             FROM projects p WHERE p.deleted_at IS NULL ORDER BY p.name",
        )
        .fetch_all(&self.pool)
        .await?;

        Ok(rows
            .into_iter()
            .map(|r| Project {
                id: r.get("id"),
                name: r.get("name"),
                notes: r.get("notes"),
                profile_count: r.get("n"),
            })
            .collect())
    }

    pub async fn create_project(&self, name: &str, notes: &str) -> anyhow::Result<String> {
        let id = new_id();
        sqlx::query("INSERT INTO projects (id, name, notes, created_at) VALUES (?, ?, ?, ?)")
            .bind(&id)
            .bind(name)
            .bind(notes)
            .bind(now())
            .execute(&self.pool)
            .await?;
        Ok(id)
    }

    pub async fn rename_project(&self, id: &str, name: &str, notes: &str) -> anyhow::Result<()> {
        sqlx::query("UPDATE projects SET name = ?, notes = ? WHERE id = ?")
            .bind(name)
            .bind(notes)
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Hide a project. Its profiles stay.
    ///
    /// This deleted them too, once, and that was wrong in the way that only
    /// becomes obvious when you say it out loud: a project is a folder, and
    /// deleting a folder is not a reason to destroy what was filed in it. The
    /// profile is the asset — months of a warmed account — and it survives
    /// every organisational decision made about it. They become profiles in no
    /// project, which the Profiles list shows exactly like the rest.
    pub async fn delete_project(&self, id: &str) -> anyhow::Result<u64> {
        let mut tx = self.pool.begin().await?;
        let detached = sqlx::query(
            "UPDATE profiles SET project_id = NULL WHERE project_id = ? AND deleted_at IS NULL",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        sqlx::query("UPDATE projects SET deleted_at = ? WHERE id = ?")
            .bind(now())
            .bind(id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(detached)
    }

    /// How many profiles a project would take with it.
    ///
    /// Asked before the confirmation is shown, so the dialog can name the
    /// number instead of saying "and its profiles" — the difference between a
    /// warning someone reads and one they click through.
    pub async fn project_profile_count(&self, id: &str) -> anyhow::Result<i64> {
        Ok(sqlx::query_scalar(
            "SELECT count(*) FROM profiles WHERE project_id = ? AND deleted_at IS NULL",
        )
        .bind(id)
        .fetch_one(&self.pool)
        .await?)
    }

    /// The project a fresh installation starts in, created on demand.
    ///
    /// Without it the first run would open on an empty sidebar and a "create a
    /// project" step that answers a question nobody asked — someone launching an
    /// anti-detect browser wants a profile, not a folder.
    pub async fn default_project(&self) -> anyhow::Result<String> {
        let existing: Option<String> = sqlx::query_scalar(
            "SELECT id FROM projects WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1",
        )
        .fetch_optional(&self.pool)
        .await?;

        match existing {
            Some(id) => Ok(id),
            None => self.create_project("My profiles", "").await,
        }
    }

    // -----------------------------------------------------------------------
    // proxies
    // -----------------------------------------------------------------------

    pub async fn proxies(&self) -> anyhow::Result<Vec<Proxy>> {
        let rows = sqlx::query(
            "SELECT id, name, kind, host, port, username, password, last_country, last_ip,
                    last_timezone,
                    rotate_url, checker_url, group_id, group_name, source_url
             FROM proxies WHERE deleted_at IS NULL ORDER BY name",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.iter().map(|r| self.open_proxy(row_to_proxy(r))).collect())
    }

    /// One saved proxy, opened only for an action that needs its credential.
    pub async fn proxy(&self, id: &str) -> anyhow::Result<Option<Proxy>> {
        let row = sqlx::query(
            "SELECT id, name, kind, host, port, username, password, last_country, last_ip, \
                    last_timezone, rotate_url, checker_url, group_id, group_name, source_url \
             FROM proxies WHERE id = ? AND deleted_at IS NULL",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.as_ref().map(|row| self.open_proxy(row_to_proxy(row))))
    }

    pub async fn rotating_proxy_ids(&self) -> anyhow::Result<std::collections::HashSet<String>> {
        Ok(sqlx::query_scalar(
            "SELECT id FROM proxies WHERE deleted_at IS NULL AND rotate_url IS NOT NULL AND rotate_url != ''",
        )
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .collect())
    }

    /// 装箱后再等待：调用方 `ipc::dispatch` 的轮询帧已贴着测试线程 2 MB 栈的上限，
    /// 读写分组三列让这个 future 变大，内联进去会让 debug 构建的测试栈溢出
    /// （`http::tests::a_script_creates_profiles_with_extensions_changes_and_trashes_them`）。
    pub async fn upsert_proxy(&self, p: &Proxy) -> anyhow::Result<String> {
        Box::pin(self.upsert_proxy_inner(p)).await
    }

    async fn upsert_proxy_inner(&self, p: &Proxy) -> anyhow::Result<String> {
        // 线路占位节点只由线路接口维护（routes.rs）；普通的保存入口一律拒绝，
        // 也不允许新建一个看起来像占位的节点。
        if p.kind == routes::ROUTE_KIND || routes::route_of_placeholder(&p.id).is_some() {
            return Err(routes::refused(
                "err.routePlaceholderLocked",
                "This entry stands for a two-hop route; change the route instead.",
            ));
        }
        let id = if p.id.is_empty() { new_id() } else { p.id.clone() };
        // A secret this machine cannot open right now was shown to the form as
        // blank, and the form sends the blank back. Writing it would turn "the
        // keychain refused once" into "the password is gone": a tester re-typed
        // every proxy password after an update (15.10.2026). Kept as stored
        // unless something new was typed in its place.
        type Stored = (Option<String>, Option<String>, Option<String>, Option<String>, Option<String>);
        let stored: Option<Stored> = if p.id.is_empty() {
            None
        } else {
            sqlx::query_as("SELECT password, rotate_url, group_id, group_name, source_url FROM proxies WHERE id = ?")
                .bind(&id)
                .fetch_optional(&self.pool)
                .await?
        };
        let (old_password, old_rotate, old_group_id, old_group_name, old_source) =
            stored.unwrap_or((None, None, None, None, None));
        let secret = |incoming: Option<&str>, old: Option<String>| -> Option<String> {
            match (incoming.filter(|v| !v.is_empty()), old) {
                (None, Some(old)) if !self.vault.opens(&old) => {
                    tracing::warn!(proxy = %p.name, "kept a stored secret this machine cannot open; nothing new was typed");
                    Some(old)
                }
                // 明文与已存的一样：保留原密文。每次保存都重新加密会让密文变化，
                // 节点配置代次随之加一（routes::SCHEMA 的触发器），引用它的线路被误判为
                // 需要重新验证。原值是旧版本留下的明文时不走这里，照常密封。
                (Some(v), Some(old)) if old != v && self.vault.opens(&old) && self.vault.open_value(&old) == v => {
                    Some(old)
                }
                // Sealed on the way in. A value already stored as plaintext by
                // an older build is rewritten sealed the first time its proxy
                // is saved -- which is why there is no migration step to fail
                // on someone's laptop.
                _ => incoming.map(|v| self.vault.seal(v)),
            }
        };
        let password = secret(p.password.as_deref(), old_password);
        let rotate_url = secret(p.rotate_url.as_deref(), old_rotate);
        // 分组三列：缺省保持原值，空字符串清除（见 `Proxy::group_id`）。
        let incoming = p.group.as_deref().cloned().unwrap_or_default();
        let group_id = keep_or_clear(incoming.group_id.as_deref(), old_group_id);
        let group_name = keep_or_clear(incoming.group_name.as_deref().map(str::trim), old_group_name);
        // 订阅地址新写入时密封；保持原值时原样保留已密封的内容。
        let source_url = match incoming.source_url.as_deref().map(str::trim) {
            None => old_source,
            Some("") => None,
            Some(url) => Some(self.vault.seal(url)),
        };
        sqlx::query(
            "INSERT INTO proxies
                (id, name, kind, host, port, username, password, rotate_url, checker_url, created_at,
                 group_id, group_name, source_url)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
                name = excluded.name, kind = excluded.kind, host = excluded.host,
                port = excluded.port, username = excluded.username,
                password = excluded.password, rotate_url = excluded.rotate_url,
                checker_url = excluded.checker_url, group_id = excluded.group_id,
                group_name = excluded.group_name, source_url = excluded.source_url,
                deleted_at = NULL",
        )
        .bind(&id)
        .bind(&p.name)
        .bind(&p.kind)
        .bind(&p.host)
        .bind(p.port as i64)
        .bind(&p.username)
        .bind(password)
        .bind(rotate_url)
        .bind(&p.checker_url)
        .bind(now())
        .bind(group_id)
        .bind(group_name)
        .bind(source_url)
        .execute(&self.pool)
        .await
        .map_err(routes::guard_error)?;
        Ok(id)
    }

    // -----------------------------------------------------------------------
    // Credentials
    // -----------------------------------------------------------------------

    pub async fn credentials(&self, profile_id: &str) -> anyhow::Result<Vec<Credential>> {
        let rows: Vec<Credential> = sqlx::query_as(
            "SELECT id, profile_id, label, site, username, password, totp, notes
             FROM credentials WHERE profile_id = ? ORDER BY label",
        )
        .bind(profile_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(|c| self.open_credential(c)).collect())
    }

    pub async fn upsert_credential(&self, c: &Credential) -> anyhow::Result<String> {
        let id = if c.id.is_empty() { new_id() } else { c.id.clone() };

        // Normalised on the way in, not on the way out. A seed pasted as a bare
        // base32 string carries no digits, period or hash, and storing it as
        // pasted means guessing them at every read; storing the URI means the
        // parameters travel with the secret and a seed that came from a
        // SHA-256 issuer keeps saying so.
        //
        // It also refuses here, in front of the person who pasted it, rather
        // than at the moment they need a code to log in.
        let totp = match c.totp.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
            Some(raw) => Some(xiumbrowser_shared::totp::Totp::parse(raw)?.to_uri()),
            None => None,
        };

        sqlx::query(
            "INSERT INTO credentials
                (id, profile_id, label, site, username, password, totp, notes, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
                label = excluded.label, site = excluded.site,
                username = excluded.username, password = excluded.password,
                totp = excluded.totp, notes = excluded.notes,
                updated_at = excluded.updated_at",
        )
        .bind(&id)
        .bind(&c.profile_id)
        .bind(&c.label)
        .bind(&c.site)
        .bind(&c.username)
        .bind(c.password.as_deref().filter(|v| !v.is_empty()).map(|v| self.vault.seal(v)))
        .bind(totp.as_deref().map(|v| self.vault.seal(v)))
        .bind(&c.notes)
        .bind(now())
        .bind(now())
        .execute(&self.pool)
        .await?;
        Ok(id)
    }

    pub async fn delete_credential(&self, id: &str) -> anyhow::Result<()> {
        // Hard delete, unlike a profile. A login somebody removed is a login
        // they meant to remove, and a soft-deleted password is a password still
        // in the file.
        sqlx::query("DELETE FROM credentials WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    fn open_credential(&self, mut c: Credential) -> Credential {
        c.password = c.password.map(|v| self.vault.open_value(&v));
        c.totp = c.totp.map(|v| self.vault.open_value(&v));
        c
    }

    /// Unseal the two secret columns.
    fn open_proxy(&self, mut p: Proxy) -> Proxy {
        p.password = p.password.map(|v| self.vault.open_value(&v));
        p.rotate_url = p.rotate_url.map(|v| self.vault.open_value(&v));
        // 订阅地址只在 agent 内部用（`subscription_url`），对外只给主机名。
        // 打不开（钥匙串拒绝）时主机名为空，界面按「需要重新粘贴地址」处理。
        if let Some(group) = p.group.as_mut() {
            group.source_host = group
                .source_url
                .take()
                .map(|v| self.vault.open_value(&v))
                .and_then(|url| subscription_host(&url));
        }
        p
    }

    /// 某个分组的订阅地址（已解密），供「更新订阅」在 agent 内部重新拉取。
    /// 地址不经过界面，也不写日志。没有地址或打不开时返回 `None`。
    pub async fn subscription_url(&self, group_id: &str) -> anyhow::Result<Option<String>> {
        let sealed: Vec<String> = sqlx::query_scalar(
            "SELECT source_url FROM proxies
             WHERE group_id = ? AND deleted_at IS NULL AND source_url IS NOT NULL AND source_url != ''",
        )
        .bind(group_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(sealed
            .into_iter()
            .filter(|v| self.vault.opens(v))
            .map(|v| self.vault.open_value(&v))
            .find(|v| !v.trim().is_empty()))
    }

    /// Remember what a proxy's exit looked like.
    ///
    /// Stored so a launch does not have to ask the network what timezone to
    /// claim every single time. A profile that follows its exit needs the
    /// answer before the browser starts, and a round trip in front of every
    /// launch is a round trip an operator waits through fifty times a day.
    pub async fn record_exit(
        &self,
        proxy_id: &str,
        ip: Option<&str>,
        country: Option<&str>,
        timezone: Option<&str>,
        location: Option<&str>,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "UPDATE proxies SET last_ip = ?, last_country = ?, last_timezone = ?, \
                    last_location = ?, checked_at = ? WHERE id = ?",
        )
        .bind(ip)
        .bind(country)
        .bind(timezone)
        .bind(location)
        .bind(now())
        .bind(proxy_id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// 记下这个环境这次启动的出口，见 `launch_exits`。
    pub async fn record_launch_exit(
        &self,
        profile_id: &str,
        proxy_id: Option<&str>,
        ip: Option<&str>,
        country: Option<&str>,
        timezone: Option<&str>,
    ) -> anyhow::Result<()> {
        sqlx::query(
            "INSERT INTO launch_exits (profile_id, proxy_id, ip, country, timezone, at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(profile_id) DO UPDATE SET
                proxy_id = excluded.proxy_id, ip = excluded.ip, country = excluded.country,
                timezone = excluded.timezone, at = excluded.at",
        )
        .bind(profile_id)
        .bind(proxy_id)
        .bind(ip)
        .bind(country)
        .bind(timezone)
        .bind(now())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// 这个环境上一次启动时的出口；从未记过时为 None。
    pub async fn last_launch_exit(&self, profile_id: &str) -> anyhow::Result<Option<LaunchExit>> {
        let row = sqlx::query("SELECT proxy_id, country, timezone FROM launch_exits WHERE profile_id = ?")
            .bind(profile_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|r| LaunchExit { proxy_id: r.get("proxy_id"), country: r.get("country"), timezone: r.get("timezone") }))
    }

    /// The cookie key of a local profile that has one of its own (#67).
    ///
    /// `Ok(None)` is the usual answer: the profile's cookies are under this
    /// machine's key. An error is a key that is there and will not open -- a
    /// refused keychain -- and the caller must not launch on it: a browser
    /// started without the key deletes every cookie it cannot read.
    pub async fn local_cookie_key(&self, id: &str) -> anyhow::Result<Option<[u8; 32]>> {
        let stored: Option<String> =
            sqlx::query_scalar("SELECT cookie_key FROM profiles WHERE id = ?")
                .bind(id)
                .fetch_optional(&self.pool)
                .await?
                .flatten();
        let Some(stored) = stored.filter(|v| !v.is_empty()) else {
            return Ok(None);
        };
        if !self.vault.opens(&stored) {
            // Two different answers. A store that refuses may open in a minute;
            // a key sealed by one that is gone never will, and for that one
            // there is a way on (`profiles.forgetCookies`).
            return Err(if self.vault.available() {
                crate::ipc::Coded {
                    code: "err.cookieKeyLost",
                    message: "the key this profile's cookies were saved under is no longer on this computer \
                              (this happens when the Windows password is reset). The browser would delete those \
                              cookies, so the profile was not opened. Import the profile again from its .xiumbrowser \
                              file, or put the old cookies aside and open it signed out: the Open button in \
                              XiumBrowser asks, and the Local API has POST /v1/profiles/forget-cookies"
                        .into(),
                }
            } else {
                crate::ipc::Coded {
                    code: "err.cookieKeyLocked",
                    message: "this profile's cookie key is sealed in the credential store, which did not \
                              open. Opening the profile without it would make the browser delete its cookies"
                        .into(),
                }
            }
            .into());
        }
        crate::bundle::unhex(&self.vault.open_value(&stored))
            .map(Some)
            .ok_or_else(|| anyhow::anyhow!("this profile's cookie key is damaged"))
    }

    pub async fn set_local_cookie_key(&self, id: &str, key: &[u8; 32]) -> anyhow::Result<()> {
        sqlx::query("UPDATE profiles SET cookie_key = ? WHERE id = ?")
            .bind(self.vault.seal(&crate::bundle::hex(key)))
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Profiles whose cookie key was sealed by a vault key that is gone, with
    /// the sealed value. Empty while the vault itself does not answer: nothing
    /// is known to be lost then. The Trash counts, since a restored profile
    /// would be just as stuck.
    pub async fn lost_cookie_keys(&self) -> anyhow::Result<Vec<(String, String)>> {
        if !self.vault.available() {
            return Ok(Vec::new());
        }
        let rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT id, cookie_key FROM profiles WHERE cookie_key IS NOT NULL AND cookie_key != ''",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().filter(|(_, v)| !self.vault.opens(v)).collect())
    }

    /// Back to this machine's own key, once the cookies under the lost one have
    /// been put aside.
    pub async fn clear_local_cookie_key(&self, id: &str) -> anyhow::Result<()> {
        sqlx::query("UPDATE profiles SET cookie_key = NULL WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// The machine key, shared rather than rebuilt: a second vault would seal
    /// values the first could not open.
    pub fn vault(&self) -> &crate::vault::Vault {
        &self.vault
    }

    /// The vault itself, for the one caller that outlives the borrow: priming
    /// the key hands it to a thread.
    pub fn vault_handle(&self) -> &std::sync::Arc<crate::vault::Vault> {
        &self.vault
    }

    /// Whether secrets are actually being sealed, for the interface to report.
    pub fn vault_available(&self) -> bool {
        self.vault.available()
    }

    /// Saved proxies whose password or rotation link this machine cannot open
    /// now: they read back blank, and a launch through one sends no password.
    /// Said on screen, with a way to ask the keychain again.
    pub async fn unreadable_proxies(&self) -> anyhow::Result<Vec<String>> {
        let rows: Vec<(String, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT name, password, rotate_url FROM proxies WHERE deleted_at IS NULL ORDER BY name",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .filter(|(_, pw, rot)| [pw, rot].into_iter().flatten().any(|v| !self.vault.opens(v)))
            .map(|(name, _, _)| name)
            .collect())
    }

    /// Whether this saved proxy has a password that cannot be read now. A
    /// launch then would go out without it.
    pub async fn proxy_password_locked(&self, id: &str) -> anyhow::Result<bool> {
        let stored: Option<Option<String>> = sqlx::query_scalar("SELECT password FROM proxies WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(stored.flatten().is_some_and(|v| !self.vault.opens(&v)))
    }

    /// Give a pasted password to the saved proxies that lost theirs.
    ///
    /// The same address and login with a password that does not open: the
    /// profiles behind it keep their proxy, where a second row would leave them
    /// on the broken one. Answers with one of the rows, or `None` when there is
    /// nothing to repair and the proxy is a new one.
    pub async fn refill_locked_proxy(&self, p: &Proxy) -> anyhow::Result<Option<String>> {
        let Some(password) = p.password.as_deref().filter(|v| !v.is_empty()) else {
            return Ok(None);
        };
        let rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT id, password FROM proxies
             WHERE deleted_at IS NULL AND password IS NOT NULL
               AND kind = ? AND host = ? AND port = ? AND COALESCE(username, '') = ?
             ORDER BY id",
        )
        .bind(&p.kind)
        .bind(&p.host)
        .bind(p.port as i64)
        .bind(p.username.as_deref().unwrap_or(""))
        .fetch_all(&self.pool)
        .await?;
        let mut first = None;
        for (id, _) in rows.into_iter().filter(|(_, old)| !self.vault.opens(old)) {
            sqlx::query("UPDATE proxies SET password = ? WHERE id = ?")
                .bind(self.vault.seal(password))
                .bind(&id)
                .execute(&self.pool)
                .await?;
            first.get_or_insert(id);
        }
        Ok(first)
    }

    pub async fn delete_proxy(&self, id: &str) -> anyhow::Result<()> {
        // 线路占位与被线路引用的节点由触发器拒绝，这里转成稳定错误码。
        sqlx::query("UPDATE proxies SET deleted_at = ? WHERE id = ?")
            .bind(now())
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(routes::guard_error)?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // 代理引用与停用（docs/27b §2 R6「统计口径」）
    // -----------------------------------------------------------------------

    /// 每一条「环境 → 代理」绑定及两端的状态，按代理 ID 聚合引用数用。
    ///
    /// 覆盖本机全部环境（不随项目过滤），回收站里的环境单独标出；代理已删除或
    /// 从未存在（`proxy_gone`）与已停用（`proxy_disabled`）也一并给出，
    /// 让列表能把「网络待修复」的环境标出来。
    pub async fn proxy_bindings(&self) -> anyhow::Result<Vec<ProxyBinding>> {
        let rows: Vec<(String, String, bool, bool, bool)> = sqlx::query_as(
            "SELECT f.id, f.proxy_id, f.deleted_at IS NOT NULL, \
                    (x.id IS NULL OR x.deleted_at IS NOT NULL), \
                    (x.id IS NOT NULL AND x.disabled_at IS NOT NULL) \
             FROM profiles f LEFT JOIN proxies x ON x.id = f.proxy_id \
             WHERE f.proxy_id IS NOT NULL AND f.proxy_id != ''",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(profile_id, proxy_id, profile_trashed, proxy_gone, proxy_disabled)| ProxyBinding {
                profile_id,
                proxy_id,
                profile_trashed,
                proxy_gone,
                proxy_disabled,
            })
            .collect())
    }

    /// 一个环境的代理绑定；没有绑定任何代理时为 `None`。启动前用它拒绝
    /// 「绑定的代理已删除 / 已停用」的环境（回收站恢复后缺节点保持阻断）。
    pub async fn proxy_binding_of(&self, profile_id: &str) -> anyhow::Result<Option<ProxyBinding>> {
        Ok(self.proxy_bindings().await?.into_iter().find(|b| b.profile_id == profile_id))
    }

    /// 列表补充字段：每个未删除代理的最近检测时间与停用时间。
    /// 不放进 `Proxy` 结构体：它在 `ipc::dispatch` 里有大量临时值，加字段会撑大调试构建的栈。
    pub async fn proxy_marks(&self) -> anyhow::Result<Vec<(String, Option<String>, Option<String>)>> {
        Ok(sqlx::query_as("SELECT id, checked_at, disabled_at FROM proxies WHERE deleted_at IS NULL")
            .fetch_all(&self.pool)
            .await?)
    }

    /// 停用或恢复启用。返回是否找到了这个（未删除的）代理。
    pub async fn set_proxy_disabled(&self, id: &str, disabled: bool) -> anyhow::Result<bool> {
        let done = sqlx::query(
            "UPDATE proxies SET disabled_at = CASE WHEN ? THEN COALESCE(disabled_at, ?) ELSE NULL END \
             WHERE id = ? AND deleted_at IS NULL",
        )
        .bind(disabled)
        .bind(now())
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(done.rows_affected() > 0)
    }

    /// 凭据（口令或轮换链接）此刻打不开的代理 ID，与 `unreadable_proxies` 同一判定。
    pub async fn unreadable_proxy_ids(&self) -> anyhow::Result<Vec<String>> {
        let rows: Vec<(String, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT id, password, rotate_url FROM proxies WHERE deleted_at IS NULL",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .filter(|(_, pw, rot)| [pw, rot].into_iter().flatten().any(|v| !self.vault.opens(v)))
            .map(|(id, _, _)| id)
            .collect())
    }

    /// 带复核的删除：界面在确认框里给出了引用预览，`expect_refs` 是预览时的有效引用数。
    /// 计数与软删除在同一事务里完成；数量变了（期间有人绑定或解绑）就不删，
    /// 返回 `Ok(Err(此刻的数量))` 让界面重新预览。`expect_refs` 为 `None` 时与 `delete_proxy` 相同。
    pub async fn delete_proxy_checked(&self, id: &str, expect_refs: Option<i64>) -> anyhow::Result<Result<(), i64>> {
        let mut tx = self.pool.begin().await?;
        let used: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM profiles WHERE proxy_id = ? AND deleted_at IS NULL",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        if let Some(expected) = expect_refs {
            if expected != used {
                return Ok(Err(used));
            }
        }
        // 线路占位与被线路引用的节点由触发器拒绝（R9），与 delete_proxy 一样转成稳定错误码。
        sqlx::query("UPDATE proxies SET deleted_at = ? WHERE id = ?")
            .bind(now())
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(routes::guard_error)?;
        tx.commit().await?;
        Ok(Ok(()))
    }

    /// 新绑定到已停用代理的保存一律拒绝；已有的绑定照常保存（改名、改标签不受影响）。
    /// 单独成函数并由调用方装箱等待，理由同 `upsert_proxy`。
    async fn refuse_disabled_binding(&self, profile_id: &str, proxy_id: Option<&str>) -> anyhow::Result<()> {
        let Some(proxy_id) = proxy_id.filter(|v| !v.is_empty()) else {
            return Ok(());
        };
        let current: Option<Option<String>> = sqlx::query_scalar("SELECT proxy_id FROM profiles WHERE id = ?")
            .bind(profile_id)
            .fetch_optional(&self.pool)
            .await?;
        if current.flatten().as_deref() == Some(proxy_id) {
            return Ok(());
        }
        let disabled: Option<Option<String>> =
            sqlx::query_scalar("SELECT disabled_at FROM proxies WHERE id = ? AND deleted_at IS NULL")
                .bind(proxy_id)
                .fetch_optional(&self.pool)
                .await?;
        if disabled.flatten().is_some() {
            return Err(crate::ipc::Coded {
                code: "err.proxyDisabled",
                message: "this proxy is disabled: it takes no new profiles and launches nothing \
                          until it is enabled again"
                    .into(),
            }
            .into());
        }
        Ok(())
    }

    // -----------------------------------------------------------------------
    // profiles
    // -----------------------------------------------------------------------

    /// Every profile, or one project's.
    ///
    /// `None` is the Profiles view and the default one: the flat list of
    /// everything on this machine, which is what an operator actually works
    /// from. Filtering by project is a narrowing of it, not the other way
    /// round.
    pub async fn profiles(&self, project_id: Option<&str>) -> anyhow::Result<Vec<Profile>> {
        let rows = sqlx::query(
            "SELECT f.id, f.project_id, f.name, f.notes, f.tags, f.blocklists, f.status, f.persona_id, f.fp_seed,
                    f.timezone, f.languages, f.overrides, f.start_urls, f.allow_no_proxy, f.last_opened_at,
                    p.name AS project_name,
                    x.id AS px_id, x.name AS px_name, x.kind AS px_kind, x.host AS px_host,
                    x.port AS px_port, x.username AS px_user, x.password AS px_pass,
                    x.last_country AS px_country, x.last_ip AS px_ip,
                    x.last_timezone AS px_tz, x.last_location AS px_loc
             FROM profiles f
             LEFT JOIN projects p ON p.id = f.project_id AND p.deleted_at IS NULL
             LEFT JOIN proxies x ON x.id = f.proxy_id AND x.deleted_at IS NULL
             WHERE (?1 IS NULL OR f.project_id = ?1) AND f.deleted_at IS NULL
             ORDER BY f.name",
        )
        .bind(project_id)
        .fetch_all(&self.pool)
        .await?;

        Ok(rows.into_iter().map(row_to_profile).collect())
    }

    /// Put profiles into a project, or take them out of one with `None`.
    ///
    /// Bulk, because the operation an operator actually performs is "these six
    /// go to the German shop", never one at a time.
    pub async fn move_profiles(
        &self,
        ids: &[String],
        project_id: Option<&str>,
    ) -> anyhow::Result<u64> {
        let mut moved = 0;
        let mut tx = self.pool.begin().await?;
        for id in ids {
            moved += sqlx::query(
                "UPDATE profiles SET project_id = ? WHERE id = ? AND deleted_at IS NULL",
            )
            .bind(project_id)
            .bind(id)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        }
        tx.commit().await?;
        Ok(moved)
    }

    /// One profile, with its proxy password.
    ///
    /// This is the launch path, and it is the reason this is not just a filter
    /// over `profiles()`. That listing deliberately blanks the password — a
    /// secret that is never decrypted cannot leak through a list view — and
    /// routing the launch through it meant the relay was handed a proxy with no
    /// credentials. `Proxy::url()` then produced `socks5://host:port`, the
    /// upstream answered 407, and every authenticated proxy simply did not
    /// work. Which is most of the market.
    ///
    /// So the two paths are separate on purpose: the list shows, this one acts.
    pub async fn profile(&self, id: &str) -> anyhow::Result<Option<Profile>> {
        let row = sqlx::query(
            "SELECT f.id, f.project_id, f.name, f.notes, f.tags, f.blocklists, f.status, f.persona_id, f.fp_seed,
                    f.timezone, f.languages, f.overrides, f.start_urls, f.allow_no_proxy, f.last_opened_at,
                    p.name AS project_name,
                    x.id AS px_id, x.name AS px_name, x.kind AS px_kind, x.host AS px_host,
                    x.port AS px_port, x.username AS px_user, x.password AS px_pass,
                    x.last_country AS px_country, x.last_ip AS px_ip,
                    x.last_timezone AS px_tz, x.last_location AS px_loc,
                    x.checker_url AS px_checker
             FROM profiles f
             LEFT JOIN projects p ON p.id = f.project_id AND p.deleted_at IS NULL
             LEFT JOIN proxies x ON x.id = f.proxy_id AND x.deleted_at IS NULL
             WHERE f.id = ? AND f.deleted_at IS NULL",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;

        Ok(row.map(|r| {
            let sealed: Option<String> = r.get("px_pass");
            let checker: Option<String> = r.get("px_checker");
            let mut profile = row_to_profile(r);
            if let Some(proxy) = profile.proxy.as_mut() {
                proxy.password = sealed.map(|v| self.vault.open_value(&v));
                // 启动时的出口查询要问操作者指定的检测服务。原先这里没有带上，
                // 启动一律去问默认的 ipinfo.io，与「检测」按钮问的不是同一家。
                proxy.checker_url = checker;
            }
            profile
        }))
    }

    /// Insert or update. `fp_seed` is only assigned on creation — changing it
    /// would silently give an existing profile a different fingerprint, which is
    /// the one thing a warmed account must never do.
    #[allow(clippy::needless_lifetimes)]
    pub async fn upsert_profile(&self, p: &Profile) -> anyhow::Result<String> {
        let id = if p.id.is_empty() { new_id() } else { p.id.clone() };
        let seed = if p.fp_seed == 0 { random_seed() } else { p.fp_seed };
        // 停用的代理不接受新绑定（docs/27b §2）：所有写入路径（界面、批量、本地 API）都经过这里。
        let wanted = p
            .proxy_id
            .clone()
            .filter(|v| !v.is_empty())
            .or_else(|| p.proxy.as_ref().map(|x| x.id.clone()));
        Box::pin(self.refuse_disabled_binding(&id, wanted.as_deref())).await?;
        sqlx::query(
            "INSERT INTO profiles
                (id, project_id, name, notes, tags, blocklists, persona_id, fp_seed, proxy_id,
                 timezone, languages, start_urls, created_at, status, allow_no_proxy, overrides)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
                project_id = excluded.project_id, name = excluded.name,
                notes = excluded.notes, tags = excluded.tags,
                blocklists = excluded.blocklists, status = excluded.status,
                persona_id = excluded.persona_id, proxy_id = excluded.proxy_id,
                timezone = excluded.timezone, languages = excluded.languages,
                start_urls = excluded.start_urls, allow_no_proxy = excluded.allow_no_proxy,
                overrides = excluded.overrides,
                deleted_at = NULL",
        )
        .bind(&id)
        .bind(&p.project_id)
        .bind(&p.name)
        .bind(&p.notes)
        .bind(to_json_array(&p.tags))
        .bind(to_json_array(&p.blocklists))
        .bind(&p.persona_id)
        .bind(seed)
        .bind(
            p.proxy_id
                .clone()
                .filter(|id| !id.is_empty())
                .or_else(|| p.proxy.as_ref().map(|x| x.id.clone())),
        )
        .bind(&p.timezone)
        .bind(p.languages.as_ref().map(|l| to_json_array(l)))
        .bind(to_json_array(&p.start_urls))
        .bind(now())
        .bind(p.status.trim())
        .bind(p.allow_no_proxy)
        .bind(serde_json::to_string(&p.overrides)?)
        .execute(&self.pool)
        .await
        // 线路环境的绑定只能经 profiles.bindNetwork 修改（触发器拒绝其他写法）。
        .map_err(routes::guard_error)?;
        Ok(id)
    }

    /// A new fingerprint seed for an existing profile. Separate from `upsert`
    /// on purpose: upsert never touches the seed, because an editor that could
    /// change it in passing would give a warmed account a different fingerprint
    /// without anyone meaning to. This is the meant version — asked for by
    /// name, confirmed in the interface, refused while the browser is open.
    pub async fn reseed_profile(&self, id: &str) -> anyhow::Result<i64> {
        let seed = random_seed();
        let n = sqlx::query("UPDATE profiles SET fp_seed = ? WHERE id = ? AND deleted_at IS NULL")
            .bind(seed)
            .bind(id)
            .execute(&self.pool)
            .await?
            .rows_affected();
        if n == 0 {
            anyhow::bail!("no such profile");
        }
        Ok(seed)
    }

    pub async fn delete_profile(&self, id: &str) -> anyhow::Result<()> {
        sqlx::query("UPDATE profiles SET deleted_at = ? WHERE id = ?")
            .bind(now())
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn touch_opened(&self, id: &str) -> anyhow::Result<()> {
        sqlx::query("UPDATE profiles SET last_opened_at = ? WHERE id = ?")
            .bind(now())
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Put a profile back to what a backup has, the fingerprint seed included,
    /// which `upsert_profile` never changes on a profile that exists. With
    /// `cookie_key` the browser data was put back too, and this is the key (or
    /// none) its cookies are under. All of it or nothing.
    pub async fn put_back_profile(&self, p: &Profile, cookie_key: Option<Option<[u8; 32]>>) -> anyhow::Result<()> {
        let before = self.profile(&p.id).await?.is_some();
        self.upsert_profile(p).await?;
        let sealed = cookie_key.map(|k| k.map(|k| self.vault.seal(&crate::bundle::hex(&k))));
        let done = sqlx::query(
            "UPDATE profiles SET fp_seed = ?, cookie_key = CASE WHEN ? THEN ? ELSE cookie_key END WHERE id = ?",
        )
        .bind(p.fp_seed)
        .bind(sealed.is_some())
        .bind(sealed.flatten())
        .bind(&p.id)
        .execute(&self.pool)
        .await;
        if done.is_err() && !before {
            let _ = sqlx::query("DELETE FROM profiles WHERE id = ?").bind(&p.id).execute(&self.pool).await;
        }
        done?;
        Ok(())
    }

    /// What is in the trash, newest first.
    ///
    /// Across every project rather than per project: someone looking for a
    /// profile they deleted by accident usually remembers the account, not
    /// which folder it was in.
    pub async fn deleted_profiles(&self) -> anyhow::Result<Vec<Profile>> {
        let rows = sqlx::query(
            "SELECT f.id, f.project_id, f.name, f.notes, f.tags, f.blocklists, f.status, f.persona_id, f.fp_seed,
                    f.timezone, f.languages, f.overrides, f.start_urls, f.allow_no_proxy, f.deleted_at AS last_opened_at,
                    x.id AS px_id, x.name AS px_name, x.kind AS px_kind, x.host AS px_host,
                    x.port AS px_port, x.username AS px_user, x.password AS px_pass,
                    x.last_country AS px_country, x.last_ip AS px_ip,
                    x.last_timezone AS px_tz, x.last_location AS px_loc
             FROM profiles f
             LEFT JOIN proxies x ON x.id = f.proxy_id AND x.deleted_at IS NULL
             WHERE f.deleted_at IS NOT NULL
             ORDER BY f.deleted_at DESC",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(row_to_profile).collect())
    }

    /// Bring a profile back — and its project, if that went too.
    ///
    /// Without this, restoring a profile whose project was deleted puts it back
    /// into a project nothing lists, which is exactly the invisible state the
    /// trash exists to avoid.
    /// Bring a profile back.
    ///
    /// It used to un-delete the parent project too, because deleting a project
    /// trashed its profiles and restoring one otherwise put it somewhere
    /// invisible. Projects no longer take profiles with them, so that is gone —
    /// and a profile whose project was deleted meanwhile comes back to no
    /// project, which is a place the Profiles list shows.
    pub async fn restore_profile(&self, id: &str) -> anyhow::Result<()> {
        sqlx::query(
            "UPDATE profiles SET deleted_at = NULL,
                    project_id = (SELECT p.id FROM projects p
                                   WHERE p.id = profiles.project_id AND p.deleted_at IS NULL)
             WHERE id = ?",
        )
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Gone for good: the row and the browser data both.
    ///
    /// The directory goes too, because leaving a cookie jar on disk for a
    /// profile the operator believes they destroyed is the opposite of what
    /// "empty the trash" means. Deleted first — a failure there must not leave
    /// a row pointing at nothing, but an orphaned directory with no row is
    /// worse still.
    ///
    /// Refused for a profile that is not in the trash, BEFORE the directory is
    /// touched. Until 05.12.2026 the directory went first and only the DELETE
    /// was limited to trashed rows, so a stray purge of a live id kept its row
    /// and wiped its cookies. The window only purged from the Trash; the Local
    /// API (`POST /v1/profiles/purge`) takes any id a script sends.
    pub async fn purge_profile(&self, id: &str, dir: &Path) -> anyhow::Result<()> {
        if self.profile(id).await?.is_some() {
            anyhow::bail!("{id} is not in the Trash; move it there first");
        }
        if dir.exists() {
            std::fs::remove_dir_all(dir)?;
        }
        sqlx::query("DELETE FROM profiles WHERE id = ? AND deleted_at IS NOT NULL")
            .bind(id)
            .execute(&self.pool)
            .await?;
        // 「彻底删除」也包括它去过哪里。
        sqlx::query("DELETE FROM launch_exits WHERE profile_id = ?").bind(id).execute(&self.pool).await?;
        Ok(())
    }

    /// Rows that a soft delete hid. Used by the trash view and by the test that
    /// checks a delete is recoverable.
    pub async fn deleted_profile_exists(&self, id: &str) -> anyhow::Result<bool> {
        let n: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM profiles WHERE id = ? AND deleted_at IS NOT NULL",
        )
        .bind(id)
        .fetch_one(&self.pool)
        .await?;
        Ok(n == 1)
    }
}

fn row_to_profile(r: sqlx::sqlite::SqliteRow) -> Profile {
    Profile {
        id: r.get("id"),
        project_id: r.get("project_id"),
        project_name: r.try_get("project_name").unwrap_or(None),
        name: r.get("name"),
        notes: r.get("notes"),
        tags: from_json_array(r.get("tags")),
        // Never in the local database: they arrive with a team launch.
        inline_lists: Vec::new(),
        // try_get rather than get: a database written before the column
        // existed has no such value, and a profile without a blocklist is the
        // ordinary case rather than a fault.
        blocklists: r
            .try_get::<String, _>("blocklists")
            .map(|s| from_json_array(s))
            .unwrap_or_default(),
        status: r.try_get::<String, _>("status").unwrap_or_default(),
        // try_get, like the columns above it: a database written before this
        // one existed answers "no", which is the safe answer and the old one.
        allow_no_proxy: r.try_get::<bool, _>("allow_no_proxy").unwrap_or(false),
        persona_id: r.get("persona_id"),
        fp_seed: r.get("fp_seed"),
        timezone: r.get("timezone"),
        languages: r.get::<Option<String>, _>("languages").map(from_json_array),
        // A value that no longer parses (a field renamed in a later version,
        // read by an older one) falls back to "as the persona has it" rather
        // than hiding the profile: the machine it opens as is still a real one.
        overrides: r
            .try_get::<String, _>("overrides")
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default(),
        start_urls: from_json_array(r.get("start_urls")),
        last_opened_at: r.get("last_opened_at"),
        // Reading: the id on its own as well as the whole proxy, so a caller
        // that loads a profile, changes a field and saves it back sends the
        // reference rather than a copy of somebody's credentials.
        proxy_id: r.get::<Option<String>, _>("px_id"),
        proxy: r.get::<Option<String>, _>("px_id").map(|id| Proxy {
            id,
            name: r.get("px_name"),
            kind: r.get("px_kind"),
            host: r.get("px_host"),
            port: r.get::<i64, _>("px_port") as u16,
            username: r.get("px_user"),
            // Left sealed here on purpose: the profile list renders a host and
            // a country, never a password, and a secret that is not decrypted
            // is a secret that cannot leak through a list view.
            password: None,
            last_country: r.get("px_country"),
            last_ip: r.get("px_ip"),
            last_timezone: r.try_get("px_tz").unwrap_or(None),
            last_location: r.try_get("px_loc").unwrap_or(None),
            // Not selected in the profile join: a rotation link usually embeds
            // an API key, and no list view has any use for it.
            rotate_url: None,
            checker_url: None,
            group: None,
        }),
    }
}

fn row_to_proxy(r: &sqlx::sqlite::SqliteRow) -> Proxy {
    Proxy {
        id: r.get("id"),
        name: r.get("name"),
        kind: r.get("kind"),
        host: r.get("host"),
        port: r.get::<i64, _>("port") as u16,
        username: r.get("username"),
        password: r.get("password"),
        last_country: r.get("last_country"),
        last_ip: r.get("last_ip"),
        last_timezone: r.try_get("last_timezone").unwrap_or(None),
        last_location: r.try_get("last_location").unwrap_or(None),
        rotate_url: r.get("rotate_url"),
        checker_url: r.get("checker_url"),
        group: Some(Box::new(ProxyGroup {
            group_id: r.try_get("group_id").unwrap_or(None),
            group_name: r.try_get("group_name").unwrap_or(None),
            // 仍是密封值，由 `open_proxy` 打开后换算成主机名。
            source_url: r.try_get("source_url").unwrap_or(None),
            source_host: None,
        }))
        .filter(|g| !g.is_empty()),
    }
}

/// 写入约定：`None` 保持原值，空字符串清除，其余照写。
fn keep_or_clear(incoming: Option<&str>, old: Option<String>) -> Option<String> {
    match incoming {
        None => old,
        Some("") => None,
        Some(v) => Some(v.to_string()),
    }
}

/// 订阅地址里只取主机名用于显示：路径和查询串里常有 token，一律丢掉。
fn subscription_host(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url.trim()).ok()?;
    parsed.host_str().map(str::to_string).filter(|h| !h.is_empty())
}

fn from_json_array(raw: String) -> Vec<String> {
    serde_json::from_str(&raw).unwrap_or_default()
}

fn to_json_array(v: &[String]) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "[]".into())
}

fn new_id() -> String {
    uuid::Uuid::now_v7().to_string()
}

fn now() -> String {
    // RFC 3339 in UTC, the same shape the server emits, so a local export and a
    // server response never need different parsing.
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

fn random_seed() -> i64 {
    use rand::Rng;
    // Positive: SQLite integers are signed and the seed reaches the core as a
    // u64, so a negative value would change meaning on the way.
    rand::thread_rng().gen_range(1..i64::MAX)
}

#[cfg(test)]
mod credential_tests {
    use super::*;

    async fn store_with_a_profile(tag: &str) -> (crate::tmp::TempDir, Store, String) {
        let dir = crate::tmp::TempDir::new(tag);
        let store = Store::open_for_tests(&dir.join("t.db")).await.unwrap();
        let id = store
            .upsert_profile(&Profile {
                id: String::new(),
                project_id: None,
                project_name: None,
                allow_no_proxy: false,
                name: "acct".into(),
                notes: String::new(),
                status: String::new(),
                tags: vec![],
                blocklists: Vec::new(),
                inline_lists: Vec::new(),
                persona_id: "x".into(),
                fp_seed: 1,
                proxy: None,
                proxy_id: None,
                timezone: None,
                languages: None,
                overrides: Default::default(),
                start_urls: vec![],
                last_opened_at: None,
            })
            .await
            .unwrap();
        (dir, store, id)
    }

    /// The permission to open without a proxy has to survive being written and
    /// read back, and a profile that never asked for it has to come back
    /// without it. The column is added by ALTER on databases that predate it,
    /// so "off" is what every existing profile keeps.
    #[tokio::test]
    async fn permission_to_open_without_a_proxy_round_trips_and_defaults_to_off() {
        let (_d, store, id) = store_with_a_profile("no-proxy-flag").await;

        let before = store.profiles(None).await.unwrap();
        let before = before.iter().find(|p| p.id == id).expect("the profile");
        assert!(!before.allow_no_proxy, "a profile nobody asked about keeps the refusal");

        let mut changed = before.clone();
        changed.allow_no_proxy = true;
        store.upsert_profile(&changed).await.unwrap();

        let after = store.profiles(None).await.unwrap();
        let after = after.iter().find(|p| p.id == id).expect("the profile");
        assert!(after.allow_no_proxy, "the permission was not kept");
    }

    #[tokio::test]
    async fn a_seed_is_sealed_on_disk_and_readable_through_the_store() {
        let (_d, store, profile_id) = store_with_a_profile("cred-seal").await;
        let id = store
            .upsert_credential(&Credential {
                id: String::new(),
                profile_id: profile_id.clone(),
                label: "the account".into(),
                site: "example.com".into(),
                username: Some("alice".into()),
                password: Some("hunter2".into()),
                totp: Some("JBSWY3DPEHPK3PXP".into()),
                notes: String::new(),
            })
            .await
            .unwrap();

        // What the row actually holds. This file sits beside the profile
        // directories and is backed up with them, so a seed in the clear here
        // is a seed in every backup, forever.
        let (pw, seed): (Option<String>, Option<String>) =
            sqlx::query_as("SELECT password, totp FROM credentials WHERE id = ?")
                .bind(&id)
                .fetch_one(&store.pool)
                .await
                .unwrap();
        let pw = pw.unwrap();
        let seed = seed.unwrap();
        assert!(!pw.contains("hunter2"), "the password is in the clear: {pw}");
        assert!(!seed.contains("JBSWY3DP"), "the seed is in the clear: {seed}");

        // And back out again.
        let read = store.credentials(&profile_id).await.unwrap();
        assert_eq!(read.len(), 1);
        assert_eq!(read[0].password.as_deref(), Some("hunter2"));
        // Normalised to a URI so the digits, period and hash travel with it.
        let stored = read[0].totp.as_deref().unwrap();
        assert!(stored.starts_with("otpauth://totp/"), "{stored}");
        assert!(stored.contains("algorithm=SHA1"), "{stored}");
    }

    #[tokio::test]
    async fn a_seed_that_is_not_a_seed_is_refused_when_it_is_typed() {
        // In front of the person who pasted it, rather than at the moment they
        // need a code to get into an account.
        let (_d, store, profile_id) = store_with_a_profile("cred-bad").await;
        let err = store
            .upsert_credential(&Credential {
                id: String::new(),
                profile_id,
                label: "bad".into(),
                site: String::new(),
                username: None,
                password: None,
                totp: Some("this is not base32!".into()),
                notes: String::new(),
            })
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("base32"), "{err}");
    }

    #[tokio::test]
    async fn removing_a_login_removes_it() {
        // Hard delete, unlike a profile: a soft-deleted password is a password
        // still in the file.
        let (_d, store, profile_id) = store_with_a_profile("cred-del").await;
        let id = store
            .upsert_credential(&Credential {
                id: String::new(),
                profile_id: profile_id.clone(),
                label: "gone".into(),
                site: String::new(),
                username: None,
                password: Some("secret".into()),
                totp: None,
                notes: String::new(),
            })
            .await
            .unwrap();
        store.delete_credential(&id).await.unwrap();
        assert!(store.credentials(&profile_id).await.unwrap().is_empty());
        let left: i64 = sqlx::query_scalar("SELECT count(*) FROM credentials")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        assert_eq!(left, 0, "a deleted login is still in the database");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A store that owns its directory. The guard has to outlive the pool —
    /// SQLite writes its journal next to the database — so the two travel
    /// together and the test sees a plain `Store`.
    struct TestStore {
        store: Store,
        _dir: crate::tmp::TempDir,
    }

    impl std::ops::Deref for TestStore {
        type Target = Store;
        fn deref(&self) -> &Store {
            &self.store
        }
    }

    async fn store() -> TestStore {
        let dir = crate::tmp::TempDir::new("test");
        let store = Store::open_for_tests(&dir.join("t.db")).await.unwrap();
        TestStore { store, _dir: dir }
    }

    fn blank(project: &str, name: &str) -> Profile {
        Profile {
            id: String::new(),
            project_id: Some(project.into()),
            project_name: None,
            allow_no_proxy: false,
            name: name.into(),
            notes: String::new(),
            status: String::new(),
            tags: vec![],
            blocklists: Vec::new(),
            inline_lists: Vec::new(),
            persona_id: "macos-15-m-series-1728x1117".into(),
            fp_seed: 0,
            proxy: None,
            proxy_id: None,
            timezone: None,
            languages: None,
            overrides: Default::default(),
            start_urls: vec![],
            last_opened_at: None,
        }
    }

    #[tokio::test]
    async fn a_fresh_install_lands_in_a_project() {
        let s = store().await;
        let id = s.default_project().await.unwrap();
        // Called again it must not make a second one, or every launch would add
        // a project to the sidebar.
        assert_eq!(id, s.default_project().await.unwrap());
        assert_eq!(s.projects().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_new_profile_gets_a_seed_of_its_own() {
        let s = store().await;
        let project = s.default_project().await.unwrap();
        s.upsert_profile(&blank(&project, "a")).await.unwrap();
        s.upsert_profile(&blank(&project, "b")).await.unwrap();

        let all = s.profiles(Some(&project)).await.unwrap();
        assert_eq!(all.len(), 2);
        assert_ne!(all[0].fp_seed, all[1].fp_seed, "two profiles shared a seed");
        assert!(all.iter().all(|p| p.fp_seed > 0));
    }

    #[tokio::test]
    async fn editing_a_profile_does_not_move_its_fingerprint() {
        // The whole point of a warmed account: renaming it, retagging it or
        // changing its proxy must leave the machine it claims to be alone.
        let s = store().await;
        let project = s.default_project().await.unwrap();
        let mut p = blank(&project, "shop");
        p.id = s.upsert_profile(&p).await.unwrap();
        let seed = s.profile(&p.id).await.unwrap().unwrap().fp_seed;

        p.name = "shop renamed".into();
        p.tags = vec!["de".into()];
        s.upsert_profile(&p).await.unwrap();

        assert_eq!(s.profile(&p.id).await.unwrap().unwrap().fp_seed, seed);
    }

    #[tokio::test]
    async fn deleting_a_proxy_keeps_the_profiles_that_used_it() {
        let s = store().await;
        let project = s.default_project().await.unwrap();
        let proxy_id = s
            .upsert_proxy(&Proxy {
                id: String::new(),
                name: "eu".into(),
                kind: "socks5".into(),
                host: "exit.example".into(),
                port: 1080,
                username: None,
                password: None,
                last_country: None,
                last_ip: None,
                last_timezone: None,
                last_location: None,
                rotate_url: None,
                checker_url: None,
                group: None,
            })
            .await
            .unwrap();

        let mut p = blank(&project, "shop");
        p.proxy = Some(Proxy {
            id: proxy_id.clone(),
            name: String::new(),
            kind: String::new(),
            host: String::new(),
            port: 0,
            username: None,
            password: None,
            last_country: None,
            last_ip: None,
            last_timezone: None,
            last_location: None,
            rotate_url: None,
            checker_url: None,
            group: None,
        });
        p.id = s.upsert_profile(&p).await.unwrap();
        s.delete_proxy(&proxy_id).await.unwrap();

        let after = s.profiles(Some(&project)).await.unwrap();
        assert_eq!(after.len(), 1, "the profile went with the proxy");
        assert!(after[0].proxy.is_none());
    }

    /// 测试用：一个只有地址的代理。
    async fn a_proxy(s: &Store, name: &str) -> String {
        s.upsert_proxy(&Proxy {
            id: String::new(),
            name: name.into(),
            kind: "socks5".into(),
            host: format!("{name}.example.test"),
            port: 1080,
            username: None,
            password: None,
            last_country: None,
            last_ip: None,
            last_timezone: None,
            last_location: None,
            rotate_url: None,
            checker_url: None,
            group: None,
        })
        .await
        .unwrap()
    }

    /// docs/27b N05：引用按代理 ID 覆盖本机全部环境（两个项目都算），回收站单独计数。
    #[tokio::test]
    async fn references_cover_every_project_and_count_the_trash_apart() {
        let s = store().await;
        let a = s.create_project("项目 A", "").await.unwrap();
        let b = s.create_project("项目 B", "").await.unwrap();
        let shared = a_proxy(&s, "shared").await;
        let idle = a_proxy(&s, "idle").await;
        for (project, name) in [(&a, "a-1"), (&b, "b-1"), (&b, "b-2")] {
            let mut p = blank(project, name);
            p.proxy_id = Some(shared.clone());
            s.upsert_profile(&p).await.unwrap();
        }
        let mut gone = blank(&b, "b-trash");
        gone.proxy_id = Some(shared.clone());
        gone.id = s.upsert_profile(&gone).await.unwrap();
        s.delete_profile(&gone.id).await.unwrap();

        let bindings = s.proxy_bindings().await.unwrap();
        let of = |id: &str| bindings.iter().filter(|x| x.proxy_id == id).collect::<Vec<_>>();
        assert_eq!(of(&shared).iter().filter(|x| !x.profile_trashed).count(), 3, "两个项目的引用都要算上");
        assert_eq!(of(&shared).iter().filter(|x| x.profile_trashed).count(), 1, "回收站单独计数");
        assert!(of(&idle).is_empty(), "没人用的代理没有绑定");
    }

    /// docs/27b N07：删除前预览的引用数与此刻不同（期间有人绑定）就拒绝，什么都不删。
    #[tokio::test]
    async fn a_delete_with_a_stale_preview_is_refused() {
        let s = store().await;
        let project = s.default_project().await.unwrap();
        let px = a_proxy(&s, "busy").await;
        let mut p = blank(&project, "shop");
        p.proxy_id = Some(px.clone());
        s.upsert_profile(&p).await.unwrap();

        assert_eq!(s.delete_proxy_checked(&px, Some(0)).await.unwrap(), Err(1), "预览说 0 个，实际 1 个");
        assert!(s.proxy(&px).await.unwrap().is_some(), "被拒绝时代理必须还在");
        assert_eq!(s.delete_proxy_checked(&px, Some(1)).await.unwrap(), Ok(()));
        assert!(s.proxy(&px).await.unwrap().is_none());
    }

    /// 停用：不接受新绑定，已有绑定照常保存；恢复启用后可以绑定。删除后的绑定读作缺失。
    #[tokio::test]
    async fn a_disabled_proxy_takes_no_new_profiles_and_a_deleted_one_reads_as_missing() {
        let s = store().await;
        let project = s.default_project().await.unwrap();
        let px = a_proxy(&s, "paused").await;
        let mut old = blank(&project, "old");
        old.proxy_id = Some(px.clone());
        old.id = s.upsert_profile(&old).await.unwrap();

        assert!(s.set_proxy_disabled(&px, true).await.unwrap());
        // 已有绑定：改名照常保存。
        old.name = "old renamed".into();
        s.upsert_profile(&old).await.unwrap();
        // 新绑定：拒绝，并带可翻译的代码。
        let mut fresh = blank(&project, "fresh");
        fresh.proxy_id = Some(px.clone());
        let err = s.upsert_profile(&fresh).await.unwrap_err();
        assert_eq!(err.downcast_ref::<crate::ipc::Coded>().map(|c| c.code), Some("err.proxyDisabled"));
        let b = s.proxy_binding_of(&old.id).await.unwrap().unwrap();
        assert!(b.proxy_disabled && !b.proxy_gone);

        assert!(s.set_proxy_disabled(&px, false).await.unwrap());
        s.upsert_profile(&fresh).await.unwrap();

        s.delete_proxy(&px).await.unwrap();
        let b = s.proxy_binding_of(&old.id).await.unwrap().unwrap();
        assert!(b.proxy_gone, "删除后的绑定读作缺失，环境保持「网络待修复」");
        assert!(!s.set_proxy_disabled(&px, true).await.unwrap(), "已删除的代理不能再停用");
    }

    #[tokio::test]
    async fn a_deleted_profile_leaves_the_list_but_not_the_database() {
        let s = store().await;
        let project = s.default_project().await.unwrap();
        let id = s.upsert_profile(&blank(&project, "shop")).await.unwrap();
        s.delete_profile(&id).await.unwrap();

        assert!(s.profiles(Some(&project)).await.unwrap().is_empty());
        assert!(s.profile(&id).await.unwrap().is_none());
        // Still recoverable — that is what the trash in docs/12 restores from.
        assert!(s.deleted_profile_exists(&id).await.unwrap());
    }

    #[tokio::test]
    async fn deleting_a_project_keeps_its_profiles() {
        // Two wrong answers preceded this one. First the project was hidden and
        // the profiles left pointing at it, so they appeared in no list at all.
        // Then they were trashed along with it — visible, but a folder had
        // become a way to destroy months of warmed accounts. Neither is right:
        // the profile is the asset and it outlives every filing decision.
        let s = store().await;
        let project = s.default_project().await.unwrap();
        s.upsert_profile(&blank(&project, "warmed")).await.unwrap();

        assert_eq!(s.delete_project(&project).await.unwrap(), 1, "nothing was detached");
        assert!(s.projects().await.unwrap().is_empty());
        assert!(s.deleted_profiles().await.unwrap().is_empty(), "the profile went to the trash");

        let all = s.profiles(None).await.unwrap();
        assert_eq!(all.len(), 1, "the profile disappeared with its project");
        assert_eq!(all[0].name, "warmed");
        assert_eq!(all[0].project_id, None, "still filed under a deleted project");
    }

    #[tokio::test]
    async fn a_checked_exit_is_remembered_for_the_launch_that_follows_it() {
        // A profile with no timezone of its own follows its exit, and the
        // launch reads it from here rather than paying for a round trip.
        let s = store().await;
        let id = s
            .upsert_proxy(&Proxy {
                id: String::new(),
                name: "eu".into(),
                kind: "socks5".into(),
                host: "exit.example".into(),
                port: 1080,
                username: None,
                password: None,
                last_country: None,
                last_ip: None,
                last_timezone: None,
                last_location: None,
                rotate_url: None,
                checker_url: None,
                group: None,
            })
            .await
            .unwrap();

        s.record_exit(&id, Some("203.0.113.7"), Some("DE"), Some("Europe/Berlin"), Some("52.52,13.405"))
            .await
            .unwrap();

        let stored = s.proxies().await.unwrap();
        assert_eq!(stored[0].last_timezone.as_deref(), Some("Europe/Berlin"));
        assert_eq!(stored[0].last_country.as_deref(), Some("DE"));

        // And the launch path sees it through the profile join, which is the
        // only place it matters.
        let project = s.default_project().await.unwrap();
        let mut p = blank(&project, "follows its exit");
        p.timezone = None;
        p.proxy = Some(Proxy {
            id: id.clone(),
            name: String::new(),
            kind: String::new(),
            host: String::new(),
            port: 0,
            username: None,
            password: None,
            last_country: None,
            last_ip: None,
            last_timezone: None,
            last_location: None,
            rotate_url: None,
            checker_url: None,
            group: None,
        });
        let pid = s.upsert_profile(&p).await.unwrap();
        let launched = s.profile(&pid).await.unwrap().unwrap();
        assert_eq!(
            launched.proxy.unwrap().last_timezone.as_deref(),
            Some("Europe/Berlin"),
            "the launch path cannot see the exit it is supposed to follow"
        );
    }

    #[tokio::test]
    async fn the_launch_path_gets_the_proxy_password_and_the_list_does_not() {
        // Most residential and mobile proxies are sold with credentials. The
        // list blanks the password by design; the launch path must not, or the
        // relay dials anonymously and the upstream answers 407 — which is to
        // say authenticated proxies do not work at all.
        let s = store().await;
        let project = s.default_project().await.unwrap();
        let proxy_id = s
            .upsert_proxy(&Proxy {
                id: String::new(),
                name: "eu".into(),
                kind: "socks5".into(),
                host: "exit.example".into(),
                port: 1080,
                username: Some("bob".into()),
                password: Some("s3cr3t".into()),
                last_country: None,
                last_ip: None,
                last_timezone: None,
                last_location: None,
                rotate_url: None,
                checker_url: None,
                group: None,
            })
            .await
            .unwrap();

        let mut p = blank(&project, "warmed");
        p.proxy = Some(Proxy {
            id: proxy_id,
            name: String::new(),
            kind: String::new(),
            host: String::new(),
            port: 0,
            username: None,
            password: None,
            last_country: None,
            last_ip: None,
            last_timezone: None,
            last_location: None,
            rotate_url: None,
            checker_url: None,
            group: None,
        });
        let id = s.upsert_profile(&p).await.unwrap();

        let launched = s.profile(&id).await.unwrap().unwrap();
        let proxy = launched.proxy.expect("the profile lost its proxy");
        assert_eq!(proxy.password.as_deref(), Some("s3cr3t"));
        assert_eq!(
            proxy.url(),
            "socks5://bob:s3cr3t@exit.example:1080",
            "the relay would dial without credentials"
        );

        // And the listing still shows nothing it does not need to.
        let listed = s.profiles(None).await.unwrap();
        assert_eq!(listed[0].proxy.as_ref().unwrap().password, None);
    }

    #[tokio::test]
    async fn profiles_lists_every_project_at_once() {
        let s = store().await;
        let a = s.create_project("Shops", "").await.unwrap();
        let b = s.create_project("Ads", "").await.unwrap();
        s.upsert_profile(&blank(&a, "etsy")).await.unwrap();
        s.upsert_profile(&blank(&b, "meta")).await.unwrap();

        let all = s.profiles(None).await.unwrap();
        assert_eq!(all.len(), 2, "the flat list is the master list");
        // And it says where each one is filed, so the view can show it without
        // a request per row.
        let names: Vec<_> = all.iter().map(|p| p.project_name.as_deref()).collect();
        assert!(names.contains(&Some("Shops")) && names.contains(&Some("Ads")));

        assert_eq!(s.profiles(Some(&a)).await.unwrap().len(), 1, "a project narrows it");
    }

    #[tokio::test]
    async fn profiles_move_between_projects_and_out_of_them() {
        let s = store().await;
        let a = s.create_project("Shops", "").await.unwrap();
        let b = s.create_project("Ads", "").await.unwrap();
        let id = s.upsert_profile(&blank(&a, "etsy")).await.unwrap();

        assert_eq!(s.move_profiles(&[id.clone()], Some(&b)).await.unwrap(), 1);
        assert_eq!(s.profile(&id).await.unwrap().unwrap().project_id, Some(b.clone()));

        assert_eq!(s.move_profiles(&[id.clone()], None).await.unwrap(), 1);
        assert_eq!(s.profile(&id).await.unwrap().unwrap().project_id, None);
        // Out of every project is still in the Profiles list.
        assert_eq!(s.profiles(None).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_restored_profile_whose_project_went_away_lands_in_no_project() {
        let s = store().await;
        let project = s.default_project().await.unwrap();
        let id = s.upsert_profile(&blank(&project, "warmed")).await.unwrap();

        s.delete_profile(&id).await.unwrap();
        s.delete_project(&project).await.unwrap();
        s.restore_profile(&id).await.unwrap();

        // Not into a project nothing lists, which is the invisible state
        // reached from the other direction.
        let back = s.profile(&id).await.unwrap().unwrap();
        assert_eq!(back.project_id, None);
        assert_eq!(s.profiles(None).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn the_trash_gives_a_profile_back_intact() {
        let s = store().await;
        let project = s.default_project().await.unwrap();
        let mut p = blank(&project, "warmed account");
        p.tags = vec!["de".into()];
        p.id = s.upsert_profile(&p).await.unwrap();
        let seed = s.profile(&p.id).await.unwrap().unwrap().fp_seed;

        s.delete_profile(&p.id).await.unwrap();
        assert_eq!(s.deleted_profiles().await.unwrap().len(), 1);

        s.restore_profile(&p.id).await.unwrap();
        let back = s.profile(&p.id).await.unwrap().unwrap();
        // The point of a trash rather than a delete: what comes back is the
        // same machine, not a new profile with the same name.
        assert_eq!(back.fp_seed, seed);
        assert_eq!(back.tags, vec!["de".to_string()]);
        assert!(s.deleted_profiles().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn purging_takes_the_browser_data_with_it() {
        let s = store().await;
        let project = s.default_project().await.unwrap();
        let id = s.upsert_profile(&blank(&project, "gone")).await.unwrap();

        let dir = std::env::temp_dir().join(format!("xiumbrowser-purge-{id}"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("Cookies"), b"secrets").unwrap();

        s.delete_profile(&id).await.unwrap();
        s.purge_profile(&id, &dir).await.unwrap();

        assert!(!s.deleted_profile_exists(&id).await.unwrap());
        // Leaving a cookie jar behind for a profile the operator believes they
        // destroyed is the opposite of what emptying a trash means.
        assert!(!dir.exists(), "the profile directory survived the purge");
    }

    #[tokio::test]
    async fn the_last_launch_exit_is_kept_per_profile_and_goes_with_it() {
        let s = store().await;
        let project = s.default_project().await.unwrap();
        let id = s.upsert_profile(&blank(&project, "a")).await.unwrap();
        assert_eq!(s.last_launch_exit(&id).await.unwrap(), None);
        s.record_launch_exit(&id, Some("px"), Some("198.51.100.7"), Some("DE"), Some("Europe/Berlin")).await.unwrap();
        // 再启动一次：覆盖，而不是多一行。
        s.record_launch_exit(&id, None, None, Some("US"), None).await.unwrap();
        // 团队环境不在 profiles 里，也记得住。
        s.record_launch_exit("team-1", None, None, Some("FR"), None).await.unwrap();
        assert_eq!(
            s.last_launch_exit(&id).await.unwrap(),
            Some(LaunchExit { proxy_id: None, country: Some("US".into()), timezone: None })
        );
        s.delete_profile(&id).await.unwrap();
        s.purge_profile(&id, std::path::Path::new("/nonexistent")).await.unwrap();
        assert_eq!(s.last_launch_exit(&id).await.unwrap(), None);
        assert!(s.last_launch_exit("team-1").await.unwrap().is_some());
    }

    #[tokio::test]
    async fn a_launch_asks_the_checker_the_proxy_names() {
        let s = store().await;
        let project = s.default_project().await.unwrap();
        let proxy: Proxy = serde_json::from_value(serde_json::json!({
            "id": "", "name": "px", "kind": "socks5", "host": "192.0.2.1", "port": 1080,
            "username": null, "password": null, "last_country": null, "last_ip": null,
            "rotate_url": null, "checker_url": "https://checker.example.test/json"
        }))
        .unwrap();
        let mut p = blank(&project, "a");
        p.proxy_id = Some(s.upsert_proxy(&proxy).await.unwrap());
        let id = s.upsert_profile(&p).await.unwrap();
        let read = s.profile(&id).await.unwrap().unwrap();
        assert_eq!(read.proxy.unwrap().checker_url.as_deref(), Some("https://checker.example.test/json"));
    }

    #[tokio::test]
    async fn purge_refuses_a_profile_that_is_not_in_the_trash() {
        let s = store().await;
        let project = s.default_project().await.unwrap();
        let id = s.upsert_profile(&blank(&project, "live")).await.unwrap();
        let dir = std::env::temp_dir().join(format!("xiumbrowser-nopurge-{id}"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("Cookies"), b"logins").unwrap();

        let err = s.purge_profile(&id, &dir).await.unwrap_err();
        assert!(format!("{err:#}").contains("not in the Trash"), "{err:#}");
        // Still there, row AND browser data: a stray call cannot destroy
        // something in use. The data is the part that used to go.
        assert!(s.profile(&id).await.unwrap().is_some());
        assert!(dir.join("Cookies").exists(), "a live profile's data was wiped");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_payload_the_profile_dialog_sends_deserialises() {
        // This is the exact JSON desktop/src/components/ProfileDialog.tsx builds,
        // and until 02.08.2026 it was rejected: `proxy` was a required full
        // Proxy, the dialog sent `{"id": "..."}`, and serde answered
        // `missing field \`name\`` — naming a field the person had filled in on
        // another tab. Creating a profile with a proxy from the dialog had
        // therefore never once worked, and nothing here noticed, because every
        // test built a Profile in Rust where the compiler fills the struct.
        //
        // So this test speaks JSON. It is the only kind that could have caught
        // it.
        let payload = serde_json::json!({
            "id": "",
            "project_id": null,
            "name": "Etsy FR",
            "notes": "",
            "tags": [],
            "persona_id": "win11-iris-xe-1920x1080",
            "fp_seed": 0,
            "proxy_id": "px-1",
            "timezone": null,
            "languages": null,
            "start_urls": [],
            "last_opened_at": null
        });
        let p: Profile = serde_json::from_value(payload).expect("the dialog's payload must parse");
        assert_eq!(p.proxy_id.as_deref(), Some("px-1"));
        assert!(p.proxy.is_none(), "the write path carries a reference, not a copy");
    }

    #[test]
    fn a_profile_read_back_can_be_written_back() {
        // The round trip an edit performs: load, change a field, save. It has to
        // survive serialisation both ways, or editing an existing profile fails
        // the same way creating one did.
        let payload = serde_json::json!({
            "id": "p1", "project_id": null, "name": "n", "notes": "", "tags": [],
            "persona_id": "win11-iris-xe-1920x1080", "fp_seed": 7,
            "proxy_id": "px-9",
            "proxy": {
                "id": "px-9", "name": "px", "kind": "socks5", "host": "h", "port": 1,
                "username": null, "password": null, "last_country": null, "last_ip": null,
                "last_timezone": null, "last_location": null,
                "rotate_url": null, "checker_url": null
            },
            "timezone": null, "languages": null, "start_urls": [], "last_opened_at": null
        });
        let p: Profile = serde_json::from_value(payload).expect("a read-back profile must parse");
        let again: Profile = serde_json::from_value(serde_json::to_value(&p).unwrap())
            .expect("and must survive being sent straight back");
        // The reference wins, so saving cannot rewrite the proxy it points at.
        assert_eq!(again.proxy_id.as_deref(), Some("px-9"));
    }

    #[tokio::test]
    async fn proxy_urls_carry_credentials_when_there_are_any() {
        let anon = Proxy {
            id: String::new(),
            name: String::new(),
            kind: "socks5".into(),
            host: "h".into(),
            port: 1080,
            username: None,
            password: None,
            last_country: None,
            last_ip: None,
            last_timezone: None,
            last_location: None,
            rotate_url: None,
            checker_url: None,
            group: None,
        };
        assert_eq!(anon.url(), "socks5://h:1080");

        let auth = Proxy {
            username: Some("bob".into()),
            password: Some("s3cr3t".into()),
            ..anon
        };
        assert_eq!(auth.url(), "socks5://bob:s3cr3t@h:1080");
    }

    /// A Windows password reset takes the vault key with it, and an imported
    /// profile's cookie key was sealed by it (23.12.2026): refused for ever,
    /// with no way on. Lost is told from locked, and lost has a way on that
    /// deletes nothing.
    #[tokio::test]
    async fn a_lost_cookie_key_is_told_from_a_locked_one_and_can_be_put_aside() {
        let s = store().await;
        let project = s.default_project().await.unwrap();
        let id = s.upsert_profile(&blank(&project, "imported")).await.unwrap();
        s.upsert_profile(&blank(&project, "made here")).await.unwrap();
        s.set_local_cookie_key(&id, &[3u8; 32]).await.unwrap();
        let code = |e: anyhow::Error| e.downcast_ref::<crate::ipc::Coded>().map(|c| c.code);
        let with = |v| Store { pool: s.pool.clone(), vault: std::sync::Arc::new(v) };

        assert!(s.lost_cookie_keys().await.unwrap().is_empty(), "it opens here");
        let locked = with(crate::vault::Vault::for_tests_without_key());
        assert_eq!(code(locked.local_cookie_key(&id).await.unwrap_err()), Some("err.cookieKeyLocked"));
        assert!(locked.lost_cookie_keys().await.unwrap().is_empty(), "a refusal is not a loss");

        let after = with(crate::vault::Vault::for_tests([9u8; 32]));
        assert_eq!(code(after.local_cookie_key(&id).await.unwrap_err()), Some("err.cookieKeyLost"));
        let lost = after.lost_cookie_keys().await.unwrap();
        assert_eq!(lost.iter().map(|(i, _)| i.as_str()).collect::<Vec<_>>(), vec![id.as_str()], "only the imported one");

        let dir = std::env::temp_dir().join(format!("xiumbrowser-lost-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(dir.join("Default/Network")).unwrap();
        for (f, b) in [("Default/Network/Cookies", "jar"), ("Default/Login Data", "pw"), ("Default/History", "h"), (crate::rekey::KEY_MARKER, "m")] {
            std::fs::write(dir.join(f), b).unwrap();
        }
        let aside = crate::rekey::set_aside_locked(&dir, &lost[0].1).unwrap();
        assert!(crate::rekey::jar(&dir).is_none() && !dir.join(crate::rekey::KEY_MARKER).exists());
        assert_eq!(std::fs::read_to_string(aside.join("Default-Network-Cookies")).unwrap(), "jar", "kept, not deleted");
        assert_eq!(std::fs::read_to_string(aside.join("key.txt")).unwrap(), lost[0].1);
        assert!(dir.join("Default/Login Data").exists() && dir.join("Default/History").exists());
        std::fs::remove_dir_all(&dir).unwrap();

        after.clear_local_cookie_key(&id).await.unwrap();
        assert_eq!(after.local_cookie_key(&id).await.unwrap(), None);
        assert!(after.lost_cookie_keys().await.unwrap().is_empty());
    }

    /// The keychain refused (or the key is another machine's): the password
    /// reads back blank, the form sends that blank back on save, and the
    /// stored one must survive it (tester, 15.10.2026).
    #[tokio::test]
    async fn saving_a_proxy_whose_password_cannot_be_opened_keeps_it() {
        let s = store().await;
        let proxy = Proxy {
            id: String::new(),
            name: "de-1".into(),
            kind: "socks5".into(),
            host: "h".into(),
            port: 1080,
            username: Some("bob".into()),
            password: Some("s3cr3t".into()),
            last_country: None,
            last_ip: None,
            last_timezone: None,
            last_location: None,
            rotate_url: Some("https://api.example/rotate?key=k".into()),
            checker_url: None,
            group: None,
        };
        let id = s.upsert_proxy(&proxy).await.unwrap();
        assert!(s.unreadable_proxies().await.unwrap().is_empty());

        for vault in [crate::vault::Vault::for_tests_without_key(), crate::vault::Vault::for_tests([9u8; 32])] {
            let locked = Store { pool: s.pool.clone(), vault: std::sync::Arc::new(vault) };
            let shown = locked.proxies().await.unwrap().remove(0);
            assert_eq!(shown.password.as_deref(), Some(""), "it reads back blank");
            assert_eq!(locked.unreadable_proxies().await.unwrap(), vec![shown.name.clone()]);
            // What the form sends back: everything as shown, the blank as none.
            locked
                .upsert_proxy(&Proxy { id: id.clone(), name: "de-1 renamed".into(), password: None, rotate_url: Some(String::new()), ..shown })
                .await
                .unwrap();
        }

        let back = s.proxies().await.unwrap().remove(0);
        assert_eq!(back.name, "de-1 renamed", "the rest of the edit was saved");
        assert_eq!(back.password.as_deref(), Some("s3cr3t"));
        assert_eq!(back.rotate_url.as_deref(), Some("https://api.example/rotate?key=k"));

        // With the key at hand, clearing is still clearing.
        s.upsert_proxy(&Proxy { password: None, ..back }).await.unwrap();
        assert_eq!(s.proxies().await.unwrap()[0].password, None);
    }
    /// 分组三列：订阅地址密封落库、列表只给主机名；不带分组字段的保存保持原分组，
    /// 空字符串清除；旧数据（三列为 NULL）读作未分组。
    #[tokio::test]
    async fn proxy_group_and_subscription_survive_edits_and_never_list_the_url() {
        let s = store().await;
        let base = Proxy {
            id: String::new(),
            name: "HK-01".into(),
            kind: "mihomo".into(),
            host: "hk.example".into(),
            port: 443,
            username: None,
            password: Some("{}".into()),
            last_country: None,
            last_ip: None,
            last_timezone: None,
            last_location: None,
            rotate_url: None,
            checker_url: None,
            group: Some(Box::new(ProxyGroup {
                group_id: Some("g-a".into()),
                group_name: Some("订阅 A".into()),
                source_url: Some("https://sub.example/api?token=SECRET".into()),
                source_host: None,
            })),
        };
        let id = s.upsert_proxy(&base).await.unwrap();

        // 磁盘上是密封值，看不到 token。
        let raw: String = sqlx::query_scalar("SELECT source_url FROM proxies WHERE id = ?")
            .bind(&id)
            .fetch_one(&s.pool)
            .await
            .unwrap();
        assert!(!raw.contains("SECRET"), "订阅地址必须密封存放");

        let shown = s.proxies().await.unwrap().remove(0);
        let g = shown.group.as_deref().expect("有分组");
        assert_eq!(g.group_id.as_deref(), Some("g-a"));
        assert_eq!(g.group_name.as_deref(), Some("订阅 A"));
        assert_eq!(g.source_host.as_deref(), Some("sub.example"));
        assert!(g.source_url.is_none());
        let json = serde_json::to_string(&shown).unwrap();
        assert!(!json.contains("SECRET") && !json.contains("source_url"), "列表不返回订阅地址");
        assert_eq!(s.subscription_url("g-a").await.unwrap().as_deref(), Some("https://sub.example/api?token=SECRET"));
        assert_eq!(s.subscription_url("g-missing").await.unwrap(), None);

        // 旧界面保存（不带分组字段）：分组和地址都保持。
        // 走一遍 JSON，和界面发来的一样：旧界面的 JSON 里没有分组字段。
        let old_ui: Proxy = serde_json::from_value(serde_json::json!({
            "id": id, "name": "HK-01 改", "kind": "mihomo", "host": "hk.example", "port": 443,
            "username": null, "password": "{}", "last_country": null, "last_ip": null,
            "last_location": null, "rotate_url": null, "checker_url": null,
        }))
        .unwrap();
        s.upsert_proxy(&old_ui).await.unwrap();
        let kept = s.proxies().await.unwrap().remove(0);
        assert_eq!(kept.name, "HK-01 改");
        let g = kept.group.as_deref().expect("分组保持");
        assert_eq!(g.group_id.as_deref(), Some("g-a"));
        assert_eq!(g.source_host.as_deref(), Some("sub.example"));

        // 改名分组只动显示名。
        let rename: Proxy = serde_json::from_value(serde_json::json!({
            "id": id, "name": "HK-01 改", "kind": "mihomo", "host": "hk.example", "port": 443,
            "username": null, "password": "{}", "last_country": null, "last_ip": null,
            "last_location": null, "rotate_url": null, "checker_url": null, "group_name": "新名字",
        }))
        .unwrap();
        s.upsert_proxy(&rename).await.unwrap();
        let renamed = s.proxies().await.unwrap().remove(0);
        assert_eq!(renamed.group.as_deref().and_then(|g| g.group_name.as_deref()), Some("新名字"));
        assert_eq!(renamed.group.as_deref().and_then(|g| g.group_id.as_deref()), Some("g-a"));

        // 空字符串清除。
        s.upsert_proxy(&Proxy {
            group: Some(Box::new(ProxyGroup {
                group_id: Some(String::new()),
                group_name: Some(String::new()),
                source_url: Some(String::new()),
                source_host: None,
            })),
            ..kept
        })
        .await
        .unwrap();
        let cleared = s.proxies().await.unwrap().remove(0);
        assert!(cleared.group.is_none(), "{:?}", cleared.group);
        assert_eq!(s.subscription_url("g-a").await.unwrap(), None);
    }

    /// The key is gone for good and the list is pasted again: the passwords go
    /// back into the rows the profiles use, duplicates included.
    #[tokio::test]
    async fn pasting_the_list_again_repairs_proxies_that_lost_their_password() {
        let s = store().await;
        let px = |port: u16, user: &str, pw: &str| Proxy {
            id: String::new(),
            name: format!("h:{port}"),
            kind: "http".into(),
            host: "h".into(),
            port,
            username: Some(user.into()),
            password: Some(pw.into()),
            last_country: None,
            last_ip: None,
            last_timezone: None,
            last_location: None,
            rotate_url: None,
            checker_url: None,
            group: None,
        };
        let a = s.upsert_proxy(&px(1, "u", "old")).await.unwrap();
        let twin = s.upsert_proxy(&px(1, "u", "old")).await.unwrap();
        let other = s.upsert_proxy(&px(2, "u", "old")).await.unwrap();
        assert_eq!(s.refill_locked_proxy(&px(1, "u", "new")).await.unwrap(), None, "nothing is broken");

        let s = Store { pool: s.pool.clone(), vault: std::sync::Arc::new(crate::vault::Vault::for_tests([9u8; 32])) };
        assert!(s.proxy_password_locked(&a).await.unwrap());
        assert_eq!(s.refill_locked_proxy(&px(1, "someone else", "new")).await.unwrap(), None);
        assert_eq!(s.refill_locked_proxy(&px(1, "u", "new")).await.unwrap(), Some(a.clone()));
        for id in [&a, &twin] {
            assert!(!s.proxy_password_locked(id).await.unwrap());
            assert_eq!(s.proxy(id).await.unwrap().unwrap().password.as_deref(), Some("new"));
        }
        assert!(s.proxy_password_locked(&other).await.unwrap(), "another proxy is not touched");
    }
}
