import { trackTransfer } from '../download-audit';
import type { Request, Response } from 'express';
import { ReportingService } from './service';
export class ReportingController {
  constructor(private service: ReportingService) {}
  dashboard = (_req: Request, res: Response) => { res.json({ data: this.service.dashboard() }); };
  friday = (_req: Request, res: Response) => { res.json({ data: this.service.fridayChecks() }); };
  backup = async (_req: Request, res: Response) => {
    const buffer = await this.service.backup(); const date = new Date().toISOString().slice(0,10);
    res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition',`attachment; filename="PLM-backup-${date}.xlsx"`); trackTransfer(_req,res,{kind:'other-export',source:'数据备份'});
    res.send(buffer);
  };
}
