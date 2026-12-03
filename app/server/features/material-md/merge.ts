import type { Db } from '../../core/database';
import { hiddenMaterialFilter, unreadableAmong, rejectUnreadable } from '../workspace/material-visibility';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { checkDuplicate } from './dup-check';
import { findMaterial } from './service';
import { audit } from './audit';
import { assertMergeLegacyWritable } from './identity-guard';

 

export type MergeCandidate = {
  mat_id: number;
  mat_code: string;
  mat_name: string;
  mat_spec: string;
  /** 疑似重复的原因 */
  reason: string;
  /** 相似物料 */
  similar: Array<{ mat_id: number; mat_code: string; mat_name: string; mat_spec: string }>;
};

/** 检测疑似重复物料（同一实物多码） */
export function detectMergeCandidates(db: Db, subject?: { userId: number }): MergeCandidate[] {
   
  const hidden = subject ? hiddenMaterialFilter(db, subject) : null;
  const hiddenSql = hidden ? ` AND ${hidden.sql}` : '';
  const hiddenParams = hidden ? hidden.params : [];
  const materials = db.prepare(`
    SELECT id, mat_code, mat_name, mat_spec, mat_type FROM md_material
    WHERE deleted_at IS NULL AND status != 'scrapped'${hiddenSql}
  `).all(...hiddenParams) as Array<{ id: number; mat_code: string; mat_name: string; mat_spec: string; mat_type: string }>;

  const candidates: MergeCandidate[] = [];
  const seen = new Map<string, number[]>();

  // 按名称+规格分组，找出同组多码
  for (const mat of materials) {
    const key = `${mat.mat_type}|${mat.mat_name}|${mat.mat_spec}`;
    if (!seen.has(key)) seen.set(key, []);
    seen.get(key)!.push(mat.id);
  }

  for (const [key, ids] of seen) {
    if (ids.length > 1) {
      // 同一名称+规格有多个编码 = 疑似重复
      const group = materials.filter((m) => ids.includes(m.id));
      candidates.push({
        mat_id: group[0].id,
        mat_code: group[0].mat_code,
        mat_name: group[0].mat_name,
        mat_spec: group[0].mat_spec,
        reason: `同一名称+规格存在 ${ids.length} 个编码`,
        similar: group.slice(1).map((m) => ({ mat_id: m.id, mat_code: m.mat_code, mat_name: m.mat_name, mat_spec: m.mat_spec })),
      });
    }
  }

  return candidates;
}

 
export function markGoldenRecord(
  db: Db,
  goldenMatId: number,
  mergedMatIds: number[],
  operator: string,
  subject?: { userId: number },
): void {
   
  if (subject && unreadableAmong(db, subject, 'material', [goldenMatId, ...mergedMatIds]).length) {
    rejectUnreadable('batch');
  }
  if (!Array.isArray(mergedMatIds) || mergedMatIds.length === 0) {
    throw AppError.badRequest('至少指定一条被归并物料');
  }
  // 归并是"源+目标"一起改：任一为新模型对象就在任何写入之前整笔拒绝
  assertMergeLegacyWritable(db, goldenMatId, mergedMatIds, 'merge');
  if (mergedMatIds.includes(goldenMatId)) {
    throw AppError.badRequest('黄金记录不能同时出现在被归并列表中');
  }
  findMaterial(db, goldenMatId);
  for (const mergedId of mergedMatIds) {
    const material = findMaterial(db, mergedId);
    if (material.status === 'scrapped') {
      throw AppError.conflict(`料号 ${material.mat_code ?? mergedId} 已报废，终态不可再参与归并`);
    }
    if (material.status === 'merged') {
      throw AppError.conflict(`料号 ${material.mat_code ?? mergedId} 已归并，不能重复归并`);
    }
  }

  const at = now();

  db.transaction(() => {
    for (const mergedId of mergedMatIds) {
      // 标记为"已合并 → 指向黄金码"
      db.prepare(`
        UPDATE md_material SET
          status = 'merged',
          legacy_code = (SELECT mat_code FROM md_material WHERE id = $1),
          updated_at = $2
        WHERE id = $3
      `).run(goldenMatId, at, mergedId);

      // 审计
      audit(db, {
        entity_type: 'material',
        entity_id: mergedId,
        action: '归并标记',
        after_value: { golden_mat_id: goldenMatId, status: 'merged' },
        operator,
        entry_point: 'POST /md/merge/mark-golden',
      });
    }
  })();
}
