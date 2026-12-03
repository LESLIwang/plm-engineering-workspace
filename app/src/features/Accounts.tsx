import { type FormEvent, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, KeyRound, Plus, ShieldCheck, UserCog, XCircle } from 'lucide-react';
import type { AccountPermission, AccountRole, AccountUser } from '../../shared/types';
import { api } from '../api';
import { useApi } from '../hooks';
import { Badge, Button, Field, Input, Modal, PageHeader, SearchInput, Select, useToast } from '../components/ui';
import { UndoBar } from '../components/UndoBar';
import { clearDraft as clearFormDraft, draftKey as makeDraftKey, readDraft as readFormDraft, writeDraft as writeFormDraft } from '../components/formDraft';
import { useAction } from './common';
import { useAuth } from '../auth';
import './admin/admin.css';

type RolePerm = { code: string; name: string; module: string };
type UserForm = { username: string; displayName: string; password: string; roleId: string; status: string };
const emptyUser = (roleId = ''): UserForm => ({ username: '', displayName: '', password: '', roleId, status: '启用' });

 
const KEY_TASKS: Array<{ code: string; codes?: string[]; label: string; hint: string }> = [
  { code: 'material.create', label: '新建物料', hint: '从 Home / 物料库 / 资料库建草稿' },
  { code: 'material.edit', label: '编辑物料', hint: '改名称、规格、单位等主数据' },
  { code: 'material.revision.draft', label: '本人正式物料升版', hint: '从本人维护的已发布版本创建修订' },
  { code: 'material.release.review', label: '被指派的发布审核', hint: '只处理本人当前节点的物料发布申请' },
  { code: 'material.revise', label: '物料升版', hint: '从已发布版本开新修订' },
  { code: 'material.release.request', label: '提交本人草稿', hint: '本人草稿发起、联合申请与退回重提' },
  { code: 'material.publish', label: '发布物料', hint: '首次发布/旧发布入口；升版另看“物料升版”' },
  { code: 'material.approve', label: '审批物料流程', hint: '审批发布与变更申请' },
  { code: 'workflow.start', label: '发起自定义流程', hint: '只读岗位不发起；被指派节点仍可办理' },
  { code: 'maturity.sqe', label: '成熟度 SQE 确认', hint: 'T1→T2、T2→T3 确认' },
  { code: 'erp.confirm', label: '核对并确认 ERP', hint: '组批、回填、组织表与首码' },
  // 实际入口是 material.edit：只对当前维护人的草稿开放；bom.edit 只用于旧 BOM 页。
  { code: 'bom.edit', codes: ['bom.edit', 'material.edit'], label: '编辑自己维护的草稿 BOM', hint: '仅本人当前草稿；他人或已发布只读' },
  { code: 'document.upload', label: '上传资料', hint: '研发/采购资料区上传' },
  { code: 'library.organize', label: '公共资料库完全编辑', hint: 'QA 整理职责，可调整资料目录并向项目成员授权' },
  { code: 'system.backup', label: '系统备份', hint: '生成完整备份与导出' },
  { code: 'account.manage', label: '账号与权限', hint: '建号、改角色、重置密码' },
  { code: 'category.manage', label: '分类与编码', hint: '分类树与编码规则维护' },
];

const MODULE_ORDER = ['物料', '流程', 'BOM', '工作区', '文档', '系统'];
const ACCOUNT_DRAFT_KEY = 'plm.admin.accountFormDraft.v1';
const ROLE_CREATE_DRAFT_KEY = 'plm.draft.roleCreate.v1';
const rolePermDraftKey = (roleId: number) => makeDraftKey('plm.draft.rolePerm.v1', roleId);

export default function AccountsPage() {
  const { user: me } = useAuth();
  const users = useApi<AccountUser[]>('/users');
  const roles = useApi<AccountRole[]>('/roles');
  const permissions = useApi<AccountPermission[]>('/permissions');
  const { pending, run } = useAction();
  const { toast } = useToast();

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState('');
  const [roleCreateOpen, setRoleCreateOpen] = useState(false);
  const [roleForm, setRoleForm] = useState({ code: '', name: '', description: '', homeAudience: 'staff' });
  const [roleError, setRoleError] = useState('');
  const [editing, setEditing] = useState<AccountUser | 'new' | null>(null);
  const [form, setForm] = useState<UserForm>(emptyUser());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [resetFor, setResetFor] = useState<AccountUser | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [draftRole, setDraftRole] = useState<{ id: number; codes: string[] } | null>(null);
  const [undo, setUndo] = useState<{ message: string; run: () => void } | null>(null);

  const roleList = roles.data ?? [];
  const allUsers = users.data ?? [];

  useEffect(() => {
    if (selectedId !== null && allUsers.some((item) => item.id === selectedId)) return;
    if (allUsers.length) setSelectedId(allUsers[0].id);
  }, [allUsers, selectedId]);

  const filteredUsers = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return allUsers.filter((item) => {
      if (roleFilter && String(item.roleId) !== roleFilter) return false;
      if (!needle) return true;
      return [item.username, item.displayName, item.roleName].join(' ').toLowerCase().includes(needle);
    });
  }, [allUsers, query, roleFilter]);

  const selected = allUsers.find((item) => item.id === selectedId) ?? null;
  const selectedRole = roleList.find((item) => item.id === selected?.roleId) ?? null;
  const roleMembers = selectedRole ? allUsers.filter((item) => item.roleId === selectedRole.id) : [];
  const granted = new Set(selectedRole?.permissions.map((item) => item.code) ?? []);
  const canDo = (task: { code: string; codes?: string[] }) => Boolean((selected?.isAdmin && task.code !== 'library.organize') || (task.codes ?? [task.code]).some((code) => granted.has(code)));
  const doneCount = KEY_TASKS.filter(canDo).length;

  const groupedRolePermissions = useMemo(() => {
    const groups = new Map<string, RolePerm[]>();
    for (const item of selectedRole?.permissions ?? []) {
      const list = groups.get(item.module) ?? [];
      list.push(item);
      groups.set(item.module, list);
    }
    return [...groups.entries()].sort((a, b) => {
      const ai = MODULE_ORDER.indexOf(a[0]);
      const bi = MODULE_ORDER.indexOf(b[0]);
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
    });
  }, [selectedRole]);

  /**
   * 表单草稿：点遮罩不再关闭（closeOnMask=false）；即使用户按 X/Esc 离开，
   * 下次打开同一账号也恢复未提交输入。保存成功或明确“取消”才清掉。
   */
  function draftKey(target: AccountUser | 'new') {
    return target === 'new' ? 'new' : String(target.id);
  }

  function readDraft(target: AccountUser | 'new'): Partial<UserForm> | null {
    try {
      const raw = localStorage.getItem(ACCOUNT_DRAFT_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { key?: string; form?: Partial<UserForm> };
      return parsed.key === draftKey(target) && parsed.form ? parsed.form : null;
    } catch { return null; }
  }

  function clearDraft() {
    try { localStorage.removeItem(ACCOUNT_DRAFT_KEY); } catch { /* 浏览器禁用存储时不影响表单 */ }
  }

  function openUser(target: AccountUser | 'new') {
    setErrors({});
    setEditing(target);
    const base = target === 'new'
      ? emptyUser('')
      : { username: target.username, displayName: target.displayName, password: '', roleId: String(target.roleId), status: target.status };
    setForm({ ...base, ...(readDraft(target) ?? {}), password: '' });
  }

  useEffect(() => {
    if (!editing) return;
    try {
      // 初始密码只保存在当前表单内存，关闭后需重新填写。
      const { username, displayName, roleId, status } = form;
      localStorage.setItem(ACCOUNT_DRAFT_KEY, JSON.stringify({
        key: draftKey(editing), form: { username, displayName, roleId, status },
      }));
    } catch { /* 浏览器禁用存储时不影响表单 */ }
  }, [editing, form]);

  async function saveRole() {
    const code = roleForm.code.trim().toLowerCase();
    const name = roleForm.name.trim();
    if (!/^[a-z][a-z0-9_-]{1,23}$/.test(code)) {
      setRoleError('代码需以字母开头、2–24 位，只能用小写字母、数字、下划线与连字符');
      return;
    }
    if (!name) { setRoleError('请填写角色名称'); return; }
    setRoleError('');
    const ok = await run(
      () => api.post('/roles', { code, name, description: roleForm.description.trim(), homeAudience: roleForm.homeAudience || 'staff' }),
      '角色已创建，接下来请配置权限',
      () => void roles.reload(),
    );
    if (ok) { clearFormDraft(ROLE_CREATE_DRAFT_KEY); setRoleCreateOpen(false); setRoleForm({ code: '', name: '', description: '', homeAudience: 'staff' }); }
  }

  function openRoleCreate() {
    setRoleError('');
    setRoleForm({ code:'', name:'', description:'', homeAudience:'staff', ...readFormDraft<Partial<typeof roleForm>>(ROLE_CREATE_DRAFT_KEY) });
    setRoleCreateOpen(true);
  }

  useEffect(() => {
    if (!roleCreateOpen) return;
    writeFormDraft(ROLE_CREATE_DRAFT_KEY, roleForm);
  }, [roleCreateOpen, roleForm]);

  async function saveUser(event: FormEvent) {
    event.preventDefault();
    const next: Record<string, string> = {};
    if (editing === 'new') {
      if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(form.username.trim())) next.username = '3-32 位，仅限字母、数字、下划线、点、横线';
      if (!form.password) next.password = '请设置初始密码';
    }
    if (!form.displayName.trim()) next.displayName = '请输入显示名';
    if (!form.roleId) next.roleId = '请选择角色';
    setErrors(next);
    if (Object.keys(next).length) return;

    const before = editing !== 'new' ? editing : null;
    const ok = await run(
      () => editing === 'new'
        ? api.post('/users', { username: form.username.trim(), displayName: form.displayName.trim(), password: form.password, roleId: Number(form.roleId) })
        : api.patch(`/users/${(editing as AccountUser).id}`, { displayName: form.displayName.trim(), roleId: Number(form.roleId), status: form.status }),
      editing === 'new' ? '账号已创建，首次登录需改密' : '账号已更新',
      () => void users.reload(),
    );
    if (ok) {
      if (before) {
        const nextRole = roleList.find((role) => role.id === Number(form.roleId));
        if (before.roleId !== Number(form.roleId) || before.status !== form.status || before.displayName !== form.displayName.trim()) {
          setUndo({
            message: `已更新 ${before.displayName}：${before.roleName} → ${nextRole?.name ?? before.roleName}`,
            run: () => {
              setUndo(null);
              void api.patch(`/users/${before.id}`, { displayName: before.displayName, roleId: before.roleId, status: before.status })
                .then(() => users.reload())
                .then(() => toast('已撤销账号修改'))
                .catch((error) => toast(`撤销失败：${(error as Error).message}`, 'error'));
            },
          });
        }
      }
      clearDraft(); setEditing(null);
    }
  }

  async function confirmReset() {
    if (!resetFor) return;
    const ok = await run(
      () => api.patch(`/users/${resetFor.id}`, { password: resetPassword }),
      '密码已重置，该账号下次登录需重新设置',
      () => void users.reload(),
    );
    if (ok) { setResetFor(null); setResetPassword(''); }
  }

  function togglePermission(code: string) {
    if (!draftRole) return;
    const codes = draftRole.codes.includes(code)
      ? draftRole.codes.filter((item) => item !== code)
      : [...draftRole.codes, code];
    setDraftRole({ ...draftRole, codes });
  }

  function openRolePermissions(role: AccountRole) {
    const saved = readFormDraft<{ codes: string[] }>(rolePermDraftKey(role.id));
    setDraftRole({ id: role.id, codes: saved?.codes ?? role.permissions.map((item) => item.code) });
  }

  useEffect(() => {
    if (!draftRole) return;
    writeFormDraft(rolePermDraftKey(draftRole.id), { codes: draftRole.codes });
  }, [draftRole]);

  async function saveRolePermissions() {
    if (!draftRole) return;
    const before = roleList.find((role) => role.id === draftRole.id);
    const ok = await run(
      () => api.put(`/roles/${draftRole.id}/permissions`, { permissionCodes: draftRole.codes }),
      '角色权限已保存',
      () => void roles.reload(),
    );
    if (ok) {
      clearFormDraft(rolePermDraftKey(draftRole.id));
      if (before) {
        const previous = before.permissions.map((item) => item.code);
        setUndo({
          message: `已更新「${before.name}」权限（${draftRole.codes.length} 项）`,
          run: () => {
            setUndo(null);
            void api.put(`/roles/${before.id}/permissions`, { permissionCodes: previous })
              .then(() => roles.reload())
              .then(() => toast('已撤销权限修改'))
              .catch((error) => toast(`撤销失败：${(error as Error).message}`, 'error'));
          },
        });
      }
      setDraftRole(null);
    }
  }

  const groupedAll = useMemo(() => (permissions.data ?? []).reduce<Record<string, AccountPermission[]>>((acc, item) => {
    (acc[item.module] ??= []).push(item);
    return acc;
  }, {}), [permissions.data]);

  const selectedIsMe = Boolean(selected && me && selected.id === me.id);

  return <div className="wb-home admin-shell">
    <aside className="wb-home-tree" aria-label="账号列表">
      <div className="wb-pane-head">
        <h2>账号</h2>
        <span className="wb-home-count">{filteredUsers.length} / {allUsers.length}</span>
        {me?.isAdmin && <Button size="sm" onClick={() => openUser('new')}>
          <Plus size={13} />新增账号
        </Button>}
      </div>
      <div className="wb-tree-search">
        <SearchInput value={query} onChange={setQuery} placeholder="搜索账号、姓名或角色" />
      </div>
      <div className="admin-filters">
        <Select value={roleFilter} onChange={(event) => setRoleFilter(event.target.value)} aria-label="按角色筛选">
          <option value="">全部角色</option>
          {roleList.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}
        </Select>
      </div>
      <div className="wb-pane-scroll admin-list">
        {filteredUsers.map((item) => <button
          key={item.id}
          type="button"
          className="admin-list-row"
          aria-selected={item.id === selectedId}
          data-account-id={item.id}
          onClick={() => setSelectedId(item.id)}
        >
          <span className="admin-avatar" aria-hidden>{item.displayName.slice(0, 1)}</span>
          <span className="admin-list-copy">
            <strong>{item.displayName}</strong>
            <span className="mono">{item.username}</span>
          </span>
          <span className="admin-list-role" title={item.roleName}>{item.roleName}</span>
        </button>)}
        {!filteredUsers.length && <p className="wb-home-detail-empty">没有匹配的账号。清空搜索或切换角色后再看。</p>}
      </div>
    </aside>

    <section className="wb-home-main" aria-label="账号详情">
      {users.error && <div className="admin-section"><p className="admin-note">账号读取失败：{users.error.message}。可点右上角刷新重试；权限判定仍以服务端为准。</p></div>}
      {selected ? <>
        <PageHeader
          eyebrow="系统管理 · 账号"
          title={selected.displayName}
          description={`${selected.username} · ${selected.roleName}。账号是登录身份，岗位能力由角色权限决定。`}
          actions={<>
            <Button variant="secondary" onClick={() => openUser(selected)}><UserCog size={15} />编辑账号</Button>
            <Button variant="secondary" onClick={() => { setResetFor(selected); setResetPassword(''); }}><KeyRound size={15} />重置密码</Button>
          </>}
        />
        <nav className="wb-home-crumbs" aria-label="当前位置">
          <button type="button" onClick={() => { setQuery(''); setRoleFilter(''); setSelectedId(allUsers[0]?.id ?? null); }}>账号管理</button>
          <span aria-hidden> / </span>
          <button type="button" onClick={() => { setQuery(''); setRoleFilter(''); setSelectedId(allUsers[0]?.id ?? null); }}>账号</button>
          <span aria-hidden> / </span>
          <span aria-current="page">{selected.displayName}</span>
        </nav>

        <div className="admin-kpi-grid">
          <div className="admin-kpi"><span>角色</span><b>{selected.roleName}</b><em className="mono">{selected.roleCode}</em></div>
          <div className="admin-kpi"><span>状态</span><b>{selected.status}</b><em>{selected.mustChangePassword ? '下次登录需改密' : '密码已由本人设置'}</em></div>
          <div className="admin-kpi"><span>最近登录</span><b>{selected.lastLoginAt ? new Date(selected.lastLoginAt).toLocaleString('zh-CN') : '从未登录'}</b><em>单一会话：新登录替换旧会话</em></div>
          <div className="admin-kpi"><span>可办事项</span><b>{doneCount} / {KEY_TASKS.length}</b><em>{selected.isAdmin ? '系统管理员固定全通' : '按实际入口与角色权限判定'}</em></div>
        </div>

        <section className="admin-section">
          <div className="admin-section-head">
            <div>
              <h2>可办事项核对</h2>
              <p>先把账号的角色与真实业务动作对上，再去改权限。这里只读；判定仍由服务端逐次校验。</p>
            </div>
            <Badge tone={doneCount === KEY_TASKS.length ? 'green' : 'gray'}>{doneCount} / {KEY_TASKS.length} 可办</Badge>
          </div>
          <div className="admin-task-grid">
            {KEY_TASKS.map((task) => {
              const ok = canDo(task);
              return <div className={`admin-task ${ok ? 'is-on' : 'is-off'}`} key={task.code} data-task={task.code} data-allowed={ok ? '1' : '0'}>
                {ok ? <CheckCircle2 size={15} /> : <XCircle size={15} />}
                <div><strong>{task.label}</strong><span>{task.hint}</span></div>
                <em>{ok ? '可办' : '不可办'}</em>
              </div>;
            })}
          </div>
          <p className="admin-note">
            {selected.isAdmin
              ? '该账号是系统管理员：账号、分类、备份等系统动作全通；但发布审批、ERP 核对仍要遵守业务岗位与状态机，不因管理员身份自动代签。'
              : '该账号不是系统管理员：上表按角色权限展示。若“可办”与现场不符，先核对角色权限，不要直接改账号。'}
          </p>
        </section>

        <section className="admin-section">
          <div className="admin-section-head">
            <div><h2>账号信息</h2><p>只读摘要；显示名、角色、状态用右上角「编辑账号」修改。</p></div>
            {selectedIsMe && <Badge tone="blue">当前登录</Badge>}
          </div>
          <dl className="wb-detail-list admin-detail-list">
            <dt>登录名</dt><dd className="mono">{selected.username}</dd>
            <dt>显示名</dt><dd>{selected.displayName}</dd>
            <dt>角色</dt><dd>{selected.roleName} <span className="mono admin-muted-code">{selected.roleCode}</span></dd>
            <dt>状态</dt><dd>{selected.status}</dd>
            <dt>创建时间</dt><dd>{new Date(selected.createdAt).toLocaleString('zh-CN')}</dd>
            <dt>最近登录</dt><dd>{selected.lastLoginAt ? new Date(selected.lastLoginAt).toLocaleString('zh-CN') : '从未登录'}</dd>
          </dl>
        </section>
      </> : <div className="wb-home-detail-empty">正在读取账号；若列表为空，请先新增第一个账号。</div>}
    </section>

    <aside className="wb-home-detail" aria-label="角色详情">
      <div className="wb-pane-head">
        <h2>角色详情</h2>
        <span className="wb-home-count">{selectedRole ? `${selectedRole.permissionCount} 项权限` : '—'}</span>
      </div>
      <div className="wb-home-detail-body">
        {roles.error && <p className="admin-note">角色读取失败：{roles.error.message}。可刷新页面重试；不要凭旧数据改账号。</p>}
        {selectedRole ? <>
          <div className="admin-role-head">
            <div><h3>{selectedRole.name}</h3><code>{selectedRole.code}</code></div>
            <Badge tone={selectedRole.code === 'admin' ? 'blue' : 'gray'}>{roleMembers.length} 个账号</Badge>
          </div>
          <p className="admin-role-desc">{selectedRole.description || '未填写角色说明。'}</p>
          <div className="admin-role-stats">
            <div><b>{selectedRole.permissionCount}</b><span>权限项</span></div>
            <div><b>{groupedRolePermissions.length}</b><span>模块</span></div>
            <div><b>{roleMembers.length}</b><span>账号</span></div>
          </div>
          <div className="admin-perm-groups">
            {groupedRolePermissions.map(([module, items]) => <div className="admin-perm-group" key={module}>
              <div className="admin-perm-head"><strong>{module}</strong><span>{items.length}</span></div>
              <div className="admin-perm-list">
                {items.map((item) => <span className="admin-perm-chip" key={item.code} title={item.code}>{item.name}</span>)}
              </div>
            </div>)}
          </div>
          <div className="admin-detail-actions">
            {selectedRole.code !== 'admin'
              ? <Button size="sm" variant="secondary" onClick={() => openRolePermissions(selectedRole)} disabled={!me?.isAdmin}>
                <ShieldCheck size={13} />调整权限
              </Button>
              : <p className="admin-note">管理员固定拥有全部权限，不支持修改。</p>}
            <Button size="sm" variant="ghost" onClick={openRoleCreate}>
              <Plus size={13} />新建角色
            </Button>
          </div>
          <p className="admin-note">改角色会影响该账号下一次请求的权限判定；已打开的旧页签在换岗或刷新后按新权限重挂。</p>
        </> : <div className="wb-home-detail-empty">选择一个账号后，这里显示它的角色、成员数与全部权限。</div>}
      </div>
    </aside>

    <Modal
      open={roleCreateOpen}
      closeOnMask={false}
      onClose={() => setRoleCreateOpen(false)}
      title="新建角色"
      description="角色决定权限。先建角色，再用「调整权限」逐项勾选。"
      footer={<>
        <Button variant="secondary" onClick={() => { clearFormDraft(ROLE_CREATE_DRAFT_KEY); setRoleCreateOpen(false); }}>取消</Button>
        <Button loading={pending} onClick={() => void saveRole()}>创建角色</Button>
      </>}
    >
      <Field label="账号类型" required>
        <Select value={roleForm.homeAudience} onChange={event=>setRoleForm({...roleForm,homeAudience:event.target.value})}>
          <option value="staff">正式员工</option><option value="restricted">外部只读</option>
        </Select>
      </Field>
      <Field label="角色代码" required error={roleError || undefined} hint="英文小写，如 material_engineer；建好后不改">
        <Input value={roleForm.code} onChange={(event) => setRoleForm({ ...roleForm, code: event.target.value })} placeholder="material_engineer" />
      </Field>
      <Field label="角色名称" required hint="显示给人看的中文名，如「物料工程师」">
        <Input value={roleForm.name} onChange={(event) => setRoleForm({ ...roleForm, name: event.target.value })} placeholder="物料工程师" />
      </Field>
      <Field label="说明">
        <Input value={roleForm.description} onChange={(event) => setRoleForm({ ...roleForm, description: event.target.value })} placeholder="如：可建料、提申请，不能审批" />
      </Field>
    </Modal>

    <Modal
      open={editing !== null}
      closeOnMask={false}
      onClose={() => setEditing(null)}
      title={editing === 'new' ? '新增账号' : '编辑账号'}
      description={editing === 'new' ? '新账号首次登录时会被要求修改密码。' : '只能改显示名、角色与状态；密码请用「重置密码」。'}
      footer={<>
        <Button variant="secondary" onClick={() => { clearDraft(); setEditing(null); }}>取消</Button>
        <Button loading={pending} onClick={() => document.getElementById('account-form-submit')?.click()}>{editing === 'new' ? '创建账号' : '保存'}</Button>
      </>}
    >
      <form id="account-form" onSubmit={saveUser} className="form-grid">
        <Field label="登录名" required error={errors.username}>
          <Input value={form.username} disabled={editing !== 'new'} onChange={(event) => setForm({ ...form, username: event.target.value })} placeholder="如 npi.liu" />
        </Field>
        <Field label="显示名" required error={errors.displayName}>
          <Input value={form.displayName} onChange={(event) => setForm({ ...form, displayName: event.target.value })} placeholder="记入审批与留痕的姓名" />
        </Field>
        {editing === 'new' && (
          <Field label="初始密码" required error={errors.password} hint="至少 8 位，含字母和数字">
            <Input type="password" value={form.password} onChange={(event) => setForm({ ...form, password: event.target.value })} />
          </Field>
        )}
        <Field label="角色" required error={errors.roleId}>
          <Select value={form.roleId} onChange={(event) => setForm({ ...form, roleId: event.target.value })}>
            <option value="">请选择角色</option>
            {roleList.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}
          </Select>
        </Field>
        {editing !== 'new' && (
          <Field label="状态">
            <Select value={form.status} onChange={(event) => setForm({ ...form, status: event.target.value })}>
              <option>启用</option><option>停用</option>
            </Select>
          </Field>
        )}
        <button id="account-form-submit" type="submit" hidden />
      </form>
    </Modal>

    <Modal
      open={resetFor !== null}
      closeOnMask={false}
      onClose={() => setResetFor(null)}
      title="重置密码"
      description={`为 ${resetFor?.displayName ?? ''}（${resetFor?.username ?? ''}）设置新的初始密码，该账号下次登录时需再次修改。`}
      footer={<>
        <Button variant="secondary" onClick={() => setResetFor(null)}>取消</Button>
        <Button loading={pending} onClick={() => void confirmReset()}>确认重置</Button>
      </>}
    >
      <Field label="新密码" required hint="至少 8 位，含字母和数字">
        <Input type="password" value={resetPassword} onChange={(event) => setResetPassword(event.target.value)} />
      </Field>
    </Modal>

    <Modal
      open={draftRole !== null}
      closeOnMask={false}
      onClose={() => setDraftRole(null)}
      title="调整角色权限"
      description="权限按“模块 · 动作”划分。只读类权限以 .view 结尾；写操作需对应动作权限。"
      wide
      footer={<>
        <Button variant="secondary" onClick={() => { if (draftRole) clearFormDraft(rolePermDraftKey(draftRole.id)); setDraftRole(null); }}>取消</Button>
        <Button loading={pending} onClick={() => void saveRolePermissions()}>保存（已选 {draftRole?.codes.length ?? 0} 项）</Button>
      </>}
    >
      <div className="permission-groups">
        {Object.entries(groupedAll).map(([module, items]) => (
          <div className="permission-group" key={module}>
            <h3>{module}</h3>
            <div className="permission-items">
              {items.map((item) => <label className="permission-item" key={item.code}>
                <input
                  type="checkbox"
                  checked={Boolean(draftRole?.codes.includes(item.code))}
                  onChange={() => togglePermission(item.code)}
                />
                <span>{item.name}<span className="permission-code">{item.code}</span></span>
              </label>)}
            </div>
          </div>
        ))}
      </div>
    </Modal>

    <UndoBar
      open={Boolean(undo)}
      message={undo?.message ?? ''}
      onUndo={() => undo?.run()}
      onClose={() => setUndo(null)}
    />
  </div>;
}
