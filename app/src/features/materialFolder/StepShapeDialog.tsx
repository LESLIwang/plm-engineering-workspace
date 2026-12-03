import {useEffect,useState} from 'react';
import {Button,Modal} from '../../components/ui';
type Props={feedbackSource?:string;name:string;base:string;canDownload:boolean;onClose:()=>void;onDownload:()=>void;onInteractive:()=>void};
function describeCoverage(header:string|null) {
  if(!header)return '覆盖范围未核实。';
  try {
    const info=JSON.parse(header);
    const counts=[info.sourcePartCount,info.meshPartCount,info.proxyPartCount,info.omittedPartCount];
    if(!counts.every(n=>Number.isSafeInteger(n)&&n>=0)||typeof info.sourcePartCountExact!=='boolean')return '覆盖范围未核实。';
    const partial=info.coverage==='partial'||!info.sourcePartCountExact||info.omittedPartCount>0;
    const label=partial?'部分预览':info.proxyPartCount?'简化总览':'完整外形';
    const total=info.sourcePartCountExact?'共 '+info.sourcePartCount+' 件':'已识别至少 '+info.sourcePartCount+' 件';
    const omitted=info.omittedPartCount?'，'+info.omittedPartCount+' 件已识别但未展示':'';
    const unknown=info.sourcePartCountExact?'':'；深层实体数量未知';
    const next=partial?'。可从 BOM 打开子组件附件查看细节。':'。';
    return label+' · '+total+'，'+info.meshPartCount+' 件真实外形，'+info.proxyPartCount+' 件外框'+omitted+unknown+next;
  } catch {return '覆盖范围未核实。';}
}
export default function StepShapeDialog({feedbackSource,name,base,canDownload,onClose,onDownload,onInteractive}:Props){
  const [view,setView]=useState<'iso'|'side'|null>(null),[attempt,retry]=useState(0);
  const [url,setUrl]=useState(''),[error,setError]=useState(''),[status,setStatus]=useState('');
  const [canRetry,setCanRetry]=useState(true),[coverage,setCoverage]=useState('');
  useEffect(()=>{
    if(!view)return;
    const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined,alive=true;
    setError('');setUrl('');setCoverage('');setCanRetry(true);setStatus('正在读取外形…');
    const end=Date.now()+55000;
    async function poll(){
      try{
        const response=await fetch(base+'/'+view,{signal:controller.signal,cache:'no-store'});
        if(!alive)return;
        if(response.status===202){
          if(Date.now()>end)throw Error('队列等待较久，请稍后重新查看。');
          setStatus('正在生成外形，完成后会自动显示。');timer=setTimeout(poll,900);return;
        }
        if(!response.ok){
          const body=await response.json().catch(()=>null);
          if(!alive)return;
          const fixed=response.status===413||['STEP_INVALID','STEP_GEOMETRY_LIMIT'].includes(body?.code);
          setCanRetry(!fixed&&![401,403,404].includes(response.status));
          throw Error(body?.detail||body?.error?.detail||body?.title||'读取外形失败，请稍后重试。');
        }
        const blob=await response.blob();if(!alive)return;
        if(!blob.type.startsWith('image/webp'))throw Error('未收到外形图，请重新打开。');
        // The original fetch has already checked the attachment permission; render only its derived WebP.
        const dataUrl=await new Promise<string>((resolve,reject)=>{
          const reader=new FileReader();
          reader.onload=()=>resolve(String(reader.result));
          reader.onerror=()=>reject(Error('外形图片读取失败，请重试。'));
          reader.readAsDataURL(blob);
        });
        if(alive){setUrl(dataUrl);setCoverage(describeCoverage(response.headers.get('X-PLM-Shape-Coverage')));setStatus('');}
      }catch(e){if(alive){setStatus('');setError(e instanceof Error?e.message:'读取失败，请重试。');}}
    }
    void poll();
    return ()=>{alive=false;controller.abort();clearTimeout(timer);};
  },[base,view,attempt]);
  function select(next:'iso'|'side'){if(view===next)return;setUrl('');setError('');setView(next);}
  return <Modal feedbackObject={feedbackSource} open portal wide title={name} description="STEP 工程附件" onClose={onClose}
    footer={<>{canDownload&&<Button size="sm" variant="secondary" onClick={onDownload}>下载原件</Button>}<Button size="sm" onClick={onClose}>关闭</Button></>}>
    <div style={{display:'flex',gap:8,alignItems:'center',flexWrap:'wrap'}}>
      <Button size="sm" variant={view==='iso'?'primary':'secondary'} onClick={()=>select('iso')}>{view?'等轴视图':'查看外形'}</Button>
      {view&&(!error||canRetry)&&<Button size="sm" variant={view==='side'?'primary':'secondary'} onClick={()=>select('side')}>侧视图</Button>}
      <Button size="sm" variant="secondary" onClick={onInteractive}>交互预览</Button>
    </div>
    {!view&&<p>查看外形可快速辨认组件；需要旋转、缩放时选择交互预览。</p>}
    {status&&<p role="status">{status}</p>}
    {error&&<div role="alert"><p>{error}</p>{canRetry&&<Button size="sm" onClick={()=>retry(n=>n+1)}>重试</Button>}</div>}
    {url&&<figure style={{margin:'12px 0 0'}}><img style={{maxWidth:'100%',height:'auto',display:'block'}} src={url} alt={name+(view==='iso'?'等轴外形':'侧视外形')} onError={()=>{setUrl('');setError('外形图片未能显示，请重试。');}}/>
      <figcaption><strong>{coverage}</strong><br/>{view==='iso'?'等轴视图':'侧视图'} · 仅供辨认外形</figcaption></figure>}
  </Modal>;
}
