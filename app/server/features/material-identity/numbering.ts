 
import type { SqlDatabase } from '../../core/db/sqlite';
import type { ActorContext } from './contract';
import { miError } from './errors';

export type ReservePlmNoInput = {
  poolKey: string;
  digits: number;
  /** 业务操作/批次行标识；单建用 `create:<requestKey>` */
  operationKey: string;
  requestDigest: string;
  batchKey?: string | null;
};

export type Reservation = {
  id: number;
  poolKey: string;
  plmNo: string;
  status: 'reserved' | 'consumed' | 'void';
  materialId: number | null;
  revisionId: number | null;
  replayed: boolean;
};

export function formatPlmNo(poolKey: string, value: number, digits: number): string {
  const text = String(value);
  if (text.length > digits) {
    throw miError('MI_POOL_EXHAUSTED', `号池 ${poolKey} 已用尽：${value} 超出 ${digits} 位`, [
      { field: 'poolKey', message: '流水超出发号位数' },
    ]);
  }
  return `${poolKey}${text.padStart(digits, '0')}`;
}

function assertReserveInput(input: ReservePlmNoInput): void {
  if (!input.poolKey || !input.poolKey.trim()) {
    throw miError('MI_POOL_UNKNOWN', '未提供号池前缀');
  }
  if (!Number.isInteger(input.digits) || input.digits < 1 || input.digits > 12) {
    throw miError('MI_POOL_CONFIG_MISMATCH', `号池位数不合法：${input.digits}`);
  }
  if (!input.operationKey.trim() || !input.requestDigest.trim()) {
    throw miError('MI_VALIDATION_FAILED', '预留缺少操作键或请求摘要');
  }
}

/**
 * 在**已开启的事务内**预留一个号。
 *
 * 批量必须把 N 个预留放进同一个事务（一个批次预留事务），所以这里不自己开事务；
 * 单建的公共入口 `reservePlmNo` 负责开事务并禁止嵌套调用。
 * 语义完全一致：同键同摘要复用、同键不同摘要冲突、流水只增不减。
 */
export function reserveWithinTransaction(
  db: SqlDatabase,
  actor: ActorContext,
  input: ReservePlmNoInput,
  now: string,
): Reservation {
  assertReserveInput(input);
  const existing = db.prepare(`
    SELECT id, pool_key, reserved_code, status, material_id, revision_id, request_digest
    FROM md_plm_code_reservation
    WHERE requested_by = $1 AND operation_key = $2
  `).get(actor.userId, input.operationKey) as {
    id: number; pool_key: string; reserved_code: string; status: Reservation['status'];
    material_id: number | null; revision_id: number | null; request_digest: string;
  } | undefined;

  if (existing) {
    if (existing.request_digest !== input.requestDigest) {
      throw miError('MI_IDEMPOTENCY_CONFLICT', '同一操作键对应了不同内容，不能复用号码', [
        { field: 'operationKey', message: '同键不同摘要' },
      ]);
    }
    if (existing.pool_key !== input.poolKey) {
      throw miError('MI_POOL_CONFIG_MISMATCH', '同一操作键命中了不同号池');
    }
    return {
      id: existing.id,
      poolKey: existing.pool_key,
      plmNo: existing.reserved_code,
      status: existing.status,
      materialId: existing.material_id,
      revisionId: existing.revision_id,
      replayed: true,
    } satisfies Reservation;
  }

  const pool = db.prepare('SELECT pool_key, digits, next_value FROM md_plm_code_pool WHERE pool_key = $1')
    .get(input.poolKey) as { pool_key: string; digits: number; next_value: number } | undefined;
  if (!pool) {
    throw miError('MI_POOL_UNKNOWN', `号池未配置：${input.poolKey}`, [
      { field: 'poolKey', message: 'md_plm_code_pool 无此前缀' },
    ]);
  }
  if (Number(pool.digits) !== input.digits) {
    throw miError(
      'MI_POOL_CONFIG_MISMATCH',
      `号池 ${input.poolKey} 位数与规则包不一致：库内 ${pool.digits}，规则 ${input.digits}`,
      [{ field: 'digits', message: '规则与库内池配置不一致' }],
    );
  }

  const next = Number(pool.next_value);
  const plmNo = formatPlmNo(input.poolKey, next, Number(pool.digits));

  db.prepare('UPDATE md_plm_code_pool SET next_value = next_value + 1, updated_at = $1 WHERE pool_key = $2')
    .run(now, input.poolKey);

  try {
    const info = db.prepare(`
      INSERT INTO md_plm_code_reservation
        (pool_key, reserved_code, operation_key, requested_by, request_digest, status, batch_key, reserved_at)
      VALUES ($1, $2, $3, $4, $5, 'reserved', $6, $7)
    `).run(input.poolKey, plmNo, input.operationKey, actor.userId, input.requestDigest, input.batchKey ?? null, now);
    return {
      id: Number(info.lastInsertRowid),
      poolKey: input.poolKey,
      plmNo,
      status: 'reserved',
      materialId: null,
      revisionId: null,
      replayed: false,
    } satisfies Reservation;
  } catch (error) {
    // 唯一键撞击说明池流水落后于已发号（运维/迁移问题），不能自动跳过这个号
    const message = String((error as Error)?.message ?? error);
    if (/UNIQUE/i.test(message)) {
      throw miError('MI_POOL_CONFIG_MISMATCH', `号池流水与已发号冲突（${plmNo}），请先核对号池`, [
        { field: 'reservedCode', message: message.slice(0, 160) },
      ]);
    }
    throw error;
  }
}

/**
 * 同步预留（单建公共入口）。
 * 自己开事务：`BEGIN IMMEDIATE` 先拿写锁，避免两个连接同时读到同一个 next_value。
 */
export function reservePlmNo(
  db: SqlDatabase,
  actor: ActorContext,
  input: ReservePlmNoInput,
  now: string,
): Reservation {
  assertReserveInput(input);
  if (db.inTransaction) {
    // 预留必须独立提交：混进调用方事务会破坏"业务失败号不回收"的语义
    throw miError('MI_RESERVATION_INVALID', '预留必须在独立事务中执行，不能嵌套在调用方事务里');
  }
  const work = db.transaction(() => reserveWithinTransaction(db, actor, input, now));
  return work.immediate();
}
