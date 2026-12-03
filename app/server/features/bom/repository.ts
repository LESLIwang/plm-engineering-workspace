import type { Db } from '../../core/database';

const lineSelect = `SELECT l.*, m.materialNo AS fmNo, m.name AS materialName, m.spec AS materialSpec,
  m.materialNo AS materialNumber
  FROM bom_lines l JOIN materials m ON m.id=l.materialId`;
const mapLine = (line: any) => line && ({ ...line, specialFlag: Boolean(line.specialFlag) });
const mapVersion = (version: any) => version && ({ ...version, lineCount: Number(version.lineCount || 0) });

export class BomRepository {
  constructor(public db: Db) {}
  list() {
    return (this.db.prepare(`SELECT v.*, p.name AS productName, p.code AS productCode,
      (SELECT COUNT(*) FROM bom_lines l WHERE l.versionId=v.id) AS lineCount
      FROM bom_versions v JOIN products p ON p.id=v.productId ORDER BY v.id DESC`).all() as any[]).map(mapVersion);
  }
  find(id: number) {
    const version = this.db.prepare(`SELECT v.*, p.name AS productName, p.code AS productCode,
      (SELECT COUNT(*) FROM bom_lines l WHERE l.versionId=v.id) AS lineCount
      FROM bom_versions v JOIN products p ON p.id=v.productId WHERE v.id=$1`).get(id);
    return mapVersion(version);
  }
  detail(id: number) {
    const version = this.find(id);
    if (!version) return undefined;
    return { ...version, lines: this.lines(id), snapshotLines: this.snapshotLines(id) };
  }
  lines(id: number) { return (this.db.prepare(`${lineSelect} WHERE l.versionId=$1 ORDER BY l.level,l.id`).all(id) as any[]).map(mapLine); }
  snapshotLines(versionId: number) {
    return (this.db.prepare(`SELECT l.*, s.packageNo AS snapshotPackageNo FROM snapshot_lines l JOIN snapshots s ON s.id=l.snapshotId
      WHERE l.versionId=$1 ORDER BY l.level,l.id`).all(versionId) as any[]).map(mapLine);
  }
  snapshot(versionId: number) { return this.db.prepare('SELECT * FROM snapshots WHERE versionId=$1').get(versionId) as any; }
  create(data: any) {
    const result = this.db.prepare(`INSERT INTO bom_versions (code,productId,track,version,status,sourceVersion,reviewResult,reviewDate,freezeDate,releaseDate,packageNo,sourceEcn,remark,createdAt,updatedAt)
      VALUES ($1,$2,$3,$4,'草稿',$5,NULL,NULL,NULL,NULL,NULL,$6,$7,$8,$9)`).run(data.code, data.productId, data.track, data.version,
      data.sourceVersion, data.sourceEcn, data.remark, data.createdAt, data.updatedAt);
    return this.find(Number(result.lastInsertRowid));
  }
  copySnapshotLines(sourceVersionId: number, targetVersionId: number) {
    const lines = this.snapshotLines(sourceVersionId);
    if (!lines.length) throw new Error('Source snapshot has no lines');
    const insert = this.db.prepare(`INSERT INTO bom_lines (versionId,parentId,materialId,level,reference,qty,unit,lossRate,substituteGroup,domain,drawingNo,lastEcn,specialFlag,remark)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`);
    const copiedIds = new Map<number, number>();
    lines.forEach((line: any) => {
      const parentId = line.parentId ? copiedIds.get(line.parentId) ?? null : null;
      const result = insert.run(targetVersionId, parentId, line.materialId, line.level,
        line.reference, line.qty, line.unit, line.lossRate, line.substituteGroup,
        line.domain, line.drawingNo, line.lastEcn, line.specialFlag ? 1 : 0, line.remark);
      copiedIds.set(line.id, Number(result.lastInsertRowid));
    });
  }
  update(id: number, data: any) {
    const keys = Object.keys(data).filter((key) => key !== 'id');
    if (keys.length) this.db.prepare(`UPDATE bom_versions SET ${keys.map((key, index) => `${key}=$${index + 1}`).join(',')},updatedAt=$${keys.length + 1} WHERE id=$${keys.length + 2}`)
      .run(...keys.map((key) => data[key]), data.updatedAt, id);
    return this.find(id);
  }
  findLine(id: number) { return mapLine(this.db.prepare(`${lineSelect} WHERE l.id=$1`).get(id)); }
  createLine(data: any) {
    const result = this.db.prepare(`INSERT INTO bom_lines (versionId,parentId,materialId,level,reference,qty,unit,lossRate,substituteGroup,domain,drawingNo,lastEcn,specialFlag,remark)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`).run(data.versionId, data.parentId, data.materialId,
      data.level, data.reference, data.qty, data.unit, data.lossRate, data.substituteGroup, data.domain,
      data.drawingNo, data.lastEcn, data.specialFlag, data.remark);
    return this.findLine(Number(result.lastInsertRowid));
  }
  updateLine(id: number, data: any) {
    const clean = Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));
    const keys = Object.keys(clean);
    if (keys.length) this.db.prepare(`UPDATE bom_lines SET ${keys.map((key, index) => `${key}=$${index + 1}`).join(',')} WHERE id=$${keys.length + 1}`).run(...keys.map((key) => clean[key]), id);
    return this.findLine(id);
  }
  deleteLine(id: number) { this.db.prepare('DELETE FROM bom_lines WHERE id=$1').run(id); }
}
