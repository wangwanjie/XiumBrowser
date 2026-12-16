// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

// 测试加载钩子：源码沿用 Vite 的无扩展名相对导入（"./consistency"），
// Node 的 ESM 解析需要显式 .ts。这里只为相对路径补扩展名，不引入任何依赖。
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[cm]?[jt]sx?$/.test(specifier)) {
      try {
        return nextResolve(`${specifier}.ts`, context);
      } catch {
        // 不是 .ts 文件时交给默认解析。
      }
    }
    return nextResolve(specifier, context);
  },
});
