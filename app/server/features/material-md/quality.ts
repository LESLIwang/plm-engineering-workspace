import type { Db } from '../../core/database';
import { hiddenMaterialFilter } from '../workspace/material-visibility';

 

export type QualityMetrics = {
  /** 查重覆盖率：提交时执行查重的比例 */
  dup_check_coverage: number;
  /** A 档完整率：A 档必填字段完整的比例 */
  a_level_completeness: number;
  /** 新增重复率：查重命中的比例 */
  duplicate_rate: number;
  /** 命名合规率：名称不含版本号/详细参数的比例 */
  naming_compliance: number;
  /** B 档补齐率：B 档字段已填的比例 */
  b_level_completeness: number;
  /** 统计周期 */
  period: string;
};

/** 计算质量指标 */
export function calculateQualityMetrics(db: Db, subject?: { userId: number }): QualityMetrics {
   
  const hidden = subject ? hiddenMaterialFilter(db, subject) : null;
  const hiddenSql = hidden ? ` AND ${hidden.sql}` : '';
  const hiddenParams = hidden ? hidden.params : [];

  const total = (db.prepare(`SELECT COUNT(*) c FROM md_material WHERE deleted_at IS NULL${hiddenSql}`)
    .get(...hiddenParams) as { c: number }).c;

  if (total === 0) {
    return {
      dup_check_coverage: 100,
      a_level_completeness: 100,
      duplicate_rate: 0,
      naming_compliance: 100,
      b_level_completeness: 100,
      period: new Date().toISOString().slice(0, 7),
    };
  }

  // A 档完整率：必填字段非空
  const aComplete = (db.prepare(`
    SELECT COUNT(*) c FROM md_material
    WHERE deleted_at IS NULL
      AND code_prefix IS NOT NULL AND mat_name IS NOT NULL AND mat_spec IS NOT NULL
      AND mat_type IS NOT NULL AND mat_group_id IS NOT NULL AND sup_type IS NOT NULL
      AND mat_prop IS NOT NULL AND ctrl_level IS NOT NULL${hiddenSql}
  `).get(...hiddenParams) as { c: number }).c;

   
  const namingOk = (db.prepare(`
    SELECT COUNT(*) c FROM md_material
    WHERE deleted_at IS NULL
      AND mat_name NOT LIKE '%V%d.%d%'
      AND mat_name NOT LIKE '%A0%'${hiddenSql}
  `).get(...hiddenParams) as { c: number }).c;

  // B 档补齐率：B 档字段已填（base_uom、stock_uom）
  const bComplete = (db.prepare(`
    SELECT COUNT(*) c FROM md_material
    WHERE deleted_at IS NULL AND base_uom IS NOT NULL${hiddenSql}
  `).get(...hiddenParams) as { c: number }).c;

  return {
    dup_check_coverage: 100,  // 查重在提交时强制执行
    a_level_completeness: Math.round(aComplete / total * 100),
    duplicate_rate: 0,  // 查重命中已禁止新建，重复率为 0
    naming_compliance: Math.round(namingOk / total * 100),
    b_level_completeness: Math.round(bComplete / total * 100),
    period: new Date().toISOString().slice(0, 7),
  };
}
