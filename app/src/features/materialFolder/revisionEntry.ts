export type RevisionEntryVersion = {
  status: string;
  revisionSeq: number;
  maturity?: string | null;
  productionRole?: 'current' | 'history' | null;
};

export type RevisionEntryInput = {
  canRevise: boolean;
  isMaintainer: boolean;
  maintainer: string;
  versions: RevisionEntryVersion[];
  limitReached: boolean;
  limitMessage?: string | null;
};

export type RevisionEntryState = {
  action: 'revise' | 'open-draft' | 'blocked';
  label: string;
  reason: string | null;
  hasPublished: boolean;
  draft: RevisionEntryVersion | null;
  frozen: RevisionEntryVersion | null;
};

/**
 * 升版入口只依据“版本事实 + 当前维护人 + 动作权限”，不把物料生命周期
 * `material.status` 当作“是否发布过”的替身。物料可在 active/published 等生命周期
 * 状态之外仍有已发布修订；相反，首版草稿也不是“没有已发布版所以不能打开”。
 */
export function revisionEntryState(input: RevisionEntryInput): RevisionEntryState {
  const draft = input.versions.find((version) => version.status === 'draft') ?? null;
  const frozen = input.versions.find((version) => version.status === 'frozen') ?? null;
  const hasPublished = input.versions.some((version) => version.status === 'published');
  const base = { hasPublished, draft, frozen };

  if (!input.canRevise) {
    return {
      ...base,
      action: 'blocked',
      label: draft ? '打开草稿' : '升版',
      reason: `你的岗位没有「物料升版」权限，不能起草新版本；可查看该物料与全部版本${input.maintainer ? `（当前维护人 ${input.maintainer}）` : ''}`,
    };
  }
  if (!input.isMaintainer) {
    return {
      ...base,
      action: 'blocked',
      label: draft ? '打开草稿' : '升版',
      reason: `当前维护人是 ${input.maintainer || '未登记'}，只有维护人可以起草/升版；移交需由有交接权的人办理`,
    };
  }
  if (frozen) {
    return {
      ...base,
      action: 'blocked',
      label: '升版',
      reason: `该物料有在审冻结版本 #${frozen.revisionSeq}：先由审批退回或办结，再起草新版本；在审期间不新建第二份草稿`,
    };
  }
  if (draft) {
    return {
      ...base,
      action: 'open-draft',
      label: '打开草稿',
      reason: null,
    };
  }
  if (!hasPublished) {
    return {
      ...base,
      action: 'blocked',
      label: '升版',
      reason: '这颗料还没有已发布版本：首次发布完成后再升版',
    };
  }
  if (input.limitReached) {
    return {
      ...base,
      action: 'blocked',
      label: '已达版本上限',
      reason: input.limitMessage ?? '已达版本上限',
    };
  }
  return {
    ...base,
    action: 'revise',
    label: '升版',
    reason: null,
  };
}

/**
 * “当前/历史试产、量产”只能来自该版本自身成熟度和有效生产映射。
 * T1 是试制/验证阶段，不冒充“当前试产”；T2/T3 才分别显示试产/量产。
 */
export function productionTagOf(version: RevisionEntryVersion): {
  role: 'current' | 'history';
  label: string;
} | null {
  if (version.productionRole !== 'current' && version.productionRole !== 'history') return null;
  if (version.maturity !== 'T2' && version.maturity !== 'T3') return null;
  const stage = version.maturity === 'T2' ? '试产' : '量产';
  return {
    role: version.productionRole,
    label: `${version.productionRole === 'current' ? '当前' : '历史'}${stage}`,
  };
}
