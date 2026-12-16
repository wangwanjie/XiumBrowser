// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useI18n } from "../../i18n";

export type ProxyTab = "nodes" | "routes";

/** 代理页「节点 N / 线路 M」页签（docs/27b §2 线框）。线路页签只在实验打开、
 *  或实验关闭但仍有线路时出现（由调用方决定是否渲染）。方向键在两个页签间切换。 */
export function ProxyTabs({ tab, nodes, routes, onTab }: { tab: ProxyTab; nodes: number; routes: number; onTab: (t: ProxyTab) => void }) {
  const { t } = useI18n();
  const items: { id: ProxyTab; label: string }[] = [
    { id: "nodes", label: t("route.tabNodes", { n: nodes }) },
    { id: "routes", label: t("route.tabRoutes", { n: routes }) },
  ];
  return (
    <div className="toolbar proxyTabs">
      <div className="segmented" role="tablist" aria-label={t("nav.proxies")}>
        {items.map((x) => (
          <button
            key={x.id}
            type="button"
            role="tab"
            id={`proxy-tab-${x.id}`}
            aria-selected={tab === x.id}
            aria-pressed={tab === x.id}
            tabIndex={tab === x.id ? 0 : -1}
            data-tab={x.id}
            onClick={() => onTab(x.id)}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                const next = x.id === "nodes" ? "routes" : "nodes";
                onTab(next);
                // 切换页签会重新挂载页签栏（两个页签是不同的页面），等提交后再移焦点。
                requestAnimationFrame(() => document.getElementById(`proxy-tab-${next}`)?.focus());
              }
            }}
          >
            {x.label}
          </button>
        ))}
      </div>
    </div>
  );
}
