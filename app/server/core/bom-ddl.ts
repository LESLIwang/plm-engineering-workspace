import { guardTrigger } from './db/ddl';

 
export const MATERIAL_BOM_DDL = `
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
`;

/**
 * 冻结规则：已发布版本的 BOM 不可增删改。
 * 判定依据是所属 revision 是否已有 revisionNo（编辑态为 NULL）。
 * 用触发器而不是只在服务层检查——服务层总有绕过去的路径（批量脚本、后续新接口）。
 *
 * PostgreSQL 的 CREATE TRIGGER 里 WHEN 不能带子查询，所以改用 guardTrigger 生成
 * "plpgsql 函数 + CREATE TRIGGER"；SQLite 后端会由方言层还原成等价的 WHEN 触发器。
 */
export function materialBomTriggers(): string {
  const message = '已发布版本的 BOM 不可修改，请先升版';
  const guard = (name: string, event: 'INSERT' | 'UPDATE' | 'DELETE', ref: string) => guardTrigger({
    name,
    table: 'material_bom_lines',
    event,
    when: `(SELECT revisionNo FROM material_revisions WHERE id = ${ref}.revisionId) IS NOT NULL`,
    message,
  });
  return [
    guard('material_bom_frozen_insert', 'INSERT', 'NEW'),
    guard('material_bom_frozen_update', 'UPDATE', 'OLD'),
    guard('material_bom_frozen_delete', 'DELETE', 'OLD'),
  ].join('\n');
}
