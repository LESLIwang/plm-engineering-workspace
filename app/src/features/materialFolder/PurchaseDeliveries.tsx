import {useState} from 'react';
import {api} from '../../api';
import {Button,Modal} from '../../components/ui';

type Row={id:string;createdAt:string;operator:string};
type RecordView=Row&{parts:{revisionId:number;code:string;name:string;version:string;maturity:string|null;erp:string|null;usage:string}[]; lines:{parent:number;child:number;qty:number;unit:string;position:string|null}[];files:{path:string;bytes:number;sha256:string}[]};

export function PurchaseDeliveries({route}:{route:string}) {
  const [open,setOpen]=useState(false),[rows,setRows]=useState<Row[]>([]),[page,setPage]=useState(1);
  const [delta,setDelta]=useState<RecordView|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
  async function load(p:number,id?:string) {
    setOpen(true);setBusy(true);setError('');
    try {
      if(id) setDelta(await api.get<RecordView>(route+'?receipt='+encodeURIComponent(id)));
      else {setDelta(null);setRows(await api.get<Row[]>(route+'?page='+p));setPage(p);}
    }catch(e){setError(e instanceof Error?e.message:'交付记录读取失败');}
    finally {setBusy(false);}
  }
  const names=new Map(delta?.parts.map(p=>[p.revisionId,p.code+'/'+p.version])??[]);
  return <><Button variant="secondary" size="sm" onClick={()=>void load(1)} disabled={busy}>交付记录</Button>
    <Modal portal wide open={open} onClose={()=>setOpen(false)} title="采购资料交付记录" description="按导出当时的版本、ERP 用途码和文件摘要留存；记录自本功能启用起生成。">
      {error?<p role="alert">{error}</p>:busy?<p>正在读取…</p>:delta?<><Button size="sm" onClick={()=>void load(page)}>返回记录</Button>
        <p>{new Date(delta.createdAt).toLocaleString()} · {delta.operator} · {delta.id}</p>
        <h4>交付时的物料</h4><table className="wb-home-table"><thead><tr><th>物料 / 版本 / 成熟度</th><th>名称</th><th>当时 ERP 码</th><th>用途</th></tr></thead><tbody>
          {delta.parts.map(p=><tr key={p.revisionId}><td>{p.code} / {p.version} {p.maturity}</td><td>{p.name}</td><td>{p.erp||'当时未绑定'}</td><td>{p.usage}</td></tr>)}</tbody></table>
        {delta.lines.length>0&&<><h4>交付时的 BOM</h4><ul>{delta.lines.map((l,i)=><li key={i}>{names.get(l.parent)} → {names.get(l.child)} · {l.qty} {l.unit}{l.position?' · 位号 '+l.position:''}</li>)}</ul></>}
        <h4>已交付文件</h4>{delta.files.map(f=><details key={f.path}><summary>{f.path} · {f.bytes} 字节</summary><code style={{overflowWrap:'anywhere'}}>SHA-256 {f.sha256}</code></details>)}</>:<>
        {rows.length?rows.map(r=><p key={r.id}><Button size="sm" onClick={()=>void load(page,r.id)}>查看清单</Button> {new Date(r.createdAt).toLocaleString()} · {r.operator}</p>):<p>本页没有交付记录。</p>}
        {(page>1||rows.length===20)&&<><Button disabled={page===1} size="sm" onClick={()=>void load(page-1)}>上一页</Button><Button disabled={rows.length<20} size="sm" onClick={()=>void load(page+1)}>下一页</Button></>}</>}
    </Modal></>;
}
