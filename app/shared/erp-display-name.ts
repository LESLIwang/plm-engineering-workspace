 

export type ErpNameUsage = 'trial' | 'formal' | string | null | undefined;

const SUFFIX_TRIAL = '（试制版）';
const SUFFIX_FORMAL = '（正式版）';

/** 用途 → 后缀；其它用途（验证/生产/单码）不加后缀 */
export function erpNameSuffix(usage: ErpNameUsage): string | null {
  if (usage === 'trial') return SUFFIX_TRIAL;
  if (usage === 'formal') return SUFFIX_FORMAL;
  return null;
}

/**
 * 派生 ERP 显示名。
 *
 * 只按用途加后缀，**不按财务类别再判断一次**：用途本身已由类别+成熟度判定
 * （trial/formal 只会来自 5/10 类），在这里再判类别等于把同一条规则写两遍。
 */
export function erpDisplayName(plmName: string, usage: ErpNameUsage): string {
  const name = String(plmName ?? '').trim();
  const suffix = erpNameSuffix(usage);
  if (!suffix) return name;
  // 已有同名后缀就不重复追加（重算/重跑时保持幂等）
  if (name.endsWith(SUFFIX_TRIAL) || name.endsWith(SUFFIX_FORMAL)) return name;
  return `${name}${suffix}`;
}

export type ParsedErpName = {
  /** 去掉用途后缀后的 PLM 名 */
  baseName: string;
  /** 名称里显式写的用途；没写为 null */
  suffixUsage: 'trial' | 'formal' | null;
};

/**
 * 从 ERP 名称解析回 PLM 名与显式用途。
 *
 * 只认**末尾**的全角括号后缀；名称中间的括注（颜色/工艺）不受影响。
 * 例如「外壳（黑色+阳极氧化）（试制版）」→ base=外壳（黑色+阳极氧化）, usage=trial。
 */
export function parseErpDisplayName(raw: string): ParsedErpName {
  const name = String(raw ?? '').trim();
  if (name.endsWith(SUFFIX_TRIAL)) {
    return { baseName: name.slice(0, -SUFFIX_TRIAL.length).trim(), suffixUsage: 'trial' };
  }
  if (name.endsWith(SUFFIX_FORMAL)) {
    return { baseName: name.slice(0, -SUFFIX_FORMAL.length).trim(), suffixUsage: 'formal' };
  }
  return { baseName: name, suffixUsage: null };
}
