import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Download, FileSpreadsheet, FileWarning, Layers, RefreshCw, Upload } from 'lucide-react';
import { ApiError, download } from '../../api';
import { Button, EmptyState, LoadingBlock, Modal, useToast } from '../../components/ui';
import { useAuth } from '../../auth';
import { erpApi, type ErpBatchDetail, type ErpBatchSummary, type ErpCategoryLeaf, type ErpQueueItem, type ErpReceiptAudit, type ErpReceiptResult, type ErpRiskReport } from './api';
import { erpBatchGuidance } from './erpWorkflow';
import { releaseApi } from '../release/api';
import type { ReleasePublishQueue } from '../release/types';
import './erp.css';

const fmt = (value?: string | null) => value
  ? new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(value))
  : '—';

 
const RECEIPT_STATUS_LABEL: Record<string, string> = {
  accepted: '新增', unchanged: '无变化', rejected: '拒绝', missing: '缺码',
  conflict: '冲突（不写入）', needs_confirm: '待确认（不写入）',
};

/** 历史风险的三类问题：错类编码、分类错配、用途无证据（fix4） */
const RISK_KIND_LABEL: Record<string, string> = {
  code: '错类编码', category: '分类错配', usage: '用途待核',
};

export default function ErpBatchPage({ embedded = false }: { embedded?: boolean } = {}) {
  const { user } = useAuth();
  const canExport = Boolean(user && (user.isAdmin || user.permissions.includes('material.export')));
  /** 岗位页：没有 erp.view 就不发请求，直接说明这是谁的页面（别让 4 个 403 冒充"读取失败"） */
  const canViewErp = Boolean(user && (user.isAdmin || user.permissions.includes('erp.view')));
  const { toast } = useToast();
  const [queue, setQueue] = useState<ErpQueueItem[]>([]);
  const [adminStatus, setAdminStatus] = useState<{ configured: boolean; users: string[]; note: string } | null>(null);
  const [batches, setBatches] = useState<ErpBatchSummary[]>([]);
  const [leaves, setLeaves] = useState<ErpCategoryLeaf[]>([]);
  const [picked, setPicked] = useState<number[]>([]);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [detail, setDetail] = useState<ErpBatchDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [pane, setPane] = useState<'queue' | 'batch'>('queue');
  const [publishQueue, setPublishQueue] = useState<ReleasePublishQueue | null>(null);
  const [confirmId, setConfirmId] = useState<number | null>(null);
  const currentId = useRef<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [receiptFile, setReceiptFile] = useState<File | null>(null);
  const [receiptMode, setReceiptMode] = useState<'table' | 'list'>('table');
  const [receipt, setReceipt] = useState<ErpReceiptResult | null>(null);
  /** 仅名称+规格匹配的行，需要办理人逐行勾选确认（按清单行号记） */
  const [confirmedRows, setConfirmedRows] = useState<number[]>([]);
  const [audit, setAudit] = useState<ErpReceiptAudit | null>(null);
  /** 历史批次风险（只读）：哪些批次已经带着错类/错号、文件出没出去 */
  const [risk, setRisk] = useState<ErpRiskReport | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const exportInFlightRef = useRef(false);
  const currentDetail = detail && detail.batchId === activeId ? detail : null;
  const canConfirm = Boolean(user?.isAdmin || user?.permissions.includes('erp.confirm'));
  const missingCodes = currentDetail?.items.filter(item => !item.erpCode).length ?? 0;
  const complete = Boolean(currentDetail?.items.length && currentDetail.items.every(item => item.releaseStatus === 'published'));
  const step = pane === 'queue' || !currentDetail ? 0 : currentDetail.status === 'draft' ? 1
    : !currentDetail.orgFile ? (missingCodes ? 2 : 3) : complete ? 5 : 4;
  const steps = ['领取组批', '导出基础表', '回填 ERP 编码', '生成组织表', '确认 ERP 审核'];
  const confirmRow = publishQueue?.ready.find(row => row.itemId === confirmId && row.batchId === activeId);

  const guidance = useMemo(
    () => currentDetail ? erpBatchGuidance(currentDetail, canExport) : null,
    [currentDetail, canExport],
  );

  const loadQueue = useCallback(async () => {
    const data = await erpApi.queue();
    setQueue(data.items);
    setAdminStatus(data.materialAdmin);
    setPicked((current) => current.filter((id) => data.items.some((item) => item.releaseItemId === id)));
    return data.items;
  }, []);

  const loadBatches = useCallback(async () => {
    const data = await erpApi.batches();
    setBatches(data.batches);
    return data.batches;
  }, []);

  const loadDetail = useCallback(async (id: number) => {
    const data = await erpApi.batch(id);
    if (currentId.current !== id) return;
    setDetail(data);
    if (canConfirm && data.orgFile) {
      const queue = await releaseApi.publishQueue();
      if (currentId.current === id) setPublishQueue(queue);
    }
  }, [canConfirm]);

  const revealCurrentBatch = () => {
    window.requestAnimationFrame(() => {
      pageRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    });
  };

  const selectBatch = (id: number) => {
    if (busy) return;
    currentId.current = id;
    setPane('batch'); setConfirmId(null); setPublishQueue(null); setReceiptFile(null); setReceipt(null); setConfirmedRows([]);
    setActiveId(id);
    setDetail((current) => current?.batchId === id ? current : null);
    revealCurrentBatch();
    setError(null); void loadDetail(id).catch((caught) => { if (currentId.current === id) setError(caught); });
  };

  /**
   * 风险清单是只读的旁证，读失败不该把整页打成"待办读取失败"：
   * 主流程（组批/导出/回填）照常可用，只是少一块提示。
   */
  const loadRisk = useCallback(async () => {
    try {
      setRisk(await erpApi.riskReport());
    } catch {
      setRisk(null);
    }
  }, []);

  const reload = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const [, list] = await Promise.all([loadQueue(), loadBatches(), loadRisk()]);
      if (activeId !== null && list.some((row) => row.batchId === activeId)) await loadDetail(activeId);
    } catch (caught) {
      setError(caught);
    } finally {
      setLoading(false);
    }
  }, [activeId, loadBatches, loadDetail, loadQueue, loadRisk]);

  useEffect(() => {
    if (!canViewErp) { setLoading(false); return; }
    void (async () => {
      setLoading(true);
      try {
        const [waiting, list, cats] = await Promise.all([loadQueue(), loadBatches(), erpApi.categories(), loadRisk()]);
        setLeaves(cats.items);
        if (list.length > 0 && activeId === null) {
          const first = list[0];
          currentId.current = first.batchId;
          setPane(waiting.length ? 'queue' : 'batch');
          setActiveId(first.batchId);
          await loadDetail(first.batchId);
        }
      } catch (caught) { setError(caught); }
      finally { setLoading(false); }
    })();
    // 首次进入只拉一次；后续由 reload / 操作驱动
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const unresolved = useMemo(() => queue.filter((row) => !row.category.code).length, [queue]);

  const toggle = (id: number) => {
    setPicked((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id]);
  };

  const createBatch = async () => {
    if (!picked.length) return;
    setBusy(true);
    try {
      const result = await erpApi.create(picked);
      toast(`已领 ${result.itemCount} 颗到 ${result.batchNo}`);
      setPicked([]);
      currentId.current = result.batchId;
      setPane('batch'); setReceiptFile(null); setReceipt(null); setConfirmedRows([]); setConfirmId(null); setPublishQueue(null);
      setActiveId(result.batchId);
      await Promise.all([loadQueue(), loadBatches()]);
      await loadDetail(result.batchId);
      revealCurrentBatch();
    } catch (caught) {
      toast(caught instanceof ApiError ? caught.message : '组批失败', 'error');
    } finally { setBusy(false); }
  };

  const confirmAsset = async (itemId: number, value: string) => {
    if (!detail || !value) return;
    setBusy(true);
    try {
      await erpApi.setAsset(detail.batchId, itemId, value === '1' ? 1 : 0);
      await loadDetail(detail.batchId);
    } catch (caught) {
      toast(caught instanceof ApiError ? caught.message : '资产标记未保存', 'error');
    } finally { setBusy(false); }
  };

  const confirmCategory = async (itemId: number, code: string) => {
    if (!detail) return;
    if (!code) return;
    setBusy(true);
    try {
      await erpApi.setCategory(detail.batchId, itemId, code);
      await loadDetail(detail.batchId);
    } catch (caught) {
      toast(caught instanceof ApiError ? caught.message : '分类未保存', 'error');
    } finally { setBusy(false); }
  };

  const doExport = async () => {
    if (!detail || detail.status !== 'draft' || !canExport || exportInFlightRef.current) return;
    exportInFlightRef.current = true;
    setBusy(true);
    try {
      const result = await erpApi.exportBatch(detail.batchId);
      toast(`${result.batchNo} 已导出 ${result.rows} 行`);
      await Promise.all([loadBatches(), loadDetail(detail.batchId)]);
      await download(`/erp/batches/${detail.batchId}/download`, result.file);
    } catch (caught) {
      toast(caught instanceof ApiError ? caught.message : '导出或下载失败，可从当前批次重下', 'error');
    } finally {
      exportInFlightRef.current = false;
      setBusy(false);
    }
  };

  const doPreviewReceipt = async () => {
    if (!detail || !receiptFile) return;
    setBusy(true); setReceipt(null);
    try {
      setConfirmedRows([]);
      setReceipt(receiptMode === 'table'
        ? await erpApi.previewReceipt(detail.batchId, receiptFile)
        : await erpApi.previewReceiptList(detail.batchId, receiptFile));
    } catch (caught) {
      toast(caught instanceof ApiError ? caught.message : '预览失败', 'error');
    } finally { setBusy(false); }
  };

  const doCommitReceipt = async () => {
    if (!detail || !receiptFile) return;
    setBusy(true);
    try {
      const confirm = (receipt?.rows ?? [])
        .filter((row) => row.needsConfirm && row.status === 'needs_confirm'
          && row.sourceRow !== null && row.targetItemId !== null && confirmedRows.includes(row.sourceRow))
        .map((row) => ({ sourceRow: row.sourceRow as number, itemId: row.targetItemId as number }));
      const result = receiptMode === 'table'
        ? await erpApi.commitReceipt(detail.batchId, receiptFile)
        : await erpApi.commitReceiptList(detail.batchId, receiptFile, confirm);
      setReceipt(result);
      toast(result.accepted > 0 ? `已回填 ${result.accepted} 行` : '没有新增编码（可能都已回填）');
      setReceiptFile(null);
      await Promise.all([loadBatches(), loadDetail(detail.batchId)]);
    } catch (caught) {
      toast(caught instanceof ApiError ? caught.message : '导入失败', 'error');
    } finally { setBusy(false); }
  };

  /**
   * 基础表三项必录开关：随选随存（一次一项），默认「否」。
   * 只在首次导出前可改；导出后后端会拒绝，界面也收成只读文本。
   */
  const changeSwitch = async (key: 'versionControl' | 'affectInv' | 'affectPlan', value: string) => {
    if (!detail || (value !== '是' && value !== '否')) return;
    setBusy(true);
    try {
      const updated = await erpApi.setBaseSwitches(detail.batchId, { [key]: value });
      setDetail(updated);
      toast(`已设为「${value}」；导出后不可再改`);
    } catch (caught) {
      toast(caught instanceof ApiError ? caught.message : '开关未保存', 'error');
    } finally { setBusy(false); }
  };

   
  const loadAudit = async () => {
    setBusy(true);
    try {
      setAudit(await erpApi.receiptAudit());
    } catch (caught) {
      toast(caught instanceof ApiError ? caught.message : '对账读取失败', 'error');
    } finally { setBusy(false); }
  };

  const doExportOrg = async () => {
    if (!detail) return;
    setBusy(true);
    try {
      const result = await erpApi.exportOrg(detail.batchId);
      toast(`组织公共信息表已生成（${result.rows} 行）`);
      await Promise.all([loadBatches(), loadDetail(detail.batchId)]);
      await download(`/erp/batches/${detail.batchId}/org/download`, result.file);
    } catch (caught) {
      toast(caught instanceof ApiError ? caught.message : '组织表生成或下载失败，可从当前批次重下', 'error');
    } finally { setBusy(false); }
  };

  const downloadOrg = (detailView: ErpBatchDetail) => {
    void download(`/erp/batches/${detailView.batchId}/org/download`, detailView.orgFile ?? `${detailView.batchNo}-org.xlsx`)
      .catch((caught: unknown) => toast(caught instanceof ApiError ? caught.message : '下载失败', 'error'));
  };

  const downloadFile = (detailView: ErpBatchDetail) => {
    void download(`/erp/batches/${detailView.batchId}/download`, detailView.exportFile ?? `${detailView.batchNo}.xlsx`)
      .catch((caught: unknown) => toast(caught instanceof ApiError ? caught.message : '下载失败', 'error'));
  };

  const finishErp = async () => {
    if (!currentDetail || !confirmRow || busy) return;
    setBusy(true);
    try {
      const result = await releaseApi.publishItem(confirmRow.itemId, '物料管理员确认 ERP 已审核');
      toast(`已发布 ${confirmRow.plmNo} / ${result.revisionLabel}`);
      setConfirmId(null);
      await Promise.all([loadBatches(), loadDetail(currentDetail.batchId)]);
      window.dispatchEvent(new Event('plm-workflow-changed'));
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : '确认失败，请刷新后再试', 'error');
    } finally { setBusy(false); }
  };
  const itemTable = currentDetail && (
      <div className="erp-table-wrap">
      <table className="erp-table">
        <thead><tr><th>行号</th><th>申请来源</th><th>物料</th><th>规格</th><th>单位</th><th>ERP 分类</th><th>ERP 编码</th><th>资产</th><th>冻结资料</th><th>状态</th></tr></thead>
        <tbody>
          {currentDetail.items.map((item) => <tr key={item.id}>
            <td className="mono">{item.rowNo ?? '—'}</td>
            <td><span className="mono">{item.requestNo}</span><span className="erp-sub">条目 {item.releaseItemId}</span></td>
            <td>
              <strong>{item.erpName ?? item.name}</strong>
              <span className="erp-sub">
                {item.erpName && item.erpName !== item.name ? `PLM 名「${item.name}」 · ` : ''}
                {item.plmNo ?? '未发号'} · 版本 {item.revisionLabel ?? '—'}
              </span>
            </td>
            <td>{item.spec ?? '—'}</td>
            <td className="mono">{item.unit || '—'}</td>
            <td>
              {currentDetail.status === 'draft'
                ? <select className="erp-select" value={item.category.code ?? ''} aria-label={`ERP 分类 · ${item.name}`} disabled={busy || !canExport}
                  onChange={(event) => void confirmCategory(item.id, event.target.value)}>
                  <option value="">{item.category.code ? '重新选择…' : '选择 ERP 末级分类…'}</option>
                  {/* 只列这颗料财务类别分支下的末级：5 类产成品不该在候选里看见 10 半成品 */}
                  {leaves
                    .filter((leaf) => item.financialCategory === null
                      || leaf.rootCode === String(item.financialCategory))
                    .map((leaf) => <option key={leaf.code} value={leaf.code}>{leaf.code} {leaf.name}</option>)}
                </select>
                : <>{item.category.code ? <><span className="mono">{item.category.code}</span> {item.category.name}</> : <span className="erp-warn">未确认</span>}</>}
              {item.financialCategory !== null && <span className="erp-sub">
                财务类别 {item.financialCategory}：只列同类末级
              </span>}
              {/* fix4：用途证据。旧批次没有证据时提前说清，别等组织表才被拦 */}
              {item.financialCategory === 3 && item.usageEvidence.source === 'none' && <span className="erp-sub erp-warn">
                用途：无证据（待核）—— 该版本缺成熟度，回填与组织表都不会凭 1/3 前缀放行
              </span>}
              {item.financialCategory === 3 && item.usageEvidence.source !== 'none' && <span className="erp-sub">
                用途依据：{item.usageEvidence.detail}
              </span>}
              {item.category.code && <span className="erp-sub">{item.category.source === 'manual' ? `人工确认：${item.confirmedBy ?? ''}` : '由技术分类解析'}</span>}
              {/* 有分类也要显示问题：fix2 之前存进去的错配行，靠这一行字才看得见 */}
              {item.category.problem && <span className="erp-sub erp-warn">{item.category.problem}</span>}
            </td>
            <td>{item.erpCode ? <span className="mono">{item.erpCode}</span> : <span className="erp-warn">未回填</span>}</td>
            <td>
              {item.isFixedAsset === null
                ? <select className="erp-select erp-select-sm" value="" aria-label={`固定资产 · ${item.name}`} disabled={busy || !canExport || Boolean(currentDetail.orgFile)}
                  onChange={(event) => void confirmAsset(item.id, event.target.value)}>
                  <option value="">确认资产…</option>
                  <option value="0">否</option>
                  <option value="1">是</option>
                </select>
                : <>{item.isFixedAsset ? '是' : '否'}{item.assetSource === 'manual' && <span className="erp-sub">人工确认</span>}</>}
            </td>
            <td>{item.frozenFiles.rd} / {item.frozenFiles.purchase} 份</td>
            <td>{item.erpCode ? '已回填' : item.status === 'exported' ? '待回填' : '已领取'}</td>
          </tr>)}
        </tbody>
      </table>
      </div>

  );

  if (!canViewErp) {
    return <div className="erp-page erp-workspace-page">
      <div className="wb-context-toolbar rl-toolbar">
        <div className="rl-toolbar-main"><h1>ERP 组批</h1><p>本页只对物料管理员岗位开放（erp.view）。</p></div>
      </div>
      <section className="card state-card" style={{ marginTop: 14 }}>
        <h3>当前账号没有 ERP 组批权限</h3>
        <p>组批、两表导出与回单由物料管理员办理；工程师在「流程中心」发起并跟踪进度即可。</p>
        <Button size="sm" variant="secondary" onClick={() => { window.location.hash = '/release-center'; }}>去打开流程中心</Button>
      </section>
    </div>;
  }

  return <div ref={pageRef} className="erp-page erp-workspace-page erp-guided">
    <header className="wb-context-toolbar rl-toolbar">
      <div className="rl-toolbar-main">{embedded ? <h2>物料管理员办理</h2> : <h1>物料管理员办理</h1>}</div>
      <Button size="sm" variant="secondary" onClick={() => void reload()} disabled={busy}><RefreshCw size={14}/>刷新</Button>
    </header>
    {loading && <LoadingBlock/>}
    {error != null && <div role="alert" className="erp-next"><AlertCircle size={15}/> {error instanceof Error ? error.message : String(error)} <Button size="sm" variant="secondary" onClick={() => void reload()}>重新读取</Button></div>}
    {adminStatus && !adminStatus.configured && <p role="alert" className="erp-warn">{adminStatus.note}</p>}
    {!loading && error === null && <>
      <div className="erp-guided-nav">
        <button type="button" aria-pressed={pane === 'queue'} onClick={() => setPane('queue')} disabled={busy}>待领取 · {queue.length}</button>
        <label>继续已有批次 <select aria-label="继续已有批次" value={pane === 'batch' ? activeId ?? '' : ''} disabled={busy || !batches.length}
          onChange={e => { if (e.target.value) selectBatch(Number(e.target.value)); }}>
          <option value="">选择批次</option>{batches.map(b => <option value={b.batchId} key={b.batchId}>{b.batchNo} · {b.itemCount} 颗</option>)}
        </select></label>
      </div>
      <ol className="erp-guided-steps" aria-label="办理进度">{steps.map((name,index) =>
        <li key={name} className={index === step ? 'current' : index < step ? 'done' : ''} aria-current={index === step ? 'step' : undefined}>
          <span>{index < step ? '✓' : index + 1}</span>{name}
        </li>)}</ol>
    </>}
    {!loading && error === null && pane === 'queue' && <section id="erp-queue" className="erp-section">
      <h2><Layers size={15} />待领条目 <span className="erp-count">{queue.length}</span></h2>
      <p className="erp-sub">
        勾选本次准备录入 ERP 的物料。{unresolved > 0 && <>
          其中 {unresolved} 条物料没有可自动解析的 ERP 分类，领取后需在批次里逐行选择。
        </>}
      </p>
      {queue.length === 0
        ? <EmptyState title="没有可领取的已审条目" description="审批人在「流程中心」同意条目后，会出现在这里。" />
        : <>
          <div className="erp-toolbar">
            <label className="erp-check">
              <input type="checkbox"
                checked={picked.length === queue.length && queue.length > 0}
                onChange={(event) => setPicked(event.target.checked ? queue.map((row) => row.releaseItemId) : [])} />
              全选
            </label>
            <span className="erp-sub">已选 {picked.length} 颗</span>
            <Button size="sm" disabled={!canExport || picked.length === 0} loading={busy} onClick={() => void createBatch()}>
              领取并创建批次
            </Button>
            {!canExport && <span className="erp-warn">当前账号没有导出权限（material.export），只能查看。</span>}
          </div>
          <div className="erp-table-wrap">
          <table className="erp-table">
            <thead><tr>
              <th aria-label="选择" /><th>申请来源</th><th>物料</th><th>规格</th><th>版本</th><th>单位</th><th>ERP 分类</th><th>冻结资料</th><th>通过时间</th>
            </tr></thead>
            <tbody>
              {queue.map((row) => <tr key={row.releaseItemId} className={picked.includes(row.releaseItemId) ? 'picked' : undefined}>
                <td><input type="checkbox" aria-label={`领取 ${row.name}`} checked={picked.includes(row.releaseItemId)} onChange={() => toggle(row.releaseItemId)} /></td>
                <td><span className="mono">{row.requestNo}</span><span className="erp-sub">条目 {row.releaseItemId}</span></td>
                <td><strong>{row.name}</strong><span className="erp-sub">{row.plmNo ?? '未发号'}</span></td>
                <td>{row.spec ?? '—'}</td>
                <td>{row.revisionLabel ?? '草稿'}</td>
                <td className="mono">{row.unit || '—'}</td>
                <td>{row.category.code
                  ? <><span className="mono">{row.category.code}</span> {row.category.name}</>
                  : <span className="erp-warn">待确认</span>}</td>
                <td>{row.frozenFiles.rd} / {row.frozenFiles.purchase} 份</td>
                <td>{fmt(row.approvedAt)}</td>
              </tr>)}
            </tbody>
          </table>
          </div>
        </>}
    </section>}


    {!loading && error === null && pane === 'batch' && !currentDetail && <p role="status">正在读取批次…</p>}
    {!loading && error === null && pane === 'batch' && currentDetail && <section className="erp-section erp-guided-work">
      <div className="erp-guided-heading"><div><p className="erp-sub">{currentDetail.batchNo} · {currentDetail.items.length} 颗物料</p>
      <h2>{step === 5 ? '本批物料全部已发布' : steps[step]}</h2></div>
      {step === 1 && guidance?.actionKind === 'export' && <Button size="sm" loading={busy} onClick={() => void doExport()}><Download size={14}/>导出基础信息表</Button>}
      {step === 3 && <Button size="sm" loading={busy} disabled={!canExport || Boolean(guidance?.missingAssets)} onClick={() => void doExportOrg()}><Download size={14}/>生成并下载组织表</Button>}
      </div>
      {step === 1 && <p className="erp-sub">{guidance?.actionKind === 'fix-details' ? '请在下表补齐分类或核对用途，再导出。' : '下载基础信息表，在 ERP 建号后回到本批次。'}</p>}
      {step === 1 && guidance?.missingUsageEvidence ? <p className="erp-warn">有 {guidance.missingUsageEvidence} 项缺少用途依据，请先核对申请。</p> : null}
      {step === 3 && <p className="erp-sub">{guidance?.missingAssets ? '请在下表确认资产属性，再生成组织公共信息表。' : '所有编码已回填，下载组织公共信息表并导入 ERP。'}</p>}
      {(step === 1 || (step === 3 && Boolean(guidance?.missingAssets))) && <>
        {itemTable}
</>}
      {step === 1 && <details className="erp-guided-extra"><summary>基础表选项</summary>
      <div className="erp-switches">
        <h3>基础表组织配置（三项必录，默认否）</h3>
        <p className="erp-sub">
          启用版本管理 / 影响库存 / 影响计划：只在<strong>首次导出前</strong>可改；导出后 ERP 已收到文件，改这里不会改回文件。
          这里<strong>不影响</strong>组织表的供应属性开关（那十个开关按物料属性规则表生成）。
        </p>
        <div className="erp-switch-row">
          {([
            ['versionControl', '启用版本管理', 'AC 列'],
            ['affectInv', '影响库存', 'AD 列'],
            ['affectPlan', '影响计划', 'AE 列'],
          ] as const).map(([key, label, column]) => <label key={key} className="erp-switch-item">
            <span>{label}<span className="erp-sub">{column}</span></span>
            {currentDetail.status === 'draft'
              ? <select className="erp-select erp-select-sm" value={currentDetail.baseSwitches[key]} disabled={busy || !canExport}
                onChange={(event) => void changeSwitch(key, event.target.value)}>
                <option value="否">否</option>
                <option value="是">是</option>
              </select>
              : <b>{currentDetail.baseSwitches[key]}</b>}
          </label>)}
        </div>
      </div>

</details>}
      {step === 2 && <div className="erp-receipt">
        <h3><Upload size={14} />ERP 发号回填</h3>
        <div className="erp-mode">
          <button type="button" className={receiptMode === 'table' ? 'active' : ''} onClick={() => { setReceiptMode('table'); setReceipt(null); setReceiptFile(null); setConfirmedRows([]); }}>本批基础表</button>
          <button type="button" className={receiptMode === 'list' ? 'active' : ''} onClick={() => { setReceiptMode('list'); setReceipt(null); setReceiptFile(null); setConfirmedRows([]); }}>发号结果清单</button>
        </div>
        <p className="erp-sub">
          {receiptMode === 'table'
            ? '用本批导出的文件，把「编码」列填上后原样上传；按行号 + 名称 + 规格逐行核对，贴错行会被拒绝。'
            : '上传 ERP 给的清单（编码/名称/规格，可选旧编码）；不看行序，按旧编码或名称+规格匹配，同名异规格不会互相顶替。'}
          重复导入同一份是幂等的；冲突/重码/缺码逐行说明，不会写坏已回填的号。
        </p>
        <div className="erp-receipt-actions">
          <input key={receiptMode + String(activeId)} aria-label="选择 ERP 编码回填文件" type="file" accept=".xlsx" disabled={busy}
            onChange={(event) => { setReceiptFile(event.target.files?.[0] ?? null); setReceipt(null); }} />
          <Button size="sm" variant="secondary" disabled={!receiptFile || !canConfirm} loading={busy} onClick={() => void doPreviewReceipt()}>
            核对编码
          </Button>
          <Button size="sm" disabled={!receiptFile || !receipt || !canConfirm} loading={busy} onClick={() => void doCommitReceipt()}>
            确认回填
          </Button>
          {receiptFile && <span className="erp-sub">{receiptFile.name}</span>}
        </div>
        {receipt && <>
          <div className="erp-receipt-summary">
            <span>共 {receipt.total} 行</span>
            <span className="ok">新增 {receipt.accepted}</span>
            <span>无变化 {receipt.unchanged}</span>
            <span className={receipt.rejected ? 'bad' : ''}>拒绝 {receipt.rejected}</span>
            <span className={receipt.missing ? 'bad' : ''}>缺码 {receipt.missing}</span>
            <span className={receipt.conflict ? 'bad' : ''}>冲突 {receipt.conflict}</span>
            <span className={receipt.needsConfirm ? 'bad' : ''}>待确认 {receipt.needsConfirm}</span>
            <span className={receipt.orgReady ? 'ok' : ''}>{receipt.orgReady ? '可以生成组织表' : '还不能生成组织表'}</span>
          </div>
          {receipt.needsConfirm > 0 && <p className="erp-sub erp-warn">
            仅凭名称 + 规格匹配的行必须逐行勾选确认；未勾选的行不会写入。确认后重新点「确认回填」。
          </p>}
          <div className="erp-table-wrap">
          <table className="erp-table erp-receipt-table">
            <thead><tr>
              <th>批次行 / 清单行</th><th>物料</th><th>编码</th><th>匹配依据</th><th>结果</th><th>说明</th><th>确认</th>
            </tr></thead>
            <tbody>
              {receipt.rows.map((row, index) => <tr key={`${row.rowNo}-${row.sourceRow}-${index}`}
                className={row.status === 'conflict' || row.status === 'needs_confirm' ? 'erp-row-warn' : undefined}>
                <td className="mono">
                  {row.rowNo ?? '—'}
                  {row.sourceRow !== null && row.sourceRow !== row.rowNo && <span className="erp-sub">清单 {row.sourceRow}</span>}
                </td>
                <td>{row.name}</td>
                <td className="mono">{row.code || '—'}</td>
                <td>{row.matchBasis === 'row-no' ? '行号' : row.matchBasis === 'old-code' ? '旧编码' : row.matchBasis === 'name-spec' ? '名称+规格' : '—'}</td>
                <td>{RECEIPT_STATUS_LABEL[row.status] ?? row.status}</td>
                <td className="erp-warn">{row.reason ?? '—'}
                  {row.conflictsWith.length > 0 && <span className="erp-sub">
                    冲突行：{row.conflictsWith.map((other) => `第 ${other.sourceRow ?? '?'} 行给 ${other.code}`).join('；')}
                  </span>}
                </td>
                <td>
                  {row.needsConfirm && row.status === 'needs_confirm' && row.sourceRow !== null
                    ? <label className="erp-check">
                      <input type="checkbox" checked={confirmedRows.includes(row.sourceRow)}
                        onChange={(event) => setConfirmedRows((prev) => event.target.checked
                          ? [...prev, row.sourceRow as number]
                          : prev.filter((value) => value !== row.sourceRow))} />
                      确认
                    </label>
                    : '—'}
                </td>
              </tr>)}
            </tbody>
          </table>
          </div>
        </>}
      </div>}


      {step === 4 && <><p className="erp-sub">完成 ERP 审核后，逐颗核对编码并确认发布。</p>
        <div className="erp-guided-confirm">{currentDetail.items.map(item => {
          const ready = publishQueue?.ready.find(r => r.itemId === item.releaseItemId);
          const blocked = publishQueue?.notReady.find(r => r.itemId === item.releaseItemId);
          return <div key={item.id}><span><b>{item.name}</b><small>{item.plmNo} · ERP {item.erpCode ?? '待回填'}</small></span>
            {item.releaseStatus === 'published' ? <span>已发布</span> : ready && canConfirm ?
              <Button size="sm" disabled={busy} onClick={() => setConfirmId(item.releaseItemId)}>确认 ERP 已审核</Button> :
              <span className="erp-sub">{blocked?.reason ?? (canConfirm ? '当前条目未就绪' : '由有确认权限的物管办理')}</span>}</div>;
        })}</div></>}
      {step === 5 && <p className="erp-sub">申请人可在流程中心查看办理结果。</p>}
      {step > 1 && <div className="erp-guided-files">
        {currentDetail.exportFile && <Button variant="secondary" size="sm" onClick={() => downloadFile(currentDetail)}><Download size={14}/>重下基础表</Button>}
        {currentDetail.orgFile && <Button variant="secondary" size="sm" onClick={() => downloadOrg(currentDetail)}><Download size={14}/>下载组织公共信息表</Button>}
      </div>}
      {step > 1 && !(step === 3 && guidance?.missingAssets) && <details className="erp-guided-extra"><summary>查看本批物料明细</summary>
        {itemTable}
</details>}
    </section>}
    <details className="erp-guided-extra"><summary>历史风险与回执对账</summary>
    {!loading && risk && risk.batches.length > 0 && <section className="erp-section">
      <h2><FileWarning size={15} />历史风险 <span className="erp-count">{risk.summary.batches}</span></h2>
      <p className="erp-sub">
        这些批次里已有<strong>错类编码</strong>或<strong>分类与财务类别错配</strong>（fix3 之前留下的）。
        系统不自动改历史：文件按原快照可下载，但<strong>不得再导入 ERP</strong>；要让 ERP 认对的号，需另建新批或走例外换号。
        {risk.summary.withOrgFile > 0 && <> 其中 {risk.summary.withOrgFile} 个批次的组织表已生成。</>}
      </p>
      <div className="erp-table-wrap">
      <table className="erp-table erp-risk-table">
        <colgroup>
          <col style={{ width: '132px' }} />
          <col style={{ width: '54px' }} />
          <col style={{ width: '180px' }} />
          <col style={{ width: '84px' }} />
          <col style={{ width: '104px' }} />
        </colgroup>
        <thead><tr><th>批次</th><th>行号</th><th>物料</th><th>类型</th><th>编码</th><th>原因</th></tr></thead>
        <tbody>
          {risk.batches.flatMap((batch) => batch.issues.map((issue, index) => <tr key={`${batch.batchId}-${issue.kind}-${issue.rowNo ?? 'x'}-${index}`}>
            <td>
              <span className="mono">{batch.batchNo}</span>
              <span className="erp-sub">{batch.orgFile ? '组织表已生成' : batch.exportFile ? '已导出基础表' : '未导出'}</span>
            </td>
            <td className="mono">{issue.rowNo ?? '—'}</td>
            <td>{issue.name}</td>
            <td>{RISK_KIND_LABEL[issue.kind] ?? issue.kind}</td>
            <td className="mono">{issue.code ?? '—'}</td>
            <td className="erp-sub">
              {issue.reason}
              {/* fix4：说清这一行实际能怎么纠正，避免让人反复导入 */}
              <span className={`erp-sub ${issue.fixPath.kind === 'manual' ? 'erp-warn' : ''}`}>
                纠正：{issue.fixPath.text}
              </span>
            </td>
          </tr>))}
        </tbody>
      </table>
      </div>
    </section>}

    {!loading && <section className="erp-section">
      <h2><FileWarning size={15} />回执对账 <span className="erp-sub">只读，不改历史</span></h2>
      <p className="erp-sub">
        比对历史回执里「声称新增」的编码与批次行现在的编码。差异只列出、不补写、不改回执；
        当年记了几行、现在库里是什么，看到之后再决定补回填、另建批还是保持历史。
      </p>
      <div className="erp-actions">
        <Button size="sm" variant="secondary" loading={busy} onClick={() => void loadAudit()}>
          <FileWarning size={14} />查看差异报告
        </Button>
        {audit && <span className="erp-sub">
          回执 {audit.summary.receipts} 条 · 有差异 {audit.summary.withDiff} 条 · 差异行 {audit.summary.diffs}
          · 有码无回执 {audit.summary.unrecorded}
        </span>}
      </div>
      {audit && <>
        {audit.receipts.length === 0 && <p className="erp-sub">还没有回执记录。</p>}
        {audit.receipts.filter((entry) => entry.diffs.length > 0).map((entry) => <div key={entry.receiptId} className="erp-audit-block">
          <b>{entry.batchNo} · {entry.fileName}</b>
          <span className="erp-sub">{entry.receivedBy} · {fmt(entry.receivedAt)} · 声称新增 {entry.claimed.accepted} 行 · 实际一致 {entry.actual.matched} 行</span>
          <div className="erp-table-wrap">
          <table className="erp-table erp-receipt-table">
            <thead><tr><th>批次行</th><th>物料</th><th>回执声称</th><th>库里现在</th><th>差异</th></tr></thead>
            <tbody>
              {entry.diffs.map((diff, index) => <tr key={`${entry.receiptId}-${index}`}>
                <td className="mono">{diff.rowNo ?? '—'}</td>
                <td>{diff.name}</td>
                <td className="mono">{diff.claimedCode}</td>
                <td className="mono">{diff.actualCode ?? '空'}</td>
                <td className="erp-warn">{diff.kind === 'absent' ? '回执说写了，库里没有' : '回执说写 A，库里有 B'}</td>
              </tr>)}
            </tbody>
          </table>
          </div>
        </div>)}
        {audit.unrecorded.length > 0 && <p className="erp-sub">
          另有 {audit.unrecorded.length} 行有 ERP 编码、但没有任何回执声称写入过（多为旧版直写或人工改库）：
          {audit.unrecorded.slice(0, 3).map((row) => `${row.batchNo} 第 ${row.rowNo ?? '?'} 行 ${row.name}（${row.code}）`).join('；')}
          {audit.unrecorded.length > 3 ? ' …' : ''}。这些不算矛盾，只作提示。
        </p>}
      </>}
    </section>}
</details>
    <Modal open={Boolean(confirmRow)} title="确认 ERP 审核完成" description={confirmRow ? `${confirmRow.name} · ${confirmRow.plmNo} · ERP ${confirmRow.erpCode}` : ''}
      closeOnMask={false} onClose={() => { if (!busy) setConfirmId(null); }}
      footer={<><Button variant="secondary" disabled={busy} onClick={() => setConfirmId(null)}>返回核对</Button>
        <Button loading={busy} onClick={() => void finishErp()}>确认审核并发布</Button></>}>
      <p>请核对 ERP 中该物料已经审核通过。确认后，本版本正式发布。</p>
    </Modal>
  </div>;
}
