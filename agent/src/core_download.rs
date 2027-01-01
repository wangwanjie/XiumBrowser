// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

//! Fetch the browser core from the project's releases, on request.
//!
//! This exists to delete a terminal step. Before it, installing XiumBrowser meant two
//! downloads and then
//!
//!     xiumbrowser-agent install-core ~/Downloads/xiumbrowser-core-*.tar.xz
//!
//! typed into a shell, which is a reasonable thing to ask of a developer and an
//! unreasonable thing to ask of somebody who came from a product where you
//! double-click an installer. The split into two artifacts stays -- the shell is
//! 12 MB and moves weekly, the core is 134 MB and moves when Chromium does, and
//! bundling them would mean a 134 MB download every time a button moved -- but
//! the second download is now a button rather than a command.
//!
//! WHAT THIS IS NOT, and the distinction is the whole reason it is allowed to
//! exist at all. The README says there are no automatic updates, deliberately:
//! an updater is a scheduled channel out of an anti-detect browser, from an
//! address that is not the profile's proxy. That objection is about
//! PERIODICITY. A machine that phones a known host every day at the same time
//! is a beacon, and "this address runs XiumBrowser and checked in at 14:03" is a
//! correlation handle for somebody running a hundred accounts.
//!
//! Nothing here runs on a timer, at startup, or in the background. It runs when
//! a person presses a button, and it makes exactly the requests that person
//! would have made with their browser had they gone to the releases page
//! themselves. That is a different thing from a beacon, and it is the only
//! version of this feature the project can have.

use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{Context, Result};
use tokio::sync::Mutex;

/// Where a download has got to, as the shell shows it.
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct Progress {
    /// True while a download is in flight. The shell uses this to keep the
    /// button disabled rather than tracking its own idea of busy.
    pub running: bool,
    pub downloaded: u64,
    /// Zero when the server did not send a length, which is why the shell shows
    /// a bar only when this is non-zero and bytes-so-far otherwise.
    pub total: u64,
    /// Set once, when it is over. Present with `running: false` means done.
    pub installed: Option<String>,
    /// Present with `running: false` means it failed, and this is why.
    pub error: Option<String>,
    /// Beside `error` when the cause is a proxy in the environment that does
    /// not get us to GitHub, so the shell can say that in the operator's language.
    pub dead_proxy: Option<crate::outbound::DeadProxy>,
}

pub type Shared = Arc<Mutex<Progress>>;

/// The asset name this platform needs, as published.
///
/// Built from the same pieces package.sh uses, so a rename there has to happen
/// here too -- and a mismatch is visible immediately as "no core asset in the
/// latest release", which names both what it wanted and what was there.
fn asset_infix() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        #[cfg(target_arch = "aarch64")]
        {
            "macos-arm64"
        }
        #[cfg(not(target_arch = "aarch64"))]
        {
            "macos-x86_64"
        }
    }
    #[cfg(windows)]
    {
        "windows-x64"
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        "linux-x64"
    }
}

// XiumBrowser：内核从自己的仓库下载，不再指向上游 furyteamtop/fury-antidetect-browser。
// 与 desktop/src-tauri/src/update.rs 的 RELEASES 保持同一个仓库。
const RELEASES: &str =
    "https://api.github.com/repos/wangwanjie/XiumBrowser/releases?per_page=10";

/// 内核包的 minisign 公钥，与 desktop/src-tauri/tauri.conf.json 里 updater 的 pubkey 相同
/// （`tauri signer generate` 产出的 .pub 文件内容，base64 编码）。
///
/// 上游只比对字节数就解包并执行内核，仓库或 release 被替换时会静默装上别人的二进制。
/// 这里要求同一 release 里必须有 `<资产名>.sig`，并用这把公钥校验通过后才安装。
/// 换密钥时两处一起改；签名由 tools/release/sign-core-asset.sh 生成。
const CORE_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEE5QzQyNUU5NzExNTM3RDgKUldUWU54Vng2U1hFcWNNRVhDSnBDVEdBdGd5VVZwK3JwMy8zUFVTQ1dYaVJCMjZYUjZpbHhHd2MK";

/// The web page, not the API: GitHub answers it with a redirect to the newest
/// release's tag, and it is not counted against the API's limit.
// XiumBrowser：与 RELEASES 同一个仓库
const LATEST_PAGE: &str = "https://github.com/wangwanjie/XiumBrowser/releases/latest";
const DOWNLOAD_BASE: &str = "https://github.com/wangwanjie/XiumBrowser/releases/download";

const AGENT_UA: &str = concat!("xiumbrowser-agent/", env!("CARGO_PKG_VERSION"));

/// The newest core asset for this platform: its name, download URL, and the
/// URL of its detached minisign signature (`<name>.sig` in the same release).
///
/// The API first, because it sees every release and its real asset names. It
/// allows 60 unauthenticated requests an hour per IP, and a shared proxy or VPN
/// exit spends that on everybody behind it: a user in upstream #71 (19.12.2026)
/// got 403 through every proxy mode they tried. When the API refuses, the
/// release page still answers, so the name is built from the tag it redirects to.
async fn newest_asset(client: &reqwest::Client) -> Result<(String, String, String)> {
    let api_err = match newest_asset_api(client).await {
        Ok(found) => return Ok(found),
        Err(e) => e,
    };
    tracing::warn!(error = %format!("{api_err:#}"), "release list refused; trying the releases page");
    match newest_asset_page(client).await {
        Ok(found) => Ok(found),
        Err(page_err) => Err(page_err.context(format!(
            "{api_err:#}; the releases page did not help either"
        ))),
    }
}

/// `/releases/latest` is deliberately not used here: it excludes pre-releases.
/// Asking for the list and taking the first entry gets the newest either way.
async fn newest_asset_api(client: &reqwest::Client) -> Result<(String, String, String)> {
    let response = client
        .get(RELEASES)
        // GitHub rejects requests with no user agent. Naming the product and
        // version rather than pretending to be a browser: this request is the
        // agent asking for its own updates, and saying so is honest and also
        // what makes a rate-limit complaint traceable to us.
        .header("User-Agent", AGENT_UA)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .context("asking GitHub for the release list")?;
    let status = response.status();
    if !status.is_success() {
        // GitHub says why in the body ("API rate limit exceeded for ..."); the
        // bare status alone left #71 guessing at proxies.
        let body = response.text().await.unwrap_or_default();
        let why = serde_json::from_str::<serde_json::Value>(&body)
            .ok()
            .and_then(|v| v.get("message")?.as_str().map(str::to_string))
            .unwrap_or_default();
        anyhow::bail!("GitHub refused the release list: {status} {why}");
    }
    let releases: serde_json::Value =
        response.json().await.context("reading the release list")?;

    let infix = asset_infix();
    let assets = releases
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| r.get("assets")?.as_array());

    let url_of = |a: &serde_json::Value| -> String {
        a.get("browser_download_url")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string()
    };
    for release_assets in assets {
        for a in release_assets {
            let name = a.get("name").and_then(|v| v.as_str()).unwrap_or_default();
            if !(name.starts_with("xiumbrowser-core-") && name.contains(infix)) || name.ends_with(".sig") {
                continue;
            }
            let url = url_of(a);
            if url.is_empty() {
                continue;
            }
            // 签名必须和内核包在同一个 release 里；没有签名的内核一律不装
            let sig_name = format!("{name}.sig");
            let sig_url = release_assets
                .iter()
                .find(|x| x.get("name").and_then(|v| v.as_str()) == Some(sig_name.as_str()))
                .map(url_of)
                .unwrap_or_default();
            if sig_url.is_empty() {
                anyhow::bail!(
                    "{name} has no signature ({sig_name}) in its release, so it is not installed. \
                     Only cores signed with this build's key are accepted"
                );
            }
            return Ok((name.to_string(), url, sig_url));
        }
    }

    anyhow::bail!(
        "no core asset for {infix} in the latest releases. The releases page has \
         the file if this is wrong; install it with `xiumbrowser-agent install-core <file>`"
    )
}

/// The newest release's tag from where `/releases/latest` redirects, and the
/// core's URL built from it the way package.sh names it.
///
/// HEAD, so the page itself is not fetched. Only the Latest release is seen this
/// way, which is fine: every release since 0.2.23 is marked Latest when cut.
async fn newest_asset_page(client: &reqwest::Client) -> Result<(String, String, String)> {
    let response = client
        .head(LATEST_PAGE)
        .header("User-Agent", AGENT_UA)
        .send()
        .await
        .context("asking GitHub for the latest release page")?
        .error_for_status()
        .context("GitHub refused the latest release page")?;
    let tag = tag_from_release_url(response.url().as_str()).with_context(|| {
        format!("the latest release page went to {}, not to a release", response.url())
    })?;
    let version = tag.strip_prefix('v').unwrap_or(tag);
    let name = format!("xiumbrowser-core-{version}-{}.tar.xz", asset_infix());
    let url = format!("{DOWNLOAD_BASE}/{tag}/{name}");
    // 签名与内核包同在一个 release，名字固定为 `<内核包>.sig`；拿不到签名时 run() 会拒绝安装
    let sig_url = format!("{url}.sig");
    Ok((name, url, sig_url))
}

/// `https://github.com/o/r/releases/tag/v0.10.2` -> `v0.10.2`.
fn tag_from_release_url(url: &str) -> Option<&str> {
    let tag = url.split("/releases/tag/").nth(1)?;
    let tag = tag.split(['?', '#', '/']).next()?;
    (!tag.is_empty()).then_some(tag)
}

#[cfg(test)]
mod page_tests {
    use super::tag_from_release_url;

    #[test]
    fn tag_from_redirect() {
        assert_eq!(
            tag_from_release_url(
                "https://github.com/wangwanjie/XiumBrowser/releases/tag/v0.10.2"
            ),
            Some("v0.10.2")
        );
        assert_eq!(
            tag_from_release_url("https://github.com/o/r/releases/tag/v1.2.3?x=1"),
            Some("v1.2.3")
        );
        assert_eq!(tag_from_release_url("https://github.com/o/r/releases"), None);
        assert_eq!(tag_from_release_url("https://github.com/o/r/releases/tag/"), None);
    }

    /// Network, so not in the normal run: `cargo test -- --ignored page_fallback`.
    #[tokio::test]
    #[ignore]
    async fn page_fallback_finds_a_real_asset() {
        let client = reqwest::Client::new();
        let (name, url, _sig) = super::newest_asset_page(&client).await.unwrap();
        eprintln!("{name} {url}");
        let r = client
            .head(&url)
            .header("User-Agent", super::AGENT_UA)
            .send()
            .await
            .unwrap();
        assert!(r.status().is_success(), "{} for {url}", r.status());
    }
}

/// Download the newest core for this platform and install it.
///
/// Spawned rather than awaited by the caller: 134 MB is minutes, and an IPC
/// call that does not return for minutes is a shell that looks hung. Progress
/// goes into `shared`, which `status` reports.
pub fn start(shared: Shared) {
    tokio::spawn(async move {
        {
            let mut p = shared.lock().await;
            if p.running {
                // Two presses of the button are one download. Not an error --
                // the second press is somebody who did not see the first take.
                return;
            }
            *p = Progress {
                running: true,
                ..Default::default()
            };
        }

        let result = run(&shared).await;

        let mut p = shared.lock().await;
        p.running = false;
        match result {
            Ok(path) => p.installed = Some(path.display().to_string()),
            Err(e) => {
                tracing::warn!(error = %format!("{e:#}"), "the core did not download");
                p.dead_proxy = crate::outbound::dead_environment_proxy(&e);
                p.error = Some(format!("{e:#}"));
            }
        }
    });
}

async fn run(shared: &Shared) -> Result<PathBuf> {
    let client = crate::outbound::environment_only(reqwest::Client::builder())
        .timeout(std::time::Duration::from_secs(60 * 30))
        .build()?;

    let (name, url, sig_url) = newest_asset(&client).await?;
    tracing::info!(%name, "downloading the core");

    // 先取签名：签名都拿不到就没必要下载 100 多 MB
    let signature = client
        .get(&sig_url)
        .header("User-Agent", AGENT_UA)
        .send()
        .await
        .context("fetching the core's signature")?
        .error_for_status()
        .context("the signature download was refused")?
        .text()
        .await
        .context("reading the core's signature")?;

    let mut response = client
        .get(&url)
        .header("User-Agent", AGENT_UA)
        .send()
        .await
        .context("starting the download")?
        .error_for_status()
        .context("the download was refused")?;

    {
        let mut p = shared.lock().await;
        p.total = response.content_length().unwrap_or(0);
    }

    // To a temp file rather than to memory: this is 134 MB, and a machine that
    // is already running several browsers should not have to hold it twice.
    let tmp = std::env::temp_dir().join(&name);
    let mut file = std::fs::File::create(&tmp)
        .with_context(|| format!("creating {}", tmp.display()))?;

    let mut seen: u64 = 0;
    while let Some(chunk) = response.chunk().await.context("while downloading")? {
        file.write_all(&chunk).context("while writing the download")?;
        seen += chunk.len() as u64;
        // Updated per chunk rather than per byte: the shell polls, so anything
        // finer is work nobody reads.
        shared.lock().await.downloaded = seen;
    }
    file.flush()?;
    drop(file);

    // A download that stopped short is not an archive, and xz's complaint
    // about it ("Unexpected end of file") reads as a broken release. Compare
    // with what the server promised before handing it to tar, so the message
    // says what actually happened -- and leave the file, so it can be looked at.
    let total = shared.lock().await.total;
    if total != 0 && seen != total {
        anyhow::bail!(
            "the download stopped at {seen} of {total} bytes ({}). \
             Check the connection and press the button again",
            tmp.display()
        );
    }

    // 校验签名后才交给 install()：install 会解除 quarantine 并运行一次浏览器，
    // 未经校验的文件绝不能走到那一步。校验失败时删除下载的文件。
    let check = tmp.clone();
    let verified = tokio::task::spawn_blocking(move || verify_signature(&check, &signature)).await?;
    if let Err(e) = verified {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.context(format!("{name} failed signature verification and was deleted")));
    }

    tracing::info!(bytes = seen, "downloaded and verified; installing");

    // install() is the same path `xiumbrowser-agent install-core` takes, deliberately:
    // it unpacks preserving symlinks, clears the quarantine flag the download
    // attracted, and RUNS THE BROWSER ONCE to check it starts. A download that
    // arrives corrupt should fail here, with the previous core still in place,
    // rather than at the operator's next launch.
    //
    // The file is removed only on success. A failed install leaves it in
    // place, because the failure message names it and the first question
    // anyone asks is "what is in that file" -- its size, its first bytes,
    // whether it unpacks by hand -- and that cannot be answered once it is gone.
    let installed = tokio::task::spawn_blocking(move || {
        let r = crate::install_core::install(&tmp);
        if r.is_ok() {
            let _ = std::fs::remove_file(&tmp);
        }
        r
    })
    .await??;

    // The install said it worked; make sure the agent can now find a browser
    // it will run. A tester on Windows pressed Download, watched it reach 100%
    // and got the Download button back with no error (09.10.2026): whatever
    // happened between the install and the next look, saying nothing left him
    // nowhere. An antivirus moving a freshly unpacked, unsigned chrome.exe to
    // quarantine is the likeliest cause on Windows, so the message names it.
    match crate::core_binary() {
        Some(exe) if crate::core_outdated(&exe).is_none() => {}
        Some(exe) => anyhow::bail!(
            "the browser was installed, but the one now found at {} is a different Chrome version",
            exe.display()
        ),
        None => anyhow::bail!(
            "the browser was installed to {} but is not there any more. If an antivirus is running, \
             it may have moved the browser to quarantine: allow it there, then press the button again",
            installed.display()
        ),
    }


    Ok(installed)
}

/// 用 [`CORE_PUBKEY`] 校验 `path` 的 minisign 签名。
///
/// `signature` 是 `tauri signer sign` 产出的 `.sig` 文件内容（base64 包裹的 minisign 签名）。
/// tauri 生成的是预哈希（prehashed）签名，按块流式计算，不把整个内核包读进内存。
fn verify_signature(path: &std::path::Path, signature: &str) -> Result<()> {
    use base64::Engine as _;
    use std::io::Read as _;

    let b64 = base64::engine::general_purpose::STANDARD;
    let decode = |what: &str, text: &str| -> Result<String> {
        let raw = b64
            .decode(text.trim())
            .with_context(|| format!("{what} is not base64"))?;
        String::from_utf8(raw).with_context(|| format!("{what} is not text"))
    };

    let key = minisign_verify::PublicKey::decode(&decode("the built-in public key", CORE_PUBKEY)?)
        .map_err(|e| anyhow::anyhow!("the built-in public key is unreadable: {e}"))?;
    let sig = minisign_verify::Signature::decode(&decode("the signature", signature)?)
        .map_err(|e| anyhow::anyhow!("the signature is unreadable: {e}"))?;
    let mut verifier = key
        .verify_stream(&sig)
        .map_err(|e| anyhow::anyhow!("the signature does not belong to this build's key: {e}"))?;

    let mut file = std::fs::File::open(path).with_context(|| format!("opening {}", path.display()))?;
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = file.read(&mut buf).context("reading the download for verification")?;
        if n == 0 {
            break;
        }
        verifier.update(&buf[..n]);
    }
    verifier
        .finalize()
        .map_err(|e| anyhow::anyhow!("the signature does not match the file: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 夹具由 tools/release/xium-signing.sh 的 xium_sign_file 用真实私钥签出，
    /// 换密钥后需要重新生成 fixture.bin.sig。
    const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/core-signature/fixture.bin");

    fn fixture_sig() -> String {
        std::fs::read_to_string(format!("{FIXTURE}.sig")).unwrap()
    }

    #[test]
    fn a_file_signed_with_our_key_verifies() {
        verify_signature(std::path::Path::new(FIXTURE), &fixture_sig()).unwrap();
    }

    #[test]
    fn a_changed_file_is_refused() {
        let tmp = std::env::temp_dir().join(format!("xium-sig-{}", std::process::id()));
        let mut bytes = std::fs::read(FIXTURE).unwrap();
        bytes[0] ^= 1;
        std::fs::write(&tmp, &bytes).unwrap();
        let r = verify_signature(&tmp, &fixture_sig());
        let _ = std::fs::remove_file(&tmp);
        assert!(r.is_err(), "a tampered core must not verify");
    }

    /// 发版自检：对已发布的内核包跑与「下载内核」相同的签名校验。
    /// `XIUMBROWSER_VERIFY_CORE=<内核包路径> cargo test -p xiumbrowser-agent release_core -- --ignored`，
    /// 签名文件取同目录的 `<内核包>.sig`。
    #[test]
    #[ignore]
    fn release_core_verifies() {
        let core = std::env::var("XIUMBROWSER_VERIFY_CORE").expect("set XIUMBROWSER_VERIFY_CORE");
        let sig = std::fs::read_to_string(format!("{core}.sig")).expect("read the .sig beside the core");
        verify_signature(std::path::Path::new(&core), &sig).unwrap();
    }

    #[test]
    fn garbage_instead_of_a_signature_is_refused() {
        assert!(verify_signature(std::path::Path::new(FIXTURE), "not a signature").is_err());
    }
}
