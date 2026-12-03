/**
 * 旧入口身份守卫（B3C2-A）。
 *
 * 背景：新模型对象（`identity_model='stable_v1'`）在库里就是一个 `status='draft'`、
 * `mat_code IS NULL` 的行。旧入口看不到这个区别，只会按"草稿可改"放行 ——
 * 整行改名会把主档名与占用键改漂、批量移动会改分类、变更单会直写字段，
 * 而这些都不经过新内核的占用/版本协调。
 *
 * 本文件把"这条写入是否允许落在该对象上"收敛成一处：
 *  - **只保护 stable_v1**：legacy 对象行为完全不变；
 *  - **显式 schema 能力检测**：v16 没有 `identity_model` 列时直接判定"不具备能力"，
 *    全部放行（旧库照常跑）；**不捕获所有数据库异常后默认放行**；
 *  - **整笔拒绝**：批量/归并/移动这类多对象动作，只要任一对象是 stable_v1，
 *    在**任何写入之前**抛错，不会先改一半 legacy 再失败；
 *  - **不泄露不可见对象**：错误只说"涉及 N 个新模型对象"，不返回 id/料号/名称。
 */
import type { Db } from '../../core/database';
import { AppError, CONFLICT_CODES } from '../../core/errors';

/** 每种库只探测一次，避免每次写都跑 PRAGMA */
const capabilityCache = new WeakMap<object, boolean>();

/**
 * 显式能力检测：`md_material` 是否存在 `identity_model` 列。
 *
 * 判据只有两条且都是**确定性**的（表在 + 列在），不靠 try/catch 猜：
 *  - 表不存在 → 这个库还没有物料表，旧路径无从写入，按"不具备能力"处理；
 *  - 列不存在（v16）→ 库里不可能有 stable_v1 对象，守卫放行。
 */
export function supportsIdentityModel(db: Db): boolean {
  const cached = capabilityCache.get(db as unknown as object);
  if (cached !== undefined) return cached;

  const table = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'md_material'",
  ).get() as { name: string } | undefined;
  if (!table) {
    capabilityCache.set(db as unknown as object, false);
    return false;
  }
  const columns = db.prepare('PRAGMA table_info(md_material)').all() as Array<{ name: string }>;
  const supported = columns.some((column) => column.name === 'identity_model');
  capabilityCache.set(db as unknown as object, supported);
  return supported;
}

/** 该对象是否为新模型身份（无能力检测时恒为 false） */
export function isStableIdentity(db: Db, materialId: number): boolean {
  if (!supportsIdentityModel(db)) return false;
  const row = db.prepare('SELECT identity_model FROM md_material WHERE id = $1')
    .get(materialId) as { identity_model: string | null } | undefined;
  return row?.identity_model === 'stable_v1';
}

/** 统计一组 id 里有多少新模型对象（不返回明细，避免泄露不可见对象） */
export function countStableIdentities(db: Db, materialIds: readonly number[]): number {
  if (!supportsIdentityModel(db) || materialIds.length === 0) return 0;
  const unique = [...new Set(materialIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (!unique.length) return 0;
  const placeholders = unique.map((_, index) => `$${index + 1}`).join(',');
  const row = db.prepare(`
    SELECT COUNT(*) AS c FROM md_material
    WHERE id IN (${placeholders}) AND identity_model = 'stable_v1'
  `).get(...unique) as { c: number };
  return Number(row.c);
}

function conflict(detail: string): AppError {
  return AppError.conflict(detail, undefined, CONFLICT_CODES.materialIdentity);
}

/**
 * 单对象守卫：目标必须不是 stable_v1。
 * @param entry 入口标识，写进错误信息便于定位（例如 `submit`、`bulk-move`）
 */
export function assertLegacyWritable(db: Db, materialId: number, entry: string): void {
  if (isStableIdentity(db, materialId)) {
    throw conflict(
      `该物料属于新模型（稳定身份），不能通过旧入口「${entry}」修改。`
      + '新模型对象的草稿内容、状态与归类由新接口维护；旧入口只处理历史对象。',
    );
  }
}

/** 多对象守卫：任一命中即在写入前整笔拒绝 */
export function assertAllLegacyWritable(db: Db, materialIds: readonly number[], entry: string): void {
  const hits = countStableIdentities(db, materialIds);
  if (hits > 0) {
    throw conflict(
      `本次操作涉及 ${hits} 个新模型对象，整批拒绝（旧入口「${entry}」只处理历史对象）。`
      + '请改为逐条在新接口中处理，或先完成历史对象与新模型的切流。',
    );
  }
}

/**
 * 归并这类"源 + 目标"动作：`goldenMatId` 与全部 `mergedIds` 一起检查。
 * 与 `assertAllLegacyWritable` 分开命名，是为了在日志/审计里能看出是哪种动作。
 */
export function assertMergeLegacyWritable(
  db: Db,
  goldenMatId: number,
  mergedMatIds: readonly number[],
  entry = 'merge',
): void {
  assertAllLegacyWritable(db, [goldenMatId, ...mergedMatIds], entry);
}
