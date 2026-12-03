import { isLibraryOrganizer } from './library-policy';
import { assertWorkspaceFileWriter } from '../documents/file-policy';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { readBatchRequest } from '../../core/schema-v4';
import { audit } from '../material-md/audit';
import { canCreateInFolder, canEditFolder, canReadDocument, canReadObject, canRemoveFromFolder, canViewFolder,
  effectiveFolderProject, folderPerms, hasEditAuthority, hasGlobalPermission, hasLifecycleAuthority,
  isProjectMember, type ObjectType } from './acl';
import { aclEpoch } from './grants';
import {
  DEFAULT_HOME_ROOT_NAME, HOME_INBOX_KEY, HOME_ROOT_KEY, LEGACY_HOME_INBOX_NAME, clearSystemFolder, markSystemFolder, systemFolderOf,
} from './home-system';
import { assertActor, checkEpoch, resolveObject } from './service';
import { fileDependency } from './dependencies';

 

export const folderCreateInput = z.object({
  name: z.string().trim().min(1, '目录名称不能为空').max(100).refine(
    (value) => !/[\/\\\u0000-\u001f]/.test(value) && value !== '.' && value !== '..',
    '目录名称不能包含斜杠、反斜杠或控制字符',
  ),
  parentId: z.coerce.number().int().positive().nullish(),
  request_id: z.string().trim().min(8).max(100).optional(),
  // 归属不能由请求决定（scope 走 query，owner/project 由服务端推导）
  ownerUserId: z.never().optional(),
  project_id: z.never().optional(),
  projectId: z.never().optional(),
}).strict();

/**
 * 移除引用：非最后一份只要位置；最后一份必须**明确确认**本体怎么处理。
 *
 * 没有 `confirm` 时会返回 409 而不是默认回收——"取消"必须真的什么都不做，
 * 不能因为少了参数就变成删除文件。
 */
export const refRemovalInput = z.object({
  acl_version: z.number().int().positive().optional(),
  /** recycle=移除并尝试回收服务器文件；keep-file=移除记录、保留文件 */
  confirm: z.enum(['recycle', 'keep-file']).optional(),
  request_id: z.string().trim().min(8).max(100).optional(),
}).strict();

/** 一份引用的"移除预览"：界面据此决定弹什么，服务端据此决定能不能动本体 */
export type RefRemovalPreview = {
  ref_id: number;
  folder_id: number;
  object_type: ObjectType;
  object_name: string;
  /** document-body=文档可涉及文件本体；material-lifecycle=按物料生命周期，不动文件 */
  policy: 'document-body' | 'material-lifecycle';
  /** 全 PLM 的位置数，**含操作者看不到的目录**；界面只说数量，不泄露位置 */
  total_refs: number;
  other_refs: number;
  is_last: boolean;
  file: { name: string; bytes: number; status: string | null } | null;
  body: {
    permission: 'document.delete';
    /** 有删除本体权限（且能读到这份文档） */
    allowed: boolean;
    /** allowed 且没有受控留存/共用存储键 */
    recyclable: boolean;
    /** 非空时只能移除记录、保留服务器文件，并写明为什么 */
    retained_reasons: string[];
  } | null;
  /** 硬性阻断（例如已发布未作废）：非空时最后一份引用根本不允许移除 */
  blockers: string[];
};

export const refAddInput = z.object({
  object_type: z.enum(['document', 'material', 'bom']),
  object_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  acl_version: z.number().int().positive().optional(),
}).strict();

export const folderPatchInput = z.object({
  name: z.string().trim().min(1, '目录名称不能为空').max(100).refine(
    (value) => !/[\/\\\u0000-\u001f]/.test(value) && value !== '.' && value !== '..',
    '目录名称不能包含斜杠、反斜杠或控制字符',
  ).optional(),
  parentId: z.coerce.number().int().positive().nullable().optional(),
  acl_version: z.number().int().positive().optional(),
}).strict();

export const epochOnlyInput = z.object({ acl_version: z.number().int().positive().optional() }).strict();

type FolderRow = { id: number; parentId: number | null; name: string; scope: string; ownerUserId: number | null; project_id: number | null };

export type UploadTarget = {
  folderId: number;
  /** 公共上传：目标目录所属项目；Home 上传恒为 null */
  projectId: number | null;
  home: boolean;
};

/**
 * 写事务基类：判权必须在 `write()` 内。
 *
 * `write()` 用 `immediate`：进入即拿写锁，事务内读到的授权就是提交时的授权。
 * 事务内不做任何 await、不切换连接——better-sqlite3 是同步 API，天然满足。
 */
class TransactionalWriter {
  constructor(readonly db: Db, readonly userId: number, readonly entryPoint: string) {}

  protected actor() { return `user:${this.userId}`; }

  protected write<T>(fn: () => T): T {
    return this.db.transaction(() => { assertWorkspaceFileWriter(this.db, this.userId); return fn(); }).immediate();
  }

  /** 会话主体有效性：账号仍在、启用、不处于"必须改密"——事务内重新取 */
  protected assertSession(): void {
    assertActor(this.db, { userId: this.userId });
  }

  protected folderRow(folderId: number): FolderRow {
    const row = this.db
      .prepare('SELECT id, parentId, name, scope, ownerUserId, project_id FROM document_folders WHERE id = $1')
      .get(folderId) as FolderRow | undefined;
    if (!row) throw AppError.badRequest('目标目录不存在或不可见');
    return row;
  }

  /** Home 按所有权、资料库按 folder.view */
  protected seesFolder(row: FolderRow): boolean {
    if (row.scope === 'home') return row.ownerUserId === this.userId;
    return canViewFolder(this.db, { userId: this.userId }, row.id);
  }
}

// ---------------------------------------------------------------------------
// 目录新建 + 上传登记
// ---------------------------------------------------------------------------

export class WorkspaceWriter extends TransactionalWriter {
  /**
   * 新建目录（判权在事务内）。
   *
   * - **Home**：`parentId=null` 建本人 Home 根；有父时父必须是**本人** Home 目录。
   * - **资料库**：必须给 `parentId`，父目录可见 + 可新增 + 已绑定项目；
   *   `project_id` 从父目录继承，公共根只能来自项目初始化。
   */
  createFolder(input: unknown, scope: 'home' | 'library') {
    const data = folderCreateInput.parse(input);
    const parentId = data.parentId ?? null;
    // Reuse the transactional request journal. The internal key is >100 chars,
    // so it cannot collide with any client-supplied batch request_id (max 100).
    const requestKey = data.request_id
      ? `folder-create:${'0'.repeat(100)}:${createHash('sha256').update(data.request_id).digest('hex')}`
      : null;
    const fingerprint = createHash('sha256').update(JSON.stringify({ action: 'create_folder', scope, parentId, name: data.name })).digest('hex');

    return this.write(() => {
      this.assertSession();

      let ownerUserId: number | null = null;
      let projectId: number | null = null;

       
      let effectiveParentId = parentId;
      if (scope === 'home') {
        ownerUserId = this.userId;
        if (parentId === null) {
          effectiveParentId = ensureHomeFolder(this.db, this.userId, now());
        } else {
          const parent = this.folderRow(parentId);
          if (parent.scope !== 'home' || parent.ownerUserId !== this.userId) {
            throw AppError.forbidden('只能在自己的个人空间下新建目录');
          }
        }
      } else {
        if (parentId === null) {
          throw AppError.badRequest('资料库不能新建无归属根目录；公共根由项目初始化建立');
        }
        const parent = this.folderRow(parentId);
        if (parent.scope !== 'library') throw AppError.badRequest('目标目录不存在或不可见');
        if (!canViewFolder(this.db, { userId: this.userId }, parentId)) throw AppError.forbidden('目标目录不存在或不可见');
        if (!canCreateInFolder(this.db, { userId: this.userId }, parentId)) throw AppError.forbidden('没有在该目录新建子目录的权限');
        const bound = effectiveFolderProject(this.db, parentId);
        if (bound === null) throw AppError.badRequest('公共目录必须隶属某个项目；请先在项目根目录下新建');
        projectId = bound;
      }

      if (requestKey) {
        const previous = readBatchRequest(this.db, this.userId, requestKey);
        if (previous) {
          if (previous.fingerprint !== fingerprint) throw AppError.conflict('同一请求的目录信息已改变，请重新发起');
          const { id } = JSON.parse(previous.result) as { id: number };
          const folder = this.db.prepare('SELECT id, name, parentId, scope, ownerUserId, project_id, createdAt FROM document_folders WHERE id = $1').get(id) as
            | (FolderRow & { createdAt: string }) | undefined;
          // Replay does not resurrect deleted folders or disclose revoked ones.
          if (!folder || !this.seesFolder(folder)) throw AppError.forbidden('该请求的结果已不可访问，无法重试');
          return { ...folder, capabilities: [...folderPerms(this.db, { userId: this.userId }, id)].sort(), replayed: true };
        }
      }

      const at = now();
      let folderId = 0;
      try {
        folderId = Number(
          this.db
            .prepare('INSERT INTO document_folders (name, parentId, createdAt, scope, ownerUserId, project_id) VALUES ($1, $2, $3, $4, $5, $6)')
            .run(data.name, effectiveParentId, at, scope, ownerUserId, projectId).lastInsertRowid,
        );
      } catch (error) {
        if (String((error as Error).message).includes('UNIQUE')) throw AppError.conflict('同一目录下已存在同名文件夹');
        throw error;
      }

      audit(this.db, {
        entity_type: 'document_folder',
        entity_id: folderId,
        action: 'create',
        after_value: { name: data.name, parentId: effectiveParentId, scope, ownerUserId, project_id: projectId },
        operator: this.actor(),
        entry_point: this.entryPoint,
      });

      const result = {
        id: folderId,
        name: data.name,
        parentId: effectiveParentId,
        scope,
        ownerUserId,
        project_id: projectId,
        createdAt: at,
        capabilities: [...folderPerms(this.db, { userId: this.userId }, folderId)].sort(),
      };
      if (requestKey) {
        this.db.prepare('INSERT INTO ws_batch_request (user_id, request_id, fingerprint, result, created_at) VALUES ($1, $2, $3, $4, $5)')
          .run(this.userId, requestKey, fingerprint, JSON.stringify({ id: folderId }), at);
      }
      return result;
    });
  }

  /**
   * 解析上传目标目录（**只读**；必须在写事务内调用一次做最终判定）。
   *
   * - Home：未给目录时创建/复用本人默认收件目录；给了必须是本人 Home 目录。
   * - 资料库：必须给目录，且可见、可新增、已绑定项目、上传者能读回。不猜项目。
   */
  resolveUploadTarget(scope: 'home' | 'library', folderId: number | null): UploadTarget {
    if (scope === 'home') {
      assertWorkspaceFileWriter(this.db, this.userId);
      if (folderId !== null) {
        const folder = this.folderRow(folderId);
        if (folder.scope !== 'home' || folder.ownerUserId !== this.userId) throw AppError.forbidden('只能上传到自己的个人空间');
        return { folderId, projectId: null, home: true };
      }
      return { folderId: this.ensureHomeInbox(), projectId: null, home: true };
    }

    if (folderId === null) {
      throw AppError.badRequest('公共文档必须指定目标目录（folderId）；不会自动猜项目');
    }
    const folder = this.folderRow(folderId);
    if (folder.scope !== 'library') throw AppError.badRequest('目标目录不存在或不可见');
    if (!canViewFolder(this.db, { userId: this.userId }, folderId)) throw AppError.forbidden('目标目录不存在或不可见');
    if (!canCreateInFolder(this.db, { userId: this.userId }, folderId)) throw AppError.forbidden('没有在该目录新增内容的权限');

    const projectId = effectiveFolderProject(this.db, folderId);
    if (projectId === null) throw AppError.badRequest('公共目录必须隶属某个项目；该目录尚未绑定项目，无法上传');
    if (!folderPerms(this.db, { userId: this.userId }, folderId).has('object.read')) {
      throw AppError.forbidden('在该目录上传后无法读回（缺少对象读权限）；请先取得该目录的读取权限');
    }
    return { folderId, projectId, home: false };
  }

  /**
   * 解析“原位置追加版本”的内部目标。
   *
   * 与 `resolveUploadTarget` 的唯一差别是**不要求** `folder.create`：
   * 来源引用、对象读权和内容编辑权已由 DocumentService 在同一事务内先复核；
   * 这里仍要核实来源目录可见、仍绑定同一项目、操作者仍是项目成员且能读回。
   * 请求体不能传目标目录，调用方只传来源引用解析出的 folderId。
   */
  resolveVersionTarget(scope: 'home' | 'library', folderId: number, expectedProjectId: number | null): UploadTarget {
    if (scope === 'home') return this.resolveUploadTarget('home', folderId);

    const folder = this.folderRow(folderId);
    if (folder.scope !== 'library') throw AppError.badRequest('来源位置不存在或不可见');
    if (!canViewFolder(this.db, { userId: this.userId }, folderId)) {
      throw AppError.forbidden('来源位置不存在或不可见');
    }
    const projectId = effectiveFolderProject(this.db, folderId);
    if (projectId === null || projectId !== expectedProjectId
      || !(isProjectMember(this.db, this.userId, projectId) || isLibraryOrganizer(this.db,this.userId))) {
      throw AppError.forbidden('来源项目或位置已变化，不能在此追加版本');
    }
    if (!folderPerms(this.db, { userId: this.userId }, folderId).has('object.read')) {
      throw AppError.forbidden('缺少来源目录的对象读权限');
    }
    return { folderId, projectId, home: false };
  }

  private ensureHomeInbox(): number {
    return ensureHomeFolder(this.db, this.userId, now());
  }

  /**
   * 上传登记：**调用方必须已在同一写事务内重新判权**（见 `documents/service.ts`）。
   *
   * 写三样：稳定管理锚点、唯一初始引用、审计。不写对象级显式授权。
   */
  attachUploadedDocument(input: { documentId: number; target: UploadTarget; documentNo: string; name: string }): number {
    const at = now();
    this.db
      .prepare(
        `INSERT INTO ws_object_owner (object_type, object_id, project_id, managed_folder_id, created_at)
         VALUES ('document', $1, $2, $3, $4)
         ON CONFLICT (object_type, object_id) DO NOTHING`,
      )
      .run(input.documentId, input.target.projectId, input.target.folderId, at);

    this.db
      .prepare(
        `INSERT INTO ws_folder_ref (folder_id, object_type, object_id, ref_origin, created_by, created_at, updated_at)
         VALUES ($1, 'document', $2, 'created_here', $3, $4, $4)
         ON CONFLICT (folder_id, object_type, object_id) DO NOTHING`,
      )
      .run(input.target.folderId, input.documentId, this.actor(), at);

    audit(this.db, {
      entity_type: 'document',
      entity_id: input.documentId,
      action: 'create',
      after_value: {
        documentNo: input.documentNo,
        name: input.name,
        folder_id: input.target.folderId,
        project_id: input.target.projectId,
        home: input.target.home,
      },
      operator: this.actor(),
      entry_point: this.entryPoint,
    });
    const ref = this.db.prepare(
      `SELECT id FROM ws_folder_ref
        WHERE folder_id = $1 AND object_type = 'document' AND object_id = $2`,
    ).get(input.target.folderId, input.documentId) as { id: number } | undefined;
    if (!ref) throw new Error('document upload reference was not created');
    return Number(ref.id);
  }

  static objectType(value: string): ObjectType {
    if (value !== 'document' && value !== 'material' && value !== 'bom') throw AppError.badRequest('不支持的对象类型');
    return value;
  }
}

// ---------------------------------------------------------------------------
// 整理操作（引用增删 / 目录改名与删除）
// ---------------------------------------------------------------------------

 
export function ensureHomeFolder(db: Db, userId: number, at: string): number {
  // 稳定标识优先：登记过就按 id 认，名字被改、被移动都不影响
  const marked = systemFolderOf(db, userId, HOME_ROOT_KEY);
  if (marked !== null) {
    const row = db.prepare('SELECT id, scope, ownerUserId, parentId FROM document_folders WHERE id = ?')
      .get(marked) as { id: number; scope: string; ownerUserId: number | null; parentId: number | null } | undefined;
    if (row && row.scope === 'home' && Number(row.ownerUserId) === userId && row.parentId === null) return Number(row.id);
    clearSystemFolder(db, userId, HOME_ROOT_KEY); // 登记指向的目录已不在：清掉，按下面重新认
  }
  const existing = db
    .prepare("SELECT id FROM document_folders WHERE scope = 'home' AND ownerUserId = $1 AND parentId IS NULL ORDER BY id LIMIT 1")
    .get(userId) as { id: number } | undefined;
  if (existing) {
    markSystemFolder(db, userId, HOME_ROOT_KEY, Number(existing.id), at);
    return Number(existing.id);
  }
  const created = Number(
    db.prepare("INSERT INTO document_folders (name, parentId, createdAt, scope, ownerUserId, project_id) VALUES ($1, NULL, $2, 'home', $3, NULL)")
      .run(DEFAULT_HOME_ROOT_NAME, at, userId).lastInsertRowid,
  );
  markSystemFolder(db, userId, HOME_ROOT_KEY, created, at);
  return created;
}

/** 新模型默认整理目录的固定名称（Backfill 时用于识别历史目录；登记之后不再按名字判定） */
export const HOME_INBOX_NAME = LEGACY_HOME_INBOX_NAME;

 
export function ensureHomeInboxFolder(db: Db, userId: number, at: string): number {
  const homeRoot = ensureHomeFolder(db, userId, at);
  // 稳定标识优先：改名、移动到别处都按 id 认（不搬、不改名）
  const marked = systemFolderOf(db, userId, HOME_INBOX_KEY);
  if (marked !== null) {
    const row = db.prepare('SELECT id, scope, ownerUserId FROM document_folders WHERE id = ?')
      .get(marked) as { id: number; scope: string; ownerUserId: number | null } | undefined;
    if (row && row.scope === 'home' && Number(row.ownerUserId) === userId) return Number(row.id);
    clearSystemFolder(db, userId, HOME_INBOX_KEY);
  }
  const existing = db
    .prepare(
      `SELECT id FROM document_folders
        WHERE scope = 'home' AND ownerUserId = $1 AND parentId = $2 AND name = $3
        ORDER BY id LIMIT 1`,
    )
    .get(userId, homeRoot, HOME_INBOX_NAME) as { id: number } | undefined;
  if (existing) {
    markSystemFolder(db, userId, HOME_INBOX_KEY, Number(existing.id), at);
    return Number(existing.id);
  }
  try {
    const created = Number(
      db.prepare(
        `INSERT INTO document_folders (name, parentId, createdAt, scope, ownerUserId, project_id)
         VALUES ($1, $2, $3, 'home', $4, NULL)`,
      ).run(HOME_INBOX_NAME, homeRoot, at, userId).lastInsertRowid,
    );
    markSystemFolder(db, userId, HOME_INBOX_KEY, created, at);
    return created;
  } catch (error) {
    if (String((error as Error).message).includes('UNIQUE')) {
      const row = db
        .prepare(
          `SELECT id FROM document_folders
            WHERE scope = 'home' AND ownerUserId = $1 AND parentId = $2 AND name = $3
            ORDER BY id LIMIT 1`,
        )
        .get(userId, homeRoot, HOME_INBOX_NAME) as { id: number } | undefined;
      if (row) {
        markSystemFolder(db, userId, HOME_INBOX_KEY, Number(row.id), at);
        return Number(row.id);
      }
    }
    throw error;
  }
}

export class WorkspaceCurator extends TransactionalWriter {
  /**
   * `hidden` 决定"看不见的目录"对外形态：
   * - `forbidden`（默认，`/ws/*` 新端点）：403，与"不存在"同形；
   * - `notFound`（旧 `/document-folders` 端点）：保留既有 404 契约。
   */
  constructor(
    db: Db,
    userId: number,
    entryPoint: string,
    readonly hidden: 'forbidden' | 'notFound' = 'forbidden',
  ) {
    super(db, userId, entryPoint);
  }

  private hiddenError(message = '文件夹不存在') {
    return this.hidden === 'notFound' ? AppError.notFound(message) : AppError.forbidden();
  }

  private visibleFolder(folderId: number): FolderRow {
    const row = this.db
      .prepare('SELECT id, parentId, name, scope, ownerUserId, project_id FROM document_folders WHERE id = $1')
      .get(folderId) as FolderRow | undefined;
    if (!row) throw this.hiddenError();
    if (!this.seesFolder(row)) throw this.hiddenError();
    return row;
  }

  /**
   * 普通 Home 文件最后一份位置移动时，管理归属也随之迁移。
   *
   * 只处理普通文档；原/新目录必须属于同一账号的 Home。迁移前后逐个比较
   * 所有在旧/新目录链或对象显式授权中出现的主体的读、编辑、生命周期权限；
   * 任一差异都抛错，让调用方所在的单件/整批事务一起回滚。
   */
  private moveManagedAnchorForLastDocumentRef(input: {
    documentId: number;
    sourceFolderId: number;
    targetFolderId: number;
  }): { moved: boolean; reason?: string } {
    const document = this.db.prepare(
      'SELECT id, scope, ownerUserId FROM documents WHERE id = $1',
    ).get(input.documentId) as
      | { id: number; scope: string; ownerUserId: number | null }
      | undefined;
    if (!document || document.scope !== 'home' || Number(document.ownerUserId) !== this.userId) {
      return { moved: false, reason: 'not_same_owner_home_document' };
    }

    const source = this.visibleFolder(input.sourceFolderId);
    const target = this.visibleFolder(input.targetFolderId);
    if (source.scope !== 'home' || target.scope !== 'home'
      || Number(source.ownerUserId) !== this.userId || Number(target.ownerUserId) !== this.userId) {
      return { moved: false, reason: 'not_same_owner_home_folder' };
    }
    // 「新建物料」与 Home 根是系统目录；普通文件的目标只允许普通目录或 Home 根。
    if (systemFolderOf(this.db, this.userId, HOME_INBOX_KEY) === input.targetFolderId) {
      return { moved: false, reason: 'target_is_system_inbox' };
    }
    const sourceSystem = this.db.prepare(
      'SELECT system_key FROM ws_system_folder WHERE user_id = $1 AND folder_id = $2',
    ).get(this.userId, input.sourceFolderId) as { system_key: string } | undefined;
    if (sourceSystem) return { moved: false, reason: 'source_is_system_folder' };

    const anchor = this.db.prepare(
      `SELECT project_id, managed_folder_id FROM ws_object_owner
        WHERE object_type = 'document' AND object_id = $1`,
    ).get(input.documentId) as { project_id: number | null; managed_folder_id: number | null } | undefined;
    if (!anchor || anchor.project_id !== null || Number(anchor.managed_folder_id) !== input.sourceFolderId) {
      return { moved: false, reason: 'anchor_not_at_source' };
    }

    const refs = this.db.prepare(
      "SELECT id, folder_id FROM ws_folder_ref WHERE object_type = 'document' AND object_id = $1 ORDER BY id",
    ).all(input.documentId) as Array<{ id: number; folder_id: number }>;
    if (refs.length !== 1 || Number(refs[0].folder_id) !== input.targetFolderId) {
      return { moved: false, reason: 'not_last_reference_at_target' };
    }

    const ancestors = (folderId: number): number[] => {
      const result: number[] = [];
      const seen = new Set<number>();
      let cursor: number | null = folderId;
      while (cursor !== null && result.length < 256) {
        if (seen.has(cursor)) throw AppError.conflict('目录层级数据异常，已拒绝管理位置迁移');
        seen.add(cursor);
        result.push(cursor);
        const row = this.db.prepare('SELECT parentId FROM document_folders WHERE id = $1')
          .get(cursor) as { parentId: number | null } | undefined;
        cursor = row?.parentId === null || row === undefined ? null : Number(row.parentId);
      }
      if (cursor !== null) throw AppError.conflict('目录层级超过上限，已拒绝管理位置迁移');
      return result;
    };

    const chainIds = [...new Set([
      ...ancestors(input.sourceFolderId),
      ...ancestors(input.targetFolderId),
    ])];
    const subjectIds = new Set<number>([this.userId]);
    for (const folderId of chainIds) {
      const rows = this.db.prepare(
        'SELECT DISTINCT subject_user_id FROM ws_folder_grant WHERE folder_id = $1 AND revoked_at IS NULL',
      ).all(folderId) as Array<{ subject_user_id: number }>;
      for (const row of rows) subjectIds.add(Number(row.subject_user_id));
    }
    const objectSubjects = this.db.prepare(
      `SELECT DISTINCT subject_user_id FROM ws_object_grant
        WHERE object_type = 'document' AND object_id = $1 AND revoked_at IS NULL`,
    ).all(input.documentId) as Array<{ subject_user_id: number }>;
    for (const row of objectSubjects) subjectIds.add(Number(row.subject_user_id));

    const object = { objectType: 'document' as const, objectId: input.documentId, status: null };
    const authority = () => {
      const entries = new Map<number, string>();
      for (const subjectId of [...subjectIds].sort((a, b) => a - b)) {
        entries.set(subjectId, JSON.stringify({
          read: canReadDocument(this.db, { userId: subjectId }, object),
          edit: hasEditAuthority(this.db, { userId: subjectId }, object),
          lifecycle: hasLifecycleAuthority(this.db, { userId: subjectId }, object),
        }));
      }
      return entries;
    };
    const before = authority();
    const explicitBefore = this.db.prepare(
      `SELECT subject_user_id, perms, granted_at, revoked_at FROM ws_object_grant
        WHERE object_type = 'document' AND object_id = $1 ORDER BY subject_user_id, granted_at`,
    ).all(input.documentId);

    this.db.prepare(
      `UPDATE ws_object_owner SET managed_folder_id = $1
        WHERE object_type = 'document' AND object_id = $2 AND project_id IS NULL AND managed_folder_id = $3`,
    ).run(input.targetFolderId, input.documentId, input.sourceFolderId);

    for (const [subjectId, value] of before) {
      if (authority().get(subjectId) !== value) {
        throw AppError.conflict('管理位置迁移会改变受影响账号的实际权限，已拒绝并保持原位置');
      }
    }
    const explicitAfter = this.db.prepare(
      `SELECT subject_user_id, perms, granted_at, revoked_at FROM ws_object_grant
        WHERE object_type = 'document' AND object_id = $1 ORDER BY subject_user_id, granted_at`,
    ).all(input.documentId);
    if (JSON.stringify(explicitBefore) !== JSON.stringify(explicitAfter)) {
      throw AppError.conflict('管理位置迁移会改变显式对象授权，已拒绝并保持原位置');
    }
     
    this.db.prepare('UPDATE documents SET folderId = $1 WHERE id = $2').run(input.targetFolderId, input.documentId);

    audit(this.db, {
      entity_type: 'ws_object_owner',
      entity_id: input.documentId,
      action: 'anchor_moved',
      before_value: { object_type: 'document', project_id: null, managed_folder_id: input.sourceFolderId },
      after_value: {
        object_type: 'document',
        project_id: null,
        managed_folder_id: input.targetFolderId,
        original_folder_preserved: true,
        affected_subjects: [...subjectIds].sort((a, b) => a - b),
      },
      operator: this.actor(),
      entry_point: this.entryPoint,
      reason: '同一账号同一 Home 内最后一份普通文档位置移动，权限等价',
    });
    return { moved: true };
  }

  /**
   * 加引用：目录 view + create，对象 read；重复只报现有 ref_id。
   *
   * 拒绝形态统一：**对象不可读与对象不存在返回同一个 403**，
   * 否则"存在但无权"403、"不存在"400 会变成枚举侧信道。
   * 只有输入格式本身非法（`object_type` / `object_id` 不是合法值）才 400。
   */
  addRef(folderId: number, input: unknown) {
    const data = refAddInput.parse(input);

    return this.write(() => {
      this.assertSession();
      checkEpoch(this.db, data.acl_version);

      this.visibleFolder(folderId);
      if (!canCreateInFolder(this.db, { userId: this.userId }, folderId)) {
        throw AppError.forbidden('没有在该目录添加内容的权限');
      }

      const object = resolveObject(this.db, data.object_type, data.object_id);
      const readable = object && (object.objectType === 'document'
        ? canReadDocument(this.db, { userId: this.userId }, object)
        : canReadObject(this.db, { userId: this.userId }, object));
      if (!readable) {
        throw AppError.forbidden('对象不存在或无权访问');
      }

      const existing = this.db
        .prepare('SELECT id FROM ws_folder_ref WHERE folder_id = $1 AND object_type = $2 AND object_id = $3')
        .get(folderId, data.object_type, data.object_id) as { id: number } | undefined;
      if (existing) {
        return { ref_id: Number(existing.id), already_exists: true, folder_id: folderId, object_type: data.object_type, object_id: data.object_id, acl_version: aclEpoch(this.db) };
      }

      const at = now();
      const refId = Number(
        this.db
          .prepare(
            `INSERT INTO ws_folder_ref (folder_id, object_type, object_id, ref_origin, created_by, created_at, updated_at)
             VALUES ($1, $2, $3, 'referenced', $4, $5, $5)`,
          )
          .run(folderId, data.object_type, data.object_id, this.actor(), at).lastInsertRowid,
      );

      audit(this.db, {
        entity_type: 'ws_folder_ref',
        entity_id: refId,
        action: 'add_ref',
        after_value: { folder_id: folderId, object_type: data.object_type, object_id: data.object_id },
        operator: this.actor(),
        entry_point: this.entryPoint,
      });

      return { ref_id: refId, already_exists: false, folder_id: folderId, object_type: data.object_type, object_id: data.object_id, acl_version: aclEpoch(this.db) };
    });
  }

  /**
   * 移除引用的预览（只读）。
   *
   * 界面必须先拿到这个结果再弹窗：是"只移除位置"还是"最后一份、要不要连本体一起回收"，
   * 不能靠前端自己数——它看不到自己无权访问的目录里的引用。
   */
  removalPreview(folderId: number, refId: number): RefRemovalPreview {
    this.visibleFolder(folderId);
    if (!canRemoveFromFolder(this.db, { userId: this.userId }, folderId)) {
      throw AppError.forbidden('没有在该目录移除内容的权限');
    }
    const ref = this.refRow(folderId, refId);
    return this.previewOf(folderId, ref);
  }

  private refRow(folderId: number, refId: number) {
    const row = this.db
      .prepare('SELECT id, object_type, object_id, ref_origin FROM ws_folder_ref WHERE id = $1 AND folder_id = $2')
      .get(refId, folderId) as { id: number; object_type: ObjectType; object_id: number; ref_origin: string } | undefined;
    // 不属于该目录的引用与不存在同形
    if (!row) throw this.hiddenError('引用不存在或不可访问');
    return row;
  }

  private documentRow(id: number) {
    return this.db
      .prepare('SELECT id, name, fileName, fileSize, storedName, status, scope, ownerUserId FROM documents WHERE id = $1')
      .get(id) as { id: number; name: string; fileName: string; fileSize: number; storedName: string; status: string; scope: string; ownerUserId: number | null } | undefined;
  }

  /** 全 PLM 的位置数（**不过 ACL**）：这就是"含操作者不可见范围"的那一数 */
  private positionCount(objectType: ObjectType, objectId: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM ws_folder_ref WHERE object_type = $1 AND object_id = $2')
      .get(objectType, objectId) as { c: number };
    return Number(row.c);
  }

  /**
   * 物理文件的依赖：共用同一存储键的当前记录 + 历史提交快照。
   *
   * **不能因为"当前没有共用行"就判无依赖**：退回补件、替换或删除当前资料之后，
   * 历史快照仍需要那份内容。判据细节见 `dependencies.ts`。
   */
  private bodyDependencies(storedName: string): { shared: number; submissions: number } {
    return fileDependency(this.db, storedName);
  }

  private previewOf(folderId: number, ref: { id: number; object_type: ObjectType; object_id: number }): RefRemovalPreview {
    const total = this.positionCount(ref.object_type, ref.object_id);
    const other = Math.max(0, total - 1);
    const base = {
      ref_id: Number(ref.id),
      folder_id: folderId,
      object_type: ref.object_type,
      total_refs: total,
      other_refs: other,
      is_last: other === 0,
    };

    if (ref.object_type !== 'document') {
      const material = this.db.prepare('SELECT mat_name FROM md_material WHERE id = $1').get(ref.object_id) as { mat_name: string } | undefined;
      return {
        ...base,
        object_name: material?.mat_name ?? `物料 #${ref.object_id}`,
        policy: 'material-lifecycle',
        file: null,
        body: null,
        blockers: [],
      };
    }

    const doc = this.documentRow(ref.object_id);
    if (!doc) {
      // 历史遗留：文档记录已不存在，位置可以直接清掉（不再谈本体）
      return {
        ...base,
        object_name: `文档 #${ref.object_id}（记录已不存在）`,
        policy: 'document-body',
        file: null,
        body: null,
        blockers: [],
      };
    }

    const blockers: string[] = [];
    if (doc.status === '已发布') blockers.push('文档状态为「已发布」：请先作废，再移除最后一份引用');
    if (doc.status === '草稿' && doc.scope === 'library') {
      // 资料库里的草稿也可能被评审引用；不额外放宽，保持与已发布同一提醒
    }

    const allowed = hasGlobalPermission(this.db, this.userId, 'document.delete')
      && canReadDocument(this.db, { userId: this.userId }, { objectType: 'document', objectId: doc.id });
    const retained: string[] = [];
    if (other === 0) {
      const deps = this.bodyDependencies(String(doc.storedName));
      if (deps.shared > 0) retained.push(`与 ${deps.shared} 份版本资料共用同一个物理文件，删掉会让它们无法下载`);
      if (deps.submissions > 0) retained.push(`该内容出现在 ${deps.submissions} 次提交快照里，属于受控留存`);
    }

    return {
      ...base,
      object_name: doc.name,
      policy: 'document-body',
      file: { name: doc.fileName, bytes: Number(doc.fileSize), status: doc.status },
      body: {
        permission: 'document.delete',
        allowed,
        recyclable: allowed && blockers.length === 0 && retained.length === 0,
        retained_reasons: retained,
      },
      blockers,
    };
  }

  /**
   * 删引用。
   *
   * 三种结果，服务端自己判定，不靠界面自律：
   * 1. 还有其它位置 → **只删这一条位置**，对象/文件/锚点/其它位置都不动；
   * 2. 是最后一份，且对象是物料/BOM → 仍按现行生命周期处理，只删位置（移动引用不会删文件）；
   * 3. 是最后一份，对象是文档 → 必须带 `confirm`：
   *    - 无 `document.delete` → 403，位置原样保留；
   *    - 已发布未作废 → 409；
   *    - `keep-file` → 删位置与文档记录，保留服务器文件；
   *    - `recycle` → 删位置与文档记录，写一条回收记录，由调用方在事务**提交后**尝试删文件。
   *
   * 为什么文件删除放在事务外：磁盘不在事务里。先提交"记录已删 + 待回收"，
   * 再尝试 unlink，失败就把错误写回回收记录——这样失败可重试、状态可查，不会出现
   * "数据库回滚了但文件已经被删掉"这种更难收拾的中间态。
   */
  removeRef(folderId: number, refId: number, input: unknown) {
    const data = refRemovalInput.parse(input ?? {});

    return this.write(() => {
      this.assertSession();
      checkEpoch(this.db, data.acl_version);

      this.visibleFolder(folderId);
      if (!canRemoveFromFolder(this.db, { userId: this.userId }, folderId)) {
        throw AppError.forbidden('没有在该目录移除内容的权限');
      }

      const ref = this.refRow(folderId, refId);
      const preview = this.previewOf(folderId, ref);

      if (!preview.is_last) {
        this.db.prepare('DELETE FROM ws_folder_ref WHERE id = $1 AND folder_id = $2').run(refId, folderId);
        audit(this.db, {
          entity_type: 'ws_folder_ref',
          entity_id: refId,
          action: 'remove_ref',
          before_value: { folder_id: folderId, object_type: ref.object_type, object_id: ref.object_id, ref_origin: ref.ref_origin },
          after_value: { remaining_refs: preview.other_refs },
          operator: this.actor(),
          entry_point: this.entryPoint,
        });
        return {
          ref_id: refId, removed: true, action: 'position_removed' as const,
          folder_id: folderId, object_type: ref.object_type, object_id: ref.object_id,
          remaining_refs: preview.other_refs, policy: preview.policy,
          recycle: null, acl_version: aclEpoch(this.db),
        };
      }

      // 最后一份：物料/BOM 仍只清位置；文档才谈本体
      if (preview.policy === 'material-lifecycle' || preview.body === null) {
        this.db.prepare('DELETE FROM ws_folder_ref WHERE id = $1 AND folder_id = $2').run(refId, folderId);
        audit(this.db, {
          entity_type: 'ws_folder_ref',
          entity_id: refId,
          action: 'remove_ref',
          before_value: { folder_id: folderId, object_type: ref.object_type, object_id: ref.object_id, ref_origin: ref.ref_origin },
          after_value: { remaining_refs: 0, policy: preview.policy },
          operator: this.actor(),
          entry_point: this.entryPoint,
        });
        return {
          ref_id: refId, removed: true, action: 'position_removed' as const,
          folder_id: folderId, object_type: ref.object_type, object_id: ref.object_id,
          remaining_refs: 0, policy: preview.policy,
          recycle: null, acl_version: aclEpoch(this.db),
        };
      }

      if (preview.blockers.length > 0) {
        throw AppError.conflict(preview.blockers[0], preview.blockers.map((message) => ({ field: 'document', message })));
      }
      if (!preview.body.allowed) {
        throw AppError.forbidden('没有删除文件本体的权限（document.delete）：最后一份引用只能由具备该权限的账号移除');
      }
      if (!data.confirm) {
        throw AppError.conflict('这是最后一份引用：请确认是"移除并回收文件"还是"移除记录、保留文件"', [
          { field: 'confirm', message: `文件「${preview.file?.name ?? ''}」移除后，除本目录外没有任何位置能再打开它` },
        ]);
      }

      const doc = this.documentRow(ref.object_id)!;
      const keepFile = data.confirm === 'keep-file';
      const retainedReason = keepFile
        ? '操作者选择保留服务器文件'
        : (preview.body.retained_reasons.length > 0 ? preview.body.retained_reasons.join('；') : null);

      // 同对象的其它位置（理论上是 0，防御性清干净，避免留下指向已删文档的引用）
      this.db.prepare("DELETE FROM ws_folder_ref WHERE object_type = 'document' AND object_id = $1").run(doc.id);
      this.db.prepare('DELETE FROM documents WHERE id = $1').run(doc.id);
      this.db.prepare("DELETE FROM ws_object_owner WHERE object_type = 'document' AND object_id = $1").run(doc.id);
      this.db.prepare("DELETE FROM ws_object_grant WHERE object_type = 'document' AND object_id = $1").run(doc.id);

      const at = now();
      const recycleId = Number(this.db.prepare(`
        INSERT INTO ws_object_recycle
          (object_type, object_id, file_name, stored_name, file_size, status, attempts, retained_reason, operator, entry_point, created_at, updated_at)
        VALUES ('document', ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)
      `).run(doc.id, doc.fileName, doc.storedName, Number(doc.fileSize), retainedReason, this.actor(), this.entryPoint, at, at).lastInsertRowid);

      audit(this.db, {
        entity_type: 'document',
        entity_id: doc.id,
        action: 'recycle_last_ref',
        before_value: {
          folder_id: folderId, ref_id: refId, name: doc.name, file_name: doc.fileName,
          bytes: Number(doc.fileSize), status: doc.status, confirm: data.confirm,
        },
        after_value: { recycle_id: recycleId, retained_reason: retainedReason },
        operator: this.actor(),
        entry_point: this.entryPoint,
      });

      return {
        ref_id: refId, removed: true, action: 'document_deleted' as const,
        folder_id: folderId, object_type: ref.object_type, object_id: ref.object_id,
        remaining_refs: 0, policy: preview.policy,
        recycle: {
          id: recycleId,
          file_name: doc.fileName,
          file_size: Number(doc.fileSize),
          retained_reason: retainedReason,
          status: 'pending' as const,
        },
        acl_version: aclEpoch(this.db),
      };
    });
  }

  /**
   * 目录改名；`parentId` 有变化时转交 `moveFolder`（提交 B 实现）。
   */
  renameFolder(folderId: number, input: unknown) {
    const data = folderPatchInput.parse(input);

    if (data.parentId !== undefined) {
      return this.moveFolder(folderId, data.parentId ?? null, data.acl_version);
    }

    return this.write(() => {
      this.assertSession();
      checkEpoch(this.db, data.acl_version);

      const folder = this.visibleFolder(folderId);
      if (!canEditFolder(this.db, { userId: this.userId }, folderId)) {
        throw AppError.forbidden('没有修改该目录的权限');
      }
      if (data.name === undefined) {
        return { id: folderId, name: folder.name, parentId: folder.parentId, unchanged: true, acl_version: aclEpoch(this.db) };
      }

      try {
        this.db.prepare('UPDATE document_folders SET name = $1 WHERE id = $2').run(data.name, folderId);
      } catch (error) {
        if (String((error as Error).message).includes('UNIQUE')) throw AppError.conflict('同一目录下已存在同名文件夹');
        throw error;
      }
      audit(this.db, {
        entity_type: 'document_folder',
        entity_id: folderId,
        action: 'rename',
        before_value: { name: folder.name },
        after_value: { name: data.name },
        operator: this.actor(),
        entry_point: this.entryPoint,
      });

      return { id: folderId, name: data.name, parentId: folder.parentId, unchanged: false, acl_version: aclEpoch(this.db) };
    });
  }

  /**
   * 单条引用移动（P3-B）：保留 `ref_id`，只改它所在的目录。
   *
   * 需要：源目录 view+delete、对象 read、目标目录 view+create。
   * 目标已有同一 (type, object) → **skipped_duplicate**，源保留（不先删后判重）。
   * 同目录 → no-op。对象、文件、稳定管理锚点、显式对象授权**一概不动**。
   *
   * 说明：把引用移进别人看不到的目录**不是**分享授权——目标读者仍按对象权限过滤。
   */
  moveRef(sourceFolderId: number, refId: number, targetFolderId: number, input: unknown) {
    const data = epochOnlyInput.parse(input ?? {});
    return this.write(() => this.applyRefMove(sourceFolderId, refId, targetFolderId, data.acl_version));
  }

  /**
   * 旧 `PATCH /documents/:id/location` 的适配入口。
   *
   * 旧入口只有 `folderId`，没有 `ref_id`；这里按**唯一可解析**的引用适配：
   * 一个对象有且只有一条引用时才允许，多条要求调用方明确选择（返回冲突）。
   * 移动成功后同步 `documents.folderId`——它只是**兼容展示位置**，
   * 与被适配引用保持一致，不参与授权判定。
   */
  moveDocumentRef(input: { documentId: number; targetFolderId: number | null; documentScope: string; inboxFolderId: number | null }, aclVersion?: number) {
    return this.write(() => {
      this.assertSession();
      checkEpoch(this.db, aclVersion);

      const refs = this.db
        .prepare("SELECT id, folder_id FROM ws_folder_ref WHERE object_type = 'document' AND object_id = $1 ORDER BY id")
        .all(input.documentId) as Array<{ id: number; folder_id: number }>;
      if (refs.length === 0) throw AppError.conflict('该文件没有可移动的位置记录');
      if (refs.length > 1) throw AppError.conflict('该文件有多个位置，请指定具体位置后再移动');

      const target = input.targetFolderId ?? (input.documentScope === 'home' ? input.inboxFolderId : null);
      if (target === null) throw AppError.badRequest('公共文档必须选择目标目录；不会自动选择位置');

      const result = this.applyRefMove(Number(refs[0].folder_id), Number(refs[0].id), target, undefined);
      if (result.moved || result.unchanged) {
        this.db.prepare('UPDATE documents SET folderId = $1 WHERE id = $2').run(target, input.documentId);
      }
      return { ...result, document_id: input.documentId };
    });
  }

  /** Shared by single-reference and batch moves, inside the caller's write transaction.
   * Moving a reference across Home/library changes only its location, never ownership.
   * Batch writes its own summary audit; single-reference requests retain move_ref audit.
   */
  applyRefMove(sourceFolderId: number, refId: number, targetFolderId: number, aclVersion?: number, recordAudit = true) {
    {
      this.assertSession();
      checkEpoch(this.db, aclVersion);

      this.visibleFolder(sourceFolderId);
      const target = this.visibleFolder(targetFolderId);
      if (!canRemoveFromFolder(this.db, { userId: this.userId }, sourceFolderId)) {
        throw AppError.forbidden('没有在该目录移除内容的权限');
      }
      if (!canCreateInFolder(this.db, { userId: this.userId }, targetFolderId)) {
        throw AppError.forbidden('没有在该目录添加内容的权限');
      }
      if (target.scope === 'library' && effectiveFolderProject(this.db, targetFolderId) === null) {
        throw AppError.badRequest('目标目录尚未绑定项目，无法整理引用');
      }

      const ref = this.db
        .prepare('SELECT id, folder_id, object_type, object_id FROM ws_folder_ref WHERE id = $1')
        .get(refId) as { id: number; folder_id: number; object_type: string; object_id: number } | undefined;
      if (!ref) throw this.hiddenError('引用不存在或不可访问');

      const object = resolveObject(this.db, ref.object_type as ObjectType, Number(ref.object_id));
      // 文档按 Home 隔离优先判定；物料/BOM 走对象读。不存在与无权同形。
      const readable = object
        && (object.objectType === 'document'
          ? canReadDocument(this.db, { userId: this.userId }, object)
          : canReadObject(this.db, { userId: this.userId }, object));
      if (!readable) throw AppError.forbidden('对象不存在或无权访问');

      if (Number(ref.folder_id) === targetFolderId) {
        return { ref_id: refId, moved: false, skipped_duplicate: false, unchanged: true, source_folder_id: sourceFolderId, target_folder_id: targetFolderId, acl_version: aclEpoch(this.db) };
      }
      if (Number(ref.folder_id) !== sourceFolderId) throw this.hiddenError('引用不存在或不可访问');

      const duplicate = this.db
        .prepare('SELECT id FROM ws_folder_ref WHERE folder_id = $1 AND object_type = $2 AND object_id = $3')
        .get(targetFolderId, ref.object_type, ref.object_id) as { id: number } | undefined;
      if (duplicate) {
        // 剪切语义下的重复：源保留、目标不变，作为**非错误结果**返回
        return { ref_id: refId, moved: false, skipped_duplicate: true, existing_ref_id: Number(duplicate.id), source_folder_id: sourceFolderId, target_folder_id: targetFolderId, acl_version: aclEpoch(this.db) };
      }

      const at = now();
      this.db.prepare('UPDATE ws_folder_ref SET folder_id = $1, updated_at = $2 WHERE id = $3').run(targetFolderId, at, refId);
      const managedAnchor = ref.object_type === 'document'
        ? this.moveManagedAnchorForLastDocumentRef({
          documentId: Number(ref.object_id),
          sourceFolderId,
          targetFolderId,
        })
        : { moved: false };
      if (recordAudit) audit(this.db, {
        entity_type: 'ws_folder_ref',
        entity_id: refId,
        action: 'move_ref',
        before_value: { folder_id: sourceFolderId, object_type: ref.object_type, object_id: ref.object_id },
        after_value: { folder_id: targetFolderId },
        operator: this.actor(),
        entry_point: this.entryPoint,
      });

      return {
        ref_id: refId,
        moved: true,
        skipped_duplicate: false,
        source_folder_id: sourceFolderId,
        target_folder_id: targetFolderId,
        managed_anchor_moved: managedAnchor.moved,
        managed_anchor_reason: managedAnchor.reason,
        acl_version: aclEpoch(this.db),
      };
    }
  }

  /**
   * 只修复既有“引用已在新位置、管理锚点仍滞留旧普通夹”的数据。
   * 不扫描全库，不接受任意目标；目标只取自该文档当前唯一的位置引用。
   *
   * 页面上的“删除目录”会在旧空夹命中这组窄条件时复用同一事务步骤，
   * 因此普通工程师不需要手工调用接口。其它任何依赖都继续按通用规则拒绝。
   */
  repairManagedAnchorStuckAtEmptyFolder(sourceFolderId: number, documentId: number, input: unknown = {}) {
    const data = epochOnlyInput.parse(input ?? {});
    return this.write(() => {
      this.assertSession();
      checkEpoch(this.db, data.acl_version);
      return this.repairManagedAnchorStuckAtEmptyFolderTx(sourceFolderId, documentId);
    });
  }

  /**
   * 既有接口和“删除旧空夹”共用的窄事务步骤；调用方必须已经在 `write()` 中。
   *
   * “可证实”不是指当前看起来像旧数据，而是有四件互相咬合的事实：
   * 同一操作者的 `move_ref` 审计明确记录 source → target；当前全 PLM 唯一引用
   * 仍在 target；原上传审计仍在；管理位置仍停在空 source。任一缺失都拒绝，
   * 避免把普通空目录、多义旧数据或别人移动的数据猜测成本次整理。
   */
  private repairManagedAnchorStuckAtEmptyFolderTx(sourceFolderId: number, documentId: number) {
    const source = this.visibleFolder(sourceFolderId);
    if (source.scope !== 'home' || source.ownerUserId !== this.userId) {
      throw AppError.conflict('只能整理本人普通 Home 中的旧空目录');
    }
    if (!canRemoveFromFolder(this.db, { userId: this.userId }, sourceFolderId)) {
      throw AppError.forbidden('没有整理原目录的权限');
    }
    const document = this.db.prepare(
      'SELECT id, scope, ownerUserId FROM documents WHERE id = $1',
    ).get(documentId) as { id: number; scope: string; ownerUserId: number | null } | undefined;
    if (!document || document.scope !== 'home' || Number(document.ownerUserId) !== this.userId) {
      throw AppError.conflict('只能整理本人的普通 Home 文件');
    }

    let refs = this.db.prepare(
      "SELECT id, folder_id FROM ws_folder_ref WHERE object_type = 'document' AND object_id = $1 ORDER BY id",
    ).all(documentId) as Array<{ id: number; folder_id: number }>;

    /**
     * 旧候选启动时曾把 `documents.folderId` 再次投影成一条 legacy 引用。
     * 已经发生过该问题的库不能靠全局删 legacy 行修：那只会在启动后重犯，并可能误删人工多引用。
     * 普通“删除目录”入口在这里只尝试撤掉**当前旧目录中的那一条可证实投影**：
     * 该行必须是无创建者的 legacy、文档仍锚定此目录、另且仅有一处普通 Home 目标位置，
     * 原上传和同一操作者 source→target 的精确 move_ref 审计都在。
     * 任何一项不满足都保持原样，后续仍按通用依赖保护拒绝。
     */
    if (refs.length === 2) {
      const stale = refs.find((row) => Number(row.folder_id) === sourceFolderId);
      const current = refs.find((row) => Number(row.folder_id) !== sourceFolderId);
      if (stale && current) {
        const staleRow = this.db.prepare(
          `SELECT id, ref_origin, created_by FROM ws_folder_ref
            WHERE id = $1 AND folder_id = $2 AND object_type = 'document' AND object_id = $3`,
        ).get(stale.id, sourceFolderId, documentId) as
          | { id: number; ref_origin: string; created_by: string | null }
          | undefined;
        const anchor = this.db.prepare(
          `SELECT project_id, managed_folder_id FROM ws_object_owner
            WHERE object_type = 'document' AND object_id = $1`,
        ).get(documentId) as { project_id: number | null; managed_folder_id: number | null } | undefined;
        const target = this.db.prepare(
          'SELECT id, scope, ownerUserId, parentId FROM document_folders WHERE id = $1',
        ).get(current.folder_id) as
          | { id: number; scope: string; ownerUserId: number | null; parentId: number | null }
          | undefined;
        const targetSystem = target
          ? this.db.prepare(
            'SELECT system_key FROM ws_system_folder WHERE user_id = $1 AND folder_id = $2',
          ).get(this.userId, target.id)
          : null;
        const uploadAudit = this.db.prepare(
          `SELECT id FROM md_audit_log
            WHERE entity_type = 'document' AND entity_id = $1 AND action = 'create'
            ORDER BY id LIMIT 1`,
        ).get(documentId) as { id: number } | undefined;
        const moveAudits = this.db.prepare(
          `SELECT id, before_value, after_value, operator FROM md_audit_log
            WHERE entity_type = 'ws_folder_ref' AND entity_id = $1 AND action = 'move_ref'
            ORDER BY id DESC`,
        ).all(current.id) as Array<{
          id: number;
          before_value: string | null;
          after_value: string | null;
          operator: string | null;
        }>;
        const exactMove = moveAudits.find((row) => {
          try {
            const before = JSON.parse(row.before_value ?? '{}') as { folder_id?: unknown; object_id?: unknown };
            const after = JSON.parse(row.after_value ?? '{}') as { folder_id?: unknown };
            return row.operator === this.actor()
              && Number(before.folder_id) === sourceFolderId
              && Number(before.object_id) === documentId
              && Number(after.folder_id) === Number(current.folder_id);
          } catch {
            return false;
          }
        });

        if (staleRow?.ref_origin === 'legacy'
          && staleRow.created_by === null
          && anchor?.project_id === null
          && Number(anchor.managed_folder_id) === sourceFolderId
          && target?.scope === 'home'
          && Number(target.ownerUserId) === this.userId
          && !targetSystem
          && uploadAudit
          && exactMove
          && canCreateInFolder(this.db, { userId: this.userId }, target.id)) {
          this.db.prepare('DELETE FROM ws_folder_ref WHERE id = $1 AND folder_id = $2')
            .run(staleRow.id, sourceFolderId);
          audit(this.db, {
            entity_type: 'ws_folder_ref',
            entity_id: staleRow.id,
            action: 'discard_stale_legacy_projection',
            before_value: {
              folder_id: sourceFolderId,
              object_type: 'document',
              object_id: documentId,
              ref_origin: 'legacy',
              created_by: null,
            },
            after_value: {
              retained_reference_id: current.id,
              retained_folder_id: Number(current.folder_id),
              original_upload_audit_id: uploadAudit.id,
              exact_move_audit_id: exactMove.id,
              reason: 'startup_projection_of_stale_compat_folder',
            },
            operator: this.actor(),
            entry_point: this.entryPoint,
          });
          refs = [current];
        }
      }
    }

    if (refs.length !== 1) {
      throw AppError.conflict('该文件仍有其它真实位置或无法确证的旧位置；未自动整理，目录和引用均保留');
    }
    const refId = Number(refs[0].id);
    const targetFolderId = Number(refs[0].folder_id);
    const target = this.visibleFolder(targetFolderId);
    if (!canCreateInFolder(this.db, { userId: this.userId }, targetFolderId)) {
      throw AppError.forbidden('没有在新位置维护内容的权限');
    }

    const otherDependency = Boolean(
      this.db.prepare('SELECT 1 FROM document_folders WHERE parentId = $1 LIMIT 1').get(sourceFolderId)
      || this.db.prepare('SELECT 1 FROM ws_folder_ref WHERE folder_id = $1 LIMIT 1').get(sourceFolderId)
      || this.db.prepare('SELECT 1 FROM documents WHERE folderId = $1 AND id <> $2 LIMIT 1').get(sourceFolderId, documentId),
    );
    if (otherDependency) throw AppError.conflict('原目录仍有其他依赖，不能仅迁移本文件的管理位置');

    const uploadAudit = this.db.prepare(
      `SELECT 1 FROM md_audit_log
        WHERE entity_type = 'document' AND entity_id = $1 AND action = 'create'
        LIMIT 1`,
    ).get(documentId);
    if (!uploadAudit) throw AppError.conflict('缺少原上传记录，不能自动整理管理位置');

    const moveAudits = this.db.prepare(
      `SELECT before_value, after_value, operator FROM md_audit_log
        WHERE entity_type = 'ws_folder_ref' AND entity_id = $1 AND action = 'move_ref'
        ORDER BY id DESC LIMIT 20`,
    ).all(refId) as Array<{ before_value: string | null; after_value: string | null; operator: string | null }>;
    const provenMove = moveAudits.some((row) => {
      try {
        const before = JSON.parse(row.before_value ?? '{}') as { folder_id?: unknown };
        const after = JSON.parse(row.after_value ?? '{}') as { folder_id?: unknown };
        return row.operator === this.actor()
          && Number(before.folder_id) === sourceFolderId
          && Number(after.folder_id) === targetFolderId;
      } catch {
        return false;
      }
    });
    if (!provenMove) {
      throw AppError.conflict('无法证明这是同一账号此前剪切造成的单引用滞留；未自动迁移管理位置');
    }

    const result = this.moveManagedAnchorForLastDocumentRef({
      documentId,
      sourceFolderId,
      targetFolderId,
    });
    if (!result.moved) throw AppError.conflict(`不满足受控修复条件：${result.reason ?? 'unknown'}`);

    // documents.folderId 只是旧展示兼容列，与唯一位置同步，不参与授权。
    if (target.scope === 'home' && target.ownerUserId === this.userId) {
      this.db.prepare('UPDATE documents SET folderId = $1 WHERE id = $2').run(targetFolderId, documentId);
    }
    return {
      document_id: documentId,
      source_folder_id: sourceFolderId,
      target_folder_id: targetFolderId,
      managed_anchor_moved: true,
      acl_version: aclEpoch(this.db),
    };
  }

  /**
   * 目录移动（P3-B）：只支持**同域普通子树**。
   *
   * 允许：本人 Home 内、同一公共项目内。
   * 拒绝（都给通用说明，不暴露内部结构）：
   * - 项目初始化根、Home 根不能移动；
   * - 跨用户 Home、跨项目、Home↔资料库（会隐式改变 `ownerUserId`/`project_id`，属归属转移）；
   * - 移到自身或后代；
   * - 目标同层重名；
   * - **会改变授权结果**：逐层比较受影响主体在子树上的有效权限，任何差异即拒绝。
   *   这一条比"源 delete + 目标 create"严得多——只校验两个动作会让"借搬家扩权"通过。
   */
  moveFolder(folderId: number, targetParentId: number | null, aclVersion?: number) {
    return this.write(() => {
      this.assertSession();
      checkEpoch(this.db, aclVersion);
      return this.applyFolderMove(folderId, targetParentId);
    });
  }

  /**
   * 目录移动的**全部不变量**，供单项入口与批量剪切共用（P3 补正）。
   *
   * 与 `moveFolder` 的分工：这里**不**开会话校验、**不**校纪元、**不**自己开事务——
   * 由调用方在自己的写事务里调用。批量剪切因此与单项同一套判定，不再各写一份。
   *
   * 判定顺序（任一不过即整单/整批失败）：
   * 1. 源可见 → `folder.edit`；同父为幂等 no-op；
   * 2. 项目初始化根、Home 根、顶层目标一律拒绝；
   * 3. 目标可见；跨域（Home↔资料库）、跨用户 Home、跨项目一律拒绝；
   * 4. 目标不得是自身或后代（有界遍历）；
   * 5. 目标同层不得重名；
   * 6. **授权结果必须不变**：受影响主体在整棵子树上的有效权限逐目录比对。
   */
  applyFolderMove(folderId: number, targetParentId: number | null) {
    {
      const folder = this.visibleFolder(folderId);
      if (!canEditFolder(this.db, { userId: this.userId }, folderId)) {
        throw AppError.forbidden('没有修改该目录的权限');
      }
      if ((targetParentId ?? null) === folder.parentId) {
        return { id: folderId, name: folder.name, parentId: folder.parentId, unchanged: true, acl_version: aclEpoch(this.db) };
      }

      if (this.db.prepare('SELECT 1 FROM ws_project_init WHERE root_folder_id = $1').get(folderId)) {
        throw AppError.conflict('该目录是项目的根目录，不能移动');
      }
      if (folder.scope === 'home' && folder.parentId === null) {
        throw AppError.conflict('该目录是个人空间的根目录，不能移动');
      }
       
      const systemKey = this.db.prepare(
        'SELECT system_key FROM ws_system_folder WHERE user_id = $1 AND folder_id = $2',
      ).get(this.userId, folderId) as { system_key: string } | undefined;
      if (systemKey) {
        throw AppError.conflict(systemKey.system_key === 'home_inbox'
          ? '「新建物料」是系统收件目录，不能移动'
          : '「我的空间」是个人空间根目录，不能移动');
      }
      /**
       * 顶层目标：Home 允许移动回本人 Home 根（普通顶层目录可整理）；
       * 资料库没有唯一根，仍要求明确目标目录。
       */
      let resolvedTarget = targetParentId;
      if (resolvedTarget === null) {
        if (folder.scope !== 'home') {
          throw AppError.conflict('不支持移动到顶层；请选择一个已有目录作为目标');
        }
        resolvedTarget = ensureHomeFolder(this.db, this.userId, now());
        if (!canCreateInFolder(this.db, { userId: this.userId }, resolvedTarget)) {
          throw AppError.forbidden('没有在个人空间根目录新建内容的权限');
        }
      }
      const targetParentIdFinal = resolvedTarget;

      const target = this.visibleFolder(targetParentIdFinal);
      if (target.scope !== folder.scope) {
        throw AppError.conflict('不支持在个人空间与资料库之间移动目录');
      }
      if (target.scope === 'home' && target.ownerUserId !== folder.ownerUserId) {
        throw AppError.conflict('不支持跨用户的个人空间移动');
      }
      if (target.scope === 'library') {
        const sourceProject = folder.project_id === null ? null : Number(folder.project_id);
        const targetProject = target.project_id === null ? null : Number(target.project_id);
        if (sourceProject === null || targetProject === null || sourceProject !== targetProject) {
          throw AppError.conflict('不支持跨项目移动目录；整目录归属转移属另一项管理能力');
        }
        if (!canCreateInFolder(this.db, { userId: this.userId }, targetParentIdFinal)) {
          throw AppError.forbidden('没有在目标目录新建内容的权限');
        }
      }

      // 目标不能是自身或后代
      let cursor: number | null = targetParentIdFinal;
      const seen = new Set<number>();
      while (cursor !== null) {
        if (cursor === folderId) throw AppError.conflict('不能把目录移动到自身或其后代之下');
        if (seen.has(cursor) || seen.size >= 256) throw AppError.conflict('目录层级异常');
        seen.add(cursor);
        const row = this.db.prepare('SELECT parentId FROM document_folders WHERE id = $1').get(cursor) as { parentId: number | null } | undefined;
        cursor = row?.parentId === null || row === undefined ? null : Number(row.parentId);
      }

      // 同层重名
      const sibling = this.db
        .prepare('SELECT id FROM document_folders WHERE parentId = $1 AND lower(name) = lower($2) AND id <> $3')
        .get(targetParentIdFinal, folder.name, folderId);
      if (sibling) throw AppError.conflict('目标目录下已存在同名目录，请先改名或选择其它目标');

      // 授权结果必须保持不变：逐层比较受影响主体
      const subtree: number[] = [];
      const queue: number[] = [folderId];
      while (queue.length) {
        const id = queue.shift() as number;
        if (subtree.includes(id)) throw AppError.conflict('目录层级异常');
        subtree.push(id);
        if (subtree.length > 2000) throw AppError.conflict('目录规模超出单次移动上限');
        for (const row of this.db.prepare('SELECT id FROM document_folders WHERE parentId = $1').all(id) as Array<{ id: number }>) {
          queue.push(Number(row.id));
        }
      }

      const subjects = new Set<number>();
      const collect = (ids: number[]) => {
        for (const id of ids) {
          for (const row of this.db.prepare('SELECT DISTINCT subject_user_id FROM ws_folder_grant WHERE folder_id = $1 AND revoked_at IS NULL').all(id) as Array<{ subject_user_id: number }>) {
            subjects.add(Number(row.subject_user_id));
          }
        }
      };
      collect(subtree);
      // 旧祖先链与新祖先链上的授权也可能影响继承结果
      const chain = (start: number | null) => {
        const ids: number[] = [];
        let cur = start;
        while (cur !== null) { ids.push(cur); const row = this.db.prepare('SELECT parentId FROM document_folders WHERE id = $1').get(cur) as { parentId: number | null } | undefined; cur = row?.parentId ?? null; }
        return ids;
      };
      collect(chain(folder.parentId));
      collect(chain(targetParentIdFinal));

      const before = new Map<string, Set<string>>();
      for (const subject of subjects) {
        for (const id of subtree) before.set(`${subject}:${id}`, folderPerms(this.db, { userId: subject }, id));
      }

      this.db.prepare('UPDATE document_folders SET parentId = $1 WHERE id = $2').run(targetParentIdFinal, folderId);

      const changed: string[] = [];
      for (const subject of subjects) {
        for (const id of subtree) {
          const old = before.get(`${subject}:${id}`) ?? new Set<string>();
          const now2 = folderPerms(this.db, { userId: subject }, id);
          const diff = new Set<string>([...old, ...now2]);
          for (const perm of diff) if (old.has(perm) !== now2.has(perm)) changed.push(`${subject}:${id}:${perm}`);
        }
      }
      if (changed.length) {
        // 授权结果变了就不许搬——事务回滚，给通用说明（不透露是谁的哪项权限）
        throw AppError.conflict('移动会改变目录的授权结果，已拒绝；请先调整目标目录的授权再移动');
      }

      audit(this.db, {
        entity_type: 'document_folder',
        entity_id: folderId,
        action: 'move',
        before_value: { parentId: folder.parentId },
        after_value: { parentId: targetParentId },
        operator: this.actor(),
        entry_point: this.entryPoint,
      });

      return { id: folderId, name: folder.name, parentId: targetParentId, unchanged: false, moved: true, acl_version: aclEpoch(this.db) };
    }
  }

  /**
   * 删除空目录。
   *
   * 依赖判断在事务内做，但**对外只回通用提示**：
   * "目录仍有内容或依赖，不能删除"。
   * 不报子目录/引用/文档/锚点数量——数量本身就是"这里还有你看不见的东西"的泄露。
   */
  deleteFolder(folderId: number, input: unknown = {}) {
    const data = epochOnlyInput.parse(input ?? {});

    return this.write(() => {
      this.assertSession();
      checkEpoch(this.db, data.acl_version);

      const folder = this.visibleFolder(folderId);
      if (!canRemoveFromFolder(this.db, { userId: this.userId }, folderId)) {
        throw AppError.forbidden('没有删除该目录的权限');
      }

      if (this.db.prepare('SELECT 1 FROM ws_project_init WHERE root_folder_id = $1').get(folderId)) {
        throw AppError.conflict('该目录是项目的根目录，不能删除');
      }
      if (folder.scope === 'home' && folder.parentId === null) {
        throw AppError.conflict('该目录是个人空间的根目录，不能删除');
      }
      const systemKey = this.db.prepare(
        'SELECT system_key FROM ws_system_folder WHERE user_id = $1 AND folder_id = $2',
      ).get(this.userId, folderId) as { system_key: string } | undefined;
      if (systemKey) {
        throw AppError.conflict(systemKey.system_key === 'home_inbox'
          ? '「新建物料」是系统收件目录，不能删除'
          : '「我的空间」是个人空间根目录，不能删除');
      }

      const anchors = this.db.prepare(
        'SELECT object_type, object_id FROM ws_object_owner WHERE managed_folder_id = $1 ORDER BY object_type, object_id',
      ).all(folderId) as Array<{ object_type: string; object_id: number }>;
      const candidateDocumentId = anchors.length === 1 && anchors[0].object_type === 'document'
        ? Number(anchors[0].object_id)
        : null;
      let hasNonAnchorDependency = Boolean(
        this.db.prepare('SELECT 1 FROM document_folders WHERE parentId = $1 LIMIT 1').get(folderId)
        || this.db.prepare('SELECT 1 FROM ws_folder_ref WHERE folder_id = $1 LIMIT 1').get(folderId)
        || (candidateDocumentId === null
          ? this.db.prepare('SELECT 1 FROM documents WHERE folderId = $1 LIMIT 1').get(folderId)
          : this.db.prepare('SELECT 1 FROM documents WHERE folderId = $1 AND id <> $2 LIMIT 1').get(folderId, candidateDocumentId)),
      );
      // 页面上的普通“删除目录”就是旧数据修复入口。只在无其它内容、唯一普通文档
      // 锚点、且有同一操作者精确移动审计时走窄修复；一旦多义立即安全拒绝。
      // 旧候选启动留下的 legacy 旧位置行也走同一普通入口；窄事务先做逐行证据校验，
       
      if (candidateDocumentId !== null) {
        this.repairManagedAnchorStuckAtEmptyFolderTx(folderId, candidateDocumentId);
        // 窄修复可能撤掉唯一一条启动投影及旧锚点；依赖必须在修复后重新读取。
        hasNonAnchorDependency = Boolean(
          this.db.prepare('SELECT 1 FROM document_folders WHERE parentId = $1 LIMIT 1').get(folderId)
          || this.db.prepare('SELECT 1 FROM ws_folder_ref WHERE folder_id = $1 LIMIT 1').get(folderId)
          || this.db.prepare('SELECT 1 FROM documents WHERE folderId = $1 AND id <> $2 LIMIT 1')
            .get(folderId, candidateDocumentId),
        );
      }
      const hasDependency = Boolean(
        hasNonAnchorDependency
        || this.db.prepare('SELECT 1 FROM ws_object_owner WHERE managed_folder_id = $1 LIMIT 1').get(folderId),
      );
      if (hasDependency) throw AppError.conflict('目录仍有内容或依赖，不能删除');

      this.db.prepare('DELETE FROM document_folders WHERE id = $1').run(folderId);
      audit(this.db, {
        entity_type: 'document_folder',
        entity_id: folderId,
        action: 'delete',
        before_value: { name: folder.name, parentId: folder.parentId, scope: folder.scope },
        operator: this.actor(),
        entry_point: this.entryPoint,
      });

      return { id: folderId, deleted: true, acl_version: aclEpoch(this.db) };
    });
  }
}
