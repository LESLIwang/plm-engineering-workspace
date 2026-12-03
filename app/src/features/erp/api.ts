import { api } from '../../api';

 
export type ErpQueueItem = {
  releaseItemId: number;
  requestId: number;
  requestNo: string;
  materialId: number;
  revisionId: number;
  plmNo: string | null;
  name: string;
  spec: string | null;
  revisionLabel: string | null;
  unit: string;
  categoryPathText: string | null;
  frozenFiles: { rd: number; purchase: number };
  approvedAt: string | null;
  category: { code: string | null; name: string | null; source: 'auto' | 'manual' | 'none'; problem: string | null };
};

/** 基础表 AC/AD/AE 三项必录开关（与组织表 L~U 十个能力开关不是同一组） */
export type ErpBaseSwitches = { versionControl: '是' | '否'; affectInv: '是' | '否'; affectPlan: '是' | '否' };

export type ErpBatchSummary = {
  batchId: number;
  batchNo: string;
  status: 'draft' | 'exported' | 'org_exported';
  note: string | null;
  createdBy: string;
  createdAt: string;
  itemCount: number;
  exportedAt: string | null;
  exportFile: string | null;
  exportRows: number | null;
  orgFile: string | null;
  orgRows: number | null;
  orgExportedAt: string | null;
  baseSwitches: ErpBaseSwitches;
};

export type ErpBatchItem = {
  releaseStatus?: string | null;
  id: number;
  rowNo: number | null;
  releaseItemId: number;
  requestNo: string;
  materialId: number;
  revisionId: number;
  revisionLabel: string | null;
  plmNo: string | null;
  name: string;
  /** 组批时冻结的 ERP 显示名（5/10 类带试制/正式后缀）；历史批次为 null */
  erpName: string | null;
  spec: string | null;
  unit: string;
  frozenFiles: { rd: number; purchase: number };
  status: string;
  /** 财务类别（组批快照）：分类候选只列同一分支的末级 */
  financialCategory: number | null;
  /** 组批时冻结的料号用途 */
  codeUsage: string | null;
  /** 用途证据（fix4）：batch-snapshot / release-snapshot / publish-fact / none */
  usageEvidence: {
    usage: string | null;
    maturity: string | null;
    source: 'batch-snapshot' | 'release-snapshot' | 'publish-fact' | 'none';
    detail: string;
  };
  category: { code: string | null; name: string | null; source: 'auto' | 'manual' | 'none'; problem: string | null };
  confirmedBy: string | null;
  confirmedAt: string | null;
  erpCode: string | null;
  codeReceivedAt: string | null;
  codeReceivedBy: string | null;
  isFixedAsset: number | null;
  assetSource: 'snapshot' | 'manual' | 'material' | 'none';
  assetConfirmedBy: string | null;
};

export type ErpBatchDetail = ErpBatchSummary & { items: ErpBatchItem[] };

/** 末级分类，带根分支：界面按这颗料的财务类别过滤候选（5 类只列 5 分支下的末级） */
export type ErpCategoryLeaf = { code: string; name: string; path: string; rootCode: string; rootName: string };

export type ErpReceiptRowStatus =
  | 'accepted' | 'unchanged' | 'rejected' | 'missing' | 'conflict' | 'needs_confirm';

export type ErpReceiptRow = {
  rowNo: number | null;
  excelRow: number | null;
  /** 清单行号（原表 = excelRow） */
  sourceRow: number | null;
  name: string;
  code: string;
  status: ErpReceiptRowStatus;
  reason: string | null;
  targetItemId: number | null;
  /** 这一行是凭什么找到目标的：行号 / 旧编码 / 名称+规格 */
  matchBasis: 'row-no' | 'old-code' | 'name-spec' | null;
  /** 冲突时同一目标上的其他行 */
  conflictsWith: Array<{ sourceRow: number | null; code: string }>;
  /** 仅名称+规格匹配，需要办理人逐行确认 */
  needsConfirm: boolean;
};

export type ErpReceiptResult = {
  batchId: number;
  batchNo: string;
  file: string;
  sha256: string;
  total: number;
  accepted: number;
  unchanged: number;
  rejected: number;
  missing: number;
  /** 同一目标多码 / 同码跨目标 等冲突（不写入） */
  conflict: number;
  /** 仅名称+规格匹配、等待办理人确认（不写入） */
  needsConfirm: number;
  orgReady: boolean;
  rows: ErpReceiptRow[];
};

export type ErpReceiptConfirm = { sourceRow: number; itemId: number };

export type ErpReceiptAudit = {
  receipts: Array<{
    receiptId: number; batchId: number; batchNo: string; fileName: string;
    receivedBy: string; receivedAt: string;
    claimed: { total: number; accepted: number; unchanged: number; rejected: number; missing: number };
    actual: { matched: number; absent: number; different: number };
    diffs: Array<{ rowNo: number | null; name: string; claimedCode: string; actualCode: string | null; kind: 'absent' | 'different' }>;
  }>;
  unrecorded: Array<{ batchNo: string; rowNo: number | null; name: string; code: string }>;
  summary: { receipts: number; withDiff: number; diffs: number; unrecorded: number };
};

export type ErpOrgResult = {
  batchId: number; batchNo: string; file: string; bytes: number; sha256: string; rows: number;
  /** 这次文件仍带着的历史风险（分类与财务类别不同类），不影响生成 */
  warnings?: Array<{ rowNo: number | null; name: string; problem: string }>;
};

export type ErpBatchRiskIssue = {
  kind: 'code' | 'category' | 'usage';
  rowNo: number | null;
  name: string;
  code: string | null;
  expected: string[];
  reason: string;
  /** 这一行实际能怎么纠正：reimport=还没码，重导即可；manual=已有码，转人工 */
  fixPath: { kind: 'reimport' | 'manual'; text: string };
};

export type ErpBatchRisk = {
  batchId: number; batchNo: string; status: string;
  exportFile: string | null; orgFile: string | null; orgExportedAt: string | null;
  issues: ErpBatchRiskIssue[];
};

export type ErpRiskReport = {
  generatedAt: string;
  batches: ErpBatchRisk[];
  summary: { batches: number; withOrgFile: number; codeIssues: number; categoryIssues: number };
};

export type ErpExportResult = {
  batchId: number;
  batchNo: string;
  file: string;
  bytes: number;
  sha256: string;
  rows: number;
};

export type ErpAdminStatus = { configured: boolean; users: string[]; note: string };

export const erpApi = {
  queue: () => api.get<{ items: ErpQueueItem[]; materialAdmin: ErpAdminStatus }>('/erp/queue'),
  categories: () => api.get<{ items: ErpCategoryLeaf[] }>('/erp/categories'),
  batches: () => api.get<{ batches: ErpBatchSummary[] }>('/erp/batches'),
  batch: (id: number) => api.get<ErpBatchDetail>(`/erp/batches/${id}`),
  create: (releaseItemIds: number[], note?: string | null) =>
    api.post<{ batchId: number; batchNo: string; itemCount: number }>('/erp/batches', { releaseItemIds, note: note ?? null }),
  setCategory: (batchId: number, itemId: number, erpCode: string) =>
    api.patch<ErpBatchItem>(`/erp/batches/${batchId}/items/${itemId}/category`, { erpCode }),
  setAsset: (batchId: number, itemId: number, isFixedAsset: 0 | 1) =>
    api.patch<ErpBatchItem>(`/erp/batches/${batchId}/items/${itemId}/asset`, { isFixedAsset }),
  setBaseSwitches: (batchId: number, patch: Partial<ErpBaseSwitches>) =>
    api.patch<ErpBatchDetail>(`/erp/batches/${batchId}/base-switches`, patch),
  exportBatch: (batchId: number) => api.post<ErpExportResult>(`/erp/batches/${batchId}/export`, {}),
  previewReceipt: (batchId: number, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return api.upload<ErpReceiptResult>(`/erp/batches/${batchId}/receipt/preview`, form);
  },
  commitReceipt: (batchId: number, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return api.upload<ErpReceiptResult>(`/erp/batches/${batchId}/receipt`, form);
  },
  previewReceiptList: (batchId: number, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return api.upload<ErpReceiptResult>(`/erp/batches/${batchId}/receipt-list/preview`, form);
  },
  commitReceiptList: (batchId: number, file: File, confirm: ErpReceiptConfirm[] = []) => {
    const form = new FormData();
    form.append('file', file);
    // 仅名称+规格匹配的行必须逐行确认；空数组表示"一行都没确认"，服务端会拒绝写入这些行
    if (confirm.length > 0) form.append('confirm', JSON.stringify(confirm));
    return api.upload<ErpReceiptResult>(`/erp/batches/${batchId}/receipt-list`, form);
  },
  receiptAudit: () => api.get<ErpReceiptAudit>('/erp/receipt-audit'),
  riskReport: () => api.get<ErpRiskReport>('/erp/risk-report'),
  exportOrg: (batchId: number) => api.post<ErpOrgResult>(`/erp/batches/${batchId}/org/export`, {}),
};
