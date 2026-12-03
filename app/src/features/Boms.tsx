import { type FormEvent, useEffect, useMemo, useState } from 'react';
import { Download, Edit3, FileCheck2, GitCompare, GitFork, LockKeyhole, Plus, Send, Trash2 } from 'lucide-react';
import type { BomCompareResult, BomLine, BomVersion, BomVersionDetail, Material, Product, MaterialOption } from '../../shared/types';
import { api, download, today } from '../api';
import { useApi } from '../hooks';
import { Badge, Button, Checkbox, ConfirmDialog, Field, Input, Modal, PageHeader, SearchInput, Select, Tabs, Textarea, Toolbar } from '../components/ui';
import { ContextToolbar, WorkspaceColumns, WorkspaceState } from '../components/workspaces';
import { BomTree } from './bom/BomTree';
import { BomInspector } from './bom/BomInspector';
import { BomCompareView } from './bom/BomCompareView';
import { ApiError } from '../api';
import { AsyncBoundary, useAction } from './common';

const versionInitial = { productId: '', track: 'D' as 'D' | 'T', version: 'D1.0', sourceVersionId: '', sourceVersion: '', sourceEcn: '', remark: '' };
type LineForm = { parentId: string; materialId: string; level: string; reference: string; qty: string; unit: string; lossRate: string; substituteGroup: string; domain: BomLine['domain']; drawingNo: string; lastEcn: string; specialFlag: boolean; remark: string };
const lineInitial: LineForm = { parentId: '', materialId: '', level: '1', reference: '', qty: '1', unit: '个', lossRate: '0', substituteGroup: '', domain: '结构', drawingNo: '', lastEcn: '初版', specialFlag: false, remark: '' };
type ConfirmAction = { action: 'submit_review' | 'release' | 'obsolete'; title: string; description: string; danger?: boolean };

export default function BomsPage({ route }: { route: string }) {
  const params = new URLSearchParams(route.split('?')[1]);
  const list = useApi<BomVersion[]>('/bom-versions');
  const products = useApi<Product[]>('/products');
  const materials = useApi<MaterialOption[]>('/materials/options');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('全部状态');
  const [track, setTrack] = useState('全部轨');
  const [selectedId, setSelectedId] = useState<number | null>(params.get('id') ? Number(params.get('id')) : null);
  const detail = useApi<BomVersionDetail>(selectedId ? `/bom-versions/${selectedId}` : null);
  const [createOpen, setCreateOpen] = useState(params.get('new') === '1');
  const [versionForm, setVersionForm] = useState(versionInitial);
  const [lineEditing, setLineEditing] = useState<BomLine | 'new' | null>(null);
  const [lineForm, setLineForm] = useState<LineForm>(lineInitial);
  const [lineTab, setLineTab] = useState<'work' | 'snapshot'>(params.get('view') === 'snapshot' ? 'snapshot' : 'work');
  const [selectedLineId, setSelectedLineId] = useState<number | null>(params.get('line') ? Number(params.get('line')) : null);
  const [expandedIds, setExpandedIds] = useState<Set<number>>(new Set());
  const [compareOpen, setCompareOpen] = useState(false);
  const [compareLeft, setCompareLeft] = useState<number | null>(null);
  const [compareRight, setCompareRight] = useState<number | null>(null);
  const [compareResult, setCompareResult] = useState<BomCompareResult | null>(null);
  const [comparing, setComparing] = useState(false);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmAction | null>(null);
  const [freezeOpen, setFreezeOpen] = useState(false);
  const [freezeForm, setFreezeForm] = useState({ reviewResult: '通过', reviewDate: today(), freezeDate: today() });
  const [deleteLine, setDeleteLine] = useState<BomLine | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const { pending, run, toast } = useAction();
  useEffect(() => { if (params.get('new') === '1') setCreateOpen(true); }, [route]);
  useEffect(() => {
    const nextParams = new URLSearchParams(route.split('?')[1]);
    if (nextParams.get('id')) setSelectedId(Number(nextParams.get('id')));
    setSelectedLineId(nextParams.get('line') ? Number(nextParams.get('line')) : null);
    setLineTab(nextParams.get('view') === 'snapshot' ? 'snapshot' : 'work');
  }, [route]);

  const filtered = useMemo(() => (list.data ?? []).filter(item => (!query || [item.code, item.productName, item.productCode, item.version, item.packageNo].join(' ').toLowerCase().includes(query.toLowerCase())) && (status === '全部状态' || item.status === status) && (track === '全部轨' || item.track === track)), [list.data, query, status, track]);
  const current = detail.data;
  const currentLines = useMemo(() => lineTab === 'snapshot' ? current?.snapshotLines ?? [] : current?.lines ?? [], [current, lineTab]);
  const selectedLine = currentLines.find(line => line.id === selectedLineId) ?? null;
  const parentLine = selectedLine?.parentId ? currentLines.find(line => line.id === selectedLine.parentId) ?? null : null;
  const selectedPath = useMemo(() => {
    if (!selectedLine) return null; const names: string[] = []; const visited = new Set<number>(); let line: BomLine | null = selectedLine;
    while (line && !visited.has(line.id)) { visited.add(line.id); names.unshift(line.fmNo || line.materialName || `物料 ${line.materialId}`); line = line.parentId ? currentLines.find(item => item.id === line!.parentId) ?? null : null; }
    return names.join(' / ');
  }, [selectedLine, currentLines]);
  useEffect(() => {
    if (!selectedLine) return;
    const ancestors = new Set(expandedIds); let parent = selectedLine.parentId; let guard = 0;
    while (parent && guard++ < currentLines.length) { ancestors.add(parent); parent = currentLines.find(line => line.id === parent)?.parentId ?? null; }
    setExpandedIds(ancestors);
  }, [selectedLineId, current?.id, lineTab]);
  const publishedVersions = (list.data ?? []).filter(item => item.status === '已发布' && item.track === 'D' && (!versionForm.productId || item.productId === Number(versionForm.productId)));

  function openDetail(id: number) { setSelectedId(id); setSelectedLineId(null); setLineTab('work'); setExpandedIds(new Set()); window.history.replaceState(null, '', `#/boms?id=${id}`); }
  function selectLine(id: number) { setSelectedLineId(id); if (selectedId) window.history.replaceState(null, '', `#/boms?id=${selectedId}&view=${lineTab}&line=${id}`); }
  function changeLineTab(view: 'work' | 'snapshot') { setLineTab(view); setSelectedLineId(null); setExpandedIds(new Set()); if (selectedId) window.history.replaceState(null, '', `#/boms?id=${selectedId}&view=${view}`); }
  async function runCompare() {
    if (!compareLeft || !compareRight || compareLeft === compareRight) return;
    setComparing(true); setCompareError(null);
    try { setCompareResult(await api.get<BomCompareResult>(`/bom-versions/${compareLeft}/compare?targetId=${compareRight}`)); }
    catch (error) { setCompareResult(null); setCompareError(error instanceof ApiError ? error.message : '对照请求失败，请重试'); }
    finally { setComparing(false); }
  }
  async function refresh() { await Promise.all([list.reload(), detail.reload()]); }
  function openLine(line: BomLine | 'new') {
    setErrors({}); setLineEditing(line);
    setLineForm(line === 'new' ? { ...lineInitial } : { parentId: line.parentId ? String(line.parentId) : '', materialId: String(line.materialId), level: String(line.level), reference: line.reference ?? '', qty: String(line.qty), unit: line.unit, lossRate: String(line.lossRate), substituteGroup: line.substituteGroup ?? '', domain: line.domain, drawingNo: line.drawingNo ?? '', lastEcn: line.lastEcn, specialFlag: line.specialFlag, remark: line.remark ?? '' });
  }
  async function saveVersion(event: FormEvent) {
    event.preventDefault();
    const next: Record<string, string> = {};
    if (!versionForm.productId) next.productId = '请选择产品';
    if (!new RegExp(`^${versionForm.track}\\d+\\.\\d+$`).test(versionForm.version)) next.version = `版本号须为 ${versionForm.track}1.0 格式`;
    if (versionForm.track === 'T' && !versionForm.sourceVersionId) next.sourceVersionId = 'T 轨必须选择已发布 D 版本';
    setErrors(next); if (Object.keys(next).length) return;
    const payload = { ...versionForm, productId: Number(versionForm.productId), sourceVersionId: versionForm.sourceVersionId ? Number(versionForm.sourceVersionId) : null };
    const ok = await run(() => api.post<BomVersion>('/bom-versions', payload), versionForm.track === 'T' ? 'T 轨已派生，快照行已复制' : '清单版本已创建', async created => {
      await list.reload();
      openDetail(created.id);
    });
    if (ok) { setCreateOpen(false); setVersionForm(versionInitial); }
  }
  async function saveLine(event: FormEvent) {
    event.preventDefault(); if (!current) return;
    const next: Record<string, string> = {};
    if (!lineForm.materialId) next.materialId = '请选择物料';
    if (Number(lineForm.qty) <= 0) next.qty = '数量必须大于 0';
    if (!lineForm.lastEcn.trim()) next.lastEcn = '请输入最后变更单号，初版可填“初版”';
    if (lineForm.domain === '电子' && !lineForm.reference.trim()) next.reference = '电子行必须填写位号';
    setErrors(next); if (Object.keys(next).length) return;
    const payload = { ...lineForm, parentId: lineForm.parentId ? Number(lineForm.parentId) : null, materialId: Number(lineForm.materialId), qty: Number(lineForm.qty), lossRate: Number(lineForm.lossRate) };
    const ok = await run(() => lineEditing === 'new' ? api.post(`/bom-versions/${current.id}/lines`, payload) : api.patch(`/bom-lines/${(lineEditing as BomLine).id}`, payload), lineEditing === 'new' ? '清单行已新增' : '清单行已更新', refresh);
    if (ok) setLineEditing(null);
  }
  async function transition(action: string, extra: object = {}, message = '清单状态已更新') {
    if (!current) return false;
    return run(() => api.post(`/bom-versions/${current.id}/transition`, { action, ...extra }), message, refresh);
  }
  async function confirmTransition() {
    if (!confirm) return;
    const ok = await transition(confirm.action, {}, confirm.action === 'release' ? '清单已发布，不可变快照已生成' : confirm.action === 'obsolete' ? '清单版本已作废' : '清单已提交评审');
    if (ok) setConfirm(null);
  }
  async function freeze(event: FormEvent) {
    event.preventDefault();
    const ok = await transition('freeze', freezeForm, '冻结门已通过，清单工作区已冻结');
    if (ok) setFreezeOpen(false);
  }
  async function exportPackage() {
    if (!current) return;
    await run(() => download(`/bom-versions/${current.id}/package`, `BOM-${current.version}.xlsx`), '受控发布包已下载');
  }

  const compareCandidates = (list.data ?? []).filter(item => item.packageNo).map(item => ({ id: item.id, productId: item.productId, label: `${item.productCode} · ${item.version} · ${item.status}`, version: item.version, track: item.track, status: item.status, packageNo: item.packageNo }));
  const leftProductId = list.data?.find(item => item.id === compareLeft)?.productId;
  const versionActions = current && <div style={{ display: 'grid', gap: 8 }}>
    {current.packageNo && <Button variant="secondary" onClick={() => void exportPackage()} disabled={pending}><Download size={14} />下载历史发布包</Button>}
    {current.status === '草稿' && <Button onClick={() => setConfirm({ action: 'submit_review', title: '提交清单评审', description: '提交后工作区将锁定，评审通过后才能进入冻结。' })}><Send size={14} />提交评审</Button>}
    {current.status === '评审中' && <Button onClick={() => setFreezeOpen(true)}><LockKeyhole size={14} />评审并冻结</Button>}
    {current.status === '已冻结' && <Button onClick={() => setConfirm({ action: 'release', title: '发布受控清单', description: '发布将生成不可变快照与发布包编号，此后不能修改工作区。' })}><FileCheck2 size={14} />发布清单</Button>}
    {current.status === '已发布' && <Button variant="danger" onClick={() => setConfirm({ action: 'obsolete', title: '作废已发布清单', description: '作废不会删除历史快照。请确认已有替代版本并完成相关发放登记。', danger: true })}>作废版本</Button>}
  </div>;

  return <>
    <div className="legacy-banner">
      <strong>这是旧的产品级 BOM 模块，正在逐步退役。</strong>
      <span>新的结构清单在料号对象页：物料库 → 双击料号 → 展开版本文件夹 → BOM。此模块保留仅供查看历史数据，不再新增业务；功能迁移完成后会下线。</span>
    </div>
    <PageHeader eyebrow="清单生命周期（旧）" title="清单结构工作区" description="版本、结构与属性同屏联动；发布包仍是下游唯一受控引用。" actions={<><Button variant="secondary" onClick={() => { setCompareOpen(true); setCompareResult(null); setCompareError(null); setCompareLeft(current?.packageNo ? current.id : null); }}><GitCompare size={16} />BOM 对照</Button><Button onClick={() => { setErrors({}); setCreateOpen(true); }}><Plus size={16} />新建版本</Button></>} />
    {compareOpen ? <section className="card"><BomCompareView
      candidates={compareCandidates} rightCandidates={compareCandidates.filter(item => !leftProductId || item.productId === leftProductId)}
      leftId={compareLeft} rightId={compareRight} result={compareResult} comparing={comparing} error={compareError}
      onSelectLeft={id => { setCompareLeft(id); setCompareRight(null); setCompareResult(null); }} onSelectRight={id => { setCompareRight(id); setCompareResult(null); }}
      onCompare={() => void runCompare()} onRetry={() => void runCompare()} onClose={() => setCompareOpen(false)}
    /></section> : <>
      <Toolbar><SearchInput value={query} onChange={setQuery} placeholder="搜索版本、产品或发布包号" /><Select className="filter-select" value={track} onChange={event => setTrack(event.target.value)}>{['全部轨', 'D', 'T'].map(item => <option key={item} value={item}>{item === 'D' ? 'D 在研轨' : item === 'T' ? 'T 试产轨' : item}</option>)}</Select><Select className="filter-select" value={status} onChange={event => setStatus(event.target.value)}>{['全部状态', '草稿', '评审中', '已冻结', '已发布', '已作废'].map(item => <option key={item}>{item}</option>)}</Select><div className="toolbar-spacer" /><span className="muted" style={{ fontSize: 11 }}>{filtered.length} 个版本</span></Toolbar>
      <WorkspaceColumns
        leftLabel="清单版本导航" leftWidth={280} inspectorWidth={340}
        left={list.loading ? <WorkspaceState kind="loading" compact /> : list.error ? <WorkspaceState kind="error" compact description={list.error.message} onRetry={() => void list.reload()} /> : <div className="wb-inspector-list">{filtered.map(item => <button key={item.id} type="button" className="wb-tree-row" aria-selected={item.id === selectedId} onClick={() => openDetail(item.id)}>
          <span className={`track ${item.track}`}>{item.track}</span><span className="wb-tree-main"><span className="wb-tree-primary"><span>{item.version}</span><Badge>{item.status}</Badge></span><span className="wb-tree-secondary"><span>{item.productCode} · {item.productName}</span><span>{item.lineCount} 行 · {item.packageNo || '未发布'}</span></span></span>
        </button>)}</div>}
        center={selectedId === null ? <WorkspaceState kind="empty" title="请选择一个清单版本" description="从左侧版本导航选择对象，结构与属性会在同屏展开。" /> : <>
          <ContextToolbar title={current ? `${current.productCode} · ${current.version}` : '正在读取清单'} subtitle={current ? `${current.productName} · ${current.code}` : ''} meta={current && <Badge>{current.status}</Badge>}>
            {current?.status === '草稿' && lineTab === 'work' && <Button size="sm" onClick={() => openLine('new')}><Plus size={14} />新增顶层行</Button>}
            {current?.packageNo && <Tabs value={lineTab} onChange={changeLineTab} items={[{ value: 'work', label: '冻结工作区' }, { value: 'snapshot', label: '发布快照' }]} />}
          </ContextToolbar>
          <AsyncBoundary loading={detail.loading} error={detail.error} retry={() => void detail.reload()}>{current && <BomTree
            lines={currentLines} selectedId={selectedLineId} onSelect={selectLine} expandedIds={expandedIds}
            onToggle={id => setExpandedIds(previous => { const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next; })}
            header={<span>{lineTab === 'snapshot' ? '不可变发布快照' : current.status === '草稿' ? '草稿工作区' : '只读工作区'} · {currentLines.length} 行</span>}
          />}</AsyncBoundary>
        </>}
        inspector={<BomInspector
          mode={selectedLine ? 'line' : 'version'} version={current ?? null} line={selectedLine} parentLine={parentLine} path={selectedPath}
          loading={detail.loading} error={detail.error?.message} onRetry={() => void detail.reload()}
          onSelectParent={selectLine} actions={selectedLine && current?.status === '草稿' && lineTab === 'work' ? <div style={{ display: 'flex', gap: 8 }}><Button size="sm" onClick={() => openLine(selectedLine)}><Edit3 size={13} />编辑行</Button><Button size="sm" variant="secondary" onClick={() => { setLineEditing('new'); setErrors({}); setLineForm({ ...lineInitial, parentId: String(selectedLine.id), level: String(selectedLine.level + 1) }); }}><Plus size={13} />新增子行</Button><Button size="sm" variant="danger" onClick={() => setDeleteLine(selectedLine)}><Trash2 size={13} />删除</Button></div> : versionActions}
          notes={<p>冻结门要求评审通过；发布门校验有效料号、电子位号、完整树结构与日期。发布后行和快照均不可修改。</p>}
        />}
      />
    </>}

    <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="新建清单版本" description="D 轨用于在研迭代，T 轨从已发布 D 版本一键派生并复制快照行。" footer={<><Button variant="secondary" onClick={() => setCreateOpen(false)}>取消</Button><Button loading={pending} onClick={() => document.getElementById('version-submit')?.click()}>创建草稿</Button></>}><form className="form-grid" onSubmit={saveVersion}>
      <Field label="所属产品" required error={errors.productId}><Select value={versionForm.productId} onChange={event => setVersionForm({ ...versionForm, productId: event.target.value, sourceVersionId: '', sourceVersion: '' })}><option value="">请选择产品</option>{products.data?.map(product => <option key={product.id} value={product.id}>{product.code} · {product.name}</option>)}</Select></Field>
      <Field label="版本轨" required><Select value={versionForm.track} onChange={event => { const nextTrack = event.target.value as 'D' | 'T'; setVersionForm({ ...versionForm, track: nextTrack, version: versionForm.version.replace(/^[DT]/, nextTrack), sourceVersionId: nextTrack === 'D' ? '' : versionForm.sourceVersionId, sourceVersion: nextTrack === 'D' ? '' : versionForm.sourceVersion }); }}><option value="D">D · 在研轨</option><option value="T">T · 试产轨</option></Select></Field>
      <Field label="版本号" required error={errors.version}><Input className="mono" value={versionForm.version} onChange={event => setVersionForm({ ...versionForm, version: event.target.value })} /></Field>
      <Field label="派生来源" required={versionForm.track === 'T'} error={errors.sourceVersionId} hint={versionForm.track === 'T' ? '选择后一键复制已发布 D 版本的全部快照行，无需逐行重录' : undefined}><Select value={versionForm.sourceVersionId} disabled={versionForm.track === 'D'} onChange={event => { const source = publishedVersions.find(item => item.id === Number(event.target.value)); setVersionForm({ ...versionForm, sourceVersionId: event.target.value, sourceVersion: source?.version ?? '' }); }}><option value="">{versionForm.track === 'D' ? 'D 轨无需来源' : '选择已发布 D 版本'}</option>{publishedVersions.map(version => <option key={version.id} value={version.id}>{version.productCode} · {version.version} · {version.packageNo}</option>)}</Select></Field>
      <Field label="来源变更单"><Input value={versionForm.sourceEcn} onChange={event => setVersionForm({ ...versionForm, sourceEcn: event.target.value })} placeholder="ECN 编号（可选）" /></Field>
      <div className="span-2"><Field label="备注"><Textarea value={versionForm.remark} onChange={event => setVersionForm({ ...versionForm, remark: event.target.value })} /></Field></div><div className="span-2 notice"><GitFork size={16} /><span>创建后为草稿状态。请维护完整行集，再依次提交评审、冻结与发布。</span></div><button id="version-submit" type="submit" hidden />
    </form></Modal>

    <Modal open={lineEditing !== null} onClose={() => setLineEditing(null)} title={lineEditing === 'new' ? '新增清单行' : '编辑清单行'} description="仅草稿工作区可编辑。电子行必须填写位号。" wide footer={<><Button variant="secondary" onClick={() => setLineEditing(null)}>取消</Button><Button loading={pending} onClick={() => document.getElementById('line-submit')?.click()}>保存清单行</Button></>}><form className="form-grid" onSubmit={saveLine}>
      <Field label="功能物料" required error={errors.materialId}><Select value={lineForm.materialId} onChange={event => { const material = materials.data?.find(item => item.id === Number(event.target.value)); setLineForm({ ...lineForm, materialId: event.target.value, unit: material?.unit ?? lineForm.unit, drawingNo: lineForm.drawingNo || material?.drawingNo || '' }); }}><option value="">选择 FM 物料</option>{materials.data?.filter(item => item.lifecycle === '发布').map(material => <option value={material.id} key={material.id}>{material.materialNo} · {material.name} · {material.spec}</option>)}</Select></Field>
      <Field label="父行"><Select value={lineForm.parentId} onChange={event => { const parent = current?.lines.find(line => line.id === Number(event.target.value)); setLineForm({ ...lineForm, parentId: event.target.value, level: parent ? String(parent.level + 1) : '1' }); }}><option value="">无 · 顶层行</option>{lineEditing && current?.lines.filter(line => line.id !== (lineEditing === 'new' ? -1 : lineEditing.id)).map(line => <option key={line.id} value={line.id}>{'　'.repeat(Math.max(0, line.level - 1))}{line.fmNo} · {line.materialName}</option>)}</Select></Field>
      <Field label="层级（由父行自动推导）"><Input type="number" value={lineForm.level} readOnly /></Field>
      <Field label="专业域" required><Select value={lineForm.domain} onChange={event => setLineForm({ ...lineForm, domain: event.target.value as BomLine['domain'] })}>{['结构', '电子', '软件', '通用'].map(item => <option key={item}>{item}</option>)}</Select></Field>
      <Field label="位号" required={lineForm.domain === '电子'} error={errors.reference}><Input value={lineForm.reference} onChange={event => setLineForm({ ...lineForm, reference: event.target.value })} placeholder="R1, C2, U1" /></Field>
      <Field label="图纸号"><Input value={lineForm.drawingNo} onChange={event => setLineForm({ ...lineForm, drawingNo: event.target.value })} /></Field>
      <Field label="数量" required error={errors.qty}><Input type="number" min="0.0001" step="any" value={lineForm.qty} onChange={event => setLineForm({ ...lineForm, qty: event.target.value })} /></Field>
      <Field label="单位" required><Select value={lineForm.unit} onChange={event => setLineForm({ ...lineForm, unit: event.target.value })}>{['个', '套', '件', '米', '千克', '卷', '批'].map(item => <option key={item}>{item}</option>)}</Select></Field>
      <Field label="损耗率（%）"><Input type="number" min="0" max="100" step="any" value={lineForm.lossRate} onChange={event => setLineForm({ ...lineForm, lossRate: event.target.value })} /></Field>
      <Field label="替代组"><Input value={lineForm.substituteGroup} onChange={event => setLineForm({ ...lineForm, substituteGroup: event.target.value })} /></Field>
      <Field label="最后变更单" required error={errors.lastEcn}><Input value={lineForm.lastEcn} onChange={event => setLineForm({ ...lineForm, lastEcn: event.target.value })} /></Field>
      <div style={{ display: 'flex', alignItems: 'end', paddingBottom: 10 }}><Checkbox label="试产特采标记" checked={lineForm.specialFlag} onChange={event => setLineForm({ ...lineForm, specialFlag: event.target.checked })} /></div>
      <div className="span-2"><Field label="备注"><Textarea value={lineForm.remark} onChange={event => setLineForm({ ...lineForm, remark: event.target.value })} /></Field></div><button id="line-submit" type="submit" hidden />
    </form></Modal>

    <Modal open={freezeOpen} onClose={() => setFreezeOpen(false)} title="评审与冻结（F-GATE）" description="冻结前请确认专业行完整、无 P0/P1 缺陷、料号有效、父子无断裂、图纸受控且评审留痕齐全。" footer={<><Button variant="secondary" onClick={() => setFreezeOpen(false)}>取消</Button><Button loading={pending} onClick={() => document.getElementById('freeze-submit')?.click()}>通过门禁并冻结</Button></>}><form className="form-grid" onSubmit={freeze}><Field label="评审结论" required><Select value={freezeForm.reviewResult} onChange={event => setFreezeForm({ ...freezeForm, reviewResult: event.target.value })}><option>通过</option><option>有条件通过</option></Select></Field><Field label="评审日期" required><Input type="date" value={freezeForm.reviewDate} onChange={event => setFreezeForm({ ...freezeForm, reviewDate: event.target.value })} /></Field><Field label="冻结日期" required><Input type="date" value={freezeForm.freezeDate} onChange={event => setFreezeForm({ ...freezeForm, freezeDate: event.target.value })} /></Field><button id="freeze-submit" type="submit" hidden /></form></Modal>
    <ConfirmDialog open={confirm !== null} onClose={() => setConfirm(null)} title={confirm?.title ?? ''} description={confirm?.description ?? ''} confirmText={confirm?.action === 'release' ? '确认发布' : confirm?.action === 'obsolete' ? '确认作废' : '提交评审'} danger={confirm?.danger} loading={pending} onConfirm={() => void confirmTransition()} />
    <ConfirmDialog open={deleteLine !== null} onClose={() => setDeleteLine(null)} title="删除清单行" description={`确认从草稿删除 ${deleteLine?.fmNo ?? ''} · ${deleteLine?.materialName ?? ''}？存在子行时需先删除子行。`} confirmText="删除行" danger loading={pending} onConfirm={() => { if (!deleteLine) return; void run(() => api.delete(`/bom-lines/${deleteLine.id}`), '清单行已删除', refresh).then(ok => { if (ok) setDeleteLine(null); }); }} />
  </>;
}
