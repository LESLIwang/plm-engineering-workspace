import { api } from '../../api';

/** MATURITY-01：NPI 发起、SQE 确认/退回、物料管理员回码的成熟度变更。 */

export type MaturityCheck = { code: string; label: string; ok: boolean; detail: string };

export type MaturityNextStep = {
  kind: 'sqe_decision' | 'production_code' | 'erp_check' | 't3_confirm' | 'done' | 'blocked';
  roleLabel: string;
  action: string;
  detail: string;
  versionLabel: string;
};

export type MaturityCodeState = {
  code: string;
  label: string;
  /** 该用途对应的 ERP 名称（5/10 带（试制版）/（正式版）；PLM 主体名不变） */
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

export type MaturityApplication = {
  id: number;
  requestNo: string;
  materialId: number;
  revisionId: number;
  revisionLabel: string | null;
  fromMaturity: string;
  toMaturity: string;
  targetMaturity: MaturityTarget;
  status: string;
  statusLabel: string;
  nextNode: string;
  flowVersion: 'legacy_erp' | 'sqe_v2' | string;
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
  /** 新流程在途节点与最终结论；旧服务不返回时保持可选。 */
  currentNode?: string | null;
  currentRoleLabel?: string | null;
  conclusion?: string | null;
  conclusionAt?: string | null;
};

export type ChildTaskState = 'satisfied' | 'not_applicable' | 'to_raise' | 'in_flight' | 'blocked';

export type ChildTask = {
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
  canOpen: boolean;
};

export type ChildPlan = {
  id: number | null;
  draft: boolean;
  applicationId: number | null;
  requestNo: string | null;
  parentMaterialId: number;
  parentPlmNo: string | null;
  parentName: string;
  parentRevisionId: number;
  parentRevisionLabel: string | null;
  targetMaturity: string;
  /** 产生计划的申请目标；与 targetMaturity 不同 = 历史 T2 计划，不代表本次 T3 前置 */
  applicationTarget: string | null;
  staleTarget: boolean;
  tasks: ChildTask[];
  summary: {
    total: number; satisfied: number; notApplicable: number; toRaise: number; inFlight: number; blocked: number; pending: number;
  };
  ready: boolean;
  note: string;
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
  synchronized: { by: string | null; at: string | null; receiptNo: string | null; readback: string | null; simulated: boolean } | null;
};

 
export type SwitchRelease = {
  applicationId: number; requestNo: string;
  materialId: number; plmNo: string | null; name: string;
  revisionId: number; revisionLabel: string | null;
  switch: { kind: 'child_first_code'; fromCode: string | null; toCode: string; completedAt: string | null; firstCodeId: number };
  mapping: {
    verdict: 'consistent' | 'lagging' | 'missing_row' | 'ambiguous';
    consistent: boolean; code: string | null;
    bindingRevisionId: number | null; pointerRevisionId: number | null; detail: string;
  };
  necessary: { total: number; synced: number; pending: number };
  tasks: SwitchReleaseTask[];
  state: 'released' | 'blocked' | 'not_applicable';
  released: boolean;
  reasons: string[];
  evidenceLevel: 'drill';
  note: string;
};

 
export type ParentErpGate = {
  materialId: number; blocked: boolean; pendingCount: number; reasons: string[];
  pending: Array<{
    id: number; taskNo: string | null;
    child: { materialId: number; plmNo: string | null; revisionLabel: string | null; fromCode: string | null; toCode: string };
    parent: { revisionId: number; revisionLabel: string | null; erpCode: string | null };
    status: 'pending' | 'synced'; createdAt: string;
  }>;
  note: string;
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
  labels: { trial: string; formal: string; erpRule: string };
  codes: { trial: MaturityCodeState | null; formal: MaturityCodeState | null };
  bindingHistory: MaturityBindingHistory[];
  state: 't1' | 't2' | 't3' | 'inconsistent';
  /** step7 整机子件计划：发起前预演、发起后库内计划；非整机为 null */
  childPlan: ChildPlan | null;
  /** step9：本次切换的同步状态（asChild）与本物料作为父项的阻断（asParent） */
  erpSync: { asChild: SwitchRelease | null; asParent: ParentErpGate };
  t3: {
    canConfirm: boolean; reasons: string[]; confirmedAt: string | null;
    childBlockers: Array<{
      materialId: number; revisionId: number; plmNo: string | null; revisionLabel: string | null;
      maturity: string | null; category: number; nextAction: string;
    }>;
  };
  checks: MaturityCheck[];
  canInitiate: boolean;
  blockedReasons: string[];
  nextStep: MaturityNextStep;
  application: MaturityApplication | null;
  history: MaturityApplication[];
};

export type CreateMaturityResult = MaturityView & {
  already: boolean;
  resubmitted: boolean;
  insertedId?: number;
};

export type MaturityTarget = 'T2' | 'T3';

 
export type MaturityTask = {
  applicationId: number;
  requestNo: string;
  materialId: number;
  plmNo: string;
  materialName: string;
  revisionId: number;
  revisionLabel: string;
  currentMaturity: string;
  fromMaturity: string;
  toMaturity: MaturityTarget | string;
  status: string;
  statusLabel: string;
  requestedBy: string;
  requestedAt: string | null;
  currentRoleLabel: string | null;
  nextAction: string | null;
  note: string | null;
  conclusion: string | null;
  actionable: boolean;
};

export type MaturityTaskBoard = {
  canInitiate: boolean;
  canSqeDecision: boolean;
  /** NPI 自己发起的在途与历史；顺序以服务端为准。 */
  initiated: MaturityTask[];
  /** 只包含当前 SQE 账号可处理的任务，不拿 NPI 列表筛出来冒充。 */
  sqeQueue: MaturityTask[];
  npiHistory: MaturityTask[];
  sqeHistory: MaturityTask[];
};

export type MaturityRevisionChoice = {
  materialId: number;
  plmNo: string;
  name: string;
  spec: string | null;
  financialCategory: number | null;
  revisionId: number;
  revisionSeq: number | null;
  revisionLabel: string;
  maturity: string | null;
};

export type MaturityRevisionMaterial = {
  materialId: number;
  plmNo: string;
  name: string;
  spec: string | null;
  financialCategory: number | null;
  publishedRevisions: Array<Omit<MaturityRevisionChoice, 'materialId' | 'plmNo' | 'name' | 'spec' | 'financialCategory'>>;
};

export type SqeDecisionInput = {
  decision: 'confirm' | 'return';
  note: string;
  requestKey: string;
};

export type SqeDecisionResult = {
  already: boolean;
  application: MaturityTask | null;
  conclusion: string | null;
};

export type ManualProductionCodeInput = {
  requestKey: string;
  erpCode: string;
  basis: string;
  businessAt: string;
  note?: string | null;
};

export type ManualProductionCodeResult = {
  already: boolean;
  erpCode: string;
};

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function firstDefined(...values: unknown[]): unknown {
  return values.find((value) => value !== undefined && value !== null);
}

function stringOf(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return fallback;
}

function numberOf(value: unknown): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

function boolOf(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function arrayAt(root: Record<string, unknown> | null, ...keys: string[]): unknown[] {
  if (!root) return [];
  for (const key of keys) {
    if (Array.isArray(root[key])) return root[key] as unknown[];
  }
  return [];
}

function taskOf(value: unknown): MaturityTask | null {
  const row = recordOf(value);
  if (!row) return null;
  const applicationId = numberOf(firstDefined(row.applicationId, row.id, row.taskId));
  const materialId = numberOf(firstDefined(row.materialId, row.material_id));
  const revisionId = numberOf(firstDefined(row.revisionId, row.revision_id));
  if (!applicationId || !materialId || !revisionId) return null;
  const requestedAtValue = firstDefined(row.requestedAt, row.submittedAt, row.createdAt);
  const status = stringOf(firstDefined(row.status, row.taskStatus), 'pending');
  const fromMaturity = stringOf(firstDefined(row.fromMaturity, row.currentMaturity, row.maturity), '—');
  const toMaturity = stringOf(firstDefined(row.toMaturity, row.targetMaturity, row.target), '—');
  const statusLabel = stringOf(
    firstDefined(row.statusLabel, row.taskStatusLabel, row.stateLabel),
    status === 'pending_sqe' ? '待 SQE 确认' : status,
  );
  return {
    applicationId,
    requestNo: stringOf(firstDefined(row.requestNo, row.request_no), `MAT-${applicationId}`),
    materialId,
    plmNo: stringOf(firstDefined(row.plmNo, row.materialNo, row.material_no), '未发号'),
    materialName: stringOf(firstDefined(row.materialName, row.name), '未命名物料'),
    revisionId,
    revisionLabel: stringOf(firstDefined(row.revisionLabel, row.revision_label), `#${revisionId}`),
    currentMaturity: stringOf(firstDefined(row.currentMaturity, row.maturity, row.fromMaturity), fromMaturity),
    fromMaturity,
    toMaturity,
    status,
    statusLabel,
    requestedBy: stringOf(firstDefined(row.requestedBy, row.initiatedBy, row.applicant), '—'),
    requestedAt: requestedAtValue === undefined || requestedAtValue === null ? null : stringOf(requestedAtValue),
    currentRoleLabel: stringOf(firstDefined(
      row.currentRoleLabel,
      recordOf(row.nextStep)?.roleLabel,
      row.nextRoleLabel,
    ), '') || null,
    nextAction: stringOf(firstDefined(
      row.nextAction,
      recordOf(row.nextStep)?.action,
      row.action,
    ), '') || null,
    note: stringOf(firstDefined(row.note, row.comment, row.returnReason), '') || null,
    conclusion: stringOf(firstDefined(row.conclusion, row.decisionLabel, row.resultLabel), '') || null,
    actionable: boolOf(row.actionable)
      ?? boolOf(row.canDecide)
      ?? !/(completed|closed|cancelled|returned|rejected|approved|confirmed)/i.test(status),
  };
}

function tasksOf(values: unknown[]): MaturityTask[] {
  const seen = new Set<number>();
  const tasks: MaturityTask[] = [];
  for (const value of values) {
    const task = taskOf(value);
    if (!task || seen.has(task.applicationId)) continue;
    seen.add(task.applicationId);
    tasks.push(task);
  }
  return tasks;
}

/**
 * GET `/md/v2/maturity-tasks` 的展示适配器。
 *
 * 服务端接口仍可扩展字段；这里只认明确的 NPI/SQE 分桶，不做“看到一条任务就
 * 猜当前账号也能审”的推断。没有 capability 时，调用方可用本地岗位只控制是否
 * 发起请求，最终按钮仍以服务端返回的任务与写接口权限为准。
 */
export function normalizeMaturityTaskBoard(value: unknown): MaturityTaskBoard {
  const root = recordOf(value) ?? {};
  const nestedBoard = recordOf(root.board);
  const data = nestedBoard ?? root;
  const capabilities = recordOf(firstDefined(data.capabilities, root.capabilities)) ?? {};
  const npi = recordOf(firstDefined(data.npi, root.npi));
  const sqe = recordOf(firstDefined(data.sqe, root.sqe));

  let initiatedRaw = arrayAt(data, 'initiated', 'mine', 'myApplications', 'npiApplications', 'submitted');
  if (initiatedRaw.length === 0) initiatedRaw = arrayAt(npi, 'initiated', 'mine', 'applications', 'tasks');
  let sqeRaw = arrayAt(data, 'sqeQueue', 'sqePending', 'pendingSqe', 'awaitingSqe');
  if (sqeRaw.length === 0) sqeRaw = arrayAt(sqe, 'pending', 'queue', 'tasks');
  let npiHistoryRaw = arrayAt(data, 'npiHistory', 'myHistory');
  if (npiHistoryRaw.length === 0) npiHistoryRaw = arrayAt(npi, 'history', 'completed');
  let sqeHistoryRaw = arrayAt(data, 'sqeHistory');
  if (sqeHistoryRaw.length === 0) sqeHistoryRaw = arrayAt(sqe, 'history', 'completed');

   
  const mixed = arrayAt(data, 'tasks', 'items');
  if (mixed.length > 0) {
    for (const raw of mixed) {
      const row = recordOf(raw);
      if (!row) continue;
      const queue = stringOf(firstDefined(row.queue, row.role, row.ownerRole)).toLowerCase();
      if (queue === 'sqe' || queue === 'quality') sqeRaw = [...sqeRaw, raw];
      else initiatedRaw = [...initiatedRaw, raw];
    }
  }

  return {
    canInitiate: boolOf(firstDefined(data.canInitiate, capabilities.canInitiate, npi?.canInitiate, root.canInitiate)) ?? false,
    canSqeDecision: boolOf(firstDefined(
      data.canSqeDecision,
      data.canConfirm,
      capabilities.canSqeDecision,
      capabilities.canConfirm,
      sqe?.canDecide,
      root.canSqeDecision,
    )) ?? false,
    initiated: tasksOf(initiatedRaw),
    sqeQueue: tasksOf(sqeRaw),
    npiHistory: tasksOf(npiHistoryRaw),
    sqeHistory: tasksOf(sqeHistoryRaw),
  };
}

export function revisionTargetOf(maturity: string | null | undefined): MaturityTarget | null {
  if (maturity === 'T1') return 'T2';
  if (maturity === 'T2') return 'T3';
  return null;
}

export type ChildTaskQueue = {
  items: Array<{
    taskId: number; applicationId: number; requestNo: string;
    parentPlmNo: string | null; parentName: string; parentRevisionLabel: string | null;
    childPlmNo: string | null; childName: string; childRevisionLabel: string | null;
    childMaturity: string | null; childCategory: number;
    state: ChildTaskState; stateLabel: string; reason: string; blockerCode: string | null;
    depth: number; sharedCount: number;
    linkedApplicationId: number | null; linkedRequestNo: string | null; canOpen: boolean;
  }>;
  summary: { total: number; toRaise: number; inFlight: number; blocked: number };
};

export type OpenChildTaskResult = {
  already: boolean;
  childApplicationId: number;
  childRequestNo: string;
  childPlmNo: string | null;
  childRevisionLabel: string | null;
  nextNode: string;
  nextStep: { roleLabel: string; action: string; detail: string };
  plan: ChildPlan | null;
};

export const maturityApi = {
  view: (materialId: number, revisionId: number) =>
    api.get<MaturityView>(`/md/v2/materials/${materialId}/maturity-application?revisionId=${revisionId}`),
  create: (materialId: number, input: { revisionId: number; targetMaturity: MaturityTarget; note?: string | null }) =>
    api.post<CreateMaturityResult>(`/md/v2/materials/${materialId}/maturity-applications`, input),
  /**
   * 发布与待办任务板。实际依赖：GET /md/v2/maturity-tasks。
   * M 流程需按当前账号返回 capabilities、NPI 自己发起的任务与 SQE 待办；
   * 两数组不能复用同一个个人筛选状态。
   */
  tasks: async () => normalizeMaturityTaskBoard(await api.get<unknown>('/md/v2/maturity-tasks')),
  /** 实际依赖：POST .../sqe-decision，decision 为 confirm/return，requestKey 防重复。 */
  sqeDecision: async (applicationId: number, input: SqeDecisionInput): Promise<SqeDecisionResult> => {
    const data = recordOf(await api.post<unknown>(
      `/md/v2/maturity-applications/${applicationId}/sqe-decision`,
      input,
    )) ?? {};
    const application = taskOf(firstDefined(data.application, data.task)) ?? null;
    return {
      already: boolOf(data.already) ?? false,
      application,
      conclusion: stringOf(firstDefined(data.conclusion, data.resultLabel, application?.conclusion), '') || null,
    };
  },
  /**
   * 非 3/5/10 类的实际生产用途码人工登记。
   * 只登记物料管理员在 ERP 核实到的事实；3/5/10 继续走 first-code/换绑入口。
   */
  registerManualProductionCode: (applicationId: number, input: ManualProductionCodeInput): Promise<ManualProductionCodeResult> =>
    api.post<ManualProductionCodeResult>(
      `/md/v2/maturity-applications/${applicationId}/material-production-code`,
      input,
    ),
   
  publishedRevisions: async (permanentNo: string): Promise<MaturityRevisionMaterial[]> => {
    const keyword = permanentNo.trim();
    if (!keyword) return [];
    const found = await api.get<{
      items: Array<{
        materialId: number;
        plmNo: string | null;
        displayName: string | null;
        displaySpec: string | null;
        financialCategory: number | null;
      }>;
    }>(`/md/v2/materials?q=${encodeURIComponent(keyword)}&limit=50`);
    const matches = found.items.filter((item) =>
      String(item.plmNo ?? '').trim().toUpperCase() === keyword.toUpperCase());
    const materials = await Promise.all(matches.map(async (item) => {
      const versions = await api.get<{
        versions: Array<{
          revisionId: number;
          revisionSeq: number;
          revisionLabel: string | null;
          status: string;
          maturity: string | null;
        }>;
      }>(`/md/v2/materials/${item.materialId}/versions`);
      return {
        materialId: item.materialId,
        plmNo: String(item.plmNo ?? ''),
        name: String(item.displayName ?? '未命名物料'),
        spec: item.displaySpec,
        financialCategory: item.financialCategory,
        publishedRevisions: versions.versions
          .filter((version) => version.status === 'published')
          .map((version) => ({
            revisionId: version.revisionId,
            revisionSeq: version.revisionSeq,
            revisionLabel: version.revisionLabel ?? `#${version.revisionId}`,
            maturity: version.maturity,
          })),
      };
    }));
    return materials.filter((material) => material.publishedRevisions.length > 0);
  },
  childTaskQueue: () => api.get<ChildTaskQueue>('/md/v2/maturity-child-tasks'),
  openChildTask: (taskId: number, input: { note?: string | null }) =>
    api.post<OpenChildTaskResult>(`/md/v2/maturity-child-tasks/${taskId}/open`, input),
};
