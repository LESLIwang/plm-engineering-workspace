import type { Db } from '../../core/database';

 

export const HOME_ROOT_KEY = 'home_root';
export const HOME_INBOX_KEY = 'home_inbox';
export type SystemFolderKey = typeof HOME_ROOT_KEY | typeof HOME_INBOX_KEY;

/** 旧代码里 Home 收件目录的固定名称（只在 backfill 时用作"候选识别"，不是长期判据） */
export const LEGACY_HOME_INBOX_NAME = '新建物料';

/**
 * Home 根的默认名称。
 *
 * 只是**新建时**的名字，不是身份判据（身份认 `ws_system_folder`）。
 * 迁移模块用它判断"这个根还是不是原来的根"：改名即视为被用户当项目用了。
 */
export const DEFAULT_HOME_ROOT_NAME = '我的空间';

function tableExists(db: Db): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ws_system_folder'").get());
}

export function ensureHomeSystemTable(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ws_system_folder (
      user_id INTEGER NOT NULL,
      system_key TEXT NOT NULL CHECK (system_key IN ('home_root','home_inbox')),
      folder_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (user_id, system_key),
      UNIQUE (folder_id)
    );
    CREATE INDEX IF NOT EXISTS idx_ws_system_folder_user ON ws_system_folder(user_id, system_key);
  `);
}

export function systemFolderOf(db: Db, userId: number, key: SystemFolderKey): number | null {
  if (!tableExists(db)) return null;
  const row = db.prepare('SELECT folder_id FROM ws_system_folder WHERE user_id = ? AND system_key = ?')
    .get(userId, key) as { folder_id: number } | undefined;
  return row ? Number(row.folder_id) : null;
}

export function markSystemFolder(db: Db, userId: number, key: SystemFolderKey, folderId: number, at: string): void {
  ensureHomeSystemTable(db);
  db.prepare(
    'INSERT INTO ws_system_folder (user_id, system_key, folder_id, created_at) VALUES (?,?,?,?)'
    + ' ON CONFLICT(user_id, system_key) DO UPDATE SET folder_id = excluded.folder_id',
  ).run(userId, key, folderId, at);
}

export function clearSystemFolder(db: Db, userId: number, key: SystemFolderKey): void {
  if (!tableExists(db)) return;
  db.prepare('DELETE FROM ws_system_folder WHERE user_id = ? AND system_key = ?').run(userId, key);
}

/**
 * 启动时的幂等登记：只处理"已经存在的旧目录"，不创建、不移动。
 *
 * - Home 根：`scope='home' AND ownerUserId=? AND parentId IS NULL` 取最早一条（与 ensureHomeFolder 同规则）；
 * - 收件目录：该根下名为「新建物料」的直接子目录（同层唯一索引保证最多一条）。
 *
 * 之所以可以按名字找收件目录：这是**一次性的历史数据识别**，识别到之后名字就不再参与判定；
 * 找不到也只是不登记，后续真正建料时再补，不会影响既有内容。
 */
export function ensureHomeSystemFolders(db: Db): void {
  ensureHomeSystemTable(db);
  const users = db.prepare(
    "SELECT DISTINCT ownerUserId AS uid FROM document_folders WHERE scope='home' AND parentId IS NULL AND ownerUserId IS NOT NULL",
  ).all() as Array<{ uid: number }>;
  if (users.length === 0) return;
  const at = new Date().toISOString();
  db.transaction(() => {
    for (const { uid } of users) {
      const userId = Number(uid);
      const root = db.prepare(
        "SELECT id FROM document_folders WHERE scope='home' AND ownerUserId=? AND parentId IS NULL ORDER BY id LIMIT 1",
      ).get(userId) as { id: number } | undefined;
      if (!root) continue;
      const markedRoot = systemFolderOf(db, userId, HOME_ROOT_KEY);
      if (!markedRoot) {
        const taken = db.prepare('SELECT 1 FROM ws_system_folder WHERE folder_id = ?').get(Number(root.id));
        if (!taken) markSystemFolder(db, userId, HOME_ROOT_KEY, Number(root.id), at);
      }
      const inbox = db.prepare(
        "SELECT id FROM document_folders WHERE scope='home' AND ownerUserId=? AND parentId=? AND name=? ORDER BY id LIMIT 1",
      ).get(userId, Number(root.id), LEGACY_HOME_INBOX_NAME) as { id: number } | undefined;
      if (!inbox) continue;
      const markedInbox = systemFolderOf(db, userId, HOME_INBOX_KEY);
      if (markedInbox) continue;
      const taken = db.prepare('SELECT 1 FROM ws_system_folder WHERE folder_id = ?').get(Number(inbox.id));
      if (!taken) markSystemFolder(db, userId, HOME_INBOX_KEY, Number(inbox.id), at);
    }
  }).immediate();
}
