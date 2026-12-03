import { api } from '../../api';

/** MATURITY-01 第三段：§9 换绑前库存/未完业务核查与处置 */
export type SwitchCategory = 'stock' | 'purchase' | 'outsourcing' | 'production';
export type SwitchState = 'none' | 'zero' | 'known' | 'unknown';

export type SwitchDisposition = {
  id: number; action: string; actionLabel: string; responsible: string;
  note: string | null; decidedBy: string; decidedAt: string;
};

export type SwitchItem = {
  category: SwitchCategory; categoryLabel: string;
  state: SwitchState; stateLabel: string;
  qtyText: string | null; unit: string | null; detail: string | null;
  dispositions: SwitchDisposition[];
  latestDisposition: SwitchDisposition | null;
};

export type SwitchCheck = {
  id: number; applicationId: number; materialId: number;
  productionCode: string; fromRevisionLabel: string | null; toRevisionLabel: string | null;
  scopeText: string; asOf: string; basis: string; note: string | null;
  overall: 'clear' | 'has_old_business' | 'unknown'; overallLabel: string;
  checkedBy: string; checkedAt: string;
  items: SwitchItem[];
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

export type SwitchView = {
  application: {
    id: number; requestNo: string; materialId: number; plmNo: string | null; name: string;
    financialCategory: number; codeLabel: string; status: string; nextNode: string;
    validationCode: string | null; productionCode: string | null;
    productionBindingRevision: number | null; productionBindingLabel: string | null;
    toRevisionId: number; toRevisionLabel: string | null; toMaturity: string | null;
    requestedBy: string; requestedAt: string;
  };
  erpCheck: { id: number; result: string; checkedBy: string; checkedAt: string; businessAt: string } | null;
  latestCheck: SwitchCheck | null;
  checks: SwitchCheck[];
  readiness: SwitchReadiness;
  /** 服务端按角色给出的能力位：登记核查只给 erp.confirm 角色 */
  capabilities?: { check: boolean; dispose: boolean };
};

export type SwitchQueueItem = {
  applicationId: number; requestNo: string; materialId: number; plmNo: string | null; name: string;
  productionCode: string | null; fromRevisionLabel: string | null; toRevisionLabel: string | null;
  check: SwitchCheck | null; readiness: SwitchReadiness;
  pending: SwitchCheck['pendingDispositions'];
};

export type SwitchCheckInput = {
  requestKey: string;
  scopeText: string;
  asOf: string;
  basis: string;
  note?: string | null;
  items: Array<{
    category: SwitchCategory; state: SwitchState;
    qtyText?: string | null; unit?: string | null; detail?: string | null;
  }>;
};

export type SwitchReceipt = {
  id: number; adapter: string; simulated: boolean; erpDocNo: string | null; effectiveAt: string | null;
  code: string | null; revisionLabel: string | null; outcome: string; outcomeLabel: string;
  message: string; requestedBy: string; at: string;
};

export type PointerFacts = {
  materialId: number; plmNo: string | null; name: string;
  pointer: {
    exists: boolean; currentProductionRevisionId: number | null;
    currentProductionRevisionLabel: string | null; updatedAt: string | null;
  };
  binding: {
    id: number; revisionId: number; revisionLabel: string | null;
    code: string; validFrom: string; revisionStatus: string; maturity: string | null;
  } | null;
  bindingCount: number;
  latestCompletedSwitch: {
    id: number; fromRevisionId: number | null; toRevisionId: number;
    toRevisionLabel: string | null; completedAt: string | null;
  } | null;
  expected: { revisionId: number; revisionLabel: string | null } | null;
  verdict: 'consistent' | 'lagging' | 'missing_row' | 'ambiguous';
  repairable: boolean;
  reasons: string[];
  detail: string;
};

export type SwitchExecutionView = {
  application: SwitchView['application'] & { productionBindingId: number | null };
  readiness: SwitchReadiness;
  latestCheck: SwitchCheck | null;
  erpCheck: SwitchView['erpCheck'];
  impact: {
    children: number; parents: Array<{ materialId: number; plmNo: string | null; name: string; revisionId: number; revisionLabel: string | null; erpExecuted: boolean }>;
    legacyRefs: number; tasksRequired: number; uncertain: boolean; note: string;
  };
  binding: {
    bindingId: number | null; code: string | null;
    fromRevisionId: number | null; fromRevisionLabel: string | null;
    toRevisionId: number; toRevisionLabel: string | null;
  };
  execution: {
    switchId: number | null; status: 'none' | 'pending' | 'completed' | 'cancelled';
    createdAt: string | null; completedAt: string | null; simulated: boolean; receipts: SwitchReceipt[];
    /** 最近一次未通过的回执：重开弹窗直接可见具体原因 */
    lastFailure: {
      receiptId: number; outcome: string; outcomeLabel: string; message: string;
      code: string | null; revisionLabel: string | null; erpDocNo: string | null;
      requestedBy: string; at: string; superseded: boolean;
    } | null;
  };
  /** 当前生产执行版指针事实：与绑定是否一致、能否按事实修正 */
  pointer: PointerFacts;
  canExecute: boolean;
  reasons: string[];
  receiptSource: string;
};

export type SwitchExecutionQueueItem = {
  applicationId: number; requestNo: string; materialId: number; plmNo: string | null; name: string;
  productionCode: string | null; fromRevisionLabel: string | null; toRevisionLabel: string | null;
  readinessReady: boolean; executionStatus: string; canExecute: boolean; reasons: string[];
  impact: SwitchExecutionView['impact'];
};

export const switchApi = {
  detail: (applicationId: number) => api.get<SwitchView>(`/md/v2/maturity-switch-checks/${applicationId}`),
  record: (applicationId: number, input: SwitchCheckInput) =>
    api.post<{ already: boolean; checkId?: number; detail: SwitchView }>(`/md/v2/maturity-switch-checks/${applicationId}`, input),
  queue: () => api.get<{ items: SwitchQueueItem[] }>('/md/v2/switch-disposition-queue'),
  dispose: (checkId: number, input: { category: SwitchCategory; action: string; responsible: string; note?: string | null }) =>
    api.post<{ id: number; detail: SwitchView }>(`/md/v2/switch-checks/${checkId}/dispositions`, input),
  executionQueue: () => api.get<{ items: SwitchExecutionQueueItem[] }>('/md/v2/switch-execution-queue'),
  execution: (applicationId: number) => api.get<SwitchExecutionView>(`/md/v2/switch-executions/${applicationId}`),
  execute: (applicationId: number, input: {
    requestKey: string; expectedBindingId: number; expectedFromRevisionId: number;
    expectedToRevisionId: number; drillScenario?: string;
  }) => api.post<{ already: boolean; completed: boolean; detail: SwitchExecutionView; receipt: SwitchReceipt | null }>(
    `/md/v2/switch-executions/${applicationId}`, input),
  pointer: (materialId: number) => api.get<PointerFacts>(`/md/v2/pointer-consistency/${materialId}`),
  repairPointer: (materialId: number, input: { expectedBindingId: number; expectedRevisionId: number }) =>
    api.post<{ already: boolean; repaired: boolean; detail: PointerFacts }>(
      `/md/v2/pointer-consistency/${materialId}/repair`, input),
};
