 
 
export const APPROVED_TASK = 'IDENTITY-B3A-20261117-FIX1';
export const APPROVED_SCHEMA_SHA256 = {
  pg: '8bf08b0d6e0fc9302533e0e726aecb80cc6d413c41977342d50b175c67e1cbf0',
  sqliteRebuild: 'a1d849ea81d8c3a587e065787e32274b1c6f1b9e6803d2e7023611dbac510750',
} as const;

export const MATERIAL_V17_PG_SQL = `-- ============================================================================
-- B3A SCHEMA DRAFT v2（FIX1）— 设计稿，未执行；仅在新建内存库/隔离副本验证
-- 目标 schema 版本：17（候选；当前代码仍为 16）
--
-- 方言：**PostgreSQL 是唯一正式源**。本文件不出现 SQLite 专有写法：
--   * 主键 BIGSERIAL；布尔以外不用 SQLite 扩展；
--   * 逐字比较写 COLLATE "C"（PG 的二进制排序规则），不写 lower()/NOCASE/BINARY；
--   * 触发器一律"plpgsql 守卫函数 + CREATE TRIGGER ... FOR EACH ROW"，
--     与 server/core/db/ddl.ts 的 guardTrigger 契约一致（WHEN 不带列清单）。
--     注：方言层的"未配对触发器"兜底检查是纯文本匹配，注释里不要写
--     "EXECUTE" 紧跟 "FUNCTION" 的字样，否则整份编译会被误判（本轮实测）。
-- SQLite 后端：由方言层反向编译执行；COLLATE "C" → COLLATE BINARY 需要转换器补丁草案
--   （本轮只在控制目录验证，未改正式转换器）。
-- SQLite 不支持 ALTER COLUMN / 给既有表加 CHECK：md_material 的放宽与新增列由
--   MIGRATION-SQLITE-REBUILD.sql 的 12 步重建等价实现；本文件第 1 节对 SQLite 是
--   "由重建代替"，不是被删掉——全部语句的去向见 READY-FOR-T 的 statementRoutes。
--
-- 未执行、未读实际数据库；不得直接在生产库运行。
-- 前置：schema 16 的 md_material / md_category_node / users / md_material_req_line /
--       bom_header / bom_line / documents / md_material_change / md_audit_log 已存在。
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. 稳定身份：扩展 md_material（不新建平行主表）
--    旧 NOT NULL 列**逐列处置**：只有旧对象需要的列放宽为可空，
--    新对象（stable_v1）的必要性由后面的 stable 守卫保证；
--    不放宽 mat_name/mat_spec/status/erp_synced/created_at/updated_at。
-- ---------------------------------------------------------------------------
ALTER TABLE md_material ADD COLUMN plm_no TEXT;
ALTER TABLE md_material ADD COLUMN identity_model TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE md_material ADD COLUMN content_owner TEXT NOT NULL DEFAULT 'legacy_row';
ALTER TABLE md_material ADD COLUMN financial_category INTEGER;
ALTER TABLE md_material ADD COLUMN engineering_type_id TEXT;
ALTER TABLE md_material ADD COLUMN initial_rule_version TEXT;
ALTER TABLE md_material ADD COLUMN initial_rule_digest TEXT;

-- 旧对象专用列：放宽 NOT NULL 并去掉默认值，避免新对象继承假业务值
-- code_prefix：财务大类文本；新对象写 financial_category 的 2–9 投影，10 类待业务确认
ALTER TABLE md_material ALTER COLUMN code_prefix DROP NOT NULL;
-- code_ver：旧料号版本标记（'v2'），新对象不适用
ALTER TABLE md_material ALTER COLUMN code_ver DROP NOT NULL;
ALTER TABLE md_material ALTER COLUMN code_ver DROP DEFAULT;
-- mat_type：旧物料类型；**新对象必须为空**，工程类型走 engineering_type_id
ALTER TABLE md_material ALTER COLUMN mat_type DROP NOT NULL;
-- sup_type / mat_prop：可投影时写旧枚举真实值；「自制+委外」无旧枚举对应，留空
ALTER TABLE md_material ALTER COLUMN sup_type DROP NOT NULL;
ALTER TABLE md_material ALTER COLUMN mat_prop DROP NOT NULL;
-- base_uom：新对象写 revision.unit（真实单位）
ALTER TABLE md_material ALTER COLUMN base_uom DROP NOT NULL;
ALTER TABLE md_material ALTER COLUMN base_uom DROP DEFAULT;
-- ctrl_level：管控等级尚无新模型权威字段；新对象留空，不得用默认 'C' 冒充
ALTER TABLE md_material ALTER COLUMN ctrl_level DROP NOT NULL;
ALTER TABLE md_material ALTER COLUMN ctrl_level DROP DEFAULT;
-- is_key_part：关键件标记尚无新模型权威字段；新对象留空，不得用默认 0 冒充
ALTER TABLE md_material ALTER COLUMN is_key_part DROP NOT NULL;
ALTER TABLE md_material ALTER COLUMN is_key_part DROP DEFAULT;
-- lc_stage：旧生命周期阶段；新对象用 revision.maturity，不写 '研发'
ALTER TABLE md_material ALTER COLUMN lc_stage DROP NOT NULL;
ALTER TABLE md_material ALTER COLUMN lc_stage DROP DEFAULT;

-- 永久号唯一；旧对象可为空（不把旧 mat_code 猜成 PLM 号）
CREATE UNIQUE INDEX uq_md_material_plm_no
  ON md_material(plm_no) WHERE plm_no IS NOT NULL;
-- 旧查重索引以 mat_type 打头，新对象 mat_type 为空会读不到；补一条名称+规格索引
CREATE INDEX idx_material_name_spec ON md_material(mat_name, mat_spec);
CREATE INDEX idx_material_engineering_type ON md_material(engineering_type_id);

-- ---------------------------------------------------------------------------
-- 2. 稳定版本内容：草稿即有 ID，成功发布才赋 A 标签
-- ---------------------------------------------------------------------------
CREATE TABLE md_material_revision (
  id BIGSERIAL PRIMARY KEY,
  material_id INTEGER NOT NULL REFERENCES md_material(id),
  revision_seq INTEGER NOT NULL CHECK (revision_seq > 0),
  revision_label TEXT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','frozen','published','abandoned')),
  maturity TEXT,
  -- 工程类型快照：必须与主身份一致（守卫校验），不允许第二个可编辑类型
  engineering_type_id TEXT NOT NULL
    CHECK (engineering_type_id IN ('T01','T02','T03','T04','T05','T06','T07','T08','T09',
                                   'T10','T11','T12','T13','T14','T15','T16','T17')),
  -- 技术分类快照：node 可空（示例树/夹具不落库），路径文本留证
  category_node_id INTEGER REFERENCES md_category_node(id),
  category_path_text TEXT,
  spec TEXT NOT NULL,
  name_key TEXT NOT NULL COLLATE "C",
  spec_key TEXT NOT NULL COLLATE "C",
  unit TEXT NOT NULL,
  supply TEXT NOT NULL CHECK (supply IN ('外购','自制','委外','自制+委外')),
  financial_category INTEGER NOT NULL CHECK (financial_category BETWEEN 2 AND 10),
  abc TEXT NOT NULL CHECK (abc IN ('A','B','C')),
  price_text TEXT,
  drawing_no TEXT,
  drawing_ver TEXT,
  brand TEXT,
  legacy_code TEXT,
  remark TEXT,
  rule_version TEXT NOT NULL,
  rule_digest TEXT NOT NULL,
  content_digest TEXT,
  frozen_digest TEXT,
  source_revision_id INTEGER REFERENCES md_material_revision(id),
  workflow_instance_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_by TEXT,
  published_at TEXT,
  abandoned_at TEXT,
  lock_version INTEGER NOT NULL DEFAULT 0,

  -- 发布才赋 A 标签；非发布不得有 A 标签/发布时间
  CHECK (
    (status = 'published' AND revision_label IS NOT NULL AND published_at IS NOT NULL)
    OR
    (status <> 'published' AND revision_label IS NULL AND published_at IS NULL)
  ),
  -- frozen/published 必须有冻结摘要
  CHECK (status IN ('draft','abandoned') OR frozen_digest IS NOT NULL),
  -- 成熟度只适用于 3/5/10；新修订初始 T1 也由服务按此判定
  CHECK (maturity IS NULL OR (maturity IN ('T1','T2','T3') AND financial_category IN (3,5,10))),
  -- A 标签：A010–A990、步长 10；A999/A005/A1000 一律拒绝
  CHECK (
    revision_label IS NULL
    OR (
      length(revision_label) = 4
      AND substr(revision_label, 1, 1) = 'A'
      AND CAST(substr(revision_label, 2, 3) AS INTEGER) BETWEEN 10 AND 990
      AND CAST(substr(revision_label, 2, 3) AS INTEGER) % 10 = 0
    )
  ),
  CHECK (length(name_key) > 0 AND length(spec_key) > 0)
);

CREATE UNIQUE INDEX uq_md_revision_seq ON md_material_revision(material_id, revision_seq);
CREATE UNIQUE INDEX uq_md_revision_label
  ON md_material_revision(material_id, revision_label) WHERE revision_label IS NOT NULL;
-- 同一物料同时最多一个草稿
CREATE UNIQUE INDEX uq_md_revision_one_draft
  ON md_material_revision(material_id) WHERE status = 'draft';
-- 一颗料同时最多一个在审冻结版本（退回后回 draft，不长期占两个在途）
CREATE UNIQUE INDEX uq_md_revision_one_frozen
  ON md_material_revision(material_id) WHERE status = 'frozen';
CREATE INDEX idx_md_revision_lookup ON md_material_revision(name_key, spec_key);
CREATE INDEX idx_md_revision_status ON md_material_revision(material_id, status);
CREATE INDEX idx_md_revision_engineering_type ON md_material_revision(engineering_type_id);

-- ---------------------------------------------------------------------------
-- 3. 当前指针（唯一写入者：material 模块）
-- ---------------------------------------------------------------------------
CREATE TABLE md_material_pointer (
  material_id INTEGER PRIMARY KEY REFERENCES md_material(id),
  current_draft_revision_id INTEGER REFERENCES md_material_revision(id),
  current_published_revision_id INTEGER REFERENCES md_material_revision(id),
  current_validation_revision_id INTEGER REFERENCES md_material_revision(id),
  current_production_revision_id INTEGER REFERENCES md_material_revision(id),
  updated_at TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- 4. 稳定身份守卫（md_material）
--    一条规则一个守卫函数：plpgsql 方言层只支持"单 IF + 单 RAISE"，合并会丢规则。
-- ---------------------------------------------------------------------------

-- 4.1 旧对象：nine 个旧必填列必须齐（旧入口继续按旧语义写，不得写半截行）
CREATE OR REPLACE FUNCTION md_material_legacy_required_ins_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.identity_model = 'legacy' AND (
       NEW.code_prefix IS NULL OR NEW.code_ver IS NULL OR NEW.mat_type IS NULL
       OR NEW.sup_type IS NULL OR NEW.mat_prop IS NULL OR NEW.base_uom IS NULL
       OR NEW.ctrl_level IS NULL OR NEW.is_key_part IS NULL OR NEW.lc_stage IS NULL
     ) THEN
    RAISE EXCEPTION 'legacy material requires code_prefix/code_ver/mat_type/sup_type/mat_prop/base_uom/ctrl_level/is_key_part/lc_stage';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_material_legacy_required_ins ON md_material;
CREATE TRIGGER md_material_legacy_required_ins BEFORE INSERT ON md_material FOR EACH ROW EXECUTE FUNCTION md_material_legacy_required_ins_guard();

CREATE OR REPLACE FUNCTION md_material_legacy_required_upd_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.identity_model = 'legacy' AND (
       NEW.code_prefix IS NULL OR NEW.code_ver IS NULL OR NEW.mat_type IS NULL
       OR NEW.sup_type IS NULL OR NEW.mat_prop IS NULL OR NEW.base_uom IS NULL
       OR NEW.ctrl_level IS NULL OR NEW.is_key_part IS NULL OR NEW.lc_stage IS NULL
     ) THEN
    RAISE EXCEPTION 'legacy material requires code_prefix/code_ver/mat_type/sup_type/mat_prop/base_uom/ctrl_level/is_key_part/lc_stage';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_material_legacy_required_upd ON md_material;
CREATE TRIGGER md_material_legacy_required_upd BEFORE UPDATE ON md_material FOR EACH ROW EXECUTE FUNCTION md_material_legacy_required_upd_guard();

-- 4.2 新对象：永久号/财务类别/工程类型/内容归属必须齐
CREATE OR REPLACE FUNCTION md_material_stable_required_ins_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.identity_model = 'stable_v1' AND (
       NEW.plm_no IS NULL OR NEW.financial_category IS NULL
       OR NEW.engineering_type_id IS NULL OR NEW.content_owner <> 'revision'
     ) THEN
    RAISE EXCEPTION 'stable material requires plm_no/financial_category/engineering_type_id/revision ownership';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_material_stable_required_ins ON md_material;
CREATE TRIGGER md_material_stable_required_ins BEFORE INSERT ON md_material FOR EACH ROW EXECUTE FUNCTION md_material_stable_required_ins_guard();

CREATE OR REPLACE FUNCTION md_material_stable_required_upd_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.identity_model = 'stable_v1' AND (
       NEW.plm_no IS NULL OR NEW.financial_category IS NULL
       OR NEW.engineering_type_id IS NULL OR NEW.content_owner <> 'revision'
     ) THEN
    RAISE EXCEPTION 'stable material requires plm_no/financial_category/engineering_type_id/revision ownership';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_material_stable_required_upd ON md_material;
CREATE TRIGGER md_material_stable_required_upd BEFORE UPDATE ON md_material FOR EACH ROW EXECUTE FUNCTION md_material_stable_required_upd_guard();

-- 4.3 新对象禁止写旧类型/旧料号列（旧 mat_type 不得混入 T01–T17，也不得再占 mat_code）
CREATE OR REPLACE FUNCTION md_material_stable_no_legacy_cols_ins_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.identity_model = 'stable_v1' AND (NEW.mat_type IS NOT NULL OR NEW.mat_code IS NOT NULL) THEN
    RAISE EXCEPTION 'stable material must not write legacy mat_type or mat_code';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_material_stable_no_legacy_cols_ins ON md_material;
CREATE TRIGGER md_material_stable_no_legacy_cols_ins BEFORE INSERT ON md_material FOR EACH ROW EXECUTE FUNCTION md_material_stable_no_legacy_cols_ins_guard();

CREATE OR REPLACE FUNCTION md_material_stable_no_legacy_cols_upd_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.identity_model = 'stable_v1' AND (NEW.mat_type IS NOT NULL OR NEW.mat_code IS NOT NULL) THEN
    RAISE EXCEPTION 'stable material must not write legacy mat_type or mat_code';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_material_stable_no_legacy_cols_upd ON md_material;
CREATE TRIGGER md_material_stable_no_legacy_cols_upd BEFORE UPDATE ON md_material FOR EACH ROW EXECUTE FUNCTION md_material_stable_no_legacy_cols_upd_guard();

-- 4.4 身份模型不可回退（stable → legacy、revision → legacy_row 都禁止）
CREATE OR REPLACE FUNCTION md_material_identity_no_downgrade_guard() RETURNS TRIGGER AS $$
BEGIN
  IF (OLD.identity_model = 'stable_v1' AND COALESCE(NEW.identity_model,'') <> 'stable_v1')
     OR (OLD.content_owner = 'revision' AND COALESCE(NEW.content_owner,'') <> 'revision') THEN
    RAISE EXCEPTION 'material identity model is monotonic';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_material_identity_no_downgrade ON md_material;
CREATE TRIGGER md_material_identity_no_downgrade BEFORE UPDATE ON md_material FOR EACH ROW EXECUTE FUNCTION md_material_identity_no_downgrade_guard();

-- 4.5 身份域：模型/归属配对、财务类别 1–10（新对象 2–10）、工程类型 17 选 1
CREATE OR REPLACE FUNCTION md_material_identity_domain_ins_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.identity_model NOT IN ('legacy','stable_v1')
     OR NEW.content_owner NOT IN ('legacy_row','revision')
     OR (NEW.identity_model = 'legacy' AND NEW.content_owner <> 'legacy_row')
     OR (NEW.identity_model = 'stable_v1' AND NEW.content_owner <> 'revision')
     OR (NEW.financial_category IS NOT NULL AND (NEW.financial_category < 1 OR NEW.financial_category > 10))
     OR (NEW.identity_model = 'stable_v1' AND NEW.financial_category = 1)
     OR (NEW.engineering_type_id IS NOT NULL AND NEW.engineering_type_id NOT IN
         ('T01','T02','T03','T04','T05','T06','T07','T08','T09','T10','T11','T12','T13','T14','T15','T16','T17')) THEN
    RAISE EXCEPTION 'invalid material identity domain';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_material_identity_domain_ins ON md_material;
CREATE TRIGGER md_material_identity_domain_ins BEFORE INSERT ON md_material FOR EACH ROW EXECUTE FUNCTION md_material_identity_domain_ins_guard();

CREATE OR REPLACE FUNCTION md_material_identity_domain_upd_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.identity_model NOT IN ('legacy','stable_v1')
     OR NEW.content_owner NOT IN ('legacy_row','revision')
     OR (NEW.identity_model = 'legacy' AND NEW.content_owner <> 'legacy_row')
     OR (NEW.identity_model = 'stable_v1' AND NEW.content_owner <> 'revision')
     OR (NEW.financial_category IS NOT NULL AND (NEW.financial_category < 1 OR NEW.financial_category > 10))
     OR (NEW.identity_model = 'stable_v1' AND NEW.financial_category = 1)
     OR (NEW.engineering_type_id IS NOT NULL AND NEW.engineering_type_id NOT IN
         ('T01','T02','T03','T04','T05','T06','T07','T08','T09','T10','T11','T12','T13','T14','T15','T16','T17')) THEN
    RAISE EXCEPTION 'invalid material identity domain';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_material_identity_domain_upd ON md_material;
CREATE TRIGGER md_material_identity_domain_upd BEFORE UPDATE ON md_material FOR EACH ROW EXECUTE FUNCTION md_material_identity_domain_upd_guard();

-- 4.6 永久号不可改、不可清空（逻辑删除不回收编号）
CREATE OR REPLACE FUNCTION md_material_plm_no_immutable_guard() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.plm_no IS NOT NULL AND COALESCE(NEW.plm_no,'') <> OLD.plm_no THEN
    RAISE EXCEPTION 'plm_no is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_material_plm_no_immutable ON md_material;
CREATE TRIGGER md_material_plm_no_immutable BEFORE UPDATE ON md_material FOR EACH ROW EXECUTE FUNCTION md_material_plm_no_immutable_guard();

-- 4.7 名称：首次发布前且草稿可编辑时可改；一旦存在 frozen/published 版本即禁止
CREATE OR REPLACE FUNCTION md_material_name_immutable_guard() RETURNS TRIGGER AS $$
BEGIN
  IF COALESCE(NEW.mat_name,'') <> COALESCE(OLD.mat_name,'') AND EXISTS (
       SELECT 1 FROM md_material_revision r
        WHERE r.material_id = OLD.id AND r.status IN ('frozen','published')
     ) THEN
    RAISE EXCEPTION 'material name is immutable after freeze or publish';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_material_name_immutable ON md_material;
CREATE TRIGGER md_material_name_immutable BEFORE UPDATE ON md_material FOR EACH ROW EXECUTE FUNCTION md_material_name_immutable_guard();

-- 4.8 工程类型：有任一版本后不可改（首次建料前可改）
CREATE OR REPLACE FUNCTION md_material_engineering_type_immutable_guard() RETURNS TRIGGER AS $$
BEGIN
  IF COALESCE(NEW.engineering_type_id,'') <> COALESCE(OLD.engineering_type_id,'') AND EXISTS (
       SELECT 1 FROM md_material_revision r WHERE r.material_id = OLD.id
     ) THEN
    RAISE EXCEPTION 'engineering type is immutable after first revision';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_material_engineering_type_immutable ON md_material;
CREATE TRIGGER md_material_engineering_type_immutable BEFORE UPDATE ON md_material FOR EACH ROW EXECUTE FUNCTION md_material_engineering_type_immutable_guard();

-- 4.9 财务类别：首次发布前可在允许范围改选；有 frozen/published 版本后不可改
CREATE OR REPLACE FUNCTION md_material_financial_category_immutable_guard() RETURNS TRIGGER AS $$
BEGIN
  IF COALESCE(NEW.financial_category,-1) <> COALESCE(OLD.financial_category,-1) AND EXISTS (
       SELECT 1 FROM md_material_revision r
        WHERE r.material_id = OLD.id AND r.status IN ('frozen','published')
     ) THEN
    RAISE EXCEPTION 'financial category is immutable after freeze or publish';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_material_financial_category_immutable ON md_material;
CREATE TRIGGER md_material_financial_category_immutable BEFORE UPDATE ON md_material FOR EACH ROW EXECUTE FUNCTION md_material_financial_category_immutable_guard();

-- ---------------------------------------------------------------------------
-- 5. 版本守卫（md_material_revision）
-- ---------------------------------------------------------------------------

-- 5.1 状态机：draft→frozen→published；frozen 可退回 draft；draft→abandoned 为终态
CREATE OR REPLACE FUNCTION md_revision_status_transition_guard() RETURNS TRIGGER AS $$
BEGIN
  IF (OLD.status = 'published' AND NEW.status <> 'published')
     OR (OLD.status = 'abandoned' AND NEW.status <> 'abandoned')
     OR (OLD.status = 'draft' AND NEW.status NOT IN ('draft','frozen','abandoned'))
     OR (OLD.status = 'frozen' AND NEW.status NOT IN ('frozen','draft','published')) THEN
    RAISE EXCEPTION 'illegal revision status transition';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_revision_status_transition ON md_material_revision;
CREATE TRIGGER md_revision_status_transition BEFORE UPDATE ON md_material_revision FOR EACH ROW EXECUTE FUNCTION md_revision_status_transition_guard();

-- 5.2 内容冻结：frozen/published 的技术内容不可改（含工程类型与财务类别快照）
CREATE OR REPLACE FUNCTION md_revision_content_frozen_guard() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.status IN ('frozen','published') AND (
       COALESCE(NEW.spec,'') <> COALESCE(OLD.spec,'')
       OR COALESCE(NEW.name_key,'') <> COALESCE(OLD.name_key,'')
       OR COALESCE(NEW.spec_key,'') <> COALESCE(OLD.spec_key,'')
       OR COALESCE(NEW.unit,'') <> COALESCE(OLD.unit,'')
       OR COALESCE(NEW.supply,'') <> COALESCE(OLD.supply,'')
       OR COALESCE(NEW.financial_category,-1) <> COALESCE(OLD.financial_category,-1)
       OR COALESCE(NEW.engineering_type_id,'') <> COALESCE(OLD.engineering_type_id,'')
       OR COALESCE(NEW.abc,'') <> COALESCE(OLD.abc,'')
       OR COALESCE(NEW.price_text,'') <> COALESCE(OLD.price_text,'')
       OR COALESCE(NEW.drawing_no,'') <> COALESCE(OLD.drawing_no,'')
       OR COALESCE(NEW.drawing_ver,'') <> COALESCE(OLD.drawing_ver,'')
       OR COALESCE(NEW.brand,'') <> COALESCE(OLD.brand,'')
       OR COALESCE(NEW.legacy_code,'') <> COALESCE(OLD.legacy_code,'')
       OR COALESCE(NEW.remark,'') <> COALESCE(OLD.remark,'')
       OR COALESCE(NEW.category_node_id,-1) <> COALESCE(OLD.category_node_id,-1)
       OR COALESCE(NEW.category_path_text,'') <> COALESCE(OLD.category_path_text,'')
       OR COALESCE(NEW.content_digest,'') <> COALESCE(OLD.content_digest,'')
     ) THEN
    RAISE EXCEPTION 'frozen or published revision content is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_revision_content_frozen ON md_material_revision;
CREATE TRIGGER md_revision_content_frozen BEFORE UPDATE ON md_material_revision FOR EACH ROW EXECUTE FUNCTION md_revision_content_frozen_guard();

-- 5.3 A 标签、material_id 不可变
CREATE OR REPLACE FUNCTION md_revision_label_immutable_guard() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.revision_label IS NOT NULL AND COALESCE(NEW.revision_label,'') <> OLD.revision_label THEN
    RAISE EXCEPTION 'revision_label is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_revision_label_immutable ON md_material_revision;
CREATE TRIGGER md_revision_label_immutable BEFORE UPDATE ON md_material_revision FOR EACH ROW EXECUTE FUNCTION md_revision_label_immutable_guard();

CREATE OR REPLACE FUNCTION md_revision_material_immutable_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.material_id <> OLD.material_id THEN
    RAISE EXCEPTION 'revision material_id is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_revision_material_immutable ON md_material_revision;
CREATE TRIGGER md_revision_material_immutable BEFORE UPDATE ON md_material_revision FOR EACH ROW EXECUTE FUNCTION md_revision_material_immutable_guard();

-- 5.4 成熟度只升不降（T1→T2→T3；同值重写允许）
CREATE OR REPLACE FUNCTION md_revision_maturity_monotonic_guard() RETURNS TRIGGER AS $$
BEGIN
  IF (OLD.maturity = 'T3' AND COALESCE(NEW.maturity,'') <> 'T3')
     OR (OLD.maturity = 'T2' AND COALESCE(NEW.maturity,'') NOT IN ('T2','T3'))
     OR (OLD.maturity = 'T1' AND COALESCE(NEW.maturity,'') NOT IN ('T1','T2','T3')) THEN
    RAISE EXCEPTION 'revision maturity must not decrease';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_revision_maturity_monotonic ON md_material_revision;
CREATE TRIGGER md_revision_maturity_monotonic BEFORE UPDATE ON md_material_revision FOR EACH ROW EXECUTE FUNCTION md_revision_maturity_monotonic_guard();

-- 5.5 工程类型快照必须等于主身份（不能产生第二个可编辑类型）
CREATE OR REPLACE FUNCTION md_revision_engineering_type_match_ins_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM md_material m
        WHERE m.id = NEW.material_id AND m.engineering_type_id = NEW.engineering_type_id
     ) THEN
    RAISE EXCEPTION 'revision engineering type must match material identity';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_revision_engineering_type_match_ins ON md_material_revision;
CREATE TRIGGER md_revision_engineering_type_match_ins BEFORE INSERT ON md_material_revision FOR EACH ROW EXECUTE FUNCTION md_revision_engineering_type_match_ins_guard();

CREATE OR REPLACE FUNCTION md_revision_engineering_type_match_upd_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM md_material m
        WHERE m.id = NEW.material_id AND m.engineering_type_id = NEW.engineering_type_id
     ) THEN
    RAISE EXCEPTION 'revision engineering type must match material identity';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_revision_engineering_type_match_upd ON md_material_revision;
CREATE TRIGGER md_revision_engineering_type_match_upd BEFORE UPDATE ON md_material_revision FOR EACH ROW EXECUTE FUNCTION md_revision_engineering_type_match_upd_guard();

-- 5.6 财务类别快照必须等于主身份
CREATE OR REPLACE FUNCTION md_revision_financial_category_match_ins_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM md_material m
        WHERE m.id = NEW.material_id AND m.financial_category = NEW.financial_category
     ) THEN
    RAISE EXCEPTION 'revision financial category must match material identity';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_revision_financial_category_match_ins ON md_material_revision;
CREATE TRIGGER md_revision_financial_category_match_ins BEFORE INSERT ON md_material_revision FOR EACH ROW EXECUTE FUNCTION md_revision_financial_category_match_ins_guard();

CREATE OR REPLACE FUNCTION md_revision_financial_category_match_upd_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM md_material m
        WHERE m.id = NEW.material_id AND m.financial_category = NEW.financial_category
     ) THEN
    RAISE EXCEPTION 'revision financial category must match material identity';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_revision_financial_category_match_upd ON md_material_revision;
CREATE TRIGGER md_revision_financial_category_match_upd BEFORE UPDATE ON md_material_revision FOR EACH ROW EXECUTE FUNCTION md_revision_financial_category_match_upd_guard();

-- ---------------------------------------------------------------------------
-- 6. 指针守卫：四个指针都必须指向同一物料的版本
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION md_pointer_same_material_ins_guard() RETURNS TRIGGER AS $$
BEGIN
  IF (NEW.current_draft_revision_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM md_material_revision r WHERE r.id = NEW.current_draft_revision_id AND r.material_id = NEW.material_id))
     OR (NEW.current_published_revision_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM md_material_revision r WHERE r.id = NEW.current_published_revision_id AND r.material_id = NEW.material_id))
     OR (NEW.current_validation_revision_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM md_material_revision r WHERE r.id = NEW.current_validation_revision_id AND r.material_id = NEW.material_id))
     OR (NEW.current_production_revision_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM md_material_revision r WHERE r.id = NEW.current_production_revision_id AND r.material_id = NEW.material_id)) THEN
    RAISE EXCEPTION 'pointer revision belongs to another material';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_pointer_same_material_ins ON md_material_pointer;
CREATE TRIGGER md_pointer_same_material_ins BEFORE INSERT ON md_material_pointer FOR EACH ROW EXECUTE FUNCTION md_pointer_same_material_ins_guard();

CREATE OR REPLACE FUNCTION md_pointer_same_material_upd_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.material_id <> OLD.material_id
     OR (NEW.current_draft_revision_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM md_material_revision r WHERE r.id = NEW.current_draft_revision_id AND r.material_id = NEW.material_id))
     OR (NEW.current_published_revision_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM md_material_revision r WHERE r.id = NEW.current_published_revision_id AND r.material_id = NEW.material_id))
     OR (NEW.current_validation_revision_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM md_material_revision r WHERE r.id = NEW.current_validation_revision_id AND r.material_id = NEW.material_id))
     OR (NEW.current_production_revision_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM md_material_revision r WHERE r.id = NEW.current_production_revision_id AND r.material_id = NEW.material_id)) THEN
    RAISE EXCEPTION 'pointer revision belongs to another material';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_pointer_same_material_upd ON md_material_pointer;
CREATE TRIGGER md_pointer_same_material_upd BEFORE UPDATE ON md_material_pointer FOR EACH ROW EXECUTE FUNCTION md_pointer_same_material_upd_guard();

-- ---------------------------------------------------------------------------
-- 7. 通用只读投影：已发布优先；从未发布取唯一草稿；都没有则明确 none
--    生产/验证用途不得用此视图选版本，必须走对应指针/绑定（服务契约约束）
-- ---------------------------------------------------------------------------
CREATE VIEW v_md_material_stable_projection AS
SELECT
  m.id AS material_id,
  m.plm_no AS plm_no,
  m.engineering_type_id AS engineering_type_id,
  COALESCE(p.current_published_revision_id, p.current_draft_revision_id) AS projection_revision_id,
  CASE
    WHEN p.current_published_revision_id IS NOT NULL THEN 'published'
    WHEN p.current_draft_revision_id IS NOT NULL THEN 'draft'
    ELSE 'none'
  END AS projection_state,
  COALESCE(rp.spec, rd.spec) AS spec,
  COALESCE(rp.name_key, rd.name_key) AS name_key,
  COALESCE(rp.spec_key, rd.spec_key) AS spec_key,
  COALESCE(rp.unit, rd.unit) AS unit,
  COALESCE(rp.supply, rd.supply) AS supply,
  COALESCE(rp.abc, rd.abc) AS abc,
  COALESCE(rp.price_text, rd.price_text) AS price_text,
  COALESCE(rp.revision_label, rd.revision_label) AS revision_label
FROM md_material m
LEFT JOIN md_material_pointer p ON p.material_id = m.id
LEFT JOIN md_material_revision rp ON rp.id = p.current_published_revision_id
LEFT JOIN md_material_revision rd ON rd.id = p.current_draft_revision_id
WHERE m.identity_model = 'stable_v1' AND m.deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- 8. 独立 PLM 号池与预留（T14/T15/T16 共 T 池）
-- ---------------------------------------------------------------------------
CREATE TABLE md_plm_code_pool (
  pool_key TEXT PRIMARY KEY,
  digits INTEGER NOT NULL CHECK (digits BETWEEN 1 AND 12),
  next_value INTEGER NOT NULL CHECK (next_value >= 1),
  updated_at TEXT NOT NULL
);

CREATE TABLE md_plm_code_reservation (
  id BIGSERIAL PRIMARY KEY,
  pool_key TEXT NOT NULL REFERENCES md_plm_code_pool(pool_key),
  reserved_code TEXT NOT NULL UNIQUE,
  operation_key TEXT NOT NULL,
  requested_by INTEGER NOT NULL REFERENCES users(id),
  request_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved','consumed','void')),
  material_id INTEGER REFERENCES md_material(id),
  revision_id INTEGER REFERENCES md_material_revision(id),
  batch_key TEXT,
  reserved_at TEXT NOT NULL,
  consumed_at TEXT,
  voided_at TEXT,
  void_reason TEXT,
  UNIQUE (requested_by, operation_key),
  -- 一料一号：consumed 必须有料/版本/消费时间；reserved/void 不得预占归属
  CHECK (
    (status = 'consumed' AND material_id IS NOT NULL AND revision_id IS NOT NULL AND consumed_at IS NOT NULL)
    OR (status IN ('reserved','void') AND material_id IS NULL AND revision_id IS NULL AND consumed_at IS NULL)
  ),
  CHECK (status <> 'void' OR voided_at IS NOT NULL),
  CHECK (length(request_digest) > 0)
);
-- 同一物料最多消费一个号（账本层面的一料一号）
CREATE UNIQUE INDEX uq_md_reservation_consumed_material
  ON md_plm_code_reservation(material_id) WHERE status = 'consumed';
CREATE INDEX idx_md_reservation_batch ON md_plm_code_reservation(batch_key);
CREATE INDEX idx_md_reservation_operation ON md_plm_code_reservation(requested_by, operation_key);

-- 池流水只增不减
CREATE OR REPLACE FUNCTION md_pool_next_value_monotonic_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.next_value < OLD.next_value THEN
    RAISE EXCEPTION 'pool next_value must not decrease';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_pool_next_value_monotonic ON md_plm_code_pool;
CREATE TRIGGER md_pool_next_value_monotonic BEFORE UPDATE ON md_plm_code_pool FOR EACH ROW EXECUTE FUNCTION md_pool_next_value_monotonic_guard();

-- 预留号必须与池前缀/位数一致（不能把 T 号记在 P 池下）
CREATE OR REPLACE FUNCTION md_reservation_code_shape_ins_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM md_plm_code_pool p
        WHERE p.pool_key = NEW.pool_key
          AND substr(NEW.reserved_code, 1, length(p.pool_key)) = p.pool_key
          AND length(NEW.reserved_code) = length(p.pool_key) + p.digits
     ) THEN
    RAISE EXCEPTION 'reserved_code does not match pool prefix or digits';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_reservation_code_shape_ins ON md_plm_code_reservation;
CREATE TRIGGER md_reservation_code_shape_ins BEFORE INSERT ON md_plm_code_reservation FOR EACH ROW EXECUTE FUNCTION md_reservation_code_shape_ins_guard();

CREATE OR REPLACE FUNCTION md_reservation_code_shape_upd_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM md_plm_code_pool p
        WHERE p.pool_key = NEW.pool_key
          AND substr(NEW.reserved_code, 1, length(p.pool_key)) = p.pool_key
          AND length(NEW.reserved_code) = length(p.pool_key) + p.digits
     ) THEN
    RAISE EXCEPTION 'reserved_code does not match pool prefix or digits';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_reservation_code_shape_upd ON md_plm_code_reservation;
CREATE TRIGGER md_reservation_code_shape_upd BEFORE UPDATE ON md_plm_code_reservation FOR EACH ROW EXECUTE FUNCTION md_reservation_code_shape_upd_guard();

-- 消费时：料的 plm_no 必须等于本预留号；版本必须属于该料
CREATE OR REPLACE FUNCTION md_reservation_consumed_target_ins_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.status = 'consumed' AND (
       NOT EXISTS (SELECT 1 FROM md_material m WHERE m.id = NEW.material_id AND m.plm_no = NEW.reserved_code)
       OR NOT EXISTS (SELECT 1 FROM md_material_revision r WHERE r.id = NEW.revision_id AND r.material_id = NEW.material_id)
     ) THEN
    RAISE EXCEPTION 'consumed reservation must match material plm_no and revision ownership';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_reservation_consumed_target_ins ON md_plm_code_reservation;
CREATE TRIGGER md_reservation_consumed_target_ins BEFORE INSERT ON md_plm_code_reservation FOR EACH ROW EXECUTE FUNCTION md_reservation_consumed_target_ins_guard();

CREATE OR REPLACE FUNCTION md_reservation_consumed_target_upd_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.status = 'consumed' AND (
       NOT EXISTS (SELECT 1 FROM md_material m WHERE m.id = NEW.material_id AND m.plm_no = NEW.reserved_code)
       OR NOT EXISTS (SELECT 1 FROM md_material_revision r WHERE r.id = NEW.revision_id AND r.material_id = NEW.material_id)
     ) THEN
    RAISE EXCEPTION 'consumed reservation must match material plm_no and revision ownership';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_reservation_consumed_target_upd ON md_plm_code_reservation;
CREATE TRIGGER md_reservation_consumed_target_upd BEFORE UPDATE ON md_plm_code_reservation FOR EACH ROW EXECUTE FUNCTION md_reservation_consumed_target_upd_guard();

-- 已消费的预留是不可变账本：不能改归属、号、池，也不能退回 reserved
CREATE OR REPLACE FUNCTION md_reservation_consumed_immutable_guard() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.status = 'consumed' AND (
       NEW.status <> 'consumed'
       OR COALESCE(NEW.material_id,-1) <> COALESCE(OLD.material_id,-1)
       OR COALESCE(NEW.revision_id,-1) <> COALESCE(OLD.revision_id,-1)
       OR COALESCE(NEW.reserved_code,'') <> COALESCE(OLD.reserved_code,'')
       OR COALESCE(NEW.pool_key,'') <> COALESCE(OLD.pool_key,'')
     ) THEN
    RAISE EXCEPTION 'consumed reservation is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_reservation_consumed_immutable ON md_plm_code_reservation;
CREATE TRIGGER md_reservation_consumed_immutable BEFORE UPDATE ON md_plm_code_reservation FOR EACH ROW EXECUTE FUNCTION md_reservation_consumed_immutable_guard();

-- ---------------------------------------------------------------------------
-- 9. 名称+规格历史占用（逐字比较；区分草稿/冻结/已发布/放弃的引用）
-- ---------------------------------------------------------------------------
CREATE TABLE md_material_occupancy (
  id BIGSERIAL PRIMARY KEY,
  material_id INTEGER NOT NULL REFERENCES md_material(id),
  name_key TEXT NOT NULL COLLATE "C",
  spec_key TEXT NOT NULL COLLATE "C",
  state TEXT NOT NULL CHECK (state IN ('active','released','legacy_conflict')),
  source TEXT NOT NULL CHECK (source IN ('legacy_current','revision','legacy_conversion')),
  first_revision_id INTEGER REFERENCES md_material_revision(id),
  last_revision_id INTEGER REFERENCES md_material_revision(id),
  created_at TEXT NOT NULL,
  released_at TEXT,
  release_reason TEXT,
  -- legacy_conflict 的人工处理留痕（S-5）：只允许 released，不允许直接 active
  resolved_at TEXT,
  resolved_by TEXT,
  resolution TEXT,
  CHECK (length(name_key) > 0 AND length(spec_key) > 0),
  CHECK (state <> 'active' OR released_at IS NULL),
  CHECK (state <> 'released' OR released_at IS NOT NULL),
  -- 由版本产生的 active 占用必须至少有一个首次引用版本
  CHECK (state <> 'active' OR source = 'legacy_current' OR first_revision_id IS NOT NULL)
);
CREATE UNIQUE INDEX uq_md_occupancy_active
  ON md_material_occupancy(name_key, spec_key) WHERE state = 'active';
CREATE INDEX idx_md_occupancy_lookup ON md_material_occupancy(name_key, spec_key, state);
CREATE INDEX idx_md_occupancy_material ON md_material_occupancy(material_id, state);

-- 9.1 active（非 legacy_current）必须有活引用：唯一有效草稿/冻结/已发布
CREATE OR REPLACE FUNCTION md_occupancy_active_needs_reference_ins_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.state = 'active' AND NEW.source <> 'legacy_current' AND NOT EXISTS (
       SELECT 1 FROM md_material_revision r
        WHERE r.material_id = NEW.material_id AND r.name_key = NEW.name_key
          AND r.spec_key = NEW.spec_key AND r.status IN ('draft','frozen','published')
     ) THEN
    RAISE EXCEPTION 'active occupancy requires a live revision reference';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_occupancy_active_needs_reference_ins ON md_material_occupancy;
CREATE TRIGGER md_occupancy_active_needs_reference_ins BEFORE INSERT ON md_material_occupancy FOR EACH ROW EXECUTE FUNCTION md_occupancy_active_needs_reference_ins_guard();

CREATE OR REPLACE FUNCTION md_occupancy_active_needs_reference_upd_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.state = 'active' AND NEW.source <> 'legacy_current' AND NOT EXISTS (
       SELECT 1 FROM md_material_revision r
        WHERE r.material_id = NEW.material_id AND r.name_key = NEW.name_key
          AND r.spec_key = NEW.spec_key AND r.status IN ('draft','frozen','published')
     ) THEN
    RAISE EXCEPTION 'active occupancy requires a live revision reference';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_occupancy_active_needs_reference_upd ON md_material_occupancy;
CREATE TRIGGER md_occupancy_active_needs_reference_upd BEFORE UPDATE ON md_material_occupancy FOR EACH ROW EXECUTE FUNCTION md_occupancy_active_needs_reference_upd_guard();

-- 9.2 释放条件：只有最后一个仍需占用的引用消失才允许 released（abandoned 不占）
CREATE OR REPLACE FUNCTION md_occupancy_release_needs_no_reference_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.state = 'released' AND EXISTS (
       SELECT 1 FROM md_material_revision r
        WHERE r.material_id = NEW.material_id AND r.name_key = NEW.name_key
          AND r.spec_key = NEW.spec_key AND r.status IN ('draft','frozen','published')
     ) THEN
    RAISE EXCEPTION 'occupancy is still referenced by draft/frozen/published revision';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_occupancy_release_needs_no_reference ON md_material_occupancy;
CREATE TRIGGER md_occupancy_release_needs_no_reference BEFORE UPDATE ON md_material_occupancy FOR EACH ROW EXECUTE FUNCTION md_occupancy_release_needs_no_reference_guard();

-- 9.3 冲突键不可被新料抢占（legacy_conflict 只能人工置 released，不能置 active）
CREATE OR REPLACE FUNCTION md_occupancy_conflict_not_takeable_ins_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.state = 'active' AND EXISTS (
       SELECT 1 FROM md_material_occupancy o
        WHERE o.name_key = NEW.name_key AND o.spec_key = NEW.spec_key
          AND o.state = 'legacy_conflict'
     ) THEN
    RAISE EXCEPTION 'occupancy key is in legacy conflict; resolve before reuse';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_occupancy_conflict_not_takeable_ins ON md_material_occupancy;
CREATE TRIGGER md_occupancy_conflict_not_takeable_ins BEFORE INSERT ON md_material_occupancy FOR EACH ROW EXECUTE FUNCTION md_occupancy_conflict_not_takeable_ins_guard();

CREATE OR REPLACE FUNCTION md_occupancy_conflict_not_takeable_upd_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.state = 'active' AND EXISTS (
       SELECT 1 FROM md_material_occupancy o
        WHERE o.id <> NEW.id AND o.name_key = NEW.name_key AND o.spec_key = NEW.spec_key
          AND o.state = 'legacy_conflict'
     ) THEN
    RAISE EXCEPTION 'occupancy key is in legacy conflict; resolve before reuse';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_occupancy_conflict_not_takeable_upd ON md_material_occupancy;
CREATE TRIGGER md_occupancy_conflict_not_takeable_upd BEFORE UPDATE ON md_material_occupancy FOR EACH ROW EXECUTE FUNCTION md_occupancy_conflict_not_takeable_upd_guard();

-- 9.4 占用身份不可改；released 不可复活；冲突不可直接置 active
CREATE OR REPLACE FUNCTION md_occupancy_identity_immutable_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.material_id <> OLD.material_id
     OR COALESCE(NEW.name_key,'') <> COALESCE(OLD.name_key,'')
     OR COALESCE(NEW.spec_key,'') <> COALESCE(OLD.spec_key,'')
     OR (OLD.state = 'released' AND NEW.state <> 'released')
     OR (OLD.state = 'legacy_conflict' AND NEW.state = 'active') THEN
    RAISE EXCEPTION 'occupancy identity is immutable and released/conflict states are terminal';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_occupancy_identity_immutable ON md_material_occupancy;
CREATE TRIGGER md_occupancy_identity_immutable BEFORE UPDATE ON md_material_occupancy FOR EACH ROW EXECUTE FUNCTION md_occupancy_identity_immutable_guard();

-- ---------------------------------------------------------------------------
-- 10. ERP 身份、用途绑定与任务（结构设计；本轮不实现流程）
-- ---------------------------------------------------------------------------
CREATE TABLE md_erp_identity (
  id BIGSERIAL PRIMARY KEY,
  material_id INTEGER NOT NULL REFERENCES md_material(id),
  erp_code TEXT NOT NULL UNIQUE,
  financial_category INTEGER NOT NULL CHECK (financial_category BETWEEN 1 AND 10),
  status TEXT NOT NULL CHECK (status IN ('active','disabled','unknown')),
  source TEXT NOT NULL CHECK (source IN ('manual_excel','api','legacy')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_md_erp_identity_material ON md_erp_identity(material_id);

CREATE TABLE md_erp_binding (
  id BIGSERIAL PRIMARY KEY,
  erp_identity_id INTEGER NOT NULL REFERENCES md_erp_identity(id),
  material_id INTEGER NOT NULL REFERENCES md_material(id),
  revision_id INTEGER NOT NULL REFERENCES md_material_revision(id),
  purpose TEXT NOT NULL CHECK (purpose IN ('validation','production','legacy')),
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  status TEXT NOT NULL CHECK (status IN ('current','history','unknown')),
  evidence_ref TEXT,
  workflow_instance_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (status <> 'current' OR valid_to IS NULL),
  CHECK (valid_to IS NULL OR valid_to > valid_from)
);
CREATE UNIQUE INDEX uq_md_erp_binding_current_code
  ON md_erp_binding(erp_identity_id) WHERE status = 'current' AND valid_to IS NULL;
CREATE UNIQUE INDEX uq_md_erp_binding_current_purpose
  ON md_erp_binding(material_id, purpose)
  WHERE status = 'current' AND valid_to IS NULL AND purpose IN ('validation','production');
CREATE INDEX idx_md_erp_binding_revision ON md_erp_binding(revision_id);

-- 绑定的版本必须属于该物料（不能把 A 料的版本绑到 B 料）
CREATE OR REPLACE FUNCTION md_erp_binding_revision_owner_ins_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM md_material_revision r
        WHERE r.id = NEW.revision_id AND r.material_id = NEW.material_id
     ) THEN
    RAISE EXCEPTION 'erp binding revision belongs to another material';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_erp_binding_revision_owner_ins ON md_erp_binding;
CREATE TRIGGER md_erp_binding_revision_owner_ins BEFORE INSERT ON md_erp_binding FOR EACH ROW EXECUTE FUNCTION md_erp_binding_revision_owner_ins_guard();

CREATE OR REPLACE FUNCTION md_erp_binding_revision_owner_upd_guard() RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM md_material_revision r
        WHERE r.id = NEW.revision_id AND r.material_id = NEW.material_id
     ) THEN
    RAISE EXCEPTION 'erp binding revision belongs to another material';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS md_erp_binding_revision_owner_upd ON md_erp_binding;
CREATE TRIGGER md_erp_binding_revision_owner_upd BEFORE UPDATE ON md_erp_binding FOR EACH ROW EXECUTE FUNCTION md_erp_binding_revision_owner_upd_guard();

-- ERP 工作区任务（结构设计；本轮不实现领取/发送/回执）
CREATE TABLE md_erp_task (
  id BIGSERIAL PRIMARY KEY,
  task_type TEXT NOT NULL CHECK (task_type IN ('create','rebind','update','disable')),
  material_id INTEGER NOT NULL REFERENCES md_material(id),
  revision_id INTEGER NOT NULL REFERENCES md_material_revision(id),
  erp_identity_id INTEGER REFERENCES md_erp_identity(id),
  batch_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending','claimed','sent','confirmed','unknown','failed')),
  claimed_by INTEGER REFERENCES users(id),
  claimed_at TEXT,
  lease_until TEXT,
  request_digest TEXT NOT NULL,
  result_code TEXT,
  result_detail TEXT,
  evidence_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (status <> 'claimed' OR claimed_by IS NOT NULL),
  CHECK (length(request_digest) > 0)
);
CREATE INDEX idx_md_erp_task_status ON md_erp_task(status, lease_until);
CREATE INDEX idx_md_erp_task_batch ON md_erp_task(batch_key);

-- ---------------------------------------------------------------------------
-- 11. 生产执行版换绑事件（保留库存核查证据，不把未知写成 0）
-- ---------------------------------------------------------------------------
CREATE TABLE md_production_switch (
  id BIGSERIAL PRIMARY KEY,
  material_id INTEGER NOT NULL REFERENCES md_material(id),
  from_revision_id INTEGER REFERENCES md_material_revision(id),
  to_revision_id INTEGER NOT NULL REFERENCES md_material_revision(id),
  status TEXT NOT NULL CHECK (status IN ('pending','completed','cancelled')),
  stock_state TEXT NOT NULL CHECK (stock_state IN ('reported','unknown','not_required')),
  stock_qty_text TEXT,
  wip_qty_text TEXT,
  intransit_qty_text TEXT,
  stock_evidence TEXT,
  disposition TEXT,
  workflow_instance_id TEXT,
  legacy_switch_id INTEGER,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  CHECK (stock_state <> 'reported' OR stock_qty_text IS NOT NULL),
  CHECK (to_revision_id <> from_revision_id OR from_revision_id IS NULL)
);
CREATE INDEX idx_md_production_switch_material ON md_production_switch(material_id, created_at);

-- ---------------------------------------------------------------------------
-- 12. 迁移元数据（覆盖声明，不冒充业务事实）
-- ---------------------------------------------------------------------------
CREATE TABLE md_migration_meta (
  meta_key TEXT PRIMARY KEY,
  meta_value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- 迁移写入示例（不在此执行）：
-- ('schema_target','17'), ('occupancy_backfill_scope','md_material_current_only'),
-- ('occupancy_backfill_excludes','deleted_at IS NOT NULL'),
-- ('occupancy_backfill_skips','empty_name_or_spec'),
-- ('occupancy_history','unavailable'), ('legacy_duplicate_combinations','<dry-run count>'),
-- ('legacy_plm_no_assignment','none'), ('req_line_backfill','unambiguous_only'),
-- ('bom_revision_backfill','label_match_only'), ('documents_revision_backfill','none'),
-- ('legacy_conversion','separate_command_not_executed')

-- ---------------------------------------------------------------------------
-- 13. 单据/资料/BOM/审计关联（全部可空，旧行不强行回填）
-- ---------------------------------------------------------------------------
ALTER TABLE md_material_req_line ADD COLUMN material_id INTEGER REFERENCES md_material(id);
ALTER TABLE md_material_req_line ADD COLUMN revision_id INTEGER REFERENCES md_material_revision(id);
ALTER TABLE md_material_req_line ADD COLUMN link_state TEXT NOT NULL DEFAULT 'legacy_unlinked';
-- link_state: legacy_unlinked | linked | legacy_unresolved

ALTER TABLE bom_header ADD COLUMN parent_revision_id INTEGER REFERENCES md_material_revision(id);
ALTER TABLE bom_line ADD COLUMN child_revision_id INTEGER REFERENCES md_material_revision(id);
ALTER TABLE bom_line ADD COLUMN pinned_revision_id INTEGER REFERENCES md_material_revision(id);

ALTER TABLE documents ADD COLUMN md_material_id INTEGER REFERENCES md_material(id);
ALTER TABLE documents ADD COLUMN revision_id INTEGER REFERENCES md_material_revision(id);
-- 旧 documents.materialId 指向旧 materials 表，不重解释；新资料必须用 md_material_id + revision_id。

ALTER TABLE md_material_change ADD COLUMN revision_id INTEGER REFERENCES md_material_revision(id);
ALTER TABLE md_audit_log ADD COLUMN revision_id INTEGER REFERENCES md_material_revision(id);

-- ---------------------------------------------------------------------------
-- 14. 服务层不变量（SQL 不便表达或必须跨事务/跨行判断；不得当成已由 SQL 保证）
-- ---------------------------------------------------------------------------
-- V1 每次创建/升版/改名/放弃/删除，必须在一个受保护事务内同时更新
--    revision、pointer、occupancy、material 投影、审计、幂等；SQL 只兜住单行与键唯一。
-- V2 每个 draft/frozen/published revision 必须有一条 matching active 占用；
--    反向守卫会与"先有版本还是先有占用"形成环，故不做 SQL 强制，
--    由命令事务 + 提交后核对查询 revisions_without_occupancy 保证。
-- V3 草稿改名：同一事务更新 material.mat_name、该草稿的 name_key、
--    占用行键（旧键按引用条件释放、新键占用）与审计；禁止只改其中一处。
-- V4 消费预留：UPDATE ... WHERE id=? AND status='reserved'，核对影响行数=1；
--    同料第二个号由 uq_md_reservation_consumed_material 直接拒绝。
-- V5 批量：一个预留事务 + 一个业务事务 + 一条 batch 级幂等记录（指纹含全行）。
-- V6 旧入口改 legacy 名称/规格时，必须走同一占用协调器（锁/事务/唯一键），
--    或该入口被显式禁用；"先双查再插入"不构成并发保障。
-- V7 旧对象转入新模型（ConvertLegacyMaterial）本轮不实现；一旦实现必须
--    同一 material_id、一次预留、审核来源留痕、不伪造历史内容快照。
-- V8 成熟度/单位：成熟度只升不降由触发器兜住；基本单位首次发布后不变由内容冻结兜住。
`;
