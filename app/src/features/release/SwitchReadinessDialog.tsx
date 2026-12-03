import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info, RefreshCw, ShieldCheck } from 'lucide-react';
import { Badge, Button, Modal, useToast } from '../../components/ui';
import { ApiError, formatDateTime } from '../../api';
import { switchApi, type SwitchCategory, type SwitchCheck, type SwitchState, type SwitchView } from './switchApi';

/**
 * §9 换绑前核查（物料管理员登记）与旧业务处置（NPI 记录）。
 *
 * 只到证据可交接：不建码、不切换、不写 ERP、不做读回。
 * 未知必须留说明并显示为“未知（不当 0）”；非零库存允许，但要逐类处置与责任人。
 */
const CATEGORY_ORDER: SwitchCategory[] = ['stock', 'purchase', 'outsourcing', 'production'];
const CATEGORY_LABEL: Record<SwitchCategory, string> = {
  stock: '库存', purchase: '未完采购', outsourcing: '未完成委外', production: '未完生产业务',
};
const STATE_OPTIONS: Record<SwitchCategory, Array<{ value: SwitchState; label: string }>> = {
  stock: [
    { value: 'zero', label: '核查为 0' },
    { value: 'known', label: '有数量（非零）' },
    { value: 'unknown', label: '未知（查不到）' },
  ],
  purchase: [
    { value: 'none', label: '无未完采购' },
    { value: 'known', label: '有未完采购' },
    { value: 'unknown', label: '未知（查不到）' },
  ],
  outsourcing: [
    { value: 'none', label: '无未完成委外' },
    { value: 'known', label: '有未完成委外' },
    { value: 'unknown', label: '未知（查不到）' },
  ],
  production: [
    { value: 'none', label: '无未完生产业务' },
    { value: 'known', label: '有未完生产业务' },
    { value: 'unknown', label: '未知（查不到）' },
  ],
};
const ACTIONS = [
  { value: 'finish_old', label: '按旧单完成' },
  { value: 'consume_then_switch', label: '耗尽再切' },
  { value: 'isolate', label: '隔离' },
  { value: 'rework', label: '返工' },
  { value: 'return', label: '退货' },
  { value: 'other', label: '其他处置' },
];

const pad2 = (value: number) => String(value).padStart(2, '0');
const toLocalInput = (date: Date) => `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;

type ItemDraft = { state: '' | SwitchState; qtyText: string; unit: string; detail: string };

function emptyItems(): Record<SwitchCategory, ItemDraft> {
  return {
    stock: { state: '', qtyText: '', unit: '件', detail: '' },
    purchase: { state: '', qtyText: '', unit: '', detail: '' },
    outsourcing: { state: '', qtyText: '', unit: '', detail: '' },
    production: { state: '', qtyText: '', unit: '', detail: '' },
  };
}

export default function SwitchReadinessDialog({ applicationId, canCheck, canDispose, onClose, onSaved }: {
  applicationId: number;
  canCheck: boolean;
  canDispose: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { toast } = useToast();
  const [view, setView] = useState<SwitchView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [scopeText, setScopeText] = useState('');
  const [asOf, setAsOf] = useState(toLocalInput(new Date()));
  const [basis, setBasis] = useState('');
  const [note, setNote] = useState('');
  const [items, setItems] = useState<Record<SwitchCategory, ItemDraft>>(emptyItems);
  const [disp, setDisp] = useState<Record<string, { action: string; responsible: string; note: string }>>({});

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try { setView(await switchApi.detail(applicationId)); }
    catch (caught) { setError(caught instanceof ApiError ? caught.message : '读取核查信息失败'); }
    finally { setLoading(false); }
  }, [applicationId]);

  useEffect(() => { void load(); }, [load]);

  const latest = view?.latestCheck ?? null;
  const pending = latest?.pendingDispositions ?? [];
  const app = view?.application;
  /**
   * 能力位以服务端为准：isAdmin 不等于有 erp.confirm 角色，
   * 否则 NPI 会看到一个注定 403 的“登记核查”表单（step2/T 的 O2 同类问题）。
   */
  const allowCheck = view?.capabilities?.check ?? false;
  const allowDispose = view?.capabilities?.dispose ?? false;

  const setItem = (category: SwitchCategory, patch: Partial<ItemDraft>) => {
    setItems((current) => ({ ...current, [category]: { ...current[category], ...patch } }));
  };

  const submitCheck = async () => {
    if (!view) return;
    setFormError(null);
    if (!scopeText.trim()) { setFormError('请填写核查范围（码、版本、单据范围）'); return; }
    if (!basis.trim()) { setFormError('请填写核查依据（查询路径/单据/截图说明）'); return; }
    const missing = CATEGORY_ORDER.filter((category) => !items[category].state);
    if (missing.length) { setFormError(`还有类别没选核查结果：${missing.map((c) => CATEGORY_LABEL[c]).join('、')}`); return; }
    const badKnown = CATEGORY_ORDER.filter((category) => items[category].state === 'known' && !items[category].qtyText.trim());
    if (badKnown.length) { setFormError(`有未完成业务的类别必须写数量：${badKnown.map((c) => CATEGORY_LABEL[c]).join('、')}`); return; }
    const badUnknown = CATEGORY_ORDER.filter((category) => items[category].state === 'unknown' && !items[category].detail.trim());
    if (badUnknown.length) { setFormError(`标“未知”必须说明查不到什么：${badUnknown.map((c) => CATEGORY_LABEL[c]).join('、')}`); return; }
    const when = new Date(asOf);
    if (Number.isNaN(when.getTime())) { setFormError('业务时点不是合法时间'); return; }

    setBusy(true);
    try {
      const key = typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `switch-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const result = await switchApi.record(applicationId, {
        requestKey: key,
        scopeText: scopeText.trim(),
        asOf: when.toISOString(),
        basis: basis.trim(),
        note: note.trim() || null,
        items: CATEGORY_ORDER.map((category) => ({
          category,
          state: items[category].state as SwitchState,
          qtyText: items[category].qtyText.trim() || null,
          unit: items[category].unit.trim() || null,
          detail: items[category].detail.trim() || null,
        })),
      });
      setView(result.detail);
      toast(result.already ? '本次重复提交，没有新增核查记录' : '核查记录已保存；未切换、未建码、未做 ERP 读回');
      setItems(emptyItems()); setScopeText(''); setBasis(''); setNote(''); setAsOf(toLocalInput(new Date()));
      onSaved();
    } catch (caught) {
      const message = caught instanceof ApiError
        ? [caught.message, ...caught.fields.map((field) => field.message)].join('；')
        : (caught instanceof Error ? caught.message : '保存核查记录失败');
      setFormError(message);
    } finally { setBusy(false); }
  };

  const submitDisposition = async (category: SwitchCategory) => {
    if (!latest) return;
    const draft = disp[category] ?? { action: '', responsible: '', note: '' };
    if (!draft.action) { setFormError(`${CATEGORY_LABEL[category]}请选择处置方式`); return; }
    if (!draft.responsible.trim()) { setFormError(`${CATEGORY_LABEL[category]}请填写责任人`); return; }
    setFormError(null); setBusy(true);
    try {
      const result = await switchApi.dispose(latest.id, {
        category, action: draft.action, responsible: draft.responsible.trim(), note: draft.note.trim() || null,
      });
      setView(result.detail);
      setDisp((current) => ({ ...current, [category]: { action: '', responsible: '', note: '' } }));
      toast(`已记录${CATEGORY_LABEL[category]}的处置与责任人；本段不执行切换`);
      onSaved();
    } catch (caught) {
      setFormError(caught instanceof ApiError ? caught.message : '记录处置失败');
    } finally { setBusy(false); }
  };

  const title = useMemo(() => app
    ? `换绑前核查：${app.plmNo ?? ''} · ${app.toRevisionLabel ?? ''}`
    : '换绑前核查', [app]);

  return <Modal open onClose={onClose} title={title} wide
    description="§9：查当前生产用途码的库存及未完采购、委外、生产业务，记录范围、时点与依据。本段只留证据，不建码、不切换、不写 ERP、不做读回。"
    footer={<>
      <Button size="sm" variant="secondary" onClick={onClose}>关闭</Button>
      {allowCheck && <Button size="sm" loading={busy} data-testid="sw-submit" onClick={() => void submitCheck()}>
        <ShieldCheck size={14} />保存本次核查
      </Button>}
    </>}>
    {loading && <p className="rl-sub">正在读取核查信息…</p>}
    {error && <div className="rl-form-error" role="alert">
      <span>{error}</span>
      <Button size="sm" variant="secondary" onClick={() => void load()}><RefreshCw size={12} />重试</Button>
    </div>}

    {!loading && view && app && <>
      <dl className="rl-meta">
        <div><dt>物料 / 目标版本</dt><dd><b>{app.plmNo} {app.name} · {app.toRevisionLabel ?? '—'}（{app.toMaturity ?? '—'} → T2）</b></dd></div>
        <div><dt>生产码 / 当前绑定</dt><dd><span className="mono">{app.productionCode ?? '未建立'}</span> · {app.productionBindingLabel ?? '—'}</dd></div>
        <div><dt>申请</dt><dd><span className="mono">{app.requestNo}</span> · {app.requestedBy} · {formatDateTime(app.requestedAt)}</dd></div>
        <div><dt>ERP 核对</dt><dd>{view.erpCheck
          ? <>{view.erpCheck.result === 'verified' ? '核对一致' : view.erpCheck.result} · {view.erpCheck.checkedBy} · {formatDateTime(view.erpCheck.checkedAt)}</>
          : '还没有核对记录'}</dd></div>
      </dl>

      <div className={`sw-ready ${view.readiness.ready ? 'ok' : 'blocked'}`} data-testid="sw-readiness">
        <div className="sw-ready-head">
          {view.readiness.ready ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
          <b>{view.readiness.ready ? '证据可交接（仍未切换）' : '还不能进入切换'}</b>
          {latest && <Badge tone={latest.overall === 'clear' ? 'green' : latest.overall === 'unknown' ? 'orange' : 'gray'}>{latest.overallLabel}</Badge>}
        </div>
        {view.readiness.reasons.length > 0 && <ul className="sw-ready-reasons">
          {view.readiness.reasons.map((reason) => <li key={reason}>{reason}</li>)}
        </ul>}
        <p className="sw-ready-next">下一步：<b>{view.readiness.nextStep.action}</b>（{view.readiness.nextStep.roleLabel}）—— {view.readiness.nextStep.detail}</p>
        <p className="sw-ready-flag">未执行：建码 / 切换 / ERP 读回。</p>
      </div>

      {latest && <div className="sw-latest" data-testid="sw-latest">
        <div className="sw-latest-head">
          <b>最近一次核查</b>
          <span className="muted">{latest.checkedBy} · 系统写入 {formatDateTime(latest.checkedAt)}</span>
        </div>
        <dl className="rl-meta">
          <div><dt>核查范围</dt><dd>{latest.scopeText}</dd></div>
          <div><dt>业务时点</dt><dd>{formatDateTime(latest.asOf)}</dd></div>
          <div><dt>依据</dt><dd>{latest.basis}</dd></div>
        </dl>
        <table className="rl-table sw-table" data-testid="sw-items">
          <thead><tr><th>类别</th><th>核查结果</th><th>数量 / 未知说明</th><th>处置与责任人</th></tr></thead>
          <tbody>
            {latest.items.map((item) => <tr key={item.category} data-testid={`sw-item-${item.category}`}>
              <td>{item.categoryLabel}</td>
              <td>
                <span className={item.state === 'unknown' ? 'sw-unknown' : item.state === 'known' ? 'rl-no' : 'rl-ok'}>{item.stateLabel}</span>
                {item.detail && item.state !== 'known' && <span className="rl-sub">{item.detail}</span>}
              </td>
              <td>
                {item.state === 'known'
                  ? <><b>{item.qtyText}</b>{item.unit ? ` ${item.unit}` : ''}{item.detail && <span className="rl-sub">{item.detail}</span>}</>
                  : item.state === 'unknown' ? '—（未知，不当 0）' : '—'}
              </td>
              <td>
                {item.latestDisposition
                  ? <><b>{item.latestDisposition.actionLabel}</b> · 责任人 {item.latestDisposition.responsible}
                    <span className="rl-sub">{item.latestDisposition.decidedBy} · {formatDateTime(item.latestDisposition.decidedAt)}</span></>
                  : item.state === 'known' ? <span className="sw-missing">未定处置</span> : <span className="muted">无需处置</span>}
              </td>
            </tr>)}
          </tbody>
        </table>
      </div>}

      {allowCheck && <div className="sw-form" data-testid="sw-form">
        <h3><Info size={14} />登记本次核查（物料管理员）</h3>
        <div className="sw-form-grid">
          <label className="rl-note"><span>核查范围（码 / 版本 / 单据范围）</span>
            <input className="input" value={scopeText} data-testid="sw-scope"
              onChange={(event) => setScopeText(event.target.value)}
              placeholder="例如：生产码 10000007730 全部未结采购/委外/生产工单；绑定版本 A010。" /></label>
          <label className="rl-note"><span>业务时点（ERP 查询截止）</span>
            <input type="datetime-local" className="input" value={asOf} data-testid="sw-as-of"
              onChange={(event) => setAsOf(event.target.value)} /></label>
        </div>
        <label className="rl-note"><span>核查依据（查询路径 / 单据号 / 截图说明）</span>
          <textarea rows={2} value={basis} data-testid="sw-basis"
            onChange={(event) => setBasis(event.target.value)}
            placeholder="例如：ERP 库存查询 10000007730=1200 件；采购未交 PO-2026-018 300 件；委外无；工单 WO-114 在制 80 件。查询人 xxx。" /></label>

        <table className="rl-table sw-table">
          <thead><tr><th>类别</th><th>核查结果</th><th>数量 / 单位</th><th>说明（未知必填）</th></tr></thead>
          <tbody>
            {CATEGORY_ORDER.map((category) => <tr key={category}>
              <td>{CATEGORY_LABEL[category]}</td>
              <td>
                <select className="input" value={items[category].state} data-testid={`sw-state-${category}`}
                  onChange={(event) => setItem(category, { state: event.target.value as ItemDraft['state'] })}>
                  <option value="">请选择</option>
                  {STATE_OPTIONS[category].map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </td>
              <td className="sw-qty">
                <input className="input" value={items[category].qtyText} data-testid={`sw-qty-${category}`}
                  onChange={(event) => setItem(category, { qtyText: event.target.value })} placeholder="数量" />
                <input className="input" value={items[category].unit} data-testid={`sw-unit-${category}`}
                  onChange={(event) => setItem(category, { unit: event.target.value })} placeholder="单位" />
              </td>
              <td>
                <input className="input" value={items[category].detail} data-testid={`sw-detail-${category}`}
                  onChange={(event) => setItem(category, { detail: event.target.value })}
                  placeholder="未知或已知都要写清范围" />
              </td>
            </tr>)}
          </tbody>
        </table>
        <label className="rl-note"><span>备注（可选）</span>
          <textarea rows={2} value={note} onChange={(event) => setNote(event.target.value)} /></label>
        {formError && <p className="rl-form-error" role="alert" data-testid="sw-form-error">{formError}</p>}
      </div>}

      {allowDispose && latest && pending.length > 0 && <div className="sw-dispose" data-testid="sw-dispose">
        <h3><ShieldCheck size={14} />NPI 处置（旧业务与责任人）</h3>
        <p className="rl-sub">只对“有未完成业务”的类别定处置；未定处置不能切换。这里只记录，不执行。</p>
        {pending.map((row) => {
          const draft = disp[row.category] ?? { action: '', responsible: '', note: '' };
          return <div className="sw-dispose-row" key={row.category}>
            <div className="sw-dispose-head">
              <b>{row.categoryLabel}</b>
              <span className="muted">{row.stateLabel} · {row.qtyText ?? '—'}</span>
            </div>
            <div className="sw-dispose-grid">
              <select className="input" value={draft.action} data-testid={`sw-action-${row.category}`}
                onChange={(event) => setDisp((current) => ({ ...current, [row.category]: { ...draft, action: event.target.value } }))}>
                <option value="">选择处置方式</option>
                {ACTIONS.map((action) => <option key={action.value} value={action.value}>{action.label}</option>)}
              </select>
              <input className="input" value={draft.responsible} data-testid={`sw-responsible-${row.category}`}
                onChange={(event) => setDisp((current) => ({ ...current, [row.category]: { ...draft, responsible: event.target.value } }))}
                placeholder="责任人（姓名/岗位）" />
              <input className="input" value={draft.note}
                onChange={(event) => setDisp((current) => ({ ...current, [row.category]: { ...draft, note: event.target.value } }))}
                placeholder="说明（可选）" />
              <Button size="sm" variant="secondary" loading={busy} data-testid={`sw-dispose-${row.category}`}
                onClick={() => void submitDisposition(row.category)}>记录处置</Button>
            </div>
          </div>;
        })}
        {formError && <p className="rl-form-error" role="alert" data-testid="sw-dispose-error">{formError}</p>}
      </div>}

      {view.checks.length > 1 && <div className="sw-history" data-testid="sw-history">
        <b>核查历史（{view.checks.length} 次）</b>
        <ul>
          {view.checks.map((check: SwitchCheck) => <li key={check.id}>
            <span className="mono">{formatDateTime(check.checkedAt)}</span> · {check.checkedBy} · {check.overallLabel}
            <span className="muted"> · {check.scopeText}</span>
          </li>)}
        </ul>
      </div>}
    </>}
  </Modal>;
}
