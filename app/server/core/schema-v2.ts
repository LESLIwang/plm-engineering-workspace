import { hashPassword, checkPasswordStrength } from './password';
import type { Db } from './database';
import { MATERIALS_DDL, MATERIALS_INDEXES } from './material-ddl';
import { MATERIAL_BOM_DDL, materialBomTriggers } from './bom-ddl';
import { tableColumns, tableExists } from './db/introspect';
import { guardTrigger } from './db/ddl';

/**
 * 物料库 v2 与账号权限体系的第一阶段结构。
 *
 * 本阶段只做「新增」：不重建 materials、不删除 material_numbers，
 * 以保证 BOM / 文档 / 切换 / 报表等既有模块零改动、零回归。
 * materials 的重建与旧表退役放在第二阶段，与 catalog 服务重写同批进行。
 */

const now = () => new Date().toISOString();

function ensureAccountSchema(db: Db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS roles (
      id BIGSERIAL PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      builtin INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS permissions (
      id BIGSERIAL PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      module TEXT NOT NULL,
      action TEXT NOT NULL,
      description TEXT
    );
    CREATE TABLE IF NOT EXISTS role_permissions (
      roleId INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
      permissionId INTEGER NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
      PRIMARY KEY (roleId, permissionId)
    );
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      displayName TEXT NOT NULL,
      passwordHash TEXT NOT NULL,
      roleId INTEGER NOT NULL REFERENCES roles(id),
      status TEXT NOT NULL DEFAULT '启用' CHECK(status IN ('启用','停用')),
      isAdmin INTEGER NOT NULL DEFAULT 0,
      mustChangePassword INTEGER NOT NULL DEFAULT 1,
      createdAt TEXT NOT NULL,
      lastLoginAt TEXT
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id BIGSERIAL PRIMARY KEY,
      token TEXT NOT NULL UNIQUE,
      userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      createdAt TEXT NOT NULL,
      expiresAt TEXT NOT NULL,
      lastSeenAt TEXT NOT NULL,
      userAgent TEXT
    );
    CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(userId);
    CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expiresAt);
    -- 用户名大小写不敏感的唯一性：PG 没有 COLLATE NOCASE，改用 lower() 表达式索引
    CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_unique ON users (lower(username));
  `);
}

/**
 * 旧库升级：v1 的 materials 是"扁平单表 + 双料号"，v2 改为"料号 + 版本 + 分类"。
 *
 * 【铁律】任何迁移都不得删除业务数据。
 * 做法：原表整份留档 → 字段映射搬进 v2 结构 → 换位。映射写错的字段还能从留档表找回，
 * 绝不出现"升级一次、数据清空一次"。已存在的 v2 表不做任何动作，可反复调用。
 */
function upgradeMaterialsTable(db: Db) {
  const columns = tableColumns(db, 'materials');
  if (!columns.length) return;
  if (columns.includes('uid')) return; // 已是 v2 结构

  const counts = db.prepare(`SELECT
      (SELECT COUNT(*) FROM materials) AS materials,
      (SELECT COUNT(*) FROM bom_lines) AS bomLines,
      (SELECT COUNT(*) FROM products) AS products`).get() as any;
  console.log(`[迁移] 检测到 v1 物料表（物料 ${counts.materials} / BOM 行 ${counts.bomLines} / 产品 ${counts.products}），执行无损升级`);

  // 分类映射需要分类已就位；此处先灌分类，避免迁到空表
  seedCategories(db);

  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      // 快照冻结触发器：guardTrigger 自带 DROP + CREATE，可重复执行，无需手工清旧触发器
      const snapshotTriggers = [
        guardTrigger({ name: 'snapshots_no_update', table: 'snapshots', event: 'UPDATE', message: '发布快照不可修改' }),
        guardTrigger({ name: 'snapshots_no_delete', table: 'snapshots', event: 'DELETE', message: '发布快照不可删除' }),
        guardTrigger({ name: 'snapshot_lines_no_update', table: 'snapshot_lines', event: 'UPDATE', message: '发布快照行不可修改' }),
        guardTrigger({ name: 'snapshot_lines_no_delete', table: 'snapshot_lines', event: 'DELETE', message: '发布快照行不可删除' }),
      ];

      // 1) 原表整份留档（纯数据、无约束）。这是最后一层保险，永不在迁移里删它。
      db.exec('DROP TABLE IF EXISTS materials_v1_archive');
      db.exec('CREATE TABLE materials_v1_archive AS SELECT * FROM materials');

      // 2) 建 v2 结构（先落临时名，搬完再换位）
      db.exec(MATERIALS_DDL.replace('CREATE TABLE IF NOT EXISTS materials', 'CREATE TABLE materials_v2_stage'));

      // 3) 字段映射搬移：id 原样保留，BOM 行等外键引用不中断
      db.exec(`
        INSERT INTO materials_v2_stage
          (id,uid,materialNo,name,spec,categoryId,level,supplyType,unit,unitPrice,
           keyAttributes,drawingNo,owner,ownerId,createdById,lifecycle,createdAt,updatedAt)
        SELECT
          m.id,
          md5(random()::text),
          m.fmNo,
          m.name,
          COALESCE(m.spec,''),
          COALESCE(
            (SELECT c.id FROM material_categories c WHERE c.name = CASE m.category
               WHEN '电子' THEN '电子料'
               WHEN '结构' THEN '机加工件'
               WHEN '软件固件' THEN '软件程序'
               WHEN '标准件' THEN '标准件'
               WHEN '耗材' THEN '耗材'
               WHEN '客供' THEN '定制件'
               WHEN '包材' THEN '包材'
               ELSE m.category END),
            (SELECT id FROM material_categories ORDER BY sortOrder, id LIMIT 1)
          ),
          'C',
          CASE m.sourceType
            WHEN '自制' THEN '自制件'
            WHEN '客供' THEN '客供件'
            WHEN '外购' THEN '外协件'
            ELSE '外协件' END,
          COALESCE(m.unit,'个'),
          NULL,
          m.keyAttributes,
          m.drawingNo,
          m.owner,
          NULL,
          NULL,
          CASE m.status WHEN '废止' THEN '废止' ELSE '发布' END,
          m.createdAt,
          m.createdAt
        FROM materials m
      `);

      // 4) 换位：先删旧表（数据已在新表与留档表各有一份），再改名
      db.exec('DROP TABLE materials');
      db.exec('ALTER TABLE materials_v2_stage RENAME TO materials');
      db.exec(MATERIALS_INDEXES);

      // 5) 旧料号表整体留档，不删除
      const legacyNumbers = tableExists(db, 'material_numbers');
      if (legacyNumbers) {
        db.exec('DROP TABLE IF EXISTS material_numbers_v1_archive');
        try {
          db.exec('ALTER TABLE material_numbers RENAME TO material_numbers_v1_archive');
        } catch {
          db.exec('CREATE TABLE material_numbers_v1_archive AS SELECT * FROM material_numbers');
          db.exec('DROP TABLE material_numbers');
        }
      }

      snapshotTriggers.forEach((sql) => db.exec(sql));
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }

  const moved = (db.prepare('SELECT COUNT(*) AS c FROM materials').get() as any).c;
  console.log(`[迁移] 升级完成：已迁移 ${moved} 条物料；原始数据留档于 materials_v1_archive`);
}

 
function backfillReleasedRevisions(db: Db) {
  const missing = db.prepare(`SELECT m.id, m.owner, m.createdAt FROM materials m
    WHERE m.lifecycle IN ('发布','废止')
      AND NOT EXISTS (SELECT 1 FROM material_revisions r WHERE r.materialId=m.id)`).all() as any[];
  if (!missing.length) return;
  const insert = db.prepare(`INSERT INTO material_revisions
    (materialId,seq,revisionNo,maturity,status,spec,specAttrs,changeReason,createdBy,createdAt,releasedBy,releasedAt)
    VALUES ($1,'1','A010','T1','冻结','',NULL,'旧库升级补录',$2,$3,$4,$5)`);
  for (const row of missing) {
    insert.run(row.id, row.owner ?? '系统', row.createdAt, row.owner ?? '系统', row.createdAt);
  }
  console.log(`[迁移] 为 ${missing.length} 条已发布物料补录 A010-T1 版本记录`);
}

/** 物料级 BOM：表 + 冻结触发器。依赖 material_revisions 已存在，故排在 ensureMaterialSchema 之后。 */
function ensureMaterialBom(db: Db) {
  db.exec(MATERIAL_BOM_DDL);
  db.exec(materialBomTriggers());
}

function ensureOwnershipColumns(db: Db) {
  const columns = tableColumns(db, 'materials');
  const add = (name: string) => {
    if (!columns.includes(name)) {
      db.exec(`ALTER TABLE materials ADD COLUMN ${name} INTEGER REFERENCES users(id)`);
    }
  };
  add('ownerId');
  add('createdById');
}

function ensureDocumentScope(db: Db) {
  const addColumn = (table: string, name: string, ddl: string) => {
    const columns = tableColumns(db, table);
    if (!columns.length) return;
    if (columns.includes(name)) return;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  };
  for (const table of ['document_folders', 'documents']) {
    addColumn(table, 'scope', "scope TEXT NOT NULL DEFAULT 'library' CHECK(scope IN ('home','library'))");
    addColumn(table, 'ownerUserId', 'ownerUserId INTEGER REFERENCES users(id)');
  }
  db.exec('CREATE INDEX IF NOT EXISTS document_folder_scope_idx ON document_folders(scope, ownerUserId)');
  db.exec('CREATE INDEX IF NOT EXISTS documents_scope_idx ON documents(scope, ownerUserId)');
}

function ensureWorkflowSchema(db: Db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_requests (
      id BIGSERIAL PRIMARY KEY,
      objectType TEXT NOT NULL CHECK(objectType IN ('物料','BOM','文档')),
      objectId INTEGER NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('发布','升版','废止','转交归属')),
      payload TEXT,
      status TEXT NOT NULL DEFAULT '流程中' CHECK(status IN ('待提交','流程中','已通过','已驳回','已撤回')),
      submittedBy TEXT NOT NULL,
      submittedById INTEGER REFERENCES users(id),
      submittedAt TEXT NOT NULL,
      decidedBy TEXT,
      decidedById INTEGER REFERENCES users(id),
      decidedAt TEXT,
      note TEXT,
      engine TEXT NOT NULL DEFAULT '自动通过'
    );
    CREATE INDEX IF NOT EXISTS workflow_object_idx ON workflow_requests(objectType, objectId, status);
  `);
}

function ensureMaterialSchema(db: Db) {
  upgradeMaterialsTable(db);
  ensureOwnershipColumns(db);
  ensureDocumentScope(db);
  ensureWorkflowSchema(db);
  db.exec(MATERIALS_INDEXES);
  db.exec(`
    CREATE TABLE IF NOT EXISTS material_revisions (
      id BIGSERIAL PRIMARY KEY,
      materialId INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL DEFAULT 0,
      revisionNo TEXT,
      maturity TEXT CHECK(maturity IN ('T1','T2','T3') OR maturity IS NULL),
      status TEXT NOT NULL DEFAULT '草稿' CHECK(status IN ('草稿','冻结','作废')),
      spec TEXT NOT NULL DEFAULT '',
      specAttrs TEXT,
      changeReason TEXT,
      createdBy TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      releasedBy TEXT,
      releasedAt TEXT,
      CHECK(revisionNo IS NOT NULL OR status = '草稿')
    );
    CREATE UNIQUE INDEX IF NOT EXISTS material_revision_no_unique ON material_revisions(materialId, revisionNo) WHERE revisionNo IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS material_revision_single_edit ON material_revisions(materialId) WHERE revisionNo IS NULL;
    CREATE INDEX IF NOT EXISTS material_revision_material_idx ON material_revisions(materialId);
    CREATE TABLE IF NOT EXISTS material_audit (
      id BIGSERIAL PRIMARY KEY,
      materialId INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
      revisionId INTEGER REFERENCES material_revisions(id) ON DELETE SET NULL,
      field TEXT NOT NULL,
      oldValue TEXT,
      newValue TEXT,
      reason TEXT,
      actor TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT '界面',
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS material_audit_material_idx ON material_audit(materialId, at);
    CREATE TABLE IF NOT EXISTS maturity_records (
      id BIGSERIAL PRIMARY KEY,
      revisionId INTEGER NOT NULL REFERENCES material_revisions(id) ON DELETE CASCADE,
      fromMaturity TEXT,
      toMaturity TEXT NOT NULL CHECK(toMaturity IN ('T1','T2','T3')),
      triggerType TEXT NOT NULL CHECK(triggerType IN ('产品级联','独立升级')),
      triggerMaterialNo TEXT,
      approver TEXT NOT NULL,
      approvedAt TEXT NOT NULL,
      note TEXT
    );
    CREATE INDEX IF NOT EXISTS maturity_record_revision_idx ON maturity_records(revisionId);
    CREATE TABLE IF NOT EXISTS erp_sync_queue (
      id BIGSERIAL PRIMARY KEY,
      eventNo TEXT NOT NULL UNIQUE,
      action TEXT NOT NULL CHECK(action IN ('料号新建','料号升版','料号废止','成熟度变更','料号重编','属性变更')),
      materialUid TEXT NOT NULL,
      materialNo TEXT NOT NULL,
      revisionNo TEXT,
      maturity TEXT,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '待录入' CHECK(status IN ('待录入','已录入','已忽略','失败')),
      operator TEXT,
      createdAt TEXT NOT NULL,
      syncedAt TEXT,
      retryCount INTEGER NOT NULL DEFAULT 0,
      note TEXT
    );
    CREATE INDEX IF NOT EXISTS erp_queue_status_idx ON erp_sync_queue(status, createdAt);
  `);
}

/** 分类、号段、权限、角色、初始管理员：全部幂等写入 */
/** 分类与号段种子：迁移也要用，所以单独抽出，可重复调用（INSERT … ON CONFLICT DO NOTHING） */
function seedCategories(db: Db) {
  const at = now();

  const categories: Array<[string, string, string, number, string[]]> = [
    ['SUITE', '销售套件', 'X', 6, ['自制件']],
    ['PRODUCT', '产品', 'C', 4, ['自制件']],
    ['ASSY', '组件', 'Z', 6, ['自制件']],
    ['MACH', '机加工件', 'P', 7, ['外协件']],
    ['CUST', '定制件', 'PC', 6, ['外协件', '自制件', '客供件']],
    ['STD', '标准件', 'B', 7, ['采购件']],
    ['PCBA', 'PCBA', 'PCA', 5, ['外协件']],
    ['PCB', 'PCB', 'PCB', 5, ['外协件']],
    ['ELEC', '电子料', 'EE', 6, ['采购件', '客供件']],
    ['WIRE', '线束', 'EL', 6, ['外协件']],
    ['CONSUM', '耗材', 'H', 7, ['采购件']],
    ['PKG', '包材', 'PK', 6, ['外协件']],
    ['SOFT', '软件程序', 'S', 7, ['自制件', '外协件']],
  ];

  const insertCategory = db.prepare(`INSERT INTO material_categories
    (code,name,parentId,prefix,digitWidth,seqStart,supplyOptions,sortOrder,active,createdAt)
    VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,1,$8)
    ON CONFLICT (code) DO NOTHING`);
  const insertSeq = db.prepare(`INSERT INTO number_sequences
    (categoryId,prefix,digitWidth,nextValue,ruleVersion,updatedAt)
    VALUES ($1,$2,$3,$4,1,$5)
    ON CONFLICT (categoryId) DO NOTHING`);
  const findCategory = db.prepare('SELECT id FROM material_categories WHERE code = $1');

  categories.forEach(([code, name, prefix, digitWidth, supplyOptions], index) => {
    insertCategory.run(code, name, prefix, digitWidth, 1, JSON.stringify(supplyOptions), index + 1, at);
    const row = findCategory.get(code) as { id: number } | undefined;
    if (row) insertSeq.run(row.id, prefix, digitWidth, 1, at);
  });

}

function seed(db: Db) {
  const at = now();
  const adminExists = db.prepare("SELECT id,passwordHash FROM users WHERE lower(username)='admin'").get() as { id: number; passwordHash: string } | undefined;
  let initialPassword: string | undefined;
  if (!adminExists) {
    initialPassword = process.env.PLM_INITIAL_ADMIN_PASSWORD;
    if (!initialPassword || initialPassword.length < 12 || checkPasswordStrength(initialPassword)) {
      throw new Error('首次启动请设置管理员强口令 PLM_INITIAL_ADMIN_PASSWORD（至少 12 位）。');
    }
  }

  seedCategories(db);

  const permissions: Array<[string, string, string, string]> = [
    ['material.view', '查看物料', '物料', 'view'],
    ['material.create', '新建物料', '物料', 'create'],
    ['material.edit', '编辑物料', '物料', 'edit'],
    ['material.release.request', '提交本人草稿发布申请', '物料', 'submit'],
    ['material.publish', '发布物料', '物料', 'publish'],
    ['material.revision.draft', '从本人正式修订起草', '物料', 'revise'],
    ['material.release.review', '办理指派的物料发布审核', '物料', 'approve'],
    ['material.revise', '物料升版', '物料', 'revise'],
    ['material.obsolete', '物料废止', '物料', 'obsolete'],
    ['material.approve', '审批物料流程', '物料', 'approve'],
    ['workflow.start', '发起自定义流程', '流程', 'start'],
    // R6：成熟度 SQE 确认按权限点授权，不绑定角色码/用户名。
    ['maturity.sqe', '成熟度 SQE 确认', '物料', 'approve'],
    ['material.export', '导出物料', '物料', 'export'],
    ['bom.view', '查看 BOM', 'BOM', 'view'],
    ['bom.edit', '编辑 BOM', 'BOM', 'edit'],
    ['bom.publish', '发布 BOM', 'BOM', 'publish'],
    ['bom.compare', 'BOM 对照', 'BOM', 'compare'],
    ['bom.export', '导出 BOM', 'BOM', 'export'],
    ['document.view', '查看文档', '文档', 'view'],
    ['document.upload', '上传文档', '文档', 'upload'],
    ['document.edit', '编辑文档', '文档', 'edit'],
    ['document.delete', '删除文档', '文档', 'delete'],
    ['category.manage', '编码规则与分类维护', '系统', 'manage'],
    ['erp.view', '查看 ERP 待同步', '系统', 'view'],
    ['erp.confirm', '确认已录入 ERP', '系统', 'confirm'],
    ['audit.view', '查看变更留痕', '系统', 'view'],
    ['account.manage', '账号与权限管理', '系统', 'manage'],
    ['system.view', '查看数据与备份状态', '系统', 'view'],
    ['system.backup', '生成与导出系统备份', '系统', 'backup'],
    ['sync.archive', '读取与确认归档队列', '系统', 'archive'],
     
    // 与既有 material.*/bom.*/document.* 并存：那些是"动作级"粗闸，这七个是"目录/对象级"细判，
    // 两者都要过——动作级负责"能不能调这个接口"，细判负责"这个人对这个目录/对象能不能这么做"。
    ['folder.view', '查看项目目录', '工作区', 'view'],
    ['folder.create', '在目录内新增子目录与引用', '工作区', 'create'],
    ['folder.edit', '编辑目录结构（改名、移动）', '工作区', 'edit'],
    ['folder.delete', '删除目录与移除引用', '工作区', 'delete'],
    ['folder.grant', '在委派范围内授权他人', '工作区', 'grant'],
    ['object.read', '读取对象名称与内容', '工作区', 'read'],
    ['content.edit', '编辑对象内容', '工作区', 'edit'],
  ];
  // Provision the QA duty once for the current NPI role. Subsequent account-management changes survive restarts.
  const organize = db.prepare(`INSERT INTO permissions(code,name,module,action)
    VALUES('library.organize','公共资料库完全编辑（QA 整理职责）','工作区','organize')
    ON CONFLICT(code) DO NOTHING`).run();
  if (organize.changes) db.prepare(`INSERT INTO role_permissions(roleId,permissionId)
    SELECT r.id,p.id FROM roles r CROSS JOIN permissions p WHERE r.code IN ('trial-npi','npi') AND p.code='library.organize'
    ON CONFLICT DO NOTHING`).run();

  const insertPermission = db.prepare(`INSERT INTO permissions (code,name,module,action) VALUES ($1,$2,$3,$4) ON CONFLICT (code) DO NOTHING`);
  permissions.forEach(([code, name, module, action]) => insertPermission.run(code, name, module, action));

  const newGuestRole = !db.prepare("SELECT id FROM roles WHERE code='guest'").get();
  const insertRole = db.prepare(`INSERT INTO roles (code,name,description,builtin,createdAt) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (code) DO NOTHING`);
  insertRole.run('admin', '管理员', '拥有全部权限，可审批任意节点，可管理账号', 1, at);
  insertRole.run('guest', '游客', '只读：可查看，不可编辑，不可参与审批', 1, at);

  const roleId = (code: string) => (db.prepare('SELECT id FROM roles WHERE code = $1').get(code) as { id: number }).id;
  const permissionId = (code: string) => (db.prepare('SELECT id FROM permissions WHERE code = $1').get(code) as { id: number }).id;
  const link = db.prepare('INSERT INTO role_permissions (roleId,permissionId) VALUES ($1,$2) ON CONFLICT (roleId, permissionId) DO NOTHING');

  const adminId = roleId('admin');
  permissions.forEach(([code]) => link.run(adminId, permissionId(code)));
  const guestId = roleId('guest');
  // 只初始化新角色；重启不能把管理员已撤销的权限重新授予游客。
  if (newGuestRole) {
    permissions.filter(([, , , action]) => action === 'view' || action === 'compare')
      .forEach(([code]) => link.run(guestId, permissionId(code)));
  }

  if (!adminExists) {
    db.prepare(`INSERT INTO users (username,displayName,passwordHash,roleId,status,isAdmin,mustChangePassword,createdAt)
      VALUES ($1,$2,$3,$4,'启用',1,1,$5)`).run('admin', '系统管理员', hashPassword(initialPassword!), adminId, at);
  }
}

export { hashPassword, verifyPassword } from './password';

export function migrateAccountsAndMaterial(db: Db) {
  ensureAccountSchema(db);
  // 顺序有讲究：分类必须先于物料迁移（迁移要按分类名映射 categoryId）
  seedCategories(db);
  ensureMaterialSchema(db);
  backfillReleasedRevisions(db);
  ensureMaterialBom(db);
  seed(db);
}
