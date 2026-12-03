import type { Db } from '../../core/database';
import { limitedWorkspaceRole } from '../../../shared/library-policy';

export const ORGANIZE_LIBRARY = 'library.organize';

function roleOfUser(db: Db, userId: number) {
  return db.prepare(`SELECT r.code, r.id FROM roles r JOIN users u ON u.roleId=r.id
    WHERE u.id=? AND u.status='启用'`).get(userId) as { code: string; id: number } | undefined;
}

export function canBrowsePublicLibrary(db: Db, userId: number): boolean {
  const role = roleOfUser(db, userId);
  return !!role && !limitedWorkspaceRole(role.code);
}

/** QA duty is an explicit role assignment. System administration alone grants no document authority. */
export function isLibraryOrganizer(db: Db, userId: number): boolean {
  const role = roleOfUser(db,userId);
  return !!role && !limitedWorkspaceRole(role.code) && !!db.prepare(`SELECT 1 FROM role_permissions rp
    JOIN permissions p ON p.id=rp.permissionId WHERE rp.roleId=? AND p.code=?`).get(role.id,ORGANIZE_LIBRARY);
}
