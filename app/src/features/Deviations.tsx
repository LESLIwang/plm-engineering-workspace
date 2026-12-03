import { type FormEvent, useState } from 'react';
import { ClipboardCheck, Plus, Route } from 'lucide-react';
import type { BomVersion, BomVersionDetail, Deviation, Ecn, TrialBatch } from '../../shared/types';
import { api, formatDate, today } from '../api';
import { useApi } from '../hooks';
import { Badge, Button, DataTable, Field, Input, Modal, PageHeader, SearchInput, Select, Textarea, Toolbar } from '../components/ui';
import { AsyncBoundary, useAction } from './common';

const routes: Record<Deviation['deviationType'], string> = { '特采': '技术域 + 采购', '让步接收': '质量 + 技术域', '手工工序': 'NPI + 交付PM', '临时替代': '技术域 + NPI' };
const initial = { batchId: '', bomVersionId: '', snapshotLineId: '', deviationType: '特采' as Deviation['deviationType'], content: '', reason: '', qty: '1', approvers: routes['特采'], status: '已登记' as '已登记' | '试产中', remark: '' };

export default function DeviationsPage() {
  const deviations = useApi<Deviation[]>('/deviations');
  const batches = useApi<TrialBatch[]>('/batches');
  const boms = useApi<BomVersion[]>('/bom-versions');
  const ecns = useApi<Ecn[]>('/ecns');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('全部状态');
  const [createOpen, setCreateOpen] = useState(false);
  const [form, setForm] = useState(initial);
  const version = useApi<BomVersionDetail>(createOpen && form.bomVersionId ? `/bom-versions/${form.bomVersionId}` : null);
  const [disposeRow, setDisposeRow] = useState<Deviation | null>(null);
  const [disposeForm, setDisposeForm] = useState({ disposition: '回退' as NonNullable<Deviation['disposition']>, linkEcn: '', expiryDate: today(), remark: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const { pending, run } = useAction();
  const filtered = (deviations.data ?? []).filter(row => (!query || [row.deviationNo, row.batchNo, row.packageNo, row.fmNo, row.materialName, row.content].join(' ').toLowerCase().includes(query.toLowerCase())) && (status === '全部状态' || row.status === status));
  const selectedBatch = batches.data?.find(item => item.id === Number(form.batchId));
  const availableBoms = boms.data?.filter(item => item.status === '已发布' && (!selectedBatch || item.productId === selectedBatch.productId)) ?? [];

  function changeType(type: Deviation['deviationType']) { setForm({ ...form, deviationType: type, approvers: routes[type] }); }
  async function create(event: FormEvent) {
    event.preventDefault(); const next: Record<string, string> = {};
    if (!form.batchId) next.batchId = '请选择试产批次';
    if (!form.bomVersionId) next.bomVersionId = '请选择已发布快照';
    if (!form.snapshotLineId) next.snapshotLineId = '请选择快照行';
    if (!form.content.trim()) next.content = '请输入偏离内容';
    if (!form.reason.trim()) next.reason = '请输入偏离原因';
    if (Number(form.qty) <= 0) next.qty = '数量必须大于 0';
    if (!form.approvers.trim()) next.approvers = '请按路由填写审批人';
    setErrors(next); if (Object.keys(next).length) return;
    const payload = { ...form, batchId: Number(form.batchId), bomVersionId: Number(form.bomVersionId), snapshotLineId: Number(form.snapshotLineId), qty: Number(form.qty) };
    const ok = await run(() => api.post('/deviations', payload), '试产偏离已登记', deviations.reload);
    if (ok) { setCreateOpen(false); setForm(initial); }
  }
  function openDispose(row: Deviation) { setErrors({}); setDisposeRow(row); setDisposeForm({ disposition: '回退', linkEcn: row.linkEcn ?? '', expiryDate: row.expiryDate ?? today(), remark: row.remark ?? '' }); }
  async function dispose() {
    if (!disposeRow) return;
    if (disposeForm.disposition === '纳入正式清单' && !disposeForm.linkEcn) { setErrors({ linkEcn: '纳入正式清单必须关联 ECN' }); return; }
    if (disposeForm.disposition === '继续临时' && !disposeForm.expiryDate) { setErrors({ expiryDate: '继续临时必须填写到期日' }); return; }
    const ok = await run(() => api.post(`/deviations/${disposeRow.id}/disposition`, disposeForm), '偏离处置结论已登记', deviations.reload);
    if (ok) setDisposeRow(null);
  }

  return <>
    <PageHeader eyebrow="试产管理" title="试产偏离" description="先登记后执行；只引用已发布快照行，不静默修改工程清单。" actions={<Button onClick={() => { setErrors({}); setCreateOpen(true); }}><Plus size={16} />新建偏离</Button>} />
    <Toolbar><SearchInput value={query} onChange={setQuery} placeholder="搜索偏离单、批次、快照或物料" /><Select className="filter-select" value={status} onChange={event => setStatus(event.target.value)}>{['全部状态', '已登记', '试产中', '已处置', '已失效'].map(item => <option key={item}>{item}</option>)}</Select><div className="toolbar-spacer" /><span className="muted" style={{ fontSize: 11 }}>{filtered.length} 条偏离</span></Toolbar>
    <AsyncBoundary loading={deviations.loading} error={deviations.error} retry={() => void deviations.reload()}><DataTable rows={filtered} rowKey={row => row.id} columns={[
      { key: 'no', title: '偏离单 / 类型', render: row => <span className="cell-main mono">{row.deviationNo}<span className="cell-sub">{row.deviationType} · {row.batchNo}</span></span> },
      { key: 'material', title: '快照物料', render: row => <span className="cell-main">{row.fmNo || `LINE-${row.snapshotLineId}`}<span className="cell-sub">{row.materialName}</span></span> },
      { key: 'package', title: '发布快照', render: row => <span className="mono">{row.packageNo}<span className="cell-sub">行 {row.snapshotLineId}</span></span> },
      { key: 'content', title: '偏离内容 / 数量', render: row => <span>{row.content}<span className="cell-sub">数量 {row.qty} · {row.approvers}</span></span> },
      { key: 'expiry', title: '到期日', render: row => formatDate(row.expiryDate) },
      { key: 'disposition', title: '处置结论', render: row => row.disposition ? <span>{row.disposition}<span className="cell-sub">{row.linkEcn || '—'}</span></span> : <span className="muted">待处置</span> },
      { key: 'status', title: '状态', render: row => <Badge>{row.status}</Badge> },
      { key: 'action', title: '操作', render: row => !row.disposition && row.status !== '已失效' ? <Button size="sm" onClick={() => openDispose(row)}><ClipboardCheck size={13} />处置</Button> : null },
    ]} /></AsyncBoundary>

    <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="登记试产偏离" description="批次、清单产品和快照行必须一致；审批人按四类路由填写。" wide footer={<><Button variant="secondary" onClick={() => setCreateOpen(false)}>取消</Button><Button loading={pending} onClick={() => document.getElementById('deviation-create-submit')?.click()}>登记偏离</Button></>}><form className="form-grid" onSubmit={create}>
      <Field label="试产批次" required error={errors.batchId}><Select value={form.batchId} onChange={event => setForm({ ...form, batchId: event.target.value, bomVersionId: '', snapshotLineId: '' })}><option value="">选择批次</option>{batches.data?.filter(item => item.batchStatus !== '已关闭').map(item => <option key={item.id} value={item.id}>{item.batchNo} · {item.productName}</option>)}</Select></Field>
      <Field label="已发布清单快照" required error={errors.bomVersionId}><Select value={form.bomVersionId} onChange={event => setForm({ ...form, bomVersionId: event.target.value, snapshotLineId: '' })}><option value="">选择发布包</option>{availableBoms.map(item => <option key={item.id} value={item.id}>{item.productCode} · {item.version} · {item.packageNo}</option>)}</Select></Field>
      <div className="span-2"><Field label="不可变快照行" required error={errors.snapshotLineId} hint={version.loading ? '正在读取快照行…' : '此处不是动态 BOM 工作区行'}><Select value={form.snapshotLineId} onChange={event => setForm({ ...form, snapshotLineId: event.target.value })}><option value="">选择快照行</option>{version.data?.snapshotLines.map(line => <option key={line.id} value={line.id}>#{line.id} · {line.fmNo} · {line.materialName} · {line.qty} {line.unit}</option>)}</Select></Field></div>
      <Field label="偏离类型" required><Select value={form.deviationType} onChange={event => changeType(event.target.value as Deviation['deviationType'])}>{Object.keys(routes).map(item => <option key={item}>{item}</option>)}</Select></Field>
      <Field label="数量" required error={errors.qty}><Input type="number" min="0.0001" step="any" value={form.qty} onChange={event => setForm({ ...form, qty: event.target.value })} /></Field>
      <div className="span-2 route-hint"><Route size={15} style={{ verticalAlign: 'middle', marginRight: 7 }} /><strong>{form.deviationType}</strong> 审批路由：{routes[form.deviationType]}。请填写实际审批人并保留角色名。</div>
      <div className="span-2"><Field label="审批人" required error={errors.approvers}><Input value={form.approvers} onChange={event => setForm({ ...form, approvers: event.target.value })} /></Field></div>
      <div className="span-2"><Field label="偏离内容" required error={errors.content}><Textarea value={form.content} onChange={event => setForm({ ...form, content: event.target.value })} /></Field></div>
      <div className="span-2"><Field label="偏离原因" required error={errors.reason}><Textarea value={form.reason} onChange={event => setForm({ ...form, reason: event.target.value })} /></Field></div>
      <Field label="条目状态" required><Select value={form.status} onChange={event => setForm({ ...form, status: event.target.value as '已登记' | '试产中' })}><option>已登记</option><option>试产中</option></Select></Field>
      <div className="span-2"><Field label="备注"><Textarea value={form.remark} onChange={event => setForm({ ...form, remark: event.target.value })} /></Field></div><button id="deviation-create-submit" type="submit" hidden />
    </form></Modal>
    <Modal open={disposeRow !== null} onClose={() => setDisposeRow(null)} title="登记偏离处置" description="纳入正式清单必须关联 ECN；继续临时必须设置到期日。" footer={<><Button variant="secondary" onClick={() => setDisposeRow(null)}>取消</Button><Button loading={pending} onClick={() => void dispose()}>保存处置结论</Button></>}><div className="form-grid"><Field label="处置结论" required><Select value={disposeForm.disposition} onChange={event => setDisposeForm({ ...disposeForm, disposition: event.target.value as NonNullable<Deviation['disposition']> })}>{['纳入正式清单', '回退', '继续临时'].map(item => <option key={item}>{item}</option>)}</Select></Field>{disposeForm.disposition === '纳入正式清单' && <Field label="关联 ECN" required error={errors.linkEcn}><Select value={disposeForm.linkEcn} onChange={event => setDisposeForm({ ...disposeForm, linkEcn: event.target.value })}><option value="">选择变更单</option>{ecns.data?.map(item => <option key={item.id} value={item.ecnNo}>{item.ecnNo} · {item.content}</option>)}</Select></Field>}{disposeForm.disposition === '继续临时' && <Field label="到期日" required error={errors.expiryDate}><Input type="date" value={disposeForm.expiryDate} onChange={event => setDisposeForm({ ...disposeForm, expiryDate: event.target.value })} /></Field>}<div className="span-2"><Field label="处置备注"><Textarea value={disposeForm.remark} onChange={event => setDisposeForm({ ...disposeForm, remark: event.target.value })} /></Field></div></div></Modal>
  </>;
}
