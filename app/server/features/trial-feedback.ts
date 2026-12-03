import { Router } from 'express';
import {resolveFeedbackContext} from './feedback-material-context';
import { deflateSync } from 'node:zlib';
import CRC32 from 'crc-32';
import type { Db } from '../core/database';
import { AppError } from '../core/errors';
import type { AuthedRequest } from './auth/middleware';

function chunk(type: string, bytes: Buffer) {
  const content = Buffer.concat([Buffer.from(type,'ascii'), bytes]);
  const size = Buffer.alloc(4); size.writeUInt32BE(bytes.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(CRC32.buf(content) >>> 0);
  return Buffer.concat([size,content,crc]);
}

// Accept only bounded RGB pixels. Rebuild the PNG on the server, so metadata,
// executable payloads, alternate formats and uploaded original names never enter storage.
function encodePicture(input: unknown): Buffer | null {
  if (input == null) return null;
  const {width:w,height:h,pixels} = input as {width:number;height:number;pixels:string};
  if (!Number.isInteger(w)||!Number.isInteger(h)||w<1||h<1||w>480||h>480||typeof pixels!=='string'||
      pixels.length!==4*Math.ceil(w*h*3/3)||!/^[A-Za-z0-9+/]+$/.test(pixels)) throw AppError.badRequest('图片无效，请重新选择 PNG 或 JPEG。');
  const rgb=Buffer.from(pixels,'base64');
  const stride=w*3; const rows=Buffer.alloc((stride+1)*h);
  for(let y=0;y<h;y++) rgb.copy(rows,y*(stride+1)+1,y*stride,(y+1)*stride);
  const hdr=Buffer.alloc(13);hdr.writeUInt32BE(w);hdr.writeUInt32BE(h,4);hdr[8]=8;hdr[9]=2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',hdr),chunk('IDAT',deflateSync(rows,{level:1})),chunk('IEND',Buffer.alloc(0))]);
}
function text(value:unknown, limit:number, field:string){
  if(typeof value!=='string'||!value.trim()||value.trim().length>limit)throw AppError.badRequest(field+'长度不合规');
  return value.trim();
}
export function trialFeedbackRoutes(db:Db){
  db.exec(`CREATE TABLE IF NOT EXISTS trial_feedback (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, username TEXT NOT NULL, request_key TEXT NOT NULL,
    created INTEGER NOT NULL, route TEXT NOT NULL, element TEXT NOT NULL, at_x INTEGER NOT NULL, at_y INTEGER NOT NULL,
    note TEXT NOT NULL, picture BLOB, UNIQUE(user_id,request_key)
  ); CREATE INDEX IF NOT EXISTS trial_feedback_user_time ON trial_feedback(user_id,created);`);
  // Feedback created before case handling has no disposition row and reads as pending.
  db.exec(`CREATE TABLE IF NOT EXISTS trial_feedback_disposition (
    feedback_id INTEGER PRIMARY KEY REFERENCES trial_feedback(id), state TEXT NOT NULL,
    result TEXT NOT NULL, version INTEGER NOT NULL, updated INTEGER NOT NULL, handler TEXT NOT NULL
  )`);
  const router=Router();
  db.exec('CREATE TABLE IF NOT EXISTS trial_feedback_context (feedback_id INTEGER PRIMARY KEY REFERENCES trial_feedback(id), snapshot TEXT NOT NULL)');
  router.post('/feedback/context',(req,res)=>{
    res.set('Cache-Control','private, no-store').json({data:resolveFeedbackContext(db,(req as AuthedRequest).user!,req.body)});
  });
  const states=['pending','working','resolved'];
  function reports(userId: number|null, before: unknown, filter: unknown){
    const cursor=before===undefined?Number.MAX_SAFE_INTEGER:Number(before);
    if(!Number.isSafeInteger(cursor)||cursor<1)throw AppError.badRequest('分页编号无效');
    const conditions=['f.id < ?'];const values:Array<number|string>=[cursor];
    if(userId!==null){conditions.push('f.user_id=?');values.push(userId);}
    if(filter!==undefined&&filter!=='all'){
      if(typeof filter!=='string'||!states.includes(filter))throw AppError.badRequest('状态无效');
      conditions.push("coalesce(d.state,'pending')=?");values.push(filter);
    }
    return db.prepare(`SELECT f.id,f.username,f.created,f.route,f.element,f.at_x AS x,f.at_y AS y,f.note,
      ${userId===null?'f.picture IS NOT NULL':'0'} AS hasImage,coalesce(d.state,'pending') AS state,
      coalesce(d.result,'') AS result,coalesce(d.version,0) AS version,d.updated,d.handler,c.snapshot
      FROM trial_feedback f LEFT JOIN trial_feedback_disposition d ON d.feedback_id=f.id LEFT JOIN trial_feedback_context c ON c.feedback_id=f.id
      WHERE ${conditions.join(' AND ')} ORDER BY f.id DESC LIMIT 30`).all(...values);
  }
  router.get('/feedback/mine',(req,res)=>{
    res.set('Cache-Control','private, no-store').json({data:reports((req as AuthedRequest).user!.id,req.query.before,req.query.state)});
  });

  router.post('/feedback',(req,res)=>{
    const actor=(req as AuthedRequest).user!;
    const body=req.body??{}; const key=text(body.requestKey,36,'提交编号');
    if (!/^[a-f0-9-]{36}$/i.test(key)) throw AppError.badRequest('提交编号无效');
    const result=db.transaction(()=>{
      const old=db.prepare('SELECT id FROM trial_feedback WHERE user_id=? AND request_key=?').get(actor.id,key);
      if (old) return old;
      const now=Date.now();
      if (db.prepare('SELECT 1 FROM trial_feedback WHERE user_id=? AND created>? LIMIT 1 OFFSET 9').get(actor.id,now-3600000))
        throw new AppError(429,'反馈频率过高','每个账号每小时可提交十条，请稍后再试。');
      const note=text(body.note,1000,'反馈内容'),route=text(body.route,120,'页面位置'),element=text(body.element,120,'元素');
      if(!/^\/[a-zA-Z0-9_./-]*$/.test(route)||![body.x,body.y].every(n=>Number.isInteger(n)&&n>=0&&n<=100))throw AppError.badRequest('标注位置无效');
      const picture=encodePicture(body.picture);
      const usage=db.prepare('SELECT count(*) AS n, coalesce(sum(length(picture)),0) AS bytes FROM trial_feedback').get() as {n:number;bytes:number};
      if(usage.n>=20000||usage.bytes+(picture?.length??0)>256*1024*1024)throw new AppError(507,'反馈容量已满','请联系管理员整理反馈。');
      const context=body.context==null?null:resolveFeedbackContext(db,actor,body.context);
      if(context&&context.stamp!==body.contextStamp)throw AppError.conflict('标注时看到的资料已变更，请重新标注。');
      const saved=db.prepare('INSERT INTO trial_feedback(user_id,username,request_key,created,route,element,at_x,at_y,note,picture) VALUES(?,?,?,?,?,?,?,?,?,?)').run(actor.id,actor.username,key,now,route,element,body.x,body.y,note,picture);
      if(context)db.prepare('INSERT INTO trial_feedback_context(feedback_id,snapshot) VALUES(?,?)').run(saved.lastInsertRowid,JSON.stringify(context.snapshot));
      return {id:Number(saved.lastInsertRowid)};
    })();
    res.json({data:result});
  });
  router.use('/admin/feedback',(req,res,next)=>{
    if(!(req as AuthedRequest).user?.isAdmin)throw AppError.forbidden('仅管理员可查看试用反馈。');
    res.set('Cache-Control','private, no-store'); next();
  });
  router.get('/admin/feedback',(req,res)=>{
    res.json({data:reports(null,req.query.before,req.query.state)});
  });
  router.patch('/admin/feedback/:id',(req,res)=>{
    const id=Number(req.params.id);
    const {state,result,version}=req.body??{};
    if(!Number.isSafeInteger(id)||id<=0||!Number.isSafeInteger(version)||version<0||!states.includes(state)||
       typeof result!=='string'||result.trim().length>1000)throw AppError.badRequest('请核对状态、反馈编号和处理结果。');
    if(state==='resolved'&&!result.trim())throw AppError.badRequest('请填写解决结果后再保存。');
    const actor=(req as AuthedRequest).user!;
    const outcome=db.transaction(()=>{
      const previous=db.prepare(`SELECT coalesce(d.version,0) AS version,coalesce(d.state,'pending') AS state,coalesce(d.result,'') AS result
        FROM trial_feedback f LEFT JOIN trial_feedback_disposition d ON d.feedback_id=f.id WHERE f.id=?`).get(id) as {version:number;state:string;result:string}|undefined;
      if(!previous)throw AppError.notFound('反馈不存在');
      if(previous.state===state&&previous.result===result.trim())return {id,version:previous.version};
      if(previous.version!==version)throw AppError.conflict('反馈已更新，请重新读取后再处理。');
      db.prepare(`INSERT INTO trial_feedback_disposition(feedback_id,state,result,version,updated,handler) VALUES(?,?,?,?,?,?)
        ON CONFLICT(feedback_id) DO UPDATE SET state=excluded.state,result=excluded.result,version=excluded.version,
        updated=excluded.updated,handler=excluded.handler`).run(id,state,result.trim(),version+1,Date.now(),actor.username);
      return {id,version:version+1};
    }).immediate();
    res.json({data:outcome});
  });
  router.get('/admin/feedback/:id/image',(req,res)=>{
    const row=db.prepare('SELECT picture FROM trial_feedback WHERE id=?').get(req.params.id) as {picture:Buffer}|undefined;
    if(!row?.picture)throw AppError.notFound('无此配图');
    res.type('png').set('X-Content-Type-Options','nosniff').send(row.picture);
  });
  return router;
}
