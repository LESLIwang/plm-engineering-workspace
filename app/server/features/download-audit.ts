import { Router, type Request, type Response } from 'express';
import type { Db } from '../core/database';
import { AppError } from '../core/errors';
import type { AuthedRequest } from './auth/middleware';
import { materialDisplayNo } from './material-workspace/material-display';

type Member = { fileId: number; materialId: number; revisionId: number; path: string };
export type Transfer = {
  kind: string; name?: string; source?: string; documentId?: number; materialId?: number;
  revisionId?: number; fileId?: number; exportId?: number; members?: Member[]; replay?: boolean;
};
type Item = { objectLabel: string; source: string; name: string };
type Revision = { name_key: string; plm_no: string | null; mat_code: string | null;
  identity_model: string; revision_label: string | null; maturity: string | null };

function objectLabel(db: Db, materialId: number, revisionId: number): string {
  const row = db.prepare(`SELECT r.name_key,r.revision_label,r.maturity,m.identity_model,m.plm_no,m.mat_code
    FROM md_material_revision r JOIN md_material m ON m.id=r.material_id WHERE m.id=? AND r.id=?`)
    .get(materialId,revisionId) as Revision | undefined;
  if (!row) return `物料 #${materialId} / 版本 #${revisionId}`;
  const code = materialDisplayNo({identityModel:row.identity_model, plmNo:row.plm_no, matCode:row.mat_code});
  return [row.name_key, code, row.revision_label || `草稿 #${revisionId}`, row.maturity].filter(Boolean).join(' ');
}

function snapshot(db: Db, transfer: Transfer): Item {
  let source = transfer.source || '', name = transfer.name || '', label = '';
  if (transfer.documentId) {
    const r = db.prepare('SELECT scope,documentNo,version,fileName,name FROM documents WHERE id=?')
      .get(transfer.documentId) as {scope:string;documentNo:string;version:string;fileName:string;name:string} | undefined;
    if (r) {source=r.scope==='home'?'Home':'公共资料库'; label=[r.name,r.documentNo,r.version].filter(Boolean).join(' '); name ||= r.fileName;}
  }
  if (transfer.materialId && transfer.revisionId) label = objectLabel(db,transfer.materialId,transfer.revisionId);
  if (transfer.fileId && transfer.revisionId) {
    const file = db.prepare('SELECT area,name FROM md_revision_area_file WHERE id=? AND revision_id=?').get(transfer.fileId,transfer.revisionId) as {area:string;name:string}|undefined;
    if (file) {source=file.area==='rd'?'研发资料':'采购资料'; name ||= file.name;}
  }
  return {objectLabel:label,source,name};
}

function dispositionName(res: Response): string {
  const raw = String(res.getHeader('Content-Disposition') || '');
  const utf = raw.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf) {try {return decodeURIComponent(utf[1]);} catch {/* fall back to filename */}}
  return raw.match(/filename="([^"]+)"/i)?.[1] || '';
}

/** Run after the normal role/object checks and immediately before handing bytes to HTTP. */
export function trackTransfer(req: Request, res: Response, facts: Transfer): void {
  if (req.method === 'HEAD') return;
  const begin = res.locals.beginDownloadAudit as ((t:Transfer)=>void)|undefined;
  if (!begin) throw new Error('下载审计未就绪');
  begin({...facts,name:facts.name||dispositionName(res)});
}

export function downloadAuditRoutes(db: Db) {
  db.exec(`CREATE TABLE IF NOT EXISTS file_transfer_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, requested TEXT NOT NULL, finished TEXT,
    result TEXT NOT NULL, actor_id INTEGER NOT NULL, username TEXT NOT NULL,
    display_name TEXT NOT NULL, role_code TEXT NOT NULL, role_name TEXT NOT NULL,
    kind TEXT NOT NULL, source TEXT NOT NULL, name TEXT NOT NULL, object_label TEXT NOT NULL,
    document_id INTEGER, material_id INTEGER, revision_id INTEGER, file_id INTEGER, export_id INTEGER,
    replay INTEGER NOT NULL DEFAULT 0, member_count INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS ix_transfer_actor ON file_transfer_audit(username,id);
    CREATE INDEX IF NOT EXISTS ix_transfer_time ON file_transfer_audit(requested);
    CREATE TABLE IF NOT EXISTS file_transfer_member (
      transfer_id INTEGER NOT NULL REFERENCES file_transfer_audit(id), file_id INTEGER NOT NULL,
      material_id INTEGER NOT NULL, revision_id INTEGER NOT NULL, entry_name TEXT NOT NULL,
      object_label TEXT NOT NULL, PRIMARY KEY(transfer_id,file_id,entry_name));`);
  const insert = db.prepare(`INSERT INTO file_transfer_audit
    (requested,result,actor_id,username,display_name,role_code,role_name,kind,source,name,object_label,
     document_id,material_id,revision_id,file_id,export_id,replay,member_count)
    VALUES (?,'pending',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const member = db.prepare('INSERT INTO file_transfer_member VALUES(?,?,?,?,?,?)');
  const settle = db.prepare("UPDATE file_transfer_audit SET result=?,finished=? WHERE id=? AND result='pending'");
  const router = Router();
  router.use((req:AuthedRequest,res,next)=>{
    res.locals.beginDownloadAudit=(t:Transfer)=>{
      if (!req.user) throw AppError.unauthorized();
      const user=req.user;
      const item=snapshot(db,t);
      const id=db.transaction(()=>{
        const receipt=insert.run(new Date().toISOString(),user.id,user.username,user.displayName,user.roleCode,user.roleName,
          t.kind,item.source,item.name,item.objectLabel,t.documentId??null,t.materialId??null,t.revisionId??null,
          t.fileId??null,t.exportId??null,t.replay?1:0,t.members?.length??0);
        const id=Number(receipt.lastInsertRowid);
        const labels=new Map<number,string>();
        for(const f of t.members||[]) {
          if (!labels.has(f.revisionId)) labels.set(f.revisionId,objectLabel(db,f.materialId,f.revisionId));
          member.run(id,f.fileId,f.materialId,f.revisionId,f.path,labels.get(f.revisionId));
        }
        return id;
      })();
      // A receipt exists before disclosure. If the process dies during transfer, it stays pending.
      let settled=false;
      const finish=(result:string)=>{
        if(settled)return;
        settled=true;
        try {settle.run(result,new Date().toISOString(),id);}
        catch(error){console.error('[download-audit] 无法更新传输结果',id,error);}
      };
      res.once('finish',()=>finish(res.statusCode===206?'partial':
        res.statusCode>=200&&res.statusCode<300&&res.statusCode!==204?'sent':'no-content'));
      res.once('close',()=>{if(!res.writableFinished)finish('interrupted');});
    };
    next();
  });
  const admin = (req:AuthedRequest)=>{if(!req.user?.isAdmin)throw AppError.forbidden('仅系统管理员可查看下载审计');};
  router.get('/admin/download-audit', (req:AuthedRequest,res)=>{
    admin(req);
    const where:string[]=[], params:(string|number)[]=[];
    const eq=(column:string,value:unknown)=>{if(typeof value==='string'&&value){where.push(column+'=?');params.push(value.slice(0,100));}};
    eq('a.kind',req.query.kind);eq('a.result',req.query.result);
    if(typeof req.query.before==='string' && /^\d{1,16}$/.test(req.query.before)) {where.push('a.id < ?');params.push(Number(req.query.before));}
    for(const [input,comparison] of [[req.query.from,'>='],[req.query.to,'<']] as const){
      if(typeof input==='string'&&input){const d=new Date(input); if(!Number.isFinite(d.getTime()))throw AppError.badRequest('日期无效'); where.push('a.requested '+comparison+' ?');params.push(d.toISOString());}
    }
    const search=String(req.query.q||'').trim().slice(0,150);
    if(search){where.push(`(instr(lower(a.username||' '||a.display_name||' '||a.role_name||' '||a.name||' '||a.source||' '||a.object_label),lower(?))>0 OR EXISTS(
      SELECT 1 FROM file_transfer_member f WHERE f.transfer_id=a.id AND instr(lower(f.entry_name||' '||f.object_label),lower(?))>0))`);params.push(search,search);}
    const rows=db.prepare('SELECT a.* FROM file_transfer_audit a '+(where.length?'WHERE '+where.join(' AND '):'')+' ORDER BY a.id DESC LIMIT 51').all(...params) as {id:number}[];
    const data=rows.slice(0,50);
    res.set('Cache-Control','private, no-store').json({data:{items:data,next:rows.length>50?data[49].id:null}});
  });
  router.get('/admin/download-audit/:id/members',(req:AuthedRequest,res)=>{
    admin(req);
    const id=Number(req.params.id);
    if(!Number.isSafeInteger(id)||id<1)throw AppError.badRequest('记录编号无效');
    const offset=Number(req.query.offset||0);
    if(!Number.isSafeInteger(offset)||offset<0)throw AppError.badRequest('分页无效');
    const rows=db.prepare('SELECT file_id,material_id,revision_id,entry_name,object_label FROM file_transfer_member WHERE transfer_id=? ORDER BY entry_name,file_id LIMIT 101 OFFSET ?').all(id,offset);
    res.set('Cache-Control','private, no-store').json({data:{items:rows.slice(0,100),next:rows.length>100?offset+100:null}});
  });
  return router;
}

