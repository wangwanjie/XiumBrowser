// SPDX-License-Identifier: AGPL-3.0-or-later

//! 快速登录：用本机的本人验证（macOS 的 Touch ID / 本机密码 / Apple Watch，
//! Windows 的 Windows Hello）代替每次输入账户密码。
//!
//! 做法与常见的桌面密码管理器一致：账户密码存进系统钥匙串（与会话令牌、组织密钥同一个
//! 服务名，macOS 上条目的 ACL 绑定本应用签名，Windows 上由 DPAPI 加密），
//! 取用之前先要求本人验证；验证通过后，密码在 Rust 里直接走原有的登录流程，
//! 从不交给网页层。
//!
//! 为什么不是 passkey：WebAuthn 在 WKWebView / WebView2 里要求应用与依赖方域名
//! 建立关联（macOS 的 associated-domains 授权），而团队服务器是各自部署、地址任意的，
//! 无法预先写进签名授权里。
//!
//! 这一层只负责「问一下是不是本人」与「是否可用」；密码的存取与登录在 commands.rs。

use serde::Serialize;

/// 本机能用哪种本人验证。
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    TouchId,
    FaceId,
    OpticId,
    /// macOS 上没有录入指纹（或没有 Touch ID 硬件）时，退回本机登录密码 / Apple Watch。
    DevicePassword,
    WindowsHello,
}

/// 本人验证的结果。
#[derive(Debug)]
pub enum Verdict {
    Passed,
    /// 用户自己取消（或切走、被系统打断）：静默回到密码框，不算错误。
    Cancelled,
    /// 设备暂不可用（未录入、被锁定等），附带系统给的说明。
    Failed(String),
}

/// 本机是否可以做本人验证，以及是哪一种。
pub fn availability() -> Option<Kind> {
    imp::availability()
}

/// 弹出系统的本人验证；阻塞到有结果为止，调用方须放到阻塞线程上。
///
/// `reason` 是已本地化的用途说明，macOS 会显示成「“XiumBrowser”正在尝试{reason}」。
/// `window` 是 Windows 上让对话框挂在主窗口前面所需的句柄，macOS 上忽略。
pub fn verify(reason: &str, window: Option<isize>) -> Verdict {
    if reason.trim().is_empty() {
        // LAContext 对空的说明直接抛 Objective-C 异常，这里挡掉。
        return Verdict::Failed("empty reason".into());
    }
    imp::verify(reason, window)
}

#[cfg(target_os = "macos")]
mod imp {
    use super::{Kind, Verdict};
    use block2::RcBlock;
    use objc2::runtime::Bool;
    use objc2_foundation::{NSError, NSString};
    use objc2_local_authentication::{LABiometryType, LAContext, LAError, LAPolicy};
    use std::sync::mpsc;

    /// 用 DeviceOwnerAuthentication：有 Touch ID 先用指纹，失败或没有时可退回本机密码 / Apple Watch，
    /// 不会因为指纹被锁定就彻底用不了。
    const POLICY: LAPolicy = LAPolicy::DeviceOwnerAuthentication;

    pub fn availability() -> Option<Kind> {
        // SAFETY: LAContext 可在任意线程创建与查询。
        unsafe {
            let ctx = LAContext::new();
            if ctx.canEvaluatePolicy_error(POLICY).is_err() {
                return None;
            }
            // 先问一次生物识别策略，biometryType 才会被填上。
            let _ = ctx.canEvaluatePolicy_error(LAPolicy::DeviceOwnerAuthenticationWithBiometrics);
            let kind = ctx.biometryType();
            Some(if kind == LABiometryType::TouchID {
                Kind::TouchId
            } else if kind == LABiometryType::FaceID {
                Kind::FaceId
            } else if kind == LABiometryType::OpticID {
                Kind::OpticId
            } else {
                Kind::DevicePassword
            })
        }
    }

    pub fn verify(reason: &str, _window: Option<isize>) -> Verdict {
        let (tx, rx) = mpsc::channel::<Result<(), (isize, String)>>();
        // SAFETY: 回调在框架的私有队列上执行，只往通道里发一次结果；
        // ctx 在等待期间一直持有，避免被提前释放而取消验证。
        unsafe {
            let ctx = LAContext::new();
            let reply = RcBlock::new(move |ok: Bool, err: *mut NSError| {
                if ok.as_bool() {
                    let _ = tx.send(Ok(()));
                } else if let Some(e) = err.as_ref() {
                    let _ = tx.send(Err((e.code(), e.localizedDescription().to_string())));
                } else {
                    let _ = tx.send(Err((0, String::new())));
                }
            });
            ctx.evaluatePolicy_localizedReason_reply(POLICY, &NSString::from_str(reason), &reply);
            let outcome = rx.recv();
            drop(ctx);
            match outcome {
                Ok(Ok(())) => Verdict::Passed,
                Ok(Err((code, message))) => {
                    let cancelled = [LAError::UserCancel, LAError::SystemCancel, LAError::AppCancel, LAError::UserFallback]
                        .iter()
                        .any(|c| c.0 == code);
                    if cancelled {
                        Verdict::Cancelled
                    } else {
                        Verdict::Failed(message)
                    }
                }
                Err(_) => Verdict::Failed("no reply".into()),
            }
        }
    }
}

#[cfg(windows)]
mod imp {
    use super::{Kind, Verdict};
    use windows::Security::Credentials::UI::{UserConsentVerificationResult, UserConsentVerifier, UserConsentVerifierAvailability};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::WinRT::IUserConsentVerifierInterop;
    use windows_core::HSTRING;
    use windows_future::IAsyncOperation;

    pub fn availability() -> Option<Kind> {
        let available = UserConsentVerifier::CheckAvailabilityAsync()
            .and_then(|op| op.join())
            .map(|a| a == UserConsentVerifierAvailability::Available)
            .unwrap_or(false);
        if available {
            Some(Kind::WindowsHello)
        } else {
            None
        }
    }

    pub fn verify(reason: &str, window: Option<isize>) -> Verdict {
        let message = HSTRING::from(reason);
        // 有窗口句柄时走 Interop 接口，对话框挂在主窗口前面；否则可能被压在后面看不到。
        let op: windows_core::Result<IAsyncOperation<UserConsentVerificationResult>> = match window {
            Some(hwnd) => windows_core::factory::<UserConsentVerifier, IUserConsentVerifierInterop>().and_then(|interop| {
                // SAFETY: hwnd 来自 tauri 主窗口，在验证期间有效。
                unsafe { interop.RequestVerificationForWindowAsync(HWND(hwnd as *mut core::ffi::c_void), &message) }
            }),
            None => UserConsentVerifier::RequestVerificationAsync(&message),
        };
        match op.and_then(|op| op.join()) {
            Ok(r) if r == UserConsentVerificationResult::Verified => Verdict::Passed,
            Ok(r) if r == UserConsentVerificationResult::Canceled => Verdict::Cancelled,
            Ok(r) => Verdict::Failed(format!("Windows Hello: {}", r.0)),
            Err(e) => Verdict::Failed(e.message()),
        }
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod imp {
    use super::{Kind, Verdict};

    pub fn availability() -> Option<Kind> {
        None
    }

    pub fn verify(_reason: &str, _window: Option<isize>) -> Verdict {
        Verdict::Failed("unsupported platform".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_empty_reason_is_refused_before_reaching_the_system() {
        // LAContext 对空说明会抛 Objective-C 异常；必须在这一层挡住。
        assert!(matches!(verify("  ", None), Verdict::Failed(_)));
    }

    #[test]
    fn availability_answers_without_prompting() {
        // 只查询能力，不弹任何对话框；在 CI 的虚拟机上通常是 None，在带 Touch ID 的 Mac 上是 Some。
        let kind = availability();
        eprintln!("quick unlock availability: {kind:?}");
    }
}
