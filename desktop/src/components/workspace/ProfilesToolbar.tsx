// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { forwardRef, memo, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { isSuggested } from "../../status";
import { Select } from "../Select";
import { IconButton, Icon } from "../Icon";
import { MenuButton } from "./Popover";
import type { Density } from "../../workspace/virtual";

/** 搜索框：输入法组合期间只更新输入框本身，组合结束（确认候选字）后才更新结果，
 *  避免拼音字母逐个触发筛选（docs/27a §2.1，A07）。 */
export const SearchInput = forwardRef<
  HTMLInputElement,
  { value: string; onChange: (v: string) => void; placeholder: string; className?: string }
>(function SearchInput({ value, onChange, placeholder, className }, ref) {
  const [draft, setDraft] = useState(value);
  const composing = useRef(false);
  // 外部清空（「清除筛选」）时同步回来
  useEffect(() => {
    if (!composing.current) {
      setDraft(value);
    }
  }, [value]);
  return (
    <input
      ref={ref}
      type="search"
      className={className}
      placeholder={placeholder}
      aria-label={placeholder}
      value={draft}
      onChange={(e) => {
        setDraft(e.target.value);
        if (!composing.current) {
          onChange(e.target.value);
        }
      }}
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={(e) => {
        composing.current = false;
        onChange(e.currentTarget.value);
      }}
    />
  );
});

/** 环境页工具行（固定 44 px）：搜索、标签、阶段、本机使用中、匹配数；右侧视图与刷新。
 *  工具行只放查找与筛选；批量动作在标题行，新建在标题行右端。 */
function ProfilesToolbarImpl({
  query,
  onQuery,
  tags,
  tag,
  onTag,
  stages,
  stageCounts,
  stage,
  onStage,
  openOnly,
  openCount,
  onOpenOnly,
  shown,
  total,
  density,
  onDensity,
  onRefresh,
  searchRef,
}: {
  query: string;
  onQuery: (v: string) => void;
  tags: string[];
  tag: string;
  onTag: (v: string) => void;
  stages: string[];
  stageCounts: Map<string, number>;
  stage: string;
  onStage: (v: string) => void;
  openOnly: boolean;
  openCount: number;
  onOpenOnly: (v: boolean) => void;
  shown: number;
  total: number;
  /** 行密度；缺省时不显示「视图」菜单。 */
  density?: Density;
  onDensity?: (d: Density) => void;
  onRefresh: () => void;
  searchRef?: React.Ref<HTMLInputElement>;
}) {
  const { t } = useI18n();
  const filtering = query.trim() !== "" || tag !== "" || stage !== "" || openOnly;
  return (
    <div className="toolbar" role="search">
      <SearchInput ref={searchRef} className="search" value={query} onChange={onQuery} placeholder={t("bar.search")} />
      {tags.length > 0 && (
        <Select style={{ width: "auto" }} value={tag} onChange={(e) => onTag(e.target.value)}>
          <option value="">{t("bar.allTags")}</option>
          <option value={"\u0000none"}>{t("bar.untagged")}</option>
          {tags.map((x) => (
            <option key={x} value={x}>
              {x}
            </option>
          ))}
        </Select>
      )}
      {stages.length > 0 && (
        <Select style={{ width: "auto" }} value={stage} onChange={(e) => onStage(e.target.value)}>
          <option value="">{t("bar.allStages")}</option>
          <option value={"\u0000none"}>{t("bar.noStage")}</option>
          {stages.map((x) => (
            <option key={x} value={x}>
              {isSuggested(x) ? t(`status.${x}` as never) : x} ({stageCounts.get(x) ?? 0})
            </option>
          ))}
        </Select>
      )}
      <label className="row openOnly">
        <input type="checkbox" checked={openOnly} onChange={(e) => onOpenOnly(e.target.checked)} />
        <span className="muted small">{t("bar.openOnly", { n: openCount })}</span>
      </label>
      {filtering && (
        <span className="muted small matchCount" aria-live="polite">
          {t("ws.matches", { shown, total })}
        </span>
      )}
      <div className="spacer" />
      {onDensity && (
      <MenuButton
        label={t("ws.view")}
        className="ghost"
        items={(["compact", "default", "spacious"] as const).map((d) => ({
          key: d,
          label: `${density === d ? "✓ " : " "}${t(d === "compact" ? "ws.densityCompact" : d === "default" ? "ws.densityDefault" : "ws.densitySpacious")}`,
          onSelect: () => onDensity(d),
        }))}
      >
        <span>{t("ws.view")}</span>
        <Icon name="chevronDown" size={14} />
      </MenuButton>
      )}
      <IconButton icon="refresh" label={t("bar.refresh")} onClick={onRefresh} />
    </div>
  );
}

export const ProfilesToolbar = memo(ProfilesToolbarImpl);
