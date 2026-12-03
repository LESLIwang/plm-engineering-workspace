import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { effectiveFolderProject, isProjectMember } from '../workspace/acl';
import { canReadEntity } from '../workspace/material-visibility';
import { findReq, listReqLines, type MaterialReq, type MaterialReqLine } from './req';
import { isAdminUser, userHasPermission, type Subject } from './perm';

 

export type { Subject };
export { isAdminUser, userHasPermission };

/** 明细的目标目录：行级优先，其次单据默认；都没有就是 null（不猜） */
export function targetFolderIdOf(req: MaterialReq, line: MaterialReqLine): number | null {
  const lineFolder = Number((line as unknown as { target_folder_id?: number | null }).target_folder_id);
  if (Number.isInteger(lineFolder) && lineFolder > 0) return lineFolder;
  const reqFolder = Number((req as unknown as { default_folder_id?: number | null }).default_folder_id);
  return Number.isInteger(reqFolder) && reqFolder > 0 ? reqFolder : null;
}

/** 该单据涉及的全部项目（单据自身 + 每行目标目录的有效项目） */
export function involvedProjectIds(db: Db, req: MaterialReq, lines: MaterialReqLine[]): number[] {
  const ids = new Set<number>();
  const reqProject = Number((req as unknown as { project_id?: number | null }).project_id);
  if (Number.isInteger(reqProject) && reqProject > 0) ids.add(reqProject);
  for (const line of lines) {
    const folderId = targetFolderIdOf(req, line);
    if (folderId === null) continue;
    const projectId = effectiveFolderProject(db, folderId);
    if (projectId !== null) ids.add(projectId);
  }
  return [...ids].sort((a, b) => a - b);
}

/** 显式授予到物料本身的 object.read */
function hasExplicitMaterialRead(db: Db, userId: number, materialId: number): boolean {
  return Boolean(db.prepare(
    `SELECT 1 FROM ws_object_grant
      WHERE object_type = 'material' AND object_id = $1 AND subject_user_id = $2
        AND revoked_at IS NULL AND perms LIKE '%object.read%'`,
  ).get(materialId, userId));
}

/** 某一行关联到的物料（三条来源：查重命中、req_line_id 反指、编码相同） */
function lineMaterialIds(db: Db, line: MaterialReqLine): number[] {
  const ids = new Set<number>();
  const dupHit = Number((line as unknown as { dup_hit_mat?: number | null }).dup_hit_mat);
  if (Number.isInteger(dupHit) && dupHit > 0) ids.add(dupHit);
  const byLine = db.prepare(
    'SELECT id FROM md_material WHERE req_line_id = $1 AND deleted_at IS NULL',
  ).all(line.id) as Array<{ id: number }>;
  for (const row of byLine) ids.add(Number(row.id));
  if (line.mat_code) {
    const byCode = db.prepare(
      'SELECT id FROM md_material WHERE mat_code = $1 AND deleted_at IS NULL',
    ).all(line.mat_code) as Array<{ id: number }>;
    for (const row of byCode) ids.add(Number(row.id));
  }
  return [...ids];
}

/** 这一行归属的项目：行目录优先，其次单据默认目录 / 单据项目；都没有 → null（不推断） */
function lineProjectId(db: Db, req: MaterialReq, line: MaterialReqLine): number | null {
  const folderId = targetFolderIdOf(req, line);
  if (folderId !== null) return effectiveFolderProject(db, folderId);
  const reqProject = Number((req as unknown as { project_id?: number | null }).project_id);
  return Number.isInteger(reqProject) && reqProject > 0 ? reqProject : null;
}

export type ReqScope = { req: MaterialReq; lines: MaterialReqLine[] };

/** 读取单据 + 明细；单据不存在时 404 */
export function loadReqScope(db: Db, reqId: number): ReqScope {
  const req = findReq(db, reqId);
  return { req, lines: listReqLines(db, req.id) };
}

 
function canReadLine(db: Db, subject: Subject, req: MaterialReq, line: MaterialReqLine): boolean {
  const materialIds = lineMaterialIds(db, line);
  if (materialIds.length) {
    return materialIds.every((id) => canReadEntity(db, subject, 'material', id));
  }

  const projectId = lineProjectId(db, req, line);
  if (projectId === null) return false;

  const applicantUserId = Number((req as unknown as { applicant_user_id?: number | null }).applicant_user_id);
  const reqProjectId = Number((req as unknown as { project_id?: number | null }).project_id);
  if (Number.isInteger(applicantUserId) && applicantUserId > 0 && applicantUserId === subject.userId
    && projectId === reqProjectId) return true;

  return isProjectMember(db, subject.userId, projectId);
}

/**
 * 能否看见这张单：**逐行全覆盖**。
 *
 * 旧实现"有关联物料且都可读 → 整单可读"会忽略同一张单里未落料的其它行，
 * 等于用一行对象的授权换取整单内容（含别的项目、未落料行的名称与编码）。
 * 现在每一行都必须各自被覆盖；空单据只有管理员可读。
 */
export function canReadReq(db: Db, subject: Subject, scope: ReqScope): boolean {
  if (isAdminUser(db, subject.userId)) return true;
  if (!scope.lines.length) return false;
  return scope.lines.every((line) => canReadLine(db, subject, scope.req, line));
}

/**
 * 操作人对"这次操作涉及的项目集合"是否有完整授权。
 * 跨项目单据靠它保证：申请人身份不能替代其它项目的成员资格。
 */
export function assertSubjectCoversProjects(
  db: Db, subject: Subject, projectIds: number[], action = '操作',
): void {
  if (isAdminUser(db, subject.userId)) return;
  const unique = [...new Set(projectIds.filter((id) => Number.isInteger(id) && id > 0))];
  const missing = unique.filter((projectId) => !isProjectMember(db, subject.userId, projectId));
  if (missing.length) {
    throw AppError.forbidden(
      `你对这次${action}涉及的项目没有完整授权，已拒绝整单${action}；请补授权或换有权限的人处理。`,
    );
  }
}

/**
 * 读守卫：可见但无权 → 403（单据 id 在路径里，隐藏存在性没有意义；
 * 真正要藏的是"有没有关联物料、有没有收号、对象 id"这些内容）。
 */
export function assertReqVisible(db: Db, subject: Subject, reqId: number): ReqScope {
  const scope = loadReqScope(db, reqId);
  if (!canReadReq(db, subject, scope)) {
    throw AppError.forbidden('无权访问该申请单：你的账号不在它的申请人/项目授权范围内');
  }
  return scope;
}

 
export function canOperateReq(db: Db, subject: Subject, scope: ReqScope): boolean {
  const { req, lines } = scope;
  if (isAdminUser(db, subject.userId)) return true;

  const applicantUserId = Number((req as unknown as { applicant_user_id?: number | null }).applicant_user_id);
  const projects = involvedProjectIds(db, req, lines);
  const reqProjectId = Number((req as unknown as { project_id?: number | null }).project_id);
  const outsideOwnProject = projects.filter((projectId) => projectId !== reqProjectId);

  if (Number.isInteger(applicantUserId) && applicantUserId > 0 && applicantUserId === subject.userId
    && outsideOwnProject.length === 0) return true;
  if (!projects.length) return false;
  return projects.every((projectId) => isProjectMember(db, subject.userId, projectId));
}

/** 操作守卫：单据不存在/不可见 → 404；可见但无操作授权 → 403 */
export function assertReqOperable(db: Db, subject: Subject, scope: ReqScope): void {
  if (!canReadReq(db, subject, scope)) {
    throw AppError.forbidden('无权访问该申请单：你的账号不在它的申请人/项目授权范围内');
  }
  if (!canOperateReq(db, subject, scope)) {
    throw AppError.forbidden('你对这张单据涉及的项目没有完整授权，已拒绝整单操作；请让有权限的人处理或补授权');
  }
}

/** 收号/落料共同的入口检查：全局动作 + 单据操作授权 + 明细可读（全行或整单拒绝） */
export function assertReceiptOperator(db: Db, subject: Subject, scope: ReqScope): void {
  if (!userHasPermission(db, subject.userId, 'erp.confirm')) {
    throw AppError.forbidden('该操作需要权限：erp.confirm');
  }
  assertReqOperable(db, subject, scope);
  assertReqLinesReadable(db, subject, scope);
}

/** 完整明细可读：已关联的物料必须可读；有不可读的整单拒绝，不裁行 */
export function assertReqLinesReadable(db: Db, subject: Subject, scope: ReqScope): void {
  for (const line of scope.lines) {
    const linked = db.prepare(
      'SELECT id FROM md_material WHERE req_line_id = $1 AND deleted_at IS NULL',
    ).get(line.id) as { id: number } | undefined;
    if (!linked) continue;
    if (!canReadEntity(db, subject, 'material', Number(linked.id))) {
      throw AppError.forbidden('该单据有关联物料你无权查看，已拒绝整单操作');
    }
  }
}
