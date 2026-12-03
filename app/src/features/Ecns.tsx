import { type FormEvent, useState } from 'react';
import { CheckCheck, Plus } from 'lucide-react';
import type { Ecn, Material, MaterialOption } from '../../shared/types';
import { api, formatDate, today } from '../api';
import { useApi } from '../hooks';
import { Badge, Button, Checkbox, ConfirmDialog, DataTable, Field, Input, Modal, PageHeader, SearchInput, Select, Textarea, Toolbar } from '../components/ui';
import { AsyncBoundary, useAction } from './common';

const closureItems = ['新版已发布', '行已改', '映射已更新', '库存有结论', '发放已确认', '旧版已作废', '偏离已处置', '工艺文件已同步'];
const initial = { changeType: '清单变更' as Ecn['changeType'], level: '二级一般' as Ecn['level'], reason: '', content: '', materialIds: [] as number[], oldVersion: '', newVersion: '', impact: '', approvalRecord: '', plannedEffectiveDate: today(), trialBatchNo: '', emergencyEvidence: '' };

export default function EcnsPage() {
  const ecns = useApi<Ecn[]>('/ecns');
  const materials = useApi<MaterialOption[]>('/materials/options');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('全部状态');
  const [createOpen, setCreateOpen] = useState(false);
  const [form, setForm] = useState(initial);
  const [approveRow, setApproveRow] = useState<Ecn | null>(null);
  const [approveForm, setApproveForm] = useState({ newVersion: '', actualEffectiveDate: today(), approvalRecord: '' });
  const [closeRow, setCloseRow] = useState<Ecn | null>(null);
  const [closeForm, setCloseForm] = useState({ newVersion: '', closureChecks: [] as string[] });
  const [rejectRow, setRejectRow] = useState<Ecn | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const { pending, run } = useAction();
  const filtered = (ecns.data ?? []).filter(row => (!query || [row.ecnNo, row.reason, row.content, row.oldVersion, row.newVersion].join(' ').toLowerCase().includes(query.toLowerCase())) && (status === '全部状态' || row.status === status));

  async function create(event: FormEvent) {
    event.preventDefault(); const next: Record<string, string> = {};
    if (!form.reason.trim()) next.reason = '请输入变更原因';
    if (!form.content.trim()) next.content = '请输入变更内容';
    if (!form.oldVersion.trim()) next.oldVersion = '必须填写旧版本';
    if (!form.approvalRecord.trim()) next.approvalRecord = '请输入审批记录';
    if (form.level === '三级紧急' && !/供应中断|质量安全|停线/.test(form.reason)) next.reason = '三级紧急仅限供应中断、质量安全或停线，并请在原因中明确';
    if (form.level === '三级紧急' && !form.emergencyEvidence.trim()) next.emergencyEvidence = '三级紧急必须填写现场证据';
    setErrors(next); if (Object.keys(next).length) return;
    const ok = await run(() => api.post('/ecns', { ...form, closureChecks: [] }), '变更单已创建为草稿', ecns.reload);
    if (ok) { setCreateOpen(false); setForm(initial); }
  }
  function openApprove(row: Ecn) { setApproveRow(row); setApproveForm({ newVersion: row.newVersion ?? '', actualEffectiveDate: today(), approvalRecord: row.approvalRecord }); }
  async function approve() {
    if (!approveRow) return;
    const ok = await run(() => api.post(`/ecns/${approveRow.id}/transition`, { action: 'approve', ...approveForm }), '变更已审批生效', ecns.reload);
    if (ok) setApproveRow(null);
  }
  function openClose(row: Ecn) { setCloseRow(row); setCloseForm({ newVersion: row.newVersion ?? '', closureChecks: row.closureChecks ?? [] }); }
  async function close() {
    if (!closeRow) return;
    if (!closeForm.newVersion.trim()) { setErrors({ newVersion: '关闭前必须关联已发布新版本' }); return; }
    if (closeForm.closureChecks.length !== 8) { setErrors({ closureChecks: '八项关闭核对必须全部完成' }); return; }
    const ok = await run(() => api.post(`/ecns/${closeRow.id}/transition`, { action: 'close', ...closeForm }), '变更单已完成八项核对并关闭', ecns.reload);
    if (ok) setCloseRow(null);
  }

  return <>
    <PageHeader eyebrow="工程变更" title="变更单" description="无单不变更。每次变更关联 旧版本 与 新版本，关闭前完成八项核对。" actions={<Button onClick={() => { setErrors({}); setCreateOpen(true); }}><Plus size={16} />新建变更</Button>} />
    <Toolbar><SearchInput value={query} onChange={setQuery} placeholder="搜索 ECN、版本或变更内容" /><Select className="filter-select" value={status} onChange={event => setStatus(event.target.value)}>{['全部状态', '草稿', '审批中', '已生效', '已关闭', '已驳回'].map(item => <option key={item}>{item}</option>)}</Select><div className="toolbar-spacer" /><span className="muted" style={{ fontSize: 11 }}>{filtered.length} 笔变更</span></Toolbar>
    <AsyncBoundary loading={ecns.loading} error={ecns.error} retry={() => void ecns.reload()}><DataTable rows={filtered} rowKey={row => row.id} columns={[
      { key: 'no', title: 'ECN / 类型', render: row => <span className="cell-main mono">{row.ecnNo}<span className="cell-sub">{row.changeType} · {row.level}</span></span> },
      { key: 'reason', title: '变更原因 / 内容', render: row => <span className="cell-main">{row.reason}<span className="cell-sub" style={{ maxWidth: 360 }}>{row.content}</span></span> },
      { key: 'versions', title: '版本变化', render: row => <span className="mono nowrap">{row.oldVersion} → {row.newVersion || '待定'}</span> },
      { key: 'effective', title: '计划 / 实际生效', render: row => <span>{formatDate(row.plannedEffectiveDate)}<span className="cell-sub">{formatDate(row.actualEffectiveDate)}</span></span> },
      { key: 'closure', title: '关闭核对', render: row => <span>{row.closureChecks.length} / 8 项</span> },
      { key: 'status', title: '状态', render: row => <Badge>{row.status}</Badge> },
      { key: 'actions', title: '操作', render: row => <div className="card-actions">{row.status === '草稿' && <Button size="sm" onClick={() => void run(() => api.post(`/ecns/${row.id}/transition`, { action: 'submit_review' }), '变更已提交审批', ecns.reload)}>提交审批</Button>}{row.status === '审批中' && <><Button size="sm" onClick={() => openApprove(row)}><CheckCheck size={13} />生效</Button><Button size="sm" variant="ghost" onClick={() => setRejectRow(row)}>驳回</Button></>}{row.status === '已生效' && <Button size="sm" onClick={() => openClose(row)}>关闭核对</Button>}</div> },
    ]} /></AsyncBoundary>

    <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="新建工程变更单" description="三级紧急仅限供应中断、质量安全、停线，须附现场证据并在 24h 内补审。" wide footer={<><Button variant="secondary" onClick={() => setCreateOpen(false)}>取消</Button><Button loading={pending} onClick={() => document.getElementById('ecn-create-submit')?.click()}>创建草稿</Button></>}><form className="form-grid" onSubmit={create}>
      <Field label="变更类型" required><Select value={form.changeType} onChange={event => setForm({ ...form, changeType: event.target.value as Ecn['changeType'] })}>{['清单变更', '物料切换', '文档变更', '替代引入', '勘误'].map(item => <option key={item}>{item}</option>)}</Select></Field>
      <Field label="变更级别" required><Select value={form.level} onChange={event => setForm({ ...form, level: event.target.value as Ecn['level'] })}>{['一级重大', '二级一般', '三级紧急', '四级勘误'].map(item => <option key={item}>{item}</option>)}</Select></Field>
      <div className="span-2"><Field label="变更原因" required error={errors.reason}><Textarea value={form.reason} onChange={event => setForm({ ...form, reason: event.target.value })} /></Field></div>
      <div className="span-2"><Field label="变更内容" required error={errors.content}><Textarea value={form.content} onChange={event => setForm({ ...form, content: event.target.value })} /></Field></div>
      <Field label="旧版本" required error={errors.oldVersion}><Input value={form.oldVersion} onChange={event => setForm({ ...form, oldVersion: event.target.value })} placeholder="已发布版本或发布包" /></Field>
      <Field label="新版本"><Input value={form.newVersion} onChange={event => setForm({ ...form, newVersion: event.target.value })} placeholder="执行后也可回填" /></Field>
      <div className="span-2"><Field label="涉及功能物料" hint="按住 Ctrl / Command 可多选"><Select multiple size={4} value={form.materialIds.map(String)} onChange={event => setForm({ ...form, materialIds: Array.from(event.target.selectedOptions).map(option => Number(option.value)) })}>{materials.data?.map(item => <option key={item.id} value={item.id}>{item.materialNo} · {item.name}</option>)}</Select></Field></div>
      <div className="span-2"><Field label="影响范围" hint="受影响清单行、映射、试产批次、已发放、库存在制在途"><Textarea value={form.impact} onChange={event => setForm({ ...form, impact: event.target.value })} /></Field></div>
      <div className="span-2"><Field label="审批记录" required error={errors.approvalRecord}><Textarea value={form.approvalRecord} onChange={event => setForm({ ...form, approvalRecord: event.target.value })} placeholder="审批人 - 意见 - 时间" /></Field></div>
      <Field label="计划生效日" required><Input type="date" value={form.plannedEffectiveDate} onChange={event => setForm({ ...form, plannedEffectiveDate: event.target.value })} /></Field>
      <Field label="关联试产批次"><Input value={form.trialBatchNo} onChange={event => setForm({ ...form, trialBatchNo: event.target.value })} /></Field>
      {form.level === '三级紧急' && <div className="span-2"><Field label="现场证据" required error={errors.emergencyEvidence}><Textarea value={form.emergencyEvidence} onChange={event => setForm({ ...form, emergencyEvidence: event.target.value })} placeholder="停线记录、质量安全证据或供应中断证明" /></Field></div>}<button id="ecn-create-submit" type="submit" hidden />
    </form></Modal>
    <Modal open={approveRow !== null} onClose={() => setApproveRow(null)} title="审批并生效" description="请确认变更已按级别完成审批，并回填实际生效日期与新版本。" footer={<><Button variant="secondary" onClick={() => setApproveRow(null)}>取消</Button><Button loading={pending} onClick={() => void approve()}>审批生效</Button></>}><div className="form-grid"><Field label="新版本"><Input value={approveForm.newVersion} onChange={event => setApproveForm({ ...approveForm, newVersion: event.target.value })} /></Field><Field label="实际生效日" required><Input type="date" value={approveForm.actualEffectiveDate} onChange={event => setApproveForm({ ...approveForm, actualEffectiveDate: event.target.value })} /></Field><div className="span-2"><Field label="审批记录" required><Textarea value={approveForm.approvalRecord} onChange={event => setApproveForm({ ...approveForm, approvalRecord: event.target.value })} /></Field></div></div></Modal>
    <Modal open={closeRow !== null} onClose={() => setCloseRow(null)} title="ECN 八项关闭核对" description="所有项目完成后才能关闭；关联试产偏离也必须已处置。" footer={<><Button variant="secondary" onClick={() => setCloseRow(null)}>取消</Button><Button loading={pending} onClick={() => void close()}>完成关闭</Button></>}><div className="form-grid"><div className="span-2"><Field label="已发布新版本" required error={errors.newVersion}><Input value={closeForm.newVersion} onChange={event => setCloseForm({ ...closeForm, newVersion: event.target.value })} placeholder="版本号、发布包号或 VER 编号" /></Field></div><div className="span-2"><div className="closure-list">{closureItems.map((item, index) => <label className={`closure-item ${closeForm.closureChecks.includes(item) ? 'done' : ''}`} key={item}><span className="closure-index">{index + 1}</span><Checkbox label={item} checked={closeForm.closureChecks.includes(item)} onChange={event => setCloseForm({ ...closeForm, closureChecks: event.target.checked ? [...closeForm.closureChecks, item] : closeForm.closureChecks.filter(value => value !== item) })} /></label>)}</div>{errors.closureChecks && <span className="field-error">{errors.closureChecks}</span>}</div></div></Modal>
    <ConfirmDialog open={rejectRow !== null} onClose={() => setRejectRow(null)} title="驳回变更单" description={`确认驳回 ${rejectRow?.ecnNo ?? ''}？驳回记录将保留，后续需新建变更单。`} confirmText="确认驳回" danger loading={pending} onConfirm={() => { if (!rejectRow) return; void run(() => api.post(`/ecns/${rejectRow.id}/transition`, { action: 'reject', approvalRecord: rejectRow.approvalRecord }), '变更单已驳回', ecns.reload).then(ok => { if (ok) setRejectRow(null); }); }} />
  </>;
}
