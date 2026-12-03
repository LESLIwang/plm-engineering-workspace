import type { Db } from '../../core/database';

 
export const ERP_BATCH_DDL = `
CREATE TABLE IF NOT EXISTS md_erp_batch (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_no TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'draft',
  note TEXT,
  created_by INTEGER NOT NULL,
  created_by_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  exported_at TEXT,
  export_file TEXT,
  export_path TEXT,
  export_sha256 TEXT,
  export_bytes INTEGER,
  export_rows INTEGER,
  rules_version TEXT
);

CREATE TABLE IF NOT EXISTS md_erp_batch_item (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id INTEGER NOT NULL,
  release_item_id INTEGER NOT NULL,
  request_id INTEGER NOT NULL,
  request_no TEXT NOT NULL,
  material_id INTEGER NOT NULL,
  revision_id INTEGER NOT NULL,
  material_version TEXT,
  row_no INTEGER,
  status TEXT NOT NULL DEFAULT 'claimed',
  category_source TEXT,
  erp_category_code TEXT,
  erp_category_name TEXT,
  category_confirmed_by TEXT,
  category_confirmed_at TEXT,
  snapshot_json TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  claimed_by INTEGER NOT NULL,
  claimed_by_name TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_erp_batch_item_release ON md_erp_batch_item(release_item_id);
CREATE INDEX IF NOT EXISTS idx_erp_batch_item_batch ON md_erp_batch_item(batch_id);
CREATE INDEX IF NOT EXISTS idx_erp_batch_item_material ON md_erp_batch_item(material_id);
`;

export function ensureErpBatchSchema(db: Db): void {
  db.exec(ERP_BATCH_DDL);
}

/**
 * 第二段增量（ERP 发号回填 + 组织公共信息表）。
 *
 * - `erp_code` 存在**批次行**上：一个物料版本一旦在某批拿到编码，就记在这一行；
 *   全局唯一索引保证同一个 ERP 编码不会被两行同时认领（数据库仲裁，不靠"先查后写"）。
 * - 回执日志单独一张表：谁在什么时候导入了哪份文件、收了多少行、拒了哪些行，
 *   都能回查；重复导入不新增日志时用"同文件+同摘要+同结果"判幂等。
 */
export const ERP_RECEIPT_DDL = `
CREATE TABLE IF NOT EXISTS md_erp_receipt (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id INTEGER NOT NULL,
  file_name TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  rows_total INTEGER NOT NULL,
  accepted INTEGER NOT NULL,
  unchanged INTEGER NOT NULL,
  rejected INTEGER NOT NULL,
  missing INTEGER NOT NULL,
  -- 第四段 fix1：归组冲突与"仅名称+规格待确认"单独计数，回执要能说清"为什么没写"
  conflicts INTEGER NOT NULL DEFAULT 0,
  needs_confirm INTEGER NOT NULL DEFAULT 0,
  result_json TEXT NOT NULL,
  received_by INTEGER NOT NULL,
  received_by_name TEXT NOT NULL,
  received_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_erp_receipt_batch ON md_erp_receipt(batch_id);
`;

export function ensureErpReceiptSchema(db: Db): void {
  ensureErpBatchSchema(db);
  const columns = (table: string) => new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
  );
  const item = columns('md_erp_batch_item');
  const addItem = (name: string, type: string) => {
    if (!item.has(name)) db.exec(`ALTER TABLE md_erp_batch_item ADD COLUMN ${name} ${type}`);
  };
  addItem('erp_code', 'TEXT');
  addItem('code_source', 'TEXT');
  addItem('code_received_at', 'TEXT');
  addItem('code_received_by', 'TEXT');
  addItem('asset_confirmed', 'INTEGER');
  addItem('asset_confirmed_by', 'TEXT');
  addItem('asset_confirmed_at', 'TEXT');
  /**
   * 分类未通过的原因（step4/fix3）。
   *
   * 自动解析出的末级可能与这颗料的财务类别不同分支（5 类挂到 10 半成品），
   * 这种行**不写分类**、只把原因留在行上：批次里显示"为什么不能导"，
   * 管理员重选一个同分支末级即可。历史批次没有这一列 → 值为空，按代码重算。
   */
  addItem('category_problem', 'TEXT');
  const batch = columns('md_erp_batch');
  const addBatch = (name: string, type: string) => {
    if (!batch.has(name)) db.exec(`ALTER TABLE md_erp_batch ADD COLUMN ${name} ${type}`);
  };
  addBatch('exported_by_name', 'TEXT');
  addBatch('org_exported_by_name', 'TEXT');
  addBatch('org_file', 'TEXT');
  addBatch('org_path', 'TEXT');
  addBatch('org_sha256', 'TEXT');
  addBatch('org_bytes', 'INTEGER');
  addBatch('org_rows', 'INTEGER');
  addBatch('org_exported_at', 'TEXT');
   
  addBatch('base_version_control', "TEXT NOT NULL DEFAULT '否'");
  addBatch('base_affect_inv', "TEXT NOT NULL DEFAULT '否'");
  addBatch('base_affect_plan', "TEXT NOT NULL DEFAULT '否'");
  db.exec(ERP_RECEIPT_DDL);
  // 旧库的回执表没有这两列：建表之后再补（新库建表时已包含，PRAGMA 读得到，不重复加）
  const receipt = columns('md_erp_receipt');
  const addReceipt = (name: string, type: string) => {
    if (!receipt.has(name)) db.exec(`ALTER TABLE md_erp_receipt ADD COLUMN ${name} ${type}`);
  };
  addReceipt('conflicts', 'INTEGER NOT NULL DEFAULT 0');
  addReceipt('needs_confirm', 'INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ux_erp_batch_item_code ON md_erp_batch_item(erp_code) WHERE erp_code IS NOT NULL');
}
