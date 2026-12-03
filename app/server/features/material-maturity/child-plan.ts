import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { audit } from '../material-md/audit';
import { isTSystemCategory, formalCodeLabel } from '../../../shared/erp-code-rule';

 

export type ChildTaskState = 'satisfied' | 'not_applicable' | 'to_raise' | 'in_flight' | 'blocked';

export type ChildTaskView = {
  id: number | null;
  depth: number;
  parentTaskId: number | null;
  materialId: number;
  plmNo: string | null;
  name: string;
  revisionId: number;
  revisionLabel: string | null;
  maturity: string | null;
  category: number;
  categoryLabel: string;
  targetMaturity: string;
  state: ChildTaskState;
  stateLabel: string;
  reason: string;
  blockerCode: string | null;
  frozenLabel: string | null;
  newerPublishedLabel: string | null;
  sharedCount: number;
  linkedApplicationId: number | null;
  linkedRequestNo: string | null;
  linkedStatus: string | null;
  /** 该任务能不能由 NPI 现在领取办理 */
  canOpen: boolean;
};

export type ChildPlanView = {
  id: number | null;
  /** true = 申请尚未建立时的预演（不入库） */
  draft: boolean;
  applicationId: number | null;
  requestNo: string | null;
  parentMaterialId: number;
  parentPlmNo: string | null;
  parentName: string;
  parentRevisionId: number;
  parentRevisionLabel: string | null;
  targetMaturity: string;
  /** 产生本计划的申请目标；与 targetMaturity 不同表示这是历史 T2 计划（T3 申请不生成计划） */
  applicationTarget: string | null;
  /** true = 计划目标与当前申请目标不一致，只作历史记录展示，不代表本次 T3 前置 */
  staleTarget: boolean;
  tasks: ChildTaskView[];
  summary: {
    total: number; satisfied: number; notApplicable: number; toRaise: number; inFlight: number; blocked: number;
    pending: number;
  };
  ready: boolean;
  note: string;
};

const TARGET = 'T2';
const TARGET_LABEL = 'T2';
const MAX_DEPTH = 12;
const CATEGORY_LABEL: Record<number, string> = { 3: '3 类研发', 5: '5 类产成品', 10: '10 类半成品' };
const STATE_LABEL: Record<ChildTaskState, string> = {
  satisfied: '已满足',
  not_applicable: '不适用',
  to_raise: '待升',
  in_flight: '已在途',
  blocked: '阻碍',
};

export function ensureChildPlanSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS md_child_plan (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id INTEGER NOT NULL UNIQUE,
      parent_material_id INTEGER NOT NULL,
      parent_revision_id INTEGER NOT NULL,
      parent_revision_label TEXT,
      parent_plm_no TEXT,
      target_maturity TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_by_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_md_child_plan_material
      ON md_child_plan(parent_material_id, created_at);

    CREATE TABLE IF NOT EXISTS md_child_task (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id INTEGER NOT NULL,
      application_id INTEGER NOT NULL,
      parent_task_id INTEGER,
      depth INTEGER NOT NULL,
      child_material_id INTEGER NOT NULL,
      child_plm_no TEXT,
      child_name TEXT NOT NULL,
      child_revision_id INTEGER NOT NULL,
      child_revision_label TEXT,
      child_maturity TEXT,
      child_category INTEGER NOT NULL,
      target_maturity TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('satisfied','not_applicable','to_raise','in_flight','blocked')),
      reason TEXT NOT NULL,
      blocker_code TEXT,
      frozen_label TEXT,
      newer_published_label TEXT,
      shared_count INTEGER NOT NULL DEFAULT 1,
      linked_application_id INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (plan_id, child_revision_id)
    );
    CREATE INDEX IF NOT EXISTS idx_md_child_task_plan
      ON md_child_task(plan_id, depth, id);
    CREATE INDEX IF NOT EXISTS idx_md_child_task_linked
      ON md_child_task(linked_application_id);
  `);

  // 子件申请要能让物料管理员看见“来自哪张整机申请”
  try {
    const columns = db.prepare('PRAGMA table_info(md_maturity_application)').all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'parent_application_id')) {
      db.exec('ALTER TABLE md_maturity_application ADD COLUMN parent_application_id INTEGER');
    }
  } catch {
    // 旧库结构异常不阻断启动；写入侧仍按事务复查
  }
}

/* ───────────────────────── 事实与判定 ───────────────────────── */

type RevisionFacts = {
  revisionId: number;
  revisionSeq: number;
  revisionLabel: string | null;
  revisionStatus: string;
  maturity: string | null;
  category: number;
  materialId: number;
  plmNo: string | null;
  name: string;
  materialStatus: string;
  deletedAt: string | null;
  openRelease: { request_no: string; status: string } | null;
  pendingSwitchId: number | null;
  pendingApplication: { id: number; revisionId: number; requestNo: string } | null;
  validationCode: string | null;
  validationRevisionId: number | null;
  validationStatus: string | null;
  newerPublishedLabel: string | null;
};

function revisionFactsOf(db: Db, revisionId: number): RevisionFacts | null {
  const row = db.prepare(`
    SELECT r.id AS revision_id, r.revision_seq, r.revision_label, r.status AS revision_status,
           r.maturity, r.financial_category AS category,
           m.id AS material_id, m.plm_no, m.mat_name AS name, m.status AS material_status, m.deleted_at
      FROM md_material_revision r
      JOIN md_material m ON m.id = r.material_id
     WHERE r.id = ?
  `).get(revisionId) as Record<string, unknown> | undefined;
  if (!row) return null;
  const materialId = Number(row.material_id);
  const openRelease = db.prepare(`
    SELECT r.request_no, i.status
      FROM md_release_request_item i
      JOIN md_release_request r ON r.id = i.request_id
     WHERE i.material_id = ? AND r.status = 'open' AND i.status IN ('submitted','resubmitted','approved')
     ORDER BY i.id DESC LIMIT 1
  `).get(materialId) as { request_no: string; status: string } | undefined;
  const pendingSwitch = db.prepare("SELECT id FROM md_production_switch WHERE material_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1")
    .get(materialId) as { id: number } | undefined;
  const pendingApplication = db.prepare(`
    SELECT id, revision_id FROM md_maturity_application
     WHERE material_id = ? AND status IN ('pending_sqe','pending_erp')
     ORDER BY id DESC LIMIT 1
  `).get(materialId) as { id: number; revision_id: number } | undefined;
  const validation = db.prepare(`
    SELECT b.revision_id, i.erp_code, i.status
      FROM md_erp_binding b
      JOIN md_erp_identity i ON i.id = b.erp_identity_id
     WHERE b.material_id = ? AND b.purpose = 'validation' AND b.status = 'current' AND b.valid_to IS NULL
     ORDER BY b.id DESC LIMIT 1
  `).get(materialId) as { revision_id: number; erp_code: string; status: string } | undefined;
  const newer = db.prepare(`
    SELECT revision_label FROM md_material_revision
     WHERE material_id = ? AND status = 'published' AND revision_seq > ?
     ORDER BY revision_seq DESC LIMIT 1
  `).get(materialId, Number(row.revision_seq)) as { revision_label: string | null } | undefined;
  return {
    revisionId: Number(row.revision_id),
    revisionSeq: Number(row.revision_seq),
    revisionLabel: row.revision_label === null ? null : String(row.revision_label),
    revisionStatus: String(row.revision_status),
    maturity: row.maturity === null ? null : String(row.maturity),
    category: Number(row.category),
    materialId,
    plmNo: row.plm_no === null ? null : String(row.plm_no),
    name: String(row.name),
    materialStatus: String(row.material_status),
    deletedAt: row.deleted_at === null ? null : String(row.deleted_at),
    openRelease: openRelease ?? null,
    pendingSwitchId: pendingSwitch ? Number(pendingSwitch.id) : null,
    pendingApplication: pendingApplication
      ? { id: Number(pendingApplication.id), revisionId: Number(pendingApplication.revision_id), requestNo: `MAT-${String(pendingApplication.id).padStart(4, '0')}` }
      : null,
    validationCode: validation ? String(validation.erp_code) : null,
    validationRevisionId: validation ? Number(validation.revision_id) : null,
    validationStatus: validation ? String(validation.status) : null,
    newerPublishedLabel: newer ? (newer.revision_label === null ? null : String(newer.revision_label)) : null,
  };
}

type Classification = { state: ChildTaskState; reason: string; blockerCode: string | null; linkedApplicationId: number | null };

function classify(facts: RevisionFacts): Classification {
  if (facts.deletedAt) {
    return { state: 'blocked', reason: '物料已删除：不能纳入整机计划', blockerCode: 'material_deleted', linkedApplicationId: null };
  }
  if (facts.materialStatus !== 'published') {
    return { state: 'blocked', reason: `物料状态是 ${facts.materialStatus}，不是已发布`, blockerCode: 'material_not_published', linkedApplicationId: null };
  }
  if (facts.revisionStatus !== 'published') {
    return { state: 'blocked', reason: `冻结 BOM 引用的版本状态是 ${facts.revisionStatus}，不是已发布`, blockerCode: 'revision_not_published', linkedApplicationId: null };
  }
  if (!isTSystemCategory(facts.category)) {
    return {
      state: 'not_applicable',
      reason: `${CATEGORY_LABEL[facts.category] ?? `${facts.category} 类`}不走 T 体系：不参与整机升 T，也不因整机升 T 改码`,
      blockerCode: null, linkedApplicationId: null,
    };
  }
  if (facts.maturity === 'T2' || facts.maturity === 'T3') {
    return {
      state: 'satisfied',
      reason: `已是 ${facts.maturity}：高于或等于目标 ${TARGET_LABEL}，不降级、不需再升`,
      blockerCode: null, linkedApplicationId: null,
    };
  }
  if (!facts.maturity) {
    return { state: 'blocked', reason: '缺成熟度标签：无法判定是否需要升 T', blockerCode: 'missing_maturity', linkedApplicationId: null };
  }
  if (facts.openRelease) {
    return {
      state: 'blocked',
      reason: `有在审发布 ${facts.openRelease.request_no}（${facts.openRelease.status}）：先办结再纳入整机办理`,
      blockerCode: 'release_inflight', linkedApplicationId: null,
    };
  }
  if (facts.pendingSwitchId) {
    return {
      state: 'blocked',
      reason: `该物料有在途换绑 #${facts.pendingSwitchId}：先办结再纳入整机办理`,
      blockerCode: 'switch_inflight', linkedApplicationId: null,
    };
  }
  if (facts.pendingApplication) {
    if (facts.pendingApplication.revisionId === facts.revisionId) {
      return {
        state: 'in_flight',
        reason: `已有在途试产申请 ${facts.pendingApplication.requestNo}（同一版本）：已关联，不新建第二张`,
        blockerCode: null, linkedApplicationId: facts.pendingApplication.id,
      };
    }
    return {
      state: 'blocked',
      reason: `该物料已有在途申请 ${facts.pendingApplication.requestNo}（版本 #${facts.pendingApplication.revisionId}）：先办结再办本版本`,
      blockerCode: 'other_revision_inflight', linkedApplicationId: null,
    };
  }
  if (!facts.validationCode) {
    return {
      state: 'blocked',
      reason: '缺当前试制/验证码：先在 ERP 建立并绑定该版本，才能升 T2',
      blockerCode: 'missing_trial_code', linkedApplicationId: null,
    };
  }
  if (facts.validationRevisionId !== facts.revisionId) {
    return {
      state: 'blocked',
      reason: `当前试制/验证码 ${facts.validationCode} 绑定在 #${facts.validationRevisionId}，不是本版本：先核对绑定`,
      blockerCode: 'trial_code_other_revision', linkedApplicationId: null,
    };
  }
  if (facts.validationStatus !== 'active') {
    return {
      state: 'blocked',
      reason: `试制/验证码 ${facts.validationCode} 的身份状态是 ${facts.validationStatus}：不可用`,
      blockerCode: 'trial_code_disabled', linkedApplicationId: null,
    };
  }
  return {
    state: 'to_raise',
    reason: `T1 → ${TARGET_LABEL}：由本整机申请带出子件办理任务（不要求先手动升子件）`,
    blockerCode: null, linkedApplicationId: null,
  };
}

/* ───────────────────────── 展开 ───────────────────────── */

type BomEdge = { parentRevisionId: number; childRevisionId: number };

function bomEdgesOf(db: Db, parentRevisionId: number): BomEdge[] {
  return db.prepare(`
    SELECT parent_revision_id AS parentRevisionId, child_revision_id AS childRevisionId
      FROM md_revision_bom_line WHERE parent_revision_id = ?
     ORDER BY COALESCE(position, '~'), id
  `).all(parentRevisionId) as BomEdge[];
}

export type PlanTaskDraft = {
  depth: number;
  parentIndex: number | null;
  childMaterialId: number;
  plmNo: string | null;
  name: string;
  revisionId: number;
  revisionLabel: string | null;
  maturity: string | null;
  category: number;
  categoryLabel: string;
  state: ChildTaskState;
  reason: string;
  blockerCode: string | null;
  frozenLabel: string | null;
  newerPublishedLabel: string | null;
  sharedCount: number;
  linkedApplicationId: number | null;
};

/**
 * 从父版本递归展开 BOM。按**子件版本**去重（共享子版本只出现一次，sharedCount 累加）。
 * 返回顺序：先序、按层展开，便于界面按树显示。
 */
export function planDraftOf(db: Db, parentRevisionId: number): PlanTaskDraft[] {
  const tasks: PlanTaskDraft[] = [];
  const index = new Map<number, number>();
  type QueueItem = { revisionId: number; depth: number; parentIndex: number | null };
  const queue: QueueItem[] = bomEdgesOf(db, parentRevisionId)
    .map((edge) => ({ revisionId: edge.childRevisionId, depth: 1, parentIndex: null }));
  let guard = 0;
  while (queue.length > 0) {
    if (guard += 1, guard > 500) break;
    const item = queue.shift() as QueueItem;
    const existing = index.get(item.revisionId);
    if (existing !== undefined) {
      tasks[existing].sharedCount += 1;
      continue;
    }
    if (item.depth > MAX_DEPTH) continue;
    const facts = revisionFactsOf(db, item.revisionId);
    if (!facts) continue;
    const verdict = classify(facts);
    const task: PlanTaskDraft = {
      depth: item.depth,
      parentIndex: item.parentIndex,
      childMaterialId: facts.materialId,
      plmNo: facts.plmNo,
      name: facts.name,
      revisionId: facts.revisionId,
      revisionLabel: facts.revisionLabel,
      maturity: facts.maturity,
      category: facts.category,
      categoryLabel: CATEGORY_LABEL[facts.category] ?? `${facts.category} 类`,
      state: verdict.state,
      reason: verdict.reason,
      blockerCode: verdict.blockerCode,
      frozenLabel: facts.revisionLabel,
      newerPublishedLabel: facts.newerPublishedLabel,
      sharedCount: 1,
      linkedApplicationId: verdict.linkedApplicationId,
    };
    index.set(item.revisionId, tasks.length);
    tasks.push(task);
    for (const edge of bomEdgesOf(db, item.revisionId)) {
      queue.push({ revisionId: edge.childRevisionId, depth: item.depth + 1, parentIndex: tasks.length - 1 });
    }
  }
  // 先序重排：父任务先于子任务（BFS 已保证），但子任务可能排在共享节点后面；保持稳定即可
  return tasks;
}

export function summarize(tasks: Array<{ state: ChildTaskState }>) {
  const count = (state: ChildTaskState) => tasks.filter((task) => task.state === state).length;
  const summary = {
    total: tasks.length,
    satisfied: count('satisfied'),
    notApplicable: count('not_applicable'),
    toRaise: count('to_raise'),
    inFlight: count('in_flight'),
    blocked: count('blocked'),
    pending: count('to_raise') + count('in_flight') + count('blocked'),
  };
  return summary;
}

export type PlanEmptyContext = {
  /** 本版是否被至少一个父 BOM 行引用（叶子件） */
  referencedAsChild: boolean;
};

/**
 * 计划为空时的说明。
 *
 * 叶子件（被父项引用、自己没有下级 BOM）为空是正常形态，不能提示“核对数据”；
 * 只有“自己是整机父件却完全没有 BOM 行”才需要核对。调用方传上下文区分。
 */
export function summaryText(
  summary: ReturnType<typeof summarize>, taskCount: number, empty?: PlanEmptyContext,
): string {
  if (taskCount === 0) {
    if (empty?.referencedAsChild) {
      return '该版本没有下级 BOM（叶子件）：整机计划为空属正常，按本版自身 T1→T2 办理，不需要子件任务';
    }
    if (empty) {
      return '该版本没有下级 BOM，也没有父项引用（独立件）：整机计划为空属正常';
    }
    return '该父版本没有 BOM 行：整机计划为空（5/10 类按 G06 通常应有 BOM，请核对数据）';
  }
  return `整机计划 ${summary.total} 项：待升 ${summary.toRaise}、已在途 ${summary.inFlight}、阻碍 ${summary.blocked}、`
    + `已满足 ${summary.satisfied}、不适用 ${summary.notApplicable}`;
}

/** 本版是否作为子件被父 BOM 引用（叶子/独立件的判据） */
export function isReferencedAsChild(db: Db, revisionId: number): boolean {
  const row = db.prepare('SELECT 1 AS hit FROM md_revision_bom_line WHERE child_revision_id = ? LIMIT 1')
    .get(revisionId) as { hit: number } | undefined;
  return Boolean(row);
}

export function hasChildBomLines(db: Db, revisionId: number): boolean {
  const row = db.prepare('SELECT 1 AS hit FROM md_revision_bom_line WHERE parent_revision_id = ? LIMIT 1')
    .get(revisionId) as { hit: number } | undefined;
  return Boolean(row);
}

/* ───────────────────────── 保存与读取 ───────────────────────── */

export type PlanActor = { userId: number; username: string };

export function createChildPlan(
  db: Db, applicationId: number, parentMaterialId: number, parentRevisionId: number,
  parentPlmNo: string | null, actor: PlanActor,
): number {
  const existing = db.prepare('SELECT id FROM md_child_plan WHERE application_id = ?').get(applicationId) as { id: number } | undefined;
  if (existing) return Number(existing.id);
  const at = now();
  const plan = db.prepare(`
    INSERT INTO md_child_plan
      (application_id, parent_material_id, parent_revision_id, parent_revision_label, parent_plm_no,
       target_maturity, created_by, created_by_id, created_at, updated_at)
    VALUES (?,?,?, (SELECT revision_label FROM md_material_revision WHERE id = ?), ?, ?, ?, ?, ?, ?)
  `).run(applicationId, parentMaterialId, parentRevisionId, parentRevisionId, parentPlmNo, TARGET, actor.username, actor.userId, at, at);
  const planId = Number(plan.lastInsertRowid);
  const drafts = planDraftOf(db, parentRevisionId);
  const ids: Array<number | null> = [];
  drafts.forEach((task, index) => {
    const parentTaskId = task.parentIndex === null ? null : ids[task.parentIndex] ?? null;
    const info = db.prepare(`
      INSERT INTO md_child_task
        (plan_id, application_id, parent_task_id, depth, child_material_id, child_plm_no, child_name,
         child_revision_id, child_revision_label, child_maturity, child_category, target_maturity,
         state, reason, blocker_code, frozen_label, newer_published_label, shared_count,
         linked_application_id, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      planId, applicationId, parentTaskId, task.depth, task.childMaterialId, task.plmNo, task.name,
      task.revisionId, task.revisionLabel, task.maturity, task.category, TARGET,
      task.state, task.reason, task.blockerCode, task.frozenLabel, task.newerPublishedLabel, task.sharedCount,
      task.linkedApplicationId, at, at,
    );
    ids.push(Number(info.lastInsertRowid));
  });
  audit(db, {
    entity_type: 'md_child_plan', entity_id: planId, action: 'create',
    before_value: null,
    after_value: {
      applicationId, parentMaterialId, parentRevisionId, target: TARGET,
      tasks: drafts.length, summary: summarize(drafts),
    },
    operator: actor.username, entry_point: 'maturity-child-plan',
    reason: `发起整机试产：从冻结 BOM 展开 ${drafts.length} 个唯一下级版本`,
  });
  return planId;
}

type PlanRow = {
  id: number; application_id: number; parent_material_id: number; parent_revision_id: number;
  parent_revision_label: string | null; parent_plm_no: string | null; target_maturity: string;
};

type TaskRow = {
  id: number; plan_id: number; application_id: number; parent_task_id: number | null; depth: number;
  child_material_id: number; child_plm_no: string | null; child_name: string;
  child_revision_id: number; child_revision_label: string | null; child_maturity: string | null;
  child_category: number; target_maturity: string;
  state: ChildTaskState; reason: string; blocker_code: string | null;
  frozen_label: string | null; newer_published_label: string | null; shared_count: number;
  linked_application_id: number | null;
};

/** 刷新每条任务的实时状态（幂等；只在状态变化时写回，保留 linked 关联） */
export function refreshPlanTasks(db: Db, planId: number): void {
  const tasks = db.prepare('SELECT * FROM md_child_task WHERE plan_id = ? ORDER BY id').all(planId) as TaskRow[];
  const at = now();
  for (const task of tasks) {
    const facts = revisionFactsOf(db, task.child_revision_id);
    if (!facts) continue;
    const verdict = classify(facts);
    const linked = verdict.linkedApplicationId ?? task.linked_application_id ?? null;
    if (verdict.state !== task.state || verdict.reason !== task.reason || linked !== task.linked_application_id
      || facts.newerPublishedLabel !== task.newer_published_label) {
      db.prepare(`
        UPDATE md_child_task
           SET state = ?, reason = ?, blocker_code = ?, linked_application_id = ?,
               child_maturity = ?, newer_published_label = ?, updated_at = ?
         WHERE id = ?
      `).run(verdict.state, verdict.reason, verdict.blockerCode, linked, facts.maturity,
        facts.newerPublishedLabel, at, task.id);
    }
  }
}

function taskView(task: TaskRow, linkedRequestNo: string | null, linkedStatus: string | null): ChildTaskView {
  return {
    id: task.id,
    depth: task.depth,
    parentTaskId: task.parent_task_id,
    materialId: task.child_material_id,
    plmNo: task.child_plm_no,
    name: task.child_name,
    revisionId: task.child_revision_id,
    revisionLabel: task.child_revision_label,
    maturity: task.child_maturity,
    category: task.child_category,
    categoryLabel: CATEGORY_LABEL[task.child_category] ?? `${task.child_category} 类`,
    targetMaturity: task.target_maturity,
    state: task.state,
    stateLabel: STATE_LABEL[task.state] ?? task.state,
    reason: task.reason,
    blockerCode: task.blocker_code,
    frozenLabel: task.frozen_label,
    newerPublishedLabel: task.newer_published_label,
    sharedCount: task.shared_count,
    linkedApplicationId: task.linked_application_id,
    linkedRequestNo,
    linkedStatus,
    canOpen: task.state === 'to_raise',
  };
}

function linkedInfoOf(db: Db, applicationId: number | null) {
  if (!applicationId) return { requestNo: null, status: null };
  const row = db.prepare('SELECT id, status FROM md_maturity_application WHERE id = ?')
    .get(applicationId) as { id: number; status: string } | undefined;
  if (!row) return { requestNo: null, status: null };
  return { requestNo: `MAT-${String(row.id).padStart(4, '0')}`, status: row.status };
}

export function childPlanOf(db: Db, applicationId: number): ChildPlanView | null {
  const plan = db.prepare('SELECT * FROM md_child_plan WHERE application_id = ?').get(applicationId) as PlanRow | undefined;
  if (!plan) return null;
  refreshPlanTasks(db, plan.id);
  const tasks = db.prepare('SELECT * FROM md_child_task WHERE plan_id = ? ORDER BY depth, id').all(plan.id) as TaskRow[];
  const views = tasks.map((task) => {
    const linked = linkedInfoOf(db, task.linked_application_id);
    return taskView(task, linked.requestNo, linked.status);
  });
  const summary = summarize(views);
  const app = db.prepare(`
    SELECT a.id, a.target_maturity, a.revision_id, m.plm_no, m.mat_name, r.revision_label
      FROM md_maturity_application a
      JOIN md_material m ON m.id = a.material_id
      LEFT JOIN md_material_revision r ON r.id = a.revision_id
     WHERE a.id = ?
  `).get(applicationId) as {
    id: number; target_maturity: string | null; revision_id: number;
    plm_no: string | null; mat_name: string; revision_label: string | null;
  } | undefined;
  const applicationTarget = app?.target_maturity ?? null;
  /**
   * T3 申请不生成子件计划；库里存在的计划只可能来自此前的 T2 申请。
   * 这种计划标 staleTarget，界面只按历史记录展示，不能拿“目标 T2”当 T3 前置。
   */
  const staleTarget = Boolean(applicationTarget && applicationTarget !== plan.target_maturity);
  const emptyContext = app
    ? { referencedAsChild: isReferencedAsChild(db, app.revision_id) }
    : undefined;
  const emptyNote = views.length === 0
    ? summaryText(summary, 0, emptyContext)
    : null;
  return {
    id: plan.id,
    draft: false,
    applicationId: plan.application_id,
    requestNo: app ? `MAT-${String(app.id).padStart(4, '0')}` : null,
    parentMaterialId: plan.parent_material_id,
    parentPlmNo: plan.parent_plm_no,
    parentName: app?.mat_name ?? '',
    parentRevisionId: plan.parent_revision_id,
    parentRevisionLabel: plan.parent_revision_label,
    targetMaturity: plan.target_maturity,
    applicationTarget,
    staleTarget,
    tasks: views,
    summary,
    ready: summary.pending === 0,
    note: staleTarget
      ? `历史 T2 整机计划（目标 ${plan.target_maturity}）：共 ${summary.total} 项，已满足 ${summary.satisfied}；`
        + '本次 T2→T3 不生成子件计划，T3 前置以子件自身成熟度为准'
      : emptyNote
        ? emptyNote
        : summary.pending === 0
          ? '整机子件已全部满足：父项可以继续建码/换绑'
          : `待处理子件 ${summary.pending} 项：父项在建码/换绑前必须办结（不得提前放行）`,
  };
}

export function draftPlanOf(db: Db, parentMaterialId: number, parentRevisionId: number): ChildPlanView {
  const material = db.prepare('SELECT plm_no, mat_name FROM md_material WHERE id = ?')
    .get(parentMaterialId) as { plm_no: string | null; mat_name: string } | undefined;
  const revision = db.prepare('SELECT revision_label FROM md_material_revision WHERE id = ?')
    .get(parentRevisionId) as { revision_label: string | null } | undefined;
  const drafts = planDraftOf(db, parentRevisionId);
  const views: ChildTaskView[] = drafts.map((task) => {
    const linked = linkedInfoOf(db, task.linkedApplicationId);
    return {
    id: null,
    depth: task.depth,
    parentTaskId: null,
    materialId: task.childMaterialId,
    plmNo: task.plmNo,
    name: task.name,
    revisionId: task.revisionId,
    revisionLabel: task.revisionLabel,
    maturity: task.maturity,
    category: task.category,
    categoryLabel: task.categoryLabel,
    targetMaturity: TARGET,
    state: task.state,
    stateLabel: STATE_LABEL[task.state] ?? task.state,
    reason: task.reason,
    blockerCode: task.blockerCode,
    frozenLabel: task.frozenLabel,
    newerPublishedLabel: task.newerPublishedLabel,
    sharedCount: task.sharedCount,
    linkedApplicationId: task.linkedApplicationId,
    linkedRequestNo: linked.requestNo,
    linkedStatus: linked.status,
    canOpen: false,
  };
  });
  const summary = summarize(views);
  return {
    id: null,
    draft: true,
    applicationId: null,
    requestNo: null,
    parentMaterialId,
    parentPlmNo: material?.plm_no ?? null,
    parentName: material?.mat_name ?? '',
    parentRevisionId,
    parentRevisionLabel: revision?.revision_label ?? null,
    targetMaturity: TARGET,
    applicationTarget: null,
    staleTarget: false,
    tasks: views,
    summary,
    ready: summary.pending === 0,
    note: '发起后即按此清单生成子件任务；预演不写库',
  };
}

/** 首次建码/换绑的硬闸：计划里有任何待处理项就不放行 */
export function childPlanReadinessOf(db: Db, applicationId: number): {
  hasPlan: boolean; pending: number; summary: ReturnType<typeof summarize> | null; detail: string;
} {
  const plan = db.prepare('SELECT id FROM md_child_plan WHERE application_id = ?').get(applicationId) as { id: number } | undefined;
  if (!plan) return { hasPlan: false, pending: 0, summary: null, detail: '没有整机子件计划（无 BOM 或非整机）' };
  refreshPlanTasks(db, plan.id);
  const tasks = db.prepare('SELECT state FROM md_child_task WHERE plan_id = ?').all(plan.id) as Array<{ state: ChildTaskState }>;
  const summary = summarize(tasks);
  const pendingNames = (db.prepare(`
    SELECT child_plm_no, child_revision_label, state FROM md_child_task
     WHERE plan_id = ? AND state IN ('to_raise','in_flight','blocked') ORDER BY depth, id
  `).all(plan.id) as Array<{ child_plm_no: string | null; child_revision_label: string | null; state: ChildTaskState }>)
    .map((row) => `${row.child_plm_no ?? '—'}/${row.child_revision_label ?? '—'}（${STATE_LABEL[row.state]}）`);
  const app = db.prepare('SELECT revision_id FROM md_maturity_application WHERE id = ?')
    .get(applicationId) as { revision_id: number } | undefined;
  const empty = app ? { referencedAsChild: isReferencedAsChild(db, app.revision_id) } : undefined;
  return {
    hasPlan: true,
    pending: summary.pending,
    summary,
    detail: summary.pending === 0
      ? (summary.total > 0
        ? `整机子件计划已完成（${summaryText(summary, summary.total, empty)}）`
        : summaryText(summary, 0, empty))
      : `整机计划还有 ${summary.pending} 项待处理：${pendingNames.join('、')}；父项不得提前建码/换绑`,
  };
}

/** T3 用：递归找低于目标成熟度的 T 体系子件版本（本段不生成 T3 计划，只拦） */
export function tSystemBelow(db: Db, parentRevisionId: number, target: 'T2' | 'T3'): Array<{
  materialId: number; revisionId: number; plmNo: string | null; revisionLabel: string | null;
  maturity: string | null; category: number; depth: number;
}> {
  const out: Array<{
    materialId: number; revisionId: number; plmNo: string | null; revisionLabel: string | null;
    maturity: string | null; category: number; depth: number;
  }> = [];
  const seen = new Set<number>();
  const queue = bomEdgesOf(db, parentRevisionId).map((edge) => ({ id: edge.childRevisionId, depth: 1 }));
  let guard = 0;
  while (queue.length > 0) {
    if (guard += 1, guard > 500) break;
    const { id: revisionId, depth } = queue.shift() as { id: number; depth: number };
    if (seen.has(revisionId)) continue;
    seen.add(revisionId);
    const facts = revisionFactsOf(db, revisionId);
    if (!facts) continue;
    if (isTSystemCategory(facts.category)) {
      const rank = facts.maturity === 'T3' ? 3 : facts.maturity === 'T2' ? 2 : facts.maturity === 'T1' ? 1 : 0;
      if (rank < (target === 'T3' ? 3 : 2)) {
        out.push({
          materialId: facts.materialId, revisionId: facts.revisionId,
          plmNo: facts.plmNo, revisionLabel: facts.revisionLabel,
          maturity: facts.maturity, category: facts.category, depth,
        });
      }
    }
    for (const edge of bomEdgesOf(db, revisionId)) queue.push({ id: edge.childRevisionId, depth: depth + 1 });
  }
  return out;
}

/* ───────────────────────── 子件任务查询（供领取动作使用） ───────────────────────── */

export function childTaskOf(db: Db, taskId: number): {
  task: TaskRow; verdict: Classification; parent: { id: number; status: string; material_id: number };
} {
  const task = db.prepare('SELECT * FROM md_child_task WHERE id = ?').get(taskId) as TaskRow | undefined;
  if (!task) throw AppError.notFound('整机子件任务不存在');
  const parent = db.prepare('SELECT id, status, material_id FROM md_maturity_application WHERE id = ?')
    .get(task.application_id) as { id: number; status: string; material_id: number } | undefined;
  if (!parent) throw AppError.notFound('整机申请不存在');
  const facts = revisionFactsOf(db, task.child_revision_id);
  if (!facts) throw AppError.notFound('子件版本不存在');
  return { task, verdict: classify(facts), parent };
}

export function stateLabelOf(state: ChildTaskState): string {
  return STATE_LABEL[state] ?? state;
}

export type { TaskRow };
