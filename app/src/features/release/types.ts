 

 
export type NextStep = {
  kind:
    | 'first-erp'
    | 'first-legacy-recheck'
    | 'revision-recheck'
    | 'revision-npi'
    | 'resubmit'
    | 'done'
    | 'blocked'
    | 'maturity-inflight';
  roleLabel: string;
  action: string;
  versionLabel: string | null;
  versionText: string;
  detail: string;
};

export type ReleaseCandidate = {
  materialId: number;
  plmNo: string | null;
  name: string;
  spec: string | null;
  revisionId: number | null;
  revisionLabel: string | null;
  status: string;
  isOwner: boolean;
  rdFiles: number;
  purchaseFiles: number;
  bomLines: number;
  ready: boolean;
  mode: 'submit' | 'resubmit' | 'blocked';
  resumeRequestNo: string | null;
   
  purchaseIssues: Array<{ id: number; name: string; reason: string }>;
  /** 有效采购件数：门槛只看它（≥1 可提交） */
  validPurchaseFiles: number;
  /** 提交后实际接单的首审人；无人合格时为空 */
  nextApprover: string | null;
  missing: string[];
  activeRequestNo: string | null;
  hint: string | null;
  /** 升版实际改变 ERP 输出的字段（提交后转物料管理员核原码） */
  erpDiffs: Array<{ field: string; label: string; from: string | null; to: string | null }>;
   
  nextStep: NextStep | null;
  /** 草稿 BOM 里不可用、尚未处理的行（D5/D6）；有值时不能提交 */
  bomIssues: Array<{
    lineId: number; ordinal: number; position: string | null;
    plmNo: string; name: string; rule: string; ruleLabel: string;
    code: string; reason: string; path?: string;
  }>;
};

export type ReleaseEvent = {
  action: 'submit' | 'return' | 'resubmit' | string;
  actor: string;
  comment: string | null;
  at: string;
  digest?: string | null;
};

/**
 * 快照里的一份文件（界面可见字段）。
 *
 * `index` 是服务端给的**合并顺序**（研发在前、采购在后），按次取件靠它定位；
 * 界面不要自己用数组下标重算，否则研发/采购两边一错位就会取到另一份文件。
 */
export type ReleaseSnapshotFile = {
  id: number;
  name: string;
  bytes: number;
  sha256: string;
  index?: number;
  /** 能否按历史取件：false 时看 downloadIssue；字段缺失表示服务端未提供该信息 */
  downloadable?: boolean;
  downloadIssue?: string | null;
};

export type ReleaseSnapshot = {
  format: string;
  materialId: number;
  plmNo: string | null;
  revisionId: number;
  revisionLabel: string | null;
  base: Record<string, unknown>;
  rdFiles: ReleaseSnapshotFile[];
  purchaseFiles: ReleaseSnapshotFile[];
  /** 当次提交时无效的采购件（旧快照没有这个字段） */
  purchaseIssues?: Array<{ id: number; name: string; reason: string }>;
  bom: Array<{ id: number; position: string | null; qty: number; unit: string; childRevisionId: number }>;
  capturedAt: string;
  capturedBy: string;
};

export type ReleaseSubmission = {
  seq: number;
  digest: string;
  rdFiles: number;
  purchaseFiles: number;
  bomLines: number;
  submittedBy: string;
  at: string;
  snapshot: ReleaseSnapshot | null;
};

/** 发布事实：A 标签、ERP 编码与用途映射、来源批次、确认人 —— 写入后不再改 */
export type ReleasePublishRecord = {
  itemId: number;
  requestNo: string;
  materialId: number;
  revisionId: number;
  plmNo: string;
  revisionLabel: string;
  /** ERP 显示名（两表同一口径） */
  erpName: string;
  erpCode: string;
  /**
   * 供应属性（自制/外购/委外）：说"谁来做"，决定组织表十个开关。
   * 旧记录没有独立列时读历史列，等价于供应属性——**不是**料号用途。
   */
  supplyAttribute: string | null;
  /** 兼容字段：与 supplyAttribute 同值（历史列名） */
  materialAttr: string;
  /**
   * 料号用途（MATURITY-01）：验证码 / 生产码 / 试制码 / 正式码 / 单码。
   * 旧发布事实没有记录 → null，不补造。
   */
  codeUsage: string | null;
  codeUsageLabel: string | null;
  codeUsageBasis: string | null;
  prefixExpected: string | null;
  maturity: string | null;
  financialCategory: number | null;
  materialType: string;
  categoryCode: string;
  categoryName: string;
  inventoryClassCode: string;
  inventoryClassName: string;
  businessAttrCode: string;
  businessAttrName: string;
  unitCode: string;
  orgCode: string;
  batchId: number;
  batchNo: string;
  orgFile: string | null;
  confirmedBy: string;
  confirmedAt: string;
  sourceDigest: string;
};

/** 发布待办里"可以发布"的一行（前置已全部满足） */
export type ReleasePublishQueueItem = {
  itemId: number;
  requestNo: string;
  name: string;
  plmNo: string;
  submitCount: number;
  erpCode: string;
  /** ERP 显示名（5/10 类带（试制版）/（正式版）） */
  erpName: string;
   
  financialCategory: number;
  maturity: string | null;
  batchId: number;
  batchNo: string;
  orgFile: string | null;
  /** 供应属性（自制/外购/委外） */
  supplyAttribute: string;
  /** 兼容字段：与 supplyAttribute 同值 */
  materialAttr: string;
  /** 料号用途（MATURITY-01）：label 如「试制码」 */
  codeUsage: string;
  codeUsageLabel: string;
  codeUsageBasis: string;
  materialType: string;
  inventoryClass: string;
  categoryCode: string;
  categoryName: string;
  nextLabel: string;
  approvedAt: string | null;
};

export type ReleasePublishQueue = {
  ready: ReleasePublishQueueItem[];
  notReady: Array<{ itemId: number; name: string; reason: string }>;
};

export type ReleaseItem = {
  itemId: number;
  materialId: number;
  plmNo: string | null;
  name: string;
  revisionId: number;
  revisionLabel: string | null;
  /** 具体修订状态（draft/frozen/published），与审批单 item.status 分开 */
  revisionStatus: string | null;
  /** 当前具体修订自己的成熟度；空值必须显示为缺失，不借父件/历史值 */
  maturity: string | null;
  status: 'submitted' | 'returned' | 'resubmitted' | 'approved' | 'published' | string;
  frozenDigest: string;
  submitCount: number;
  submittedAt: string;
  lastEventAt: string;
  returnedAt: string | null;
  returnedBy: string | null;
  returnReason: string | null;
  approverId: number | null;
  approverName: string | null;
  snapshot: ReleaseSnapshot | null;
  submissions: ReleaseSubmission[];
  events: ReleaseEvent[];
  /** 发布事实；未发布为 null */
  publish: ReleasePublishRecord | null;
  /** 本颗当前的下一步 */
  nextStep: NextStep | null;
  /** 09 联合申请：本条流程类型（父件升版 / 子件首发可不同） */
  flowKind?: 'first' | 'revision';
  /** 09：联合申请角色；普通单料为 null */
  jointRole?: 'root' | 'component' | null;
  /** 09：直接依赖未发布时阻断审批/发布 */
  dependencies?: {
    blocked: boolean;
    waiting: Array<{
      itemId: number | null; materialId: number; plmNo: string | null; name: string;
      revisionId: number; revisionLabel: string | null; status: string;
      requestNo: string | null; paths: string[]; reason: string;
    }>;
    reason: string | null;
  };
  requestNo?: string;
  submittedBy?: string;
};

export type ReleaseRequest = {
  requestId: number;
  requestNo: string;
  status: string;
  submittedAt: string;
  submittedBy: string;
  note: string | null;
  items: ReleaseItem[];
};

export type SubmitResult = {
  duplicate: boolean;
  requestId: number | null;
  /** 整批在同一张申请上才有；跨单时为 null，逐条看 items.requestNo */
  requestNo: string | null;
  items: Array<{
    itemId: number;
    materialId: number;
    revisionId: number;
    status: string;
    digest: string;
    requestNo: string | null;
    action: 'submit' | 'resubmit' | 'duplicate';
    approverName: string | null;
    nextStep: NextStep | null;
  }>;
};

export type RevisionQueueItem = {
  itemId: number; requestNo: string; materialId: number; plmNo: string; name: string;
  revisionId: number; revisionSeq: number; sourceRevisionId: number; sourceLabel: string | null;
  erpCode: string | null; codeUsage: string | null; approvedAt: string | null;
  /** 这次升版是否改变 ERP 输出（改变时必须有核原码记录才会出现在队列） */
  needsRecheck: boolean;
  recheck: {
    id: number; basis: string; checkedBy: string; checkedAt: string;
    erpCode: string; codeUsage: string | null; simulated: boolean;
  } | null;
  erpDiffs: Array<{ field: string; label: string; from: string | null; to: string | null }>;
   
  blockedReason: string | null;
  /** 本颗下一步（发布哪个 A 标签、办理人 NPI） */
  nextStep: NextStep;
};

/** 核原码记录（物料管理员登记，只追加） */
export type ErpRecheckRecord = {
  id: number; itemId: number; result: 'confirmed'; basis: string;
  erpCode: string; codeUsage: string | null; codeUsageLabel: string | null;
  erpAction: string; simulated: boolean; status: 'active' | 'void';
  checkedBy: string; checkedAt: string; voidReason: string | null;
  targetLabel: string; sourceLabel: string | null;
};

/** 「升版核原码」待办的一行 */
export type ErpRecheckQueueItem = {
  itemId: number; requestNo: string; materialId: number; plmNo: string; name: string;
  revisionId: number; sourceRevisionId: number; sourceLabel: string | null; targetLabel: string;
  erpCode: string; codeUsage: string | null; codeUsageLabel: string | null;
  erpIdentityId: number | null; identityStatus: string | null;
  maturity: string | null; financialCategory: number | null;
  diffs: Array<{ field: string; label: string; from: string | null; to: string | null }>;
  approvedAt: string | null; approvedBy: string | null;
  status: 'pending' | 'recorded';
  recheck: ErpRecheckRecord | null;
  history: ErpRecheckRecord[];
  blockedReason: string | null;
  /** 本行可办动作：按条目状态 + 角色权限由服务端算 */
  actions: { canRegister: boolean; canReturn: boolean; canComplete: boolean };
  /** 本颗下一步（确认完成并发布哪个 A 号） */
  nextStep: NextStep;
};

/** 核原码历史（含已发布与已作废） */
export type ErpRecheckHistoryItem = {
  id: number; itemId: number; plmNo: string; name: string;
  erpCode: string; sourceLabel: string | null; targetLabel: string;
  basis: string; checkedBy: string; checkedAt: string;
  status: 'active' | 'void'; voidReason: string | null; simulated: boolean;
};

/** 已导入 ERP 原码的首次发布待办（与升版核原码分开） */
export type LegacyFirstQueueItem = {
  itemId: number;
  requestNo: string;
  materialId: number;
  revisionId: number;
  plmNo: string;
  name: string;
  spec: string | null;
  unit: string;
  maturity: string | null;
  financialCategory: number | null;
  supplyAttribute: string;
  erpCode: string;
  erpIdentityId: number | null;
  identitySource: string | null;
  identityStatus: string | null;
  bindingId: number | null;
  bindingPurpose: string | null;
  bindingEvidenceRef: string | null;
  codeUsage: string | null;
  codeUsageLabel: string | null;
  codeUsageBasis: string | null;
  expectedPrefix: string | null;
  nextLabel: string;
  approvedAt: string | null;
  approvedBy: string | null;
  status: 'ready' | 'blocked';
  blockedReason: string | null;
  actions: { canConfirm: boolean };
  nextStep: NextStep;
};

export type ReleaseTodos = {
  canApprove: boolean;
   
  canConfirm: boolean;
  /** 是否有权核对既有 ERP 码（erp.confirm） */
  canRecheck?: boolean;
  awaitingCount: number;
  awaiting: ReleaseItem[];
  publishQueue: ReleasePublishQueue | null;
  recheckQueue?: ErpRecheckQueueItem[] | null;
  recheckHistory?: ErpRecheckHistoryItem[] | null;
  /** 已导入 ERP 原码的首次发布（物料管理员） */
  legacyFirstQueue?: LegacyFirstQueueItem[] | null;
  revisionQueue: RevisionQueueItem[] | null;
  mine: ReleaseRequest[];
};

export const ITEM_STATUS_LABEL: Record<string, string> = {
  submitted: '审核中（冻结）',
  resubmitted: '重新提交（冻结）',
  returned: '已退回（草稿）',
  approved: '已审通过（待 ERP）',
  published: '已发布（A 标签）',
};

/* ── 09 联合申请 ───────────────────────────────────────────── */

export type JointPath = {
  path: string; parentRevisionId: number; bomLineId: number;
  position: string | null; qty: number; unit: string; depth: number;
};

export type JointNode = {
  revisionId: number; materialId: number; plmNo: string | null; displayNo: string;
  name: string; spec: string | null; revisionLabel: string | null; status: string;
  maturity: string | null; unit: string; depth: number; paths: JointPath[];
  published: boolean;
  /** 已发布子树内的只读明细：不进本申请、不建依赖 */
  readonly: boolean;
  /** 同一已发布版本的子树已在别的路径展开过 */
  detailCollapsed: boolean;
  required: boolean; selectable: boolean; selected: boolean;
  eligible: boolean; reason: string | null; flowKind: 'first' | 'revision';
  otherDraft: { revisionId: number; label: string | null } | null;
  /** 该草稿在某个申请里被退回：只能回原单重提（普通单/联合单引导文案不同） */
  returnedIn: { requestId: number; requestNo: string; itemId: number; kind: 'joint' | 'normal' } | null;
};

export type JointEdge = {
  parentRevisionId: number; childRevisionId: number; bomLineId: number;
  position: string | null; qty: number; unit: string; path: string; depth: number;
  childKind: 'item' | 'published';
  readonly: boolean;
};

export type JointPreview = {
  format: 'rel-joint/v1';
  root: { materialId: number; revisionId: number; displayNo: string; name: string; revisionLabel: string | null };
  nodes: JointNode[];
  edges: JointEdge[];
  selectedRevisionIds: number[];
  requiredDraftRevisionIds: number[];
  blockers: Array<{ revisionId: number | null; message: string }>;
  warnings: string[];
  canSubmit: boolean;
  previewDigest: string;
  summary: {
    nodes: number; drafts: number; published: number; shared: number; maxDepth: number;
    selectedDrafts: number; requiredDrafts: number; readonly: number;
  };
};

export type JointSubmitResult = {
  duplicate: boolean; requestId: number; requestNo: string; flowKind: 'joint';
  items: Array<{
    itemId: number; materialId: number; revisionId: number; status: string;
    digest: string; jointRole: 'root' | 'component'; flowKind: 'first' | 'revision';
    approverName: string | null;
  }>;
  dependencies: number;
};
