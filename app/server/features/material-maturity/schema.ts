import type { Db } from '../../core/database';
import { ensureChildPlanSchema } from './child-plan';

const APPLICATION_MIGRATION_KEY = 'legacy_application_flow_compat_v2';
const REFERENCE_ANOMALY_MIGRATION_ID = 'material_maturity_reference_chains_v1';

const APPLICATION_DDL = `
  CREATE TABLE IF NOT EXISTS md_maturity_application (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    material_id INTEGER NOT NULL,
    revision_id INTEGER NOT NULL,
    from_maturity TEXT NOT NULL CHECK (from_maturity IN ('T1','T2','T3')),
    to_maturity TEXT NOT NULL CHECK (to_maturity IN ('T1','T2','T3')),
    target_maturity TEXT NOT NULL CHECK (target_maturity IN ('T2','T3')),
    status TEXT NOT NULL CHECK (status IN ('pending_sqe','pending_erp','returned','cancelled','completed')),
    next_node TEXT NOT NULL CHECK (next_node IN ('sqe_decision','production_code','erp_check','completed','cancelled')),
    flow_version TEXT NOT NULL DEFAULT 'sqe_v2' CHECK (flow_version IN ('legacy_erp','sqe_v2')),
    validation_identity_id INTEGER,
    validation_code TEXT,
    validation_revision_id INTEGER,
    production_identity_id INTEGER,
    production_code TEXT,
    production_revision_id INTEGER,
    requested_by TEXT NOT NULL,
    requested_by_id INTEGER NOT NULL,
    requested_at TEXT NOT NULL,
    note TEXT,
    last_opened_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    parent_application_id INTEGER,
    CHECK (to_maturity <> from_maturity),
    CHECK (target_maturity = to_maturity),
    CHECK (status <> 'pending_erp' OR target_maturity = 'T2'),
    CHECK (status <> 'pending_sqe' OR next_node = 'sqe_decision'),
    CHECK (status <> 'returned' OR next_node = 'sqe_decision')
  );
`;

function tableExists(db: Db, table: string): boolean {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table));
}

function tableColumns(db: Db, table: string): Set<string> {
  if (!tableExists(db, table)) return new Set();
  return new Set(
    (db.prepare(`PRAGMA table_info("${table.replaceAll('"', '""')}")`).all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
}

function applicationTableSql(db: Db): string {
  const row = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'md_maturity_application'",
  ).get() as { sql: string | null } | undefined;
  return row?.sql ?? '';
}

function ensureReferenceAnomalyTable(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS md_maturity_reference_anomaly (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      migration_id TEXT NOT NULL,
      phase TEXT NOT NULL CHECK (phase IN ('before','after')),
      source_table TEXT NOT NULL,
      source_row_id TEXT NOT NULL,
      reference_column TEXT NOT NULL,
      reference_id INTEGER,
      reason TEXT NOT NULL,
      row_json TEXT,
      detected_at TEXT NOT NULL,
      UNIQUE (
        migration_id, phase, source_table, source_row_id,
        reference_column, reference_id, reason
      )
    );
    CREATE INDEX IF NOT EXISTS idx_md_maturity_reference_anomaly_source
      ON md_maturity_reference_anomaly(source_table, reference_column, reference_id);
  `);
}

function recordReferenceAnomalies(
  db: Db,
  phase: 'before' | 'after',
  detectedAt: string,
): void {
  ensureReferenceAnomalyTable(db);
  if (!tableExists(db, 'md_maturity_application')) return;

  const insert = db.prepare(`
    INSERT OR IGNORE INTO md_maturity_reference_anomaly (
      migration_id, phase, source_table, source_row_id, reference_column,
      reference_id, reason, row_json, detected_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const record = (
    sourceTable: string,
    referenceColumn: string,
    reason: string,
    whereSql: string,
  ) => {
    const columns = tableColumns(db, sourceTable);
    if (!columns.has(referenceColumn)) return;
    const rows = db.prepare(`
      SELECT source.*
        FROM "${sourceTable.replaceAll('"', '""')}" source
       WHERE source."${referenceColumn.replaceAll('"', '""')}" IS NOT NULL
         AND (${whereSql})
    `).all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      insert.run(
        REFERENCE_ANOMALY_MIGRATION_ID,
        phase,
        sourceTable,
        String(row.id),
        referenceColumn,
        Number(row[referenceColumn]),
        reason,
        JSON.stringify(row),
        detectedAt,
      );
    }
  };

  record(
    'md_maturity_application',
    'parent_application_id',
    'missing_parent_application',
    `NOT EXISTS (
       SELECT 1 FROM md_maturity_application parent
        WHERE parent.id = source.parent_application_id
     )`,
  );
  record(
    'md_maturity_erp_check',
    'application_id',
    'missing_application',
    `NOT EXISTS (
       SELECT 1 FROM md_maturity_application application
        WHERE application.id = source.application_id
     )`,
  );
  record(
    'md_child_plan',
    'application_id',
    'missing_application',
    `NOT EXISTS (
       SELECT 1 FROM md_maturity_application application
        WHERE application.id = source.application_id
     )`,
  );
  record(
    'md_child_task',
    'application_id',
    'task_plan_application_mismatch',
    `NOT EXISTS (
       SELECT 1
         FROM md_child_plan plan
         JOIN md_maturity_application application ON application.id = plan.application_id
        WHERE plan.id = source.plan_id
          AND plan.application_id = source.application_id
     )`,
  );
  record(
    'md_child_task',
    'linked_application_id',
    'missing_linked_application',
    `NOT EXISTS (
       SELECT 1 FROM md_maturity_application application
        WHERE application.id = source.linked_application_id
     )`,
  );
  record(
    'md_maturity_sqe_decision_quarantine',
    'application_id',
    'orphan_sqe_decision',
    `NOT EXISTS (
       SELECT 1 FROM md_maturity_application application
        WHERE application.id = source.application_id
     )`,
  );
}

 
function migrateMaturityApplicationTable(db: Db): void {
  const tableSql = applicationTableSql(db);
  if (!tableSql) return;
  const columns = db.prepare('PRAGMA table_info(md_maturity_application)').all() as Array<{ name: string }>;
  const names = new Set(columns.map((column) => column.name));
  const supportsSqe = tableSql.includes('pending_sqe') && tableSql.includes('returned');
  const supportsTargetGuards = tableSql.includes("status <> 'pending_erp'")
    && tableSql.includes("status <> 'pending_sqe'");
  if (names.has('target_maturity') && names.has('flow_version') && supportsSqe && supportsTargetGuards) return;

  const parentExpression = names.has('parent_application_id') ? 'parent_application_id' : 'NULL';
  const targetExpression = names.has('target_maturity') ? 'target_maturity' : 'to_maturity';
  const flowExpression = names.has('flow_version') ? 'flow_version' : "'legacy_erp'";
  const decisionColumns = tableColumns(db, 'md_maturity_sqe_decision');
  const canDetectConfirmation = decisionColumns.has('application_id')
    && decisionColumns.has('action');
  const confirmedExpression = canDetectConfirmation
    ? `EXISTS (
         SELECT 1
           FROM md_maturity_sqe_decision decision
          WHERE decision.application_id = legacy_application.id
            AND decision.action = 'confirm'
       )`
    : '0';
  const requeueExpression = `legacy_application.status = 'pending_erp'
    AND NOT (${confirmedExpression})`;
  const statusExpression = names.has('status')
    ? `CASE WHEN ${requeueExpression} THEN 'pending_sqe' ELSE legacy_application.status END`
    : "'pending_sqe'";
  const nextNodeExpression = names.has('next_node')
    ? `CASE WHEN ${requeueExpression} THEN 'sqe_decision' ELSE legacy_application.next_node END`
    : "'sqe_decision'";
  const beforeCount = Number((db.prepare(
    'SELECT COUNT(*) AS c FROM md_maturity_application',
  ).get() as { c: number }).c);
  const detectedAt = new Date().toISOString();
  const hadForeignKeys = Number(db.pragma('foreign_keys', { simple: true })) === 1;
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      ensureReferenceAnomalyTable(db);
      db.exec(`
        CREATE TABLE IF NOT EXISTS md_maturity_application_migration (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          application_id INTEGER NOT NULL,
          migration_key TEXT NOT NULL,
          from_status TEXT NOT NULL,
          from_next_node TEXT NOT NULL,
          to_status TEXT NOT NULL,
          to_next_node TEXT NOT NULL,
          flow_version TEXT NOT NULL,
          requeued_for_sqe INTEGER NOT NULL CHECK (requeued_for_sqe IN (0,1)),
          reason TEXT NOT NULL,
          migrated_at TEXT NOT NULL,
          UNIQUE (application_id, migration_key)
        );
      `);
      db.exec(`
        INSERT OR IGNORE INTO md_maturity_application_migration (
          application_id, migration_key, from_status, from_next_node,
          to_status, to_next_node, flow_version, requeued_for_sqe, reason, migrated_at
        )
        SELECT
          legacy_application.id,
          '${APPLICATION_MIGRATION_KEY}',
          legacy_application.status,
          legacy_application.next_node,
          ${statusExpression},
          ${nextNodeExpression},
          ${flowExpression},
          CASE WHEN ${requeueExpression} THEN 1 ELSE 0 END,
          CASE
            WHEN ${requeueExpression}
              THEN 'legacy_pending_erp_requires_real_sqe_confirmation'
            WHEN legacy_application.status = 'pending_erp'
              THEN 'legacy_pending_erp_has_real_sqe_confirmation'
            ELSE 'legacy_history_preserved'
          END,
          '${detectedAt}'
        FROM md_maturity_application legacy_application;
      `);
      db.exec(`
        DROP TABLE IF EXISTS md_maturity_application_v2;
        CREATE TABLE md_maturity_application_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          material_id INTEGER NOT NULL,
          revision_id INTEGER NOT NULL,
          from_maturity TEXT NOT NULL CHECK (from_maturity IN ('T1','T2','T3')),
          to_maturity TEXT NOT NULL CHECK (to_maturity IN ('T1','T2','T3')),
          target_maturity TEXT NOT NULL CHECK (target_maturity IN ('T2','T3')),
          status TEXT NOT NULL CHECK (status IN ('pending_sqe','pending_erp','returned','cancelled','completed')),
          next_node TEXT NOT NULL CHECK (next_node IN ('sqe_decision','production_code','erp_check','completed','cancelled')),
          flow_version TEXT NOT NULL DEFAULT 'sqe_v2' CHECK (flow_version IN ('legacy_erp','sqe_v2')),
          validation_identity_id INTEGER,
          validation_code TEXT,
          validation_revision_id INTEGER,
          production_identity_id INTEGER,
          production_code TEXT,
          production_revision_id INTEGER,
          requested_by TEXT NOT NULL,
          requested_by_id INTEGER NOT NULL,
          requested_at TEXT NOT NULL,
          note TEXT,
          last_opened_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          parent_application_id INTEGER,
          CHECK (to_maturity <> from_maturity),
          CHECK (target_maturity = to_maturity),
          CHECK (status <> 'pending_erp' OR target_maturity = 'T2'),
          CHECK (status <> 'pending_sqe' OR next_node = 'sqe_decision'),
          CHECK (status <> 'returned' OR next_node = 'sqe_decision')
        );
        INSERT INTO md_maturity_application_v2 (
          id, material_id, revision_id, from_maturity, to_maturity, target_maturity,
          status, next_node, flow_version, validation_identity_id, validation_code,
          validation_revision_id, production_identity_id, production_code,
          production_revision_id, requested_by, requested_by_id, requested_at,
          note, last_opened_at, created_at, updated_at, parent_application_id
        )
        SELECT
          legacy_application.id, legacy_application.material_id, legacy_application.revision_id,
          legacy_application.from_maturity, legacy_application.to_maturity, ${targetExpression},
          ${statusExpression}, ${nextNodeExpression}, ${flowExpression},
          legacy_application.validation_identity_id, legacy_application.validation_code,
          legacy_application.validation_revision_id, legacy_application.production_identity_id,
          legacy_application.production_code, legacy_application.production_revision_id,
          legacy_application.requested_by, legacy_application.requested_by_id,
          legacy_application.requested_at, legacy_application.note, legacy_application.last_opened_at,
          legacy_application.created_at, legacy_application.updated_at, ${parentExpression}
        FROM md_maturity_application legacy_application;
        DROP TABLE md_maturity_application;
        ALTER TABLE md_maturity_application_v2 RENAME TO md_maturity_application;
      `);
      const afterCount = Number((db.prepare(
        'SELECT COUNT(*) AS c FROM md_maturity_application',
      ).get() as { c: number }).c);
      if (afterCount !== beforeCount) {
        throw new Error(`成熟度申请表迁移行数变化：${beforeCount} -> ${afterCount}`);
      }
    })();
  } finally {
    if (hadForeignKeys) db.pragma('foreign_keys = ON');
  }
  recordReferenceAnomalies(db, 'after', detectedAt);
}

/** 旧流程在途申请的迁移账键；同一申请重复迁移只记一次。 */
const LEGACY_INFLIGHT_REQUEUE_KEY = 'legacy_inflight_requeue_v2';
const LEGACY_INFLIGHT_PRESERVED_KEY = 'legacy_inflight_preserved_v2';
export const LEGACY_COUNTERSIGN_KEY = 'legacy_inflight_countersign_v2';

/**
 * 迁移账表在旧表重建分支里已建过；v2 库没有重建时也要能补建。
 * R6 增加“实际补签人”三列，旧库按列探测补齐，可重复执行。
 */
function ensureMigrationLedger(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS md_maturity_application_migration (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id INTEGER NOT NULL,
      migration_key TEXT NOT NULL,
      from_status TEXT NOT NULL,
      from_next_node TEXT NOT NULL,
      to_status TEXT NOT NULL,
      to_next_node TEXT NOT NULL,
      flow_version TEXT NOT NULL,
      requeued_for_sqe INTEGER NOT NULL CHECK (requeued_for_sqe IN (0,1)),
      reason TEXT NOT NULL,
      migrated_at TEXT NOT NULL,
      UNIQUE (application_id, migration_key)
    );
  `);
  const columns = tableColumns(db, 'md_maturity_application_migration');
  for (const [name, sql] of [
    ['operator', 'ALTER TABLE md_maturity_application_migration ADD COLUMN operator TEXT'],
    ['operator_id', 'ALTER TABLE md_maturity_application_migration ADD COLUMN operator_id INTEGER'],
    ['countersigned_at', 'ALTER TABLE md_maturity_application_migration ADD COLUMN countersigned_at TEXT'],
  ] as Array<[string, string]>) {
    if (!columns.has(name)) db.exec(sql);
  }
}

function hasRealSqeConfirm(db: Db, applicationId: number): boolean {
  if (!tableExists(db, 'md_maturity_sqe_decision')) return false;
  return Boolean(db.prepare(`
    SELECT 1 FROM md_maturity_sqe_decision
     WHERE application_id = ? AND action = 'confirm'
  `).get(applicationId));
}

export type LegacyInFlightMigrationResult = {
  at: string;
  scanned: number;
  requeued: number;
  awaitingCountersign: number;
  preserved: number;
  changed: number;
  rerunNoop: boolean;
};

/**
 * 旧在途申请的定点迁移（可复跑）。
 *
 * 规则来自 A 的裁决：缺 SQE 确认且未生效的单据回到可办理的确认节点；
 * 已办结/已退回的历史原样保留，只补一条迁移账，不改流程归属。
 * 迁移只写申请状态与迁移账，**不代签**：真正确认仍必须由持
 * `maturity.sqe` 权限的岗位在页面上办理。
 */
export function migrateLegacyMaturityInFlight(db: Db, at = new Date().toISOString()): LegacyInFlightMigrationResult {
  ensureMigrationLedger(db);
  const rows = db.prepare(`
    SELECT id, material_id, status, next_node, flow_version
      FROM md_maturity_application
     WHERE flow_version <> 'sqe_v2'
     ORDER BY id
  `).all() as Array<{
    id: number; material_id: number; status: string; next_node: string; flow_version: string;
  }>;

  let requeued = 0;
  let awaitingCountersign = 0;
  let preserved = 0;
  let changed = 0;
  const record = db.prepare(`
    INSERT OR IGNORE INTO md_maturity_application_migration (
      application_id, migration_key, from_status, from_next_node,
      to_status, to_next_node, flow_version, requeued_for_sqe, reason, migrated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?)
  `);

  db.transaction(() => {
    for (const row of rows) {
      if (row.status === 'pending_erp' && !hasRealSqeConfirm(db, row.id)) {
        const update = db.prepare(`
          UPDATE md_maturity_application
             SET status = 'pending_sqe', next_node = 'sqe_decision', updated_at = ?
           WHERE id = ? AND status = 'pending_erp' AND flow_version <> 'sqe_v2'
        `).run(at, row.id);
        if (Number(update.changes) === 1) {
          const inserted = record.run(
            row.id, LEGACY_INFLIGHT_REQUEUE_KEY, row.status, row.next_node,
            'pending_sqe', 'sqe_decision', row.flow_version, 1,
            'legacy_pending_erp_requires_real_sqe_confirmation', at,
          );
          requeued += 1;
          changed += Number(inserted.changes);
        } else {
          preserved += 1;
        }
        continue;
      }
      if (row.status === 'pending_sqe') {
        const inserted = record.run(
          row.id, LEGACY_INFLIGHT_REQUEUE_KEY, row.status, row.next_node,
          row.status, row.next_node, row.flow_version, 0,
          'legacy_pending_sqe_awaiting_countersign', at,
        );
        awaitingCountersign += 1;
        changed += Number(inserted.changes);
        continue;
      }
      const inserted = record.run(
        row.id, LEGACY_INFLIGHT_PRESERVED_KEY, row.status, row.next_node,
        row.status, row.next_node, row.flow_version, 0,
        'legacy_history_preserved', at,
      );
      preserved += 1;
      changed += Number(inserted.changes);
    }
  })();

  return {
    at,
    scanned: rows.length,
    requeued,
    awaitingCountersign,
    preserved,
    changed,
    rerunNoop: changed === 0,
  };
}

/**
 * 旧在途单据经 SQE 实际补签后记账：记录办理人与节点。
 * 同一申请重复补签（退回后重提再确认）只更新为最近一次实际办理人。
 */
export function recordLegacyCountersign(
  db: Db,
  input: {
    applicationId: number;
    fromStatus: string;
    fromNextNode: string;
    toStatus: string;
    toNextNode: string;
    operator: string;
    operatorId: number;
    at: string;
    action: 'confirm' | 'return';
  },
): void {
  ensureMigrationLedger(db);
  db.prepare(`
    INSERT INTO md_maturity_application_migration (
      application_id, migration_key, from_status, from_next_node,
      to_status, to_next_node, flow_version, requeued_for_sqe,
      reason, migrated_at, operator, operator_id, countersigned_at
    ) VALUES (?,?,?,?,?,?,'sqe_v2',0,?,?,?,?,?)
    ON CONFLICT (application_id, migration_key) DO UPDATE SET
      to_status = excluded.to_status,
      to_next_node = excluded.to_next_node,
      reason = excluded.reason,
      operator = excluded.operator,
      operator_id = excluded.operator_id,
      countersigned_at = excluded.countersigned_at
  `).run(
    input.applicationId, LEGACY_COUNTERSIGN_KEY, input.fromStatus, input.fromNextNode,
    input.toStatus, input.toNextNode,
    input.action === 'confirm' ? 'legacy_countersign_confirmed_by_sqe' : 'legacy_countersign_returned_by_sqe',
    input.at, input.operator, input.operatorId, input.at,
  );
}

function hasApplicationForeignKey(db: Db): boolean {
  if (!tableExists(db, 'md_maturity_sqe_decision')) return false;
  return (db.prepare('PRAGMA foreign_key_list(md_maturity_sqe_decision)').all() as Array<{
    table: string; from: string;
  }>).some((key) => key.table === 'md_maturity_application' && key.from === 'application_id');
}

function migrateSqeDecisionForeignKey(db: Db): void {
  if (!tableExists(db, 'md_maturity_sqe_decision') || hasApplicationForeignKey(db)) return;
  const required = [
    'id', 'application_id', 'action', 'request_key', 'note',
    'decided_by', 'decided_by_id', 'decided_at', 'created_at',
  ];
  const columns = tableColumns(db, 'md_maturity_sqe_decision');
  const missing = required.filter((column) => !columns.has(column));
  if (missing.length) {
    throw new Error(`SQE 决定表缺少迁移所需列：${missing.join(', ')}`);
  }

  const beforeLive = Number((db.prepare(
    'SELECT COUNT(*) AS c FROM md_maturity_sqe_decision',
  ).get() as { c: number }).c);
  const orphanRows = db.prepare(`
    SELECT decision.*
      FROM md_maturity_sqe_decision decision
     WHERE NOT EXISTS (
       SELECT 1 FROM md_maturity_application application
        WHERE application.id = decision.application_id
     )
     ORDER BY decision.id
  `).all() as Array<Record<string, unknown>>;
  const detectedAt = new Date().toISOString();
  const sequence = db.prepare(
    "SELECT seq FROM sqlite_sequence WHERE name = 'md_maturity_sqe_decision'",
  ).get() as { seq?: number } | undefined;
  const maxId = db.prepare(
    "SELECT COALESCE(MAX(id), 0) AS maxId FROM md_maturity_sqe_decision",
  ).get() as { maxId: number };
  const nextSequence = Math.max(Number(sequence?.seq ?? 0), Number(maxId.maxId));
  const hadForeignKeys = Number(db.pragma('foreign_keys', { simple: true })) === 1;
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS md_maturity_sqe_decision_quarantine (
          id INTEGER PRIMARY KEY,
          application_id INTEGER NOT NULL,
          action TEXT NOT NULL,
          request_key TEXT NOT NULL,
          note TEXT,
          decided_by TEXT NOT NULL,
          decided_by_id INTEGER NOT NULL,
          decided_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          orphan_reason TEXT NOT NULL,
          row_json TEXT NOT NULL,
          quarantined_at TEXT NOT NULL
        );
      `);
      const quarantine = db.prepare(`
        INSERT OR IGNORE INTO md_maturity_sqe_decision_quarantine (
          id, application_id, action, request_key, note, decided_by,
          decided_by_id, decided_at, created_at, orphan_reason, row_json, quarantined_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of orphanRows) {
        quarantine.run(
          Number(row.id),
          Number(row.application_id),
          String(row.action),
          String(row.request_key),
          row.note === null ? null : String(row.note),
          String(row.decided_by),
          Number(row.decided_by_id),
          String(row.decided_at),
          String(row.created_at),
          'application_id_not_found',
          JSON.stringify(row),
          detectedAt,
        );
      }
      db.exec(`
        DROP TABLE IF EXISTS md_maturity_sqe_decision_v2;
        CREATE TABLE md_maturity_sqe_decision_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          application_id INTEGER NOT NULL REFERENCES md_maturity_application(id),
          action TEXT NOT NULL CHECK (action IN ('confirm','return')),
          request_key TEXT NOT NULL UNIQUE,
          note TEXT,
          decided_by TEXT NOT NULL,
          decided_by_id INTEGER NOT NULL,
          decided_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          CHECK (action <> 'return' OR (note IS NOT NULL AND length(trim(note)) > 0))
        );
        INSERT INTO md_maturity_sqe_decision_v2 (
          id, application_id, action, request_key, note, decided_by,
          decided_by_id, decided_at, created_at
        )
        SELECT
          id, application_id, action, request_key, note, decided_by,
          decided_by_id, decided_at, created_at
        FROM md_maturity_sqe_decision
        WHERE EXISTS (
          SELECT 1 FROM md_maturity_application application
           WHERE application.id = md_maturity_sqe_decision.application_id
        );
        DROP TABLE md_maturity_sqe_decision;
        ALTER TABLE md_maturity_sqe_decision_v2 RENAME TO md_maturity_sqe_decision;
        DELETE FROM sqlite_sequence WHERE name IN (
          'md_maturity_sqe_decision', 'md_maturity_sqe_decision_v2'
        );
        INSERT INTO sqlite_sequence(name, seq) VALUES ('md_maturity_sqe_decision', ${nextSequence});
      `);
      const liveCount = Number((db.prepare(
        'SELECT COUNT(*) AS c FROM md_maturity_sqe_decision',
      ).get() as { c: number }).c);
      const quarantined = Number((db.prepare(`
        SELECT COUNT(*) AS c
          FROM md_maturity_sqe_decision_quarantine
         WHERE id IN (${orphanRows.length ? orphanRows.map((row) => Number(row.id)).join(',') : 'NULL'})
      `).get() as { c: number }).c);
      if (liveCount + quarantined !== beforeLive) {
        throw new Error(`SQE 决定迁移行数变化：${beforeLive} != ${liveCount} + ${quarantined}`);
      }
    })();
  } finally {
    if (hadForeignKeys) db.pragma('foreign_keys = ON');
  }
  recordReferenceAnomalies(db, 'after', detectedAt);
}

/**
 * 成熟度申请（MATURITY-01 首段）。
 *
 * 为什么单独一张表，而不是直接改 `md_material_revision.maturity`：
 * - T1→T2 不是一次标签修改：NPI 发起后，下一步要由物料管理员核对 ERP、建立或切换
 *   生产用途码；在 ERP 结果读回一致前，不能把版本写成 T2；
 * - 申请必须可恢复：刷新/重开页面仍能看到同一张申请、当前节点与下一步；
 * - 同一物料只允许一张在途申请（部分唯一索引兜底），重复发起返回原申请。
 *
 * 本表只记录**申请事实与当时的快照**，不改版本、成熟度、ERP 身份或绑定。
 * 版本仍保持 T1，验证码仍绑定原版本，直到后续段完成 ERP 核对与确认。
 */
export function ensureMaturityApplicationSchema(db: Db): void {
  const detectedAt = new Date().toISOString();
  ensureReferenceAnomalyTable(db);
  recordReferenceAnomalies(db, 'before', detectedAt);
  db.exec(APPLICATION_DDL);
  migrateMaturityApplicationTable(db);
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_md_maturity_open_material
      ON md_maturity_application(material_id) WHERE status IN ('pending_sqe','pending_erp');
    CREATE INDEX IF NOT EXISTS idx_md_maturity_material
      ON md_maturity_application(material_id, requested_at);
    CREATE INDEX IF NOT EXISTS idx_md_maturity_revision
      ON md_maturity_application(revision_id, status);

    -- SQE 每次确认/退回独立留痕。request_key 保证双击/重试幂等；
    -- 退回后重提会新增下一轮决定，不覆盖上一轮责任与说明。
    CREATE TABLE IF NOT EXISTS md_maturity_sqe_decision (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id INTEGER NOT NULL REFERENCES md_maturity_application(id),
      action TEXT NOT NULL CHECK (action IN ('confirm','return')),
      request_key TEXT NOT NULL UNIQUE,
      note TEXT,
      decided_by TEXT NOT NULL,
      decided_by_id INTEGER NOT NULL,
      decided_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      CHECK (action <> 'return' OR (note IS NOT NULL AND length(trim(note)) > 0))
    );
  `);
  migrateSqeDecisionForeignKey(db);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_md_maturity_sqe_application
      ON md_maturity_sqe_decision(application_id, decided_at, id);

    -- ---------------------------------------------------------------------
    -- 第二段：物料管理员人工 ERP 核对记录（只记录，不改 T2/绑定）
    --
    -- 为什么单独一张记录表：
    -- - 核对可能多次（先无依据记待核，补齐后再核对），要留历史；
    -- - 每次记录必须有办理人、业务时点、系统写入时点与依据；
    -- - request_key 由端侧一次弹窗生成，重复点击/重试返回同一条，不重复落记录。
    -- ---------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS md_maturity_erp_check (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id INTEGER NOT NULL,
      material_id INTEGER NOT NULL,
      revision_id INTEGER NOT NULL,
      request_key TEXT NOT NULL UNIQUE,
      category INTEGER NOT NULL,
      validation_code TEXT,
      validation_ok INTEGER NOT NULL CHECK (validation_ok IN (0,1)),
      production_state TEXT NOT NULL CHECK (production_state IN ('missing','existing')),
      production_code TEXT,
      production_revision_id INTEGER,
      result TEXT NOT NULL CHECK (result IN ('verified','pending_evidence','mismatch')),
      basis TEXT,
      note TEXT,
      business_at TEXT NOT NULL,
      checked_by TEXT NOT NULL,
      checked_by_id INTEGER NOT NULL,
      checked_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      CHECK (production_state <> 'existing' OR (production_code IS NOT NULL AND length(trim(production_code)) > 0)),
      CHECK (result = 'pending_evidence' OR (basis IS NOT NULL AND length(trim(basis)) > 0))
    );
    CREATE INDEX IF NOT EXISTS idx_md_maturity_check_app
      ON md_maturity_erp_check(application_id, checked_at);
    CREATE INDEX IF NOT EXISTS idx_md_maturity_check_material
      ON md_maturity_erp_check(material_id, checked_at);

    -- ---------------------------------------------------------------------
    -- step6：T2→T3 只确认（不建码、不换绑、不改技术内容）
    --
    -- 依据说明书 §8：“T2→T3：只确认，不建码”“T3 沿用同一 1 码 / 正式码”。
    -- 为什么单开一张表而不是复用 md_maturity_application：
    -- 那张表的 next_node 只有 production_code / erp_check 两种 ERP 节点，
    -- T3 没有 ERP 动作；硬塞进去会让“待办队列”多出一类假待办。
    -- 这里只记录一次确认事实，版本成熟度在同事务改成 T3。
    -- ---------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS md_maturity_confirm (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      material_id INTEGER NOT NULL,
      revision_id INTEGER NOT NULL,
      from_maturity TEXT NOT NULL CHECK (from_maturity IN ('T2')),
      to_maturity TEXT NOT NULL CHECK (to_maturity IN ('T3')),
      category INTEGER NOT NULL,
      production_identity_id INTEGER,
      production_code TEXT,
      erp_name TEXT,
      request_key TEXT NOT NULL UNIQUE,
      note TEXT,
      confirmed_by TEXT NOT NULL,
      confirmed_by_id INTEGER NOT NULL,
      confirmed_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (material_id, revision_id)
    );
    CREATE INDEX IF NOT EXISTS idx_md_maturity_confirm_material
      ON md_maturity_confirm(material_id, confirmed_at);

    -- ---------------------------------------------------------------------
    -- R5：非 3/5/10 类的“其他类别”生产用途码人工登记。
    --
    -- 3/5/10 类继续走 first-code / erp-check / switch-execution 的既有建码与
    -- 换绑入口；其他类别没有同前缀试制码规则，只能由物料管理员在 ERP 查到
    -- 实际可用码后登记。本表只留人工核实事实，防重复用 request_key。
    -- ---------------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS md_maturity_manual_code (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id INTEGER NOT NULL REFERENCES md_maturity_application(id),
      material_id INTEGER NOT NULL,
      revision_id INTEGER NOT NULL,
      request_key TEXT NOT NULL UNIQUE,
      erp_code TEXT NOT NULL,
      basis TEXT NOT NULL,
      business_at TEXT NOT NULL,
      note TEXT,
      created_by TEXT NOT NULL,
      created_by_id INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_md_maturity_manual_code_app
      ON md_maturity_manual_code(application_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_md_maturity_manual_code_material
      ON md_maturity_manual_code(material_id, created_at);
  `);
  // R6：旧在途申请的 SQE 补签前迁移（可复跑；不代签）
  migrateLegacyMaturityInFlight(db);
  // step7：整机子件计划（申请携带）
  ensureChildPlanSchema(db);
  recordReferenceAnomalies(db, 'after', new Date().toISOString());
}
