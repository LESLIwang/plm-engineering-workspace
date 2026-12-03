/**
 * 批量建料事务内核（CreateMaterialDraftBatch）。
 *
 * 与单建的关系：**共用同一份写入实现**（`draft-write.ts`），但**不调用单建的外部方法**——
 * 单建方法自己开预留事务、自己提交，循环调用就会变成"批内各行各自成败"，
 * 而批量要求"一行失败，整批一行不建"。
 *
 * 事务结构（刻意分成两个）：
 *
 *   ① 预检（只读）：形状 → 鉴权 → 规则版本 → B1 逐行解析 → 归属 → 批次指纹 → 幂等预查
 *        → 批内重复 → 库内重复
 *   ② 预留事务：**先落批次意图（pending + 指纹）**，再逐行预留，一起提交
 *   ③ 业务事务：事务内再鉴权 → 复核幂等 → 复核每行预留仍 reserved → 逐行写入
 *        → 补写批次结果 → 提交前一致性 → COMMIT
 *
 * 三条不可动摇的语义：
 *  1. **已提交的预留不回收**：业务失败后号仍是 reserved，同批次同内容重试复用同号；
 *  2. **指纹先于业务落库**：预留一旦提交，"这个批次是什么内容"就已经钉住；
 *     之后增行/删行/改行再用同一个 `batchKey` 一律 `MI_IDEMPOTENCY_CONFLICT`；
 *  3. **整批原子**：物料/版本/指针/占用/消费/幂等/审计在同一事务，任一行失败全部回滚。
 *
 * 失败定位保留到**行号**，但只报"该行什么错"，不返回他料的 id/料号/名称，也不返回无权限目录的标识。
 */
import {
  computeRulesDigest,
  resolveMaterialInput,
  type DerivedValues,
  type NormalizedInput,
} from '../../../shared/material-classify';
import type { SqlDatabase } from '../../core/db/sqlite';
import {
  assertNoViolations,
  collectBatchViolations,
  collectCreateViolations,
} from './consistency';
import type {
  ActorContext,
  BatchFaultHooks,
  BatchKernelOptions,
  BatchLineRequest,
  BatchLineResult,
  CreateDraftBatchRequest,
  CreateDraftBatchResult,
  CreateFaultHooks,
  KernelDependencies,
  ResolvedFolder,
} from './contract';
import { assertNoDuplicate, insertDraftRows, resolveCategoryNode } from './draft-write';
import {
  MaterialIdentityError,
  miError,
  type MaterialIdentityCode,
  type MaterialIdentityErrorDetail,
} from './errors';
import {
  assertSameFingerprint,
  completeIdempotency,
  readBatchIntent,
  readIdempotency,
  writeIdempotency,
} from './idempotency';
import {
  legacyProjection,
  materialKeys,
  poolOf,
  type LegacyProjection,
  type MaterialKeys,
} from './keys';
import { reserveWithinTransaction, type Reservation } from './numbering';
import { assertDependencies, resolveClock } from './ports';
import { withBusyRetry } from './retry';
import { mapStorageError } from './storage';

export const BATCH_ACTION = 'material.batch.v1';
const ENTRY_POINT = 'material-identity.batch';
const DEFAULT_MAX_BATCH_LINES = 100;
const MAX_BATCH_KEY_LENGTH = 200;

type Dependencies = KernelDependencies & { clock?: () => string };

type PreparedLine = {
  lineNo: number;
  operationKey: string;
  managedFolderId: number | null;
  normalized: NormalizedInput;
  derived: DerivedValues;
  keys: MaterialKeys;
  projection: LegacyProjection;
  pool: { poolKey: string; digits: number };
  folder: ResolvedFolder | null;
  /** 创建者 Home「新建物料」（每批解析一次，所有行共用） */
  homeInbox: ResolvedFolder | null;
};

type ReservationOutcome =
  | { kind: 'replay'; result: CreateDraftBatchResult }
  | { kind: 'reserved'; reservations: Reservation[] };

/** 行操作键加批次前缀：跨批次不串号，同批次重试稳定命中原预留 */
function lineReservationKey(batchKey: string, operationKey: string): string {
  return `batch:${batchKey}:${operationKey}`;
}

function normalizeBatchItem(raw: unknown): BatchLineResult {
  const value = (raw ?? {}) as Partial<BatchLineResult>;
  return {
    ...(value as BatchLineResult),
    lockVersion: typeof value.lockVersion === 'number' ? value.lockVersion : null,
  };
}

/**
 * 旧批次结果的安全兼容：缺 `lockVersion` 时为 null（不伪造成 0），
 * 缺 items 就是空数组（不编造物料）。
 */
export function normalizeBatchReplay(raw: unknown): CreateDraftBatchResult {
  const value = (raw ?? {}) as Partial<CreateDraftBatchResult>;
  const items = Array.isArray(value.items) ? value.items.map(normalizeBatchItem) : [];
  return {
    batchKey: typeof value.batchKey === 'string' ? value.batchKey : '',
    lineCount: typeof value.lineCount === 'number' ? value.lineCount : items.length,
    items,
    replayed: true,
  };
}

function hooksForLine(hooks: BatchFaultHooks, lineNo: number): CreateFaultHooks {
  return {
    skipPointerWrite: hooks.skipPointerOnLineNo === lineNo,
    skipOccupancyWrite: hooks.skipOccupancyOnLineNo === lineNo,
    skipReservationConsume: hooks.skipConsumeOnLineNo === lineNo,
  };
}

export type CreateDraftBatchKernel = {
  createBatch(actor: ActorContext, request: CreateDraftBatchRequest): Promise<CreateDraftBatchResult>;
};

/** 带故障注入的批量内核：**只在测试里构造**，公共入口不导出 */
export type CreateDraftBatchKernelForTest = CreateDraftBatchKernel & {
  createBatchForTest(
    actor: ActorContext,
    request: CreateDraftBatchRequest,
    hooks: BatchFaultHooks,
  ): Promise<CreateDraftBatchResult>;
};

function buildBatchKernel(
  db: SqlDatabase,
  deps: Dependencies,
  options: BatchKernelOptions = {},
): CreateDraftBatchKernelForTest {
  assertDependencies(deps);
  const clock = resolveClock(deps);
  const maxBatchLines = options.maxBatchLines ?? DEFAULT_MAX_BATCH_LINES;
  if (!Number.isInteger(maxBatchLines) || maxBatchLines < 1) {
    throw miError('MI_BATCH_INVALID', `批量行数上限配置不合法：${String(options.maxBatchLines)}`);
  }

  /**
   * 逐行目录授权：失败时补上**行号**，但不带目录标识/目录名。
   * 非业务错误（环境/依赖）原样抛出，不伪装成"没有权限"。
   */
  function assertLinePermission(actor: ActorContext, lineNo: number, folderId: number): void {
    try {
      deps.authorization.assertCanCreate(actor, { managedFolderId: folderId });
    } catch (error) {
      const detail: MaterialIdentityErrorDetail = {
        field: `lines[${lineNo}].managedFolderId`,
        message: '目录无写权限',
      };
      if (error instanceof MaterialIdentityError) {
        throw miError(error.code, error.message, [detail, ...error.details]);
      }
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && code.startsWith('MI_')) {
        throw miError(code as MaterialIdentityCode, String((error as Error)?.message ?? error), [detail]);
      }
      throw error;
    }
  }

  function assertRuleBasis(expected?: { version: string; digest: string }): void {
    if (!expected) return;
    if (expected.version !== deps.rulePack.version || expected.digest !== deps.rulePack.digest) {
      throw miError('MI_RULESET_CHANGED', '规则包已变化，请重新预览后再提交', [
        { field: 'rulesetVersion', message: `客户端=${expected.version}，服务端=${deps.rulePack.version}` },
        { field: 'rulesetDigest', message: `客户端=${expected.digest}，服务端=${deps.rulePack.digest}` },
      ]);
    }
  }

  /** 形状校验：空批次、重复行号、重复操作键、非正整数行号、超上限，全部在预留之前拒绝 */
  function validateShape(request: CreateDraftBatchRequest): { batchKey: string; lines: BatchLineRequest[] } {
    if (!request || typeof request !== 'object') {
      throw miError('MI_BATCH_INVALID', '缺少批量建料请求');
    }
    const batchKey = typeof request.batchKey === 'string' ? request.batchKey.trim() : '';
    if (!batchKey) {
      throw miError('MI_BATCH_INVALID', '缺少批次键 batchKey', [{ field: 'batchKey', message: '必填' }]);
    }
    if (batchKey.length > MAX_BATCH_KEY_LENGTH) {
      throw miError('MI_BATCH_INVALID', `批次键过长（上限 ${MAX_BATCH_KEY_LENGTH} 字符）`, [
        { field: 'batchKey', message: `长度=${batchKey.length}` },
      ]);
    }

    const lines = request.lines;
    if (!Array.isArray(lines) || lines.length === 0) {
      throw miError('MI_BATCH_INVALID', '批次为空：至少需要一行', [{ field: 'lines', message: '空批次' }]);
    }
    if (lines.length > maxBatchLines) {
      throw miError(
        'MI_BATCH_LIMIT_EXCEEDED',
        `批次行数 ${lines.length} 超过上限 ${maxBatchLines}；请拆批，整批未预留`,
        [{ field: 'lines', message: `上限=${maxBatchLines}，实际=${lines.length}` }],
      );
    }

    const issues: MaterialIdentityErrorDetail[] = [];
    const seenLineNo = new Set<number>();
    const seenOperation = new Set<string>();

    lines.forEach((line, index) => {
      if (!line || typeof line !== 'object') {
        issues.push({ field: `lines[${index}]`, message: '行不是对象' });
        return;
      }
      if (!Number.isInteger(line.lineNo) || line.lineNo <= 0) {
        issues.push({ field: `lines[${index}].lineNo`, message: '行号必须是正整数' });
      } else if (seenLineNo.has(line.lineNo)) {
        issues.push({ field: `lines[${index}].lineNo`, message: `重复行号 ${line.lineNo}` });
      } else {
        seenLineNo.add(line.lineNo);
      }

      const operationKey = typeof line.operationKey === 'string' ? line.operationKey.trim() : '';
      if (!operationKey) {
        issues.push({ field: `lines[${index}].operationKey`, message: '行操作键不能为空' });
      } else if (seenOperation.has(operationKey)) {
        issues.push({ field: `lines[${index}].operationKey`, message: '重复的 operationKey' });
      } else {
        seenOperation.add(operationKey);
      }

      const folderId = line.managedFolderId;
      if (folderId !== undefined && folderId !== null && (!Number.isInteger(folderId) || folderId <= 0)) {
        issues.push({ field: `lines[${index}].managedFolderId`, message: '目录 id 必须是正整数或 null' });
      }
    });

    if (issues.length) {
      throw miError('MI_BATCH_INVALID', `批次形状不合法（${issues.length} 项），整批未预留`, issues);
    }
    return { batchKey, lines };
  }

  /** 逐行 B1 解析：任何一行不通过，整批在预留前就失败，并给出逐行字段定位 */
  function resolveLines(lines: BatchLineRequest[]): PreparedLine[] {
    const prepared: PreparedLine[] = [];
    const issues: MaterialIdentityErrorDetail[] = [];
    const failedLines = new Set<number>();

    for (const line of lines) {
      const result = resolveMaterialInput(line.payload, {
        rulePack: deps.rulePack,
        categorySnapshot: deps.categorySnapshot,
      });
      if (!result.ok || !result.normalized || !result.derived) {
        failedLines.add(line.lineNo);
        for (const error of result.errors) {
          issues.push({
            field: `lines[${line.lineNo}].${error.field}`,
            message: `${error.code}: ${error.message}`,
          });
        }
        continue;
      }

      const normalized = result.normalized;
      prepared.push({
        lineNo: line.lineNo,
        operationKey: line.operationKey.trim(),
        managedFolderId: line.managedFolderId ?? null,
        normalized,
        derived: result.derived,
        keys: materialKeys(normalized.name, normalized.spec),
        projection: legacyProjection(normalized, resolveCategoryNode(db, normalized)),
        pool: poolOf(normalized),
        folder: null,
        homeInbox: null,
      });
    }

    if (issues.length) {
      throw miError(
        'MI_VALIDATION_FAILED',
        `批次中有 ${failedLines.size} 行未通过规则校验，整批未预留`,
        issues,
      );
    }

    // 行号是身份：按行号排序，调用方换顺序不改变指纹，结果顺序也稳定
    prepared.sort((a, b) => a.lineNo - b.lineNo);
    return prepared;
  }

  /**
   * 逐行目录归属解析。
   * 解析不到 = 不可见/不可写，**不是放行**；只报行号，不回传目录标识或目录名。
   *
   * 顺序：先解析**显式**目录（任一行失败即整批拒绝，不预创建 Home 目录），
   * 再解析默认整理目录（Home「新建物料」）——**每批一次**，所有行共用；
   * 指定目录的行也要在那里留 `referenced` 引用，所以即使没有"未指定目录"的行也要解析。
   * 解析失败 → 整批拒绝（不静默省略 Home 引用）。
   */
  function resolveFolders(actor: ActorContext, prepared: PreparedLine[]): void {
    const cache = new Map<number, ResolvedFolder | null>();
    const denied: number[] = [];

    for (const line of prepared) {
      if (line.managedFolderId === null) continue;
      if (!cache.has(line.managedFolderId)) {
        cache.set(line.managedFolderId, deps.ownership.resolveManagedFolder(actor, line.managedFolderId));
      }
      const folder = cache.get(line.managedFolderId) ?? null;
      if (!folder) denied.push(line.lineNo);
      line.folder = folder;
    }
    if (denied.length) {
      throw miError(
        'MI_FORBIDDEN',
        '批次中有行所属目录不存在或不可写，整批未执行',
        denied.map((lineNo) => ({
          field: `lines[${lineNo}].managedFolderId`,
          message: '目录不存在或不可写',
        })),
      );
    }

    let homeInbox: ResolvedFolder | null = null;
    if (deps.ownership.resolveDefaultHome) {
      homeInbox = deps.ownership.resolveDefaultHome(actor);
      if (!homeInbox) {
        throw miError('MI_FORBIDDEN', '无法确定创建者的默认整理目录（Home/新建物料），整批未执行', [
          { field: 'home', message: '默认整理目录不可用' },
        ]);
      }
    }
    for (const line of prepared) {
      line.homeInbox = homeInbox;
      if (line.managedFolderId === null) line.folder = homeInbox;
    }
  }

  /**
   * 批次指纹：稳定行号 + 行操作键 + 目录 + **B1 规范化内容** + actor + 规则依据与摘要。
   * 用规范化内容而不是原始文本：'1200' 与 '¥1,200' 是同一业务事实，不应被判成"改了内容"。
   */
  function fingerprintBatch(actor: ActorContext, batchKey: string, prepared: PreparedLine[]): string {
    return computeRulesDigest({
      kind: BATCH_ACTION,
      actorId: actor.userId,
      batchKey,
      rulesetVersion: deps.rulePack.version,
      rulesetDigest: deps.rulePack.digest,
      lineCount: prepared.length,
      lines: prepared.map((line) => ({
        lineNo: line.lineNo,
        operationKey: line.operationKey,
        managedFolderId: line.managedFolderId,
        name: line.normalized.name,
        spec: line.normalized.spec,
        engineeringTypeId: line.normalized.engineeringType.id,
        categoryNodeId: line.normalized.category?.nodeId ?? null,
        unitCode: line.normalized.unit?.code ?? null,
        supply: line.normalized.supply.effective,
        financialCategory: line.normalized.financialCategory.value,
        abc: line.normalized.abc.effective,
        priceAmount: line.normalized.price.amount,
        priceStatus: line.normalized.price.status,
        optional: line.normalized.optional,
        maturity: line.derived.maturityInitial,
      })),
    });
  }

  function assertNoBatchDuplicate(prepared: PreparedLine[]): void {
    const byKey = new Map<string, number[]>();
    for (const line of prepared) {
      const key = `${line.keys.nameKey}\u0000${line.keys.specKey}`;
      const bucket = byKey.get(key);
      if (bucket) bucket.push(line.lineNo);
      else byKey.set(key, [line.lineNo]);
    }
    const duplicates = [...byKey.values()].filter((lineNos) => lineNos.length > 1);
    if (!duplicates.length) return;

    throw miError(
      'MI_DUPLICATE_MATERIAL',
      '批内存在多行相同名称+规格，整批拒绝（请合并或拆批）',
      duplicates.flatMap((lineNos) => lineNos.map((lineNo) => ({
        field: `lines[${lineNo}].name`,
        message: '与本批次其它行组合相同',
      }))),
    );
  }

  /** 库内重复预检：在预留之前做，避免为一个必然失败的批次占号（并发仍由业务事务兜底） */
  function assertNoDbDuplicate(prepared: PreparedLine[]): void {
    for (const line of prepared) {
      try {
        assertNoDuplicate(db, line.keys);
      } catch (error) {
        if (
          error instanceof MaterialIdentityError
          && (error.code === 'MI_DUPLICATE_MATERIAL' || error.code === 'MI_OCCUPANCY_UNRESOLVED')
        ) {
          throw miError(error.code, `${error.message}（第 ${line.lineNo} 行）`, [
            {
              field: `lines[${line.lineNo}].name`,
              message: error.details[0]?.message ?? '组合冲突',
            },
          ]);
        }
        throw error;
      }
    }
  }

  function runBatch(
    actor: ActorContext,
    request: CreateDraftBatchRequest,
    hooks: BatchFaultHooks,
  ): CreateDraftBatchResult {
    if (db.inTransaction) {
      throw miError('MI_RESERVATION_INVALID', '批量必须在独立事务中执行，不能嵌套在调用方事务里');
    }

    // ① 预检（只读，无写入）
    const { batchKey, lines } = validateShape(request);

    // 动作级权限先判一次：撤权后重放不能拿到缓存结果
    deps.authorization.assertCanCreate(actor, { managedFolderId: null });
    // 逐行目录授权：任一行不可写，整批在预留之前拒绝
    for (const line of lines) {
      if (line.managedFolderId !== undefined && line.managedFolderId !== null) {
        assertLinePermission(actor, line.lineNo, line.managedFolderId);
      }
    }

    assertRuleBasis(request.expectedRuleset);

    const prepared = resolveLines(lines);
    resolveFolders(actor, prepared);

    const fingerprint = fingerprintBatch(actor, batchKey, prepared);

    // ② 幂等预查：已完成的批次直接重放，不再占号（仍先过上面的鉴权）
    const prior = readIdempotency(db, actor.userId, BATCH_ACTION, batchKey);
    if (prior) {
      assertSameFingerprint(prior, fingerprint);
      const state = readBatchIntent(prior.result);
      if (state.status === 'done') return normalizeBatchReplay(state.payload);
       
    }

    assertNoBatchDuplicate(prepared);
    assertNoDbDuplicate(prepared);

    // ③ 预留事务：先落意图，再逐行预留
    const reserveAll = db.transaction((): ReservationOutcome => {
      const at = clock();
      const again = readIdempotency(db, actor.userId, BATCH_ACTION, batchKey);
      if (again) {
        assertSameFingerprint(again, fingerprint);
        const state = readBatchIntent(again.result);
        if (state.status === 'done') return { kind: 'replay', result: normalizeBatchReplay(state.payload) };
      } else {
        writeIdempotency(db, {
          userId: actor.userId,
          action: BATCH_ACTION,
          requestId: batchKey,
          fingerprint,
          result: {
            __status: 'pending',
            batchKey,
            fingerprint,
            lineCount: prepared.length,
            at,
            lines: prepared.map((line) => ({ lineNo: line.lineNo, operationKey: line.operationKey })),
          },
          at,
        });
      }

      const reservations = prepared.map((line) => reserveWithinTransaction(
        db,
        actor,
        {
          poolKey: line.pool.poolKey,
          digits: line.pool.digits,
          operationKey: lineReservationKey(batchKey, line.operationKey),
          requestDigest: fingerprint,
          batchKey,
        },
        at,
      ));
      return { kind: 'reserved', reservations };
    });

    const reserved = reserveAll.immediate();
    if (reserved.kind === 'replay') return reserved.result;

    // ④ 业务事务：整批一个事务
    const work = db.transaction((): CreateDraftBatchResult => {
      const at = clock();

      // 事务内再鉴权：授权可能在预检与提交之间被撤销
      deps.authorization.assertCanCreate(actor, { managedFolderId: null });
      for (const line of prepared) {
        if (line.managedFolderId !== null) {
          assertLinePermission(actor, line.lineNo, line.managedFolderId);
        }
      }

      const record = readIdempotency(db, actor.userId, BATCH_ACTION, batchKey);
      if (!record) {
        throw miError('MI_CONSISTENCY_VIOLATION', '批次意图记录缺失，拒绝提交', [
          { field: 'ws_idempotency', message: 'pending 记录不存在' },
        ]);
      }
      assertSameFingerprint(record, fingerprint);
      const state = readBatchIntent(record.result);
      if (state.status === 'done') return normalizeBatchReplay(state.payload);

      // 预留必须仍是 reserved（被消费却没有结果 = 账本不一致）
      prepared.forEach((line, index) => {
        const reservation = reserved.reservations[index]!;
        if (reservation.status !== 'reserved') {
          throw miError('MI_RESERVATION_INVALID', `第 ${line.lineNo} 行的预留已被消费但缺少批次结果，需人工核对`, [
            { field: `lines[${line.lineNo}].reservation`, message: `status=${reservation.status}` },
          ]);
        }
        assertNoDuplicate(db, line.keys);
      });

      const items: BatchLineResult[] = [];
      const violationInputs: Array<{ materialId: number; revisionId: number; reservationId: number; plmNo: string; nameKey: string; specKey: string }> = [];

      prepared.forEach((line, index) => {
        const reservation = reserved.reservations[index]!;
        const written = insertDraftRows(db, {
          actor,
          normalized: line.normalized,
          derived: line.derived,
          keys: line.keys,
          projection: line.projection,
          reservation,
          folder: line.folder,
          homeInbox: line.homeInbox,
          rulesetVersion: deps.rulePack.version,
          rulesetDigest: deps.rulePack.digest,
          at,
          entryPoint: ENTRY_POINT,
          ownershipWriter: deps.ownershipWriter,
          hooks: hooksForLine(hooks, line.lineNo),
        });

        items.push({
          lineNo: line.lineNo,
          materialId: written.materialId,
          plmNo: reservation.plmNo,
          revisionId: written.revisionId,
          revisionSeq: written.revisionSeq,
          lockVersion: written.lockVersion,
          status: 'draft',
          name: line.keys.nameKey,
          spec: line.keys.specKey,
          projectId: line.folder?.projectId ?? null,
          folderId: line.folder?.folderId ?? null,
        });

        violationInputs.push({
          materialId: written.materialId,
          revisionId: written.revisionId,
          reservationId: reservation.id,
          plmNo: reservation.plmNo,
          nameKey: line.keys.nameKey,
          specKey: line.keys.specKey,
        });

        deps.audit.record({
          entityType: 'material',
          entityId: written.materialId,
          revisionId: written.revisionId,
          action: 'material.create',
          after: {
            plmNo: reservation.plmNo,
            revisionId: written.revisionId,
            batchKey,
            lineNo: line.lineNo,
            name: line.keys.nameKey,
            spec: line.keys.specKey,
            engineeringTypeId: line.normalized.engineeringType.id,
            financialCategory: line.normalized.financialCategory.value,
            supply: line.normalized.supply.effective,
            abc: line.normalized.abc.effective,
            rulesetVersion: deps.rulePack.version,
            rulesetDigest: deps.rulePack.digest,
            managedFolderId: line.managedFolderId,
          },
          operator: actor.username,
          entryPoint: ENTRY_POINT,
          at,
        });
      });

      const result: CreateDraftBatchResult = {
        batchKey,
        lineCount: prepared.length,
        items,
        replayed: false,
      };

      // 幂等结果必须与业务同一事务：应答丢了还能重放
      completeIdempotency(db, {
        userId: actor.userId,
        action: BATCH_ACTION,
        requestId: batchKey,
        result,
      });

      const idempotency = {
        userId: actor.userId,
        action: BATCH_ACTION,
        requestId: batchKey,
        fingerprint,
      };

      const violations = [
        ...violationInputs.flatMap((entry) => collectCreateViolations(db, { ...entry, idempotency })),
        ...collectBatchViolations(db, {
          batchKey,
          // 批次键只在同一用户内唯一：统计必须带用户，否则第二个用户同名键会被误判
          requestedBy: actor.userId,
          lineCount: prepared.length,
          items: items.map((item) => ({
            lineNo: item.lineNo,
            materialId: item.materialId,
            revisionId: item.revisionId,
            plmNo: item.plmNo,
          })),
          idempotency,
        }),
      ];
      assertNoViolations('批量建料', violations);

      return result;
    });

    return work.immediate();
  }

  return {
    /** 公共入口：不含故障注入钩子 */
    async createBatch(
      actor: ActorContext,
      request: CreateDraftBatchRequest,
    ): Promise<CreateDraftBatchResult> {
      try {
        return await withBusyRetry(() => runBatch(actor, request, {}));
      } catch (error) {
        throw mapStorageError(error);
      }
    },
    /**
     * 仅测试使用：让指定行跳过某一步，验证整批回滚。
     * @internal
     */
    async createBatchForTest(
      actor: ActorContext,
      request: CreateDraftBatchRequest,
      hooks: BatchFaultHooks,
    ): Promise<CreateDraftBatchResult> {
      try {
        return await withBusyRetry(() => runBatch(actor, request, hooks));
      } catch (error) {
        throw mapStorageError(error);
      }
    },
  };
}

/** 生产入口：只暴露无钩子的 `createBatch` */
export function createMaterialDraftBatchKernel(
  db: SqlDatabase,
  deps: Dependencies,
  options: BatchKernelOptions = {},
): CreateDraftBatchKernel {
  const kernel = buildBatchKernel(db, deps, options);
  return { createBatch: kernel.createBatch };
}

/** 仅测试：允许按行注入故障，验证整批回滚 */
export function createMaterialDraftBatchKernelForTest(
  db: SqlDatabase,
  deps: Dependencies,
  options: BatchKernelOptions = {},
): CreateDraftBatchKernelForTest {
  return buildBatchKernel(db, deps, options);
}
