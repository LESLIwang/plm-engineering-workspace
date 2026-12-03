import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {Db} from '../core/database';
import {AppError} from '../core/errors';
import {assertEntityReadable} from './workspace/material-visibility';
import {materialWorkspaceRead} from '../../shared/material-workspace-read';
import {materialBaseOf, derivedPreviewAccessOf, contentRightsOf} from './material-workspace/service';
import type {AuthedRequest} from './auth/middleware';

const id=z.number().int().positive().safe();
const source=z.object({materialId:id,revisionId:id,area:z.enum(['rd','purchase']).optional(),fileId:id.optional()}).strict();
export function resolveFeedbackContext(db:Db,user:NonNullable<AuthedRequest['user']>,input:unknown){
  const parsed=source.safeParse(input);
  if(!parsed.success)throw AppError.badRequest('无法识别标注对象，请重新选择。');
  const {materialId,revisionId,area,fileId}=parsed.data;
  if(!user.isAdmin&&!user.permissions?.some(p=>p==='material.view'||p===materialWorkspaceRead))throw AppError.forbidden('无权读取该物料。');
  const actor={userId:user.id,username:user.username};
  assertEntityReadable(db,actor,'material',materialId);
  const material=materialBaseOf(db,materialId);
  const version=db.prepare('SELECT id,revision_label,status,maturity,name_key,created_by FROM md_material_revision WHERE id=? AND material_id=?').get(revisionId,materialId) as
    {id:number;revision_label:string|null;status:string;maturity:string|null;name_key:string;created_by:string}|undefined;
  if(!version)throw AppError.notFound('该物料版本不可用。');
  const file=fileId ? derivedPreviewAccessOf(db,actor,materialId,revisionId,fileId) : null;
  if(file&&area&&file.area!==area)throw AppError.badRequest('文件的资料区已变化，请重新标注。');
  if(area&&!contentRightsOf(db,actor,materialId,version).areas[area].read)throw AppError.forbidden('无权读取此资料区。');
  const snapshot={materialId,revisionId,fileId:fileId??null,area:file?.area??area??null,
    plmNo:material.displayNo,materialName:version.name_key,revisionLabel:version.revision_label,
    status:version.status,maturity:version.maturity,fileName:file?.name??null};
  return {snapshot,stamp:createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')};
}
