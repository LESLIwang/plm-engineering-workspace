import { Router } from 'express';
import type { Db } from '../../core/database';
import { asyncHandler } from '../../core/http';
import { MaterialBomService } from './service';
import { MaterialBomController } from './controller';

/**
 * 物料级 BOM 接口。
 * 路径用 material-revisions / material-bom-lines，与旧的产品级 bom-versions / bom-lines 明确区分，
 * 避免两套 BOM 的接口混在一起。
 */
export function materialBomRoutes(db: Db) {
  const router = Router();
  const controller = new MaterialBomController(new MaterialBomService(db));

  router.get('/materials/:id/used-in', controller.usedIn);
  router.get('/material-revisions/:id/bom', controller.tree);
  router.get('/material-revisions/:id/bom/compare', controller.compare);
  router.get('/material-revisions/:id/bom/export', asyncHandler(controller.package));
  router.post('/material-revisions/:id/bom-lines', controller.addLine);
  router.post('/material-revisions/:id/bom-lines/refresh-outdated', controller.refreshOutdated);
  router.patch('/material-bom-lines/:id', controller.updateLine);
  router.delete('/material-bom-lines/:id', controller.deleteLine);

  return router;
}
