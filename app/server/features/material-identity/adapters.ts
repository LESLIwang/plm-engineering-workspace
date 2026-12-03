 
import type { SqlDatabase } from '../../core/db/sqlite';
import { AppError } from '../../core/errors';
import { assertEntityEditable } from '../workspace/material-visibility';
import { ensureHomeInboxFolder } from '../workspace/writer';
import {
  assertManagedCreateAllowed,
  auditOwnership,
  auditRefLink,
  ensureCreatedRef,
  ensureFolderRef,
  resolveManagedFolder as resolveManagedFolderInDb,
  writeObjectAnchor,
} from '../ownership/managed-folder';
import type {
  ActorContext,
  AuthorizationPort,
  OwnershipPort,
  OwnershipWriter,
  ResolvedFolder,
} from './contract';
import { miError } from './errors';

const ACTION_CREATE = 'material.create';

/** 用户的有效动作权限（与 `AuthService.permissionsOf` 同一口径：管理员取全表） */
export function permissionsOfUser(
  db: SqlDatabase,
  userId: number,
): { isAdmin: boolean; permissions: string[] } {
  const user = db.prepare('SELECT id, isAdmin, roleId FROM users WHERE id = $1')
    .get(userId) as { id: number; isAdmin: number; roleId: number } | undefined;
  if (!user) return { isAdmin: false, permissions: [] };
  if (Number(user.isAdmin) === 1) {
    const rows = db.prepare('SELECT code FROM permissions').all() as Array<{ code: string }>;
    return { isAdmin: true, permissions: rows.map((row) => row.code) };
  }
  const rows = db.prepare(`
    SELECT p.code FROM role_permissions rp
    JOIN permissions p ON p.id = rp.permissionId
    WHERE rp.roleId = $1
  `).all(user.roleId) as Array<{ code: string }>;
  return { isAdmin: false, permissions: rows.map((row) => row.code) };
}

/** 只有"明确的权限/可见性拒绝"才转成 MI_FORBIDDEN；其余错误原样抛 */
function isExplicitDenial(error: unknown): boolean {
  return error instanceof AppError && (error.status === 403 || error.status === 404);
}

function deny(message: string, field: string): never {
  throw miError('MI_FORBIDDEN', message, [{ field, message: '权限不足或对象不可见' }]);
}

export function createDbAuthorizationPort(db: SqlDatabase): AuthorizationPort {
  return {
    assertCanCreate(actor, target) {
      const { isAdmin, permissions } = permissionsOfUser(db, actor.userId);
      if (!isAdmin && !permissions.includes(ACTION_CREATE)) {
        deny('当前账号没有建料权限（material.create）', 'actor');
      }
      if (target.managedFolderId === null) return;
      try {
        // 目录建料的三项能力（新增/读/编辑）与旧建料入口同一判定
        assertManagedCreateAllowed(db, actor.userId, target.managedFolderId, 'material');
      } catch (error) {
        if (isExplicitDenial(error)) {
          deny('指定目录不存在、不可见或缺少建料所需权限', 'managedFolderId');
        }
        throw error;
      }
    },
    assertCanEdit(actor, materialId) {
      try {
        assertEntityEditable(db, { userId: actor.userId }, 'material', materialId);
      } catch (error) {
        if (isExplicitDenial(error)) {
          // 不可见与不存在同形：不告诉调用方"这个对象存在但你没权限"
          deny('无权编辑该物料，或对象不存在', 'materialId');
        }
        throw error;
      }
    },
  };
}

/** 默认整理目录：创建者 Home 下的「新建物料」（解析或幂等创建） */
export function resolveOrCreateHomeFolder(
  db: SqlDatabase,
  actor: ActorContext,
  at: string,
): ResolvedFolder {
  const folderId = db.transaction(() => ensureHomeInboxFolder(db, actor.userId, at)).immediate();
  return { projectId: null, folderId };
}

export function createDbOwnershipPort(db: SqlDatabase, options: { now: () => string }): OwnershipPort {
  return {
    resolveManagedFolder(actor, folderId) {
      try {
        const folder = resolveManagedFolderInDb(db, actor.userId, folderId);
        assertManagedCreateAllowed(db, actor.userId, folderId, 'material');
        return { projectId: folder.projectId, folderId: folder.folderId };
      } catch (error) {
        if (isExplicitDenial(error)) return null;
        // 业务性拒绝（如"Home 不用于项目建料"/"目录未绑定项目"）也是明确的"不能用"
        if (error instanceof AppError && error.status === 400) return null;
        throw error;
      }
    },
    resolveDefaultHome(actor) {
      return resolveOrCreateHomeFolder(db, actor, options.now());
    },
  };
}

/**
 * 归属写入器。必须在物料/版本/占用的**同一事务**里被调用：
 * 任一写入失败（含锚点主键冲突）都会让整笔建料回滚。
 *
 * 写什么（B3C2-FIX1）：
 *  1. **一个**锚点，落在归属目录（显式整理目录或默认「新建物料」）——一个物料只有一个锚点；
 *  2. 归属目录上的 `created_here` 引用；
 *  3. 若锚点不在创建者 Home「新建物料」，再在那里写一条 `referenced` 引用（同一 material 对象，
 *     不复制物料、不建第二锚点）；两处相同时只保留第 2 条；
 *  4. 锚点与**每条**引用各写一条审计。
 */
export function createOwnershipWriter(db: SqlDatabase): OwnershipWriter {
  return {
    write(input) {
      const actorLabel = `user:${input.actor.userId}`;
      writeObjectAnchor(db, {
        objectType: 'material',
        objectId: input.materialId,
        projectId: input.folder.projectId,
        folderId: input.folder.folderId,
        at: input.at,
        label: '物料',
      });
      const ref = ensureCreatedRef(db, {
        folderId: input.folder.folderId,
        objectType: 'material',
        objectId: input.materialId,
        actor: actorLabel,
        at: input.at,
      });
      auditOwnership(db, {
        objectType: 'material',
        objectId: input.materialId,
        projectId: input.folder.projectId,
        folderId: input.folder.folderId,
        refId: ref.refId,
        actor: actorLabel,
        entryPoint: input.entryPoint,
        refCreated: ref.created,
      });

      // Home「新建物料」另放一处：只在锚点不在那里时写，且不升级/覆盖既有来源
      const inboxId = input.homeInbox?.folderId ?? null;
      if (inboxId === null || inboxId === input.folder.folderId) return;
      const linked = ensureFolderRef(db, {
        folderId: inboxId,
        objectType: 'material',
        objectId: input.materialId,
        actor: actorLabel,
        at: input.at,
        origin: 'referenced',
      });
      auditRefLink(db, {
        folderId: inboxId,
        objectType: 'material',
        objectId: input.materialId,
        refId: linked.refId,
        origin: 'referenced',
        created: linked.created,
        actor: actorLabel,
        entryPoint: input.entryPoint,
      });
    },
  };
}
