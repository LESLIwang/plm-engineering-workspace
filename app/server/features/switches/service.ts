import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now, today } from '../../core/http';
import { nextNumber } from '../../core/numbers';
import { approvalResultSchema, dateSchema, materialNumberSchema, optionalText, text } from '../../core/validation';
import { SwitchRepository } from './repository';

const createSchema = z.object({
  switchNo: z.string().trim().min(1).optional(), materialId: z.coerce.number().int().positive(),
  fromNumber: z.string().regex(/^03\.\d{5}$/, '切换来源必须为 03 研发料号'), toNumber: z.string().regex(/^01\.\d{4}$/, '切换目标必须为 01 生产料号'),
  triggerType: z.enum(['设计定版切换','试产启动切换','量产切换']), plannedTriggerDate: dateSchema,
  bomVersionId: z.coerce.number().int().positive().nullish(), batchId: z.coerce.number().int().positive().nullish(),
  applicant: text(100), technicalApprover: text(100), technicalResult: approvalResultSchema.nullish(),
  purchaseResult: approvalResultSchema.nullish(), deliveryResult: approvalResultSchema.nullish(),
  inventorySnapshot: optionalText(4000), supplySnapshot: optionalText(4000),
  disposalStrategy: z.enum(['消耗尽切换','时点切换','混合']), secondChecker: optionalText(100), checkResult: optionalText(2000), remark: optionalText(),
});
const transitionSchema = z.object({
  action: z.enum(['approve','execute','close','cancel','rollback']), technicalResult: approvalResultSchema.optional(),
  purchaseResult: approvalResultSchema.optional(), deliveryResult: approvalResultSchema.optional(), technicalApprover: text(100).optional(),
  inventorySnapshot: optionalText(4000), supplySnapshot: optionalText(4000), executionDate: dateSchema.optional(),
  secondChecker: optionalText(100), checkResult: optionalText(2000), remark: optionalText(),
});

export class SwitchService {
  private repo: SwitchRepository;
  constructor(private db: Db) { this.repo = new SwitchRepository(db); }
  list() { return this.repo.list(); }
  create(input: unknown) {
    const data = createSchema.parse(input);
    if (!this.db.prepare('SELECT id FROM materials WHERE id=$1').get(data.materialId)) throw AppError.badRequest('物料不存在');
    this.assertReferences(data.bomVersionId, data.batchId, false);
    const approved = data.technicalResult === '通过' && data.purchaseResult === '通过' && data.deliveryResult === '通过';
    return this.repo.create({ ...data, switchNo: data.switchNo || nextNumber(this.db, 'switches', 'switchNo', `SW-${new Date().getFullYear()}-`),
      bomVersionId: data.bomVersionId ?? null, batchId: data.batchId ?? null, technicalResult: data.technicalResult ?? null,
      purchaseResult: data.purchaseResult ?? null, deliveryResult: data.deliveryResult ?? null, inventorySnapshot: data.inventorySnapshot ?? null,
      supplySnapshot: data.supplySnapshot ?? null, secondChecker: data.secondChecker ?? null, checkResult: data.checkResult ?? null,
      status: approved ? '已通过' : '待审批', executionDate: null, rollbackOfId: null, consumptionTracked: data.disposalStrategy === '消耗尽切换' ? 1 : 0,
      remark: data.remark ?? null, createdAt: now() });
  }
  transition(id: number, input: unknown) {
    const data = transitionSchema.parse(input);
    const event = this.repo.find(id); if (!event) throw AppError.notFound('切换事件不存在');
    if (data.action === 'approve') {
      if (event.status !== '待审批') throw AppError.conflict('只有待审批切换可以审批');
      const values = { technicalResult: data.technicalResult ?? event.technicalResult, purchaseResult: data.purchaseResult ?? event.purchaseResult,
        deliveryResult: data.deliveryResult ?? event.deliveryResult, technicalApprover: data.technicalApprover ?? event.technicalApprover,
        inventorySnapshot: data.inventorySnapshot ?? event.inventorySnapshot, supplySnapshot: data.supplySnapshot ?? event.supplySnapshot };
      const approved = values.technicalResult === '通过' && values.purchaseResult === '通过' && values.deliveryResult === '通过';
      return this.repo.update(id, { ...values, status: approved ? '已通过' : '待审批' });
    }
    if (data.action === 'execute') {
      if (event.status !== '已通过') throw AppError.conflict('切换须三方审批全部通过后才能执行');
      if (event.technicalResult !== '通过' || event.purchaseResult !== '通过' || event.deliveryResult !== '通过') throw AppError.conflict('技术、采购、交付三方审批必须全部通过');
      const inventorySnapshot = data.inventorySnapshot ?? event.inventorySnapshot;
      const supplySnapshot = data.supplySnapshot ?? event.supplySnapshot;
      if (!inventorySnapshot?.trim() || !supplySnapshot?.trim()) throw AppError.conflict('切换执行前必须填写库存快照和供应快照');
      const executionDate = data.executionDate || today();
      const dates = this.assertReferences(event.bomVersionId, event.batchId, true);
      const earliest = [event.plannedTriggerDate, ...dates].sort().at(-1)!;
      if (executionDate < earliest) throw AppError.conflict(`执行日不能早于 ${earliest}（发布日、批次计划下达日、计划触发日取最晚）`);
      return this.repo.update(id, { status: '已执行', executionDate, inventorySnapshot, supplySnapshot,
        consumptionTracked: event.disposalStrategy === '消耗尽切换' ? 1 : 0 });
    }
    if (data.action === 'close') {
      if (event.status !== '已执行') throw AppError.conflict('只有已执行切换可以关闭');
      const secondChecker = data.secondChecker ?? event.secondChecker;
      const checkResult = data.checkResult ?? event.checkResult;
      if (!secondChecker?.trim() || !checkResult?.trim()) throw AppError.conflict('关闭前必须由第二核对人完成核对并填写结论');
      return this.repo.update(id, { status: '已关闭', secondChecker, checkResult, closedAt: now() });
    }
    if (data.action === 'cancel') {
      if (!['待审批','已通过'].includes(event.status)) throw AppError.conflict('已执行事件不可撤销，只能追加回退事件');
      return this.repo.update(id, { status: '已撤销', remark: data.remark ?? event.remark });
    }
    if (!['已执行','已关闭'].includes(event.status)) throw AppError.conflict('只有已执行或已关闭切换可以回退');
    const timestamp = now();
    return this.repo.create({ switchNo: nextNumber(this.db, 'switches', 'switchNo', `SW-${new Date().getFullYear()}-`),
      materialId: event.materialId, fromNumber: event.toNumber, toNumber: event.fromNumber, triggerType: event.triggerType,
      plannedTriggerDate: today(), bomVersionId: event.bomVersionId, batchId: event.batchId, applicant: event.applicant,
      technicalApprover: event.technicalApprover, technicalResult: '通过', purchaseResult: '通过', deliveryResult: '通过',
      inventorySnapshot: event.inventorySnapshot, supplySnapshot: event.supplySnapshot, disposalStrategy: event.disposalStrategy,
      status: '已回退', executionDate: today(), secondChecker: data.secondChecker ?? null, checkResult: data.checkResult ?? null,
      rollbackOfId: event.id, consumptionTracked: 0, remark: data.remark || `回退切换事件 ${event.switchNo}`, createdAt: timestamp });
  }
  private assertReferences(bomVersionId?: number | null, batchId?: number | null, requirePublished = false): string[] {
    const dates: string[] = [];
    if (bomVersionId) {
      const version = this.db.prepare(`SELECT v.status,v.releaseDate,s.id AS snapshotId FROM bom_versions v LEFT JOIN snapshots s ON s.versionId=v.id WHERE v.id=$1`).get(bomVersionId) as any;
      if (!version) throw AppError.badRequest('关联清单版本不存在');
      if (requirePublished && (version.status !== '已发布' || !version.snapshotId)) throw AppError.conflict('切换执行必须关联已发布清单及其不可变快照');
      if (version.releaseDate) dates.push(version.releaseDate);
    }
    if (batchId) {
      const batch = this.db.prepare('SELECT plannedOrderDate FROM trial_batches WHERE id=$1').get(batchId) as any;
      if (!batch) throw AppError.badRequest('关联试产批次不存在');
      dates.push(batch.plannedOrderDate);
    }
    return dates;
  }
}
