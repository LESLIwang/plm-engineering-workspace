import { trackTransfer } from '../download-audit';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { statSync } from 'node:fs';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { asyncHandler, idParam } from '../../core/http';
import type { AuthedRequest } from '../auth/middleware';
import { audit } from '../material-md/audit';
import { previewAuthorizedFile, previewLimitsInUse } from '../material-workspace/file-preview';
import { extOf, IMAGE_EXT, isInlineOriginal } from '../material-workspace/preview/formats';
import { PdfPageError } from '../material-workspace/preview/pdf-pages';
import { pdfPageResponseHeaders } from '../material-workspace/preview/pdf-pages-bridge';
import { pdfPagesExecutor, PreviewBusyError } from '../material-workspace/preview/pool';
import type { DocumentService } from './service';

 
export function documentPreviewRoutes(db: Db, service: DocumentService) {
  const router = Router();
  const pages = pdfPagesExecutor(previewLimitsInUse());
  function authorized(req: AuthedRequest) {
    if (!req.user) throw AppError.unauthorized();
    const id = idParam(req.params.id);
    const file = service.readableFile(id, req.user);
    const actor = {userId: req.user.id, username: req.user.username};
    const ext = extOf(file.fileName);
    return {file, ext, id, actor, download: file.canDownload};
  }
  function log(id: number, actor: string, delivery: string) {
    audit(db, {entity_type:'document', entity_id:id, action:'file_preview', operator:actor,
      entry_point:'workspace.document.preview', after_value:{delivery}});
  }
  function pdfInfo(filePath: string, id: number) {
    return pages.info(filePath).then(info => {
      const infoUrl = `/api/documents/${id}/preview/pdf-pages`;
      return {...info, infoUrl, pageUrlTemplate:infoUrl+'/{page}', originalDelivered:false as const};
    });
  }
  router.get('/documents/:id/preview', asyncHandler(async (req, res) => {
    const {id, actor, file, ext, download} = authorized(req);
    const {manifest} = await previewAuthorizedFile({
      source:{materialId:null, revisionId:null, revisionLabel:file.version, revisionStatus:file.status,
        fileId:id, name:file.fileName, ext, size:file.size, area:'document'},
      fullPath:file.fullPath, size:statSync(file.fullPath).size, download,
      streamUrl:`/api/documents/${id}/preview/raw`, pdfInfo:() => pdfInfo(file.fullPath,id),
      record:delivery => log(id,actor.username,delivery),
    });
    if (['docx','xlsx','pptx','dwg','step'].includes(manifest.kind)) trackTransfer(req,res,{kind:'preview-derived',documentId:id});
    res.set('Cache-Control','private, no-store').json({data:manifest});
  }));
  router.get('/documents/:id/preview/pdf-pages', asyncHandler(async (req,res) => {
    const {id, ext, file} = authorized(req);
    if (ext !== 'pdf') throw AppError.badRequest('逐页预览仅用于 PDF');
    res.set('Cache-Control','private, no-store').json({data:await pdfInfo(file.fullPath,id)});
  }));
  router.get('/documents/:id/preview/pdf-pages/:page', asyncHandler(async (req,res) => {
    const {id, actor, file, ext} = authorized(req);
    if (ext !== 'pdf') throw AppError.badRequest('逐页预览仅用于 PDF');
    const image = await pages.page(file.fullPath,idParam(req.params.page));
    trackTransfer(req,res,{kind:'preview-derived',documentId:id});
    log(id,actor.username,'derived');
    res.set(pdfPageResponseHeaders(image)).set('X-Preview-Only','true').send(image.bytes);
  }));
  router.get('/documents/:id/preview/raw', (req,res,next) => {
    const {id, actor, file, ext, download} = authorized(req);
    if (!isInlineOriginal(ext) || !download) throw AppError.forbidden('无权从此预览读取原件');
    res.set({'Cache-Control':'private, no-store', 'Content-Type':ext === 'pdf' ? 'application/pdf' : IMAGE_EXT[ext],
      'Content-Disposition':'inline', 'X-Content-Type-Options':'nosniff'});
    trackTransfer(req,res,{kind:'preview-original',documentId:id});
    res.sendFile(file.fullPath, error => {
      if (error) return next(error);
      log(id,actor.username,'original');
    });
  });
  router.use((err: unknown, _req: Request, _res: Response, next: NextFunction) => {
    if (err instanceof PdfPageError) return next(new AppError(err.status,'PDF 页预览不可用',err.message,undefined,err.code));
    if (err instanceof PreviewBusyError) return next(new AppError(429,'预览繁忙',err.message));
    next(err);
  });
  return router;
}
