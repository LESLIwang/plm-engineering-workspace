import type { Db } from './database';

 

function tableColumns(db: Db, table: string): string[] {
  return (db.pragma(`table_info(${table})`, { simple: false }) as Array<{ name: string }>).map((row) => row.name);
}

function addColumnIfMissing(db: Db, table: string, column: string, ddl: string): boolean {
  if (tableColumns(db, table).includes(column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  return true;
}

export function migrateSchemaV16(db: Db): {
  tablesAdded: string[];
  columnsAdded: string[];
} {
  const tablesAdded: string[] = [];
  const existing = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name),
  );

  // ① 基础表导出快照：一次导出 = 一份不可变文件 + 行号→明细ID 映射
  if (!existing.has('md_req_export_batch')) {
    db.exec(`
      CREATE TABLE md_req_export_batch (
        id BIGSERIAL PRIMARY KEY,
        req_id INTEGER NOT NULL UNIQUE REFERENCES md_material_req(id),
        batch_no TEXT NOT NULL,
        file_sha256 TEXT NOT NULL,
        file_bytes BLOB NOT NULL,
        mapping TEXT NOT NULL,
        rules_version TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    tablesAdded.push('md_req_export_batch');
  }

  // ② 回执批次：幂等键 = 单据/快照 + 规范化映射摘要；文件名与时间只作证据，不参与幂等
  if (!existing.has('md_req_receipt_batch')) {
    db.exec(`
      CREATE TABLE md_req_receipt_batch (
        id BIGSERIAL PRIMARY KEY,
        req_id INTEGER NOT NULL REFERENCES md_material_req(id),
        fingerprint TEXT NOT NULL UNIQUE,
        file_sha256 TEXT NOT NULL,
        file_name TEXT NOT NULL,
        row_count INTEGER NOT NULL,
        received_by_user_id INTEGER NOT NULL,
        received_at TEXT NOT NULL
      );
    `);
    tablesAdded.push('md_req_receipt_batch');
  }

  // ③ 收号账本：line_id 与 issued_code 各自唯一（两条都要，缺一不可）
  if (!existing.has('md_req_code_receipt')) {
    db.exec(`
      CREATE TABLE md_req_code_receipt (
        id BIGSERIAL PRIMARY KEY,
        line_id INTEGER NOT NULL UNIQUE REFERENCES md_material_req_line(id),
        req_id INTEGER NOT NULL REFERENCES md_material_req(id),
        issued_code TEXT NOT NULL UNIQUE,
        batch_id INTEGER REFERENCES md_req_receipt_batch(id),
        received_by_user_id INTEGER NOT NULL,
        received_by_name TEXT NOT NULL,
        received_at TEXT NOT NULL,
        material_id INTEGER UNIQUE REFERENCES md_material(id),
        materialized_at TEXT
      );
    `);
    db.exec('CREATE INDEX IF NOT EXISTS md_req_code_receipt_req_idx ON md_req_code_receipt(req_id)');
    tablesAdded.push('md_req_code_receipt');
  }

  const columnsAdded: string[] = [];
  if (addColumnIfMissing(db, 'md_material_req', 'default_folder_id', 'INTEGER REFERENCES document_folders(id)')) {
    columnsAdded.push('md_material_req.default_folder_id');
  }
  if (addColumnIfMissing(db, 'md_material_req', 'applicant_user_id', 'INTEGER REFERENCES users(id)')) {
    columnsAdded.push('md_material_req.applicant_user_id');
  }
  if (addColumnIfMissing(db, 'md_material_req', 'project_id', 'INTEGER REFERENCES ws_project(id)')) {
    columnsAdded.push('md_material_req.project_id');
  }
  if (addColumnIfMissing(db, 'md_material_req_line', 'target_folder_id', 'INTEGER REFERENCES document_folders(id)')) {
    columnsAdded.push('md_material_req_line.target_folder_id');
  }

  return { tablesAdded, columnsAdded };
}
