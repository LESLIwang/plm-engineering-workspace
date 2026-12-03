/**
 * 可移植内省：结构与列的查询。
 *
 * `sqlite_master` / `PRAGMA table_info` 是 SQLite 专有，写进业务 SQL 里就锁死了 PG 迁移；
 * 这里按驱动方言分支，业务代码只调用这些函数。SQL 文本本身仍用各自方言书写
 * （PG 分支不走方言编译，直接交给 pg 驱动）。
 */
import type { SqlDatabase } from './sqlite';

type Row = Record<string, any>;

/** 用户表数量（不含 sqlite 内部表 / PG 系统表） */
export function countUserTables(db: SqlDatabase): number {
  if (db.dialect === 'postgres') {
    const row = db.prepare(
      "SELECT COUNT(*)::int AS c FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'",
    ).get() as Row | undefined;
    return Number(row?.c ?? 0);
  }
  const row = db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table'").get() as Row | undefined;
  return Number(row?.c ?? 0);
}

/** 表是否存在 */
export function tableExists(db: SqlDatabase, table: string): boolean {
  if (db.dialect === 'postgres') {
    const row = db.prepare(
      'SELECT 1 AS hit FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1',
    ).get(table) as Row | undefined;
    return Boolean(row);
  }
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = $1").get(table) as Row | undefined;
  return Boolean(row);
}

/** 列名列表（用于"按需 ALTER TABLE ADD COLUMN"这类升级逻辑） */
export function tableColumns(db: SqlDatabase, table: string): string[] {
  if (db.dialect === 'postgres') {
    const rows = db.prepare(
      'SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position',
    ).all(table) as Row[];
    return rows.map((row) => String(row.name));
  }
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
  return rows.map((row) => String(row.name));
}
