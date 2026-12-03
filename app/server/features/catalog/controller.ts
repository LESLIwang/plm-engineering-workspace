import { sendVisibleMaterials } from '../material-list-export';
import { trackTransfer } from '../download-audit';
import type { Request, Response } from 'express';
import { CatalogService } from './service';
import { idParam } from '../../core/http';
import { AppError } from '../../core/errors';
import { actorOf, actorRefOf } from '../../core/actor';

export class CatalogController {
  constructor(private service: CatalogService) {}

  // 产品与批次（BOM 模块仍用）
  listProducts = (_req: Request, res: Response) => { res.json({ data: this.service.listProducts() }); };
  createProduct = (req: Request, res: Response) => { res.status(201).json({ data: this.service.createProduct(req.body) }); };
  createBatch = (req: Request, res: Response) => { res.status(201).json({ data: this.service.createBatch(idParam(req.params.id), req.body) }); };
  listBatches = (_req: Request, res: Response) => { res.json({ data: this.service.listBatches() }); };
  updateBatch = (req: Request, res: Response) => { res.json({ data: this.service.updateBatch(idParam(req.params.id), req.body) }); };

  // 分类与编码规则
  listCategories = (_req: Request, res: Response) => { res.json({ data: this.service.listCategories() }); };
  createCategory = (req: Request, res: Response) => { res.status(201).json({ data: this.service.createCategory(req.body) }); };
  updateCategory = (req: Request, res: Response) => { res.json({ data: this.service.updateCategory(idParam(req.params.id), req.body) }); };

  // 物料
  listMaterials = (req: Request, res: Response) => {
    const page=this.service.list(req.query);
    if(req.query.format==='csv') return sendVisibleMaterials(req,res,page,true);
    res.json({ data: page });
  };
  listOptions = (_req: Request, res: Response) => { res.json({ data: this.service.options() }); };
  findMaterial = (req: Request, res: Response) => { res.json({ data: this.service.find(idParam(req.params.id)) }); };
  createMaterial = (req: Request, res: Response) => {
    res.status(201).json({ data: this.service.create(req.body, actorOf(req), actorRefOf(req)) });
  };
  updateMaterial = (req: Request, res: Response) => {
    res.json({ data: this.service.update(idParam(req.params.id), req.body, actorOf(req), actorRefOf(req)) });
  };
  submitMaterial = (req: Request, res: Response) => {
    res.json({ data: this.service.submit(idParam(req.params.id), actorOf(req), actorRefOf(req)) });
  };
  publishMaterial = (req: Request, res: Response) => {
    res.json({ data: this.service.publish(idParam(req.params.id), actorOf(req), actorRefOf(req)) });
  };
  reviseMaterial = (req: Request, res: Response) => {
    res.json({ data: this.service.revise(idParam(req.params.id), req.body, actorOf(req), actorRefOf(req)) });
  };
  obsoleteMaterial = (req: Request, res: Response) => {
    res.json({ data: this.service.obsolete(idParam(req.params.id), req.body, actorOf(req), actorRefOf(req)) });
  };
  transfer = (req: Request, res: Response) => {
    res.json({ data: this.service.transfer(idParam(req.params.id), req.body, actorOf(req), actorRefOf(req)) });
  };
  userOptions = (_req: Request, res: Response) => { res.json({ data: this.service.userOptions() }); };
  whereUsed = (req: Request, res: Response) => {
    res.json({ data: this.service.whereUsed(idParam(req.params.id), { scope: req.query.scope }) });
  };
  auditTrail = (req: Request, res: Response) => {
    res.json({ data: this.service.auditList(idParam(req.params.id)) });
  };
  impact = (req: Request, res: Response) => {
    res.json({ data: this.service.impact(idParam(req.params.id), String(req.query.action ?? '')) });
  };

  // 成熟度
  upgradeMaturity = (req: Request, res: Response) => {
    res.json({ data: this.service.upgradeMaturity(idParam(req.params.id), req.body, actorOf(req)) });
  };
  maturityHistory = (req: Request, res: Response) => {
    res.json({ data: this.service.maturityHistory(idParam(req.params.id)) });
  };

  // ERP 队列
  listErpQueue = (req: Request, res: Response) => { res.json({ data: this.service.listErpQueue(req.query) }); };
  markErp = (req: Request, res: Response) => {
    res.json({ data: this.service.markErp(idParam(req.params.id), req.body, actorOf(req)) });
  };

  // Excel 导入
  importTemplate = async (_req: Request, res: Response) => {
    const buffer = await this.service.importTemplate();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="material-import-template.xlsx"; filename*=UTF-8''${encodeURIComponent('物料台账_导入模板.xlsx')}`);
    trackTransfer(_req,res,{kind:'other-export',source:'导入模板'});
    res.send(buffer);
  };
  importPreview = async (req: Request, res: Response) => {
    if (!req.file?.buffer) throw AppError.badRequest('请选择要导入的表格文件（.xlsx）');
    res.json({ data: await this.service.previewImport(req.file.buffer) });
  };
  importCommit = (req: Request, res: Response) => {
    res.json({ data: this.service.commitImport(req.body, actorOf(req), actorRefOf(req)) });
  };
}
