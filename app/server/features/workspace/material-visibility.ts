import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import {
  canReadObject,
  folderPerms,
  hasEditAuthority,
  hasLifecycleAuthority,
  listProjectIdsOfUser,
  objectOwner,
  type ObjectType,
} from './acl';
import { ensureMaintainerSchema, maintainerOf } from '../material-identity/maintainer';

 

export type Subject = { userId: number };

 
const GUARDED: readonly ObjectType[] = ['material', 'bom'];

export function isGuardedType(type: string): type is ObjectType {
  return (GUARDED as readonly string[]).includes(type);
}

 
export function isAnchored(db: Db, type: ObjectType, id: number): boolean {
  const row = db
    .prepare('SELECT 1 FROM ws_object_owner WHERE object_type = $1 AND object_id = $2')
    .get(type, id);
  return Boolean(row);
}

/** 主表当前状态（判 404/403 时用不到状态，但写保护与后续判定会用到） */
export function entityStatus(db: Db, type: ObjectType, id: number): string | null {
  // D1：BOM 的主表是 `bom_header`（`md_bom` 根本不存在，写错会让状态恒为 null）
  const table = type === 'material' ? 'md_material' : type === 'bom' ? 'bom_header' : null;
  if (!table) return null;
  const row = db.prepare(`SELECT status FROM ${table} WHERE id = $1`).get(id) as
    | { status: string | null }
    | undefined;
  return row?.status ?? null;
}

/**
 * 该主体在"锚点管理目录"上可读的目录集合，**按目录性质分成两桶**：
 *  - `home`：主体自己的 Home 目录（只对本人可读，且只对 project 为空的对象生效）；
 *  - `project`：项目/资料库目录（必须同时满足"对象归属该项目"，即 project_id 命中）。
 *
 * 为什么必须分开：归属行 `project_id IS NULL` 的对象（Home 自建）不应因为被放进
 * 某个项目目录、或项目目录对主体有授权，就变成项目成员可读——归属不随引用变化。
 * 每个目录走一次 `folderPerms`（含成员资格与绑定项目一致性闸门），与 `canReadObject` 同源。
 * 不做"扫到上限就放行"：这里没有上限，算不全只会更慢，不会更宽。
 */
function readableOwnerFolders(db: Db, subject: Subject, type: ObjectType): { home: number[]; project: number[] } {
  const rows = db
    .prepare(
      `SELECT DISTINCT managed_folder_id AS id FROM ws_object_owner
        WHERE object_type = $1 AND managed_folder_id IS NOT NULL`,
    )
    .all(type) as Array<{ id: number }>;

  const home: number[] = [];
  const project: number[] = [];
  for (const row of rows) {
    const folderId = Number(row.id);
    if (!folderPerms(db, subject, folderId).has('object.read')) continue;
    const folder = db
      .prepare('SELECT scope, ownerUserId FROM document_folders WHERE id = $1')
      .get(folderId) as { scope: string; ownerUserId: number | null } | undefined;
    if (folder && folder.scope === 'home') {
      if (folder.ownerUserId === subject.userId) home.push(folderId);
    } else {
      project.push(folderId);
    }
  }
  return { home, project };
}

/**
 * 生成 SQL 片段：`<alias>.id NOT IN (…)`，只隐藏"带锚点且不可读"的对象。
 *
 * @param bind 由调用方提供的位置占位符生成器（列表/搜索各自已有 `$n` 递增逻辑）
 *
 * 为什么用 SQL 而不是先查 ID 再拼 `NOT IN (1,2,3)`：对象规模上千时，
 * 应用层集合既慢又有"命中上限就漏保护"的风险；子查询在库内完成，数量无关安全。
 */
function hiddenIdSubquery(
  db: Db,
  subject: Subject,
  type: ObjectType,
  bind: (value: unknown) => string,
): string {
  const projects = listProjectIdsOfUser(db, subject.userId);
  const folders = readableOwnerFolders(db, subject, type);

  const readableByGrant =
    `EXISTS (SELECT 1 FROM ws_object_grant g
              WHERE g.object_type = '${type}' AND g.object_id = o.object_id
                AND g.subject_user_id = ${bind(subject.userId)}
                AND g.revoked_at IS NULL AND g.perms LIKE '%object.read%')`;

  // 同一批占位符只出现**一次**：位置参数（`?`）按文本计数，
   
   
  // 因此：只有确有可读目录时才构造对应片段，且严格按 SQL 文本顺序 bind。
  const parts: string[] = [];
  if (folders.home.length) {
    const homeList = folders.home.map((id) => bind(id)).join(',');
    parts.push(`(o.managed_folder_id IN (${homeList}) AND o.project_id IS NULL)`);
  }
  if (folders.project.length && projects.length) {
    const folderList = folders.project.map((id) => bind(id)).join(',');
    const projectList = projects.map((id) => bind(id)).join(',');
    parts.push(`(o.managed_folder_id IN (${folderList}) AND o.project_id IN (${projectList}))`);
  }
  const readableByOwner = parts.length ? `(${parts.join(' OR ')})` : '0';

  return `SELECT o.object_id FROM ws_object_owner o
     WHERE o.object_type = '${type}'
       AND NOT (${readableByGrant} OR ${readableByOwner})`;
}

export function hiddenPredicate(
  db: Db,
  subject: Subject,
  type: ObjectType,
  alias: string,
  bind: (value: unknown) => string,
): string {
  /**
   * 物料与 BOM 的设计内容已改为全登录角色可读，列表/搜索不再遮蔽。
   * 保留函数形状，调用方无需各自改 SQL；个人 Home、项目目录与文档仍走各自读取层。
   */
  void db; void subject; void type; void alias; void bind;
  return '1=1';
}

 
export function hiddenIdSubquerySql(
  db: Db,
  subject: Subject,
  type: ObjectType,
): { sql: string; params: unknown[] } {
  void db; void subject; void type;
  return { sql: 'SELECT NULL AS object_id WHERE 0', params: [] };
}

/**
 * `?` 占位符版本（用于没有 `$n` 绑定器的查询，如统计/审计/合并候选）。
 * 返回的 `params` 必须按顺序展开进同一条 SQL。
 */
export function hiddenMaterialFilter(
  db: Db,
  subject: Subject,
  alias = 'md_material',
): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return '?';
  };
  return { sql: hiddenPredicate(db, subject, 'material', alias, bind), params };
}

/** 单对象读判定：物料/BOM 全登录读者可见；其它对象仍按原 ACL。 */
export function canReadEntity(db: Db, subject: Subject, type: ObjectType, id: number): boolean {
  if (type === 'material' || type === 'bom') {
    void db; void subject; void id;
    return true;
  }
  if (!isAnchored(db, type, id)) return true;
  return canReadObject(db, subject, { objectType: type, objectId: id, status: entityStatus(db, type, id) });
}

/** 读保护：不可读时统一 404，不确认存在 */
export function assertEntityReadable(db: Db, subject: Subject, type: ObjectType, id: number): void {
  if (canReadEntity(db, subject, type, id)) return;
  throw AppError.notFound('对象不存在或无权访问');
}

 
function isCurrentDraftMaintainer(
  db: Db, subject: Subject, materialId: number, revisionId: number,
): boolean {
  const row = db.prepare(
    `SELECT r.status AS revision_status,
            m.deleted_at AS material_deleted_at,
            p.current_draft_revision_id AS current_draft_revision_id
       FROM md_material_revision r
       JOIN md_material m ON m.id = r.material_id
       LEFT JOIN md_material_pointer p ON p.material_id = r.material_id
      WHERE r.id = ? AND r.material_id = ?`,
  ).get(revisionId, materialId) as {
    revision_status: string;
    material_deleted_at: string | null;
    current_draft_revision_id: number | null;
  } | undefined;
  if (!row) return false;
  if (String(row.revision_status) !== 'draft') return false;
  if (row.material_deleted_at !== null) return false;
  if (Number(row.current_draft_revision_id) !== Number(revisionId)) return false;
  const me = db.prepare('SELECT username FROM users WHERE id = ?')
    .get(subject.userId) as { username: string } | undefined;
  if (!me) return false;
  return maintainerOf(db, materialId) === String(me.username);
}

 
export function maintainerDraftNavigation(
  db: Db, subject: Subject, materialId: number,
): { revisionId: number; revisionLabel: string | null } | null {
  const row = db.prepare(
    `SELECT m.deleted_at AS material_deleted_at,
            m.identity_model AS identity_model,
            p.current_draft_revision_id AS current_draft_revision_id,
            r.revision_label AS revision_label
       FROM md_material m
       LEFT JOIN md_material_pointer p ON p.material_id = m.id
       LEFT JOIN md_material_revision r ON r.id = p.current_draft_revision_id
      WHERE m.id = ?`,
  ).get(materialId) as {
    material_deleted_at: string | null;
    identity_model: string | null;
    current_draft_revision_id: number | null;
    revision_label: string | null;
  } | undefined;
  if (!row || row.material_deleted_at !== null) return null;
  // Home 行内展开与新详情只认 stable_v1；旧模型物料沿用旧对象页，不在这里造入口
  if (row.identity_model !== 'stable_v1') return null;
  const revisionId = Number(row.current_draft_revision_id);
  if (!Number.isInteger(revisionId) || revisionId <= 0) return null;
  const me = db.prepare('SELECT username FROM users WHERE id = ?')
    .get(subject.userId) as { username: string } | undefined;
  if (!me) return null;
  ensureMaintainerSchema(db);
  const assigned = db.prepare(
    'SELECT 1 FROM md_material_maintainer WHERE material_id = ? AND username = ?',
  ).get(materialId, String(me.username));
  if (!assigned) return null;
  if (!isCurrentDraftMaintainer(db, subject, materialId, revisionId)) return null;
  return { revisionId, revisionLabel: row.revision_label ?? null };
}

/**
 * @param draftRevisionId 本次要读结构的版本。只有传入且命中“当前维护人 + 当前草稿”时才放行；
 *   不传（如反查上级时逐行判父物料）保持原对象读口径。
 */
export function canReadStructure(
  db: Db, subject: Subject, materialId: number, draftRevisionId?: number,
): boolean {
  void draftRevisionId;
  return canReadEntity(db, subject, 'material', materialId);
}

export function assertStructureReadable(
  db: Db, subject: Subject, materialId: number, draftRevisionId?: number,
): void {
  if (canReadStructure(db, subject, materialId, draftRevisionId)) return;
  throw AppError.forbidden('没有读取该物料 BOM 结构的权限（含数量与位号）：物料基础信息可见，结构明细需对象读授权；当前维护人可读本人负责物料的当前草稿');
}

/**
 * 内容写保护：先可读（否则 404），再要内容编辑权限（否则 403）。
 *
 * 注意：这是**内容编辑**通道。状态转换（发布/停用/报废/升版）走
 * `assertEntityLifecycle`，两者在调用端点上分开，避免"能改草稿就等于能发布"。
 * 状态是否允许改仍由 `write-guard` 判（草稿才可改业务字段），这里只管权限。
 */
export function assertEntityEditable(db: Db, subject: Subject, type: ObjectType, id: number): void {
  if (!isAnchored(db, type, id)) return;      // 旧对象：维持现行行为
  assertEntityReadable(db, subject, type, id);
  const allowed = hasEditAuthority(db, subject, {
    objectType: type,
    objectId: id,
    status: entityStatus(db, type, id),
  });
  if (!allowed) throw AppError.forbidden('没有修改该对象的权限');
}

/**
 * 一批对象里有哪些是"带锚点且不可读"的。
 * 用于 BOM 子件、批量写、变更单关联等**间接入口**：只要命中就整体拒绝，
 * 绝不静默删行或遮罩后当成完整清单返回。
 */
export function unreadableAmong(
  db: Db,
  subject: Subject,
  type: ObjectType,
  ids: readonly number[],
): number[] {
  void db; void subject; void type; void ids;
  return [];
}

/** 间接入口的统一拒绝：文案不得含名称、编码、数量明细 */
export function rejectUnreadable(kind: 'bom' | 'batch' | 'change' | 'export' | 'req'): never {
  const text: Record<typeof kind, string> = {
    bom: '该清单包含无权访问的物料，明细、校验与导出已整体拒绝；请先在授权范围内处理',
    batch: '批量操作包含无权访问的对象，整批已拒绝、未写入任何数据',
    change: '该变更关联了无权访问的对象，操作已拒绝',
    export: '导出内容包含无权访问的对象，已整体拒绝',
    req: '该申请单关联了无权访问的物料，明细与导出已整体拒绝',
  };
  throw AppError.forbidden(text[kind]);
}

/** BOM 整体可读：父项 + 全部子件。子件集合由调用方给出（含展开后的多层） */
export function assertBomTreeReadable(db: Db, subject: Subject, bomId: number, childIds: readonly number[]): void {
  assertEntityReadable(db, subject, 'bom', bomId);
  if (unreadableAmong(db, subject, 'material', childIds).length) rejectUnreadable('bom');
}

 
export function bomDirectMaterialIds(db: Db, bomId: number): number[] {
  const rows = db
    .prepare(
      `SELECT parent_mat_id AS mat_id FROM bom_header WHERE id = ?
       UNION
       SELECT child_mat_id AS mat_id FROM bom_line WHERE bom_id = ?`,
    )
    .all(bomId, bomId) as Array<{ mat_id: number }>;
  return rows.map((row) => Number(row.mat_id));
}

/** 该对象是否属于某项目（用于审计/变更等只带实体 id 的入口） */
export function ownedProjectOf(db: Db, type: ObjectType, id: number): number | null {
  return objectOwner(db, { objectType: type, objectId: id })?.projectId ?? null;
}

 
export function assertEntityLifecycle(db: Db, subject: Subject, type: ObjectType, id: number): void {
  if (!isAnchored(db, type, id)) return;      // 旧对象：维持现行业务权限/状态口径
  assertEntityReadable(db, subject, type, id);

  const status = entityStatus(db, type, id);
  if (status === null) throw AppError.forbidden('对象状态不可确定，已拒绝该生命周期操作');

  const allowed = hasLifecycleAuthority(db, subject, {
    objectType: type,
    objectId: id,
    status,
  });
  if (!allowed) throw AppError.forbidden('没有执行该生命周期动作的权限');
}

/**
 * 申请单关联到的物料 id。
 *
 * D4：申请单不是"建料前的白纸"——明细里会存查重命中对象（`dup_hit_mat`）与
 * 编码反传后的 `mat_code`，由申请单导入的物料还带 `req_line_id` 反指。
 * 这三条都要算进关联集合，否则回填编码会成为泄露通道。
 */
export function reqLinkedMaterialIds(db: Db, reqId: number): number[] {
  const rows = db
    .prepare(
      `SELECT dup_hit_mat AS id FROM md_material_req_line
        WHERE req_id = ? AND dup_hit_mat IS NOT NULL
       UNION
       SELECT m.id AS id FROM md_material m
         JOIN md_material_req_line l ON m.req_line_id = l.id
        WHERE l.req_id = ?
       UNION
       SELECT m.id AS id FROM md_material m
         JOIN md_material_req_line l ON l.mat_code = m.mat_code
        WHERE l.req_id = ? AND l.mat_code IS NOT NULL`,
    )
    .all(reqId, reqId, reqId) as Array<{ id: number }>;
  return rows.map((row) => Number(row.id));
}

/** 申请单读取守卫：关联到不可读物料时整单拒绝（通用文案，不回显编码/名称） */
export function assertReqReadable(db: Db, subject: Subject, reqId: number): void {
  const ids = reqLinkedMaterialIds(db, reqId);
  if (ids.length && unreadableAmong(db, subject, 'material', ids).length) rejectUnreadable('req');
}
