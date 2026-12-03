import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, GitBranch, History, Info, Layers, RefreshCw, Send, ShieldCheck, Tag } from 'lucide-react';
import { Badge, Button, Modal, useToast } from '../../components/ui';
import { formatDate } from '../../api';
import type { VersionNode } from './api';
import { subscribeReleaseChanged } from '../release/events';
import { maturityApi, revisionTargetOf, type MaturityView } from './maturityApi';
import './materialFolder.css';

/**
 * MATURITY-01：NPI 在具体已发布修订上发起 T1→T2 或 T2→T3。
 *
 * - NPI 只发起；SQE 在「流程中心」确认或退回；
 * - T1→T2 经 SQE 确认后给物料管理员回码，完成 ERP 绑定后才变为 T2；
 * - T2→T3 经 SQE 确认且既有办结条件齐备后生效，沿用 T2 生产码；
 * - 本组件不直接确认 T3，也不把“发起成功”冒充成熟度已变化；
 * - 5/10 类两码（试制/正式）都显示 ERP 名称后缀，PLM 主体名称不变。
 */
export type MaturityPanelRevision = Pick<VersionNode, 'revisionId' | 'revisionLabel' | 'status' | 'maturity'>;

export type MaturityPanelProps = {
  materialId: number;
  plmNo: string;
  revision: MaturityPanelRevision;
  /** 其它正常入口（例如流程中心）可据此同步自己的任务列表。 */
  onChanged?: (change: { kind: 'created' | 'refreshed' | 'child-opened'; materialId: number; revisionId: number }) => void;
  onChildOpened?: () => void;
};

export default function MaturityPanel({
  materialId, plmNo, revision, onChanged, onChildOpened,
}: MaturityPanelProps) {
  const { toast } = useToast();
  const [view, setView] = useState<MaturityView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'create' | 'view' | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const loadSeq = useRef(0);

  const load = useCallback(async (showLoading = true) => {
    const sequence = ++loadSeq.current;
    if (showLoading) setLoading(true);
    setError(null);
    try {
      const next = await maturityApi.view(materialId, revision.revisionId);
      if (sequence === loadSeq.current) setView(next);
    } catch (caught) {
      if (sequence === loadSeq.current) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (sequence === loadSeq.current) setLoading(false);
    }
  }, [materialId, revision.revisionId]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => subscribeReleaseChanged(
    () => { void load(false); onChanged?.({ kind: 'refreshed', materialId, revisionId: revision.revisionId }); },
    { resumeAlways: true },
  ), [load, materialId, onChanged, revision.revisionId]);

  const submit = async () => {
    if (!view) return;
    const target = revisionTargetOf(view.revision.maturity ?? revision.maturity);
    if (!target) return;
    setBusy(true);
    try {
      const result = await maturityApi.create(materialId, {
        revisionId: revision.revisionId, targetMaturity: target, note: note.trim() || null,
      });
      setView(result);
      setDialog(null);
      toast(result.resubmitted
        ? `已重新提交成熟度变更 ${result.application?.requestNo ?? ''}（沿用原申请号、版本和目标）· ${result.application?.statusLabel ?? '已提交'}`
        : result.already
          ? `已有在途成熟度变更 ${result.application?.requestNo ?? ''}：本次没有新建，当前仍为 ${result.revision.maturity ?? '—'}`
          : `已发起 ${result.revision.maturity ?? revision.maturity}→${target} 成熟度变更 ${result.application?.requestNo ?? ''} · ${result.application?.statusLabel ?? '已提交'}`);
      onChanged?.({ kind: 'created', materialId, revisionId: revision.revisionId });
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : String(caught), 'error');
    } finally {
      setBusy(false);
    }
  };

  const openChild = async (taskId: number) => {
    if (!view) return;
    setBusy(true);
    try {
      const result = await maturityApi.openChildTask(taskId, { note: null });
      setView(await maturityApi.view(materialId, revision.revisionId));
      toast(result.already
        ? `该子件已在途：${result.childRequestNo}（未新建第二张）`
        : `已从整机申请带出子件 ${result.childPlmNo ?? ''} 的试产申请 ${result.childRequestNo}：${result.nextStep.action}`);
      onChildOpened?.();
      onChanged?.({ kind: 'child-opened', materialId, revisionId: revision.revisionId });
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : String(caught), 'error');
    } finally {
      setBusy(false);
    }
  };

  const application = view?.application ?? null;
  const maturity = view?.revision.maturity ?? revision.maturity ?? null;
  const target = revisionTargetOf(maturity);
  const next = application?.nextStep ?? view?.nextStep ?? null;
  const dual = Boolean(view && view.material.financialCategory !== 3);
  const trialLabel = view?.labels.trial ?? '验证码';
  const formalLabel = view?.labels.formal ?? '生产用途码';
  const state = view?.state ?? 't1';
  const terminal = state === 't3';
  const returned = application?.status === 'returned';
  const returnDecision = returned && application
    ? application.lastDecision?.action === 'return' ? application.lastDecision : null
    : null;
  const returnNote = returned
    ? (application?.nextStep.kind==='blocked' ? application.nextStep.detail : returnDecision?.note?.trim()) || '本次未记录退回说明'
    : null;
  const canSubmitProposal = Boolean(view?.canInitiate && (target !== 'T3' || view?.t3.canConfirm));

  return <section className="mf-maturity" data-testid="mf-maturity">
    <div className="mf-maturity-head">
      <div className="mf-maturity-title">
        <GitBranch size={14} />
        <b>成熟度与试产</b>
        <span className="muted">{plmNo} · {revision.revisionLabel ?? `#${revision.revisionId}`}</span>
      </div>
      <div className="mf-maturity-badges">
        <Badge tone="orange">{maturity ?? '—'}</Badge>
        <Badge tone="green">已发布</Badge>
        {terminal && <Badge tone="green">已办结</Badge>}
        <button type="button" className="link-button" onClick={() => void load()} title="重新读取成熟度与两码">
          <RefreshCw size={12} />刷新
        </button>
      </div>
    </div>

    {loading && <div className="mf-maturity-loading">正在核对成熟度、两码与在途流程…</div>}
    {error && <div className="mf-maturity-error" data-testid="mf-maturity-error">
      <AlertTriangle size={13} /><span>{error}</span>
      <button type="button" className="link-button" onClick={() => void load()}><RefreshCw size={12} />重试</button>
    </div>}

    {!loading && !error && view && <>
      <div className="mf-maturity-kv">
        <div>
          <span>{trialLabel}</span>
          <b className="mono">{view.codes.trial?.code ?? '缺失'}</b>
          <em>{view.codes.trial
            ? `${dual ? `ERP 名称「${view.codes.trial.erpName}」· ` : ''}绑定 ${view.codes.trial.revisionLabel ?? '—'}`
            : '先完成首次 ERP 发号/绑定'}</em>
        </div>
        <div>
          <span>{formalLabel}</span>
          <b className="mono">{view.codes.formal?.code ?? '未建立'}</b>
          <em>{view.codes.formal
            ? `${dual ? `ERP 名称「${view.codes.formal.erpName}」· ` : ''}当前绑定 ${view.codes.formal.revisionLabel ?? '—'}`
            : dual ? '发起后由物料管理员建正式码（同前缀、不同完整编码）' : '发起后由物料管理员建立/绑定'}</em>
        </div>
        <div>
          <span>下一步</span>
          <b>{next?.action ?? '—'}</b>
          <em>{next ? `${next.roleLabel} · ${next.versionLabel}` : ''}</em>
        </div>
      </div>

      {dual && <p className="mf-maturity-erp-rule" data-testid="mf-maturity-erp-rule">
        <Tag size={12} />{view.labels.erpRule}
      </p>}

      {view.childPlan && !view.childPlan.staleTarget && !(view.childPlan.draft && target === 'T3')
        && <div className="mf-child-plan" data-testid="mf-child-plan">
        <div className="mf-child-head">
          <b><Layers size={13} />整机子件计划</b>
          {view.childPlan.draft && <Badge tone="orange">发起前预演</Badge>}
          {!view.childPlan.draft && view.childPlan.summary.pending > 0 && <Badge tone="orange">待处理 {view.childPlan.summary.pending}</Badge>}
          {!view.childPlan.draft && view.childPlan.summary.pending === 0 && <Badge tone="green">已全部满足</Badge>}
          <span className="muted">
            目标 {view.childPlan.targetMaturity} · 共 {view.childPlan.summary.total} 项
            （待升 {view.childPlan.summary.toRaise}、已在途 {view.childPlan.summary.inFlight}、
            阻碍 {view.childPlan.summary.blocked}、已满足 {view.childPlan.summary.satisfied}、
            不适用 {view.childPlan.summary.notApplicable}）
          </span>
        </div>
        <p className="mf-child-note" data-testid="mf-child-note">{view.childPlan.note}</p>
        {view.childPlan.tasks.length > 0 && <table className="rl-table mf-child-table" data-testid="mf-child-table">
          <thead><tr><th>层级 / 子件</th><th>版本</th><th>成熟度</th><th>状态</th><th>说明</th><th>办理</th></tr></thead>
          <tbody>
            {view.childPlan.tasks.map((task) => <tr key={`${task.revisionId}-${task.depth}`} data-testid={`mf-child-task-${task.revisionId}`}>
              <td style={{ paddingLeft: `${8 + (task.depth - 1) * 14}px` }}>
                <b>{task.plmNo ?? '—'}</b> {task.name}
                {task.depth > 1 && <span className="muted">（第 {task.depth} 层）</span>}
                {task.sharedCount > 1 && <span className="mf-child-shared">共享 {task.sharedCount} 处</span>}
              </td>
              <td>
                <span className="mono">{task.revisionLabel ?? `#${task.revisionId}`}</span>
                {task.newerPublishedLabel && <span className="mf-child-history">冻结版 · 最新已发布 {task.newerPublishedLabel}（不自动替换）</span>}
              </td>
              <td>{task.maturity ?? '—'}</td>
              <td><span className={`mf-child-state ${task.state}`}>{task.stateLabel}</span></td>
              <td>
                {task.reason}
                {task.linkedRequestNo && <span className="mf-child-link">关联 {task.linkedRequestNo}（{task.linkedStatus === 'completed' ? '已办结' : '待办'}）</span>}
              </td>
              <td>
                {!view.childPlan?.draft && task.canOpen
                  ? <Button size="sm" variant="secondary" loading={busy} data-testid={`mf-child-open-${task.revisionId}`}
                    onClick={() => task.id && void openChild(task.id)}>
                    <Send size={12} />办理子件
                  </Button>
                  : task.state === 'in_flight'
                    ? <span className="muted">已在途</span>
                    : task.state === 'blocked'
                      ? <span className="mf-child-blocked">先解阻碍</span>
                      : <span className="muted">{task.state === 'satisfied' ? '无需动作' : task.state === 'not_applicable' ? '不适用' : '发起后领取'}</span>}
              </td>
            </tr>)}
          </tbody>
        </table>}
        {view.childPlan.summary.pending > 0 && view.childPlan.applicationId && (
          <p className="mf-child-hold" data-testid="mf-child-hold">
            待处理子件 {view.childPlan.summary.pending} 项：父项不得提前建码/换绑；子件办理完成后本项自动放行。
          </p>
        )}
      </div>}

      {view.childPlan?.draft && target === 'T3' && <p className="mf-child-history" data-testid="mf-child-plan-t3-note">
        <Info size={12} />本版已是 T2：T2→T3 不生成整机子件计划，也不按“目标 T2”预演；转量产前置见下方“尚未到 T3 的子件”。
      </p>}

      {view.childPlan?.staleTarget && <p className="mf-child-history" data-testid="mf-child-plan-history">
        <Info size={12} />{view.childPlan.note}。本次 T2→T3 不生成整机计划，T3 前置见下方“尚未到 T3 的子件”。
      </p>}

      {target === 'T3' && view.t3.childBlockers.length > 0 && <div className="mf-t3-blockers" data-testid="mf-t3-blockers">
        <div className="mf-t3-head">
          <b><AlertTriangle size={13} />转量产前置：子件尚未到 T3</b>
          <Badge tone="orange">{view.t3.childBlockers.length} 颗未齐</Badge>
        </div>
        <p className="mf-t3-note">提交前先办结下列子件；服务端同样会拒绝提前转 T3。</p>
        <table className="rl-table mf-t3-table">
          <thead><tr><th>子件永久号</th><th>版本</th><th>当前成熟度</th><th>下一步</th></tr></thead>
          <tbody>
            {view.t3.childBlockers.map((child) => <tr key={`${child.revisionId}`} data-testid={`mf-t3-blocker-${child.revisionId}`}>
              <td><b>{child.plmNo ?? '—'}</b></td>
              <td className="mono">{child.revisionLabel ?? `#${child.revisionId}`}</td>
              <td><Badge tone={child.maturity === 'T2' ? 'orange' : 'red'}>{child.maturity ?? '无成熟度'}</Badge></td>
              <td>{child.nextAction}</td>
            </tr>)}
          </tbody>
        </table>
      </div>}

      {view.erpSync.asParent.blocked && <div className="mf-erp-gate" data-testid="mf-erp-gate">
        <div className="mf-erp-head">
          <b><AlertTriangle size={13} />新 ERP 业务暂不放行</b>
          <Badge tone="red">父 BOM 待读回 {view.erpSync.asParent.pendingCount} 项</Badge>
        </div>
        <p className="mf-erp-note">
          本物料作为父项，还有子件换码后的父 BOM 未读回一致。按 G04，必要任务全部核对成功前，
          <b>发起试产、首次建码、换绑</b>会被拒绝；发布/技术审批不受影响，其他物料也不受影响。
        </p>
        <table className="rl-table mf-erp-table">
          <thead><tr><th>任务</th><th>子件 / 版本</th><th>码变化</th><th>父版本</th></tr></thead>
          <tbody>
            {view.erpSync.asParent.pending.map((task) => <tr key={task.id} data-testid={`mf-erp-pending-${task.id}`}>
              <td className="mono">{task.taskNo ?? '—'}</td>
              <td>{task.child.plmNo ?? '—'}<span className="mf-erp-sub">{task.child.revisionLabel ?? '—'}</span></td>
              <td className="mono">{task.child.fromCode ?? '无'} → {task.child.toCode}</td>
              <td>{task.parent.revisionLabel ?? '—'}<span className="mf-erp-sub">{task.parent.erpCode ?? '—'}</span></td>
            </tr>)}
          </tbody>
        </table>
      </div>}

      {view.erpSync.asChild && (view.erpSync.asChild.necessary.total > 0 || !view.erpSync.asChild.released)
        && <div className="mf-erp-sync" data-testid="mf-erp-sync">
          <div className="mf-erp-head">
            <b><ShieldCheck size={13} />本次切换的 ERP 同步</b>
            {view.erpSync.asChild.released
              ? <Badge tone="green">已放行</Badge>
              : <Badge tone="orange">ERP 同步中</Badge>}
            <span className="muted">
              必要子件映射 {view.erpSync.asChild.mapping.consistent ? '一致' : '未一致'} ·
              父 BOM {view.erpSync.asChild.necessary.synced}/{view.erpSync.asChild.necessary.total} 已读回
            </span>
          </div>
          <p className="mf-erp-note">{view.erpSync.asChild.note}</p>
          <p className="mf-erp-note" data-testid="mf-erp-sync-summary">
            {view.erpSync.asChild.released
              ? '必要子件映射与直接父 BOM 回读均一致：受影响的新业务已放行。'
              : `暂不放行：${view.erpSync.asChild.reasons.join('；')}`}
          </p>
          {view.erpSync.asChild.tasks.length > 0 && <table className="rl-table mf-erp-table">
            <thead><tr><th>任务</th><th>父项 / 版本</th><th>码变化</th><th>状态</th><th>回读</th></tr></thead>
            <tbody>
              {view.erpSync.asChild.tasks.map((task) => <tr key={task.id} data-testid={`mf-erp-switch-task-${task.id}`}>
                <td className="mono">{task.taskNo ?? '—'}</td>
                <td>{task.parent.plmNo ?? '—'}<span className="mf-erp-sub">{task.parent.revisionLabel ?? '—'} · ERP {task.parent.erpCode ?? '—'}</span></td>
                <td className="mono">{task.codes.from ?? '无'} → {task.codes.to}</td>
                <td>{task.status === 'synced' ? <span className="mf-erp-ok">已同步</span> : <span className="mf-erp-pending">待同步</span>}</td>
                <td>{task.synchronized
                  ? <span className="mf-erp-sub">{task.synchronized.receiptNo ?? '—'} · {task.synchronized.by ?? '—'}{task.synchronized.simulated ? ' · 演练' : ''}</span>
                  : <span className="mf-erp-sub">未登记</span>}</td>
              </tr>)}
            </tbody>
          </table>}
        </div>}

      <ul className="mf-maturity-checks">
        {view.checks.map((check) => <li key={check.code} className={check.ok ? 'ok' : 'blocked'} data-testid={`mf-maturity-check-${check.code}`}>
          {check.ok ? <CheckCircle2 size={12} /> : <AlertTriangle size={12} />}
          <span><b>{check.label}</b>：{check.detail}</span>
        </li>)}
      </ul>

      {application
        ? <div className="mf-maturity-app" data-testid="mf-maturity-application">
          <div className="mf-maturity-app-head">
            <b>{application.requestNo}</b>
            <Badge tone="orange">{application.statusLabel}</Badge>
            <span className="muted">{formatDate(application.requestedAt)} · {application.requestedBy}</span>
          </div>
          <p>{application.nextStep.detail}</p>
          <div className="mf-maturity-app-meta">
            申请 {application.fromMaturity}→{application.toMaturity} · {trialLabel} {application.validationCode ?? '—'}
            {' '}· {formalLabel} {application.productionCode ?? '未建立'}
          </div>
          {returnNote && <div className="mf-maturity-app-note" data-testid="mf-maturity-return-reason">
            <b>退回原因</b> {returnNote}
            {returnDecision && <span className="muted">
              {' '}· {returnDecision.decidedBy} · {formatDate(returnDecision.decidedAt)}
            </span>}
          </div>}
          {application.note && <div className="mf-maturity-app-note">
            {returned ? '原提交说明' : '说明'}：{application.note}
          </div>}
          {returned && canSubmitProposal
            ? <Button size="sm" data-testid="mf-maturity-resubmit"
              onClick={() => { setNote(''); setDialog('create'); }}>
              <Send size={13} />重新提交
            </Button>
            : <Button size="sm" variant="secondary" data-testid="mf-maturity-reopen" onClick={() => setDialog('view')}>
              <RefreshCw size={13} />{returned ? '查看退回详情' : '重新打开'}
            </Button>}
        </div>
        : terminal
          ? <div className="mf-maturity-done" data-testid="mf-maturity-done">
            <div className="mf-maturity-app-head">
              <b><ShieldCheck size={14} />已转量产（T3）</b>
              <Badge tone="green">{maturity}</Badge>
            </div>
            <div className="mf-maturity-app-meta">
              {trialLabel} {view.codes.trial?.code ?? '—'}（{view.codes.trial?.erpName ?? '—'}）
              {' '}· {formalLabel} {view.codes.formal?.code ?? '—'}（{view.codes.formal?.erpName ?? '—'}）
            </div>
            <p>{view.nextStep.detail}</p>
            <div className="mf-maturity-app-meta">
              确认转量产：{view.t3.confirmedAt ? formatDate(view.t3.confirmedAt) : '已确认'} · 未新建码
            </div>
          </div>
          : <div className="mf-maturity-actions">
            <Button size="sm" data-testid="mf-maturity-start"
              disabled={!view.canInitiate || (target === 'T3' && !view.t3.canConfirm)}
              title={[...view.blockedReasons, ...(target === 'T3' ? view.t3.reasons : [])].join('；') || undefined}
              onClick={() => { setNote(''); setDialog('create'); }}>
              <Send size={13} />发起成熟度变更
            </Button>
            <span className="mf-maturity-app-meta">
              {target ? `${maturity ?? '—'} → ${target}${target === 'T3' ? '（生产码沿用）' : '（SQE 确认后由物管回码）'}` : '当前等级无可发起变更'}
            </span>
            {(!view.canInitiate || (target === 'T3' && !view.t3.canConfirm)) && <span className="mf-maturity-blocked">
              {view.blockedReasons[0] ?? (target === 'T3' ? view.t3.reasons[0] : null) ?? '当前不满足发起条件'}
            </span>}
          </div>}

      {view.bindingHistory.length > 0 && <details className="mf-maturity-history" data-testid="mf-maturity-history">
        <summary><History size={12} />两码绑定历史（{view.bindingHistory.length} 条）</summary>
        <table className="rl-table mf-maturity-table">
          <thead><tr><th>码</th><th>用途</th><th>ERP 名称</th><th>版本</th><th>状态</th><th>生效</th></tr></thead>
          <tbody>
            {view.bindingHistory.map((row) => <tr key={row.bindingId}>
              <td className="mono">{row.code}</td>
              <td>{row.usageLabel}</td>
              <td>{row.erpName}</td>
              <td>{row.revisionLabel ?? `#${row.revisionId}`}</td>
              <td>{row.status}{row.validTo ? `（至 ${formatDate(row.validTo)}）` : ''}</td>
              <td>{formatDate(row.validFrom)}</td>
            </tr>)}
          </tbody>
        </table>
      </details>}

      {!terminal && <p className="mf-maturity-note">
        <Info size={12} />
        发起后成熟度仍为 {maturity ?? 'T1'}；{trialLabel} {view.codes.trial?.code ?? '—'} 与已发版本 {revision.revisionLabel ?? '—'} 不变。
        先由 SQE 在「流程中心」确认或退回；T1→T2 经 SQE 确认后再由物料管理员回码并完成确认，
        T2→T3 经 SQE 确认且既有条件齐备后沿用生产码。
      </p>}
    </>}

    <Modal
      open={dialog === 'create' || dialog === 'view'}
      onClose={() => setDialog(null)}
      title={dialog === 'view'
        ? `成熟度变更 ${application?.requestNo ?? ''}`
        : returned
          ? `重新提交成熟度变更 ${application?.requestNo ?? ''}（${maturity ?? '—'} → ${target ?? '—'}）`
          : `发起成熟度变更 ${maturity ?? '—'} → ${target ?? '—'}`}
      description={dialog === 'view'
        ? '查看申请信息、SQE 决定与当前下一步。'
        : returned
          ? `沿用原申请号 ${application?.requestNo ?? ''}、${revision.revisionLabel ?? `#${revision.revisionId}`} 和目标 ${target ?? '—'}；重新提交后仍需 SQE 确认。`
          : target === 'T3'
            ? 'NPI 发起后进入 SQE 确认；确认且既有条件齐备时才转 T3，生产码、两码绑定与已发布版本技术内容不变。'
            : 'NPI 发起后先进入 SQE 确认；确认后由物料管理员回码。发起本身不修改成熟度、两码或已发布版本。'}
      wide
      footer={dialog === 'view'
        ? <Button size="sm" onClick={() => setDialog(null)}>关闭</Button>
        : <>
          <Button size="sm" variant="secondary" onClick={() => setDialog(null)}>取消</Button>
          <Button size="sm" data-testid="mf-maturity-submit" loading={busy}
            disabled={!canSubmitProposal || !target} onClick={() => void submit()}>
            <Send size={13} />{returned ? '重新提交' : '提交申请'}
          </Button>
        </>}
    >
      {view && <div className="mf-maturity-dialog" data-testid="mf-maturity-dialog">
        <div className="mf-maturity-dialog-grid">
          <div><span>物料</span><b>{plmNo} {view.material.name}</b></div>
          <div><span>版本 / 成熟度</span><b>{revision.revisionLabel ?? '—'} · {maturity ?? '—'} → {target ?? '—'}</b></div>
          <div><span>{trialLabel}</span><b className="mono">{view.codes.trial?.code ?? '缺失'}</b></div>
          <div><span>{formalLabel}</span><b className="mono">{view.codes.formal?.code ?? '未建立'}</b></div>
        </div>

        {target === 'T3' && view.t3.childBlockers.length > 0 && <div className="mf-t3-blockers" data-testid="mf-dialog-t3-blockers">
          <div className="mf-t3-head">
            <b><AlertTriangle size={13} />尚未到 T3 的子件（{view.t3.childBlockers.length} 颗）</b>
          </div>
          <ul className="mf-t3-list">
            {view.t3.childBlockers.map((child) => <li key={`dialog-t3-${child.revisionId}`}>
              <b className="mono">{child.plmNo ?? '—'}</b>
              <span className="mono"> / {child.revisionLabel ?? `#${child.revisionId}`}</span>
              <span> · 当前 {child.maturity ?? '无成熟度'}</span>
              <span className="muted"> · 下一步：{child.nextAction}</span>
            </li>)}
          </ul>
          <p className="mf-t3-note">办结后才能提交 T2→T3；提前提交会被服务端拒绝。</p>
        </div>}

        <ul className="mf-maturity-checks">
          {view.checks.map((check) => <li key={`dialog-${check.code}`} className={check.ok ? 'ok' : 'blocked'}>
            {check.ok ? <CheckCircle2 size={12} /> : <AlertTriangle size={12} />}
            <span><b>{check.label}</b>：{check.detail}</span>
          </li>)}
        </ul>

        {view.blockedReasons.length > 0 && <div className="mf-maturity-error">
          <AlertTriangle size={13} />
          <span>{view.blockedReasons.join('；')}</span>
        </div>}

        {returnNote && <div className="mf-maturity-app-note" data-testid="mf-maturity-dialog-return-reason">
          <b>退回原因</b> {returnNote}
          {returnDecision && <span className="muted">
            {' '}· {returnDecision.decidedBy} · {formatDate(returnDecision.decidedAt)}
          </span>}
        </div>}

        {dialog === 'view' && application
          ? <div className="mf-maturity-app" data-testid="mf-maturity-dialog-app">
            <div className="mf-maturity-app-head">
              <b>{application.requestNo}</b>
              <Badge tone="orange">{application.statusLabel}</Badge>
            </div>
            <div className="mf-maturity-dialog-grid">
              <div><span>申请</span><b>{application.fromMaturity} → {application.toMaturity}</b></div>
              <div><span>申请时间</span><b>{formatDate(application.requestedAt)}</b></div>
              <div><span>申请人</span><b>{application.requestedBy}</b></div>
              <div><span>申请时{trialLabel}</span><b className="mono">{application.validationCode ?? '—'}</b></div>
              <div><span>申请时{formalLabel}</span><b className="mono">{application.productionCode ?? '未建立'}</b></div>
            </div>
            <p>{application.nextStep.detail}</p>
            {application.note && <div className="mf-maturity-app-note">
              {returned ? '原提交说明' : '说明'}：{application.note}
            </div>}
          </div>
          : <label className="mf-maturity-textarea">
            <span>给下一办理节点的说明（可空）</span>
            <textarea data-testid="mf-maturity-note" rows={3} value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder={target === 'T3'
                ? '例如：小批试产通过，申请转量产；生产码继续沿用。'
                : '例如：样机验证完成，准备小批试产；正式码尚未建立。'} />
          </label>}

        <p className="mf-maturity-note">
          <Info size={12} />
          {returned
            ? `重新提交后沿用原申请号 ${application?.requestNo ?? ''}，按原流程重新签核；`
            : '提交后按本次流程依次签核；'}
          {revision.revisionLabel ?? '该版本'} 仍为 {maturity ?? '—'}，两码与已发版本不变。
          {target === 'T3'
            ? ' SQE 确认是最后一个人工节点，办结后沿用 T2 生产码。'
            : ' SQE 确认后由物料管理员完成 ERP 建号/换绑与确认，T2 才生效。'}
        </p>
      </div>}
    </Modal>
  </section>;
}
