import type { Db } from '../../core/database';

/**
 * 物料级 BOM 仓储。
 * 与旧 bom_lines（挂 bom_versions）不同：这里挂 material_revisions，行内钉住子件版本。
 */
export class MaterialBomRepository {
  constructor(private db: Db) {}

  /** 某版本的全部 BOM 行，带子件料号、名称、版本号、成熟度 */
  lines(revisionId: number) {
    return this.db.prepare(`
      SELECT l.*,
        m.materialNo, m.name AS childName, m.spec AS childSpec, m.level AS childLevel,
        r.revisionNo AS childRevisionNo, r.maturity AS childMaturity,
        (SELECT status FROM materials WHERE id = l.childMaterialId) AS childLifecycle
      FROM material_bom_lines l
      JOIN materials m ON m.id = l.childMaterialId
      JOIN material_revisions r ON r.id = l.childRevisionId
      WHERE l.revisionId = $1
      ORDER BY COALESCE(l.parentId, 0), l.id
    `).all(revisionId) as any[];
  }

  findLine(id: number) {
    return this.db.prepare('SELECT * FROM material_bom_lines WHERE id=$1').get(id) as any;
  }

  createLine(data: any) {
    const result = this.db.prepare(`
      INSERT INTO material_bom_lines
        (revisionId,parentId,childMaterialId,childRevisionId,level,reference,qty,unit,lossRate,
         substituteGroup,domain,drawingNo,lastEcn,specialFlag,remark)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
    `).run(data.revisionId, data.parentId, data.childMaterialId, data.childRevisionId, data.level,
      data.reference, data.qty, data.unit, data.lossRate, data.substituteGroup, data.domain,
      data.drawingNo, data.lastEcn, data.specialFlag, data.remark);
    return this.findLine(Number(result.lastInsertRowid));
  }

  updateLine(id: number, data: Record<string, unknown>) {
    const columns = Object.keys(data);
    if (!columns.length) return this.findLine(id);
    const assignments = columns.map((column, index) => `${column}=$${index + 1}`).join(',');
    this.db.prepare(`UPDATE material_bom_lines SET ${assignments} WHERE id=$${columns.length + 1}`)
      .run(...columns.map((column) => data[column]), id);
    return this.findLine(id);
  }

  deleteLine(id: number) {
    this.db.prepare('DELETE FROM material_bom_lines WHERE id=$1').run(id);
  }

  children(parentId: number) {
    return this.db.prepare('SELECT id,level FROM material_bom_lines WHERE parentId=$1').all(parentId) as any[];
  }

  hasChildren(id: number) {
    return Boolean(this.db.prepare('SELECT id FROM material_bom_lines WHERE parentId=$1 LIMIT 1').get(id));
  }

  count(revisionId: number) {
    return (this.db.prepare('SELECT COUNT(*) AS c FROM material_bom_lines WHERE revisionId=$1').get(revisionId) as any).c as number;
  }

  /** 版本信息（含所属物料），用于权限与状态判断 */
  revision(revisionId: number) {
    return this.db.prepare(`
      SELECT r.*, m.materialNo, m.name AS materialName, m.ownerId, m.lifecycle
      FROM material_revisions r JOIN materials m ON m.id = r.materialId
      WHERE r.id = $1
    `).get(revisionId) as any;
  }

  /** 某物料的最新已发布版本（升版拉取用） */
  latestReleasedOf(materialId: number) {
    return this.db.prepare(`
      SELECT * FROM material_revisions
      WHERE materialId=$1 AND revisionNo IS NOT NULL AND status='冻结'
      ORDER BY seq DESC LIMIT 1
    `).get(materialId) as any;
  }

  /**
   * 批量取"每个物料的最新已发布版本"，用于检测 BOM 行是否过期。
   * 一次查完，避免逐行 N+1。
   */
  latestReleasedMap(materialIds: number[]) {
    const map = new Map<number, any>();
    if (!materialIds.length) return map;
    const placeholders = materialIds.map((_, index) => '$' + (index + 1)).join(',');
    const rows = this.db.prepare(`
      SELECT r.materialId, r.id, r.revisionNo, r.maturity, r.seq
      FROM material_revisions r
      WHERE r.revisionNo IS NOT NULL AND r.status='冻结'
        AND r.materialId IN (${placeholders})
        AND r.seq = (SELECT MAX(x.seq) FROM material_revisions x
                     WHERE x.materialId = r.materialId AND x.revisionNo IS NOT NULL AND x.status='冻结')
    `).all(...materialIds) as any[];
    for (const row of rows) map.set(row.materialId, row);
    return map;
  }

  /** 物料当前是否有已发布版本 */
  hasReleased(materialId: number) {
    return Boolean(this.latestReleasedOf(materialId));
  }

  /** 反查：哪些版本的 BOM 用到了这个物料（只统计已发布版本，用于废止守卫） */
  usedInReleasedBom(materialId: number) {
    return this.db.prepare(`
      SELECT DISTINCT l.revisionId, m.materialNo, m.name, r.revisionNo, r.maturity
      FROM material_bom_lines l
      JOIN material_revisions r ON r.id = l.revisionId
      JOIN materials m ON m.id = r.materialId
      WHERE l.childMaterialId = $1 AND r.revisionNo IS NOT NULL
    `).all(materialId) as any[];
  }

  /**
   * 反查：本物料被哪些上级物料版本的 BOM 使用。
   * 返回行级信息（用量、位号、域、层级），并且把"编辑中"与"已发布"区分开。
   */
  parents(materialId: number) {
    return this.db.prepare(`
      SELECT l.id AS lineId, l.qty, l.unit, l.reference, l.domain, l.level,
             r.id AS revisionId, r.revisionNo, r.maturity,
             m.id AS parentMaterialId, m.materialNo AS parentMaterialNo,
             m.name AS parentName, m.lifecycle AS parentLifecycle,
             m.categoryId AS parentCategoryId
      FROM material_bom_lines l
      JOIN material_revisions r ON r.id = l.revisionId
      JOIN materials m ON m.id = r.materialId
      WHERE l.childMaterialId = $1
      ORDER BY (r.revisionNo IS NULL) DESC, m.materialNo, r.seq DESC
    `).all(materialId) as any[];
  }

  /** 反查：草稿/编辑态 BOM 中的引用 */
  usedInWorkingBom(materialId: number) {
    return this.db.prepare(`
      SELECT DISTINCT l.revisionId, m.materialNo, m.name, r.revisionNo
      FROM material_bom_lines l
      JOIN material_revisions r ON r.id = l.revisionId
      JOIN materials m ON m.id = r.materialId
      WHERE l.childMaterialId = $1 AND r.revisionNo IS NULL
    `).all(materialId) as any[];
  }
}
