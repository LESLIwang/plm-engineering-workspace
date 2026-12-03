import { Router } from 'express';
import type { Db } from '../../core/database';
import { asyncHandler } from '../../core/http';
import { ReportingService } from './service';
import { ReportingController } from './controller';
import { requirePermission } from '../auth/middleware';
export function reportingRoutes(db: Db) {
  const router = Router(); const controller = new ReportingController(new ReportingService(db));
  router.get('/dashboard',controller.dashboard); router.get('/checks/friday',controller.friday); router.get('/backup',requirePermission('system.backup'),asyncHandler(controller.backup));
  return router;
}
