 
import rules from './erp-rules.json';
import { resolveUomInput, uomName } from './uom';

export const RULESET: string = rules.ruleset;
export const RULESET_VERSION: string = rules.ruleset_version;

type ClassificationRow = {
  id: string;
  asset: boolean;
  attribute: string;
  erp_material_type: string;
  inventory_class_name: string;
  inventory_class_code: string;
  business_attr_names: string[];
  business_attr_codes: string[];
};

const CLASSIFICATION = rules.classification as ClassificationRow[];
const ATTRIBUTE_ALIASES = rules.attribute_aliases as Record<string, string>;
const BLOCKED = rules.attributes_blocked as Record<string, string>;
const SWITCHES = rules.capability_switches as Record<string, Record<string, string>>;
const ASSET_POLICY = rules.asset_attribute_policy;
const ASSET = rules.asset;
const MULTI = rules.multi_value;
const PHYSICAL = rules.units.physical as Record<string, string>;
const LEGACY_MERGE = rules.units.legacy_merge as Record<string, string>;

export type ErpRuleErrorCode =
  | 'E_UNIT_PHYSICAL'
  | 'E_UNIT_UNKNOWN'
  | 'E_ATTRIBUTE_MISSING'
  | 'E_ATTRIBUTE_UNSUPPORTED'
  | 'E_ASSET_VALUE'
  | 'E_ASSET_ATTRIBUTE_CONFLICT';

export class ErpRuleError extends Error {
  code: ErpRuleErrorCode;

  constructor(code: ErpRuleErrorCode, message: string) {
    super(message);
    this.name = 'ErpRuleError';
    this.code = code;
  }
}

export type ErpResolution = {
  unit_code: string;
  unit_name: string;
  unit_raw: string;
  unit_normalized_from: string;
  attribute: string;
  attribute_input: string;
  asset: boolean;
  asset_value: '是' | '否';
  asset_defaulted: boolean;
  erp_material_type: string;
  inventory_class_code: string;
  inventory_class_name: string;
  business_attr_codes: string;
  business_attr_names: string;
  switches: Record<string, string>;
  classification_id: string;
  ruleset: string;
  ruleset_version: string;
};

/** 资产标记：空 = 没填（按默认「否」并标记 defaulted），不是用户说过否 */
export function normalizeAsset(raw: string | null | undefined): { value: '是' | '否'; defaulted: boolean } {
  const text = String(raw ?? '').trim();
  if (!text) return { value: ASSET.default as '是' | '否', defaulted: true };
  if (!ASSET.values.includes(text)) {
    throw new ErpRuleError('E_ASSET_VALUE', `「是否为固定资产」只能填「是」或「否」，实际是「${text}」`);
  }
  return { value: text as '是' | '否', defaulted: false };
}

export function normalizeAttribute(raw: string | null | undefined): string {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  return ATTRIBUTE_ALIASES[text] ?? text;
}

export function attributeProblem(attribute: string): { code: ErpRuleErrorCode; message: string } | null {
  if (!attribute) return { code: 'E_ATTRIBUTE_MISSING', message: '物料属性（供应属性）为空，工具不猜' };
  if (BLOCKED[attribute]) return { code: 'E_ATTRIBUTE_UNSUPPORTED', message: BLOCKED[attribute] };
  if (!SWITCHES[attribute]) {
    return {
      code: 'E_ATTRIBUTE_UNSUPPORTED',
      message: `物料属性「${attribute}」没有对应的 ERP 规则（本规则只定义 自制/外购/委外）`,
    };
  }
  return null;
}

function resolveUnit(raw: string | null | undefined): { code: string; name: string; raw: string } {
  const text = String(raw ?? '').trim();
  const resolved = resolveUomInput(text);
  if (!resolved.ok) {
    const physicalKey = text.toLowerCase();
    const isPhysical = Boolean(PHYSICAL[physicalKey] ?? PHYSICAL[text]);
    if (isPhysical) {
      const display = PHYSICAL[physicalKey] ?? PHYSICAL[text] ?? text;
      throw new ErpRuleError(
        'E_UNIT_PHYSICAL',
        `「${text}」（${display}）是物理量单位，本轮没有数量换算授权，不能只改标签；请按七项标准单位填写`,
      );
    }
    throw new ErpRuleError('E_UNIT_UNKNOWN', resolved.reason);
  }
  return { code: resolved.code, name: uomName(resolved.code) ?? resolved.code, raw: text };
}

/**
 * 单行解析：单位 → 资产/属性 → ERP 物料类型/存货类别/业务属性/能力开关。
 * 语义与 Python 侧一致（含"资产只能外购"的冲突处理）。
 */
export function resolveMaterial(input: {
  unit: string | null | undefined;
  attribute: string | null | undefined;
  isFixedAsset?: string | null;
}): ErpResolution {
  const unit = resolveUnit(input.unit);
  const asset = normalizeAsset(input.isFixedAsset);
  const attribute = normalizeAttribute(input.attribute);

  const problem = attributeProblem(attribute);
  if (problem) throw new ErpRuleError(problem.code, problem.message);

  if (asset.value === '是' && attribute !== ASSET_POLICY.forced_attribute) {
    throw new ErpRuleError(
      'E_ASSET_ATTRIBUTE_CONFLICT',
      ASSET_POLICY.error_text.replace('{attribute}', attribute || '（空）'),
    );
  }

  const row = CLASSIFICATION.find((item) => item.asset === (asset.value === '是') && item.attribute === attribute);
  if (!row) {
    throw new ErpRuleError(
      'E_ATTRIBUTE_UNSUPPORTED',
      `没有匹配的 ERP 分类规则：资产=${asset.value}、属性=${attribute}`,
    );
  }

  const switches = { ...SWITCHES[attribute] };
  const resolution: ErpResolution = {
    unit_code: unit.code,
    unit_name: unit.name,
    unit_raw: unit.raw,
    unit_normalized_from: unit.raw,
    attribute,
    attribute_input: String(input.attribute ?? '').trim(),
    asset: asset.value === '是',
    asset_value: asset.value,
    asset_defaulted: asset.defaulted,
    erp_material_type: row.erp_material_type,
    inventory_class_code: row.inventory_class_code,
    inventory_class_name: row.inventory_class_name,
    business_attr_codes: row.business_attr_codes.join(MULTI.separator),
    business_attr_names: row.business_attr_names.join(MULTI.separator),
    switches,
    classification_id: row.id,
    ruleset: RULESET,
    ruleset_version: RULESET_VERSION,
  };
  // 与 Python 侧对齐：能力开关另给扁平键（switch_bom / switch_purchase …），
  // cases.json 用扁平键逐项对拍，两边不必共享内部结构
  for (const [key, value] of Object.entries(switches)) {
    (resolution as unknown as Record<string, string>)[`switch_${key}`] = value;
  }
  return resolution;
}

/** 多值字段只允许英文逗号：中文逗号/顿号/分号会被 ERP 判成错误 */
export function multiValueProblem(text: string | null | undefined): string {
  const value = String(text ?? '');
  for (const bad of MULTI.separator_forbidden) {
    if (value.includes(bad)) return `多值字段只能用英文逗号分隔，实际出现了「${bad}」`;
  }
  return '';
}

export function classificationTable(): Array<Record<string, string>> {
  return CLASSIFICATION.map((row) => ({
    是否固定资产: row.asset ? '是' : '否',
    物料属性: row.attribute,
    ERP物料类型: row.erp_material_type,
    存货类别: row.inventory_class_name,
    存货类别编码: row.inventory_class_code,
    业务属性: row.business_attr_names.join(MULTI.separator),
    业务属性编码: row.business_attr_codes.join(MULTI.separator),
  }));
}

/** 历史值（base_uom 存的是旧写法）在导出前统一成规范编码；不认识就返回 null 交给调用方报错 */
export function canonicalUnitOrNull(stored: string | null | undefined): string | null {
  const text = String(stored ?? '').trim();
  if (!text) return null;
  if (LEGACY_MERGE[text]) return LEGACY_MERGE[text];
  const resolved = resolveUomInput(text);
  return resolved.ok ? resolved.code : null;
}
