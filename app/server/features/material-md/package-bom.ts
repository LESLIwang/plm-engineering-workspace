import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { findBom, createBom, type BomHeader } from './bom';
import { findMaterial } from './service';
import { audit } from './audit';

 

/** 创建包装 BOM 并挂接到销售套件 */
export function createPackageBom(db: Db, input: {
  suite_bom_id: number;
  package_mat_id: number;
  version?: string;
  created_by?: string;
}): { packageBom: BomHeader; linkId: number } {
  return db.transaction(() => {
  const suiteBom = findBom(db, input.suite_bom_id);

  // 创建包装 BOM
  const packageBom = createBom(db, {
    parent_mat_id: input.package_mat_id,
    bom_type: 'PACKAGE',
    version: input.version ?? 'A010',
    created_by: input.created_by,
  });

  // 挂接到销售套件
  const linkResult = db.prepare(`
    INSERT INTO bom_package_link (suite_bom_id, package_bom_id, created_at)
    VALUES ($1, $2, $3)
  `).run(input.suite_bom_id, packageBom.id, now());

  // 审计
  audit(db, {
    entity_type: 'bom_package_link',
    entity_id: Number(linkResult.lastInsertRowid),
    action: '包装 BOM 挂接销售套件',
    after_value: { suite_bom_id: input.suite_bom_id, package_bom_id: packageBom.id },
    operator: input.created_by,
  });

  return { packageBom, linkId: Number(linkResult.lastInsertRowid) };
  })();
}

/** 查询销售套件关联的包装 BOM */
export function listPackageBoms(db: Db, suiteBomId: number): BomHeader[] {
  return db.prepare(`
    SELECT bh.* FROM bom_header bh
    JOIN bom_package_link bpl ON bpl.package_bom_id = bh.id
    WHERE bpl.suite_bom_id = $1 AND bh.deleted_at IS NULL
  `).all(suiteBomId) as BomHeader[];
}

/** 更换包装方式（不动产品 BOM 版本） */
export function replacePackageBom(db: Db, suiteBomId: number, oldPackageBomId: number, newPackageMatId: number, operator: string): BomHeader {
  return db.transaction(() => {
  findBom(db, suiteBomId);
  if (!db.prepare('SELECT id FROM bom_package_link WHERE suite_bom_id = $1 AND package_bom_id = $2').get(suiteBomId, oldPackageBomId)) {
    throw AppError.notFound('原包装关联不存在');
  }
  // 解绑旧包装 BOM
  db.prepare('DELETE FROM bom_package_link WHERE suite_bom_id = $1 AND package_bom_id = $2').run(suiteBomId, oldPackageBomId);

  // 创建新包装 BOM 并挂接
  const { packageBom } = createPackageBom(db, {
    suite_bom_id: suiteBomId,
    package_mat_id: newPackageMatId,
    created_by: operator,
  });

  // 审计
  audit(db, {
    entity_type: 'bom',
    entity_id: packageBom.id,
    action: '更换包装方式',
    after_value: { suite_bom_id: suiteBomId, old_package_bom_id: oldPackageBomId, new_package_bom_id: packageBom.id },
    operator,
  });

  return packageBom;
  })();
}
