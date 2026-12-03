/**
 * v17 -> v18：所有财务类别均可持有 T1/T2/T3。
 *
 * v17 的历史 SQL 与哈希保持不变。该迁移只替换 md_material_revision 上
 * “有成熟度时 financial_category IN (3,5,10)”的旧约束，不改分类规则。
 */
import type { SqlDatabase } from '../../../core/db/sqlite';

export const MATERIAL_MATURITY_ALL_CATEGORIES_VERSION = '18';
export const MATERIAL_MATURITY_MIGRATION_ID = 'material_maturity_all_categories_v18';
export const MATERIAL_MATURITY_MIGRATION_REPORT_ID = `${MATERIAL_MATURITY_MIGRATION_ID}_report`;

export const MATERIAL_MATURITY_ALL_CATEGORIES_PG_SQL = `BEGIN;

-- v17 的约束名由 PostgreSQL 自动生成，不按 check3 之类的位置猜。
-- 只删除同时引用 maturity 和 financial_category，并保留 3/5/10 旧清单的 CHECK。
DO $$
DECLARE
  target RECORD;
BEGIN
  FOR target IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'md_material_revision'::regclass
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) ~* 'maturity.*financial_category.*3.*5.*10'
  LOOP
    EXECUTE format('ALTER TABLE md_material_revision DROP CONSTRAINT %I', target.conname);
  END LOOP;
END
$$;

ALTER TABLE md_material_revision
  DROP CONSTRAINT IF EXISTS md_revision_maturity_all_categories;
ALTER TABLE md_material_revision
  ADD CONSTRAINT md_revision_maturity_all_categories
  CHECK (maturity IS NULL OR maturity IN ('T1','T2','T3'));

-- 证据表逐项按 to_regclass 探测，不假设所有部署都启用了同一组业务模块。
CREATE TEMP TABLE _mat_maturity_upgrade_evidence (
  revision_id BIGINT PRIMARY KEY,
  reason TEXT NOT NULL
) ON COMMIT DROP;

-- 旧 revisionId 的异常不能消失；原业务行保持不动，这里只登记关联异常。
CREATE TABLE IF NOT EXISTS md_maturity_reference_anomaly (
  id BIGSERIAL PRIMARY KEY,
  migration_id TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('before','after')),
  source_table TEXT NOT NULL,
  source_row_id TEXT NOT NULL,
  reference_column TEXT NOT NULL,
  reference_id BIGINT,
  reason TEXT NOT NULL,
  row_json JSONB,
  detected_at TEXT NOT NULL,
  UNIQUE (
    migration_id, phase, source_table, source_row_id,
    reference_column, reference_id, reason
  )
);
CREATE INDEX IF NOT EXISTS idx_md_maturity_reference_anomaly_source
  ON md_maturity_reference_anomaly(source_table, reference_column, reference_id);

DO $$
DECLARE
  item RECORD;
BEGIN
  FOR item IN
    SELECT * FROM (VALUES
      ('md_maturity_application', 'revision_id', 'maturity_application'),
      ('md_maturity_confirm', 'revision_id', 'maturity_confirm'),
      ('md_maturity_erp_check', 'revision_id', 'maturity_erp_check'),
      ('md_first_code', 'revision_id', 'first_code'),
      ('md_production_switch', 'to_revision_id', 'production_switch'),
      ('md_production_switch', 'from_revision_id', 'production_switch'),
      ('md_switch_check', 'to_revision_id', 'switch_check'),
      ('md_switch_check', 'from_revision_id', 'switch_check'),
      ('md_revision_erp_recheck', 'revision_id', 'revision_erp_recheck')
    ) AS v(table_name, column_name, reason)
  LOOP
    IF to_regclass(item.table_name) IS NOT NULL AND EXISTS (
      SELECT 1
        FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name = item.table_name
         AND column_name = item.column_name
    ) THEN
      EXECUTE format(
        'INSERT INTO _mat_maturity_upgrade_evidence(revision_id, reason)
         SELECT DISTINCT %I, %L FROM %I WHERE %I IS NOT NULL
         ON CONFLICT (revision_id) DO NOTHING',
        item.column_name, item.reason, item.table_name, item.column_name
      );
    END IF;
  END LOOP;

  IF to_regclass('md_erp_binding') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'md_erp_binding' AND column_name = 'revision_id'
     ) THEN
    INSERT INTO _mat_maturity_upgrade_evidence(revision_id, reason)
    SELECT DISTINCT revision_id, 'erp_binding:' || COALESCE(purpose, '')
      FROM md_erp_binding
     WHERE revision_id IS NOT NULL
       AND lower(COALESCE(purpose, '')) NOT IN ('', 'validation', 'verify', 'verification')
    ON CONFLICT (revision_id) DO NOTHING;
  END IF;

  IF to_regclass('md_material_pointer') IS NOT NULL THEN
    INSERT INTO _mat_maturity_upgrade_evidence(revision_id, reason)
    SELECT DISTINCT current_production_revision_id, 'production_pointer'
      FROM md_material_pointer
     WHERE current_production_revision_id IS NOT NULL
    ON CONFLICT (revision_id) DO NOTHING;
  END IF;

  IF to_regclass('md_release_publish') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'md_release_publish' AND column_name = 'revision_id'
     ) THEN
    INSERT INTO _mat_maturity_upgrade_evidence(revision_id, reason)
    SELECT DISTINCT revision_id, 'release_publish'
      FROM md_release_publish
     WHERE revision_id IS NOT NULL
    ON CONFLICT (revision_id) DO NOTHING;
  END IF;

  IF to_regclass('md_material_change') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'md_material_change' AND column_name = 'revision_id'
     ) THEN
    INSERT INTO _mat_maturity_upgrade_evidence(revision_id, reason)
    SELECT DISTINCT revision_id, 'material_change'
      FROM md_material_change
     WHERE revision_id IS NOT NULL
    ON CONFLICT (revision_id) DO NOTHING;
  END IF;

  IF to_regclass('md_audit_log') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'md_audit_log' AND column_name = 'revision_id'
     ) THEN
    INSERT INTO _mat_maturity_upgrade_evidence(revision_id, reason)
    SELECT DISTINCT revision_id, 'audit'
      FROM md_audit_log
     WHERE revision_id IS NOT NULL
    ON CONFLICT (revision_id) DO NOTHING;
  END IF;

  -- maturity_records/material_audit 指向旧 material_revisions；只接受
  -- 同一物料 + A 标签，或旧草稿 + 当前草稿指针的可靠映射。
  IF to_regclass('material_revisions') IS NOT NULL
     AND to_regclass('maturity_records') IS NOT NULL THEN
    INSERT INTO _mat_maturity_upgrade_evidence(revision_id, reason)
    SELECT DISTINCT mapped.id, 'maturity_record'
      FROM maturity_records maturity_record
      JOIN material_revisions legacy_revision
        ON legacy_revision.id = maturity_record.revisionId
      JOIN md_material_revision mapped
        ON mapped.material_id = legacy_revision.materialId
       AND mapped.revision_label = legacy_revision.revisionNo
     WHERE legacy_revision.revisionNo IS NOT NULL
    ON CONFLICT (revision_id) DO NOTHING;

    IF to_regclass('md_material_pointer') IS NOT NULL THEN
      INSERT INTO _mat_maturity_upgrade_evidence(revision_id, reason)
      SELECT DISTINCT pointer.current_draft_revision_id, 'maturity_record'
        FROM maturity_records maturity_record
        JOIN material_revisions legacy_revision
          ON legacy_revision.id = maturity_record.revisionId
        JOIN md_material_pointer pointer
          ON pointer.material_id = legacy_revision.materialId
       WHERE legacy_revision.revisionNo IS NULL
         AND pointer.current_draft_revision_id IS NOT NULL
      ON CONFLICT (revision_id) DO NOTHING;
    END IF;
  END IF;

  IF to_regclass('material_revisions') IS NOT NULL
     AND to_regclass('material_audit') IS NOT NULL THEN
    INSERT INTO _mat_maturity_upgrade_evidence(revision_id, reason)
    SELECT DISTINCT mapped.id, 'material_audit'
      FROM material_audit material_audit_row
      JOIN material_revisions legacy_revision
        ON legacy_revision.id = material_audit_row.revisionId
      JOIN md_material_revision mapped
        ON mapped.material_id = legacy_revision.materialId
       AND mapped.revision_label = legacy_revision.revisionNo
     WHERE legacy_revision.revisionNo IS NOT NULL
       AND material_audit_row.materialId = legacy_revision.materialId
    ON CONFLICT (revision_id) DO NOTHING;

    IF to_regclass('md_material_pointer') IS NOT NULL THEN
      INSERT INTO _mat_maturity_upgrade_evidence(revision_id, reason)
      SELECT DISTINCT pointer.current_draft_revision_id, 'material_audit'
        FROM material_audit material_audit_row
        JOIN material_revisions legacy_revision
          ON legacy_revision.id = material_audit_row.revisionId
        JOIN md_material_pointer pointer
          ON pointer.material_id = legacy_revision.materialId
       WHERE legacy_revision.revisionNo IS NULL
         AND material_audit_row.materialId = legacy_revision.materialId
         AND pointer.current_draft_revision_id IS NOT NULL
      ON CONFLICT (revision_id) DO NOTHING;
    END IF;
  END IF;

  -- 未可归属的旧引用登记为独立异常，旧表原行不更新、不删除。
  IF to_regclass('material_revisions') IS NOT NULL
     AND to_regclass('maturity_records') IS NOT NULL THEN
    INSERT INTO md_maturity_reference_anomaly (
      migration_id, phase, source_table, source_row_id, reference_column,
      reference_id, reason, row_json, detected_at
    )
    SELECT
      'material_maturity_all_categories_v18', 'after', 'maturity_records',
      maturity_record.id::text, 'revisionId', maturity_record.revisionId,
      CASE WHEN legacy_revision.id IS NULL
        THEN 'missing_legacy_revision'
        WHEN count(mapped.id) = 0 THEN 'unmapped_revision'
        WHEN count(DISTINCT mapped.id) > 1 THEN 'ambiguous_revision'
        ELSE 'mapped'
      END,
      to_jsonb(maturity_record),
      to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      FROM maturity_records maturity_record
      LEFT JOIN material_revisions legacy_revision
        ON legacy_revision.id = maturity_record.revisionId
      LEFT JOIN md_material_revision mapped
        ON legacy_revision.revisionNo IS NOT NULL
       AND mapped.material_id = legacy_revision.materialId
       AND mapped.revision_label = legacy_revision.revisionNo
     GROUP BY maturity_record.id, maturity_record.revisionId, legacy_revision.id, to_jsonb(maturity_record)
    HAVING legacy_revision.id IS NULL
        OR count(mapped.id) = 0
        OR count(DISTINCT mapped.id) > 1
    ON CONFLICT DO NOTHING;
  END IF;

  IF to_regclass('material_revisions') IS NOT NULL
     AND to_regclass('material_audit') IS NOT NULL THEN
    INSERT INTO md_maturity_reference_anomaly (
      migration_id, phase, source_table, source_row_id, reference_column,
      reference_id, reason, row_json, detected_at
    )
    SELECT
      'material_maturity_all_categories_v18', 'after', 'material_audit',
      material_audit_row.id::text, 'revisionId', material_audit_row.revisionId,
      CASE
        WHEN legacy_revision.id IS NULL THEN 'missing_legacy_revision'
        WHEN material_audit_row.materialId <> legacy_revision.materialId
          THEN 'audit_material_mismatch'
        WHEN count(mapped.id) = 0 THEN 'unmapped_revision'
        WHEN count(DISTINCT mapped.id) > 1 THEN 'ambiguous_revision'
        ELSE 'mapped'
      END,
      to_jsonb(material_audit_row),
      to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      FROM material_audit material_audit_row
      LEFT JOIN material_revisions legacy_revision
        ON legacy_revision.id = material_audit_row.revisionId
      LEFT JOIN md_material_revision mapped
        ON legacy_revision.revisionNo IS NOT NULL
       AND mapped.material_id = legacy_revision.materialId
       AND mapped.revision_label = legacy_revision.revisionNo
     GROUP BY
       material_audit_row.id, material_audit_row.revisionId,
       material_audit_row.materialId, legacy_revision.id,
       legacy_revision.materialId, to_jsonb(material_audit_row)
    HAVING legacy_revision.id IS NULL
        OR material_audit_row.materialId <> legacy_revision.materialId
        OR count(mapped.id) = 0
        OR count(DISTINCT mapped.id) > 1
    ON CONFLICT DO NOTHING;
  END IF;
END
$$;

-- 只补“空值且无升阶/生产/审批证据”的版本。旧 T1/T2/T3 与不确定行原样保留。
UPDATE md_material_revision r
   SET maturity = 'T1'
 WHERE r.maturity IS NULL
   AND r.workflow_instance_id IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM _mat_maturity_upgrade_evidence e WHERE e.revision_id = r.id
   );

INSERT INTO md_migration_meta(meta_key, meta_value, updated_at)
VALUES (
  'material_maturity_all_categories_v18',
  '18',
  to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)
ON CONFLICT (meta_key) DO UPDATE
  SET meta_value = excluded.meta_value,
      updated_at = excluded.updated_at;

UPDATE schema_meta
   SET value = '18',
       updatedat = to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
 WHERE key = 'schema.version';

COMMIT;
`;

type RevisionCandidate = {
  id: number;
  materialId: number;
  financialCategory: number;
  maturity: string | null;
  workflowInstanceId: string | null;
};

export type MaturityUncertainRow = {
  revisionId: number;
  materialId: number;
  financialCategory: number;
  reasons: string[];
};

export type LegacyRevisionReferenceAnomaly = {
  sourceTable: 'maturity_records' | 'material_audit';
  sourceRowId: number;
  legacyRevisionId: number;
  reason: 'missing_legacy_revision' | 'unmapped_revision' | 'ambiguous_revision' | 'audit_material_mismatch' | 'foreign_key_orphan';
};

export type MaterialMaturityMigrationReport = {
  migrationId: string;
  dialect: 'sqlite' | 'postgres';
  fromVersion: '17';
  toVersion: '18';
  applied: boolean;
  alreadyApplied: boolean;
  constraintChanged: boolean;
  scanned: number;
  preservedMaturityIds: number[];
  backfilledT1Ids: number[];
  uncertain: MaturityUncertainRow[];
  legacyReferenceAnomalies: LegacyRevisionReferenceAnomaly[];
  foreignKeyViolations: number;
  /** 旧模型表里无法唯一归属的外键孤立行；已记异常、不阻断迁移。 */
  legacyForeignKeyViolations: number;
  integrityCheck: string;
};

type SqlRow = Record<string, unknown>;

const OLD_SQLITE_MATURITY_CHECK = /CHECK\s*\(\s*maturity\s+IS\s+NULL\s+OR\s*\(\s*maturity\s+IN\s*\(\s*'T1'\s*,\s*'T2'\s*,\s*'T3'\s*\)\s+AND\s+financial_category\s+IN\s*\(\s*3\s*,\s*5\s*,\s*10\s*\)\s*\)\s*\)/i;
const NEW_SQLITE_MATURITY_CHECK = "CHECK (maturity IS NULL OR maturity IN ('T1','T2','T3'))";
function quoteIdent(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function tableExists(db: SqlDatabase, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = $1").get(table));
}

function columnsOf(db: SqlDatabase, table: string): Set<string> {
  if (!tableExists(db, table)) return new Set();
  return new Set(
    (db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all() as Array<{ name: string }>)
      .map((row) => row.name),
  );
}

function ensureReferenceAnomalyTable(db: SqlDatabase): void {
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

function mappedRevisionForLegacyReference(
  db: SqlDatabase,
  legacyRevisionId: number,
): { materialId: number; revisionNo: string | null } | null {
  if (!tableExists(db, 'material_revisions')) return null;
  const columns = columnsOf(db, 'material_revisions');
  if (!columns.has('materialId') || !columns.has('revisionNo')) return null;
  const row = db.prepare(`
    SELECT "materialId" AS material_id, "revisionNo" AS revision_no
      FROM material_revisions
     WHERE id = $1
  `).get(legacyRevisionId) as SqlRow | undefined;
  if (!row) return null;
  return {
    materialId: Number(row.material_id),
    revisionNo: row.revision_no === null ? null : String(row.revision_no),
  };
}

function mapLegacyRevision(
  db: SqlDatabase,
  legacy: { materialId: number; revisionNo: string | null },
): { revisionId: number | null; reason: LegacyRevisionReferenceAnomaly['reason'] | null } {
  if (legacy.revisionNo !== null) {
    const rows = db.prepare(`
      SELECT id
        FROM md_material_revision
       WHERE material_id = $1 AND revision_label = $2
       ORDER BY id
    `).all(legacy.materialId, legacy.revisionNo) as SqlRow[];
    if (rows.length === 1) return { revisionId: Number(rows[0]!.id), reason: null };
    return {
      revisionId: null,
      reason: rows.length > 1 ? 'ambiguous_revision' : 'unmapped_revision',
    };
  }

  if (!tableExists(db, 'md_material_pointer')
      || !columnsOf(db, 'md_material_pointer').has('current_draft_revision_id')) {
    return { revisionId: null, reason: 'unmapped_revision' };
  }
  const rows = db.prepare(`
    SELECT current_draft_revision_id AS revision_id
      FROM md_material_pointer
     WHERE material_id = $1
       AND current_draft_revision_id IS NOT NULL
  `).all(legacy.materialId) as SqlRow[];
  if (rows.length === 1) return { revisionId: Number(rows[0]!.revision_id), reason: null };
  return {
    revisionId: null,
    reason: rows.length > 1 ? 'ambiguous_revision' : 'unmapped_revision',
  };
}

function collectLegacyReferenceEvidence(
  db: SqlDatabase,
  candidates: Set<number>,
  evidence: Map<number, Set<string>>,
): LegacyRevisionReferenceAnomaly[] {
  const anomalies: LegacyRevisionReferenceAnomaly[] = [];
  const addLegacyTable = (
    table: 'maturity_records' | 'material_audit',
    reasonName: 'maturity_record' | 'material_audit',
  ) => {
    const columns = columnsOf(db, table);
    if (!columns.has('revisionId')) return;
    const materialSelect = columns.has('materialId')
      ? 'materialId AS source_material_id'
      : 'NULL AS source_material_id';
    const rows = db.prepare(`
      SELECT id, "revisionId" AS legacy_revision_id, ${materialSelect}
        FROM ${quoteIdent(table)}
       WHERE "revisionId" IS NOT NULL
       ORDER BY id
    `).all() as SqlRow[];

    for (const row of rows) {
      const sourceRowId = Number(row.id);
      const legacyRevisionId = Number(row.legacy_revision_id);
      const legacy = mappedRevisionForLegacyReference(db, legacyRevisionId);
      if (!legacy) {
        anomalies.push({
          sourceTable: table,
          sourceRowId,
          legacyRevisionId,
          reason: 'missing_legacy_revision',
        });
        continue;
      }
      if (row.source_material_id !== null
          && Number(row.source_material_id) !== legacy.materialId) {
        anomalies.push({
          sourceTable: table,
          sourceRowId,
          legacyRevisionId,
          reason: 'audit_material_mismatch',
        });
        continue;
      }
      const mapped = mapLegacyRevision(db, legacy);
      if (mapped.revisionId === null) {
        anomalies.push({
          sourceTable: table,
          sourceRowId,
          legacyRevisionId,
          reason: mapped.reason!,
        });
        continue;
      }
      addEvidence(evidence, mapped.revisionId, reasonName, candidates);
    }
  };

  addLegacyTable('maturity_records', 'maturity_record');
  addLegacyTable('material_audit', 'material_audit');
  return anomalies;
}

function persistLegacyReferenceAnomalies(
  db: SqlDatabase,
  anomalies: LegacyRevisionReferenceAnomaly[],
  detectedAt: string,
): void {
  ensureReferenceAnomalyTable(db);
  const insert = db.prepare(`
    INSERT OR IGNORE INTO md_maturity_reference_anomaly (
      migration_id, phase, source_table, source_row_id, reference_column,
      reference_id, reason, row_json, detected_at
    ) VALUES (?, 'after', ?, ?, 'revisionId', ?, ?, NULL, ?)
  `);
  for (const anomaly of anomalies) {
    insert.run(
      MATERIAL_MATURITY_MIGRATION_ID,
      anomaly.sourceTable,
      String(anomaly.sourceRowId),
      anomaly.legacyRevisionId,
      anomaly.reason,
      detectedAt,
    );
  }
}

function readCandidates(db: SqlDatabase): RevisionCandidate[] {
  return (db.prepare(`
    SELECT id, material_id, financial_category, maturity, workflow_instance_id
      FROM md_material_revision
     ORDER BY id
  `).all() as SqlRow[]).map((row) => ({
    id: Number(row.id),
    materialId: Number(row.material_id),
    financialCategory: Number(row.financial_category),
    maturity: row.maturity === null ? null : String(row.maturity),
    workflowInstanceId: row.workflow_instance_id === null ? null : String(row.workflow_instance_id),
  }));
}

function addEvidence(
  evidence: Map<number, Set<string>>,
  revisionId: unknown,
  reason: string,
  candidates: Set<number>,
): void {
  const id = Number(revisionId);
  if (!candidates.has(id)) return;
  const bucket = evidence.get(id) ?? new Set<string>();
  bucket.add(reason);
  evidence.set(id, bucket);
}

function collectEvidence(
  db: SqlDatabase,
  candidates: Set<number>,
  preserveOnlyValidationBinding: boolean,
): Map<number, Set<string>> {
  const evidence = new Map<number, Set<string>>();
  const addTable = (table: string, column: string, reason: string, where = '1 = 1') => {
    const columns = columnsOf(db, table);
    if (!columns.has(column)) return;
    const rows = db.prepare(
      `SELECT ${quoteIdent(column)} AS revision_id FROM ${quoteIdent(table)} WHERE ${column} IS NOT NULL AND (${where})`,
    ).all() as SqlRow[];
    for (const row of rows) addEvidence(evidence, row.revision_id, reason, candidates);
  };

  addTable('md_maturity_application', 'revision_id', 'maturity_application');
  addTable('md_maturity_confirm', 'revision_id', 'maturity_confirm');
  addTable('md_maturity_erp_check', 'revision_id', 'maturity_erp_check');
  addTable('md_first_code', 'revision_id', 'first_code');
  addTable('md_production_switch', 'from_revision_id', 'production_switch');
  addTable('md_production_switch', 'to_revision_id', 'production_switch');
  addTable('md_switch_check', 'from_revision_id', 'switch_check');
  addTable('md_switch_check', 'to_revision_id', 'switch_check');
  addTable('md_revision_erp_recheck', 'revision_id', 'revision_erp_recheck');
  addTable('md_release_publish', 'revision_id', 'release_publish');
  addTable('md_audit_log', 'revision_id', 'audit');
  addTable('md_material_change', 'revision_id', 'material_change');
  // maturity_records/material_audit 的 revisionId 属于旧 material_revisions，
  // 上面的新模型表不能按数字 ID 直连；由调用方用可靠映射补齐。

  const bindingColumns = columnsOf(db, 'md_erp_binding');
  if (bindingColumns.has('revision_id')) {
    const rows = db.prepare(`SELECT revision_id, purpose FROM md_erp_binding WHERE revision_id IS NOT NULL`).all() as SqlRow[];
    for (const row of rows) {
      const purpose = String(row.purpose ?? '').trim().toLowerCase();
      const validation = ['', 'validation', 'verify', 'verification'].includes(purpose);
      if (!preserveOnlyValidationBinding || !validation) {
        addEvidence(evidence, row.revision_id, `erp_binding:${purpose || 'unknown'}`, candidates);
      }
    }
  }

  const pointerColumns = columnsOf(db, 'md_material_pointer');
  if (pointerColumns.has('current_production_revision_id')) {
    const rows = db.prepare(`
      SELECT current_production_revision_id AS revision_id
        FROM md_material_pointer
       WHERE current_production_revision_id IS NOT NULL
    `).all() as SqlRow[];
    for (const row of rows) addEvidence(evidence, row.revision_id, 'production_pointer', candidates);
  }

  return evidence;
}

function sqliteSchemaState(db: SqlDatabase): {
  sql: string;
  oldConstraint: boolean;
  newConstraint: boolean;
} {
  const row = db.prepare(`
    SELECT sql FROM sqlite_master
     WHERE type = 'table' AND name = 'md_material_revision'
  `).get() as { sql?: string } | undefined;
  if (!row?.sql) throw new Error('成熟度迁移缺少 md_material_revision 表');
  const normalized = row.sql.replace(/\s+/g, ' ').toLowerCase();
  const oldConstraint = normalized.includes(
    "maturity is null or (maturity in ('t1','t2','t3') and financial_category in (3,5,10))",
  );
  const newConstraint = normalized.includes("maturity is null or maturity in ('t1','t2','t3')");
  return { sql: row.sql, oldConstraint, newConstraint: !oldConstraint && newConstraint };
}

function rebuildRevisionTableForAllCategories(db: SqlDatabase): void {
  const state = sqliteSchemaState(db);
  if (state.newConstraint) return;
  if (!state.oldConstraint || !OLD_SQLITE_MATURITY_CHECK.test(state.sql)) {
    throw new Error('md_material_revision 成熟度约束不是已知 v17 形式，拒绝猜测修改');
  }

  const backupTable = 'md_material_revision__mat_v17_backup';
  if (tableExists(db, backupTable)) {
    throw new Error(`迁移暂存表 ${backupTable} 已存在，拒绝覆盖`);
  }

  const columns = (db.prepare('PRAGMA table_info(md_material_revision)').all() as Array<{ name: string }>)
    .map((row) => row.name);
  if (!columns.includes('maturity') || !columns.includes('financial_category')) {
    throw new Error('md_material_revision 缺少成熟度迁移所需列');
  }
  const columnList = columns.map(quoteIdent).join(', ');
  const dependentSql = (db.prepare(`
    SELECT sql FROM sqlite_master
     WHERE tbl_name = 'md_material_revision'
       AND type IN ('index', 'trigger')
       AND sql IS NOT NULL
     ORDER BY CASE type WHEN 'index' THEN 0 ELSE 1 END, name
  `).all() as Array<{ sql: string }>).map((row) => row.sql);

  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'md_material_revision'")
    .get() as { seq?: number } | undefined;
  const max = db.prepare('SELECT COALESCE(MAX(id), 0) AS maxId FROM md_material_revision')
    .get() as { maxId: number };
  const nextSequence = Math.max(Number(seq?.seq ?? 0), Number(max.maxId));
  const beforeCount = Number((db.prepare('SELECT COUNT(*) AS c FROM md_material_revision').get() as { c: number }).c);

  const replacementSql = state.sql.replace(OLD_SQLITE_MATURITY_CHECK, NEW_SQLITE_MATURITY_CHECK);
  if (replacementSql === state.sql || !sqliteNewConstraintInSql(replacementSql)) {
    throw new Error('未能精确替换 v17 成熟度 CHECK');
  }

  const legacyWasOn = Number(db.pragma('legacy_alter_table', { simple: true })) === 1;
  db.pragma('legacy_alter_table = ON');
  try {
    // 先保留旧表并立即以原名建新表。foreign_keys=OFF + legacy_alter_table=ON
    // 保证其它表/触发器里的 md_material_revision 引用不会被改写成暂存表。
    db.raw.exec(`ALTER TABLE md_material_revision RENAME TO ${quoteIdent(backupTable)}`);
    db.raw.exec(replacementSql);
    db.raw.exec(`INSERT INTO md_material_revision (${columnList}) SELECT ${columnList} FROM ${quoteIdent(backupTable)}`);
    db.raw.exec(`DROP TABLE ${quoteIdent(backupTable)}`);
    for (const sql of dependentSql) db.raw.exec(sql);
    db.raw.exec("DELETE FROM sqlite_sequence WHERE name IN ('md_material_revision', 'md_material_revision__mat_v17_backup')");
    db.raw.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES ('md_material_revision', ?)").run(nextSequence);
  } finally {
    db.pragma(`legacy_alter_table = ${legacyWasOn ? 'ON' : 'OFF'}`);
  }

  const afterCount = Number((db.prepare('SELECT COUNT(*) AS c FROM md_material_revision').get() as { c: number }).c);
  if (afterCount !== beforeCount) throw new Error(`成熟度迁移行数变化：${beforeCount} -> ${afterCount}`);
  if (!sqliteSchemaState(db).newConstraint) throw new Error('成熟度迁移后未检出全类别 CHECK');
}

function sqliteNewConstraintInSql(sql: string): boolean {
  const normalized = sql.replace(/\s+/g, ' ').toLowerCase();
  return normalized.includes("maturity is null or maturity in ('t1','t2','t3')")
    && !normalized.includes('financial_category in (3,5,10)');
}

function writeMeta(db: SqlDatabase, key: string, value: string, now: string): void {
  db.prepare(`
    INSERT INTO md_migration_meta(meta_key, meta_value, updated_at)
    VALUES ($1, $2, $3)
    ON CONFLICT(meta_key) DO UPDATE
      SET meta_value = excluded.meta_value,
          updated_at = excluded.updated_at
  `).run(key, value, now);
}

function readSchemaVersion(db: SqlDatabase): string | null {
  if (!tableExists(db, 'schema_meta')) return null;
  const row = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema.version'").get() as { value?: string } | undefined;
  return row?.value ?? null;
}

/**
 * 执行 v17 -> v18。可在 migrateAll 的迁移事务内调用；若独立调用，本函数自行
 * 关闭外键并开启事务。业务行只允许 NULL -> T1 这一种回填。
 */
export function migrateMaterialMaturityAllCategories(
  db: SqlDatabase,
  options: { now?: string } = {},
): MaterialMaturityMigrationReport {
  if (db.dialect !== 'sqlite') {
    throw new Error('运行时迁移函数只执行 SQLite；PostgreSQL 请执行 maturity-all-categories-v18.pg.sql');
  }
  if (!tableExists(db, 'md_material_revision')) {
    return {
      migrationId: MATERIAL_MATURITY_MIGRATION_ID,
      dialect: 'sqlite',
      fromVersion: '17',
      toVersion: '18',
      applied: false,
      alreadyApplied: false,
      constraintChanged: false,
      scanned: 0,
      preservedMaturityIds: [],
      backfilledT1Ids: [],
      uncertain: [],
      legacyReferenceAnomalies: [],
      foreignKeyViolations: 0,
      legacyForeignKeyViolations: 0,
      integrityCheck: 'not-run:no-v17-table',
    };
  }
  if (!tableExists(db, 'md_migration_meta') || !tableExists(db, 'sqlite_sequence')) {
    throw new Error('成熟度迁移缺少 md_migration_meta/sqlite_sequence');
  }

  const marker = (db.prepare('SELECT meta_value FROM md_migration_meta WHERE meta_key = $1')
    .get(MATERIAL_MATURITY_MIGRATION_ID) as { meta_value?: string } | undefined)?.meta_value ?? null;
  const initialSchema = sqliteSchemaState(db);
  const alreadyApplied = marker === '18' && initialSchema.newConstraint;
  const fkWasOn = Number(db.pragma('foreign_keys', { simple: true })) === 1;
  const ownsTransaction = !db.inTransaction;
  let report: MaterialMaturityMigrationReport | null = null;

  if (!ownsTransaction && fkWasOn) {
    throw new Error('成熟度迁移需要在外键关闭的迁移事务中执行');
  }

  if (ownsTransaction) db.pragma('foreign_keys = OFF');
  try {
    const run = () => {
      const beforeConstraint = sqliteSchemaState(db);
      rebuildRevisionTableForAllCategories(db);
      const afterConstraint = sqliteSchemaState(db);
      const candidates = readCandidates(db);
      const nullIds = new Set(candidates.filter((row) => row.maturity === null).map((row) => row.id));
      const evidence = collectEvidence(db, nullIds, true);
      const legacyReferenceAnomalies = collectLegacyReferenceEvidence(db, nullIds, evidence);
      const backfilledT1Ids: number[] = [];
      const uncertain: MaturityUncertainRow[] = [];

      for (const row of candidates) {
        if (row.maturity !== null) continue;
        const reasons = [...(evidence.get(row.id) ?? new Set<string>())];
        if (row.workflowInstanceId !== null) reasons.push('workflow_instance_id');
        if (reasons.length) {
          uncertain.push({
            revisionId: row.id,
            materialId: row.materialId,
            financialCategory: row.financialCategory,
            reasons: [...new Set(reasons)].sort(),
          });
          continue;
        }
        const changed = db.prepare(
          "UPDATE md_material_revision SET maturity = 'T1' WHERE id = $1 AND maturity IS NULL",
        ).run(row.id).changes;
        if (changed === 1) backfilledT1Ids.push(row.id);
      }

      /**
       * 外键检查分两类处理：
       * - 旧模型表（material_audit / maturity_records）的孤立引用属于历史事实，
       *   已在 legacyReferenceAnomalies 里显式登记待核；保留原行、不阻断迁移。
       * - 新模型（md_*）外键失败仍视为迁移错误，必须停下定点处理。
       */
      const foreignKeyRows = db.pragma('foreign_key_check') as Array<{
        table?: string; rowid?: number; parent?: string; fkid?: number;
      }>;
      const legacyForeignKeys = foreignKeyRows.filter((row) => {
        const table = String(row.table ?? '');
        return table === 'material_audit' || table === 'maturity_records';
      });
      const blockingForeignKeys = foreignKeyRows.length - legacyForeignKeys.length;
      if (blockingForeignKeys > 0) {
        throw new Error(`成熟度迁移后新模型外键检查失败 ${blockingForeignKeys} 条`);
      }
      for (const row of legacyForeignKeys) {
        const sourceTable = String(row.table) as 'maturity_records' | 'material_audit';
        const sourceRowId = Number(row.rowid);
        const recorded = legacyReferenceAnomalies.some(
          (item) => item.sourceTable === sourceTable && item.sourceRowId === sourceRowId,
        );
        if (recorded) continue;
        let legacyRevisionId = 0;
        try {
          const source = db.prepare(
            `SELECT "revisionId" AS revision_id FROM ${quoteIdent(sourceTable)} WHERE rowid = $1`,
          ).get(sourceRowId) as SqlRow | undefined;
          legacyRevisionId = Number(source?.revision_id ?? 0);
        } catch {
          legacyRevisionId = 0;
        }
        legacyReferenceAnomalies.push({
          sourceTable, sourceRowId, legacyRevisionId, reason: 'foreign_key_orphan',
        });
      }
      const foreignKeyViolations = foreignKeyRows.length;
      const legacyForeignKeyViolations = legacyForeignKeys.length;
      const integrity = db.pragma('integrity_check', { simple: true });
      if (String(integrity) !== 'ok') throw new Error(`成熟度迁移后 integrity_check=${String(integrity)}`);

      const result: MaterialMaturityMigrationReport = {
        migrationId: MATERIAL_MATURITY_MIGRATION_ID,
        dialect: 'sqlite',
        fromVersion: '17',
        toVersion: '18',
        applied: !alreadyApplied || beforeConstraint.oldConstraint || backfilledT1Ids.length > 0,
        alreadyApplied,
        constraintChanged: beforeConstraint.oldConstraint && afterConstraint.newConstraint,
        scanned: candidates.length,
        preservedMaturityIds: candidates.filter((row) => row.maturity !== null).map((row) => row.id),
        backfilledT1Ids,
        uncertain,
        legacyReferenceAnomalies,
        foreignKeyViolations,
        legacyForeignKeyViolations,
        integrityCheck: String(integrity),
      };

      const now = options.now ?? new Date().toISOString();
      persistLegacyReferenceAnomalies(db, legacyReferenceAnomalies, now);
      writeMeta(db, MATERIAL_MATURITY_MIGRATION_ID, MATERIAL_MATURITY_ALL_CATEGORIES_VERSION, now);
      if (result.applied) writeMeta(db, MATERIAL_MATURITY_MIGRATION_REPORT_ID, JSON.stringify({
        schemaVersionBefore: readSchemaVersion(db),
        scanned: result.scanned,
        preservedMaturityIds: result.preservedMaturityIds,
        backfilledT1Ids: result.backfilledT1Ids,
        uncertain: result.uncertain,
        legacyReferenceAnomalies: result.legacyReferenceAnomalies,
      }), now);
      report = result;
    };

    if (ownsTransaction) db.transaction(run).immediate();
    else run();
  } finally {
    if (ownsTransaction) db.pragma(`foreign_keys = ${fkWasOn ? 'ON' : 'OFF'}`);
  }
  return report!;
}
