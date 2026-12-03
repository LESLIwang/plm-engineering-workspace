import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { isTempCode } from '../../core/code-engine';
import { availabilityOf } from './bom-availability';
import { materialDisplayNo, NO_MATERIAL_NO } from './material-display';

 

export type BomRuleCode =
  | 'child_no_code'
  | 'child_unavailable'
  | 'qty_invalid'
  | 'unit_mismatch'
  | 'cycle'
  | 'duplicate_child';

export const BOM_RULE_ORDER: BomRuleCode[] = [
  'child_no_code', 'child_unavailable', 'qty_invalid', 'unit_mismatch', 'cycle', 'duplicate_child',
];

export const BOM_RULE_LABEL: Record<BomRuleCode, string> = {
  child_no_code: '子件已发号',
  child_unavailable: '子件可用',
  qty_invalid: '正用量',
  unit_mismatch: '单位一致',
  cycle: '多级无环',
  duplicate_child: '同层重复',
};

export type BomRuleIssue = {
  lineId: number;
  /** 在父版本里的行序（1 起，按位号、id 排序，与 BOM 列表一致） */
  ordinal: number;
  position: string | null;
  plmNo: string;
  name: string;
  rule: BomRuleCode;
  /** 规则中文名（服务端唯一来源，界面直接显示） */
  ruleLabel: string;
  /**
   * 兼容既有可用性断言：可用性问题保留 `child_deleted/child_disabled/...`；
   * 其它规则填规则码本身。新代码请优先看 `rule`。
   */
  code: string;
  reason: string;
  /** 仅多级无环：完整物料路径，便于按路径处理 */
  path?: string;
};

type LineRow = {
  id: number; position: string | null; qty: number; unit: string;
  child_revision_id: number; child_unit: string; revision_status: string; revision_label: string | null;
  child_material_id: number; plm_no: string | null; mat_code: string | null; identity_model: string;
  material_status: string; deleted_at: string | null; child_name: string;
};

type Edge = {
  revisionId: number; materialId: number;
  plmNo: string | null; matCode?: string | null; identityModel?: string;
  revisionLabel: string | null;
};

export function bomRuleIssuesOfRevision(
  db: Db, parentMaterialId: number, revisionId: number,
  options?: {
    allowedDraftRevisionIds?: ReadonlySet<number>;
    /**
     * 字段可见性（补修2 · 第 5 条）。
     *
     * 同一个查看者，在联合预览的节点行、父件的六项检查、确认回执里必须看到**同一套字段**：
     * 无权读某颗子件时，三处都只能写“受限子件”，不能一处打码、另一处把名称/编号带出来。
     * 返回 false 的行：不显示名称、编号、路径，也不按行透露具体规则原因。
     */
    canSeeMaterial?: (materialId: number) => boolean;
  },
): BomRuleIssue[] {
  const parent = db.prepare(`
    SELECT m.plm_no, m.mat_code, m.identity_model FROM md_material_revision r
      JOIN md_material m ON m.id = r.material_id
     WHERE r.id = ? AND r.material_id = ?
  `).get(revisionId, parentMaterialId) as {
    plm_no: string | null; mat_code: string | null; identity_model: string;
  } | undefined;
  if (!parent) throw AppError.notFound('版本不存在或不属于该物料');

  const rows = db.prepare(`
    SELECT b.id, b.position, b.qty, b.unit, b.child_revision_id,
           cr.unit AS child_unit, cr.status AS revision_status, cr.revision_label,
           m.id AS child_material_id, m.plm_no, m.mat_code, m.identity_model,
           m.status AS material_status, m.deleted_at,
           COALESCE(NULLIF(cr.name_key, ''), m.mat_name) AS child_name
      FROM md_revision_bom_line b
      JOIN md_material_revision cr ON cr.id = b.child_revision_id
      JOIN md_material m ON m.id = cr.material_id
     WHERE b.parent_revision_id = ?
     ORDER BY b.position, b.id
  `).all(revisionId) as LineRow[];
  if (rows.length === 0) return [];

  const parentLabel = `${materialDisplayNo({
    identityModel: parent.identity_model,
    plmNo: parent.plm_no,
    matCode: parent.mat_code,
  })}（父件）`;
  const issues: BomRuleIssue[] = [];
  /** 该查看者看不到的子件行：统一打码，任何规则都不得带出名称/编号/路径 */
  const invisible = new Set<number>();
  const displayOf = (row: LineRow) => materialDisplayNo({
    identityModel: row.identity_model,
    plmNo: row.plm_no,
    matCode: row.mat_code,
  });
  const add = (row: LineRow, ordinal: number, rule: BomRuleCode, reason: string, code?: string, path?: string) => {
    if (invisible.has(Number(row.id))) {
      issues.push({
        lineId: Number(row.id), ordinal, position: row.position,
        plmNo: '受限子件', name: '', rule, ruleLabel: BOM_RULE_LABEL[rule], code: code ?? rule,
        reason: `受限子件：当前账号没有该子件的读取权限，不显示名称与编号（第 ${ordinal} 行）`,
      });
      return;
    }
    issues.push({
      lineId: Number(row.id), ordinal, position: row.position,
      plmNo: displayOf(row),
      name: String(row.child_name ?? ''),
      rule, ruleLabel: BOM_RULE_LABEL[rule], code: code ?? rule, reason, ...(path ? { path } : {}),
    });
  };

  // 6) 同层重复：先按子件物料分组，供逐行提示（不自动合并、不自动选版本）
  const byMaterial = new Map<number, LineRow[]>();
  rows.forEach((row) => {
    const list = byMaterial.get(Number(row.child_material_id)) ?? [];
    list.push(row);
    byMaterial.set(Number(row.child_material_id), list);
  });

  const edges = buildEdges(db);

  rows.forEach((row, index) => {
    const ordinal = index + 1;
    if (options?.canSeeMaterial && !options.canSeeMaterial(Number(row.child_material_id))) {
      invisible.add(Number(row.id));
    }
    const displayNo = displayOf(row);

    // 1) 子件已发号：稳定身份看 PLM 号，旧料允许旧料号；不看 ERP 身份
    const code = String(row.identity_model) === 'stable_v1'
      ? (row.plm_no ?? '')
      : (row.plm_no ?? row.mat_code ?? '');
    if (!String(code).trim()) {
      add(row, ordinal, 'child_no_code', `子件 ${row.child_name} 未发号（无 PLM 号/旧料号）`);
    } else if (isTempCode(String(code))) {
      add(row, ordinal, 'child_no_code', `子件 ${row.child_name} 仍是临时号 ${code}（未发号）`);
    }

    // 2) 子件可用：停用/报废/已删除/版本非已发布
    const availability = availabilityOf({
      plmNo: row.plm_no ?? row.mat_code,
      displayNo,
      materialStatus: String(row.material_status ?? ''),
      deletedAt: row.deleted_at === null ? null : String(row.deleted_at),
      revisionStatus: String(row.revision_status ?? ''),
      revisionLabel: row.revision_label,
      allowDraft: Boolean(options?.allowedDraftRevisionIds?.has(Number(row.child_revision_id))),
      allowFrozen: Boolean(options?.allowedDraftRevisionIds?.has(Number(row.child_revision_id))),
    });
    if (!availability.usable) {
      add(row, ordinal, 'child_unavailable', availability.reason ?? '子件不可用', availability.code);
    }

    // 3) 正用量
    const qty = Number(row.qty);
    if (!Number.isFinite(qty) || qty <= 0) {
      add(row, ordinal, 'qty_invalid', `用量 ${row.qty} 不合法：必须大于 0`);
    }

    // 4) 单位一致：行单位 = 子件基本单位
    const lineUnit = String(row.unit ?? '').trim();
    const childUnit = String(row.child_unit ?? '').trim();
    if (lineUnit !== childUnit) {
      add(row, ordinal, 'unit_mismatch',
        `单位“${lineUnit || '空'}”与子件基本单位“${childUnit || '空'}”不一致；请改单位或换用同单位子件`);
    }

    // 6) 同层重复：同一父版本内同一子件物料只能有一行（Q1=B）
    const same = byMaterial.get(Number(row.child_material_id)) ?? [];
    if (same.length > 1) {
      const ordinals = same.map((item) => rows.indexOf(item) + 1).join('、');
      add(row, ordinal, 'duplicate_child',
        `同一父版本内子件 ${displayNo === NO_MATERIAL_NO ? row.child_name : displayNo} 出现 ${same.length} 行（第 ${ordinals} 行）：只允许一个版本；请保留一行、删除其余（不自动合并）`);
    }

    // 5) 多级无环：从本行子件向下递归，能回到父件即为环；共享分支按路径判，不误报
    const cyclePath = findCyclePath(edges, parentMaterialId, parentLabel, row);
    if (cyclePath) {
      add(row, ordinal, 'cycle', `形成循环引用：${cyclePath}；请换料或删除该行`, undefined, cyclePath);
    }
  });

  const orderOf = (rule: BomRuleCode) => BOM_RULE_ORDER.indexOf(rule);
  issues.sort((left, right) => left.ordinal - right.ordinal || orderOf(left.rule) - orderOf(right.rule));
  return issues;
}

type Graph = Map<number, Edge[]>;

function buildEdges(db: Db): Graph {
  const rows = db.prepare(`
    SELECT b.parent_revision_id, b.child_revision_id,
           cr.material_id AS child_material_id, m.plm_no, m.mat_code, m.identity_model,
           cr.revision_label
      FROM md_revision_bom_line b
      JOIN md_material_revision cr ON cr.id = b.child_revision_id
      JOIN md_material m ON m.id = cr.material_id
  `).all() as Array<{
    parent_revision_id: number; child_revision_id: number;
    child_material_id: number; plm_no: string | null; mat_code: string | null;
    identity_model: string; revision_label: string | null;
  }>;
  const graph: Graph = new Map();
  for (const row of rows) {
    const list = graph.get(Number(row.parent_revision_id)) ?? [];
    list.push({
      revisionId: Number(row.child_revision_id),
      materialId: Number(row.child_material_id),
      plmNo: row.plm_no,
      matCode: row.mat_code,
      identityModel: row.identity_model,
      revisionLabel: row.revision_label,
    });
    graph.set(Number(row.parent_revision_id), list);
  }
  return graph;
}

const MAX_CYCLE_DEPTH = 20;

/**
 * 从一行子件向下找“回到父件”的路径。
 *
 * - `onPath` 只记录**当前这条路径**上的版本；共享子件（菱形）从另一条路径再次到达时不会误判。
 * - 只报“能回到本父件”的环：子件自身内部的环不在本父件判（沿用旧规范实现边界），
 *   遇到已在路径上的节点直接跳过，避免死循环。
 */
function findCyclePath(graph: Graph, parentMaterialId: number, parentLabel: string, line: LineRow): string | null {
  const start: Edge = {
    revisionId: Number(line.child_revision_id),
    materialId: Number(line.child_material_id),
    plmNo: line.plm_no,
    matCode: line.mat_code,
    identityModel: line.identity_model,
    revisionLabel: line.revision_label,
  };
  const labelOf = (edge: Edge) => `${materialDisplayNo({
    identityModel: edge.identityModel,
    plmNo: edge.plmNo,
    matCode: edge.matCode,
  })} ${edge.revisionLabel ?? '草稿'}`;
  const onPath = new Set<number>([start.revisionId]);
  const labels = [parentLabel, labelOf(start)];
  // 直接引用父件自身（自引用）：start 就是父物料
  if (start.materialId === parentMaterialId) {
    return [...labels, parentLabel].join(' → ');
  }

  const walk = (edge: Edge): string | null => {
    for (const next of graph.get(edge.revisionId) ?? []) {
      if (next.materialId === parentMaterialId) {
        return [...labels, `${parentLabel}`].join(' → ');
      }
      if (onPath.has(next.revisionId)) continue;
      if (labels.length >= MAX_CYCLE_DEPTH) continue;
      onPath.add(next.revisionId);
      labels.push(labelOf(next));
      const found = walk(next);
      if (found) return found;
      labels.pop();
      onPath.delete(next.revisionId);
    }
    return null;
  };

  return walk(start);
}

export type BomRuleSummary = {
  total: number;
  passed: boolean;
  byRule: Record<BomRuleCode, number>;
};

export function summarizeBomRuleIssues(issues: BomRuleIssue[]): BomRuleSummary {
  const byRule = Object.fromEntries(BOM_RULE_ORDER.map((rule) => [rule, 0])) as Record<BomRuleCode, number>;
  for (const issue of issues) byRule[issue.rule] += 1;
  return { total: issues.length, passed: issues.length === 0, byRule };
}

/** 一行提示语：第 N 行（位号 X）PLM 名称【规则】：原因 */
export function describeBomRuleIssue(issue: BomRuleIssue): string {
  const position = issue.position ? `（位号 ${issue.position}）` : '';
  return `第 ${issue.ordinal} 行${position} ${issue.plmNo} ${issue.name}【${BOM_RULE_LABEL[issue.rule]}】：${issue.reason}`;
}
