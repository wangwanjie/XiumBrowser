// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

//! The profile's name under its icon in the macOS Dock.
//!
//! Every profile is the same signed core, so every one of them said "XiumBrowser"
//! in the Dock, and with five open the only way to find an account was to
//! click through them (tester, 12.10.2026).
//!
//! What the Dock shows is the application bundle's DIRECTORY name, not
//! CFBundleName and not anything the running process says about itself.
//! Measured on a two-line Cocoa program: CFBundleName "XiumBrowser" in a bundle named
//! DockName.app showed "DockName"; the same bundle copied to "console1 TR.app"
//! showed "console1 TR"; renaming the running process through LaunchServices
//! (_LSSetApplicationInformationItem, kLSDisplayNameKey) changed what lsappinfo
//! reported and left the Dock as it was.
//!
//! So each launch runs a copy of the core named after the profile. A clone,
//! not a copy (clonefile: 0.12 s, no blocks written), in dock.noindex so that
//! Spotlight does not list it as an application (paths::dock_dir). What was
//! checked on the notarised core before relying on it:
//!
//!   - the signature survives: a bundle's directory name is not part of what
//!     is signed (`codesign --verify --deep --strict`, and `spctl` still says
//!     "Notarized Developer ID");
//!   - the keychain does not ask: the Safe Storage entry trusts the core by
//!     its designated requirement (identifier cn.vanjay.XiumBrowser.core, team X6B6C6U6QV),
//!     not by path, so a clone anywhere opens it like the original;
//!   - the menu bar still says XiumBrowser: that one is CFBundleName.
//!
//! Remade on every launch -- the core may have been updated since the last
//! one, and a profile is never launched twice at once, so its clone is never
//! replaced under a running browser. Any failure here is not a failed launch:
//! the original core runs, and the Dock says XiumBrowser, as before.
//!
//! And gone once the browser is (tidy). A clone carries the core's Info.plist
//! whole, document types and http/https/file included, so LaunchServices took
//! every clone it had seen for a browser, and Finder's "Open With" listed one
//! "XiumBrowser" per profile -- 109 of them for a tester, 20.11.2026, along with the
//! clones of profiles renamed since. Taking the types out of the clone's
//! Info.plist is not open to us: the Info.plist is sealed by the signature
//! (codesign: "invalid Info.plist (plist or signature have been modified)",
//! measured on a clone), and a clone that fails its signature is a core the
//! keychain no longer trusts. Deleting the bundle is not enough on its own
//! either: LaunchServices kept records of clones deleted days before (lsregister
//! -dump), so each one is unregistered first, while it is still there to scan.

use std::path::{Path, PathBuf};

/// Held from the clone until the browser runs from it, and by tidy for its
/// whole pass, so that tidy never deletes a clone that a launch has made and
/// not yet started (no process runs from it yet, and it looks unused).
#[cfg(target_os = "macos")]
static CLONES: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(target_os = "macos")]
fn hold() -> std::sync::MutexGuard<'static, ()> {
    // Nothing behind the lock can be left half-changed by a panic that tidy
    // or a launch would trip over: it guards the directory, not data.
    CLONES.lock().unwrap_or_else(|e| e.into_inner())
}

/// A profile's named copy of the core. Keep it until the browser has been
/// spawned from `exe`: until then, tidy is held off.
#[cfg(target_os = "macos")]
pub struct NamedCore {
    pub exe: PathBuf,
    _held: std::sync::MutexGuard<'static, ()>,
}

/// The name as the Dock will show it, or None to leave it "XiumBrowser".
///
/// A directory name, so the two characters a macOS path cannot hold in a
/// component -- `/`, and `:` which Finder shows as `/` -- become `-`, control
/// characters go, a leading dot (a hidden directory) goes, and it is kept to
/// a length the Dock can show anyway.
pub fn display_name(name: &str) -> Option<String> {
    let cleaned: String = name
        .chars()
        .filter(|c| !c.is_control())
        .map(|c| if c == '/' || c == ':' { '-' } else { c })
        .take(80)
        .collect();
    let cleaned = cleaned.trim().trim_start_matches('.').trim().to_string();
    (!cleaned.is_empty()).then_some(cleaned)
}

/// 标签页条前部徽标（补丁 0905）能完整显示的宽度预算，按「半角 = 1、全角 = 2」计。
///
/// 内核给徽标的上限是 180 px、尾部省略（ELIDE_TAIL）。在 1800×1169 的 macOS 上实测：
/// 「商店验收-US-East-Long-Name-1」显示为「商店验收-US-East-Long-N...」，约 23 个单位
/// 加省略号。两个同前缀的长名称因此在徽标里完全相同（R8 A20 基线）。留出余量取 22。
pub const WINDOW_LABEL_BUDGET: usize = 22;

/// 一个字符在徽标里大约占几个单位：中日韩、全角与表情记 2，其余记 1。
fn label_width(c: char) -> usize {
    let u = c as u32;
    let wide = matches!(
        u,
        0x1100..=0x115F
            | 0x2E80..=0xA4CF
            | 0xAC00..=0xD7A3
            | 0xF900..=0xFAFF
            | 0xFE30..=0xFE4F
            | 0xFF00..=0xFF60
            | 0xFFE0..=0xFFE6
            | 0x1F300..=0x1FAFF
            | 0x20000..=0x3FFFD
    );
    if wide {
        2
    } else {
        1
    }
}

/// 名称里常见的分段符号：省略时尽量在这些位置断开。
fn is_label_separator(c: char) -> bool {
    c.is_whitespace() || matches!(c, '-' | '_' | '.' | '·' | '|' | '#' | '/' | '—' | '–' | '、' | '，')
}

/// 交给内核 `window.profileName` 的名称：徽标、窗口标题与 Windows 任务栏分组都用它。
///
/// 名称放得下时原样返回。放不下时改为中间省略，保留开头与结尾：
/// 同一批环境通常共用前缀、靠末尾的编号或地区区分（「…-1」「…-2」），
/// 而内核的尾部省略恰好把这部分裁掉，两个窗口的徽标就一模一样。
/// 结尾分到约 40% 的预算，开头拿剩下的，中间用一个「…」（记 2 个单位）。
///
/// Dock 名称不经过这里：Dock 显示的是副本目录名（`display_name`），悬停时完整可见。
pub fn window_label(name: &str) -> Option<String> {
    let name = display_name(name)?;
    // 只有 macOS 的标签页条徽标有宽度上限；Windows 上同一个值还用作窗口标题和
    // 任务栏分组名，那里放得下全名，省略反而丢信息，所以原样交给内核。
    if !cfg!(target_os = "macos") {
        return Some(name);
    }
    let total: usize = name.chars().map(label_width).sum();
    if total <= WINDOW_LABEL_BUDGET {
        return Some(name);
    }
    // 省略号占 2 个单位，其余在开头与结尾之间按 6:4 分。
    let room = WINDOW_LABEL_BUDGET - 2;
    let tail_room = room * 2 / 5;
    let head_room = room - tail_room;

    let chars: Vec<char> = name.chars().collect();
    // 结尾：从最后一个字符往前取，直到再取就超出结尾预算。
    let mut tail_start = chars.len();
    let mut used = 0;
    while tail_start > 0 {
        let w = label_width(chars[tail_start - 1]);
        if used + w > tail_room {
            break;
        }
        used += w;
        tail_start -= 1;
    }
    // 结尾若从一个词的中间开始（「g-Name-1」），挪到该段内第一个分隔符之后（「Name-1」）。
    // 只在挪完还剩内容时才挪，让出的预算给开头。
    if let Some(sep) = chars[tail_start..].iter().position(|c| is_label_separator(*c)) {
        let from = tail_start + sep + 1;
        if tail_start > 0 && !is_label_separator(chars[tail_start - 1]) && from < chars.len() {
            used -= chars[tail_start..from].iter().map(|c| label_width(*c)).sum::<usize>();
            tail_start = from;
        }
    }
    // 开头：结尾没用完的预算也给开头，但不越过结尾的起点。
    let head_room = head_room + (tail_room - used);
    let mut head_end = 0;
    let mut used = 0;
    while head_end < tail_start {
        let w = label_width(chars[head_end]);
        if used + w > head_room {
            break;
        }
        used += w;
        head_end += 1;
    }
    // 开头若停在一个词的中间（「…-US-Ea」），而最近的分隔符就在末尾 4 个单位以内，退到分隔符处。
    if head_end < tail_start && !is_label_separator(chars[head_end]) {
        let mut back = head_end;
        let mut dropped = 0;
        while back > 0 && dropped <= 4 && !is_label_separator(chars[back - 1]) {
            dropped += label_width(chars[back - 1]);
            back -= 1;
        }
        if back > 0 && dropped <= 4 {
            head_end = back;
        }
    }
    let head: String = chars[..head_end].iter().collect();
    let tail: String = chars[tail_start..].iter().collect();
    // 省略处两侧的空白去掉，免得出现「商店 … 1」这样的松散形状。
    Some(format!("{}…{}", head.trim_end(), tail.trim_start()))
}

/// The executable of this profile's named copy of the core, made now.
///
/// `core_binary` is `<X>.app/Contents/MacOS/<exe>`; the copy is
/// `dock.noindex/<profile id>/<name>.app` with the same path inside.
#[cfg(target_os = "macos")]
pub fn named_core(core_binary: &Path, profile_id: &str, name: &str) -> std::io::Result<NamedCore> {
    let held = hold();
    let exe = named_core_in(&crate::paths::dock_dir(), core_binary, profile_id, name)?;
    Ok(NamedCore { exe, _held: held })
}

/// Unregister and delete every clone no process runs from.
///
/// Run when a browser closes, and once when the agent starts, which also takes
/// care of what earlier versions left: a clone per profile ever opened, a
/// renamed profile's clone under its old name, and the clones of deleted
/// profiles. A clone some process still runs from stays, whoever started it --
/// a browser that outlived its agent included: deleting its bundle would leave
/// it unable to start a renderer. Best effort and quiet, like the clone.
#[cfg(target_os = "macos")]
pub fn tidy() {
    let _held = hold();
    let Some(running) = xiumbrowser_platform::process::executables() else {
        tracing::warn!("could not list processes; the profiles' Dock copies stay for now");
        return;
    };
    let removed = tidy_in(&crate::paths::dock_dir(), &running, unregister);
    if removed > 0 {
        tracing::info!(removed, "Dock copies of closed profiles removed");
    }
    unregister_core(&crate::paths::core_dir());
}

/// Forget the installed core in LaunchServices.
///
/// A `.noindex` directory keeps the core out of Spotlight's index, but not out
/// of LaunchServices: any launch registers the bundle, wherever it is
/// (measured 26.11.2026 on a copy in a `.noindex` directory), and macOS 26's
/// application search lists registered applications too -- it showed an iOS
/// build from inside a `build.noindex` folder. Profiles run from their Dock
/// copies, which tidy forgets; this is for the core itself, which install-core
/// and headless runs start directly. Called with the agent and after every
/// browser closes, 6 ms.
#[cfg(target_os = "macos")]
pub fn unregister_core(core_dir: &Path) {
    let bundles: Vec<PathBuf> = std::fs::read_dir(core_dir)
        .map(|it| {
            it.flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().is_some_and(|e| e == "app"))
                .collect()
        })
        .unwrap_or_default();
    if !bundles.is_empty() {
        unregister(&bundles);
    }
}

/// Every `<profile id>/` under `dock_dir` that no path in `running` is inside:
/// its bundles handed to `unregister`, then the directory deleted. Returns how
/// many directories went.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn tidy_in(dock_dir: &Path, running: &[PathBuf], unregister: impl Fn(&[PathBuf])) -> usize {
    // The kernel reports resolved paths; XIUMBROWSER_HOME under /tmp is /private/tmp.
    let Ok(root) = dock_dir.canonicalize() else {
        return 0;
    };
    let Ok(entries) = std::fs::read_dir(&root) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() || running.iter().any(|p| p.starts_with(&dir)) {
            continue;
        }
        let bundles: Vec<PathBuf> = std::fs::read_dir(&dir)
            .map(|it| {
                it.flatten()
                    .map(|e| e.path())
                    .filter(|p| p.extension().is_some_and(|e| e == "app"))
                    .collect()
            })
            .unwrap_or_default();
        if !bundles.is_empty() {
            unregister(&bundles);
        }
        match std::fs::remove_dir_all(&dir) {
            Ok(()) => removed += 1,
            Err(e) => tracing::warn!(dir = %dir.display(), error = %e, "could not remove a Dock copy"),
        }
    }
    removed
}

/// Forget these bundles in LaunchServices, and the helper apps inside them.
///
/// lsregister rather than an API: there is no public call that unregisters,
/// only LSRegisterURL. One process for all of them. Measured: `-u` takes a
/// bundle's record out of `lsregister -dump`, in 6 ms. The helpers (Renderer,
/// GPU, Alerts...) are registered on their own and declare no document types,
/// so they were never in Open With, but their records would stay forever;
/// named here one by one, since `-R` scans the whole 300 MB clone and took
/// 1.4 s a clone, minutes for a hundred with launches waiting on the lock.
#[cfg(target_os = "macos")]
fn unregister(bundles: &[PathBuf]) {
    const LSREGISTER: &str = "/System/Library/Frameworks/CoreServices.framework/Frameworks/\
                              LaunchServices.framework/Support/lsregister";
    // <X>.app/Contents/Frameworks/<F>.framework/Versions/<v>/Helpers/<H>.app
    let list = |p: &Path| -> Vec<PathBuf> {
        std::fs::read_dir(p).map(|it| it.flatten().map(|e| e.path()).collect()).unwrap_or_default()
    };
    let mut all = bundles.to_vec();
    for app in bundles {
        for framework in list(&app.join("Contents/Frameworks")) {
            for version in list(&framework.join("Versions")) {
                all.extend(
                    list(&version.join("Helpers")).into_iter().filter(|h| h.extension().is_some_and(|e| e == "app")),
                );
            }
        }
    }
    let out = std::process::Command::new(LSREGISTER)
        .arg("-u")
        .args(&all)
        .stdin(std::process::Stdio::null())
        .output();
    // The status says little: lsregister exits 1 for a path it has no record
    // of (-10814), which most helpers are, so only failing to run it is news.
    match out {
        Ok(o) => tracing::debug!(status = %o.status, paths = all.len(), "lsregister -u"),
        Err(e) => tracing::warn!(error = %e, "could not run lsregister; Open With may still list them"),
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn named_core_in(dock_dir: &Path, core_binary: &Path, profile_id: &str, name: &str) -> std::io::Result<PathBuf> {
    let invalid = |what: &str| std::io::Error::new(std::io::ErrorKind::InvalidInput, what.to_string());
    let name = display_name(name).ok_or_else(|| invalid("the profile has no name to show"))?;
    // A directory component, so it has to be one.
    if profile_id.is_empty() || !profile_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        return Err(invalid("not a profile id"));
    }
    let exe = core_binary.file_name().ok_or_else(|| invalid("no executable"))?;
    let app = core_binary
        .parent()
        .filter(|p| p.ends_with("Contents/MacOS"))
        .and_then(Path::parent)
        .and_then(Path::parent)
        .filter(|p| p.extension().is_some_and(|e| e == "app"))
        .ok_or_else(|| invalid("the core is not inside an application bundle"))?;

    let dir = dock_dir.join(profile_id);
    // Whatever the last launch left, including a clone under another name.
    if dir.exists() {
        std::fs::remove_dir_all(&dir)?;
    }
    std::fs::create_dir_all(&dir)?;
    let named = dir.join(format!("{name}.app"));
    clone(app, &named)?;
    Ok(named.join("Contents/MacOS").join(exe))
}

#[cfg(target_os = "macos")]
fn clone(src: &Path, dst: &Path) -> std::io::Result<()> {
    xiumbrowser_platform::tree::clone_tree(src, dst)
}

#[cfg(not(target_os = "macos"))]
fn clone(_src: &Path, _dst: &Path) -> std::io::Result<()> {
    Err(std::io::Error::other("the Dock is a macOS thing"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_becomes_one_directory_component() {
        assert_eq!(display_name("console1.access@gmail.com | TR").as_deref(), Some("console1.access@gmail.com | TR"));
        assert_eq!(display_name("a/b:c").as_deref(), Some("a-b-c"));
        assert_eq!(display_name("  .hidden ").as_deref(), Some("hidden"));
        assert_eq!(display_name("tab\there\n").as_deref(), Some("tabhere"));
        assert_eq!(display_name("   "), None);
        assert_eq!(display_name("..."), None);
        assert_eq!(display_name(&"x".repeat(300)).map(|s| s.chars().count()), Some(80));
        assert_eq!(display_name("Профиль 1").as_deref(), Some("Профиль 1"));
    }

    // 省略只在 macOS 上发生（见 window_label），其他平台原样返回全名。
    #[cfg(target_os = "macos")]
    #[test]
    fn a_long_name_keeps_its_end_in_the_window_label() {
        // 放得下的名称原样交给内核。
        assert_eq!(window_label("kg-seo 1").as_deref(), Some("kg-seo 1"));
        assert_eq!(window_label("商店验收-1").as_deref(), Some("商店验收-1"));
        assert_eq!(window_label("   "), None);

        // R8 A20：两个同前缀的长名称，尾部省略后相同，中间省略后不同，且末尾编号保留。
        let a = window_label("商店验收-US-East-Long-Name-1").unwrap();
        let b = window_label("商店验收-US-East-Long-Name-2").unwrap();
        assert_ne!(a, b);
        assert_eq!(a, "商店验收-US-…Name-1");
        assert!(b.ends_with("Name-2"), "{b}");

        // 结果不超出预算（省略号记 2），全中文与全拉丁各验一次。
        for long in ["商店验收美国东部超长环境名称第一号店铺-12", &"x".repeat(80), "  Shop  very long name with spaces   7"] {
            let label = window_label(long).unwrap();
            let width: usize = label.chars().map(|c| if c == '…' { 2 } else { label_width(c) }).sum();
            assert!(width <= WINDOW_LABEL_BUDGET, "{label} 宽 {width}");
            assert!(label.contains('…'), "{label}");
        }
        // 省略处不留空白。
        assert!(!window_label("Shop  very long name with spaces   7").unwrap().contains(" …"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_copy_is_named_after_the_profile_and_remade_each_time() {
        let root = std::env::temp_dir().join(format!("xiumbrowser-dock-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let core = root.join("core.noindex/XiumBrowser.app/Contents/MacOS");
        std::fs::create_dir_all(&core).unwrap();
        std::fs::write(core.join("XiumBrowser"), b"v1").unwrap();
        let dock = root.join("dock.noindex");

        let exe = named_core_in(&dock, &core.join("XiumBrowser"), "p-1", "kg-seo 1").unwrap();
        assert_eq!(exe, dock.join("p-1/kg-seo 1.app/Contents/MacOS/XiumBrowser"));
        assert_eq!(std::fs::read(&exe).unwrap(), b"v1");

        // A new core and a renamed profile: the old clone goes, the new one
        // carries the new core.
        std::fs::write(core.join("XiumBrowser"), b"v2").unwrap();
        let exe = named_core_in(&dock, &core.join("XiumBrowser"), "p-1", "kg-seo 2").unwrap();
        assert_eq!(std::fs::read(&exe).unwrap(), b"v2");
        assert!(!dock.join("p-1/kg-seo 1.app").exists());

        assert!(named_core_in(&dock, &core.join("XiumBrowser"), "../x", "n").is_err());
        assert!(named_core_in(&dock, Path::new("/usr/bin/true"), "p-2", "n").is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn tidy_takes_only_the_copies_nothing_runs_from() {
        let root = std::env::temp_dir().join(format!("xiumbrowser-dock-tidy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dock = root.join("dock.noindex");
        for (id, name) in [("open", "A"), ("closed", "B"), ("renamed", "Old"), ("renamed", "New")] {
            std::fs::create_dir_all(dock.join(id).join(format!("{name}.app/Contents/MacOS"))).unwrap();
        }
        // As the kernel reports it: resolved.
        let real = dock.canonicalize().unwrap();
        let running = vec![real.join("open/A.app/Contents/MacOS/XiumBrowser"), PathBuf::from("/usr/bin/true")];

        let seen = std::cell::RefCell::new(Vec::new());
        let removed = tidy_in(&dock, &running, |b| seen.borrow_mut().extend(b.iter().cloned()));
        assert_eq!(removed, 2);
        assert!(dock.join("open/A.app").exists());
        assert!(!dock.join("closed").exists());
        assert!(!dock.join("renamed").exists());
        let mut seen: Vec<String> =
            seen.into_inner().iter().map(|p| p.strip_prefix(&real).unwrap().display().to_string()).collect();
        seen.sort();
        assert_eq!(seen, ["closed/B.app", "renamed/New.app", "renamed/Old.app"]);

        // Nothing there at all is not an error.
        assert_eq!(tidy_in(&root.join("missing"), &[], |_| panic!("nothing to unregister")), 0);
        std::fs::remove_dir_all(&root).unwrap();
    }
}
