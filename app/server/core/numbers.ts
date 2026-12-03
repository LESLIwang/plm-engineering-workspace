import type { Db } from './database';

export function nextNumber(db: Db, table: string, column: string, prefix: string, width = 4): string {
  const row = db.prepare(`SELECT ${column} AS value FROM ${table} ORDER BY id DESC LIMIT 1`).get() as { value?: string } | undefined;
  const last = Number(row?.value?.match(/(\d+)$/)?.[1] || 0);
  return `${prefix}${String(last + 1).padStart(width, '0')}`;
}

export function monthPrefix(prefix: string): string {
  const date = new Date();
  return `${prefix}-${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}-`;
}
