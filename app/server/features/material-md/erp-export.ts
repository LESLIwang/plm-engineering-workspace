import organization from '../../../shared/organization.json';
import type { Db } from '../../core/database';
import { UOM_OPTIONS } from '../../../shared/uom';
import { AppError } from '../../core/errors';
import { findReq, listReqLines, type MaterialReqLine } from './req';
import { getNode, isPlaceholderCategory } from './category';
import { getDictItems } from './dict';
import {
  categoryConfigHealth, loadCategoryDict, resolveCategory, type CategoryProblem, type ResolvedCategory,
} from './erp-category';
import { checkLeafClass, FINANCE_CLASS_NAMES } from './erp-class-guard';
import type { CreateMaterialInput } from './service';

 

const ORG_CODE = organization.code;
const ORG_NAME = organization.name;
const STD_CODE = 'JBFLBZ';
const STD_NAME = '物料基本分类标准';

 
export { FINANCE_CLASS_NAMES } from './erp-class-guard';

 
const CATEGORY_COLUMNS = [24, 25, 49, 50] as const;

 
export type UnitLookup = Map<string, string>;

 
export function loadUnitLookup(db: Db): UnitLookup {
  const lookup: UnitLookup = new Map();
  for (const item of UOM_OPTIONS) lookup.set(item.code, item.name);
  for (const item of getDictItems(db, 'UOM')) {
    if (!lookup.has(item.item_code)) lookup.set(item.item_code, item.item_name);
  }
  return lookup;
}

 
export type BaseSwitches = {
  versionControl: '是' | '否';
  affectInv: '是' | '否';
  affectPlan: '是' | '否';
};

export const DEFAULT_BASE_SWITCHES: BaseSwitches = {
  versionControl: '否',
  affectInv: '否',
  affectPlan: '否',
};

 
export function parseBaseSwitch(value: unknown, label: string): '是' | '否' {
  if (value === '是' || value === '否') return value;
  throw AppError.badRequest(`${label}只能是「是」或「否」`);
}

 
export function buildErpCells(
  line: CreateMaterialInput,
  units: UnitLookup,
  category: ResolvedCategory,
  switches: BaseSwitches = DEFAULT_BASE_SWITCHES,
): Record<number, string> {
   
   
  const cat = category.code;
  const catName = category.name;
  const unit = (line.base_uom ?? '').trim();
  const unitName = units.get(unit);
  if (!unit) {
    throw AppError.badRequest(`物料「${line.mat_name}」的基本单位为空白，拒绝生成 ERP 数据`);
  }
  if (!unitName) {
    throw AppError.badRequest(
      `物料「${line.mat_name}」的基本单位「${unit}」不在计量单位字典中，拒绝生成 ERP 数据。` +
      `请在「值域字典-计量单位」补登记，或把单位改成已支持的写法（${[...units.keys()].join('、')}）。`,
    );
  }
  const isSuite = line.mat_type === 'SUITE' ? '是' : '否';

  const cells: Record<number, string> = {
    1: ORG_CODE,
    2: ORG_NAME,
    3: '',                           
    4: line.mat_name,
    5: line.mat_spec,
    6: unit,
    7: unitName,
    8: '否',                         
    9: '',                           
    10: line.legacy_code ?? '',
    11: '',                          
    24: cat,                         
    25: catName,
    28: '正向换算',
    29: switches.versionControl,       
    30: switches.affectInv,             
    31: switches.affectPlan,            
    34: isSuite,                     
    47: STD_CODE,
    48: STD_NAME,
    49: cat,
    50: catName,
  };

   
  return Object.fromEntries(Object.entries(cells).filter(([, v]) => v !== ''));
}

 
 
export type BasePlanRow = {
  rowNumber: number;
  lineNo: number;
  name: string;
   
  finance_class: string;
  finance_class_name: string;
   
  plm_code: string;
  plm_name: string;
  erp_code: string;
  erp_name: string;
  basis: 'same-code' | 'explicit-map' | '';
   
  problem: CategoryProblem | 'unit_missing' | 'unit_unknown' | 'class_mismatch' | '';
  detail: string;
};

export type BaseExportPlan = {
  rows: BasePlanRow[];
   
  ready: Array<{ rowNumber: number; cells: Record<number, string> }>;
   
  problems: BasePlanRow[];
};

 
export function planBaseExport(db: Db, reqId: number): BaseExportPlan {
  const req = findReq(db, reqId);
  if (req.status !== 'approved' && req.status !== 'exported') {
    throw AppError.conflict('仅 approved 或 exported 状态可导出');
  }

  const units = loadUnitLookup(db);
  const lines = listReqLines(db, reqId);
  const rows: BasePlanRow[] = [];
  const ready: Array<{ rowNumber: number; cells: Record<number, string> }> = [];
  const problems: BasePlanRow[] = [];

  lines.forEach((line, index) => {
    const rowNumber = 5 + index;   
    const payload = JSON.parse(line.payload) as CreateMaterialInput;
    const name = payload.mat_name ?? '未命名物料';
    const financeClass = String(payload.code_prefix ?? '');
    const node = payload.mat_group_id ? getNode(db, Number(payload.mat_group_id)) : undefined;
    const category = resolveCategory(node
      ? { node_code: node.node_code, node_name: node.node_name, placeholder: isPlaceholderCategory(node) }
      : null);

    const unit = (payload.base_uom ?? '').trim();
    const unitProblem: BasePlanRow['problem'] = !unit ? 'unit_missing'
      : (!units.has(unit) ? 'unit_unknown' : '');
    const unitDetail = !unit ? '基本单位为空白'
      : (!units.has(unit) ? `基本单位「${unit}」不在计量单位字典中` : '');
    const financeNote = financeClass
      ? `【财务大类 ${financeClass}${FINANCE_CLASS_NAMES[financeClass] ? ' ' + FINANCE_CLASS_NAMES[financeClass] : ''}` +
        ' 只用于料号首位，不能当分类写】'
      : '';

     
    let classProblem: BasePlanRow['problem'] = '';
    let classDetail = '';
    if (category.ok && financeClass) {
      const leafCheck = checkLeafClass({
        leafCode: category.code,
        financialCategory: Number(financeClass),
        byCode: loadCategoryDict().byCode,
      });
      if (!leafCheck.ok) {
        classProblem = 'class_mismatch';
        classDetail = leafCheck.reason;
      }
    }

    const row: BasePlanRow = {
      rowNumber,
      lineNo: line.line_no,
      name,
      finance_class: financeClass,
      finance_class_name: FINANCE_CLASS_NAMES[financeClass] ?? '',
      plm_code: node?.node_code ?? '',
      plm_name: node?.node_name ?? '',
      erp_code: category.ok ? category.code : '',
      erp_name: category.ok ? category.name : '',
      basis: category.ok ? category.basis : '',
      problem: !category.ok ? category.problem : (classProblem || unitProblem),
      detail: !category.ok ? `${category.detail}${financeNote}` : (classDetail || unitDetail),
    };
    rows.push(row);

    if (!row.problem) {
      ready.push({ rowNumber, cells: buildErpCells(payload, units, category as ResolvedCategory) });
    } else {
      problems.push(row);
    }
  });

  return { rows, ready, problems };
}

 
export function exportReqToErpData(db: Db, reqId: number): Array<{ rowNumber: number; cells: Record<number, string> }> {
  const plan = planBaseExport(db, reqId);
  if (plan.problems.length > 0) {
    const missing = plan.problems.filter((row) => row.problem !== 'unit_missing' && row.problem !== 'unit_unknown');
    const header = missing.length === plan.problems.length
      ? `导出已阻断，未生成任何文件。共 ${plan.problems.length} 行的 ERP 末级分类无法确定或与财务类别不同类：`
      : `导出已阻断，未生成任何文件。共 ${plan.problems.length} 行不合规：`;
    throw AppError.badRequest(
      `${header}\n`
      + plan.problems.map((row) => `第 ${row.rowNumber} 行（${row.name}）：${row.detail}`).join('\n')
      + '\n修好后重新下载即可；本操作不会改动申请单状态。',
    );
  }
  return plan.ready;
}

 
export function describeBaseExport(db: Db, reqId: number): {
  total: number;
  ready: number;
  blocked: number;
  problems: Array<Pick<BasePlanRow, 'rowNumber' | 'name' | 'plm_code' | 'plm_name' | 'problem' | 'detail'>>;
  rows: BasePlanRow[];
  category_dict: { source_file: string; source_sha256: string; row_count: number; leaf_count: number };
  map_entry_count: number;
  map_problems: string[];
} {
  const plan = planBaseExport(db, reqId);
  const health = categoryConfigHealth();
  return {
    total: plan.rows.length,
    ready: plan.ready.length,
    blocked: plan.problems.length,
    problems: plan.problems.map((row) => ({
      rowNumber: row.rowNumber, name: row.name,
      plm_code: row.plm_code, plm_name: row.plm_name,
      problem: row.problem, detail: row.detail,
    })),
    rows: plan.rows,
    category_dict: {
      source_file: health.dict.source_file,
      source_sha256: health.dict.source_sha256,
      row_count: health.dict.row_count,
      leaf_count: health.dict.leaf_count,
    },
    map_entry_count: health.map_entry_count,
    map_problems: health.map_problems,
  };
}
