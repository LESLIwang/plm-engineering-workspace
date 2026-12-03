import { initializeFlowCenter } from '../features/flow-center/model';
import { openSqlite, type SqlDatabase } from './db/sqlite';
import { countUserTables, tableColumns } from './db/introspect';
import { guardTrigger } from './db/ddl';
import fs from 'node:fs';
import path from 'node:path';
import { migrateAccountsAndMaterial } from './schema-v2';
import { migrateSchemaV8 } from './schema-v3';
import { migrateSchemaV10, migrateSchemaV11, migrateSchemaV12, migrateSchemaV13, migrateSchemaV14, migrateSchemaV15, migrateSchemaV9 } from './schema-v4';
import { migrateSchemaV16 } from './schema-v5';
import { migrateDocumentVersionHistory } from '../features/documents/schema';
import { migrateMaterialMaturityAllCategories } from '../features/material-identity/schema/maturity-all-categories-v18';
import { MATERIALS_DDL } from './material-ddl';
import { backupOnStartup, createBackup, createBackupStrict } from './backup';

export type Db = SqlDatabase;

 
export const SCHEMA_VERSION = 19;

export type DatabaseOptions = {
  /** 自动备份目录；不传则不备份（测试用内存库时不会产生文件） */
  backupDir?: string;
};

export function createDatabase(databasePath: string, options: DatabaseOptions = {}): Db {
  if (databasePath !== ':memory:') fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = openSqlite(databasePath);
  db.pragma('foreign_keys = ON');
  if (databasePath !== ':memory:') {
    db.pragma('journal_mode = WAL');
    // 写锁等待 5 秒再报错，而不是立刻 SQLITE_BUSY。
    // 单进程部署下用不上（写在同一进程内串行），但这两个设置是为下面三种情况兜底的：
    // ① 将来多进程/多实例；② 运维用外部工具（DB Browser、cli）开着库；
    // ③ 定时全量备份（VACUUM INTO）期间的短暂写锁。
    // 不加的话，这些场景会直接把 500 抛给用户，而不是排队等一下。
    db.pragma('busy_timeout = 5000');
    // 用 FULL，不用 NORMAL。
    // 原来这里设 NORMAL，理由写的是"崩溃只丢最后一个未提交事务，不会损坏库文件"——
    // 这句不严谨：NORMAL 下 checkpoints 之间不保证持久，断电可能丢**最近若干**已提交事务，
    // 不只是最后一个。对"发布记录"这种一次性、不可重来的事实，丢不起。
    // 代价：每次提交多一次 fsync，批量导入会慢一些。这个代价我们认。
    db.pragma('synchronous = FULL');
  }

  // 内存库（测试、冒烟）不产生任何备份文件
  const backupDir = databasePath === ':memory:' ? undefined : options.backupDir;
  const existingTables = countUserTables(db);
  const fromVersion = readSchemaVersion(db);

  // 结构要升级 → 先留一份升级前快照。这一步不能省：迁移写错时这是唯一退路。
  //
   
  // ① 版本号与迁移链对齐，闸门才可能成立（旧实现停在 10，等于从不备份）；
  // ② 备份**失败即中止升级**，不允许"没备份也继续迁移"；
  // ③ 只有迁移成功后才写版本号——写失败/迁移中断，下次启动会重试（迁移幂等）。
  if (backupDir && existingTables > 0 && fromVersion < SCHEMA_VERSION) {
    try {
      const backup = createBackupStrict(db, backupDir, `升级前自动备份 v${fromVersion}→v${SCHEMA_VERSION}`);
      process.stdout.write(`[备份] 升级前已备份：${backup.file}（${(backup.bytes / 1024).toFixed(0)} KB）\n`);
    } catch (error) {
      // 备份没成 → 不放行升级。这里必须先释放句柄再抛，
      // 否则调用方拿到异常却仍被文件锁挡着，排查时会被 EBUSY 误导。
      db.close();
      throw error;
    }
  }

  try {
    migrateAll(db);
    initializeFlowCenter(db);

    // 平常启动也留一份，按间隔节流，避免频繁启停把备份刷满
    if (backupDir && existingTables > 0) backupOnStartup(db, backupDir, 30);
    return db;
  } catch (error) {
    // 初始化凭据/迁移校验失败时释放句柄，允许修正配置后安全重试。
    db.close();
    throw error;
  }
}

export function readSchemaVersion(db: Db): number {
  try {
    const row = db.prepare("SELECT value FROM schema_meta WHERE key='schema.version'").get() as { value: string } | undefined;
    return row ? Number(row.value) || 0 : 0;
  } catch {
    return 0; // 表不存在 = 老库
  }
}

function writeSchemaVersion(db: Db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
  `);
  const now = new Date().toISOString();
  const upsert = db.prepare(`INSERT INTO schema_meta (key,value,updatedAt) VALUES ($1,$2,$3)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updatedAt=excluded.updatedAt`);
  upsert.run('schema.version', String(SCHEMA_VERSION), now);
  const created = db.prepare("SELECT value FROM schema_meta WHERE key='schema.createdAt'").get();
  if (!created) upsert.run('schema.createdAt', now, now);
}

function migrate(db: Db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id BIGSERIAL PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      productLine TEXT NOT NULL CHECK(productLine IN ('轮式','立式')),
      status TEXT NOT NULL DEFAULT '在研' CHECK(status IN ('在研','试产中','已转产','已停产')),
      owner TEXT NOT NULL, currentVersionId INTEGER, remark TEXT, createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS trial_batches (
      id BIGSERIAL PRIMARY KEY, batchNo TEXT NOT NULL UNIQUE, productId INTEGER NOT NULL REFERENCES products(id),
      trialRound INTEGER NOT NULL CHECK(trialRound > 0), plannedOrderDate TEXT NOT NULL,
      batchStatus TEXT NOT NULL DEFAULT '已宣布' CHECK(batchStatus IN ('已宣布','执行中','已关闭')), targetQty INTEGER
    );
    CREATE TABLE IF NOT EXISTS material_categories (
      id BIGSERIAL PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      parentId INTEGER REFERENCES material_categories(id), prefix TEXT NOT NULL,
      digitWidth INTEGER NOT NULL CHECK(digitWidth > 0), seqStart INTEGER NOT NULL DEFAULT 1,
      supplyOptions TEXT NOT NULL DEFAULT '[]', sortOrder INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1, createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS number_sequences (
      id BIGSERIAL PRIMARY KEY, categoryId INTEGER NOT NULL UNIQUE REFERENCES material_categories(id),
      prefix TEXT NOT NULL, digitWidth INTEGER NOT NULL, nextValue INTEGER NOT NULL,
      ruleVersion INTEGER NOT NULL DEFAULT 1, updatedAt TEXT NOT NULL
    );
    ${MATERIALS_DDL}
    CREATE TABLE IF NOT EXISTS bom_versions (
      id BIGSERIAL PRIMARY KEY, code TEXT NOT NULL UNIQUE, productId INTEGER NOT NULL REFERENCES products(id),
      track TEXT NOT NULL CHECK(track IN ('D','T')), version TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '草稿' CHECK(status IN ('草稿','评审中','已冻结','已发布','已作废')),
      sourceVersion TEXT, reviewResult TEXT CHECK(reviewResult IN ('通过','有条件通过','驳回') OR reviewResult IS NULL),
      reviewDate TEXT, freezeDate TEXT, releaseDate TEXT, packageNo TEXT UNIQUE, sourceEcn TEXT, remark TEXT,
      createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, UNIQUE(productId, track, version)
    );
    CREATE TABLE IF NOT EXISTS bom_lines (
      id BIGSERIAL PRIMARY KEY, versionId INTEGER NOT NULL REFERENCES bom_versions(id) ON DELETE CASCADE,
      parentId INTEGER REFERENCES bom_lines(id), materialId INTEGER NOT NULL REFERENCES materials(id), level INTEGER NOT NULL CHECK(level > 0),
      reference TEXT, qty NUMERIC NOT NULL CHECK(qty > 0), unit TEXT NOT NULL, lossRate NUMERIC NOT NULL DEFAULT 0 CHECK(lossRate >= 0),
      substituteGroup TEXT, domain TEXT NOT NULL CHECK(domain IN ('结构','电子','软件','通用')),
      drawingNo TEXT, lastEcn TEXT NOT NULL DEFAULT '初版', specialFlag INTEGER NOT NULL DEFAULT 0, remark TEXT
    );
    CREATE TABLE IF NOT EXISTS snapshots (
      id BIGSERIAL PRIMARY KEY, versionId INTEGER NOT NULL UNIQUE REFERENCES bom_versions(id),
      packageNo TEXT NOT NULL UNIQUE, releasedAt TEXT NOT NULL, checksum TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS snapshot_lines (
      id BIGSERIAL PRIMARY KEY, snapshotId INTEGER NOT NULL REFERENCES snapshots(id), versionId INTEGER NOT NULL,
      sourceLineId INTEGER NOT NULL, parentId INTEGER, materialId INTEGER NOT NULL, level INTEGER NOT NULL,
      reference TEXT, qty NUMERIC NOT NULL, unit TEXT NOT NULL, lossRate NUMERIC NOT NULL, substituteGroup TEXT,
      domain TEXT NOT NULL, drawingNo TEXT, lastEcn TEXT NOT NULL, specialFlag INTEGER NOT NULL, remark TEXT,
      materialNumber TEXT, fmNo TEXT, materialName TEXT, materialSpec TEXT
    );
    CREATE TABLE IF NOT EXISTS switches (
      id BIGSERIAL PRIMARY KEY, switchNo TEXT NOT NULL UNIQUE, materialId INTEGER NOT NULL REFERENCES materials(id),
      fromNumber TEXT NOT NULL, toNumber TEXT NOT NULL, triggerType TEXT NOT NULL CHECK(triggerType IN ('设计定版切换','试产启动切换','量产切换')),
      plannedTriggerDate TEXT NOT NULL, bomVersionId INTEGER REFERENCES bom_versions(id), batchId INTEGER REFERENCES trial_batches(id),
      applicant TEXT NOT NULL, technicalApprover TEXT NOT NULL, technicalResult TEXT CHECK(technicalResult IN ('通过','驳回') OR technicalResult IS NULL),
      purchaseResult TEXT CHECK(purchaseResult IN ('通过','驳回') OR purchaseResult IS NULL),
      deliveryResult TEXT CHECK(deliveryResult IN ('通过','驳回') OR deliveryResult IS NULL),
      inventorySnapshot TEXT, supplySnapshot TEXT,
      disposalStrategy TEXT NOT NULL CHECK(disposalStrategy IN ('消耗尽切换','时点切换','混合')),
      status TEXT NOT NULL DEFAULT '待审批' CHECK(status IN ('待审批','已通过','已执行','已撤销','已回退','已关闭')),
      executionDate TEXT, secondChecker TEXT, checkResult TEXT, closedAt TEXT, rollbackOfId INTEGER REFERENCES switches(id),
      consumptionTracked INTEGER NOT NULL DEFAULT 0, remark TEXT, createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS releases (
      id BIGSERIAL PRIMARY KEY, releaseNo TEXT NOT NULL UNIQUE,
      releaseType TEXT NOT NULL CHECK(releaseType IN ('首次发放','变更发放','作废发放','回收发放')),
      objectType TEXT NOT NULL CHECK(objectType IN ('清单版本','图纸','规格书','物料数据')), objectCode TEXT NOT NULL,
      objectVersion TEXT NOT NULL, bomVersionId INTEGER REFERENCES bom_versions(id), packageNo TEXT,
      recipients TEXT NOT NULL, confidentiality TEXT NOT NULL CHECK(confidentiality IN ('公开','内部','保密')),
      effectiveDate TEXT NOT NULL, supersedes TEXT, issuer TEXT NOT NULL, channel TEXT CHECK(channel IN ('邮件','IM','系统') OR channel IS NULL),
      evidence TEXT, confirmer TEXT, confirmedAt TEXT, recycleOld INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT '待发放' CHECK(status IN ('待发放','待确认','已确认','已作废','已超期')), createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ecns (
      id BIGSERIAL PRIMARY KEY, ecnNo TEXT NOT NULL UNIQUE,
      changeType TEXT NOT NULL CHECK(changeType IN ('清单变更','物料切换','文档变更','替代引入','勘误')),
      level TEXT NOT NULL CHECK(level IN ('一级重大','二级一般','三级紧急','四级勘误')), reason TEXT NOT NULL, content TEXT NOT NULL,
      materialIds TEXT NOT NULL DEFAULT '[]', oldVersion TEXT NOT NULL, newVersion TEXT, impact TEXT, approvalRecord TEXT NOT NULL,
      plannedEffectiveDate TEXT NOT NULL, actualEffectiveDate TEXT, trialBatchNo TEXT, switchId INTEGER REFERENCES switches(id),
      status TEXT NOT NULL DEFAULT '草稿' CHECK(status IN ('草稿','审批中','已生效','已关闭','已驳回')),
      closureChecks TEXT NOT NULL DEFAULT '[]', emergencyEvidence TEXT, emergencyDueAt TEXT,
      createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deviations (
      id BIGSERIAL PRIMARY KEY, deviationNo TEXT NOT NULL UNIQUE, batchId INTEGER NOT NULL REFERENCES trial_batches(id),
      bomVersionId INTEGER NOT NULL REFERENCES bom_versions(id), snapshotLineId INTEGER NOT NULL REFERENCES snapshot_lines(id),
      deviationType TEXT NOT NULL CHECK(deviationType IN ('特采','让步接收','手工工序','临时替代')),
      content TEXT NOT NULL, reason TEXT NOT NULL, qty NUMERIC NOT NULL CHECK(qty > 0), approvers TEXT NOT NULL,
      disposition TEXT CHECK(disposition IN ('纳入正式清单','回退','继续临时') OR disposition IS NULL),
      linkEcn TEXT, expiryDate TEXT, status TEXT NOT NULL DEFAULT '已登记' CHECK(status IN ('已登记','试产中','已处置','已失效')),
      remark TEXT, createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS document_folders (
      id BIGSERIAL PRIMARY KEY,
      parentId INTEGER REFERENCES document_folders(id) ON DELETE RESTRICT,
      name TEXT NOT NULL, createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS documents (
      id BIGSERIAL PRIMARY KEY, documentNo TEXT NOT NULL, name TEXT NOT NULL,
      documentType TEXT NOT NULL CHECK(documentType IN ('图纸','规格书','工艺文件','评审记录','其他')),
      version TEXT NOT NULL, materialId INTEGER REFERENCES materials(id), fileName TEXT NOT NULL, storedName TEXT NOT NULL UNIQUE,
      fileSize INTEGER NOT NULL, mimeType TEXT NOT NULL, status TEXT NOT NULL DEFAULT '草稿' CHECK(status IN ('草稿','已发布','已作废')),
      owner TEXT NOT NULL, createdAt TEXT NOT NULL,
      folderId INTEGER REFERENCES document_folders(id) ON DELETE RESTRICT,
      UNIQUE(documentNo,version)
    );
  `);
  // 发布快照冻结触发器：PG 方言用 guardTrigger 生成"函数 + 触发器"，SQLite 后端自动还原
  db.exec([
    guardTrigger({ name: 'snapshots_no_update', table: 'snapshots', event: 'UPDATE', message: '发布快照不可修改' }),
    guardTrigger({ name: 'snapshots_no_delete', table: 'snapshots', event: 'DELETE', message: '发布快照不可删除' }),
    guardTrigger({ name: 'snapshot_lines_no_update', table: 'snapshot_lines', event: 'UPDATE', message: '发布快照行不可修改' }),
    guardTrigger({ name: 'snapshot_lines_no_delete', table: 'snapshot_lines', event: 'DELETE', message: '发布快照行不可删除' }),
  ].join('\n'));

  const documentColumns = tableColumns(db, 'documents').map(name => ({ name }));
  if (!documentColumns.some(column => column.name === 'folderId')) {
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(`
          ALTER TABLE documents RENAME TO documents_legacy;
          CREATE TABLE documents (
            id BIGSERIAL PRIMARY KEY, documentNo TEXT NOT NULL, name TEXT NOT NULL,
            documentType TEXT NOT NULL CHECK(documentType IN ('图纸','规格书','工艺文件','评审记录','其他')),
            version TEXT NOT NULL, materialId INTEGER REFERENCES materials(id), fileName TEXT NOT NULL, storedName TEXT NOT NULL UNIQUE,
            fileSize INTEGER NOT NULL, mimeType TEXT NOT NULL, status TEXT NOT NULL DEFAULT '草稿' CHECK(status IN ('草稿','已发布','已作废')),
            owner TEXT NOT NULL, createdAt TEXT NOT NULL,
            folderId INTEGER REFERENCES document_folders(id) ON DELETE RESTRICT,
            UNIQUE(documentNo,version)
          );
          INSERT INTO documents (id,documentNo,name,documentType,version,materialId,fileName,storedName,fileSize,mimeType,status,owner,createdAt,folderId)
            SELECT id,documentNo,name,documentType,version,materialId,fileName,storedName,fileSize,mimeType,status,owner,createdAt,NULL FROM documents_legacy;
          DROP TABLE documents_legacy;
        `);
      })();
    } finally {
      db.pragma('foreign_keys = ON');
    }
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS document_folder_sibling_name_unique ON document_folders(COALESCE(parentId,0),lower(name));
    CREATE INDEX IF NOT EXISTS document_folder_parent_idx ON document_folders(parentId);
    CREATE INDEX IF NOT EXISTS documents_folder_idx ON documents(folderId);
  `);
  const violations = db.pragma('foreign_key_check') as any[];
  if (violations.length) throw new Error('数据库外键迁移校验失败');
  // 物料库 v2 与账号权限：只新增，不动既有表，保证既有模块零改动
  migrateAccountsAndMaterial(db);
  // Schema v8：物料主数据治理重构（编码 1 位财务大类 + 10 位流水、查重、申请单、BOM 域）
  migrateSchemaV8(db);
   
  // 返回值是回填报告（含遗留脏 folderId）；启动路径丢弃，需要报告时走 scripts/r04-migrate.cjs
  migrateSchemaV9(db);
   
  migrateSchemaV10(db);
   
  migrateSchemaV11(db);
   
  migrateSchemaV12(db);
   
  migrateSchemaV13(db);
   
  migrateSchemaV14(db);
  // Schema v15（ERP-R2）：物料增加「是否为固定资产」标记（可空，空=历史未知）
  migrateSchemaV15(db);
   
  migrateSchemaV16(db);
  // Schema v17：普通文档版本血缘（旧 documents 对象保持原 id）
  migrateDocumentVersionHistory(db);
  // Schema v18：所有财务类别均可持有 T1/T2/T3；只补无证据的空值为 T1
  migrateMaterialMaturityAllCategories(db);
}

/**
 * 迁移 + 版本写入 = **同一个事务**，版本号最后写。
 *
 * 理由是"半个迁移"比"没迁移"更危险：如果 DDL 已落库、版本号没写，
 * 下次启动会把已存在的表当成待建表再走一遍（幂等函数能扛，但没人能保证永远幂等）；
 * 反过来若版本先写、DDL 失败，库会自称是新版却缺表。
 * SQLite 的 DDL 是事务性的，所以这里可以整体回滚。
 */
export function migrateAll(db: Db): void {
  const foreignKeysWereOn = Number(db.pragma('foreign_keys', { simple: true })) === 1;
  // 结构调整（尤其是 SQLite 重建父表）必须在事务外关闭外键；提交前仍对全库做一次检查。
  if (foreignKeysWereOn) db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      migrate(db);
      const violations = db.pragma('foreign_key_check') as unknown[];
      if (violations.length) throw new Error(`数据库外键迁移校验失败（${violations.length} 条）`);
      writeSchemaVersion(db);
    })();
  } finally {
    if (foreignKeysWereOn) db.pragma('foreign_keys = ON');
  }
}
