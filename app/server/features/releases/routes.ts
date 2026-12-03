import { Router } from 'express';
import type { Db } from '../../core/database';
import { ReleaseService } from './service';
import { ReleaseController } from './controller';
export function releaseRoutes(db: Db) {
  const router = Router(); const controller = new ReleaseController(new ReleaseService(db));
  router.get('/releases', controller.list); router.post('/releases', controller.create);
  router.post('/releases/:id/send', controller.send); router.post('/releases/:id/confirm', controller.confirm); router.post('/releases/:id/void', controller.void);
  return router;
}
