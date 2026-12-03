/**
 * 单行建料事务内核（CreateMaterialDraft 的 B3B 子集）。
 *
 * 事务顺序是刻意的，改动前先读清楚：
 *
 *   鉴权 → 规则版本核对 → 幂等预查（重放直接返回）
 *        → B1 解析（规则唯一来源）→ 占用预检 → 归属解析
 *        → 预留（独立事务，提交即占号）
 *        → 业务事务（幂等复查 → 占用终检 → 物料/版本/指针/占用 → 消费 → 幂等 → 审计 → 一致性）
 *
 * 三条边界：
 *  1. 预留与业务是两个事务：业务失败号不回收；同操作键重试复用同一个号。
 *  2. 幂等预查在鉴权之后、业务事务之前；业务事务内再查一次防并发。
 *     业务提交后的重放不要求预留仍是 reserved（幂等记录先命中）。
 *  3. 提交前一致性检查失败 → 整笔回滚，不是"记告警继续提交"。
 *
 * 写入细节（物料/版本/指针/占用/消费）在 `draft-write.ts`，与批量共用同一份实现。
 */
import type { ResolveInput } from '../../../shared/material-classify';
import { resolveMaterialInput } from '../../../shared/material-classify';
import type { SqlDatabase } from '../../core/db/sqlite';
import {
  type ActorContext,
  type CreateDraftRequest,
  type CreateDraftResult,
  type CreateFaultHooks,
  type KernelDependencies,
  type ResolvedFolder,
} from './contract';
import {
  assertNoViolations,
  collectCreateViolations,
} from './consistency';
import {
  assertNoDuplicate,
  insertDraftRows,
  resolveCategoryNode,
} from './draft-write';
import { miError } from './errors';
import {
  assertSameFingerprint,
  readIdempotency,
  writeIdempotency,
} from './idempotency';
import { fingerprintCreate, legacyProjection, materialKeys, poolOf } from './keys';
import { reservePlmNo } from './numbering';
import { assertDependencies, resolveClock } from './ports';
import { withBusyRetry } from './retry';
import { mapStorageError } from './storage';

export const CREATE_ACTION = 'material.create.v1';
const ENTRY_POINT = 'material-identity.kernel';

type Dependencies = KernelDependencies & { clock?: () => string };

/**
 * 旧幂等结果的安全兼容。
 *
 * B3B 之前写下的结果没有 `lockVersion`。这里**不把缺失当成 0**：
 * 0 是"新建草稿当时的锁版本"，而缺失只说明"当时没记录"。
 * 需要准确值时由调用方按 materialId/revisionId 再读一次。
 */
export function normalizeCreateReplay(raw: unknown): CreateDraftResult {
  const value = (raw ?? {}) as Partial<CreateDraftResult>;
  return {
    ...(value as CreateDraftResult),
    lockVersion: typeof value.lockVersion === 'number' ? value.lockVersion : null,
    replayed: true,
  };
}

export type CreateDraftKernel = {
  createDraft(actor: ActorContext, request: CreateDraftRequest): Promise<CreateDraftResult>;
};

/** 带故障注入的内核：**只在测试里构造**，公共入口 `index.ts` 不导出 */
export type CreateDraftKernelForTest = CreateDraftKernel & {
  createDraftForTest(
    actor: ActorContext,
    request: CreateDraftRequest,
    hooks: CreateFaultHooks,
  ): Promise<CreateDraftResult>;
};

function buildCreateDraftKernel(db: SqlDatabase, deps: Dependencies): CreateDraftKernelForTest {
  assertDependencies(deps);
  const clock = resolveClock(deps);

  function assertRuleBasis(expected?: { version: string; digest: string }): void {
    if (!expected) return;
    if (expected.version !== deps.rulePack.version || expected.digest !== deps.rulePack.digest) {
      throw miError('MI_RULESET_CHANGED', '规则包已变化，请重新预览后再提交', [
        { field: 'rulesetVersion', message: `客户端=${expected.version}，服务端=${deps.rulePack.version}` },
        { field: 'rulesetDigest', message: `客户端=${expected.digest}，服务端=${deps.rulePack.digest}` },
      ]);
    }
  }

  function resolvePayload(payload: ResolveInput) {
    const result = resolveMaterialInput(payload, {
      rulePack: deps.rulePack,
      categorySnapshot: deps.categorySnapshot,
    });
    if (!result.ok || !result.normalized || !result.derived) {
      throw miError(
        'MI_VALIDATION_FAILED',
        '建料输入未通过规则校验',
        result.errors.map((error) => ({ field: error.field, message: `${error.code}: ${error.message}` })),
      );
    }
    return result;
  }

  function createDraftOnce(
    actor: ActorContext,
    request: CreateDraftRequest,
    hooks: CreateFaultHooks,
  ): CreateDraftResult {
    if (!request || typeof request !== 'object') throw miError('MI_VALIDATION_FAILED', '缺少建料请求');
    if (!request.requestId?.trim()) throw miError('MI_VALIDATION_FAILED', '缺少 requestId');
    const managedFolderId = request.managedFolderId ?? null;

    // 1) 重新鉴权必须在读幂等结果之前：撤权后重放不能拿到缓存结果
    deps.authorization.assertCanCreate(actor, { managedFolderId });

    // 2) 规则版本：客户端所见与服务端不一致就拒绝，不静默换规则
    assertRuleBasis(request.expectedRuleset);

    const key = (request.idempotencyKey ?? request.requestId).trim();
    const fingerprint = fingerprintCreate({
      actorId: actor.userId,
      payload: request.payload,
      managedFolderId,
      rulesetVersion: deps.rulePack.version,
      rulesetDigest: deps.rulePack.digest,
    });

    // 3) 幂等预查：已成功过的重试直接返回原结果，不再占用新号
    const prior = readIdempotency(db, actor.userId, CREATE_ACTION, key);
    if (prior) {
      assertSameFingerprint(prior, fingerprint);
      return normalizeCreateReplay(prior.result);
    }

    // 4) B1 解析：规则唯一来源，本模块不复制业务判断
    const resolved = resolvePayload(request.payload);
    const normalized = resolved.normalized!;
    const derived = resolved.derived!;
    const keys = materialKeys(normalized.name, normalized.spec);
    const pool = poolOf(normalized);
    const projection = legacyProjection(normalized, resolveCategoryNode(db, normalized));

    // 5) 归属：显式目录必须能解析且可写；未指定则落到创建者 Home「新建物料」
    //    （无 managedFolderId ≠ 无归属：默认整理目录由服务端解析/幂等创建）
    //    指定目录时同样解析一次 Home「新建物料」：它要承载指向同一对象的 referenced 引用。
    //    顺序：先判显式目录（失败即返回，不预创建任何 Home 目录），再解析默认整理目录。
    let folder: ResolvedFolder | null = null;
    if (managedFolderId !== null) {
      folder = deps.ownership.resolveManagedFolder(actor, managedFolderId);
      if (!folder) {
        throw miError('MI_FORBIDDEN', '目录不存在或不可写', [
          { field: 'managedFolderId', message: '归属解析失败' },
        ]);
      }
    }

    let homeInbox: ResolvedFolder | null = null;
    if (deps.ownership.resolveDefaultHome) {
      homeInbox = deps.ownership.resolveDefaultHome(actor);
      if (!homeInbox) {
        throw miError('MI_FORBIDDEN', '无法确定创建者的默认整理目录（Home/新建物料），本次未建料', [
          { field: 'home', message: '默认整理目录不可用' },
        ]);
      }
    }
    if (folder === null) folder = homeInbox;

    // 6) 预留：独立事务，提交即占号
    const reservation = reservePlmNo(
      db,
      actor,
      {
        poolKey: pool.poolKey,
        digits: pool.digits,
        operationKey: `create:${key}`,
        requestDigest: fingerprint,
      },
      clock(),
    );

    // 7) 业务事务
    const work = db.transaction(() => {
      const at = clock();

      // 事务内再判一次权：授权可能在预检与提交之间被撤销
      deps.authorization.assertCanCreate(actor, { managedFolderId });

      const again = readIdempotency(db, actor.userId, CREATE_ACTION, key);
      if (again) {
        assertSameFingerprint(again, fingerprint);
        return normalizeCreateReplay(again.result);
      }

      if (reservation.status !== 'reserved') {
        // 预留已消费但幂等记录不存在：账本与结果不一致，不能猜
        throw miError('MI_RESERVATION_INVALID', '预留已被消费但缺少对应建料结果，需人工核对', [
          { field: 'reservationId', message: `status=${reservation.status}` },
        ]);
      }

      assertNoDuplicate(db, keys);

      const written = insertDraftRows(db, {
        actor,
        normalized,
        derived,
        keys,
        projection,
        reservation,
        folder,
        homeInbox,
        rulesetVersion: resolved.ids.rulesetVersion,
        rulesetDigest: resolved.ids.rulesetDigest,
        at,
        entryPoint: ENTRY_POINT,
        ownershipWriter: deps.ownershipWriter,
        hooks,
      });

      writeIdempotency(db, {
        userId: actor.userId,
        action: CREATE_ACTION,
        requestId: key,
        fingerprint,
        result: written.result,
        at,
      });

      deps.audit.record({
        entityType: 'material',
        entityId: written.materialId,
        revisionId: written.revisionId,
        action: 'material.create',
        after: {
          plmNo: reservation.plmNo,
          revisionId: written.revisionId,
          name: keys.nameKey,
          spec: keys.specKey,
          engineeringTypeId: normalized.engineeringType.id,
          financialCategory: normalized.financialCategory.value,
          supply: normalized.supply.effective,
          abc: normalized.abc.effective,
          rulesetVersion: resolved.ids.rulesetVersion,
          rulesetDigest: resolved.ids.rulesetDigest,
          managedFolderId,
        },
        operator: actor.username,
        entryPoint: ENTRY_POINT,
        at,
      });

      const violations = collectCreateViolations(db, {
        materialId: written.materialId,
        revisionId: written.revisionId,
        reservationId: reservation.id,
        plmNo: reservation.plmNo,
        nameKey: keys.nameKey,
        specKey: keys.specKey,
        idempotency: {
          userId: actor.userId,
          action: CREATE_ACTION,
          requestId: key,
          fingerprint,
        },
      });
      assertNoViolations('建料', violations);

      return written.result;
    });

    return work.immediate();
  }

  return {
    /** 公共入口：不含故障注入钩子 */
    async createDraft(actor: ActorContext, request: CreateDraftRequest): Promise<CreateDraftResult> {
      try {
        return await withBusyRetry(() => createDraftOnce(actor, request, {}));
      } catch (error) {
        // 只读连接是环境问题：给稳定码，不混进 BUSY 重试、不伪装成业务冲突
        throw mapStorageError(error);
      }
    },
    /**
     * 仅测试使用：故意跳过某一步，验证提交前一致性检查会拦住并回滚。
     * @internal
     */
    async createDraftForTest(
      actor: ActorContext,
      request: CreateDraftRequest,
      hooks: CreateFaultHooks,
    ): Promise<CreateDraftResult> {
      try {
        return await withBusyRetry(() => createDraftOnce(actor, request, hooks));
      } catch (error) {
        throw mapStorageError(error);
      }
    },
  };
}

/** 生产入口：只暴露无钩子的 `createDraft` */
export function createMaterialDraftKernel(db: SqlDatabase, deps: Dependencies): CreateDraftKernel {
  const kernel = buildCreateDraftKernel(db, deps);
  return { createDraft: kernel.createDraft };
}

/** 仅测试：允许注入故障，验证提交前检查会拦住并回滚 */
export function createMaterialDraftKernelForTest(
  db: SqlDatabase,
  deps: Dependencies,
): CreateDraftKernelForTest {
  return buildCreateDraftKernel(db, deps);
}
