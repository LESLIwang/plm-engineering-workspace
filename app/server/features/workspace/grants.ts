import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import {
  effectiveFolderProject,
  normalizePerms,
  objectOwner,
  parsePerms,
  serializePerms,
  type AclObject,
  type ObjectType,
} from './acl';

 

export type GrantWrite = {
  subjectUserId: number;
  projectId: number;
  folderId: number;
  perms: unknown;
  grantedBy: string;
  /** 1 = 向下继承（默认）；0 = 断开继承，父层不再影响本目录 */
  inherit?: 0 | 1;
};

/** 抬升授权纪元。任何授权变化都必须调用，否则并发校验会漏 */
export function touchAclEpoch(db: Db, projectId?: number | null): number {
  const at = now();
  db.prepare('UPDATE ws_acl_epoch SET version = version + 1, updated_at = $1 WHERE id = 1').run(at);
  if (projectId !== null && projectId !== undefined) {
    db.prepare('UPDATE ws_project SET acl_version = acl_version + 1 WHERE id = $1').run(projectId);
  }
  const row = db.prepare('SELECT version FROM ws_acl_epoch WHERE id = 1').get() as { version: number } | undefined;
  return Number(row?.version ?? 0);
}

export function aclEpoch(db: Db): number {
  const row = db.prepare('SELECT version FROM ws_acl_epoch WHERE id = 1').get() as { version: number } | undefined;
  return Number(row?.version ?? 0);
}

function assertProjectExists(db: Db, projectId: number): void {
  const row = db.prepare('SELECT 1 FROM ws_project WHERE id = $1').get(projectId);
  if (!row) throw AppError.badRequest(`项目不存在：${projectId}`);
}

function assertFolderExists(db: Db, folderId: number): void {
  const row = db.prepare('SELECT 1 FROM document_folders WHERE id = $1').get(folderId);
  if (!row) throw AppError.badRequest(`目录不存在：${folderId}`);
}

/**
 * 授权行与目录所属项目的一致性（P2 新增）。
 *
 * 目录一旦绑定了项目，就只能用**该项目**的名义授权——否则会出现
 * "拿 A 项目的成员资格去用 B 项目目录上的授权行"，等于绕过项目边界。
 * 目录未绑定时（历史数据）退回 P1 语义：按授权行自带的 project_id 核成员资格。
 */
function assertProjectMatchesFolder(db: Db, folderId: number, projectId: number): void {
  const bound = effectiveFolderProject(db, folderId);
  if (bound === null) return;
  if (bound !== projectId) {
    throw AppError.badRequest(
      `目录已绑定项目 ${bound}，不能用项目 ${projectId} 的名义授权；请改用该项目，或先把目录重新绑定`,
    );
  }
}

/**
 * 目录授权（或复位一条已撤销的授权）。
 *
 * 拒绝 `folder.grant`：授权权不可转授。要新增授权管理者，走 `bootstrapGrant`。
 */
export function grantFolderPerms(db: Db, input: GrantWrite): { id: number; perms: string[]; revived: boolean } {
  const perms = normalizePerms(input.perms);
  if (perms.includes('folder.grant')) {
    throw AppError.forbidden('授权权不可转授：不能把 folder.grant 授予他人');
  }

  assertProjectExists(db, input.projectId);
  assertFolderExists(db, input.folderId);
  assertProjectMatchesFolder(db, input.folderId, input.projectId);

  const inherit = input.inherit === 0 ? 0 : 1;
  const at = now();
  let id = 0;
  let revived = false;

  db.transaction(() => {
    const existing = db
      .prepare('SELECT id, revoked_at FROM ws_folder_grant WHERE subject_user_id = $1 AND folder_id = $2')
      .get(input.subjectUserId, input.folderId) as { id: number; revoked_at: string | null } | undefined;

    if (existing) {
      revived = existing.revoked_at !== null;
      db.prepare(
        `UPDATE ws_folder_grant
            SET project_id = $1, perms = $2, inherit = $3, granted_by = $4, granted_at = $5, revoked_at = NULL
          WHERE id = $6`,
      ).run(input.projectId, serializePerms(perms), inherit, input.grantedBy, at, existing.id);
      id = Number(existing.id);
    } else {
      const result = db
        .prepare(
          `INSERT INTO ws_folder_grant (subject_user_id, project_id, folder_id, perms, inherit, granted_by, granted_at, revoked_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NULL)`,
        )
        .run(input.subjectUserId, input.projectId, input.folderId, serializePerms(perms), inherit, input.grantedBy, at);
      id = Number(result.lastInsertRowid);
    }

    touchAclEpoch(db, input.projectId);
  })();

  return { id, perms, revived };
}

/** 撤权。行保留，`revoked_at` 置时点；不物理删除，审计链不断 */
export function revokeFolderPerms(db: Db, subjectUserId: number, folderId: number, revokedBy: string): boolean {
  let changed = false;

  db.transaction(() => {
    const row = db
      .prepare(
        'SELECT id, project_id FROM ws_folder_grant WHERE subject_user_id = $1 AND folder_id = $2 AND revoked_at IS NULL',
      )
      .get(subjectUserId, folderId) as { id: number; project_id: number } | undefined;

    if (!row) return;

    db.prepare('UPDATE ws_folder_grant SET revoked_at = $1, granted_by = $2 WHERE id = $3').run(
      now(),
      revokedBy,
      row.id,
    );
    touchAclEpoch(db, Number(row.project_id));
    changed = true;
  })();

  return changed;
}

export type ObjectGrantWrite = {
  subjectUserId: number;
  objectType: ObjectType;
  objectId: number;
  perms: unknown;
  grantedBy: string;
  /** explicit = 人工授权；created_initial = 创建对象时写入的初始编辑权（同样可撤销） */
  source?: 'explicit' | 'created_initial';
  /** 仅 bootstrap 用：允许写入 folder.grant（对象级一般不需要，保留以对称） */
  allowGrantPermission?: boolean;
};

/**
 * 对象级显式授权。
 *
 * 关键点：**创建时写入的初始编辑权也走这里**，`source='created_initial'`。
 * 它不是"创建者永久特权"——撤权走同一条 `revokeObjectPerms`，撤完就真的改不了。
 */
export function grantObjectPerms(db: Db, input: ObjectGrantWrite): { id: number; perms: string[]; revived: boolean } {
  const perms = normalizePerms(input.perms);
  if (perms.includes('folder.grant') && !input.allowGrantPermission) {
    throw AppError.forbidden('对象级授权不接受 folder.grant');
  }

  const source = input.source === 'created_initial' ? 'created_initial' : 'explicit';
  const at = now();
  let id = 0;
  let revived = false;

  db.transaction(() => {
    const existing = db
      .prepare(
        'SELECT id, revoked_at FROM ws_object_grant WHERE subject_user_id = $1 AND object_type = $2 AND object_id = $3',
      )
      .get(input.subjectUserId, input.objectType, input.objectId) as { id: number; revoked_at: string | null } | undefined;

    if (existing) {
      revived = existing.revoked_at !== null;
      db.prepare(
        `UPDATE ws_object_grant
            SET perms = $1, source = $2, granted_by = $3, granted_at = $4, revoked_at = NULL
          WHERE id = $5`,
      ).run(serializePerms(perms), source, input.grantedBy, at, existing.id);
      id = Number(existing.id);
    } else {
      const result = db
        .prepare(
          `INSERT INTO ws_object_grant (subject_user_id, object_type, object_id, perms, source, granted_by, granted_at, revoked_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NULL)`,
        )
        .run(input.subjectUserId, input.objectType, input.objectId, serializePerms(perms), source, input.grantedBy, at);
      id = Number(result.lastInsertRowid);
    }

    // 对象授权可能不属于任何项目（未归属对象），所以用它的锚点项目抬版本，没有就只抬全局纪元
    const owner = objectOwner(db, { objectType: input.objectType, objectId: input.objectId });
    touchAclEpoch(db, owner?.projectId ?? null);
  })();

  return { id, perms, revived };
}

export function revokeObjectPerms(
  db: Db,
  subjectUserId: number,
  objectType: ObjectType,
  objectId: number,
  revokedBy: string,
): boolean {
  let changed = false;

  db.transaction(() => {
    const row = db
      .prepare(
        'SELECT id FROM ws_object_grant WHERE subject_user_id = $1 AND object_type = $2 AND object_id = $3 AND revoked_at IS NULL',
      )
      .get(subjectUserId, objectType, objectId) as { id: number } | undefined;

    if (!row) return;

    db.prepare('UPDATE ws_object_grant SET revoked_at = $1, granted_by = $2 WHERE id = $3').run(
      now(),
      revokedBy,
      row.id,
    );

    const owner = objectOwner(db, { objectType, objectId });
    touchAclEpoch(db, owner?.projectId ?? null);
    changed = true;
  })();

  return changed;
}

/**
 * 创建对象时写入初始编辑权。
 *
 * 这是 ARCHITECT-DECISION 第 2 条的落点：创建人是审计事实，不是不可撤销的权限。
 * 因此这里写的是**一条普通授权**（`source='created_initial'`），可被 `revokeObjectPerms` 撤销。
 */
export function grantInitialObjectEdit(
  db: Db,
  input: { subjectUserId: number; objectType: ObjectType; objectId: number; createdBy: string },
): { id: number; perms: string[]; revived: boolean } {
  return grantObjectPerms(db, {
    subjectUserId: input.subjectUserId,
    objectType: input.objectType,
    objectId: input.objectId,
    perms: ['object.read', 'content.edit'],
    grantedBy: input.createdBy,
    source: 'created_initial',
  });
}

 
export function bootstrapGrant(
  db: Db,
  input: GrantWrite & { includeGrantPermission?: boolean },
): { id: number; perms: string[]; revived: boolean } {
  const perms = normalizePerms(input.perms);
  const withGrant = input.includeGrantPermission ? [...new Set([...perms, 'folder.grant'])].sort() : perms;

  assertProjectExists(db, input.projectId);
  assertFolderExists(db, input.folderId);
  // bootstrap 也受一致性约束：否则"引导"就会成为绕过项目边界的后门
  assertProjectMatchesFolder(db, input.folderId, input.projectId);

  const inherit = input.inherit === 0 ? 0 : 1;
  const at = now();
  let id = 0;
  let revived = false;

  db.transaction(() => {
    const existing = db
      .prepare('SELECT id, revoked_at FROM ws_folder_grant WHERE subject_user_id = $1 AND folder_id = $2')
      .get(input.subjectUserId, input.folderId) as { id: number; revoked_at: string | null } | undefined;

    if (existing) {
      revived = existing.revoked_at !== null;
      db.prepare(
        `UPDATE ws_folder_grant
            SET project_id = $1, perms = $2, inherit = $3, granted_by = 'bootstrap', granted_at = $4, revoked_at = NULL
          WHERE id = $5`,
      ).run(input.projectId, serializePerms(withGrant), inherit, at, existing.id);
      id = Number(existing.id);
    } else {
      const result = db
        .prepare(
          `INSERT INTO ws_folder_grant (subject_user_id, project_id, folder_id, perms, inherit, granted_by, granted_at, revoked_at)
           VALUES ($1, $2, $3, $4, $5, 'bootstrap', $6, NULL)`,
        )
        .run(input.subjectUserId, input.projectId, input.folderId, serializePerms(withGrant), inherit, at);
      id = Number(result.lastInsertRowid);
    }

    touchAclEpoch(db, input.projectId);
  })();

  return { id, perms: withGrant, revived };
}

/** 诊断用：某人当前在某目录的有效权限（含继承） */
export function describeFolderGrant(db: Db, subjectUserId: number, folderId: number): { perms: string[]; rows: number } {
  const rows = db
    .prepare(
      'SELECT folder_id, perms, inherit, granted_by, granted_at FROM ws_folder_grant WHERE subject_user_id = $1 AND revoked_at IS NULL ORDER BY folder_id',
    )
    .all(subjectUserId) as Array<{ folder_id: number; perms: string; inherit: number; granted_by: string; granted_at: string }>;

  return {
    perms: [...new Set(rows.flatMap((r) => parsePerms(r.perms)))].sort(),
    rows: rows.length,
  };
}

// ---------------------------------------------------------------------------
// 目录 → 项目的权威绑定（P2）
// ---------------------------------------------------------------------------

export const FOLDER_PROJECT_CONFLICT = 'FOLDER_PROJECT_CONFLICT';
export const FOLDER_SUBTREE_CYCLE = 'FOLDER_SUBTREE_CYCLE';
export const FOLDER_SUBTREE_TOO_DEEP = 'FOLDER_SUBTREE_TOO_DEEP';
export const HOME_FOLDER_NOT_BINDABLE = 'HOME_FOLDER_NOT_BINDABLE';

const MAX_SUBTREE_NODES = 5000;

/**
 * 收集目录子树（含自身）。成环或超量**直接拒绝**，不截断——
 * 绑定是写操作，静默截断会导致"只绑定了一半子树"，比失败更难排查。
 */
export function collectSubtree(db: Db, folderId: number): number[] {
  const ids: number[] = [];
  const seen = new Set<number>();
  const queue: number[] = [folderId];
  const getChildren = db.prepare('SELECT id FROM document_folders WHERE parentId = $1 ORDER BY id');

  while (queue.length) {
    const id = queue.shift() as number;
    if (seen.has(id)) throw AppError.conflict(`目录子树成环（节点 ${id}），已拒绝绑定`);
    if (ids.length >= MAX_SUBTREE_NODES) {
      throw AppError.conflict(`目录子树超过 ${MAX_SUBTREE_NODES} 个节点，已拒绝绑定`);
    }
    seen.add(id);
    ids.push(id);

    for (const row of getChildren.all(id) as Array<{ id: number }>) queue.push(Number(row.id));
  }

  return ids;
}

export type BindResult = {
  folderId: number;
  projectId: number;
  /** 子树节点数（含自身） */
  subtreeSize: number;
  /** 本次实际改动的行数 */
  updated: number;
  /** 绑定后归属该项目的授权行数（用于确认"绑定与已有授权一致"） */
  grantsInScope: number;
};

/**
 * 把目录（及其未绑定子树）绑定到某个项目。
 *
 * 三条拒绝条件，任一命中就**一个字节都不改**（先全量检查，再事务写入）：
 * 1. 子树里已有**别的项目**的绑定 → 不能靠"绑定父目录"顺手吞并别人的项目目录；
 * 2. 子树里已有**别的项目**的授权行 → 绑定瞬间会让这些授权失效，属于隐式收权，必须先人工处理；
 * 3. 子树里含 Home 私有目录 → Home 按所有者判定，不允许被项目绑定改变语义。
 *
 * 许可的：子树里的未绑定节点（`project_id IS NULL`）以及已绑定到同一项目的节点。
 */
export function bindFolderToProject(
  db: Db,
  input: { folderId: number; projectId: number; actor: string },
): BindResult {
  // Acquire the writer reservation before reading the subtree/grants. Validation,
  // binding and epoch update must observe one serializable write transaction.
  return db.transaction(() => bindFolderToProjectLocked(db, input)).immediate();
}

function bindFolderToProjectLocked(
  db: Db,
  input: { folderId: number; projectId: number; actor: string },
): BindResult {
  assertProjectExists(db, input.projectId);
  assertFolderExists(db, input.folderId);

  const subtree = collectSubtree(db, input.folderId);
  const placeholders = subtree.map(() => '?').join(',');

  const homeNodes = db
    .prepare(`SELECT id, name FROM document_folders WHERE id IN (${placeholders}) AND scope = 'home' ORDER BY id`)
    .all(...subtree) as Array<{ id: number; name: string }>;
  if (homeNodes.length) {
    throw AppError.badRequest(
      `子树含 Home 私有目录（${homeNodes.map((n) => n.name).join('、')}），不允许绑定到项目；Home 按所有者判定`,
    );
  }

  const otherBindings = db
    .prepare(
      `SELECT id, name, project_id FROM document_folders
        WHERE id IN (${placeholders}) AND project_id IS NOT NULL AND project_id <> ?
        ORDER BY id`,
    )
    .all(...subtree, input.projectId) as Array<{ id: number; name: string; project_id: number }>;
  if (otherBindings.length) {
    throw AppError.conflict(
      `子树里有 ${otherBindings.length} 个目录已绑定到别的项目（如「${otherBindings[0].name}」→ 项目 ${otherBindings[0].project_id}），已拒绝绑定`,
    );
  }

  const foreignGrants = db
    .prepare(
      `SELECT COUNT(*) AS c FROM ws_folder_grant
        WHERE folder_id IN (${placeholders}) AND revoked_at IS NULL AND project_id <> ?`,
    )
    .get(...subtree, input.projectId) as { c: number };
  if (Number(foreignGrants.c) > 0) {
    throw AppError.conflict(
      `子树里有 ${foreignGrants.c} 条属于别的项目的有效授权行；绑定会让它们失效（等于隐式收权），请先撤销或改授再绑定`,
    );
  }

  let updated = 0;

  {
    // 只补"未绑定"的节点：已绑定到本项目的不重复写，保证重复绑定是 no-op（updated=0）
    const result = db
      .prepare(`UPDATE document_folders SET project_id = ? WHERE id IN (${placeholders}) AND project_id IS NULL`)
      .run(input.projectId, ...subtree);
    updated = result.changes;

    // 只有真的改变了归属才抬纪元——无变化却抬纪元，会让别人的并发请求无故 409
    if (updated > 0) touchAclEpoch(db, input.projectId);
  }

  const grantsInScope = (
    db
      .prepare(`SELECT COUNT(*) AS c FROM ws_folder_grant WHERE folder_id IN (${placeholders}) AND revoked_at IS NULL`)
      .get(...subtree) as { c: number }
  ).c;

  return {
    folderId: input.folderId,
    projectId: input.projectId,
    subtreeSize: subtree.length,
    updated,
    grantsInScope: Number(grantsInScope),
  };
}

/** 诊断用：某目录的权威所属项目与子树规模 */
export function describeFolderBinding(db: Db, folderId: number): { projectId: number | null; subtreeSize: number } {
  return { projectId: effectiveFolderProject(db, folderId), subtreeSize: collectSubtree(db, folderId).length };
}

// ---------------------------------------------------------------------------
 
// ---------------------------------------------------------------------------

 
export const INITIAL_ORGANIZER_PERMS = [
  'folder.view',
  'folder.create',
  'folder.edit',
  'folder.delete',
  'folder.grant',
  'object.read',
  'content.edit',
  'object.lifecycle',
] as const;

 
export function grantInitialOrganizer(
  db: Db,
  input: { subjectUserId: number; projectId: number; folderId: number; actor: string },
): { id: number; perms: string[]; revived: boolean } {
  assertProjectExists(db, input.projectId);
  assertFolderExists(db, input.folderId);

  const perms = [...INITIAL_ORGANIZER_PERMS];
  const at = now();
  let id = 0;
  let revived = false;

  const existing = db
    .prepare('SELECT id, revoked_at FROM ws_folder_grant WHERE subject_user_id = $1 AND folder_id = $2')
    .get(input.subjectUserId, input.folderId) as { id: number; revoked_at: string | null } | undefined;

  if (existing) {
    revived = existing.revoked_at !== null;
    db.prepare(
      `UPDATE ws_folder_grant
          SET project_id = $1, perms = $2, inherit = 1, granted_by = $3, granted_at = $4, revoked_at = NULL
        WHERE id = $5`,
    ).run(input.projectId, serializePerms(perms), input.actor, at, existing.id);
    id = Number(existing.id);
  } else {
    const result = db
      .prepare(
        `INSERT INTO ws_folder_grant (subject_user_id, project_id, folder_id, perms, inherit, granted_by, granted_at, revoked_at)
         VALUES ($1, $2, $3, $4, 1, $5, $6, NULL)`,
      )
      .run(input.subjectUserId, input.projectId, input.folderId, serializePerms(perms), input.actor, at);
    id = Number(result.lastInsertRowid);
  }

  return { id, perms, revived };
}
