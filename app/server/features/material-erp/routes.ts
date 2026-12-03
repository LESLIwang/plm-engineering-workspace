import { trackTransfer } from '../download-audit';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import type { AppConfig } from '../../core/config';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import type { AuthedRequest } from '../auth/middleware';
import {
  batchDetail, batchFile, commitBatchReceipt, createBatch, erpRiskReport, exportBatch, exportOrgBatch, listApprovedQueue,
  commitBatchReceiptList, erpAdminStatus, listBatches, listErpLeaves, orgFile, previewBatchReceipt, previewBatchReceiptList, receiptAudit, setBaseSwitches, setItemAsset, setItemCategory, type Actor,
} from './service';
import { MAX_RECEIPT_BYTES } from './receipt';
import { ensureErpReceiptSchema } from './schema';

const createInput = z.object({
  releaseItemIds: z.array(z.coerce.number().int().positive()).min(1).max(100),
  note: z.string().trim().max(500).nullish(),
}).strict();

const categoryInput = z.object({ erpCode: z.string().trim().min(1).max(32) }).strict();
const assetInput = z.object({ isFixedAsset: z.union([z.literal(0), z.literal(1)]) }).strict();
const switchValue = z.enum(['是', '否']);
const baseSwitchInput = z.object({
  versionControl: switchValue.optional(),
  affectInv: switchValue.optional(),
  affectPlan: switchValue.optional(),
}).strict();

/** 清单提交时的逐行确认：multipart 里是 JSON 字符串 */
function parseConfirm(raw: unknown): Array<{ sourceRow: number; itemId: number }> {
  if (raw === undefined || raw === null || raw === '') return [];
  let parsed: unknown;
  try { parsed = JSON.parse(String(raw)); } catch { throw AppError.badRequest('confirm 不是合法 JSON'); }
  if (!Array.isArray(parsed)) throw AppError.badRequest('confirm 必须是数组');
  return parsed.slice(0, 500).map((row) => {
    const sourceRow = Number((row as { sourceRow?: unknown })?.sourceRow);
    const itemId = Number((row as { itemId?: unknown })?.itemId);
    if (!Number.isInteger(sourceRow) || sourceRow <= 0 || !Number.isInteger(itemId) || itemId <= 0) {
      throw AppError.badRequest('confirm 每项必须是 { sourceRow, itemId }，且都是正整数');
    }
    return { sourceRow, itemId };
  });
}

function actorOf(req: unknown): Actor & { permissions: string[] } {
  const user = (req as AuthedRequest).user;
  if (!user) throw AppError.unauthorized();
  return { userId: user.id, username: user.username, isAdmin: Boolean(user.isAdmin), permissions: user.permissions ?? [] };
}

function requirePermission(actor: Actor & { permissions: string[] }, code: string, label: string): void {
  if (actor.isAdmin) return;
  if (!actor.permissions.includes(code)) throw AppError.forbidden(`需要权限：${label}（${code}）`);
}

function idOf(raw: unknown, label: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw AppError.badRequest(`${label} 不合法`);
  return value;
}

 
export function materialErpRoutes(db: Db, config: AppConfig) {
  // 启动即迁移：新列（含 base_*、conflicts/needs_confirm）不等到第一次调接口才补
  ensureErpReceiptSchema(db);
  const router = Router();
  const storage = { uploadDir: config.uploadDir };
  const receiptUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_RECEIPT_BYTES, files: 1 } });

  router.get('/erp/queue', (req, res) => {
    const actor = actorOf(req);
    requirePermission(actor, 'erp.view', '查看 ERP 待办');
    res.json({ data: { items: listApprovedQueue(db), materialAdmin: erpAdminStatus(db) } });
  });

  router.get('/erp/categories', (req, res) => {
    const actor = actorOf(req);
    requirePermission(actor, 'erp.view', '查看 ERP 分类');
    res.json({ data: { items: listErpLeaves() } });
  });

  router.get('/erp/batches', (req, res) => {
    const actor = actorOf(req);
    requirePermission(actor, 'erp.view', '查看 ERP 批次');
    res.json({ data: { batches: listBatches(db) } });
  });

  router.post('/erp/batches', (req, res) => {
    const actor = actorOf(req);
    requirePermission(actor, 'material.export', '导出物料基础表');
    const input = createInput.parse(req.body ?? {});
    res.status(201).json({ data: createBatch(db, actor, input.releaseItemIds, input.note ?? null) });
  });

  router.get('/erp/batches/:id', (req, res) => {
    const actor = actorOf(req);
    requirePermission(actor, 'erp.view', '查看 ERP 批次');
    res.json({ data: batchDetail(db, idOf(req.params.id, '批次 id')) });
  });

  router.patch('/erp/batches/:id/items/:itemId/category', (req, res) => {
    const actor = actorOf(req);
    requirePermission(actor, 'material.export', '确认 ERP 分类');
    const input = categoryInput.parse(req.body ?? {});
    res.json({
      data: setItemCategory(db, actor, idOf(req.params.id, '批次 id'), idOf(req.params.itemId, '条目 id'), input.erpCode),
    });
  });

  router.post('/erp/batches/:id/export', async (req, res, next) => {
    try {
      const actor = actorOf(req);
      requirePermission(actor, 'material.export', '导出物料基础表');
      res.json({ data: await exportBatch(db, actor, idOf(req.params.id, '批次 id'), storage) });
    } catch (error) { next(error); }
  });

  /**
   * 基础表三项开关：只在首次导出前可改。
   * 显式声明「不是组织表开关」：这组只写模板 AC/AD/AE，不碰 L~U 十个能力开关。
   */
  router.patch('/erp/batches/:id/base-switches', (req, res) => {
    const actor = actorOf(req);
    requirePermission(actor, 'material.export', '调整基础表组织配置开关');
    const input = baseSwitchInput.parse(req.body ?? {});
    if (input.versionControl === undefined && input.affectInv === undefined && input.affectPlan === undefined) {
      throw AppError.badRequest('请至少给出一个开关的值（启用版本管理 / 影响库存 / 影响计划）');
    }
    res.json({ data: setBaseSwitches(db, actor, idOf(req.params.id, '批次 id'), input) });
  });

  router.patch('/erp/batches/:id/items/:itemId/asset', (req, res) => {
    const actor = actorOf(req);
    requirePermission(actor, 'material.export', '确认是否固定资产');
    const input = assetInput.parse(req.body ?? {});
    res.json({
      data: setItemAsset(db, actor, idOf(req.params.id, '批次 id'), idOf(req.params.itemId, '条目 id'), input.isFixedAsset),
    });
  });

  router.post('/erp/batches/:id/receipt/preview', receiptUpload.single('file'), async (req, res, next) => {
    try {
      const actor = actorOf(req);
      requirePermission(actor, 'erp.confirm', '回填 ERP 发号结果');
      if (!req.file) throw AppError.badRequest('请选择要导入的回填文件（导出的基础表，填好编码后原样上传）');
      res.json({ data: await previewBatchReceipt(db, idOf(req.params.id, '批次 id'), req.file.buffer, req.file.originalname) });
    } catch (error) { next(error); }
  });

  router.post('/erp/batches/:id/receipt', receiptUpload.single('file'), async (req, res, next) => {
    try {
      const actor = actorOf(req);
      requirePermission(actor, 'erp.confirm', '回填 ERP 发号结果');
      if (!req.file) throw AppError.badRequest('请选择要导入的回填文件');
      res.json({ data: await commitBatchReceipt(db, actor, idOf(req.params.id, '批次 id'), req.file.buffer, req.file.originalname) });
    } catch (error) { next(error); }
  });

  router.post('/erp/batches/:id/receipt-list/preview', receiptUpload.single('file'), async (req, res, next) => {
    try {
      const actor = actorOf(req);
      requirePermission(actor, 'erp.confirm', '回填 ERP 发号结果');
      if (!req.file) throw AppError.badRequest('请选择发号结果清单（xlsx）');
      res.json({ data: await previewBatchReceiptList(db, idOf(req.params.id, '批次 id'), req.file.buffer, req.file.originalname) });
    } catch (error) { next(error); }
  });

  router.post('/erp/batches/:id/receipt-list', receiptUpload.single('file'), async (req, res, next) => {
    try {
      const actor = actorOf(req);
      requirePermission(actor, 'erp.confirm', '回填 ERP 发号结果');
      if (!req.file) throw AppError.badRequest('请选择发号结果清单（xlsx）');
      res.json({
        data: await commitBatchReceiptList(
          db, actor, idOf(req.params.id, '批次 id'), req.file.buffer, req.file.originalname,
          parseConfirm((req.body ?? {}).confirm),
        ),
      });
    } catch (error) { next(error); }
  });

   
  router.get('/erp/receipt-audit', (req, res) => {
    const actor = actorOf(req);
    requirePermission(actor, 'erp.view', '查看回执对账');
    res.json({ data: receiptAudit(db) });
  });

  /**
   * 只读风险清单（step4/fix3）：哪些批次已带错类分类或错号，文件出没出去。
   * 不给"一键修"——修法是另建新批或走例外换号，都要人判断。
   */
  router.get('/erp/risk-report', (req, res) => {
    const actor = actorOf(req);
    requirePermission(actor, 'erp.view', '查看 ERP 风险清单');
    res.json({ data: erpRiskReport(db) });
  });

  router.post('/erp/batches/:id/org/export', async (req, res, next) => {
    try {
      const actor = actorOf(req);
      requirePermission(actor, 'material.export', '生成组织公共信息表');
      res.json({ data: await exportOrgBatch(db, actor, idOf(req.params.id, '批次 id'), storage) });
    } catch (error) { next(error); }
  });

  router.get('/erp/batches/:id/org/download', (req, res, next) => {
    try {
      const actor = actorOf(req);
      requirePermission(actor, 'erp.view', '下载组织公共信息表');
      const file = orgFile(db, idOf(req.params.id, '批次 id'), storage);
      // 文件本身按历史快照原样给；风险用响应头声明，界面据此提示"不得再导入 ERP"
      res.setHeader('X-PLM-ERP-File-Risk', file.risk.level);
      res.setHeader('X-PLM-ERP-File-Risk-Count', String(file.risk.issues));
      res.setHeader('X-PLM-ERP-File-Risk-Note', encodeURIComponent(file.risk.note));
      trackTransfer(req,res,{kind:'erp-batch',source:'ERP 组批 #'+req.params.id,name:file.file});
      res.download(file.fullPath, file.file, (error) => { if (error && !res.headersSent) next(error); });
    } catch (error) { next(error); }
  });

  router.get('/erp/batches/:id/download', (req, res, next) => {
    try {
      const actor = actorOf(req);
      requirePermission(actor, 'erp.view', '下载 ERP 基础表');
      const file = batchFile(db, idOf(req.params.id, '批次 id'), storage);
      res.setHeader('X-PLM-ERP-File-Risk', file.risk.level);
      res.setHeader('X-PLM-ERP-File-Risk-Count', String(file.risk.issues));
      res.setHeader('X-PLM-ERP-File-Risk-Note', encodeURIComponent(file.risk.note));
      trackTransfer(req,res,{kind:'erp-batch',source:'ERP 组批 #'+req.params.id,name:file.file});
      res.download(file.fullPath, file.file, (error) => { if (error && !res.headersSent) next(error); });
    } catch (error) { next(error); }
  });

  return router;
}
