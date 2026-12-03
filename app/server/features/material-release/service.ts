import { fileRoleCode, mayReadOriginal } from '../documents/file-policy';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Db } from '../../core/database';
import { tableExists } from '../../core/db/introspect';
import { AppError } from '../../core/errors';
import { monthPrefix, nextNumber } from '../../core/numbers';
import { buildOrgCells } from '../material-md/erp-org-export';
import { resolveCodeUsage } from '../material-md/code-usage';
import { maintainerOf } from '../material-identity/maintainer';
import { assertVersionLimitAvailable, versionLimitOf } from '../material-identity/version-limit';
import { pendingMaturityBrief, pendingMaturityMessage, pendingMaturityOf } from '../material-maturity/service';
import { doneStepOf, downstreamStepOf, maturityInflightStepOf, resubmitStepOf, type NextStep } from './next-step';
import { checkLeafClass } from '../material-md/erp-class-guard';
import { loadCategoryDict } from '../material-md/erp-category';
import { erpDisplayName } from '../../../shared/erp-display-name';
import { bindingPurposeOfUsage } from '../../../shared/erp-purpose';
import { bomRuleIssuesOfRevision, describeBomRuleIssue, type BomRuleIssue } from '../material-workspace/bom-rules';
import { materialDisplayNo } from '../material-workspace/material-display';
import { canReadEntity } from '../workspace/material-visibility';

 

import { bindNative, guardNative, nativeReview } from '../flow-center/model';

export type Actor = { userId: number; username: string; isAdmin?: boolean };

/**
 * 字段可见性（补修2 · 第 5 条）。
 *
 * 判定只有一处：`canReadEntity`（对象授权 ∪ 目录继承），与物料库/联合预览同源。
 * 六项检查、依赖等待、确认回执都拿这一份谓词打码，避免一处打码、另一处把名称编号带出来。
 */
export function viewerVisibility(db: Db, actor: Actor): (materialId: number) => boolean {
  return (materialId: number) => canReadEntity(db, { userId: actor.userId }, 'material', materialId);
}

export type AreaFileSnapshot = {
  id: number; name: string; area: 'rd' | 'purchase'; folderId: number | null;
  bytes: number; sha256: string; uploadedAt: string; uploader: string;
  /**
   * 物理存储键（服务端字段）。
   * 用途：退回补件/替换后，历史快照仍能证明"当时那份内容是哪个文件"，
   * 并据此阻止把还在历史里的文件回收掉。**不回传界面**（itemView 会剥掉）。
   */
  storedName?: string;
};

export type BomLineSnapshot = {
  id: number; position: string | null; qty: number; unit: string; childRevisionId: number;
};

export type FreezeSnapshot = {
  format: 'rel-freeze/v1';
  materialId: number;
  plmNo: string | null;
  revisionId: number;
  revisionLabel: string | null;
  base: Record<string, unknown>;
  rdFiles: AreaFileSnapshot[];
  purchaseFiles: AreaFileSnapshot[];
  /**
   * 当次提交时**无效**的采购件（空文件/存储缺失）。
   * 保留它们的原因：提交历史要能说明"当时有几份、哪几份不能用"，
   * 既不能把无效件当成审阅依据，也不能让它静默消失。旧快照没有这个字段，按空数组处理。
   */
  purchaseIssues?: FileIssue[];
  bom: BomLineSnapshot[];
  capturedAt: string;
  capturedBy: string;
};

export type MaterialCandidate = {
  materialId: number;
  plmNo: string | null;
  name: string;
  spec: string | null;
  revisionId: number | null;
  revisionLabel: string | null;
  status: string;
  isOwner: boolean;
  rdFiles: number;
  purchaseFiles: number;
  bomLines: number;
  ready: boolean;
  /** submit=新申请；resubmit=接回原申请的那一条（被退回后） */
  mode: 'submit' | 'resubmit' | 'blocked';
  /** 被退回时：接回哪一张申请 */
  resumeRequestNo: string | null;
   
  purchaseIssues: FileIssue[];
  /** 有效采购件数：门槛只看它（≥1 即可提交） */
  validPurchaseFiles: number;
  /** 提交后实际会接单的人；无人合格时为空 */
  nextApprover: string | null;
  missing: string[];
  activeRequestNo: string | null;
  hint: string | null;
  /**
   * 升版实际改变 ERP 输出的字段（step3）。非升版或没有变化时为空。
   * 有值 = 提交后不会直接进 NPI 升版发布队列，而是转物料管理员核原码。
   */
  erpDiffs: Array<{ field: string; label: string; from: string | null; to: string | null }>;
   
  nextStep: NextStep | null;
  /**
   * 草稿 BOM 里不可用、且**尚未处理**的行（D5/D6）。
   * 有值时不允许提交：不自动替换，必须换版/换料或删除该行。
   */
  bomIssues: BomRuleIssue[];
};

/** 一份采购件为什么不能作为送审依据 */
export type FileIssue = { id: number; name: string; reason: string };

/** 附件存放位置（与下载同源：先 uploadDir，再兼容旧共享目录） */
export type StorageDirs = { uploadDir: string; legacyUploadDir?: string | null };

export type RevisionRow = {
  id: number; material_id: number; status: string; created_by: string;
  revision_label: string | null; name_key: string; spec_key: string;
  spec: string | null; unit: string; supply: string; financial_category: number | null;
  abc: string | null; price_text: string | null; drawing_no: string | null; drawing_ver: string | null;
  brand: string | null; legacy_code: string | null; remark: string | null; maturity: string | null;
  engineering_type_id: string; category_path_text: string | null;
  /** 非空表示这份草稿来自"升版"（普通升版不新增 ERP 号，不能走首发链路） */
  source_revision_id: number | null;
  frozen_digest: string | null;
};

export type MaterialRow = {
  id: number; plm_no: string | null; mat_name: string; mat_spec: string | null;
  status: string; current_version: string | null; engineering_type_id: string | null;
  financial_category: number | null; deleted_at: string | null;
};

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** 条目流程：有 source_revision_id 就是升版，否则首发。联合申请里逐条判定，不看申请头。 */
export function flowKindOfRevision(revision: { source_revision_id?: number | null }): 'first' | 'revision' {
  return revision.source_revision_id === null || revision.source_revision_id === undefined ? 'first' : 'revision';
}

/** 条目自己的流程类型（老数据没有该列时退回申请头） */
export function itemFlowKindOf(
  db: Db, item: { flow_kind?: string | null; request_id?: number | null }, requestFallback?: string | null,
): 'first' | 'revision' {
  const own = item.flow_kind === 'revision' ? 'revision' : item.flow_kind === 'first' ? 'first' : null;
  if (own) return own;
  if (requestFallback === 'revision') return 'revision';
  if (item.request_id) {
    const row = db.prepare('SELECT flow_kind FROM md_release_request WHERE id = ?').get(Number(item.request_id)) as
      { flow_kind: string } | undefined;
    return row?.flow_kind === 'revision' ? 'revision' : 'first';
  }
  return 'first';
}

/**
 * 首发表单里的“已导入原码”提示只看唯一 active legacy 身份，不从名称或编码前缀猜。
 * 多个身份属于权属/用途不清，返回 null；真正登记时队列会明确写出为何待核。
 */
function legacyOriginalCodeOf(db: Db, materialId: number): string | null {
  const rows = db.prepare(`
    SELECT erp_code FROM md_erp_identity
     WHERE material_id = ? AND source = 'legacy' AND status = 'active'
     ORDER BY id
  `).all(materialId) as Array<{ erp_code: string }>;
  if (rows.length !== 1) return null;
  const code = String(rows[0]!.erp_code ?? '').trim();
  return code || null;
}

export function draftOf(db: Db, materialId: number): RevisionRow | null {
  const row = db.prepare(`
    SELECT r.* FROM md_material_pointer p
      JOIN md_material_revision r ON r.id = p.current_draft_revision_id
     WHERE p.material_id = ?
  `).get(materialId) as RevisionRow | undefined;
  return row ?? null;
}

export function materialOf(db: Db, materialId: number): MaterialRow | null {
  const row = db.prepare('SELECT * FROM md_material WHERE id = ?').get(materialId) as MaterialRow | undefined;
  return row ?? null;
}

function areaFiles(db: Db, revisionId: number, area: 'rd' | 'purchase'): AreaFileSnapshot[] {
  const rows = db.prepare(`
    SELECT id, name, area, folder_id, stored_name, file_size, sha256, uploaded_at, uploader_name
      FROM md_revision_area_file WHERE revision_id = ? AND area = ? ORDER BY id
  `).all(revisionId, area) as Array<{
    id: number; name: string; area: 'rd' | 'purchase'; folder_id: number | null;
    stored_name: string; file_size: number; sha256: string; uploaded_at: string; uploader_name: string;
  }>;
  return rows.map((row) => ({
    id: Number(row.id), name: String(row.name), area: row.area,
    folderId: row.folder_id === null ? null : Number(row.folder_id),
    bytes: Number(row.file_size), sha256: String(row.sha256),
    uploadedAt: String(row.uploaded_at), uploader: String(row.uploader_name),
    storedName: String(row.stored_name),
  }));
}

function bomLines(db: Db, revisionId: number): BomLineSnapshot[] {
  const rows = db.prepare(`
    SELECT id, position, qty, unit, child_revision_id
      FROM md_revision_bom_line WHERE parent_revision_id = ? ORDER BY id
  `).all(revisionId) as Array<{ id: number; position: string | null; qty: number; unit: string; child_revision_id: number }>;
  return rows.map((row) => ({
    id: Number(row.id), position: row.position ?? null, qty: Number(row.qty),
    unit: String(row.unit), childRevisionId: Number(row.child_revision_id),
  }));
}

export function buildSnapshot(
  db: Db, actor: Actor, material: MaterialRow, revision: RevisionRow, at: string,
  purchaseIssues: FileIssue[] = [],
): FreezeSnapshot {
  return {
    format: 'rel-freeze/v1',
    materialId: Number(material.id),
    plmNo: material.plm_no ?? null,
    revisionId: Number(revision.id),
    revisionLabel: revision.revision_label ?? null,
    base: {
      name: material.mat_name,
      spec: revision.spec ?? material.mat_spec ?? null,
      nameKey: revision.name_key,
      specKey: revision.spec_key,
      unit: revision.unit,
      supply: revision.supply,
      financialCategory: revision.financial_category,
      engineeringTypeId: revision.engineering_type_id,
      categoryPath: revision.category_path_text,
      abc: revision.abc,
      priceText: revision.price_text,
      drawingNo: revision.drawing_no,
      drawingVer: revision.drawing_ver,
      brand: revision.brand,
      legacyCode: revision.legacy_code,
      remark: revision.remark,
      maturity: revision.maturity,
    },
    rdFiles: areaFiles(db, Number(revision.id), 'rd'),
    purchaseFiles: areaFiles(db, Number(revision.id), 'purchase'),
    ...(purchaseIssues.length > 0 ? { purchaseIssues } : {}),
    bom: bomLines(db, Number(revision.id)),
    capturedAt: at,
    capturedBy: actor.username,
  };
}

/** 基础信息摘要（冻结后不可变的那一层） */
export function contentDigestOf(snapshot: FreezeSnapshot): string {
  return sha256(JSON.stringify({ format: 'rel-content/v1', base: snapshot.base }));
}

/** 全量摘要：基础信息 + 研发/采购资料 + BOM */
export function frozenDigestOf(snapshot: FreezeSnapshot): string {
  return sha256(JSON.stringify({
    format: snapshot.format,
    materialId: snapshot.materialId,
    revisionId: snapshot.revisionId,
    revisionLabel: snapshot.revisionLabel,
    base: snapshot.base,
    rdFiles: snapshot.rdFiles.map((file) => [file.id, file.name, file.bytes, file.sha256]),
    purchaseFiles: snapshot.purchaseFiles.map((file) => [file.id, file.name, file.bytes, file.sha256]),
    bom: snapshot.bom.map((line) => [line.id, line.position, line.qty, line.unit, line.childRevisionId]),
  }));
}

 
function purchaseIssuesOf(db: Db, storage: StorageDirs, revisionId: number): FileIssue[] {
  const rows = db.prepare(`
    SELECT id, name, stored_name, file_size FROM md_revision_area_file
     WHERE revision_id = ? AND area = 'purchase' ORDER BY id
  `).all(revisionId) as Array<{ id: number; name: string; stored_name: string | null; file_size: number }>;
  const issues: FileIssue[] = [];
  for (const row of rows) {
    const name = String(row.name);
    const id = Number(row.id);
    if (Number(row.file_size) <= 0) {
      issues.push({ id, name, reason: '是空文件（0 字节），不能作为送审依据' });
      continue;
    }
    const stored = row.stored_name ? String(row.stored_name) : '';
    if (!stored) {
      issues.push({ id, name, reason: '缺少存储文件名，下载会失败' });
      continue;
    }
    const candidates = [path.join(storage.uploadDir, stored)];
    if (storage.legacyUploadDir) candidates.push(path.join(storage.legacyUploadDir, stored));
    const found = candidates.find((candidate) => existsSync(candidate));
    if (!found) {
      issues.push({ id, name, reason: '存储中找不到文件内容，下载会 404' });
      continue;
    }
    let bytes = 0;
    try { bytes = statSync(found).size; } catch { bytes = 0; }
    if (bytes <= 0) issues.push({ id, name, reason: '存储里的文件是 0 字节，下载不到内容' });
  }
  return issues;
}

type ApproverRow = {
  id: number; displayName: string; isAdmin: number; status: string;
  mustChange: number; canApprove: number; canView: number;
};

/** 一次读出所有账号的审批/查看能力：判定放在 JS 里，SQL 只负责聚合权限码 */
function approverRows(db: Db): ApproverRow[] {
  return db.prepare(`
    SELECT u.id AS id, u.displayName AS displayName, u.isAdmin AS isAdmin, u.status AS status,
           COALESCE(u.mustChangePassword, 0) AS mustChange,
           MAX(CASE WHEN p.code IN ('material.approve', 'material.release.review') THEN 1 ELSE 0 END) AS canApprove,
           MAX(CASE WHEN p.code = 'material.view' THEN 1 ELSE 0 END) AS canView
      FROM users u
      LEFT JOIN role_permissions rp ON rp.roleId = u.roleId
      LEFT JOIN permissions p ON p.id = rp.permissionId
     GROUP BY u.id
     ORDER BY u.id
  `).all() as ApproverRow[];
}

/**
 * 能不能真的接单。
 *
 * G1 的教训：只有 `material.approve` 的非管理员**读不了待办**（待办与详情走 `material.view`），
 * 派给他等于把单子挂死。所以"合格"必须是：启用 + 已改密 + 非申请人 +
 * （管理员，或同时持有审批权与查看权）。
 */
function qualifies(row: ApproverRow): boolean {
  const isAdmin = Number(row.isAdmin) === 1;
  return String(row.status) === '启用'
    && Number(row.mustChange) === 0
    && (isAdmin || (Number(row.canApprove) === 1 && Number(row.canView) === 1));
}

/**
 * 当前节点办理人：优先**专门的首审角色**（非管理员），内置管理员只作兜底。
 * 不按 id 抢占：专用审批账号 id 往往大于内置账号，但它是真正日常处理的人。
 */
export function resolveApprover(db: Db, applicantId: number): { id: number; name: string; group: string } | null {
  const rows = approverRows(db)
    .filter((row) => Number(row.id) !== applicantId && qualifies(row))
    .sort((a, b) => Number(a.isAdmin) - Number(b.isAdmin) || Number(a.id) - Number(b.id));
  const row = rows[0];
  return row ? { id: Number(row.id), name: String(row.displayName), group: 'material.approve' } : null;
}

/** 重提时复核原办理人是否仍然合格（停用/撤权/改密状态都可能变化） */
export function isQualifiedApprover(db: Db, userId: number, applicantId: number): boolean {
  if (Number(userId) === Number(applicantId)) return false;
  const row = approverRows(db).find((item) => Number(item.id) === Number(userId));
  return Boolean(row && qualifies(row));
}

/** 无人合格时说清"卡在哪一类人身上"，而不是只回一句没有审批人 */
export function approverShortfallOf(db: Db, applicantId: number): string | null {
  if (resolveApprover(db, applicantId)) return null;
  const others = approverRows(db).filter((row) => Number(row.id) !== applicantId);
  const noView = others.filter((row) => Number(row.canApprove) === 1 && Number(row.canView) === 0).map((row) => String(row.displayName));
  const pending = others.filter((row) => Number(row.canApprove) === 1 && Number(row.mustChange) === 1).map((row) => String(row.displayName));
  const disabled = others.filter((row) => Number(row.canApprove) === 1 && String(row.status) !== '启用').map((row) => String(row.displayName));
  const parts: string[] = [];
  if (noView.length) parts.push(`有审批权但缺「查看物料」权限：${noView.slice(0, 3).join('、')}`);
  if (pending.length) parts.push(`还没完成首次改密：${pending.slice(0, 3).join('、')}`);
  if (disabled.length) parts.push(`审批账号已停用：${disabled.slice(0, 3).join('、')}`);
  return parts.length
    ? `${parts.join('；')}。请先补齐权限，草稿保持原样`
    : '除申请人外没有其他持有「审批物料流程」权限的账号；请先给他人授权，草稿保持原样';
}

function precheckOf(
  db: Db, actor: Actor, storage: StorageDirs, materialId: number,
  options?: { allowedDraftRevisionIds?: ReadonlySet<number> },
): MaterialCandidate {
  const material = materialOf(db, materialId);
  if (!material || material.deleted_at) throw AppError.notFound(`物料 ${materialId} 不存在或已删除`);
  const revision = draftOf(db, materialId);
  if (!revision) {
    return {
      materialId, plmNo: material.plm_no ?? null, name: material.mat_name, spec: material.mat_spec ?? null,
      revisionId: null, revisionLabel: null, status: material.status, isOwner: false,
      rdFiles: 0, purchaseFiles: 0, bomLines: 0, ready: false, mode: 'blocked', resumeRequestNo: null,
      purchaseIssues: [], validPurchaseFiles: 0, nextApprover: null,
      missing: ['当前没有可提交的草稿版本'], activeRequestNo: null, hint: null, erpDiffs: [], nextStep: null,
      bomIssues: [],
    };
  }
  const rd = areaFiles(db, Number(revision.id), 'rd');
  const purchase = areaFiles(db, Number(revision.id), 'purchase');
  const purchaseIssues = purchaseIssuesOf(db, storage, Number(revision.id));
  const bom = bomLines(db, Number(revision.id));
  /**
   * 被退回的那一条：本次从任一发布入口打开时，应当**接回原申请**重提，
   * 而不是另开一张新单 —— 否则退回意见与历史会断在原单上。
   */
  const returned = db.prepare(`
    SELECT r.request_no, r.id AS request_id, r.flow_kind, i.id AS item_id, i.submit_count FROM md_release_request_item i
      JOIN md_release_request r ON r.id = i.request_id
     WHERE i.revision_id = ? AND i.status = 'returned'
     ORDER BY i.id DESC LIMIT 1
  `).get(revision.id) as { request_no: string; request_id: number; flow_kind: string; item_id: number; submit_count: number } | undefined;
  /**
   * 联合申请里的退回条目：六项检查要把它当时的**草稿子件集合**视为本批的一部分，
   * 否则"子件仍是草稿"会把父件重提误拦成 BOM 未通过。
   * 集合取自已保存的依赖（确切版本）；退回后新增的草稿子件不在集合里，仍会被六项检查拦下。
   */
  const jointAllowed = returned?.flow_kind === 'joint' ? jointAllowedDraftsOf(db, Number(returned.item_id)) : null;
  /**
   * D5/D6：草稿里仍指向不可用子件的行必须在提交前处理。
   *
   * 判定只读（不自动替换）；这里与「物料文件夹」BOM 区共用同一份原因文案，
   * 避免界面提示与服务端放行口径不一致。
   */
  const bomIssues = bomRuleIssuesOfRevision(db, materialId, Number(revision.id), {
    allowedDraftRevisionIds: options?.allowedDraftRevisionIds ?? jointAllowed ?? undefined,
    canSeeMaterial: viewerVisibility(db, actor),
  });
  const isOwner = maintainerOf(db, materialId) === actor.username;
  const active = db.prepare(`
    SELECT r.request_no, i.status FROM md_release_request_item i
      JOIN md_release_request r ON r.id = i.request_id
     WHERE i.revision_id = ? AND i.status IN ('submitted','resubmitted')
  `).get(revision.id) as { request_no: string; status: string } | undefined;

   
  const validPurchase = purchase.length - purchaseIssues.length;
  const missing: string[] = [];
   
  const erpDiffs = revision.source_revision_id !== null && revision.source_revision_id !== undefined
    ? erpDifferencesOf(db, revision)
    : [];
   
  const sourceFact = revision.source_revision_id !== null && revision.source_revision_id !== undefined
    ? db.prepare('SELECT erp_code FROM md_release_publish WHERE material_id=? AND revision_id=? ORDER BY id DESC LIMIT 1')
      .get(materialId, Number(revision.source_revision_id)) as { erp_code: string | null } | undefined
    : undefined;
   
  const pendingMaturity = pendingMaturityOf(db, materialId);
  const nextStep = pendingMaturity
    ? maturityInflightStepOf(pendingMaturity)
    : downstreamStepOf(db, materialId, {
      flowKind: revision.source_revision_id === null || revision.source_revision_id === undefined ? 'first' : 'revision',
      hasErpDiff: erpDiffs.length > 0,
      erpCode: sourceFact?.erp_code ?? null,
      legacyOriginalCode: revision.source_revision_id === null || revision.source_revision_id === undefined
        ? legacyOriginalCodeOf(db, materialId) : null,
    });
   
  const limit = versionLimitOf(db, materialId);
  if (limit.reached) missing.push(limit.message ?? '该物料已达版本上限 A990');
   
  if (pendingMaturity) missing.push(pendingMaturityBrief(pendingMaturity));
  /**
   * BOM 未处理行：逐行写明“第几行、哪颗、为什么”，并给出三条可执行出路。
   * 放在采购/维护人之前：资料补齐后仍会因为这一条被拦，避免用户反复试。
   */
  if (bomIssues.length > 0) {
    const shown = bomIssues.slice(0, 3).map(describeBomRuleIssue);
    const more = bomIssues.length > 3 ? `；另有 ${bomIssues.length - 3} 项同样未通过` : '';
    missing.push(`BOM：六项检查未通过 ${bomIssues.length} 项，提交前必须处理——${shown.join('；')}${more}`);
  }
  if (purchase.length === 0) missing.push('采购资料：一份文件都没有');
  else if (validPurchase === 0) {
    missing.push(`采购资料：没有一份有效文件（${purchaseIssues.map((issue) => `${issue.name}${issue.reason}`).join('；')}）`);
  }
  if (!isOwner) missing.push(`当前维护人是 ${maintainerOf(db, materialId)}，只有维护人可以发起；移交需由有交接权的人办理`);
  if (revision.status !== 'draft') {
    missing.push(revision.status === 'frozen' && active
      ? `正在 ${active.request_no} 审核中（已冻结），重复提交不会新建申请`
      : revision.status === 'frozen'
        ? '版本已冻结但不在审核中：需先退回成草稿才能再提交'
        : `版本状态是 ${revision.status}，不能再作为草稿提交`);
  }
  if (active && revision.status === 'draft') missing.push(`已在 ${active.request_no} 的审核中`);

  // 合格首审人：没有就当场说明，别等用户点提交才报
  const approver = resolveApprover(db, actor.userId);
  if (missing.length === 0 && !approver) {
    missing.push(`没有可接单的首审人：${approverShortfallOf(db, actor.userId)}`);
  }

  const mode: MaterialCandidate['mode'] = missing.length === 0
    ? (returned ? 'resubmit' : 'submit')
    : 'blocked';

  /**
   * 提示优先级（A 裁决）：能提交时说清"谁首审 / 混合件怎么处理"；
   * 不能提交时只说最该先解决的那一条，不把四条原因堆在一起。
   */
  const hint = (() => {
    // 已达上限时只讲这一条：别的资料/审批问题都解决也提交不了
    if (limit.reached) return limit.message;
     
    if (pendingMaturity) return pendingMaturityMessage(pendingMaturity);
    // D5/D6：BOM 有不可用行时，换版/换料/删行是唯一出路；不自动替换，也不能“先提交再补”
    if (bomIssues.length > 0) {
      const first = bomIssues[0];
      return `BOM 六项检查有 ${bomIssues.length} 项未通过（${describeBomRuleIssue(first)}${bomIssues.length > 1 ? ' 等' : ''}）：`
        + '请到物料文件夹的 BOM 区按行提示处理（数量/单位/换版/换料/删除）后再提交';
    }
    if (mode === 'resubmit') {
      return `接回原申请 ${returned!.request_no} 重新提交（第 ${Number(returned!.submit_count) + 1} 次），退回意见会保留`
        + (approver ? `；首审人 ${approver.name}` : '')
        + (purchaseIssues.length > 0 ? `；另有 ${purchaseIssues.length} 份无效采购件随记录保留，不作为审阅依据` : '');
    }
    if (mode === 'submit') {
      const parts: string[] = [];
      if (approver) parts.push(`提交后由 ${approver.name} 首审`);
      if (erpDiffs.length > 0) {
        parts.push(`这次升版改变了 ERP 输出（${erpDiffs.map((d) => d.label).join('、')}）：审过后由物料管理员核原码，核对成功才发布 A 号，仍沿用原码`);
      } else if (revision.source_revision_id !== null && revision.source_revision_id !== undefined) {
        parts.push('仅内部资料变化：审过后由 NPI 直接发布下一个 A 号，沿用原码');
      }
      if (purchaseIssues.length > 0) {
        parts.push(`采购有 ${validPurchase} 份有效、${purchaseIssues.length} 份无效：无效件随记录保留，但不作为审阅依据`);
      }
      return parts.length ? parts.join('；') : null;
    }
    if (active) return `已在 ${active.request_no} 审核中，重复点击不会新建申请`;
    if (purchase.length === 0) return '先到物料文件夹的「采购资料」区上传至少一份文件，再提交';
    if (validPurchase === 0) return '采购资料没有一份有效文件：换成非空、可下载的文件再提交';
    if (!approver) return '没有可接单的首审人：草稿保持原样，不会先冻结再找人';
    if (revision.status !== 'draft') return '该版本已冻结，资料只读；被审批人退回后才能修改';
    if (!isOwner) return '只有草稿负责人本人可以发起发布';
    return null;
  })();

  return {
    materialId, plmNo: material.plm_no ?? null, name: material.mat_name, spec: material.mat_spec ?? null,
    revisionId: Number(revision.id), revisionLabel: revision.revision_label ?? null, status: revision.status,
    isOwner, rdFiles: rd.length, purchaseFiles: purchase.length, bomLines: bom.length,
    ready: mode !== 'blocked', mode, resumeRequestNo: returned?.request_no ?? null,
    purchaseIssues, validPurchaseFiles: validPurchase, nextApprover: approver?.name ?? null,
    missing, activeRequestNo: active?.request_no ?? null, hint, erpDiffs, nextStep, bomIssues,
  };
}

 
export function listCandidates(db: Db, actor: Actor, storage: StorageDirs): MaterialCandidate[] {
  /**
   * 维护人表由身份模块幂等创建；升级到一半的旧库可能还没有它。
   * 没有表时按"维护人=创建人"的回落口径查询，行为和旧版一致，而不是直接报错。
   */
  const rows = (tableExists(db, 'md_material_maintainer')
    ? db.prepare(`
        SELECT m.id FROM md_material m
          JOIN md_material_pointer p ON p.material_id = m.id
          JOIN md_material_revision r ON r.id = p.current_draft_revision_id
          LEFT JOIN md_material_maintainer mt ON mt.material_id = m.id
         WHERE m.deleted_at IS NULL AND r.status = 'draft'
           AND (mt.username = ? OR (mt.username IS NULL AND r.created_by = ?))
         ORDER BY m.id DESC
      `).all(actor.username, actor.username)
    : db.prepare(`
        SELECT m.id FROM md_material m
          JOIN md_material_pointer p ON p.material_id = m.id
          JOIN md_material_revision r ON r.id = p.current_draft_revision_id
         WHERE m.deleted_at IS NULL AND r.status = 'draft' AND r.created_by = ?
         ORDER BY m.id DESC
      `).all(actor.username)) as Array<{ id: number }>;
  return rows.map((row) => precheckOf(db, actor, storage, Number(row.id)));
}

export function precheck(db: Db, actor: Actor, materialIds: number[], storage: StorageDirs): MaterialCandidate[] {
  return materialIds.map((id) => precheckOf(db, actor, storage, id));
}

/** 联合申请专用：允许把“已选入同一次申请的草稿子件”视为暂可用（仅用于父件六项检查）。 */
export function precheckMaterial(
  db: Db, actor: Actor, storage: StorageDirs, materialId: number,
  options?: { allowedDraftRevisionIds?: ReadonlySet<number> },
): MaterialCandidate {
  return precheckOf(db, actor, storage, materialId, options);
}

 
export function parsePlmCodes(raw: string): { codes: string[]; invalid: string[]; entries: Array<{ code: string; hint: string | null; raw: string }> } {
  const tokens = String(raw ?? '').split(/[,，、;；\s]+/).map((value) => value.trim()).filter(Boolean);
  const entries: Array<{ code: string; hint: string | null; raw: string }> = [];
  const codes: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const [headRaw, ...rest] = token.split('/');
    const head = headRaw!.trim().toUpperCase();
    if (!/^[A-Z]{1,3}\d{3,}$/.test(head)) { if (!invalid.includes(head)) invalid.push(head); continue; }
    /** 斜杠后是用户显式写的版号：保留，交给 candidatesByCodes 判断并回话，**不在这里静默丢弃** */
    const hint = rest.length ? rest.join('/').trim().toUpperCase() : null;
    if (seen.has(head + '|' + (hint ?? ''))) continue;
    seen.add(head + '|' + (hint ?? ''));
    entries.push({ code: head, hint: hint && hint.length ? hint : null, raw: token });
    if (!codes.includes(head)) codes.push(head);
  }
  return { codes, invalid, entries };
}

 
export function candidatesByCodes(
  db: Db, actor: Actor, storage: StorageDirs, raw: string,
): {
  items: MaterialCandidate[];
  unresolved: string[];
  invalid: string[];
  versionHints: Array<{ input: string; code: string; hint: string; found: boolean; revisionLabel: string | null; status: string | null; message: string }>;
} {
  const { codes, invalid, entries } = parsePlmCodes(raw);
  const items: MaterialCandidate[] = [];
  const unresolved: string[] = [];
  const versionHints: Array<{ input: string; code: string; hint: string; found: boolean; revisionLabel: string | null; status: string | null; message: string }> = [];
  const hintedCodes = new Set<string>();

  for (const entry of entries) {
    if (!entry.hint) continue;
    hintedCodes.add(entry.code);
    const material = db.prepare('SELECT id FROM md_material WHERE plm_no = ? AND deleted_at IS NULL').get(entry.code) as { id: number } | undefined;
    if (!material) {
      versionHints.push({
        input: entry.raw, code: entry.code, hint: entry.hint, found: false, revisionLabel: null, status: null,
        message: `查无此号：${entry.code}。编号或版号都无从核对，请先到物料库按名称或编号确认。`,
      });
      continue;
    }
    const rows = db.prepare(`
      SELECT revision_label, status FROM md_material_revision
       WHERE material_id = ? AND status IN ('draft','frozen','published')
       ORDER BY revision_seq DESC
    `).all(Number(material.id)) as Array<{ revision_label: string | null; status: string }>;
    const hit = rows.find((row) => String(row.revision_label ?? '').toUpperCase() === entry.hint);
    const labels = rows.filter((row) => row.revision_label).map((row) => String(row.revision_label)).join('、') || '无已发布版本';
    if (!hit) {
      versionHints.push({
        input: entry.raw, code: entry.code, hint: entry.hint, found: false, revisionLabel: null, status: null,
        message: `${entry.code} 没有 ${entry.hint} 这个版本（现有已发布：${labels}）。发布只认**永久号**：只填 ${entry.code} 可定位它的当前草稿；要给已发布版改东西，请在该物料上「升版」。`,
      });
      continue;
    }
    if (hit.status === 'published') {
      versionHints.push({
        input: entry.raw, code: entry.code, hint: entry.hint, found: true, revisionLabel: hit.revision_label, status: hit.status,
        message: `${entry.code}/${entry.hint} 是**已发布版本**，不能作为草稿提交。要改这一版请用「升版」起草下一版；要提交当前草稿，只填 ${entry.code}（草稿没有 A 号）。`,
      });
    } else if (hit.status === 'frozen') {
      versionHints.push({
        input: entry.raw, code: entry.code, hint: entry.hint, found: true, revisionLabel: hit.revision_label, status: hit.status,
        message: `${entry.code}/${entry.hint} 正在审核中（冻结），不能重复提交；进度在「发布与待办 → 我的提交」查看。`,
      });
    } else {
      versionHints.push({
        input: entry.raw, code: entry.code, hint: entry.hint, found: true, revisionLabel: hit.revision_label, status: hit.status,
        message: `${entry.code} 的当前版本是草稿，没有 A 号；请只填 ${entry.code}，不要带 "/${entry.hint}"。`,
      });
    }
  }

  for (const code of codes) {
    if (hintedCodes.has(code)) continue; // 带版号的编号已由上面回话，不再静默勾选
    const row = db.prepare('SELECT id FROM md_material WHERE plm_no = ? AND deleted_at IS NULL').get(code) as { id: number } | undefined;
    if (!row) { unresolved.push(code); continue; }
    items.push(precheckOf(db, actor, storage, Number(row.id)));
  }
  return { items, unresolved, invalid, versionHints };
}

type SubmitItemResult = {
  itemId: number;
  materialId: number;
  revisionId: number;
  status: string;
  digest: string;
  requestNo: string | null;
  /** submit=新建条目；resubmit=接回原条目；duplicate=本来就在审 */
  action: 'submit' | 'resubmit' | 'duplicate';
  /** 首审人（当前节点） */
  approverName: string | null;
  /** 审批通过后的下游步骤（本颗） */
  nextStep: NextStep | null;
};

type SubmitResult = {
  duplicate: boolean;
  /** 整批落在同一张申请上时给出；跨多张申请（重复点击的极端情况）时为 null，逐条看 items.requestNo */
  requestId: number | null;
  requestNo: string | null;
  items: SubmitItemResult[];
};

function activeItemOf(db: Db, revisionId: number) {
  return db.prepare(`
    SELECT i.*, r.request_no FROM md_release_request_item i
      JOIN md_release_request r ON r.id = i.request_id
     WHERE i.revision_id = ? AND i.status IN ('submitted','resubmitted')
  `).get(revisionId) as (Record<string, unknown> & { request_no: string }) | undefined;
}

function returnedItemOf(db: Db, revisionId: number) {
  return db.prepare(`
    SELECT i.*, r.request_no FROM md_release_request_item i
      JOIN md_release_request r ON r.id = i.request_id
     WHERE i.revision_id = ? AND i.status = 'returned'
     ORDER BY i.id DESC LIMIT 1
  `).get(revisionId) as (Record<string, unknown> & {
    request_no: string; id: number; request_id: number; material_id: number; revision_id: number;
  }) | undefined;
}

/** 写一次独立快照：重提不覆盖上一次的依据 */
export function recordSubmission(
  db: Db, itemId: number, seq: number, actor: Actor, snapshot: FreezeSnapshot, digest: string, at: string,
): void {
  db.prepare(`
    INSERT INTO md_release_submission
      (item_id, seq, snapshot_json, digest, rd_files, purchase_files, bom_lines, submitted_by, submitted_by_name, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(itemId, seq, JSON.stringify(snapshot), digest, snapshot.rdFiles.length, snapshot.purchaseFiles.length, snapshot.bom.length, actor.userId, actor.username, at);
  const item = db.prepare('SELECT flow_kind FROM md_release_request_item WHERE id=?').get(itemId) as {flow_kind: string};
  const kind = item.flow_kind === 'revision' ? 'revision-release' : 'first-release';
  bindNative(db,kind,itemId,actor,[snapshot.plmNo, snapshot.base.name, snapshot.revisionLabel].filter(Boolean).join(' '),'',seq>1);
}

/** 冻结一个版本；状态不是草稿就整批失败（并发下也不留半截） */
export function freezeRevision(db: Db, material: MaterialRow, revision: RevisionRow, snapshot: FreezeSnapshot, at: string): string {
  const contentDigest = contentDigestOf(snapshot);
  const digest = frozenDigestOf(snapshot);
  const frozen = db.prepare(`
    UPDATE md_material_revision
       SET status = 'frozen', content_digest = ?, frozen_digest = ?, updated_at = ?
     WHERE id = ? AND status = 'draft'
  `).run(contentDigest, digest, at, revision.id);
  if (Number(frozen.changes) !== 1) {
    throw AppError.conflict(`${material.mat_name} 的版本状态刚刚变化，请刷新后重试`);
  }
  return digest;
}

/**
 * 一次提交多颗草稿：**整批要么全部成立，要么一行不写**。
 *
 * 本段新增两种"不是新建单"的情形，必须在这里统一处理，否则从任一入口打开都会另开一张单：
 * 1. **被退回后重提**：该版本已有 `returned` 条目 → 接回原申请重提，不新建申请；
 * 2. **重复点击**：全部条目仍在审 → 返回既有申请；若它们分属不同申请，
 *    逐条返回各自的申请号，**不谎报同一个申请号**。
 */
 
const ERP_FIELD_LABELS: Array<[keyof RevisionRow, string]> = [
  ['spec', '规格'], ['supply', '供应属性'], ['drawing_no', '图号'], ['drawing_ver', '图号版本'],
  ['brand', '品牌'], ['legacy_code', '旧编码'],
];

function erpDifferencesOf(db: Db, revision: RevisionRow): Array<{ field: string; label: string; from: string | null; to: string | null }> {
  if (revision.source_revision_id === null || revision.source_revision_id === undefined) return [];
  const source = db.prepare('SELECT * FROM md_material_revision WHERE id = ?')
    .get(Number(revision.source_revision_id)) as RevisionRow | undefined;
  if (!source) return [];
  const out: Array<{ field: string; label: string; from: string | null; to: string | null }> = [];
  for (const [field, label] of ERP_FIELD_LABELS) {
    const before = source[field] === null || source[field] === undefined ? null : String(source[field]);
    const after = revision[field] === null || revision[field] === undefined ? null : String(revision[field]);
    if (before !== after) out.push({ field: String(field), label, from: before, to: after });
  }
  return out;
}

export function submit(db: Db, actor: Actor, materialIds: number[], storage: StorageDirs, note?: string | null): SubmitResult {
  const ids = [...new Set(materialIds.map(Number))];
  if (!ids.length) throw AppError.badRequest('请选择要提交的物料');
  if (ids.length > 50) throw AppError.badRequest('一次最多提交 50 颗物料');

  const actives = ids.map((id) => {
    const revision = draftOf(db, id);
    return revision ? activeItemOf(db, Number(revision.id)) : undefined;
  });

  // 情形 2：全部在途 → 不新建。同一张单就给单号，跨单就逐条给
  if (actives.every((item) => Boolean(item))) {
    const requestNos = [...new Set(actives.map((item) => String(item!.request_no)))];
    const single = requestNos.length === 1;
    return {
      duplicate: true,
      requestId: single ? Number(actives[0]!.request_id) : null,
      requestNo: single ? requestNos[0] : null,
      items: ids.map((id, index) => {
        const item = actives[index]!;
        return {
          itemId: Number(item.id), materialId: id, revisionId: Number(item.revision_id),
          status: String(item.status), digest: String(item.frozen_digest),
          requestNo: String(item.request_no), action: 'duplicate' as const,
          approverName: (item.approver_name as string | null) ?? null, nextStep: null,
        };
      }),
    };
  }

  const checks = ids.map((id) => precheckOf(db, actor, storage, id));
  const blocked = checks.filter((check) => !check.ready);
  if (blocked.length) {
    throw AppError.conflict(
      `有 ${blocked.length} 颗物料不满足提交条件，整批未提交`,
      blocked.map((check) => ({
        field: `material:${check.materialId}`,
        message: `${check.plmNo ?? `#${check.materialId}`} ${check.name}：${check.missing.join('；')}`,
      })),
    );
  }

  /**
   * 被退回的条目：接回原申请重提，不另开新单。
   * 先算这一步，后面判断"混合流程"时才知道原单是不是联合申请。
   */
  const resuming = checks.filter((check) => check.mode === 'resubmit');
  if (resuming.length > 0) {
    const requestNos = [...new Set(resuming.map((check) => check.resumeRequestNo))];
    if (requestNos.length > 1) {
      throw AppError.conflict('被退回的条目分属不同申请，不能合并重提；请逐颗从其原申请重新提交', [
        ...resuming.map((check) => ({
          field: `material:${check.materialId}`,
          message: `${check.name}：原申请 ${check.resumeRequestNo}`,
        })),
      ]);
    }
    if (resuming.length !== checks.length) {
      throw AppError.conflict('这一批里既有新草稿又有被退回的条目，请分开处理：重提接原申请，新草稿另起申请', [
        ...resuming.map((check) => ({ field: `material:${check.materialId}`, message: `${check.name}：原申请 ${check.resumeRequestNo}` })),
      ]);
    }
  }

  /**
   * 普通升版与首次发布分流。
   *
   * step3 起：同一张升版申请里**可以同时有**"只改内部资料"与"改变 ERP 输出"的条目。
   * 提交时不按 ERP 差异拒绝——两类都先冻结，由 NPI 一并审核；审核通过后按条目分流：
   *  - 仅内部变化 → NPI 升版发布队列（沿用原码发下一个 A 号）；
   *  - 改变 ERP 输出 → 物料管理员核原码待办，核对成功后才允许发布。
   * 两类仍不能与首发草稿混批（首发要走 ERP 组批/发号）。
   */
  const revisionFlags = ids.map((id) => {
    const revision = draftOf(db, id);
    return Boolean(revision && revision.source_revision_id !== null);
  });
  const isRevisionFlow = revisionFlags.every(Boolean);
  /**
   * 联合申请的重提不看申请头：一张联合单里可以同时有首发子件与升版父件，
   * 所以"混合流程"只在**新建普通申请**时拒绝；重提由事务内逐条核对自己的流程类型。
   */
  const resumeRequestFlow = resuming.length > 0 && resuming[0]!.resumeRequestNo
    ? (db.prepare('SELECT flow_kind FROM md_release_request WHERE request_no = ?')
      .get(resuming[0]!.resumeRequestNo) as { flow_kind: string } | undefined)?.flow_kind ?? null
    : null;
  if (resumeRequestFlow !== 'joint' && revisionFlags.some(Boolean) && !isRevisionFlow) {
    throw AppError.conflict('这一批里既有首次发布草稿又有升版草稿，请分开提交：升版走 NPI 发布，首发走 ERP 组批', [
      ...ids.map((id, index) => ({
        field: `material:${id}`,
        message: `${checks[index]?.name ?? id}：${revisionFlags[index] ? '升版草稿' : '首次发布草稿'}`,
      })),
    ]);
  }

  const at = new Date().toISOString();
  const resumingSingle = resuming.length > 0;
  const requestNo = resumingSingle ? resuming[0]!.resumeRequestNo! : nextNumber(db, 'md_release_request', 'request_no', monthPrefix('REL'), 4);

  /**
   * 首审人**先定、再动数据**（G1）。
   *
   * 重提时原办理人可能已被停用或撤掉查看权，这里复核；不合格就改派，
   * 仍然无人合格则整批拒绝——绝不先冻结再去找人。
   */
  const previousItem = resumingSingle ? returnedItemOf(db, Number(checks[0]!.revisionId!)) : undefined;
  const previousApproverId = previousItem && previousItem.approver_user_id !== null && previousItem.approver_user_id !== undefined
    ? Number(previousItem.approver_user_id) : null;
  const approver = previousApproverId !== null && isQualifiedApprover(db, previousApproverId, actor.userId)
    ? { id: previousApproverId, name: String(previousItem!.approver_name ?? ''), group: 'material.approve' }
    : resolveApprover(db, actor.userId);
  if (!approver) {
    throw AppError.conflict('没有可接单的首审人，整批未提交，草稿保持原样', [
      { field: 'approver', message: approverShortfallOf(db, actor.userId) ?? '除申请人外没有其他持有审批权的账号' },
    ]);
  }

  const work = db.transaction((): SubmitResult => {
    let requestId: number;
    let action: 'submit' | 'resubmit' = 'submit';
    let resumeIsJoint = false;
    if (resumingSingle) {
      const existing = db.prepare('SELECT id, submitted_by FROM md_release_request WHERE request_no = ?').get(requestNo) as { id: number; submitted_by: number } | undefined;
      if (!existing) throw AppError.conflict('原申请已不存在，请刷新后再试');
      if (Number(existing.submitted_by) !== actor.userId) throw AppError.forbidden('只有申请人本人可以重提自己的申请');
      const flow = db.prepare('SELECT flow_kind FROM md_release_request WHERE id = ?').get(Number(existing.id)) as { flow_kind: string } | undefined;
      /**
       * 联合申请的原单上可以同时有首发子件与升版父件（复核项 4）。
       * 这里不再拿**申请头**和整批草稿比，而是逐条用它自己的 `flow_kind` 核对，
       * 否则"升版父件被退回"永远重提不了（申请头是 joint，整批却是 revision）。
       */
      if (flow?.flow_kind === 'joint') {
        resumeIsJoint = true;
        for (const check of checks) {
          const item = returnedItemOf(db, Number(check.revisionId!));
          const current = draftOf(db, Number(check.materialId));
          if (!item || Number(item.request_id) !== Number(existing.id) || !current) {
            throw AppError.conflict(`联合申请 ${requestNo} 的原条目状态已变化，请刷新后到原申请重提`);
          }
          if (itemFlowKindOf(db, item) !== flowKindOfRevision(current)) {
            throw AppError.conflict(`原申请条目与当前草稿的流程类型不一致（${check.name}）：请刷新后按原条目重提`);
          }
        }
      } else if ((flow?.flow_kind === 'revision') !== isRevisionFlow) {
        throw AppError.conflict('原申请与当前草稿的流程类型不一致，请刷新后按原申请重提');
      }
      requestId = Number(existing.id);
      action = 'resubmit';
    } else {
      requestId = Number(db.prepare(`
        INSERT INTO md_release_request (request_no, status, submitted_by, submitted_by_name, submitted_at, note, flow_kind)
        VALUES (?, 'open', ?, ?, ?, ?, ?)
      `).run(requestNo, actor.userId, actor.username, at, note ?? null, isRevisionFlow ? 'revision' : 'first').lastInsertRowid);
    }

    const items: SubmitItemResult[] = [];
    for (const check of checks) {
      const material = materialOf(db, check.materialId)!;
      const revision = draftOf(db, check.materialId)!;
      let jointPlan: { rows: JointResubmitDep[]; allowed: Set<number> } | null = null;
      if (action === 'resubmit') {
        const item = returnedItemOf(db, Number(revision.id));
        if (!item || Number(item.request_id) !== requestId) {
          throw AppError.conflict(`${material.mat_name} 的原条目状态已变化，请刷新后重试`);
        }
        if (resumeIsJoint) {
          // 重提按**当前 BOM 的确切子件版本**重建依赖；不在本申请里的草稿子件逐颗点名拒绝
          jointPlan = jointResubmitDeps(db, item);
          const jointIssues = bomRuleIssuesOfRevision(db, Number(material.id), Number(revision.id), {
            allowedDraftRevisionIds: jointPlan.allowed,
            canSeeMaterial: viewerVisibility(db, actor),
          });
          if (jointIssues.length > 0) {
            const shown = jointIssues.slice(0, 3).map(describeBomRuleIssue);
            throw AppError.conflict(
              `BOM 六项检查仍有 ${jointIssues.length} 项未通过，本次未重提：${shown.join('；')}`,
              jointIssues.map((issue) => ({ field: `bom:${issue.lineId}`, message: describeBomRuleIssue(issue) })),
            );
          }
        }
        const snapshot = buildSnapshot(db, actor, material, revision, at, check.purchaseIssues);
        const digest = freezeRevision(db, material, revision, snapshot, at);
        const seq = Number(item.submit_count) + 1;
        db.prepare(`
          UPDATE md_release_request_item
             SET status = 'resubmitted', snapshot_json = ?, frozen_digest = ?,
                 submit_count = ?, last_event_at = ?, approver_user_id = ?, approver_name = ?
           WHERE id = ?
        `).run(JSON.stringify(snapshot), digest, seq, at, approver.id, approver.name, item.id);
        if (jointPlan) applyJointResubmit(db, item, jointPlan.rows, at);
        recordSubmission(db, Number(item.id), seq, actor, snapshot, digest, at);
        db.prepare(`
          INSERT INTO md_release_item_event (item_id, request_id, revision_id, action, actor_id, actor_name, comment, digest, at)
          VALUES (?, ?, ?, 'resubmit', ?, ?, ?, ?, ?)
        `).run(Number(item.id), requestId, revision.id, actor.userId, actor.username, note ?? null, digest, at);
        items.push({
          itemId: Number(item.id), materialId: Number(material.id), revisionId: Number(revision.id),
          status: 'resubmitted', digest, requestNo, action: 'resubmit',
          approverName: approver.name, nextStep: check.nextStep,
        });
        continue;
      }

      const snapshot = buildSnapshot(db, actor, material, revision, at, check.purchaseIssues);
      const digest = freezeRevision(db, material, revision, snapshot, at);

      const itemId = Number(db.prepare(`
        INSERT INTO md_release_request_item
          (request_id, material_id, revision_id, status, frozen_digest, snapshot_json,
           submit_count, submitted_at, last_event_at, approver_user_id, approver_name, approver_group, flow_kind)
        VALUES (?, ?, ?, 'submitted', ?, ?, 1, ?, ?, ?, ?, ?, ?)
      `).run(requestId, material.id, revision.id, digest, JSON.stringify(snapshot), at, at, approver.id, approver.name, approver.group, flowKindOfRevision(revision)).lastInsertRowid);

      recordSubmission(db, itemId, 1, actor, snapshot, digest, at);
      db.prepare(`
        INSERT INTO md_release_item_event (item_id, request_id, revision_id, action, actor_id, actor_name, comment, digest, at)
        VALUES (?, ?, ?, 'submit', ?, ?, ?, ?, ?)
      `).run(itemId, requestId, revision.id, actor.userId, actor.username, note ?? null, digest, at);

      items.push({
        itemId, materialId: Number(material.id), revisionId: Number(revision.id),
        status: 'submitted', digest, requestNo, action: 'submit',
        approverName: approver.name, nextStep: check.nextStep,
      });
    }
    return { duplicate: false, requestId, requestNo, items };
  }).immediate();

  return work;
}

/**
 * 联合申请的直接依赖等待项。
 *
 * 一条边 = 当次 BOM 的一个实际出现位置；这里按**子件版本**归并，
 * 同一个共用子件被两处引用只报一条，但保留全部路径，便于说明“同一版本只办一条”。
 */
export type DependencyWaitItem = {
  itemId: number | null;
  materialId: number;
  plmNo: string | null;
  name: string;
  revisionId: number;
  revisionLabel: string | null;
  status: string;
  requestNo: string | null;
  paths: string[];
  reason: string;
};

export function dependencyWaitsOf(
  db: Db, itemId: number, canSeeMaterial?: (materialId: number) => boolean,
): DependencyWaitItem[] {
  const rows = db.prepare(`
    SELECT d.child_item_id, d.child_revision_id, d.path,
           ci.status AS item_status, ci.request_id AS child_request_id,
           cr.status AS revision_status, cr.revision_label,
           m.id AS material_id, m.plm_no, m.mat_name, rr.request_no
      FROM md_release_item_dependency d
      JOIN md_material_revision cr ON cr.id = d.child_revision_id
      JOIN md_material m ON m.id = cr.material_id
      LEFT JOIN md_release_request_item ci ON ci.id = d.child_item_id
      LEFT JOIN md_release_request rr ON rr.id = ci.request_id
     WHERE d.parent_item_id = ?
     ORDER BY d.id
  `).all(itemId) as Array<Record<string, unknown>>;
  const byRevision = new Map<number, DependencyWaitItem>();
  for (const row of rows) {
    const revisionId = Number(row.child_revision_id);
    const revisionStatus = String(row.revision_status ?? '');
    if (revisionStatus === 'published') continue;
    const visible = canSeeMaterial ? canSeeMaterial(Number(row.material_id)) : true;
    const itemStatus = row.item_status === null || row.item_status === undefined ? '' : String(row.item_status);
    const requestNo = row.request_no === null || row.request_no === undefined ? null : String(row.request_no);
    let reason: string;
    if (!visible) reason = '受限子件：当前账号没有该子件的读取权限，不显示名称与编号';
    else if (itemStatus === 'returned') reason = `子件已退回草稿，待重提并发布`;
    else if (itemStatus === 'submitted' || itemStatus === 'resubmitted') reason = `子件在 ${requestNo ?? '原申请'} 审核中`;
    else if (itemStatus === 'approved') reason = '子件已审通过，待 ERP 确认 / 发布';
    else if (itemStatus === 'published') reason = `子件条目已发布，但版本状态是 ${revisionStatus}（数据不一致，请人工核对）`;
    else if (revisionStatus === 'frozen') reason = '子件在审冻结，尚未发布';
    else if (revisionStatus === 'draft') reason = '子件仍是草稿，尚未发布';
    else reason = `子件版本状态是 ${revisionStatus}，尚未发布`;
    const existing = byRevision.get(revisionId);
    if (existing) {
      existing.paths.push(visible ? String(row.path) : '受限子件：路径不显示');
      continue;
    }
    byRevision.set(revisionId, {
      itemId: row.child_item_id === null || row.child_item_id === undefined ? null : Number(row.child_item_id),
      materialId: Number(row.material_id),
      plmNo: visible ? (row.plm_no === null || row.plm_no === undefined ? null : String(row.plm_no)) : '受限子件',
      name: visible ? String(row.mat_name ?? '') : '',
      revisionId,
      revisionLabel: visible && row.revision_label !== null && row.revision_label !== undefined ? String(row.revision_label) : null,
      status: visible ? revisionStatus : '',
      requestNo,
      paths: [visible ? String(row.path) : '受限子件：路径不显示'],
      reason,
    });
  }
  return [...byRevision.values()];
}

/** 提交/审批/发布前统一闸门：直接依赖必须全部正式发布。 */
export function assertDependenciesPublished(
  db: Db, itemId: number, action: string, canSeeMaterial?: (materialId: number) => boolean,
): void {
  const waits = dependencyWaitsOf(db, itemId, canSeeMaterial);
  if (waits.length === 0) return;
  throw AppError.conflict(
    `还有 ${waits.length} 个直接子件未正式发布，不能${action}；请先逐层办完子件`,
    waits.map((wait) => ({
      field: `dependency:${wait.revisionId}`,
      message: `${wait.plmNo ?? `#${wait.materialId}`} ${wait.name} ${wait.revisionLabel ?? ''}：${wait.reason}`,
    })),
  );
}

/**
 * 联合申请重提：按**当前草稿 BOM** 重建这一条的直接依赖（复核项 4）。
 *
 * 退回后用户本来就会改 BOM（补料、换位号、换已发布版本）。旧实现一看 BOM 变了就整条拒绝，
 * 而新的联合单又因为"这条还在原申请里"建不出来 —— 老单永远悬挂、新单永远开不了。
 *
 * 现在的口径：
 * - 每一行都按**确切子件版本**核对：已发布 → 直接复用；草稿 → 必须是**本申请里的同版本条目**；
 * - 出现"不在本申请里的草稿子件"就整条拒绝，并逐颗点名（这些子件必须先各自提交/发布，或从 BOM 删除）；
 * - 通过后按当前 BOM 重写这一条父件的依赖行（删旧建新），路径沿用原树里的位置；
 * - 审批/发布的逐层放行仍读这张表，所以"父件发布时用的子件版本"永远等于 BOM 上的确切版本。
 */
type JointParentRef = { id: number; request_id: number; material_id: number; revision_id: number };

type JointResubmitDep = {
  bomLineId: number; childRevisionId: number; childItemId: number | null;
  position: string | null; qty: number; unit: string; path: string; depth: number;
  childKind: 'item' | 'published';
};

/** 退回条目当初保存的草稿子件集合（确切版本），给六项检查用 */
function jointAllowedDraftsOf(db: Db, itemId: number): Set<number> {
  const rows = db.prepare(`
    SELECT child_revision_id FROM md_release_item_dependency
     WHERE parent_item_id = ? AND child_kind = 'item'
  `).all(itemId) as Array<{ child_revision_id: number }>;
  return new Set(rows.map((row) => Number(row.child_revision_id)));
}

function jointResubmitDeps(db: Db, item: JointParentRef): { rows: JointResubmitDep[]; allowed: Set<number> } {
  const lines = db.prepare(`
    SELECT b.id, b.child_revision_id, b.position, b.qty, b.unit,
           cr.status AS child_status, cr.revision_label,
           m.plm_no, m.mat_code, m.identity_model, m.mat_name,
           NULLIF(cr.name_key, '') AS child_name
      FROM md_revision_bom_line b
      JOIN md_material_revision cr ON cr.id = b.child_revision_id
      JOIN md_material m ON m.id = cr.material_id
     WHERE b.parent_revision_id = ?
     ORDER BY b.position IS NULL, b.position, b.id
  `).all(Number(item.revision_id)) as Array<{
    id: number; child_revision_id: number; position: string | null; qty: number; unit: string;
    child_status: string; revision_label: string | null; plm_no: string | null; mat_code: string | null;
    identity_model: string; mat_name: string; child_name: string | null;
  }>;
  const requestItems = db.prepare('SELECT id, revision_id FROM md_release_request_item WHERE request_id = ?')
    .all(Number(item.request_id)) as Array<{ id: number; revision_id: number }>;
  const byRevision = new Map(requestItems.map((row) => [Number(row.revision_id), Number(row.id)]));
  // 这一条在树里的位置（作为子件被引用过的边）；根条目没有，就用它自己的号/版
  const selfEdge = db.prepare(`
    SELECT path, depth FROM md_release_item_dependency
     WHERE request_id = ? AND child_item_id = ? ORDER BY depth, id LIMIT 1
  `).get(Number(item.request_id), Number(item.id)) as { path: string; depth: number } | undefined;
  const selfRow = db.prepare(`
    SELECT m.plm_no, m.mat_code, m.identity_model, r.revision_label
      FROM md_material_revision r JOIN md_material m ON m.id = r.material_id
     WHERE r.id = ?
  `).get(Number(item.revision_id)) as {
    plm_no: string | null; mat_code: string | null; identity_model: string; revision_label: string | null;
  } | undefined;
  const selfNo = selfRow ? materialDisplayNo({
    identityModel: selfRow.identity_model, plmNo: selfRow.plm_no, matCode: selfRow.mat_code,
  }) : `#${item.material_id}`;
  const prefix = selfEdge?.path ?? `${selfNo}/${selfRow?.revision_label ?? '草稿'}`;
  const baseDepth = selfEdge ? Number(selfEdge.depth) : 0;

  const missing: string[] = [];
  const rows: JointResubmitDep[] = [];
  for (const line of lines) {
    const displayNo = materialDisplayNo({
      identityModel: String(line.identity_model ?? ''),
      plmNo: line.plm_no, matCode: line.mat_code,
    });
    const name = String(line.child_name ?? line.mat_name ?? '');
    const label = line.revision_label ?? (line.child_status === 'published' ? '已发布' : '草稿');
    if (String(line.child_status) === 'published') {
      rows.push({
        bomLineId: Number(line.id), childRevisionId: Number(line.child_revision_id), childItemId: null,
        position: line.position, qty: Number(line.qty), unit: String(line.unit),
        path: `${prefix} > ${displayNo}/${label}`, depth: baseDepth + 1, childKind: 'published',
      });
      continue;
    }
    const childItemId = byRevision.get(Number(line.child_revision_id));
    /**
     * 草稿子件在本申请里就算“本批内”，不管它当前是 draft 还是 frozen：
     * 父件被退回时，同批子件通常正在审核（冻结），不能因此拒绝父件重提。
     * 状态本身是否可用，交给六项检查（它会区分草稿/冻结/废止并逐行说明）。
     */
    if (!childItemId) {
      const statusText = String(line.child_status) === 'draft' ? '不在本申请'
        : String(line.child_status) === 'frozen' ? '在审冻结且不在本申请'
          : String(line.child_status);
      missing.push(`${displayNo} ${name} ${label}（${statusText}）`);
      continue;
    }
    rows.push({
      bomLineId: Number(line.id), childRevisionId: Number(line.child_revision_id), childItemId,
      position: line.position, qty: Number(line.qty), unit: String(line.unit),
      path: `${prefix} > ${displayNo}/${label}`, depth: baseDepth + 1, childKind: 'item',
    });
  }
  if (missing.length > 0) {
    throw AppError.conflict(
      `草稿 BOM 里有 ${missing.length} 个子件不在本联合申请中或状态不允许，本次未重提：${missing.slice(0, 5).join('；')}`
        + `${missing.length > 5 ? `；另有 ${missing.length - 5} 项` : ''}。请把这些子件各自提交/发布，或从 BOM 删掉这些行后再重提`,
      missing.map((text, index) => ({ field: `bom:${index}`, message: text })),
    );
  }
  return {
    rows,
    allowed: new Set(rows.filter((row) => row.childKind === 'item').map((row) => row.childRevisionId)),
  };
}

/** 按当前 BOM 重写这一条父件的依赖（删旧建新）；只在重提事务内调用 */
function applyJointResubmit(db: Db, item: JointParentRef, rows: JointResubmitDep[], at: string): void {
  db.prepare('DELETE FROM md_release_item_dependency WHERE parent_item_id = ?').run(Number(item.id));
  for (const row of rows) {
    db.prepare(`
      INSERT INTO md_release_item_dependency
        (request_id, parent_item_id, child_item_id, parent_revision_id, child_revision_id,
         bom_line_id, position, qty, unit, path, depth, child_kind, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      Number(item.request_id), Number(item.id), row.childItemId, Number(item.revision_id), row.childRevisionId,
      row.bomLineId, row.position, row.qty, row.unit, row.path, row.depth, row.childKind, at,
    );
  }
}

function mustItem(db: Db, itemId: number) {  const row = db.prepare(`
    SELECT i.*, r.request_no, r.submitted_by, m.mat_name, m.plm_no
      FROM md_release_request_item i
      JOIN md_release_request r ON r.id = i.request_id
      JOIN md_material m ON m.id = i.material_id
     WHERE i.id = ?
  `).get(itemId) as (Record<string, unknown> & {
    id: number; request_id: number; material_id: number; revision_id: number; status: string;
    request_no: string; submitted_by: number; mat_name: string; plm_no: string | null;
  }) | undefined;
  if (!row) throw AppError.notFound('发布条目不存在');
  return row;
}

/** 当前审批人退回**一条**：只回退这一颗到草稿，其余继续冻结 */
export function returnItem(db: Db, actor: Actor, itemId: number, comment: string): { itemId: number; status: string; siblingStatus: string[] } {
  const reason = String(comment ?? '').trim();
  if (reason.length < 2) throw AppError.badRequest('退回必须写明原因（至少 2 个字）');
  const item = mustItem(db, itemId);
  if (!['submitted', 'resubmitted'].includes(String(item.status))) {
    throw AppError.conflict(`该条目当前是 ${item.status}，只有审核中的条目可以退回`);
  }
  /**
   * 只认"本条的当前节点办理人"。
   * 不再给管理员开例外：申请人即使兼任管理员，也不能给自己的申请签字。
   */
  const approverId = item.approver_user_id === null || item.approver_user_id === undefined
    ? null : Number(item.approver_user_id);
  if (approverId === null) {
    throw AppError.conflict('这条申请没有登记当前节点办理人（旧数据），请由系统管理员指派后再处理');
  }
  if (approverId !== actor.userId) {
    throw AppError.forbidden(approverId === Number(item.submitted_by)
      ? '申请人不能处理自己的申请：当前节点没有其他审批人'
      : '只有本条的当前节点审批人可以退回');
  }
  guardNative(db,'release',itemId);
  return commitReturnedReleaseItem(db,actor,itemId,reason);
}

/** 调用者分别核验固定审批人或加签节点的岗位，再在同一写事务内解冻并记录实际办理人。 */
export function commitReturnedReleaseItem(db: Db, actor: Actor, itemId: number, reason: string) {
  const item=mustItem(db,itemId);
  if (!['submitted','resubmitted'].includes(String(item.status))) throw AppError.conflict('条目状态已变化');

  const at = new Date().toISOString();
  db.transaction(() => {
    const updated = db.prepare(`
      UPDATE md_material_revision SET status = 'draft', frozen_digest = NULL, updated_at = ?
       WHERE id = ? AND status = 'frozen'
    `).run(at, item.revision_id);
    if (Number(updated.changes) !== 1) throw AppError.conflict('该版本状态已变化，请刷新后重试');

    db.prepare(`
      UPDATE md_release_request_item
         SET status = 'returned', returned_at = ?, returned_by = ?, returned_by_name = ?,
             return_reason = ?, last_event_at = ?
       WHERE id = ?
    `).run(at, actor.userId, actor.username, reason, at, itemId);

    db.prepare(`
      INSERT INTO md_release_item_event (item_id, request_id, revision_id, action, actor_id, actor_name, comment, at)
      VALUES (?, ?, ?, 'return', ?, ?, ?, ?)
    `).run(itemId, item.request_id, item.revision_id, actor.userId, actor.username, reason, at);
  }).immediate();

  const siblings = db.prepare('SELECT status FROM md_release_request_item WHERE request_id = ? AND id <> ? ORDER BY id')
    .all(item.request_id, itemId) as Array<{ status: string }>;
  return { itemId, status: 'returned', siblingStatus: siblings.map((row) => row.status) };
}

 
export function approveItem(db: Db, actor: Actor, itemId: number, comment?: string | null): {
  itemId: number; status: string; siblingStatus: string[]; nextStep: NextStep | null;
} {
  const item = mustItem(db, itemId);
  if (!['submitted', 'resubmitted'].includes(String(item.status))) {
    throw AppError.conflict(`该条目当前是 ${item.status}，只有审核中的条目可以同意`);
  }
  guardNative(db,'release',itemId);
  const approverId = item.approver_user_id === null || item.approver_user_id === undefined
    ? null : Number(item.approver_user_id);
  if (approverId === null) {
    throw AppError.conflict('这条申请没有登记当前节点办理人（旧数据），请由系统管理员指派后再处理');
  }
  if (approverId !== actor.userId) {
    throw AppError.forbidden(approverId === Number(item.submitted_by)
      ? '申请人不能处理自己的申请：当前节点没有其他审批人'
      : '只有本条的当前节点审批人可以同意');
  }
  const note = comment === undefined || comment === null ? null : String(comment).trim().slice(0, 500) || null;
  assertDependenciesPublished(db, itemId, '同意这一颗', viewerVisibility(db, actor));

  const at = new Date().toISOString();
  db.transaction(() => {
    const updated = db.prepare(`
      UPDATE md_release_request_item
         SET status = 'approved', approved_at = ?, approved_by = ?, approved_by_name = ?, last_event_at = ?
       WHERE id = ? AND status IN ('submitted','resubmitted')
    `).run(at, actor.userId, actor.username, at, itemId);
    if (Number(updated.changes) !== 1) throw AppError.conflict('该条目状态已变化，请刷新后重试');
    db.prepare(`
      INSERT INTO md_release_item_event (item_id, request_id, revision_id, action, actor_id, actor_name, comment, at)
      VALUES (?, ?, ?, 'approve', ?, ?, ?, ?)
    `).run(itemId, item.request_id, item.revision_id, actor.userId, actor.username, note, at);
  }).immediate();

  const siblings = db.prepare('SELECT status FROM md_release_request_item WHERE request_id = ? AND id <> ? ORDER BY id')
    .all(item.request_id, itemId) as Array<{ status: string }>;
  /**
   * 审批成功后的下一步必须按**这一颗**算：
   * 首发 → ERP 发号；升版改 ERP → 核原码；升版仅内部 → NPI 升版待发布。
   * 同批混合条目各看各的，不能用一句首发口径。
   */
  const revision = db.prepare('SELECT * FROM md_material_revision WHERE id = ?')
    .get(Number(item.revision_id)) as RevisionRow | undefined;
  const flowKind = itemFlowKindOf(db, item);
  let nextStep: NextStep | null = null;
  if (revision) {
    const diffs = flowKind === 'revision' && revision.source_revision_id !== null && revision.source_revision_id !== undefined
      ? erpDifferencesOf(db, revision) : [];
    const sourceFact = revision.source_revision_id !== null && revision.source_revision_id !== undefined
      ? db.prepare('SELECT erp_code FROM md_release_publish WHERE material_id=? AND revision_id=? ORDER BY id DESC LIMIT 1')
        .get(Number(item.material_id), Number(revision.source_revision_id)) as { erp_code: string | null } | undefined
      : undefined;
    nextStep = downstreamStepOf(db, Number(item.material_id), {
      flowKind, hasErpDiff: diffs.length > 0, erpCode: sourceFact?.erp_code ?? null,
      legacyOriginalCode: flowKind === 'first' ? legacyOriginalCodeOf(db, Number(item.material_id)) : null,
    });
  }
  return { itemId, status: 'approved', siblingStatus: siblings.map((row) => row.status), nextStep };
}

 

 
function nextRevisionLabel(db: Db, materialId: number): string {
  const limit = versionLimitOf(db, materialId);
  if (limit.reached || !limit.nextLabel) {
    throw AppError.conflict(limit.message ?? '这颗物料的 A 标签已用尽（A990），不能继续发布新版本');
  }
  return limit.nextLabel;
}

export type PublishRecordView = {
  itemId: number;
  requestNo: string;
  materialId: number;
  revisionId: number;
  plmNo: string;
  revisionLabel: string;
  /** ERP 显示名（两表与回填同一口径） */
  erpName: string;
  erpCode: string;
  /**
   * 供应属性（自制/外购/委外）：说"谁来做"，决定组织表十个能力开关。
   * 旧记录没有 `supply_attribute` 列时读历史列 `erp_material_attr`（那一列本来就是供应属性）。
   */
  supplyAttribute: string | null;
  /** 兼容字段：与 supplyAttribute 同值（历史列名，界面新代码不要再拿它当"用途"） */
  materialAttr: string;
  /**
   * 料号用途（MATURITY-01）：验证码/生产码/试制码/正式码/单码。
   * 旧发布事实没有记录 → null，**不由供应属性补造**。
   */
  codeUsage: string | null;
  codeUsageLabel: string | null;
  codeUsageBasis: string | null;
  prefixExpected: string | null;
  maturity: string | null;
  financialCategory: number | null;
  materialType: string;
  categoryCode: string;
  categoryName: string;
  inventoryClassCode: string;
  inventoryClassName: string;
  businessAttrCode: string;
  businessAttrName: string;
  unitCode: string;
  orgCode: string;
  batchId: number;
  batchNo: string;
  orgFile: string | null;
  confirmedBy: string;
  confirmedAt: string;
  sourceDigest: string;
};

function publishRecordOf(db: Db, itemId: number): PublishRecordView | null {
  const row = db.prepare(`
    SELECT p.*, m.mat_name FROM md_release_publish p
      JOIN md_material m ON m.id = p.material_id
     WHERE p.item_id = ?
  `).get(itemId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    itemId: Number(row.item_id),
    requestNo: String(row.request_no),
    materialId: Number(row.material_id),
    revisionId: Number(row.revision_id),
    plmNo: String(row.plm_no),
    revisionLabel: String(row.revision_label),
    // 历史记录没有 erp_name：回落 PLM 名（当时 ERP 名就是 PLM 名，兼容无后缀输出）
    erpName: (row.erp_name as string | null) ?? String(row.mat_name ?? ''),
    erpCode: String(row.erp_code),
    supplyAttribute: (row.supply_attribute as string | null) ?? (row.erp_material_attr as string | null) ?? null,
    materialAttr: String(row.erp_material_attr),
    codeUsage: (row.code_usage as string | null) ?? null,
    codeUsageLabel: (row.code_usage_label as string | null) ?? null,
    codeUsageBasis: (row.code_usage_basis as string | null) ?? null,
    prefixExpected: (row.code_prefix_expected as string | null) ?? null,
    maturity: (row.maturity as string | null) ?? null,
    financialCategory: row.financial_category === null || row.financial_category === undefined
      ? null : Number(row.financial_category),
    materialType: String(row.erp_material_type),
    categoryCode: String(row.erp_category_code),
    categoryName: String(row.erp_category_name),
    inventoryClassCode: String(row.inventory_class_code),
    inventoryClassName: String(row.inventory_class_name),
    businessAttrCode: String(row.business_attr_code),
    businessAttrName: String(row.business_attr_name),
    unitCode: String(row.unit_code),
    orgCode: String(row.org_code),
    batchId: Number(row.batch_id),
    batchNo: String(row.batch_no),
    orgFile: (row.org_file as string | null) ?? null,
    confirmedBy: String(row.confirmed_by_name),
    confirmedAt: String(row.confirmed_at),
    sourceDigest: String(row.source_digest),
  };
}

/** 一条条目的"能不能发布"判定结果：要么给出全部落库字段，要么给出原因。 */
type PublishPlan =
  | {
    kind: 'ready';
    item: ReturnType<typeof mustItem>;
    revisionLabel: string;
    erpCode: string;
    batch: { id: number; batchNo: string; orgFile: string | null; orgSha256: string | null };
    mapping: {
       
      erpName: string;
      /** 供应属性：自制 / 外购 / 委外（来自送审供应能力，决定组织表十个开关） */
      attribute: string;
      /** 料号用途：按 MATURITY-01（财务类别 + 成熟度）得出，与供应属性分两栏存 */
      codeUsage: string;
      codeUsageLabel: string;
      codeUsageBasis: string;
      expectedPrefix: string | null;
      maturity: string | null;
      financialCategory: number;
      materialType: string;
      categoryCode: string;
      categoryName: string;
      inventoryClassCode: string;
      inventoryClassName: string;
      businessAttrCode: string;
      businessAttrName: string;
      unitCode: string;
      cells: Record<number, string>;
    };
    snapshotDigest: string;
  }
  | { kind: 'blocked'; reason: string };

/**
 * 发布前置核对（队列与发布动作共用同一份判断，避免"队列里能看、点下去报错"）。
 *
 * 四条前置，缺一条都不发布：
 * 1. 条目已审批通过（`approved`）；
 * 2. 该条目已进 ERP 批次、拿到 ERP 编码，且这一批**组织表已生成**（说明 ERP 侧导入/审核链路走完）；
 * 3. 版本仍冻结（没有在中途被改回草稿）；
 * 4. 永久 PLM 号已预留；**供应属性**可由送审快照解析（资产已确认），
 *    **料号用途**可由 MATURITY-01 规则判定（类别 + 成熟度，且编码前缀不与之矛盾）。
 *
 * 两件事必须分开说：
 * - **供应属性**（自制/外购/委外）来自送审供应能力，经 `buildOrgCells` 决定组织表十个开关；
 * - **料号用途**（验证码/生产码/试制码/正式码/单码）按 MATURITY-01 由类别 + 成熟度得出。
 * 编码只用于"前缀是否与用途矛盾"的校验，**绝不从编码反推用途**：模拟码的前缀没有业务含义。
 */
function planPublish(db: Db, item: ReturnType<typeof mustItem>): PublishPlan {
  if (String(item.status) === 'published') return { kind: 'blocked', reason: '这一颗已经发布过了' };
  if (String(item.status) !== 'approved') {
    return { kind: 'blocked', reason: `当前状态是 ${String(item.status)}，只有已审通过（approved）的条目可以确认发布` };
  }
  const revision = db.prepare(`SELECT id, material_id, status, revision_label, maturity, financial_category, source_revision_id
      FROM md_material_revision WHERE id = ?`)
    .get(Number(item.revision_id)) as {
      id: number; material_id: number; status: string; revision_label: string | null;
      maturity: string | null; financial_category: number | null; source_revision_id: number | null;
    } | undefined;
  if (!revision || Number(revision.material_id) !== Number(item.material_id)) {
    return { kind: 'blocked', reason: '送审版本与物料对不上，请人工核对后再发布' };
  }
  if (revision.status !== 'frozen') {
    return { kind: 'blocked', reason: `版本状态是 ${revision.status}，只有冻结中的送审版本可以发布` };
  }
  if (revision.source_revision_id !== null && revision.source_revision_id !== undefined) {
    return { kind: 'blocked', reason: '这是升版草稿：普通升版不新增 ERP 号，不能用首次发布链路发 A 号；升版分流待实现' };
  }
  const plmNo = item.plm_no === null || item.plm_no === undefined ? '' : String(item.plm_no).trim();
  if (!plmNo) {
    return { kind: 'blocked', reason: '这颗物料没有永久 PLM 号：请先按号池规则补号，系统不在发布时现场编号' };
  }

  const batchRow = db.prepare(`
    SELECT bi.id AS item_id, bi.erp_code, bi.snapshot_json, bi.asset_confirmed, bi.erp_category_code, bi.erp_category_name,
           b.id AS batch_id, b.batch_no, b.status AS batch_status, b.org_file, b.org_sha256
      FROM md_erp_batch_item bi
      JOIN md_erp_batch b ON b.id = bi.batch_id
     WHERE bi.release_item_id = ?
  `).get(Number(item.id)) as Record<string, unknown> | undefined;
  if (!batchRow) return { kind: 'blocked', reason: '这一颗还没进入 ERP 组批，没有 ERP 编码可确认' };
  const erpCode = String(batchRow.erp_code ?? '').trim();
  if (!erpCode) return { kind: 'blocked', reason: '这一颗还没回填 ERP 编码，不能确认发布' };
  if (String(batchRow.batch_status) !== 'org_exported') {
    return {
      kind: 'blocked',
      reason: `来源批次 ${String(batchRow.batch_no)} 的组织表还没生成：先把组织表交 ERP 审核，再回来确认发布`,
    };
  }

  const snapshot = JSON.parse(String(batchRow.snapshot_json)) as {
    name: string; spec: string | null; unit: string; supply: string;
    isFixedAsset: number | null; categoryNodeId: number | null;
    releaseItemId: number; frozenDigest: string;
  };
  if (Number(snapshot.releaseItemId) !== Number(item.id)) {
    return { kind: 'blocked', reason: '批次快照与当前条目不是同一条，请人工核对后再发布' };
  }

  // 资产：批次行人工确认优先，其次快照，最后物料主档；三处都没有就只能阻断，不替它猜
  const manualAsset = batchRow.asset_confirmed === null || batchRow.asset_confirmed === undefined
    ? null : Number(batchRow.asset_confirmed);
  const materialAsset = (db.prepare('SELECT is_fixed_asset FROM md_material WHERE id = ?')
    .get(Number(item.material_id)) as { is_fixed_asset: number | null } | undefined)?.is_fixed_asset ?? null;
  const asset = manualAsset !== null ? manualAsset
    : snapshot.isFixedAsset !== null && snapshot.isFixedAsset !== undefined ? Number(snapshot.isFixedAsset)
      : materialAsset;

  const categoryCode = String(batchRow.erp_category_code ?? '').trim();
  const categoryName = String(batchRow.erp_category_name ?? '').trim();
  if (!categoryCode || !categoryName) {
    return { kind: 'blocked', reason: '这一颗没有确认 ERP 末级分类，不能发布' };
  }
  /**
   * 发布是最后一处还能拦住"分类错配"的地方（step4/fix3）。
   * 前面的基础表导出已经拦过一次，但历史批次是在那道闸门之前导出的：
   * 5 类产成品挂着 `10 半成品` 的那批就是。发布记录会写死分类与存货类别，
   * 一旦放过，历史上就多一条"当时看着对"的错事实。
   */
  const leafClass = checkLeafClass({
    leafCode: categoryCode,
    financialCategory: revision.financial_category === null ? null : Number(revision.financial_category),
    byCode: loadCategoryDict().byCode,
  });
  if (!leafClass.ok) {
    return { kind: 'blocked', reason: `「${snapshot.name}」：${leafClass.reason}` };
  }

  /**
   * 料号用途：MATURITY-01 判定。缺失成熟度、类别不支持、或编码前缀与用途矛盾时**阻断并指名条目**，
   * 条目留在 approved 待办里等人处理——不在发布时替它选一个用途，也不因为编码像个"3 开头"就当验证码。
   *
   * 先判用途、再派生 ERP 名：5/10 类名称要带（试制版）/（正式版），用途是名称的输入。
   */
  const usage = resolveCodeUsage({
    financialCategory: revision.financial_category === null ? null : Number(revision.financial_category),
    maturity: revision.maturity,
    erpCode,
  });
  if (!usage.ok) {
    return { kind: 'blocked', reason: `「${snapshot.name}」：${usage.reason}` };
  }
  const erpName = erpDisplayName(snapshot.name, usage.usage);

  /**
   * 用组织表**同一个函数**算供应属性与映射：
   * 供应属性（materialattr）、物料类型、存货类别、业务属性、十个能力开关都来自这一处，
   * 发布记录里存的映射与当时交 ERP 的组织表是同一套值——不另写一份"看起来差不多"的规则。
   * 存货类别按财务类别取（5 类产成品 05、10 类 03/04），名称用派生的 ERP 名。
   */
  let built: { cells: Record<number, string>; attribute: string };
  try {
    built = buildOrgCells({
      mat_code: erpCode,
      name: erpName,
      unit: snapshot.unit || null,
      sup_type: snapshot.supply,
      is_fixed_asset: asset,
      financial_category: usage.financialCategory,
      line_label: `「${erpName}」`,
    });
  } catch (error) {
    return { kind: 'blocked', reason: error instanceof Error ? error.message : 'ERP 供应属性与映射无法解析' };
  }

  return {
    kind: 'ready',
    item,
    revisionLabel: nextRevisionLabel(db, Number(item.material_id)),
    erpCode,
    batch: {
      id: Number(batchRow.batch_id),
      batchNo: String(batchRow.batch_no),
      orgFile: (batchRow.org_file as string | null) ?? null,
      orgSha256: (batchRow.org_sha256 as string | null) ?? null,
    },
    mapping: {
      attribute: built.attribute,
      erpName,
      codeUsage: usage.usage,
      codeUsageLabel: usage.label,
      codeUsageBasis: usage.basis,
      expectedPrefix: usage.expectedPrefix,
      maturity: usage.maturity,
      financialCategory: usage.financialCategory,
      materialType: built.cells[5],
      categoryCode,
      categoryName,
      inventoryClassCode: built.cells[10],
      inventoryClassName: built.cells[11],
      businessAttrCode: built.cells[8],
      businessAttrName: built.cells[9],
      unitCode: snapshot.unit,
      cells: built.cells,
    },
    snapshotDigest: String(item.frozen_digest),
  };
}

export type PublishOutcome = PublishRecordView & {
  requestClosed: boolean;
  siblingStatus: string[];
  /** true = 这次点击之前就已经发布过（重复点击/双窗口的幂等返回），没有新建任何记录 */
  alreadyPublished: boolean;
   
  nextStep: NextStep;
};

 
export type LegacyFirstQueueItem = {
  itemId: number; requestNo: string; materialId: number; revisionId: number;
  plmNo: string; name: string; spec: string | null; unit: string;
  maturity: string | null; financialCategory: number | null;
  supplyAttribute: string;
  erpCode: string;
  erpIdentityId: number | null; identitySource: string | null; identityStatus: string | null;
  bindingId: number | null; bindingPurpose: string | null; bindingEvidenceRef: string | null;
  codeUsage: string | null; codeUsageLabel: string | null; codeUsageBasis: string | null;
  expectedPrefix: string | null;
  nextLabel: string;
  approvedAt: string | null; approvedBy: string | null;
  status: 'ready' | 'blocked';
  blockedReason: string | null;
  actions: { canConfirm: boolean };
  nextStep: NextStep;
};

type LegacyFirstResolved = {
  context: LegacyFirstQueueItem;
  revision: RevisionRow;
  material: MaterialRow;
  identity: {
    id: number; erp_code: string; financial_category: number; status: string;
    source: string; code_usage: string | null;
  };
  binding: {
    id: number; revision_id: number; purpose: string; status: string;
    valid_to: string | null; evidence_ref: string | null;
  };
  usage: Extract<ReturnType<typeof resolveCodeUsage>, { ok: true }>;
  built: { cells: Record<number, string>; attribute: string };
};

function legacyFirstContextOf(db: Db, item: ReturnType<typeof mustItem>): LegacyFirstQueueItem {
  const revision = db.prepare('SELECT * FROM md_material_revision WHERE id = ?')
    .get(Number(item.revision_id)) as RevisionRow | undefined;
  const material = materialOf(db, Number(item.material_id));
  const base: LegacyFirstQueueItem = {
    itemId: Number(item.id), requestNo: String(item.request_no), materialId: Number(item.material_id),
    revisionId: Number(item.revision_id), plmNo: String(item.plm_no ?? ''), name: String(item.mat_name),
    spec: material?.mat_spec ?? null, unit: revision?.unit ?? '',
    maturity: revision?.maturity ?? null, financialCategory: revision?.financial_category ?? null,
    supplyAttribute: revision?.supply ?? '—', erpCode: '',
    erpIdentityId: null, identitySource: null, identityStatus: null,
    bindingId: null, bindingPurpose: null, bindingEvidenceRef: null,
    codeUsage: null, codeUsageLabel: null, codeUsageBasis: null, expectedPrefix: null,
    nextLabel: '', approvedAt: item.approved_at === null || item.approved_at === undefined
      ? null : String(item.approved_at),
    approvedBy: item.approved_by_name === null || item.approved_by_name === undefined
      ? null : String(item.approved_by_name),
    status: 'blocked', blockedReason: null, actions: { canConfirm: false },
    nextStep: {
      kind: 'first-legacy-recheck', roleLabel: '物料管理员',
      action: '核原码 → 发布 A010', versionLabel: null, versionText: '按当前状态处理',
      detail: '等待核对已导入 ERP 原码与用途依据',
    },
  };
  if (!revision || !material) {
    return { ...base, blockedReason: '送审版本或物料主档不存在，请人工核对' };
  }
  if (itemFlowKindOf(db, item) !== 'first' || revision.source_revision_id !== null) {
    return { ...base, blockedReason: '这不是首次发布草稿；升版请走升版核原码' };
  }
  if (revision.status !== 'frozen') {
    return { ...base, blockedReason: `版本状态是 ${revision.status}，只有冻结中的送审版本可以核对发布` };
  }
  const alreadyPublished = db.prepare(`
    SELECT COUNT(*) AS c FROM md_material_revision
     WHERE material_id = ? AND status = 'published'
  `).get(Number(item.material_id)) as { c: number };
  if (Number(alreadyPublished.c) > 0) {
    return {
      ...base,
      blockedReason: `该物料已有 ${alreadyPublished.c} 个已发布版本，不是首次发布；请走升版或核对数据一致性`,
    };
  }
  const ordinaryBatch = db.prepare(`
    SELECT b.batch_no
      FROM md_erp_batch_item bi
      JOIN md_erp_batch b ON b.id = bi.batch_id
     WHERE bi.release_item_id = ?
     ORDER BY bi.id DESC LIMIT 1
  `).get(Number(item.id)) as { batch_no: string } | undefined;
  if (ordinaryBatch) {
    return {
      ...base,
      blockedReason: `该条已进入普通 ERP 组批 ${ordinaryBatch.batch_no}，不能从存量核原码另路发布；请先核对是否误领并处理原批次`,
    };
  }
  try {
    base.nextLabel = nextRevisionLabel(db, Number(item.material_id));
  } catch (error) {
    return { ...base, blockedReason: error instanceof Error ? error.message : 'A 标签已用尽' };
  }
  const identities = db.prepare(`
    SELECT id, material_id, erp_code, financial_category, status, source, code_usage
      FROM md_erp_identity WHERE material_id = ? ORDER BY id
  `).all(Number(item.material_id)) as Array<{
    id: number; material_id: number; erp_code: string; financial_category: number;
    status: string; source: string; code_usage: string | null;
  }>;
  if (identities.length === 0) {
    return { ...base, blockedReason: '没有已导入的 ERP 原码身份：普通新料请走 ERP 组批/发号，不能用本入口' };
  }
  if (identities.length !== 1) {
    return {
      ...base,
      blockedReason: `该物料关联 ${identities.length} 个 ERP 身份，原码权属不清；请先确认唯一目标码后再核对`,
    };
  }
  const identity = identities[0]!;
  const erpCode = String(identity.erp_code ?? '').trim();
  const identityFacts = {
    erpCode, erpIdentityId: Number(identity.id), identitySource: identity.source,
    identityStatus: identity.status, maturity: revision.maturity,
    financialCategory: revision.financial_category,
  };
  if (identity.source !== 'legacy') {
    return { ...base, ...identityFacts, blockedReason: `身份来源是 ${identity.source}，不是已导入存量；不能走本入口` };
  }
  if (identity.status !== 'active') {
    return { ...base, ...identityFacts, blockedReason: `ERP 身份状态是 ${identity.status}，不能发布` };
  }
  if (!erpCode) {
    return { ...base, ...identityFacts, blockedReason: '已导入身份没有 ERP 原码；请补来源后再核对' };
  }
  if (revision.financial_category === null || Number(revision.financial_category) !== Number(identity.financial_category)) {
    return {
      ...base, ...identityFacts,
      blockedReason: `版本财务类别 ${revision.financial_category ?? '空'} 与 ERP 身份类别 ${identity.financial_category} 不一致；权属待核`,
    };
  }
  const bindings = db.prepare(`
    SELECT id, revision_id, purpose, status, valid_to, evidence_ref
      FROM md_erp_binding
     WHERE erp_identity_id = ? AND material_id = ? AND status = 'current' AND valid_to IS NULL
     ORDER BY id
  `).all(Number(identity.id), Number(item.material_id)) as Array<{
    id: number; revision_id: number; purpose: string; status: string;
    valid_to: string | null; evidence_ref: string | null;
  }>;
  if (bindings.length !== 1) {
    return {
      ...base, ...identityFacts,
      blockedReason: `该 ERP 原码有 ${bindings.length} 个 current 绑定，版本权属不清；保留待核`,
    };
  }
  const binding = bindings[0]!;
  const bindingFacts = {
    bindingId: Number(binding.id), bindingPurpose: binding.purpose,
    bindingEvidenceRef: binding.evidence_ref,
  };
  if (Number(binding.revision_id) !== Number(revision.id)) {
    return {
      ...base, ...identityFacts, ...bindingFacts,
      blockedReason: `ERP 原码当前绑定到版本 #${binding.revision_id}，不是本次送审版本 #${revision.id}；不能错绑发布`,
    };
  }
  if (binding.purpose !== 'legacy') {
    return {
      ...base, ...identityFacts, ...bindingFacts,
      blockedReason: `原码绑定用途已是 ${binding.purpose}，不是待核 legacy；请转既有用途流程，不能重复确认`,
    };
  }
  if (!String(binding.evidence_ref ?? '').trim()) {
    return {
      ...base, ...identityFacts, ...bindingFacts,
      blockedReason: 'ERP 原码绑定缺少导入来源证据（批次/文件指纹）；请补来源后再核对',
    };
  }
  const usage = resolveCodeUsage({
    financialCategory: revision.financial_category,
    maturity: revision.maturity,
    erpCode,
  });
  if (!usage.ok) {
    return { ...base, ...identityFacts, ...bindingFacts, blockedReason: usage.reason };
  }
  if (identity.code_usage && identity.code_usage !== usage.usage) {
    return {
      ...base, ...identityFacts, ...bindingFacts,
      codeUsage: identity.code_usage, codeUsageLabel: identity.code_usage,
      blockedReason: `身份已记用途 ${identity.code_usage}，与现有规则判定的 ${usage.usage} 冲突；保留待核`,
    };
  }
  const asset = (db.prepare('SELECT is_fixed_asset FROM md_material WHERE id = ?')
    .get(Number(item.material_id)) as { is_fixed_asset: number | null } | undefined)?.is_fixed_asset ?? null;
  if (asset === null) {
    return {
      ...base, ...identityFacts, ...bindingFacts,
      codeUsage: usage.usage, codeUsageLabel: usage.label, codeUsageBasis: usage.basis,
      expectedPrefix: usage.expectedPrefix,
      blockedReason: '物料是否固定资产尚未确认，不能形成发布事实',
    };
  }
  let built: { cells: Record<number, string>; attribute: string };
  try {
    built = buildOrgCells({
      mat_code: erpCode, name: erpDisplayName(String(item.mat_name), usage.usage),
      unit: revision.unit || null, sup_type: revision.supply, is_fixed_asset: asset,
      financial_category: usage.financialCategory, line_label: `「${String(item.mat_name)}」`,
    });
  } catch (error) {
    return {
      ...base, ...identityFacts, ...bindingFacts,
      codeUsage: usage.usage, codeUsageLabel: usage.label, codeUsageBasis: usage.basis,
      expectedPrefix: usage.expectedPrefix,
      blockedReason: error instanceof Error ? error.message : '供应属性映射无法解析',
    };
  }
  return {
    ...base, ...identityFacts, ...bindingFacts,
    supplyAttribute: built.attribute,
    codeUsage: usage.usage, codeUsageLabel: usage.label, codeUsageBasis: usage.basis,
    expectedPrefix: usage.expectedPrefix, status: 'ready',
    actions: { canConfirm: true },
    nextStep: {
      kind: 'first-legacy-recheck', roleLabel: '物料管理员',
      action: `确认原码 → 发布 ${base.nextLabel}`,
      versionLabel: base.nextLabel, versionText: base.nextLabel,
      detail: `由物料管理员核对并发布 ${base.nextLabel}；复用已有 ERP 原码 ${erpCode}，不新建码`,
    },
  };
}

function resolvedLegacyFirst(db: Db, item: ReturnType<typeof mustItem>): LegacyFirstResolved {
  const context = legacyFirstContextOf(db, item);
  if (context.status !== 'ready') throw AppError.conflict(context.blockedReason ?? '该条目的原码权属或用途待核');
  const revision = db.prepare('SELECT * FROM md_material_revision WHERE id = ?')
    .get(Number(item.revision_id)) as RevisionRow;
  const material = materialOf(db, Number(item.material_id))!;
  const identity = db.prepare('SELECT * FROM md_erp_identity WHERE id = ?')
    .get(Number(context.erpIdentityId)) as LegacyFirstResolved['identity'];
  const binding = db.prepare('SELECT * FROM md_erp_binding WHERE id = ?')
    .get(Number(context.bindingId)) as LegacyFirstResolved['binding'];
  const usage = resolveCodeUsage({
    financialCategory: revision.financial_category,
    maturity: revision.maturity,
    erpCode: context.erpCode,
  });
  if (!usage.ok) throw AppError.conflict(usage.reason);
  const asset = (db.prepare('SELECT is_fixed_asset FROM md_material WHERE id = ?')
    .get(Number(item.material_id)) as { is_fixed_asset: number | null }).is_fixed_asset;
  const built = buildOrgCells({
    mat_code: context.erpCode, name: erpDisplayName(String(item.mat_name), usage.usage),
    unit: revision.unit || null, sup_type: revision.supply, is_fixed_asset: asset,
    financial_category: usage.financialCategory, line_label: `「${String(item.mat_name)}」`,
  });
  return {
    context: { ...context, actions: { canConfirm: true } },
    revision, material, identity, binding, usage, built,
  };
}

export function listLegacyFirstQueue(db: Db, actor: Actor): LegacyFirstQueueItem[] {
  const permitted = hasErpConfirmRole(db, actor.userId);
  const rows = db.prepare(`
    SELECT i.*, r.request_no, m.mat_name, m.plm_no
      FROM md_release_request_item i
      JOIN md_release_request r ON r.id = i.request_id
      JOIN md_material m ON m.id = i.material_id
      JOIN md_material_revision rev ON rev.id = i.revision_id
     WHERE i.status = 'approved' AND COALESCE(i.flow_kind, 'first') = 'first'
       AND rev.status = 'frozen' AND rev.source_revision_id IS NULL
       AND EXISTS (
         SELECT 1 FROM md_erp_identity ei
          WHERE ei.material_id = i.material_id AND ei.source = 'legacy'
       )
     ORDER BY i.approved_at, i.id
  `).all() as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const item = mustItem(db, Number(row.id));
    const context = legacyFirstContextOf(db, item);
    return {
      ...context,
      actions: { canConfirm: permitted && context.actions.canConfirm },
    };
  });
}

 
export function publishLegacyFirst(
  db: Db, actor: Actor, itemId: number, basisInput: string,
): PublishOutcome & { basis: string } {
  const item = mustItem(db, itemId);
  if (String(item.status) === 'published') {
    const existing = publishRecordOf(db, itemId);
    if (existing) {
      const mapping = db.prepare('SELECT mapping_json FROM md_release_publish WHERE item_id = ?')
        .get(itemId) as { mapping_json: string } | undefined;
      let basis = '';
      try {
        basis = String((JSON.parse(String(mapping && mapping.mapping_json || '{}')) as { basis?: string }).basis ?? '');
      } catch {
        basis = '';
      }
      return {
        ...existing, requestClosed: isRequestClosed(db, Number(item.request_id)),
        siblingStatus: siblingStatuses(db, itemId, Number(item.request_id)),
        alreadyPublished: true, nextStep: doneStepOf(existing.revisionLabel, existing.erpCode), basis,
      };
    }
    throw AppError.conflict('条目显示已发布，但找不到发布事实（数据不一致）：请人工核对，不要重复发布');
  }
  const basis = String(basisInput ?? '').trim();
  if (basis.length < 4) throw AppError.badRequest('核对依据至少 4 个字：写清来源批次/文件及人工对照结果');
  if (basis.length > 500) throw AppError.badRequest('核对依据最多 500 字');
  assertDependenciesPublished(db, itemId, '存量首发核原码', viewerVisibility(db, actor));
  const resolved = resolvedLegacyFirst(db, item);
  const { context, revision, material, identity, binding, usage, built } = resolved;
  const at = new Date().toISOString();
  const label = context.nextLabel;
  const categoryCode = 'legacy-existing';
  const categoryName = '存量 ERP 已有（PLM 首发不重建组织表）';
  const mapping = built.cells;
  const sourceDigest = sha256(JSON.stringify({
    kind: 'legacy-first-reuse/v1', frozenDigest: revision.frozen_digest,
    identityId: identity.id, erpCode: context.erpCode, bindingId: binding.id,
    bindingEvidenceRef: binding.evidence_ref, codeUsage: usage.usage,
    basis, materialId: item.material_id, revisionId: revision.id,
  }));
  const bindingPurpose = bindingPurposeOfUsage(usage.usage);

  try {
    db.transaction(() => {
      const racedBatch = db.prepare(`
        SELECT b.batch_no
          FROM md_erp_batch_item bi
          JOIN md_erp_batch b ON b.id = bi.batch_id
         WHERE bi.release_item_id = ?
         LIMIT 1
      `).get(itemId) as { batch_no: string } | undefined;
      if (racedBatch) {
        throw AppError.conflict(`该条已在普通 ERP 组批 ${racedBatch.batch_no} 中，本次存量首发未写入`);
      }
      const itemUpdated = db.prepare(`
        UPDATE md_release_request_item
           SET status = 'published', published_at = ?, published_by = ?, published_by_name = ?, last_event_at = ?
         WHERE id = ? AND status = 'approved'
      `).run(at, actor.userId, actor.username, at, itemId);
      if (Number(itemUpdated.changes) !== 1) throw AppError.conflict('RETRY_STATUS');

      const revisionUpdated = db.prepare(`
        UPDATE md_material_revision
           SET status = 'published', revision_label = ?, published_by = ?, published_at = ?,
               updated_at = ?, lock_version = lock_version + 1
         WHERE id = ? AND status = 'frozen'
      `).run(label, actor.username, at, at, Number(revision.id));
      if (Number(revisionUpdated.changes) !== 1) throw AppError.conflict('RETRY_STATUS');

      const pointer = db.prepare(`
        UPDATE md_material_pointer
           SET current_published_revision_id = ?, current_draft_revision_id = NULL, updated_at = ?
         WHERE material_id = ?
      `).run(Number(revision.id), at, Number(item.material_id));
      if (Number(pointer.changes) === 0) {
        db.prepare(`
          INSERT INTO md_material_pointer
            (material_id, current_published_revision_id, current_draft_revision_id, updated_at)
          VALUES (?, ?, NULL, ?)
        `).run(Number(item.material_id), Number(revision.id), at);
      }
      db.prepare("UPDATE md_material SET status = 'published', updated_at = ? WHERE id = ?")
        .run(at, Number(item.material_id));

      db.prepare(`
        INSERT INTO md_release_publish (
          item_id, request_id, request_no, material_id, revision_id, plm_no, revision_label, erp_name,
          erp_code, erp_material_attr, erp_material_type, erp_category_code, erp_category_name,
          inventory_class_code, inventory_class_name, business_attr_code, business_attr_name,
          unit_code, org_code, batch_id, batch_no, org_file, org_sha256, mapping_json, source_digest,
          confirmed_by, confirmed_by_name, confirmed_at,
          supply_attribute, code_usage, code_usage_label, code_usage_basis, code_prefix_expected,
          maturity, financial_category
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        itemId, Number(item.request_id), String(item.request_no), Number(item.material_id),
        Number(revision.id), String(material.plm_no ?? item.plm_no), label,
        erpDisplayName(String(item.mat_name), usage.usage),
        context.erpCode, built.attribute, mapping[5] ?? built.attribute,
        categoryCode, categoryName, mapping[10] ?? '', mapping[11] ?? '',
        mapping[8] ?? '', mapping[9] ?? '', revision.unit, 'legacy-existing',
        0, '存量 ERP 原码（非新建批次）', null, null,
        JSON.stringify({
          kind: 'legacy-first-reuse/v1',
          identityId: identity.id, identitySource: identity.source,
          bindingId: binding.id, bindingEvidenceRef: binding.evidence_ref,
          sourceDigest, basis, codeUsage: usage.usage,
          note: '核已有 ERP 原码与用途规则后首发 A010；不调用首码/组批，不重建组织表',
        }),
        sourceDigest, actor.userId, actor.username, at,
        built.attribute, usage.usage, usage.label, usage.basis, usage.expectedPrefix,
        usage.maturity, usage.financialCategory,
      );

      const identityUpdated = db.prepare(`
        UPDATE md_erp_identity SET code_usage = ?, updated_at = ?
         WHERE id = ? AND (code_usage IS NULL OR code_usage = ?)
      `).run(usage.usage, at, Number(identity.id), usage.usage);
      if (Number(identityUpdated.changes) !== 1) {
        throw AppError.conflict('ERP 身份用途已在另一窗口变化，本次未写入；请刷新后重新核对');
      }
      const oldBinding = db.prepare(`
        UPDATE md_erp_binding SET status = 'history', valid_to = ?
         WHERE id = ? AND status = 'current' AND valid_to IS NULL
      `).run(at, Number(binding.id));
      if (Number(oldBinding.changes) !== 1) throw AppError.conflict('RETRY_STATUS');
      db.prepare(`
        INSERT INTO md_erp_binding
          (erp_identity_id, material_id, revision_id, purpose, valid_from, valid_to,
           status, evidence_ref, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, NULL, 'current', ?, ?, ?)
      `).run(
        Number(identity.id), Number(item.material_id), Number(revision.id), bindingPurpose,
        at, `legacy-first:${String(item.request_no)};source:${String(binding.evidence_ref)}`,
        actor.username, at,
      );

      db.prepare(`
        INSERT INTO md_release_item_event
          (item_id, request_id, revision_id, action, actor_id, actor_name, comment, digest, at)
        VALUES (?, ?, ?, 'publish', ?, ?, ?, ?, ?)
      `).run(
        itemId, Number(item.request_id), Number(revision.id), actor.userId, actor.username,
        `存量首发核原码 ${context.erpCode}（${usage.label}）；来源 ${binding.evidence_ref}；依据：${basis}`,
        sourceDigest, at,
      );

      const open = db.prepare(`
        SELECT COUNT(*) AS c FROM md_release_request_item
         WHERE request_id = ? AND status <> 'published'
      `).get(Number(item.request_id)) as { c: number };
      if (Number(open.c) === 0) {
        db.prepare("UPDATE md_release_request SET status = 'closed', closed_at = ? WHERE id = ? AND status = 'open'")
          .run(at, Number(item.request_id));
      }
    }).immediate();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('RETRY_STATUS')
      || /UNIQUE constraint failed: md_release_publish\.(item_id|revision_id)/i.test(message)) {
      const fresh = mustItem(db, itemId);
      const existing = publishRecordOf(db, itemId);
      if (String(fresh.status) === 'published' && existing) {
        return {
          ...existing, requestClosed: isRequestClosed(db, Number(fresh.request_id)),
          siblingStatus: siblingStatuses(db, itemId, Number(fresh.request_id)),
          alreadyPublished: true, nextStep: doneStepOf(existing.revisionLabel, existing.erpCode), basis,
        };
      }
      throw AppError.conflict('这一颗在同一时刻被另一个窗口处理过，本次未写入；请刷新后核对');
    }
    throw error;
  }

  const record = publishRecordOf(db, itemId);
  if (!record) throw AppError.conflict('发布已写入但读取发布事实失败，请刷新核对');
  return {
    ...record, requestClosed: isRequestClosed(db, Number(item.request_id)),
    siblingStatus: siblingStatuses(db, itemId, Number(item.request_id)),
    alreadyPublished: false, nextStep: doneStepOf(record.revisionLabel, record.erpCode), basis,
  };
}

 
export function publishItem(db: Db, actor: Actor, itemId: number, comment?: string | null): PublishOutcome {
  const item = mustItem(db, itemId);

  if (String(item.status) === 'published') {
    const existing = publishRecordOf(db, itemId);
    if (existing) {
      return { ...existing, requestClosed: isRequestClosed(db, Number(item.request_id)), siblingStatus: siblingStatuses(db, itemId, item.request_id), alreadyPublished: true, nextStep: doneStepOf(existing.revisionLabel, existing.erpCode) };
    }
    throw AppError.conflict('条目显示已发布，但找不到对应的发布记录（数据不一致）：请人工核对，不要重复发布');
  }

  assertDependenciesPublished(db, itemId, '确认发布', viewerVisibility(db, actor));
  const plan = planPublish(db, item);
  if (plan.kind === 'blocked') throw AppError.conflict(plan.reason);

  const at = new Date().toISOString();
  const note = comment === undefined || comment === null ? null : String(comment).trim().slice(0, 500) || null;
  const label = plan.revisionLabel;

  try {
    db.transaction(() => {
      // 1) 条目：只有 approved 才能被这一次点击改成 published（并发仲裁点）
      const itemUpdated = db.prepare(`
        UPDATE md_release_request_item
           SET status = 'published', published_at = ?, published_by = ?, published_by_name = ?, last_event_at = ?
         WHERE id = ? AND status = 'approved'
      `).run(at, actor.userId, actor.username, at, itemId);
      if (Number(itemUpdated.changes) !== 1) throw AppError.conflict('RETRY_STATUS');

      // 2) 版本：frozen → published，同时落 A 标签（CHECK 要求两者同时存在）
      const revisionUpdated = db.prepare(`
        UPDATE md_material_revision
           SET status = 'published', revision_label = ?, published_by = ?, published_at = ?,
               updated_at = ?, lock_version = lock_version + 1
         WHERE id = ? AND status = 'frozen'
      `).run(label, actor.username, at, at, Number(item.revision_id));
      if (Number(revisionUpdated.changes) !== 1) throw AppError.conflict('RETRY_STATUS');

      // 3) 指针：已发布指针指向这一版，草稿指针清空（它已不再是草稿）
      const pointer = db.prepare('UPDATE md_material_pointer SET current_published_revision_id = ?, current_draft_revision_id = NULL, updated_at = ? WHERE material_id = ?')
        .run(Number(item.revision_id), at, Number(item.material_id));
      if (Number(pointer.changes) === 0) {
        db.prepare('INSERT INTO md_material_pointer (material_id, current_published_revision_id, current_draft_revision_id, updated_at) VALUES (?, ?, NULL, ?)')
          .run(Number(item.material_id), Number(item.revision_id), at);
      }

      // 4) 物料主档：草稿态 → 已发布（已在其它状态的保持原样，不覆盖）
      db.prepare("UPDATE md_material SET status = 'published', updated_at = ? WHERE id = ? AND status = 'draft'")
        .run(at, Number(item.material_id));

      // 5) 不可变发布事实
      db.prepare(`
        INSERT INTO md_release_publish (
          item_id, request_id, request_no, material_id, revision_id, plm_no, revision_label, erp_name,
          erp_code, erp_material_attr, erp_material_type, erp_category_code, erp_category_name,
          inventory_class_code, inventory_class_name, business_attr_code, business_attr_name,
          unit_code, org_code, batch_id, batch_no, org_file, org_sha256, mapping_json, source_digest,
          confirmed_by, confirmed_by_name, confirmed_at,
          supply_attribute, code_usage, code_usage_label, code_usage_basis, code_prefix_expected,
          maturity, financial_category
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        itemId, Number(item.request_id), String(item.request_no), Number(item.material_id),
        Number(item.revision_id), String(item.plm_no), label, plan.mapping.erpName,
        plan.erpCode, plan.mapping.attribute, plan.mapping.materialType,
        plan.mapping.categoryCode, plan.mapping.categoryName,
        plan.mapping.inventoryClassCode, plan.mapping.inventoryClassName,
        plan.mapping.businessAttrCode, plan.mapping.businessAttrName,
        plan.mapping.unitCode, plan.mapping.cells[1] ?? '101',
        plan.batch.id, plan.batch.batchNo, plan.batch.orgFile, plan.batch.orgSha256,
        JSON.stringify(plan.mapping.cells), plan.snapshotDigest,
        actor.userId, actor.username, at,
        plan.mapping.attribute, plan.mapping.codeUsage, plan.mapping.codeUsageLabel,
        plan.mapping.codeUsageBasis, plan.mapping.expectedPrefix,
        plan.mapping.maturity, plan.mapping.financialCategory,
      );

       
      // 与升版发布、单层清单共用同一张归一表（shared/erp-purpose.ts）：
      // validation/verify/trial → validation；production/formal/single → production；
      // legacy 保持 legacy。不能在这里另写条件，否则首发与升版会再次分叉（D1）。
      const bindingPurpose = bindingPurposeOfUsage(plan.mapping.codeUsage);
      let identity = db.prepare('SELECT id, material_id FROM md_erp_identity WHERE erp_code = ?')
        .get(plan.erpCode) as { id: number; material_id: number } | undefined;
      if (identity && Number(identity.material_id) !== Number(item.material_id)) {
        throw AppError.conflict(
          `ERP 码 ${plan.erpCode} 已属于其它物料（#${identity.material_id}），本次发布未写入；请核对 ERP 发号结果`,
        );
      }
      if (!identity) {
        const identityId = Number(db.prepare(`
          INSERT INTO md_erp_identity (material_id, erp_code, financial_category, status, source, code_usage, created_at, updated_at)
          VALUES (?, ?, ?, 'active', 'manual_excel', ?, ?, ?)
        `).run(
          Number(item.material_id), plan.erpCode, Number(plan.mapping.financialCategory),
          plan.mapping.codeUsage ?? null, at, at,
        ).lastInsertRowid);
        identity = { id: identityId, material_id: Number(item.material_id) };
      }
      db.prepare(`UPDATE md_erp_binding SET status = 'history', valid_to = ?
          WHERE erp_identity_id = ? AND status = 'current' AND valid_to IS NULL`).run(at, Number(identity.id));
      db.prepare(`
        INSERT INTO md_erp_binding
          (erp_identity_id, material_id, revision_id, purpose, valid_from, valid_to, status, evidence_ref, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, NULL, 'current', ?, ?, ?)
      `).run(
        Number(identity.id), Number(item.material_id), Number(item.revision_id),
        bindingPurpose, at, `release:${label}`, actor.username, at,
      );

      db.prepare(`
        INSERT INTO md_release_item_event (item_id, request_id, revision_id, action, actor_id, actor_name, comment, digest, at)
        VALUES (?, ?, ?, 'publish', ?, ?, ?, ?, ?)
      `).run(itemId, item.request_id, item.revision_id, actor.userId, actor.username,
        note ?? `确认 ERP 审核完成，发布 ${label}`, plan.snapshotDigest, at);

      // 6) 申请头：只有所有条目都发布/终态才结单
      const open = db.prepare("SELECT COUNT(*) AS c FROM md_release_request_item WHERE request_id = ? AND status <> 'published'")
        .get(item.request_id) as { c: number };
      if (Number(open.c) === 0) {
        db.prepare("UPDATE md_release_request SET status = 'closed', closed_at = ? WHERE id = ? AND status = 'open'")
          .run(at, item.request_id);
      }
    }).immediate();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('RETRY_STATUS')
      || /UNIQUE constraint failed: md_release_publish\.(item_id|revision_id)/i.test(message)) {
      // 另一个窗口/上一次点击已经办成了：重查后按幂等返回，不再写入第二条
      const fresh = mustItem(db, itemId);
      const existing = publishRecordOf(db, itemId);
      if (String(fresh.status) === 'published' && existing) {
        return {
          ...existing,
          requestClosed: isRequestClosed(db, Number(fresh.request_id)),
          siblingStatus: siblingStatuses(db, itemId, fresh.request_id),
          alreadyPublished: true,
          nextStep: doneStepOf(existing.revisionLabel, existing.erpCode),
        };
      }
      throw AppError.conflict('这一颗在同一时刻被另一个窗口处理过，本次未写入；请刷新后核对状态再操作');
    }
    throw error;
  }

  const record = publishRecordOf(db, itemId);
  if (!record) throw AppError.conflict('发布已写入但读取发布记录失败，请刷新核对');
  return {
    ...record,
    requestClosed: isRequestClosed(db, Number(item.request_id)),
    siblingStatus: siblingStatuses(db, itemId, item.request_id),
    alreadyPublished: false,
    nextStep: doneStepOf(record.revisionLabel, record.erpCode),
  };
}

function siblingStatuses(db: Db, itemId: number, requestId: number): string[] {
  const rows = db.prepare('SELECT status FROM md_release_request_item WHERE request_id = ? AND id <> ? ORDER BY id')
    .all(requestId, itemId) as Array<{ status: string }>;
  return rows.map((row) => row.status);
}

function isRequestClosed(db: Db, requestId: number): boolean {
  const row = db.prepare('SELECT status FROM md_release_request WHERE id = ?').get(requestId) as { status: string } | undefined;
  return String(row?.status ?? '') === 'closed';
}

/**
 * 物料管理员的发布待办：已审通过、批次组织表已生成、编码与资产齐备的条目。
 *
 * `notReady` 只用来**解释**为什么某颗还没出现在可发布清单里，不含任何可执行动作；
 * 缺件、缺组织表、缺资产都在这里说清，避免"按钮点了才报错"。
 */
export function listPublishQueue(db: Db) {
  const rows = db.prepare(`
    ${ITEM_SELECT}
     WHERE i.status = 'approved' AND COALESCE(i.flow_kind, 'first') = 'first'
     ORDER BY i.id
  `).all() as Array<Record<string, unknown>>;
  const ready: Array<{
    itemId: number; requestNo: string; name: string; plmNo: string; submitCount: number;
    erpCode: string; batchId: number; batchNo: string; orgFile: string | null;
    /** ERP 显示名（5/10 类带试制/正式后缀） */
    erpName: string;
     
    financialCategory: number; maturity: string | null;
    /** 供应属性（自制/外购/委外） */
    supplyAttribute: string;
    /** 兼容字段：与 supplyAttribute 同值 */
    materialAttr: string;
    /** 料号用途（MATURITY-01） */
    codeUsage: string; codeUsageLabel: string; codeUsageBasis: string;
    materialType: string; inventoryClass: string;
    categoryCode: string; categoryName: string; nextLabel: string; approvedAt: string | null;
  }> = [];
  const notReady: Array<{ itemId: number; name: string; reason: string }> = [];
  for (const row of rows) {
    const item = mustItem(db, Number(row.id));
    const plan = planPublish(db, item);
    if (plan.kind === 'blocked') {
      notReady.push({ itemId: Number(row.id), name: String(row.mat_name), reason: plan.reason });
      continue;
    }
    ready.push({
      itemId: Number(row.id),
      requestNo: String(row.request_no),
      name: String(row.mat_name),
      plmNo: String(item.plm_no),
      submitCount: Number(item.submit_count),
      erpCode: plan.erpCode,
      erpName: plan.mapping.erpName,
      financialCategory: plan.mapping.financialCategory,
      maturity: plan.mapping.maturity,
      batchId: plan.batch.id,
      batchNo: plan.batch.batchNo,
      orgFile: plan.batch.orgFile,
      supplyAttribute: plan.mapping.attribute,
      materialAttr: plan.mapping.attribute,
      codeUsage: plan.mapping.codeUsage,
      codeUsageLabel: plan.mapping.codeUsageLabel,
      codeUsageBasis: plan.mapping.codeUsageBasis,
      materialType: plan.mapping.materialType,
      inventoryClass: `${plan.mapping.inventoryClassCode} ${plan.mapping.inventoryClassName}`,
      categoryCode: plan.mapping.categoryCode,
      categoryName: plan.mapping.categoryName,
      nextLabel: plan.revisionLabel,
      approvedAt: (row.approved_at as string | null) ?? null,
    });
  }
  return { ready, notReady };
}

/** 被退回的条目：补齐后重新提交（沿用原申请与历史） */
export function resubmit(db: Db, actor: Actor, itemId: number, storage: StorageDirs, comment?: string | null): { itemId: number; status: string; digest: string; submitCount: number } {
  const item = mustItem(db, itemId);
  if (String(item.status) !== 'returned') throw AppError.conflict(`该条目当前是 ${item.status}，只有被退回的条目可以重提`);
  const material = materialOf(db, Number(item.material_id));
  if (!material || material.deleted_at) throw AppError.notFound('物料不存在或已删除');
  const revision = draftOf(db, Number(item.material_id));
  if (!revision || Number(revision.id) !== Number(item.revision_id)) {
    throw AppError.conflict('该物料的当前草稿已变化，请刷新后按最新草稿重新发起');
  }
  if (maintainerOf(db, Number(item.material_id)) !== actor.username) throw AppError.forbidden('只有当前维护人可以重新提交；移交需由有交接权的人办理');
  if (revision.status !== 'draft') throw AppError.conflict(`版本状态是 ${revision.status}，不能重提`);
   
  {
    const limit = versionLimitOf(db, Number(item.material_id));
    if (limit.reached) {
      throw AppError.conflict(limit.message ?? '该物料已达版本上限 A990：不能继续提交', [
        { field: `material:${material.id}`, message: `${material.plm_no ?? ''} ${material.mat_name}：已达版本上限 A990，请联系管理员制定后续规则` },
      ]);
    }
  }
   
  {
    const pendingMaturity = pendingMaturityOf(db, Number(item.material_id));
    if (pendingMaturity) {
      throw AppError.conflict(pendingMaturityMessage(pendingMaturity), [
        {
          field: `material:${material.id}`,
          message: `${material.plm_no ?? ''} ${material.mat_name}：在途成熟度申请 ${pendingMaturity.requestNo} 未办结`,
        },
      ]);
    }
  }
  /**
   * step3：改 ERP 输出的升版可以重提。重提后仍先走 NPI 审核，
   * 审过再按实际差异分流到"核原码"；旧的核对记录已在退回时作废，必须重新核对。
   * 这里不再按差异拒绝——否则被管理员退回的条目永远提不回来。
   */

  const purchase = areaFiles(db, Number(revision.id), 'purchase');
  if (purchase.length === 0) {
    throw AppError.conflict('采购资料仍为空：请先在物料文件夹的「采购资料」区补齐，再重新提交', [
      { field: `material:${material.id}`, message: `${material.plm_no ?? ''} ${material.mat_name}：采购资料区没有文件` },
    ]);
  }
   
  const issues = purchaseIssuesOf(db, storage, Number(revision.id));
  if (issues.length > 0) {
    throw AppError.conflict(`采购资料里有 ${issues.length} 份不能作为送审依据，本次未重提，版本仍是草稿`, issues.map((issue) => ({
      field: `file:${issue.id}`,
      message: `${material.plm_no ?? ''} ${material.mat_name}：${issue.name} ${issue.reason}`,
    })));
  }

  /**
   * 首审人先定、再冻结（G1）。原办理人停用/撤权时改派；无人合格就整批不动。
   */
  const previousId = item.approver_user_id === null || item.approver_user_id === undefined ? null : Number(item.approver_user_id);
  const approver = previousId !== null && isQualifiedApprover(db, previousId, actor.userId)
    ? { id: previousId, name: String(item.approver_name ?? '') }
    : resolveApprover(db, actor.userId);
  if (!approver) {
    throw AppError.conflict('没有可接单的首审人，本次未重提，版本仍是草稿', [
      { field: 'approver', message: approverShortfallOf(db, actor.userId) ?? '除申请人外没有其他持有审批权的账号' },
    ]);
  }

  /**
   * 联合申请重提（复核项 4）：
   * - 先把当前草稿 BOM 按确切子件版本重建成依赖（不在本申请里的草稿子件逐颗点名拒绝）；
   * - 六项检查用这份"本批允许集合"跑，避免把同批草稿子件误判成未发布；
   * - 子件是否已发布**不在重提这一步拦**：重提只是重新冻结、回到审批；
   *   真正的放行闸门在审批/ERP 确认/发布三个出口（`assertDependenciesPublished`），
   *   否则父件被退回后必须等子件全发布才能重提，联合申请就退化成串行。
   */
  const requestFlow = db.prepare('SELECT flow_kind FROM md_release_request WHERE id = ?')
    .get(Number(item.request_id)) as { flow_kind: string } | undefined;
  const isJoint = requestFlow?.flow_kind === 'joint';
  const at = new Date().toISOString();

  /**
   * 一致性（复核新段）：依赖重建、快照生成、冻结、条目更新**都在同一个写事务里**。
   * 退回后 BOM 仍可编辑；若先在外面算快照、再在事务里写依赖，
   * 两步之间的改动会让"快照里的 BOM"与"依赖表里的边"不是同一份。
   */
  const result = db.transaction(() => {
    let jointPlan: { rows: JointResubmitDep[]; allowed: Set<number> } | null = null;
    if (isJoint) {
      jointPlan = jointResubmitDeps(db, item);
      const jointIssues = bomRuleIssuesOfRevision(db, Number(item.material_id), Number(revision.id), {
        allowedDraftRevisionIds: jointPlan.allowed,
        canSeeMaterial: viewerVisibility(db, actor),
      });
      if (jointIssues.length > 0) {
        const shown = jointIssues.slice(0, 3).map(describeBomRuleIssue);
        throw AppError.conflict(
          `BOM 六项检查仍有 ${jointIssues.length} 项未通过，本次未重提：${shown.join('；')}`,
          jointIssues.map((issue) => ({ field: `bom:${issue.lineId}`, message: describeBomRuleIssue(issue) })),
        );
      }
    }
    // 快照与依赖取同一时刻的 BOM/资料；任何异常都整批回滚
    const freshIssues = purchaseIssuesOf(db, storage, Number(revision.id));
    if (freshIssues.length > 0) {
      throw AppError.conflict(`采购资料里有 ${freshIssues.length} 份不能作为送审依据，本次未重提，版本仍是草稿`, freshIssues.map((issue) => ({
        field: `file:${issue.id}`,
        message: `${material.plm_no ?? ''} ${material.mat_name}：${issue.name} ${issue.reason}`,
      })));
    }
    const snapshot = buildSnapshot(db, actor, material, revision, at, freshIssues);
    if (jointPlan) applyJointResubmit(db, item, jointPlan.rows, at);
    const digest = freezeRevision(db, material, revision, snapshot, at);
    const seq = Number(item.submit_count) + 1;

    const updated = db.prepare(`
      UPDATE md_release_request_item
         SET status = 'resubmitted', snapshot_json = ?, frozen_digest = ?,
             submit_count = ?, last_event_at = ?, approver_user_id = ?, approver_name = ?
       WHERE id = ? AND status = 'returned'
    `).run(JSON.stringify(snapshot), digest, seq, at, approver.id, approver.name, itemId);
    if (Number(updated.changes) !== 1) {
      throw AppError.conflict('该条目状态已变化（可能已被重提或关闭），本次未写入');
    }

    recordSubmission(db, itemId, seq, actor, snapshot, digest, at);
    db.prepare(`
      INSERT INTO md_release_item_event (item_id, request_id, revision_id, action, actor_id, actor_name, comment, digest, at)
      VALUES (?, ?, ?, 'resubmit', ?, ?, ?, ?, ?)
    `).run(itemId, item.request_id, item.revision_id, actor.userId, actor.username, comment ?? null, digest, at);

    return { itemId, status: 'resubmitted', digest, submitCount: seq };
  }).immediate();

  return result;
}

/**
 * 界面可见的快照文件：比内部快照多三件事。
 *
 * - `index`：合并列表（研发在前、采购在后）里的位置。按次取件端点用它定位，
 *   界面**不要自己重算顺序**——序号一旦两边算法不同，就会取到另一份文件。
 * - `downloadable` / `downloadIssue`：这份快照能不能按历史取件。
 *   旧快照没有保存内容定位（`storedName`），只能明确告诉人"取不到、为什么"，
 *   绝不能退回去拿现行同名文件冒充历史件。
 */
export type AreaFilePublic = AreaFileSnapshot & {
  index: number;
  downloadable: boolean;
  downloadIssue: string | null;
};

export type PublicFreezeSnapshot = Omit<FreezeSnapshot, 'rdFiles' | 'purchaseFiles'> & {
  rdFiles: AreaFilePublic[];
  purchaseFiles: AreaFilePublic[];
};

type SubmissionView = {
  seq: number;
  digest: string;
  rdFiles: number;
  purchaseFiles: number;
  bomLines: number;
  submittedBy: string;
  at: string;
  snapshot: PublicFreezeSnapshot | null;
};

type ItemView = {
  itemId: number; materialId: number; plmNo: string | null; name: string;
  revisionId: number; revisionLabel: string | null; revisionStatus: string | null;
  maturity: string | null; status: string;
  frozenDigest: string; submitCount: number; submittedAt: string; lastEventAt: string;
  returnedAt: string | null; returnedBy: string | null; returnReason: string | null;
  approverId: number | null; approverName: string | null;
  snapshot: PublicFreezeSnapshot | null;
  /** 每次提交/重提的独立依据（旧数据可能只有一条或没有，界面按"可证实的"展示） */
  submissions: SubmissionView[];
  events: Array<{ action: string; actor: string; comment: string | null; at: string; digest: string | null }>;
  /** 发布事实（A 标签、ERP 编码与用途映射、来源批次、确认人）；未发布为 null */
  publish: PublishRecordView | null;
  /** 本颗当前的下一步（已发布=已办结；退回=重提；在审=审批通过后的下游） */
  nextStep: NextStep | null;
  /** 本条的流程类型（联合申请里逐条不同） */
  flowKind: 'first' | 'revision';
  /** 联合申请角色：根=父件；component=子件；普通单料为 null */
  jointRole: 'root' | 'component' | null;
  /** 直接依赖（联合申请）：未发布子件会阻断审批/发布 */
  dependencies: { blocked: boolean; waiting: DependencyWaitItem[]; reason: string | null };
};

export type { PublishRecordView as ReleasePublishRecord };

/**
 * 对外投影：快照里的 `storedName` 是服务端内部字段，**不返回给界面**。
 * 历史下载走服务端端点，由服务端自己按快照取存储键，界面只需要"第几个 + 能不能取"。
 */
function publicSnapshot(snapshot: FreezeSnapshot | null, fileRole: string): PublicFreezeSnapshot | null {
  if (!snapshot) return null;
  const strip = (files: AreaFileSnapshot[], offset: number, originalClass: 'rd' | 'ordinary'): AreaFilePublic[] => files.map((file, position) => {
    const { storedName, ...rest } = file;
    const authorized = mayReadOriginal(fileRole, originalClass);
    const downloadable = Boolean(storedName) && authorized;
    return {
      ...rest,
      index: offset + position,
      downloadable,
      downloadIssue: downloadable ? null : !authorized ? '当前岗位无权下载此原件' : '这份快照生成于旧版本，没有记录内容定位，无法按历史取件；请到资料区核对现行文件',
    };
  });
  const rd = snapshot.rdFiles ?? [];
  const purchase = snapshot.purchaseFiles ?? [];
  return {
    ...snapshot,
    rdFiles: strip(rd, 0, 'rd'),
    purchaseFiles: strip(purchase, rd.length, 'ordinary'),
  };
}

function itemView(db: Db, row: Record<string, unknown>, fileRole: string, canSee?: (materialId: number) => boolean): ItemView {
  const events = db.prepare(`
    SELECT action, actor_name, comment, at, digest FROM md_release_item_event
     WHERE item_id = ? ORDER BY id
  `).all(row.id) as Array<{ action: string; actor_name: string; comment: string | null; at: string; digest: string | null }>;
  const submissionRows = db.prepare(`
    SELECT seq, digest, rd_files, purchase_files, bom_lines, submitted_by_name, at, snapshot_json
      FROM md_release_submission WHERE item_id = ? ORDER BY seq
  `).all(row.id) as Array<Record<string, unknown>>;
  const parse = (text: unknown): FreezeSnapshot | null => {
    try { return JSON.parse(String(text)) as FreezeSnapshot; } catch { return null; }
  };
   
  const publish = publishRecordOf(db, Number(row.id));
  const submissions: SubmissionView[] = submissionRows.map((item) => ({
    seq: Number(item.seq), digest: String(item.digest),
    rdFiles: Number(item.rd_files), purchaseFiles: Number(item.purchase_files), bomLines: Number(item.bom_lines),
    submittedBy: String(item.submitted_by_name), at: String(item.at), snapshot: publicSnapshot(parse(item.snapshot_json), fileRole),
  }));
  const revision = db.prepare('SELECT * FROM md_material_revision WHERE id = ?')
    .get(Number(row.revision_id)) as RevisionRow | undefined;
  const flowKind = itemFlowKindOf(db, row);
  const waits = dependencyWaitsOf(db, Number(row.id), canSee);
  const status = String(row.status);
  const extraReview = ['submitted','resubmitted'].includes(status) ? nativeReview(db,'release',Number(row.id)) : null;
  let nextStep: NextStep | null = null;
  if (extraReview && !extraReview.returned) {
    nextStep = {kind:'blocked',roleLabel:extraReview.roleName,action:extraReview.name,detail:'流程中心等待'+extraReview.roleName+'办理「'+extraReview.name+'」',versionLabel:revision?.revision_label??null,versionText:revision?.revision_label??'冻结版本'};
  } else if (status === 'published') {
    nextStep = doneStepOf(publish?.revisionLabel ?? String(row.revision_label ?? '已发布'), publish?.erpCode ?? null);
  } else if (status === 'returned') {
    nextStep = resubmitStepOf(db, Number(row.material_id));
  } else if (['submitted', 'resubmitted', 'approved'].includes(status) && revision) {
    const diffs = flowKind === 'revision' && revision.source_revision_id !== null && revision.source_revision_id !== undefined
      ? erpDifferencesOf(db, revision) : [];
    const sourceFact = revision.source_revision_id !== null && revision.source_revision_id !== undefined
      ? db.prepare('SELECT erp_code FROM md_release_publish WHERE material_id=? AND revision_id=? ORDER BY id DESC LIMIT 1')
        .get(Number(row.material_id), Number(revision.source_revision_id)) as { erp_code: string | null } | undefined
      : undefined;
    nextStep = downstreamStepOf(db, Number(row.material_id), {
      flowKind, hasErpDiff: diffs.length > 0, erpCode: sourceFact?.erp_code ?? null,
      legacyOriginalCode: flowKind==='first' ? legacyOriginalCodeOf(db, Number(row.material_id)) : null,
    });
  }
  return {
    itemId: Number(row.id),
    materialId: Number(row.material_id),
    plmNo: (row.plm_no as string | null) ?? null,
    name: String(row.mat_name ?? ''),
    revisionId: Number(row.revision_id),
    revisionLabel: publish?.revisionLabel ?? parse(row.snapshot_json)?.revisionLabel ?? null,
    revisionStatus: revision?.status ?? null,
    maturity: revision?.maturity ?? null,
    status: String(row.status),
    frozenDigest: String(row.frozen_digest),
    submitCount: Number(row.submit_count),
    submittedAt: String(row.submitted_at),
    lastEventAt: String(row.last_event_at),
    returnedAt: (row.returned_at as string | null) ?? null,
    returnedBy: (row.returned_by_name as string | null) ?? null,
    returnReason: (row.return_reason as string | null) ?? null,
    approverId: row.approver_user_id === null || row.approver_user_id === undefined ? null : Number(row.approver_user_id),
    approverName: extraReview?.roleName ?? (row.approver_name as string | null) ?? null,
    snapshot: publicSnapshot(parse(row.snapshot_json), fileRole),
    publish,
    submissions,
    events: events.map((event) => ({
      action: String(event.action), actor: String(event.actor_name),
      comment: event.comment ?? null, at: String(event.at), digest: event.digest ?? null,
    })),
    nextStep,
    flowKind,
    jointRole: row.joint_role === 'root' || row.joint_role === 'component' ? row.joint_role : null,
    dependencies: {
      blocked: waits.length > 0,
      waiting: waits,
      reason: waits.length > 0
        ? `等待 ${waits.length} 个直接子件正式发布：${waits.map((wait) => `${wait.plmNo ?? `#${wait.materialId}`} ${wait.name}${wait.revisionLabel ? `/${wait.revisionLabel}` : ''}`).join('、')}`
        : null,
    },
  };
}

const ITEM_SELECT = `
  SELECT i.*, r.request_no, r.flow_kind AS request_flow_kind, r.submitted_by, r.submitted_by_name, r.submitted_at AS request_submitted_at,
         m.mat_name, m.plm_no
    FROM md_release_request_item i
    JOIN md_release_request r ON r.id = i.request_id
    JOIN md_material m ON m.id = i.material_id
`;

/** 我发起的申请（含每颗的状态与历史） */
export function listMine(db: Db, actor: Actor) {
  const requests = db.prepare(`
    SELECT * FROM md_release_request WHERE submitted_by = ? ORDER BY id DESC LIMIT 50
  `).all(actor.userId) as Array<Record<string, unknown>>;
  return requests.map((request) => requestView(db, request, fileRoleCode(db, actor.userId), viewerVisibility(db, actor)));
}

function requestView(db: Db, request: Record<string, unknown>, fileRole: string, canSee?: (materialId: number) => boolean) {
  const items = db.prepare(`${ITEM_SELECT} WHERE i.request_id = ? ORDER BY i.id`).all(request.id) as Array<Record<string, unknown>>;
  const roots = db.prepare('SELECT * FROM md_release_joint_root WHERE request_id = ? ORDER BY id').all(request.id) as Array<Record<string, unknown>>;
  const dependencies = db.prepare('SELECT * FROM md_release_item_dependency WHERE request_id = ? ORDER BY id').all(request.id) as Array<Record<string, unknown>>;
  return {
    requestId: Number(request.id),
    requestNo: String(request.request_no),
    status: String(request.status),
    flowKind: String(request.flow_kind ?? 'first'),
    submittedAt: String(request.submitted_at),
    submittedBy: String(request.submitted_by_name),
    note: (request.note as string | null) ?? null,
    items: items.map((row) => itemView(db, row, fileRole, canSee)),
    joint: {
      isJoint: roots.length > 0,
      roots: roots.map((row) => ({
        itemId: Number(row.item_id), materialId: Number(row.material_id), revisionId: Number(row.revision_id),
        previewDigest: String(row.preview_digest),
        tree: (() => { try { return JSON.parse(String(row.tree_json)); } catch { return null; } })(),
        createdAt: String(row.created_at),
      })),
      dependencies,
    },
  };
}

/**
 * 待我审批：**只列登记我为当前节点办理人的在途条目**。
 *
 * 之前按"持有 material.approve"列全部在途条目，等于谁有审批权就能处理别人的节点；
 * 现在四个入口（待办、详情、审阅附件、退回）都用同一条判据：`approver_user_id = 我`。
 */
export function listAwaiting(db: Db, actor: Actor) {
  const rows = db.prepare(`${ITEM_SELECT} WHERE i.status IN ('submitted','resubmitted') AND i.approver_user_id = ?
    AND NOT EXISTS (SELECT 1 FROM fc_instance f WHERE f.business_id=i.id AND f.kind IN ('first-release','revision-release') AND f.status='pending')
    ORDER BY i.id DESC LIMIT 200`)
    .all(actor.userId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    ...itemView(db, row, fileRoleCode(db, actor.userId), viewerVisibility(db, actor)),
    requestNo: String(row.request_no),
    /** 补修1：这里以前给的是用户 id，界面显示成「提交人 3」；给姓名 */
    submittedBy: String(row.submitted_by_name ?? row.submitted_by),
  }));
}

/** 旧数据没有办理人时，管理员可以按申请号只读查看（不能代签） */
export function requestDetail(db: Db, actor: Actor, requestId: number) {
  const request = db.prepare('SELECT * FROM md_release_request WHERE id = ?').get(requestId) as Record<string, unknown> | undefined;
  if (!request) throw AppError.notFound('发布申请不存在');
  const items = db.prepare(`${ITEM_SELECT} WHERE i.request_id = ? ORDER BY i.id`).all(requestId) as Array<Record<string, unknown>>;
  const mine = Number(request.submitted_by) === actor.userId;
  const handlesAny = items.some((row) => Number(row.approver_user_id) === actor.userId);
  if (!mine && !handlesAny && !actor.isAdmin) {
    throw AppError.forbidden('只有申请人、本条当前节点审批人或管理员可以查看该申请');
  }
  return requestView(db, request, fileRoleCode(db, actor.userId), viewerVisibility(db, actor));
}

 
export function countAwaiting(db: Db, actor: Actor): number {
  const row = db.prepare("SELECT COUNT(*) AS c FROM md_release_request_item i WHERE i.status IN ('submitted','resubmitted') AND i.approver_user_id = ? AND NOT EXISTS (SELECT 1 FROM fc_instance f WHERE f.business_id=i.id AND f.kind IN ('first-release','revision-release') AND f.status='pending')")
    .get(actor.userId) as { c: number };
  return Number(row.c);
}

 
export function submissionFileForDownload(
  db: Db, actor: Actor, itemId: number, seq: number, index: number,
  storage: StorageDirs,
): { fullPath: string; name: string; revisionId: number; seq: number } {
  const item = mustItem(db, itemId);
  const applicant = Number(item.submitted_by) === actor.userId;
  const approver = item.approver_user_id !== null && item.approver_user_id !== undefined
    && Number(item.approver_user_id) === actor.userId;
  if (!applicant && !approver && !actor.isAdmin) {
    throw AppError.forbidden('只有申请人、本条当前节点审批人或管理员可以查看历史送审件');
  }

  const row = db.prepare('SELECT snapshot_json FROM md_release_submission WHERE item_id = ? AND seq = ?')
    .get(itemId, seq) as { snapshot_json: string } | undefined;
  if (!row) throw AppError.notFound('没有这次提交的记录');
  let snapshot: FreezeSnapshot;
  try { snapshot = JSON.parse(row.snapshot_json) as FreezeSnapshot; } catch { throw AppError.notFound('快照内容不可读'); }

  const files = [...(snapshot.rdFiles ?? []), ...(snapshot.purchaseFiles ?? [])];
  const file = files[Number(index)];
  if (!file) throw AppError.badRequest('文件序号超出范围');
  const originalClass = index < (snapshot.rdFiles ?? []).length ? 'rd' : 'ordinary';
  if (!mayReadOriginal(fileRoleCode(db, actor.userId), originalClass)) throw AppError.forbidden('此岗位无权下载该送审原件');
  const storedName = file.storedName;
  if (!storedName) {
    throw AppError.conflict('这份快照没有保存内容定位（旧记录），无法按历史取件；请到版本资料区查看当前文件');
  }

  const candidates = [path.join(storage.uploadDir, storedName)];
  if (storage.legacyUploadDir) candidates.push(path.join(storage.legacyUploadDir, storedName));
  const fullPath = candidates.find((candidate) => existsSync(candidate));
  if (!fullPath) throw AppError.notFound('这份历史文件的内容已不在存储中（可能已被清理），请核对回收记录');

  return { fullPath, name: file.name, revisionId: Number(item.revision_id), seq };
}


 

export type RevisionPublishResult = {
  itemId: number;
  materialId: number;
  revisionId: number;
  revisionLabel: string;
  erpCode: string;
  codeUsage: string | null;
  erpName: string | null;
  sourceRevisionId: number;
  sourceLabel: string | null;
  requestClosed: boolean;
  /** true = 这次点击之前就已经发布过（重复点击/双窗口的幂等返回），没有新建任何记录 */
  alreadyPublished: boolean;
   
  nextStep: NextStep;
};

function nextPublishLabel(db: Db, materialId: number): string {
  const limit = versionLimitOf(db, materialId);
  if (limit.reached || !limit.nextLabel) {
    throw AppError.conflict(limit.message ?? 'A 标签已到 A990：不能继续发新版本，请按版本上限规则处理');
  }
  return limit.nextLabel;
}

 

export type RecheckDiff = { field: string; label: string; from: string | null; to: string | null };

type RecheckRecord = {
  id: number; itemId: number; result: 'confirmed'; basis: string;
  erpCode: string; codeUsage: string | null; codeUsageLabel: string | null;
  erpAction: string; simulated: boolean; status: 'active' | 'void';
  checkedBy: string; checkedAt: string; voidReason: string | null;
  targetLabel: string; sourceLabel: string | null;
};

function recheckRowOf(row: Record<string, unknown>): RecheckRecord {
  return {
    id: Number(row.id), itemId: Number(row.item_id), result: 'confirmed',
    basis: String(row.basis), erpCode: String(row.erp_code),
    codeUsage: row.code_usage === null ? null : String(row.code_usage),
    codeUsageLabel: row.code_usage_label === null ? null : String(row.code_usage_label),
    erpAction: String(row.erp_action), simulated: Number(row.simulated) === 1,
    status: String(row.status) === 'void' ? 'void' : 'active',
    checkedBy: String(row.checked_by_name), checkedAt: String(row.checked_at),
    voidReason: row.void_reason === null ? null : String(row.void_reason),
    targetLabel: String(row.target_label),
    sourceLabel: row.source_label === null ? null : String(row.source_label),
  };
}

function activeRecheckOf(db: Db, itemId: number): RecheckRecord | null {
  const row = db.prepare("SELECT * FROM md_revision_erp_recheck WHERE item_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1")
    .get(itemId) as Record<string, unknown> | undefined;
  return row ? recheckRowOf(row) : null;
}

function recheckHistoryOf(db: Db, itemId: number): RecheckRecord[] {
  return (db.prepare('SELECT * FROM md_revision_erp_recheck WHERE item_id = ? ORDER BY id')
    .all(itemId) as Array<Record<string, unknown>>).map(recheckRowOf);
}

export type RecheckHistoryItem = {
  id: number; itemId: number; plmNo: string; name: string;
  erpCode: string; sourceLabel: string | null; targetLabel: string;
  basis: string; checkedBy: string; checkedAt: string;
  status: 'active' | 'void'; voidReason: string | null; simulated: boolean;
};

/**
 * 核原码历史（含已发布与已作废）。发布后条目不再出现在待办里，
 * 但核对依据必须还能查——这是"历史追溯"的可见入口，不靠翻数据库。
 */
export function listErpRecheckHistory(db: Db, limit = 20): RecheckHistoryItem[] {
  const rows = db.prepare(`
    SELECT r.*, m.plm_no, m.mat_name
      FROM md_revision_erp_recheck r
      JOIN md_material m ON m.id = r.material_id
     ORDER BY r.id DESC LIMIT ?
  `).all(limit) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: Number(row.id), itemId: Number(row.item_id), plmNo: String(row.plm_no), name: String(row.mat_name),
    erpCode: String(row.erp_code),
    sourceLabel: row.source_label === null ? null : String(row.source_label),
    targetLabel: String(row.target_label), basis: String(row.basis),
    checkedBy: String(row.checked_by_name), checkedAt: String(row.checked_at),
    status: String(row.status) === 'void' ? 'void' : 'active',
    voidReason: row.void_reason === null ? null : String(row.void_reason),
    simulated: Number(row.simulated) === 1,
  }));
}

export type RecheckQueueItem = {
  itemId: number; requestNo: string; materialId: number; plmNo: string; name: string;
  revisionId: number; sourceRevisionId: number; sourceLabel: string | null; targetLabel: string;
  erpCode: string; codeUsage: string | null; codeUsageLabel: string | null;
  erpIdentityId: number | null; identityStatus: string | null;
  maturity: string | null; financialCategory: number | null;
  diffs: RecheckDiff[];
  approvedAt: string | null; approvedBy: string | null;
  status: 'pending' | 'recorded';
  recheck: RecheckRecord | null;
  history: RecheckRecord[];
  /** 不能登记的原因（缺源发布事实/缺码等）；为空表示可登记 */
  blockedReason: string | null;
  /** 本行当前可办动作：按条目状态 + 角色权限算，不靠前端猜 */
  actions: { canRegister: boolean; canReturn: boolean; canComplete: boolean };
  /** 本颗的下一步（确认完成并发布哪个 A 号） */
  nextStep: NextStep;
};

/** 角色权限判定：与路由层同一来源，不因 isAdmin 放行。 */
function hasErpConfirmRole(db: Db, userId: number): boolean {
  const row = db.prepare(`
    SELECT 1 FROM users u
      JOIN role_permissions rp ON rp.roleId = u.roleId
      JOIN permissions p ON p.id = rp.permissionId AND p.code = 'erp.confirm'
     WHERE u.id = ? AND u.status = '启用'
  `).get(userId);
  return Boolean(row);
}

/** 一条升版条目的核原码上下文：已有码、用途、源/目标版本、旧值新值。 */
function recheckContextOf(db: Db, item: Record<string, unknown>, permitted = false): RecheckQueueItem | null {
  const revision = db.prepare('SELECT * FROM md_material_revision WHERE id = ?')
    .get(Number(item.revision_id)) as RevisionRow | undefined;
  if (!revision || revision.source_revision_id === null || revision.source_revision_id === undefined) return null;
  const diffs = erpDifferencesOf(db, revision);
  if (diffs.length === 0) return null;
  const sourceFact = db.prepare(`
    SELECT * FROM md_release_publish WHERE material_id = ? AND revision_id = ?
     ORDER BY id DESC LIMIT 1
  `).get(Number(item.material_id), Number(revision.source_revision_id)) as Record<string, unknown> | undefined;
  const erpCode = sourceFact ? String(sourceFact.erp_code ?? '').trim() : '';
  const sourceLabel = sourceFact?.revision_label === null || sourceFact?.revision_label === undefined
    ? null : String(sourceFact.revision_label);
  let targetLabel = '';
  let blockedReason: string | null = null;
  try { targetLabel = nextPublishLabel(db, Number(item.material_id)); }
  catch (error) { blockedReason = error instanceof Error ? error.message : 'A 标签已用尽'; }
  if (!sourceFact) blockedReason = '源版本没有 ERP 发布事实（编码/用途）：先补齐来源，再核原码';
  else if (!erpCode) blockedReason = '源版本发布事实没有 ERP 编码：不能核原码，也不允许另建新码';
  const identity = erpCode
    ? db.prepare('SELECT id, status FROM md_erp_identity WHERE erp_code = ?').get(erpCode) as { id: number; status: string } | undefined
    : undefined;
  const recheck = activeRecheckOf(db, Number(item.id));
  const status: 'pending' | 'recorded' = recheck ? 'recorded' : 'pending';
  const versionText = targetLabel || blockedReason || '按当前状态处理';
  return {
    itemId: Number(item.id), requestNo: String(item.request_no), materialId: Number(item.material_id),
    plmNo: String(item.plm_no), name: String(item.mat_name), revisionId: Number(revision.id),
    sourceRevisionId: Number(revision.source_revision_id), sourceLabel, targetLabel,
    erpCode, codeUsage: sourceFact?.code_usage === null || sourceFact?.code_usage === undefined ? null : String(sourceFact.code_usage),
    codeUsageLabel: sourceFact?.code_usage_label === null || sourceFact?.code_usage_label === undefined ? null : String(sourceFact.code_usage_label),
    erpIdentityId: identity ? Number(identity.id) : null, identityStatus: identity ? String(identity.status) : null,
    maturity: revision.maturity, financialCategory: revision.financial_category,
    diffs, approvedAt: item.approved_at === null || item.approved_at === undefined ? null : String(item.approved_at),
    approvedBy: item.approved_by_name === null || item.approved_by_name === undefined ? null : String(item.approved_by_name),
    status, recheck, history: recheckHistoryOf(db, Number(item.id)), blockedReason,
    actions: {
      canRegister: permitted && status === 'pending' && !blockedReason,
      canReturn: permitted && ['pending', 'recorded'].includes(status),
      canComplete: permitted && status === 'recorded' && !blockedReason,
    },
    nextStep: {
      kind: 'revision-recheck', roleLabel: '物料管理员',
      action: targetLabel ? `确认完成 → 发布 ${targetLabel}` : '按当前状态处理',
      versionLabel: targetLabel || null,
      versionText,
      detail: targetLabel
        ? `由物料管理员确认完成并发布 ${targetLabel}${erpCode ? `；沿用原 ERP 码 ${erpCode}` : ''}`
        : (blockedReason ?? '按当前状态处理'),
    },
  };
}

/**
 * 物料管理员的「升版核原码」待办。
 *
 * 只列 **已审通过、版本仍冻结、且这次升版实际改变 ERP 输出** 的条目。
 * 缺结果的一直留在这里（不因为审批通过就自动发布）；已登记的也返回，便于追溯。
 * 不返回研发/采购资料与 BOM 明细：核原码只需要基础信息与 ERP 字段，避免把
 * "能看到待办"扩成"能看到受限资料"。
 */
export function listErpRecheckQueue(db: Db, actor: Actor): RecheckQueueItem[] {
  const permitted = hasErpConfirmRole(db, actor.userId);
  const rows = db.prepare(`
    SELECT i.*, r.request_no, m.mat_name, m.plm_no
      FROM md_release_request_item i
      JOIN md_release_request r ON r.id = i.request_id
      JOIN md_material m ON m.id = i.material_id
      JOIN md_material_revision rev ON rev.id = i.revision_id
     WHERE i.status = 'approved' AND rev.status = 'frozen'
       AND COALESCE(i.flow_kind, 'first') = 'revision'
     ORDER BY i.approved_at, i.id
  `).all() as Array<Record<string, unknown>>;
  const out: RecheckQueueItem[] = [];
  for (const row of rows) {
    const item = recheckContextOf(db, row, permitted);
    if (item) out.push(item);
  }
  return out;
}

export type RecheckInput = { result: 'confirmed'; basis: string };

 
export function recordErpRecheck(db: Db, actor: Actor, itemId: number, input: RecheckInput): {
  recheck: RecheckRecord; alreadyRecorded: boolean; queueItem: RecheckQueueItem;
} {
  const item = mustItem(db, itemId);
  if (itemFlowKindOf(db, item) !== 'revision') throw AppError.conflict('这不是升版申请：核原码只适用于普通升版');
  if (String(item.status) !== 'approved') {
    throw AppError.conflict(`当前状态是 ${item.status}，只有已审通过的升版条目可以核原码`);
  }
  const revision = db.prepare('SELECT * FROM md_material_revision WHERE id = ?')
    .get(Number(item.revision_id)) as RevisionRow | undefined;
  if (!revision || Number(revision.material_id) !== Number(item.material_id)) {
    throw AppError.conflict('送审版本与物料对不上，请人工核对');
  }
  if (revision.status !== 'frozen') throw AppError.conflict(`版本状态是 ${revision.status}，只有冻结中的送审版本可以核原码`);
  if (revision.source_revision_id === null || revision.source_revision_id === undefined) {
    throw AppError.conflict('这不是升版版本：首发版本不走核原码');
  }
  const diffs = erpDifferencesOf(db, revision);
  if (diffs.length === 0) throw AppError.conflict('这次升版没有改变 ERP 输出：不需要核原码，请直接走升版发布');

  const existing = activeRecheckOf(db, itemId);
  if (existing) {
    const context = recheckContextOf(db, item as unknown as Record<string, unknown>, true);
    return { recheck: existing, alreadyRecorded: true, queueItem: context! };
  }

  const basis = String(input.basis ?? '').trim();
  if (basis.length < 2) throw AppError.badRequest('核对依据至少 2 个字：写清 ERP 侧改了什么、依据哪张单/哪次回执');
  if (basis.length > 500) throw AppError.badRequest('核对依据最多 500 字');

  const sourceFact = db.prepare(`
    SELECT * FROM md_release_publish WHERE material_id = ? AND revision_id = ?
     ORDER BY id DESC LIMIT 1
  `).get(Number(item.material_id), Number(revision.source_revision_id)) as Record<string, unknown> | undefined;
  if (!sourceFact) throw AppError.conflict('源版本没有 ERP 发布事实（编码/用途）：不能沿用原码，请先补齐来源');
  const erpCode = String(sourceFact.erp_code ?? '').trim();
  if (!erpCode) throw AppError.conflict('源版本发布事实没有 ERP 编码：不能沿用原码，也不允许另建新码');
  const identity = db.prepare('SELECT id FROM md_erp_identity WHERE erp_code = ?')
    .get(erpCode) as { id: number } | undefined;
  const targetLabel = nextPublishLabel(db, Number(item.material_id));

  const at = new Date().toISOString();
  let id: number;
  try {
    id = db.transaction((): number => {
      const nextId = Number(db.prepare(`
        INSERT INTO md_revision_erp_recheck
          (item_id, request_id, material_id, revision_id, source_revision_id, source_label, target_label,
           erp_identity_id, erp_code, code_usage, code_usage_label, maturity, financial_category,
           field_diffs_json, result, basis, erp_action, simulated, status, checked_by, checked_by_name, checked_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, 'offline-updated-simulated', 1, 'active', ?, ?, ?, ?)
      `).run(
        itemId, Number(item.request_id), Number(item.material_id), Number(revision.id), Number(revision.source_revision_id),
        sourceFact.revision_label ?? null, targetLabel, identity ? Number(identity.id) : null,
        erpCode, sourceFact.code_usage ?? null, sourceFact.code_usage_label ?? null,
        revision.maturity, revision.financial_category, JSON.stringify(diffs), basis,
        actor.userId, actor.username, at, at,
      ).lastInsertRowid);

      db.prepare(`
        INSERT INTO md_release_item_event (item_id, request_id, revision_id, action, actor_id, actor_name, comment, digest, at)
        VALUES (?, ?, ?, 'erp_recheck', ?, ?, ?, ?, ?)
      `).run(itemId, Number(item.request_id), Number(revision.id), actor.userId, actor.username,
        `核原码 ${erpCode}（${sourceFact.code_usage_label ?? sourceFact.code_usage ?? '用途未记录'}）：${basis}`,
        revision.frozen_digest ?? null, at);
      return nextId;
    }).immediate();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE constraint failed: md_revision_erp_recheck\.item_id/i.test(message)) {
      // 双窗口同时登记：另一个窗口已经写入，按幂等返回那条记录，不写第二条
      const raced = activeRecheckOf(db, itemId);
      if (raced) {
        const context = recheckContextOf(db, item as unknown as Record<string, unknown>, true);
        return { recheck: raced, alreadyRecorded: true, queueItem: context! };
      }
    }
    throw error;
  }

  const row = db.prepare('SELECT * FROM md_revision_erp_recheck WHERE id = ?').get(id) as Record<string, unknown>;
  const context = recheckContextOf(db, item as unknown as Record<string, unknown>, true);
  return { recheck: recheckRowOf(row), alreadyRecorded: false, queueItem: context! };
}
/**
 * 物料管理员在核原码阶段退回这一颗（只影响这一条）。
 *
 * 与 NPI 退回的区别：这里允许 `approved` 状态，因为核原码是审批之后的 ERP 节点；
 * 当前节点办理人从"首审人"变成"持有 erp.confirm 的物料管理员"。
 * 退回时把 active 核对记录置 `void`（保留原因与依据），重提后必须重新核对。
 */
export function returnFromErpRecheck(db: Db, actor: Actor, itemId: number, comment: string): {
  itemId: number; status: string; voidedRecheckId: number | null; siblingStatus: string[];
} {
  const reason = String(comment ?? '').trim();
  if (reason.length < 2) throw AppError.badRequest('退回必须写明原因（至少 2 个字）');
  const item = mustItem(db, itemId);
  /**
   * fix2：登记后、逐颗确认完成前**仍可退回**（条目状态此时还是 approved）。
   * 确认完成即发布，条目转 published，此后保持只读——不允许再从核原码行退回。
   */
  if (String(item.status) === 'published') {
    throw AppError.conflict('该条目已确认完成并发布（A 号已生效），核原码行保持只读，不能再退回；如确需变更请另起升版');
  }
  if (String(item.status) === 'returned') {
    throw AppError.conflict('该条目已经退回，不能重复退回；等工程师重新提交、NPI 重新审批后再处理');
  }
  if (String(item.status) !== 'approved') {
    throw AppError.conflict(`该条目当前是 ${item.status}，只有已审通过、待核原码的条目可以在这里退回`);
  }
  if (itemFlowKindOf(db, item) !== 'revision') throw AppError.conflict('这不是升版申请：核原码退回只适用于普通升版');
  const revision = db.prepare('SELECT * FROM md_material_revision WHERE id = ?')
    .get(Number(item.revision_id)) as RevisionRow | undefined;
  if (!revision) throw AppError.conflict('送审版本不存在，请人工核对');
  if (revision.status !== 'frozen') {
    throw AppError.conflict(`送审版本状态是 ${revision.status}，不是冻结中的版本：请刷新后核对，避免退回到错误状态`);
  }
  const diffs = erpDifferencesOf(db, revision);
  if (diffs.length === 0) throw AppError.conflict('这次升版没有改变 ERP 输出：核原码阶段不存在，请按升版审批退回处理');

  const at = new Date().toISOString();
  let voided: number | null = null;
  const siblings = db.transaction((): string[] => {
    const updated = db.prepare(`
      UPDATE md_material_revision SET status = 'draft', frozen_digest = NULL, updated_at = ?
       WHERE id = ? AND status = 'frozen'
    `).run(at, Number(revision.id));
    if (Number(updated.changes) !== 1) throw AppError.conflict('该版本状态已变化，请刷新后重试');

    const active = activeRecheckOf(db, itemId);
    if (active) {
      db.prepare("UPDATE md_revision_erp_recheck SET status = 'void', void_reason = ? WHERE id = ?")
        .run(reason, active.id);
      voided = active.id;
      db.prepare(`
        INSERT INTO md_release_item_event (item_id, request_id, revision_id, action, actor_id, actor_name, comment, at)
        VALUES (?, ?, ?, 'erp_recheck_void', ?, ?, ?, ?)
      `).run(itemId, Number(item.request_id), Number(revision.id), actor.userId, actor.username,
        `退回作废核原码记录 #${active.id}：${reason}`, at);
    }

    const itemUpdated = db.prepare(`
      UPDATE md_release_request_item
         SET status = 'returned', returned_at = ?, returned_by = ?, returned_by_name = ?,
             return_reason = ?, last_event_at = ?
       WHERE id = ? AND status = 'approved'
    `).run(at, actor.userId, actor.username, reason, at, itemId);
    /**
     * 重复点击/双窗口：第二条必须在写事件前被挡住。
     * 否则会出现"第二次也返回成功、却没真正改变条目"的假成功，甚至重复作废记录。
     */
    if (Number(itemUpdated.changes) !== 1) {
      throw AppError.conflict('该条目状态已变化（可能已被另一窗口退回或已确认完成），本次未写入；请刷新后核对');
    }

    db.prepare(`
      INSERT INTO md_release_item_event (item_id, request_id, revision_id, action, actor_id, actor_name, comment, at)
      VALUES (?, ?, ?, 'return', ?, ?, ?, ?)
    `).run(itemId, Number(item.request_id), Number(revision.id), actor.userId, actor.username, reason, at);

    return (db.prepare('SELECT status FROM md_release_request_item WHERE request_id = ? AND id <> ? ORDER BY id')
      .all(Number(item.request_id), itemId) as Array<{ status: string }>).map((row) => row.status);
  }).immediate();

  return { itemId, status: 'returned', voidedRecheckId: voided, siblingStatus: siblings };
}

/**
 * 发布前的核原码门禁：改了 ERP 输出的升版，必须有**当前有效**的核对记录。
 * 记录必须对得上：同一条目、同一 ERP 码、同一送审版本。对不上就阻断，不"看起来有记录就放行"。
 */
function assertRecheckForPublish(db: Db, item: ReturnType<typeof mustItem>, revision: RevisionRow, sourceFact: Record<string, unknown>, diffs: RecheckDiff[]): RecheckRecord | null {
  if (diffs.length === 0) return null;
  const active = activeRecheckOf(db, Number(item.id));
  if (!active) {
    throw AppError.conflict(
      '这次升版改变了 ERP 输出（'
      + diffs.map((d) => `${d.label} ${d.from ?? '—'} → ${d.to ?? '—'}`).join('、')
      + '）：需要物料管理员先在「核原码」待办登记核对结果，未登记不能发布下一个 A 号',
    );
  }
  const erpCode = String(sourceFact.erp_code ?? '').trim();
  if (active.erpCode !== erpCode) {
    throw AppError.conflict(`核对记录针对的 ERP 码是 ${active.erpCode}，源版本当前码是 ${erpCode}：请重新核对，不能沿用旧结论`);
  }
  if (active.itemId !== Number(item.id)) {
    throw AppError.conflict('核对记录与当前条目不是同一条：请重新核对后再发布');
  }
  return active;
}

 
function publishRevisionCore(db: Db, actor: Actor, itemId: number, mode: 'npi' | 'erp'): RevisionPublishResult {
  const item = mustItem(db, itemId);
  /**
   * 重复点击/双窗口：已经发布过就按幂等返回既有事实，不再写第二条版本/发布记录。
   * 这比"报个 409 让操作员猜有没有成功"更安全——ERP 侧已经落结果时尤其如此。
   */
  if (String(item.status) === 'published') {
    const fact = db.prepare('SELECT * FROM md_release_publish WHERE item_id = ?').get(itemId) as Record<string, unknown> | undefined;
    if (fact) {
      let sourceRevisionId = 0;
      try {
        const mapping = JSON.parse(String(fact.mapping_json ?? '{}')) as { sourceRevisionId?: number };
        sourceRevisionId = Number(mapping.sourceRevisionId ?? 0);
      } catch { sourceRevisionId = 0; }
      return {
        itemId, materialId: Number(fact.material_id), revisionId: Number(fact.revision_id),
        revisionLabel: String(fact.revision_label), erpCode: String(fact.erp_code),
        codeUsage: fact.code_usage === null || fact.code_usage === undefined ? null : String(fact.code_usage),
        erpName: fact.erp_name === null || fact.erp_name === undefined ? null : String(fact.erp_name),
        sourceRevisionId, sourceLabel: null,
        requestClosed: isRequestClosed(db, Number(item.request_id)),
        alreadyPublished: true,
        nextStep: doneStepOf(String(fact.revision_label), String(fact.erp_code)),
      };
    }
    throw AppError.conflict('条目显示已发布，但找不到发布事实（数据不一致）：请人工核对，不要重复发布');
  }
  if (itemFlowKindOf(db, item) !== 'revision') {
    throw AppError.conflict('这不是升版条目：首发条目请走物料管理员的 ERP 确认发布');
  }
  if (String(item.status) !== 'approved') {
    throw AppError.conflict(`当前状态是 ${item.status}，只有已审通过的升版条目可以发布`);
  }
  const revision = db.prepare('SELECT * FROM md_material_revision WHERE id = ?')
    .get(Number(item.revision_id)) as RevisionRow | undefined;
  if (!revision || Number(revision.material_id) !== Number(item.material_id)) {
    throw AppError.conflict('送审版本与物料对不上，请人工核对');
  }
  if (revision.status !== 'frozen') throw AppError.conflict(`版本状态是 ${revision.status}，只有冻结中的送审版本可以发布`);
  if (revision.source_revision_id === null || revision.source_revision_id === undefined) {
    throw AppError.conflict('这不是升版版本：首发版本不能走升版发布');
  }
  assertDependenciesPublished(db, itemId, '发布下一版', viewerVisibility(db, actor));
   
  assertVersionLimitAvailable(db, Number(item.material_id));
  const diffs = erpDifferencesOf(db, revision);
  /**
   * fix1：改 ERP 输出的升版**只能由物料管理员逐颗确认完成**（条目级 erp.confirm）。
   * NPI 走这条接口只处理"仅内部资料变化"；不再让 NPI 代点最后一步。
   */
  if (mode === 'npi' && diffs.length > 0) {
    throw AppError.conflict(
      '这次升版改变了 ERP 输出（'
      + diffs.map((d) => `${d.label} ${d.from ?? '—'} → ${d.to ?? '—'}`).join('、')
      + '）：由物料管理员核原码并在 PLM 逐颗确认完成，NPI 不再代点发布',
    );
  }
  if (mode === 'erp' && diffs.length === 0) {
    throw AppError.conflict('这次升版没有改变 ERP 输出：不需要核原码，由 NPI 直接发布；不能用 ERP 确认入口');
  }
  const sourceFact = db.prepare(`
    SELECT * FROM md_release_publish
     WHERE material_id = ? AND revision_id = ?
     ORDER BY id DESC LIMIT 1
  `).get(Number(item.material_id), Number(revision.source_revision_id)) as Record<string, unknown> | undefined;
  if (!sourceFact) {
    throw AppError.conflict('源版本没有 ERP 发布事实（编码/用途）：不能沿用原码发布，请先补齐或转物料管理员');
  }
  const erpCode = String(sourceFact.erp_code ?? '').trim();
  if (!erpCode) throw AppError.conflict('源版本发布事实没有 ERP 编码，不能沿用原码发布');
  /**
   * step3 门禁：改了 ERP 输出的升版，必须有物料管理员的核对结果。
   * 只改了内部资料的条目 diffs 为空，不要求这条记录（不让管理员走空节点）。
   */
  const recheck = assertRecheckForPublish(db, item, revision, sourceFact, diffs);
  const codeUsage = sourceFact.code_usage === null || sourceFact.code_usage === undefined ? null : String(sourceFact.code_usage);
  const label = nextPublishLabel(db, Number(item.material_id));
  const at = new Date().toISOString();
  const material = materialOf(db, Number(item.material_id))!;

  let raced: RevisionPublishResult | null = null;
  const requestClosed = (() => {
    try {
      return db.transaction((): boolean => {
    const itemUpdated = db.prepare(`
      UPDATE md_release_request_item
         SET status = 'published', published_at = ?, published_by = ?, published_by_name = ?, last_event_at = ?
       WHERE id = ? AND status = 'approved'
    `).run(at, actor.userId, actor.username, at, itemId);
    if (Number(itemUpdated.changes) !== 1) throw AppError.conflict('RETRY_STATUS');

    const revUpdated = db.prepare(`
      UPDATE md_material_revision
         SET status = 'published', revision_label = ?, published_by = ?, published_at = ?,
             updated_at = ?, lock_version = lock_version + 1
       WHERE id = ? AND status = 'frozen'
    `).run(label, actor.username, at, at, Number(revision.id));
    if (Number(revUpdated.changes) !== 1) throw AppError.conflict('RETRY_STATUS');

    db.prepare(`UPDATE md_material_pointer
        SET current_published_revision_id = ?, current_draft_revision_id = NULL, updated_at = ?
      WHERE material_id = ?`).run(Number(revision.id), at, Number(item.material_id));
    db.prepare("UPDATE md_material SET status = 'published', updated_at = ? WHERE id = ?")
      .run(at, Number(item.material_id));

    // 发布事实：沿用原 ERP 编码/用途/名称，只换版本与本条来源
    db.prepare(`
      INSERT INTO md_release_publish (
        item_id, request_id, request_no, material_id, revision_id, plm_no, revision_label,
        erp_code, erp_material_attr, erp_material_type, erp_category_code, erp_category_name,
        inventory_class_code, inventory_class_name, business_attr_code, business_attr_name,
        unit_code, org_code, batch_id, batch_no, org_file, org_sha256, mapping_json, source_digest,
        confirmed_by, confirmed_by_name, confirmed_at,
        supply_attribute, code_usage, code_usage_label, code_usage_basis, code_prefix_expected,
        maturity, financial_category, erp_name, recheck_id
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?
      )
    `).run(
      itemId, Number(item.request_id), String(item.request_no), Number(item.material_id), Number(revision.id),
      String(material.plm_no ?? ''), label,
      erpCode,
      sourceFact.erp_material_attr ?? null, sourceFact.erp_material_type ?? null,
      sourceFact.erp_category_code ?? null, sourceFact.erp_category_name ?? null,
      sourceFact.inventory_class_code ?? null, sourceFact.inventory_class_name ?? null,
      sourceFact.business_attr_code ?? null, sourceFact.business_attr_name ?? null,
      sourceFact.unit_code ?? null, sourceFact.org_code ?? null,
      sourceFact.batch_id ?? null, sourceFact.batch_no ?? null,
      sourceFact.org_file ?? null, sourceFact.org_sha256 ?? null,
      JSON.stringify({
        kind: 'revision-reuse',
        sourceRevisionId: Number(revision.source_revision_id),
        sourceLabel: sourceFact.revision_label ?? null,
        erpCode,
        codeUsage,
        note: diffs.length > 0
          ? '普通升版改变了 ERP 输出：物料管理员已登记核原码结果，发布沿用原 ERP 码；不改旧版本发布事实'
          : '普通升版沿用原 ERP 码；不改旧版本发布事实',
        recheck: recheck ? {
          id: recheck.id, result: recheck.result, basis: recheck.basis,
          checkedBy: recheck.checkedBy, checkedAt: recheck.checkedAt,
          erpAction: recheck.erpAction, simulated: recheck.simulated,
        } : null,
      }),
      revision.frozen_digest ?? null,
      actor.userId, actor.username, at,
      sourceFact.supply_attribute ?? null, codeUsage,
      sourceFact.code_usage_label ?? null, sourceFact.code_usage_basis ?? null,
      sourceFact.code_prefix_expected ?? null,
      sourceFact.maturity ?? revision.maturity, sourceFact.financial_category ?? revision.financial_category,
      sourceFact.erp_name ?? null,
      recheck ? recheck.id : null,
    );

    // 条目历史：发布也是条目生命周期的一步，必须能在"历史"里看到（不能只有事实表）
    db.prepare(`
      INSERT INTO md_release_item_event (item_id, request_id, revision_id, action, actor_id, actor_name, comment, digest, at)
      VALUES (?, ?, ?, 'publish', ?, ?, ?, ?, ?)
    `).run(itemId, Number(item.request_id), Number(revision.id), actor.userId, actor.username,
      `发布 ${label}：沿用原 ERP 码 ${erpCode}`
        + (recheck ? `；核原码记录 #${recheck.id}（${recheck.checkedBy}）` : '；仅内部资料变化'),
      revision.frozen_digest ?? null, at);

    // 版本绑定：同一 ERP 码下，旧版本转历史，新版本成为 current
    let identity = db.prepare('SELECT id FROM md_erp_identity WHERE erp_code = ?')
      .get(erpCode) as { id: number } | undefined;
    if (!identity) {
      const identityId = Number(db.prepare(`
        INSERT INTO md_erp_identity (material_id, erp_code, financial_category, status, source, created_at, updated_at)
        VALUES (?, ?, ?, 'active', 'manual_excel', ?, ?)
      `).run(Number(item.material_id), erpCode, Number(revision.financial_category), at, at).lastInsertRowid);
      identity = { id: identityId };
    }
    db.prepare(`UPDATE md_erp_binding SET status = 'history', valid_to = ?
        WHERE erp_identity_id = ? AND status = 'current' AND valid_to IS NULL`).run(at, Number(identity.id));
    const sourcePublishedAt = db.prepare('SELECT published_at FROM md_material_revision WHERE id = ?')
      .get(Number(revision.source_revision_id)) as { published_at: string | null } | undefined;
    const existingHistory = db.prepare(`
      SELECT id FROM md_erp_binding WHERE erp_identity_id = ? AND revision_id = ?
    `).get(Number(identity.id), Number(revision.source_revision_id)) as { id: number } | undefined;
    if (!existingHistory) {
      db.prepare(`
        INSERT INTO md_erp_binding
          (erp_identity_id, material_id, revision_id, purpose, valid_from, valid_to, status, evidence_ref, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'history', ?, ?, ?)
      `).run(
        Number(identity.id), Number(item.material_id), Number(revision.source_revision_id),
        bindingPurposeOfUsage(codeUsage), sourcePublishedAt?.published_at ?? at, at,
        `source:${String(sourceFact.revision_label ?? '')}`, actor.username, at,
      );
    }
    db.prepare(`
      INSERT INTO md_erp_binding
        (erp_identity_id, material_id, revision_id, purpose, valid_from, valid_to, status, evidence_ref, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, NULL, 'current', ?, ?, ?)
    `).run(
      Number(identity.id), Number(item.material_id), Number(revision.id),
      bindingPurposeOfUsage(codeUsage), at, `revision:${label}`, actor.username, at,
    );

    const pending = db.prepare("SELECT COUNT(*) AS c FROM md_release_request_item WHERE request_id = ? AND status <> 'published'")
      .get(Number(item.request_id)) as { c: number };
    let closed = false;
    if (Number(pending.c) === 0) {
      db.prepare("UPDATE md_release_request SET status = 'closed', closed_at = ? WHERE id = ?").run(at, Number(item.request_id));
      closed = true;
    }
    return closed;
      }).immediate();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('RETRY_STATUS')
        || /UNIQUE constraint failed: md_release_publish\.(item_id|revision_id)/i.test(message)) {
        // 另一个窗口已经发布：按幂等返回既有事实，不写第二条
        const fresh = mustItem(db, itemId);
        const fact = db.prepare('SELECT * FROM md_release_publish WHERE item_id = ?').get(itemId) as Record<string, unknown> | undefined;
        if (String(fresh.status) === 'published' && fact) {
          let sourceRevisionId = 0;
          try {
            const mapping = JSON.parse(String(fact.mapping_json ?? '{}')) as { sourceRevisionId?: number };
            sourceRevisionId = Number(mapping.sourceRevisionId ?? 0);
          } catch { sourceRevisionId = 0; }
          raced = {
            itemId, materialId: Number(fact.material_id), revisionId: Number(fact.revision_id),
            revisionLabel: String(fact.revision_label), erpCode: String(fact.erp_code),
            codeUsage: fact.code_usage === null || fact.code_usage === undefined ? null : String(fact.code_usage),
            erpName: fact.erp_name === null || fact.erp_name === undefined ? null : String(fact.erp_name),
            sourceRevisionId, sourceLabel: null,
            requestClosed: isRequestClosed(db, Number(fresh.request_id)),
            alreadyPublished: true,
            nextStep: doneStepOf(String(fact.revision_label), String(fact.erp_code)),
          };
          return false;
        }
        throw AppError.conflict('这一颗在同一时刻被另一个窗口处理过，本次未写入；请刷新后核对状态再操作');
      }
      throw error;
    }
  })();
  if (raced) return raced;

  return {
    itemId, materialId: Number(item.material_id), revisionId: Number(revision.id),
    revisionLabel: label, erpCode, codeUsage,
    erpName: sourceFact.erp_name === null || sourceFact.erp_name === undefined ? null : String(sourceFact.erp_name),
    sourceRevisionId: Number(revision.source_revision_id),
    sourceLabel: sourceFact.revision_label === null || sourceFact.revision_label === undefined ? null : String(sourceFact.revision_label),
    requestClosed,
    alreadyPublished: false,
    nextStep: doneStepOf(label, erpCode),
  };
}

/** NPI 的升版发布：只允许"仅内部资料变化"的条目（fix1）。 */
export function publishRevision(db: Db, actor: Actor, itemId: number): RevisionPublishResult {
  return publishRevisionCore(db, actor, itemId, 'npi');
}

/**
 * 物料管理员的"逐颗确认完成"（fix1）。
 *
 * 与 NPI 发布走同一段落库逻辑（A 号、沿用原码、绑定切换、发布事实、事件），区别只有两道门：
 * - 只接受**实际改变 ERP 输出**的升版条目；
 * - 必须已有该条目 active 的核原码记录（同一条目、同一码）。
 * 权限由路由层按 `erp.confirm` 判定——这是**条目级 ERP 最终确认权**，不授予全局 `material.approve`。
 */
export function erpCompleteRevision(db: Db, actor: Actor, itemId: number): RevisionPublishResult {
  return publishRevisionCore(db, actor, itemId, 'erp');
}

export type RevisionQueueItem = {
  itemId: number; requestNo: string; materialId: number; plmNo: string; name: string;
  revisionId: number; revisionSeq: number; sourceRevisionId: number; sourceLabel: string | null;
  erpCode: string | null; codeUsage: string | null; approvedAt: string | null;
  /** 这次升版是否改变 ERP 输出 */
  needsRecheck: boolean;
  /** 已登记的核原码记录（有差异时才会非空；NPI 看到它才允许发布） */
  recheck: {
    id: number; basis: string; checkedBy: string; checkedAt: string;
    erpCode: string; codeUsage: string | null; simulated: boolean;
  } | null;
  erpDiffs: Array<{ field: string; label: string; from: string | null; to: string | null }>;
   
  blockedReason: string | null;
  /** 本颗下一步（发布哪个 A 标签、办理人 NPI） */
  nextStep: NextStep;
};

/**
 * NPI 的升版发布队列。
 *
 * 分流（step3）：
 * - 仅内部资料变化 → 直接可发布；
 * - 改变 ERP 输出 → 只有物料管理员已登记核对结果（且核对的就是当前版本/原码）才出现；
 *   未核对的留在管理员的「核原码待办」，不在这里，也不进首发 ERP 队列。
 */
export function listRevisionPublishQueue(db: Db): RevisionQueueItem[] {
  const rows = db.prepare(`
    SELECT i.id AS item_id, r.request_no, i.material_id, m.plm_no, m.mat_name,
           i.revision_id, rev.revision_seq, rev.source_revision_id, src.revision_label AS source_label,
           p.erp_code, p.code_usage, i.approved_at
      FROM md_release_request_item i
      JOIN md_release_request r ON r.id = i.request_id
      JOIN md_material m ON m.id = i.material_id
      JOIN md_material_revision rev ON rev.id = i.revision_id
      LEFT JOIN md_material_revision src ON src.id = rev.source_revision_id
      LEFT JOIN md_release_publish p ON p.material_id = i.material_id AND p.revision_id = rev.source_revision_id
     WHERE i.status = 'approved' AND rev.status = 'frozen'
       AND COALESCE(i.flow_kind, 'first') = 'revision'
     ORDER BY i.approved_at, i.id
  `).all() as Array<Record<string, unknown>>;
  const out: RevisionQueueItem[] = [];
  for (const row of rows) {
    const revision = db.prepare('SELECT * FROM md_material_revision WHERE id = ?')
      .get(Number(row.revision_id)) as RevisionRow | undefined;
    if (!revision) continue;
    const diffs = erpDifferencesOf(db, revision);
    /**
     * fix1：改 ERP 输出的条目不在 NPI 队列里——它们在物料管理员的核原码待办，
     * 由管理员登记结果并逐颗确认完成。这里只留"仅内部资料变化"的条目。
     */
    if (diffs.length > 0) continue;
    const limit = versionLimitOf(db, Number(row.material_id));
    out.push({
      itemId: Number(row.item_id), requestNo: String(row.request_no), materialId: Number(row.material_id),
      plmNo: String(row.plm_no), name: String(row.mat_name), revisionId: Number(row.revision_id),
      revisionSeq: Number(row.revision_seq), sourceRevisionId: Number(row.source_revision_id),
      sourceLabel: row.source_label === null ? null : String(row.source_label),
      erpCode: row.erp_code === null ? null : String(row.erp_code),
      codeUsage: row.code_usage === null ? null : String(row.code_usage),
      approvedAt: row.approved_at === null ? null : String(row.approved_at),
      needsRecheck: false,
      recheck: null,
      erpDiffs: [],
      blockedReason: limit.reached ? limit.message : null,
      nextStep: downstreamStepOf(db, Number(row.material_id), {
        flowKind: 'revision', hasErpDiff: false,
        erpCode: row.erp_code === null || row.erp_code === undefined ? null : String(row.erp_code),
      }),
    });
  }
  return out;
}


/** 申请人只能查询本人提交的一颗物料。批次经该条目关联，仅投影时间、经办人与批次号。 */
export function applicantProgress(db: Db,actor: Actor,itemId:number): import('../../../shared/flow-center').ApplicantProgress {
  const row=db.prepare(ITEM_SELECT+' WHERE i.id=? AND r.submitted_by=?').get(itemId,actor.userId) as Record<string,unknown>|undefined;
  if (!row) throw AppError.notFound('没有该申请记录');
  const view=itemView(db,row,fileRoleCode(db,actor.userId),viewerVisibility(db,actor));
  type BatchProgress={batchNo:string; claimedAt:string; claimedBy:string|null; exportedAt:string|null; exportedBy:string|null;
    code:string|null; receivedAt:string|null; receivedBy:string|null; orgAt:string|null; orgBy:string|null;};
  const batch=db.prepare(`SELECT b.batch_no AS batchNo,bi.claimed_at AS claimedAt,bi.claimed_by_name AS claimedBy,
    b.exported_at AS exportedAt,b.exported_by_name AS exportedBy,bi.erp_code AS code,bi.code_received_at AS receivedAt,
    bi.code_received_by AS receivedBy,b.org_exported_at AS orgAt,b.org_exported_by_name AS orgBy
    FROM md_erp_batch_item bi JOIN md_erp_batch b ON b.id=bi.batch_id WHERE bi.release_item_id=?`).get(itemId) as BatchProgress|undefined;
  const labels:Record<string,string>={submit:'提交并冻结',resubmit:'重新提交并冻结',approve:'审批通过',return:'退回并解冻',
    erp_recheck:'ERP 原码已核对',erp_recheck_void:'原核对已作废',publish:'确认发布'};
  const events:import('../../../shared/flow-center').ApplicantProgressEvent[]=view.events.map(e=>({
    label:labels[e.action]??e.action,at:e.at,actor:e.actor,detail:e.comment,
  }));
  const extra=db.prepare(`SELECT f.nodes,e.step,e.action,e.comment,e.actor_name AS actor,e.at FROM fc_instance f
    JOIN fc_event e ON e.instance_id=f.id WHERE f.kind IN ('first-release','revision-release') AND f.business_id=? AND e.action<>'submit'
    ORDER BY e.id`).all(itemId) as {nodes:string;step:number;action:string;comment:string;actor:string;at:string}[];
  for (const e of extra) {
    const node=(JSON.parse(e.nodes) as {name:string}[])[e.step];
    events.push({label:node.name+(e.action==='return'?'退回':'通过'),at:e.at,actor:e.actor,detail:e.comment||null});
  }
  if (batch) {
    const attach=(label:string,at:string|null,name:string|null,detail:string|null)=>{
      if(at)events.push({label,at,actor:name,detail});
    };
    attach('已领取到 ERP 批次',batch.claimedAt,batch.claimedBy,batch.batchNo);
    attach('已导出 ERP 基础表',batch.exportedAt,batch.exportedBy,batch.batchNo);
    attach('已回填本行 ERP 编码',batch.receivedAt,batch.receivedBy,batch.code);
    attach('已导出组织公共信息表',batch.orgAt,batch.orgBy,batch.batchNo);
  }
  events.sort((a,b)=>a.at.localeCompare(b.at));
  let current=view.nextStep?.action??'待核对';
  let handler=view.nextStep?.roleLabel??'业务办理岗';
  let detail=view.nextStep?.detail??null;
  if(view.status==='returned'){
    current='退回申请人补充';handler=String(row.submitted_by_name??'申请人');detail=view.returnReason;
  }else if(view.status==='published'){
    current='已发布';handler=String(row.published_by_name??'');detail=view.revisionLabel;
  }else if(['submitted','resubmitted'].includes(view.status)){
    const active=nativeReview(db,'release',itemId);
    current=active?.name??'待指定审批人审核';handler=active?.roleName??view.approverName??'待指派';
    detail=view.dependencies?.blocked?view.dependencies.reason:null;
  }else if(view.status==='approved'){
    if(batch){
      handler='物料管理员';
      current=batch.orgAt?'待确认 ERP 处理完成并发布':batch.receivedAt?'待导出组织公共信息表':batch.exportedAt?'待回填 ERP 编码':'待导出 ERP 基础表';
      detail=batch.batchNo;
    }else if(view.nextStep?.kind==='first-erp'){
      current='待领取 ERP 批次';handler='物料管理员';detail=null;
    }else if(view.nextStep?.kind==='revision-recheck'){
      const record=db.prepare("SELECT id FROM md_revision_erp_recheck WHERE item_id=? AND status='active'").get(itemId);
      if (record){current='待逐颗确认 ERP 完成并发布';handler='物料管理员';}
    }
  }
  return {itemId,requestNo:String(row.request_no),current,handler,detail,events};
}

