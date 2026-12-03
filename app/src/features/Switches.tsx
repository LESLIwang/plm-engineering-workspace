import { type FormEvent, useState } from 'react';
import { CheckCheck, GitBranch, LayoutGrid, List, Play, Plus, RotateCcw } from 'lucide-react';
import type { BomVersion, Material, SwitchEvent, TrialBatch, MaterialOption } from '../../shared/types';
import { api, formatDate, today } from '../api';
import { useApi } from '../hooks';
import { Badge, Button, ConfirmDialog, DataTable, Field, Input, KeyValue, Modal, PageHeader, SearchInput, Select, Tabs, Textarea, Toolbar } from '../components/ui';
import { AsyncBoundary, useAction } from './common';

const createInitial = { materialId: '', fromNumber: '', toNumber: '', triggerType: '设计定版切换' as SwitchEvent['triggerType'], plannedTriggerDate: today(), bomVersionId: '', batchId: '', applicant: '', technicalApprover: '', inventorySnapshot: '', supplySnapshot: '', disposalStrategy: '时点切换' as SwitchEvent['disposalStrategy'], remark: '' };
type ModalState = { type: 'create' | 'approve' | 'execute' | 'close' | 'rollback'; row?: SwitchEvent } | null;

export default function SwitchesPage() {
  const events = useApi<SwitchEvent[]>('/switches');
  const materials = useApi<MaterialOption[]>('/materials/options');
  const boms = useApi<BomVersion[]>('/bom-versions');
  const batches = useApi<TrialBatch[]>('/batches');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('全部状态');
  const [view, setView] = useState<'cards' | 'table'>('cards');
  const [modal, setModal] = useState<ModalState>(null);
  const [cancelRow, setCancelRow] = useState<SwitchEvent | null>(null);
  const [createForm, setCreateForm] = useState(createInitial);
  const [approval, setApproval] = useState({ technicalResult: '通过', purchaseResult: '通过', deliveryResult: '通过', inventorySnapshot: '', supplySnapshot: '' });
  const [executeForm, setExecuteForm] = useState({ executionDate: today(), inventorySnapshot: '', supplySnapshot: '' });
  const [closeForm, setCloseForm] = useState({ secondChecker: '', checkResult: '映射关系、物料属性、库存处置均已逐项核对一致。' });
  const [rollbackForm, setRollbackForm] = useState({ secondChecker: '', checkResult: '', remark: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const { pending, run } = useAction();

  const filtered = (events.data ?? []).filter(row => (!query || [row.switchNo, row.fmNo, row.materialName, row.fromNumber, row.toNumber].join(' ').toLowerCase().includes(query.toLowerCase())) && (status === '全部状态' || row.status === status));
  function open(type: NonNullable<ModalState>['type'], row?: SwitchEvent) {
    setErrors({}); setModal({ type, row });
    if (type === 'approve' && row) setApproval({ technicalResult: row.technicalResult ?? '通过', purchaseResult: row.purchaseResult ?? '通过', deliveryResult: row.deliveryResult ?? '通过', inventorySnapshot: row.inventorySnapshot ?? '', supplySnapshot: row.supplySnapshot ?? '' });
    if (type === 'execute' && row) setExecuteForm({ executionDate: today(), inventorySnapshot: row.inventorySnapshot ?? '', supplySnapshot: row.supplySnapshot ?? '' });
    if (type === 'close' && row) setCloseForm({ secondChecker: row.secondChecker ?? '', checkResult: row.checkResult ?? '映射关系、物料属性、库存处置均已逐项核对一致。' });
    if (type === 'rollback') setRollbackForm({ secondChecker: '', checkResult: '', remark: row ? `回退切换事件 ${row.switchNo}` : '' });
  }
  function selectMaterial(id: string) {
    const material = materials.data?.find(item => item.id === Number(id));
    setCreateForm({ ...createForm, materialId: id, fromNumber: material?.materialNo ?? '', toNumber: material?.materialNo ?? '' });
  }
  async function create(event: FormEvent) {
    event.preventDefault(); const next: Record<string, string> = {};
    if (!createForm.materialId) next.materialId = '请选择功能物料';
    if (!/^03\.\d{5}$/.test(createForm.fromNumber)) next.fromNumber = '来源须为 03.10001 格式';
    if (!/^01\.\d{4}$/.test(createForm.toNumber)) next.toNumber = '目标须为 01.2001 格式（4 位流水）';
    if (!createForm.applicant.trim()) next.applicant = '请输入申请人';
    if (!createForm.technicalApprover.trim()) next.technicalApprover = '请输入技术审批人';
    setErrors(next); if (Object.keys(next).length) return;
    const payload = { ...createForm, materialId: Number(createForm.materialId), bomVersionId: createForm.bomVersionId ? Number(createForm.bomVersionId) : null, batchId: createForm.batchId ? Number(createForm.batchId) : null };
    const ok = await run(() => api.post('/switches', payload), '切换事件已创建，等待三方审批', events.reload);
    if (ok) { setModal(null); setCreateForm(createInitial); }
  }
  async function transition(row: SwitchEvent, body: object, success: string) {
    const ok = await run(() => api.post(`/switches/${row.id}/transition`, body), success, events.reload);
    if (ok) setModal(null);
  }
  function actions(row: SwitchEvent) {
    return <div className="card-actions">{row.status === '待审批' && <Button size="sm" onClick={() => open('approve', row)}><CheckCheck size={13} />三方审批</Button>}{row.status === '已通过' && <Button size="sm" onClick={() => open('execute', row)}><Play size={13} />执行切换</Button>}{row.status === '已执行' && <Button size="sm" onClick={() => open('close', row)}><CheckCheck size={13} />双人核对关闭</Button>}{['待审批', '已通过'].includes(row.status) && <Button size="sm" variant="ghost" onClick={() => setCancelRow(row)}>撤销</Button>}{['已执行', '已关闭'].includes(row.status) && <Button size="sm" variant="ghost" onClick={() => open('rollback', row)}><RotateCcw size={13} />追加回退</Button>}</div>;
  }

  return <>
    <PageHeader eyebrow="料号切换" title="切换执行" description="技术、采购、交付三方审批，库存与供应双快照，执行后双人核对关闭。" actions={<Button onClick={() => open('create')}><Plus size={16} />新建切换</Button>} />
    <Toolbar><SearchInput value={query} onChange={setQuery} placeholder="搜索切换单、FM 或料号" /><Select className="filter-select" value={status} onChange={event => setStatus(event.target.value)}>{['全部状态', '待审批', '已通过', '已执行', '已撤销', '已回退', '已关闭'].map(item => <option key={item}>{item}</option>)}</Select><div className="toolbar-spacer" /><Tabs value={view} onChange={setView} items={[{ value: 'cards', label: '卡片' }, { value: 'table', label: '表格' }]} /></Toolbar>
    <AsyncBoundary loading={events.loading} error={events.error} retry={() => void events.reload()}>{view === 'cards' ? <><div className="switch-grid">{filtered.map(row => <article className="card switch-card" key={row.id}><div className="switch-card-head"><span className="mono muted">{row.switchNo}</span><Badge>{row.status}</Badge></div><h3>{row.fmNo} · {row.materialName}</h3><p><span className="mono">{row.fromNumber}</span> → <span className="mono">{row.toNumber}</span></p><div className="approval-flow"><div className="approval-step"><strong>技术域</strong>{row.technicalResult ?? '待审批'}</div><div className="approval-step"><strong>采购</strong>{row.purchaseResult ?? '待审批'}</div><div className="approval-step"><strong>交付 PM</strong>{row.deliveryResult ?? '待审批'}</div></div><div className="stat-line"><span className="muted">计划触发</span><span>{formatDate(row.plannedTriggerDate)}</span></div><div className="stat-line"><span className="muted">处置策略</span><span>{row.disposalStrategy}</span></div>{actions(row)}</article>)}</div>{!filtered.length && <div className="card empty-state"><GitBranch size={24} /><h3>暂无切换事件</h3><p>新的切换会在这里形成完整审批与执行留痕。</p></div>}</> : <DataTable rows={filtered} rowKey={row => row.id} columns={[
      { key: 'no', title: '切换单 / 物料', render: row => <span className="cell-main mono">{row.switchNo}<span className="cell-sub">{row.fmNo} · {row.materialName}</span></span> },
      { key: 'map', title: '料号切换', render: row => <span className="mono nowrap">{row.fromNumber} → {row.toNumber}</span> },
      { key: 'approvals', title: '三方审批', render: row => <span>{row.technicalResult ?? '待'} / {row.purchaseResult ?? '待'} / {row.deliveryResult ?? '待'}<span className="cell-sub">技术 / 采购 / 交付</span></span> },
      { key: 'date', title: '计划 / 执行', render: row => <span>{formatDate(row.plannedTriggerDate)}<span className="cell-sub">{formatDate(row.executionDate)}</span></span> },
      { key: 'status', title: '状态', render: row => <Badge>{row.status}</Badge> },
      { key: 'action', title: '操作', render: row => actions(row) },
    ]} />}</AsyncBoundary>

    <Modal open={modal?.type === 'create'} onClose={() => setModal(null)} title="新建料号切换" description="执行日不得早于计划触发日、清单发布日和批次下达日中的最晚日期。" wide footer={<><Button variant="secondary" onClick={() => setModal(null)}>取消</Button><Button loading={pending} onClick={() => document.getElementById('switch-create-submit')?.click()}>创建切换单</Button></>}><form className="form-grid" onSubmit={create}>
      <Field label="功能物料" required error={errors.materialId}><Select value={createForm.materialId} onChange={event => selectMaterial(event.target.value)}><option value="">选择 FM</option>{materials.data?.map(item => <option key={item.id} value={item.id}>{item.materialNo} · {item.name}</option>)}</Select></Field>
      <Field label="触发类型" required><Select value={createForm.triggerType} onChange={event => setCreateForm({ ...createForm, triggerType: event.target.value as SwitchEvent['triggerType'] })}>{['设计定版切换', '试产启动切换', '量产切换'].map(item => <option key={item}>{item}</option>)}</Select></Field>
      <Field label="从 03 料号" required error={errors.fromNumber}><Input className="mono" value={createForm.fromNumber} onChange={event => setCreateForm({ ...createForm, fromNumber: event.target.value })} /></Field>
      <Field label="到 01 料号" required error={errors.toNumber}><Input className="mono" value={createForm.toNumber} onChange={event => setCreateForm({ ...createForm, toNumber: event.target.value })} /></Field>
      <Field label="关联已发布清单"><Select value={createForm.bomVersionId} onChange={event => setCreateForm({ ...createForm, bomVersionId: event.target.value })}><option value="">不关联</option>{boms.data?.filter(item => item.status === '已发布').map(item => <option key={item.id} value={item.id}>{item.productCode} · {item.version} · {item.packageNo}</option>)}</Select></Field>
      <Field label="关联试产批次"><Select value={createForm.batchId} onChange={event => setCreateForm({ ...createForm, batchId: event.target.value })}><option value="">不关联</option>{batches.data?.map(item => <option key={item.id} value={item.id}>{item.batchNo} · {item.productName}</option>)}</Select></Field>
      <Field label="计划触发日" required><Input type="date" value={createForm.plannedTriggerDate} onChange={event => setCreateForm({ ...createForm, plannedTriggerDate: event.target.value })} /></Field>
      <Field label="处置策略" required><Select value={createForm.disposalStrategy} onChange={event => setCreateForm({ ...createForm, disposalStrategy: event.target.value as SwitchEvent['disposalStrategy'] })}>{['消耗尽切换', '时点切换', '混合'].map(item => <option key={item}>{item}</option>)}</Select></Field>
      <Field label="申请人" required error={errors.applicant}><Input value={createForm.applicant} onChange={event => setCreateForm({ ...createForm, applicant: event.target.value })} /></Field>
      <Field label="技术审批人" required error={errors.technicalApprover}><Input value={createForm.technicalApprover} onChange={event => setCreateForm({ ...createForm, technicalApprover: event.target.value })} /></Field>
      <div className="span-2"><Field label="库存快照" hint="可在创建时粘贴，也可在审批或执行前补齐"><Textarea value={createForm.inventorySnapshot} onChange={event => setCreateForm({ ...createForm, inventorySnapshot: event.target.value })} placeholder="03 在库 / 在途采购订单 / 在制工单数量" /></Field></div>
      <div className="span-2"><Field label="供应属性快照"><Textarea value={createForm.supplySnapshot} onChange={event => setCreateForm({ ...createForm, supplySnapshot: event.target.value })} placeholder="默认供应商 / 最小起订量 / 标准交期" /></Field></div>
      <div className="span-2"><Field label="备注"><Textarea value={createForm.remark} onChange={event => setCreateForm({ ...createForm, remark: event.target.value })} /></Field></div><button id="switch-create-submit" type="submit" hidden />
    </form></Modal>

    <Modal open={modal?.type === 'approve'} onClose={() => setModal(null)} title="三方审批登记" description={`${modal?.row?.switchNo ?? ''} · 三方全部通过后进入可执行状态`} footer={<><Button variant="secondary" onClick={() => setModal(null)}>取消</Button><Button loading={pending} onClick={() => modal?.row && void transition(modal.row, { action: 'approve', ...approval }, '审批结论已登记')}>保存审批结论</Button></>}><div className="form-grid">{([['technicalResult', '技术域审批'], ['purchaseResult', '采购审批'], ['deliveryResult', '交付 PM 审批']] as const).map(([key, label]) => <Field label={label} required key={key}><Select value={approval[key]} onChange={event => setApproval({ ...approval, [key]: event.target.value })}><option>通过</option><option>驳回</option></Select></Field>)}<div className="span-2"><Field label="库存快照"><Textarea value={approval.inventorySnapshot} onChange={event => setApproval({ ...approval, inventorySnapshot: event.target.value })} placeholder="03 在库 / 在途 / 在制" /></Field></div><div className="span-2"><Field label="供应属性快照"><Textarea value={approval.supplySnapshot} onChange={event => setApproval({ ...approval, supplySnapshot: event.target.value })} placeholder="供应商 / 最小起订量 / 交期" /></Field></div></div></Modal>

    <Modal open={modal?.type === 'execute'} onClose={() => setModal(null)} title="执行料号切换" description="系统会校验三方结论、双快照及触发日期。执行后不可直接撤销，只能追加回退。" footer={<><Button variant="secondary" onClick={() => setModal(null)}>取消</Button><Button loading={pending} onClick={() => { if (!modal?.row) return; if (!executeForm.inventorySnapshot.trim() || !executeForm.supplySnapshot.trim()) { setErrors({ snapshots: '执行前必须填写库存与供应双快照' }); return; } void transition(modal.row, { action: 'execute', ...executeForm }, '切换已执行，请安排第二人核对'); }}>确认执行</Button></>}><div className="form-grid"><Field label="实际执行日" required><Input type="date" value={executeForm.executionDate} onChange={event => setExecuteForm({ ...executeForm, executionDate: event.target.value })} /></Field><div className="span-2"><Field label="库存快照" required error={errors.snapshots}><Textarea value={executeForm.inventorySnapshot} onChange={event => setExecuteForm({ ...executeForm, inventorySnapshot: event.target.value })} /></Field></div><div className="span-2"><Field label="供应属性快照" required><Textarea value={executeForm.supplySnapshot} onChange={event => setExecuteForm({ ...executeForm, supplySnapshot: event.target.value })} /></Field></div></div></Modal>

    <Modal open={modal?.type === 'close'} onClose={() => setModal(null)} title="双人核对并关闭" description="第二核对人需独立核对映射、属性与处置结论。" footer={<><Button variant="secondary" onClick={() => setModal(null)}>取消</Button><Button loading={pending} onClick={() => modal?.row && void transition(modal.row, { action: 'close', ...closeForm }, '切换已完成双人核对并关闭')}>完成关闭</Button></>}><div className="form-grid"><Field label="第二核对人" required><Input value={closeForm.secondChecker} onChange={event => setCloseForm({ ...closeForm, secondChecker: event.target.value })} placeholder="采购或质量" /></Field><div className="span-2"><Field label="核对结论" required><Textarea value={closeForm.checkResult} onChange={event => setCloseForm({ ...closeForm, checkResult: event.target.value })} /></Field></div></div></Modal>

    <Modal open={modal?.type === 'rollback'} onClose={() => setModal(null)} title="追加回退事件" description="原切换记录不删不改，系统将创建一笔反向回退事件。" footer={<><Button variant="secondary" onClick={() => setModal(null)}>取消</Button><Button variant="danger" loading={pending} onClick={() => modal?.row && void transition(modal.row, { action: 'rollback', ...rollbackForm }, '回退事件已追加')}>确认回退</Button></>}><div className="form-grid"><Field label="第二核对人"><Input value={rollbackForm.secondChecker} onChange={event => setRollbackForm({ ...rollbackForm, secondChecker: event.target.value })} /></Field><Field label="核对结论"><Input value={rollbackForm.checkResult} onChange={event => setRollbackForm({ ...rollbackForm, checkResult: event.target.value })} /></Field><div className="span-2"><Field label="回退原因" required><Textarea value={rollbackForm.remark} onChange={event => setRollbackForm({ ...rollbackForm, remark: event.target.value })} /></Field></div></div></Modal>
    <ConfirmDialog open={cancelRow !== null} onClose={() => setCancelRow(null)} title="撤销切换事件" description={`确认撤销 ${cancelRow?.switchNo ?? ''}？仅未执行事件可撤销，记录将保留。`} confirmText="确认撤销" danger loading={pending} onConfirm={() => { if (!cancelRow) return; void run(() => api.post(`/switches/${cancelRow.id}/transition`, { action: 'cancel', remark: '执行前撤销' }), '切换事件已撤销', events.reload).then(ok => { if (ok) setCancelRow(null); }); }} />
  </>;
}
