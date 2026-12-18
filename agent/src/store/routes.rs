// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

//! R9 双跳线路的本机存储（docs/27b §3.3，记录见 docs/27-r9-record.md §3）。
//!
//! 线路绑定写成 `profiles.proxy_id` 指向一个**线路占位节点**（`id = xbroute-<线路 ID>`、
//! `kind = xbroute`、保留的 `.invalid` 地址）。旧程序把它当作一个不支持的代理：启动时
//! `parse_upstream` 报不支持的协议并拒绝，复制和编辑原样带回同一个 `proxy_id`。
//!
//! 旧程序可能改写的地方由数据库触发器兜住——触发器存在数据库文件里，旧程序的 SQLite
//! 一样执行：占位节点不能改、不能删；线路环境的绑定不能改、不能勾直连授权；被线路
//! 引用的节点不能软删除；节点的协议、地址、登录等变化时配置代次 `config_rev` 自动加一。
//! 新 Agent 需要改这些行时在同一事务里写入 `route_write_unlock`、改完再删除。

use serde::{Deserialize, Serialize};
use sqlx::Row;

use super::{new_id, now, Store};

/// 线路占位节点的协议名。旧程序的 `parse_upstream` 不认识它。
pub const ROUTE_KIND: &str = "xbroute";
/// 线路占位节点 ID 的前缀。
pub const PLACEHOLDER_PREFIX: &str = "xbroute-";
/// 占位节点的地址：保留的 `.invalid` 名称，任何解析器都不会给出地址。
const PLACEHOLDER_HOST: &str = "xiumbrowser-route.invalid";
/// 占位节点的端口（discard），只为满足旧表结构的 NOT NULL。
const PLACEHOLDER_PORT: i64 = 9;

/// 线路对应的占位节点 ID。
pub fn placeholder_id(route_id: &str) -> String {
    format!("{PLACEHOLDER_PREFIX}{route_id}")
}

/// 占位节点 ID 对应的线路 ID；普通节点返回 `None`。
pub fn route_of_placeholder(proxy_id: &str) -> Option<&str> {
    proxy_id.strip_prefix(PLACEHOLDER_PREFIX).filter(|id| !id.is_empty())
}

/// 占位节点的显示名称：旧界面里看到的就是这一行。
fn placeholder_name(route_name: &str) -> String {
    format!("线路：{route_name}（需新版本 / requires a newer XiumBrowser）")
}

/// 触发器拒绝时的消息前缀；新 Agent 据此把 SQLite 错误转成稳定错误码。
pub const GUARD_MARK: &str = "XiumBrowser route";

/// 线路相关的表与触发器。在 `proxies.config_rev` 列加好之后执行。
pub(super) const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS routes (
    id               TEXT PRIMARY KEY,
    -- 首版只有本机线路；团队下发另立项。
    origin           TEXT NOT NULL DEFAULT 'local' CHECK (origin = 'local'),
    name             TEXT NOT NULL,
    -- 启动采用的修订版；NULL 表示还没有通过验证的版本。
    active_revision  INTEGER,
    -- 最新的修订版（可能尚未验证或尚未发布）。
    head_revision    INTEGER NOT NULL,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    deleted_at       TEXT
);

CREATE TABLE IF NOT EXISTS route_revisions (
    route_id       TEXT NOT NULL REFERENCES routes(id),
    revision       INTEGER NOT NULL,
    -- 外键阻止硬删除被引用的节点；软删除由下面的触发器阻止。
    entry_node_id  TEXT NOT NULL REFERENCES proxies(id),
    exit_node_id   TEXT NOT NULL REFERENCES proxies(id),
    -- 最近一次检测时两个节点的配置代次；与当前代次不同即「需要重新验证」。
    entry_rev      INTEGER,
    exit_rev       INTEGER,
    checker_url    TEXT,
    created_at     TEXT NOT NULL,
    checked_at     TEXT,
    check_state    TEXT NOT NULL DEFAULT 'unverified'
                   CHECK (check_state IN ('unverified', 'passed', 'failed', 'incomplete')),
    PRIMARY KEY (route_id, revision),
    CHECK (entry_node_id != exit_node_id)
);

-- 检测历史：每次检测每个阶段一行。只存阶段、代码、耗时与结果，不存地址与凭据。
CREATE TABLE IF NOT EXISTS route_checks (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    route_id      TEXT NOT NULL,
    revision      INTEGER NOT NULL,
    operation_id  TEXT NOT NULL,
    stage         TEXT NOT NULL,
    code          TEXT,
    duration_ms   INTEGER,
    checked_at    TEXT NOT NULL,
    outcome       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS route_checks_by_route ON route_checks(route_id, id);

-- 新 Agent 在自己的事务里写入一行以放行触发器，提交前删除。旧程序不知道这张表。
CREATE TABLE IF NOT EXISTS route_write_unlock (id INTEGER PRIMARY KEY CHECK (id = 1));

-- 占位节点：除检测结果外的任何改动都拒绝。
CREATE TRIGGER IF NOT EXISTS xb_route_placeholder_update
BEFORE UPDATE ON proxies
WHEN (OLD.id LIKE 'xbroute-%' OR OLD.kind = 'xbroute')
 AND NOT EXISTS (SELECT 1 FROM route_write_unlock)
 AND (NEW.id IS NOT OLD.id OR NEW.kind IS NOT OLD.kind OR NEW.host IS NOT OLD.host
      OR NEW.port IS NOT OLD.port OR NEW.username IS NOT OLD.username
      OR NEW.password IS NOT OLD.password OR NEW.name IS NOT OLD.name
      OR NEW.checker_url IS NOT OLD.checker_url OR NEW.rotate_url IS NOT OLD.rotate_url
      OR NEW.deleted_at IS NOT OLD.deleted_at)
BEGIN
    SELECT RAISE(ABORT, 'XiumBrowser route placeholder: this entry stands for a two-hop route and can only be changed by a XiumBrowser version that supports routes');
END;

CREATE TRIGGER IF NOT EXISTS xb_route_placeholder_delete
BEFORE DELETE ON proxies
WHEN (OLD.id LIKE 'xbroute-%' OR OLD.kind = 'xbroute')
 AND NOT EXISTS (SELECT 1 FROM route_write_unlock)
BEGIN
    SELECT RAISE(ABORT, 'XiumBrowser route placeholder: this entry stands for a two-hop route and can only be removed by a XiumBrowser version that supports routes');
END;

-- 线路当前版本或待发布版本引用的节点不能软删除（新旧程序都一样，没有放行）。
CREATE TRIGGER IF NOT EXISTS xb_route_node_delete
BEFORE UPDATE OF deleted_at ON proxies
WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND EXISTS (
    SELECT 1 FROM route_revisions rr JOIN routes r ON r.id = rr.route_id
    WHERE r.deleted_at IS NULL
      AND (rr.revision = r.active_revision OR rr.revision = r.head_revision)
      AND (rr.entry_node_id = OLD.id OR rr.exit_node_id = OLD.id))
BEGIN
    SELECT RAISE(ABORT, 'XiumBrowser route node: this proxy is a hop of a two-hop route; take it out of the route first');
END;

-- 节点配置代次：协议、地址、端口、登录、口令、检测地址任一变化即加一。
CREATE TRIGGER IF NOT EXISTS xb_proxy_config_rev
AFTER UPDATE OF kind, host, port, username, password, checker_url ON proxies
WHEN NEW.kind IS NOT OLD.kind OR NEW.host IS NOT OLD.host OR NEW.port IS NOT OLD.port
  OR NEW.username IS NOT OLD.username OR NEW.password IS NOT OLD.password
  OR NEW.checker_url IS NOT OLD.checker_url
BEGIN
    UPDATE proxies SET config_rev = OLD.config_rev + 1 WHERE id = NEW.id;
END;

-- 线路环境的绑定：不能改到别处、不能从别处改绑进来、不能带直连授权。
CREATE TRIGGER IF NOT EXISTS xb_route_binding_update
BEFORE UPDATE OF proxy_id, allow_no_proxy ON profiles
WHEN NOT EXISTS (SELECT 1 FROM route_write_unlock) AND (
       (OLD.proxy_id LIKE 'xbroute-%' AND NEW.proxy_id IS NOT OLD.proxy_id)
    OR (NEW.proxy_id LIKE 'xbroute-%' AND NEW.proxy_id IS NOT OLD.proxy_id)
    OR (NEW.proxy_id LIKE 'xbroute-%' AND NEW.allow_no_proxy != 0))
BEGIN
    SELECT RAISE(ABORT, 'XiumBrowser route binding: this profile uses a two-hop route; change its network in a XiumBrowser version that supports routes');
END;

-- 新插入（复制、导入）可以带线路占位，但不能同时带直连授权。
CREATE TRIGGER IF NOT EXISTS xb_route_binding_insert
BEFORE INSERT ON profiles
WHEN NEW.proxy_id LIKE 'xbroute-%' AND NEW.allow_no_proxy != 0
BEGIN
    SELECT RAISE(ABORT, 'XiumBrowser route binding: a profile on a two-hop route cannot also be allowed to open without a proxy');
END;
"#;

/// 一条线路。
#[derive(Debug, Clone, Serialize)]
pub struct RouteRow {
    pub id: String,
    pub origin: String,
    pub name: String,
    pub active_revision: Option<i64>,
    pub head_revision: i64,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
}

/// 线路的一个修订版：只存节点引用与策略，凭据由节点持有。
#[derive(Debug, Clone, Serialize)]
pub struct RevisionRow {
    pub route_id: String,
    pub revision: i64,
    pub entry_node_id: String,
    pub exit_node_id: String,
    pub entry_rev: Option<i64>,
    pub exit_rev: Option<i64>,
    pub checker_url: Option<String>,
    pub created_at: String,
    pub checked_at: Option<String>,
    pub check_state: String,
}

/// 线路中一跳所用节点，已解密，供构造网络计划。只在 Agent 内部流转。
pub struct HopNode {
    pub id: String,
    pub kind: String,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<String>,
    pub config_rev: i64,
    /// 节点已被软删除。
    pub deleted: bool,
    /// 口令（若有）此机能否打开。打不开时不构造计划，避免不带口令去连。
    pub readable: bool,
    pub disabled: bool,
}

/// 节点的公开摘要：别名、协议、地址、代次。不含登录与口令。
#[derive(Debug, Clone, Serialize)]
pub struct NodeSummary {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub host: String,
    pub port: u16,
    pub config_rev: i64,
    pub deleted: bool,
}

/// 环境的网络绑定（四态互斥），由 `proxy_id` 与 `allow_no_proxy` 推出。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum NetworkBinding {
    Single { proxy_id: String },
    Route { route_id: String },
    Direct,
    Pending,
}

impl NetworkBinding {
    pub fn of(proxy_id: Option<&str>, allow_no_proxy: bool) -> Self {
        match proxy_id.filter(|id| !id.is_empty()) {
            Some(id) => match route_of_placeholder(id) {
                Some(route) => NetworkBinding::Route { route_id: route.to_string() },
                None => NetworkBinding::Single { proxy_id: id.to_string() },
            },
            None if allow_no_proxy => NetworkBinding::Direct,
            None => NetworkBinding::Pending,
        }
    }
}

/// 一次检测中的一个阶段，写入 `route_checks`。
#[derive(Debug, Clone, Serialize)]
pub struct CheckStage {
    pub stage: &'static str,
    /// `ok` / `failed` / `incomplete` / `not_run`。
    pub status: &'static str,
    pub code: Option<&'static str>,
    pub duration_ms: Option<u64>,
}

/// 检测历史中的一行。
#[derive(Debug, Clone, Serialize)]
pub struct CheckRow {
    pub revision: i64,
    pub operation_id: String,
    pub stage: String,
    pub code: Option<String>,
    pub duration_ms: Option<i64>,
    pub checked_at: String,
    pub outcome: String,
}

/// 由触发器或本模块的校验产生的拒绝，带稳定错误码。
pub fn refused(code: &'static str, message: impl Into<String>) -> anyhow::Error {
    crate::ipc::Coded { code, message: message.into() }.into()
}

/// SQLite 的触发器拒绝转成稳定错误码；其他错误原样返回。
pub fn guard_error(e: sqlx::Error) -> anyhow::Error {
    let text = e.to_string();
    if text.contains("XiumBrowser route placeholder") {
        return refused("err.routePlaceholderLocked", "This entry stands for a two-hop route; change the route instead.");
    }
    if text.contains("XiumBrowser route node") {
        return refused("err.routeNodeInUse", "This proxy is a hop of a two-hop route; take it out of the route first.");
    }
    if text.contains("XiumBrowser route binding") {
        return refused(
            "err.routeBindingLocked",
            "This profile uses a two-hop route; change its network with the network binding instead.",
        );
    }
    e.into()
}

fn route_row(r: &sqlx::sqlite::SqliteRow) -> RouteRow {
    RouteRow {
        id: r.get("id"),
        origin: r.get("origin"),
        name: r.get("name"),
        active_revision: r.get("active_revision"),
        head_revision: r.get("head_revision"),
        created_at: r.get("created_at"),
        updated_at: r.get("updated_at"),
        deleted_at: r.get("deleted_at"),
    }
}

fn revision_row(r: &sqlx::sqlite::SqliteRow) -> RevisionRow {
    RevisionRow {
        route_id: r.get("route_id"),
        revision: r.get("revision"),
        entry_node_id: r.get("entry_node_id"),
        exit_node_id: r.get("exit_node_id"),
        entry_rev: r.get("entry_rev"),
        exit_rev: r.get("exit_rev"),
        checker_url: r.get("checker_url"),
        created_at: r.get("created_at"),
        checked_at: r.get("checked_at"),
        check_state: r.get("check_state"),
    }
}

/// 在事务里放行触发器。调用方在同一事务结束前调用 [`relock`]。
async fn unlock(tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>) -> anyhow::Result<()> {
    sqlx::query("INSERT OR IGNORE INTO route_write_unlock (id) VALUES (1)").execute(&mut **tx).await?;
    Ok(())
}

async fn relock(tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>) -> anyhow::Result<()> {
    sqlx::query("DELETE FROM route_write_unlock").execute(&mut **tx).await?;
    Ok(())
}

impl Store {
    /// 建表与触发器。幂等；放在列迁移之后（触发器引用 `config_rev`）。
    pub(super) async fn migrate_routes(&self) -> anyhow::Result<()> {
        sqlx::raw_sql(SCHEMA).execute(&self.pool).await?;
        // 解锁行只应存在于新 Agent 的未提交事务里；万一残留（不应发生），启动时清掉，
        // 免得触发器对旧程序失效。
        sqlx::query("DELETE FROM route_write_unlock").execute(&self.pool).await?;
        Ok(())
    }

    /// 节点当前的配置代次；不存在时为 `None`。
    pub async fn proxy_config_rev(&self, id: &str) -> anyhow::Result<Option<i64>> {
        Ok(sqlx::query_scalar("SELECT config_rev FROM proxies WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?)
    }

    /// 线路一跳所用的节点（含软删除的，供说明原因），口令已解密。
    pub async fn hop_node(&self, id: &str) -> anyhow::Result<Option<HopNode>> {
        let row = sqlx::query(
            "SELECT id, kind, host, port, username, password, config_rev, deleted_at, disabled_at FROM proxies WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|r| {
            let sealed: Option<String> = r.get("password");
            let readable = sealed.as_deref().map(|v| self.vault.opens(v)).unwrap_or(true);
            HopNode {
                id: r.get("id"),
                kind: r.get("kind"),
                host: r.get("host"),
                port: r.get::<i64, _>("port") as u16,
                username: r.get("username"),
                password: sealed.map(|v| self.vault.open_value(&v)),
                config_rev: r.get("config_rev"),
                deleted: r.get::<Option<String>, _>("deleted_at").is_some(),
                readable,
                disabled: r.get::<Option<String>, _>("disabled_at").is_some(),
            }
        }))
    }

    /// 节点的公开摘要。
    pub async fn node_summary(&self, id: &str) -> anyhow::Result<Option<NodeSummary>> {
        let row = sqlx::query("SELECT id, name, kind, host, port, config_rev, deleted_at FROM proxies WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|r| NodeSummary {
            id: r.get("id"),
            name: r.get("name"),
            kind: r.get("kind"),
            host: r.get("host"),
            port: r.get::<i64, _>("port") as u16,
            config_rev: r.get("config_rev"),
            deleted: r.get::<Option<String>, _>("deleted_at").is_some(),
        }))
    }

    /// 所有未删除的线路（`include_deleted` 时含已删除）。
    pub async fn routes(&self, include_deleted: bool) -> anyhow::Result<Vec<RouteRow>> {
        let rows = sqlx::query(
            "SELECT id, origin, name, active_revision, head_revision, created_at, updated_at, deleted_at
             FROM routes WHERE (?1 OR deleted_at IS NULL) ORDER BY name",
        )
        .bind(include_deleted)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.iter().map(route_row).collect())
    }

    /// 一条线路（含已删除的）。
    pub async fn route(&self, id: &str) -> anyhow::Result<Option<RouteRow>> {
        let row = sqlx::query(
            "SELECT id, origin, name, active_revision, head_revision, created_at, updated_at, deleted_at
             FROM routes WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.as_ref().map(route_row))
    }

    pub async fn route_revision(&self, id: &str, revision: i64) -> anyhow::Result<Option<RevisionRow>> {
        let row = sqlx::query("SELECT * FROM route_revisions WHERE route_id = ? AND revision = ?")
            .bind(id)
            .bind(revision)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.as_ref().map(revision_row))
    }

    /// 新建线路：第 1 个修订版（待验证）与占位节点在同一事务里写入。
    ///
    /// 调用方（`routes::validate_hops`）已核对节点存在、未删除、协议受支持；这里再按
    /// 存储层能看到的约束拒绝：同一节点、占位节点当跳（嵌套）。
    pub async fn create_route(
        &self,
        name: &str,
        entry: &str,
        exit: &str,
        checker_url: Option<&str>,
    ) -> anyhow::Result<RouteRow> {
        check_hop_ids(entry, exit)?;
        let id = new_id();
        let at = now();
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "INSERT INTO routes (id, origin, name, active_revision, head_revision, created_at, updated_at)
             VALUES (?, 'local', ?, NULL, 1, ?, ?)",
        )
        .bind(&id)
        .bind(name)
        .bind(&at)
        .bind(&at)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO route_revisions (route_id, revision, entry_node_id, exit_node_id, checker_url, created_at)
             VALUES (?, 1, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(entry)
        .bind(exit)
        .bind(checker_url)
        .bind(&at)
        .execute(&mut *tx)
        .await?;
        // 占位节点：旧程序看到的「代理」。插入不受触发器限制，但统一走解锁以便以后收紧。
        unlock(&mut tx).await?;
        sqlx::query(
            "INSERT INTO proxies (id, name, kind, host, port, username, password, created_at)
             VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)",
        )
        .bind(placeholder_id(&id))
        .bind(placeholder_name(name))
        .bind(ROUTE_KIND)
        .bind(PLACEHOLDER_HOST)
        .bind(PLACEHOLDER_PORT)
        .bind(&at)
        .execute(&mut *tx)
        .await
        .map_err(guard_error)?;
        relock(&mut tx).await?;
        tx.commit().await?;
        self.route(&id).await?.ok_or_else(|| anyhow::anyhow!("the route vanished after it was written"))
    }

    /// 编辑线路：改名只改名称（与占位节点名称）；节点或检测服务变化时新建修订版，
    /// 状态为待验证，当前启动版本不变，直到新版本通过验证并明确发布。
    pub async fn revise_route(
        &self,
        id: &str,
        name: &str,
        entry: &str,
        exit: &str,
        checker_url: Option<&str>,
    ) -> anyhow::Result<RouteRow> {
        check_hop_ids(entry, exit)?;
        let route = self
            .route(id)
            .await?
            .filter(|r| r.deleted_at.is_none())
            .ok_or_else(|| refused("err.routeMissing", "This route no longer exists."))?;
        let head = self
            .route_revision(id, route.head_revision)
            .await?
            .ok_or_else(|| anyhow::anyhow!("the route has no revision {}", route.head_revision))?;
        let at = now();
        let mut tx = self.pool.begin().await?;
        let changed = head.entry_node_id != entry || head.exit_node_id != exit || head.checker_url.as_deref() != checker_url;
        if changed {
            let next = route.head_revision + 1;
            sqlx::query(
                "INSERT INTO route_revisions (route_id, revision, entry_node_id, exit_node_id, checker_url, created_at)
                 VALUES (?, ?, ?, ?, ?, ?)",
            )
            .bind(id)
            .bind(next)
            .bind(entry)
            .bind(exit)
            .bind(checker_url)
            .bind(&at)
            .execute(&mut *tx)
            .await?;
            sqlx::query("UPDATE routes SET head_revision = ?, name = ?, updated_at = ? WHERE id = ?")
                .bind(next)
                .bind(name)
                .bind(&at)
                .bind(id)
                .execute(&mut *tx)
                .await?;
        } else {
            sqlx::query("UPDATE routes SET name = ?, updated_at = ? WHERE id = ?")
                .bind(name)
                .bind(&at)
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        if name != route.name {
            unlock(&mut tx).await?;
            sqlx::query("UPDATE proxies SET name = ? WHERE id = ?")
                .bind(placeholder_name(name))
                .bind(placeholder_id(id))
                .execute(&mut *tx)
                .await
                .map_err(guard_error)?;
            relock(&mut tx).await?;
        }
        tx.commit().await?;
        self.route(id).await?.ok_or_else(|| anyhow::anyhow!("the route vanished after it was written"))
    }

    /// 绑定到线路的环境数：（未删除的，回收站里的）。
    pub async fn route_binding_counts(&self, id: &str) -> anyhow::Result<(i64, i64)> {
        let row = sqlx::query(
            "SELECT
                coalesce(sum(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END), 0) AS live,
                coalesce(sum(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS trashed
             FROM profiles WHERE proxy_id = ?",
        )
        .bind(placeholder_id(id))
        .fetch_one(&self.pool)
        .await?;
        Ok((row.get("live"), row.get("trashed")))
    }

    /// 删除线路。仍有未删除的环境绑定它时拒绝（先改绑）；回收站里的环境保留绑定，
    /// 恢复后因线路缺失而保持阻断。没有任何环境引用时一并隐藏占位节点。
    pub async fn delete_route(&self, id: &str) -> anyhow::Result<()> {
        let (live, trashed) = self.route_binding_counts(id).await?;
        if live > 0 {
            return Err(refused(
                "err.routeInUse",
                format!("{live} profile(s) use this route; give them another network first."),
            ));
        }
        let at = now();
        let mut tx = self.pool.begin().await?;
        sqlx::query("UPDATE routes SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL")
            .bind(&at)
            .bind(&at)
            .bind(id)
            .execute(&mut *tx)
            .await?;
        if trashed == 0 {
            unlock(&mut tx).await?;
            sqlx::query("UPDATE proxies SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL")
                .bind(&at)
                .bind(placeholder_id(id))
                .execute(&mut *tx)
                .await
                .map_err(guard_error)?;
            relock(&mut tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// 记录一次整线检测：每个阶段一行，并更新被测修订版的检测状态。
    ///
    /// `node_revs` 是检测开始前读到的两个节点配置代次；检测期间节点若被改过，
    /// 这次结果就不能代表当前配置，记为待验证而不是通过。
    pub async fn record_route_check(
        &self,
        id: &str,
        revision: i64,
        operation_id: &str,
        stages: &[CheckStage],
        outcome: &str,
        node_revs: (i64, i64),
    ) -> anyhow::Result<String> {
        let rev = self
            .route_revision(id, revision)
            .await?
            .ok_or_else(|| anyhow::anyhow!("no revision {revision} of this route"))?;
        let at = now();
        let now_revs = (
            self.proxy_config_rev(&rev.entry_node_id).await?.unwrap_or(-1),
            self.proxy_config_rev(&rev.exit_node_id).await?.unwrap_or(-1),
        );
        let state = if outcome == "passed" && now_revs != node_revs { "unverified" } else { outcome };
        let mut tx = self.pool.begin().await?;
        for s in stages {
            sqlx::query(
                "INSERT INTO route_checks (route_id, revision, operation_id, stage, code, duration_ms, checked_at, outcome)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(id)
            .bind(revision)
            .bind(operation_id)
            .bind(s.stage)
            .bind(s.code)
            .bind(s.duration_ms.map(|v| v as i64))
            .bind(&at)
            .bind(s.status)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query(
            "UPDATE route_revisions SET check_state = ?, checked_at = ?, entry_rev = ?, exit_rev = ?
             WHERE route_id = ? AND revision = ?",
        )
        .bind(state)
        .bind(&at)
        .bind(node_revs.0)
        .bind(node_revs.1)
        .bind(id)
        .bind(revision)
        .execute(&mut *tx)
        .await?;
        // 还没有任何可启动版本的线路，第一次通过即成为当前版本（此时不可能有环境绑定它）。
        if state == "passed" {
            sqlx::query("UPDATE routes SET active_revision = ?, updated_at = ? WHERE id = ? AND active_revision IS NULL")
                .bind(revision)
                .bind(&at)
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        // 保留最近 50 次检测（按操作计），更早的删除。
        sqlx::query(
            "DELETE FROM route_checks WHERE route_id = ?1 AND operation_id NOT IN (
                SELECT operation_id FROM route_checks WHERE route_id = ?1
                GROUP BY operation_id ORDER BY max(id) DESC LIMIT 50)",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(state.to_string())
    }

    /// 最近的检测记录，新的在前。
    pub async fn route_checks(&self, id: &str, limit: i64) -> anyhow::Result<Vec<CheckRow>> {
        let rows = sqlx::query(
            "SELECT revision, operation_id, stage, code, duration_ms, checked_at, outcome
             FROM route_checks WHERE route_id = ? ORDER BY id DESC LIMIT ?",
        )
        .bind(id)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .iter()
            .map(|r| CheckRow {
                revision: r.get("revision"),
                operation_id: r.get("operation_id"),
                stage: r.get("stage"),
                code: r.get("code"),
                duration_ms: r.get("duration_ms"),
                checked_at: r.get("checked_at"),
                outcome: r.get("outcome"),
            })
            .collect())
    }

    /// 把某个修订版设为启动版本。调用方已确认它通过验证且节点代次仍吻合。
    pub async fn set_active_revision(&self, id: &str, revision: i64) -> anyhow::Result<()> {
        sqlx::query("UPDATE routes SET active_revision = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL")
            .bind(revision)
            .bind(now())
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// 环境当前的网络绑定（未删除的环境）。读的是原始列，占位节点即使被隐藏也能认出线路。
    pub async fn profile_binding(&self, profile_id: &str) -> anyhow::Result<Option<NetworkBinding>> {
        let row = sqlx::query("SELECT proxy_id, allow_no_proxy FROM profiles WHERE id = ? AND deleted_at IS NULL")
            .bind(profile_id)
            .fetch_optional(&self.pool)
            .await?;
        Ok(row.map(|r| {
            let proxy: Option<String> = r.get("proxy_id");
            NetworkBinding::of(proxy.as_deref(), r.get::<bool, _>("allow_no_proxy"))
        }))
    }

    /// 改写环境的网络绑定：四态之一，在一个放行触发器的事务里完成。
    ///
    /// 调用方（`routes::bind`）已按实验开关、线路验证状态与节点有效性核对过；这里只
    /// 负责原子写入，并再核对一次引用对象存在。
    pub async fn bind_profile(&self, profile_id: &str, binding: &NetworkBinding) -> anyhow::Result<()> {
        let (proxy_id, allow) = match binding {
            NetworkBinding::Single { proxy_id } => {
                if route_of_placeholder(proxy_id).is_some() {
                    return Err(refused("err.routeBindingInvalid", "A route is bound as a route, not as a proxy."));
                }
                (Some(proxy_id.clone()), false)
            }
            NetworkBinding::Route { route_id } => (Some(placeholder_id(route_id)), false),
            NetworkBinding::Direct => (None, true),
            NetworkBinding::Pending => (None, false),
        };
        let mut tx = self.pool.begin().await?;
        if let Some(pid) = &proxy_id {
            let live: Option<i64> = sqlx::query_scalar("SELECT 1 FROM proxies WHERE id = ? AND deleted_at IS NULL")
                .bind(pid)
                .fetch_optional(&mut *tx)
                .await?;
            if live.is_none() {
                return Err(refused("err.routeNodeMissing", "The proxy or route to bind no longer exists."));
            }
        }
        unlock(&mut tx).await?;
        let n = sqlx::query("UPDATE profiles SET proxy_id = ?, allow_no_proxy = ? WHERE id = ? AND deleted_at IS NULL")
            .bind(&proxy_id)
            .bind(allow)
            .bind(profile_id)
            .execute(&mut *tx)
            .await
            .map_err(guard_error)?
            .rows_affected();
        relock(&mut tx).await?;
        if n == 0 {
            return Err(refused("err.noSuchProfile", "No such profile."));
        }
        tx.commit().await?;
        Ok(())
    }
}

/// 存储层能判断的跳约束：两跳不同、都不是线路占位（不嵌套）。
fn check_hop_ids(entry: &str, exit: &str) -> anyhow::Result<()> {
    if entry.trim().is_empty() || exit.trim().is_empty() {
        return Err(refused("err.routeNodeMissing", "A route needs an entry and an exit."));
    }
    if entry == exit {
        return Err(refused("err.routeSameNode", "The entry and the exit must be two different proxies."));
    }
    if route_of_placeholder(entry).is_some() || route_of_placeholder(exit).is_some() {
        return Err(refused("err.routeNested", "A route cannot contain another route."));
    }
    Ok(())
}

/// 存储层：占位节点、触发器、配置代次、修订版与绑定（docs/27b N07、N08、N11–N13）。
///
/// 「旧程序」的写法用原始 SQL 复现：与 `f8daee0` 的 `store.rs` 发出的语句相同。
#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{Profile, Proxy};

    async fn store(tag: &str) -> (crate::tmp::TempDir, Store) {
        let dir = crate::tmp::TempDir::new(tag);
        let store = Store::open_for_tests(&dir.join("t.db")).await.unwrap();
        (dir, store)
    }

    async fn node(s: &Store, name: &str, host: &str, password: &str) -> String {
        s.upsert_proxy(&Proxy {
            id: String::new(),
            name: name.into(),
            kind: "https".into(),
            host: host.into(),
            port: 443,
            username: Some("u".into()),
            password: Some(password.into()),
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

    async fn profile(s: &Store, name: &str, proxy_id: Option<&str>) -> String {
        s.upsert_profile(&Profile {
            id: String::new(),
            project_id: None,
            project_name: None,
            allow_no_proxy: false,
            name: name.into(),
            notes: String::new(),
            status: String::new(),
            tags: vec![],
            blocklists: Vec::new(),
            inline_lists: Vec::new(),
            persona_id: "x".into(),
            fp_seed: 1,
            proxy: None,
            proxy_id: proxy_id.map(str::to_string),
            timezone: None,
            languages: None,
            overrides: Default::default(),
            start_urls: vec![],
            last_opened_at: None,
        })
        .await
        .unwrap()
    }

    fn code(e: &anyhow::Error) -> Option<&'static str> {
        e.downcast_ref::<crate::ipc::Coded>().map(|c| c.code)
    }

    async fn raw(s: &Store, sql: &str) -> Result<u64, String> {
        sqlx::query(sql).execute(&s.pool).await.map(|r| r.rows_affected()).map_err(|e| e.to_string())
    }

    /// 旧程序能发出的每一种改写都被触发器拒绝；原样保存与复制照常可用。
    #[tokio::test]
    async fn an_older_program_cannot_rewrite_a_route_binding_or_its_placeholder() {
        let (_d, s) = store("r9-triggers").await;
        let a = node(&s, "gw", "gw.example.test", "XB-R9-A").await;
        let b = node(&s, "lab", "lab.example.test", "XB-R9-B").await;
        let other = node(&s, "other", "other.example.test", "XB-R9-C").await;
        let route = s.create_route("office", &a, &b, None).await.unwrap();
        let ph = placeholder_id(&route.id);
        let p = profile(&s, "acct", None).await;
        s.bind_profile(&p, &NetworkBinding::Route { route_id: route.id.clone() }).await.unwrap();

        // 旧程序看到的是一个不支持的代理。
        let seen = s.profile(&p).await.unwrap().unwrap();
        let px = seen.proxy.expect("the placeholder is joined like any proxy");
        assert_eq!(px.kind, ROUTE_KIND);
        assert!(crate::parse_upstream(&px.url()).is_err(), "an old launch must refuse it");
        assert_eq!(seen.proxy_id.as_deref(), Some(ph.as_str()));

        // 占位节点：改协议、改地址、删除标记、硬删除都拒绝。
        for sql in [
            format!("UPDATE proxies SET kind = 'http' WHERE id = '{ph}'"),
            format!("UPDATE proxies SET host = 'gw.example.test', port = 443 WHERE id = '{ph}'"),
            format!("UPDATE proxies SET deleted_at = '2026-12-17T00:00:00Z' WHERE id = '{ph}'"),
            format!("DELETE FROM proxies WHERE id = '{ph}'"),
        ] {
            let err = raw(&s, &sql).await.unwrap_err();
            assert!(err.contains(GUARD_MARK), "{sql}: {err}");
        }
        // 旧程序原样保存占位节点（upsert 带回同样的值）不受影响；检测结果可写。
        raw(&s, &format!("UPDATE proxies SET name = name, deleted_at = NULL WHERE id = '{ph}'")).await.unwrap();
        raw(&s, &format!("UPDATE proxies SET last_ip = '203.0.113.9' WHERE id = '{ph}'")).await.unwrap();

        // 环境：改到别的节点、清空、勾直连授权都拒绝；原样保存可以。
        for sql in [
            format!("UPDATE profiles SET proxy_id = '{other}' WHERE id = '{p}'"),
            format!("UPDATE profiles SET proxy_id = NULL, allow_no_proxy = 1 WHERE id = '{p}'"),
            format!("UPDATE profiles SET allow_no_proxy = 1 WHERE id = '{p}'"),
        ] {
            let err = raw(&s, &sql).await.unwrap_err();
            assert!(err.contains(GUARD_MARK), "{sql}: {err}");
        }
        let mut same = s.profile(&p).await.unwrap().unwrap();
        same.notes = "edited by an old dialog".into();
        s.upsert_profile(&same).await.unwrap();
        assert_eq!(s.profile_binding(&p).await.unwrap(), Some(NetworkBinding::Route { route_id: route.id.clone() }));
        // 新 Agent 的普通保存入口改绑：稳定错误码。
        same.proxy_id = Some(other.clone());
        let err = s.upsert_profile(&same).await.unwrap_err();
        assert_eq!(code(&err), Some("err.routeBindingLocked"));

        // 别的环境改绑进线路：拒绝（只能经绑定接口，带验证）。
        let q = profile(&s, "plain", Some(&other)).await;
        let err = raw(&s, &format!("UPDATE profiles SET proxy_id = '{ph}' WHERE id = '{q}'")).await.unwrap_err();
        assert!(err.contains(GUARD_MARK), "{err}");

        // 复制（新插入）保留绑定；带直连授权的插入拒绝。
        let mut copy = s.profile(&p).await.unwrap().unwrap();
        copy.id = String::new();
        copy.fp_seed = 0;
        let c = s.upsert_profile(&copy).await.unwrap();
        assert_eq!(s.profile_binding(&c).await.unwrap(), Some(NetworkBinding::Route { route_id: route.id.clone() }));
        copy.allow_no_proxy = true;
        assert!(s.upsert_profile(&copy).await.is_err());

        // 新 Agent 的普通保存入口不能改占位，也不能新建像占位的节点。
        let mut fake = s.proxy(&ph).await.unwrap().unwrap();
        fake.kind = "https".into();
        assert_eq!(code(&s.upsert_proxy(&fake).await.unwrap_err()), Some("err.routePlaceholderLocked"));
        assert_eq!(code(&s.delete_proxy(&ph).await.unwrap_err()), Some("err.routePlaceholderLocked"));
        // 解锁行不会残留。
        let n: i64 = sqlx::query_scalar("SELECT count(*) FROM route_write_unlock").fetch_one(&s.pool).await.unwrap();
        assert_eq!(n, 0);
    }

    /// 被线路引用的节点不能软删除（新旧程序同样）、不能硬删除（外键）。
    #[tokio::test]
    async fn a_proxy_in_a_route_cannot_be_deleted_from_under_it() {
        let (_d, s) = store("r9-node-delete").await;
        let a = node(&s, "gw", "gw.example.test", "XB-R9-A").await;
        let b = node(&s, "lab", "lab.example.test", "XB-R9-B").await;
        s.create_route("office", &a, &b, None).await.unwrap();
        assert_eq!(code(&s.delete_proxy(&a).await.unwrap_err()), Some("err.routeNodeInUse"));
        let err = raw(&s, &format!("UPDATE proxies SET deleted_at = 'x' WHERE id = '{b}'")).await.unwrap_err();
        assert!(err.contains(GUARD_MARK), "{err}");
        assert!(raw(&s, &format!("DELETE FROM proxies WHERE id = '{b}'")).await.is_err(), "the foreign key let it go");
        // 不在任何线路里的节点照常删除。
        let c = node(&s, "spare", "spare.example.test", "XB-R9-C").await;
        s.delete_proxy(&c).await.unwrap();
    }

    /// 配置代次：旧程序改地址（原始 SQL）同样加一；新程序原样保存口令不加一。
    #[tokio::test]
    async fn a_proxy_s_config_revision_moves_with_its_address_and_login_only() {
        let (_d, s) = store("r9-config-rev").await;
        let a = node(&s, "gw", "gw.example.test", "XB-R9-A").await;
        assert_eq!(s.proxy_config_rev(&a).await.unwrap(), Some(1));

        // 新程序原样保存（含口令）：不变。
        let same = s.proxy(&a).await.unwrap().unwrap();
        s.upsert_proxy(&same).await.unwrap();
        assert_eq!(s.proxy_config_rev(&a).await.unwrap(), Some(1));
        // 只改名称：不变。
        let mut renamed = same.clone();
        renamed.name = "gateway".into();
        s.upsert_proxy(&renamed).await.unwrap();
        assert_eq!(s.proxy_config_rev(&a).await.unwrap(), Some(1));
        // 改口令：加一。
        let mut pw = renamed.clone();
        pw.password = Some("XB-R9-A2".into());
        s.upsert_proxy(&pw).await.unwrap();
        assert_eq!(s.proxy_config_rev(&a).await.unwrap(), Some(2));
        // 旧程序改地址：触发器加一。
        raw(&s, &format!("UPDATE proxies SET host = 'gw2.example.test' WHERE id = '{a}'")).await.unwrap();
        assert_eq!(s.proxy_config_rev(&a).await.unwrap(), Some(3));
        // 检测结果不算配置。
        s.record_exit(&a, Some("203.0.113.1"), Some("DE"), None, None).await.unwrap();
        assert_eq!(s.proxy_config_rev(&a).await.unwrap(), Some(3));
    }

    /// 修订版：只改名不出新版本；换节点出新版本，启动版本不变；
    /// 同节点、嵌套在存储层同样拒绝。
    #[tokio::test]
    async fn editing_a_route_makes_a_new_revision_only_when_its_hops_change() {
        let (_d, s) = store("r9-revisions").await;
        let a = node(&s, "gw", "gw.example.test", "XB-R9-A").await;
        let b = node(&s, "lab", "lab.example.test", "XB-R9-B").await;
        let c = node(&s, "lab2", "lab2.example.test", "XB-R9-C").await;
        let r = s.create_route("office", &a, &b, None).await.unwrap();
        assert_eq!((r.head_revision, r.active_revision), (1, None));

        let r = s.revise_route(&r.id, "office / lab", &a, &b, None).await.unwrap();
        assert_eq!(r.head_revision, 1);
        assert_eq!(s.proxy(&placeholder_id(&r.id)).await.unwrap().unwrap().name, placeholder_name("office / lab"));

        // 检测通过后成为启动版本。
        let revs = (1, 1);
        let state = s.record_route_check(&r.id, 1, "op1", &[], "passed", revs).await.unwrap();
        assert_eq!(state, "passed");
        assert_eq!(s.route(&r.id).await.unwrap().unwrap().active_revision, Some(1));

        let r = s.revise_route(&r.id, "office / lab", &a, &c, None).await.unwrap();
        assert_eq!((r.head_revision, r.active_revision), (2, Some(1)), "the version in use moved by itself");
        assert_eq!(s.route_revision(&r.id, 2).await.unwrap().unwrap().check_state, "unverified");

        // 检测期间节点被改：通过也不算数。
        let mut moved = s.proxy(&c).await.unwrap().unwrap();
        moved.host = "lab3.example.test".into();
        s.upsert_proxy(&moved).await.unwrap();
        let state = s.record_route_check(&r.id, 2, "op2", &[], "passed", (1, 1)).await.unwrap();
        assert_eq!(state, "unverified");

        assert_eq!(code(&s.create_route("x", &a, &a, None).await.unwrap_err()), Some("err.routeSameNode"));
        let ph = placeholder_id(&r.id);
        assert_eq!(code(&s.create_route("x", &a, &ph, None).await.unwrap_err()), Some("err.routeNested"));
    }

    /// 删除线路：仍有环境绑定时拒绝；只剩回收站里的环境时允许，占位保留，
    /// 恢复后绑定仍指向线路（线路已删，启动保持阻断）。
    #[tokio::test]
    async fn a_route_in_use_is_not_deleted_and_a_restored_profile_stays_blocked() {
        let (_d, s) = store("r9-delete").await;
        let a = node(&s, "gw", "gw.example.test", "XB-R9-A").await;
        let b = node(&s, "lab", "lab.example.test", "XB-R9-B").await;
        let r = s.create_route("office", &a, &b, None).await.unwrap();
        let p = profile(&s, "acct", None).await;
        s.bind_profile(&p, &NetworkBinding::Route { route_id: r.id.clone() }).await.unwrap();
        assert_eq!(code(&s.delete_route(&r.id).await.unwrap_err()), Some("err.routeInUse"));

        s.delete_profile(&p).await.unwrap();
        s.delete_route(&r.id).await.unwrap();
        assert!(s.route(&r.id).await.unwrap().unwrap().deleted_at.is_some());
        assert!(s.proxy(&placeholder_id(&r.id)).await.unwrap().is_some(), "the placeholder went while a profile in the trash holds it");
        // 线路删除后，节点可以删除。
        s.delete_proxy(&a).await.unwrap();

        s.restore_profile(&p).await.unwrap();
        assert_eq!(s.profile_binding(&p).await.unwrap(), Some(NetworkBinding::Route { route_id: r.id.clone() }));
    }

    /// 绑定四态互斥；改回单节点 / 直连 / 待配置都经同一个事务。
    #[tokio::test]
    async fn a_binding_is_exactly_one_of_four() {
        let (_d, s) = store("r9-bind").await;
        let a = node(&s, "gw", "gw.example.test", "XB-R9-A").await;
        let b = node(&s, "lab", "lab.example.test", "XB-R9-B").await;
        let r = s.create_route("office", &a, &b, None).await.unwrap();
        let p = profile(&s, "acct", None).await;
        for binding in [
            NetworkBinding::Route { route_id: r.id.clone() },
            NetworkBinding::Single { proxy_id: a.clone() },
            NetworkBinding::Direct,
            NetworkBinding::Route { route_id: r.id.clone() },
            NetworkBinding::Pending,
        ] {
            s.bind_profile(&p, &binding).await.unwrap();
            assert_eq!(s.profile_binding(&p).await.unwrap(), Some(binding.clone()));
            let row = s.profile(&p).await.unwrap().unwrap();
            if matches!(binding, NetworkBinding::Route { .. }) {
                assert!(!row.allow_no_proxy, "a route binding carried the permission to go direct");
            }
        }
        let err = s.bind_profile(&p, &NetworkBinding::Single { proxy_id: placeholder_id(&r.id) }).await.unwrap_err();
        assert_eq!(code(&err), Some("err.routeBindingInvalid"));
        let err = s.bind_profile(&p, &NetworkBinding::Route { route_id: "nope".into() }).await.unwrap_err();
        assert_eq!(code(&err), Some("err.routeNodeMissing"));
    }
}
