import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { hiddenIdSubquerySql } from '../workspace/material-visibility';

 

export type AuditEntry = {
  id: number;
  entity_type: string;
  entity_id: number;
  action: string;
  before_value: string | null;
  after_value: string | null;
  operator: string | null;
  entry_point: string | null;
  reason: string | null;
  created_at: string;
};

/** 记录审计日志 */
export function audit(db: Db, entry: {
  entity_type: string;
  entity_id: number;
  action: string;
  before_value?: unknown;
  after_value?: unknown;
  operator?: string;
  entry_point?: string;
  reason?: string;
}): void {
  db.prepare(`
    INSERT INTO md_audit_log (entity_type, entity_id, action, before_value, after_value, operator, entry_point, reason, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
  `).run(
    entry.entity_type,
    entry.entity_id,
    entry.action,
    entry.before_value !== undefined ? JSON.stringify(entry.before_value) : null,
    entry.after_value !== undefined ? JSON.stringify(entry.after_value) : null,
    entry.operator ?? null,
    entry.entry_point ?? null,
    entry.reason?.trim() || null,
    now(),
  );
}

/** 查询指定对象的审计日志 */
export function listAudit(db: Db, entityType: string, entityId: number): AuditEntry[] {
  return db.prepare(`
    SELECT * FROM md_audit_log
    WHERE entity_type = $1 AND entity_id = $2
    ORDER BY id DESC
  `).all(entityType, entityId) as AuditEntry[];
}

/** 查询最近的审计日志（全局） */
export function recentAudit(db: Db, limit = 50, subject?: { userId: number }): AuditEntry[] {
   
  if (!subject) {
    return db.prepare('SELECT * FROM md_audit_log ORDER BY id DESC LIMIT $1').all(limit) as AuditEntry[];
  }
  const material = hiddenIdSubquerySql(db, subject, 'material');
  const bom = hiddenIdSubquerySql(db, subject, 'bom');
  const sql = `SELECT * FROM md_audit_log
     WHERE NOT (entity_type = 'material' AND entity_id IN (${material.sql}))
       AND NOT (entity_type = 'bom' AND entity_id IN (${bom.sql}))
     ORDER BY id DESC LIMIT ?`;
  return db.prepare(sql).all(...material.params, ...bom.params, limit) as AuditEntry[];
}
