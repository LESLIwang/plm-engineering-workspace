import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import type { AuthedRequest } from '../auth/middleware';
import { commitReturnedReleaseItem } from '../material-release/service';
import { audit } from '../material-md/audit';
import { catalog, decide, publishTemplate, queues, startCustom } from './model';

const node = z.object({name:z.string().trim().min(1).max(80),roleCode:z.string().trim().min(1).max(80)}).strict();
const templateBody = z.object({name:z.string().trim().min(1).max(100),nodes:z.array(node).max(24)}).strict();
const editBody = templateBody.extend({expectedVersion:z.number().int().positive()});
const startBody = z.object({templateId:z.number().int().positive(),title:z.string().trim().min(1).max(160),note:z.string().trim().max(1500).optional()}).strict();
const decisionBody = z.object({decision:z.enum(['approve','return']),comment:z.string().trim().max(500).optional(),expectedStep:z.number().int().min(0)}).strict();
const idSchema = z.coerce.number().int().positive();
function current(req: AuthedRequest) {
  if (!req.user) throw AppError.unauthorized();
  return req.user;
}
export function flowCenterRoutes(db: Db) {
  const router = Router();
  router.get('/flow-center/catalog',(req,res)=>{current(req); res.json({data:catalog(db)});});
  router.get('/flow-center/instances',(req,res)=>res.json({data:queues(db,current(req))}));
  router.post('/flow-center/templates',(req,res)=>{
    const body=templateBody.parse(req.body);
    res.status(201).json({data:publishTemplate(db,current(req),null,body.name,body.nodes)});
  });
  router.put('/flow-center/templates/:id',(req,res)=>{
    const body=editBody.parse(req.body);
    res.json({data:publishTemplate(db,current(req),idSchema.parse(req.params.id),body.name,body.nodes,body.expectedVersion)});
  });
  router.post('/flow-center/instances',(req,res)=>{
    const body=startBody.parse(req.body);
    res.status(201).json({data:startCustom(db,current(req),body.templateId,body.title,body.note??'')});
  });
  router.post('/flow-center/instances/:id/decision',(req,res)=>{
    const body=decisionBody.parse(req.body);
    const actor=current(req);
    const comment=body.comment??'';
    const result=decide(db,actor,idSchema.parse(req.params.id),body.decision,comment,body.expectedStep,(kind,id)=>{
       
      if (kind==='maturity') {
        const changed=db.prepare("UPDATE md_maturity_application SET status='returned',updated_at=? WHERE id=? AND status='pending_sqe'")
          .run(new Date().toISOString(),id);
        if (changed.changes!==1) throw AppError.conflict('成熟度申请状态已经变化');
        audit(db,{entity_type:'material_maturity_application',entity_id:id,action:'return',
          before_value:{status:'pending_sqe'},after_value:{status:'returned'},operator:actor.username,entry_point:'flow-center',reason:comment});
      } else {
        commitReturnedReleaseItem(db,{userId:actor.id,username:actor.username},id,comment);
      }
    });
    res.json({data:result});
  });
  return router;
}
