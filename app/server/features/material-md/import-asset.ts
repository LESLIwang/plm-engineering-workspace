import { AppError } from '../../core/errors';
import { assetFlagText, parseAssetFlag } from '../../../shared/asset-flag';
import { resolveNewMaterial } from './erp-attribute';
import { resolveUomInput } from '../../../shared/uom';

/**
 * 批量导入的"单位 + 资产"逐行归一。
 *
 * 为什么单独一个文件：导入有**两套模板**（研发填写 11/12 列、主数据 9/10 列），
 * 两条解析链各自维护必填规则。历史上它们就是这么长出分歧的：
 * 一套查 29 项字典、另一套根本不校验单位，于是 `custom-unit` 能一路写进主档，
 * 直到 ERP 导出才炸。这里把"一行到底合不合法"收成一处，两条链都调它。
 *
 * 三条口径：
 * 1. **单位只认 7 项**（别名归并，未知/物理量按行号报错）—— 与台账、目录建料、变更单一致；
 * 2. **资产三态**：填了就必须认得；没填/没这一列记为"缺"，由调用方要求一次性确认；
 * 3. **资产+属性冲突当场报行号**（资产只能外购），不替人改成外购。
 */

export type AssetGap = {
  /** 这一行缺资产标记（模板没这一列，或这一格是空的） */
  missing: boolean;
  /** 解析后的 0/1；missing 时为 undefined */
  value?: 0 | 1;
  errors: string[];
};

/**
 * 解析一行的资产格。
 *
 * `columnPresent=false` 表示整张表没有这一列（旧模板）：全部按"缺"处理，
 * **不**逐行报错 —— 800 行报 800 条"缺资产"没有意义，由批量确认一次解决。
 */
export function buildAssetInput(raw: string, columnPresent: boolean): AssetGap {
  const text = String(raw ?? '').trim();
  if (!columnPresent) return { missing: true, errors: [] };
  if (!text) return { missing: true, errors: [] };
  const parsed = parseAssetFlag(text);
  if (!parsed.ok) return { missing: true, errors: [`「是否为固定资产」${parsed.reason}`] };
  return { missing: false, value: parsed.value, errors: [] };
}

/** 一行导入的完整判定：单位归一 + 资产/属性一致性。返回归一后的单元格值。 */
export function normalizeImportRow(input: {
  unit: string;
  sup_type: string;
  asset_raw: string;
  asset_column_present: boolean;
  name?: string;
  line_label: string;
}): {
  unit: string;
  is_fixed_asset?: 0 | 1;
  assetMissing: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  // 单位：与建档同一个解析器（别名归并），不认识就报，不兜底成 pcs
  const unitResolved = resolveUomInput(input.unit);
  if (!unitResolved.ok) {
    errors.push(`基本单位${unitResolved.reason}`);
  }

  const asset = buildAssetInput(input.asset_raw, input.asset_column_present);
  errors.push(...asset.errors);

  // 资产 + 属性一致性：只在资产"有确定值"时才判。
  // 缺资产（旧模板）不在这里报，交给一次性确认；否则整张旧模板会逐行报错，等于不让导。
  if (unitResolved.ok && asset.value !== undefined) {
    try {
      resolveNewMaterial({
        base_uom: unitResolved.code,
        sup_type: input.sup_type,
        is_fixed_asset: asset.value,
        material_name: input.name,
      });
    } catch (error) {
      errors.push(error instanceof AppError ? error.detail : String(error));
    }
  }

  return {
    unit: unitResolved.ok ? unitResolved.code : input.unit,
    is_fixed_asset: asset.value,
    assetMissing: asset.missing,
    errors,
  };
}

/** 缺资产的行号汇总：给"一次性确认"用，确认文案里必须写清是哪些行 */
export function summarizeAssetGap(rows: Array<{ rowNo: number; assetMissing: boolean }>): {
  count: number;
  lines: number[];
  needsConfirm: boolean;
} {
  const lines = rows.filter((row) => row.assetMissing).map((row) => row.rowNo);
  return { count: lines.length, lines, needsConfirm: lines.length > 0 };
}

/** 提交时缺资产的最终值：确认后按**非固定资产**写入（这里是唯一允许兜底的地方，且已确认） */
export function assetValueForConfirmedRows(value: 0 | 1 | undefined): 0 | 1 {
  return value === undefined ? 0 : value;
}

export { assetFlagText };
