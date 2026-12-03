import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { audit } from '../material-md/audit';
import { maturityViewOf } from './service';
import { firstCodeSummaryOf } from '../material-switch/first-code';
import { childPlanReadinessOf } from './child-plan';
import { formalCodeLabel, formalCodeText, trialCodeLabel } from '../../../shared/erp-code-rule';

/**
 * MATURITY-01 第二段：物料管理员对 NPI 试产申请做**人工 ERP 核对记录**。
 *
 * 本段只记录核对事实：
 * - 不把版本写成 T2、不建/切生产码、不写 ERP、不换绑；
 * - 核对可多次（先无依据记待核，补齐依据后再核对），每次留办理人、业务时点、
 *   系统写入时点、依据与结论；
 * - `request_key` 由一次弹窗生成，重复点击/重试返回同一条，不重复落记录；
 * - 只允许**角色**具备 `erp.confirm` 的账号（不因 isAdmin 放行）。
 */

export type ErpCheckActor = { userId: number; username: string };

type ApplicationRow = {
  id: number; material_id: number; revision_id: number; status: string; next_node: string;
  validation_code: string | null; production_code: string | null;
  requested_by: string; requested_at: string;
  plm_no: string | null; mat_name: string; revision_label: string | null;
  maturity: string | null; financial_category: number; revision_seq: number;
  parent_application_id: number | null; parent_plm_no: string | null; parent_name: string | null;
};

type CheckRow = {
  id: number; application_id: number; material_id: number; revision_id: number;
  request_key: string; category: number; validation_code: string | null;
  validation_ok: number; production_state: 'missing' | 'existing';
  production_code: string | null; production_revision_id: number | null;
  result: 'verified' | 'pending_evidence' | 'mismatch';
  basis: string | null; note: string | null;
  business_at: string; checked_by: string; checked_by_id: number; checked_at: string;
};

export type ErpCheckNextStep = {
  roleLabel: string; action: string; detail: string; versionLabel: string | null;
};

export type ErpCheckView = {
  id: number; applicationId: number; materialId: number; revisionId: number;
  requestKey: string; category: number; categoryLabel: string; codeLabel: string;
  validationCode: string | null; validationOk: boolean;
  productionState: 'missing' | 'existing'; productionLabel: string; productionCode: string | null;
  result: 'verified' | 'pending_evidence' | 'mismatch'; resultLabel: string;
  basis: string | null; note: string | null;
  businessAt: string; checkedBy: string; checkedById: number; checkedAt: string;
  nextStep: ErpCheckNextStep;
};

export type ErpQueueItem = {
  applicationId: number; requestNo: string;
  materialId: number; plmNo: string | null; name: string;
  category: number; categoryLabel: string; codeLabel: string;
  revisionId: number; revisionLabel: string | null; maturity: string | null;
  requestedBy: string; requestedAt: string;
  validationCode: string | null;
  productionState: 'missing' | 'existing'; productionCode: string | null;
  latestCheck: ErpCheckView | null; checkCount: number;
  /** step7：来自哪张整机申请（子件任务带出的申请才非空） */
  parentApplication: { id: number; requestNo: string; plmNo: string | null; name: string } | null;
  conflicts: string[]; canRecord: boolean;
  nextStep: ErpCheckNextStep;
  /** 首次建码入口摘要（3 类建 1 码 / 5/10 类建正式码；从未有生产用途码时才 available） */
  firstCode: {
    available: boolean;
    reason: string | null;
    existingProduction: { code: string | null; identityId: number | null; bindingId: number | null; source: string } | null;
    localIdentities: number;
    erpProductionCount: number;
    codeLabel: string;
    dual: boolean;
    result: unknown;
  };
};

const CATEGORY_LABEL: Record<number, string> = { 3: '3 类研发', 5: '5 类产成品', 10: '10 类半成品' };
const RESULT_LABEL: Record<string, string> = {
  verified: '核对一致', pending_evidence: '待补依据', mismatch: '有差异',
};

function categoryLabel(category: number): string {
  return CATEGORY_LABEL[category] ?? `${category} 类`;
}

function codeLabel(category: number): string {
  return formalCodeLabel(category);
}

function applicationRows(db: Db): ApplicationRow[] {
  return db.prepare(`
    SELECT a.id, a.material_id, a.revision_id, a.status, a.next_node,
           a.validation_code, a.production_code, a.requested_by, a.requested_at,
           a.parent_application_id,
           m.plm_no, m.mat_name,
           pm.plm_no AS parent_plm_no, pm.mat_name AS parent_name,
           r.revision_label, r.maturity, r.financial_category, r.revision_seq
      FROM md_maturity_application a
      JOIN md_material m ON m.id = a.material_id
      LEFT JOIN md_maturity_application pa ON pa.id = a.parent_application_id
      LEFT JOIN md_material pm ON pm.id = pa.material_id
      JOIN md_material_revision r ON r.id = a.revision_id
     WHERE a.status = 'pending_erp'
     ORDER BY a.requested_at, a.id
  `).all() as ApplicationRow[];
}

function applicationById(db: Db, applicationId: number): ApplicationRow | undefined {
  return db.prepare(`
    SELECT a.id, a.material_id, a.revision_id, a.status, a.next_node,
           a.validation_code, a.production_code, a.requested_by, a.requested_at,
           a.parent_application_id,
           m.plm_no, m.mat_name,
           pm.plm_no AS parent_plm_no, pm.mat_name AS parent_name,
           r.revision_label, r.maturity, r.financial_category, r.revision_seq
      FROM md_maturity_application a
      JOIN md_material m ON m.id = a.material_id
      LEFT JOIN md_maturity_application pa ON pa.id = a.parent_application_id
      LEFT JOIN md_material pm ON pm.id = pa.material_id
      JOIN md_material_revision r ON r.id = a.revision_id
     WHERE a.id = ?
  `).get(applicationId) as ApplicationRow | undefined;
}

function latestCheckOf(db: Db, applicationId: number): CheckRow | undefined {
  return db.prepare('SELECT * FROM md_maturity_erp_check WHERE application_id = ? ORDER BY id DESC LIMIT 1')
    .get(applicationId) as CheckRow | undefined;
}

function checksOf(db: Db, applicationId: number): CheckRow[] {
  return db.prepare('SELECT * FROM md_maturity_erp_check WHERE application_id = ? ORDER BY id DESC')
    .all(applicationId) as CheckRow[];
}

function checkCountOf(db: Db, applicationId: number): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM md_maturity_erp_check WHERE application_id = ?')
    .get(applicationId) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function newerPublishedOf(db: Db, materialId: number, revisionSeq: number) {
  return db.prepare(`
    SELECT revision_label, revision_seq FROM md_material_revision
     WHERE material_id = ? AND status = 'published' AND revision_seq > ?
     ORDER BY revision_seq DESC LIMIT 1
  `).get(materialId, revisionSeq) as { revision_label: string | null; revision_seq: number } | undefined;
}

function productionRevisionOf(db: Db, materialId: number, code: string): number | null {
  const row = db.prepare(`
    SELECT b.revision_id
      FROM md_erp_binding b
      JOIN md_erp_identity i ON i.id = b.erp_identity_id
     WHERE b.material_id = ? AND i.erp_code = ? AND b.purpose = 'production' AND b.status = 'current' AND b.valid_to IS NULL
     ORDER BY b.id DESC LIMIT 1
  `).get(materialId, code) as { revision_id: number } | undefined;
  return row ? Number(row.revision_id) : null;
}

/**
 * 应用“整机子件未办结”对下一步的覆盖。
 *
 * 队列行与保存回执必须共用这一份，否则保存成功的 toast 会写“去建码”，
 * 与同一行的“先办结整机子件 N 项”自相矛盾（T 的 F2）。
 */
function planGatedNextStep(
  db: Db, app: ApplicationRow, result: string | null, nextStep: ErpCheckNextStep,
): ErpCheckNextStep {
  const plan = childPlanReadinessOf(db, app.id);
  if (plan.hasPlan && plan.pending > 0 && result === 'verified') {
    return {
      roleLabel: 'NPI / 物料管理员',
      action: `先办结整机子件 ${plan.pending} 项，再核对/建码`,
      detail: `${plan.detail}；本行不会出现建码入口，服务端也会拒绝提前建码。`,
      versionLabel: app.revision_label,
    };
  }
  return nextStep;
}

function nextStepOfCheck(row: Pick<CheckRow, 'result' | 'production_state' | 'production_code'>, category: number, revisionLabel: string | null): ErpCheckNextStep {
  const label = formalCodeLabel(category);
  // 中文排版：数字/英文与汉字之间留空格；"1 码"前的空格保留，其它标签不加空格
  const labelInText = formalCodeText(category);
  const version = revisionLabel;
  const versionText = version ?? '所选版本';
  /**
   * 岗位分工依据（说明书 §8 流程表 / 「谁操作」/ 角色表）：
   * - §8 流程表："T1→T2 | NPI → 物料管理员核对/新建/换绑生产用途码 → 完成"；
   * - §8 谁操作："NPI 发起；物料管理员执行 ERP 建号或换绑"；
   * - 角色表：物料管理员负责 "ERP 建号与回填 … 完成确认；执行绑定切换"。
   * 所以核对之后的建号/换绑/完成确认都是物料管理员的活，不是"交 NPI 再审批"。
   * NPI 的专项职责只在 §9：正式换绑遇到旧业务时核查处置并定责。
   */
  if (row.result === 'pending_evidence') {
    return {
      roleLabel: '物料管理员',
      action: '补齐核对依据后重新核对',
      detail: `本次没有留下可复核的依据，已记为“待补依据”；补齐 ERP 查询路径/单据/截图说明后再记录。`
        + `本段只记录，不改 T1、不建码、不换绑。`,
      versionLabel: version,
    };
  }
  if (row.result === 'mismatch') {
    return {
      roleLabel: '物料管理员',
      action: '按差异核对后再记录',
      detail: `核对发现差异：先由物料管理员核对码与版本；差异涉及技术版本或旧业务处置时转 NPI 按 §9 核查。`
        + `处理完再重新记录；本段不改 T1、不写 ERP。`,
      versionLabel: version,
    };
  }
  if (row.production_state === 'missing') {
    return {
      roleLabel: '物料管理员',
      action: `在 ERP 建立${labelInText}并绑定到 ${versionText}（试产）`,
      detail: `核对记录已留痕：当前缺 ${label}。按 §8 由物料管理员在 ERP 建立${labelInText}并回填 PLM，`
        + `完成确认后 ${versionText} 才成为试产执行版（T2）；本段不建码、不生效。`,
      versionLabel: version,
    };
  }
  return {
    roleLabel: '物料管理员',
    action: `换绑${labelInText}到 ${versionText}（试产）`,
    detail: `核对记录已留痕：已有${labelInText} ${row.production_code ?? ''}。按 §8 由物料管理员执行换绑并完成确认；`
      + `若该码当前绑定版本仍有库存、未完采购/委外/生产业务，先由 NPI 按 §9 核查处置并定责，再由物料管理员切换。`
      + `本段不换绑、不生效。`,
    versionLabel: version,
  };
}

function checkView(row: CheckRow, category: number, revisionLabel: string | null): ErpCheckView {
  const productionLabel = row.production_state === 'missing'
    ? `缺${formalCodeLabel(category)}`
    : `已有${formalCodeLabel(category)} ${row.production_code ?? '—'}`;
  return {
    id: row.id,
    applicationId: row.application_id,
    materialId: row.material_id,
    revisionId: row.revision_id,
    requestKey: row.request_key,
    category,
    categoryLabel: categoryLabel(category),
    codeLabel: codeLabel(category),
    validationCode: row.validation_code,
    validationOk: Boolean(row.validation_ok),
    productionState: row.production_state,
    productionLabel,
    productionCode: row.production_code,
    result: row.result,
    resultLabel: RESULT_LABEL[row.result] ?? row.result,
    basis: row.basis,
    note: row.note,
    businessAt: row.business_at,
    checkedBy: row.checked_by,
    checkedById: row.checked_by_id,
    checkedAt: row.checked_at,
    nextStep: nextStepOfCheck(row, category, revisionLabel),
  };
}

function rowOf(db: Db, app: ApplicationRow): ErpQueueItem {
  const view = maturityViewOf(db, app.material_id, app.revision_id);
  const latest = latestCheckOf(db, app.id);
  const category = app.financial_category;
  const conflicts: string[] = [];
  for (const code of ['validation-code', 'validation-binding', 'validation-active', 'production-active', 'release-inflight', 'switch-inflight']) {
    // 没有验证码时只报“缺当前验证料号”，不再重复报绑定/身份两条
    if (!view.currentValidation && (code === 'validation-binding' || code === 'validation-active')) continue;
    const check = view.checks.find((item) => item.code === code);
    if (check && !check.ok) {
      // 第一段的提示是“再发起”；本段是记录核对，不能照抄
      conflicts.push(check.detail.replace('先办结再发起成熟度申请', '先办结再记录核对'));
    }
  }
  const newer = newerPublishedOf(db, app.material_id, app.revision_seq);
  if (newer) {
    conflicts.push(`已有更新已发布版本 ${newer.revision_label ?? `#${newer.revision_seq}`}；本次申请针对 ${app.revision_label ?? `#${app.revision_seq}`}`);
  }
  if (latest) {
    // 上一次核对记录里已存在的生产码，若现在绑定变了，提示重新核对
    if (latest.production_state === 'existing' && latest.production_code
      && view.currentProduction && view.currentProduction.code !== latest.production_code) {
      conflicts.push(`生产码绑定已变化：记录 ${latest.production_code}，当前 ${view.currentProduction.code}`);
    }
  }
  const productionState: 'missing' | 'existing' = latest
    ? latest.production_state
    : (view.currentProduction ? 'existing' : 'missing');
  const productionCode = latest
    ? latest.production_code
    : (view.currentProduction?.code ?? null);
  const validationCode = view.currentValidation?.code ?? app.validation_code;
  const latestView = latest ? checkView(latest, category, app.revision_label) : null;
  let nextStep: ErpCheckNextStep = latestView
    ? latestView.nextStep
    : {
      roleLabel: '物料管理员',
      action: `核对${trialCodeLabel(category)}与生产码有无并记录`,
      detail: `核对当前${trialCodeLabel(category)} ${validationCode ?? '—'}、${view.currentProduction ? `生产码 ${view.currentProduction.code}` : '生产码未建立'}，`
        + `记录 ERP 查询依据与业务时点；本段只记录，不改 T1、不建码、不换绑。`,
      versionLabel: app.revision_label,
    };
  /**
   * step7/T 的 O1：管理员队列仍显示“建立正式码”，但整机子件未办结，建码入口不渲染、接口 409。
   * 核对已通过（下一步本是建码/换绑）时，把下一步改成“先办结整机子件”，与 NPI 面板同一口径；
   * 尚未核对的行仍保留“核对并记录”，因为核对本身不被子件计划阻断。
   */
  nextStep = planGatedNextStep(db, app, latestView?.result ?? null, nextStep);
  return {
    applicationId: app.id,
    requestNo: `MAT-${String(app.id).padStart(4, '0')}`,
    materialId: app.material_id,
    plmNo: app.plm_no,
    name: app.mat_name,
    category,
    categoryLabel: categoryLabel(category),
    codeLabel: codeLabel(category),
    revisionId: app.revision_id,
    revisionLabel: app.revision_label,
    maturity: app.maturity,
    requestedBy: app.requested_by,
    requestedAt: app.requested_at,
    validationCode,
    productionState,
    productionCode,
    latestCheck: latestView,
    parentApplication: app.parent_application_id
      ? {
        id: Number(app.parent_application_id),
        requestNo: `MAT-${String(app.parent_application_id).padStart(4, '0')}`,
        plmNo: app.parent_plm_no ?? null,
        name: app.parent_name ?? '',
      }
      : null,
    checkCount: checkCountOf(db, app.id),
    conflicts,
    canRecord: conflicts.length === 0,
    nextStep,
    /** 首次建码入口：3 类建 1 码，5/10 类建正式码；都要求“从未有生产用途码 + 核对一致” */
    firstCode: (() => {
      try {
        return firstCodeSummaryOf(db, app.id);
      } catch {
        return {
          available: false, reason: '首次建码前置读取失败', existingProduction: null,
          localIdentities: 0, erpProductionCount: 0, codeLabel: codeLabel(app.financial_category),
          dual: app.financial_category !== 3, result: null,
        };
      }
    })(),
  };
}

export function maturityErpQueue(db: Db): { items: ErpQueueItem[] } {
  return { items: applicationRows(db).map((app) => rowOf(db, app)) };
}

export function maturityErpDetail(db: Db, applicationId: number) {
  const app = applicationById(db, applicationId);
  if (!app) throw AppError.notFound('试产申请不存在');
  if (app.status !== 'pending_erp') {
    throw AppError.conflict(`该申请当前状态是 ${app.status}，不在待 ERP 核对`);
  }
  const row = rowOf(db, app);
  return { ...row, checks: checksOf(db, applicationId).map((check) => checkView(check, app.financial_category, app.revision_label)) };
}

const recordInput = z.object({
  requestKey: z.string().trim().min(8).max(80),
  validationOk: z.boolean(),
  productionState: z.enum(['missing', 'existing']),
  productionCode: z.string().trim().max(64).nullish(),
  result: z.enum(['verified', 'pending_evidence', 'mismatch']),
  basis: z.string().trim().max(1000).nullish(),
  note: z.string().trim().max(1000).nullish(),
  businessAt: z.string().trim().min(1).max(64),
}).strict();

export function recordMaturityErpCheck(db: Db, actor: ErpCheckActor, applicationId: number, input: unknown) {
  const parsed = recordInput.safeParse(input);
  if (!parsed.success) {
    throw AppError.badRequest('核对记录参数不合法：请检查请求键、生产码状态、结论、依据与业务时点');
  }
  const app = applicationById(db, applicationId);
  if (!app) throw AppError.notFound('试产申请不存在');
  if (app.status !== 'pending_erp') {
    throw AppError.conflict(`该申请当前状态是 ${app.status}，不在待 ERP 核对`);
  }
  // 重复提交先按请求键返回原记录：即使之后出现并行冲突，也不该让重试变成一个 409
  const existing = db.prepare('SELECT * FROM md_maturity_erp_check WHERE request_key = ?')
    .get(parsed.data.requestKey) as CheckRow | undefined;
  if (existing) {
    if (existing.application_id !== applicationId) {
      throw AppError.conflict('该请求键已被另一张申请使用；请重新打开弹窗再提交');
    }
    const original = checkView(existing, app.financial_category, app.revision_label);
    const check = {
      ...original,
      nextStep: planGatedNextStep(db, app, original.result, original.nextStep),
    };
    return {
      already: true,
      check,
      detail: maturityErpDetail(db, applicationId),
    };
  }

  const row = rowOf(db, app);
  if (row.conflicts.length > 0) {
    throw AppError.conflict('当前有并行冲突，不能记录核对', row.conflicts.map((message, index) => ({
      field: `conflict:${index}`, message,
    })));
  }

  const basis = parsed.data.basis?.trim() || null;
  const result = basis ? parsed.data.result : 'pending_evidence';
  if (result === 'verified' && !parsed.data.validationOk) {
    throw AppError.conflict(`${trialCodeLabel(app.financial_category)}未确认与 ERP/所选版本一致，不能记为核对通过`);
  }
  const productionCode = parsed.data.productionState === 'existing'
    ? (parsed.data.productionCode?.trim() || null)
    : null;
  if (parsed.data.productionState === 'existing' && !productionCode) {
    throw AppError.badRequest('生产码状态为“已有生产码”时，必须填写 ERP 中的生产码');
  }
  const businessDate = new Date(parsed.data.businessAt);
  if (Number.isNaN(businessDate.getTime())) {
    throw AppError.badRequest('业务时点不是合法时间');
  }
  const businessAt = businessDate.toISOString();
  const at = now();
  let insertedId = 0;
  db.transaction(() => {
    const info = db.prepare(`
      INSERT INTO md_maturity_erp_check
        (application_id, material_id, revision_id, request_key, category,
         validation_code, validation_ok, production_state, production_code, production_revision_id,
         result, basis, note, business_at, checked_by, checked_by_id, checked_at, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      applicationId, app.material_id, app.revision_id, parsed.data.requestKey, app.financial_category,
      row.validationCode, parsed.data.validationOk ? 1 : 0,
      parsed.data.productionState, productionCode,
      productionCode ? productionRevisionOf(db, app.material_id, productionCode) : null,
      result, basis, parsed.data.note?.trim() || null, businessAt,
      actor.username, actor.userId, at, at,
    );
    insertedId = Number(info.lastInsertRowid);
    audit(db, {
      entity_type: 'material_maturity_erp_check',
      entity_id: insertedId,
      action: 'record',
      before_value: { applicationId, lastResult: row.latestCheck?.result ?? null },
      after_value: {
        applicationId, materialId: app.material_id, revisionId: app.revision_id,
        category: app.financial_category, validationCode: row.validationCode,
        validationOk: parsed.data.validationOk, productionState: parsed.data.productionState,
        productionCode, result, basis, businessAt,
      },
      operator: actor.username,
      entry_point: 'maturity-erp-check',
      reason: basis ?? '无依据：记为待补依据',
    });
  })();

  const created = db.prepare('SELECT * FROM md_maturity_erp_check WHERE id = ?').get(insertedId) as CheckRow;
  const original = checkView(created, app.financial_category, app.revision_label);
  const check = {
    ...original,
    nextStep: planGatedNextStep(db, app, original.result, original.nextStep),
  };
  return {
    already: false,
    check,
    detail: maturityErpDetail(db, applicationId),
    forcedPending: !basis,
  };
}
