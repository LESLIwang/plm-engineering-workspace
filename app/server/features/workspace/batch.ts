import { assertWorkspaceFileWriter } from '../documents/file-policy';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError, CONFLICT_CODES } from '../../core/errors';
import { now } from '../../core/http';
import { readBatchRequest } from '../../core/schema-v4';
import { audit } from '../material-md/audit';
import { canCreateInFolder, canReadDocument, canReadObject, canRemoveFromFolder,
  canViewFolder, effectiveFolderProject, type ObjectType } from './acl';
import { aclEpoch } from './grants';
import { assertActor, checkEpoch, resolveObject, wsId } from './service';
import { WorkspaceCurator } from './writer';

 

const MAX_DEPTH = 20;
const MAX_NODES = 500;
const MAX_REFS = 2000;
/** 祖先链遍历上限：脏数据成环时不至于把进程拖死，也不静默截断 */
const MAX_ANCESTOR_WALK = 256;

export const batchInput = z.object({
  action: z.enum(['copy', 'cut']),
  request_id: z.string().trim().min(8).max(100),
  items: z.array(
    z.union([
      z.object({ folder_id: wsId }).strict(),
      z.object({ ref_id: wsId }).strict(),
    ]),
  ).min(1).max(200),
  destination: z.object({ folder_id: wsId }).strict(),
  /** 显式改名映射：`{ "<源目录ID>": "新名字" }`；不给就按原名，重名直接拒绝 */
  name_map: z.record(z.string(), z.string().trim().min(1).max(100)).optional(),
  acl_version: z.number().int().positive().optional(),
}).strict();

export type BatchItemResult = {
  kind: 'folder' | 'ref';
  source_id: number;
  status: 'created' | 'moved' | 'skipped_duplicate' | 'deduped';
  /** 复制出来的新目录/新引用 */
  new_id?: number;
  /** 剪切/重复时指向已存在的位置 */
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

type FolderRow = { id: number; parentId: number | null; name: string; scope: string; ownerUserId: number | null; project_id: number | null };
type Node = { id: number; depth: number };
type PlannedRef = { refId: number; folderId: number; object_type: string; object_id: number };

/** 坏引用与无权对象共用这一句：分开表述等于给出"这个对象存在但你看不到"的枚举侧信道 */
const OBJECT_UNUSABLE = '批次内存在不可访问或已失效的对象，已拒绝整批操作';
/** 重放时结果已不可访问的通用拒绝：不带任何 ID、名称、数量 */
const REPLAY_DENIED = '该请求的结果已不可访问，无法重放；请重新发起';

export class WorkspaceBatch {
  constructor(readonly db: Db, readonly userId: number, readonly entryPoint = 'POST /api/ws/batch') {}

  private fingerprint(input: z.infer<typeof batchInput>): string {
    // 指纹只覆盖"会改变结果"的部分；request_id 本身不入指纹
    const canonical = JSON.stringify({
      action: input.action,
      items: input.items,
      destination: input.destination,
      name_map: input.name_map ?? {},
    });
    return createHash('sha256').update(canonical).digest('hex');
  }

  private folderRow(folderId: number): FolderRow {
    const row = this.db
      .prepare('SELECT id, parentId, name, scope, ownerUserId, project_id FROM document_folders WHERE id = $1')
      .get(folderId) as FolderRow | undefined;
    if (!row) throw AppError.forbidden();
    return row;
  }

  private seesFolder(row: FolderRow): boolean {
    return row.scope === 'home' ? row.ownerUserId === this.userId : canViewFolder(this.db, { userId: this.userId }, row.id);
  }

  private visibleFolder(folderId: number): FolderRow {
    const row = this.folderRow(folderId);
    if (!this.seesFolder(row)) throw AppError.forbidden();
    return row;
  }

  /**
   * 子树遍历（含自身）：广度优先，父必先于子。
   *
   * 三重边界，任一命中即整批失败、不截断：
   * - 单节点深度上限（防病态树）；
   * - **整批**节点累计上限（`counter.nodes` 跨所有源共享，不按每棵树重置——
   *   每棵重置会让"10 棵树各 499 节点"整批合计 4990 节点照样放行）；
   * - 成环与重复节点（同一节点被两棵树认领，等于重复复制/移动）。
   */
  private walkSubtree(rootId: number, visited: Set<number>, counter: { nodes: number }): Node[] {
    const out: Node[] = [];
    const queue: Node[] = [{ id: rootId, depth: 0 }];
    const onPath = new Set<number>();

    while (queue.length) {
      const current = queue.shift() as Node;
      if (current.depth > MAX_DEPTH) throw AppError.conflict('目录层级超过上限，已拒绝整批操作');
      if (onPath.has(current.id)) throw AppError.conflict('目录结构异常（成环），已拒绝整批操作');
      if (visited.has(current.id)) throw AppError.conflict('目录结构异常（节点重复），已拒绝整批操作');

      onPath.add(current.id);
      visited.add(current.id);
      counter.nodes += 1;
      if (counter.nodes > MAX_NODES) throw AppError.conflict('目录节点数超过上限，已拒绝整批操作');

      const row = this.folderRow(current.id);
      if (!this.seesFolder(row)) throw AppError.forbidden();
      out.push({ id: current.id, depth: current.depth });

      const children = this.db
        .prepare('SELECT id FROM document_folders WHERE parentId = $1 ORDER BY id')
        .all(current.id) as Array<{ id: number }>;
      for (const child of children) queue.push({ id: Number(child.id), depth: current.depth + 1 });
    }

    return out;
  }

  /**
   * 收集某目录的引用并**逐条解析对象 + 判读**。
   *
   * 这是 C4 的修复点：原实现只统计条数，执行时直接 INSERT，于是
   * "损坏引用"被原样复制出去、下游读取层再把它过滤掉——用户看到 201，
   * 却少了几条他永远不会知道的引用。写入路径不接受这种"静默少东西"。
   */
  private collectRefs(folderId: number, counter: { refs: number }): PlannedRef[] {
    const rows = this.db
      .prepare('SELECT id, folder_id, object_type, object_id FROM ws_folder_ref WHERE folder_id = $1 ORDER BY id')
      .all(folderId) as Array<{ id: number; folder_id: number; object_type: string; object_id: number }>;

    counter.refs += rows.length;
    if (counter.refs > MAX_REFS) throw AppError.conflict('引用数量超过上限，已拒绝整批操作');

    return rows.map((row) => {
      this.assertObjectUsable(row.object_type, Number(row.object_id));
      return { refId: Number(row.id), folderId: Number(row.folder_id), object_type: row.object_type, object_id: Number(row.object_id) };
    });
  }

  /** 对象可读判定：文档按 Home 隔离优先，其余走对象授权；解析不到与无权**同一形态** */
  private assertObjectUsable(type: string, objectId: number): void {
    const obj = resolveObject(this.db, type as ObjectType, objectId);
    const readable = obj !== null
      && (obj.objectType === 'document'
        ? canReadDocument(this.db, { userId: this.userId }, obj)
        : canReadObject(this.db, { userId: this.userId }, obj));
    if (!readable) throw AppError.conflict(OBJECT_UNUSABLE, undefined, CONFLICT_CODES.batchObjectUnusable);
  }

  /**
   * 归一化：原始去重 → 父子去重。
   *
   * 三件事都必须做，且都要求有界：
   * - 同一 `folder_id` 出现多次 → 只处理一次（否则复制会造出多份副本）；
   * - 选中父目录又选中其子目录 → 子项标 `deduped`（不重复处理）；
   * - 祖先链遍历带 `seen` 与深度上限（脏数据成环时不能死循环）。
   */
  private normalize(items: Array<{ folder_id?: number; ref_id?: number }>) {
    const rawFolders: number[] = [];
    const rawRefs: number[] = [];
    const repeatedFolders: number[] = [];
    const repeatedRefs: number[] = [];
    const seenFolder = new Set<number>();
    const seenRef = new Set<number>();

    for (const item of items) {
      if (item.folder_id !== undefined) {
        const id = Number(item.folder_id);
        if (seenFolder.has(id)) { if (!repeatedFolders.includes(id)) repeatedFolders.push(id); continue; }
        seenFolder.add(id);
        rawFolders.push(id);
      } else if (item.ref_id !== undefined) {
        const id = Number(item.ref_id);
        if (seenRef.has(id)) { if (!repeatedRefs.includes(id)) repeatedRefs.push(id); continue; }
        seenRef.add(id);
        rawRefs.push(id);
      }
    }

    const selected = new Set(rawFolders);
    const coveredByParent: number[] = [];
    for (const id of rawFolders) {
      let cursor = this.folderRow(id).parentId;
      const seen = new Set<number>([id]);
      let depth = 0;
      while (cursor !== null) {
        if (seen.has(cursor)) throw AppError.conflict('目录结构异常（成环），已拒绝整批操作');
        depth += 1;
        if (depth > MAX_ANCESTOR_WALK) throw AppError.conflict('目录层级超过上限，已拒绝整批操作');
        seen.add(cursor);
        if (selected.has(cursor)) { coveredByParent.push(id); break; }
        const row = this.db.prepare('SELECT parentId FROM document_folders WHERE id = $1').get(cursor) as
          | { parentId: number | null }
          | undefined;
        cursor = row?.parentId ?? null;
      }
    }

    return {
      roots: rawFolders.filter((id) => !coveredByParent.includes(id)),
      repeatedFolders,
      repeatedRefs,
      rawRefs,
      coveredByParent,
    };
  }

  /** 目标目录内的同名冲突（不含本批自己在建的，用 `taken` 记账） */
  private assertNameFree(parentId: number, scope: string, ownerUserId: number | null, name: string, taken: Set<string>) {
    const key = `${parentId}:${name.toLowerCase()}`;
    if (taken.has(key)) throw AppError.conflict('请求内含同名目录，请通过 name_map 指定不同名称');
    taken.add(key);
    const clash = this.db
      .prepare('SELECT 1 FROM document_folders WHERE parentId IS NOT DISTINCT FROM $1 AND lower(name) = lower($2) AND scope = $3 AND COALESCE(ownerUserId,0) = COALESCE($4,0) LIMIT 1')
      .get(parentId, name, scope, ownerUserId);
    if (clash) throw AppError.conflict('目标目录下已存在同名目录，请通过 name_map 指定新名称');
  }

  execute(input: unknown): BatchResult {
    const data = batchInput.parse(input);
    const fingerprint = this.fingerprint(data);

    return this.db.transaction(() => {
      assertActor(this.db, { userId: this.userId });
      assertWorkspaceFileWriter(this.db, this.userId);
      // 纪元在重放之前校验：重试不许绕过最新授权（既有契约顺序，本批不改）
      checkEpoch(this.db, data.acl_version);

      // ---- 幂等：先看请求记录 ----
      const existing = readBatchRequest(this.db, this.userId, data.request_id);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw AppError.conflict('同一 request_id 的请求参数不同，已拒绝；请换一个 request_id');
        }
        const stored = JSON.parse(existing.result) as BatchResult;
        this.assertReplaySafe(stored);
        return { ...stored, replayed: true };
      }

      const destination = this.visibleFolder(data.destination.folder_id);
      if (!canCreateInFolder(this.db, { userId: this.userId }, destination.id)) {
        throw AppError.forbidden('没有在目标目录新增内容的权限');
      }
      // 目标作用域决定副本归属：公共必须已绑定项目；Home 副本归本人
      const baseProject = destination.scope === 'library' ? effectiveFolderProject(this.db, destination.id) : null;
      if (destination.scope === 'library' && baseProject === null) {
        throw AppError.badRequest('目标目录尚未绑定项目，无法批量整理');
      }

      // ---- 归一化 ----
      const norm = this.normalize(data.items);

      // ---- 预检：完整子树 + 每条引用解析判读 + 整批上限 ----
      const visited = new Set<number>();
      const counter = { nodes: 0, refs: 0 };
      const nodesByRoot = new Map<number, Node[]>();
      const refsByNode = new Map<number, PlannedRef[]>();

      for (const rootId of norm.roots) {
        const nodes = this.walkSubtree(rootId, visited, counter);
        nodesByRoot.set(rootId, nodes);
        for (const node of nodes) refsByNode.set(node.id, this.collectRefs(node.id, counter));
      }

      // 独立选中的引用：所在目录已在批次内的，随目录处理，不再单独搬/复制到目标根
      const refPlans: PlannedRef[] = [];
      const coveredRefs: Array<{ refId: number; reason: string }> = [];
      for (const refId of norm.rawRefs) {
        const row = this.db
          .prepare('SELECT id, folder_id, object_type, object_id FROM ws_folder_ref WHERE id = $1')
          .get(refId) as { id: number; folder_id: number; object_type: string; object_id: number } | undefined;
        if (!row) throw AppError.forbidden('引用不存在或不可访问');

        this.visibleFolder(Number(row.folder_id));
        if (visited.has(Number(row.folder_id))) {
          coveredRefs.push({ refId, reason: '引用所在目录已在批次内，随目录一起处理' });
          continue;
        }
        // 先解析对象再判目录动作权：坏引用无论有没有权限都是同一句拒绝，不给侧信道
        this.assertObjectUsable(row.object_type, Number(row.object_id));
        if (data.action === 'cut' && !canRemoveFromFolder(this.db, { userId: this.userId }, Number(row.folder_id))) {
          throw AppError.forbidden('没有移除该引用的权限');
        }
        refPlans.push({ refId, folderId: Number(row.folder_id), object_type: row.object_type, object_id: Number(row.object_id) });
      }

      // ---- 目录动作的边界校验 ----
      const taken = new Set<string>();
      const nameMap = data.name_map ?? {};
      const curator = new WorkspaceCurator(this.db, this.userId, this.entryPoint);

      if (data.action === 'copy') {
        // 复制：源可见 + 对象可读 + 目标可新增；**不要求**源 delete（那是剪切才需要的）
        for (const rootId of norm.roots) {
          const nodes = nodesByRoot.get(rootId) as Node[];
          if (nodes.some((node) => node.id === destination.id)) {
            // 复制到自己或自己的子目录：会边读边生成，语义无界，直接拒绝
            throw AppError.conflict('不能把目录复制到它自己或它的子目录下');
          }
          const source = this.folderRow(rootId);
          const name = nameMap[String(rootId)] ?? source.name;
          this.assertNameFree(destination.id, destination.scope, destination.ownerUserId, name, taken);
        }
      }
      // 剪切不做"预检+执行"两遍：`applyFolderMove` 本身是"先判后写"，而整批共用一个写事务，
      // 任何一棵树被拒都会把前面的写入一起回滚。多调一遍反而会真的搬一次（本批自查踩到过）。

      // ---- 执行 ----
      const at = now();
      const results: BatchItemResult[] = [];
      let createdFolders = 0;
      let createdRefs = 0;
      let movedRefs = 0;
      let movedFolders = 0;

      // 归一化阶段被合并的项，逐条如实回应，不静默丢失
      for (const id of norm.repeatedFolders) {
        results.push({ kind: 'folder', source_id: id, status: 'deduped', reason: '同一目录在请求内重复出现，只处理一次' });
      }
      for (const id of norm.coveredByParent) {
        results.push({ kind: 'folder', source_id: id, status: 'deduped', reason: '父目录已在批次内，子项随父一起处理' });
      }
      for (const id of norm.repeatedRefs) {
        results.push({ kind: 'ref', source_id: id, status: 'deduped', reason: '同一引用在请求内重复出现，只处理一次' });
      }
      for (const item of coveredRefs) {
        results.push({ kind: 'ref', source_id: item.refId, status: 'deduped', reason: item.reason });
      }

      for (const rootId of norm.roots) {
        const nodes = nodesByRoot.get(rootId) as Node[];

        if (data.action === 'copy') {
          const mapping = new Map<number, number>();
          for (const node of nodes) {
            const source = this.folderRow(node.id);
            const newParentId = node.depth === 0 ? destination.id : mapping.get(Number(source.parentId));
            if (newParentId === undefined) throw AppError.conflict('目录结构异常，已拒绝整批操作');
            const name = node.depth === 0 ? (nameMap[String(rootId)] ?? source.name) : source.name;

            const newId = Number(
              this.db
                .prepare('INSERT INTO document_folders (name, parentId, createdAt, scope, ownerUserId, project_id) VALUES ($1, $2, $3, $4, $5, $6)')
                .run(name, newParentId, at, destination.scope, destination.ownerUserId, baseProject).lastInsertRowid,
            );
            mapping.set(node.id, newId);
            createdFolders += 1;
            if (node.depth === 0) {
              results.push({ kind: 'folder', source_id: rootId, status: 'created', new_id: newId });
            }

            // 引用来自**预检时冻结的计划**，不重读已生成的新数据；只建位置，不动对象/锚点/授权
            for (const ref of refsByNode.get(node.id) ?? []) {
              this.db
                .prepare(
                  `INSERT INTO ws_folder_ref (folder_id, object_type, object_id, ref_origin, created_by, created_at, updated_at)
                   VALUES ($1, $2, $3, 'referenced', $4, $5, $5)`,
                )
                .run(newId, ref.object_type, ref.object_id, `user:${this.userId}`, at);
              createdRefs += 1;
            }
          }
        } else {
          const root = this.folderRow(rootId);
          if ((root.parentId ?? null) === destination.id) {
            results.push({ kind: 'folder', source_id: rootId, status: 'deduped', reason: '已在目标目录内' });
            continue;
          }
          // 与单项入口同一实现：根/跨域/跨项目/自身后代/重名/授权差异全部由它判定
          curator.applyFolderMove(rootId, destination.id);
          movedFolders += 1;
          results.push({ kind: 'folder', source_id: rootId, status: 'moved', new_id: rootId });
        }
      }

      for (const plan of refPlans) {
        if (data.action === 'cut') {
          // Same resource checks and location-only semantics as the single-ref API.
          // This call stays in the batch transaction; a later failure rolls it back.
          // 保留逐引用 before/after 审计，批次汇总仍另有一条；旧空夹的受控修复
          // 只认这种能证明源、目标、操作者的精确移动，不靠猜测。
          const moved = curator.applyRefMove(plan.folderId, plan.refId, destination.id, undefined, true);
          if (moved.unchanged) {
            results.push({ kind: 'ref', source_id: plan.refId, status: 'deduped', reason: '已在目标目录内' });
          } else if (moved.skipped_duplicate) {
            results.push({ kind: 'ref', source_id: plan.refId, status: 'skipped_duplicate', existing_id: moved.existing_ref_id, reason: '目标已存在同一对象，源保留' });
          } else {
            movedRefs += 1;
            results.push({ kind: 'ref', source_id: plan.refId, status: 'moved', new_id: plan.refId });
          }
          continue;
        }
        const duplicate = this.db
          .prepare('SELECT id FROM ws_folder_ref WHERE folder_id = $1 AND object_type = $2 AND object_id = $3')
          .get(destination.id, plan.object_type, plan.object_id) as { id: number } | undefined;
        if (duplicate) {
          // 非错误结果：源保留、目标不变
          results.push({ kind: 'ref', source_id: plan.refId, status: 'skipped_duplicate', existing_id: Number(duplicate.id), reason: '目标已存在同一对象，源保留' });
          continue;
        }
        if (Number(plan.folderId) === destination.id) {
          results.push({ kind: 'ref', source_id: plan.refId, status: 'deduped', reason: '已在目标目录内' });
          continue;
        }
        const newId = Number(
            this.db
              .prepare(
                `INSERT INTO ws_folder_ref (folder_id, object_type, object_id, ref_origin, created_by, created_at, updated_at)
                 VALUES ($1, $2, $3, 'referenced', $4, $5, $5)`,
              )
              .run(destination.id, plan.object_type, plan.object_id, `user:${this.userId}`, at).lastInsertRowid,
          );
        createdRefs += 1;
        results.push({ kind: 'ref', source_id: plan.refId, status: 'created', new_id: newId });
      }

      const result: BatchResult = {
        action: data.action,
        request_id: data.request_id,
        destination_folder_id: destination.id,
        replayed: false,
        items: results,
        created_folders: createdFolders,
        created_refs: createdRefs,
        moved_refs: movedRefs,
        moved_folders: movedFolders,
        acl_version: aclEpoch(this.db),
      };

      audit(this.db, {
        entity_type: 'ws_batch',
        entity_id: destination.id,
        action: `batch_${data.action}`,
        after_value: { request_id: data.request_id, created_folders: createdFolders, created_refs: createdRefs, moved_refs: movedRefs, moved_folders: movedFolders },
        operator: `user:${this.userId}`,
        entry_point: this.entryPoint,
      });

      this.db
        .prepare('INSERT INTO ws_batch_request (user_id, request_id, fingerprint, result, created_at) VALUES ($1, $2, $3, $4, $5)')
        .run(this.userId, data.request_id, fingerprint, JSON.stringify(result), at);

      return result;
    }).immediate();
  }

  /**
   * 重放前**逐项**验证：结果里出现的每个目录、每条引用、每处位置，现在还能不能看。
   *
   * 原实现只校验目标目录与新建目录，于是这三类泄露都成立：
   * - 结果里的引用所指向的对象被撤读 → 重放仍然返回该对象 ID；
   * - 结果里新建的引用被删除/移走 → 重放仍然返回该位置 ID；
   * - `skipped_duplicate` 的 `existing_id`、`deduped` 的 `source_id` 完全没校验。
   *
   * 现在任一不可见/已删即整条通用拒绝，不返回任何原始结果，也**不重复执行**。
   */
  private assertReplaySafe(stored: BatchResult): void {
    this.assertFolderVisible(stored.destination_folder_id);
    for (const item of stored.items) {
      if (item.kind === 'folder') {
        this.assertFolderVisible(item.source_id);
        if (item.new_id !== undefined) this.assertFolderVisible(item.new_id);
      } else {
        this.assertRefVisible(item.source_id);
        if (item.new_id !== undefined) this.assertRefVisible(item.new_id);
        if (item.existing_id !== undefined) this.assertRefVisible(item.existing_id);
      }
    }
  }

  private assertFolderVisible(folderId: number): void {
    const row = this.db
      .prepare('SELECT id, parentId, name, scope, ownerUserId, project_id FROM document_folders WHERE id = $1')
      .get(folderId) as FolderRow | undefined;
    if (!row || !this.seesFolder(row)) throw AppError.forbidden(REPLAY_DENIED);
  }

  private assertRefVisible(refId: number): void {
    const row = this.db
      .prepare('SELECT id, folder_id, object_type, object_id FROM ws_folder_ref WHERE id = $1')
      .get(refId) as { id: number; folder_id: number; object_type: string; object_id: number } | undefined;
    if (!row) throw AppError.forbidden(REPLAY_DENIED);
    this.assertFolderVisible(Number(row.folder_id));
    // 目录仍在但对象被撤读：同样不能把旧结果里的对象身份还回去
    const obj = resolveObject(this.db, row.object_type as ObjectType, Number(row.object_id));
    const readable = obj !== null
      && (obj.objectType === 'document'
        ? canReadDocument(this.db, { userId: this.userId }, obj)
        : canReadObject(this.db, { userId: this.userId }, obj));
    if (!readable) throw AppError.forbidden(REPLAY_DENIED);
  }
}
