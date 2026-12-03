import { api } from '../../api';

/** MATURITY-01 第二段：物料管理员试产 ERP 核对记录 */

export type ErpCheckNextStep = {
  roleLabel: string;
  action: string;
  detail: string;
  versionLabel: string | null;
};

export type ErpCheckView = {
  id: number;
  applicationId: number;
  materialId: number;
  revisionId: number;
  requestKey: string;
  category: number;
  categoryLabel: string;
  codeLabel: string;
  validationCode: string | null;
  validationOk: boolean;
  productionState: 'missing' | 'existing';
  productionLabel: string;
  productionCode: string | null;
  result: 'verified' | 'pending_evidence' | 'mismatch';
  resultLabel: string;
  basis: string | null;
  note: string | null;
  businessAt: string;
  checkedBy: string;
  checkedById: number;
  checkedAt: string;
  nextStep: ErpCheckNextStep;
};

export type ErpQueueItem = {
  applicationId: number;
  requestNo: string;
  materialId: number;
  plmNo: string | null;
  name: string;
  category: number;
  categoryLabel: string;
  codeLabel: string;
  revisionId: number;
  revisionLabel: string | null;
  maturity: string | null;
  requestedBy: string;
  requestedAt: string;
  validationCode: string | null;
  productionState: 'missing' | 'existing';
  productionCode: string | null;
  latestCheck: ErpCheckView | null;
  /** step7：来自哪张整机申请（子件任务带出的申请才非空） */
  parentApplication?: { id: number; requestNo: string; plmNo: string | null; name: string } | null;
  checkCount: number;
  conflicts: string[];
  canRecord: boolean;
  nextStep: ErpCheckNextStep;
  /** 首次建码入口摘要（3 类且从未有生产码时才 available） */
  firstCode?: {
    available: boolean;
    reason: string | null;
    existingProduction: { code: string | null; identityId: number | null; bindingId: number | null; source: string } | null;
    localIdentities: number;
    erpProductionCount: number;
    result: unknown;
  };
};

export type ErpDetail = ErpQueueItem & { checks: ErpCheckView[] };

export type ErpRecordInput = {
  requestKey: string;
  validationOk: boolean;
  productionState: 'missing' | 'existing';
  productionCode?: string | null;
  result: 'verified' | 'pending_evidence' | 'mismatch';
  basis?: string | null;
  note?: string | null;
  businessAt: string;
};

export const maturityErpApi = {
  queue: () => api.get<{ items: ErpQueueItem[] }>('/md/v2/maturity-erp-checks'),
  detail: (applicationId: number) => api.get<ErpDetail>(`/md/v2/maturity-erp-checks/${applicationId}`),
  record: (applicationId: number, input: ErpRecordInput) =>
    api.post<{ already: boolean; check: ErpCheckView; detail: ErpDetail; forcedPending?: boolean }>(
      `/md/v2/maturity-erp-checks/${applicationId}`, input,
    ),
};
