import type { Db } from '../../core/database';
const parse = (value: string) => { try { return JSON.parse(value || '[]'); } catch { return []; } };
const mapEcn = (row: any) => row && ({ ...row, materialIds: parse(row.materialIds), closureChecks: parse(row.closureChecks) });
export class ChangeRepository {
  constructor(private db: Db) {}
  listEcns() { return (this.db.prepare('SELECT * FROM ecns ORDER BY id DESC').all() as any[]).map(mapEcn); }
  findEcn(id: number) { return mapEcn(this.db.prepare('SELECT * FROM ecns WHERE id=$1').get(id)); }
  createEcn(data: any) { const result = this.db.prepare(`INSERT INTO ecns (ecnNo,changeType,level,reason,content,materialIds,oldVersion,newVersion,impact,approvalRecord,plannedEffectiveDate,actualEffectiveDate,trialBatchNo,switchId,status,closureChecks,emergencyEvidence,emergencyDueAt,createdAt,updatedAt)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'草稿',$15,$16,$17,$18,$19)`)
    .run(data.ecnNo, data.changeType, data.level, data.reason, data.content, data.materialIds, data.oldVersion,
      data.newVersion, data.impact, data.approvalRecord, data.plannedEffectiveDate, data.actualEffectiveDate, data.trialBatchNo,
      data.switchId, data.closureChecks, data.emergencyEvidence, data.emergencyDueAt, data.createdAt, data.updatedAt);
    return this.findEcn(Number(result.lastInsertRowid)); }
  updateEcn(id: number, data: any) { const keys = Object.keys(data); if (keys.length) this.db.prepare(`UPDATE ecns SET ${keys.map((key, index) => `${key}=$${index + 1}`).join(',')} WHERE id=$${keys.length + 1}`).run(...keys.map((key) => data[key]), id); return this.findEcn(id); }
  listDeviations() { return this.db.prepare(`SELECT d.*,b.batchNo,v.packageNo,l.materialId,l.fmNo,l.materialName FROM deviations d
    JOIN trial_batches b ON b.id=d.batchId JOIN bom_versions v ON v.id=d.bomVersionId JOIN snapshot_lines l ON l.id=d.snapshotLineId ORDER BY d.id DESC`).all(); }
  findDeviation(id: number) { return this.db.prepare(`SELECT d.*,b.batchNo,v.packageNo,l.materialId,l.fmNo,l.materialName FROM deviations d
    JOIN trial_batches b ON b.id=d.batchId JOIN bom_versions v ON v.id=d.bomVersionId JOIN snapshot_lines l ON l.id=d.snapshotLineId WHERE d.id=$1`).get(id) as any; }
  createDeviation(data: any) { const result = this.db.prepare(`INSERT INTO deviations (deviationNo,batchId,bomVersionId,snapshotLineId,deviationType,content,reason,qty,approvers,disposition,linkEcn,expiryDate,status,remark,createdAt)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,NULL,NULL,$10,$11,$12)`)
    .run(data.deviationNo, data.batchId, data.bomVersionId, data.snapshotLineId, data.deviationType, data.content,
      data.reason, data.qty, data.approvers, data.status, data.remark, data.createdAt);
    return this.findDeviation(Number(result.lastInsertRowid)); }
  updateDeviation(id: number, data: any) { const keys = Object.keys(data); if (keys.length) this.db.prepare(`UPDATE deviations SET ${keys.map((key, index) => `${key}=$${index + 1}`).join(',')} WHERE id=$${keys.length + 1}`).run(...keys.map((key) => data[key]), id); return this.findDeviation(id); }
}
