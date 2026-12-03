import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { audit } from '../material-md/audit';
import { canViewFolder, effectiveFolderProject, folderPerms } from '../workspace/acl';

 

export type ManagedFolder = { folderId: number; projectId: number };

/**
 * 目录上下文（与目录建料逐字一致）。
 *
 * 三类拒绝要能分辨（提示写到用户能自己修的程度）：
 * Home 不是项目空间；未绑定项目不知道归属哪个项目；看不见就是看不见（不回显名字）。
 */
export function resolveManagedFolder(db: Db, userId: number, folderId: number): ManagedFolder {
  const row = db
    .prepare('SELECT id, scope, project_id FROM document_folders WHERE id = $1')
    .get(folderId) as { id: number; scope: string; project_id: number | null } | undefined;
  if (!row) throw AppError.forbidden('目录不存在或无权访问');
  if (!canViewFolder(db, { userId }, folderId)) throw AppError.forbidden('目录不存在或无权访问');
  return describeManagedFolder(db, folderId);
}

/**
 * 只判"这个目录能不能作为归属"，**不判可见性**。
 *
 * 给审核这类"必须确认目录仍然有效、但审核人不必自己在目录里有建料权"的场景用。
 * 调用方自己决定要不要再叠加 `folderPerms`。
 */
export function describeManagedFolder(db: Db, folderId: number): ManagedFolder {
  const row = db
    .prepare('SELECT id, scope, project_id FROM document_folders WHERE id = $1')
    .get(folderId) as { id: number; scope: string; project_id: number | null } | undefined;
  if (!row) throw AppError.forbidden('目录不存在或无权访问');
  if (row.scope !== 'library') {
    throw AppError.badRequest('Home 个人空间不用于项目建料；请在项目绑定的资料库目录中操作');
  }
  const projectId = effectiveFolderProject(db, folderId);
  if (projectId === null) {
    throw AppError.badRequest('该目录尚未绑定项目，无法确定物料归属；请先把目录绑定到项目');
  }
  return { folderId, projectId };
}

/**
 * 建对象所需的目录级能力：新增 + 读 + 编辑。
 *
 * 编辑权来自目录继承，**不写个人初始授权**：这样移除成员或撤目录授权后，
 * 创建人不会残留一条自动授权的访问路径。
 */
export function assertManagedCreateAllowed(
  db: Db, userId: number, folderId: number, subject: 'material' | 'bom' = 'material',
): void {
  const perms = folderPerms(db, { userId }, folderId);
  if (!perms.has('folder.create')) throw AppError.forbidden('没有在该目录新增内容的权限');
   
  // 物料这一支保持逐字不变，台账的既有提示不退化。
  if (!perms.has('object.read')) {
    throw AppError.forbidden(subject === 'bom'
      ? '该目录缺少「读取对象」权限：建 BOM 后将无法查看这份 BOM'
      : '该目录缺少「读取对象」权限：建料后将无法查看自己的草稿');
  }
  if (!perms.has('content.edit')) {
    throw AppError.forbidden(subject === 'bom'
      ? '该目录缺少「编辑对象内容」权限：建 BOM 后将无法编辑这份 BOM'
      : '该目录缺少「编辑对象内容」权限：建料后将无法编辑自己的草稿');
  }
}

/** 锚点：只增不改。主键冲突 = 该对象已有归属，拒绝覆盖，也不"顺手接管" */
export function writeObjectAnchor(db: Db, input: {
  /** Home 归属没有项目：`ws_object_owner.project_id` 可空，这里允许 null */
  objectType: string; objectId: number; projectId: number | null; folderId: number; at: string;
  /** 冲突文案里的对象称呼（保持各入口原有措辞：物料/对象…） */
  label?: string;
}): void {
  try {
    db.prepare(
      `INSERT INTO ws_object_owner (object_type, object_id, project_id, managed_folder_id, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
    ).run(input.objectType, input.objectId, input.projectId, input.folderId, input.at);
  } catch (error) {
    if (String((error as Error).message).includes('UNIQUE')) {
      throw AppError.conflict(`该${input.label ?? '对象'}已有归属，拒绝覆盖；如需调整归属请走迁移流程`);
    }
    throw error;
  }
}

/** 首引用：`created_here` 表示"在本目录建的"，与"引用别人的"区分开 */
export function ensureCreatedRef(db: Db, input: {
  folderId: number; objectType: string; objectId: number; actor: string; at: string;
}): { refId: number; created: boolean } {
  return ensureFolderRef(db, { ...input, origin: 'created_here' });
}

/**
 * 幂等写一条目录引用（B3C2-FIX1 从 `ensureCreatedRef` 提取）。
 *
 * `origin` 只有两种来源：
 *  - `created_here`：对象在本目录创建（锚点也在这里）；
 *  - `referenced`：对象在别的目录创建，这里只是"另放一处"（不授予任何权限）。
 *
 * 已存在同 (folder, object) 的引用时**不覆盖**原来源：`created_here` 被降级成
 * `referenced` 会让"在本目录建的"这条事实丢失，而它正是排查归属的依据。
 */
export function ensureFolderRef(db: Db, input: {
  folderId: number; objectType: string; objectId: number; actor: string; at: string;
  origin: 'created_here' | 'referenced';
}): { refId: number; created: boolean } {
  const existing = db
    .prepare('SELECT id FROM ws_folder_ref WHERE folder_id = $1 AND object_type = $2 AND object_id = $3')
    .get(input.folderId, input.objectType, input.objectId) as { id: number } | undefined;
  if (existing) return { refId: Number(existing.id), created: false };
  const refId = Number(
    db
      .prepare(
        `INSERT INTO ws_folder_ref (folder_id, object_type, object_id, ref_origin, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6)`,
      )
      .run(input.folderId, input.objectType, input.objectId, input.origin, input.actor, input.at).lastInsertRowid,
  );
  return { refId, created: true };
}

/**
 * 锚点与首引用各写一条审计（对象本体那条由调用方写，因为字段因入口而异）。
 * 三条一起才算"这次创建可追溯"。
 */
export function auditOwnership(db: Db, input: {
  objectType: string; objectId: number; projectId: number | null; folderId: number;
  refId: number; actor: string; entryPoint: string; refCreated: boolean;
}): void {
  audit(db, {
    entity_type: 'ws_object_owner',
    entity_id: input.objectId,
    action: 'anchor_created',
    after_value: {
      object_type: input.objectType, object_id: input.objectId,
      project_id: input.projectId, managed_folder_id: input.folderId,
    },
    operator: input.actor,
    entry_point: input.entryPoint,
  });
  auditRefLink(db, {
    folderId: input.folderId,
    objectType: input.objectType,
    objectId: input.objectId,
    refId: input.refId,
    origin: 'created_here',
    created: input.refCreated,
    actor: input.actor,
    entryPoint: input.entryPoint,
  });
}

/**
 * 单条引用的审计（B3C2-FIX1）。
 *
 * 与锚点审计分开，是因为"指定整理目录 + Home 另放一处"会产生**两条来源不同**的引用：
 * 一条 `created_here`、一条 `referenced`；两条都要各有审计，才能回答
 * "这颗料什么时候被放进 Home、是谁放的"。动作名沿用既有约定，来源写在 `ref_origin`。
 */
export function auditRefLink(db: Db, input: {
  folderId: number; objectType: string; objectId: number; refId: number;
  origin: 'created_here' | 'referenced'; created: boolean;
  actor: string; entryPoint: string;
}): void {
  audit(db, {
    entity_type: 'ws_folder_ref',
    entity_id: input.refId,
    action: input.created
      ? (input.origin === 'created_here' ? 'ref_created_with_object' : 'ref_linked_with_object')
      : (input.origin === 'created_here' ? 'ref_reused_with_object' : 'ref_link_reused_with_object'),
    after_value: {
      folder_id: input.folderId, object_type: input.objectType,
      object_id: input.objectId, ref_origin: input.origin,
    },
    operator: input.actor,
    entry_point: input.entryPoint,
  });
}

/** 目录候选（台账/导入的目录选择器用）：只列**当前账号真能建料**的目录 */
export type ManagedFolderCandidate = {
  folder_id: number;
  name: string;
  path: string;
  project_id: number;
  project_name: string;
};

/**
 * 候选目录：资料库空间 + 有效项目非空 + 三项能力齐全。
 *
 * 这里**只是筛选展示**，真正的判定在写入时由 `resolveManagedFolder` 再做一次
 * （客户端选完到提交之间，授权可能已经变了）。
 */
export function listManagedFolderCandidates(
  db: Db, userId: number, options: { query?: string; limit?: number } = {},
): ManagedFolderCandidate[] {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const rows = db
    .prepare(
      `SELECT f.id, f.name, f.parentId, f.scope, f.project_id
         FROM document_folders f
        WHERE f.scope = 'library'
        ORDER BY f.id`,
    )
    .all() as Array<{ id: number; name: string; parentId: number | null; scope: string; project_id: number | null }>;

  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  const nameOf = (id: number) => byId.get(id)?.name ?? `#${id}`;
  const pathOf = (id: number) => {
    const chain: string[] = [];
    let cursor: number | null = id;
    let guard = 0;
    while (cursor !== null && byId.has(cursor) && guard < 64) {
      chain.unshift(nameOf(cursor));
      cursor = byId.get(cursor)?.parentId ?? null;
      guard += 1;
    }
    return chain.join(' / ');
  };

  const projects = new Map<number, string>();
  for (const row of db.prepare('SELECT id, name FROM ws_project').all() as Array<{ id: number; name: string }>) {
    projects.set(Number(row.id), row.name);
  }

  const q = (options.query ?? '').trim().toLowerCase();
  const items: ManagedFolderCandidate[] = [];
  for (const row of rows) {
    const folderId = Number(row.id);
    // 可见性先判（看不见的目录连名字都不该出现在候选里）
    if (!canViewFolder(db, { userId }, folderId)) continue;
    const projectId = effectiveFolderProject(db, folderId);
    if (projectId === null) continue;
    const perms = folderPerms(db, { userId }, folderId);
    if (!perms.has('folder.create') || !perms.has('object.read') || !perms.has('content.edit')) continue;

    const candidate: ManagedFolderCandidate = {
      folder_id: folderId,
      name: row.name,
      path: pathOf(folderId),
      project_id: projectId,
      project_name: projects.get(projectId) ?? `项目 #${projectId}`,
    };
    if (q && !`${candidate.name} ${candidate.path} ${candidate.project_name}`.toLowerCase().includes(q)) continue;
    items.push(candidate);
    if (items.length >= limit) break;
  }
  return items;
}
