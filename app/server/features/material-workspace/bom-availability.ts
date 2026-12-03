import type { Db } from '../../core/database';
import { materialDisplayNo } from './material-display';

 

export type BomAvailabilityCode =
  | 'ok'
  | 'draft_joint'
  | 'child_deleted'
  | 'child_disabled'
  | 'child_scrapped'
  | 'revision_not_published';

export type BomAvailability = {
  usable: boolean;
  code: BomAvailabilityCode;
  reason: string | null;
};

export const REVISION_STATUS_LABEL: Record<string, string> = {
  draft: '草稿', frozen: '在审冻结', published: '已发布', abandoned: '已废止',
};

const MATERIAL_STATUS_LABEL: Record<string, string> = {
  active: '启用', disabled: '停用', scrapped: '报废', unknown: '状态未知', draft: '草稿',
};

export function availabilityOf(input: {
  plmNo: string | null;
  /** 展示用物料号（稳定身份=永久号；旧料=有效旧号；无号=未发号）；不传则退回 plmNo */
  displayNo?: string | null;
  materialStatus: string;
  deletedAt: string | null;
  revisionStatus: string;
  revisionLabel: string | null;
  /** 联合申请：该草稿版本已明确选入同一次申请，可在父件提交前视为“可用” */
  allowDraft?: boolean;
  /**
   * 联合申请：该版本已随同一申请进入审核（冻结）。
   * 父件被退回后重提时，同批子件往往正在审核中——它们仍是“本批内”，不能按未发布拦父件。
   */
  allowFrozen?: boolean;
}): BomAvailability {
  const plm = String(input.displayNo ?? '').trim() || input.plmNo || '（未发号）';
  const version = input.revisionLabel ?? '当前草稿';
  if (input.deletedAt) {
    return {
      usable: false,
      code: 'child_deleted',
      reason: `子件 ${plm} 已删除：历史引用保留身份与快照，但不能进入新发布；请换料或删除该行`,
    };
  }
  if (input.materialStatus === 'disabled') {
    return {
      usable: false,
      code: 'child_disabled',
      reason: `子件 ${plm} 整颗已停用：任何版本都不可用；请换料或删除该行`,
    };
  }
  if (input.materialStatus === 'scrapped') {
    return {
      usable: false,
      code: 'child_scrapped',
      reason: `子件 ${plm} 整颗已报废：任何版本都不可用；请换料或删除该行`,
    };
  }
  if ((input.revisionStatus === 'draft' && input.allowDraft)
    || (input.revisionStatus === 'frozen' && input.allowFrozen)) {
    return { usable: true, code: 'draft_joint', reason: null };
  }
  if (input.revisionStatus !== 'published') {
    const status = REVISION_STATUS_LABEL[input.revisionStatus] ?? input.revisionStatus;
    const jointHint = input.revisionStatus === 'draft'
      ? '；如与父件一起发布，请从「发布与待办 / 物料文件夹」用「带出 BOM 子件」发起联合申请，或换用已发布版'
      : '；请换用已发布版、换料或删除该行';
    return {
      usable: false,
      code: 'revision_not_published',
      reason: `子件 ${plm} 的 ${version} 当前是${status}，不是已发布版${jointHint}`,
    };
  }
  return { usable: true, code: 'ok', reason: null };
}

export type BomIssue = {
  lineId: number;
  /** 在父版本里的行序（1 起，按位号、id 排序，与 BOM 列表一致） */
  ordinal: number;
  position: string | null;
  plmNo: string;
  name: string;
  revisionLabel: string | null;
  code: BomAvailabilityCode;
  reason: string;
};

/**
 * 发布前检查用：列出该父版本**不可用**的 BOM 行。
 *
 * 只读；不修数据、不自动换版。行序用于“第 N 行”的提示，位号作为补充定位。
 */
export function bomIssuesOfRevision(
  db: Db, revisionId: number, allowedDraftRevisionIds?: ReadonlySet<number>,
): BomIssue[] {
  const rows = db.prepare(`
    SELECT b.id, b.child_revision_id, b.position, m.plm_no, m.mat_code, m.identity_model, m.mat_name,
           m.status AS material_status, m.deleted_at,
           cr.status AS revision_status, cr.revision_label
      FROM md_revision_bom_line b
      JOIN md_material_revision cr ON cr.id = b.child_revision_id
      JOIN md_material m ON m.id = cr.material_id
     WHERE b.parent_revision_id = ?
     ORDER BY b.position, b.id
  `).all(revisionId) as Array<Record<string, unknown>>;
  const issues: BomIssue[] = [];
  rows.forEach((row, index) => {
    const displayNo = materialDisplayNo({
      identityModel: String(row.identity_model ?? ''),
      plmNo: row.plm_no === null ? null : String(row.plm_no),
      matCode: row.mat_code === null ? null : String(row.mat_code),
    });
    const availability = availabilityOf({
      plmNo: row.plm_no === null ? null : String(row.plm_no),
      displayNo,
      materialStatus: String(row.material_status ?? ''),
      deletedAt: row.deleted_at === null ? null : String(row.deleted_at),
      revisionStatus: String(row.revision_status ?? ''),
      revisionLabel: row.revision_label === null ? null : String(row.revision_label),
      allowDraft: Boolean(allowedDraftRevisionIds?.has(Number(row.child_revision_id))),
    });
    if (availability.usable) return;
    issues.push({
      lineId: Number(row.id),
      ordinal: index + 1,
      position: row.position === null ? null : String(row.position),
      plmNo: displayNo,
      name: String(row.mat_name ?? ''),
      revisionLabel: row.revision_label === null ? null : String(row.revision_label),
      code: availability.code,
      reason: availability.reason ?? '子件不可用',
    });
  });
  return issues;
}

/** 一行提示语：第 N 行（位号 X）PLM 名称：原因 */
export function describeBomIssue(issue: BomIssue): string {
  const position = issue.position ? `（位号 ${issue.position}）` : '';
  return `第 ${issue.ordinal} 行${position} ${issue.plmNo} ${issue.name}：${issue.reason}`;
}

export function materialStatusLabel(status: string): string {
  return MATERIAL_STATUS_LABEL[status] ?? status;
}
