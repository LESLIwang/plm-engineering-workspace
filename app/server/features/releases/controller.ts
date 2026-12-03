import type { Request, Response } from 'express';
import { idParam } from '../../core/http';
import { ReleaseService } from './service';
export class ReleaseController {
  constructor(private service: ReleaseService) {}
  list = (_req: Request, res: Response) => { res.json({ data: this.service.list() }); };
  create = (req: Request, res: Response) => { res.status(201).json({ data: this.service.create(req.body) }); };
  send = (req: Request, res: Response) => { res.json({ data: this.service.send(idParam(req.params.id), req.body) }); };
  confirm = (req: Request, res: Response) => { res.json({ data: this.service.confirm(idParam(req.params.id), req.body) }); };
  void = (req: Request, res: Response) => { res.json({ data: this.service.void(idParam(req.params.id)) }); };
}
