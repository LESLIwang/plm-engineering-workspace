import ExcelJS from 'exceljs';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { materialDisplayNo } from './material-display';
import { audit } from '../material-md/audit';
import { assertEntityReadable, unreadableAmong, rejectUnreadable } from '../workspace/material-visibility';
import {
  isTSystemCategory, usageLabel, usageOfMaturity, erpNameFor,
} from '../../../shared/erp-code-rule';
import { erpListPurposeOfUsage } from '../../../shared/erp-purpose';
import { parentErpGateOf } from '../material-switch/release-gate';
import {
  snapshotOf, digestOf, diffSnapshots,
  type ErpSnapshot, type ErpSnapshotDiff,
} from './erp-snapshot';
import { resolveHistoryReasons } from './erp-history';
import { readRevisionErpIdentity } from './revision-erp-identity';

 

export type ErpListActor = { userId: number; username: string };
export type ErpListDecision = 'keep' | 'expand';
export type ErpListFormat = 'erp' | 'hierarchy' | 'kingdee';

export type ErpListInput = {
  /** 输出格式：erp=导入模板（默认）；hierarchy=层级讲解表 */
  format?: ErpListFormat;
   
  decisions?: Record<string, ErpListDecision>;
   
  historyReasons?: Record<string, string>;
   
  planId?: number;
  /**
   * 兼容入口：一条原因填给所有历史项（旧界面/旧调用）。
   * 新界面按 `historyReasons` 逐项确认；两者同时存在时，逐项值优先。
   */
  historyReason?: string;
};

type ParentRow = {
  id: number; material_id: number; revision_seq: number; revision_label: string | null;
  status: string; maturity: string | null; name_key: string; spec: string; unit: string;
  supply: string; financial_category: number; plm_no: string | null;
  mat_code: string | null; identity_model: string;
  mat_name: string;
  material_status: string; deleted_at: string | null; current_published_revision_id: number | null;
};

type LineRow = {
  id: number; position: string | null; qty: number; unit: string;
  child_revision_id: number; revision_label: string | null; revision_status: string;
  maturity: string | null; name_key: string; spec: string; rev_unit: string; supply: string;
  financial_category: number; material_id: number; plm_no: string | null;
  mat_code: string | null; identity_model: string;
  mat_name: string;
  material_status: string; deleted_at: string | null; current_published_revision_id: number | null;
};

type BindingRow = {
  id: number; erp_identity_id: number; purpose: string; status: string; valid_to: string | null;
  erp_code: string; identity_status: string;
};

const MAX_DEPTH = 12;
const DECIMAL = 6;

function roundQty(value: number): number {
  const factor = 10 ** DECIMAL;
  return Math.round(value * factor) / factor;
}

function fmtQty(value: number): string {
  return String(roundQty(value));
}

function purposeOf(material: { financial_category: number; maturity: string | null }): 'validation' | 'production' {
  // 非 T 类别固定单码（single → production）；T 体系按成熟度得到用途。
  // 再走与首发/升版共用的归一表，清单不再自己写 verify/trial 条件（D1）。
  return erpListPurposeOfUsage(usageOf(material));
}

function usageOf(material: { financial_category: number; maturity: string | null }) {
  return isTSystemCategory(material.financial_category)
    ? usageOfMaturity(material.financial_category, material.maturity)
    : 'single' as const;
}

function purposeText(material: { financial_category: number; maturity: string | null }): string {
  return usageLabel(usageOf(material));
}

/**
 * 层级表成熟度文案：只使用该行明确修订的 maturity。
 * 空值写“成熟度缺失”，不从 ERP 码、父项或同料最新修订推断。
 */
function maturityText(value: string | null | undefined): string {
  const maturity = String(value ?? '').trim().toUpperCase();
  if (!maturity) return '成熟度缺失';
  if (maturity === 'T1') return 'T1 样机研制';
  if (maturity === 'T2') return 'T2 试产';
  if (maturity === 'T3') return 'T3 量产';
  return `${maturity}（未识别）`;
}

function currentBinding(db: Db, materialId: number, revisionId: number, purpose: 'validation' | 'production'): BindingRow | undefined {
  return db.prepare(`
    SELECT b.id, b.erp_identity_id, b.purpose, b.status, b.valid_to,
           i.erp_code, i.status AS identity_status
      FROM md_erp_binding b
      JOIN md_erp_identity i ON i.id = b.erp_identity_id
     WHERE b.material_id = ? AND b.revision_id = ? AND b.purpose = ?
       AND b.status = 'current' AND b.valid_to IS NULL
     ORDER BY b.id DESC LIMIT 1
  `).get(materialId, revisionId, purpose) as BindingRow | undefined;
}

/** 该版本是否有过绑定（含已转历史）：用于区分“从没建码”与“旧码已被别的版本接管” */
function anyBinding(db: Db, materialId: number, revisionId: number, purpose: 'validation' | 'production'): BindingRow | undefined {
  return db.prepare(`
    SELECT b.id, b.erp_identity_id, b.purpose, b.status, b.valid_to,
           i.erp_code, i.status AS identity_status
      FROM md_erp_binding b
      JOIN md_erp_identity i ON i.id = b.erp_identity_id
     WHERE b.material_id = ? AND b.revision_id = ? AND b.purpose = ?
     ORDER BY CASE WHEN b.status = 'current' AND b.valid_to IS NULL THEN 0 ELSE 1 END, b.id DESC
     LIMIT 1
  `).get(materialId, revisionId, purpose) as BindingRow | undefined;
}

function currentPublishedOf(db: Db, materialId: number, revisionId: number | null): { id: number; label: string | null; spec: string } | undefined {
  if (!revisionId) return undefined;
  return db.prepare('SELECT id, revision_label AS label, spec FROM md_material_revision WHERE id = ? AND material_id = ?')
    .get(revisionId, materialId) as { id: number; label: string | null; spec: string } | undefined;
}

/** 项目编码规则：1 位财务大类 + 10 位流水号 = 11 位数字 */
const FULL_ERP_CODE = /^\d{11}$/;

 
function sameCodeRebindOf(
  db: Db, materialId: number, revisionId: number, purpose: 'validation' | 'production',
): { code: string; currentRevisionId: number; currentRevisionLabel: string | null } | null {
  const previous = db.prepare(`
    SELECT i.erp_code
      FROM md_erp_binding b
      JOIN md_erp_identity i ON i.id = b.erp_identity_id
     WHERE b.material_id = ? AND b.revision_id = ? AND b.purpose = ?
     ORDER BY b.id DESC
  `).all(materialId, revisionId, purpose) as Array<{ erp_code: string }>;

  for (const item of previous) {
    const code = String(item.erp_code ?? '').trim();
    if (!FULL_ERP_CODE.test(code)) continue;
    const current = db.prepare(`
      SELECT b.revision_id, r.revision_label
        FROM md_erp_binding b
        JOIN md_erp_identity i ON i.id = b.erp_identity_id
        JOIN md_material_revision r ON r.id = b.revision_id
       WHERE b.material_id = ? AND b.purpose = ?
         AND b.status = 'current' AND b.valid_to IS NULL
         AND i.erp_code = ? AND i.status = 'active'
         AND b.revision_id <> ?
       ORDER BY b.id DESC LIMIT 1
    `).get(materialId, purpose, code, revisionId) as { revision_id: number; revision_label: string | null } | undefined;
    if (current) {
      return {
        code,
        currentRevisionId: Number(current.revision_id),
        currentRevisionLabel: current.revision_label ?? null,
      };
    }
  }
  return null;
}

type Blocker = { code: string; message: string; occurrenceKey?: string; materialId?: number };

 
export type ErpHistoryRow = {
  materialId: number; plmNo: string | null; displayNo: string; name: string;
  revisionId: number; revisionLabel: string | null;
  currentRevisionId: number | null; currentRevisionLabel: string | null;
  referencedSpec: string; currentSpec: string | null; specDiff: boolean;
  /** 引用版本在该用途上曾用/沿用的 ERP 码 */
  code: string | null;
  /** 该用途当前的 ERP 码（码仍 current 或同码换绑时与 code 相同；真换码时不同） */
  currentCode: string | null;
  /** 该历史版本自身仍有 current 绑定（码未换绑，例如跨成熟度） */
  codeStillCurrent: boolean;
  /** 同码换绑：码没换，只是绑到了更新的技术版本 */
  sameCodeRebind: boolean;
  /** 本项的使用原因（逐项确认后写入） */
  reason: string | null;
};

export type ErpOccurrence = {
  key: string;
  lineId: number;
  depth: number;
  parentKey: string | null;
  path: string;
  materialId: number;
  /** 永久号原值；旧料为 null。界面显示请用 displayNo */
  plmNo: string | null;
  /** 展示用物料号（旧料=有效旧号；无号=未发号） */
  displayNo: string;
  name: string;
  revisionId: number;
  revisionLabel: string | null;
  maturity: string | null;
  spec: string;
  supply: string;
  unit: string;
  qty: number;
  accumulatedQty: number;
  position: string | null;
  hasChildren: boolean;
  childCount: number;
  defaultDecision: ErpListDecision;
  decision: ErpListDecision;
  historical: boolean;
  output: boolean;
  erpCode: string | null;
  erpName: string | null;
  purpose: 'validation' | 'production';
  purposeLabel: string;
  blockers: Blocker[];
};

export type ErpOutputRow = {
  no: number;
  erpCode: string | null;
  erpName: string;
  materialId: number;
  /** 永久号原值；旧料为 null。界面显示请用 displayNo */
  plmNo: string | null;
  /** 展示用物料号（旧料=有效旧号；无号=未发号） */
  displayNo: string;
  name: string;
  spec: string;
  revisionId: number;
  revisionLabel: string | null;
  maturity: string | null;
  purpose: 'validation' | 'production';
  purposeLabel: string;
  qty: number;
  unit: string;
  positions: string[];
  positionText: string;
  sources: Array<{ path: string; position: string | null; qty: number }>;
  historical: boolean;
  history: ErpHistoryRow | null;
  blockers: Blocker[];
};

export type ErpListTemplate = {
  kind: 'drill';
  importable: false;
  label: string;
  note: string;
  source: string;
};

 
export type ErpOfflineView = {
  reason: 'historical_parent_same_code';
  title: '仅供线下使用';
  parentRevisionId: number;
  parentRevisionLabel: string | null;
  currentRevisionId: number;
  currentRevisionLabel: string | null;
  code: string;
  pushBlocked: true;
  note: string;
};

export type ErpListView = {
  parent: {
    materialId: number;
    /** 永久号原值；旧料为 null。界面显示请用 displayNo */
    plmNo: string | null;
    /** 展示用物料号（旧料=有效旧号；无号=未发号） */
    displayNo: string;
    name: string; revisionId: number; revisionLabel: string | null;
    revisionSeq: number; maturity: string | null; spec: string; category: number;
    purpose: 'validation' | 'production'; purposeLabel: string;
    erpCode: string | null; erpName: string;
  };
  template: ErpListTemplate;
  /** 历史父版本同码换绑：非空即“仅供线下使用”，不进入推送/排队/同步 */
  offline: ErpOfflineView | null;
  generatedAt: string;
  operator: string;
  decisions: Record<string, ErpListDecision>;
  occurrences: ErpOccurrence[];
  rows: ErpOutputRow[];
  blockers: Blocker[];
  warnings: string[];
   
  plan: null | {
    id: number;
    confirmedBy: string;
    confirmedAt: string;
    rowCount: number;
    occurrenceCount: number;
    check: {
      checkedAt: string;
      changed: boolean;
      total: number;
      diffs: ErpSnapshotDiff[];
    };
  };
  history: {
    /** 本次清单是否涉及历史子版本（涉及就必须逐项确认） */
    required: boolean;
    /** 本次确认走的是“旧通用原因全选”还是“逐项确认” */
    confirmMode: 'legacy_all' | 'per_item';
    /** 混传：带了通用原因但处于逐项模式，通用原因不参与填充 */
    mixedReasonIgnored: boolean;
    /** 全部历史项都已填原因 */
    allConfirmed: boolean;
    /** 兼容字段：只有一项时等于该项原因；多项时为 null（请读 reasons） */
    reason: string | null;
    /** 逐项原因：key = 历史项 revisionId */
    reasons: Record<string, string>;
    rows: ErpHistoryRow[];
  };
  summary: {
    occurrenceCount: number; outputRowCount: number; keptCount: number; expandedCount: number;
    mergedOccurrences: number; historyRowCount: number;
  };
  canDownload: boolean;
};

const TEMPLATE: ErpListTemplate = {
  kind: 'drill',
  importable: false,
  label: '演练格式',
  note: '未取得现场 ERP BOM 导入模板与字段契约；列名与格式仅用于业务演练与核对，不得直接导入 ERP。',
  source: 'BUSINESS-DEMO-20261115/M/ERP-FACTS.md §5：只证实 T_ENG_BOM 表/版本字段，未取得单层清单维护与读回契约',
};

const DASH = '—';
const nowIso = () => new Date().toISOString();

type PlanRow = {
  id: number; status: string; purpose: string; snapshot_json: string; snapshot_digest: string;
  row_count: number; occurrence_count: number; confirmed_by: string; confirmed_at: string;
};

 
function findPlanRow(
  db: Db, materialId: number, revisionId: number, purpose: 'validation' | 'production', planId?: number,
): PlanRow | undefined {
  const columns = 'id, status, purpose, snapshot_json, snapshot_digest, row_count, occurrence_count, confirmed_by, confirmed_at';
  try {
    if (planId !== undefined) {
      const row = db.prepare(
        `SELECT ${columns} FROM md_erp_list_plan WHERE id = ? AND material_id = ? AND revision_id = ?`,
      ).get(planId, materialId, revisionId) as PlanRow | undefined;
      if (!row) throw AppError.notFound('方案不存在或不属于该父版本');
      return row;
    }
    return db.prepare(
      `SELECT ${columns} FROM md_erp_list_plan
        WHERE material_id = ? AND revision_id = ? AND purpose = ? AND status = 'active'
        LIMIT 1`,
    ).get(materialId, revisionId, purpose) as PlanRow | undefined;
  } catch (error) {
    if (error instanceof AppError) throw error;
    return undefined;
  }
}

function blockerText(items: Blocker[]): string {
  return items.map((item) => item.message).join('；');
}

function dedupeBlockers(items: Blocker[]): Blocker[] {
  const seen = new Set<string>();
  const result: Blocker[] = [];
  for (const item of items) {
    const key = `${item.code}\u0001${item.occurrenceKey ?? ''}\u0001${item.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

/**
 * 计算一份单层清单。**不写库、不发文件**；preview 与 export 共用，保证“看到的=下载的”。
 */
export function buildErpList(db: Db, actor: ErpListActor, materialId: number, revisionId: number, input: ErpListInput): ErpListView {
  // step9 尚未合并 fix2 的结构读 helper；这里直接复用既有对象读（源结构=父物料）
  assertEntityReadable(db, { userId: actor.userId }, 'material', materialId);

  const parent = db.prepare(`
    SELECT r.id, r.material_id, r.revision_seq, r.revision_label, r.status, r.maturity,
           r.name_key, r.spec, r.unit, r.supply, r.financial_category,
           m.plm_no, m.mat_code, m.identity_model, m.mat_name,
           m.status AS material_status, m.deleted_at,
           p.current_published_revision_id
      FROM md_material_revision r
      JOIN md_material m ON m.id = r.material_id
      LEFT JOIN md_material_pointer p ON p.material_id = m.id
     WHERE r.id = ? AND r.material_id = ?
  `).get(revisionId, materialId) as ParentRow | undefined;
  if (!parent) throw AppError.notFound('版本不存在或不属于该物料');
  const parentDisplayNo = materialDisplayNo({
    identityModel: parent.identity_model,
    plmNo: parent.plm_no,
    matCode: parent.mat_code,
  });
  if (parent.status !== 'published') {
    throw AppError.conflict('父版本尚未发布：BOM 冻结后才能导出 ERP 单层清单');
  }
  if (parent.deleted_at) throw AppError.conflict('物料已删除，不能导出');

  const blockers: Blocker[] = [];
  const warnings: string[] = [];
  const parentPurpose = purposeOf(parent);
  const parentUsage = usageOf(parent);
  const parentBinding = currentBinding(db, materialId, revisionId, parentPurpose);
  if (!isTSystemCategory(parent.financial_category)) {
    // 非 T 类别只有单码；成熟度为空是正常的
  } else if (!parent.maturity) {
    blockers.push({ code: 'PARENT_MISSING_MATURITY', message: '父版本缺少成熟度，无法确定 ERP 用途码', materialId });
  }
   
  let offline: ErpOfflineView | null = null;
  if (!parentBinding) {
    const moved = anyBinding(db, materialId, revisionId, parentPurpose);
    const rebind = moved ? sameCodeRebindOf(db, materialId, revisionId, parentPurpose) : null;
    const historicalParent = parent.current_published_revision_id !== null
      && Number(parent.current_published_revision_id) !== Number(revisionId);
    if (rebind && historicalParent) {
      offline = {
        reason: 'historical_parent_same_code',
        title: '仅供线下使用',
        parentRevisionId: revisionId,
        parentRevisionLabel: parent.revision_label,
        currentRevisionId: rebind.currentRevisionId,
        currentRevisionLabel: rebind.currentRevisionLabel,
        code: rebind.code,
        pushBlocked: true,
        note: `历史父版本 ${parent.revision_label ?? `#${revisionId}`} 与当前执行版 `
          + `${rebind.currentRevisionLabel ?? `#${rebind.currentRevisionId}`} 使用同一 ERP 码 ${rebind.code}；`
          + '本清单仅供线下手动替换，PLM 不推送 ERP、不排队、不同步，也不回填线下结果。',
      };
      warnings.push(offline.note);
    } else {
      blockers.push({
        code: moved ? 'PARENT_CODE_MOVED' : 'PARENT_MISSING_CODE',
        message: moved
          ? `父版本 ${parent.revision_label ?? `#${revisionId}`} 的${purposeText(parent)}已转历史（当前绑定在其它版本），不能作为新 ERP 业务`
          : `父版本没有当前${purposeText(parent)}绑定；单层清单需要父项 ERP 编码`,
        materialId,
      });
    }
  } else if (parentBinding.identity_status !== 'active') {
    blockers.push({ code: 'PARENT_CODE_DISABLED', message: '父项 ERP 身份不是 active，不能导出', materialId });
  }

   
  let gate: ReturnType<typeof parentErpGateOf> | null = null;
  try {
    gate = parentErpGateOf(db, materialId);
  } catch {
    blockers.push({ code: 'G04_UNAVAILABLE', message: '父 BOM 同步任务表不可用，无法判断 G04 放行状态', materialId });
  }
  if (gate?.blocked) {
    blockers.push({
      code: 'G04_ERP_SYNC_PENDING',
      message: `受影响父项还有 ${gate.pendingCount} 项 ERP 同步未读回一致：${gate.reasons.join('；') || '请先在父 BOM 同步待办办理'}`,
      materialId,
    });
  }

  const overrides: Record<string, ErpListDecision> = {};
  for (const [key, value] of Object.entries(input.decisions ?? {})) {
    if (value === 'keep' || value === 'expand') overrides[key] = value;
  }

  const occurrences: ErpOccurrence[] = [];
  const readMaterialIds = new Set<number>([materialId]);
  const historyMap = new Map<number, ErpListView['history']['rows'][number]>();

  const linesOf = (parentRevisionId: number): LineRow[] => db.prepare(`
    SELECT b.id, b.position, b.qty, b.unit, b.child_revision_id,
           r.revision_label, r.status AS revision_status, r.maturity, r.name_key, r.spec,
           r.unit AS rev_unit, r.supply, r.financial_category,
           m.id AS material_id, m.plm_no, m.mat_code, m.identity_model, m.mat_name,
           m.status AS material_status, m.deleted_at,
           p.current_published_revision_id
      FROM md_revision_bom_line b
      JOIN md_material_revision r ON r.id = b.child_revision_id
      JOIN md_material m ON m.id = r.material_id
      LEFT JOIN md_material_pointer p ON p.material_id = m.id
     WHERE b.parent_revision_id = ?
     ORDER BY b.position IS NULL, b.position, b.id
  `).all(parentRevisionId) as LineRow[];

  const countChildren = (revisionIdOfChild: number): number => Number((db.prepare(
    'SELECT COUNT(*) AS c FROM md_revision_bom_line WHERE parent_revision_id = ?',
  ).get(revisionIdOfChild) as { c: number }).c);

  const visit = (
    parentRevisionId: number,
    parentPath: string,
    parentKey: string | null,
    multiplier: number,
    depth: number,
    ancestors: Set<number>,
  ): void => {
    for (const line of linesOf(parentRevisionId)) {
      readMaterialIds.add(Number(line.material_id));
      const key = parentKey ? `${parentKey}.L${line.id}` : `L${line.id}`;
      const childCount = countChildren(line.child_revision_id);
      const selfMade = line.supply === '自制' || line.supply === '自制+委外';
       
      const defaultDecision: ErpListDecision = childCount > 0 && selfMade ? 'expand' : 'keep';
      const decision = overrides[key] ?? defaultDecision;
      const lineDisplayNo = materialDisplayNo({
        identityModel: line.identity_model,
        plmNo: line.plm_no,
        matCode: line.mat_code,
      });
      const path = `${parentPath} > ${lineDisplayNo}/${line.revision_label ?? `#${line.child_revision_id}`}`;
      const accumulatedQty = roundQty(multiplier * Number(line.qty));
      const occBlockers: Blocker[] = [];

      const historical = line.current_published_revision_id !== null
        && Number(line.current_published_revision_id) !== Number(line.child_revision_id);
      let occHistory: ErpListView['history']['rows'][number] | null = null;
      if (historical) {
        const current = currentPublishedOf(db, Number(line.material_id), line.current_published_revision_id);
        if (current) {
          const lineMaterialId = Number(line.material_id);
          const linePurpose = purposeOf(line);
          const ownBinding = currentBinding(db, lineMaterialId, Number(line.child_revision_id), linePurpose);
          const previousBinding = anyBinding(db, lineMaterialId, Number(line.child_revision_id), linePurpose);
          const rebind = ownBinding
            ? null
            : sameCodeRebindOf(db, lineMaterialId, Number(line.child_revision_id), linePurpose);
          occHistory = {
            materialId: lineMaterialId, plmNo: line.plm_no, displayNo: lineDisplayNo, name: line.name_key,
            revisionId: Number(line.child_revision_id), revisionLabel: line.revision_label,
            currentRevisionId: current.id, currentRevisionLabel: current.label,
            referencedSpec: line.spec, currentSpec: current.spec,
            specDiff: String(current.spec ?? '') !== String(line.spec ?? ''),
            code: previousBinding?.erp_code ?? null,
            currentCode: ownBinding?.erp_code ?? rebind?.code ?? null,
            codeStillCurrent: Boolean(ownBinding),
            sameCodeRebind: Boolean(rebind),
            reason: null,
          };
           
          historyMap.set(Number(line.child_revision_id), occHistory);
        }
      }
      if (line.current_published_revision_id === null) {
        occBlockers.push({ code: 'MISSING_POINTER', message: `${lineDisplayNo} 没有当前已发布版本指针，无法判断历史/最新`, occurrenceKey: key, materialId: line.material_id });
      }
      if (line.deleted_at) {
        occBlockers.push({ code: 'MATERIAL_DELETED', message: `${lineDisplayNo} 已删除，不能进入新 ERP 清单`, occurrenceKey: key, materialId: line.material_id });
      }
      if (line.material_status === 'disabled' || line.material_status === 'scrapped') {
        occBlockers.push({ code: 'MATERIAL_DISABLED', message: `${lineDisplayNo} 已停用/废止，不能进入新 ERP 清单`, occurrenceKey: key, materialId: line.material_id });
      }

      const occ: ErpOccurrence = {
        key, lineId: Number(line.id), depth, parentKey, path,
        materialId: Number(line.material_id), plmNo: line.plm_no, displayNo: lineDisplayNo, name: line.name_key,
        revisionId: Number(line.child_revision_id), revisionLabel: line.revision_label,
        maturity: line.maturity, spec: line.spec, supply: line.supply,
        unit: line.unit, qty: Number(line.qty), accumulatedQty,
        position: line.position, hasChildren: childCount > 0, childCount,
        defaultDecision, decision, historical, output: decision === 'keep',
        erpCode: null, erpName: null,
        purpose: purposeOf(line), purposeLabel: purposeText(line),
        blockers: occBlockers,
      };

      if (decision === 'expand') {
        if (depth >= MAX_DEPTH) {
          occBlockers.push({ code: 'DEPTH_LIMIT', message: `展开超过 ${MAX_DEPTH} 层，已停止；请检查结构`, occurrenceKey: key, materialId: line.material_id });
        } else if (!childCount) {
          occBlockers.push({ code: 'NO_CHILD_BOM', message: `${lineDisplayNo}/${line.revision_label ?? '当前版'} 没有 BOM 行，无法继续展开；请改为保留`, occurrenceKey: key, materialId: line.material_id });
        } else if (line.revision_status !== 'published') {
          occBlockers.push({ code: 'CHILD_NOT_PUBLISHED', message: `${lineDisplayNo}/${line.revision_label ?? '当前版'} 不是已发布版本，不能展开`, occurrenceKey: key, materialId: line.material_id });
        } else if (ancestors.has(Number(line.child_revision_id))) {
          occBlockers.push({ code: 'CYCLE', message: `展开 ${lineDisplayNo}/${line.revision_label ?? '当前版'} 会形成循环引用`, occurrenceKey: key, materialId: line.material_id });
        } else {
          const nextAncestors = new Set(ancestors);
          nextAncestors.add(Number(line.child_revision_id));
          visit(Number(line.child_revision_id), path, key, accumulatedQty, depth + 1, nextAncestors);
        }
      } else {
        // 保留：这一行进入清单，不再展开其下属（父子不重复）
        if (isTSystemCategory(line.financial_category) && !line.maturity) {
          occBlockers.push({ code: 'MISSING_MATURITY', message: `${line.plm_no} 缺少成熟度，无法映射 ERP 用途码`, occurrenceKey: key, materialId: line.material_id });
        }
        const purpose = purposeOf(line);
        const binding = currentBinding(db, Number(line.material_id), Number(line.child_revision_id), purpose);
        let resolvedCode = binding?.erp_code ?? null;
        if (!binding) {
          const previous = anyBinding(db, Number(line.material_id), Number(line.child_revision_id), purpose);
          if (!previous) {
            occBlockers.push({
              code: 'MISSING_CODE',
              message: `${lineDisplayNo}/${line.revision_label ?? '当前版'} 没有当前${purposeText(line)}绑定`,
              occurrenceKey: key, materialId: line.material_id,
            });
          } else {
             
            const rebind = sameCodeRebindOf(db, Number(line.material_id), Number(line.child_revision_id), purpose);
            if (rebind) {
              resolvedCode = rebind.code;
              warnings.push(
                `${line.plm_no}/${line.revision_label ?? '当前版'}：同一 ERP 码 ${rebind.code} 当前绑定在 `
                + `${rebind.currentRevisionLabel ?? `#${rebind.currentRevisionId}`}；按 F03 逐项确认后可导出`,
              );
            } else {
              occBlockers.push({
                code: 'CODE_MOVED',
                message: `${line.plm_no}/${line.revision_label ?? '当前版'} 的${purposeText(line)}已转历史（当前绑定在其它版本）；按 H03 需先受控重新启用/换绑，不能沿用旧码`,
                occurrenceKey: key, materialId: line.material_id,
              });
            }
          }
        } else if (binding.identity_status !== 'active') {
          occBlockers.push({ code: 'CODE_DISABLED', message: `${lineDisplayNo} 的 ERP 身份不是 active`, occurrenceKey: key, materialId: line.material_id });
        }
        occ.erpCode = resolvedCode;
        occ.erpName = erpNameFor(line.name_key, line.financial_category, line.maturity);
      }

      occ.blockers = occBlockers;
      occurrences.push(occ);
      blockers.push(...occBlockers);
    }
  };

  visit(revisionId, `${parentDisplayNo}/${parent.revision_label ?? `#${revisionId}`}`, null, 1, 0, new Set([revisionId]));

   
  const unreadable = unreadableAmong(db, { userId: actor.userId }, 'material', [...readMaterialIds]);
  if (unreadable.length) rejectUnreadable('export');

  // 合并：同实际版本 + 同用途码 + 同单位；保留来源路径/位号
  const rowMap = new Map<string, ErpOutputRow>();
  const kept = occurrences.filter((occ) => occ.decision === 'keep');
  for (const occ of kept) {
    const key = `${occ.materialId}|${occ.revisionId}|${occ.erpCode ?? 'NOCODE'}|${occ.unit}`;
    let row = rowMap.get(key);
    if (!row) {
      row = {
        no: rowMap.size + 1,
        erpCode: occ.erpCode,
        erpName: occ.erpName ?? occ.name,
        materialId: occ.materialId, plmNo: occ.plmNo, displayNo: occ.displayNo,
        name: occ.name, spec: occ.spec,
        revisionId: occ.revisionId, revisionLabel: occ.revisionLabel, maturity: occ.maturity,
        purpose: occ.purpose, purposeLabel: occ.purposeLabel,
        qty: 0, unit: occ.unit, positions: [], positionText: '',
        sources: [], historical: false, history: null, blockers: [],
      };
      rowMap.set(key, row);
    }
    row.qty = roundQty(row.qty + occ.accumulatedQty);
    if (occ.position && !row.positions.includes(occ.position)) row.positions.push(occ.position);
    row.sources.push({ path: occ.path, position: occ.position, qty: occ.accumulatedQty });
    row.historical = row.historical || occ.historical;
    row.blockers.push(...occ.blockers);
    if (occ.historical) {
      const history = historyMap.get(occ.revisionId);
      if (history) {
        row.history = history;
        row.blockers.push({
          code: 'HISTORY_SUBVERSION',
          message: `${occ.displayNo}/${occ.revisionLabel ?? '当前版'} 是历史子版本（当前已发布 ${history.currentRevisionLabel ?? '—'}）`,
          materialId: occ.materialId,
        });
      }
    }
  }
  const rows = [...rowMap.values()].map((row, index) => ({
    ...row,
    no: index + 1,
    positionText: row.positions.join('、'),
    blockers: dedupeBlockers(row.blockers),
  }));

  const historyRows = [...historyMap.values()];
   
  const historyResolution = resolveHistoryReasons(historyRows.map((item) => item.revisionId), input);
  for (const item of historyRows) {
    item.reason = historyResolution.reasons[String(item.revisionId)] || null;
  }

  const missingReasons = historyRows.filter((item) => (item.reason ?? '').length < 2);
  if (missingReasons.length) {
    blockers.push({
      code: 'HISTORY_REASON_REQUIRED',
      message: `本次清单涉及 ${historyRows.length} 个历史子版本，其中 ${missingReasons.length} 项未填使用原因`
        + `（${missingReasons.map((item) => `${item.displayNo}/${item.revisionLabel ?? '—'}`).join('、')}）：`
        + '按 F03 需逐项确认并填写原因（每项至少 2 字）后才能导出'
        + (historyResolution.mixed ? '；本次同时传了通用原因，但逐项模式下不会用它自动确认未填项' : ''),
    });
  }
  const tooLongReasons = historyRows.filter((item) => (item.reason ?? '').length > 500);
  if (tooLongReasons.length) {
    blockers.push({
      code: 'HISTORY_REASON_TOO_LONG',
      message: `历史版本使用原因不能超过 500 字（${tooLongReasons.map((item) => `${item.displayNo}/${item.revisionLabel ?? '—'}`).join('、')}）`,
    });
  }
  if (rows.length === 0) {
    blockers.push({ code: 'NO_OUTPUT_ROWS', message: '没有可输出的 ERP 行：请检查保留/展开选择，至少保留一个末端组件' });
  }
  for (const row of rows) {
    if (!row.erpCode) {
      blockers.push({ code: 'ROW_MISSING_CODE', message: `输出行 ${row.displayNo}/${row.revisionLabel ?? '—'} 没有 ERP 编码`, materialId: row.materialId });
    }
  }

  const uniqueBlockers = dedupeBlockers(blockers);
  const view: ErpListView = {
    parent: {
      materialId, plmNo: parent.plm_no, displayNo: parentDisplayNo, name: parent.name_key,
      revisionId, revisionLabel: parent.revision_label, revisionSeq: Number(parent.revision_seq),
      maturity: parent.maturity, spec: parent.spec, category: Number(parent.financial_category),
      purpose: parentPurpose, purposeLabel: parentUsage === 'single' ? '单码' : purposeText(parent),
      erpCode: parentBinding?.erp_code ?? offline?.code ?? null,
      erpName: erpNameFor(parent.name_key, Number(parent.financial_category), parent.maturity),
    },
    template: TEMPLATE,
    offline,
    generatedAt: nowIso(),
    operator: actor.username,
    decisions: overrides,
    occurrences,
    rows,
    blockers: uniqueBlockers,
    warnings: [
      ...warnings,
      ...(historyRows.some((item) => item.specDiff) ? ['历史子版本与当前已发布版本的规格不同，已在清单中列出差异'] : []),
    ],
    plan: null,
    history: {
      required: historyRows.length > 0,
      confirmMode: historyResolution.mode,
      mixedReasonIgnored: historyResolution.mixed,
      allConfirmed: historyRows.every((item) => (item.reason ?? '').length >= 2),
      // 兼容：只有一项时等于该项原因；多项时请读 reasons（不把多条原因拼成一句假装“一条原因”）
      reason: historyRows.length === 1 ? (historyRows[0].reason ?? null) : null,
      reasons: Object.fromEntries(historyRows.map((item) => [String(item.revisionId), item.reason ?? ''])),
      rows: historyRows,
    },
    summary: {
      occurrenceCount: occurrences.length,
      outputRowCount: rows.length,
      keptCount: kept.length,
      expandedCount: occurrences.length - kept.length,
      mergedOccurrences: Math.max(0, kept.length - rows.length),
      historyRowCount: historyRows.length,
    },
    canDownload: uniqueBlockers.length === 0,
  };

   
  const planRow = findPlanRow(db, materialId, revisionId, parentPurpose, input.planId);
  if (planRow) {
    try {
      const saved = JSON.parse(planRow.snapshot_json) as ErpSnapshot;
      const current = snapshotOf(view);
      const { diffs, total } = diffSnapshots(saved, current);
      const digestMismatch = digestOf(saved) !== planRow.snapshot_digest;
      view.plan = {
        id: Number(planRow.id),
        confirmedBy: planRow.confirmed_by,
        confirmedAt: planRow.confirmed_at,
        rowCount: Number(planRow.row_count),
        occurrenceCount: Number(planRow.occurrence_count),
        check: {
          checkedAt: nowIso(),
          changed: total > 0 || digestMismatch || planRow.status !== 'active',
          total: total || (digestMismatch ? 1 : 0),
          diffs,
        },
      };
      if (planRow.status !== 'active') {
        view.blockers.push({
          code: 'PLAN_SUPERSEDED',
          message: `方案 #${planRow.id} 已被重新核定替代；请使用当前 active 方案，或重新核定后再导出`,
          materialId,
        });
      }
    } catch {
      // 快照损坏：不冒充“已复核”，但也不阻断原预览；导出会因缺少可用方案而按新导出处理
      view.plan = null;
    }
  }

  return view;
}

export function previewErpList(
  db: Db, actor: ErpListActor, materialId: number, revisionId: number, input: ErpListInput,
): ErpListView {
  return buildErpList(db, actor, materialId, revisionId, input);
}

/** 层级表预览（讲解用；与 ERP 模板同一授权口径） */
export function previewHierarchy(
  db: Db, actor: ErpListActor, materialId: number, revisionId: number,
): HierarchyView {
  return buildHierarchyList(db, actor, materialId, revisionId);
}

function fillSheet(sheet: ExcelJS.Worksheet, view: ErpListView) {
  sheet.addRow([view.offline
    ? 'ERP 单层清单（演练格式·仅供线下使用，不可直接导入 ERP）'
    : 'ERP 单层清单（演练格式，不可直接导入 ERP）']);
  sheet.mergeCells('A1:K1');
  const title = sheet.getRow(1);
  title.font = { bold: true, size: 14 };
  title.alignment = { vertical: 'middle', horizontal: 'left' };
  title.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF4B183' } };
  sheet.addRow([
    `父项：${view.parent.plmNo} ${view.parent.name} / ${view.parent.revisionLabel ?? '—'}`,
    `成熟度：${view.parent.maturity ?? '—'}`,
    `ERP 用途：${view.parent.purposeLabel}`,
    `父项 ERP 编码：${view.parent.erpCode ?? '—'}`,
  ]);
  sheet.mergeCells('A2:D2');
  if (view.offline) {
    sheet.addRow([`使用边界：${view.offline.note}`]);
    sheet.mergeCells(`A${sheet.rowCount}:K${sheet.rowCount}`);
    sheet.getRow(sheet.rowCount).font = { bold: true, color: { argb: 'FFC00000' } };
  }
  sheet.addRow([]);
  const header = sheet.addRow([
    '序号', 'ERP 编码', 'ERP 名称', 'PLM 永久号', '物料名称', '子件版本', '成熟度',
    '数量', '单位', '位号', '来源路径',
  ]);
  header.font = { bold: true };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE7E6E6' } };
  for (const row of view.rows) {
    sheet.addRow([
      row.no, row.erpCode ?? '—', row.erpName, row.plmNo, row.name, row.revisionLabel ?? '—',
      row.maturity ?? '—', row.qty, row.unit, row.positionText || '', row.sources.map((item) => item.path).join('；'),
    ]);
  }
  sheet.addRow([]);
  sheet.addRow([`说明：${view.template.note}`]);
  sheet.mergeCells(`A${sheet.rowCount}:K${sheet.rowCount}`);
  sheet.getRow(sheet.rowCount).font = { color: { argb: 'FFC00000' } };
  sheet.columns.forEach((column, index) => {
    column.width = [7, 16, 26, 14, 26, 11, 9, 9, 8, 16, 56][index] ?? 14;
  });
  sheet.views = [{ state: 'frozen', ySplit: 4 }];
}

function fillMeta(sheet: ExcelJS.Worksheet, view: ErpListView, checksum: string, downloadAt: string) {
  sheet.columns = [{ header: '项目', key: 'key', width: 24 }, { header: '内容', key: 'value', width: 80 }];
  sheet.addRows([
    { key: '父项', value: `${view.parent.plmNo} ${view.parent.name}` },
    { key: '父项版本', value: view.parent.revisionLabel ?? `#${view.parent.revisionId}` },
    { key: '父版本状态', value: view.offline
      ? `历史版本（当前执行版 ${view.offline.currentRevisionLabel ?? `#${view.offline.currentRevisionId}`}）`
      : '当前执行版' },
    { key: '使用边界', value: view.offline
      ? '仅供线下使用：不进入 ERP 推送/排队/同步；线下替换不在 PLM 留痕'
      : '正常清单（仍不含 ERP 推送能力）' },
    { key: '父项成熟度', value: maturityText(view.parent.maturity) },
    { key: 'ERP 用途', value: view.parent.purposeLabel },
    { key: '父项 ERP 编码', value: view.parent.erpCode ?? '—' },
    { key: '导出人', value: view.operator },
    { key: '导出时间', value: downloadAt },
    { key: '模板状态', value: `${view.template.label}（不可直接导入）` },
    { key: '模板说明', value: view.template.note },
    { key: '历史版本使用原因', value: view.history.rows.length > 1
      ? `逐项确认（${view.history.rows.filter((item) => (item.reason ?? '').length >= 2).length}/${view.history.rows.length} 项已填，见下表）`
      : (view.history.reason ?? '—') },
    { key: '历史子版本数', value: view.history.rows.length },
    { key: '输出行数', value: view.rows.length },
    { key: '出现位置数', value: view.summary.occurrenceCount },
    { key: '保留/展开', value: `${view.summary.keptCount} 保留 / ${view.summary.expandedCount} 展开` },
    { key: '合并减少行数', value: view.summary.mergedOccurrences },
    { key: '内容校验码', value: checksum },
    { key: '规则', value: 'H04 按出现位置保留/展开、路径相乘、父子不重复；H05 自制默认展开、其余默认保留；'
      + 'F03 历史子版本导出前确认；G04 受影响父项同步未完成不放行。' },
  ]);
  if (view.history.rows.length) {
    sheet.addRow([]);
    const header = sheet.addRow([
      '历史子版本', '引用版本', '当前已发布', '引用码', '当前码', '情形',
      '引用规格', '当前规格', '规格差异', '逐项确认原因',
    ]);
    header.font = { bold: true };
    for (const item of view.history.rows) {
      const kind = item.codeStillCurrent ? '码仍 current' : (item.sameCodeRebind ? '同码换绑' : '码已更换');
      sheet.addRow([
        item.plmNo, item.revisionLabel ?? '—', item.currentRevisionLabel ?? '—',
        item.code ?? '—', item.currentCode ?? '—', kind,
        item.referencedSpec, item.currentSpec ?? '—', item.specDiff ? '有差异' : '相同',
        item.reason ?? '待确认',
      ]);
    }
  }
  sheet.getRow(1).font = { bold: true };
}

function fillSources(sheet: ExcelJS.Worksheet, view: ErpListView) {
  sheet.columns = [
    { header: '输出行', key: 'row', width: 9 },
    { header: '物料', key: 'material', width: 30 },
    { header: '来源路径', key: 'path', width: 80 },
    { header: '位号', key: 'position', width: 16 },
    { header: '路径数量', key: 'qty', width: 12 },
  ];
  for (const row of view.rows) {
    for (const source of row.sources) {
      sheet.addRow({
        row: row.no,
        material: `${row.plmNo} ${row.name} / ${row.revisionLabel ?? '—'}`,
        path: source.path,
        position: source.position ?? '—',
        qty: source.qty,
      });
    }
  }
  sheet.getRow(1).font = { bold: true };
}

export type ErpListStorage = { dir: string; buildVersion: string };

 

// ─────────────────────────────────────────────────────────────────────────────
 
//
// ERP 模板：既有列、选定子版、成熟度、展开/剔除与禁止推送条件保持不变。
// 层级表：按实际 BOM 逐父子路径展开，供线下讲解；不要求 ERP 码，也不进入任何推送/排队。
// 两种格式共用同一条授权口径：父项可读 + 实际引用到的每个物料可读；任一不可读整份拒绝，
// 拒绝文案不含名称/编码/数量（material-visibility.rejectUnreadable）。
// ─────────────────────────────────────────────────────────────────────────────

export type HierarchyRow = {
  level: number;
  kind: 'parent' | 'child';
  path: string;
  materialId: number;
  plmNo: string | null;
  displayNo: string;
  name: string;
  spec: string;
  revisionId: number;
  revisionLabel: string | null;
  /** 该行明确修订自己的成熟度（T1/T2/T3）；空值保留为空，不从 ERP 码/父项/最新版推断。 */
  maturity: string | null;
  /** 该确切版本当前有效的 ERP 码；无当前绑定为 null，不借用其他版本。 */
  erpCode: string | null;
  qty: number | null;
  accumulatedQty: number | null;
  unit: string;
  positionText: string;
  childCount: number;
  repeated: boolean;
  note: string | null;
};

export type HierarchyView = {
  format: 'hierarchy';
  parent: {
    materialId: number; plmNo: string | null; displayNo: string; name: string; spec: string;
    revisionId: number; revisionLabel: string | null; maturity: string | null;
    category: number; unit: string;
  };
  rows: HierarchyRow[];
  warnings: string[];
  summary: {
    total: number;
    maxLevel: number;
    repeatedComponents: number;
    erpBound: number;
    erpUnbound: number;
    erpLegacy: number;
  };
  generatedAt: string;
  operator: string;
};

type HierarchyLine = {
  id: number; position: string | null; qty: number; unit: string; child_revision_id: number;
  revision_label: string | null; revision_status: string; maturity: string | null;
  name_key: string; spec: string; rev_unit: string; financial_category: number;
  material_id: number; plm_no: string | null; mat_code: string | null; identity_model: string;
  mat_name: string; deleted_at: string | null;
};

/**
 * 实际 BOM 引用到的全部物料（父项 + 逐层子件），用于导出/重下的读取权核对。
 * 已发布版本的 BOM 是冻结的，因此对同一父版本重算得到的集合与导出当时一致。
 */
export function collectReferencedMaterialIds(db: Db, materialId: number, revisionId: number): number[] {
  const ids = new Set<number>([materialId]);
  const linesOf = (rid: number): HierarchyLine[] => db.prepare(`
    SELECT b.id, b.position, b.qty, b.unit, b.child_revision_id,
           r.revision_label, r.status AS revision_status, r.maturity, r.name_key, r.spec,
           r.unit AS rev_unit, r.financial_category,
           m.id AS material_id, m.plm_no, m.mat_code, m.identity_model, m.mat_name, m.deleted_at
      FROM md_revision_bom_line b
      JOIN md_material_revision r ON r.id = b.child_revision_id
      JOIN md_material m ON m.id = r.material_id
     WHERE b.parent_revision_id = ?
     ORDER BY b.position IS NULL, b.position, b.id
  `).all(rid) as HierarchyLine[];
  const seen = new Set<number>([revisionId]);
  const walk = (rid: number, level: number): void => {
    if (level > MAX_DEPTH) return;
    for (const line of linesOf(rid)) {
      ids.add(Number(line.material_id));
      const child = Number(line.child_revision_id);
      if (seen.has(child)) continue;
      seen.add(child);
      walk(child, level + 1);
    }
  };
  walk(revisionId, 1);
  return [...ids];
}

/** 层级表：父项 + 逐父子路径的全部出现（重复分支/组件各占一行） */
export function buildHierarchyList(
  db: Db, actor: ErpListActor, materialId: number, revisionId: number,
): HierarchyView {
  assertEntityReadable(db, { userId: actor.userId }, 'material', materialId);

  const parent = db.prepare(`
    SELECT r.id, r.material_id, r.revision_label, r.status, r.maturity, r.name_key, r.spec,
           r.unit, r.financial_category, m.plm_no, m.mat_code, m.identity_model, m.deleted_at
      FROM md_material_revision r JOIN md_material m ON m.id = r.material_id
     WHERE r.id = ? AND r.material_id = ?
  `).get(revisionId, materialId) as (HierarchyLine & { status: string }) | undefined;
  if (!parent) throw AppError.notFound('版本不存在或不属于该物料');
  if (parent.deleted_at) throw AppError.conflict('物料已删除，不能导出');
  if (parent.status !== 'published') throw AppError.conflict('父版本尚未发布：BOM 冻结后才能导出层级表');

  const parentDisplayNo = materialDisplayNo({
    identityModel: parent.identity_model, plmNo: parent.plm_no, matCode: parent.mat_code,
  });
  const linesOf = (rid: number): HierarchyLine[] => db.prepare(`
    SELECT b.id, b.position, b.qty, b.unit, b.child_revision_id,
           r.revision_label, r.status AS revision_status, r.maturity, r.name_key, r.spec,
           r.unit AS rev_unit, r.financial_category,
           m.id AS material_id, m.plm_no, m.mat_code, m.identity_model, m.mat_name, m.deleted_at
      FROM md_revision_bom_line b
      JOIN md_material_revision r ON r.id = b.child_revision_id
      JOIN md_material m ON m.id = r.material_id
     WHERE b.parent_revision_id = ?
     ORDER BY b.position IS NULL, b.position, b.id
  `).all(rid) as HierarchyLine[];

  const rows: HierarchyRow[] = [];
  const warnings: string[] = [];
  const readIds = new Set<number>([materialId]);
  const occurrences = new Map<number, number>();
  const ancestors = new Set<number>([revisionId]);

  rows.push({
    level: 0, kind: 'parent', path: `${parentDisplayNo}/${parent.revision_label ?? `#${revisionId}`}`,
    materialId, plmNo: parent.plm_no, displayNo: parentDisplayNo, name: parent.name_key, spec: parent.spec,
    revisionId, revisionLabel: parent.revision_label, maturity: parent.maturity,
    erpCode: null, qty: null, accumulatedQty: null,
    unit: parent.unit, positionText: '', childCount: linesOf(revisionId).length,
    repeated: false, note: null,
  });

  const walk = (rid: number, parentPath: string, level: number, multiplier: number): void => {
    for (const line of linesOf(rid)) {
      readIds.add(Number(line.material_id));
      const childRev = Number(line.child_revision_id);
      occurrences.set(childRev, (occurrences.get(childRev) ?? 0) + 1);
      const displayNo = materialDisplayNo({
        identityModel: line.identity_model, plmNo: line.plm_no, matCode: line.mat_code,
      });
      const path = `${parentPath} > ${displayNo}/${line.revision_label ?? `#${childRev}`}`;
      const qty = Number(line.qty);
      const acc = roundQty(multiplier * qty);
      const childCount = linesOf(childRev).length;
      let note: string | null = null;
      if (line.deleted_at) note = '物料已删除';
      else if (line.revision_status !== 'published') note = '版本未发布，未继续展开';

      rows.push({
        level, kind: 'child', path,
        materialId: Number(line.material_id), plmNo: line.plm_no, displayNo,
        name: line.name_key, spec: line.spec,
        revisionId: childRev, revisionLabel: line.revision_label, maturity: line.maturity,
        erpCode: null,
        qty, accumulatedQty: acc, unit: line.unit || line.rev_unit,
        positionText: line.position ?? '', childCount, repeated: false, note,
      });

      if (childCount === 0) continue;
      if (line.revision_status !== 'published') continue;
      if (ancestors.has(childRev)) {
        warnings.push(`${path} 形成循环，已停止展开（该行仍按实际 BOM 列出）`);
        continue;
      }
      if (level >= MAX_DEPTH) {
        warnings.push(`${path} 超过 ${MAX_DEPTH} 层，已停止展开`);
        continue;
      }
      ancestors.add(childRev);
      walk(childRev, path, level + 1, acc);
      ancestors.delete(childRev);
    }
  };
  walk(revisionId, `${parentDisplayNo}/${parent.revision_label ?? `#${revisionId}`}`, 1, 1);

  const unreadable = unreadableAmong(db, { userId: actor.userId }, 'material', [...readIds]);
  if (unreadable.length) rejectUnreadable('export');

  /**
   * 权限复核通过后再解析码。若放在遍历中先读，虽不会返回给无权请求，
   * 但会把“拒绝版本”暴露面的来源混在一起；这里保持先判整树可读、再取身份。
   */
  for (const row of rows) {
    row.erpCode = readRevisionErpIdentity(db, row.materialId, row.revisionId).primary?.code ?? null;
  }

  for (const row of rows) {
    if (row.kind === 'child' && (occurrences.get(row.revisionId) ?? 0) > 1) row.repeated = true;
  }
  return {
    format: 'hierarchy',
    parent: {
      materialId, plmNo: parent.plm_no, displayNo: parentDisplayNo, name: parent.name_key, spec: parent.spec,
      revisionId, revisionLabel: parent.revision_label, maturity: parent.maturity,
      category: parent.financial_category, unit: parent.unit,
    },
    rows, warnings,
    summary: {
      total: rows.length,
      maxLevel: rows.reduce((max, row) => Math.max(max, row.level), 0),
      repeatedComponents: rows.filter((row) => row.repeated).length,
      erpBound: rows.filter((row) => row.erpCode !== null).length,
      erpUnbound: rows.filter((row) => row.erpCode === null).length,
      erpLegacy: rows.filter((row) => {
        const identity = readRevisionErpIdentity(db, row.materialId, row.revisionId);
        return identity.state === 'legacy';
      }).length,
    },
    generatedAt: new Date().toISOString(),
    operator: actor.username,
  };
}

function fillHierarchySheet(sheet: ExcelJS.Worksheet, view: HierarchyView) {
  sheet.addRow(['BOM 层级表（讲解用，不是 ERP 导入模板）']);
  sheet.mergeCells('A1:M1');
  const title = sheet.getRow(1);
  title.font = { bold: true, size: 14 };
  title.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDEBF7' } };
  // F7：第二行不再把四个值塞进 A2:D2 合并（合并只留左上，后三项会消失）。
  // 改为一条完整摘要写入 A2，借助右侧空单元格自然溢出，四项都可读。
  sheet.addRow([
    [
      `父项：${view.parent.displayNo} ${view.parent.name} / ${view.parent.revisionLabel ?? '—'}`,
      `成熟度：${maturityText(view.parent.maturity)}`,
      `层级：${view.summary.maxLevel} 层`,
      `行数：${view.summary.total}`,
    ].join(' ｜ '),
  ]);
  sheet.addRow([]);
  const header = sheet.addRow([
    '层级', '父子', 'PLM 号', '版本', '成熟度', 'ERP 编码', '名称', '规格', '用量', '累计用量', '单位', '位号', '路径',
  ]);
  header.font = { bold: true };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE7E6E6' } };
  for (const row of view.rows) {
    const indent = Math.min(row.level, 10);
    const r = sheet.addRow([
      String(row.level), row.kind === 'parent' ? '父' : '子', row.displayNo, row.revisionLabel ?? '—',
      maturityText(row.maturity), row.erpCode ?? '未绑定', row.name, row.spec,
      row.qty === null ? '' : row.qty, row.accumulatedQty === null ? '' : row.accumulatedQty,
      row.unit, row.positionText, row.path,
    ]);
    r.getCell(3).alignment = { indent: indent * 2 };
    r.getCell(6).numFmt = '@';
    r.getCell(7).alignment = { indent: indent * 2 };
    if (row.kind === 'parent') { r.font = { bold: true }; }
    if (row.repeated) { r.getCell(13).font = { color: { argb: 'FF7F6000' } }; }
    if (row.note) { r.getCell(13).value = `${row.path}（${row.note}）`; r.getCell(13).font = { color: { argb: 'FFC00000' } }; }
  }
  sheet.addRow([]);
  sheet.addRow(['说明：按实际 BOM 逐父子路径展开；同一组件在不同父项下重复出现时各占一行，路径可追溯。']);
  sheet.mergeCells(`A${sheet.rowCount}:M${sheet.rowCount}`);
  sheet.getRow(sheet.rowCount).font = { color: { argb: 'FF555555' } };
  sheet.columns.forEach((column, index) => {
    column.width = [7, 7, 16, 10, 16, 20, 28, 26, 8, 10, 8, 12, 60][index] ?? 14;
  });
  sheet.views = [{ state: 'frozen', ySplit: 4 }];
}

function fillHierarchyMeta(sheet: ExcelJS.Worksheet, view: HierarchyView, checksum: string, downloadAt: string) {
  sheet.columns = [{ header: '项目', key: 'key', width: 22 }, { header: '内容', key: 'value', width: 90 }];
  sheet.addRows([
    { key: '文件用途', value: '线下讲解 BOM 层级关系；不是 ERP 导入模板，不能用于导入/推送' },
    { key: '父项', value: `${view.parent.displayNo} ${view.parent.name}` },
    { key: '父项版本', value: view.parent.revisionLabel ?? `#${view.parent.revisionId}` },
    { key: '父项成熟度', value: view.parent.maturity ?? '—' },
    { key: '导出人', value: view.operator },
    { key: '导出时间', value: downloadAt },
    { key: '层级/行数', value: `${view.summary.maxLevel} 层 / ${view.summary.total} 行` },
    { key: 'ERP 编码绑定', value: `有效/存量 ${view.summary.erpBound} 行；未绑定 ${view.summary.erpUnbound} 行；其中存量身份 ${view.summary.erpLegacy} 行` },
    { key: '重复出现的组件行', value: view.summary.repeatedComponents },
    { key: '内容校验码', value: checksum },
    { key: '授权口径', value: '父项与实际引用到的每个物料都可读才导出；任一不可读整份拒绝，不披露具体对象' },
    { key: '保留范围', value: '只含已发布父版本的冻结 BOM；历史子版本按实际引用列出' },
    { key: '成熟度口径', value: '逐行取该行明确修订自己的 maturity（T1/T2/T3）；缺失写“成熟度缺失”，不从 ERP 码、父项或同料最新修订推断' },
  ]);
  if (view.warnings.length) {
    sheet.addRow([]);
    sheet.addRow(['提示', view.warnings.join('；')]);
  }
  sheet.getRow(1).font = { bold: true };
}


async function exportHierarchyList(
  db: Db, actor: ErpListActor, materialId: number, revisionId: number, storage: ErpListStorage,
): Promise<{ buffer: Buffer; fileName: string; view: HierarchyView; exportId: number; fileSha256: string }> {
  const view = buildHierarchyList(db, actor, materialId, revisionId);
  const downloadAt = new Date().toLocaleString('zh-CN', { hour12: false });
  const checksum = createHash('sha256').update(JSON.stringify({
    format: 'hierarchy',
    parent: view.parent,
    rows: view.rows.map((row) => ({
      level: row.level, materialId: row.materialId, revisionId: row.revisionId, maturity: row.maturity,
      erpCode: row.erpCode, qty: row.qty, unit: row.unit, position: row.positionText, path: row.path,
    })),
  })).digest('hex');

  const workbook = new ExcelJS.Workbook();
  workbook.creator = '个人 PLM 工作台';
  workbook.created = new Date();
  fillHierarchySheet(workbook.addWorksheet('BOM 层级表'), view);
  fillHierarchyMeta(workbook.addWorksheet('说明与校验'), view, checksum, downloadAt);
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

  const stamp = new Date().toISOString().slice(0, 10);
  const fileName = `BOM层级表-${view.parent.displayNo}-${view.parent.revisionLabel ?? `#${revisionId}`}-${stamp}.xlsx`;
  const storedName = `${randomUUID()}.xlsx`;
  fs.mkdirSync(storage.dir, { recursive: true });
  const fullPath = path.join(storage.dir, storedName);
  fs.writeFileSync(fullPath, buffer);
  const fileSha256 = createHash('sha256').update(buffer).digest('hex');
  const exportedAt = new Date().toISOString();

  let exportId = 0;
  try {
    exportId = Number(db.prepare(`
      INSERT INTO md_erp_list_export
        (plan_id, material_id, revision_id, purpose, decisions_json, history_reasons_json,
         checksum, snapshot_digest, plan_digest, file_name, stored_name, row_count, file_size, file_sha256,
         template, build_version, operator, exported_at, status, note)
      VALUES (NULL, ?, ?, ?, '{}', '{}', ?, ?, NULL, ?, ?, ?, ?, ?, 'hierarchy-v1', ?, ?, ?, 'active', NULL)
    `).run(
      materialId, revisionId, purposeOf({ financial_category: view.parent.category, maturity: view.parent.maturity } as never),
      checksum, checksum, fileName, storedName, view.rows.length, buffer.length, fileSha256,
      storage.buildVersion, actor.username, exportedAt,
    ).lastInsertRowid);
  } catch (error) {
    try { fs.rmSync(fullPath, { force: true }); } catch { /* ignore */ }
    throw error;
  }

  audit(db, {
    entity_type: 'md_material_revision', entity_id: revisionId, action: 'bom_hierarchy_export',
    before_value: null,
    after_value: {
      exportId, format: 'hierarchy',
      parentMaterialId: materialId, parentPlmNo: view.parent.plmNo,
      parentRevisionLabel: view.parent.revisionLabel,
      rows: view.rows.length, maxLevel: view.summary.maxLevel,
      repeatedComponents: view.summary.repeatedComponents,
      readScopeMaterials: collectReferencedMaterialIds(db, materialId, revisionId).length,
    },
    operator: actor.username, entry_point: 'material-folder:bom-hierarchy',
    reason: 'BOM 层级表导出（讲解用，非 ERP 模板）',
  });
  return { buffer, fileName, view, exportId, fileSha256 };
}

export async function exportErpList(
  db: Db, actor: ErpListActor, materialId: number, revisionId: number,
  input: ErpListInput, storage: ErpListStorage,
): Promise<{ buffer: Buffer; fileName: string; view: ErpListView | HierarchyView; exportId: number; fileSha256: string }> {
  if ((input.format ?? 'erp') === 'hierarchy') {
    return exportHierarchyList(db, actor, materialId, revisionId, storage);
  }
  const view = buildErpList(db, actor, materialId, revisionId, input);
  if (view.blockers.length) {
    throw AppError.conflict(`当前清单有阻碍，不能导出：${blockerText(view.blockers)}`,
      view.blockers.map((item) => ({ field: item.code, message: item.message })));
  }
  if (view.plan?.check.changed) {
    throw AppError.conflict(
      `已保存方案 #${view.plan.id} 与当前结果有 ${view.plan.check.total} 处变化，需重新核定后才能导出`,
      [{ field: 'PLAN_NEEDS_REVIEW', message: view.plan.check.diffs.map((item) => `${item.kind}:${item.key}`).join('；').slice(0, 500) }],
      'PLAN_NEEDS_REVIEW',
    );
  }

  const downloadAt = new Date().toLocaleString('zh-CN', { hour12: false });
  const snapshot = snapshotOf(view);
  const snapshotDigest = digestOf(snapshot);
  const planDigest = view.plan
    ? ((db.prepare('SELECT snapshot_digest FROM md_erp_list_plan WHERE id = ?')
      .get(view.plan.id) as { snapshot_digest: string } | undefined)?.snapshot_digest ?? null)
    : null;

  const checksum = createHash('sha256').update(JSON.stringify({
    parent: view.parent,
    rows: view.rows.map((row) => ({
      erpCode: row.erpCode, materialId: row.materialId, revisionId: row.revisionId,
      qty: row.qty, unit: row.unit, positions: row.positions, sources: row.sources,
    })),
    decisions: view.decisions,
    historyReasons: view.history.reasons,
    snapshotDigest,
  })).digest('hex');

  const workbook = new ExcelJS.Workbook();
  workbook.creator = '个人 PLM 工作台';
  workbook.created = new Date();
  fillSheet(workbook.addWorksheet('单层清单（演练）'), view);
  fillMeta(workbook.addWorksheet('方案与校验'), view, checksum, downloadAt);
  fillSources(workbook.addWorksheet('来源明细'), view);

  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

  const stamp = new Date().toISOString().slice(0, 10);
  const fileName = `ERP单层清单-${view.parent.plmNo}-${view.parent.revisionLabel ?? `#${revisionId}`}-${stamp}-演练`
    + `${view.offline ? '-线下' : ''}.xlsx`;
  const storedName = `${randomUUID()}.xlsx`;
  fs.mkdirSync(storage.dir, { recursive: true });
  const fullPath = path.join(storage.dir, storedName);
  fs.writeFileSync(fullPath, buffer);
  const fileSha256 = createHash('sha256').update(buffer).digest('hex');
  const exportedAt = new Date().toISOString();

  let exportId = 0;
  try {
    exportId = Number(db.prepare(`
      INSERT INTO md_erp_list_export
        (plan_id, material_id, revision_id, purpose, decisions_json, history_reasons_json,
         checksum, snapshot_digest, plan_digest, file_name, stored_name, row_count, file_size, file_sha256,
         template, build_version, operator, exported_at, status, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL)
    `).run(
      view.plan?.id ?? null, materialId, revisionId, view.parent.purpose,
      JSON.stringify(view.decisions), JSON.stringify(view.history.reasons),
      checksum, snapshotDigest, planDigest, fileName, storedName, view.rows.length, buffer.length, fileSha256,
      view.template.kind, storage.buildVersion, actor.username, exportedAt,
    ).lastInsertRowid);
    if (view.offline) {
      db.prepare('UPDATE md_erp_list_export SET note = ? WHERE id = ?')
        .run(view.offline.note.slice(0, 500), exportId);
    }
  } catch (error) {
    // 记录没写成：删掉刚落的文件，避免孤儿文件；调用方重试即可
    try { fs.rmSync(fullPath, { force: true }); } catch { /* ignore */ }
    throw error;
  }

  audit(db, {
    entity_type: 'md_material_revision',
    entity_id: revisionId,
    action: 'erp_list_export',
    before_value: null,
    after_value: {
      exportId,
      parentMaterialId: materialId, parentPlmNo: view.parent.plmNo, parentRevisionLabel: view.parent.revisionLabel,
      purpose: view.parent.purposeLabel, parentErpCode: view.parent.erpCode,
      planId: view.plan?.id ?? null,
      offlineOnly: Boolean(view.offline),
      offlineReason: view.offline?.reason ?? null,
      offlineParentRevisionLabel: view.offline?.parentRevisionLabel ?? null,
      offlineCurrentRevisionLabel: view.offline?.currentRevisionLabel ?? null,
      offlineCode: view.offline?.code ?? null,
      rows: view.rows.length, occurrences: view.summary.occurrenceCount,
      decisions: view.decisions,
      // 兼容旧字段；多历史项时为 null，逐项明细见 historyReasons
      historyReason: view.history.reason,
       
      historyReasons: view.history.rows.map((item) => ({
        materialId: item.materialId, plmNo: item.plmNo,
        referencedRevisionId: item.revisionId, referencedRevisionLabel: item.revisionLabel,
        currentRevisionId: item.currentRevisionId, currentRevisionLabel: item.currentRevisionLabel,
        code: item.code, currentCode: item.currentCode,
         
        referencedSpec: item.referencedSpec, currentSpec: item.currentSpec, specDiff: item.specDiff,
        codeStillCurrent: item.codeStillCurrent, sameCodeRebind: item.sameCodeRebind,
        reason: item.reason,
      })),
      historyAllConfirmed: view.history.allConfirmed,
      exportedAt,
       
      checksum, snapshotDigest, planDigest, fileSha256, fileName, fileSize: buffer.length,
      buildVersion: storage.buildVersion,
      template: view.template.kind, simulated: true,
    },
    operator: actor.username,
    entry_point: 'material-folder:erp-list',
    reason: '导出 ERP 单层清单（演练格式，不接真实 ERP）',
  });

  return { buffer, fileName, view, exportId, fileSha256 };
}
