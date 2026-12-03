import { download, request } from '../../api';

/** 移除预览：与服务端 `RefRemovalPreview` 一一对应 */
export type RefRemovalPreview = {
  ref_id: number;
  folder_id: number;
  object_type: ObjectType;
  object_name: string;
  policy: 'document-body' | 'material-lifecycle';
  /** 全 PLM 的位置数（含我看不到的目录） */
  total_refs: number;
  other_refs: number;
  is_last: boolean;
  file: { name: string; bytes: number; status: string | null } | null;
  body: {
    permission: 'document.delete';
    allowed: boolean;
    recyclable: boolean;
    retained_reasons: string[];
  } | null;
  blockers: string[];
};

export type RecycleView = {
  id: number;
  object_type: string;
  object_id: number;
  file_name: string;
  file_size: number;
  status: 'pending' | 'done' | 'failed';
  attempts: number;
  retained_reason: string | null;
  last_error: string | null;
  storage: 'primary' | 'legacy' | 'missing' | 'skipped';
  updated_at: string;
};

export type RemoveRefResult = {
  ref_id: number;
  removed: boolean;
  action: 'position_removed' | 'document_deleted';
  remaining_refs: number;
  policy: 'document-body' | 'material-lifecycle';
  object_type: ObjectType;
  object_id: number;
  /** 回收结果：status 是**实际完成状态**（done/failed），不是"我们尝试过" */
  recycle: RecycleView | null;
};

export type DocumentHistoryVersion = {
  document_id: number;
  can_download_original: boolean;
  revision_no: number;
  predecessor_document_id: number | null;
  document_no: string;
  name: string;
  document_type: string;
  version: string;
  file_name: string;
  file_size: number;
  mime_type: string;
  status: string;
  owner: string;
  created_at: string;
  metadata_revision: number;
  sha256: string | null;
  byte_identity: 'sha256' | 'unavailable';
  retention: 'referenced-history' | 'fixed-history' | 'current-or-leaf';
  reference_count: number;
  reference_origins: Record<string, number>;
};

export type DocumentHistory = {
  family_id: number;
  selected_document_id: number;
  versions: DocumentHistoryVersion[];
};
import type { FolderPage, ObjectType, RefPage, WorkspaceScope } from './types';

/**
 * 工作区接口适配层。
 *
 * 只做三件事：拼查询串、调 `/api`、把响应类型收窄。**不做**权限判断、
 * 不做缓存、不做自动重试——判定在服务端，失败处理由页面决定。
 *
 * 写操作都带可选 `aclVersion`：读到的版本与写入时不一致时服务端会 409，
 * 页面据此刷新后让用户重新提交；**不自动换 request_id 重试**。
 */

const DEFAULT_LIMIT = 100;

function query(params: Record<string, string | number | boolean | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

export type ListFoldersInput = {
  scope: WorkspaceScope;
  /** 省略表示取"展示根"；给值表示取该目录的可见子目录 */
  parentId?: number | null;
  limit?: number;
  offset?: number;
};

export const workspaceApi = {
  /**
   * 目录搜索（UX-S2）：服务端按授权过滤，未加载的授权目录也能命中。
   * 返回可见祖先用于展开定位；不可见目录不会出现在结果或路径里。
   */
  searchFolders(input: { scope: WorkspaceScope; q: string; limit?: number; offset?: number }) {
    return request<{
      items: Array<{ folder_id: number; name: string; path: string; ancestors: Array<{ id: number; name: string }> }>;
      total: number; limit: number; offset: number; query: string;
    }>(`/ws/folders/search${query({ scope: input.scope, q: input.q, limit: input.limit ?? 20, offset: input.offset ?? 0 })}`);
  },

  listFolders({ scope, parentId, limit = DEFAULT_LIMIT, offset = 0 }: ListFoldersInput) {
    return request<FolderPage>(`/ws/folders${query({
      scope,
      parent_id: parentId === null ? undefined : parentId,
      limit,
      offset,
    })}`);
  },

  /**
   * 目录下的引用位置。
   *
   * `scope` 是**范围守卫**：Home 页面只能读 home 目录、资料库只能读 library 目录；
   * 传了服务端会校验，避免恢复页签或深链把公共内容渲染到 Home 里。
   */
  listRefs(folderId: number, options: { objectType?: ObjectType | ''; limit?: number; offset?: number; scope?: 'home' | 'library' } = {}) {
    const { objectType, limit = DEFAULT_LIMIT, offset = 0, scope } = options;
    return request<RefPage>(`/ws/folders/${folderId}/refs${query({
      object_type: objectType || undefined,
      limit,
      offset,
      scope,
    })}`);
  },

  /**
   * 新建目录：Home 按会话本人；公共必须给已绑定项目的父目录。
   *
   * **不带 `acl_version`**：建目录的入参是 `.strict()` 且只收 name/parentId，
   * 归属（scope / owner / project）一律由服务端推导，请求不能指定。
   */
  createFolder(input: { scope: WorkspaceScope; name: string; parentId: number | null; requestId?: string }) {
    return request<{ id: number; name: string; parentId: number | null }>(
      `/document-folders${query({ scope: input.scope })}`,
      { method: 'POST', body: JSON.stringify({ name: input.name, parentId: input.parentId, ...(input.requestId ? { request_id: input.requestId } : {}) }) },
    );
  },

  /** 改名（不传 parentId 就不会触发移动；移动由 moveFolder 单独调用） */
  renameFolder(input: { folderId: number; name: string; aclVersion?: number }) {
    return request<{ id: number; name: string }>(`/document-folders/${input.folderId}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: input.name, ...(input.aclVersion ? { acl_version: input.aclVersion } : {}) }),
    });
  },

  /** 移动目录：只有同项目 / 本人 Home 内允许，且授权结果不能变 */
  moveFolder(input: { folderId: number; parentId: number; aclVersion?: number }) {
    return request<{ id: number; name: string; parentId: number | null }>(`/document-folders/${input.folderId}`, {
      method: 'PATCH',
      body: JSON.stringify({ parentId: input.parentId, ...(input.aclVersion ? { acl_version: input.aclVersion } : {}) }),
    });
  },

  /**
   * 删除空目录。
   *
   * 既有契约：这个入口**不接收** `acl_version`（服务层按空输入解析），所以这里也不发。
   * 依赖判断（子目录 / 引用 / 文件 / 管理锚点 / 项目根 / Home 根）全在服务端，
   * 冲突时统一回「目录仍有内容或依赖，不能删除」，不含数量与名称。
   */
  deleteFolder(folderId: number) {
    return request<void>(`/document-folders/${folderId}`, { method: 'DELETE' });
  },

  /** 上传：公共区必须给目录；Home 不给目录时由服务端落到本人默认收件目录 */
  uploadDocument(input: {
    scope: WorkspaceScope;
    folderId: number | null;
    file: File;
    name: string;
    documentType: string;
    originalClass?: string;
    version: string;
    documentNo?: string;
    materialId?: string;
    requestId?: string;
  }) {
    const body = new FormData();
    body.append('name', input.name);
    body.append('documentType', input.documentType);
    if (input.originalClass) body.append('originalClass',input.originalClass);
    body.append('version', input.version);
    if (input.documentNo) body.append('documentNo', input.documentNo);
    if (input.materialId) body.append('materialId', input.materialId);
    if (input.requestId) body.append('request_id', input.requestId);
    if (input.folderId !== null) body.append('folderId', String(input.folderId));
    body.append('file', input.file);
    return request<{ id: number; folderId: number | null }>(`/documents${query({ scope: input.scope })}`, {
      method: 'POST',
      body,
    });
  },

  /** 显示名/文件类型是仅有的普通文档可维护业务属性 */
  updateDocumentMetadata(input: {
    documentId: number;
    scope: WorkspaceScope;
    name: string;
    documentType: string;
    originalClass?: string;
    expectedRevision: number;
    requestId?: string;
  }) {
    return request<{ id: number; name: string; documentType: string; metadata_revision: number; replayed: boolean }>(
      `/documents/${input.documentId}${query({ scope: input.scope })}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          name: input.name,
          documentType: input.documentType,
          originalClass: input.originalClass,
          expected_revision: input.expectedRevision,
          ...(input.requestId ? { request_id: input.requestId } : {}),
        }),
      },
    );
  },

  documentHistory(documentId: number, scope: WorkspaceScope) {
    return request<DocumentHistory>(`/documents/${documentId}/versions${query({ scope })}`);
  },

   
  uploadNextVersion(input: {
    documentId: number;
    sourceRefId: number;
    scope: WorkspaceScope;
    file: File;
    name: string;
    documentType: string;
    version: string;
    requestId?: string;
  }) {
    const body = new FormData();
    body.append('source_ref_id', String(input.sourceRefId));
    body.append('version', input.version);
    body.append('name', input.name);
    body.append('documentType', input.documentType);
    if (input.requestId) body.append('request_id', input.requestId);
    body.append('file', input.file);
    return request<{ id: number; version: string; status: string; metadata_revision: number; replayed: boolean }>(
      `/documents/${input.documentId}/versions${query({ scope: input.scope })}`,
      { method: 'POST', body },
    );
  },

  downloadDocument(documentId: number, fallbackName: string) {
    return download(`/documents/${documentId}/download`, fallbackName);
  },

  /** 发布 / 作废：需要内容编辑权限（服务端按 content.edit 判定，不看角色） */
  transition(documentId: number, action: 'publish' | 'obsolete') {
    return request<{ id: number; status: string }>(`/documents/${documentId}/transition`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
  },

  /** 把已有的对象引用到某个目录（只加位置，不动对象与授权） */
  addRef(input: { folderId: number; objectType: ObjectType; objectId: number; aclVersion?: number }) {
    return request<{ ref_id: number; already_exists: boolean }>(`/ws/folders/${input.folderId}/refs`, {
      method: 'POST',
      body: JSON.stringify({
        object_type: input.objectType,
        object_id: input.objectId,
        ...(input.aclVersion ? { acl_version: input.aclVersion } : {}),
      }),
    });
  },

  /**
   * 移除前先问服务端：还有几处引用（含我看不到的）、是不是最后一份、能不能动本体。
   * 前端不自己数——它看不到无权目录里的引用。
   */
  removalPreview(input: { folderId: number; refId: number }) {
    return request<RefRemovalPreview>(`/ws/folders/${input.folderId}/refs/${input.refId}/removal-preview`);
  },

  /**
   * 移除引用。
   * - 非最后一份：只删位置；
   * - 最后一份（文档）：必须带 `confirm`（recycle / keep-file），否则服务端 409。
   */
  removeRef(input: { folderId: number; refId: number; aclVersion?: number; confirm?: 'recycle' | 'keep-file' }) {
    return request<RemoveRefResult>(`/ws/folders/${input.folderId}/refs/${input.refId}`, {
      method: 'DELETE',
      body: JSON.stringify({
        ...(input.aclVersion ? { acl_version: input.aclVersion } : {}),
        ...(input.confirm ? { confirm: input.confirm } : {}),
      }),
    });
  },

  /** 回收记录的实际状态（失败后重试前先看它） */
  recycle(id: number) {
    return request<RecycleView>(`/ws/recycles/${id}`);
  },

  /** 重试物理回收（幂等；失败不影响已经提交的数据库变更） */
  retryRecycle(id: number) {
    return request<RecycleView>(`/ws/recycles/${id}/retry`, { method: 'POST', body: JSON.stringify({}) });
  },

  /** 移动单条引用：位置 ID 保留，只换所在目录 */
  moveRef(input: { folderId: number; refId: number; targetFolderId: number; aclVersion?: number }) {
    return request<{ ref_id: number; moved: boolean; skipped_duplicate: boolean; existing_ref_id?: number }>(
      `/ws/folders/${input.folderId}/refs/${input.refId}/move`,
      {
        method: 'POST',
        body: JSON.stringify({ target_folder_id: input.targetFolderId, ...(input.aclVersion ? { acl_version: input.aclVersion } : {}) }),
      },
    );
  },

   
  createMaterialInFolder(input: {
    folderId: number;
    requestId: string;
    code_prefix: string;
    mat_name: string;
    mat_spec: string;
    mat_type: string;
    mat_group_id: number;
    sup_type: string;
    mat_prop: string;
    base_uom?: string;
    ctrl_level: string;
    lc_stage?: string;
    drawing_no?: string | null;
    drawing_ver?: string | null;
    brand?: string | null;
    is_key_part?: boolean | number;
    legacy_code?: string | null;
    /** 是否固定资产：与台账同一套写法（是/否、1/0、'1'/'0' 都认；未知写法服务端 400） */
    is_fixed_asset?: number | boolean | string;
    aclVersion?: number;
  }) {
    const { folderId, requestId, aclVersion, ...fields } = input;
    return request<{
      material: { id: number; mat_code: string | null; mat_name: string; mat_spec: string; status: string };
      ref_id: number;
      folder_id: number;
      project_id: number;
      request_id: string;
      replayed: boolean;
    }>(`/ws/folders/${folderId}/materials`, {
      method: 'POST',
      body: JSON.stringify({
        request_id: requestId,
        ...fields,
        ...(aclVersion ? { acl_version: aclVersion } : {}),
      }),
    });
  },

  /** 候选：服务端已按可读权限过滤并排除本目录已有引用；total 在过滤之后统计 */
  listMaterialCandidates(folderId: number, options: { q?: string; limit?: number; offset?: number } = {}) {
    const { q, limit = 20, offset = 0 } = options;
    return request<{
      items: Array<{
        id: number; mat_code: string | null; mat_name: string; mat_spec: string;
        base_uom: string; status: string; current_version: string | null;
      }>;
      total: number;
      limit: number;
      offset: number;
    }>(`/ws/folders/${folderId}/material-candidates${query({ q, limit, offset })}`);
  },

  /** 添加**已有物料**的引用：只建位置，不复制本体、不改它的归属 */
  addMaterialRef(input: { folderId: number; objectId: number; aclVersion?: number }) {
    return request<{ ref_id: number; already_exists: boolean; material_id: number; project_id: number }>(
      `/ws/folders/${input.folderId}/material-refs`,
      {
        method: 'POST',
        body: JSON.stringify({
          object_type: 'material',
          object_id: input.objectId,
          ...(input.aclVersion ? { acl_version: input.aclVersion } : {}),
        }),
      },
    );
  },

  /**
   * 目录的**直接授权**列表。
   * 需要在该目录持有 `folder.grant`；返回的是这一行一行的直接授权，
   * 不是"某人在这里最终能做什么"的完整有效权限（后者还含上级继承）。
   */
  listFolderGrants(folderId: number) {
    return request<{ folder_id: number; grants: GrantRowDto[]; acl_version: number }>(`/ws/folders/${folderId}/grants`);
  },

  /** 授予/覆盖某个成员在本目录的授权（权限集合由服务端按"只能授自己有的"再核一次） */
  putFolderGrant(input: {
    folderId: number; subjectUserId: number; projectId: number;
    perms: string[]; inherit: 0 | 1; aclVersion?: number;
  }) {
    return request<{ id: number; perms: string[]; revived: boolean; acl_version: number }>(`/ws/folders/${input.folderId}/grants`, {
      method: 'PUT',
      body: JSON.stringify({
        subject_user_id: input.subjectUserId,
        project_id: input.projectId,
        perms: input.perms,
        inherit: input.inherit,
        ...(input.aclVersion ? { acl_version: input.aclVersion } : {}),
      }),
    });
  },

  /** 撤销某个成员在本目录的授权（只撤这一行，不宣称清空其全部权限） */
  revokeFolderGrant(input: { folderId: number; subjectUserId: number; aclVersion?: number }) {
    return request<{ revoked: boolean; acl_version: number }>(`/ws/folders/${input.folderId}/grants/${input.subjectUserId}`, {
      method: 'DELETE',
      body: JSON.stringify(input.aclVersion ? { acl_version: input.aclVersion } : {}),
    });
  },

  /**
   * **目录授权范围内**的成员查询（只读、最少字段）。
   *
   * 以目录为上下文：服务端校验目录可见、绑定项目、成员资格与 `folder.grant` 后，
   * 返回该项目有效成员的 id/账号/显示名。它独立于项目成员管理（不需要 manager），
   * 也不接受客户端指定 projectId。
   */
  listGrantCandidates(folderId: number, options: { q?: string; limit?: number; offset?: number } = {}) {
    return request<{ candidates: GrantCandidateDto[]; total: number; limit: number; offset: number; project_id: number }>(
      `/ws/folders/${folderId}/grant-candidates${query({ q: options.q?.trim() || undefined, limit: options.limit, offset: options.offset })}`,
    );
  },
};

/** 与后端 `folderGrants` 返回逐字段对应，避免界面自己造字段 */
export type GrantRowDto = {
  subject_user_id: number;
  project_id: number;
  perms: string[];
  inherit: number;
  granted_by: string;
  granted_at: string;
  /**
   * 授权主体最小身份（服务端在同一 `folder.grant` 范围内随行返回）。
   * 身份不能靠候选搜索推断：候选是分页 + 关键字的，找不到不代表不存在。
   * `subject_state` 只由服务端确证：active / left / disabled / unknown。
   */
  subject_username: string | null;
  subject_display_name: string | null;
  subject_state: 'active' | 'left' | 'disabled' | 'unknown';
};

export type GrantCandidateDto = { userId: number; username: string; displayName: string };

// ---------------------------------------------------------------------------
// 批量复制 / 剪切
// ---------------------------------------------------------------------------

export type BatchItem = { folder_id: number } | { ref_id: number };

export type BatchItemResult = {
  kind: 'folder' | 'ref';
  source_id: number;
  status: 'created' | 'moved' | 'skipped_duplicate' | 'deduped';
  new_id?: number;
  existing_id?: number;
  reason?: string;
};

export type BatchResult = {
  action: 'copy' | 'cut';
  request_id: string;
  destination_folder_id: number;
  replayed: boolean;
  items: BatchItemResult[];
  created_folders: number;
  created_refs: number;
  moved_refs: number;
  moved_folders: number;
  acl_version: number;
};

/**
 * 一次粘贴 = 一次批量请求。
 *
 * `requestId` 由调用方在**用户发起粘贴时生成一次**并保留：网络失败后的重试沿用同一个 ID，
 * 服务端据此判断"这次是同一件事的重试"而不是再做一遍。不同操作必须换新 ID。
 */
export function batchRequest(input: {
  action: 'copy' | 'cut';
  requestId: string;
  items: BatchItem[];
  destinationFolderId: number;
  nameMap?: Record<string, string>;
  aclVersion?: number;
}) {
  return request<BatchResult>('/ws/batch', {
    method: 'POST',
    body: JSON.stringify({
      action: input.action,
      request_id: input.requestId,
      items: input.items,
      destination: { folder_id: input.destinationFolderId },
      ...(input.nameMap && Object.keys(input.nameMap).length ? { name_map: input.nameMap } : {}),
      ...(input.aclVersion ? { acl_version: input.aclVersion } : {}),
    }),
  });
}
