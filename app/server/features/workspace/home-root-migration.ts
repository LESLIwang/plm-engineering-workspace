import type { Db } from '../../core/database';
import {
  DEFAULT_HOME_ROOT_NAME, HOME_INBOX_KEY, HOME_ROOT_KEY, LEGACY_HOME_INBOX_NAME,
  ensureHomeSystemTable, markSystemFolder, systemFolderOf,
} from './home-system';

 

export type AdoptionStatus =
  | 'adopted'          // 本次已迁移（或 dry-run 下"将会迁移"）
  | 'already-migrated' // 迁移记录已存在，跳过
  | 'default-root'      
  | 'no-root'          // 没有登记/找不到 Home 根
  | 'renamed-empty'    // 改过名但没有收件目录与内容：不动，列为待判定
  | 'skipped';

export type AdoptionPlan = {
  userId: number;
  status: AdoptionStatus;
  reason: string;
  fromFolderId: number | null;
  fromName: string | null;
  inboxFolderId: number | null;
  inboxName: string | null;
  /** 老根下除收件目录外的其它子目录：原地保留，逐项列出（不按名字搬） */
  otherChildren: Array<{ id: number; name: string; disposition: 'kept' }>;
  directRefs: number;
  directDocuments: number;
  newRootId?: number | null;
};

export type AdoptionReport = {
  at: string;
  dryRun: boolean;
  applied: AdoptionPlan[];
  skipped: AdoptionPlan[];
   
  ambiguous: Array<{ userId: number; folderId: number; name: string; reason: string }>;
};

export type MigrationRow = {
  user_id: number;
  from_folder_id: number;
  new_root_id: number;
  inbox_folder_id: number | null;
  migrated_at: string;
  note: string | null;
};

function tableExists(db: Db, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

export function ensureHomeRootMigrationTable(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ws_home_root_migration (
      user_id INTEGER PRIMARY KEY,
      from_folder_id INTEGER NOT NULL,
      new_root_id INTEGER NOT NULL,
      inbox_folder_id INTEGER,
      migrated_at TEXT NOT NULL,
      note TEXT
    );
  `);
}

export function homeRootMigrationOf(db: Db, userId: number): MigrationRow | null {
  if (!tableExists(db, 'ws_home_root_migration')) return null;
  const row = db.prepare('SELECT * FROM ws_home_root_migration WHERE user_id = ?').get(userId) as MigrationRow | undefined;
  return row ?? null;
}

type FolderRow = { id: number; name: string; parentId: number | null; scope: string; ownerUserId: number | null };

function folderRow(db: Db, id: number): FolderRow | undefined {
  return db.prepare('SELECT id, name, parentId, scope, ownerUserId FROM document_folders WHERE id = ?')
    .get(id) as FolderRow | undefined;
}

function countRefs(db: Db, folderId: number): number {
  if (!tableExists(db, 'ws_folder_ref')) return 0;
  return Number((db.prepare('SELECT COUNT(*) AS c FROM ws_folder_ref WHERE folder_id = ?')
    .get(folderId) as { c: number }).c);
}

function countDocuments(db: Db, folderId: number, userId: number): number {
  if (!tableExists(db, 'documents')) return 0;
  return Number((db.prepare("SELECT COUNT(*) AS c FROM documents WHERE folderId = ? AND scope = 'home' AND ownerUserId = ?")
    .get(folderId, userId) as { c: number }).c);
}

/** 找出本人的收件目录：先按稳定登记，再按"老根的直接子目录 + 旧名"识别（一次性历史识别） */
function resolveInbox(db: Db, userId: number, rootId: number): { id: number; name: string } | null {
  const marked = systemFolderOf(db, userId, HOME_INBOX_KEY);
  if (marked !== null) {
    const row = folderRow(db, marked);
    if (row && row.scope === 'home' && Number(row.ownerUserId) === userId) return { id: row.id, name: row.name };
  }
  const row = db.prepare(
    `SELECT id, name FROM document_folders
      WHERE scope = 'home' AND ownerUserId = ? AND parentId = ? AND name = ?
      ORDER BY id LIMIT 1`,
  ).get(userId, rootId, LEGACY_HOME_INBOX_NAME) as { id: number; name: string } | undefined;
  return row ? { id: Number(row.id), name: String(row.name) } : null;
}

 
export function planHomeRootAdoptions(db: Db): AdoptionReport {
  ensureHomeSystemTable(db);
  ensureHomeRootMigrationTable(db);
  const now = new Date().toISOString();
  const applied: AdoptionPlan[] = [];
  const skipped: AdoptionPlan[] = [];
  const ambiguous: AdoptionReport['ambiguous'] = [];

  const users = db.prepare(
    "SELECT DISTINCT ownerUserId AS uid FROM document_folders WHERE scope='home' AND ownerUserId IS NOT NULL ORDER BY uid",
  ).all() as Array<{ uid: number }>;

  for (const { uid } of users) {
    const userId = Number(uid);
    const base: AdoptionPlan = {
      userId, status: 'skipped', reason: '', fromFolderId: null, fromName: null,
      inboxFolderId: null, inboxName: null, otherChildren: [], directRefs: 0, directDocuments: 0,
      newRootId: null,
    };
    const migrated = homeRootMigrationOf(db, userId);
    if (migrated) {
      skipped.push({ ...base, status: 'already-migrated', reason: '已有迁移记录，跳过（幂等）', fromFolderId: migrated.from_folder_id, newRootId: migrated.new_root_id });
      continue;
    }
    const rootId = systemFolderOf(db, userId, HOME_ROOT_KEY);
    if (rootId === null) {
      skipped.push({ ...base, status: 'no-root', reason: '没有 Home 根登记' });
      continue;
    }
    const root = folderRow(db, rootId);
    if (!root || root.scope !== 'home' || Number(root.ownerUserId) !== userId || root.parentId !== null) {
      skipped.push({ ...base, status: 'no-root', reason: '登记的根已不存在或已不在顶层', fromFolderId: rootId });
      continue;
    }
    if (root.name === DEFAULT_HOME_ROOT_NAME) {
      skipped.push({ ...base, status: 'default-root', reason: '根名仍是默认「我的空间」，未按项目使用', fromFolderId: rootId, fromName: root.name });
      continue;
    }
    const inbox = resolveInbox(db, userId, rootId);
    const directRefs = countRefs(db, rootId);
    const directDocuments = countDocuments(db, rootId, userId);
    const plan: AdoptionPlan = {
      ...base,
      fromFolderId: rootId,
      fromName: root.name,
      inboxFolderId: inbox?.id ?? null,
      inboxName: inbox?.name ?? null,
      directRefs,
      directDocuments,
    };
    if (!inbox && directRefs === 0 && directDocuments === 0) {
      skipped.push({ ...plan, status: 'renamed-empty', reason: '改过名但既无收件目录也无内容：保持原状，待人工判定' });
      ambiguous.push({ userId, folderId: rootId, name: root.name, reason: '根被改名但无使用痕迹，是否转为项目需人确认' });
      continue;
    }
    plan.otherChildren = (db.prepare(
      "SELECT id, name FROM document_folders WHERE scope='home' AND ownerUserId=? AND parentId=? AND id<>? ORDER BY id",
    ).all(userId, rootId, inbox?.id ?? -1) as Array<{ id: number; name: string }>)
      .map((row) => ({ id: Number(row.id), name: String(row.name), disposition: 'kept' as const }));
    plan.status = 'adopted';
    plan.reason = inbox
      ? '老根已改名且带收件目录：新建独立 Home 根，老根转为普通项目，收件目录与之并列'
      : '老根已改名且根上有内容：新建独立 Home 根，老根转为普通项目';
    applied.push(plan);
    // 老根下除收件目录外的子目录：原地保留，但归属需要人看
    for (const child of plan.otherChildren) {
      ambiguous.push({
        userId, folderId: child.id, name: child.name,
        reason: `仍挂在老项目「${root.name}」下；迁移不按名称搬动，如需并列请人工移动`,
      });
    }
  }

  return { at: now, dryRun: true, applied, skipped, ambiguous };
}

/**
 * 执行迁移（幂等）。`dryRun` 只返回计划，不写库。
 *
 * 每个账号一个事务：要么全部生效，要么全部回滚。
 */
export function applyHomeRootAdoptions(db: Db, options: { dryRun?: boolean; at?: string } = {}): AdoptionReport {
  ensureHomeSystemTable(db);
  ensureHomeRootMigrationTable(db);
  const plan = planHomeRootAdoptions(db);
  const at = options.at ?? new Date().toISOString();
  const dryRun = options.dryRun ?? false;
  const report: AdoptionReport = { at, dryRun, applied: [], skipped: plan.skipped, ambiguous: plan.ambiguous };
  if (dryRun) {
    report.applied = plan.applied;
    return report;
  }

  for (const item of plan.applied) {
    const userId = item.userId;
    const fromId = Number(item.fromFolderId);
    const inboxId = item.inboxFolderId === null ? null : Number(item.inboxFolderId);
    const adopt = db.transaction(() => {
      // 事务内再确认一次：避免并发/重复执行
      if (homeRootMigrationOf(db, userId)) return null;
      const root = folderRow(db, fromId);
      if (!root || root.parentId !== null || root.name === DEFAULT_HOME_ROOT_NAME) return null;
      const newRootId = Number(db.prepare(
        `INSERT INTO document_folders (name, parentId, createdAt, scope, ownerUserId, project_id)
         VALUES (?, NULL, ?, 'home', ?, NULL)`,
      ).run(DEFAULT_HOME_ROOT_NAME, at, userId).lastInsertRowid);
      // 只改父子关系：老根与收件目录的 id、名称、内容、引用、授权全部不动
      db.prepare('UPDATE document_folders SET parentId = ? WHERE id = ?').run(newRootId, fromId);
      if (inboxId !== null) db.prepare('UPDATE document_folders SET parentId = ? WHERE id = ?').run(newRootId, inboxId);
      markSystemFolder(db, userId, HOME_ROOT_KEY, newRootId, at);
      db.prepare(
        `INSERT INTO ws_home_root_migration (user_id, from_folder_id, new_root_id, inbox_folder_id, migrated_at, note)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(userId, fromId, newRootId, inboxId, at, `adopt:${root.name}`);
      return newRootId;
    }).immediate();
    report.applied.push({ ...item, newRootId: adopt ?? null, status: adopt === null ? 'skipped' : 'adopted' });
  }
  return report;
}

export type RevertResult = {
  userId: number;
  reverted: boolean;
  reason: string;
  fromFolderId: number | null;
  removedRootId: number | null;
};

/**
 * 还原一次迁移。
 *
 * 前置条件（任何一条不满足就拒绝，宁愿让人看现场也不猜）：
 * - 存在迁移记录；
 * - 新建的 Home 根仍存在、仍在顶层、且**除老根与收件目录外没有别的子目录**；
 * - 新根上没有直接内容（引用/文档）。
 *
 * 还原动作：老根回到顶层、收件目录回到老根下、home_root 登记指回老根、删除空的新根与迁移记录。
 */
export function revertHomeRootAdoption(db: Db, userId: number, at = new Date().toISOString()): RevertResult {
  ensureHomeRootMigrationTable(db);
  const row = homeRootMigrationOf(db, userId);
  const fail = (reason: string): RevertResult => ({
    userId, reverted: false, reason,
    fromFolderId: row?.from_folder_id ?? null, removedRootId: null,
  });
  if (!row) return fail('没有迁移记录，无需还原');
  const newRoot = folderRow(db, Number(row.new_root_id));
  if (!newRoot) return fail('迁移时新建的 Home 根已不存在，无法自动还原');
  if (newRoot.parentId !== null) return fail('新建的 Home 根已被移动，无法自动还原');
  const children = db.prepare('SELECT id FROM document_folders WHERE parentId = ?').all(newRoot.id) as Array<{ id: number }>;
  const allowed = new Set([Number(row.from_folder_id), row.inbox_folder_id === null ? -1 : Number(row.inbox_folder_id)]);
  const extra = children.filter((child) => !allowed.has(Number(child.id)));
  if (extra.length > 0) return fail(`新 Home 根下还有 ${extra.length} 个迁移后新增的目录，自动还原会把它们弄丢；请先人工移走`);
  if (countRefs(db, newRoot.id) > 0 || countDocuments(db, newRoot.id, userId) > 0) {
    return fail('新 Home 根上有迁移后新增的内容，自动还原会丢失；请先人工移走');
  }

  db.transaction(() => {
    db.prepare('UPDATE document_folders SET parentId = NULL WHERE id = ?').run(row.from_folder_id);
    if (row.inbox_folder_id !== null) {
      db.prepare('UPDATE document_folders SET parentId = ? WHERE id = ?').run(row.from_folder_id, row.inbox_folder_id);
    }
    markSystemFolder(db, userId, HOME_ROOT_KEY, Number(row.from_folder_id), at);
    db.prepare('DELETE FROM document_folders WHERE id = ?').run(row.new_root_id);
    db.prepare('DELETE FROM ws_home_root_migration WHERE user_id = ?').run(userId);
  }).immediate();
  return { userId, reverted: true, reason: '已还原为迁移前结构', fromFolderId: Number(row.from_folder_id), removedRootId: Number(row.new_root_id) };
}
