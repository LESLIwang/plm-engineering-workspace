/**
 * 首发前改名的内核（RenameMaterialDraft 的 B3B 子集）。
 *
 * 业务口径（已定）：**首次发布前、且版本仍是草稿**可以改名；发布/冻结后不可改。
 * 改名不是"改一个字段"，而是三处必须同时成立：
 *
 *   主档 mat_name（名称权威）
 *   草稿 revision.name_key（受控快照）
 *   active 占用行的 name_key（查重口径）
 *
 * SQLite 没有延迟约束，事务中间必然出现"主档已改、版本键未改"的瞬间，
 * 普通触发器会把正常改名也拦掉；所以顺序固定为
 *   改主档 → 改版本键 → 释放旧键 → 建新键 → 提交前一致性检查
 * 任何一步失败整笔回滚。旁路直写（只改主档不改键）由一致性检查与审计查询发现，
 * 不宣称 SQL 已禁止所有直写（见 MODULE-CONTRACT 的边界）。
 */
import type { SqlDatabase } from '../../core/db/sqlite';
import {
  type ActorContext,
  type KernelDependencies,
  type RenameDraftRequest,
  type RenameDraftResult,
  type RenameFaultHooks,
} from './contract';
import { assertNoViolations, collectRenameViolations } from './consistency';
import { miError } from './errors';
import { assertSameFingerprint, readIdempotency, writeIdempotency } from './idempotency';
import { fingerprintRename, materialKeys } from './keys';
import { assertDependencies, resolveClock } from './ports';
import { withBusyRetry } from './retry';

export const RENAME_ACTION = 'material.rename.v1';
const ENTRY_POINT = 'material-identity.kernel';

export type RenameDraftKernel = {
  renameDraft(actor: ActorContext, request: RenameDraftRequest): Promise<RenameDraftResult>;
};

/** 带故障注入的改名内核：**只在测试里构造**，公共入口不导出 */
export type RenameDraftKernelForTest = RenameDraftKernel & {
  renameDraftForTest(
    actor: ActorContext,
    request: RenameDraftRequest,
    hooks: RenameFaultHooks,
  ): Promise<RenameDraftResult>;
};

function buildRenameDraftKernel(db: SqlDatabase, deps: KernelDependencies): RenameDraftKernelForTest {
  assertDependencies(deps);
  const clock = resolveClock(deps);

  function renameOnce(
    actor: ActorContext,
    request: RenameDraftRequest,
    hooks: RenameFaultHooks,
  ): RenameDraftResult {
    if (!request || typeof request !== 'object') throw miError('MI_VALIDATION_FAILED', '缺少改名请求');
    if (!request.requestId?.trim()) throw miError('MI_VALIDATION_FAILED', '缺少 requestId');
    if (!Number.isInteger(request.materialId) || !Number.isInteger(request.revisionId)) {
      throw miError('MI_VALIDATION_FAILED', 'materialId/revisionId 必须是整数');
    }
    if (!Number.isInteger(request.expectedRevision)) {
      throw miError('MI_VALIDATION_FAILED', 'expectedRevision 必须是整数');
    }

    // 1) 重新鉴权先于读幂等结果
    deps.authorization.assertCanEdit(actor, request.materialId);

    const key = (request.idempotencyKey ?? request.requestId).trim();
    const fingerprint = fingerprintRename({
      actorId: actor.userId,
      materialId: request.materialId,
      revisionId: request.revisionId,
      newName: request.newName,
      expectedRevision: request.expectedRevision,
    });

    const prior = readIdempotency(db, actor.userId, RENAME_ACTION, key);
    if (prior) {
      assertSameFingerprint(prior, fingerprint);
      return { ...(prior.result as RenameDraftResult), replayed: true };
    }

    const work = db.transaction(() => {
      const at = clock();

      // 事务内再判一次权：授权可能在预检与提交之间被撤销
      deps.authorization.assertCanEdit(actor, request.materialId);

      const again = readIdempotency(db, actor.userId, RENAME_ACTION, key);
      if (again) {
        assertSameFingerprint(again, fingerprint);
        return { ...(again.result as RenameDraftResult), replayed: true };
      }

      const material = db.prepare(`
        SELECT id, mat_name, identity_model, deleted_at FROM md_material WHERE id = $1
      `).get(request.materialId) as {
        id: number; mat_name: string; identity_model: string; deleted_at: string | null;
      } | undefined;
      if (!material || material.deleted_at !== null) {
        throw miError('MI_NOT_FOUND', '物料不存在或已删除');
      }
      if (material.identity_model !== 'stable_v1') {
        throw miError('MI_RENAME_FORBIDDEN', '旧模型物料不走新改名命令');
      }

      const revision = db.prepare(`
        SELECT id, material_id, status, spec, spec_key, name_key, lock_version
        FROM md_material_revision WHERE id = $1
      `).get(request.revisionId) as {
        id: number; material_id: number; status: string; spec: string;
        spec_key: string; name_key: string; lock_version: number;
      } | undefined;
      if (!revision || Number(revision.material_id) !== request.materialId) {
        throw miError('MI_NOT_FOUND', '草稿版本不存在或不属于该物料');
      }
      if (revision.status !== 'draft') {
        throw miError('MI_NOT_DRAFT', `只有草稿可改名，当前状态 ${revision.status}`);
      }
      if (Number(revision.lock_version) !== request.expectedRevision) {
        throw miError('MI_REVISION_CONFLICT', '版本已被修改，请重新读取后再改名', [
          { field: 'expectedRevision', message: `期望 ${request.expectedRevision}，实际 ${revision.lock_version}` },
        ]);
      }
      const frozen = db.prepare(`
        SELECT COUNT(*) AS c FROM md_material_revision
        WHERE material_id = $1 AND status IN ('frozen','published')
      `).get(request.materialId) as { c: number };
      if (Number(frozen.c) > 0) {
        throw miError('MI_RENAME_FORBIDDEN', '已存在冻结/已发布版本，名称不可再改');
      }

      const keys = materialKeys(request.newName, revision.spec);
      const oldNameKey = revision.name_key;
      const specKey = revision.spec_key;
      const nameChanged = keys.nameKey !== oldNameKey;

      let releasedKeys: string[] = [];
      const occupiedKey = keys.nameKey;

      if (nameChanged) {
        const conflict = db.prepare(`
          SELECT id, material_id, state FROM md_material_occupancy
          WHERE name_key = $1 AND spec_key = $2 AND state IN ('active','legacy_conflict')
          ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END
          LIMIT 1
        `).get(keys.nameKey, specKey) as { id: number; material_id: number; state: string } | undefined;

        if (conflict?.state === 'legacy_conflict') {
          throw miError('MI_OCCUPANCY_UNRESOLVED', '新名称+规格存在历史冲突记录，不能改名占用');
        }
        if (conflict?.state === 'active' && Number(conflict.material_id) !== request.materialId) {
          throw miError('MI_DUPLICATE_MATERIAL', '新名称+规格已被其他物料占用');
        }

        if (!hooks.skipMaterialNameSync) {
          db.prepare('UPDATE md_material SET mat_name = $1, updated_at = $2 WHERE id = $3')
            .run(keys.nameKey, at, request.materialId);
        }

        const newLock = Number(revision.lock_version) + 1;
        if (!hooks.skipRevisionKeySync) {
          db.prepare(`
            UPDATE md_material_revision
            SET name_key = $1, lock_version = $2, updated_at = $3
            WHERE id = $4
          `).run(keys.nameKey, newLock, at, request.revisionId);
        }

        // 释放旧键：必须在版本键改走之后，否则释放守卫会发现仍被引用
        const released = db.prepare(`
          UPDATE md_material_occupancy
          SET state = 'released', released_at = $1, release_reason = 'renamed'
          WHERE material_id = $2 AND name_key = $3 AND spec_key = $4 AND state = 'active'
        `).run(at, request.materialId, oldNameKey, specKey);
        if (released.changes > 0) releasedKeys = [`${oldNameKey}\u0000${specKey}`];

        if (!hooks.skipOccupancyWrite) {
          if (conflict?.state === 'active') {
            // 同料已持有新键（例如历史上另一个草稿用过），复用该行
            db.prepare(`
              UPDATE md_material_occupancy
              SET last_revision_id = $1
              WHERE id = $2
            `).run(request.revisionId, conflict.id);
          } else {
            db.prepare(`
              INSERT INTO md_material_occupancy
                (material_id, name_key, spec_key, state, source, first_revision_id, last_revision_id, created_at)
              VALUES ($1, $2, $3, 'active', 'revision', $4, $4, $5)
            `).run(request.materialId, keys.nameKey, specKey, request.revisionId, at);
          }
        }
      }

      const current = db.prepare('SELECT lock_version FROM md_material_revision WHERE id = $1')
        .get(request.revisionId) as { lock_version: number };
      const result: RenameDraftResult = {
        materialId: request.materialId,
        revisionId: request.revisionId,
        name: keys.nameKey,
        nameKey: keys.nameKey,
        lockVersion: Number(current.lock_version),
        releasedKeys,
        occupiedKey,
        replayed: false,
      };

      writeIdempotency(db, {
        userId: actor.userId,
        action: RENAME_ACTION,
        requestId: key,
        fingerprint,
        result,
        at,
      });

      deps.audit.record({
        entityType: 'material',
        entityId: request.materialId,
        revisionId: request.revisionId,
        action: 'material.rename',
        before: { name: oldNameKey, revisionId: request.revisionId },
        after: { name: keys.nameKey, revisionId: request.revisionId, releasedKeys, occupiedKey },
        operator: actor.username,
        entryPoint: ENTRY_POINT,
        at,
      });

      const violations = collectRenameViolations(db, {
        materialId: request.materialId,
        revisionId: request.revisionId,
        newNameKey: keys.nameKey,
        oldNameKey,
        specKey,
        expectedLockVersion: result.lockVersion,
        idempotency: {
          userId: actor.userId,
          action: RENAME_ACTION,
          requestId: key,
          fingerprint,
        },
      });
      assertNoViolations('改名', violations);

      return result;
    });

    return work.immediate();
  }

  return {
    async renameDraft(actor: ActorContext, request: RenameDraftRequest): Promise<RenameDraftResult> {
      return withBusyRetry(() => renameOnce(actor, request, {}));
    },
    /** @internal 仅测试：故障注入验证提交前检查 */
    async renameDraftForTest(
      actor: ActorContext,
      request: RenameDraftRequest,
      hooks: RenameFaultHooks,
    ): Promise<RenameDraftResult> {
      return withBusyRetry(() => renameOnce(actor, request, hooks));
    },
  };
}

/** 生产入口：只暴露无钩子的 `renameDraft` */
export function renameMaterialDraftKernel(
  db: SqlDatabase,
  deps: KernelDependencies,
): RenameDraftKernel {
  const kernel = buildRenameDraftKernel(db, deps);
  return { renameDraft: kernel.renameDraft };
}

/** 仅测试：允许注入故障，验证提交前检查会拦住并回滚 */
export function renameMaterialDraftKernelForTest(
  db: SqlDatabase,
  deps: KernelDependencies,
): RenameDraftKernelForTest {
  return buildRenameDraftKernel(db, deps);
}
