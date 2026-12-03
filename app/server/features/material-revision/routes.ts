import { Router } from 'express';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import type { AuthedRequest } from '../auth/middleware';
import { ensureRevisionDraftSchema } from './schema';
import { handoverMaintainer, handoverRecipients, maintainerHistory, maintainerOf } from '../material-identity/maintainer';
import {
  bomCarryOf, createRevisionDraft, decideBomLine, fieldChangesOf,
  updateDraftRevision, type ReviseActor,
} from './service';

function actorOf(req: Parameters<Parameters<Router['get']>[1]>[0]): ReviseActor {
  const user = (req as AuthedRequest).user;
  if (!user) throw AppError.unauthorized();
  return { userId: user.id, username: user.username };
}

function idOf(raw: unknown, label: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw AppError.badRequest(`${label}不合法`);
  return value;
}

 
export function materialRevisionRoutes(db: Db) {
  ensureRevisionDraftSchema(db);
  const router = Router();

  /** 从最新已发布版起草；已有草稿则返回同一份（reused=true） */
  router.post('/md/v2/materials/:id/revisions/draft', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    res.json({ data: createRevisionDraft(db, actor, materialId) });
  });

  /** 保存草稿基础信息：规格可改；名称/单位/供应属性等锁定 */
  router.patch('/md/v2/materials/:id/versions/:revisionId', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    res.json({ data: updateDraftRevision(db, actor, materialId, revisionId, req.body ?? {}) });
  });

  /** 升版专用 BOM 视图：带入结果 + 子件版本差异 + 已有决策（按内容授权裁剪） */
  router.get('/md/v2/materials/:id/versions/:revisionId/bom-carry', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    res.json({ data: bomCarryOf(db, actor, materialId, revisionId) });
  });

  /** 草稿字段差异与交接记录（后段 ERP 分流依据；按内容授权裁剪） */
  router.get('/md/v2/materials/:id/versions/:revisionId/field-changes', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    res.json({ data: fieldChangesOf(db, actor, materialId, revisionId) });
  });

  /** 维护人与创建人（创建人只读历史身份；维护人是当前可改草稿的人） */
  router.get('/md/v2/materials/:id/maintainer', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const row = db.prepare('SELECT created_by FROM md_material WHERE id = ? AND deleted_at IS NULL')
      .get(materialId) as { created_by: string } | undefined;
    if (!row) throw AppError.notFound('物料不存在');
    res.json({ data: { materialId, creator: String(row.created_by), maintainer: maintainerOf(db, materialId), history: maintainerHistory(db, materialId) } });
  });

  /**
   * 管理权移交：由**有交接权的人**（material.approve）指定接收人。
   * 接收人不能自助接管；可读、有发起权都不构成接管资格。
   */
  router.get('/md/v2/materials/:id/maintainer/recipients', (req, res) => {
    res.json({ data: handoverRecipients(db, idOf(req.params.id, '物料 id')) });
  });

  router.post('/md/v2/materials/:id/maintainer', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    const body = req.body as { toUsername?: unknown; reason?: unknown; expectedMaintainer?: unknown } | undefined;
    res.json({ data: handoverMaintainer(db, actor, materialId, String(body?.toUsername ?? ''), String(body?.reason ?? ''), typeof body?.expectedMaintainer === 'string' ? body.expectedMaintainer : undefined) });
  });

  /** 逐行确认：跟随最新（默认）或保留历史版（必须填原因；可指定具体已发布版） */
  router.post('/md/v2/materials/:id/versions/:revisionId/bom-decisions', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const body = req.body as { lineId?: unknown; decision?: unknown; revisionId?: unknown; reason?: unknown } | undefined;
    const decision = body?.decision === 'keep-history' ? 'keep-history'
      : body?.decision === 'use-latest' ? 'use-latest' : null;
    if (!decision) throw AppError.badRequest('决策只能是 use-latest 或 keep-history');
    const data = decideBomLine(db, actor, materialId, revisionId, {
      lineId: idOf(body?.lineId, 'BOM 行 id'),
      decision,
      revisionId: body?.revisionId === undefined || body?.revisionId === null ? null : idOf(body.revisionId, '子件版本 id'),
      reason: body?.reason === undefined || body?.reason === null ? null : String(body.reason),
    });
    res.json({ data });
  });

  return router;
}
