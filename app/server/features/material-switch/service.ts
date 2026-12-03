import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { audit } from '../material-md/audit';
import { childPlanReadinessOf } from '../material-maturity/child-plan';
import { parentErpGateOf } from './release-gate';

/**
 * MATURITY-01 第三段：§9 生产执行版切换前的人工核查与处置证据。
 *
 * 本段只产出**可交接的核查与处置证据**：
 * - 不写 `md_material_revision.maturity`、不改 `md_erp_binding`、不写 `md_production_switch`；
 * - 不声称完成建码/切换/ERP 读回；
 * - 未知必须留说明，计算里绝不当 0；非零库存允许，但必须有处置与责任人。
 */

export type SwitchActor = { userId: number; username: string };

type ApplicationRow = {
  id: number; material_id: number; revision_id: number; status: string; next_node: string;
  validation_code: string | null; production_code: string | null;
  production_identity_id: number | null; production_revision_id: number | null;
  requested_by: string; requested_at: string;
  plm_no: string | null; mat_name: string; financial_category: number;
  revision_label: string | null; maturity: string | null; revision_seq: number;
};

type ProductionBindingRow = { binding_id: number; identity_id: number; revision_id: number; erp_code: string | null; revision_label: string | null };

type CheckRow = {
  id: number; application_id: number; material_id: number;
  production_identity_id: number | null; production_code: string;
  from_revision_id: number | null; to_revision_id: number;
  scope_text: string; as_of: string; basis: string;
  overall: 'clear' | 'has_old_business' | 'unknown'; note: string | null;
  request_key: string; checked_by: string; checked_by_id: number; checked_at: string;
};

type ItemRow = {
  id: number; check_id: number; category: 'stock' | 'purchase' | 'outsourcing' | 'production';
  state: 'none' | 'zero' | 'known' | 'unknown'; qty_text: string | null; unit: string | null; detail: string | null;
};

type DispositionRow = {
  id: number; check_id: number; category: 'stock' | 'purchase' | 'outsourcing' | 'production';
  action: 'finish_old' | 'consume_then_switch' | 'isolate' | 'rework' | 'return' | 'other';
  responsible: string; note: string | null;
  decided_by: string; decided_by_id: number; decided_at: string;
};

export const CATEGORY_LABEL: Record<string, string> = {
  stock: '库存', purchase: '未完采购', outsourcing: '未完成委外', production: '未完生产业务',
};
const STATE_LABEL: Record<string, string> = {
  none: '无此类业务', zero: '核查为 0', known: '有未完成业务', unknown: '未知（不当 0）',
};
const ACTION_LABEL: Record<string, string> = {
  finish_old: '按旧单完成', consume_then_switch: '耗尽再切', isolate: '隔离',
  rework: '返工', return: '退货', other: '其他处置',
};
export const CATEGORIES = ['stock', 'purchase', 'outsourcing', 'production'] as const;

export type SwitchCategory = typeof CATEGORIES[number];

export type SwitchItemView = {
  category: SwitchCategory; categoryLabel: string;
  state: 'none' | 'zero' | 'known' | 'unknown'; stateLabel: string;
  qtyText: string | null; unit: string | null; detail: string | null;
  dispositions: Array<{
    id: number; action: string; actionLabel: string; responsible: string;
    note: string | null; decidedBy: string; decidedAt: string;
  }>;
  latestDisposition: {
    id: number; action: string; actionLabel: string; responsible: string;
    note: string | null; decidedBy: string; decidedAt: string;
  } | null;
};

export type SwitchCheckView = {
  id: number; applicationId: number; materialId: number;
  productionCode: string; fromRevisionLabel: string | null; toRevisionLabel: string | null;
  scopeText: string; asOf: string; basis: string; note: string | null;
  overall: 'clear' | 'has_old_business' | 'unknown'; overallLabel: string;
  checkedBy: string; checkedAt: string;
  items: SwitchItemView[];
  pendingDispositions: Array<{ category: SwitchCategory; categoryLabel: string; stateLabel: string; qtyText: string | null; detail: string | null }>;
  unknownCategories: Array<{ category: SwitchCategory; categoryLabel: string; detail: string | null }>;
};

export type SwitchReadiness = {
  level: 'no_application' | 'closed' | 'erp_unverified' | 'children_pending' | 'erp_sync_pending'
    | 'no_check' | 'incomplete' | 'unknown' | 'disposition_missing' | 'ready';
  ready: boolean;
  reasons: string[];
  switchExecuted: false;
  erpReadback: false;
  nextStep: { roleLabel: string; action: string; detail: string };
};

function applicationOf(db: Db, applicationId: number): ApplicationRow {
  const row = db.prepare(`
    SELECT a.id, a.material_id, a.revision_id, a.status, a.next_node,
           a.validation_code, a.production_code, a.production_identity_id, a.production_revision_id,
           a.requested_by, a.requested_at,
           m.plm_no, m.mat_name, m.financial_category,
           r.revision_label, r.maturity, r.revision_seq
      FROM md_maturity_application a
      JOIN md_material m ON m.id = a.material_id
      JOIN md_material_revision r ON r.id = a.revision_id
     WHERE a.id = ?
  `).get(applicationId) as ApplicationRow | undefined;
  if (!row) throw AppError.notFound('试产申请不存在');
  return row;
}

function productionBindingOf(db: Db, materialId: number): ProductionBindingRow | undefined {
  return db.prepare(`
    SELECT b.id AS binding_id, b.erp_identity_id AS identity_id, b.revision_id, i.erp_code, r.revision_label
      FROM md_erp_binding b
      JOIN md_erp_identity i ON i.id = b.erp_identity_id
      LEFT JOIN md_material_revision r ON r.id = b.revision_id
     WHERE b.material_id = ? AND b.purpose = 'production' AND b.status = 'current' AND b.valid_to IS NULL
     ORDER BY b.id DESC LIMIT 1
  `).get(materialId) as ProductionBindingRow | undefined;
}

function revisionLabelOf(db: Db, revisionId: number | null): string | null {
  if (!revisionId) return null;
  const row = db.prepare('SELECT revision_label FROM md_material_revision WHERE id = ?').get(revisionId) as { revision_label: string | null } | undefined;
  return row?.revision_label ?? null;
}

function checksOf(db: Db, applicationId: number): CheckRow[] {
  return db.prepare('SELECT * FROM md_switch_check WHERE application_id = ? ORDER BY id DESC')
    .all(applicationId) as CheckRow[];
}

function itemsOf(db: Db, checkId: number): ItemRow[] {
  return db.prepare('SELECT * FROM md_switch_check_item WHERE check_id = ? ORDER BY rowid')
    .all(checkId) as ItemRow[];
}

function dispositionsOf(db: Db, checkId: number): DispositionRow[] {
  return db.prepare('SELECT * FROM md_switch_disposition WHERE check_id = ? ORDER BY id')
    .all(checkId) as DispositionRow[];
}

function latestDispositionOf(list: DispositionRow[], category: string): DispositionRow | undefined {
  return [...list].reverse().find((row) => row.category === category);
}

function dispositionView(row: DispositionRow) {
  return {
    id: row.id, action: row.action, actionLabel: ACTION_LABEL[row.action] ?? row.action,
    responsible: row.responsible, note: row.note, decidedBy: row.decided_by, decidedAt: row.decided_at,
  };
}

/** 最新 ERP 核对记录：换绑前核查的前提是“码/版本已核对一致” */
function latestErpCheckOf(db: Db, applicationId: number) {
  return db.prepare(`
    SELECT id, result, checked_by, checked_at, business_at
      FROM md_maturity_erp_check WHERE application_id = ? ORDER BY id DESC LIMIT 1
  `).get(applicationId) as { id: number; result: string; checked_by: string; checked_at: string; business_at: string } | undefined;
}

function checkView(row: CheckRow, items: ItemRow[], dispositions: DispositionRow[], fromLabel: string | null, toLabel: string | null): SwitchCheckView {
  const itemViews: SwitchItemView[] = items.map((item) => {
    const own = dispositions.filter((d) => d.category === item.category);
    const latest = own.length ? own[own.length - 1] : undefined;
    return {
      category: item.category,
      categoryLabel: CATEGORY_LABEL[item.category],
      state: item.state,
      stateLabel: STATE_LABEL[item.state] ?? item.state,
      qtyText: item.qty_text,
      unit: item.unit,
      detail: item.detail,
      dispositions: own.map(dispositionView),
      latestDisposition: latest ? dispositionView(latest) : null,
    };
  });
  const pending = itemViews.filter((item) => item.state === 'known' && !item.latestDisposition)
    .map((item) => ({ category: item.category, categoryLabel: item.categoryLabel, stateLabel: item.stateLabel, qtyText: item.qtyText, detail: item.detail }));
  const unknowns = itemViews.filter((item) => item.state === 'unknown')
    .map((item) => ({ category: item.category, categoryLabel: item.categoryLabel, detail: item.detail }));
  return {
    id: row.id,
    applicationId: row.application_id,
    materialId: row.material_id,
    productionCode: row.production_code,
    fromRevisionLabel: fromLabel,
    toRevisionLabel: toLabel,
    scopeText: row.scope_text,
    asOf: row.as_of,
    basis: row.basis,
    note: row.note,
    overall: row.overall,
    overallLabel: row.overall === 'clear' ? '无旧业务' : row.overall === 'has_old_business' ? '有旧业务' : '存在未知',
    checkedBy: row.checked_by,
    checkedAt: row.checked_at,
    items: itemViews,
    pendingDispositions: pending,
    unknownCategories: unknowns,
  };
}

function readinessOf(
  db: Db,
  app: ApplicationRow, latest: SwitchCheckView | null, erpCheck: ReturnType<typeof latestErpCheckOf>,
  childPlan: ReturnType<typeof childPlanReadinessOf>,
): SwitchReadiness {
  const base = { switchExecuted: false as const, erpReadback: false as const };
  if (app.status !== 'pending_erp') {
    return {
      ...base, level: 'closed', ready: false,
      reasons: [`申请当前状态是 ${app.status}，不在待办理`],
      nextStep: { roleLabel: '—', action: '本申请已不在待办', detail: '只有待 ERP 核对/换绑的申请需要 §9 核查。' },
    };
  }
   
  const erpGate = parentErpGateOf(db, Number(app.material_id));
  if (erpGate.blocked) {
    return {
      ...base, level: 'erp_sync_pending', ready: false,
      reasons: erpGate.reasons,
      nextStep: {
        roleLabel: '物料管理员', action: `先读回父 BOM ${erpGate.pendingCount} 项，再换绑`,
        detail: `${erpGate.pending.map((task) => task.taskNo ?? '—').join('、')} 仍未读回一致；`
          + '按 G04，必要父 BOM 全部核对成功前不放行新的 ERP 业务（本次换绑）。',
      },
    };
  }
  if (!erpCheck || erpCheck.result !== 'verified') {
    return {
      ...base, level: 'erp_unverified', ready: false,
      reasons: [erpCheck ? `最近一次 ERP 核对结论是 ${erpCheck.result}，不是“核对一致”` : '还没有 ERP 码/版本核对记录'],
      nextStep: {
        roleLabel: '物料管理员', action: '先完成 ERP 码/版本核对并记为核对一致',
        detail: '换绑前核查以“码与版本已核对一致”为前提；先补齐核对记录，再登记库存与未完业务。',
      },
    };
  }
  if (childPlan.hasPlan && childPlan.pending > 0) {
    return {
      ...base, level: 'children_pending', ready: false,
      reasons: [childPlan.detail],
      nextStep: {
        roleLabel: 'NPI / 物料管理员', action: `先办结整机子件 ${childPlan.pending} 项，再换绑`,
        detail: `${childPlan.detail}；子件任务从整机申请的「整机子件计划」领取，完成后本项自动放行。`,
      },
    };
  }
  if (!latest) {
    return {
      ...base, level: 'no_check', ready: false,
      reasons: ['还没有换绑前的库存与未完业务核查记录'],
      nextStep: {
        roleLabel: '物料管理员', action: '登记当前生产码的库存与未完业务',
        detail: '按 §9 查当前生产用途码的库存及未完采购、委外、生产业务，记录范围、时点与依据；查不到标“未知”，不能填 0。',
      },
    };
  }
  if (latest.items.length < CATEGORIES.length) {
    return {
      ...base, level: 'incomplete', ready: false,
      reasons: ['核查没有覆盖库存/未完采购/委外/生产业务四类'],
      nextStep: { roleLabel: '物料管理员', action: '补齐四类核查证据', detail: '四类缺一不可；一条记录本身不构成放行。' },
    };
  }
  if (latest.unknownCategories.length > 0) {
    return {
      ...base, level: 'unknown', ready: false,
      reasons: latest.unknownCategories.map((item) => `${item.categoryLabel}：未知，不能当作零${item.detail ? `（${item.detail}）` : ''}`),
      nextStep: {
        roleLabel: '物料管理员 / 负责人', action: '补齐未知项或由负责人明确裁决',
        detail: '“未知”不是 0：先补齐数量与范围；确实查不到的，由负责人裁决并留痕后才能往下走。',
      },
    };
  }
  if (latest.pendingDispositions.length > 0) {
    return {
      ...base, level: 'disposition_missing', ready: false,
      reasons: latest.pendingDispositions.map((item) => `${item.categoryLabel}有未完成业务，处置与责任人未定`),
      nextStep: {
        roleLabel: 'NPI', action: '逐类记录处置方式与责任人',
        detail: '按 §9 由 NPI 对发现的旧业务明确处置（按旧单完成/耗尽再切/隔离/返工/退货等）并指定责任人；未定处置不能切换。',
      },
    };
  }
  return {
    ...base, level: 'ready', ready: true,
    reasons: [],
    nextStep: {
      roleLabel: '物料管理员', action: '执行换绑（本段不执行）',
      detail: '证据已可交接：码/版本核对一致、四类核查齐备、旧业务已定处置与责任人。切换与 ERP 读回属于下一段，本段未执行。',
    },
  };
}

export function switchReadinessOf(db: Db, applicationId: number) {
  const app = applicationOf(db, applicationId);
  const production = productionBindingOf(db, app.material_id);
  const erpCheck = latestErpCheckOf(db, applicationId);
  const rows = checksOf(db, applicationId);
  const checks = rows.map((row) => {
    const fromLabel = revisionLabelOf(db, row.from_revision_id);
    return checkView(row, itemsOf(db, row.id), dispositionsOf(db, row.id), fromLabel, revisionLabelOf(db, row.to_revision_id));
  });
  const latest = checks[0] ?? null;
  const childPlan = childPlanReadinessOf(db, applicationId);
  const readiness = readinessOf(db, app, latest, erpCheck, childPlan);
  return {
    application: {
      id: app.id,
      requestNo: `MAT-${String(app.id).padStart(4, '0')}`,
      materialId: app.material_id,
      plmNo: app.plm_no,
      name: app.mat_name,
      financialCategory: app.financial_category,
      codeLabel: app.financial_category === 3 ? '1 码' : '正式码',
      status: app.status,
      nextNode: app.next_node,
      validationCode: app.validation_code,
      productionCode: production?.erp_code ?? app.production_code,
      productionBindingId: production?.binding_id ?? null,
      productionBindingRevision: production?.revision_id ?? app.production_revision_id,
      productionBindingLabel: production?.revision_label ?? revisionLabelOf(db, app.production_revision_id),
      toRevisionId: app.revision_id,
      toRevisionLabel: app.revision_label,
      toMaturity: app.maturity,
      requestedBy: app.requested_by,
      requestedAt: app.requested_at,
    },
    erpCheck: erpCheck
      ? { id: erpCheck.id, result: erpCheck.result, checkedBy: erpCheck.checked_by, checkedAt: erpCheck.checked_at, businessAt: erpCheck.business_at }
      : null,
    latestCheck: latest,
    checks,
    childPlan,
    readiness,
  };
}

export type SwitchReadinessView = ReturnType<typeof switchReadinessOf>;

const itemInput = z.object({
  category: z.enum(CATEGORIES),
  state: z.enum(['none', 'zero', 'known', 'unknown']),
  qtyText: z.string().trim().max(60).nullish(),
  unit: z.string().trim().max(20).nullish(),
  detail: z.string().trim().max(400).nullish(),
});

const checkInput = z.object({
  requestKey: z.string().trim().min(8).max(80),
  scopeText: z.string().trim().min(1).max(400),
  asOf: z.string().trim().min(10).max(40),
  basis: z.string().trim().min(1).max(600),
  note: z.string().trim().max(400).nullish(),
  items: z.array(itemInput).length(4, '库存、未完采购、委外、生产业务四类必须各一条'),
});

function assertItems(items: z.infer<typeof itemInput>[]): void {
  const seen = new Set(items.map((item) => item.category));
  if (seen.size !== 4) throw AppError.badRequest('库存、未完采购、委外、生产业务四类必须各一条，不能重复');
  for (const item of items) {
    if (item.category === 'stock' && item.state === 'none') {
      throw AppError.badRequest('库存只能是：核查为 0 / 有数量 / 未知', [{ field: 'stock', message: '库存没有“无此类业务”' }]);
    }
    if (item.category !== 'stock' && item.state === 'zero') {
      throw AppError.badRequest(`${CATEGORY_LABEL[item.category]}请用“无此类业务”表示 0，不要用“核查为 0”`, [{ field: item.category, message: '该类别应为：无此类业务 / 有未完成业务 / 未知' }]);
    }
    if (item.state === 'known' && !(item.qtyText ?? '').trim()) {
      throw AppError.badRequest(`${CATEGORY_LABEL[item.category]}有未完成业务时必须写数量`, [{ field: item.category, message: '缺数量文本' }]);
    }
    if (item.category === 'stock' && item.state === 'known' && !(item.unit ?? '').trim()) {
      throw AppError.badRequest('库存有数量时必须写单位', [{ field: 'stock', message: '缺单位' }]);
    }
    if (item.state === 'unknown' && !(item.detail ?? '').trim()) {
      throw AppError.badRequest(`${CATEGORY_LABEL[item.category]}标“未知”时必须说明查不到什么`, [{ field: item.category, message: '未知必须带说明' }]);
    }
  }
}

export function recordSwitchCheck(db: Db, actor: SwitchActor, applicationId: number, raw: unknown) {
  const parsed = checkInput.safeParse(raw ?? {});
  if (!parsed.success) {
    throw AppError.badRequest('核查内容不完整', parsed.error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })));
  }
  const input = parsed.data;
  assertItems(input.items);
  const asOf = new Date(input.asOf);
  if (Number.isNaN(asOf.getTime())) throw AppError.badRequest('业务时点不是合法时间');

  const existing = db.prepare('SELECT * FROM md_switch_check WHERE request_key = ?').get(input.requestKey) as CheckRow | undefined;
  if (existing) {
    if (existing.application_id !== applicationId) {
      throw AppError.conflict('该请求键已被另一张申请使用；请重新打开弹窗再提交');
    }
    return { already: true, detail: switchReadinessOf(db, applicationId) };
  }

  const app = applicationOf(db, applicationId);
  if (app.status !== 'pending_erp') throw AppError.conflict(`申请当前是 ${app.status}，不在待换绑`);
  const erpCheck = latestErpCheckOf(db, applicationId);
  if (!erpCheck || erpCheck.result !== 'verified') {
    throw AppError.conflict('先完成 ERP 码/版本核对并记为“核对一致”，再登记换绑前核查');
  }
  const production = productionBindingOf(db, app.material_id);
  const productionCode = production?.erp_code ?? app.production_code;
  if (!productionCode) throw AppError.conflict('该申请还没有生产用途码；先完成建码/接管再核查换绑');

  const overall: CheckRow['overall'] = input.items.some((item) => item.state === 'unknown')
    ? 'unknown'
    : input.items.some((item) => item.state === 'known')
      ? 'has_old_business'
      : 'clear';
  const at = now();
  let checkId = 0;
  db.transaction(() => {
    const info = db.prepare(`
      INSERT INTO md_switch_check
        (application_id, material_id, production_identity_id, production_code,
         from_revision_id, to_revision_id, scope_text, as_of, basis, overall, note,
         request_key, checked_by, checked_by_id, checked_at, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      applicationId, app.material_id, production?.identity_id ?? app.production_identity_id, productionCode,
      production?.revision_id ?? app.production_revision_id, app.revision_id,
      input.scopeText, asOf.toISOString(), input.basis, overall, input.note?.trim() || null,
      input.requestKey, actor.username, actor.userId, at, at,
    );
    checkId = Number(info.lastInsertRowid);
    const insertItem = db.prepare(`
      INSERT INTO md_switch_check_item (check_id, category, state, qty_text, unit, detail)
      VALUES (?,?,?,?,?,?)
    `);
    for (const item of input.items) {
      insertItem.run(checkId, item.category, item.state,
        item.qtyText?.trim() || null, item.unit?.trim() || null, item.detail?.trim() || null);
    }
    audit(db, {
      entity_type: 'md_switch_check',
      entity_id: checkId,
      action: 'record',
      before_value: null,
      after_value: {
        applicationId, productionCode, overall,
        items: input.items.map((item) => ({ category: item.category, state: item.state, qty: item.qtyText ?? null, unit: item.unit ?? null })),
      },
      operator: actor.username,
      entry_point: 'switch-readiness',
      reason: `换绑前核查：${input.scopeText}`,
    });
  })();

  return { already: false, checkId, detail: switchReadinessOf(db, applicationId) };
}

const dispositionInput = z.object({
  category: z.enum(CATEGORIES),
  action: z.enum(['finish_old', 'consume_then_switch', 'isolate', 'rework', 'return', 'other']),
  responsible: z.string().trim().min(1).max(60),
  note: z.string().trim().max(400).nullish(),
});

export function recordSwitchDisposition(db: Db, actor: SwitchActor, checkId: number, raw: unknown) {
  const parsed = dispositionInput.safeParse(raw ?? {});
  if (!parsed.success) {
    throw AppError.badRequest('处置内容不完整', parsed.error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })));
  }
  const input = parsed.data;
  const check = db.prepare('SELECT * FROM md_switch_check WHERE id = ?').get(checkId) as CheckRow | undefined;
  if (!check) throw AppError.notFound('核查记录不存在');
  const app = applicationOf(db, check.application_id);
  if (app.status !== 'pending_erp') throw AppError.conflict(`申请当前是 ${app.status}，不在待换绑`);
  const item = db.prepare('SELECT * FROM md_switch_check_item WHERE check_id = ? AND category = ?')
    .get(checkId, input.category) as ItemRow | undefined;
  if (!item) throw AppError.badRequest('这条核查里没有该类别');
  if (item.state !== 'known') throw AppError.conflict('只有“有未完成业务”的类别需要处置');

  const at = now();
  let id = 0;
  db.transaction(() => {
    const info = db.prepare(`
      INSERT INTO md_switch_disposition
        (check_id, category, action, responsible, note, decided_by, decided_by_id, decided_at, created_at)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(checkId, input.category, input.action, input.responsible, input.note?.trim() || null,
      actor.username, actor.userId, at, at);
    id = Number(info.lastInsertRowid);
    audit(db, {
      entity_type: 'md_switch_disposition',
      entity_id: id,
      action: 'record',
      before_value: null,
      after_value: { checkId, category: input.category, action: input.action, responsible: input.responsible },
      operator: actor.username,
      entry_point: 'switch-disposition',
      reason: input.note?.trim() || `旧业务处置：${CATEGORY_LABEL[input.category]}`,
    });
  })();
  return { id, detail: switchReadinessOf(db, check.application_id) };
}

/** NPI 待处置队列：只看最新一条核查，列出还没定处置的“有未完成业务”类别 */
export function switchDispositionQueue(db: Db) {
  const rows = db.prepare(`
    SELECT c.application_id, MAX(c.id) AS check_id
      FROM md_switch_check c
      JOIN md_maturity_application a ON a.id = c.application_id
     WHERE a.status = 'pending_erp'
     GROUP BY c.application_id
     ORDER BY check_id DESC
  `).all() as Array<{ application_id: number; check_id: number }>;
  return {
    items: rows.map((row) => {
      const detail = switchReadinessOf(db, row.application_id);
      return {
        applicationId: row.application_id,
        requestNo: detail.application.requestNo,
        materialId: detail.application.materialId,
        plmNo: detail.application.plmNo,
        name: detail.application.name,
        productionCode: detail.application.productionCode,
        fromRevisionLabel: detail.application.productionBindingLabel,
        toRevisionLabel: detail.application.toRevisionLabel,
        check: detail.latestCheck,
        readiness: detail.readiness,
        pending: detail.latestCheck?.pendingDispositions ?? [],
      };
    }),
  };
}
