import { limitedWorkspaceRole } from '../../../shared/library-policy';
import { touchAclEpoch } from '../workspace/grants';
import { randomBytes } from 'node:crypto';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { hashPassword, verifyPassword, checkPasswordStrength } from '../../core/password';
import type { Db } from '../../core/database';

export type SessionUser = {
  id: number;
  username: string;
  displayName: string;
  isAdmin: boolean;
  mustChangePassword: boolean;
  roleCode: string;
  roleName: string;
  homeAudience?: string;
  permissions: string[];
};

const SESSION_DAYS = 7;

/** 从 Cookie 头里取会话令牌：不引入额外依赖，手工解析 */
export function readSessionToken(cookieHeader?: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === 'plm_session') {
      try { return decodeURIComponent(rest.join('=')); } catch { return null; }
    }
  }
  return null;
}

export class AuthService {
  constructor(private db: Db) {}

  private permissionsOf(user: { id: number; isAdmin: number; roleId: number }): string[] {
    if (user.isAdmin) {
      return (this.db.prepare(`SELECT p.code FROM permissions p WHERE p.code <> 'library.organize'
        OR EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.roleId=? AND rp.permissionId=p.id)`).all(user.roleId) as any[]).map(row => row.code);
    }
    return (this.db.prepare(`SELECT p.code FROM role_permissions rp
      JOIN permissions p ON p.id = rp.permissionId WHERE rp.roleId = $1`).all(user.roleId) as any[])
      .map((row) => row.code);
  }

  private toSessionUser(user: any): SessionUser {
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      isAdmin: Boolean(user.isAdmin),
      mustChangePassword: Boolean(user.mustChangePassword),
      roleCode: user.roleCode,
      roleName: user.roleName,
      homeAudience: user.homeAudience,
      permissions: this.permissionsOf(user),
    };
  }

  private findUserByName(username: string) {
    return this.db.prepare(`SELECT u.*, r.code AS roleCode, r.name AS roleName, r.homeAudience
      FROM users u JOIN roles r ON r.id = u.roleId WHERE lower(u.username) = lower($1)`).get(username) as any;
  }

  private findUserById(id: number) {
    return this.db.prepare(`SELECT u.*, r.code AS roleCode, r.name AS roleName, r.homeAudience
      FROM users u JOIN roles r ON r.id = u.roleId WHERE u.id = $1`).get(id) as any;
  }

  login(username: string, password: string) {
    const user = this.findUserByName(String(username ?? '').trim());
    // 用户名不存在与密码错误给同一句提示，避免被用来枚举账号
    if (!user || !verifyPassword(String(password ?? ''), user.passwordHash)) {
      throw AppError.unauthorized('用户名或密码不正确');
    }
    if (user.status !== '启用') throw AppError.forbidden('该账号已停用，请联系管理员');

    const at = now();
    const token = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400_000).toISOString();
    /**
     * 同一账号只保留一次成功登录。
     *
     * 已验证密码后才进入这个事务：失败登录不会删除当前会话；事务只按 userId 删除，
     * 因此不会影响其它账号。同一浏览器的其它标签共享本次成功登录下发的新 cookie，
     * 继续使用新 session；旧 token 随后失效。
     * 使用 immediate 事务，多个并发登录也会串行完成，最后提交的成功登录是唯一有效会话。
     * 旧会话之后即使主动 logout，也只按自己的 token 删除，不会撤销这个新会话。
     */
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO sessions (token,userId,createdAt,expiresAt,lastSeenAt,userAgent)
        VALUES ($1,$2,$3,$4,$5,$6)`).run(token, user.id, at, expiresAt, at, null);
      this.db.prepare('DELETE FROM sessions WHERE userId=$1 AND token<>$2').run(user.id, token);
      this.db.prepare('UPDATE users SET lastLoginAt=$1 WHERE id=$2').run(at, user.id);
    }).immediate();
    return { token, user: this.toSessionUser(user), expiresAt };
  }

  logout(token: string | null) {
    if (token) this.db.prepare('DELETE FROM sessions WHERE token=$1').run(token);
    return { ok: true };
  }

  /** 校验会话；顺带做滑动续期，避免用着用着被踢下线 */
  resolve(token: string | null): SessionUser | null {
    if (!token) return null;
    const row = this.db.prepare('SELECT * FROM sessions WHERE token=$1').get(token) as any;
    if (!row) return null;
    if (row.expiresAt < now()) {
      this.db.prepare('DELETE FROM sessions WHERE token=$1').run(token);
      return null;
    }
    const user = this.findUserById(row.userId);
    if (!user || user.status !== '启用') return null;
    const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400_000).toISOString();
    this.db.prepare('UPDATE sessions SET lastSeenAt=$1, expiresAt=$2 WHERE token=$3').run(now(), expiresAt, token);
    return this.toSessionUser(user);
  }

  changePassword(userId: number, currentPassword: string, nextPassword: string) {
    const user = this.findUserById(userId);
    if (!user) throw AppError.notFound('账号不存在');
    if (!verifyPassword(String(currentPassword ?? ''), user.passwordHash)) throw AppError.badRequest('当前密码不正确');
    const weak = checkPasswordStrength(String(nextPassword ?? ''));
    if (weak) throw AppError.badRequest(weak);
    if (currentPassword === nextPassword) throw AppError.badRequest('新密码不能与当前密码相同');
    this.db.prepare('UPDATE users SET passwordHash=$1, mustChangePassword=0 WHERE id=$2')
      .run(hashPassword(nextPassword), userId);
    // 改密后让其它会话失效，只保留当前会话
    this.db.prepare('DELETE FROM sessions WHERE userId=$1').run(userId);
    return { ok: true };
  }

  // ---------- 账号管理（需 account.manage） ----------
  listUsers() {
    return this.db.prepare(`SELECT u.id,u.username,u.displayName,u.status,u.isAdmin,u.mustChangePassword,
      u.createdAt,u.lastLoginAt,r.code AS roleCode,r.name AS roleName,r.id AS roleId
      FROM users u JOIN roles r ON r.id = u.roleId ORDER BY u.id`).all();
  }

  createUser(input: any) {
    const username = String(input.username ?? '').trim();
    const displayName = String(input.displayName ?? '').trim();
    if (!username) throw AppError.badRequest('登录名必填');
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) throw AppError.badRequest('登录名 3-32 位，仅限字母、数字、下划线、点、横线');
    if (!displayName) throw AppError.badRequest('显示名必填');
    if (this.db.prepare('SELECT id FROM users WHERE lower(username)=lower($1)').get(username)) throw AppError.conflict('该登录名已存在');
    const role = this.db.prepare('SELECT * FROM roles WHERE id=$1').get(Number(input.roleId)) as any;
    if (!role) throw AppError.badRequest('角色不存在');
    const weak = checkPasswordStrength(String(input.password ?? ''));
    if (weak) throw AppError.badRequest(weak);

    const result = this.db.prepare(`INSERT INTO users (username,displayName,passwordHash,roleId,status,isAdmin,mustChangePassword,createdAt)
      VALUES ($1,$2,$3,$4,$5,0,1,$6)`).run(
      username, displayName, hashPassword(input.password), role.id,
      input.status === '停用' ? '停用' : '启用', now(),
    );
    return this.db.prepare('SELECT id,username,displayName,status,createdAt FROM users WHERE id=$1')
      .get(Number(result.lastInsertRowid));
  }

  updateUser(id: number, input: any, actorId: number) {
    const user = this.db.prepare('SELECT * FROM users WHERE id=$1').get(id) as any;
    if (!user) throw AppError.notFound('账号不存在');
    const patch: any = {};
    if (input.displayName !== undefined) {
      const value = String(input.displayName).trim();
      if (!value) throw AppError.badRequest('显示名不能为空');
      patch.displayName = value;
    }
    if (input.roleId !== undefined) {
      const role = this.db.prepare('SELECT id FROM roles WHERE id=$1').get(Number(input.roleId));
      if (!role) throw AppError.badRequest('角色不存在');
      patch.roleId = Number(input.roleId);
    }
    if (input.status !== undefined) {
      if (input.status === '停用' && id === actorId) throw AppError.badRequest('不能停用自己的账号');
      patch.status = input.status === '停用' ? '停用' : '启用';
      if (patch.status === '停用') this.db.prepare('DELETE FROM sessions WHERE userId=$1').run(id);
    }
    if (input.password) {
      const weak = checkPasswordStrength(String(input.password));
      if (weak) throw AppError.badRequest(weak);
      patch.passwordHash = hashPassword(input.password);
      patch.mustChangePassword = 1;
      this.db.prepare('DELETE FROM sessions WHERE userId=$1').run(id);
    }
    const keys = Object.keys(patch);
    if (!keys.length) throw AppError.badRequest('没有需要修改的字段');
    // 命名参数 @key 改为位置参数：编号按 patch 键顺序递增，主键 id 排在最后
    this.db.prepare(`UPDATE users SET ${keys.map((key, index) => `${key}=$${index + 1}`).join(',')} WHERE id=$${keys.length + 1}`)
      .run(...keys.map((key) => patch[key]), id);
    return this.db.prepare('SELECT id,username,displayName,status,roleId FROM users WHERE id=$1').get(id);
  }

  listRoles() {
    const roles = this.db.prepare('SELECT * FROM roles ORDER BY id').all() as any[];
    const grantStmt = this.db.prepare(`SELECT p.code,p.name,p.module,p.action FROM role_permissions rp
      JOIN permissions p ON p.id = rp.permissionId WHERE rp.roleId = $1 ORDER BY p.code`);
    return roles.map((role) => ({ ...role, permissions: grantStmt.all(role.id), permissionCount: grantStmt.all(role.id).length }));
  }

  listPermissions() {
    return this.db.prepare('SELECT * FROM permissions ORDER BY module, code').all();
  }

  setRolePermissions(roleId: number, codes: string[]) {
    const role = this.db.prepare('SELECT * FROM roles WHERE id=$1').get(roleId) as any;
    if (!role) throw AppError.notFound('角色不存在');
    if (role.code === 'admin') throw AppError.conflict('管理员角色固定拥有全部权限，不支持修改');
    if (limitedWorkspaceRole(role.code) && codes.includes('library.organize')) throw AppError.badRequest('采购与 SQE 岗位不能整理公共资料库');
    const pick = this.db.prepare('SELECT id FROM permissions WHERE code=$1');
    const link = this.db.prepare('INSERT INTO role_permissions (roleId,permissionId) VALUES ($1,$2) ON CONFLICT DO NOTHING');
    this.db.transaction(() => {
      const hadOrganization = Boolean(this.db.prepare(`SELECT 1 FROM role_permissions rp JOIN permissions p ON p.id=rp.permissionId WHERE rp.roleId=? AND p.code='library.organize'`).get(roleId));
      this.db.prepare('DELETE FROM role_permissions WHERE roleId=$1').run(roleId);
      for (const code of codes) {
        const row = pick.get(code) as any;
        if (row) link.run(roleId, row.id);
      }
      if (hadOrganization !== codes.includes('library.organize')) touchAclEpoch(this.db);
    })();
    return this.listRoles().find((item) => item.id === roleId);
  }

  /**
   * 新建自定义角色。
   *
   * 为什么需要：只有「管理员全通 / 游客只读」两档时，「能编辑但不能审批」这类岗位
   * 建不出来，只能靠人自觉。角色必须能按岗位定义，权限才管得住。
   *
   * 内置角色不可删改（管理员固定全权），自定义角色可自由增删。
   */
  createRole(input: { code?: string; name?: string; description?: string; homeAudience?: string; permissionCodes?: string[] }) {
    const code = String(input.code ?? '').trim().toLowerCase();
    const name = String(input.name ?? '').trim();
    if (!/^[a-z][a-z0-9_-]{1,23}$/.test(code)) {
      throw AppError.badRequest('角色代码需以字母开头、2–24 位，只允许小写字母、数字、下划线与连字符');
    }
    if (!name) throw AppError.badRequest('请填写角色名称');
    if (limitedWorkspaceRole(code) && input.permissionCodes?.includes('library.organize')) throw AppError.badRequest('采购与 SQE 岗位不能整理公共资料库');
    const audience = input.homeAudience ?? 'legacy';
    if (!['staff','restricted','legacy'].includes(audience)) throw AppError.badRequest('请选择有效的账号类型');
    const dup = this.db.prepare('SELECT id FROM roles WHERE code=$1 OR name=$2').get(code, name) as { id: number } | undefined;
    if (dup) throw AppError.conflict('角色代码或名称已存在');

    const pick = this.db.prepare('SELECT id FROM permissions WHERE code=$1');
    const link = this.db.prepare('INSERT INTO role_permissions (roleId,permissionId) VALUES ($1,$2) ON CONFLICT DO NOTHING');
    let newId = 0;
    this.db.transaction(() => {
      const result = this.db.prepare(
        'INSERT INTO roles (code, name, description, builtin, createdAt,homeAudience) VALUES ($1,$2,$3,0,$4,$5)',
      ).run(code, name, String(input.description ?? '').trim() || null, new Date().toISOString(), audience);
      newId = Number(result.lastInsertRowid);
      for (const item of input.permissionCodes ?? []) {
        const row = pick.get(String(item)) as { id: number } | undefined;
        if (row) link.run(newId, row.id);
      }
    })();
    return this.listRoles().find((item) => item.id === newId);
  }

  /** 删除自定义角色。内置角色与仍被账号引用的角色不允许删除 —— 否则那些账号会变成没有角色。 */
  deleteRole(roleId: number) {
    const role = this.db.prepare('SELECT * FROM roles WHERE id=$1').get(roleId) as { code: string; builtin: number } | undefined;
    if (!role) throw AppError.notFound('角色不存在');
    if (role.builtin || role.code === 'admin') throw AppError.conflict('内置角色不可删除');
    const used = this.db.prepare('SELECT COUNT(*) AS c FROM users WHERE roleId=$1').get(roleId) as { c: number };
    if (used.c > 0) throw AppError.conflict(`还有 ${used.c} 个账号在使用该角色，请先改绑其他角色`);
    this.db.prepare('DELETE FROM roles WHERE id=$1').run(roleId);
    return { deleted: 1 };
  }
}
