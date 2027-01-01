// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

//! 启动时的出口提醒：出口没查到、用了旧数据、与上次不同、与固定时区冲突。
//!
//! 出口查询失败时浏览器照样打开，时区和语言却悄悄变成了 UTC / en-US 或上一次的值，
//! 只有日志知道。这里把同一组事实判成一份清单，随启动结果返回；什么都不知道、
//! 又要跟随出口的代理环境则先拒绝，等人确认。
//!
//! 纯函数，不访问网络也不访问数据库，规则因此可以逐条测试。提醒里没有 IP。

use serde_json::{json, Value};

/// 这次启动对出口的全部了解。
#[derive(Default)]
pub struct Facts<'a> {
    pub has_proxy: bool,
    /// 出口查询这次有没有答案。
    pub answered: bool,
    /// 实际采用的值：这次的答案，或失败时的缓存。
    pub country: Option<&'a str>,
    pub timezone: Option<&'a str>,
    /// 检测服务自己的时区，与数据库不一致时才有；操作者可能正是照它固定的。
    pub checker_timezone: Option<&'a str>,
    /// 环境固定的时区；None 表示跟随出口。
    pub pinned_timezone: Option<&'a str>,
    pub follows_languages: bool,
    /// 这个环境上一次启动时的出口。
    pub previous: Option<(Option<&'a str>, Option<&'a str>)>,
}

/// 什么都不知道却要跟随出口：打开就是 UTC 加 en-US，任何网站都能看出矛盾。
///
/// 只拦代理环境。直连环境的出口就是这台机器，不能因为一个查询服务停了就打不开。
/// 查询有答案、只是缺字段（自定义检测服务只返回 IP）时也不拦，只提醒。
pub fn must_confirm(f: &Facts) -> bool {
    let nothing = f.country.is_none() && f.timezone.is_none();
    let invents_clock = f.pinned_timezone.is_none() && f.timezone.is_none();
    f.has_proxy && !f.answered && (invents_clock || (f.follows_languages && nothing))
}

pub fn warnings(f: &Facts) -> Vec<Value> {
    let mut out = Vec::new();
    let missing = (f.pinned_timezone.is_none() && f.timezone.is_none()) || (f.follows_languages && f.country.is_none());
    if missing || (!f.answered && f.country.is_none() && f.timezone.is_none()) {
        out.push(json!({
            "code": "exit_unresolved",
            "message": "the exit's location is unknown, so whatever follows it opened with UTC / en-US",
        }));
    } else if !f.answered {
        out.push(json!({
            "code": "exit_stale",
            "message": "the exit did not answer; the last known location was used",
            "country": f.country,
            "timezone": f.timezone,
        }));
    }
    // 下面两条要和真实出口比较，只有这次的答案才算数。
    if !f.answered {
        return out;
    }
    if let Some((country, timezone)) = f.previous {
        let moved = matches!((country, f.country), (Some(a), Some(b)) if !a.eq_ignore_ascii_case(b));
        let shifted = matches!((timezone, f.timezone), (Some(a), Some(b)) if !crate::geoip::same_clock(a, b));
        if moved || shifted {
            out.push(json!({
                "code": "exit_changed",
                "message": "the exit is in a different place than at this profile's previous launch",
                "previous": { "country": country, "timezone": timezone },
                "current": { "country": f.country, "timezone": f.timezone },
            }));
        }
    }
    if let (Some(pinned), Some(exit)) = (f.pinned_timezone, f.timezone) {
        let agrees = crate::geoip::same_clock(pinned, exit)
            || f.checker_timezone.is_some_and(|c| crate::geoip::same_clock(pinned, c));
        if !agrees {
            out.push(json!({
                "code": "timezone_mismatch",
                "message": "the profile's pinned timezone disagrees with the exit's",
                "pinned": pinned,
                "exit": exit,
            }));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn codes(f: &Facts) -> Vec<String> {
        warnings(f).iter().map(|w| w["code"].as_str().unwrap().to_string()).collect()
    }

    fn answered<'a>() -> Facts<'a> {
        Facts {
            has_proxy: true,
            answered: true,
            country: Some("US"),
            timezone: Some("America/New_York"),
            follows_languages: true,
            ..Default::default()
        }
    }

    #[test]
    fn an_exit_that_answered_and_did_not_move_says_nothing() {
        // 底特律与纽约同钟，不算变化。
        let f = Facts { previous: Some((Some("us"), Some("America/Detroit"))), ..answered() };
        assert!(codes(&f).is_empty());
        assert!(!must_confirm(&f));
    }

    #[test]
    fn nothing_known_through_a_proxy_needs_a_yes_and_directly_only_warns() {
        let f = Facts { has_proxy: true, follows_languages: true, ..Default::default() };
        assert!(must_confirm(&f));
        let direct = Facts { follows_languages: true, ..Default::default() };
        assert!(!must_confirm(&direct));
        assert_eq!(codes(&direct), ["exit_unresolved"]);
        // 时区和语言都固定了：没有什么要跟随出口，不拦，仍说明没查到。
        let pinned = Facts { has_proxy: true, pinned_timezone: Some("Europe/Berlin"), ..Default::default() };
        assert!(!must_confirm(&pinned));
        assert_eq!(codes(&pinned), ["exit_unresolved"]);
    }

    #[test]
    fn a_remembered_exit_is_used_and_said_to_be_old() {
        let f = Facts { answered: false, previous: Some((Some("DE"), None)), ..answered() };
        assert!(!must_confirm(&f));
        assert_eq!(codes(&f), ["exit_stale"], "nothing is compared against a guess");
    }

    #[test]
    fn a_checker_without_a_location_warns_and_does_not_block() {
        let f = Facts { has_proxy: true, answered: true, follows_languages: true, ..Default::default() };
        assert!(!must_confirm(&f));
        assert_eq!(codes(&f), ["exit_unresolved"]);
    }

    #[test]
    fn a_moved_exit_is_named_by_country_or_clock() {
        let country = Facts { previous: Some((Some("CA"), Some("America/Toronto"))), ..answered() };
        assert_eq!(codes(&country), ["exit_changed"]);
        let clock = Facts { previous: Some((Some("US"), Some("America/Denver"))), ..answered() };
        assert_eq!(codes(&clock), ["exit_changed"]);
        assert!(!warnings(&clock)[0].to_string().contains("ip"), "no address in a warning");
    }

    #[test]
    fn a_pinned_clock_is_compared_with_the_exit_by_the_hour_it_shows() {
        let off = Facts { pinned_timezone: Some("America/Denver"), ..answered() };
        assert_eq!(codes(&off), ["timezone_mismatch"]);
        let alias = Facts { timezone: Some("Asia/Kolkata"), pinned_timezone: Some("Asia/Calcutta"), ..answered() };
        assert!(codes(&alias).is_empty());
        // 照检测服务的时区固定：那是操作者看着两个答案选的。
        let chosen = Facts { checker_timezone: Some("America/Denver"), ..off };
        assert!(codes(&chosen).is_empty());
    }
}
