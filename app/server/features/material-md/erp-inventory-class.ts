import rules from '../../../shared/material-classify/rules/material-classify-v1.json';

 

type ErpTarget = {
  key: string;
  financialCategory: number;
  supply: string | null;
  inventoryClassCode: string;
  inventoryClassName: string;
};

const TARGETS = (rules as { erpTargets: ErpTarget[] }).erpTargets;

/** 供应写法归一：库里的值可能是中文、也可能是旧英文枚举 */
const SUPPLY_ALIAS: Record<string, string> = {
  SELF: '自制', 自制件: '自制',
  PURCHASED: '外购', 外购件: '外购', 采购件: '外购', 采购: '外购',
  OUTSOURCED: '委外', 委外件: '委外', 外协件: '委外', 委外加工: '委外',
};

function normalizeSupply(raw: string): string {
  const text = String(raw ?? '').trim();
  return SUPPLY_ALIAS[text] ?? text;
}

export type InventoryClass = { code: string; name: string };

/**
 * 取存货类别。
 *
 * - 先按财务类别过滤；
 * - 同类别有多行时按供应能力匹配（10 类：自制=03、委外/自制+委外=04）；
 * - 只有一行（5 类产成品）直接用；
 * - 匹配不到、且该类别只有"带供应条件"的行 → 返回问题（例如 10 类给了客供件）。
 */
export function inventoryClassOf(
  financialCategory: number | null,
  supply: string,
): InventoryClass | { problem: string } {
  if (financialCategory === null || financialCategory === undefined) {
    return { problem: '版本没有财务类别，无法确定存货类别' };
  }
  const rows = TARGETS.filter((row) => row.financialCategory === Number(financialCategory));
  if (rows.length === 0) {
    return { problem: `财务类别 ${financialCategory} 没有对应的存货类别规则` };
  }
  if (rows.length === 1) {
    return { code: rows[0].inventoryClassCode, name: rows[0].inventoryClassName };
  }
  const normalized = normalizeSupply(supply);
  const exact = rows.find((row) => row.supply === normalized);
  if (exact) return { code: exact.inventoryClassCode, name: exact.inventoryClassName };
  const fallback = rows.find((row) => row.supply === null);
  if (fallback) return { code: fallback.inventoryClassCode, name: fallback.inventoryClassName };
  return {
    problem: `财务类别 ${financialCategory} 下没有供应能力「${normalized || '空'}」对应的存货类别`
      + `（可选供应：${rows.map((row) => row.supply).filter(Boolean).join('、')}）`,
  };
}

 
export function isCombinedSupply(supply: string): boolean {
  return normalizeSupply(supply) === '自制+委外';
}
