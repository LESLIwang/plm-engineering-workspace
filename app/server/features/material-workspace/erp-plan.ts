import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { audit } from '../material-md/audit';
import { assertEntityReadable, unreadableAmong, rejectUnreadable } from '../workspace/material-visibility';
import { collectReferencedMaterialIds, previewErpList, type ErpListActor, type ErpListInput, type ErpListView } from './erp-list';
import { snapshotOf, digestOf } from './erp-snapshot';

 

export type PlanSummary = {
  id: number;
  status: 'active' | 'superseded';
  purpose: string;
  confirmedBy: string;
  confirmedAt: string;
  rowCount: number;
  occurrenceCount: number;
  snapshotDigest: string;
  supersededBy: number | null;
  note: string | null;
};

export type ExportSummary = {
  id: number;
  planId: number | null;
  operator: string;
  exportedAt: string;
  rowCount: number;
  checksum: string;
  fileName: string;
  fileSize: number;
  fileSha256: string;
  buildVersion: string;
  status: 'active' | 'void';
  /** 产出该文件的模板：`drill-11col` / `hierarchy-v1` / `pdm_mftbom-236`；历史记录可能为 null */
  template: string | null;
  /** 导出边界说明；历史父版本线下清单会写明“仅供线下使用” */
  note: string | null;
};

function planSummary(row: Record<string, unknown>): PlanSummary {
  return {
    id: Number(row.id),
    status: String(row.status) as PlanSummary['status'],
    purpose: String(row.purpose),
    confirmedBy: String(row.confirmed_by),
    confirmedAt: String(row.confirmed_at),
    rowCount: Number(row.row_count),
    occurrenceCount: Number(row.occurrence_count),
    snapshotDigest: String(row.snapshot_digest),
    supersededBy: row.superseded_by === null ? null : Number(row.superseded_by),
    note: row.note === null ? null : String(row.note),
  };
}

export function savePlan(
  db: Db, actor: ErpListActor, materialId: number, revisionId: number,
  input: ErpListInput,
): { plan: PlanSummary; created: boolean } {
  // 不带 planId：保存的是“当前这次核定”，不跟旧方案自我比对
  const view = previewErpList(db, actor, materialId, revisionId, {
    decisions: input.decisions,
    historyReasons: input.historyReasons,
    historyReason: input.historyReason,
  });
  if (view.blockers.length) {
    throw AppError.conflict(
      `当前清单有阻碍，不能保存方案：${view.blockers.map((item) => item.message).join('；')}`,
      view.blockers.map((item) => ({ field: item.code, message: item.message })),
    );
  }

  const snapshot = snapshotOf(view);
  const snapshotDigest = digestOf(snapshot);
  const active = db.prepare(
    `SELECT * FROM md_erp_list_plan
      WHERE material_id = ? AND revision_id = ? AND purpose = ? AND status = 'active'`,
  ).get(materialId, revisionId, view.parent.purpose) as Record<string, unknown> | undefined;

  // 幂等：同样选择、同样结果、同样原因 → 返回现有方案，不制造重复记录
  if (active
    && String(active.snapshot_digest) === snapshotDigest
    && String(active.decisions_json) === JSON.stringify(view.decisions)
    && String(active.history_reasons_json) === JSON.stringify(view.history.reasons)) {
    return { plan: planSummary(active), created: false };
  }

  const at = new Date().toISOString();
  const note = typeof input.historyReason === 'string' && input.historyReason.trim()
    ? input.historyReason.trim().slice(0, 500) : null;

  const createdId = db.transaction(() => {
    if (active) {
      // 先让位：唯一索引要求同一父版本同用途只有一条 active
      db.prepare(
        `UPDATE md_erp_list_plan SET status = 'superseded', superseded_at = ? WHERE id = ?`,
      ).run(at, Number(active.id));
    }
    const id = Number(db.prepare(`
      INSERT INTO md_erp_list_plan
        (material_id, revision_id, purpose, status, decisions_json, history_reasons_json,
         snapshot_json, snapshot_digest, row_count, occurrence_count,
         confirmed_by, confirmed_at, superseded_by, superseded_at, note, created_at)
      VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
    `).run(
      materialId, revisionId, view.parent.purpose,
      JSON.stringify(view.decisions), JSON.stringify(view.history.reasons),
      JSON.stringify(snapshot), snapshotDigest, view.rows.length, view.summary.occurrenceCount,
      actor.username, at, note, at,
    ).lastInsertRowid);
    if (active) {
      db.prepare('UPDATE md_erp_list_plan SET superseded_by = ? WHERE id = ?').run(id, Number(active.id));
    }
    return id;
  })();

  audit(db, {
    entity_type: 'md_material_revision',
    entity_id: revisionId,
    action: 'erp_list_plan_confirm',
    before_value: active ? { supersededPlanId: Number(active.id) } : null,
    after_value: {
      planId: createdId,
      parentMaterialId: materialId, parentPlmNo: view.parent.plmNo,
      parentRevisionId: revisionId, parentRevisionLabel: view.parent.revisionLabel,
      purpose: view.parent.purposeLabel,
      decisions: view.decisions, historyReasons: view.history.reasons,
      rows: view.rows.length, occurrences: view.summary.occurrenceCount,
      snapshotDigest,
    },
    operator: actor.username,
    entry_point: 'material-folder:erp-list',
    reason: '核定并保存 ERP 单层清单方案（H05）',
  });

  const saved = db.prepare('SELECT * FROM md_erp_list_plan WHERE id = ?').get(createdId) as Record<string, unknown>;
  return { plan: planSummary(saved), created: true };
}

export function listPlans(
  db: Db, actor: ErpListActor, materialId: number, revisionId: number, limit = 20,
): PlanSummary[] {
  // T 回执 §7-1：方案记录含核定人/时间/行数/摘要等业务元数据，列表也必须守父物料对象读
  assertEntityReadable(db, { userId: actor.userId }, 'material', materialId);
  const rows = db.prepare(`
    SELECT * FROM md_erp_list_plan
     WHERE material_id = ? AND revision_id = ?
     ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, id DESC
     LIMIT ?
  `).all(materialId, revisionId, Math.min(Math.max(limit, 1), 100)) as Array<Record<string, unknown>>;
  return rows.map(planSummary);
}

export function getPlan(
  db: Db, actor: ErpListActor, materialId: number, revisionId: number, planId: number,
): PlanSummary & { decisions: Record<string, string>; historyReasons: Record<string, string> } {
  assertEntityReadable(db, { userId: actor.userId }, 'material', materialId);
  const row = db.prepare(
    'SELECT * FROM md_erp_list_plan WHERE id = ? AND material_id = ? AND revision_id = ?',
  ).get(planId, materialId, revisionId) as Record<string, unknown> | undefined;
  if (!row) throw AppError.notFound('方案不存在或不属于该父版本');
  return {
    ...planSummary(row),
    decisions: JSON.parse(String(row.decisions_json)) as Record<string, string>,
    historyReasons: JSON.parse(String(row.history_reasons_json)) as Record<string, string>,
  };
}

export function listExports(
  db: Db, actor: ErpListActor, materialId: number, revisionId: number, limit = 20,
): ExportSummary[] {
  // T 回执 §7-1：导出记录含操作者/时间/校验码/文件名/sha256，列表同样守父物料对象读
  assertEntityReadable(db, { userId: actor.userId }, 'material', materialId);
  const rows = db.prepare(`
    SELECT * FROM md_erp_list_export
     WHERE material_id = ? AND revision_id = ?
     ORDER BY id DESC
     LIMIT ?
  `).all(materialId, revisionId, Math.min(Math.max(limit, 1), 100)) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: Number(row.id),
    planId: row.plan_id === null ? null : Number(row.plan_id),
    operator: String(row.operator),
    exportedAt: String(row.exported_at),
    rowCount: Number(row.row_count),
    checksum: String(row.checksum),
    fileName: String(row.file_name),
    fileSize: Number(row.file_size),
    fileSha256: String(row.file_sha256),
    buildVersion: String(row.build_version),
    status: String(row.status) as ExportSummary['status'],
    template: row.template === null || row.template === undefined ? null : String(row.template),
    note: row.note === null || row.note === undefined ? null : String(row.note),
  }));
}

 
export function redownloadExport(
  db: Db, actor: ErpListActor, materialId: number, revisionId: number,
  exportId: number, dir: string,
): { buffer: Buffer; fileName: string; record: ExportSummary } {
  assertEntityReadable(db, { userId: actor.userId }, 'material', materialId);
   
  const referenced = collectReferencedMaterialIds(db, materialId, revisionId);
  if (unreadableAmong(db, { userId: actor.userId }, 'material', referenced).length) {
    rejectUnreadable('export');
  }

  const row = db.prepare(
    'SELECT * FROM md_erp_list_export WHERE id = ? AND material_id = ? AND revision_id = ?',
  ).get(exportId, materialId, revisionId) as Record<string, unknown> | undefined;
  if (!row) throw AppError.notFound('导出记录不存在或不属于该父版本');
  if (String(row.status) !== 'active') {
    throw AppError.conflict('该导出记录已标记失效，不能重下；请重新生成', [{ field: 'EXPORT_VOID', message: String(row.note ?? '') }]);
  }

  const fullPath = path.join(dir, String(row.stored_name));
  if (!fs.existsSync(fullPath)) {
    audit(db, {
      entity_type: 'md_material_revision', entity_id: revisionId, action: 'erp_list_redownload_failed',
      before_value: null,
      after_value: { exportId, reason: 'file_missing', storedName: String(row.stored_name) },
      operator: actor.username, entry_point: 'material-folder:erp-list',
      reason: '原文件重下失败（文件缺失）',
    });
    throw AppError.notFound('原文件已丢失，请重新生成；记录仍保留，便于追溯');
  }

  const buffer = fs.readFileSync(fullPath);
  const actual = createHash('sha256').update(buffer).digest('hex');
  if (actual !== String(row.file_sha256)) {
    audit(db, {
      entity_type: 'md_material_revision', entity_id: revisionId, action: 'erp_list_redownload_failed',
      before_value: null,
      after_value: { exportId, reason: 'sha_mismatch', expected: String(row.file_sha256), actual },
      operator: actor.username, entry_point: 'material-folder:erp-list',
      reason: '原文件重下失败（校验不一致）',
    });
    throw AppError.conflict(
      '原文件校验不一致，已拒绝返回；请联系管理员核对存档',
      [{ field: 'EXPORT_FILE_MISMATCH', message: 'sha256 与导出记录不一致' }],
    );
  }

  audit(db, {
    entity_type: 'md_material_revision', entity_id: revisionId, action: 'erp_list_redownload',
    before_value: null,
    after_value: {
      exportId,
      fileName: String(row.file_name),
      fileSize: buffer.length,
      fileSha256: actual,
      checksum: String(row.checksum),
      buildVersion: String(row.build_version),
      originalOperator: String(row.operator),
      originalExportedAt: String(row.exported_at),
    },
    operator: actor.username,
    entry_point: 'material-folder:erp-list',
    reason: '重下已存档 ERP 单层清单原文件（不重新计算）',
  });

  return {
    buffer,
    fileName: String(row.file_name),
    record: {
      id: Number(row.id),
      planId: row.plan_id === null ? null : Number(row.plan_id),
      operator: String(row.operator),
      exportedAt: String(row.exported_at),
      rowCount: Number(row.row_count),
      checksum: String(row.checksum),
      fileName: String(row.file_name),
      fileSize: Number(row.file_size),
      fileSha256: String(row.file_sha256),
      buildVersion: String(row.build_version),
      status: 'active',
      template: row.template === null || row.template === undefined ? null : String(row.template),
      note: row.note === null || row.note === undefined ? null : String(row.note),
    },
  };
}

/** 程序构建号：优先读 PUBLIC_DIR/BUILD.txt，读不到记 unknown（不阻断导出） */
export function buildVersionOf(): string {
  try {
    const dir = process.env.PUBLIC_DIR;
    if (dir) {
      const text = fs.readFileSync(path.join(dir, 'BUILD.txt'), 'utf8').trim();
      if (text) return text.split('\n')[0]!.trim();
    }
  } catch { /* ignore */ }
  return 'unknown';
}
