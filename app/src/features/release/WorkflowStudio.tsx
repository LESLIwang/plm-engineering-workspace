import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Check, ChevronRight, Circle, FilePlus2, GitBranch, LockKeyhole, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { canStartCustomFlow, type FlowCatalog, type FlowInstance, type FlowNode, type FlowQueues, type FlowTemplate } from '../../../shared/flow-center';
import { api } from '../../api';
import { useAuth } from '../../auth';
import { useToast } from '../../components/ui';
import { notifyReleaseChanged, RELEASE_CHANGED_EVENT } from './events';
import './workflow-studio.css';

export type WorkflowSection = 'design' | 'start' | 'mine' | 'tasks';
const base='/flow-center';
const time=(value:string)=>new Date(value).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
const errorText=(error:unknown)=>error instanceof Error?error.message:'加载失败';
function draftRead<T,>(key:string,fallback:T):T {
  try { const value=sessionStorage.getItem(key); return value?JSON.parse(value):fallback; } catch { return fallback; }
}
function draftWrite(key:string,value:unknown) {
  try { if (value===null) sessionStorage.removeItem(key); else sessionStorage.setItem(key,JSON.stringify(value)); } catch { /* 浏览器禁用存储时仍可正常操作 */ }
}
function statusText(item:FlowInstance) {
  if (item.status==='returned') return '已退回';
  if (item.status==='approved') return item.businessId?'加签完成':'已办结';
  return item.nodes[item.currentStep]?.name??'办理中';
}
export function WorkflowStudio({section}:{section:WorkflowSection}) {
  const {user}=useAuth();
  const [catalog,setCatalog]=useState<FlowCatalog|null>(null);
  const [queues,setQueues]=useState<FlowQueues>({mine:[],todo:[]});
  const [error,setError]=useState('');
  const [seq,setSeq]=useState(0);
  const refresh=()=>setSeq(v=>v+1);
  useEffect(()=>{
    const controller=new AbortController();
    const init={signal:controller.signal};
    setError('');
    Promise.all([api.get<FlowCatalog>(base+'/catalog',init),api.get<FlowQueues>(base+'/instances',init)])
      .then(([c,q])=>{if (!controller.signal.aborted) {setCatalog(c);setQueues(q);}})
      .catch(e=>{if (!controller.signal.aborted) setError(errorText(e));});
    return ()=>controller.abort();
  },[section,seq,user?.id]);
  useEffect(()=>{
    window.addEventListener(RELEASE_CHANGED_EVENT,refresh);
    window.addEventListener('focus',refresh);
    return ()=>{window.removeEventListener(RELEASE_CHANGED_EVENT,refresh);window.removeEventListener('focus',refresh);};
  },[]);
  if (!user) return null;
  if (error) return <div className="fws-alert" role="alert">{error} <button type="button" onClick={refresh}>重新加载</button></div>;
  if (!catalog) return <p className="fws-empty">读取流程…</p>;
  if(section==='design') return user.isAdmin?<TemplateList catalog={catalog} uid={user.id} refresh={refresh}/>:null;
  if(section==='start') return canStartCustomFlow(user)
    ? <StartFlow catalog={catalog} uid={user.id} refresh={refresh}/>
    : <div className="fws-empty" role="status"><GitBranch size={17}/><span>当前岗位不能发起自定义流程；指派到本岗的在办节点仍可办理。</span></div>;
  return <InstanceList key={section} items={section==='tasks'?queues.todo:queues.mine} roles={catalog.roles} tasks={section==='tasks'} refresh={refresh}/>;
}
interface EditorData {name:string; nodes:FlowNode[]}
const newTemplate: FlowTemplate={id:0,kind:'custom',name:'',version:0,nodes:[],fixedSteps:[]};
function TemplateList({catalog,uid,refresh}:{catalog:FlowCatalog;uid:number;refresh:()=>void}) {
  const [selected,setSelected]=useState<number|null>(null);
  const [saved,setSaved]=useState<FlowTemplate|null>(null);
  const available=[...catalog.templates];
  if(saved&&!available.some(t=>t.id===saved.id)) available.push(saved);
  const chosen=selected===0?newTemplate:(available.find(t=>t.id===selected)??available[0]??newTemplate);
  const current=saved?.id===chosen.id && saved.version>chosen.version?saved:chosen;
  return <div className="fws-design">
    <aside className="fws-index"><div className="fws-heading"><h3>流程模板</h3><button className="fws-quiet" onClick={()=>setSelected(0)}><Plus size={15}/>新建</button></div>
      {available.map(t=><button className={'fws-selector '+(current.id===t.id?'selected':'')} key={t.id} onClick={()=>setSelected(t.id)}>
        <GitBranch size={16}/><span>{t.name}</span><small>v{t.version}</small></button>)}
    </aside>
    <Editor key={current.id+':'+current.version} template={current} roles={catalog.roles} uid={uid} saved={v=>{setSaved(v);setSelected(v.id);refresh();}}/>
  </div>;
}
function Editor({template,roles,uid,saved}:{template:FlowTemplate;roles:FlowCatalog['roles'];uid:number;saved:(t:FlowTemplate)=>void}) {
  const key='plm-flow-editor:'+uid+':'+template.id+':'+template.version;
  const [form,setForm]=useState<EditorData>(()=>draftRead(key,{name:template.name,nodes:template.nodes}));
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const {toast}=useToast();
  const focusNew=useRef(false);
  const root=useRef<HTMLElement>(null);
  useEffect(()=>{draftWrite(key,form);if(focusNew.current){const inputs=root.current?.querySelectorAll<HTMLInputElement>('.fws-node-name');inputs?.item(inputs.length-1)?.focus();focusNew.current=false;}},[key,form]);
  const mutate=(nodes:FlowNode[])=>setForm(f=>({...f,nodes}));
  const changeNode=(i:number,patch:Partial<FlowNode>)=>mutate(form.nodes.map((n,k)=>k===i?{...n,...patch}:n));
  const move=(i:number,d:number)=>{
    const next=[...form.nodes];[next[i],next[i+d]]=[next[i+d],next[i]];mutate(next);
  };
  async function publish(copy=false) {
    if(busy) return;
    if(!form.name.trim() || form.nodes.some(n=>!n.name.trim()||!n.roleCode) || (template.kind==='custom'&&!form.nodes.length)) {
      setError('请填写流程名称，并为每个审批节点填写名称、选择岗位。自定义流程至少需要一个节点。');return;
    }
    setBusy(true);setError('');
    try {
      const body={name:form.name.trim()+(copy?'（副本）':''),nodes:form.nodes.map(n=>({...n,name:n.name.trim()}))};
      const t=template.id&&!copy?await api.put<FlowTemplate>(base+'/templates/'+template.id,{...body,expectedVersion:template.version}):
        await api.post<FlowTemplate>(base+'/templates',body);
      draftWrite(key,null);toast('已发布流程 v'+t.version);saved(t);
    } catch(e) {setError(errorText(e));} finally {setBusy(false);}
  }
  const start=template.fixedSteps[0]??'申请人发起';
  const tail=template.fixedSteps.length?template.fixedSteps.slice(1):['流程结束'];
  const locked=(label:string,i:number)=><li className="fws-fixed" key={i}><span className="fws-pin"><LockKeyhole size={13}/></span><strong>{label}</strong><small>固定步骤</small></li>;
  return <section ref={root} className="fws-editor"><header className="fws-heading"><div><h3>{template.id?template.name:'新建流程'}</h3><small>{template.id?'已发布 v'+template.version+' · 修改对新申请生效':'自定义顺序审批'}</small></div>
    <div className="fws-toolbar">{template.id>0&&template.kind==='custom'&&<button disabled={busy} onClick={()=>publish(true)}>另存为新流程</button>}
    <button className="fws-primary" disabled={busy} onClick={()=>publish()}>{busy?'正在保存…':'发布模板'}</button></div></header>
    {error&&<div role="alert" className="fws-alert">{error}</div>}
    <label className="fws-field">流程名称<input aria-label="流程名称" value={form.name} maxLength={100} onChange={e=>setForm({...form,name:e.target.value})}/></label>
    <ol className="fws-path">{locked(start,-1)}
      {form.nodes.map((n,i)=><li className="fws-config" key={i}><span className="fws-pin">{i+1}</span>
        <div className="fws-node-fields"><label>节点名称<input className="fws-node-name" aria-label={'第'+(i+1)+'个节点名称'} value={n.name} maxLength={80} placeholder="如 工艺复核" onChange={e=>changeNode(i,{name:e.target.value})}/></label>
        <label>办理岗位<select value={n.roleCode} aria-label={'第'+(i+1)+'个节点办理岗位'} onChange={e=>changeNode(i,{roleCode:e.target.value})}><option value="">选择岗位</option>{roles.map(r=><option key={r.code} value={r.code}>{r.name}</option>)}</select></label></div>
        <div className="fws-arrows"><button title="上移节点" aria-label="上移节点" disabled={!i} onClick={()=>move(i,-1)}><ArrowUp size={15}/></button><button title="下移节点" aria-label="下移节点" disabled={i===form.nodes.length-1} onClick={()=>move(i,1)}><ArrowDown size={15}/></button><button title="移除节点" aria-label="移除节点" onClick={()=>mutate(form.nodes.filter((_,k)=>i!==k))}><Trash2 size={14}/></button></div>
      </li>)}
      <li className="fws-add"><button disabled={form.nodes.length>=24} onClick={()=>{focusNew.current=true;mutate([...form.nodes,{name:'',roleCode:''}]);}}><Plus size={15}/>添加审批节点</button></li>
      {tail.map(locked)}
    </ol>
  </section>;
}
function StartFlow({catalog,uid,refresh}:{catalog:FlowCatalog;uid:number;refresh:()=>void}) {
  const templates=catalog.templates.filter(t=>t.kind==='custom');
  const key='plm-flow-application:'+uid;
  const [data,setData]=useState(()=>draftRead(key,{templateId:0,title:'',note:''}));
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[receipt,setReceipt]=useState<FlowInstance|null>(null);
  const {toast}=useToast();
  const chosen=templates.find(t=>t.id===data.templateId)??templates[0];
  useEffect(()=>{draftWrite(key,data);},[key,data]);
  if (!chosen) return <div className="fws-empty"><GitBranch size={17}/><span>暂无自定义流程。管理员发布模板后可在这里发起。</span></div>;
  async function submit() {
    if(busy || !chosen || !data.title.trim()) return;
    setBusy(true);setError('');
    try {
      const result=await api.post<FlowInstance>(base+'/instances',{templateId:chosen.id,title:data.title.trim(),note:data.note});
      setReceipt(result);setData({...data,title:'',note:''});toast('申请已提交');refresh();notifyReleaseChanged();
    }catch(e){setError(errorText(e));}finally{setBusy(false);}
  }
  if(receipt) return <section className="fws-box"><div className="fws-heading"><h3>申请已提交</h3><button onClick={()=>setReceipt(null)}>继续发起</button></div><Timeline item={receipt} roles={catalog.roles}/></section>;
  return <section className="fws-box"><div className="fws-heading"><h3><FilePlus2 size={16}/>自定义流程</h3></div>
    <label className="fws-field">流程模板<select value={chosen.id} onChange={e=>setData({...data,templateId:Number(e.target.value)})}>{templates.map(t=><option key={t.id} value={t.id}>{t.name} · v{t.version}</option>)}</select></label>
    <div className="fws-chain">{chosen.nodes.map((n,i)=><span key={i}>{i>0&&<ChevronRight size={13}/>} {n.name}</span>)}</div>
    <label className="fws-field">申请事项<input value={data.title} maxLength={160} onChange={e=>setData({...data,title:e.target.value})}/></label>
    <label className="fws-field">补充说明（选填）<textarea rows={2} maxLength={1500} value={data.note} onChange={e=>setData({...data,note:e.target.value})}/></label>
    {error&&<div role="alert" className="fws-alert">{error}</div>}
    <button className="fws-primary" disabled={busy||!data.title.trim()} onClick={submit}>提交申请</button>
  </section>;
}
function InstanceList({items,roles,tasks,refresh}:{items:FlowInstance[];roles:FlowCatalog['roles'];tasks:boolean;refresh:()=>void}) {
  const [selected,setSelected]=useState<number|null>(null);
  const [comment,setComment]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const {toast}=useToast();
  const current=items.find(i=>i.id===selected)??items[0];
  useEffect(()=>{setComment('');setError('');},[current?.id]);
  async function act(decision:'approve'|'return') {
    if (!current||busy) return;
    if (decision==='return'&&comment.trim().length<2){setError('请填写退回原因（至少两个字）。');return;}
    setBusy(true);setError('');
    try {
      await api.post(base+'/instances/'+current.id+'/decision',{decision,comment,expectedStep:current.currentStep});
      toast(decision==='approve'?'节点已通过':'已退回申请人');setComment('');refresh();notifyReleaseChanged();
    }catch(e){setError(errorText(e));}finally{setBusy(false);}
  }
  if(!items.length) return <section className="fws-box"><div className="fws-heading"><h3>{tasks?'流程节点签核':'自定义流程与加签进度'}</h3>
    <button title="刷新流程" aria-label="刷新流程" onClick={refresh}><RefreshCw size={14}/></button></div>
    <p className="fws-empty" role="status">{tasks?'当前没有待你签核的流程节点。':'暂无自定义申请或物料加签记录。'}</p></section>;
  return <section className="fws-box"><div className="fws-heading"><h3>{tasks?'待我签核':'自定义流程与加签进度'} <small>{items.length}</small></h3>
    <button title="刷新流程" aria-label="刷新流程" onClick={refresh}><RefreshCw size={14}/></button></div>
    <div className="fws-instances"><div className="fws-rows">{items.map(i=><button key={i.id} className={'fws-selector '+(current.id===i.id?'selected':'')} onClick={()=>setSelected(i.id)}><span><strong>{i.title}</strong><small>{i.templateName} · {i.applicantName}</small></span><span className="fws-status">{statusText(i)}</span></button>)}</div>
    <div className="fws-inspect"><Timeline item={current} roles={roles}/>
      {tasks&&<div className="fws-actions"><label className="fws-field">处理意见<textarea aria-label="处理意见" rows={2} maxLength={500} value={comment} onChange={e=>setComment(e.target.value)}/></label>
        {error&&<div role="alert" className="fws-alert">{error}</div>}
        <button className="fws-primary" disabled={busy} onClick={()=>act('approve')}>同意并流转</button><button disabled={busy} onClick={()=>act('return')}>退回申请人</button></div>}
    </div></div></section>;
}
function Timeline({item,roles}:{item:FlowInstance;roles:FlowCatalog['roles']}) {
  const last=item.events.at(-1);
  return <div className="fws-timeline"><h4>{item.title}</h4><small>{item.templateName} · v{item.templateVersion} · {item.applicantName}发起</small>
    {item.note&&<p>{item.note}</p>}
    <ol className="fws-path"><li><span className="fws-pin done"><Check size={13}/></span><strong>已提交</strong><small>{time(item.createdAt)}</small></li>
      {item.nodes.map((n,i)=>{
        const event=item.events.find(e=>e.step===i), active=item.status==='pending'&&item.currentStep===i;
        const role=roles.find(r=>r.code===n.roleCode)?.name??n.roleCode;
        return <li className={active?'active':''} key={i}><span className={'fws-pin '+(event?'done':'')}>{event?<Check size={13}/>:<Circle size={9}/>}</span>
          <div><strong>{n.name}</strong> <small>{role}</small><div className="fws-fact">{event?((event.action==='return'?'已退回 · ':'已通过 · ')+event.actorName+' · '+time(event.at)):(active?'等待办理':item.status==='returned'?'本次未执行':'待前序完成')}</div>{event?.comment&&<p>{event.comment}</p>}</div></li>;
      })}</ol>
    {item.status==='approved'&&item.businessId&&<small>加签已完成，进入原业务审批。</small>}
    {last?.action==='return'&&<small>{item.businessId?'请按意见补充物料后，在原申请重新提交。':'本次申请已退回，可在发起流程中按意见提交新申请。'}</small>}
  </div>;
}
