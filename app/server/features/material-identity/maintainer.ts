import { AppError } from '../../core/errors';
import type { Db } from '../../core/database';
import { ensureHomeFolder, ensureHomeInboxFolder } from '../workspace/writer';

 
export function ensureMaintainerSchema(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS md_material_maintainer (
      material_id INTEGER PRIMARY KEY,
      username TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      assigned_by TEXT NOT NULL,
      assigned_at TEXT NOT NULL,
      reason TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS md_material_maintainer_event (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      material_id INTEGER NOT NULL,
      from_user TEXT NOT NULL,
      to_user TEXT NOT NULL,
      assigned_by TEXT NOT NULL,
      reason TEXT NOT NULL,
      scope_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_maintainer_event ON md_material_maintainer_event(material_id, created_at);
  `);
}

const ensured = new WeakSet<object>();

export function maintainerOf(db: Db, materialId: number): string {
  if (!ensured.has(db)) { ensureMaintainerSchema(db); ensured.add(db); }
  const row = db.prepare('SELECT username FROM md_material_maintainer WHERE material_id = ?')
    .get(materialId) as { username: string } | undefined;
  if (row) return String(row.username);
  const material = db.prepare('SELECT created_by FROM md_material WHERE id = ?')
    .get(materialId) as { created_by: string } | undefined;
  return material ? String(material.created_by) : '';
}

export function isMaintainer(db: Db, actor: { username: string }, materialId: number): boolean {
  return maintainerOf(db, materialId) === actor.username;
}

/** 只有当前维护人可改草稿/发起升版；创建人若已交接则只剩浏览（按其余授权）。 */
export function assertMaintainer(db: Db, actor: { username: string }, materialId: number): void {
  const maintainer = maintainerOf(db, materialId);
  if (!maintainer) throw AppError.notFound('物料不存在');
  if (maintainer !== actor.username) {
    throw AppError.forbidden(`当前维护人是 ${maintainer}：只有维护人可以改草稿/发起升版；交接需由有交接权的人办理`);
  }
}

// Keep the receiver picker and submit-time authorization on exactly the same role rule.
const eligibleRole = `(u.isAdmin = 1 OR EXISTS (
  SELECT 1 FROM role_permissions rp JOIN permissions p ON p.id = rp.permissionId
  WHERE rp.roleId = u.roleId AND p.code = 'material.publish'
))`;

export function handoverRecipients(db: Db, materialId: number) {
  const material = db.prepare("SELECT identity_model FROM md_material WHERE id = ? AND deleted_at IS NULL").get(materialId) as {identity_model: string} | undefined;
  if (!material) throw AppError.notFound('物料不存在或已删除');
  if (material.identity_model !== 'stable_v1') throw AppError.conflict('旧模型物料不走新维护人移交');
  const maintainer = maintainerOf(db, materialId);
  const recipients = db.prepare(`SELECT u.username, u.displayName FROM users u
    WHERE u.status = '启用' AND u.username <> ? AND ${eligibleRole}
    ORDER BY u.displayName COLLATE NOCASE, u.username`).all(maintainer);
  return { maintainer, recipients };
}

export type HandoverOutcome = {
  materialId: number;
  creator: string;
  from: string;
  to: string;
  reason: string;
  /** true = 接收人本来就是当前维护人（重试/并发收敛），本次没有新增事件或第二条引用 */
  already: boolean;
  scope: {
    draftRevisionId: number | null;
    frozenRevisionId: number | null;
    returnedItems: number;
    homeRefFolderId: number;
    homeInboxFolderId: number;
  };
};

 
export function handoverMaintainer(
  db: Db, actor: { username: string }, materialId: number, toUsername: string, reason: string, expectedMaintainer?: string,
): HandoverOutcome {
  ensureMaintainerSchema(db);
  const material = db.prepare(`
    SELECT id, plm_no, status, created_by, identity_model, deleted_at FROM md_material WHERE id = ?
  `).get(materialId) as { id: number; plm_no: string; status: string; created_by: string; identity_model: string; deleted_at: string | null } | undefined;
  if (!material || material.deleted_at !== null) throw AppError.notFound('物料不存在或已删除');
  if (material.identity_model !== 'stable_v1') throw AppError.conflict('旧模型物料不走新维护人移交');

  const target = String(toUsername ?? '').trim();
  if (!target) throw AppError.badRequest('请指定接收人登录名');
  const recipient = db.prepare('SELECT id, username, status, isAdmin FROM users WHERE lower(username) = lower(?)')
    .get(target) as { id: number; username: string; status: string; isAdmin: number } | undefined;
  if (!recipient) throw AppError.notFound(`接收人 ${target} 不存在`);
  if (recipient.status !== '启用') throw AppError.conflict(`接收人 ${recipient.username} 已停用，不能接收维护权`);
  if (!db.prepare(`SELECT 1 FROM users u WHERE u.id = ? AND ${eligibleRole}`).get(recipient.id)) {
    throw AppError.conflict(`接收人 ${recipient.username} 没有发起/维护资格（material.publish），请先按授权流程处理`);
  }
  const text = String(reason ?? '').trim();
  if (text.length < 2) throw AppError.badRequest('移交必须填写原因（至少 2 个字）', [{ field: 'reason', message: '原因不能为空' }]);

  const at = new Date().toISOString();
   
  let outcome: HandoverOutcome | null = null;
  db.transaction(() => {
    const from = maintainerOf(db, materialId);
    if (expectedMaintainer !== undefined && from !== expectedMaintainer && from !== recipient.username) {
      throw AppError.conflict('维护人已变更，请关闭并重新打开移交窗口核对。');
    }
    const draft = db.prepare("SELECT id FROM md_material_revision WHERE material_id = ? AND status = 'draft' LIMIT 1")
      .get(materialId) as { id: number } | undefined;
    const frozen = db.prepare("SELECT id FROM md_material_revision WHERE material_id = ? AND status = 'frozen' LIMIT 1")
      .get(materialId) as { id: number } | undefined;
    const returned = db.prepare(`
      SELECT COUNT(*) AS c FROM md_release_request_item i
        JOIN md_material_revision r ON r.id = i.revision_id
       WHERE r.material_id = ? AND i.status = 'returned'
    `).get(materialId) as { c: number };

    ensureHomeFolder(db, Number(recipient.id), at);
    const homeInboxId = ensureHomeInboxFolder(db, Number(recipient.id), at);
    const already = from === recipient.username;

    if (!already) {
      db.prepare(`
        INSERT INTO md_material_maintainer (material_id, username, user_id, assigned_by, assigned_at, reason)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(material_id) DO UPDATE SET
          username = excluded.username, user_id = excluded.user_id,
          assigned_by = excluded.assigned_by, assigned_at = excluded.assigned_at, reason = excluded.reason
      `).run(materialId, recipient.username, Number(recipient.id), actor.username, at, text);

      db.prepare(`
        INSERT INTO md_material_maintainer_event (material_id, from_user, to_user, assigned_by, reason, scope_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(materialId, from, recipient.username, actor.username, text, JSON.stringify({
        draftRevisionId: draft?.id ?? null,
        frozenRevisionId: frozen?.id ?? null,
        returnedItems: Number(returned.c),
        homeRefFolderId: homeInboxId,
        homeInboxFolderId: homeInboxId,
        note: '不改创建人、不改冻结内容与当前审批节点；只加 Home 位置引用，不加对象授权',
      }), at);
    }

     
     
     
    db.prepare(`
      INSERT INTO ws_folder_ref (folder_id, object_type, object_id, ref_origin, created_by, created_at, updated_at)
      VALUES (?, 'material', ?, 'referenced', ?, ?, ?)
      ON CONFLICT (folder_id, object_type, object_id) DO NOTHING
    `).run(homeInboxId, materialId, actor.username, at, at);

    outcome = {
      materialId,
      creator: String(material.created_by),
      from, to: recipient.username, reason: text,
      already,
      scope: {
        draftRevisionId: draft?.id ?? null,
        frozenRevisionId: frozen?.id ?? null,
        returnedItems: Number(returned.c),
        homeRefFolderId: homeInboxId,
        homeInboxFolderId: homeInboxId,
      },
    };
  }).immediate();

  return outcome!;
}

 
export function migrateHandoverHomeRefs(db: Db): { moved: number; deduped: number; skipped: number } {
  ensureMaintainerSchema(db);
  const hasRef = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ws_folder_ref'",
  ).get();
  const result = { moved: 0, deduped: 0, skipped: 0 };
  if (!hasRef) return result;

  const events = db.prepare(`
    SELECT material_id, to_user, assigned_by, created_at, scope_json
      FROM md_material_maintainer_event ORDER BY id
  `).all() as Array<{
    material_id: number; to_user: string; assigned_by: string; created_at: string; scope_json: string;
  }>;

  /** 每个 (物料, 接收人, 交接人) 的交接时间集合：只有这些时间点生成的引用才算“交接引用”。 */
  const handoverTimes = new Map<string, Set<string>>();
  for (const event of events) {
    const key = `${event.material_id}|${event.to_user}|${event.assigned_by}`;
    if (!handoverTimes.has(key)) handoverTimes.set(key, new Set());
    handoverTimes.get(key)!.add(String(event.created_at));
  }

  db.transaction(() => {
    for (const event of events) {
      let scope: { homeRefFolderId?: number; homeInboxFolderId?: number };
      try { scope = JSON.parse(String(event.scope_json)); } catch { result.skipped += 1; continue; }
      const from = Number(scope.homeRefFolderId);
      const inbox = Number(scope.homeInboxFolderId);
      if (!Number.isInteger(from) || !Number.isInteger(inbox) || from <= 0 || inbox <= 0 || from === inbox) continue;

      const recipient = db.prepare('SELECT id FROM users WHERE username = ?')
        .get(String(event.to_user)) as { id: number } | undefined;
      const inboxOwner = db.prepare(
        "SELECT user_id FROM ws_system_folder WHERE folder_id = ? AND system_key = 'home_inbox'",
      ).get(inbox) as { user_id: number } | undefined;
      if (!recipient || !inboxOwner || Number(inboxOwner.user_id) !== Number(recipient.id)) {
        result.skipped += 1;
        continue;
      }
      const folderAlive = db.prepare('SELECT 1 FROM document_folders WHERE id = ?').get(inbox);
      if (!folderAlive) { result.skipped += 1; continue; }

      const oldRef = db.prepare(`
        SELECT id, created_at FROM ws_folder_ref
         WHERE folder_id = ? AND object_type = 'material' AND object_id = ?
           AND ref_origin = 'referenced' AND created_by = ? AND created_at <= ?
         ORDER BY created_at DESC, id DESC LIMIT 1
      `).get(from, Number(event.material_id), String(event.assigned_by), String(event.created_at)) as
        { id: number; created_at: string } | undefined;
      if (!oldRef) continue;
      // 只搬交接事件生成的那一条；用户自己在同一目录建的引用（时间不在集合里）不动
      const times = handoverTimes.get(`${event.material_id}|${event.to_user}|${event.assigned_by}`);
      if (!times || !times.has(String(oldRef.created_at))) { result.skipped += 1; continue; }

      const existing = db.prepare(`
        SELECT id FROM ws_folder_ref
         WHERE folder_id = ? AND object_type = 'material' AND object_id = ?
      `).get(inbox, Number(event.material_id)) as { id: number } | undefined;

      if (existing) {
        db.prepare('DELETE FROM ws_folder_ref WHERE id = ?').run(oldRef.id);
        result.deduped += 1;
      } else {
        db.prepare('UPDATE ws_folder_ref SET folder_id = ?, updated_at = ? WHERE id = ?')
          .run(inbox, new Date().toISOString(), oldRef.id);
        result.moved += 1;
      }
    }
  }).immediate();

  return result;
}

export function maintainerHistory(db: Db, materialId: number): Array<{
  from: string; to: string; assignedBy: string; reason: string; scope: unknown; createdAt: string;
}> {
  ensureMaintainerSchema(db);
  const rows = db.prepare(`
    SELECT from_user, to_user, assigned_by, reason, scope_json, created_at
      FROM md_material_maintainer_event WHERE material_id = ? ORDER BY id DESC
  `).all(materialId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    from: String(row.from_user), to: String(row.to_user), assignedBy: String(row.assigned_by),
    reason: String(row.reason), scope: JSON.parse(String(row.scope_json)), createdAt: String(row.created_at),
  }));
}
