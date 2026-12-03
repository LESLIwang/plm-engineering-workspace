import {useEffect, useRef, useState} from 'react';
import {api} from '../api';
import {snapshotText} from './feedbackContext';
import {Button, Modal} from '../components/ui';

type State = 'pending'|'working'|'resolved';
const labels: Record<State,string>={pending:'待处理',working:'处理中',resolved:'已解决'};
type Report={id:number;username:string;created:number;route:string;element:string;x:number;y:number;note:string;
  hasImage:number;state:State;result:string;version:number;updated:number|null;handler:string|null;snapshot:string|null};
type Edit={row:Report;state:State;result:string};
const explain=(e:unknown)=>e instanceof Error?e.message:'操作失败，请重试。';
export default function FeedbackInbox({manage,username,onClose}:{manage:boolean;username:string;onClose:()=>void}){
  const [filter,setFilter]=useState('all'),[rows,setRows]=useState<Report[]>([]),[more,setMore]=useState(false);
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [edit,setEdit]=useState<Edit|null>(null),[picture,setPicture]=useState(0);
  const epoch=useRef(0),locked=useRef(false);
  const key=(r:Report)=>'plm-feedback-result:'+username+':'+r.id+':'+r.version;
  async function load(before?:number){
    const token=++epoch.current;setBusy(true);setError('');
    const query=new URLSearchParams({state:filter});if(before)query.set('before',String(before));
    try{
      const result=await api.get<Report[]>((manage?'/admin/feedback':'/feedback/mine')+'?'+query);
      if(token===epoch.current){setRows(old=>before?[...old,...result]:result);setMore(result.length===30);}
    }catch(e){if(token===epoch.current)setError(explain(e));}
    finally{if(token===epoch.current)setBusy(false);}
  }
  useEffect(()=>{setRows([]);setMore(false);setPicture(0);void load();return()=>{epoch.current++;};},[filter,manage]);
  function start(row:Report){
    let state=row.state,result=row.result;
    try{const d=JSON.parse(sessionStorage.getItem(key(row))||'null');if(d&&Object.hasOwn(labels,d.state)&&typeof d.result==='string'){state=d.state;result=d.result;}}catch{}
    setError('');setNotice('');setEdit({row,state,result});
  }
  function change(next:Edit){setEdit(next);try{sessionStorage.setItem(key(next.row),JSON.stringify({state:next.state,result:next.result}));}catch{}}
  async function save(){
    if(!edit||locked.current)return;locked.current=true;setBusy(true);setError('');
    try{
      await api.patch('/admin/feedback/'+edit.row.id,{state:edit.state,result:edit.result.trim(),version:edit.row.version});
      try{sessionStorage.removeItem(key(edit.row));}catch{}
      setEdit(null);setNotice('已保存反馈 #'+edit.row.id+' 的处理结果'); await load();
    }catch(e){setError(explain(e));}finally{setBusy(false);locked.current=false;}
  }
  return <Modal feedbackLayer open portal closeOnMask={false} wide title={edit?'处理反馈 #'+edit.row.id:manage?'试用反馈':'我的反馈'} onClose={()=>{if(!busy){if(edit)setEdit(null);else onClose();}}}>
    {error&&<p role="alert">{error}</p>}{notice&&!edit&&<p role="status">{notice}</p>}
    {edit?<div>
      <p>{edit.row.username} · {edit.row.route} · {edit.row.element}</p><p className="tf-note">{edit.row.note}</p>
      {edit.row.snapshot&&<p>标注对象　{snapshotText(JSON.parse(edit.row.snapshot))}</p>}
      <label className="field">处理状态<select className="input" disabled={busy} value={edit.state} onChange={e=>change({...edit,state:e.target.value as State})}>
        {Object.entries(labels).map(([s,n])=><option key={s} value={s}>{n}</option>)}</select></label>
      <label className="field">处理结果（提交人可见）<textarea className="input" disabled={busy} rows={4} maxLength={1000} value={edit.result} onChange={e=>change({...edit,result:e.target.value})}/></label>
      {edit.state==='resolved'&&!edit.result.trim()&&<p>填写解决结果后即可保存。</p>}
      <div className="tf-file-actions"><Button variant="secondary" disabled={busy} onClick={()=>{try{sessionStorage.removeItem(key(edit.row));}catch{}setEdit(null);setError('');}}>取消</Button>
      <Button disabled={busy||(edit.state==='resolved'&&!edit.result.trim())} onClick={()=>void save()}>确认保存</Button></div>
    </div>:<>
      <div className="tf-file-actions"><label>状态 <select aria-label="筛选状态" className="input" value={filter} onChange={e=>{setNotice('');setFilter(e.target.value);}}>
        <option value="all">全部</option>{Object.entries(labels).map(([s,n])=><option value={s} key={s}>{n}</option>)}</select></label>
        <Button disabled={busy} variant="secondary" onClick={()=>void load()}>刷新</Button></div>
      {busy&&<p>正在读取…</p>}{!busy&&!error&&!rows.length&&<p>当前没有对应的反馈。</p>}
      {rows.map(r=><article className="tf-report" key={r.id}>
        <strong>#{r.id}　{labels[r.state]}</strong>　{r.username}　<time>{new Date(r.created).toLocaleString()}</time>
        <p>{r.route} · {r.element}（{r.x}% / {r.y}%）</p><p className="tf-note">{r.note}</p>
        {r.snapshot&&<p>标注对象　{snapshotText(JSON.parse(r.snapshot))}</p>}
        <p className="tf-note">处理结果　{r.result||'暂无'}</p>{r.updated&&<p>最近处理　{r.handler} · {new Date(r.updated).toLocaleString()}</p>}
        {manage&&<button onClick={()=>start(r)}>处理反馈</button>}
        {manage&&Boolean(r.hasImage)&&<button onClick={()=>setPicture(picture===r.id?0:r.id)}>{picture===r.id?'收起配图':'查看配图'}</button>}
        {manage&&picture===r.id&&<img src={'/api/admin/feedback/'+r.id+'/image'} alt={'反馈 '+r.id+' 的配图'}/>}
      </article>)}
      {more&&<Button disabled={busy} onClick={()=>void load(rows.at(-1)?.id)}>更多反馈</Button>}
    </>}
  </Modal>;
}
