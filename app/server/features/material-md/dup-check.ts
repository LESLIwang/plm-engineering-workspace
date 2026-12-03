import type { Db } from '../../core/database';

 

export type DupCheckResult = {
  /** pass = 通过 / block = 命中禁止 / warn = 相似提示 */
  result: 'pass' | 'block' | 'warn';
  /** 命中的物料（完全一致） */
  hits: Array<{ id: number; matCode: string; matName: string; matSpec: string }>;
  /** 相似的物料（仅提示） */
  similar: Array<{ id: number; matCode: string; matName: string; matSpec: string }>;
};

/**
 * 归一化字符串（用于查重比对）。
 * 全角转半角、去多余空格、英文大小写统一。
 */
export function normalize(input: string): string {
  return input
    // 全角转半角
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ')
    // 去多余空格
    .replace(/\s+/g, '')
    // 英文大小写统一
    .toLowerCase();
}

/**
 * 查重：名称 + 规格完全一致则命中。
 *
 * @param db 数据库连接
 * @param matType 物料类型（用于圈定比对范围）
 * @param matName 物料名称
 * @param matSpec 规格型号
 * @param excludeId 排除的物料 ID（编辑时排除自己）
 * @returns 查重结果
 */
export function checkDuplicate(
  db: Db,
  matType: string,
  matName: string,
  matSpec: string,
  excludeId?: number,
): DupCheckResult {
  const normName = normalize(matName);
  const normSpec = normalize(matSpec);

  // 查同类型下的所有物料（含旧码）
  const all = db.prepare(`
    SELECT id, mat_code, mat_name, mat_spec
    FROM md_material
    WHERE mat_type = $1 AND deleted_at IS NULL
  `).all(matType) as Array<{ id: number; mat_code: string; mat_name: string; mat_spec: string }>;

  const hits: DupCheckResult['hits'] = [];
  const similar: DupCheckResult['similar'] = [];

  for (const row of all) {
    if (excludeId && row.id === excludeId) continue;

    const rowNormName = normalize(row.mat_name);
    const rowNormSpec = normalize(row.mat_spec);

    if (rowNormName === normName && rowNormSpec === normSpec) {
      // 完全一致 = 命中
      hits.push({ id: row.id, matCode: row.mat_code, matName: row.mat_name, matSpec: row.mat_spec });
    } else if (rowNormName === normName || rowNormSpec === normSpec) {
      // 名称或规格相同（但不完全一致）= 相似提示
      similar.push({ id: row.id, matCode: row.mat_code, matName: row.mat_name, matSpec: row.mat_spec });
    }
  }

  return {
    result: hits.length > 0 ? 'block' : similar.length > 0 ? 'warn' : 'pass',
    hits,
    similar,
  };
}

/**
 * 批量查重：一次申请单多行物料，逐行查重。
 * 同时检查申请单内部是否有重复行。
 *
 * @param db 数据库连接
 * @param lines 申请单明细 [{ matType, matName, matSpec }]
 * @returns 每行的查重结果 + 申请单内部重复标记
 */
export function batchCheckDuplicate(
  db: Db,
  lines: Array<{ matType: string; matName: string; matSpec: string }>,
): Array<DupCheckResult & { internalDuplicate: boolean }> {
  const results = lines.map((line) => ({
    ...checkDuplicate(db, line.matType, line.matName, line.matSpec),
    internalDuplicate: false,
  }));

  // 检查申请单内部重复
  const seen = new Map<string, number>();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const key = `${line.matType}|${normalize(line.matName)}|${normalize(line.matSpec)}`;
    if (seen.has(key)) {
      results[i].internalDuplicate = true;
      results[seen.get(key)!].internalDuplicate = true;
    } else {
      seen.set(key, i);
    }
  }

  return results;
}
