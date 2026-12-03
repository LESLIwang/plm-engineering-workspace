import type { FolderNode, Selection, TreeIndex, TreeRow } from './types';

/**
 * 目录树纯函数（懒加载版）。
 *
 * 与旧 `homeUtils.buildFolderTree` 的区别：这里**不假设拿到了全部目录**。
 * 服务端按展示父节点分页返回，所以树是"边展开边补齐"的增量结构，
 * 任何函数都不能把"还没加载"当成"没有子目录"。
 */

export function emptyIndex(): TreeIndex {
  return { roots: [], rootsTotal: 0, children: {}, childTotals: {}, nodes: {} };
}

/** 把一页目录并入索引（同名 id 覆盖，保持顺序），返回新对象 */
export function mergeNodes(index: TreeIndex, items: readonly FolderNode[]): TreeIndex {
  if (!items.length) return index;
  const nodes = { ...index.nodes };
  for (const item of items) nodes[item.folder_id] = item;
  return { ...index, nodes };
}

/** 写入某一层的子目录页；`append` 为真时接在已有页后面（分页"加载更多"） */
export function putChildren(
  index: TreeIndex,
  parentId: number,
  items: readonly FolderNode[],
  total: number,
  /** 默认替换本层；分页"加载更多"时传 true */
  append = false,
): TreeIndex {
  const withNodes = mergeNodes(index, items);
  const previous = append ? (withNodes.children[parentId] ?? []) : [];
  const merged = mergePage(previous, items);
  return {
    ...withNodes,
    children: { ...withNodes.children, [parentId]: merged },
    childTotals: { ...withNodes.childTotals, [parentId]: total },
  };
}

export function mergePage(previous: readonly FolderNode[], items: readonly FolderNode[]): FolderNode[] {
  const merged = new Map(previous.map((node) => [node.folder_id, node]));
  for (const node of items) merged.set(node.folder_id, node);
  return [...merged.values()];
}

export function setRoots(index: TreeIndex, items: readonly FolderNode[], total: number, append = false): TreeIndex {
  const withNodes = mergeNodes(index, items);
  return { ...withNodes, roots: mergePage(append ? index.roots : [], items), rootsTotal: total };
}

/**
 * 摊平成可渲染行。
 *
 * 虚拟根永远在第一行且默认展开；子目录只在展开时下钻。
 * `loaded` 用于区分"确实没有子目录"和"还没请求过"——前者不显示展开箭头，
 * 后者仍要能点开（`has_children` 为真但内容未到）。
 */
export function flattenTree(
  index: TreeIndex,
  expanded: ReadonlySet<number>,
  rootLabel: string,
  rootLoaded: boolean,
): TreeRow[] {
   
  const mergedRoot = index.roots.length === 1
    && (index.roots[0]!.system_key === 'home_root' || index.roots[0]!.name === rootLabel)
    ? index.roots[0]! : null;
  const rows: TreeRow[] = [{
    folderId: null,
    name: rootLabel,
    depth: 0,
    hasChildren: mergedRoot ? mergedRoot.has_children : index.roots.length > 0,
    expanded: true,
    loaded: mergedRoot ? index.children[mergedRoot.folder_id] !== undefined : rootLoaded,
    capabilities: [],
  }];

  const seen = new Set<number>();
  if (mergedRoot) seen.add(mergedRoot.folder_id);
  const walk = (nodes: readonly FolderNode[], depth: number) => {
    for (const node of nodes) {
      if (seen.has(node.folder_id)) continue;
      seen.add(node.folder_id);
      const isOpen = expanded.has(node.folder_id);
      rows.push({
        folderId: node.folder_id,
        name: node.name,
        depth,
        hasChildren: node.has_children,
        expanded: isOpen,
        loaded: index.children[node.folder_id] !== undefined,
        capabilities: node.capabilities,
      });
      if (isOpen) walk(index.children[node.folder_id] ?? [], depth + 1);
    }
  };
  if (mergedRoot) {
    if (expanded.has(mergedRoot.folder_id)) walk(index.children[mergedRoot.folder_id] ?? [], 1);
  } else {
    walk(index.roots, 1);
  }
  return rows;
}

/**
 * 面包屑：从虚拟根到当前目录。
 *
 * 只沿**已加载**的展示父子关系向上走——服务端对不可见祖先给的是
 * `display_parent_id = null`，界面因此不会凭空编出一条自己没看到的路径。
 */
export function breadcrumbOf(index: TreeIndex, folderId: number | null, rootLabel: string): Array<{ id: number | null; name: string }> {
  const trail: Array<{ id: number; name: string; systemKey: string | null }> = [];
  const seen = new Set<number>();
  let cursor: number | null = folderId;
  while (cursor !== null) {
    if (seen.has(cursor)) break;
    seen.add(cursor);
    const node: FolderNode | undefined = index.nodes[cursor];
    if (!node) break;
    trail.push({ id: node.folder_id, name: node.name, systemKey: node.system_key ?? null });
    cursor = node.display_parent_id;
  }
  trail.reverse();
   
  if (trail.length > 0 && (trail[0]!.systemKey === 'home_root' || trail[0]!.name === rootLabel)) trail.shift();
  return [{ id: null, name: rootLabel }, ...trail.map(({ id, name }) => ({ id, name }))];
}

/** 就地改名（改完后树与中间列表都要显示新名字，不必整树重取） */
export function renameNode(index: TreeIndex, folderId: number, name: string): TreeIndex {
  const node = index.nodes[folderId];
  if (!node) return index;
  const updated: FolderNode = { ...node, name };
  const nodes = { ...index.nodes, [folderId]: updated };
  const patch = (list: readonly FolderNode[]) => list.map((item) => (item.folder_id === folderId ? updated : item));
  const children: Record<number, FolderNode[]> = {};
  for (const [key, list] of Object.entries(index.children)) children[Number(key)] = patch(list);
  return { ...index, nodes, roots: patch(index.roots), children };
}

/** 移除某目录及其已加载子树（删除成功后调用，避免留下可点但已不存在的节点） */
export function dropSubtree(index: TreeIndex, folderId: number): TreeIndex {
  const nodes = { ...index.nodes };
  const children = { ...index.children };
  const childTotals = { ...index.childTotals };
  const stack = [folderId];
  const removed: number[] = [];
  while (stack.length) {
    const id = stack.pop() as number;
    if (removed.includes(id)) continue;
    removed.push(id);
    delete nodes[id];
    for (const child of children[id] ?? []) stack.push(child.folder_id);
    delete children[id];
    delete childTotals[id];
  }
  const roots = index.roots.filter((node) => !removed.includes(node.folder_id));
  for (const [parentId, list] of Object.entries(children)) {
    const kept = list.filter((node) => !removed.includes(node.folder_id));
    children[Number(parentId)] = kept;
    childTotals[Number(parentId)] = Math.max(0, (childTotals[Number(parentId)] ?? list.length) - (list.length - kept.length));
  }
  return {
    ...index,
    nodes,
    children,
    childTotals,
    roots,
    rootsTotal: Math.max(0, index.rootsTotal - (index.roots.length - roots.length)),
  };
}

/** 某层还能加载多少（`total` 由服务端在授权结果上算，不是前端估的） */
export function remainingChildren(index: TreeIndex, parentId: number): number {
  const loaded = index.children[parentId]?.length ?? 0;
  const total = index.childTotals[parentId] ?? 0;
  return Math.max(0, total - loaded);
}

/**
 * 右栏要显示的目录节点。
 *
 * 修 D1：从**左树**选中的目录是"当前打开的目录"本身，它不在中栏的行里，
 * 早先只从行里取节点，于是右栏误报"该目录已不在当前可见范围内"。
 * 现在统一从已加载的节点表取；取不到才说明真的没了。
 */
export function resolvePanelFolder(index: TreeIndex, selection: Selection): FolderNode | null {
  if (selection.kind !== 'folder') return null;
  return index.nodes[selection.folderId] ?? null;
}

/**
 * 刷新时要重取子目录的层级。
 *
 * 修 D2：只重载"已展开"的节点会漏掉**当前打开但未在树上展开**的目录，
 * 刷新后中栏变空、显示"这个目录是空的"——一个错误的结论。
 * 当前打开的目录必须并入重载集合。
 */
export function levelsToReload(expanded: Iterable<number>, openFolderId: number | null): number[] {
  const ids = new Set<number>(expanded);
  if (openFolderId !== null) ids.add(openFolderId);
  return [...ids];
}
