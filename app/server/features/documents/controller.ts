import { trackTransfer } from '../download-audit';
import type { NextFunction, Request, Response } from 'express';
import { idParam } from '../../core/http';
import { AppError } from '../../core/errors';
import { DocumentService, type Viewer } from './service';
import type { LibraryScope } from './repository';

/** 从查询参数取范围，缺省为资料库（公共区） */
function scopeOf(req: Request): LibraryScope {
  return req.query.scope === 'home' ? 'home' : 'library';
}

function viewerOf(req: Request): Viewer {
  const user = (req as any).user as { id?: number; isAdmin?: boolean } | undefined;
  if (!user?.id) throw AppError.unauthorized();
  return { id: user.id, isAdmin: Boolean(user.isAdmin) };
}

export class DocumentController {
  constructor(private service: DocumentService) {}
  list = (req: Request, res: Response) => { res.json({ data: this.service.list(scopeOf(req), viewerOf(req)) }); };
  create = (req: Request, res: Response) => {
    res.status(201).json({ data: this.service.create(req.body, req.file, scopeOf(req), viewerOf(req)) });
  };
  updateMetadata = (req: Request, res: Response) => {
    res.json({ data: this.service.updateMetadata(idParam(req.params.id), req.body, scopeOf(req), viewerOf(req)) });
  };
  history = (req: Request, res: Response) => {
    res.json({ data: this.service.history(idParam(req.params.id), scopeOf(req), viewerOf(req)) });
  };
  createNextVersion = (req: Request, res: Response) => {
    res.status(201).json({ data: this.service.createNextVersion(idParam(req.params.id), req.body, req.file, scopeOf(req), viewerOf(req)) });
  };
  listFolders = (req: Request, res: Response) => { res.json({ data: this.service.listFolders(scopeOf(req), viewerOf(req)) }); };
  createFolder = (req: Request, res: Response) => {
    res.status(201).json({ data: this.service.createFolder(req.body, scopeOf(req), viewerOf(req)) });
  };
  updateFolder = (req: Request, res: Response) => {
     
    res.json({ data: this.service.updateFolder(idParam(req.params.id), req.body, viewerOf(req)) });
  };
  deleteFolder = (req: Request, res: Response) => {
    this.service.deleteFolder(idParam(req.params.id), viewerOf(req));
    res.status(204).end();
  };
  moveDocument = (req: Request, res: Response) => {
    res.json({ data: this.service.moveDocument(idParam(req.params.id), req.body, scopeOf(req), viewerOf(req)) });
  };
  transition = (req: Request, res: Response) => { res.json({ data: this.service.transition(idParam(req.params.id), req.body, viewerOf(req)) }); };
  download = (req: Request, res: Response, next: NextFunction) => {
    const file = this.service.download(idParam(req.params.id), viewerOf(req));
    trackTransfer(req,res,{kind:'file',documentId:idParam(req.params.id),name:file.fileName});
    res.download(file.fullPath, file.fileName, (error) => { if (error && !res.headersSent) next(error); });
  };
}
