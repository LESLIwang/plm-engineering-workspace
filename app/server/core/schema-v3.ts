import type { Db } from './database';
import { now } from './http';
import { guardTrigger } from './db/ddl';
import { tableColumns } from './db/introspect';

 

 
const MD_DICT_DDL = `
  CREATE TABLE IF NOT EXISTS md_dict (
    id BIGSERIAL PRIMARY KEY,
    dict_code TEXT NOT NULL UNIQUE,
    dict_name TEXT NOT NULL,
    remark TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS md_dict_item (
    id BIGSERIAL PRIMARY KEY,
    dict_code TEXT NOT NULL REFERENCES md_dict(dict_code),
    item_code TEXT NOT NULL,
    item_name TEXT NOT NULL,
    sort_no INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    extra TEXT,
    UNIQUE (dict_code, item_code)
  );
  CREATE INDEX IF NOT EXISTS idx_dict_item_code ON md_dict_item(dict_code, is_active, sort_no);
`;

 
const MD_CATEGORY_DDL = `
  CREATE TABLE IF NOT EXISTS md_category_node (
    id BIGSERIAL PRIMARY KEY,
    parent_id INTEGER REFERENCES md_category_node(id),
    node_code TEXT NOT NULL,
    node_name TEXT NOT NULL,
    level_path TEXT NOT NULL,
    depth INTEGER NOT NULL DEFAULT 1,
    is_active INTEGER NOT NULL DEFAULT 1,
    source TEXT NOT NULL DEFAULT 'custom',
    created_at TEXT NOT NULL,
    deleted_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_category_parent ON md_category_node(parent_id);
  CREATE INDEX IF NOT EXISTS idx_category_path ON md_category_node(level_path);
`;

 
const MD_CODE_SEGMENT_DDL = `
  CREATE TABLE IF NOT EXISTS md_code_segment (
    prefix TEXT PRIMARY KEY,
    next_value INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );

  -- 废号保留：发放后即使业务失败也不复用
  CREATE TABLE IF NOT EXISTS md_code_retired (
    id BIGSERIAL PRIMARY KEY,
    mat_code TEXT NOT NULL UNIQUE,
    reason TEXT,
    retired_at TEXT NOT NULL
  );
`;

/** 物料主表 */
const MD_MATERIAL_DDL = `
  CREATE TABLE IF NOT EXISTS md_material (
    id BIGSERIAL PRIMARY KEY,
    mat_code TEXT UNIQUE,
    code_prefix TEXT NOT NULL,
    code_ver TEXT NOT NULL DEFAULT 'v2',
    mat_name TEXT NOT NULL,
    mat_spec TEXT NOT NULL,
    mat_type TEXT NOT NULL,
    mat_group_id INTEGER REFERENCES md_category_node(id),
    sup_type TEXT NOT NULL,
    mat_prop TEXT NOT NULL,
    base_uom TEXT NOT NULL DEFAULT 'pcs',
    stock_uom TEXT,
    ctrl_level TEXT NOT NULL DEFAULT 'C',
    drawing_no TEXT,
    drawing_ver TEXT,
    brand TEXT,
    is_key_part INTEGER NOT NULL DEFAULT 0,
    lc_stage TEXT NOT NULL DEFAULT '研发',
    current_version TEXT,
    legacy_code TEXT,
    biz_attrs TEXT,
    ext_attrs TEXT,
    status TEXT NOT NULL DEFAULT 'draft',
    erp_synced INTEGER NOT NULL DEFAULT 0,
    req_line_id INTEGER,
    owner_id INTEGER REFERENCES users(id),
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_by TEXT,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  );

  -- 查重检索（名称+规格）；唯一性由应用层判定，数据库不强制唯一
  CREATE INDEX IF NOT EXISTS idx_material_dupcheck ON md_material (mat_type, mat_name, mat_spec);
  CREATE INDEX IF NOT EXISTS idx_material_status ON md_material (status);
  CREATE INDEX IF NOT EXISTS idx_material_group ON md_material (mat_group_id);
  CREATE INDEX IF NOT EXISTS idx_material_legacy ON md_material (legacy_code);
  CREATE UNIQUE INDEX IF NOT EXISTS uq_material_reqline ON md_material (req_line_id) WHERE req_line_id IS NOT NULL;
`;

/** 物料版本：一料号多版本，ERP 仅镜像 is_current=1 的那条 */
const MD_MATERIAL_VERSION_DDL = `
  CREATE TABLE IF NOT EXISTS md_material_version (
    id BIGSERIAL PRIMARY KEY,
    mat_id INTEGER NOT NULL REFERENCES md_material(id),
    version TEXT NOT NULL,
    is_current INTEGER NOT NULL DEFAULT 0,
    drawing_no TEXT,
    drawing_ver TEXT,
    change_reason TEXT,
    switch_id INTEGER,
    status TEXT NOT NULL DEFAULT 'current',
    created_at TEXT NOT NULL,
    UNIQUE (mat_id, version)
  );
  CREATE INDEX IF NOT EXISTS idx_matversion_current ON md_material_version (mat_id, is_current);
`;

 
const MD_VERSION_SWITCH_DDL = `
  CREATE TABLE IF NOT EXISTS md_version_switch (
    id BIGSERIAL PRIMARY KEY,
    mat_id INTEGER NOT NULL REFERENCES md_material(id),
    from_ver TEXT NOT NULL,
    to_ver TEXT NOT NULL,
    switch_date TEXT NOT NULL,
    operator TEXT NOT NULL,
    reason TEXT NOT NULL,
    stock_qty NUMERIC NOT NULL DEFAULT 0,
    wip_qty NUMERIC NOT NULL DEFAULT 0,
    intransit_qty NUMERIC NOT NULL DEFAULT 0,
    disposition TEXT NOT NULL,
    erp_updated INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_version_switch_mat ON md_version_switch(mat_id);
`;

/** 物料申请单：支持批量发布 */
const MD_MATERIAL_REQ_DDL = `
  CREATE TABLE IF NOT EXISTS md_material_req (
    id BIGSERIAL PRIMARY KEY,
    req_no TEXT NOT NULL UNIQUE,
    applicant TEXT NOT NULL,
    dept TEXT,
    reason TEXT,
    project_no TEXT,
    status TEXT NOT NULL DEFAULT 'submitted',
    reviewer TEXT,
    reviewed_at TEXT,
    export_batch TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS md_material_req_line (
    id BIGSERIAL PRIMARY KEY,
    req_id INTEGER NOT NULL REFERENCES md_material_req(id),
    line_no INTEGER NOT NULL,
    payload TEXT NOT NULL,
    dup_result TEXT,
    dup_hit_mat INTEGER REFERENCES md_material(id),
    mat_code TEXT,
    import_result TEXT,
    fail_reason TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (req_id, line_no)
  );
  CREATE INDEX IF NOT EXISTS idx_req_line_req ON md_material_req_line(req_id);
`;

/** 查重记录 / 发号与导入批次 */
const MD_DUP_ISSUE_DDL = `
  CREATE TABLE IF NOT EXISTS md_dup_check_log (
    id BIGSERIAL PRIMARY KEY,
    req_line_id INTEGER REFERENCES md_material_req_line(id),
    mat_type TEXT,
    check_keys TEXT NOT NULL,
    hit_count INTEGER NOT NULL DEFAULT 0,
    hit_materials TEXT,
    result TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS md_code_issue_log (
    id BIGSERIAL PRIMARY KEY,
    batch_no TEXT NOT NULL,
    req_line_id INTEGER REFERENCES md_material_req_line(id),
    action TEXT NOT NULL,
    mat_code TEXT,
    result TEXT,
    message TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_issuelog_batch ON md_code_issue_log (batch_no);
`;

/** 物料变更单 */
const MD_MATERIAL_CHANGE_DDL = `
  CREATE TABLE IF NOT EXISTS md_material_change (
    id BIGSERIAL PRIMARY KEY,
    change_no TEXT NOT NULL UNIQUE,
    mat_id INTEGER NOT NULL REFERENCES md_material(id),
    change_type TEXT NOT NULL,
    before_value TEXT,
    after_value TEXT,
    reason TEXT,
    status TEXT NOT NULL DEFAULT 'draft',
    operator TEXT,
    created_at TEXT NOT NULL
  );
`;

 
const MD_AUDIT_DDL = `
  CREATE TABLE IF NOT EXISTS md_audit_log (
    id BIGSERIAL PRIMARY KEY,
    entity_type TEXT NOT NULL,
    entity_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    before_value TEXT,
    after_value TEXT,
    operator TEXT,
    entry_point TEXT,
    -- 操作人填的原因（停用/报废/升版时必填）。原先前端传了 reason，
    -- 但后端既没存也没记，用户写的原因被静默丢弃，留痕里"原因"永远是空的。
    reason TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_audit_entity ON md_audit_log (entity_type, entity_id);

`;

 
 
const BOM_DDL = `
  -- BOM 主档：一个父项 × 一个版本
  CREATE TABLE IF NOT EXISTS bom_header (
    id BIGSERIAL PRIMARY KEY,
    bom_no TEXT NOT NULL UNIQUE,
    parent_mat_id INTEGER NOT NULL REFERENCES md_material(id),
    bom_type TEXT NOT NULL DEFAULT 'EBOM',
    version TEXT NOT NULL,
    lc_stage TEXT NOT NULL DEFAULT '研发',
    base_qty NUMERIC NOT NULL DEFAULT 1,
    base_uom TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    source_bom_id INTEGER REFERENCES bom_header(id),
    effective_from TEXT,
    effective_to TEXT,
    project_no TEXT,
    erp_synced INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_bom_parent ON bom_header (parent_mat_id);
  CREATE INDEX IF NOT EXISTS idx_bom_status ON bom_header (status);

  -- BOM 行：子件明细，含物化路径
  CREATE TABLE IF NOT EXISTS bom_line (
    id BIGSERIAL PRIMARY KEY,
    bom_id INTEGER NOT NULL REFERENCES bom_header(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    level_path TEXT NOT NULL,
    child_mat_id INTEGER NOT NULL REFERENCES md_material(id),
    qty NUMERIC NOT NULL CHECK (qty > 0),
    qty_uom TEXT NOT NULL,
    loss_rate NUMERIC NOT NULL DEFAULT 0 CHECK (loss_rate >= 0 AND loss_rate < 100),
    item_type TEXT NOT NULL DEFAULT 'normal',
    subs_group TEXT,
    subs_priority INTEGER,
    position_no TEXT,
    remark TEXT,
    -- 发布快照：发布那一刻的子件版本/名称/规格。
    -- 没有这三列的话，"子件升版后重新导出旧 BOM"会导出子件的新规格 ——
    -- 历史记录被今天的改动改写，追溯就失去意义。草稿态这三列为空，发布时写入。
    child_version TEXT,
    child_name TEXT,
    child_spec TEXT,
    -- 人指定的子件版本（NULL = 跟子件当前版本走）。与 child_version 的区别：
    -- child_version 是发布时冻结的事实，pinned_version 是人的意图，草稿可改。
    pinned_version TEXT,
    UNIQUE (bom_id, level_path, child_mat_id)
  );
  CREATE INDEX IF NOT EXISTS idx_bomline_bom ON bom_line (bom_id);
  CREATE INDEX IF NOT EXISTS idx_bomline_path ON bom_line (bom_id, level_path);
  CREATE INDEX IF NOT EXISTS idx_bomline_child ON bom_line (child_mat_id);

  -- 替代组：主料与替代料关系
  CREATE TABLE IF NOT EXISTS bom_substitute (
    id BIGSERIAL PRIMARY KEY,
    bom_id INTEGER NOT NULL REFERENCES bom_header(id) ON DELETE CASCADE,
    subs_group TEXT NOT NULL,
    main_mat_id INTEGER NOT NULL REFERENCES md_material(id),
    alt_mat_id INTEGER NOT NULL REFERENCES md_material(id),
    priority INTEGER NOT NULL DEFAULT 1,
    UNIQUE (bom_id, subs_group, alt_mat_id)
  );

  -- BOM 变更单：已发布 BOM 的改动载体
  CREATE TABLE IF NOT EXISTS bom_change (
    id BIGSERIAL PRIMARY KEY,
    change_no TEXT NOT NULL UNIQUE,
    bom_id INTEGER NOT NULL REFERENCES bom_header(id),
    from_version TEXT NOT NULL,
    to_version TEXT NOT NULL,
    impact TEXT,
    reason TEXT,
    status TEXT NOT NULL DEFAULT 'draft',
    operator TEXT,
    created_at TEXT NOT NULL
  );

  -- 发布记录：发布快照，用于追溯与对比
  CREATE TABLE IF NOT EXISTS bom_release_log (
    id BIGSERIAL PRIMARY KEY,
    bom_id INTEGER NOT NULL REFERENCES bom_header(id),
    version TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    operator TEXT,
    created_at TEXT NOT NULL
  );

  -- 包装 BOM 关联：包装 BOM 与销售套件的挂接
  CREATE TABLE IF NOT EXISTS bom_package_link (
    id BIGSERIAL PRIMARY KEY,
    suite_bom_id INTEGER NOT NULL REFERENCES bom_header(id),
    package_bom_id INTEGER NOT NULL REFERENCES bom_header(id),
    created_at TEXT NOT NULL,
    UNIQUE (suite_bom_id, package_bom_id)
  );
`;

/** Windows 式交互支撑（剪贴板、列配置、布局偏好） */
const WS_DDL = `
  -- 剪贴板：引用式，不复制物料本体
  CREATE TABLE IF NOT EXISTS ws_clipboard (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    item_type TEXT NOT NULL,
    item_id INTEGER NOT NULL,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (user_id, item_type, item_id)
  );
  CREATE INDEX IF NOT EXISTS idx_clipboard_user ON ws_clipboard(user_id);

  -- 列配置：可保存为方案，可命名、可复用、可恢复默认
  CREATE TABLE IF NOT EXISTS ws_view_config (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    view_key TEXT NOT NULL,
    name TEXT NOT NULL,
    config TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (user_id, view_key, name)
  );
  CREATE INDEX IF NOT EXISTS idx_view_config_user ON ws_view_config(user_id, view_key);

  -- 布局偏好：三栏宽度、右栏折叠、树展开节点
  CREATE TABLE IF NOT EXISTS ws_layout_pref (
    user_id INTEGER NOT NULL REFERENCES users(id),
    layout_key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, layout_key)
  );
`;

const SYS_TASK_DDL = `
  CREATE TABLE IF NOT EXISTS sys_task (
    id BIGSERIAL PRIMARY KEY,
    task_type TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    retry_count INTEGER NOT NULL DEFAULT 0,
    next_retry_at TEXT,
    result TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_task_pending ON sys_task (status, next_retry_at);
`;

/**
 * 执行 schema v8 迁移：新增 md_ 前缀的表，初始化值域字典与编码号段。
 * 幂等：CREATE TABLE IF NOT EXISTS + INSERT … ON CONFLICT DO NOTHING。
 */
export function migrateSchemaV8(db: Db) {
  db.exec(MD_DICT_DDL);
  db.exec(MD_CATEGORY_DDL);
  db.exec(MD_CODE_SEGMENT_DDL);
  db.exec(MD_MATERIAL_DDL);
  db.exec(MD_MATERIAL_VERSION_DDL);
  db.exec(MD_VERSION_SWITCH_DDL);
  db.exec(MD_MATERIAL_REQ_DDL);
  db.exec(MD_DUP_ISSUE_DDL);
  db.exec(MD_MATERIAL_CHANGE_DDL);
  db.exec(MD_AUDIT_DDL);
  ensureAuditReasonColumn(db);
  db.exec(BOM_DDL);
  db.exec(WS_DDL);
  db.exec(SYS_TASK_DDL);

  // 审计日志 append-only：PG 方言由 guardTrigger 生成"函数 + 触发器"，SQLite 后端自动还原
  db.exec([
    guardTrigger({ name: 'md_audit_no_update', table: 'md_audit_log', event: 'UPDATE', message: '审计日志禁止修改' }),
    guardTrigger({ name: 'md_audit_no_delete', table: 'md_audit_log', event: 'DELETE', message: '审计日志禁止删除' }),
  ].join('\n'));

  seedDict(db);
  seedCodeSegment(db);

  // v9：给 bom_line 补发布快照列（老库升级时补齐；新库在 DDL 里已带）
  ensureBomLineSnapshotColumns(db);
}

/**
 * v9 迁移：bom_line 增加发布快照列。
 *
 * 为什么必须补：BOM 导出原先是实时 JOIN 子件当前信息，子件一升版，
 * 旧 BOM 重新导出就带出新规格 —— 历史被今天改写。
 * 加列后由 publishBom 在发布时固化，导出优先读快照。
 */
/** 旧库补 reason 列（与 ensureBomLineSnapshotColumns 同一套路：先查列再加） */
function ensureAuditReasonColumn(db: Db) {
  const columns = tableColumns(db, 'md_audit_log');
  if (!columns.length) return;
  if (!columns.includes('reason')) {
    db.exec('ALTER TABLE md_audit_log ADD COLUMN reason TEXT');
  }
}

function ensureBomLineSnapshotColumns(db: Db) {
  const columns = tableColumns(db, 'bom_line');
  if (!columns.length) return;
  // v10 追加 pinned_version：允许在一行上指定"我要用哪个版本的子件"
  for (const name of ['child_version', 'child_name', 'child_spec', 'pinned_version']) {
    if (!columns.includes(name)) {
      db.exec(`ALTER TABLE bom_line ADD COLUMN ${name} TEXT`);
    }
  }
}

/** 值域字典初始化 */
function seedDict(db: Db) {
  const at = now();

  const dicts = [
    ['FIN_CATEGORY', '财务大类'],
    ['MAT_TYPE', '物料类型'],
    ['SUP_TYPE', '供应属性'],
    ['MAT_PROP', '物料属性'],
    ['CTRL_LEVEL', '管控等级'],
    ['LC_STAGE', '生命周期阶段'],
    ['UOM', '计量单位'],
  ];
  const insertDict = db.prepare('INSERT INTO md_dict (dict_code, dict_name, created_at) VALUES ($1, $2, $3) ON CONFLICT (dict_code) DO NOTHING');
  for (const [code, name] of dicts) insertDict.run(code, name, at);

  const items: Array<[string, string, string, number]> = [
    // 财务大类 1-9
    ['FIN_CATEGORY', '1', '生产类物料', 1],
    ['FIN_CATEGORY', '2', '外购成品', 2],
    ['FIN_CATEGORY', '3', '研发类物料', 3],
    ['FIN_CATEGORY', '4', '生产耗材', 4],
    ['FIN_CATEGORY', '5', '产成品', 5],
    ['FIN_CATEGORY', '6', '工具类', 6],
    ['FIN_CATEGORY', '7', '工装类', 7],
    ['FIN_CATEGORY', '8', '固定资产', 8],
    ['FIN_CATEGORY', '9', '技术服务', 9],
    // 物料类型 13 类
    ['MAT_TYPE', 'SUITE', '销售套件', 1],
    ['MAT_TYPE', 'PRODUCT', '产品', 2],
    ['MAT_TYPE', 'ASSEMBLY', '组件', 3],
    ['MAT_TYPE', 'MACHINED', '机加工件', 4],
    ['MAT_TYPE', 'CUSTOM', '定制件', 5],
    ['MAT_TYPE', 'STANDARD', '标准件', 6],
    ['MAT_TYPE', 'PCBA', 'PCBA', 7],
    ['MAT_TYPE', 'PCB', 'PCB', 8],
    ['MAT_TYPE', 'ELECTRONIC', '电子料', 9],
    ['MAT_TYPE', 'HARNESS', '线束', 10],
    ['MAT_TYPE', 'CONSUMABLE', '耗材', 11],
    ['MAT_TYPE', 'PACKING', '包材', 12],
    ['MAT_TYPE', 'SOFTWARE', '软件程序', 13],
    // 供应属性
    ['SUP_TYPE', 'SELF', '自制件', 1],
    ['SUP_TYPE', 'OUTSOURCED', '外协件', 2],
    ['SUP_TYPE', 'PURCHASED', '采购件', 3],
    ['SUP_TYPE', 'CUSTOMER', '客供件', 4],
    // 物料属性
    ['MAT_PROP', 'SELF', '自制', 1],
    ['MAT_PROP', 'SUBCONTRACT', '委外', 2],
    ['MAT_PROP', 'PURCHASE', '外购', 3],
    ['MAT_PROP', 'PHANTOM', '虚拟', 4],
    ['MAT_PROP', 'CONFIGURE', '配置件', 5],
    // 管控等级 A/B/C
    ['CTRL_LEVEL', 'A', 'A 核心物料（批次+序列号）', 1],
    ['CTRL_LEVEL', 'B', 'B 批次管理（单价>1000元）', 2],
    ['CTRL_LEVEL', 'C', 'C 低价值物料（≤1000元）', 3],
    // 生命周期阶段
    ['LC_STAGE', '研发', '研发', 1],
    ['LC_STAGE', '试制', '试制', 2],
    ['LC_STAGE', '量产', '量产', 3],
    ['LC_STAGE', '停用', '停用', 4],
    ['LC_STAGE', '报废', '报废', 5],
    // 计量单位（item_code=清单/接口里的写法，item_name=ERP 单位名称；只做对照，不做换算）
     
    // 两边不一致会导致"脚本能导、应用报错"这种最难查的问题。
    ['UOM', 'pcs', '个', 1],
    ['UOM', '件', '件', 2],
    ['UOM', '只', '只', 3],
    ['UOM', '台', '台', 4],
    ['UOM', '张', '张', 5],
    ['UOM', '片', '片', 6],
    ['UOM', '根', '根', 7],
    ['UOM', '块', '块', 8],
    ['UOM', '条', '条', 9],
    ['UOM', '副', '副', 10],
    ['UOM', '对', '对', 11],
    ['UOM', '组', '组', 12],
    ['UOM', '套', '套', 13],
    ['UOM', '批', '批', 14],
    ['UOM', '卷', '卷', 15],
    ['UOM', '箱', '箱', 16],
    ['UOM', '包', '包', 17],
    ['UOM', 'kg', '千克', 18],
    ['UOM', 'g', '克', 19],
    ['UOM', '吨', '吨', 20],
    ['UOM', '米', '米', 21],
    ['UOM', 'm', '米', 22],
    ['UOM', 'mm', '毫米', 23],
    ['UOM', 'cm', '厘米', 24],
    ['UOM', '平方米', '平方米', 25],
    ['UOM', '立方米', '立方米', 26],
    ['UOM', '升', '升', 27],
    ['UOM', 'L', '升', 28],
    ['UOM', 'mL', '毫升', 29],
  ];
  const insertItem = db.prepare('INSERT INTO md_dict_item (dict_code, item_code, item_name, sort_no) VALUES ($1, $2, $3, $4) ON CONFLICT (dict_code, item_code) DO NOTHING');
  for (const [dict, code, name, sort] of items) insertItem.run(dict, code, name, sort);

   
  // 这直接决定导出给 ERP 的「物料分类.名称」，写错会让对方看到错误的分类名。
  // 用 UPDATE 兜住已经建好的库 —— 上面的 ON CONFLICT DO NOTHING 不会覆盖旧值。
  db.prepare("UPDATE md_dict_item SET item_name = '研发类物料' WHERE dict_code = 'FIN_CATEGORY' AND item_code = '3'").run();
}

/** 编码号段初始化：9 个财务大类各起一个号池 */
function seedCodeSegment(db: Db) {
  const at = now();
  const insert = db.prepare('INSERT INTO md_code_segment (prefix, next_value, updated_at) VALUES ($1, 1, $2) ON CONFLICT (prefix) DO NOTHING');
  for (let i = 1; i <= 9; i += 1) insert.run(String(i), at);
}
