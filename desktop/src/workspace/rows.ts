// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

/** 轮询结果的结构共享（R3「每 5 秒轮询不重算整表」）。
 *
 *  每轮刷新都从 IPC 拿到全新的对象，哪怕内容一字未变。直接放进 state 会让整个
 *  工作区与所有行重新渲染。这里逐项比较内容：未变的元素沿用上一轮的对象引用，
 *  整体未变时直接返回上一轮的数组——React 看到同一引用便跳过渲染，
 *  记忆化的行组件也只为真正变化的行重画。 */

/** 内容比较用的签名。行对象来自 JSON，字段顺序稳定，序列化即可比较。 */
function signature(v: unknown): string {
  return JSON.stringify(v) ?? "";
}

export function reuseRows<T>(prev: readonly T[], next: readonly T[], keyOf: (row: T) => string): T[] {
  if (prev.length === 0 && next.length === 0) {
    return prev as T[];
  }
  const old = new Map<string, { row: T; sig: string }>();
  for (const row of prev) {
    old.set(keyOf(row), { row, sig: signature(row) });
  }
  let changed = prev.length !== next.length;
  const out = next.map((row, i) => {
    const before = old.get(keyOf(row));
    if (before && before.sig === signature(row)) {
      if (prev[i] !== before.row) {
        changed = true;
      }
      return before.row;
    }
    changed = true;
    return row;
  });
  return changed ? out : (prev as T[]);
}

/** 单个值的结构共享：内容相同则返回旧引用。 */
export function reuseValue<T>(prev: T, next: T): T {
  return signature(prev) === signature(next) ? prev : next;
}
