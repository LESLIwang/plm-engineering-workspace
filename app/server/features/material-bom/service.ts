import { z } from 'zod';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { optionalText, text } from '../../core/validation';
import { MaterialBomRepository } from './repository';
import { compareMaterialBom, type CompareLine } from './compare';
import { buildMaterialPackage } from './export';

/** 操作者身份；未登录（内部调用）时跳过归属校验 */
export type ActorRef = { id: number; isAdmin: boolean };

const lineInput = z.object({
  parentId: z.coerce.number().int().positive().nullish(),
  childMaterialId: z.coerce.number().int().positive('请选择子件物料'),
  // 不传则由服务端取该子件的最新发布版本
  childRevisionId: z.coerce.number().int().positive().nullish(),
  reference: optionalText(500),
  qty: z.coerce.number().positive('数量必须大于 0'),
  unit: optionalText(20),
  lossRate: z.coerce.number().min(0).max(100).default(0),
  substituteGroup: optionalText(100),
  domain: z.enum(['结构', '电子', '软件', '通用']).optional(),
  drawingNo: optionalText(200),
  lastEcn: optionalText(100),
  specialFlag: z.boolean().default(false),
  remark: optionalText(),
});

/**
 * 物料级 BOM：物料版本的组成结构。
 *
 * 规则要点：
 * - 只有编辑态（尚无版本号的 revision）可以改；已发布版本由数据库触发器兜底禁止
 * - 行内钉住子件的具体版本，子件后续升版不会回头改动老 BOM
 * - 发布前要求所有子件版本均已发布，否则不许发布
 */
export class MaterialBomService {
  private repo: MaterialBomRepository;
  constructor(private db: Db) { this.repo = new MaterialBomRepository(db); }

  /** 某版本的 BOM：扁平行 + 是否可编辑 */
  tree(revisionId: number) {    const revision = this.mustRevision(revisionId);
    const lines = this.repo.lines(revisionId);
    const editable = revision.revisionNo === null && revision.status === '草稿';
    // 只有编辑态才检查"子件是否已有更新发布版本"：已发布版本反正改不了，标了只会误导
    const latestMap = editable
      ? this.repo.latestReleasedMap([...new Set(lines.map((line) => line.childMaterialId))])
      : new Map<number, any>();
    return {
      revision: {
        id: revision.id,
        materialId: revision.materialId,
        materialNo: revision.materialNo,
        materialName: revision.materialName,
        revisionNo: revision.revisionNo,
        maturity: revision.maturity,
        status: revision.status,
      },
      editable,
      lines: lines.map((line) => {
        const latest = latestMap.get(line.childMaterialId);
        const outdated = Boolean(editable && latest && latest.id !== line.childRevisionId);
        return {
        ...line,
        outdated,
        latestRevisionId: latest?.id ?? null,
        latestRevisionNo: latest?.revisionNo ?? null,
        latestRevisionMaturity: latest?.maturity ?? null,
         
        childLabel: [
          line.materialNo ?? '待取号',
          line.childRevisionNo ?? '未发布',
          line.childRevisionNo ? line.childMaturity : null,
        ].filter(Boolean).join('/').replace(/\/(T\d)$/, '-$1'),
        };
      }),
      outdatedCount: lines.filter((line) => {
        const latest = latestMap.get(line.childMaterialId);
        return Boolean(editable && latest && latest.id !== line.childRevisionId);
      }).length,
    };
  }

  /**
   * 导出该已发布版本的发布包（Excel）。
   * 只认已冻结的版本：编辑态随时在变，导出的东西不具备受控意义。
   */
  async package(revisionId: number) {
    const revision = this.mustRevision(revisionId);
    if (revision.revisionNo === null) throw AppError.conflict('该版本还在编辑中，发布后才能导出发布包');
    if (revision.status !== '冻结') throw AppError.conflict(`${revision.revisionNo} 当前状态为${revision.status}，不能导出发布包`);
    const lines = this.repo.lines(revisionId);
    if (!lines.length) throw AppError.conflict('该版本没有 BOM 结构，没有可导出的内容');
    return buildMaterialPackage(this.db, revision, lines);
  }

  /**
   * 一键把过期的 BOM 行更新到各自最新发布版本。
   * 不自动做：子件换版本是工程判断（新版本可能不兼容），必须由人确认。
   */
  refreshOutdated(revisionId: number, actor: string, actorRef?: ActorRef) {
    const revision = this.mustEditable(revisionId, actorRef);
    const lines = this.repo.lines(revisionId);
    const latestMap = this.repo.latestReleasedMap([...new Set(lines.map((line) => line.childMaterialId))]);
    const targets = lines
      .map((line) => ({ line, latest: latestMap.get(line.childMaterialId) }))
      .filter((item) => item.latest && item.latest.id !== item.line.childRevisionId);
    if (!targets.length) return { updated: 0, details: [] as string[] };

    const details: string[] = [];
    this.db.transaction(() => {
      const at = new Date().toISOString();
      for (const { line, latest } of targets) {
        this.repo.updateLine(line.id, { childRevisionId: latest.id });
        details.push(`${line.materialNo ?? ''} ${line.childName}：${line.childRevisionNo ?? '未发布'} → ${latest.revisionNo}`);
        this.db.prepare(`INSERT INTO material_audit
          (materialId,revisionId,field,oldValue,newValue,reason,actor,source,at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`).run(
          revision.materialId, revisionId, 'BOM 子件换版',
          line.childRevisionNo ?? '未发布', latest.revisionNo,
          '批量更新到最新发布版本', actor, '界面', at,
        );
      }
    })();

    return { updated: details.length, details };
  }

  addLine(revisionId: number, input: unknown, actorRef?: ActorRef) {
    const revision = this.mustEditable(revisionId, actorRef);
    const data = lineInput.parse(input);
    const child = this.resolveChild(revision.materialId, data);
    const level = this.assertReferences(revisionId, data, null);
    return this.repo.createLine({
      revisionId,
      parentId: data.parentId ?? null,
      childMaterialId: data.childMaterialId,
      childRevisionId: child.id,
      level,
      reference: data.reference ?? null,
      qty: data.qty,
      unit: data.unit || child.unit || '个',
      lossRate: data.lossRate,
      substituteGroup: data.substituteGroup ?? null,
      domain: data.domain ?? null,
      drawingNo: data.drawingNo ?? child.drawingNo ?? null,
      lastEcn: data.lastEcn || '初版',
      specialFlag: data.specialFlag ? 1 : 0,
      remark: data.remark ?? null,
    });
  }

  updateLine(id: number, input: unknown, actorRef?: ActorRef) {
    const line = this.repo.findLine(id);
    if (!line) throw AppError.notFound('BOM 行不存在');
    const revision = this.mustEditable(line.revisionId, actorRef);
    const patch = lineInput.partial().parse(input);
    const merged = { ...line, ...patch };
    const child = this.resolveChild(revision.materialId, merged, line.childRevisionId);
    const level = this.assertReferences(line.revisionId, merged, id);
    const parentChanged = patch.parentId !== undefined && (patch.parentId ?? null) !== (line.parentId ?? null);

    return this.db.transaction(() => {
      const updated = this.repo.updateLine(id, {
        parentId: merged.parentId ?? null,
        childMaterialId: merged.childMaterialId,
        childRevisionId: child.id,
        level,
        reference: merged.reference ?? null,
        qty: merged.qty,
        unit: merged.unit || child.unit || '个',
        lossRate: merged.lossRate,
        substituteGroup: merged.substituteGroup ?? null,
        domain: merged.domain ?? null,
        drawingNo: merged.drawingNo ?? null,
        lastEcn: merged.lastEcn || '初版',
        specialFlag: merged.specialFlag ? 1 : 0,
        remark: merged.remark ?? null,
      });
      if (parentChanged) this.relevelDescendants(id);
      return updated;
    })();
  }

  deleteLine(id: number, actorRef?: ActorRef) {
    const line = this.repo.findLine(id);
    if (!line) throw AppError.notFound('BOM 行不存在');
    this.mustEditable(line.revisionId, actorRef);
    if (this.repo.hasChildren(id)) throw AppError.conflict('该行下面还有子件，请先删除子件');
    this.repo.deleteLine(id);
  }

  /**
   * 发布前校验：本版本 BOM 的每个子件都必须是已发布状态。
   * 由物料发布流程调用；无 BOM 时直接通过。
   */
  assertReadyForPublish(revisionId: number) {
    const lines = this.repo.lines(revisionId);
    if (!lines.length) return;

    const notReleased = lines.filter((line) => !line.childRevisionNo || line.childLifecycle === '废止');
    if (notReleased.length) {
      const detail = notReleased.slice(0, 5)
        .map((line) => `${line.materialNo ?? '待取号'} ${line.childName}（${line.childRevisionNo ?? '未发布'}）`)
        .join('、');
      const more = notReleased.length > 5 ? ' 等' : '';
      throw AppError.conflict(
        `BOM 中有 ${notReleased.length} 个子件尚未发布或已废止：${detail}${more}。请先发布这些子件后再发布本物料`,
      );
    }

    // 电子件必须有位号，否则实物无法对位
    const missingRef = lines.filter((line) => line.domain === '电子' && !line.reference?.trim());
    if (missingRef.length) {
      throw AppError.conflict(`有 ${missingRef.length} 个电子件未填写位号，不能发布`);
    }
    this.assertTreeSound(lines);
  }

  /**
   * 升版复制：把旧版本的 BOM 结构复制到新编辑态，子件版本换成各自「最新发布版本」。
   * 这是用户确认的规则——编辑态默认拉最新发布版本，而不是最高成熟度版本。
   */
  copyToRevision(fromRevisionId: number, toRevisionId: number) {
    const source = this.repo.lines(fromRevisionId);
    if (!source.length) return { copied: 0, skipped: [] as string[] };
    const skipped: string[] = [];
    const idMap = new Map<number, number>();

    this.db.transaction(() => {
      // 按父子顺序复制：先父后子，保证 parentId 能映射到新行
      const ordered = [...source].sort((a, b) => a.level - b.level || a.id - b.id);
      for (const line of ordered) {
        const latest = this.repo.latestReleasedOf(line.childMaterialId);
        if (!latest) {
          skipped.push(`${line.materialNo ?? ''} ${line.childName}`);
          continue;
        }
        const newParentId = line.parentId ? idMap.get(line.parentId) ?? null : null;
        const created = this.repo.createLine({
          revisionId: toRevisionId,
          parentId: newParentId,
          childMaterialId: line.childMaterialId,
          childRevisionId: latest.id,
          level: newParentId ? line.level : 1,
          reference: line.reference,
          qty: line.qty,
          unit: line.unit,
          lossRate: line.lossRate,
          substituteGroup: line.substituteGroup,
          domain: line.domain,
          drawingNo: line.drawingNo,
          lastEcn: line.lastEcn,
          specialFlag: line.specialFlag,
          remark: line.remark,
        });
        idMap.set(line.id, created.id);
      }
    })();

    return { copied: idMap.size, skipped };
  }

  /**
   * 对象页「关联零组件」：列出所有用到本物料的上级物料版本。
   * 编辑中的排前面，已发布的按物料号与版本倒序。
   */
  usedIn(materialId: number) {
    return this.repo.parents(materialId).map((row) => ({
      ...row,
      released: row.revisionNo !== null,
      parentLabel: row.revisionNo
        ? `${row.parentMaterialNo ?? ''}/${row.revisionNo}${row.maturity ? `-${row.maturity}` : ''}`
        : `${row.parentMaterialNo ?? ''}（修改中）`,
    }));
  }

  /** 该物料被哪些上级 BOM 引用（用于废止守卫与"关联零组件"展示） */
  whereUsed(materialId: number) {
    const released = this.repo.usedInReleasedBom(materialId);
    const working = this.repo.usedInWorkingBom(materialId);
    return [...released, ...working];
  }

  /**
   * 两个版本的 BOM 对照。只允许同一物料的不同版本——
   * 不同物料之间的结构本就没有对应关系，硬比只会产生噪音。
   */
  compare(leftRevisionId: number, rightRevisionId: number) {
    if (leftRevisionId === rightRevisionId) throw AppError.badRequest('请选择两个不同的版本进行对照');
    const left = this.mustRevision(leftRevisionId);
    const right = this.mustRevision(rightRevisionId);
    if (left.materialId !== right.materialId) {
      throw AppError.conflict('只能对照同一物料的不同版本');
    }
     
    // 编辑态（seq=0）视为最新，因此排在右侧。
    const rank = (revision: any) => (revision.revisionNo === null ? Number.MAX_SAFE_INTEGER : revision.seq);
    const [before, after] = rank(left) <= rank(right) ? [left, right] : [right, left];

    const result = compareMaterialBom(
      { revisionId: before.id, revisionNo: before.revisionNo, maturity: before.maturity },
      { revisionId: after.id, revisionNo: after.revisionNo, maturity: after.maturity },
      this.repo.lines(before.id) as CompareLine[],
      this.repo.lines(after.id) as CompareLine[],
    );
    return {
      left: { revisionId: before.id, revisionNo: before.revisionNo, maturity: before.maturity, materialNo: before.materialNo, materialName: before.materialName },
      right: { revisionId: after.id, revisionNo: after.revisionNo, maturity: after.maturity, materialNo: after.materialNo, materialName: after.materialName },
      // 告知前端实际呈现顺序是否与请求顺序相反，便于界面文案说清
      reversed: before.id !== left.id,
      ...result,
    };
  }

  // ---------------- 内部 ----------------

  private mustRevision(revisionId: number) {
    const revision = this.repo.revision(revisionId);
    if (!revision) throw AppError.notFound('物料版本不存在');
    return revision;
  }

  /** 只允许编辑态改动；归属者或管理员 */
  private mustEditable(revisionId: number, actorRef?: ActorRef) {
    const revision = this.mustRevision(revisionId);
    if (revision.revisionNo !== null) {
      throw AppError.conflict(`${revision.revisionNo} 已发布，BOM 已冻结。如需修改请先升版`);
    }
    if (revision.status !== '草稿') throw AppError.conflict('只有草稿状态的版本可以修改 BOM');
    if (revision.lifecycle === '废止') throw AppError.conflict('已废止物料不可修改 BOM');
    if (actorRef && !actorRef.isAdmin && revision.ownerId != null && revision.ownerId !== actorRef.id) {
      throw AppError.forbidden('该物料归属于他人，只有归属者或管理员可以修改 BOM');
    }
    return revision;
  }

  /**
   * 解析子件版本：显式指定就用指定的（必须属于该子件），否则取最新发布版本。
   * 允许先挂未发布子件（编辑态搭结构），发布时由 assertReadyForPublish 拦截。
   */
  private resolveChild(parentMaterialId: number, data: any, fallbackRevisionId?: number) {
    if (data.childMaterialId === parentMaterialId) {
      throw AppError.conflict('不能把物料自身作为自己的子件');
    }
    this.assertNoMaterialCycle(parentMaterialId, data.childMaterialId);
    const child = this.db.prepare('SELECT id,unit,drawingNo,lifecycle FROM materials WHERE id=$1').get(data.childMaterialId) as any;
    if (!child) throw AppError.badRequest('子件物料不存在');
    if (child.lifecycle === '废止') throw AppError.conflict('已废止物料不能加入 BOM');

    const wantedId = data.childRevisionId ?? fallbackRevisionId;
    if (wantedId) {
      const revision = this.db.prepare('SELECT * FROM material_revisions WHERE id=$1 AND materialId=$2').get(wantedId, data.childMaterialId) as any;
      if (!revision) throw AppError.badRequest('所选版本不属于该子件物料');
      return { ...child, ...revision, unit: child.unit, drawingNo: child.drawingNo };
    }
    const latest = this.repo.latestReleasedOf(data.childMaterialId);
    if (latest) return { ...child, ...latest, unit: child.unit, drawingNo: child.drawingNo };

    // 没有任何发布版本时，允许挂编辑态（尚未发布的子件），后续发布会被拦
    const edit = this.db.prepare(
      "SELECT * FROM material_revisions WHERE materialId=$1 AND revisionNo IS NULL ORDER BY id DESC LIMIT 1",
    ).get(data.childMaterialId) as any;
    if (!edit) throw AppError.conflict('该子件还没有任何版本，请先为其创建并发布版本');
    return { ...child, ...edit, unit: child.unit, drawingNo: child.drawingNo };
  }

  /** 父行必须同版本、不能自父、不能成环；返回服务端推导的 level */
  private assertReferences(revisionId: number, data: any, lineId: number | null) {
    if (!data.parentId) return 1;
    if (lineId && data.parentId === lineId) throw AppError.conflict('BOM 行不能以自身作为父行');
    const parent = this.db.prepare('SELECT id,level FROM material_bom_lines WHERE id=$1 AND revisionId=$2').get(data.parentId, revisionId) as any;
    if (!parent) throw AppError.badRequest('父行必须属于同一版本的 BOM');

    if (lineId) {
      // 沿着新父行往上走，若走到自己说明成环
      const seen = new Set<number>();
      let cursor: number | null = data.parentId;
      while (cursor) {
        if (cursor === lineId) throw AppError.conflict('不能把 BOM 行移动到自己的子件之下');
        if (seen.has(cursor)) break;
        seen.add(cursor);
        const row = this.db.prepare('SELECT parentId FROM material_bom_lines WHERE id=$1').get(cursor) as any;
        cursor = row?.parentId ?? null;
      }
    }
    return Number(parent.level) + 1;
  }

  private relevelDescendants(parentId: number) {
    const parent = this.db.prepare('SELECT level FROM material_bom_lines WHERE id=$1').get(parentId) as any;
    if (!parent) return;
    for (const child of this.repo.children(parentId)) {
      this.db.prepare('UPDATE material_bom_lines SET level=$1 WHERE id=$2').run(Number(parent.level) + 1, child.id);
      this.relevelDescendants(child.id);
    }
  }

  /**
   * 跨物料成环检测：沿着"子件自己的结构"往下走，若能走回本物料，说明会形成 A 装 B、B 又装 A。
   * 同一组件里放两个相同零件是合法的（不同位号），所以只在物料层面判环，不在行层面。
   */
  private assertNoMaterialCycle(parentMaterialId: number, childMaterialId: number) {
    const down = this.db.prepare(`
      SELECT DISTINCT l.childMaterialId AS id
      FROM material_bom_lines l
      JOIN material_revisions r ON r.id = l.revisionId
      WHERE r.materialId = $1
    `);
    const seen = new Set<number>();
    const stack: number[] = [childMaterialId];
    while (stack.length) {
      const current = stack.pop() as number;
      if (current === parentMaterialId) {
        throw AppError.conflict('会形成循环引用：该子件自身的结构里已经包含本物料');
      }
      if (seen.has(current)) continue;
      seen.add(current);
      for (const row of down.all(current) as any[]) stack.push(row.id);
    }
  }

  /** 结构完整性：层级与父子关系一致、无环 */
  private assertTreeSound(lines: any[]) {
    const byId = new Map(lines.map((line) => [line.id, line]));
    const depths = new Map<number, number>();
    const visit = (line: any, path: Set<number>): number => {
      if (path.has(line.id)) throw AppError.conflict(`BOM 行 ${line.id} 存在循环引用，不能发布`);
      const known = depths.get(line.id);
      if (known) return known;
      let depth = 1;
      if (line.parentId) {
        const parent = byId.get(line.parentId);
        if (!parent) throw AppError.conflict(`BOM 行 ${line.id} 的父行缺失，不能发布`);
        depth = visit(parent, new Set([...path, line.id])) + 1;
      }
      if (line.level !== depth) throw AppError.conflict(`BOM 行 ${line.id} 的层级与父子关系不一致，不能发布`);
      depths.set(line.id, depth);
      return depth;
    };
    lines.forEach((line) => visit(line, new Set()));
  }
}
