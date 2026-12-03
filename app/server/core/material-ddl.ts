/**
 * 物料主档表定义（v2）。SQL 正文为 PostgreSQL 方言（唯一正式源），
 * SQLite 后端由 server/core/db/dialect.ts 反向编译。
 * 单独成文件是为了让 database.ts 与 schema-v2.ts 共用同一份 DDL，
 * 避免旧库升级与新库初始化出现两套结构。
 *
 * 关于列名：materialNo 是"料号"。历史上此列名为 fmNo，已统一改名，
 * 下游查询通过 SQL 别名保持兼容，前端也在同一批改完。
 */
export const MATERIALS_DDL = `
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
`;

/** 索引单独执行：旧库先重建表，再建索引，避免表未升级就引用新列 */
export const MATERIALS_INDEXES = `
  CREATE INDEX IF NOT EXISTS materials_category_idx ON materials(categoryId);
  CREATE INDEX IF NOT EXISTS materials_name_idx ON materials(name);
`;

export const MATERIALS_COLUMNS = [
  'uid', 'materialNo', 'name', 'spec', 'categoryId', 'level', 'supplyType',
  'unit', 'unitPrice', 'keyAttributes', 'drawingNo', 'owner', 'lifecycle',
  'createdAt', 'updatedAt',
] as const;
