import { trackTransfer } from '../download-audit';
import type { Request, Response } from 'express';
import { idParam } from '../../core/http';
import { BomService } from './service';

export class BomController {
  constructor(private service: BomService) {}
  list = (_req: Request, res: Response) => { res.json({ data: this.service.list() }); };
  create = (req: Request, res: Response) => { res.status(201).json({ data: this.service.create(req.body) }); };
  get = (req: Request, res: Response) => { res.json({ data: this.service.get(idParam(req.params.id)) }); };
  update = (req: Request, res: Response) => { res.json({ data: this.service.update(idParam(req.params.id), req.body) }); };
  addLine = (req: Request, res: Response) => { res.status(201).json({ data: this.service.addLine(idParam(req.params.id), req.body) }); };
  updateLine = (req: Request, res: Response) => { res.json({ data: this.service.updateLine(idParam(req.params.id), req.body) }); };
  deleteLine = (req: Request, res: Response) => { this.service.deleteLine(idParam(req.params.id)); res.json({ data: { success: true } }); };
  transition = (req: Request, res: Response) => { res.json({ data: this.service.transition(idParam(req.params.id), req.body) }); };
  compare = (req: Request, res: Response) => { res.json({ data: this.service.compare(idParam(req.params.id), idParam(String(req.query.targetId ?? ''))) }); };
  package = async (req: Request, res: Response) => {
    const result = await this.service.package(idParam(req.params.id));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
    res.setHeader('X-Package-No', result.packageNo);
    trackTransfer(req,res,{kind:'other-export',source:'旧产品清单'});
    res.send(result.buffer);
  };
}
