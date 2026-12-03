import type { Db } from './database';
import { AppError } from './errors';
import { now } from './http';

 

export type CodePrefix = '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9';

/**
 * 取一个正式编码。
 * 必须在事务内调用（better-sqlite3 的 db.transaction 已保证）。
 * 返回编码字符串，如 `10000007723`。
 */
export function allocateCode(db: Db, prefix: CodePrefix): string {
  // 先取号段（事务内天然串行）
  const segment = db.prepare('SELECT next_value FROM md_code_segment WHERE prefix = $1').get(prefix) as { next_value: number } | undefined;
  if (!segment) throw AppError.badRequest(`财务大类 ${prefix} 未配置号段`);

  const value = segment.next_value;

  // 推进号段（同一事务内，原子）
  db.prepare('UPDATE md_code_segment SET next_value = next_value + 1, updated_at = $1 WHERE prefix = $2').run(now(), prefix);

  // 拼接编码：1 位大类 + 10 位流水
  const code = `${prefix}${String(value).padStart(10, '0')}`;

  // 唯一性校验（数据库 UNIQUE 兜底，这里提前给出友好报错）
  if (db.prepare('SELECT 1 FROM md_material WHERE mat_code = $1').get(code)) {
    // 理论上不该发生（号段推进后不会重复），但如果发生，作废保留
    db.prepare('INSERT INTO md_code_retired (mat_code, reason, retired_at) VALUES ($1, $2, $3) ON CONFLICT (mat_code) DO NOTHING').run(code, '取号冲突作废', now());
    throw AppError.conflict(`编码 ${code} 冲突，已作废保留`);
  }

  return code;
}

/**
 * 取一个临时编码（TMP- 前缀）。
 * 临时号与正式号分池，格式：`TMP-{timestamp}-{random}`。
 */
export function allocateTempCode(): string {
  const timestamp = Date.now();
  const random = Math.random().toString(36).slice(2, 8).toUpperCase();
  return `TMP-${timestamp}-${random}`;
}

/**
 * 作废一个编码（取号成功但后续失败时调用）。
 * 号码保留在废号表中，永不复用。
 */
export function retireCode(db: Db, matCode: string, reason: string): void {
  db.prepare('INSERT INTO md_code_retired (mat_code, reason, retired_at) VALUES ($1, $2, $3) ON CONFLICT (mat_code) DO NOTHING').run(matCode, reason, now());
}

/**
 * 校验编码格式是否合法。
 * 正式号：1 位数字 + 10 位数字 = 11 位纯数字。
 * 临时号：TMP- 前缀。
 */
export function isValidCode(code: string): boolean {
  if (code.startsWith('TMP-')) return true;
  return /^[1-9]\d{10}$/.test(code);
}

/** 是否为临时号 */
export function isTempCode(code: string): boolean {
  return code.startsWith('TMP-');
}
