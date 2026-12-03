import { type FormEvent, useState } from 'react';
import { Box, Plus } from 'lucide-react';
import type { Product, TrialBatch } from '../../shared/types';
import { api, formatDate, today } from '../api';
import { useApi } from '../hooks';
import { Badge, Button, DataTable, Field, Input, Modal, PageHeader, Select, Tabs, Textarea } from '../components/ui';
import { AsyncBoundary, useAction } from './common';

const productInitial = { code: '', name: '', productLine: '轮式' as Product['productLine'], status: '在研' as Product['status'], owner: '', remark: '' };
const batchInitial = { batchNo: '', productId: '', trialRound: '1', plannedOrderDate: today(), batchStatus: '已宣布' as TrialBatch['batchStatus'], targetQty: '' };

export default function ProductsPage() {
  const products = useApi<Product[]>('/products');
  const batches = useApi<TrialBatch[]>('/batches');
  const [tab, setTab] = useState<'products' | 'batches'>('products');
  const [modal, setModal] = useState<'product' | 'batch' | null>(null);
  const [productForm, setProductForm] = useState(productInitial);
  const [batchForm, setBatchForm] = useState(batchInitial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const { pending, run } = useAction();

  async function saveProduct(event: FormEvent) {
    event.preventDefault();
    const next: Record<string, string> = {};
    if (!productForm.code.trim()) next.code = '请输入产品编号';
    if (!productForm.name.trim()) next.name = '请输入产品名称';
    if (!productForm.owner.trim()) next.owner = '请输入负责人';
    setErrors(next); if (Object.keys(next).length) return;
    const ok = await run(() => api.post('/products', productForm), '产品已创建', products.reload);
    if (ok) { setModal(null); setProductForm(productInitial); }
  }
  async function saveBatch(event: FormEvent) {
    event.preventDefault();
    const next: Record<string, string> = {};
    if (!batchForm.batchNo.trim()) next.batchNo = '请输入批次号';
    if (!batchForm.productId) next.productId = '请选择产品';
    if (Number(batchForm.trialRound) < 1) next.trialRound = '试产轮次须大于 0';
    setErrors(next); if (Object.keys(next).length) return;
    const payload = { ...batchForm, productId: Number(batchForm.productId), trialRound: Number(batchForm.trialRound), targetQty: batchForm.targetQty ? Number(batchForm.targetQty) : null };
    const ok = await run(() => api.post(`/products/${batchForm.productId}/batches`, payload), '试产批次已宣布', batches.reload);
    if (ok) { setModal(null); setBatchForm(batchInitial); }
  }
  function updateBatch(batch: TrialBatch, batchStatus: TrialBatch['batchStatus']) {
    void run(() => api.patch(`/batches/${batch.id}`, { batchStatus }), `批次已更新为${batchStatus}`, batches.reload);
  }

  return <>
    <PageHeader eyebrow="产品与试产" title="产品与批次" description="维护产品主线和试产轮次，为清单、切换与偏离提供业务上下文。" actions={<Button onClick={() => { setErrors({}); setModal(tab === 'products' ? 'product' : 'batch'); }}><Plus size={16} />{tab === 'products' ? '新建产品' : '新建批次'}</Button>} />
    <div style={{ marginBottom: 18 }}><Tabs value={tab} onChange={setTab} items={[{ value: 'products', label: '产品主档', count: products.data?.length }, { value: 'batches', label: '试产批次', count: batches.data?.length }]} /></div>
    {tab === 'products' ? <AsyncBoundary loading={products.loading} error={products.error} retry={() => void products.reload()}><div className="product-grid">{products.data?.map(product => <article className="card product-card" key={product.id}><div className="product-card-top"><span className="brand-mark" style={{ width: 32, height: 32 }}><Box size={16} /></span><Badge>{product.status}</Badge></div><h3>{product.name}</h3><div className="product-code mono">{product.code}</div><div style={{ marginTop: 18 }}><div className="stat-line"><span className="muted">产品线</span><span>{product.productLine}</span></div><div className="stat-line"><span className="muted">负责人</span><span>{product.owner}</span></div><div className="stat-line"><span className="muted">当前版本</span><span>{product.currentVersionId ? `VER-${product.currentVersionId}` : '未指定'}</span></div></div><div className="product-card-footer"><span>创建于 {formatDate(product.createdAt)}</span><span>{product.remark || '受控产品主档'}</span></div></article>)}</div>{!products.data?.length && <div className="card"><div className="empty-state"><h3>暂无产品</h3><p>先创建产品，再建立清单与试产批次。</p><Button size="sm" onClick={() => setModal('product')}>新建产品</Button></div></div>}</AsyncBoundary> : <AsyncBoundary loading={batches.loading} error={batches.error} retry={() => void batches.reload()}><DataTable rows={batches.data ?? []} rowKey={row => row.id} columns={[
      { key: 'batch', title: '批次号', render: row => <span className="cell-main mono">{row.batchNo}<span className="cell-sub">第 {row.trialRound} 轮试产</span></span> },
      { key: 'product', title: '所属产品', render: row => row.productName ?? products.data?.find(item => item.id === row.productId)?.name ?? `#${row.productId}` },
      { key: 'date', title: '计划下达日', render: row => formatDate(row.plannedOrderDate) },
      { key: 'qty', title: '目标数量', render: row => row.targetQty ?? '—' },
      { key: 'status', title: '批次状态', render: row => <Badge>{row.batchStatus}</Badge> },
      { key: 'action', title: '状态流转', className: 'text-right', render: row => <Select value={row.batchStatus} onChange={event => updateBatch(row, event.target.value as TrialBatch['batchStatus'])} disabled={pending} style={{ width: 120, marginLeft: 'auto' }}>{['已宣布', '执行中', '已关闭'].map(item => <option key={item} disabled={['已宣布', '执行中', '已关闭'].indexOf(item) < ['已宣布', '执行中', '已关闭'].indexOf(row.batchStatus)}>{item}</option>)}</Select> },
    ]} /></AsyncBoundary>}
    <Modal open={modal === 'product'} onClose={() => setModal(null)} title="新建产品" description="产品编号在全工作区内唯一。" footer={<><Button variant="secondary" onClick={() => setModal(null)}>取消</Button><Button loading={pending} onClick={() => document.getElementById('product-submit')?.click()}>创建产品</Button></>}><form className="form-grid" onSubmit={saveProduct}>
      <Field label="产品编号" required error={errors.code}><Input value={productForm.code} onChange={event => setProductForm({ ...productForm, code: event.target.value })} placeholder="PRD-001" /></Field>
      <Field label="产品名称" required error={errors.name}><Input value={productForm.name} onChange={event => setProductForm({ ...productForm, name: event.target.value })} /></Field>
      <Field label="产品线" required><Select value={productForm.productLine} onChange={event => setProductForm({ ...productForm, productLine: event.target.value as Product['productLine'] })}><option>轮式</option><option>立式</option></Select></Field>
      <Field label="状态" required><Select value={productForm.status} onChange={event => setProductForm({ ...productForm, status: event.target.value as Product['status'] })}>{['在研', '试产中', '已转产', '已停产'].map(item => <option key={item}>{item}</option>)}</Select></Field>
      <Field label="负责人" required error={errors.owner}><Input value={productForm.owner} onChange={event => setProductForm({ ...productForm, owner: event.target.value })} /></Field>
      <div className="span-2"><Field label="备注"><Textarea value={productForm.remark} onChange={event => setProductForm({ ...productForm, remark: event.target.value })} /></Field></div><button id="product-submit" type="submit" hidden />
    </form></Modal>
    <Modal open={modal === 'batch'} onClose={() => setModal(null)} title="新建试产批次" description="计划下达日将参与料号切换触发日计算。" footer={<><Button variant="secondary" onClick={() => setModal(null)}>取消</Button><Button loading={pending} onClick={() => document.getElementById('batch-submit')?.click()}>宣布批次</Button></>}><form className="form-grid" onSubmit={saveBatch}>
      <Field label="批次号" required error={errors.batchNo}><Input value={batchForm.batchNo} onChange={event => setBatchForm({ ...batchForm, batchNo: event.target.value })} placeholder="TB-2026-001" /></Field>
      <Field label="所属产品" required error={errors.productId}><Select value={batchForm.productId} onChange={event => setBatchForm({ ...batchForm, productId: event.target.value })}><option value="">请选择产品</option>{products.data?.map(product => <option value={product.id} key={product.id}>{product.code} · {product.name}</option>)}</Select></Field>
      <Field label="试产轮次" required error={errors.trialRound}><Input type="number" min="1" value={batchForm.trialRound} onChange={event => setBatchForm({ ...batchForm, trialRound: event.target.value })} /></Field>
      <Field label="计划下达日" required><Input type="date" value={batchForm.plannedOrderDate} onChange={event => setBatchForm({ ...batchForm, plannedOrderDate: event.target.value })} /></Field>
      <Field label="目标数量"><Input type="number" min="1" value={batchForm.targetQty} onChange={event => setBatchForm({ ...batchForm, targetQty: event.target.value })} placeholder="可选" /></Field>
      <Field label="批次状态" required><Select value={batchForm.batchStatus} onChange={event => setBatchForm({ ...batchForm, batchStatus: event.target.value as TrialBatch['batchStatus'] })}>{['已宣布', '执行中', '已关闭'].map(item => <option key={item}>{item}</option>)}</Select></Field><button id="batch-submit" type="submit" hidden />
    </form></Modal>
  </>;
}
