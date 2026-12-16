// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

//! 原生菜单：macOS 菜单栏、状态栏（托盘）图标与 Dock 右键菜单，以及「关窗不退出」。
//!
//! 文案和列表都由前端推过来（`set_native_menu`）：界面语言、环境状态、
//! 「本机打开的环境」怎么判定，全都只在前端有一份。这里只负责把它们
//! 画成原生菜单，再把点击翻译成事件交回前端（`menu://navigate`、`menu://action`）。
//! 不需要界面的几件事在这里直接做：显示主窗口、打开日志、打开文档链接。
//!
//! 只在 macOS 上生效。Windows 上菜单栏会变成窗口里的一条菜单、关窗即退出也是
//! 那边的习惯，所以命令在 Windows 上什么都不做，前端照常调用即可。

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// 菜单里的一项：视图、环境等，`id` 是回传给前端的标识。
#[derive(Clone, Debug, Default, Deserialize)]
pub struct Entry {
    pub id: String,
    pub label: String,
}

/// 前端推来的完整菜单状态。每次整体替换，Rust 侧不做增量。
#[derive(Clone, Debug, Default, Deserialize)]
pub struct NativeMenu {
    /// 菜单文案，键见前端 `nativeMenu.ts` 的 `LABELS`。缺失的键显示键名本身，
    /// 便于一眼看出漏传。
    #[serde(default)]
    pub labels: HashMap<String, String>,
    /// 侧栏里可以跳转的视图，按侧栏顺序。
    #[serde(default)]
    pub views: Vec<Entry>,
    /// 本机正在打开的环境，`id` 为 profileKey。
    #[serde(default)]
    pub open: Vec<Entry>,
    /// 最近打开过、当前可以打开的环境。
    #[serde(default)]
    pub recent: Vec<Entry>,
    /// 状态行（代理程序、内核），显示为不可点的灰字。
    #[serde(default)]
    pub status: Vec<String>,
    /// 工作区可用（本机模式，或已登录且持有组织密钥）。为假时与环境相关的项置灰。
    #[serde(default)]
    pub ready: bool,
    /// CSV 与其他反检测浏览器导入是否可用（只导入到本机）。
    #[serde(default)]
    pub imports: bool,
}

/// 发给前端的动作。`key` 只在打开、关闭某个环境时有值。
#[derive(Clone, Serialize)]
struct Action<'a> {
    action: &'a str,
    key: Option<&'a str>,
}

/// 显示主窗口并置前。关窗只是隐藏，所以这里总能找到它。
pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    // 从托盘、Dock 菜单叫出窗口时应用可能不在前台：窗口显示了却压在别的应用下面。
    // 显式激活一次应用，与点 Dock 图标的效果一致。
    #[cfg(target_os = "macos")]
    {
        let _ = app.run_on_main_thread(macos::activate);
    }
}

/// 前端推送菜单状态。在 macOS 上重建菜单栏、托盘与 Dock 菜单；其他平台忽略。
#[tauri::command]
pub fn set_native_menu<R: Runtime>(app: AppHandle<R>, menu: NativeMenu) {
    #[cfg(target_os = "macos")]
    {
        // 菜单对象只能在主线程上创建和替换；同步命令虽然多半已在主线程，
        // 仍显式投递，免得以后改成 async 时悄悄出错。
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Err(e) = macos::apply(&handle, &menu) {
                eprintln!("native menu: {e}");
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, menu);
    }
}

/// 前端在托盘里打开环境失败时调用：错误显示在主窗口里，得让人看得到。
#[tauri::command]
pub fn show_main_window<R: Runtime>(app: AppHandle<R>) {
    show_main(&app);
}

/// 菜单点击的统一入口（菜单栏、托盘、Dock 共用一套 id）。
pub fn on_menu_event<R: Runtime>(app: &AppHandle<R>, id: &str) {
    if id == "win:show" {
        show_main(app);
        return;
    }
    if let Some(view) = id.strip_prefix("nav:") {
        show_main(app);
        let _ = app.emit("menu://navigate", view);
        return;
    }
    if let Some(action) = id.strip_prefix("act:") {
        // 关闭全部不需要界面；其余动作都要打开对话框或切换视图，先把窗口叫出来。
        if action != "closeAll" {
            show_main(app);
        }
        let _ = app.emit("menu://action", Action { action, key: None });
        return;
    }
    // 打开、关闭单个环境：不打扰当前在用的窗口，失败时前端自己把主窗口叫出来。
    if let Some(key) = id.strip_prefix("open:") {
        let _ = app.emit("menu://action", Action { action: "open", key: Some(key) });
        return;
    }
    if let Some(key) = id.strip_prefix("close:") {
        let _ = app.emit("menu://action", Action { action: "close", key: Some(key) });
        return;
    }
    match id {
        "help:docs" => {
            open_link("https://github.com/wangwanjie/XiumBrowser/tree/main/docs");
        }
        "help:issue" => {
            open_link("https://github.com/wangwanjie/XiumBrowser/issues/new");
        }
        "help:log" => {
            open_log();
        }
        _ => {}
    }
}

/// 用系统默认浏览器打开链接。链接都是上面写死的 https 地址。
fn open_link(url: &str) {
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(url).spawn();
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = url;
    }
}

/// 打开代理程序（agent）的日志：文件在就交给默认程序（控制台），
/// 还没有日志时打开所在目录，至少让人知道该去哪儿找。
fn open_log() {
    let file = xiumbrowser_platform::data_dir().join("logs").join("agent.log");
    #[cfg(target_os = "macos")]
    {
        let target = if file.exists() {
            file
        } else {
            file.parent().map(|p| p.to_path_buf()).unwrap_or(file)
        };
        let _ = std::process::Command::new("open").arg(target).spawn();
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = file;
    }
}

/// 与渲染目标无关的菜单结构：同一份「环境」分组既画进托盘（tauri 菜单），
/// 也画进 Dock 菜单（直接用 muda），免得两处各写一遍。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Clone, Debug)]
enum Node {
    Item {
        id: String,
        label: String,
        enabled: bool,
        accel: Option<&'static str>,
    },
    /// 不可点的灰字：分组标题、状态行、空列表提示。
    Info(String),
    Sep,
    Sub {
        label: String,
        enabled: bool,
        children: Vec<Node>,
    },
    /// 系统预置项（退出、拷贝、最小化…），带本地化文案。只在 tauri 菜单里出现。
    Predef(Predef, String),
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Clone, Copy, Debug)]
enum Predef {
    Services,
    Hide,
    HideOthers,
    ShowAll,
    Quit,
    Undo,
    Redo,
    Cut,
    Copy,
    Paste,
    SelectAll,
    CloseWindow,
    Minimize,
    Zoom,
    Fullscreen,
    BringAllToFront,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl NativeMenu {
    /// 取文案；没传的键原样显示，方便发现遗漏。
    fn l(&self, key: &str) -> String {
        self.labels.get(key).cloned().unwrap_or_else(|| key.to_string())
    }

    fn item(&self, id: &str, key: &str, enabled: bool, accel: Option<&'static str>) -> Node {
        Node::Item {
            id: id.to_string(),
            label: self.l(key),
            enabled,
            accel,
        }
    }

    fn predef(&self, p: Predef, key: &str) -> Node {
        Node::Predef(p, self.l(key))
    }

    /// 本机打开的环境：每个一个子菜单，里面是「关闭」；末尾「全部关闭」。
    fn open_nodes(&self) -> Vec<Node> {
        let mut out = Vec::new();
        if self.open.is_empty() {
            out.push(Node::Info(self.l("noneOpen")));
            return out;
        }
        for e in &self.open {
            out.push(Node::Sub {
                label: e.label.clone(),
                enabled: true,
                children: vec![Node::Item {
                    id: format!("close:{}", e.id),
                    label: self.l("closeProfile"),
                    enabled: true,
                    accel: None,
                }],
            });
        }
        out.push(Node::Sep);
        out.push(self.item("act:closeAll", "closeAll", true, None));
        out
    }

    /// 最近使用的环境：点一下就打开。
    fn recent_nodes(&self) -> Vec<Node> {
        if self.recent.is_empty() {
            return vec![Node::Info(self.l("noneRecent"))];
        }
        self.recent
            .iter()
            .map(|e| Node::Item {
                id: format!("open:{}", e.id),
                label: e.label.clone(),
                enabled: true,
                accel: None,
            })
            .collect()
    }

    /// 托盘与 Dock 共用的环境分组：标题 + 列表，平铺而不是收进子菜单，少点一层。
    fn profile_section(&self) -> Vec<Node> {
        let mut out = Vec::new();
        if !self.ready {
            return out;
        }
        // 没有打开的环境时整段省略，只留「最近使用」。
        if !self.open.is_empty() {
            out.push(Node::Info(
                self.l("openHere").replace("{n}", &self.open.len().to_string()),
            ));
            out.extend(self.open_nodes());
            out.push(Node::Sep);
        }
        out.push(Node::Info(self.l("recent")));
        out.extend(self.recent_nodes());
        out.push(Node::Sep);
        out
    }

    /// 状态栏（托盘）菜单。
    fn tray_nodes(&self) -> Vec<Node> {
        let mut out = vec![self.item("win:show", "showMain", true, None), Node::Sep];
        if !self.status.is_empty() {
            out.extend(self.status.iter().cloned().map(Node::Info));
            out.push(Node::Sep);
        }
        out.extend(self.profile_section());
        out.push(self.item("act:newProfile", "newProfile", self.ready, None));
        out.push(self.item("act:settings", "settings", true, None));
        out.push(Node::Sep);
        out.push(self.predef(Predef::Quit, "quit"));
        out
    }

    /// Dock 右键菜单。系统会自己追加「选项」「显示所有窗口」「隐藏」「退出」。
    fn dock_nodes(&self) -> Vec<Node> {
        let mut out = self.profile_section();
        out.push(self.item("act:newProfile", "newProfile", self.ready, None));
        out.push(self.item("win:show", "showMain", true, None));
        out
    }

    /// 菜单栏：(顶层标题, 内容)。顺序即显示顺序；第一个是应用菜单。
    fn bar(&self) -> Vec<(String, Vec<Node>)> {
        let ready = self.ready;
        let app = vec![
            // 「关于」单独构造（需要元数据），见 macos::app_menu。
            self.item("act:checkUpdates", "checkUpdates", true, None),
            Node::Sep,
            self.item("act:settings", "settings", true, Some("Cmd+,")),
            Node::Sep,
            self.predef(Predef::Services, "services"),
            Node::Sep,
            self.predef(Predef::Hide, "hide"),
            self.predef(Predef::HideOthers, "hideOthers"),
            self.predef(Predef::ShowAll, "showAll"),
            Node::Sep,
            self.predef(Predef::Quit, "quit"),
        ];
        let file = vec![
            self.item("act:newProfile", "newProfile", ready, Some("Cmd+N")),
            self.item("act:addMany", "addMany", ready, Some("Cmd+Shift+N")),
            Node::Sep,
            self.item("act:importCsv", "importCsv", ready && self.imports, None),
            self.item("act:importAntidetect", "importAntidetect", ready && self.imports, None),
            self.item("act:importProject", "importProject", ready, None),
            Node::Sep,
            self.predef(Predef::CloseWindow, "closeWindow"),
        ];
        let edit = vec![
            self.predef(Predef::Undo, "undo"),
            self.predef(Predef::Redo, "redo"),
            Node::Sep,
            self.predef(Predef::Cut, "cut"),
            self.predef(Predef::Copy, "copy"),
            self.predef(Predef::Paste, "paste"),
            self.predef(Predef::SelectAll, "selectAll"),
        ];
        // ⌘1…⌘9 按侧栏顺序；本机模式没有「与我共享」，序号随之前移，与侧栏一致。
        const NUM: [&str; 9] = ["Cmd+1", "Cmd+2", "Cmd+3", "Cmd+4", "Cmd+5", "Cmd+6", "Cmd+7", "Cmd+8", "Cmd+9"];
        let mut view: Vec<Node> = self
            .views
            .iter()
            .enumerate()
            .map(|(i, v)| Node::Item {
                id: format!("nav:{}", v.id),
                label: v.label.clone(),
                enabled: ready,
                accel: NUM.get(i).copied(),
            })
            .collect();
        view.push(Node::Sep);
        view.push(self.item("act:palette", "palette", ready, Some("Cmd+K")));
        view.push(self.item("act:refresh", "refresh", ready, Some("Cmd+R")));
        view.push(Node::Sep);
        view.push(self.predef(Predef::Fullscreen, "fullscreen"));
        let profile = vec![
            Node::Sub {
                label: self.l("openRecent"),
                enabled: ready,
                children: self.recent_nodes(),
            },
            Node::Sub {
                label: self.l("openedHere"),
                enabled: ready,
                children: self.open_nodes(),
            },
            Node::Sep,
            self.item("act:closeAll", "closeAll", ready && !self.open.is_empty(), None),
        ];
        let window = vec![
            self.predef(Predef::Minimize, "minimize"),
            self.predef(Predef::Zoom, "zoom"),
            Node::Sep,
            self.item("win:show", "mainWindow", true, Some("Cmd+0")),
            Node::Sep,
            self.predef(Predef::BringAllToFront, "bringAllToFront"),
        ];
        let help = vec![
            self.item("help:docs", "docs", true, None),
            self.item("help:log", "openLog", true, None),
            Node::Sep,
            self.item("help:issue", "reportIssue", true, None),
        ];
        vec![
            ("XiumBrowser".to_string(), app),
            (self.l("file"), file),
            (self.l("edit"), edit),
            (self.l("view"), view),
            (self.l("profile"), profile),
            (self.l("window"), window),
            (self.l("help"), help),
        ]
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use std::cell::RefCell;
    use tauri::menu::{
        AboutMetadata, IsMenuItem, Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu,
    };
    use tauri::tray::TrayIconBuilder;

    const TRAY_ID: &str = "xiumbrowser-tray";

    /// 把应用带到前台。activateIgnoringOtherApps: 在 macOS 14 起标记为弃用，
    /// 但替代的 activate 需要 14+，而最低支持 10.15，所以仍用它。
    pub fn activate() {
        if let Some(mtm) = objc2::MainThreadMarker::new() {
            #[allow(deprecated)]
            objc2_app_kit::NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
        }
    }

    pub fn apply<R: Runtime>(app: &AppHandle<R>, m: &NativeMenu) -> tauri::Result<()> {
        app_menu(app, m)?;

        let tray_items = to_tauri(app, &m.tray_nodes())?;
        let tray_menu = Menu::with_items(app, &refs(&tray_items))?;
        match app.tray_by_id(TRAY_ID) {
            Some(tray) => {
                tray.set_menu(Some(tray_menu))?;
            }
            None => {
                // 模板图像：单色黑 + 透明，系统按菜单栏深浅自动着色。
                TrayIconBuilder::with_id(TRAY_ID)
                    .icon(tauri::include_image!("icons/tray-template.png"))
                    .icon_as_template(true)
                    .tooltip("XiumBrowser")
                    .menu(&tray_menu)
                    .show_menu_on_left_click(true)
                    .build(app)?;
            }
        }

        dock::set(&m.dock_nodes());
        Ok(())
    }

    /// 重建并替换整条菜单栏。
    fn app_menu<R: Runtime>(app: &AppHandle<R>, m: &NativeMenu) -> tauri::Result<()> {
        let mut tops: Vec<Submenu<R>> = Vec::new();
        for (i, (title, nodes)) in m.bar().into_iter().enumerate() {
            let mut items = Vec::new();
            if i == 0 {
                // 「关于」用系统面板，带版本号；图标取应用图标。
                let about = PredefinedMenuItem::about(
                    app,
                    Some(&m.l("about")),
                    Some(AboutMetadata {
                        name: Some("XiumBrowser".into()),
                        version: Some(env!("CARGO_PKG_VERSION").into()),
                        copyright: Some("XiumBrowser contributors; based on Fury Browser (AGPL-3.0)".into()),
                        ..Default::default()
                    }),
                )?;
                items.push(MenuItemKind::Predefined(about));
            }
            items.extend(to_tauri(app, &nodes)?);
            tops.push(Submenu::with_items(app, title, true, &refs(&items))?);
        }
        let top_refs: Vec<&dyn IsMenuItem<R>> = tops.iter().map(|s| s as &dyn IsMenuItem<R>).collect();
        let menu = Menu::with_items(app, &top_refs)?;
        app.set_menu(menu)?;
        // 设为 NSApp 的窗口菜单与帮助菜单：系统会往里补窗口列表和帮助搜索框。
        // 必须在 set_menu 之后，muda 要从当前主菜单里找到对应的 NSMenu。
        if let Some(window) = tops.get(5) {
            let _ = window.set_as_windows_menu_for_nsapp();
        }
        if let Some(help) = tops.get(6) {
            let _ = help.set_as_help_menu_for_nsapp();
        }
        Ok(())
    }

    fn refs<R: Runtime>(items: &[MenuItemKind<R>]) -> Vec<&dyn IsMenuItem<R>> {
        items.iter().map(|i| i as &dyn IsMenuItem<R>).collect()
    }

    /// 把结构画成 tauri 菜单项。
    fn to_tauri<R: Runtime>(app: &AppHandle<R>, nodes: &[Node]) -> tauri::Result<Vec<MenuItemKind<R>>> {
        let mut out = Vec::with_capacity(nodes.len());
        for n in nodes {
            let kind = match n {
                Node::Item { id, label, enabled, accel } => {
                    MenuItemKind::MenuItem(MenuItem::with_id(app, id.as_str(), label, *enabled, *accel)?)
                }
                Node::Info(label) => {
                    MenuItemKind::MenuItem(MenuItem::new(app, label, false, None::<&str>)?)
                }
                Node::Sep => MenuItemKind::Predefined(PredefinedMenuItem::separator(app)?),
                Node::Sub { label, enabled, children } => {
                    let kids = to_tauri(app, children)?;
                    MenuItemKind::Submenu(Submenu::with_items(app, label, *enabled, &refs(&kids))?)
                }
                Node::Predef(p, label) => MenuItemKind::Predefined(predefined(app, *p, label)?),
            };
            out.push(kind);
        }
        Ok(out)
    }

    fn predefined<R: Runtime>(app: &AppHandle<R>, p: Predef, label: &str) -> tauri::Result<PredefinedMenuItem<R>> {
        let t = Some(label);
        match p {
            Predef::Services => PredefinedMenuItem::services(app, t),
            Predef::Hide => PredefinedMenuItem::hide(app, t),
            Predef::HideOthers => PredefinedMenuItem::hide_others(app, t),
            Predef::ShowAll => PredefinedMenuItem::show_all(app, t),
            Predef::Quit => PredefinedMenuItem::quit(app, t),
            Predef::Undo => PredefinedMenuItem::undo(app, t),
            Predef::Redo => PredefinedMenuItem::redo(app, t),
            Predef::Cut => PredefinedMenuItem::cut(app, t),
            Predef::Copy => PredefinedMenuItem::copy(app, t),
            Predef::Paste => PredefinedMenuItem::paste(app, t),
            Predef::SelectAll => PredefinedMenuItem::select_all(app, t),
            Predef::CloseWindow => PredefinedMenuItem::close_window(app, t),
            Predef::Minimize => PredefinedMenuItem::minimize(app, t),
            Predef::Zoom => PredefinedMenuItem::maximize(app, t),
            Predef::Fullscreen => PredefinedMenuItem::fullscreen(app, t),
            Predef::BringAllToFront => PredefinedMenuItem::bring_all_to_front(app, t),
        }
    }

    /// Dock 右键菜单。
    ///
    /// tauri 2 没有 Dock 菜单接口。AppKit 的做法是应用代理实现
    /// `applicationDockMenu:`，所以给 tao 的应用代理类在运行时补上这个方法，
    /// 返回这里保存的菜单。菜单直接用 muda 构造（tauri 的菜单拿不到底层
    /// NSMenu），点击事件照样经 muda 的全局事件进入 tauri 的 on_menu_event，
    /// 与菜单栏、托盘走同一个处理入口。
    pub mod dock {
        use super::*;
        use objc2::runtime::{AnyObject, Imp, Sel};
        use objc2::{sel, MainThreadMarker};
        use objc2_app_kit::NSApplication;

        thread_local! {
            // 只在主线程读写：AppKit 在主线程调用 applicationDockMenu:。
            static MENU: RefCell<Option<muda::Menu>> = const { RefCell::new(None) };
        }

        /// AppKit 回调：返回当前 Dock 菜单（不转移所有权，菜单由 MENU 持有）。
        unsafe extern "C-unwind" fn kg_application_dock_menu(
            _this: *mut AnyObject,
            _cmd: Sel,
            _sender: *mut AnyObject,
        ) -> *mut AnyObject {
            MENU.with(|m| match m.borrow().as_ref() {
                Some(menu) => {
                    use muda::ContextMenu;
                    menu.ns_menu() as *mut AnyObject
                }
                None => std::ptr::null_mut(),
            })
        }

        /// 给应用代理补上 `applicationDockMenu:`。在 setup 里（主线程）调用一次。
        pub fn install() {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let app = NSApplication::sharedApplication(mtm);
            let Some(delegate) = app.delegate() else {
                return;
            };
            let obj: &AnyObject = objc2::runtime::ProtocolObject::as_ref(&*delegate);
            let class = obj.class();
            // 类型编码：返回对象，参数 self、_cmd、sender。
            let types = c"@@:@";
            // SAFETY: 函数签名与类型编码一致；类已注册，补方法不影响已有实例。
            // 若代理类已经实现了这个方法（以后的 tao 版本），class_addMethod 返回 NO，不覆盖。
            unsafe {
                let imp: Imp = std::mem::transmute::<
                    unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> *mut AnyObject,
                    Imp,
                >(kg_application_dock_menu);
                objc2::ffi::class_addMethod(
                    class as *const _ as *mut _,
                    sel!(applicationDockMenu:),
                    imp,
                    types.as_ptr(),
                );
            }
            // NSApplication 在设置代理时缓存「代理实现了哪些方法」，重新设一次让它看到新方法。
            app.setDelegate(Some(&delegate));
        }

        /// 替换 Dock 菜单内容。必须在主线程调用。
        pub fn set(nodes: &[Node]) {
            let items = to_muda(nodes);
            let item_refs: Vec<&dyn muda::IsMenuItem> = items.iter().map(|b| b.as_ref()).collect();
            if let Ok(menu) = muda::Menu::with_items(&item_refs) {
                MENU.with(|m| {
                    *m.borrow_mut() = Some(menu);
                });
            }
        }

        fn to_muda(nodes: &[Node]) -> Vec<Box<dyn muda::IsMenuItem>> {
            let mut out: Vec<Box<dyn muda::IsMenuItem>> = Vec::new();
            for n in nodes {
                match n {
                    Node::Item { id, label, enabled, .. } => {
                        out.push(Box::new(muda::MenuItem::with_id(id.as_str(), label, *enabled, None)));
                    }
                    Node::Info(label) => {
                        out.push(Box::new(muda::MenuItem::new(label, false, None)));
                    }
                    Node::Sep => {
                        out.push(Box::new(muda::PredefinedMenuItem::separator()));
                    }
                    Node::Sub { label, enabled, children } => {
                        let kids = to_muda(children);
                        let kid_refs: Vec<&dyn muda::IsMenuItem> = kids.iter().map(|b| b.as_ref()).collect();
                        if let Ok(sub) = muda::Submenu::with_items(label, *enabled, &kid_refs) {
                            out.push(Box::new(sub));
                        }
                    }
                    // Dock 菜单由系统补齐退出等项，这里不放预置项。
                    Node::Predef(..) => {}
                }
            }
            out
        }
    }
}

/// setup 阶段调用：安装 Dock 菜单回调。
pub fn install<R: Runtime>(app: &AppHandle<R>) {
    #[cfg(target_os = "macos")]
    {
        let _ = app.run_on_main_thread(macos::dock::install);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
    }
}
