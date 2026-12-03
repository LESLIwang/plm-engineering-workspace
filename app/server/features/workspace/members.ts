import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { isProjectMember } from './acl';
import { touchAclEpoch } from './grants';

// 成员资格判定统一在 acl.ts（内核唯一来源），这里只做转发，避免两处实现分叉
export { isProjectMember };

 

export type MemberRole = 'manager' | 'member';

const MEMBER_ROLES: readonly MemberRole[] = ['manager', 'member'];

function assertRole(role: string): MemberRole {
  if (!MEMBER_ROLES.includes(role as MemberRole)) {
    throw AppError.badRequest(`成员角色只能是 manager 或 member，收到：${role}`);
  }
  return role as MemberRole;
}

function assertProjectExists(db: Db, projectId: number): void {
  const row = db.prepare('SELECT 1 FROM ws_project WHERE id = $1').get(projectId);
  if (!row) throw AppError.badRequest(`项目不存在：${projectId}`);
}

function assertUserExists(db: Db, userId: number): void {
  const row = db.prepare('SELECT 1 FROM users WHERE id = $1').get(userId);
  if (!row) throw AppError.badRequest(`用户不存在：${userId}`);
}

export type MemberRow = {
  userId: number;
  username: string;
  displayName: string;
  role: MemberRole;
  createdAt: string;
};

export function listProjectMembers(db: Db, projectId: number): MemberRow[] {
  const rows = db
    .prepare(
      `SELECT m.user_id, u.username, u.displayName, m.member_role, m.created_at
         FROM ws_project_member m
         JOIN users u ON u.id = m.user_id
        WHERE m.project_id = $1
        ORDER BY m.user_id`,
    )
    .all(projectId) as Array<{ user_id: number; username: string; displayName: string; member_role: string; created_at: string }>;

  return rows.map((r) => ({
    userId: Number(r.user_id),
    username: r.username,
    displayName: r.displayName,
    role: r.member_role as MemberRole,
    createdAt: r.created_at,
  }));
}

/**
 * 项目管理者判定。**只用于"谁能增减成员"这类管理入口**，
 * 不参与任何内容授权判定——角色名不是 content.edit 的通行证。
 */
export function isProjectManager(db: Db, userId: number, projectId: number): boolean {
  const row = db
    .prepare("SELECT member_role FROM ws_project_member WHERE user_id = $1 AND project_id = $2")
    .get(userId, projectId) as { member_role: string } | undefined;
  return Boolean(row && row.member_role === 'manager');
}

export function countProjectManagers(db: Db, projectId: number): number {
  const row = db
    .prepare("SELECT COUNT(*) AS c FROM ws_project_member WHERE project_id = $1 AND member_role = 'manager'")
    .get(projectId) as { c: number };
  return Number(row.c);
}

export type AddMemberInput = { projectId: number; userId: number; role?: MemberRole; actor: string };

 
export function addProjectMember(db: Db, input: AddMemberInput): { created: boolean; role: MemberRole } {
  assertProjectExists(db, input.projectId);
  assertUserExists(db, input.userId);
  const role = assertRole(input.role ?? 'member');
  const at = now();
  let created = false;

  db.transaction(() => {
    const existing = db
      .prepare('SELECT member_role FROM ws_project_member WHERE user_id = $1 AND project_id = $2')
      .get(input.userId, input.projectId) as { member_role: string } | undefined;

    if (!existing) {
      db.prepare(
        'INSERT INTO ws_project_member (user_id, project_id, member_role, created_at) VALUES ($1, $2, $3, $4)',
      ).run(input.userId, input.projectId, role, at);
      created = true;
    } else if (existing.member_role !== role) {
      db.prepare('UPDATE ws_project_member SET member_role = $1 WHERE user_id = $2 AND project_id = $3').run(
        role,
        input.userId,
        input.projectId,
      );
    }

    touchAclEpoch(db, input.projectId);
  })();

  return { created, role };
}

export type RemoveMemberResult = {
  /** 是否真的删掉了成员行（不存在时为 false，幂等） */
  removed: boolean;
  /** 移除后该项目的管理者数量，供调用方判断是否会让项目失去管理者 */
  remainingManagers: number;
  /** 因成员资格失效而不再生效的目录授权行数（**行仍在库**，只是不生效） */
  folderGrantsSuspended: number;
  /** 保留的对象级显式授权条数（成员退出不连带撤销这些） */
  objectGrantsRetained: number;
  /** 变更后的全局授权纪元 */
  aclEpoch: number;
};

/**
 * 移除成员。
 *
 * **同一事务内**完成：删成员行 + 抬全局纪元 + 抬项目 `acl_version`。
 * 少任何一步，正在提交中的操作都可能用旧纪元通过校验（这正是 P1 被点出的那条）。
 *
 * 不删授权行、不动对象级授权——原因见文件头。
 */
export function removeProjectMember(
  db: Db,
  input: { projectId: number; userId: number; actor: string },
): RemoveMemberResult {
  return db.transaction(() => removeProjectMemberLocked(db, input)).immediate();
}

function removeProjectMemberLocked(
  db: Db,
  input: { projectId: number; userId: number; actor: string },
): RemoveMemberResult {
  assertProjectExists(db, input.projectId);

  const folderGrantsSuspended = Number(
    (
      db
        .prepare('SELECT COUNT(*) AS c FROM ws_folder_grant WHERE subject_user_id = $1 AND project_id = $2 AND revoked_at IS NULL')
        .get(input.userId, input.projectId) as { c: number }
    ).c,
  );
  const objectGrantsRetained = Number(
    (
      db
        .prepare('SELECT COUNT(*) AS c FROM ws_object_grant WHERE subject_user_id = $1 AND revoked_at IS NULL')
        .get(input.userId) as { c: number }
    ).c,
  );

  let removed = false;
  let epoch = 0;

  db.transaction(() => {
    const result = db
      .prepare('DELETE FROM ws_project_member WHERE user_id = $1 AND project_id = $2')
      .run(input.userId, input.projectId);
    removed = result.changes > 0;

    // 即便成员本来就不存在，也抬一次纪元：调用方认为发生了变更，就不能让并发操作蒙混过去
    epoch = touchAclEpoch(db, input.projectId);
  })();

  return {
    removed,
    remainingManagers: countProjectManagers(db, input.projectId),
    folderGrantsSuspended,
    objectGrantsRetained,
    aclEpoch: epoch,
  };
}

export function setMemberRole(
  db: Db,
  input: { projectId: number; userId: number; role: MemberRole; actor: string },
): { updated: boolean; role: MemberRole } {
  assertProjectExists(db, input.projectId);
  const role = assertRole(input.role);
  let updated = false;

  db.transaction(() => {
    const result = db
      .prepare('UPDATE ws_project_member SET member_role = $1 WHERE user_id = $2 AND project_id = $3')
      .run(role, input.userId, input.projectId);
    updated = result.changes > 0;
    if (updated) touchAclEpoch(db, input.projectId);
  })();

  return { updated, role };
}

/** 诊断：某人所属项目与角色 */
export function describeMember(db: Db, userId: number): Array<{ projectId: number; projectNo: string; role: MemberRole }> {
  const rows = db
    .prepare(
      `SELECT m.project_id, p.project_no, m.member_role
         FROM ws_project_member m
         JOIN ws_project p ON p.id = m.project_id
        WHERE m.user_id = $1
        ORDER BY m.project_id`,
    )
    .all(userId) as Array<{ project_id: number; project_no: string; member_role: string }>;

  return rows.map((r) => ({
    projectId: Number(r.project_id),
    projectNo: r.project_no,
    role: r.member_role as MemberRole,
  }));
}

/**
 * 目录授权范围内的成员查询（只读、最少字段）。
 *
 * 为什么单独开一条：给目录授权选人只需要"这个项目里有哪些有效成员"，
 * 不该顺带获得"管理项目成员"的能力，所以不复用 `members()`（那条要求 manager），
 * 也不放开 `GET /users`（那是系统级账号目录）。
 *
 * 边界：
 * - 只返回 id / 账号 / 显示名，不含邮箱手机号、不含角色以外信息；
 * - 只列**该项目有效成员**且账号处于启用状态（停用账号不能作为授权主体）；
 * - 关键字只在账号与显示名上做包含匹配，长度由调用方 schema 限制。
 */
export type GrantCandidate = { userId: number; username: string; displayName: string };

export function listGrantCandidates(
  db: Db,
  projectId: number,
  input: { q?: string; limit: number; offset: number },
): { candidates: GrantCandidate[]; total: number; limit: number; offset: number } {
  const keyword = (input.q ?? "").trim();
  const like = keyword ? `%${keyword}%` : null;

  const where = `FROM ws_project_member m
      JOIN users u ON u.id = m.user_id
     WHERE m.project_id = $1
       AND u.status = '启用'
       ${like ? "AND (u.username LIKE $2 OR u.displayName LIKE $2)" : ""}`;
  const params = like ? [projectId, like] : [projectId];

  const totalRow = db.prepare(`SELECT COUNT(*) AS c ${where}`).get(...params) as { c: number };
  const rows = db
    .prepare(
      `SELECT m.user_id, u.username, u.displayName ${where}
        ORDER BY u.displayName, u.username, m.user_id
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    )
    .all(...params, input.limit, input.offset) as Array<{ user_id: number; username: string; displayName: string | null }>;

  return {
    candidates: rows.map((r) => ({
      userId: Number(r.user_id),
      username: r.username,
      displayName: r.displayName ?? "",
    })),
    total: Number(totalRow.c),
    limit: input.limit,
    offset: input.offset,
  };
}

/**
 * 授权主体身份状态：只标注服务端**能确证**的事实。
 *
 * - `active`：账号存在且启用、仍是该项目成员；
 * - `disabled`：账号存在但已停用；
 * - `left`：账号存在但已不在该项目（成员被移除后授权行按设计保留，见本文件头部第 1 条）；
 * - `unknown`：查不到账号行——**无法确证**，界面只能显示"身份暂未加载"，
 *   不得据此说"已停用"或"已退出"。
 *
 * 为什么放在服务端：身份是库里的确定事实，前端拿搜索结果去推断身份，
 * 会因为"只取了第一页 20 条"或"关键字没命中"把在职成员误判成停用。
 */
export type SubjectState = 'active' | 'left' | 'disabled' | 'unknown';

export function subjectStateOf(row: {
  account_user_id: number | null;
  status: string | null;
  member_user_id: number | null;
}): SubjectState {
  if (row.account_user_id === null) return 'unknown';
  if (row.status !== '启用') return 'disabled';
  if (row.member_user_id === null) return 'left';
  return 'active';
}
