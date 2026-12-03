import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { readIdempotency } from '../../core/schema-v4';
import { audit } from '../material-md/audit';
import { createMaterial, findMaterial, type Material } from '../material-md/service';
import { resolveNewUom } from '../material-md/uom';
import { readAssetForCreate, resolveNewMaterial } from '../material-md/erp-attribute';
import { canReadObject, canViewFolder, effectiveFolderProject, folderPerms } from './acl';
import {
  assertManagedCreateAllowed, ensureCreatedRef, resolveManagedFolder, writeObjectAnchor,
} from '../ownership/managed-folder';
import { wsId } from './service';
import { hiddenMaterialFilter } from './material-visibility';

 

const CREATE_ACTION = 'material.create';

/**
 * 建料入参。字段与界面/`createMaterial` 的 A 档必填一致，不另立一套校验口径；
 * 业务字典校验（物料类型、单位、生命周期阶段等）仍由 `createMaterial` 负责。
 */
export const folderMaterialCreateInput = z.object({
  request_id: z.string().trim().min(8).max(100),
  code_prefix: z.string().trim().regex(/^[1-9]$/, '财务大类必须是 1-9'),
  mat_name: z.string().trim().min(1).max(120),
  mat_spec: z.string().trim().min(1).max(200),
  mat_type: z.string().trim().min(1).max(40),
  mat_group_id: wsId,
  sup_type: z.string().trim().min(1).max(40),
  mat_prop: z.string().trim().min(1).max(40),
  base_uom: z.string().trim().min(1).max(20).optional(),
  /** 是否固定资产：目录建料默认否（与台账新建一致）；1=是 0=否 */
  /**
   * 是否固定资产：与台账共用同一套解析（`readAssetForCreate`），所以这里**不写死白名单**。
   * 写死 `z.union([0,1,boolean])` 会把合法的 `'是'/'否'/'0'/'1'` 挡在门外，
   * 于是两个入口对"合法输入"的定义就不一致 —— 调用方按台账的写法调目录接口必然 400。
   */
  is_fixed_asset: z.unknown().optional(),
  ctrl_level: z.string().trim().min(1).max(10),
  lc_stage: z.string().trim().min(1).max(40).optional(),
  drawing_no: z.string().trim().max(80).nullish(),
  drawing_ver: z.string().trim().max(40).nullish(),
  brand: z.string().trim().max(120).nullish(),
  // 台账传 0/1、弹窗传布尔：两种都接受，别让「同一件事两种写法」变成 400
  is_key_part: z.union([z.boolean(), z.literal(0), z.literal(1)]).optional(),
  legacy_code: z.string().trim().max(80).nullish(),
  acl_version: z.number().int().positive().optional(),
}).strict();

export type FolderMaterialCreateInput = z.infer<typeof folderMaterialCreateInput>;

export const folderMaterialRefInput = z.object({
  object_type: z.literal('material').default('material'),
  object_id: wsId,
  acl_version: z.number().int().positive().optional(),
}).strict();

export const candidateQuery = z.object({
  q: z.string().trim().max(60).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  offset: z.coerce.number().int().min(0).max(2000).default(0),
}).strict();

export type MaterialCandidate = {
  id: number;
  mat_code: string | null;
  mat_name: string;
  mat_spec: string;
  base_uom: string;
  status: string;
  current_version: string | null;
};

export type FolderMaterialCreateResult = {
  material: Material;
  ref_id: number;
  folder_id: number;
  project_id: number;
  request_id: string;
  replayed: boolean;
};

type FolderContext = { folderId: number; projectId: number };

/** 按字段名排序后再序列化：同一组参数无论键序如何，指纹一致 */
function canonicalize(value: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const item = value[key];
    sorted[key] = item === undefined ? null : item;
  }
  return JSON.stringify(sorted);
}

function fingerprintOf(folderId: number, input: FolderMaterialCreateInput): string {
  const { request_id: _requestId, acl_version: _epoch, ...fields } = input;
  return createHash('sha256').update(canonicalize({ folder_id: folderId, ...fields })).digest('hex');
}

 
function folderContext(db: Db, userId: number, folderId: number): FolderContext {
  return resolveManagedFolder(db, userId, folderId);
}

/** 建料所需的目录级能力：新增 + 读 + 编辑（编辑权来自继承，不写个人初始授权） */
function assertCreateAllowed(db: Db, userId: number, folderId: number): void {
  assertManagedCreateAllowed(db, userId, folderId);
}

/**
 * 引用目标目录（UX-F1）：只要求"目录可见"，**不要求项目绑定**。
 *
 * 为什么必须和 `folderContext` 分开：`folderContext` 是"建料归属"的解析，
 * Home 与未绑定项目的目录直接拒绝（`describeManagedFolder`）。而"把已有物料引用到某目录"
 * 与"在该目录建新料"是两件事——Home 本人目录、资料库里只做整理授权的目录都应当能收引用。
 * 这里只解析身份，权限仍由 `assertRefAllowed`（folder.create + object.read）判，
 * 不复用 `assertManagedCreateAllowed`（那还要求 content.edit，属建料口径）。
 */
function refTargetFolder(db: Db, userId: number, folderId: number): { folderId: number; projectId: number | null } {
  const row = db.prepare('SELECT id FROM document_folders WHERE id = $1').get(folderId) as { id: number } | undefined;
  if (!row || !canViewFolder(db, { userId }, folderId)) throw AppError.forbidden('目录不存在或无权访问');
  return { folderId, projectId: effectiveFolderProject(db, folderId) };
}

function assertRefAllowed(db: Db, userId: number, folderId: number): void {
  const perms = folderPerms(db, { userId }, folderId);
  if (!perms.has('folder.create')) throw AppError.forbidden('没有在该目录添加内容的权限');
  if (!perms.has('object.read')) throw AppError.forbidden('该目录缺少「读取对象」权限');
}

/** 首个引用：`created_here` 表示"在本目录建的"，与"引用别人的"区分开 */
function ensureRef(db: Db, folderId: number, materialId: number, actor: string, at: string): { refId: number; created: boolean } {
  return ensureCreatedRef(db, { folderId, objectType: 'material', objectId: materialId, actor, at });
}

function writeAnchor(db: Db, projectId: number, folderId: number, materialId: number, at: string): void {
  writeObjectAnchor(db, {
    objectType: 'material', objectId: materialId, projectId, folderId, at, label: '物料',
  });
}

/** 重放前复核：目录能力仍在、引用仍在、对象仍可读 —— 撤权后不回放旧结果 */
function assertReplaySafe(db: Db, userId: number, folderId: number, materialId: number): void {
  const perms = folderPerms(db, { userId }, folderId);
  if (!perms.has('folder.create') || !perms.has('object.read') || !perms.has('content.edit')) {
    throw AppError.forbidden('授权已变化，无法重放该请求');
  }
  const ref = db
    .prepare("SELECT 1 FROM ws_folder_ref WHERE folder_id = $1 AND object_type = 'material' AND object_id = $2")
    .get(folderId, materialId);
  if (!ref) throw AppError.forbidden('引用已变化，无法重放该请求');
  const row = db.prepare('SELECT status FROM md_material WHERE id = $1 AND deleted_at IS NULL').get(materialId) as
    | { status: string }
    | undefined;
  if (!row || !canReadObject(db, { userId }, { objectType: 'material', objectId: materialId, status: row.status })) {
    throw AppError.forbidden('对象已不可访问，无法重放该请求');
  }
}

/**
 * 在项目目录新建物料草稿（含锚点、首引用、审计、幂等）。
 *
 * 调用方（路由）已保证全局 `material.create`（`guardWrites` 登记）。
 */
export function createMaterialInFolder(
  db: Db,
  input: { userId: number; actorName: string; entryPoint: string; folderId: number; body: unknown },
): FolderMaterialCreateResult {
  const data = folderMaterialCreateInput.parse(input.body);
  const fingerprint = fingerprintOf(input.folderId, data);
  const actor = `user:${input.userId}`;

  return db.transaction(() => {
    // 事务内重新取目录上下文：进入即拿写锁，判权与提交看到同一份授权
    const { folderId, projectId } = folderContext(db, input.userId, input.folderId);
    assertCreateAllowed(db, input.userId, folderId);

    // ① 重放：同 request_id 同指纹 → 返回首次结果；异指纹 → 409
    const recorded = readIdempotency(db, input.userId, CREATE_ACTION, data.request_id);
    if (recorded) {
      if (recorded.fingerprint !== fingerprint) {
        throw AppError.conflict('同一 request_id 的建料参数与首次提交不一致，已拒绝；请换一个新的请求编号');
      }
      const stored = JSON.parse(recorded.result) as { material_id: number; ref_id: number };
      assertReplaySafe(db, input.userId, folderId, Number(stored.material_id));
      return {
        material: findMaterial(db, Number(stored.material_id)),
        ref_id: Number(stored.ref_id),
        folder_id: folderId,
        project_id: projectId,
        request_id: data.request_id,
        replayed: true,
      };
    }

    const at = now();
    // 单位与资产标记在同一处规范化：与台账新建、绿色工具读同一份规则。
    // 目录建料的资产默认「否」（新对象必须给出明确值，不留 NULL）。
    // 与 POST /md/materials 走同一个解析函数：字符串 '0' 不再是真值，未知写法一律 400
    const assetFlag = readAssetForCreate({ is_fixed_asset: data.is_fixed_asset });
    const erpResolved = resolveNewMaterial({
      base_uom: data.base_uom, sup_type: data.sup_type, is_fixed_asset: assetFlag,
      material_name: data.mat_name,
    });
    const resolvedUnit = erpResolved.unit_code;

    const material = createMaterial(db, {
      code_prefix: data.code_prefix,
      mat_name: data.mat_name,
      mat_spec: data.mat_spec,
      mat_type: data.mat_type,
      mat_group_id: data.mat_group_id,
      sup_type: data.sup_type,
      mat_prop: data.mat_prop,
      // 目录建料是新输入：与台账共用同一份 7 项口径（别名归并、未知拒绝）
      base_uom: resolvedUnit,
      is_fixed_asset: assetFlag,
      ctrl_level: data.ctrl_level,
      lc_stage: data.lc_stage,
      drawing_no: data.drawing_no ?? undefined,
      drawing_ver: data.drawing_ver ?? undefined,
      brand: data.brand ?? undefined,
      is_key_part: data.is_key_part === undefined ? undefined
        : (typeof data.is_key_part === 'boolean' ? (data.is_key_part ? 1 : 0) : data.is_key_part),
      legacy_code: data.legacy_code ?? undefined,
      created_by: input.actorName,
    });

    // ② 锚点：只增不改
    writeAnchor(db, projectId, folderId, material.id, at);

    // ③ 首个引用
    const ref = ensureRef(db, folderId, material.id, actor, at);

    // ④ 审计：对象本体、锚点、首引用各写一条，内容取实际值（不是占位）
    audit(db, {
      entity_type: 'material',
      entity_id: material.id,
      action: 'create_in_folder',
      after_value: {
        mat_code: material.mat_code,
        mat_name: material.mat_name,
        mat_spec: material.mat_spec,
        mat_type: material.mat_type,
        mat_group_id: material.mat_group_id,
        base_uom: material.base_uom,
        ctrl_level: material.ctrl_level,
        status: material.status,
        folder_id: folderId,
        project_id: projectId,
        request_id: data.request_id,
      },
      operator: actor,
      entry_point: input.entryPoint,
    });
    audit(db, {
      entity_type: 'ws_object_owner',
      entity_id: material.id,
      action: 'anchor_created',
      after_value: { object_type: 'material', object_id: material.id, project_id: projectId, managed_folder_id: folderId },
      operator: actor,
      entry_point: input.entryPoint,
    });
    audit(db, {
      entity_type: 'ws_folder_ref',
      entity_id: ref.refId,
      action: 'ref_created_with_object',
      after_value: { folder_id: folderId, object_type: 'material', object_id: material.id, ref_origin: 'created_here' },
      operator: actor,
      entry_point: input.entryPoint,
    });

     
    db.prepare(
      'INSERT INTO ws_idempotency (user_id, action, request_id, fingerprint, result, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
    ).run(
      input.userId,
      CREATE_ACTION,
      data.request_id,
      fingerprint,
      JSON.stringify({ material_id: material.id, ref_id: ref.refId }),
      at,
    );

    return {
      material,
      ref_id: ref.refId,
      folder_id: folderId,
      project_id: projectId,
      request_id: data.request_id,
      replayed: false,
    };
  }).immediate();
}

export type FolderMaterialRefResult = {
  ref_id: number;
  already_exists: boolean;
  folder_id: number;
  /** Home 或未绑定项目的资料库目录为 null：引用不需要项目归属 */
  project_id: number | null;
  material_id: number;
};

/**
 * 在项目目录添加**已有物料**的引用。
 *
 * 只建位置：不复制对象、不改它的锚点、不动它的授权。已存在同一引用时返回原 ref_id
 * （`ws_folder_ref` 的 `UNIQUE(folder_id, object_type, object_id)` 是并发下的兜底）。
 *
 * 无归属的历史物料**不自动认领**到本项目：加引用不会给它们写锚点。
 */
export function addMaterialRefInFolder(
  db: Db,
  input: { userId: number; entryPoint: string; folderId: number; body: unknown },
): FolderMaterialRefResult {
  const data = folderMaterialRefInput.parse(input.body);
  const actor = `user:${input.userId}`;

  return db.transaction(() => {
    // 引用目标：可见即可（Home/未绑定项目也行），权限口径仍是 folder.create + object.read
    const { folderId, projectId } = refTargetFolder(db, input.userId, input.folderId);
    assertRefAllowed(db, input.userId, folderId);

    // 对象必须存在且**按 ACL 可读**：不可读与不存在同形（403），不当作枚举侧信道。
    // 这里不用物料域的"无锚点即放行"旧口径：引用进共享目录不得让不可读对象变得可见
    // （workspace-p3-b 的"reference does not publish the private object"就是这条契约）。
    const row = db.prepare('SELECT status FROM md_material WHERE id = $1 AND deleted_at IS NULL').get(data.object_id) as
      | { status: string }
      | undefined;
    if (!row || !canReadObject(db, { userId: input.userId }, {
      objectType: 'material', objectId: data.object_id, status: row.status,
    })) {
      throw AppError.forbidden('对象不存在或无权访问');
    }

    const at = now();
    const existing = db
      .prepare("SELECT id FROM ws_folder_ref WHERE folder_id = $1 AND object_type = 'material' AND object_id = $2")
      .get(folderId, data.object_id) as { id: number } | undefined;
    if (existing) {
      return { ref_id: Number(existing.id), already_exists: true, folder_id: folderId, project_id: projectId, material_id: data.object_id };
    }

    const refId = Number(
      db
        .prepare(
          `INSERT INTO ws_folder_ref (folder_id, object_type, object_id, ref_origin, created_by, created_at, updated_at)
           VALUES ($1, 'material', $2, 'referenced', $3, $4, $4)`,
        )
        .run(folderId, data.object_id, actor, at).lastInsertRowid,
    );

    audit(db, {
      entity_type: 'ws_folder_ref',
      entity_id: refId,
      action: 'ref_added',
      after_value: { folder_id: folderId, object_type: 'material', object_id: data.object_id, ref_origin: 'referenced' },
      operator: actor,
      entry_point: input.entryPoint,
    });

    return { ref_id: refId, already_exists: false, folder_id: folderId, project_id: projectId, material_id: data.object_id };
  }).immediate();
}

/**
 * 候选：本目录可添加的**已有物料**。
 *
 * 过滤顺序不能反：先按调用者可读集合在 SQL 里过滤（子查询），再排除本目录已有引用，
 * 最后才分页与计数。这样 total 不是"当前页数出来多少"，也不会因为隐藏对象多寡而变动。
 * 不做"全台账下发再前端过滤"——那等于把整本物料账交给前端。
 */
export function listMaterialCandidates(
  db: Db,
  input: { userId: number; folderId: number; query: unknown },
): { items: MaterialCandidate[]; total: number; limit: number; offset: number } {
  const { folderId } = refTargetFolder(db, input.userId, input.folderId);
  assertRefAllowed(db, input.userId, folderId);
  const q = candidateQuery.parse(input.query ?? {});

  const hidden = hiddenMaterialFilter(db, { userId: input.userId }, 'm');
  // 与 `canReadObject` 等价的集合条件：
  // - 带锚点的：`NOT hidden` 本身就表示"显式授权或管理目录可读"；
  // - 无锚点的历史物料：默认不可读，只有拿到显式 `object.read` 授权才算可读。
  // 不满足这条的物料既进不了候选、加了引用也不会在列表里显示（既有契约）。
  const readable = `(
      EXISTS (SELECT 1 FROM ws_object_owner o WHERE o.object_type = 'material' AND o.object_id = m.id)
      OR EXISTS (SELECT 1 FROM ws_object_grant g
                  WHERE g.object_type = 'material' AND g.object_id = m.id
                    AND g.subject_user_id = ? AND g.revoked_at IS NULL
                    AND g.perms LIKE '%object.read%')
    )`;
  const params: unknown[] = [...hidden.params, input.userId, folderId];
  const conditions = [
    'm.deleted_at IS NULL',
    "m.status NOT IN ('disabled','scrapped')",
    hidden.sql,
    readable,
    `NOT EXISTS (SELECT 1 FROM ws_folder_ref r
                  WHERE r.folder_id = ? AND r.object_type = 'material' AND r.object_id = m.id)`,
  ];

  if (q.q) {
    const like = `%${q.q.replace(/[%_\\]/g, (ch) => `\\${ch}`)}%`;
    conditions.push("(m.mat_code LIKE ? ESCAPE '\\' OR m.mat_name LIKE ? ESCAPE '\\' OR m.mat_spec LIKE ? ESCAPE '\\')");
    params.push(like, like, like);
  }

  const where = `WHERE ${conditions.join(' AND ')}`;
  const total = Number(
    (db.prepare(`SELECT COUNT(*) AS c FROM md_material m ${where}`).get(...params) as { c: number }).c,
  );

  const items = db
    .prepare(
      `SELECT m.id, m.mat_code, m.mat_name, m.mat_spec, m.base_uom, m.status, m.current_version
         FROM md_material m ${where}
        ORDER BY m.id DESC
        LIMIT ? OFFSET ?`,
    )
    .all(...params, q.limit, q.offset) as MaterialCandidate[];

  return { items, total, limit: q.limit, offset: q.offset };
}
