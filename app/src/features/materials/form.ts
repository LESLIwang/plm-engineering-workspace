import { type MaterialFormValues, emptyMaterialForm } from './MaterialFormFields';
import { assetToFormValue } from './payload';

/**
 * 物料实体 → 表单值（**唯一一份回填**）。
 *
 * 台账编辑、工作区右侧「编辑」共用这一份。以前台账里是内联写的一段，
 * 其中资产那一行曾经写成 `=== 1 ? '1' : '0'`，把历史 NULL 显示成"否"，
 * 用户改个图号整表回传就替他把资产确认了。回填口径只留一处，才不会有第二个版本。
 *
 * 只声明真正用到的字段——结构化类型，`Material`、`MdMaterial` 都能直接传进来。
 */
export type MaterialFormSource = {
  code_prefix: string;
  mat_name: string;
  mat_spec: string;
  mat_type: string;
  mat_group_id: number | null;
  sup_type: string;
  mat_prop: string;
  base_uom: string;
  is_fixed_asset: number | null;
  ctrl_level: string;
  drawing_no: string | null;
  drawing_ver: string | null;
  brand: string | null;
  is_key_part: number;
  lc_stage: string;
  legacy_code: string | null;
};

export function toMaterialForm(material: MaterialFormSource): MaterialFormValues {
  return {
    code_prefix: material.code_prefix,
    mat_name: material.mat_name,
    mat_spec: material.mat_spec,
    mat_type: material.mat_type,
    mat_group_id: String(material.mat_group_id ?? ''),
    sup_type: material.sup_type,
    mat_prop: material.mat_prop,
    base_uom: material.base_uom,
    // 三态回填：1→'1'、0→'0'、NULL→''（未确认）
    is_fixed_asset: assetToFormValue(material.is_fixed_asset),
    ctrl_level: material.ctrl_level,
    drawing_no: material.drawing_no ?? '',
    drawing_ver: material.drawing_ver ?? '',
    brand: material.brand ?? '',
    is_key_part: material.is_key_part === 1,
    lc_stage: material.lc_stage,
    legacy_code: material.legacy_code ?? '',
    reason: '',
  };
}

/**
 * 表单必填校验（**只做显示期预判**，服务端仍会按同一套规则再判一次）。
 *
 * 返回 `字段名 → 提示`，空对象表示通过。
 */
export function validateMaterialForm(form: MaterialFormValues): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!form.mat_name.trim()) errors.mat_name = '请输入物料名称';
  if (!form.mat_spec.trim()) errors.mat_spec = '请输入规格型号';
  if (!form.mat_group_id) errors.mat_group_id = '请选择分类节点';
  if (!form.code_prefix) errors.code_prefix = '请选择财务大类';
  return errors;
}

 
export const FORM_FIELD_LABELS: Record<keyof MaterialFormValues, string> = {
  code_prefix: '财务大类',
  mat_name: '物料名称',
  mat_spec: '规格型号',
  mat_type: '物料类型',
  mat_group_id: '分类节点',
  sup_type: '供应属性',
  mat_prop: '物料属性',
  base_uom: '基本单位',
  is_fixed_asset: '是否为固定资产',
  ctrl_level: '管控等级',
  drawing_no: '图号',
  drawing_ver: '图号版本',
  brand: '品牌/供应商',
  is_key_part: '是否关键件',
  lc_stage: '生命周期阶段',
  legacy_code: '旧物料编码',
  reason: '变更原因',
};

export type FormConflictRow = { field: keyof MaterialFormValues; label: string; base: string; mine: string; latest: string };

 
export function diffForm(mine: MaterialFormValues, latest: MaterialFormValues, baseline?: MaterialFormValues): FormConflictRow[] {
  const baseForm = baseline ?? mine;
  const rows: FormConflictRow[] = [];
  for (const key of Object.keys(FORM_FIELD_LABELS) as Array<keyof MaterialFormValues>) {
    if (key === 'reason') continue;
    const mineText = String(mine[key] ?? '');
    const latestText = String(latest[key] ?? '');
    const baseText = String(baseForm[key] ?? '');
    if (mineText === latestText && baseText === latestText) continue;
    rows.push({
      field: key,
      label: FORM_FIELD_LABELS[key],
      base: displayValue(key, baseText),
      mine: displayValue(key, mineText),
      latest: displayValue(key, latestText),
    });
  }
  return rows;
}

function displayValue(field: keyof MaterialFormValues, value: string): string {
  if (value === '') return field === 'is_fixed_asset' ? '未确认' : '（空）';
  if (field === 'is_fixed_asset') return value === '1' ? '是' : '否';
  if (field === 'is_key_part') return value === 'true' ? '是' : '否';
  return value;
}

export { emptyMaterialForm };
