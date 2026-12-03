import type { Db } from './core/database';

 
export const TRIAL_R22_ROLE_PERMISSIONS: Readonly<Record<string, readonly string[]>> = {
  'trial-engineer': ['workflow.start'],
  'trial-npi': ['material.revision.draft', 'workflow.start', 'library.organize'],
  'trial-erp': [
    'material.create',
    'material.release.request',
    'material.revision.draft',
    'material.release.review',
    'workflow.start',
  ],
  'trial-purchase': ['workflow.start'],
  'trial-sqe': ['workflow.start'],
};

const MIGRATION_KEY = 'trial_r22_business_roles_v2';

export function ensureTrialR22BusinessRoles(
  db: Db,
  now: string,
): { applied: boolean; changed: number; missingPermissions: string[] } {
  let changed = 0;
  let applied = false;
  const missing = new Set<string>();
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM md_migration_meta WHERE meta_key = ?').get(MIGRATION_KEY)) return;
    for (const [roleCode, permissionCodes] of Object.entries(TRIAL_R22_ROLE_PERMISSIONS)) {
      const role = db.prepare('SELECT id FROM roles WHERE code = ?').get(roleCode) as { id: number } | undefined;
      if (!role) continue;
      for (const permissionCode of permissionCodes) {
        const result = db.prepare(`
          INSERT INTO role_permissions(roleId, permissionId)
          SELECT ?, id FROM permissions WHERE code = ?
          ON CONFLICT DO NOTHING
        `).run(role.id, permissionCode);
        changed += Number(result.changes);
        if (Number(result.changes) === 0
          && !db.prepare('SELECT 1 FROM permissions WHERE code = ?').get(permissionCode)) {
          missing.add(permissionCode);
        }
      }
    }
    db.prepare('INSERT INTO md_migration_meta(meta_key,meta_value,updated_at) VALUES (?,?,?)')
      .run(MIGRATION_KEY, '1', now);
    applied = true;
  })();
  return { applied, changed, missingPermissions: [...missing] };
}
