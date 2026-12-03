import type { Db } from '../../core/database';

 
export function ensureMaterialWorkspaceSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS md_revision_area_folder (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      revision_id INTEGER NOT NULL,
      area TEXT NOT NULL CHECK (area IN ('rd','purchase')),
      parent_id INTEGER,
      name TEXT NOT NULL,
      is_system INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_rev_area_folder ON md_revision_area_folder(revision_id, area, parent_id);

    -- stored_name 不再 UNIQUE：复制目录时"引用原内容"，多条记录共用同一个物理文件。
    -- content_ref 指向被引用的文件记录（原件为 NULL），删除时据此判断能否删物理文件。
    CREATE TABLE IF NOT EXISTS md_revision_area_file (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      revision_id INTEGER NOT NULL,
      area TEXT NOT NULL CHECK (area IN ('rd','purchase')),
      folder_id INTEGER,
      name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      content_ref INTEGER,
      file_size INTEGER NOT NULL,
      mime_type TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      uploader_id INTEGER NOT NULL,
      uploader_name TEXT NOT NULL,
      uploaded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_rev_area_file ON md_revision_area_file(revision_id, area, folder_id);

    -- BOM 关系：以**具体版本**为两端（本轮新建的最小真实模型）
    CREATE TABLE IF NOT EXISTS md_revision_bom_line (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parent_revision_id INTEGER NOT NULL,
      child_revision_id INTEGER NOT NULL,
      position TEXT,
      qty REAL NOT NULL CHECK (qty > 0),
      unit TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bom_parent ON md_revision_bom_line(parent_revision_id);
    CREATE INDEX IF NOT EXISTS idx_bom_child ON md_revision_bom_line(child_revision_id);

    CREATE TABLE IF NOT EXISTS md_revision_download_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id INTEGER NOT NULL,
      revision_id INTEGER NOT NULL,
      material_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      downloaded_at TEXT NOT NULL,
      request_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_rev_download ON md_revision_download_log(material_id, downloaded_at);

    -- H05：ERP 单层清单“核定方案”。绑定 父BOM版本 + ERP用途，保存展开选择、
    -- 逐项历史原因与完整结果快照；同一父版本同一用途只保留一条 active，
    -- 重新核定生成新记录并把旧记录置 superseded（旧方案不覆盖）。
    CREATE TABLE IF NOT EXISTS md_erp_list_plan (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      material_id INTEGER NOT NULL,
      revision_id INTEGER NOT NULL,
      purpose TEXT NOT NULL CHECK (purpose IN ('validation','production')),
      status TEXT NOT NULL CHECK (status IN ('active','superseded')),
      decisions_json TEXT NOT NULL,
      history_reasons_json TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      snapshot_digest TEXT NOT NULL,
      row_count INTEGER NOT NULL,
      occurrence_count INTEGER NOT NULL,
      confirmed_by TEXT NOT NULL,
      confirmed_at TEXT NOT NULL,
      superseded_by INTEGER,
      superseded_at TEXT,
      note TEXT,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_erp_plan_active
      ON md_erp_list_plan(material_id, revision_id, purpose) WHERE status = 'active';
    CREATE INDEX IF NOT EXISTS idx_erp_plan_parent
      ON md_erp_list_plan(material_id, revision_id, confirmed_at);

    -- H05：每次“新导出”存一份原文件与快照摘要，供原文件重下与追溯。
    -- 只增不改（除 status='void' 标记文件失效）；重下不新建记录，只写审计。
    CREATE TABLE IF NOT EXISTS md_erp_list_export (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id INTEGER,
      material_id INTEGER NOT NULL,
      revision_id INTEGER NOT NULL,
      purpose TEXT NOT NULL,
      decisions_json TEXT NOT NULL,
      history_reasons_json TEXT NOT NULL,
      checksum TEXT NOT NULL,
      snapshot_digest TEXT NOT NULL,
      plan_digest TEXT,
      file_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      row_count INTEGER NOT NULL,
      file_size INTEGER NOT NULL,
      file_sha256 TEXT NOT NULL,
      template TEXT NOT NULL,
      build_version TEXT NOT NULL,
      operator TEXT NOT NULL,
      exported_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active','void')),
      note TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_erp_export_parent
      ON md_erp_list_export(material_id, revision_id, exported_at);
    CREATE INDEX IF NOT EXISTS idx_erp_export_plan
      ON md_erp_list_export(plan_id);
  `);
  migrateFileTableForCopy(db);
}

/**
 * 兼容迁移（FIX2-3）：早期建的表把 `stored_name` 写成 UNIQUE、且没有 `content_ref`。
 *
 * 复制目录要"引用原内容"，就必须允许多条记录共用同一个物理文件。
 * 这里做一次表重建：只搬数据、不加业务规则，索引重建；
 * 表为空时同样执行（成本可忽略），避免新旧库出现两套结构。
 */
function migrateFileTableForCopy(db: Db): void {
  const columns = db.prepare('PRAGMA table_info(md_revision_area_file)').all() as Array<{ name: string }>;
  const hasContentRef = columns.some((column) => column.name === 'content_ref');
  const ddl = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='md_revision_area_file'").get() as { sql?: string } | undefined)?.sql ?? '';
  const storedNameUnique = /stored_name\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(ddl);
  if (hasContentRef && !storedNameUnique) return;

  db.transaction(() => {
    db.exec(`
      CREATE TABLE md_revision_area_file_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        revision_id INTEGER NOT NULL,
        area TEXT NOT NULL CHECK (area IN ('rd','purchase')),
        folder_id INTEGER,
        name TEXT NOT NULL,
        stored_name TEXT NOT NULL,
        content_ref INTEGER,
        file_size INTEGER NOT NULL,
        mime_type TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        uploader_id INTEGER NOT NULL,
        uploader_name TEXT NOT NULL,
        uploaded_at TEXT NOT NULL
      );
      INSERT INTO md_revision_area_file_new
        (id, revision_id, area, folder_id, name, stored_name, content_ref, file_size, mime_type, sha256, uploader_id, uploader_name, uploaded_at)
      SELECT id, revision_id, area, folder_id, name, stored_name, ${hasContentRef ? 'content_ref' : 'NULL'}, file_size, mime_type, sha256, uploader_id, uploader_name, uploaded_at
        FROM md_revision_area_file;
      DROP TABLE md_revision_area_file;
      ALTER TABLE md_revision_area_file_new RENAME TO md_revision_area_file;
      CREATE INDEX IF NOT EXISTS idx_rev_area_file ON md_revision_area_file(revision_id, area, folder_id);
      CREATE INDEX IF NOT EXISTS idx_rev_area_file_content ON md_revision_area_file(stored_name);
    `);
  })();
}
