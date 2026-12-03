 
import type { Db } from '../../core/database';
import { canReadEntity, type Subject } from '../workspace/material-visibility';
import type { PreviewDuplicate, PreviewDuplicateHit } from './contract';

const LIMITATIONS = [
  '仅核查 md_material 当前未删除主档，不含历史版本快照',
  '不含相似/模糊推荐；未计算不等于已检查',
  '可见性沿用现有对象读权限；不可读命中只做匿名阻断',
];

const CHECKED_SCOPE = 'md_material（deleted_at IS NULL，全工程类型）';
const COMPARISON = '名称+规格按 JS trim 去首尾空白后逐字相等；内部空格/大小写/符号保留';

type Row = { id: number; mat_code: string | null; mat_name: string; mat_spec: string; status: string };

function unavailable(reason: string, scannedRows = 0): PreviewDuplicate {
  return {
    status: 'unavailable',
    checkedScope: CHECKED_SCOPE,
    comparison: COMPARISON,
    coverage: 'partial',
    history: 'unavailable',
    limitations: LIMITATIONS,
    hits: [],
    hasRestrictedConflict: false,
    scannedRows,
    unavailableReason: reason,
  };
}

/**
 * 跨类型精确查重。
 *
 * 先用只读迭代收集"名称+规格相等"的候选行，迭代结束后再逐条判可见性：
 *  - 不在迭代过程中查别的表，避免同一连接上的嵌套查询；
 *  - 只把命中行放进内存，不搬运附件/大字段。
 *
 * SQL 不做 `TRIM` 比较：SQLite 默认 TRIM 只去空格，与 JS `trim()` 对
 * 制表符/换行/全角空格的处理并不等价。这里以 JS 的 trim 为准。
 */
export function scanExactDuplicates(
  db: Db,
  subject: Subject,
  name: string,
  spec: string,
): PreviewDuplicate {
  const targetName = name.trim();
  const targetSpec = spec.trim();
  if (!targetName || !targetSpec) {
    return unavailable('名称或规格为空，未执行有效比对');
  }

  const matched: Row[] = [];
  let scannedRows = 0;

  try {
    const stmt = db.prepare(
      'SELECT id, mat_code, mat_name, mat_spec, status FROM md_material WHERE deleted_at IS NULL',
    );
    for (const raw of stmt.iterate()) {
      const row = raw as Row;
      scannedRows += 1;
      if (String(row.mat_name).trim() !== targetName) continue;
      if (String(row.mat_spec).trim() !== targetSpec) continue;
      matched.push(row);
    }
  } catch {
    // 扫描不完整不能当成"无冲突"；具体数据库错误只写服务端日志，不回显给申请人
    return unavailable('数据读取失败，无法确认是否存在重复');
  }

  const hits: PreviewDuplicateHit[] = [];
  let hasRestrictedConflict = false;
  for (const row of matched) {
    const id = Number(row.id);
    if (canReadEntity(db, subject, 'material', id)) {
      hits.push({
        materialId: id,
        matCode: row.mat_code ?? null,
        name: row.mat_name,
        spec: row.mat_spec,
        status: row.status,
        source: 'md_material',
      });
    } else {
      // 不可读命中只给匿名标记：不返回 ID、料号、名称、规格、目录或历史片段
      hasRestrictedConflict = true;
    }
  }

  hits.sort((a, b) => a.materialId - b.materialId);

  return {
    status: matched.length > 0 ? 'exact_found' : 'none_in_checked_scope',
    checkedScope: CHECKED_SCOPE,
    comparison: COMPARISON,
    coverage: 'partial',
    history: 'unavailable',
    limitations: LIMITATIONS,
    hits,
    hasRestrictedConflict,
    scannedRows,
    unavailableReason: null,
  };
}
