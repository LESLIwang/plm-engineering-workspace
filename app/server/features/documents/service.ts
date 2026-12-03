import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { readBatchRequest } from '../../core/schema-v4';
import { optionalText, text } from '../../core/validation';
import { canAppendDocumentVersion, canEditContent, canReadObject, canViewFolder, effectiveFolderProject, objectOwner } from '../workspace/acl';
import { WorkspaceWriter, WorkspaceCurator } from '../workspace/writer';
import { hasEditAuthority } from '../workspace/acl';
import { assertActor } from '../workspace/service';
import { assertWorkspaceFileWriter, fileRoleCode, mayReadOriginal } from './file-policy';
import { isReadOnlyFileRole, isResearchFileRole } from '../../../shared/file-role-policy';
import { audit } from '../material-md/audit';
import { DocumentRepository, type LibraryScope } from './repository';

/** 查看者：Home 只允许本人，资料库为公共区 */
export type Viewer = { id: number; isAdmin: boolean };

 
const schema = z.object({
  documentNo: z.string().trim().min(1).optional(), name: text(300), documentType: z.enum(['图纸','规格书','工艺文件','评审记录','其他']),
  version: text(100), materialId: z.preprocess((value) => value === '' || value == null ? null : value, z.coerce.number().int().positive().nullish()),
  originalClass: z.enum(['rd','ordinary']).optional(),
  status: z.enum(['草稿']).default('草稿'),
  folderId: z.preprocess((value) => value === '' || value == null ? null : value, z.coerce.number().int().positive().nullish()),
  request_id: z.string().trim().min(8).max(100).optional(),
}).strict();
const folderNameSchema = z.string().trim().min(1, '文件夹名称不能为空').max(100).refine(value => !/[\\/\u0000-\u001f]/.test(value) && value !== '.' && value !== '..', '文件夹名称不能包含斜杠、反斜杠或控制字符');
const folderCreateSchema = z.object({ name: folderNameSchema, parentId: z.coerce.number().int().positive().nullish() });
const folderPatchSchema = z.object({ name: folderNameSchema.optional(), parentId: z.coerce.number().int().positive().nullish().optional() }).refine(value => Object.keys(value).length > 0, '至少提供一个修改字段');
const documentLocationSchema = z.object({ folderId: z.coerce.number().int().positive().nullable() });
const documentMetadataSchema = z.object({
  originalClass: z.enum(['ordinary','rd']).optional(),
  name: text(300).optional(),
  documentType: z.enum(['图纸','规格书','工艺文件','评审记录','其他']).optional(),
  expected_revision: z.coerce.number().int().positive(),
  request_id: z.string().trim().min(8).max(100).optional(),
}).strict().refine((value) => value.name !== undefined || value.documentType !== undefined || value.originalClass !== undefined, '至少提供一个可维护属性');
const documentNextVersionSchema = z.object({
  source_ref_id: z.coerce.number().int().positive(),
  version: text(100),
  name: text(300).optional(),
  documentType: z.enum(['图纸','规格书','工艺文件','评审记录','其他']).optional(),
  request_id: z.string().trim().min(8).max(100).optional(),
}).strict();

 
function ownerDisplayName(db: Db, userId: number): string {
  const row = db.prepare('SELECT displayName, username FROM users WHERE id = $1')
    .get(userId) as { displayName?: string | null; username?: string | null } | undefined;
  const display = String(row?.displayName ?? '').trim();
  if (display) return display;
  const account = String(row?.username ?? '').trim();
  return account || `用户#${userId}`;
}

export function safeFileName(input: string): string {
  // Busboy defaults filename parameters to Latin-1, while browsers send UTF-8.
  // Only reinterpret a byte-shaped string when it is strictly valid UTF-8.
  // Existing Unicode filenames and genuine Latin-1/invalid UTF-8 stay untouched.
  let decoded = input;
  if (/^[\u0000-\u00ff]*$/.test(input) && /[\u0080-\u00ff]/.test(input)) {
    try { decoded = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(input, 'latin1')); }
    catch { /* Preserve the original string; never replace malformed bytes with U+FFFD. */ }
  }
  const base = path.basename(decoded).normalize('NFKC').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim();
  return (base || 'document').slice(0, 180);
}

/**
 * Ordinary document numbers are separate from material/ERP numbering.
 * Pick the first prefix number above every existing DOC-<digits> value, not
 * the numeric tail of whichever row happens to have the largest id. The caller
 * invokes this inside BEGIN IMMEDIATE, so the scan and insert are serialized
 * with other uploads.
 */
export function nextDocumentNumber(db: Db): string {
  const rows = db.prepare("SELECT documentNo FROM documents WHERE documentNo LIKE 'DOC-%'").all() as Array<{ documentNo: string }>;
  let largest: bigint | null = null;
  let width = 4;
  for (const row of rows) {
    const match = /^DOC-(\d+)$/.exec(String(row.documentNo));
    if (!match) continue;
    const digits = match[1];
    const value = BigInt(digits);
    width = Math.max(width, digits.length);
    if (largest === null || value > largest) largest = value;
  }
  return `DOC-${((largest ?? 0n) + 1n).toString().padStart(width, '0')}`;
}

 
export type UploadFileStore = {
  write(uploadDir: string, storedName: string, buffer: Buffer): void;
  remove(uploadDir: string, storedName: string): void;
};

export const uploadFileStore: UploadFileStore = {
  write(uploadDir, storedName, buffer) {
    // 先写 .part 再 rename：避免"文件名已可见但内容还没写完"被读到半个文件
    const finalPath = path.join(uploadDir, storedName);
    const stagingPath = path.join(uploadDir, `${storedName}.part`);
    fs.writeFileSync(stagingPath, buffer, { flag: 'wx' });
    fs.renameSync(stagingPath, finalPath);
  },
  remove(uploadDir, storedName) {
    for (const name of [storedName, `${storedName}.part`]) {
      try { fs.rmSync(path.join(uploadDir, name), { force: true }); } catch { /* 尽力而为：清理失败不应掩盖原始错误 */ }
    }
  },
};

/** 崩溃孤儿检查：列出上传目录里残留的暂存文件（只读，供运维巡检） */
export function listOrphanTempFiles(uploadDir: string): string[] {
  if (!fs.existsSync(uploadDir)) return [];
  return fs.readdirSync(uploadDir).filter((name) => name.endsWith('.part'));
}

export class DocumentService {
  private repo: DocumentRepository;
  constructor(private db: Db, private uploadDir: string, private files: UploadFileStore = uploadFileStore) {
    this.repo = new DocumentRepository(db);
    fs.mkdirSync(uploadDir, { recursive: true });
  }
  private writer(viewer: Viewer, entryPoint: string) { return new WorkspaceWriter(this.db, viewer.id, entryPoint); }
  private curator(viewer: Viewer, entryPoint: string, hidden: 'forbidden' | 'notFound' = 'forbidden') {
    return new WorkspaceCurator(this.db, viewer.id, entryPoint, hidden);
  }
   
  list(scope: LibraryScope, viewer: Viewer) {
    const rows = this.repo.list(scope, viewer.id) as Array<{ id: number; scope?: string; ownerUserId?: number | null; status?: string }>;
    if (scope === 'home') return rows;
    return rows.filter((row) => this.objectReadable(row, viewer));
  }
   
  create(input: unknown, file: Express.Multer.File | undefined, scope: LibraryScope, viewer: Viewer) {
    if (!file) throw AppError.badRequest('请选择要上传的文件');
    const data = schema.parse(input);
    const originalClass = data.originalClass ?? (scope === 'home' ? 'ordinary' : 'unclassified');
    if (scope === 'home' && isReadOnlyFileRole(fileRoleCode(this.db, viewer.id))) throw AppError.forbidden('只读岗位不能上传文件');
    if (data.materialId && !this.db.prepare('SELECT id FROM materials WHERE id=$1').get(data.materialId)) throw AppError.badRequest('关联物料不存在');

    const writer = this.writer(viewer, scope === 'home' ? 'POST /api/documents?scope=home' : 'POST /api/documents');
     
    const owner = ownerDisplayName(this.db, viewer.id);
    const fileName = safeFileName(file.originalname);
    const requestKey = data.request_id
      ? `document-upload:${'0'.repeat(100)}:${createHash('sha256').update(data.request_id).digest('hex')}`
      : null;
    // Include bytes, not just filename/size: changed content is a different operation.
    const fingerprint = createHash('sha256').update(JSON.stringify({
      action: 'upload_document', scope, ...(data.originalClass ? {originalClass} : {}), folderId: data.folderId ?? null,
      documentNo: data.documentNo ?? null, name: data.name, documentType: data.documentType,
      version: data.version, materialId: data.materialId ?? null, status: data.status, owner,
      fileName, mimeType: file.mimetype || 'application/octet-stream',
      fileHash: createHash('sha256').update(file.buffer).digest('hex'),
    })).digest('hex');
    const replay = () => {
      if (!requestKey) return null;
      const previous = readBatchRequest(this.db, viewer.id, requestKey);
      if (!previous) return null;
      if (previous.fingerprint !== fingerprint) throw AppError.conflict('同一上传请求的内容已改变，请重新发起');
      const { document_id } = JSON.parse(previous.result) as { document_id: number };
      const document = this.repo.find(document_id);
      if (!document) throw AppError.notFound('上传结果已不存在，不能重试该请求');
      this.assertDocumentAccess(document, viewer);
      if (!this.objectReadable(document, viewer)) throw AppError.notFound('文件不存在');
      return { ...document, replayed: true };
    };
    // Avoid even a temporary second file for an ordinary response-loss retry.
    // Current target permission is checked before any stored result is disclosed.
    const previous = this.db.transaction(() => {
      assertActor(this.db, { userId: viewer.id });
      writer.resolveUploadTarget(scope, data.folderId ?? null);
      return replay();
    }).immediate();
    if (previous) return previous;

    const extension = path.extname(fileName).slice(0, 16);
    const storedName = `${randomUUID()}${extension}`;

    try {
      this.files.write(this.uploadDir, storedName, file.buffer);
      const result = this.db.transaction(() => {
         
        // 事务外那次解析只为早失败，真正作数的是这里。
        assertActor(this.db, { userId: viewer.id });
        const target = writer.resolveUploadTarget(scope, data.folderId ?? null);
        // A different process may have completed the same operation after preflight.
        const raced = replay();
        if (raced) return { document: raced, created: false };

        const created = this.repo.create({ ...data, originalClass, owner, status: '草稿', documentNo: data.documentNo || nextDocumentNumber(this.db),
          materialId: data.materialId ?? null, folderId: target.folderId, fileName, storedName, fileSize: file.size,
          mimeType: file.mimetype || 'application/octet-stream', createdAt: now(),
          scope, ownerUserId: scope === 'home' ? viewer.id : null });
        const refId = writer.attachUploadedDocument({ documentId: Number(created.id), target, documentNo: String(created.documentNo), name: String(created.name) });
        this.insertVersionHistory({
          documentId: Number(created.id), familyId: Number(created.id), revisionNo: 1,
          predecessorDocumentId: null, sourceReferenceId: refId,
          contentSha256: createHash('sha256').update(file.buffer).digest('hex'),
          contentOrigin: 'uploaded', userId: viewer.id, createdAt: now(),
        });
        if (requestKey) this.db.prepare('INSERT INTO ws_batch_request (user_id, request_id, fingerprint, result, created_at) VALUES ($1, $2, $3, $4, $5)')
          .run(viewer.id, requestKey, fingerprint, JSON.stringify({ document_id: Number(created.id) }), now());
        return { document: created, created: true };
      }).immediate();
      if (!result.created) this.files.remove(this.uploadDir, storedName);
      return result.document;
    } catch (error) {
      this.files.remove(this.uploadDir, storedName);
      if (String((error as Error).message).includes('UNIQUE') && String((error as Error).message).includes('documents')) {
        throw AppError.conflict('同一编号与版本的文件已存在；请修改编号或版本后重试');
      }
      throw error;
    }
  }

  /**
   * Only display name and document type are business-maintainable here.
   * Identity, number, version, owner, scope, folder and lifecycle stay out of
   * the request schema and can never be mass-assigned by this endpoint.
   */
  updateMetadata(id: number, input: unknown, scope: LibraryScope, viewer: Viewer) {
    assertWorkspaceFileWriter(this.db, viewer.id);
    const data = documentMetadataSchema.parse(input);
    const requestKey = data.request_id
      ? `document-metadata:${'0'.repeat(79)}:${createHash('sha256').update(data.request_id).digest('hex')}`
      : null;
    const fingerprint = createHash('sha256').update(JSON.stringify({
      action: 'update_document_metadata', document_id: id, scope, ...(data.originalClass ? {originalClass:data.originalClass} : {}),
      name: data.name ?? null, document_type: data.documentType ?? null,
      expected_revision: data.expected_revision,
    })).digest('hex');
    const replay = () => {
      if (!requestKey) return null;
      const previous = readBatchRequest(this.db, viewer.id, requestKey);
      if (!previous) return null;
      if (previous.fingerprint !== fingerprint) throw AppError.conflict('同一修改请求的内容已改变，请重新发起');
      const { document_id } = JSON.parse(previous.result) as { document_id: number };
      const document = this.readDocumentForMaintenance(document_id, scope, viewer);
      if (!this.canMaintainMetadata(document, viewer)) throw AppError.notFound('文件不存在');
      return { ...document, metadata_revision: this.metadataRevision(document_id), replayed: true };
    };

    return this.db.transaction(() => {
      assertActor(this.db, { userId: viewer.id });
      const raced = replay();
      if (raced) return raced;
      const document = this.readDocumentForMaintenance(id, scope, viewer);
      if (!this.canMaintainMetadata(document, viewer)) throw AppError.notFound('文件不存在');
      this.ensureVersionHistory(document);
      const beforeRevision = this.metadataRevision(id);
      const expected = Number(data.expected_revision);
      if (expected !== beforeRevision) {
        throw AppError.conflict(`文件属性已被其他操作更新（当前修订 ${beforeRevision}），请刷新后再改`);
      }
      const patch: Record<string, string> = {};
      if (data.originalClass !== undefined) {
        if (!isResearchFileRole(fileRoleCode(this.db, viewer.id)) || document.originalClass !== 'unclassified') {
          throw AppError.forbidden('仅研发工程师、NPI 在已有维护权限下可认定历史未分类文件');
        }
        patch.originalClass = data.originalClass;
      }
      if (data.name !== undefined) patch.name = data.name;
      if (data.documentType !== undefined) patch.documentType = data.documentType;
      const updated = this.repo.update(id, patch);
      this.db.prepare(`
        UPDATE document_version_history
           SET metadata_version = metadata_version + 1
         WHERE document_id = $1 AND metadata_version = $2
      `).run(id, beforeRevision);
      const afterRevision = this.metadataRevision(id);
      if (afterRevision !== beforeRevision + 1) throw AppError.conflict('文件属性并发修改冲突，请刷新后重试');
      audit(this.db, {
        entity_type: 'document', entity_id: id, action: 'metadata_update',
        before_value: { name: document.name, documentType: document.documentType, originalClass: document.originalClass, metadata_revision: beforeRevision },
        after_value: { ...patch, metadata_revision: afterRevision },
        operator: `user:${viewer.id}`,
        entry_point: 'PATCH /api/documents/:id',
      });
      if (requestKey) {
        this.db.prepare('INSERT INTO ws_batch_request (user_id, request_id, fingerprint, result, created_at) VALUES ($1, $2, $3, $4, $5)')
          .run(viewer.id, requestKey, fingerprint, JSON.stringify({ document_id: id }), now());
      }
      return { ...updated, metadata_revision: afterRevision, replayed: false };
    }).immediate();
  }

  /**
   * Version chain for one logical ordinary document. Each row remains a real
   * `documents` object with its own id and stored bytes; older references are
   * never repointed or overwritten.
   */
  history(id: number, scope: LibraryScope, viewer: Viewer) {
    const selected = this.readDocumentForMaintenance(id, scope, viewer);
    this.ensureVersionHistory(selected);
    const history = this.db.prepare(`
      SELECT h.*, d.id, d.documentNo, d.name, d.documentType, d.version, d.fileName,
             d.fileSize, d.mimeType, d.status, d.owner, d.createdAt,
             d.storedName, d.scope, d.ownerUserId, d.originalClass
        FROM document_version_history h
        JOIN documents d ON d.id = h.document_id
       WHERE h.family_id = (SELECT family_id FROM document_version_history WHERE document_id = $1)
       ORDER BY h.revision_no ASC
    `).all(id) as any[];
    const visible = history.filter((row) => this.objectReadable(row, viewer));
    return {
      family_id: this.familyIdOf(id),
      selected_document_id: id,
      versions: visible.map((row) => {
        const contentSha256 = this.ensureStoredHash(row) ?? row.content_sha256 ?? null;
        const refs = this.db.prepare(`
          SELECT ref_origin, COUNT(*) AS count
            FROM ws_folder_ref
           WHERE object_type = 'document' AND object_id = $1
           GROUP BY ref_origin ORDER BY ref_origin
        `).all(Number(row.document_id)) as Array<{ ref_origin: string; count: number }>;
        const successor = this.db.prepare(
          'SELECT document_id FROM document_version_history WHERE predecessor_document_id = $1 LIMIT 1',
        ).get(Number(row.document_id)) as { document_id: number } | undefined;
        const referenceCount = refs.reduce((sum, item) => sum + Number(item.count), 0);
        return {
          document_id: Number(row.document_id),
          revision_no: Number(row.revision_no),
          can_download_original: mayReadOriginal(fileRoleCode(this.db, viewer.id), row.originalClass),
          predecessor_document_id: row.predecessor_document_id === null ? null : Number(row.predecessor_document_id),
          document_no: String(row.documentNo),
          name: String(row.name),
          document_type: String(row.documentType),
          version: String(row.version),
          file_name: String(row.fileName),
          file_size: Number(row.fileSize),
          mime_type: String(row.mimeType),
          status: String(row.status),
          owner: String(row.owner),
          created_at: String(row.createdAt),
          metadata_revision: Number(row.metadata_version),
          sha256: contentSha256,
          byte_identity: contentSha256 ? 'sha256' : 'unavailable',
          // A superseded version stays retained because it is already being
          // referenced or because its lifecycle made it a fixed publication.
          retention: successor
            ? (referenceCount > 0 ? 'referenced-history' : 'fixed-history')
            : 'current-or-leaf',
          reference_count: referenceCount,
          reference_origins: Object.fromEntries(refs.map((item) => [item.ref_origin, Number(item.count)])),
        };
      }),
    };
  }

  /**
   * Create a new draft object and adjacent folder reference. The source object
   * and every existing reference are left byte-for-byte untouched.
   */
  createNextVersion(id: number, input: unknown, file: Express.Multer.File | undefined, scope: LibraryScope, viewer: Viewer) {
    assertWorkspaceFileWriter(this.db, viewer.id);
    if (!file) throw AppError.badRequest('请选择下一版本文件');
    const data = documentNextVersionSchema.parse(input);
    const fileHash = createHash('sha256').update(file.buffer).digest('hex');
    const requestKey = data.request_id
      ? `document-version:${'0'.repeat(80)}:${createHash('sha256').update(data.request_id).digest('hex')}`
      : null;
    const fingerprint = createHash('sha256').update(JSON.stringify({
      action: 'upload_document_version', source_document_id: id, scope,
      source_ref_id: data.source_ref_id, version: data.version,
      name: data.name ?? null, document_type: data.documentType ?? null, file_hash: fileHash,
    })).digest('hex');
    const writer = this.writer(viewer, 'POST /api/documents/:id/versions');
    const replay = () => {
      if (!requestKey) return null;
      const previous = readBatchRequest(this.db, viewer.id, requestKey);
      if (!previous) return null;
      if (previous.fingerprint !== fingerprint) throw AppError.conflict('同一升版请求的文件或属性已改变，请重新发起');
      const { document_id } = JSON.parse(previous.result) as { document_id: number };
      const document = this.readDocumentForMaintenance(document_id, scope, viewer);
      if (!this.objectReadable(document, viewer)) throw AppError.notFound('文件不存在');
      return { ...document, metadata_revision: this.metadataRevision(document_id), replayed: true };
    };

    const preflight = this.db.transaction(() => {
      assertActor(this.db, { userId: viewer.id });
      const source = this.assertSourceReference(id, data.source_ref_id, scope, viewer, true);
      writer.resolveVersionTarget(scope, Number(source.folder_id), source.project_id);
      return replay();
    }).immediate();
    if (preflight) return preflight;

    const fileName = safeFileName(file.originalname);
    const storedName = `${randomUUID()}${path.extname(fileName).slice(0, 16)}`;
    try {
      this.files.write(this.uploadDir, storedName, file.buffer);
      const result = this.db.transaction(() => {
        assertActor(this.db, { userId: viewer.id });
        const source = this.assertSourceReference(id, data.source_ref_id, scope, viewer, true);
        if (source.status === '已作废') throw AppError.conflict('已作废的普通文档不能再升版');
        const target = writer.resolveVersionTarget(scope, Number(source.folder_id), source.project_id);
        const raced = replay();
        if (raced) return { document: raced, created: false };
        this.ensureVersionHistory(source);
        const sourceHistory = this.versionHistoryRow(source.id);
        const successor = this.db.prepare(
          'SELECT document_id FROM document_version_history WHERE predecessor_document_id = $1 LIMIT 1',
        ).get(source.id) as { document_id: number } | undefined;
        if (successor) throw AppError.conflict('该版本已经有下一版；请从最新版本继续升版');
        const revisionNo = Number(sourceHistory.revision_no) + 1;
        const created = this.repo.create({
          documentNo: source.documentNo, originalClass: source.originalClass,
          name: data.name ?? source.name,
          documentType: data.documentType ?? source.documentType,
          version: data.version,
          materialId: source.materialId ?? null,
          fileName, storedName, fileSize: file.size,
          mimeType: file.mimetype || 'application/octet-stream',
          status: '草稿', owner: ownerDisplayName(this.db, viewer.id), createdAt: now(),
          folderId: target.folderId, scope,
          ownerUserId: scope === 'home' ? viewer.id : null,
        });
        const refId = writer.attachUploadedDocument({
          documentId: Number(created.id), target,
          documentNo: String(created.documentNo), name: String(created.name),
        });
        this.insertVersionHistory({
          documentId: Number(created.id), familyId: Number(sourceHistory.family_id),
          revisionNo, predecessorDocumentId: source.id, sourceReferenceId: data.source_ref_id,
          contentSha256: fileHash, contentOrigin: 'uploaded', userId: viewer.id, createdAt: now(),
        });
        audit(this.db, {
          entity_type: 'document', entity_id: Number(created.id), action: 'upload_next_version',
          before_value: {
            source_document_id: source.id, source_version: source.version,
            source_file_name: source.fileName, source_sha256: this.ensureStoredHash(source) ?? null,
          },
          after_value: {
            version: created.version, file_name: created.fileName,
            sha256: fileHash, family_id: Number(sourceHistory.family_id), revision_no: revisionNo,
          },
          operator: `user:${viewer.id}`,
          entry_point: 'POST /api/documents/:id/versions',
        });
        if (requestKey) {
          this.db.prepare('INSERT INTO ws_batch_request (user_id, request_id, fingerprint, result, created_at) VALUES ($1, $2, $3, $4, $5)')
            .run(viewer.id, requestKey, fingerprint, JSON.stringify({ document_id: Number(created.id) }), now());
        }
        return { document: { ...created, metadata_revision: 1, replayed: false }, created: true };
      }).immediate();
      if (!result.created) this.files.remove(this.uploadDir, storedName);
      return result.document;
    } catch (error) {
      this.files.remove(this.uploadDir, storedName);
      if (String((error as Error).message).includes('UNIQUE') && String((error as Error).message).includes('documents')) {
        throw AppError.conflict('该版本号已存在；请选择新的版本号后重试');
      }
      throw error;
    }
  }

  private readDocumentForMaintenance(id: number, scope: LibraryScope, viewer: Viewer): any {
    const document = this.repo.find(id, true) as any;
    if (!document || document.scope !== scope) throw AppError.notFound('文件不存在');
    this.assertDocumentAccess(document, viewer);
    if (!this.objectReadable(document, viewer)) throw AppError.notFound('文件不存在');
    return document;
  }

  private canMaintainMetadata(document: any, viewer: Viewer): boolean {
    if (document.scope === 'home') return document.ownerUserId === viewer.id;
    return canEditContent(this.db, { userId: viewer.id }, {
      objectType: 'document', objectId: Number(document.id), status: document.status ?? null,
    });
  }

  private canCreateNextVersion(document: any, viewer: Viewer, referenceFolderId: number): boolean {
    if (document.scope === 'home') return document.ownerUserId === viewer.id;
    return canAppendDocumentVersion(this.db, { userId: viewer.id }, {
      objectType: 'document', objectId: Number(document.id), status: document.status ?? null,
    }, referenceFolderId);
  }

  private assertSourceReference(documentId: number, refId: number, scope: LibraryScope, viewer: Viewer, requireEdit: boolean): any {
    const document = this.readDocumentForMaintenance(documentId, scope, viewer);
    const ref = this.db.prepare(`
      SELECT id, folder_id FROM ws_folder_ref
       WHERE id = $1 AND object_type = 'document' AND object_id = $2
    `).get(refId, documentId) as { id: number; folder_id: number } | undefined;
    if (!ref) throw AppError.badRequest('所选位置与文件不匹配，请刷新后重试');
    if (requireEdit && !this.canCreateNextVersion(document, viewer, Number(ref.folder_id))) {
      throw AppError.notFound('文件不存在');
    }
    const owner = objectOwner(this.db, {
      objectType: 'document', objectId: documentId, status: document.status ?? null,
    });
    const projectId = owner?.projectId ?? (scope === 'library'
      ? effectiveFolderProject(this.db, Number(ref.folder_id))
      : null);
    return {
      ...document,
      folder_id: Number(ref.folder_id),
      source_ref_id: Number(ref.id),
      project_id: projectId,
    };
  }

  private ensureVersionHistory(document: any): void {
    const exists = this.db.prepare('SELECT 1 FROM document_version_history WHERE document_id = $1').get(Number(document.id));
    if (exists) return;
    const id = Number(document.id);
    this.insertVersionHistory({
      documentId: id, familyId: id, revisionNo: 1, predecessorDocumentId: null,
      sourceReferenceId: null, contentSha256: null, contentOrigin: 'legacy',
      userId: null, createdAt: String(document.createdAt ?? now()),
    });
    const hash = this.ensureStoredHash(document);
    if (hash) this.db.prepare('UPDATE document_version_history SET content_sha256 = $1, content_origin = $2 WHERE document_id = $3')
      .run(hash, 'legacy', id);
  }

  private insertVersionHistory(input: {
    documentId: number; familyId: number; revisionNo: number;
    predecessorDocumentId: number | null; sourceReferenceId: number | null;
    contentSha256: string | null; contentOrigin: 'uploaded' | 'legacy' | 'missing';
    userId: number | null; createdAt: string;
  }): void {
    this.db.prepare(`
      INSERT INTO document_version_history
        (document_id, family_id, revision_no, predecessor_document_id,
         source_reference_id, content_sha256, content_origin, metadata_version,
         created_by_user_id, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8,$9)
    `).run(
      input.documentId, input.familyId, input.revisionNo, input.predecessorDocumentId,
      input.sourceReferenceId, input.contentSha256, input.contentOrigin,
      input.userId, input.createdAt,
    );
  }

  private versionHistoryRow(id: number): any {
    const row = this.db.prepare('SELECT * FROM document_version_history WHERE document_id = $1').get(id);
    if (!row) throw AppError.notFound('文件不存在');
    return row;
  }

  private metadataRevision(id: number): number {
    const row = this.versionHistoryRow(id) as { metadata_version: number };
    return Number(row.metadata_version);
  }

  private familyIdOf(id: number): number {
    return Number((this.versionHistoryRow(id) as { family_id: number }).family_id);
  }

  /** Lazy hash cache for pre-existing files; no file bytes are altered. */
  private ensureStoredHash(document: any): string | null {
    if (document.content_sha256) return String(document.content_sha256);
    const storedName = String(document.storedName ?? '');
    if (!storedName || path.basename(storedName) !== storedName || !document.id) return null;
    const fullPath = path.resolve(this.uploadDir, storedName);
    if (path.dirname(fullPath) !== path.resolve(this.uploadDir) || !fs.existsSync(fullPath)) return null;
    const hash = createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
    this.db.prepare('UPDATE document_version_history SET content_sha256 = $1, content_origin = $2 WHERE document_id = $3')
      .run(hash, 'legacy', Number(document.id));
    return hash;
  }

   
  listFolders(scope: LibraryScope, viewer: Viewer) {
    const folders = this.repo.listFolders(scope, viewer.id) as Array<{ id: number; scope?: string; ownerUserId?: number | null }>;
    const visible = scope === 'home'
      ? folders.filter((folder) => folder.scope === 'home' && folder.ownerUserId === viewer.id)
      : folders.filter((folder) => canViewFolder(this.db, { userId: viewer.id }, folder.id));

    const counts = new Map<number, number>();
    const docs = this.repo.list(scope, viewer.id) as Array<{ id: number; scope?: string; ownerUserId?: number | null; status?: string; folderId?: number | null }>;
    for (const doc of docs) {
      if (scope !== 'home' && !this.objectReadable(doc, viewer)) continue;
      if (doc.folderId === null || doc.folderId === undefined) continue;
      counts.set(Number(doc.folderId), (counts.get(Number(doc.folderId)) ?? 0) + 1);
    }

    return visible.map((folder) => ({ ...folder, directDocumentCount: counts.get(Number(folder.id)) ?? 0 }));
  }
   
  createFolder(input: unknown, scope: LibraryScope, viewer: Viewer) {
    return this.writer(viewer, 'POST /api/document-folders').createFolder(input, scope);
  }
   
  updateFolder(id: number, input: unknown, viewer: Viewer) {
    return this.curator(viewer, 'PATCH /api/document-folders/:id', 'notFound').renameFolder(id, input);
  }
   
  deleteFolder(id: number, viewer: Viewer) {
    return this.curator(viewer, 'DELETE /api/document-folders/:id', 'notFound').deleteFolder(id);
  }
   
  /**
   * 旧 `PATCH /documents/:id/location`（P3-B 恢复）：走同一个引用移动服务。
   *
   * 适配规则：
   * - 源引用必须**唯一**（该文档只有一条引用）；多条 → 409 要求明确选择位置；
   * - 目标 `null`：Home 解析为本人收件目录；公共区明确要求给目录（不造无主根）；
   * - 成功后同步 `documents.folderId` 作为兼容展示位置（它不参与授权判定）；
   * - 对象、文件、管理锚点、显式对象授权一概不动。
   */
  moveDocument(id: number, input: unknown, scope: LibraryScope, viewer: Viewer) {
    assertWorkspaceFileWriter(this.db, viewer.id);
    const document = this.repo.find(id);
    if (!document) throw AppError.notFound('文件不存在');
    this.assertDocumentAccess(document, viewer);
    if (!this.objectReadable(document, viewer)) throw AppError.notFound('文件不存在');
    const { folderId } = documentLocationSchema.parse(input);

    const inboxId = scope === 'home' ? this.ensureInboxFolder(viewer.id) : null;
    const result = new WorkspaceCurator(this.db, viewer.id, 'PATCH /api/documents/:id/location')
      .moveDocumentRef({ documentId: id, targetFolderId: folderId ?? null, documentScope: scope, inboxFolderId: inboxId });

    return { ...this.repo.find(id), ref_id: result.ref_id, moved: result.moved, skipped_duplicate: result.skipped_duplicate };
  }
  /** 旧 Home 上传的默认收件目录：只读复用，不存在就建（与上传路径同一规则） */
  private ensureInboxFolder(userId: number): number {
    const existing = this.db
      .prepare("SELECT id FROM document_folders WHERE scope = 'home' AND ownerUserId = $1 AND parentId IS NULL ORDER BY id LIMIT 1")
      .get(userId) as { id: number } | undefined;
    if (existing) return Number(existing.id);
    throw AppError.badRequest('个人空间还没有收件目录；请先上传一次文件或新建目录');
  }
   
  transition(id: number, input: unknown, viewer: Viewer) {
    assertWorkspaceFileWriter(this.db, viewer.id);
    const { action } = z.object({ action: z.enum(['publish','obsolete']) }).strict().parse(input);

     
    return this.db.transaction(() => {
      assertActor(this.db, { userId: viewer.id });
      const document = this.repo.find(id); if (!document) throw AppError.notFound('文件不存在');
      this.assertDocumentAccess(document, viewer);
      if (!this.canLifecycle(document, viewer)) throw AppError.notFound('文件不存在');

      if (action === 'publish') {
        if (document.status !== '草稿') throw AppError.conflict('只有草稿文件可以发布');
        const updated = this.repo.update(id, { status: '已发布' });
        this.auditTransition(id, 'publish', '草稿', '已发布', viewer);
        return updated;
      }
      if (document.status !== '已发布') throw AppError.conflict('只有已发布文件可以作废');
      const updated = this.repo.update(id, { status: '已作废' });
      this.auditTransition(id, 'obsolete', '已发布', '已作废', viewer);
      return updated;
    }).immediate();
  }
  private canLifecycle(document: { id: number; scope?: string; ownerUserId?: number | null; status?: string }, viewer: Viewer): boolean {
    if (document.scope === 'home') return document.ownerUserId === viewer.id;
    return hasEditAuthority(this.db, { userId: viewer.id }, {
      objectType: 'document', objectId: Number(document.id), status: document.status ?? null,
    });
  }
  private auditTransition(id: number, action: string, from: string, to: string, viewer: Viewer) {
    audit(this.db, {
      entity_type: 'document',
      entity_id: id,
      action,
      before_value: { status: from },
      after_value: { status: to },
      operator: `user:${viewer.id}`,
      entry_point: `POST /api/documents/:id/transition (${action})`,
    });
  }
  private assertFolder(id: number | null, scope: LibraryScope, viewer: Viewer) {
    if (id === null) return;
    const folder = this.repo.findFolder(id);
    if (!folder || !this.canAccess(folder, scope, viewer)) throw AppError.badRequest('目标文件夹不存在');
  }
  private assertFolderNameAvailable(parentId: number | null, name: string, scope: LibraryScope, viewer: Viewer, excludeId?: number) {
    if (this.repo.findFolderSibling(parentId, name, scope, viewer.id, excludeId)) throw AppError.conflict('同一目录下已存在同名文件夹');
  }
  /** Home 区只能本人访问；资料库为公共 */
  private canAccess(row: { scope?: string; ownerUserId?: number | null }, scope: LibraryScope, viewer: Viewer) {
    if (scope === 'library') return row.scope === 'library';
    return row.scope === 'home' && row.ownerUserId === viewer.id;
  }
  private assertDocumentAccess(document: { scope?: string; ownerUserId?: number | null }, viewer: Viewer) {
    // 以数据库中的范围为准，不相信查询参数。管理员也不能绕过个人 Home 隔离。
    if (document.scope === 'library') return;
    if (document.scope === 'home' && document.ownerUserId === viewer.id) return;
    throw AppError.notFound('文件不存在');
  }
   
  private objectReadable(row: { id: number; scope?: string; ownerUserId?: number | null; status?: string }, viewer: Viewer): boolean {
    if (row.scope === 'home') return row.ownerUserId === viewer.id;
    return canReadObject(this.db, { userId: viewer.id }, { objectType: 'document', objectId: row.id, status: row.status ?? null });
  }
  readableFile(id: number, viewer: Viewer) {
    const document = this.repo.find(id, true); if (!document) throw AppError.notFound('文件不存在');
    this.assertDocumentAccess(document, viewer);
    // 原有角色门槛之上再叠加对象读：无权与不存在同形态，且在任何字节读取之前
    if (!this.objectReadable(document, viewer)) throw AppError.notFound('文件不存在');
    const fullPath = path.resolve(this.uploadDir, document.storedName);
    if (path.dirname(fullPath) !== path.resolve(this.uploadDir) || !fs.existsSync(fullPath)) throw AppError.notFound('文件实体不存在');
    return { fullPath, canDownload: mayReadOriginal(fileRoleCode(this.db, viewer.id), document.originalClass), fileName: String(document.fileName), size: Number(document.fileSize),
      version: String(document.version), status: String(document.status) };
  }
  download(id: number, viewer: Viewer) {
    const file = this.readableFile(id, viewer);
    if (!file.canDownload) throw AppError.forbidden('当前岗位只能看此文件的派生预览');
    return file;
  }
}
