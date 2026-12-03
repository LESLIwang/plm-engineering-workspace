import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { nextNumber } from '../../core/numbers';
import { text } from '../../core/validation';
import type { Db } from '../../core/database';
import { CatalogRepository } from './repository';
import { MaterialBomService } from '../material-bom/service';
import { syncWorkflowNode } from '../material-md/sync';
import { buildTemplate, parseWorkbook, validateRows, type ParsedRow } from './import';

const LEVELS = ['A', 'B', 'C', 'D'] as const;
const UNITS = ['个', '套', '件', '米', '千克', '卷', '批', '台', '片'] as const;
const LIFECYCLES = ['草稿', '流程中', '发布', '废止'] as const;

const MATERIAL_NAME_BLACKLIST = /[\\/:*?"<>|[\]{}#%／＼：＊？＂＜＞｜［］｛｝＃％]/;

const nameSchema = z.string().trim().min(1, '物料名称必填').max(200, '物料名称不超过 200 字')
  .refine((value) => !MATERIAL_NAME_BLACKLIST.test(value), '物料名称不能包含 \\ / : * ? " < > | 等字符');

const materialCreateSchema = z.object({
  name: nameSchema,
  spec: text(500),
  categoryId: z.coerce.number().int().positive('请选择物料分类'),
  level: z.enum(LEVELS).default('C'),
  supplyType: z.string().trim().min(1, '供应属性必填'),
  unit: z.enum(UNITS).default('个'),
  unitPrice: z.coerce.number().min(0, '单价不能为负').nullish(),
  keyAttributes: text(1000).optional(),
  drawingNo: text(100).optional(),
});

const materialPatchSchema = materialCreateSchema.partial().extend({
  reason: text(500).optional(),
}).refine((data) => Object.keys(data).filter((key) => key !== 'reason').length > 0, '至少提供一个修改字段');

const categorySchema = z.object({
  code: z.string().trim().min(1).max(20).transform((value) => value.toUpperCase()),
  name: z.string().trim().min(1).max(50),
  parentId: z.coerce.number().int().positive().nullish(),
  prefix: z.string().trim().min(1).max(6).transform((value) => value.toUpperCase()),
  digitWidth: z.coerce.number().int().min(1).max(10),
  seqStart: z.coerce.number().int().min(0).default(1),
  supplyOptions: z.array(z.string().trim().min(1)).min(1, '至少允许一种供应属性'),
  sortOrder: z.coerce.number().int().default(0),
  active: z.coerce.boolean().default(true),
});

const maturitySchema = z.object({
  target: z.enum(['T1', 'T2', 'T3']),
  approver: z.string().trim().min(1, '请填写审批人'),
  note: text(500).optional(),
  triggerType: z.enum(['产品级联', '独立升级']).default('独立升级'),
});

const MATURITY_ORDER: Record<string, number> = { T1: 1, T2: 2, T3: 3 };

/** 操作者身份：有 id 与管理员标记时，归属校验才生效（内部调用可省略） */
export type ActorRef = { id: number; isAdmin: boolean };

export class CatalogService {
  private repo: CatalogRepository;
  private bom: MaterialBomService;
  constructor(private db: Db) {
    this.repo = new CatalogRepository(db);
    this.bom = new MaterialBomService(db);
  }

  // ================= 分类与编码规则 =================
  listCategories() {
    // 顺带算出下一个号是多少，配置页据此预览编码式样
    return (this.repo.listCategories() as any[]).map((item) => {
      const next = Number(item.nextValue ?? item.seqStart ?? 1);
      return {
        ...item,
        supplyOptionsList: JSON.parse(item.supplyOptions || '[]'),
        previewNo: `${item.prefix}${String(next).padStart(item.digitWidth, '0')}`,
        totalWidth: item.prefix.length + item.digitWidth,
      };
    });
  }

  createCategory(input: unknown) {
    const data = categorySchema.parse(input);
    if (this.repo.findCategoryByCode(data.code)) throw AppError.conflict('分类代码已存在');
    const duplicatePrefix = (this.repo.listCategories() as any[])
      .find((item) => item.prefix === data.prefix && item.digitWidth === data.digitWidth);
    if (duplicatePrefix) throw AppError.conflict(`前缀 ${data.prefix} 配 ${data.digitWidth} 位已被「${duplicatePrefix.name}」占用`);
    return this.repo.createCategory({
      code: data.code, name: data.name, parentId: data.parentId ?? null,
      prefix: data.prefix, digitWidth: data.digitWidth, seqStart: data.seqStart,
      supplyOptions: JSON.stringify(data.supplyOptions), sortOrder: data.sortOrder,
      active: data.active ? 1 : 0, createdAt: now(),
    });
  }

  updateCategory(id: number, input: unknown) {
    const category = this.repo.findCategory(id);
    if (!category) throw AppError.notFound('物料分类不存在');
    const partial = categorySchema.partial().parse(input);
    const patch: any = { ...partial };
    if (partial.supplyOptions) patch.supplyOptions = JSON.stringify(partial.supplyOptions);
    if (partial.active !== undefined) patch.active = partial.active ? 1 : 0;

    // 编码规则变更只影响后续新号，不重编历史料号；已发号的分类不允许改前缀与位宽
    const issued = this.repo.list({ categoryId: id, page: 1, size: 1 }).total;
    if (issued > 0 && ((partial.prefix && partial.prefix !== category.prefix)
      || (partial.digitWidth && partial.digitWidth !== category.digitWidth))) {
      throw AppError.conflict('该分类已发出料号，前缀与位宽不可更改；如需调整请新建分类');
    }
    return this.repo.updateCategory(id, patch);
  }

  // ================= 物料 =================
  list(query: unknown) {
    const data = z.object({
      q: z.string().trim().optional(),
      categoryId: z.coerce.number().int().positive().optional(),
      lifecycle: z.enum(LIFECYCLES).optional(),
      page: z.coerce.number().int().min(1).default(1),
      size: z.coerce.number().int().min(1).max(200).default(50),
    }).parse(query ?? {});
    const result = this.repo.list(data);
    return { ...result, page: data.page, size: data.size };
  }

  options() { return this.repo.options(); }

  find(id: number) {
    const material = this.repo.find(id);
    if (!material) throw AppError.notFound('物料不存在');
    return material;
  }

  create(input: unknown, actor: string, actorRef?: ActorRef) {
    const data = materialCreateSchema.parse(input);
    const category = this.requireCategory(data.categoryId);
    this.assertSupplyType(category, data.supplyType);

    const at = now();
    const created = this.repo.create({
      uid: randomUUID(),
      materialNo: null,
      name: data.name,
      spec: data.spec,
      categoryId: data.categoryId,
      level: data.level,
      supplyType: data.supplyType,
      unit: data.unit,
      unitPrice: data.unitPrice ?? null,
      keyAttributes: data.keyAttributes ?? null,
      drawingNo: data.drawingNo ?? null,
      owner: actor,
      ownerId: actorRef?.id ?? null,
      createdById: actorRef?.id ?? null,
      lifecycle: '草稿',
      createdAt: at,
      updatedAt: at,
    });
    this.repo.audit({
      materialId: created!.id, revisionId: null, field: '物料', oldValue: null,
      newValue: data.name, reason: '新建物料', actor, source: '界面', at,
    });
    return created;
  }

  update(id: number, input: unknown, actor: string, actorRef?: ActorRef) {
    const material = this.find(id) as any;
    this.assertOwner(material, actorRef);
    if (material.lifecycle === '流程中') throw AppError.conflict('物料处于流程中，字段已冻结');
    if (material.lifecycle === '废止') throw AppError.conflict('已废止物料不可修改');

    const data = materialPatchSchema.parse(input) as any;
    const { reason, ...fields } = data;

    if (fields.categoryId && fields.categoryId !== material.categoryId) {
      if (material.lifecycle !== '草稿') throw AppError.conflict('已发布物料不可更改分类，请废止后新建');
      if (material.materialNo) throw AppError.conflict('已发号物料不可更改分类，请新建物料');
      this.requireCategory(fields.categoryId);
    }
    if (fields.supplyType) {
      const category = this.requireCategory(fields.categoryId ?? material.categoryId);
      this.assertSupplyType(category, fields.supplyType);
    }

    // 关键字段变更必须给原因
    const critical = ['name', 'spec', 'categoryId', 'supplyType', 'level', 'unit'];
    const touched = critical.filter((key) => key in fields && String(fields[key] ?? '') !== String(material[key] ?? ''));
    if (touched.length && !reason) throw AppError.badRequest(`修改 ${touched.join('、')} 必须填写变更原因`);

    const patch: any = { ...fields, updatedAt: now() };
    if ('keyAttributes' in fields) patch.keyAttributes = fields.keyAttributes ?? null;
    if ('drawingNo' in fields) patch.drawingNo = fields.drawingNo ?? null;
    if ('unitPrice' in fields) patch.unitPrice = fields.unitPrice ?? null;

    return this.db.transaction(() => {
      const updated = this.repo.update(id, patch);
      for (const key of Object.keys(fields)) {
        const before = material[key];
        const after = fields[key];
        if (String(before ?? '') === String(after ?? '')) continue;
        this.repo.audit({
          materialId: id, revisionId: null, field: key, oldValue: before ?? null,
          newValue: after ?? null, reason: reason ?? null, actor, source: '界面', at: now(),
        });
      }
      return updated;
    })();
  }

  /** 提交申请：此时才分配料号，提交前不给号 */
  submit(id: number, actor: string, actorRef?: ActorRef) {
    const material = this.find(id) as any;
    this.assertOwner(material, actorRef);
    if (material.lifecycle !== '草稿') throw AppError.conflict('仅草稿态物料可提交申请');
    if (material.materialNo) throw AppError.conflict('该物料已取得料号');
    this.assertComplete(material);

    return this.db.transaction(() => {
      const at = now();
      const materialNo = this.allocateNumber(material.categoryId);
      const updated = this.repo.assignNumber(id, materialNo, at);
      // 取号即开工作副本：规格、图纸、BOM 都要挂在版本上才有地方放。
      // 发布时这一行补上版本号与成熟度，id 不变，BOM 行自动跟着变为"已发布版本的 BOM"。
      if (!this.repo.editRevision(id)) {
        this.repo.createRevision({
          materialId: id, seq: 0, revisionNo: null, maturity: null, status: '草稿',
          spec: material.spec, specAttrs: null, changeReason: '新建物料',
          createdBy: actor, createdAt: at, releasedBy: null, releasedAt: null,
        });
      }
      this.repo.audit({
        materialId: id, revisionId: null, field: 'materialNo', oldValue: null,
        newValue: materialNo, reason: '提交申请并取号', actor, source: '界面', at,
      });
      return updated;
    })();
  }

  /** 发布：生成不可变版本，成熟度 T1 */
  publish(id: number, actor: string, actorRef?: ActorRef) {
    const material = this.find(id) as any;
    this.assertOwner(material, actorRef);
    if (material.lifecycle === '废止') throw AppError.conflict('已废止物料不可发布');
    if (material.lifecycle === '流程中') throw AppError.conflict('物料正在流程中，请先完成审批');
    if (!material.materialNo) throw AppError.conflict('请先提交申请取得料号后再发布');
    this.assertComplete(material);

    return this.db.transaction(() => {
      const at = now();
      let edit = this.repo.editRevision(id);
      if (!edit) {
        edit = this.repo.createRevision({
          materialId: id, seq: 0, revisionNo: null, maturity: null, status: '草稿',
          spec: material.spec, specAttrs: null, changeReason: null,
          createdBy: actor, createdAt: at, releasedBy: null, releasedAt: null,
        });
      }
      // 发布门槛：本版本 BOM 里的每个子件都必须已发布（否则不允许引用未发布件）
      this.bom.assertReadyForPublish(edit.id);
      const latest = this.repo.latestReleased(id);
      const revisionNo = this.nextRevisionNo(latest?.revisionNo ?? null);
      const seq = this.repo.revisionCount(id) + 1;
      const published = this.repo.publishRevision(edit.id, revisionNo, seq, actor, at);
      this.repo.update(id, { lifecycle: '发布', spec: published.spec, updatedAt: at });

      this.repo.audit({
        materialId: id, revisionId: published.id, field: '发布', oldValue: latest?.revisionNo ?? null,
        newValue: `${revisionNo}-T1`, reason: '发布', actor, source: '界面', at,
      });
      this.recordWorkflow('物料', id, '发布', actor, actorRef, `${revisionNo}-T1`);
      this.enqueueErp(latest ? '料号升版' : '料号新建', material, published, actor, at);
      return this.repo.find(id);
    })();
  }

  /** 升版：从最新发布版本派生出编辑态，等待再次发布 */
  revise(id: number, input: unknown, actor: string, actorRef?: ActorRef) {
    const data = z.object({
      reason: text(500).refine((value) => value.trim().length > 0, '升版必须填写原因'),
    }).parse(input);
    const material = this.find(id) as any;
    this.assertOwner(material, actorRef);
    if (material.lifecycle !== '发布') throw AppError.conflict('仅已发布物料可升版');

    const latest = this.repo.latestReleased(id);
    if (!latest) throw AppError.conflict('未找到已发布版本');
    this.nextRevisionNo(latest.revisionNo);  
    if (this.repo.editRevision(id)) throw AppError.conflict('已存在编辑态，请先完成发布');

    return this.db.transaction(() => {
      const at = now();
      const edit = this.repo.createRevision({
        materialId: id, seq: 0, revisionNo: null, maturity: null, status: '草稿',
        spec: latest.spec, specAttrs: latest.specAttrs, changeReason: data.reason,
        createdBy: actor, createdAt: at, releasedBy: null, releasedAt: null,
      });
      // 编辑态默认拉取各子件的最新发布版本（不是最高成熟度版本）
      const copied = this.bom.copyToRevision(latest.id, edit.id);
      this.repo.update(id, { lifecycle: '草稿', spec: latest.spec, updatedAt: at });
      if (copied.copied || copied.skipped.length) {
        this.repo.audit({
          materialId: id, revisionId: edit.id, field: 'BOM 继承',
          oldValue: latest.revisionNo,
          newValue: `${copied.copied} 行${copied.skipped.length ? `，${copied.skipped.length} 个子件无发布版本已跳过` : ''}`,
          reason: data.reason, actor, source: '系统', at,
        });
      }
      this.repo.audit({
        materialId: id, revisionId: edit.id, field: '升版', oldValue: latest.revisionNo,
        newValue: '编辑态', reason: data.reason, actor, source: '界面', at,
      });
      this.recordWorkflow('物料', id, '升版', actor, actorRef, data.reason);
      return this.repo.find(id);
    })();
  }

  /** 废止：有上级零组件引用时禁止；关联文档随废；不级联下级零组件 */
  obsolete(id: number, input: unknown, actor: string, actorRef?: ActorRef) {
    const data = z.object({
      reason: text(500).refine((value) => value.trim().length > 0, '废止必须填写原因'),
    }).parse(input);
    const material = this.find(id) as any;
    this.assertOwner(material, actorRef);
    if (material.lifecycle === '废止') throw AppError.conflict('该物料已废止');

    // 旧的产品级 BOM 引用 + 新的物料级 BOM 引用，两边都要查
    const legacyWorking = this.repo.whereUsed(id, 'working');
    const legacyReleased = this.repo.whereUsed(id, 'released');
    const bomWorking = this.bom.whereUsed(id).filter((row: any) => row.revisionNo == null);
    const bomReleased = this.bom.whereUsed(id).filter((row: any) => row.revisionNo != null);
    const total = legacyWorking.length + legacyReleased.length + bomWorking.length + bomReleased.length;
    if (total > 0) {
      const detail = [
        ...legacyWorking.map((row: any) => `${row.productCode ?? ''} ${row.version ?? ''}${row.track ? `-${row.track}` : ''}`.trim()),
        ...legacyReleased.map((row: any) => `${row.productCode ?? ''} ${row.version ?? ''}${row.track ? `-${row.track}` : ''}`.trim()),
        ...bomWorking.map((row: any) => `${row.materialNo ?? ''} ${row.name ?? ''}（编辑中）`.trim()),
        ...bomReleased.map((row: any) => `${row.materialNo ?? ''} ${row.name ?? ''}/${row.revisionNo ?? ''}`.trim()),
      ].filter(Boolean).slice(0, 5).join('、');
      const more = total > 5 ? ' 等' : '';
      throw AppError.conflict(
        `该料号仍被 ${total} 处上级零组件引用（${detail}${more}），请先解除引用后再废止`,
      );
    }

    return this.db.transaction(() => {
      const at = now();
      this.repo.update(id, { lifecycle: '废止', updatedAt: at });
      // 未发布的编辑态是工作副本，没有历史价值：废止时一并清除（其 BOM 行随外键级联删除）。
      // 不能标成"作废"——无版本号的行只允许"草稿"状态，这是表结构约束。
      const edit = this.repo.editRevision(id);
      if (edit) {
        this.repo.deleteRevision(edit.id);
        this.repo.audit({
          materialId: id, revisionId: null, field: '编辑态', oldValue: '未发布工作副本',
          newValue: '已随废止删除', reason: data.reason, actor, source: '系统', at,
        });
      }
      this.repo.obsoleteDocuments(id);
      this.repo.audit({
        materialId: id, revisionId: null, field: 'lifecycle', oldValue: material.lifecycle,
        newValue: '废止', reason: data.reason, actor, source: '界面', at,
      });
      this.recordWorkflow('物料', id, '废止', actor, actorRef, data.reason);
      this.enqueueErp('料号废止', material, null, actor, at);
      return this.repo.find(id);
    })();
  }

  // ================= 影响面预览 =================

  /** BOM 行摘要：钉住的子件版本 + 该子件当前的最新发布版本，供影响面计算（一次查询，无 N+1） */
  private bomLineSummary(revisionId: number) {
    return this.db.prepare(`
      SELECT l.id, l.childMaterialId, l.qty,
        m.materialNo AS childNo, m.name AS childName,
        r.revisionNo AS pinnedNo,
        (SELECT x.revisionNo FROM material_revisions x
          WHERE x.materialId = l.childMaterialId AND x.revisionNo IS NOT NULL AND x.status = '冻结'
          ORDER BY x.seq DESC LIMIT 1) AS latestNo
      FROM material_bom_lines l
      JOIN materials m ON m.id = l.childMaterialId
      LEFT JOIN material_revisions r ON r.id = l.childRevisionId
      WHERE l.revisionId = $1
      ORDER BY l.id
    `).all(revisionId) as any[];
  }

  /** 同一子件在 BOM 里可能占多行（不同位号），影响面按子件去重后呈现 */
  private distinctChildren(lines: any[]) {
    const map = new Map<number, any>();
    for (const line of lines) if (!map.has(line.childMaterialId)) map.set(line.childMaterialId, line);
    return [...map.values()];
  }

   
  impact(id: number, action: string) {
    if (!['publish', 'revise', 'obsolete'].includes(action)) {
      throw AppError.badRequest('未知动作，仅支持 publish（发布）/ revise（升版）/ obsolete（废止）');
    }
    const material = this.find(id) as any;
    const blocks: Array<{ level: '拦截' | '提示'; text: string }> = [];
    const detail: Record<string, unknown> = { references: [], versionChanges: [], skipped: [] };

    if (action === 'obsolete') {
      // 与 obsolete() 的守卫同一套查询：预览说能删，执行就一定能删
      const legacyWorking = this.repo.whereUsed(id, 'working');
      const legacyReleased = this.repo.whereUsed(id, 'released');
      const bomUsed = this.bom.whereUsed(id) as any[];
      const bomWorking = bomUsed.filter((row) => row.revisionNo == null);
      const bomReleased = bomUsed.filter((row) => row.revisionNo != null);
      const total = legacyWorking.length + legacyReleased.length + bomWorking.length + bomReleased.length;
      detail.references = [
        ...bomReleased.map((row: any) => ({ kind: '物料级 BOM（已发布）', label: `${row.materialNo ?? ''} ${row.name ?? ''} / ${row.revisionNo}`.trim(), qty: row.qty })),
        ...bomWorking.map((row: any) => ({ kind: '物料级 BOM（编辑中）', label: `${row.materialNo ?? ''} ${row.name ?? ''}（编辑中）`.trim(), qty: row.qty })),
        ...legacyReleased.map((row: any) => ({ kind: '旧产品级清单（已发布）', label: `${row.productCode ?? ''} ${row.productName ?? ''} ${row.version ?? ''}`.trim(), qty: row.qty })),
        ...legacyWorking.map((row: any) => ({ kind: '旧产品级清单（工作中）', label: `${row.productCode ?? ''} ${row.productName ?? ''} ${row.version ?? ''}`.trim(), qty: row.qty })),
      ];
      if (material.lifecycle === '废止') blocks.push({ level: '拦截', text: '该物料已经是废止状态。' });
      if (total > 0) blocks.push({ level: '拦截', text: `仍被 ${total} 处上级零组件引用，废止会被拒绝。要先处理引用方。` });
      const documents = Number((this.db.prepare("SELECT COUNT(*) AS c FROM documents WHERE materialId=$1 AND scope='library' AND status != '已作废'").get(id) as any).c);
      if (documents > 0) blocks.push({ level: '提示', text: `${documents} 份关联文档会随废止一并作废。` });
      if (this.repo.editRevision(id)) blocks.push({ level: '提示', text: '未发布的编辑态是工作副本，会随废止一并删除。' });
      detail.documents = documents;
      detail.referenceCount = total;
    }

    if (action === 'publish') {
      const latest = this.repo.latestReleased(id);
      const edit = this.repo.editRevision(id);
      detail.firstPublish = !latest;
      detail.nextVersion = this.nextRevisionNo(latest?.revisionNo ?? null);
      if (material.lifecycle === '废止') blocks.push({ level: '拦截', text: '已废止物料不可发布。' });
      else if (material.lifecycle === '流程中') blocks.push({ level: '拦截', text: '物料正在流程中，要等审批完成才能发布。' });
      if (material.materialNo == null) blocks.push({ level: '拦截', text: '尚未取得料号。' });
      if (!edit) {
        blocks.push({ level: '拦截', text: '没有可发布的编辑态版本。' });
      } else {
        const lines = this.bomLineSummary(edit.id);
        detail.bomLines = lines.length;
        const unpublished = this.distinctChildren(lines.filter((line) => !line.pinnedNo));
        const outdated = this.distinctChildren(lines.filter((line) => line.pinnedNo && line.latestNo && line.pinnedNo !== line.latestNo));
        detail.unpublished = unpublished.map((line) => ({ childNo: line.childNo, childName: line.childName }));
        detail.versionChanges = outdated.map((line) => ({ childNo: line.childNo, childName: line.childName, from: line.pinnedNo, to: line.latestNo }));
        if (unpublished.length) {
          const names = unpublished.map((line) => `${line.childNo ?? '未取号'} ${line.childName}`).slice(0, 5).join('、');
          blocks.push({ level: '拦截', text: `${unpublished.length} 个子件尚未发布（${names}${unpublished.length > 5 ? ' 等' : ''}），发布前必须先发布它们。` });
        }
        if (outdated.length) {
          blocks.push({ level: '提示', text: `${outdated.length} 个子件的引用版本落后于其最新发布版；发布后按现状冻结，要跟新版请先在 BOM 里更新。` });
        }
        if (!blocks.some((block) => block.level === '拦截')) {
          blocks.push({ level: '提示', text: `发布后将生成 ${detail.nextVersion}-T1，BOM 随之冻结，要改结构需重新升版。` });
        }
      }
    }

    if (action === 'revise') {
      const latest = this.repo.latestReleased(id);
      if (material.lifecycle !== '发布') blocks.push({ level: '拦截', text: `只有已发布物料可升版，当前状态为「${material.lifecycle}」。` });
      if (this.repo.editRevision(id)) blocks.push({ level: '拦截', text: '已有修改中的编辑态，要先发布或废止它才能再升版。' });
      if (!latest) {
        blocks.push({ level: '拦截', text: '还没有已发布版本，没有可继承的结构。' });
      } else {
        try { this.nextRevisionNo(latest.revisionNo); } catch (error) {
          blocks.push({ level: '拦截', text: error instanceof Error ? error.message : '版本号已达上限' });
        }
        const lines = this.bomLineSummary(latest.id);
        detail.fromVersion = latest.revisionNo;
        detail.nextVersion = this.nextRevisionNo(latest.revisionNo);
        detail.lines = lines.length;
        // 升版继承时，子件自动换成各自的最新发布版本（copyToRevision 的行为）；这里提前把变化列出来
        const changes = this.distinctChildren(lines.filter((line) => line.latestNo && line.pinnedNo !== line.latestNo));
        const skipped = this.distinctChildren(lines.filter((line) => !line.latestNo));
        detail.versionChanges = changes.map((line) => ({ childNo: line.childNo, childName: line.childName, from: line.pinnedNo ?? '未发布', to: line.latestNo }));
        detail.skipped = skipped.map((line) => ({ childNo: line.childNo, childName: line.childName }));
        if (changes.length) {
          blocks.push({ level: '提示', text: `继承 ${lines.length} 行结构，其中 ${changes.length} 个子件会自动跟到最新发布版本（明细见下表）。` });
        }
        if (skipped.length) {
          const names = skipped.map((line) => `${line.childNo ?? '未取号'} ${line.childName}`).slice(0, 5).join('、');
          blocks.push({ level: '拦截', text: `${skipped.length} 个子件没有任何已发布版本（${names}${skipped.length > 5 ? ' 等' : ''}），这些行升版后会丢失，先把它们发布掉。` });
        }
        if (!blocks.some((block) => block.level === '拦截')) {
          blocks.push({ level: '提示', text: '已发布版本的上级引用不受影响——BOM 钉住的是具体版本，不会跟着变。' });
        }
      }
    }

    return {
      action, materialNo: material.materialNo, name: material.name, lifecycle: material.lifecycle,
      blocked: blocks.some((block) => block.level === '拦截'), blocks, ...detail,
    };
  }

  // ================= 成熟度 =================
  upgradeMaturity(revisionId: number, input: unknown, actor: string) {
    const hasStableModel = this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'md_material_revision'",
    ).get();
    if (hasStableModel && this.db.prepare('SELECT 1 FROM md_material_revision WHERE id = ?').get(revisionId)) {
      throw AppError.conflict(
        '新物料模型的成熟度只能走 NPI 发起、SQE 确认、物料管理员办理的受控流程；旧通用修改接口已禁止直改',
      );
    }
    const data = maturitySchema.parse(input);
    const revision = this.repo.findRevision(revisionId);
    if (!revision) throw AppError.notFound('物料版本不存在');
    if (revision.status !== '冻结') throw AppError.conflict('只有已发布版本可变更成熟度');
    const current = revision.maturity ?? null;
    if (current && MATURITY_ORDER[data.target] <= MATURITY_ORDER[current]) {
      throw AppError.conflict(`成熟度只能上升：当前 ${current}，目标 ${data.target}`);
    }

    return this.db.transaction(() => {
      const at = now();
      const updated = this.repo.setMaturity(revisionId, data.target);
      this.repo.recordMaturity({
        revisionId, fromMaturity: current, toMaturity: data.target,
        triggerType: data.triggerType, triggerMaterialNo: null,
        approver: data.approver, approvedAt: at, note: data.note ?? null,
      });
      this.repo.audit({
        materialId: revision.materialId, revisionId, field: 'maturity',
        oldValue: current, newValue: data.target, reason: data.note ?? '成熟度变更',
        actor, source: data.triggerType === '产品级联' ? '级联' : '界面', at,
      });
      const material = this.repo.find(revision.materialId) as any;
      if (material) this.enqueueErp('成熟度变更', material, updated, actor, at);
      return updated;
    })();
  }

  maturityHistory(revisionId: number) {
    if (!this.repo.findRevision(revisionId)) throw AppError.notFound('物料版本不存在');
    return this.repo.maturityList(revisionId);
  }

  // ================= 反查与留痕 =================
  whereUsed(id: number, input: unknown) {
    const material = this.find(id) as any;
    const { scope } = z.object({ scope: z.enum(['released', 'working']).default('released') }).parse(input);
    return (this.repo.whereUsed(id, scope) as any[]).map((row) => ({
      ...row, id: `${scope}-${row.bomVersionId}-${row.lineId}`,
      materialNumber: material.materialNo, source: scope,
    }));
  }

  auditList(id: number) {
    this.find(id);
    return this.repo.auditList(id);
  }

  // ================= ERP 队列 =================
  listErpQueue(query: unknown) {
    const { status } = z.object({
      status: z.enum(['待录入', '已录入', '已忽略', '失败']).optional(),
    }).parse(query ?? {});
    return this.repo.listErpQueue(status);
  }

  markErp(id: number, input: unknown, actor: string) {
    const data = z.object({
      status: z.enum(['已录入', '已忽略']),
      note: text(200).optional(),
    }).parse(input);
    if (data.status === '已忽略' && !data.note) throw AppError.badRequest('忽略需填写原因');
    return this.repo.markErp(id, data.status, actor, data.note ?? null, now());
  }

  // ================= Excel 导入 =================
  async importTemplate() { return buildTemplate(this.repo.listCategories() as any[]); }

  async previewImport(buffer: Buffer) {
    const rows = await parseWorkbook(buffer).catch(() => {
      throw AppError.badRequest('文件读不出来：请另存为 .xlsx 后再试（不支持旧版 .xls）');
    });
    if (!rows.length) throw AppError.badRequest('没读到数据行：请用导入模板填写，并确认表头含「物料名称」「规格型号」');
    const validated = validateRows(rows, this.importContext());
    return {
      rows: validated,
      summary: {
        total: validated.length,
        importable: validated.filter((row) => !row.errors.length).length,
        invalid: validated.filter((row) => row.errors.length).length,
        duplicate: validated.filter((row) => row.duplicate).length,
      },
    };
  }

  commitImport(input: unknown, actor: string, actorRef?: ActorRef) {
    const payload = z.object({
      duplicateMode: z.enum(['skip', 'update']).default('skip'),
      allocate: z.coerce.boolean().default(true),
      rows: z.array(z.object({
        rowNo: z.coerce.number().int().nonnegative().optional(),
        values: z.record(z.string(), z.any()),
      })).min(1, '没有可导入的行'),
    }).parse(input);

    const ctx = this.importContext();
    const validated = validateRows(payload.rows as ParsedRow[], ctx);
    const usable = validated.filter((row) => !row.errors.length && (!row.duplicate || payload.duplicateMode === 'update'));

    let created = 0; let updated = 0; let numbered = 0;

    this.db.transaction(() => {
      const at = now();
      for (const row of usable) {
        const value = row.values;
        const category = ctx.categoryByName.get((value.category ?? '').trim())!;
        const level = ((value.level ?? 'C').trim().toUpperCase() || 'C') as any;
        const fields = {
          name: (value.name ?? '').trim(),
          spec: (value.spec ?? '').trim(),
          categoryId: category.id,
          level,
          supplyType: (value.supplyType ?? '').trim(),
          unit: (value.unit ?? '个').trim() || '个',
          unitPrice: value.unitPrice ? Number(value.unitPrice) : null,
          owner: actor,
          ownerId: actorRef?.id ?? null,
          createdById: actorRef?.id ?? null,
        };

        if (row.duplicate && row.existingId) {
          this.repo.update(row.existingId, { ...fields, updatedAt: at });
          this.repo.audit({
            materialId: row.existingId, revisionId: null, field: '导入更新', oldValue: null,
            newValue: fields.name, reason: 'Excel 导入覆盖', actor, source: '导入', at,
          });
          updated += 1;
          continue;
        }

        const material = this.repo.create({
          uid: randomUUID(), materialNo: null, ...fields,
          ownerId: actorRef?.id ?? null, createdById: actorRef?.id ?? null,
          keyAttributes: null, drawingNo: null, lifecycle: '草稿', createdAt: at, updatedAt: at,
        });
        created += 1;
        if (payload.allocate) {
          const materialNo = this.allocateNumber(category.id);
          this.repo.assignNumber(material!.id, materialNo, at);
          numbered += 1;
        }
      }
    })();

    return { created, updated, numbered, skipped: validated.length - usable.length, imported: created + updated };
  }

  // ================= 产品与试产批次（BOM 模块仍按产品组织，待三期并入物料） =================
  listProducts() {
    return this.db.prepare('SELECT * FROM products ORDER BY id DESC').all();
  }

  createProduct(input: unknown) {
    const data = z.object({
      code: z.string().trim().min(1).optional(),
      name: text(200),
      productLine: z.enum(['轮式', '立式']),
      status: z.enum(['在研', '试产中', '已转产', '已停产']).default('在研'),
      owner: text(100),
      remark: text(500).optional(),
    }).parse(input);
    const code = data.code || nextNumber(this.db, 'products', 'code', 'PRD-');
    const result = this.db.prepare(`INSERT INTO products (code,name,productLine,status,owner,remark,createdAt)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`)
      .run(code, data.name, data.productLine, data.status, data.owner, data.remark ?? null, now());
    return this.db.prepare('SELECT * FROM products WHERE id=$1').get(Number(result.lastInsertRowid));
  }

  listBatches() {
    return this.db.prepare(`SELECT b.*, p.name AS productName FROM trial_batches b
      JOIN products p ON p.id=b.productId ORDER BY b.id DESC`).all();
  }

  createBatch(productId: number, input: unknown) {
    if (!this.db.prepare('SELECT id FROM products WHERE id=$1').get(productId)) throw AppError.notFound('产品不存在');
    const data = z.object({
      batchNo: z.string().trim().min(1).regex(/^TB-\d{4}-\d{3,}$/, '批次号格式示例 TB-2026-001').optional(),
      trialRound: z.coerce.number().int().positive(),
      plannedOrderDate: z.string().trim().min(1),
      batchStatus: z.enum(['已宣布', '执行中', '已关闭']).default('已宣布'),
      targetQty: z.coerce.number().int().positive().nullish(),
    }).parse(input);
    const batchNo = data.batchNo || nextNumber(this.db, 'trial_batches', 'batchNo', `TB-${new Date().getFullYear()}-`, 3);
    const result = this.db.prepare(`INSERT INTO trial_batches
      (batchNo,productId,trialRound,plannedOrderDate,batchStatus,targetQty)
      VALUES ($1,$2,$3,$4,$5,$6)`)
      .run(batchNo, productId, data.trialRound, data.plannedOrderDate, data.batchStatus, data.targetQty ?? null);
    return this.db.prepare(`SELECT b.*, p.name AS productName FROM trial_batches b
      JOIN products p ON p.id=b.productId WHERE b.id=$1`).get(Number(result.lastInsertRowid));
  }

  updateBatch(id: number, input: unknown) {
    const batch = this.db.prepare('SELECT * FROM trial_batches WHERE id=$1').get(id) as any;
    if (!batch) throw AppError.notFound('试产批次不存在');
    const data = z.object({ batchStatus: z.enum(['已宣布', '执行中', '已关闭']) }).parse(input);
    const states = ['已宣布', '执行中', '已关闭'];
    if (states.indexOf(data.batchStatus) < states.indexOf(batch.batchStatus)) throw AppError.conflict('试产批次状态不可回退');
    this.db.prepare('UPDATE trial_batches SET batchStatus=$1 WHERE id=$2').run(data.batchStatus, id);
    return this.db.prepare(`SELECT b.*, p.name AS productName FROM trial_batches b
      JOIN products p ON p.id=b.productId WHERE b.id=$1`).get(id);
  }

  /** 归属权转交：只有归属者或管理员可以发起 */
  transfer(id: number, input: unknown, actor: string, actorRef?: ActorRef) {
    const data = z.object({
      toUserId: z.coerce.number().int().positive('请选择接收人'),
      reason: text(500).refine((value) => value.trim().length > 0, '转交必须填写原因'),
    }).parse(input);

    const material = this.find(id) as any;
    this.assertOwner(material, actorRef);
    if (material.lifecycle === '废止') throw AppError.conflict('已废止物料不可转交');

    const target = this.db.prepare('SELECT id,displayName,status FROM users WHERE id=$1').get(data.toUserId) as any;
    if (!target) throw AppError.badRequest('接收账号不存在');
    if (target.status !== '启用') throw AppError.badRequest('接收账号已停用');
    if (material.ownerId === target.id) throw AppError.conflict('该物料已归属于此人');

    return this.db.transaction(() => {
      const at = now();
      this.repo.update(id, { owner: target.displayName, ownerId: target.id, updatedAt: at });
      this.repo.audit({
        materialId: id, revisionId: null, field: '归属人',
        oldValue: material.owner ?? null, newValue: target.displayName,
        reason: data.reason, actor, source: '界面', at,
      });
      this.recordWorkflow('物料', id, '转交归属', actor, actorRef, data.reason);
      return this.repo.find(id);
    })();
  }

  /** 当前用户可转交到的账号列表（不含停用） */
  userOptions() {
    return this.db.prepare("SELECT id, displayName, username FROM users WHERE status='启用' ORDER BY id").all();
  }

  /** 归属校验：有身份信息时才生效，管理员放行，历史无归属数据放行一次 */
  private assertOwner(material: any, actorRef?: ActorRef) {
    if (!actorRef) return;
    if (actorRef.isAdmin) return;
    if (material.ownerId == null) return;
    if (material.ownerId === actorRef.id) return;
    throw AppError.forbidden(`该物料归属于 ${material.owner ?? '他人'}，只有归属者或管理员可以操作`);
  }

  /**
   * 流程留痕。
   * 现在没有流程引擎，一律记为"已通过 · 自动通过"；
   * 将来接流程系统时，这里改为写"流程中"并等审批回调，业务代码不必改动。
   */
  private recordWorkflow(objectType: '物料' | 'BOM' | '文档', objectId: number, action: string, actor: string, actorRef: ActorRef | undefined, note?: string | null) {
    const at = now();
    this.db.prepare(`INSERT INTO workflow_requests
      (objectType,objectId,action,payload,status,submittedBy,submittedById,submittedAt,decidedBy,decidedById,decidedAt,note,engine)
      VALUES ($1,$2,$3,$4, '已通过', $5,$6,$7, $8,$9,$10, $11, '自动通过')`)
      .run(objectType, objectId, action, null, actor, actorRef?.id ?? null, at, actor, actorRef?.id ?? null, at, note ?? null);
    this.pushWorkflowNode(objectType, objectId, action, actor, at);
  }

   
  private pushWorkflowNode(objectType: '物料' | 'BOM' | '文档', objectId: number, action: string, actor: string, at: string) {
    try {
      const row = objectType === '物料'
        ? (this.db.prepare('SELECT mat_code FROM materials WHERE id = $1').get(objectId) as { mat_code?: string } | undefined)
        : undefined;
      const entityNo = row?.mat_code || `ID-${objectId}`;
      void syncWorkflowNode({
        entity: objectType,
        entity_no: entityNo,
        node: action,
        status: '已通过',
        operator: actor,
        updated_at: at,
      });
    } catch {
      /* 同步是旁路，任何异常都不允许影响流程留痕 */
    }
  }

  // ================= 内部工具 =================
  private importContext() {
    const categories = this.repo.listCategories() as any[];
    const categoryByName = new Map<string, any>();
    for (const category of categories) {
      if (category.active) categoryByName.set(category.name, category);
    }
    const existing = new Map<string, number>();
    const rows = this.db.prepare('SELECT id,name,spec FROM materials').all() as any[];
    for (const row of rows) existing.set(`${row.name}||${row.spec}`, row.id);
    return { categories, categoryByName, existing };
  }

  private requireCategory(id: number) {
    const category = this.repo.findCategory(id);
    if (!category) throw AppError.badRequest('物料分类不存在');
    if (!category.active) throw AppError.badRequest('该物料分类已停用');
    return category;
  }

  private assertSupplyType(category: any, supplyType: string) {
    const options: string[] = JSON.parse(category.supplyOptions || '[]');
    if (!options.includes(supplyType)) {
      throw AppError.badRequest(`「${category.name}」只允许供应属性：${options.join('、')}`);
    }
  }

  private assertComplete(material: any) {
    if (!material.name) throw AppError.badRequest('物料名称未填写');
    if (!material.spec) throw AppError.badRequest('规格型号未填写');
    if (!material.owner) throw AppError.badRequest('数据负责人未填写');
  }

  private allocateNumber(categoryId: number) {
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const sequence = this.repo.sequence(categoryId);
      if (!sequence) throw AppError.badRequest('该分类尚未配置编码号段');
      const value = sequence.nextValue;
      this.repo.bumpSequence(categoryId, now());
      const candidate = `${sequence.prefix}${String(value).padStart(sequence.digitWidth, '0')}`;
      if (!this.repo.findByNo(candidate)) return candidate;
    }
    throw AppError.conflict('号段连续冲突，请检查编码规则配置');
  }

  private nextRevisionNo(current: string | null) {
    if (!current) return 'A010';
    const letter = current.slice(0, 1);
    const numeric = Number(current.slice(1));
    if (!Number.isFinite(numeric)) throw AppError.conflict(`版本号 ${current} 格式异常`);
    if (numeric >= 990) throw AppError.conflict('该物料已达版本上限 A990，无法继续升版；如需变更请废止后新建');
    return `${letter}${String(numeric + 10).padStart(3, '0')}`;
  }

  private enqueueErp(action: string, material: any, revision: any, actor: string, at: string) {
    const eventNo = this.repo.nextErpEventNo(at);
    const payload = {
      schemaVersion: '1.0',
      eventNo,
      idempotencyKey: eventNo,
      action,
      occurredAt: at,
      operator: actor,
      material: {
        uid: material.uid,
        materialNo: material.materialNo,
        name: material.name,
        category: material.categoryName ?? null,
        level: material.level,
        supplyType: material.supplyType,
        unitPrice: material.unitPrice,
        owner: material.owner,
      },
      revision: revision ? {
        revisionNo: revision.revisionNo,
        maturity: revision.maturity,
        spec: revision.spec,
        releasedAt: revision.releasedAt,
        releasedBy: revision.releasedBy,
      } : null,
    };
    this.repo.enqueueErp({
      eventNo, action, materialUid: material.uid, materialNo: material.materialNo,
      revisionNo: revision?.revisionNo ?? null, maturity: revision?.maturity ?? null,
      payload: JSON.stringify(payload), operator: actor, createdAt: at, note: null,
    });
  }
}
