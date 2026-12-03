import type { Request, Response } from 'express';
import { idParam } from '../../core/http';
import { SwitchService } from './service';

export class SwitchController {
  constructor(private service: SwitchService) {}
  list = (_req: Request, res: Response) => { res.json({ data: this.service.list() }); };
  create = (req: Request, res: Response) => { res.status(201).json({ data: this.service.create(req.body) }); };
  transition = (req: Request, res: Response) => { res.json({ data: this.service.transition(idParam(req.params.id), req.body) }); };
}
