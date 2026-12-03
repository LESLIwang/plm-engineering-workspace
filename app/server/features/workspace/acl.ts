import { fileRoleCode } from '../documents/file-policy';
import { isReadOnlyFileRole } from '../../../shared/file-role-policy';
import { canBrowsePublicLibrary, isLibraryOrganizer } from './library-policy';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import {
  OBJECT_SCOPE_MAX,
  OBJECT_SCOPE_PERMISSIONS,
  objectScopePermissions,
  isObjectScopePermission,
  outOfScopePermissions,
  describeObjectScope,
  type AclObjectType,
} from '../../../shared/acl-object-scope';

 

export const ACL_PERMISSIONS = [
  'folder.view',
  'folder.create',
  'folder.edit',
  'folder.delete',
  'folder.grant',
  'object.read',
  'content.edit',
   
  'object.lifecycle',
] as const;

export type AclPermission = (typeof ACL_PERMISSIONS)[number];

const PERMISSION_SET = new Set<string>(ACL_PERMISSIONS);

/**
 * 对象类型。定义在 `shared/acl-object-scope.ts`，此处只做别名——
 * 对象作用域权限集合与本类型必须永远同源（前端也要用同一份）。
 */
export type ObjectType = AclObjectType;

/**
 * 对象授权可用的权限码：**按对象类型**取，不使用 `ACL_PERMISSIONS` 全量。
 * `folder.*` 是目录权限，授到单个对象上没有意义，必须拒绝。
 */
export {
  OBJECT_SCOPE_MAX,
  OBJECT_SCOPE_PERMISSIONS,
  objectScopePermissions,
  isObjectScopePermission,
  outOfScopePermissions,
  describeObjectScope,
};

/**
 * 可编辑状态白名单。未列出的状态（含未来新增）一律不可编辑。
 * 注意 document 用的是中文状态值（`documents.status` 是中文枚举），物料/BOM 是英文。
 */
export const EDITABLE_STATUS: Record<ObjectType, readonly string[]> = {
  document: ['草稿'],
  material: ['draft'],
  bom: ['draft'],
};

/** 目录层级遍历的硬上限：超过即拒绝，不做静默截断 */
const MAX_FOLDER_DEPTH = 64;

/**
 * 目录链异常码。两种都是**拒绝**，不是"截断后继续"：
 * 静默截断会让判定结果依赖遍历顺序，且在成环时返回"途中已累计的权限"——
 * 那等于让脏数据变成一个越权入口。宁可拒绝并给出可诊断原因。
 */
export const FOLDER_CHAIN_CYCLE = 'FOLDER_CHAIN_CYCLE';
export const FOLDER_CHAIN_TOO_DEEP = 'FOLDER_CHAIN_TOO_DEEP';

export type GrantSubject = { userId: number };

export type AclObject = {
  objectType: ObjectType;
  objectId: number;
  /** 业务状态，取自各自主表；未知时传 null，判定结果必为不可编辑 */
  status?: string | null;
};

/**
 * 规范化权限码集合。
 *
 * 输入可以是数组、也可以是库里存的 JSON 字符串。输出恒为**去重 + 升序**的数组，
 * 保证同一个权限集合无论以何种顺序写入，比较与落库结果都一致。
 *
 * **未知码直接拒绝，不静默过滤**：静默丢弃会让"以为授了、其实没授"和
 * "以为没授、其实授了"两种事故都发生，而且都查不出来。
 */
export function normalizePerms(input: unknown): string[] {
  let raw: unknown[];

  if (input === null || input === undefined) {
    raw = [];
  } else if (typeof input === 'string') {
    const text = input.trim();
    if (text === '') raw = [];
    else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw AppError.badRequest('权限串不是合法 JSON 数组');
      }
      if (!Array.isArray(parsed)) throw AppError.badRequest('权限必须是 JSON 数组');
      raw = parsed;
    }
  } else if (Array.isArray(input)) {
    raw = input;
  } else {
    throw AppError.badRequest('权限必须是数组或 JSON 数组字符串');
  }

  const unknownCodes: string[] = [];
  const result = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') throw AppError.badRequest('权限数组元素必须是字符串');
    const code = item.trim();
    if (!PERMISSION_SET.has(code)) {
      unknownCodes.push(code);
      continue;
    }
    result.add(code);
  }

  if (unknownCodes.length) {
    throw AppError.badRequest(`未知权限码：${unknownCodes.join('、')}；可用权限为 ${ACL_PERMISSIONS.join('、')}`);
  }

  return [...result].sort();
}

/** 读库里的权限列。损坏的存值按错误处理，不当作空权限蒙混过去 */
export function parsePerms(text: string | null | undefined): string[] {
  if (text === null || text === undefined || text === '') return [];
  return normalizePerms(text);
}

export function serializePerms(input: unknown): string {
  return JSON.stringify(normalizePerms(input));
}

export function hasPerm(perms: Iterable<string>, code: AclPermission): boolean {
  for (const perm of perms) if (perm === code) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 项目成员
// ---------------------------------------------------------------------------

export function isProjectMember(db: Db, userId: number, projectId: number): boolean {
  const row = db
    .prepare('SELECT 1 FROM ws_project_member WHERE user_id = $1 AND project_id = $2')
    .get(userId, projectId);
  return Boolean(row);
}

/** 某人所属的全部项目 ID。多项目是常态，不做"一人一项目"假设 */
export function listProjectIdsOfUser(db: Db, userId: number): number[] {
  const rows = db
    .prepare('SELECT project_id FROM ws_project_member WHERE user_id = $1 ORDER BY project_id')
    .all(userId) as Array<{ project_id: number }>;
  return rows.map((r) => Number(r.project_id));
}

// ---------------------------------------------------------------------------
// 目录授权链
// ---------------------------------------------------------------------------

/**
 * 目录自下而上的祖先链（含自身）。
 *
 * 两种异常**直接抛错、不返回半条链**：
 * - 成环：父指针形成闭环（脏数据或绕过接口写入）
 * - 超深：超过 `MAX_FOLDER_DEPTH`
 *
 * 为什么不能 `break`：一旦 break，调用方拿到的是一条不完整的链，
 * 于是"祖先上有一条授权"会被算成"没有授权"（少给权限），
 * 或反之在成环时把绕圈过程中读到的授权都算进去（多给权限）。
 * 两种都不能接受——权限判定宁可失败，也不能给出一个说不清依据的结果。
 */
function folderChain(db: Db, folderId: number): number[] {
  const chain: number[] = [];
  const seen = new Set<number>();
  let current: number | null = folderId;
  const getParent = db.prepare('SELECT parentId FROM document_folders WHERE id = $1');

  while (current !== null) {
    if (seen.has(current)) {
      throw AppError.conflict(`目录层级数据异常：父链成环（节点 ${current}），已拒绝本次判定`);
    }
    if (chain.length >= MAX_FOLDER_DEPTH) {
      throw AppError.conflict(`目录层级数据异常：父链超过 ${MAX_FOLDER_DEPTH} 层，已拒绝本次判定`);
    }
    seen.add(current);
    chain.push(current);

    const row = getParent.get(current) as { parentId: number | null } | undefined;
    if (!row) break;
    current = row.parentId === null ? null : Number(row.parentId);
  }

  return chain;
}

/**
 * 该目录是否属于此人的 Home 私有空间（`scope='home'` 且 `ownerUserId=本人`）。
 *
 * Home 必须独立按所有者身份判定：它的授权来源是"这是我自己的空间"，
 * 不是项目成员资格。若硬套项目规则，用户自己的个人资料会因为没有项目成员身份而被锁死。
 */
export function isFolderOwner(db: Db, userId: number, folderId: number): boolean {
  const chain = folderChain(db, folderId);
  const getScope = db.prepare('SELECT scope, ownerUserId FROM document_folders WHERE id = $1');
  for (const id of chain) {
    const row = getScope.get(id) as { scope: string | null; ownerUserId: number | null } | undefined;
    if (row && row.scope === 'home' && row.ownerUserId !== null && Number(row.ownerUserId) === userId) return true;
  }
  return false;
}

/**
 * 仅取"授权行"合并出来的权限，**不含 Home 所有者例外，也不含成员资格过滤**。
 * 只用于诊断与测试断言；业务判定请用 `folderPerms`。
 */
export function folderGrantPerms(db: Db, subject: GrantSubject, folderId: number): Set<string> {
  const perms = new Set<string>();
  const chain = folderChain(db, folderId);
  const getGrant = db.prepare(
    'SELECT perms, inherit FROM ws_folder_grant WHERE subject_user_id = $1 AND folder_id = $2 AND revoked_at IS NULL',
  );

  for (const id of chain) {
    const grant = getGrant.get(subject.userId, id) as { perms: string; inherit: number } | undefined;
    if (!grant) continue;
    for (const perm of parsePerms(grant.perms)) perms.add(perm);
    if (Number(grant.inherit) === 0) break;
  }

  return perms;
}

/**
 * 目录的**权威所属项目**：自下而上找第一个非空 `document_folders.project_id`。
 *
 * 绑定是"子树继承"语义：给某层绑定项目后，它下面的未绑定子目录都算该项目的。
 * 返回 `null` 表示整条链都没绑定——此时退回 P1 语义（按授权行自带的 project_id 核成员），
 * 这是历史目录的兼容路径，也是不把现有数据锁死的前提。
 */
export function effectiveFolderProject(db: Db, folderId: number): number | null {
  const chain = folderChain(db, folderId);
  const getProject = db.prepare('SELECT project_id FROM document_folders WHERE id = $1');
  for (const id of chain) {
    const row = getProject.get(id) as { project_id: number | null } | undefined;
    if (row && row.project_id !== null) return Number(row.project_id);
  }
  return null;
}

/**
 * 某人在某目录上的**有效权限**（唯一来源，所有目录级入口都走这里）。
 *
 * 四条规则：
 * 1. Home 所有者 → 全集（`ACL_PERMISSIONS`）。个人空间不参与项目规则。
 * 2. **授权行必须与目录所属项目一致**（P2 新增）：目录已绑定项目时，
 *    `grant.project_id` 不等于该项目的授权**不生效**；目录未绑定时退回 P1 语义。
 *    这道闸挡住的是"拿 A 项目的成员资格去用 B 项目目录上的授权行"。
 * 3. 项目目录 → 授权行 ∩ **有效项目成员资格**。成员被移除后残留授权行自动失效。
 * 4. `inherit = 1` 继续向上合并；`inherit = 0` 截止。
 */
export function folderPerms(db: Db, subject: GrantSubject, folderId: number): Set<string> {
  if (isFolderOwner(db, subject.userId, folderId)) {
    return new Set<string>(isReadOnlyFileRole(fileRoleCode(db, subject.userId)) ? ['folder.view','object.read'] : ACL_PERMISSIONS);
  }

  const scope = (db.prepare('SELECT scope FROM document_folders WHERE id=?').get(folderId) as {scope:string}|undefined)?.scope;
  if (scope === 'library') {
    if (!canBrowsePublicLibrary(db,subject.userId)) return new Set();
    if (isLibraryOrganizer(db,subject.userId)) return new Set(['folder.view','folder.create','folder.edit','folder.delete','folder.grant','object.read','content.edit']);
  }
  return folderGrantPermsForProject(db,subject,folderId);
}

export function folderGrantPermsForProject(db: Db, subject: GrantSubject, folderId: number): Set<string> {
  const perms = new Set<string>();
  const chain = folderChain(db, folderId);
  const boundProject = effectiveFolderProject(db, folderId);
  const getGrant = db.prepare(
    'SELECT perms, inherit, project_id FROM ws_folder_grant WHERE subject_user_id = $1 AND folder_id = $2 AND revoked_at IS NULL',
  );

  for (const id of chain) {
    const grant = getGrant.get(subject.userId, id) as
      | { perms: string; inherit: number; project_id: number }
      | undefined;
    if (!grant) continue;

    // 一致性闸门：目录已绑定项目时，别的项目的授权行一律不算
    if (boundProject !== null && Number(grant.project_id) !== boundProject) continue;

    // 成员资格闸门：失效的成员授权不计入，且不因它触发 inherit=0 截止（等于这行不存在）
    if (!isProjectMember(db, subject.userId, Number(grant.project_id))) continue;

    for (const perm of parsePerms(grant.perms)) perms.add(perm);

    if (Number(grant.inherit) === 0) break;
  }

  return perms;
}

/** 显式授予到对象本身的权限（不含目录继承） */
export function objectGrantPerms(db: Db, subject: GrantSubject, obj: AclObject): Set<string> {
  const row = db
    .prepare(
      'SELECT perms FROM ws_object_grant WHERE subject_user_id = $1 AND object_type = $2 AND object_id = $3 AND revoked_at IS NULL',
    )
    .get(subject.userId, obj.objectType, obj.objectId) as { perms: string } | undefined;

  return new Set(row ? parsePerms(row.perms) : []);
}

/**
 * 对象的稳定管理归属。
 * 没有这一行 = 未归属（外部对象），只认对象级显式授权。
 */
export function objectOwner(
  db: Db,
  obj: AclObject,
): { projectId: number | null; managedFolderId: number | null } | null {
  const row = db
    .prepare('SELECT project_id, managed_folder_id FROM ws_object_owner WHERE object_type = $1 AND object_id = $2')
    .get(obj.objectType, obj.objectId) as { project_id: number | null; managed_folder_id: number | null } | undefined;

  if (!row) return null;
  return {
    projectId: row.project_id === null ? null : Number(row.project_id),
    managedFolderId: row.managed_folder_id === null ? null : Number(row.managed_folder_id),
  };
}

/**
 * 管理归属带来的权限（目录继承路径）。
 *
 * 只看 `managed_folder_id` 的那条链，**不看对象被引用到哪些目录**。
 * 这就是"多放一处引用不会改变授权"的结构性保证。
 */
function ownerFolderPerms(db: Db, subject: GrantSubject, obj: AclObject): Set<string> {
  const owner = objectOwner(db, obj);
  if (!owner) return new Set();
  if (owner.managedFolderId === null) return new Set();
  if (owner.projectId === null) {
    /**
     * Home 归属（B3C2）：新模型的默认归属是创建者 Home，没有项目。
     * 这里不能再要求"项目成员资格"，否则连本人也读不到自己刚建的对象。
     * 但**只对真正的 Home 目录成立**：归属行 projectId 为空、目录却是项目目录时
     * （未归属/外部对象），项目内的目录授权不得因此生效。
     */
    const folder = db
      .prepare('SELECT scope, ownerUserId FROM document_folders WHERE id = $1')
      .get(owner.managedFolderId) as { scope: string; ownerUserId: number | null } | undefined;
    if (!folder || folder.scope !== 'home' || folder.ownerUserId !== subject.userId) return new Set();
    return folderPerms(db, subject, owner.managedFolderId);
  }
  // Library organization delegates content operations on ordinary documents only.
  if (obj.objectType === 'document' && isLibraryOrganizer(db,subject.userId)) return folderPerms(db,subject,owner.managedFolderId);
  if (!isProjectMember(db, subject.userId, owner.projectId)) return new Set();
  if (obj.objectType !== 'document' && isLibraryOrganizer(db,subject.userId)) {
    return folderGrantPermsForProject(db,subject,owner.managedFolderId);
  }

  return folderPerms(db, subject, owner.managedFolderId);
}

// ---------------------------------------------------------------------------
// 判定入口
// ---------------------------------------------------------------------------

/**
 * 能否读到这个对象（名称、编号、内容）。
 *
 * 没有读权限时，上层不得返回任何可识别字段——名称与编号本身即数据访问。
 */
export function canReadObject(db: Db, subject: GrantSubject, obj: AclObject): boolean {
  if (obj.objectType === 'document' && !canBrowsePublicLibrary(db,subject.userId)) {
    const document = db.prepare('SELECT scope,ownerUserId FROM documents WHERE id=?').get(obj.objectId) as {scope:string;ownerUserId:number}|undefined;
    return document?.scope === 'home' && Number(document.ownerUserId) === subject.userId;
  }
  if (hasPerm(objectGrantPerms(db, subject, obj), 'object.read')) return true;
  return hasPerm(ownerFolderPerms(db, subject, obj), 'object.read');
}

/**
 * 文档读判定：**Home 隔离优先**。
 *
 * Home 文档只对本人可读（管理员、显式对象授权都不例外——否则 Home 会变成分享通道）；
 * 资料库文档走 `canReadObject`（显式授权 ∪ 管理锚点继承）。
 * 读取层、引用移动、旧移动入口都用这一个判定，避免三处各写一套。
 */
export function canReadDocument(db: Db, subject: GrantSubject, obj: AclObject): boolean {
  if (obj.objectType === 'document') {
    const row = db
      .prepare('SELECT scope, ownerUserId FROM documents WHERE id = $1')
      .get(obj.objectId) as { scope: string; ownerUserId: number | null } | undefined;
    if (!row) return false;
    if (row.scope === 'home') return row.ownerUserId === subject.userId;
  }
  return canReadObject(db, subject, obj);
}

/** 能否读取对象（同 canReadObject，语义别名，供调用方表达"读遮蔽"意图） */
export const canRevealObject = canReadObject;

/**
 * 能否编辑这个对象的内容。
 *
 * 顺序不能颠倒：
 * 1. **必须先可读**（ACCEPTANCE 明确要求；不可读还能改内容，是最典型越权）
 * 2. 状态必须在白名单内（未知状态一律拒绝）
 * 3. 对象级显式授权（含创建时写入的可撤销初始授权）
 * 4. 管理归属项目的目录授权
 */
export function canEditContent(db: Db, subject: GrantSubject, obj: AclObject): boolean {
  const status = obj.status ?? null;
  if (status === null) return false;
  const allowed = EDITABLE_STATUS[obj.objectType];
  if (!allowed || !allowed.includes(status)) return false;
  return hasEditAuthority(db, subject, obj);
}

 
export function hasEditAuthority(db: Db, subject: GrantSubject, obj: AclObject): boolean {
  if (!canReadObject(db, subject, obj)) return false;
  if (hasPerm(objectGrantPerms(db, subject, obj), 'content.edit')) return true;
  return hasPerm(ownerFolderPerms(db, subject, obj), 'content.edit');
}

/**
 * 普通文档能否从某个已存在的位置追加下一版。
 *
 * 这是升版专用的窄授权，不扩成目录新增权：
 * 1. 来源对象必须可读，且当前仍具内容编辑权；
 * 2. 当前来源引用必须指向对象的稳定管理位置，不能拿同一对象在别处的副本引用借道；
 * 3. 来源目录仍须绑定原项目，操作者仍是该项目有效成员，并能从来源目录读回；
 * 4. 已作废对象不能再追加版本。
 *
 * `folder.create` 只约束新建同级文件、目录或引用，不是“在原位置追加同一档案”
 * 的必要条件。调用方写入时仍须在事务内再次调用本函数和 `resolveVersionTarget`。
 */
export function canAppendDocumentVersion(
  db: Db,
  subject: GrantSubject,
  obj: AclObject,
  referenceFolderId: number,
): boolean {
  if (obj.objectType !== 'document') return false;
  if (obj.status === '已作废' || obj.status === '已废止') return false;
  if (!hasEditAuthority(db, subject, obj)) return false;

  const folder = db.prepare(
    'SELECT scope, ownerUserId, project_id FROM document_folders WHERE id = $1',
  ).get(referenceFolderId) as
    | { scope: string; ownerUserId: number | null; project_id: number | null }
    | undefined;
  if (!folder) return false;

  const owner = objectOwner(db, obj);
  if (!owner) {
    // 旧对象没有稳定归属时只接受唯一位置，避免借一条副本引用选择新目录。
    const refs = db.prepare(
      `SELECT folder_id FROM ws_folder_ref
        WHERE object_type = 'document' AND object_id = $1`,
    ).all(obj.objectId) as Array<{ folder_id: number }>;
    if (refs.length !== 1 || Number(refs[0].folder_id) !== referenceFolderId) return false;
    if (folder.scope === 'home') return folder.ownerUserId === subject.userId;
    const projectId = effectiveFolderProject(db, referenceFolderId);
    return folder.scope === 'library'
      && projectId !== null
      && (isProjectMember(db, subject.userId, projectId) || isLibraryOrganizer(db,subject.userId))
      && folderPerms(db, subject, referenceFolderId).has('object.read');
  }

  if (owner.managedFolderId === null || Number(owner.managedFolderId) !== referenceFolderId) return false;
  if (folder.scope === 'home') return owner.projectId === null && folder.ownerUserId === subject.userId;
  if (owner.projectId === null || folder.scope !== 'library') return false;
  return (isProjectMember(db, subject.userId, owner.projectId) || isLibraryOrganizer(db, subject.userId))
    && effectiveFolderProject(db, referenceFolderId) === owner.projectId
    && folderPerms(db, subject, referenceFolderId).has('object.read');
}

 
export function hasLifecycleAuthority(db: Db, subject: GrantSubject, obj: AclObject): boolean {
  if (!canReadObject(db, subject, obj)) return false;
  if (obj.objectType === 'document') return hasEditAuthority(db, subject, obj); // 兼容口径，见上
  if (hasPerm(objectGrantPerms(db, subject, obj), 'object.lifecycle')) return true;
  return hasPerm(ownerFolderPerms(db, subject, obj), 'object.lifecycle');
}

/** 能否在该目录上授权他人。委派范围＝他持有 folder.grant 的那一层及其子树 */
export function canGrantOnFolder(db: Db, subject: GrantSubject, folderId: number): boolean {
  return hasPerm(folderPerms(db, subject, folderId), 'folder.grant');
}

/**
 * 能否在目标目录新增（建子目录、放入引用、新建受管文件）。
 * 与 `folder.edit` 严格分开：粘贴要的是 create，不是 edit。
 */
export function canCreateInFolder(db: Db, subject: GrantSubject, folderId: number): boolean {
  return hasPerm(folderPerms(db, subject, folderId), 'folder.create');
}

/** 能否从源目录移除（剪切/移动/移除引用） */
/**
 * 账号级（全局）权限：是不是管理员，或角色上有没有这个权限码。
 *
 * 为什么不复用目录/对象授权：`document.delete`（删除文件本体）是**动作级**权限，
 * 不属于某个目录。普通目录整理权（folder.delete / folder.edit）不能替代它，
 * 否则"能收拾目录"就等于"能毁掉文件本体"。
 */
export function hasGlobalPermission(db: Db, userId: number, code: string): boolean {
  const row = db.prepare(`
    SELECT u.isAdmin AS isAdmin,
           MAX(CASE WHEN p.code = ? THEN 1 ELSE 0 END) AS has
      FROM users u
      LEFT JOIN role_permissions rp ON rp.roleId = u.roleId
      LEFT JOIN permissions p ON p.id = rp.permissionId
     WHERE u.id = ? AND u.status = '启用'
     GROUP BY u.id
  `).get(code, userId) as { isAdmin: number; has: number } | undefined;
  return Boolean(row && (Number(row.isAdmin) === 1 || Number(row.has) === 1));
}

export function canRemoveFromFolder(db: Db, subject: GrantSubject, folderId: number): boolean {
  return hasPerm(folderPerms(db, subject, folderId), 'folder.delete');
}

export function canViewFolder(db: Db, subject: GrantSubject, folderId: number): boolean {
  return hasPerm(folderPerms(db, subject, folderId), 'folder.view');
}

/**
 * 能否修改目录自身的结构属性（改名、调整排序/默认位置）。
 *
 * 与"移动"分开：移动要的是**源 view + delete、目标 create、每个对象 read**，
 * `folder.edit` 只负责改目录自身的属性。这样安排是为了不让 `folder.edit`
 * 变成绕开移动检查的旁路——能改名不等于能搬走。
 */
export function canEditFolder(db: Db, subject: GrantSubject, folderId: number): boolean {
  return hasPerm(folderPerms(db, subject, folderId), 'folder.edit');
}
