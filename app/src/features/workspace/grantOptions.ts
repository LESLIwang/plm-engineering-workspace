/**
 * 目录授权的展示规则（纯函数，供弹窗与测试共用）。
 *
 * 三条纪律写在类型里：
 * 1. `folder.grant`（管理目录授权）**不可转授**，所以它永远不出现在"可勾选"清单里；
 *    已存在的含 `folder.grant` 的行只读，只能走专门的交接流程。
 * 2. 可授范围 = 操作者在本目录**实际持有**的权限 ∩ 可转授权限。界面不允许勾出自己没有的权限，
 *    服务端也会用 `subset` 再挡一次（`service.ts:135`）。
 * 3. 权限名一律中文，且**不暗示能改已发布对象**——`content.edit` 只对草稿有效。
 */

import { OBJECT_SCOPE_PERMISSIONS, type AclObjectType } from '../../../shared/acl-object-scope';

export type FolderPerm =
  | 'folder.view'
  | 'folder.create'
  | 'folder.edit'
  | 'folder.delete'
  | 'object.read'
  | 'content.edit'
  | 'object.lifecycle'
  | 'folder.grant';

export type PermGroup = 'directory' | 'object' | 'manage';

export const PERM_LABELS: Record<FolderPerm, { label: string; hint: string; group: PermGroup }> = {
  'folder.view': { label: '查看目录', hint: '能看到这个目录以及里面自己有权看的条目', group: 'directory' },
  'folder.create': { label: '新增内容', hint: '可建子目录、把已有对象加为引用、上传文件', group: 'directory' },
  'folder.edit': { label: '修改目录', hint: '可重命名、移动这个目录', group: 'directory' },
  'folder.delete': { label: '删除与移除', hint: '可删除空目录、把内容从本目录移除', group: 'directory' },
  'object.read': { label: '读取对象', hint: '能看到条目对应的对象内容与文件', group: 'object' },
  'content.edit': { label: '编辑对象内容', hint: '仅对草稿有效；已发布对象要先升版才能改', group: 'object' },
  // 与「编辑对象内容」是两件事，不可互相替代：不含这一项就只能改草稿、不能发布/作废/升版
  'object.lifecycle': {
    label: '执行生命周期操作',
    hint: '可提交、发布、升版、停用、恢复、报废；不含修改对象内容',
    group: 'object',
  },
  'folder.grant': { label: '管理目录授权', hint: '不可转授，需要专门交接', group: 'manage' },
};

export const GROUP_LABELS: Record<PermGroup, string> = {
  directory: '目录权限',
  object: '对象权限',
  manage: '管理权限',
};

/** 可勾选授予的权限：全部减去不可转授的 `folder.grant`。 */
export const GRANTABLE: FolderPerm[] = (Object.keys(PERM_LABELS) as FolderPerm[]).filter((perm) => perm !== 'folder.grant');

 
export const INHERIT_HINT = '开启时，该成员在本目录还会合并上级目录给同一人的授权；关闭后只按本目录这一行判定，但本目录下的子目录仍然有效。';

export type GrantRow = {
  subject_user_id: number;
  project_id: number;
  perms: string[];
  inherit: number;
  granted_by: string;
  granted_at: string;
  /** 服务端在同一 `folder.grant` 范围内给出的最小身份（只有账号与显示名） */
  subject_username: string | null;
  subject_display_name: string | null;
  subject_state: SubjectState;
};

/**
 * 授权主体身份（候选选人用的最少字段）。
 * 只来自目录范围内的只读查询：id / 账号 / 显示名，不含联系方式，也不代表全局账号目录。
 */
export type SubjectInfo = { userId: number; username: string; displayName: string | null };

/**
 * 身份状态：一律由**服务端确证**，界面不推测。
 *
 * - `active` 在职且启用；`disabled` 账号已停用；`left` 已不在本项目成员名单；
 * - `unknown` 服务端查不到账号行（无法确证），界面只能说"身份暂未加载"。
 *
 * 这里刻意不做"在候选名单里找不到就算停用"的推断：候选查询是分页的、还带关键字，
 * 找不到只说明没搜到，不说明这个人不存在或已停用。
 */
export type SubjectState = 'active' | 'left' | 'disabled' | 'unknown';

/** 身份视图：来自授权行（服务端）或刚选中的候选成员 */
export type SubjectView = {
  userId: number;
  username: string | null;
  displayName: string | null;
  state: SubjectState;
};

export type SubjectLabel = { text: string; note: string | null; known: boolean; state: SubjectState };

/** 授权行 → 身份视图：列表/草稿/撤销确认都从这里取，与候选搜索结果完全无关 */
export function subjectFromRow(row: Pick<GrantRow, 'subject_user_id' | 'subject_username' | 'subject_display_name' | 'subject_state'>): SubjectView {
  return {
    userId: row.subject_user_id,
    username: row.subject_username,
    displayName: row.subject_display_name,
    state: row.subject_state,
  };
}

/** 候选成员 → 身份视图：只在"新增授权"这一次快照里使用 */
export function subjectFromCandidate(candidate: SubjectInfo): SubjectView {
  return { userId: candidate.userId, username: candidate.username, displayName: candidate.displayName, state: 'active' };
}

/** 只有服务端确证过的状态才给说明；未知一律不给"已停用"这类结论 */
export function subjectStateNote(state: SubjectState): string | null {
  if (state === 'disabled') return '账号已停用（服务端确认）';
  if (state === 'left') return '已不在本项目成员名单（服务端确认）';
  return null;
}

/**
 * 主体显示：姓名（账号）· #id —— 一行给全，姓名在前便于识别，编号在后仅作辅助。
 * 身份取不到时显示"身份暂未加载"，由调用方提示不要凭编号盲撤。
 */
export function subjectLabel(subject: SubjectView): SubjectLabel {
  const name = (subject.displayName ?? '').trim();
  const account = (subject.username ?? '').trim();
  if (subject.state === 'unknown' || (!name && !account)) {
    return { text: `#${subject.userId} · 身份暂未加载`, note: null, known: false, state: 'unknown' };
  }
  const text = name && account
    ? `${name}（${account}）· #${subject.userId}`
    : `${name || account} · #${subject.userId}`;
  return { text, note: subjectStateNote(subject.state), known: true, state: subject.state };
}

/** 已有授权行是否可编辑/撤销：含 folder.grant 的只能只读展示。 */
export function isRowEditable(row: Pick<GrantRow, 'perms'>): boolean {
  return !row.perms.includes('folder.grant');
}

/** 操作者在此目录可勾选的权限（顺序按固定清单，便于界面稳定）。 */
export function grantableFor(actorCapabilities: readonly string[]): FolderPerm[] {
  const held = new Set(actorCapabilities);
  return GRANTABLE.filter((perm) => held.has(perm));
}

/** 勾选结果按固定顺序输出，避免同一组权限因点击顺序产生不同请求体。 */
export function normalizeSelection(selected: readonly string[]): FolderPerm[] {
  const set = new Set(selected);
  return GRANTABLE.filter((perm) => set.has(perm));
}

/** 行的权限摘要（中文、按组顺序）。 */
export function summarizePerms(perms: readonly string[]): string {
  const ordered = (Object.keys(PERM_LABELS) as FolderPerm[]).filter((perm) => perms.includes(perm));
  return ordered.map((perm) => PERM_LABELS[perm].label).join('、') || '无';
}

/** 新增授权时的候选：排除已经单独有一行授权的人，避免重复行。 */
export function availableSubjects(people: readonly SubjectInfo[], rows: readonly Pick<GrantRow, 'subject_user_id'>[]): SubjectInfo[] {
  const taken = new Set(rows.map((row) => row.subject_user_id));
  return people.filter((person) => !taken.has(person.userId));
}

 
export function objectGrantableFor(type: AclObjectType, actorCapabilities: readonly string[]): FolderPerm[] {
  const held = new Set(actorCapabilities);
  const scope = new Set<string>(OBJECT_SCOPE_PERMISSIONS[type]);
  return (Object.keys(PERM_LABELS) as FolderPerm[]).filter((perm) => scope.has(perm) && held.has(perm));
}

/** 某类型对象授权的可选项（不受操作者持有影响，用于展示"能授什么范围"） */
export function objectScopeOptions(type: AclObjectType): FolderPerm[] {
  const scope = new Set<string>(OBJECT_SCOPE_PERMISSIONS[type]);
  return (Object.keys(PERM_LABELS) as FolderPerm[]).filter((perm) => scope.has(perm));
}
