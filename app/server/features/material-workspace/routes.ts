import { revisionImpact } from './revision-impact';
import {pipeline} from 'node:stream/promises';
import {checkedStream,fileDigest,purchaseLedgerSchema,deliveryHistory} from './purchase-delivery';
import { trackTransfer } from '../download-audit';
import { readStepShape } from './preview/step-shape';
import { authorizedStepShapeSource } from './file-preview';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import type { AuthedRequest } from '../auth/middleware';
import { ensureMaterialWorkspaceSchema } from './schema';
import {
  MAX_FILE_BYTES, contentRightsOf, copyAreaFile, copyAreaFolder, createAreaFolder, deleteAreaFile, deleteAreaFolder,
  addBomLine, addBomLinesBatch, resolveBomCodes, bomChildCandidates, fileForDownload, listBom, listChildren, listParents, listVersions,
  bomLineContext, bomCheckOf, deleteBomLine, switchBomLineChild, updateBomLine,
  materialBaseOf, moveAreaFile, moveAreaFolder, recordDownload, renameAreaFile, renameAreaFolder,
  transferBatch, uploadAreaFile, derivedPreviewAccessOf,
  type Actor, type Area,
} from './service';
import { exportErpList, previewErpList, previewHierarchy, type ErpListInput } from './erp-list';
import { exportKingdeeBom, previewKingdeeBom } from './kingdee-bom';
import { preparePurchaseBundle, sendPurchaseBundle } from './purchase-bundle';
import {
  buildVersionOf, getPlan, listExports, listPlans, redownloadExport, savePlan,
} from './erp-plan';
import { readerSummary } from './preview/readers';
import { legacyOfficeState } from './preview/legacy-office';
import {
  auditPdfPagePreview,
  authorizedPdfPagesSourceOf,
  previewLimitsInUse,
  previewManifestOf,
  previewOriginalFileOf,
} from './file-preview';
import { PdfPageError } from './preview/pdf-pages';
import {
  PdfPageForbiddenError,
  createPdfPagesPreviewBridge,
  pdfPageResponseHeaders,
} from './preview/pdf-pages-bridge';
import { pdfPagesExecutor } from './preview/pool';
import { assertEntityReadable } from '../workspace/material-visibility';
import {
  readRevisionErpIdentity,
  readRevisionErpIdentityChange,
} from './revision-erp-identity';

const areaSchema = z.enum(['rd', 'purchase']);
const folderInput = z.object({
  area: areaSchema,
  parentId: z.coerce.number().int().positive().nullish(),
  name: z.string().trim().min(1).max(100),
}).strict();

/**
 * 批量复制/剪切（FIX4-1）：一次请求带全部源项，服务端统一校验后单事务执行。
 * 目标目录用 `targetFolderId: null` 表示该资料区根目录。
 */
const transferInput = z.object({
  mode: z.enum(['copy', 'cut']),
  targetFolderId: z.coerce.number().int().positive().nullish(),
  items: z.array(z.object({
    kind: z.enum(['folder', 'file']),
    id: z.coerce.number().int().positive(),
  }).strict()).min(1).max(200),
}).strict();

 
const erpListInput = z.object({
  /** erp=内部导入模板（默认）；hierarchy=层级讲解表；kingdee=金蝶 pdm_mftbom 236 字段模板 */
  format: z.enum(['erp', 'hierarchy', 'kingdee']).optional(),
  decisions: z.record(z.string(), z.enum(['keep', 'expand']))
    .refine((value) => Object.keys(value).length <= 5000, { message: '保留/展开选择过多' })
    .optional(),
  /** 兼容：一条原因填给所有历史项 */
  historyReason: z.string().trim().max(500).optional(),
   
  historyReasons: z.record(z.string(), z.string().trim().max(500))
    .refine((value) => Object.keys(value).length <= 200, { message: '历史确认项过多' })
    .optional(),
   
  planId: z.coerce.number().int().positive().optional(),
}).strict() as z.ZodType<ErpListInput>;

 
const erpPlanInput = z.object({
  decisions: z.record(z.string(), z.enum(['keep', 'expand']))
    .refine((value) => Object.keys(value).length <= 5000, { message: '保留/展开选择过多' })
    .optional(),
  historyReasons: z.record(z.string(), z.string().trim().max(500))
    .refine((value) => Object.keys(value).length <= 200, { message: '历史确认项过多' })
    .optional(),
  historyReason: z.string().trim().max(500).optional(),
  note: z.string().trim().max(500).optional(),
}).strict();

function actorOf(req: Parameters<Parameters<Router['get']>[1]>[0]): Actor {
  const user = (req as AuthedRequest).user;
  if (!user) throw AppError.unauthorized();
  return { userId: user.id, username: user.username };
}

function idOf(raw: unknown, label: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw AppError.badRequest(`${label} 不合法`);
  return value;
}

function pdfPageHttpError(error: unknown): AppError | null {
  if (error instanceof AppError) return error;
  if (error instanceof PdfPageError) {
    return new AppError(error.status, 'PDF 页预览不可用', error.message, undefined, error.code);
  }
  if (error instanceof PdfPageForbiddenError) {
    return AppError.forbidden(error.message);
  }
  return null;
}

 
export function materialWorkspaceRoutes(db: Db, config: { uploadDir: string; legacyUploadDir?: string | null }) {
  ensureMaterialWorkspaceSchema(db);
  purchaseLedgerSchema(db);
  const router = Router();
   
  fs.mkdirSync(config.uploadDir, { recursive: true });
  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, done) => done(null, config.uploadDir),
      filename: (req, _file, done) => {
        const stored = `${randomUUID()}.part`;
        // 断线时 multer 可能还没给 req.file 赋值；把临时路径先挂在请求上，便于路由清理。
        (req as typeof req & { __uploadTempPath?: string }).__uploadTempPath = path.join(config.uploadDir, stored);
        done(null, stored);
      },
    }),
    limits: { fileSize: MAX_FILE_BYTES, files: 1 },
  });
  /** 按路由纠正超限提示：版本资料是 300MB，不能沿用通用归档的 10MB 文案。 */
  const uploadVersionFile = (req: Request, res: Response, next: NextFunction) => {
    upload.single('file')(req, res, (error?: unknown) => {
      if (!error) return next();
      if ((error as { code?: string }).code === 'LIMIT_FILE_SIZE') {
        return next(AppError.badRequest('单个文件不得超过 300MB'));
      }
      return next(error);
    });
  };

  router.get('/md/v2/materials/:id/versions', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    res.json({ data: listVersions(db, actorOf(req), materialId) });
  });

  /**
   * 具体版本的实时 ERP 身份（只读）。
   *
   * 权限与物料详情一致：只看基础属性和版本身份，不授予回填/换绑/发布权。
   * 读取只认 md_erp_identity + md_erp_binding 的 current 绑定，不由前端按码前缀猜用途。
   */
  router.get('/md/v2/materials/:id/versions/:revisionId/erp-identity', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    assertEntityReadable(db, actor, 'material', materialId);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ data: readRevisionErpIdentity(db, materialId, revisionId) });
  });

  /**
   * 当前卡片专用的轻量变更标记。与完整读取共用精确版本和对象读权限；
   * 客户端只在可见时按受控间隔轮询，不在服务端为所有物料广播或逐行轮询。
   */
  router.get('/md/v2/materials/:id/versions/:revisionId/erp-identity/change', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    assertEntityReadable(db, actor, 'material', materialId);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ data: readRevisionErpIdentityChange(db, materialId, revisionId) });
  });

  router.get('/md/v2/materials/:id/versions/:revisionId/children', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const rawArea = req.query.area;
    const area: Area | null = rawArea === undefined || rawArea === '' ? null : areaSchema.parse(String(rawArea));
    const rawFolder = req.query.folderId;
    const folderId = rawFolder === undefined || rawFolder === '' ? null : idOf(rawFolder, '目录 id');
    res.json({ data: listChildren(db, actorOf(req), materialId, revisionId, area, folderId) });
  });

  router.post('/md/v2/materials/:id/versions/:revisionId/folders', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const input = folderInput.parse(req.body ?? {});
    const created = createAreaFolder(db, actorOf(req), materialId, revisionId, {
      area: input.area, parentId: input.parentId ?? null, name: input.name,
    });
    res.status(201).json({ data: created });
  });

  router.post('/md/v2/materials/:id/versions/:revisionId/files', uploadVersionFile, async (req, res, next) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const area = areaSchema.parse(String(req.body?.area ?? ''));
    const rawFolder = req.body?.folderId;
    const folderId = rawFolder === undefined || rawFolder === '' || rawFolder === 'null' ? null : idOf(rawFolder, '目录 id');
    const tempPath = (req as Request & { __uploadTempPath?: string }).__uploadTempPath;
    let aborted = false;
    const cleanup = () => {
      if (!tempPath) return;
      try { fs.rmSync(tempPath, { force: true }); } catch { /* 清理失败不掩盖原始错误 */ }
    };
    /**
     * 断线清理：multer 在文件未收完时不会给 req.file 赋值，因此用 filename 阶段记下的
     * `__uploadTempPath` 兜底。只有响应未正常结束时才删，避免误删已归档文件
     * （归档是 rename，临时路径已不存在，正常结束时 cleanup 也是 no-op）。
     */
    req.on('aborted', () => { aborted = true; cleanup(); });
    res.on('close', () => { if (!res.writableEnded) { aborted = true; cleanup(); } });
    try {
      const result = await uploadAreaFile(db, config.uploadDir, actorOf(req), materialId, revisionId,
        { area, folderId }, req.file, { isAborted: () => aborted });
      res.status(201).json({ data: result });
    } catch (error) {
      cleanup();
      next(error);
    }
  });

  /**
   * 轻量预览：派生内容按读取权，原件字节按下载权。
   *
   * 解析器在独立子进程运行；本路由只核当前会话、物料、版本、附件与资料区权限。
   */
  const previewDirs = [config.uploadDir, config.legacyUploadDir];

  const pdfPagesBridgeOf = (req: Request) => {
    const actor = actorOf(req);
    const limits = previewLimitsInUse();
    return {
      actor,
      bridge: createPdfPagesPreviewBridge(
        ({ materialId, revisionId, fileId }) => (
          authorizedPdfPagesSourceOf(
            db, actor, materialId, revisionId, fileId, previewDirs,
          )
        ),
        pdfPagesExecutor(limits),
      ),
    };
  };

  /** CAD 读取器诊断只返回启用状态与原因，不返回主机路径。 */
  router.get('/md/v2/preview/readers', (_req, res) => {
    res.json({
      data: {
        readers: readerSummary(),
        legacyOffice: legacyOfficeState(),
        note: '未配置或无效的格式仍可按下载权取原件；PDF / Word / Excel / PowerPoint 不依赖 CAD 读取器。',
      },
    });
  });

  router.get('/md/v2/materials/:id/versions/:revisionId/files/:fileId/preview/step-shape/:view', async (req,res,next)=>{
    try {
      const materialId=idOf(req.params.id,'物料'),revisionId=idOf(req.params.revisionId,'版本'),fileId=idOf(req.params.fileId,'附件');
      const authorize=()=>authorizedStepShapeSource(db,actorOf(req),materialId,revisionId,fileId,previewDirs);
      const source=authorize();
      res.set({'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
      const result=await readStepShape(source,String(req.params.view));
      if(result){
        const current=authorize();
        if(current.sha!==source.sha||current.path!==source.path)throw AppError.conflict('附件已更新，请重新打开。');
        trackTransfer(req,res,{kind:'preview-derived',materialId,revisionId,fileId});
        res.set('X-PLM-Shape-Coverage',result.coverage).type('image/webp').send(result.image);
      }else res.set('Retry-After','1').status(202).json({data:{state:'pending'}});
    }catch(e){next(e);}
  });

  router.get('/md/v2/materials/:id/versions/:revisionId/files/:fileId/preview', async (req, res, next) => {
    try {
      const materialId = idOf(req.params.id, '物料 id');
      const revisionId = idOf(req.params.revisionId, '版本 id');
      const fileId = idOf(req.params.fileId, '文件 id');
      const { manifest, engine } = await previewManifestOf(
        db, actorOf(req), materialId, revisionId, fileId, previewDirs,
      );
      res.setHeader('Cache-Control', 'no-store');
      if (engine) {
        res.setHeader('X-Preview-Worker-Pid', String(engine.pid ?? ''));
        res.setHeader('X-Preview-Parse-Ms', String(engine.parseMs));
        res.setHeader('X-Preview-Queued-Ms', String(engine.queuedMs));
      }
      if (['docx','xlsx','pptx','dwg','step'].includes(manifest.kind)) trackTransfer(req,res,{kind:'preview-derived',materialId,revisionId,fileId});
      res.json({ data: manifest });
    } catch (error) {
      next(pdfPageHttpError(error) ?? error);
    }
  });

  /**
   * 受限 PDF 的正式逐页派生入口。
   *
   * manifest/page 都先复用 authorizedPdfPagesSourceOf → verifyFile；读取与 preview
   * 即可，不要求下载。页图由预览池独立 worker 渲染，响应只有 PNG，不代理原件。
   */
  router.get('/md/v2/materials/:id/versions/:revisionId/files/:fileId/preview/pdf-pages', async (req, res, next) => {
    try {
      const ids = {
        materialId: idOf(req.params.id, '物料 id'),
        revisionId: idOf(req.params.revisionId, '版本 id'),
        fileId: idOf(req.params.fileId, '文件 id'),
      };
      const { bridge } = pdfPagesBridgeOf(req);
      const data = await bridge.manifest(ids);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Preview-Only', 'true');
      res.json({ data });
    } catch (error) {
      next(pdfPageHttpError(error) ?? error);
    }
  });

  router.get('/md/v2/materials/:id/versions/:revisionId/files/:fileId/preview/pdf-pages/:page', async (req, res, next) => {
    try {
      const ids = {
        materialId: idOf(req.params.id, '物料 id'),
        revisionId: idOf(req.params.revisionId, '版本 id'),
        fileId: idOf(req.params.fileId, '文件 id'),
      };
      const page = idOf(req.params.page, 'PDF 页码');
      const { actor, bridge } = pdfPagesBridgeOf(req);
      const image = await bridge.page(ids, page);
      for (const [name, value] of Object.entries(pdfPageResponseHeaders(image))) {
        res.setHeader(name, value);
      }
      res.setHeader('X-Preview-Only', 'true');
      try {
        auditPdfPagePreview(db, actor, ids);
      } catch (auditError) {
        console.error('[md-workspace] PDF 页图留痕写入失败', {
          materialId: ids.materialId, revisionId: ids.revisionId, fileId: ids.fileId,
        }, auditError);
      }
      trackTransfer(req,res,{kind:'preview-derived',...ids});
      res.send(image.bytes);
    } catch (error) {
      next(pdfPageHttpError(error) ?? error);
    }
  });

  /**
   * PDF/图片原件流：每次重新核读取 + 下载权，禁止客户端用 URL 换权。
   * Office/CAD 内容不经过这里，避免派生解析被误做成通用原件下载通道。
   */
  router.get('/md/v2/materials/:id/versions/:revisionId/files/:fileId/preview/raw', (req, res, next) => {
    try {
      const materialId = idOf(req.params.id, '物料 id');
      const revisionId = idOf(req.params.revisionId, '版本 id');
      const fileId = idOf(req.params.fileId, '文件 id');
      const actor = actorOf(req);
      const file = previewOriginalFileOf(db, actor, materialId, revisionId, fileId, previewDirs);
      let logged = false;
      res.on('finish', () => {
        if (logged || !res.writableFinished) return;
        logged = true;
        try {
          recordDownload(
            db, actor, materialId, revisionId, fileId,
            'GET /md/v2/materials/:id/versions/:revisionId/files/:fileId/preview/raw',
          );
        } catch (auditError) {
          console.error('[md-workspace] 预览原件留痕写入失败', {
            materialId, revisionId, fileId, username: actor.username,
          }, auditError);
        }
      });
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', file.mime);
      res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Length', String(file.size));
      trackTransfer(req,res,{kind:'preview-original',materialId,revisionId,fileId,name:file.name});
      fs.createReadStream(file.fullPath).pipe(res);
    } catch (error) {
      next(error);
    }
  });

  /**
   * 给独立预览模块的派生读取授权。
   *
   * 这个响应只有无路径、无原件字节的只读元信息。采购/SQE 对研发文件可取得它，
   * 但 `originalDownload:false`；下载端点仍独立验会话与资料区，不能用 preview 参数换原件。
   */
  router.get('/md/v2/materials/:id/versions/:revisionId/files/:fileId/preview-access', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const fileId = idOf(req.params.fileId, '文件 id');
    const data = derivedPreviewAccessOf(db, actorOf(req), materialId, revisionId, fileId);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Preview-Only', 'true');
    res.json({ data });
  });

  router.get('/md/v2/materials/:id/versions/:revisionId/purchase-deliveries', (req,res,next)=>{
    try {
      const page=z.coerce.number().int().min(1).max(100000).parse(req.query.page||1);
      const data=deliveryHistory(db,actorOf(req),idOf(req.params.id,'物料'),idOf(req.params.revisionId,'版本'),typeof req.query.receipt==='string'?req.query.receipt:undefined,page);
      res.set('Cache-Control','private, no-store').json({data});
    }catch(error){next(error);}
  });

  router.get('/md/v2/materials/:id/versions/:revisionId/purchase-bundle', async (req, res, next) => {
    try {
      const actor = actorOf(req);
      const dirs = [config.uploadDir, ...(config.legacyUploadDir ? [config.legacyUploadDir] : [])];
      const bundle = await preparePurchaseBundle(db, actor, idOf(req.params.id,'物料 id'), idOf(req.params.revisionId,'版本 id'), dirs);
      res.set('Cache-Control','private, no-store');
      if (req.query.summary === '1') {
        res.json({data:{name:bundle.name, fileCount:bundle.files.length, issueCount:bundle.issues.length,issues:bundle.issues}});
        return;
      }
      if(bundle.issues.length) throw AppError.conflict('采购资料待核对：'+bundle.issues.slice(0,8).join('；'));
      res.attachment(bundle.name).type('application/zip');
      if (req.method === 'HEAD') { res.end(); return; }
      trackTransfer(req,res,{kind:'purchase-zip',source:'BOM 采购资料',name:bundle.name,materialId:Number(req.params.id),revisionId:Number(req.params.revisionId),members:bundle.files});
      await sendPurchaseBundle(db, actor, bundle, res);
    } catch (error) { next(error); }
  });

  router.get('/md/v2/materials/:id/versions/:revisionId/files/:fileId/download', async (req, res, next) => {
    try {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const fileId = idOf(req.params.fileId, '文件 id');
    materialBaseOf(db, materialId); // 物料不存在/已删除 → 404，先于任何文件读
    const file = fileForDownload(db, materialId, revisionId, fileId);
    const revision = db.prepare('SELECT id, status, created_by FROM md_material_revision WHERE id = ?').get(revisionId) as { id: number; status: string; created_by: string } | undefined;
    if (!revision) throw AppError.notFound('版本不存在');
    const rights = contentRightsOf(db, actorOf(req), materialId, revision);
    const areaRight = rights.areas[file.area];
    if (!areaRight.read || !areaRight.download) {
      // 拒绝理由来自同一个服务端判定，界面直接显示，不自己猜
      throw AppError.forbidden(areaRight.reason ?? '没有下载该文件的权限');
    }
    // 旧上传路径兼容：早期版本把上传落在共享目录，换到数据目录后仍要能读到，
    // 否则"升级即丢文件"。只读回退，不做复制/移动。
    if (!file.storedName || path.basename(file.storedName)!==file.storedName || /[\\/:]/.test(file.storedName) || file.storedName==='..' || file.storedName==='.') throw AppError.notFound('原件位置异常');
    const candidates = [path.join(config.uploadDir, file.storedName)];
    if (config.legacyUploadDir) candidates.push(path.join(config.legacyUploadDir, file.storedName));
    const fullPath = candidates.find((candidate) => fs.existsSync(candidate));
    if (!fullPath) throw AppError.notFound('文件内容已丢失，请联系管理员核对');

     
    const actor = actorOf(req);
    if(file.area==='purchase') {
      const digest=file.sha256.toLowerCase();
      const stat=await fs.promises.lstat(fullPath);
      if (!stat.isFile() || !stat.size || stat.size!==file.size || !/^[a-f0-9]{64}$/.test(digest) || await fileDigest(fullPath)!==digest)
        throw AppError.conflict('采购原件完整性未通过，请核对上传记录和备份');
      res.attachment(file.name);
      if(req.method==='HEAD'){res.end();return;}
      trackTransfer(req,res,{kind:'file',materialId,revisionId,fileId,name:file.name});
      await pipeline(checkedStream(fullPath,digest),res);
      recordDownload(db, actor, materialId, revisionId, fileId, 'GET /md/v2/materials/:id/versions/:revisionId/files/:fileId/download');
      return;
    }
    trackTransfer(req,res,{kind:'file',materialId,revisionId,fileId,name:file.name});
    res.download(fullPath, file.name, (error) => {
      if (error) {
        if (!res.headersSent) next(error);
        return;
      }
      try {
        recordDownload(db, actor, materialId, revisionId, fileId, 'GET /md/v2/materials/:id/versions/:revisionId/files/:fileId/download');
      } catch (auditError) {
        // 响应已发出，留痕失败不回滚下载；写入服务日志供事后追查，不静默吞掉
        console.error('[md-workspace] 下载留痕写入失败', { materialId, revisionId, fileId, username: actor.username }, auditError);
      }
    });
    }catch(error){next(error);}
  });

  /**
   * BOM / 关联上级：关系模型尚未与 v2 版本接通。
   *
   * 明确返回 `available:false` 与缺口原因，让界面显示空态和说明，
   * 而不是用"看起来像 BOM"的示例数据冒充正式关系。
   */
  router.get('/md/v2/materials/:id/versions/:revisionId/bom', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const user = (req as AuthedRequest).user;
    if (!user) throw AppError.unauthorized();
     
    const result = listBom(db, { userId: user.id }, materialId, revisionId);
    res.json({ data: { revisionId, ...result, gap: result.available ? undefined : '该版本还没有 BOM 行' } });
  });

  /**
   * 发布前六项检查（只读）：草稿逐行返回规则、原因与路径；已发布版本不适用。
   * 页面 BOM 区与发布弹窗都用这一份结果；提交时服务端再跑同一函数。
   */
  router.get('/md/v2/materials/:id/versions/:revisionId/bom-check', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const user = (req as AuthedRequest).user;
    if (!user) throw AppError.unauthorized();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ data: bomCheckOf(db, { userId: user.id }, materialId, revisionId) });
  });

  router.get('/md/v2/materials/:id/versions/:revisionId/impact', (req, res) => {
    const actor = actorOf(req);
    const data = revisionImpact(db, actor, idOf(req.params.id, '物料 id'), idOf(req.params.revisionId, '版本 id'));
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ data });
  });

  router.get('/md/v2/materials/:id/versions/:revisionId/parents', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const user = (req as AuthedRequest).user;
    if (!user) throw AppError.unauthorized();
    // 上级关系逐行按“父物料的结构读权限”过滤
    const result = listParents(db, { userId: user.id }, materialId, revisionId);
    res.json({ data: { revisionId, ...result, gap: result.available ? undefined : '没有以上级身份引用本版本且你有权读取的 BOM 行' } });
  });

   
  router.get('/md/v2/materials/:id/versions/:revisionId/bom-candidates', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const user = (req as AuthedRequest).user;
    if (!user) throw AppError.unauthorized();
    // 可见性按会话主体判（与列表/搜索同源），不接受请求里的身份
    const result = bomChildCandidates(db, { userId: user.id }, materialId, revisionId, String(req.query.keyword ?? ''));
    res.setHeader('Cache-Control', 'no-store');
    res.json({ data: { revisionId, ...result } });
  });

  router.post('/md/v2/materials/:id/versions/:revisionId/bom-lines', (req, res, next) => {
    try {
      const actor = actorOf(req);
      const materialId = idOf(req.params.id, '物料 id');
      const revisionId = idOf(req.params.revisionId, '版本 id');
      const result = addBomLine(db, actor, materialId, revisionId, req.body ?? {});
      res.status(201).json({ data: result });
    } catch (error) {
      next(error);
    }
  });

  /**
   * 草稿行整改（D5/D6）：读一行上下文、改数量/位号、换版/换料、删除。
   *
   * 只对**草稿 + 当前维护人**开放（服务层 `assertDraftOwner`）；旧父版本的行只读。
   * 不自动替换：换版/换料必须由操作者显式提交目标版本。
   */
  router.get('/md/v2/materials/:id/versions/:revisionId/bom-lines/:lineId/options', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const lineId = idOf(req.params.lineId, 'BOM 行 id');
    const user = (req as AuthedRequest).user;
    if (!user) throw AppError.unauthorized();
    const data = bomLineContext(db, { userId: user.id }, materialId, revisionId, lineId);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ data });
  });

  router.patch('/md/v2/materials/:id/versions/:revisionId/bom-lines/:lineId', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const lineId = idOf(req.params.lineId, 'BOM 行 id');
    const body = (req.body ?? {}) as { qty?: unknown; position?: unknown; unit?: unknown };
    const data = updateBomLine(db, actor, materialId, revisionId, lineId, {
      qty: body.qty, position: body.position, unit: body.unit,
    });
    res.json({ data });
  });

  router.delete('/md/v2/materials/:id/versions/:revisionId/bom-lines/:lineId', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const lineId = idOf(req.params.lineId, 'BOM 行 id');
    res.json({ data: deleteBomLine(db, actor, materialId, revisionId, lineId) });
  });

  router.post('/md/v2/materials/:id/versions/:revisionId/bom-lines/:lineId/switch', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const lineId = idOf(req.params.lineId, 'BOM 行 id');
    const body = (req.body ?? {}) as { childRevisionId?: unknown; reason?: unknown };
    const data = switchBomLineChild(db, actor, materialId, revisionId, lineId, {
      childRevisionId: body.childRevisionId, reason: body.reason,
    });
    res.json({ data });
  });

     router.post('/md/v2/materials/:id/versions/:revisionId/bom-lines/resolve', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const codes = (req.body ?? {}).codes;
    const result = resolveBomCodes(db, { userId: actor.userId }, materialId, revisionId, codes);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ data: { revisionId, ...result } });
  });

   
  router.post('/md/v2/materials/:id/versions/:revisionId/bom-lines/batch', (req, res, next) => {
    try {
      const actor = actorOf(req);
      const materialId = idOf(req.params.id, '物料 id');
      const revisionId = idOf(req.params.revisionId, '版本 id');
      const result = addBomLinesBatch(db, actor, materialId, revisionId, req.body ?? {});
      res.status(result.ok ? 201 : 200).json({ data: result });
    } catch (error) {
      next(error);
    }
  });

   
  router.post('/md/v2/materials/:id/versions/:revisionId/erp-list/preview', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const input = erpListInput.parse(req.body ?? {});
    res.setHeader('Cache-Control', 'no-store');
    const format = input.format ?? 'erp';
    res.json({
      data: format === 'hierarchy'
        ? previewHierarchy(db, actor, materialId, revisionId)
        : format === 'kingdee'
          ? previewKingdeeBom(db, actor, materialId, revisionId)
          : previewErpList(db, actor, materialId, revisionId, input),
    });
  });

   
  router.post('/md/v2/materials/:id/versions/:revisionId/erp-list/export', async (req, res, next) => {
    try {
      const actor = actorOf(req);
      const materialId = idOf(req.params.id, '物料 id');
      const revisionId = idOf(req.params.revisionId, '版本 id');
      const input = erpListInput.parse(req.body ?? {});
      if ((input.format ?? 'erp') === 'kingdee') {
        const kd = await exportKingdeeBom(db, actor, materialId, revisionId, {
          dir: path.join(config.uploadDir, 'erp-exports'),
          buildVersion: buildVersionOf(),
        });
        if (kd.view.blockers.length > 0) {
          res.status(409).json({
            error: {
              code: 'KINGDEE_NOT_READY',
              message: `金蝶模板还差 ${kd.view.blockers.length} 项，未生成文件`,
              detail: kd.view.blockers,
            },
            data: kd.view,
          });
          return;
        }
        res.setHeader('X-Export-Id', String(kd.exportId));
        res.setHeader('X-Export-Sha256', kd.fileSha256);
        res.setHeader('X-Export-Template', 'pdm_mftbom-236');
        // 待补填不算阻断：文件照出，把「还差哪几列」放进响应头，前端与交接说明都要显示
        res.setHeader('X-Export-Fill-In', kd.view.fillIns.map((g) => g.column).join(','));
        res.setHeader('X-Export-Fill-In-Count', String(kd.view.fillIns.length));
        res.setHeader('X-Export-High-Risk', kd.view.highRisk.map((g) => g.column).join(','));
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition',
          `attachment; filename="pdm-mftbom-${materialId}-${revisionId}.xlsx"; filename*=UTF-8''${encodeURIComponent(kd.fileName)}`);
        trackTransfer(req,res,{kind:'bom-kingdee',source:'BOM',materialId,revisionId,exportId:kd.exportId,name:kd.fileName});
        res.send(kd.buffer);
        return;
      }
      const result = await exportErpList(db, actor, materialId, revisionId, input, {
        dir: path.join(config.uploadDir, 'erp-exports'),
        buildVersion: buildVersionOf(),
      });
      // 便于调用方/证据链定位原文件；重下走 exports/:id/download，不依赖这个头
      res.setHeader('X-Export-Id', String(result.exportId));
      res.setHeader('X-Export-Sha256', result.fileSha256);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition',
        `attachment; filename="erp-list-${materialId}-${revisionId}.xlsx"; filename*=UTF-8''${encodeURIComponent(result.fileName)}`);
      trackTransfer(req,res,{kind:input.format==='hierarchy'?'bom-hierarchy':'bom-erp',source:'BOM',materialId,revisionId,exportId:result.exportId,name:result.fileName});
      res.send(result.buffer);
    } catch (error) {
      next(error);
    }
  });

   

  router.get('/md/v2/materials/:id/versions/:revisionId/erp-list/plans', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const limit = Number(req.query.limit ?? 20);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ data: { revisionId, items: listPlans(db, actor, materialId, revisionId, Number.isFinite(limit) ? limit : 20) } });
  });

  router.get('/md/v2/materials/:id/versions/:revisionId/erp-list/plans/:planId', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const planId = idOf(req.params.planId, '方案 id');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ data: getPlan(db, actor, materialId, revisionId, planId) });
  });

  /** 保存/重新核定：旧 active 方案置 superseded，新方案接管；旧导出记录不动 */
  router.post('/md/v2/materials/:id/versions/:revisionId/erp-list/plans', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const input = erpPlanInput.parse(req.body ?? {});
    const result = savePlan(db, actor, materialId, revisionId, input);
    res.status(result.created ? 201 : 200).json({ data: result });
  });

  router.get('/md/v2/materials/:id/versions/:revisionId/erp-list/exports', (req, res) => {
    const actor = actorOf(req);
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const limit = Number(req.query.limit ?? 20);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ data: { revisionId, items: listExports(db, actor, materialId, revisionId, Number.isFinite(limit) ? limit : 20) } });
  });

  /**
   * 原文件重下：不重新计算、不要求重新审批；仍要 `bom.export` 与父物料对象读，
   * 返回存档字节并核对 sha256（不一致拒绝返回）。
   */
  router.get('/md/v2/materials/:id/versions/:revisionId/erp-list/exports/:exportId/download', (req, res, next) => {
    try {
      const actor = actorOf(req);
      const materialId = idOf(req.params.id, '物料 id');
      const revisionId = idOf(req.params.revisionId, '版本 id');
      const exportId = idOf(req.params.exportId, '导出记录 id');
      const result = redownloadExport(db, actor, materialId, revisionId, exportId,
        path.join(config.uploadDir, 'erp-exports'));
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition',
        `attachment; filename="erp-list-${exportId}.xlsx"; filename*=UTF-8''${encodeURIComponent(result.fileName)}`);
      const template=result.record.template;
      const kind=template==='hierarchy-v1'?'bom-hierarchy':template==='pdm_mftbom-236'?'bom-kingdee':'bom-erp';
      trackTransfer(req,res,{kind,source:'BOM',materialId,revisionId,exportId,name:result.fileName,replay:true});
      res.send(result.buffer);
    } catch (error) {
      next(error);
    }
  });

  // ---- 草稿资料整理：只作用于普通子目录/文件；固定区域与冻结版本受保护 ----
  /**
   * 批量复制 / 剪切（FIX4-1）。
   *
   * 单条与批量走同一条服务端实现：源项、目标、权限、状态、重名、目录环、整批限额
   * 全部在事务之前校验，事务内一次写完；失败时源位置不动、目标不落半成品。
   */
  router.post('/md/v2/materials/:id/versions/:revisionId/transfer', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const input = transferInput.parse(req.body ?? {});
    res.json({ data: transferBatch(db, actorOf(req), materialId, revisionId, {
      mode: input.mode,
      targetFolderId: input.targetFolderId ?? null,
      items: input.items,
    }) });
  });

  router.post('/md/v2/materials/:id/versions/:revisionId/folders/:folderId/rename', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const folderId = idOf(req.params.folderId, '目录 id');
    const name = String((req.body as { name?: string } | undefined)?.name ?? '');
    res.json({ data: renameAreaFolder(db, actorOf(req), materialId, revisionId, folderId, name) });
  });

  router.post('/md/v2/materials/:id/versions/:revisionId/folders/:folderId/move', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const folderId = idOf(req.params.folderId, '目录 id');
    const raw = (req.body as { parentId?: unknown } | undefined)?.parentId;
    const parentId = raw === null || raw === undefined || raw === '' ? null : idOf(raw, '父目录 id');
    res.json({ data: moveAreaFolder(db, actorOf(req), materialId, revisionId, folderId, parentId) });
  });

  router.delete('/md/v2/materials/:id/versions/:revisionId/folders/:folderId', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const folderId = idOf(req.params.folderId, '目录 id');
    res.json({ data: deleteAreaFolder(db, actorOf(req), materialId, revisionId, folderId) });
  });

  router.post('/md/v2/materials/:id/versions/:revisionId/files/:fileId/move', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const fileId = idOf(req.params.fileId, '文件 id');
    const raw = (req.body as { folderId?: unknown } | undefined)?.folderId;
    const folderId = raw === null || raw === undefined || raw === '' ? null : idOf(raw, '目录 id');
    res.json({ data: moveAreaFile(db, actorOf(req), materialId, revisionId, fileId, folderId) });
  });

  router.post('/md/v2/materials/:id/versions/:revisionId/folders/:folderId/copy', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const folderId = idOf(req.params.folderId, '目录 id');
    const raw = (req.body as { parentId?: unknown } | undefined)?.parentId;
    const parentId = raw === null || raw === undefined || raw === '' ? null : idOf(raw, '父目录 id');
    res.json({ data: copyAreaFolder(db, actorOf(req), materialId, revisionId, folderId, parentId) });
  });

  router.post('/md/v2/materials/:id/versions/:revisionId/files/:fileId/rename', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const fileId = idOf(req.params.fileId, '文件 id');
    const name = String((req.body as { name?: string } | undefined)?.name ?? '');
    res.json({ data: renameAreaFile(db, actorOf(req), materialId, revisionId, fileId, name) });
  });

  router.post('/md/v2/materials/:id/versions/:revisionId/files/:fileId/copy', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const fileId = idOf(req.params.fileId, '文件 id');
    const raw = (req.body as { folderId?: unknown } | undefined)?.folderId;
    const folderId = raw === null || raw === undefined || raw === '' ? null : idOf(raw, '目录 id');
    res.json({ data: copyAreaFile(db, config.uploadDir, actorOf(req), materialId, revisionId, fileId, folderId) });
  });

  router.delete('/md/v2/materials/:id/versions/:revisionId/files/:fileId', (req, res) => {
    const materialId = idOf(req.params.id, '物料 id');
    const revisionId = idOf(req.params.revisionId, '版本 id');
    const fileId = idOf(req.params.fileId, '文件 id');
    res.json({ data: deleteAreaFile(db, config.uploadDir, actorOf(req), materialId, revisionId, fileId) });
  });

  return router;
}
