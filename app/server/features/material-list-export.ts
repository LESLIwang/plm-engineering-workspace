import type { Request, Response } from 'express';
import { trackTransfer } from './download-audit';
import { buildImportTemplate } from '../../shared/material-import-template';
type Row = {plmNo?:string;displayName?:string;displaySpec?:string;categoryPath?:string;status?:string;draft?:{updatedAt?:string};published?:{updatedAt?:string};materialNo?:string;name?:string;spec?:string;level?:string;supplyType?:string;latestRevision?:string;latestMaturity?:string;lifecycle?:string};
type Options = {categoryLeaves:{path:string}[];units:{code:string;name:string}[];supplyRules:{defaultAllowed:string[];byCategory:Record<string,{allowed:string[]}>}};

/** The caller resolves the normal authorized list with the existing search, category and page. */
export function sendVisibleMaterials(req: Request,res: Response,page: {items:Row[]},legacy:boolean) {
  const title=legacy?'历史物料':'统一物料';
  const name='物料库-'+title+'-'+new Date().toISOString().slice(0,10)+'.csv';
  const header=legacy?['旧料号','名称','规格型号','级别','供应属性','最新版本','生命周期']:['永久号','名称','规格型号','分类','状态','更新时间'];
  const rows=page.items.map(row=>legacy?[row.materialNo,row.name,row.spec,row.level,row.supplyType,row.latestRevision?`${row.latestRevision}-${row.latestMaturity??''}`:'未发布',row.lifecycle]:[row.plmNo,row.displayName,row.displaySpec,row.categoryPath,row.status,row.draft?.updatedAt??row.published?.updatedAt]);
  // Keep fields literal when a colleague opens CSV in a spreadsheet.
  const cell=(raw:string|undefined)=>{let s=raw??'';if(/^[\s]*[=+@-]/.test(s))s="'"+s;return '"'+s.replace(/"/g,'""')+'"';};
  const buffer=Buffer.from('\uFEFF'+[header,...rows].map(r=>r.map(cell).join(',')).join('\r\n'),'utf8');
  trackTransfer(req,res,{kind:'ledger',name,source:title+' · '+rows.length+' 行'});
  res.attachment(name).type('text/csv; charset=utf-8').send(buffer);
}
export function sendBatchTemplate(req:Request,res:Response,options:Options){
  const allowed=new Set(options.supplyRules.defaultAllowed);
  for(const r of Object.values(options.supplyRules.byCategory))for(const x of r.allowed)allowed.add(x);
  const file=buildImportTemplate({categoryLeaves:options.categoryLeaves,units:options.units,supplyAllowed:[...allowed]});
  trackTransfer(req,res,{kind:'import-template',name:file.fileName,source:'物料库批量新建'});
  res.attachment(file.fileName).type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(Buffer.from(file.bytes));
}

