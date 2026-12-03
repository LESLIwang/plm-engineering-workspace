 
import {
  computeRulesDigest,
  type NormalizedInput,
  type Supply,
} from '../../../shared/material-classify';
import { miError } from './errors';

export type MaterialKeys = { nameKey: string; specKey: string };

/**
 * 逐字比较键：JS `trim()` 去首尾空白，内部字符原样保留。
 * 空值直接拒绝——占用表有 `length>0` 约束，到这里就报字段错误，别等到 SQL 报错。
 */
export function materialKeys(name: string, spec: string): MaterialKeys {
  const nameKey = name.trim();
  const specKey = spec.trim();
  const details: Array<{ field: string; message: string }> = [];
  if (!nameKey) details.push({ field: 'name', message: '名称为空（trim 后）' });
  if (!specKey) details.push({ field: 'spec', message: '规格为空（trim 后）' });
  if (details.length) throw miError('MI_VALIDATION_FAILED', '名称或规格为空', details);
  return { nameKey, specKey };
}

/** 旧供应枚举投影：只有能无损表达时才写；「自制+委外」旧枚举没有对应值 → NULL */
const SUP_TYPE: Record<Supply, string | null> = {
  自制: 'SELF',
  外购: 'PURCHASED',
  委外: 'OUTSOURCED',
  '自制+委外': null,
};

/** 旧物料属性（MAT_PROP 字典）：同样只有单一供应才能无损表达 */
const MAT_PROP: Record<Supply, string | null> = {
  自制: 'SELF',
  外购: 'PURCHASE',
  委外: 'SUBCONTRACT',
  '自制+委外': null,
};

export type LegacyProjection = {
  /** 财务大类文本；10 半成品在业务说明书 §13 明确为 '10'，且不参与永久号池 */
  codePrefix: string;
  supType: string | null;
  matProp: string | null;
  baseUom: string;
  /** 技术分类末级；示例树/夹具的 nodeId 不是数据库 id 时为 null */
  matGroupId: number | null;
  categoryPathText: string;
};

/**
 * 由 B1 规范化结果得出旧列投影。
 * 不在这里推断任何规则：供应、单位、类别都已经是 B1 的结论。
 */
export function legacyProjection(
  normalized: NormalizedInput,
  categoryNodeId: number | null,
): LegacyProjection {
  const supply = normalized.supply.effective;
  return {
    codePrefix: String(normalized.financialCategory.value),
    supType: SUP_TYPE[supply],
    matProp: MAT_PROP[supply],
    baseUom: normalized.unit!.code,
    matGroupId: categoryNodeId,
    categoryPathText: normalized.category?.path ?? '',
  };
}

 
export function poolOf(normalized: NormalizedInput): { poolKey: string; digits: number } {
  return { poolKey: normalized.engineeringType.code, digits: normalized.engineeringType.digits };
}

/**
 * 幂等指纹：内容 + 规则依据 + 目录上下文 + 操作者。
 * 用 B1 的 stableStringify（键排序）保证同内容不同字段顺序得到同一指纹。
 */
export function fingerprintCreate(input: {
  actorId: number;
  payload: unknown;
  managedFolderId: number | null;
  rulesetVersion: string;
  rulesetDigest: string;
}): string {
  return computeRulesDigest({
    kind: 'material.create.v1',
    actorId: input.actorId,
    payload: input.payload,
    managedFolderId: input.managedFolderId,
    rulesetVersion: input.rulesetVersion,
    rulesetDigest: input.rulesetDigest,
  });
}

export function fingerprintRename(input: {
  actorId: number;
  materialId: number;
  revisionId: number;
  newName: string;
  expectedRevision: number;
}): string {
  return computeRulesDigest({ kind: 'material.rename.v1', ...input });
}

