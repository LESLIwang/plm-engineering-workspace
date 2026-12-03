import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Download, Info, RefreshCw } from 'lucide-react';
import { Badge, Button, Modal } from '../../components/ui';
import { classifyError } from '../workspace/errors';
import { download, downloadPost, formatDate } from '../../api';
import {
  materialFolderApi, type ErpExportSummary, type ErpListDecision, type ErpListView,
} from './api';
import { revisionMaturityText } from '../revisionPresentation';

 
export default function ErpListDialog({
  open, onClose, materialId, revisionId, parentLabel, canManagePlans = true,
}: {
  open: boolean;
  onClose: () => void;
  materialId: number;
  revisionId: number;
  parentLabel: string;
  /** 持 bom.export 才能保存/重开方案；其余人只做一次性预览与导出 */
  canManagePlans?: boolean;
}) {
  const [view, setView] = useState<ErpListView | null>(null);
  const [decisions, setDecisions] = useState<Record<string, ErpListDecision>>({});
   
  const [historyReasons, setHistoryReasons] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [planId, setPlanId] = useState<number | null>(null);
  const [exportsList, setExportsList] = useState<ErpExportSummary[]>([]);
  const requestSeq = useRef(0);

  const load = async (
    nextDecisions: Record<string, ErpListDecision>, reasons: Record<string, string>,
    nextPlanId: number | null = planId,
  ) => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(null);
    try {
      const data = await materialFolderApi.erpListPreview(materialId, revisionId, {
        decisions: nextDecisions,
        historyReasons: reasons,
        planId: nextPlanId ?? undefined,
      });
      if (seq !== requestSeq.current) return; // 快速连续勾选：只认最后一次
      setView(data);
      setDecisions(data.decisions);
    } catch (caught) {
      if (seq !== requestSeq.current) return;
      setError(classifyError(caught).detail || classifyError(caught).title);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  };

  const refreshExports = async () => {
    try {
      const data = await materialFolderApi.erpExports(materialId, revisionId);
      setExportsList(data.items);
    } catch {
      // 历史列表失败不阻断清单本身
    }
  };

  useEffect(() => {
    if (!open) return;
    setView(null);
    setDecisions({});
    setHistoryReasons({});
    setPlanId(null);
    setExportsList([]);
    setError(null);
    void (async () => {
      try {
        if (!canManagePlans) {
          // 无方案权：跳过方案接口（Plans 仍是 bom.export），直接按默认口径预览
          await load({}, {}, null);
          await refreshExports();
          return;
        }
         
        const plans = await materialFolderApi.erpPlans(materialId, revisionId);
        const active = plans.items.find((item) => item.status === 'active');
        if (active) {
          const detail = await materialFolderApi.erpPlan(materialId, revisionId, active.id);
          setPlanId(active.id);
          setDecisions(detail.decisions);
          setHistoryReasons(detail.historyReasons);
          await load(detail.decisions, detail.historyReasons, active.id);
        } else {
          await load({}, {}, null);
        }
        await refreshExports();
      } catch (caught) {
        setError(classifyError(caught).detail || classifyError(caught).title);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, materialId, revisionId, canManagePlans]);

  // 逐项原因输入后自动重算（600ms 防抖）；只在该清单确实需要原因时触发
  useEffect(() => {
    if (!open || !view?.history.required) return;
    const same = [...new Set([...Object.keys(view.history.reasons), ...Object.keys(historyReasons)])]
      .every((key) => (view.history.reasons[key] ?? '') === (historyReasons[key] ?? ''));
    if (same) return;
    const timer = window.setTimeout(() => {
      void load(decisions, historyReasons);
    }, 600);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyReasons, open, view?.history.required, view?.history.reasons]);

  function toggle(occKey: string, decision: ErpListDecision) {
    const next = { ...decisions, [occKey]: decision };
    setDecisions(next);
    void load(next, historyReasons);
  }

  async function doDownload() {
    if (!view?.canDownload || view.plan?.check.changed || busy) return;
    setBusy(true);
    setError(null);
    try {
      await downloadPost(
        materialFolderApi.erpListExportUrl(materialId, revisionId),
        { decisions, historyReasons, planId: planId ?? undefined },
        `ERP单层清单-${view.parent.displayNo ?? view.parent.plmNo}-${view.parent.revisionLabel ?? revisionId}-演练.xlsx`,
      );
      await refreshExports();
    } catch (caught) {
      setError(classifyError(caught).detail || classifyError(caught).title);
    } finally {
      setBusy(false);
    }
  }

   
  async function doSavePlan() {
    if (!view || saving) return;
    setSaving(true);
    setError(null);
    try {
      const result = await materialFolderApi.erpSavePlan(materialId, revisionId, {
        decisions, historyReasons, note: view.history.reason ?? undefined,
      });
      setPlanId(result.plan.id);
      await load(decisions, historyReasons, result.plan.id);
    } catch (caught) {
      setError(classifyError(caught).detail || classifyError(caught).title);
    } finally {
      setSaving(false);
    }
  }

   
  async function doRedownload(item: ErpExportSummary) {
    setBusy(true);
    setError(null);
    try {
      await download(materialFolderApi.erpExportUrl(materialId, revisionId, item.id), item.fileName);
    } catch (caught) {
      setError(classifyError(caught).detail || classifyError(caught).title);
    } finally {
      setBusy(false);
    }
  }

  const DIFF_LABEL: Record<string, string> = {
    row_added: '新增输出行', row_removed: '删除输出行', row_changed: '输出行变化',
    occurrence_added: '新增出现位置', occurrence_removed: '删除出现位置', occurrence_changed: '出现位置变化',
    history_changed: '历史确认变化', decision_changed: '展开选择变化', parent_changed: '父项变化',
  };

  const blockedCount = view?.blockers.length ?? 0;
  const occurrenceRows = useMemo(() => view?.occurrences ?? [], [view]);

  return <Modal
    open={open}
    onClose={onClose}
    title="ERP 单层清单（演练格式）"
    description={`${parentLabel} · 按冻结 BOM 计算；不改 PLM 工程 BOM。未取得现场 ERP 导入模板，下载文件不得直接导入。`}
    wide
    portal
    footer={<>
      <Button size="sm" variant="ghost" onClick={() => void load(decisions, historyReasons)} disabled={loading || busy}>
        <RefreshCw size={13} />刷新预览
      </Button>
      {canManagePlans && <Button size="sm" variant="secondary" onClick={() => void doSavePlan()}
        disabled={!view?.canDownload || loading || saving} loading={saving} data-testid="erp-list-save-plan">
        {view?.plan ? '重新核定并保存' : '核定并保存方案'}
      </Button>}
      <Button size="sm" onClick={() => void doDownload()}
        disabled={!view?.canDownload || Boolean(view?.plan?.check.changed) || loading || busy} loading={busy}
        data-testid="erp-list-download">
        <Download size={13} />下载 Excel（演练{view?.offline ? '·线下' : ''}）
      </Button>
    </>}
  >
    {loading && !view && <p className="mf-hint">正在计算单层清单…</p>}
    {error && <div className="notice danger" data-testid="erp-list-error"><Info size={14} /><span>{error}</span></div>}
    {view && <>
      <div className="notice" data-testid="erp-list-template" style={{ marginBottom: 8 }}>
        <Info size={14} />
        <span><b>{view.template.label}</b>：{view.template.note}</span>
      </div>

      {/* 历史父版本同码换绑：仅供线下使用 */}
      {view.offline && <div className="notice danger" data-testid="erp-list-offline" style={{ marginBottom: 8 }}>
        <AlertTriangle size={14} />
        <span>
          <b>{view.offline.title}：</b>
          历史父版本 {view.offline.parentRevisionLabel ?? `#${view.offline.parentRevisionId}`}
          （同码 {view.offline.code} 现绑当前执行版
          {view.offline.currentRevisionLabel ?? `#${view.offline.currentRevisionId}`}）。
          {' '}PLM 不推送 ERP、不排队、不同步，也不回填线下替换结果；请按版本线下使用。
        </span>
      </div>}

      {/* H05：方案状态与变化复核（无方案权时只说明口径） */}
      <div className={view.plan?.check.changed ? 'notice danger' : 'notice'}
        data-testid="erp-list-plan" style={{ margin: '8px 0' }}>
        <Info size={14} />
        <span>
          {!canManagePlans && <>本次按默认口径一次性导出，不保存方案（保存方案需要清单管理权）。</>}
          {canManagePlans && <>
          {view.plan
            ? (view.plan.check.changed
              ? <>
                <b>方案 #{view.plan.id} 需复核</b>：与保存时相比有 {view.plan.check.total} 处变化。
                {view.plan.check.diffs.slice(0, 3).map((diff) => `${DIFF_LABEL[diff.kind] ?? diff.kind}（${diff.key}）`).join('；')}
                {' '}确认当前结果无误后点“重新核定并保存”，旧方案会保留为历史。
              </>
              : <>
                <b>方案 #{view.plan.id} 已保存</b>：{view.plan.confirmedBy} · {formatDate(view.plan.confirmedAt)}；
                {view.plan.rowCount} 行 / {view.plan.occurrenceCount} 个出现位置，与当前结果一致。
              </>)
            : <>
              <b>尚未保存方案</b>：可直接导出一次；建议先核定保存，后续重开按此快照复核（H05）。
            </>}
          </>}
        </span>
      </div>

      <div className="mf-erp-meta" data-testid="erp-list-meta">
        <span><b>父项</b> {view.parent.displayNo ?? view.parent.plmNo} {view.parent.name} / {view.parent.revisionLabel ?? '—'}</span>
        <span><b>成熟度</b> {revisionMaturityText(view.parent.maturity)}</span>
        <span><b>ERP 用途</b> {view.parent.purposeLabel}</span>
        <span><b>父项 ERP 编码</b> {view.parent.erpCode ?? '—'}</span>
        <span><b>输出</b> {view.summary.outputRowCount} 行 / {view.summary.occurrenceCount} 个出现位置</span>
      </div>

      <div className={blockedCount ? 'notice danger' : 'notice'} data-testid="erp-list-blockers" style={{ margin: '8px 0' }}>
        <AlertTriangle size={14} />
        <span>
          {blockedCount
            ? <><b>暂不能导出（{blockedCount} 项）</b>：{view.blockers.map((item) => item.message).join('；')}</>
            : <><b>无阻碍</b>：可以下载演练清单。</>}
        </span>
      </div>

      {view.warnings.length > 0 && <ul className="mf-erp-warnings" data-testid="erp-list-warnings">
        {view.warnings.map((item) => <li key={item}><AlertTriangle size={12} />{item}</li>)}
      </ul>}

      <h3 className="mf-erp-title">出现位置与保留/展开</h3>
      <p className="mf-hint">勾选＝剔除该组件本身并继续展开（自制组件默认勾选）；不勾＝保留该行、不再展开其下属。</p>
      <div className="mf-erp-scroll">
        <table className="wb-home-table mf-erp-table mf-erp-table-wide" data-testid="erp-list-occurrences">
          <thead><tr>
            <th>层级 / 组件</th><th>版本</th><th>成熟度</th><th>供应</th><th>单件</th><th>累计</th><th>位号</th><th>处理</th><th>状态</th>
          </tr></thead>
          <tbody>
            {occurrenceRows.map((occ) => <tr key={occ.key} data-testid={`erp-occ-${occ.key}`}>
              <td>
                <span style={{ paddingLeft: occ.depth * 16 }}>
                  {occ.displayNo ?? occ.plmNo} · {occ.name}
                </span>
                <div className="mf-hint" style={{ paddingLeft: occ.depth * 16 }}>{occ.path}</div>
              </td>
              <td>{occ.revisionLabel ?? '—'}</td>
              <td>{revisionMaturityText(occ.maturity)}</td>
              <td>{occ.supply}</td>
              <td>{occ.qty} {occ.unit}</td>
              <td>{occ.accumulatedQty} {occ.unit}</td>
              <td>{occ.position ?? '—'}</td>
              <td>
                <label className="mf-erp-check">
                  <input
                    type="checkbox"
                    checked={occ.decision === 'expand'}
                    onChange={(event) => toggle(occ.key, event.target.checked ? 'expand' : 'keep')}
                    data-testid={`erp-toggle-${occ.key}`}
                  />
                  剔除并展开
                </label>
              </td>
              <td>
                {occ.blockers.length
                  ? <Badge tone="red">{occ.blockers.length} 项阻碍</Badge>
                  : occ.output
                    ? <Badge tone="green">保留输出</Badge>
                    : <Badge tone="blue">展开</Badge>}
              </td>
            </tr>)}
          </tbody>
        </table>
      </div>

      <h3 className="mf-erp-title">输出行（合并后）</h3>
      <div className="mf-erp-scroll">
        <table className="wb-home-table mf-erp-table mf-erp-table-wide" data-testid="erp-list-rows">
          <thead><tr>
            <th>#</th><th>ERP 编码</th><th>PLM 号 / 名称</th><th>版本</th><th>成熟度</th><th>数量</th><th>单位</th><th>位号</th><th>来源路径</th>
          </tr></thead>
          <tbody>
            {view.rows.length === 0 && <tr><td colSpan={9} className="mf-empty">当前选择没有可输出的末端组件。</td></tr>}
            {view.rows.map((row) => <tr key={`${row.materialId}-${row.revisionId}-${row.unit}-${row.erpCode}`} data-testid={`erp-row-${row.no}`}>
              <td>{row.no}</td>
              <td className="mono">{row.erpCode ?? '—'}</td>
              <td>{row.displayNo ?? row.plmNo} · {row.name}</td>
              <td>{row.revisionLabel ?? '—'}</td>
              <td>{revisionMaturityText(row.maturity)}{row.historical ? ' · 历史' : ''}</td>
              <td>{row.qty}</td>
              <td>{row.unit}</td>
              <td>{row.positionText || '—'}</td>
              <td className="mf-hint">{row.sources.map((source) => source.path).join('；')}</td>
            </tr>)}
          </tbody>
        </table>
      </div>

      {view.history.required && <>
        <h3 className="mf-erp-title">历史子版本确认（F03 · 逐项确认）</h3>
        <p className="mf-hint">
          码仍 current：该历史版本自己仍是当前执行版；同码换绑：ERP 码没换，只是绑到了更新的技术版本；
          码已更换：必须走 H03 受控换绑，不能在这里确认。
        </p>
        <div className="mf-erp-scroll">
        <table className="wb-home-table mf-erp-table" data-testid="erp-list-history">
          <thead><tr>
            <th>历史子版本</th><th>当前已发布</th><th>引用码 / 当前码</th><th>情形</th>
            <th>规格差异</th><th>逐项确认原因（必填）</th>
          </tr></thead>
          <tbody>
            {view.history.rows.map((item) => <tr key={`${item.materialId}-${item.revisionId}`}>
              <td>{item.displayNo ?? item.plmNo} · {item.name} / {item.revisionLabel ?? '—'}</td>
              <td>{item.currentRevisionLabel ?? '—'}</td>
              <td>{item.code ?? '—'} / {item.currentCode ?? '—'}</td>
              <td>{item.codeStillCurrent
                ? <Badge tone="green">码仍 current</Badge>
                : item.sameCodeRebind ? <Badge tone="blue">同码换绑</Badge>
                : <Badge tone="orange">码已更换</Badge>}</td>
              <td>{item.specDiff ? <Badge tone="orange">规格有差异</Badge> : '相同'}</td>
              <td>
                <input
                  className="input"
                  value={historyReasons[String(item.revisionId)] ?? ''}
                  maxLength={500}
                  placeholder="例如：结构未变，沿用已验证批次；本次仅采购维修备件"
                  onChange={(event) => setHistoryReasons((prev) => ({
                    ...prev, [String(item.revisionId)]: event.target.value,
                  }))}
                  data-testid={`erp-list-history-reason-${item.revisionId}`}
                />
              </td>
            </tr>)}
          </tbody>
        </table>
        </div>
        {!view.history.allConfirmed && <p className="mf-gap-inline" data-testid="erp-list-history-pending">
          还有 {view.history.rows.filter((item) => (item.reason ?? '').length < 2).length} 项未确认：每项至少填 2 个字后才能下载。
        </p>}
      </>}

      {/* H05：历史导出与原文件重下 */}
      <h3 className="mf-erp-title">历史导出与原文件重下（H05）</h3>
      {exportsList.length === 0
        ? <p className="mf-hint" data-testid="erp-list-exports-empty">还没有导出记录；每次“下载 Excel”都会保存原文件与快照摘要。</p>
        : <div className="mf-erp-scroll">
        <table className="wb-home-table mf-erp-table" data-testid="erp-list-exports">
          <thead><tr>
            <th>导出时间</th><th>操作者</th><th>行数</th><th>内容校验码</th><th>构建</th><th>边界</th><th>原文件</th>
          </tr></thead>
          <tbody>
            {exportsList.map((item) => <tr key={item.id} data-testid={`erp-export-row-${item.id}`}>
              <td>{formatDate(item.exportedAt)}</td>
              <td>{item.operator}</td>
              <td>{item.rowCount}</td>
              <td title={item.checksum}>{item.checksum.slice(0, 8)}</td>
              <td>{item.buildVersion}</td>
              <td>{item.note?.includes('仅供线下') ? <Badge tone="orange">仅供线下</Badge> : '正常'}</td>
              <td>
                <button type="button" className="link-button" data-testid={`erp-export-redownload-${item.id}`}
                  onClick={() => void doRedownload(item)}>
                  重下原文件
                </button>
              </td>
            </tr>)}
          </tbody>
        </table>
        </div>}
    </>}
  </Modal>;
}
