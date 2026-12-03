import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { audit } from '../material-md/audit';

 

export type ParentBomActor = { userId: number; username: string };

type TaskRow = {
  id: number; task_no: string | null; dedupe_key: string; trigger_kind: string;
  child_material_id: number; child_revision_id: number;
  child_plm_no: string | null; child_revision_label: string | null;
  from_code: string | null; to_code: string;
  parent_material_id: number; parent_revision_id: number;
  parent_plm_no: string | null; parent_revision_label: string | null;
  parent_erp_code: string | null; parent_maturity: string | null;
  reference_line_ids: string; reference_count: number;
  change_summary: string; status: 'pending' | 'synced';
  created_by: string; created_at: string;
  synced_by: string | null; synced_by_id: number | null; synced_at: string | null;
  receipt_no: string | null; readback: string | null; receipt_json: string | null;
  simulated: number; updated_at: string;
};

type Candidate = {
  parentMaterialId: number; parentRevisionId: number;
  parentPlmNo: string | null; parentName: string;
  parentRevisionLabel: string | null; parentMaturity: string | null;
  parentErpCode: string; lineIds: number[];
};

type Skipped = {
  parentMaterialId: number; parentRevisionId: number;
  parentPlmNo: string | null; parentRevisionLabel: string | null;
  reason: string;
};

export function ensureParentBomSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS md_parent_bom_task (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      -- 任务号在插入后按 id 回填（PBS-00001），避免并发下先查 MAX 再插入产生重号
      task_no TEXT UNIQUE,
      dedupe_key TEXT NOT NULL UNIQUE,
      trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('child_first_code')),
      child_material_id INTEGER NOT NULL,
      child_revision_id INTEGER NOT NULL,
      child_plm_no TEXT,
      child_revision_label TEXT,
      from_code TEXT,
      to_code TEXT NOT NULL,
      parent_material_id INTEGER NOT NULL,
      parent_revision_id INTEGER NOT NULL,
      parent_plm_no TEXT,
      parent_revision_label TEXT,
      parent_erp_code TEXT,
      parent_maturity TEXT,
      -- 引用来源：父版本 BOM 行的 id 列表（JSON），用于追溯“为什么是这条父项”
      reference_line_ids TEXT NOT NULL,
      reference_count INTEGER NOT NULL,
      change_summary TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','synced')),
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      synced_by TEXT,
      synced_by_id INTEGER,
      synced_at TEXT,
      receipt_no TEXT,
      readback TEXT,
      receipt_json TEXT,
      simulated INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_parent_bom_task_child
      ON md_parent_bom_task(child_revision_id, status);
    CREATE INDEX IF NOT EXISTS idx_parent_bom_task_parent
      ON md_parent_bom_task(parent_material_id, parent_revision_id);
    CREATE INDEX IF NOT EXISTS idx_parent_bom_task_status
      ON md_parent_bom_task(status, created_at);
  `);
}

function rowsOf(db: Db, sql: string, ...params: unknown[]): Array<Record<string, unknown>> {
  return db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
}

/**
 * 找出“实际引用该子版本、且父版本自身在 ERP 执行中”的父 BOM。
 *
 * 只读；不写任务。首次建码前置展示与建码后生成任务共用这一份判定，避免两处口径漂移。
 */
export function parentBomSyncCandidates(
  db: Db, childRevisionId: number,
): { eligible: Candidate[]; skipped: Skipped[] } {
  const rows = rowsOf(db, `
    SELECT l.id AS line_id,
           pr.material_id AS parent_material_id, pr.id AS parent_revision_id,
           pr.revision_label AS parent_revision_label, pr.maturity AS parent_maturity,
           pm.plm_no AS parent_plm_no, pm.mat_name AS parent_name, pm.deleted_at AS parent_deleted,
           pm.status AS parent_status,
           (SELECT i.erp_code
              FROM md_erp_binding b
              JOIN md_erp_identity i ON i.id = b.erp_identity_id
             WHERE b.material_id = pm.id AND b.revision_id = pr.id
               AND b.purpose = 'production' AND b.status = 'current' AND b.valid_to IS NULL
               AND i.status = 'active'
             ORDER BY b.id DESC LIMIT 1) AS parent_erp_code
      FROM md_revision_bom_line l
      JOIN md_material_revision pr ON pr.id = l.parent_revision_id
      JOIN md_material pm ON pm.id = pr.material_id
     WHERE l.child_revision_id = ?
     ORDER BY pr.material_id, pr.id, l.id
  `, childRevisionId);

  const grouped = new Map<number, Candidate>();
  const skipped: Skipped[] = [];
  for (const row of rows) {
    const parentMaterialId = Number(row.parent_material_id);
    const parentRevisionId = Number(row.parent_revision_id);
    const plmNo = row.parent_plm_no === null ? null : String(row.parent_plm_no);
    const label = row.parent_revision_label === null ? null : String(row.parent_revision_label);
    if (row.parent_deleted) {
      skipped.push({ parentMaterialId, parentRevisionId, parentPlmNo: plmNo, parentRevisionLabel: label, reason: '父物料已删除' });
      continue;
    }
    if (String(row.parent_status) === 'disabled' || String(row.parent_status) === 'scrapped') {
      skipped.push({ parentMaterialId, parentRevisionId, parentPlmNo: plmNo, parentRevisionLabel: label, reason: '父物料已停用/废止' });
      continue;
    }
    const erpCode = row.parent_erp_code === null || row.parent_erp_code === undefined ? '' : String(row.parent_erp_code);
    if (!erpCode) {
      skipped.push({
        parentMaterialId, parentRevisionId, parentPlmNo: plmNo, parentRevisionLabel: label,
        reason: '该父版本不是当前 ERP 执行版（无 production 当前绑定）',
      });
      continue;
    }
    const key = parentRevisionId;
    const existing = grouped.get(key);
    if (existing) {
      existing.lineIds.push(Number(row.line_id));
      continue;
    }
    grouped.set(key, {
      parentMaterialId, parentRevisionId,
      parentPlmNo: plmNo, parentName: String(row.parent_name),
      parentRevisionLabel: label, parentMaturity: row.parent_maturity === null ? null : String(row.parent_maturity),
      parentErpCode: erpCode, lineIds: [Number(row.line_id)],
    });
  }
  return { eligible: [...grouped.values()], skipped };
}

export type ParentBomDeriveResult = {
  created: number; existing: number; skipped: Skipped[]; taskIds: number[];
  reason: string | null;
};

/**
 * 建码成功后生成父 BOM 待办。
 *
 * 幂等：dedupe_key = 触发 + 子件版本 + 旧码→新码 + 父版本；同一变更重复调用只返回已有任务。
 * 同一事务内与建码一起提交：建码成功但待办丢失会比多一条待办更难查。
 */
export function ensureParentBomTasks(db: Db, input: {
  actor: ParentBomActor;
  triggerKind: 'child_first_code';
  childMaterialId: number;
  childRevisionId: number;
  fromCode: string | null;
  toCode: string;
}): ParentBomDeriveResult {
  const fromCode = input.fromCode === null || input.fromCode === undefined || input.fromCode === ''
    ? null : String(input.fromCode);
  const toCode = String(input.toCode || '').trim();
  if (!toCode) throw AppError.badRequest('缺少新生产码，不能生成父 BOM 待办');
  if (fromCode === toCode) {
    return { created: 0, existing: 0, skipped: [], taskIds: [], reason: '子件码未变化：ERP 行内容不变，无需父 BOM 同步' };
  }

  const child = db.prepare(`
    SELECT m.plm_no, m.mat_name, r.revision_label
      FROM md_material_revision r
      JOIN md_material m ON m.id = r.material_id
     WHERE r.id = ? AND r.material_id = ?
  `).get(input.childRevisionId, input.childMaterialId) as { plm_no: string | null; mat_name: string; revision_label: string | null } | undefined;
  if (!child) throw AppError.notFound('子件版本不存在或与物料不匹配');

  const { eligible, skipped } = parentBomSyncCandidates(db, input.childRevisionId);
  const at = now();
  const childLabel = `${child.plm_no ?? '未发号'}${child.revision_label ? `/${child.revision_label}` : ''}`;
  const taskIds: number[] = [];
  let existing = 0;

  for (const candidate of eligible) {
    const dedupe = `${input.triggerKind}:${input.childRevisionId}:${fromCode ?? 'none'}>${toCode}:${candidate.parentRevisionId}`;
    const found = db.prepare('SELECT id FROM md_parent_bom_task WHERE dedupe_key = ?').get(dedupe) as { id: number } | undefined;
    if (found) { existing += 1; taskIds.push(Number(found.id)); continue; }

    const parentLabel = `${candidate.parentPlmNo ?? '未发号'}${candidate.parentRevisionLabel ? `/${candidate.parentRevisionLabel}` : ''}`;
    const changeSummary = `子件 ${childLabel} 取得生产码：${fromCode ?? '无'} → ${toCode}；`
      + `父版本 ${parentLabel} 的 ERP BOM 需核对并更新该子件行`
      + (candidate.lineIds.length > 1 ? `（${candidate.lineIds.length} 处引用）` : '');
    const info = db.prepare(`
      INSERT INTO md_parent_bom_task
        (task_no, dedupe_key, trigger_kind, child_material_id, child_revision_id,
         child_plm_no, child_revision_label, from_code, to_code,
         parent_material_id, parent_revision_id, parent_plm_no, parent_revision_label,
         parent_erp_code, parent_maturity, reference_line_ids, reference_count,
         change_summary, status, created_by, created_at, updated_at)
      VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
    `).run(
      dedupe, input.triggerKind, input.childMaterialId, input.childRevisionId,
      child.plm_no, child.revision_label, fromCode, toCode,
      candidate.parentMaterialId, candidate.parentRevisionId, candidate.parentPlmNo, candidate.parentRevisionLabel,
      candidate.parentErpCode, candidate.parentMaturity, JSON.stringify(candidate.lineIds), candidate.lineIds.length,
      changeSummary, input.actor.username, at, at,
    );
    const id = Number(info.lastInsertRowid);
    const taskNo = `PBS-${String(id).padStart(5, '0')}`;
    db.prepare('UPDATE md_parent_bom_task SET task_no = ? WHERE id = ?').run(taskNo, id);
    taskIds.push(id);

    audit(db, {
      entity_type: 'md_parent_bom_task', entity_id: id, action: 'derive',
      before_value: null,
      after_value: {
        taskNo, childRevisionId: input.childRevisionId, childLabel,
        fromCode, toCode, parentRevisionId: candidate.parentRevisionId, parentLabel,
        parentErpCode: candidate.parentErpCode, referenceLineIds: candidate.lineIds,
      },
      operator: input.actor.username, entry_point: 'first-code',
      reason: '子件首次取得生产码：按 PLM 实际引用反查生成父 BOM 待办；未写 ERP',
    });
  }

  return { created: taskIds.length - existing, existing, skipped, taskIds, reason: null };
}

export type ParentBomTaskView = {
  id: number; taskNo: string | null;
  child: { materialId: number; revisionId: number; plmNo: string | null; revisionLabel: string | null; fromCode: string | null; toCode: string };
  parent: {
    materialId: number; revisionId: number; plmNo: string | null; name: string;
    revisionLabel: string | null; erpCode: string | null; maturity: string | null;
  };
  reference: { lineIds: number[]; count: number };
  changeSummary: string;
  status: 'pending' | 'synced'; statusLabel: string;
  createdAt: string; createdBy: string;
  synchronized: {
    by: string; byId: number; at: string;
    receiptNo: string | null; readback: string | null; simulated: boolean;
  } | null;
};

function taskView(db: Db, row: TaskRow): ParentBomTaskView {
  const parentName = (db.prepare('SELECT mat_name FROM md_material WHERE id = ?')
    .get(row.parent_material_id) as { mat_name: string } | undefined)?.mat_name ?? '';
  let lineIds: number[] = [];
  try { lineIds = JSON.parse(row.reference_line_ids) as number[]; } catch { lineIds = []; }
  return {
    id: Number(row.id), taskNo: row.task_no,
    child: {
      materialId: Number(row.child_material_id), revisionId: Number(row.child_revision_id),
      plmNo: row.child_plm_no, revisionLabel: row.child_revision_label,
      fromCode: row.from_code, toCode: String(row.to_code),
    },
    parent: {
      materialId: Number(row.parent_material_id), revisionId: Number(row.parent_revision_id),
      plmNo: row.parent_plm_no, name: parentName, revisionLabel: row.parent_revision_label,
      erpCode: row.parent_erp_code, maturity: row.parent_maturity,
    },
    reference: { lineIds, count: Number(row.reference_count) },
    changeSummary: String(row.change_summary),
    status: row.status === 'synced' ? 'synced' : 'pending',
    statusLabel: row.status === 'synced' ? '已同步' : '待同步',
    createdAt: String(row.created_at), createdBy: String(row.created_by),
    synchronized: row.status === 'synced' && row.synced_at
      ? {
        by: String(row.synced_by ?? ''), byId: Number(row.synced_by_id ?? 0), at: String(row.synced_at),
        receiptNo: row.receipt_no, readback: row.readback, simulated: Number(row.simulated) === 1,
      }
      : null,
  };
}

export function parentBomTaskQueue(db: Db): {
  items: ParentBomTaskView[];
  summary: { total: number; pending: number; synced: number };
} {
  const rows = rowsOf(db, 'SELECT * FROM md_parent_bom_task ORDER BY status = \'pending\' DESC, id DESC') as unknown as TaskRow[];
  const items = rows.map((row) => taskView(db, row));
  return {
    items,
    summary: {
      total: items.length,
      pending: items.filter((item) => item.status === 'pending').length,
      synced: items.filter((item) => item.status === 'synced').length,
    },
  };
}

const syncInput = z.object({
  receiptNo: z.string().trim().min(3).max(64),
  readback: z.string().trim().min(6).max(1000),
  note: z.string().trim().max(500).nullish(),
}).strict();

export type ParentBomSyncResult = {
  already: boolean;
  task: ParentBomTaskView;
};

 
export function confirmParentBomSync(
  db: Db, actor: ParentBomActor, taskId: number, input: unknown,
): ParentBomSyncResult {
  if (process.env.PLM_TRIAL_MODE !== '1') {
    throw AppError.conflict('未接入真实 ERP：父 BOM 同步回读只能在隔离演练环境（PLM_TRIAL_MODE=1）登记');
  }
  const parsed = syncInput.safeParse(input);
  if (!parsed.success) {
    throw AppError.badRequest('登记父 BOM 同步需要 ERP 回读单号与读回说明');
  }
  const row = db.prepare('SELECT * FROM md_parent_bom_task WHERE id = ?').get(taskId) as TaskRow | undefined;
  if (!row) throw AppError.notFound('父 BOM 待办不存在');
  if (row.status === 'synced') return { already: true, task: taskView(db, row) };

  const at = now();
  const receipt = {
    adapter: 'drill-erp', simulated: true,
    receiptNo: parsed.data.receiptNo, readback: parsed.data.readback,
    note: parsed.data.note?.trim() || null,
    taskNo: row.task_no, parentRevisionId: Number(row.parent_revision_id),
    childRevisionId: Number(row.child_revision_id), at,
  };
  try {
    db.transaction(() => {
      const updated = db.prepare(`
        UPDATE md_parent_bom_task
           SET status = 'synced', synced_by = ?, synced_by_id = ?, synced_at = ?,
               receipt_no = ?, readback = ?, receipt_json = ?, simulated = 1, updated_at = ?
         WHERE id = ? AND status = 'pending'
      `).run(
        actor.username, actor.userId, at,
        parsed.data.receiptNo, parsed.data.readback, JSON.stringify(receipt), at, taskId,
      );
      if (Number(updated.changes) !== 1) throw new Error('RETRY_SYNCED');
      audit(db, {
        entity_type: 'md_parent_bom_task', entity_id: taskId, action: 'sync',
        before_value: { status: 'pending' },
        after_value: {
          status: 'synced', receiptNo: parsed.data.receiptNo, simulated: true,
          parentRevisionId: Number(row.parent_revision_id), childRevisionId: Number(row.child_revision_id),
        },
        operator: actor.username, entry_point: 'parent-bom-task',
        reason: parsed.data.readback,
      });
    }).immediate();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('RETRY_SYNCED')) {
      const fresh = db.prepare('SELECT * FROM md_parent_bom_task WHERE id = ?').get(taskId) as TaskRow | undefined;
      if (fresh && fresh.status === 'synced') return { already: true, task: taskView(db, fresh) };
      throw AppError.conflict('该待办刚被其他窗口处理，请刷新后查看');
    }
    throw error;
  }
  const fresh = db.prepare('SELECT * FROM md_parent_bom_task WHERE id = ?').get(taskId) as TaskRow;
  return { already: false, task: taskView(db, fresh) };
}
