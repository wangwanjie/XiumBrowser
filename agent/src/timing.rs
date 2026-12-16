// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

//! 打开、关闭浏览器各阶段的耗时，debug 级别。
//!
//! 「打开/关闭太慢」这类反馈只有总耗时是不够的：要知道时间花在出口查询、
//! 拉取 bundle、克隆内核还是等进程退出上。每个阶段记一笔，结束时打成一行
//! debug 日志；默认的 info 级别看不到，需要时用
//! `RUST_LOG=xiumbrowser_agent=debug` 打开。

use std::time::Instant;

/// 一次操作（打开或关闭）的阶段计时器。
pub struct Stages {
    what: &'static str,
    profile: String,
    started: Instant,
    last: Instant,
    marks: Vec<(&'static str, u128)>,
}

impl Stages {
    pub fn new(what: &'static str, profile: &str) -> Self {
        let now = Instant::now();
        Self {
            what,
            profile: profile.to_string(),
            started: now,
            last: now,
            marks: Vec::new(),
        }
    }

    /// 记下从上一个阶段结束到现在的耗时，归到 `stage` 名下。
    pub fn mark(&mut self, stage: &'static str) {
        let now = Instant::now();
        self.marks.push((stage, now.duration_since(self.last).as_millis()));
        self.last = now;
    }

    /// 从开始到现在的总耗时（毫秒）。
    pub fn total_ms(&self) -> u128 {
        self.started.elapsed().as_millis()
    }

    /// 打出一行汇总：`a=12ms b=3ms ...`，外加总耗时。
    pub fn finish(self) {
        if !tracing::enabled!(tracing::Level::DEBUG) {
            return;
        }
        let stages = self
            .marks
            .iter()
            .map(|(name, ms)| format!("{name}={ms}ms"))
            .collect::<Vec<_>>()
            .join(" ");
        tracing::debug!(
            profile = %self.profile,
            total_ms = self.total_ms() as u64,
            stages = %stages,
            "{} stage timings",
            self.what
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marks_add_up_to_no_more_than_the_total() {
        let mut s = Stages::new("launch", "p");
        s.mark("a");
        std::thread::sleep(std::time::Duration::from_millis(5));
        s.mark("b");
        let sum: u128 = s.marks.iter().map(|(_, ms)| *ms).sum();
        assert!(sum <= s.total_ms());
        assert_eq!(s.marks.iter().map(|(n, _)| *n).collect::<Vec<_>>(), vec!["a", "b"]);
        assert!(s.marks[1].1 >= 5);
    }
}
