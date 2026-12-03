import type { RefItem } from './types';

export type SelectedMaterialErpTarget = {
  materialId: number;
  revisionId: number;
};

/**
 * Home / 资料库右栏只对“单选、可读、带当前版本”的物料引用读取 ERP 身份。
 *
 * 这里不根据名称、格子里看到的编号或同料其他版本猜目标；交接导航行即使列在
 * Home 里也没有 `object.read`，不得发起编码读取。多选与清除态由调用方以同一
 * 选择集判定，卡片因此只会跟随唯一当前行。
 */
export function materialErpTargetForSelection(
  ref: RefItem | null | undefined,
  selectedRowCount: number,
): SelectedMaterialErpTarget | null {
  if (selectedRowCount !== 1 || !ref || ref.object_type !== 'material' || ref.navigation_only) return null;
  if (!ref.capabilities.includes('object.read')) return null;

  const revisionId = ref.material?.revision_id;
  if (!Number.isInteger(revisionId) || Number(revisionId) <= 0) return null;
  return { materialId: ref.object_id, revisionId: Number(revisionId) };
}
