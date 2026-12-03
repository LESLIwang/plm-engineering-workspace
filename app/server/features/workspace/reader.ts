import { canBrowsePublicLibrary } from './library-policy';
import { fileRoleCode, mayReadOriginal } from '../documents/file-policy';
import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { supportsIdentityModel } from '../material-md/identity-guard';
import { tableColumns } from '../../core/db/introspect';
import { ensureHomeInboxFolder } from './writer';
import { canAppendDocumentVersion, canEditContent, canReadDocument, canViewFolder, effectiveFolderProject, folderPerms, hasLifecycleAuthority, type AclObject, type ObjectType } from './acl';
import { aclEpoch, collectSubtree } from './grants';
import { resolveObject } from './service';
import { maintainerDraftNavigation } from './material-visibility';

 

/** 单次扫描的硬上限：超过说明目录规模异常，宁可报错也不做无界遍历 */
const MAX_SCAN_ITEMS = 2000;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;

export const listFoldersQuery = z.object({
  scope: z.enum(['home', 'library']),
  parent_id: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  offset: z.coerce.number().int().min(0).default(0),
}).strict();

/**
 * 目录搜索（UX-S2）：服务端按授权过滤，**不是"只搜已加载"**。
 *
 * 返回：可见命中 + **可见祖先**（用于前端展开定位）+ 由可见祖先拼出的路径。
 * 不可见目录既不出现在结果里，也不会出现在别人的路径里（路径在第一个不可见祖先处截断）。
 */
export const searchFoldersQuery = z.object({
  scope: z.enum(['home', 'library']),
  q: z.string().trim().min(1).max(80),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  offset: z.coerce.number().int().min(0).max(1000).default(0),
}).strict();

export const listRefsQuery = z.object({
  object_type: z.enum(['document', 'material', 'bom']).optional(),
  /**
   * 页面所处范围（可选）。传了就强制校验目录属于该范围：
   * Home 页面不能借一条目录 id 读到公共资料库的内容（反之亦然）——
   * 这是"作用域串台"的服务端兜底，不依赖前端自觉。
   */
  scope: z.enum(['home', 'library']).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  offset: z.coerce.number().int().min(0).default(0),
}).strict();

export type FolderNode = {
  folder_id: number;
  name: string;
  scope: string;
   
  display_parent_id: number | null;
  /** 是否存在**可见**的子目录（不可见的子目录不体现在这里） */
  has_children: boolean;
   
  capabilities: string[];
  /** 有效归属项目（沿父链找到的第一个绑定）；Home 恒为 null。只读派生，不参与判定 */
  project_id: number | null;
   
  system_key: 'home_root' | 'home_inbox' | null;
};

type FolderRow = { id: number; name: string; parentId: number | null; scope: string; ownerUserId: number | null };

/**
 * 文档展示元数据。
 *
 * 只包含"人眼看列表需要的列"，不含存储路径、存储文件名等实现细节。
 * 读不到的对象在上一层就被过滤掉了，这里不再做第二次判定。
 */
export type DocumentMeta = {
  version: string;
  document_type?: string;
  can_download_original?: boolean;
  original_class?: string;
  file_name: string;
  file_size: number;
  mime_type: string;
  owner: string;
  created_at: string;
  family_id?: number;
  revision_no?: number;
  metadata_revision?: number;
};

export class WorkspaceReader {
  constructor(readonly db: Db, readonly userId: number) {}

  private folderRow(folderId: number): FolderRow {
    const row = this.db
      .prepare('SELECT id, name, parentId, scope, ownerUserId FROM document_folders WHERE id = $1')
      .get(folderId) as FolderRow | undefined;
    // 不存在与无权同形态：不区分，避免用这个端点探测目录是否存在
    if (!row) throw AppError.forbidden();
    return row;
  }

  /**
   * 可见性：
   * - **Home**：只认 `scope='home' AND ownerUserId=本人`。管理员也不能借 scope 参数看别人的 Home。
   * - **资料库**：`folder.view`（未绑定目录看显式授权链，已绑定目录叠加项目成员资格）。
   */
  private canSee(row: FolderRow): boolean {
    if (row.scope === 'home') return row.ownerUserId === this.userId;
    return canViewFolder(this.db, { userId: this.userId }, row.id);
  }

  /**
   * 取出本范围内**可见**的目录集合。
   *
   * 一次取全量再逐条判定，是为了同时解决两件事：
   * - 祖先不可见的可见节点要作为"展示根"出现（否则它永远遍历不到）；
   * - `has_children` 只能是"可见子目录存在"，不能拿不可见子目录充数。
   */
  private visibleFolders(scope: 'home' | 'library'): Map<number, FolderRow> {
    if (scope === 'library' && !canBrowsePublicLibrary(this.db,this.userId)) throw AppError.forbidden('该岗位使用 Home 和物料库');
    const rows = (scope === 'home'
      ? this.db
          .prepare(
            `SELECT id, name, parentId, scope, ownerUserId FROM document_folders
              WHERE scope = 'home' AND ownerUserId = $1 ORDER BY lower(name), id LIMIT $2`,
          )
          .all(this.userId, MAX_SCAN_ITEMS + 1)
      : this.db
          .prepare(
            `SELECT id, name, parentId, scope, ownerUserId FROM document_folders
              WHERE scope = 'library' ORDER BY lower(name), id LIMIT $1`,
          )
          .all(MAX_SCAN_ITEMS + 1)) as FolderRow[];

    if (rows.length > MAX_SCAN_ITEMS) {
      // 不静默截断：截断会让 total 与实际可见条数不一致
      throw AppError.conflict(`该范围内目录超过 ${MAX_SCAN_ITEMS} 个，暂不支持一次读取，请按父目录分批`);
    }

    const visible = new Map<number, FolderRow>();
    for (const row of rows) if (this.canSee(row)) visible.set(row.id, row);
    return visible;
  }

  private capabilities(row: FolderRow): string[] {
    // 能力直接来自内核的有效权限集合，本层不另立规则
    return [...folderPerms(this.db, { userId: this.userId }, row.id)].sort();
  }

  /**
   * 本页目录里属于**当前账号**的系统目录标识。
   *
   * 表可能还没建（旧库、只读测试）：查不到就当没有，读取层不建表、不写入。
   */
  private systemKeyMap(ids: number[]): Map<number, string> {
    if (ids.length === 0) return new Map();
    const exists = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ws_system_folder'").get();
    if (!exists) return new Map();
    const placeholders = ids.map((_, index) => `$${index + 2}`).join(',');
    const rows = this.db.prepare(
      `SELECT folder_id, system_key FROM ws_system_folder WHERE user_id = $1 AND folder_id IN (${placeholders})`,
    ).all(this.userId, ...ids) as Array<{ folder_id: number; system_key: string }>;
    return new Map(rows.map((row) => [Number(row.folder_id), String(row.system_key)]));
  }

   
  searchFolders(input: z.infer<typeof searchFoldersQuery>) {
    const like = `%${input.q.toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const rows = this.db.prepare(
      `SELECT id, name, parentId FROM document_folders
        WHERE scope = $1 AND lower(name) LIKE $2 ESCAPE '\\'
        ORDER BY lower(name), id`,
    ).all(input.scope, like) as Array<{ id: number; name: string; parentId: number | null }>;
    const visible = rows.filter((row) => canViewFolder(this.db, { userId: this.userId }, Number(row.id)));
    const page = visible.slice(input.offset, input.offset + input.limit);
    const items = page.map((row) => {
      const ancestors: Array<{ id: number; name: string }> = [];
      const seen = new Set<number>([Number(row.id)]);
      let parentId = row.parentId;
      let guard = 0;
      while (parentId !== null && guard < 32) {
        guard += 1;
        if (seen.has(parentId)) break;
        const parent = this.db.prepare('SELECT id, name, parentId FROM document_folders WHERE id = $1')
          .get(parentId) as { id: number; name: string; parentId: number | null } | undefined;
        if (!parent) break;
        // 祖先也必须可见：不可见即截断，绝不把别人的目录名拼进路径
        if (!canViewFolder(this.db, { userId: this.userId }, Number(parent.id))) break;
        seen.add(Number(parent.id));
        ancestors.unshift({ id: Number(parent.id), name: String(parent.name) });
        parentId = parent.parentId;
      }
      return {
        folder_id: Number(row.id),
        name: String(row.name),
        ancestors,
        path: [...ancestors.map((item) => item.name), String(row.name)].join(' / '),
      };
    });
    return { items, total: visible.length, limit: input.limit, offset: input.offset, query: input.q };
  }

  listFolders(input: z.infer<typeof listFoldersQuery>) {
     
    if (input.scope === 'home' && input.parent_id === undefined) {
      try { ensureHomeInboxFolder(this.db, this.userId, new Date().toISOString()); }
      catch { /* 并发/磁盘异常：读取照常进行，下一次进入再补 */ }
    }
    if (input.parent_id !== undefined) {
      const parent = this.folderRow(input.parent_id);
      // 范围不同与"看不见"分开报：范围不同要告诉用户去哪个页签，而不是一句"没权限"
      if (parent.scope !== input.scope) {
        throw AppError.forbidden(input.scope === 'home'
          ? '该位置属于公共资料库，不在个人空间范围内；请切到「资料库」页签打开'
          : '该位置属于个人空间，不在公共资料库范围内；请切到「Home」页签打开');
      }
      if (!this.canSee(parent)) throw AppError.forbidden();
    }

    const visible = this.visibleFolders(input.scope);
    const childCount = new Map<number, number>();
    for (const row of visible.values()) {
      if (row.parentId === null) continue;
      childCount.set(row.parentId, (childCount.get(row.parentId) ?? 0) + 1);
    }

    const level = [...visible.values()].filter((row) => {
      if (input.parent_id !== undefined) return row.parentId === input.parent_id;
      return row.parentId === null || !visible.has(row.parentId);
    });

    const page = level.slice(input.offset, input.offset + input.limit);
    const systemKeys = this.systemKeyMap(page.map((row) => row.id));
    const items: FolderNode[] = page.map((row) => ({
      folder_id: row.id,
      name: row.name,
      scope: row.scope,
      display_parent_id: row.parentId !== null && visible.has(row.parentId) ? row.parentId : null,
      has_children: (childCount.get(row.id) ?? 0) > 0,
      capabilities: this.capabilities(row),
      // 只读派生字段：该目录**有效**归属的项目（沿父链找到的第一个绑定）。
      // 授权界面据此判断"是不是已绑定项目的公共目录"；Home 恒为 null。
       
      project_id: row.scope === 'library' ? effectiveFolderProject(this.db, row.id) : null,
      // 系统目录只返回**本人**的登记；别人的登记即使存在也不会出现在这里
      system_key: (systemKeys.get(row.id) as 'home_root' | 'home_inbox' | undefined) ?? null,
    }));

    return {
      scope: input.scope,
      parent_id: input.parent_id ?? null,
      items,
      total: level.length,
      offset: input.offset,
      limit: input.limit,
      acl_version: aclEpoch(this.db),
    };
  }

  /**
   * 目录下的引用位置 + 对象身份。
   *
   * `ref_id` 是**位置**，`object_id` 是**对象**，两者分开命名：
   * 同一对象放在两个目录里会有两个 ref_id、同一个 object_id。
   * 不同对象域即使数字相同也不是同一个对象——`object_type` 必带，映射按域分别解析。
   */
  listRefs(folderId: number, input: z.infer<typeof listRefsQuery>) {
    const folder = this.folderRow(folderId);
    // 先目录可见：连目录都看不见时，不返回任何"这里有几个东西"的信息
    if (!this.canSee(folder)) throw AppError.forbidden();
    // 范围守卫：Home 只读 home 目录，公共资料库只读 library 目录
    if (input.scope && folder.scope !== input.scope) {
      throw AppError.forbidden(input.scope === 'home'
        ? '该位置属于公共资料库，不在个人空间范围内；请切到「资料库」页签打开'
        : '该位置属于个人空间，不在公共资料库范围内；请切到「Home」页签打开');
    }

    const rows = (input.object_type
      ? this.db
          .prepare(
            `SELECT id, object_type, object_id FROM ws_folder_ref
              WHERE folder_id = $1 AND object_type = $2 ORDER BY id LIMIT $3`,
          )
          .all(folderId, input.object_type, MAX_SCAN_ITEMS + 1)
      : this.db
          .prepare('SELECT id, object_type, object_id FROM ws_folder_ref WHERE folder_id = $1 ORDER BY id LIMIT $2')
          .all(folderId, MAX_SCAN_ITEMS + 1)) as Array<{ id: number; object_type: string; object_id: number }>;

    if (rows.length > MAX_SCAN_ITEMS) {
      throw AppError.conflict(`该目录引用超过 ${MAX_SCAN_ITEMS} 条，请按 object_type 分批读取`);
    }

    const visible: Array<{
      ref_id: number;
      object_type: ObjectType;
      object_id: number;
      name: string;
      code: string | null;
      status: string | null;
      capabilities: string[];
      /** 物料的身份模型：stable_v1 表示新模型对象（B3D 前端据此打开新详情，不进旧状态机） */
      identity?: 'stable_v1' | 'legacy';
      /** 物料的版本上下文（08）：名称＋永久号/版号统一显示；仅对已判可读的行填充 */
      material?: { revision_id: number | null; version: string | null; status: string; maturity: string | null };
      /** 展示用元数据（只取自**已通过可读判定**的对象）；清单无此字段 */
      meta?: DocumentMeta;
       
      navigation_only?: true;
      navigation?: {
        kind: 'current-draft';
        material_id: number;
        revision_id: number;
        revision_label: string | null;
        home_folder_id: number;
        why: 'maintainer-home-ref';
        read_scope: 'draft-structure';
      };
    }> = [];

    for (const row of rows) {
      // 未解析的映射直接过滤：不猜、不按相同数字当同一对象、不返回占位名
      const obj = resolveObject(this.db, row.object_type as ObjectType, Number(row.object_id));
      if (!obj) continue;
      if (!this.canRead(obj)) {
        const nav = this.maintainerHomeNavigation(folder, obj);
        if (!nav) continue;
        visible.push({
          ref_id: Number(row.id),
          object_type: obj.objectType,
          object_id: obj.objectId,
          name: obj.name,
          code: obj.code,
          status: obj.status ?? null,
          // 只导航：能力为空，避免前端据此出现编辑/导出/生命周期入口
          capabilities: [],
          navigation_only: true,
          navigation: nav,
        });
        continue;
      }
      visible.push({
        ref_id: Number(row.id),
        object_type: obj.objectType,
        object_id: obj.objectId,
        name: obj.name,
        code: obj.code,
        status: obj.status ?? null,
        // 对象能力独立判定，两个能力**不是一回事**：
        // - `content.edit`：普通内容编辑，受状态白名单约束（已发布/已作废不可改）；
        // - `object.lifecycle`：发布/作废这类生命周期动作，只看有没有编辑权，**不看状态**。
        //   少了它，前端会把"已发布文件的作废"当成没权限——而服务端 transition 是允许的。
        capabilities: [
          'object.read',
          ...(this.canEdit(obj) ? ['content.edit'] : []),
          ...(obj.objectType === 'document' && this.canCreateVersion(obj, folderId) ? ['version.create'] : []),
          ...(this.canLifecycle(obj) ? ['object.lifecycle'] : []),
        ],
      });
    }

    const page = visible.slice(input.offset, input.offset + input.limit);

    /**
     * 新模型物料的展示身份（B3D）：
     *  - **stable_v1**：`mat_code` 恒空，列表里的编号显示**永久 PLM 号**（`plm_no`），并带 `identity`；
     *  - **legacy**：仍显示原 `mat_code`，一个字段都不改（不做"全局拿 plm_no 替换 ERP 码"）；
     *  - **v16 库**（无 `identity_model` 列）：整段不执行，旧库行为零变化。
     *
     * 只在**已判过可读**的这一页里查，所以不会因为多查一张表而泄露不可见对象。
     */
    const materialIds = page.filter((item) => item.object_type === 'material').map((item) => item.object_id);
    if (materialIds.length && supportsIdentityModel(this.db)) {
      const placeholders = materialIds.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT id, identity_model, plm_no FROM md_material WHERE id IN (${placeholders})`)
        .all(...materialIds) as Array<{ id: number; identity_model: string; plm_no: string | null }>;
      const byId = new Map(rows.map((row) => [Number(row.id), row]));
      for (const item of page) {
        if (item.object_type !== 'material') continue;
        const row = byId.get(item.object_id);
        if (!row) continue;
        const identity = row.identity_model === 'stable_v1' ? 'stable_v1' : 'legacy';
        item.identity = identity;
        if (identity === 'stable_v1' && row.plm_no) item.code = row.plm_no;
      }
    }

    /**
     * 物料的版本上下文（08）：
     * 列表要把"名称＋永久号/版号"显示成同一件事，前端不能停在一个孤零零的「—」。
     * 取的是**当前版本**（草稿优先、其次在审、再退回已发布），和物料文件夹打开时看到的那一版一致；
     * 与上面同一原则：只在**已经判过可读**的这一页里查，不扩大可见范围。
     */
    // v16 库没有 identity_model / maturity 列：这段整体跳过，旧库行为零变化
    const canShowMaterialVersion = materialIds.length > 0
      && supportsIdentityModel(this.db)
      && tableColumns(this.db, 'md_material_revision').includes('maturity');
    if (canShowMaterialVersion) {
      const placeholders = materialIds.map(() => '?').join(',');
      const rows = this.db
        .prepare(`
          SELECT m.id AS material_id, r.id AS revision_id, r.revision_label, r.status, r.maturity
            FROM md_material m
            LEFT JOIN md_material_revision r ON r.id = (
              SELECT id FROM md_material_revision
               WHERE material_id = m.id AND status IN ('draft','frozen','published')
               ORDER BY CASE status WHEN 'draft' THEN 0 WHEN 'frozen' THEN 1 ELSE 2 END, revision_seq DESC
               LIMIT 1
            )
           WHERE m.id IN (${placeholders})
        `)
        .all(...materialIds) as Array<{ material_id: number; revision_id: number | null; revision_label: string | null; status: string | null; maturity: string | null }>;
      const byId = new Map(rows.map((row) => [Number(row.material_id), row]));
      for (const item of page) {
        if (item.object_type !== 'material') continue;
        const row = byId.get(item.object_id);
        if (!row || row.status === null) continue;
        item.material = {
          revision_id: row.revision_id === null ? null : Number(row.revision_id),
          version: row.revision_label === null ? null : String(row.revision_label),
          status: String(row.status),
          maturity: row.maturity === null ? null : String(row.maturity),
        };
      }
    }

     
    // 因此不会因为多了这几列而泄露任何不可见对象。
    const documentIds = page.filter((item) => item.object_type === 'document').map((item) => item.object_id);
    if (documentIds.length) {
      const placeholders = documentIds.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT d.id, d.version, d.documentType, d.originalClass, d.fileName, d.fileSize, d.mimeType, d.owner, d.createdAt,
                         h.family_id, h.revision_no, h.metadata_version
                    FROM documents d
                    LEFT JOIN document_version_history h ON h.document_id = d.id
                   WHERE d.id IN (${placeholders})`)
        .all(...documentIds) as Array<{
          id: number; version: string; documentType: string; originalClass: 'ordinary'|'rd'|'unclassified'; fileName: string; fileSize: number; mimeType: string;
          owner: string; createdAt: string; family_id: number | null; revision_no: number | null;
          metadata_version: number | null;
        }>;
      const byId = new Map(rows.map((row) => [Number(row.id), row]));
      const fileRole = fileRoleCode(this.db, this.userId);
      for (const item of page) {
        const row = byId.get(item.object_id);
        if (!row) continue;
        item.meta = {
          version: row.version,
          can_download_original: mayReadOriginal(fileRole, row.originalClass),
          original_class: row.originalClass,
          document_type: row.documentType,
          file_name: row.fileName,
          file_size: Number(row.fileSize),
          mime_type: row.mimeType,
          owner: row.owner,
          created_at: row.createdAt,
          family_id: row.family_id === null ? undefined : Number(row.family_id),
          revision_no: row.revision_no === null ? undefined : Number(row.revision_no),
          metadata_revision: row.metadata_version === null ? undefined : Number(row.metadata_version),
        };
      }
    }

    return {
      folder_id: folderId,
      object_type: input.object_type ?? null,
      items: page,
      total: visible.length,
      offset: input.offset,
      limit: input.limit,
      acl_version: aclEpoch(this.db),
    };
  }

  /**
   * 本人 Home 里的“交接导航”：只在该位置确有引用、且本人有显式维护人记录并仍是当前维护人时返回。
   * `canSee` 已保证 home 目录属于本人；这里再显式校验一次，防止将来调用方变化导致串台。
   * 不新建/移动引用，去重仍由交接写入端的唯一约束负责。
   */
  private maintainerHomeNavigation(folder: FolderRow, obj: AclObject): {
    kind: 'current-draft';
    material_id: number;
    revision_id: number;
    revision_label: string | null;
    home_folder_id: number;
    why: 'maintainer-home-ref';
    read_scope: 'draft-structure';
  } | null {
    if (folder.scope !== 'home' || folder.ownerUserId !== this.userId) return null;
    if (obj.objectType !== 'material') return null;
    const draft = maintainerDraftNavigation(this.db, { userId: this.userId }, obj.objectId);
    if (!draft) return null;
    return {
      kind: 'current-draft',
      material_id: obj.objectId,
      revision_id: draft.revisionId,
      revision_label: draft.revisionLabel,
      home_folder_id: folder.id,
      why: 'maintainer-home-ref',
      read_scope: 'draft-structure',
    };
  }

   
  private canRead(obj: AclObject): boolean {
    return canReadDocument(this.db, { userId: this.userId }, obj);
  }

  private canEdit(obj: AclObject): boolean {
    return canEditContent(this.db, { userId: this.userId }, obj);
  }

  /** New byte versions may be drafted from a published/fixed object, but only
   *  with the same underlying `content.edit` authority the server rechecks in
   *  the write transaction. It is not permission to mutate the fixed bytes. */
  private canCreateVersion(obj: AclObject, referenceFolderId: number): boolean {
    return canAppendDocumentVersion(this.db, { userId: this.userId }, obj, referenceFolderId);
  }

   
  private canLifecycle(obj: AclObject): boolean {
    return hasLifecycleAuthority(this.db, { userId: this.userId }, obj);
  }

  /** 诊断用：某目录子树规模（只计数，不返回内容） */
  subtreeSize(folderId: number): number {
    return collectSubtree(this.db, folderId).length;
  }
}
