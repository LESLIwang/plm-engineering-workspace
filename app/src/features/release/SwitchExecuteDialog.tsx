import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Link2, RefreshCw, ShieldCheck, Wrench } from 'lucide-react';
import { Badge, Button, Modal, useToast } from '../../components/ui';
import { ApiError, formatDateTime } from '../../api';
import { switchApi, type SwitchExecutionView } from './switchApi';

 
const SCENARIOS = [
  { value: 'success', label: '回执成功（码与版本匹配）' },
  { value: 'failed', label: 'ERP 处理失败' },
  { value: 'wrong_code', label: '回执码不一致' },
  { value: 'version_mismatch', label: '回执版本不一致' },
  { value: 'missing', label: '回执缺失' },
];

export default function SwitchExecuteDialog({ applicationId, onClose, onDone }: {
  applicationId: number;
  onClose: () => void;
  onDone: () => void;
}) {
  const { toast } = useToast();
  const [view, setView] = useState<SwitchExecutionView | null>(null);
  const [loading, setLoading] = useState(true);
  /** 读取失败（可重读）与提交失败（重读不清）分开：失败后重开仍能看到原因 */
  const [readError, setReadError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [scenario, setScenario] = useState('success');

  const load = useCallback(async () => {
    setLoading(true);
    try { setView(await switchApi.execution(applicationId)); setReadError(null); }
    catch (caught) { setReadError(caught instanceof ApiError ? caught.message : '读取切换信息失败'); }
    finally { setLoading(false); }
  }, [applicationId]);

  useEffect(() => { void load(); }, [load]);

  const completed = view?.execution.status === 'completed';
  const receipts = view?.execution.receipts ?? [];
  const lastFailure = view?.execution.lastFailure ?? null;
  const lastFailed = Boolean(lastFailure && !lastFailure.superseded);
  const pointer = view?.pointer ?? null;

  const submit = async () => {
    if (!view || !view.binding.bindingId || view.binding.fromRevisionId === null) return;
    setSubmitError(null); setBusy(true);
    try {
      const key = typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `switch-exec-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const result = await switchApi.execute(applicationId, {
        requestKey: key,
        expectedBindingId: view.binding.bindingId,
        expectedFromRevisionId: view.binding.fromRevisionId,
        expectedToRevisionId: view.binding.toRevisionId,
        drillScenario: scenario,
      });
      setView(result.detail);
      toast(result.already
        ? '本次没有重复办理：状态未变'
        : result.completed
          ? `${result.detail.application.toRevisionLabel} 已生效 T2；旧版转历史（演练回执，未写真实 ERP）`
          : '已记录回执，但未完成切换');
      onDone();
    } catch (caught) {
      const message = caught instanceof ApiError
        ? [caught.message, ...caught.fields.map((field) => field.message)].join('；')
        : (caught instanceof Error ? caught.message : '换绑失败');
      setSubmitError(message);
      await load();
    } finally { setBusy(false); }
  };

  /** 指针修正：只按唯一生产绑定改指针，不动绑定/成熟度/申请；服务端限定隔离演练 */
  const repair = async () => {
    if (!pointer?.binding || !pointer.expected) return;
    setSubmitError(null); setRepairing(true);
    try {
      const result = await switchApi.repairPointer(pointer.materialId, {
        expectedBindingId: pointer.binding.id,
        expectedRevisionId: pointer.expected.revisionId,
      });
      setView(await switchApi.execution(applicationId));
      toast(result.already ? '指针已一致，无需修正' : '已按生产绑定修正指针，绑定与成熟度未动');
      onDone();
    } catch (caught) {
      setSubmitError(caught instanceof ApiError
        ? [caught.message, ...caught.fields.map((field) => field.message)].join('；')
        : (caught instanceof Error ? caught.message : '修正指针失败'));
    } finally { setRepairing(false); }
  };

  return <Modal open onClose={onClose} wide
    title={`生产执行版切换：${view?.application.plmNo ?? ''} · ${view?.application.toRevisionLabel ?? ''}`}
    description="§9 完成：按最新核查与处置证据把生产码从旧版接管到目标版本。本段为隔离演练，回执只来自 drill-erp，不写真实 ERP。"
    footer={<>
      <Button size="sm" variant="secondary" onClick={onClose}>关闭</Button>
      {!completed && view?.canExecute && <Button size="sm" loading={busy} data-testid="sx-submit"
        onClick={() => void submit()}>
        <ShieldCheck size={14} />确认切换（演练）
      </Button>}
    </>}>
    {loading && <p className="rl-sub">正在读取切换信息…</p>}
    {readError && <div className="rl-form-error" role="alert" data-testid="sx-error">
      <span>{readError}</span>
      <Button size="sm" variant="secondary" onClick={() => void load()}><RefreshCw size={12} />重读</Button>
    </div>}
    {submitError && <div className="rl-form-error" role="alert" data-testid="sx-submit-error">
      <span>{submitError}</span>
      <Button size="sm" variant="secondary" onClick={() => setSubmitError(null)}>关闭提示</Button>
    </div>}

    {!loading && view && <>
      <div className="sx-drill" data-testid="sx-drill">
        <b>隔离演练</b>
        <span>回执来源：{view.receiptSource}；不会写入真实 ERP，也不进入真实环境。</span>
      </div>

      <dl className="rl-meta">
        <div><dt>物料 / 目标版本</dt><dd><b>{view.application.plmNo} {view.application.name} · {view.binding.toRevisionLabel ?? '—'}</b></dd></div>
        <div><dt>生产码 / {completed ? '原绑定' : '当前绑定'}</dt><dd><span className="mono">{view.binding.code ?? '—'}</span> · {view.binding.fromRevisionLabel ?? '—'}{completed ? ' → ' + (view.binding.toRevisionLabel ?? '—') : ''}</dd></div>
        <div><dt>申请</dt><dd><span className="mono">{view.application.requestNo}</span> · {view.application.requestedBy}</dd></div>
        <div><dt>最新核查</dt><dd>{view.latestCheck ? `#${view.latestCheck.id} · ${view.latestCheck.overallLabel} · ${formatDateTime(view.latestCheck.asOf)}` : '—'}</dd></div>
      </dl>

      <div className={`sx-state ${completed ? 'ok' : view.canExecute ? 'ready' : 'blocked'}`} data-testid="sx-state">
        <div className="sx-state-head">
          {completed ? <CheckCircle2 size={15} /> : view.canExecute ? <ShieldCheck size={15} /> : <AlertTriangle size={15} />}
          <b>{completed ? '已完成切换（演练）' : lastFailed ? '上次回执未通过，可重试' : view.canExecute ? '证据齐备，可执行切换' : '还不能切换'}</b>
          {view.execution.status !== 'none' && <Badge tone={completed ? 'green' : 'orange'}>
            {completed ? 'completed' : 'pending'}
          </Badge>}
        </div>
        {!completed && view.reasons.length > 0 && <ul className="sx-reasons">
          {view.reasons.map((reason) => <li key={reason}>{reason}</li>)}
        </ul>}
        {lastFailed && !completed && <p className="sx-state-text">
          最近一次回执未通过：{lastFailure?.outcomeLabel}——{lastFailure?.message}
        </p>}
        {!lastFailed && !completed && lastFailure?.superseded && <p className="sx-state-text">
          之前的失败回执（{lastFailure.outcomeLabel}）已被后续成功回执覆盖。
        </p>}
        {completed && <p className="sx-state-text">
          完成于 {formatDateTime(view.execution.completedAt)}：{view.binding.toRevisionLabel} 生效 T2；旧版 {view.binding.fromRevisionLabel} 转为历史（成熟度保留）；
          技术内容与验证用途码未动。
        </p>}
        <p className="sx-state-note">影响：{view.impact.note}</p>
      </div>

      {lastFailed && !completed && <div className="sx-last-failure" data-testid="sx-last-failure">
        <b>最近一次回执的具体原因：{lastFailure?.outcomeLabel}</b>
        <p>{lastFailure?.message}</p>
        <span className="sx-last-failure-meta">
          回执 {lastFailure?.code ?? '—'} / {lastFailure?.revisionLabel ?? '—'}
          {lastFailure?.erpDocNo ? ` · 单号 ${lastFailure.erpDocNo}` : ''}
          {' · '}办理 {lastFailure?.requestedBy} · {lastFailure?.at ? formatDateTime(lastFailure.at) : '—'}
        </span>
        <span className="muted">进度已保存：未改绑定、未改成熟度、未办结申请；可改回“回执成功”重试。</span>
      </div>}

      {pointer && <div className={`sx-pointer ${pointer.verdict}`} data-testid="sx-pointer">
        <div className="sx-pointer-head">
          <Link2 size={14} />
          <b>当前生产执行版指针</b>
          <span className={`sx-pointer-tag ${pointer.verdict}`}>
            {pointer.verdict === 'consistent' ? '与绑定一致'
              : pointer.verdict === 'lagging'
                ? (pointer.pointer.currentProductionRevisionId === null ? '未同步' : '滞后')
                : pointer.verdict === 'missing_row' ? '缺行'
                  : '待核'}
          </span>
        </div>
        <p>{pointer.detail}</p>
        <span className="muted">
          指针：{pointer.pointer.exists ? (pointer.pointer.currentProductionRevisionLabel ?? '空') : '无指针行'}
          {' · '}生产绑定：{pointer.binding ? `${pointer.binding.revisionLabel ?? '—'}（${pointer.binding.code}）` : '无唯一绑定'}
          {pointer.pointer.updatedAt ? ` · 更新于 ${formatDateTime(pointer.pointer.updatedAt)}` : ''}
        </span>
        {pointer.verdict === 'ambiguous' && pointer.reasons.length > 0 && <ul className="sx-pointer-reasons">
          {pointer.reasons.map((reason) => <li key={reason}>{reason}</li>)}
        </ul>}
        {pointer.repairable && <div className="sx-pointer-actions">
          <Button size="sm" variant="secondary" loading={repairing} data-testid="sx-pointer-repair"
            onClick={() => void repair()}>
            <Wrench size={13} />按绑定修正指针
          </Button>
          <span className="muted">只改指针，不动绑定、成熟度与申请；仅隔离演练环境开放，逐物料办理。</span>
        </div>}
      </div>}

      {view.latestCheck && <div className="sx-evidence" data-testid="sx-evidence">
        <b>切换依据（§9）</b>
        <ul>
          {view.latestCheck.items.map((item) => <li key={item.category}>
            {item.categoryLabel}：{item.stateLabel}
            {item.state === 'known' && ` ${item.qtyText ?? ''}${item.unit ?? ''}`}
            {item.latestDisposition
              ? `；处置 ${item.latestDisposition.actionLabel}（责任人 ${item.latestDisposition.responsible}）`
              : ''}
          </li>)}
        </ul>
      </div>}

      {receipts.length > 0 && <div className="sx-receipts" data-testid="sx-receipts">
        <b>回执记录（{receipts.length} 次）</b>
        <table className="rl-table sx-table">
          <thead><tr><th>时间</th><th>回执</th><th>码 / 版本</th><th>单号</th><th>说明</th></tr></thead>
          <tbody>
            {receipts.map((receipt) => <tr key={receipt.id}>
              <td>{formatDateTime(receipt.at)}</td>
              <td><span className={receipt.outcome === 'success' ? 'rl-ok' : 'rl-no'}>{receipt.outcomeLabel}</span>
                <span className="rl-sub">{receipt.adapter} · {receipt.simulated ? '演练' : '真实'}</span></td>
              <td>{receipt.code ?? '—'} / {receipt.revisionLabel ?? '—'}</td>
              <td>{receipt.erpDocNo ?? '—'}</td>
              <td>{receipt.message}</td>
            </tr>)}
          </tbody>
        </table>
      </div>}

      {!completed && <div className="sx-form">
        <label className="rl-note"><span>演练回执结果（仅隔离环境）</span>
          <select className="input" value={scenario} data-testid="sx-scenario"
            onChange={(event) => setScenario(event.target.value)}>
            {SCENARIOS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select></label>
        <p className="rl-sub">回执失败/码不一致/版本不一致/缺失都不会完成切换；进度会保留，可改回“回执成功”重试。</p>
      </div>}
    </>}
  </Modal>;
}
