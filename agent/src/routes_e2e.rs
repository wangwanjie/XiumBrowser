// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

//! R9 双跳线路的端到端测试：经 Agent 的 IPC（与本地 API 同一个 dispatch）新建节点
//! 与线路、整线检测、绑定、启动前的网络计划，以及失败矩阵（docs/27b N08–N14）。
//!
//! 两个测试 HTTPS 代理与检测服务都在本机（`route_testkit`），只认保留示例域名，
//! 登录全部是虚构值；不发出任何外部网络请求。

use std::sync::Arc;

use serde_json::{json, Value};

use crate::ipc::{Agent, Coded};
use crate::route_testkit as kit;

/// 虚构登录。
const ENTRY_PASS: &str = "XB-R9-ENTRY-SECRET";
const EXIT_PASS: &str = "XB-R9-EXIT-SECRET";

fn code_of(e: &anyhow::Error) -> Option<&'static str> {
    e.chain().find_map(|c| c.downcast_ref::<Coded>()).map(|c| c.code)
}

async fn call(agent: &Agent, method: &str, params: Value) -> anyhow::Result<Value> {
    // 装箱：dispatch 的 future 很大，内联进测试体会让 2 MB 的测试线程栈溢出。
    Box::pin(agent.dispatch_public(method, params)).await
}

async fn refused(agent: &Agent, method: &str, params: Value) -> &'static str {
    match call(agent, method, params).await {
        Ok(v) => panic!("{method} was accepted: {v}"),
        Err(e) => code_of(&e).unwrap_or_else(|| panic!("{method}: no code in {e:#}")),
    }
}

fn set_experiment(on: bool) {
    // SAFETY: 调用方持有 crate::ENV，进程内没有别的线程同时读写环境变量。
    unsafe {
        if on {
            std::env::set_var(crate::routes::EXPERIMENT_ENV, "1");
        } else {
            std::env::remove_var(crate::routes::EXPERIMENT_ENV);
        }
    }
}

async fn save_node(agent: &Agent, name: &str, kind: &str, host: &str, port: u16, user: &str, pass: &str) -> String {
    call(
        agent,
        "proxies.upsert",
        json!({
            "id": "", "name": name, "kind": kind, "host": host, "port": port,
            "username": user, "password": pass, "last_country": null, "last_ip": null,
            "last_location": null, "rotate_url": null, "checker_url": null,
        }),
    )
    .await
    .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string()
}

fn persona() -> String {
    crate::personas::all().into_iter().next().expect("a persona in the catalogue").id
}

async fn save_profile(agent: &Agent, name: &str, proxy_id: Option<&str>) -> anyhow::Result<String> {
    let v = call(
        agent,
        "profiles.upsert",
        json!({
            "id": "", "project_id": null, "name": name, "notes": "", "tags": [], "status": "",
            "persona_id": persona(), "fp_seed": 0, "proxy": null, "proxy_id": proxy_id,
            "timezone": "UTC", "languages": ["en-US"], "overrides": {}, "start_urls": [],
            "allow_no_proxy": false, "last_opened_at": null,
        }),
    )
    .await?;
    Ok(v["id"].as_str().unwrap().to_string())
}

async fn listed(agent: &Agent, id: &str) -> Value {
    let all = call(agent, "profiles.list", json!({})).await.unwrap();
    all.as_array().unwrap().iter().find(|p| p["id"] == id).cloned().expect("the profile is listed")
}

/// 测试 HTTPS 代理的一个连接，经网络计划到 `target`，返回 CONNECT 的状态行。
async fn through(upstream: crate::relay::Upstream, target: &str) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (port, task) = crate::relay::Relay::new(upstream).serve(0).await.unwrap();
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n").as_bytes()).await.unwrap();
    let mut buf = [0u8; 64];
    let n = s.read(&mut buf).await.unwrap_or(0);
    task.abort();
    String::from_utf8_lossy(&buf[..n]).lines().next().unwrap_or_default().to_string()
}

/// 整条流程：开关、N08 的拒绝、整线检测、绑定、启动计划、N09 的一致顺序、N10 的失败
/// 归因、N11 的修订与失效、N12 的入口约束、N13 的开关关闭、N14 的资源回收。
#[tokio::test]
#[allow(clippy::await_holding_lock)]
async fn a_two_hop_route_end_to_end() {
    let _guard = crate::ENV.lock().unwrap_or_else(|e| e.into_inner());
    let home = crate::tmp::TempDir::new("r9-e2e");
    // SAFETY: 上面的锁保证此时只有本测试在改环境变量。
    unsafe { std::env::set_var("XIUMBROWSER_HOME", &*home) };
    set_experiment(false);
    let agent = Agent::new().await.expect("an agent in a scratch home");

    // 测试网络：检测服务、目标网站、出口（只认 example.test 名称）、入口。
    let log = kit::log();
    let checker = kit::checker(Arc::clone(&log), 200).await;
    let down = kit::checker(Arc::clone(&log), 503).await;
    let site = kit::echo().await;
    let exit = kit::https_proxy(
        "exit",
        ("exit-user", EXIT_PASS),
        kit::hosts(&[
            ("checker.example.test", checker.port),
            ("down.example.test", down.port),
            ("site.example.test", site.port),
        ]),
        kit::Behaviour::Forward,
        Arc::clone(&log),
    )
    .await;
    let entry = kit::https_proxy("entry", ("entry-user", ENTRY_PASS), kit::hosts(&[]), kit::Behaviour::Forward, Arc::clone(&log)).await;
    let checker_url = "http://checker.example.test/json";

    let gw = save_node(&agent, "办公网关", "https", "127.0.0.1", entry.port, "entry-user", ENTRY_PASS).await;
    let lab = save_node(&agent, "测试出口", "https", "localhost", exit.port, "exit-user", EXIT_PASS).await;
    let socks = save_node(&agent, "socks", "socks5", "127.0.0.1", 1, "s", "XB-R9-SOCKS").await;

    // 能力清单与开关关闭时的拒绝。
    let caps = call(&agent, "routes.capabilities", json!({})).await.unwrap();
    assert_eq!(caps["experiment"], false);
    assert_eq!(caps["combinations"], json!([{ "entry": "https", "exit": "https" }]));
    let route_body = |entry: &str, exit: &str| json!({ "name": "办公网关 / 联调实验室", "entry_id": entry, "exit_id": exit, "checker_url": checker_url });
    assert_eq!(refused(&agent, "routes.save", route_body(&gw, &lab)).await, "err.routeExperimentOff");
    set_experiment(true);

    // N08：同节点、缺节点、跨来源、未支持协议被拒绝；合法的可以保存。
    assert_eq!(refused(&agent, "routes.save", route_body(&gw, &gw)).await, "err.routeSameNode");
    assert_eq!(refused(&agent, "routes.save", route_body(&gw, "missing")).await, "err.routeNodeMissing");
    assert_eq!(refused(&agent, "routes.save", route_body(&gw, &socks)).await, "err.routeUnsupported");
    let mut team = route_body(&gw, &lab);
    team["origin"] = json!("team");
    assert_eq!(refused(&agent, "routes.save", team).await, "err.routeOrigin");
    let route = call(&agent, "routes.save", route_body(&gw, &lab)).await.unwrap();
    let rid = route["id"].as_str().unwrap().to_string();
    assert_eq!(route["state"], "pending");
    let placeholder = crate::store::routes::placeholder_id(&rid);
    // 嵌套：占位节点不能当一跳。
    assert_eq!(refused(&agent, "routes.save", route_body(&placeholder, &lab)).await, "err.routeNested");

    // 未验证的线路不能绑定，也不能经新建环境直接写入。
    let acct = save_profile(&agent, "acct", None).await.unwrap();
    let bind = |profile: &str, binding: Value| json!({ "profile_id": profile, "binding": binding });
    assert_eq!(
        refused(&agent, "profiles.bindNetwork", bind(&acct, json!({ "kind": "route", "route_id": rid }))).await,
        "err.routeUnverified"
    );
    let early = save_profile(&agent, "early", Some(&placeholder)).await.unwrap_err();
    assert_eq!(code_of(&early), Some("err.routeUnverified"));

    // 整线检测：全部阶段通过，出口来自检测服务；两端日志按顺序，认证各归各。
    let report = call(&agent, "routes.check", json!({ "id": rid })).await.unwrap();
    assert_eq!(report["outcome"], "passed", "{report}");
    assert_eq!(report["exit"]["ip"], "203.0.113.7");
    let stages: Vec<(String, String)> = report["stages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| (s["stage"].as_str().unwrap().to_string(), s["status"].as_str().unwrap().to_string()))
        .collect();
    assert_eq!(
        stages,
        ["entry_connect", "entry_tls", "entry_tunnel", "exit_tls", "exit_tunnel", "verify"]
            .iter()
            .map(|s| (s.to_string(), "ok".to_string()))
            .collect::<Vec<_>>()
    );
    {
        let seen = log.lock().unwrap().clone();
        assert_eq!(seen[0], format!("entry: CONNECT localhost:{} auth=ok", exit.port));
        assert_eq!(seen[1], "exit: CONNECT checker.example.test:80 auth=ok");
        assert!(seen.iter().any(|l| l == "checker: GET /json HTTP/1.1"), "{seen:?}");
        assert!(seen.iter().all(|l| !l.contains("auth=bad")), "{seen:?}");
    }
    // 报告与检测历史只含允许字段：没有口令、主机或端口。
    let checks = call(&agent, "routes.checks", json!({ "id": rid })).await.unwrap();
    for text in [report.to_string(), checks.to_string()] {
        for secret in [ENTRY_PASS, EXIT_PASS, "entry-user", "127.0.0.1", "localhost"] {
            assert!(!text.contains(secret), "{secret} in {text}");
        }
    }
    let listed_route = call(&agent, "routes.list", json!({})).await.unwrap();
    assert_eq!(listed_route["routes"][0]["state"], "active");
    assert_eq!(listed_route["routes"][0]["active_revision"], 1);

    // 绑定后，环境列表给出四态之一；启动计划与检测是同一份。
    call(&agent, "profiles.bindNetwork", bind(&acct, json!({ "kind": "route", "route_id": rid }))).await.unwrap();
    assert_eq!(listed(&agent, &acct).await["network"], json!({ "kind": "route", "route_id": rid }));
    // 与 Agent 同一个库、同一把测试密钥（Vault::open 在测试构建里用固定密钥）。
    let store = crate::store::Store::open(&crate::paths::db_path()).await.unwrap();
    let plan = crate::routes::plan(&store, &rid, crate::routes::Purpose::Launch).await.unwrap();
    assert_eq!(plan.snapshot.revision, 1);

    // N09：浏览器经启动计划访问网站，顺序与检测一致。
    log.lock().unwrap().clear();
    assert_eq!(through(plan.upstream.clone(), "site.example.test:443").await, "HTTP/1.1 200 Connection Established");
    assert_eq!(
        *log.lock().unwrap(),
        vec![
            format!("entry: CONNECT localhost:{} auth=ok", exit.port),
            "exit: CONNECT site.example.test:443 auth=ok".to_string(),
        ]
    );
    // 旧的检测入口（环境行的「检测」）遇到占位节点改做整线检测。
    let compat = call(&agent, "proxies.check", json!({ "id": placeholder, "origin": "local" })).await.unwrap();
    assert_eq!(compat["ok"], true, "{compat}");
    let diag = call(&agent, "proxies.diagnose", json!({ "id": placeholder, "origin": "local" })).await.unwrap();
    assert_eq!(diag["steps"].as_array().unwrap().len(), 6);

    // N12：其他入口保持约束或明确拒绝。
    assert_eq!(refused(&agent, "proxies.delete", json!({ "id": gw })).await, "err.routeNodeInUse");
    assert_eq!(refused(&agent, "proxies.delete", json!({ "id": placeholder })).await, "err.routePlaceholderLocked");
    assert_eq!(refused(&agent, "routes.delete", json!({ "id": rid })).await, "err.routeInUse");
    let mut edited = listed(&agent, &acct).await;
    edited["proxy_id"] = json!(lab);
    assert_eq!(refused(&agent, "profiles.upsert", edited).await, "err.routeBindingLocked");
    let clone = call(&agent, "profiles.clone", json!({ "id": acct })).await.unwrap();
    let copy = clone["created"][0].as_str().unwrap().to_string();
    assert_eq!(listed(&agent, &copy).await["network"], json!({ "kind": "route", "route_id": rid }));
    let fresh = save_profile(&agent, "fresh", Some(&placeholder)).await.unwrap();
    assert_eq!(listed(&agent, &fresh).await["network"]["kind"], "route");
    let project = call(&agent, "projects.create", json!({ "name": "p" })).await.unwrap()["id"].as_str().unwrap().to_string();
    call(&agent, "profiles.move", json!({ "ids": [acct], "project_id": project })).await.unwrap();
    let export = home.join("p.xbexport");
    assert_eq!(
        refused(&agent, "projects.export", json!({ "id": project, "project_id": project, "path": export, "passphrase": "fictional-passphrase" })).await,
        "err.routeExport"
    );

    // N11：节点登录变化后，线路需要重新验证，启动被拒绝；重新检测通过后恢复。
    let mut moved = call(&agent, "proxies.list", json!({})).await.unwrap()
        .as_array().unwrap().iter().find(|p| p["id"] == lab).cloned().unwrap();
    moved["password"] = json!("XB-R9-EXIT-ROTATED");
    call(&agent, "proxies.upsert", moved.clone()).await.unwrap();
    let stale = crate::routes::plan(&store, &rid, crate::routes::Purpose::Launch).await.err().unwrap();
    assert_eq!(code_of(&stale), Some("err.routeStale"));
    let launch = call(&agent, "profile.launch", json!({ "id": acct })).await.unwrap_err();
    assert_eq!(code_of(&launch), Some("err.routeStale"));
    // N10：出口认证失败（测试出口仍只认原口令），归到出口，后续未执行，结果为失败。
    let failed = call(&agent, "routes.check", json!({ "id": rid })).await.unwrap();
    assert_eq!(failed["outcome"], "failed");
    assert_eq!(failed["failed_stage"], "exit_tunnel");
    assert_eq!(failed["code"], "exitAuth");
    assert_eq!(failed["stages"][5]["status"], "not_run");
    // 改回正确口令，再检测通过，启动计划恢复，且记录了新的节点代次。
    moved["password"] = json!(EXIT_PASS);
    call(&agent, "proxies.upsert", moved).await.unwrap();
    assert_eq!(call(&agent, "routes.check", json!({ "id": rid })).await.unwrap()["outcome"], "passed");
    let again = crate::routes::plan(&store, &rid, crate::routes::Purpose::Launch).await.unwrap();
    assert!(again.snapshot.exit_rev > plan.snapshot.exit_rev);

    // N10：检测服务不可用 → 验证未完成；出口到不了检测服务 → 验证未完成。
    let unavailable = call(&agent, "routes.check", json!({ "id": rid, "checker_url": "http://down.example.test/json" })).await.unwrap();
    assert_eq!((unavailable["outcome"].as_str(), unavailable["code"].as_str()), (Some("incomplete"), Some("checkerUnavailable")));
    let unreachable = call(&agent, "routes.check", json!({ "id": rid, "checker_url": "http://nowhere.example.test/json" })).await.unwrap();
    assert_eq!((unreachable["outcome"].as_str(), unreachable["code"].as_str()), (Some("incomplete"), Some("checkerUnreachable")));
    assert_eq!(unreachable["stages"][5]["status"], "not_run");
    // 保守：启动版本最近一次检测未完成，就不再当作已验证，直到再次通过。
    let blocked = crate::routes::plan(&store, &rid, crate::routes::Purpose::Launch).await.err().unwrap();
    assert_eq!(code_of(&blocked), Some("err.routeUnverified"));
    assert_eq!(call(&agent, "routes.check", json!({ "id": rid })).await.unwrap()["outcome"], "passed");

    // N11：改线路出新版本，启动版本不变；新版本通过并发布后才用于启动。
    let spare = kit::https_proxy("spare", ("spare-user", "XB-R9-SPARE"), kit::hosts(&[("checker.example.test", checker.port)]), kit::Behaviour::Forward, Arc::clone(&log)).await;
    let lab2 = save_node(&agent, "备用出口", "https", "localhost", spare.port, "spare-user", "XB-R9-SPARE").await;
    let mut revise = route_body(&gw, &lab2);
    revise["id"] = json!(rid);
    let revised = call(&agent, "routes.save", revise).await.unwrap();
    assert_eq!((revised["head_revision"].as_i64(), revised["active_revision"].as_i64()), (Some(2), Some(1)));
    assert_eq!(revised["pending_revision"], true);
    assert_eq!(crate::routes::plan(&store, &rid, crate::routes::Purpose::Launch).await.unwrap().snapshot.revision, 1);
    assert_eq!(refused(&agent, "routes.publish", json!({ "id": rid, "revision": 2 })).await, "err.routeUnverified");
    assert_eq!(call(&agent, "routes.check", json!({ "id": rid, "revision": 2 })).await.unwrap()["outcome"], "passed");
    call(&agent, "routes.publish", json!({ "id": rid, "revision": 2 })).await.unwrap();
    let published = crate::routes::plan(&store, &rid, crate::routes::Purpose::Launch).await.unwrap();
    assert_eq!((published.snapshot.revision, published.snapshot.exit_node_id.as_str()), (2, lab2.as_str()));

    // N13：开关关闭后绑定仍可识别与查看，启动、绑定、检测明确拒绝；不改成单跳或直连。
    set_experiment(false);
    assert_eq!(listed(&agent, &acct).await["network"]["kind"], "route");
    assert_eq!(call(&agent, "routes.list", json!({})).await.unwrap()["routes"][0]["id"], rid);
    let launch = call(&agent, "profile.launch", json!({ "id": acct })).await.unwrap_err();
    assert_eq!(code_of(&launch), Some("err.routeExperimentOff"));
    assert_eq!(refused(&agent, "routes.check", json!({ "id": rid })).await, "err.routeExperimentOff");
    assert_eq!(
        refused(&agent, "profiles.bindNetwork", bind(&copy, json!({ "kind": "route", "route_id": rid }))).await,
        "err.routeExperimentOff"
    );
    // 改回单节点不需要开关。
    call(&agent, "profiles.bindNetwork", bind(&copy, json!({ "kind": "single", "proxy_id": gw }))).await.unwrap();
    assert_eq!(listed(&agent, &copy).await["network"], json!({ "kind": "single", "proxy_id": gw }));
    set_experiment(true);

    // N14：检测与启动计划用过的连接全部结束。
    drop(plan);
    drop(again);
    drop(published);
    assert_eq!(kit::settle(&entry.active, 0).await, 0, "the entry still holds a connection");
    assert_eq!(kit::settle(&exit.active, 0).await, 0, "the exit still holds a connection");
    assert_eq!(kit::settle(&spare.active, 0).await, 0, "the spare exit still holds a connection");

    set_experiment(false);
    drop(store);
}
