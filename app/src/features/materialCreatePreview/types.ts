/**
 * 预览页的本地 DTO（只声明浏览器需要的形状）。
 *
 * 刻意不从 `shared/material-classify` 导入任何运行时代码：
 * 规则加载器带 `node:crypto`/`node:fs`，打进浏览器包既无用又会炸。
 * 字段与 `server/features/material-preview/contract.ts` 保持一致；
 * 真正的字段事实源仍是 `shared/material-classify/contract.ts`。
 */

export type PreviewClassificationMode = 'configured' | 'fixture';

export type PreviewContextDto = {
  ruleset: {
    id: string;
    version: string;
    digest: string;
    moduleVersion: string;
    contractVersion: string;
  };
  classification: {
    mode: PreviewClassificationMode;
    approved: boolean;
    approval: { by: string; at: string; source: string } | null;
    snapshot: { id: string; version: string; digest: string };
    note: string | null;
  };
};

export type PreviewOptionsDto = {
  contractVersion: 'material-preview/1.0';
  previewOnly: true;
  canSubmit: false;
  engineeringTypes: Array<{
    id: string;
    code: string;
    digits: number;
    name: string;
    defaultFinancialCategory: number;
    allowedFinancialCategories: number[];
    maturityInitial: 'T1' | 'T2' | 'T3' | null;
  }>;
  units: Array<{ code: string; name: string }>;
  supplyOptions: string[];
  supplyRules: {
    defaultAllowed: string[];
    byCategory: Record<string, { allowed: string[]; convert: Record<string, string> }>;
  };
  abcOptions: Array<{ value: 'A' | 'B' | 'C'; meaning: string }>;
  abcPolicy: {
    defaultByFinancialCategory: Record<string, 'A' | 'B' | 'C'>;
    defaultOtherwise: 'A' | 'B' | 'C';
    priceReviewThreshold: string;
    priceReviewMode: 'recommend_review';
  };
  categoryCandidates: Array<{ nodeId: string; path: string; engineeringTypeIds: string[] }>;
  context: PreviewContextDto;
};

export type PreviewFieldErrorDto = {
  field: string;
  code: string;
  message: string;
  ruleRef?: string;
};

export type PreviewResolvedDto = {
  ok: boolean;
  normalized: null | {
    name: string;
    spec: string;
    engineeringType: { id: string; code: string; digits: number; name: string };
    category: { nodeId: string; path: string; source: 'provided' | 'auto' } | null;
    unit: { code: string; name: string; via: 'code' | 'alias' } | null;
    supply: { input: string; effective: string; converted: boolean };
    financialCategory: { value: number; source: 'override' | 'default' };
    abc: {
      manual: string | null;
      effective: string;
      source: 'manual' | 'default';
      locked: false;
      priceReviewRequired: boolean;
      reason: string;
    };
    price: { raw: string | null; amount: string | null; status: 'unknown' | 'valid' | 'invalid' };
    optional: {
      drawingNo: string | null; drawingVersion: string | null; brand: string | null;
      legacyCode: string | null; remark: string | null;
    };
    numberSample: {
      value: string; prefix: string; digits: number; poolKey: string;
      sharedPool: boolean; sampleOnly: true;
    };
  };
  derived: null | {
    asset: boolean;
    maturityInitial: string | null;
    materialAttribute: string | null;
    capabilities: { selfMade: boolean; outsourced: boolean; purchasable: boolean; bom: boolean } | null;
    erpTarget: {
      key: string;
      fields: Array<{
        field: string;
        value: string;
        businessStatus: 'confirmed' | 'pending';
        tenantStatus: 'verified' | 'unverified' | 'not_applicable';
        evidence: string[];
      }>;
      erpTaskCompleted: false;
    };
  };
  options: {
    allowedFinancialCategories: number[] | null;
    supplyAllowed: string[] | null;
    categoryCandidates: Array<{ nodeId: string; path: string }> | null;
  };
  warnings: Array<{ code: string; message: string }>;
  errors: PreviewFieldErrorDto[];
  ids: {
    rulesetId: string;
    rulesetVersion: string;
    rulesetDigest: string;
    moduleVersion: string;
    contractVersion: string;
    categorySnapshotId: string;
    categorySnapshotVersion: string;
    categorySnapshotDigest: string;
  };
};

export type PreviewDuplicateDto = {
  status: 'exact_found' | 'none_in_checked_scope' | 'unavailable';
  checkedScope: string;
  comparison: string;
  coverage: 'partial';
  history: 'unavailable';
  limitations: string[];
  hits: Array<{
    materialId: number;
    matCode: string | null;
    name: string;
    spec: string;
    status: string;
    source: 'md_material';
  }>;
  hasRestrictedConflict: boolean;
  scannedRows: number;
  unavailableReason: string | null;
};

export type PreviewResponseDto = {
  contractVersion: 'material-preview/1.0';
  previewOnly: true;
  canSubmit: false;
  resolved: PreviewResolvedDto;
  context: PreviewContextDto;
  duplicate: PreviewDuplicateDto;
  permissions: {
    canCreate: boolean;
    canSubmit: false;
    folder: { status: 'allowed' | 'denied' | 'not_evaluated'; reason: string | null };
  };
  inputDigest: string;
};
