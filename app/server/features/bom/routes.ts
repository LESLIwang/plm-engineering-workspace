import { Router } from 'express';
import type { Db } from '../../core/database';
import { asyncHandler } from '../../core/http';
import { BomService } from './service';
import { BomController } from './controller';

export function bomRoutes(db: Db) {
  const router = Router();
  const controller = new BomController(new BomService(db));
  router.get('/bom-versions', controller.list);
  router.post('/bom-versions', controller.create);
  router.get('/bom-versions/:id/compare', controller.compare);
  router.get('/bom-versions/:id', controller.get);
  router.patch('/bom-versions/:id', controller.update);
  router.post('/bom-versions/:id/lines', controller.addLine);
  router.patch('/bom-lines/:id', controller.updateLine);
  router.delete('/bom-lines/:id', controller.deleteLine);
  router.post('/bom-versions/:id/transition', controller.transition);
  router.get('/bom-versions/:id/package', asyncHandler(controller.package));
  return router;
}
