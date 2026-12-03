/**
 * 物料建料输入的纯规则解析。
 *
 * 边界（务必保持）：
 *  - 不读文件/数据库/网络/时钟/随机数，不写任何外部状态；
 *  - 不改入参（对象可能被调用方冻结）；
 *  - 不占号、不查重、不判用户权限——这些是应用层职责；
 *  - 规则全部来自显式传入的 rulePack；目录候选来自显式快照。
 *
 * 输出约定：`ok=false` 时 normalized/derived 为 null，不造一个"看起来有效"的默认对象；
 * 同时仍返回 options（可供界面提示）与 ids（规则/快照版本）。
 */
import { resolveUomInput, uomName, UOM_CODES } from '../uom';
import { isGreaterThan, parseAmountText } from './decimal';
import { MODULE_VERSION } from './version';
import type {
  Abc,
  DerivedValues,
  ErpFieldStatus,
  FieldError,
  LoadedRulePack,
  NormalizedInput,
  OptionalFields,
  ResolveContext,
  ResolveInput,
  ResolveOptions,
  ResolveOutput,
  ResolveWarning,
  Supply,
} from './contract';
import { ABC_TRACEABILITY_MEANING, ResolveInputSchema } from './contract';

/** 规则编号：与 RULE-INDEX.md 一一对应，便于把错误回溯到业务来源。 */
const RULE = {
  required: 'R-FIELD-REQUIRED',
  type: 'R-TYPE-17',
  category: 'R-CATEGORY-LEAF',
  categoryAllow: 'R-CATEGORY-ALLOW',
  supply: 'R-SUPPLY',
  uom: 'R-UOM-7',
  price: 'R-PRICE-TEXT',
  abcDefault: 'R-ABC-DEFAULT',
  abcPrice: 'R-ABC-PRICE-REVIEW',
  abcClass: 'R-ABC-CLASS-LEGACY',
  erp: 'R-ERP-TARGET',
  erpTenant: 'R-ERP-TENANT',
  number: 'R-NUMBER-SAMPLE',
  j02: 'J02',
} as const;

function normalizeOptional(input: ResolveInput['optional']): OptionalFields {
  const text = (value: string | null | undefined): string | null => {
    if (value === null || value === undefined) return null;
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  };
  return {
    drawingNo: text(input?.drawingNo),
    drawingVersion: text(input?.drawingVersion),
    brand: text(input?.brand),
    legacyCode: text(input?.legacyCode),
    remark: text(input?.remark),
  };
}

/** 该类别允许的供应能力：有专属规则用专属，否则用通用默认。 */
function supplyRuleFor(pack: LoadedRulePack, category: number): { allowed: Supply[]; convert: Record<string, Supply> } {
  const specific = pack.supplyRules.byCategory[String(category)];
  if (specific) return { allowed: specific.allowed, convert: specific.convert ?? {} };
  return { allowed: pack.supplyRules.defaultAllowed, convert: {} };
}

export function resolveMaterialInput(rawInput: unknown, context: ResolveContext): ResolveOutput {
  const pack = context.rulePack;
  const snapshot = context.categorySnapshot;
  const errors: FieldError[] = [];
  const warnings: ResolveWarning[] = [];

  const ids: ResolveOutput['ids'] = {
    rulesetId: pack.rulesetId,
    rulesetVersion: pack.version,
    rulesetDigest: pack.digest,
    moduleVersion: MODULE_VERSION,
    contractVersion: pack.contractVersion,
    categorySnapshotId: snapshot.snapshotId,
    categorySnapshotVersion: snapshot.version,
    categorySnapshotDigest: snapshot.digest,
  };

  const fail = (): ResolveOutput => ({
    ok: false,
    normalized: null,
    derived: null,
    options: { allowedFinancialCategories: null, supplyAllowed: null, categoryCandidates: null },
    warnings,
    errors,
    ids,
  });

  /* 0. 结构与越界字段：schema 拒绝未声明字段（不信任客户端自报身份/状态） */
  const parsed = ResolveInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      errors.push({
        field: issue.path.join('.') || '(root)',
        code: 'INVALID_SHAPE',
        message: issue.message,
        ruleRef: RULE.required,
      });
    }
    return fail();
  }
  const input = parsed.data;

  /* 1. 名称/规格：只 trim 首尾，不做大小写或全角归一 */
  const name = input.name.trim();
  const spec = input.spec.trim();
  if (!name) errors.push({ field: 'name', code: 'REQUIRED', message: '请填写物料名称', ruleRef: RULE.required });
  if (!spec) errors.push({ field: 'spec', code: 'REQUIRED', message: '请填写规格型号', ruleRef: RULE.required });

  /* 2. 工程类型 */
  const type = pack.engineeringTypes.find((item) => item.id === input.engineeringTypeId) ?? null;
  if (!type) {
    errors.push({
      field: 'engineeringTypeId',
      code: 'TYPE_UNKNOWN',
      message: `未知工程类型：${input.engineeringTypeId}`,
      ruleRef: RULE.type,
    });
  }

  /* 3. 目录：单候选自动带出；多候选必须选；非末级/错类型拒绝 */
  const candidates = type
    ? snapshot.nodes.filter((node) => node.leaf && node.engineeringTypeIds.includes(type.id))
    : [];
  let category: NormalizedInput['category'] = null;
  if (type) {
    if (input.categoryNodeId) {
      const node = snapshot.nodes.find((item) => item.nodeId === input.categoryNodeId);
      if (!node) {
        errors.push({ field: 'categoryNodeId', code: 'CATEGORY_UNKNOWN', message: '所选分类不在当前目录快照中', ruleRef: RULE.category });
      } else if (!node.leaf) {
        errors.push({ field: 'categoryNodeId', code: 'CATEGORY_NOT_LEAF', message: `「${node.path}」不是末级分类，不能挂料`, ruleRef: RULE.category });
      } else if (!node.engineeringTypeIds.includes(type.id)) {
        errors.push({ field: 'categoryNodeId', code: 'CATEGORY_TYPE_MISMATCH', message: `「${node.path}」不属于工程类型「${type.name}」`, ruleRef: RULE.category });
      } else {
        category = { nodeId: node.nodeId, path: node.path, source: 'provided' };
      }
    } else if (candidates.length === 0) {
      errors.push({ field: 'categoryNodeId', code: 'CATEGORY_NONE', message: `工程类型「${type.name}」没有可挂料的末级分类`, ruleRef: RULE.category });
    } else if (candidates.length > 1) {
      errors.push({
        field: 'categoryNodeId',
        code: 'CATEGORY_AMBIGUOUS',
        message: `工程类型「${type.name}」有 ${candidates.length} 个候选末级，请明确选择`,
        ruleRef: RULE.category,
      });
    } else {
      category = { nodeId: candidates[0]!.nodeId, path: candidates[0]!.path, source: 'auto' };
    }
  }

   
  let unit: NormalizedInput['unit'] = null;
  if (!input.unit || !input.unit.trim()) {
    errors.push({ field: 'unit', code: 'REQUIRED', message: '请选择基本单位', ruleRef: RULE.uom });
  } else {
    const resolved = resolveUomInput(input.unit);
    const code: unknown = resolved.ok ? resolved.code : null;
    if (!resolved.ok || typeof code !== 'string' || !UOM_CODES.includes(code)) {
      errors.push({
        field: 'unit',
        code: 'UNIT_UNKNOWN',
        message: resolved.ok
          ? `「${input.unit}」不是有效的单位编码，只能选择 7 项之一`
          : resolved.reason,
        ruleRef: RULE.uom,
      });
    } else {
      unit = { code, name: uomName(code) ?? code, via: resolved.via };
    }
  }

  /* 5. 财务类别：改选必须在允许列表；1 类不可直接新建 */
  const override = input.financialCategoryOverride ?? null;
  const categoryValue = override ?? type?.defaultCategory ?? null;
  const allowedCategories = type ? type.allowedCategories : null;
  if (type && categoryValue !== null) {
    if (pack.categoryPolicy.notDirectlyCreatable.includes(categoryValue)) {
      errors.push({ field: 'financialCategoryOverride', code: 'CATEGORY_NOT_DIRECT', message: `${categoryValue} 类不直接新建，只能由成熟度流程产生`, ruleRef: RULE.categoryAllow });
    } else if (!type.allowedCategories.includes(categoryValue)) {
      errors.push({
        field: 'financialCategoryOverride',
        code: 'CATEGORY_NOT_ALLOWED',
        message: `工程类型「${type.name}」不允许财务类别 ${categoryValue}`,
        ruleRef: RULE.categoryAllow,
      });
    }
  }

   
  let supply: NormalizedInput['supply'] | null = null;
  const supplyRule = categoryValue !== null ? supplyRuleFor(pack, categoryValue) : null;
  const supplyAllowed = supplyRule ? supplyRule.allowed : null;
  if (!input.supply) {
    errors.push({ field: 'supply', code: 'REQUIRED', message: '请选择供应能力', ruleRef: RULE.supply });
  } else if (supplyRule) {
    const effective = supplyRule.convert[input.supply] ?? input.supply;
    if (!supplyRule.allowed.includes(effective)) {
      errors.push({
        field: 'supply',
        code: 'SUPPLY_NOT_ALLOWED',
        message: `财务类别 ${categoryValue} 不支持供应能力「${input.supply}」`,
        ruleRef: RULE.supply,
      });
    } else {
      const converted = effective !== input.supply;
      supply = { input: input.supply, effective, converted };
      if (converted) {
        warnings.push({
          code: 'SUPPLY_CONVERTED',
          message: `原输入「${input.supply}」已按 J02 归为「${effective}」：10 半成品不设外购分支`,
          ruleRef: RULE.j02,
        });
      }
    }
  }

  /* 7. 价格：空白未知；非空必须是合法金额；0 是已知价格 */
  const rawPrice = input.priceText === null ? null : input.priceText;
  const amount = parseAmountText(rawPrice);
  let priceStatus: 'unknown' | 'valid' | 'invalid';
  let priceAmount: string | null = null;
  if (!amount.ok) {
    priceStatus = 'invalid';
    errors.push({
      field: 'priceText',
      code: 'INVALID_NUMBER',
      message: amount.reason === 'EMPTY_BODY' ? '只填了币符，没有金额' : '金额格式不正确：可留空，或填数字（支持千分位与小数）',
      ruleRef: RULE.price,
    });
  } else if (amount.text === null) {
    priceStatus = 'unknown';
  } else {
    priceStatus = 'valid';
    priceAmount = amount.text;
  }

   
  const manualAbc: Abc | null = input.manualAbc ?? null;
  if (input.abcClassId) {
    warnings.push({
      code: 'LEGACY_ABC_CLASS_IGNORED',
      message: '旧「ABC 细类」输入不再参与计算；请按 A/B/C 含义重新确认人工选择，或采用当前默认。',
      ruleRef: RULE.abcClass,
    });
  }
  const defaultAbc: Abc = categoryValue !== null
    ? pack.abcRules.defaultByCategory[String(categoryValue)] ?? pack.abcRules.defaultOtherwise
    : pack.abcRules.defaultOtherwise;
  const priceReviewRequired = priceStatus === 'valid' && priceAmount !== null
    && isGreaterThan(priceAmount, pack.abcRules.priceThreshold);
  const effectiveAbc: Abc = manualAbc ?? defaultAbc;
  const abcSource: 'manual' | 'default' = manualAbc ? 'manual' : 'default';
  const abcMeaning = ABC_TRACEABILITY_MEANING[effectiveAbc];
  const priceFact = priceStatus === 'valid' && priceAmount !== null
    ? (priceReviewRequired
      ? `参考价 ¥${priceAmount} > ${pack.abcRules.priceThreshold}，请复核分级（不自动改级、不锁级）`
      : `参考价 ¥${priceAmount}，不触发 >${pack.abcRules.priceThreshold} 复核`)
    : '参考价未知，不触发价格复核';
  const abcReason = manualAbc
    ? `人工选择 ${manualAbc}（${abcMeaning}）；${priceFact}`
    : `按财务类别 ${categoryValue} 默认 ${defaultAbc}（${abcMeaning}）；${priceFact}`;
  if (priceReviewRequired) {
    warnings.push({
      code: 'ABC_PRICE_REVIEW_RECOMMENDED',
      message: `参考价为人民币含税每基本单位 ¥${priceAmount}，严格大于 ${pack.abcRules.priceThreshold}；请复核 ABC，系统不自动改级、不锁级、不增加必填。`,
      ruleRef: RULE.abcPrice,
    });
  }

  /* 9. ERP 目标：按类别（10 类再按有效供应）取显式规则；缺失不猜 */
  const target = categoryValue === null
    ? null
    : pack.erpTargets.find((item) => item.financialCategory === categoryValue
      && (categoryValue === 10 ? item.supply === supply?.effective : item.supply === null)) ?? null;
  if (categoryValue !== null && !target) {
    errors.push({ field: 'financialCategoryOverride', code: 'ERP_TARGET_MISSING', message: `类别 ${categoryValue} 缺少 ERP 目标规则`, ruleRef: RULE.erp });
  }

  /* 10. 汇总：有任一错误即不产出 normalized/derived */
  if (errors.length > 0) {
    return {
      ok: false,
      normalized: null,
      derived: null,
      options: {
        allowedFinancialCategories: allowedCategories,
        supplyAllowed,
        categoryCandidates: candidates.map((node) => ({ nodeId: node.nodeId, path: node.path })),
      },
      warnings,
      errors,
      ids,
    };
  }

  /* 以下所有必填已通过，类型收窄为确定值 */
  const materialAttribute: Supply | null = target!.materialAttribute ?? supply!.effective;
  const capabilities = pack.supplyCapabilities[supply!.effective];
  const sharedPool = pack.numberRules.sharedPools.find((pool) => pool.includes(type!.id)) ?? null;
  const sampled = String(pack.numberRules.sampleValue).padStart(type!.digits, '0');
  const erpFields: ErpFieldStatus[] = [
    ['materialType', target!.materialType],
    ['inventoryClassCode', target!.inventoryClassCode],
    ['inventoryClassName', target!.inventoryClassName],
    ['businessAttrCode', target!.businessAttrCode],
    ['businessAttrName', target!.businessAttrName],
    ['materialAttribute', materialAttribute ?? ''],
  ].map(([field, value]) => ({
    field,
    value,
    businessStatus: target!.businessStatus,
    tenantStatus: target!.tenantStatus,
    evidence: target!.evidence,
    ruleRef: RULE.erp,
  }));
  if (capabilities) {
    erpFields.push(
      { field: 'selfMade', value: capabilities.selfMade ? '是' : '否', businessStatus: target!.businessStatus, tenantStatus: target!.tenantStatus, evidence: target!.evidence, ruleRef: RULE.erp },
      { field: 'outsourced', value: capabilities.outsourced ? '是' : '否', businessStatus: target!.businessStatus, tenantStatus: target!.tenantStatus, evidence: target!.evidence, ruleRef: RULE.erp },
      { field: 'purchasable', value: capabilities.purchasable ? '是' : '否', businessStatus: target!.businessStatus, tenantStatus: target!.tenantStatus, evidence: target!.evidence, ruleRef: RULE.erp },
      { field: 'bomAllowed', value: target!.bomAllowed ? '是' : '否', businessStatus: target!.businessStatus, tenantStatus: target!.tenantStatus, evidence: target!.evidence, ruleRef: RULE.erp },
    );
  }
  if (target!.tenantStatus === 'unverified') {
    warnings.push({
      code: 'ERP_TENANT_UNVERIFIED',
      message: 'ERP 目标为业务已定，但当前租户未验证；不代表本条已进入或完成 ERP',
      ruleRef: RULE.erpTenant,
    });
  }

  const normalized: NormalizedInput = {
    name,
    spec,
    engineeringType: { id: type!.id, code: type!.code, digits: type!.digits, name: type!.name },
    category,
    unit,
    supply: supply!,
    financialCategory: {
      value: categoryValue!,
      source: override !== null ? 'override' : 'default',
    },
    abc: {
      manual: manualAbc,
      effective: effectiveAbc,
      source: abcSource,
      locked: false,
      classId: null,
      className: null,
      priceReviewRequired,
      reason: abcReason,
    },
    price: { raw: rawPrice, amount: priceAmount, status: priceStatus },
    optional: normalizeOptional(input.optional),
    numberSample: {
      value: `${type!.code}${sampled}`,
      prefix: type!.code,
      digits: type!.digits,
      poolKey: sharedPool ? `shared:${sharedPool.join('+')}` : `prefix:${type!.code}`,
      sharedPool: Boolean(sharedPool),
      sampleOnly: true,
    },
  };

  const maturityRaw = pack.categoryPolicy.maturityInitialByCategory[String(categoryValue)];
  const derived: DerivedValues = {
    asset: categoryValue === 8,
    maturityInitial: (maturityRaw as DerivedValues['maturityInitial']) ?? null,
    materialAttribute,
    capabilities: capabilities
      ? { ...capabilities, bom: target!.bomAllowed }
      : null,
    erpTarget: { key: target!.key, fields: erpFields, erpTaskCompleted: false },
  };

  const options: ResolveOptions = {
    allowedFinancialCategories: allowedCategories,
    supplyAllowed,
    categoryCandidates: candidates.map((node) => ({ nodeId: node.nodeId, path: node.path })),
  };

  return { ok: true, normalized, derived, options, warnings, errors, ids };
}
