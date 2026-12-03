import { useEffect, useState } from 'react';
import { Check, RefreshCw } from 'lucide-react';
import type { ApplicantProgress } from '../../../shared/flow-center';
import { api } from '../../api';
import { RELEASE_CHANGED_EVENT } from './events';
import type { ReleaseItem } from './types';
import './workflow-studio.css';

export function ApplicantProgressTrail({item}:{item:ReleaseItem}) {
  const [data,setData]=useState<ApplicantProgress|null>(null);
  const [error,setError]=useState(''),[version,setVersion]=useState(0);
  useEffect(()=>{
    const refresh=()=>setVersion(n=>n+1);
    window.addEventListener(RELEASE_CHANGED_EVENT,refresh);
    window.addEventListener('focus',refresh);
    return ()=>{window.removeEventListener(RELEASE_CHANGED_EVENT,refresh);window.removeEventListener('focus',refresh);};
  },[]);
  useEffect(()=>{
    const abort=new AbortController();
    setError('');setData(null);
    api.get<ApplicantProgress>('/mr/items/'+item.itemId+'/applicant-progress',{signal:abort.signal})
      .then(result=>{if(!abort.signal.aborted)setData(result);})
      .catch(e=>{if(!abort.signal.aborted)setError(e instanceof Error?e.message:'读取进度失败');});
    return ()=>abort.abort();
  },[item.itemId,item.lastEventAt,version]);
  return <section className="fws-box"><div className="fws-heading"><h3>审批进程</h3>
    <button type="button" aria-label="刷新审批进程" title="刷新审批进程" onClick={()=>setVersion(n=>n+1)}><RefreshCw size={14}/></button></div>
    {error?<div role="alert" className="fws-alert">{error}</div>:!data?<small>读取办理记录…</small>:<>
      <div className="fws-trail-current" aria-live="polite"><strong>{data.current}</strong>
        {data.handler&&<span> · {data.handler}</span>}{data.detail&&<p>{data.detail}</p>}</div>
      <ol className="fws-path">{data.events.map((e,i)=><li key={e.at+'-'+i}><span className="fws-pin done"><Check size={13}/></span>
        <div><strong>{e.label}</strong><div className="fws-fact">{new Date(e.at).toLocaleString('zh-CN',{hour12:false})} · {e.actor||'经办人未记录'}</div>
          {e.detail&&<small>{e.detail}</small>}</div></li>)}</ol>
    </>}</section>;
}
