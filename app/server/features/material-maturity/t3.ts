import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { audit } from '../material-md/audit';
import { maturityViewOf, type MaturityActor } from './service';
import { erpNameFor, formalCodeLabel, isDualCodeCategory, trialCodeLabel } from '../../../shared/erp-code-rule';
import { tSystemBelow } from './child-plan';

/**
 * MATURITY-01 step6：T2→T3 只确认，不建码（5/10 类与 3 类同一规则）。
 *
 * 依据说明书 §8：
 * - "T2→T3：只确认，不建码"；
 * - "T3 沿用同一 1 码（3 类）/ 正式码（5/10 类）"；
 * - "T2→T3 只改成熟度标签，同一版本不另建码，技术内容不变"。
 *
 * 三条硬约束：
 * 1. 只有**本版**持有当前正式码（current → 本版）才能确认——否则说明绑定在别的版本，
 *    先把绑定/指针核对清楚，不在这里改标签掩盖不一致；
 * 2. 不新建身份、不改绑定、不动技术内容、不写 ERP；只改成熟度并留一条确认记录；
 * 3. 同一物料同一版本只确认一次；重复点击返回原记录（`request_key` 唯一 + 事务复查）。
 */

const confirmInput = z.object({
  requestKey: z.string().trim().min(8).max(80),
  revisionId: z.number().int().positive(),
  note: z.string().trim().max(500).nullish(),
}).strict();

type ConfirmRow = {
  id: number; material_id: number; revision_id: number; production_code: string | null;
  erp_name: string | null; confirmed_by: string; confirmed_at: string; note: string | null;
};

function confirmRowOf(db: Db, materialId: number, revisionId: number): ConfirmRow | undefined {
  return db.prepare(`
    SELECT id, material_id, revision_id, production_code, erp_name, confirmed_by, confirmed_at, note
      FROM md_maturity_confirm WHERE material_id = ? AND revision_id = ?
  `).get(materialId, revisionId) as ConfirmRow | undefined;
}

function confirmView(row: ConfirmRow | undefined) {
  if (!row) return null;
  return {
    id: row.id,
    productionCode: row.production_code,
    erpName: row.erp_name,
    confirmedBy: row.confirmed_by,
    confirmedAt: row.confirmed_at,
    note: row.note,
  };
}

export function confirmT3(
  db: Db,
  actor: MaturityActor,
  materialId: number,
  raw: unknown,
): never {
  throw AppError.conflict(
    '旧 NPI 直转 T3 接口已停用；请由 NPI 发起 T2→T3 申请，再由 SQE 确认。',
  );
}
