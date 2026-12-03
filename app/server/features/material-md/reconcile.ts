import type { Db } from '../../core/database';
import { now } from '../../core/http';
import { hiddenIdSubquerySql } from '../workspace/material-visibility';

 

export type ReconcileResult = {
  date: string;
  plm_count: number;
  erp_count: number;
  /** PLM 有而 ERP 无 */
  plm_only: Array<{ mat_code: string; mat_name: string }>;
  /** ERP 有而 PLM 无 */
  erp_only: Array<{ mat_code: string; mat_name: string }>;
  /** 编码一致但属性不一致（可选扩展） */
  mismatched: Array<{ mat_code: string; field: string; plm_value: string; erp_value: string }>;
};

 
export function reconcile(
  db: Db,
  erpMaterials: Array<{ mat_code: string; mat_name: string }>,
  subject?: { userId: number },
): ReconcileResult {
   
  const hidden = subject ? hiddenIdSubquerySql(db, subject, 'material') : null;
  const hiddenSql = hidden ? ` AND id NOT IN (${hidden.sql})` : '';
  const hiddenParams = hidden ? hidden.params : [];

  const plmMaterials = db.prepare(`
    SELECT mat_code, mat_name FROM md_material
    WHERE status = 'active' AND mat_code NOT LIKE 'TMP-%' AND deleted_at IS NULL${hiddenSql}
  `).all(...hiddenParams) as Array<{ mat_code: string; mat_name: string }>;

  const hiddenCodes = new Set<string>(
    hidden
      ? (db.prepare(`SELECT mat_code FROM md_material WHERE mat_code IS NOT NULL AND id IN (${hidden.sql})`)
        .all(...hidden.params) as Array<{ mat_code: string }>).map((row) => row.mat_code)
      : [],
  );

  const plmMap = new Map(plmMaterials.map((m) => [m.mat_code, m.mat_name]));
  const erpMap = new Map(erpMaterials.map((m) => [m.mat_code, m.mat_name]));

  // PLM 有而 ERP 无
  const plm_only = plmMaterials.filter((m) => !erpMap.has(m.mat_code));

  // ERP 有而 PLM 无
  const erp_only = erpMaterials.filter((m) => !plmMap.has(m.mat_code) && !hiddenCodes.has(m.mat_code));

  return {
    date: now().slice(0, 10),
    plm_count: plmMaterials.length,
    erp_count: erpMaterials.length,
    plm_only,
    erp_only,
    mismatched: [],
  };
}
