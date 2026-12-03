import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { buildErpCells, DEFAULT_BASE_SWITCHES, loadUnitLookup, parseBaseSwitch, type BaseSwitches } from '../material-md/erp-export';
import type { CreateMaterialInput } from '../material-md/service';
import {
  loadCategoryDict, resolveCategory, type ErpCategoryNode, type ResolvedCategory,
} from '../material-md/erp-category';
import { ERP_TEMPLATES, renderErpTemplate } from '../material-md/erp-template';
import { buildOrgCells } from '../material-md/erp-org-export';
import { erpDisplayName } from '../../../shared/erp-display-name';
import { resolveUsageByCategory } from '../material-md/code-usage';
import {
  checkCodePrefix, checkLeafClass, financeClassLabel, rootClassOf,
} from '../material-md/erp-class-guard';
import { isPlaceholderCategory } from '../material-md/category';
import { ensureErpReceiptSchema } from './schema';
import { fixPathOf, UNDETERMINED_FIX, usageEvidenceOf, type FixPath } from './usage-evidence';
import { parseBatchReceipt } from './receipt';
import { parseCodeList } from './receipt-list';
import {
  analyzeReceipt, auditReceipts, commitReceipt, matchByContentFields, matchByRowNumber, receiptSummary,
  type ReceiptCandidate, type ReceiptConfirm, type ReceiptResult,
} from './receipt-analyze';

export type { ReceiptResult, ReceiptRow, ReceiptRowStatus } from './receipt-analyze';

 

export type Actor = { userId: number; username: string; isAdmin?: boolean };

export type BatchRowSnapshot = {
  format: 'erp-batch-row/v1';
  materialId: number;
  revisionId: number;
  revisionLabel: string | null;
  plmNo: string | null;
  name: string;
   
  erpName?: string;
  /** 组批时判定的用途（trial/formal/verify/production/single）；判定失败时为空 */
  codeUsage?: string | null;
  spec: string | null;
  unit: string;
  legacyCode: string | null;
  matType: string | null;
  supply: string;
  isFixedAsset: number | null;
  financialCategory: number | null;
  categoryNodeId: number | null;
  categoryPathText: string | null;
  releaseItemId: number;
  releaseRequestNo: string;
  frozenDigest: string;
  frozenFiles: { rd: number; purchase: number };
  capturedAt: string;
};

type QueueRow = {
  item_id: number; request_id: number; request_no: string; material_id: number; revision_id: number;
  plm_no: string | null; mat_name: string; mat_spec: string | null; revision_label: string | null;
  unit: string; legacy_code: string | null; mat_type: string | null; supply: string;
  is_fixed_asset: number | null;
  maturity: string | null;
  financial_category: number | null; category_node_id: number | null; category_path_text: string | null;
  frozen_digest: string; snapshot_json: string; approved_at: string | null;
};

export type CategoryState = {
  code: string | null;
  name: string | null;
  source: 'auto' | 'manual' | 'none';
  problem: string | null;
};

export type QueueItem = {
  releaseItemId: number;
  requestId: number;
  requestNo: string;
  materialId: number;
  revisionId: number;
  plmNo: string | null;
  name: string;
  spec: string | null;
  revisionLabel: string | null;
  unit: string;
  categoryPathText: string | null;
  frozenFiles: { rd: number; purchase: number };
  approvedAt: string | null;
  category: CategoryState;
};

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

function frozenCounts(snapshotJson: string): { rd: number; purchase: number } {
  try {
    const snapshot = JSON.parse(snapshotJson) as { rdFiles?: unknown[]; purchaseFiles?: unknown[] };
    return { rd: (snapshot.rdFiles ?? []).length, purchase: (snapshot.purchaseFiles ?? []).length };
  } catch {
    return { rd: 0, purchase: 0 };
  }
}

/** 技术分类 → ERP 末级（只认库里的分类节点；没有就返回原因，不按名称猜） */
function resolveRowCategory(db: Db, nodeId: number | null): CategoryState {
  if (!nodeId) {
    return { code: null, name: null, source: 'none', problem: '物料版本没有挂技术分类，无法确定 ERP 末级分类' };
  }
  const node = db.prepare('SELECT node_code, node_name FROM md_category_node WHERE id = ? AND deleted_at IS NULL')
    .get(nodeId) as { node_code: string; node_name: string } | undefined;
  if (!node) {
    return { code: null, name: null, source: 'none', problem: '技术分类节点已不存在，无法解析 ERP 末级分类' };
  }
  const resolved = resolveCategory({
    node_code: node.node_code, node_name: node.node_name, placeholder: isPlaceholderCategory(node),
  });
  if (!resolved.ok) return { code: null, name: null, source: 'none', problem: resolved.detail };
  return { code: resolved.code, name: resolved.name, source: 'auto', problem: null };
}

const QUEUE_SELECT = `
  SELECT i.id AS item_id, i.request_id, r.request_no, i.material_id, i.revision_id,
         m.plm_no, m.mat_name, rv.spec AS mat_spec, rv.revision_label, rv.unit, rv.legacy_code,
         m.mat_type, m.is_fixed_asset, rv.supply, rv.financial_category, rv.maturity, rv.category_node_id, rv.category_path_text,
         i.frozen_digest, i.snapshot_json, i.approved_at
    FROM md_release_request_item i
    JOIN md_release_request r ON r.id = i.request_id
    JOIN md_material m ON m.id = i.material_id
    JOIN md_material_revision rv ON rv.id = i.revision_id
`;

function toQueueItem(db: Db, row: QueueRow): QueueItem {
  const resolved = resolveRowCategory(db, row.category_node_id === null ? null : Number(row.category_node_id));
  /**
   * 待办里就先把"分类与财务类别不同类"标出来，别等领进批次才发现。
   * 这类物料在 PLM 里挂错了技术分类，需要先改分类（或由管理员在批次里重选同类末级）。
   */
  const classCheck = resolved.code
    ? checkLeafClass({
      leafCode: resolved.code,
      financialCategory: row.financial_category === null ? null : Number(row.financial_category),
      byCode: loadCategoryDict().byCode,
    })
    : null;
  const category: CategoryState = classCheck && !classCheck.ok
    ? { code: null, name: null, source: 'none', problem: classCheck.reason }
    : resolved;
  return {
    releaseItemId: Number(row.item_id),
    requestId: Number(row.request_id),
    requestNo: String(row.request_no),
    materialId: Number(row.material_id),
    revisionId: Number(row.revision_id),
    plmNo: row.plm_no ?? null,
    name: String(row.mat_name),
    spec: row.mat_spec ?? null,
    revisionLabel: row.revision_label ?? null,
    unit: String(row.unit ?? ''),
    categoryPathText: row.category_path_text ?? null,
    frozenFiles: frozenCounts(String(row.snapshot_json)),
    approvedAt: row.approved_at ?? null,
    category,
  };
}

/**
 * 物料管理员是否已配置：看有没有**非管理员**账号同时具备 `erp.view` 与 `material.export`。
 * 旧库（4 账号）没有 trial-erp 时返回 false——不自动播种、不提权，只在界面提示"待配置"，
 * 管理员仍可临时办理（isAdmin 兜底）。
 */
export function erpAdminStatus(db: Db): { configured: boolean; users: string[]; note: string } {
  const rows = db.prepare(`
    SELECT u.username,
           MAX(CASE WHEN p.code = 'erp.view' THEN 1 ELSE 0 END) AS can_view,
           MAX(CASE WHEN p.code = 'material.export' THEN 1 ELSE 0 END) AS can_export
      FROM users u
      LEFT JOIN role_permissions rp ON rp.roleId = u.roleId
      LEFT JOIN permissions p ON p.id = rp.permissionId
     WHERE u.isAdmin = 0 AND u.status = '启用'
     GROUP BY u.id
  `).all() as Array<{ username: string; can_view: number; can_export: number }>;
  const users = rows.filter((row) => Number(row.can_view) === 1 && Number(row.can_export) === 1).map((row) => row.username);
  return {
    configured: users.length > 0,
    users,
    note: users.length > 0
      ? `物料管理员：${users.join('、')}`
      : '物料管理员待配置：没有账号同时具备 erp.view 与 material.export；可给现有账号授权，或临时由管理员办理',
  };
}

/** 待办：已审批通过、且还没被任何批次领走；只列首次发布（升版不新增 ERP 号） */
export function listApprovedQueue(db: Db): QueueItem[] {
  ensureErpReceiptSchema(db);
  /**
   * fix1：首发两个查询都要排除升版条目。
   * 这里对应"ERP 可领取列表"——升版（仅内部变化或改 ERP 字段）都不进首发表，
   * 前者由 NPI 发布、后者由物料管理员核原码并逐颗确认完成。
   * 用 COALESCE 兜住旧库可能为 NULL 的 flow_kind，避免把旧首发数据一起过滤掉。
   */
  const rows = db.prepare(`${QUEUE_SELECT}
    LEFT JOIN md_erp_batch_item bi ON bi.release_item_id = i.id
   WHERE i.status = 'approved' AND bi.id IS NULL
     AND COALESCE(i.flow_kind, 'first') = 'first'
   ORDER BY COALESCE(i.approved_at, i.last_event_at), i.id`).all() as QueueRow[];
  return rows.map((row) => toQueueItem(db, row));
}

function nextBatchNo(db: Db, at: string): string {
  const month = at.slice(2, 7).replace('-', '');
  const prefix = `ERP-${month}-`;
  const last = db.prepare('SELECT batch_no FROM md_erp_batch WHERE batch_no LIKE ? ORDER BY batch_no DESC LIMIT 1')
    .get(`${prefix}%`) as { batch_no: string } | undefined;
  const next = last ? Number(last.batch_no.slice(prefix.length)) + 1 : 1;
  return `${prefix}${String(next).padStart(4, '0')}`;
}

export type CreateBatchResult = {
  batchId: number;
  batchNo: string;
  itemCount: number;
};

/**
 * 领条目组批。
 *
 * 失败语义（都对办理人可见，不吞）：
 * - 有条目已被别的批次领走 → 409，写明**在哪一批**；
 * - 有条目不是已审状态 → 409，写明当前状态；
 * - 并发写入撞唯一约束 → 409，提示刷新后重试（不重试猜测、不自动换批号重领）。
 */
 
function assertFirstPublishBatch(db: Db, batchId: number): void {
  const rows = db.prepare(`
    SELECT bi.row_no, m.plm_no, r.source_revision_id
      FROM md_erp_batch_item bi
      JOIN md_material_revision r ON r.id = bi.revision_id
      JOIN md_material m ON m.id = bi.material_id
     WHERE bi.batch_id = ? AND r.source_revision_id IS NOT NULL
     ORDER BY bi.row_no, bi.id
  `).all(batchId) as Array<{ row_no: number | null; plm_no: string; source_revision_id: number }>;
  if (rows.length) {
    throw AppError.conflict(
      `本批含 ${rows.length} 行升版草稿，不能走首次发布链路（普通升版不新增 ERP 号）：\n`
      + rows.map((row) => `第 ${row.row_no ?? '?'} 行 ${row.plm_no}（源版本 #${row.source_revision_id}）`).join('\n')
      + '\n升版分流尚未实现：仅内部变化将由 NPI 办结；改变 ERP 输出的字段由物料管理员核既有码。本批不出文件、不改状态。',
    );
  }
}

export function createBatch(db: Db, actor: Actor, releaseItemIds: number[], note: string | null): CreateBatchResult {
  ensureErpReceiptSchema(db);
  const ids = Array.from(new Set(releaseItemIds.map(Number).filter((id) => Number.isInteger(id) && id > 0)));
  if (!ids.length) throw AppError.badRequest('请选择至少一个已审条目');

  const at = new Date().toISOString();
  try {
    return db.transaction((): CreateBatchResult => {
      const rows = db.prepare(`${QUEUE_SELECT}
        WHERE i.id IN (${ids.map(() => '?').join(',')})
      `).all(...ids) as QueueRow[];
      if (rows.length !== ids.length) throw AppError.notFound('有条目不存在或已被删除，请刷新后重试');

      const claimed = db.prepare(`
        SELECT bi.release_item_id, b.batch_no FROM md_erp_batch_item bi
          JOIN md_erp_batch b ON b.id = bi.batch_id
         WHERE bi.release_item_id IN (${ids.map(() => '?').join(',')})
      `).all(...ids) as Array<{ release_item_id: number; batch_no: string }>;
      if (claimed.length) {
        const detail = claimed.map((row) => `条目 ${row.release_item_id} 已在批次 ${row.batch_no}`).join('；');
        throw AppError.conflict(`这些条目已经被领走：${detail}。刷新后重新选择未领取的条目。`);
      }

      const wrong = rows.filter((row) => {
        const status = db.prepare('SELECT status FROM md_release_request_item WHERE id = ?').get(row.item_id) as { status: string };
        return status.status !== 'approved';
      });
      if (wrong.length) {
        const detail = wrong.map((row) => `${row.request_no} 的「${row.mat_name}」当前不是已审状态`).join('；');
        throw AppError.conflict(`只能领取已审条目：${detail}`);
      }

      const revisionRows = db.prepare(`
        SELECT i.id AS item_id, r.source_revision_id, m.plm_no
          FROM md_release_request_item i
          JOIN md_material_revision r ON r.id = i.revision_id
          JOIN md_material m ON m.id = i.material_id
         WHERE i.id IN (${ids.map(() => '?').join(',')}) AND r.source_revision_id IS NOT NULL
      `).all(...ids) as Array<{ item_id: number; source_revision_id: number; plm_no: string }>;
      if (revisionRows.length) {
        throw AppError.conflict(
          `这些条目来自升版草稿，不能进入首次发布组批（普通升版不新增 ERP 号）：`
          + revisionRows.map((row) => `${row.plm_no}（源版本 #${row.source_revision_id}）`).join('、')
          + '。升版分流尚未实现，本批未领取任何条目、未改状态。',
        );
      }

      const batchNo = nextBatchNo(db, at);
      const batchId = Number(db.prepare(`
        INSERT INTO md_erp_batch (batch_no, status, note, created_by, created_by_name, created_at)
        VALUES (?, 'draft', ?, ?, ?, ?)
      `).run(batchNo, note, actor.userId, actor.username, at).lastInsertRowid);

      const insert = db.prepare(`
        INSERT INTO md_erp_batch_item (
          batch_id, release_item_id, request_id, request_no, material_id, revision_id, material_version,
          status, category_source, erp_category_code, erp_category_name, category_problem, snapshot_json,
          claimed_at, claimed_by, claimed_by_name
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of rows) {
        const category = resolveRowCategory(db, row.category_node_id === null ? null : Number(row.category_node_id));
        const financialCategory = row.financial_category === null ? null : Number(row.financial_category);
        /**
         * 财务类别 ↔ 末级分类必须同分支（step4/fix3）。
         *
         * 自动解析只能保证"编码在字典里且是末级"，**保证不了它属于这颗料的财务类别**：
         * 5 类产成品的 PLM 分类节点若叫「半成品」，就会解析成 `10 半成品`——正是
         * `ui2-base.xlsx` 里 X/Y 与 AW/AX 写 `10 / 半成品` 的来源。
         * 这种结果不写进批次行，改记原因，由管理员重选一个同分支末级；导入前就被拦住。
         */
        const classCheck = category.code && financialCategory !== null
          ? checkLeafClass({ leafCode: category.code, financialCategory, byCode: loadCategoryDict().byCode })
          : null;
        const classFailed = Boolean(classCheck && !classCheck.ok);
        const storedCode = classFailed ? null : category.code;
        const storedName = classFailed ? null : category.name;
        const storedSource = classFailed ? 'none' : category.source;
        const categoryProblem = classCheck && !classCheck.ok
          ? classCheck.reason
          : (category.code ? null : category.problem);
        // 组批时还没有 ERP 编码：只按类别+成熟度判用途，再做名称派生（前缀校验留到回填/发布）
        const usage = resolveUsageByCategory({ financialCategory, maturity: row.maturity ?? null });
        const plmName = String(row.mat_name);
        const snapshot: BatchRowSnapshot = {
          format: 'erp-batch-row/v1',
          materialId: Number(row.material_id),
          revisionId: Number(row.revision_id),
          revisionLabel: row.revision_label ?? null,
          plmNo: row.plm_no ?? null,
          name: plmName,
          erpName: usage.ok ? erpDisplayName(plmName, usage.usage) : plmName,
          codeUsage: usage.ok ? usage.usage : null,
          spec: row.mat_spec ?? null,
          unit: String(row.unit ?? ''),
          legacyCode: row.legacy_code ?? null,
          matType: row.mat_type ?? null,
          supply: String(row.supply ?? ''),
          isFixedAsset: row.is_fixed_asset === null || row.is_fixed_asset === undefined ? null : Number(row.is_fixed_asset),
          financialCategory,
          categoryNodeId: row.category_node_id === null ? null : Number(row.category_node_id),
          categoryPathText: row.category_path_text ?? null,
          releaseItemId: Number(row.item_id),
          releaseRequestNo: String(row.request_no),
          frozenDigest: String(row.frozen_digest),
          frozenFiles: frozenCounts(String(row.snapshot_json)),
          capturedAt: at,
        };
        insert.run(
          batchId, Number(row.item_id), Number(row.request_id), String(row.request_no),
          Number(row.material_id), Number(row.revision_id), row.revision_label ?? null,
          storedSource, storedCode, storedName, categoryProblem,
          JSON.stringify(snapshot), at, actor.userId, actor.username,
        );
      }
      return { batchId, batchNo, itemCount: rows.length };
    }).immediate();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE constraint failed: md_erp_batch_item\.release_item_id/i.test(message)) {
      throw AppError.conflict('有条目在同一时刻被另一个窗口领走（唯一约束拦截），本次未创建批次；刷新后重新选择。');
    }
    if (/UNIQUE constraint failed: md_erp_batch\.batch_no/i.test(message)) {
      throw AppError.conflict('批次号生成冲突，本次未创建批次；请重试一次。');
    }
    throw error;
  }
}

export type BatchStatus = 'draft' | 'exported' | 'org_exported';

export type BatchSummary = {
  batchId: number;
  batchNo: string;
  status: BatchStatus;
  note: string | null;
  createdBy: string;
  createdAt: string;
  itemCount: number;
  exportedAt: string | null;
  exportFile: string | null;
  exportRows: number | null;
  orgFile: string | null;
  orgRows: number | null;
  orgExportedAt: string | null;
  /** 基础表 AC/AD/AE 三项开关的当前值（导出前可改，导出后只读） */
  baseSwitches: BaseSwitches;
};

/** 从库行读三项开关：旧批没有列值时按默认「否」——与模板默认一致，不猜是 */
function switchesOf(row: Record<string, unknown>): BaseSwitches {
  const pick = (value: unknown, fallback: '是' | '否'): '是' | '否' => (value === '是' || value === '否' ? value : fallback);
  return {
    versionControl: pick(row.base_version_control, DEFAULT_BASE_SWITCHES.versionControl),
    affectInv: pick(row.base_affect_inv, DEFAULT_BASE_SWITCHES.affectInv),
    affectPlan: pick(row.base_affect_plan, DEFAULT_BASE_SWITCHES.affectPlan),
  };
}

export function listBatches(db: Db): BatchSummary[] {
  ensureErpReceiptSchema(db);
  const rows = db.prepare(`
    SELECT b.*, (SELECT COUNT(*) FROM md_erp_batch_item i WHERE i.batch_id = b.id) AS item_count
      FROM md_erp_batch b ORDER BY b.id DESC
  `).all() as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    batchId: Number(row.id),
    batchNo: String(row.batch_no),
    status: String(row.status) as BatchStatus,
    note: (row.note as string | null) ?? null,
    createdBy: String(row.created_by_name),
    createdAt: String(row.created_at),
    itemCount: Number(row.item_count),
    exportedAt: (row.exported_at as string | null) ?? null,
    exportFile: (row.export_file as string | null) ?? null,
    exportRows: row.export_rows === null || row.export_rows === undefined ? null : Number(row.export_rows),
    orgFile: (row.org_file as string | null) ?? null,
    orgRows: row.org_rows === null || row.org_rows === undefined ? null : Number(row.org_rows),
    orgExportedAt: (row.org_exported_at as string | null) ?? null,
    baseSwitches: switchesOf(row),
  }));
}

export type BatchItemView = {
  releaseStatus: string | null;
  id: number;
  rowNo: number | null;
  releaseItemId: number;
  requestNo: string;
  materialId: number;
  revisionId: number;
  revisionLabel: string | null;
  plmNo: string | null;
  name: string;
   
  erpName: string | null;
  spec: string | null;
  unit: string;
  frozenFiles: { rd: number; purchase: number };
  status: string;
  /** 这颗料的财务类别（组批快照）——分类候选据此过滤，界面也用它说人话 */
  financialCategory: number | null;
  /** 组批时冻结的料号用途（trial/formal/verify/production/single）；判定失败或被构造样本时为空 */
  codeUsage: string | null;
  /**
   * "当时该用哪个前缀"的证据（fix4）：批次快照 → 送审冻结成熟度 → 发布事实 → 无。
   * 旧 3 类批次没有证据时，回填与组织表都按"待核"处理，不凭前缀猜。
   */
  usageEvidence: {
    usage: string | null;
    maturity: string | null;
    source: 'batch-snapshot' | 'release-snapshot' | 'publish-fact' | 'none';
    detail: string;
  };
  category: CategoryState;
  confirmedBy: string | null;
  confirmedAt: string | null;
  erpCode: string | null;
  codeReceivedAt: string | null;
  codeReceivedBy: string | null;
  /** 是否固定资产：组织表必须确认；新模型建料没有这一项，需要管理员在批次里选 */
  isFixedAsset: number | null;
  assetSource: 'snapshot' | 'manual' | 'material' | 'none';
  assetConfirmedBy: string | null;
};

export type BatchDetail = BatchSummary & { items: BatchItemView[] };

export function batchDetail(db: Db, batchId: number): BatchDetail {
  ensureErpReceiptSchema(db);
  const batch = listBatches(db).find((row) => row.batchId === batchId);
  if (!batch) throw AppError.notFound('批次不存在');
  const rows = db.prepare(`SELECT bi.*, ri.status AS release_status
    FROM md_erp_batch_item bi LEFT JOIN md_release_request_item ri ON ri.id = bi.release_item_id
    WHERE bi.batch_id = ? ORDER BY COALESCE(bi.row_no, 9999), bi.id`)
    .all(batchId) as Array<Record<string, unknown>>;
  const items = rows.map((row) => {
    const snapshot = JSON.parse(String(row.snapshot_json)) as BatchRowSnapshot;
    const code = (row.erp_category_code as string | null) ?? null;
    /**
     * 分类问题分两种来源，合起来给界面与导出闸门用：
     * - 没有分类：优先用组批时记下的原因（可能是"自动解析不合法"），再回落到现场解析；
     * - 已有分类：**每次读都按财务类别重核一遍**——历史行（fix3 之前存的）也是错的，
     *   不能因为它"当年写进去了"就放行，那正是要拦在导出前的对象。
     */
    const storedProblem = (row.category_problem as string | null) ?? null;
    const classCheck = code
      ? checkLeafClass({
        leafCode: code,
        financialCategory: snapshot.financialCategory ?? null,
        byCode: loadCategoryDict().byCode,
      })
      : null;
    const problem = !code
      ? (storedProblem ?? resolveRowCategory(db, snapshot.categoryNodeId).problem)
      : (classCheck && !classCheck.ok ? classCheck.reason : null);
    const manualAsset = row.asset_confirmed === null || row.asset_confirmed === undefined ? null : Number(row.asset_confirmed);
    const materialAsset = (db.prepare('SELECT is_fixed_asset FROM md_material WHERE id = ?')
      .get(Number(row.material_id)) as { is_fixed_asset: number | null } | undefined)?.is_fixed_asset ?? null;
    const assetValue: { db: number | null; source: 'snapshot' | 'manual' | 'material' | 'none' } =
      manualAsset !== null ? { db: manualAsset, source: 'manual' }
        : snapshot.isFixedAsset !== null && snapshot.isFixedAsset !== undefined ? { db: Number(snapshot.isFixedAsset), source: 'snapshot' }
          : materialAsset !== null ? { db: Number(materialAsset), source: 'material' }
            : { db: null, source: 'none' };
    return {
      id: Number(row.id),
      rowNo: row.row_no === null || row.row_no === undefined ? null : Number(row.row_no),
      releaseStatus: row.release_status ? String(row.release_status) : null,
      releaseItemId: Number(row.release_item_id),
      requestNo: String(row.request_no),
      materialId: Number(row.material_id),
      revisionId: Number(row.revision_id),
      revisionLabel: snapshot.revisionLabel,
      plmNo: snapshot.plmNo,
      name: snapshot.name,
      erpName: snapshot.erpName ?? null,
      spec: snapshot.spec,
      unit: snapshot.unit,
      frozenFiles: snapshot.frozenFiles,
      status: String(row.status),
      financialCategory: snapshot.financialCategory ?? null,
      codeUsage: snapshot.codeUsage ?? null,
      usageEvidence: usageEvidenceOf(db, {
        releaseItemId: Number(row.release_item_id),
        revisionId: Number(row.revision_id),
        snapshotUsage: snapshot.codeUsage ?? null,
      }),
      category: {
        code,
        name: (row.erp_category_name as string | null) ?? null,
        source: (String(row.category_source ?? 'none') as CategoryState['source']),
        problem,
      },
      confirmedBy: (row.category_confirmed_by as string | null) ?? null,
      confirmedAt: (row.category_confirmed_at as string | null) ?? null,
      erpCode: (row.erp_code as string | null) ?? null,
      codeReceivedAt: (row.code_received_at as string | null) ?? null,
      codeReceivedBy: (row.code_received_by as string | null) ?? null,
      isFixedAsset: assetValue.db ?? null,
      assetSource: assetValue.source,
      assetConfirmedBy: (row.asset_confirmed_by as string | null) ?? null,
    };
  });
  return { ...batch, items };
}

/** 供界面选：ERP 分类字典里的**末级**（不做名称猜测、不生成候选） */
export function listErpLeaves(): Array<{ code: string; name: string; path: string; rootCode: string; rootName: string }> {
  const { byCode } = loadCategoryDict();
  return [...byCode.values()]
    .filter((node: ErpCategoryNode) => node.leaf)
    .map((node) => {
      const root = rootClassOf(node.code, byCode);
      return {
        code: node.code, name: node.name, path: node.path,
        rootCode: root?.code ?? '', rootName: root?.name ?? '',
      };
    })
    .sort((a, b) => a.code.localeCompare(b.code));
}

/** 物料管理员逐行确认 ERP 末级分类（只在 draft 批次上允许） */
export function setItemCategory(db: Db, actor: Actor, batchId: number, itemId: number, erpCode: string): BatchItemView {
  ensureErpReceiptSchema(db);
  const batch = db.prepare('SELECT status FROM md_erp_batch WHERE id = ?').get(batchId) as { status: string } | undefined;
  if (!batch) throw AppError.notFound('批次不存在');
  if (batch.status !== 'draft') throw AppError.conflict('这一批已经导出，不能再改分类。要改请新建一批（旧批只作凭证）');
  const item = db.prepare('SELECT id, snapshot_json FROM md_erp_batch_item WHERE id = ? AND batch_id = ?')
    .get(itemId, batchId) as { id: number; snapshot_json: string } | undefined;
  if (!item) throw AppError.notFound('这一批里没有该条目');

  const { byCode } = loadCategoryDict();
  const target = byCode.get(erpCode);
  if (!target) throw AppError.badRequest(`ERP 分类编码 ${erpCode} 不在字典里`);
  if (!target.leaf) throw AppError.badRequest(`分类 ${target.code}（${target.name}）是上级分类，物料只能挂末级`);

  /**
   * 只能选**这颗料财务类别分支下**的末级（step4/fix3）。
   * 选择入口是分类错配的第二个人工入口：fix2 的批次里管理员把 5 类产成品选成了
   * `10 半成品`，导出时没有任何一处能发现。这里直接拒绝并列出可选项，别等到导出。
   */
  const snapshot = JSON.parse(String(item.snapshot_json)) as BatchRowSnapshot;
  const classCheck = checkLeafClass({
    leafCode: target.code,
    financialCategory: snapshot.financialCategory ?? null,
    byCode,
  });
  if (!classCheck.ok) {
    throw AppError.badRequest(
      `不能挂这个分类：${classCheck.reason}。`
      + (snapshot.financialCategory === null || snapshot.financialCategory === undefined
        ? '先补这颗料的财务类别再选分类。'
        : `这颗料是${financeClassLabel(snapshot.financialCategory)}，请选同类末级后重试；本操作未改动任何数据。`),
    );
  }

  const at = new Date().toISOString();
  db.prepare(`UPDATE md_erp_batch_item
      SET erp_category_code = ?, erp_category_name = ?, category_source = 'manual',
          category_problem = NULL,
          category_confirmed_by = ?, category_confirmed_at = ?
    WHERE id = ? AND batch_id = ?`)
    .run(target.code, target.name, actor.username, at, itemId, batchId);
  return batchDetail(db, batchId).items.find((row) => row.id === itemId)!;
}

export type ExportResult = {
  batchId: number;
  batchNo: string;
  file: string;
  bytes: number;
  sha256: string;
  rows: number;
};

 
/**
 * 改基础表三项开关（启用版本管理 / 影响库存 / 影响计划）。
 *
 * 三条硬规则：
 * 1. **只在首次导出前**（批次 `draft`）能改。已导出的批次文件已交 ERP，
 *    改开关不会改回那份文件，只会让 PLM 记录与 ERP 对不上——直接拒绝，让另建新批。
 * 2. 只接受 是/否，不猜"真/1/yes"这类写法；不传的项保持原值，不做"整组覆盖"。
 * 3. **只动这三列**，不碰组织表 L~U 十个能力开关（那组开关由属性规则表决定，
 *    组织表生成时按供属性算，与这里无关）。
 */
export function setBaseSwitches(
  db: Db, actor: Actor, batchId: number,
  patch: { versionControl?: unknown; affectInv?: unknown; affectPlan?: unknown },
): BatchDetail {
  ensureErpReceiptSchema(db);
  const batch = db.prepare('SELECT status, base_version_control, base_affect_inv, base_affect_plan FROM md_erp_batch WHERE id = ?')
    .get(batchId) as Record<string, unknown> | undefined;
  if (!batch) throw AppError.notFound('批次不存在');
  if (String(batch.status) !== 'draft') {
    throw AppError.conflict(
      '这一批已经导出基础表，三项开关不能再改：ERP 已收到那份文件，改这里不会改回文件。'
      + '确需调整请另建新批重新导出。',
    );
  }
  const current = switchesOf(batch);
  const next: BaseSwitches = {
    versionControl: patch.versionControl === undefined
      ? current.versionControl : parseBaseSwitch(patch.versionControl, '「启用版本管理」'),
    affectInv: patch.affectInv === undefined
      ? current.affectInv : parseBaseSwitch(patch.affectInv, '「影响库存」'),
    affectPlan: patch.affectPlan === undefined
      ? current.affectPlan : parseBaseSwitch(patch.affectPlan, '「影响计划」'),
  };
  db.prepare(`UPDATE md_erp_batch
      SET base_version_control = ?, base_affect_inv = ?, base_affect_plan = ?
    WHERE id = ?`)
    .run(next.versionControl, next.affectInv, next.affectPlan, batchId);
  void actor;
  return batchDetail(db, batchId);
}

export async function exportBatch(
  db: Db, actor: Actor, batchId: number, storage: { uploadDir: string },
): Promise<ExportResult> {
  ensureErpReceiptSchema(db);
  const batch = db.prepare('SELECT * FROM md_erp_batch WHERE id = ?').get(batchId) as Record<string, unknown> | undefined;
  if (!batch) throw AppError.notFound('批次不存在');
  assertFirstPublishBatch(db, batchId);
  if (String(batch.status) !== 'draft') {
    return {
      batchId,
      batchNo: String(batch.batch_no),
      file: String(batch.export_file),
      bytes: Number(batch.export_bytes ?? 0),
      sha256: String(batch.export_sha256),
      rows: Number(batch.export_rows ?? 0),
    };
  }

  const detail = batchDetail(db, batchId);
  if (detail.items.length === 0) throw AppError.conflict('这一批没有条目，无法导出');
  /**
   * 导出前的最后一道分类闸门。`batchDetail` 已经把"未选分类"与"分类与财务类别不同类"
   * 都算进 `category.problem`；这里再按两种原因分开报，办理人一眼知道是"没选"还是"选错了"。
   * **整单阻断**：不生成文件、不改状态、不"先导一半"。
   */
  const blocked = detail.items.filter((row) => !row.category.code || row.category.problem);
  if (blocked.length) {
    const unconfirmed = blocked.filter((row) => !row.category.code);
    const mismatched = blocked.filter((row) => row.category.code && row.category.problem);
    /** 草稿批次还没分配行号（行号在导出成功时写），用"本批第 N 项"指位，别拿 ? 糊过去 */
    const labelOf = (row: typeof detail.items[number]) => {
      const index = detail.items.findIndex((item) => item.id === row.id);
      return row.rowNo === null ? `本批第 ${index + 1} 项「${row.name}」` : `第 ${row.rowNo} 行「${row.name}」`;
    };
    const lines: string[] = [`导出已阻断，未生成任何文件。共 ${blocked.length} 行分类不合规：`];
    for (const row of unconfirmed) {
      lines.push(`${labelOf(row)}：${row.category.problem ?? '未选择 ERP 末级分类'}`);
    }
    for (const row of mismatched) {
      lines.push(`${labelOf(row)}：已选 ${row.category.code}（${row.category.name}），但${row.category.problem}`);
    }
    lines.push('在批次里把这几行改选为本类别分支下的 ERP 末级分类后重试；本操作不改变任何状态。');
    throw AppError.conflict(lines.join('\n'));
  }

  /**
   * 首次导出前的「用途待核」闸门（fix4）。
   *
   * 3 类研发件该发 3 前缀验证码还是 1 前缀生产码，取决于**该版本当时的成熟度**。
   * 旧批次既没冻结用途、送审快照里也没有成熟度时，这条链走完必然卡在组织表——
   * 与其让 ERP 先发一个可能用不了的号，不如在**首次导出**就停下，把"缺哪份证据"说清楚。
   * 5/10 类与单码类别不受影响（前缀与成熟度无关）。
   */
  const undetermined = detail.items.filter((item) =>
    item.financialCategory === 3 && item.usageEvidence.source === 'none');
  if (undetermined.length) {
    throw AppError.conflict(
      `导出已阻断，未生成任何文件。共 ${undetermined.length} 行是 3 类研发件，但没有可证明的用途：\n`
      + undetermined.map((item) => `第 ${item.rowNo ?? '?'} 行「${item.name}」：${item.usageEvidence.detail}`).join('\n')
      + '\n3 类 T1 发验证码（3 前缀）、T2/T3 发生产码（1 前缀），两种前缀都合法，系统不凭前缀猜。'
      + '\n请由管理员核对这一版当时的成熟度并补进送审记录后再导出；补不齐则转人工处理。本操作不改变任何状态。',
    );
  }

  const units = loadUnitLookup(db);
  /**
   * 三项开关按**批次记录**写入模板 AC/AD/AE：导出前办理人改过的值在这里生效。
   * 导出后这三项不再接受修改（见 setBaseSwitches），文件摘要因此保持可核对。
   */
  const switches = switchesOf(batch);
  const rows: Array<Record<number, string>> = [];
  for (const item of detail.items) {
    const snapshot = db.prepare('SELECT snapshot_json FROM md_erp_batch_item WHERE id = ?')
      .get(item.id) as { snapshot_json: string };
    const data = JSON.parse(String(snapshot.snapshot_json)) as BatchRowSnapshot;
    const category: ResolvedCategory = {
      ok: true,
      code: String(item.category.code),
      name: String(item.category.name),
      path: '',
      basis: item.category.source === 'manual' ? 'explicit-map' : 'same-code',
    };
    const cells = buildErpCells({
      code_prefix: String(data.financialCategory ?? ''),
       
      mat_name: data.erpName ?? data.name,
      mat_spec: data.spec ?? '',
      mat_type: data.matType ?? 'STANDARD',
      mat_group_id: data.categoryNodeId ?? 0,
      sup_type: data.supply,
      mat_prop: '',
      base_uom: data.unit,
      ctrl_level: 'B',
      legacy_code: data.legacyCode ?? undefined,
    } as CreateMaterialInput, units, category, switches);
    rows.push(cells);
  }

  const rendered = await renderErpTemplate(ERP_TEMPLATES.base, rows, 50);
  const digest = sha256(rendered.buffer);
  const fileName = `${detail.batchNo}-${digest.slice(0, 8)}.xlsx`;
  const relative = path.join('erp-exports', fileName);
  const fullPath = path.join(storage.uploadDir, relative);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, rendered.buffer);

  const at = new Date().toISOString();
  const { byCode } = loadCategoryDict();
  const rulesVersion = `erp-base-v1|dict:${(byCode.size ? 'loaded' : 'empty')}`;
  db.transaction(() => {
    db.prepare(`UPDATE md_erp_batch
        SET status = 'exported', exported_by_name = ?, exported_at = ?, export_file = ?, export_path = ?,
            export_sha256 = ?, export_bytes = ?, export_rows = ?, rules_version = ?
      WHERE id = ?`)
      .run(actor.username, at, fileName, relative, digest, rendered.buffer.length, rows.length, rulesVersion, batchId);
    const update = db.prepare("UPDATE md_erp_batch_item SET status = 'exported', row_no = ? WHERE id = ?");
    detail.items.forEach((item, index) => update.run(5 + index, item.id));
  }).immediate();

  return { batchId, batchNo: detail.batchNo, file: fileName, bytes: rendered.buffer.length, sha256: digest, rows: rows.length };
}

/** 下载已导出的文件：只回原文件，先校验摘要，缺失/被改动就报错而不是重新生成 */
export function batchFile(
  db: Db, batchId: number, storage: { uploadDir: string },
): { fullPath: string; file: string; bytes: number; risk: FileRisk } {
  ensureErpReceiptSchema(db);
  const row = db.prepare('SELECT * FROM md_erp_batch WHERE id = ?').get(batchId) as Record<string, unknown> | undefined;
  if (!row) throw AppError.notFound('批次不存在');
  if (!['exported', 'org_exported'].includes(String(row.status))) throw AppError.conflict('这一批还没有导出，先导出再下载');
  const fullPath = path.join(storage.uploadDir, String(row.export_path));
  if (!fs.existsSync(fullPath)) {
    throw AppError.conflict('导出文件不在存储中（可能已被清理）；为避免与 ERP 已收文件不一致，本批不会重新生成，请另建新批');
  }
  const actual = sha256(fs.readFileSync(fullPath));
  if (actual !== String(row.export_sha256)) {
    throw AppError.conflict('导出文件的摘要与批次记录不一致（文件被改动过），已拒绝下载；请另建新批');
  }
  return {
    fullPath, file: String(row.export_file), bytes: Number(row.export_bytes ?? 0),
    risk: fileRiskOf(db, batchId, 'base'),
  };
}


/* ------------------------------------------------------------------ *
 * 第二段：ERP 发号回填与组织公共信息表
 * ------------------------------------------------------------------ */

/** 逐行确认「是否固定资产」（只影响组织表；已生成组织表后不许改） */
export function setItemAsset(db: Db, actor: Actor, batchId: number, itemId: number, value: number): BatchItemView {
  ensureErpReceiptSchema(db);
  if (value !== 0 && value !== 1) throw AppError.badRequest('固定资产标记只能是 0 或 1');
  const batch = db.prepare('SELECT status, org_file FROM md_erp_batch WHERE id = ?').get(batchId) as { status: string; org_file: string | null } | undefined;
  if (!batch) throw AppError.notFound('批次不存在');
  if (batch.org_file) throw AppError.conflict('这一批已经生成组织表，不能再改资产标记；要改请另建新批');
  const item = db.prepare('SELECT id FROM md_erp_batch_item WHERE id = ? AND batch_id = ?').get(itemId, batchId);
  if (!item) throw AppError.notFound('这一批里没有该条目');
  db.prepare('UPDATE md_erp_batch_item SET asset_confirmed = ?, asset_confirmed_by = ?, asset_confirmed_at = ? WHERE id = ?')
    .run(value, actor.username, new Date().toISOString(), itemId);
  return batchDetail(db, batchId).items.find((row) => row.id === itemId)!;
}

/**
 * 回执预览（原表回填）：只算不写。
 *
 * 原表按"物理行号 = 批次行号"定位，不需要办理人确认；但同码跨目标、已回填改号、
 * 名称规格贴错行仍会逐行拒绝。预览结果里的 `needsConfirm` 恒为 0（该入口不存在仅按内容匹配）。
 */
export async function previewBatchReceipt(
  db: Db, batchId: number, buffer: Buffer, fileName: string,
): Promise<ReceiptResult> {
  ensureErpReceiptSchema(db);
  const batch = db.prepare('SELECT id, batch_no FROM md_erp_batch WHERE id = ?').get(batchId) as { id: number; batch_no: string } | undefined;
  if (!batch) throw AppError.notFound('批次不存在');
  assertFirstPublishBatch(db, batchId);
  const parsed = await parseBatchReceipt(buffer);
  const candidates: ReceiptCandidate[] = parsed.map((row) => ({
    sourceRow: row.excelRow, excelRow: row.excelRow,
    code: row.code, name: row.name, spec: row.spec, oldCode: '',
  }));
  const analysis = analyzeReceipt(db, batchId, candidates, matchByRowNumber);
  return {
    batchId, batchNo: batch.batch_no, file: fileName, sha256: sha256(buffer),
    ...analysis.counts, ...receiptSummary(db, batchId), rows: analysis.rows,
  };
}

/**
 * 回执提交（原表回填）：重解析 + 重新归组，不信任预览结果；
 * 回执与账本只记**实际写入**（`UPDATE` 的 changes）。
 */
export async function commitBatchReceipt(
  db: Db, actor: Actor, batchId: number, buffer: Buffer, fileName: string,
): Promise<ReceiptResult> {
  ensureErpReceiptSchema(db);
  const batch = db.prepare('SELECT id, batch_no FROM md_erp_batch WHERE id = ?').get(batchId) as { id: number; batch_no: string } | undefined;
  if (!batch) throw AppError.notFound('批次不存在');
  assertFirstPublishBatch(db, batchId);
  const parsed = await parseBatchReceipt(buffer);
  const candidates: ReceiptCandidate[] = parsed.map((row) => ({
    sourceRow: row.excelRow, excelRow: row.excelRow,
    code: row.code, name: row.name, spec: row.spec, oldCode: '',
  }));
  const { counts, rows } = commitReceipt(
    db, actor, batchId, candidates, matchByRowNumber,
    { name: fileName, sha256: sha256(buffer), bytes: buffer.length },
  );
  return {
    batchId, batchNo: batch.batch_no, file: fileName, sha256: sha256(buffer),
    ...counts, ...receiptSummary(db, batchId), rows,
  };
}

export type OrgExportResult = {
  batchId: number;
  batchNo: string;
  file: string;
  bytes: number;
  sha256: string;
  rows: number;
  /** 不影响生成本身、但这次文件仍带着的风险（目前只有"分类与财务类别不同类"） */
  warnings?: Array<{ rowNo: number | null; name: string; problem: string }>;
};

/** 组织表/发布共用的错号文案：说清"错在哪、按什么规则、怎么恢复"，不自动改历史 */
function codeProblemText(item: { rowNo: number | null; name: string; erpCode: string | null }, reason: string, expected: string[]): string {
  const expectedText = expected.length ? `（应为 ${expected.map((p) => `${p} 开头`).join(' 或 ')}）` : '';
  return `第 ${item.rowNo ?? '?'} 行「${item.name}」：ERP 编码 ${item.erpCode ?? '空'}${expectedText} —— ${reason}`;
}

/**
 * 组织公共信息表：**全部行都有 ERP 编码**才生成，缺一行都不出文件。
 * 规则沿用绿色工具：属性/存货类别/十个开关由 `buildOrgCells` 统一算，
 * 资产标记取回填时保存的行快照（没有则回落到物料主档，并如实写进结果）。
 *
 * ## step4/fix3：错号在生成前拦
 * 组织表是**按码建料**的，错号会建出一颗错的料，而且事后改名/改类都遮不住。
 * 所以这里除了"有没有码"，还按**组批时冻结的用途 + 财务类别**核一遍前缀：
 * 5 类产成品拿 `10000003`（10 开头）这种，一行都不许出现在文件里。
 * 旧批次里已经写进去的错号**不自动改**（那是已发生的事实），只阻断出文件并给出恢复路径。
 */
export async function exportOrgBatch(
  db: Db, actor: Actor, batchId: number, storage: { uploadDir: string },
): Promise<OrgExportResult> {
  ensureErpReceiptSchema(db);
  const batch = db.prepare('SELECT * FROM md_erp_batch WHERE id = ?').get(batchId) as Record<string, unknown> | undefined;
  if (!batch) throw AppError.notFound('批次不存在');
  assertFirstPublishBatch(db, batchId);
  if (String(batch.status) === 'draft') throw AppError.conflict('先导出基础表并回填 ERP 编码，再生成组织表');
  const detail = batchDetail(db, batchId);
  /**
   * 生成过的批次直接回原文件（不重算），但**风险照样带出来**：
   * 分类与财务类别不同类的历史行，文件内容无法追溯修改，只能标记。
   */
  const warnings = detail.items
    .filter((item) => item.category.problem)
    .map((item) => ({
      rowNo: item.rowNo,
      name: item.name,
      problem: `分类 ${item.category.code ?? '空'}${item.category.name ? `（${item.category.name}）` : ''}：${item.category.problem}`,
    }));
  if (String(batch.org_file ?? '')) {
    return {
      batchId, batchNo: String(batch.batch_no), file: String(batch.org_file),
      bytes: Number(batch.org_bytes ?? 0), sha256: String(batch.org_sha256), rows: Number(batch.org_rows ?? 0),
      warnings,
    };
  }

  const missing = detail.items.filter((item) => !item.erpCode);
  if (missing.length) {
    throw AppError.conflict(
      `组织表已阻断，未生成文件。共 ${missing.length} 行还没有 ERP 编码：\n`
      + missing.map((item) => `第 ${item.rowNo ?? '?'} 行「${item.name}」：未回填编码`).join('\n')
      + '\n把 ERP 发号结果导入并全部通过后再生成；本操作不改任何状态。',
    );
  }

  const snapshots = new Map<number, BatchRowSnapshot>();
  for (const item of detail.items) {
    const snapshotRow = db.prepare('SELECT snapshot_json FROM md_erp_batch_item WHERE id = ?').get(item.id) as { snapshot_json: string };
    snapshots.set(item.id, JSON.parse(String(snapshotRow.snapshot_json)) as BatchRowSnapshot);
  }

  /**
   * 错号/缺用途闸门：一行不合规就整单不生成（fix4 把"用途无证据"也纳入）。
   *
   * 判定顺序：证据（批次快照 → 送审冻结 → 发布事实）→ 前缀。
   * 3 类既无用途也无成熟度时返回 undetermined：`1` 与 `3` 都可能对，**不凭前缀放行**，
   * 该行按"待核"处理，首次生成组织表直接阻断，并给出这一行实际能走的纠正路径。
   */
  const wrongCodes: Array<{
    item: typeof detail.items[number]; reason: string; expected: string[]; kind: string;
  }> = [];
  for (const item of detail.items) {
    const check = checkCodePrefix({
      code: item.erpCode,
      financialCategory: item.financialCategory,
      usage: item.usageEvidence.usage,
      maturity: item.usageEvidence.maturity,
    });
    if (!check.ok) {
      wrongCodes.push({ item, reason: check.reason, expected: check.expected, kind: check.kind });
    }
  }
  if (wrongCodes.length) {
    const undetermined = wrongCodes.filter((row) => row.kind === 'undetermined');
    const mismatched = wrongCodes.filter((row) => row.kind !== 'undetermined');
    const lines: string[] = [];
    lines.push(`组织表已阻断，未生成任何文件。共 ${wrongCodes.length} 行不能建料：`);
    for (const row of undetermined) {
      lines.push(
        `第 ${row.item.rowNo ?? '?'} 行「${row.item.name}」：${row.item.erpCode} —— 待核：${row.reason}`
        + `（证据来源：${row.item.usageEvidence.detail}）。${UNDETERMINED_FIX.text}`,
      );
    }
    for (const row of mismatched) {
      lines.push(`${codeProblemText(row.item, row.reason, row.expected)}。${fixPathOf(row.item.erpCode).text}`);
    }
    lines.push('处理方式（系统不自动改历史、不代改号）：');
    lines.push('① 还没有编码的行：把正确编码填回原表重新导入即可，重复导入幂等；');
    lines.push('② 已经有码的行：产品内没有改号入口（回填只写空行、条目不能重领），需 ERP 作废该号后走例外换号/运维处理；');
    lines.push('③ 已生成的历史组织表按原快照可下载核对，但不得再导入 ERP。');
    throw AppError.conflict(lines.join('\n'));
  }

  const rows: Array<Record<number, string>> = [];
  for (const item of detail.items) {
    const snapshot = snapshots.get(item.id)!;
    const asset = item.isFixedAsset;
    if (asset === null) {
      throw AppError.conflict(`第 ${item.rowNo ?? '?'} 行「${item.name}」的「是否固定资产」没有确认，不能生成组织表`);
    }
    const built = buildOrgCells({
      mat_code: String(item.erpCode),
      // 与基础表同一口径：组批时冻结的 ERP 显示名（5/10 类带试制/正式后缀）
      name: snapshot.erpName ?? snapshot.name ?? item.name,
      unit: item.unit || null,
      sup_type: snapshot.supply,
      is_fixed_asset: Number(asset),
      financial_category: snapshot.financialCategory ?? null,
      line_label: `第 ${item.rowNo ?? '?'} 行`,
    });
    rows.push(built.cells);
  }

  const rendered = await renderErpTemplate(ERP_TEMPLATES.org, rows, 23);
  const digest = sha256(rendered.buffer);
  const fileName = `${detail.batchNo}-org-${digest.slice(0, 8)}.xlsx`;
  const relative = path.join('erp-exports', fileName);
  const fullPath = path.join(storage.uploadDir, relative);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, rendered.buffer);
  const at = new Date().toISOString();
  db.prepare(`UPDATE md_erp_batch
      SET status = 'org_exported', org_file = ?, org_path = ?, org_sha256 = ?, org_bytes = ?, org_rows = ?, org_exported_by_name = ?, org_exported_at = ?
    WHERE id = ?`)
    .run(fileName, relative, digest, rendered.buffer.length, rows.length, actor.username, at, batchId);

  return { batchId, batchNo: detail.batchNo, file: fileName, bytes: rendered.buffer.length, sha256: digest, rows: rows.length, warnings };
}

/** 下载组织表：同样只回原文件并校验摘要 */
export function orgFile(
  db: Db, batchId: number, storage: { uploadDir: string },
): { fullPath: string; file: string; bytes: number; risk: FileRisk } {
  ensureErpReceiptSchema(db);
  const row = db.prepare('SELECT * FROM md_erp_batch WHERE id = ?').get(batchId) as Record<string, unknown> | undefined;
  if (!row) throw AppError.notFound('批次不存在');
  if (!row.org_file) throw AppError.conflict('这一批还没有生成组织表');
  const fullPath = path.join(storage.uploadDir, String(row.org_path));
  if (!fs.existsSync(fullPath)) throw AppError.conflict('组织表文件不在存储中；本批不会重新生成，请另建新批');
  if (sha256(fs.readFileSync(fullPath)) !== String(row.org_sha256)) {
    throw AppError.conflict('组织表文件摘要与记录不一致（被改动过），已拒绝下载');
  }
  return {
    fullPath, file: String(row.org_file), bytes: Number(row.org_bytes ?? 0),
    risk: fileRiskOf(db, batchId, 'org'),
  };
}

/* ------------------------------------------------------------------ *
 * step4/fix3：历史批次风险（只读，不改任何记录）
 * ------------------------------------------------------------------ */

export type BatchRiskIssue = {
  /** code=错类编码；category=分类错配；usage=用途无证据（3 类旧批） */
  kind: 'code' | 'category' | 'usage';
  rowNo: number | null;
  name: string;
  code: string | null;
  expected: string[];
  reason: string;
  /** 这一行实际能怎么纠正（fix4）：reimport=还没码，重导即可；manual=已有码，转人工 */
  fixPath: FixPath;
};

export type BatchRisk = {
  batchId: number;
  batchNo: string;
  status: string;
  exportFile: string | null;
  orgFile: string | null;
  orgExportedAt: string | null;
  issues: BatchRiskIssue[];
};

export type FileRisk = { level: 'ok' | 'risky'; note: string; issues: number };

/**
 * 扫一批里"已经写进库、但按现在的规则是错的"行。
 *
 * **只读**：不修正、不迁移、不改号。历史错号是已经发生的事实（ERP 那边也确实发过这个号），
 * 系统的责任是"不再往外交错文件"+"让人看得见"，而不是替人重写历史。
 */
function scanBatchRisk(db: Db, batchId: number): BatchRiskIssue[] {
  const rows = db.prepare(`
    SELECT row_no, release_item_id, revision_id, erp_code, erp_category_code, erp_category_name,
           category_problem, snapshot_json
      FROM md_erp_batch_item WHERE batch_id = ? ORDER BY COALESCE(row_no, 9999), id
  `).all(batchId) as Array<Record<string, unknown>>;
  const { byCode } = loadCategoryDict();
  const batchStatus = String((db.prepare('SELECT status FROM md_erp_batch WHERE id = ?').get(batchId) as { status?: string } | undefined)?.status ?? '');
  /** 分类只能在导出前改；已导出/已生成组织表的批次没有改分类入口 */
  const categoryFix: FixPath = batchStatus === 'draft'
    ? { kind: 'reimport', text: '这一批还没导出：在批次里重选同类末级后重试即可' }
    : { kind: 'manual', text: '这一批已经导出，分类不能再改（改分类只允许在导出前）；需另建新批重新领条目' };
  const issues: BatchRiskIssue[] = [];
  for (const row of rows) {
    const snapshot = JSON.parse(String(row.snapshot_json)) as BatchRowSnapshot;
    const rowNo = row.row_no === null || row.row_no === undefined ? null : Number(row.row_no);
    const name = snapshot.erpName ?? snapshot.name;
    const code = (row.erp_code as string | null) ?? null;
    const categoryCode = (row.erp_category_code as string | null) ?? null;

    if (categoryCode) {
      const classCheck = checkLeafClass({
        leafCode: categoryCode,
        financialCategory: snapshot.financialCategory ?? null,
        byCode,
      });
      if (!classCheck.ok) {
        issues.push({
          kind: 'category', rowNo, name, code: categoryCode, expected: [String(snapshot.financialCategory ?? '')],
          reason: classCheck.reason, fixPath: categoryFix,
        });
      }
    }
    if (code) {
       
      const evidence = usageEvidenceOf(db, {
        releaseItemId: Number(row.release_item_id),
        revisionId: Number(row.revision_id),
        snapshotUsage: snapshot.codeUsage ?? null,
      });
      const prefixCheck = checkCodePrefix({
        code,
        financialCategory: snapshot.financialCategory ?? null,
        usage: evidence.usage,
        maturity: evidence.maturity,
      });
      if (!prefixCheck.ok) {
        issues.push({
          kind: prefixCheck.kind === 'undetermined' ? 'usage' : 'code',
          rowNo, name, code, expected: prefixCheck.expected,
          reason: `${prefixCheck.reason}（证据来源：${evidence.detail}）`,
          fixPath: prefixCheck.kind === 'undetermined' ? UNDETERMINED_FIX : fixPathOf(code),
        });
      }
    }
  }
  return issues;
}

/** 单个文件的下载风险标记：给备份下载用一句话说清"这份能不能再交给 ERP" */
export function fileRiskOf(db: Db, batchId: number, kind: 'base' | 'org'): FileRisk {
  const issues = scanBatchRisk(db, batchId);
  if (!issues.length) return { level: 'ok', note: '按当前规则核对通过', issues: 0 };
  const codeIssues = issues.filter((issue) => issue.kind === 'code').length;
  const catIssues = issues.filter((issue) => issue.kind === 'category').length;
  const usageIssues = issues.filter((issue) => issue.kind === 'usage').length;
  return {
    level: 'risky',
    note: kind === 'org'
      ? `这份组织表按历史快照提供：含 ${codeIssues} 行错类编码、${catIssues} 行分类错配、${usageIssues} 行用途待核，不得再导入 ERP`
      : `这份基础表按历史快照提供：含 ${catIssues} 行分类错配、${codeIssues} 行错类编码、${usageIssues} 行用途待核，不要据此重新导入`,
    issues: issues.length,
  };
}

/**
 * 只读风险清单：哪些批次已经带着错类/错号，文件出没出去。
 *
 * 界面用它提示"这几个历史文件只能核对、不能再交 ERP"；也给 T 做独立复核的入口。
 * 不给任何"一键修"——修法是另建新批或走例外换号，都属于要人判断的动作。
 */
export function erpRiskReport(db: Db): {
  generatedAt: string;
  batches: BatchRisk[];
  summary: { batches: number; withOrgFile: number; codeIssues: number; categoryIssues: number };
} {
  ensureErpReceiptSchema(db);
  const batches = db.prepare('SELECT id, batch_no, status, export_file, org_file, org_exported_at FROM md_erp_batch ORDER BY id DESC')
    .all() as Array<Record<string, unknown>>;
  const out: BatchRisk[] = [];
  for (const batch of batches) {
    const issues = scanBatchRisk(db, Number(batch.id));
    if (!issues.length) continue;
    out.push({
      batchId: Number(batch.id),
      batchNo: String(batch.batch_no),
      status: String(batch.status),
      exportFile: (batch.export_file as string | null) ?? null,
      orgFile: (batch.org_file as string | null) ?? null,
      orgExportedAt: (batch.org_exported_at as string | null) ?? null,
      issues,
    });
  }
  return {
    generatedAt: new Date().toISOString(),
    batches: out,
    summary: {
      batches: out.length,
      withOrgFile: out.filter((batch) => batch.orgFile).length,
      codeIssues: out.reduce((sum, batch) => sum + batch.issues.filter((issue) => issue.kind === 'code').length, 0),
      categoryIssues: out.reduce((sum, batch) => sum + batch.issues.filter((issue) => issue.kind === 'category').length, 0),
    },
  };
}


/**
 * 回执预览（发号结果清单）：只算不写。
 *
 * 清单不看行序，按旧编码或名称+规格匹配；**仅凭名称+规格命中**的行标 `needs_confirm`，
 * 必须由办理人逐行确认（提交时带 `confirm`），未确认不写入。
 */
export async function previewBatchReceiptList(
  db: Db, batchId: number, buffer: Buffer, fileName: string,
): Promise<ReceiptResult> {
  ensureErpReceiptSchema(db);
  const batch = db.prepare('SELECT id, batch_no FROM md_erp_batch WHERE id = ?').get(batchId) as { id: number; batch_no: string } | undefined;
  if (!batch) throw AppError.notFound('批次不存在');
  assertFirstPublishBatch(db, batchId);
  const parsed = await parseCodeList(buffer);
  const candidates: ReceiptCandidate[] = parsed.map((row) => ({
    sourceRow: row.sourceRow, excelRow: null,
    code: row.code, name: row.name, spec: row.spec, oldCode: row.oldCode,
  }));
  const analysis = analyzeReceipt(db, batchId, candidates, matchByContentFields);
  return {
    batchId, batchNo: batch.batch_no, file: fileName, sha256: sha256(buffer),
    ...analysis.counts, ...receiptSummary(db, batchId), rows: analysis.rows,
  };
}

/**
 * 回执提交（发号结果清单）：重解析 + 重新归组；`confirm` 是办理人逐行确认的候选
 * （`{ sourceRow, itemId }`），只对"仅名称+规格匹配"的行生效。
 */
export async function commitBatchReceiptList(
  db: Db, actor: Actor, batchId: number, buffer: Buffer, fileName: string,
  confirm: ReceiptConfirm[] = [],
): Promise<ReceiptResult> {
  ensureErpReceiptSchema(db);
  const batch = db.prepare('SELECT id, batch_no FROM md_erp_batch WHERE id = ?').get(batchId) as { id: number; batch_no: string } | undefined;
  if (!batch) throw AppError.notFound('批次不存在');
  assertFirstPublishBatch(db, batchId);
  const parsed = await parseCodeList(buffer);
  const candidates: ReceiptCandidate[] = parsed.map((row) => ({
    sourceRow: row.sourceRow, excelRow: null,
    code: row.code, name: row.name, spec: row.spec, oldCode: row.oldCode,
  }));
  const { counts, rows } = commitReceipt(
    db, actor, batchId, candidates, matchByContentFields,
    { name: fileName, sha256: sha256(buffer), bytes: buffer.length },
    { confirm },
  );
  return {
    batchId, batchNo: batch.batch_no, file: fileName, sha256: sha256(buffer),
    ...counts, ...receiptSummary(db, batchId), rows,
  };
}

/** 旧回执只读差异报告：不改历史，只列"当年声称写入 vs 现在库里" */
export function receiptAudit(db: Db) {
  ensureErpReceiptSchema(db);
  return auditReceipts(db);
}
