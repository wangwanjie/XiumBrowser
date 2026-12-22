// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

//! 上次会话里还开着哪些标签：Chromium 会话文件（SNSS）的只读解析。
//!
//! 环境设置的启动网址每次启动都会传给浏览器，而浏览器同时会恢复上次的会话，
//! 上次关闭前还开着的启动页就会再开一份，每启动一次多一组重复标签。启动前读一遍
//! 浏览器马上要恢复的那份会话文件，已经开着的启动网址就不再传。
//!
//! 解析规则照搬 Chromium 159 的 `components/sessions/core`：
//! - 文件：`Default/Sessions/Session_<时间戳>`，按时间戳从新到旧取第一个带初始状态
//!   标记（命令 255）的文件（`CommandStorageBackend::FindLastSessionFile`）。
//!   加密会话由启动参数关掉（launcher.rs `DISABLED_FEATURES`），浏览器只读这份明文。
//! - 文件头：`SNSS` 签名 + 版本 3；之后逐条 `u16 长度 + u8 命令号 + 负载`，长度含命令号。
//! - 标签与窗口按 `CreateTabsAndWindows`、`AddTabsToWindows`、
//!   `SortTabsBasedOnVisualOrderAndClear` 的规则还原：关掉的标签和窗口去掉，没有导航
//!   记录的标签去掉，没有设过窗口类型的窗口（`is_constrained`）整窗去掉。
//!
//! 读不出来（没有文件、版本不认识、格式坏了）一律返回 `None`，调用方照旧全部打开：
//! 宁可多开一个标签，也不能让设置的网址不打开。

use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// 文件签名 "SNSS"（小端写入的 0x53534E53）。
const SIGNATURE: i32 = 0x5353_4E53;
/// 明文、带初始状态标记的版本。
const VERSION_WITH_MARKER: i32 = 3;
/// 初始状态标记命令。
const MARKER: u8 = 255;

// 用到的命令号（session_service_commands.cc）。
const SET_TAB_WINDOW: u8 = 0;
const TAB_PRUNED_FROM_BACK: u8 = 5;
const UPDATE_TAB_NAVIGATION: u8 = 6;
const SET_SELECTED_NAVIGATION_INDEX: u8 = 7;
const SET_WINDOW_TYPE: u8 = 9;
const TAB_PRUNED_FROM_FRONT: u8 = 11;
const TAB_CLOSED: u8 = 16;
const WINDOW_CLOSED: u8 = 17;
const TAB_PRUNED: u8 = 24;

/// 恢复后一个标签的地址：当前页与标签最初打开的页，各含跳转后的地址和最初请求的地址。
/// 启动页常被跳转（gmail.com → mail.google.com），最初请求的地址才对得上设置里的网址。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RestoredTab {
    pub urls: Vec<String>,
}

/// 一条导航记录里用得到的部分。
#[derive(Debug, Clone)]
struct Navigation {
    index: i32,
    virtual_url: String,
    original_request_url: String,
}

#[derive(Debug, Default)]
struct Tab {
    window_id: i32,
    /// 按 `index` 升序，与 Chromium 的 `navigations` 一致。
    navigations: Vec<Navigation>,
    current_navigation_index: i32,
}

/// 窗口只关心一件事：有没有设过窗口类型。没设过的（`is_constrained` 为真）恢复时整窗丢弃。
#[derive(Debug)]
struct Window {
    constrained: bool,
}

impl Default for Window {
    fn default() -> Self {
        Window { constrained: true }
    }
}

/// 浏览器这次启动会不会恢复上次会话：看「启动时」设置（`session.restore_on_startup`）。
/// 没设过时默认是「继续上次」（launcher.rs `CONTINUE_SESSION`）；1 是继续上次，
/// 6 是继续上次并打开特定网页；4（特定网页）和 5（新标签页）不恢复。
/// 这是受保护的偏好，值可能写在 `Secure Preferences` 里，两个文件都看。
pub fn restores_last_session(user_data_dir: &Path) -> bool {
    for name in ["Secure Preferences", "Preferences"] {
        let path = user_data_dir.join("Default").join(name);
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(prefs) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        if let Some(value) = prefs.pointer("/session/restore_on_startup").and_then(|v| v.as_i64()) {
            return matches!(value, 1 | 6);
        }
    }
    true
}

/// 上次会话恢复后会开着的标签；读不出来时为 `None`。
pub fn restored_tabs(user_data_dir: &Path) -> Option<Vec<RestoredTab>> {
    let file = last_session_file(&user_data_dir.join("Default").join("Sessions"))?;
    let bytes = std::fs::read(file).ok()?;
    let commands = read_commands(&bytes)?;
    Some(replay(&commands))
}

/// 设置的启动网址里，恢复的标签还没有开着的那些，按原顺序。
///
/// 一个恢复的标签只抵掉一条网址：同一个网址设了两次、上次只开着一个，就再开一个。
/// 先按完全相同配对，再按「同站点、路径在其下」配对，免得宽松规则抢走了精确匹配的标签。
pub fn still_to_open(configured: &[String], restored: &[RestoredTab]) -> Vec<String> {
    let mut used = vec![false; restored.len()];
    let mut covered = vec![false; configured.len()];
    for strict in [true, false] {
        for (i, wanted) in configured.iter().enumerate() {
            if covered[i] {
                continue;
            }
            let Some(want) = Address::parse(wanted) else {
                continue;
            };
            let hit = restored.iter().enumerate().position(|(j, tab)| {
                !used[j]
                    && tab.urls.iter().filter_map(|u| Address::parse(u)).any(|have| {
                        if strict {
                            want.same_as(&have)
                        } else {
                            want.covers(&have)
                        }
                    })
            });
            if let Some(j) = hit {
                used[j] = true;
                covered[i] = true;
            }
        }
    }
    configured
        .iter()
        .zip(covered)
        .filter(|(_, done)| !done)
        .map(|(url, _)| url.clone())
        .collect()
}

/// 按时间戳从新到旧，第一个带初始状态标记的会话文件。
fn last_session_file(dir: &Path) -> Option<PathBuf> {
    let mut files: Vec<(i64, PathBuf)> = std::fs::read_dir(dir)
        .ok()?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter_map(|path| {
            let name = path.file_name()?.to_str()?.to_string();
            let stamp = name.strip_prefix("Session_")?.parse::<i64>().ok()?;
            path.is_file().then_some((stamp, path))
        })
        .collect();
    files.sort_by(|a, b| b.0.cmp(&a.0));
    files.into_iter().map(|(_, path)| path).find(|path| {
        std::fs::read(path)
            .ok()
            .and_then(|bytes| read_commands_raw(&bytes))
            .is_some_and(|(_, marked)| marked)
    })
}

/// 一条命令：命令号与负载。
type Command = (u8, Vec<u8>);

/// 读出全部命令（去掉标记命令）。没有标记或文件头不对时为 `None`。
fn read_commands(bytes: &[u8]) -> Option<Vec<Command>> {
    let (commands, marked) = read_commands_raw(bytes)?;
    marked.then_some(commands)
}

/// 读出全部命令，并说明是否见到过标记。半截的最后一条（浏览器被强杀时常见）与
/// Chromium 一样丢弃，前面读到的照用。
fn read_commands_raw(bytes: &[u8]) -> Option<(Vec<Command>, bool)> {
    if bytes.len() < 8 {
        return None;
    }
    let signature = i32::from_le_bytes(bytes[0..4].try_into().ok()?);
    let version = i32::from_le_bytes(bytes[4..8].try_into().ok()?);
    if signature != SIGNATURE || version != VERSION_WITH_MARKER {
        return None;
    }
    let mut at = 8;
    let mut commands = Vec::new();
    let mut marked = false;
    while at + 2 <= bytes.len() {
        let size = u16::from_le_bytes([bytes[at], bytes[at + 1]]) as usize;
        at += 2;
        if size == 0 || at + size > bytes.len() {
            break;
        }
        let id = bytes[at];
        let payload = bytes[at + 1..at + size].to_vec();
        at += size;
        if id == MARKER {
            marked = true;
        } else {
            commands.push((id, payload));
        }
    }
    Some((commands, marked))
}

/// 小端 i32，按偏移读。
fn int_at(payload: &[u8], offset: usize) -> Option<i32> {
    payload.get(offset..offset + 4).map(|b| i32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

/// Chromium `Pickle` 的读取：4 字节头（负载长度），之后每个字段按 4 字节对齐。
struct Pickle<'a> {
    data: &'a [u8],
    at: usize,
}

impl<'a> Pickle<'a> {
    fn new(data: &'a [u8]) -> Option<Self> {
        let size = int_at(data, 0)? as usize;
        let end = 4usize.checked_add(size)?.min(data.len());
        Some(Pickle { data: &data[..end], at: 4 })
    }

    fn int(&mut self) -> Option<i32> {
        let v = int_at(self.data, self.at)?;
        self.at += 4;
        Some(v)
    }

    fn bytes(&mut self, len: usize) -> Option<&'a [u8]> {
        let slice = self.data.get(self.at..self.at.checked_add(len)?)?;
        self.at += len.div_ceil(4) * 4;
        Some(slice)
    }

    fn string(&mut self) -> Option<String> {
        let len = usize::try_from(self.int()?).ok()?;
        Some(String::from_utf8_lossy(self.bytes(len)?).into_owned())
    }

    fn skip_string16(&mut self) -> Option<()> {
        let len = usize::try_from(self.int()?).ok()?;
        self.bytes(len.checked_mul(2)?).map(|_| ())
    }
}

/// `UpdateTabNavigation` 的负载：标签号与导航记录（`SerializedNavigationEntry::ReadFromPickle`）。
fn read_navigation(payload: &[u8]) -> Option<(i32, Navigation)> {
    let mut p = Pickle::new(payload)?;
    let tab = p.int()?;
    let index = p.int()?;
    let virtual_url = p.string()?;
    p.skip_string16()?; // 标题
    p.string()?; // 页面状态
    p.int()?; // 跳转类型
    // 后面的字段在旧文件里可能没有，读不到就当空。
    let original_request_url = (|| {
        p.int()?; // type_mask
        p.string()?; // referrer
        p.int()?; // referrer policy
        p.string()
    })()
    .unwrap_or_default();
    Some((tab, Navigation { index, virtual_url, original_request_url }))
}

/// 第一个 `index >= wanted` 的导航在 `navigations` 里的位置（`FindClosestNavigationWithIndex`）。
fn closest(navigations: &[Navigation], wanted: i32) -> usize {
    navigations.iter().position(|n| n.index >= wanted).unwrap_or(navigations.len())
}

/// 从 `index` 起删掉 `count` 条导航，并调整当前位置与后面的编号（`ProcessTabNavigationPathPrunedCommand`）。
fn prune(tab: &mut Tab, index: i32, count: i32) {
    if tab.current_navigation_index >= index && tab.current_navigation_index < index + count {
        tab.current_navigation_index = index - 1;
    } else if tab.current_navigation_index >= index + count {
        tab.current_navigation_index -= count;
    }
    let from = closest(&tab.navigations, index);
    let to = closest(&tab.navigations, index + count).max(from);
    tab.navigations.drain(from..to);
    for entry in tab.navigations.iter_mut().filter(|e| e.index >= index) {
        entry.index -= count;
    }
}

/// 按 Chromium 的规则重放命令，得到恢复后会开着的标签。
fn replay(commands: &[Command]) -> Vec<RestoredTab> {
    let mut tabs: HashMap<i32, Tab> = HashMap::new();
    let mut windows: HashMap<i32, Window> = HashMap::new();
    for (id, payload) in commands {
        match *id {
            SET_TAB_WINDOW => {
                if let (Some(window), Some(tab)) = (int_at(payload, 0), int_at(payload, 4)) {
                    tabs.entry(tab).or_default().window_id = window;
                }
            }
            SET_WINDOW_TYPE => {
                if let Some(window) = int_at(payload, 0) {
                    windows.entry(window).or_default().constrained = false;
                }
            }
            TAB_CLOSED => {
                if let Some(tab) = int_at(payload, 0) {
                    tabs.remove(&tab);
                }
            }
            WINDOW_CLOSED => {
                if let Some(window) = int_at(payload, 0) {
                    windows.remove(&window);
                }
            }
            TAB_PRUNED_FROM_BACK => {
                if let (Some(tab), Some(index)) = (int_at(payload, 0), int_at(payload, 4)) {
                    let tab = tabs.entry(tab).or_default();
                    let from = closest(&tab.navigations, index);
                    tab.navigations.truncate(from);
                }
            }
            TAB_PRUNED_FROM_FRONT => {
                if let (Some(tab), Some(count)) = (int_at(payload, 0), int_at(payload, 4)) {
                    if count > 0 {
                        prune(tabs.entry(tab).or_default(), 0, count);
                    }
                }
            }
            TAB_PRUNED => {
                if let (Some(tab), Some(index), Some(count)) = (int_at(payload, 0), int_at(payload, 4), int_at(payload, 8)) {
                    if index >= 0 && count > 0 {
                        prune(tabs.entry(tab).or_default(), index, count);
                    }
                }
            }
            UPDATE_TAB_NAVIGATION => {
                if let Some((tab, navigation)) = read_navigation(payload) {
                    let tab = tabs.entry(tab).or_default();
                    let at = closest(&tab.navigations, navigation.index);
                    if tab.navigations.get(at).is_some_and(|n| n.index == navigation.index) {
                        tab.navigations[at] = navigation;
                    } else {
                        tab.navigations.insert(at, navigation);
                    }
                }
            }
            SET_SELECTED_NAVIGATION_INDEX => {
                if let (Some(tab), Some(index)) = (int_at(payload, 0), int_at(payload, 4)) {
                    tabs.entry(tab).or_default().current_navigation_index = index;
                }
            }
            _ => {}
        }
    }

    let mut out: Vec<(i32, RestoredTab)> = Vec::new();
    for (tab_id, tab) in tabs {
        if tab.window_id == 0 || tab.navigations.is_empty() {
            continue;
        }
        // 窗口已关或没设过类型：恢复时整窗丢弃（被关掉的窗口重新建出来也是 constrained）。
        match windows.get(&tab.window_id) {
            Some(window) if !window.constrained => {}
            _ => continue,
        }
        let current = closest(&tab.navigations, tab.current_navigation_index).min(tab.navigations.len() - 1);
        let mut urls = Vec::new();
        for n in [&tab.navigations[current], &tab.navigations[0]] {
            for url in [&n.virtual_url, &n.original_request_url] {
                if !url.is_empty() && !urls.contains(url) {
                    urls.push(url.clone());
                }
            }
        }
        out.push((tab_id, RestoredTab { urls }));
    }
    // 按标签号排序，结果稳定，便于测试和日志。
    out.sort_by_key(|(id, _)| *id);
    out.into_iter().map(|(_, tab)| tab).collect()
}

/// 比较用的网址：协议只分 http(s) 与其他，主机小写并去掉 `www.`，去掉默认端口与片段。
#[derive(Debug, PartialEq)]
struct Address {
    web: bool,
    scheme: String,
    host: String,
    path: String,
    query: Option<String>,
}

impl Address {
    fn parse(raw: &str) -> Option<Address> {
        let raw = raw.trim();
        let (scheme, rest) = raw.split_once("://")?;
        let scheme = scheme.to_ascii_lowercase();
        let rest = rest.split('#').next().unwrap_or_default();
        let split = rest.find(['/', '?']).unwrap_or(rest.len());
        let (authority, tail) = rest.split_at(split);
        let authority = authority.rsplit('@').next().unwrap_or_default().to_ascii_lowercase();
        let web = scheme == "http" || scheme == "https";
        let host = match authority.rsplit_once(':') {
            Some((host, "80" | "443")) if web => host.to_string(),
            _ => authority.clone(),
        };
        let host = host.strip_prefix("www.").unwrap_or(&host).to_string();
        if host.is_empty() {
            return None;
        }
        let (path, query) = match tail.split_once('?') {
            Some((path, query)) => (path, Some(query.to_string()).filter(|q| !q.is_empty())),
            None => (tail, None),
        };
        let path = path.trim_end_matches('/');
        Some(Address { web, scheme, host, path: path.to_string(), query })
    }

    /// 协议相同（http 与 https 视作相同，站点常把前者跳到后者）。
    fn same_scheme(&self, other: &Address) -> bool {
        (self.web && other.web) || self.scheme == other.scheme
    }

    fn same_as(&self, other: &Address) -> bool {
        self.same_scheme(other) && self.host == other.host && self.path == other.path && self.query == other.query
    }

    /// 设置的网址（self）是否覆盖了已开的这一页：同一站点，页面路径在设置的路径之下；
    /// 设置里带查询参数时参数也要相同。设置的是站点首页时，该站点任意页面都算已开。
    fn covers(&self, other: &Address) -> bool {
        if !self.same_scheme(other) || self.host != other.host {
            return false;
        }
        if self.query.is_some() && self.query != other.query {
            return false;
        }
        other.path == self.path || other.path.starts_with(&format!("{}/", self.path))
    }
}

/// 测试用：一个窗口、每个网址一个标签、带标记的会话文件。
#[cfg(test)]
pub fn sample_session(urls: &[&str]) -> Vec<u8> {
    tests::sample(urls)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 一条命令的字节：长度（含命令号）+ 命令号 + 负载。
    fn command(id: u8, payload: &[u8]) -> Vec<u8> {
        let mut out = ((payload.len() + 1) as u16).to_le_bytes().to_vec();
        out.push(id);
        out.extend_from_slice(payload);
        out
    }

    fn ints(values: &[i32]) -> Vec<u8> {
        values.iter().flat_map(|v| v.to_le_bytes()).collect()
    }

    /// 与 Chromium 写法一致的 Pickle：4 字节头 + 4 字节对齐的字段。
    struct Writer(Vec<u8>);

    impl Writer {
        fn int(mut self, v: i32) -> Self {
            self.0.extend_from_slice(&v.to_le_bytes());
            self
        }
        fn string(mut self, s: &str) -> Self {
            self.0.extend_from_slice(&(s.len() as i32).to_le_bytes());
            self.0.extend_from_slice(s.as_bytes());
            while self.0.len() & 3 != 0 {
                self.0.push(0);
            }
            self
        }
        fn string16(mut self, s: &str) -> Self {
            let units: Vec<u16> = s.encode_utf16().collect();
            self.0.extend_from_slice(&(units.len() as i32).to_le_bytes());
            for u in units {
                self.0.extend_from_slice(&u.to_le_bytes());
            }
            while self.0.len() & 3 != 0 {
                self.0.push(0);
            }
            self
        }
        fn done(self) -> Vec<u8> {
            let mut out = (self.0.len() as u32).to_le_bytes().to_vec();
            out.extend(self.0);
            out
        }
    }

    fn navigation(tab: i32, index: i32, url: &str, original: &str) -> Vec<u8> {
        command(
            UPDATE_TAB_NAVIGATION,
            &Writer(Vec::new())
                .int(tab)
                .int(index)
                .string(url)
                .string16("标题")
                .string("state")
                .int(0)
                .int(0)
                .string("")
                .int(0)
                .string(original)
                .done(),
        )
    }

    fn file(commands: &[Vec<u8>]) -> Vec<u8> {
        let mut out = ints(&[SIGNATURE, VERSION_WITH_MARKER]);
        for c in commands {
            out.extend_from_slice(c);
        }
        out
    }

    fn window(id: i32) -> Vec<u8> {
        command(SET_WINDOW_TYPE, &ints(&[id, 0]))
    }

    fn tab_in(window: i32, tab: i32) -> Vec<u8> {
        command(SET_TAB_WINDOW, &ints(&[window, tab]))
    }

    pub(super) fn sample(urls: &[&str]) -> Vec<u8> {
        let mut commands = vec![window(1)];
        for (i, url) in urls.iter().enumerate() {
            let tab = 10 + i as i32;
            commands.push(tab_in(1, tab));
            commands.push(navigation(tab, 0, url, ""));
        }
        commands.push(command(MARKER, &[]));
        file(&commands)
    }

    fn tabs_of(bytes: &[u8]) -> Vec<RestoredTab> {
        replay(&read_commands(bytes).expect("a readable file"))
    }

    #[test]
    fn open_tabs_come_back_and_closed_ones_do_not() {
        let bytes = file(&[
            window(1),
            tab_in(1, 10),
            navigation(10, 0, "https://mail.google.com/mail/u/0/#inbox", "https://gmail.com/"),
            tab_in(1, 11),
            navigation(11, 0, "https://ipqc.cc/claude", ""),
            tab_in(1, 12),
            navigation(12, 0, "https://example.test/", ""),
            command(TAB_CLOSED, &[ints(&[12]), vec![0; 12]].concat()),
            command(MARKER, &[]),
            tab_in(1, 13),
            navigation(13, 0, "https://late.test/", ""),
        ]);
        let tabs = tabs_of(&bytes);
        assert_eq!(tabs.len(), 3, "{tabs:?}");
        assert_eq!(tabs[0].urls, ["https://mail.google.com/mail/u/0/#inbox", "https://gmail.com/"]);
        assert_eq!(tabs[1].urls, ["https://ipqc.cc/claude"]);
        assert_eq!(tabs[2].urls, ["https://late.test/"]);
    }

    #[test]
    fn a_closed_window_and_an_untyped_window_take_their_tabs_with_them() {
        let bytes = file(&[
            window(1),
            tab_in(1, 10),
            navigation(10, 0, "https://kept.test/", ""),
            window(2),
            tab_in(2, 20),
            navigation(20, 0, "https://closed-window.test/", ""),
            command(WINDOW_CLOSED, &[ints(&[2]), vec![0; 12]].concat()),
            tab_in(3, 30),
            navigation(30, 0, "https://popup.test/", ""),
            command(MARKER, &[]),
        ]);
        let tabs = tabs_of(&bytes);
        assert_eq!(tabs.len(), 1, "{tabs:?}");
        assert_eq!(tabs[0].urls, ["https://kept.test/"]);
    }

    #[test]
    fn the_current_page_and_the_first_page_of_a_tab_both_count() {
        let bytes = file(&[
            window(1),
            tab_in(1, 10),
            navigation(10, 0, "https://outlook.live.com/mail/0/", "https://outlook.live.com/"),
            navigation(10, 1, "https://outlook.live.com/mail/0/inbox/id/abc", ""),
            navigation(10, 2, "https://other.test/", ""),
            command(SET_SELECTED_NAVIGATION_INDEX, &ints(&[10, 1])),
            command(MARKER, &[]),
        ]);
        let tabs = tabs_of(&bytes);
        assert_eq!(
            tabs[0].urls,
            ["https://outlook.live.com/mail/0/inbox/id/abc", "https://outlook.live.com/mail/0/", "https://outlook.live.com/"]
        );
    }

    #[test]
    fn pruned_history_moves_the_current_page_like_chromium_does() {
        let bytes = file(&[
            window(1),
            tab_in(1, 10),
            navigation(10, 0, "https://a.test/", ""),
            navigation(10, 1, "https://b.test/", ""),
            navigation(10, 2, "https://c.test/", ""),
            command(SET_SELECTED_NAVIGATION_INDEX, &ints(&[10, 2])),
            command(TAB_PRUNED, &ints(&[10, 0, 2])),
            command(MARKER, &[]),
        ]);
        let tabs = tabs_of(&bytes);
        assert_eq!(tabs[0].urls, ["https://c.test/"]);
    }

    #[test]
    fn a_file_without_the_marker_or_with_a_foreign_header_is_not_read() {
        let unmarked = file(&[window(1), tab_in(1, 10), navigation(10, 0, "https://a.test/", "")]);
        assert!(read_commands(&unmarked).is_none());
        let mut foreign = file(&[command(MARKER, &[])]);
        foreign[4] = 5; // 加密版本
        assert!(read_commands(&foreign).is_none());
        assert!(read_commands(b"SNSS").is_none());
    }

    #[test]
    fn a_half_written_last_command_is_dropped_and_the_rest_is_used() {
        let mut bytes = file(&[window(1), tab_in(1, 10), navigation(10, 0, "https://a.test/", ""), command(MARKER, &[])]);
        let tail = navigation(10, 1, "https://b.test/", "");
        bytes.extend_from_slice(&tail[..tail.len() / 2]);
        let tabs = tabs_of(&bytes);
        assert_eq!(tabs[0].urls, ["https://a.test/"]);
    }

    #[test]
    fn only_the_start_pages_not_already_open_are_opened() {
        let restored = vec![
            RestoredTab { urls: vec!["https://mail.google.com/mail/u/0/".into(), "https://gmail.com/".into()] },
            RestoredTab { urls: vec!["https://outlook.live.com/mail/0/inbox".into()] },
            RestoredTab { urls: vec!["https://ipqc.cc/claude".into()] },
        ];
        let configured: Vec<String> = [
            "https://gmail.com/",
            "https://outlook.live.com/",
            "https://account.microsoft.com/",
            "https://ipqc.cc/claude",
        ]
        .map(String::from)
        .to_vec();
        assert_eq!(still_to_open(&configured, &restored), ["https://account.microsoft.com/"]);
        // 什么都没恢复：全部打开。
        assert_eq!(still_to_open(&configured, &[]), configured);
    }

    #[test]
    fn one_open_tab_answers_for_one_start_page() {
        let restored = vec![RestoredTab { urls: vec!["https://shop.example/".into()] }];
        let twice = vec!["https://shop.example/".to_string(), "https://shop.example/".to_string()];
        assert_eq!(still_to_open(&twice, &restored), ["https://shop.example/"]);
        // 精确匹配优先：宽松规则不抢走精确匹配需要的那个标签。
        let restored = vec![
            RestoredTab { urls: vec!["https://site.test/deep/page".into()] },
            RestoredTab { urls: vec!["https://site.test/deep".into()] },
        ];
        let configured = vec!["https://site.test/".to_string(), "https://site.test/deep".to_string()];
        assert!(still_to_open(&configured, &restored).is_empty());
    }

    #[test]
    fn addresses_compare_the_way_a_person_would() {
        let a = |s: &str| Address::parse(s).unwrap();
        assert!(a("https://www.Example.test:443/").same_as(&a("http://example.test")));
        assert!(a("https://ipqc.cc/claude").covers(&a("https://ipqc.cc/claude/result?x=1#top")));
        assert!(!a("https://ipqc.cc/claude").covers(&a("https://ipqc.cc/claudette")));
        assert!(!a("https://ipqc.cc/claude").covers(&a("https://ipqc.cc/")));
        assert!(!a("https://a.test/?q=1").covers(&a("https://a.test/?q=2")));
        assert!(!a("https://a.test/").covers(&a("https://b.test/")));
        assert!(Address::parse("about:blank").is_none());
    }

    #[test]
    fn the_startup_setting_decides_whether_anything_is_restored() {
        let root = crate::tmp::TempDir::new("session-pref");
        let dir = root.to_path_buf();
        std::fs::create_dir_all(dir.join("Default")).unwrap();
        // 没设过：默认继续上次。
        assert!(restores_last_session(&dir));
        std::fs::write(dir.join("Default").join("Preferences"), r#"{"session":{"restore_on_startup":5}}"#).unwrap();
        assert!(!restores_last_session(&dir));
        std::fs::write(dir.join("Default").join("Secure Preferences"), r#"{"session":{"restore_on_startup":1}}"#).unwrap();
        assert!(restores_last_session(&dir), "the protected copy is the one Chromium reads");
    }

    #[test]
    fn the_newest_marked_session_file_is_the_one_read() {
        let root = crate::tmp::TempDir::new("session-file");
        let sessions = root.join("Default").join("Sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        let marked = file(&[window(1), tab_in(1, 10), navigation(10, 0, "https://older.test/", ""), command(MARKER, &[])]);
        let unmarked = file(&[window(1), tab_in(1, 10), navigation(10, 0, "https://newest.test/", "")]);
        std::fs::write(sessions.join("Session_100"), &marked).unwrap();
        std::fs::write(sessions.join("Session_200"), &unmarked).unwrap();
        std::fs::write(sessions.join("Tabs_300"), &marked).unwrap();
        let tabs = restored_tabs(&root).unwrap();
        assert_eq!(tabs[0].urls, ["https://older.test/"]);
        assert!(restored_tabs(&root.join("nowhere")).is_none());
    }
}
