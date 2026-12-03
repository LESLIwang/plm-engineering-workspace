import { useApi } from '../../hooks';
import { uomLegacyName, uomName } from '../../../shared/uom';

 

type DictItem = { item_code: string; item_name: string };
type Dict = { dict_code: string; items: DictItem[] };

export type DictLabel = (dictCode: string, code: string | null | undefined, fallback?: string) => string;

export function useDictLabel(): DictLabel {
  const dicts = useApi<Dict[]>('/md/dicts');

  return (dictCode, code, fallback = '—') => {
    if (code === null || code === undefined || code === '') return fallback;
    const dict = (dicts.data ?? []).find((item) => item.dict_code === dictCode);
    const hit = dict?.items.find((item) => item.item_code === code);
    // 查不到就把代码原样显示：宁可露出陌生的代码，也不要凭空编一个中文名
    return hit ? hit.item_name : code;
  };
}

 
const UOM_PRIORITY = ['pcs', '米', 'kg', '套', '组', '台', '件', '只', '张', '片', '根', 'kg'];

export function useDictItems(dictCode: string): DictItem[] {
  const dicts = useApi<Dict[]>('/md/dicts');
  const items = (dicts.data ?? []).find((item) => item.dict_code === dictCode)?.items ?? [];
  if (dictCode !== 'UOM') return items;

  // 常用单位排前面，其余保持字典原顺序 —— 只是排序，不改集合
  const rank = (code: string) => {
    const index = UOM_PRIORITY.indexOf(code);
    return index === -1 ? UOM_PRIORITY.length : index;
  };
  return [...items].sort((a, b) => rank(a.item_code) - rank(b.item_code));
}

/**
 * 计量单位的显示名：**7 项新口径 → 退役写法 → 字典兜底 → 原样显示**。
 *
 * 三个来源缺一不可，所以不能"用一个函数简单替换"：
 * 1. `uomName`：7 项编码（pcs/tao/zu/m/kg/l/sqm）的正式中文名；
 * 2. `uomLegacyName`：**同一单位的旧写法**（`m2`/`㎡`/`m²` → 平方米）。面积编码在 ERP-R2
 *    期间由 m2 更正为 sqm，历史库里仍存着 m2；不认它，界面上就会把"平方米"显示成 `m2`。
 *    注意这一档只覆盖"写法不同、单位相同"，历史写法里的 `件/台/条` **不在此列** ——
 *    那些是归并口径，必须原样显示。
 * 3. `dictLabel('UOM', …)`：29 项旧字典，历史物料里的 `件/台/L` 只存在于这里。
 *
 * 纯函数单独导出，是为了能直接测；钩子只负责把字典注入进来。
 */
export function resolveUomLabel(
  code: string | null | undefined,
  dictLabel: DictLabel,
): string {
  if (!code) return '—';
  return uomName(code) ?? uomLegacyName(code) ?? dictLabel('UOM', code);
}

export function useUomLabel(): (code: string | null | undefined) => string {
  const dictLabel = useDictLabel();
  return (code) => resolveUomLabel(code, dictLabel);
}
