import ExcelJS from 'exceljs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now, today } from '../../core/http';
import { nextNumber } from '../../core/numbers';
import { dateSchema, optionalText, text, versionSchema } from '../../core/validation';
import { BomRepository } from './repository';
import { compareSnapshots } from './compare';

const versionInput = z.object({
  code: z.string().trim().min(1).optional(), productId: z.coerce.number().int().positive(), track: z.enum(['D','T']),
  version: versionSchema, sourceVersionId: z.coerce.number().int().positive().nullish(), sourceVersion: optionalText(100),
  sourceEcn: optionalText(100), remark: optionalText(),
}).superRefine((data, ctx) => {
  if (data.track !== data.version[0]) ctx.addIssue({ code: 'custom', path: ['version'], message: '版本号前缀必须与轨一致' });
  if (data.track === 'T' && !data.sourceVersionId && !data.sourceVersion) ctx.addIssue({ code: 'custom', path: ['sourceVersionId'], message: 'T 轨必须填写已发布 D 轨来源版本' });
  if (data.track === 'D' && data.sourceVersionId) ctx.addIssue({ code: 'custom', path: ['sourceVersionId'], message: 'sourceVersionId 仅用于 T 轨快照派生' });
});
const versionPatch = z.object({ sourceVersion: optionalText(100), sourceEcn: optionalText(100), remark: optionalText(),
  reviewResult: z.enum(['通过','有条件通过','驳回']).nullish(), reviewDate: dateSchema.nullish() }).refine((v) => Object.keys(v).length > 0);
const lineInput = z.object({
  parentId: z.coerce.number().int().positive().nullish(), materialId: z.coerce.number().int().positive(),
  level: z.coerce.number().int().positive().default(1), reference: optionalText(500), qty: z.coerce.number().positive(),
  unit: z.enum(['个','套','件','米','千克','卷','批']), lossRate: z.coerce.number().min(0).max(100).default(0),
  substituteGroup: optionalText(100), domain: z.enum(['结构','电子','软件','通用']), drawingNo: optionalText(200),
  lastEcn: text(100).default('初版'), specialFlag: z.boolean().default(false), remark: optionalText(),
});
const transitionInput = z.object({ action: z.enum(['submit_review','freeze','release','obsolete']),
  reviewResult: z.enum(['通过','有条件通过','驳回']).optional(), reviewDate: dateSchema.optional(),
  freezeDate: dateSchema.optional(), releaseDate: dateSchema.optional() });

export class BomService {
  private repo: BomRepository;
  constructor(private db: Db) { this.repo = new BomRepository(db); }
  list() { return this.repo.list(); }
  get(id: number) { const value = this.repo.detail(id); if (!value) throw AppError.notFound('清单版本不存在'); return value; }
  create(input: unknown) {
    const data = versionInput.parse(input);
    if (!this.db.prepare('SELECT id FROM products WHERE id=$1').get(data.productId)) throw AppError.badRequest('产品不存在');
    let source: any;
    if (data.track === 'T') {
      source = data.sourceVersionId
        ? this.db.prepare("SELECT v.id,v.version,v.productId FROM bom_versions v JOIN snapshots s ON s.versionId=v.id WHERE v.id=$1 AND v.track='D' AND v.status='已发布'").get(data.sourceVersionId)
        : this.db.prepare("SELECT v.id,v.version,v.productId FROM bom_versions v JOIN snapshots s ON s.versionId=v.id WHERE v.version=$1 AND v.track='D' AND v.status='已发布'").get(data.sourceVersion);
      if (!source) throw AppError.conflict('T 轨必须从带快照的已发布 D 轨版本切出');
      if (source.productId !== data.productId) throw AppError.conflict('T 轨与来源 D 轨必须属于同一产品');
    }
    const timestamp = now();
    const create = this.db.transaction(() => {
      const created = this.repo.create({ ...data, code: data.code || nextNumber(this.db, 'bom_versions', 'code', 'VER-'),
        sourceVersion: source?.version ?? data.sourceVersion ?? null, sourceEcn: data.sourceEcn ?? null, remark: data.remark ?? null, createdAt: timestamp, updatedAt: timestamp });
      if (source) this.repo.copySnapshotLines(source.id, created.id);
      return this.repo.find(created.id);
    });
    return create();
  }
  update(id: number, input: unknown) {
    const version = this.mustVersion(id);
    if (version.status !== '草稿') throw AppError.conflict('只有草稿状态的清单可以编辑');
    const data = versionPatch.parse(input);
    return this.repo.update(id, { ...data, updatedAt: now() });
  }
  addLine(versionId: number, input: unknown) {
    const version = this.mustVersion(versionId);
    this.assertDraft(version);
    const data = lineInput.parse(input);
    const level = this.assertLineReferences(versionId, data);
    return this.repo.createLine({ ...data, level, versionId, parentId: data.parentId ?? null, reference: data.reference ?? null,
      substituteGroup: data.substituteGroup ?? null, drawingNo: data.drawingNo ?? null, specialFlag: data.specialFlag ? 1 : 0, remark: data.remark ?? null });
  }
  updateLine(id: number, input: unknown) {
    const line = this.repo.findLine(id); if (!line) throw AppError.notFound('清单行不存在');
    this.assertDraft(this.mustVersion(line.versionId));
    const data = lineInput.partial().parse(input);
    const merged = { ...line, ...data };
    const level = this.assertLineReferences(line.versionId, merged, id);
    const parentChanged = data.parentId !== undefined && (data.parentId ?? null) !== (line.parentId ?? null);
    const transaction = this.db.transaction(() => {
      const updated = this.repo.updateLine(id, { ...data, level, specialFlag: data.specialFlag === undefined ? undefined : (data.specialFlag ? 1 : 0) });
      if (parentChanged) this.updateDescendantLevels(id);
      return updated;
    });
    return transaction();
  }
  deleteLine(id: number) {
    const line = this.repo.findLine(id); if (!line) throw AppError.notFound('清单行不存在');
    this.assertDraft(this.mustVersion(line.versionId));
    if (this.db.prepare('SELECT id FROM bom_lines WHERE parentId=$1').get(id)) throw AppError.conflict('请先删除子行');
    this.repo.deleteLine(id);
  }
  transition(id: number, input: unknown) {
    const data = transitionInput.parse(input);
    const version = this.mustVersion(id);
    if (data.action === 'submit_review') {
      this.assertStatus(version, '草稿'); return this.repo.update(id, { status: '评审中', updatedAt: now() });
    }
    if (data.action === 'freeze') {
      this.assertStatus(version, '评审中');
      const reviewResult = data.reviewResult ?? version.reviewResult;
      const reviewDate = data.reviewDate ?? version.reviewDate;
      if (!['通过','有条件通过'].includes(reviewResult) || !reviewDate) throw AppError.conflict('冻结前必须评审通过或有条件通过并填写评审日期');
      return this.repo.update(id, { status: '已冻结', reviewResult, reviewDate, freezeDate: data.freezeDate || today(), updatedAt: now() });
    }
    if (data.action === 'obsolete') {
      this.assertStatus(version, '已发布'); return this.repo.update(id, { status: '已作废', updatedAt: now() });
    }
    this.assertStatus(version, '已冻结');
    return this.release(version, data.releaseDate || today());
  }
  private release(version: any, releaseDate: string) {
    if (!['通过','有条件通过'].includes(version.reviewResult) || !version.reviewDate || !version.freezeDate) throw AppError.conflict('发布须评审通过或有条件通过并保留冻结日期');
    if (releaseDate < version.freezeDate) throw AppError.conflict('发布日不能早于冻结日');
    const lines = this.repo.lines(version.id);
    if (!lines.length) throw AppError.conflict('发布清单至少需要一行');
    this.assertCompleteStructure(lines);
    for (const line of lines) {
      if (line.domain === '电子' && !line.reference?.trim()) throw AppError.conflict(`电子行 ${line.id} 缺少位号`);
      if (!line.materialNumber) throw AppError.conflict(`清单行 ${line.id} 没有有效料号`);
    }
    const packageNo = `${version.productCode}-${version.version}-R${releaseDate.replaceAll('-', '')}`;
    const transaction = this.db.transaction(() => {
      const snapshotResult = this.db.prepare('INSERT INTO snapshots (versionId,packageNo,releasedAt,checksum) VALUES ($1,$2,$3,$4)')
        .run(version.id, packageNo, now(), createHash('sha256').update(JSON.stringify(lines)).digest('hex'));
      const snapshotId = Number(snapshotResult.lastInsertRowid);
      const insert = this.db.prepare(`INSERT INTO snapshot_lines
        (snapshotId,versionId,sourceLineId,parentId,materialId,level,reference,qty,unit,lossRate,substituteGroup,domain,drawingNo,lastEcn,specialFlag,remark,materialNumber,fmNo,materialName,materialSpec)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`);
      const snapshotLineIds = new Map<number, number>();
      lines.forEach((line: any) => {
        const parentId = line.parentId ? snapshotLineIds.get(line.parentId) : null;
        if (line.parentId && !parentId) throw AppError.conflict('清单父子层级断裂，不能发布');
        const result = insert.run(snapshotId, version.id, line.id, parentId, line.materialId, line.level,
          line.reference, line.qty, line.unit, line.lossRate, line.substituteGroup, line.domain, line.drawingNo,
          line.lastEcn, line.specialFlag ? 1 : 0, line.remark, line.materialNumber, line.fmNo, line.materialName, line.materialSpec);
        snapshotLineIds.set(line.id, Number(result.lastInsertRowid));
      });
      this.repo.update(version.id, { status: '已发布', releaseDate, packageNo, updatedAt: now() });
      this.db.prepare("UPDATE products SET currentVersionId=$1 WHERE id=$2 AND status != '已停产'").run(version.id, version.productId);
    });
    transaction();
    return this.get(version.id);
  }
  compare(id: number, targetId: number) {
    if (id === targetId) throw AppError.badRequest('请选择两个不同的清单版本进行对照');
    const left = this.mustVersion(id); const right = this.mustVersion(targetId);
    if (left.productId !== right.productId) throw AppError.conflict('只能对照同一产品的两个清单版本');
    for (const version of [left, right]) {
      if (!['已发布','已作废'].includes(version.status) || !this.repo.snapshot(version.id)) throw AppError.conflict(`${version.version} 没有可用于对照的受控发布快照`);
    }
    return compareSnapshots(left, right, this.repo.snapshotLines(id), this.repo.snapshotLines(targetId));
  }
  async package(id: number) {
    const version = this.mustVersion(id);
    if (!['已发布','已作废'].includes(version.status)) throw AppError.conflict('只有已发布或已作废清单可以导出历史发布包');
    const lines = this.repo.snapshotLines(id);
    if (!version.packageNo || !lines.length) throw AppError.conflict('发布快照不存在');
    const workbook = new ExcelJS.Workbook();
    workbook.creator = '个人 PLM 工作台';
    const meta = workbook.addWorksheet('发布信息');
    meta.columns = [{ header: '字段', key: 'key', width: 24 }, { header: '值', key: 'value', width: 50 }];
    meta.addRows([{ key: '发布包编号', value: version.packageNo }, { key: '产品', value: `${version.productCode} ${version.productName}` },
      { key: '版本', value: version.version }, { key: '冻结日', value: version.freezeDate }, { key: '发布日', value: version.releaseDate }]);
    const sheet = workbook.addWorksheet('不可变快照行');
    sheet.columns = [
      { header: '快照行ID', key: 'id', width: 12 }, { header: '层级', key: 'level', width: 8 }, { header: 'FM号', key: 'fmNo', width: 18 },
      { header: '料号', key: 'materialNumber', width: 16 }, { header: '物料名称', key: 'materialName', width: 28 }, { header: '规格', key: 'materialSpec', width: 32 },
      { header: '位号', key: 'reference', width: 20 }, { header: '数量', key: 'qty', width: 12 }, { header: '单位', key: 'unit', width: 10 },
      { header: '损耗率(%)', key: 'lossRate', width: 12 }, { header: '专业域', key: 'domain', width: 12 }, { header: '图纸号', key: 'drawingNo', width: 20 },
      { header: '最后ECN', key: 'lastEcn', width: 18 }, { header: '备注', key: 'remark', width: 30 },
    ];
    sheet.addRows(lines); sheet.views = [{ state: 'frozen', ySplit: 1 }];
    meta.getRow(1).font = { bold: true }; sheet.getRow(1).font = { bold: true };
    return { buffer: Buffer.from(await workbook.xlsx.writeBuffer()), fileName: `BOM-${version.productCode}-${version.version}-${releaseAscii(version.releaseDate)}.xlsx`, packageNo: version.packageNo };
  }
  private mustVersion(id: number) { const value = this.repo.find(id); if (!value) throw AppError.notFound('清单版本不存在'); return value; }
  private assertDraft(version: any) { if (version.status !== '草稿') throw AppError.conflict('清单只能草稿编辑，发布后行与快照均不可修改'); }
  private assertStatus(version: any, expected: string) { if (version.status !== expected) throw AppError.conflict(`状态流转不允许：当前为${version.status}，必须为${expected}`); }
  private assertLineReferences(versionId: number, data: any, lineId?: number) {
    const material = this.db.prepare('SELECT id FROM materials WHERE id=$1').get(data.materialId);
    if (!material) throw AppError.badRequest('物料不存在');
    if (!data.parentId) return 1;
    if (lineId && data.parentId === lineId) throw AppError.conflict('清单行不能以自身作为父行');
    const parent = this.db.prepare('SELECT id,level FROM bom_lines WHERE id=$1 AND versionId=$2').get(data.parentId, versionId) as any;
    if (!parent) throw AppError.badRequest('父行必须属于同一清单版本');
    if (lineId) {
      const descendants = new Set<number>([lineId]);
      let frontier = [lineId];
      while (frontier.length) {
        const placeholders = frontier.map((_, index) => '$' + (index + 1)).join(',');
        const children = this.db.prepare(`SELECT id FROM bom_lines WHERE parentId IN (${placeholders})`).all(...frontier) as any[];
        frontier = [];
        for (const child of children) {
          if (child.id === data.parentId) throw AppError.conflict('不能把清单行移动到自身后代之下');
          if (!descendants.has(child.id)) { descendants.add(child.id); frontier.push(child.id); }
        }
      }
    }
    return Number(parent.level) + 1;
  }
  private updateDescendantLevels(parentId: number) {
    const parent = this.db.prepare('SELECT level FROM bom_lines WHERE id=$1').get(parentId) as any;
    const children = this.db.prepare('SELECT id FROM bom_lines WHERE parentId=$1').all(parentId) as any[];
    for (const child of children) {
      this.db.prepare('UPDATE bom_lines SET level=$1 WHERE id=$2').run(Number(parent.level) + 1, child.id);
      this.updateDescendantLevels(child.id);
    }
  }
  private assertCompleteStructure(lines: any[]) {
    const byId = new Map(lines.map(line => [line.id, line]));
    const depths = new Map<number, number>();
    const visit = (line: any, path: Set<number>): number => {
      if (path.has(line.id)) throw AppError.conflict(`清单行 ${line.id} 存在循环父子关系，不能发布`);
      const known = depths.get(line.id); if (known) return known;
      const depth = line.parentId ? visit(byId.get(line.parentId) ?? (() => { throw AppError.conflict(`清单行 ${line.id} 的父行缺失，不能发布`); })(), new Set([...path, line.id])) + 1 : 1;
      if (line.level !== depth) throw AppError.conflict(`清单行 ${line.id} 层级与父子关系不一致，不能发布`);
      depths.set(line.id, depth); return depth;
    };
    lines.forEach(line => visit(line, new Set()));
  }
}
function releaseAscii(value: string) { return value.replaceAll('-', ''); }
