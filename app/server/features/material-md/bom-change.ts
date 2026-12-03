import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { findBom, listBomLines, generateBomNo, assertBomNoAvailable, type BomHeader, type BomLine } from './bom';
import { audit } from './audit';

 

export type BomChange = {
  id: number;
  change_no: string;
  bom_id: number;
  from_version: string;
  to_version: string;
  impact: string | null;
  reason: string | null;
  status: string;
  operator: string | null;
  created_at: string;
};

/** 生成变更单号：BC-YYYYMMDD-### */
function generateChangeNo(db: Db): string {
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const count = (db.prepare('SELECT COUNT(*) c FROM bom_change WHERE change_no LIKE $1').get(`BC-${date}-%`) as { c: number }).c;
  return `BC-${date}-${String(count + 1).padStart(3, '0')}`;
}

/** 创建 BOM 变更单（基于已发布 BOM） */
export function createBomChange(db: Db, bomId: number, reason: string, operator: string): BomChange {
  const bom = findBom(db, bomId);
  if (bom.status !== 'released') throw AppError.conflict('仅已发布 BOM 可创建变更单');

  const at = now();
  const changeNo = generateChangeNo(db);

  // 计算新版本号
  const currentNum = Number(bom.version.slice(1));
  const newVersion = `A${String(currentNum + 10).padStart(3, '0')}`;

  const result = db.prepare(`
    INSERT INTO bom_change (change_no, bom_id, from_version, to_version, reason, status, operator, created_at)
    VALUES ($1, $2, $3, $4, $5, 'draft', $6, $7)
  `).run(changeNo, bomId, bom.version, newVersion, reason, operator, at);

  // 审计
  audit(db, {
    entity_type: 'bom_change',
    entity_id: Number(result.lastInsertRowid),
    action: '创建变更单',
    after_value: { change_no: changeNo, bom_id: bomId, from_version: bom.version, to_version: newVersion },
    operator,
  });

  return db.prepare('SELECT * FROM bom_change WHERE id = $1').get(Number(result.lastInsertRowid)) as BomChange;
}

/** 查询变更单 */
export function findBomChange(db: Db, id: number): BomChange {
  const change = db.prepare('SELECT * FROM bom_change WHERE id = $1').get(id) as BomChange | undefined;
  if (!change) throw AppError.notFound('变更单不存在');
  return change;
}

/** 查询 BOM 的变更单列表 */
export function listBomChanges(db: Db, bomId: number): BomChange[] {
  return db.prepare('SELECT * FROM bom_change WHERE bom_id = $1 ORDER BY id DESC').all(bomId) as BomChange[];
}

/** 执行变更单：生成新版本 BOM（复制结构） */
export function executeBomChange(db: Db, changeId: number, operator: string): BomHeader {
  const change = findBomChange(db, changeId);
  if (change.status !== 'draft') throw AppError.conflict('仅 draft 状态可执行');

  const bom = findBom(db, change.bom_id);
   
  // 而不是从旧编号里切一段再拼（那样会把 -MBOM 段丢掉，直接撞上同名 EBOM）。
  const newBomNo = generateBomNo(db, bom.parent_mat_id, change.to_version, bom.bom_type);
  assertBomNoAvailable(db, newBomNo, bom.bom_type, change.to_version);
  const at = now();

  return db.transaction(() => {
    // 创建新版本 BOM
    const newBomResult = db.prepare(`
      INSERT INTO bom_header (
        bom_no, parent_mat_id, bom_type, version, lc_stage, base_qty, base_uom,
        status, source_bom_id, project_no, created_by, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft', $8, $9, $10, $11, $12)
    `).run(
      newBomNo,
      bom.parent_mat_id,
      bom.bom_type,
      change.to_version,
      bom.lc_stage,
      bom.base_qty,
      bom.base_uom,
      change.bom_id,
      bom.project_no,
      operator,
      at, at,
    );

    const newBomId = Number(newBomResult.lastInsertRowid);

    // 复制 BOM 行
    const lines = listBomLines(db, change.bom_id);
    for (const line of lines) {
      db.prepare(`
        INSERT INTO bom_line (
          bom_id, seq, level_path, child_mat_id, qty, qty_uom, loss_rate,
          item_type, subs_group, subs_priority, position_no, remark
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      `).run(
        newBomId, line.seq, line.level_path, line.child_mat_id, line.qty, line.qty_uom, line.loss_rate,
        line.item_type, line.subs_group, line.subs_priority, line.position_no, line.remark,
      );
    }

    // 更新变更单状态
    db.prepare('UPDATE bom_change SET status = $1 WHERE id = $2').run('executed', changeId);

    // 审计
    audit(db, {
      entity_type: 'bom',
      entity_id: newBomId,
      action: '变更单生成新版本',
      before_value: { version: change.from_version },
      after_value: { version: change.to_version, source_bom_id: change.bom_id },
      operator,
    });

    return findBom(db, newBomId);
  })();
}
