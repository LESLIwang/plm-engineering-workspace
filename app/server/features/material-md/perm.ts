import type { Db } from '../../core/database';

/**
 * 全局权限查询（与 `AuthService#permissionsOf` 同一口径：isAdmin 拥有全部）。
 *
 * 单独成文件是为了打断循环依赖：`req.ts` 需要判管理员，`req-access.ts` 需要读
 * `req.ts` 的单据/明细类型。把最底层这两个函数放在这里，三边都能引用。
 */

export type Subject = { userId: number };

export function userHasPermission(db: Db, userId: number, code: string): boolean {
  const user = db.prepare('SELECT isAdmin, roleId FROM users WHERE id = $1').get(userId) as
    | { isAdmin: number; roleId: number }
    | undefined;
  if (!user) return false;
  if (user.isAdmin) return true;
  const row = db.prepare(
    `SELECT 1 FROM role_permissions rp JOIN permissions p ON p.id = rp.permissionId
      WHERE rp.roleId = $1 AND p.code = $2`,
  ).get(Number(user.roleId), code);
  return Boolean(row);
}

export function isAdminUser(db: Db, userId: number): boolean {
  const row = db.prepare('SELECT isAdmin FROM users WHERE id = $1').get(userId) as { isAdmin: number } | undefined;
  return Boolean(row?.isAdmin);
}
