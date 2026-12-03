import {checkPasswordStrength} from './core/password';
import { ensureBusinessAdminWorkspaceRead } from './pilot-business-material-read';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Sqlite from 'better-sqlite3';
import { createApp } from './app';
import { startBackupTimer } from './core/backup';
import { installMaterialIdentitySchema } from './features/material-identity';
import { ensureFirstCodeSchema } from './features/material-switch/schema';
import { ensureTrialR22BusinessRoles } from './trial-r22-roles';
import { computeRulesDigest, loadCategorySnapshot, loadRulePack, type CategorySnapshot, type LoadedRulePack } from '../shared/material-classify';

const TRIAL_ID = 'plm-community-r6-v1';
function loadTrialClassification(): { rulePack: LoadedRulePack; categorySnapshot: CategorySnapshot } {
  const rulePath = path.resolve(process.cwd(), 'shared/material-classify/rules/material-classify-v1.json');
  const fixturePath = path.resolve(process.cwd(), 'shared/material-classify/fixtures/categories.sample.json');
  const rulePack = loadRulePack(JSON.parse(fs.readFileSync(rulePath, 'utf8')) as unknown);
  const loaded = loadCategorySnapshot(JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as unknown);
  /**
   * 夹具文件里的 digest 是**占位值**，不能当事实沿用（否则新模型版本会记下一个假摘要）。
   * 与 `material-preview` 的 fixture provider 用同一算法重算，保证"预览"与"提交"同源同摘要。
   */
  const digest = computeRulesDigest({
    kind: 'fixture',
    snapshotId: loaded.snapshotId,
    version: loaded.version,
    nodes: loaded.nodes,
  });
  return { rulePack, categorySnapshot: { ...loaded, digest } };
}


function ensureTrialReleaseRoles(
  db: ReturnType<typeof createApp>['locals']['db'],
  mode: 'seed' | 'reuse',
): { applied: boolean; missing: string[] } {
  const wanted: Array<[string, string[]]> = [
    ['trial-engineer', ['material.publish', 'bom.export']],
    ['trial-admin', ['material.publish', 'material.approve']],
  ];
  const missing: Array<{ label: string; roleId: number; permissionId: number }> = [];
  for (const [roleCode, codes] of wanted) {
    const role = db.prepare('SELECT id FROM roles WHERE code = ?').get(roleCode) as { id: number } | undefined;
    if (!role) continue;
    for (const code of codes) {
      const permission = db.prepare('SELECT id FROM permissions WHERE code = ?').get(code) as { id: number } | undefined;
      if (!permission) continue;
      const has = db.prepare('SELECT 1 FROM role_permissions WHERE roleId = ? AND permissionId = ?').get(role.id, permission.id);
      if (!has) missing.push({ label: `${roleCode}/${code}`, roleId: Number(role.id), permissionId: Number(permission.id) });
    }
  }
  if (mode === 'reuse') return { applied: false, missing: missing.map((item) => item.label) };
  for (const item of missing) {
    db.prepare('INSERT INTO role_permissions (roleId, permissionId) VALUES (?, ?) ON CONFLICT DO NOTHING')
      .run(item.roleId, item.permissionId);
  }
  return { applied: true, missing: [] };
}


function enableNpiDraftAuthoring(db: ReturnType<typeof createApp>['locals']['db'], now: string) {
  const key = 'trial_npi_draft_authoring_v1';
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM md_migration_meta WHERE meta_key = ?').get(key)) return;
    const role = db.prepare("SELECT id FROM roles WHERE code = 'trial-npi'").get() as { id: number } | undefined;
    if (!role) return;
    db.prepare(`INSERT INTO role_permissions(roleId, permissionId)
      SELECT ?, id FROM permissions WHERE code IN ('material.create','material.edit','document.upload')
      ON CONFLICT DO NOTHING`).run(role.id);
    db.prepare('INSERT INTO md_migration_meta(meta_key,meta_value,updated_at) VALUES (?,?,?)').run(key, '1', now);
  })();
}


function seedPilotRoles(db: ReturnType<typeof createApp>['locals']['db'], rulePack: LoadedRulePack, now: string) {
  // 1) v17 结构：显式调用安装器（启动路径不会自动装）
  // Schema installer owns its SQLite migration transaction; see the startup call.

   
  const pools = new Map<string, number>();
  for (const type of rulePack.engineeringTypes) {
    if (!pools.has(type.code)) pools.set(type.code, type.digits);
  }
  for (const [poolKey, digits] of pools) {
    db.prepare(`
      INSERT INTO md_plm_code_pool (pool_key, digits, next_value, updated_at)
      VALUES ($1, $2, 1, $3)
      ON CONFLICT(pool_key) DO NOTHING
    `).run(poolKey, digits, now);
  }

  // 3) 试用标记 + 历史回填标记（只对这个合成库成立，不冒充生产事实）
  const meta = (key: string, value: string) => db.prepare(`
    INSERT INTO md_migration_meta (meta_key, meta_value, updated_at) VALUES ($1, $2, $3)
    ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value, updated_at = excluded.updated_at
  `).run(key, value, now);
  meta('legacy_occupancy_backfill', 'done');
  meta('trial_marker', TRIAL_ID);
  meta('trial_note', '全新合成库；示例分类注入；不代表生产数据或正式分类批准');
  /**
   * 数据集作用域：只在**首次创建这个库**时写入随机值；`--reuse` 复用同一目录时保持不变。
   * 作用：前端把它当作"待恢复请求"的存放分区键——重建演示库即换值，
   * 旧库里的未决记录不可能被当成新库的新批次重放。
   */
  const scopeRow = db
    .prepare("SELECT meta_value FROM md_migration_meta WHERE meta_key = 'trial_scope'")
    .get() as { meta_value: string } | undefined;
  if (!scopeRow?.meta_value) meta('trial_scope', randomUUID());

  // 4) 角色与账号（直接入库，免去首登改密流程；只存在于本库）
  const role = (code: string, name: string) => {
    const existing = db.prepare('SELECT id FROM roles WHERE code = $1').get(code) as { id: number } | undefined;
    if (existing) return Number(existing.id);
    return Number(db.prepare('INSERT INTO roles (code, name, description, builtin, createdAt) VALUES ($1,$2,$3,0,$4)')
      .run(code, name, '隔离试用角色', now).lastInsertRowid);
  };
  const grant = (roleId: number, codes: string[]) => {
    for (const code of codes) {
      const permission = db.prepare('SELECT id FROM permissions WHERE code = $1').get(code) as { id: number } | undefined;
      if (!permission) continue;
      db.prepare('INSERT INTO role_permissions (roleId, permissionId) VALUES ($1,$2) ON CONFLICT DO NOTHING')
        .run(roleId, permission.id);
    }
  };
  const engineerRole = role('trial-engineer', '试用工程师');
  grant(engineerRole, [
    'material.view', 'material.create', 'material.edit', 'material.revise',
    'document.view', 'document.upload', 'bom.view', 'bom.export', 'workflow.start',
  ]);
  const npiRole = role('trial-npi', '试用 NPI 审核/成熟度');
  grant(npiRole, [
    'material.view', 'material.approve', 'material.revision.draft', 'document.view', 'bom.view', 'bom.export',
    'workflow.start',
  ]);
  const viewerRole = role('trial-viewer', '试用只读');
  grant(viewerRole, ['material.view', 'document.view', 'bom.view', 'bom.export']);
  const adminRole = role('trial-admin', '试用管理员');
  const erpRole = role('trial-erp', '试用物料管理员');
  grant(erpRole, [
    'erp.view', 'erp.confirm', 'material.export', 'material.view',
    'document.view', 'bom.view', 'material.create', 'material.release.request',
    'material.revision.draft', 'material.release.review', 'workflow.start',
  ]);
  const purchaseRole = role('trial-purchase', '试用采购');
  grant(purchaseRole, ['material.view', 'document.view', 'bom.view', 'bom.export', 'workflow.start']);
  const sqeRole = role('trial-sqe', '试用 SQE');
  grant(sqeRole, ['material.view', 'maturity.sqe', 'document.view', 'bom.view', 'bom.export', 'workflow.start']);


}

// All paths below are scoped to the pilot. The existing production database is never opened.
const dataDir = process.env.PLM_PILOT_DATA?.trim();
if (!dataDir || !path.isAbsolute(dataDir)) throw Error('PLM_PILOT_DATA must name a dedicated absolute local directory');
const base = path.resolve(dataDir);
const appRoot=process.cwd();
if(base===path.parse(base).root || base===appRoot || base.startsWith(appRoot+path.sep)) throw Error('Place pilot data outside program directory');
const dbPath = path.join(base,'plm.db');
const fresh = !fs.existsSync(dbPath);
if(fresh && fs.existsSync(base) && fs.readdirSync(base).length) throw Error('First start requires a new or empty data directory');
if(!fresh) {
  const check = new Sqlite(dbPath,{readonly:true,fileMustExist:true});
  try {
    if(check.prepare("SELECT meta_value FROM md_migration_meta WHERE meta_key='trial_marker'").pluck().get()!==TRIAL_ID) throw Error('Use a community-edition database or start with an empty directory');
  } finally { check.close(); }
}
if (fresh) {
  const password=process.env.PLM_INITIAL_ADMIN_PASSWORD;
  if (!password || password.length<12 || checkPasswordStrength(password)) throw Error('Set an initial administrator password of 12–72 characters including a letter and digit.');
}
fs.mkdirSync(base,{recursive:true,mode:0o700});
for(const k of ['PLM_OUTBOX_TOKEN','DATABASE_URL','MD_OUTBOX_DIR']) delete process.env[k];
const port=Number(process.env.PLM_PILOT_PORT || 8492);
if(!Number.isInteger(port)||port<1024||port>65535) throw Error('Invalid loopback port');
Object.assign(process.env,{HOST:'127.0.0.1',PORT:String(port),PLM_DATA_DIR:base,DATABASE_PATH:dbPath,UPLOAD_DIR:path.join(base,'uploads'),BACKUP_DIR:path.join(base,'backups'),PUBLIC_DIR:path.join(appRoot,'dist'),SEED_DEMO:'false',PLM_TRIAL_MODE:'1',PLM_OUTBOUND_ENABLED:'false',WORKBUDDY_OUTBOX_ENABLED:'false',PLM_PDF_PAGES_CACHE_DIR:path.join(base,'cache','pdf-pages'),PLM_OFFICE_CACHE_DIR:path.join(base,'cache','office')});
const {rulePack,categorySnapshot}=loadTrialClassification();
const app=createApp({databasePath:dbPath,seedDemo:false,logLevel:'warn',host:'127.0.0.1',materialWriteEnabled:true,materialIsolationMode:true,retireLegacyMaterialBomCreation:true,materialPreviewEnabled:true,materialPreviewClassification:'fixture',materialIdentity:{classification:{rulePack,categorySnapshot,approved:true,source:'fixture:company-pilot-r22'}}});
delete process.env.PLM_INITIAL_ADMIN_PASSWORD;
const db=app.locals.db;
const now=new Date().toISOString();
if(fresh) {
 installMaterialIdentitySchema(db,{now});
 db.transaction(()=>{
   seedPilotRoles(db,rulePack,now);
   enableNpiDraftAuthoring(db,now);
   ensureTrialR22BusinessRoles(db,now);
   ensureFirstCodeSchema(db);
   ensureTrialReleaseRoles(db,'seed');
 })();
}
ensureBusinessAdminWorkspaceRead(db,now);
app.locals.backendPatch='PLM2-PURCHASE-IMPACT-R6';
const server=app.listen(port,'127.0.0.1',()=>console.log('R22 colleague pilot ready on http://127.0.0.1:'+port));
const timer=startBackupTimer(db,{backupDir:process.env.BACKUP_DIR!,uploadDir:process.env.UPLOAD_DIR!,intervalHours:6,fullEveryHours:24});
function close(){timer.stop(); server.close(()=>{db.close();process.exit(0);});}
process.once('SIGINT',close);process.once('SIGTERM',close);

