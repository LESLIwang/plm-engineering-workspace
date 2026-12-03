import { closeSync, existsSync, lstatSync, openSync, readSync, realpathSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { audit } from '../material-md/audit';
import { fileDependency } from './dependencies';

 

export type RecycleStorage = { uploadDir: string; legacyUploadDir?: string | null };

export type RecycleView = {
  id: number;
  object_type: string;
  object_id: number;
  file_name: string;
  file_size: number;
  status: 'pending' | 'done' | 'failed';
  attempts: number;
  retained_reason: string | null;
  last_error: string | null;
  storage: 'primary' | 'legacy' | 'missing' | 'skipped';
  updated_at: string;
};

type RecycleRow = {
  id: number; object_type: string; object_id: number; file_name: string; stored_name: string;
  file_size: number; status: 'pending' | 'done' | 'failed'; attempts: number;
  retained_reason: string | null; last_error: string | null; content_sha256: string | null; updated_at: string;
};

function rowOf(db: Db, id: number): RecycleRow {
  const row = db.prepare('SELECT * FROM ws_object_recycle WHERE id = ?').get(id) as RecycleRow | undefined;
  if (!row) throw AppError.notFound('回收记录不存在');
  return row;
}

function viewOf(row: RecycleRow, storage: RecycleView['storage']): RecycleView {
  return {
    id: Number(row.id),
    object_type: String(row.object_type),
    object_id: Number(row.object_id),
    file_name: String(row.file_name),
    file_size: Number(row.file_size),
    status: row.status,
    attempts: Number(row.attempts),
    retained_reason: row.retained_reason ?? null,
    last_error: row.last_error ?? null,
    storage,
    updated_at: String(row.updated_at),
  };
}

/** 分块算摘要：大文件不进内存 */
function sha256File(file: string): string {
  const digest = createHash('sha256');
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      digest.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return digest.digest('hex');
}

type Resolved =
  | { state: 'ok'; kind: 'primary' | 'legacy'; full: string }
  | { state: 'missing' }
  | { state: 'unsafe'; reason: string };

 
function resolveWithin(storage: RecycleStorage, storedName: string): Resolved {
  const roots: Array<{ kind: 'primary' | 'legacy'; dir: string }> = [{ kind: 'primary', dir: storage.uploadDir }];
  if (storage.legacyUploadDir) roots.push({ kind: 'legacy', dir: storage.legacyUploadDir });
  for (const root of roots) {
    const candidate = path.join(root.dir, storedName);
    if (!existsSync(candidate)) continue;
    let real: string;
    try { real = realpathSync(candidate); } catch { continue; }
    const base = realpathSync(root.dir);
    if (!real.startsWith(base + path.sep)) {
      return { state: 'unsafe', reason: '目标路径不在上传根内，拒绝删除' };
    }
    // 只接受普通文件：目录、符号链接都拒绝（失败可重试，不当作"已删除"）
    const stat = lstatSync(real);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { state: 'unsafe', reason: '目标不是上传根内的普通文件，拒绝删除' };
    }
    return { state: 'ok', kind: root.kind, full: real };
  }
  return { state: 'missing' };
}

function markDone(db: Db, id: number, retained: string | null, error: string | null): void {
  db.prepare("UPDATE ws_object_recycle SET status='done', attempts=attempts+1, retained_reason=?, last_error=?, updated_at=? WHERE id=?")
    .run(retained, error, now(), id);
}

export function recycleView(db: Db, id: number): RecycleView {
  const row = rowOf(db, id);
  return viewOf(row, row.retained_reason ? 'skipped' : 'missing');
}

/**
 * 尝试回收。可重复调用：
 * - 已完成 → 原样返回；
 * - 已判定留存 → 原样返回（不再尝试删除）；
 * - 每次真正删除前：重查依赖、重算摘要、校验路径。
 */
export function runRecycle(
  db: Db, storage: RecycleStorage, id: number,
  operator: string, entryPoint: string,
): RecycleView {
  const row = rowOf(db, id);
  if (row.status === 'done') return viewOf(row, row.retained_reason ? 'skipped' : 'missing');
  if (row.retained_reason) {
    markDone(db, id, row.retained_reason, null);
    return viewOf(rowOf(db, id), 'skipped');
  }

  // 1) 依赖重查：这期间可能新增共用行，或历史快照仍需要这份内容
  const deps = fileDependency(db, row.stored_name);
  if (deps.shared > 0 || deps.submissions > 0) {
    const reason = [
      deps.shared > 0 ? `回收时仍有 ${deps.shared} 份版本资料共用同一物理文件` : null,
      deps.submissions > 0 ? `回收时仍有 ${deps.submissions} 次提交快照引用这份内容` : null,
    ].filter(Boolean).join('；');
    markDone(db, id, reason, null);
    audit(db, {
      entity_type: 'ws_object_recycle', entity_id: id, action: 'recycle_retained_on_recheck',
      after_value: { object_id: row.object_id, file_name: row.file_name, reason },
      operator, entry_point: entryPoint,
    });
    return viewOf(rowOf(db, id), 'skipped');
  }

  // 2) 路径安全：只认上传根内的普通文件；不安全的路径记 failed（可重试），不当成"已删除"
  const found = resolveWithin(storage, row.stored_name);
  if (found.state === 'unsafe') {
    db.prepare("UPDATE ws_object_recycle SET status='failed', attempts=attempts+1, last_error=?, updated_at=? WHERE id=?")
      .run(found.reason.slice(0, 400), now(), id);
    return viewOf(rowOf(db, id), 'missing');
  }
  if (found.state === 'missing') {
    markDone(db, id, null, null);
    audit(db, {
      entity_type: 'ws_object_recycle', entity_id: id, action: 'recycle_file_missing',
      after_value: { object_id: row.object_id, file_name: row.file_name, operator },
      operator, entry_point: entryPoint,
    });
    return viewOf(rowOf(db, id), 'missing');
  }

  // 3) 内容身份：首次记录摘要，重试时比对
  let digest = '';
  try {
    digest = sha256File(found.full);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    db.prepare("UPDATE ws_object_recycle SET status='failed', attempts=attempts+1, last_error=?, updated_at=? WHERE id=?")
      .run(`读取文件失败：${message}`.slice(0, 400), now(), id);
    return viewOf(rowOf(db, id), 'missing');
  }
  if (row.content_sha256 && row.content_sha256 !== digest) {
    const reason = '回收时发现同名文件内容已变化，保留当前文件';
    markDone(db, id, reason, null);
    audit(db, {
      entity_type: 'ws_object_recycle', entity_id: id, action: 'recycle_retained_content_changed',
      after_value: { object_id: row.object_id, file_name: row.file_name, expected: row.content_sha256, actual: digest },
      operator, entry_point: entryPoint,
    });
    return viewOf(rowOf(db, id), 'skipped');
  }
  if (!row.content_sha256) {
    db.prepare('UPDATE ws_object_recycle SET content_sha256=?, updated_at=? WHERE id=?').run(digest, now(), id);
  }

  try {
    unlinkSync(found.full);
    markDone(db, id, null, null);
    audit(db, {
      entity_type: 'ws_object_recycle', entity_id: id, action: 'recycle_file_deleted',
      after_value: { object_id: row.object_id, file_name: row.file_name, storage: found.kind, sha256: digest },
      operator, entry_point: entryPoint,
    });
    return viewOf(rowOf(db, id), found.kind);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    db.prepare("UPDATE ws_object_recycle SET status='failed', attempts=attempts+1, last_error=?, updated_at=? WHERE id=?")
      .run(message.slice(0, 400), now(), id);
    audit(db, {
      entity_type: 'ws_object_recycle', entity_id: id, action: 'recycle_file_failed',
      after_value: { object_id: row.object_id, file_name: row.file_name, error: message.slice(0, 200) },
      operator, entry_point: entryPoint,
    });
    return viewOf(rowOf(db, id), 'missing');
  }
}
