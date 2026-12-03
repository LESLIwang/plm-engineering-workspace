import type { Db } from '../../core/database';

export type LibraryScope = 'home' | 'library';

const publicDocument = (row: any) => { if (!row) return row; const { storedName, ...document } = row; return document; };

/** 范围条件：Home 只看自己的，资料库看全部公共记录 */
function scopeWhere(scope: LibraryScope, ownerUserId: number | null, alias = 'd') {
  return scope === 'home'
    ? { sql: `${alias}.scope='home' AND ${alias}.ownerUserId=$1`, params: [ownerUserId] as unknown[] }
    : { sql: `${alias}.scope='library'`, params: [] as unknown[] };
}

export class DocumentRepository {
  constructor(private db: Db) {}

  list(scope: LibraryScope, ownerUserId: number) {
    const where = scopeWhere(scope, ownerUserId);
    return (this.db.prepare(`SELECT d.*,m.materialNo AS fmNo FROM documents d
      LEFT JOIN materials m ON m.id=d.materialId
      WHERE ${where.sql} ORDER BY d.id DESC`).all(...where.params) as any[]).map(publicDocument);
  }

  find(id: number, includeStoredName = false) {
    const row = this.db.prepare(`SELECT d.*,m.materialNo AS fmNo FROM documents d
      LEFT JOIN materials m ON m.id=d.materialId WHERE d.id=$1`).get(id) as any;
    return includeStoredName ? row : publicDocument(row);
  }

  create(data: any) {
    const result = this.db.prepare(`INSERT INTO documents
      (documentNo,name,documentType,version,materialId,fileName,storedName,fileSize,mimeType,status,owner,createdAt,folderId,scope,ownerUserId,originalClass)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`)
      .run(data.documentNo, data.name, data.documentType, data.version, data.materialId, data.fileName, data.storedName,
        data.fileSize, data.mimeType, data.status, data.owner, data.createdAt, data.folderId, data.scope, data.ownerUserId, data.originalClass ?? 'unclassified');
    return this.find(Number(result.lastInsertRowid));
  }

  update(id: number, data: any) {
    const keys = Object.keys(data);
    if (keys.length) this.db.prepare(`UPDATE documents SET ${keys.map((key, index) => `${key}=$${index + 1}`).join(',')} WHERE id=$${keys.length + 1}`).run(...keys.map((key) => data[key]), id);
    return this.find(id);
  }

  listFolders(scope: LibraryScope, ownerUserId: number) {
    const inner = scopeWhere(scope, ownerUserId);
    const outer = scopeWhere(scope, ownerUserId, 'f');
    return this.db.prepare(`SELECT f.*,
      (SELECT COUNT(*) FROM documents d WHERE d.folderId=f.id AND ${inner.sql}) AS directDocumentCount
      FROM document_folders f WHERE ${outer.sql}
      ORDER BY f.parentId, lower(f.name), f.id`).all(...outer.params);
  }

  findFolder(id: number) {
    return this.db.prepare('SELECT * FROM document_folders WHERE id=$1').get(id) as any;
  }

  findFolderSibling(parentId: number | null, name: string, scope: LibraryScope, ownerUserId: number, excludeId?: number) {
    // 位置参数化后不能再写 `@excludeId IS NULL OR ...`（PG 推断不出 `$n IS NULL` 的类型），改为按需拼接条件
    const args: unknown[] = [parentId, name, scope];
    let sql = `SELECT id FROM document_folders
      WHERE parentId IS NOT DISTINCT FROM $1 AND lower(name)=lower($2) AND scope=$3`;
    if (scope === 'home') { args.push(ownerUserId); sql += ` AND ownerUserId=$${args.length}`; }
    else sql += ' AND ownerUserId IS NULL';
    if (excludeId !== undefined) { args.push(excludeId); sql += ` AND id<>$${args.length}`; }
    return this.db.prepare(sql).get(...args);
  }

  createFolder(data: { name: string; parentId: number | null; createdAt: string; scope: LibraryScope; ownerUserId: number | null }) {
    const result = this.db.prepare(`INSERT INTO document_folders (name,parentId,createdAt,scope,ownerUserId)
      VALUES ($1,$2,$3,$4,$5)`).run(data.name, data.parentId, data.createdAt, data.scope, data.ownerUserId);
    return this.findFolder(Number(result.lastInsertRowid));
  }

  updateFolder(id: number, data: { name?: string; parentId?: number | null }) {
    const entries = Object.entries(data as Record<string, string | number | null>);
    if (entries.length) this.db.prepare(`UPDATE document_folders SET ${entries.map(([key], index) => `${key}=$${index + 1}`).join(',')} WHERE id=$${entries.length + 1}`).run(...entries.map(([, value]) => value), id);
    return this.findFolder(id);
  }

  isDescendant(folderId: number, possibleDescendantId: number) {
    return this.db.prepare(`WITH RECURSIVE descendants(id) AS (
      SELECT id FROM document_folders WHERE parentId=$1
      UNION ALL SELECT f.id FROM document_folders f JOIN descendants d ON f.parentId=d.id)
      SELECT id FROM descendants WHERE id=$2 LIMIT 1`).get(folderId, possibleDescendantId);
  }

  deleteEmptyFolder(id: number) {
    return this.db.prepare(`DELETE FROM document_folders WHERE id=$1
      AND NOT EXISTS (SELECT 1 FROM document_folders child WHERE child.parentId=document_folders.id)
      AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.folderId=document_folders.id)`).run(id);
  }
}
