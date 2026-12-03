import type { Db } from '../../core/database';

 
export function ensureSwitchCheckSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS md_switch_check (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id INTEGER NOT NULL,
      material_id INTEGER NOT NULL,
      production_identity_id INTEGER,
      production_code TEXT NOT NULL,
      from_revision_id INTEGER,
      to_revision_id INTEGER NOT NULL,
      scope_text TEXT NOT NULL,
      as_of TEXT NOT NULL,
      basis TEXT NOT NULL,
      overall TEXT NOT NULL CHECK (overall IN ('clear','has_old_business','unknown')),
      note TEXT,
      request_key TEXT NOT NULL UNIQUE,
      checked_by TEXT NOT NULL,
      checked_by_id INTEGER NOT NULL,
      checked_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      CHECK (length(trim(scope_text)) > 0),
      CHECK (length(trim(basis)) > 0)
    );
    CREATE INDEX IF NOT EXISTS idx_md_switch_check_app
      ON md_switch_check(application_id, checked_at);
    CREATE INDEX IF NOT EXISTS idx_md_switch_check_material
      ON md_switch_check(material_id, checked_at);

    CREATE TABLE IF NOT EXISTS md_switch_check_item (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      check_id INTEGER NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('stock','purchase','outsourcing','production')),
      state TEXT NOT NULL CHECK (state IN ('none','zero','known','unknown')),
      qty_text TEXT,
      unit TEXT,
      detail TEXT,
      CHECK (state <> 'known' OR (qty_text IS NOT NULL AND length(trim(qty_text)) > 0)),
      CHECK (state <> 'unknown' OR (detail IS NOT NULL AND length(trim(detail)) > 0)),
      CHECK (category <> 'stock' OR state <> 'none')
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_md_switch_check_item
      ON md_switch_check_item(check_id, category);

    CREATE TABLE IF NOT EXISTS md_switch_disposition (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      check_id INTEGER NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('stock','purchase','outsourcing','production')),
      action TEXT NOT NULL CHECK (action IN ('finish_old','consume_then_switch','isolate','rework','return','other')),
      responsible TEXT NOT NULL,
      note TEXT,
      decided_by TEXT NOT NULL,
      decided_by_id INTEGER NOT NULL,
      decided_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      CHECK (length(trim(responsible)) > 0)
    );
    CREATE INDEX IF NOT EXISTS idx_md_switch_disposition_check
      ON md_switch_disposition(check_id, category, decided_at);

    -- ---------------------------------------------------------------------
    -- 第三段（本段）：换绑 ERP 回执（每次尝试一条，含失败与重试）
    --
    -- 只存**演练回执**：adapter 固定 drill-erp、simulated 固定 1；
    -- 回执与码/版本不匹配时不写任何绑定或成熟度，只留这一条尝试记录。
    -- ---------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS md_switch_receipt (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      switch_id INTEGER NOT NULL,
      application_id INTEGER NOT NULL,
      request_key TEXT NOT NULL UNIQUE,
      adapter TEXT NOT NULL,
      simulated INTEGER NOT NULL CHECK (simulated = 1),
      code TEXT,
      revision_label TEXT,
      outcome TEXT NOT NULL CHECK (outcome IN ('success','failed','wrong_code','version_mismatch','missing')),
      message TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      requested_by_id INTEGER NOT NULL,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_md_switch_receipt_switch
      ON md_switch_receipt(switch_id, at);
  `);
}

/**
 * step5：T1→T2 **首次**取得生产用途码（3 类的 1 码；step6 起含 5/10 类正式码）。
 *
 * 与换绑（step3/4）分开建表，因为业务含义不同：
 * - 换绑：已有生产码，从旧版本转到新版本，前置是 §9 库存/未完业务核查；
 * - 首次建码：从来没有生产用途码，码只能由 ERP 回执给出，没有旧业务可核查
 *   （`md_production_switch.stock_state = 'not_required'`）。
 *
 * 防重复建号三道：
 * 1. `md_first_code.application_id` 唯一——一张申请只有一条建码单；
 * 2. `md_first_code_attempt.request_key` 唯一——重复点击不重复调 ERP；
 * 3. `md_erp_identity` 上的部分唯一索引 + 事务内复查。
 */
export function ensureFirstCodeSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS md_first_code (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id INTEGER NOT NULL UNIQUE,
      material_id INTEGER NOT NULL,
      revision_id INTEGER NOT NULL,
      validation_identity_id INTEGER,
      validation_code TEXT,
      status TEXT NOT NULL CHECK (status IN ('pending','completed')),
      production_identity_id INTEGER,
      production_code TEXT,
      switch_id INTEGER,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_md_first_code_material
      ON md_first_code(material_id, created_at);

    CREATE TABLE IF NOT EXISTS md_first_code_attempt (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      first_code_id INTEGER NOT NULL,
      application_id INTEGER NOT NULL,
      material_id INTEGER NOT NULL,
      request_key TEXT NOT NULL UNIQUE,
      adapter TEXT NOT NULL,
      simulated INTEGER NOT NULL CHECK (simulated = 1),
      scenario TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN (
        'success','failed','wrong_prefix','wrong_usage','wrong_suffix','same_code',
        'code_conflict','subject_mismatch','missing')),
      erp_code TEXT,
      erp_name TEXT,
      message TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      requested_by_id INTEGER NOT NULL,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_md_first_code_attempt_app
      ON md_first_code_attempt(application_id, at);

    -- 模拟 ERP 侧登记表（只在隔离演练使用；真实 ERP 无接口）
    -- 夹具按现有 ERP 身份初始化，用于回答“ERP 侧到底有没有既有 1 码”。
    CREATE TABLE IF NOT EXISTS md_drill_erp_registry (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      erp_code TEXT NOT NULL UNIQUE,
      plm_no TEXT,
      erp_name TEXT NOT NULL,
      financial_category INTEGER NOT NULL,
      purpose TEXT NOT NULL CHECK (purpose IN ('validation','production')),
      source TEXT NOT NULL,
      seeded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_md_drill_erp_registry_plm
      ON md_drill_erp_registry(plm_no, purpose);
  `);

  // 一颗物料最多一个 1 码：只按**财务大类 1**兜底。
  // 不能用 `erp_code LIKE '1%'`：10 类的试制/验证码同样以 10 开头，
  // 会把 10 类的两个码误判成重复；生产用途的判定以 `md_erp_binding.purpose` 为准。
  // 既有库若有脏数据会建索引失败，此时不阻断启动，服务层仍逐次复查。
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uq_md_erp_identity_one_production_cat
               ON md_erp_identity(material_id) WHERE financial_category = 1`);
  } catch {
    // 只影响“数据库层兜底”，不影响业务层的事务复查
  }
  // 回退早期按前缀建的索引（会把 10 类误伤），存在就删。
  try {
    db.exec('DROP INDEX IF EXISTS uq_md_erp_identity_one_production_prefix');
  } catch {
    // 忽略
  }

   
  try {
    const columns = db.prepare('PRAGMA table_info(md_erp_identity)').all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'code_usage')) {
      db.exec('ALTER TABLE md_erp_identity ADD COLUMN code_usage TEXT');
    }
  } catch {
    // 旧库结构异常时不阻断启动；写入侧仍按事务复查
  }
  // 5/10 类“一料一码一用途”：试制与正式各最多一条，防止同用途重复建号。
  // 只覆盖本流程写入的行（code_usage 非空），不动历史手工导入的身份。
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uq_md_erp_identity_usage
               ON md_erp_identity(material_id, code_usage)
               WHERE code_usage IN ('trial','formal')`);
  } catch {
    // 脏数据时降级为服务层复查
  }

  /**
   * 旧库的 `md_first_code_attempt.outcome` 只有 3 类五种失败。
   *
   * step6 新增“错用途 / 错后缀 / 与试制码同码”三类明确结果，需要扩 CHECK。
   * SQLite 不能改 CHECK，只能重建表；按 `sqlite_master.sql` 判断是否需要重建，
   * 数据原样搬迁（含历史尝试），迁移只发生一次。
   */
  migrateFirstCodeAttemptOutcomes(db);
}

function migrateFirstCodeAttemptOutcomes(db: Db): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'md_first_code_attempt'")
    .get() as { sql: string } | undefined;
  if (!row || row.sql.includes('wrong_suffix')) return;
  const columns = 'id, first_code_id, application_id, material_id, request_key, adapter, simulated, scenario, '
    + 'outcome, erp_code, erp_name, message, receipt_json, requested_by, requested_by_id, at';
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec('ALTER TABLE md_first_code_attempt RENAME TO md_first_code_attempt_old');
      db.exec(`
        CREATE TABLE md_first_code_attempt (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          first_code_id INTEGER NOT NULL,
          application_id INTEGER NOT NULL,
          material_id INTEGER NOT NULL,
          request_key TEXT NOT NULL UNIQUE,
          adapter TEXT NOT NULL,
          simulated INTEGER NOT NULL CHECK (simulated = 1),
          scenario TEXT NOT NULL,
          outcome TEXT NOT NULL CHECK (outcome IN (
            'success','failed','wrong_prefix','wrong_usage','wrong_suffix','same_code',
            'code_conflict','subject_mismatch','missing')),
          erp_code TEXT,
          erp_name TEXT,
          message TEXT NOT NULL,
          receipt_json TEXT NOT NULL,
          requested_by TEXT NOT NULL,
          requested_by_id INTEGER NOT NULL,
          at TEXT NOT NULL
        );
        INSERT INTO md_first_code_attempt (${columns})
          SELECT ${columns} FROM md_first_code_attempt_old;
        DROP TABLE md_first_code_attempt_old;
        CREATE INDEX IF NOT EXISTS idx_md_first_code_attempt_app
          ON md_first_code_attempt(application_id, at);
      `);
    })();
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}
