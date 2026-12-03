import { trackTransfer } from '../download-audit';
import type { Request, Response } from 'express';
import { idParam } from '../../core/http';
import { actorOf } from '../../core/actor';
import { MaterialBomService } from './service';

/** 从请求里取操作者身份；未登录时返回 undefined，服务层跳过归属校验（内部调用场景） */
function actorRefOf(req: Request) {
  const user = (req as any).user as { id?: number; isAdmin?: boolean } | undefined;
  if (!user?.id) return undefined;
  return { id: user.id, isAdmin: Boolean(user.isAdmin) };
}

export class MaterialBomController {
  constructor(private service: MaterialBomService) {}

  tree = (req: Request, res: Response) => {
    res.json({ data: this.service.tree(idParam(req.params.id)) });
  };

  addLine = (req: Request, res: Response) => {
    res.status(201).json({ data: this.service.addLine(idParam(req.params.id), req.body, actorRefOf(req)) });
  };

  updateLine = (req: Request, res: Response) => {
    res.json({ data: this.service.updateLine(idParam(req.params.id), req.body, actorRefOf(req)) });
  };

  deleteLine = (req: Request, res: Response) => {
    this.service.deleteLine(idParam(req.params.id), actorRefOf(req));
    res.status(204).end();
  };

  compare = (req: Request, res: Response) => {
    const withId = Number(req.query.with);
    if (!Number.isInteger(withId) || withId <= 0) {
      res.status(400).json({ title: '参数错误', status: 400, detail: '请用 ?with=<版本ID> 指定对照目标' });
      return;
    }
    res.json({ data: this.service.compare(idParam(req.params.id), withId) });
  };

  usedIn = (req: Request, res: Response) => {
    res.json({ data: this.service.usedIn(idParam(req.params.id)) });
  };

  package = async (req: Request, res: Response) => {
    const result = await this.service.package(idParam(req.params.id));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    // 文件名含料号，虽然当前都是 ASCII，仍同时给出 filename* 以免将来规则变化后出乱码
    res.setHeader('Content-Disposition',
      `attachment; filename="${result.fileName}"; filename*=UTF-8''${encodeURIComponent(result.fileName)}`);
    res.setHeader('X-Package-Checksum', result.checksum);
    trackTransfer(req,res,{kind:'other-export',source:'旧物料清单'});
    res.send(result.buffer);
  };

  refreshOutdated = (req: Request, res: Response) => {
    res.json({ data: this.service.refreshOutdated(idParam(req.params.id), actorOf(req), actorRefOf(req)) });
  };
}
