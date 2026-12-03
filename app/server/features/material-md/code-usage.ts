import { AppError } from '../../core/errors';

 

export type CodeUsage = 'verify' | 'production' | 'trial' | 'formal' | 'single';

export const CODE_USAGE_LABEL: Record<CodeUsage, string> = {
  verify: '验证码',
  production: '生产码',
  trial: '试制码',
  formal: '正式码',
  single: '单码',
};

 
function expectedPrefixOf(usage: CodeUsage, financialCategory: number): string | null {
  if (usage === 'verify') return '3';
  if (usage === 'production') return '1';
  if (usage === 'trial' || usage === 'formal') return String(financialCategory);
  return null;
}

/** 只按类别 + 成熟度判用途（组批时还没有 ERP 编码，不能用带前缀校验的版本） */
export type CodeUsageBase =
  | {
    ok: true;
    usage: CodeUsage;
    label: string;
    basis: string;
    expectedPrefix: string | null;
    financialCategory: number;
    maturity: string | null;
  }
  | { ok: false; reason: string };

export type CodeUsageResolution =
  | {
    ok: true;
    usage: CodeUsage;
    label: string;
    /** 给人看的一句依据，例如「财务类别 3 + 成熟度 T2 → 生产码（1 前缀）」 */
    basis: string;
    expectedPrefix: string | null;
    financialCategory: number;
    maturity: string | null;
  }
  | { ok: false; reason: string };

/** 3 类：普通研发（T1 验证 / T2、T3 生产） */
const RND_CATEGORY = 3;
/** 5 类产成品、10 类半成品：试制 / 正式 */
const TRIAL_FORMAL_CATEGORIES = new Set([5, 10]);
/** 2、4、6、7、8、9 类：单码共用，不加 T 阶段 */
const SINGLE_CODE_CATEGORIES = new Set([2, 4, 6, 7, 8, 9]);

function normalizeMaturity(raw: string | null | undefined): string | null {
  const text = String(raw ?? '').trim().toUpperCase();
  return text === 'T1' || text === 'T2' || text === 'T3' ? text : null;
}

 
export function resolveUsageByCategory(input: {
  financialCategory: number | null;
  maturity: string | null;
}): CodeUsageBase {
  const fc = input.financialCategory === null || input.financialCategory === undefined
    ? null : Number(input.financialCategory);
  if (!fc) {
    return { ok: false, reason: '版本没有物料类别（financial_category），无法判定料号用途' };
  }
  if (fc === 1) {
    return { ok: false, reason: '1 类生产码只能由成熟度流程产生，不在普通发布里直接给；请先走 T2 接管' };
  }

  const maturity = normalizeMaturity(input.maturity);
  let usage: CodeUsage;

  if (fc === RND_CATEGORY) {
    if (maturity === 'T1') usage = 'verify';
    else if (maturity === 'T2' || maturity === 'T3') usage = 'production';
    else {
      return {
        ok: false,
        reason: `3 类研发件缺成熟度（当前 ${input.maturity ?? '空'}）：T1 发验证码、T2/T3 发生产码，无法判定用途`,
      };
    }
  } else if (TRIAL_FORMAL_CATEGORIES.has(fc)) {
    if (maturity === 'T1') usage = 'trial';
    else if (maturity === 'T2' || maturity === 'T3') usage = 'formal';
    else {
      return {
        ok: false,
        reason: `${fc} 类缺成熟度（当前 ${input.maturity ?? '空'}）：T1 试制、T2/T3 正式，无法判定用途`,
      };
    }
  } else if (SINGLE_CODE_CATEGORIES.has(fc)) {
    usage = 'single';
  } else {
    return { ok: false, reason: `物料类别 ${fc} 不在 MATURITY-01 的财务范围内，无法判定料号用途` };
  }

  const label = CODE_USAGE_LABEL[usage];
  const expectedPrefix = expectedPrefixOf(usage, fc);
  const basis = usage === 'single'
    ? `财务类别 ${fc} → 单码共用（不加 T 阶段）`
    : `财务类别 ${fc} + 成熟度 ${maturity} → ${label}${expectedPrefix ? `（${expectedPrefix} 前缀）` : ''}`;

  return {
    ok: true, usage, label, basis, expectedPrefix,
    financialCategory: fc, maturity: maturity ?? null,
  };
}

/**
 * 发布/回填阶段：在用途之上再核对编码前缀。
 *
 * 编码只用于"是否与用途矛盾"的校验；用途本身已由类别+成熟度得出，**不从编码反推**。
 */
export function resolveCodeUsage(input: {
  financialCategory: number | null;
  maturity: string | null;
  erpCode: string | null;
}): CodeUsageResolution {
  const base = resolveUsageByCategory({ financialCategory: input.financialCategory, maturity: input.maturity });
  if (!base.ok) return base;
  const { usage, label, expectedPrefix, financialCategory: fc, maturity } = base;
  const code = String(input.erpCode ?? '').trim();
  if (expectedPrefix) {
    if (!code) return { ok: false, reason: `用途为${label}，但还没有 ERP 编码，不能核对前缀` };
    if (!code.startsWith(expectedPrefix)) {
      return {
        ok: false,
        reason: `财务类别 ${fc} 的${label}应为 ${expectedPrefix} 前缀，但 ERP 编码 ${code} 不是 ${expectedPrefix} 开头：`
          + '与 G06 / 财务范围矛盾，本条目保持待办，不按错类编码发布',
      };
    }
  }

  return base;
}

/** 给"队列/发布"共用：不满足就抛 409，由调用方决定要不要转成 blocked 文案 */
export function requireCodeUsage(input: {
  financialCategory: number | null; maturity: string | null; erpCode: string | null;
}): Extract<CodeUsageResolution, { ok: true }> {
  const resolved = resolveCodeUsage(input);
  if (!resolved.ok) throw AppError.conflict(resolved.reason);
  return resolved;
}
