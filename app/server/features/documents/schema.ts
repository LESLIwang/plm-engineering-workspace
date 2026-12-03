import { tableColumns } from '../../core/db/introspect';
import type { Db } from '../../core/database';

/**
 * Ordinary-document version lineage.
 *
 * Existing `documents` rows remain the version objects referenced by folders,
 * releases and older integrations. This additive table only records which row
 * is the next immutable byte snapshot of the same logical document.
 */
export function migrateDocumentVersionHistory(db: Db): void {
  if (!tableColumns(db,'roles').includes('homeAudience')) {
    db.exec("ALTER TABLE roles ADD COLUMN homeAudience TEXT NOT NULL DEFAULT 'legacy' CHECK(homeAudience IN ('staff','restricted','legacy'))");
  }
  // Existing files have no proven original-file class. Derivatives stay available.
  if (!tableColumns(db,'documents').includes('originalClass')) {
    db.exec("ALTER TABLE documents ADD COLUMN originalClass TEXT NOT NULL DEFAULT 'unclassified' CHECK(originalClass IN ('rd','ordinary','unclassified'))");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS document_version_history (
      document_id INTEGER PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      family_id INTEGER NOT NULL,
      revision_no INTEGER NOT NULL CHECK (revision_no > 0),
      predecessor_document_id INTEGER UNIQUE REFERENCES documents(id) ON DELETE SET NULL,
      source_reference_id INTEGER,
      content_sha256 TEXT,
      content_origin TEXT NOT NULL DEFAULT 'legacy'
        CHECK (content_origin IN ('uploaded','legacy','missing')),
      metadata_version INTEGER NOT NULL DEFAULT 1 CHECK (metadata_version > 0),
      created_by_user_id INTEGER,
      created_at TEXT NOT NULL,
      UNIQUE (family_id, revision_no)
    );
    CREATE INDEX IF NOT EXISTS document_version_family_idx
      ON document_version_history(family_id, revision_no);
  `);

  // Every pre-existing document is its own root revision. We do not pretend
  // two historical rows with the same document number were already linked:
  // their byte lineage is unknown until a future explicit migration proves it.
  db.prepare(`
    INSERT INTO document_version_history
      (document_id, family_id, revision_no, predecessor_document_id,
       source_reference_id, content_sha256, content_origin, metadata_version,
       created_by_user_id, created_at)
    SELECT d.id, d.id, 1, NULL, NULL, NULL,
           'legacy',
           1, NULL, d.createdAt
      FROM documents d
     WHERE NOT EXISTS (
       SELECT 1 FROM document_version_history h WHERE h.document_id = d.id
     )
  `).run();
}
