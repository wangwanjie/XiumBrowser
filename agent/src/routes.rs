// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

//! R9 双跳线路：能力清单、实验开关、网络计划与整线检测（docs/27b §3，记录见
//! docs/27-r9-record.md）。
//!
//! 启动、整线检测、诊断与出口查询都从 [`plan`] 拿同一份经过校验的网络计划，
//! 校验规则只在这里写一遍：
//!
//! - 实验开关打开（[`enabled`]）；
//! - 线路存在、未删除，来源为本机；
//! - 修订版的两个节点存在、未删除、不是线路占位、彼此不同，口令此机能打开；
//! - 两个节点的协议组合在 [`CAPABILITIES`] 里；
//! - 启动时还要求修订版检测通过，且两个节点的配置代次与通过时一致。
//!
//! 任何一条不满足都返回带稳定错误码的拒绝，不改用其中一跳，也不直连。

use std::sync::Arc;

use serde::Serialize;
use serde_json::json;

use crate::relay::{Credentials, ExitProtocol, RelayError, RouteFault, RouteHop, RoutePlan, RouteStage, Upstream};
use crate::store::routes::{CheckStage, HopNode, NetworkBinding, RevisionRow, RouteRow, ROUTE_KIND};
use crate::store::Store;

/// 显式环境变量优先，保留部署时强制关闭的能力。
pub const EXPERIMENT_ENV: &str = "XIUMBROWSER_EXPERIMENT_ROUTES";

fn preference() -> std::path::PathBuf {
    crate::paths::data_dir().join("routes.enabled")
}

pub fn enabled() -> bool {
    match std::env::var_os(EXPERIMENT_ENV) {
        Some(value) => value.to_string_lossy().trim() == "1",
        None => preference().is_file(),
    }
}

/// 只保存开关状态；已发布版本、环境绑定和运行中的连接由各自的生命周期管理。
pub fn set_enabled(on: bool) -> anyhow::Result<()> {
    if std::env::var_os(EXPERIMENT_ENV).is_some() {
        return Err(refused("err.routeInvalid", "An environment variable controls routes."));
    }
    if on {
        if let Err(err) = std::fs::File::create_new(preference()) {
            if err.kind() != std::io::ErrorKind::AlreadyExists || !preference().is_file() {
                return Err(err.into());
            }
        }
    } else if let Err(err) = std::fs::remove_file(preference()) {
        if err.kind() != std::io::ErrorKind::NotFound {
            return Err(err.into());
        }
    }
    Ok(())
}

pub const CAPABILITIES: &[(&str, &str)] = &[("https", "https"), ("mihomo", "http"), ("mihomo", "socks5")];

/// 能力清单，供 `routes.capabilities` 返回；新壳据此决定展示哪些入口。
pub fn capabilities() -> serde_json::Value {
    json!({
        "version": 1,
        "experiment": enabled(),
        "experiment_env": EXPERIMENT_ENV,
        "can_toggle": std::env::var_os(EXPERIMENT_ENV).is_none(),
        "hops": 2,
        "origins": ["local"],
        "combinations": CAPABILITIES.iter().map(|(e, x)| json!({ "entry": e, "exit": x })).collect::<Vec<_>>(),
        "certificate_policy": "system_roots",
        "stages": RouteStage::ALL.iter().map(|s| s.code()).chain(["verify"]).collect::<Vec<_>>(),
        "fallback": "none",
    })
}

fn refused(code: &'static str, message: impl Into<String>) -> anyhow::Error {
    crate::store::routes::refused(code, message)
}

/// 实验开关关闭时的统一拒绝。
pub fn require_enabled() -> anyhow::Result<()> {
    if enabled() {
        return Ok(());
    }
    Err(refused(
        "err.routeExperimentOff",
        "Two-hop routes are an experiment that is switched off on this machine. Existing route \
         bindings stay as they are; profiles on a route do not open until it is switched on.",
    ))
}

/// 协议组合是否受支持。
fn supported(entry_kind: &str, exit_kind: &str) -> bool {
    CAPABILITIES.iter().any(|(e, x)| *e == entry_kind && *x == exit_kind)
}

/// 核对一跳所用节点：存在、未删除、不是线路占位、口令能打开。
fn usable_hop(node: Option<HopNode>, which: &str) -> anyhow::Result<HopNode> {
    let node = node.ok_or_else(|| refused("err.routeNodeMissing", format!("The {which} proxy of this route no longer exists.")))?;
    if node.deleted {
        return Err(refused("err.routeNodeMissing", format!("The {which} proxy of this route was deleted.")));
    }
    if node.disabled {
        return Err(refused("err.proxyDisabled", "A proxy in this route is disabled."));
    }
    if node.kind == ROUTE_KIND {
        return Err(refused("err.routeNested", "A route cannot contain another route."));
    }
    if !node.readable {
        return Err(refused(
            "err.routeCredentials",
            format!("The {which} proxy's password cannot be opened on this machine right now."),
        ));
    }
    Ok(node)
}

fn proxy_hop(node: &HopNode) -> RouteHop {
    RouteHop {
        host: node.host.clone(),
        port: node.port,
        auth: match (&node.username, &node.password) {
            (Some(u), Some(p)) => Some(Credentials { username: u.clone(), password: p.clone() }),
            _ => None,
        },
    }
}

/// 新建或编辑线路时校验两个节点：存在、未删除、彼此不同、协议组合受支持、不嵌套。
pub async fn validate_hops(store: &Store, entry: &str, exit: &str) -> anyhow::Result<()> {
    if entry == exit {
        return Err(refused("err.routeSameNode", "The entry and the exit must be two different proxies."));
    }
    let e = usable_hop(store.hop_node(entry).await?, "entry")?;
    let x = usable_hop(store.hop_node(exit).await?, "exit")?;
    build_route(&e, &x)?;
    Ok(())
}

/// 保存与启动共用校验；从密钥槽读取完整的 Mihomo 节点，配置内容始终留在 Agent 内。
fn build_route(entry: &HopNode, exit: &HopNode) -> anyhow::Result<RoutePlan> {
    if !supported(&entry.kind, &exit.kind) {
        return Err(refused("err.routeUnsupported", "Unsupported route protocol combination."));
    }
    if entry.host.eq_ignore_ascii_case(&exit.host) && entry.port == exit.port {
        return Err(refused("err.routeSameNode", "The entry and the exit point at the same address."));
    }
    if entry.kind == "https" {
        return RoutePlan::https_pair(proxy_hop(entry), proxy_hop(exit))
            .map_err(|why| refused("err.routeSameNode", why));
    }
    let invalid = || refused("err.routeInvalid", "Invalid Mihomo entry or exit settings.");
    let value = serde_json::from_str(entry.password.as_deref().ok_or_else(invalid)?).map_err(|_| invalid())?;
    let node = crate::mihomo::Node::from_value(value).map_err(|_| invalid())?;
    if !node.server().eq_ignore_ascii_case(&entry.host) || node.port() != entry.port {
        return Err(invalid());
    }
    let protocol = match exit.kind.as_str() {
        "http" => ExitProtocol::Http,
        "socks5" => ExitProtocol::Socks5,
        _ => return Err(invalid()),
    };
    if exit.host.is_empty() || exit.host.len() > 255 || exit.port == 0 {
        return Err(invalid());
    }
    if matches!(protocol, ExitProtocol::Socks5)
        && [exit.username.as_ref(), exit.password.as_ref()].into_iter().flatten().any(|s| s.len() > 255)
    {
        return Err(invalid());
    }
    Ok(RoutePlan::Mihomo {
        entry: crate::mihomo::Shared::for_node(node),
        exit: proxy_hop(exit),
        protocol,
    })
}

/// 运行快照：会话实际采用的线路版本与节点配置代次（docs/27b §3.3 `RunSnapshot`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RunSnapshot {
    pub route_id: String,
    pub revision: i64,
    pub entry_node_id: String,
    pub exit_node_id: String,
    pub entry_rev: i64,
    pub exit_rev: i64,
}

/// 构造计划的用途：启动要求修订版已验证且代次吻合；检测针对指定修订版，不要求已验证。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    Launch,
    Check(i64),
}

/// 一份经过校验的网络计划，以及它对应的运行快照与检测服务地址。
pub struct Plan {
    pub upstream: Upstream,
    pub snapshot: RunSnapshot,
    pub checker_url: Option<String>,
}

/// 读取线路（未删除）。
async fn live_route(store: &Store, route_id: &str) -> anyhow::Result<RouteRow> {
    store
        .route(route_id)
        .await?
        .filter(|r| r.deleted_at.is_none())
        .ok_or_else(|| refused("err.routeMissing", "The route this profile is bound to no longer exists."))
}

/// 修订版是否仍可启动：检测通过，且两个节点的配置代次与通过时一致。
pub async fn revision_state(store: &Store, rev: &RevisionRow) -> anyhow::Result<&'static str> {
    let entry = store.proxy_config_rev(&rev.entry_node_id).await?;
    let exit = store.proxy_config_rev(&rev.exit_node_id).await?;
    Ok(state_with_revs(rev, entry, exit))
}

fn state_with_revs(rev: &RevisionRow, entry: Option<i64>, exit: Option<i64>) -> &'static str {
    let fresh = rev.entry_rev.is_some() && rev.entry_rev == entry && rev.exit_rev.is_some() && rev.exit_rev == exit;
    match rev.check_state.as_str() {
        "passed" if fresh => "passed",
        // 通过过，但节点后来改了：需要重新验证。
        "passed" => "stale",
        "failed" => "failed",
        "incomplete" => "incomplete",
        _ => "unverified",
    }
}

/// 为线路构造网络计划。启动、整线检测、诊断与出口查询都走这里。
pub async fn plan(store: &Store, route_id: &str, purpose: Purpose) -> anyhow::Result<Plan> {
    require_enabled()?;
    let route = live_route(store, route_id).await?;
    if route.origin != "local" {
        return Err(refused("err.routeOrigin", "Only routes saved on this machine can be used."));
    }
    let revision = match purpose {
        Purpose::Launch => route.active_revision.ok_or_else(|| {
            refused(
                "err.routeUnverified",
                "This route has no verified version yet. Check the whole route before opening profiles on it.",
            )
        })?,
        Purpose::Check(r) => r,
    };
    let rev = store
        .route_revision(route_id, revision)
        .await?
        .ok_or_else(|| refused("err.routeMissing", format!("This route has no version {revision}.")))?;
    let entry = usable_hop(store.hop_node(&rev.entry_node_id).await?, "entry")?;
    let exit = usable_hop(store.hop_node(&rev.exit_node_id).await?, "exit")?;
    if purpose == Purpose::Launch {
        // 核对实际用于连接的配置，避免校验后再读一次节点时混入新凭据。
        match state_with_revs(&rev, Some(entry.config_rev), Some(exit.config_rev)) {
            "passed" => {}
            "stale" => {
                return Err(refused(
                    "err.routeStale",
                    "A proxy in this route changed since the route was last verified. Check the whole route again.",
                ));
            }
            _ => {
                return Err(refused(
                    "err.routeUnverified",
                    "The version of this route in use has not passed its check. Check the whole route again.",
                ));
            }
        }
    }
    let plan = build_route(&entry, &exit)?;
    Ok(Plan {
        upstream: Upstream::Route(Arc::new(plan)),
        snapshot: RunSnapshot {
            route_id: route_id.to_string(),
            revision,
            entry_node_id: entry.id.clone(),
            exit_node_id: exit.id.clone(),
            entry_rev: entry.config_rev,
            exit_rev: exit.config_rev,
        },
        checker_url: rev.checker_url.clone(),
    })
}

/// 阶段失败对应的（错误码、结果）。结果为 `failed`（可归因到节点）或 `incomplete`
/// （节点都通过了，但无法确认最终验证）。
fn stage_code(stage: RouteStage, fault: RouteFault) -> (&'static str, &'static str) {
    use RouteFault::*;
    use RouteStage::*;
    match (stage, fault) {
        (_, Timeout) if matches!(stage, EntryConnect | EntryTls | EntryTunnel) => ("entryTimeout", "failed"),
        (EntryConnect, _) => ("entryUnreachable", "failed"),
        (EntryTls, Certificate) => ("entryCertificate", "failed"),
        (EntryTls, WrongProtocol) => ("entryProtocol", "failed"),
        (EntryTls, _) => ("entryTls", "failed"),
        (EntryTunnel, AuthRejected) => ("entryAuth", "failed"),
        (EntryTunnel, Refused) => ("entryRefusedExit", "failed"),
        (EntryTunnel, WrongProtocol) => ("entryProtocol", "failed"),
        (EntryTunnel, _) => ("entryTunnel", "failed"),
        (ExitTls, Certificate) => ("exitCertificate", "failed"),
        (ExitTls, WrongProtocol) => ("exitProtocol", "failed"),
        (ExitTls, Timeout) => ("exitTimeout", "failed"),
        (ExitTls, _) => ("exitTls", "failed"),
        (ExitTunnel, AuthRejected) => ("exitAuth", "failed"),
        (ExitTunnel, Timeout) => ("exitTimeout", "failed"),
        (ExitTunnel, WrongProtocol) => ("exitProtocol", "failed"),
        // 出口拒绝连到检测服务：分不清是出口还是检测服务的问题，记为验证未完成。
        (ExitTunnel, Refused) => ("checkerUnreachable", "incomplete"),
        (ExitTunnel, _) => ("exitTunnel", "failed"),
    }
}

/// 整线检测的结果。只含阶段、代码、耗时、出口事实与时间，不含地址与凭据。
#[derive(Debug, Serialize)]
pub struct CheckReport {
    pub route_id: String,
    pub revision: i64,
    pub operation_id: String,
    /// `passed` / `failed` / `incomplete`。
    pub outcome: &'static str,
    /// 写入修订版的检测状态（检测期间节点被改过时为 `unverified`）。
    pub state: String,
    /// 第一个失败的阶段与代码；全部通过时为空。
    pub failed_stage: Option<&'static str>,
    pub code: Option<&'static str>,
    pub stages: Vec<CheckStage>,
    /// 端到端耗时（毫秒）；阶段耗时在 `stages` 里，分段测得。
    pub total_ms: u64,
    pub exit: Option<serde_json::Value>,
    pub checked_at: String,
}

/// 检测服务的 主机、端口。
fn checker_target(endpoint: &str) -> Option<(String, u16)> {
    let url = reqwest::Url::parse(endpoint).ok()?;
    Some((url.host_str()?.to_string(), url.port_or_known_default()?))
}

/// 对线路的某个修订版做一次整线检测，并写入检测记录。
///
/// 先逐阶段建立一次到检测服务的连接（得到阶段耗时与归因），全部通过后再经同一份
/// 计划请求检测服务读出口地址（`verify`）。任何阶段失败，后续阶段标记「未执行」。
pub async fn check(store: &Store, route_id: &str, revision: Option<i64>, checker_override: Option<&str>) -> anyhow::Result<CheckReport> {
    require_enabled()?;
    let route = live_route(store, route_id).await?;
    let revision = revision.unwrap_or(route.head_revision);
    let plan = plan(store, route_id, Purpose::Check(revision)).await?;
    let node_revs = (plan.snapshot.entry_rev, plan.snapshot.exit_rev);
    let checker_url = checker_override.map(str::to_string).or_else(|| plan.checker_url.clone());
    let checker = crate::geoip::checker(checker_url.as_deref());
    let operation_id = uuid::Uuid::now_v7().to_string();
    let started = std::time::Instant::now();

    let mut stages: Vec<CheckStage> = Vec::new();
    let mut outcome = "passed";
    let mut failed: Option<(&'static str, &'static str)> = None;
    let mut exit_facts = None;

    let Upstream::Route(route_plan) = &plan.upstream else {
        anyhow::bail!("the plan is not a route");
    };
    match checker_target(&checker.endpoint) {
        None => {
            outcome = "incomplete";
            failed = Some(("verify", "checkerInvalid"));
        }
        Some((host, port)) => {
            let (done, err) = crate::relay::trace_route(route_plan, &host, port).await;
            for (stage, took) in &done {
                stages.push(CheckStage { stage: stage.code(), status: "ok", code: None, duration_ms: Some(took.as_millis() as u64) });
            }
            if let Some(e) = err {
                let (stage, code, result) = match e {
                    RelayError::Route { stage, fault, .. } => {
                        let (code, result) = stage_code(stage, fault);
                        (stage.code(), code, result)
                    }
                    _ => ("entry_connect", "entryUnreachable", "failed"),
                };
                outcome = result;
                failed = Some((stage, code));
                stages.push(CheckStage {
                    stage,
                    status: if result == "incomplete" { "incomplete" } else { "failed" },
                    code: Some(code),
                    duration_ms: None,
                });
            } else {
                // 最终验证：经同一份计划请求检测服务。失败只说明验证未完成。
                let verify_started = std::time::Instant::now();
                match crate::ipc::Agent::exit_through(plan.upstream.clone(), checker_url.as_deref()).await {
                    Ok(facts) => {
                        stages.push(CheckStage {
                            stage: "verify",
                            status: "ok",
                            code: None,
                            duration_ms: Some(verify_started.elapsed().as_millis() as u64),
                        });
                        exit_facts = Some(facts);
                    }
                    Err(_) => {
                        outcome = "incomplete";
                        failed = Some(("verify", "checkerUnavailable"));
                        stages.push(CheckStage {
                            stage: "verify",
                            status: "incomplete",
                            code: Some("checkerUnavailable"),
                            duration_ms: Some(verify_started.elapsed().as_millis() as u64),
                        });
                    }
                }
            }
        }
    }
    // 没有执行到的阶段明确标记。
    for name in RouteStage::ALL.iter().map(|s| s.code()).chain(["verify"]) {
        if !stages.iter().any(|s| s.stage == name) {
            stages.push(CheckStage { stage: name, status: "not_run", code: None, duration_ms: None });
        }
    }
    let state = store.record_route_check(route_id, revision, &operation_id, &stages, outcome, node_revs).await?;
    tracing::info!(route = %route_id, revision, outcome, code = ?failed.map(|f| f.1), "checked a route");
    Ok(CheckReport {
        route_id: route_id.to_string(),
        revision,
        operation_id,
        outcome,
        state,
        failed_stage: failed.map(|f| f.0),
        code: failed.map(|f| f.1),
        stages,
        total_ms: started.elapsed().as_millis() as u64,
        exit: exit_facts,
        checked_at: time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default(),
    })
}

/// 发布修订版：要求它通过验证且节点代次仍吻合。已运行的会话不受影响，下次启动采用。
pub async fn publish(store: &Store, route_id: &str, revision: i64) -> anyhow::Result<()> {
    require_enabled()?;
    live_route(store, route_id).await?;
    let rev = store
        .route_revision(route_id, revision)
        .await?
        .ok_or_else(|| refused("err.routeMissing", format!("This route has no version {revision}.")))?;
    if revision_state(store, &rev).await? != "passed" {
        return Err(refused(
            "err.routeUnverified",
            "Only a version that passed its check, with its proxies unchanged since, can be published.",
        ));
    }
    store.set_active_revision(route_id, revision).await
}

/// 改写环境的网络绑定。绑定到线路要求开关打开、线路有可启动版本；其他三态随时可改。
pub async fn bind(store: &Store, profile_id: &str, binding: &NetworkBinding) -> anyhow::Result<()> {
    if let NetworkBinding::Route { route_id } = binding {
        require_enabled()?;
        // 与启动相同的校验：首次绑定要求当前版本通过验证（docs/27b §3.2 第 3 条）。
        plan(store, route_id, Purpose::Launch).await?;
    }
    if let NetworkBinding::Single { proxy_id } = binding {
        let node = store.hop_node(proxy_id).await?;
        if node.as_ref().is_none_or(|n| n.deleted) {
            return Err(refused("err.routeNodeMissing", "The proxy to bind no longer exists."));
        }
    }
    store.bind_profile(profile_id, binding).await
}

/// 线路的公开描述：名称、版本、两个节点的摘要、检测状态、引用数。不含凭据。
pub async fn describe(store: &Store, route: &RouteRow, running: &[RunSnapshot]) -> anyhow::Result<serde_json::Value> {
    let mut revisions = Vec::new();
    let mut seen = Vec::new();
    for r in [Some(route.head_revision), route.active_revision].into_iter().flatten() {
        if seen.contains(&r) {
            continue;
        }
        seen.push(r);
        if let Some(rev) = store.route_revision(&route.id, r).await? {
            let state = revision_state(store, &rev).await?;
            revisions.push(json!({
                "revision": rev.revision,
                "entry": store.node_summary(&rev.entry_node_id).await?,
                "exit": store.node_summary(&rev.exit_node_id).await?,
                "checker_url_set": rev.checker_url.is_some(),
                "check_state": state,
                "checked_at": rev.checked_at,
                "created_at": rev.created_at,
            }));
        }
    }
    let (live, trashed) = store.route_binding_counts(&route.id).await?;
    let running_n = running.iter().filter(|s| s.route_id == route.id).count();
    let state = match (route.deleted_at.is_some(), route.active_revision) {
        (true, _) => "deleted",
        (false, None) => "pending",
        (false, Some(active)) => match store.route_revision(&route.id, active).await? {
            Some(rev) if revision_state(store, &rev).await? == "passed" => "active",
            _ => "stale",
        },
    };
    Ok(json!({
        "id": route.id,
        "origin": route.origin,
        "name": route.name,
        "state": state,
        "active_revision": route.active_revision,
        "head_revision": route.head_revision,
        // 存在尚未发布的新版本。
        "pending_revision": route.active_revision.is_some_and(|a| a != route.head_revision),
        "revisions": revisions,
        "profiles": { "bound": live, "trashed": trashed, "running": running_n },
        "created_at": route.created_at,
        "updated_at": route.updated_at,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_stage_failure_has_a_code_and_checker_trouble_is_incomplete() {
        use RouteFault::*;
        for stage in RouteStage::ALL {
            for fault in [Unreachable, Timeout, Certificate, Tls, WrongProtocol, AuthRejected, Refused, Io] {
                let (code, outcome) = stage_code(stage, fault);
                assert!(!code.is_empty());
                assert!(outcome == "failed" || outcome == "incomplete");
            }
        }
        assert_eq!(stage_code(RouteStage::ExitTunnel, Refused), ("checkerUnreachable", "incomplete"));
        assert_eq!(stage_code(RouteStage::EntryTunnel, AuthRejected), ("entryAuth", "failed"));
        assert_eq!(stage_code(RouteStage::ExitTunnel, AuthRejected), ("exitAuth", "failed"));
        assert_eq!(stage_code(RouteStage::ExitTls, Certificate), ("exitCertificate", "failed"));
    }

    #[test]
    fn supported_pairs_are_explicit() {
        assert!(supported("mihomo", "http"));
        assert!(supported("mihomo", "socks5"));
        assert!(!supported("mihomo", "mihomo"));
        assert!(supported("https", "https"));
        for (e, x) in [("http", "https"), ("https", "socks5"), ("socks5", "socks5"), ("wireguard", "https"), ("https", "mihomo")] {
            assert!(!supported(e, x), "{e} → {x}");
        }
    }

    #[test]
    fn bindings_are_one_of_four() {
        assert_eq!(NetworkBinding::of(Some("px-1"), false), NetworkBinding::Single { proxy_id: "px-1".into() });
        assert_eq!(NetworkBinding::of(Some("xbroute-r1"), false), NetworkBinding::Route { route_id: "r1".into() });
        assert_eq!(NetworkBinding::of(None, true), NetworkBinding::Direct);
        assert_eq!(NetworkBinding::of(None, false), NetworkBinding::Pending);
        assert_eq!(NetworkBinding::of(Some(""), false), NetworkBinding::Pending);
    }
}
