import { AlertTriangle, ArrowRight, Boxes, CalendarCheck, ClipboardList, FileCheck2, GitBranch, PackageCheck, Send } from 'lucide-react';
import type { Dashboard } from '../../shared/types';
import { useApi } from '../hooks';
import { formatDate } from '../api';
import { Badge, Button, DataTable, LinkButton, SectionTitle } from '../components/ui';
import { navigate } from '../components/Layout';
import { AsyncBoundary } from './common';

const metricConfig = [
  { key: 'materials', label: '功能物料', note: 'FM 主档', icon: Boxes },
  { key: 'releasedBoms', label: '已发布清单', note: '受控基线', icon: FileCheck2 },
  { key: 'pendingSwitches', label: '待处理切换', note: '审批与执行', icon: GitBranch },
  { key: 'pendingReleases', label: '待闭环发放', note: '确认与催办', icon: Send },
  { key: 'openEcns', label: '进行中变更', note: 'ECN 流程', icon: ClipboardList },
  { key: 'openDeviations', label: '待处置偏离', note: '试产记录', icon: AlertTriangle },
] as const;

export default function DashboardPage() {
  const { data, loading, error, reload } = useApi<Dashboard>('/dashboard');
  return <>
    <header className="page-header"><div><div className="eyebrow">工程受控</div><h1>今天，从受控开始。</h1><p>工程数据、关键门禁与待办事项，都在同一个工作区。</p></div><div className="page-actions"><Button variant="secondary" onClick={() => navigate('/material-v2')}><Boxes size={16} />物料库</Button><Button onClick={() => navigate('/material-v2')}><PackageCheck size={16} />物料库</Button></div></header>
    <AsyncBoundary loading={loading} error={error} retry={() => void reload()}>{data && <>
      <section className="metrics-grid">{metricConfig.map(item => { const Icon = item.icon; return <div className="metric-card" key={item.key}><div className="metric-label">{item.label}<Icon size={15} /></div><div className="metric-value">{data.metrics[item.key].toLocaleString()}</div><div className="metric-note">{item.note}</div></div>; })}</section>
      <div className="dashboard-grid">
        <div style={{ display: 'grid', gap: 18, alignContent: 'start' }}>
          <section className="card panel"><SectionTitle title="优先待办" description="按业务紧迫度排序，点击可直达处理页面" action={<Badge tone="orange">{data.urgentItems.length} 项</Badge>} /><div className="priority-list">{data.urgentItems.length ? data.urgentItems.map(item => <button className="priority-item" key={item.id} onClick={() => navigate(item.link)} style={{ borderLeft: 0, borderRight: 0, borderTop: 0, background: 'transparent', textAlign: 'left', width: '100%' }}><span className={`priority-marker ${item.severity === '中' ? 'medium' : item.severity === '低' ? 'low' : ''}`}>{item.severity}</span><span className="priority-copy"><strong>{item.title}</strong><span>{item.type} · {item.detail}</span></span><ArrowRight size={15} color="#9aa39e" /></button>) : <div className="empty-state"><FileCheck2 size={24} /><h3>待办已清空</h3><p>当前没有需要优先处理的异常。</p></div>}</div></section>
          <section className="card panel"><SectionTitle title="最近清单版本（旧）" description="产品级清单已退役，结构改在物料库的料号对象里查看" action={<LinkButton onClick={() => navigate('/materials')}>去物料库</LinkButton>} /><DataTable compact rows={data.recentBoms} rowKey={row => row.id} onRowClick={row => navigate(`/boms?id=${row.id}`)} columns={[
            { key: 'product', title: '产品 / 清单', render: row => <span className="cell-main">{row.productName || row.productCode}<span className="cell-sub mono">{row.code}</span></span> },
            { key: 'version', title: '版本', render: row => <span className="mono">{row.version}</span> },
            { key: 'status', title: '状态', render: row => <Badge>{row.status}</Badge> },
            { key: 'date', title: '更新时间', render: row => <span className="muted nowrap">{formatDate(row.updatedAt)}</span> },
          ]} /></section>
        </div>
        <div style={{ display: 'grid', gap: 18, alignContent: 'start' }}>
          <section className="card panel"><SectionTitle title="版本受控率" description="工程对象进入受控流程的比例" /><div className="rate-list">{data.controlRate.map(item => <div className="rate-row" key={item.label}><span>{item.label}</span><div className="rate-track"><div className="rate-fill" style={{ width: `${Math.min(100, Math.max(0, item.value))}%` }} /></div><span className="rate-value">{item.value}%</span></div>)}</div></section>
          <section className="card panel"><SectionTitle title="本周核对进度" description="七项例行检查的实时异常统计" /><div className="weekly-strip">{data.weekly.map(item => <div className="weekly-item" key={item.label}><strong>{item.value}<span style={{ display: 'inline', fontSize: 11 }}> / {item.total}</span></strong><span>{item.label}</span></div>)}</div></section>
        </div>
      </div>
      <section className="dashboard-banner"><div><h2>周五例行核对</h2><p>集中处理切换、发放、偏离与版本异常，并下载全库离线备份。</p></div><Button onClick={() => navigate('/friday')}><CalendarCheck size={16} />进入核对清单</Button></section>
    </>}</AsyncBoundary>
  </>;
}
