/**
 * material-classify 运行时契约（Zod schema 为字段事实源）。
 *
 * 为什么 schema 是事实源：输入来自表单/接口，类型只在编译期生效；
 * 运行时必须拒绝拼错的字段（例如把 status、plmNo 塞进建料输入），
 * 否则"看起来没报错"的字段会被静默忽略，等到写库才发现。
 *
 * 本文件只声明结构，不做业务判断；业务规则在 rules/*.json，解析在 resolve.ts。
 */
import { z } from 'zod';

/* ---------------- 基础枚举 ---------------- */

export const SupplySchema = z.enum(['外购', '自制', '委外', '自制+委外']);
export type Supply = z.infer<typeof SupplySchema>;

export const AbcSchema = z.enum(['A', 'B', 'C']);
export type Abc = z.infer<typeof AbcSchema>;

 
export const ABC_TRACEABILITY_MEANING: Readonly<Record<Abc, string>> = {
  A: '序列号 + 实物批次号',
  B: '实物批次号',
  C: '免序列号、实物批次号',
};

export const MaturitySchema = z.enum(['T1', 'T2', 'T3']);
export type Maturity = z.infer<typeof MaturitySchema>;

/* ---------------- 建料输入 ---------------- */

/** 五个可选字段：原样保留（只 trim 首尾），空白归 null；不做大小写/全角归一。 */
export const OptionalFieldsSchema = z.strictObject({
  drawingNo: z.string().nullable(),
  drawingVersion: z.string().nullable(),
  brand: z.string().nullable(),
  legacyCode: z.string().nullable(),
  remark: z.string().nullable(),
});
export type OptionalFields = z.infer<typeof OptionalFieldsSchema>;

/**
 * 申请人输入。严格对象：出现未声明字段（如 plmNo、revisionId、status）
 * 直接判为契约错误，避免客户端伪造身份或状态。
 */
export const ResolveInputSchema = z.strictObject({
  name: z.string(),
  spec: z.string(),
  engineeringTypeId: z.string(),
  categoryNodeId: z.string().nullable(),
  unit: z.string().nullable(),
  supply: SupplySchema.nullable(),
  /** 申请人改选的财务类别；空=用类型默认值 */
  financialCategoryOverride: z.number().int().nullable().optional(),
  /** 申请人手选的 ABC；空=用规则默认。价格只触发复核提示，不改变人工选择 */
  manualAbc: AbcSchema.nullable().optional(),
   
  abcClassId: z.string().min(1).nullable().optional(),
  /** 原始价格文本；'' 或 null = 未知。金额判断用十进制字符串，不用浮点 */
  priceText: z.string().nullable(),
  optional: OptionalFieldsSchema.optional(),
});
export type ResolveInput = z.infer<typeof ResolveInputSchema>;

/* ---------------- 规则包 ---------------- */

export const EngineeringTypeSchema = z.strictObject({
  id: z.string().min(1),
  code: z.string().min(1),
  digits: z.number().int().positive(),
  name: z.string().min(1),
  defaultCategory: z.number().int(),
  allowedCategories: z.array(z.number().int()).min(1),
});
export type EngineeringType = z.infer<typeof EngineeringTypeSchema>;

export const ErpTargetSchema = z.strictObject({
  key: z.string().min(1),
  financialCategory: z.number().int(),
  supply: SupplySchema.nullable(),
  materialType: z.string().min(1),
  inventoryClassCode: z.string().min(1),
  inventoryClassName: z.string().min(1),
  businessAttrCode: z.string().min(1),
  businessAttrName: z.string().min(1),
  materialAttribute: SupplySchema.nullable(),
  bomAllowed: z.boolean(),
  /** 业务规则是否已定（≠租户验证、≠本条已处理） */
  businessStatus: z.enum(['confirmed', 'pending']),
   
  tenantStatus: z.enum(['verified', 'unverified', 'not_applicable']),
  evidence: z.array(z.string()),
});
export type ErpTarget = z.infer<typeof ErpTargetSchema>;

 
export const AbcClassSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  abc: AbcSchema,
  /** 适用工程类型；超出范围的选择必须拒绝，不能"贴到别的类上" */
  engineeringTypeIds: z.array(z.string().min(1)).min(1),
  /** 适用边界说明（给界面与预览原因用） */
  note: z.string().min(1),
  source: z.string().min(1),
});
export type AbcClass = z.infer<typeof AbcClassSchema>;

export const RulePackSchema = z.strictObject({
  rulesetId: z.string().min(1),
  version: z.string().min(1),
  moduleVersion: z.string().min(1),
  contractVersion: z.string().min(1),
  effectiveFrom: z.string().min(1),
  source: z.string().min(1),
  engineeringTypes: z.array(EngineeringTypeSchema),
  categoryPolicy: z.strictObject({
    directCreate: z.array(z.number().int()),
    notDirectlyCreatable: z.array(z.number().int()),
    maturityInitialByCategory: z.record(z.string(), MaturitySchema),
  }),
  supplyRules: z.strictObject({
    defaultAllowed: z.array(SupplySchema).min(1),
    byCategory: z.record(z.string(), z.strictObject({
      allowed: z.array(SupplySchema).min(1),
      convert: z.record(z.string(), SupplySchema).optional(),
    })),
  }),
  supplyCapabilities: z.record(z.string(), z.strictObject({
    selfMade: z.boolean(),
    outsourced: z.boolean(),
    purchasable: z.boolean(),
  })),
  abcRules: z.strictObject({
    defaultByCategory: z.record(z.string(), AbcSchema),
    defaultOtherwise: AbcSchema,
    priceThreshold: z.string().min(1),
  }),
  /** 旧候选细类清单；仅为历史规则包兼容保留，当前解析器忽略。 */
  abcClasses: z.array(AbcClassSchema).min(1).optional(),
  numberRules: z.strictObject({
    sharedPools: z.array(z.array(z.string()).min(2)),
    startAt: z.number().int().nonnegative(),
    sampleValue: z.number().int().nonnegative(),
  }),
  erpTargets: z.array(ErpTargetSchema).min(1),
});
export type RulePack = z.infer<typeof RulePackSchema>;

/** 已加载的规则包：digest 由 load.ts 计算，不写回 JSON 文件本身。 */
export type LoadedRulePack = RulePack & { digest: string };

/* ---------------- 目录快照（由应用层提供，不信任客户端自报） ---------------- */

export const CategoryNodeSchema = z.strictObject({
  nodeId: z.string().min(1),
  path: z.string().min(1),
  leaf: z.boolean(),
  engineeringTypeIds: z.array(z.string()),
});
export type CategoryNode = z.infer<typeof CategoryNodeSchema>;

export const CategorySnapshotSchema = z.strictObject({
  snapshotId: z.string().min(1),
  version: z.string().min(1),
  digest: z.string().min(1),
  nodes: z.array(CategoryNodeSchema),
  note: z.string().optional(),
});
export type CategorySnapshot = z.infer<typeof CategorySnapshotSchema>;

export type ResolveContext = {
  rulePack: LoadedRulePack;
  categorySnapshot: CategorySnapshot;
};

/* ---------------- 输出 ---------------- */

export type FieldError = {
  field: string;
  code: string;
  message: string;
  ruleRef?: string;
};

export type ResolveWarning = {
  code: string;
  message: string;
  ruleRef?: string;
};

export type NormalizedInput = {
  name: string;
  spec: string;
  engineeringType: { id: string; code: string; digits: number; name: string };
  category: { nodeId: string; path: string; source: 'provided' | 'auto' } | null;
  unit: { code: string; name: string; via: 'code' | 'alias' } | null;
  supply: { input: Supply; effective: Supply; converted: boolean };
  financialCategory: { value: number; source: 'override' | 'default' };
  abc: {
    manual: Abc | null;
    effective: Abc;
    source: 'manual' | 'default';
    /** 兼容旧客户端；新口径下永远为 false（价格不锁级） */
    locked: false;
    /** 兼容旧客户端；新口径不使用细类 */
    classId: string | null;
    className: string | null;
    /** 已知人民币含税每基本单位参考价严格大于门槛时为 true，仅提示复核 */
    priceReviewRequired: boolean;
    /** 一句可展示的分级原因（预览/批建共用同一份，不在界面另写一套规则） */
    reason: string;
  };
  price: { raw: string | null; amount: string | null; status: 'unknown' | 'valid' | 'invalid' };
  optional: OptionalFields;
  numberSample: {
    value: string;
    prefix: string;
    digits: number;
    poolKey: string;
    sharedPool: boolean;
    sampleOnly: true;
  };
};

export type ErpFieldStatus = {
  field: string;
  value: string;
  businessStatus: 'confirmed' | 'pending';
  tenantStatus: 'verified' | 'unverified' | 'not_applicable';
  evidence: string[];
  ruleRef?: string;
};

export type DerivedValues = {
  asset: boolean;
  maturityInitial: Maturity | null;
  materialAttribute: Supply | null;
  capabilities: { selfMade: boolean; outsourced: boolean; purchasable: boolean; bom: boolean } | null;
  erpTarget: {
    key: string;
    fields: ErpFieldStatus[];
    /** 本条是否已有 ERP 任务完成记录——纯规则阶段恒为 false，禁止伪装 */
    erpTaskCompleted: false;
  };
};

export type ResolveOptions = {
  allowedFinancialCategories: number[] | null;
  supplyAllowed: Supply[] | null;
  categoryCandidates: Array<{ nodeId: string; path: string }> | null;
};

export type ResolveOutput = {
  ok: boolean;
  normalized: NormalizedInput | null;
  derived: DerivedValues | null;
  options: ResolveOptions;
  warnings: ResolveWarning[];
  errors: FieldError[];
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
