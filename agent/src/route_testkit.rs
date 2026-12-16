// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

//! R9 双跳线路的测试工具：进程内的测试 HTTPS 代理与检测服务。
//!
//! 全部只在 127.0.0.1 上监听，证书来自仓库内的测试 CA（`testdata/proxy-tls`，
//! 覆盖 `localhost` 与 `127.0.0.1`）。代理只把保留示例域名（`*.example.test`）映射
//! 到本机端口，其余名称一律回 502，所以测试不会向外部网络发出任何请求。
//!
//! 每个代理把收到的请求按顺序写进共享日志（`入口:` / `出口:` 前缀），测试据此核对
//! 连接顺序与认证归属；`active` 计数当前未结束的连接，用来验证资源可回收。

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// 共享的请求日志。
pub type Log = Arc<Mutex<Vec<String>>>;

pub fn log() -> Log {
    Arc::new(Mutex::new(Vec::new()))
}

/// 代理收到 CONNECT 后的行为。
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Behaviour {
    /// 正常转发。
    Forward,
    /// 接受登录但拒绝向下一跳建立隧道（502）。
    RefuseOnward,
    /// 收下 CONNECT 后一直不回答。
    Hang,
}

/// 一个测试 HTTPS 代理。Drop 时停止监听。
pub struct TestProxy {
    pub port: u16,
    /// 当前未结束的连接数。
    pub active: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for TestProxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// 连接结束时把活动计数减一（任务被取消时同样生效）。
struct Gauge(Arc<AtomicUsize>);

impl Drop for Gauge {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn base64(input: &str) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(input.as_bytes())
}

async fn read_head<S: tokio::io::AsyncRead + Unpin>(s: &mut S) -> Option<String> {
    let mut buf = Vec::new();
    let mut byte = [0u8; 1];
    // 逐字节读到空行为止，不多读：CONNECT 之后的字节属于隧道。
    while !buf.ends_with(b"\r\n\r\n") {
        let n = s.read(&mut byte).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.push(byte[0]);
        if buf.len() > 16 * 1024 {
            return None;
        }
    }
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// 启动一个测试 HTTPS 代理。
///
/// - `name`：日志前缀；
/// - `login`：唯一接受的登录（虚构值）；
/// - `hosts`：名称到本机端口的映射，只放保留示例域名；`localhost` / `127.0.0.1`
///   直接按请求的端口连接本机；其余名称回 502；
/// - `behaviour`：见 [`Behaviour`]。
pub async fn https_proxy(
    name: &'static str,
    login: (&'static str, &'static str),
    hosts: HashMap<String, u16>,
    behaviour: Behaviour,
    log: Log,
) -> TestProxy {
    use tokio_rustls::rustls::pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer};
    let config = tokio_rustls::rustls::ServerConfig::builder_with_provider(Arc::new(
        tokio_rustls::rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(
        vec![CertificateDer::from_pem_slice(include_bytes!("../testdata/proxy-tls/proxy.pem")).unwrap()],
        PrivateKeyDer::from_pem_slice(include_bytes!("../testdata/proxy-tls/proxy.key")).unwrap(),
    )
    .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let active = Arc::new(AtomicUsize::new(0));
    let gauge = Arc::clone(&active);
    let expected = format!("Proxy-Authorization: Basic {}", base64(&format!("{}:{}", login.0, login.1)));
    let hosts = Arc::new(hosts);
    let task = tokio::spawn(async move {
        while let Ok((tcp, _)) = listener.accept().await {
            gauge.fetch_add(1, Ordering::SeqCst);
            let guard = Gauge(Arc::clone(&gauge));
            let acceptor = acceptor.clone();
            let log = Arc::clone(&log);
            let expected = expected.clone();
            let hosts = Arc::clone(&hosts);
            tokio::spawn(async move {
                let _guard = guard;
                let mut s = match acceptor.accept(tcp).await {
                    Ok(s) => s,
                    Err(_) => {
                        log.lock().unwrap().push(format!("{name}: tls refused by client"));
                        return;
                    }
                };
                let Some(head) = read_head(&mut s).await else { return };
                let target = head.split_whitespace().nth(1).unwrap_or_default().to_string();
                // 只记录登录是否为本代理所期望的那一份，不记录口令本身。
                let auth_ok = head.lines().any(|l| l.trim() == expected);
                log.lock()
                    .unwrap()
                    .push(format!("{name}: CONNECT {target} auth={}", if auth_ok { "ok" } else { "bad" }));
                if !auth_ok {
                    let _ = s.write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n").await;
                    return;
                }
                match behaviour {
                    Behaviour::Hang => {
                        tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
                        return;
                    }
                    Behaviour::RefuseOnward => {
                        let _ = s.write_all(b"HTTP/1.1 502 Bad Gateway\r\n\r\n").await;
                        return;
                    }
                    Behaviour::Forward => {}
                }
                let Some((host, port)) = target.rsplit_once(':') else { return };
                let port: u16 = port.parse().unwrap_or(0);
                let dial = match hosts.get(host) {
                    Some(p) => Some(("127.0.0.1".to_string(), *p)),
                    None if host == "localhost" || host == "127.0.0.1" => Some(("127.0.0.1".to_string(), port)),
                    // 未登记的名称不向外拨号。
                    None => None,
                };
                let onward = match dial {
                    Some(addr) => tokio::net::TcpStream::connect(addr).await.ok(),
                    None => None,
                };
                let Some(mut onward) = onward else {
                    let _ = s.write_all(b"HTTP/1.1 502 Bad Gateway\r\n\r\n").await;
                    return;
                };
                if s.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").await.is_err() {
                    return;
                }
                let _ = tokio::io::copy_bidirectional(&mut s, &mut onward).await;
            });
        }
    });
    TestProxy { port, active, task }
}

/// 一个纯 HTTP 的检测服务：任何 GET 都回答一段 ipinfo 形状的 JSON（地址取自
/// TEST-NET-3，虚构），并把请求行写进日志。Drop 时停止。
pub struct Checker {
    pub port: u16,
    pub hits: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Checker {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub async fn checker(log: Log, status: u16) -> Checker {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let hits = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&hits);
    let task = tokio::spawn(async move {
        while let Ok((mut s, _)) = listener.accept().await {
            let log = Arc::clone(&log);
            let counter = Arc::clone(&counter);
            tokio::spawn(async move {
                let Some(head) = read_head(&mut s).await else { return };
                counter.fetch_add(1, Ordering::SeqCst);
                let line = head.lines().next().unwrap_or_default().to_string();
                log.lock().unwrap().push(format!("checker: {line}"));
                let body = if status == 200 {
                    r#"{"ip":"203.0.113.7","country":"DE","city":"Berlin","timezone":"Europe/Berlin","loc":"52.52,13.40"}"#
                } else {
                    r#"{"error":"unavailable"}"#
                };
                let reason = if status == 200 { "OK" } else { "Service Unavailable" };
                let _ = s
                    .write_all(
                        format!(
                            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        )
                        .as_bytes(),
                    )
                    .await;
            });
        }
    });
    Checker { port, hits, task }
}

/// 一个回显服务，代表「目标网站」。`hits` 记录被连接的次数。
pub struct Echo {
    pub port: u16,
    pub hits: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Echo {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub async fn echo() -> Echo {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let hits = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&hits);
    let task = tokio::spawn(async move {
        while let Ok((mut s, _)) = listener.accept().await {
            counter.fetch_add(1, Ordering::SeqCst);
            tokio::spawn(async move {
                let mut buf = [0u8; 256];
                while let Ok(n) = s.read(&mut buf).await {
                    if n == 0 || s.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    Echo { port, hits, task }
}

/// 等计数降到期望值（最多约 2 秒），返回最后看到的值。
pub async fn settle(counter: &AtomicUsize, want: usize) -> usize {
    for _ in 0..100 {
        if counter.load(Ordering::SeqCst) == want {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    counter.load(Ordering::SeqCst)
}

/// 便捷：`[(名称, 端口)]` 组成映射。
pub fn hosts(pairs: &[(&str, u16)]) -> HashMap<String, u16> {
    pairs.iter().map(|(h, p)| (h.to_string(), *p)).collect()
}
