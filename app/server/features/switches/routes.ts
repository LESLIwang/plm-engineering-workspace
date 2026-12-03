import { Router } from 'express';
import type { Db } from '../../core/database';
import { SwitchService } from './service';
import { SwitchController } from './controller';

export function switchRoutes(db: Db) {
  const router = Router(); const controller = new SwitchController(new SwitchService(db));
  router.get('/switches', controller.list); router.post('/switches', controller.create); router.post('/switches/:id/transition', controller.transition);
  return router;
}
