 
import { z } from 'zod';
import type { ResolveOutput } from '../../../shared/material-classify';

export const PREVIEW_CONTRACT_VERSION = 'material-preview/1.0';

export const PreviewRequestSchema = z.strictObject({
  contractVersion: z.literal(PREVIEW_CONTRACT_VERSION),
  payload: z.unknown(),
  /** Home/资料库项目归属目录；不是技术分类位置，也不是必填字段 */
  managedFolderId: z.number().int().positive().nullable().optional(),
   
  expectedContext: z
    .strictObject({
      rulesetVersion: z.string().min(1),
      rulesetDigest: z.string().min(1),
      categorySnapshotVersion: z.string().min(1),
      categorySnapshotDigest: z.string().min(1),
    })
    .optional(),
});
export type PreviewRequest = z.infer<typeof PreviewRequestSchema>;

export type PreviewClassificationMode = 'configured' | 'fixture';

export type PreviewContext = {
  ruleset: {
    id: string;
    version: string;
    digest: string;
    /** 实际执行代码版本，不取规则包里的历史记录 */
    moduleVersion: string;
    contractVersion: string;
  };
  classification: {
    mode: PreviewClassificationMode;
     
    approved: boolean;
    approval: { by: string; at: string; source: string } | null;
    snapshot: { id: string; version: string; digest: string };
    /** 面向申请人的一句话说明（不含内部路径/节点名） */
    note: string | null;
  };
};

export type PreviewDuplicateHit = {
  /** 旧库数字 ID；只作为来源标识，不冒充新稳定版本 ID */
  materialId: number;
  matCode: string | null;
  name: string;
  spec: string;
  status: string;
  source: 'md_material';
};

export type PreviewDuplicate = {
  status: 'exact_found' | 'none_in_checked_scope' | 'unavailable';
  checkedScope: string;
  comparison: string;
  coverage: 'partial';
  history: 'unavailable';
  limitations: string[];
  hits: PreviewDuplicateHit[];
  /** 存在不可读命中时为 true；不给出数量、ID、料号或名称 */
  hasRestrictedConflict: boolean;
  scannedRows: number;
  unavailableReason: string | null;
};

export type PreviewPermissions = {
  /** 当前会话是否具备 material.create（来自服务端判定，不接收客户端自报） */
  canCreate: boolean;
   
  canSubmit: false;
  folder: {
    status: 'allowed' | 'denied' | 'not_evaluated';
    reason: string | null;
  };
};

export type PreviewResponse = {
  contractVersion: typeof PREVIEW_CONTRACT_VERSION;
  previewOnly: true;
  canSubmit: false;
  resolved: ResolveOutput;
  context: PreviewContext;
  duplicate: PreviewDuplicate;
  permissions: PreviewPermissions;
   
  inputDigest: string;
};

export type PreviewOptionsResponse = {
  contractVersion: typeof PREVIEW_CONTRACT_VERSION;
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
  context: PreviewContext;
};
