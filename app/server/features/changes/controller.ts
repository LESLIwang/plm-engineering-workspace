import type { Request, Response } from 'express';
import { idParam } from '../../core/http';
import { ChangeService } from './service';
export class ChangeController {
  constructor(private service: ChangeService) {}
  listEcns = (_req: Request, res: Response) => { res.json({ data: this.service.listEcns() }); };
  createEcn = (req: Request, res: Response) => { res.status(201).json({ data: this.service.createEcn(req.body) }); };
  transitionEcn = (req: Request, res: Response) => { res.json({ data: this.service.transitionEcn(idParam(req.params.id), req.body) }); };
  listDeviations = (_req: Request, res: Response) => { res.json({ data: this.service.listDeviations() }); };
  createDeviation = (req: Request, res: Response) => { res.status(201).json({ data: this.service.createDeviation(req.body) }); };
  disposition = (req: Request, res: Response) => { res.json({ data: this.service.disposition(idParam(req.params.id), req.body) }); };
}
