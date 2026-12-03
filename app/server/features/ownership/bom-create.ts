import type { Db } from '../../core/database';
import type { AppConfig } from '../../core/config';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { readIdempotency } from '../../core/schema-v4';
import { audit } from '../material-md/audit';
import { createBom, findBom, type BomHeader } from '../material-md/bom';
import { findMaterial } from '../material-md/service';
import { canReadObject } from '../workspace/acl';
import { assertEntityReadable } from '../workspace/material-visibility';
import { fingerprintOf } from './create';
import {
  assertManagedCreateAllowed, auditOwnership, ensureCreatedRef, resolveManagedFolder, writeObjectAnchor,
} from './managed-folder';

 

export type BomOwnershipResult = {
  bom: BomHeader;
  ref_id: number;
  folder_id: number;
  project_id: number;
  request_id: string;
  replayed: boolean;
};

export function bomOwnershipPolicy(config: Partial<AppConfig> | undefined): 'compat' | 'require' {
  return config?.bomOwnership === 'require' ? 'require' : 'compat';
}

/** 目标目录对应的项目编号（权威来源：ws_project.project_no） */
function projectNoOf(db: Db, projectId: number): string {
  const row = db.prepare('SELECT project_no FROM ws_project WHERE id = $1').get(projectId) as
    | { project_no: string }
    | undefined;
  if (!row) throw AppError.badRequest('目标目录绑定的项目不存在，无法确定 BOM 归属');
  return String(row.project_no);
}

type BomCreateBody = {
  parent_mat_id?: unknown;
  bom_type?: unknown;
  version?: unknown;
  lc_stage?: unknown;
  base_qty?: unknown;
  base_uom?: unknown;
  source_bom_id?: unknown;
  project_no?: unknown;
  folder_id?: unknown;
  request_id?: unknown;
  [key: string]: unknown;
};

/** 重放前复核：目录能力仍在、引用仍在、BOM 仍可读 */
function assertReplayStillAllowed(db: Db, userId: number, folderId: number, bomId: number): void {
  const row = db.prepare('SELECT status FROM bom_header WHERE id = $1 AND deleted_at IS NULL').get(bomId) as
    | { status: string }
    | undefined;
  if (!row || !canReadObject(db, { userId }, { objectType: 'bom', objectId: bomId, status: row.status })) {
    throw AppError.forbidden('对象已不可访问，无法重放该请求');
  }
  const ref = db
    .prepare('SELECT 1 FROM ws_folder_ref WHERE folder_id = $1 AND object_type = $2 AND object_id = $3')
    .get(folderId, 'bom', bomId);
  if (!ref) throw AppError.forbidden('引用已变化，无法重放该请求');
}

export function createBomInManagedFolder(db: Db, input: {
  userId: number;
  actorName: string;
  entryPoint: string;
  folderId: number;
  requestId: string;
  body: BomCreateBody;
}): BomOwnershipResult {
  const actor = `user:${input.userId}`;
  const body = input.body ?? {};

  return db.transaction(() => {
    // ① 目录：存在可见 → library → 有效项目（沿父链）→ 三项能力
    const { folderId, projectId } = resolveManagedFolder(db, input.userId, input.folderId);
    assertManagedCreateAllowed(db, input.userId, folderId, 'bom');

    // ② 父物料必须存在且当前账号可读（路由已判过一次，这里在事务内重判，防"判定后撤权"）
    const parentId = Number(body.parent_mat_id);
    if (!Number.isInteger(parentId) || parentId <= 0) throw AppError.badRequest('缺少父物料 parent_mat_id');
    // 与路由上的 guardMaterial 用**同一条**判定（含"无锚点历史物料按兼容放行"），
    // 不能在事务里偷偷改成更严的 canReadObject —— 那会把旧物料建 BOM 整条挡死。
    findMaterial(db, parentId);
    if (!canReadObject(db, { userId: input.userId }, {
      objectType: 'material', objectId: parentId, status: findMaterial(db, parentId).status,
    })) {
       
      assertEntityReadable(db, { userId: input.userId }, 'material', parentId);
    }

    // ③ project_no：目录的有效项目是权威；请求带来的不一致就明确拒绝
    const folderProjectNo = projectNoOf(db, projectId);
    const requested = typeof body.project_no === 'string' ? body.project_no.trim() : '';
    if (requested && requested !== folderProjectNo) {
      throw AppError.conflict(
        `BOM 的项目编号与所选目录不一致：请求为「${requested}」，目录有效项目为「${folderProjectNo}」。`
        + '归属以目录为准，请改选目录或去掉 project_no 后重试（系统不会静默覆盖）。',
      );
    }

    // ④ 指纹：目录 + 全部业务字段（父项/类型/版本/阶段/用量/单位/来源/项目）
    const fingerprint = fingerprintOf({
      folder_id: folderId,
      parent_mat_id: parentId,
      bom_type: body.bom_type ?? 'EBOM',
      version: body.version ?? 'A010',
      lc_stage: body.lc_stage ?? null,
      base_qty: body.base_qty ?? null,
      base_uom: body.base_uom ?? null,
      source_bom_id: body.source_bom_id ?? null,
      project_no: folderProjectNo,
    });

    const recorded = readIdempotency(db, input.userId, 'bom.create', input.requestId);
    if (recorded) {
      if (recorded.fingerprint !== fingerprint) {
        throw AppError.conflict('同一 request_id 的提交参数与首次不一致，已拒绝；请换一个新的请求编号');
      }
      const stored = JSON.parse(recorded.result) as { bom_id: number; ref_id: number };
      assertReplayStillAllowed(db, input.userId, folderId, Number(stored.bom_id));
      return {
        bom: findBom(db, Number(stored.bom_id)),
        ref_id: Number(stored.ref_id),
        folder_id: folderId,
        project_id: projectId,
        request_id: input.requestId,
        replayed: true,
      };
    }

    // ⑤ 建头（编号唯一性与"父项必须正式编码"沿用 createBom 的既有校验）
    const bom = createBom(db, {
      parent_mat_id: parentId,
      bom_type: typeof body.bom_type === 'string' ? body.bom_type : undefined,
      version: typeof body.version === 'string' ? body.version : undefined,
      lc_stage: typeof body.lc_stage === 'string' ? body.lc_stage : undefined,
      base_qty: body.base_qty === undefined ? undefined : Number(body.base_qty),
      base_uom: typeof body.base_uom === 'string' ? body.base_uom : undefined,
      source_bom_id: body.source_bom_id === undefined ? undefined : Number(body.source_bom_id),
      project_no: folderProjectNo,
      created_by: input.actorName,
    });

    const at = now();
    // ⑥ 锚点（只增不改）+ 首引用
    writeObjectAnchor(db, {
      objectType: 'bom', objectId: bom.id, projectId, folderId, at, label: 'BOM',
    });
    const ref = ensureCreatedRef(db, { folderId, objectType: 'bom', objectId: bom.id, actor, at });

    // ⑦ 三条审计：BOM 本体 / 锚点 / 首引用
    audit(db, {
      entity_type: 'bom',
      entity_id: bom.id,
      action: 'create_in_folder',
      after_value: {
        bom_no: bom.bom_no, parent_mat_id: bom.parent_mat_id, bom_type: bom.bom_type,
        version: bom.version, status: bom.status, project_no: bom.project_no,
        folder_id: folderId, project_id: projectId, request_id: input.requestId,
      },
      operator: input.actorName,
      entry_point: input.entryPoint,
    });
    auditOwnership(db, {
      objectType: 'bom', objectId: bom.id, projectId, folderId,
      refId: ref.refId, actor, entryPoint: input.entryPoint, refCreated: ref.created,
    });

     
    db.prepare(
      'INSERT INTO ws_idempotency (user_id, action, request_id, fingerprint, result, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
    ).run(
      input.userId, 'bom.create', input.requestId, fingerprint,
      JSON.stringify({ bom_id: bom.id, ref_id: ref.refId }), at,
    );

    return {
      bom, ref_id: ref.refId, folder_id: folderId, project_id: projectId,
      request_id: input.requestId, replayed: false,
    };
  }).immediate();
}

/** 某对象的管理目录（仅供新建 BOM 时"预填父物料目录"用；不返回目录名） */
export function findObjectAnchor(db: Db, objectType: 'material' | 'bom', objectId: number): {
  project_id: number; managed_folder_id: number;
} | null {
  const row = db
    .prepare('SELECT project_id, managed_folder_id FROM ws_object_owner WHERE object_type = $1 AND object_id = $2')
    .get(objectType, objectId) as { project_id: number; managed_folder_id: number } | undefined;
  return row ? { project_id: Number(row.project_id), managed_folder_id: Number(row.managed_folder_id) } : null;
}
