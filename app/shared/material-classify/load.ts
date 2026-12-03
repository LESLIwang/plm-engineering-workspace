/**
 * 规则包与目录快照的加载/校验（边界层）。
 *
 * 分工：本文件负责"把外部 JSON 变成可信对象"——结构校验 + 交叉校验 + 计算摘要；
 * resolve.ts 只接收已加载对象，不读文件、不读时钟、不查库。
 * 这样测试可以只用内存对象，也避免"解析函数顺手加载规则"的隐式依赖。
 */
import {
  CategorySnapshotSchema,
  RulePackSchema,
  type CategorySnapshot,
  type LoadedRulePack,
  type RulePack,
  type Supply,
} from './contract';
import { computeRulesDigest } from './digest';

export type ConfigIssue = { path: string; message: string };

export class MaterialClassifyConfigError extends Error {
  readonly code = 'RULESET_INVALID';
  readonly issues: ConfigIssue[];

  constructor(issues: ConfigIssue[]) {
    super(`规则包不合法：${issues.map((item) => `${item.path} ${item.message}`).join('；')}`);
    this.name = 'MaterialClassifyConfigError';
    this.issues = issues;
  }
}

const CATEGORY_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const SUPPLIES = ['外购', '自制', '委外', '自制+委外'];

/**
 * 规范非负十进制字符串：无前导零、无尾随零、无空小数位。
 * 允许 `0`、`3000`、`0.0001`、`3000.5`；拒绝 `03000`、`3000.`、`3000.50`、
 * 负数、币符、千分位、科学计数法、任意文本。
 *
 * 为什么在加载边界判：比较器只接受这种形式；把 `not-a-number` 放进去，
 * 字符串比较会给出"看起来正常"的 A/B 结果，等于静默关掉价格复核提示。
 */
const CANONICAL_DECIMAL = /^(0|[1-9]\d*)(\.\d*[1-9])?$/;

/** 该类别的有效供应集合（10 类必须有显式规则，避免默认「外购」分支回归）。 */
function allowedSuppliesOf(pack: RulePack, category: number): Supply[] | null {
  const specific = pack.supplyRules.byCategory[String(category)];
  if (specific) return specific.allowed;
  return category === 10 ? null : pack.supplyRules.defaultAllowed;
}

function zodIssues(error: { issues: ReadonlyArray<{ path: readonly PropertyKey[]; message: string }> }): ConfigIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.map((segment) => String(segment)).join('.') || '(root)',
    message: issue.message,
  }));
}

/** 交叉校验：结构合法不等于规则自洽。 */
function crossValidate(pack: RulePack): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const push = (path: string, message: string) => issues.push({ path, message });

  /* 工程类型 */
  const ids = new Set<string>();
  for (const type of pack.engineeringTypes) {
    if (ids.has(type.id)) push(`engineeringTypes.${type.id}`, '重复的工程类型 ID');
    ids.add(type.id);
    if (!CATEGORY_NUMBERS.includes(type.defaultCategory)) push(`engineeringTypes.${type.id}.defaultCategory`, '必须是 1–10');
    if (!type.allowedCategories.includes(type.defaultCategory)) push(`engineeringTypes.${type.id}`, '默认类别必须出现在 allowedCategories');
    for (const category of type.allowedCategories) {
      if (!CATEGORY_NUMBERS.includes(category)) push(`engineeringTypes.${type.id}.allowedCategories`, `未知类别 ${category}`);
    }
  }

  /* 类别政策 */
  const direct = new Set(pack.categoryPolicy.directCreate);
  const blocked = new Set(pack.categoryPolicy.notDirectlyCreatable);
  for (const category of CATEGORY_NUMBERS) {
    const inDirect = direct.has(category);
    const inBlocked = blocked.has(category);
    if (inDirect === inBlocked) push('categoryPolicy', `类别 ${category} 必须且只能出现在 directCreate / notDirectlyCreatable 之一`);
  }
  for (const key of Object.keys(pack.categoryPolicy.maturityInitialByCategory)) {
    if (!CATEGORY_NUMBERS.includes(Number(key))) push('categoryPolicy.maturityInitialByCategory', `未知类别 ${key}`);
    if (blocked.has(Number(key))) push('categoryPolicy.maturityInitialByCategory', `类别 ${key} 不直接新建，不应配置初始成熟度`);
  }

  /* 供应规则 */
  if (!pack.supplyRules.defaultAllowed.length) push('supplyRules.defaultAllowed', '不能为空');
  for (const [key, rule] of Object.entries(pack.supplyRules.byCategory)) {
    if (!CATEGORY_NUMBERS.includes(Number(key))) push('supplyRules.byCategory', `未知类别 ${key}`);
    for (const [from, to] of Object.entries(rule.convert ?? {})) {
      if (!SUPPLIES.includes(from)) push(`supplyRules.byCategory.${key}.convert`, `未知输入供应 ${from}`);
      if (!rule.allowed.includes(to)) push(`supplyRules.byCategory.${key}.convert`, `归一目标 ${to} 不在 allowed 内`);
    }
  }

  /* 能力开关：四种供应必须齐全 */
  for (const supply of SUPPLIES) {
    if (!pack.supplyCapabilities[supply]) push('supplyCapabilities', `缺少 ${supply} 的能力定义`);
  }

  /* ABC */
  if (!CANONICAL_DECIMAL.test(pack.abcRules.priceThreshold)) {
    push(
      'abcRules.priceThreshold',
      '必须是非负规范十进制字符串（无前导零、无尾随零、无空小数位；不得含币符/千分位/指数/任意文本）',
    );
  }
  for (const key of Object.keys(pack.abcRules.defaultByCategory)) {
    if (!CATEGORY_NUMBERS.includes(Number(key))) push('abcRules.defaultByCategory', `未知类别 ${key}`);
  }
  /** 旧候选细类结构仍做引用校验以兼容历史规则包；当前解析器不据此派生 ABC。 */
  if (pack.abcClasses) {
    if (Object.keys(pack.abcRules.defaultByCategory).length > 0) {
      push('abcRules.defaultByCategory', '启用 abcClasses 时不能再按财务类别默认，请把默认值收进细类清单');
    }
    const ids = new Set<string>();
    const names = new Set<string>();
    const typeIds = new Set(pack.engineeringTypes.map((type) => type.id));
    for (const item of pack.abcClasses) {
      if (ids.has(item.id)) push(`abcClasses.${item.id}`, '重复的细类 id');
      ids.add(item.id);
      if (names.has(item.name)) push(`abcClasses.${item.id}`, `细类名称重复：${item.name}`);
      names.add(item.name);
      for (const typeId of item.engineeringTypeIds) {
        if (!typeIds.has(typeId)) push(`abcClasses.${item.id}`, `引用不存在的工程类型 ${typeId}`);
      }
    }
  }

  /* 号池：共享池内的类型必须前缀/位数一致 */
  for (const pool of pack.numberRules.sharedPools) {
    const members = pool.map((id) => pack.engineeringTypes.find((type) => type.id === id));
    if (members.some((type) => !type)) { push('numberRules.sharedPools', '引用不存在的工程类型'); continue; }
    const first = members[0]!;
    if (members.some((type) => type!.code !== first.code || type!.digits !== first.digits)) {
      push('numberRules.sharedPools', `池 ${pool.join('/')} 内类型前缀或位数不一致`);
    }
  }

  /* ERP 目标：按解析器实际的业务键校验唯一性与完整性。
   *
   * 业务键：非 10 类 = 财务类别；10 类 = 财务类别 + 有效供应。
   * 只校验 key 唯一不够——两行不同 key、相同业务键时，解析器的 find()
   * 会静默取数组第一条，配置错误被掩盖成"业务结果"（B1-F3）。
   */
  const targetKeys = new Set<string>();
  const byBusinessKey = new Map<string, string>(); // 业务键 → 首个声明的 key
  for (const target of pack.erpTargets) {
    if (targetKeys.has(target.key)) push(`erpTargets.${target.key}`, '重复的 key');
    targetKeys.add(target.key);
    if (!CATEGORY_NUMBERS.includes(target.financialCategory)) push(`erpTargets.${target.key}`, '未知类别');
    if (target.financialCategory === 10) {
      if (!target.supply) push(`erpTargets.${target.key}`, '10 半成品必须按供应拆行');
    } else if (target.supply) {
      push(`erpTargets.${target.key}`, '非 10 类不应绑定具体供应');
    }
    if (target.businessStatus === 'pending' && target.tenantStatus === 'verified') {
      push(`erpTargets.${target.key}`, '业务规则未确认时不应声称租户已验证');
    }

    const businessKey = target.financialCategory === 10
      ? `10|${target.supply ?? ''}`
      : String(target.financialCategory);
    const firstKey = byBusinessKey.get(businessKey);
    if (firstKey) {
      push(
        `erpTargets.${target.key}`,
        `与 ${firstKey} 使用同一业务键（类别 ${target.financialCategory}`
          + `${target.financialCategory === 10 ? ` / 供应 ${target.supply ?? '空'}` : ''}），解析无法区分`,
      );
    } else {
      byBusinessKey.set(businessKey, target.key);
    }
  }

  for (const category of pack.categoryPolicy.directCreate) {
    if (category === 10) {
      const allowed = allowedSuppliesOf(pack, 10);
      if (!allowed) {
        push('supplyRules.byCategory.10', '10 半成品必须有显式供应规则（含外购→委外归一），不能依赖默认值');
        continue;
      }
      for (const supply of allowed) {
        if (!byBusinessKey.has(`10|${supply}`)) {
          push('erpTargets', `10 半成品缺少供应「${supply}」的 ERP 目标`);
        }
      }
      for (const target of pack.erpTargets) {
        if (target.financialCategory === 10 && target.supply && !allowed.includes(target.supply)) {
          push(`erpTargets.${target.key}`, `供应「${target.supply}」不在 10 类允许供应内，该目标不可达`);
        }
      }
      continue;
    }
    if (!byBusinessKey.has(String(category))) {
      push('erpTargets', `可直接新建的类别 ${category} 缺少 ERP 目标`);
    }
  }

  return issues;
}

/** 加载规则包：结构校验 → 交叉校验 → 计算摘要（不含 digest 字段）。 */
export function loadRulePack(raw: unknown): LoadedRulePack {
  const parsed = RulePackSchema.safeParse(raw);
  if (!parsed.success) throw new MaterialClassifyConfigError(zodIssues(parsed.error));
  const issues = crossValidate(parsed.data);
  if (issues.length) throw new MaterialClassifyConfigError(issues);
  return { ...parsed.data, digest: computeRulesDigest(parsed.data) };
}

/** 加载目录快照：只做结构校验；digest 由提供方给出（应用层负责来源可信）。 */
export function loadCategorySnapshot(raw: unknown): CategorySnapshot {
  const parsed = CategorySnapshotSchema.safeParse(raw);
  if (!parsed.success) throw new MaterialClassifyConfigError(zodIssues(parsed.error));

  /* 快照身份唯一性：同一 nodeId 出现两次，后续候选/解析就无法区分"同一个末级"，
   * 会在不同工程类型下重复放行。fixture 与 configured 都走这里，口径只此一处。
   * 按数组位置给路径，便于直接定位到文件里的第几行节点。 */
  const seen = new Set<string>();
  const issues: ConfigIssue[] = [];
  parsed.data.nodes.forEach((node, index) => {
    if (seen.has(node.nodeId)) {
      issues.push({ path: `nodes.${index}.nodeId`, message: `重复的 nodeId：${node.nodeId}` });
    }
    seen.add(node.nodeId);
  });
  if (issues.length) throw new MaterialClassifyConfigError(issues);

  return parsed.data;
}
