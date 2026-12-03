import { useState } from 'react';
import { Archive, ArrowUpRight, CheckCircle2, Download, ShieldCheck } from 'lucide-react';
import type { FridayCheck } from '../../shared/types';
import { download, today } from '../api';
import { useApi } from '../hooks';
import { Badge, Button, PageHeader } from '../components/ui';
import { navigate } from '../components/Layout';
import { AsyncBoundary, useAction } from './common';
import { useAuth } from '../auth';

export default function FridayPage() {
  const checks = useApi<FridayCheck[]>('/checks/friday');
  const { pending, run } = useAction();
  const { user } = useAuth();
  const canExport = Boolean(user?.isAdmin || user?.permissions.includes('system.backup'));
  const [downloaded, setDownloaded] = useState(false);
  const exceptions = checks.data?.filter(item => item.status === '待处理').reduce((sum, item) => sum + item.count, 0) ?? 0;
  async function backup() {
    const ok = await run(() => download('/backup', `PLM业务数据导出_${today()}.xlsx`), '业务数据导出已下载（非恢复备份）');
    if (ok) setDownloaded(true);
  }
  return <>
    <PageHeader eyebrow="每周受控核对" title="周五例行核对" description="用同一组实时数据完成七项检查，异常可直达原业务页面处理。" actions={canExport && <Button onClick={() => void backup()} loading={pending}><Download size={16} />导出业务数据</Button>} />
    <div className="summary-strip"><span>待处理异常<strong>{exceptions}</strong></span><span>核对项目<strong>{checks.data?.length ?? 7} 项</strong></span><span>备份状态<strong>{downloaded ? '本次已下载' : '待下载'}</strong></span></div>
    <AsyncBoundary loading={checks.loading} error={checks.error} retry={() => void checks.reload()}><div className="check-grid">{checks.data?.map((item, index) => <article className="check-card" key={item.id}><span className="check-number">{String(index + 1).padStart(2, '0')}</span><div className="check-content"><h3>{item.title}<Badge tone={item.status === '通过' ? 'green' : 'orange'}>{item.status}</Badge></h3><p>{item.detail}</p>{item.link && <Button variant="ghost" size="sm" className="check-action" onClick={() => navigate(item.link === '/bom-versions' ? '/boms' : item.link)}>前往处理<ArrowUpRight size={13} /></Button>}</div><span className="check-count">{item.count}</span></article>)}</div></AsyncBoundary>
    <section className="backup-card"><div><h2><Archive size={17} style={{ verticalAlign: 'middle', marginRight: 8 }} />业务数据离线导出</h2><p>Excel用于核对新旧业务数据，不含附件正文和账号会话，不能作为完整恢复包。数据库与附件全量备份请前往「数据与备份」。</p></div>{canExport && <Button onClick={() => void backup()} loading={pending}><Download size={15} />{downloaded ? '再次下载' : '立即下载'}</Button>}</section>
    <div className="notice" style={{ marginTop: 18 }}><ShieldCheck size={17} /><span>核对完成不代表异常自动关闭。请先进入异常页面完成实际业务处理，再重新读取本页；备份下载是独立的最后一项。</span></div>
    {exceptions === 0 && checks.data && <div className="notice" style={{ marginTop: 12 }}><CheckCircle2 size={17} /><span>当前七项检查均无待处理异常。完成本周备份后即可收尾。</span></div>}
  </>;
}
