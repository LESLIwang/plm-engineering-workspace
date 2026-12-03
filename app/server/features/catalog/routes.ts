import { Router } from 'express';
import multer from 'multer';
import type { Db } from '../../core/database';
import { asyncHandler } from '../../core/http';
import { CatalogRepository } from './repository';
import { CatalogService } from './service';
import { CatalogController } from './controller';

export function catalogRoutes(db: Db) {
  const router = Router();
  const controller = new CatalogController(new CatalogService(db));
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1 } });

  // 产品与试产批次：BOM 模块仍按产品组织，待三期并入物料
  router.get('/products', controller.listProducts);
  router.post('/products', controller.createProduct);
  router.post('/products/:id/batches', controller.createBatch);
  router.get('/batches', controller.listBatches);
  router.patch('/batches/:id', controller.updateBatch);

  // 分类与编码规则
  router.get('/categories', controller.listCategories);
  router.post('/categories', controller.createCategory);
  router.patch('/categories/:id', controller.updateCategory);

  // 可转交账号列表（登录即可访问）
  router.get('/user-options', controller.userOptions);

  // ERP 待同步队列
  router.get('/erp-queue', controller.listErpQueue);
  router.patch('/erp-queue/:id', controller.markErp);

  // 成熟度（按版本操作）
  router.post('/material-revisions/:id/maturity', controller.upgradeMaturity);
  router.get('/material-revisions/:id/maturity', controller.maturityHistory);

  // 导入相关必须在 /materials/:id 之前注册，避免 "import-template" 被当成 id
  router.get('/materials', controller.listMaterials);
  router.post('/materials', controller.createMaterial);
  router.get('/materials/options', controller.listOptions);
  router.get('/materials/import-template', asyncHandler(controller.importTemplate));
  router.post('/materials/import/preview', upload.single('file'), asyncHandler(controller.importPreview));
  router.post('/materials/import/commit', controller.importCommit);

  // 单条物料
  router.get('/materials/:id', controller.findMaterial);
  router.patch('/materials/:id', controller.updateMaterial);
  router.post('/materials/:id/submit', controller.submitMaterial);
  router.post('/materials/:id/publish', controller.publishMaterial);
  router.post('/materials/:id/revise', controller.reviseMaterial);
  router.post('/materials/:id/obsolete', controller.obsoleteMaterial);
  router.post('/materials/:id/transfer', controller.transfer);
  router.get('/materials/:id/where-used', controller.whereUsed);
  router.get('/materials/:id/audit', controller.auditTrail);
  router.get('/materials/:id/impact', controller.impact);

  return router;
}

export { CatalogRepository };
