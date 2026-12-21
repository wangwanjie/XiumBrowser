// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/// <reference types="vite/client" />

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// 令牌先于其余样式加载：styles.css 与按页拆分的样式只引用变量（docs/27a §5）。
import "./styles/tokens.css";
import "./styles.css";
// 工作台骨架（导航、标题行、工具行、表格、底栏、浮层），覆盖 styles.css 中的旧规则。
import "./styles/workspace.css";
// R7 其余工作流（登录步骤、范围说明、回收站来源）的样式。
import "./styles/flows.css";
// 环境编辑器与导入（R5）。
import "./styles/editor.css";
// 动效层（过渡、进入动画、视图切换），最后加载以覆盖前面的静态规则。
import "./styles/motion.css";

async function boot() {
  // 开发期验收：`vite dev` 下地址带 ?mock 且不在 Tauri 内时，先装上模拟层（见 dev/tauriMock.ts）。
  // 必须早于 App（及 api.ts）加载：api.ts 在模块初始化时判断是否在桌面壳内。
  // import.meta.env.DEV 在生产构建中为常量 false，这段代码与模拟数据一起被裁掉。
  if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window) && new URLSearchParams(location.search).has("mock")) {
    await import("./dev/tauriMock");
  }
  // Crash.tsx 依赖 api.ts，同样在模拟层之后加载。
  // 渲染出错时由 CrashGuard 显示原因并写入 agent.log，避免整窗黑屏（上游 0.10.2）。
  const [{ App }, { CrashGuard, watchUiErrors }] = await Promise.all([import("./App"), import("./components/Crash")]);
  watchUiErrors();
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <CrashGuard>
        <App />
      </CrashGuard>
    </StrictMode>,
  );
}

void boot();
