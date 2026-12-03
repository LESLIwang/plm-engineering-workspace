import { AppError } from '../../core/errors';
import { resolveMaterial, ErpRuleError } from '../../../shared/erp-classification';
import { assetFlagLabel, assetFlagText, parseAssetFlag } from '../../../shared/asset-flag';

/**
 * PLM 既有枚举 → ERP 规则里的物料属性，以及"资产 + 属性"的一致性校验。
 *
 * PLM 的 `sup_type`（供应属性）本来就区分自制/外购/委外/客供，和 ERP 的物料属性是同一件事的
 * 两种写法。这里只做映射与校验，不引入第二套枚举；`mat_prop` 是财务口径（自购/委外/虚拟…），
 * 不参与 ERP 属性判定。
 */
const SUPPLY_TO_ATTRIBUTE: Record<string, string> = {
  SELF: '自制',
  OUTSOURCED: '委外',
  PURCHASED: '外购',
  CUSTOMER: '客供件',
};

export function attributeOfSupply(supType: string): string {
  return SUPPLY_TO_ATTRIBUTE[supType] ?? supType;
}

/**
 * 新增时的资产标记：**键不存在才默认 0**，给值就必须认得。
 *
 * 与 `readAssetForUpdate` 的差别是"缺省"的含义：新增没有历史值可保留，所以缺省落 0；
 * 编辑的缺省是"别动"。这两个语义**不能合并成一个函数**——合成一个，早晚会把
 * "没传"当成"传了 0"，于是历史 NULL 行被无关编辑悄悄确认成"否"。
 */
export function readAssetForCreate(body: Record<string, unknown>): 0 | 1 {
  if (!Object.prototype.hasOwnProperty.call(body, 'is_fixed_asset')
      || body.is_fixed_asset === undefined) {
    // 新对象没有"历史未确认"这个借口：模板默认填否，接口缺省也落 0。
    return 0;
  }
  const parsed = parseAssetFlag(body.is_fixed_asset);
  if (!parsed.ok) throw AppError.badRequest(parsed.reason);
  return parsed.value;
}

/**
 * 编辑时的资产标记：
 * - 键不存在 → `{changed:false}`，一个字节都不动（历史 NULL 仍是 NULL）；
 * - 键存在 → 必须能解析；显式 `null` 直接 400（不能用 null 表达"改成未确认"）。
 */
export function readAssetForUpdate(body: Record<string, unknown>):
  { changed: false } | { changed: true; value: 0 | 1 } {
  if (!Object.prototype.hasOwnProperty.call(body, 'is_fixed_asset')
      || body.is_fixed_asset === undefined) {
    return { changed: false };
  }
  const parsed = parseAssetFlag(body.is_fixed_asset);
  if (!parsed.ok) throw AppError.badRequest(parsed.reason);
  return { changed: true, value: parsed.value };
}

/**
 * 校验一条"新输入"的物料：单位规范 + 资产/属性一致。
 * 返回规范化后的单位编码与 ERP 派生结果，供写库与预览共用。
 *
 * `is_fixed_asset` 只接受 0/1（已由 readAssetForCreate/Update 解析过）。
 * 传入 `undefined` 表示"这一行资产身份未知"（历史 NULL 且本次不改），此时**不做**
 * 资产相关判定——硬按"否"算会把设备算成原材料，是这套系统里最难发现的一类错。
 */
export function resolveNewMaterial(input: {
  base_uom?: string | null;
  sup_type: string;
  is_fixed_asset?: 0 | 1;
  material_name?: string;
}): ReturnType<typeof resolveMaterial> {
  const assetText = input.is_fixed_asset === undefined ? null : assetFlagText(input.is_fixed_asset);
  try {
    return resolveMaterial({
      unit: input.base_uom ?? 'pcs',
      attribute: attributeOfSupply(input.sup_type),
      isFixedAsset: assetText,
    });
  } catch (error) {
    if (error instanceof ErpRuleError) {
      const where = input.material_name ? `物料「${input.material_name}」：` : '';
      throw AppError.badRequest(`${where}${error.message}`);
    }
    throw error;
  }
}

/** 存量数据（未确认资产身份）在导出/预览时的判定：`null` 不等于"否" */
export function assetStateOf(row: { is_fixed_asset?: number | null }): '是' | '否' | '未确认' {
  return assetFlagLabel(row.is_fixed_asset);
}
