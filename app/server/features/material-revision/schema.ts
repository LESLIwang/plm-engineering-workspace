import type { Db } from '../../core/database';

 
export function ensureRevisionDraftSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS md_revision_bom_decision (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      revision_id INTEGER NOT NULL,
      bom_line_id INTEGER NOT NULL,
      child_material_id INTEGER NOT NULL,
      pinned_revision_id INTEGER NOT NULL,
      candidate_revision_id INTEGER,
      chosen_revision_id INTEGER NOT NULL,
      decision TEXT NOT NULL CHECK (decision IN ('use-latest','keep-history','unavailable')),
      reason TEXT,
      decided_by TEXT,
      decided_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (revision_id, bom_line_id)
    );
    CREATE INDEX IF NOT EXISTS idx_bom_decision_revision ON md_revision_bom_decision(revision_id);
  `);
}

/**
 * 版本字段差异（fix1）：供应能力、规格等"可变但会影响 ERP 输出"的字段。
 *
 * 为什么单独留痕：
 *  - 升版草稿允许改供应能力/规格，但后段 ERP 节点要按**实际输出差异**分流
 *    （仅内部变化由 NPI 办结；改变 ERP 输出的由物料管理员核既有码），
 *    没有逐字段的旧值/新值就无法判断走哪条路径；
 *  - 只记"谁在什么时候把什么改成了什么"，不改写旧版本行。
 */
export function ensureRevisionChangeSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS md_revision_field_change (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      revision_id INTEGER NOT NULL,
      field TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      erp_impact INTEGER NOT NULL DEFAULT 0,
      changed_by TEXT NOT NULL,
      changed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_rev_field_change ON md_revision_field_change(revision_id, changed_at);

    CREATE TABLE IF NOT EXISTS md_revision_handover (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      revision_id INTEGER NOT NULL,
      from_user TEXT NOT NULL,
      to_user TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_rev_handover ON md_revision_handover(revision_id);
  `);
}
