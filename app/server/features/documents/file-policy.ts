import { AppError } from '../../core/errors';
import type { Db } from '../../core/database';
import { isReadOnlyFileRole, isResearchFileRole } from '../../../shared/file-role-policy';

export type FileClass = 'ordinary' | 'rd' | 'unclassified';
export function fileRoleCode(db: Db, userId: number): string {
  const row = db.prepare('SELECT r.code,r.homeAudience FROM users u JOIN roles r ON r.id=u.roleId WHERE u.id=?').get(userId) as {code:string;homeAudience:string} | undefined;
  return row?.homeAudience === 'restricted' ? 'guest' : row?.code ?? '';
}
export function mayReadOriginal(code: string, fileClass: FileClass): boolean {
  return !isReadOnlyFileRole(code) && (fileClass === 'ordinary' || isResearchFileRole(code));
}

export function assertWorkspaceFileWriter(db: Db, userId: number): void {
  if (isReadOnlyFileRole(fileRoleCode(db, userId))) throw AppError.forbidden('只读岗位只能浏览文件与目录');
}
