import type { Db } from './core/database';
import { materialWorkspaceRead } from '../shared/material-workspace-read';

const migrationKey = 'pilot_p4_business_admin_workspace_read_v1';

/** 只为默认业务管理员首次补一项权限。后续运维撤权，重启不会再次授予。 */
export function ensureBusinessAdminWorkspaceRead(db: Db, now: string) {
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM md_migration_meta WHERE meta_key=?').get(migrationKey)) return;
    const role = db.prepare('SELECT id FROM roles WHERE code=?').get('trial-admin') as { id: number } | undefined;
    if (!role) return;
    const permission = db.prepare('INSERT INTO permissions(code,name,module,action,description) VALUES (?,?,?,?,?) ON CONFLICT(code) DO NOTHING')
      .run(materialWorkspaceRead, '浏览统一物料库', 'material', 'view', '查看物料、具体版本、BOM、ERP 编码及按岗位允许的资料');
    const perm = db.prepare('SELECT id FROM permissions WHERE code=?').get(materialWorkspaceRead) as { id:number };
    const grant = db.prepare('INSERT INTO role_permissions(roleId,permissionId) VALUES (?,?) ON CONFLICT DO NOTHING').run(role.id, perm.id);
    // 预先存在的权限或人工授权由回退程序保留。
    const receipt = { roleId:role.id, permissionId:perm.id, addedPermission:permission.changes === 1, addedGrant:grant.changes === 1 };
    db.prepare('INSERT INTO md_migration_meta(meta_key,meta_value,updated_at) VALUES (?,?,?)').run(migrationKey,JSON.stringify(receipt),now);
  }).immediate();
}
