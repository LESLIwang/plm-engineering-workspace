import { Router } from 'express';
import type { Db } from '../../core/database';
import { ChangeService } from './service';
import { ChangeController } from './controller';
export function changeRoutes(db: Db) {
  const router = Router(); const controller = new ChangeController(new ChangeService(db));
  router.get('/ecns', controller.listEcns); router.post('/ecns', controller.createEcn); router.post('/ecns/:id/transition', controller.transitionEcn);
  router.get('/deviations', controller.listDeviations); router.post('/deviations', controller.createDeviation); router.post('/deviations/:id/disposition', controller.disposition);
  return router;
}
