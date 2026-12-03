import type { Db } from '../../core/database';

export type MaterialListFilter = {
  q?: string;
  categoryId?: number;
  lifecycle?: string;
  page: number;
  size: number;
};

export class CatalogRepository {
  constructor(private db: Db) {}

  // ---------- 分类与号段 ----------
  listCategories() {
    return this.db.prepare(`
      SELECT c.*,
        (SELECT COUNT(*) FROM materials m WHERE m.categoryId = c.id) AS materialCount,
        (SELECT s.nextValue FROM number_sequences s WHERE s.categoryId = c.id) AS nextValue
      FROM material_categories c ORDER BY c.sortOrder, c.id`).all();
  }

  findCategory(id: number) {
    return this.db.prepare('SELECT * FROM material_categories WHERE id=$1').get(id) as any;
  }

  findCategoryByCode(code: string) {
    return this.db.prepare('SELECT * FROM material_categories WHERE code=$1').get(code) as any;
  }

  createCategory(data: any) {
    const result = this.db.prepare(`INSERT INTO material_categories
      (code,name,parentId,prefix,digitWidth,seqStart,supplyOptions,sortOrder,active,createdAt)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`).run(
      data.code, data.name, data.parentId, data.prefix, data.digitWidth,
      data.seqStart, data.supplyOptions, data.sortOrder, data.active, data.createdAt,
    );
    const id = Number(result.lastInsertRowid);
    this.db.prepare(`INSERT INTO number_sequences (categoryId,prefix,digitWidth,nextValue,ruleVersion,updatedAt)
      VALUES ($1,$2,$3,$4,1,$5) ON CONFLICT DO NOTHING`).run(id, data.prefix, data.digitWidth, data.seqStart ?? 1, data.createdAt);
    return this.findCategory(id);
  }

  updateCategory(id: number, data: any) {
    const keys = Object.keys(data);
    if (keys.length) {
      this.db.prepare(`UPDATE material_categories SET ${keys.map((key, index) => `${key}=$${index + 1}`).join(',')} WHERE id=$${keys.length + 1}`)
        .run(...keys.map((key) => data[key]), id);
    }
    return this.findCategory(id);
  }

  sequence(categoryId: number) {
    return this.db.prepare('SELECT * FROM number_sequences WHERE categoryId=$1').get(categoryId) as any;
  }

  bumpSequence(categoryId: number, at: string) {
    this.db.prepare('UPDATE number_sequences SET nextValue = nextValue + 1, updatedAt=$1 WHERE categoryId=$2').run(at, categoryId);
  }

  // ---------- 物料 ----------
  list(filter: MaterialListFilter) {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.q) {
      args.push(`%${filter.q}%`);
      where.push(`(m.materialNo LIKE $${args.length} OR m.name LIKE $${args.length} OR m.spec LIKE $${args.length})`);
    }
    if (filter.categoryId) { args.push(filter.categoryId); where.push(`m.categoryId = $${args.length}`); }
    if (filter.lifecycle) { args.push(filter.lifecycle); where.push(`m.lifecycle = $${args.length}`); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const total = (this.db.prepare(`SELECT COUNT(*) AS count FROM materials m ${clause}`).get(...args) as any).count;
    const items = this.db.prepare(`
      SELECT m.*, c.name AS categoryName, c.code AS categoryCode, c.prefix,
        (SELECT COUNT(*) FROM material_revisions r WHERE r.materialId=m.id AND r.revisionNo IS NOT NULL) AS revisionCount,
        (SELECT r.revisionNo FROM material_revisions r WHERE r.materialId=m.id AND r.status='冻结' ORDER BY r.seq DESC LIMIT 1) AS latestRevision,
        (SELECT r.maturity FROM material_revisions r WHERE r.materialId=m.id AND r.status='冻结' ORDER BY r.seq DESC LIMIT 1) AS latestMaturity,
        (SELECT COUNT(*) FROM bom_lines l WHERE l.materialId=m.id) AS usedInWorking,
        (SELECT COUNT(*) FROM snapshot_lines s WHERE s.materialId=m.id) AS usedInReleased
      FROM materials m JOIN material_categories c ON c.id=m.categoryId
      ${clause} ORDER BY m.id DESC LIMIT $${args.length + 1} OFFSET $${args.length + 2}`)
      .all(...args, filter.size, (filter.page - 1) * filter.size);
    return { items, total };
  }

  /** 下拉选项用的轻量列表：只取选择器需要的字段 */
  options() {
    return this.db.prepare('SELECT id,materialNo,name,spec,unit,drawingNo,lifecycle FROM materials ORDER BY id DESC').all();
  }

  find(id: number) {
    const material = this.db.prepare(`
      SELECT m.*, c.name AS categoryName, c.code AS categoryCode, c.prefix, c.supplyOptions
      FROM materials m JOIN material_categories c ON c.id=m.categoryId WHERE m.id=$1`).get(id) as any;
    if (!material) return undefined;
    return { ...material, revisions: this.revisions(id) };
  }

  findByNo(materialNo: string) {
    return this.db.prepare('SELECT * FROM materials WHERE materialNo=$1').get(materialNo) as any;
  }

  findByUid(uid: string) {
    return this.db.prepare('SELECT * FROM materials WHERE uid=$1').get(uid) as any;
  }

  create(data: any) {
    const result = this.db.prepare(`INSERT INTO materials
      (uid,materialNo,name,spec,categoryId,level,supplyType,unit,unitPrice,keyAttributes,drawingNo,owner,ownerId,createdById,lifecycle,createdAt,updatedAt)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`)
      .run(data.uid, data.materialNo, data.name, data.spec, data.categoryId, data.level, data.supplyType,
        data.unit, data.unitPrice, data.keyAttributes, data.drawingNo, data.owner, data.ownerId,
        data.createdById, data.lifecycle, data.createdAt, data.updatedAt);
    return this.find(Number(result.lastInsertRowid));
  }

  update(id: number, data: any) {
    const keys = Object.keys(data);
    if (keys.length) {
      this.db.prepare(`UPDATE materials SET ${keys.map((key, index) => `${key}=$${index + 1}`).join(',')} WHERE id=$${keys.length + 1}`)
        .run(...keys.map((key) => data[key]), id);
    }
    return this.find(id);
  }

  assignNumber(id: number, materialNo: string, at: string) {
    this.db.prepare('UPDATE materials SET materialNo=$1, updatedAt=$2 WHERE id=$3').run(materialNo, at, id);
    return this.find(id);
  }

  // ---------- 版本 ----------
  revisions(materialId: number) {
    return this.db.prepare('SELECT * FROM material_revisions WHERE materialId=$1 ORDER BY seq DESC, id DESC').all(materialId);
  }

  editRevision(materialId: number) {
    return this.db.prepare('SELECT * FROM material_revisions WHERE materialId=$1 AND revisionNo IS NULL').get(materialId) as any;
  }

  latestReleased(materialId: number) {
    return this.db.prepare(`SELECT * FROM material_revisions
      WHERE materialId=$1 AND revisionNo IS NOT NULL AND status='冻结' ORDER BY seq DESC LIMIT 1`).get(materialId) as any;
  }

  revisionCount(materialId: number) {
    return (this.db.prepare('SELECT COUNT(*) AS count FROM material_revisions WHERE materialId=$1 AND revisionNo IS NOT NULL')
      .get(materialId) as any).count as number;
  }

  createRevision(data: any) {
    const result = this.db.prepare(`INSERT INTO material_revisions
      (materialId,seq,revisionNo,maturity,status,spec,specAttrs,changeReason,createdBy,createdAt,releasedBy,releasedAt)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`)
      .run(data.materialId, data.seq, data.revisionNo, data.maturity, data.status, data.spec, data.specAttrs,
        data.changeReason, data.createdBy, data.createdAt, data.releasedBy, data.releasedAt);
    return this.db.prepare('SELECT * FROM material_revisions WHERE id=$1').get(Number(result.lastInsertRowid)) as any;
  }

  /** 删除未发布的编辑态版本；其 BOM 行由外键 ON DELETE CASCADE 一并清除 */
  deleteRevision(id: number) {
    this.db.prepare('DELETE FROM material_revisions WHERE id=$1').run(id);
  }

  updateRevision(id: number, data: any) {
    const keys = Object.keys(data);
    if (keys.length) {
      this.db.prepare(`UPDATE material_revisions SET ${keys.map((key, index) => `${key}=$${index + 1}`).join(',')} WHERE id=$${keys.length + 1}`)
        .run(...keys.map((key) => data[key]), id);
    }
    return this.db.prepare('SELECT * FROM material_revisions WHERE id=$1').get(id) as any;
  }

  publishRevision(id: number, revisionNo: string, seq: number, actor: string, at: string) {
    this.db.prepare(`UPDATE material_revisions SET revisionNo=$1, seq=$2, maturity='T1', status='冻结', releasedBy=$3, releasedAt=$4 WHERE id=$5`)
      .run(revisionNo, seq, actor, at, id);
    return this.db.prepare('SELECT * FROM material_revisions WHERE id=$1').get(id) as any;
  }

  findRevision(id: number) {
    return this.db.prepare('SELECT * FROM material_revisions WHERE id=$1').get(id) as any;
  }

  setMaturity(id: number, maturity: string) {
    this.db.prepare('UPDATE material_revisions SET maturity=$1 WHERE id=$2').run(maturity, id);
    return this.findRevision(id);
  }

  // ---------- 留痕 ----------
  audit(entry: any) {
    this.db.prepare(`INSERT INTO material_audit (materialId,revisionId,field,oldValue,newValue,reason,actor,source,at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`).run(
      entry.materialId, entry.revisionId, entry.field, entry.oldValue, entry.newValue,
      entry.reason, entry.actor, entry.source, entry.at,
    );
  }

  auditList(materialId: number, limit = 200) {
    return this.db.prepare('SELECT * FROM material_audit WHERE materialId=$1 ORDER BY id DESC LIMIT $2').all(materialId, limit);
  }

  recordMaturity(entry: any) {
    this.db.prepare(`INSERT INTO maturity_records (revisionId,fromMaturity,toMaturity,triggerType,triggerMaterialNo,approver,approvedAt,note)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`).run(
      entry.revisionId, entry.fromMaturity, entry.toMaturity, entry.triggerType,
      entry.triggerMaterialNo, entry.approver, entry.approvedAt, entry.note,
    );
  }

  maturityList(revisionId: number) {
    return this.db.prepare('SELECT * FROM maturity_records WHERE revisionId=$1 ORDER BY id').all(revisionId);
  }

  // ---------- ERP 队列 ----------
  nextErpEventNo(at: string) {
    const year = at.slice(0, 4);
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM erp_sync_queue WHERE eventNo LIKE $1').get(`ERP-${year}-%`) as any;
    return `ERP-${year}-${String(row.count + 1).padStart(4, '0')}`;
  }

  enqueueErp(entry: any) {
    this.db.prepare(`INSERT INTO erp_sync_queue
      (eventNo,action,materialUid,materialNo,revisionNo,maturity,payload,status,operator,createdAt,retryCount,note)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'待录入',$8,$9,0,$10)`).run(
      entry.eventNo, entry.action, entry.materialUid, entry.materialNo, entry.revisionNo,
      entry.maturity, entry.payload, entry.operator, entry.createdAt, entry.note,
    );
  }

  listErpQueue(status?: string) {
    const clause = status ? 'WHERE status=$1' : '';
    return this.db.prepare(`SELECT q.*, m.name AS materialName FROM erp_sync_queue q
      LEFT JOIN materials m ON m.uid=q.materialUid ${clause} ORDER BY q.id DESC LIMIT 300`).all(...(status ? [status] : []));
  }

  markErp(id: number, status: string, operator: string, note: string | null, at: string) {
    this.db.prepare('UPDATE erp_sync_queue SET status=$1, operator=$2, note=$3, syncedAt=$4 WHERE id=$5')
      .run(status, operator, note, at, id);
    return this.db.prepare('SELECT * FROM erp_sync_queue WHERE id=$1').get(id);
  }

  // ---------- 引用反查 ----------
  whereUsed(materialId: number, scope: 'released' | 'working') {
    if (scope === 'released') {
      return this.db.prepare(`SELECT l.id AS lineId,l.materialId,l.qty,l.unit,l.reference,
        v.id AS bomVersionId,v.version,v.track,v.status,v.packageNo,v.releaseDate,p.code AS productCode,p.name AS productName,
        parent.materialName AS parentName
        FROM snapshot_lines l JOIN bom_versions v ON v.id=l.versionId JOIN products p ON p.id=v.productId
        LEFT JOIN snapshot_lines parent ON parent.id=l.parentId
        WHERE l.materialId=$1 ORDER BY v.id DESC,l.id`).all(materialId) as any[];
    }
    return this.db.prepare(`SELECT l.id AS lineId,l.materialId,l.qty,l.unit,l.reference,
      v.id AS bomVersionId,v.version,v.track,v.status,v.packageNo,v.releaseDate,p.code AS productCode,p.name AS productName,
      parentMaterial.name AS parentName
      FROM bom_lines l JOIN bom_versions v ON v.id=l.versionId JOIN products p ON p.id=v.productId
      LEFT JOIN bom_lines parent ON parent.id=l.parentId LEFT JOIN materials parentMaterial ON parentMaterial.id=parent.materialId
      WHERE l.materialId=$1 ORDER BY v.id DESC,l.id`).all(materialId) as any[];
  }

  referencingDocuments(materialId: number) {
    return this.db.prepare("SELECT id,documentNo,name,status FROM documents WHERE materialId=$1 AND scope='library'").all(materialId) as any[];
  }

  obsoleteDocuments(materialId: number) {
    // 物料生命周期只能级联公共受控文件，不能修改其他人的个人工作区。
    this.db.prepare("UPDATE documents SET status='已作废' WHERE materialId=$1 AND scope='library'").run(materialId);
  }
}
