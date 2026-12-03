import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {Readable} from 'node:stream';
import type {Db} from '../../core/database';
import {AppError} from '../../core/errors';
import {assertEntityReadable} from '../workspace/material-visibility';
import {contentRightsOf, type Actor} from './service';

export type ReceiptPart = {materialId:number; revisionId:number; code:string; version:string; name:string; maturity:string|null; erp:string|null; usage:string; binding:string};
export type ReceiptLine = {parent:number; child:number; qty:number; unit:string; position:string|null};
export type ReceiptFile = {fileId:number; materialId:number; revisionId:number; path:string; bytes:number; sha256:string};
export type Receipt = {id:string; createdAt:string; operator:string; root:number; parts:ReceiptPart[]; lines:ReceiptLine[]; files:ReceiptFile[]};

export function purchaseLedgerSchema(db:Db) {
  db.exec(`CREATE TABLE IF NOT EXISTS md_purchase_delivery (
    id TEXT PRIMARY KEY, material_id INTEGER NOT NULL, revision_id INTEGER NOT NULL,
    created_at TEXT NOT NULL, operator TEXT NOT NULL, snapshot TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0
  ); CREATE INDEX IF NOT EXISTS idx_purchase_delivery_root ON md_purchase_delivery(material_id,revision_id,created_at);`);
}

export function registerDelivery(db:Db,actor:Actor, root:number, parts:ReceiptPart[],lines:ReceiptLine[],files:ReceiptFile[]):Receipt {
  const receipt={id:randomUUID(),createdAt:new Date().toISOString(),operator:actor.username,root,parts,lines,files};
  db.prepare('INSERT INTO md_purchase_delivery(id,material_id,revision_id,created_at,operator,snapshot) VALUES (?,?,?,?,?,?)')
    .run(receipt.id,parts[0].materialId,root,receipt.createdAt,actor.username,JSON.stringify(receipt));
  return receipt;
}

function checkRead(db:Db,actor:Actor,materialId:number,id:number) {
  assertEntityReadable(db,{userId:actor.userId},'material',materialId);
  const row=db.prepare('SELECT id,status,created_by FROM md_material_revision WHERE material_id=? AND id=?').get(materialId,id) as {id:number;status:string;created_by:string}|undefined;
  if (!row || !contentRightsOf(db,actor,materialId,row).areas.purchase.download) throw AppError.forbidden('当前无权读取此交付资料');
}

export function deliveryHistory(db:Db,actor:Actor,materialId:number,revisionId:number,id?:string,page=1) {
  checkRead(db,actor,materialId,revisionId);
  if (!id) {
    return db.prepare('SELECT id,created_at AS createdAt,operator FROM md_purchase_delivery WHERE material_id=? AND revision_id=? AND delivered=1 ORDER BY created_at DESC,id DESC LIMIT 20 OFFSET ?').all(materialId,revisionId,(page-1)*20);
  }
  const row=db.prepare('SELECT snapshot FROM md_purchase_delivery WHERE material_id=? AND revision_id=? AND id=? AND delivered=1').get(materialId,revisionId,id) as {snapshot:string}|undefined;
  if (!row) throw AppError.notFound('没有这次已完成的交付');
  const receipt=JSON.parse(row.snapshot) as Receipt;
  for (const part of receipt.parts) checkRead(db,actor,part.materialId,part.revisionId);
  return receipt;
}

export async function fileDigest(full:string) {
  const hash=createHash('sha256');
  for await (const chunk of fs.createReadStream(full)) hash.update(chunk);
  return hash.digest('hex');
}

// Recheck the very bytes fed to the compressor. A source changed after preflight must not yield a completed ZIP.
export function checkedStream(full:string,expected:string) {
  return Readable.from((async function*(){
    const hash=createHash('sha256');
    for await (const chunk of fs.createReadStream(full)) { hash.update(chunk); yield chunk; }
    if(hash.digest('hex')!==expected) throw new Error('归档过程中原件发生变化，下载已中止');
  })());
}
