import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, CheckCircle2, FileWarning, Lock, RotateCcw, Send } from 'lucide-react';
import { ApiError } from '../../api';
import { Button, Input, Modal, useToast } from '../../components/ui';
import { clearDraft, draftKey, readDraft, writeDraft } from '../../components/formDraft';
import { releaseApi } from './api';
import { notifyReleaseChanged } from './events';
import JointReleaseDialog from './JointReleaseDialog';
import { ITEM_STATUS_LABEL, type ReleaseCandidate, type SubmitResult } from './types';
import './release.css';

 
export default function ReleaseDialog({
  open, onClose, entry, materialId, onSubmitted,
}: {
  open: boolean;
  onClose: () => void;
  entry: string;
  /** 从某个物料打开时预选；从列表入口打开可不传 */
  materialId?: number | null;
  onSubmitted?: () => void;
}) {
  const { toast } = useToast();
  const noteDraftKey = draftKey('plm.draft.releaseNote.v1', materialId ?? 'list');
  const [loading, setLoading] = useState(false);
  const [rows, setRows] = useState<ReleaseCandidate[]>([]);
  const [picked, setPicked] = useState<number[]>([]);
  const [note, setNote] = useState(() => readDraft<string>(noteDraftKey) ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; fields: Array<{ field: string; message: string }> } | null>(null);
  const [result, setResult] = useState<SubmitResult | null>(null);
   
  const [codeText, setCodeText] = useState('');
  const [lookup, setLookup] = useState<{ unresolved: string[]; invalid: string[]; versionHints: Array<{ input: string; code: string; hint: string; found: boolean; revisionLabel: string | null; status: string | null; message: string }> } | null>(null);
  const [looking, setLooking] = useState(false);
  /** 09：从某一颗父件带出 BOM 子件（联合申请） */
  const [jointTarget, setJointTarget] = useState<{ materialId: number; revisionId: number } | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError(null); setResult(null);
    try {
      const mine = await releaseApi.candidates();
      const list = mine.items;
      if (materialId) {
        const check = await releaseApi.precheck([materialId]);
        const current = check.items[0];
        if (current && !list.some((item) => item.materialId === current.materialId)) list.unshift(current);
        else if (current) {
          const index = list.findIndex((item) => item.materialId === current.materialId);
          if (index >= 0) list[index] = current;
        }
      }
      setRows(list);
      const preset = materialId
        ? list.filter((item) => item.materialId === materialId && item.ready).map((item) => item.materialId)
        : [];
      setPicked(preset);
    } catch (caught) {
      setError({ text: caught instanceof Error ? caught.message : String(caught), fields: [] });
    } finally {
      setLoading(false);
    }
  }, [materialId]);

  useEffect(() => {
    if (!open) return;
    setNote(''); setPicked([]); setResult(null); setError(null);
    setCodeText(''); setLookup(null);
    void load();
  }, [open, load]);

  /**
   * 按 PLM 编号加入候选（08 · 「直接填需要发布的物料的对应的 PLM 编码就好了」）。
   *
   * 只做"查出来放进表里并预选可发的那几颗"，**不自动提交**；
   * 编号查不到、认不出都当场点名，不按相似名或前缀猜一颗顶上。
   */
  const addByCode = async () => {
    const text = codeText.trim();
    if (!text) return;
    setLooking(true); setError(null);
    try {
      const data = await releaseApi.byCodes(text);
      setLookup({ unresolved: data.unresolved ?? [], invalid: data.invalid ?? [], versionHints: data.versionHints ?? [] });
      const incoming = data.items ?? [];
      setRows((current) => {
        const merged = [...current];
        for (const item of incoming) {
          const index = merged.findIndex((row) => row.materialId === item.materialId);
          if (index >= 0) merged[index] = item;
          else merged.push(item);
        }
        return merged;
      });
      const ready = incoming.filter((item) => item.ready).map((item) => item.materialId);
      if (ready.length) setPicked((current) => Array.from(new Set([...current, ...ready])));
      const hints = data.versionHints ?? [];
      if (hints.length) {
        // 写了版号的输入一律不自动勾选：先让人看清"你要的是哪一版"，再决定升版还是改填
        toast(hints.length === 1 ? hints[0]!.message : `${hints.length} 条输入带了版号，已按真实状态逐条说明`, 'error');
      }
      if (!incoming.length && !(data.unresolved ?? []).length && !(data.invalid ?? []).length && !hints.length) {
        toast('没有可识别的 PLM 编码', 'error');
      }
    } catch (caught) {
      setError({ text: caught instanceof Error ? caught.message : String(caught), fields: [] });
    } finally {
      setLooking(false);
    }
  };

  const pickedRows = useMemo(() => rows.filter((row) => picked.includes(row.materialId)), [rows, picked]);
  const blockedCount = rows.filter((row) => !row.ready).length;

  useEffect(() => {
    if (!open || result) return;
    writeDraft(noteDraftKey, note);
  }, [open, noteDraftKey, note, result]);

  const toggle = (row: ReleaseCandidate) => {
    if (!row.ready) return;
    setPicked((current) => current.includes(row.materialId)
      ? current.filter((id) => id !== row.materialId)
      : [...current, row.materialId]);
  };

  const submit = async () => {
    if (!picked.length) { toast('先勾选要提交的草稿', 'error'); return; }
    setBusy(true); setError(null);
    try {
      const data = await releaseApi.submit(picked, note.trim() || null);
      setResult(data);
      clearDraft(noteDraftKey);
      const single = data.items.length === 1 ? data.items[0] : null;
      toast(data.duplicate
        ? (data.requestNo ? `这批草稿已在 ${data.requestNo} 审核中，没有新建申请` : '这些草稿分属不同申请，已在各自申请中审核')
        : single
          ? `已提交 ${data.requestNo}：首审 ${single.approverName ?? '—'}；${single.nextStep?.detail ?? '审批通过后按流程继续'}（办理人 ${single.nextStep?.roleLabel ?? '—'}，版本 ${single.nextStep?.versionText ?? '按当前状态'}）`
          : `已提交 ${data.requestNo}：${data.items.length} 颗冻结待审；每颗的下一步、办理人与版号见结果表`);
      // 第 10 轮：提交成功即广播，已展开的版本行、Home 行与已打开的待办视图各自重读
      notifyReleaseChanged();
      onSubmitted?.();
    } catch (caught) {
      if (caught instanceof ApiError) {
        setError({ text: caught.message, fields: caught.fields });
      } else {
        setError({ text: caught instanceof Error ? caught.message : String(caught), fields: [] });
      }
    } finally {
      setBusy(false);
    }
  };

  return <>
    <Modal
    open={open}
    closeOnMask={false}
    onClose={onClose}
    wide
    portal
    title={result ? (result.requestNo ? `发布申请 ${result.requestNo}` : '这几颗分属不同申请') : '发起发布 · 提交即冻结'}
    description={result ? undefined : `入口：${entry}｜逐颗校验、整批一次提交：任一颗不满足就整批不提交、零写入；采购按每颗各自判断（同一颗里有效+无效可提交）。`}
    footer={result
      ? <Button size="sm" onClick={onClose}>完成</Button>
      : <>
        <Button size="sm" variant="secondary" onClick={() => { clearDraft(noteDraftKey); onClose(); }}>取消</Button>
        <Button size="sm" loading={busy} disabled={!picked.length} onClick={() => void submit()}>
          <Send size={14} />提交 {picked.length || ''} 颗
        </Button>
      </>}
  >
    {result ? <ResultPanel result={result} rows={rows} /> : <div className="rl-body">
      {loading && <p className="rl-hint">正在核对草稿与采购资料…</p>}
      {error && <div className="rl-error" role="alert">
        <AlertCircle size={15} />
        <div>
          <b>{error.text}</b>
          {error.fields.length > 0 && <ul>
            {error.fields.map((field) => <li key={field.field}>{field.message}</li>)}
          </ul>}
        </div>
      </div>}

      {!loading && rows.length === 0 && <div className="rl-empty">
        <FileWarning size={18} />
        <div>
          <b>没有可提交的草稿</b>
          <p>列表只列你本人负责、且仍是草稿的物料；如果手上只有编号，用下面的「按 PLM 编码直接填」。</p>
        </div>
      </div>}

      {/* 08：手填 PLM 编号即可发起，不再要求先在资料库放一条引用 */}
      <div className="rl-lookup">
        <label htmlFor="rl-plm-codes">按 PLM 编码直接填</label>
        <div className="rl-lookup-row">
          <Input
            id="rl-plm-codes"
            value={codeText}
            onChange={(event) => setCodeText(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void addByCode(); } }}
            placeholder="只填永久号，例如 P0000002；多个用逗号分隔（不要带 /A010）"
            aria-describedby="rl-plm-codes-hint"
          />
          <Button size="sm" variant="secondary" loading={looking} onClick={() => void addByCode()}>按编号加入</Button>
        </div>
        <p id="rl-plm-codes-hint" className="rl-hint">
          只按永久 PLM 号查找当前草稿。写成 <code>/A010</code> 这类版号时，会按那一版的真实状态说明（已发布/在审/不存在），<b>不会</b>丢掉后缀改勾别的版本。
        </p>
        {lookup && (lookup.unresolved.length > 0 || lookup.invalid.length > 0 || lookup.versionHints.length > 0) && <div className="rl-lookup-miss" role="status">
          {lookup.versionHints.map((hint) => <span key={hint.input} data-testid="rl-version-hint">「{hint.input}」：{hint.message}</span>)}
          {lookup.unresolved.length > 0 && <span>查无此号：<b>{lookup.unresolved.join('、')}</b>（确认编号，或先到物料库搜名称）</span>}
          {lookup.invalid.length > 0 && <span>格式不认：<b>{lookup.invalid.join('、')}</b>（应为 1–3 个字母＋数字，如 P0000002）</span>}
        </div>}
      </div>

      {!loading && rows.length > 0 && <>
        <table className="rl-table">
          <thead><tr>
            <th>选</th><th>物料</th><th>版本</th><th>研发</th><th>采购</th><th>BOM</th><th>提交条件</th>
          </tr></thead>
          <tbody>
            {rows.map((row) => <Fragment key={row.materialId}><tr
              className={`${picked.includes(row.materialId) ? 'picked' : ''} ${row.ready ? '' : 'blocked'}`}
              onClick={() => toggle(row)}>
              <td><input type="checkbox" checked={picked.includes(row.materialId)} disabled={!row.ready}
                onChange={() => toggle(row)} onClick={(event) => event.stopPropagation()} aria-label={`选择 ${row.name}`} /></td>
              <td>
                <strong>{row.name}</strong>
                <span className="rl-sub">{row.plmNo ?? '未发号'}{row.spec ? ` · ${row.spec}` : ''}</span>
              </td>
              <td>{row.revisionLabel ?? '草稿'}</td>
              <td className={row.rdFiles ? '' : 'warn'}>{row.rdFiles} 份</td>
              <td className={row.validPurchaseFiles > 0 ? '' : 'warn'}>
                {row.validPurchaseFiles} / {row.purchaseFiles} 份有效
                {row.purchaseIssues.length > 0 && <span className="rl-sub">
                  无效：{row.purchaseIssues.map((issue) => `${issue.name}（${issue.reason}）`).join('；')}
                </span>}
              </td>
              {/* BOM 列窄且不折行：只放短数字；逐行原因在「提交条件」与提示里展开 */}
              <td className={row.bomIssues.length ? 'warn' : ''}>
                {row.bomLines} 行{row.bomIssues.length > 0 ? ` · ${row.bomIssues.length} 项未通过` : ''}
              </td>
              <td>
                {row.mode === 'resubmit'
                  ? <span className="rl-ok"><RotateCcw size={13} />接回 {row.resumeRequestNo} 重提</span>
                  : row.ready
                    ? <span className="rl-ok"><CheckCircle2 size={13} />可提交</span>
                    : <span className="rl-no"><FileWarning size={13} />{row.missing[0]}</span>}
                {/* 已达上限时服务端把同一句放在 missing[0] 与 hint：只显示一次，避免同一行重复 */}
                {!row.ready && row.hint && row.hint !== row.missing[0] && <span className="rl-sub">{row.hint}</span>}
                {row.mode === 'resubmit' && row.hint && <span className="rl-sub">{row.hint}</span>}
                {row.ready && row.nextApprover && <span className="rl-sub">首审人：{row.nextApprover}</span>}
                {row.bomLines > 0 && row.revisionId && <Button size="sm" variant="secondary"
                  data-testid={`rl-joint-${row.materialId}`}
                  onClick={(event) => { event.stopPropagation(); setJointTarget({ materialId: row.materialId, revisionId: row.revisionId! }); }}>
                  <Send size={13} />带出 BOM 子件
                </Button>}
              </td>
            </tr><tr className="rl-next-row">
              <td colSpan={7}>
                {row.nextStep
                  ? <>下一步：{row.nextStep.action}；办理人 {row.nextStep.roleLabel}；版本 {row.nextStep.versionText}</>
                  : '下一步：按当前状态继续'}
              </td>
            </tr></Fragment>)}
          </tbody>
        </table>

        {blockedCount > 0 && <p className="rl-hint">
          <Lock size={13} /> 灰掉的行不能勾选：采购资料一份有效文件都没有、BOM 六项检查仍有未通过项（按行提示改数量/单位/换版/换料/删除）、不是当前维护人、已在审核中、该物料有未办结的在途成熟度申请（F27），或当前没有可接单的首审人。
          <b>边界</b>：① 同一颗料里"有有效件也有无效件"可以提交，无效件随记录保留、不作审阅依据；② 一次勾多颗时，只要有一颗不合格，服务端**整批拒绝、零写入**，不会出现"半批成功"；③ 被拒后可改后重试，已提交过的条目不会重复建单。
        </p>}

        <label className="rl-note">
          <span>给审批人的说明（可空）</span>
          <textarea value={note} onChange={(event) => setNote(event.target.value)} rows={2}
            placeholder="例如：首版结构件，采购已比价；BOM 与图纸版本一致。" />
        </label>

        <p className="rl-hint">提交后：所选版本立即冻结（资料、基础信息、BOM 都不可再改）；申请人没有撤回入口，只有当前审批人可以退回。</p>
      </>}
    </div>}
    </Modal>
    {jointTarget && <JointReleaseDialog
      open
      onClose={() => setJointTarget(null)}
      materialId={jointTarget.materialId}
      revisionId={jointTarget.revisionId}
      entry="流程中心 · 带出 BOM 子件"
      onSubmitted={() => { onSubmitted?.(); }}
    />}
  </>;
}

function ResultPanel({ result, rows }: { result: SubmitResult; rows: ReleaseCandidate[] }) {
  return <div className="rl-body">
    <div className="rl-result">
      <CheckCircle2 size={18} />
      <div>
        <b>{result.duplicate
          ? (result.requestNo ? `这批草稿本来就在 ${result.requestNo} 审核中` : '这些草稿分属不同申请，本来就在审核中')
          : `已提交 ${result.requestNo}`}</b>
        <p>{result.duplicate
          ? '服务端按"同一版本在途只允许一条"处理，这次没有新建申请，也没有重复冻结；逐条的申请号见下表。'
          : '所选条目的版本已冻结，并生成当前审批人的待办；申请人不能撤回。'}</p>
      </div>
    </div>
    <table className="rl-table">
      <thead><tr><th>物料</th><th>申请号</th><th>状态</th><th>冻结摘要</th><th>下一步（办理人 / 版号）</th></tr></thead>
      <tbody>
        {result.items.map((item) => {
          const row = rows.find((candidate) => candidate.materialId === item.materialId);
          return <tr key={item.itemId}>
            <td><strong>{row?.name ?? `物料 ${item.materialId}`}</strong><span className="rl-sub">{row?.plmNo ?? ''}</span></td>
            <td>{item.requestNo ?? result.requestNo ?? '—'}</td>
            <td>{ITEM_STATUS_LABEL[item.status] ?? item.status}</td>
            <td className="rl-digest">{item.digest.slice(0, 16)}…</td>
            <td>
              {item.nextStep ? <>
                <span>{item.nextStep.action}</span>
                <span className="rl-sub">首审：{item.approverName ?? '—'} · 办理人：{item.nextStep.roleLabel} · 版号：{item.nextStep.versionText}</span>
              </> : <span className="rl-sub">已在审核中</span>}
            </td>
          </tr>;
        })}
      </tbody>
    </table>
    <p className="rl-hint">下一步：当前审批人在「流程中心」里逐条审核；退回的条目回到可编辑草稿，其余条目继续冻结。</p>
  </div>;
}
