import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { monthPrefix, nextNumber } from '../../core/numbers';
import { closureItems, dateSchema, optionalText, text } from '../../core/validation';
import { ChangeRepository } from './repository';

const ecnSchema = z.object({
  ecnNo: z.string().trim().min(1).optional(), changeType: z.enum(['清单变更','物料切换','文档变更','替代引入','勘误']),
  level: z.enum(['一级重大','二级一般','三级紧急','四级勘误']), reason: text(2000), content: text(4000),
  materialIds: z.array(z.coerce.number().int().positive()).default([]), oldVersion: text(200), newVersion: optionalText(200), impact: optionalText(4000),
  approvalRecord: text(4000), plannedEffectiveDate: dateSchema, actualEffectiveDate: dateSchema.nullish(), trialBatchNo: optionalText(100),
  switchId: z.coerce.number().int().positive().nullish(), closureChecks: z.array(z.string()).default([]), emergencyEvidence: optionalText(4000),
}).superRefine((data, ctx) => {
  if (data.level === '三级紧急') {
    if (!/供应中断|质量安全|停线/.test(data.reason)) ctx.addIssue({ code: 'custom', path: ['reason'], message: '三级紧急仅限供应中断、质量安全或停线' });
    if (!data.emergencyEvidence?.trim()) ctx.addIssue({ code: 'custom', path: ['emergencyEvidence'], message: '三级紧急必须附现场证据' });
  }
});
const ecnTransition = z.object({ action: z.enum(['submit_review','approve','reject','close']), newVersion: optionalText(200),
  actualEffectiveDate: dateSchema.optional(), closureChecks: z.array(z.string()).optional(), approvalRecord: optionalText(4000) });
const deviationSchema = z.object({
  deviationNo: z.string().trim().min(1).optional(), batchId: z.coerce.number().int().positive(), bomVersionId: z.coerce.number().int().positive(),
  snapshotLineId: z.coerce.number().int().positive(), deviationType: z.enum(['特采','让步接收','手工工序','临时替代']),
  content: text(3000), reason: text(3000), qty: z.coerce.number().positive(), approvers: text(2000),
  status: z.enum(['已登记','试产中']).default('已登记'), remark: optionalText(),
});
const dispositionSchema = z.object({ disposition: z.enum(['纳入正式清单','回退','继续临时']), linkEcn: optionalText(100), expiryDate: dateSchema.nullish(), remark: optionalText() });
const routes: Record<string, string[]> = { '特采':['技术域','采购'], '让步接收':['质量','技术域'], '手工工序':['NPI','交付PM'], '临时替代':['技术域','NPI'] };

export class ChangeService {
  private repo: ChangeRepository;
  constructor(private db: Db) { this.repo = new ChangeRepository(db); }
  listEcns() { return this.repo.listEcns(); }
  createEcn(input: unknown) {
    const data = ecnSchema.parse(input); const timestamp = now();
    const dueAt = data.level === '三级紧急' ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() : null;
    return this.repo.createEcn({ ...data, ecnNo: data.ecnNo || nextNumber(this.db, 'ecns', 'ecnNo', monthPrefix('ECN'), 3),
      materialIds: JSON.stringify(data.materialIds), newVersion: data.newVersion ?? null, impact: data.impact ?? null,
      actualEffectiveDate: data.actualEffectiveDate ?? null, trialBatchNo: data.trialBatchNo ?? null, switchId: data.switchId ?? null,
      closureChecks: JSON.stringify(data.closureChecks), emergencyEvidence: data.emergencyEvidence ?? null, emergencyDueAt: dueAt,
      createdAt: timestamp, updatedAt: timestamp });
  }
  transitionEcn(id: number, input: unknown) {
    const data = ecnTransition.parse(input); const ecn = this.repo.findEcn(id); if (!ecn) throw AppError.notFound('ECN 不存在');
    if (data.action === 'submit_review') { this.assertStatus(ecn, '草稿'); return this.repo.updateEcn(id, { status: '审批中', approvalRecord: data.approvalRecord ?? ecn.approvalRecord, updatedAt: now() }); }
    if (data.action === 'reject') { this.assertStatus(ecn, '审批中'); return this.repo.updateEcn(id, { status: '已驳回', approvalRecord: data.approvalRecord ?? ecn.approvalRecord, updatedAt: now() }); }
    if (data.action === 'approve') {
      this.assertStatus(ecn, '审批中');
      if (ecn.level === '三级紧急' && ecn.emergencyDueAt && Date.now() > Date.parse(ecn.emergencyDueAt)) throw AppError.conflict('三级紧急变更已超过 24 小时补审时限');
      return this.repo.updateEcn(id, { status: '已生效', actualEffectiveDate: data.actualEffectiveDate || now().slice(0,10), newVersion: data.newVersion ?? ecn.newVersion,
        approvalRecord: data.approvalRecord ?? ecn.approvalRecord, updatedAt: now() });
    }
    this.assertStatus(ecn, '已生效');
    const checks = data.closureChecks ?? ecn.closureChecks;
    const missing = closureItems.filter((item) => !checks.includes(item));
    if (missing.length) throw AppError.conflict(`ECN 关闭核对项未完成：${missing.join('、')}`);
    const newVersion = data.newVersion ?? ecn.newVersion;
    if (!newVersion || !this.db.prepare("SELECT id FROM bom_versions WHERE (version=$1 OR packageNo=$2 OR code=$3) AND status='已发布'").get(newVersion,newVersion,newVersion)) throw AppError.conflict('ECN 关闭前必须关联已发布的新版本');
    const pending = this.db.prepare("SELECT COUNT(*) AS count FROM deviations WHERE linkEcn=$1 AND (disposition IS NULL OR status NOT IN ('已处置','已失效'))").get(ecn.ecnNo) as any;
    if (pending.count > 0) throw AppError.conflict('关联试产偏离尚未全部处置');
    return this.repo.updateEcn(id, { status: '已关闭', newVersion, closureChecks: JSON.stringify(checks), updatedAt: now() });
  }
  listDeviations() { return this.repo.listDeviations(); }
  createDeviation(input: unknown) {
    const data = deviationSchema.parse(input); this.assertApprovers(data.deviationType, data.approvers);
    const version = this.db.prepare(`SELECT v.status,v.productId,s.id AS snapshotId FROM bom_versions v LEFT JOIN snapshots s ON s.versionId=v.id WHERE v.id=$1`).get(data.bomVersionId) as any;
    if (!version || version.status !== '已发布' || !version.snapshotId) throw AppError.conflict('偏离只能引用已发布清单快照');
    const line = this.db.prepare('SELECT id FROM snapshot_lines WHERE id=$1 AND snapshotId=$2 AND versionId=$3').get(data.snapshotLineId,version.snapshotId,data.bomVersionId);
    if (!line) throw AppError.badRequest('快照行不属于该已发布清单');
    const batch = this.db.prepare('SELECT productId FROM trial_batches WHERE id=$1').get(data.batchId) as any;
    if (!batch) throw AppError.badRequest('试产批次不存在');
    if (batch.productId !== version.productId) throw AppError.conflict('试产批次与清单产品不一致');
    return this.repo.createDeviation({ ...data, deviationNo: data.deviationNo || nextNumber(this.db, 'deviations', 'deviationNo', 'DEV-'),
      remark: data.remark ?? null, createdAt: now() });
  }
  disposition(id: number, input: unknown) {
    const deviation = this.repo.findDeviation(id); if (!deviation) throw AppError.notFound('偏离不存在');
    if (deviation.disposition) throw AppError.conflict('已处置偏离不可重复处置');
    const data = dispositionSchema.parse(input);
    if (data.disposition === '纳入正式清单' && !data.linkEcn) throw AppError.conflict('纳入正式清单必须关联有效 ECN');
    if (data.linkEcn && !this.db.prepare('SELECT id FROM ecns WHERE ecnNo=$1').get(data.linkEcn)) throw AppError.conflict('关联 ECN 不存在');
    if (data.disposition === '继续临时' && !data.expiryDate) throw AppError.conflict('继续临时必须填写到期日');
    return this.repo.updateDeviation(id, { disposition: data.disposition, linkEcn: data.linkEcn ?? null,
      expiryDate: data.disposition === '继续临时' ? data.expiryDate : null, status: '已处置', remark: data.remark ?? deviation.remark });
  }
  private assertApprovers(type: string, approvers: string) {
    const missing = routes[type].filter((role) => !approvers.includes(role));
    if (missing.length) throw AppError.badRequest(`${type}审批路由缺少：${missing.join('、')}`, missing.map((field) => ({ field: 'approvers', message: `缺少${field}审批角色` })));
  }
  private assertStatus(ecn: any, expected: string) { if (ecn.status !== expected) throw AppError.conflict(`ECN 当前状态为${ecn.status}，必须为${expected}`); }
}
