 

export type TreeLineRef = { id: number; parentId?: number | null };

export type BomTreeNode<T extends TreeLineRef = TreeLineRef> = {
  line: T;
  /** 展示用层级，从 1 开始；由 parentId 推导，不代表业务字段 level */
  depth: number;
  children: BomTreeNode<T>[];
  hasChildren: boolean;
};

export type BomTreeDiagnosticCode = 'duplicate-id' | 'self-parent' | 'missing-parent' | 'cycle';

export type BomTreeDiagnostic = {
  code: BomTreeDiagnosticCode;
  message: string;
  lineIds: number[];
};

export type BomTreeModel<T extends TreeLineRef = TreeLineRef> = {
  roots: BomTreeNode<T>[];
  index: Map<number, BomTreeNode<T>>;
  diagnostics: BomTreeDiagnostic[];
  /** 参与建树的唯一行数（重复 id 只计一次） */
  total: number;
};

export type FlatTreeRow<T extends TreeLineRef = TreeLineRef> = {
  node: BomTreeNode<T>;
  depth: number;
};

/** 把长 id 列表压缩成可读文本，避免诊断信息过长 */
function describeIds(ids: readonly number[], limit = 8): string {
  const head = ids.slice(0, limit).join('、');
  return ids.length > limit ? `${head} 等 ${ids.length} 行` : head;
}

function uniquePush(list: number[], value: number): void {
  if (!list.includes(value)) list.push(value);
}

/**
 * 构建父子森林。
 * 输入顺序被保留：同一父级下的子行顺序与传入数组一致，便于对照发布顺序。
 */
export function buildBomTree<T extends TreeLineRef>(lines: readonly T[]): BomTreeModel<T> {
  const byId = new Map<number, T>();
  const duplicateIds: number[] = [];
  for (const line of lines) {
    if (byId.has(line.id)) {
      uniquePush(duplicateIds, line.id);
      continue;
    }
    byId.set(line.id, line);
  }

  const selfParentIds: number[] = [];
  const missingParentIds: number[] = [];
  const cycleIds = new Set<number>();

  for (const [id, line] of byId) {
    const parentId = line.parentId ?? null;
    if (parentId === id) uniquePush(selfParentIds, id);
    else if (parentId !== null && !byId.has(parentId)) uniquePush(missingParentIds, id);
  }

  // 精确标记环上节点：沿父链向上走，若遇到本次已访问过的节点即为成环。
  for (const start of byId.keys()) {
    const seen = new Set<number>();
    let cursor: number | null = start;
    while (cursor !== null) {
      const line = byId.get(cursor);
      if (!line) break;
      const parentId = line.parentId ?? null;
      if (parentId === null || parentId === cursor || !byId.has(parentId)) break;
      if (seen.has(parentId)) {
        const guard = new Set<number>();
        let node: number | null = cursor;
        while (node !== null && !guard.has(node)) {
          guard.add(node);
          cycleIds.add(node);
          if (node === parentId) break;
          node = byId.get(node)?.parentId ?? null;
        }
        break;
      }
      seen.add(cursor);
      cursor = parentId;
    }
  }

  const brokenIds = new Set<number>([...selfParentIds, ...missingParentIds, ...cycleIds]);
  const depthCache = new Map<number, number>();
  const visiting = new Set<number>();

  function depthOf(id: number): number {
    const cached = depthCache.get(id);
    if (cached !== undefined) return cached;
    if (brokenIds.has(id) || visiting.has(id)) {
      depthCache.set(id, 1);
      return 1;
    }
    const line = byId.get(id);
    const parentId = line?.parentId ?? null;
    if (!line || parentId === null || !byId.has(parentId)) {
      depthCache.set(id, 1);
      return 1;
    }
    visiting.add(id);
    const depth = depthOf(parentId) + 1;
    visiting.delete(id);
    depthCache.set(id, depth);
    return depth;
  }

  const nodes = new Map<number, BomTreeNode<T>>();
  for (const [id, line] of byId) {
    nodes.set(id, { line, depth: 0, children: [], hasChildren: false });
  }

  const roots: BomTreeNode<T>[] = [];
  for (const [id, node] of nodes) {
    node.depth = depthOf(id);
    const parentId = node.line.parentId ?? null;
    const parent = parentId === null ? undefined : nodes.get(parentId);
    if (brokenIds.has(id) || !parent) {
      roots.push(node);
      continue;
    }
    parent.children.push(node);
  }
  for (const node of nodes.values()) node.hasChildren = node.children.length > 0;

  const diagnostics: BomTreeDiagnostic[] = [];
  if (duplicateIds.length) {
    diagnostics.push({
      code: 'duplicate-id',
      message: `存在重复行标识（${describeIds(duplicateIds)}），仅保留首次出现的行，请检查数据导入。`,
      lineIds: duplicateIds,
    });
  }
  if (selfParentIds.length) {
    diagnostics.push({
      code: 'self-parent',
      message: `行 ${describeIds(selfParentIds)} 的父行指向自身，已按顶层行展示。`,
      lineIds: selfParentIds,
    });
  }
  if (missingParentIds.length) {
    diagnostics.push({
      code: 'missing-parent',
      message: `行 ${describeIds(missingParentIds)} 的父行不存在，已按顶层行展示，请补齐父行或改挂父级。`,
      lineIds: missingParentIds,
    });
  }
  if (cycleIds.size) {
    const ids = [...cycleIds].sort((left, right) => left - right);
    diagnostics.push({
      code: 'cycle',
      message: `检测到父子成环，涉及行 ${describeIds(ids)}，相关行已按顶层行展示；成环清单不能发布。`,
      lineIds: ids,
    });
  }

  return { roots, index: nodes, diagnostics, total: nodes.size };
}

/** 按展开状态展开为可见行序列；折叠节点的子树不进入序列，但不影响选中项。 */
export function flattenVisibleTree<T extends TreeLineRef>(
  model: BomTreeModel<T>,
  expandedIds: ReadonlySet<number>,
): FlatTreeRow<T>[] {
  const rows: FlatTreeRow<T>[] = [];
  const visited = new Set<number>();
  const walk = (list: BomTreeNode<T>[]): void => {
    for (const node of list) {
      if (visited.has(node.line.id)) continue;
      visited.add(node.line.id);
      rows.push({ node, depth: node.depth });
      if (node.children.length && expandedIds.has(node.line.id)) walk(node.children);
    }
  };
  walk(model.roots);
  return rows;
}

/** 默认展开前 depth 层（含该层）的所有父节点。 */
export function defaultExpandedIds<T extends TreeLineRef>(model: BomTreeModel<T>, depth = 2): Set<number> {
  const ids = new Set<number>();
  for (const node of model.index.values()) {
    if (node.hasChildren && node.depth < depth) ids.add(node.line.id);
  }
  return ids;
}

/** 收集全部节点 id，用于“全部展开”。 */
export function collectTreeIds<T extends TreeLineRef>(model: BomTreeModel<T>): number[] {
  return [...model.index.keys()];
}

/** 取得某个节点的全部祖先 id，从最近父级开始。 */
export function ancestorIds<T extends TreeLineRef>(model: BomTreeModel<T>, id: number): number[] {
  const result: number[] = [];
  const guard = new Set<number>();
  let parentId = model.index.get(id)?.line.parentId ?? null;
  while (parentId !== null && !guard.has(parentId)) {
    guard.add(parentId);
    result.push(parentId);
    parentId = model.index.get(parentId)?.line.parentId ?? null;
  }
  return result;
}

/** 可见行上下移动：方向 -1 上移、1 下移；越界时保持原位。 */
export function nextVisibleRowId<T extends TreeLineRef>(
  rows: readonly FlatTreeRow<T>[],
  currentId: number | null,
  delta: number,
): number | null {
  if (!rows.length) return null;
  const currentIndex = currentId === null ? -1 : rows.findIndex(row => row.node.line.id === currentId);
  if (currentIndex < 0) return delta > 0 ? rows[0].node.line.id : rows[rows.length - 1].node.line.id;
  const nextIndex = Math.min(rows.length - 1, Math.max(0, currentIndex + delta));
  return rows[nextIndex].node.line.id;
}

/** 取得可见序列的第一个 / 最后一个节点，供 Home、End 键使用。 */
export function edgeVisibleRowId<T extends TreeLineRef>(rows: readonly FlatTreeRow<T>[], edge: 'first' | 'last'): number | null {
  if (!rows.length) return null;
  return edge === 'first' ? rows[0].node.line.id : rows[rows.length - 1].node.line.id;
}

/** 某节点的第一个子行 id，无子行时返回 null。 */
export function firstChildId<T extends TreeLineRef>(model: BomTreeModel<T>, id: number): number | null {
  const node = model.index.get(id);
  return node && node.children.length ? node.children[0].line.id : null;
}

/** 某节点在树中的父行 id；顶层行返回 null。 */
export function parentTreeId<T extends TreeLineRef>(model: BomTreeModel<T>, id: number): number | null {
  const node = model.index.get(id);
  if (!node) return null;
  const parentId = node.line.parentId ?? null;
  if (parentId === null) return null;
  return model.index.has(parentId) ? parentId : null;
}
