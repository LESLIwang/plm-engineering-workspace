/**
 * 预留盘点的**只读**查询。
 *
 * 为什么要有它：号一旦预留就不回收（业务失败也留着 `reserved`），
 * 运维必须能回答"哪些号占着、被谁、什么时候、属于哪个批次"。
 * 但盘点**不是回收**：
 *  - 不写库、不自动 `void`、不释放号码、不生成界面；
 *  - `reserved` 不等于"可回收"——是否作废是业务决定，不是统计命令的副作用。
 *
 * 只读性由实现方式保证（全为 SELECT），并由测试用**只读连接**跑一遍证明：
 * 若这里偷偷写库，只读连接会直接抛 SQLITE_READONLY。
 */
import type { SqlDatabase } from '../../core/db/sqlite';
import { miError } from './errors';

export type ReservationStatus = 'reserved' | 'consumed' | 'void';

export type ReservationQuery = {
  status?: ReservationStatus;
  /** 精确匹配行操作键（单建是 `create:<key>`，批量是 `batch:<batchKey>:<行键>`） */
  operationKey?: string;
  /** 前缀匹配（用 substr 比较，避免 LIKE 通配符被当成语法） */
  operationKeyPrefix?: string;
  batchKey?: string;
  requestedBy?: number;
   
  reservedFrom?: string;
  reservedTo?: string;
  /** 默认 50，上限 500；超出上限按上限截断并在 `clamped=true` 标记 */
  limit?: number;
  offset?: number;
  /** 默认按 reserved_at 倒序（最近的在前） */
  order?: 'asc' | 'desc';
};

export type ReservationRow = {
  id: number;
  poolKey: string;
  reservedCode: string;
  operationKey: string;
  requestedBy: number;
  status: ReservationStatus;
  batchKey: string | null;
  materialId: number | null;
  revisionId: number | null;
  reservedAt: string;
  consumedAt: string | null;
  voidedAt: string | null;
  voidReason: string | null;
};

export type ReservationInventory = {
  rows: ReservationRow[];
  /** 符合筛选条件的总数 */
  matchedTotal: number;
  limit: number;
  offset: number;
  clamped: boolean;
  /** 全表按状态的计数（不受筛选影响，便于看账本全貌） */
  ledger: { reserved: number; consumed: number; void: number; all: number };
  oldestReservedAt: string | null;
  newestReservedAt: string | null;
  readOnly: true;
  note: string;
};

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

const NOTE = '本命令只读：不写库、不自动作废、不释放号码；reserved 不等于可回收，是否作废需人工决定。';

/**
 * `batch_key` 是普通文本列，**只在同一用户内唯一**（幂等键与预留唯一键都带用户）。
 * 只按 `batchKey` 查时，结果可能是多个用户的同名批次——这是账本视图，不当作"某一批"。
 */
const BATCH_KEY_SCOPE_NOTE = '注意：batchKey 只在同一用户内唯一；本查询未限定 requestedBy，可能包含多个用户的同名批次。';

function toRow(raw: Record<string, unknown>): ReservationRow {
  return {
    id: Number(raw.id),
    poolKey: String(raw.pool_key),
    reservedCode: String(raw.reserved_code),
    operationKey: String(raw.operation_key),
    requestedBy: Number(raw.requested_by),
    status: raw.status as ReservationStatus,
    batchKey: raw.batch_key === null || raw.batch_key === undefined ? null : String(raw.batch_key),
    materialId: raw.material_id === null || raw.material_id === undefined ? null : Number(raw.material_id),
    revisionId: raw.revision_id === null || raw.revision_id === undefined ? null : Number(raw.revision_id),
    reservedAt: String(raw.reserved_at),
    consumedAt: raw.consumed_at === null || raw.consumed_at === undefined ? null : String(raw.consumed_at),
    voidedAt: raw.voided_at === null || raw.voided_at === undefined ? null : String(raw.voided_at),
    voidReason: raw.void_reason === null || raw.void_reason === undefined ? null : String(raw.void_reason),
  };
}

function countByStatus(db: SqlDatabase, status: ReservationStatus): number {
  const row = db.prepare('SELECT COUNT(*) AS c FROM md_plm_code_reservation WHERE status = $1')
    .get(status) as { c: number } | undefined;
  return Number(row?.c ?? 0);
}

export function listReservations(
  db: SqlDatabase,
  query: ReservationQuery = {},
): ReservationInventory {
  if (!db || typeof db.prepare !== 'function') {
    throw miError('MI_DEPENDENCY_MISSING', '盘点需要显式传入数据库连接');
  }

  const requestedLimit = query.limit ?? DEFAULT_LIMIT;
  if (!Number.isFinite(requestedLimit) || requestedLimit < 1) {
    throw miError('MI_VALIDATION_FAILED', `分页上限不合法：${String(query.limit)}`);
  }
  const offset = query.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) {
    throw miError('MI_VALIDATION_FAILED', `分页偏移不合法：${String(query.offset)}`);
  }
  const limited = Math.min(Math.floor(requestedLimit), MAX_LIMIT);
  const clamped = Math.floor(requestedLimit) > MAX_LIMIT;

  if (query.status && !['reserved', 'consumed', 'void'].includes(query.status)) {
    throw miError('MI_VALIDATION_FAILED', `未知的预留状态：${String(query.status)}`);
  }

  const where: string[] = [];
  const params: unknown[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  if (query.status) where.push(`status = ${bind(query.status)}`);
  if (query.operationKey) where.push(`operation_key = ${bind(query.operationKey)}`);
  if (query.operationKeyPrefix) {
    const placeholder = bind(query.operationKeyPrefix);
    where.push(`substr(operation_key, 1, length(${placeholder})) = ${placeholder}`);
  }
  if (query.batchKey) where.push(`batch_key = ${bind(query.batchKey)}`);
  if (typeof query.requestedBy === 'number') where.push(`requested_by = ${bind(query.requestedBy)}`);
  if (query.reservedFrom) where.push(`reserved_at >= ${bind(query.reservedFrom)}`);
  if (query.reservedTo) where.push(`reserved_at <= ${bind(query.reservedTo)}`);

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const direction = query.order === 'asc' ? 'ASC' : 'DESC';

  const matched = db.prepare(`SELECT COUNT(*) AS c FROM md_plm_code_reservation ${whereSql}`)
    .get(...params) as { c: number } | undefined;

  const rows = db.prepare(`
    SELECT id, pool_key, reserved_code, operation_key, requested_by, status, batch_key,
           material_id, revision_id, reserved_at, consumed_at, voided_at, void_reason
    FROM md_plm_code_reservation
    ${whereSql}
    ORDER BY reserved_at ${direction}, id ${direction}
    LIMIT ${bind(limited)} OFFSET ${bind(offset)}
  `).all(...params) as Array<Record<string, unknown>>;

  const span = db.prepare(`
    SELECT MIN(reserved_at) AS oldest, MAX(reserved_at) AS newest
    FROM md_plm_code_reservation
  `).get() as { oldest: string | null; newest: string | null } | undefined;

  const reserved = countByStatus(db, 'reserved');
  const consumed = countByStatus(db, 'consumed');
  const voided = countByStatus(db, 'void');

  const note = query.batchKey && typeof query.requestedBy !== 'number'
    ? `${NOTE} ${BATCH_KEY_SCOPE_NOTE}`
    : NOTE;

  return {
    rows: rows.map(toRow),
    matchedTotal: Number(matched?.c ?? 0),
    limit: limited,
    offset,
    clamped,
    ledger: { reserved, consumed, void: voided, all: reserved + consumed + voided },
    oldestReservedAt: span?.oldest ?? null,
    newestReservedAt: span?.newest ?? null,
    readOnly: true,
    note,
  };
}
