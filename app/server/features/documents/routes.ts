import { Router } from 'express';
import multer from 'multer';
import type { AppConfig } from '../../core/config';
import type { Db } from '../../core/database';
import { DocumentService } from './service';
import { documentPreviewRoutes } from './preview';
import { DocumentController } from './controller';
export function documentRoutes(db: Db, config: AppConfig) {
  const router = Router(); const service = new DocumentService(db, config.uploadDir);
  const controller = new DocumentController(service);
  router.use(documentPreviewRoutes(db, service));
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadBytes, files: 1 } });
  router.get('/document-folders', controller.listFolders); router.post('/document-folders', controller.createFolder);
  router.patch('/document-folders/:id', controller.updateFolder); router.delete('/document-folders/:id', controller.deleteFolder);
  router.get('/documents', controller.list); router.post('/documents', upload.single('file'), controller.create);
  router.patch('/documents/:id', controller.updateMetadata);
  router.get('/documents/:id/versions', controller.history);
  router.post('/documents/:id/versions', upload.single('file'), controller.createNextVersion);
  router.patch('/documents/:id/location', controller.moveDocument);
  router.post('/documents/:id/transition', controller.transition); router.get('/documents/:id/download', controller.download);
  return router;
}
