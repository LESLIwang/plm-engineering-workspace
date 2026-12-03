import { Router } from 'express';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { requirePermission, type AuthedRequest } from '../auth/middleware';
import { ensureFirstCodeSchema, ensureSwitchCheckSchema } from './schema';
import {
  recordSwitchCheck, recordSwitchDisposition, switchDispositionQueue, switchReadinessOf, type SwitchActor,
} from './service';
import { executeSwitch, switchExecutionQueue, switchExecutionView } from './execution';
import { pointerFactsOf, pointerScan, repairProductionPointer } from './pointer-consistency';
import { createFirstProductionCode, firstCodeFactsOf } from './first-code';
import { confirmParentBomSync, ensureParentBomSchema, parentBomTaskQueue } from './parent-bom-sync';

/**
 * MATURITY-01 第三段路由：§9 换绑前核查与处置。
 *
 * 读：物料管理员（角色 erp.confirm）与 NPI（material.approve）都能看。
 * 写核查：只给**角色**具备 erp.confirm 的账号（不因 isAdmin 放行，与试产核对同一把尺）。
 * 写处置：NPI（material.approve，沿用既有授权口径）。
 */
export function materialSwitchRoutes(db: Db) {
  ensureSwitchCheckSchema(db);
  ensureFirstCodeSchema(db);
  ensureParentBomSchema(db);
  const router = Router();

  const actorOf = (req: AuthedRequest): SwitchActor => {
    const user = req.user;
    if (!user) throw AppError.unauthorized();
    return { userId: user.id, username: user.username };
  };

  const hasErpConfirmRole = (req: AuthedRequest): boolean => {
    const user = req.user;
    if (!user) return false;
    const row = db.prepare(`
      SELECT 1 FROM users u
        JOIN role_permissions rp ON rp.roleId = u.roleId
        JOIN permissions p ON p.id = rp.permissionId AND p.code = 'erp.confirm'
       WHERE u.id = ? AND u.status = '启用'
    `).get(user.id);
    return Boolean(row);
  };

  const assertCanRead = (req: AuthedRequest) => {
    const user = req.user;
    if (!user) throw AppError.unauthorized();
    if (hasErpConfirmRole(req)) return;
    if (user.isAdmin || user.permissions.includes('material.approve')) return;
    throw AppError.forbidden('需要权限：换绑前核查查看（erp.confirm 或 material.approve）');
  };

  const assertErpConfirm = (req: AuthedRequest) => {
    if (!hasErpConfirmRole(req)) {
      throw AppError.forbidden('需要权限：换绑前核查登记（erp.confirm，按角色授权）');
    }
  };

  /** 端侧不要靠 isAdmin 猜“能不能登记核查”：由服务端按角色给出能力位 */
  const capabilitiesOf = (req: AuthedRequest) => {
    const user = req.user;
    return {
      check: hasErpConfirmRole(req),
      dispose: Boolean(user && (user.isAdmin || user.permissions.includes('material.approve'))),
    };
  };

  const idOf = (raw: unknown, label: string): number => {
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) throw AppError.badRequest(`${label} 不合法`);
    return id;
  };

  router.get('/md/v2/maturity-switch-checks/:applicationId', (req, res, next) => {
    try {
      assertCanRead(req as AuthedRequest);
      const applicationId = idOf(req.params.applicationId, '申请 id');
      res.setHeader('Cache-Control', 'no-store');
      res.json({ data: { ...switchReadinessOf(db, applicationId), capabilities: capabilitiesOf(req as AuthedRequest) } });
    } catch (error) {
      next(error);
    }
  });

  router.post('/md/v2/maturity-switch-checks/:applicationId', (req, res, next) => {
    try {
      assertErpConfirm(req as AuthedRequest);
      const actor = actorOf(req as AuthedRequest);
      const applicationId = idOf(req.params.applicationId, '申请 id');
      const result = recordSwitchCheck(db, actor, applicationId, req.body ?? {});
      const capabilities = capabilitiesOf(req as AuthedRequest);
      res.setHeader('Cache-Control', 'no-store');
      res.status(result.already ? 200 : 201).json({
        data: { ...result, detail: { ...result.detail, capabilities } },
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/md/v2/switch-disposition-queue', requirePermission('material.approve'), (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ data: switchDispositionQueue(db) });
    } catch (error) {
      next(error);
    }
  });

  // ---- 第四段：生产执行版切换（隔离演练；只给角色 erp.confirm） ----
  router.get('/md/v2/switch-execution-queue', (req, res, next) => {
    try {
      assertErpConfirm(req as AuthedRequest);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ data: switchExecutionQueue(db) });
    } catch (error) {
      next(error);
    }
  });

  router.get('/md/v2/switch-executions/:applicationId', (req, res, next) => {
    try {
      assertErpConfirm(req as AuthedRequest);
      const applicationId = idOf(req.params.applicationId, '申请 id');
      res.setHeader('Cache-Control', 'no-store');
      res.json({ data: switchExecutionView(db, applicationId) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/md/v2/switch-executions/:applicationId', (req, res, next) => {
    try {
      assertErpConfirm(req as AuthedRequest);
      const actor = actorOf(req as AuthedRequest);
      const applicationId = idOf(req.params.applicationId, '申请 id');
      const result = executeSwitch(db, actor, applicationId, req.body ?? {});
      res.setHeader('Cache-Control', 'no-store');
      res.status(result.completed && !result.already ? 201 : 200).json({ data: result });
    } catch (error) {
      next(error);
    }
  });

  /**
   * 生产执行版指针一致性（step4/fix1）。
   *
   * 扫描只读；修正**逐物料**、只在隔离演练环境开放（服务层 assertDrillEnvironment），
   * 且事实有歧义时固定 409，不自动写。只改指针，不动绑定/成熟度/申请。
   */
  // ---- 第五段：普通 3 类首次取得 1 码（隔离演练；只给角色 erp.confirm） ----
  router.get('/md/v2/first-code/:applicationId', (req, res, next) => {
    try {
      assertErpConfirm(req as AuthedRequest);
      const applicationId = idOf(req.params.applicationId, '申请 id');
      res.setHeader('Cache-Control', 'no-store');
      res.json({ data: firstCodeFactsOf(db, applicationId) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/md/v2/first-code/:applicationId', (req, res, next) => {
    try {
      assertErpConfirm(req as AuthedRequest);
      const actor = actorOf(req as AuthedRequest);
      const applicationId = idOf(req.params.applicationId, '申请 id');
      const result = createFirstProductionCode(db, actor, applicationId, req.body ?? {});
      res.setHeader('Cache-Control', 'no-store');
      res.status(result.completed && !result.already ? 201 : 200).json({ data: result });
    } catch (error) {
      next(error);
    }
  });

   
  router.get('/md/v2/parent-bom-tasks', (req, res, next) => {
    try {
      assertErpConfirm(req as AuthedRequest);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ data: parentBomTaskQueue(db) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/md/v2/parent-bom-tasks/:taskId/sync', (req, res, next) => {
    try {
      assertErpConfirm(req as AuthedRequest);
      const actor = actorOf(req as AuthedRequest);
      const taskId = idOf(req.params.taskId, '父 BOM 待办 id');
      const result = confirmParentBomSync(db, actor, taskId, req.body ?? {});
      res.setHeader('Cache-Control', 'no-store');
      res.status(result.already ? 200 : 201).json({ data: result });
    } catch (error) {
      next(error);
    }
  });

  router.get('/md/v2/pointer-consistency', (req, res, next) => {
    try {
      assertErpConfirm(req as AuthedRequest);
      const rawMaterial = req.query.materialId;
      const materialId = rawMaterial === undefined || rawMaterial === ''
        ? null
        : idOf(rawMaterial, '物料 id');
      res.setHeader('Cache-Control', 'no-store');
      res.json({ data: pointerScan(db, { materialId }) });
    } catch (error) {
      next(error);
    }
  });

  router.get('/md/v2/pointer-consistency/:materialId', (req, res, next) => {
    try {
      assertErpConfirm(req as AuthedRequest);
      const materialId = idOf(req.params.materialId, '物料 id');
      res.setHeader('Cache-Control', 'no-store');
      res.json({ data: pointerFactsOf(db, materialId) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/md/v2/pointer-consistency/:materialId/repair', (req, res, next) => {
    try {
      assertErpConfirm(req as AuthedRequest);
      const actor = actorOf(req as AuthedRequest);
      const materialId = idOf(req.params.materialId, '物料 id');
      const result = repairProductionPointer(db, actor, materialId, req.body ?? {});
      res.setHeader('Cache-Control', 'no-store');
      res.status(result.already ? 200 : 201).json({ data: result });
    } catch (error) {
      next(error);
    }
  });

  router.post('/md/v2/switch-checks/:checkId/dispositions', requirePermission('material.approve'), (req, res, next) => {
    try {
      const actor = actorOf(req as AuthedRequest);
      const checkId = idOf(req.params.checkId, '核查 id');
      const result = recordSwitchDisposition(db, actor, checkId, req.body ?? {});
      const capabilities = capabilitiesOf(req as AuthedRequest);
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json({ data: { ...result, detail: { ...result.detail, capabilities } } });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
