import type { Db } from '../../core/database';
import { versionLimitOf } from '../material-identity/version-limit';

 
export type NextStepKind =
  | 'first-erp'
  | 'first-legacy-recheck'
  | 'revision-recheck'
  | 'revision-npi'
  | 'resubmit'
  | 'done'
  | 'blocked'
  | 'maturity-inflight';

export type NextStep = {
  kind: NextStepKind;
  /** 下一步的办理角色（不冒充实名；具体审批人另由 nextApprover 给出） */
  roleLabel: string;
  /** 短动作，用于列表/按钮旁 */
  action: string;
  /** 可算出的下一个 A 标签；已封顶或不可算时为 null */
  versionLabel: string | null;
   
  versionText: string;
  /** 完整一句话：给弹窗/提示直接用 */
  detail: string;
};

export type StepInput = {
  flowKind: 'first' | 'revision';
  /** 升版是否实际改变 ERP 输出（首发布传 false） */
  hasErpDiff: boolean;
  /** 升版沿用的原 ERP 码（首发为 null） */
  erpCode?: string | null;
  /** 已导入存量身份的原码；首发布非空时走“核原码首发”，不进入 ERP 发号批次 */
  legacyOriginalCode?: string | null;
};

 
export function downstreamStepOf(db: Db, materialId: number, input: StepInput): NextStep {
  const limit = versionLimitOf(db, materialId);
  if (limit.reached) {
    return {
      kind: 'blocked', roleLabel: '管理员',
      action: '停止升版，联系管理员制定后续规则',
      versionLabel: null,
      versionText: `已达 ${limit.limitLabel}，不能再发布`,
      detail: `该物料已达版本上限 ${limit.limitLabel}，不能再发布；请联系管理员制定后续规则（不回收已占用版本号、不改编号体系）`,
    };
  }

  const version = limit.nextLabel ?? '下一个 A 标签';
  const code = input.erpCode ? `；沿用原 ERP 码 ${input.erpCode}` : '';

  if (input.flowKind === 'first') {
    const legacyCode = String(input.legacyOriginalCode ?? '').trim();
    if (legacyCode) {
      return {
        kind: 'first-legacy-recheck', roleLabel: '物料管理员',
        action: `核原码 → 发布 ${version}`,
        versionLabel: limit.nextLabel,
        versionText: version,
        detail: `由物料管理员核对已导入的 ERP 原码 ${legacyCode} 与用途规则，确认后发布 ${version}（首次发布，不新建 ERP 码）`,
      };
    }
    return {
      kind: 'first-erp', roleLabel: '物料管理员',
      action: `ERP 组批/发号 → 发布 ${version}`,
      versionLabel: limit.nextLabel,
      versionText: version,
      detail: `由物料管理员在 ERP 组批/发号，回执确认后发布 ${version}（首次发布）`,
    };
  }

  if (input.hasErpDiff) {
    return {
      kind: 'revision-recheck', roleLabel: '物料管理员',
      action: `核原码 → 确认完成 → 发布 ${version}`,
      versionLabel: limit.nextLabel,
      versionText: version,
      detail: `由物料管理员核对已有 ERP 码并逐颗确认完成，发布 ${version}${code}`,
    };
  }

  return {
    kind: 'revision-npi', roleLabel: 'NPI',
    action: `在「升版待发布」发布 ${version}`,
    versionLabel: limit.nextLabel,
    versionText: version,
    detail: `由 NPI 在「升版待发布」发布 ${version}${code}`,
  };
}

/** 退回后的下一步：工程师补齐资料重提（接回原申请，不新增版本号）。 */
export function resubmitStepOf(db: Db, materialId: number): NextStep {
  const limit = versionLimitOf(db, materialId);
  if (limit.reached) {
    return {
      kind: 'blocked', roleLabel: '管理员',
      action: '停止升版，联系管理员制定后续规则',
      versionLabel: null,
      versionText: `已达 ${limit.limitLabel}，不能再提交`,
      detail: `该物料已达版本上限 ${limit.limitLabel}：退回件也不能再重提，请联系管理员制定后续规则`,
    };
  }
  return {
    kind: 'resubmit', roleLabel: '工程师（当前维护人）',
    action: '补齐资料后重新提交',
    versionLabel: null,
    versionText: '重提后按当前状态重新审核',
    detail: '由当前维护人补齐资料并重提；重提接回原申请，不新增版本号，通过后按审批分支继续',
  };
}

 
export function doneStepOf(revisionLabel: string, erpCode?: string | null): NextStep {
  return {
    kind: 'done', roleLabel: '—',
    action: '本颗已办结',
    versionLabel: revisionLabel,
    versionText: revisionLabel,
    // 首发是新建码、升版是沿用原码：这里不写「沿用」，避免首发时被误读成"以前就有码"
    detail: `本颗已发布 ${revisionLabel}${erpCode ? `（ERP 码 ${erpCode}）` : ''}，版本锁定，无后续动作`,
  };
}

 
export function maturityInflightStepOf(ref: { requestNo: string; revisionLabel: string | null }): NextStep {
  return {
    kind: 'maturity-inflight',
    roleLabel: '物料管理员（旧业务由 NPI 按 §9 处置）',
    action: '办结在途成熟度申请后再提交',
    versionLabel: null,
    versionText: '当前草稿保留，不冻结',
    detail: `该物料在途成熟度申请 ${ref.requestNo}（${ref.revisionLabel ?? '当前版本'} 试产 T1→T2）未办结：`
      + `按 F27 同一物料同时只允许一个会改变发布或成熟度的在途流程；先由物料管理员按 §8 完成建号/换绑与完成确认，`
      + `旧版本仍有在途业务时由 NPI 按 §9 核查处置；办结后再提交本次发布，草稿与资料不受影响`,
  };
}
