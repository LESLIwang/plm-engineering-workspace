import { Router } from 'express';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { requirePermission, type AuthedRequest } from '../auth/middleware';
import { ensureMaturityApplicationSchema } from './schema';
import { createMaturityApplication, maturityViewOf, type MaturityActor } from './service';
import { maturityErpDetail, maturityErpQueue, recordMaturityErpCheck } from './erp-check';
import { maturityChildTaskQueue, openChildTask } from './child-plan-actions';
import { decideSqe, maturityTaskBoard, registerManualProductionCode } from './sqe';

function idOf(raw: unknown, label: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw AppError.badRequest(`${label}不合法`);
  return value;
}

function actorOf(req: Parameters<Parameters<Router['get']>[1]>[0]): MaturityActor {
  const user = (req as AuthedRequest).user;
  if (!user) throw AppError.unauthorized();
  return { userId: user.id, username: user.username };
}

/**
 * 试产 ERP 核对只给**角色**具备 erp.confirm 的账号，不因 isAdmin 放行。
 *
 * 与既有“核原码”一致：试用管理员虽是 isAdmin，但角色没有 erp.confirm，
 * 不应代物料管理员记录 ERP 核对；这里查 role_permissions，不看 isAdmin 补全的权限。
 */
function assertErpConfirmRole(db: Db, req: Parameters<Parameters<Router['get']>[1]>[0]): void {
  const user = (req as AuthedRequest).user;
  if (!user) throw AppError.unauthorized();
  const row = db.prepare(`
    SELECT 1 FROM users u
      JOIN role_permissions rp ON rp.roleId = u.roleId
      JOIN permissions p ON p.id = rp.permissionId AND p.code = 'erp.confirm'
     WHERE u.id = ? AND u.status = '启用'
  `).get(user.id);
  if (!row) throw AppError.forbidden('需要权限：试产 ERP 核对（erp.confirm，按角色授权）');
}

/**
 * MATURITY-01 首段：NPI 发起 T1→T2 试产申请。
 *
 * 权限沿用 `material.approve`（NPI 技术审批权），不新造权限、不改角色授权。
 * 读与写都要求该权限：申请里含当前验证/生产料号，不向无办理资格账号展开。
 */
export function materialMaturityRoutes(db: Db) {
  ensureMaturityApplicationSchema(db);
  const router = Router();
  const npiOnly = requirePermission('material.approve');

  router.get('/md/v2/materials/:id/maturity-application', npiOnly, (req, res, next) => {
    try {
      const materialId = idOf(req.params.id, '物料 id');
      const rawRevision = req.query.revisionId;
      const revisionId = rawRevision === undefined || rawRevision === '' ? null : idOf(rawRevision, '版本 id');
      res.setHeader('Cache-Control', 'no-store');
      res.json({ data: maturityViewOf(db, materialId, revisionId) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/md/v2/materials/:id/maturity-applications', npiOnly, (req, res, next) => {
    try {
      const actor = actorOf(req);
      const materialId = idOf(req.params.id, '物料 id');
      const result = createMaturityApplication(db, actor, materialId, req.body ?? {});
      res.setHeader('Cache-Control', 'no-store');
      res.status(result.already ? 200 : 201).json({ data: result });
    } catch (error) {
      next(error);
    }
  });

  // ---- 第二段：物料管理员人工 ERP 核对记录（只记录，不改 T2/绑定） ----
  router.get('/md/v2/maturity-erp-checks', (req, res, next) => {
    try {
      assertErpConfirmRole(db, req);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ data: maturityErpQueue(db) });
    } catch (error) {
      next(error);
    }
  });

  router.get('/md/v2/maturity-erp-checks/:applicationId', (req, res, next) => {
    try {
      assertErpConfirmRole(db, req);
      const applicationId = idOf(req.params.applicationId, '申请 id');
      res.setHeader('Cache-Control', 'no-store');
      res.json({ data: maturityErpDetail(db, applicationId) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/md/v2/maturity-erp-checks/:applicationId', (req, res, next) => {
    try {
      assertErpConfirmRole(db, req);
      const actor = actorOf(req);
      const applicationId = idOf(req.params.applicationId, '申请 id');
      const result = recordMaturityErpCheck(db, actor, applicationId, req.body ?? {});
      res.setHeader('Cache-Control', 'no-store');
      res.status(result.already ? 200 : 201).json({ data: result });
    } catch (error) {
      next(error);
    }
  });

  // ---- step7：整机子件待办（NPI 从父申请带出的任务领取办理） ----
  router.get('/md/v2/maturity-child-tasks', npiOnly, (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ data: maturityChildTaskQueue(db) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/md/v2/maturity-child-tasks/:taskId/open', npiOnly, (req, res, next) => {
    try {
      const actor = actorOf(req);
      const taskId = idOf(req.params.taskId, '子件任务 id');
      const result = openChildTask(db, actor, taskId, req.body ?? {});
      res.setHeader('Cache-Control', 'no-store');
      res.status(result.already ? 200 : 201).json({ data: result });
    } catch (error) {
      next(error);
    }
  });

  // ---- R5：SQE 待办与决策（服务层严格判 SQE 角色，isAdmin 不代替） ----
  router.get('/md/v2/maturity-tasks', requirePermission('material.view'), (req, res, next) => {
    try {
      const actor = actorOf(req);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ data: maturityTaskBoard(db, actor) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/md/v2/maturity-applications/:id/sqe-decision', requirePermission('maturity.sqe'), (req, res, next) => {
    try {
      const actor = actorOf(req);
      const applicationId = idOf(req.params.id, '申请 id');
      const result = decideSqe(db, actor, applicationId, req.body ?? {});
      res.setHeader('Cache-Control', 'no-store');
      res.status(result.already ? 200 : 201).json({ data: result });
    } catch (error) {
      next(error);
    }
  });

  router.post('/md/v2/maturity-applications/:id/material-production-code', requirePermission('erp.confirm'), (req, res, next) => {
    try {
      const actor = actorOf(req);
      const applicationId = idOf(req.params.id, '申请 id');
      const result = registerManualProductionCode(db, actor, applicationId, req.body ?? {});
      res.setHeader('Cache-Control', 'no-store');
      res.status(result.already ? 200 : 201).json({ data: result });
    } catch (error) {
      next(error);
    }
  });

  // ---- 旧 step6 入口保留为固定拒绝：T3 只能走申请 + SQE 决策 ----
  router.post('/md/v2/materials/:id/maturity-confirm-t3', npiOnly, (req, res, next) => {
    try {
      idOf(req.params.id, '物料 id');
      throw AppError.conflict('旧 NPI 直转 T3 接口已停用；请由 NPI 发起 T2→T3 申请，再由 SQE 确认。');
    } catch (error) {
      next(error);
    }
  });

  return router;
}
