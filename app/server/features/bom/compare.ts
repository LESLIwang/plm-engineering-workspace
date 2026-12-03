import type { BomCompareFieldChange, BomCompareItem, BomCompareResult, BomLine, BomVersion } from '../../../shared/types';

const compareFields = ['materialNumber','fmNo','materialName','materialSpec','reference','qty','unit','lossRate','substituteGroup','domain','drawingNo','lastEcn','specialFlag','remark','level'] as const;

function normalized(value: unknown): string | number | boolean | null {
  if (value == null || value === '') return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return value.trim() || null;
  return String(value);
}
function lineName(line: BomLine) { return line.fmNo || line.materialName || `物料 ${line.materialId}`; }
function businessKey(line: BomLine) { return `${line.materialId}\u0000${normalized(line.reference) ?? ''}`; }
function childrenOf(lines: BomLine[], parentId: number | null) {
  return lines.filter(line => (line.parentId ?? null) === parentId).sort((a, b) => a.id - b.id);
}
function changes(left: BomLine, right: BomLine): BomCompareFieldChange[] {
  const result: BomCompareFieldChange[] = [];
  for (const field of compareFields) {
    const before = normalized(field === 'specialFlag' ? Boolean(left[field]) : left[field]);
    const after = normalized(field === 'specialFlag' ? Boolean(right[field]) : right[field]);
    if (!Object.is(before, after)) result.push({ field, before, after });
  }
  return result;
}

export function compareSnapshots(leftVersion: BomVersion, rightVersion: BomVersion, leftLines: BomLine[], rightLines: BomLine[]): BomCompareResult {
  const items: BomCompareItem[] = [];
  const ambiguities: BomCompareResult['ambiguities'] = [];
  let sequence = 0;
  const nextKey = (prefix: string) => `${prefix}-${++sequence}`;

  function addSubtree(line: BomLine, side: 'left' | 'right', all: BomLine[], path: string[], depth: number) {
    const currentPath = [...path, lineName(line)].join(' / ');
    items.push({ key: nextKey(side === 'left' ? 'removed' : 'added'), changeType: side === 'left' ? 'removed' : 'added', path: currentPath, depth,
      left: side === 'left' ? line : null, right: side === 'right' ? line : null, changes: [], note: '该行及未配对子树按整行新增或删除展示。' });
    childrenOf(all, line.id).forEach(child => addSubtree(child, side, all, [...path, lineName(line)], depth + 1));
  }

  function compareChildren(leftParent: number | null, rightParent: number | null, parentPath: string[], depth: number) {
    const leftChildren = childrenOf(leftLines, leftParent);
    const rightChildren = childrenOf(rightLines, rightParent);
    const keys = [...new Set([...leftChildren, ...rightChildren].map(businessKey))].sort((a, b) => {
      const [aMaterial, aReference] = a.split('\u0000'); const [bMaterial, bReference] = b.split('\u0000');
      return Number(aMaterial) - Number(bMaterial) || aReference.localeCompare(bReference, 'zh-CN');
    });
    for (const key of keys) {
      const left = leftChildren.filter(line => businessKey(line) === key);
      const right = rightChildren.filter(line => businessKey(line) === key);
      const sample = left[0] ?? right[0];
      if (!left.length) { right.forEach(line => addSubtree(line, 'right', rightLines, parentPath, depth)); continue; }
      if (!right.length) { left.forEach(line => addSubtree(line, 'left', leftLines, parentPath, depth)); continue; }
      if (left.length !== 1 || right.length !== 1) {
        const path = parentPath.join(' / ') || '顶层';
        ambiguities.push({ key: nextKey('ambiguous'), path, materialId: sample.materialId, reference: normalized(sample.reference) as string | null,
          reason: '同一父级下存在重复的物料与位号组合，且当前没有跨版本稳定行身份；本组及其子树不做强行逐行配对。', leftLines: left, rightLines: right });
        continue;
      }
      const leftLine = left[0]; const rightLine = right[0];
      const fieldChanges = changes(leftLine, rightLine);
      const currentPath = [...parentPath, lineName(rightLine)].join(' / ');
      items.push({ key: nextKey(fieldChanges.length ? 'changed' : 'unchanged'), changeType: fieldChanges.length ? 'changed' : 'unchanged', path: currentPath, depth,
        left: leftLine, right: rightLine, changes: fieldChanges, note: fieldChanges.length ? '按同一父级下的物料与位号唯一配对。' : null });
      compareChildren(leftLine.id, rightLine.id, [...parentPath, lineName(rightLine)], depth + 1);
    }
  }

  compareChildren(null, null, [], 1);
  return {
    left: leftVersion, right: rightVersion, items, ambiguities,
    summary: {
      added: items.filter(item => item.changeType === 'added').length,
      removed: items.filter(item => item.changeType === 'removed').length,
      changed: items.filter(item => item.changeType === 'changed').length,
      unchanged: items.filter(item => item.changeType === 'unchanged').length,
      ambiguous: ambiguities.length,
    },
    limitations: [
      '仅比较同产品已发布快照；已作废版本保留快照时也可作为历史基线。',
      '配对键为同一已配对父级下的“物料＋位号”；重复组合及其子树标记为歧义，不猜测对应关系。',
      '跨父级、换物料或换位号按删除加新增展示，不识别移动或替换。',
    ],
  };
}
