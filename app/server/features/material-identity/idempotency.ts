/**
 * 幂等记录的读写。
 *
 * 复用既有 `ws_idempotency(user_id, action, request_id, fingerprint, result, created_at)`：
 *  - 同键同指纹 → 返回原结果（`replayed=true`）；
 *  - 同键不同指纹 → `IDEMPOTENCY_CONFLICT`，不执行；
 *  - **记录与业务结果同一事务提交**：提交后应答丢失，重放能拿到原结果。
 *
 * 注意顺序：重放要先重新鉴权再查结果（由调用方保证），不能把缓存结果
 * 当成"权限也一并缓存"——撤权后重放必须 403。
 */
import type { SqlDatabase } from '../../core/db/sqlite';
import { miError } from './errors';

export type IdempotencyHit = {
  fingerprint: string;
  result: unknown;
};

export function readIdempotency(
  db: SqlDatabase,
  userId: number,
  action: string,
  requestId: string,
): IdempotencyHit | null {
  const row = db.prepare(`
    SELECT fingerprint, result FROM ws_idempotency
    WHERE user_id = $1 AND action = $2 AND request_id = $3
  `).get(userId, action, requestId) as { fingerprint: string; result: string } | undefined;
  if (!row) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.result);
  } catch {
    // 结果本身坏了说明数据不可信，不能猜一个"成功"返回
    throw miError('MI_CONSISTENCY_VIOLATION', '幂等结果不是合法 JSON，拒绝重放', [
      { field: 'ws_idempotency.result', message: 'JSON 解析失败' },
    ]);
  }
  return { fingerprint: row.fingerprint, result: parsed };
}

export function assertSameFingerprint(hit: IdempotencyHit, fingerprint: string): void {
  if (hit.fingerprint !== fingerprint) {
    throw miError('MI_IDEMPOTENCY_CONFLICT', '同一请求键对应了不同内容；换新键或恢复原内容', [
      { field: 'requestId', message: '同键不同指纹' },
    ]);
  }
}

export function writeIdempotency(
  db: SqlDatabase,
  entry: {
    userId: number;
    action: string;
    requestId: string;
    fingerprint: string;
    result: unknown;
    at: string;
  },
): void {
  db.prepare(`
    INSERT INTO ws_idempotency (user_id, action, request_id, fingerprint, result, created_at)
    VALUES ($1, $2, $3, $4, $5, $6)
  `).run(entry.userId, entry.action, entry.requestId, entry.fingerprint, JSON.stringify(entry.result), entry.at);
}

/**
 * 把一条**已存在的**记录改成最终结果（批量用：预留事务先落"意图"，业务事务再补结果）。
 *
 * 必须恰好命中一行：命中 0 行说明意图记录丢了，那是账本不一致，不能当成"写成功了"。
 */
export function completeIdempotency(
  db: SqlDatabase,
  entry: {
    userId: number;
    action: string;
    requestId: string;
    result: unknown;
  },
): void {
  const info = db.prepare(`
    UPDATE ws_idempotency SET result = $1
    WHERE user_id = $2 AND action = $3 AND request_id = $4
  `).run(JSON.stringify(entry.result), entry.userId, entry.action, entry.requestId);
  if (info.changes !== 1) {
    throw miError('MI_CONSISTENCY_VIOLATION', '幂等记录缺失，无法补写批次结果；整笔回滚', [
      { field: 'ws_idempotency', message: `changes=${info.changes}` },
    ]);
  }
}

/**
 * 批量"意图"记录的状态判定。
 *
 * 预留事务先写 `{ __status: 'pending' }`，业务事务成功后改为最终结果。
 * 读到 pending = **同内容重试**（继续执行），不是"已经成功"。
 */
export type BatchIntentState =
  | { status: 'pending'; payload: Record<string, unknown> }
  | { status: 'done'; payload: unknown };

export function readBatchIntent(result: unknown): BatchIntentState {
  if (result && typeof result === 'object' && (result as { __status?: unknown }).__status === 'pending') {
    return { status: 'pending', payload: result as Record<string, unknown> };
  }
  return { status: 'done', payload: result };
}
