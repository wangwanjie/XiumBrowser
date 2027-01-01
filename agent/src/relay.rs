// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

//! Per-profile local proxy relay.
//!
//! The browser is always launched with `--proxy-server=http://127.0.0.1:<port>`
//! and never talks to the upstream proxy directly. Five reasons, any one of
//! which would already require this component:
//!
//! 1. Chromium silently ignores credentials in `--proxy-server=socks5://u:p@h`.
//!    Authenticated SOCKS5 — which is most of the market — simply does not work.
//! 2. An authenticated HTTP proxy pops a credentials dialog that would otherwise
//!    have to be answered over CDP, on a profile that must stay free of
//!    automation traces.
//! 3. Upstream credentials must not reach the browser, or anyone with access to
//!    a profile walks away with the organisation's proxies.
//! 4. DNS. Without a relay Chromium may resolve names locally, and a site that
//!    sees a German exit IP resolving through a Russian resolver has learned
//!    something.
//! 5. It is the one place where a kill-switch can be enforced.
//!
//! # Kill-switch
//!
//! If the upstream is unreachable the relay returns an error to the browser and
//! closes. It never falls back to a direct connection. One request from the real
//! IP burns an account that took months to age, so "fail closed" is not
//! configurable.

use std::io;
use std::net::SocketAddr;
use std::sync::Arc;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[derive(Clone)]
pub struct Credentials {
    pub username: String,
    pub password: String,
}

/// Derived `Debug` printed the password. Three `tracing::info!(?upstream, …)`
/// call sites — one on every proxy check and one on every launch — put a
/// customer's proxy password into the agent log in cleartext, where it outlives
/// the session, gets copied into bug reports, and is read by anything that
/// ships logs anywhere.
///
/// The username stays: telling two accounts on one provider apart is the reason
/// to look at this at all.
impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credentials")
            .field("username", &self.username)
            .field("password", &"…")
            .finish()
    }
}

#[derive(Debug, Clone)]
pub enum Upstream {
    /// An HTTP proxy, spoken to with CONNECT.
    ///
    /// `tls` is an `https://` address: the CONNECT goes inside a TLS session
    /// with the proxy, the way `curl --proxy https://` sends it. Until 0.5.7
    /// `https://` was dialled as plain TCP, and a real HTTPS proxy closed the
    /// connection on the first plaintext byte: every page in the profile was a
    /// 502 (issue 37). A proxy sold as "HTTPS" that is really plain HTTP with
    /// CONNECT now fails instead, with a sentence that says to address it as
    /// `http://` (`tls_to_proxy`), and the proxy check offers the switch
    /// (`diagnose::speaks_instead`). Never a silent fallback to plaintext: the
    /// operator chose an encrypted hop to the proxy, and quietly sending the
    /// password in clear would undo that choice behind their back.
    Http {
        host: String,
        port: u16,
        auth: Option<Credentials>,
        tls: bool,
    },
    /// Always SOCKS5h semantics: hostnames are sent to the proxy for remote
    /// resolution. Local resolution is never performed.
    Socks5 {
        host: String,
        port: u16,
        auth: Option<Credentials>,
    },
    /// No proxy at all: the relay dials out from this machine, and the profile
    /// shows every site the address this machine already has.
    ///
    /// Off unless a profile says otherwise in as many words, and never for a
    /// team profile — one of those opens on a colleague's machine, where
    /// "this machine" is somebody who did not choose it. See `allow_no_proxy`
    /// on the profile.
    ///
    /// The relay still stands in the middle, and it is not ceremony: the
    /// blocklist, the start page and the refusal to reach this machine's own
    /// services all live here, and a browser pointed straight at the network
    /// would have none of them.
    ///
    /// There is nothing to fail closed about — the exit is the machine — so
    /// the kill-switch simply has no work in this mode.
    Direct,

    /// A WireGuard peer: the tunnel (shared with anything else in the process
    /// using the same config, see `wg_stack::Shared`) and the OS this
    /// profile's connections are to look like inside it (`syn_shape`).
    ///
    /// Unlike the other two this is not an address to connect to — it is a
    /// network the agent is already inside. Names are resolved by the peer's
    /// resolvers through the tunnel (`wg_stack::Stack::resolve`), for the same
    /// reason SOCKS5 is used with SOCKS5h semantics: asking this machine's
    /// resolver what the profile is about to visit is the leak, whatever
    /// carries the bytes afterwards.
    WireGuard(std::sync::Arc<crate::wg_stack::Shared>, crate::syn_shape::Os),

    /// A Mihomo node (VLESS, Trojan, Shadowsocks, Hysteria2, ...): a Mihomo
    /// process on this machine for the node, which the relay reaches as a
    /// SOCKS5 proxy on loopback with its own login (`mihomo::Shared`). Names
    /// go to it unresolved, as to any SOCKS5 upstream, and it hands them to
    /// the node.
    Mihomo(std::sync::Arc<crate::mihomo::Shared>),

    /// 经过验证的双跳线路。任一跳失败即终止，不回退到单跳或直连。
    Route(std::sync::Arc<RoutePlan>),
}

/// 双跳线路中 HTTP(S) 或 SOCKS5 代理的地址与登录。
///
/// `Debug` 交给 [`Credentials`] 自己的实现，口令始终显示为省略号。
#[derive(Debug, Clone)]
pub struct RouteHop {
    pub host: String,
    pub port: u16,
    pub auth: Option<Credentials>,
}

#[derive(Debug, Clone, Copy)]
pub enum ExitProtocol {
    Http,
    Socks5,
}

/// 同一入口的线路共享 Mihomo，出口凭据留在各自的计划内。
pub enum RoutePlan {
    HttpsPair {
        entry: RouteHop,
        exit: RouteHop,
        tls: Arc<tokio_rustls::rustls::ClientConfig>,
    },
    Mihomo {
        entry: Arc<crate::mihomo::Shared>,
        exit: RouteHop,
        protocol: ExitProtocol,
    },
}

// 启动和诊断日志会打印计划，避开 TLS 配置和 Mihomo 出口的登录信息。
impl std::fmt::Debug for RoutePlan {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::HttpsPair { entry, exit, .. } => f.debug_struct("RoutePlan").field("entry", entry).field("exit", exit).finish(),
            Self::Mihomo { .. } => f.write_str(&self.label()),
        }
    }
}

impl RoutePlan {
    pub fn https_pair(entry: RouteHop, exit: RouteHop) -> Result<Self, &'static str> {
        if entry.host.eq_ignore_ascii_case(&exit.host) && entry.port == exit.port {
            return Err("the entry and the exit are the same proxy");
        }
        Ok(Self::HttpsPair { entry, exit, tls: route_tls_config() })
    }

    pub fn label(&self) -> String {
        match self {
            Self::HttpsPair { entry, exit, .. } => format!(
                "route https://{}:{} → https://{}:{}", entry.host, entry.port, exit.host, exit.port
            ),
            Self::Mihomo { entry, exit, protocol } => {
                let scheme = match protocol {
                    ExitProtocol::Http => "http",
                    ExitProtocol::Socks5 => "socks5",
                };
                format!("route mihomo {} → {scheme}://{}:{}", entry.node().kind(), exit.host, exit.port)
            }
        }
    }
}

/// 双跳线路连接的阶段，按实际发生顺序排列。序列化成稳定代码供界面翻译。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RouteStage {
    /// 与入口建立 TCP 连接。
    EntryConnect,
    /// 与入口的 TLS 握手（校验入口证书）。
    EntryTls,
    /// 经入口 CONNECT 到出口（入口认证在这一步）。
    EntryTunnel,
    /// 在入口隧道内与出口的 TLS 握手（校验出口证书）。
    ExitTls,
    /// 经出口 CONNECT 到目标（出口认证在这一步）。
    ExitTunnel,
}

impl RouteStage {
    pub const ALL: [RouteStage; 5] = [
        RouteStage::EntryConnect,
        RouteStage::EntryTls,
        RouteStage::EntryTunnel,
        RouteStage::ExitTls,
        RouteStage::ExitTunnel,
    ];

    pub fn code(self) -> &'static str {
        match self {
            RouteStage::EntryConnect => "entry_connect",
            RouteStage::EntryTls => "entry_tls",
            RouteStage::EntryTunnel => "entry_tunnel",
            RouteStage::ExitTls => "exit_tls",
            RouteStage::ExitTunnel => "exit_tunnel",
        }
    }
}

/// 某一阶段失败的性质，用来区分「节点故障」与「验证未完成」。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RouteFault {
    /// 地址不通（拒绝连接、无法解析、网络不可达）。
    Unreachable,
    /// 在限定时间内没有完成这一步。
    Timeout,
    /// 证书未通过校验（不受信任、名称不符、过期等）。
    Certificate,
    /// TLS 的其他失败。
    Tls,
    /// 对端不像它地址所声称的协议（例如明文 HTTP 代理被当作 https://）。
    WrongProtocol,
    /// 代理拒绝了登录（407）。
    AuthRejected,
    /// 代理接受了我们，但拒绝向下一跳或目标建立隧道。
    Refused,
    /// 其他 I/O 失败（连接中途断开等）。
    Io,
}

/// How long to wait for the proxy's TCP handshake.
///
/// There was no limit here at all until an HTTP proxy addressed as `socks5://`
/// made every tab in a profile hang forever instead of failing. `diagnose`
/// had its own bound and the launch path did not, so the one place an operator
/// actually meets a broken proxy was the one place that never gave up.
const CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// How long to wait for the proxy to answer its own protocol's greeting, once
/// the socket is open: the TLS handshake with an `https://` proxy, the SOCKS5
/// greeting and login.
///
/// Shorter than the connect, and deliberately: a SOCKS5 server replies to a
/// three-byte greeting within one round trip, and an HTTP proxy that received
/// that greeting is sitting there waiting for a request line that will never
/// come. Silence here is evidence about what the far end is, which is why the
/// timeout produces [`RelayError::WrongProtocol`] rather than "unreachable".
///
/// NOT the wait for the CONNECT's answer, which is [`TUNNEL_TIMEOUT`].
const HANDSHAKE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);

/// How long to wait for the proxy to answer a CONNECT, HTTP or SOCKS5.
///
/// A proxy answers a CONNECT only once it has reached the site itself, so this
/// wait is the proxy's own connection to the destination, and a slow route
/// from the exit to one host is not evidence about anything on our side. It
/// used to sit under [`HANDSHAKE_TIMEOUT`], and that cost a tester reCAPTCHA
/// (14.12.2026): his proxy took longer than 8 s to reach `www.gstatic.com`,
/// the relay gave up on every try with "not a HTTP proxy" over a proxy that
/// was carrying the rest of Facebook, and the same profile on the same proxy
/// in Octo showed the captcha. Octo's browser talks to the proxy directly.
///
/// Thirty seconds because that is what Chrome gives a proxy tunnel on the
/// desktop (`kHttpProxyConnectJobTunnelTimeout` in
/// net/http/http_proxy_connect_job.cc, `kSOCKSConnectJobTimeout` in
/// net/socket/socks_connect_job.cc; ten on Android). The browser waits that
/// long for the relay's own answer, so waiting longer upstream would wait for
/// nobody, and waiting less refuses what a plain Chrome on this proxy loads.
const TUNNEL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

#[derive(Debug, thiserror::Error)]
pub enum RelayError {
    #[error("upstream unreachable: {0}")]
    UpstreamUnreachable(#[source] io::Error),
    #[error("upstream refused authentication")]
    AuthRejected,
    /// A SOCKS5 server offered a login and password that answered "no
    /// acceptable methods": it takes neither, which usually means access is by
    /// the caller's IP address. Not the same advice as a wrong password.
    #[error("upstream accepts no login and password")]
    NoLoginAccepted,
    /// The socket opened and then the far end did not behave like the protocol
    /// its address claims.
    ///
    /// Worth its own variant because the fix is a one-click change of a
    /// dropdown, and because the alternatives lie: reported as "unreachable" it
    /// sends somebody to their firewall, and reported as "authentication
    /// refused" — which is what a non-0x05 greeting byte used to produce — it
    /// sends them to their provider to reset a password that was never wrong.
    #[error("not a {expected} proxy: {saw}")]
    WrongProtocol { expected: &'static str, saw: String },
    #[error("upstream refused CONNECT to {target}: {reason}")]
    ConnectRejected { target: String, reason: String },
    /// The proxy speaks TLS, but its certificate failed the check against this
    /// machine's trusted roots, which it gets like any site's. Not skipped for
    /// a proxy: whoever can present a certificate for it unchecked reads the
    /// proxy password and every destination the profile opens.
    #[error("the proxy's TLS certificate was refused: {0}")]
    ProxyCertificate(String),
    /// TLS with the proxy failed for any other reason.
    #[error("TLS with the proxy failed: {0}")]
    ProxyTls(String),
    /// 双跳线路某一阶段失败。`detail` 来自内层错误，只含地址与原因，不含凭据。
    #[error("route stage {} failed ({fault:?}): {detail}", stage.code())]
    Route { stage: RouteStage, fault: RouteFault, detail: String },
    #[error("malformed request from browser")]
    BadRequest,
    #[error(transparent)]
    Io(#[from] io::Error),
}

pub struct Relay {
    upstream: Upstream,
    /// Hosts this profile refuses to talk to. Empty for most profiles, and
    /// then it costs one `is_empty` per connection.
    blocked: std::sync::Arc<crate::blocklist::Blocklist>,
    /// The secret in the start page's path. See `is_ours`.
    token: String,
    /// Set once by `serve`, read by `is_ours`: the port the probe answers on.
    port: std::sync::OnceLock<u16>,
    /// Lets a check reach a checker on the operator's own network. Never set
    /// for a profile; see `is_local_target` in `handle_client`.
    allow_local: bool,
    /// How long a CONNECT may wait for the proxy's answer. [`TUNNEL_TIMEOUT`]
    /// for a profile; shorter for `explain`, which runs inside a bound of its
    /// own and is asked about a fast checker rather than any site.
    tunnel_timeout: std::time::Duration,
}

impl Relay {
    pub fn new(upstream: Upstream) -> Self {
        // Sixteen random bytes as hex. A page can enumerate paths on a host it
        // can name; it cannot enumerate 128 bits.
        let token: String = (0..16)
            .map(|_| format!("{:02x}", rand::random::<u8>()))
            .collect();
        Self {
            upstream,
            blocked: Default::default(),
            token,
            port: Default::default(),
            allow_local: false,
            tunnel_timeout: TUNNEL_TIMEOUT,
        }
    }

    /// For a check, not a profile: an IP checker the operator runs on their
    /// own network is a target like any other. Nothing but the check is
    /// served by such a relay, and only while it runs (`Via`).
    fn reaching_local(mut self) -> Self {
        self.allow_local = true;
        self
    }

    /// Where the launcher points the first tab. Carries the token, and the
    /// token is what makes the page answer: `http://xiumbrowser.invalid/` on its own
    /// is forwarded upstream like any other name and fails the way a name that
    /// does not resolve fails through any proxy.
    pub fn start_url(&self) -> String {
        format!("http://{START_HOST}/{}/", self.token)
    }


    /// Refuse connections to these hosts.
    ///
    /// Enforced HERE rather than at DNS, and that is the stronger place. A
    /// DNS-level blocker is bypassed by DNS-over-HTTPS, which is a setting
    /// inside the very browser being filtered. Everything a profile sends goes
    /// through this relay by construction — `--proxy-bypass-list=<-loopback>`,
    /// no exceptions — so a refusal here cannot be routed around.
    ///
    /// See `blocklist.rs` for what it can and cannot match.
    pub fn blocking(mut self, list: std::sync::Arc<crate::blocklist::Blocklist>) -> Self {
        self.blocked = list;
        self
    }

    /// Bind on loopback only and serve until the returned handle is dropped.
    /// Port 0 asks the OS for a free port, which is what the launcher uses.
    /// The probe's address for the start page's link, once there is a port.
    fn probe_href(&self) -> Option<String> {
        self.port.get().map(|p| format!("http://127.0.0.1:{p}/{}/probe/", self.token))
    }

    /// How to name this profile's exit on the start page.
    ///
    /// Host and port only — never the credentials. The page is rendered inside
    /// the profile's own browser, where any site it later visits could read the
    /// document if something went wrong; a proxy password does not belong
    /// anywhere near that.
    fn upstream_label(&self) -> String {
        let (host, port, scheme) = match &self.upstream {
            Upstream::Http { host, port, tls, .. } => (host, port, if *tls { "https" } else { "http" }),
            Upstream::Socks5 { host, port, .. } => (host, port, "socks5"),
            // The peer's address is in the config the operator pasted and is
            // not a secret, but it is not reached through this struct — and
            // naming the exit is a courtesy, not a contract, so "wireguard" is
            // the honest answer rather than an address dug out for display.
            Upstream::WireGuard(..) => return "wireguard".to_string(),
            // The node's server is in its config, not a secret, but the kind
            // is what tells the operator which of their proxies this is.
            Upstream::Mihomo(m) => return format!("mihomo {}", m.node().kind()),
            Upstream::Route(plan) => return plan.label(),
            // Named on the start page in the plainest words available, because
            // this is the one mode where the answer to "where does this come
            // out" is "here", and an operator who forgot they ticked it should
            // learn so from the first tab rather than from a ban.
            Upstream::Direct => return "no proxy — this machine's own address".to_string(),
        };
        format!("{scheme}://{host}:{port}")
    }

    pub async fn serve(self, port: u16) -> anyhow::Result<(u16, tokio::task::JoinHandle<()>)> {
        let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).await?;
        let bound = listener.local_addr()?.port();
        let _ = self.port.set(bound);
        let this = Arc::new(self);

        let handle = tokio::spawn(async move {
            // 每条连接都持有中继及共享的 Mihomo。停止监听时一并取消，即使客户端只发了半个请求。
            let mut clients = tokio::task::JoinSet::new();
            loop {
                let accepted = tokio::select! {
                    _ = clients.join_next(), if !clients.is_empty() => continue,
                    result = listener.accept() => result,
                };
                let (client, _) = match accepted {
                    Ok(v) => v,
                    Err(e) => {
                        tracing::warn!(error = %e, "accept failed");
                        // Not straight back to accept: at EMFILE the pending
                        // connection stays queued, the listener stays ready,
                        // and the loop spins writing this line until a
                        // descriptor frees up.
                        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                        continue;
                    }
                };
                let this = Arc::clone(&this);
                clients.spawn(async move {
                    if let Err(e) = this.handle_client(client).await {
                        tracing::debug!(error = %e, "client session ended");
                    }
                });
            }
        });

        Ok((bound, handle))
    }

    /// 一条浏览器连接，从头到尾。每个请求都单独走一遍 `handle_request` 里的全部
    /// 规则：同一条连接上的第二个请求可能去往另一个主机。
    async fn handle_client(&self, mut client: TcpStream) -> Result<(), RelayError> {
        let _ = client.set_nodelay(true);
        let mut from_client = Vec::new();
        let mut kept = None;
        while let Some(raw) = next_request(&mut client, &mut from_client, &mut kept).await? {
            if !self.handle_request(&mut client, &raw, &mut from_client, &mut kept).await? {
                break;
            }
        }
        Ok(())
    }

    /// 上游或目标到不了时怎么告诉浏览器。之后连接总是关闭。
    ///
    /// 502 是一个真实的 HTTP 响应，所以 `fetch("http://127.0.0.1:1/", {mode:
    /// "no-cors"})` 会成功，而在 Chrome 里它抛 TypeError：任何页面一行代码就能
    /// 认出这个中继。因此页面自己发的明文请求什么都不回，直接关闭，浏览器得到
    /// 网络错误。以下情况仍回 502：
    ///
    /// - CONNECT：Chromium 不把隧道的失败响应交给页面，本来就是网络错误；
    /// - 用户打开的页面（`document_navigation`）：标签页上显示的是网关错误；
    /// - 检查代理用的中继（`allow_local`）：对面是我们自己的客户端，它读状态码。
    ///
    /// 不会引起无限重试：Chromium 只在「连接是复用的，且没收到响应头」时重发
    /// （HttpNetworkTransaction::ShouldResendRequest），每次重发都用掉一条旧连接，
    /// 换到新连接后再失败就报错。
    async fn refuse(&self, client: &mut TcpStream, method: &str, head: &str) {
        if method == "CONNECT" || self.allow_local || document_navigation(method, head) {
            let _ = client
                .write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
                .await;
        }
    }

    /// 处理一个请求。返回这条浏览器连接能否继续接收下一个请求。
    async fn handle_request(
        &self,
        client: &mut TcpStream,
        raw: &[u8],
        from_client: &mut Vec<u8>,
        kept: &mut Option<Kept>,
    ) -> Result<bool, RelayError> {
        let head = String::from_utf8_lossy(raw);
        let (method, target) = parse_request_line(&head).ok_or(RelayError::BadRequest)?;

        // The start page is answered here rather than fetched from anywhere.
        //
        // AdsPower opens a page on its own servers at launch, which tells the
        // vendor every time an operator starts a profile and from which exit.
        // Serving it from the relay keeps that entirely local: the check that
        // the proxy works happens inside the same component that provides the
        // proxy, and nothing about the launch leaves the machine.
        //
        // And answered ONLY on the tokened path. The first version answered
        // every request for `xiumbrowser.invalid`, which handed any page in the
        // profile a one-line test: `fetch("http://xiumbrowser.invalid/", {mode:
        // "no-cors"})` resolves here and throws in every real browser, whose
        // resolver has never heard of the name. With the token, a request
        // without it goes upstream like any other host and fails the way an
        // unresolvable name fails through any proxy — which is what a real
        // Chrome behind a real proxy does.
        if method != "CONNECT" {
            if let Some(route) = self.route(&target, &head) {
                let (status, content_type, body): (&str, &str, std::borrow::Cow<'static, str>) = match route {
                    Route::Start => (
                        "200 OK",
                        "text/html; charset=utf-8",
                        start_page(&self.upstream_label(), self.probe_href().as_deref()).into(),
                    ),
                    Route::Probe => ("200 OK", "text/html; charset=utf-8", PROBE_HTML.into()),
                    Route::ProbeJs => ("200 OK", "application/javascript; charset=utf-8", PROBE_JS.into()),
                    Route::ProbeSw => ("200 OK", "application/javascript; charset=utf-8", PROBE_SW.into()),
                    // The probe page offers to POST its dump to a collector;
                    // there is none here, and the page says so when told.
                    Route::Missing => ("404 Not Found", "text/plain; charset=utf-8", "".into()),
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\n\
                     Content-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                client.write_all(response.as_bytes()).await?;
                client.write_all(body.as_bytes()).await?;
                return Ok(false);
            }
        }

        // CONNECT is the HTTPS path and by far the common case.
        let (host, port) = if method == "CONNECT" {
            split_host_port(&target, 443).ok_or(RelayError::BadRequest)?
        } else {
            // Plain HTTP. Chromium sends an absolute URI to a proxy.
            absolute_uri_host(&target)
                .or_else(|| header_host(&head))
                .and_then(|h| split_host_port(&h, 80))
                .ok_or(RelayError::BadRequest)?
        };

        // Before dialling, and before anything is resolved: the CONNECT
        // carries a NAME, which is the only moment this decision can be made
        // on a name at all.
        //
        // 403 rather than 502: a blocked host is a decision, and reporting it
        // as a gateway failure would send whoever is debugging to look at the
        // proxy.
        if self.blocked.blocks(&host) {
            tracing::debug!(target = %host, "blocked by the profile's list");
            let _ = client
                .write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
                .await;
            return Ok(false);
        }

        // Nothing on this machine or its network is reachable from a profile.
        //
        // Measured 12.09.2026 from https://example.com inside a profile whose
        // upstream was a proxy on the same machine — which is what a VPN
        // client's local SOCKS port is: `fetch("http://127.0.0.1:35000/…")`
        // resolved, and a closed port threw. That is the agent's own API
        // announcing itself to any site that asks. The relay's tokened routes
        // were answered above; everything else aimed at loopback, link-local or
        // RFC 1918 space fails HERE, on the same path as an unreachable
        // upstream, so an open port and a closed one are indistinguishable.
        //
        // This catches what the browser asked for by address or by one of
        // the names for this machine. A public name that resolves to a local
        // address is caught where names are resolved: `dial`, Direct.
        //
        // Except what the profile's own lists put there in as many words: a
        // `@local` entry (xiumbrowser_shared::domains, "The local network").
        let local = self.blocked.reached_locally(&host);
        // And one more exception: the browser itself going to a page on this
        // machine, which is how a desktop app or CLI signs in (RFC 8252): it
        // opens the provider's login page, and the provider sends the browser
        // back to `http://localhost:<port>/…?code=…`, where the app listens.
        // Refused, the login never finishes (tester, 18.11.2026: "in a normal
        // browser it works, in XiumBrowser it does not"). See `loopback_navigation`
        // for why a page still cannot use it to look at this machine.
        let loopback_nav = !local && method != "CONNECT" && loopback_navigation(&method, &host, &head);
        if !local && !loopback_nav && !self.allow_local && is_local_target(&host) {
            tracing::debug!(target = %host, "local address refused");
            self.refuse(client, &method, &head).await;
            return Ok(false);
        }

        // 拨号之前先校验：分界有歧义的请求不该让上游看到任何东西。
        let request = if method == "CONNECT" {
            None
        } else {
            let mut request = Request::from_browser(raw)?;
            if loopback_nav {
                // One request, then the connection ends: a local app gets the
                // single exchange it expects, and nothing of ours lingers on it.
                // 协议切换也一并放弃：切换之后的字节就不再受这里的规则约束了。
                request.head = connection_close(&request.head);
                request.close = true;
                request.upgrade = false;
            }
            Some(request)
        };

        // 主机或端口变了，旧的上游连接就地丢弃：它通向另一个源站。
        let reusable = kept
            .take()
            .filter(|k| request.is_some() && !loopback_nav && k.port == port && k.host.eq_ignore_ascii_case(&host));

        // Kill-switch lives here: a failure to reach upstream produces an error
        // response, never a direct connection. And a local host that cannot be
        // reached locally is refused too, never handed to the proxy.
        let dialled = if let Some(k) = reusable {
            Ok(k.conn)
        } else if local {
            dial_local(&host, port).await
        } else if loopback_nav {
            dial_loopback(&host, port).await
        } else {
            self.dial(&host, port).await
        };
        let mut upstream = match dialled {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!(target = %host, local, error = %e, "upstream failed — refusing, not falling back");
                self.refuse(client, &method, &head).await;
                return Err(e);
            }
        };

        let after = match request {
            None => {
                client
                    .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    .await?;
                After::Upgraded
            }
            Some(request) => {
                upstream.set_nodelay();
                exchange(client, from_client, &mut upstream, request).await?
            }
        };
        match after {
            After::Keep => {
                *kept = Some(Kept { host, port, conn: upstream });
                Ok(true)
            }
            After::Close => Ok(false),
            // 从这里起两边说的不再是 HTTP（隧道，或者 101 之后）。
            After::Upgraded => {
                if !from_client.is_empty() {
                    upstream.write_all(from_client).await?;
                    upstream.flush().await?;
                }
                tokio::io::copy_bidirectional(client, &mut upstream).await?;
                Ok(false)
            }
        }
    }

    /// `pub(crate)` for `diagnose`, which wants to fail exactly where a
    /// profile would fail, for the same reason.
    pub(crate) async fn dial(&self, host: &str, port: u16) -> Result<Conn, RelayError> {
        match &self.upstream {
            Upstream::Http {
                host: phost,
                port: pport,
                auth,
                tls: true,
            } => {
                let s = connect_upstream(phost, *pport).await?;
                let mut s = handshake("HTTPS", tls_to_proxy(s, phost)).await?;
                awaiting_tunnel(
                    self.tunnel_timeout,
                    host,
                    port,
                    http_connect(&mut s, host, port, auth.as_ref()),
                )
                .await?;
                Ok(Conn::Tls(Box::new(s)))
            }
            Upstream::Http {
                host: phost,
                port: pport,
                auth,
                tls: false,
            } => {
                let mut s = connect_upstream(phost, *pport).await?;
                awaiting_tunnel(
                    self.tunnel_timeout,
                    host,
                    port,
                    http_connect(&mut s, host, port, auth.as_ref()),
                )
                .await?;
                Ok(Conn::Tcp(s))
            }
            Upstream::Socks5 {
                host: phost,
                port: pport,
                auth,
            } => {
                let mut s = connect_upstream(phost, *pport).await?;
                socks5_connect(&mut s, host, port, auth.as_ref(), self.tunnel_timeout).await?;
                Ok(Conn::Tcp(s))
            }
            // Mihomo on loopback, started for this node if it is not running.
            // A node that refuses the connection comes back as Mihomo's
            // SOCKS5 failure, so the kill switch is the same 502.
            Upstream::Mihomo(shared) => {
                let socks = shared.socks().await.map_err(|e| RelayError::ConnectRejected {
                    target: format!("{host}:{port}"),
                    reason: format!("{e:#}"),
                })?;
                let auth = Credentials { username: socks.username, password: socks.password };
                let mut s = connect_upstream("127.0.0.1", socks.port).await?;
                socks5_connect(&mut s, host, port, Some(&auth), self.tunnel_timeout).await?;
                Ok(Conn::Tcp(s))
            }
            // No handshake: there is no proxy to greet. But this is the one
            // upstream that resolves names HERE, so it is where a name that
            // resolves to this machine or its network has to be caught.
            //
            // Measured 20.10.2026 with the 155 core behind a direct relay:
            // from https://example.com, `fetch("https://192-168-0-108.sslip.io:8443/")`
            // opened a connection to 192.168.0.108 — a public DNS name that
            // answers with a private address — while the same address as a
            // literal was refused above. Resolved once, checked, and dialled
            // at what was checked, so a name cannot answer public for the
            // check and private for the connection.
            //
            // Not done for an HTTP or SOCKS5 upstream, even one listening on
            // this machine (a VPN client's local SOCKS port), whose resolver
            // may well be this machine's too. Asking here would send the name
            // of every site the profile opens to the OS resolver, which is
            // leak 4 at the top of this file, and the answer could differ
            // from the one the proxy acts on anyway. That case stays open;
            // `diagnose` at least flags such a proxy ("proxy_is_local").
            Upstream::Direct => {
                let addrs = resolve_here(host, port).await?;
                if !self.allow_local {
                    if let Some(a) = addrs.iter().find(|a| is_local_ip(a.ip())) {
                        return Err(RelayError::ConnectRejected {
                            target: host.to_string(),
                            reason: format!(
                                "resolves to {}, an address on this machine or its network",
                                a.ip()
                            ),
                        });
                    }
                }
                Ok(Conn::Tcp(connect_resolved(host, port, &addrs).await?))
            }
            // 双跳线路：逐阶段建立，任一阶段失败即返回带阶段的错误，由调用方回 502。
            Upstream::Route(plan) => {
                Box::pin(dial_route(plan, host, port, self.tunnel_timeout, &mut |_, _| {})).await
            }
            Upstream::WireGuard(stack, os) => {
                // Resolved INSIDE the tunnel. Doing it out here would hand this
                // machine's resolver the name of every site the profile is
                // about to open — which is the leak, whatever carries the bytes
                // afterwards.
                let addr = stack
                    .resolve(host)
                    .await
                    .map_err(|e| RelayError::ConnectRejected {
                        target: host.to_string(),
                        reason: e.to_string(),
                    })?;
                let stream = stack
                    .dial(std::net::SocketAddr::new(addr, port), *os)
                    .await
                    .map_err(|e| RelayError::ConnectRejected {
                        target: format!("{host}:{port}"),
                        reason: e.to_string(),
                    })?;
                Ok(Conn::Tunnel(stream))
            }
        }
    }
}

impl Upstream {
    /// The persona this upstream carries, for the one kind where the machine's
    /// TCP is ours to shape. Through a proxy the site's TCP peer is the proxy
    /// server, so there is nothing to say and this changes nothing.
    pub fn for_os(self, os: crate::syn_shape::Os) -> Upstream {
        match self {
            Upstream::WireGuard(shared, _) => Upstream::WireGuard(shared, os),
            other => other,
        }
    }
}

/// An HTTP client whose requests leave the way a profile's do: through a relay
/// of its own over `upstream`, so through `socks5_connect` / `http_connect`.
///
/// For the proxy check and the exit lookups. They used to hand the proxy URL to
/// reqwest, whose SOCKS5 client (hyper-util) is a second implementation and a
/// stricter one: it refuses a login reply whose version byte is not 1 and a
/// CONNECT reply whose reserved byte is not 0, both of which this relay and
/// curl take. A tester's residential SOCKS5 proxy (13.10.2026) passed curl from
/// his machine, US exit, while the check said "SOCKS error: failed parsing
/// server response". A check that disagrees with the browser it is checking
/// for is wrong either way, so now there is one implementation.
///
/// The relay stops when this is dropped.
pub struct Via {
    client: reqwest::Client,
    task: tokio::task::JoinHandle<()>,
}

impl Via {
    pub fn client(&self) -> &reqwest::Client {
        &self.client
    }
}

impl Drop for Via {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub async fn via(upstream: Upstream, timeout: std::time::Duration) -> anyhow::Result<Via> {
    let (port, task) = Relay::new(upstream).reaching_local().serve(0).await?;
    let client = reqwest::Client::builder()
        .proxy(reqwest::Proxy::all(format!("http://127.0.0.1:{port}"))?)
        .timeout(timeout)
        // 复用进程内的 TLS 配置，免得每次都重读系统根证书（见 https_client_tls）。
        .use_preconfigured_tls(https_client_tls())
        .build()?;
    Ok(Via { client, task })
}

/// A loopback proxy address that leaves through `upstream`, for a caller that
/// builds its own client. reqwest speaks HTTP and SOCKS proxies but not
/// WireGuard; the relay speaks all three, so a client pointed here does too.
/// The relay stops when the guard is dropped.
pub async fn loopback(upstream: Upstream) -> anyhow::Result<(String, Loopback)> {
    let (port, task) = Relay::new(upstream).reaching_local().serve(0).await?;
    Ok((format!("http://127.0.0.1:{port}"), Loopback(task)))
}

pub struct Loopback(tokio::task::JoinHandle<()>);

impl Drop for Loopback {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Why a request through [`via`] failed, in the relay's own words: the relay
/// answers a failed upstream with a bare 502, so the cause is asked for again
/// with the same handshake, to the same target.
pub async fn explain(upstream: Upstream, endpoint: &str) -> Option<RelayError> {
    let url = reqwest::Url::parse(endpoint).ok()?;
    let host = url.host_str()?.to_string();
    let port = url.port_or_known_default()?;
    let mut relay = Relay::new(upstream).reaching_local();
    // Inside the twenty seconds below, so a CONNECT the proxy never answers
    // still comes back as a sentence rather than as nothing.
    relay.tunnel_timeout = HANDSHAKE_TIMEOUT;
    match tokio::time::timeout(std::time::Duration::from_secs(20), relay.dial(&host, port)).await {
        Ok(Err(e)) => Some(e),
        _ => None,
    }
}

/// Did the far end hang up rather than answer?
///
/// Measured against a real SOCKS5 server sent an HTTP CONNECT: it closes
/// without a word, and the close arrives as a reset on the write rather than as
/// an end-of-file on the read — so both spellings have to count, or the test
/// passes on one machine and not on another.
fn hung_up(e: &io::Error) -> bool {
    matches!(
        e.kind(),
        io::ErrorKind::ConnectionReset
            | io::ErrorKind::ConnectionAborted
            | io::ErrorKind::BrokenPipe
            | io::ErrorKind::UnexpectedEof
    )
}

/// Open the socket to the proxy itself, within [`CONNECT_TIMEOUT`].
///
/// A timeout is reported as an `io::Error` of kind `TimedOut` rather than as a
/// variant of its own, because `diagnose::classify_io` already turns that kind
/// into the sentence an operator needs and a second spelling of the same fact
/// would be a second place to keep in step.
async fn connect_upstream(host: &str, port: u16) -> Result<TcpStream, RelayError> {
    match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect((host, port))).await {
        Ok(Ok(s)) => Ok(s),
        Ok(Err(e)) => Err(RelayError::UpstreamUnreachable(e)),
        Err(_) => Err(RelayError::UpstreamUnreachable(io::Error::new(
            io::ErrorKind::TimedOut,
            format!(
                "{host}:{port} did not complete a connection within {} s",
                CONNECT_TIMEOUT.as_secs()
            ),
        ))),
    }
}

/// A host a `@local` list names, dialled from this machine.
///
/// Resolved by this machine's resolver, because that is the point: a tailnet
/// name exists only in MagicDNS (100.100.100.100), and an office name only in
/// the office DNS. Resolved ONCE and dialled at what came back, so a name
/// cannot answer private for the check and public for the connection.
///
/// Every address must be private (`is_private_network`, which leaves out
/// loopback and link-local). One public address among them and nothing is
/// dialled: that is a public name, or a machine outside the network it lives
/// in, and either way the connection would leave from the real address.
async fn dial_local(host: &str, port: u16) -> Result<Conn, RelayError> {
    let addrs = resolve_here(host, port).await?;
    if !addrs.iter().all(|a| xiumbrowser_shared::domains::is_private_network(a.ip())) {
        return Err(RelayError::ConnectRejected {
            target: host.to_string(),
            reason: format!(
                "named in a @local list, but resolves to {addrs:?} here — not a private address, \
                 so it is neither dialled from this machine nor sent to the proxy"
            ),
        });
    }
    Ok(Conn::Tcp(connect_resolved(host, port, &addrs).await?))
}

/// This machine's resolver, within [`CONNECT_TIMEOUT`]. Only for the two
/// paths that dial from here: no proxy, and `@local` hosts.
async fn resolve_here(host: &str, port: u16) -> Result<Vec<SocketAddr>, RelayError> {
    let addrs: Vec<SocketAddr> = tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::lookup_host((host, port)))
        .await
        .map_err(|_| timed_out(host, port, "resolve"))?
        .map_err(RelayError::UpstreamUnreachable)?
        .collect();
    if addrs.is_empty() {
        return Err(RelayError::UpstreamUnreachable(io::Error::new(
            io::ErrorKind::NotFound,
            format!("{host} resolved to no address"),
        )));
    }
    Ok(addrs)
}

/// Connect to addresses already resolved and checked — never the name again.
async fn connect_resolved(host: &str, port: u16, addrs: &[SocketAddr]) -> Result<TcpStream, RelayError> {
    match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addrs)).await {
        Ok(Ok(s)) => Ok(s),
        Ok(Err(e)) => Err(RelayError::UpstreamUnreachable(e)),
        Err(_) => Err(timed_out(host, port, "connect")),
    }
}

fn timed_out(host: &str, port: u16, what: &str) -> RelayError {
    RelayError::UpstreamUnreachable(io::Error::new(
        io::ErrorKind::TimedOut,
        format!("{host}:{port} did not {what} within {} s", CONNECT_TIMEOUT.as_secs()),
    ))
}

/// Run a proxy handshake within [`HANDSHAKE_TIMEOUT`], and read silence as an
/// answer about what the far end is.
async fn handshake<T>(
    expected: &'static str,
    f: impl std::future::Future<Output = Result<T, RelayError>>,
) -> Result<T, RelayError> {
    match tokio::time::timeout(HANDSHAKE_TIMEOUT, f).await {
        Ok(r) => r,
        Err(_) => Err(RelayError::WrongProtocol {
            expected,
            saw: format!(
                "it took the connection and then said nothing for {} s. A proxy of another \
                 kind behaves exactly like this — it is still waiting for the protocol it \
                 does speak",
                HANDSHAKE_TIMEOUT.as_secs()
            ),
        }),
    }
}

/// Wait for the proxy to answer a CONNECT to `host:port`, within `limit`.
///
/// Silence here says the proxy has not reached the site yet, not what kind of
/// proxy it is: the greeting, where silence does say that, is behind
/// [`handshake`]. An HTTP CONNECT has no greeting before it, so for HTTP the
/// sentence leaves both readings open.
async fn awaiting_tunnel<T>(
    limit: std::time::Duration,
    host: &str,
    port: u16,
    f: impl std::future::Future<Output = Result<T, RelayError>>,
) -> Result<T, RelayError> {
    match tokio::time::timeout(limit, f).await {
        Ok(r) => r,
        Err(_) => Err(RelayError::ConnectRejected {
            target: format!("{host}:{port}"),
            reason: format!(
                "no answer within {} s. The proxy took the request and did not reach the site \
                 in that time (or it does not speak the protocol its address claims)",
                limit.as_secs()
            ),
        }),
    }
}

/// What a dial produced.
///
/// Two shapes, because a proxy hands back a socket and a tunnel hands back one
/// end of a duplex. Everything downstream only ever calls
/// stream traits — so this exists solely to give
/// the two a common name, rather than to add behaviour.
pub enum Conn {
    Tcp(TcpStream),
    /// An `https://` proxy: the CONNECT tunnel inside a TLS session with it.
    Tls(Box<tokio_rustls::client::TlsStream<TcpStream>>),
    Tunnel(tokio::io::DuplexStream),
    /// 双跳线路：出口的 TLS 会话套在入口的 TLS 会话里。
    Chain(Box<ChainStream>),
}

/// 双跳线路建立后的流：外层是与入口的 TLS，内层是经入口隧道与出口的 TLS。
pub type ChainStream = tokio_rustls::client::TlsStream<tokio_rustls::client::TlsStream<TcpStream>>;

impl Conn {
    /// Chrome 对自己的套接字都关掉 Nagle。隧道那一种没有本机套接字。
    fn set_nodelay(&self) {
        let tcp = match self {
            Conn::Tcp(s) => s,
            Conn::Tls(s) => s.get_ref().0,
            Conn::Chain(s) => s.get_ref().0.get_ref().0,
            Conn::Tunnel(_) => return,
        };
        let _ = tcp.set_nodelay(true);
    }
}

impl tokio::io::AsyncRead for Conn {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Conn::Tcp(s) => std::pin::Pin::new(s).poll_read(cx, buf),
            Conn::Tls(s) => std::pin::Pin::new(s.as_mut()).poll_read(cx, buf),
            Conn::Tunnel(s) => std::pin::Pin::new(s).poll_read(cx, buf),
            Conn::Chain(s) => std::pin::Pin::new(s.as_mut()).poll_read(cx, buf),
        }
    }
}

impl tokio::io::AsyncWrite for Conn {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Conn::Tcp(s) => std::pin::Pin::new(s).poll_write(cx, buf),
            Conn::Tls(s) => std::pin::Pin::new(s.as_mut()).poll_write(cx, buf),
            Conn::Tunnel(s) => std::pin::Pin::new(s).poll_write(cx, buf),
            Conn::Chain(s) => std::pin::Pin::new(s.as_mut()).poll_write(cx, buf),
        }
    }
    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Conn::Tcp(s) => std::pin::Pin::new(s).poll_flush(cx),
            Conn::Tls(s) => std::pin::Pin::new(s.as_mut()).poll_flush(cx),
            Conn::Tunnel(s) => std::pin::Pin::new(s).poll_flush(cx),
            Conn::Chain(s) => std::pin::Pin::new(s.as_mut()).poll_flush(cx),
        }
    }
    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Conn::Tcp(s) => std::pin::Pin::new(s).poll_shutdown(cx),
            Conn::Tls(s) => std::pin::Pin::new(s.as_mut()).poll_shutdown(cx),
            Conn::Tunnel(s) => std::pin::Pin::new(s).poll_shutdown(cx),
            Conn::Chain(s) => std::pin::Pin::new(s.as_mut()).poll_shutdown(cx),
        }
    }
}

// ---------------------------------------------------------------------------
// Which protocol an address speaks
// ---------------------------------------------------------------------------

/// How long each probe in [`sniff_kind`] may take, connect included.
const SNIFF_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// How long to keep waiting for the second probe once the first has said yes.
///
/// Not the full timeout: the common case is an HTTP proxy that answered its
/// CONNECT at once and is sitting on the SOCKS5 greeting waiting for a request
/// line, and that silence is already the answer. Long enough for a port that
/// speaks both to say so from the far side of the world.
const SNIFF_GRACE: std::time::Duration = std::time::Duration::from_millis(1500);

/// `http` or `socks5`, when exactly one of them answers at this address.
///
/// For a pasted `host:port:user:pass`, which names no protocol. The form used
/// to keep whichever type button was pressed, SOCKS5 by default, and an HTTP
/// proxy saved as SOCKS5 looks exactly like a dead one — measured 23.09.2026 on
/// an operator's proxy that curl reached in a second as HTTP and not at all as
/// SOCKS5, and which he had been told was "off".
///
/// Two greetings, side by side, each on its own socket, and neither carries the
/// credentials: whether the far end is SOCKS5 or HTTP is decided by the first
/// bytes it sends back, before any login. The CONNECT names a reserved `.invalid`
/// host, so an open proxy is not asked to reach anybody real.
///
/// `None` when neither answers (dead, filtered, or something else) and when
/// both do (a port that speaks both, which several providers run): in both
/// cases the button the operator pressed is better information than a guess.
pub async fn sniff_kind(host: &str, port: u16) -> Option<&'static str> {
    sniff_kind_within(host, port, SNIFF_TIMEOUT, SNIFF_GRACE).await
}

async fn sniff_kind_within(
    host: &str,
    port: u16,
    limit: std::time::Duration,
    grace: std::time::Duration,
) -> Option<&'static str> {
    // A probe that runs out of time said no.
    let http = tokio::time::timeout(limit, answers_http(host, port));
    let socks = tokio::time::timeout(limit, answers_socks5(host, port));
    tokio::pin!(http, socks);

    let (first_http, first) = tokio::select! {
        h = &mut http => (true, h.unwrap_or(false)),
        s = &mut socks => (false, s.unwrap_or(false)),
    };
    // A yes from the first shortens the wait for the second; a no does not,
    // because then the second is the only evidence there is.
    let wait = if first { grace } else { limit };
    let second = if first_http {
        tokio::time::timeout(wait, &mut socks).await
    } else {
        tokio::time::timeout(wait, &mut http).await
    };
    let second = matches!(second, Ok(Ok(true)));
    let (h, s) = if first_http { (first, second) } else { (second, first) };
    match (h, s) {
        (true, false) => Some("http"),
        (false, true) => Some("socks5"),
        _ => None,
    }
}

/// Does the far end answer a CONNECT with an HTTP status line? Any status: a
/// 407 asking for the password is as much an HTTP proxy as a 200.
async fn answers_http(host: &str, port: u16) -> bool {
    let Ok(mut s) = TcpStream::connect((host, port)).await else { return false };
    let req = b"CONNECT example.invalid:443 HTTP/1.1\r\nHost: example.invalid:443\r\n\r\n";
    if s.write_all(req).await.is_err() {
        return false;
    }
    let mut head = [0u8; 5];
    s.read_exact(&mut head).await.is_ok() && &head == b"HTTP/"
}

/// Does the far end answer a SOCKS5 greeting with a SOCKS5 method choice?
/// Offers no-auth and username/password, as the relay does, and stops there.
async fn answers_socks5(host: &str, port: u16) -> bool {
    let Ok(mut s) = TcpStream::connect((host, port)).await else { return false };
    if s.write_all(&[0x05, 0x02, 0x00, 0x02]).await.is_err() {
        return false;
    }
    let mut resp = [0u8; 2];
    s.read_exact(&mut resp).await.is_ok() && resp[0] == 0x05 && matches!(resp[1], 0x00 | 0x02 | 0xff)
}

// ---------------------------------------------------------------------------
// SOCKS5 (RFC 1928 + RFC 1929)
// ---------------------------------------------------------------------------

/// The greeting and login within [`HANDSHAKE_TIMEOUT`], where silence means
/// the far end is not a SOCKS5 server; then the CONNECT within `tunnel`, where
/// it means the proxy has not reached the site yet.
async fn socks5_connect(
    s: &mut TcpStream,
    host: &str,
    port: u16,
    auth: Option<&Credentials>,
    tunnel: std::time::Duration,
) -> Result<(), RelayError> {
    handshake("SOCKS5", socks5_greet(s, auth)).await?;
    awaiting_tunnel(tunnel, host, port, socks5_request(s, host, port)).await
}

async fn socks5_greet(s: &mut TcpStream, auth: Option<&Credentials>) -> Result<(), RelayError> {
    // Greeting. Offer no-auth and username/password.
    let methods: &[u8] = if auth.is_some() { &[0x00, 0x02] } else { &[0x00] };
    let mut greeting = vec![0x05, methods.len() as u8];
    greeting.extend_from_slice(methods);
    s.write_all(&greeting).await?;

    let mut resp = [0u8; 2];
    if let Err(e) = s.read_exact(&mut resp).await {
        if hung_up(&e) {
            return Err(RelayError::WrongProtocol {
                expected: "SOCKS5",
                saw: "it closed the connection without answering the greeting. A proxy of \
                      another kind does this — try http://"
                    .to_string(),
            });
        }
        return Err(e.into());
    }
    if resp[0] != 0x05 {
        // This used to be AuthRejected, which is the wrong sentence for it: a
        // version byte that is not 5 says the far end is not a SOCKS5 server,
        // and nothing at all about the password. `H` is the common case —
        // an HTTP proxy replying `HTTP/1.1 400` to a greeting it could not
        // parse — and naming it turns the fix into a dropdown.
        return Err(RelayError::WrongProtocol {
            expected: "SOCKS5",
            saw: if resp[0] == b'H' {
                "it answered in HTTP. This is an HTTP proxy — address it as http://".to_string()
            } else {
                format!("it answered 0x{:02x} where a SOCKS5 version byte belongs", resp[0])
            },
        });
    }

    match resp[1] {
        0x00 => {}
        0x02 => {
            let c = auth.ok_or(RelayError::AuthRejected)?;
            let mut req = vec![0x01, c.username.len() as u8];
            req.extend_from_slice(c.username.as_bytes());
            req.push(c.password.len() as u8);
            req.extend_from_slice(c.password.as_bytes());
            s.write_all(&req).await?;

            let mut ar = [0u8; 2];
            s.read_exact(&mut ar).await?;
            if ar[1] != 0x00 {
                return Err(RelayError::AuthRejected);
            }
        }
        0xff if auth.is_some() => return Err(RelayError::NoLoginAccepted),
        _ => return Err(RelayError::AuthRejected),
    }
    Ok(())
}

async fn socks5_request(s: &mut TcpStream, host: &str, port: u16) -> Result<(), RelayError> {
    // CONNECT with ATYP=domain. Sending the hostname rather than an address is
    // what makes this SOCKS5h: the proxy resolves, so DNS never leaks locally.
    let host_bytes = host.as_bytes();
    if host_bytes.len() > 255 {
        return Err(RelayError::BadRequest);
    }
    let mut req = vec![0x05, 0x01, 0x00, 0x03, host_bytes.len() as u8];
    req.extend_from_slice(host_bytes);
    req.extend_from_slice(&port.to_be_bytes());
    s.write_all(&req).await?;

    let mut head = [0u8; 4];
    s.read_exact(&mut head).await?;
    if head[1] != 0x00 {
        return Err(RelayError::ConnectRejected {
            target: format!("{host}:{port}"),
            reason: socks5_reply_reason(head[1]).to_string(),
        });
    }

    // Consume the bound address so the stream is positioned at payload.
    match head[3] {
        0x01 => {
            let mut skip = [0u8; 4 + 2];
            s.read_exact(&mut skip).await?;
        }
        0x03 => {
            let mut len = [0u8; 1];
            s.read_exact(&mut len).await?;
            let mut skip = vec![0u8; len[0] as usize + 2];
            s.read_exact(&mut skip).await?;
        }
        0x04 => {
            let mut skip = [0u8; 16 + 2];
            s.read_exact(&mut skip).await?;
        }
        _ => return Err(RelayError::BadRequest),
    }

    Ok(())
}

/// The one sentence for "this is not an HTTP proxy", in the three places that
/// reach that conclusion.
fn wrong_http() -> RelayError {
    RelayError::WrongProtocol {
        expected: "HTTP",
        saw: "it closed the connection without answering. A SOCKS proxy does this with an \
              HTTP request — address it as socks5://"
            .to_string(),
    }
}

fn socks5_reply_reason(code: u8) -> &'static str {
    match code {
        0x01 => "general SOCKS server failure",
        0x02 => "connection not allowed by ruleset",
        0x03 => "network unreachable",
        0x04 => "host unreachable",
        0x05 => "connection refused",
        0x06 => "TTL expired",
        0x07 => "command not supported",
        0x08 => "address type not supported",
        _ => "unknown",
    }
}

// ---------------------------------------------------------------------------
// TLS to an https:// proxy
// ---------------------------------------------------------------------------

/// One client config for every https:// proxy in the process: reading the
/// system's trusted roots costs tens of milliseconds, too much per tab.
///
/// The system's roots, as the proxy check's own client uses (reqwest with
/// `rustls-tls-native-roots`), so a proxy the check trusts is one the profile
/// trusts. `ring`, as everywhere else in the tree: aws-lc would bring a C
/// toolchain into the Windows build. ALPN says http/1.1, as curl does, because
/// what follows is a CONNECT and nothing else.
fn proxy_tls_config() -> Arc<tokio_rustls::rustls::ClientConfig> {
    use tokio_rustls::rustls;
    static CONFIG: std::sync::OnceLock<Arc<rustls::ClientConfig>> = std::sync::OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let found = rustls_native_certs::load_native_certs();
            for e in &found.errors {
                tracing::warn!(error = %e, "a trusted root could not be read");
            }
            let mut roots = rustls::RootCertStore::empty();
            let (added, ignored) = roots.add_parsable_certificates(found.certs);
            // And Mozilla's: Windows holds only the roots it has needed so far
            // (agent/Cargo.toml).
            roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            tracing::debug!(added, ignored, "trusted roots for https:// proxies");
            let mut config = rustls::ClientConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .expect("ring supports TLS 1.2 and 1.3")
            .with_root_certificates(roots)
            .with_no_client_auth();
            config.alpn_protocols = vec![b"http/1.1".to_vec()];
            Arc::new(config)
        })
        .clone()
}

/// reqwest 客户端用的 TLS 配置，整个进程只读一次系统根证书。
///
/// `rustls-tls-native-roots` 的 reqwest 每次 `build()` 都会重新读取系统根证书
/// （macOS 上要走钥匙串），实测 debug 构建每次 110-150 ms；启动 profile 时的出口
/// 查询每次都新建一个客户端，这段时间全算在「打开」上。这里按 reqwest 自己的
/// 默认值搭一份（ring、TLS 1.2/1.3、系统根证书、SNI、ALPN h2 + http/1.1），
/// 信任的根与原来完全相同，只是不再重复读取。
pub fn https_client_tls() -> tokio_rustls::rustls::ClientConfig {
    use tokio_rustls::rustls;
    static CONFIG: std::sync::OnceLock<rustls::ClientConfig> = std::sync::OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let found = rustls_native_certs::load_native_certs();
            for e in &found.errors {
                tracing::warn!(error = %e, "a trusted root could not be read");
            }
            let mut roots = rustls::RootCertStore::empty();
            let (added, ignored) = roots.add_parsable_certificates(found.certs);
            tracing::debug!(added, ignored, "trusted roots for the agent's own https requests");
            let mut config = rustls::ClientConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .expect("ring supports TLS 1.2 and 1.3")
            .with_root_certificates(roots)
            .with_no_client_auth();
            config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
            config
        })
        .clone()
}

/// Open the TLS session with an https:// proxy, and name what went wrong in
/// terms of the dropdown when it was not a TLS proxy at all.
async fn tls_to_proxy(
    s: TcpStream,
    host: &str,
) -> Result<tokio_rustls::client::TlsStream<TcpStream>, RelayError> {
    tls_to_proxy_with(s, host, proxy_tls_config()).await
}

/// The roots as a parameter, for the tests' own CA.
async fn tls_to_proxy_with<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    s: S,
    host: &str,
    config: Arc<tokio_rustls::rustls::ClientConfig>,
) -> Result<tokio_rustls::client::TlsStream<S>, RelayError> {
    use tokio_rustls::rustls::pki_types::ServerName;
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    let name = ServerName::try_from(bare.to_string())
        .map_err(|_| RelayError::ProxyTls(format!("{host} is not a name a certificate can be checked against")))?;
    tokio_rustls::TlsConnector::from(config)
        .connect(name, s)
        .await
        .map_err(|e| tls_failure(&e))
}

fn tls_failure(e: &io::Error) -> RelayError {
    use tokio_rustls::rustls::Error as Tls;
    match e.get_ref().and_then(|inner| inner.downcast_ref::<Tls>()) {
        // The first bytes back were not a TLS record. In practice that is
        // "HTTP/1.1 400 Bad Request": a plain HTTP proxy that read the
        // ClientHello as a request line, the "HTTPS proxy" of many sellers.
        Some(Tls::InvalidMessage(_)) => RelayError::WrongProtocol {
            expected: "HTTPS",
            saw: "it answered in plain text, not TLS. Many proxies sold as \"HTTPS\" are \
                  ordinary HTTP proxies: address it as http://"
                .to_string(),
        },
        Some(Tls::InvalidCertificate(why)) => RelayError::ProxyCertificate(format!("{why:?}")),
        Some(other) => RelayError::ProxyTls(other.to_string()),
        // A SOCKS5 server, and some HTTP proxies, hang up on a ClientHello
        // without a word.
        None if hung_up(e) => RelayError::WrongProtocol {
            expected: "HTTPS",
            saw: "it closed the connection when TLS began. Many proxies sold as \"HTTPS\" are \
                  ordinary HTTP proxies: address it as http:// (or socks5:// for a SOCKS proxy)"
                .to_string(),
        },
        None => RelayError::ProxyTls(e.to_string()),
    }
}

// ---------------------------------------------------------------------------
// 双跳线路（R9 实验）
// ---------------------------------------------------------------------------

/// 线路两跳共用的 TLS 配置：与单跳 https:// 代理同一份系统根证书。
///
/// 测试构建换成只信任仓库内测试 CA 的配置，好让进程内的两个测试 HTTPS 代理通过
/// 校验；单跳代理的测试仍用系统根证书（它们验证的正是测试 CA 不被信任）。
fn route_tls_config() -> Arc<tokio_rustls::rustls::ClientConfig> {
    #[cfg(test)]
    {
        test_ca_client_config()
    }
    #[cfg(not(test))]
    {
        proxy_tls_config()
    }
}

/// 只信任 `testdata/proxy-tls/ca.pem` 的客户端配置（测试专用）。
#[cfg(test)]
pub(crate) fn test_ca_client_config() -> Arc<tokio_rustls::rustls::ClientConfig> {
    use tokio_rustls::rustls::pki_types::{pem::PemObject, CertificateDer};
    let mut roots = tokio_rustls::rustls::RootCertStore::empty();
    roots
        .add(CertificateDer::from_pem_slice(include_bytes!("../testdata/proxy-tls/ca.pem")).unwrap())
        .unwrap();
    let mut c = tokio_rustls::rustls::ClientConfig::builder_with_provider(Arc::new(
        tokio_rustls::rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_root_certificates(roots)
    .with_no_client_auth();
    c.alpn_protocols = vec![b"http/1.1".to_vec()];
    Arc::new(c)
}

/// 把某一阶段的内层错误归到 [`RouteFault`]，细节只保留错误自身的文字（不含凭据）。
fn route_error(stage: RouteStage, e: RelayError) -> RelayError {
    let fault = match &e {
        RelayError::UpstreamUnreachable(io) if io.kind() == io::ErrorKind::TimedOut => RouteFault::Timeout,
        RelayError::UpstreamUnreachable(_) => RouteFault::Unreachable,
        RelayError::AuthRejected | RelayError::NoLoginAccepted => RouteFault::AuthRejected,
        RelayError::ProxyCertificate(_) => RouteFault::Certificate,
        RelayError::ProxyTls(_) => RouteFault::Tls,
        RelayError::WrongProtocol { .. } => RouteFault::WrongProtocol,
        RelayError::ConnectRejected { .. } => RouteFault::Refused,
        RelayError::Io(io) if io.kind() == io::ErrorKind::TimedOut => RouteFault::Timeout,
        RelayError::Io(_) | RelayError::BadRequest => RouteFault::Io,
        // 内层不会再出现线路错误；保守地原样保留。
        RelayError::Route { .. } => return e,
    };
    RelayError::Route { stage, fault, detail: e.to_string() }
}

/// 某一阶段限时；超时就是这一阶段的 `Timeout`，不再借用「协议不对」之类的推断。
async fn route_step<T>(
    stage: RouteStage,
    limit: std::time::Duration,
    f: impl std::future::Future<Output = Result<T, RelayError>>,
) -> Result<T, RelayError> {
    match tokio::time::timeout(limit, f).await {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => Err(route_error(stage, e)),
        Err(_) => Err(RelayError::Route {
            stage,
            fault: RouteFault::Timeout,
            detail: format!("{} did not finish within {} s", stage.code(), limit.as_secs()),
        }),
    }
}

/// 按固定顺序建立双跳连接，每完成一个阶段回调一次（阶段、耗时）。
///
/// Mihomo 的本机 SOCKS 只接收出口地址；目标域名始终交给第二跳解析。
async fn dial_route(
    plan: &RoutePlan,
    host: &str,
    port: u16,
    tunnel: std::time::Duration,
    on_stage: &mut (dyn FnMut(RouteStage, std::time::Duration) + Send),
) -> Result<Conn, RelayError> {
    let (entry, exit, tls) = match plan {
        RoutePlan::HttpsPair { entry, exit, tls } => (entry, exit, tls),
        RoutePlan::Mihomo { entry, exit, protocol } => {
            let started = std::time::Instant::now();
            // 首次启动可能需要下载内核，使用下载器自己的超时，避免被 TCP 握手时限中断。
            let socks = entry.socks().await.map_err(|_| RelayError::Route {
                stage: RouteStage::EntryConnect,
                fault: RouteFault::Unreachable,
                detail: "Mihomo could not start".into(),
            })?;
            let auth = Credentials { username: socks.username, password: socks.password };
            let mut stream = connect_upstream("127.0.0.1", socks.port).await
                .map_err(|e| route_error(RouteStage::EntryConnect, e))?;
            on_stage(RouteStage::EntryConnect, started.elapsed());
            tunnel_via_mihomo(&mut stream, &auth, exit, *protocol, (host, port), tunnel, on_stage).await?;
            return Ok(Conn::Tcp(stream));
        }
    };

    let started = std::time::Instant::now();
    let tcp = route_step(RouteStage::EntryConnect, CONNECT_TIMEOUT, async {
        TcpStream::connect((entry.host.as_str(), entry.port))
            .await
            .map_err(RelayError::UpstreamUnreachable)
    })
    .await?;
    on_stage(RouteStage::EntryConnect, started.elapsed());

    let started = std::time::Instant::now();
    let mut outer = route_step(
        RouteStage::EntryTls,
        HANDSHAKE_TIMEOUT,
        tls_to_proxy_with(tcp, &entry.host, Arc::clone(tls)),
    )
    .await?;
    on_stage(RouteStage::EntryTls, started.elapsed());

    let started = std::time::Instant::now();
    route_step(
        RouteStage::EntryTunnel,
        tunnel,
        http_connect(&mut outer, &exit.host, exit.port, entry.auth.as_ref()),
    )
    .await?;
    on_stage(RouteStage::EntryTunnel, started.elapsed());

    let started = std::time::Instant::now();
    let mut inner = route_step(
        RouteStage::ExitTls,
        HANDSHAKE_TIMEOUT,
        tls_to_proxy_with(outer, &exit.host, Arc::clone(tls)),
    )
    .await?;
    on_stage(RouteStage::ExitTls, started.elapsed());

    let started = std::time::Instant::now();
    route_step(RouteStage::ExitTunnel, tunnel, http_connect(&mut inner, host, port, exit.auth.as_ref())).await?;
    on_stage(RouteStage::ExitTunnel, started.elapsed());
    Ok(Conn::Chain(Box::new(inner)))
}

/// 两次握手复用同一条连接。前置隧道建立之前禁止发送出口凭据。
async fn tunnel_via_mihomo(
    stream: &mut TcpStream,
    local_auth: &Credentials,
    exit: &RouteHop,
    protocol: ExitProtocol,
    target: (&str, u16),
    tunnel: std::time::Duration,
    on_stage: &mut (dyn FnMut(RouteStage, std::time::Duration) + Send),
) -> Result<(), RelayError> {
    let started = std::time::Instant::now();
    route_step(RouteStage::EntryTunnel, tunnel, async {
        socks5_greet(stream, Some(local_auth)).await?;
        socks5_request(stream, &exit.host, exit.port).await
    }).await?;
    on_stage(RouteStage::EntryTunnel, started.elapsed());

    let started = std::time::Instant::now();
    let (host, port) = target;
    route_step(RouteStage::ExitTunnel, tunnel, async {
        match protocol {
            ExitProtocol::Http => http_connect(stream, host, port, exit.auth.as_ref()).await,
            ExitProtocol::Socks5 => {
                socks5_greet(stream, exit.auth.as_ref()).await?;
                socks5_request(stream, host, port).await
            }
        }
    }).await?;
    on_stage(RouteStage::ExitTunnel, started.elapsed());
    Ok(())
}

/// 整线检测用：经线路向 `host:port` 建立一次连接，返回已完成阶段的耗时，以及失败时
/// 的阶段错误。连接建立后立即关闭，不发送任何数据。
pub async fn trace_route(
    plan: &RoutePlan,
    host: &str,
    port: u16,
) -> (Vec<(RouteStage, std::time::Duration)>, Option<RelayError>) {
    let mut done = Vec::new();
    // 检测比浏览器等得短：与 `explain` 相同，CONNECT 的等待用握手时限。
    let result = dial_route(plan, host, port, HANDSHAKE_TIMEOUT, &mut |stage, took| done.push((stage, took))).await;
    match result {
        Ok(mut s) => {
            let _ = s.shutdown().await;
            (done, None)
        }
        Err(e) => (done, Some(e)),
    }
}

// ---------------------------------------------------------------------------
// HTTP CONNECT
// ---------------------------------------------------------------------------

async fn http_connect<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    s: &mut S,
    host: &str,
    port: u16,
    auth: Option<&Credentials>,
) -> Result<(), RelayError> {
    let mut req = format!("CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n");
    if let Some(c) = auth {
        let token = base64(format!("{}:{}", c.username, c.password).as_bytes());
        req.push_str(&format!("Proxy-Authorization: Basic {token}\r\n"));
    }
    req.push_str("Proxy-Connection: Keep-Alive\r\n\r\n");
    if let Err(e) = s.write_all(req.as_bytes()).await {
        if hung_up(&e) {
            return Err(wrong_http());
        }
        return Err(e.into());
    }

    let (head, _) = match read_request_head(s).await {
        Ok(v) => v,
        Err(RelayError::Io(e)) if hung_up(&e) => return Err(wrong_http()),
        // A SOCKS5 server reads the `C` of CONNECT as a version byte it does
        // not know and hangs up without a word. From here that is an empty
        // answer, and "malformed request" would blame the browser for it.
        Err(RelayError::BadRequest) => return Err(wrong_http()),
        Err(e) => return Err(e),
    };
    if !head.starts_with("HTTP/") {
        return Err(RelayError::WrongProtocol {
            expected: "HTTP",
            saw: "its answer does not begin with a status line".to_string(),
        });
    }
    let status = head
        .split_whitespace()
        .nth(1)
        .and_then(|c| c.parse::<u16>().ok())
        .unwrap_or(0);

    match status {
        200..=299 => Ok(()),
        407 => Err(RelayError::AuthRejected),
        _ => Err(RelayError::ConnectRejected {
            target: format!("{host}:{port}"),
            reason: format!("HTTP {status}"),
        }),
    }
}

// ---------------------------------------------------------------------------
// 明文 HTTP/1.1：逐请求转发
// ---------------------------------------------------------------------------
//
// Chromium 会在同一条代理连接上连续发多个请求，每个都是代理形状
// （`GET http://host/path`、`Proxy-Connection`），目标主机也可能换掉。以前只处理
// 第一个，其余字节原样拷贝：源站从第二个请求起就看见代理的痕迹，黑名单和本机
// 地址的规则也只管到第一个请求。因此这里按 HTTP/1.1 的分界逐个请求处理。
//
// 响应一律逐字节转发，只为找到结尾而解析；解析规则照着 Chromium 的
// net/http（HttpStreamParser、HttpChunkedDecoder、HttpResponseHeaders），
// 两边对「响应在哪里结束」必须得出同一个答案。

/// 单个请求头或响应头的上限，与 Chromium 对响应头的上限（256 KB）一致。
const MAX_HEAD: usize = 256 * 1024;

/// 请求还在等响应时，最多替浏览器存下多少后续字节。
const MAX_PIPELINED: usize = 64 * 1024;

/// 块大小行与 trailer 行的上限，同 HttpChunkedDecoder::kMaxLineBufLen。
const MAX_CHUNK_LINE: usize = 16 * 1024;

/// 浏览器这条连接上保留的上游连接。只留一条：主机或端口一变就换新的。
struct Kept {
    host: String,
    port: u16,
    conn: Conn,
}

/// 一次请求与响应走完之后，浏览器这条连接怎么办。
#[derive(Debug, PartialEq)]
enum After {
    /// 两边都还能用，等下一个请求。
    Keep,
    /// 响应已经完整交付，或者连接的结束就是响应的结尾。
    Close,
    /// 101：此后不再是 HTTP。
    Upgraded,
}

fn malformed_response(what: &str) -> RelayError {
    RelayError::Io(io::Error::new(io::ErrorKind::InvalidData, format!("malformed response: {what}")))
}

/// 读出下一个请求头。连接在两个请求之间结束时返回 `None`。
///
/// 空闲期间同时看着保留的上游：源站关闭空闲连接，或者发来没人要的字节
/// （例如 408），直连的 Chrome 会当场丢弃这条连接。浏览器这一侧也跟着关掉，
/// 否则它会把下一个请求发到一条已经死掉的连接上。
async fn next_request(
    client: &mut TcpStream,
    buf: &mut Vec<u8>,
    kept: &mut Option<Kept>,
) -> Result<Option<Vec<u8>>, RelayError> {
    let mut stray = [0u8; 1];
    loop {
        if let Some(end) = find_headers_end(buf) {
            return Ok(Some(buf.drain(..end).collect()));
        }
        // A head this large is not a browser talking to its own proxy.
        if buf.len() > MAX_HEAD {
            return Err(RelayError::BadRequest);
        }
        buf.reserve(4096);
        let n = match kept.as_mut() {
            Some(k) => {
                tokio::select! {
                    biased;
                    n = client.read_buf(buf) => n?,
                    _ = k.conn.read(&mut stray) => return Ok(None),
                }
            }
            None => client.read_buf(buf).await?,
        };
        if n == 0 {
            if buf.is_empty() {
                return Ok(None);
            }
            return Err(RelayError::BadRequest);
        }
    }
}

/// 浏览器发来的一个明文请求，已改写成直连 Chrome 会发给源站的样子。
#[derive(Debug)]
struct Request {
    /// 要发给源站的请求头，含结尾空行。
    head: Vec<u8>,
    body: Body,
    /// 浏览器自己要求响应后关闭（或者是 HTTP/1.0）。
    close: bool,
    /// 请求了协议切换；只有这样 101 才说得通。
    upgrade: bool,
    is_head: bool,
}

impl Request {
    /// 校验并改写。只动三处，其余字节、顺序、大小写原样保留：
    ///
    /// - 请求行从绝对形式还原成 origin 形式；
    /// - `Proxy-Connection` 原位改名为 `Connection`。Chromium 在两种情况下
    ///   都把它放在紧跟 Host 的位置，只有名字不同，所以改名就等于直连的样子；
    /// - 去掉 `Proxy-Authorization`。
    ///
    /// 分界有歧义的请求一律拒绝（CL 与 TE 并存、重复的 CL、裸 CR/LF、折行、
    /// 冒号前的空格）：Chromium 不会这样发，而我们和源站对请求结尾理解不同，
    /// 就能把第二个请求藏在第一个的正文里绕过黑名单。
    fn from_browser(raw: &[u8]) -> Result<Self, RelayError> {
        let bad = || RelayError::BadRequest;
        let lines = raw.strip_suffix(b"\r\n").ok_or_else(bad)?;
        let mut lines = lines.split_inclusive(|b| *b == b'\n').map(|l| {
            let l = l.strip_suffix(b"\r\n")?;
            (!l.iter().any(|b| matches!(b, b'\r' | b'\n' | 0))).then_some(l)
        });

        let first = lines.next().flatten().ok_or_else(bad)?;
        let first = std::str::from_utf8(first).map_err(|_| bad())?;
        let mut parts = first.split(' ');
        let (method, target, version) = match (parts.next(), parts.next(), parts.next(), parts.next()) {
            (Some(m), Some(t), Some(v), None) if !m.is_empty() && !t.is_empty() => (m, t, v),
            _ => return Err(bad()),
        };
        if version != "HTTP/1.1" && version != "HTTP/1.0" {
            return Err(bad());
        }

        let mut headers: Vec<(&[u8], &[u8], &[u8])> = Vec::new();
        for line in lines {
            let line = line.ok_or_else(bad)?;
            let colon = line.iter().position(|b| *b == b':').ok_or_else(bad)?;
            let name = &line[..colon];
            if name.is_empty() || name.iter().any(|b| b.is_ascii_whitespace()) {
                return Err(bad());
            }
            headers.push((line, name, line[colon + 1..].trim_ascii()));
        }
        let named = |n: &'static str| headers.iter().filter(move |h| h.1.eq_ignore_ascii_case(n.as_bytes())).map(|h| h.2);

        let lengths: Vec<&[u8]> = named("content-length").collect();
        let codings: Vec<&[u8]> = named("transfer-encoding").collect();
        let body = match (lengths.as_slice(), codings.as_slice()) {
            ([], []) => Body::Length(0),
            ([n], []) => Body::Length(decimal(n).ok_or_else(bad)?),
            ([], [c]) if c.eq_ignore_ascii_case(b"chunked") && version == "HTTP/1.1" => Body::chunked(true),
            _ => return Err(bad()),
        };

        let has_connection = named("connection").next().is_some();
        let asks = |token: &str| {
            named("connection")
                .chain(named("proxy-connection"))
                .flat_map(|v| v.split(|b| *b == b','))
                .any(|t| t.trim_ascii().eq_ignore_ascii_case(token.as_bytes()))
        };

        let mut head = Vec::with_capacity(raw.len());
        head.extend_from_slice(format!("{method} {} {version}\r\n", origin_form(target)).as_bytes());
        for (line, name, _) in &headers {
            if name.eq_ignore_ascii_case(b"proxy-authorization") {
                continue;
            }
            if name.eq_ignore_ascii_case(b"proxy-connection") {
                if has_connection {
                    continue;
                }
                head.extend_from_slice(b"Connection");
                head.extend_from_slice(&line[name.len()..]);
            } else {
                head.extend_from_slice(line);
            }
            head.extend_from_slice(b"\r\n");
        }
        head.extend_from_slice(b"\r\n");

        Ok(Self {
            head,
            body,
            close: version == "HTTP/1.0" || asks("close"),
            upgrade: named("upgrade").next().is_some(),
            is_head: method == "HEAD",
        })
    }
}

/// 绝对形式的请求目标还原成 origin 形式。
fn origin_form(target: &str) -> String {
    let Some(rest) = target.strip_prefix("http://").or_else(|| target.strip_prefix("https://")) else {
        return target.to_string();
    };
    match rest.find(['/', '?']) {
        Some(i) if rest[i..].starts_with('/') => rest[i..].to_string(),
        Some(i) => format!("/{}", &rest[i..]),
        None => "/".to_string(),
    }
}

/// 只收纯数字。`parse` 单独用会放过 `+5`。
fn decimal(v: &[u8]) -> Option<u64> {
    if v.is_empty() || !v.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(v).ok()?.parse().ok()
}

/// 正文还剩多少，按报文自己声明的分界来算。
#[derive(Debug)]
enum Body {
    Length(u64),
    Chunked(Chunks),
    /// 一直到对端关闭连接。只可能是响应。
    UntilClose,
}

impl Body {
    fn chunked(strict: bool) -> Self {
        Body::Chunked(Chunks { at: ChunkAt::Size, line: Vec::new(), strict })
    }

    /// `input` 开头有多少字节属于这个正文，并记下进度。
    fn feed(&mut self, input: &[u8]) -> Result<usize, RelayError> {
        match self {
            Body::Length(left) => {
                let take = (*left).min(input.len() as u64);
                *left -= take;
                Ok(take as usize)
            }
            Body::Chunked(c) => c.feed(input),
            Body::UntilClose => Ok(input.len()),
        }
    }

    fn done(&self) -> bool {
        match self {
            Body::Length(left) => *left == 0,
            Body::Chunked(c) => c.at == ChunkAt::Done,
            Body::UntilClose => false,
        }
    }
}

/// 分块正文的扫描器：只找结尾，不改动任何字节。
#[derive(Debug)]
struct Chunks {
    at: ChunkAt,
    /// 尚未读完的一行（块大小或 trailer）。
    line: Vec<u8>,
    /// 请求方向为真：行必须以 CRLF 结束。响应方向与 Chromium 一样容忍裸 LF。
    strict: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum ChunkAt {
    Size,
    Data(u64),
    /// 块数据之后的那个空行。
    DataEnd,
    Trailer,
    Done,
}

impl Chunks {
    fn feed(&mut self, input: &[u8]) -> Result<usize, RelayError> {
        let mut i = 0;
        while i < input.len() && self.at != ChunkAt::Done {
            if let ChunkAt::Data(left) = self.at {
                let take = left.min((input.len() - i) as u64);
                i += take as usize;
                self.at = if take == left { ChunkAt::DataEnd } else { ChunkAt::Data(left - take) };
                continue;
            }
            let b = input[i];
            i += 1;
            if b != b'\n' {
                self.line.push(b);
                if self.line.len() > MAX_CHUNK_LINE {
                    return Err(malformed_response("chunk line too long"));
                }
                continue;
            }
            let mut line = std::mem::take(&mut self.line);
            if line.last() == Some(&b'\r') {
                line.pop();
            } else if self.strict {
                return Err(RelayError::BadRequest);
            }
            if self.strict && line.contains(&b'\r') {
                return Err(RelayError::BadRequest);
            }
            self.at = match self.at {
                ChunkAt::Size => match chunk_size(&line).ok_or_else(|| malformed_response("chunk size"))? {
                    0 => ChunkAt::Trailer,
                    n => ChunkAt::Data(n),
                },
                ChunkAt::DataEnd if line.is_empty() => ChunkAt::Size,
                ChunkAt::DataEnd => return Err(malformed_response("chunk data runs past its size")),
                ChunkAt::Trailer if line.is_empty() => ChunkAt::Done,
                other => other,
            };
        }
        Ok(i)
    }
}

/// 块大小行：十六进制数，后面可以有 `;扩展`。
fn chunk_size(line: &[u8]) -> Option<u64> {
    let digits = line.split(|b| *b == b';').next()?.trim_ascii_end();
    if digits.is_empty() || !digits.iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    u64::from_str_radix(std::str::from_utf8(digits).ok()?, 16).ok()
}

/// 先发 `out`（报文头），再把正文从 `r` 搬到 `w`，正好停在正文结尾。
///
/// 已经到手的正文和报文头合在一次写里，与 Chrome 发小请求时一样，也省得
/// 两次小写撞上延迟确认。
///
/// `keep_draining`：写失败后不报错，继续把浏览器的上传读完再丢掉。源站可以
/// 不等上传结束就回答并关闭，而浏览器要发完才去读响应。
async fn pump<R, W>(
    r: &mut R,
    buf: &mut Vec<u8>,
    w: &mut W,
    mut out: Vec<u8>,
    mut body: Body,
    keep_draining: bool,
) -> Result<(), RelayError>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let mut broken = false;
    loop {
        let take = body.feed(buf)?;
        out.extend(buf.drain(..take));
        if !out.is_empty() && !broken {
            let sent = async {
                w.write_all(&out).await?;
                // 到代理的 TLS 会把字节留在自己的缓冲里，不刷新对端就收不到。
                w.flush().await
            };
            if let Err(e) = sent.await {
                if !keep_draining {
                    return Err(e.into());
                }
                broken = true;
            }
        }
        out.clear();
        if body.done() {
            return Ok(());
        }
        buf.reserve(16 * 1024);
        if r.read_buf(buf).await? == 0 {
            if matches!(body, Body::UntilClose) {
                return Ok(());
            }
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof).into());
        }
    }
}

/// 请求已经发完、还在等响应时，继续听浏览器这一侧。
///
/// 提前发来的下一个请求存进 `buf`；浏览器关闭（页面取消了请求）时把 FIN 传给
/// 源站，和直连时源站看到的一样，然后返回。
async fn watch_client<R, W>(r: &mut R, buf: &mut Vec<u8>, w: &mut W)
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    loop {
        if buf.len() >= MAX_PIPELINED {
            return std::future::pending().await;
        }
        buf.reserve(4096);
        match r.read_buf(buf).await {
            Ok(0) | Err(_) => {
                let _ = w.shutdown().await;
                return;
            }
            Ok(_) => {}
        }
    }
}

/// 一个请求和它的响应。两个方向同时搬：源站可能先回 100 Continue 才肯收正文，
/// 也可能不等正文结束就回答。
///
/// 返回 `Err` 时调用方直接关闭浏览器连接，不写任何字节。
async fn exchange(
    client: &mut TcpStream,
    from_client: &mut Vec<u8>,
    upstream: &mut Conn,
    request: Request,
) -> Result<After, RelayError> {
    let (mut client_r, mut client_w) = client.split();
    let (mut up_r, mut up_w) = tokio::io::split(upstream);
    let Request { head, body, close, upgrade, is_head } = request;

    let answer = relay_response(&mut up_r, &mut client_w, upgrade, is_head);
    tokio::pin!(answer);
    let mut after = None;
    {
        let upload = pump(&mut client_r, from_client, &mut up_w, head, body, true);
        tokio::pin!(upload);
        loop {
            tokio::select! {
                biased;
                sent = &mut upload => {
                    sent?;
                    break;
                }
                got = &mut answer, if after.is_none() => after = Some(got?),
            }
        }
    }
    let after = match after {
        Some(a) => a,
        None => {
            tokio::select! {
                biased;
                got = &mut answer => got?,
                _ = watch_client(&mut client_r, from_client, &mut up_w) => {
                    // 浏览器的发送方向已经结束。响应照样送完，以防它只是半关闭。
                    (&mut answer).await?;
                    After::Close
                }
            }
        }
    };
    if close && after == After::Keep {
        return Ok(After::Close);
    }
    Ok(after)
}

/// 把一个响应（连同前面的 1xx）逐字节转给浏览器，并判断连接能否继续用。
async fn relay_response<R, W>(r: &mut R, w: &mut W, upgrade: bool, is_head: bool) -> Result<After, RelayError>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let mut buf = Vec::new();
    loop {
        let Some(end) = read_response_head(r, &mut buf).await? else {
            // 不是 HTTP/1.x 的回答。原样交给浏览器，由它按 HTTP/0.9 或出错处理。
            pump(r, &mut buf, w, Vec::new(), Body::UntilClose, false).await?;
            return Ok(After::Close);
        };
        let mut head: Vec<u8> = buf.drain(..end).collect();
        let answer = Response::parse(&head);
        if answer.status == 101 {
            if !upgrade {
                return Err(malformed_response("101 to a request that asked for no upgrade"));
            }
            head.append(&mut buf);
            w.write_all(&head).await?;
            w.flush().await?;
            return Ok(After::Upgraded);
        }
        if (100..200).contains(&answer.status) {
            w.write_all(&head).await?;
            w.flush().await?;
            continue;
        }
        let body = answer.body(is_head)?;
        let ends_with_connection = matches!(body, Body::UntilClose);
        pump(r, &mut buf, w, head, body, false).await?;
        // 响应结束后还有多余字节：没有哪个请求对应它。Chrome 也不会再用这样的
        // 连接，留着就会把它当成下一个请求的响应。
        if ends_with_connection || !answer.keep_alive() || !buf.is_empty() {
            return Ok(After::Close);
        }
        return Ok(After::Keep);
    }
}

/// 读到响应头结束，返回其长度。对方说的不是 HTTP/1.x 时返回 `None`，已读的
/// 字节留在 `buf` 里。一个字节都没有就关闭是错误：浏览器那边也该什么都收不到。
async fn read_response_head<R: tokio::io::AsyncRead + Unpin>(
    r: &mut R,
    buf: &mut Vec<u8>,
) -> Result<Option<usize>, RelayError> {
    loop {
        // Chromium 允许状态行前有最多 4 个杂字节（HttpUtil::LocateStartOfStatusLine）。
        let start = (0..=4).find(|i| buf.get(*i..*i + 4).is_some_and(|w| w.eq_ignore_ascii_case(b"http")));
        match start {
            Some(s) => {
                if let Some(end) = find_response_end(&buf[s..]) {
                    return Ok(Some(s + end));
                }
            }
            None if buf.len() >= 8 => return Ok(None),
            None => {}
        }
        if buf.len() > MAX_HEAD {
            return Ok(None);
        }
        buf.reserve(16 * 1024);
        if r.read_buf(buf).await? == 0 {
            if buf.is_empty() {
                return Err(io::Error::from(io::ErrorKind::UnexpectedEof).into());
            }
            return Ok(None);
        }
    }
}

/// 响应头的结尾，规则同 HttpUtil::LocateEndOfHeaders：行尾可以只有 LF。
fn find_response_end(buf: &[u8]) -> Option<usize> {
    let mut last = 0u8;
    let mut was_lf = false;
    for (i, &c) in buf.iter().enumerate() {
        if c == b'\n' {
            if was_lf {
                return Some(i + 1);
            }
            was_lf = true;
        } else if c != b'\r' || last != b'\n' {
            was_lf = false;
        }
        last = c;
    }
    None
}

/// 决定响应分界所需要的那几样，别的头不看。
struct Response {
    status: u16,
    /// HTTP/1.1 及以上。
    modern: bool,
    /// 名字小写。
    headers: Vec<(String, String)>,
}

impl Response {
    /// 不失败：Chromium 对残缺的状态行也有默认值（1.0、200），这里取同样的。
    fn parse(head: &[u8]) -> Self {
        let text = String::from_utf8_lossy(head);
        let mut lines = text.trim_start_matches(['\r', '\n']).split('\n').map(|l| l.trim_end_matches('\r'));
        let first = lines.next().unwrap_or_default();
        let (version, rest) = first.split_once(' ').unwrap_or((first, ""));
        let (major, minor) = version
            .rsplit_once('/')
            .and_then(|(_, v)| v.split_once('.'))
            .and_then(|(a, b)| Some((a.parse::<u8>().ok()?, b.parse::<u8>().ok()?)))
            .unwrap_or((1, 0));
        let digits: String = rest.trim_start().chars().take_while(char::is_ascii_digit).collect();

        let mut headers: Vec<(String, String)> = Vec::new();
        for line in lines {
            if line.starts_with([' ', '\t']) {
                // 折行：接到上一个头的值后面。
                if let Some((_, value)) = headers.last_mut() {
                    value.push(' ');
                    value.push_str(line.trim());
                }
                continue;
            }
            if let Some((name, value)) = line.split_once(':') {
                headers.push((name.trim().to_ascii_lowercase(), value.trim().to_string()));
            }
        }
        Self { status: digits.parse().unwrap_or(200), modern: (major, minor) >= (1, 1), headers }
    }

    /// 某个头的全部值，逗号拆开。
    fn values<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a str> + 'a {
        self.headers.iter().filter(move |(n, _)| n == name).flat_map(|(_, v)| v.split(',')).map(str::trim)
    }

    /// 顺序同 HttpStreamParser::CalculateResponseBodySize。
    fn body(&self, is_head: bool) -> Result<Body, RelayError> {
        if is_head || matches!(self.status, 204 | 205 | 304) {
            return Ok(Body::Length(0));
        }
        if self.modern && self.values("transfer-encoding").any(|v| v.eq_ignore_ascii_case("chunked")) {
            return Ok(Body::chunked(false));
        }
        let mut lengths = self.values("content-length");
        let Some(first) = lengths.next() else {
            return Ok(Body::UntilClose);
        };
        // 互相矛盾的长度可能是响应走私，Chrome 对它报错。
        if lengths.any(|v| v != first) {
            return Err(malformed_response("conflicting Content-Length"));
        }
        Ok(decimal(first.as_bytes()).map_or(Body::UntilClose, Body::Length))
    }

    /// 规则同 HttpResponseHeaders::IsKeepAlive：第一个认得的词说了算。
    fn keep_alive(&self) -> bool {
        self.values("connection")
            .chain(self.values("proxy-connection"))
            .find_map(|v| {
                if v.eq_ignore_ascii_case("keep-alive") {
                    Some(true)
                } else if v.eq_ignore_ascii_case("close") {
                    Some(false)
                } else {
                    None
                }
            })
            .unwrap_or(self.modern)
    }
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

/// Read until the end of headers. Returns the head as text plus any body bytes
/// that arrived in the same read.
async fn read_request_head<S: tokio::io::AsyncRead + Unpin>(s: &mut S) -> Result<(String, Vec<u8>), RelayError> {
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 1024];
    loop {
        let n = s.read(&mut chunk).await?;
        if n == 0 {
            return Err(RelayError::BadRequest);
        }
        buf.extend_from_slice(&chunk[..n]);

        if let Some(pos) = find_headers_end(&buf) {
            let head = String::from_utf8_lossy(&buf[..pos]).into_owned();
            let leftover = buf[pos..].to_vec();
            return Ok((head, leftover));
        }
        // A head this large is not a browser talking to its own proxy.
        if buf.len() > 64 * 1024 {
            return Err(RelayError::BadRequest);
        }
    }
}

fn find_headers_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4)
}

/// Minimal HTML escaping for the one value the start page interpolates.
fn escape_html(raw: &str) -> String {
    raw.chars()
        .map(|c| match c {
            '&' => "&amp;".to_string(),
            '<' => "&lt;".to_string(),
            '>' => "&gt;".to_string(),
            '"' => "&quot;".to_string(),
            '\'' => "&#39;".to_string(),
            other => other.to_string(),
        })
        .collect()
}

/// What the relay answers itself, on the tokened path of either of its two
/// names: `xiumbrowser.invalid` (the start page) and its own loopback address (the
/// probe, which needs a secure context — see `probe_url`).
#[derive(Debug, PartialEq)]
enum Route {
    Start,
    Probe,
    ProbeJs,
    ProbeSw,
    /// Ours by host and token, but no such page.
    Missing,
}

impl Relay {
    fn route(&self, target: &str, head: &str) -> Option<Route> {
        let host = absolute_uri_host(target)
            .or_else(|| header_host(head))
            .unwrap_or_default();
        let ours = is_ours(&host, self.port.get().copied());
        if !ours {
            return None;
        }
        // The path, whichever form the request line took.
        let path = target
            .strip_prefix("http://")
            .and_then(|r| r.find('/').map(|i| &r[i..]))
            .unwrap_or(target);
        let path = path.split('?').next().unwrap_or(path);
        let rest = path.strip_prefix('/')?.strip_prefix(self.token.as_str())?;
        Some(match rest {
            "/" | "" => Route::Start,
            "/probe/" | "/probe" => Route::Probe,
            "/probe/probe.js" => Route::ProbeJs,
            "/probe/sw-probe.js" => Route::ProbeSw,
            _ => Route::Missing,
        })
    }
}

/// Loopback, link-local, RFC 1918 or a name for this machine — anything a
/// page must not be able to reach through the profile.
///
/// Decided on what the browser ASKED for, before anything is resolved: an
/// address, or one of the names that always mean this machine. A name that
/// merely resolves somewhere local is caught later, where it is resolved —
/// `dial` for a profile without a proxy, the only upstream that resolves
/// names on this machine. See the comment there for why the other upstreams
/// are not asked.
pub(crate) fn is_local_target(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    let h = h.trim_end_matches('.');
    if h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") {
        return true;
    }
    h.parse::<std::net::IpAddr>().is_ok_and(is_local_ip)
}

/// Is this the browser opening a page on this machine, rather than a page
/// reaching into it?
///
/// Only plain-HTTP GETs to a loopback host (`localhost`, `*.localhost`,
/// 127.0.0.0/8, ::1) — never the LAN, never CONNECT — and only when the
/// browser says, in `Sec-Fetch-*`, that it is:
///
/// - a top-level navigation (`Sec-Fetch-Mode: navigate` and
///   `Sec-Fetch-Dest: document`): an address typed or pasted, a link, or a
///   provider's redirect at the end of a login. Not an iframe, not fetch(),
///   not an image: those carry another Dest or Mode;
/// - or a request a page on that same local origin makes for itself
///   (`Sec-Fetch-Site: same-origin`), so the page that opened can load its
///   own scripts.
///
/// A page cannot write these headers (they are forbidden request headers),
/// and Chromium sends them to loopback because loopback is a potentially
/// trustworthy origin. So `fetch("http://127.0.0.1:35000/")` from any site
/// is refused exactly as before, and an open port still looks like a closed
/// one to it. What a site CAN do is navigate the whole tab to a local
/// address, as it can in Chrome; it gives up its page to do it and reads
/// nothing back.
fn loopback_navigation(method: &str, host: &str, head: &str) -> bool {
    if !method.eq_ignore_ascii_case("GET") || !is_loopback_host(host) {
        return false;
    }
    let header = |name: &str| header_value(head, name);
    let top_level =
        header("sec-fetch-mode").as_deref() == Some("navigate") && header("sec-fetch-dest").as_deref() == Some("document");
    top_level || header("sec-fetch-site").as_deref() == Some("same-origin")
}

/// 一个请求头的值，小写。没有这个头时为 `None`。
fn header_value(head: &str, name: &str) -> Option<String> {
    head.lines().skip(1).find_map(|l| {
        let (k, v) = l.split_once(':')?;
        k.trim().eq_ignore_ascii_case(name).then(|| v.trim().to_ascii_lowercase())
    })
}

/// 这是用户在打开一个页面，还是某个页面自己发的请求？只决定失败时回不回 502。
///
/// 有 `Sec-Fetch-Dest` 就以它为准：页面写不了这个头。但 Chromium 只对可信来源
/// （https、本机回环）发送它，普通的 http:// 主机收不到，局域网地址也一样。
///
/// 没有它时看 `Upgrade-Insecure-Requests: 1` 加上接受 text/html：只有导航会这样
/// 发。跨源的 no-cors 请求加不上这个头，cors 请求加上它就要先过 OPTIONS 预检，
/// 而 OPTIONS 不算导航。iframe 也会带着它，与顶层导航分不开，于是仍得到 502；
/// 页面从中看不出差别：Chrome 的错误页同样触发 iframe 的 load，两种内容对父页面
/// 都是跨源的。预取是页面发起的，不算。
fn document_navigation(method: &str, head: &str) -> bool {
    if method != "GET" && method != "POST" {
        return false;
    }
    if let Some(dest) = header_value(head, "sec-fetch-dest") {
        return dest == "document";
    }
    let prefetch = ["sec-purpose", "purpose"]
        .iter()
        .any(|n| header_value(head, n).is_some_and(|v| v.contains("prefetch")));
    !prefetch
        && header_value(head, "upgrade-insecure-requests").as_deref() == Some("1")
        && header_value(head, "accept").is_some_and(|v| v.contains("text/html"))
}

/// `localhost`, a name under it, or a loopback address — this machine and
/// nothing else (`is_local_target` also covers the LAN and `.local`).
fn is_loopback_host(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    let h = h.trim_end_matches('.');
    h == "localhost" || h.ends_with(".localhost") || h.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// A loopback host from `loopback_navigation`, dialled here and never sent
/// to the proxy. Names are not resolved: `localhost` and `*.localhost` mean
/// this machine (as Chromium treats them), whatever a hosts file says.
async fn dial_loopback(host: &str, port: u16) -> Result<Conn, RelayError> {
    let h = host.trim_start_matches('[').trim_end_matches(']');
    let addrs: Vec<SocketAddr> = match h.parse::<std::net::IpAddr>() {
        Ok(ip) => vec![SocketAddr::new(ip, port)],
        Err(_) => vec![
            SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, port)),
            SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, port)),
        ],
    };
    debug_assert!(addrs.iter().all(|a| a.ip().is_loopback()));
    Ok(Conn::Tcp(connect_resolved(host, port, &addrs).await?))
}

/// The request head with `Connection: close` in place of whatever it had.
fn connection_close(head: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(head.len() + 20);
    for line in head.split_inclusive(|b| *b == b'\n') {
        let name = line.split(|b| *b == b':').next().unwrap_or(line);
        if line == b"\r\n" || name.eq_ignore_ascii_case(b"connection") {
            continue;
        }
        out.extend_from_slice(line);
    }
    out.extend_from_slice(b"Connection: close\r\n\r\n");
    out
}

/// The address half of `is_local_target`, for addresses a name resolved to.
pub(crate) fn is_local_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || (o[0] == 100 && (64..=127).contains(&o[1])) // carrier-grade NAT
        }
        std::net::IpAddr::V6(v6) => {
            let seg = v6.segments();
            v6.is_loopback()
                || v6.is_unspecified()
                || (seg[0] & 0xfe00) == 0xfc00 // unique local
                || (seg[0] & 0xffc0) == 0xfe80 // link-local
                || v6.to_ipv4_mapped().is_some_and(|m| is_local_ip(m.into()))
        }
    }
}

/// Is this host one of the relay's own two names?
fn is_ours(host: &str, port: Option<u16>) -> bool {
    let (name, p) = match host.rsplit_once(':') {
        Some((n, p)) => (n, p.parse::<u16>().ok()),
        None => (host, None),
    };
    if name == START_HOST {
        return true;
    }
    matches!((name, p, port), ("127.0.0.1" | "localhost", Some(a), Some(b)) if a == b)
}

/// The detect-suite probe, carried in the binary so a profile can be asked
/// "what does a site see" without a collector, a checkout or a network. The
/// same files CI captures baselines with: tools/detect-suite is the one place
/// the probe is written.
pub(crate) const PROBE_HTML: &str = include_str!("../../tools/detect-suite/probe.html");
pub(crate) const PROBE_JS: &str = include_str!("../../tools/detect-suite/probe.js");
pub(crate) const PROBE_SW: &str = include_str!("../../tools/detect-suite/sw-probe.js");

/// The hostname the start page answers on.
///
/// A `.invalid` name by design (RFC 6761): it can never resolve in DNS, so if
/// this interception ever failed to fire, the request would fail loudly instead
/// of quietly reaching a real site of that name.
pub const START_HOST: &str = "xiumbrowser.invalid";

fn parse_request_line(head: &str) -> Option<(String, String)> {
    let line = head.lines().next()?;
    let mut parts = line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();
    Some((method, target))
}

fn split_host_port(s: &str, default_port: u16) -> Option<(String, u16)> {
    // IPv6 literal.
    if let Some(rest) = s.strip_prefix('[') {
        let (host, tail) = rest.split_once(']')?;
        let port = tail
            .strip_prefix(':')
            .and_then(|p| p.parse().ok())
            .unwrap_or(default_port);
        return Some((host.to_string(), port));
    }
    match s.rsplit_once(':') {
        Some((h, p)) if !h.is_empty() => Some((h.to_string(), p.parse().ok()?)),
        _ => Some((s.to_string(), default_port)),
    }
}

fn absolute_uri_host(target: &str) -> Option<String> {
    let rest = target
        .strip_prefix("http://")
        .or_else(|| target.strip_prefix("https://"))?;
    Some(rest.split(['/', '?']).next()?.to_string())
}

fn header_host(head: &str) -> Option<String> {
    head.lines()
        .find(|l| l.to_ascii_lowercase().starts_with("host:"))
        .and_then(|l| l.split_once(':'))
        .map(|(_, v)| v.trim().to_string())
}

fn base64(input: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for c in input.chunks(3) {
        let b = [c[0], *c.get(1).unwrap_or(&0), *c.get(2).unwrap_or(&0)];
        let n = u32::from_be_bytes([0, b[0], b[1], b[2]]);
        out.push(T[(n >> 18 & 63) as usize] as char);
        out.push(T[(n >> 12 & 63) as usize] as char);
        out.push(if c.len() > 1 { T[(n >> 6 & 63) as usize] as char } else { '=' });
        out.push(if c.len() > 2 { T[(n & 63) as usize] as char } else { '=' });
    }
    out
}

/// The page a profile opens on.
///
/// Everything it reports is measured in the page itself, by the browser being
/// tested — which is the only way to check a disguise: what the operator needs
/// to see is what a site would see, not what the configuration intended.
fn start_page(exit: &str, probe: Option<&str>) -> String {
    // Escaped here rather than by the caller. The function that interpolates is
    // the one that has to be safe: a caller that forgets is a bug nobody sees
    // until a proxy hostname contains a bracket.
    let exit = escape_html(exit);
    // The full detect-suite probe, one click away. The page above measures ten
    // things; the probe measures every vector the suite knows, across workers
    // and iframes, in a secure context — see `Route::Probe`.
    let probe = probe
        .map(|href| format!(r#"<p class="sub" style="margin-top:8px"><a href="{}" style="color:#e0552f">Full probe — every vector, every context →</a></p>"#, escape_html(href)))
        .unwrap_or_default();
    format!(
        r##"<!doctype html><meta charset="utf-8"><title>XiumBrowser</title>
<style>
 :root{{color-scheme:dark}}
 body{{margin:0;background:#0e1013;color:#e8eaed;
   font:14px/1.6 -apple-system,system-ui,sans-serif;display:grid;place-items:center;min-height:100vh}}
 main{{width:min(620px,92vw);padding:28px 0}}
 h1{{margin:0 0 4px;font-size:20px;color:#e0552f}}
 p.sub{{margin:0 0 24px;color:#9aa3b0;font-size:13px}}
 dl{{display:grid;grid-template-columns:150px 1fr;gap:8px 16px;margin:0 0 20px;font-size:13px}}
 dt{{color:#6b7480}} dd{{margin:0;overflow-wrap:anywhere}}
 /* Deliberately not a monospace stack. The font filter narrows the list to the
    persona's fonts, so a Windows profile on a Mac has no monospace face that
    actually exists on the host — and text asking for one renders as nothing at
    all. That is a real defect in the filter, recorded in docs/09; this page
    must not be the thing that hides it. */
 code{{font-family:inherit;font-size:12.5px;color:#e8eaed}}
 .v{{padding:10px 14px;border-radius:8px;font-size:13px}}
 .ok{{background:rgba(76,175,125,.1);color:#4caf7d}}
 .bad{{background:rgba(224,160,48,.1);color:#e0a030}}
</style>
<main>
 <h1>XiumBrowser</h1>
 <p class="sub">What this profile reports right now, measured in this page. Nothing here left your machine.</p>
 <dl id="facts"></dl>
 <div id="verdict" class="v"></div>
 <p class="sub" style="margin-top:20px">Exit: <code>{exit}</code></p>
 {probe}
</main>
<script>
const g=(f)=>{{try{{return f()}}catch(e){{return "—"}}}};
const gl=g(()=>{{const c=document.createElement("canvas").getContext("webgl");
  const d=c.getExtension("WEBGL_debug_renderer_info");
  return c.getParameter(d.UNMASKED_RENDERER_WEBGL)}});
const facts={{
 "Platform":navigator.platform,
 "User agent":navigator.userAgent,
 "Languages":navigator.languages.join(", "),
 "Time zone":Intl.DateTimeFormat().resolvedOptions().timeZone,
 "Screen":screen.width+"×"+screen.height+" (usable "+screen.availWidth+"×"+screen.availHeight+")",
 "GPU":gl,
 "CPU · RAM":navigator.hardwareConcurrency+" cores · "+(navigator.deviceMemory||"?")+" GB",
 "Touch points":navigator.maxTouchPoints,
 "navigator.webdriver":String(navigator.webdriver),
}};
const dl=document.getElementById("facts");
for(const[k,v]of Object.entries(facts)){{
 dl.insertAdjacentHTML("beforeend","<dt></dt><dd><code></code></dd>");
 dl.children[dl.children.length-2].textContent=k;
 dl.lastElementChild.firstChild.textContent=v;
}}
// The checks a site would actually run: does the platform agree with the user
// agent, and does the GPU belong to the operating system being claimed.
const ua=navigator.userAgent, mac=/Mac OS X/.test(ua), win=/Windows NT/.test(ua);
const problems=[];
if(mac&&navigator.platform!=="MacIntel")problems.push("macOS user agent with platform "+navigator.platform);
if(win&&navigator.platform!=="Win32")problems.push("Windows user agent with platform "+navigator.platform);
if(mac&&/NVIDIA|Direct3D/.test(gl))problems.push("macOS user agent with a Windows GPU string");
if(win&&/Metal|Apple/.test(gl))problems.push("Windows user agent with an Apple GPU string");
if(navigator.webdriver)problems.push("navigator.webdriver is true");
const v=document.getElementById("verdict");
v.className="v "+(problems.length?"bad":"ok");
v.textContent=problems.length?problems.join(" · "):"Consistent — the platform, the user agent and the GPU agree.";
</script>"##
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 同一节点的两个环境各有独立中继。半截请求不能在中继关闭后继续持有节点。
    #[tokio::test]
    async fn stopping_a_relay_cancels_its_clients_and_releases_only_its_node_reference() {
        use std::time::Duration;
        let node = crate::mihomo::Node::from_value(serde_json::json!({
            "type": "vmess", "server": "relay-close.example.test", "port": 443,
        })).unwrap();
        let shared = crate::mihomo::Shared::for_node(node);
        let weak = Arc::downgrade(&shared);
        let (port, first) = Relay::new(Upstream::Mihomo(shared.clone())).serve(0).await.unwrap();
        let (other_port, second) = Relay::new(Upstream::Mihomo(shared)).serve(0).await.unwrap();
        let mut pending = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        pending.write_all(b"GET ").await.unwrap();
        // 同一监听队列的下一条请求已得到答复，前一条连接肯定已被接受。
        let status = connect_through(port, "127.0.0.1:80").await;
        assert!(status.starts_with("HTTP/1.1 502"), "{status}");
        first.abort();
        let _ = first.await;
        let mut byte = [0];
        let result = tokio::time::timeout(Duration::from_secs(2), pending.read(&mut byte)).await.unwrap();
        assert!(matches!(result, Ok(0) | Err(_)));
        assert!(weak.upgrade().is_some());
        assert!(connect_through(other_port, "127.0.0.1:80").await.starts_with("HTTP/1.1 502"));
        second.abort();
        let _ = second.await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while weak.strong_count() != 0 {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
    }

    /// A port that answers whichever of the two greetings it is told to and
    /// behaves like the real thing to the other: an HTTP proxy sits on a SOCKS5
    /// greeting waiting for the rest of a request line, a SOCKS5 server hangs
    /// up on a byte that is not 5.
    async fn speaking(http: bool, socks: bool) -> u16 {
        let l = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                tokio::spawn(async move {
                    let mut first = [0u8; 1];
                    if s.read_exact(&mut first).await.is_err() {
                        return;
                    }
                    let mut rest = [0u8; 256];
                    match (first[0], http, socks) {
                        (0x05, _, true) => {
                            let _ = s.read_exact(&mut rest[..3]).await;
                            let _ = s.write_all(&[0x05, 0x02]).await;
                        }
                        (b'C', true, _) => {
                            let _ = s.read(&mut rest).await;
                            let _ = s.write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n").await;
                        }
                        (0x05, true, false) => {
                            // Still waiting for "\r\n\r\n".
                            let _ = s.read(&mut rest).await;
                            std::future::pending::<()>().await;
                        }
                        _ => {}
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                });
            }
        });
        port
    }

    async fn sniff(port: u16) -> Option<&'static str> {
        use std::time::Duration;
        sniff_kind_within("127.0.0.1", port, Duration::from_secs(2), Duration::from_millis(200)).await
    }

    #[tokio::test]
    async fn an_http_proxy_is_named_http() {
        assert_eq!(sniff(speaking(true, false).await).await, Some("http"));
    }

    #[tokio::test]
    async fn a_socks5_server_is_named_socks5() {
        assert_eq!(sniff(speaking(false, true).await).await, Some("socks5"));
    }

    /// Several providers run both on one port. Either would work, so the
    /// operator's own choice stands.
    #[tokio::test]
    async fn a_port_that_speaks_both_is_left_to_the_operator() {
        assert_eq!(sniff(speaking(true, true).await).await, None);
    }

    #[tokio::test]
    async fn a_port_that_speaks_neither_is_left_to_the_operator() {
        assert_eq!(sniff(speaking(false, false).await).await, None);
        let closed = {
            let l = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
            l.local_addr().unwrap().port()
        };
        assert_eq!(sniff(closed).await, None);
    }

    // ---- https:// proxies (issue 37) -------------------------------------

    const TEST_CA: &[u8] = include_bytes!("../testdata/proxy-tls/ca.pem");
    const TEST_PROXY_CERT: &[u8] = include_bytes!("../testdata/proxy-tls/proxy.pem");
    const TEST_PROXY_KEY: &[u8] = include_bytes!("../testdata/proxy-tls/proxy.key");

    fn ring() -> Arc<tokio_rustls::rustls::crypto::CryptoProvider> {
        Arc::new(tokio_rustls::rustls::crypto::ring::default_provider())
    }

    /// A client config that trusts the test CA and nothing else.
    fn trusting_test_ca() -> Arc<tokio_rustls::rustls::ClientConfig> {
        use tokio_rustls::rustls::pki_types::{pem::PemObject, CertificateDer};
        let mut roots = tokio_rustls::rustls::RootCertStore::empty();
        roots.add(CertificateDer::from_pem_slice(TEST_CA).unwrap()).unwrap();
        let mut c = tokio_rustls::rustls::ClientConfig::builder_with_provider(ring())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();
        c.alpn_protocols = vec![b"http/1.1".to_vec()];
        Arc::new(c)
    }

    /// A real HTTPS proxy on loopback: TLS with a certificate for localhost
    /// and 127.0.0.1 from the test CA, then CONNECT inside the session. It
    /// answers 407 without the right login, 200 with it, and then echoes, so
    /// a test can see bytes cross the tunnel. Returns the port and the
    /// request heads it received.
    async fn tls_proxy() -> (u16, Arc<std::sync::Mutex<Vec<String>>>) {
        use tokio_rustls::rustls::pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer};
        let config = tokio_rustls::rustls::ServerConfig::builder_with_provider(ring())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![CertificateDer::from_pem_slice(TEST_PROXY_CERT).unwrap()],
                PrivateKeyDer::from_pem_slice(TEST_PROXY_KEY).unwrap(),
            )
            .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        let l = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = l.local_addr().unwrap().port();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = Arc::clone(&seen);
        tokio::spawn(async move {
            while let Ok((s, _)) = l.accept().await {
                let acceptor = acceptor.clone();
                let log = Arc::clone(&log);
                tokio::spawn(async move {
                    let Ok(mut s) = acceptor.accept(s).await else { return };
                    let Ok((head, _)) = read_request_head(&mut s).await else { return };
                    log.lock().unwrap().push(head.clone());
                    // "u:p"
                    if !head.contains("Proxy-Authorization: Basic dTpw") {
                        let _ = s.write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n").await;
                        return;
                    }
                    let _ = s.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").await;
                    let mut buf = [0u8; 64];
                    while let Ok(n) = s.read(&mut buf).await {
                        if n == 0 || s.write_all(&buf[..n]).await.is_err() {
                            break;
                        }
                    }
                });
            }
        });
        (port, seen)
    }

    fn login() -> Option<Credentials> {
        Some(Credentials { username: "u".into(), password: "p".into() })
    }

    #[test]
    fn https_and_http_addresses_parse_to_tls_and_plain() {
        let tls = |u: &str| match crate::parse_upstream(u).unwrap() {
            Upstream::Http { tls, .. } => tls,
            _ => panic!("{u}: wrong variant"),
        };
        assert!(tls("https://u:p@proxy.example:8443"));
        assert!(!tls("http://u:p@proxy.example:8080"));
    }

    /// The issue itself: CONNECT goes inside TLS, the login with it, and the
    /// tunnel carries bytes both ways.
    #[tokio::test]
    async fn an_https_proxy_gets_its_connect_inside_tls() {
        let (port, seen) = tls_proxy().await;
        for host in ["localhost", "127.0.0.1"] {
            let s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            let mut s = tls_to_proxy_with(s, host, trusting_test_ca()).await.unwrap();
            http_connect(&mut s, "example.com", 443, login().as_ref()).await.unwrap();
            s.write_all(b"ping").await.unwrap();
            let mut back = [0u8; 4];
            s.read_exact(&mut back).await.unwrap();
            assert_eq!(&back, b"ping", "through {host}");
        }
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert!(seen[0].starts_with("CONNECT example.com:443 HTTP/1.1"), "{}", seen[0]);
    }

    #[tokio::test]
    async fn a_wrong_login_inside_tls_is_still_a_wrong_login() {
        let (port, _) = tls_proxy().await;
        let s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let mut s = tls_to_proxy_with(s, "localhost", trusting_test_ca()).await.unwrap();
        let bad = Credentials { username: "u".into(), password: "wrong".into() };
        assert!(matches!(
            http_connect(&mut s, "example.com", 443, Some(&bad)).await,
            Err(RelayError::AuthRejected)
        ));
    }

    /// Through `dial`, as a profile reaches it, with the system's roots: the
    /// test CA is not among them, so this is the certificate refusal, not a
    /// silent pass. A proxy whose certificate is not checked hands its
    /// password to whoever sits in between.
    #[tokio::test]
    async fn an_untrusted_certificate_is_refused_not_ignored() {
        let (port, seen) = tls_proxy().await;
        let relay = Relay::new(Upstream::Http { host: "127.0.0.1".into(), port, auth: login(), tls: true });
        match relay.dial("example.com", 443).await.map(|_| ()) {
            Err(RelayError::ProxyCertificate(why)) => assert!(why.contains("UnknownIssuer"), "{why}"),
            other => panic!("expected a certificate refusal, got {other:?}"),
        }
        assert!(seen.lock().unwrap().is_empty(), "the CONNECT left before the certificate was trusted");
    }

    /// The "HTTPS proxy" of many sellers: plain HTTP with CONNECT. It reads
    /// the ClientHello as a request line and answers 400 in plain text.
    #[tokio::test]
    async fn a_plain_http_proxy_saved_as_https_is_told_to_use_http() {
        let (host, port) = fake_proxy(b"HTTP/1.1 400 Bad Request\r\n\r\n", false).await;
        let relay = Relay::new(Upstream::Http { host, port, auth: None, tls: true });
        match relay.dial("example.com", 443).await.map(|_| ()) {
            Err(RelayError::WrongProtocol { expected, saw }) => {
                assert_eq!(expected, "HTTPS");
                assert!(saw.contains("http://"), "{saw}");
            }
            other => panic!("expected a protocol mismatch, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_proxy_that_hangs_up_on_tls_is_named_too() {
        let (host, port) = fake_proxy(b"", true).await;
        let relay = Relay::new(Upstream::Http { host, port, auth: None, tls: true });
        match relay.dial("example.com", 443).await.map(|_| ()) {
            Err(RelayError::WrongProtocol { expected, saw }) => {
                assert_eq!(expected, "HTTPS");
                assert!(saw.contains("http://"), "{saw}");
            }
            other => panic!("expected a protocol mismatch, got {other:?}"),
        }
    }

    #[test]
    fn the_start_page_names_an_https_proxy_as_https() {
        let r = Relay::new(Upstream::Http { host: "h".into(), port: 1, auth: None, tls: true });
        assert_eq!(r.upstream_label(), "https://h:1");
    }

    /// A listener that accepts one connection and then does what `then` says.
    ///
    /// Real sockets rather than a trait: the failures under test are things a
    /// far end does on the wire — answers in another protocol, hangs up, says
    /// nothing — and a mock that implements the happy path would not be able to
    /// do any of them.
    async fn fake_proxy(then: &'static [u8], hang_up: bool) -> (String, u16) {
        let l = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = l.accept().await {
                use tokio::io::AsyncWriteExt;
                if !then.is_empty() {
                    let _ = s.write_all(then).await;
                }
                if hang_up {
                    let _ = s.shutdown().await;
                } else {
                    // Hold the socket open and say nothing further. Dropping it
                    // would be an answer of its own.
                    std::future::pending::<()>().await;
                }
            }
        });
        ("127.0.0.1".to_string(), port)
    }

    /// The failure this whole change exists for, measured 22.09.2026: a mobile
    /// HTTP proxy saved as socks5.
    ///
    /// The old code read the `H` of `HTTP/1.1` as a SOCKS version byte, decided
    /// it was not 5, and returned AuthRejected — so the interface told the
    /// operator their password was refused, and they went to their provider to
    /// reset a password that had never been wrong.
    #[tokio::test]
    async fn an_http_proxy_addressed_as_socks5_names_the_protocol_not_the_password() {
        let (host, port) = fake_proxy(b"HTTP/1.1 400 Bad Request\r\n\r\n", false).await;
        let relay = Relay::new(Upstream::Socks5 { host, port, auth: None });

        // Mapped to () so a failure can be printed: a live socket is not Debug.
        match relay.dial("example.com", 443).await.map(|_| ()) {
            Err(RelayError::WrongProtocol { expected, saw }) => {
                assert_eq!(expected, "SOCKS5");
                assert!(saw.contains("http://"), "{saw}");
            }
            other => panic!("expected a protocol mismatch, got {other:?}"),
        }
    }

    /// The other direction: a SOCKS5 server reads the `C` of CONNECT as a
    /// version it does not know and hangs up without a word.
    #[tokio::test]
    async fn a_socks_proxy_addressed_as_http_names_the_protocol() {
        let (host, port) = fake_proxy(b"", true).await;
        let relay = Relay::new(Upstream::Http { host, port, auth: None, tls: false });

        // Mapped to () so a failure can be printed: a live socket is not Debug.
        match relay.dial("example.com", 443).await.map(|_| ()) {
            Err(RelayError::WrongProtocol { expected, saw }) => {
                assert_eq!(expected, "HTTP");
                assert!(saw.contains("socks5://"), "{saw}");
            }
            other => panic!("expected a protocol mismatch, got {other:?}"),
        }
    }

    /// Silence has to end somewhere.
    ///
    /// There was no bound on the handshake at all until now, so an upstream
    /// that took the connection and said nothing left every tab in the profile
    /// loading forever — no error page, nothing in the log, nothing to act on.
    /// `diagnose` had its own timeout, which is why the step-by-step check
    /// reported a fault the launch path could not.
    ///
    /// Paused time: the read never completes, so the runtime goes idle and the
    /// clock jumps to the timeout instead of the test taking eight seconds.
    #[tokio::test(start_paused = true)]
    async fn a_proxy_that_takes_the_connection_and_says_nothing_gives_up() {
        let (host, port) = fake_proxy(b"", false).await;
        // Connected here rather than through `dial`, so the only timer in this
        // test is the handshake's. Under a paused clock a second timeout could
        // fire first and the test would pass for the wrong reason.
        let mut s = TcpStream::connect((host.as_str(), port)).await.unwrap();

        match socks5_connect(&mut s, "example.com", 443, None, TUNNEL_TIMEOUT).await {
            Err(RelayError::WrongProtocol { expected, saw }) => {
                assert_eq!(expected, "SOCKS5");
                assert!(saw.contains("said nothing"), "{saw}");
            }
            other => panic!("expected the handshake to give up, got {other:?}"),
        }
    }

    /// A proxy that answers its greeting at once and the CONNECT only after
    /// `delay`, as a proxy does whose route to the site is slow. `None` never
    /// answers the CONNECT at all.
    async fn slow_tunnel_proxy(socks: bool, delay: Option<std::time::Duration>) -> (String, u16) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = l.accept().await {
                let mut buf = [0u8; 1024];
                if socks {
                    let _ = s.read(&mut buf).await; // greeting
                    let _ = s.write_all(&[0x05, 0x00]).await;
                }
                let _ = s.read(&mut buf).await; // CONNECT
                match delay {
                    Some(d) => tokio::time::sleep(d).await,
                    None => std::future::pending::<()>().await,
                }
                let reply: &[u8] = if socks {
                    &[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]
                } else {
                    b"HTTP/1.1 200 Connection established\r\n\r\n"
                };
                let _ = s.write_all(reply).await;
                std::future::pending::<()>().await;
            }
        });
        ("127.0.0.1".to_string(), port)
    }

    /// The tester's captcha (14.12.2026): the proxy took longer than eight
    /// seconds to reach www.gstatic.com and the relay refused the tunnel. A
    /// CONNECT answered after the greeting's limit is still a tunnel, over
    /// HTTP and over SOCKS5 alike.
    ///
    /// Real time, nine seconds, both at once: under a paused clock the runtime
    /// sits idle while the fake proxy's read is still on the wire, jumps
    /// straight to the relay's own timer, and the test fails for a reason the
    /// relay does not have.
    #[tokio::test]
    async fn a_proxy_slow_to_reach_the_site_still_gets_its_tunnel() {
        let slow = Some(HANDSHAKE_TIMEOUT + std::time::Duration::from_secs(1));
        let (host, port) = slow_tunnel_proxy(false, slow).await;
        let http = Relay::new(Upstream::Http { host, port, auth: None, tls: false });
        let (host, port) = slow_tunnel_proxy(true, slow).await;
        let socks = Relay::new(Upstream::Socks5 { host, port, auth: None });
        let (h, s) = tokio::join!(http.dial("www.gstatic.com", 443), socks.dial("www.gstatic.com", 443));
        if let Err(e) = h {
            panic!("HTTP: {e:?}");
        }
        if let Err(e) = s {
            panic!("SOCKS5: {e:?}");
        }
    }

    /// And a CONNECT that is never answered ends at the relay's limit, named as
    /// a CONNECT that went unanswered: the proxy spoke HTTP on every other
    /// request, so "not a HTTP proxy" sent whoever read it the wrong way. The
    /// limit is shortened here; its value is the constant's business.
    #[tokio::test]
    async fn an_unanswered_connect_gives_up_and_says_so() {
        for socks in [false, true] {
            let (host, port) = slow_tunnel_proxy(socks, None).await;
            let upstream = if socks {
                Upstream::Socks5 { host, port, auth: None }
            } else {
                Upstream::Http { host, port, auth: None, tls: false }
            };
            let mut relay = Relay::new(upstream);
            relay.tunnel_timeout = std::time::Duration::from_secs(1);
            match relay.dial("www.gstatic.com", 443).await {
                Err(RelayError::ConnectRejected { target, reason }) => {
                    assert_eq!(target, "www.gstatic.com:443");
                    assert!(reason.contains("no answer within 1 s"), "{reason}");
                }
                Err(other) => panic!("socks={socks}: expected an unanswered CONNECT, got {other:?}"),
                Ok(_) => panic!("socks={socks}: a proxy that never answered gave a tunnel"),
            }
        }
    }

    /// With no proxy there is no handshake to get wrong: the relay opens the
    /// socket itself. The listener here answers nothing — reaching it is the
    /// whole assertion.
    #[tokio::test]
    async fn with_no_proxy_the_relay_dials_out_itself() {
        let l = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = l.accept().await;
            std::future::pending::<()>().await;
        });

        // A relay for a check may reach this machine (`reaching_local`); a
        // profile's may not, which is the next test.
        let relay = Relay::new(Upstream::Direct).reaching_local();
        assert!(relay.dial("127.0.0.1", port).await.map(|_| ()).is_ok());
    }

    /// A name that resolves to this machine, through a relay with no proxy.
    ///
    /// `127.1` is not an address to Rust, so `is_local_target` lets it pass as
    /// a name — and the OS resolver reads it as 127.0.0.1 (inet_aton). The
    /// same path a public name with a private answer takes (sslip.io, DNS
    /// rebinding), without needing the network to test it.
    #[tokio::test]
    async fn with_no_proxy_a_name_that_resolves_here_is_refused() {
        let l = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = l.local_addr().unwrap().port();
        let reached = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let r = reached.clone();
        tokio::spawn(async move {
            while let Ok((s, _)) = l.accept().await {
                r.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                std::mem::forget(s);
            }
        });
        assert!(!is_local_target("127.1"), "the premise: the name rule does not see it");

        let relay = Relay::new(Upstream::Direct);
        match relay.dial("127.1", port).await.map(|_| ()) {
            Err(RelayError::ConnectRejected { reason, .. }) => assert!(reason.contains("127.0.0.1"), "{reason}"),
            other => panic!("expected a refusal, got {other:?}"),
        }
        // Through the whole relay too: 502, and the listener never hears of it.
        let (rport, task) = relay.serve(0).await.unwrap();
        let answer = connect_through(rport, &format!("127.1:{port}")).await;
        assert!(answer.starts_with("HTTP/1.1 502"), "{answer:?}");
        assert_eq!(reached.load(std::sync::atomic::Ordering::SeqCst), 0);
        task.abort();
    }

    /// 本机的私有地址，各带一个监听，而且已经确认从本机真的连得上。
    ///
    /// 自己到不了自己的监听有两种常见原因：开着 VPN 时，连往本机地址的流量被路由
    /// 进隧道（macOS 上是 utun）；macOS 的应用防火墙把发给未签名测试程序的非回环
    /// 入站连接静默丢掉。两种都是这台机器的设置，说明不了中继的问题，所以先验证，
    /// 再换下一个接口的地址；一个都不通才返回原因，由测试打印 SKIPPED。
    async fn private_listeners() -> Result<Vec<(std::net::IpAddr, tokio::net::TcpListener)>, String> {
        let mut candidates: Vec<std::net::IpAddr> = Vec::new();
        // The source address the OS would use toward a private network. No
        // packet is sent: a UDP connect only picks the route.
        let probe = std::net::UdpSocket::bind("0.0.0.0:0").unwrap();
        if let Ok(a) = probe.connect("10.255.255.254:9").and_then(|_| probe.local_addr()) {
            candidates.push(a.ip());
        }
        // 其余接口的地址：从系统命令的输出里挑出一切像 IPv4 的词。掩码、广播地址
        // 和网关混在里面也没关系，绑定不上的自然落选。
        for (cmd, args) in [("ifconfig", &[][..]), ("ip", &["-4", "addr"][..]), ("ipconfig", &[][..])] {
            if let Ok(out) = std::process::Command::new(cmd).args(args).output() {
                let text = String::from_utf8_lossy(&out.stdout).into_owned();
                candidates.extend(
                    text.split(|c: char| !c.is_ascii_digit() && c != '.')
                        .filter_map(|w| w.parse::<std::net::Ipv4Addr>().ok())
                        .map(std::net::IpAddr::from),
                );
            }
        }
        let mut tried = Vec::new();
        let mut found = Vec::new();
        for ip in candidates {
            if !xiumbrowser_shared::domains::is_private_network(ip) || tried.contains(&ip) {
                continue;
            }
            tried.push(ip);
            let Ok(listener) = tokio::net::TcpListener::bind((ip, 0)).await else {
                continue;
            };
            let addr = listener.local_addr().unwrap();
            let both = async { tokio::join!(TcpStream::connect(addr), listener.accept()) };
            match tokio::time::timeout(std::time::Duration::from_secs(1), both).await {
                Ok((Ok(out), Ok((_, peer)))) if out.local_addr().ok() == Some(peer) => found.push((ip, listener)),
                other => eprintln!("{ip} is this machine's, but a listener there cannot be reached from here ({other:?})"),
            }
        }
        if found.is_empty() {
            return Err(format!("no private address of this machine can be reached from it (tried {tried:?})"));
        }
        Ok(found)
    }

    /// The case that was measured: a public DNS name whose answer is a
    /// private address of this machine. Needs DNS and a private address; says
    /// SKIPPED rather than passing quietly without them.
    #[tokio::test]
    async fn with_no_proxy_a_public_name_with_a_private_answer_is_refused() {
        let found = match private_listeners().await {
            Ok(found) => found,
            Err(why) => {
                eprintln!("SKIPPED: {why}");
                return;
            }
        };
        let mut usable = None;
        for (ip, listener) in found {
            let name = format!("{}.sslip.io", ip.to_string().replace('.', "-"));
            let resolves = tokio::net::lookup_host((name.as_str(), 80)).await.map(|mut a| a.any(|a| a.ip() == ip)).unwrap_or(false);
            if resolves {
                usable = Some((name, listener));
                break;
            }
            eprintln!("{name} does not resolve to {ip} here");
        }
        let Some((name, target)) = usable else {
            eprintln!("SKIPPED: no sslip.io name resolves to an address of this machine here");
            return;
        };
        let tport = target.local_addr().unwrap().port();
        let reached = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let r = reached.clone();
        tokio::spawn(async move {
            while let Ok((s, _)) = target.accept().await {
                r.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                std::mem::forget(s);
            }
        });

        let (port, task) = Relay::new(Upstream::Direct).serve(0).await.unwrap();
        let answer = connect_through(port, &format!("{name}:{tport}")).await;
        assert!(answer.starts_with("HTTP/1.1 502"), "{answer:?}");
        assert_eq!(reached.load(std::sync::atomic::Ordering::SeqCst), 0, "{name} reached the LAN");
        task.abort();

        // The control: named in a @local list, the same name does open.
        let list = std::sync::Arc::new(crate::blocklist::Blocklist::parse(&format!("@local\n{name}\n")));
        let (port, task) = Relay::new(Upstream::Direct).blocking(list).serve(0).await.unwrap();
        let answer = connect_through(port, &format!("{name}:{tport}")).await;
        assert!(answer.starts_with("HTTP/1.1 200"), "{answer:?}");
        assert_eq!(settled(&reached, 1).await, 1);
        task.abort();
    }

    /// And a public name with a public answer still dials, from the address
    /// it resolved to. Needs DNS; skipped without it.
    #[tokio::test]
    async fn with_no_proxy_a_public_name_still_dials() {
        if tokio::net::lookup_host(("example.com", 80)).await.is_err() {
            eprintln!("SKIPPED: no DNS");
            return;
        }
        let relay = Relay::new(Upstream::Direct);
        assert!(relay.dial("example.com", 80).await.map(|_| ()).is_ok());
    }

    /// A real SOCKS5 refusal still reads as one. Without this the change above
    /// could have turned every authentication failure into "wrong protocol",
    /// which is the same mistake pointing the other way.
    #[tokio::test]
    async fn a_socks5_proxy_that_refuses_the_password_still_says_so() {
        // 0x05 0xFF: version 5, "no acceptable methods".
        let (host, port) = fake_proxy(b"\x05\xff", false).await;
        let relay = Relay::new(Upstream::Socks5 {
            host,
            port,
            auth: Some(Credentials { username: "u".into(), password: "p".into() }),
        });

        // Mapped to () so a failure can be printed: a live socket is not Debug.
        match relay.dial("example.com", 443).await.map(|_| ()) {
            Err(RelayError::NoLoginAccepted) => {}
            other => panic!("expected an auth refusal, got {other:?}"),
        }
    }

    /// A SOCKS5 server that wants a login and bends RFC 1929/1928 in one place,
    /// then answers one HTTP request with a small JSON body, as an IP checker.
    async fn quirky_socks5(auth_reply: &'static [u8], connect_reply: &'static [u8]) -> u16 {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    let _ = s.read(&mut buf).await; // greeting
                    let _ = s.write_all(&[0x05, 0x02]).await;
                    let _ = s.read(&mut buf).await; // login
                    let _ = s.write_all(auth_reply).await;
                    let _ = s.read(&mut buf).await; // CONNECT
                    let _ = s.write_all(connect_reply).await;
                    let mut head = Vec::new();
                    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                        match s.read(&mut buf).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => head.extend_from_slice(&buf[..n]),
                        }
                    }
                    let body = br#"{"ip":"192.0.2.7"}"#;
                    let _ = s
                        .write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes())
                        .await;
                    let _ = s.write_all(body).await;
                });
            }
        });
        port
    }

    /// The check goes the profile's way, so a proxy the browser can use passes
    /// it (tester, 13.10.2026: curl through his SOCKS5 proxy reached ipinfo.io
    /// from his machine; the check said "SOCKS error: failed parsing server
    /// response"). Two departures from the RFCs that reqwest's SOCKS5 client
    /// refuses and this relay, like curl, takes: a login reply with version 5
    /// instead of 1, and a CONNECT reply whose reserved byte is not 0. Which
    /// one his provider sends is not known -- its login does not work from
    /// here -- so both are pinned.
    #[tokio::test]
    async fn a_check_passes_a_proxy_the_profile_can_use() {
        const OK_CONNECT: &[u8] = &[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0];
        const RSV_CONNECT: &[u8] = &[0x05, 0x00, 0x01, 0x01, 0, 0, 0, 0, 0, 0];
        for (name, auth, connect) in [
            ("login reply version 5", &[0x05u8, 0x00][..], OK_CONNECT),
            ("reserved byte 1", &[0x01u8, 0x00][..], RSV_CONNECT),
        ] {
            let port = quirky_socks5(auth, connect).await;
            let upstream = Upstream::Socks5 {
                host: "127.0.0.1".into(),
                port,
                auth: Some(Credentials { username: "u__cr.us;sessttl.60".into(), password: "p".into() }),
            };
            let via = via(upstream, std::time::Duration::from_secs(10)).await.unwrap();
            let body: serde_json::Value = via
                .client()
                .get("http://exit.test/json")
                .send()
                .await
                .unwrap_or_else(|e| panic!("{name}: {e:?}"))
                .json()
                .await
                .unwrap();
            assert_eq!(body["ip"], "192.0.2.7", "{name}");

            // The control: the same server through reqwest's own SOCKS5
            // client gives the tester's sentence.
            let direct = reqwest::Client::builder()
                .proxy(reqwest::Proxy::all(format!("socks5h://u:p@127.0.0.1:{port}")).unwrap())
                .build()
                .unwrap();
            let e = direct.get("http://exit.test/json").send().await.expect_err(name);
            let mut chain = e.to_string();
            let mut src = std::error::Error::source(&e);
            while let Some(s) = src {
                chain.push_str(&format!(" | {s}"));
                src = s.source();
            }
            assert!(chain.contains("failed parsing server response"), "{name}: {chain}");
        }
    }

    /// The blocklist, through the relay rather than through the matcher.
    ///
    /// The matcher has its own tests; this one asserts that the refusal happens
    /// where it is supposed to — BEFORE the upstream is dialled. The upstream
    /// here is a port with nothing on it, so if the block did not fire first
    /// the answer would be 502 rather than 403, and the test would say so.
    #[tokio::test]
    async fn a_blocked_host_is_refused_before_the_upstream_is_dialled() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let list = std::sync::Arc::new(crate::blocklist::Blocklist::parse("doubleclick.net"));
        let relay = Relay::new(Upstream::Http {
            // Nothing listens here. Reaching it at all is the failure.
            host: "127.0.0.1".into(),
            port: 1,
            auth: None,
            tls: false,
        })
        .blocking(list);

        let (port, task) = relay.serve(0).await.unwrap();

        async fn ask(port: u16, host: &str) -> String {
            let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            s.write_all(format!("CONNECT {host}:443 HTTP/1.1\r\nHost: {host}\r\n\r\n").as_bytes())
                .await
                .unwrap();
            let mut buf = [0u8; 64];
            let n = s.read(&mut buf).await.unwrap_or(0);
            String::from_utf8_lossy(&buf[..n]).to_string()
        }

        let blocked = ask(port, "ad.doubleclick.net").await;
        assert!(blocked.starts_with("HTTP/1.1 403"), "{blocked:?}");

        // The control: an unblocked host reaches the dial and fails there, so
        // the 403 above is the list and not the relay refusing everything.
        let allowed = ask(port, "example.com").await;
        assert!(allowed.starts_with("HTTP/1.1 502"), "{allowed:?}");

        task.abort();
    }


    /// A CONNECT through a relay on `port`, and the first bytes of the answer.
    async fn connect_through(port: u16, target: &str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut buf = [0u8; 64];
        let n = s.read(&mut buf).await.unwrap_or(0);
        String::from_utf8_lossy(&buf[..n]).to_string()
    }

    /// The listener's count, once its accept task has had the chance to run:
    /// the relay answers 200 as soon as connect() returns, which can be before
    /// the accepting side has counted anything.
    async fn settled(counter: &std::sync::atomic::AtomicUsize, want: usize) -> usize {
        for _ in 0..100 {
            let n = counter.load(std::sync::atomic::Ordering::SeqCst);
            if n >= want {
                return n;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        counter.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// An upstream that counts the connections it is offered.
    async fn counting_upstream() -> (Upstream, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        let l = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = l.local_addr().unwrap().port();
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let h = hits.clone();
        tokio::spawn(async move {
            while let Ok((s, _)) = l.accept().await {
                h.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                drop(s);
            }
        });
        (Upstream::Http { host: "127.0.0.1".into(), port, auth: None, tls: false }, hits)
    }

    /// A `@local` name that resolves outside private space — here to
    /// loopback, where the agent's own API lives — is refused, and the proxy
    /// never hears of it either.
    #[tokio::test]
    async fn a_local_name_that_resolves_outside_private_space_goes_nowhere() {
        let (upstream, hits) = counting_upstream().await;
        let list = std::sync::Arc::new(crate::blocklist::Blocklist::parse("@local\nlocalhost.localdomain\nfoo.localhost\n"));
        let relay = Relay::new(upstream).blocking(list);
        let (port, task) = relay.serve(0).await.unwrap();

        let answer = connect_through(port, "foo.localhost:443").await;
        assert!(answer.starts_with("HTTP/1.1 502"), "{answer:?}");
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 0, "the name reached the proxy");

        // The control: an ordinary host does go to the proxy.
        let _ = connect_through(port, "example.com:443").await;
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
        task.abort();
    }

    /// The whole feature, end to end: a private address of this machine,
    /// named in a `@local` list, is dialled directly and the proxy is not
    /// asked. Unlisted, the same address is refused as before.
    ///
    /// Needs this machine to have a private address on some interface, which
    /// a laptop on any home or office network does. Without one there is
    /// nothing to dial, and the test says so instead of passing quietly.
    #[tokio::test]
    async fn a_listed_private_address_is_dialled_from_this_machine() {
        let (ip, target) = match private_listeners().await {
            Ok(mut found) => found.swap_remove(0),
            Err(why) => {
                eprintln!("SKIPPED: {why}");
                return;
            }
        };
        let tport = target.local_addr().unwrap().port();
        let reached = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let r = reached.clone();
        tokio::spawn(async move {
            while let Ok((s, _)) = target.accept().await {
                r.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                std::mem::forget(s);
            }
        });

        let (upstream, hits) = counting_upstream().await;
        let list = std::sync::Arc::new(crate::blocklist::Blocklist::parse(&format!("@local\n{ip}\n")));
        let (port, task) = Relay::new(upstream.clone()).blocking(list).serve(0).await.unwrap();
        let answer = connect_through(port, &format!("{ip}:{tport}")).await;
        assert!(answer.starts_with("HTTP/1.1 200"), "{answer:?}");
        assert_eq!(settled(&reached, 1).await, 1);
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 0, "a local host went to the proxy");
        task.abort();

        let (port, task) = Relay::new(upstream).serve(0).await.unwrap();
        let answer = connect_through(port, &format!("{ip}:{tport}")).await;
        assert!(answer.starts_with("HTTP/1.1 502"), "unlisted: {answer:?}");
        assert_eq!(settled(&reached, 1).await, 1);
        task.abort();
    }

    #[test]
    fn nothing_on_this_machine_or_its_network_is_a_target() {
        for h in [
            "127.0.0.1", "127.8.8.8", "localhost", "LOCALHOST", "foo.localhost", "printer.local",
            "10.0.0.5", "192.168.1.1", "172.16.0.1", "172.31.255.255", "169.254.169.254",
            "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1",
        ] {
            assert!(is_local_target(h), "{h} should be refused");
        }
        for h in ["localhost.", "printer.local.", "[::1]"] {
            assert!(is_local_target(h), "{h} should be refused");
        }
        for h in ["example.com", "8.8.8.8", "172.32.0.1", "2001:db8::1", "xiumbrowser.invalid", "11.0.0.1"] {
            assert!(!is_local_target(h), "{h} should pass");
        }
    }

    #[test]
    fn a_proxy_password_never_reaches_a_log_line() {
        // Every launch and every proxy check logs the upstream at INFO. The
        // derived Debug put the password in that line.
        let up = Upstream::Socks5 {
            host: "exit.example".into(),
            port: 1080,
            auth: Some(Credentials {
                username: "bob".into(),
                password: "s3cr3t-proxy-password".into(),
            }),
        };
        let printed = format!("{up:?}");
        assert!(!printed.contains("s3cr3t"), "the password is in the log: {printed}");
        assert!(printed.contains("bob"), "the username is what tells two accounts apart");
    }

    #[test]
    fn parses_connect_target() {
        let (m, t) = parse_request_line("CONNECT example.com:443 HTTP/1.1\r\n").unwrap();
        assert_eq!(m, "CONNECT");
        assert_eq!(split_host_port(&t, 443).unwrap(), ("example.com".into(), 443));
    }

    #[test]
    fn defaults_port_when_absent() {
        assert_eq!(split_host_port("example.com", 443).unwrap().1, 443);
    }

    #[test]
    fn handles_ipv6_literals() {
        let (h, p) = split_host_port("[2606:4700::1111]:8443", 443).unwrap();
        assert_eq!(h, "2606:4700::1111");
        assert_eq!(p, 8443);
    }

    #[test]
    fn the_start_page_is_recognised_however_it_is_addressed() {
        let r = Relay::new(Upstream::Http { host: "h".into(), port: 1, auth: None, tls: false });
        let t = r.token.clone();
        // With the token: answered, in both request forms.
        assert_eq!(r.route(&format!("http://xiumbrowser.invalid/{t}/"), ""), Some(Route::Start));
        assert_eq!(r.route(&format!("/{t}/"), "Host: xiumbrowser.invalid\r\n"), Some(Route::Start));
        assert_eq!(r.route(&format!("http://xiumbrowser.invalid:80/{t}/probe/"), ""), Some(Route::Probe));
        assert_eq!(r.route(&format!("http://xiumbrowser.invalid/{t}/probe/probe.js?x=1"), ""), Some(Route::ProbeJs));
        assert_eq!(r.route(&format!("http://xiumbrowser.invalid/{t}/nothing"), ""), Some(Route::Missing));
        // Without it: NOT ours. Forwarded upstream and failing there is what a
        // real browser behind a real proxy does with a name that does not
        // resolve, and answering would be the tell.
        assert_eq!(r.route("http://xiumbrowser.invalid/", ""), None);
        assert_eq!(r.route("http://xiumbrowser.invalid/save", ""), None);
        assert_eq!(r.route(&format!("http://xiumbrowser.invalid/{}x/", &t[..31]), ""), None);
        // Other hosts, never.
        assert_eq!(r.route("http://example.com/", ""), None);
        assert_eq!(r.route("http://notxiumbrowser.invalid/", ""), None);
        // Loopback only once there is a port, and only on that port.
        assert_eq!(r.route(&format!("http://127.0.0.1:4444/{t}/probe/"), ""), None);
        let _ = r.port.set(4444);
        assert_eq!(r.route(&format!("http://127.0.0.1:4444/{t}/probe/"), ""), Some(Route::Probe));
        assert_eq!(r.route(&format!("http://127.0.0.1:4445/{t}/probe/"), ""), None);
    }

    #[test]
    fn the_start_page_escapes_what_it_prints() {
        // The exit label comes from a proxy hostname the operator typed. It is
        // shown, so it must not be able to close the tag it sits in.
        let page = start_page("<script>alert(1)</script>", None);
        assert!(!page.contains("<script>alert(1)"), "exit label was not escaped");
    }

    #[test]
    fn rewrites_absolute_uri_to_origin_form() {
        let head = "GET http://example.com/a?b=1 HTTP/1.1\r\n\
                    Host: example.com\r\n\
                    Proxy-Connection: Keep-Alive\r\n\
                    Proxy-Authorization: Basic zzz\r\n\
                    Accept: */*\r\n\r\n";
        let out = String::from_utf8(Request::from_browser(head.as_bytes()).unwrap().head).unwrap();
        assert!(out.starts_with("GET /a?b=1 HTTP/1.1\r\n"));
        assert!(!out.to_lowercase().contains("proxy-authorization"));
        assert!(!out.to_lowercase().contains("proxy-connection"));
        assert!(out.contains("Accept: */*"));
    }

    #[test]
    fn base64_matches_rfc_vectors() {
        assert_eq!(base64(b"user:pass"), "dXNlcjpwYXNz");
        assert_eq!(base64(b"a"), "YQ==");
        assert_eq!(base64(b"ab"), "YWI=");
        assert_eq!(base64(b"abc"), "YWJj");
    }

    #[test]
    fn finds_end_of_headers() {
        assert_eq!(find_headers_end(b"GET / HTTP/1.1\r\n\r\nbody"), Some(18));
        assert_eq!(find_headers_end(b"GET / HTTP/1.1\r\n"), None);
    }

    #[test]
    fn a_navigation_to_this_machine_is_told_from_a_page_reaching_into_it() {
        let h = |extra: &str| format!("GET http://localhost:59957/auth/ HTTP/1.1\r\nHost: localhost:59957\r\n{extra}\r\n");
        let nav = "Sec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: document\r\n";
        // The login redirect, a pasted address, and the page loading itself.
        assert!(loopback_navigation("GET", "localhost", &h(nav)));
        assert!(loopback_navigation("GET", "127.0.0.1", &h("sec-fetch-site: none\r\nsec-fetch-mode: navigate\r\nsec-fetch-dest: document\r\n")));
        assert!(loopback_navigation("GET", "[::1]", &h(nav)));
        assert!(loopback_navigation("GET", "app.localhost", &h(nav)));
        assert!(loopback_navigation("GET", "localhost", &h("Sec-Fetch-Site: same-origin\r\nSec-Fetch-Mode: cors\r\nSec-Fetch-Dest: empty\r\n")));
        // What a page could do with it: fetch, an iframe, an image, a form post.
        assert!(!loopback_navigation("GET", "localhost", &h("Sec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: cors\r\nSec-Fetch-Dest: empty\r\n")));
        assert!(!loopback_navigation("GET", "localhost", &h("Sec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: iframe\r\n")));
        assert!(!loopback_navigation("GET", "localhost", &h("Sec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: no-cors\r\nSec-Fetch-Dest: image\r\n")));
        assert!(!loopback_navigation("POST", "localhost", &h(nav)));
        // No headers at all (not Chromium, or an old one): refused.
        assert!(!loopback_navigation("GET", "localhost", &h("")));
        // Not this machine: the LAN and .local stay closed even to navigation.
        assert!(!loopback_navigation("GET", "192.168.1.10", &h(nav)));
        assert!(!loopback_navigation("GET", "printer.local", &h(nav)));
        assert!(!loopback_navigation("GET", "localhost.evil.com", &h(nav)));
    }

    #[test]
    fn connection_close_replaces_keep_alive() {
        let out = connection_close(b"GET /a HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n");
        assert_eq!(out, b"GET /a HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    }

    /// The tester's case end to end: a login that ends on
    /// `http://localhost:<port>/auth/?code=…`. The navigation reaches the
    /// app on this machine directly (the proxy here is dead, so anything sent
    /// to it would fail), and a page's fetch to the same port does not.
    #[tokio::test]
    async fn a_login_redirect_to_localhost_reaches_the_app_and_a_page_fetch_does_not() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let app = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let aport = app.local_addr().unwrap().port();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let s2 = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut c, _)) = app.accept().await {
                let mut buf = vec![0u8; 4096];
                let n = c.read(&mut buf).await.unwrap_or(0);
                s2.lock().unwrap().push(String::from_utf8_lossy(&buf[..n]).to_string());
                let _ = c.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await;
            }
        });
        let dead = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let dport = dead.local_addr().unwrap().port();
        drop(dead);
        let relay = Relay::new(Upstream::Socks5 { host: "127.0.0.1".into(), port: dport, auth: None });
        let (rport, task) = relay.serve(0).await.unwrap();

        let ask = |extra: &'static str| async move {
            let mut s = tokio::net::TcpStream::connect(("127.0.0.1", rport)).await.unwrap();
            let req = format!(
                "GET http://localhost:{aport}/auth/?code=abc HTTP/1.1\r\nHost: localhost:{aport}\r\n\
                 Proxy-Connection: keep-alive\r\nConnection: keep-alive\r\n{extra}\r\n"
            );
            s.write_all(req.as_bytes()).await.unwrap();
            let mut out = String::new();
            let _ = tokio::time::timeout(std::time::Duration::from_secs(5), s.read_to_string(&mut out)).await;
            out
        };

        let answer = ask("Sec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: document\r\n").await;
        assert!(answer.starts_with("HTTP/1.1 200") && answer.ends_with("ok"), "{answer:?}");
        {
            let seen = seen.lock().unwrap();
            assert_eq!(seen.len(), 1);
            assert!(seen[0].starts_with("GET /auth/?code=abc HTTP/1.1\r\n"), "{:?}", seen[0]);
            assert!(seen[0].contains("\r\nConnection: close\r\n"), "{:?}", seen[0]);
            assert!(!seen[0].to_ascii_lowercase().contains("keep-alive"), "{:?}", seen[0]);
        }

        let answer = ask("Sec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: cors\r\nSec-Fetch-Dest: empty\r\n").await;
        assert_eq!(answer, "", "a page must see a network error, not a response");
        let answer = ask("Sec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: iframe\r\n").await;
        assert_eq!(answer, "", "a page must see a network error, not a response");
        assert_eq!(seen.lock().unwrap().len(), 1, "a page's request reached the app");
        task.abort();
    }
}

/// R9 双跳线路：连接顺序、认证归属、逐阶段失败与资源回收（docs/27b N09、N10、N14）。
#[cfg(test)]
mod route_tests {
    use super::*;
    use crate::route_testkit as kit;
    use std::sync::atomic::Ordering;

    /// 虚构登录，只用于本测试。
    const ENTRY_LOGIN: (&str, &str) = ("entry-user", "XB-R9-ENTRY-SECRET");
    const EXIT_LOGIN: (&str, &str) = ("exit-user", "XB-R9-EXIT-SECRET");

    fn hop(host: &str, port: u16, login: (&str, &str)) -> RouteHop {
        RouteHop {
            host: host.into(),
            port,
            auth: Some(Credentials { username: login.0.into(), password: login.1.into() }),
        }
    }

    fn plan(entry: RouteHop, exit: RouteHop) -> Arc<RoutePlan> {
        Arc::new(RoutePlan::https_pair(entry, exit).unwrap())
    }

    async fn connect_through(port: u16, target: &str) -> TcpStream {
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n").as_bytes()).await.unwrap();
        s
    }

    async fn status_line(s: &mut TcpStream) -> String {
        let (head, _) = read_request_head(s).await.unwrap();
        head.lines().next().unwrap_or_default().to_string()
    }

    /// 本机监听和出口共用同一条流；用保留域名检查两次 CONNECT 的目标与凭据归属。
    async fn expect_socks(s: &mut TcpStream, login: (&str, &str), target: Option<(&str, u16)>) {
        let mut greeting = [0; 4];
        s.read_exact(&mut greeting).await.unwrap();
        assert_eq!(greeting, [5, 2, 0, 2]);
        s.write_all(&[5, 2]).await.unwrap();
        assert_eq!(s.read_u8().await.unwrap(), 1);
        for expected in [login.0, login.1] {
            let mut bytes = vec![0; s.read_u8().await.unwrap() as usize];
            s.read_exact(&mut bytes).await.unwrap();
            assert_eq!(bytes, expected.as_bytes());
        }
        let Some((host, port)) = target else {
            s.write_all(&[1, 1]).await.unwrap();
            return;
        };
        s.write_all(&[1, 0]).await.unwrap();
        let mut request = [0; 4];
        s.read_exact(&mut request).await.unwrap();
        assert_eq!(request, [5, 1, 0, 3]);
        let mut bytes = vec![0; s.read_u8().await.unwrap() as usize];
        s.read_exact(&mut bytes).await.unwrap();
        assert_eq!(bytes, host.as_bytes());
        assert_eq!(s.read_u16().await.unwrap(), port);
        s.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).await.unwrap();
    }

    #[tokio::test]
    async fn mihomo_requires_both_hops_and_passes_names_to_the_correct_proxy() {
        for protocol in [ExitProtocol::Http, ExitProtocol::Socks5] {
            for fail in [None, Some(RouteStage::EntryTunnel), Some(RouteStage::ExitTunnel)] {
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let mut stream = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
                let (mut peer, _) = listener.accept().await.unwrap();
                let server = tokio::spawn(async move {
                    let target = (fail != Some(RouteStage::EntryTunnel)).then_some(("exit.example.test", 8888));
                    expect_socks(&mut peer, ENTRY_LOGIN, target).await;
                    if target.is_some() {
                        match protocol {
                            ExitProtocol::Socks5 => {
                                expect_socks(&mut peer, EXIT_LOGIN, fail.is_none().then_some(("site.example.test", 443))).await;
                            }
                            ExitProtocol::Http => {
                                let (head, _) = read_request_head(&mut peer).await.unwrap();
                                assert!(head.starts_with("CONNECT site.example.test:443 HTTP/1.1\r\n"));
                                let token = base64(format!("{}:{}", EXIT_LOGIN.0, EXIT_LOGIN.1).as_bytes());
                                assert!(head.contains(&format!("Proxy-Authorization: Basic {token}\r\n")));
                                let status = if fail.is_some() {
                                    407
                                } else {
                                    200
                                };
                                peer.write_all(format!("HTTP/1.1 {status} test\r\n\r\n").as_bytes()).await.unwrap();
                            }
                        }
                    }
                    // 认证失败时后面不能再有 CONNECT 或出口登录。
                    assert_eq!(peer.read(&mut [0]).await.unwrap(), 0);
                });
                let mut stages = Vec::new();
                let auth = hop("localhost", 1, ENTRY_LOGIN).auth.unwrap();
                let exit = hop("exit.example.test", 8888, EXIT_LOGIN);
                let result = tunnel_via_mihomo(
                    &mut stream, &auth, &exit, protocol, ("site.example.test", 443), HANDSHAKE_TIMEOUT,
                    &mut |stage, _| stages.push(stage),
                ).await;
                drop(stream);
                server.await.unwrap();
                if let Some(expected) = fail {
                    assert!(matches!(result, Err(RelayError::Route { stage, fault: RouteFault::AuthRejected, .. }) if stage == expected));
                    assert!(!stages.contains(&expected));
                } else {
                    result.unwrap();
                    assert_eq!(stages, [RouteStage::EntryTunnel, RouteStage::ExitTunnel]);
                }
            }
        }
    }

    /// 合法双跳：浏览器的 CONNECT 依次经过入口、出口到达目标，两端日志按顺序各一条，
    /// 各自只收到属于自己的登录；字节能双向穿过隧道。
    #[tokio::test]
    async fn two_hops_carry_a_tunnel_in_order_with_each_hop_its_own_login() {
        let log = kit::log();
        let site = kit::echo().await;
        let exit = kit::https_proxy("exit", EXIT_LOGIN, kit::hosts(&[("site.example.test", site.port)]), kit::Behaviour::Forward, Arc::clone(&log)).await;
        let entry = kit::https_proxy("entry", ENTRY_LOGIN, kit::hosts(&[]), kit::Behaviour::Forward, Arc::clone(&log)).await;
        let route = plan(hop("127.0.0.1", entry.port, ENTRY_LOGIN), hop("localhost", exit.port, EXIT_LOGIN));

        let (port, task) = Relay::new(Upstream::Route(route)).serve(0).await.unwrap();
        let mut s = connect_through(port, "site.example.test:443").await;
        assert_eq!(status_line(&mut s).await, "HTTP/1.1 200 Connection Established");
        s.write_all(b"ping").await.unwrap();
        let mut back = [0u8; 4];
        s.read_exact(&mut back).await.unwrap();
        assert_eq!(&back, b"ping");

        assert_eq!(
            *log.lock().unwrap(),
            vec![
                format!("entry: CONNECT localhost:{} auth=ok", exit.port),
                "exit: CONNECT site.example.test:443 auth=ok".to_string(),
            ]
        );
        assert_eq!(site.hits.load(Ordering::SeqCst), 1);

        // 资源回收：关闭客户端、停止中继后，两端代理上的连接都结束，中继端口不再接受连接。
        drop(s);
        task.abort();
        let _ = task.await;
        assert_eq!(kit::settle(&entry.active, 0).await, 0, "entry still holds a connection");
        assert_eq!(kit::settle(&exit.active, 0).await, 0, "exit still holds a connection");
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err(), "the relay port is still open");
    }

    /// 入口不可达：停在第一阶段，出口与目标都没有被访问，浏览器得到 502（不直连）。
    #[tokio::test]
    async fn an_unreachable_entry_stops_at_the_first_stage_and_fails_closed() {
        let log = kit::log();
        let site = kit::echo().await;
        let exit = kit::https_proxy("exit", EXIT_LOGIN, kit::hosts(&[("site.example.test", site.port)]), kit::Behaviour::Forward, Arc::clone(&log)).await;
        // 拿一个刚释放的端口当作「没有人监听」的入口。
        let dead = {
            let l = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            l.local_addr().unwrap().port()
        };
        let route = plan(hop("127.0.0.1", dead, ENTRY_LOGIN), hop("localhost", exit.port, EXIT_LOGIN));
        let (done, err) = trace_route(&route, "site.example.test", 443).await;
        assert!(done.is_empty());
        match err {
            Some(RelayError::Route { stage: RouteStage::EntryConnect, fault: RouteFault::Unreachable, .. }) => {}
            other => panic!("expected entry_connect/unreachable, got {other:?}"),
        }

        let (port, task) = Relay::new(Upstream::Route(route)).serve(0).await.unwrap();
        let mut s = connect_through(port, "site.example.test:443").await;
        assert_eq!(status_line(&mut s).await, "HTTP/1.1 502 Bad Gateway");
        task.abort();
        assert!(log.lock().unwrap().is_empty(), "the exit was reached without the entry");
        assert_eq!(site.hits.load(Ordering::SeqCst), 0, "the site was reached some other way");
    }

    /// 入口认证失败：归到入口隧道阶段；出口没有收到任何请求。
    #[tokio::test]
    async fn a_wrong_entry_login_is_the_entry_s_fault_and_the_exit_is_never_asked() {
        let log = kit::log();
        let exit = kit::https_proxy("exit", EXIT_LOGIN, kit::hosts(&[]), kit::Behaviour::Forward, Arc::clone(&log)).await;
        let entry = kit::https_proxy("entry", ENTRY_LOGIN, kit::hosts(&[]), kit::Behaviour::Forward, Arc::clone(&log)).await;
        let route = plan(hop("127.0.0.1", entry.port, ("entry-user", "wrong")), hop("localhost", exit.port, EXIT_LOGIN));
        let (done, err) = trace_route(&route, "site.example.test", 443).await;
        assert_eq!(done.iter().map(|(s, _)| *s).collect::<Vec<_>>(), vec![RouteStage::EntryConnect, RouteStage::EntryTls]);
        match err {
            Some(RelayError::Route { stage: RouteStage::EntryTunnel, fault: RouteFault::AuthRejected, .. }) => {}
            other => panic!("expected entry_tunnel/auth, got {other:?}"),
        }
        assert_eq!(*log.lock().unwrap(), vec![format!("entry: CONNECT localhost:{} auth=bad", exit.port)]);
    }

    /// 出口认证失败：入口已通过，归到出口隧道阶段；入口只看到一次去往出口的 CONNECT。
    #[tokio::test]
    async fn a_wrong_exit_login_is_the_exit_s_fault() {
        let log = kit::log();
        let exit = kit::https_proxy("exit", EXIT_LOGIN, kit::hosts(&[]), kit::Behaviour::Forward, Arc::clone(&log)).await;
        let entry = kit::https_proxy("entry", ENTRY_LOGIN, kit::hosts(&[]), kit::Behaviour::Forward, Arc::clone(&log)).await;
        let route = plan(hop("127.0.0.1", entry.port, ENTRY_LOGIN), hop("localhost", exit.port, ("exit-user", "wrong")));
        let (done, err) = trace_route(&route, "site.example.test", 443).await;
        assert_eq!(done.len(), 4, "{done:?}");
        let Some(RelayError::Route { stage: RouteStage::ExitTunnel, fault: RouteFault::AuthRejected, detail }) = err else {
            panic!("expected exit_tunnel/auth, got {err:?}");
        };
        // 错误文字不带任何一端的口令。
        assert!(!detail.contains("XB-R9") && !detail.contains("wrong"), "{detail}");
        assert_eq!(
            *log.lock().unwrap(),
            vec![
                format!("entry: CONNECT localhost:{} auth=ok", exit.port),
                "exit: CONNECT site.example.test:443 auth=bad".to_string(),
            ]
        );
    }

    /// 出口证书异常（名称不符）：停在出口 TLS 阶段，出口的登录没有发出。
    #[tokio::test]
    async fn an_exit_certificate_that_does_not_match_stops_before_the_exit_login() {
        let log = kit::log();
        let exit = kit::https_proxy("exit", EXIT_LOGIN, kit::hosts(&[]), kit::Behaviour::Forward, Arc::clone(&log)).await;
        // 入口把 exit.example.test 映射到出口；出口证书只覆盖 localhost / 127.0.0.1。
        let entry = kit::https_proxy("entry", ENTRY_LOGIN, kit::hosts(&[("exit.example.test", exit.port)]), kit::Behaviour::Forward, Arc::clone(&log)).await;
        let route = plan(hop("127.0.0.1", entry.port, ENTRY_LOGIN), hop("exit.example.test", exit.port, EXIT_LOGIN));
        let (_, err) = trace_route(&route, "site.example.test", 443).await;
        match err {
            Some(RelayError::Route { stage: RouteStage::ExitTls, fault: RouteFault::Certificate, .. }) => {}
            other => panic!("expected exit_tls/certificate, got {other:?}"),
        }
        let seen = log.lock().unwrap().clone();
        assert_eq!(seen[0], format!("entry: CONNECT exit.example.test:{} auth=ok", exit.port));
        assert!(!seen.iter().any(|l| l.starts_with("exit: CONNECT")), "the exit got a CONNECT: {seen:?}");
    }

    /// 入口不信任：入口证书不受信任时登录同样不发出（用系统根证书构造的计划）。
    #[tokio::test]
    async fn an_untrusted_entry_certificate_is_refused_before_its_login() {
        let log = kit::log();
        let entry = kit::https_proxy("entry", ENTRY_LOGIN, kit::hosts(&[]), kit::Behaviour::Forward, Arc::clone(&log)).await;
        let route = RoutePlan::HttpsPair {
            entry: hop("127.0.0.1", entry.port, ENTRY_LOGIN),
            exit: hop("localhost", 9, EXIT_LOGIN),
            tls: proxy_tls_config(),
        };
        let (_, err) = trace_route(&route, "site.example.test", 443).await;
        match err {
            Some(RelayError::Route { stage: RouteStage::EntryTls, fault: RouteFault::Certificate, .. }) => {}
            other => panic!("expected entry_tls/certificate, got {other:?}"),
        }
        assert!(log.lock().unwrap().iter().all(|l| !l.contains("CONNECT")));
    }

    /// 出口收下 CONNECT 后一直不回答：在出口隧道阶段超时，而不是挂住。
    #[tokio::test]
    async fn a_silent_exit_times_out_at_its_own_stage() {
        let log = kit::log();
        let exit = kit::https_proxy("exit", EXIT_LOGIN, kit::hosts(&[]), kit::Behaviour::Hang, Arc::clone(&log)).await;
        let entry = kit::https_proxy("entry", ENTRY_LOGIN, kit::hosts(&[]), kit::Behaviour::Forward, Arc::clone(&log)).await;
        let route = plan(hop("127.0.0.1", entry.port, ENTRY_LOGIN), hop("localhost", exit.port, EXIT_LOGIN));
        let started = std::time::Instant::now();
        let err = dial_route(&route, "site.example.test", 443, std::time::Duration::from_millis(300), &mut |_, _| {})
            .await
            .err();
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        match err {
            Some(RelayError::Route { stage: RouteStage::ExitTunnel, fault: RouteFault::Timeout, .. }) => {}
            other => panic!("expected exit_tunnel/timeout, got {other:?}"),
        }
    }

    /// 入口拒绝连到出口（502）：归到入口隧道阶段的「拒绝」，出口没有被访问。
    #[tokio::test]
    async fn an_entry_that_will_not_reach_the_exit_is_named() {
        let log = kit::log();
        let entry = kit::https_proxy("entry", ENTRY_LOGIN, kit::hosts(&[]), kit::Behaviour::RefuseOnward, Arc::clone(&log)).await;
        let route = plan(hop("127.0.0.1", entry.port, ENTRY_LOGIN), hop("localhost", 9, EXIT_LOGIN));
        let (_, err) = trace_route(&route, "site.example.test", 443).await;
        match err {
            Some(RelayError::Route { stage: RouteStage::EntryTunnel, fault: RouteFault::Refused, .. }) => {}
            other => panic!("expected entry_tunnel/refused, got {other:?}"),
        }
    }

    /// 同一节点不能既是入口又是出口。
    #[test]
    fn a_route_through_one_proxy_twice_is_refused() {
        assert!(RoutePlan::https_pair(hop("gw.example.test", 443, ENTRY_LOGIN), hop("GW.example.test", 443, EXIT_LOGIN)).is_err());
    }

    /// 计划与错误的调试输出不带口令。
    #[test]
    fn a_route_plan_never_prints_a_password() {
        let p = RoutePlan::https_pair(hop("a.example.test", 1, ENTRY_LOGIN), hop("b.example.test", 2, EXIT_LOGIN)).unwrap();
        let printed = format!("{:?}", Upstream::Route(Arc::new(p)));
        assert!(!printed.contains("XB-R9"), "{printed}");
        assert!(printed.contains("entry-user"));
    }

    /// 启动页写出两跳的地址，不写登录。
    #[test]
    fn the_start_page_names_both_hops_without_logins() {
        let p = RoutePlan::https_pair(hop("a.example.test", 1, ENTRY_LOGIN), hop("b.example.test", 2, EXIT_LOGIN)).unwrap();
        let label = Relay::new(Upstream::Route(Arc::new(p))).upstream_label();
        assert_eq!(label, "route https://a.example.test:1 → https://b.example.test:2");
    }
}

/// 明文 HTTP 逐请求转发：源站实际收到的字节、换主机、分界、拒绝时的沉默。
#[cfg(test)]
mod plain_http_tests {
    use super::*;
    use std::sync::Mutex;
    use std::time::Duration;

    /// 源站的一步：等新收到的字节里出现 `until`，然后回 `reply`。
    type Step = (&'static [u8], &'static [u8]);

    const HEAD_END: &[u8] = b"\r\n\r\n";
    const OK_A: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\na";
    const OK_B: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nb";

    /// 一条到源站的连接：CONNECT 的目标，和隧道建立后收到的全部字节。
    #[derive(Default, Clone, Debug)]
    struct Seen {
        target: String,
        bytes: Vec<u8>,
    }

    impl Seen {
        fn text(&self) -> String {
            String::from_utf8_lossy(&self.bytes).into_owned()
        }
    }

    type Log = Arc<Mutex<Vec<Seen>>>;

    /// 一个 HTTP 代理，隧道另一端就是源站自己。用它而不是直连，才能让任意
    /// 主机名都「存在」，并且看清中继为每个主机各拨了几次。
    ///
    /// `script` 按 CONNECT 目标给出步骤；步骤走完后 `hang_up` 决定是否关闭。
    async fn origin(script: fn(&str) -> Vec<Step>, hang_up: bool) -> (Upstream, Log) {
        let l = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = l.local_addr().unwrap().port();
        let log: Log = Default::default();
        let log2 = log.clone();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let log = log2.clone();
                tokio::spawn(async move {
                    let (connect, rest) = read_request_head(&mut s).await.unwrap();
                    let (_, target) = parse_request_line(&connect).unwrap();
                    let me = {
                        let mut log = log.lock().unwrap();
                        log.push(Seen { target: target.clone(), bytes: rest.clone() });
                        log.len() - 1
                    };
                    s.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await.unwrap();
                    let mut fresh = rest;
                    for (until, reply) in script(&target) {
                        let end = loop {
                            if let Some(at) = fresh.windows(until.len()).position(|w| w == until) {
                                break at + until.len();
                            }
                            let mut chunk = [0u8; 4096];
                            let n = s.read(&mut chunk).await.unwrap_or(0);
                            if n == 0 {
                                return;
                            }
                            fresh.extend_from_slice(&chunk[..n]);
                            log.lock().unwrap()[me].bytes.extend_from_slice(&chunk[..n]);
                        };
                        // 只消费到匹配处：下一步的字节可能已经在同一次读取里到了。
                        fresh.drain(..end);
                        s.write_all(reply).await.unwrap();
                    }
                    if !hang_up {
                        // 继续记录：测试要能看到不该出现的多余字节。
                        let mut chunk = [0u8; 4096];
                        while let Ok(n) = s.read(&mut chunk).await {
                            if n == 0 {
                                return;
                            }
                            log.lock().unwrap()[me].bytes.extend_from_slice(&chunk[..n]);
                        }
                    }
                });
            }
        });
        // 带上登录：下面的断言要证明它到不了源站。
        let auth = Some(Credentials { username: "u".into(), password: "p".into() });
        (Upstream::Http { host: "127.0.0.1".into(), port, auth, tls: false }, log)
    }

    async fn browser(relay: Relay) -> (TcpStream, tokio::task::JoinHandle<()>) {
        let (port, task) = relay.serve(0).await.unwrap();
        (TcpStream::connect(("127.0.0.1", port)).await.unwrap(), task)
    }

    /// 读到正好 `want`。多出来的字节由后续断言发现。
    async fn expect(s: &mut TcpStream, want: &[u8]) {
        let mut got = vec![0u8; want.len()];
        let r = tokio::time::timeout(Duration::from_secs(5), s.read_exact(&mut got)).await;
        assert!(matches!(r, Ok(Ok(_))), "wanted {:?}, got {:?} ({r:?})", String::from_utf8_lossy(want), String::from_utf8_lossy(&got));
        assert_eq!(String::from_utf8_lossy(&got), String::from_utf8_lossy(want));
    }

    /// 连接关闭之前收到的全部内容。
    async fn until_closed(s: &mut TcpStream) -> String {
        let mut out = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut out)).await.expect("the relay kept the connection open").ok();
        String::from_utf8_lossy(&out).into_owned()
    }

    /// Chromium 发给 HTTP 代理的请求，与它直连时发给源站的同一个请求。
    fn as_chrome(host: &str, path: &str) -> (Vec<u8>, String) {
        let rest = "User-Agent: Mozilla/5.0\r\nX-oDD-case:  two spaces \r\nAccept: */*\r\nCookie: a=1; b=2\r\n\r\n";
        (
            format!("GET http://{host}{path} HTTP/1.1\r\nHost: {host}\r\nProxy-Connection: keep-alive\r\n{rest}").into_bytes(),
            format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: keep-alive\r\n{rest}"),
        )
    }

    /// 核心回归：同一条连接上的两个请求，源站都收到与直连 Chrome 完全相同的字节。
    #[tokio::test]
    async fn both_requests_on_one_connection_look_direct_to_the_origin() {
        let (up, log) = origin(|_| vec![(HEAD_END, OK_A), (HEAD_END, OK_B)], false).await;
        let (mut s, task) = browser(Relay::new(up)).await;
        let (sent1, direct1) = as_chrome("site.test", "/one?x=http://y/");
        let (sent2, direct2) = as_chrome("site.test", "/two");
        s.write_all(&sent1).await.unwrap();
        expect(&mut s, OK_A).await;
        s.write_all(&sent2).await.unwrap();
        expect(&mut s, OK_B).await;
        let log = log.lock().unwrap().clone();
        assert_eq!(log.len(), 1, "a second connection for the same host");
        assert_eq!(log[0].target, "site.test:80");
        assert_eq!(log[0].text(), format!("{direct1}{direct2}"));
        task.abort();
    }

    /// 两个主机共用一条浏览器连接：各到各的源站，谁也看不到对方的请求。
    /// 同名不同端口也算两个源站。
    #[tokio::test]
    async fn another_host_on_the_same_connection_gets_its_own_upstream() {
        let (up, log) = origin(|t| vec![(HEAD_END, if t.starts_with("a.") { OK_A } else { OK_B })], false).await;
        let (mut s, task) = browser(Relay::new(up)).await;
        let mut direct = Vec::new();
        for (host, answer) in [("a.test", OK_A), ("b.test", OK_B), ("b.test:8080", OK_B)] {
            let (sent, want) = as_chrome(host, "/p");
            s.write_all(&sent).await.unwrap();
            expect(&mut s, answer).await;
            direct.push(want);
        }
        let log = log.lock().unwrap().clone();
        let targets: Vec<&str> = log.iter().map(|l| l.target.as_str()).collect();
        assert_eq!(targets, ["a.test:80", "b.test:80", "b.test:8080"]);
        for (seen, want) in log.iter().zip(&direct) {
            assert_eq!(&seen.text(), want);
        }
        task.abort();
    }

    /// 黑名单与本机地址的规则管到每个请求，而不只是连接上的第一个。
    #[tokio::test]
    async fn the_rules_apply_to_the_second_request_too() {
        for (url, answer) in [
            ("http://ad.doubleclick.net/x", "HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"),
            ("http://127.0.0.1:35000/x", ""),
            ("http://192.168.0.1/x", ""),
        ] {
            let (up, log) = origin(|_| vec![(HEAD_END, OK_A)], false).await;
            let list = Arc::new(crate::blocklist::Blocklist::parse("doubleclick.net"));
            let (mut s, task) = browser(Relay::new(up).blocking(list)).await;
            s.write_all(&as_chrome("site.test", "/").0).await.unwrap();
            expect(&mut s, OK_A).await;
            s.write_all(format!("GET {url} HTTP/1.1\r\nHost: h\r\n\r\n").as_bytes()).await.unwrap();
            assert_eq!(until_closed(&mut s).await, answer, "{url}");
            let log = log.lock().unwrap().clone();
            assert_eq!(log.len(), 1, "{url} reached the proxy");
            assert!(!log[0].text().contains("/x"), "{url} went to the previous origin");
            task.abort();
        }
    }

    /// 正文之后的下一个请求从正确的位置开始，正文里长得像请求的字节原样过去。
    #[tokio::test]
    async fn a_post_with_a_body_is_followed_by_a_clean_get() {
        let (up, log) = origin(|_| vec![(b"HTTP/1.1\r\n\r\nEND", OK_A), (HEAD_END, OK_B)], false).await;
        let (mut s, task) = browser(Relay::new(up)).await;
        let body = "GET http://evil.test/ HTTP/1.1\r\n\r\nEND";
        let head = |line: &str, conn: &str| format!("{line}\r\nHost: s.test\r\n{conn}: keep-alive\r\nContent-Length: {}\r\n\r\n", body.len());
        s.write_all(head("POST http://s.test/f HTTP/1.1", "Proxy-Connection").as_bytes()).await.unwrap();
        // 正文分两次到达，第二次与头部不在同一次读取里。
        s.write_all(&body.as_bytes()[..10]).await.unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;
        s.write_all(&body.as_bytes()[10..]).await.unwrap();
        expect(&mut s, OK_A).await;
        let (sent, direct) = as_chrome("s.test", "/next");
        s.write_all(&sent).await.unwrap();
        expect(&mut s, OK_B).await;
        assert_eq!(log.lock().unwrap()[0].text(), format!("{}{body}{direct}", head("POST /f HTTP/1.1", "Connection")));
        task.abort();
    }

    /// 两个方向的分块正文（含扩展与 trailer）都逐字节通过，之后连接照常复用。
    #[tokio::test]
    async fn chunked_bodies_end_where_they_say() {
        const UP: &[u8] = b"5;ext=1\r\nhel\r\n\r\n0\r\nX-Sum: 1\r\n\r\n";
        const DOWN: &[u8] = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nA\r\n0\r\n\r\nHTTP/\r\n0\r\nX-T: v\r\n\r\n";
        let (up, log) = origin(|_| vec![(b"X-Sum: 1\r\n\r\n", DOWN), (HEAD_END, OK_B)], false).await;
        let (mut s, task) = browser(Relay::new(up)).await;
        s.write_all(b"POST http://s.test/ HTTP/1.1\r\nHost: s.test\r\nTransfer-Encoding: chunked\r\n\r\n").await.unwrap();
        s.write_all(UP).await.unwrap();
        expect(&mut s, DOWN).await;
        let (sent, direct) = as_chrome("s.test", "/next");
        s.write_all(&sent).await.unwrap();
        expect(&mut s, OK_B).await;
        let seen = log.lock().unwrap()[0].text();
        assert!(seen.ends_with(&format!("{}{direct}", String::from_utf8_lossy(UP))), "{seen:?}");
        assert_eq!(log.lock().unwrap().len(), 1);
        task.abort();
    }

    /// 没有正文的响应不会让中继等一个永远不来的正文，尽管它们声明了长度。
    #[tokio::test]
    async fn answers_without_a_body_leave_the_connection_usable() {
        const HEAD: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\n";
        const NOT_MODIFIED: &[u8] = b"HTTP/1.1 304 Not Modified\r\nContent-Length: 500\r\n\r\n";
        const NO_CONTENT: &[u8] = b"HTTP/1.1 204 No Content\r\n\r\n";
        // 103 与正式响应在两次写里到达，中间的头不能被当成响应本身。
        const HINTS: &[u8] = b"HTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nb";
        let script = |_: &str| vec![(HEAD_END, HEAD), (HEAD_END, NOT_MODIFIED), (HEAD_END, NO_CONTENT), (HEAD_END, HINTS), (HEAD_END, OK_A)];
        let (up, log) = origin(script, false).await;
        let (mut s, task) = browser(Relay::new(up)).await;
        for (method, answer) in [("HEAD", HEAD), ("GET", NOT_MODIFIED), ("GET", NO_CONTENT), ("GET", HINTS), ("GET", OK_A)] {
            s.write_all(format!("{method} http://s.test/ HTTP/1.1\r\nHost: s.test\r\n\r\n").as_bytes()).await.unwrap();
            expect(&mut s, answer).await;
        }
        assert_eq!(log.lock().unwrap().len(), 1);
        task.abort();
    }

    /// `Expect: 100-continue`：正文要等到 100 之后才发，中继不能先等正文。
    #[tokio::test]
    async fn an_interim_continue_reaches_a_browser_still_holding_its_body() {
        const GO: &[u8] = b"HTTP/1.1 100 Continue\r\n\r\n";
        let (up, _) = origin(|_| vec![(HEAD_END, GO), (b"body", OK_A), (HEAD_END, OK_B)], false).await;
        let (mut s, task) = browser(Relay::new(up)).await;
        s.write_all(b"POST http://s.test/ HTTP/1.1\r\nHost: s.test\r\nExpect: 100-continue\r\nContent-Length: 4\r\n\r\n").await.unwrap();
        expect(&mut s, GO).await;
        s.write_all(b"body").await.unwrap();
        expect(&mut s, OK_A).await;
        s.write_all(&as_chrome("s.test", "/").0).await.unwrap();
        expect(&mut s, OK_B).await;
        task.abort();
    }

    /// 源站不等上传结束就回答：响应照样送到，剩下的正文读完，连接继续可用。
    #[tokio::test]
    async fn an_answer_before_the_body_ends_still_arrives() {
        let (up, _) = origin(|_| vec![(HEAD_END, OK_A), (b"tail", b""), (HEAD_END, OK_B)], false).await;
        let (mut s, task) = browser(Relay::new(up)).await;
        s.write_all(b"POST http://s.test/ HTTP/1.1\r\nHost: s.test\r\nContent-Length: 8\r\n\r\nbody").await.unwrap();
        expect(&mut s, OK_A).await;
        s.write_all(b"tail").await.unwrap();
        s.write_all(&as_chrome("s.test", "/").0).await.unwrap();
        expect(&mut s, OK_B).await;
        task.abort();
    }

    /// 一次写进来的两个请求按顺序回答，后一个去往另一个主机也一样。
    #[tokio::test]
    async fn pipelined_requests_are_answered_in_order() {
        let (up, log) = origin(|t| vec![(HEAD_END, if t.starts_with("a.") { OK_A } else { OK_B })], false).await;
        let (mut s, task) = browser(Relay::new(up)).await;
        let (mut both, direct_a) = as_chrome("a.test", "/");
        let (second, direct_b) = as_chrome("b.test", "/");
        both.extend_from_slice(&second);
        s.write_all(&both).await.unwrap();
        expect(&mut s, &[OK_A, OK_B].concat()).await;
        let log = log.lock().unwrap().clone();
        assert_eq!((log[0].text(), log[1].text()), (direct_a, direct_b));
        task.abort();
    }

    /// 101 之后不再是 HTTP：两个方向的字节原样来回，包括紧跟在 101 后面的那些。
    #[tokio::test]
    async fn an_upgrade_turns_the_connection_into_a_raw_pipe() {
        const SWITCH: &[u8] = b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n\x01first";
        let (up, log) = origin(|_| vec![(HEAD_END, SWITCH), (b"\x02ping", b"\x03pong")], false).await;
        let (mut s, task) = browser(Relay::new(up)).await;
        s.write_all(b"GET http://s.test/ws HTTP/1.1\r\nHost: s.test\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n").await.unwrap();
        expect(&mut s, SWITCH).await;
        s.write_all(b"GET http://s.test/raw \x02ping").await.unwrap();
        expect(&mut s, b"\x03pong").await;
        let seen = log.lock().unwrap()[0].text();
        assert!(seen.starts_with("GET /ws HTTP/1.1\r\nHost: s.test\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n"), "{seen:?}");
        assert!(seen.ends_with("GET http://s.test/raw \x02ping"), "{seen:?}");
        task.abort();
    }

    /// 没人请求切换却来了 101：转过去就等于打开一条不受规则约束的管道。
    #[tokio::test]
    async fn an_unasked_upgrade_is_not_passed_on() {
        let (up, _) = origin(|_| vec![(HEAD_END, b"HTTP/1.1 101 Switching Protocols\r\n\r\n")], false).await;
        let (mut s, task) = browser(Relay::new(up)).await;
        s.write_all(&as_chrome("s.test", "/").0).await.unwrap();
        assert_eq!(until_closed(&mut s).await, "");
        task.abort();
    }

    /// 以关闭连接为结尾的响应：正文完整，随后浏览器这侧也关闭。
    /// 源站说的不是 HTTP 时同样原样交给浏览器判断。
    #[tokio::test]
    async fn an_answer_that_ends_with_the_connection_closes_the_browser_side() {
        for script in [
            (|_: &str| vec![(HEAD_END, &b"HTTP/1.1 200 OK\r\n\r\nto the end"[..])]) as fn(&str) -> Vec<Step>,
            |_| vec![(HEAD_END, b"HTTP/1.0 200 OK\nX: y\n\nto the end")],
            |_| vec![(HEAD_END, b"no protocol at all, to the end")],
        ] {
            let (up, _) = origin(script, true).await;
            let (mut s, task) = browser(Relay::new(up)).await;
            s.write_all(&as_chrome("s.test", "/").0).await.unwrap();
            let got = until_closed(&mut s).await;
            assert!(got.ends_with("to the end"), "{got:?}");
            task.abort();
        }
    }

    /// `Connection: close` 说了算，哪怕源站自己没有真的关闭。
    #[tokio::test]
    async fn an_answer_that_says_close_closes_the_browser_side() {
        const BYE: &[u8] = b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 1\r\n\r\nz";
        let (up, _) = origin(|_| vec![(HEAD_END, BYE)], false).await;
        let (mut s, task) = browser(Relay::new(up)).await;
        s.write_all(&as_chrome("s.test", "/").0).await.unwrap();
        assert_eq!(until_closed(&mut s).await.as_bytes(), BYE);
        task.abort();
    }

    /// 源站没回答就关闭，或者响应分界自相矛盾：浏览器收到的是关闭，一个字节也没有。
    #[tokio::test]
    async fn an_origin_that_answers_nothing_gives_the_browser_nothing() {
        for script in [
            (|_: &str| vec![(HEAD_END, &b""[..])]) as fn(&str) -> Vec<Step>,
            |_| vec![(HEAD_END, b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\nab")],
        ] {
            let (up, _) = origin(script, true).await;
            let (mut s, task) = browser(Relay::new(up)).await;
            s.write_all(&as_chrome("s.test", "/").0).await.unwrap();
            assert_eq!(until_closed(&mut s).await, "");
            task.abort();
        }
    }

    /// 响应后面多出来的字节不能变成下一个请求的响应。
    #[tokio::test]
    async fn bytes_after_an_answer_are_never_the_next_answer() {
        const TWO: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\naHTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\npoison";
        let (up, _) = origin(|_| vec![(HEAD_END, TWO)], false).await;
        let (mut s, task) = browser(Relay::new(up)).await;
        s.write_all(&as_chrome("s.test", "/").0).await.unwrap();
        assert_eq!(until_closed(&mut s).await.as_bytes(), OK_A);
        task.abort();
    }

    /// 源站关掉空闲连接，浏览器那条也跟着关，不留一条死连接给下一个请求。
    #[tokio::test]
    async fn an_idle_upstream_closing_closes_the_browser_side() {
        let (up, _) = origin(|_| vec![(HEAD_END, OK_A)], true).await;
        let (mut s, task) = browser(Relay::new(up)).await;
        s.write_all(&as_chrome("s.test", "/").0).await.unwrap();
        assert_eq!(until_closed(&mut s).await.as_bytes(), OK_A);
        task.abort();
    }

    /// 页面取消请求（关闭连接）时，源站看到连接关闭，和直连时一样。
    #[tokio::test]
    async fn a_cancelled_request_is_felt_by_the_origin() {
        let l = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = l.local_addr().unwrap().port();
        let (mut s, task) = browser(Relay::new(Upstream::Direct).reaching_local()).await;
        s.write_all(&as_chrome(&format!("127.0.0.1:{port}"), "/slow").0).await.unwrap();
        let (mut o, _) = l.accept().await.unwrap();
        read_request_head(&mut o).await.unwrap();
        drop(s);
        let mut b = [0u8; 1];
        let n = tokio::time::timeout(Duration::from_secs(5), o.read(&mut b)).await.expect("the origin still waits").unwrap_or(0);
        assert_eq!(n, 0);
        task.abort();
    }

    /// 上游不通时，页面的请求得到关闭，用户打开的页面得到 502，CONNECT 仍是 502。
    /// 复用过的连接上也一样：关闭，且每个请求只拨一次，没有谁在这里重试。
    #[tokio::test]
    async fn a_dead_upstream_is_silence_to_a_page_and_502_to_a_tab() {
        const NAV: &str = "Upgrade-Insecure-Requests: 1\r\nAccept: text/html,*/*\r\n";
        let dead = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = dead.local_addr().unwrap().port();
        drop(dead);
        let up = Upstream::Http { host: "127.0.0.1".into(), port, auth: None, tls: false };
        let (rport, task) = Relay::new(up).serve(0).await.unwrap();
        let ask = |req: String| async move {
            let mut s = TcpStream::connect(("127.0.0.1", rport)).await.unwrap();
            s.write_all(req.as_bytes()).await.unwrap();
            until_closed(&mut s).await
        };
        for host in ["site.test", "127.0.0.1:1", "192.168.0.1"] {
            assert_eq!(ask(format!("GET http://{host}/ HTTP/1.1\r\nHost: {host}\r\nAccept: */*\r\n\r\n")).await, "", "{host}");
            let tab = ask(format!("GET http://{host}/ HTTP/1.1\r\nHost: {host}\r\n{NAV}\r\n")).await;
            assert_eq!(tab, "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n", "{host}");
            let tunnel = ask(format!("CONNECT {host} HTTP/1.1\r\n\r\n")).await;
            assert!(tunnel.starts_with("HTTP/1.1 502"), "{host}: {tunnel:?}");
        }
        task.abort();
    }

    /// 开着的和关着的本机端口对页面没有区别：都在拨号之前拒绝。
    #[tokio::test]
    async fn an_open_and_a_closed_local_port_look_alike() {
        let open = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let open_port = open.local_addr().unwrap().port();
        let closed = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let closed_port = closed.local_addr().unwrap().port();
        drop(closed);
        let (up, log) = origin(|_| Vec::new(), false).await;
        let (rport, task) = Relay::new(up).serve(0).await.unwrap();
        for port in [open_port, closed_port] {
            let mut s = TcpStream::connect(("127.0.0.1", rport)).await.unwrap();
            let req = format!("GET http://127.0.0.1:{port}/ HTTP/1.1\r\nHost: x\r\nSec-Fetch-Mode: no-cors\r\nSec-Fetch-Dest: empty\r\n\r\n");
            s.write_all(req.as_bytes()).await.unwrap();
            assert_eq!(until_closed(&mut s).await, "");
        }
        assert!(tokio::time::timeout(Duration::from_millis(100), open.accept()).await.is_err(), "the open port was dialled");
        assert!(log.lock().unwrap().is_empty());
        task.abort();
    }

    /// 分界有歧义的请求：在拨号之前就断开，上游什么都看不到。
    #[tokio::test]
    async fn an_ambiguous_request_never_leaves() {
        let (up, log) = origin(|_| vec![(HEAD_END, OK_A)], false).await;
        let (mut s, task) = browser(Relay::new(up)).await;
        s.write_all(b"POST http://s.test/ HTTP/1.1\r\nHost: s.test\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n").await.unwrap();
        assert_eq!(until_closed(&mut s).await, "");
        assert!(log.lock().unwrap().is_empty());
        task.abort();
    }

    #[test]
    fn requests_that_can_be_read_two_ways_are_refused() {
        for headers in [
            "Content-Length: 1\r\nTransfer-Encoding: chunked\r\n",
            "Content-Length: 1\r\nContent-Length: 2\r\n",
            "Content-Length: 1\r\nContent-Length: 1\r\n",
            "Content-Length: +1\r\n",
            "Content-Length: 1, 1\r\n",
            "Content-Length:\r\n",
            "Content-Length: 99999999999999999999\r\n",
            "Transfer-Encoding: gzip, chunked\r\n",
            "Transfer-Encoding: chunked\r\nTransfer-Encoding: identity\r\n",
            "Transfer-Encoding : chunked\r\n",
            " Transfer-Encoding: chunked\r\n",
            "A: b\nTransfer-Encoding: chunked\r\n",
            "A: b\rTransfer-Encoding: chunked\r\n",
            "no colon\r\n",
            ": empty\r\n",
        ] {
            let raw = format!("POST http://h/ HTTP/1.1\r\n{headers}\r\n");
            assert!(Request::from_browser(raw.as_bytes()).is_err(), "{headers:?}");
        }
        for line in ["GET  http://h/ HTTP/1.1", "GET http://h/", "GET http://h/ HTTP/2.0", "GET http://h/ x HTTP/1.1"] {
            assert!(Request::from_browser(format!("{line}\r\nHost: h\r\n\r\n").as_bytes()).is_err(), "{line:?}");
        }
        assert!(Request::from_browser(b"POST http://h/ HTTP/1.0\r\nTransfer-Encoding: chunked\r\n\r\n").is_err());
    }

    #[test]
    fn rewriting_touches_only_the_proxy_headers() {
        let head = |raw: &[u8]| Request::from_browser(raw).unwrap().head;
        // 不是 UTF-8 的字节也原样过去。
        assert_eq!(
            head(b"GET http://h?q HTTP/1.1\r\nhOST: h\r\nproxy-connection:keep-alive\r\nCookie: \xff\xe9\r\nProxy-Authorization: Basic x\r\n\r\n"),
            b"GET /?q HTTP/1.1\r\nhOST: h\r\nConnection:keep-alive\r\nCookie: \xff\xe9\r\n\r\n"
        );
        // 已经有 Connection 时不再造第二个。
        assert_eq!(
            head(b"GET http://h/ HTTP/1.1\r\nProxy-Connection: keep-alive\r\nConnection: Upgrade\r\n\r\n"),
            b"GET / HTTP/1.1\r\nConnection: Upgrade\r\n\r\n"
        );
        assert_eq!(origin_form("http://h"), "/");
        assert_eq!(origin_form("/already?x=http://h/"), "/already?x=http://h/");
        assert_eq!(origin_form("*"), "*");
        assert!(Request::from_browser(b"GET / HTTP/1.1\r\nProxy-Connection: close\r\n\r\n").unwrap().close);
        assert!(!Request::from_browser(b"GET / HTTP/1.1\r\n\r\n").unwrap().close);
    }

    /// 扫描器的结论不取决于字节怎样切分；结尾之后的字节一个也不取。
    #[test]
    fn a_chunked_body_ends_at_the_same_byte_however_it_arrives() {
        let raw = b"4\r\nab\r\n\r\n1a;x=\"y\"\r\nabcdefghijklmnopqrstuvwxyz\r\n000\r\nT: 1\r\nU: 2\r\n\r\nNEXT";
        let end = raw.len() - 4;
        for step in [1, 2, 3, 7, raw.len()] {
            let mut body = Body::chunked(true);
            let mut taken = 0;
            for piece in raw.chunks(step) {
                taken += body.feed(piece).unwrap();
            }
            assert!(body.done());
            assert_eq!(taken, end, "in steps of {step}");
        }
        for bad in [&b"g\r\n"[..], b"\r\n", b"-1\r\n", b"0x5\r\n", b"11111111111111111\r\n", b"1\r\nabc\r\n", b"1\nx\r\n"] {
            assert!(Body::chunked(true).feed(bad).is_err(), "{:?}", String::from_utf8_lossy(bad));
        }
        // 响应方向容忍裸 LF，与 Chromium 相同；行长仍有上限。
        let mut lenient = Body::chunked(false);
        assert_eq!(lenient.feed(b"1\nx\n0\n\n+").unwrap(), 7);
        assert!(lenient.done());
        assert!(Body::chunked(false).feed(&vec![b'1'; MAX_CHUNK_LINE + 1]).is_err());
    }

    #[test]
    fn a_response_is_framed_the_way_chromium_frames_it() {
        let parse = |s: &str| Response::parse(s.as_bytes());
        let body = |s: &str| format!("{:?}", parse(s).body(false).unwrap());
        assert_eq!(body("HTTP/1.1 200 OK\r\n\r\n"), "UntilClose");
        assert_eq!(body("HTTP/1.1 200 OK\r\nContent-Length: 5\r\ncontent-length: 5\r\n\r\n"), "Length(5)");
        assert_eq!(body("HTTP/1.1 200 OK\r\nContent-Length: x\r\n\r\n"), "UntilClose");
        assert_eq!(body("HTTP/1.1 304 No\r\nContent-Length: 5\r\n\r\n"), "Length(0)");
        // 分块压过长度；HTTP/1.0 里的分块不算数；折行的值接回去。
        assert!(body("HTTP/1.1 200 OK\r\nContent-Length: 5\r\nTransfer-Encoding: gzip, Chunked\r\n\r\n").starts_with("Chunked"));
        assert_eq!(body("HTTP/1.0 200 OK\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n"), "Length(5)");
        assert!(body("HTTP/1.1 200 OK\r\nTransfer-Encoding:\r\n chunked\r\n\r\n").starts_with("Chunked"));
        assert!(parse("HTTP/1.1 200 OK\r\n\r\n").keep_alive());
        assert!(!parse("HTTP/1.1 200 OK\r\nConnection: x, Close\r\n\r\n").keep_alive());
        assert!(!parse("HTTP/1.0 200 OK\r\n\r\n").keep_alive());
        assert!(parse("HTTP/1.0 200 OK\r\nConnection: Keep-Alive\r\n\r\n").keep_alive());
        assert_eq!(parse("HTTP/1.1\r\n\r\n").status, 200);
        assert_eq!(find_response_end(b"HTTP/1.1 200\n\nx"), Some(14));
        assert_eq!(find_response_end(b"HTTP/1.1 200\r\n\r\nx"), Some(16));
        assert_eq!(find_response_end(b"HTTP/1.1 200\r\nA: b\r\n"), None);
    }

    #[test]
    fn a_tab_is_told_from_a_page_s_own_request() {
        let head = |h: &str| format!("GET http://h/ HTTP/1.1\r\n{h}\r\n");
        let nav = "Upgrade-Insecure-Requests: 1\r\nAccept: text/html,application/xhtml+xml\r\n";
        assert!(document_navigation("GET", &head(nav)));
        assert!(document_navigation("POST", &head(nav)));
        assert!(document_navigation("GET", &head("Sec-Fetch-Dest: document\r\n")));
        // Sec-Fetch-Dest 在场时由它决定，另一个信号不能翻案。
        assert!(!document_navigation("GET", &head(&format!("{nav}Sec-Fetch-Dest: iframe\r\n"))));
        assert!(!document_navigation("GET", &head(&format!("{nav}Sec-Fetch-Dest: empty\r\n"))));
        assert!(!document_navigation("GET", &head("")));
        assert!(!document_navigation("GET", &head("Accept: text/html\r\n")));
        assert!(!document_navigation("GET", &head("Upgrade-Insecure-Requests: 1\r\nAccept: */*\r\n")));
        assert!(!document_navigation("GET", &head(&format!("{nav}Sec-Purpose: prefetch\r\n"))));
        assert!(!document_navigation("OPTIONS", &head(nav)));
    }
}
