import { api } from '../../api';

export type Area = 'rd' | 'purchase';

export type VersionNode = {
  revisionId: number;
  revisionSeq: number;
  revisionLabel: string | null;
  status: 'draft' | 'frozen' | 'published' | string;
  maturity: string | null;
  name: string;
  spec: string;
  unit: string;
  supply: string;
  abc: string;
  lockVersion: number;
  categoryPath: string | null;
  updatedAt: string;
  /** 生产执行版标识：current=当前试产，history=历史试产，null=与生产码无关 */
  productionRole?: 'current' | 'history' | null;
  /** 生效/转历史时间 */
  productionSince?: string | null;
  /** 本版对应的启用 ERP 码；current=当前用途，history=历史用途，null=本版无该用途码 */
  erpCodes?: {
    validation: { code: string; label: string; role: 'current' | 'history' } | null;
    production: { code: string; label: string; role: 'current' | 'history' } | null;
  };
  editable: boolean;
  creator: string;
  maintainer: string;
  isMaintainer: boolean;
  fileCount: number;
  fileLimit: number;
  overLimit: boolean;
  capabilities: MaterialCapabilities;
  areas: Array<{
    area: Area; label: string; fileCount: number; locked: boolean;
    read: boolean; preview: boolean; download: boolean; edit: boolean; reason: string | null;
  }>;
};

export type MaterialCapabilities = {
  read: boolean;
  preview: boolean;
  download: boolean;
  edit: boolean;
  bomExport: boolean;
};

export type AreaRight = {
  /** 旧字段，与 read 同值；保留到所有抽屉调用方迁移完成。 */
  visible: boolean;
  read: boolean;
  preview: boolean;
  download: boolean;
  edit: boolean;
  reason: string | null;
};

export type ContentRights = {
  role: 'rd' | 'purchase' | 'general';
  isOwner: boolean;
  hasGrant: boolean;
  areas: Record<Area, AreaRight>;
  capabilities: MaterialCapabilities;
  reason: string | null;
};

export type WorkspaceNode =
  | { kind: 'bom'; name: string; available: boolean; readable?: boolean; gap?: string; count: number }
  | { kind: 'parents'; name: string; available: boolean; readable?: boolean; gap?: string; count: number }
  | { kind: 'folder'; id: number; name: string; system: boolean; area?: Area; fileCount: number; folderCount: number; locked?: boolean; reason?: string }
  | {
      kind: 'file'; id: number; name: string; size: number; mime: string; uploader: string; uploadedAt: string; sha256: string;
      capabilities: Pick<MaterialCapabilities, 'read' | 'preview' | 'download' | 'edit'>;
    };

export type TransferItem = { kind: 'folder' | 'file'; id: number };

 
export type VersionLimit = {
  limitLabel: string;
  currentLabel: string | null;
  nextLabel: string | null;
  reached: boolean;
  message: string | null;
};

export type TransferResult = {
  mode: 'copy' | 'cut';
  area: Area;
  targetFolderId: number;
  requested: number;
  folders: number;
  files: number;
  items: Array<{ kind: 'folder' | 'file'; id: number; name: string; newId?: number; folders?: number; files?: number }>;
};

export const materialFolderApi = {
  versions: (materialId: number) =>
    api.get<{
      material: { materialId: number; plmNo: string; displayNo: string; status: string; engineeringTypeId: string; financialCategory: number; creator: string; maintainer: string; createdAt: string; versionLimit: VersionLimit };
      productionPointerRevisionId: number | null;
      versions: VersionNode[];
    }>(
      `/md/v2/materials/${materialId}/versions`,
    ),

  /** 具体版本当前有效 ERP 身份；只读，权限与物料详情同源 */
  erpIdentity: (materialId: number, revisionId: number, signal?: AbortSignal) =>
    api.get<RevisionErpIdentityView>(
      `/md/v2/materials/${materialId}/versions/${revisionId}/erp-identity`,
      { signal },
    ),

  /** 当前卡片专用的轻量变更标记；变化后才重读完整身份。 */
  erpIdentityChange: (materialId: number, revisionId: number, signal?: AbortSignal) =>
    api.get<{ token: string }>(
      `/md/v2/materials/${materialId}/versions/${revisionId}/erp-identity/change`,
      { signal },
    ),

  children: (materialId: number, revisionId: number, params: { area?: Area; folderId?: number | null }) => {
    const search = new URLSearchParams();
    if (params.area) search.set('area', params.area);
    if (params.folderId !== undefined && params.folderId !== null) search.set('folderId', String(params.folderId));
    const suffix = search.toString() ? `?${search.toString()}` : '';
    return api.get<{
      revision: { id: number; status: string; created_by: string };
      nodes: WorkspaceNode[]; fileCount: number; fileLimit: number; remaining: number; overLimit: boolean;
      rights: ContentRights; capabilities: MaterialCapabilities;
      quota: { used: number; limit: number; remaining: number; overLimit: boolean };
    }>(
      `/md/v2/materials/${materialId}/versions/${revisionId}/children${suffix}`,
    );
  },

  createFolder: (materialId: number, revisionId: number, body: { area: Area; parentId: number | null; name: string }) =>
    api.post<{ id: number; name: string }>(`/md/v2/materials/${materialId}/versions/${revisionId}/folders`, body),

  upload: (materialId: number, revisionId: number, input: { area: Area; folderId: number | null; file: File }) => {
    const body = new FormData();
    body.append('area', input.area);
    if (input.folderId !== null) body.append('folderId', String(input.folderId));
    body.append('file', input.file);
    return api.upload<{ id: number; name: string; sha256: string }>(
      `/md/v2/materials/${materialId}/versions/${revisionId}/files`, body,
    );
  },

  downloadUrl: (materialId: number, revisionId: number, fileId: number) =>
    // download() 会自己拼 /api 前缀，这里只给路径
    `/md/v2/materials/${materialId}/versions/${revisionId}/files/${fileId}/download`,

  /** 只读派生预览：内容由服务端按当前读取权生成。 */
  filePreview: (materialId: number, revisionId: number, fileId: number) =>
    api.get<FilePreview>(`/md/v2/materials/${materialId}/versions/${revisionId}/files/${fileId}/preview`),

  /** 仅在服务端明确 inlineOriginal=true 时使用；raw 路由会再次核下载权。 */
  filePreviewRawUrl: (materialId: number, revisionId: number, fileId: number) =>
    `/api/md/v2/materials/${materialId}/versions/${revisionId}/files/${fileId}/preview/raw`,

  /** M-预览使用：只读派生授权，不返回服务器路径或原件字节。 */
  previewAccess: (materialId: number, revisionId: number, fileId: number) =>
    api.get<{
      area: Area; name: string; mime: string; size: number; sha256: string;
      uploader: string; uploadedAt: string; readOnly: true; previewOnly: true; originalDownload: boolean;
    }>(`/md/v2/materials/${materialId}/versions/${revisionId}/files/${fileId}/preview-access`),

   
  revise: (materialId: number) =>
    api.post<CreateDraftOutcome>(`/md/v2/materials/${materialId}/revisions/draft`, {}),

  /** 保存草稿基础信息：只允许规格等版本字段；名称/单位/供应属性由服务端锁定 */
  saveDraft: (materialId: number, revisionId: number, body: SaveDraftInput) =>
    api.patch<SaveDraftResult>(`/md/v2/materials/${materialId}/versions/${revisionId}`, body),

  /** 升版专用 BOM 视图：带入结果、子件版本差异、已有决策 */
  bomCarry: (materialId: number, revisionId: number) =>
    api.get<BomCarryView>(`/md/v2/materials/${materialId}/versions/${revisionId}/bom-carry`),

  /** 逐行确认：跟随最新（默认）或保留历史版（reason 必填） */
  decideBom: (materialId: number, revisionId: number, body: { lineId: number; decision: 'use-latest' | 'keep-history'; revisionId?: number; reason?: string }) =>
    api.post<BomCarryRow>(`/md/v2/materials/${materialId}/versions/${revisionId}/bom-decisions`, body),

  /** 草稿字段差异与交接记录（后段 ERP 分流依据） */
  fieldChanges: (materialId: number, revisionId: number) =>
    api.get<FieldChangeView>(`/md/v2/materials/${materialId}/versions/${revisionId}/field-changes`),

  /** 维护人移交：由有交接权的人指定接收人（不是接收人自助接管） */
  handoverRecipients: (materialId: number) =>
    api.get<{maintainer: string; recipients: Array<{username: string; displayName: string}>}>(
      `/md/v2/materials/${materialId}/maintainer/recipients`),
  handover: (materialId: number, toUsername: string, reason: string, expectedMaintainer?: string) =>
    api.post<{
      materialId: number; creator: string; from: string; to: string; reason: string;
      already: boolean; scope: { homeRefFolderId: number; homeInboxFolderId: number } & Record<string, unknown>;
    }>(
      `/md/v2/materials/${materialId}/maintainer`, { toUsername, reason, expectedMaintainer },
    ),

  maintainer: (materialId: number) =>
    api.get<{ materialId: number; creator: string; maintainer: string; history: Array<{ from: string; to: string; assignedBy: string; reason: string; createdAt: string }> }>(
      `/md/v2/materials/${materialId}/maintainer`,
    ),

  bom: (materialId: number, revisionId: number) =>
    api.get<{ available: boolean; rows: BomRow[]; gap?: string }>(`/md/v2/materials/${materialId}/versions/${revisionId}/bom`),

  parents: (materialId: number, revisionId: number) =>
    api.get<{ available: boolean; rows: ParentRow[]; gap?: string }>(`/md/v2/materials/${materialId}/versions/${revisionId}/parents`),

  /* ---- BOM 行新增（位号选填） ---- */
  bomCandidates: (materialId: number, revisionId: number, keyword: string) =>
    api.get<{ revisionId: number; items: BomChildOption[]; total: number }>(
      `/md/v2/materials/${materialId}/versions/${revisionId}/bom-candidates?keyword=${encodeURIComponent(keyword)}`,
    ),

  addBomLine: (
    materialId: number, revisionId: number,
    body: { childRevisionId: number; qty: number; unit?: string | null; position?: string | null },
  ) => api.post<{ id: number; childRevisionId: number; position: string | null; qty: number; unit: string }>(
    `/md/v2/materials/${materialId}/versions/${revisionId}/bom-lines`, body,
  ),

  /** 发布前六项检查（草稿；已发布版本返回 applicable=false） */
  bomCheck: (materialId: number, revisionId: number) =>
    api.get<BomCheckView>(`/md/v2/materials/${materialId}/versions/${revisionId}/bom-check`),

  /** 草稿行整改：读一行上下文（当前版本 + 可选已发布版本/该子件当前草稿） */
  bomLineOptions: (materialId: number, revisionId: number, lineId: number) =>
    api.get<BomLineContext>(`/md/v2/materials/${materialId}/versions/${revisionId}/bom-lines/${lineId}/options`),

  /** 草稿行整改：改数量/单位/位号（位号选填，空串存 NULL） */
  updateBomLine: (
    materialId: number, revisionId: number, lineId: number,
    body: { qty?: number; position?: string | null; unit?: string | null },
  ) => api.patch<{ id: number; qty: number; unit: string; position: string | null }>(
    `/md/v2/materials/${materialId}/versions/${revisionId}/bom-lines/${lineId}`, body,
  ),

  /** 草稿行整改：删除该行（只删当前草稿，旧父版不动） */
  deleteBomLine: (materialId: number, revisionId: number, lineId: number) =>
    api.delete<{ id: number; plmNo: string; displayNo: string; revisionLabel: string | null }>(
      `/md/v2/materials/${materialId}/versions/${revisionId}/bom-lines/${lineId}`,
    ),

  /** 草稿行整改：换版/换料（必须显式给已发布版或当前草稿；不自动替换） */
  switchBomLine: (
    materialId: number, revisionId: number, lineId: number,
    body: { childRevisionId: number; reason?: string | null },
  ) => api.post<{
    lineId: number; childRevisionId: number; childMaterialId: number; childPlmNo: string | null; childDisplayNo: string;
    childRevisionLabel: string | null; targetStatus: 'draft' | 'published';
    materialChanged: boolean; usingHistory: boolean; unit: string;
  }>(`/md/v2/materials/${materialId}/versions/${revisionId}/bom-lines/${lineId}/switch`, body),

   
  resolveBomCodes: (materialId: number, revisionId: number, codes: string[]) =>
    api.post<{ revisionId: number; items: BomResolveItem[]; summary: { total: number; ok: number; errors: number; needChoice: number } }>(
      `/md/v2/materials/${materialId}/versions/${revisionId}/bom-lines/resolve`, { codes },
    ),

   
  addBomLinesBatch: (materialId: number, revisionId: number, body: { requestId: string; lines: BomBatchLineInput[] }) =>
    api.post<BomBatchResult>(`/md/v2/materials/${materialId}/versions/${revisionId}/bom-lines/batch`, body),

   
  /** 预览（只读计算；阻碍随 data.blockers 返回） */
  erpListPreview: (materialId: number, revisionId: number, body: ErpListInput) =>
    api.post<ErpListView>(`/md/v2/materials/${materialId}/versions/${revisionId}/erp-list/preview`, body),

  /** 下载 xlsx（演练格式；服务端重算，不信任前端预览） */
  erpListExportUrl: (materialId: number, revisionId: number) =>
    `/md/v2/materials/${materialId}/versions/${revisionId}/erp-list/export`,

  /** 金蝶 BOM 模板（pdm_mftbom 236 字段）预览/导出；与 ERP 模板同一授权口径 */
  kingdeeBomPreview: (materialId: number, revisionId: number) =>
    api.post<KingdeeBomView>(`/md/v2/materials/${materialId}/versions/${revisionId}/erp-list/preview`, { format: 'kingdee' }),
  kingdeeBomExportUrl: (materialId: number, revisionId: number) =>
    `/md/v2/materials/${materialId}/versions/${revisionId}/erp-list/export`,

  /** 双格式：层级表预览/导出（讲解用；与 ERP 模板同一授权口径） */
  bomHierarchyPreview: (materialId: number, revisionId: number) =>
    api.post<BomHierarchyView>(`/md/v2/materials/${materialId}/versions/${revisionId}/erp-list/preview`, { format: 'hierarchy' }),
  bomHierarchyExportUrl: (materialId: number, revisionId: number) =>
    `/md/v2/materials/${materialId}/versions/${revisionId}/erp-list/export`,

   
  erpPlans: (materialId: number, revisionId: number) =>
    api.get<{ revisionId: number; items: ErpPlanSummary[] }>(
      `/md/v2/materials/${materialId}/versions/${revisionId}/erp-list/plans`,
    ),
  erpPlan: (materialId: number, revisionId: number, planId: number) =>
    api.get<ErpPlanSummary & { decisions: Record<string, ErpListDecision>; historyReasons: Record<string, string> }>(
      `/md/v2/materials/${materialId}/versions/${revisionId}/erp-list/plans/${planId}`,
    ),
  erpSavePlan: (materialId: number, revisionId: number, body: ErpListInput & { note?: string }) =>
    api.post<{ plan: ErpPlanSummary; created: boolean }>(
      `/md/v2/materials/${materialId}/versions/${revisionId}/erp-list/plans`, body,
    ),

   
  erpExports: (materialId: number, revisionId: number) =>
    api.get<{ revisionId: number; items: ErpExportSummary[] }>(
      `/md/v2/materials/${materialId}/versions/${revisionId}/erp-list/exports`,
    ),
  erpExportUrl: (materialId: number, revisionId: number, exportId: number) =>
    `/md/v2/materials/${materialId}/versions/${revisionId}/erp-list/exports/${exportId}/download`,

  /* ---- 草稿整理（仅普通子目录与文件；固定区域与冻结版本由服务端拒绝） ---- */
  /**
   * 批量复制 / 剪切：一次提交整批源项，服务端统一校验后单事务执行。
   * `targetFolderId: null` 表示当前资料区根目录。
   */
  transfer: (materialId: number, revisionId: number, body: { mode: 'copy' | 'cut'; targetFolderId: number | null; items: TransferItem[] }) =>
    api.post<TransferResult>(`/md/v2/materials/${materialId}/versions/${revisionId}/transfer`, body),

  renameFolder: (materialId: number, revisionId: number, folderId: number, name: string) =>
    api.post<{ id: number; name: string }>(`/md/v2/materials/${materialId}/versions/${revisionId}/folders/${folderId}/rename`, { name }),

  moveFolder: (materialId: number, revisionId: number, folderId: number, parentId: number | null) =>
    api.post<{ id: number; parentId: number | null }>(`/md/v2/materials/${materialId}/versions/${revisionId}/folders/${folderId}/move`, { parentId }),

  deleteFolder: (materialId: number, revisionId: number, folderId: number) =>
    api.delete<{ deleted: true }>(`/md/v2/materials/${materialId}/versions/${revisionId}/folders/${folderId}`),

  renameFile: (materialId: number, revisionId: number, fileId: number, name: string) =>
    api.post<{ id: number; name: string }>(`/md/v2/materials/${materialId}/versions/${revisionId}/files/${fileId}/rename`, { name }),

  /** 复制普通子目录：复制结构 + 引用原内容（服务端拒绝固定区域、冻结版本与超限） */
  copyFolder: (materialId: number, revisionId: number, folderId: number, parentId: number | null) =>
    api.post<{ id: number; name: string; folders: number; files: number }>(`/md/v2/materials/${materialId}/versions/${revisionId}/folders/${folderId}/copy`, { parentId }),

  moveFile: (materialId: number, revisionId: number, fileId: number, folderId: number | null) =>
    api.post<{ id: number; folderId: number }>(`/md/v2/materials/${materialId}/versions/${revisionId}/files/${fileId}/move`, { folderId }),

  copyFile: (materialId: number, revisionId: number, fileId: number, folderId: number | null) =>
    api.post<{ id: number }>(`/md/v2/materials/${materialId}/versions/${revisionId}/files/${fileId}/copy`, { folderId }),

  deleteFile: (materialId: number, revisionId: number, fileId: number) =>
    api.delete<{ deleted: true }>(`/md/v2/materials/${materialId}/versions/${revisionId}/files/${fileId}`),
};

export type DraftRevision = {
  revisionId: number; revisionSeq: number; revisionLabel: null; status: 'draft';
  maturity: string | null; spec: string; name: string; unit: string; supply: string; abc: string;
  sourceRevisionId: number; lockVersion: number; updatedAt: string;
  areas: { rd: 0; purchase: 0 };
  areasCleared: ['rd', 'purchase'];
};

export type CreateDraftOutcome = {
  reused: boolean; materialId: number; plmNo: string;
  owner: string | null; canContinue: boolean;
  draft: DraftRevision;
  source: { revisionId: number; revisionSeq: number; revisionLabel: string | null } | null;
  bom: { total: number; changed: number; unavailable: number } | null;
  notes: string[];
};

export type SaveDraftInput = {
  spec?: string;
  supply?: string;
  abc?: string;
  priceText?: string | null;
  drawingNo?: string | null;
  drawingVer?: string | null;
  brand?: string | null;
  legacyCode?: string | null;
  remark?: string | null;
  expectedRevision?: number;
};

export type FieldChange = { field: string; oldValue: string | null; newValue: string | null; erpImpact: boolean };

export type SaveDraftResult = {
  revisionId: number; spec: string; specKey: string; lockVersion: number; updatedAt: string;
  changes: FieldChange[];
  locked: Array<{ field: string; label: string; note: string }>;
};

export type FieldChangeView = {
  revisionId: number;
  /** 无内容授权：不返回明细，只给原因 */
  restricted?: boolean;
  blockedReason?: string | null;
  changes: Array<{ field: string; oldValue: string | null; newValue: string | null; erpImpact: boolean; changedBy: string; changedAt: string }>;
  handovers: Array<{ from: string; to: string; reason: string; createdAt: string }>;
};

export type BomCarryRow = {
  lineId: number; position: string | null; qty: number; unit: string;
  childMaterialId: number;
  /** 永久号原值；旧料为 null。界面显示请用 childDisplayNo */
  childPlmNo: string | null;
  /** 展示用物料号（稳定身份=永久号；旧料=有效旧号；无号=未发号） */
  childDisplayNo: string;
  childName: string;
  chosen: { revisionId: number; label: string | null; status: string; spec: string };
  pinned: { revisionId: number; label: string | null; status: string; spec: string } | null;
  candidate: { revisionId: number; label: string | null; status: string; spec: string } | null;
  hasDifference: boolean; usingHistory: boolean;
  decision: 'use-latest' | 'keep-history' | 'unavailable' | null;
  reason: string | null; decidedBy: string | null; decidedAt: string | null;
  childStatus: string;
  defaultBlockedReason: string | null;
  choices: Array<{ revisionId: number; label: string | null; spec: string; status: string; usable: boolean }>;
};

export type BomCarryView = {
  revisionId: number; available: boolean;
  /** 无内容授权：不返回任何子件行，只给原因 */
  restricted?: boolean;
  blockedReason?: string | null;
  rows: BomCarryRow[];
  summary: { total: number; diff: number; keptHistory: number; unavailable: number };
  note: string;
};

export type BomAvailabilityCode =
  | 'ok' | 'child_deleted' | 'child_disabled' | 'child_scrapped' | 'revision_not_published';

/** 一行能否进入新发布；不可用时 reason 直接显示（D5/D6，不自动替换） */
export type BomAvailability = { usable: boolean; code: BomAvailabilityCode; reason: string | null };

export type BomRow = {
  id: number; position: string | null; qty: number; unit: string;
  childMaterialId: number;
  /** 永久号原值；旧料为 null。界面显示请用 childDisplayNo */
  childPlmNo: string | null;
  /** 展示用物料号（稳定身份=永久号；旧料=有效旧号；无号=未发号） */
  childDisplayNo: string;
  childRevisionId: number;
  childRevisionLabel: string | null; childStatus: string; childMaturity?: string | null; childName: string;
  /** 该确切版本的规格快照（旧版行不用物料当前规格） */
  childSpec: string | null;
  availability: BomAvailability;
};

/** 发布前六项检查：规则码、逐行原因、路径 */
export type BomRuleCode =
  | 'child_no_code' | 'child_unavailable' | 'qty_invalid'
  | 'unit_mismatch' | 'cycle' | 'duplicate_child';

export type BomRuleIssue = {
  lineId: number; ordinal: number; position: string | null;
  plmNo: string; name: string; rule: BomRuleCode; ruleLabel: string; code: string;
  reason: string; path?: string;
};

export type BomCheckView = {
  revisionId: number; applicable: boolean; passed: boolean;
  issues: BomRuleIssue[];
  summary: { total: number; passed: boolean; byRule: Record<BomRuleCode, number> };
  note: string;
};

/** 草稿行整改：当前版本 + 该子件全部已发布版本与当前草稿 */
export type BomLineContext = {
  lineId: number; childMaterialId: number;
  /** 永久号原值；旧料为 null。界面显示请用 childDisplayNo */
  childPlmNo: string | null;
  /** 展示用物料号（稳定身份=永久号；旧料=有效旧号；无号=未发号） */
  childDisplayNo: string;
  childName: string;
  /** 该确切版本的规格快照 */
  childSpec: string | null;
  childRevisionId: number; childRevisionLabel: string | null;
  position: string | null; qty: number; unit: string;
  materialUsable: boolean; materialReason: string | null;
  availability: BomAvailability;
  ruleIssues: BomRuleIssue[];
  versions: Array<{
    revisionId: number; label: string | null; spec: string; unit: string;
    revisionSeq: number; status?: 'draft' | 'published'; latest: boolean; usable: boolean;
  }>;
};

export type BomChildOption = {
  materialId: number; plmNo: string | null;
  /** 展示用物料号（旧料显示有效旧号；无号显示“未发号”） */
  displayNo: string;
  name: string; spec: string | null;
  revisions: Array<{ id: number; label: string | null; maturity: string | null; unit: string; status: 'draft' | 'published' | 'frozen' }>;
  /** 本父版本已经引用过这颗子件物料：界面置灰，服务端也会拒 */
  inBom: boolean;
};

 

export type BomResolveStatus = 'ok' | 'empty' | 'not_found' | 'self' | 'disabled' | 'no_published' | 'in_bom' | 'forbidden';

export type BomResolveItem = {
  index: number;
  code: string;
  status: BomResolveStatus;
  reason?: string;
  materialId?: number;
  plmNo?: string | null;
  /** 展示用物料号（旧料=有效旧号；无号=未发号） */
  displayNo?: string;
  name?: string;
  spec?: string | null;
  revisions: Array<{ id: number; label: string | null; maturity: string | null; unit: string; status?: 'draft' | 'published' | 'frozen' }>;
  inBom?: boolean;
};

export type BomBatchLineInput = {
  code?: string;
  childRevisionId?: number;
  qty?: number;
  unit?: string | null;
  position?: string | null;
};

export type BomBatchResult = {
  ok: boolean;
  replayed?: boolean;
  created: Array<{ id: number; index: number; code: string; plmNo: string | null; displayNo: string; revisionLabel: string | null; position: string | null; qty: number; unit: string }>;
  errors: Array<{ index: number; code: string; reason: string; candidates?: Array<{ id: number; label: string | null; maturity: string | null; unit: string }> }>;
};

export type ParentRow = {
  bomLineId: number; parentMaterialId: number;
  /** 永久号原值；旧料为 null。界面显示请用 parentDisplayNo */
  parentPlmNo: string | null;
  /** 展示用物料号（规则同 BOM 行） */
  parentDisplayNo: string;
  parentRevisionId: number; parentRevisionLabel: string | null; parentStatus: string; parentName: string;
  position: string | null; qty: number;
};

 

export type ErpListDecision = 'keep' | 'expand';
export type BomHierarchyRow = {
  level: number;
  kind: 'parent' | 'child';
  path: string;
  materialId: number;
  plmNo: string | null;
  displayNo: string;
  name: string;
  spec: string;
  revisionId: number;
  revisionLabel: string | null;
  /** 该行明确修订自己的成熟度（T1/T2/T3）；空值保留为空，不从 ERP 码/最新版推断 */
  maturity: string | null;
  /** 该确切版本当前有效的 ERP 码；无当前绑定为 null */
  erpCode: string | null;
  qty: number | null;
  accumulatedQty: number | null;
  unit: string;
  positionText: string;
  childCount: number;
  repeated: boolean;
  note: string | null;
};

export type BomHierarchyView = {
  format: 'hierarchy';
  parent: {
    materialId: number; plmNo: string | null; displayNo: string; name: string; spec: string;
    revisionId: number; revisionLabel: string | null; maturity: string | null; category: number; unit: string;
  };
  rows: BomHierarchyRow[];
  warnings: string[];
  summary: {
    total: number; maxLevel: number; repeatedComponents: number;
    erpBound: number; erpUnbound: number; erpLegacy: number;
  };
  generatedAt: string;
  operator: string;
};

export type KingdeeGap = {
  column: string;
  key: string;
  label: string;
  basis: 'confirmed' | 'observed' | 'missing';
  action: string;
};

export type KingdeeFillIn = KingdeeGap & {
  requiredByTemplate: boolean;
  impact: 'blocks_import' | 'wrong_behavior' | 'registry_only';
  verifiedInErp: boolean;
  verify: string | null;
};

export type KingdeeSampleImpact = {
  column: string;
  label: string;
  value: string;
  effect: 'calculation' | 'ownership' | 'classification' | 'evidenced';
  note: string;
};

export type KingdeeBomView = {
  format: 'kingdee';
  template: { name: string; version: string; fieldCount: number; headerRows: number; firstDataRow: number };
  parent: {
    materialId: number; displayNo: string; erpCode: string | null; name: string; spec: string;
    revisionId: number; revisionLabel: string | null; maturity: string | null; unit: string;
  };
  lines: Array<{
    no: number; erpCode: string | null; name: string; spec: string; qty: number;
    /** BOM 行原始单位 */
    unit: string;
    /** 该行映射到的金蝶七项编码/名称；无法映射为 null */
    unitCode: string | null;
    unitName: string | null;
    unitIssue: string | null;
    positions: string;
  }>;
  offline: { reason: string; title: string; parentRevisionLabel: string | null; code: string; pushBlocked: true; note: string } | null;
  fillIns: KingdeeFillIn[];
  sampleImpact: KingdeeSampleImpact[];
  highRisk: KingdeeSampleImpact[];
  unmapped: Array<{ field: string; reason: string }>;
  blockers: Array<{ column: string; key: string; label: string; message: string }>;
  notes: string[];
  generatedAt: string;
  operator: string;
};

export type ErpListInput = {
  /** erp=内部导入模板（默认）；hierarchy=层级讲解表；kingdee=金蝶 pdm_mftbom 模板 */
  format?: 'erp' | 'hierarchy' | 'kingdee';
  decisions?: Record<string, ErpListDecision>;
   
  historyReasons?: Record<string, string>;
  /** 兼容：一条原因填给所有历史项（只在未传 historyReasons 时整体生效） */
  historyReason?: string;
   
  planId?: number;
};

export type RevisionErpBinding = {
  identityId: number;
  bindingId: number;
  code: string;
  purpose: 'validation' | 'production' | 'legacy';
  purposeLabel: string;
  usage: 'verify' | 'production' | 'trial' | 'formal' | 'single' | null;
  usageLabel: string;
  source: string;
  identityStatus: string;
  bindingStatus: string;
  effective: boolean;
  validFrom: string;
  validTo: string | null;
};

export type RevisionErpIdentityView = {
  materialId: number;
  revisionId: number;
  changeToken: string;
  revisionLabel: string | null;
  status: string;
  maturity: string | null;
  financialCategory: number;
  expectedPurpose: 'validation' | 'production';
  expectedUsage: 'verify' | 'production' | 'trial' | 'formal' | 'single';
  expectedUsageLabel: string;
  state: 'bound' | 'legacy' | 'unbound' | 'identity_inactive' | 'purpose_mismatch';
  primary: RevisionErpBinding | null;
  currentMappings: RevisionErpBinding[];
  historyMappings: RevisionErpBinding[];
  note: string;
};

export type ErpBlocker = { code: string; message: string; occurrenceKey?: string; materialId?: number };

export type ErpOccurrence = {
  key: string; lineId: number; depth: number; parentKey: string | null; path: string;
  materialId: number;
  /** 永久号原值；旧料为 null。界面显示请用 displayNo */
  plmNo: string | null;
  /** 展示用物料号（旧料=有效旧号；无号=未发号） */
  displayNo: string;
  name: string; revisionId: number; revisionLabel: string | null;
  maturity: string | null; spec: string; supply: string; unit: string;
  qty: number; accumulatedQty: number; position: string | null;
  hasChildren: boolean; childCount: number;
  defaultDecision: ErpListDecision; decision: ErpListDecision;
  historical: boolean; output: boolean;
  erpCode: string | null; erpName: string | null;
  purpose: 'validation' | 'production'; purposeLabel: string;
  blockers: ErpBlocker[];
};

export type ErpOutputRow = {
  no: number; erpCode: string | null; erpName: string;
  materialId: number;
  /** 永久号原值；旧料为 null。界面显示请用 displayNo */
  plmNo: string | null;
  /** 展示用物料号（旧料=有效旧号；无号=未发号） */
  displayNo: string;
  name: string; spec: string;
  revisionId: number; revisionLabel: string | null; maturity: string | null;
  purpose: 'validation' | 'production'; purposeLabel: string;
  qty: number; unit: string; positions: string[]; positionText: string;
  sources: Array<{ path: string; position: string | null; qty: number }>;
  historical: boolean;
  history: ErpHistoryRow | null;
  blockers: ErpBlocker[];
};

export type ErpHistoryRow = {
  materialId: number; plmNo: string | null; displayNo: string; name: string;
  revisionId: number; revisionLabel: string | null;
  currentRevisionId: number | null; currentRevisionLabel: string | null;
  referencedSpec: string; currentSpec: string | null; specDiff: boolean;
  code: string | null; currentCode: string | null;
  codeStillCurrent: boolean; sameCodeRebind: boolean;
  reason: string | null;
};

export type ErpSnapshotDiff = {
  kind: 'row_added' | 'row_removed' | 'row_changed'
    | 'occurrence_added' | 'occurrence_removed' | 'occurrence_changed'
    | 'history_changed' | 'decision_changed' | 'parent_changed';
  key: string;
  before: unknown;
  after: unknown;
};

export type ErpPlanSummary = {
  id: number;
  status: 'active' | 'superseded';
  purpose: string;
  confirmedBy: string;
  confirmedAt: string;
  rowCount: number;
  occurrenceCount: number;
  snapshotDigest: string;
  supersededBy: number | null;
  note: string | null;
};

export type ErpExportSummary = {
  id: number;
  planId: number | null;
  operator: string;
  exportedAt: string;
  rowCount: number;
  checksum: string;
  fileName: string;
  fileSize: number;
  fileSha256: string;
  buildVersion: string;
  status: 'active' | 'void';
  /** 产出该文件的模板；历史记录可能为空 */
  template: string | null;
  note: string | null;
};

export type ErpOfflineView = {
  reason: 'historical_parent_same_code';
  title: '仅供线下使用';
  parentRevisionId: number;
  parentRevisionLabel: string | null;
  currentRevisionId: number;
  currentRevisionLabel: string | null;
  code: string;
  pushBlocked: true;
  note: string;
};

export type ErpListView = {
  parent: {
    materialId: number;
    /** 永久号原值；旧料为 null。界面显示请用 displayNo */
    plmNo: string | null;
    /** 展示用物料号（旧料=有效旧号；无号=未发号） */
    displayNo: string;
    name: string; revisionId: number; revisionLabel: string | null;
    revisionSeq: number; maturity: string | null; spec: string; category: number;
    purpose: 'validation' | 'production'; purposeLabel: string;
    erpCode: string | null; erpName: string;
  };
  template: { kind: 'drill'; importable: false; label: string; note: string; source: string };
  /** 历史父版本同码换绑：非空即“仅供线下使用”，不进入推送/排队/同步 */
  offline: ErpOfflineView | null;
  generatedAt: string; operator: string;
  decisions: Record<string, ErpListDecision>;
  occurrences: ErpOccurrence[];
  rows: ErpOutputRow[];
  blockers: ErpBlocker[];
  warnings: string[];
   
  plan: null | {
    id: number;
    confirmedBy: string;
    confirmedAt: string;
    rowCount: number;
    occurrenceCount: number;
    check: { checkedAt: string; changed: boolean; total: number; diffs: ErpSnapshotDiff[] };
  };
  history: {
    required: boolean;
    /** 本次确认走的是“旧通用原因全选”还是“逐项确认” */
    confirmMode: 'legacy_all' | 'per_item';
    /** 混传：带了通用原因但处于逐项模式，通用原因不参与填充 */
    mixedReasonIgnored: boolean;
    allConfirmed: boolean;
    /** 兼容：只有一项时等于该项原因 */
    reason: string | null;
    /** 逐项原因，key = revisionId */
    reasons: Record<string, string>;
    rows: ErpHistoryRow[];
  };
  summary: {
    occurrenceCount: number; outputRowCount: number; keptCount: number; expandedCount: number;
    mergedOccurrences: number; historyRowCount: number;
  };
  canDownload: boolean;
};

/* ── 轻量预览：派生内容按读取权，原件字节按下载权 ── */

export type PreviewSource = {
  materialId: number | null;
  revisionId: number | null;
  revisionLabel: string | null;
  revisionStatus: string;
  fileId: number;
  name: string;
  ext: string;
  size: number;
  area: Area | 'document';
};

export type PreviewBlock =
  | { type: 'p'; text: string; heading?: boolean }
  | { type: 'img'; src: string; alt: string };

export type PreviewAccess = {
  read: boolean;
  download: boolean;
  inlineOriginal: boolean;
  restrictedReason: string | null;
};

/** 服务端生成的受限 PDF 页图描述；前端只替换 URL 模板中的页码。 */
export type PdfPagePreview = {
  kind: 'pdf-pages';
  renderer: 'pdftoppm' | 'pymupdf';
  pageCount: number | null;
  maxViewablePages: number;
  viewablePageCount: number | null;
  truncated: boolean;
  note: string;
  infoUrl: string;
  pageUrlTemplate: string;
  originalDelivered: false;
};

export type PreviewDwgPath = { pts: number[]; closed: boolean; layer: string };
export type PreviewDwgLayer = { name: string; count: number; bounds: [number, number, number, number] };

export type PreviewStepPart = {
  id: number;
  name: string;
  path: string;
  depth: number;
  color: string;
  bbox: [number, number, number, number, number, number];
  size: [number, number, number];
  triangles: number;
  vertices: number;
  sourceParts?: number;
  representation?: 'mesh' | 'bounds' | 'mixed';
  position: number[];
  index: number[];
};

export type PreviewStepDisplay = {
  mode: 'full' | 'overview';
  coverage: 'complete' | 'partial';
  sourcePartCount: number;
  sourcePartCountExact: boolean;
  sourceTriangleCount: number;
  sourceTriangleCountExact: boolean;
  meshPartCount: number;
  proxyPartCount: number;
  outputPartCount: number;
  outputTriangleCount: number;
  omittedPartCount: number;
  sourceScanLimit: number;
  representatives: Array<{
    name: string;
    path: string;
    size: [number, number, number];
    color: string;
    representation: 'mesh' | 'bounds';
  }>;
};

export type FilePreview =
  | {
    kind: 'pdf';
    source: PreviewSource;
    access: PreviewAccess;
    streamUrl?: string;
    pageCount: number | null;
    pagePreview?: PdfPagePreview;
    restricted?: boolean;
    note: string;
  }
  | {
    kind: 'image';
    source: PreviewSource;
    access: PreviewAccess;
    streamUrl?: string;
    restricted?: boolean;
    note: string;
  }
  | {
    kind: 'docx';
    source: PreviewSource;
    access: PreviewAccess;
    pages: PreviewBlock[][];
    pageCount: number;
    imageCount: number;
    truncation?: string[];
    note: string;
  }
  | {
    kind: 'pptx';
    source: PreviewSource;
    access: PreviewAccess;
    slides: Array<{ index: number; title: string | null; lines: string[]; images: string[] }>;
    truncation?: string[];
    note: string;
  }
  | {
    kind: 'xlsx';
    source: PreviewSource;
    access: PreviewAccess;
    sheets: Array<{ name: string; rows: string[][]; truncated: boolean }>;
    truncation?: string[];
    note: string;
  }
  | {
    kind: 'dwg';
    source: PreviewSource;
    access: PreviewAccess;
    version: string;
    release: string;
    units: string;
    bounds: [number, number, number, number];
    sheet: { width: number; height: number };
    partBounds: [number, number, number, number] | null;
    titleBounds: [number, number, number, number] | null;
    layers: PreviewDwgLayer[];
    paths: PreviewDwgPath[];
    entityCount: number;
    primitiveCount: number;
    pointCount: number;
    typeCounts: Record<string, number>;
    warnings: string[];
    skipped: Record<string, number>;
    truncated: string[];
    note: string;
  }
  | {
    kind: 'step';
    source: PreviewSource;
    access: PreviewAccess;
    units: 'mm';
    declaredUnits: string;
    schema: string;
    bounds: [number, number, number, number, number, number];
    size: [number, number, number];
    parts: PreviewStepPart[];
    partCount: number;
    triangleCount: number;
    vertexCount: number;
    maxDepth: number;
    nodeCount: number;
    display: PreviewStepDisplay;
    truncated: string[];
    warnings: string[];
    note: string;
  }
  | {
    kind: 'unsupported';
    source: PreviewSource;
    access: PreviewAccess;
    reason: string;
    reasonCode?: string;
    canDownload: boolean;
  }
  | {
    kind: 'limited';
    source: PreviewSource;
    access: PreviewAccess;
    reason: string;
    reasonCode?: string;
    canDownload: boolean;
  };
