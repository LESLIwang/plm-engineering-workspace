import type { Db } from '../../core/database';
const mapRelease = (row: any) => row && ({ ...row, recycleOld: Boolean(row.recycleOld) });
export class ReleaseRepository {
  constructor(private db: Db) {}
  list() { return (this.db.prepare('SELECT * FROM releases ORDER BY id DESC').all() as any[]).map(mapRelease); }
  find(id: number) { return mapRelease(this.db.prepare('SELECT * FROM releases WHERE id=$1').get(id)); }
  create(data: any) { const result = this.db.prepare(`INSERT INTO releases (releaseNo,releaseType,objectType,objectCode,objectVersion,bomVersionId,packageNo,recipients,confidentiality,effectiveDate,supersedes,issuer,channel,evidence,recycleOld,status,createdAt)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'待发放',$16)`).run(
    data.releaseNo, data.releaseType, data.objectType, data.objectCode, data.objectVersion, data.bomVersionId,
    data.packageNo, data.recipients, data.confidentiality, data.effectiveDate, data.supersedes, data.issuer,
    data.channel, data.evidence, data.recycleOld, data.createdAt); return this.find(Number(result.lastInsertRowid)); }
  update(id: number, data: any) { const keys = Object.keys(data); if (keys.length) this.db.prepare(`UPDATE releases SET ${keys.map((key, index) => `${key}=$${index + 1}`).join(',')} WHERE id=$${keys.length + 1}`).run(...keys.map((key) => data[key]), id); return this.find(id); }
}
