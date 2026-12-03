import organization from '../../../shared/organization.json';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { findReq, listReqLines, type MaterialReqLine } from './req';
import { findMaterial, type Material } from './service';
import type { Subject } from '../workspace/material-visibility';
import { canReadEntity } from '../workspace/material-visibility';
import { attributeOfSupply } from './erp-attribute';
import { inventoryClassOf, isCombinedSupply } from './erp-inventory-class';
import { resolveMaterial, ErpRuleError } from '../../../shared/erp-classification';
import { assetFlagLabel } from '../../../shared/asset-flag';

 

const ORG_CODE = organization.code;
const ORG_NAME = organization.name;

 
export const ORG_HEADERS = [
  '公共信息创建组织.编码', '公共信息创建组织.名称', '物料编码.编码', '物料编码.名称',
  '物料类型', '物料属性', '配置属性', '业务属性.编码', '业务属性.名称',
  '存货类别.编码', '存货类别.名称',
  '可VMI', '可委托代销', '可委外', '可质检', '可BOM', '可自制', '可采购', '可销售', '可库存', '可计划',
  '', '',
] as const;

 
const SWITCH_ORDER = ['vmi', 'consign', 'outsource', 'inspect', 'bom', 'self_made', 'purchase', 'sale', 'inventory', 'plan'] as const;

export type OrgExportRow = {
  rowNumber: number;
  mat_code: string;
  name: string;
  cells: Record<number, string>;
};

 
export function buildOrgCells(input: {
  mat_code: string;
   
  name: string;
  unit: string | null;
  sup_type: string;
  is_fixed_asset: number | null;
  line_label: string;
   
  financial_category?: number | null;
   
  inventory_source?: 'finance' | 'attribute';
}): { cells: Record<number, string>; attribute: string } {
  if (input.is_fixed_asset === null || input.is_fixed_asset === undefined) {
    throw AppError.conflict(
      `${input.line_label}「${input.name}」的「是否为固定资产」还没确认，不能生成组织表。`
      + '请在物料台账里把这一项选成 是/否 后保存（草稿可直接改；已发布/已发号的物料只能走发布后治理流程，'
      + '系统不会为了导出方便而替它猜一个值）。',
    );
  }

  let resolved;
  try {
    if (isCombinedSupply(input.sup_type)) {
       
      const base = resolveMaterial({
        unit: input.unit,
        attribute: '自制',
        isFixedAsset: input.is_fixed_asset ? '是' : '否',
      });
      resolved = {
        ...base,
        switches: { ...base.switches, self_made: '是', outsource: '是', purchase: '是' },
      };
    } else {
      resolved = resolveMaterial({
        unit: input.unit,
        attribute: attributeOfSupply(input.sup_type),
        isFixedAsset: input.is_fixed_asset ? '是' : '否',
      });
    }
  } catch (error) {
    if (error instanceof ErpRuleError) {
      throw AppError.badRequest(`${input.line_label}「${input.name}」：${error.message}`);
    }
    throw error;
  }

   
  const inventoryClass = (input.inventory_source ?? 'finance') === 'attribute'
    ? { code: resolved.inventory_class_code, name: resolved.inventory_class_name }
    : inventoryClassOf(input.financial_category ?? null, input.sup_type);
  if ('problem' in inventoryClass) {
    throw AppError.conflict(`${input.line_label}「${input.name}」：${inventoryClass.problem}`);
  }

  const cells: Record<number, string> = {
    1: ORG_CODE,
    2: ORG_NAME,
    3: input.mat_code,
    4: input.name,
    5: resolved.erp_material_type,
    6: resolved.attribute,
    7: '',                                           
    8: resolved.business_attr_codes,
    9: resolved.business_attr_names,
    10: inventoryClass.code,
    11: inventoryClass.name,
  };
  SWITCH_ORDER.forEach((key, index) => {
    cells[12 + index] = resolved.switches[key] ?? '';
  });
  return { cells, attribute: resolved.attribute };
}

 
type OrgLineResolution =
  | { kind: 'material'; material: Material; code: string }
  | { kind: 'problem'; reason: string };

 
function resolveOrgLine(db: Db, line: MaterialReqLine, subject?: Subject): OrgLineResolution {
  const receipt = db.prepare('SELECT * FROM md_req_code_receipt WHERE line_id = $1').get(line.id) as
    | { issued_code: string; material_id: number | null }
    | undefined;

  const readable = (material: Material): boolean => {
    if (!subject) return true;
     
    return canReadEntity(db, subject, 'material', material.id);
  };

  if (receipt) {
    if (receipt.material_id === null) {
      return { kind: 'problem', reason: `编码 ${receipt.issued_code} 已收号但尚未落料（或存在编码冲突），不能出组织表` };
    }
    let material: Material;
    try {
      material = findMaterial(db, Number(receipt.material_id));
    } catch {
      return { kind: 'problem', reason: `收号记录指向的物料不存在（${receipt.issued_code}）` };
    }
    if (material.mat_code !== receipt.issued_code) {
      return { kind: 'problem', reason: `收号 ${receipt.issued_code} 与物料编码 ${material.mat_code ?? '（空）'} 不一致` };
    }
    if (!readable(material)) return { kind: 'problem', reason: `无权查看编码 ${material.mat_code} 的物料` };
    return { kind: 'material', material, code: receipt.issued_code };
  }

  if (line.import_result !== 'success') {
    return { kind: 'problem', reason: '没有收号记录，且不是历史成功反传（import_result≠success）' };
  }
  if (!line.mat_code) return { kind: 'problem', reason: '还没有 ERP 物料编码' };

  const byLine = db.prepare(
    'SELECT id FROM md_material WHERE req_line_id = $1 AND deleted_at IS NULL',
  ).all(line.id) as Array<{ id: number }>;
  const byCode = db.prepare(
    'SELECT id FROM md_material WHERE mat_code = $1 AND deleted_at IS NULL',
  ).all(line.mat_code) as Array<{ id: number }>;

  let materialId: number | null = null;
  if (byLine.length === 1) materialId = Number(byLine[0].id);
  else if (byLine.length === 0 && byCode.length === 1) materialId = Number(byCode[0].id);
  else if (byLine.length > 1 || byCode.length > 1) {
    return { kind: 'problem', reason: `编码 ${line.mat_code} 关联到多个物料，无法唯一确定` };
  }
  if (materialId === null) {
    return { kind: 'problem', reason: `编码 ${line.mat_code} 在物料主档里找不到，无法确定属性与资产身份` };
  }

  let material: Material;
  try {
    material = findMaterial(db, materialId);
  } catch {
    return { kind: 'problem', reason: `编码 ${line.mat_code} 对应的物料已被删除` };
  }
  if (material.mat_code !== line.mat_code) {
    return { kind: 'problem', reason: `明细编码 ${line.mat_code} 与关联物料编码 ${material.mat_code ?? '（空）'} 不一致` };
  }
  if (!readable(material)) return { kind: 'problem', reason: `无权查看编码 ${material.mat_code} 的物料` };
  return { kind: 'material', material, code: line.mat_code };
}

export function exportReqOrgData(db: Db, reqId: number, subject?: Subject): OrgExportRow[] {
  const req = findReq(db, reqId);
  if (req.status !== 'approved' && req.status !== 'exported') {
    throw AppError.conflict('仅 approved 或 exported 状态可导出');
  }

  const lines = listReqLines(db, reqId);
  if (!lines.length) throw AppError.badRequest('该申请单没有明细');

  const problems: string[] = [];
  const staged: OrgExportRow[] = [];

  lines.forEach((line, index) => {
    const rowNumber = index + 1;
    const payload = JSON.parse(line.payload) as { mat_name?: string };
    const label = `第 ${rowNumber} 行`;
    const name = payload.mat_name ?? line.mat_code ?? '未命名物料';

    const resolved = resolveOrgLine(db, line, subject);
    if (resolved.kind === 'problem') {
      problems.push(`${label}（${name}）：${resolved.reason}`);
      return;
    }
    const material = resolved.material;
    try {
      const { cells } = buildOrgCells({
        mat_code: resolved.code,
        name: material.mat_name,
        unit: material.base_uom,
        sup_type: material.sup_type,
        is_fixed_asset: material.is_fixed_asset,
        line_label: label,
         
        inventory_source: 'attribute',
      });
      staged.push({ rowNumber, mat_code: resolved.code, name: material.mat_name, cells });
    } catch (error) {
      if (error instanceof AppError) {
        problems.push(error.detail);
      } else {
        problems.push(`${label}（${name}）：${String(error)}`);
      }
    }
  });

  if (problems.length) {
    const unconfirmed = problems.filter((text) => text.includes('还没确认')).length;
     
    throw AppError.conflict(
      `组织表已阻断，未生成任何文件。共 ${problems.length} 行不满足条件`
      + (unconfirmed ? `（其中 ${unconfirmed} 行资产未确认）` : '')
      + `：\n${problems.join('\n')}`,
    );
  }
  return staged;
}

 
export function describeReqOrgExport(db: Db, reqId: number): {
  total: number;
  confirmed: number;
   
  pending_code: number;
  unconfirmed: Array<{ row: number; name: string; mat_code: string | null }>;
  blocked: string[];
  asset_distribution: Record<string, number>;
} {
  const lines = listReqLines(db, reqId);
  const unconfirmed: Array<{ row: number; name: string; mat_code: string | null }> = [];
  const blocked: string[] = [];
  const distribution: Record<string, number> = { 是: 0, 否: 0, 未确认: 0 };
  let confirmed = 0;
  let pendingCode = 0;

  lines.forEach((line, index) => {
    const payload = JSON.parse(line.payload) as { mat_name?: string };
    const material = db
      .prepare('SELECT is_fixed_asset, mat_name FROM md_material WHERE req_line_id = $1 AND deleted_at IS NULL')
      .get(line.id) as { is_fixed_asset: number | null; mat_name: string } | undefined;
     
    if (material) {
      const label = assetFlagLabel(material.is_fixed_asset);
      distribution[label] = (distribution[label] ?? 0) + 1;
    }
    if (!line.mat_code) {
      pendingCode += 1;
      blocked.push(`第 ${index + 1} 行：缺 ERP 编码`);
      return;
    }
    if (!material) {
      blocked.push(`第 ${index + 1} 行：编码 ${line.mat_code} 在主档里找不到`);
      return;
    }
    if (material.is_fixed_asset === null || material.is_fixed_asset === undefined) {
      unconfirmed.push({ row: index + 1, name: material.mat_name || payload.mat_name || '', mat_code: line.mat_code });
      return;
    }
    confirmed += 1;
  });

  return {
    total: lines.length, confirmed, pending_code: pendingCode,
    unconfirmed, blocked, asset_distribution: distribution,
  };
}
