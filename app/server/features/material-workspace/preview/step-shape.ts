import fs from 'node:fs';
import {promises as io} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {AppError} from '../../../core/errors';

const run=promisify(execFile);
const jobs=new Set<string>();
const failures=new Map<string,{at:number;error:AppError}>();
let tail:Promise<void>=Promise.resolve();
let signature:string|undefined;
const budget=40*1024*1024;
const workerDir=path.resolve('tools/step-shape');
type Source={path:string;sha:string;size:number;revisionId:number;fileId:number};
function toolSignature(){
  if(signature)return signature;
  const reader=process.env.PLM_STEP_READER_ROOT;
  if(!reader)throw new AppError(503,'外形读取器未启用','请联系管理员启用 STEP 读取器。');
  const hash=createHash('sha256');
  try{
    for(const file of [path.join(workerDir,'mesh.mjs'),path.join(workerDir,'raster.py'),
      path.resolve('server/features/material-workspace/preview/step.ts'),path.resolve('server/features/material-workspace/preview/types.ts'),
      path.join(reader,'occt-import-js.js'),path.join(reader,'occt-import-js.wasm')])hash.update(fs.readFileSync(file));
  }catch{throw new AppError(503,'外形读取器未就绪','请联系管理员核对 STEP 读取器配置。');}
  signature=hash.digest('hex');return signature;
}
async function prune(root:string){
  const entries=await io.readdir(root,{withFileTypes:true});
  const complete=entries.filter(e=>e.isDirectory()&&/^[a-f\d]{64}$/.test(e.name));
  if(complete.length<128)return;
  const dated=await Promise.all(complete.map(async e=>({name:e.name,at:(await io.stat(path.join(root,e.name))).mtimeMs})));
  for(const row of dated.sort((a,b)=>a.at-b.at).slice(0,dated.length-127))
    await io.rm(path.join(root,row.name),{recursive:true,force:true});
}
async function convert(root:string,dir:string,source:Source){
  await io.mkdir(root,{recursive:true});
  const temp=await io.mkdtemp(path.join(root,'pending-'));
  const deadline=Date.now()+20000;
  try{
    const mesh=path.join(temp,'mesh.json');
    await run(process.execPath,['--max-old-space-size=256','--import','./tools/register-typescript-loader.mjs',
      path.join(workerDir,'mesh.mjs'),source.path,mesh],{timeout:Math.max(1,deadline-Date.now()),killSignal:'SIGKILL',windowsHide:true,maxBuffer:65536});
    await run(process.env.PLM_CAD_PYTHON||'python',[path.join(workerDir,'raster.py'),mesh,temp],{timeout:Math.max(1,deadline-Date.now()),killSignal:'SIGKILL',windowsHide:true,maxBuffer:65536});
    for(const view of ['iso','side']){
      const stat=await io.stat(path.join(temp,view+'.webp'));
      if(stat.size===0||stat.size>1024*1024)throw Error('output size');
    }
    await io.unlink(mesh);
    await prune(root);
    await io.rename(temp,dir);
  }finally{await io.rm(temp,{force:true,recursive:true});}
}

export async function readStepShape(source:Source,view:string){
  if(view!=='iso'&&view!=='side')throw AppError.badRequest('请选择等轴或侧视。');
  if(source.size>budget)throw new AppError(413,'模型超出预算','外形查看支持最大 40 MiB 的 STEP。请换用简化模型，或从 BOM 打开子组件的附件。',undefined,'STEP_SIZE_LIMIT');
  const st=await io.stat(source.path);
  // Uploads are immutable; legacy rows may lack a digest. Scope those to file identity and last change.
  const key=createHash('sha256').update(JSON.stringify([source.sha,source.revisionId,source.fileId,source.size,st.mtimeMs,toolSignature(),'webp-768x480-v1'])).digest('hex');
  const root=path.resolve(process.env.PLM_DATA_DIR!,'cache','step-shape');
  const dir=path.join(root,key);
  try {
    const [image,coverage]=await Promise.all([
      io.readFile(path.join(dir,view+'.webp')),
      io.readFile(path.join(dir,'coverage.json'),'utf8'),
    ]);
    return {image,coverage};
  }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  if(jobs.has(key))return null;
  const now=Date.now();for(const [k,v] of failures)if(now-v.at>=5000)failures.delete(k);
  const failure=failures.get(key);if(failure)throw failure.error;
  if(jobs.size>=2)throw new AppError(429,'预览正在排队','有其他模型正在生成外形，请稍后重试。');
  jobs.add(key);
  tail=tail.then(()=>convert(root,dir,source)).catch(e=>{
    let error:AppError;
    if(e?.killed||e?.signal){
      error=new AppError(422,'模型生成超时','本次转换超过 20 秒。可稍后重试，或从 BOM 打开子组件附件。',undefined,'STEP_TIMEOUT');
    }else if(e?.code===22){
      error=new AppError(422,'模型无法读取','未读取到可显示的 STEP 实体。请从 CAD 重新导出包含实体和外部引用零件的 STEP。',undefined,'STEP_INVALID');
    }else if(e?.code===23){
      error=new AppError(422,'装配过于复杂','几何复杂度超出显示预算。请从 BOM 查看子组件附件，或导出简化装配。',undefined,'STEP_GEOMETRY_LIMIT');
    }else if(e?.code===24||e?.code==='ENOENT'){
      error=new AppError(503,'读取器暂不可用','请管理员检查 STEP 读取器和图像转换环境，恢复后重试。');
    }else{
      error=new AppError(503,'生成暂未完成','请稍后重试。如仍失败，可查看子组件附件，或联系管理员核对读取器。');
    }
    failures.set(key,{at:Date.now(),error});
  }).finally(()=>{jobs.delete(key);});
  return null;
}
