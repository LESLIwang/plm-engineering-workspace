import type { Db } from '../../core/database';
import { now } from '../../core/http';

 

export type LifecyclePermRow = {
  id: number;
  subject_user_id: number;
  project_id: number | null;
  folder_id?: number;
  object_type?: string;
  object_id?: number;
  perms: string[];
  granted_by: string;
  granted_at: string;
};

export type ProjectImpact = {
  projectId: number | null;
  affected: LifecyclePermRow[];
  /** 该项目持 folder.grant 的授权行数 */
  grantHolders: number;
  /** 其中已持 object.lifecycle 的行数——>0 表示该项目可自行补授 */
  holdersWithLifecycle: number;
  canSelfGrant: boolean;
};

export type LifecycleImpact = {
  folderGrants: { total: number; affected: LifecyclePermRow[] };
  objectGrants: { total: number; affected: LifecyclePermRow[] };
  projects: ProjectImpact[];
  /** 受影响账号去重后的数量（同一人多个目录只算一次） */
  affectedUsers: number;
};

function permsOf(text: string | null): string[] {
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

const CONTENT = 'content.edit';
const LIFECYCLE = 'object.lifecycle';

function needsLifecycle(perms: string[]): boolean {
  return perms.includes(CONTENT) && !perms.includes(LIFECYCLE);
}

export function buildLifecycleImpact(db: Db): LifecycleImpact {
  const folderRows = db
    .prepare(
      `SELECT id, subject_user_id, project_id, folder_id, perms, granted_by, granted_at
         FROM ws_folder_grant
        WHERE revoked_at IS NULL
        ORDER BY project_id, folder_id, subject_user_id`,
    )
    .all() as Array<{
    id: number;
    subject_user_id: number;
    project_id: number | null;
    folder_id: number;
    perms: string;
    granted_by: string;
    granted_at: string;
  }>;

  const objectRows = db
    .prepare(
      `SELECT id, subject_user_id, object_type, object_id, perms, granted_by, granted_at
         FROM ws_object_grant
        WHERE revoked_at IS NULL
        ORDER BY object_type, object_id, subject_user_id`,
    )
    .all() as Array<{
    id: number;
    subject_user_id: number;
    object_type: string;
    object_id: number;
    perms: string;
    granted_by: string;
    granted_at: string;
  }>;

  const folder: LifecyclePermRow[] = folderRows.map((row) => ({ ...row, perms: permsOf(row.perms) }));
  const objects: LifecyclePermRow[] = objectRows.map((row) => ({
    ...row,
    project_id: null,
    perms: permsOf(row.perms),
  }));

  const affectedFolder = folder.filter((row) => needsLifecycle(row.perms));

  const byProject = new Map<number | null, LifecyclePermRow[]>();
  for (const row of folder) {
    const list = byProject.get(row.project_id) ?? [];
    list.push(row);
    byProject.set(row.project_id, list);
  }

  const projects: ProjectImpact[] = [];
  for (const [projectId, rows] of byProject) {
    const affected = rows.filter((row) => needsLifecycle(row.perms));
    if (!affected.length) continue;
    const holders = rows.filter((row) => row.perms.includes('folder.grant'));
    const withLifecycle = holders.filter((row) => row.perms.includes(LIFECYCLE));
    projects.push({
      projectId,
      affected,
      grantHolders: holders.length,
      holdersWithLifecycle: withLifecycle.length,
      canSelfGrant: withLifecycle.length > 0,
    });
  }

  const users = new Set<number>();
  for (const row of affectedFolder) users.add(Number(row.subject_user_id));
  for (const row of objects.filter((item) => needsLifecycle(item.perms))) users.add(Number(row.subject_user_id));

  return {
    folderGrants: { total: folder.length, affected: affectedFolder },
    objectGrants: { total: objects.length, affected: objects.filter((row) => needsLifecycle(row.perms)) },
    projects,
    affectedUsers: users.size,
  };
}

export type MigrationResult = { folderUpdated: number; objectUpdated: number; epoch: number };

/**
 * 给某个项目里"有 content.edit、无 object.lifecycle"的有效授权补上生命周期位。
 *
 * **调用前必须已获得用户确认**；本函数不做任何自动触发，也不在启动/登录路径上被调用。
 */
export function applyLifecycleMigration(
  db: Db,
  projectId: number,
  options: { includeObjectGrants?: boolean } = {},
): MigrationResult {
  const impact = buildLifecycleImpact(db);
  const folderTargets = impact.folderGrants.affected.filter((row) => Number(row.project_id) === projectId);
  const objectTargets = options.includeObjectGrants ? impact.objectGrants.affected : [];

  let folderUpdated = 0;
  let objectUpdated = 0;
  let epoch = 0;

  db.transaction(() => {
    for (const row of folderTargets) {
      const perms = [...new Set([...row.perms, LIFECYCLE])].sort();
      db.prepare('UPDATE ws_folder_grant SET perms = $1 WHERE id = $2').run(JSON.stringify(perms), row.id);
      folderUpdated += 1;
    }
    for (const row of objectTargets) {
      const perms = [...new Set([...row.perms, LIFECYCLE])].sort();
      db.prepare('UPDATE ws_object_grant SET perms = $1 WHERE id = $2').run(JSON.stringify(perms), row.id);
      objectUpdated += 1;
    }
    if (folderUpdated + objectUpdated > 0) {
      const at = now();
      db.prepare('UPDATE ws_acl_epoch SET version = version + 1, updated_at = $1 WHERE id = 1').run(at);
      db.prepare('UPDATE ws_project SET acl_version = acl_version + 1 WHERE id = $1').run(projectId);
      const row = db.prepare('SELECT version FROM ws_acl_epoch WHERE id = 1').get() as { version: number } | undefined;
      epoch = Number(row?.version ?? 0);
    }
  })();

  return { folderUpdated, objectUpdated, epoch };
}
