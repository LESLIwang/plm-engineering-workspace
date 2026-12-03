import { Router } from 'express';
import type { AppConfig } from '../../core/config';
import type { Db } from '../../core/database';
import { SystemService } from './service';

export function systemRoutes(db: Db, config: AppConfig) {
  const router = Router();
  const service = new SystemService(db, config);

  router.get('/system/data-info', (req, res) => {
    // 计数按调用者可见集合算，必须带会话身份（requireAuth 在前）
    const user = (req as unknown as { user?: { id?: number } }).user;
    res.json({ data: service.dataInfo(Number(user?.id ?? 0)) });
  });

  router.post('/system/backup', (_req, res) => {
    res.json({ data: service.backupNow() });
  });

  router.post('/system/backups/check', (req, res) => {
    const name = String((req.body as { name?: unknown } | undefined)?.name ?? '');
    res.json({ data: service.checkFullBackup(name) });
  });

  return router;
}
