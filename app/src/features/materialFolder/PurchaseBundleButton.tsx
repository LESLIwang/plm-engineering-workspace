import {PurchaseDeliveries} from './PurchaseDeliveries';
import { useAuth } from '../../auth';
import { isReadOnlyFileRole } from '../../../shared/file-role-policy';
import { useState } from 'react';
import { Download } from 'lucide-react';
import { api } from '../../api';
import { Button, Modal, useToast } from '../../components/ui';

export function PurchaseBundleButton({ materialId, revisionId, disabled }: {materialId:number;revisionId:number;disabled?:boolean}) {
  const [busy,setBusy] = useState(false);
  const [issues,setIssues]=useState<string[]>([]);
  const {toast} = useToast();
  const {user} = useAuth();
  if (isReadOnlyFileRole(user?.roleCode, user?.homeAudience)) return null;
  async function start() {
    if (busy) return;
    setBusy(true);
    try {
      const route = '/md/v2/materials/' + materialId + '/versions/' + revisionId + '/purchase-bundle';
      const summary = await api.get<{name:string;fileCount:number;issueCount:number;issues:string[]}>(route+'?summary=1');
      if(summary.issueCount){setIssues(summary.issues);return;}
      const anchor = document.createElement('a');
      anchor.href='/api'+route;
      anchor.download=summary.name;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      toast(summary.issueCount ? '采购资料 ZIP 已开始下载，包内清单列出 '+summary.issueCount+' 项需核对。' : '已开始下载 '+summary.fileCount+' 份采购资料');
    } catch (error) { toast(error instanceof Error ? error.message : '采购资料打包失败','error'); }
    finally { setBusy(false); }
  }
  return <><Button size="sm" variant="secondary" disabled={disabled||busy} loading={busy} onClick={()=>void start()}
    title="含本物料和各级子件，每个物料按 BOM 指定版本归档" data-testid="bom-purchase-zip"><Download size={13}/>下载采购资料 ZIP</Button>
    <PurchaseDeliveries key={materialId+'-'+revisionId} route={'/md/v2/materials/'+materialId+'/versions/'+revisionId+'/purchase-deliveries'}/>
    <Modal open={issues.length>0} portal onClose={()=>setIssues([])} title="采购资料待核对" description="本次未生成交付包，请处理以下文件后重新下载。"><ul>{issues.map((item,i)=><li key={i}>{item}</li>)}</ul></Modal></>;
}
