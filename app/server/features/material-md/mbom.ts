import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { findBom, listBomLines, generateBomNo, assertBomNoAvailable, touchBom, type BomHeader, type BomLine } from './bom';
import { audit } from './audit';
import { findMaterial } from './service';

 

/** EBOM 转 MBOM */
export function convertToMbom(db: Db, ebomId: number, operator: string): BomHeader {
  const ebom = findBom(db, ebomId);
  if (ebom.bom_type !== 'EBOM') throw AppError.conflict('仅 EBOM 可转换为 MBOM');
  if (ebom.status !== 'released') throw AppError.conflict('仅已发布 EBOM 可转换');

  // 同一个 EBOM 只允许转一次：重复转会得到两份来源相同的 MBOM，下游分不清用哪个
  const existing = db
    .prepare("SELECT bom_no FROM bom_header WHERE source_bom_id = $1 AND bom_type = 'MBOM' AND deleted_at IS NULL")
    .get(ebomId) as { bom_no: string } | undefined;
  if (existing) {
    throw AppError.conflict(`该 EBOM 已转为 MBOM（编号 ${existing.bom_no}），不能重复转换。如需调整工艺结构，请在该 MBOM 上走变更单。`);
  }

  const mbomNo = generateBomNo(db, ebom.parent_mat_id, ebom.version, 'MBOM');
  assertBomNoAvailable(db, mbomNo, 'MBOM', ebom.version);

  const at = now();

  return db.transaction(() => {
    // 创建 MBOM
    const mbomResult = db.prepare(`
      INSERT INTO bom_header (
        bom_no, parent_mat_id, bom_type, version, lc_stage, base_qty, base_uom,
        status, source_bom_id, project_no, created_by, created_at, updated_at
      ) VALUES ($1, $2, 'MBOM', $3, $4, $5, $6, 'draft', $7, $8, $9, $10, $11)
    `).run(
      mbomNo,
      ebom.parent_mat_id,
      ebom.version,
      ebom.lc_stage,
      ebom.base_qty,
      ebom.base_uom,
      ebomId,
      ebom.project_no,
      operator,
      at, at,
    );

    const mbomId = Number(mbomResult.lastInsertRowid);

    // 复制 BOM 行
    const lines = listBomLines(db, ebomId);
    for (const line of lines) {
      db.prepare(`
        INSERT INTO bom_line (
          bom_id, seq, level_path, child_mat_id, qty, qty_uom, loss_rate,
          item_type, subs_group, subs_priority, position_no, remark
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      `).run(
        mbomId, line.seq, line.level_path, line.child_mat_id, line.qty, line.qty_uom, line.loss_rate,
        line.item_type, line.subs_group, line.subs_priority, line.position_no, line.remark,
      );
    }

    // 审计
    audit(db, {
      entity_type: 'bom',
      entity_id: mbomId,
      action: 'EBOM 转 MBOM',
      after_value: { source_bom_id: ebomId, bom_type: 'MBOM' },
      operator,
    });

    return findBom(db, mbomId);
  })();
}

/** 在 MBOM 中添加辅料/损耗（NPI 编辑） */
export function addMbomAuxiliary(db: Db, mbomId: number, input: {
  child_mat_id: number;
  qty: number;
  loss_rate?: number;
  remark?: string;
}): BomLine {
  const mbom = findBom(db, mbomId);
  if (mbom.bom_type !== 'MBOM') throw AppError.conflict('仅 MBOM 可添加辅料');
  if (mbom.status !== 'draft') throw AppError.conflict('仅草稿 MBOM 可添加辅料');
  const child = findMaterial(db, input.child_mat_id);
  if (!Number.isFinite(input.qty) || input.qty <= 0) throw AppError.badRequest('数量必须大于 0');
  if (input.loss_rate !== undefined && (!Number.isFinite(input.loss_rate) || input.loss_rate < 0)) throw AppError.badRequest('损耗率不能为负数');

  // 添加辅料行（item_type = 'normal'，loss_rate 可大于 0）
  return db.transaction(() => {
  const line = db.prepare(`
    INSERT INTO bom_line (
      bom_id, seq, level_path, child_mat_id, qty, qty_uom, loss_rate,
      item_type, remark
    ) VALUES ($1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM bom_line WHERE bom_id = $2), $3, $4, $5, $6, $7, 'normal', $8)
  `).run(
    mbomId, mbomId,
    'AUX',  // 辅料挂在特殊层级
    input.child_mat_id,
    input.qty,
    child.base_uom,
    input.loss_rate ?? 0,
    input.remark ?? '辅料',
  );

  touchBom(db, mbomId);
  return db.prepare('SELECT * FROM bom_line WHERE id = $1').get(Number(line.lastInsertRowid)) as BomLine;
  })();
}
