import { useEffect, useState } from 'react';
import { api } from '../api';

const types:Record<string,string>={ledger:'物料库 CSV','import-template':'批量建料空白模板',file:'下载原件','purchase-zip':'BOM 采购资料 ZIP','bom-hierarchy':'层级 BOM Excel','bom-kingdee':'金蝶 BOM 模板','bom-erp':'ERP BOM 清单','preview-original':'预览原件','preview-derived':'预览派生内容','erp-batch':'ERP 组批表','submission-file':'发布附件','other-export':'其他工作表'};
const results:Record<string,string>={sent:'已发送',partial:'已发送部分字节',pending:'未确认完成',interrupted:'传输中断','no-content':'未交付'};
type Row={id:number; requested:string; username:string; display_name:string; role_name:string; kind:string; source:string; name:string; object_label:string; result:string; replay:number;member_count:number};
type Member={file_id:number;entry_name:string;object_label:string};
type Query={q:string;kind:string;result:string;from:string;to:string};
const empty:Query={q:'',kind:'',result:'',from:'',to:''};
function dateBoundary(date:string,end:boolean) {
  const d=new Date(date+'T00:00:00');
  if(end)d.setDate(d.getDate()+1);
  return d.toISOString();
}
function membersPath(id:number,offset:number){return '/admin/download-audit/'+id+'/members?offset='+offset;}
function ArchiveMembers({id}:{id:number}){
  const [items,setItems]=useState<Member[]>([]),[next,setNext]=useState<number|null>(null),[offset,setOffset]=useState(0),[error,setError]=useState('');
  useEffect(()=>{let current=true;api.get<{items:Member[];next:number|null}>(membersPath(id,offset))
    .then(v=>{if(current){setItems(v.items);setNext(v.next);setError('');}}).catch(e=>{if(current)setError(String(e.message));});
    return()=>{current=false;};},[id,offset]);
  return <div>{error&&<p role="alert">{error}</p>}<ul>{items.map(m=><li key={m.file_id+'-'+m.entry_name}>{m.entry_name} · {m.object_label}</li>)}</ul>
  {offset>0&&<button className="btn" onClick={()=>setOffset(offset-100)}>上一页文件</button>} {next!==null&&<button className="btn" onClick={()=>setOffset(next)}>下一页文件</button>}</div>;
}
export default function DownloadAudit(){
  const [draft,setDraft]=useState<Query>(empty),[query,setQuery]=useState<Query>(empty),[pages,setPages]=useState<number[]>([0]);
  const [data,setData]=useState<{items:Row[];next:number|null}>({items:[],next:null});
  const [error,setError]=useState(''),[busy,setBusy]=useState(false),[open,setOpen]=useState<number|null>(null);
  const cursor=pages[pages.length-1];
  useEffect(()=>{let current=true;const p=new URLSearchParams();
    for(const k of ['kind','result','q'] as const)if(query[k])p.set(k,query[k]);
    if(query.from)p.set('from',dateBoundary(query.from,false));
    if(query.to)p.set('to',dateBoundary(query.to,true));
    if(cursor)p.set('before',String(cursor));
    setBusy(true);setError('');setOpen(null);
    api.get<typeof data>('/admin/download-audit?'+p).then(v=>{if(current)setData(v);})
      .catch(e=>{if(current){setError(String(e.message));setData({items:[],next:null});}})
      .finally(()=>{if(current)setBusy(false);});
    return()=>{current=false;};},[query,cursor]);
  const field=(k:keyof Query,value:string)=>setDraft(s=>({...s,[k]:value}));
  return <section style={{padding:'16px 22px',height:'100%',overflow:'auto'}} aria-label="下载审计">
    <h2>下载审计</h2><p>按账号、文件或料号查询服务器交付记录。预览和下载分别记录。</p>
    <form style={{display:'flex',alignItems:'end',gap:10,flexWrap:'wrap',margin:'16px 0'}} onSubmit={e=>{e.preventDefault();setPages([0]);setQuery({...draft});}}>
      <label>检索<input className="input" value={draft.q} onChange={e=>field('q',e.target.value)} placeholder="账号、姓名、文件或料号" /></label>
      <label>操作<select className="input" value={draft.kind} onChange={e=>field('kind',e.target.value)}><option value="">全部操作</option>{Object.entries(types).map(([v,n])=><option key={v} value={v}>{n}</option>)}</select></label>
      <label>状态<select className="input" value={draft.result} onChange={e=>field('result',e.target.value)}><option value="">全部状态</option>{Object.entries(results).map(([v,n])=><option key={v} value={v}>{n}</option>)}</select></label>
      <label>起始日期<input type="date" className="input" value={draft.from} max={draft.to||undefined} onChange={e=>field('from',e.target.value)} /></label>
      <label>结束日期<input type="date" className="input" value={draft.to} min={draft.from||undefined} onChange={e=>field('to',e.target.value)} /></label>
      <button className="btn primary">查询</button>
    </form>
    {error&&<p role="alert">{error}</p>}
    {busy?<p>正在读取记录…</p>:<table className="wb-home-table"><thead><tr>{['时间','账号 / 岗位','操作','来源','文件 / 对象版本','传输结果'].map(h=><th key={h}>{h}</th>)}</tr></thead>
    <tbody>{data.items.map(r=><tr key={r.id}><td>{new Date(r.requested).toLocaleString('zh-CN',{hour12:false})}</td><td>{r.display_name} ({r.username})<br/>{r.role_name}</td><td>{types[r.kind]||r.kind}{r.replay?' · 历史重下':''}</td><td>{r.source}</td><td style={{whiteSpace:'normal',overflowWrap:'anywhere'}}>{r.name}<br/>{r.object_label}
      {r.kind==='purchase-zip'&&<div><button className="btn" aria-expanded={open===r.id} onClick={()=>setOpen(open===r.id?null:r.id)}>{open===r.id?'收起清单':'包内文件'}（{r.member_count}）</button>{open===r.id&&<ArchiveMembers id={r.id}/>}</div>}</td><td>{results[r.result]||r.result}</td></tr>)}</tbody></table>}
    {!busy&&!error&&data.items.length===0&&<p>当前条件下没有传输记录。</p>}
    <div style={{display:'flex',gap:12,alignItems:'center',marginTop:12}}><button className="btn" disabled={busy||pages.length===1} onClick={()=>setPages(p=>p.slice(0,-1))}>上一页</button><span>第 {pages.length} 页</span><button className="btn" disabled={busy||!data.next} onClick={()=>data.next&&setPages(p=>[...p,data.next!])}>下一页</button></div>
  </section>;
}

