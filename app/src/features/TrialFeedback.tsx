import {createPortal} from 'react-dom';
import FeedbackCrop from './FeedbackCrop';
import { readPixels, type Pixels } from './feedbackPicture';
import FeedbackInbox from './FeedbackInbox';
import {snapshotText,type FeedbackSnapshot,type FeedbackSource} from './feedbackContext';
import { useEffect, useRef, useState } from 'react';
import { Button, Modal } from '../components/ui';
import { api } from '../api';
import './trialFeedback.css';

type Target = {route:string;element:string;x:number;y:number;context?:FeedbackSource};
const page=()=>location.hash.slice(1).split('?')[0] || '/';
const message=(e:unknown)=>e instanceof Error?e.message:'操作失败，请重试。';
function elementAt(x:number,y:number,overlay:HTMLElement){
  overlay.style.pointerEvents='none';
  try{
    const node=document.elementFromPoint(x,y) as HTMLElement|null;
    const el=node?.closest<HTMLElement>('button,a,input,textarea,select,[role=treeitem],th,td,label,h1,h2')??node;
    if(!el)return null;
    let label=el.getAttribute('aria-label') || el.getAttribute('title');
    if(!label&&el.matches('button,th,h1,h2'))label=el.textContent;
    if(!label)label=el.getAttribute('data-testid')||el.getAttribute('role')||el.tagName.toLowerCase();
    const raw=node?.closest<HTMLElement>('[data-feedback-object]')?.dataset.feedbackObject;
    return {el,label:label.trim().slice(0,120)||'页面区域',context:raw?JSON.parse(raw) as FeedbackSource:undefined};
  }finally{overlay.style.pointerEvents='auto';}
}
export default function TrialFeedback({username,admin}:{username:string;admin:boolean}){
  const [mode,setMode]=useState<'idle'|'pick'|'form'|'list'|'mine'>('idle');
  const fileInput=useRef<HTMLInputElement>(null);
  const [target,setTarget]=useState<Target|null>(null), [note,setNote]=useState('');
  const [resolved,setResolved]=useState<{snapshot:FeedbackSnapshot;stamp:string}|null>(null);
  const [image,setImage]=useState<Pixels|null>(null),[fileName,setFileName]=useState('');
  const original=useRef<ImageBitmap|null>(null);
  const [cropping,setCropping]=useState(false),[cropped,setCropped]=useState(false);
  useEffect(()=>{
    if(mode!=='form')return;
    return ()=>{fileEpoch.current++;original.current?.close();original.current=null;};
  },[mode]);
  const [error,setError]=useState(''),[saved,setSaved]=useState(''),[busy,setBusy]=useState(false);
  const [box,setBox]=useState<DOMRect|null>(null);
  const requestKey=useRef(''),draft=useRef(''),pending=useRef(false),fileEpoch=useRef(0);
  useEffect(()=>{
    if(mode!=='form'||!target?.context)return;
    let live=true;
    api.post<{snapshot:FeedbackSnapshot;stamp:string}>('/feedback/context',target.context)
      .then(data=>{if(live)setResolved(data);})
      .catch(error=>{if(live)setError(message(error));});
    return ()=>{live=false;};
  },[target,mode]);
  useEffect(()=>{if(!saved)return;const id=setTimeout(()=>setSaved(''),3200);return()=>clearTimeout(id);},[saved]);
  useEffect(()=>{
    if(mode!=='pick')return;
    const cancel=(e:KeyboardEvent)=>{if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();setMode('idle');setBox(null);}};
    window.addEventListener('keydown',cancel,true);return()=>window.removeEventListener('keydown',cancel,true);
  },[mode]);
  function edit(value:Target){
    const key='plm-feedback:'+username+':'+value.route+':'+value.element+(value.context?':'+JSON.stringify(value.context):'');draft.current=key;
    let text='';try{text=sessionStorage.getItem(key)||'';}catch{}
    setCropping(false);setCropped(false);setResolved(null);setTarget(value);setNote(text);setImage(null);setFileName('');setError('');setBox(null);requestKey.current=crypto.randomUUID();setMode('form');
  }
  async function submit(){
    if(cropping||busy||!target||!note.trim()||pending.current||(target.context&&!resolved))return;pending.current=true;setBusy(true);setError('');
    try{
      const receipt=await api.post<{id:number}>('/feedback',{...target,contextStamp:resolved?.stamp,note:note.trim(),picture:image ? {width:image.width,height:image.height,pixels:image.pixels} : null,requestKey:requestKey.current});
      try{sessionStorage.removeItem(draft.current);}catch{}
      setMode('idle');setSaved('反馈已提交 · #'+receipt.id);
    }catch(e){setError(message(e));}finally{pending.current=false;setBusy(false);}
  }
  return createPortal(<>
    {mode==='idle'&&<div className="tf-actions">{saved&&<span role="status">{saved}</span>}
      <button onClick={()=>setMode('mine')}>我的反馈</button>
      {admin&&<button onClick={()=>setMode('list')}>查看反馈</button>}
      <button onClick={()=>{setBox(null);setMode('pick');}}>标注反馈</button></div>}
    {mode==='pick'&&<div className="tf-picker" role="dialog" aria-label="选择反馈位置" onPointerMove={e=>setBox(elementAt(e.clientX,e.clientY,e.currentTarget)?.el.getBoundingClientRect()??null)}
      onClick={e=>{
        if((e.target as HTMLElement).closest('.tf-picker-bar'))return;
        const found=elementAt(e.clientX,e.clientY,e.currentTarget);if(found)edit({route:page(),element:found.label,context:found.context,x:Math.round(100*e.clientX/innerWidth),y:Math.round(100*e.clientY/innerHeight)});
      }}>
      <div className="tf-picker-bar">点击想反馈的位置 <button autoFocus onClick={()=>edit({route:page(),element:'整页',x:50,y:50})}>反馈整页</button><button onClick={()=>setMode('idle')}>取消</button></div>
      {box&&<div className="tf-marker" style={{left:box.left,top:box.top,width:box.width,height:box.height}}/>}
    </div>}
    <Modal feedbackLayer open={mode==='form'} portal closeOnMask={false} title="提交试用反馈" onClose={()=>{if(!busy)setMode('idle');}}
      footer={<><Button variant="secondary" disabled={busy} onClick={()=>setMode('idle')}>关闭</Button><Button disabled={busy||cropping||!note.trim()||Boolean(target?.context&&!resolved)} onClick={()=>void submit()}>提交反馈</Button></>}>
      {target&&<p>标注位置　{target.element} · {target.route}（{target.x}% / {target.y}%）</p>}
      {target?.context&&<p>标注对象　{resolved?snapshotText(resolved.snapshot):error?'请重新选择标注对象。':'读取中…'}</p>}
      <label className="field">问题或建议<textarea className="input" rows={4} maxLength={1000} value={note} disabled={busy}
        onChange={e=>{setNote(e.target.value);try{sessionStorage.setItem(draft.current,e.target.value);}catch{}}}/></label>
      <div className="field">
        <span>配图（可选）</span>
        <input ref={fileInput} type="file" aria-label="选择反馈配图" accept="image/png,image/jpeg" style={{display:'none'}} disabled={busy} onChange={async e=>{
          const f=e.target.files?.[0];if(!f)return;
          e.target.value='';setBusy(true);setError('');
          const token=++fileEpoch.current;
          try{
            if(!['image/png','image/jpeg'].includes(f.type)||f.size>4*1024*1024)throw Error('请选择不超过 4 MB 的 PNG 或 JPEG 图片。');
            const bitmap=await createImageBitmap(f);
            try{
              if(token!==fileEpoch.current)return;
              const result=readPixels(bitmap);
              original.current?.close();original.current=bitmap;
              setImage(result);setFileName(f.name);setCropping(false);setCropped(false);
            }finally{if(original.current!==bitmap)bitmap.close();}
          }catch(err){if(token===fileEpoch.current)setError(message(err));}
          finally{if(token===fileEpoch.current)setBusy(false);}
        }}/>
        {cropping&&original.current&&<FeedbackCrop bitmap={original.current} onCancel={()=>setCropping(false)} onApply={area=>{
          if(!original.current)return;
          try{setImage(readPixels(original.current,area));setCropped(true);setCropping(false);setError('');}
          catch(err){setError(message(err));}
        }}/>}
        {image&&!cropping && <figure className="tf-preview">
          <img src={image.preview} alt="即将提交的配图"/><figcaption>{cropped?'选区预览':'整图预览'} · {fileName} · {image.width} × {image.height} 像素</figcaption>
        </figure>}
        {!cropping&&<div className="tf-file-actions">
          {image&&<Button variant="secondary" disabled={busy} onClick={()=>setCropping(true)}>{cropped?'重新框选':'框选局部'}</Button>}
          {cropped&&<Button variant="secondary" disabled={busy} onClick={()=>{if(original.current){setImage(readPixels(original.current));setCropped(false);}}}>使用整图</Button>}
          <Button variant="secondary" disabled={busy} onClick={()=>fileInput.current?.click()}>{image?'重新选择配图':'选择配图'}</Button>
          {image&&<Button variant="secondary" disabled={busy} onClick={()=>{original.current?.close();original.current=null;setImage(null);setFileName('');setCropped(false);setError('');}}>移除配图</Button>}
          <span>PNG / JPEG · 最大 4 MB</span>
        </div>}
      </div>
      {error&&<p role="alert">{error}</p>}
    </Modal>
    {(mode==='mine'||(admin&&mode==='list'))&&<FeedbackInbox manage={mode==='list'} username={username} onClose={()=>setMode('idle')}/>}
  </>,document.body);
}
