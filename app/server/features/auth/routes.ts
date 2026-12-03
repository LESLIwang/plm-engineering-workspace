import { Router } from 'express';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { AuthService } from './service';
import { requirePermission, type AuthedRequest } from './middleware';

const SESSION_MAX_AGE = 7 * 86400;

function setSessionCookie(res: any, token: string) {
  res.setHeader('Set-Cookie', `plm_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}`);
}

function clearSessionCookie(res: any) {
  res.setHeader('Set-Cookie', 'plm_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
}

/** 公开的登录接口：挂载在 /api/auth */
export function authRoutes(db: Db) {
  const router = Router();
  const service = new AuthService(db);

  router.post('/login', (req, res) => {
    const { username, password } = req.body ?? {};
    if (!username || !password) throw AppError.badRequest('请输入用户名与密码');
    const result = service.login(String(username), String(password));
    setSessionCookie(res, result.token);
    res.json({ data: { user: result.user, expiresAt: result.expiresAt } });
  });

  router.post('/logout', (req: AuthedRequest, res) => {
    service.logout(req.sessionToken ?? null);
    clearSessionCookie(res);
    res.json({ data: { ok: true } });
  });

  router.get('/me', (req: AuthedRequest, res) => {
    if (!req.user) throw AppError.unauthorized('尚未登录');
    res.json({ data: req.user });
  });

  router.post('/change-password', (req: AuthedRequest, res) => {
    if (!req.user) throw AppError.unauthorized();
    const { currentPassword, newPassword } = req.body ?? {};
    service.changePassword(req.user.id, String(currentPassword ?? ''), String(newPassword ?? ''));
    // 改密会清空该用户全部会话，这里重新发一个，避免当前页面立刻掉线
    const relogin = service.login(req.user.username, String(newPassword));
    setSessionCookie(res, relogin.token);
    res.json({ data: { ok: true } });
  });

  return router;
}

/** 账号与角色管理：挂载在 /api，需 account.manage */
export function accountRoutes(db: Db) {
  const router = Router();
  const service = new AuthService(db);

  router.get('/users', requirePermission('account.manage'), (_req, res) => {
    res.json({ data: service.listUsers() });
  });

  router.post('/users', requirePermission('account.manage'), (req, res) => {
    res.status(201).json({ data: service.createUser(req.body) });
  });

  router.patch('/users/:id', requirePermission('account.manage'), (req: AuthedRequest, res) => {
    res.json({ data: service.updateUser(Number(req.params.id), req.body, req.user!.id) });
  });

  router.get('/roles', requirePermission('account.manage'), (_req, res) => {
    res.json({ data: service.listRoles() });
  });

  router.get('/permissions', requirePermission('account.manage'), (_req, res) => {
    res.json({ data: service.listPermissions() });
  });

  router.post('/roles', requirePermission('account.manage'), (req, res) => {
    res.status(201).json({ data: service.createRole(req.body ?? {}) });
  });

  router.delete('/roles/:id', requirePermission('account.manage'), (req, res) => {
    res.json({ data: service.deleteRole(Number(req.params.id)) });
  });

  router.put('/roles/:id/permissions', requirePermission('account.manage'), (req, res) => {
    const codes = Array.isArray(req.body?.permissionCodes) ? req.body.permissionCodes.map(String) : null;
    if (!codes) throw AppError.badRequest('请提供 permissionCodes 数组');
    res.json({ data: service.setRolePermissions(Number(req.params.id), codes) });
  });

  return router;
}
