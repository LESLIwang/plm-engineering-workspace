import type { Db } from './database';
import { now } from './http';
import { tableColumns } from './db/introspect';

 

/** 项目 / 成员 */
const WS_PROJECT_DDL = `
  CREATE TABLE IF NOT EXISTS ws_project (
    id BIGSERIAL PRIMARY KEY,
    project_no TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    acl_version INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ws_project_member (
    user_id INTEGER NOT NULL REFERENCES users(id),
    project_id INTEGER NOT NULL REFERENCES ws_project(id),
    member_role TEXT NOT NULL DEFAULT 'member',
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, project_id)
  );
`;

/** 位置引用 + 对象稳定管理归属 */
const WS_REF_DDL = `
  CREATE TABLE IF NOT EXISTS ws_folder_ref (
    id BIGSERIAL PRIMARY KEY,
    folder_id INTEGER NOT NULL REFERENCES document_folders(id),
    object_type TEXT NOT NULL CHECK (object_type IN ('document','material','bom')),
    object_id INTEGER NOT NULL,
    ref_origin TEXT NOT NULL DEFAULT 'referenced' CHECK (ref_origin IN ('legacy','created_here','referenced')),
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (folder_id, object_type, object_id)
  );
  CREATE INDEX IF NOT EXISTS ws_folder_ref_folder_idx ON ws_folder_ref (folder_id);
  CREATE INDEX IF NOT EXISTS ws_folder_ref_object_idx ON ws_folder_ref (object_type, object_id);

  CREATE TABLE IF NOT EXISTS ws_object_owner (
    object_type TEXT NOT NULL CHECK (object_type IN ('document','material','bom')),
    object_id INTEGER NOT NULL,
    project_id INTEGER REFERENCES ws_project(id),
    managed_folder_id INTEGER REFERENCES document_folders(id),
    created_at TEXT NOT NULL,
    PRIMARY KEY (object_type, object_id)
  );
  CREATE INDEX IF NOT EXISTS ws_object_owner_project_idx ON ws_object_owner (project_id);
  CREATE INDEX IF NOT EXISTS ws_object_owner_folder_idx ON ws_object_owner (managed_folder_id);
`;

/** 授权：目录级 + 对象级 */
const WS_GRANT_DDL = `
  CREATE TABLE IF NOT EXISTS ws_folder_grant (
    id BIGSERIAL PRIMARY KEY,
    subject_user_id INTEGER NOT NULL REFERENCES users(id),
    project_id INTEGER NOT NULL REFERENCES ws_project(id),
    folder_id INTEGER NOT NULL REFERENCES document_folders(id),
    perms TEXT NOT NULL DEFAULT '[]',
    inherit INTEGER NOT NULL DEFAULT 1,
    granted_by TEXT NOT NULL,
    granted_at TEXT NOT NULL,
    revoked_at TEXT,
    UNIQUE (subject_user_id, folder_id)
  );
  CREATE INDEX IF NOT EXISTS ws_folder_grant_subject_idx ON ws_folder_grant (subject_user_id, folder_id);

  CREATE TABLE IF NOT EXISTS ws_object_grant (
    id BIGSERIAL PRIMARY KEY,
    subject_user_id INTEGER NOT NULL REFERENCES users(id),
    object_type TEXT NOT NULL CHECK (object_type IN ('document','material','bom')),
    object_id INTEGER NOT NULL,
    perms TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL DEFAULT 'explicit' CHECK (source IN ('explicit','created_initial')),
    granted_by TEXT NOT NULL,
    granted_at TEXT NOT NULL,
    revoked_at TEXT,
    UNIQUE (subject_user_id, object_type, object_id)
  );
  CREATE INDEX IF NOT EXISTS ws_object_grant_object_idx ON ws_object_grant (object_type, object_id);
`;

/**
 * 授权纪元：单行表，id 恒为 1。
 * 为什么不复用 ws_project.acl_version：对象级显式授权变化、未归属对象的授权变化，
 * 都不属于任何一个项目；只抬某个 project 的版本会漏掉这些变化。
 */
const WS_ACL_EPOCH_DDL = `
  CREATE TABLE IF NOT EXISTS ws_acl_epoch (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );
`;

/**
 * 文件本体回收记录（归档第二段）。
 *
 * 为什么单独一张表：删记录与删物理文件**不是同一个事务能保证的事**——文件在磁盘上，
 * 删不掉（占用、权限、网络盘）时数据库已经提交了。先把"我要回收这份内容"记下来，
 * 提交后再尝试物理删除，失败就把错误写回这一行；重试只认这一行，不再重新推断。
 *
 * `retained_reason` 非空 = 有意保留物理文件（共用存储键 / 提交快照依赖 / 手工选择保留），
 * 这类行不会尝试 unlink，也不算失败。
 */
const WS_RECYCLE_DDL = `
  CREATE TABLE IF NOT EXISTS ws_object_recycle (
    id BIGSERIAL PRIMARY KEY,
    object_type TEXT NOT NULL,
    object_id INTEGER NOT NULL,
    file_name TEXT NOT NULL,
    stored_name TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    retained_reason TEXT,
    /** 首次尝试时记录的摘要：重试前比对，内容变了就不删 */
    content_sha256 TEXT,
    operator TEXT NOT NULL,
    entry_point TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ws_object_recycle_status_idx ON ws_object_recycle (status);
  CREATE INDEX IF NOT EXISTS ws_object_recycle_object_idx ON ws_object_recycle (object_type, object_id);
`;

export const WS2_DDL = [WS_PROJECT_DDL, WS_REF_DDL, WS_GRANT_DDL, WS_ACL_EPOCH_DDL, WS_RECYCLE_DDL].join('\n');

 
export function ensureRecycleColumns(db: Db): void {
  const columns = tableColumns(db, 'ws_object_recycle');
  if (!columns.includes('content_sha256')) {
    db.exec('ALTER TABLE ws_object_recycle ADD COLUMN content_sha256 TEXT');
  }
}

export function seedAclEpoch(db: Db): void {
  const exists = db.prepare('SELECT 1 FROM ws_acl_epoch WHERE id = 1').get();
  if (!exists) {
    db.prepare('INSERT INTO ws_acl_epoch (id, version, updated_at) VALUES (1, 1, $1)').run(now());
  }
}

/** 迁移报告：必须显式回传，不允许"静默丢行" */
export type RefBackfillReport = {
  /** 扫描到的 documents 行数 */
  scanned: number;
  /** 其中 folderId 非空的行数 */
  withFolder: number;
  /** 本次新插入的引用条数 */
  inserted: number;
  /** 已有任意位置引用而跳过的条数（可重复启动的安全依据） */
  skipped: number;
  /** 本次新插入的归属登记行数（含无目录文档） */
  ownerInserted: number;
  /**
   * 指向不存在目录的 folderId（遗留脏数据）。
   * **不静默丢弃、不擅自改写**：这些行不建引用，但把 id 原样报出来，由人决定怎么处理。
   */
  orphanFolderIds: number[];
  /** orphanFolderIds 对应的文档条数 */
  orphanDocCount: number;
};

/**
 * 回填历史文档引用与归属登记。
 *
 * **只回填引用，不迁移归属内容**：现有数据里没有任何字段能判断某个文档属于哪个项目，
 * 硬猜就是编数据。归属登记写成 `project_id=NULL / managed_folder_id=NULL`＝"已登记但未归属"，
 * 只认对象级显式授权——这正好接上 K5「外部对象不随引用提权」，也避免升级后把文档锁死。
 *
 * **每个 documents 行都要有归属登记**，`folderId` 为空也不例外。两个理由：
 * 1. 将来拿 owner 表枚举"全部受管对象/未归属对象"时，无目录文档不能整片消失；
 * 2. 要能区分"已登记但未归属"与"从未登记的外部对象"——两者的授权语义相同，
 *    但后者根本不该出现在本系统的对象清单里。
 *
 * **无目录的文档不建位置引用**：没有目录就没有位置，编一条"假引用"会让引用表撒谎。
 *
 * **只在文档完全没有位置引用时回填**：`documents.folderId` 是旧版兼容展示列，
 * v9 首次迁移时用它建立历史位置；迁移完成后，`ws_folder_ref` 才是多位置事实。
 * 后续启动如果继续按兼容列补行，就会把本人已经明确移动走的最后一只引用重新投影回
 * 旧目录。这里按“该文档是否已有任意位置”判断，既保留首次迁移，也不猜测或删除已有引用。
 */
export function backfillDocumentRefs(db: Db): RefBackfillReport {
  const rows = db
    .prepare('SELECT id, folderId FROM documents ORDER BY id')
    .all() as Array<{ id: number; folderId: number | null }>;

  const existsFolder = db.prepare('SELECT 1 FROM document_folders WHERE id = $1');
  const existingRefDocumentIds = new Set(
    (db.prepare("SELECT DISTINCT object_id FROM ws_folder_ref WHERE object_type = 'document'").all() as Array<{
      object_id: number;
    }>).map((row) => Number(row.object_id)),
  );
  const insertRef = db.prepare(
    `INSERT INTO ws_folder_ref (folder_id, object_type, object_id, ref_origin, created_by, created_at, updated_at)
     VALUES ($1, 'document', $2, 'legacy', NULL, $3, $3)
     ON CONFLICT (folder_id, object_type, object_id) DO NOTHING`,
  );
  // ON CONFLICT DO NOTHING 是"不覆盖已确认归属"的保证：已有人工认领过的对象，迁移不得改写
  const insertOwner = db.prepare(
    `INSERT INTO ws_object_owner (object_type, object_id, project_id, managed_folder_id, created_at)
     VALUES ('document', $1, NULL, NULL, $2)
     ON CONFLICT (object_type, object_id) DO NOTHING`,
  );

  const at = now();
  const report: RefBackfillReport = {
    scanned: rows.length,
    withFolder: 0,
    inserted: 0,
    skipped: 0,
    ownerInserted: 0,
    orphanFolderIds: [],
    orphanDocCount: 0,
  };

  db.transaction(() => {
    for (const row of rows) {
      // 归属登记先做：无论有没有目录，每个文档都要有一条
      const ownerResult = insertOwner.run(row.id, at);
      if (ownerResult.changes > 0) report.ownerInserted += 1;

      if (row.folderId === null) continue;
      report.withFolder += 1;

      if (!existsFolder.get(row.folderId)) {
        if (!report.orphanFolderIds.includes(row.folderId)) report.orphanFolderIds.push(row.folderId);
        report.orphanDocCount += 1;
        continue;
      }

      // 首次 v9 迁移：此时该文档没有任何位置，兼容列是唯一可信来源。
       
      if (existingRefDocumentIds.has(Number(row.id))) {
        report.skipped += 1;
        continue;
      }

      const result = insertRef.run(row.folderId, row.id, at);
      if (result.changes > 0) report.inserted += 1;
      else report.skipped += 1;
    }
  })();

  report.orphanFolderIds.sort((a, b) => a - b);
  return report;
}

/**
 * Schema v9 迁移入口。挂在 database.ts 的 migrateSchemaV8 之后。
 *
 * 全部 `CREATE TABLE IF NOT EXISTS` + `ON CONFLICT DO NOTHING`，可重复执行；
 * 第二次执行时 `inserted` 为 0、`skipped` 等于第一次的 `inserted`。
 */
export function migrateSchemaV9(db: Db): RefBackfillReport {
  db.exec(WS2_DDL);
  ensureRecycleColumns(db);
  seedAclEpoch(db);
  return backfillDocumentRefs(db);
}

 
export function ensureFolderProjectColumn(db: Db): boolean {
  const columns = tableColumns(db, 'document_folders');
  if (columns.includes('project_id')) return false;
  db.exec('ALTER TABLE document_folders ADD COLUMN project_id INTEGER REFERENCES ws_project(id)');
  db.exec('CREATE INDEX IF NOT EXISTS document_folder_project_idx ON document_folders(project_id)');
  return true;
}

export function migrateSchemaV10(db: Db): { columnAdded: boolean } {
  const columnAdded = ensureFolderProjectColumn(db);
  return { columnAdded };
}

 
const WS_PROJECT_INIT_DDL = `
  CREATE TABLE IF NOT EXISTS ws_project_init (
    project_id INTEGER PRIMARY KEY REFERENCES ws_project(id),
    root_folder_id INTEGER NOT NULL REFERENCES document_folders(id),
    organizer_user_id INTEGER NOT NULL REFERENCES users(id),
    actor_user_id INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL
  );
`;

export function migrateSchemaV11(db: Db): { tableAdded: boolean } {
  const existed = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = 'ws_project_init'").get(),
  );
  db.exec(WS_PROJECT_INIT_DDL);
  return { tableAdded: !existed };
}

/** 项目初始化记录（存在即代表已初始化，且不可重做） */
export type ProjectInitRow = {
  project_id: number;
  root_folder_id: number;
  organizer_user_id: number;
  actor_user_id: number;
  created_at: string;
};

export function readProjectInit(db: Db, projectId: number): ProjectInitRow | null {
  const row = db
    .prepare('SELECT project_id, root_folder_id, organizer_user_id, actor_user_id, created_at FROM ws_project_init WHERE project_id = $1')
    .get(projectId) as ProjectInitRow | undefined;
  if (!row) return null;
  return {
    project_id: Number(row.project_id),
    root_folder_id: Number(row.root_folder_id),
    organizer_user_id: Number(row.organizer_user_id),
    actor_user_id: Number(row.actor_user_id),
    created_at: row.created_at,
  };
}

 
export function migrateSchemaV12(db: Db): { recreated: boolean } {
  const existed = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name = 'document_folder_sibling_name_unique'").get(),
  );
  db.exec('DROP INDEX IF EXISTS document_folder_sibling_name_unique');
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS document_folder_sibling_name_unique
    ON document_folders(COALESCE(parentId,0), lower(name), scope, COALESCE(ownerUserId,0))`);
  return { recreated: existed };
}

 
const WS_BATCH_REQUEST_DDL = `
  CREATE TABLE IF NOT EXISTS ws_batch_request (
    user_id INTEGER NOT NULL,
    request_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    result TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, request_id)
  );
`;

export function migrateSchemaV13(db: Db): { tableAdded: boolean } {
  const existed = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = 'ws_batch_request'").get());
  db.exec(WS_BATCH_REQUEST_DDL);
  return { tableAdded: !existed };
}

export type BatchRequestRow = { user_id: number; request_id: string; fingerprint: string; result: string; created_at: string };

export function readBatchRequest(db: Db, userId: number, requestId: string): BatchRequestRow | undefined {
  return db.prepare('SELECT user_id, request_id, fingerprint, result, created_at FROM ws_batch_request WHERE user_id = $1 AND request_id = $2')
    .get(userId, requestId) as BatchRequestRow | undefined;
}

 
const WS_IDEMPOTENCY_DDL = `
  CREATE TABLE IF NOT EXISTS ws_idempotency (
    user_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    request_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    result TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, action, request_id)
  );
`;

export function migrateSchemaV14(db: Db): { tableAdded: boolean } {
  const existed = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = 'ws_idempotency'").get());
  db.exec(WS_IDEMPOTENCY_DDL);
  return { tableAdded: !existed };
}

export type IdempotencyRow = {
  user_id: number;
  action: string;
  request_id: string;
  fingerprint: string;
  result: string;
  created_at: string;
};

export function readIdempotency(db: Db, userId: number, action: string, requestId: string): IdempotencyRow | undefined {
  return db
    .prepare(
      'SELECT user_id, action, request_id, fingerprint, result, created_at FROM ws_idempotency WHERE user_id = $1 AND action = $2 AND request_id = $3',
    )
    .get(userId, action, requestId) as IdempotencyRow | undefined;
}

/**
 * Schema v15（ERP-R2）：物料增加「是否为固定资产」。
 *
 * 列可空，三态语义必须保住：
 * - `1` = 是（资产）
 * - `0` = 否（物资）
 * - `NULL` = **历史数据未确认**，不是"否"。ERP 导出前必须让用户补确认，
 *   不能因为"读出来是空"就按物资算——那会把设备悄悄导成原材料。
 *
 * 不加 DEFAULT：加 `DEFAULT 0` 会让存量行在语义上变成"用户说过否"，
 * 与"没填过"混为一谈，事后再也分不开。
 */
export function migrateSchemaV15(db: Db): { columnAdded: boolean } {
  const columns = tableColumns(db, 'md_material');
  if (columns.includes('is_fixed_asset')) return { columnAdded: false };
  db.exec('ALTER TABLE md_material ADD COLUMN is_fixed_asset INTEGER');
  return { columnAdded: true };
}
