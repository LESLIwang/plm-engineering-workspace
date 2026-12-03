import type { ErpCategoryNode } from './erp-category';

 

 
export const FINANCE_CLASS_NAMES: Record<string, string> = {
  '1': '生产类物料',
  '2': '外购成品',
  '3': '研发类物料',
  '4': '生产耗材',
  '5': '产成品',
  '6': '工具类',
  '7': '工装类',
  '8': '固定资产',
  '9': '技术服务',
  '10': '半成品',
};

export function financeClassLabel(financialCategory: number | string | null | undefined): string {
  if (financialCategory === null || financialCategory === undefined || financialCategory === '') return '未分类';
  const text = String(financialCategory);
  return FINANCE_CLASS_NAMES[text] ? `财务类别 ${text}（${FINANCE_CLASS_NAMES[text]}）` : `财务类别 ${text}`;
}

export type ErpRootClass = { code: string; name: string; path: string };

 
export function rootClassOf(code: string, byCode: Map<string, ErpCategoryNode>): ErpRootClass | null {
  let node = byCode.get(String(code ?? '').trim());
  if (!node) return null;
  const seen = new Set<string>();
  while (node.parent) {
    if (seen.has(node.code)) return null;
    seen.add(node.code);
    const parent = byCode.get(node.parent);
    if (!parent) return null;
    node = parent;
  }
  return { code: node.code, name: node.name, path: node.path };
}

 
export function leavesUnder(financialCategory: number, byCode: Map<string, ErpCategoryNode>): ErpCategoryNode[] {
  const target = String(financialCategory);
  const out: ErpCategoryNode[] = [];
  for (const node of byCode.values()) {
    if (!node.leaf) continue;
    const root = rootClassOf(node.code, byCode);
    if (root && root.code === target) out.push(node);
  }
  return out.sort((a, b) => a.code.localeCompare(b.code));
}

function sampleLeaves(nodes: ErpCategoryNode[], limit = 3): string {
  const shown = nodes.slice(0, limit).map((node) => `${node.code} ${node.name}`).join('、');
  return nodes.length > limit ? `${shown} 等 ${nodes.length} 个` : shown;
}

export type LeafClassCheck =
  | { ok: true; root: ErpRootClass }
  | { ok: false; reason: string; root: ErpRootClass | null; expectedRoot: string };

 
export function checkLeafClass(input: {
  leafCode: string | null | undefined;
  financialCategory: number | null | undefined;
  byCode: Map<string, ErpCategoryNode>;
}): LeafClassCheck {
  const expectedRoot = input.financialCategory === null || input.financialCategory === undefined
    ? '' : String(input.financialCategory);
  if (!expectedRoot) {
    return {
      ok: false, root: null, expectedRoot,
      reason: '这一行没有财务类别（版本未分类），无法判断 ERP 末级分类是否属于同一类',
    };
  }
  const code = String(input.leafCode ?? '').trim();
  if (!code) {
    return { ok: false, root: null, expectedRoot, reason: '这一行还没有 ERP 末级分类' };
  }
  const root = rootClassOf(code, input.byCode);
  if (!root) {
    return {
      ok: false, root: null, expectedRoot,
      reason: `分类编码 ${code} 不在 ERP 分类字典里（或父链断了），无法判断它属于哪一类`,
    };
  }
  if (root.code === expectedRoot) return { ok: true, root };

  const candidates = leavesUnder(Number(input.financialCategory), input.byCode);
  const hint = candidates.length
    ? `这一类只能挂：${sampleLeaves(candidates)}`
    : `字典里没有 ${expectedRoot} 类的末级分类，请先补分类字典`;
  return {
    ok: false, root, expectedRoot,
    reason: `ERP 分类 ${code}（${root.name}）属于「${root.name}」分支，与这颗料的${financeClassLabel(expectedRoot)}不是同一类；${hint}`,
  };
}

export type CodeUsageKey = 'verify' | 'production' | 'trial' | 'formal' | 'single';

const USAGE_TEXT: Record<CodeUsageKey, string> = {
  verify: '验证码', production: '生产码', trial: '试制码', formal: '正式码', single: '单码',
};

function normalizeUsage(raw: string | null | undefined): CodeUsageKey | null {
  const text = String(raw ?? '').trim();
  return text === 'verify' || text === 'production' || text === 'trial' || text === 'formal' || text === 'single'
    ? text : null;
}

function normalizeMaturity(raw: string | null | undefined): 'T1' | 'T2' | 'T3' | null {
  const text = String(raw ?? '').trim().toUpperCase();
  return text === 'T1' || text === 'T2' || text === 'T3' ? text : null;
}

 
export type PrefixRule =
  | { ok: true; prefixes: string[]; usage: CodeUsageKey | null; note: string | null }
  | { ok: false; kind: 'no_finance'; expected: string[]; usage: null; reason: string }
  | { ok: false; kind: 'undetermined'; expected: string[]; usage: null; reason: string };

export function allowedCodePrefixes(
  financialCategory: number | null | undefined,
  usage: string | null | undefined,
  maturity?: string | null,
): PrefixRule {
  if (financialCategory === null || financialCategory === undefined) {
    return {
      ok: false, kind: 'no_finance', expected: [], usage: null,
      reason: '这一行没有财务类别（版本未分类），无法判断料号该用哪个前缀',
    };
  }
  const fc = Number(financialCategory);
  if (!Number.isFinite(fc)) {
    return {
      ok: false, kind: 'no_finance', expected: [], usage: null,
      reason: `财务类别「${String(financialCategory)}」不是数字，无法判断料号前缀`,
    };
  }
  const frozen = normalizeUsage(usage);
  const stage = normalizeMaturity(maturity);

  if (frozen) {
    if (frozen === 'single') return { ok: true, prefixes: [], usage: frozen, note: null };
    const prefix = frozen === 'verify' ? '3' : frozen === 'production' ? '1' : String(fc);
    const note = (frozen === 'trial' || frozen === 'formal') && stage === null
      ? '试制与正式共用同一财务前缀，按类别即可核对'
      : null;
    return { ok: true, prefixes: [prefix], usage: frozen, note };
  }

  if (fc === 3) {
    if (stage === 'T1') return { ok: true, prefixes: ['3'], usage: 'verify', note: null };
    if (stage === 'T2' || stage === 'T3') return { ok: true, prefixes: ['1'], usage: 'production', note: null };
    return {
      ok: false, kind: 'undetermined', expected: [], usage: null,
      reason: '3 类 T1 发验证码（3 前缀）、T2/T3 发生产码（1 前缀），这一行既没有记录用途、'
        + '也没有可证明的当时成熟度：1 与 3 都可能对，不能凭前缀放行，需先补当时的映射或转人工核对',
    };
  }
  if (fc === 5 || fc === 10) {
    const stageUsage: CodeUsageKey = stage === 'T1' ? 'trial' : 'formal';
    return {
      ok: true, prefixes: [String(fc)], usage: stageUsage,
      note: stage === null ? '试制与正式共用同一财务前缀，按类别即可核对' : null,
    };
  }
  if (fc === 1) return { ok: true, prefixes: ['1'], usage: 'production', note: null };
  if ([2, 4, 6, 7, 8, 9].includes(fc)) return { ok: true, prefixes: [], usage: 'single', note: null };
  return {
    ok: false, kind: 'undetermined', expected: [], usage: null,
    reason: `财务类别 ${fc} 不在 MATURITY-01 的财务范围内，无法判断料号前缀`,
  };
}

export type CodePrefixCheck =
  | { ok: true; expected: string[]; usage: CodeUsageKey | null; note: string | null }
  | {
    ok: false;
    kind: 'mismatch' | 'undetermined' | 'no_finance';
    expected: string[];
    usage: CodeUsageKey | null;
    reason: string;
  };

 
export function checkCodePrefix(input: {
  code: string | null | undefined;
  financialCategory: number | null | undefined;
  usage?: string | null;
  maturity?: string | null;
}): CodePrefixCheck {
  const code = String(input.code ?? '').trim();
  const allowed = allowedCodePrefixes(input.financialCategory, input.usage, input.maturity);
  if (!allowed.ok) {
    return { ok: false, kind: allowed.kind, expected: allowed.expected, usage: allowed.usage, reason: allowed.reason };
  }
  if (allowed.prefixes.length === 0) {
    return { ok: true, expected: [], usage: allowed.usage, note: allowed.note };
  }
  if (!code) {
    return {
      ok: false, kind: 'mismatch', expected: allowed.prefixes, usage: allowed.usage,
      reason: '这一行还没有 ERP 编码，无法核对前缀',
    };
  }
  if (allowed.prefixes.some((prefix) => code.startsWith(prefix))) {
    return { ok: true, expected: allowed.prefixes, usage: allowed.usage, note: allowed.note };
  }
  const label = allowed.usage ? USAGE_TEXT[allowed.usage] : '料号';
  const expectedText = allowed.prefixes.map((prefix) => `${prefix} 开头`).join(' 或 ');
  return {
    ok: false, kind: 'mismatch', expected: allowed.prefixes, usage: allowed.usage,
    reason: `这颗料是${financeClassLabel(input.financialCategory)}，${label}应为 ${expectedText}，`
      + `但 ERP 编码 ${code} 不是：属错类编码，不能回填/建料`,
  };
}
