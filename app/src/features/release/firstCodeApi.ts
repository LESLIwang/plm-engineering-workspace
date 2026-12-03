import { api } from '../../api';

/** MATURITY-01 step5/step6：首次取得生产用途码（3 类 1 码 / 5/10 类正式码，隔离演练） */

export type FirstCodeCheck = { code: string; label: string; ok: boolean; detail: string };

export type FirstCodeAttempt = {
  id: number;
  scenario: string;
  adapter: string;
  simulated: boolean;
  outcome: string;
  outcomeLabel: string;
  code: string | null;
  erpName: string | null;
  message: string;
  requestedBy: string;
  at: string;
};

export type FirstCodeCodeState = {
  code: string;
  label: string;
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

export type FirstCodeBindingHistory = {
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

export type FirstCodeFacts = {
  application: {
    id: number; requestNo: string; materialId: number; plmNo: string | null; name: string;
    category: number; categoryLabel: string; codeLabel: string;
    trialLabel: string; formalLabel: string; dual: boolean;
    revisionId: number; revisionLabel: string | null; maturity: string | null;
    status: string; requestedBy: string; requestedAt: string;
    validationCode: string | null; productionCode: string | null;
  };
  codes: { trial: FirstCodeCodeState | null; formal: FirstCodeCodeState | null };
  bindingHistory: FirstCodeBindingHistory[];
  erpRule: {
    prefix: string | null;
    trialLabel: string;
    formalLabel: string;
    expectedName: string;
    trialName: string;
    rule: string;
    samePrefix: boolean;
    mustDifferFrom: string | null;
  };
  checks: FirstCodeCheck[];
  eligible: boolean;
  reasons: string[];
  existingProduction: { code: string | null; identityId: number | null; bindingId: number | null; source: string } | null;
  erp: {
    adapter: string; simulated: boolean; source: string; plmNo: string | null;
    productionCodes: Array<{ code: string; name: string; source: string }>;
    validationCodes: Array<{ code: string; name: string; source: string }>;
  };
  impact: {
    children: number;
    parents: Array<{ materialId: number; plmNo: string | null; name: string; revisionId: number; revisionLabel: string | null; erpExecuted: boolean }>;
    legacyRefs: number; tasksRequired: number; uncertain: boolean; note: string;
  };
  latestCheck: {
    id: number; result: string; resultLabel: string; productionState: string;
    productionCode: string | null; checkedBy: string; checkedAt: string; businessAt: string;
  } | null;
  attempts: FirstCodeAttempt[];
  lastFailure: (FirstCodeAttempt & { superseded: boolean }) | null;
  firstCode: {
    id: number; status: string; production_code: string | null;
    production_identity_id: number | null; switch_id: number | null;
    created_at: string; completed_at: string | null;
  } | null;
  result: {
    identityId: number | null; code: string | null; erpName: string | null; bindingId: number | null;
    revisionId: number; revisionLabel: string | null; maturity: string | null;
    pointerRevisionId: number | null; switchId: number | null; switchStatus: string | null;
    completedAt: string | null; trialCode: string | null; trialErpName: string | null;
    codeUsage: string;
  } | null;
};

export type FirstCodeScenario =
  | 'success'
  | 'failed'
  | 'wrong_prefix'
  | 'wrong_usage'
  | 'wrong_suffix'
  | 'same_code'
  | 'code_conflict'
  | 'subject_mismatch'
  | 'missing';

export type FirstCodeCreateInput = {
  requestKey: string;
  scenario?: FirstCodeScenario;
  expectedRevisionId: number;
  expectedValidationCode: string;
};

export const firstCodeApi = {
  detail: (applicationId: number) => api.get<FirstCodeFacts>(`/md/v2/first-code/${applicationId}`),
  create: (applicationId: number, input: FirstCodeCreateInput) =>
    api.post<{
      already: boolean; completed: boolean; detail: FirstCodeFacts; attempt: FirstCodeAttempt | null;
      /** 第八段：建码后生成的父 BOM 同步待办（pending；不代表 ERP 已同步） */
      parentBom: { created: number; existing: number; taskIds: number[]; reason: string | null } | null;
    }>(`/md/v2/first-code/${applicationId}`, input),
};
