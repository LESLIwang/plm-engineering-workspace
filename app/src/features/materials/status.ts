/**
 * 物料状态的显示名与色调（**唯一一份**）。
 *
 * 为什么单独抽出来：状态文字在台账列表、台账详情、工作区右侧属性栏三处出现。
 * 三处各写一份映射，改一个状态就会漏掉另外两处 —— 漏掉的那处不会报错，
 * 只会把 `pending_code` 原样显示给现场看，让人以为是系统故障。
 */

export const MATERIAL_STATUS_LABEL: Record<string, string> = {
  draft: '草稿',
  pending_code: '待发号',
  active: '已发号',
  disabled: '已停用',
  scrapped: '已报废',
};

/** 状态筛选下拉用的顺序（与流程推进顺序一致，不是字典序） */
export const MATERIAL_STATUS_ORDER = ['draft', 'pending_code', 'active', 'disabled', 'scrapped'] as const;

export function materialStatusLabel(status: string | null | undefined): string {
  if (!status) return '—';
  // 查不到就原样显示代码：宁可露出陌生代码，也不要凭空编一个中文名
  return MATERIAL_STATUS_LABEL[status] ?? status;
}

export type StatusTone = 'gray' | 'blue' | 'green' | 'orange' | 'red';

export function materialStatusTone(status: string | null | undefined): StatusTone {
  switch (status) {
    case 'draft': return 'gray';
    case 'pending_code': return 'orange';
    case 'active': return 'green';
    case 'disabled': return 'gray';
    case 'scrapped': return 'red';
    default: return 'gray';
  }
}

/**
 * 固定资产的三态显示：`null` 是"未确认"，**不是"否"**。
 *
 * 历史物料当年没有这个字段，它的资产身份"没人说过"。显示成"否"等于系统替人确认了一次；
 * 导出组织表时这一行会被拦下，而界面上却写着"否"，两边对不上会把人引到错误的修法上。
 */
export function assetFlagText(value: number | null | undefined): string {
  if (value === 1) return '是';
  if (value === 0) return '否';
  return '未确认';
}
