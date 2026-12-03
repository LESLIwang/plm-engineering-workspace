import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { audit } from '../material-md/audit';
import { erpNameFor, isDualCodeCategory } from '../../../shared/erp-code-rule';
import { syncProductionPointer } from '../material-switch/pointer-consistency';
import { maturityViewOf, type MaturityActor, type MaturityApplicationView } from './service';
import { recordLegacyCountersign } from './schema';

 

/**
 * R6：SQE 能力按权限点 `maturity.sqe` 判定，不再绑定角色码或用户名。
 * 换用户名、改角色名，只要该角色被授予此权限即可办理；管理员仍不能代替。
 */
const SQE_PERMISSION = 'maturity.sqe';

type RoleInfo = { code: string; isAdmin: number; status: string };

function roleInfoOf(db: Db, actor: MaturityActor): RoleInfo {
  const row = db.prepare(`
    SELECT r.code, u.isAdmin, u.status
      FROM users u JOIN roles r ON r.id = u.roleId
     WHERE u.id = ?
  `).get(actor.userId) as RoleInfo | undefined;
  if (!row) throw AppError.unauthorized('账号不存在或已停用');
  return row;
}

function hasRolePermission(db: Db, actor: MaturityActor, permission: string): boolean {
  return Boolean(db.prepare(`
    SELECT 1 FROM users u
      JOIN role_permissions rp ON rp.roleId = u.roleId
      JOIN permissions p ON p.id = rp.permissionId AND p.code = ?
     WHERE u.id = ? AND u.status = '启用'
  `).get(permission, actor.userId));
}

function assertSqe(db: Db, actor: MaturityActor): void {
  const role = roleInfoOf(db, actor);
  if (role.status !== '启用' || Number(role.isAdmin) === 1
    || !hasRolePermission(db, actor, SQE_PERMISSION)) {
    throw AppError.forbidden('需要成熟度 SQE 确认权限（maturity.sqe，按角色授权；管理员不能代替）');
  }
}

function assertErpRole(db: Db, actor: MaturityActor): void {
  const role = roleInfoOf(db, actor);
  if (role.status !== '启用' || Number(role.isAdmin) === 1 || !hasRolePermission(db, actor, 'erp.confirm')) {
    throw AppError.forbidden('需要物料管理员岗位（erp.confirm，按角色授权；管理员不能代替）');
  }
}

type ApplicationRow = {
  id: number;
  material_id: number;
  revision_id: number;
  from_maturity: string;
  to_maturity: string;
  target_maturity: string;
  status: string;
  next_node: string;
  flow_version: string;
  requested_by: string;
  requested_by_id: number;
  requested_at: string;
  note: string | null;
  production_code: string | null;
  production_identity_id: number | null;
  production_revision_id: number | null;
  plm_no: string | null;
  mat_name: string;
  revision_label: string | null;
  revision_maturity: string | null;
  financial_category: number;
};

const APPLICATION_SELECT = `
  SELECT a.*, m.plm_no, m.mat_name, r.revision_label, r.maturity AS revision_maturity,
         r.financial_category
    FROM md_maturity_application a
    JOIN md_material m ON m.id = a.material_id
    JOIN md_material_revision r ON r.id = a.revision_id
`;

function applicationOf(db: Db, id: number): ApplicationRow | undefined {
  return db.prepare(`${APPLICATION_SELECT} WHERE a.id = ?`).get(id) as ApplicationRow | undefined;
}

function taskOf(row: ApplicationRow) {
  const revision = row.revision_label ?? `#${row.revision_id}`;
  return {
    applicationId: row.id,
    requestNo: `MAT-${String(row.id).padStart(4, '0')}`,
    materialId: row.material_id,
    plmNo: row.plm_no,
    name: row.mat_name,
    revisionId: row.revision_id,
    revisionLabel: row.revision_label,
    fromMaturity: row.from_maturity,
    toMaturity: row.to_maturity,
    status: row.status,
    legacyFlow: row.flow_version !== 'sqe_v2',
    statusLabel: row.status === 'pending_sqe'
      ? (row.flow_version === 'sqe_v2' ? '待 SQE 确认' : '旧流程待 SQE 补签')
      : row.status === 'pending_erp' ? '待物料管理员核实生产码'
        : row.status === 'returned' ? '已退回' : '已办结',
    materialLabel: `${row.plm_no ?? '—'} ${revision} ${row.from_maturity} · 申请 ${row.to_maturity}`,
    requestedBy: row.requested_by,
    requestedAt: row.requested_at,
    note: row.note,
    maturity: row.revision_maturity,
    nextAction: row.status === 'pending_sqe' ? 'SQE 确认或退回'
      : row.status === 'pending_erp' ? '物料管理员核实/建立生产码'
        : row.status === 'returned' ? 'NPI 处理后重提' : null,
    actionable: row.status === 'pending_sqe',
  };
}

function applicationsOfActor(db: Db, actor: MaturityActor, limit = 50) {
  const rows = db.prepare(`${APPLICATION_SELECT}
    WHERE a.requested_by_id = ?
    ORDER BY a.id DESC LIMIT ?`).all(actor.userId, limit) as ApplicationRow[];
  return rows.map(row=>{
    const task=taskOf(row);
    const stage=['pending_sqe','returned'].includes(row.status) ? nativeReview(db,'maturity',row.id) : null;
    if (!stage) return task;
    return {...task,statusLabel:stage.name+(stage.returned?'已退回':'待办理'),
      nextAction:stage.returned?'NPI 补充后重新提交':'等待'+stage.roleName+'办理「'+stage.name+'」',actionable:false};
  });
}

function sqeQueueOf(db: Db) {
  // R6：旧流程在途（legacy_erp）被迁移回 pending_sqe 后，同样进入待办，
  // 由持 maturity.sqe 权限的岗位实际补签；迁移本身不代签。
  const rows = db.prepare(`${APPLICATION_SELECT}
    WHERE a.status = 'pending_sqe'
      AND NOT EXISTS (SELECT 1 FROM fc_instance f WHERE f.business_id=a.id AND f.kind='maturity' AND f.status='pending')
    ORDER BY CASE WHEN a.flow_version = 'sqe_v2' THEN 1 ELSE 0 END, a.requested_at, a.id
  `).all() as ApplicationRow[];
  return rows.map(taskOf);
}

function sqeHistoryOf(db: Db, actor: MaturityActor, limit = 50) {
  const rows = db.prepare(`${APPLICATION_SELECT}
    WHERE a.id IN (
      SELECT d.application_id FROM md_maturity_sqe_decision d
       WHERE d.decided_by_id = ?
    )
    ORDER BY a.id DESC LIMIT ?`).all(actor.userId, limit) as ApplicationRow[];
  return rows.map(taskOf);
}

export function maturityTaskBoard(db: Db, actor: MaturityActor) {
  const role = roleInfoOf(db, actor);
  const isSqe = role.status === '启用' && Number(role.isAdmin) !== 1
    && hasRolePermission(db, actor, SQE_PERMISSION);
  const initiated = applicationsOfActor(db, actor);
  const sqeQueue = isSqe ? sqeQueueOf(db) : [];
  return {
    capabilities: {
      canInitiate: hasRolePermission(db, actor, 'material.approve'),
      canSqeDecision: isSqe,
    },
    initiated,
    sqeQueue,
    npiHistory: initiated.filter((item) => item.status === 'completed'),
    sqeHistory: isSqe ? sqeHistoryOf(db, actor) : [],
    summary: { total: sqeQueue.length },
    tasks: sqeQueue,
  };
}

const decisionInput = z.object({
  action: z.enum(['confirm', 'return']).nullish(),
  decision: z.enum(['confirm', 'return']).nullish(),
  requestKey: z.string().trim().min(8).max(80),
  note: z.string().trim().max(500).nullish(),
}).strict().superRefine((value, ctx) => {
  const action = value.action ?? value.decision;
  if (!action) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '缺少 action/decision（confirm 或 return）' });
    return;
  }
  if (action === 'return' && (!value.note || value.note.trim().length === 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '退回必须填写说明' });
  }
});

export type SqeDecisionResult = {
  already: boolean;
  application: MaturityApplicationView | null;
  conclusion: string;
};

function decisionByKey(db: Db, requestKey: string) {
  return db.prepare(`
    SELECT id, application_id, action, note, decided_by, decided_at
      FROM md_maturity_sqe_decision WHERE request_key = ?
  `).get(requestKey) as {
    id: number; application_id: number; action: string; note: string | null;
    decided_by: string; decided_at: string;
  } | undefined;
}

function applicationViewOf(db: Db, row: ApplicationRow): MaturityApplicationView | null {
  return maturityViewOf(db, row.material_id, row.revision_id).application;
}

import { guardNative, nativeReview } from '../flow-center/model';

export function decideSqe(
  db: Db,
  actor: MaturityActor,
  applicationId: number,
  raw: unknown,
): SqeDecisionResult {
  assertSqe(db, actor);
  const parsed = decisionInput.safeParse(raw ?? {});
  if (!parsed.success) {
    throw AppError.badRequest(parsed.error.issues[0]?.message ?? 'SQE 决策参数不合法');
  }
  const action = (parsed.data.action ?? parsed.data.decision)!;
  const requestKey = parsed.data.requestKey;
  const note = parsed.data.note?.trim() || null;

  const existing = decisionByKey(db, requestKey);
  if (existing) {
    if (Number(existing.application_id) !== Number(applicationId)) {
      throw AppError.conflict('该 requestKey 已用于其他申请，请重新生成');
    }
    if (existing.action !== action) {
      throw AppError.conflict('该 requestKey 已用于另一动作，请重新生成');
    }
    const row = applicationOf(db, applicationId);
    return {
      already: true,
      application: row ? applicationViewOf(db, row) : null,
      conclusion: existing.action === 'return' ? '已退回（幂等重放）' : '已确认（幂等重放）',
    };
  }

  guardNative(db,'maturity',applicationId);
  const before = applicationOf(db, applicationId);
  if (!before) throw AppError.notFound('成熟度申请不存在');
  if (before.status !== 'pending_sqe') {
    if (before.status === 'completed' && before.target_maturity === 'T3' && action === 'confirm') {
      return {
        already: true,
        application: applicationViewOf(db, before),
        conclusion: '该申请已办结（T3 已生效）',
      };
    }
    throw AppError.conflict(`申请当前状态是 ${before.status}，不在待 SQE 确认`);
  }
  // R6：旧流程在途申请允许在迁移回 pending_sqe 后由 SQE 实际补签；
  // 补签成功后 flow_version 转为 sqe_v2 并写迁移账（记录办理人与节点）。
  const legacyCountersign = before.flow_version !== 'sqe_v2';

  const view = maturityViewOf(db, before.material_id, before.revision_id);
  const target = before.target_maturity;
  const at = now();
  let conclusion = '';

  if (action === 'confirm' && target === 'T3') {
    if (before.from_maturity !== 'T2' || before.to_maturity !== 'T3') {
      throw AppError.conflict('T3 申请必须是 T2→T3');
    }
    if (view.revision.maturity !== 'T2') {
      throw AppError.conflict(`所选版本当前成熟度为 ${view.revision.maturity ?? '缺失'}，T3 确认要求 T2`);
    }
    if (!view.t3.canConfirm) {
      throw AppError.conflict('当前不满足 T3 确认条件', view.t3.reasons.map((reason, index) => ({
        field: `t3:${index}`, message: reason,
      })));
    }
    if (!view.currentProduction || Number(view.currentProduction.revisionId) !== Number(before.revision_id)) {
      throw AppError.conflict('T3 只能沿用本版当前生产码；当前生产码未绑定本版，请先核对绑定/指针');
    }
  }

  try {
    db.transaction(() => {
      const fresh = applicationOf(db, applicationId);
      if (!fresh || fresh.status !== 'pending_sqe') throw new Error('NOT_PENDING_SQE');

      db.prepare(`
        INSERT INTO md_maturity_sqe_decision
          (application_id, action, request_key, note, decided_by, decided_by_id, decided_at, created_at)
        VALUES (?,?,?,?,?,?,?,?)
      `).run(applicationId, action, requestKey, note, actor.username, actor.userId, at, at);

      if (action === 'return') {
        const updated = db.prepare(`
          UPDATE md_maturity_application
             SET status = 'returned', next_node = 'sqe_decision',
                 flow_version = 'sqe_v2', updated_at = ?
           WHERE id = ? AND status = 'pending_sqe'
        `).run(at, applicationId);
        if (Number(updated.changes) !== 1) throw new Error('NOT_PENDING_SQE');
        if (legacyCountersign) {
          recordLegacyCountersign(db, {
            applicationId,
            fromStatus: 'pending_sqe',
            fromNextNode: 'sqe_decision',
            toStatus: 'returned',
            toNextNode: 'sqe_decision',
            operator: actor.username,
            operatorId: actor.userId,
            at,
            action: 'return',
          });
        }
        audit(db, {
          entity_type: 'material_maturity_application',
          entity_id: applicationId,
          action: 'sqe-return',
          before_value: { status: 'pending_sqe', maturity: fresh.from_maturity, target, legacyFlow: legacyCountersign },
          after_value: { status: 'returned', maturity: fresh.from_maturity, flowVersion: 'sqe_v2' },
          operator: actor.username,
          entry_point: legacyCountersign ? 'maturity-sqe-countersign' : 'maturity-sqe',
          reason: `${legacyCountersign ? '旧流程补签：' : ''}${note ?? 'SQE 退回'}`,
        });
        conclusion = `${legacyCountersign ? '旧流程补签已记录，' : ''}已退回，NPI 处理后可在同一申请重提`;
        return;
      }

      if (target === 'T2') {
        const updated = db.prepare(`
          UPDATE md_maturity_application
             SET status = 'pending_erp', next_node = 'production_code',
                 flow_version = 'sqe_v2', updated_at = ?
           WHERE id = ? AND status = 'pending_sqe'
        `).run(at, applicationId);
        if (Number(updated.changes) !== 1) throw new Error('NOT_PENDING_SQE');
        if (legacyCountersign) {
          recordLegacyCountersign(db, {
            applicationId,
            fromStatus: 'pending_sqe',
            fromNextNode: 'sqe_decision',
            toStatus: 'pending_erp',
            toNextNode: 'production_code',
            operator: actor.username,
            operatorId: actor.userId,
            at,
            action: 'confirm',
          });
        }
        audit(db, {
          entity_type: 'material_maturity_application',
          entity_id: applicationId,
          action: 'sqe-confirm',
          before_value: { status: 'pending_sqe', maturity: fresh.from_maturity, target, legacyFlow: legacyCountersign },
          after_value: { status: 'pending_erp', maturity: fresh.from_maturity, target, nextNode: 'production_code', flowVersion: 'sqe_v2' },
          operator: actor.username,
          entry_point: legacyCountersign ? 'maturity-sqe-countersign' : 'maturity-sqe',
          reason: `${legacyCountersign ? '旧流程补签：' : ''}${note ?? 'SQE 确认 T1→T2，待物料管理员核实/建立生产用途码'}`,
        });
        conclusion = `${legacyCountersign ? '旧流程补签已记录，' : ''}已确认，待物料管理员核实/建立生产用途码后 T2 生效`;
        return;
      }

      // T3：只确认，不建码/不换绑；沿用本版当前生产码
      const production = view.currentProduction!;
      db.prepare(`
        INSERT INTO md_maturity_confirm
          (material_id, revision_id, from_maturity, to_maturity, category,
           production_identity_id, production_code, erp_name, request_key, note,
           confirmed_by, confirmed_by_id, confirmed_at, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        fresh.material_id, fresh.revision_id, 'T2', 'T3', fresh.financial_category,
        production.identityId, production.code,
        erpNameFor(fresh.mat_name, fresh.financial_category, 'T3'),
        requestKey, note, actor.username, actor.userId, at, at,
      );
      const maturityUpdate = db.prepare(`
        UPDATE md_material_revision SET maturity = 'T3', updated_at = ?
         WHERE id = ? AND maturity = 'T2'
      `).run(at, fresh.revision_id);
      if (Number(maturityUpdate.changes) !== 1) throw new Error('T3_REVISION_NOT_T2');
      const completed = db.prepare(`
        UPDATE md_maturity_application
           SET status = 'completed', next_node = 'completed',
               production_identity_id = ?, production_code = ?, production_revision_id = ?,
               flow_version = 'sqe_v2', updated_at = ?
         WHERE id = ? AND status = 'pending_sqe'
      `).run(production.identityId, production.code, fresh.revision_id, at, applicationId);
      if (Number(completed.changes) !== 1) throw new Error('NOT_PENDING_SQE');
      if (legacyCountersign) {
        recordLegacyCountersign(db, {
          applicationId,
          fromStatus: 'pending_sqe',
          fromNextNode: 'sqe_decision',
          toStatus: 'completed',
          toNextNode: 'completed',
          operator: actor.username,
          operatorId: actor.userId,
          at,
          action: 'confirm',
        });
      }
      audit(db, {
        entity_type: 'md_material_revision',
        entity_id: fresh.revision_id,
        action: 'maturity',
        before_value: { maturity: 'T2' },
        after_value: { maturity: 'T3' },
        operator: actor.username,
        entry_point: 'maturity-sqe',
        reason: 'SQE 确认 T2→T3，沿用原生产码，不建码/不换绑',
      });
      audit(db, {
        entity_type: 'material_maturity_application',
        entity_id: applicationId,
        action: 'complete',
        before_value: { status: 'pending_sqe', maturity: 'T2', legacyFlow: legacyCountersign },
        after_value: { status: 'completed', maturity: 'T3', productionCode: production.code, flowVersion: 'sqe_v2' },
        operator: actor.username,
        entry_point: legacyCountersign ? 'maturity-sqe-countersign' : 'maturity-sqe',
        reason: `${legacyCountersign ? '旧流程补签：' : ''}${note ?? 'SQE 确认 T2→T3，T3 生效'}`,
      });
      conclusion = `${legacyCountersign ? '旧流程补签已记录，' : ''}已确认，T3 生效，沿用生产码 ${production.code}`;
    })();
  } catch (error) {
    const message = String(error);
    if (message.includes('UNIQUE') || message.includes('SQLITE_CONSTRAINT')) {
      const replay = decisionByKey(db, requestKey);
      if (replay && Number(replay.application_id) === Number(applicationId) && replay.action === action) {
        const row = applicationOf(db, applicationId);
        return { already: true, application: row ? applicationViewOf(db, row) : null, conclusion: '已处理（幂等重放）' };
      }
    }
    throw error;
  }

  const after = applicationOf(db, applicationId);
  return { already: false, application: after ? applicationViewOf(db, after) : null, conclusion };
}

const manualCodeInput = z.object({
  requestKey: z.string().trim().min(8).max(80),
  erpCode: z.string().trim().min(1).max(64),
  basis: z.string().trim().min(2).max(1000),
  businessAt: z.string().trim().min(4).max(64),
  note: z.string().trim().max(500).nullish(),
}).strict();

export type ManualProductionCodeResult = {
  already: boolean;
  application: MaturityApplicationView | null;
  erpCode: string;
};

export function registerManualProductionCode(
  db: Db,
  actor: MaturityActor,
  applicationId: number,
  raw: unknown,
): ManualProductionCodeResult {
  assertErpRole(db, actor);
  const parsed = manualCodeInput.safeParse(raw ?? {});
  if (!parsed.success) {
    throw AppError.badRequest(parsed.error.issues[0]?.message ?? '生产码登记参数不合法');
  }
  const input = parsed.data;
  const existing = db.prepare('SELECT * FROM md_maturity_manual_code WHERE request_key = ?')
    .get(input.requestKey) as { application_id: number; erp_code: string } | undefined;
  if (existing) {
    if (Number(existing.application_id) !== Number(applicationId) || existing.erp_code !== input.erpCode) {
      throw AppError.conflict('该 requestKey 已用于其他申请或不同码，请重新生成');
    }
    const row = applicationOf(db, applicationId);
    return { already: true, application: row ? applicationViewOf(db, row) : null, erpCode: existing.erp_code };
  }

  const before = applicationOf(db, applicationId);
  if (!before) throw AppError.notFound('成熟度申请不存在');
  if (before.status !== 'pending_erp') {
    throw AppError.conflict(`申请当前状态是 ${before.status}，不在待物料管理员办理`);
  }
  if (before.target_maturity !== 'T2') {
    throw AppError.conflict('该端点只办理 T1→T2 的生产码登记；T3 只确认、不建码');
  }
  const category = Number(before.financial_category);
  if (category === 3 || isDualCodeCategory(category)) {
    throw AppError.conflict('3/5/10 类走既有建码/换绑入口；本端点只登记其他类别的实际生产用途码');
  }
  if (before.revision_maturity !== 'T1') {
    throw AppError.conflict(`所选版本当前成熟度为 ${before.revision_maturity ?? '缺失'}，T1→T2 要求 T1`);
  }
  const current = db.prepare(`
    SELECT b.id, b.revision_id, i.id AS identity_id, i.erp_code
      FROM md_erp_binding b JOIN md_erp_identity i ON i.id = b.erp_identity_id
     WHERE b.material_id = ? AND b.purpose = 'production'
       AND b.status = 'current' AND b.valid_to IS NULL
     ORDER BY b.id DESC LIMIT 1
  `).get(before.material_id) as { id: number; revision_id: number; identity_id: number; erp_code: string } | undefined;
  if (current) {
    throw AppError.conflict(
      `该物料已有生产码 ${current.erp_code} 绑定在版本 #${current.revision_id}；请走既有换绑/旧业务核查，不能从此入口绕过`,
    );
  }
  const sameCode = db.prepare('SELECT id, material_id, status FROM md_erp_identity WHERE erp_code = ?')
    .get(input.erpCode) as { id: number; material_id: number; status: string } | undefined;
  if (sameCode && Number(sameCode.material_id) !== Number(before.material_id)) {
    throw AppError.conflict(`ERP 码 ${input.erpCode} 已属于其他物料，不能错绑`);
  }
  if (sameCode && sameCode.status !== 'active') {
    throw AppError.conflict(`ERP 码 ${input.erpCode} 当前状态为 ${sameCode.status}，不能作为生产码`);
  }

  const at = now();
  let identityId = 0;
  try {
    db.transaction(() => {
      const fresh = applicationOf(db, applicationId);
      if (!fresh || fresh.status !== 'pending_erp') throw new Error('NOT_PENDING_ERP');
      if (Number(fresh.financial_category) === 3 || isDualCodeCategory(Number(fresh.financial_category))) {
        throw new Error('CATEGORY_HANDLED_ELSEWHERE');
      }
      db.prepare(`
        INSERT INTO md_maturity_manual_code
          (application_id, material_id, revision_id, request_key, erp_code, basis, business_at, note,
           created_by, created_by_id, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        applicationId, fresh.material_id, fresh.revision_id, input.requestKey, input.erpCode,
        input.basis, input.businessAt, input.note?.trim() || null, actor.username, actor.userId, at,
      );
      if (sameCode) {
        identityId = Number(sameCode.id);
      } else {
        const inserted = db.prepare(`
          INSERT INTO md_erp_identity
            (material_id, erp_code, financial_category, status, source, code_usage, created_at, updated_at)
          VALUES (?,?,?,'active','manual_excel','production',?,?)
        `).run(fresh.material_id, input.erpCode, fresh.financial_category, at, at);
        identityId = Number(inserted.lastInsertRowid);
      }
      const binding = db.prepare(`
        INSERT INTO md_erp_binding
          (erp_identity_id, material_id, revision_id, purpose, valid_from, valid_to, status, evidence_ref, created_by, created_at)
        VALUES (?,?,?, 'production', ?, NULL, 'current', ?, ?, ?)
      `).run(identityId, fresh.material_id, fresh.revision_id, input.businessAt,
        `maturity:${applicationId}:manual-code`, actor.username, at);
      const maturityUpdate = db.prepare(`
        UPDATE md_material_revision SET maturity = 'T2', updated_at = ?
         WHERE id = ? AND maturity = 'T1'
      `).run(at, fresh.revision_id);
      if (Number(maturityUpdate.changes) !== 1) throw new Error('REVISION_NOT_T1');
      const completed = db.prepare(`
        UPDATE md_maturity_application
           SET status = 'completed', next_node = 'completed',
               production_identity_id = ?, production_code = ?, production_revision_id = ?, updated_at = ?
         WHERE id = ? AND status = 'pending_erp'
      `).run(identityId, input.erpCode, fresh.revision_id, at, applicationId);
      if (Number(completed.changes) !== 1) throw new Error('NOT_PENDING_ERP');
      syncProductionPointer(db, fresh.material_id, fresh.revision_id, at);
      audit(db, {
        entity_type: 'md_erp_identity', entity_id: identityId, action: sameCode ? 'reuse' : 'create',
        before_value: sameCode ? { erpCode: input.erpCode } : null,
        after_value: { erpCode: input.erpCode, purpose: 'production', category: fresh.financial_category, source: 'manual_excel' },
        operator: actor.username, entry_point: 'maturity-manual-code',
        reason: `物料管理员核实实际生产用途码：${input.basis}`,
      });
      audit(db, {
        entity_type: 'md_erp_binding', entity_id: Number(binding.lastInsertRowid), action: 'bind',
        before_value: null,
        after_value: { erpCode: input.erpCode, revisionId: fresh.revision_id, purpose: 'production', status: 'current' },
        operator: actor.username, entry_point: 'maturity-manual-code',
        reason: `其他类别生产码绑定到 ${fresh.revision_label ?? `#${fresh.revision_id}`}`,
      });
      audit(db, {
        entity_type: 'md_material_revision', entity_id: fresh.revision_id, action: 'maturity',
        before_value: { maturity: 'T1' }, after_value: { maturity: 'T2' },
        operator: actor.username, entry_point: 'maturity-manual-code',
        reason: 'SQE 确认后由物料管理员核实生产码，T2 生效',
      });
      audit(db, {
        entity_type: 'material_maturity_application', entity_id: applicationId, action: 'complete',
        before_value: { status: 'pending_erp', maturity: 'T1' },
        after_value: { status: 'completed', maturity: 'T2', erpCode: input.erpCode },
        operator: actor.username, entry_point: 'maturity-manual-code',
        reason: '其他类别 T1→T2 生产码登记并办结',
      });
    })();
  } catch (error) {
    const message = String(error);
    if (message.includes('UNIQUE') || message.includes('SQLITE_CONSTRAINT')) {
      const replay = db.prepare('SELECT * FROM md_maturity_manual_code WHERE request_key = ?')
        .get(input.requestKey) as { application_id: number; erp_code: string } | undefined;
      if (replay && Number(replay.application_id) === Number(applicationId) && replay.erp_code === input.erpCode) {
        const row = applicationOf(db, applicationId);
        return { already: true, application: row ? applicationViewOf(db, row) : null, erpCode: replay.erp_code };
      }
    }
    throw error;
  }

  const after = applicationOf(db, applicationId);
  return { already: false, application: after ? applicationViewOf(db, after) : null, erpCode: input.erpCode };
}
