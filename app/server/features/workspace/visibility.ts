import { canBrowsePublicLibrary, isLibraryOrganizer } from './library-policy';
import type { Db } from '../../core/database';
import { canViewFolder, folderPerms, isProjectMember } from './acl';

 

/** 单次计算允许遍历的上限；超出即放弃精确值 */
const MAX_SCAN = 5000;

export type VisibleCount = { value: number | null; unavailable: boolean };

function unavailable(): VisibleCount {
  return { value: null, unavailable: true };
}

/**
 * 调用者可见的文档数。
 *
 * 口径与读取层完全一致：
 * - Home 文档：本人所有；
 * - 资料库文档：管理锚点继承的 `object.read` ∪ 显式对象授权。
 *
 * 先算出"对本人有 object.read 的管理目录"，再一次查出命中的文档 id，
 * 避免逐行 N+1。
 */
export function visibleDocumentCount(db: Db, userId: number): VisibleCount {
  const homeOwned = Number(
    (db.prepare("SELECT COUNT(*) AS c FROM documents WHERE scope = 'home' AND ownerUserId = $1").get(userId) as { c: number }).c,
  );

  if (!canBrowsePublicLibrary(db,userId)) return {value:homeOwned,unavailable:false};
  const anchors = db
    .prepare(
      `SELECT DISTINCT project_id, managed_folder_id FROM ws_object_owner
        WHERE object_type = 'document' AND project_id IS NOT NULL AND managed_folder_id IS NOT NULL`,
    )
    .all() as Array<{ project_id: number; managed_folder_id: number }>;
  if (anchors.length > MAX_SCAN) return unavailable();

  const permitted: number[] = [];
  const seen = new Set<number>();
  for (const anchor of anchors) {
    const folderId = Number(anchor.managed_folder_id);
    if (seen.has(folderId)) continue;
    seen.add(folderId);
    if (!isProjectMember(db, userId, Number(anchor.project_id)) && !isLibraryOrganizer(db,userId)) continue;
    if (!folderPerms(db, { userId }, folderId).has('object.read')) continue;
    permitted.push(folderId);
  }
  if (permitted.length > MAX_SCAN) return unavailable();

  const ids = new Set<number>();
  if (permitted.length) {
    const rows = db
      .prepare(
        `SELECT d.id AS id FROM documents d
           JOIN ws_object_owner o ON o.object_type = 'document' AND o.object_id = d.id
          WHERE d.scope = 'library' AND o.managed_folder_id IN (${permitted.map(() => '?').join(',')})`,
      )
      .all(...permitted) as Array<{ id: number }>;
    if (rows.length > MAX_SCAN) return unavailable();
    for (const row of rows) ids.add(Number(row.id));
  }

  const granted = db
    .prepare(
      `SELECT d.id AS id FROM documents d
         JOIN ws_object_grant g ON g.object_type = 'document' AND g.object_id = d.id
        WHERE d.scope = 'library' AND g.subject_user_id = ? AND g.revoked_at IS NULL AND g.perms LIKE '%object.read%'`,
    )
    .all(userId) as Array<{ id: number }>;
  if (granted.length + ids.size > MAX_SCAN) return unavailable();
  for (const row of granted) ids.add(Number(row.id));

  return { value: homeOwned + ids.size, unavailable: false };
}

/** 调用者可见的目录数（Home 本人 + 资料库 folder.view） */
export function visibleFolderCount(db: Db, userId: number): VisibleCount {
  const home = Number(
    (db.prepare("SELECT COUNT(*) AS c FROM document_folders WHERE scope = 'home' AND ownerUserId = $1").get(userId) as { c: number }).c,
  );
  const library = db.prepare("SELECT id FROM document_folders WHERE scope = 'library'").all() as Array<{ id: number }>;
  if (library.length > MAX_SCAN) return unavailable();

  let visible = 0;
  for (const row of library) {
    if (canViewFolder(db, { userId }, Number(row.id))) visible += 1;
  }
  return { value: home + visible, unavailable: false };
}
