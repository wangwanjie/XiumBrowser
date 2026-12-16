// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useCallback, useState } from "react";
import {
  reconcileSelection,
  selectionSummary,
  toggleAllKeys,
  type ProfileKey,
} from "../profileActions";

/** 环境列表的勾选状态（docs/27 R1）。
 *
 *  `visibleKeys` 是筛选后的完整有序结果集，包含虚拟列表尚未渲染的行。
 *  `scope` 标识账号、来源和项目，变化时清空；`filter` 标识搜索与筛选条件，
 *  变化时收缩到可见交集。两者都在渲染期间比对并更新，避免先画一帧旧选择。 */
export function useProfileSelection(visibleKeys: readonly ProfileKey[], scope: string, filter: string) {
  const [selected, setSelected] = useState<ReadonlySet<ProfileKey>>(() => new Set());
  const [seen, setSeen] = useState({ scope, filter });

  let current = selected;
  if (seen.scope !== scope || seen.filter !== filter) {
    current = reconcileSelection(
      selected,
      { scopeChanged: seen.scope !== scope, filterChanged: seen.filter !== filter },
      visibleKeys,
    );
    // React 允许在渲染中更新本组件的 state：本次渲染结束后立即重渲染。
    setSeen({ scope, filter });
    if (current !== selected) {
      setSelected(current);
    }
  }

  const toggle = useCallback((key: ProfileKey) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const toggleAll = () => {
    setSelected((prev) => toggleAllKeys(visibleKeys, prev));
  };

  /** Shift 点击选中一段连续范围：只增不减（docs/27a §2.1）。 */
  const selectMany = useCallback((keys: readonly ProfileKey[]) => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const k of keys) {
        next.add(k);
      }
      return next;
    });
  }, []);

  const clear = useCallback(() => {
    setSelected(new Set());
  }, []);

  return {
    selected: current,
    summary: selectionSummary(visibleKeys, current),
    toggle,
    toggleAll,
    selectMany,
    clear,
  };
}
