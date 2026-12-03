import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { pointerFactsOf } from './pointer-consistency';

 

export type ReleaseActor = { userId: number; username: string };

type FirstCodeRow = {
  id: number; application_id: number; material_id: number; revision_id: number;
  validation_code: string | null; production_code: string | null;
  status: 'pending' | 'completed'; completed_at: string | null;
};

type TaskRow = {
  id: number; task_no: string | null; status: 'pending' | 'synced';
  child_material_id: number; child_revision_id: number;
  child_plm_no: string | null; child_revision_label: string | null;
  from_code: string | null; to_code: string;
  parent_material_id: number; parent_revision_id: number;
  parent_plm_no: string | null; parent_revision_label: string | null;
  parent_erp_code: string | null; parent_maturity: string | null;
  reference_count: number; change_summary: string;
  synced_by: string | null; synced_at: string | null;
  receipt_no: string | null; readback: string | null; simulated: number;
};

export type SwitchReleaseTask = {
  id: number; taskNo: string | null; status: 'pending' | 'synced'; statusLabel: string;
  parent: {
    materialId: number; revisionId: number; plmNo: string | null;
    revisionLabel: string | null; erpCode: string | null; maturity: string | null;
  };
  child: { materialId: number; revisionId: number; plmNo: string | null; revisionLabel: string | null };
  codes: { from: string | null; to: string };
  referenceCount: number; changeSummary: string;
  synchronized: {
    by: string | null; at: string | null; receiptNo: string | null; readback: string | null; simulated: boolean;
  } | null;
};

export type SwitchReleaseView = {
  applicationId: number;
  requestNo: string;
  materialId: number;
  plmNo: string | null;
  name: string;
  revisionId: number;
  revisionLabel: string | null;
  switch: {
    kind: 'child_first_code';
    fromCode: string | null;
    toCode: string;
    completedAt: string | null;
    firstCodeId: number;
  };
  mapping: {
    verdict: 'consistent' | 'lagging' | 'missing_row' | 'ambiguous';
    consistent: boolean;
    code: string | null;
    bindingRevisionId: number | null;
    pointerRevisionId: number | null;
    detail: string;
  };
  necessary: { total: number; synced: number; pending: number };
  tasks: SwitchReleaseTask[];
  /** released = 映射一致 且 必要父 BOM 全部已读回一致 */
  state: 'released' | 'blocked' | 'not_applicable';
  released: boolean;
  reasons: string[];
  evidenceLevel: 'drill';
  note: string;
};

export type ParentErpGateView = {
  materialId: number;
  blocked: boolean;
  pendingCount: number;
  reasons: string[];
  pending: Array<{
    id: number; taskNo: string | null;
    child: { materialId: number; plmNo: string | null; revisionLabel: string | null; fromCode: string | null; toCode: string };
    parent: { revisionId: number; revisionLabel: string | null; erpCode: string | null };
    status: 'pending' | 'synced';
    createdAt: string;
  }>;
  note: string;
};

const GATE_ENTRY_LABEL: Record<string, string> = {
  'maturity-application': '发起成熟度申请（试产/转量产）',
  'first-code': '首次建立生产码',
  switch: '换绑当前生产执行版',
};

function firstCodeOfApplication(db: Db, applicationId: number): FirstCodeRow | undefined {
  return db.prepare('SELECT * FROM md_first_code WHERE application_id = ?')
    .get(applicationId) as FirstCodeRow | undefined;
}

/** 本次切换生成的必要父 BOM 任务：按“触发类型 + 子版本 + 码变化”定位，与第八段去重键同源 */
function tasksOfSwitch(db: Db, first: FirstCodeRow): TaskRow[] {
  return db.prepare(`
    SELECT * FROM md_parent_bom_task
     WHERE trigger_kind = 'child_first_code'
       AND child_material_id = ?
       AND child_revision_id = ?
       AND IFNULL(from_code, 'none') = ?
       AND to_code = ?
     ORDER BY id
  `).all(
    first.material_id, first.revision_id, first.validation_code ?? 'none', first.production_code ?? '',
  ) as TaskRow[];
}

function taskView(row: TaskRow): SwitchReleaseTask {
  return {
    id: Number(row.id),
    taskNo: row.task_no,
    status: row.status,
    statusLabel: row.status === 'synced' ? '已同步（人工回读）' : '待同步',
    parent: {
      materialId: Number(row.parent_material_id),
      revisionId: Number(row.parent_revision_id),
      plmNo: row.parent_plm_no,
      revisionLabel: row.parent_revision_label,
      erpCode: row.parent_erp_code,
      maturity: row.parent_maturity,
    },
    child: {
      materialId: Number(row.child_material_id),
      revisionId: Number(row.child_revision_id),
      plmNo: row.child_plm_no,
      revisionLabel: row.child_revision_label,
    },
    codes: { from: row.from_code, to: row.to_code },
    referenceCount: Number(row.reference_count),
    changeSummary: row.change_summary,
    synchronized: row.status === 'synced'
      ? {
        by: row.synced_by, at: row.synced_at, receiptNo: row.receipt_no,
        readback: row.readback, simulated: Number(row.simulated) === 1,
      }
      : null,
  };
}

/**
 * 本次切换的放行状态（按申请查）。
 *
 * 只认**已完成**的首次建码：还没建码就谈不上“本次切换”和父 BOM 任务。
 * 没有首次建码（例如走的是接管/换绑）返回 null，由调用方按“不适用”处理。
 */
export function switchReleaseOf(db: Db, applicationId: number): SwitchReleaseView | null {
  const first = firstCodeOfApplication(db, applicationId);
  if (!first || first.status !== 'completed' || !first.production_code) return null;

  const material = db.prepare('SELECT id, plm_no, mat_name FROM md_material WHERE id = ?')
    .get(first.material_id) as { id: number; plm_no: string | null; mat_name: string } | undefined;
  if (!material) return null;
  const revision = db.prepare('SELECT revision_label FROM md_material_revision WHERE id = ?')
    .get(first.revision_id) as { revision_label: string | null } | undefined;

  const facts = pointerFactsOf(db, Number(first.material_id));
  const binding = facts.binding;
  const bindingRevisionId = binding ? Number(binding.revisionId) : null;
  const mappingReasons: string[] = [];
  if (facts.verdict !== 'consistent') mappingReasons.push(facts.detail);
  if (!binding) {
    mappingReasons.push('没有唯一的当前生产用途绑定，无法确认本次切换已落到该版本');
  } else {
    if (Number(binding.revisionId) !== Number(first.revision_id)) {
      mappingReasons.push(`当前生产绑定在 ${binding.revisionLabel ?? `#${binding.revisionId}`}，`
        + `不是本次切换的 ${revision?.revision_label ?? `#${first.revision_id}`}`);
    }
    if (first.production_code && binding.code !== first.production_code) {
      mappingReasons.push(`当前生产码是 ${binding.code}，与本次取得的 ${first.production_code} 不一致`);
    }
  }
  const mappingConsistent = mappingReasons.length === 0;

  const tasks = tasksOfSwitch(db, first).map(taskView);
  const synced = tasks.filter((task) => task.status === 'synced').length;
  const pending = tasks.length - synced;

  const reasons: string[] = [];
  if (!mappingConsistent) reasons.push(`必要子件映射未一致：${mappingReasons.join('；')}`);
  const pendingTasks = tasks.filter((task) => task.status === 'pending');
  if (pendingTasks.length) {
    reasons.push(`必要父 BOM 还有 ${pendingTasks.length} 项未读回一致：`
      + pendingTasks.map((task) => `${task.taskNo ?? '—'}（${task.parent.plmNo ?? '—'}/${task.parent.revisionLabel ?? '—'}）`).join('、'));
  }

  return {
    applicationId: Number(first.application_id),
    requestNo: `MAT-${String(first.application_id).padStart(4, '0')}`,
    materialId: Number(material.id),
    plmNo: material.plm_no,
    name: material.mat_name,
    revisionId: Number(first.revision_id),
    revisionLabel: revision?.revision_label ?? null,
    switch: {
      kind: 'child_first_code',
      fromCode: first.validation_code,
      toCode: String(first.production_code),
      completedAt: first.completed_at,
      firstCodeId: Number(first.id),
    },
    mapping: {
      verdict: facts.verdict,
      consistent: mappingConsistent,
      code: binding ? binding.code : null,
      bindingRevisionId,
      pointerRevisionId: facts.pointer.currentProductionRevisionId,
      detail: mappingReasons.length ? mappingReasons.join('；') : facts.detail,
    },
    necessary: { total: tasks.length, synced, pending },
    tasks,
    state: mappingConsistent && pending === 0 ? 'released' : 'blocked',
    released: mappingConsistent && pending === 0,
    reasons,
    evidenceLevel: 'drill',
    note: '父 BOM 回读为物料管理员人工登记的演练回执（simulated=1）；未接真实 ERP，不代表现场已同步。',
  };
}

/** 该物料作为**父项**时，是否还有未读回一致的父 BOM 任务（= 新 ERP 业务要挡） */
export function parentErpGateOf(db: Db, materialId: number): ParentErpGateView {
  const rows = db.prepare(`
    SELECT t.id, t.task_no, t.status, t.child_material_id, t.child_plm_no, t.child_revision_label,
           t.from_code, t.to_code, t.parent_revision_id, t.parent_revision_label, t.parent_erp_code,
           t.created_at
      FROM md_parent_bom_task t
     WHERE t.parent_material_id = ? AND t.status = 'pending'
     ORDER BY t.id
  `).all(materialId) as Array<Record<string, unknown>>;

  const pending = rows.map((row) => ({
    id: Number(row.id),
    taskNo: row.task_no === null ? null : String(row.task_no),
    child: {
      materialId: Number(row.child_material_id),
      plmNo: row.child_plm_no === null ? null : String(row.child_plm_no),
      revisionLabel: row.child_revision_label === null ? null : String(row.child_revision_label),
      fromCode: row.from_code === null ? null : String(row.from_code),
      toCode: String(row.to_code),
    },
    parent: {
      revisionId: Number(row.parent_revision_id),
      revisionLabel: row.parent_revision_label === null ? null : String(row.parent_revision_label),
      erpCode: row.parent_erp_code === null ? null : String(row.parent_erp_code),
    },
    status: 'pending' as const,
    createdAt: String(row.created_at),
  }));

  return {
    materialId,
    blocked: pending.length > 0,
    pendingCount: pending.length,
    reasons: pending.length === 0 ? [] : [
      `该物料还有 ${pending.length} 项父 BOM 待读回一致（${pending.map((task) => task.taskNo ?? '—').join('、')}）：`
      + '按 G04，必要任务全部核对成功前不放行新的 ERP 业务',
    ],
    pending,
    note: '只拦 PLM 自己的 ERP 业务入口（发起试产、首次建码、换绑）；发布/技术审批不受影响。',
  };
}

/**
 * 三个业务入口的统一闸门。
 *
 * 只在“该物料自己是父项、且有未读回一致的父 BOM 任务”时拒绝：
 * 其它物料、以及同一物料下游的只读查询都不受影响（其他对象正常）。
 * 文案只点名任务号、父/子 PLM 号与码，不含任何未公开内容。
 */
export function assertErpSyncGateOpen(
  db: Db, materialId: number, entry: 'maturity-application' | 'first-code' | 'switch',
): void {
  const gate = parentErpGateOf(db, materialId);
  if (!gate.blocked) return;
  throw AppError.conflict(
    `ERP 同步中：${GATE_ENTRY_LABEL[entry] ?? '该操作'}暂不放行`,
    [
      {
        field: 'erp-sync',
        message: `该物料有 ${gate.pendingCount} 项父 BOM 未读回一致：`
          + gate.pending.map((task) => `${task.taskNo ?? '—'}`).join('、'),
      },
      ...gate.pending.map((task) => ({
        field: 'parent-bom-task',
        message: `${task.taskNo ?? '—'}：子件 ${task.child.plmNo ?? '—'}${task.child.revisionLabel ? `/${task.child.revisionLabel}` : ''} `
          + `${task.child.fromCode ?? '无'} → ${task.child.toCode}，父版本 ${task.parent.revisionLabel ?? '—'}`,
      })),
      {
        field: 'next',
        message: '由物料管理员在「父 BOM 同步待办」登记 ERP 回读单号与说明；全部一致后自动放行，不需要重新发起。',
      },
    ],
  );
}
