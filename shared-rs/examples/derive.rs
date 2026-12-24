// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

fn main() {
    let text = std::fs::read_to_string(std::env::args().nth(1).unwrap()).unwrap();
    let p: xiumbrowser_shared::Persona = serde_json::from_str(&text).unwrap();
    p.validate().expect("persona is inconsistent");
    let ctx = xiumbrowser_shared::ProfileContext {
        timezone: "America/New_York".into(),
        languages: vec!["en-US".into(), "en".into()],
        ui_locale: "en-US".into(),
        geolocation: Some((52.52, 13.405)),
        chrome_major: 155,
        chrome_full_version: "155.0.8059.39".into(),
    };
    let seed: u64 = std::env::args().nth(2).unwrap().parse().unwrap();
    let mut config = p.derive_core_config(seed, &ctx);
    // 加 --host 时与正式启动一致：同系统的宿主亲自回答的键（屏幕、WebGPU 能力清单、
    // 音频延迟）从配置里撤掉。不加则输出 persona 的全部数值，供核对脚本使用。
    if std::env::args().any(|a| a == "--host") {
        xiumbrowser_shared::overrides::MachineOverrides::default().apply_config(&mut config);
    }
    println!("{}", serde_json::to_string_pretty(&config).unwrap());
}
