import {checkedStream,fileDigest,registerDelivery,type ReceiptLine,type ReceiptPart,type ReceiptFile} from './purchase-delivery';
import {readRevisionErpIdentity} from './revision-erp-identity';
import fs from 'node:fs';
import path from 'node:path';
import archiver from 'archiver';
import { pipeline } from 'node:stream/promises';
import type { Response } from 'express';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { assertEntityReadable } from '../workspace/material-visibility';
import { materialDisplayNo } from './material-display';
import { contentRightsOf, recordDownload, type Actor } from './service';

type Revision = {
  id: number; material_id: number; revision_label: string | null; status: string; created_by: string;
  name_key: string; deleted_at: string | null; plm_no: string | null; mat_code: string | null; identity_model: string;
};
type FileEntry = { id: number; name: string; stored_name: string; file_size: number; sha256:string };
type ExportFile = ReceiptFile & {diskPath:string};
type Bundle = { root:number; parts:ReceiptPart[]; lines:ReceiptLine[]; name: string; files: ExportFile[]; folders: Set<string>; issues: string[] };

// Make every component safe for extraction on Windows, including historical names.
function segment(raw: string): string {
  const s = Array.from(raw.normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')).slice(0, 110).join('').trim().replace(/[ .]+$/g, '');
  return /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(s) ? '_' + s : s || '_';
}
function uniqueName(raw: string, used: Set<string>): string {
  const originalExt = path.extname(raw);
  const ext = originalExt && /^\.[\p{L}\p{N}]{1,16}$/u.test(originalExt) ? originalExt : '';
  const base = segment(ext ? raw.slice(0, -ext.length) : raw);
  const name = base + ext;
  let candidate = name;
  for (let n = 2; used.has(candidate.toLowerCase()); ++n) candidate = base + ' (' + n + ')' + ext;
  used.add(candidate.toLowerCase());
  return candidate;
}

async function sourceFile(dirs: string[], file: FileEntry): Promise<string | null> {
  if (!file.stored_name || file.stored_name === '.' || file.stored_name === '..' || /[/\\:]/.test(file.stored_name)) return null;
  for (const dir of dirs) {
    const full = path.join(dir, file.stored_name);
    try {
      const stat = await fs.promises.lstat(full);
      if (stat.isFile() && stat.size === file.file_size && stat.size > 0) return full;
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
  return null;
}

function readBundle(db: Db, actor: Actor, materialId: number, revisionId: number, dirs: string[]): Bundle {
  const revision = db.prepare(`SELECT r.id,r.material_id,r.revision_label,r.status,r.created_by,r.name_key,
    m.deleted_at,m.plm_no,m.mat_code,m.identity_model FROM md_material_revision r
    JOIN md_material m ON m.id=r.material_id WHERE r.id=?`);
  const children = db.prepare('SELECT child_revision_id,qty,unit,position FROM md_revision_bom_line WHERE parent_revision_id=? ORDER BY id');
  const files = db.prepare("SELECT id,name,stored_name,file_size,sha256 FROM md_revision_area_file WHERE revision_id=? AND area='purchase' ORDER BY id");
  const bundle: Bundle = { root:revisionId,parts:[],lines:[],name:'BOM采购资料.zip', files:[], folders:new Set(), issues:[] };
  const queue = [revisionId];
  const visited = new Set(queue);
  const materials = new Map<number,string>();
  const rootNames = new Set(['导出说明.txt']);
  for (let i=0; i<queue.length; i++) {
    const row = revision.get(queue[i]) as Revision | undefined;
    if (i === 0 && (!row || row.material_id !== materialId || row.deleted_at)) throw AppError.notFound('指定的物料版本不存在');
    if (!row) { bundle.issues.push('找不到引用的版本 #' + queue[i]); continue; }
    assertEntityReadable(db, {userId: actor.userId}, 'material', row.material_id);
    const rights = contentRightsOf(db, actor, row.material_id, row).areas.purchase;
    if (!rights.read || !rights.download) throw AppError.forbidden('BOM 中存在无采购资料下载权限的物料');
    const code = materialDisplayNo({identityModel:row.identity_model, plmNo:row.plm_no, matCode:row.mat_code});
    const tag = row.revision_label || '修订-' + row.id;
    if (i === 0) {
      if (row.status !== 'published') throw AppError.conflict('请选择已发布的 BOM 版本导出采购资料');
      bundle.name = segment(code + '-' + tag) + '-采购资料.zip';
    }
    if (row.deleted_at || row.status !== 'published') {
      bundle.issues.push(code + ' / ' + tag + '：' + (row.deleted_at ? '已删除' : '尚未发布') + '，未收录此分支');
      continue;
    }
    let folder = materials.get(row.material_id);
    if (!folder) {
      folder = uniqueName(code + ' ' + row.name_key, rootNames);
      materials.set(row.material_id, folder);
    }
    // Revision IDs distinguish historical revisions even if old labels collide after filename normalization.
    const dir = folder + '/' + segment(tag) + ' (R' + row.id + ')/';
    bundle.folders.add(dir);
    const erp=readRevisionErpIdentity(db,row.material_id,row.id);
    bundle.parts.push({materialId:row.material_id,revisionId:row.id,code,version:tag,name:row.name_key,maturity:erp.maturity,erp:erp.primary?.code??null,usage:erp.primary?.usageLabel||erp.expectedUsageLabel,binding:erp.state});
    const parts = files.all(row.id) as FileEntry[];
    if (parts.length === 0) bundle.issues.push(dir + ' 缺少采购资料');
    const names = new Set<string>();
    for (const file of parts) {
      const filename = dir + uniqueName(file.name, names);
      bundle.files.push({fileId:file.id,materialId:row.material_id,revisionId:row.id,path:filename,diskPath:file.stored_name,sha256:file.sha256,bytes:file.file_size});
    }
    for (const child of children.all(row.id) as {child_revision_id:number;qty:number;unit:string;position:string|null}[]) {
      bundle.lines.push({parent:row.id,child:child.child_revision_id,qty:child.qty,unit:child.unit,position:child.position});
      if (visited.has(child.child_revision_id)) continue;
      visited.add(child.child_revision_id); queue.push(child.child_revision_id);
    }
  }
  return bundle;
}

export async function preparePurchaseBundle(db:Db,actor:Actor,materialId:number,revisionId:number,dirs:string[]):Promise<Bundle> {
  const bundle=db.transaction(()=>readBundle(db,actor,materialId,revisionId,dirs))();
  for (const file of bundle.files) {
    if (!/^[a-f0-9]{64}$/i.test(file.sha256 ?? '')) {
      bundle.issues.push(file.path+'：无上传时的可信摘要，请先从有凭据的备份核对。'); continue;
    }
    const disk=await sourceFile(dirs,{id:file.fileId,name:file.path,stored_name:file.diskPath,file_size:file.bytes,sha256:file.sha256});
    if (!disk) {bundle.issues.push(file.path+'：缺失、为空或大小不符');continue;}
    file.diskPath=disk;
    if (await fileDigest(disk)!==file.sha256.toLowerCase()) bundle.issues.push(file.path+'：原件摘要与上传记录不符');
  }
  return bundle;
}

export async function sendPurchaseBundle(db: Db, actor: Actor, bundle: Bundle, res: Response): Promise<void> {
  // archiver.file opens each source lazily; native browser downloads support large packages without JS blobs.
  if(bundle.issues.length) throw AppError.conflict(bundle.issues.join('；'));
  const receipt=registerDelivery(db,actor,bundle.root,bundle.parts,bundle.lines,bundle.files.map(({diskPath,...file})=>file));
  const zip = archiver('zip', { zlib: {level: 1} });
  zip.on('warning', (error: Error) => zip.destroy(error));
  const delivered = pipeline(zip, res);
  const abort = () => { if (!res.writableFinished) zip.abort(); };
  res.once('close', abort);
  try {
    for (const folder of bundle.folders) zip.append(Buffer.alloc(0), {name:folder,type:'directory'});
    for (const file of bundle.files) {
      const stream=checkedStream(file.diskPath,file.sha256.toLowerCase());
      stream.on('error',err=>zip.destroy(err)); zip.append(stream,{name:file.path});
    }
    zip.append(JSON.stringify(receipt,null,2),{name:'交付清单.json'});
    const report = ['采购资料清单', '来自所选已发布 BOM，含根件及各层锁定的子件版本，同一版本收录一次。', '文件数：'+bundle.files.length,
      '', '需核对：', ...(bundle.issues.length ? bundle.issues : ['无']), '', '已收入：', ...bundle.files.map(f=>f.path)].join('\r\n');
    zip.append(Buffer.from('\uFEFF'+report), {name:'导出说明.txt'});
    await Promise.all([delivered, zip.finalize()]);
  } finally { res.off('close', abort); }
  db.transaction(() => {
    db.prepare('UPDATE md_purchase_delivery SET delivered=1 WHERE id=?').run(receipt.id);
    for (const file of bundle.files) recordDownload(db, actor, file.materialId, file.revisionId, file.fileId,'BOM采购资料ZIP');
  })();
}

