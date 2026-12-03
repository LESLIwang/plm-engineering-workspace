import type { Db } from '../../core/database';

 
export function ensureMaterialReleaseSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS md_release_request (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_no TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
      submitted_by INTEGER NOT NULL,
      submitted_by_name TEXT NOT NULL,
      submitted_at TEXT NOT NULL,
      note TEXT,
      template_version TEXT NOT NULL DEFAULT 'rel-01/v1'
    );

    CREATE TABLE IF NOT EXISTS md_release_request_item (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id INTEGER NOT NULL REFERENCES md_release_request(id) ON DELETE CASCADE,
      material_id INTEGER NOT NULL,
      revision_id INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('submitted','returned','resubmitted','published')),
      frozen_digest TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      submit_count INTEGER NOT NULL DEFAULT 1,
      submitted_at TEXT NOT NULL,
      last_event_at TEXT NOT NULL,
      returned_at TEXT,
      returned_by INTEGER,
      returned_by_name TEXT,
      return_reason TEXT,
      UNIQUE (request_id, revision_id)
    );
    CREATE INDEX IF NOT EXISTS idx_release_item_request ON md_release_request_item(request_id);
    CREATE INDEX IF NOT EXISTS idx_release_item_material ON md_release_request_item(material_id);

    -- 同一版本在途只能有一条：防重复提交靠数据库，不靠前端禁用按钮
    CREATE UNIQUE INDEX IF NOT EXISTS uq_release_item_active
      ON md_release_request_item(revision_id)
      WHERE status IN ('submitted','resubmitted');

    CREATE TABLE IF NOT EXISTS md_release_item_event (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL REFERENCES md_release_request_item(id) ON DELETE CASCADE,
      request_id INTEGER NOT NULL,
      revision_id INTEGER NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('submit','return','resubmit')),
      actor_id INTEGER NOT NULL,
      actor_name TEXT NOT NULL,
      comment TEXT,
      digest TEXT,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_release_event_item ON md_release_item_event(item_id, id);

    -- 每次提交/重提各留一份**独立**快照：重提不再覆盖上一次的依据。
    -- 与 item.snapshot_json（最近一次，给列表快速读）并存；历史以本表为准。
    CREATE TABLE IF NOT EXISTS md_release_submission (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL REFERENCES md_release_request_item(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      snapshot_json TEXT NOT NULL,
      digest TEXT NOT NULL,
      rd_files INTEGER NOT NULL DEFAULT 0,
      purchase_files INTEGER NOT NULL DEFAULT 0,
      bom_lines INTEGER NOT NULL DEFAULT 0,
      submitted_by INTEGER NOT NULL,
      submitted_by_name TEXT NOT NULL,
      at TEXT NOT NULL,
      UNIQUE (item_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_release_submission_item ON md_release_submission(item_id, seq);
  `);

   
  addColumnIfMissing(db, 'md_release_request_item', 'approver_user_id', 'INTEGER');
  addColumnIfMissing(db, 'md_release_request_item', 'approver_name', 'TEXT');
  addColumnIfMissing(db, 'md_release_request_item', 'approver_group', 'TEXT');
   
  addColumnIfMissing(db, 'md_release_request_item', 'approved_at', 'TEXT');
  addColumnIfMissing(db, 'md_release_request_item', 'approved_by', 'INTEGER');
  addColumnIfMissing(db, 'md_release_request_item', 'approved_by_name', 'TEXT');
   
  addColumnIfMissing(db, 'md_release_request_item', 'published_at', 'TEXT');
  addColumnIfMissing(db, 'md_release_request_item', 'published_by', 'INTEGER');
  addColumnIfMissing(db, 'md_release_request_item', 'published_by_name', 'TEXT');
  addColumnIfMissing(db, 'md_release_request', 'closed_at', 'TEXT');
   
  addColumnIfMissing(db, 'md_release_request', 'flow_kind', "TEXT NOT NULL DEFAULT 'first'");
  /**
   * 先完成条目表/事件表的既有 CHECK 重建，再给条目加 09 新列。
   * `allowApprovedStatus` 会从旧 DDL 派生新表并 `INSERT ... SELECT *`；
   * 若先加列，重建表没有这些列，列数不匹配会启动失败。
   */
  allowApprovedStatus(db);
  allowApproveEvent(db);
  allowPublishEvent(db);
  /**
   * JOINT-01（09）：条目自己的流程类型。
   *
   * 联合申请允许“首发子件 + 升版父件”出现在同一张申请里，因此流程类型不能再挂在申请头上：
   * - 申请头 `flow_kind='joint'` 只表示“这是一次联合申请”；
   * - 每个条目的 `flow_kind` 按它自己的版本判定（source_revision_id 为空=first，否则=revision），
   *   审批后的下一步、ERP 组批、升版发布、核原码都按条目判，不按申请头一刀切。
   *
   * 老库升级：先把列补上（默认 first），再把老 revision 申请下的条目回填为 revision。
   * 新库 DDL 里没有该列，同样走这里；重复执行幂等。
   *
   * 注意顺序：必须在 `allowApprovedStatus` 重建条目表**之后**再加列；
   * 否则重建 SQL 从旧 DDL 派生、不会带新列，`INSERT ... SELECT *` 会列数不匹配。
   */
  addColumnIfMissing(db, 'md_release_request_item', 'flow_kind', "TEXT NOT NULL DEFAULT 'first'");
  addColumnIfMissing(db, 'md_release_request_item', 'joint_role', 'TEXT');
  db.prepare(`
    UPDATE md_release_request_item
       SET flow_kind = 'revision'
     WHERE flow_kind = 'first'
       AND request_id IN (SELECT id FROM md_release_request WHERE flow_kind = 'revision')
  `).run();
  /**
   * 联合申请的“根”与“树快照”。
   *
   * - 一条根 = 用户从某个父件带入的整棵 BOM；同一张申请当前只允许一个根（界面也是单选父件）。
   * - `preview_digest` 是提交时核对“预览后有没有变”的唯一凭据；`tree_json` 冻结当时的
   *   全部节点/路径/边，供历史回看，不随后续 BOM 修改而变。
   */
  db.exec(`
    CREATE TABLE IF NOT EXISTS md_release_joint_root (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id INTEGER NOT NULL REFERENCES md_release_request(id) ON DELETE CASCADE,
      item_id INTEGER NOT NULL REFERENCES md_release_request_item(id) ON DELETE CASCADE,
      material_id INTEGER NOT NULL,
      revision_id INTEGER NOT NULL,
      preview_digest TEXT NOT NULL,
      tree_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (request_id, item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_release_joint_root_request ON md_release_joint_root(request_id);

    -- 一条边 = 当次 BOM 的一个实际出现位置（同一子件被两处引用就有两条边）。
    -- child_item_id 为空 = 该引用是已发布版本（直接复用，不新建申请）。
    CREATE TABLE IF NOT EXISTS md_release_item_dependency (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id INTEGER NOT NULL REFERENCES md_release_request(id) ON DELETE CASCADE,
      parent_item_id INTEGER NOT NULL REFERENCES md_release_request_item(id) ON DELETE CASCADE,
      child_item_id INTEGER REFERENCES md_release_request_item(id) ON DELETE CASCADE,
      parent_revision_id INTEGER NOT NULL,
      child_revision_id INTEGER NOT NULL,
      bom_line_id INTEGER,
      position TEXT,
      qty REAL,
      unit TEXT,
      path TEXT NOT NULL,
      depth INTEGER NOT NULL,
      child_kind TEXT NOT NULL CHECK (child_kind IN ('item','published')),
      created_at TEXT NOT NULL,
      UNIQUE (parent_item_id, child_item_id, bom_line_id, path)
    );
    CREATE INDEX IF NOT EXISTS idx_release_dep_parent ON md_release_item_dependency(parent_item_id);
    CREATE INDEX IF NOT EXISTS idx_release_dep_child ON md_release_item_dependency(child_item_id);
    CREATE INDEX IF NOT EXISTS idx_release_dep_request ON md_release_item_dependency(request_id);
  `);
  db.exec(PUBLISH_DDL);
   
  db.exec(RECHECK_DDL);
  addColumnIfMissing(db, 'md_release_publish', 'recheck_id', 'INTEGER');
  allowRecheckEvent(db);
  /**
   * MATURITY-01 增量：料号用途与供应属性**分两栏存**。
   *
   * - `erp_material_attr` 是历史列，语义是供应属性（自制/外购/委外），继续保留并写同值；
   * - `supply_attribute` 是新列，明确命名，避免下一棒再把"用途"读成"供应属性"；
   * - `code_usage*` / `maturity` / `financial_category` 是**按规则判定**的料号用途及依据；
   * - 旧发布事实这几列为 NULL：**不补造**（历史记录当时没记，就诚实显示"未记录"）。
   */
  addColumnIfMissing(db, 'md_release_publish', 'supply_attribute', 'TEXT');
  addColumnIfMissing(db, 'md_release_publish', 'code_usage', 'TEXT');
  addColumnIfMissing(db, 'md_release_publish', 'code_usage_label', 'TEXT');
  addColumnIfMissing(db, 'md_release_publish', 'code_usage_basis', 'TEXT');
  addColumnIfMissing(db, 'md_release_publish', 'code_prefix_expected', 'TEXT');
  addColumnIfMissing(db, 'md_release_publish', 'maturity', 'TEXT');
  addColumnIfMissing(db, 'md_release_publish', 'financial_category', 'INTEGER');
   
  addColumnIfMissing(db, 'md_release_publish', 'erp_name', 'TEXT');
}

 
export const PUBLISH_DDL = `
CREATE TABLE IF NOT EXISTS md_release_publish (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL UNIQUE REFERENCES md_release_request_item(id) ON DELETE CASCADE,
  request_id INTEGER NOT NULL,
  request_no TEXT NOT NULL,
  material_id INTEGER NOT NULL,
  revision_id INTEGER NOT NULL UNIQUE REFERENCES md_material_revision(id),
  plm_no TEXT NOT NULL,
  revision_label TEXT NOT NULL,
  erp_code TEXT NOT NULL,
  erp_material_attr TEXT NOT NULL,
  erp_material_type TEXT NOT NULL,
  erp_category_code TEXT NOT NULL,
  erp_category_name TEXT NOT NULL,
  inventory_class_code TEXT NOT NULL,
  inventory_class_name TEXT NOT NULL,
  business_attr_code TEXT NOT NULL,
  business_attr_name TEXT NOT NULL,
  unit_code TEXT NOT NULL,
  org_code TEXT NOT NULL,
  batch_id INTEGER NOT NULL,
  batch_no TEXT NOT NULL,
  org_file TEXT,
  org_sha256 TEXT,
  mapping_json TEXT NOT NULL,
  source_digest TEXT NOT NULL,
  confirmed_by INTEGER NOT NULL,
  confirmed_by_name TEXT NOT NULL,
  confirmed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_release_publish_material ON md_release_publish(material_id);
CREATE INDEX IF NOT EXISTS idx_release_publish_batch ON md_release_publish(batch_id);
`;

 
export const RECHECK_DDL = `
CREATE TABLE IF NOT EXISTS md_revision_erp_recheck (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES md_release_request_item(id) ON DELETE CASCADE,
  request_id INTEGER NOT NULL,
  material_id INTEGER NOT NULL,
  revision_id INTEGER NOT NULL,
  source_revision_id INTEGER NOT NULL,
  source_label TEXT,
  target_label TEXT NOT NULL,
  erp_identity_id INTEGER,
  erp_code TEXT NOT NULL,
  code_usage TEXT,
  code_usage_label TEXT,
  maturity TEXT,
  financial_category INTEGER,
  field_diffs_json TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('confirmed')),
  basis TEXT NOT NULL,
  erp_action TEXT NOT NULL,
  simulated INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','void')),
  void_reason TEXT,
  checked_by INTEGER NOT NULL,
  checked_by_name TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_revision_recheck_item ON md_revision_erp_recheck(item_id, id);
CREATE INDEX IF NOT EXISTS idx_revision_recheck_revision ON md_revision_erp_recheck(revision_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_revision_recheck_active
  ON md_revision_erp_recheck(item_id)
  WHERE status = 'active';
`;

/** 条目事件动作扩到核原码：`erp_recheck`（登记核对）/`erp_recheck_void`（退回作废）。 */
function allowRecheckEvent(db: Db): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='md_release_item_event'")
    .get() as { sql: string } | undefined;
  if (!row?.sql || row.sql.includes("'erp_recheck'")) return;
  const nextDdl = row.sql
    .replace(/'approve','publish'\)/, "'approve','publish','erp_recheck','erp_recheck_void')")
    .replace(/CREATE TABLE\s+"?md_release_item_event"?/i, 'CREATE TABLE md_release_item_event__next');
  if (!nextDdl.includes("'erp_recheck'")) {
    throw new Error('条目事件动作约束迁移失败：未能按原 DDL 扩出 erp_recheck');
  }
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS md_release_item_event__next');
      db.exec(nextDdl);
      db.exec('INSERT INTO md_release_item_event__next SELECT * FROM md_release_item_event');
      db.exec('DROP TABLE md_release_item_event');
      db.exec('ALTER TABLE md_release_item_event__next RENAME TO md_release_item_event');
      db.exec('CREATE INDEX IF NOT EXISTS idx_release_item_event_item ON md_release_item_event(item_id)');
    }).immediate();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

/** 条目事件再加一个 `publish`（同一套 SQLite CHECK 限制，仍按原 DDL 重建）。 */
function allowPublishEvent(db: Db): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='md_release_item_event'")
    .get() as { sql: string } | undefined;
  if (!row?.sql || row.sql.includes("'publish'")) return;
  const nextDdl = row.sql
    .replace(/'approve'\)/, "'approve','publish')")
    .replace(/CREATE TABLE\s+"?md_release_item_event"?/i, 'CREATE TABLE md_release_item_event__next');
  if (!nextDdl.includes("'publish'")) {
    throw new Error('条目事件动作约束迁移失败：未能按原 DDL 扩出 publish');
  }
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS md_release_item_event__next');
      db.exec(nextDdl);
      db.exec('INSERT INTO md_release_item_event__next SELECT * FROM md_release_item_event');
      db.exec('DROP TABLE md_release_item_event');
      db.exec('ALTER TABLE md_release_item_event__next RENAME TO md_release_item_event');
      db.exec('CREATE INDEX IF NOT EXISTS idx_release_item_event_item ON md_release_item_event(item_id)');
    }).immediate();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

/** 条目事件也要能记 `approve`（同一套 SQLite CHECK 限制，同样按原 DDL 重建）。 */
function allowApproveEvent(db: Db): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='md_release_item_event'")
    .get() as { sql: string } | undefined;
  if (!row?.sql || row.sql.includes("'approve'")) return;
  const nextDdl = row.sql
    .replace(/'resubmit'\)/, "'resubmit','approve')")
    .replace(/CREATE TABLE\s+"?md_release_item_event"?/i, 'CREATE TABLE md_release_item_event__next');
  if (!nextDdl.includes("'approve'")) {
    throw new Error('条目事件动作约束迁移失败：未能按原 DDL 扩出 approve');
  }
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS md_release_item_event__next');
      db.exec(nextDdl);
      db.exec('INSERT INTO md_release_item_event__next SELECT * FROM md_release_item_event');
      db.exec('DROP TABLE md_release_item_event');
      db.exec('ALTER TABLE md_release_item_event__next RENAME TO md_release_item_event');
      db.exec('CREATE INDEX IF NOT EXISTS idx_release_item_event_item ON md_release_item_event(item_id)');
    }).immediate();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

 
function allowApprovedStatus(db: Db): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='md_release_request_item'")
    .get() as { sql: string } | undefined;
  if (!row?.sql || row.sql.includes("'approved'")) return;
  const nextDdl = row.sql
    .replace(/'resubmitted','published'/, "'resubmitted','approved','published'")
    .replace(/CREATE TABLE\s+"?md_release_request_item"?/i, 'CREATE TABLE md_release_request_item__next');
  if (!nextDdl.includes("'approved'")) {
    throw new Error('条目表状态约束迁移失败：未能按原 DDL 扩出 approved');
  }
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS md_release_request_item__next');
      db.exec(nextDdl);
      db.exec('INSERT INTO md_release_request_item__next SELECT * FROM md_release_request_item');
      db.exec('DROP TABLE md_release_request_item');
      db.exec('ALTER TABLE md_release_request_item__next RENAME TO md_release_request_item');
    }).immediate();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function addColumnIfMissing(db: Db, table: string, column: string, type: string): void {
  const exists = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
    .some((row) => row.name === column);
  if (exists) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
