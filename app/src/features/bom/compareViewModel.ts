import type {
  BomCompareChangeType,
  BomCompareFilter,
  BomCompareItem,
  BomCompareResult,
  BomCompareSummary,
  BomCompareValue,
  BomCompareVersionHead,
} from './compareTypes';

 

const CHANGE_TYPE_LABEL: Record<BomCompareChangeType, string> = {
  added: '新增',
  removed: '删除',
  changed: '已变化',
  unchanged: '未变化',
};

const CHANGE_TYPE_TONE: Record<BomCompareChangeType, 'green' | 'red' | 'orange' | 'gray'> = {
  added: 'green',
  removed: 'red',
  changed: 'orange',
  unchanged: 'gray',
};

const FIELD_LABEL: Record<string, string> = {
  materialNumber: '料号',
  fmNo: '功能物料',
  materialName: '物料名称',
  materialSpec: '规格',
  reference: '位号',
  qty: '用量',
  unit: '单位',
  lossRate: '损耗率',
  substituteGroup: '替代组',
  domain: '专业域',
  drawingNo: '图纸号',
  lastEcn: '最后变更单',
  specialFlag: '试产特采',
  remark: '备注',
  level: '层级',
  snapshotPackageNo: '发布包',
};

/** 把快照字段值格式化为可读文本；空值与空白统一为破折号。 */
export function formatCompareValue(value: BomCompareValue | undefined): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '—';
  const text = String(value).trim();
  return text === '' ? '—' : text;
}

export function changeTypeLabel(type: BomCompareChangeType): string {
  return CHANGE_TYPE_LABEL[type];
}

/** 徽标色调，便于直接传给 Badge 组件。 */
export function changeTypeTone(type: BomCompareChangeType): 'green' | 'red' | 'orange' | 'gray' {
  return CHANGE_TYPE_TONE[type];
}

/** 字段中文名；未知字段回退为原始字段名，避免出现空白列。 */
export function compareFieldLabel(field: string): string {
  return FIELD_LABEL[field] ?? field;
}

/** 按变化类型与“仅看差异”过滤；保持服务端返回顺序，不修改入参。 */
export function filterCompareItems(items: readonly BomCompareItem[], filter: BomCompareFilter = {}): BomCompareItem[] {
  const allowed = filter.types && filter.types.length ? new Set<BomCompareChangeType>(filter.types) : null;
  return items.filter(item => {
    if (allowed && !allowed.has(item.changeType)) return false;
    if (filter.changesOnly && item.changeType === 'unchanged') return false;
    return true;
  });
}

/** 按变化类型计数，用于筛选标签上的数量。 */
export function countCompareItems(items: readonly BomCompareItem[]): Record<BomCompareChangeType, number> {
  const counts: Record<BomCompareChangeType, number> = { added: 0, removed: 0, changed: 0, unchanged: 0 };
  for (const item of items) counts[item.changeType] += 1;
  return counts;
}

/** 汇总口径：added/removed/changed/unchanged 按行计，ambiguous 按组计。 */
export function summarizeCompare(items: readonly BomCompareItem[], ambiguityGroups: number): BomCompareSummary {
  const counts = countCompareItems(items);
  return {
    added: counts.added,
    removed: counts.removed,
    changed: counts.changed,
    unchanged: counts.unchanged,
    ambiguous: Math.max(0, ambiguityGroups),
  };
}

/** 是否存在结构或属性差异；歧义组本身也算需要人工确认的差异。 */
export function hasCompareDifference(summary: BomCompareSummary): boolean {
  return summary.added + summary.removed + summary.changed + summary.ambiguous > 0;
}

/** 一句话摘要，只陈述新增、删除、变化与歧义，不推断移动或替换。 */
export function describeCompareSummary(summary: BomCompareSummary): string {
  const parts: string[] = [];
  if (summary.added) parts.push(`新增 ${summary.added} 项`);
  if (summary.removed) parts.push(`删除 ${summary.removed} 项`);
  if (summary.changed) parts.push(`变化 ${summary.changed} 项`);
  if (summary.ambiguous) parts.push(`歧义 ${summary.ambiguous} 组`);
  if (parts.length) return parts.join(' · ');
  return summary.unchanged > 0 ? `无结构差异（${summary.unchanged} 行未变化）` : '两个版本都没有可对照的行';
}

/** 版本头标题，例如“D1.0 · 已发布”。 */
export function compareVersionTitle(head: BomCompareVersionHead | null | undefined): string {
  if (!head) return '未选择版本';
  return `${head.version} · ${head.status}`;
}

/** 从完整结果派生展示摘要，避免视图重复计算。 */
export function summarizeResult(result: BomCompareResult): BomCompareSummary {
  return summarizeCompare(result.items, result.ambiguities.length);
}
