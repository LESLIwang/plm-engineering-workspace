 

export type CompareLine = {
  id: number;
  parentId: number | null;
  childMaterialId: number;
  childRevisionId: number;
  childName: string;
  materialNo: string | null;
  childRevisionNo: string | null;
  childMaturity: string | null;
  qty: number;
  unit: string;
  reference: string | null;
  lossRate: number;
  domain: string | null;
  drawingNo: string | null;
  level: number;
};

export type FieldChange = { field: string; label: string; before: string | number | null; after: string | number | null };

export type CompareItem = {
  key: string;
  changeType: 'added' | 'removed' | 'changed' | 'same';
  path: string;
  depth: number;
  left: CompareLine | null;
  right: CompareLine | null;
  changes: FieldChange[];
  /** 只是版本换了、其他没动 */
  versionOnly: boolean;
  note?: string;
};

export type CompareSummary = {
  added: number;
  removed: number;
  changed: number;
  same: number;
  /** 其中"仅子件版本变化"的条数，单独统计便于一眼看出结构性影响 */
  versionChanged: number;
  leftLines: number;
  rightLines: number;
};

export type CompareResult = {
  items: CompareItem[];
  summary: CompareSummary;
  ambiguities: Array<{ parentPath: string; material: string; message: string }>;
};

const FIELD_LABELS: Array<[keyof CompareLine, string]> = [
  ['childRevisionNo', '子件版本'],
  ['qty', '数量'],
  ['unit', '单位'],
  ['reference', '位号'],
  ['lossRate', '损耗率'],
  ['domain', '专业域'],
  ['drawingNo', '图纸号'],
];

/** 参与比较的字段（版本单独处理，避免把 version 与 maturity 拆成两条） */
function normalize(value: unknown) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return value;
  return String(value).trim() || null;
}

function lineLabel(line: CompareLine) {
  return `${line.materialNo ?? '待取号'} ${line.childName}`;
}

function versionTag(line: CompareLine) {
  if (!line.childRevisionNo) return '未发布';
  return line.childMaturity ? `${line.childRevisionNo}-${line.childMaturity}` : line.childRevisionNo;
}

function childrenOf(lines: CompareLine[], parentId: number | null) {
  return lines.filter((line) => (line.parentId ?? null) === parentId);
}

export function compareMaterialBom(
  leftMeta: { revisionId: number; revisionNo: string | null; maturity: string | null },
  rightMeta: { revisionId: number; revisionNo: string | null; maturity: string | null },
  leftLines: CompareLine[],
  rightLines: CompareLine[],
): CompareResult {
  const items: CompareItem[] = [];
  const ambiguities: CompareResult['ambiguities'] = [];
  let sequence = 0;
  const nextKey = (prefix: string) => `${prefix}-${++sequence}`;

  const summary: CompareSummary = {
    added: 0, removed: 0, changed: 0, same: 0, versionChanged: 0,
    leftLines: leftLines.length, rightLines: rightLines.length,
  };

  /** 整棵子树按新增/删除登记 */
  function addWholeTree(lines: CompareLine[], line: CompareLine, side: 'left' | 'right', path: string[], depth: number) {
    const currentPath = [...path, lineLabel(line)].join(' / ');
    items.push({
      key: nextKey(side),
      changeType: side === 'left' ? 'removed' : 'added',
      path: currentPath,
      depth,
      left: side === 'left' ? line : null,
      right: side === 'right' ? line : null,
      changes: [],
      versionOnly: false,
      note: side === 'left' ? '右侧版本中不再包含此行' : '左侧版本中没有此行',
    });
    if (side === 'left') summary.removed += 1;
    else summary.added += 1;
    for (const child of childrenOf(lines, line.id)) {
      addWholeTree(lines, child, side, [...path, lineLabel(line)], depth + 1);
    }
  }

  /** 配对两行并比较字段 */
  function pairLines(left: CompareLine, right: CompareLine, path: string[], depth: number) {
    const changes: FieldChange[] = [];
    for (const [field, label] of FIELD_LABELS) {
      const before = normalize(left[field]);
      const after = normalize(right[field]);
      if (!Object.is(before, after)) {
        changes.push({ field: String(field), label, before: before as any, after: after as any });
      }
    }
    const versionDiff = left.childRevisionId !== right.childRevisionId;
    const versionOnly = versionDiff && changes.every((change) => change.field === 'childRevisionNo');
    const changeType = changes.length ? 'changed' : 'same';
    if (changeType === 'changed') {
      summary.changed += 1;
      if (versionOnly) summary.versionChanged += 1;
    } else {
      summary.same += 1;
    }
    items.push({
      key: nextKey(changeType),
      changeType,
      path: [...path, lineLabel(left)].join(' / '),
      depth,
      left,
      right,
      changes,
      versionOnly,
      note: versionOnly ? `子件版本从 ${versionTag(left)} 换到 ${versionTag(right)}，其余属性未变` : undefined,
    });
    compareChildren(left.id, right.id, [...path, lineLabel(left)], depth + 1);
  }

  /**
   * 同一父级下匹配子行。
   * 先按物料分组，再按位号匹配；位号缺失且数量不等时记歧义，按删除+新增处理。
   */
  function compareChildren(leftParent: number | null, rightParent: number | null, path: string[], depth: number) {
    const leftChildren = childrenOf(leftLines, leftParent);
    const rightChildren = childrenOf(rightLines, rightParent);

    const byMaterial = new Map<number, { left: CompareLine[]; right: CompareLine[] }>();
    for (const line of leftChildren) {
      const bucket = byMaterial.get(line.childMaterialId) ?? { left: [], right: [] };
      bucket.left.push(line);
      byMaterial.set(line.childMaterialId, bucket);
    }
    for (const line of rightChildren) {
      const bucket = byMaterial.get(line.childMaterialId) ?? { left: [], right: [] };
      bucket.right.push(line);
      byMaterial.set(line.childMaterialId, bucket);
    }

    const parentPath = path.length ? path.join(' / ') : '（顶层）';
    for (const [, bucket] of byMaterial) {
      const lefts = [...bucket.left];
      const rights = [...bucket.right];

      // 1) 位号相同的直接配对
      for (const leftLine of [...lefts]) {
        const ref = normalize(leftLine.reference);
        if (!ref) continue;
        const index = rights.findIndex((line) => normalize(line.reference) === ref);
        if (index >= 0) {
          pairLines(leftLine, rights[index], path, depth);
          lefts.splice(lefts.indexOf(leftLine), 1);
          rights.splice(index, 1);
        }
      }

      // 2) 剩下无位号（或位号不同）的：两侧各仅一行时按位置配对
      if (lefts.length === 1 && rights.length === 1) {
        pairLines(lefts[0], rights[0], path, depth);
        continue;
      }
      if (lefts.length && rights.length && lefts.length === rights.length) {
        // 数量相等但位号都对不上：按出现顺序配对，并标注位号变更由字段比较体现
        const count = lefts.length;
        for (let index = 0; index < count; index += 1) {
          pairLines(lefts[index], rights[index], path, depth);
        }
        continue;
      }

      // 3) 数量不等：剩下的是净变化，但存在歧义，必须说明
      if (lefts.length && rights.length) {
        ambiguities.push({
          parentPath,
          material: lineLabel(lefts[0]),
          message: `该物料在两侧的用量行数不同（左 ${lefts.length} / 右 ${rights.length}），已按删除与新增分别列出，请人工确认哪一行对应哪一行。`,
        });
      }
      for (const line of lefts) addWholeTree(leftLines, line, 'left', path, depth);
      for (const line of rights) addWholeTree(rightLines, line, 'right', path, depth);
    }
  }

  compareChildren(null, null, [], 1);

  return { items, summary, ambiguities };
}

/** 供界面展示的版本标识 */
export function revisionTag(meta: { revisionNo: string | null; maturity: string | null }) {
  if (!meta.revisionNo) return '修改中';
  return meta.maturity ? `${meta.revisionNo}-${meta.maturity}` : meta.revisionNo;
}
