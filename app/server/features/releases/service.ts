import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { monthPrefix, nextNumber } from '../../core/numbers';
import { dateSchema, optionalText, text } from '../../core/validation';
import { ReleaseRepository } from './repository';

const createSchema = z.object({
  releaseNo: z.string().trim().min(1).optional(), releaseType: z.enum(['首次发放','变更发放','作废发放','回收发放']),
  objectType: z.enum(['清单版本','图纸','规格书','物料数据']), objectCode: text(200), objectVersion: text(100),
  bomVersionId: z.coerce.number().int().positive().nullish(), recipients: text(2000), confidentiality: z.enum(['公开','内部','保密']),
  effectiveDate: dateSchema, supersedes: optionalText(200), issuer: text(100), channel: z.enum(['邮件','IM','系统']).nullish(),
  evidence: optionalText(2000), recycleOld: z.boolean().default(false),
});
const sendSchema = z.object({ channel: z.enum(['邮件','IM','系统']).default('邮件'), evidence: optionalText(2000) });
const confirmSchema = z.object({ confirmer: text(500), confirmedAt: z.string().trim().min(1).optional() });

export class ReleaseService {
  private repo: ReleaseRepository;
  constructor(private db: Db) { this.repo = new ReleaseRepository(db); }
  list() { return this.repo.list(); }
  create(input: unknown) {
    const data = createSchema.parse(input); let packageNo: string | null = null;
    if (data.objectType === '清单版本') {
      if (!data.bomVersionId) throw AppError.badRequest('清单发放必须引用 bomVersionId');
      const version = this.db.prepare(`SELECT v.status,v.packageNo,s.id AS snapshotId FROM bom_versions v LEFT JOIN snapshots s ON s.versionId=v.id WHERE v.id=$1`).get(data.bomVersionId) as any;
      if (!version || version.status !== '已发布' || !version.snapshotId || !version.packageNo) throw AppError.conflict('未发布清单或缺少快照，不能发放');
      packageNo = version.packageNo;
    }
    return this.repo.create({ ...data, releaseNo: data.releaseNo || nextNumber(this.db, 'releases', 'releaseNo', monthPrefix('RL'), 3),
      bomVersionId: data.bomVersionId ?? null, packageNo, supersedes: data.supersedes ?? null, channel: data.channel ?? null,
      evidence: data.evidence ?? null, recycleOld: data.recycleOld ? 1 : 0, createdAt: now() });
  }
  send(id: number, input: unknown) {
    const release = this.must(id); if (release.status !== '待发放') throw AppError.conflict('只有待发放单可以发送');
    const data = sendSchema.parse(input); const evidence = data.evidence ?? release.evidence;
    if (data.channel === 'IM' && !evidence?.trim()) throw AppError.conflict('IM 发放必须登记消息凭据');
    return this.repo.update(id, { status: '待确认', channel: data.channel, evidence: evidence ?? null });
  }
  confirm(id: number, input: unknown) {
    const release = this.must(id); if (release.status !== '待确认') throw AppError.conflict('只有待确认发放单可以确认');
    const data = confirmSchema.parse(input); return this.repo.update(id, { status: '已确认', confirmer: data.confirmer, confirmedAt: data.confirmedAt || now() });
  }
  void(id: number) {
    const release = this.must(id); if (!['待发放','待确认','已超期'].includes(release.status)) throw AppError.conflict('已确认或已作废发放单不可再次作废');
    return this.repo.update(id, { status: '已作废' });
  }
  private must(id: number) { const value = this.repo.find(id); if (!value) throw AppError.notFound('发放单不存在'); return value; }
}
