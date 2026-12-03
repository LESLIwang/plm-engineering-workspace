export type ApiEnvelope<T> = { data: T };
export type ApiErrorBody = {
  title: string;
  status: number;
  detail: string;
  /**
   * 稳定机器码（409 冲突类必带）。前端分流只认它，不按中文文案正则猜：
   * MATERIAL_VERSION_CONFLICT / BOM_VERSION_CONFLICT / ACL_EPOCH_STALE / BUSINESS_CONFLICT
   */
  code?: string;
  requestId?: string;
  errors?: { field: string; message: string }[];
};

export type ProductStatus = '在研' | '试产中' | '已转产' | '已停产';
export type BatchStatus = '已宣布' | '执行中' | '已关闭';
export type Product = {
  id: number;
  code: string;
  name: string;
  productLine: '轮式' | '立式';
  status: ProductStatus;
  owner: string;
  currentVersionId?: number | null;
  remark?: string | null;
  createdAt: string;
};
export type TrialBatch = {
  id: number;
  batchNo: string;
  productId: number;
  productName?: string;
  trialRound: number;
  plannedOrderDate: string;
  batchStatus: BatchStatus;
  targetQty?: number | null;
};

export type MaterialLifecycle = '草稿' | '流程中' | '发布' | '废止';
export type MaterialLevel = 'A' | 'B' | 'C' | 'D';
export type Maturity = 'T1' | 'T2' | 'T3';

export type MaterialCategory = {
  id: number;
  code: string;
  name: string;
  parentId?: number | null;
  prefix: string;
  digitWidth: number;
  seqStart: number;
  supplyOptions: string;
  sortOrder: number;
  active: number;
  createdAt: string;
  materialCount?: number;
  nextValue?: number | null;
  previewNo?: string;
  totalWidth?: number;
  supplyOptionsList?: string[];
};

export type MaterialRevision = {
  id: number;
  materialId: number;
  seq: number;
  revisionNo: string | null;
  maturity: Maturity | null;
  status: '草稿' | '冻结' | '作废';
  spec: string;
  specAttrs?: string | null;
  changeReason?: string | null;
  createdBy: string;
  createdAt: string;
  releasedBy?: string | null;
  releasedAt?: string | null;
};

export type Material = {
  id: number;
  uid: string;
  materialNo: string | null;
  name: string;
  spec: string;
  categoryId: number;
  categoryName?: string;
  categoryCode?: string;
  prefix?: string;
  supplyOptions?: string;
  level: MaterialLevel;
  supplyType: string;
  unit: string;
  unitPrice?: number | null;
  keyAttributes?: string | null;
  drawingNo?: string | null;
  owner: string;
  lifecycle: MaterialLifecycle;
  createdAt: string;
  updatedAt: string;
  revisions?: MaterialRevision[];
  revisionCount?: number;
  latestRevision?: string | null;
  latestMaturity?: Maturity | null;
  usedInWorking?: number;
  usedInReleased?: number;
};

export type MaterialOption = {
  id: number;
  materialNo: string | null;
  name: string;
  spec: string;
  unit: string;
  drawingNo?: string | null;
  lifecycle: MaterialLifecycle;
};

export type MaterialListResult = { items: Material[]; total: number; page: number; size: number };

/** 发布 / 升版 / 废止前的影响面预览（GET /materials/:id/impact） */
export type MaterialImpact = {
  action: 'publish' | 'revise' | 'obsolete';
  materialNo: string | null;
  name: string;
  lifecycle: string;
  /** 有任何「拦截」级结论时为真，此时确认按钮应置灰 */
  blocked: boolean;
  blocks: { level: '拦截' | '提示'; text: string }[];
  references: { kind: string; label: string; qty: number }[];
  /** 升版 / 发布：引用版本将发生变化或自动跟新的子件 */
  versionChanges: { childNo: string | null; childName: string; from: string; to: string }[];
  /** 升版：没有已发布版本、继承时会丢失的子件 */
  skipped: { childNo: string | null; childName: string }[];
  /** 发布：尚未发布、挡住发布的子件 */
  unpublished?: { childNo: string | null; childName: string }[];
  documents?: number;
  referenceCount?: number;
  firstPublish?: boolean;
  nextVersion?: string;
  fromVersion?: string;
  lines?: number;
  bomLines?: number;
};

export type MaterialAuditEntry = {
  id: number;
  materialId: number;
  revisionId?: number | null;
  field: string;
  oldValue?: string | null;
  newValue?: string | null;
  reason?: string | null;
  actor: string;
  source: string;
  at: string;
};

export type MaterialMaturityRecord = {
  id: number;
  revisionId: number;
  fromMaturity?: Maturity | null;
  toMaturity: Maturity;
  triggerType: '产品级联' | '独立升级';
  triggerMaterialNo?: string | null;
  approver: string;
  approvedAt: string;
  note?: string | null;
};

export type ErpQueueItem = {
  id: number;
  eventNo: string;
  action: string;
  materialUid: string;
  materialNo: string;
  revisionNo?: string | null;
  maturity?: string | null;
  payload: string;
  status: '待录入' | '已录入' | '已忽略' | '失败';
  operator?: string | null;
  createdAt: string;
  syncedAt?: string | null;
  note?: string | null;
  materialName?: string | null;
};

export type BomStatus = '草稿' | '评审中' | '已冻结' | '已发布' | '已作废';
export type BomVersion = {
  id: number;
  code: string;
  productId: number;
  productName?: string;
  productCode?: string;
  track: 'D' | 'T';
  version: string;
  status: BomStatus;
  sourceVersion?: string | null;
  reviewResult?: '通过' | '有条件通过' | '驳回' | null;
  reviewDate?: string | null;
  freezeDate?: string | null;
  releaseDate?: string | null;
  packageNo?: string | null;
  sourceEcn?: string | null;
  remark?: string | null;
  lineCount: number;
  createdAt: string;
  updatedAt: string;
};
export type BomLine = {
  id: number;
  versionId: number;
  parentId?: number | null;
  materialId: number;
  fmNo?: string;
  materialName?: string;
  materialSpec?: string;
  materialNumber?: string | null;
  level: number;
  reference?: string | null;
  qty: number;
  unit: string;
  lossRate: number;
  substituteGroup?: string | null;
  domain: '结构' | '电子' | '软件' | '通用';
  drawingNo?: string | null;
  lastEcn: string;
  specialFlag: boolean;
  remark?: string | null;
  snapshotPackageNo?: string | null;
};
export type BomVersionDetail = BomVersion & { lines: BomLine[]; snapshotLines: BomLine[] };

export type BomCompareChangeType = 'added' | 'removed' | 'changed' | 'unchanged';
export type BomCompareValue = string | number | boolean | null;
export type BomCompareFieldChange = { field: string; label?: string; before: BomCompareValue; after: BomCompareValue };
export type BomCompareItem = {
  key: string; changeType: BomCompareChangeType; path: string; depth: number;
  left: BomLine | null; right: BomLine | null; changes: BomCompareFieldChange[]; note?: string | null;
};
export type BomCompareAmbiguity = {
  key: string; path: string; materialId: number; reference: string | null; reason: string;
  leftLines: BomLine[]; rightLines: BomLine[];
};
export type BomCompareSummary = { added: number; removed: number; changed: number; unchanged: number; ambiguous: number };
export type BomCompareVersionHead = {
  id: number; version: string; track: 'D' | 'T'; status: BomStatus;
  productId?: number; productCode?: string; productName?: string; packageNo?: string | null; releaseDate?: string | null;
};
export type BomCompareResult = {
  left: BomCompareVersionHead; right: BomCompareVersionHead; items: BomCompareItem[];
  ambiguities: BomCompareAmbiguity[]; summary: BomCompareSummary; limitations?: string[];
};
export type BomCompareCandidate = { id: number; label: string; productId?: number; version?: string; track?: 'D' | 'T'; status?: BomStatus; packageNo?: string | null };
export type BomCompareFilter = { changesOnly?: boolean; types?: readonly BomCompareChangeType[] };

export type MaterialWhereUsedEntry = {
  id: string; materialId: number; productCode?: string; productName?: string;
  bomVersionId: number; version: string; track?: 'D' | 'T'; status: BomStatus;
  packageNo?: string | null; releaseDate?: string | null; source: 'released' | 'working';
  lineId: number; parentFmNo?: string | null; parentName?: string | null;
  qty: number; unit?: string; reference?: string | null; path?: string | null;
};

export type SwitchStatus = '待审批' | '已通过' | '已执行' | '已撤销' | '已回退' | '已关闭';
export type SwitchEvent = {
  id: number;
  switchNo: string;
  materialId: number;
  fmNo?: string;
  materialName?: string;
  fromNumber: string;
  toNumber: string;
  triggerType: '设计定版切换' | '试产启动切换' | '量产切换';
  plannedTriggerDate: string;
  bomVersionId?: number | null;
  batchId?: number | null;
  applicant: string;
  technicalApprover: string;
  technicalResult?: '通过' | '驳回' | null;
  purchaseResult?: '通过' | '驳回' | null;
  deliveryResult?: '通过' | '驳回' | null;
  inventorySnapshot?: string | null;
  supplySnapshot?: string | null;
  disposalStrategy: '消耗尽切换' | '时点切换' | '混合';
  status: SwitchStatus;
  executionDate?: string | null;
  secondChecker?: string | null;
  checkResult?: string | null;
  closedAt?: string | null;
  rollbackOfId?: number | null;
  remark?: string | null;
  createdAt: string;
};

export type ReleaseStatus = '待发放' | '待确认' | '已确认' | '已作废' | '已超期';
export type Release = {
  id: number;
  releaseNo: string;
  releaseType: '首次发放' | '变更发放' | '作废发放' | '回收发放';
  objectType: '清单版本' | '图纸' | '规格书' | '物料数据';
  objectCode: string;
  objectVersion: string;
  bomVersionId?: number | null;
  packageNo?: string | null;
  recipients: string;
  confidentiality: '公开' | '内部' | '保密';
  effectiveDate: string;
  supersedes?: string | null;
  issuer: string;
  channel?: '邮件' | 'IM' | '系统' | null;
  evidence?: string | null;
  confirmer?: string | null;
  confirmedAt?: string | null;
  recycleOld: boolean;
  status: ReleaseStatus;
  createdAt: string;
};

export type EcnStatus = '草稿' | '审批中' | '已生效' | '已关闭' | '已驳回';
export type Ecn = {
  id: number;
  ecnNo: string;
  changeType: '清单变更' | '物料切换' | '文档变更' | '替代引入' | '勘误';
  level: '一级重大' | '二级一般' | '三级紧急' | '四级勘误';
  reason: string;
  content: string;
  materialIds: number[];
  oldVersion: string;
  newVersion?: string | null;
  impact?: string | null;
  approvalRecord: string;
  plannedEffectiveDate: string;
  actualEffectiveDate?: string | null;
  trialBatchNo?: string | null;
  switchId?: number | null;
  status: EcnStatus;
  closureChecks: string[];
  createdAt: string;
  updatedAt: string;
};

export type Deviation = {
  id: number;
  deviationNo: string;
  batchId: number;
  batchNo?: string;
  bomVersionId: number;
  packageNo?: string | null;
  snapshotLineId: number;
  materialId?: number;
  fmNo?: string | null;
  materialName?: string;
  deviationType: '特采' | '让步接收' | '手工工序' | '临时替代';
  content: string;
  reason: string;
  qty: number;
  approvers: string;
  disposition?: '纳入正式清单' | '回退' | '继续临时' | null;
  linkEcn?: string | null;
  expiryDate?: string | null;
  status: '已登记' | '试产中' | '已处置' | '已失效';
  remark?: string | null;
  createdAt: string;
};

export type LibraryFolder = { id: number; parentId: number | null; name: string; createdAt: string; directDocumentCount: number };

export type ControlledDocument = {
  id: number;
  documentNo: string;
  name: string;
  documentType: '图纸' | '规格书' | '工艺文件' | '评审记录' | '其他';
  version: string;
  materialId?: number | null;
  folderId?: number | null;
  fmNo?: string | null;
  fileName: string;
  fileSize: number;
  mimeType: string;
  status: '草稿' | '已发布' | '已作废';
  owner: string;
  createdAt: string;
};

export type Dashboard = {
  metrics: {
    materials: number;
    releasedBoms: number;
    pendingSwitches: number;
    pendingReleases: number;
    openEcns: number;
    openDeviations: number;
  };
  recentBoms: BomVersion[];
  urgentItems: { id: string; type: string; title: string; detail: string; severity: '高' | '中' | '低'; link: string }[];
  weekly: { label: string; value: number; total: number }[];
  controlRate: { label: string; value: number }[];
};

export type FridayCheck = {
  id: string;
  title: string;
  detail: string;
  count: number;
  status: '通过' | '待处理';
  link: string;
};

/** 物料 Excel 导入：单行校验结果（values 为规范化后的中文表头字段） */
export type MaterialImportRow = {
  rowNo: number;
  values: Record<string, string | undefined>;
  errors: string[];
  duplicate: boolean;
  /** 这一行缺「是否为固定资产」（旧模板或该格为空） */
  assetMissing?: boolean;
  /** 解析出的资产标记：0 否 / 1 是；缺省表示没有值 */
  is_fixed_asset?: 0 | 1;
  /** 研发填写模板专用：服务端推导出的结果，用于提交前回显 */
  derived?: {
    categoryLabel: string;
    financialCategory: string;
    materialType: string;
    typeGuessed: boolean;
    controlLevel: string;
    unit: string;
  };
};

export type MaterialImportPreview = {
  rows: MaterialImportRow[];
  summary: { total: number; importable: number; invalid: number; duplicate: number; asset_missing?: number };
  /** research = 研发填写模板（含推导）；ledger = 主数据模板（填 ID） */
  template?: 'research' | 'ledger';
  /** 整张表有没有资产列（旧模板没有） */
  asset_column_present?: boolean;
  /**
   * 缺资产的行：不是错误（旧模板照样能导），但提交前必须显式确认"这批按非固定资产写"。
   * 每次提交都要重新确认，不存在一次点过永久放行。
   */
  asset?: { missing_rows: number[]; needs_confirm: boolean };
};

export type MaterialImportResult = {
  created: number;
  updated: number;
  numbered: number;
  skipped: number;
  imported: number;
  /** 本次按"非固定资产"写入的行数（提交时已确认） */
  asset_defaulted?: number;
   
  folder_id?: number;
  project_id?: number;
  ref_ids?: number[];
  request_id?: string;
  replayed?: boolean;
};

 
export type ManagedFolderCandidate = {
  folder_id: number;
  name: string;
  /** 展示用路径，如「探海一号 / 结构件 / 机加工件」 */
  path: string;
  project_id: number;
  project_name: string;
};

export type ManagedFolderResponse = {
   
  policy: 'compat' | 'require';
  items: ManagedFolderCandidate[];
};

/** 当前登录用户：权限由后端按角色算出，前端只做显示控制 */
export type SessionUser = {
  id: number;
  username: string;
  displayName: string;
  isAdmin: boolean;
  mustChangePassword: boolean;
  roleCode: string;
  roleName: string;
  homeAudience?: string;
  permissions: string[];
};

export type AccountUser = {
  id: number;
  username: string;
  displayName: string;
  status: '启用' | '停用';
  isAdmin: number | boolean;
  mustChangePassword: number | boolean;
  createdAt: string;
  lastLoginAt?: string | null;
  roleCode: string;
  roleName: string;
  roleId: number;
};

export type AccountRole = {
  id: number;
  code: string;
  name: string;
  description?: string | null;
  builtin: number;
  permissionCount: number;
  permissions: Array<{ code: string; name: string; module: string; action: string }>;
};

export type AccountPermission = { id: number; code: string; name: string; module: string; action: string };

/** 系统自检：数据位置、各表记录数、备份状况 */
export type DataInfo = {
  dataDir: string;
  databasePath: string;
  databaseBytes: number;
  walBytes: number;
  uploadDir: string;
  backupDir: string;
  backupCount: number;
  backups: Array<{ name: string; bytes: number; at: string }>;
  lastBackupAt: string | null;
  fullBackupCount?: number;
  fullBackups?: Array<{ dir: string; name: string; at: string; bytes: number }>;
  lastFullBackupAt?: string | null;
  schemaVersion: number;
  schemaUpdatedAt: string | null;
  counts: {
    materials: number;
    revisions: number;
    products: number;
    bomVersions: number;
    documents: number;
    users: number;
    audit: number;
  };
  sequences: Array<{ name: string; prefix: string; nextValue: number }>;
};

/** 物料级 BOM 的一行：钉住子件的具体版本 */
export type MaterialBomLine = {
  id: number;
  revisionId: number;
  parentId: number | null;
  childMaterialId: number;
  childRevisionId: number;
  level: number;
  reference: string | null;
  qty: number;
  unit: string;
  lossRate: number;
  substituteGroup: string | null;
  domain: string | null;
  drawingNo: string | null;
  lastEcn: string;
  specialFlag: number;
  remark: string | null;
  materialNo: string | null;
  childName: string;
  childSpec: string;
  childRevisionNo: string | null;
  childMaturity: string | null;
  childLifecycle: string;
   
  childLabel: string;
  /** 该子件已有比本行更新的发布版本（仅编辑态会判定） */
  outdated: boolean;
  latestRevisionId: number | null;
  latestRevisionNo: string | null;
  latestRevisionMaturity: string | null;
};

export type MaterialBomTree = {
  revision: {
    id: number;
    materialId: number;
    materialNo: string | null;
    materialName: string;
    revisionNo: string | null;
    maturity: string | null;
    status: string;
  };
  editable: boolean;
  lines: MaterialBomLine[];
  /** 存在更新版本的子件数量（仅编辑态统计） */
  outdatedCount?: number;
};

/** 物料级 BOM 对照：单个字段变化 */
export type MaterialBomFieldChange = {
  field: string;
  label: string;
  before: string | number | null;
  after: string | number | null;
};

export type MaterialBomCompareItem = {
  key: string;
  changeType: 'added' | 'removed' | 'changed' | 'same';
  path: string;
  depth: number;
  left: MaterialBomLine | null;
  right: MaterialBomLine | null;
  changes: MaterialBomFieldChange[];
  /** 只是子件版本换版，其余属性未变 */
  versionOnly: boolean;
  note?: string;
};

export type MaterialBomCompareResult = {
  left: { revisionId: number; revisionNo: string | null; maturity: string | null; materialNo: string | null; materialName: string };
  right: { revisionId: number; revisionNo: string | null; maturity: string | null; materialNo: string | null; materialName: string };
  items: MaterialBomCompareItem[];
  summary: {
    added: number;
    removed: number;
    changed: number;
    same: number;
    versionChanged: number;
    leftLines: number;
    rightLines: number;
  };
  ambiguities: Array<{ parentPath: string; material: string; message: string }>;
};
