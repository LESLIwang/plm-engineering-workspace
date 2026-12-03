import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { audit } from '../material-md/audit';
import { createMaturityApplication, type MaturityActor } from './service';
import {
  childPlanOf, childTaskOf, stateLabelOf, summaryText,
} from './child-plan';

/**
 * MATURITY-01 step7：NPI 从整机计划领取子件任务。
 *
 * 正常路径是“父申请带出子件任务 → 从任务领取办理”，不要求先到子件物料上手动发起。
 * 复用既有申请（在途互斥、双码、权限）；任务只是关联与展示，不另造一套成熟度流程。
 */

export type OpenChildTaskResult = {
  already: boolean;
  childApplicationId: number;
  childRequestNo: string;
  childPlmNo: string | null;
  childRevisionLabel: string | null;
  nextNode: string;
  nextStep: { roleLabel: string; action: string; detail: string };
  plan: ReturnType<typeof childPlanOf>;
};

function requestNoOf(id: number): string {
  return `MAT-${String(id).padStart(4, '0')}`;
}

export function openChildTask(db: Db, actor: MaturityActor, taskId: number, raw: unknown): OpenChildTaskResult {
  const note = (raw as { note?: string | null } | null)?.note?.trim() || null;
  const { task, verdict, parent } = childTaskOf(db, taskId);
  if (parent.status !== 'pending_erp') {
    throw AppError.conflict('整机申请已不在待办：子件任务不能再领取');
  }
  if (verdict.state === 'in_flight' && verdict.linkedApplicationId) {
    return recap(db, taskId, Number(verdict.linkedApplicationId), true);
  }
  if (task.linked_application_id) {
    const linked = db.prepare('SELECT id, status FROM md_maturity_application WHERE id = ?')
      .get(task.linked_application_id) as { id: number; status: string } | undefined;
    if (linked && linked.status === 'pending_erp') {
      return recap(db, taskId, Number(linked.id), true);
    }
  }
  if (verdict.state !== 'to_raise') {
    throw AppError.conflict(
      `该子件当前是“${stateLabelOf(verdict.state)}”，不能领取办理：${verdict.reason}`,
      [{ field: 'state', message: `只有“待升”的子件可以领取；阻碍项先按原因处理` }],
    );
  }

  const created = createMaturityApplication(db, actor, task.child_material_id, {
    revisionId: task.child_revision_id,
    target: 'T2',
    note: note ?? `整机申请 ${requestNoOf(task.application_id)} 带出的子件任务 #${task.id}`,
    parentApplicationId: task.application_id,
  });
  const childApp = created.application;
  if (!childApp) throw AppError.conflict('子件申请没有生成：请刷新后重试');
  const at = now();
  db.prepare('UPDATE md_child_task SET linked_application_id = ?, state = ?, updated_at = ? WHERE id = ?')
    .run(childApp.id, 'in_flight', at, task.id);
  audit(db, {
    entity_type: 'md_child_task', entity_id: task.id, action: 'open',
    before_value: { state: verdict.state, linkedApplicationId: task.linked_application_id },
    after_value: {
      state: 'in_flight', childApplicationId: childApp.id,
      parentApplicationId: task.application_id, childRevisionId: task.child_revision_id,
    },
    operator: actor.username, entry_point: 'maturity-child-plan',
    reason: `从整机申请 ${requestNoOf(task.application_id)} 领取子件任务`,
  });
  return {
    already: Boolean(created.already),
    childApplicationId: childApp.id,
    childRequestNo: childApp.requestNo,
    childPlmNo: task.child_plm_no,
    childRevisionLabel: task.child_revision_label,
    nextNode: childApp.nextNode,
    nextStep: {
      roleLabel: childApp.nextStep.roleLabel,
      action: childApp.nextStep.action,
      detail: childApp.nextStep.detail,
    },
    plan: childPlanOf(db, task.application_id),
  };
}

function recap(db: Db, taskId: number, childApplicationId: number, already: boolean): OpenChildTaskResult {
  const { task } = childTaskOf(db, taskId);
  const app = db.prepare(`
    SELECT a.id, a.next_node, m.plm_no
      FROM md_maturity_application a JOIN md_material m ON m.id = a.material_id
     WHERE a.id = ?
  `).get(childApplicationId) as { id: number; next_node: string; plm_no: string | null } | undefined;
  if (!app) throw AppError.notFound('关联的子件申请不存在');
  const plan = childPlanOf(db, task.application_id);
  return {
    already,
    childApplicationId: Number(app.id),
    childRequestNo: requestNoOf(Number(app.id)),
    childPlmNo: task.child_plm_no ?? app.plm_no,
    childRevisionLabel: task.child_revision_label,
    nextNode: String(app.next_node),
    nextStep: {
      roleLabel: '物料管理员',
      action: '接着办理该子件的 ERP 核对/建码',
      detail: `子件申请 ${requestNoOf(Number(app.id))} 已在待办；从「发布与待办」继续，办结后整机计划自动更新。`,
    },
    plan,
  };
}

export type ChildTaskQueueRow = {
  taskId: number;
  applicationId: number;
  requestNo: string;
  parentPlmNo: string | null;
  parentName: string;
  parentRevisionLabel: string | null;
  childPlmNo: string | null;
  childName: string;
  childRevisionLabel: string | null;
  childMaturity: string | null;
  childCategory: number;
  state: string;
  stateLabel: string;
  reason: string;
  blockerCode: string | null;
  depth: number;
  sharedCount: number;
  linkedApplicationId: number | null;
  linkedRequestNo: string | null;
  canOpen: boolean;
};

/** NPI 的整机子件待办：只列在途整机申请下、还不能算完成的任务 */
export function maturityChildTaskQueue(db: Db): { items: ChildTaskQueueRow[]; summary: Record<string, number> } {
  const plans = db.prepare(`
    SELECT p.id, p.application_id
      FROM md_child_plan p
      JOIN md_maturity_application a ON a.id = p.application_id
     WHERE a.status = 'pending_erp'
     ORDER BY a.id, p.id
  `).all() as Array<{ id: number; application_id: number }>;
  const items: ChildTaskQueueRow[] = [];
  for (const plan of plans) {
    const view = childPlanOf(db, plan.application_id);
    if (!view) continue;
    for (const task of view.tasks) {
      if (task.state === 'satisfied' || task.state === 'not_applicable') continue;
      items.push({
        taskId: Number(task.id),
        applicationId: view.applicationId ?? plan.application_id,
        requestNo: view.requestNo ?? requestNoOf(plan.application_id),
        parentPlmNo: view.parentPlmNo,
        parentName: view.parentName,
        parentRevisionLabel: view.parentRevisionLabel,
        childPlmNo: task.plmNo,
        childName: task.name,
        childRevisionLabel: task.revisionLabel,
        childMaturity: task.maturity,
        childCategory: task.category,
        state: task.state,
        stateLabel: task.stateLabel,
        reason: task.reason,
        blockerCode: task.blockerCode,
        depth: task.depth,
        sharedCount: task.sharedCount,
        linkedApplicationId: task.linkedApplicationId,
        linkedRequestNo: task.linkedRequestNo,
        canOpen: task.canOpen,
      });
    }
  }
  const summary = {
    total: items.length,
    toRaise: items.filter((item) => item.state === 'to_raise').length,
    inFlight: items.filter((item) => item.state === 'in_flight').length,
    blocked: items.filter((item) => item.state === 'blocked').length,
  };
  return { items, summary };
}

/** 给子件申请行补“来自哪张整机申请”（管理员队列用） */
export function parentOfChildApplication(db: Db, applicationId: number): {
  id: number; requestNo: string; plmNo: string | null; name: string;
} | null {
  const row = db.prepare(`
    SELECT p.id, p.plm_no, p.mat_name
      FROM md_maturity_application a
      JOIN md_maturity_application p ON p.id = a.parent_application_id
     WHERE a.id = ?
  `).get(applicationId) as { id: number; plm_no: string | null; mat_name: string } | undefined;
  if (!row) return null;
  return { id: Number(row.id), requestNo: requestNoOf(Number(row.id)), plmNo: row.plm_no, name: row.mat_name };
}

 
export function markChildTasksDone(db: Db, childApplicationId: number, at: string): number {
  const tasks = db.prepare('SELECT id FROM md_child_task WHERE linked_application_id = ?').all(childApplicationId) as Array<{ id: number }>;
  if (tasks.length === 0) return 0;
  const view = db.prepare(`
    SELECT r.maturity FROM md_maturity_application a
      JOIN md_material_revision r ON r.id = a.revision_id WHERE a.id = ?
  `).get(childApplicationId) as { maturity: string | null } | undefined;
  if (!view || (view.maturity !== 'T2' && view.maturity !== 'T3')) return 0;
  for (const task of tasks) {
    db.prepare("UPDATE md_child_task SET state = 'satisfied', reason = ?, updated_at = ? WHERE id = ?")
      .run(`已由子件申请 ${requestNoOf(childApplicationId)} 升到 ${view.maturity}：整机计划该项完成`, at, task.id);
  }
  return tasks.length;
}

export function childPlanSummaryText(db: Db, applicationId: number): string {
  const view = childPlanOf(db, applicationId);
  if (!view) return '没有整机子件计划';
  return summaryText(view.summary, view.tasks.length);
}
