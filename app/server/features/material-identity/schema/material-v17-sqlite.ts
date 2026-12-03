/**
 * SQLite 后端的等价结构迁移（12 步重建 md_material）。
 *
 * **不是 schema 正式源**：正式源是同目录 `material-v17.ts` 的 PG 文本。
 * SQLite 不支持 ALTER COLUMN、也不能给既有表补 CHECK，所以这一份是明确的适配脚本；
 * 两份的列集合/可空性/默认值/索引由安装器与测试逐项核对，不允许悄悄丢语句。
 *
 * 来源：B3A-FIX1 `MIGRATION-SQLITE-REBUILD.sql`，逐字嵌入。
 * 占位符 {{OLD_MATERIAL_SEQ}} 由安装器在重建前读取旧序列后替换（出现两次：注释 + 语句）。
 */
export const MATERIAL_V17_SQLITE_REBUILD = `-- ============================================================================
-- B3A-FIX1 · SQLite 后端结构迁移（**不是** schema 正式源，只是 PG 源的等价执行步骤）
--
-- 为什么单独一份：SQLite 不支持 ALTER COLUMN，也不能给既有表补 CHECK。
-- PG 源（SCHEMA-DRAFT.sql 第 1 节）用 ADD COLUMN / DROP NOT NULL / DROP DEFAULT；
-- SQLite 必须走 12 步重建才能得到同一结构。两份的差别仅限"表达方式"，
-- 目标结构逐列一致；任何列/默认值/索引差异都应由 verify-ddl.mjs 报错。
--
-- 前置：schema 16 的 md_material 已存在；本文件只在**新建内存库/隔离副本**执行。
-- 事务与 PRAGMA 由调用方保证：foreign_keys=OFF → BEGIN → 本文件 → COMMIT → ON → foreign_key_check。
-- 占位符 {{OLD_MATERIAL_SEQ}}：调用方读取旧 sqlite_sequence（无则 0）后替换。
-- ============================================================================

CREATE TABLE md_material__v17 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mat_code TEXT UNIQUE,
  -- 旧对象专用列：可空、无默认（必要性由 legacy 守卫兜住）
  code_prefix TEXT,
  code_ver TEXT,
  mat_name TEXT NOT NULL,
  mat_spec TEXT NOT NULL,
  mat_type TEXT,
  mat_group_id INTEGER REFERENCES md_category_node(id),
  sup_type TEXT,
  mat_prop TEXT,
  base_uom TEXT,
  stock_uom TEXT,
  ctrl_level TEXT,
  drawing_no TEXT,
  drawing_ver TEXT,
  brand TEXT,
  is_key_part INTEGER,
  lc_stage TEXT,
  current_version TEXT,
  legacy_code TEXT,
  biz_attrs TEXT,
  ext_attrs TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  erp_synced INTEGER NOT NULL DEFAULT 0,
  req_line_id INTEGER,
  owner_id INTEGER REFERENCES users(id),
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  is_fixed_asset INTEGER,
  -- v17 稳定身份列
  plm_no TEXT,
  identity_model TEXT NOT NULL DEFAULT 'legacy',
  content_owner TEXT NOT NULL DEFAULT 'legacy_row',
  financial_category INTEGER,
  engineering_type_id TEXT,
  initial_rule_version TEXT,
  initial_rule_digest TEXT
);

INSERT INTO md_material__v17 (
  id, mat_code, code_prefix, code_ver, mat_name, mat_spec, mat_type, mat_group_id,
  sup_type, mat_prop, base_uom, stock_uom, ctrl_level, drawing_no, drawing_ver, brand,
  is_key_part, lc_stage, current_version, legacy_code, biz_attrs, ext_attrs, status,
  erp_synced, req_line_id, owner_id, created_by, created_at, updated_by, updated_at,
  deleted_at, is_fixed_asset
)
SELECT
  id, mat_code, code_prefix, code_ver, mat_name, mat_spec, mat_type, mat_group_id,
  sup_type, mat_prop, base_uom, stock_uom, ctrl_level, drawing_no, drawing_ver, brand,
  is_key_part, lc_stage, current_version, legacy_code, biz_attrs, ext_attrs, status,
  erp_synced, req_line_id, owner_id, created_by, created_at, updated_by, updated_at,
  deleted_at, is_fixed_asset
FROM md_material;

DROP TABLE md_material;

ALTER TABLE md_material__v17 RENAME TO md_material;

-- 旧索引必须原样恢复（DDL 里没有 IF NOT EXISTS 的对象也要重建）
CREATE UNIQUE INDEX uq_material_reqline ON md_material(req_line_id) WHERE req_line_id IS NOT NULL;
CREATE INDEX idx_material_dupcheck ON md_material(mat_type, mat_name, mat_spec);
CREATE INDEX idx_material_status ON md_material(status);
CREATE INDEX idx_material_group ON md_material(mat_group_id);
CREATE INDEX idx_material_legacy ON md_material(legacy_code);

-- 序列核对：保留旧序列（可能大于当前 max(id)，例如删过行），不倒退
DELETE FROM sqlite_sequence WHERE name = 'md_material';
INSERT INTO sqlite_sequence (name, seq) VALUES ('md_material', {{OLD_MATERIAL_SEQ}});
`;
