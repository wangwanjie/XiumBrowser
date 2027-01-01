// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

//! 目录现在归谁：有没有一个不在 `Agent::running` 里的浏览器正开着它。
//!
//! agent 崩溃或被重启后，它启动的浏览器会继续跑，而新 agent 的运行表是空的。
//! 这时再启动同一个 profile，就是两个 Chromium 共用一个 user-data-dir；清理、
//! 彻底删除、导出也会动到正在使用的目录。这里在动手之前问一次系统。
//!
//! 只查不杀：那个窗口里可能有人正在工作，由人自己关闭。残留的锁（浏览器被强杀、
//! 断电、pid 已被别的程序复用）不算占用，不能挡住启动。

use std::path::Path;

/// 目录正被一个活着的浏览器占用。
///
/// macOS / Linux：Chromium 在目录里放一个 `SingletonLock` 符号链接，目标是
/// `主机名-pid`。pid 活着、且命令行里正是这个目录，才算占用。主机名不比较：
/// macOS 换网络就会换主机名，而命令行里的目录已经是更强的证据。
#[cfg(unix)]
pub fn is_open(dir: &Path) -> bool {
    let Ok(target) = std::fs::read_link(dir.join("SingletonLock")) else {
        return false;
    };
    let Some(pid) = pid_of(&target.to_string_lossy()) else {
        return false;
    };
    let Some(command) = command_line(pid) else {
        return false;
    };
    // XIUMBROWSER_HOME 可能经由符号链接（/tmp 即 /private/tmp），两种写法都认。
    let real = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
    let open = runs_from(&command, dir) || runs_from(&command, &real);
    if open {
        tracing::warn!(pid, dir = %dir.display(), "a browser this agent did not start still has the profile open");
    }
    open
}

/// Windows：Chromium 以独占写方式打开目录里的 `lockfile`，退出时系统自动删除。
/// 能以写方式打开（或文件不存在）说明没有人占用；共享冲突说明浏览器还活着。
#[cfg(windows)]
pub fn is_open(dir: &Path) -> bool {
    // ERROR_SHARING_VIOLATION
    const SHARING_VIOLATION: i32 = 32;
    match std::fs::OpenOptions::new().write(true).open(dir.join("lockfile")) {
        Ok(_) => false,
        Err(e) => e.raw_os_error() == Some(SHARING_VIOLATION),
    }
}

/// `主机名-pid` 里的 pid。主机名自己可能带连字符，取最后一段。
#[cfg_attr(not(unix), allow(dead_code))]
fn pid_of(target: &str) -> Option<u32> {
    target.rsplit_once('-').and_then(|(_, pid)| pid.parse().ok()).filter(|pid| *pid > 1)
}

/// 命令行里的 `--user-data-dir` 是否正是这个目录。
///
/// 后面必须是空白或结尾：目录 `…/p1` 不能认成 `…/p10`。
#[cfg_attr(not(unix), allow(dead_code))]
fn runs_from(command: &str, dir: &Path) -> bool {
    let switch = format!("--user-data-dir={}", dir.display());
    command
        .match_indices(&switch)
        .any(|(at, _)| command[at + switch.len()..].chars().next().is_none_or(char::is_whitespace))
}

/// 一个活着的进程的命令行；没有这个进程时为 None。
#[cfg(target_os = "linux")]
fn command_line(pid: u32) -> Option<String> {
    let raw = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    Some(String::from_utf8_lossy(&raw).replace('\0', " "))
}

/// macOS 没有 /proc；`ps` 是系统自带的，只在锁文件存在时才跑一次。
#[cfg(all(unix, not(target_os = "linux")))]
fn command_line(pid: u32) -> Option<String> {
    let out = std::process::Command::new("/bin/ps")
        .args(["-ww", "-o", "command=", "-p", &pid.to_string()])
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!text.is_empty()).then_some(text)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_pid_is_read_after_the_last_dash() {
        assert_eq!(pid_of("my-mac-mini.local-4711"), Some(4711));
        assert_eq!(pid_of("host-"), None);
        assert_eq!(pid_of("host"), None);
        assert_eq!(pid_of("host-0"), None);
    }

    #[test]
    fn a_directory_is_not_mistaken_for_one_that_starts_the_same() {
        let dir = Path::new("/data/profiles/p1");
        assert!(runs_from("/x/XiumBrowser --user-data-dir=/data/profiles/p1 --lang=de", dir));
        assert!(runs_from("/x/XiumBrowser --user-data-dir=/data/profiles/p1", dir));
        assert!(!runs_from("/x/XiumBrowser --user-data-dir=/data/profiles/p10", dir));
        assert!(!runs_from("vim /data/profiles/p1", dir));
    }

    #[test]
    fn only_a_live_browser_on_this_directory_counts() {
        let dir = crate::tmp::TempDir::new("owner");
        let lock = dir.join("SingletonLock");
        assert!(!is_open(&dir), "no lock at all");

        // 残留的锁：pid 已经没有了。
        std::os::unix::fs::symlink("host-999999", &lock).unwrap();
        assert!(!is_open(&dir), "a lock left by a dead browser");

        // pid 被别的程序复用：活着，但不是这个目录的浏览器。
        std::fs::remove_file(&lock).unwrap();
        std::os::unix::fs::symlink(format!("host-{}", std::process::id()), &lock).unwrap();
        assert!(!is_open(&dir), "a pid reused by something else");

        // 真正占用着的：命令行里就是这个目录。
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "sleep 30; true", "browser"])
            .arg(format!("--user-data-dir={}", dir.display()))
            .spawn()
            .unwrap();
        std::fs::remove_file(&lock).unwrap();
        std::os::unix::fs::symlink(format!("host-{}", child.id()), &lock).unwrap();
        // fork 之后 exec 之前，命令行还是测试程序自己的，等它换过来。
        let seen = (0..50).any(|_| {
            std::thread::sleep(std::time::Duration::from_millis(20));
            is_open(&dir)
        });
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(seen, "a live browser on this directory");
        assert!(!is_open(&dir), "and free again once it is gone");
    }
}
