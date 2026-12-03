import { AppError } from '../../core/errors';
import type { Db } from '../../core/database';

 
export const REVISION_LIMIT_NUMBER = 990;
export const REVISION_LIMIT_LABEL = 'A990';

export type VersionLimit = {
   
  limitLabel: string;
  /** 当前已发布的最高 A 标签（没有已发布版本时为 null） */
  currentLabel: string | null;
  /** 下一个可发布的 A 标签；已达上限时为 null */
  nextLabel: string | null;
  /** 是否已达上限 */
  reached: boolean;
  /** 给界面/接口直接显示的口径（未达上限时为 null） */
  message: string | null;
};

export const VERSION_LIMIT_MESSAGE =
  '该物料已达版本上限 A990：按已定规则停止继续升版，请联系管理员制定后续规则；不回收已占用版本号、不改编号体系。';

/** 只读：当前物料的版本上限状态。 */
export function versionLimitOf(db: Db, materialId: number): VersionLimit {
  const rows = db.prepare(`
    SELECT revision_label FROM md_material_revision
     WHERE material_id = ? AND status = 'published' AND revision_label IS NOT NULL
  `).all(materialId) as Array<{ revision_label: string }>;

  let max = 0;
  let currentLabel: string | null = null;
  for (const row of rows) {
    const label = String(row.revision_label);
    const match = /^A(\d{3})$/.exec(label);
    if (!match) continue;
    const value = Number(match[1]);
    if (value > max) {
      max = value;
      currentLabel = label;
    }
  }

  const reached = max >= REVISION_LIMIT_NUMBER;
  const next = max === 0 ? 10 : max + 10;
  return {
    limitLabel: REVISION_LIMIT_LABEL,
    currentLabel,
    nextLabel: reached ? null : `A${String(next).padStart(3, '0')}`,
    reached,
    message: reached ? VERSION_LIMIT_MESSAGE : null,
  };
}

 
export function assertVersionLimitAvailable(db: Db, materialId: number): void {
  const limit = versionLimitOf(db, materialId);
  if (limit.reached) throw AppError.conflict(limit.message ?? VERSION_LIMIT_MESSAGE);
}
