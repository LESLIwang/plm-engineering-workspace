/**
 * 隔离 schema 安装器（B3B）。
 *
 * "隔离"的三条含义，代码里逐条落实：
 *  1. **显式连接**：只接受调用方传入的 `SqlDatabase`，不导入生产库单例、不读环境变量、
 *     不注册启动迁移；不调用它，产品行为一个字节都不变。
 *  2. **不提升线上 schema 版本**：不写 `schema_meta['schema.version']`，
 *     只在 `md_migration_meta` 写本模块自己的标记；正式升级仍走产品迁移链（另批）。
 *  3. **明确适配而非偷删**：PG 源是唯一正式源；`ALTER TABLE md_material ... COLUMN`
 *     这类 SQLite 不支持的表达由 `MIGRATION-SQLITE-REBUILD.sql` 等价完成，
 *     安装器统计并回报"路由了多少条"，不静默跳过。
 *
 * 原子性：重建 + 全部 DDL + 标记 + 外键检查在**同一个事务**里；
 * 任一步失败整笔回滚，v16 原样保留（不会留下"一半 v17"）。
 */
import type { SqlDatabase } from '../../core/db/sqlite';
import { miError } from './errors';
import { MATERIAL_V17_PG_SQL, APPROVED_SCHEMA_SHA256 } from './schema/material-v17';
import { MATERIAL_V17_SQLITE_REBUILD } from './schema/material-v17-sqlite';
import { migrateMaterialMaturityAllCategories } from './schema/maturity-all-categories-v18';
import { splitPgStatements } from './split-sql';

export const INSTALL_MARKER = 'material_identity_schema';
export const INSTALL_MARKER_HASH = 'material_identity_schema_pg_sha256';
const TARGET_VERSION = '17';
const ENTRY_POINT = 'material-identity.installer';

export type InstallResult = {
  installed: boolean;
  alreadyInstalled: boolean;
  rebuildPerformed: boolean;
  statementCount: number;
  executedStatements: number;
  routedToRebuild: number;
  triggerCount: number;
  columnCount: number;
  fkViolations: number;
  marker: string;
  pgSchemaSha256: string;
};

const PREREQUISITES = [
  'md_material',
  'md_category_node',
  'users',
  'md_audit_log',
  'ws_idempotency',
  'md_material_req_line',
  'bom_header',
  'bom_line',
  'documents',
  'md_material_change',
];

const RELAXED_COLUMNS = [
  'code_prefix', 'code_ver', 'mat_type', 'sup_type', 'mat_prop',
  'base_uom', 'ctrl_level', 'is_key_part', 'lc_stage',
];

const REQUIRED_INDEXES = [
  'uq_material_reqline',
  'idx_material_dupcheck',
  'idx_material_status',
  'idx_material_group',
  'idx_material_legacy',
  'uq_md_material_plm_no',
  'idx_material_name_spec',
  'idx_material_engineering_type',
];

export function installMaterialIdentitySchema(
  db: SqlDatabase,
  options: { now?: string; applyMaturityMigration?: boolean } = {},
): InstallResult {
  if (db.dialect !== 'sqlite') {
     
    throw miError('MI_INSTALL_STATE_INVALID', '本安装器当前只支持 SQLite；PG 安装路径未实现、未验证');
  }
  assertPrerequisites(db);

  const marker = readMarker(db);
  const hasPlmNo = hasColumn(db, 'md_material', 'plm_no');

  if (marker !== null) {
    if (!hasPlmNo) {
      throw miError('MI_INSTALL_STATE_INVALID', '安装标记存在但结构不完整（缺 plm_no），需人工核对');
    }
    const structure = verifyStructure(db);
    if (options.applyMaturityMigration !== false) {
      migrateMaterialMaturityAllCategories(db, { now: options.now });
    }
    return {
      installed: false,
      alreadyInstalled: true,
      rebuildPerformed: false,
      statementCount: 0,
      executedStatements: 0,
      routedToRebuild: 0,
      triggerCount: structure.triggerCount,
      columnCount: structure.columnCount,
      fkViolations: 0,
      marker,
      pgSchemaSha256: APPROVED_SCHEMA_SHA256.pg,
    };
  }

  if (hasPlmNo) {
    // 上一次安装中断在"已重建、未写标记"之间。不能猜着继续，否则可能把半套结构当完整。
    throw miError(
      'MI_INSTALL_STATE_INVALID',
      '检测到 v17 列但无安装标记：可能是中断的安装，需先恢复到 v16 备份再重试',
      [{ field: 'md_material.plm_no', message: '结构已部分提升' }],
    );
  }

  const oldSeq = readMaterialSequence(db);
  const maxId = readMaterialMaxId(db);
  // 序列只进不退：取旧序列与当前最大 id 的较大值（防御手工删行/迁移脚本）
  const nextSeq = Math.max(oldSeq, maxId);
  const rebuildSql = MATERIAL_V17_SQLITE_REBUILD.replaceAll('{{OLD_MATERIAL_SEQ}}', String(nextSeq));
  const fkWasOn = Number(db.pragma('foreign_keys', { simple: true })) === 1;

  let applied: { statementCount: number; executedStatements: number; routedToRebuild: number } | null = null;
  let structure: { triggerCount: number; columnCount: number } | null = null;
  let fkViolations = 0;

  // PRAGMA foreign_keys 不能在事务内切换，必须在事务外
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      // 重建是 SQLite 方言脚本，显式绕过方言层（它不是 PG 源）
      db.raw.exec(rebuildSql);
      applied = applyPgSchema(db);

      const now = options.now ?? new Date().toISOString();
      // v17 历史脚本保持固定哈希；新结构只由独立向前迁移改写。
      if (options.applyMaturityMigration !== false) {
        migrateMaterialMaturityAllCategories(db, { now });
      }
      writeMarker(db, INSTALL_MARKER, TARGET_VERSION, now);
      writeMarker(db, INSTALL_MARKER_HASH, APPROVED_SCHEMA_SHA256.pg, now);

      const fk = db.prepare('PRAGMA foreign_key_check').all();
      fkViolations = fk.length;
      if (fkViolations > 0) {
        throw miError('MI_INSTALL_STATE_INVALID', `重建后外键检查失败 ${fkViolations} 条`, [
          { field: 'foreign_key_check', message: JSON.stringify(fk.slice(0, 5)) },
        ]);
      }

      structure = verifyStructure(db);
    }).immediate();
  } finally {
    db.pragma(`foreign_keys = ${fkWasOn ? 'ON' : 'OFF'}`);
  }

  return {
    installed: true,
    alreadyInstalled: false,
    rebuildPerformed: true,
    statementCount: applied!.statementCount,
    executedStatements: applied!.executedStatements,
    routedToRebuild: applied!.routedToRebuild,
    triggerCount: structure!.triggerCount,
    columnCount: structure!.columnCount,
    fkViolations,
    marker: TARGET_VERSION,
    pgSchemaSha256: APPROVED_SCHEMA_SHA256.pg,
  };
}

/** 逐条执行 PG 源；md_material 的 ADD/ALTER COLUMN 由重建完成，统计但不执行 */
function applyPgSchema(db: SqlDatabase): {
  statementCount: number;
  executedStatements: number;
  routedToRebuild: number;
} {
  const statements = splitPgStatements(MATERIAL_V17_PG_SQL);
  let executed = 0;
  let routed = 0;
  let index = 0;

  while (index < statements.length) {
    const statement = statements[index]!;

    if (/^ALTER\s+TABLE\s+md_material\s+(?:ADD|ALTER)\s+COLUMN/i.test(statement)) {
      routed += 1;
      index += 1;
      continue;
    }

    // plpgsql 函数 + DROP TRIGGER + CREATE TRIGGER 必须作为一个编译单元：
    // 方言层要先读到函数体，才能还原 SQLite 触发器
    if (/^CREATE\s+OR\s+REPLACE\s+FUNCTION/i.test(statement)) {
      const unit = statements.slice(index, index + 3);
      if (unit.length < 3) {
        throw miError('MI_INSTALL_STATE_INVALID', '触发器定义不成对（函数缺少 DROP/CREATE TRIGGER）');
      }
      db.exec(unit.join('\n'));
      executed += 1;
      index += 3;
      continue;
    }

    db.exec(statement);
    executed += 1;
    index += 1;
  }

  return { statementCount: statements.length, executedStatements: executed, routedToRebuild: routed };
}

function assertPrerequisites(db: SqlDatabase): void {
  const missing = PREREQUISITES.filter((table) => {
    const row = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table','view') AND name = $1")
      .get(table) as { ok: number } | undefined;
    return !row;
  });
  if (missing.length) {
    throw miError('MI_INSTALL_PREREQUISITE_MISSING', `缺少前置表：${missing.join(', ')}`, missing.map((table) => ({
      field: table,
      message: 'v16 结构不存在',
    })));
  }
}

function hasColumn(db: SqlDatabase, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}

function readMaterialSequence(db: SqlDatabase): number {
  const table = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'")
    .get() as { ok: number } | undefined;
  if (!table) return 0;
  const row = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'md_material'").get() as { seq: number } | undefined;
  return Number(row?.seq ?? 0);
}

function readMaterialMaxId(db: SqlDatabase): number {
  const row = db.prepare('SELECT MAX(id) AS maxId FROM md_material').get() as { maxId: number | null };
  return Number(row?.maxId ?? 0);
}

function readMarker(db: SqlDatabase): string | null {
  const table = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='md_migration_meta'")
    .get() as { ok: number } | undefined;
  if (!table) return null;
  const row = db.prepare('SELECT meta_value FROM md_migration_meta WHERE meta_key = $1')
    .get(INSTALL_MARKER) as { meta_value: string } | undefined;
  return row?.meta_value ?? null;
}

function writeMarker(db: SqlDatabase, key: string, value: string, now: string): void {
  db.prepare(`
    INSERT INTO md_migration_meta (meta_key, meta_value, updated_at) VALUES ($1, $2, $3)
    ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value, updated_at = excluded.updated_at
  `).run(key, value, now);
}

/** 结构核对：列集合/可空性/索引/触发器数量；不通过就整笔回滚 */
function verifyStructure(db: SqlDatabase): { triggerCount: number; columnCount: number } {
  const columns = db.prepare('PRAGMA table_info(md_material)').all() as Array<{ name: string; notnull: number }>;
  const byName = new Map(columns.map((column) => [column.name, column]));

  const required = [
    'plm_no', 'identity_model', 'content_owner', 'financial_category', 'engineering_type_id',
    'initial_rule_version', 'initial_rule_digest', 'mat_name', 'mat_spec', 'status',
  ];
  const missing = required.filter((name) => !byName.has(name));
  if (missing.length) {
    throw miError('MI_INSTALL_STATE_INVALID', `安装后缺少列：${missing.join(', ')}`);
  }

  const stillNotNull = RELAXED_COLUMNS.filter((name) => Number(byName.get(name)?.notnull) === 1);
  if (stillNotNull.length) {
    throw miError('MI_INSTALL_STATE_INVALID', `旧列未放宽 NOT NULL：${stillNotNull.join(', ')}`);
  }

  const indexes = new Set((db.prepare('PRAGMA index_list(md_material)').all() as Array<{ name: string }>).map((row) => row.name));
  const missingIndexes = REQUIRED_INDEXES.filter((name) => !indexes.has(name));
  if (missingIndexes.length) {
    throw miError('MI_INSTALL_STATE_INVALID', `安装后缺少索引：${missingIndexes.join(', ')}`);
  }

  const trigger = db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='trigger' AND name LIKE 'md\\_%' ESCAPE '\\'")
    .get() as { c: number };
  const triggerCount = Number(trigger.c);
  if (triggerCount < 38) {
    throw miError('MI_INSTALL_STATE_INVALID', `守卫触发器不足：${triggerCount}/38`);
  }

  const view = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='view' AND name='v_md_material_stable_projection'")
    .get() as { ok: number } | undefined;
  if (!view) throw miError('MI_INSTALL_STATE_INVALID', '缺少稳定对象投影视图');

  return { triggerCount, columnCount: columns.length };
}
