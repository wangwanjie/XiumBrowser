// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

//! Is there a newer version, and installing it.
//!
//! The check asks the release feed and reports. The install (from 0.3.0) is
//! Tauri's updater: it downloads the build named in `latest.json` on the
//! newest release, checks its minisign signature against the public key in
//! tauri.conf.json, and only then replaces the application. Installing an
//! update is running code the person did not choose, so the signature is the
//! whole point: the private key lives on the release machine
//! (~/.private_keys/xiumbrowser-updater.key) and nothing that reaches GitHub, the
//! network or this process can make an unsigned build install.
//!
//! What a person sees: one button. If profiles are open it says to close them
//! (the agent holds their locks and relays). Otherwise the agent is stopped,
//! the build downloads with progress, installs, and the application restarts
//! on the new version. A release without a signed build falls back to the
//! download link, which is all the button did before.

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri_plugin_updater::UpdaterExt;

/// Where releases are published. The repository is also in Cargo.toml; here it
/// is the API host, so a fork changes one constant.
//
// The LIST, not `/releases/latest`, and the difference is not cosmetic:
// `/releases/latest` excludes pre-releases and answers 404 when every release
// is one. This project's releases are all pre-releases today, so the endpoint
// that sounds right would have told every user "nothing has been published"
// while two releases sat on the page. Measured 16.08.2026, the day the second
// one went up. The list is newest-first, so the first entry is the answer.
// XiumBrowser：检查自己仓库的 release，不再指向上游。
const RELEASES: &str = "https://api.github.com/repos/wangwanjie/XiumBrowser/releases?per_page=5";

#[derive(Serialize)]
pub struct UpdateCheck {
    pub current: &'static str,
    /// `None` when nothing has been published yet, which is not an error.
    pub latest: Option<String>,
    pub url: Option<String>,
    /// The installer for this platform in that release, so the bar's button
    /// downloads the file rather than leaving the person on a page of six.
    pub download: Option<String>,
    pub notes: Option<String>,
    /// 该 release 是否带本机可用的已签名更新包（`.app.tar.gz` / 安装程序及其 `.sig`）。
    /// `Some(false)` 时「安装并重启」必然走不通，界面据此提前说明而不是等安装时才失败；
    /// 本平台没有应用内更新时为 `None`。
    pub signed: Option<bool>,
    /// `"current" | "available" | "unpublished" | "unreachable"`
    pub status: &'static str,
    pub message: Option<String>,
}

fn current() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// Compare two dotted versions numerically.
///
/// String comparison would call 0.10.0 older than 0.9.0, which is the classic
/// way for an update check to go quiet exactly when it matters. Anything
/// unparseable sorts as 0 rather than failing the check.
fn newer(latest: &str, current: &str) -> bool {
    let parts = |v: &str| -> Vec<u64> {
        v.trim_start_matches(['v', 'V'])
            // Drop any pre-release suffix: 1.2.0-rc.1 compares as 1.2.0.
            .split(['-', '+'])
            .next()
            .unwrap_or("")
            .split('.')
            .map(|p| p.parse().unwrap_or(0))
            .collect()
    };
    let (a, b) = (parts(latest), parts(current));
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y {
            return x > y;
        }
    }
    false
}

/// The asset a person on this machine installs: the dmg on a Mac, the setup
/// on Windows. Never the core archives, which the application fetches itself.
fn installer(release: &serde_json::Value) -> Option<String> {
    let suffix = if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            "-macos-arm64.dmg"
        } else {
            "-macos-x86_64.dmg"
        }
    } else if cfg!(windows) {
        "-windows-x64-setup.exe"
    } else {
        return None;
    };
    release
        .get("assets")?
        .as_array()?
        .iter()
        .find(|a| a.get("name").and_then(|n| n.as_str()).is_some_and(|n| n.ends_with(suffix)))?
        .get("browser_download_url")?
        .as_str()
        .filter(|u| u.starts_with("https://"))
        .map(str::to_string)
}

/// 应用内更新包的资产名后缀（发版约定：`xiumbrowser-<ver>-macos-{arm64,x86_64}.app.tar.gz`、
/// `xiumbrowser-<ver>-windows-x64-setup.exe`，各配一个 `.sig`）。其他平台没有应用内更新。
fn updater_suffix() -> Option<&'static str> {
    if cfg!(target_os = "macos") {
        Some(if cfg!(target_arch = "aarch64") {
            "-macos-arm64.app.tar.gz"
        } else {
            "-macos-x86_64.app.tar.gz"
        })
    } else if cfg!(windows) {
        Some("-windows-x64-setup.exe")
    } else {
        None
    }
}

/// 该 release 是否同时带有本机的更新包与它的 `.sig`。
fn has_signed_build(release: &serde_json::Value) -> Option<bool> {
    let suffix = updater_suffix()?;
    let names: Vec<&str> = release
        .get("assets")
        .and_then(|a| a.as_array())
        .map(|a| a.iter().filter_map(|x| x.get("name").and_then(|n| n.as_str())).collect())
        .unwrap_or_default();
    let sig = format!("{suffix}.sig");
    Some(names.iter().any(|n| n.ends_with(suffix)) && names.iter().any(|n| n.ends_with(&sig)))
}

/// 列表里最新的正式 release。
///
/// 应用内安装读的是 `releases/latest/download/latest.json`，GitHub 的 `latest` 不含
/// 预发布与草稿；检查若把预发布也算进去，就会出现「提示有新版本、点安装却 404」。
/// 两边口径必须一致，所以这里同样跳过预发布与草稿（列表按时间倒序）。
fn pick_release(list: &[serde_json::Value]) -> Option<&serde_json::Value> {
    list.iter().find(|r| {
        !r.get("draft").and_then(|v| v.as_bool()).unwrap_or(false)
            && !r.get("prerelease").and_then(|v| v.as_bool()).unwrap_or(false)
    })
}

/// 把 updater 插件的错误归成界面能分别说明的代码：
/// `feed_unavailable`（endpoint 404 或内容无效：release 里没有可用的 latest.json）、
/// `no_signed_update`（latest.json 里没有本平台的包）、其余为 `update_failed`。
fn classify_updater_error(e: &tauri_plugin_updater::Error) -> &'static str {
    use tauri_plugin_updater::Error;
    match e {
        Error::ReleaseNotFound => "feed_unavailable",
        Error::TargetNotFound(_) | Error::TargetsNotFound(_) => "no_signed_update",
        _ => "update_failed",
    }
}

#[tauri::command]
pub async fn check_update(app: tauri::AppHandle, state: tauri::State<'_, crate::commands::AppState>) -> Result<UpdateCheck, crate::commands::ApiErr> {
    let unreachable = |message: String| UpdateCheck {
        current: current(),
        latest: None,
        url: None,
        download: None,
        notes: None,
        signed: None,
        status: "unreachable",
        message: Some(message),
    };

    // 端到端测试：XIUMBROWSER_UPDATE_FEED 指向另一份 latest.json 时，检查也读它，
    // 界面上才看得到这份测试更新（安装本来就读它）。签名校验照旧。
    if std::env::var("XIUMBROWSER_UPDATE_FEED").is_ok() {
        return Ok(match fetch_update(&app).await {
            Ok(Some(u)) => UpdateCheck {
                current: current(),
                latest: Some(format!("v{}", u.version)),
                url: None,
                download: None,
                notes: u.body.clone(),
                signed: Some(true),
                status: if newer(&u.version, current()) { "available" } else { "current" },
                message: None,
            },
            Ok(None) => UpdateCheck {
                current: current(),
                latest: None,
                url: None,
                download: None,
                notes: None,
                signed: None,
                status: "current",
                message: None,
            },
            Err(e) => unreachable(format!("XIUMBROWSER_UPDATE_FEED: {}", e.message)),
        });
    }

    let res = state
        .http
        .client()
        .get(RELEASES)
        // GitHub refuses anonymous requests without one, and a version in it
        // makes a support question answerable from the server's own logs.
        .header("User-Agent", format!("XiumBrowser/{}", current()))
        .header("Accept", "application/vnd.github+json")
        .send()
        .await;

    let res = match res {
        Ok(r) => r,
        // Not an error dialog. A machine behind a captive portal, or one
        // deliberately kept off the internet, is a normal way to run this.
        Err(e) => return Ok(unreachable(format!("Could not reach the release feed: {e}"))),
    };

    if res.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(UpdateCheck {
            current: current(),
            latest: None,
            url: None,
            download: None,
            notes: None,
            signed: None,
            status: "unpublished",
            message: None,
        });
    }
    if !res.status().is_success() {
        return Ok(unreachable(format!("The release feed answered {}", res.status())));
    }

    let body: serde_json::Value = match res.json().await {
        Ok(v) => v,
        Err(e) => return Ok(unreachable(format!("The release feed was unreadable: {e}"))),
    };

    // The feed is an array now. An empty one is a repository with no releases,
    // which is the same honest "unpublished" the 404 used to mean.
    let newest = body.as_array().and_then(|a| pick_release(a));
    let body = match newest {
        Some(r) => r.clone(),
        None => {
            return Ok(UpdateCheck {
                current: current(),
                latest: None,
                url: None,
                download: None,
                notes: None,
                signed: None,
                status: "unpublished",
                message: None,
            })
        }
    };

    let latest = body.get("tag_name").and_then(|v| v.as_str()).unwrap_or_default();
    if latest.is_empty() {
        return Ok(UpdateCheck {
            current: current(),
            latest: None,
            url: None,
            download: None,
            notes: None,
            signed: None,
            status: "unpublished",
            message: None,
        });
    }

    Ok(UpdateCheck {
        current: current(),
        latest: Some(latest.to_string()),
        url: body.get("html_url").and_then(|v| v.as_str()).map(str::to_string),
        download: installer(&body),
        notes: body.get("body").and_then(|v| v.as_str()).map(str::to_string),
        signed: has_signed_build(&body),
        status: if newer(latest, current()) { "available" } else { "current" },
        message: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_as_numbers_not_as_text() {
        // The one that matters: alphabetically "0.10.0" < "0.9.0".
        assert!(newer("0.10.0", "0.9.0"));
        assert!(!newer("0.9.0", "0.10.0"));
    }

    #[test]
    fn the_same_version_is_not_an_update() {
        assert!(!newer("1.2.3", "1.2.3"));
        assert!(!newer("v1.2.3", "1.2.3"), "a v prefix is not a new version");
    }

    #[test]
    fn shorter_versions_still_compare() {
        assert!(newer("1.1", "1.0.9"));
        assert!(!newer("1.0", "1.0.0"));
    }

    #[test]
    fn a_release_candidate_does_not_beat_its_own_release() {
        assert!(!newer("1.2.0-rc.1", "1.2.0"));
        assert!(newer("1.2.0-rc.1", "1.1.9"));
    }

    #[test]
    fn nonsense_does_not_announce_an_update() {
        assert!(!newer("banana", "0.0.1"));
    }

    fn release(prerelease: bool, draft: bool, tag: &str) -> serde_json::Value {
        serde_json::json!({ "tag_name": tag, "prerelease": prerelease, "draft": draft })
    }

    #[test]
    fn prereleases_and_drafts_are_skipped_like_the_latest_endpoint_does() {
        let list = vec![release(true, false, "v0.11.0-rc.1"), release(false, true, "v0.11.0"), release(false, false, "v0.10.2")];
        assert_eq!(pick_release(&list).and_then(|r| r["tag_name"].as_str()), Some("v0.10.2"));
    }

    #[test]
    fn only_prereleases_means_nothing_published() {
        let list = vec![release(true, false, "v0.2.0")];
        assert!(pick_release(&list).is_none());
        assert!(pick_release(&[]).is_none());
    }

    #[test]
    fn a_signed_build_needs_both_the_archive_and_its_signature() {
        let Some(suffix) = updater_suffix() else {
            return;
        };
        let with = |names: &[String]| serde_json::json!({ "assets": names.iter().map(|n| serde_json::json!({ "name": n })).collect::<Vec<_>>() });
        let archive = format!("xiumbrowser-0.10.2{suffix}");
        let sig = format!("{archive}.sig");
        assert_eq!(has_signed_build(&with(&[archive.clone(), sig])), Some(true));
        assert_eq!(has_signed_build(&with(&[archive])), Some(false), "没有 .sig 不算");
        assert_eq!(has_signed_build(&with(&[])), Some(false));
        assert_eq!(has_signed_build(&serde_json::json!({})), Some(false));
    }

    #[test]
    fn updater_errors_get_distinct_codes() {
        use tauri_plugin_updater::Error;
        assert_eq!(classify_updater_error(&Error::ReleaseNotFound), "feed_unavailable");
        assert_eq!(classify_updater_error(&Error::TargetNotFound("darwin-x86_64".into())), "no_signed_update");
        assert_eq!(classify_updater_error(&Error::TargetsNotFound(vec!["a".into()])), "no_signed_update");
        assert_eq!(classify_updater_error(&Error::EmptyEndpoints), "update_failed");
    }
}

/// Open a release page in the operator's own browser.
///
/// Tauri needs this because an <a target="_blank"> inside the application window
/// has nowhere to go: the window is not a browser and has no tab to open. The
/// link in Settings -> About looked like a link, and did nothing at all, until
/// somebody pressed it and said so.
///
/// No plugin for fifteen lines, and no shell either. `open` and rundll32 take
/// the URL as an argument rather than as part of a command line a shell will
/// re-parse, so there is no quoting to get wrong and nothing to inject into.
///
/// The scheme is checked because the argument arrives from a network response.
/// The release feed is ours today, and a `file:` or `javascript:` URL from a
/// feed that stopped being ours is exactly the kind of thing that should fail
/// here rather than be handed to the operating system.
#[tauri::command]
pub async fn open_url(url: String) -> Result<(), crate::commands::ApiErr> {
    // mailto: as well, for "send the invitation by email" (Users): it opens a
    // draft in the mail client and runs nothing, which is the property the
    // check is for.
    if !url.starts_with("https://") && !url.starts_with("mailto:") {
        return Err(crate::commands::ApiErr::local(format!(
            "refusing to open {url}: only https and mailto links"
        )));
    }

    #[cfg(target_os = "macos")]
    let spawned = std::process::Command::new("open").arg(&url).spawn();

    #[cfg(windows)]
    let spawned = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", &url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
    };

    #[cfg(all(unix, not(target_os = "macos")))]
    let spawned = std::process::Command::new("xdg-open").arg(&url).spawn();

    spawned
        .map(|_| ())
        .map_err(|e| crate::commands::ApiErr::local(format!("could not open a browser: {e}")))
}

/// Where an install is, for the bar to show. Polled, like the core download.
#[derive(Clone, Default, Serialize)]
pub struct InstallProgress {
    /// `"idle" | "checking" | "stopping" | "downloading" | "installing" | "restarting" | "failed"`
    pub stage: &'static str,
    pub received: u64,
    pub total: Option<u64>,
    pub error: Option<String>,
}

static PROGRESS: Mutex<InstallProgress> =
    Mutex::new(InstallProgress { stage: "idle", received: 0, total: None, error: None });

/// Set from the moment the agent is asked to stop until this process restarts
/// (or the install fails). While it is set `agent::ensure_running` starts
/// nothing: the window goes on polling during an install, and on 28.10.2026 a
/// poll 0.4 s after the agent stopped started it again, from the old bundle the
/// updater had just moved to a temporary folder. The new version would then
/// have talked to the old agent, the one thing stopping it was for.
static INSTALLING: AtomicBool = AtomicBool::new(false);

pub fn installing() -> bool {
    INSTALLING.load(Ordering::SeqCst)
}

fn set_stage(stage: &'static str) {
    if let Ok(mut p) = PROGRESS.lock() {
        p.stage = stage;
    }
}

#[tauri::command]
pub fn update_progress() -> InstallProgress {
    PROGRESS.lock().map(|p| p.clone()).unwrap_or_default()
}

/// A failure the bar names in the person's language; the message is the
/// fallback.
fn coded(code: &str, message: impl Into<String>) -> crate::commands::ApiErr {
    let mut e = crate::commands::ApiErr::local(message);
    e.code = Some(code.to_string());
    e
}

/// 已下载并通过签名校验、等待安装的更新（「自动下载」打开时由 `stage_update` 放进来）。
struct Staged {
    update: tauri_plugin_updater::Update,
    bytes: Vec<u8>,
}

static STAGED: Mutex<Option<Staged>> = Mutex::new(None);

/// 「退出时安装已下载的更新」是否打开；界面在启动与切换设置时推过来（`set_update_policy`）。
static INSTALL_ON_QUIT: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub fn set_update_policy(install_on_quit: bool) {
    INSTALL_ON_QUIT.store(install_on_quit, Ordering::SeqCst);
}

/// 向 updater endpoint 要一次更新信息。
async fn fetch_update(handle: &tauri::AppHandle) -> Result<Option<tauri_plugin_updater::Update>, crate::commands::ApiErr> {
    // XIUMBROWSER_UPDATE_FEED points the check at another latest.json, for testing an
    // install end to end. It cannot weaken anything: whatever it names still
    // has to carry a signature from the release key.
    let mut builder = handle.updater_builder();
    if let Ok(feed) = std::env::var("XIUMBROWSER_UPDATE_FEED") {
        let url = feed
            .parse()
            .map_err(|e| coded("update_failed", format!("XIUMBROWSER_UPDATE_FEED: {e}")))?;
        builder = builder
            .endpoints(vec![url])
            .map_err(|e| coded("update_failed", e.to_string()))?;
    }
    let updater = builder.build().map_err(|e| coded("update_failed", e.to_string()))?;
    updater.check().await.map_err(|e| coded(classify_updater_error(&e), e.to_string()))
}

/// 找不到更新时的统一说法（latest.json 有效，但没有比当前更新的版本或没有本平台的包）。
fn no_update() -> crate::commands::ApiErr {
    coded("no_signed_update", "the newest release has no signed build for this system")
}

/// 后台下载并校验，不安装、不停 Agent，也不要求关闭环境。
/// 成功后返回已就绪的版本号；之后「安装并重启」直接用它，打开了「退出时安装」则退出时安装。
#[tauri::command]
pub async fn stage_update(app: tauri::AppHandle) -> Result<Option<String>, crate::commands::ApiErr> {
    if installing() {
        return Ok(None);
    }
    let update = match fetch_update(&app).await? {
        Some(u) => u,
        None => return Ok(None),
    };
    if let Ok(s) = STAGED.lock() {
        if s.as_ref().is_some_and(|st| st.update.version == update.version) {
            return Ok(Some(update.version.clone()));
        }
    }
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|e| coded("update_failed", e.to_string()))?;
    let version = update.version.clone();
    if let Ok(mut s) = STAGED.lock() {
        *s = Some(Staged { update, bytes });
    }
    Ok(Some(version))
}

/// 已下载就绪的版本号（界面重新打开设置页时用）。
#[tauri::command]
pub fn staged_update() -> Option<String> {
    STAGED.lock().ok().and_then(|s| s.as_ref().map(|st| st.update.version.clone()))
}

/// Download, verify, install and restart. See the module notes.
///
/// Errors with code `profiles_open` (nothing was touched), `feed_unavailable`
/// (the updater endpoint answered 404 or junk), `no_signed_update` (the feed
/// has no signed build for this system) or `update_failed`. The window names
/// each in the person's language.
#[tauri::command]
pub async fn install_update(app: tauri::AppHandle) -> Result<(), crate::commands::ApiErr> {
    let result = install(&app).await;
    if let Err(e) = &result {
        if let Ok(mut p) = PROGRESS.lock() {
            p.stage = "failed";
            p.error = Some(e.message.clone());
        }
    }
    result
}

/// 向 Agent 要「有几个环境正在运行」；Agent 没起来或不认这个方法时按 0 算。
async fn running_profiles() -> usize {
    match crate::agent::call::<serde_json::Value>("status", serde_json::json!({})).await {
        Ok(status) => status["running"].as_array().map_or(0, Vec::len),
        Err(_) => 0,
    }
}

/// 停 Agent 并等它的端点消失：Agent 跑在应用包里，包被替换后它还会继续提供旧代码。
async fn stop_agent_for_update() {
    INSTALLING.store(true, Ordering::SeqCst);
    match crate::agent::call::<serde_json::Value>("agent.shutdown", serde_json::json!({})).await {
        Ok(_) => {
            for _ in 0..30 {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                if xiumbrowser_platform::Stream::connect(&crate::agent::ipc_endpoint()).await.is_err() {
                    break;
                }
            }
        }
        Err(e) => eprintln!("agent did not stop before the update: {e}"),
    }
}

async fn install(app: &tauri::AppHandle) -> Result<(), crate::commands::ApiErr> {
    if let Ok(mut p) = PROGRESS.lock() {
        *p = InstallProgress { stage: "checking", ..Default::default() };
    }

    // Open profiles first: stopping the agent under them would drop their
    // locks and relays, and the installer on Windows kills it outright.
    let open = running_profiles().await;
    if open > 0 {
        return Err(coded("profiles_open", format!("{open} profile(s) are open; close them first")));
    }

    // 已经在后台下载好的直接用；否则现查现下。
    let staged = STAGED.lock().ok().and_then(|mut s| s.take());
    let (update, bytes) = match staged {
        Some(st) => (st.update, Some(st.bytes)),
        None => (fetch_update(app).await?.ok_or_else(no_update)?, None),
    };

    // Downloaded and checked against the release key before anything else is
    // touched: a build that fails here leaves the agent running and the
    // application as it was. Measured on a test bundle offered a tampered
    // archive: refused, the bundle unchanged byte for byte.
    let bytes = match bytes {
        Some(b) => b,
        None => {
            set_stage("downloading");
            update
                .download(
                    |chunk, total| {
                        if let Ok(mut p) = PROGRESS.lock() {
                            p.received += chunk as u64;
                            p.total = total;
                        }
                    },
                    || {},
                )
                .await
                .map_err(|e| coded("update_failed", e.to_string()))?
        }
    };

    // The agent runs from inside the application: on macOS the bundle is
    // replaced under it, and it would go on serving the old code until the
    // machine restarts. An agent older than 0.3.0 does not know the method;
    // that is not a reason to stop (Windows' installer kills it anyway).
    set_stage("stopping");
    stop_agent_for_update().await;

    set_stage("installing");
    if let Err(e) = update.install(bytes) {
        // Nothing replaced: bring the agent back for the version still here.
        INSTALLING.store(false, Ordering::SeqCst);
        let _ = crate::agent::ensure_running().await;
        return Err(coded("update_failed", e.to_string()));
    }

    // On Windows the installer has already taken over and this process is on
    // its way out; on macOS the new bundle is in place and this restarts into
    // it, and the new shell starts the new agent.
    //
    // request_restart, not restart. Called off the main thread, restart()
    // asks for the exit and then sleeps forever in this tokio worker. On
    // 28.10.2026 (0.4.16 -> 0.4.17) that worker was the last one to have held
    // the runtime's I/O and timer driver: the other nine were parked on a
    // condvar, none on the driver, and the exit handler's block_on on the main
    // thread waited for a socket and a 1.5 s timeout that nothing would ever
    // drive. The bar sat on "stopping" with the new bundle already installed.
    // request_restart returns, and this worker goes back to the runtime.
    set_stage("restarting");
    app.request_restart();
    Ok(())
}

/// 退出时是否要装已下载的更新：开关打开、有就绪的包、且没有人在安装。
pub fn quit_install_pending() -> bool {
    INSTALL_ON_QUIT.load(Ordering::SeqCst)
        && !installing()
        && STAGED.lock().map(|s| s.is_some()).unwrap_or(false)
}

/// 退出时安装已下载的更新（在退出处理线程里调用，不重启）。
/// 仍有环境在运行时放弃：替换应用包会让 Agent 与它们脱节，留给下次手动更新。
pub async fn install_staged_on_quit() {
    if !quit_install_pending() {
        return;
    }
    if running_profiles().await > 0 {
        return;
    }
    let staged = match STAGED.lock().ok().and_then(|mut s| s.take()) {
        Some(st) => st,
        None => return,
    };
    stop_agent_for_update().await;
    if let Err(e) = staged.update.install(staged.bytes) {
        eprintln!("install on quit failed: {e}");
    }
}

/// XIUMBROWSER_UPDATE_INSTALL_NOW with XIUMBROWSER_UPDATE_FEED: install at start, for an end
/// to end test on a machine nobody is clicking on. Same checks, same signature.
pub fn maybe_install_on_start(app: &tauri::AppHandle) {
    if std::env::var("XIUMBROWSER_UPDATE_INSTALL_NOW").is_err() || std::env::var("XIUMBROWSER_UPDATE_FEED").is_err() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        if let Err(e) = install(&app).await {
            eprintln!("install on start failed: {} ({:?})", e.message, e.code);
        }
    });
}
