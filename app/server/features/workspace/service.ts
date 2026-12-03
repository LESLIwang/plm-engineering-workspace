import { canBrowsePublicLibrary, isLibraryOrganizer } from './library-policy';
import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError, CONFLICT_CODES } from '../../core/errors';
import { now } from '../../core/http';
import { ACL_PERMISSIONS, folderGrantPermsForProject, canGrantOnFolder, canReadObject, effectiveFolderProject, folderPerms, isFolderOwner, isProjectMember,
  normalizePerms, objectGrantPerms, objectOwner, outOfScopePermissions, describeObjectScope,
  type AclObject, type ObjectType } from './acl';
import { OBJECT_SCOPE_MAX } from '../../../shared/acl-object-scope';
import { readProjectInit } from '../../core/schema-v4';
import { audit } from '../material-md/audit';
import { aclEpoch, bindFolderToProject, collectSubtree, grantFolderPerms, grantInitialOrganizer, grantObjectPerms,
  revokeFolderPerms, revokeObjectPerms, touchAclEpoch } from './grants';
import { addProjectMember, countProjectManagers, isProjectManager, listProjectMembers,
  listGrantCandidates, removeProjectMember, setMemberRole, subjectStateOf } from './members';

export type WorkspaceActor = { userId: number };
/**
 * 授权变更的**变更前**基线。写完不再回读调用者权限，一律以它为准。
 * 见 `captureBaseline` / `checkPolicyDelta` 的注释。
 */
export type PolicyBaseline = {
  /** 变更前：主体在受影响目录（含子树）上的有效权限 */
  subject: Map<number, Set<string>>;
  /** 变更前：调用者在同一批目录上的授权证据（有效权限 ∩ 本项目作用域） */
  actor: Map<number, Set<string>>;
};
export const wsId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const wsType = z.enum(['document', 'material', 'bom']);

/** 授权主体查询入参：关键字限长、分页限幅，避免被当成账号目录来翻页枚举 */
const candidateQuery = z.object({
  q: z.string().trim().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  offset: z.coerce.number().int().min(0).max(5000).default(0),
}).strict();
const epochField = { acl_version: z.number().int().positive().optional() };
const folderGrantInput = z.object({ subject_user_id: wsId, project_id: wsId,
  // 目录授权：除 folder.grant（不可转授）外的全部码；上限由 ACL_PERMISSIONS 推导，不写死数字
  perms: z.array(z.string()).max(ACL_PERMISSIONS.length - 1), inherit: z.union([z.literal(0), z.literal(1)]).default(1), ...epochField }).strict();
// 对象授权：上限取"对象作用域集合的最大长度"（物料/BOM 3 项），与入口白名单同源
const objectGrantInput = z.object({ subject_user_id: wsId, perms: z.array(z.string()).max(OBJECT_SCOPE_MAX), ...epochField }).strict();
const memberInput = z.object({ user_id: wsId, role: z.enum(['manager', 'member']).default('member'), ...epochField }).strict();
const epochInput = z.object(epochField).strict();

// Fixed, canonical identity namespace. Legacy tables MUST NOT use matching numeric IDs.
const OBJECTS = {
  document: { table: 'documents', name: 'name', code: 'documentNo', where: '' },
  material: { table: 'md_material', name: 'mat_name', code: 'mat_code', where: ' AND deleted_at IS NULL' },
  bom: { table: 'bom_header', name: 'bom_no', code: 'bom_no', where: ' AND deleted_at IS NULL' },
} as const;
export function resolveObject(db: Db, type: ObjectType, id: number): (AclObject & { name: string; code: string | null }) | null {
  wsType.parse(type); wsId.parse(id);
  const spec = OBJECTS[type];
  const row = db.prepare(`SELECT id, status, ${spec.name} AS name, ${spec.code} AS code FROM ${spec.table} WHERE id = $1${spec.where}`).get(id) as { id: number; status: string; name: string; code: string | null } | undefined;
  return row ? { objectType: type, objectId: id, status: row.status, name: row.name, code: row.code } : null;
}

export function assertActor(db: Db, actor: WorkspaceActor): void {
  if (!actor || !Number.isSafeInteger(actor.userId) || actor.userId <= 0) throw AppError.unauthorized();
  const row = db.prepare('SELECT status, mustChangePassword FROM users WHERE id = $1').get(actor.userId) as { status: string; mustChangePassword: number } | undefined;
  if (!row || row.status !== '启用' || row.mustChangePassword) throw AppError.unauthorized();
}
export function checkEpoch(db: Db, value?: number): void {
   
  // 语义不变（仍是 409 + 同一提示），只是把 title 归位到全站风格。
   
  // 不再对 detail 做中文正则匹配。
  if (value !== undefined && value !== aclEpoch(db)) {
    throw new AppError(409, '授权版本已变化', '授权已变化，请刷新后重试', undefined, CONFLICT_CODES.aclEpochStale);
  }
}
export function requireFolder(db: Db, id: number) {
  wsId.parse(id);
  const row = db.prepare('SELECT id, parentId, name, scope, ownerUserId, project_id FROM document_folders WHERE id = $1').get(id) as
    { id: number; parentId: number | null; name: string; scope: string; ownerUserId: number | null; project_id: number | null } | undefined;
  if (!row) throw AppError.forbidden();
  return row;
}
export function requireUser(db: Db, id: number, active = true) {
  wsId.parse(id);
  if (!db.prepare(`SELECT 1 FROM users WHERE id = $1${active ? " AND status = '启用'" : ''}`).get(id)) throw AppError.badRequest('授权主体不可用');
}
export function requireProject(db: Db, id: number) {
  wsId.parse(id);
  if (!db.prepare("SELECT 1 FROM ws_project WHERE id = $1 AND status = 'active'").get(id)) throw AppError.forbidden('项目不可访问');
}

/** Public service boundary. No body actor/admin/source/allowGrantPermission fields.
 * All validation and authorization run inside BEGIN IMMEDIATE, including revocation.
 * Low-level grants.ts is for this service and offline fixtures, never HTTP directly.
 */
export class WorkspaceService {
  constructor(readonly db: Db, readonly actor: WorkspaceActor) {}
  atomic<T>(fn: () => T, epoch?: number): T {
    return this.db.transaction(() => { assertActor(this.db, this.actor); checkEpoch(this.db, epoch); return fn(); }).immediate();
  }
  private auditActor() { return `user:${this.actor.userId}`; }
  manager(projectId: number) {
    requireProject(this.db, projectId);
    if (!canBrowsePublicLibrary(this.db,this.actor.userId) || !isProjectManager(this.db, this.actor.userId, projectId)) throw AppError.forbidden();
  }
  /**
   * 调用者在某目录上、**只归属于指定项目**的授权范围。
   *
   * 与 `folderPerms` 的区别：后者是"全部来源合并后的有效权限"，可能混入别的项目、
   * 别的目录树、甚至 Home 所有权的来源。做"我能不能把这一项授出去"的判断时，
   * 只能算**同一个项目作用域内**的授权，否则等于拿 A 项目的权限去授 B 项目的目录。
   */
  private projectChainPerms(folderId: number, projectId: number): { scoped: Set<string>; hasGrant: boolean } {
    const scoped = new Set<string>();
    let hasGrant = false;
    let cursor: number | null = folderId;
    const seen = new Set<number>();
    const get = this.db.prepare(
      'SELECT perms, inherit, project_id FROM ws_folder_grant WHERE subject_user_id=$1 AND folder_id=$2 AND revoked_at IS NULL',
    );
    while (cursor !== null) {
      if (seen.has(cursor) || seen.size >= 64) throw AppError.conflict('目录层级异常');
      seen.add(cursor);
      const g = get.get(this.actor.userId, cursor) as { perms: string; inherit: number; project_id: number } | undefined;
      if (g && isProjectMember(this.db, this.actor.userId, g.project_id)) {
        if (Number(g.project_id) === projectId) {
          if (normalizePerms(g.perms).includes('folder.grant')) hasGrant = true;
          for (const p of normalizePerms(g.perms)) scoped.add(p);
        }
        if (!Number(g.inherit)) break;
      }
      cursor = requireFolder(this.db, cursor).parentId;
    }
    return { scoped, hasGrant };
  }
  private folderAuthority(folderId: number, projectId?: number) {
    requireFolder(this.db, folderId);
    if (!canGrantOnFolder(this.db, this.actor, folderId)) throw AppError.forbidden();
    const bound = effectiveFolderProject(this.db, folderId);
    if (projectId !== undefined) {
      requireProject(this.db, projectId);
      if (bound !== null && bound !== projectId) throw AppError.forbidden('项目与委派范围不一致');
      if (!isProjectMember(this.db, this.actor.userId, projectId) && !(bound === projectId && isLibraryOrganizer(this.db,this.actor.userId))) throw AppError.forbidden();
      // An unbound folder must already have a matching explicit delegation chain.
      if (bound === null) {
        const { hasGrant, scoped } = this.projectChainPerms(folderId, projectId);
        if (!hasGrant) throw AppError.forbidden('项目与委派范围不一致');
        return scoped;
      }
    }
    return folderPerms(this.db, this.actor, folderId);
  }
  private subset(perms: string[], held: Set<string>) {
    if (perms.includes('folder.grant') || perms.some(p => !held.has(p))) throw AppError.forbidden('不能授予未持有的权限或转授授权权');
  }
  /**
   * **变更前**采集：调用者在受影响目录上的授权证据。
   *
   * 之所以必须"变更前"，是因为 `checkPolicyDelta` 要回答的是
   * "我有没有资格造成这个差异"。若在写入之后才去取调用者权限，自撤时
   * `actor === subject`，写入带来的新增权限已经出现在调用者自己身上，
   * 校验就变成拿"变更后的我"证明"变更前的我可以"——自我通过。
   *
   * 取值为「有效权限 ∩ 本项目作用域」：
   * - 只用 `folderPerms`（全部来源）会混进别的项目的授权，形成跨项目提权；
   * - 只用 `projectChainPerms`（只算授权行）会漏掉 Home 所有权这种按身份生效的来源。
   */
  private heldEvidence(folderId: number, projectId: number): Set<string> {
    const effective = folderPerms(this.db, this.actor, folderId);
    if (isFolderOwner(this.db, this.actor.userId, folderId)) return effective;
    if (effectiveFolderProject(this.db,folderId) === projectId && isLibraryOrganizer(this.db,this.actor.userId)) return effective;
    const { scoped } = this.projectChainPerms(folderId, projectId);
    return new Set([...effective].filter(p => scoped.has(p)));
  }
  /**
   * 变更前的完整基线：主体逐目录的有效权限 + 调用者逐目录的授权证据。
   *
   * 必须在**任何写入之前**调用一次。之后一律用这份基线判断差异，
   * 不再重新计算调用者权限。
   */
  private captureBaseline(folderId: number, subjectUserId: number, projectId: number): PolicyBaseline {
    const subject = new Map<number, Set<string>>();
    const actor = new Map<number, Set<string>>();
    for (const id of collectSubtree(this.db, folderId)) {
      subject.set(id, folderPerms(this.db, { userId: subjectUserId }, id));
      actor.set(id, this.heldEvidence(id, projectId));
    }
    return { subject, actor };
  }
  /**
   * 授权变更的权限差异校验（逐目录，不拿根目录权限套整棵树）。
   *
   * 授予与撤销的判定**必须分开**：
   *
   * - **权限增加**（`gained`）：无论由授予、PUT 覆盖还是撤销引起（撤销一条
   *   `inherit = 0` 的覆盖行会让父层继承恢复，同样产生新增），都必须由调用者
   *   在**变更前**就实际持有。`subset` 仍然禁止新增 `folder.grant`。
   *   自撤**不豁免**这一条——否则"自己撤一条"就成了提权手段。
   * - **权限减少**（`lost`）：**PUT 覆盖本来就可能造成减少**（把 7 项收成 1 项），
   *   撤销更是必然减少。减少由持有人做出是权限范围内的处分；自撤自己的行也允许，
   *   那是放弃自己的权利。
   *
   * 判定依据一律取 `baseline`（变更前快照），**不再回读变更后的调用者权限**。
   * 早期版本在写入后重算，自撤时 `actor === subject`，新增权限已经落在调用者
   * 自己身上，校验自我通过——这是本次修掉的缺陷。
   */
  private checkPolicyDelta(
    baseline: PolicyBaseline,
    subjectUserId: number,
    options: { self: boolean } = { self: false },
  ) {
    for (const [id, subjectOld] of baseline.subject) {
      const subjectNow = folderPerms(this.db, { userId: subjectUserId }, id);
      const gained = [...subjectNow].filter(p => !subjectOld.has(p));
      const lost = [...subjectOld].filter(p => !subjectNow.has(p));
      const evidence = baseline.actor.get(id) ?? new Set<string>();

      // 增加：以变更前的调用者权限为证据，自撤不豁免
      if (gained.length) this.subset(gained, evidence);

      // 减少：自撤允许；撤他人仍须在变更前的能力之内
      if (lost.length && !options.self) this.subset(lost, evidence);
    }
  }
  private objectAuthority(type: ObjectType, id: number) {
    const obj = resolveObject(this.db, type, id);
    if (!obj || !canReadObject(this.db, this.actor, obj)) throw AppError.forbidden();
    const owner = objectOwner(this.db, obj);
    const held = objectGrantPerms(this.db, this.actor, obj);
    // An explicit object-level delegation can ONLY be bootstrapped offline.
    let delegated = held.has('folder.grant');
    if (owner?.managedFolderId !== null && owner?.managedFolderId !== undefined && owner.projectId !== null
      && (isProjectMember(this.db, this.actor.userId, owner.projectId) || (type === 'document' && isLibraryOrganizer(this.db,this.actor.userId)))
      && effectiveFolderProject(this.db, owner.managedFolderId) === owner.projectId) {
      const inherited = type !== 'document' && isLibraryOrganizer(this.db,this.actor.userId)
        ? folderGrantPermsForProject(this.db, this.actor, owner.managedFolderId)
        : folderPerms(this.db, this.actor, owner.managedFolderId);
      delegated ||= inherited.has('folder.grant');
      for (const p of inherited) held.add(p);
    }
    if (!delegated) throw AppError.forbidden('不在对象授权委派范围内');
    return held;
  }
  projects() {
    return this.atomic(() => ({ projects: !canBrowsePublicLibrary(this.db,this.actor.userId) ? [] : this.db.prepare("SELECT p.* FROM ws_project p JOIN ws_project_member m ON m.project_id=p.id WHERE m.user_id=$1 AND p.status='active' ORDER BY p.id").all(this.actor.userId), acl_version: aclEpoch(this.db) }));
  }
   
  folderGrants(folderId: number) {
    return this.atomic(() => {
      this.folderAuthority(folderId);
      // 身份随授权行一起返回：列表里每个 subject_user_id 都是**本目录授权行上已有的**，
      // 调用者本来就看得见这些编号，补上姓名/账号只是把编号翻译成人，
      // 不构成"按任意 ID 查人"的能力（该能力不提供，见 grantCandidates 的分页限幅）。
      const rows = this.db.prepare(
        `SELECT g.subject_user_id, g.project_id, g.perms, g.inherit, g.granted_by, g.granted_at,
                u.id AS account_user_id, u.username, u.displayName, u.status,
                m.user_id AS member_user_id
           FROM ws_folder_grant g
           LEFT JOIN users u ON u.id = g.subject_user_id
           LEFT JOIN ws_project_member m ON m.project_id = g.project_id AND m.user_id = g.subject_user_id
          WHERE g.folder_id = $1 AND g.revoked_at IS NULL
          ORDER BY g.subject_user_id`,
      ).all(folderId) as Array<{
        subject_user_id: number; project_id: number; perms: string; inherit: number;
        granted_by: string; granted_at: string; account_user_id: number | null;
        username: string | null; displayName: string | null; status: string | null;
        member_user_id: number | null;
      }>;
      return {
        folder_id: folderId,
        grants: rows.map(row => ({
          subject_user_id: Number(row.subject_user_id),
          project_id: Number(row.project_id),
          perms: normalizePerms(row.perms),
          inherit: Number(row.inherit),
          granted_by: row.granted_by,
          granted_at: row.granted_at,
          // 最小身份字段：只有账号与显示名，不含邮箱/手机号等联系方式
          subject_username: row.username,
          subject_display_name: row.displayName,
          subject_state: subjectStateOf({
            account_user_id: row.account_user_id === null ? null : Number(row.account_user_id),
            status: row.status,
            member_user_id: row.member_user_id === null ? null : Number(row.member_user_id),
          }),
        })),
        acl_version: aclEpoch(this.db),
      };
    });
  }
  /**
   * 目录授权范围内的成员查询（只读、最少字段）。
   *
   * 授权主体只能来自"该目录绑定项目的有效成员"。这条端点**独立于项目成员管理**：
   * 只要在该目录持 `folder.grant` 就能查，不需要 manager，也不能借此增删项目成员。
   * 目录号由路径给出，项目由服务端按有效绑定推导——不接受客户端传 projectId，
   * 因此不存在"换个 projectId 查别的项目"的绕过面。
   */
  grantCandidates(folderId: number, query: unknown) {
    const v = candidateQuery.parse(query);
    return this.atomic(() => {
      // 目录存在 + 持有 folder.grant（不可见/无权时统一 403，不泄露目录是否存在）
      this.folderAuthority(folderId);
      const projectId = effectiveFolderProject(this.db, folderId);
      if (projectId === null) throw AppError.forbidden('该目录未绑定项目，授权按项目生效，无法查询授权主体');
      const page = listGrantCandidates(this.db, projectId, v);
      return { ...page, project_id: projectId };
    });
  }

   
  objectGrants(type: ObjectType, id: number) {
    return this.atomic(() => {
      this.objectAuthority(type, id);
      const rows = this.db.prepare(
        `SELECT subject_user_id, perms, source, granted_by, granted_at
           FROM ws_object_grant
          WHERE object_type = $1 AND object_id = $2 AND revoked_at IS NULL
          ORDER BY subject_user_id`,
      ).all(type, id) as Array<{ subject_user_id: number; perms: string; source: string; granted_by: string; granted_at: string }>;
      return {
        object_type: type,
        object_id: id,
        grants: rows.map(row => ({
          subject_user_id: Number(row.subject_user_id),
          perms: normalizePerms(row.perms),
          source: row.source,
          granted_by: row.granted_by,
          granted_at: row.granted_at,
        })),
        acl_version: aclEpoch(this.db),
      };
    });
  }
  createProject(body: unknown) {
    const v = z.object({ project_no: z.string().trim().min(1).max(80), name: z.string().trim().min(1).max(200), ...epochField }).strict().parse(body);
    return this.atomic(() => {
      const user = this.db.prepare('SELECT isAdmin FROM users WHERE id=$1').get(this.actor.userId) as { isAdmin: number };
      if (!user.isAdmin) throw AppError.forbidden('创建项目需要系统管理权限；不会授予内容权限');
      const id = Number(this.db.prepare("INSERT INTO ws_project(project_no,name,status,created_at) VALUES($1,$2,'active',$3)").run(v.project_no, v.name, now()).lastInsertRowid);
      addProjectMember(this.db, { projectId: id, userId: this.actor.userId, role: 'manager', actor: this.auditActor() });
      return { id, acl_version: aclEpoch(this.db) };
    }, v.acl_version);
  }
  members(projectId: number) {
    return this.atomic(() => { this.manager(projectId); return { members: listProjectMembers(this.db, projectId), acl_version: aclEpoch(this.db) }; });
  }
   
  initializeProject(projectId: number, body: unknown) {
    const v = z.object({
      organizer_user_id: wsId,
      // 必填：初始化是最该防重放的动作，不允许"不带版本直接跑"
      acl_version: z.number().int().positive(),
    }).strict().parse(body);

    return this.atomic(() => {
      const me = this.db.prepare('SELECT isAdmin FROM users WHERE id = $1').get(this.actor.userId) as { isAdmin: number } | undefined;
      if (!me || !me.isAdmin) throw AppError.forbidden('项目初始化需要系统管理员');

      const project = this.db
        .prepare("SELECT id, name, project_no FROM ws_project WHERE id = $1 AND status = 'active'")
        .get(projectId) as { id: number; name: string; project_no: string } | undefined;
      // 与其它入口一致：不可访问的项目统一 403，不区分"不存在"
      if (!project) throw AppError.forbidden('项目不可访问');

      // ---- 幂等分支：先看初始化记录，再看别的 ----
      const existing = readProjectInit(this.db, projectId);
      if (existing) {
        if (existing.organizer_user_id !== v.organizer_user_id) {
           
          // 常规授权路径不能授予 folder.grant，也不存在"更换初始整理者"的入口。
          // 当前版本就是**不支持换人/恢复**，如实说明，不要给用户一条走不通的路。
          throw AppError.conflict('项目已初始化，不能更换初始整理者；当前版本不支持换人或恢复');
        }
        // 完全相同的已完成请求：返回现存结果，不碰权限、不抬纪元
        return {
          project_id: projectId,
          root_folder_id: existing.root_folder_id,
          organizer_user_id: existing.organizer_user_id,
          already_initialized: true,
          created_at: existing.created_at,
          acl_version: aclEpoch(this.db),
        };
      }

      // ---- 空项目校验：不能借初始化接管任何既有资产 ----
      const boundFolders = Number((this.db.prepare('SELECT COUNT(*) AS c FROM document_folders WHERE project_id = $1').get(projectId) as { c: number }).c);
      const existingGrants = Number((this.db.prepare('SELECT COUNT(*) AS c FROM ws_folder_grant WHERE project_id = $1').get(projectId) as { c: number }).c);
      const existingOwners = Number((this.db.prepare('SELECT COUNT(*) AS c FROM ws_object_owner WHERE project_id = $1').get(projectId) as { c: number }).c);
      if (boundFolders > 0 || existingGrants > 0 || existingOwners > 0) {
        throw AppError.conflict('项目已有工作区数据（目录绑定/授权/对象归属），不能初始化');
      }

      // ---- 指定整理者必须是本项目的有效成员 ----
      requireUser(this.db, v.organizer_user_id);
      if (!isProjectMember(this.db, v.organizer_user_id, projectId)) {
        throw AppError.badRequest('指定整理者不是该项目有效成员');
      }

      const at = now();
      // 根目录由本方法新建：parentId=NULL / scope='library'，不可能接管 Home 或别的子树
      const rootId = Number(
        this.db
          .prepare("INSERT INTO document_folders (name, parentId, createdAt, scope, project_id) VALUES ($1, NULL, $2, 'library', $3)")
          .run(`${project.name}（项目资料）`, at, projectId).lastInsertRowid,
      );

      const granted = grantInitialOrganizer(this.db, {
        subjectUserId: v.organizer_user_id,
        projectId,
        folderId: rootId,
        actor: this.auditActor(),
      });

      this.db
        .prepare('INSERT INTO ws_project_init (project_id, root_folder_id, organizer_user_id, actor_user_id, created_at) VALUES ($1, $2, $3, $4, $5)')
        .run(projectId, rootId, v.organizer_user_id, this.actor.userId, at);

      // 整个初始化只抬一次纪元
      touchAclEpoch(this.db, projectId);

      audit(this.db, {
        entity_type: 'ws_project',
        entity_id: projectId,
        action: 'initialize',
        before_value: { initialized: false },
        after_value: {
          root_folder_id: rootId,
          organizer_user_id: v.organizer_user_id,
          perms: granted.perms,
        },
        operator: this.auditActor(),
        entry_point: 'POST /api/ws/projects/:projectId/initialize',
      });

      return {
        project_id: projectId,
        root_folder_id: rootId,
        organizer_user_id: v.organizer_user_id,
        already_initialized: false,
        created_at: at,
        acl_version: aclEpoch(this.db),
      };
    }, v.acl_version);
  }
  putMember(projectId: number, body: unknown) {
    const v = memberInput.parse(body);
    return this.atomic(() => {
      this.manager(projectId); requireUser(this.db, v.user_id);
      if (v.role !== 'manager' && isProjectManager(this.db, v.user_id, projectId) && countProjectManagers(this.db, projectId) <= 1) throw AppError.conflict('不能移除最后一名项目管理者');
      const result = addProjectMember(this.db, { projectId, userId: v.user_id, role: v.role, actor: this.auditActor() });
      return { ...result, acl_version: aclEpoch(this.db) };
    }, v.acl_version);
  }
  removeMember(projectId: number, userId: number, body: unknown = {}) {
    const v = epochInput.parse(body);
    return this.atomic(() => {
      this.manager(projectId); requireUser(this.db, userId, false);
      if (isProjectManager(this.db, userId, projectId) && countProjectManagers(this.db, projectId) <= 1) throw AppError.conflict('不能移除最后一名项目管理者');
      const removed = removeProjectMember(this.db, { projectId, userId, actor: this.auditActor() });
       
      // 旧字段已标记弃用，不在本批删除——删字段会打断已上线的调用方。
      return { ...removed, acl_version: removed.aclEpoch };
    }, v.acl_version);
  }
  bindFolder(folderId: number, body: unknown) {
    const v = z.object({ project_id: wsId, ...epochField }).strict().parse(body);
    return this.atomic(() => {
      this.manager(v.project_id); this.folderAuthority(folderId, v.project_id);
      try {
        for (const id of collectSubtree(this.db,folderId)) this.folderAuthority(id,v.project_id);
        return { ...bindFolderToProject(this.db, { folderId, projectId: v.project_id, actor: this.auditActor() }), acl_version: aclEpoch(this.db) };
      } catch (error) {
         
        // `bindFolderToProject` 的错误里带「如『目录名』→ 项目 N」，那是隐藏子节点的
        // 名称与 ID，透传就等于通过错误信息泄露无权对象（用例 14 专测这一点）。
        // 只把 title 中文化（AppError 第二参数是用户可见标题，不能放机器码）。
        if (error instanceof AppError) throw new AppError(error.status, '目录绑定被拒绝', '目录子树不满足绑定条件');
        throw error;
      }
    }, v.acl_version);
  }
  putFolderGrant(folderId: number, body: unknown) {
    const v = folderGrantInput.parse(body);
    return this.atomic(() => {
      const held = this.folderAuthority(folderId, v.project_id);
      requireUser(this.db, v.subject_user_id);
      if (!isProjectMember(this.db, v.subject_user_id, v.project_id)) throw AppError.badRequest('主体不是该项目有效成员');
      const perms = normalizePerms(v.perms); this.subset(perms, held);
      if (perms.length && !canBrowsePublicLibrary(this.db,v.subject_user_id)) throw AppError.badRequest('采购与 SQE 岗位仅使用 Home 与物料库，不能授予公共目录权限');
      const previous = this.db.prepare('SELECT perms, project_id FROM ws_folder_grant WHERE subject_user_id=$1 AND folder_id=$2 AND revoked_at IS NULL').get(v.subject_user_id, folderId) as { perms: string; project_id: number } | undefined;
      // Ordinary grants cannot overwrite/revoke an offline-delegated grant capability.
      if (previous && normalizePerms(previous.perms).includes('folder.grant')) throw AppError.forbidden('授权管理者的委派需离线管理');
      if (previous && previous.project_id !== v.project_id) throw AppError.conflict('不能通过覆盖授权隐式转移项目');
      if (previous) this.subset(normalizePerms(previous.perms).filter(p => !perms.includes(p)), held);
      // 变更前基线：主体逐目录权限 + 调用者逐目录证据，必须在写入之前采集
      const baseline = this.captureBaseline(folderId, v.subject_user_id, v.project_id);
      const result = grantFolderPerms(this.db, { subjectUserId: v.subject_user_id, projectId: v.project_id, folderId, perms, inherit: v.inherit, grantedBy: this.auditActor() });
      // Toggling inheritance may add/remove privileges not present on this row.
      // Detect that within the transaction and roll back rather than enabling a PUT revocation bypass.
      this.checkPolicyDelta(baseline, v.subject_user_id);
      return { ...result, acl_version: aclEpoch(this.db) };
    }, v.acl_version);
  }
  /**
   * 撤销目录授权。
   *
   * 分两条路径，**不能合并**：
   *
   * 1. **自撤**（`actor.userId === subjectUserId`）：允许把自己那一行撤掉，
   *    哪怕行里含 `folder.grant`。这是"放弃自己的权利"，不是"处分他人的权利"，
   *    因此不走 `subset`（`subset` 会因 `folder.grant` 直接拒绝）。
   *    前置条件仍是变更前**在该目录确实持有 `folder.grant`**——靠的正是这行本身，
   *    成员资格、项目范围、纪元约束照旧生效。
   *
   * 2. **撤他人**：保持原约束——不能撤超出自己能力的权限；撤他人的委派仍被拒。
   *
   * 自撤**不新增任何授予 `folder.grant` 的入口**，也不允许 PUT 覆盖委派行。
   * 自撤后若没有其它来源，人就真的失去权限；若还有独立或继承来源，
   * 只撤这一行，不会宣称"清空全部权限"。
   */
  revokeFolderGrant(folderId: number, userId: number, body: unknown = {}) {
    const v = epochInput.parse(body);
    return this.atomic(() => {
      requireFolder(this.db, folderId);
      requireUser(this.db, userId, false);

      const row = this.db.prepare('SELECT perms, project_id FROM ws_folder_grant WHERE subject_user_id=$1 AND folder_id=$2 AND revoked_at IS NULL').get(userId, folderId) as { perms: string; project_id: number } | undefined;

      if (!row) {
        // 没有可撤的行：仍要求对该目录有管理权，避免这个端点被用来探测目录或授权是否存在
        this.folderAuthority(folderId);
        return { acl_version: aclEpoch(this.db), revoked: false };
      }

      const projectId = Number(row.project_id);
      const self = userId === this.actor.userId;

      if (self) {
        // 自撤的例外只到"行内可含 folder.grant"，不放宽"变更前就得真有这个能力"。
        // 用 folderAuthority 而不是裸 folderPerms：项目范围、成员资格、绑定一致性
        // 与撤他人走同一套检查，不能因为"撤的是自己"就跳过作用域校验。
        const held = this.folderAuthority(folderId, projectId);
        if (!held.has('folder.grant')) throw AppError.forbidden('自撤需要在该目录持有授权管理权限');
      } else {
        // 撤他人：逐项核对自己是否持有被撤的权限（含"撤他人委派"仍拒）
        this.subset(normalizePerms(row.perms), this.folderAuthority(folderId, projectId));
      }

      // 变更前基线（含调用者自撤前的权限），写完不再回读
      const baseline = this.captureBaseline(folderId, userId, projectId);
      const revoked = revokeFolderPerms(this.db, userId, folderId, this.auditActor());
      this.checkPolicyDelta(baseline, userId, { self });
      return { acl_version: aclEpoch(this.db), revoked };
    }, v.acl_version);
  }
  putObjectGrant(type: ObjectType, id: number, body: unknown) {
    const v = objectGrantInput.parse(body);
    return this.atomic(() => {
      const held = this.objectAuthority(type, id); requireUser(this.db, v.subject_user_id);
      // 未知码由 normalizePerms 拒绝；已知但不在本类型作用域内的（如 folder.*、文档的 lifecycle）在此拒绝。
      // 作用域集合来自 shared/acl-object-scope，与前端对象授权选项同源，不在这里另写白名单。
      const perms = normalizePerms(v.perms);
      const outside = outOfScopePermissions(type, perms);
      if (outside.length) {
        throw AppError.badRequest(`对象授权超出作用域：${outside.join('、')}；${describeObjectScope(type)}`);
      }
      this.subset(perms, held);
      const prior = objectGrantPerms(this.db, { userId: v.subject_user_id }, { objectType: type, objectId: id });
      if (prior.has('folder.grant')) throw AppError.forbidden('对象委派需离线管理');
      this.subset([...prior].filter(p => !perms.includes(p)), held);
      return { ...grantObjectPerms(this.db, { subjectUserId: v.subject_user_id, objectType: type, objectId: id, perms, grantedBy: this.auditActor() }), acl_version: aclEpoch(this.db) };
    }, v.acl_version);
  }
  revokeObjectGrant(type: ObjectType, id: number, userId: number, body: unknown = {}) {
    const v = epochInput.parse(body);
    return this.atomic(() => {
      const held = this.objectAuthority(type, id); requireUser(this.db, userId, false);
      this.subset([...objectGrantPerms(this.db, { userId }, { objectType: type, objectId: id })], held);
      revokeObjectPerms(this.db, userId, type, id, this.auditActor());
      return { acl_version: aclEpoch(this.db) };
    }, v.acl_version);
  }
}
