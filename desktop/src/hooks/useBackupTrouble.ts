// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useEffect, useState } from "react";
import { api } from "../api";
import { backupProblem } from "../components/Backups";
import { useI18n } from "../i18n";

/** 自动备份停了或有环境没备份成时的一句提示；没有问题时为 null。
 *
 *  备份失效通常到要用的那天才发现，所以由主窗口说出来。设置关闭后重新查询（问题就是在
 *  那里修的）；点过「关闭」的同一句不再出现，内容变了才会再提示。 */
export function useBackupTrouble(agentReady: boolean, settingsOpen: boolean): { text: string | null; dismiss: () => void } {
  const { t } = useI18n();
  const [trouble, setTrouble] = useState<string | null>(null);
  const [seen, setSeen] = useState<string | null>(null);
  useEffect(() => {
    if (!agentReady || settingsOpen) {
      return;
    }
    let live = true;
    const look = () =>
      api.backupStatus().then(
        (s) => {
          if (!live) {
            return;
          }
          if (!s.enabled) {
            setTrouble(null);
          } else if (s.problem) {
            setTrouble(backupProblem(s, t));
          } else {
            setTrouble(s.failed.length > 0 ? t("bk.failed", { n: s.failed.length }) : null);
          }
        },
        // 旧 agent 不认识这个方法，或暂时没有应答：保持原样。
        () => {},
      );
    void look();
    const timer = setInterval(look, 60_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [agentReady, settingsOpen, t]);
  return { text: trouble === seen ? null : trouble, dismiss: () => setSeen(trouble) };
}
