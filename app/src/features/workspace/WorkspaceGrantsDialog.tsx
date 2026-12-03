import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Info, LoaderCircle, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { Badge, Button, Checkbox, Field, Input, Modal } from '../../components/ui';
import { workspaceApi, type GrantCandidateDto, type GrantRowDto } from './api';
import { classifyError } from './errors';
import { createGeneration } from './generation';
import {
  GROUP_LABELS, INHERIT_HINT, PERM_LABELS, availableSubjects, grantableFor, isRowEditable,
  normalizeSelection, subjectFromCandidate, subjectFromRow, subjectLabel, summarizePerms,
  type FolderPerm, type PermGroup, type SubjectInfo, type SubjectView,
} from './grantOptions';

/** 草稿自带身份快照：编辑/新增时把"这是谁"定下来，之后不再回头查候选列表 */
type Draft = { mode: 'new' | 'edit'; subject: SubjectView; perms: string[]; inherit: boolean };

const PAGE = 50;

 
export function WorkspaceGrantsDialog({
  open, onClose, folderId, folderName, projectId, aclVersion, actorCapabilities, onChanged,
}: {
  open: boolean;
  onClose: () => void;
  folderId: number;
  folderName: string;
  projectId: number;
  aclVersion: number;
  actorCapabilities: readonly string[];
  onChanged: () => void;
}) {
  const [grants, setGrants] = useState<GrantRowDto[]>([]);
  const [version, setVersion] = useState(aclVersion);
  const [candidates, setCandidates] = useState<GrantCandidateDto[]>([]);
  const [candidateTotal, setCandidateTotal] = useState(0);
  const [candidateError, setCandidateError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'stale' | 'error'; text: string } | null>(null);

   
  const generation = useRef(createGeneration());

  const grantable = useMemo(() => grantableFor(actorCapabilities), [actorCapabilities]);
  // 候选只影响"能选谁新增"，与已有授权的身份无关
  const pickable = useMemo(() => availableSubjects(candidates, grants), [candidates, grants]);

  async function reload() {
    const token = generation.current.token();
    setLoading(true);
    setLoadError(null);
    try {
      const data = await workspaceApi.listFolderGrants(folderId);
      if (!generation.current.isCurrent(token)) return;
      setGrants(data.grants);
      setVersion(data.acl_version);
    } catch (error) {
      if (!generation.current.isCurrent(token)) return;
      setLoadError(classifyError(error).detail || '读取授权失败');
    } finally {
      if (generation.current.isCurrent(token)) setLoading(false);
    }
  }

  async function loadCandidates(keyword: string) {
    const token = generation.current.token();
    setSearching(true);
    setCandidateError(null);
    try {
      const data = await workspaceApi.listGrantCandidates(folderId, { q: keyword, limit: PAGE });
      if (!generation.current.isCurrent(token)) return;
      setCandidates(data.candidates);
      setCandidateTotal(data.total);
    } catch (error) {
      if (!generation.current.isCurrent(token)) return;
      // 目录范围查询失败属权限/绑定问题：如实说明，不退回"手输 ID"，也不影响已有授权的身份显示
      setCandidates([]);
      setCandidateTotal(0);
      setCandidateError(classifyError(error).detail || '无法查询本项目有效成员');
    } finally {
      if (generation.current.isCurrent(token)) setSearching(false);
    }
  }

  useEffect(() => {
    // 换目录 / 关弹窗：授权、候选、草稿、提示全部作废，不跨上下文复用（缓存不串）
    generation.current.bump();
    setGrants([]);
    setCandidates([]);
    setCandidateTotal(0);
    setCandidateError(null);
    setDraft(null);
    setConfirmRevoke(null);
    setNotice(null);
    setQuery('');
    setLoadError(null);
    setLoading(false);
    setSearching(false);
    if (!open) return;
    void reload();
    void loadCandidates('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, folderId]);

  function startEdit(row: GrantRowDto) {
    if (!isRowEditable(row)) return;
    setNotice(null);
    setConfirmRevoke(null);
    setDraft({
      mode: 'edit',
      subject: subjectFromRow(row),
      perms: row.perms.filter((perm) => grantable.includes(perm as FolderPerm)),
      inherit: Number(row.inherit) === 1,
    });
  }

  function startNew(candidate: SubjectInfo) {
    setNotice(null);
    setConfirmRevoke(null);
    setDraft({ mode: 'new', subject: subjectFromCandidate(candidate), perms: [], inherit: true });
  }

  function togglePerm(perm: FolderPerm) {
    setDraft((current) => current && ({
      ...current,
      perms: current.perms.includes(perm) ? current.perms.filter((item) => item !== perm) : [...current.perms, perm],
    }));
  }

  async function save() {
    if (!draft || saving) return;
    setSaving(true);
    setNotice(null);
    try {
      const result = await workspaceApi.putFolderGrant({
        folderId, subjectUserId: draft.subject.userId, projectId,
        perms: normalizeSelection(draft.perms), inherit: draft.inherit ? 1 : 0,
        aclVersion: version,
      });
      setVersion(result.acl_version);
      setDraft(null);
      await reload();
      onChanged();
    } catch (error) {
      const info = classifyError(error);
      if (info.status === 409 && info.kind !== 'conflict') {
         
        await reload();
        setNotice({ kind: 'stale', text: '授权在你操作期间发生了变化。已读取最新状态，请确认后再次保存。' });
      } else {
        setNotice({ kind: 'error', text: info.detail || info.title });
      }
    } finally {
      setSaving(false);
    }
  }

  async function revoke(subjectUserId: number) {
    if (saving) return;
    setSaving(true);
    setNotice(null);
    try {
      const result = await workspaceApi.revokeFolderGrant({ folderId, subjectUserId, aclVersion: version });
      setVersion(result.acl_version);
      setConfirmRevoke(null);
      await reload();
      onChanged();
    } catch (error) {
      const info = classifyError(error);
      if (info.status === 409 && info.kind !== 'conflict') {
        await reload();
        setNotice({ kind: 'stale', text: '授权在你操作期间发生了变化。已读取最新状态，请确认后再次撤销。' });
      } else {
        setNotice({ kind: 'error', text: info.detail || info.title });
      }
    } finally {
      setSaving(false);
    }
  }

  // 撤销确认的身份取自**授权行**，与候选搜索无关；行已不在列表时不渲染确认条（避免对空对象操作）
  const revokeRow = confirmRevoke === null ? null : grants.find((row) => row.subject_user_id === confirmRevoke) ?? null;
  const revokeLabel = revokeRow ? subjectLabel(subjectFromRow(revokeRow)) : null;
  const draftLabel = draft ? subjectLabel(draft.subject) : null;

  const footer = <div className="wb-grant-footer">
    {notice && <div className={`notice ${notice.kind === 'error' ? 'danger' : 'warning'}`}>
      <Info size={14} /><span>{notice.text}</span>
    </div>}
    <div className="wb-grant-footer-actions">
      {draft ? <>
        <span className="muted wb-grant-footer-hint">
          只能授出你自己持有、且允许转授的权限；「管理目录授权」不在可授范围。
        </span>
        <Button variant="secondary" onClick={() => setDraft(null)} disabled={saving}>取消</Button>
        <Button onClick={() => void save()} loading={saving} disabled={!draft.perms.length}>
          保存{normalizeSelection(draft.perms).length ? `（${normalizeSelection(draft.perms).length} 项）` : ''}
        </Button>
      </> : <Button variant="secondary" onClick={onClose}>关闭</Button>}
    </div>
  </div>;

  return <Modal
    open={open}
    onClose={onClose}
    wide
    title={`目录授权 · ${folderName}`}
    description="这里显示并修改本目录的直接授权。它不是完整有效权限预览：某人还可能通过上级目录获得权限。"
    footer={footer}
  >
    <div className="wb-grant">
      <div className="wb-grant-meta">
        <Badge tone="blue"><ShieldCheck size={12} /> 直接授权 {grants.length} 条</Badge>
        <span className="muted">授权版本 v{version}</span>
        <Button size="sm" variant="ghost" onClick={() => void reload()} loading={loading}>重新读取</Button>
      </div>

      {loadError && <div className="notice danger"><AlertCircle size={14} /><span>{loadError}</span></div>}

      {loading && !grants.length && <div className="wb-grant-empty"><LoaderCircle className="spin" size={16} />正在读取授权…</div>}
      {!loading && !grants.length && !loadError && <div className="wb-grant-empty">本目录还没有任何直接授权。授权记录会显示在这里。</div>}

      {grants.length > 0 && <div className="wb-grant-table-wrap">
        <table className="wb-grant-table">
          <thead><tr><th>成员</th><th>直接权限</th><th>继承上级</th><th>授予</th><th /></tr></thead>
          <tbody>
            {grants.map((row) => {
              const editable = isRowEditable(row);
              const editing = draft?.mode === 'edit' && draft.subject.userId === row.subject_user_id;
              const who = subjectLabel(subjectFromRow(row));
              return <tr key={row.subject_user_id} data-grant-row={row.subject_user_id} data-subject-state={who.state}>
                <td>
                  <span className="cell-main">{who.text}</span>
                  {who.note && <span className="cell-sub">{who.note}</span>}
                </td>
                <td>{summarizePerms(row.perms)}
                  {!editable && <span className="cell-sub">含「管理目录授权」，不可转授，只能走专门交接</span>}</td>
                <td>{Number(row.inherit) === 1 ? '继承' : '不继承'}</td>
                <td className="muted">{row.granted_by} · {row.granted_at.slice(0, 10)}</td>
                <td className="wb-grant-actions">
                  {editing ? <span className="muted">正在编辑</span> : <>
                    <Button size="sm" variant="ghost" disabled={!editable} title={editable ? undefined : '含管理权限的授权需专门交接，不能在此修改'} onClick={() => startEdit(row)}>编辑</Button>
                    <Button size="sm" variant="ghost" disabled={!editable || saving} title={editable ? undefined : '含管理权限的授权需专门交接，不能在此撤销'}
                      onClick={() => setConfirmRevoke(row.subject_user_id)}><Trash2 size={13} />撤销</Button>
                  </>}
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>}

      {revokeLabel && <div className="notice warning">
        <Info size={14} />
        <span>
          确认撤销 {revokeLabel.text} 在本目录的直接授权？只撤这一行；
          此人若还有上级继承或其它来源，权限不会因此清空。
          {!revokeLabel.known && '（当前还没取到这个人的身份，建议先向项目管理员核实，不要凭编号盲撤。）'}
        </span>
        <Button size="sm" variant="danger" loading={saving} onClick={() => void revoke(revokeRow!.subject_user_id)}>确认撤销</Button>
        <Button size="sm" variant="ghost" onClick={() => setConfirmRevoke(null)}>取消</Button>
      </div>}

      {draft && <div className="wb-grant-editor">
        <div className="wb-grant-editor-head">
          <strong>{draft.mode === 'new' ? '新增授权' : '编辑授权'} · {draftLabel?.text}</strong>
          {draftLabel?.note && <span className="cell-sub">{draftLabel.note}</span>}
        </div>

        {grantable.length === 0
          ? <div className="notice warning"><Info size={14} /><span>你在此目录没有可转授的权限，不能修改授权。</span></div>
          : (Object.keys(GROUP_LABELS) as PermGroup[]).filter((group) => group !== 'manage').map((group) => {
            const perms = grantable.filter((perm) => PERM_LABELS[perm].group === group);
            if (!perms.length) return null;
            return <fieldset key={group} className="wb-grant-group">
              <legend>{GROUP_LABELS[group]}</legend>
              {perms.map((perm) => <label key={perm} className="wb-grant-perm">
                <Checkbox label={PERM_LABELS[perm].label} checked={draft.perms.includes(perm)} disabled={saving}
                  onChange={() => togglePerm(perm)} />
                <span className="field-hint">{PERM_LABELS[perm].hint}</span>
              </label>)}
            </fieldset>;
          })}

        <label className="wb-grant-inherit">
          <Checkbox label="继承上级授权" checked={draft.inherit} disabled={saving}
            onChange={() => setDraft({ ...draft, inherit: !draft.inherit })} />
          <span className="field-hint">{INHERIT_HINT}</span>
        </label>
      </div>}

      {!draft && <div className="wb-grant-add">
        {grantable.length === 0
          ? <div className="notice"><Info size={14} /><span>你在此目录没有可转授的权限，不能新增授权。</span></div>
          : candidateError
            ? <div className="notice danger"><AlertCircle size={14} /><span>{candidateError}</span><span className="muted">已有授权的身份不受影响。</span></div>
            : <>
              <Field as="group" label="新增授权主体" hint="只能选本项目有效成员；已单独有授权行的人不重复出现。">
                <div className="wb-grant-search">
                  <Search size={14} aria-hidden />
                  <Input value={query} placeholder="搜索姓名或账号，留空列出全部"
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void loadCandidates(query); } }} />
                  <Button size="sm" variant="secondary" loading={searching} onClick={() => void loadCandidates(query)}>查询</Button>
                </div>
              </Field>

              <div className="wb-grant-candidates">
                {searching && !pickable.length && <span className="muted">正在查询…</span>}
                {!searching && !pickable.length && <span className="muted">没有可选成员：本项目有效成员都已有单独授权，或关键字没有匹配。</span>}
                {pickable.map((candidate) => <button key={candidate.userId} type="button" className="wb-grant-candidate" onClick={() => startNew(candidate)}>
                  <span className="cell-main">{candidate.displayName?.trim() || candidate.username}</span>
                  <span className="cell-sub">{candidate.username} · #{candidate.userId}</span>
                </button>)}
              </div>

              {candidateTotal > pickable.length && <p className="muted" style={{ margin: 0 }}>
                共 {candidateTotal} 名有效成员，当前列出 {pickable.length} 名；输入关键字可缩小范围。
              </p>}
            </>}
      </div>}
    </div>
  </Modal>;
}
