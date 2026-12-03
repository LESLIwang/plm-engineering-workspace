import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { audit } from '../material-md/audit';
import { maturityViewOf } from '../material-maturity/service';
import { bomImpactOf } from './execution';
import {
  drillErpCreateProductionCode, drillErpProductionCodes, drillErpValidationCodes, assertFirstCodeDrillEnvironment,
  type FirstCodeScenario,
} from './first-code-adapter';
import { syncProductionPointer } from './pointer-consistency';
import { childPlanReadinessOf } from '../material-maturity/child-plan';
import { markChildTasksDone } from '../material-maturity/child-plan-actions';
import { ensureParentBomTasks, parentBomSyncCandidates, type ParentBomDeriveResult } from './parent-bom-sync';
import {
  codeHasExpectedPrefix, erpNameFor, formalCodeLabel, formalCodePrefix, formalCodeText,
  isDualCodeCategory, trialCodeLabel, usageOfMaturity,
} from '../../../shared/erp-code-rule';
import { erpDisplayName, parseErpDisplayName } from '../../../shared/erp-display-name';

 

const CATEGORY_LABEL: Record<number, string> = { 3: '3 类研发', 5: '5 类产成品', 10: '10 类半成品' };
const OUTCOME_LABEL: Record<string, string> = {
  success: '成功',
  failed: 'ERP 失败',
  wrong_prefix: '前缀不符',
  wrong_usage: '用途不符',
  wrong_suffix: '名称后缀不符',
  same_code: '与试制码同码',
  code_conflict: '归属冲突',
  subject_mismatch: '主体不匹配',
  missing: '回执缺失',
};

type AppRow = {
  id: number; material_id: number; revision_id: number; status: string; next_node: string;
  validation_code: string | null; validation_identity_id: number | null; validation_revision_id: number | null;
  production_code: string | null; requested_by: string; requested_at: string;
};

type AttemptRow = {
  id: number; first_code_id: number; application_id: number; request_key: string; adapter: string;
  simulated: number; scenario: string; outcome: string; erp_code: string | null; erp_name: string | null;
  message: string; receipt_json: string; requested_by: string; requested_by_id: number; at: string;
};

type FirstCodeRow = {
  id: number; application_id: number; material_id: number; revision_id: number; status: string;
  production_identity_id: number | null; production_code: string | null; switch_id: number | null;
  created_by: string; created_at: string; completed_at: string | null; updated_at: string;
};

export type FirstCodeActor = { userId: number; username: string };

function applicationById(db: Db, applicationId: number): AppRow {
  const row = db.prepare(`
    SELECT id, material_id, revision_id, status, next_node, validation_code, validation_identity_id,
           validation_revision_id, production_code, requested_by, requested_at
      FROM md_maturity_application WHERE id = ?
  `).get(applicationId) as AppRow | undefined;
  if (!row) throw AppError.notFound('试产申请不存在');
  return row;
}

function firstCodeRowOf(db: Db, applicationId: number): FirstCodeRow | undefined {
  return db.prepare('SELECT * FROM md_first_code WHERE application_id = ?').get(applicationId) as FirstCodeRow | undefined;
}

function ensureFirstCodeRow(db: Db, app: AppRow, actor: FirstCodeActor, validationCode: string | null): FirstCodeRow {
  const existing = firstCodeRowOf(db, app.id);
  if (existing) return existing;
  const at = now();
  db.prepare(`
    INSERT OR IGNORE INTO md_first_code
      (application_id, material_id, revision_id, validation_identity_id, validation_code,
       status, created_by, created_at, updated_at)
    VALUES (?,?,?,?,?, 'pending', ?,?,?)
  `).run(app.id, app.material_id, app.revision_id, app.validation_identity_id, validationCode, actor.username, at, at);
  return firstCodeRowOf(db, app.id) as FirstCodeRow;
}

function attemptsOf(db: Db, applicationId: number): AttemptRow[] {
  return db.prepare('SELECT * FROM md_first_code_attempt WHERE application_id = ? ORDER BY id').all(applicationId) as AttemptRow[];
}

function attemptView(row: AttemptRow) {
  return {
    id: row.id,
    scenario: row.scenario,
    adapter: row.adapter,
    simulated: Number(row.simulated) === 1,
    outcome: row.outcome,
    outcomeLabel: OUTCOME_LABEL[row.outcome] ?? row.outcome,
    code: row.erp_code,
    erpName: row.erp_name,
    message: row.message,
    requestedBy: row.requested_by,
    at: row.at,
  };
}

/**
 * 系统和 ERP 两侧“有没有既有生产用途码”——两条独立查询，不用一条冒充两条。
 *
 * 判据不能只看码前缀：10 类的试制/验证码同样以 10 开头。
 * 本步同时认 `code_usage`（step6 起用途记在身份上）与 production 绑定。
 */
function productionIdentityRows(db: Db, materialId: number) {
  return db.prepare(`
    SELECT i.id, i.erp_code, i.financial_category, i.status, i.code_usage
      FROM md_erp_identity i
     WHERE i.material_id = ?
       AND (i.financial_category = 1
            OR i.code_usage IN ('production','formal')
            OR EXISTS (SELECT 1 FROM md_erp_binding b
                        WHERE b.erp_identity_id = i.id AND b.purpose = 'production'))
     ORDER BY i.id
  `).all(materialId) as Array<{ id: number; erp_code: string; financial_category: number; status: string; code_usage: string | null }>;
}

function productionBindingRows(db: Db, materialId: number) {
  return db.prepare(`
    SELECT b.id, b.status, b.valid_to, b.revision_id, i.erp_code, r.revision_label
      FROM md_erp_binding b
      JOIN md_erp_identity i ON i.id = b.erp_identity_id
      LEFT JOIN md_material_revision r ON r.id = b.revision_id
     WHERE b.material_id = ? AND b.purpose = 'production'
     ORDER BY b.id
  `).all(materialId) as Array<{ id: number; status: string; valid_to: string | null; revision_id: number; erp_code: string; revision_label: string | null }>;
}

/** 首次建码同样要看“有没有已进 ERP 的父项”：有就保留待办，不在本入口办。 */
function impactOf(db: Db, materialId: number, revisionId: number) {
  const raw = bomImpactOf(db, materialId, revisionId);
  const tasksRequired = raw.parents.filter((parent) => parent.erpExecuted).length;
  const uncertain = raw.legacyRefs > 0;
  return {
    ...raw,
    tasksRequired,
    uncertain,
    note: uncertain
      ? '旧 BOM 表存在按物料引用的记录，无法确认父版本与 ERP 执行状态：影响不确定，保留待办'
      : tasksRequired > 0
        ? `有 ${tasksRequired} 个已进入 ERP 的父 BOM 需要同步；本段未实现任务执行，保留待办`
        : raw.parents.length > 0
          ? `有 ${raw.parents.length} 个父项引用，但都没有 ERP 生产绑定，不需要 ERP 任务`
          : raw.children > 0
            ? `有 ${raw.children} 行子件（本次建码不改 BOM 内容与子件版本），没有父项引用：不需要父 BOM 同步任务`
            : '没有子项、没有父项引用：不需要父 BOM 同步任务',
  };
}

function latestCheckOf(db: Db, applicationId: number) {
  return db.prepare('SELECT * FROM md_maturity_erp_check WHERE application_id = ? ORDER BY id DESC LIMIT 1')
    .get(applicationId) as
    { id: number; result: string; production_state: string; production_code: string | null; checked_by: string; checked_at: string; business_at: string } | undefined;
}

export function firstCodeFactsOf(db: Db, applicationId: number) {
  const app = applicationById(db, applicationId);
  const view = maturityViewOf(db, app.material_id, app.revision_id);
  const category = view.material.financialCategory;
  const dual = isDualCodeCategory(category);
  const formalLabel = formalCodeLabel(category);
  const trialLabel = trialCodeLabel(category);
  const identities = productionIdentityRows(db, app.material_id);
  const bindings = productionBindingRows(db, app.material_id);
  const erpProduction = drillErpProductionCodes(db, view.material.plmNo);
  const erpValidation = drillErpValidationCodes(db, view.material.plmNo);
  const latestCheck = latestCheckOf(db, applicationId);
  const impact = impactOf(db, app.material_id, app.revision_id);

  const keep = new Set([
    'material-published', 'revision-published', 'maturity-t1', 'category',
    'bom-scope', 'child-plan',
    'validation-code', 'validation-binding', 'validation-active', 'release-inflight', 'switch-inflight',
  ]);
  const checks = view.checks.filter((check) => keep.has(check.code));

  const add = (code: string, label: string, ok: boolean, detail: string) => {
    checks.push({ code, label, ok, detail });
  };
  add('category-first-code', `本类别首次建${formalCodeText(category)}`,
    [3, 5, 10].includes(category),
    [3, 5, 10].includes(category)
      ? dual
        ? `${CATEGORY_LABEL[category]}：T2 首次建立${formalLabel}（同前缀 ${category}，靠 ERP 名称后缀区分）`
        : '3 类研发：T2 首次建 1 码'
      : `${CATEGORY_LABEL[category] ?? `${category} 类`}不走“首次建码”（只有 3/5/10 类走 T 体系）`);
  add('no-production-identity', `系统无既有${formalLabel}`,
    identities.length === 0,
    identities.length === 0
      ? `PLM 的 ERP 身份表没有生产用途身份（${dual ? `财务大类 ${category} 且用途=正式` : '财务大类 1'}）`
      : `已有 ${identities.map((item) => item.erp_code).join('、')}；首次建码不适用，走接管/换绑路径`);
  add('no-production-binding', '从未绑定生产用途',
    bindings.length === 0,
    bindings.length === 0
      ? '没有生产用途的历史或当前绑定'
      : `已有生产绑定：${bindings.map((item) => `${item.erp_code}@${item.revision_label ?? `#${item.revision_id}`}(${item.status})`).join('、')}`);
  add('erp-no-production', `ERP 无既有${formalLabel}`,
    erpProduction.length === 0,
    erpProduction.length === 0
      ? 'drill 模拟 ERP 登记表：该 PLM 号没有生产用途码'
      : `ERP 已有 ${erpProduction.map((item) => item.erp_code).join('、')}；应走接管/换绑`);
  add('erp-latest-check', '最新核对为“核对一致 / 生产码未建立”',
    Boolean(latestCheck && latestCheck.result === 'verified' && latestCheck.production_state === 'missing'),
    latestCheck
      ? `${latestCheck.result === 'verified' ? '核对一致' : latestCheck.result} · ${dual ? '正式码' : '生产码'} ${latestCheck.production_state === 'missing' ? '未建立' : latestCheck.production_code ?? '已有'} · ${latestCheck.checked_by}`
      : '还没有 ERP 核对记录，先做人工核对');
   
  if (app.status !== 'pending_erp') {
    add('application-status', '申请状态允许首次建码', false,
      app.status === 'pending_sqe'
        ? '申请待 SQE 确认（pending_sqe）；确认后才进入物管建码'
        : app.status === 'returned'
          ? '申请已被 SQE 退回（returned）；请按退回原因处理后重提'
          : `申请当前状态 ${app.status}，不在待 ERP 核对`);
  }
   
  const parentCandidates = parentBomSyncCandidates(db, app.revision_id);
  add('parent-impact', '父 BOM 影响（建码后生成同步待办）', true,
    impact.uncertain
      ? `${impact.note}；可确认版本的父项会在建码后生成待办，不确定部分保留人工（本段不自动建任务）`
      : parentCandidates.eligible.length > 0
        ? `${parentCandidates.eligible.length} 个当前 ERP 执行中的父版本实际引用本版本：建码成功后生成父 BOM 待办；`
          + '不阻断建码，待办未读回一致前不视为已同步'
        : parentCandidates.skipped.length > 0
          // F5：有父项但都不是执行版，和“无父项”是两件事，分开说清才能追溯。
          ? `有 ${parentCandidates.skipped.length} 个父版本引用本版本，但都不是当前 ERP 执行版：`
            + `${parentCandidates.skipped.map((item) => `${item.parentPlmNo ?? '—'}/${item.parentRevisionLabel ?? '—'}（${item.reason}）`).join('、')}；`
            + '不生成父 BOM 待办'
          : '本版本没有被任何父 BOM 引用（无父项）：不会生成父 BOM 同步待办，也不影响建码');
  // step7：整机计划未完成时，父项不得提前建码（服务端硬闸，不靠界面隐藏按钮）
  const planReady = childPlanReadinessOf(db, applicationId);
  if (planReady.hasPlan) {
    add('child-plan-ready', '整机子件计划已完成', planReady.pending === 0, planReady.detail);
  }

  const reasons = checks.filter((check) => !check.ok).map((check) => `${check.label}：${check.detail}`);
  /**
   * 办结后“已有生产码”是**本流程刚建的**，不是阻挡首次建码的既有码；
   * 不能再把它当作 existingProduction，否则界面会出现“已完成”和“不适用”同时成立。
   */
  const existingProduction = app.status !== 'completed' && (identities[0] ?? bindings[0] ?? erpProduction[0])
    ? {
      code: identities[0]?.erp_code ?? bindings[0]?.erp_code ?? erpProduction[0]?.erp_code ?? null,
      identityId: identities[0]?.id ?? null,
      bindingId: bindings[0]?.id ?? null,
      source: identities.length > 0 ? 'plm' : bindings.length > 0 ? 'binding' : 'erp',
    }
    : null;

  const attempts = attemptsOf(db, applicationId);
  const failed = attempts.filter((attempt) => attempt.outcome !== 'success');
  const lastFailure = failed.length
    ? (() => {
      const last = failed[failed.length - 1];
      return {
        ...attemptView(last),
        superseded: attempts.some((attempt) => attempt.id > last.id && attempt.outcome === 'success'),
      };
    })()
    : null;

  const completed = app.status === 'completed';
  const currentBinding = bindings.find((item) => item.status === 'current' && item.valid_to === null) ?? null;
  const pointer = db.prepare('SELECT current_production_revision_id FROM md_material_pointer WHERE material_id = ?')
    .get(app.material_id) as { current_production_revision_id: number | null } | undefined;
  const switchRow = db.prepare("SELECT id, status, completed_at FROM md_production_switch WHERE workflow_instance_id = ? ORDER BY id DESC LIMIT 1")
    .get(`maturity:${applicationId}`) as { id: number; status: string; completed_at: string | null } | undefined;

  return {
    application: {
      id: app.id,
      requestNo: `MAT-${String(app.id).padStart(4, '0')}`,
      materialId: app.material_id,
      plmNo: view.material.plmNo,
      name: view.material.name,
      category,
      categoryLabel: CATEGORY_LABEL[category] ?? `${category} 类`,
      codeLabel: dual ? formalLabel : '1 码',
      trialLabel,
      formalLabel,
      dual,
      revisionId: app.revision_id,
      revisionLabel: view.revision.label,
      maturity: view.revision.maturity,
      status: app.status,
      requestedBy: app.requested_by,
      requestedAt: app.requested_at,
      validationCode: view.currentValidation?.code ?? app.validation_code,
      productionCode: view.currentProduction?.code ?? null,
    },
    /** 两码的当前状态与 ERP 名称（PLM 主体名不变，后缀只落在 ERP 名上） */
    codes: view.codes,
    bindingHistory: view.bindingHistory,
    erpRule: {
      prefix: formalCodePrefix(category),
      trialLabel,
      formalLabel,
      expectedName: erpNameFor(view.material.name, category, 'T2'),
      trialName: erpNameFor(view.material.name, category, 'T1'),
      rule: view.labels.erpRule,
      samePrefix: dual,
      mustDifferFrom: view.currentValidation?.code ?? null,
    },
    checks,
    eligible: app.status === 'pending_erp' && reasons.length === 0,
    reasons,
    existingProduction,
    erp: {
      adapter: 'drill-erp' as const,
      simulated: true as const,
      source: 'drill 模拟 ERP 登记表（夹具按现有 ERP 身份初始化；真实 ERP 未接）',
      plmNo: view.material.plmNo,
      productionCodes: erpProduction.map((item) => ({ code: item.erp_code, name: item.erp_name, source: item.source })),
      validationCodes: erpValidation.map((item) => ({ code: item.erp_code, name: item.erp_name, source: item.source })),
    },
    impact,
    latestCheck: latestCheck
      ? {
        id: latestCheck.id, result: latestCheck.result,
        resultLabel: latestCheck.result === 'verified' ? '核对一致' : latestCheck.result === 'mismatch' ? '有差异' : '待补依据',
        productionState: latestCheck.production_state,
        productionCode: latestCheck.production_code,
        checkedBy: latestCheck.checked_by,
        checkedAt: latestCheck.checked_at,
        businessAt: latestCheck.business_at,
      }
      : null,
    attempts: attempts.map(attemptView),
    lastFailure,
    firstCode: firstCodeRowOf(db, applicationId) ?? null,
    result: completed
      ? {
        identityId: identities[0]?.id ?? null,
        code: view.currentProduction?.code ?? app.production_code,
        erpName: erpNameFor(view.material.name, category, 'T2'),
        bindingId: currentBinding?.id ?? null,
        revisionId: app.revision_id,
        revisionLabel: view.revision.label,
        maturity: view.revision.maturity,
        pointerRevisionId: pointer?.current_production_revision_id ?? null,
        switchId: switchRow?.id ?? null,
        switchStatus: switchRow?.status ?? null,
        completedAt: switchRow?.completed_at ?? null,
        trialCode: view.currentValidation?.code ?? null,
        trialErpName: erpNameFor(view.material.name, category, 'T1'),
        codeUsage: dual ? 'formal' : 'production',
      }
      : null,
  };
}

export function firstCodeSummaryOf(db: Db, applicationId: number) {
  const facts = firstCodeFactsOf(db, applicationId);
  return {
    available: facts.eligible,
    reason: facts.eligible ? null : (facts.reasons[0] ?? (facts.application.status === 'completed' ? '该申请已办结' : null)),
    existingProduction: facts.existingProduction,
    localIdentities: facts.checks.find((check) => check.code === 'no-production-identity')?.ok ? 0 : 1,
    erpProductionCount: facts.erp.productionCodes.length,
    codeLabel: facts.application.codeLabel,
    dual: facts.application.dual,
    result: facts.result,
  };
}

const createInput = z.object({
  requestKey: z.string().trim().min(8).max(80),
  scenario: z.enum(['success', 'failed', 'wrong_prefix', 'wrong_usage', 'wrong_suffix', 'same_code', 'code_conflict', 'subject_mismatch', 'missing']).optional(),
  expectedRevisionId: z.number().int().positive(),
  expectedValidationCode: z.string().trim().min(1).max(64),
}).strict();

const LEGACY_CODE_PATTERN = /^1\d{10}$/;

function fail(db: Db, app: AppRow, actor: FirstCodeActor, firstCode: FirstCodeRow, input: { requestKey: string }, receipt: ReturnType<typeof drillErpCreateProductionCode>, outcome: string, message: string): never {
  const at = now();
  const info = db.prepare(`
    INSERT INTO md_first_code_attempt
      (first_code_id, application_id, material_id, request_key, adapter, simulated, scenario,
       outcome, erp_code, erp_name, message, receipt_json, requested_by, requested_by_id, at)
    VALUES (?,?,?,?,?,1,?,?,?,?,?,?,?,?,?)
  `).run(
    firstCode.id, app.id, app.material_id, input.requestKey, receipt.adapter, receipt.outcome,
    outcome, receipt.erpCode, receipt.erpName, message, JSON.stringify({ ...receipt, outcome, message }),
    actor.username, actor.userId, at,
  );
  audit(db, {
    entity_type: 'md_first_code_attempt', entity_id: Number(info.lastInsertRowid), action: 'receive',
    before_value: null,
    after_value: { outcome, erpCode: receipt.erpCode, erpName: receipt.erpName, scenario: receipt.outcome, simulated: true },
    operator: actor.username, entry_point: 'first-code', reason: message,
  });
  throw AppError.conflict(`首次建码未完成：${message}`, [
    { field: 'erpReceipt', message: `${receipt.adapter}（演练）：${OUTCOME_LABEL[outcome] ?? outcome}` },
    { field: 'retry', message: '进度已保存；未建身份、未建绑定、未改成熟度、未同步指针，可重试' },
  ]);
}

export function createFirstProductionCode(db: Db, actor: FirstCodeActor, applicationId: number, raw: unknown) {
  assertFirstCodeDrillEnvironment();
  const parsed = createInput.safeParse(raw ?? {});
  if (!parsed.success) {
    throw AppError.badRequest('首次建码参数不完整', parsed.error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })));
  }
  const input = parsed.data;

  const existingAttempt = db.prepare('SELECT * FROM md_first_code_attempt WHERE request_key = ?').get(input.requestKey) as AttemptRow | undefined;
  if (existingAttempt) {
    if (existingAttempt.application_id !== applicationId) {
      throw AppError.conflict('该请求键已被另一张申请使用；请重新打开弹窗再提交');
    }
    return { already: true, completed: false, detail: firstCodeFactsOf(db, applicationId), attempt: attemptView(existingAttempt) };
  }

  const app = applicationById(db, applicationId);
  if (app.status === 'completed') {
    return { already: true, completed: true, detail: firstCodeFactsOf(db, applicationId), attempt: null };
  }
  if (app.status !== 'pending_erp') {
    throw AppError.conflict(
      `申请当前状态是 ${app.status}，尚未进入物料管理员办理；SQE 确认前不得建码、回码或换绑`,
      [{ field: 'status', message: 'pending_sqe/returned 状态只允许 SQE 决策或 NPI 处理后重提' }],
    );
  }

  const facts = firstCodeFactsOf(db, applicationId);
  const category = facts.application.category;
  const dual = facts.application.dual;
  const formalLabel = facts.application.formalLabel;
  const trialLabel = facts.application.trialLabel;
  if (facts.existingProduction) {
    throw AppError.conflict(
      `该物料已有${formalLabel} ${facts.existingProduction.code ?? ''}：首次建码不适用，请走接管/换绑路径`,
      [{ field: 'existing', message: `来源 ${facts.existingProduction.source}；已有码时不再新建` }],
    );
  }
  if (!facts.eligible) {
    throw AppError.conflict('当前还不满足首次建码条件', facts.reasons.map((reason, index) => ({ field: `reason:${index}`, message: reason })));
  }
  if (Number(input.expectedRevisionId) !== Number(app.revision_id)
    || input.expectedValidationCode !== (facts.application.validationCode ?? '')) {
    throw AppError.conflict('页面已过期：版本或试制/验证码与提交时不一致，请刷新后重试');
  }

  const receipt = drillErpCreateProductionCode({
    plmNo: facts.application.plmNo,
    name: facts.application.name,
    validationCode: facts.application.validationCode ?? '',
    revisionLabel: facts.application.revisionLabel ?? '',
    category,
  }, (input.scenario ?? 'success') as FirstCodeScenario);

  const firstCode = ensureFirstCodeRow(db, app, actor, facts.application.validationCode);

  if (receipt.outcome !== 'success') {
    fail(db, app, actor, firstCode, input, receipt, receipt.outcome, receipt.message);
  }
  if (receipt.subject.plmNo !== facts.application.plmNo
    || receipt.subject.revisionLabel !== (facts.application.revisionLabel ?? '')
    || receipt.subject.validationCode !== (facts.application.validationCode ?? '')) {
    fail(db, app, actor, firstCode, input, receipt, 'subject_mismatch',
      'ERP 回执的主体与申请不一致，PLM 拒绝建码');
  }
  // 1) 财务类别：3 类的生产码是 1 类；5/10 类的正式码沿用本类别
  const expectedCategory = dual ? category : 1;
  if (Number(receipt.financialCategory) !== Number(expectedCategory)) {
    fail(db, app, actor, firstCode, input, receipt, 'wrong_prefix',
      `ERP 回执的财务大类是 ${receipt.financialCategory ?? '空'}，${dual ? `${CATEGORY_LABEL[category]}的${formalLabel}应为 ${expectedCategory} 类` : '生产码应为 1 类'}`);
  }
  // 2) 用途：必须是正式/生产用途，不能拿试制码充数
  const expectedUsage = usageOfMaturity(category, 'T2');
  if (receipt.usage !== expectedUsage) {
    fail(db, app, actor, firstCode, input, receipt, 'wrong_usage',
      `ERP 回执的用途是“${receipt.usage ?? '空'}”，本次要的是“${expectedUsage === 'formal' ? '正式' : '生产'}”用途；PLM 拒绝建码`);
  }
  // 3) 前缀：5/10 类沿用本物料财务前缀；3 类生产码 1 前缀（保持既有 11 位校验）
  const prefix = formalCodePrefix(category);
  if (!receipt.erpCode || !codeHasExpectedPrefix(receipt.erpCode, category)) {
    fail(db, app, actor, firstCode, input, receipt, 'wrong_prefix',
      `ERP 回执的码 ${receipt.erpCode ?? '空'} 不是 ${prefix ?? '—'} 前缀，PLM 拒绝建码`);
  }
  if (!dual && receipt.erpCode && !LEGACY_CODE_PATTERN.test(receipt.erpCode)) {
    fail(db, app, actor, firstCode, input, receipt, 'wrong_prefix',
      `ERP 回执的生产码 ${receipt.erpCode} 不是 1 开头的 11 位码，PLM 拒绝建码`);
  }
  // 4) 与现有试制码必须是不同完整编码
  if (receipt.erpCode && receipt.erpCode === (facts.application.validationCode ?? '')) {
    fail(db, app, actor, firstCode, input, receipt, 'same_code',
      `ERP 回执的码与现有${trialLabel} ${facts.application.validationCode} 相同：两码必须是同前缀、不同完整编码`);
  }
  // 5) 名称：5/10 类正式码必须带“（正式版）”，且主体名不变；3 类不加后缀
  const named = parseErpDisplayName(receipt.erpName ?? '');
  if (dual) {
    if (named.suffixUsage !== 'formal' || named.baseName !== facts.application.name) {
      fail(db, app, actor, firstCode, input, receipt, 'wrong_suffix',
        `ERP 回执的名称「${receipt.erpName ?? '空'}」不是「${erpDisplayName(facts.application.name, 'formal')}」：`
        + '5/10 类两码只能靠名称区分，PLM 拒绝建码');
    }
  } else if (named.suffixUsage !== null) {
    fail(db, app, actor, firstCode, input, receipt, 'wrong_suffix',
      `ERP 回执的名称「${receipt.erpName ?? '空'}」带了用途后缀：G06 规定后缀只用于 5/10 类`);
  }

  const localSame = db.prepare('SELECT id, material_id, erp_code FROM md_erp_identity WHERE erp_code = ?')
    .get(receipt.erpCode) as { id: number; material_id: number; erp_code: string } | undefined;
  if (localSame && Number(localSame.material_id) !== Number(app.material_id)) {
    fail(db, app, actor, firstCode, input, receipt, 'code_conflict',
      `ERP 回执的码 ${receipt.erpCode} 已属于另一颗物料（#${localSame.material_id}），不能错绑`);
  }
  if (localSame && Number(localSame.material_id) === Number(app.material_id)) {
    fail(db, app, actor, firstCode, input, receipt, 'code_conflict',
      `该物料已存在码 ${receipt.erpCode}（可能已被其他窗口建立），不能重复建号`);
  }
  const erpOther = db.prepare("SELECT plm_no FROM md_drill_erp_registry WHERE erp_code = ? AND plm_no IS NOT ?")
    .get(receipt.erpCode, facts.application.plmNo) as { plm_no: string | null } | undefined;
  if (erpOther) {
    fail(db, app, actor, firstCode, input, receipt, 'code_conflict',
      `ERP 侧该码 ${receipt.erpCode} 登记在 ${erpOther.plm_no ?? '另一物料'}，不能错绑`);
  }

  const at = now();
  const codeUsage = dual ? 'formal' : 'production';
  let parentBomResult: ParentBomDeriveResult | null = null;
  try {
    db.transaction(() => {
      const freshApp = applicationById(db, applicationId);
      if (freshApp.status !== 'pending_erp') throw new Error('RETRY_ALREADY_DONE');
      const freshIdentities = productionIdentityRows(db, app.material_id);
      const freshBindings = productionBindingRows(db, app.material_id);
      if (freshIdentities.length > 0 || freshBindings.length > 0) throw new Error('RETRY_ALREADY_CREATED');

      const identity = db.prepare(`
        INSERT INTO md_erp_identity (material_id, erp_code, financial_category, status, source, code_usage, created_at, updated_at)
        VALUES (?,?,?,'active','api',?,?,?)
      `).run(app.material_id, receipt.erpCode, expectedCategory, codeUsage, at, at);
      const identityId = Number(identity.lastInsertRowid);

      const attempt = db.prepare(`
        INSERT INTO md_first_code_attempt
          (first_code_id, application_id, material_id, request_key, adapter, simulated, scenario,
           outcome, erp_code, erp_name, message, receipt_json, requested_by, requested_by_id, at)
        VALUES (?,?,?,?,?,1,?, 'success', ?,?,?,?,?,?,?)
      `).run(
        firstCode.id, app.id, app.material_id, input.requestKey, receipt.adapter, receipt.outcome,
        receipt.erpCode, receipt.erpName, receipt.message,
        JSON.stringify(receipt), actor.username, actor.userId, at,
      );
      const attemptId = Number(attempt.lastInsertRowid);

      const binding = db.prepare(`
        INSERT INTO md_erp_binding
          (erp_identity_id, material_id, revision_id, purpose, valid_from, valid_to, status, evidence_ref, created_by, created_at)
        VALUES (?,?,?, 'production', ?, NULL, 'current', ?, ?, ?)
      `).run(identityId, app.material_id, app.revision_id, at, `first-code:${firstCode.id}/attempt:${attemptId}`, actor.username, at);

      db.prepare("UPDATE md_material_revision SET maturity = 'T2', updated_at = ? WHERE id = ? AND maturity = 'T1'")
        .run(at, app.revision_id);

      const switchInfo = db.prepare(`
        INSERT INTO md_production_switch
          (material_id, from_revision_id, to_revision_id, status, stock_state, stock_qty_text,
           wip_qty_text, intransit_qty_text, stock_evidence, disposition, workflow_instance_id,
           created_by, created_at, completed_at)
        VALUES (?, NULL, ?, 'completed', 'not_required', NULL, NULL, NULL, ?, ?, ?, ?, ?, ?)
      `).run(
        app.material_id, app.revision_id,
        `首次建码：此前无${formalLabel}，无旧业务需核查（first-code #${firstCode.id}）`,
        JSON.stringify({ firstCodeId: firstCode.id, code: receipt.erpCode, reason: 'first_code', usage: codeUsage }),
        `maturity:${applicationId}`, actor.username, at, at,
      );
      const switchId = Number(switchInfo.lastInsertRowid);

      const pointerSync = syncProductionPointer(db, app.material_id, app.revision_id, at);

      db.prepare("UPDATE md_maturity_application SET status = 'completed', production_code = ?, production_identity_id = ?, updated_at = ? WHERE id = ? AND status = 'pending_erp'")
        .run(receipt.erpCode, identityId, at, applicationId);

      db.prepare(`
        UPDATE md_first_code SET status = 'completed', production_identity_id = ?, production_code = ?,
               switch_id = ?, completed_at = ?, updated_at = ?
         WHERE id = ?
      `).run(identityId, receipt.erpCode, switchId, at, at, firstCode.id);

      // 模拟 ERP 侧也登记这颗新码，后续查询/防重复才有依据
      db.prepare(`
        INSERT INTO md_drill_erp_registry (erp_code, plm_no, erp_name, financial_category, purpose, source, seeded_at)
        VALUES (?,?,?,?,'production','drill-erp:first-code',?)
        ON CONFLICT(erp_code) DO UPDATE SET plm_no = excluded.plm_no, erp_name = excluded.erp_name,
                                            purpose = 'production', financial_category = excluded.financial_category,
                                            source = 'drill-erp:first-code', seeded_at = excluded.seeded_at
      `).run(receipt.erpCode, facts.application.plmNo, receipt.erpName ?? facts.application.name, expectedCategory, at);

      audit(db, {
        entity_type: 'md_erp_identity', entity_id: identityId, action: 'create',
        before_value: null,
        after_value: {
          erpCode: receipt.erpCode, financialCategory: expectedCategory, purpose: 'production',
          codeUsage, erpName: receipt.erpName, simulated: true, receiptId: attemptId,
        },
        operator: actor.username, entry_point: 'first-code',
        reason: dual
          ? `首次 T1→T2：ERP 回执建${formalLabel}（${category} 类同前缀）`
          : '首次 T1→T2：ERP 回执建 1 码',
      });
      audit(db, {
        entity_type: 'md_erp_binding', entity_id: Number(binding.lastInsertRowid), action: 'bind',
        before_value: null,
        after_value: { erpCode: receipt.erpCode, revisionId: app.revision_id, purpose: 'production', status: 'current' },
        operator: actor.username, entry_point: 'first-code', reason: `首次${formalLabel}绑定到 ${facts.application.revisionLabel ?? `#${app.revision_id}`}`,
      });
      audit(db, {
        entity_type: 'md_material_revision', entity_id: app.revision_id, action: 'maturity',
        before_value: { maturity: 'T1' }, after_value: { maturity: 'T2' },
        operator: actor.username, entry_point: 'first-code', reason: `首次取得${formalLabel}，版本生效 T2`,
      });
      audit(db, {
        entity_type: 'md_production_switch', entity_id: switchId, action: 'complete',
        before_value: { status: null }, after_value: { status: 'completed', from: null, toRevisionId: app.revision_id, code: receipt.erpCode, stockState: 'not_required' },
        operator: actor.username, entry_point: 'first-code', reason: `首次建码：无旧${formalLabel}，无旧业务需核查`,
      });
      audit(db, {
        entity_type: 'md_material_pointer', entity_id: app.material_id, action: pointerSync === 'unchanged' ? 'sync-noop' : 'sync',
        before_value: { currentProductionRevisionId: null },
        after_value: { currentProductionRevisionId: app.revision_id, mode: pointerSync },
        operator: actor.username, entry_point: 'first-code', reason: '首次建码完成，当前生产执行版指针指向本版',
      });
      audit(db, {
        entity_type: 'md_maturity_application', entity_id: applicationId, action: 'complete',
        before_value: { status: 'pending_erp' }, after_value: { status: 'completed', code: receipt.erpCode, switchId },
        operator: actor.username, entry_point: 'first-code', reason: `试产申请办结（首次建${formalLabel}）`,
      });
      audit(db, {
        entity_type: 'md_first_code_attempt', entity_id: attemptId, action: 'receive',
        before_value: null, after_value: { outcome: 'success', erpCode: receipt.erpCode, erpName: receipt.erpName, simulated: true },
        operator: actor.username, entry_point: 'first-code', reason: receipt.message,
      });
       
      markChildTasksDone(db, applicationId, at);
       
      parentBomResult = ensureParentBomTasks(db, {
        actor: { userId: actor.userId, username: actor.username },
        triggerKind: 'child_first_code',
        childMaterialId: app.material_id,
        childRevisionId: app.revision_id,
        fromCode: facts.application.validationCode,
        toCode: String(receipt.erpCode),
      });
    }).immediate();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('RETRY_ALREADY_DONE') || message.includes('RETRY_ALREADY_CREATED')) {
      const detail = firstCodeFactsOf(db, applicationId);
      if (detail.application.status === 'completed') {
        return { already: true, completed: true, detail, attempt: null, parentBom: null };
      }
      throw AppError.conflict('该物料已有生产用途码或刚刚被其他窗口办理，不能重复建号；请刷新后查看', [
        { field: 'existing', message: detail.existingProduction?.code ?? '已有生产用途码' },
      ]);
    }
    if (message.includes('UNIQUE') || message.includes('SQLITE_CONSTRAINT')) {
      throw AppError.conflict(`该物料已有${formalLabel}，不能重复建号；请刷新后走接管/换绑路径`);
    }
    throw error;
  }

  return { already: false, completed: true, detail: firstCodeFactsOf(db, applicationId), attempt: null, parentBom: parentBomResult };
}
