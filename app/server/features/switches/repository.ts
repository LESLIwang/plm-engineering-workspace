import type { Db } from '../../core/database';

export class SwitchRepository {
  constructor(private db: Db) {}
  list() { return this.db.prepare(`SELECT s.*,m.materialNo AS fmNo,m.name AS materialName FROM switches s JOIN materials m ON m.id=s.materialId ORDER BY s.id DESC`).all(); }
  find(id: number) { return this.db.prepare(`SELECT s.*,m.materialNo AS fmNo,m.name AS materialName FROM switches s JOIN materials m ON m.id=s.materialId WHERE s.id=$1`).get(id) as any; }
  create(data: any) {
    // @name 命名参数改为位置参数：顺序即列顺序
    const result = this.db.prepare(`INSERT INTO switches (switchNo,materialId,fromNumber,toNumber,triggerType,plannedTriggerDate,bomVersionId,batchId,applicant,technicalApprover,technicalResult,purchaseResult,deliveryResult,inventorySnapshot,supplySnapshot,disposalStrategy,status,executionDate,secondChecker,checkResult,rollbackOfId,consumptionTracked,remark,createdAt)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`).run(
      data.switchNo, data.materialId, data.fromNumber, data.toNumber, data.triggerType, data.plannedTriggerDate,
      data.bomVersionId, data.batchId, data.applicant, data.technicalApprover, data.technicalResult, data.purchaseResult,
      data.deliveryResult, data.inventorySnapshot, data.supplySnapshot, data.disposalStrategy, data.status,
      data.executionDate, data.secondChecker, data.checkResult, data.rollbackOfId, data.consumptionTracked,
      data.remark, data.createdAt,
    );
    return this.find(Number(result.lastInsertRowid));
  }
  update(id: number, data: any) {
    const keys = Object.keys(data);
    // @name 命名参数改为位置参数：编号按 data 键顺序递增，主键 id 排在最后
    if (keys.length) this.db.prepare(`UPDATE switches SET ${keys.map((key, index) => `${key}=$${index + 1}`).join(',')} WHERE id=$${keys.length + 1}`).run(...keys.map((key) => data[key]), id);
    return this.find(id);
  }
}
