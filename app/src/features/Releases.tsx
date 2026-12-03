import { type FormEvent, useState } from 'react';
import { Check, Plus, Send } from 'lucide-react';
import type { BomVersion, Release } from '../../shared/types';
import { api, formatDate, today } from '../api';
import { useApi } from '../hooks';
import { Badge, Button, Checkbox, ConfirmDialog, DataTable, Field, Input, Modal, PageHeader, SearchInput, Select, Textarea, Toolbar } from '../components/ui';
import { AsyncBoundary, useAction } from './common';

const createInitial = { releaseType: '首次发放' as Release['releaseType'], objectType: '清单版本' as Release['objectType'], bomVersionId: '', objectCode: '', objectVersion: '', recipients: '', confidentiality: '内部' as Release['confidentiality'], effectiveDate: today(), supersedes: '', issuer: '', channel: '邮件' as NonNullable<Release['channel']>, evidence: '', recycleOld: true };
function overdue(release: Release) {
  if (release.status !== '待确认') return release.status === '已超期';
  const date = new Date(`${release.effectiveDate}T00:00:00`); let days = 0;
  while (days < 5) { date.setDate(date.getDate() + 1); if (date.getDay() !== 0 && date.getDay() !== 6) days++; }
  return date < new Date();
}

export default function ReleasesPage() {
  const releases = useApi<Release[]>('/releases');
  const boms = useApi<BomVersion[]>('/bom-versions');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('全部状态');
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState(createInitial);
  const [sendRow, setSendRow] = useState<Release | null>(null);
  const [sendForm, setSendForm] = useState({ channel: '邮件', evidence: '' });
  const [confirmRow, setConfirmRow] = useState<Release | null>(null);
  const [confirmForm, setConfirmForm] = useState({ confirmer: '', confirmedAt: today() });
  const [voidRow, setVoidRow] = useState<Release | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const { pending, run } = useAction();
  const filtered = (releases.data ?? []).filter(row => (!query || [row.releaseNo, row.objectCode, row.objectVersion, row.packageNo, row.recipients].join(' ').toLowerCase().includes(query.toLowerCase())) && (status === '全部状态' || (status === '已超期' ? overdue(row) : row.status === status)));

  function selectVersion(id: string) {
    const version = boms.data?.find(item => item.id === Number(id));
    setCreateForm({ ...createForm, bomVersionId: id, objectCode: version?.packageNo ?? '', objectVersion: version?.version ?? '' });
  }
  async function create(event: FormEvent) {
    event.preventDefault(); const next: Record<string, string> = {};
    if (createForm.objectType === '清单版本' && !createForm.bomVersionId) next.bomVersionId = '只允许选择已发布快照';
    if (!createForm.objectCode.trim()) next.objectCode = '请输入对象编号';
    if (!createForm.objectVersion.trim()) next.objectVersion = '请输入对象版本';
    if (!createForm.recipients.trim()) next.recipients = '请输入接收方';
    if (!createForm.issuer.trim()) next.issuer = '请输入发放人';
    setErrors(next); if (Object.keys(next).length) return;
    const payload = { ...createForm, bomVersionId: createForm.bomVersionId ? Number(createForm.bomVersionId) : null };
    const ok = await run(() => api.post('/releases', payload), '受控发放单已创建', releases.reload);
    if (ok) { setCreateOpen(false); setCreateForm(createInitial); }
  }
  function openSend(row: Release) { setErrors({}); setSendRow(row); setSendForm({ channel: row.channel ?? '邮件', evidence: row.evidence ?? '' }); }
  async function send() {
    if (!sendRow) return;
    if (sendForm.channel === 'IM' && !sendForm.evidence.trim()) { setErrors({ evidence: 'IM 发放必须登记消息链接或凭据' }); return; }
    const ok = await run(() => api.post(`/releases/${sendRow.id}/send`, sendForm), '发送登记已完成，等待接收确认', releases.reload);
    if (ok) setSendRow(null);
  }
  async function confirm() {
    if (!confirmRow || !confirmForm.confirmer.trim()) { setErrors({ confirmer: '请输入确认人' }); return; }
    const ok = await run(() => api.post(`/releases/${confirmRow.id}/confirm`, confirmForm), '接收确认已闭环', releases.reload);
    if (ok) setConfirmRow(null);
  }

  return <>
    <PageHeader eyebrow="发放闭环" title="受控发放" description="统一研发到供应链的单一出口；发送凭据与接收确认形成完整闭环。" actions={<Button onClick={() => { setErrors({}); setCreateOpen(true); }}><Plus size={16} />新建发放</Button>} />
    <Toolbar><SearchInput value={query} onChange={setQuery} placeholder="搜索发放单、发布包或接收方" /><Select className="filter-select" value={status} onChange={event => setStatus(event.target.value)}>{['全部状态', '待发放', '待确认', '已确认', '已超期', '已作废'].map(item => <option key={item}>{item}</option>)}</Select><div className="toolbar-spacer" /><span className="muted" style={{ fontSize: 11 }}>{filtered.length} 笔发放</span></Toolbar>
    <AsyncBoundary loading={releases.loading} error={releases.error} retry={() => void releases.reload()}><DataTable rows={filtered} rowKey={row => row.id} columns={[
      { key: 'no', title: '发放单 / 类型', render: row => <span className="cell-main mono">{row.releaseNo}<span className="cell-sub">{row.releaseType} · {row.confidentiality}</span></span> },
      { key: 'object', title: '受控对象', render: row => <span className="cell-main">{row.objectCode}<span className="cell-sub">{row.objectType} · {row.objectVersion}</span></span> },
      { key: 'package', title: '发布包', render: row => <span className="mono">{row.packageNo || '—'}</span> },
      { key: 'recipients', title: '接收方 / 通道', render: row => <span>{row.recipients}<span className="cell-sub">{row.channel || '尚未发送'} · {row.issuer}</span></span> },
      { key: 'effective', title: '生效日', render: row => formatDate(row.effectiveDate) },
      { key: 'status', title: '状态', render: row => <><Badge>{overdue(row) ? '已超期' : row.status}</Badge>{overdue(row) && row.status !== '已超期' && <span className="cell-sub" style={{ color: '#b4433c' }}>超过 5 个工作日未确认</span>}</> },
      { key: 'action', title: '闭环操作', render: row => <div className="card-actions">{row.status === '待发放' && <Button size="sm" onClick={() => openSend(row)}><Send size={13} />发送登记</Button>}{row.status === '待确认' && <Button size="sm" onClick={() => { setErrors({}); setConfirmRow(row); setConfirmForm({ confirmer: row.confirmer ?? '', confirmedAt: today() }); }}><Check size={13} />确认</Button>}{['待发放', '待确认', '已超期'].includes(row.status) && <Button size="sm" variant="ghost" onClick={() => setVoidRow(row)}>作废</Button>}</div> },
    ]} /></AsyncBoundary>

    <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="新建受控发放" description="清单版本只能选择已发布快照；未发布数据不得对外发放。" wide footer={<><Button variant="secondary" onClick={() => setCreateOpen(false)}>取消</Button><Button loading={pending} onClick={() => document.getElementById('release-create-submit')?.click()}>创建发放单</Button></>}><form className="form-grid" onSubmit={create}>
      <Field label="发放类型" required><Select value={createForm.releaseType} onChange={event => setCreateForm({ ...createForm, releaseType: event.target.value as Release['releaseType'] })}>{['首次发放', '变更发放', '作废发放', '回收发放'].map(item => <option key={item}>{item}</option>)}</Select></Field>
      <Field label="对象类型" required><Select value={createForm.objectType} onChange={event => setCreateForm({ ...createForm, objectType: event.target.value as Release['objectType'] })}>{['清单版本', '图纸', '规格书', '物料数据'].map(item => <option key={item}>{item}</option>)}</Select></Field>
      {createForm.objectType === '清单版本' ? <div className="span-2"><Field label="已发布清单快照" required error={errors.bomVersionId}><Select value={createForm.bomVersionId} onChange={event => selectVersion(event.target.value)}><option value="">选择发布包</option>{boms.data?.filter(item => item.status === '已发布').map(item => <option key={item.id} value={item.id}>{item.productCode} · {item.version} · {item.packageNo}</option>)}</Select></Field></div> : <><Field label="对象编号" required error={errors.objectCode}><Input value={createForm.objectCode} onChange={event => setCreateForm({ ...createForm, objectCode: event.target.value })} /></Field><Field label="对象版本" required error={errors.objectVersion}><Input value={createForm.objectVersion} onChange={event => setCreateForm({ ...createForm, objectVersion: event.target.value })} /></Field></>}
      <div className="span-2"><Field label="接收方" required error={errors.recipients}><Textarea value={createForm.recipients} onChange={event => setCreateForm({ ...createForm, recipients: event.target.value })} placeholder="部门、人名或供应商清单" /></Field></div>
      <Field label="保密级" required><Select value={createForm.confidentiality} onChange={event => setCreateForm({ ...createForm, confidentiality: event.target.value as Release['confidentiality'] })}>{['公开', '内部', '保密'].map(item => <option key={item}>{item}</option>)}</Select></Field>
      <Field label="生效日" required><Input type="date" value={createForm.effectiveDate} onChange={event => setCreateForm({ ...createForm, effectiveDate: event.target.value })} /></Field>
      <Field label="发放人" required error={errors.issuer}><Input value={createForm.issuer} onChange={event => setCreateForm({ ...createForm, issuer: event.target.value })} /></Field>
      <Field label="作废替代"><Input value={createForm.supersedes} onChange={event => setCreateForm({ ...createForm, supersedes: event.target.value })} placeholder="旧版本号或旧发放单" /></Field>
      <Field label="默认通道"><Select value={createForm.channel} onChange={event => setCreateForm({ ...createForm, channel: event.target.value as '邮件' })}><option>邮件</option><option>IM</option><option>系统</option></Select></Field>
      <div style={{ display: 'flex', alignItems: 'center' }}><Checkbox label="需回收旧版" checked={createForm.recycleOld} onChange={event => setCreateForm({ ...createForm, recycleOld: event.target.checked })} /></div><button id="release-create-submit" type="submit" hidden />
    </form></Modal>
    <Modal open={sendRow !== null} onClose={() => setSendRow(null)} title="发送登记" description="登记实际发放通道与凭据；此操作不伪造外部邮件或 IM 发送。" footer={<><Button variant="secondary" onClick={() => setSendRow(null)}>取消</Button><Button loading={pending} onClick={() => void send()}>完成发送登记</Button></>}><div className="form-grid"><Field label="发放通道" required><Select value={sendForm.channel} onChange={event => setSendForm({ ...sendForm, channel: event.target.value })}><option>邮件</option><option>IM</option><option>系统</option></Select></Field><div className="span-2"><Field label="发送凭据" required={sendForm.channel === 'IM'} error={errors.evidence} hint="邮件可粘贴邮件链接，IM 必须登记消息链接"><Textarea value={sendForm.evidence} onChange={event => setSendForm({ ...sendForm, evidence: event.target.value })} /></Field></div></div></Modal>
    <Modal open={confirmRow !== null} onClose={() => setConfirmRow(null)} title="登记接收确认" description="确认后发放单闭环，不可直接修改。" footer={<><Button variant="secondary" onClick={() => setConfirmRow(null)}>取消</Button><Button loading={pending} onClick={() => void confirm()}>确认闭环</Button></>}><div className="form-grid"><Field label="确认人" required error={errors.confirmer}><Input value={confirmForm.confirmer} onChange={event => setConfirmForm({ ...confirmForm, confirmer: event.target.value })} /></Field><Field label="确认日期" required><Input type="date" value={confirmForm.confirmedAt} onChange={event => setConfirmForm({ ...confirmForm, confirmedAt: event.target.value })} /></Field></div></Modal>
    <ConfirmDialog open={voidRow !== null} onClose={() => setVoidRow(null)} title="作废发放单" description={`确认作废 ${voidRow?.releaseNo ?? ''}？作废记录将保留在台账中。`} confirmText="确认作废" danger loading={pending} onConfirm={() => { if (!voidRow) return; void run(() => api.post(`/releases/${voidRow.id}/void`), '发放单已作废', releases.reload).then(ok => { if (ok) setVoidRow(null); }); }} />
  </>;
}
