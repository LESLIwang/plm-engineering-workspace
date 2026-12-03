import { fileRoleCode, mayReadOriginal } from '../documents/file-policy';
import { isResearchFileRole } from '../../../shared/file-role-policy';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import type { Db } from '../../core/database';
import { audit } from '../material-md/audit';
import { fileDependency } from '../workspace/dependencies';
import { uploadFileStore, safeFileName, type UploadFileStore } from '../documents/service';
import { canReadObject, canViewFolder } from '../workspace/acl';
import { canReadEntity, hiddenMaterialFilter, assertStructureReadable, canReadStructure } from '../workspace/material-visibility';
import { maintainerOf } from '../material-identity/maintainer';
import { versionLimitOf } from '../material-identity/version-limit';
import { availabilityOf, type BomAvailability } from './bom-availability';
import { bomRuleIssuesOfRevision, summarizeBomRuleIssues, type BomRuleIssue, type BomRuleSummary } from './bom-rules';
import { materialDisplayNo } from './material-display';
import { formalCodeLabel, trialCodeLabel } from '../../../shared/erp-code-rule';

/** 每个版本研发+采购**实际文件**合计上限；含全部子目录，空目录与无效引用不计数。 */
export const MAX_FILES_PER_REVISION = 30;
 
export const MAX_FILE_BYTES = 300 * 1024 * 1024;

export type Actor = { userId: number; username: string };

 
export type Role = 'rd' | 'purchase' | 'general';

export function roleOf(db: Db, actor: Actor): Role {
  const code = fileRoleCode(db, actor.userId);
  return isResearchFileRole(code) ? 'rd' : ['trial-purchase','purchase','buyer','trial-sqe','sqe'].includes(code) ? 'purchase' : 'general';
}

export type AreaAccess = {
  /** 与 read 同义，保留旧前端字段。 */
  visible: boolean;
  /** 能否读取该区目录、文件元信息及完整工程内容 */
  read: boolean;
  /** 能否读取只读派生预览；永不等于原件下载权 */
  preview: boolean;
  /** 能否下载该区的文件 */
  download: boolean;
  /** 能否在当前版本状态、当前维护人身份下维护该区 */
  edit: boolean;
  /** 不能下载时的明确原因；只看不下载仍显示 preview=true。 */
  reason: string | null;
};

export type ContentRights = {
  role: Role;
   
  isOwner: boolean;
  /** 是否有内容授权：对象级授权 ∪ 管理归属目录授权（既有 ACL 的唯一入口） */
  hasGrant: boolean;
  areas: Record<Area, AreaAccess>;
  /** 供紧凑 UI 使用的有效能力；细到资料区的值仍在 areas。 */
  capabilities: {
    read: boolean;
    preview: boolean;
    download: boolean;
    edit: boolean;
    bomExport: boolean;
  };
  reason: string | null;
};

const AREAS = ['rd', 'purchase'] as const;

export type Area = (typeof AREAS)[number];

/** 全员可预览。原件依业务岗位与资料区判断，草稿编辑另核维护人。 */
export function contentRightsOf(
  db: Db, actor: Actor, materialId: number, revision: { status: string; created_by: string; id?: number },
): ContentRights {
  const role = roleOf(db, actor);
  const isOwner = maintainerOf(db, materialId) === actor.username;
  const hasGrant = isOwner || canReadObject(db, { userId: actor.userId }, {
    objectType: 'material', objectId: materialId, status: revision.status,
  });
  const code = fileRoleCode(db, actor.userId);
  const editable = isOwner && revision.status === 'draft';
  const rdDownload = mayReadOriginal(code, 'rd');
  const purchaseDownload = mayReadOriginal(code, 'ordinary');
  const noOriginal = '当前岗位可看此资料的派生预览，受限原件不可下载';
  return {
    role, isOwner, hasGrant,
    areas: {
      rd: {
        visible: true, read: true, preview: true, download: rdDownload,
        edit: editable, reason: rdDownload ? null : noOriginal,
      },
      purchase: {
        visible: true, read: true, preview: true, download: purchaseDownload,
        edit: editable, reason: purchaseDownload ? null : noOriginal,
      },
    },
    capabilities: {
      read: true,
      preview: true,
      download: rdDownload || purchaseDownload,
      edit: editable,
      bomExport: true,
    },
    reason: null,
  };
}

const AREA_LABEL: Record<Area, string> = { rd: '研发资料', purchase: '采购资料' };

type RevisionRow = {
  id: number; material_id: number; revision_seq: number; revision_label: string | null;
  status: string; created_by: string; name_key: string; spec_key: string; category_path_text: string | null;
};

function revisionOf(db: Db, materialId: number, revisionId: number): RevisionRow {
  const row = db.prepare(
    `SELECT id, material_id, revision_seq, revision_label, status, created_by, name_key, spec_key, category_path_text
       FROM md_material_revision WHERE id = ? AND material_id = ?`,
  ).get(revisionId, materialId) as RevisionRow | undefined;
  if (!row) throw AppError.notFound('版本不存在或不属于该物料');
  return row;
}

 
export function materialBaseOf(db: Db, materialId: number) {
  const row = db.prepare(
    `SELECT id, plm_no, status, engineering_type_id, financial_category, created_by, created_at
       FROM md_material WHERE id = ? AND deleted_at IS NULL`,
  ).get(materialId) as Record<string, unknown> | undefined;
  if (!row) throw AppError.notFound('物料不存在');
  const identity = db.prepare('SELECT mat_code, identity_model FROM md_material WHERE id = ?')
    .get(materialId) as { mat_code: string | null; identity_model: string } | undefined;
  const displayNo = materialDisplayNo({
    identityModel: identity?.identity_model ?? '',
    plmNo: row.plm_no === null ? null : String(row.plm_no),
    matCode: identity?.mat_code ?? null,
  });
  return {
    materialId: Number(row.id),
    /** 永久号原值；旧料为空串，不伪造。界面显示请用 displayNo */
    plmNo: row.plm_no === null ? '' : String(row.plm_no),
    displayNo,
    status: String(row.status),
    engineeringTypeId: String(row.engineering_type_id),
    financialCategory: Number(row.financial_category),
    creator: String(row.created_by ?? ''),
    maintainer: maintainerOf(db, materialId),
    createdAt: String(row.created_at),
     
    versionLimit: versionLimitOf(db, materialId),
  };
}

export type VersionNode = {
  revisionId: number;
  revisionSeq: number;
  /** 草稿恒为 null：正式 A 号只在发布成功后出现 */
  revisionLabel: string | null;
  status: string;
  maturity: string | null;
  name: string;
  spec: string;
  categoryPath: string | null;
  updatedAt: string;
   
  editable: boolean;
  /** 两区实际文件数（合计，含子目录） */
  fileCount: number;
  fileLimit: number;
  /** 旧库已有超过当前上限的文件照常计数并显示，overLimit 只用于提示，不隐藏历史。 */
  overLimit: boolean;
  capabilities: ContentRights['capabilities'];
  areas: Array<{
    area: Area; label: string; fileCount: number; locked: boolean;
    read: boolean; preview: boolean; download: boolean; edit: boolean; reason: string | null;
  }>;
};

/** 物料主文件夹下的版本列表：草稿在前，已发布按序号倒序 */
export function listVersions(db: Db, actor: Actor, materialId: number): {
  material: ReturnType<typeof materialBaseOf>;
  productionPointerRevisionId: number | null;
  versions: VersionNode[];
} {
  const material = materialBaseOf(db, materialId);
  const rows = db.prepare(
    `SELECT id, revision_seq, revision_label, status, maturity, name_key, spec_key, unit, supply, abc, lock_version, category_path_text, created_by, updated_at
       FROM md_material_revision
      WHERE material_id = ? AND status IN ('draft','frozen','published')
      ORDER BY CASE status WHEN 'draft' THEN 0 WHEN 'frozen' THEN 1 ELSE 2 END, revision_seq DESC`,
  ).all(materialId) as Array<Record<string, unknown>>;
  const counts = db.prepare(
    `SELECT revision_id, area, COUNT(*) AS c FROM md_revision_area_file GROUP BY revision_id, area`,
  ).all() as Array<{ revision_id: number; area: Area; c: number }>;
  const byRevision = new Map<number, Record<Area, number>>();
  for (const row of counts) {
    const entry = byRevision.get(Number(row.revision_id)) ?? { rd: 0, purchase: 0 };
    entry[row.area] = Number(row.c);
    byRevision.set(Number(row.revision_id), entry);
  }
  const currentMaintainer = maintainerOf(db, materialId);
  /**
   * 生产执行版标识（step4/fix1）：以 `md_erp_binding` 为唯一事实来源。
   * - current：该版本是生产用途码的当前绑定，且自身成熟度为 T2/T3；
   * - history：曾被生产码绑定、现已转历史，且自身成熟度为 T2/T3；
   * - null：草稿、T1，或与生产码无关。
   * 版本成熟度各自保留，不因绑定或指针变化而清空、升级。
   * 生产执行指针只用于核对投影是否与有效映射一致，不反推成熟度。
   */
  const productionRows = db.prepare(`
    SELECT revision_id, status, valid_to, valid_from
      FROM md_erp_binding
     WHERE material_id = ? AND purpose = 'production'
     ORDER BY id
  `).all(materialId) as Array<{ revision_id: number; status: string; valid_to: string | null; valid_from: string }>;
  const maturityById = new Map(rows.map((row) => [
    Number(row.id),
    row.maturity === null ? null : String(row.maturity),
  ]));
  const productionRole = new Map<number, { role: 'current' | 'history'; since: string | null }>();
  for (const item of productionRows) {
    const revisionId = Number(item.revision_id);
    const maturity = maturityById.get(revisionId) ?? null;
    if (maturity !== 'T2' && maturity !== 'T3') continue;
    const isCurrent = item.status === 'current' && item.valid_to === null;
    const existing = productionRole.get(revisionId);
    if (isCurrent) productionRole.set(revisionId, { role: 'current', since: item.valid_from });
    else if (!existing || existing.role !== 'current') productionRole.set(revisionId, { role: 'history', since: item.valid_to });
  }

   
  const codeRows = db.prepare(`
    SELECT b.revision_id, b.purpose, b.status, b.valid_to, i.erp_code, i.status AS identity_status
      FROM md_erp_binding b
      JOIN md_erp_identity i ON i.id = b.erp_identity_id
     WHERE b.material_id = ? AND b.purpose IN ('validation','production') AND i.status = 'active'
     ORDER BY b.id
  `).all(materialId) as Array<{
    revision_id: number; purpose: 'validation' | 'production'; status: string;
    valid_to: string | null; erp_code: string; identity_status: string;
  }>;
  const codeByRevision = new Map<number, {
    validation?: { code: string; role: 'current' | 'history' };
    production?: { code: string; role: 'current' | 'history' };
  }>();
  for (const row of codeRows) {
    const revisionId = Number(row.revision_id);
    const entry = codeByRevision.get(revisionId) ?? {};
    const role: 'current' | 'history' = row.status === 'current' && row.valid_to === null ? 'current' : 'history';
    const current = entry[row.purpose];
    // current 覆盖 history；同角色保留后写的（id 更大）一条
    if (!current || role === 'current' || current.role !== 'current') {
      entry[row.purpose] = { code: String(row.erp_code), role };
    }
    codeByRevision.set(revisionId, entry);
  }
  const erpCodeView = (revisionId: number) => {
    const entry = codeByRevision.get(revisionId) ?? {};
    const brief = (value: { code: string; role: 'current' | 'history' } | undefined, label: string) => (
      value ? { code: value.code, label, role: value.role } : null
    );
    return {
      validation: brief(entry.validation, trialCodeLabel(material.financialCategory)),
      production: brief(entry.production, formalCodeLabel(material.financialCategory)),
    };
  };

  const pointer = db.prepare(
    'SELECT current_production_revision_id FROM md_material_pointer WHERE material_id = ?',
  ).get(materialId) as { current_production_revision_id: number | null } | undefined;

  return {
    material,
    productionPointerRevisionId: pointer?.current_production_revision_id === null || pointer?.current_production_revision_id === undefined
      ? null
      : Number(pointer.current_production_revision_id),
    versions: rows.map((row) => {
      const id = Number(row.id);
      const perArea = byRevision.get(id) ?? { rd: 0, purchase: 0 };
      const rights = contentRightsOf(db, actor, materialId, { id, status: String(row.status), created_by: String(row.created_by) });
      const editable = row.status === 'draft' && currentMaintainer === actor.username;
      const visibleCount = perArea.rd + perArea.purchase;
      return {
        revisionId: id,
        revisionSeq: Number(row.revision_seq),
        revisionLabel: row.revision_label === null ? null : String(row.revision_label),
        status: String(row.status),
        maturity: row.maturity === null ? null : String(row.maturity),
        name: String(row.name_key),
        spec: String(row.spec_key),
        unit: String(row.unit ?? ''),
        supply: String(row.supply ?? ''),
        abc: String(row.abc ?? ''),
        lockVersion: Number(row.lock_version ?? 0),
        categoryPath: row.category_path_text === null ? null : String(row.category_path_text),
        updatedAt: String(row.updated_at),
        productionRole: productionRole.get(id)?.role ?? null,
        productionSince: productionRole.get(id)?.since ?? null,
        erpCodes: erpCodeView(id),
        editable,
        creator: String(row.created_by),
        maintainer: currentMaintainer,
        isMaintainer: currentMaintainer === actor.username,
        fileCount: visibleCount,
        fileLimit: MAX_FILES_PER_REVISION,
        overLimit: visibleCount > MAX_FILES_PER_REVISION,
        capabilities: rights.capabilities,
        areas: AREAS.map((area) => ({
          area, label: AREA_LABEL[area],
          fileCount: perArea[area],
          locked: !rights.areas[area].read,
          read: rights.areas[area].read,
          preview: rights.areas[area].preview,
          download: rights.areas[area].download,
          edit: rights.areas[area].edit,
          reason: rights.areas[area].reason,
        })),
      };
    }),
  };
}

/** 系统区域根：不存在就建（幂等；保证"打开即见四个固定区域"） */
function ensureAreaRoot(db: Db, revisionId: number, area: Area, actor: Actor, at: string): number {
  const existing = db.prepare(
    `SELECT id FROM md_revision_area_folder WHERE revision_id = ? AND area = ? AND is_system = 1`,
  ).get(revisionId, area) as { id: number } | undefined;
  if (existing) return Number(existing.id);
  return Number(db.prepare(
    `INSERT INTO md_revision_area_folder (revision_id, area, parent_id, name, is_system, created_by, created_at, updated_at)
     VALUES (?, ?, NULL, ?, 1, ?, ?, ?)`,
  ).run(revisionId, area, AREA_LABEL[area], actor.username, at, at).lastInsertRowid);
}

export type WorkspaceNode =
  | { kind: 'bom'; name: string; available: boolean; /** 结构可读（有对象读授权）：空 BOM 也可给维护人建行 */ readable: boolean; gap?: string; count: number }
  | { kind: 'parents'; name: string; available: boolean; readable: boolean; gap?: string; count: number }
  | { kind: 'folder'; id: number; name: string; system: boolean; area?: 'rd' | 'purchase'; fileCount: number; folderCount: number; locked?: boolean; reason?: string }
  | {
      kind: 'file'; id: number; name: string; size: number; mime: string; uploader: string; uploadedAt: string; sha256: string;
      capabilities: Pick<ContentRights['capabilities'], 'read' | 'preview' | 'download' | 'edit'>;
    };

export type QuotaView = {
  used: number;
  limit: number;
  remaining: number;
  overLimit: boolean;
};

/**
 * 版本内容的一层子项。
 *
 * - `area=null, folderId=null`：版本根 → BOM / 关联上级 / 研发资料 / 采购资料；
 * - `area=rd|purchase, folderId=null`：区域根 → 其下普通子目录与文件；
 * - `folderId=<id>`：该子目录的子目录与文件。
 */
export function listChildren(
  db: Db, actor: Actor, materialId: number, revisionId: number, area: Area | null, folderId: number | null,
): {
  revision: ReturnType<typeof revisionOf>; nodes: WorkspaceNode[]; fileCount: number; fileLimit: number;
  remaining: number; overLimit: boolean; rights: ContentRights; capabilities: ContentRights['capabilities'];
  quota: QuotaView;
} {
  const revision = revisionOf(db, materialId, revisionId);
  const rights = contentRightsOf(db, actor, materialId, revision);
  if (area === null && folderId === null) {
    const counts = db.prepare('SELECT area, COUNT(*) AS c FROM md_revision_area_file WHERE revision_id = ? GROUP BY area')
      .all(revisionId) as Array<{ area: Area; c: number }>;
    const perArea = { rd: 0, purchase: 0 } as Record<Area, number>;
    for (const row of counts) perArea[row.area] = Number(row.c);
    const visibleTotal = perArea.rd + perArea.purchase;
    const bomCount = Number(
      (db.prepare('SELECT COUNT(*) AS c FROM md_revision_bom_line WHERE parent_revision_id = ?').get(revisionId) as { c: number }).c,
    );
    const parentCount = Number(
      (db.prepare('SELECT COUNT(*) AS c FROM md_revision_bom_line WHERE child_revision_id = ?').get(revisionId) as { c: number }).c,
    );
    const nodes: WorkspaceNode[] = [
      {
        kind: 'bom', name: 'BOM', available: bomCount > 0, readable: true, count: bomCount,
        gap: bomCount > 0 ? undefined : '该版本还没有 BOM 行（维护人可点「新增子件」建行；发布审批仍按既有流程）',
      },
      {
        kind: 'parents', name: '关联上级物料', available: parentCount > 0, readable: true, count: parentCount,
        gap: parentCount > 0 ? undefined : '没有以本版本为子件的上级 BOM 行',
      },
       
      // 固定区域名称保留（FIX2 允许），但未授权时不带任何数量
      ...AREAS.map((item, index) => ({
        kind: 'folder' as const, id: -(index + 1), name: AREA_LABEL[item], system: true, area: item,
        fileCount: perArea[item], folderCount: 0,
        locked: !rights.areas[item].read, reason: rights.areas[item].reason ?? undefined,
      })),
    ];
    return {
      revision, nodes, fileCount: visibleTotal, fileLimit: MAX_FILES_PER_REVISION,
      remaining: Math.max(0, MAX_FILES_PER_REVISION - visibleTotal),
      overLimit: visibleTotal > MAX_FILES_PER_REVISION,
      rights, capabilities: rights.capabilities,
      quota: {
        used: visibleTotal, limit: MAX_FILES_PER_REVISION,
        remaining: Math.max(0, MAX_FILES_PER_REVISION - visibleTotal),
        overLimit: visibleTotal > MAX_FILES_PER_REVISION,
      },
    };
  }
  if (!area) throw AppError.badRequest('缺少资料区（rd / purchase）');
  if (!rights.areas[area].read) {
    return {
      revision, nodes: [], fileCount: 0, fileLimit: MAX_FILES_PER_REVISION, remaining: MAX_FILES_PER_REVISION,
      overLimit: false, rights, capabilities: rights.capabilities,
      quota: { used: 0, limit: MAX_FILES_PER_REVISION, remaining: MAX_FILES_PER_REVISION, overLimit: false },
    };
  }
  const rootId = ensureAreaRoot(db, revisionId, area, actor, now());
  const parent = folderId === null ? rootId : Number(folderId);
  const parentRow = db.prepare('SELECT id, revision_id, area FROM md_revision_area_folder WHERE id = ?')
    .get(parent) as { id: number; revision_id: number; area: Area } | undefined;
  if (!parentRow || Number(parentRow.revision_id) !== revisionId || parentRow.area !== area) {
    throw AppError.notFound('目录不存在或不属于该版本资料区');
  }
  const folders = db.prepare(
    `SELECT id, name, is_system FROM md_revision_area_folder
      WHERE revision_id = ? AND area = ? AND parent_id = ? AND is_system = 0 ORDER BY name`,
  ).all(revisionId, area, parent) as Array<{ id: number; name: string; is_system: number }>;
  const files = db.prepare(
    `SELECT id, name, file_size, mime_type, uploader_name, uploaded_at, sha256
       FROM md_revision_area_file WHERE revision_id = ? AND area = ? AND folder_id = ? ORDER BY uploaded_at DESC`,
  ).all(revisionId, area, parent) as Array<Record<string, unknown>>;
  const childCounts = db.prepare(
    `SELECT parent_id, COUNT(*) AS c FROM md_revision_area_folder WHERE revision_id = ? AND area = ? AND parent_id IS NOT NULL GROUP BY parent_id`,
  ).all(revisionId, area) as Array<{ parent_id: number; c: number }>;
  const fileCounts = db.prepare(
    `SELECT folder_id, COUNT(*) AS c FROM md_revision_area_file WHERE revision_id = ? AND area = ? GROUP BY folder_id`,
  ).all(revisionId, area) as Array<{ folder_id: number; c: number }>;
  const folderMap = new Map(childCounts.map((row) => [Number(row.parent_id), Number(row.c)]));
  const fileMap = new Map(fileCounts.map((row) => [Number(row.folder_id), Number(row.c)]));
  const areaCounts = db.prepare(
    'SELECT area, COUNT(*) AS c FROM md_revision_area_file WHERE revision_id = ? GROUP BY area',
  ).all(revisionId) as Array<{ area: Area; c: number }>;
  const visibleFileCount = areaCounts.reduce((sum, row) => sum + Number(row.c), 0);
  return {
    revision,
    rights,
    fileCount: visibleFileCount,
    fileLimit: MAX_FILES_PER_REVISION,
    remaining: Math.max(0, MAX_FILES_PER_REVISION - visibleFileCount),
    overLimit: visibleFileCount > MAX_FILES_PER_REVISION,
    capabilities: rights.capabilities,
    quota: {
      used: visibleFileCount, limit: MAX_FILES_PER_REVISION,
      remaining: Math.max(0, MAX_FILES_PER_REVISION - visibleFileCount),
      overLimit: visibleFileCount > MAX_FILES_PER_REVISION,
    },
    nodes: [
      ...folders.map((row) => ({
        kind: 'folder' as const, id: Number(row.id), name: row.name, system: false,
        fileCount: fileMap.get(Number(row.id)) ?? 0, folderCount: folderMap.get(Number(row.id)) ?? 0,
      })),
      ...files.map((row) => ({
        kind: 'file' as const, id: Number(row.id), name: String(row.name), size: Number(row.file_size),
        mime: String(row.mime_type), uploader: String(row.uploader_name), uploadedAt: String(row.uploaded_at),
        sha256: String(row.sha256),
        capabilities: {
          read: rights.areas[area].read,
          preview: rights.areas[area].preview,
          download: rights.areas[area].download,
          edit: rights.areas[area].edit,
        },
      })),
    ],
  };
}

 
function assertDraftOwner(db: Db, revision: RevisionRow, actor: Actor): void {
  if (revision.status !== 'draft') throw AppError.forbidden('该版本已冻结或已发布，只读');
  if (maintainerOf(db, Number(revision.material_id)) !== actor.username) {
    throw AppError.forbidden('只有当前维护人可以维护资料；移交需由有交接权的人办理');
  }
}

export function createAreaFolder(
  db: Db, actor: Actor, materialId: number, revisionId: number,
  input: { area: Area; parentId: number | null; name: string },
): { id: number; name: string } {
  const revision = revisionOf(db, materialId, revisionId);
  assertDraftOwner(db, revision, actor);
  const name = input.name.trim();
  if (!name || name.length > 100) throw AppError.badRequest('目录名长度需在 1–100 之间');
  return db.transaction(() => {
    const rootId = ensureAreaRoot(db, revisionId, input.area, actor, now());
    const parent = input.parentId === null ? rootId : Number(input.parentId);
    const parentRow = db.prepare('SELECT revision_id, area FROM md_revision_area_folder WHERE id = ?')
      .get(parent) as { revision_id: number; area: Area } | undefined;
    if (!parentRow || Number(parentRow.revision_id) !== revisionId || parentRow.area !== input.area) {
      throw AppError.notFound('父目录不存在或不属于该资料区');
    }
    const duplicate = db.prepare(
      'SELECT id FROM md_revision_area_folder WHERE revision_id = ? AND area = ? AND parent_id = ? AND name = ?',
    ).get(revisionId, input.area, parent, name);
    if (duplicate) throw AppError.conflict('同一位置已有同名目录');
    const id = Number(db.prepare(
      `INSERT INTO md_revision_area_folder (revision_id, area, parent_id, name, is_system, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(revisionId, input.area, parent, name, actor.username, now(), now()).lastInsertRowid);
    audit(db, {
      entity_type: 'md_revision_area_folder', entity_id: id, action: 'folder_create',
      after_value: { materialId, revisionId, area: input.area, parentId: parent, name }, operator: actor.username,
    });
    return { id, name };
  }).immediate();
}

export type UploadedAreaFile = {
  originalname: string;
  mimetype?: string;
  size: number;
  /** diskStorage 落下的临时文件；生产上传走这一条 */
  path?: string;
  /** 兼容既有单测/内存调用；生产路由不再使用 */
  buffer?: Buffer;
};

/** 增量摘要：4 MiB 一块读临时文件，不把整份内容读进内存。 */
async function sha256OfFile(filePath: string, isAborted?: () => boolean): Promise<string> {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
  try {
    for await (const chunk of stream) {
      if (isAborted?.()) {
        stream.destroy();
        throw AppError.badRequest('上传已中断，临时文件已清理');
      }
      hash.update(chunk as Buffer);
    }
  } finally {
    stream.destroy();
  }
  return hash.digest('hex');
}

 
export async function uploadAreaFile(
  db: Db, uploadDir: string, actor: Actor, materialId: number, revisionId: number,
  input: { area: Area; folderId: number | null },
  file: UploadedAreaFile | undefined,
  options: { isAborted?: () => boolean } = {},
  files: UploadFileStore = uploadFileStore,
): Promise<{ id: number; name: string; sha256: string }> {
  if (!file) throw AppError.badRequest('请选择要上传的文件');
  if (file.size > MAX_FILE_BYTES) throw AppError.badRequest('单个文件不得超过 300MB');
  const streaming = typeof file.path === 'string' && file.path.length > 0;
  if (!streaming && !file.buffer) throw AppError.badRequest('上传内容不完整，请重新上传');
  if (options.isAborted?.()) throw AppError.badRequest('上传已中断，临时文件已清理');

  const revision = revisionOf(db, materialId, revisionId);
  assertDraftOwner(db, revision, actor);
  const name = safeFileName(file.originalname);
  const storedName = `${randomUUID()}${path.extname(name).slice(0, 16)}`;
  const finalPath = path.join(uploadDir, storedName);
  const tempPath = streaming ? String(file.path) : null;
  const sha256 = streaming
    ? await sha256OfFile(tempPath as string, options.isAborted)
    : createHash('sha256').update(file.buffer as Buffer).digest('hex');

  let archived = false;
  try {
    const id = db.transaction(() => {
      if (options.isAborted?.()) throw AppError.badRequest('上传已中断，临时文件已清理');
      // 归档前重查：版本仍是草稿、仍是当前维护人、文件数未满、目标目录仍属于该区。
      const current = revisionOf(db, materialId, revisionId);
      assertDraftOwner(db, current, actor);
      const used = db.prepare('SELECT COUNT(*) AS c FROM md_revision_area_file WHERE revision_id = ?')
        .get(revisionId) as { c: number };
      if (Number(used.c) >= MAX_FILES_PER_REVISION) {
        throw AppError.badRequest(`每个版本研发+采购合计最多 ${MAX_FILES_PER_REVISION} 个文件（含子目录）`);
      }
      const rootId = ensureAreaRoot(db, revisionId, input.area, actor, now());
      const folderId = input.folderId === null ? rootId : Number(input.folderId);
      const folderRow = db.prepare('SELECT revision_id, area FROM md_revision_area_folder WHERE id = ?')
        .get(folderId) as { revision_id: number; area: Area } | undefined;
      if (!folderRow || Number(folderRow.revision_id) !== revisionId || folderRow.area !== input.area) {
        throw AppError.notFound('目标目录不存在或不属于该资料区');
      }
      if (options.isAborted?.()) throw AppError.badRequest('上传已中断，临时文件已清理');

      if (streaming) {
        fs.renameSync(tempPath as string, finalPath);
        archived = true;
      } else {
        files.write(uploadDir, storedName, file.buffer as Buffer);
        archived = true;
      }
      // rename 之后、入库之前再确认一次：断线时 catch 会删掉刚归档的文件，不留下残行。
      if (options.isAborted?.()) throw AppError.badRequest('上传已中断，临时文件已清理');
      const inserted = Number(db.prepare(
        `INSERT INTO md_revision_area_file
           (revision_id, area, folder_id, name, stored_name, file_size, mime_type, sha256, uploader_id, uploader_name, uploaded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(revisionId, input.area, folderId, name, storedName, file.size,
        file.mimetype || 'application/octet-stream', sha256, actor.userId, actor.username, now()).lastInsertRowid);
      audit(db, {
        entity_type: 'md_revision_area_file', entity_id: inserted, action: 'file_upload',
        after_value: { materialId, revisionId, area: input.area, folderId, name, size: file.size, sha256 },
        operator: actor.username,
      });
      return inserted;
    }).immediate();
    return { id, name, sha256 };
  } catch (error) {
    if (tempPath) {
      try { fs.rmSync(tempPath, { force: true }); } catch { /* 尽力而为 */ }
    }
    if (archived) {
      try { fs.rmSync(finalPath, { force: true }); } catch { /* 尽力而为 */ }
    } else if (!streaming) {
      files.remove(uploadDir, storedName);
    }
    throw error;
  }
}

export function fileForDownload(db: Db, materialId: number, revisionId: number, fileId: number) {
  revisionOf(db, materialId, revisionId);
  const row = db.prepare(
    `SELECT id, revision_id, area, folder_id, name, stored_name, file_size, mime_type, sha256, uploader_name, uploaded_at
       FROM md_revision_area_file WHERE id = ? AND revision_id = ?`,
  ).get(fileId, revisionId) as Record<string, unknown> | undefined;
  if (!row) throw AppError.notFound('文件不存在');
  return {
    id: Number(row.id), name: String(row.name), storedName: String(row.stored_name),
    size: Number(row.file_size), mime: String(row.mime_type), sha256: String(row.sha256),
    uploader: String(row.uploader_name), uploadedAt: String(row.uploaded_at), area: String(row.area) as Area,
  };
}

/**
 * M-预览消费的派生读取授权。
 *
 * 返回只读元信息，不返回 storedName、服务器路径或原文件字节。调用方可以据此生成
 * Word/Excel/PPT/PDF/DWG/STEP 的派生呈现，但不得把预览路由实现成 `res.download`，
 * 也不得把 `originalDownload` 当成前端自报字段——原件仍只能走独立下载路由并按资料区判权。
 */
export type DerivedPreviewAccess = {
  materialId: number;
  revisionId: number;
  fileId: number;
  area: Area;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  uploader: string;
  uploadedAt: string;
  readOnly: true;
  previewOnly: true;
  originalDownload: boolean;
};

export function derivedPreviewAccessOf(
  db: Db, actor: Actor, materialId: number, revisionId: number, fileId: number,
): DerivedPreviewAccess {
  const revision = revisionOf(db, materialId, revisionId);
  const file = fileForDownload(db, materialId, revisionId, fileId);
  const rights = contentRightsOf(db, actor, materialId, revision);
  const access = rights.areas[file.area];
  if (!access.read || !access.preview) {
    throw AppError.forbidden(access.reason ?? '当前会话不能预览该文件');
  }
  return {
    materialId, revisionId, fileId,
    area: file.area,
    name: file.name,
    mime: file.mime,
    size: file.size,
    sha256: file.sha256,
    uploader: file.uploader,
    uploadedAt: file.uploadedAt,
    readOnly: true,
    previewOnly: true,
    originalDownload: access.download,
  };
}

 
export function recordDownload(
  db: Db, actor: Actor, materialId: number, revisionId: number, fileId: number, entryPoint: string,
): void {
  db.prepare(
    `INSERT INTO md_revision_download_log (file_id, revision_id, material_id, user_id, username, downloaded_at, request_id)
     VALUES (?, ?, ?, ?, ?, ?, NULL)`,
  ).run(fileId, revisionId, materialId, actor.userId, actor.username, now());
  audit(db, {
    entity_type: 'md_revision_area_file', entity_id: fileId, action: 'file_download',
    after_value: { materialId, revisionId, fileId }, operator: actor.username, entry_point: entryPoint,
  });
}


/* ───────────────────────── BOM：按具体版本读取 ───────────────────────── */

export type BomRow = {
  id: number; position: string | null; qty: number; unit: string;
  childMaterialId: number;
  /** 永久号原值；旧料为 null（不拼成 "null"）。界面显示请用 childDisplayNo */
  childPlmNo: string | null;
  /** 展示用物料号：稳定身份=永久号；旧料=有效旧号；无有效号=未发号 */
  childDisplayNo: string;
  childRevisionId: number;
  childRevisionLabel: string | null; childStatus: string; childMaturity: string | null; childName: string;
  /** 该**确切版本**的规格快照（旧版行不能用物料当前规格顶替） */
  childSpec: string | null;
  /** 该行能否进入新发布；不可用时 `reason` 直接可显示（D5/D6） */
  availability: BomAvailability;
};

 
export function listBom(
  db: Db, subject: { userId: number }, materialId: number, revisionId: number,
): { available: boolean; rows: BomRow[] } {
  revisionOf(db, materialId, revisionId);
  assertStructureReadable(db, subject, materialId, revisionId);
  const rows = db.prepare(
    `SELECT b.id, b.position, b.qty, b.unit,
            m.id AS child_material_id, m.plm_no, m.mat_code, m.identity_model,
            m.status AS material_status, m.deleted_at, m.mat_name,
            cr.id AS child_revision_id, cr.revision_label, cr.status, cr.maturity, cr.name_key, cr.spec
       FROM md_revision_bom_line b
       JOIN md_material_revision cr ON cr.id = b.child_revision_id
       JOIN md_material m ON m.id = cr.material_id
      WHERE b.parent_revision_id = ?
      ORDER BY b.position, b.id`,
  ).all(revisionId) as Array<Record<string, unknown>>;
  return {
    available: rows.length > 0,
    rows: rows.map((row) => {
      const displayNo = materialDisplayNo({
        identityModel: String(row.identity_model ?? ''),
        plmNo: row.plm_no === null ? null : String(row.plm_no),
        matCode: row.mat_code === null ? null : String(row.mat_code),
      });
      return {
      id: Number(row.id), position: row.position === null ? null : String(row.position),
      qty: Number(row.qty), unit: String(row.unit),
      childMaterialId: Number(row.child_material_id),
      childPlmNo: row.plm_no === null ? null : String(row.plm_no),
      childDisplayNo: displayNo,
      childRevisionId: Number(row.child_revision_id),
      childRevisionLabel: row.revision_label === null ? null : String(row.revision_label),
      childStatus: String(row.status),
      childMaturity: row.maturity === null || row.maturity === undefined ? null : String(row.maturity),
      // 名称/规格取该**确切版本**的快照：旧版行的名称可能与物料当前名不同
      childName: String(row.name_key ?? row.mat_name ?? ''),
      childSpec: row.spec === null || row.spec === undefined ? null : String(row.spec),
      availability: availabilityOf({
        plmNo: row.plm_no === null ? null : String(row.plm_no),
        displayNo,
        materialStatus: String(row.material_status ?? ''),
        deletedAt: row.deleted_at === null ? null : String(row.deleted_at),
        revisionStatus: String(row.status ?? ''),
        revisionLabel: row.revision_label === null ? null : String(row.revision_label),
      }),
      };
    }),
  };
}

export type BomCheckView = {
  revisionId: number;
  applicable: boolean;
  passed: boolean;
  issues: BomRuleIssue[];
  summary: BomRuleSummary;
  note: string;
};

/**
 * 草稿发布前六项检查（只读）。
 *
 * - 已发布/历史版本：`applicable=false`，不计算、不报问题——历史版本只读，不能拿新规则去改它；
 * - 非 BOM 物料（没有行）：`passed=true`，不因“没有 BOM”被拦；
 * - 草稿：逐行返回六项问题，页面与提交复核共用 `bomRuleIssuesOfRevision` 同一份判定。
 */
export function bomCheckOf(
  db: Db, subject: { userId: number }, materialId: number, revisionId: number,
): BomCheckView {
  const revision = revisionOf(db, materialId, revisionId);
  assertStructureReadable(db, subject, materialId, revisionId);
  if (revision.status !== 'draft') {
    return {
      revisionId, applicable: false, passed: true, issues: [],
      summary: summarizeBomRuleIssues([]),
      note: '已发布/冻结版本只读：六项检查只在草稿提交前执行，不改历史版本',
    };
  }
  const issues = bomRuleIssuesOfRevision(db, materialId, revisionId, {
    canSeeMaterial: (childMaterialId) => canReadEntity(db, subject, 'material', childMaterialId),
  });
  const summary = summarizeBomRuleIssues(issues);
  const lineCount = Number((db.prepare('SELECT COUNT(*) AS c FROM md_revision_bom_line WHERE parent_revision_id = ?')
    .get(revisionId) as { c: number }).c);
  return {
    revisionId, applicable: true, passed: summary.passed, issues, summary,
    note: issues.length > 0
      ? `六项检查有 ${summary.total} 项未通过：按行提示处理后才能提交；不自动合并版本、不自动替换子件`
      : lineCount === 0
        ? '该版本没有 BOM 行：六项检查不适用（非 BOM 物料不受此限制）'
        : '六项检查通过',
  };
}

export type ParentRow = {
  bomLineId: number; parentMaterialId: number;
  /** 永久号原值；旧料为 null。界面显示请用 parentDisplayNo */
  parentPlmNo: string | null;
  /** 展示用物料号（规则同 BOM 行） */
  parentDisplayNo: string;
  parentRevisionId: number; parentRevisionLabel: string | null; parentStatus: string; parentName: string;
  position: string | null; qty: number;
};

 
export function listParents(
  db: Db, subject: { userId: number }, materialId: number, revisionId: number,
): { available: boolean; rows: ParentRow[] } {
  revisionOf(db, materialId, revisionId);
  const rows = db.prepare(
    `SELECT b.id, b.position, b.qty,
            pm.id AS parent_material_id, pm.plm_no, pm.mat_code, pm.identity_model,
            pr.id AS parent_revision_id,
            pr.revision_label, pr.status, pr.name_key
       FROM md_revision_bom_line b
       JOIN md_material_revision pr ON pr.id = b.parent_revision_id
       JOIN md_material pm ON pm.id = pr.material_id
      WHERE b.child_revision_id = ?
      ORDER BY pm.plm_no, pr.revision_seq`,
  ).all(revisionId) as Array<Record<string, unknown>>;
  const mapped = rows
    .map((row) => ({
      bomLineId: Number(row.id), parentMaterialId: Number(row.parent_material_id),
      parentPlmNo: row.plm_no === null ? null : String(row.plm_no),
      parentDisplayNo: materialDisplayNo({
        identityModel: String(row.identity_model ?? ''),
        plmNo: row.plm_no === null ? null : String(row.plm_no),
        matCode: row.mat_code === null ? null : String(row.mat_code),
      }),
      parentRevisionId: Number(row.parent_revision_id),
      parentRevisionLabel: row.revision_label === null ? null : String(row.revision_label),
      parentStatus: String(row.status), parentName: String(row.name_key),
      position: row.position === null ? null : String(row.position), qty: Number(row.qty),
    }))
    // 源结构读：父物料不可读 → 不返回这一行（不确认“它用了本件”）
    .filter((row) => canReadStructure(db, subject, row.parentMaterialId));
  return {
    available: mapped.length > 0,
    rows: mapped,
  };
}

/* ───────────────── BOM 行新增（位号选填，留空可保存与发布） ───────────────── */

/** 一颗可选子件的版本清单；`inBom` 表示本父版本里已引用过这颗子件物料 */
export type BomChildOption = {
  materialId: number; plmNo: string | null;
  /** 展示用物料号（旧料显示有效旧号；无号显示“未发号”） */
  displayNo: string;
  name: string; spec: string | null;
  /** 已发布 / 当前草稿 / 当前草稿在审（frozen）；在审冻结的版本客户端不得作为新行来源 */
  revisions: Array<{ id: number; label: string | null; maturity: string | null; unit: string; status: 'draft' | 'published' | 'frozen' }>;
  inBom: boolean;
};

/**
 * BOM 子件候选。
 *
 * 09 联合申请：草稿父件可以明确引用**确切的子草稿版本**，因此候选同时列出：
 * - 该物料当前草稿（status=draft，唯一一份，按指针取）；
 * - 该物料全部已发布版本。
 * 冻结/已废止版本不列（在审件不能改、也不能再被新申请引用）。
 *
 * 关键词匹配 PLM 号、名称、规格与历史 mat_code（老数据可能只有 mat_code）。
 * 这是**办理引用**的入口，不是“发现物料”的入口：带锚点且不可读的物料不出现；
 * 能否引用在 `addBomLine` 里再判一次（服务端硬闸）。
 */
export function bomChildCandidates(
  db: Db, subject: { userId: number }, materialId: number, revisionId: number, keyword: string,
): { items: BomChildOption[]; total: number } {
  revisionOf(db, materialId, revisionId);
  const term = keyword.trim();
  if (!term) return { items: [], total: 0 };
  const like = `%${term}%`;
  const hidden = hiddenMaterialFilter(db, subject, 'm');
  const rows = db.prepare(`
    SELECT m.id, m.plm_no, m.mat_code, m.identity_model, m.mat_name, m.mat_spec
      FROM md_material m
     WHERE m.deleted_at IS NULL AND m.id <> ?
       AND m.status NOT IN ('disabled', 'scrapped')
       AND (COALESCE(m.plm_no, '') LIKE ? OR m.mat_name LIKE ?
            OR COALESCE(m.mat_spec, '') LIKE ? OR COALESCE(m.mat_code, '') LIKE ?)
       AND ${hidden.sql}
     ORDER BY CASE WHEN m.plm_no = ? THEN 0 ELSE 1 END, m.id DESC
     LIMIT 20
  `).all(materialId, like, like, like, like, ...hidden.params, term) as Array<{
    id: number; plm_no: string | null; mat_code: string | null; identity_model: string;
    mat_name: string; mat_spec: string | null;
  }>;
  const used = new Set((db.prepare(`
    SELECT r.material_id FROM md_revision_bom_line b
      JOIN md_material_revision r ON r.id = b.child_revision_id
     WHERE b.parent_revision_id = ?
  `).all(revisionId) as Array<{ material_id: number }>).map((row) => Number(row.material_id)));
  const items: BomChildOption[] = [];
  for (const row of rows) {
    const revisions = db.prepare(`
      SELECT r.id, r.revision_label, r.maturity, r.unit, r.status
        FROM md_material_revision r
       WHERE r.material_id = ?
         AND (r.status = 'published'
              OR r.id = (SELECT p.current_draft_revision_id FROM md_material_pointer p WHERE p.material_id = ?))
       ORDER BY CASE r.status WHEN 'draft' THEN 0 ELSE 1 END, r.revision_seq DESC
    `).all(row.id, row.id) as Array<{
      id: number; revision_label: string | null; maturity: string | null; unit: string; status: 'draft' | 'published' | 'frozen';
    }>;
    if (!revisions.length) continue;
    items.push({
      materialId: Number(row.id), plmNo: row.plm_no,
      displayNo: materialDisplayNo({
        identityModel: row.identity_model,
        plmNo: row.plm_no,
        matCode: row.mat_code,
      }),
      name: String(row.mat_name), spec: row.mat_spec,
      revisions: revisions.map((rev) => ({
        id: Number(rev.id), label: rev.revision_label, maturity: rev.maturity, unit: String(rev.unit), status: rev.status,
      })),
      inBom: used.has(Number(row.id)),
    });
  }
  return { items, total: items.length };
}

/** 环检测最多向下走 12 层：足够覆盖现有整机层级，也避免脏数据把请求拖死 */
const MAX_BOM_DEPTH = 12;

/** 从待加入的子件版本向下找：只要碰到父物料，就说明会成环 */
function bomWouldCycle(db: Db, parentMaterialId: number, childRevisionId: number): boolean {
  const seen = new Set<number>([childRevisionId]);
  let frontier = [childRevisionId];
  for (let depth = 0; depth < MAX_BOM_DEPTH && frontier.length > 0; depth += 1) {
    const rows = db.prepare(`
      SELECT b.child_revision_id, r.material_id
        FROM md_revision_bom_line b
        JOIN md_material_revision r ON r.id = b.child_revision_id
       WHERE b.parent_revision_id IN (${frontier.map(() => '?').join(',')})
    `).all(...frontier) as Array<{ child_revision_id: number; material_id: number }>;
    const next: number[] = [];
    for (const row of rows) {
      if (Number(row.material_id) === parentMaterialId) return true;
      const id = Number(row.child_revision_id);
      if (!seen.has(id)) { seen.add(id); next.push(id); }
    }
    frontier = next;
  }
  return false;
}

 
type BomLineInput = { childRevisionId?: unknown; qty?: unknown; unit?: unknown; position?: unknown };

type PreparedBomLine = {
  childRevisionId: number;
  childMaterialId: number;
  plmNo: string | null;
  /** 展示用物料号（旧料=有效旧号；无号=未发号） */
  displayNo: string;
  childRevisionLabel: string | null;
  qty: number;
  unit: string;
  position: string | null;
};

type BomChildRevision = { id: number; label: string | null; maturity: string | null; unit: string; status?: 'draft' | 'published' | 'frozen' };

/**
 * 校验一条待写入的 BOM 行，但不落库。
 *
 * 单行新增与批量新增共用同一套判据；批量在调用前把“本批已占用”的子件物料放进
 * `usedMaterials`，因此同批两行引用同一子件（即使版本不同）也会在写库前被拒，
 * 不会出现“前半批成功、后半批失败”。
 */
function prepareBomLine(
  db: Db, actor: Actor, materialId: number, revisionId: number, input: BomLineInput,
  usedMaterials: Map<number, string | null>,
): PreparedBomLine {
  const childRevisionId = Number(input.childRevisionId);
  if (!Number.isInteger(childRevisionId) || childRevisionId <= 0) {
    throw AppError.badRequest('请选择子件的具体已发布版本或当前草稿');
  }
  const child = db.prepare(`
    SELECT r.id, r.material_id, r.status, r.revision_label, r.unit,
           m.plm_no, m.mat_code, m.identity_model, m.mat_name, m.deleted_at,
           m.status AS material_status
      FROM md_material_revision r
      JOIN md_material m ON m.id = r.material_id
     WHERE r.id = ?
  `).get(childRevisionId) as {
    id: number; material_id: number; status: string; revision_label: string | null; unit: string;
    plm_no: string | null; mat_code: string | null; identity_model: string;
    mat_name: string; deleted_at: string | null; material_status: string;
  } | undefined;
  if (!child) throw AppError.notFound('子件版本不存在');
  const displayNo = materialDisplayNo({
    identityModel: child.identity_model,
    plmNo: child.plm_no,
    matCode: child.mat_code,
  });
  if (!canReadEntity(db, { userId: actor.userId }, 'material', Number(child.material_id))) {
    throw AppError.forbidden('没有引用该子件的权限：需要该物料的对象读取授权；物料基础信息可在物料库查看');
  }
  if (child.deleted_at) throw AppError.conflict('该子件物料已删除，不能加入 BOM');
  const childStatus = String(child.status);
  if (childStatus !== 'published' && childStatus !== 'draft') {
    const label: Record<string, string> = { frozen: '在审冻结', abandoned: '已废止' };
    throw AppError.conflict(
      `子件 ${displayNo} 的 ${child.revision_label ?? '当前版本'} 是${label[childStatus] ?? childStatus}，不能加入 BOM；`
      + '只能引用已发布版本或该物料当前草稿',
    );
  }
  if (childStatus === 'draft') {
    const pointer = db.prepare('SELECT current_draft_revision_id FROM md_material_pointer WHERE material_id = ?')
      .get(Number(child.material_id)) as { current_draft_revision_id: number | null } | undefined;
    if (!pointer || Number(pointer.current_draft_revision_id) !== Number(child.id)) {
      throw AppError.conflict(`子件 ${displayNo} 的 ${child.revision_label ?? '该版本'} 不是当前草稿，不能再被引用`);
    }
  }
  if (String(child.material_status) === 'disabled' || String(child.material_status) === 'scrapped') {
    throw AppError.conflict('该子件物料已停用或废止，不能加入新 BOM');
  }
  if (Number(child.material_id) === materialId) {
    throw AppError.conflict('不能把物料自身加入自己的 BOM');
  }
  const childMaterialId = Number(child.material_id);
  if (usedMaterials.has(childMaterialId)) {
    throw AppError.conflict(
      `同一父版本内，子件 ${displayNo} 已有版本 ${usedMaterials.get(childMaterialId) ?? '—'}（每颗子件只允许一个版本；同批重复也会被拒）`,
    );
  }
  const duplicate = db.prepare(`
    SELECT b.id, r.revision_label
      FROM md_revision_bom_line b
      JOIN md_material_revision r ON r.id = b.child_revision_id
     WHERE b.parent_revision_id = ? AND r.material_id = ?
     LIMIT 1
  `).get(revisionId, childMaterialId) as { id: number; revision_label: string | null } | undefined;
  if (duplicate) {
    throw AppError.conflict(
      `同一父版本内，子件 ${displayNo} 已有版本 ${duplicate.revision_label ?? '—'}（每颗子件只允许一个版本）`,
    );
  }
  if (bomWouldCycle(db, materialId, childRevisionId)) {
    throw AppError.conflict(`加入后会形成循环引用：${displayNo} 的下级已经引用了本物料`);
  }

  const qty = Number(input.qty);
  if (!Number.isFinite(qty) || qty <= 0) throw AppError.badRequest('数量必须大于 0');
  if (qty > 1_000_000_000) throw AppError.badRequest('数量超出可用范围');
  const unit = String(input.unit ?? '').trim() || String(child.unit ?? '个');
  if (unit.length > 20) throw AppError.badRequest('单位长度不能超过 20 个字符');
  /** 位号：选填。空白一律归一为 NULL，不做格式/唯一性校验（Q2=A） */
  const position = String(input.position ?? '').trim();
  if (position.length > 200) throw AppError.badRequest('位号长度不能超过 200 个字符');

  return {
    childRevisionId,
    childMaterialId,
    plmNo: child.plm_no,
    displayNo,
    childRevisionLabel: child.revision_label,
    qty,
    unit,
    position: position || null,
  };
}

function insertBomLineRow(
  db: Db, actor: Actor, revisionId: number, prepared: PreparedBomLine, entryPoint: string, requestId?: string,
): { id: number } {
  const at = now();
  const info = db.prepare(`
    INSERT INTO md_revision_bom_line (parent_revision_id, child_revision_id, position, qty, unit, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(revisionId, prepared.childRevisionId, prepared.position, prepared.qty, prepared.unit, at);
  const id = Number(info.lastInsertRowid);
  audit(db, {
    entity_type: 'md_revision_bom_line', entity_id: id, action: 'add',
    before_value: null,
    after_value: {
      parentRevisionId: revisionId, childRevisionId: prepared.childRevisionId,
      childPlmNo: prepared.plmNo, childDisplayNo: prepared.displayNo,
      childRevisionLabel: prepared.childRevisionLabel, position: prepared.position, qty: prepared.qty, unit: prepared.unit,
      ...(requestId ? { batchRequestId: requestId } : {}),
    },
    operator: actor.username, entry_point: entryPoint,
    reason: prepared.position ? '新增 BOM 行' : '新增 BOM 行（位号留空）',
  });
  return { id };
}

export function addBomLine(
  db: Db, actor: Actor, materialId: number, revisionId: number, input: BomLineInput,
): { id: number; childRevisionId: number; position: string | null; qty: number; unit: string } {
  const revision = revisionOf(db, materialId, revisionId);
  assertDraftOwner(db, revision, actor);
  const prepared = prepareBomLine(db, actor, materialId, revisionId, input, new Map());
  return db.transaction(() => {
    const { id } = insertBomLineRow(db, actor, revisionId, prepared, 'material-folder:bom');
    return { id, childRevisionId: prepared.childRevisionId, position: prepared.position, qty: prepared.qty, unit: prepared.unit };
  })();
}

/* ─────────── 草稿行整改：改数量/位号、换版/换料、删除（D5/D6/Q1/Q2） ─────────── */

/**
 * 一行 BOM 的整改选项：当前版本 + 该子件全部已发布版本与当前草稿。
 *
 * 已发布版本与当前草稿会列出；在审冻结不在候选中。`usable=false` 时说明整颗物料不可用（停用/报废/已删除），
 * 此时换版无用，只能换料或删行。界面据此决定显示哪个入口，但最终判定在服务层。
 */
export type BomLineOptionVersion = {
  revisionId: number; label: string | null; spec: string; unit: string; revisionSeq: number;
  status: 'draft' | 'published';
  latest: boolean; usable: boolean;
};

export type BomLineContext = {
  lineId: number; childMaterialId: number;
  /** 永久号原值；旧料为 null。界面显示请用 childDisplayNo */
  childPlmNo: string | null;
  /** 展示用物料号（稳定身份=永久号；旧料=有效旧号；无号=未发号） */
  childDisplayNo: string;
  childName: string;
  /** 该**确切版本**的规格快照（不是物料当前规格） */
  childSpec: string | null;
  childRevisionId: number; childRevisionLabel: string | null;
  position: string | null; qty: number; unit: string;
  materialUsable: boolean; materialReason: string | null;
  availability: BomAvailability;
  /** 该行的六项检查问题（与发布前检查同一份判定） */
  ruleIssues: BomRuleIssue[];
  versions: BomLineOptionVersion[];
};

export function bomLineContext(
  db: Db, subject: { userId: number }, materialId: number, revisionId: number, lineId: number,
): BomLineContext {
  revisionOf(db, materialId, revisionId);
  assertStructureReadable(db, subject, materialId, revisionId);
  const row = db.prepare(`
    SELECT b.id, b.position, b.qty, b.unit, b.child_revision_id,
           m.id AS child_material_id, m.plm_no, m.mat_code, m.identity_model,
           m.mat_name, m.status AS material_status, m.deleted_at,
           cr.status AS revision_status, cr.revision_label,
           NULLIF(cr.name_key, '') AS revision_name, cr.spec AS revision_spec
      FROM md_revision_bom_line b
      JOIN md_material_revision cr ON cr.id = b.child_revision_id
      JOIN md_material m ON m.id = cr.material_id
     WHERE b.id = ? AND b.parent_revision_id = ?
  `).get(lineId, revisionId) as Record<string, unknown> | undefined;
  if (!row) throw AppError.notFound('这一行不属于该版本');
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
  });
  const materialUsable = !['child_deleted', 'child_disabled', 'child_scrapped'].includes(availability.code);
  const versions = db.prepare(`
    SELECT r.id, r.revision_label, r.revision_seq, r.spec, r.unit, r.status
      FROM md_material_revision r
     WHERE r.material_id = ?
       AND (r.status = 'published'
            OR r.id = (SELECT p.current_draft_revision_id FROM md_material_pointer p WHERE p.material_id = ?))
     ORDER BY CASE r.status WHEN 'draft' THEN 0 ELSE 1 END, r.revision_seq DESC
  `).all(Number(row.child_material_id), Number(row.child_material_id)) as Array<{
    id: number; revision_label: string | null; revision_seq: number; spec: string; unit: string;
    status: 'draft' | 'published';
  }>;
  const publishedIds = versions.filter((version) => version.status === 'published').map((version) => Number(version.id));
  return {
    lineId: Number(row.id),
    childMaterialId: Number(row.child_material_id),
    childPlmNo: row.plm_no === null ? null : String(row.plm_no),
    childDisplayNo: displayNo,
    childName: String(row.revision_name ?? row.mat_name ?? ''),
    childSpec: row.revision_spec === null || row.revision_spec === undefined ? null : String(row.revision_spec),
    childRevisionId: Number(row.child_revision_id),
    childRevisionLabel: row.revision_label === null ? null : String(row.revision_label),
    position: row.position === null ? null : String(row.position),
    qty: Number(row.qty), unit: String(row.unit),
    materialUsable,
    materialReason: availability.usable ? null : availability.reason,
    availability,
    ruleIssues: bomRuleIssuesOfRevision(db, materialId, revisionId, {
      canSeeMaterial: (childMaterialId) => canReadEntity(db, subject, 'material', childMaterialId),
    }).filter((issue) => issue.lineId === Number(row.id)),
    versions: versions.map((version) => ({
      revisionId: Number(version.id),
      label: version.revision_label,
      spec: String(version.spec),
      unit: String(version.unit),
      revisionSeq: Number(version.revision_seq),
      status: version.status,
      latest: version.status === 'published' && Number(version.id) === publishedIds[0],
      usable: materialUsable && (version.status === 'published' || version.status === 'draft'),
    })),
  };
}

function bomLineRowOf(db: Db, revisionId: number, lineId: number): {
  id: number; child_revision_id: number; position: string | null; qty: number; unit: string;
} {
  const row = db.prepare(
    'SELECT id, child_revision_id, position, qty, unit FROM md_revision_bom_line WHERE id = ? AND parent_revision_id = ?',
  ).get(lineId, revisionId) as { id: number; child_revision_id: number; position: string | null; qty: number; unit: string } | undefined;
  if (!row) throw AppError.notFound('这一行不属于该版本');
  return row;
}

/** 改数量与位号（位号选填，留空存 NULL）；单位可一并修正，但版本/子件不变 */
export function updateBomLine(
  db: Db, actor: Actor, materialId: number, revisionId: number, lineId: number,
  input: { qty?: unknown; position?: unknown; unit?: unknown },
): { id: number; qty: number; unit: string; position: string | null } {
  const revision = revisionOf(db, materialId, revisionId);
  assertDraftOwner(db, revision, actor);
  const row = bomLineRowOf(db, revisionId, lineId);

  let qty = Number(row.qty);
  if (input.qty !== undefined) {
    qty = Number(input.qty);
    if (!Number.isFinite(qty) || qty <= 0) throw AppError.badRequest('数量必须大于 0');
    if (qty > 1_000_000_000) throw AppError.badRequest('数量超出可用范围');
  }
  let unit = String(row.unit);
  if (input.unit !== undefined) {
    unit = String(input.unit ?? '').trim() || String(row.unit);
    if (unit.length > 20) throw AppError.badRequest('单位长度不能超过 20 个字符');
  }
  let position = row.position;
  if (input.position !== undefined) {
    const text = String(input.position ?? '').trim();
    if (text.length > 200) throw AppError.badRequest('位号长度不能超过 200 个字符');
    position = text || null;
  }
  if (qty === Number(row.qty) && unit === String(row.unit) && position === row.position) {
    return { id: row.id, qty, unit, position };
  }
  db.transaction(() => {
    db.prepare('UPDATE md_revision_bom_line SET qty = ?, unit = ?, position = ? WHERE id = ?')
      .run(qty, unit, position, row.id);
    audit(db, {
      entity_type: 'md_revision_bom_line', entity_id: row.id, action: 'update',
      before_value: { qty: Number(row.qty), unit: String(row.unit), position: row.position },
      after_value: { qty, unit, position },
      operator: actor.username, entry_point: 'material-folder:bom',
      reason: '草稿行整改：修改数量/位号',
    });
  })();
  return { id: row.id, qty, unit, position };
}

/** 删除草稿 BOM 行（连同该行的版本决策记录）；旧父版的行不受影响 */
export function deleteBomLine(
  db: Db, actor: Actor, materialId: number, revisionId: number, lineId: number,
): { id: number; childRevisionId: number; plmNo: string; displayNo: string; revisionLabel: string | null; position: string | null; qty: number; unit: string } {
  const revision = revisionOf(db, materialId, revisionId);
  assertDraftOwner(db, revision, actor);
  ensureRevisionDraftSchemaForBom(db);
  const row = db.prepare(`
    SELECT b.id, b.child_revision_id, b.position, b.qty, b.unit,
           m.plm_no, m.mat_code, m.identity_model, cr.revision_label
      FROM md_revision_bom_line b
      JOIN md_material_revision cr ON cr.id = b.child_revision_id
      JOIN md_material m ON m.id = cr.material_id
     WHERE b.id = ? AND b.parent_revision_id = ?
  `).get(lineId, revisionId) as {
    id: number; child_revision_id: number; position: string | null; qty: number; unit: string;
    plm_no: string | null; mat_code: string | null; identity_model: string;
    revision_label: string | null;
  } | undefined;
  if (!row) throw AppError.notFound('这一行不属于该版本');
  db.transaction(() => {
    db.prepare('DELETE FROM md_revision_bom_decision WHERE revision_id = ? AND bom_line_id = ?').run(revisionId, lineId);
    db.prepare('DELETE FROM md_revision_bom_line WHERE id = ?').run(lineId);
    audit(db, {
      entity_type: 'md_revision_bom_line', entity_id: row.id, action: 'delete',
      before_value: {
        parentRevisionId: revisionId, childRevisionId: Number(row.child_revision_id), childPlmNo: row.plm_no,
        childRevisionLabel: row.revision_label, position: row.position, qty: Number(row.qty), unit: String(row.unit),
      },
      after_value: null, operator: actor.username, entry_point: 'material-folder:bom',
      reason: '草稿行整改：删除该行',
    });
  })();
  return {
    id: row.id, childRevisionId: Number(row.child_revision_id),
    plmNo: row.plm_no === null ? '' : String(row.plm_no),
    displayNo: materialDisplayNo({
      identityModel: row.identity_model,
      plmNo: row.plm_no,
      matCode: row.mat_code,
    }),
    revisionLabel: row.revision_label, position: row.position, qty: Number(row.qty), unit: String(row.unit),
  };
}

/** `md_revision_bom_decision` 由升版模块按需建表；BOM 整改也要用，不能假设它一定存在 */
function ensureRevisionDraftSchemaForBom(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS md_revision_bom_decision (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      revision_id INTEGER NOT NULL,
      bom_line_id INTEGER NOT NULL,
      child_material_id INTEGER NOT NULL,
      pinned_revision_id INTEGER NOT NULL,
      candidate_revision_id INTEGER,
      chosen_revision_id INTEGER NOT NULL,
      decision TEXT NOT NULL CHECK (decision IN ('use-latest','keep-history','unavailable')),
      reason TEXT,
      decided_by TEXT,
      decided_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (revision_id, bom_line_id)
    );
    CREATE INDEX IF NOT EXISTS idx_bom_decision_revision ON md_revision_bom_decision(revision_id);
  `);
}

/**
 * 换版 / 换料：把一行草稿 BOM 指向已发布版本或目标子件的当前草稿。
 *
 * - **不自动替换**：只有显式调用才改，且每次留痕（旧料号/旧版本 → 新料号/新版本）；
 * - 同一子件换版：选非“最新已发布版”时必须填原因（D4 历史版使用留痕）；
 * - 换料：新子件必须有可用已发布版或当前草稿，未删除、未停用/报废，且父版本内不得已有同一子件（Q1=B）；
 * - 旧父版本的行不动；这里只改当前草稿版本。
 */
export function switchBomLineChild(
  db: Db, actor: Actor, materialId: number, revisionId: number, lineId: number,
  input: { childRevisionId?: unknown; reason?: unknown },
): {
  lineId: number; childRevisionId: number; childMaterialId: number;
  /** 永久号原值；旧料为 null。界面显示请用 childDisplayNo */
  childPlmNo: string | null;
  /** 展示用物料号（旧料=有效旧号；无号=未发号） */
  childDisplayNo: string;
  childRevisionLabel: string | null; targetStatus: 'draft' | 'published';
  materialChanged: boolean; usingHistory: boolean; unit: string;
} {
  const revision = revisionOf(db, materialId, revisionId);
  assertDraftOwner(db, revision, actor);
  ensureRevisionDraftSchemaForBom(db);

  const current = db.prepare(`
    SELECT b.id, b.child_revision_id, b.unit, m.id AS child_material_id,
           m.plm_no, m.mat_code, m.identity_model
      FROM md_revision_bom_line b
      JOIN md_material_revision cr ON cr.id = b.child_revision_id
      JOIN md_material m ON m.id = cr.material_id
     WHERE b.id = ? AND b.parent_revision_id = ?
  `).get(lineId, revisionId) as {
    id: number; child_revision_id: number; unit: string; child_material_id: number;
    plm_no: string | null; mat_code: string | null; identity_model: string;
  } | undefined;
  if (!current) throw AppError.notFound('这一行不属于该版本');
  const currentDisplayNo = materialDisplayNo({
    identityModel: current.identity_model,
    plmNo: current.plm_no,
    matCode: current.mat_code,
  });

  const targetId = Number(input.childRevisionId);
  if (!Number.isInteger(targetId) || targetId <= 0) throw AppError.badRequest('请选择要换成的具体已发布版本或当前草稿');
  const target = db.prepare(`
    SELECT r.id, r.material_id, r.status, r.revision_label, r.unit,
           m.plm_no, m.mat_code, m.identity_model, m.mat_name, m.deleted_at,
           m.status AS material_status
      FROM md_material_revision r
      JOIN md_material m ON m.id = r.material_id
     WHERE r.id = ?
  `).get(targetId) as {
    id: number; material_id: number; status: string; revision_label: string | null; unit: string;
    plm_no: string | null; mat_code: string | null; identity_model: string;
    mat_name: string; deleted_at: string | null; material_status: string;
  } | undefined;
  if (!target) throw AppError.notFound('目标子件版本不存在');
  const targetDisplayNo = materialDisplayNo({
    identityModel: target.identity_model,
    plmNo: target.plm_no,
    matCode: target.mat_code,
  });
  if (!canReadEntity(db, { userId: actor.userId }, 'material', Number(target.material_id))) {
    throw AppError.forbidden('没有引用该子件的权限：需要该物料的对象读取授权；物料基础信息可在物料库查看');
  }
  if (target.deleted_at) throw AppError.conflict('目标子件物料已删除，不能引用');
  if (String(target.status) !== 'published' && String(target.status) !== 'draft') {
    throw AppError.conflict(`只能换成已发布版或当前草稿：${targetDisplayNo} 的 ${target.revision_label ?? '当前版本'} 仍是 ${target.status}`);
  }
  if (String(target.status) === 'draft') {
    const pointer = db.prepare('SELECT current_draft_revision_id FROM md_material_pointer WHERE material_id = ?')
      .get(Number(target.material_id)) as { current_draft_revision_id: number | null } | undefined;
    if (!pointer || Number(pointer.current_draft_revision_id) !== targetId) {
      throw AppError.conflict(`目标版本不是 ${targetDisplayNo} 的当前草稿，不能换用`);
    }
  }
  if (['disabled', 'scrapped'].includes(String(target.material_status))) {
    throw AppError.conflict(`目标子件 ${targetDisplayNo} 整颗已${target.material_status === 'disabled' ? '停用' : '报废'}：任何版本都不可用`);
  }
  if (Number(target.material_id) === materialId) throw AppError.conflict('不能把物料自身加入自己的 BOM');

  const sameMaterial = Number(target.material_id) === Number(current.child_material_id);
  if (sameMaterial && targetId === Number(current.child_revision_id)) {
    throw AppError.badRequest('目标版本与当前版本相同，无需更换');
  }

  let usingHistory = false;
  let reason = String(input.reason ?? '').trim();
  const targetStatus = String(target.status) as 'draft' | 'published';
  const at = now();

  if (sameMaterial) {
    const latest = db.prepare(`
      SELECT id FROM md_material_revision
       WHERE material_id = ? AND status = 'published'
       ORDER BY revision_seq DESC LIMIT 1
    `).get(Number(target.material_id)) as { id: number } | undefined;
    usingHistory = String(target.status) === 'published' && Boolean(latest) && Number(latest!.id) !== targetId;
    if (usingHistory && reason.length < 2) {
      throw AppError.badRequest('换成非最新的历史已发布版必须填写使用原因（至少 2 个字）', [
        { field: 'reason', message: '原因不能为空' },
      ]);
    }
    return db.transaction(() => {
      db.prepare('UPDATE md_revision_bom_line SET child_revision_id = ? WHERE id = ?').run(targetId, lineId);
      const decision = db.prepare(
        'SELECT id FROM md_revision_bom_decision WHERE revision_id = ? AND bom_line_id = ?',
      ).get(revisionId, lineId) as { id: number } | undefined;
      if (decision) {
        db.prepare(`UPDATE md_revision_bom_decision
            SET chosen_revision_id = ?, decision = ?, reason = ?, decided_by = ?, decided_at = ?
          WHERE id = ?`).run(
          targetId, usingHistory ? 'keep-history' : 'use-latest', usingHistory ? reason : null,
          actor.username, at, Number(decision.id),
        );
      } else {
        db.prepare(`INSERT INTO md_revision_bom_decision
            (revision_id, bom_line_id, child_material_id, pinned_revision_id, candidate_revision_id,
             chosen_revision_id, decision, reason, decided_by, decided_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          revisionId, lineId, Number(current.child_material_id), Number(current.child_revision_id),
          latest ? Number(latest.id) : null, targetId, usingHistory ? 'keep-history' : 'use-latest',
          usingHistory ? reason : null, actor.username, at, at,
        );
      }
      audit(db, {
        entity_type: 'md_revision_bom_line', entity_id: lineId, action: 'switch_version',
        before_value: { childRevisionId: Number(current.child_revision_id), childPlmNo: current.plm_no, childDisplayNo: currentDisplayNo },
        after_value: { childRevisionId: targetId, childPlmNo: target.plm_no, childDisplayNo: targetDisplayNo, childRevisionLabel: target.revision_label },
        operator: actor.username, entry_point: 'material-folder:bom',
        reason: targetStatus === 'draft'
          ? '换用当前草稿（须与父件一起走联合申请）'
          : usingHistory ? `换用历史已发布版：${reason}` : '换用最新已发布版',
      });
      return {
        lineId, childRevisionId: targetId, childMaterialId: Number(target.material_id),
        childPlmNo: target.plm_no, childDisplayNo: targetDisplayNo,
        childRevisionLabel: target.revision_label, targetStatus,
        materialChanged: false, usingHistory, unit: String(current.unit),
      };
    }).immediate();
  }

  return db.transaction(() => {
    const duplicate = db.prepare(`
      SELECT b.id, b.position, m.plm_no, m.mat_code, m.identity_model, r.revision_label
        FROM md_revision_bom_line b
        JOIN md_material_revision r ON r.id = b.child_revision_id
        JOIN md_material m ON m.id = r.material_id
       WHERE b.parent_revision_id = ? AND r.material_id = ? AND b.id <> ?
       LIMIT 1
    `).get(revisionId, Number(target.material_id), lineId) as {
      id: number; position: string | null; plm_no: string | null;
      mat_code: string | null; identity_model: string; revision_label: string | null;
    } | undefined;
    if (duplicate) {
      const duplicateDisplayNo = materialDisplayNo({
        identityModel: duplicate.identity_model,
        plmNo: duplicate.plm_no,
        matCode: duplicate.mat_code,
      });
      throw AppError.conflict(
        `同一父版本内已有子件 ${duplicateDisplayNo}（${duplicate.revision_label ?? '—'}，第 ${duplicate.position ?? '—'} 位）：每颗子件只允许一个版本，请直接删除重复行或改用其它料`,
      );
    }
    if (bomWouldCycle(db, materialId, targetId)) {
      throw AppError.conflict(`换料后会形成循环引用：${targetDisplayNo} 的下级已经引用了本物料`);
    }
    db.prepare('UPDATE md_revision_bom_line SET child_revision_id = ?, unit = ? WHERE id = ?')
      .run(targetId, String(target.unit ?? '个'), lineId);
    // 换料后原“同子件版本差异”已不适用，删掉旧决策行，避免界面继续显示旧料的 pinned/candidate
    db.prepare('DELETE FROM md_revision_bom_decision WHERE revision_id = ? AND bom_line_id = ?').run(revisionId, lineId);
    audit(db, {
      entity_type: 'md_revision_bom_line', entity_id: lineId, action: 'replace_child',
      before_value: {
        childMaterialId: Number(current.child_material_id), childPlmNo: current.plm_no,
        childDisplayNo: currentDisplayNo, childRevisionId: Number(current.child_revision_id),
      },
      after_value: {
        childMaterialId: Number(target.material_id), childPlmNo: target.plm_no,
        childDisplayNo: targetDisplayNo,
        childRevisionId: targetId, childRevisionLabel: target.revision_label, unit: String(target.unit ?? '个'),
      },
      operator: actor.username, entry_point: 'material-folder:bom',
      reason: reason
        ? `换料：${reason}`
        : targetStatus === 'draft' ? '换料（手动选择当前草稿子件）' : '换料（手动选择已发布子件）',
    });
    return {
      lineId, childRevisionId: targetId, childMaterialId: Number(target.material_id),
      childPlmNo: target.plm_no, childDisplayNo: targetDisplayNo,
      childRevisionLabel: target.revision_label, targetStatus,
      materialChanged: true, usingHistory: false, unit: String(target.unit ?? '个'),
    };
  }).immediate();
}

 

type BomResolveStatus = 'ok' | 'empty' | 'not_found' | 'self' | 'disabled' | 'no_published' | 'in_bom' | 'forbidden';

type BomResolveItem = {
  index: number;
  code: string;
  status: BomResolveStatus;
  reason?: string;
  materialId?: number;
  plmNo?: string | null;
  /** 展示用物料号（旧料=有效旧号；无号=未发号） */
  displayNo?: string;
  name?: string;
  spec?: string | null;
  revisions: BomChildRevision[];
  inBom?: boolean;
};

function selectableRevisionsOf(db: Db, materialId: number): BomChildRevision[] {
  return (db.prepare(`
    SELECT r.id, r.revision_label AS label, r.maturity, r.unit, r.status
      FROM md_material_revision r
     WHERE r.material_id = ?
       AND (r.status = 'published'
            OR r.id = (SELECT p.current_draft_revision_id FROM md_material_pointer p WHERE p.material_id = ?))
     ORDER BY CASE r.status WHEN 'draft' THEN 0 WHEN 'frozen' THEN 1 ELSE 2 END, r.revision_seq DESC
  `).all(materialId, materialId) as Array<{
    id: number; label: string | null; maturity: string | null; unit: string; status: 'draft' | 'published' | 'frozen';
  }>)
    .map((row) => ({ id: Number(row.id), label: row.label, maturity: row.maturity, unit: String(row.unit), status: row.status }));
}

function usedMaterialsOf(db: Db, revisionId: number): Map<number, string | null> {
  const rows = db.prepare(`
    SELECT r.material_id, r.revision_label
      FROM md_revision_bom_line b
      JOIN md_material_revision r ON r.id = b.child_revision_id
     WHERE b.parent_revision_id = ?
  `).all(revisionId) as Array<{ material_id: number; revision_label: string | null }>;
  return new Map(rows.map((row) => [Number(row.material_id), row.revision_label]));
}

/**
 * 按 PLM 料号精确解析（不做模糊搜索）。
 *
 * 返回值刻意把“不存在 / 只有草稿 / 已在本 BOM / 多版本待核实”分开：
 * 批量界面据此逐行标出第几行有问题，而不是整批只报一句失败。
 */
export function resolveBomCodes(
  db: Db, subject: { userId: number }, materialId: number, revisionId: number, codes: unknown,
): { items: BomResolveItem[]; summary: { total: number; ok: number; errors: number; needChoice: number } } {
  revisionOf(db, materialId, revisionId);
  const list = Array.isArray(codes) ? codes : [];
  if (list.length === 0) throw AppError.badRequest('请提供要解析的料号');
  if (list.length > 50) throw AppError.badRequest('一次最多解析 50 行');
  const used = usedMaterialsOf(db, revisionId);
  const items: BomResolveItem[] = list.map((raw, offset) => {
    const index = offset + 1;
    const code = String(raw ?? '').trim().toUpperCase();
    if (!code) return { index, code, status: 'empty', reason: '空行：请填写料号或删除该行', revisions: [] };
    const material = db.prepare(`
      SELECT id, plm_no, mat_code, identity_model, mat_name, mat_spec, status
        FROM md_material
       WHERE UPPER(COALESCE(plm_no, '')) = ? AND deleted_at IS NULL
       LIMIT 1
    `).get(code) as {
      id: number; plm_no: string | null; mat_code: string | null; identity_model: string;
      mat_name: string; mat_spec: string | null; status: string;
    } | undefined;
    if (!material) return { index, code, status: 'not_found', reason: '料号不存在（或已删除）', revisions: [] };
    const materialIdOfChild = Number(material.id);
    const base = {
      index, code,
      materialId: materialIdOfChild, plmNo: material.plm_no,
      displayNo: materialDisplayNo({
        identityModel: material.identity_model,
        plmNo: material.plm_no,
        matCode: material.mat_code,
      }),
      name: material.mat_name, spec: material.mat_spec,
    };
    if (materialIdOfChild === materialId) {
      return { ...base, status: 'self', reason: '不能把物料自身加入自己的 BOM', revisions: [] };
    }
    if (String(material.status) === 'disabled' || String(material.status) === 'scrapped') {
      return { ...base, status: 'disabled', reason: '该物料已停用或废止，不能加入新 BOM', revisions: [] };
    }
    if (!canReadEntity(db, subject, 'material', materialIdOfChild)) {
      return { ...base, status: 'forbidden', reason: '没有引用该子件的对象读取授权', revisions: [] };
    }
    const revisions = selectableRevisionsOf(db, materialIdOfChild);
    if (revisions.length === 0) {
      return { ...base, status: 'no_published', reason: '该物料没有可引用的版本（既没有已发布版，也没有当前草稿）', revisions: [] };
    }
    if (used.has(materialIdOfChild)) {
      return { ...base, status: 'in_bom', reason: `本 BOM 已有该子件的版本 ${used.get(materialIdOfChild) ?? '—'}（每颗子件只允许一个版本）`, revisions, inBom: true };
    }
    return { ...base, status: 'ok', revisions };
  });
  const ok = items.filter((item) => item.status === 'ok').length;
  const needChoice = items.filter((item) => item.status === 'ok' && item.revisions.length > 1).length;
  return { items, summary: { total: items.length, ok, errors: items.length - ok, needChoice } };
}

export type BomBatchLineInput = {
  code?: string;
  childRevisionId?: number;
  qty?: number;
  unit?: string | null;
  position?: string | null;
};

type BomBatchResult = {
  ok: boolean;
  replayed?: boolean;
  created: Array<{ id: number; index: number; code: string; plmNo: string | null; displayNo: string; revisionLabel: string | null; position: string | null; qty: number; unit: string }>;
  errors: Array<{ index: number; code: string; reason: string; candidates?: BomChildRevision[] }>;
};

function ensureBomBatchSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS md_bom_batch_request (
      request_id TEXT PRIMARY KEY,
      revision_id INTEGER NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}

 
export function addBomLinesBatch(
  db: Db, actor: Actor, materialId: number, revisionId: number,
  input: { requestId?: unknown; lines?: unknown },
): BomBatchResult {
  ensureBomBatchSchema(db);
  const requestId = String(input.requestId ?? '').trim();
  if (requestId.length < 8 || requestId.length > 100) throw AppError.badRequest('缺少批量请求号（用于防重复提交）');
  const existingRequest = db.prepare('SELECT revision_id, result_json FROM md_bom_batch_request WHERE request_id = ?')
    .get(requestId) as { revision_id: number; result_json: string } | undefined;
  if (existingRequest) {
    if (Number(existingRequest.revision_id) !== revisionId) throw AppError.conflict('该请求号已用于其它版本，请重新提交');
    return { ...(JSON.parse(existingRequest.result_json) as BomBatchResult), replayed: true };
  }

  const revision = revisionOf(db, materialId, revisionId);
  assertDraftOwner(db, revision, actor);

  const rawLines = Array.isArray(input.lines) ? input.lines : [];
  if (rawLines.length === 0) throw AppError.badRequest('请提供至少一行 BOM');
  if (rawLines.length > 50) throw AppError.badRequest('一次最多新增 50 行');

  const used = usedMaterialsOf(db, revisionId);
  const prepared: Array<{ index: number; code: string; line: PreparedBomLine }> = [];
  const errors: BomBatchResult['errors'] = [];

  for (let offset = 0; offset < rawLines.length; offset += 1) {
    const index = offset + 1;
    const raw = (rawLines[offset] ?? {}) as BomBatchLineInput;
    const code = String(raw.code ?? '').trim().toUpperCase();
    let childRevisionId = Number(raw.childRevisionId);
    try {
      if (!Number.isInteger(childRevisionId) || childRevisionId <= 0) {
        if (!code) throw AppError.badRequest('第 ' + index + ' 行缺少料号');
        const material = db.prepare(`
          SELECT id FROM md_material
           WHERE UPPER(COALESCE(plm_no, '')) = ? AND deleted_at IS NULL LIMIT 1
        `).get(code) as { id: number } | undefined;
        if (!material) throw AppError.badRequest('料号不存在（或已删除）');
        const revisions = selectableRevisionsOf(db, Number(material.id));
        if (revisions.length === 0) throw AppError.badRequest('该物料没有可引用的版本（无已发布版，也无当前草稿）');
        if (revisions.length > 1) {
          errors.push({ index, code, reason: '该子件有多个版本（含当前草稿），请先核实并选择一个版本', candidates: revisions });
          continue;
        }
        childRevisionId = revisions[0].id;
      }
      const line = prepareBomLine(db, actor, materialId, revisionId, {
        childRevisionId,
        qty: raw.qty,
        unit: raw.unit,
        position: raw.position,
      }, used);
      used.set(line.childMaterialId, line.childRevisionLabel);
      prepared.push({ index, code, line });
    } catch (error) {
      errors.push({ index, code, reason: error instanceof Error ? error.message : '该行校验失败' });
    }
  }

  if (errors.length > 0) return { ok: false, created: [], errors };

  try {
    const created = db.transaction(() => {
      // 归档前重查：版本仍是草稿、仍是当前维护人（防止校验后被冻结/交接）
      const current = revisionOf(db, materialId, revisionId);
      assertDraftOwner(db, current, actor);
      const rows: BomBatchResult['created'] = [];
      for (const item of prepared) {
        const { id } = insertBomLineRow(db, actor, revisionId, item.line, 'material-folder:bom:batch', requestId);
        /**
         * 同批可能包含 A→B 与 B→A 两条：单行预检时都看不到对方。
         * 插入后再从子件向下走一次；命中父物料就抛错，让整个事务回滚。
         */
        if (bomWouldCycle(db, materialId, item.line.childRevisionId)) {
          const cycleError = new Error(`第 ${item.index} 行加入后会形成循环引用`);
          (cycleError as Error & { __bomLineIndex?: number }).__bomLineIndex = item.index;
          throw cycleError;
        }
        rows.push({
          id, index: item.index, code: item.code || (item.line.plmNo ?? ''),
          plmNo: item.line.plmNo, displayNo: item.line.displayNo,
          revisionLabel: item.line.childRevisionLabel,
          position: item.line.position, qty: item.line.qty, unit: item.line.unit,
        });
      }
      const result: BomBatchResult = { ok: true, created: rows, errors: [] };
      db.prepare('INSERT INTO md_bom_batch_request (request_id, revision_id, result_json, created_at) VALUES (?, ?, ?, ?)')
        .run(requestId, revisionId, JSON.stringify(result), now());
      return result;
    }).immediate();
    return created;
  } catch (error) {
    const lineIndex = (error as Error & { __bomLineIndex?: number }).__bomLineIndex;
    if (lineIndex) {
      return { ok: false, created: [], errors: [{ index: lineIndex, code: '', reason: error instanceof Error ? error.message : '写入失败' }] };
    }
    throw error;
  }
}

/* ───────────────────── 草稿资料整理（普通目录与文件） ───────────────────── */

function assertNormalFolder(db: Db, revisionId: number, folderId: number, area: Area): { id: number; parent_id: number | null; name: string } {
  const row = db.prepare('SELECT id, revision_id, area, parent_id, name, is_system FROM md_revision_area_folder WHERE id = ?')
    .get(folderId) as { id: number; revision_id: number; area: Area; parent_id: number | null; name: string; is_system: number } | undefined;
  if (!row || Number(row.revision_id) !== revisionId || row.area !== area) throw AppError.notFound('目录不存在或不属于该资料区');
  if (Number(row.is_system) === 1) throw AppError.forbidden('固定区域受保护，不能整理');
  return { id: Number(row.id), parent_id: row.parent_id === null ? null : Number(row.parent_id), name: String(row.name) };
}

export function renameAreaFolder(db: Db, actor: Actor, materialId: number, revisionId: number, folderId: number, name: string): { id: number; name: string } {
  const revision = revisionOf(db, materialId, revisionId);
  assertDraftOwner(db, revision, actor);
  const folder = db.prepare('SELECT id, area, parent_id FROM md_revision_area_folder WHERE id = ? AND revision_id = ?')
    .get(folderId, revisionId) as { id: number; area: Area; parent_id: number | null } | undefined;
  if (!folder) throw AppError.notFound('目录不存在');
  assertNormalFolder(db, revisionId, folderId, folder.area);
  // FIX4-2：先看原始输入，再做任何清洗。空串/全空白一律拒绝，原名保持不变。
  if (typeof name !== 'string' || !name.trim()) throw AppError.badRequest('目录名不能为空：已保留原名');
  const clean = name.trim();
  if (clean.length > 100) throw AppError.badRequest('目录名长度需在 1–100 之间');
  const dup = db.prepare('SELECT id FROM md_revision_area_folder WHERE revision_id=? AND area=? AND parent_id IS ? AND name=? AND id<>?')
    .get(revisionId, folder.area, folder.parent_id, clean, folderId);
  if (dup) throw AppError.conflict('同一位置已有同名目录');
  db.prepare('UPDATE md_revision_area_folder SET name = ?, updated_at = ? WHERE id = ?').run(clean, now(), folderId);
  audit(db, { entity_type: 'md_revision_area_folder', entity_id: folderId, action: 'folder_rename', after_value: { name: clean }, operator: actor.username });
  return { id: folderId, name: clean };
}

/** 移动普通子目录（FIX4-1 与批量剪切同一条实现：重名、目录环、原地一律拒绝） */
export function moveAreaFolder(db: Db, actor: Actor, materialId: number, revisionId: number, folderId: number, parentId: number | null): { id: number; parentId: number | null } {
  const result = transferBatch(db, actor, materialId, revisionId, {
    mode: 'cut', targetFolderId: parentId, items: [{ kind: 'folder', id: folderId }],
  });
  return { id: folderId, parentId: parentId === null ? null : result.targetFolderId };
}

export function deleteAreaFolder(db: Db, actor: Actor, materialId: number, revisionId: number, folderId: number): { deleted: true } {
  const revision = revisionOf(db, materialId, revisionId);
  assertDraftOwner(db, revision, actor);
  const folder = db.prepare('SELECT id, area FROM md_revision_area_folder WHERE id = ? AND revision_id = ?')
    .get(folderId, revisionId) as { id: number; area: Area } | undefined;
  if (!folder) throw AppError.notFound('目录不存在');
  assertNormalFolder(db, revisionId, folderId, folder.area);
  const children = db.prepare('SELECT COUNT(*) AS c FROM md_revision_area_folder WHERE parent_id = ?').get(folderId) as { c: number };
  const files = db.prepare('SELECT COUNT(*) AS c FROM md_revision_area_file WHERE folder_id = ?').get(folderId) as { c: number };
  if (Number(children.c) > 0 || Number(files.c) > 0) throw AppError.badRequest('目录非空：请先移走或删除其中的子目录与文件');
  db.prepare('DELETE FROM md_revision_area_folder WHERE id = ?').run(folderId);
  audit(db, { entity_type: 'md_revision_area_folder', entity_id: folderId, action: 'folder_delete', operator: actor.username });
  return { deleted: true };
}

/** 移动文件（FIX4-1 与批量剪切同一条实现：重名、原地一律拒绝） */
export function moveAreaFile(db: Db, actor: Actor, materialId: number, revisionId: number, fileId: number, folderId: number | null): { id: number; folderId: number } {
  const result = transferBatch(db, actor, materialId, revisionId, {
    mode: 'cut', targetFolderId: folderId, items: [{ kind: 'file', id: fileId }],
  });
  return { id: fileId, folderId: result.targetFolderId };
}

export function deleteAreaFile(db: Db, uploadDir: string, actor: Actor, materialId: number, revisionId: number, fileId: number, files: UploadFileStore = uploadFileStore): { deleted: true } {
  const revision = revisionOf(db, materialId, revisionId);
  assertDraftOwner(db, revision, actor);
  const file = db.prepare('SELECT id, stored_name FROM md_revision_area_file WHERE id = ? AND revision_id = ?')
    .get(fileId, revisionId) as { id: number; stored_name: string } | undefined;
  if (!file) throw AppError.notFound('文件不存在');
  db.prepare('DELETE FROM md_revision_area_file WHERE id = ?').run(fileId);
  /**
   * 删物理文件前先看依赖（与文档回收同一条判据）：
   * - 还有别的记录共用这个存储键 → 不删；
   * - 历史提交快照里还引用这份内容 → 不删（退回补件/替换后，审批人仍要能取回原字节）。
   * 只删这个存储根里的普通文件，路径由 `files.remove` 负责。
   */
  const deps = fileDependency(db, String(file.stored_name));
  if (deps.shared === 0 && deps.submissions === 0) files.remove(uploadDir, String(file.stored_name));
  audit(db, { entity_type: 'md_revision_area_file', entity_id: fileId, action: 'file_delete', operator: actor.username });
  return { deleted: true };
}

/* ───────────────── 草稿资料整理：批量复制 / 剪切（FIX4-1） ───────────────── */

/** 一次最多处理的条目数：界面一次选择的上限，避免误把整层全选后一把拖走 */
export const MAX_TRANSFER_ITEMS = 200;

export type TransferItem = { kind: 'folder' | 'file'; id: number };
export type TransferInput = { mode: 'copy' | 'cut'; targetFolderId: number | null; items: TransferItem[] };
export type TransferResult = {
  mode: 'copy' | 'cut';
  area: Area;
  targetFolderId: number;
  requested: number;
  /** 复制的目录数（含顶层与被复制的整棵子树）；剪切只算被移动的顶层目录 */
  folders: number;
  /** 新增的文件引用数 / 被移动的文件数 */
  files: number;
  items: Array<{ kind: 'folder' | 'file'; id: number; name: string; newId?: number; folders?: number; files?: number }>;
};

type FolderEntry = { id: number; parent_id: number | null; name: string };
type FileEntry = {
  id: number; folder_id: number | null; name: string; stored_name: string;
  content_ref: number | null; file_size: number; mime_type: string; sha256: string;
};

function folderSubtree(db: Db, revisionId: number, area: Area, rootFolderId: number): { folders: FolderEntry[]; files: FileEntry[] } {
  const folders: FolderEntry[] = [];
  const seen = new Set<number>([rootFolderId]);
  const queue: number[] = [rootFolderId];
  while (queue.length) {
    const current = queue.shift()!;
    const children = db.prepare(
      `SELECT id, parent_id, name FROM md_revision_area_folder
        WHERE revision_id = ? AND area = ? AND parent_id = ? AND is_system = 0`,
    ).all(revisionId, area, current) as FolderEntry[];
    for (const child of children) {
      const id = Number(child.id);
      if (seen.has(id)) continue; // 数据异常（环）时不无限展开
      seen.add(id);
      folders.push({ id, parent_id: child.parent_id === null ? null : Number(child.parent_id), name: String(child.name) });
      queue.push(id);
    }
  }
  const ids = [rootFolderId, ...folders.map((row) => row.id)];
  const files = db.prepare(
    `SELECT id, folder_id, name, stored_name, content_ref, file_size, mime_type, sha256
       FROM md_revision_area_file
      WHERE revision_id = ? AND area = ? AND folder_id IN (${ids.map(() => '?').join(',')})`,
  ).all(revisionId, area, ...ids) as FileEntry[];
  return { folders, files: files.map((row) => ({ ...row, id: Number(row.id) })) };
}

 
export function transferBatch(
  db: Db, actor: Actor, materialId: number, revisionId: number, input: TransferInput,
): TransferResult {
  const revision = revisionOf(db, materialId, revisionId);
  assertDraftOwner(db, revision, actor); // 权限 + 状态（冻结/已发布/他人草稿）

  const items = Array.isArray(input?.items) ? input.items : [];
  if (items.length === 0) throw AppError.badRequest('请选择要复制或剪切的条目');
  if (items.length > MAX_TRANSFER_ITEMS) throw AppError.badRequest(`一次最多处理 ${MAX_TRANSFER_ITEMS} 项，请分批操作`);
  const seenKeys = new Set<string>();
  for (const item of items) {
    if (!item || (item.kind !== 'folder' && item.kind !== 'file')) throw AppError.badRequest('条目类型不合法');
    const key = `${item.kind}:${Number(item.id)}`;
    if (seenKeys.has(key)) throw AppError.badRequest('所选条目有重复，请重新选择后重试');
    seenKeys.add(key);
  }

  const sourceFolders: FolderEntry[] = [];
  const sourceFiles: FileEntry[] = [];
  let area: Area | null = null;

  for (const item of items) {
    if (item.kind === 'folder') {
      const row = db.prepare(
        'SELECT id, area, parent_id, name, is_system FROM md_revision_area_folder WHERE id = ? AND revision_id = ?',
      ).get(Number(item.id), revisionId) as
        { id: number; area: Area; parent_id: number | null; name: string; is_system: number } | undefined;
      if (!row) throw AppError.notFound(`目录不存在或不属于该版本（id=${item.id}）`);
      if (Number(row.is_system) === 1) throw AppError.forbidden(`「${row.name}」是固定区域，不能整理`);
      if (area === null) area = row.area;
      if (row.area !== area) throw AppError.badRequest('所选条目不在同一资料区，不能一起处理');
      sourceFolders.push({ id: Number(row.id), parent_id: row.parent_id === null ? null : Number(row.parent_id), name: String(row.name) });
    } else {
      const row = db.prepare(
        `SELECT id, area, folder_id, name, stored_name, content_ref, file_size, mime_type, sha256
           FROM md_revision_area_file WHERE id = ? AND revision_id = ?`,
      ).get(Number(item.id), revisionId) as (FileEntry & { area: Area }) | undefined;
      if (!row) throw AppError.notFound(`文件不存在或不属于该版本（id=${item.id}）`);
      if (area === null) area = row.area;
      if (row.area !== area) throw AppError.badRequest('所选条目不在同一资料区，不能一起处理');
      sourceFiles.push({
        id: Number(row.id), folder_id: row.folder_id === null ? null : Number(row.folder_id), name: String(row.name),
        stored_name: String(row.stored_name), content_ref: row.content_ref === null ? null : Number(row.content_ref),
        file_size: Number(row.file_size), mime_type: String(row.mime_type), sha256: String(row.sha256),
      });
    }
  }
  if (area === null) throw AppError.badRequest('请选择要复制或剪切的条目');

  // 目标：null = 该资料区根目录
  const rootId = ensureAreaRoot(db, revisionId, area, actor, now());
  const targetFolderId = input.targetFolderId === null || input.targetFolderId === undefined
    ? rootId : Number(input.targetFolderId);
  const targetRow = db.prepare('SELECT id, revision_id, area FROM md_revision_area_folder WHERE id = ?')
    .get(targetFolderId) as { id: number; revision_id: number; area: Area } | undefined;
  if (!targetRow || Number(targetRow.revision_id) !== revisionId || targetRow.area !== area) {
    throw AppError.notFound('目标目录不存在或不属于同一资料区');
  }

  // 目录环 + 原地操作
  for (const folder of sourceFolders) {
    if (folder.id === targetFolderId) {
      throw AppError.badRequest(`不能把目录「${folder.name}」${input.mode === 'copy' ? '复制' : '剪切'}到自身`);
    }
    if (input.mode === 'cut' && folder.parent_id === targetFolderId) {
      throw AppError.badRequest(`「${folder.name}」已在目标目录，无需剪切：整批未执行`);
    }
    let cursor: number | null = targetFolderId;
    let guard = 0;
    while (cursor !== null && guard < 64) {
      if (cursor === folder.id) {
        throw AppError.badRequest(`不能把目录「${folder.name}」${input.mode === 'copy' ? '复制' : '剪切'}到它自己的子目录里`);
      }
      const row = db.prepare('SELECT parent_id FROM md_revision_area_folder WHERE id = ?').get(cursor) as
        { parent_id: number | null } | undefined;
      cursor = row?.parent_id === null || row?.parent_id === undefined ? null : Number(row.parent_id);
      guard += 1;
    }
  }
  if (input.mode === 'cut') {
    for (const file of sourceFiles) {
      if (file.folder_id === targetFolderId) {
        throw AppError.badRequest(`「${file.name}」已在目标目录，无需剪切：整批未执行`);
      }
    }
  }

  // 重名：目标现有条目 + 本批内部
  const existingFolderNames = new Set(
    (db.prepare(
      'SELECT name FROM md_revision_area_folder WHERE revision_id = ? AND area = ? AND parent_id IS ? AND is_system = 0',
    ).all(revisionId, area, targetFolderId) as Array<{ name: string }>).map((row) => String(row.name)),
  );
  const existingFileNames = new Set(
    (db.prepare(
      'SELECT name FROM md_revision_area_file WHERE revision_id = ? AND area = ? AND folder_id IS ?',
    ).all(revisionId, area, targetFolderId) as Array<{ name: string }>).map((row) => String(row.name)),
  );
  const batchFolderNames = new Set<string>();
  for (const folder of sourceFolders) {
    if (existingFolderNames.has(folder.name)) {
      throw AppError.conflict(`目标位置已有同名目录「${folder.name}」：整批未执行，源位置保持不变`);
    }
    if (batchFolderNames.has(folder.name)) {
      throw AppError.conflict(`所选项中有两个同名目录「${folder.name}」：整批未执行`);
    }
    batchFolderNames.add(folder.name);
  }
  const batchFileNames = new Set<string>();
  for (const file of sourceFiles) {
    if (existingFileNames.has(file.name)) {
      throw AppError.conflict(`目标位置已有同名文件「${file.name}」：整批未执行，源位置保持不变`);
    }
    if (batchFileNames.has(file.name)) {
      throw AppError.conflict(`所选项中有两个同名文件「${file.name}」：整批未执行`);
    }
    batchFileNames.add(file.name);
  }

  // 包含关系：所选目录的子树里不能再选文件/子目录（否则剪切会把子项拆到目标层）
  const subtrees = sourceFolders.map((folder) => folderSubtree(db, revisionId, area!, folder.id));
  const selectedFolderIds = new Set(sourceFolders.map((folder) => folder.id));
  const coveredFolderIds = new Set<number>();
  for (const folder of sourceFolders) coveredFolderIds.add(folder.id);
  for (const subtree of subtrees) for (const child of subtree.folders) coveredFolderIds.add(child.id);
  for (const folder of sourceFolders) {
    let cursor = folder.parent_id;
    let guard = 0;
    while (cursor !== null && guard < 64) {
      if (selectedFolderIds.has(cursor)) {
        throw AppError.badRequest(`所选项存在包含关系：「${folder.name}」已在另一个所选目录里：整批未执行`);
      }
      const row = db.prepare('SELECT parent_id FROM md_revision_area_folder WHERE id = ?').get(cursor) as
        { parent_id: number | null } | undefined;
      cursor = row?.parent_id === undefined || row?.parent_id === null ? null : Number(row.parent_id);
      guard += 1;
    }
  }
  for (const file of sourceFiles) {
    if (file.folder_id !== null && coveredFolderIds.has(file.folder_id)) {
      throw AppError.badRequest(`所选项存在包含关系：「${file.name}」在所选目录里：整批未执行`);
    }
  }

  // 复制的整批限额：先算总增量，再判断（不做"复制到一半才发现超了"）
  let addedFiles = sourceFiles.length;
  for (const subtree of subtrees) addedFiles += subtree.files.length;
  if (input.mode === 'copy') {
    const used = Number((db.prepare('SELECT COUNT(*) AS c FROM md_revision_area_file WHERE revision_id = ?')
      .get(revisionId) as { c: number }).c);
    if (used + addedFiles > MAX_FILES_PER_REVISION) {
      throw AppError.badRequest(
        `整批未执行：复制后本版文件将达 ${used + addedFiles} 个，超过每版 ${MAX_FILES_PER_REVISION} 个上限`
        + `（当前 ${used} 个，本批 ${addedFiles} 个）。请减少选择后再试。`,
      );
    }
  }

  const at = now();
  return db.transaction((): TransferResult => {
    if (input.mode === 'cut') {
      for (const folder of sourceFolders) {
        db.prepare('UPDATE md_revision_area_folder SET parent_id = ?, updated_at = ? WHERE id = ?')
          .run(targetFolderId, at, folder.id);
        audit(db, {
          entity_type: 'md_revision_area_folder', entity_id: folder.id, action: 'folder_move',
          after_value: { parentId: targetFolderId, batch: sourceFolders.length + sourceFiles.length }, operator: actor.username,
        });
      }
      for (const file of sourceFiles) {
        db.prepare('UPDATE md_revision_area_file SET folder_id = ? WHERE id = ?').run(targetFolderId, file.id);
        audit(db, {
          entity_type: 'md_revision_area_file', entity_id: file.id, action: 'file_move',
          after_value: { folderId: targetFolderId, batch: sourceFolders.length + sourceFiles.length }, operator: actor.username,
        });
      }
      return {
        mode: 'cut', area, targetFolderId, requested: items.length,
        // 剪切：把随目录一起搬走的子目录/子文件也算进去，界面上的数字才是"实际移动了多少"
        folders: sourceFolders.length + subtrees.reduce((sum, tree) => sum + tree.folders.length, 0),
        files: sourceFiles.length + subtrees.reduce((sum, tree) => sum + tree.files.length, 0),
        items: [
          ...sourceFolders.map((folder) => ({ kind: 'folder' as const, id: folder.id, name: folder.name })),
          ...sourceFiles.map((file) => ({ kind: 'file' as const, id: file.id, name: file.name })),
        ],
      };
    }

    const itemsResult: TransferResult['items'] = [];
    let createdFolders = 0;
    for (let index = 0; index < sourceFolders.length; index += 1) {
      const folder = sourceFolders[index];
      const subtree = subtrees[index];
      const newId = Number(db.prepare(
        `INSERT INTO md_revision_area_folder (revision_id, area, parent_id, name, is_system, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
      ).run(revisionId, area, targetFolderId, folder.name, actor.username, at, at).lastInsertRowid);
      createdFolders += 1;
      const mapping = new Map<number, number>([[folder.id, newId]]);
      // folderSubtree 按层序返回：父目录一定先于子目录
      for (const child of subtree.folders) {
        const parent = mapping.get(Number(child.parent_id)) ?? newId;
        const created = Number(db.prepare(
          `INSERT INTO md_revision_area_folder (revision_id, area, parent_id, name, is_system, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
        ).run(revisionId, area, parent, child.name, actor.username, at, at).lastInsertRowid);
        mapping.set(child.id, created);
        createdFolders += 1;
      }
      for (const file of subtree.files) {
        db.prepare(
          `INSERT INTO md_revision_area_file
             (revision_id, area, folder_id, name, stored_name, content_ref, file_size, mime_type, sha256, uploader_id, uploader_name, uploaded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(revisionId, area, mapping.get(Number(file.folder_id)) ?? newId, file.name, file.stored_name,
          file.content_ref ?? file.id, file.file_size, file.mime_type, file.sha256, actor.userId, actor.username, at);
      }
      audit(db, {
        entity_type: 'md_revision_area_folder', entity_id: newId, action: 'folder_copy',
        after_value: {
          fromId: folder.id, target: targetFolderId, folders: subtree.folders.length, files: subtree.files.length,
          batch: sourceFolders.length + sourceFiles.length,
        }, operator: actor.username,
      });
      itemsResult.push({ kind: 'folder', id: folder.id, name: folder.name, newId, folders: subtree.folders.length, files: subtree.files.length });
    }
    for (const file of sourceFiles) {
      const inserted = Number(db.prepare(
        `INSERT INTO md_revision_area_file
           (revision_id, area, folder_id, name, stored_name, content_ref, file_size, mime_type, sha256, uploader_id, uploader_name, uploaded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(revisionId, area, targetFolderId, file.name, file.stored_name, file.content_ref ?? file.id,
        file.file_size, file.mime_type, file.sha256, actor.userId, actor.username, at).lastInsertRowid);
      audit(db, {
        entity_type: 'md_revision_area_file', entity_id: inserted, action: 'file_copy',
        after_value: { fromId: file.id, folderId: targetFolderId, contentRef: file.content_ref ?? file.id, batch: sourceFolders.length + sourceFiles.length },
        operator: actor.username,
      });
      itemsResult.push({ kind: 'file', id: file.id, name: file.name, newId: inserted });
    }
    return {
      mode: 'copy', area, targetFolderId, requested: items.length,
      folders: createdFolders, files: addedFiles, items: itemsResult,
    };
  }).immediate();
}

/**
 * 复制文件到同区另一目录（FIX2-3 / FIX4-1 同一条实现：**引用原内容**）。
 *
 * 保留单条入口只为兼容既有调用；校验与批量完全一致（重名、限额、目标、权限）。
 */
export function copyAreaFile(
  db: Db, uploadDir: string, actor: Actor, materialId: number, revisionId: number, fileId: number, folderId: number | null,
  files: UploadFileStore = uploadFileStore,
): { id: number } {
  void uploadDir; void files; // 内容引用，不落盘
  const result = transferBatch(db, actor, materialId, revisionId, {
    mode: 'copy', targetFolderId: folderId, items: [{ kind: 'file', id: fileId }],
  });
  return { id: Number(result.items[0]?.newId ?? 0) };
}


 
export function renameAreaFile(db: Db, actor: Actor, materialId: number, revisionId: number, fileId: number, name: string): { id: number; name: string } {
  const revision = revisionOf(db, materialId, revisionId);
  assertDraftOwner(db, revision, actor);
  /**
   * FIX4-2：**先检查原始输入，再生成安全文件名**。
   *
   * 旧实现直接 `safeFileName(name)`：空串或全空白会被兜底成 `document`，
   * 等于把"没输入"悄悄改成另一个名字。这里必须先拒绝，原名保持不变。
   */
  if (typeof name !== 'string' || !name.trim()) throw AppError.badRequest('文件名不能为空：已保留原名');
  const clean = safeFileName(name).trim();
  if (!clean) throw AppError.badRequest('文件名不能为空：已保留原名');
  if (clean.length > 200) throw AppError.badRequest('文件名长度需在 1–200 之间');
  const file = db.prepare('SELECT id, area, folder_id, name FROM md_revision_area_file WHERE id = ? AND revision_id = ?')
    .get(fileId, revisionId) as { id: number; area: Area; folder_id: number | null; name: string } | undefined;
  if (!file) throw AppError.notFound('文件不存在');
  const dup = db.prepare('SELECT id FROM md_revision_area_file WHERE revision_id = ? AND area = ? AND folder_id IS ? AND name = ? AND id <> ?')
    .get(revisionId, file.area, file.folder_id, clean, fileId);
  if (dup) throw AppError.conflict('同一目录已有同名文件');
  db.prepare('UPDATE md_revision_area_file SET name = ? WHERE id = ?').run(clean, fileId);
  audit(db, { entity_type: 'md_revision_area_file', entity_id: fileId, action: 'file_rename', after_value: { from: file.name, to: clean }, operator: actor.username });
  return { id: fileId, name: clean };
}

/**
 * 复制普通子目录（FIX2-3 / FIX4-1 同一条实现）：**复制目录结构 + 引用原内容**。
 *
 * 保留单条入口只为兼容既有调用；校验与批量完全一致：
 * 固定区域受保护、目标同区、自身/子树拒绝、目标层同名拒绝、整版递归 30 个文件上限。
 */
export function copyAreaFolder(
  db: Db, actor: Actor, materialId: number, revisionId: number, folderId: number, targetParentId: number | null,
): { id: number; name: string; folders: number; files: number } {
  const result = transferBatch(db, actor, materialId, revisionId, {
    mode: 'copy', targetFolderId: targetParentId, items: [{ kind: 'folder', id: folderId }],
  });
  const item = result.items[0];
  return {
    id: Number(item?.newId ?? 0),
    name: String(item?.name ?? ''),
    // 兼容旧返回：`folders` 只说"目录里的子目录数"，不含被复制的这一层
    folders: Math.max(0, result.folders - 1),
    files: result.files,
  };
}
