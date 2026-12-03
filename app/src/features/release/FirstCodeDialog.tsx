import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Hash, RefreshCw, ShieldCheck, Tag } from 'lucide-react';
import { Badge, Button, Modal, useToast } from '../../components/ui';
import { ApiError, formatDateTime } from '../../api';
import { firstCodeApi, type FirstCodeCreateInput, type FirstCodeFacts, type FirstCodeScenario } from './firstCodeApi';

/**
 * 首次取得生产用途码（物料管理员，隔离演练）。
 *
 * - 3 类：T2 首次建立 1 码；
 * - 5/10 类（方案 A）：T2 首次建立正式码——与试制码**同前缀、不同完整编码**，
 *   ERP 名称加“（正式版）”，PLM 主体名称不变。
 *
 * 只在“系统和 ERP 都没有既有生产用途码、最新核对一致、无受影响父 BOM”时可办。
 * 码与名称都来自 ERP 回执，PLM 只校验主体/用途/前缀/后缀/归属；失败不建身份、不绑、不生效。
 */
const SCENARIOS: Array<{ value: FirstCodeScenario; label: string }> = [
  { value: 'success', label: '回执成功（ERP 给出生产用途码）' },
  { value: 'failed', label: 'ERP 处理失败' },
  { value: 'wrong_prefix', label: '回执前缀与本类别不符' },
  { value: 'wrong_usage', label: '回执用途是“试制”，不是正式' },
  { value: 'wrong_suffix', label: 'ERP 名称后缀错误/缺失' },
  { value: 'same_code', label: '回执与现有试制码同码' },
  { value: 'code_conflict', label: '回执的码已被别的物料占用' },
  { value: 'subject_mismatch', label: '回执主体与申请不一致' },
  { value: 'missing', label: '回执缺失' },
];

export default function FirstCodeDialog({ applicationId, onClose, onDone }: {
  applicationId: number;
  onClose: () => void;
  onDone: () => void;
}) {
  const { toast } = useToast();
  const [view, setView] = useState<FirstCodeFacts | null>(null);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [scenario, setScenario] = useState<FirstCodeScenario>('success');

  const load = useCallback(async () => {
    setLoading(true);
    try { setView(await firstCodeApi.detail(applicationId)); setReadError(null); }
    catch (caught) { setReadError(caught instanceof ApiError ? caught.message : '读取首次建码信息失败'); }
    finally { setLoading(false); }
  }, [applicationId]);

  useEffect(() => { void load(); }, [load]);

  const app = view?.application;
  const dual = Boolean(app?.dual);
  const formalLabel = app?.formalLabel ?? '生产码';
  const trialLabel = app?.trialLabel ?? '验证码';
  const completed = app?.status === 'completed';
  const lastFailure = view?.lastFailure ?? null;
  const lastFailed = Boolean(lastFailure && !lastFailure.superseded);
  const canSubmit = Boolean(view?.eligible && !completed && !view.existingProduction);

  const submit = async () => {
    if (!view || !app?.validationCode) return;
    setSubmitError(null); setBusy(true);
    try {
      const key = typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `first-code-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const result = await firstCodeApi.create(applicationId, {
        requestKey: key,
        scenario,
        expectedRevisionId: app.revisionId,
        expectedValidationCode: app.validationCode,
      });
      setView(result.detail);
      toast(result.already
        ? '本次没有重复建码：状态未变'
        : result.completed
          ? `已建立${formalLabel} ${result.detail.result?.code ?? ''}；${app.revisionLabel ?? ''} 生效 T2`
            + (result.parentBom && result.parentBom.created > 0
              ? `；已生成 ${result.parentBom.created} 个父 BOM 同步待办（待物料管理员在 ERP 核对，未视为已同步）`
              : '')
          : '已记录回执，但未完成建码');
      onDone();
    } catch (caught) {
      const message = caught instanceof ApiError
        ? [caught.message, ...caught.fields.map((field) => field.message)].join('；')
        : (caught instanceof Error ? caught.message : '首次建码失败');
      setSubmitError(message);
      await load();
    } finally { setBusy(false); }
  };

  return <Modal open onClose={onClose} wide
    title={`${dual ? '首次取得正式码' : '首次取得 1 码'}：${app?.plmNo ?? ''} · ${app?.revisionLabel ?? ''}`}
    description={dual
      ? '§8 + 方案 A：5/10 类 T1 用试制码；T2 首次建立正式码（同财务前缀、不同完整编码），ERP 名称加“（正式版）”。码与名称只来自 ERP 回执，PLM 不自行拼号；本段为隔离演练。'
      : '§8：普通 3 类 T1 用 3 码，T2 首次建立 1 码。码只来自 ERP 回执，PLM 不自行拼号；本段为隔离演练，不写真实 ERP。'}
    footer={<>
      <Button size="sm" variant="secondary" onClick={onClose}>关闭</Button>
      {canSubmit && <Button size="sm" loading={busy} data-testid="fc-submit" onClick={() => void submit()}>
        <Tag size={14} />向 ERP 申请建{formalLabel}（演练）
      </Button>}
    </>}>
    {loading && <p className="rl-sub">正在读取首次建码信息…</p>}
    {readError && <div className="rl-form-error" role="alert" data-testid="fc-read-error">
      <span>{readError}</span>
      <Button size="sm" variant="secondary" onClick={() => void load()}><RefreshCw size={12} />重读</Button>
    </div>}
    {submitError && <div className="rl-form-error" role="alert" data-testid="fc-submit-error">
      <span>{submitError}</span>
      <Button size="sm" variant="secondary" onClick={() => setSubmitError(null)}>关闭提示</Button>
    </div>}

    {!loading && view && app && <>
      <div className="sx-drill" data-testid="fc-drill">
        <b>隔离演练</b>
        <span>{view.erp.source}；adapter {view.erp.adapter}，simulated=true；不写真实 ERP。</span>
      </div>

      <dl className="rl-meta">
        <div><dt>物料 / 版本</dt><dd><b>{app.plmNo} {app.name} · {app.revisionLabel ?? '—'}</b></dd></div>
        <div><dt>类别 / 码型</dt><dd>{app.categoryLabel} · {app.codeLabel}（{app.maturity ?? '—'} → T2）</dd></div>
        <div><dt>{trialLabel}（保留）</dt><dd className="mono">{app.validationCode ?? '缺失'}
          {dual ? <span className="rl-sub">　ERP 名称「{view.erpRule.trialName}」</span> : null}</dd></div>
        <div><dt>将建立的{formalLabel}</dt><dd>
          <span className="rl-sub">前缀 {view.erpRule.prefix ?? '—'}{view.erpRule.samePrefix ? `（与本物料财务类别相同）` : ''}；必须与 {view.erpRule.mustDifferFrom ?? '现有码'} 不同完整编码</span>
          {dual ? <span className="rl-sub">　ERP 名称「{view.erpRule.expectedName}」</span> : null}
        </dd></div>
        <div><dt>申请</dt><dd><span className="mono">{app.requestNo}</span> · {app.requestedBy}</dd></div>
      </dl>

      {dual && <p className="mf-maturity-erp-rule" data-testid="fc-erp-rule"><Tag size={12} />{view.erpRule.rule}</p>}

      <div className={`sx-state ${completed ? 'ok' : view.existingProduction ? 'blocked' : view.eligible ? 'ready' : 'blocked'}`} data-testid="fc-state">
        <div className="sx-state-head">
          {completed ? <CheckCircle2 size={15} /> : view.existingProduction || !view.eligible ? <AlertTriangle size={15} /> : <ShieldCheck size={15} />}
          <b>{completed
            ? `已完成首次建${formalLabel}（演练）`
            : view.existingProduction
              ? `已有${formalLabel}，首次建码不适用`
              : view.eligible ? `系统和 ERP 都无既有${formalLabel}，可向 ERP 申请建码` : '还不能建码'}</b>
          {view.firstCode && <Badge tone={completed ? 'green' : 'orange'}>{view.firstCode.status}</Badge>}
        </div>
        {view.existingProduction && !completed && <p className="sx-state-text">
          已有{formalLabel} {view.existingProduction.code ?? '—'}（来源 {view.existingProduction.source}）：
          按已有码走“接管/换绑”，本入口不建新码。
        </p>}
        {!completed && !view.existingProduction && view.reasons.length > 0 && <ul className="sx-reasons">
          {view.reasons.map((reason) => <li key={reason}>{reason}</li>)}
        </ul>}
        {completed && view.result && <p className="sx-state-text">
          {view.result.code} 已建立并绑定 {view.result.revisionLabel ?? ''}；该版本成熟度 {view.result.maturity ?? 'T2'}；
          申请已办结，指针指向 {view.result.pointerRevisionId === view.result.revisionId ? view.result.revisionLabel : '—'}。
        </p>}
        <p className="sx-state-note">影响：{view.impact.note}</p>
      </div>

      {!completed && <ul className="mf-maturity-checks fc-checks" data-testid="fc-checks">
        {view.checks.map((check) => <li key={check.code} className={check.ok ? 'ok' : 'blocked'}>
          {check.ok ? <CheckCircle2 size={12} /> : <AlertTriangle size={12} />}
          <span><b>{check.label}</b>：{check.detail}</span>
        </li>)}
      </ul>}

      {!completed && <div className="fc-erp" data-testid="fc-erp">
        <b>两侧都没有既有{formalLabel}（两条独立查询）</b>
        <ul>
          <li>PLM 侧：生产身份 {view.checks.find((c) => c.code === 'no-production-identity')?.ok ? '0 个' : '有'}；
            生产用途绑定 {view.checks.find((c) => c.code === 'no-production-binding')?.ok ? '0 条（含历史）' : '有'}。</li>
          <li>ERP 侧（drill 模拟登记表）：生产用途码 {view.erp.productionCodes.length} 个
            {view.erp.productionCodes.length > 0 ? `（${view.erp.productionCodes.map((c) => c.code).join('、')}）` : '（无）'}；
            {trialLabel} {view.erp.validationCodes.map((c) => c.code).join('、') || '无'}。</li>
          <li>最新人工核对：{view.latestCheck
            ? `${view.latestCheck.resultLabel} · ${dual ? '正式码' : '生产码'} ${view.latestCheck.productionState === 'missing' ? '未建立' : view.latestCheck.productionCode ?? '已有'} · ${view.latestCheck.checkedBy} · ${formatDateTime(view.latestCheck.checkedAt)}`
            : '尚无记录'}。</li>
        </ul>
      </div>}

      {lastFailed && <div className="sx-last-failure" data-testid="fc-last-failure">
        <b>最近一次回执的具体原因：{lastFailure?.outcomeLabel}</b>
        <p>{lastFailure?.message}</p>
        <span className="sx-last-failure-meta">
          回执 {lastFailure?.code ?? '—'} · 办理 {lastFailure?.requestedBy} · {lastFailure?.at ? formatDateTime(lastFailure.at) : '—'}
        </span>
        <span className="muted">未建身份、未建绑定、未改成熟度、未同步指针；可改回“成功”重试。</span>
      </div>}

      {view.attempts.length > 0 && <div className="sx-receipts" data-testid="fc-attempts">
        <b>建码尝试（{view.attempts.length} 次）</b>
        <table className="rl-table fc-table">
          <thead><tr><th>时间</th><th>回执</th><th>码</th><th>ERP 名称</th><th>说明</th></tr></thead>
          <tbody>
            {view.attempts.map((attempt) => <tr key={attempt.id}>
              <td>{formatDateTime(attempt.at)}</td>
              <td><span className={attempt.outcome === 'success' ? 'rl-ok' : 'rl-no'}>{attempt.outcomeLabel}</span>
                <span className="rl-sub">{attempt.adapter} · {attempt.simulated ? '演练' : '真实'}</span></td>
              <td className="mono">{attempt.code ?? '—'}</td>
              <td>{attempt.erpName ?? '—'}</td>
              <td>{attempt.message}</td>
            </tr>)}
          </tbody>
        </table>
      </div>}

      {completed && view.result && <div className="fc-result" data-testid="fc-result">
        <b><Hash size={13} />建码结果（同一 PLM 编号、同一技术版本）</b>
        <dl className="rl-meta">
          <div><dt>{trialLabel}（保留）</dt><dd className="mono">{view.result.trialCode ?? '—'}
            {dual ? <span className="rl-sub">　ERP 名称「{view.result.trialErpName}」</span> : null}</dd></div>
          <div><dt>{formalLabel}（新建）</dt><dd className="mono">{view.result.code ?? '—'}
            {dual ? <span className="rl-sub">　ERP 名称「{view.result.erpName}」</span> : null}</dd></div>
          <div><dt>生产身份</dt><dd className="mono">#{view.result.identityId} · {view.result.code}</dd></div>
          <div><dt>生产绑定</dt><dd className="mono">#{view.result.bindingId} · current → {view.result.revisionLabel}</dd></div>
          <div><dt>成熟度</dt><dd><b>{view.result.maturity}</b>（T1→T2）</dd></div>
          <div><dt>当前试产指针</dt><dd>{view.result.pointerRevisionId === view.result.revisionId ? `${view.result.revisionLabel}（一致）` : '未同步'}</dd></div>
          <div><dt>换绑事件</dt><dd>#{view.result.switchId} · {view.result.switchStatus}</dd></div>
          <div><dt>申请</dt><dd>{app.status === 'completed' ? '已办结' : app.status}</dd></div>
        </dl>
        <p className="rl-sub">
          {dual
            ? `两码各自保留用途：${trialLabel} ${view.result.trialCode ?? '—'}（试制）、${formalLabel} ${view.result.code ?? '—'}（正式）；T3 沿用正式码，不再新建。`
            : `验证用途码保持 ${app.validationCode ?? '—'} 不变；PLM 编号与技术版本未变，没有新建版本。`}
        </p>
      </div>}

      {!completed && !view.existingProduction && <div className="sx-form">
        <label className="rl-note"><span>演练回执结果（仅隔离环境）</span>
          <select className="input" value={scenario} data-testid="fc-scenario"
            onChange={(event) => setScenario(event.target.value as FirstCodeScenario)}>
            {SCENARIOS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select></label>
        <p className="rl-sub">失败/前缀不符/用途不符/后缀不符/同码/归属冲突/主体不匹配/回执缺失都不会建码；进度会保留，可改回“成功”重试。</p>
      </div>}
    </>}
  </Modal>;
}
