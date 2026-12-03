import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { audit } from '../material-md/audit';
import {
  erpNameFor, formalCodeLabel, formalCodeText, isDualCodeCategory, trialCodeLabel, usageOfMaturity,
} from '../../../shared/erp-code-rule';
import {
  childPlanOf, createChildPlan, draftPlanOf, tSystemBelow,
  type ChildPlanView,
} from './child-plan';
import {
  assertErpSyncGateOpen, parentErpGateOf, switchReleaseOf,
  type ParentErpGateView, type SwitchReleaseView,
} from '../material-switch/release-gate';

/**
 * MATURITY-01 首段：NPI 发起 T1→T2 试产申请。
 *
 * 本段只做**申请**，不做成熟度变更：
 * - 申请挂在已发布版本上，不改 `md_material_revision.maturity`、不改 ERP 绑定、
 *   不新建版本、不改 PLM 号；
 * - 缺生产用途码或 ERP 核对时，申请停在 `pending_erp`，下一步明确给物料管理员；
 * - 重复发起返回同一张申请（部分唯一索引兜底），不产生第二张在途单；
 * - 发起资格沿用既有 `material.approve`（NPI 技术审批权），不新造权限。
 */

export type MaturityActor = { userId: number; username: string };

type MaterialRow = {
  id: number; plm_no: string | null; mat_name: string; status: string;
  identity_model: string; financial_category: number; engineering_type_id: string;
  deleted_at: string | null;
};

type RevisionRow = {
  id: number; material_id: number; revision_seq: number; revision_label: string | null;
  status: string; maturity: string | null; financial_category: number;
  engineering_type_id: string; category_path_text: string | null;
  spec: string; unit: string; supply: string;
  published_at: string | null; published_by: string | null;
};

type BindingRow = {
  binding_id: number; identity_id: number; erp_code: string; identity_status: string;
  revision_id: number; revision_label: string | null; valid_from: string; created_by: string;
};

type ApplicationRow = {
  id: number; material_id: number; revision_id: number; revision_label: string | null;
  from_maturity: string; to_maturity: string; target_maturity: string;
  status: string; next_node: string; flow_version: string;
  validation_identity_id: number | null; validation_code: string | null;
  validation_revision_id: number | null;
  production_identity_id: number | null; production_code: string | null;
  production_revision_id: number | null; production_revision_label: string | null;
  requested_by: string; requested_by_id: number; requested_at: string;
  note: string | null; last_opened_at: string | null;
  parent_application_id: number | null;
};

export type MaturityCheck = { code: string; label: string; ok: boolean; detail: string };
export type MaturityNextStep = {
  kind: 'sqe_decision' | 'production_code' | 'erp_check' | 't3_confirm' | 'done' | 'blocked';
  roleLabel: string;
  action: string;
  detail: string;
  versionLabel: string;
};

/** 一个版本上的一条用途码（试制/验证、正式/生产），含 ERP 名称与绑定历史 */
export type MaturityCodeState = {
  code: string;
  label: string;
  /** 该用途对应的 ERP 名称（5/10 带后缀；PLM 主体名不变） */
  erpName: string;
  purpose: 'validation' | 'production';
  usageLabel: string;
  identityId: number;
  identityStatus: string;
  revisionId: number;
  revisionLabel: string | null;
  validFrom: string;
  createdBy: string;
};

export type MaturityBindingHistory = {
  bindingId: number;
  identityId: number;
  code: string;
  erpName: string;
  purpose: 'validation' | 'production' | 'legacy';
  usageLabel: string;
  revisionId: number;
  revisionLabel: string | null;
  status: string;
  validFrom: string;
  validTo: string | null;
};

export type MaturityApplicationView = {
  id: number;
  requestNo: string;
  materialId: number;
  revisionId: number;
  revisionLabel: string | null;
  fromMaturity: string;
  toMaturity: string;
  targetMaturity: string;
  status: string;
  statusLabel: string;
  nextNode: string;
  flowVersion: string;
  nextStep: MaturityNextStep;
  validationCode: string | null;
  productionCode: string | null;
  requestedBy: string;
  requestedById: number;
  requestedAt: string;
  note: string | null;
  lastOpenedAt: string | null;
  lastDecision: {
    action: 'confirm' | 'return';
    note: string | null;
    decidedBy: string;
    decidedById: number;
    decidedAt: string;
  } | null;
};

export type MaturityView = {
  material: {
    id: number; plmNo: string | null; name: string; status: string;
    financialCategory: number; engineeringTypeId: string;
  };
  revision: {
    id: number; label: string | null; status: string; maturity: string | null;
    spec: string; unit: string; supply: string; categoryPath: string | null;
  };
  currentValidation: {
    code: string; identityId: number; revisionId: number; revisionLabel: string | null;
    validFrom: string; createdBy: string;
  } | null;
  currentProduction: {
    code: string; identityId: number; revisionId: number; revisionLabel: string | null;
    validFrom: string; createdBy: string;
  } | null;
  /** 本类别的码型文案：3 类“验证码/1 码”，5/10 类“试制码/正式码” */
  labels: { trial: string; formal: string; erpRule: string };
  /** 两码现状（含 ERP 名称）；PLM 主体名不变 */
  codes: { trial: MaturityCodeState | null; formal: MaturityCodeState | null };
  /** 绑定历史（两码都查得到，含已转历史的绑定） */
  bindingHistory: MaturityBindingHistory[];
  /** 面板状态：已试产/已量产时不再提示“建码/换绑”（修 step5 O1） */
  state: 't1' | 't2' | 't3' | 'inconsistent';
  t3: {
    canConfirm: boolean; reasons: string[]; confirmedAt: string | null;
    /**
     * 尚未到 T3 的整机子件：逐颗给永久号、版本、当前成熟度与下一步。
     * 只列真正低于 T3 的 T 体系子件；中间只有一颗未齐时也只列这一颗。
     */
    childBlockers: Array<{
      materialId: number; revisionId: number; plmNo: string | null; revisionLabel: string | null;
      maturity: string | null; category: number; nextAction: string;
    }>;
  };
  /** 整机子件计划：发起前为预演（draft），发起后为库内计划；非整机为 null */
  childPlan: ChildPlanView | null;
   
  erpSync: {
    asChild: SwitchReleaseView | null;
    asParent: ParentErpGateView;
  };
  checks: MaturityCheck[];
  canInitiate: boolean;
  blockedReasons: string[];
  nextStep: MaturityNextStep;
  application: MaturityApplicationView | null;
  history: MaturityApplicationView[];
};

const CATEGORY_LABEL: Record<number, string> = { 3: '3 类研发', 5: '5 类产成品', 10: '10 类半成品' };
const STATUS_LABEL: Record<string, string> = {
  draft: '草稿', frozen: '已冻结', published: '已发布', abandoned: '已作废',
};

function materialOf(db: Db, materialId: number): MaterialRow {
  const row = db.prepare(`
    SELECT id, plm_no, mat_name, status, identity_model, financial_category, engineering_type_id, deleted_at
      FROM md_material WHERE id = ?
  `).get(materialId) as MaterialRow | undefined;
  if (!row || row.deleted_at !== null) throw AppError.notFound('物料不存在或已删除');
  if (row.identity_model !== 'stable_v1') {
    throw AppError.conflict('这是旧模型物料：成熟度申请只适用于新物料模型，不叠加旧台账流程');
  }
  return row;
}

function revisionOf(db: Db, materialId: number, revisionId: number): RevisionRow {
  const row = db.prepare(`
    SELECT id, material_id, revision_seq, revision_label, status, maturity,
           financial_category, engineering_type_id, category_path_text,
           spec, unit, supply, published_at, published_by
      FROM md_material_revision WHERE id = ? AND material_id = ?
  `).get(revisionId, materialId) as RevisionRow | undefined;
  if (!row) throw AppError.notFound('该版本不属于此物料');
  return row;
}

function latestPublishedOf(db: Db, materialId: number): RevisionRow | undefined {
  return db.prepare(`
    SELECT id, material_id, revision_seq, revision_label, status, maturity,
           financial_category, engineering_type_id, category_path_text,
           spec, unit, supply, published_at, published_by
      FROM md_material_revision
     WHERE material_id = ? AND status = 'published'
     ORDER BY revision_seq DESC LIMIT 1
  `).get(materialId) as RevisionRow | undefined;
}

/** 当前用途绑定：只取 valid_to 为空、status=current 的那一条 */
function currentBindingOf(db: Db, materialId: number, purpose: 'validation' | 'production'): BindingRow | undefined {
  return db.prepare(`
    SELECT b.id AS binding_id, b.revision_id, b.valid_from, b.created_by,
           i.id AS identity_id, i.erp_code, i.status AS identity_status,
           r.revision_label
      FROM md_erp_binding b
      JOIN md_erp_identity i ON i.id = b.erp_identity_id
      LEFT JOIN md_material_revision r ON r.id = b.revision_id
     WHERE b.material_id = ? AND b.purpose = ?
       AND b.status = 'current' AND b.valid_to IS NULL
     ORDER BY b.id DESC LIMIT 1
  `).get(materialId, purpose) as BindingRow | undefined;
}

function childCountOf(db: Db, revisionId: number): number {
  return childMaturitiesOf(db, revisionId).length;
}

type ChildMaturity = {
  materialId: number; plmNo: string | null; name: string;
  revisionId: number; revisionLabel: string | null; maturity: string | null;
};

 
function childMaturitiesOf(db: Db, revisionId: number): ChildMaturity[] {
  return db.prepare(`
    SELECT m.id AS materialId, m.plm_no AS plmNo, m.mat_name AS name,
           cr.id AS revisionId, cr.revision_label AS revisionLabel, cr.maturity AS maturity
      FROM md_revision_bom_line l
      JOIN md_material_revision cr ON cr.id = l.child_revision_id
      JOIN md_material m ON m.id = cr.material_id
     WHERE l.parent_revision_id = ?
     ORDER BY m.plm_no, cr.revision_seq
  `).all(revisionId) as ChildMaturity[];
}

/** 两码的绑定历史（含已转历史），回答“绑定历史可查” */
function bindingHistoryOf(db: Db, materialId: number, plmName: string, category: number): MaturityBindingHistory[] {
  const rows = db.prepare(`
    SELECT b.id AS binding_id, b.revision_id, b.valid_from, b.valid_to, b.status, b.purpose,
           i.id AS identity_id, i.erp_code, i.status AS identity_status, i.code_usage,
           r.revision_label
      FROM md_erp_binding b
      JOIN md_erp_identity i ON i.id = b.erp_identity_id
      LEFT JOIN md_material_revision r ON r.id = b.revision_id
     WHERE b.material_id = ?
     ORDER BY b.id
  `).all(materialId) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const purpose = String(row.purpose) as 'validation' | 'production' | 'legacy';
    const usage = row.code_usage
      ? String(row.code_usage)
      : purpose === 'production' ? usageOfMaturity(category, 'T2') : usageOfMaturity(category, 'T1');
    const label = usage === 'formal' ? '正式码'
      : usage === 'trial' ? '试制码'
        : usage === 'production' ? '生产码' : '验证码';
    return {
      bindingId: Number(row.binding_id),
      identityId: Number(row.identity_id),
      code: String(row.erp_code),
      erpName: erpNameFor(plmName, category, usage === 'formal' || usage === 'production' ? 'T2' : 'T1'),
      purpose,
      usageLabel: label,
      revisionId: Number(row.revision_id),
      revisionLabel: row.revision_label === null ? null : String(row.revision_label),
      status: String(row.status),
      validFrom: String(row.valid_from),
      validTo: row.valid_to === null ? null : String(row.valid_to),
    };
  });
}

function openReleaseOf(db: Db, materialId: number): { request_no: string; status: string } | undefined {
  return db.prepare(`
    SELECT r.request_no, i.status
      FROM md_release_request_item i
      JOIN md_release_request r ON r.id = i.request_id
     WHERE i.material_id = ? AND r.status = 'open'
       AND i.status IN ('submitted','resubmitted','approved')
     ORDER BY i.id DESC LIMIT 1
  `).get(materialId) as { request_no: string; status: string } | undefined;
}

function pendingSwitchOf(db: Db, materialId: number): { id: number } | undefined {
  return db.prepare(`
    SELECT id FROM md_production_switch
     WHERE material_id = ? AND status = 'pending'
     ORDER BY id DESC LIMIT 1
  `).get(materialId) as { id: number } | undefined;
}

function openApplicationOf(db: Db, materialId: number): ApplicationRow | undefined {
  return db.prepare(`
    SELECT a.*, r.revision_label, pr.revision_label AS production_revision_label
      FROM md_maturity_application a
      LEFT JOIN md_material_revision r ON r.id = a.revision_id
      LEFT JOIN md_material_revision pr ON pr.id = a.production_revision_id
     WHERE a.material_id = ? AND a.status IN ('pending_sqe','pending_erp')
     ORDER BY a.id DESC LIMIT 1
  `).get(materialId) as ApplicationRow | undefined;
}

function returnedApplicationOf(
  db: Db,
  materialId: number,
  revisionId: number,
  targetMaturity: 'T2' | 'T3',
): ApplicationRow | undefined {
  return db.prepare(`
    SELECT a.*, r.revision_label, pr.revision_label AS production_revision_label
      FROM md_maturity_application a
      LEFT JOIN md_material_revision r ON r.id = a.revision_id
      LEFT JOIN md_material_revision pr ON pr.id = a.production_revision_id
     WHERE a.material_id = ? AND a.revision_id = ? AND a.target_maturity = ?
       AND a.status = 'returned' AND a.flow_version = 'sqe_v2'
     ORDER BY a.id DESC LIMIT 1
  `).get(materialId, revisionId, targetMaturity) as ApplicationRow | undefined;
}

function lastSqeDecisionOf(db: Db, applicationId: number): MaturityApplicationView['lastDecision'] {
  const row = db.prepare(`
    SELECT action, note, decided_by, decided_by_id, decided_at
      FROM md_maturity_sqe_decision
     WHERE application_id = ?
     ORDER BY decided_at DESC, id DESC LIMIT 1
  `).get(applicationId) as {
    action: string; note: string | null; decided_by: string;
    decided_by_id: number; decided_at: string;
  } | undefined;
  if (!row) return null;
  return {
    action: row.action as 'confirm' | 'return',
    note: row.note,
    decidedBy: row.decided_by,
    decidedById: Number(row.decided_by_id),
    decidedAt: row.decided_at,
  };
}

/** 最近一张申请（优先在途）：整机计划要能跟着申请重开，不因办结而消失 */
function latestApplicationIdOf(db: Db, materialId: number, revisionId: number): number | null {
  const row = db.prepare(`
    SELECT id FROM md_maturity_application
     WHERE material_id = ? AND revision_id = ?
     ORDER BY CASE
                WHEN status IN ('pending_sqe','pending_erp') THEN 0
                WHEN status = 'returned' THEN 1
                ELSE 2
              END,
              id DESC
     LIMIT 1
  `).get(materialId, revisionId) as { id: number } | undefined;
  return row ? Number(row.id) : null;
}

function categoryOfRevision(revision: RevisionRow): number {
  return Number(revision.financial_category);
}

function historyOf(db: Db, materialId: number): ApplicationRow[] {
  return db.prepare(`
    SELECT a.*, r.revision_label, pr.revision_label AS production_revision_label
      FROM md_maturity_application a
      LEFT JOIN md_material_revision r ON r.id = a.revision_id
      LEFT JOIN md_material_revision pr ON pr.id = a.production_revision_id
     WHERE a.material_id = ?
     ORDER BY a.id DESC LIMIT 10
  `).all(materialId) as ApplicationRow[];
}

function nextStepOf(
  material: MaterialRow, revision: RevisionRow,
  validation: BindingRow | undefined, production: BindingRow | undefined,
): MaturityNextStep {
  const category = revision.financial_category;
  const label = formalCodeLabel(category);
  const labelInText = formalCodeText(category);
  const trialLabel = trialCodeLabel(category);
  const version = revision.revision_label ?? `#${revision.id}`;
  const maturity = revision.maturity;
  /**
   * 岗位分工依据（说明书 §8 流程表与「谁操作」）：
   * "NPI → 物料管理员核对/新建/换绑生产用途码 → 完成"；"NPI 发起；物料管理员执行 ERP 建号或换绑"。
   * 角色表另写明物料管理员负责"完成确认"。因此建号/换绑/完成确认都不该再折回 NPI 审批；
   * NPI 只在 §9 正式换绑遇到旧业务时做核查处置。
   *
   * step5 O1：办结后不能再让面板提示“建码/换绑”。判据是**版本成熟度 + 本版是否有
   * current 生产绑定**，不是“曾经有过申请”。
   */
  if (maturity === 'T3') {
    return {
      kind: 'done',
      roleLabel: '—',
      action: `已量产（T3）：${label}沿用，不再新建码`,
      detail: `${version} 已是 T3（量产）；按 §8 T2→T3 只确认、不建码，同一版本技术内容不变。`
        + `当前${label} ${production?.erp_code ?? '—'} 绑定在本版；${trialLabel} ${validation?.erp_code ?? '—'} 保留其用途。`,
      versionLabel: version,
    };
  }
  if (maturity === 'T2') {
    if (production && Number(production.revision_id) === Number(revision.id)) {
      return {
        kind: 't3_confirm',
        roleLabel: 'NPI',
        action: `已试产（T2）：${label} ${production.erp_code} 已绑定本版；可发起 T2→T3 待 SQE 确认`,
        detail: `本版已是 T2（试产），当前${label} ${production.erp_code} 绑定 ${version}；`
          + `${trialLabel} ${validation?.erp_code ?? '—'} 仍保留试制用途。`
          + '下一步由 NPI 发起 T2→T3，SQE 确认后只改成熟度标签，沿用当前生产码，不新建码、不换绑。',
        versionLabel: version,
      };
    }
    return {
      kind: 'blocked',
      roleLabel: '物料管理员',
      action: `数据不一致：${version} 已是 T2，但没有本版的当前${label}`,
      detail: `本版成熟度已是 T2，但当前${label} ${production?.erp_code ?? '（无）'} 绑定在 `
        + `${production?.revision_label ?? '其它版本或未建立'}；请先核对绑定与指针，不在本面板继续建码。`,
      versionLabel: version,
    };
  }
  if (production) {
    return {
      kind: 'erp_check',
      roleLabel: '物料管理员',
      action: `核对并换绑${labelInText}到 ${version}（试产）`,
      detail: `当前 ${label} ${production.erp_code} 绑定在 ${production.revision_label ?? `版本 #${production.revision_id}`}；`
        + `按 §8 由物料管理员核对后换绑到 ${version} 并完成确认（T2 生效）。`
        + `若旧版本仍有库存、未完采购/委外/生产业务，先由 NPI 按 §9 核查处置并定责，再由物料管理员切换。`
        + `在此之前 ${version} 仍是 T1，${trialLabel} ${validation?.erp_code ?? '—'} 与已发版本都不变。`,
      versionLabel: version,
    };
  }
  return {
    kind: 'production_code',
    roleLabel: '物料管理员',
    action: `在 ERP 建立${labelInText}并绑定到 ${version}（试产）`,
    detail: `按 §8 由物料管理员核对 ERP 后建立 ${label}、回填 PLM 并完成确认（T2 生效）；`
      + `当前 ${version} 仍是 T1，${trialLabel} ${validation?.erp_code ?? '—'} 与已发技术版本不变。`,
    versionLabel: version,
  };
}

function applicationView(
  db: Db,
  row: ApplicationRow,
  category?: number | null,
  planPending = 0,
): MaturityApplicationView {
  const label = category ? formalCodeLabel(category) : '生产用途码';
  const labelInText = category ? formalCodeText(category) : '生产用途码';
  const version = row.revision_label ?? `#${row.revision_id}`;
  const target = row.target_maturity as 'T2' | 'T3';
  const extraReview = ['pending_sqe','returned'].includes(row.status) ? nativeReview(db,'maturity',row.id) : null;
  const nextStep: MaturityNextStep = extraReview ? {
    kind: 'blocked',roleLabel:extraReview.returned?'NPI':extraReview.roleName,
    action:extraReview.returned?'补充后重新提交':'办理「'+extraReview.name+'」',
    detail:extraReview.returned?extraReview.reason:'请前往流程中心处理当前节点，完成后由 SQE 确认。',
    versionLabel:version,
  } : row.status === 'pending_sqe'
    ? {
      kind: 'sqe_decision',
      roleLabel: 'SQE',
      action: `待 SQE 确认或退回 ${version} 申请 ${target}`,
      detail: `NPI 已对 ${version} 发起 ${row.from_maturity}→${target}；SQE 决策前成熟度仍为 ${row.from_maturity}，`
        + 'ERP 码与绑定均不变。',
      versionLabel: version,
    }
    : row.status === 'returned'
    ? {
      kind: 'sqe_decision',
      roleLabel: 'NPI',
      action: `SQE 已退回：处理意见后重新提交 ${target}`,
      detail: `该申请保留原 id，成熟度仍为 ${row.from_maturity}。NPI 按 SQE 退回说明处理完毕后，`
        + '可对同一版本、同一目标再次提交；重新提交后仍需 SQE 确认。',
      versionLabel: version,
    }
    : row.status === 'cancelled'
    ? {
      kind: 'done',
      roleLabel: '—',
      action: '已取消：未改成熟度、未动两码',
      detail: `该申请已取消，${version} 的成熟度、试制/验证码与正式/生产码都保持原值；需要时重新发起。`,
      versionLabel: version,
    }
    : row.status === 'completed'
    ? {
      kind: 'done',
      roleLabel: '—',
      action: target === 'T3'
        ? `已办结：${version} 已由 SQE 确认量产（T3）`
        : `已办结：${row.production_code ?? label} 已绑定 ${version}，成熟度 T2 已生效`,
      detail: target === 'T3'
        ? `SQE 已确认 ${version} 由 T2 升 T3；沿用当前${label} ${row.production_code ?? '—'}，未新建码或换绑。`
        : `该申请已办结：${version} 生效 T2，${label} ${row.production_code ?? '—'} 为当前绑定；`
          + '如需转量产，须另行发起 T2→T3 并等待 SQE 确认。',
      versionLabel: version,
    }
    : target === 'T3'
    ? {
      kind: 'blocked',
      roleLabel: 'SQE',
      action: `T3 申请状态异常：${row.status}`,
      detail: 'T2→T3 只能由 SQE 确认办结，不能进入 ERP 建码或换绑节点。',
      versionLabel: version,
    }
    : planPending > 0
      ? {
        kind: 'blocked',
        roleLabel: 'NPI / 物料管理员',
        action: `先办结整机子件 ${planPending} 项，再建${labelInText}/换绑`,
        detail: `本申请已带出整机子件计划，仍有 ${planPending} 项待处理（待升/已在途/阻碍）：`
          + `父项不得提前建码或换绑；子件从本申请的「整机子件计划」领取办理，完成后自动放行。`,
        versionLabel: version,
      }
      : row.next_node === 'erp_check'
      ? {
        kind: 'erp_check',
        roleLabel: '物料管理员',
        action: `核对并换绑${labelInText}到 ${version}（试产）`,
        detail: `当前 ${label} ${row.production_code ?? '—'} 绑定在 ${row.production_revision_label ?? '—'}；`
          + `按 §8 由物料管理员核对后换绑并完成确认（T2 生效）；旧版本若仍有库存或未完采购/委外/生产业务，先由 NPI 按 §9 核查处置。`,
        versionLabel: version,
      }
      : {
        kind: 'production_code',
        roleLabel: '物料管理员',
        action: `在 ERP 建立${labelInText}并绑定到 ${version}（试产）`,
        detail: `当前缺 ${label}；按 §8 由物料管理员核对 ERP 后建立/回填并完成确认（T2 生效）。`
          + `申请期间 ${version} 仍是 T1，${category ? trialCodeLabel(category) : '验证码'} ${row.validation_code ?? '—'} 与已发版本不变。`,
        versionLabel: version,
      };
  return {
    id: row.id,
    requestNo: `MAT-${String(row.id).padStart(4, '0')}`,
    materialId: row.material_id,
    revisionId: row.revision_id,
    revisionLabel: row.revision_label,
    fromMaturity: row.from_maturity,
    toMaturity: row.to_maturity,
    targetMaturity: row.target_maturity,
    status: row.status,
    statusLabel: extraReview ? extraReview.name+(extraReview.returned?'已退回':'待办理') : row.status === 'pending_sqe'
      ? '待 SQE 确认'
      : row.status === 'pending_erp'
        ? '待物料管理员核对 ERP'
        : row.status === 'returned'
          ? 'SQE 已退回'
          : row.status === 'cancelled' ? '已取消' : '已完成',
    nextNode: row.next_node,
    flowVersion: row.flow_version,
    nextStep,
    validationCode: row.validation_code,
    productionCode: row.production_code,
    requestedBy: row.requested_by,
    requestedById: row.requested_by_id,
    requestedAt: row.requested_at,
    note: row.note,
    lastOpenedAt: row.last_opened_at,
    lastDecision: lastSqeDecisionOf(db, row.id),
  };
}

function checksOf(
  db: Db,
  material: MaterialRow,
  revision: RevisionRow,
  validation: BindingRow | undefined,
  production: BindingRow | undefined,
  children: ChildMaturity[],
  openRelease: { request_no: string; status: string } | undefined,
  pendingSwitch: { id: number } | undefined,
  planView: ChildPlanView | null,
): MaturityCheck[] {
  const version = revision.revision_label ?? `#${revision.id}`;
  const category = revision.financial_category;
  const dual = isDualCodeCategory(category);
  const trialLabel = trialCodeLabel(category);
  const maturityIndependent = revision.maturity === 'T2';
  const checks: MaturityCheck[] = [];
  checks.push({
    code: 'material-published',
    label: '物料已发布',
    ok: material.status === 'published',
    detail: material.status === 'published' ? `${material.plm_no ?? ''} · 已发布` : `物料状态是 ${material.status}`,
  });
  checks.push({
    code: 'revision-published',
    label: '版本已发布',
    ok: revision.status === 'published',
    detail: `${version} · ${STATUS_LABEL[revision.status] ?? revision.status}`,
  });
  /**
   * step5 O1：标签不能再写死“当前成熟度 T1”。
   * 办结后版本已是 T2，旧写法会显示“当前成熟度 T1：T2 → T2”自相矛盾。
   */
  checks.push({
    code: 'maturity-t1',
    label: `当前成熟度 ${revision.maturity ?? '缺失'}`,
    ok: revision.maturity === 'T1' || revision.maturity === 'T2',
    detail: revision.maturity === 'T1'
      ? 'T1 → T2'
      : revision.maturity === 'T2'
        ? '已是 T2（试产）：可发起 T2→T3，由 SQE 确认后生效'
        : revision.maturity === 'T3'
          ? '已是 T3（量产）：不再升 T 阶段，不新建码'
          : '缺成熟度，不能发起 T1→T2',
  });
  checks.push({
    code: 'category',
    label: '适用 T 体系',
    ok: category >= 2 && category <= 10,
    detail: CATEGORY_LABEL[category]
      ?? (category >= 2 && category <= 10
        ? `${category} 类：按本版成熟度独立办理；T1→T2 由物料管理员核实实际可用生产码`
        : `${category} 类不适用`),
  });
  if (dual) {
     
    const summary = planView?.summary ?? { total: 0, satisfied: 0, notApplicable: 0, toRaise: 0, inFlight: 0, blocked: 0, pending: 0 };
    const draft = planView?.draft ?? true;
    if (revision.maturity === 'T1') checks.push({
      code: 'child-plan',
      label: '整机子件计划',
      ok: draft ? true : summary.pending === 0,
      detail: draft
        ? (planView?.note ?? '发起后按冻结 BOM 生成子件任务')
          + (summary.total > 0
            ? `；预演 ${summary.total} 项：待升 ${summary.toRaise}、已在途 ${summary.inFlight}、阻碍 ${summary.blocked}、已满足 ${summary.satisfied}、不适用 ${summary.notApplicable}`
            : '')
        : summary.pending === 0
          ? `整机子件已完成（${summary.total} 项：待升 0、阻碍 0）`
          : `待处理子件 ${summary.pending} 项（待升 ${summary.toRaise}、已在途 ${summary.inFlight}、阻碍 ${summary.blocked}）：父项不得提前放行`,
    });
  } else {
     
    checks.push({
      code: 'bom-scope',
      label: '普通物料 BOM 口径',
      ok: true,
      detail: children.length === 0
        ? '该版本没有 BOM 行；成熟度按本版本自身事实办理'
        : `有 ${children.length} 行子项；普通 3 类按本版本成熟度独立办理，子件版本/成熟度不随本流程自动修改`,
    });
  }
  checks.push({
    code: 'validation-code',
    label: `当前${trialLabel}`,
    ok: Boolean(validation),
    detail: validation
      ? `${validation.erp_code}（${validation.revision_label ?? `#${validation.revision_id}`}）`
      : dual
        ? '缺当前试制码：先在 ERP 建立试制码并回填 PLM（T1）'
        : '缺当前验证料号（3 码），先完成首次 ERP 发号/绑定',
  });
  checks.push({
    code: 'validation-binding',
    label: maturityIndependent ? `${trialLabel}独立于技术版` : `${trialLabel}绑定所选版本`,
    ok: maturityIndependent || Boolean(validation && validation.revision_id === revision.id),
    detail: maturityIndependent
      ? `当前${trialLabel} ${validation?.erp_code ?? '—'} 绑定 ${validation?.revision_label ?? '其它版本或无绑定'}；`
        + '成熟度独立于研发技术版，T2→T3 以当前生产码绑定所选 T2 版本为准，不要求验证码仍绑定该版，也不换绑验证码'
      : validation
        ? `当前${trialLabel}绑定 ${validation.revision_label ?? `#${validation.revision_id}`}，所选 ${version}`
        : `没有可核对的${trialLabel}绑定`,
  });
  if (maturityIndependent) {
    const productionOnThisRevision = Boolean(production && production.revision_id === revision.id);
    checks.push({
      code: 'production-binding',
      label: `当前${formalCodeLabel(category)}绑定 T2 版本`,
      ok: productionOnThisRevision,
      detail: productionOnThisRevision
        ? `当前${formalCodeLabel(category)} ${production!.erp_code} 绑定所选 ${version}，可发起 T2→T3`
        : `当前没有绑定本版的${formalCodeLabel(category)}（现有 ${production?.erp_code ?? '无'} 在 `
          + `${production?.revision_label ?? '其它版本或未建立'}）；历史或已失效生产版不得升阶`,
    });
  }
  checks.push({
    code: 'validation-active',
    label: `${trialLabel}可用`,
    ok: Boolean(validation && validation.identity_status === 'active'),
    detail: validation ? `ERP 身份状态 ${validation.identity_status}` : `没有${trialLabel}身份`,
  });
  checks.push({
    code: 'production-active',
    label: `${formalCodeLabel(category)}身份`,
    ok: !production || production.identity_status === 'active',
    detail: production ? `ERP 身份状态 ${production.identity_status}` : '未建立（不阻断，下一节点处理）',
  });
  checks.push({
    code: 'release-inflight',
    label: '无在审发布',
    ok: !openRelease,
    detail: openRelease ? `有在审发布申请 ${openRelease.request_no}（${openRelease.status}），先办结再发起成熟度申请` : '没有在审发布申请',
  });
  checks.push({
    code: 'switch-inflight',
    label: '无在途换绑',
    ok: !pendingSwitch,
    detail: pendingSwitch ? `有在途生产换绑 #${pendingSwitch.id}，先办结` : '没有在途生产换绑',
  });
   
  const erpGate = parentErpGateOf(db, Number(material.id));
  checks.push({
    code: 'erp-sync-window',
    label: '无未完成的父 BOM 同步',
    ok: !erpGate.blocked,
    detail: erpGate.blocked
      ? `${erpGate.pendingCount} 项父 BOM 待读回一致（${erpGate.pending.map((task) => task.taskNo ?? '—').join('、')}）：`
        + '按 G04，必要任务全部核对成功前不放行新的 ERP 业务'
      : '没有待读回的父 BOM',
  });
  // 生产码缺失不是阻断项：下一步就是让物料管理员建立/绑定
  checks.push({
    code: 'production-code',
    label: dual ? '正式码' : '生产用途码',
    ok: true,
    detail: production
      ? `${production.erp_code}（当前绑定 ${production.revision_label ?? `#${production.revision_id}`}）`
      : '未建立：发起后由物料管理员核对 ERP 并建立/绑定',
  });
  return checks;
}

export type PendingMaturityRef = {
  applicationId: number;
  requestNo: string;
  revisionId: number;
  revisionLabel: string | null;
  nextNode: string;
};

 
export function pendingMaturityOf(db: Db, materialId: number): PendingMaturityRef | null {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'md_maturity_application'").get();
  if (!hasTable) return null;
  const row = db.prepare(`
    SELECT a.id, a.revision_id, a.next_node, r.revision_label
      FROM md_maturity_application a
      LEFT JOIN md_material_revision r ON r.id = a.revision_id
     WHERE a.material_id = ? AND a.status IN ('pending_sqe','pending_erp')
     ORDER BY a.id DESC LIMIT 1
  `).get(materialId) as { id: number; revision_id: number; next_node: string; revision_label: string | null } | undefined;
  if (!row) return null;
  return {
    applicationId: Number(row.id),
    requestNo: `MAT-${String(row.id).padStart(4, '0')}`,
    revisionId: Number(row.revision_id),
    revisionLabel: row.revision_label ?? null,
    nextNode: String(row.next_node),
  };
}

/** 发布与重提共用一句话，避免两处口径不一致 */
export function pendingMaturityMessage(ref: PendingMaturityRef): string {
  return `该物料有在途成熟度申请 ${ref.requestNo}（${ref.revisionLabel ?? '当前版本'} 试产 T1→T2，未办结）：`
    + `同一物料同时只允许一个会改变发布或成熟度的在途流程（F27），先办结该申请再提交发布；草稿可继续维护`;
}

/** 列表/整批报错用的短句：长规则放 hint，短句放第一行 */
export function pendingMaturityBrief(ref: PendingMaturityRef): string {
  return `在途成熟度申请 ${ref.requestNo} 未办结（F27）`;
}

export function maturityViewOf(db: Db, materialId: number, revisionId?: number | null): MaturityView {
  const material = materialOf(db, materialId);
  let revision: RevisionRow;
  if (revisionId) {
    revision = revisionOf(db, materialId, revisionId);
  } else {
    const latest = latestPublishedOf(db, materialId);
    if (!latest) throw AppError.conflict('该物料还没有已发布版本，不能发起成熟度申请');
    revision = latest;
  }
  const validation = currentBindingOf(db, materialId, 'validation');
  const production = currentBindingOf(db, materialId, 'production');
  const children = childMaturitiesOf(db, revision.id);
  const openRelease = openReleaseOf(db, materialId);
  const pendingSwitch = pendingSwitchOf(db, materialId);
  const openApplication = openApplicationOf(db, materialId);
  const expectedTarget = revision.maturity === 'T1'
    ? 'T2'
    : revision.maturity === 'T2' ? 'T3' : null;
  const returnedApplication = expectedTarget
    ? returnedApplicationOf(db, materialId, revision.id, expectedTarget)
    : undefined;
  const application = openApplication?.revision_id === revision.id
    ? openApplication
    : returnedApplication;
  /**
   * step7：整机计划。发起前用预演（不写库），发起后读库内计划；
   * 办结后仍保留最近一张申请的计划，便于回看整机子件是怎么完成的。
   */
  let childPlan: ChildPlanView | null = null;
  if (isDualCodeCategory(categoryOfRevision(revision))) {
    const latestAppId = application
      ? Number(application.id)
      : latestApplicationIdOf(db, materialId, revision.id);
    childPlan = latestAppId
      ? childPlanOf(db, latestAppId)
      : draftPlanOf(db, materialId, revision.id);
  }
  const checks = checksOf(db, material, revision, validation, production, children, openRelease, pendingSwitch, childPlan);
  const blockedReasons = checks.filter((check) => !check.ok).map((check) => `${check.label}：${check.detail}`);
  if (openApplication && openApplication.revision_id !== revision.id) {
    blockedReasons.push(`该物料已有在途成熟度申请 ${`MAT-${String(openApplication.id).padStart(4, '0')}`}（版本 ${openApplication.revision_label ?? `#${openApplication.revision_id}`}）`);
  }
  const category = revision.financial_category;
  const dual = isDualCodeCategory(category);
  const trialLabel = trialCodeLabel(category);
  const formalLabel = formalCodeLabel(category);
  const productionOnThisRevision = Boolean(production && Number(production.revision_id) === Number(revision.id));
  /**
   * 面板状态：直接由**成熟度 + 本版是否有 current 生产绑定**得出。
   * step5 O1 的根因是面板用“有没有申请”推断，办结后申请消失，面板又回到“该建码了”。
   */
  const state: MaturityView['state'] = revision.maturity === 'T3'
    ? 't3'
    : revision.maturity === 'T2'
      ? (productionOnThisRevision ? 't2' : 'inconsistent')
      : 't1';
  const t3Reasons: string[] = [];
  if (revision.maturity !== 'T2') {
    t3Reasons.push(revision.maturity === 'T3' ? '本版已是 T3（量产）' : `本版成熟度是 ${revision.maturity ?? '缺失'}，只有 T2 才能确认转 T3`);
  }
  if (!productionOnThisRevision) {
    t3Reasons.push(`本版没有当前${formalLabel}绑定（当前 ${production?.erp_code ?? '无'} 在 ${production?.revision_label ?? '其它版本'}）`);
  }
  if (openApplication && openApplication.target_maturity !== 'T3') {
    t3Reasons.push(`有在途成熟度申请 ${`MAT-${String(openApplication.id).padStart(4, '0')}`}，先办结`);
  }
  if (openRelease) t3Reasons.push(`有在审发布申请 ${openRelease.request_no}`);
  if (pendingSwitch) t3Reasons.push(`有在途换绑 #${pendingSwitch.id}`);
   
  const belowT3 = revision.maturity === 'T2' && dual ? tSystemBelow(db, revision.id, 'T3') : [];
  if (belowT3.length > 0) {
    t3Reasons.push(`整机 T3 需子件先达 T3：${belowT3.map((item) => `${item.plmNo ?? '—'}/${item.revisionLabel ?? '—'}（${item.maturity ?? '无成熟度'}）`).join('、')}`);
  }
  const childBlockers = belowT3.map((item) => ({
    materialId: item.materialId,
    revisionId: item.revisionId,
    plmNo: item.plmNo,
    revisionLabel: item.revisionLabel,
    maturity: item.maturity,
    category: item.category,
    nextAction: item.maturity === 'T2'
      ? '先在子件自身版本发起 T2→T3，并由 SQE 确认'
      : item.maturity === 'T1'
        ? '先完成子件 T1→T2（含 ERP 建码），再发起 T2→T3'
        : '先补齐子件成熟度（T1→T2 含 ERP 建码），再发起 T2→T3',
  }));
  const t3Confirm = db.prepare('SELECT confirmed_at, confirmed_by, production_code FROM md_maturity_confirm WHERE material_id = ? AND revision_id = ?')
    .get(materialId, revision.id) as { confirmed_at: string; confirmed_by: string; production_code: string | null } | undefined;
  return {
    material: {
      id: material.id,
      plmNo: material.plm_no,
      name: material.mat_name,
      status: material.status,
      financialCategory: category,
      engineeringTypeId: material.engineering_type_id,
    },
    revision: {
      id: revision.id,
      label: revision.revision_label,
      status: revision.status,
      maturity: revision.maturity,
      spec: revision.spec,
      unit: revision.unit,
      supply: revision.supply,
      categoryPath: revision.category_path_text,
    },
    currentValidation: validation ? {
      code: validation.erp_code,
      identityId: validation.identity_id,
      revisionId: validation.revision_id,
      revisionLabel: validation.revision_label,
      validFrom: validation.valid_from,
      createdBy: validation.created_by,
    } : null,
    currentProduction: production ? {
      code: production.erp_code,
      identityId: production.identity_id,
      revisionId: production.revision_id,
      revisionLabel: production.revision_label,
      validFrom: production.valid_from,
      createdBy: production.created_by,
    } : null,
    labels: {
      trial: trialLabel,
      formal: dual ? formalLabel : '生产用途码',
      erpRule: dual
        ? `两码沿用本物料财务前缀 ${category}，ERP 名称分别加“（试制版）”“（正式版）”；PLM 主体名称不变`
        : category === 3
          ? '3 类：T1 验证码（3 前缀），T2 起生产码（1 前缀），ERP 名称不加后缀'
          : `${category} 类：物管核实实际码；不套用 3 类的 3/1 码型或 5/10 类的双码后缀规则`,
    },
    codes: {
      trial: validation ? {
        code: validation.erp_code,
        label: trialLabel,
        erpName: erpNameFor(material.mat_name, category, 'T1'),
        purpose: 'validation',
        usageLabel: trialLabel,
        identityId: validation.identity_id,
        identityStatus: validation.identity_status,
        revisionId: validation.revision_id,
        revisionLabel: validation.revision_label,
        validFrom: validation.valid_from,
        createdBy: validation.created_by,
      } : null,
      formal: production ? {
        code: production.erp_code,
        label: formalLabel,
        erpName: erpNameFor(material.mat_name, category, 'T2'),
        purpose: 'production',
        usageLabel: formalLabel,
        identityId: production.identity_id,
        identityStatus: production.identity_status,
        revisionId: production.revision_id,
        revisionLabel: production.revision_label,
        validFrom: production.valid_from,
        createdBy: production.created_by,
      } : null,
    },
    bindingHistory: bindingHistoryOf(db, materialId, material.mat_name, category),
    state,
    t3: {
      canConfirm: state === 't2' && t3Reasons.length === 0,
      reasons: t3Reasons,
      confirmedAt: t3Confirm?.confirmed_at ?? null,
      childBlockers,
    },
    childPlan,
    erpSync: {
      // 本物料作为子件：本次切换（首次建码）的同步状态；没有首次建码就是“不适用”
      asChild: (() => {
        const latest = db.prepare(`
          SELECT application_id FROM md_first_code
           WHERE material_id = ? AND status = 'completed'
           ORDER BY id DESC LIMIT 1
        `).get(materialId) as { application_id: number } | undefined;
        return latest ? switchReleaseOf(db, Number(latest.application_id)) : null;
      })(),
      // 本物料作为父项：未读回一致的父 BOM（会挡新业务）
      asParent: parentErpGateOf(db, materialId),
    },
    checks,
    canInitiate: checks.every((check) => check.ok) && !openApplication,
    blockedReasons,
    nextStep: (() => {
      const base = nextStepOf(material, revision, validation, production);
      /**
       * 父件 T2 想转 T3 时，先把“哪颗子件还没到 T3”变成可执行的下一步，
       * 不能只提示“发起 T2→T3”然后必然 409（T 的 F1）。
       */
      if (!application && dual && revision.maturity === 'T2' && childBlockers.length > 0) {
        return {
          kind: 'blocked' as const,
          roleLabel: 'NPI / 子件维护人',
          action: `先办结整机子件 T3 ${childBlockers.length} 项，再申请转量产`,
          detail: childBlockers
            .map((item) => `${item.plmNo ?? '—'}/${item.revisionLabel ?? '—'} 当前 ${item.maturity ?? '无成熟度'}：${item.nextAction}`)
            .join('；'),
          versionLabel: revision.revision_label ?? `#${revision.id}`,
        };
      }
      /**
       * 整机计划未完成时，父项的“建码/换绑”不是当前动作：先给出等待/办理子件的下一步，
       * 避免面板提示“去建码”但服务端必然 409（step6 的 O1 同类问题）。
       */
      if (childPlan && childPlan.applicationId && childPlan.summary.pending > 0 && revision.maturity === 'T1') {
        return {
          kind: 'blocked' as const,
          roleLabel: 'NPI / 物料管理员',
          action: `先办结整机子件 ${childPlan.summary.pending} 项，再建${formalCodeText(category)}/换绑`,
          detail: `${childPlan.note}；子件任务从本申请的「整机子件计划」领取，`
            + '子件各自走 T1→T2 与 ERP 建码，完成后本项自动放行。',
          versionLabel: revision.revision_label ?? `#${revision.id}`,
        };
      }
      return base;
    })(),
    application: application ? applicationView(db, application, category, childPlan?.summary.pending ?? 0) : null,
    history: historyOf(db, materialId).map((row) => applicationView(db, row, category)),
  };
}

const createInput = z.object({
  revisionId: z.number().int().positive(),
  targetMaturity: z.enum(['T2', 'T3']).optional(),
  /** 兼容旧调用；新前端只发 targetMaturity */
  target: z.enum(['T2', 'T3']).optional(),
  note: z.string().trim().max(500).nullish(),
  /** 由整机子件任务带出的申请：记录父申请，便于管理员在队列里看见来源 */
  parentApplicationId: z.number().int().positive().nullish(),
});

import { bindNative, nativeReview } from '../flow-center/model';

export function createMaturityApplication(
  db: Db,
  actor: MaturityActor,
  materialId: number,
  input: unknown,
) {
  const parsed = createInput.safeParse(input);
  if (!parsed.success) {
    throw AppError.badRequest('成熟度申请参数不合法：targetMaturity 只能是 T2 或 T3，版本 id 必须为正整数');
  }
  const { revisionId, note, parentApplicationId } = parsed.data;
  const targetMaturity = parsed.data.targetMaturity ?? parsed.data.target;
  if (!targetMaturity) {
    throw AppError.badRequest('缺少 targetMaturity：只能选择 T2 或 T3');
  }
  const view = maturityViewOf(db, materialId, revisionId);
  const openApplication = openApplicationOf(db, materialId);

  if (openApplication) {
    if (openApplication.revision_id === revisionId
      && openApplication.target_maturity === targetMaturity) {
      return { already: true, resubmitted: false, ...view };
    }
    throw AppError.conflict(
      `该物料已有在途成熟度申请 MAT-${String(openApplication.id).padStart(4, '0')}`
      + `（版本 ${openApplication.revision_label ?? `#${openApplication.revision_id}`}）；`
      + '同一物料同时只允许一张 pending_sqe/pending_erp 申请，先办结或退回后再发起',
    );
  }

   
  assertErpSyncGateOpen(db, materialId, 'maturity-application');

  const expectedFrom = targetMaturity === 'T2' ? 'T1' : 'T2';
  if (view.revision.maturity !== expectedFrom) {
    throw AppError.conflict(
      `${targetMaturity === 'T2' ? 'T1→T2' : 'T2→T3'} 申请要求当前成熟度 ${expectedFrom}，`
      + `所选版本 ${view.revision.label ?? `#${revisionId}`} 当前为 ${view.revision.maturity ?? '缺失'}`,
    );
  }
  if (!view.canInitiate || (targetMaturity === 'T3' && !view.t3.canConfirm)) {
    const reasons = [
      ...view.checks.filter((check) => !check.ok).map((check) => ({ field: check.code, message: `${check.label}：${check.detail}` })),
      ...(targetMaturity === 'T3'
        ? view.t3.reasons.map((reason, index) => ({ field: `t3:${index}`, message: reason }))
        : []),
    ];
    throw AppError.conflict(
      `当前不满足发起 ${expectedFrom}→${targetMaturity} 申请的条件`,
      reasons,
    );
  }

  const at = now();
  const validation = currentBindingOf(db, materialId, 'validation');
  const production = currentBindingOf(db, materialId, 'production');
  const returned = returnedApplicationOf(db, materialId, revisionId, targetMaturity);

  let insertedId = 0;
  try {
    db.transaction(() => {
      if (returned) {
        insertedId = Number(returned.id);
        const updated = db.prepare(`
          UPDATE md_maturity_application
             SET status = 'pending_sqe', next_node = 'sqe_decision',
                 validation_identity_id = ?, validation_code = ?, validation_revision_id = ?,
                 production_identity_id = ?, production_code = ?, production_revision_id = ?,
                 requested_by = ?, requested_by_id = ?, requested_at = ?, note = ?,
                 last_opened_at = ?, updated_at = ?, parent_application_id = ?,
                 flow_version = 'sqe_v2'
           WHERE id = ? AND status = 'returned'
        `).run(
          validation?.identity_id ?? null, validation?.erp_code ?? null, validation?.revision_id ?? null,
          production?.identity_id ?? null, production?.erp_code ?? null, production?.revision_id ?? null,
          actor.username, actor.userId, at, note?.trim() || null, at, at, parentApplicationId ?? returned.parent_application_id,
          insertedId,
        );
        if (Number(updated.changes) !== 1) throw new Error('RETURNED_APPLICATION_ALREADY_RESUBMITTED');
        bindNative(db,'maturity',insertedId,actor,[view.material.plmNo,expectedFrom+'→'+targetMaturity].join(' '),note?.trim() ?? '',true);
        // T3 不生成子件计划：计划只服务 T1→T2 的建码/换绑，T3 前置按子件成熟度实时判断。
        if (isDualCodeCategory(view.material.financialCategory) && targetMaturity === 'T2') {
          createChildPlan(db, insertedId, materialId, revisionId, view.material.plmNo, actor);
        }
        audit(db, {
          entity_type: 'material_maturity_application',
          entity_id: insertedId,
          action: 'resubmit',
          before_value: { status: 'returned', target: targetMaturity, revisionId },
          after_value: { status: 'pending_sqe', nextNode: 'sqe_decision', target: targetMaturity },
          operator: actor.username,
          entry_point: 'maturity-application',
          reason: note?.trim() || `NPI 重新提交 ${expectedFrom}→${targetMaturity} 申请`,
        });
        return;
      }
      const info = db.prepare(`
        INSERT INTO md_maturity_application
          (material_id, revision_id, from_maturity, to_maturity, target_maturity, status, next_node, flow_version,
           validation_identity_id, validation_code, validation_revision_id,
           production_identity_id, production_code, production_revision_id,
           requested_by, requested_by_id, requested_at, note, last_opened_at, created_at, updated_at,
           parent_application_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        materialId, revisionId, expectedFrom, targetMaturity, targetMaturity, 'pending_sqe', 'sqe_decision', 'sqe_v2',
        validation?.identity_id ?? null, validation?.erp_code ?? null, validation?.revision_id ?? null,
        production?.identity_id ?? null, production?.erp_code ?? null, production?.revision_id ?? null,
        actor.username, actor.userId, at, note?.trim() || null, at, at, at,
        parentApplicationId ?? null,
      );
      insertedId = Number(info.lastInsertRowid);
      bindNative(db,'maturity',insertedId,actor,[view.material.plmNo,expectedFrom+'→'+targetMaturity].join(' '),note?.trim() ?? '');
       
      // 只有 5/10 类才是“整机”；3 类沿用无子项规则，不生成空计划（否则首次建码会多一条无意义检查）。
      if (isDualCodeCategory(view.material.financialCategory) && targetMaturity === 'T2') {
        createChildPlan(db, insertedId, materialId, revisionId, view.material.plmNo, actor);
      }
      audit(db, {
        entity_type: 'material_maturity_application',
        entity_id: insertedId,
        action: 'create',
        before_value: { maturity: expectedFrom, revisionId },
        after_value: {
          maturity: expectedFrom, target: targetMaturity, status: 'pending_sqe', nextNode: 'sqe_decision',
          flowVersion: 'sqe_v2',
          validationCode: validation?.erp_code ?? null, productionCode: production?.erp_code ?? null,
        },
        operator: actor.username,
        entry_point: 'maturity-application',
        reason: note?.trim() || `NPI 发起 ${expectedFrom}→${targetMaturity} 申请，待 SQE 确认`,
      });
    })();
  } catch (error) {
    // 并发下唯一索引兜底：同一物料只保留一张在途申请，重复请求返回原单
    const code = String((error as { code?: string }).code ?? '');
    const message = String(error);
    if (code.includes('SQLITE_CONSTRAINT') || message.includes('UNIQUE')
      || message.includes('RETURNED_APPLICATION_ALREADY_RESUBMITTED')) {
      const existing = openApplicationOf(db, materialId);
      if (existing && existing.revision_id === revisionId && existing.target_maturity === targetMaturity) {
        return { already: true, resubmitted: false, ...maturityViewOf(db, materialId, revisionId) };
      }
    }
    throw error;
  }

  const after = maturityViewOf(db, materialId, revisionId);
  return { already: false, resubmitted: Boolean(returned), ...after, insertedId };
}
