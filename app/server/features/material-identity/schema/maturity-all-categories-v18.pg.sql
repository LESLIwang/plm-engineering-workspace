BEGIN;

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
