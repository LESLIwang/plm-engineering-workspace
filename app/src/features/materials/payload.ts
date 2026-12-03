import type { MaterialFormValues } from './MaterialFormFields';

 

/** 资产标记的三种表单状态：`''` 只在编辑历史数据（库里是 NULL）时出现 */
export type AssetFormValue = '0' | '1' | '';

export type MaterialCorePayload = {
  code_prefix: string;
  mat_name: string;
  mat_spec: string;
  mat_type: string;
  mat_group_id: number;
  sup_type: string;
  mat_prop: string;
  base_uom: string;
  ctrl_level: string;
  drawing_no: string | null;
  drawing_ver: string | null;
  brand: string | null;
  is_key_part: number;
  lc_stage: string;
  legacy_code: string | null;
  /** **只有用户明确选了是/否才出现**；未确认（历史 NULL）时整个键不出现 */
  is_fixed_asset?: 0 | 1;
};

/**
 * 表单 → 公共载荷。
 *
 * 关键点：`is_fixed_asset === ''`（未确认）时**不写这个键**，而不是写 `null` 或 `0`。
 * - 写 0：把一个"还没人确认"的历史数据悄悄变成"用户说过不是资产"，事后无法分辨；
 * - 写 null：服务端会拒绝（null 不是合法表达），整单保存失败，用户不知道为什么。
 * 不写键，服务端的 PATCH 逻辑就是"这一项不动"，语义正好对上。
 */
export function buildMaterialCorePayload(form: MaterialFormValues): MaterialCorePayload {
  const payload: MaterialCorePayload = {
    code_prefix: form.code_prefix,
    mat_name: form.mat_name.trim(),
    mat_spec: form.mat_spec.trim(),
    mat_type: form.mat_type,
    mat_group_id: Number(form.mat_group_id),
    sup_type: form.sup_type,
    mat_prop: form.mat_prop,
    base_uom: form.base_uom,
    ctrl_level: form.ctrl_level,
    drawing_no: form.drawing_no || null,
    drawing_ver: form.drawing_ver || null,
    brand: form.brand || null,
    // 数据库列是整数：传布尔会被驱动拒掉
    is_key_part: form.is_key_part ? 1 : 0,
    lc_stage: form.lc_stage,
    legacy_code: form.legacy_code || null,
  };

  if (form.is_fixed_asset === '1') payload.is_fixed_asset = 1;
  else if (form.is_fixed_asset === '0') payload.is_fixed_asset = 0;
  return payload;
}

/**
 * 数据库里的三态 → 表单值。
 *
 * `null` 必须映射成 `''`（未确认），**不能映射成 `'0'`**：
 * 映射成 0 之后，用户只是进来改个图号，整表回传就会把历史 NULL 确认成"否"——
 * 等于替用户做了一次他从没做过的资产判定。
 */
export function assetToFormValue(value: number | null | undefined): AssetFormValue {
  if (value === 1) return '1';
  if (value === 0) return '0';
  return '';
}
