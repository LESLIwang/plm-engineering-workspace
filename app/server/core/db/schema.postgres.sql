-- PostgreSQL 建库脚本（自动导出，请勿手改）
-- 生成命令：npm run schema:pg
-- 来源：server/core/** 的 migrate 序列。同一份 SQL 也是 SQLite 运行期的来源，
--       执行时由 server/core/db/dialect.ts 反向编译成 SQLite 方言。
-- 说明：种子数据（字典、编码号段、权限、管理员账号）由 migrate 内的 INSERT 完成，
--       不在本脚本内；直接启动一次服务即可写入。
CREATE TABLE IF NOT EXISTS products (
      id BIGSERIAL PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      productLine TEXT NOT NULL CHECK(productLine IN ('轮式','立式')),
      status TEXT NOT NULL DEFAULT '在研' CHECK(status IN ('在研','试产中','已转产','已停产')),
      owner TEXT NOT NULL, currentVersionId INTEGER, remark TEXT, createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS trial_batches (
      id BIGSERIAL PRIMARY KEY, batchNo TEXT NOT NULL UNIQUE, productId INTEGER NOT NULL REFERENCES products(id),
      trialRound INTEGER NOT NULL CHECK(trialRound > 0), plannedOrderDate TEXT NOT NULL,
      batchStatus TEXT NOT NULL DEFAULT '已宣布' CHECK(batchStatus IN ('已宣布','执行中','已关闭')), targetQty INTEGER
    );
    CREATE TABLE IF NOT EXISTS material_categories (
      id BIGSERIAL PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      parentId INTEGER REFERENCES material_categories(id), prefix TEXT NOT NULL,
      digitWidth INTEGER NOT NULL CHECK(digitWidth > 0), seqStart INTEGER NOT NULL DEFAULT 1,
      supplyOptions TEXT NOT NULL DEFAULT '[]', sortOrder INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1, createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS number_sequences (
      id BIGSERIAL PRIMARY KEY, categoryId INTEGER NOT NULL UNIQUE REFERENCES material_categories(id),
      prefix TEXT NOT NULL, digitWidth INTEGER NOT NULL, nextValue INTEGER NOT NULL,
      ruleVersion INTEGER NOT NULL DEFAULT 1, updatedAt TEXT NOT NULL
    );
    
  CREATE TABLE IF NOT EXISTS materials (
    id BIGSERIAL PRIMARY KEY,
    uid TEXT NOT NULL UNIQUE,
    materialNo TEXT UNIQUE,
    name TEXT NOT NULL,
    spec TEXT NOT NULL DEFAULT '',
    categoryId INTEGER NOT NULL REFERENCES material_categories(id),
    level TEXT NOT NULL DEFAULT 'C' CHECK(level IN ('A','B','C','D')),
    supplyType TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT '个',
    unitPrice NUMERIC CHECK(unitPrice IS NULL OR unitPrice >= 0),
    keyAttributes TEXT,
    drawingNo TEXT,
    owner TEXT NOT NULL,
    ownerId INTEGER REFERENCES users(id),
    createdById INTEGER REFERENCES users(id),
    lifecycle TEXT NOT NULL DEFAULT '草稿' CHECK(lifecycle IN ('草稿','流程中','发布','废止')),
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

    CREATE TABLE IF NOT EXISTS bom_versions (
      id BIGSERIAL PRIMARY KEY, code TEXT NOT NULL UNIQUE, productId INTEGER NOT NULL REFERENCES products(id),
      track TEXT NOT NULL CHECK(track IN ('D','T')), version TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '草稿' CHECK(status IN ('草稿','评审中','已冻结','已发布','已作废')),
      sourceVersion TEXT, reviewResult TEXT CHECK(reviewResult IN ('通过','有条件通过','驳回') OR reviewResult IS NULL),
      reviewDate TEXT, freezeDate TEXT, releaseDate TEXT, packageNo TEXT UNIQUE, sourceEcn TEXT, remark TEXT,
      createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, UNIQUE(productId, track, version)
    );
    CREATE TABLE IF NOT EXISTS bom_lines (
      id BIGSERIAL PRIMARY KEY, versionId INTEGER NOT NULL REFERENCES bom_versions(id) ON DELETE CASCADE,
      parentId INTEGER REFERENCES bom_lines(id), materialId INTEGER NOT NULL REFERENCES materials(id), level INTEGER NOT NULL CHECK(level > 0),
      reference TEXT, qty NUMERIC NOT NULL CHECK(qty > 0), unit TEXT NOT NULL, lossRate NUMERIC NOT NULL DEFAULT 0 CHECK(lossRate >= 0),
      substituteGroup TEXT, domain TEXT NOT NULL CHECK(domain IN ('结构','电子','软件','通用')),
      drawingNo TEXT, lastEcn TEXT NOT NULL DEFAULT '初版', specialFlag INTEGER NOT NULL DEFAULT 0, remark TEXT
    );
    CREATE TABLE IF NOT EXISTS snapshots (
      id BIGSERIAL PRIMARY KEY, versionId INTEGER NOT NULL UNIQUE REFERENCES bom_versions(id),
      packageNo TEXT NOT NULL UNIQUE, releasedAt TEXT NOT NULL, checksum TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS snapshot_lines (
      id BIGSERIAL PRIMARY KEY, snapshotId INTEGER NOT NULL REFERENCES snapshots(id), versionId INTEGER NOT NULL,
      sourceLineId INTEGER NOT NULL, parentId INTEGER, materialId INTEGER NOT NULL, level INTEGER NOT NULL,
      reference TEXT, qty NUMERIC NOT NULL, unit TEXT NOT NULL, lossRate NUMERIC NOT NULL, substituteGroup TEXT,
      domain TEXT NOT NULL, drawingNo TEXT, lastEcn TEXT NOT NULL, specialFlag INTEGER NOT NULL, remark TEXT,
      materialNumber TEXT, fmNo TEXT, materialName TEXT, materialSpec TEXT
    );
    CREATE TABLE IF NOT EXISTS switches (
      id BIGSERIAL PRIMARY KEY, switchNo TEXT NOT NULL UNIQUE, materialId INTEGER NOT NULL REFERENCES materials(id),
      fromNumber TEXT NOT NULL, toNumber TEXT NOT NULL, triggerType TEXT NOT NULL CHECK(triggerType IN ('设计定版切换','试产启动切换','量产切换')),
      plannedTriggerDate TEXT NOT NULL, bomVersionId INTEGER REFERENCES bom_versions(id), batchId INTEGER REFERENCES trial_batches(id),
      applicant TEXT NOT NULL, technicalApprover TEXT NOT NULL, technicalResult TEXT CHECK(technicalResult IN ('通过','驳回') OR technicalResult IS NULL),
      purchaseResult TEXT CHECK(purchaseResult IN ('通过','驳回') OR purchaseResult IS NULL),
      deliveryResult TEXT CHECK(deliveryResult IN ('通过','驳回') OR deliveryResult IS NULL),
      inventorySnapshot TEXT, supplySnapshot TEXT,
      disposalStrategy TEXT NOT NULL CHECK(disposalStrategy IN ('消耗尽切换','时点切换','混合')),
      status TEXT NOT NULL DEFAULT '待审批' CHECK(status IN ('待审批','已通过','已执行','已撤销','已回退','已关闭')),
      executionDate TEXT, secondChecker TEXT, checkResult TEXT, closedAt TEXT, rollbackOfId INTEGER REFERENCES switches(id),
      consumptionTracked INTEGER NOT NULL DEFAULT 0, remark TEXT, createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS releases (
      id BIGSERIAL PRIMARY KEY, releaseNo TEXT NOT NULL UNIQUE,
      releaseType TEXT NOT NULL CHECK(releaseType IN ('首次发放','变更发放','作废发放','回收发放')),
      objectType TEXT NOT NULL CHECK(objectType IN ('清单版本','图纸','规格书','物料数据')), objectCode TEXT NOT NULL,
      objectVersion TEXT NOT NULL, bomVersionId INTEGER REFERENCES bom_versions(id), packageNo TEXT,
      recipients TEXT NOT NULL, confidentiality TEXT NOT NULL CHECK(confidentiality IN ('公开','内部','保密')),
      effectiveDate TEXT NOT NULL, supersedes TEXT, issuer TEXT NOT NULL, channel TEXT CHECK(channel IN ('邮件','IM','系统') OR channel IS NULL),
      evidence TEXT, confirmer TEXT, confirmedAt TEXT, recycleOld INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT '待发放' CHECK(status IN ('待发放','待确认','已确认','已作废','已超期')), createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ecns (
      id BIGSERIAL PRIMARY KEY, ecnNo TEXT NOT NULL UNIQUE,
      changeType TEXT NOT NULL CHECK(changeType IN ('清单变更','物料切换','文档变更','替代引入','勘误')),
      level TEXT NOT NULL CHECK(level IN ('一级重大','二级一般','三级紧急','四级勘误')), reason TEXT NOT NULL, content TEXT NOT NULL,
      materialIds TEXT NOT NULL DEFAULT '[]', oldVersion TEXT NOT NULL, newVersion TEXT, impact TEXT, approvalRecord TEXT NOT NULL,
      plannedEffectiveDate TEXT NOT NULL, actualEffectiveDate TEXT, trialBatchNo TEXT, switchId INTEGER REFERENCES switches(id),
      status TEXT NOT NULL DEFAULT '草稿' CHECK(status IN ('草稿','审批中','已生效','已关闭','已驳回')),
      closureChecks TEXT NOT NULL DEFAULT '[]', emergencyEvidence TEXT, emergencyDueAt TEXT,
      createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deviations (
      id BIGSERIAL PRIMARY KEY, deviationNo TEXT NOT NULL UNIQUE, batchId INTEGER NOT NULL REFERENCES trial_batches(id),
      bomVersionId INTEGER NOT NULL REFERENCES bom_versions(id), snapshotLineId INTEGER NOT NULL REFERENCES snapshot_lines(id),
      deviationType TEXT NOT NULL CHECK(deviationType IN ('特采','让步接收','手工工序','临时替代')),
      content TEXT NOT NULL, reason TEXT NOT NULL, qty NUMERIC NOT NULL CHECK(qty > 0), approvers TEXT NOT NULL,
      disposition TEXT CHECK(disposition IN ('纳入正式清单','回退','继续临时') OR disposition IS NULL),
      linkEcn TEXT, expiryDate TEXT, status TEXT NOT NULL DEFAULT '已登记' CHECK(status IN ('已登记','试产中','已处置','已失效')),
      remark TEXT, createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS document_folders (
      id BIGSERIAL PRIMARY KEY,
      parentId INTEGER REFERENCES document_folders(id) ON DELETE RESTRICT,
      name TEXT NOT NULL, createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS documents (
      id BIGSERIAL PRIMARY KEY, documentNo TEXT NOT NULL, name TEXT NOT NULL,
      documentType TEXT NOT NULL CHECK(documentType IN ('图纸','规格书','工艺文件','评审记录','其他')),
      version TEXT NOT NULL, materialId INTEGER REFERENCES materials(id), fileName TEXT NOT NULL, storedName TEXT NOT NULL UNIQUE,
      fileSize INTEGER NOT NULL, mimeType TEXT NOT NULL, status TEXT NOT NULL DEFAULT '草稿' CHECK(status IN ('草稿','已发布','已作废')),
      owner TEXT NOT NULL, createdAt TEXT NOT NULL,
      folderId INTEGER REFERENCES document_folders(id) ON DELETE RESTRICT,
      UNIQUE(documentNo,version)
    );

CREATE OR REPLACE FUNCTION snapshots_no_update_guard() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '发布快照不可修改';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS snapshots_no_update ON snapshots;
CREATE TRIGGER snapshots_no_update BEFORE UPDATE ON snapshots FOR EACH ROW EXECUTE FUNCTION snapshots_no_update_guard();
CREATE OR REPLACE FUNCTION snapshots_no_delete_guard() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '发布快照不可删除';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS snapshots_no_delete ON snapshots;
CREATE TRIGGER snapshots_no_delete BEFORE DELETE ON snapshots FOR EACH ROW EXECUTE FUNCTION snapshots_no_delete_guard();
CREATE OR REPLACE FUNCTION snapshot_lines_no_update_guard() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '发布快照行不可修改';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS snapshot_lines_no_update ON snapshot_lines;
CREATE TRIGGER snapshot_lines_no_update BEFORE UPDATE ON snapshot_lines FOR EACH ROW EXECUTE FUNCTION snapshot_lines_no_update_guard();
CREATE OR REPLACE FUNCTION snapshot_lines_no_delete_guard() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '发布快照行不可删除';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS snapshot_lines_no_delete ON snapshot_lines;
CREATE TRIGGER snapshot_lines_no_delete BEFORE DELETE ON snapshot_lines FOR EACH ROW EXECUTE FUNCTION snapshot_lines_no_delete_guard();

CREATE UNIQUE INDEX IF NOT EXISTS document_folder_sibling_name_unique ON document_folders(COALESCE(parentId,0),lower(name));
    CREATE INDEX IF NOT EXISTS document_folder_parent_idx ON document_folders(parentId);
    CREATE INDEX IF NOT EXISTS documents_folder_idx ON documents(folderId);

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

ALTER TABLE document_folders ADD COLUMN scope TEXT NOT NULL DEFAULT 'library' CHECK(scope IN ('home','library'));

ALTER TABLE document_folders ADD COLUMN ownerUserId INTEGER REFERENCES users(id);

ALTER TABLE documents ADD COLUMN scope TEXT NOT NULL DEFAULT 'library' CHECK(scope IN ('home','library'));

ALTER TABLE documents ADD COLUMN ownerUserId INTEGER REFERENCES users(id);

CREATE INDEX IF NOT EXISTS document_folder_scope_idx ON document_folders(scope, ownerUserId);

CREATE INDEX IF NOT EXISTS documents_scope_idx ON documents(scope, ownerUserId);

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

CREATE INDEX IF NOT EXISTS materials_category_idx ON materials(categoryId);
  CREATE INDEX IF NOT EXISTS materials_name_idx ON materials(name);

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

CREATE TABLE IF NOT EXISTS material_bom_lines (
    id BIGSERIAL PRIMARY KEY,
    revisionId INTEGER NOT NULL REFERENCES material_revisions(id) ON DELETE CASCADE,
    parentId INTEGER REFERENCES material_bom_lines(id),
    childMaterialId INTEGER NOT NULL REFERENCES materials(id),
    childRevisionId INTEGER NOT NULL REFERENCES material_revisions(id),
    level INTEGER NOT NULL CHECK(level > 0),
    reference TEXT,
    qty NUMERIC NOT NULL CHECK(qty > 0),
    unit TEXT NOT NULL DEFAULT '个',
    lossRate NUMERIC NOT NULL DEFAULT 0 CHECK(lossRate >= 0),
    substituteGroup TEXT,
    domain TEXT,
    drawingNo TEXT,
    lastEcn TEXT NOT NULL DEFAULT '初版',
    specialFlag INTEGER NOT NULL DEFAULT 0,
    remark TEXT
  );
  CREATE INDEX IF NOT EXISTS material_bom_revision_idx ON material_bom_lines(revisionId);
  CREATE INDEX IF NOT EXISTS material_bom_child_idx ON material_bom_lines(childMaterialId);
  CREATE INDEX IF NOT EXISTS material_bom_parent_idx ON material_bom_lines(parentId);
  CREATE INDEX IF NOT EXISTS material_bom_child_rev_idx ON material_bom_lines(childRevisionId);

CREATE OR REPLACE FUNCTION material_bom_frozen_insert_guard() RETURNS TRIGGER AS $$
BEGIN
  IF (SELECT revisionNo FROM material_revisions WHERE id = NEW.revisionId) IS NOT NULL THEN
    RAISE EXCEPTION '已发布版本的 BOM 不可修改，请先升版';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS material_bom_frozen_insert ON material_bom_lines;
CREATE TRIGGER material_bom_frozen_insert BEFORE INSERT ON material_bom_lines FOR EACH ROW EXECUTE FUNCTION material_bom_frozen_insert_guard();
CREATE OR REPLACE FUNCTION material_bom_frozen_update_guard() RETURNS TRIGGER AS $$
BEGIN
  IF (SELECT revisionNo FROM material_revisions WHERE id = OLD.revisionId) IS NOT NULL THEN
    RAISE EXCEPTION '已发布版本的 BOM 不可修改，请先升版';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS material_bom_frozen_update ON material_bom_lines;
CREATE TRIGGER material_bom_frozen_update BEFORE UPDATE ON material_bom_lines FOR EACH ROW EXECUTE FUNCTION material_bom_frozen_update_guard();
CREATE OR REPLACE FUNCTION material_bom_frozen_delete_guard() RETURNS TRIGGER AS $$
BEGIN
  IF (SELECT revisionNo FROM material_revisions WHERE id = OLD.revisionId) IS NOT NULL THEN
    RAISE EXCEPTION '已发布版本的 BOM 不可修改，请先升版';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS material_bom_frozen_delete ON material_bom_lines;
CREATE TRIGGER material_bom_frozen_delete BEFORE DELETE ON material_bom_lines FOR EACH ROW EXECUTE FUNCTION material_bom_frozen_delete_guard();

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

CREATE TABLE IF NOT EXISTS md_audit_log (
    id BIGSERIAL PRIMARY KEY,
    entity_type TEXT NOT NULL,
    entity_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    before_value TEXT,
    after_value TEXT,
    operator TEXT,
    entry_point TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_audit_entity ON md_audit_log (entity_type, entity_id);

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

CREATE OR REPLACE FUNCTION md_audit_no_update_guard() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '审计日志禁止修改';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_audit_no_update ON md_audit_log;
CREATE TRIGGER md_audit_no_update BEFORE UPDATE ON md_audit_log FOR EACH ROW EXECUTE FUNCTION md_audit_no_update_guard();
CREATE OR REPLACE FUNCTION md_audit_no_delete_guard() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '审计日志禁止删除';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_audit_no_delete ON md_audit_log;
CREATE TRIGGER md_audit_no_delete BEFORE DELETE ON md_audit_log FOR EACH ROW EXECUTE FUNCTION md_audit_no_delete_guard();

CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
