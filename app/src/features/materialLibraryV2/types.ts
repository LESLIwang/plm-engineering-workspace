 

export type ReadinessCheck = { name: string; ok: boolean; detail: string };

export type V2TreeNode = {
  key: string;
  label: string;
  path: string;
  leaf: boolean;
  nodeId: string | null;
  engineeringTypeIds: string[];
  count: number;
  children: V2TreeNode[];
};

export type V2Options = {
  contractVersion: string;
  trial: boolean;
   
  dataScope: string;
  canCreate: boolean;
  /** 是否有 material.edit（仅用于显示改名入口；服务端逐次判权） */
  canEdit: boolean;
  context: {
    ruleset: { version: string; digest: string; moduleVersion: string } | null;
    classification: {
      mode: 'approved' | 'fixture' | 'none';
      approved: boolean;
      source: string | null;
      snapshot: { version: string; digest: string } | null;
    };
  };
  readiness: {
    read: { ready: boolean; checks: ReadinessCheck[] };
    write: { ready: boolean; checks: ReadinessCheck[] };
  };
  engineeringTypes: Array<{
    id: string; code: string; digits: number; name: string;
    defaultFinancialCategory: number; allowedFinancialCategories: number[];
    maturityInitial: string | null;
  }>;
  units: Array<{ code: string; name: string }>;
  supplyRules: { defaultAllowed: string[]; byCategory: Record<string, { allowed: string[]; convert: Record<string, string> }> };
  categoryTree: V2TreeNode[];
  categoryLeaves: Array<{ nodeId: string | null; path: string; engineeringTypeIds: string[] }>;
  /** ABC 选项及追溯含义；单建/预览/批建提示共用 */
  abcOptions: Array<{ value: 'A' | 'B' | 'C'; meaning: string }>;
  abcPolicy: {
    defaultByFinancialCategory: Record<string, 'A' | 'B' | 'C'>;
    defaultOtherwise: 'A' | 'B' | 'C';
    priceReviewThreshold: string;
    priceReviewMode: 'recommend_review';
  };
};

export type V2Draft = {
  revisionId: number;
  revisionSeq: number;
  revisionLabel: string | null;
  /** 版本状态：draft / frozen（在审）；已发布不在这个对象里 */
  status: string;
  name: string;
  spec: string;
  categoryPath: string | null;
  unit: string | null;
  supply: string | null;
  abc: string | null;
  priceText: string | null;
  maturity: string | null;
  lockVersion: number;
  updatedAt: string;
};

export type V2Published = {
  revisionId: number;
  revisionSeq: number;
  revisionLabel: string | null;
  name: string;
  spec: string;
  categoryPath: string | null;
  unit: string | null;
  supply: string | null;
  abc: string | null;
  priceText: string | null;
  maturity: string | null;
  updatedAt: string;
};

export type V2ListItem = {
  materialId: number;
  plmNo: string;
  status: string;
  financialCategory: number | null;
  engineeringTypeId: string | null;
  categoryPath: string | null;
  createdAt: string;
  /** 显示名/规格：草稿优先，无草稿取最近已发布版；服务端算好，前端不再拼 */
  displayName: string | null;
  displaySpec: string | null;
  /** 最近已发布版本（可能同时存在草稿）；没有已发布版时为 null */
  published: V2Published | null;
  draft: V2Draft | null;
  /** 当前维护人（08）：决定右栏显示「升版 / 打开草稿」还是说明无权 */
  maintainer?: string | null;
  isMaintainer?: boolean;
};

export type V2Detail = V2ListItem & {
  rules: { version: string | null; digest: string | null };
  /** 与物料文件夹同源的版本上限状态 */
  versionLimit?: { reached: boolean; nextLabel?: string | null; message?: string | null } | null;
  ownership: { projectId: number | null; folderId: number | null } | null;
};

export type V2ListPage = { total: number; limit: number; offset: number; items: V2ListItem[] };

export type V2CreateResult = {
  materialId: number;
  plmNo: string;
  revisionId: number;
  revisionSeq: number;
  lockVersion: number | null;
  status: 'draft';
  name: string;
  spec: string;
  projectId: number | null;
  folderId: number | null;
  replayed: boolean;
};

export type V2BatchLineResult = {
  lineNo: number;
  materialId: number;
  plmNo: string;
  revisionId: number;
  revisionSeq: number;
  lockVersion: number | null;
  status: 'draft';
  name: string;
  spec: string;
  projectId: number | null;
  folderId: number | null;
};

export type V2BatchResult = { batchKey: string; lineCount: number; items: V2BatchLineResult[]; replayed: boolean };

/** B1 输入（与服务端 resolve 的 ResolveInput 同形；这里只列前端会填的字段） */
export type MaterialPayload = {
  name: string;
  spec: string;
  engineeringTypeId: string;
  categoryNodeId: string | null;
  unit: string | null;
  supply: string | null;
   
  financialCategoryOverride?: number | null;
  priceText: string | null;
  manualAbc: string | null;
  /** 旧待恢复记录可能保留此字段；新请求不再发送，服务端读入后忽略并提示 */
  abcClassId?: string | null;
  optional: {
    drawingNo: string | null;
    drawingVersion: string | null;
    brand: string | null;
    legacyCode: string | null;
    remark: string | null;
  };
};

/** 结果未知时保留的原请求（localStorage；只在浏览器本地，不上传） */
/**
 * 提交时的规则/分类依据（UX-P1）：**原样保存，不用当前值替换**。
 * 规则或分类变了以后，同一份 payload 可能对应不同的分类节点/编号规则，
 * 因此必须能判断"这次重试还是不是当初那次提交"。
 */
export type PendingBasis = {
  rulesetVersion: string;
  rulesetDigest: string;
  categoryVersion: string | null;
  categoryDigest: string | null;
  /** 旧记录没有该字段：不得盲目重发 */
  capturedAt: string;
};

export type PendingSingle = {
  kind: 'single';
  requestId: string;
  payload: MaterialPayload;
  /** 提交当时的依据；旧记录可能没有 */
  basis?: PendingBasis;
  createdAt: string;
};

export type PendingBatch = {
  kind: 'batch';
  batchKey: string;
  lines: Array<{ lineNo: number; operationKey: string; payload: MaterialPayload }>;
  basis?: PendingBasis;
  createdAt: string;
};

export type PendingWork = PendingSingle | PendingBatch;

export type PreviewOptions = {
  contractVersion: string;
  context: {
    ruleset: { version: string; digest: string; moduleVersion: string };
    classification: {
      mode: 'configured' | 'fixture';
      approved: boolean;
      snapshot: { version: string; digest: string };
      note?: string | null;
    };
  };
  engineeringTypes: Array<{ id: string; code: string; digits: number; name: string; defaultFinancialCategory?: number }>;
  units: Array<{ code: string; name: string }>;
  supplyRules: { defaultAllowed: string[]; byCategory: Record<string, { allowed: string[]; convert: Record<string, string> }> };
  categoryCandidates: Array<{ nodeId: string; path: string; engineeringTypeIds: string[] }>;
};

export type PreviewResult = {
  resolved: {
    ok: boolean;
    errors: Array<{ field: string; code: string; message: string }>;
    warnings: Array<{ code: string; message: string; ruleRef?: string }>;
    normalized?: {
      name: string;
      spec: string;
      engineeringType: { id: string; code: string; digits: number; name: string };
      category: { path: string; source: string } | null;
      unit: { code: string; name: string } | null;
      supply: { effective: string; input: string; converted: boolean };
      financialCategory: { value: number; source: string };
      abc: {
        effective: string;
        source: 'manual' | 'default';
        locked: false;
        priceReviewRequired: boolean;
        reason: string;
      };
      price: { status: string; amount: number | null };
      numberSample: { value: string; poolKey: string };
      optional?: Record<string, string | null>;
    };
    derived?: {
      asset: boolean;
      maturityInitial: string | null;
      materialAttribute: string | null;
    };
  };
  duplicate: {
    status: 'exact_found' | 'not_found' | 'unavailable' | string;
    coverage: string;
    comparison: string;
    checkedScope: string;
    scannedRows: number;
    hits: Array<{ materialId: number; matCode: string | null; name: string; spec: string; status: string }>;
    hasRestrictedConflict: boolean;
    unavailableReason?: string;
    limitations: string[];
  };
  context: { ruleset: { version: string; digest: string }; classification: { snapshot: { version: string; digest: string } } };
  permissions: { canCreate: boolean; folder: { status: string; reason?: string } };
  inputDigest: string;
};
