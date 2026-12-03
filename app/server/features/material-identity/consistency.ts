/**
 * 提交前一致性检查（唯一协调器的一部分）。
 *
 * 为什么需要它：SQL 只能逐行/逐键兜底，管不了"一次改名要同时改主档名、
 * 版本键、占用"这种跨表不变量；PG 有延迟约束、SQLite 没有。
 * 所以每次写事务在 COMMIT 前统一核对一次**本次受影响对象**的最终状态，
 * 任何一项不成立就整笔回滚——不是记一条审计告警后继续提交。
 *
 * 检查的是"将要提交的事实"，不是调用方声称做了什么：
 *  - 主档：身份、永久号、名称；
 *  - 版本：归属、状态、键、类型/类别快照；
 *  - 指针：当前草稿指向；
 *  - 占用：active 唯一且属于本料；
 *  - 预留：已消费、号与物料一致、归属一致；
 *  - 幂等：本次结果已落记录。
 */
import type { SqlDatabase } from '../../core/db/sqlite';
import { miError } from './errors';

export type ConsistencyIssue = { check: string; message: string };

export type CreateConsistencyExpectation = {
  materialId: number;
  revisionId: number;
  reservationId: number;
  plmNo: string;
  nameKey: string;
  specKey: string;
  idempotency?: { userId: number; action: string; requestId: string; fingerprint: string };
};

export type RenameConsistencyExpectation = {
  materialId: number;
  revisionId: number;
  newNameKey: string;
  oldNameKey: string;
  specKey: string;
  expectedLockVersion: number;
  idempotency?: { userId: number; action: string; requestId: string; fingerprint: string };
};

function push(issues: ConsistencyIssue[], check: string, message: string): void {
  issues.push({ check, message });
}

function count(db: SqlDatabase, sql: string, ...params: unknown[]): number {
  const row = db.prepare(sql).get(...params) as { c: number } | undefined;
  return Number(row?.c ?? 0);
}

export function collectCreateViolations(
  db: SqlDatabase,
  expected: CreateConsistencyExpectation,
): ConsistencyIssue[] {
  const issues: ConsistencyIssue[] = [];

  const material = db.prepare(`
    SELECT id, mat_name, plm_no, identity_model, content_owner, financial_category, engineering_type_id, deleted_at
    FROM md_material WHERE id = $1
  `).get(expected.materialId) as {
    id: number; mat_name: string; plm_no: string | null; identity_model: string; content_owner: string;
    financial_category: number | null; engineering_type_id: string | null; deleted_at: string | null;
  } | undefined;

  if (!material) {
    push(issues, 'material.exists', '主档不存在');
  } else {
    if (material.identity_model !== 'stable_v1') push(issues, 'material.identity', `identity_model=${material.identity_model}`);
    if (material.content_owner !== 'revision') push(issues, 'material.owner', `content_owner=${material.content_owner}`);
    if (material.plm_no !== expected.plmNo) push(issues, 'material.plm_no', `plm_no=${material.plm_no}，预留=${expected.plmNo}`);
    if (material.mat_name !== expected.nameKey) push(issues, 'material.name', `主档名与名称键不一致`);
    if (material.financial_category === null) push(issues, 'material.category', '财务类别为空');
    if (material.engineering_type_id === null) push(issues, 'material.engineering_type', '工程类型为空');
    if (material.deleted_at !== null) push(issues, 'material.deleted', '主档已被标记删除');
  }

  const revision = db.prepare(`
    SELECT id, material_id, status, name_key, spec_key, engineering_type_id, financial_category, revision_label
    FROM md_material_revision WHERE id = $1
  `).get(expected.revisionId) as {
    id: number; material_id: number; status: string; name_key: string; spec_key: string;
    engineering_type_id: string; financial_category: number; revision_label: string | null;
  } | undefined;

  if (!revision) {
    push(issues, 'revision.exists', '草稿版本不存在');
  } else {
    if (Number(revision.material_id) !== expected.materialId) push(issues, 'revision.material', '版本不属于该物料');
    if (revision.status !== 'draft') push(issues, 'revision.status', `status=${revision.status}`);
    if (revision.name_key !== expected.nameKey) push(issues, 'revision.name_key', '版本名称键与预期不一致');
    if (revision.spec_key !== expected.specKey) push(issues, 'revision.spec_key', '版本规格键与预期不一致');
    if (revision.revision_label !== null) push(issues, 'revision.label', '草稿不应有 A 标签');
    if (material) {
      if (revision.engineering_type_id !== material.engineering_type_id) push(issues, 'revision.engineering_type', '版本工程类型与主档不一致');
      if (Number(revision.financial_category) !== Number(material.financial_category)) push(issues, 'revision.category', '版本财务类别与主档不一致');
    }
  }

  const pointer = db.prepare('SELECT current_draft_revision_id FROM md_material_pointer WHERE material_id = $1')
    .get(expected.materialId) as { current_draft_revision_id: number | null } | undefined;
  if (!pointer) {
    push(issues, 'pointer.exists', '缺少当前指针行');
  } else if (Number(pointer.current_draft_revision_id) !== expected.revisionId) {
    push(issues, 'pointer.draft', '当前草稿指针未指向本次版本');
  }

  const active = db.prepare(`
    SELECT id, material_id, first_revision_id FROM md_material_occupancy
    WHERE name_key = $1 AND spec_key = $2 AND state = 'active'
  `).all(expected.nameKey, expected.specKey) as Array<{ id: number; material_id: number; first_revision_id: number | null }>;
  if (active.length !== 1) {
    push(issues, 'occupancy.active', `active 占用行数=${active.length}（应为 1）`);
  } else {
    if (Number(active[0]!.material_id) !== expected.materialId) push(issues, 'occupancy.owner', 'active 占用不属于本料');
    if (Number(active[0]!.first_revision_id) !== expected.revisionId) push(issues, 'occupancy.first_revision', '占用首引版本不是本次草稿');
  }

  const consumed = db.prepare(`
    SELECT id, reserved_code, status, material_id, revision_id, consumed_at
    FROM md_plm_code_reservation WHERE id = $1
  `).get(expected.reservationId) as {
    id: number; reserved_code: string; status: string; material_id: number | null;
    revision_id: number | null; consumed_at: string | null;
  } | undefined;
  if (!consumed) {
    push(issues, 'reservation.exists', '预留不存在');
  } else {
    if (consumed.status !== 'consumed') push(issues, 'reservation.status', `status=${consumed.status}`);
    if (consumed.reserved_code !== expected.plmNo) push(issues, 'reservation.code', '预留号与永久号不一致');
    if (Number(consumed.material_id) !== expected.materialId) push(issues, 'reservation.material', '预留未归属本料');
    if (Number(consumed.revision_id) !== expected.revisionId) push(issues, 'reservation.revision', '预留未归属本次版本');
    if (!consumed.consumed_at) push(issues, 'reservation.consumed_at', '缺少消费时间');
  }

  if (count(db, 'SELECT COUNT(*) AS c FROM md_plm_code_reservation WHERE material_id = $1 AND status = $2', expected.materialId, 'consumed') !== 1) {
    push(issues, 'reservation.one_per_material', '同一物料的已消费预留不是恰好一条');
  }

  if (expected.idempotency) {
    const idem = db.prepare(`
      SELECT fingerprint FROM ws_idempotency WHERE user_id = $1 AND action = $2 AND request_id = $3
    `).get(expected.idempotency.userId, expected.idempotency.action, expected.idempotency.requestId) as { fingerprint: string } | undefined;
    if (!idem) push(issues, 'idempotency.exists', '缺少幂等记录');
    else if (idem.fingerprint !== expected.idempotency.fingerprint) push(issues, 'idempotency.fingerprint', '幂等指纹不一致');
  }

  return issues;
}

export function collectRenameViolations(
  db: SqlDatabase,
  expected: RenameConsistencyExpectation,
): ConsistencyIssue[] {
  const issues: ConsistencyIssue[] = [];

  const material = db.prepare(`
    SELECT id, mat_name, identity_model, deleted_at FROM md_material WHERE id = $1
  `).get(expected.materialId) as {
    id: number; mat_name: string; identity_model: string; deleted_at: string | null;
  } | undefined;
  if (!material) push(issues, 'material.exists', '主档不存在');
  else {
    if (material.identity_model !== 'stable_v1') push(issues, 'material.identity', `identity_model=${material.identity_model}`);
    if (material.deleted_at !== null) push(issues, 'material.deleted', '主档已被标记删除');
    if (material.mat_name !== expected.newNameKey) push(issues, 'material.name', '主档名称未同步到新名');
  }

  const revision = db.prepare(`
    SELECT id, material_id, status, name_key, spec_key, lock_version FROM md_material_revision WHERE id = $1
  `).get(expected.revisionId) as {
    id: number; material_id: number; status: string; name_key: string; spec_key: string; lock_version: number;
  } | undefined;
  if (!revision) push(issues, 'revision.exists', '草稿版本不存在');
  else {
    if (Number(revision.material_id) !== expected.materialId) push(issues, 'revision.material', '版本不属于该物料');
    if (revision.status !== 'draft') push(issues, 'revision.status', `status=${revision.status}`);
    if (revision.name_key !== expected.newNameKey) push(issues, 'revision.name_key', '版本名称键未同步到新名');
    if (revision.spec_key !== expected.specKey) push(issues, 'revision.spec_key', '规格键被意外改动');
    if (Number(revision.lock_version) !== expected.expectedLockVersion) push(issues, 'revision.lock', '乐观锁值未按预期递增');
  }

  const frozen = count(db, `
    SELECT COUNT(*) AS c FROM md_material_revision
    WHERE material_id = $1 AND status IN ('frozen','published')
  `, expected.materialId);
  if (frozen !== 0) push(issues, 'revision.no_frozen', `已存在 ${frozen} 个冻结/已发布版本，不应允许改名`);

  const pointer = db.prepare('SELECT current_draft_revision_id FROM md_material_pointer WHERE material_id = $1')
    .get(expected.materialId) as { current_draft_revision_id: number | null } | undefined;
  if (!pointer || Number(pointer.current_draft_revision_id) !== expected.revisionId) {
    push(issues, 'pointer.draft', '当前草稿指针未指向本次版本');
  }

  const newActive = db.prepare(`
    SELECT id, material_id FROM md_material_occupancy
    WHERE name_key = $1 AND spec_key = $2 AND state = 'active'
  `).all(expected.newNameKey, expected.specKey) as Array<{ id: number; material_id: number }>;
  if (newActive.length !== 1) push(issues, 'occupancy.new', `新键 active 行数=${newActive.length}（应为 1）`);
  else if (Number(newActive[0]!.material_id) !== expected.materialId) push(issues, 'occupancy.new_owner', '新键 active 不属于本料');

  if (expected.oldNameKey !== expected.newNameKey) {
    const oldActive = count(db, `
      SELECT COUNT(*) AS c FROM md_material_occupancy
      WHERE material_id = $1 AND name_key = $2 AND spec_key = $3 AND state = 'active'
    `, expected.materialId, expected.oldNameKey, expected.specKey);
    if (oldActive !== 0) push(issues, 'occupancy.old_released', '旧键仍处于 active');
  }

  if (expected.idempotency) {
    const idem = db.prepare(`
      SELECT fingerprint FROM ws_idempotency WHERE user_id = $1 AND action = $2 AND request_id = $3
    `).get(expected.idempotency.userId, expected.idempotency.action, expected.idempotency.requestId) as { fingerprint: string } | undefined;
    if (!idem) push(issues, 'idempotency.exists', '缺少幂等记录');
    else if (idem.fingerprint !== expected.idempotency.fingerprint) push(issues, 'idempotency.fingerprint', '幂等指纹不一致');
  }

  return issues;
}

export type BatchConsistencyExpectation = {
  batchKey: string;
  /**
   * 批次键**只在同一用户内唯一**：`ws_idempotency` 的主键是 `(user_id, action, request_id)`，
   * 预留的唯一键是 `(requested_by, operation_key)`。
   * 所以批次级统计必须按 `(batch_key, requested_by)` 限定；
   * 少了这个条件，第二个用户用同名 `batchKey` 会被判成"自身不一致"而永久失败。
   */
  requestedBy: number;
  lineCount: number;
  items: Array<{ lineNo: number; materialId: number; revisionId: number; plmNo: string }>;
  idempotency: { userId: number; action: string; requestId: string; fingerprint: string };
};

/**
 * 批次级一致性：除了逐行调用 `collectCreateViolations`，还要证明
 * "这一批的 N 行 = N 颗料 = N 条已消费预留"，且没有一行是别人的号。
 *
 * 作用域：**必须带 `requestedBy`**。`batch_key` 是普通文本列、没有用户前缀（保留原键格式），
 * 同一字符串可以被不同用户各用一次；只按 `batch_key` 统计会把另一个用户的预留算进来。
 */
export function collectBatchViolations(
  db: SqlDatabase,
  expected: BatchConsistencyExpectation,
): ConsistencyIssue[] {
  const issues: ConsistencyIssue[] = [];
  const items = expected.items;

  if (items.length !== expected.lineCount) {
    push(issues, 'batch.line_count', `结果行数=${items.length}，请求行数=${expected.lineCount}`);
  }
  if (new Set(items.map((item) => item.lineNo)).size !== items.length) {
    push(issues, 'batch.line_no_unique', '结果里出现重复行号');
  }
  if (new Set(items.map((item) => item.materialId)).size !== items.length) {
    push(issues, 'batch.material_unique', '一批里出现重复 materialId');
  }
  if (new Set(items.map((item) => item.plmNo)).size !== items.length) {
    push(issues, 'batch.plm_no_unique', '一批里出现重复永久号');
  }

  const rows = db.prepare(`
    SELECT reserved_code, status, material_id, revision_id
    FROM md_plm_code_reservation
    WHERE batch_key = $1 AND requested_by = $2
  `).all(expected.batchKey, expected.requestedBy) as Array<{
    reserved_code: string; status: string; material_id: number | null; revision_id: number | null;
  }>;

  const consumed = rows.filter((row) => row.status === 'consumed');
  if (rows.length !== expected.lineCount) {
    push(issues, 'batch.reservation_count',
      `用户 ${expected.requestedBy} 的批次 ${expected.batchKey} 下预留行数=${rows.length}（应为 ${expected.lineCount}）`);
  }
  if (consumed.length !== expected.lineCount) {
    push(issues, 'batch.reservation_consumed',
      `用户 ${expected.requestedBy} 的已消费预留=${consumed.length}（应为 ${expected.lineCount}）`);
  }

  for (const item of items) {
    const hit = consumed.find((row) => row.reserved_code === item.plmNo);
    if (!hit) {
      push(issues, 'batch.reservation_missing', `第 ${item.lineNo} 行的号没有对应的已消费预留`);
      continue;
    }
    if (Number(hit.material_id) !== item.materialId) {
      push(issues, 'batch.reservation_material', `第 ${item.lineNo} 行的预留未归属该物料`);
    }
    if (Number(hit.revision_id) !== item.revisionId) {
      push(issues, 'batch.reservation_revision', `第 ${item.lineNo} 行的预留未归属该版本`);
    }
  }

  const idem = db.prepare(`
    SELECT fingerprint, result FROM ws_idempotency
    WHERE user_id = $1 AND action = $2 AND request_id = $3
  `).get(expected.idempotency.userId, expected.idempotency.action, expected.idempotency.requestId) as
    { fingerprint: string; result: string } | undefined;
  if (!idem) {
    push(issues, 'batch.idempotency_exists', '缺少批次幂等记录');
  } else {
    if (idem.fingerprint !== expected.idempotency.fingerprint) {
      push(issues, 'batch.idempotency_fingerprint', '批次幂等指纹不一致');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(idem.result);
    } catch {
      push(issues, 'batch.idempotency_json', '批次幂等结果不是合法 JSON');
      parsed = null;
    }
    if (parsed && typeof parsed === 'object' && (parsed as { __status?: unknown }).__status === 'pending') {
      push(issues, 'batch.idempotency_pending', '提交前仍是 pending 意图，未写入最终结果');
    }
  }

  return issues;
}

export function assertNoViolations(scope: string, issues: ConsistencyIssue[]): void {
  if (!issues.length) return;
  throw miError(
    'MI_CONSISTENCY_VIOLATION',
    `${scope} 提交前一致性检查未通过（${issues.length} 项），整笔已回滚`,
    issues.map((issue) => ({ field: issue.check, message: issue.message })),
  );
}
