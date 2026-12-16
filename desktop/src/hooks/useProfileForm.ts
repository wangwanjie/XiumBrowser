// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Bogdan Shapovalov and the Fury authors

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type DomainList, type LocalProxy, type MachineOverrides, type Persona, type Preview, type Profile, type Project, type ProxyCheck } from "../api";
import { useI18n } from "../i18n";
import { draftFingerprint } from "../proxyDiagnostics";
import { proxyUrl, wgEndpoint } from "../proxyUrl";
import { secretsOf } from "../redact";
import { useDraftCheck } from "./useDraftCheck";
import { defaultPersona } from "../editor/device";
import {
  blockersOf,
  changesOf,
  EMPTY_PROXY,
  formFromProfile,
  parseGeo,
  proxyDraftState,
  proxyEndpoint,
  sectionCounts,
  splitList,
  type EditorForm,
  type ProxyDraft,
} from "../editor/form";

/** Drops the keys left undefined, so an untouched profile stores `{}`. */
function compact(o: MachineOverrides): MachineOverrides {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as MachineOverrides;
}

export interface FormProps {
  /** Null when Profiles is unfiltered: a new local profile then belongs to no project. */
  projectId: string | null;
  teamProjects: Project[];
  editing: Profile | null;
  origin: "local" | "team";
  canChoose: boolean;
}

/** 编辑器的草稿状态与派生值（docs/27 R5）。
 *
 *  草稿是一个对象（`form`），各分区组件只读它并通过 `set` / `setPx` / `setOv` 修改；
 *  初值保存在 `initial` 里，用于计算改动（导航徽标、「本次更改」、离开保护）。
 *  载入机型、代理、域名列表与实时预览的副作用也在这里，和原对话框的行为一致。 */
export function useProfileForm({ projectId, teamProjects, editing, origin, canChoose }: FormProps) {
  const { say } = useI18n();
  const initial = useMemo(
    () => formFromProfile(editing, { where: origin, pickedProject: teamProjects.length === 1 ? teamProjects[0].id : "" }),
    // 草稿只在打开时取一次初值；轮询刷新不会改写正在编辑的内容。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const [form, setForm] = useState<EditorForm>(initial);
  // 机型在载入后才抽取；把抽到的值也并入「初值」，否则新建表单一打开就算「有改动」。
  const [baseline, setBaseline] = useState<EditorForm>(initial);
  // 用户是否动过网络设置：动过之后，载入代理列表不再替他决定「选已有 / 现配」。
  const netTouched = useRef(false);
  const set = useCallback((patch: Partial<EditorForm>) => {
    if (patch.proxyMode !== undefined || patch.proxyId) {
      netTouched.current = true;
    }
    setForm((f) => ({ ...f, ...patch }));
  }, []);
  const setPx = useCallback((patch: Partial<ProxyDraft>) => {
    netTouched.current = true;
    setForm((f) => ({ ...f, px: { ...f.px, ...patch } }));
  }, []);
  const setOv = useCallback(
    (patch: Partial<MachineOverrides>) => setForm((f) => ({ ...f, overrides: compact({ ...f.overrides, ...patch }) })),
    [],
  );

  // 这个环境所在（或将要在）的位置：已有环境保持自己的来源。
  const target = editing ? editing.origin : form.where;
  // 团队环境必须放进项目：服务端按项目授权，没有「不属于项目」的团队环境。
  const needsProject = !editing && target === "team" && !projectId;
  const fileIn = editing ? editing.project_id : (projectId ?? (needsProject ? form.pickedProject || null : null));
  const needsProxy = target === "team";
  // 团队环境的机型固定在服务器上：选择器显示但不可改，避免「看着能改、保存时悄悄不存」。
  const machineLocked = editing?.origin === "team" || editing?.origin === "shared";
  // 已有权限（A12）：团队与共享环境按服务端下发的权限决定哪些分区可改；本机环境全部可改。
  const perms = editing && editing.origin !== "local" ? editing.permissions : null;
  const canEditProfile = !perms || perms.includes("edit_profile");
  const canEditProxy = !perms || perms.includes("edit_proxy");

  const [personas, setPersonas] = useState<Persona[]>([]);
  const [others, setOthers] = useState<Profile[]>([]);
  const [proxies, setProxies] = useState<LocalProxy[]>([]);
  const [lists, setLists] = useState<DomainList[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);

  useEffect(() => {
    // 本机其他环境：标出哪些机型已被占用（issue #40）。列表取不到只少了标记，不影响对话框。
    void Promise.all([api.personas(), api.profiles().catch(() => [] as Profile[])]).then(([p, rows]) => {
      setPersonas(p);
      const rest = rows.filter((r) => r.id !== editing?.id);
      setOthers(rest);
      if (!editing?.persona_id) {
        const picked = defaultPersona(p, rest.map((r) => r.persona_id));
        setForm((f) => (f.personaId ? f : { ...f, personaId: picked }));
        setBaseline((b) => (b.personaId ? b : { ...b, personaId: picked }));
      }
    });
    void api.blocklists().then(setLists).catch(() => setLists([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 所在位置的代理列表；借来的环境（shared）沿用壳自己的列表。
  useEffect(() => {
    void api
      .proxies(target === "shared" ? undefined : target)
      .catch(() => [] as LocalProxy[])
      .then((list) => {
        setProxies(list);
        if (editing) {
          return;
        }
        // 新建时：有已保存代理就默认「选已有」（一屏选好即可创建），一个都没有才默认「现配代理」
        // （docs/27a §3 快速新建）。用户已经动过网络设置时不改。
        const mode = list.length > 0 ? "saved" : "configure";
        if (!netTouched.current) {
          setForm((f) => ({ ...f, proxyMode: mode }));
          setBaseline((b) => ({ ...b, proxyMode: mode }));
        }
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  const usedBy = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const r of others) {
      m.set(r.persona_id, [...(m.get(r.persona_id) ?? []), r.name]);
    }
    return m;
  }, [others]);

  // 内联代理
  const px = form.px;
  const endpoint = proxyEndpoint(px, wgEndpoint);
  const pxState = proxyDraftState(px, endpoint);
  // 内联代理的检测结果随草稿失效（docs/27b §1.4）：模式、来源、协议、地址、端口、认证、
  // 节点内容、检测服务任何一项变化，代次加一，从检测推断出的时区、国家、出口立即不再参与
  // 预览和保存；迟到的旧结果被丢弃。用户在「时区」栏手动固定的值不受影响。
  const pxDraft = useDraftCheck<ProxyCheck>(
    draftFingerprint([form.proxyMode, target, px.kind, endpoint.host.trim(), endpoint.port, px.user, px.pass, px.conf, px.node?.node ?? "", px.checker.trim()]),
    (e) => ({ ok: false, error: say(e) }),
  );
  const pxCheck = pxDraft.entry?.result ?? null;
  /** 内联代理的秘密，显示检测结果和保存错误前隐去（docs/27b §1.1）。 */
  const pxSecrets = secretsOf({ password: px.pass, conf: px.conf, node: px.node?.node, rotateUrl: px.rotate, checkerUrl: px.checker });
  const pxUrl = () =>
    proxyUrl(px.kind, endpoint.host, endpoint.port, px.user, px.kind === "wireguard" ? px.conf : px.kind === "mihomo" ? (px.node?.node ?? "") : px.pass);

  // 地理位置：文本框里的半截输入不丢，只有完整的一对坐标进入覆盖。
  const geo = parseGeo(form.geoText);
  const geoBad = geo === null;
  const effectiveOverrides = useMemo(() => {
    const o: MachineOverrides = { ...form.overrides };
    if (geo) {
      o.geolocation = geo;
    } else {
      delete o.geolocation;
    }
    return o;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.overrides, form.geoText]);

  // 每次改动都重新计算预览：要点按钮才看得到的值没有人会看。
  const seed = useRef(editing?.fp_seed ?? 0);
  const [seedRev, setSeedRev] = useState(0);
  useEffect(() => {
    if (!form.personaId) {
      return;
    }
    let cancelled = false;
    void api
      .preview({
        persona_id: form.personaId,
        fp_seed: seed.current,
        is_new: !editing,
        // 空的时区跟随出口：预览要说出启动时会声称的值。检测过代理时就是它的时区。
        timezone: form.timezone.trim() || pxCheck?.timezone || null,
        languages: form.languages.trim() ? splitList(form.languages) : null,
        overrides: effectiveOverrides,
      })
      .then((p) => {
        if (!cancelled) {
          setPreview(p);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setPreview(null);
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.personaId, form.timezone, form.languages, effectiveOverrides, pxCheck?.timezone, seedRev]);

  const problems = preview?.problems ?? [];
  const changes = useMemo(() => changesOf(baseline, form), [baseline, form]);

  return {
    editing,
    form,
    initial: baseline,
    set,
    setPx,
    setOv,
    /** 丢弃半成品代理草稿（docs/27a §3「补全」或「丢弃代理草稿」）。 */
    discardProxyDraft: () => set({ px: EMPTY_PROXY }),
    target,
    canChoose,
    teamProjects,
    needsProject,
    fileIn,
    needsProxy,
    machineLocked,
    canEditProfile,
    canEditProxy,
    personas,
    usedBy,
    proxies,
    lists,
    preview,
    problems,
    endpoint,
    pxState,
    pxDraft,
    pxCheck,
    pxSecrets,
    pxUrl,
    geo: geo ?? undefined,
    geoBad,
    seed,
    /** 重新生成种子后刷新预览（新的噪声流）。 */
    reseeded: (next: number) => {
      seed.current = next;
      setSeedRev((n) => n + 1);
    },
    changes,
    blockers: (unknown: boolean) =>
      blockersOf(form, { needsProject, needsProxy, proxyState: pxState, geoBad, problems: problems.length, unknown }),
    counts: sectionCounts,
  };
}

export type ProfileFormState = ReturnType<typeof useProfileForm>;
