import {
  HOME_ROOT_ID,
  HOME_ROOT_NAME,
  type FlatFolderRow,
  type HomeDocument,
  type HomeDocumentFilter,
  type HomeFolderCrumb,
  type HomeFolderNode,
  type HomeFolderTree,
  type HomeSort,
  type HomeTreeDiagnostic,
  type LibraryFolder,
} from './homeTypes';

 

/** 同级重名比较口径：去首尾空白并按大小写不敏感归一。 */
export function normalizeFolderName(name: string): string {
  return name.trim().toLocaleLowerCase();
}

function describeIds(ids: readonly number[], limit = 8): string {
  const head = ids.slice(0, limit).join('、');
  return ids.length > limit ? `${head} 等 ${ids.length} 个目录` : head;
}

function emptyNode(id: number, parentId: number | null, name: string, isRoot: boolean): HomeFolderNode {
  return { id, parentId, name, depth: 0, children: [], directDocumentCount: 0, totalDocumentCount: 0, isRoot };
}

/**
 * 构建单父文件夹树。
 * - 缺失父级或成环的目录提升到虚拟根，并给出诊断，不静默丢弃。
 * - 同级按名称（zh-CN）排序，名称相同则按 id 升序，保证渲染稳定。
 * - documents 传入时按实际归属统计直属数量，否则使用目录记录上的 directDocumentCount。
 */
export function buildFolderTree(
  folders: readonly LibraryFolder[],
  documents?: readonly HomeDocument[],
): HomeFolderTree {
  const root = emptyNode(HOME_ROOT_ID, null, HOME_ROOT_NAME, true);
  const nodes = new Map<number, HomeFolderNode>();
  const duplicateIds: number[] = [];

  for (const folder of folders) {
    if (folder.id === HOME_ROOT_ID || nodes.has(folder.id)) {
      if (!duplicateIds.includes(folder.id) && folder.id !== HOME_ROOT_ID) duplicateIds.push(folder.id);
      continue;
    }
    nodes.set(folder.id, emptyNode(folder.id, folder.parentId, folder.name, false));
  }

  const missingParentIds: number[] = [];
  const cycleIds = new Set<number>();
  for (const [id, node] of nodes) {
    const parentId = node.parentId;
    if (parentId !== null && !nodes.has(parentId) && parentId !== HOME_ROOT_ID) missingParentIds.push(id);
  }

  // 成环检测：沿父链上溯，遇到本次已访问节点即成环。
  for (const start of nodes.keys()) {
    const seen = new Set<number>();
    let cursor: number | null = start;
    while (cursor !== null && cursor !== HOME_ROOT_ID) {
      const node = nodes.get(cursor);
      if (!node) break;
      const parentId = node.parentId;
      if (parentId === null || parentId === HOME_ROOT_ID) break;
      if (!nodes.has(parentId)) break;
      if (seen.has(parentId)) {
        const guard = new Set<number>();
        let walk: number | null = cursor;
        while (walk !== null && walk !== HOME_ROOT_ID && !guard.has(walk)) {
          guard.add(walk);
          cycleIds.add(walk);
          if (walk === parentId) break;
          walk = nodes.get(walk)?.parentId ?? null;
        }
        break;
      }
      seen.add(cursor);
      cursor = parentId;
    }
  }

  const counts = documents ? countDocumentsByFolder(documents) : null;
  const folderById = new Map<number, LibraryFolder>();
  for (const folder of folders) if (!folderById.has(folder.id)) folderById.set(folder.id, folder);
  for (const [id, node] of nodes) {
    node.directDocumentCount = counts ? counts.get(id) ?? 0 : folderById.get(id)?.directDocumentCount ?? 0;
  }
  if (counts) root.directDocumentCount = counts.get(null) ?? 0;
  else root.directDocumentCount = 0;

  const broken = new Set<number>([...missingParentIds, ...cycleIds]);
  const depthCache = new Map<number, number>();
  const visiting = new Set<number>();

  function depthOf(id: number): number {
    if (id === HOME_ROOT_ID) return 0;
    const cached = depthCache.get(id);
    if (cached !== undefined) return cached;
    if (broken.has(id) || visiting.has(id)) {
      depthCache.set(id, 1);
      return 1;
    }
    const parentId = nodes.get(id)?.parentId ?? null;
    if (parentId === null || parentId === HOME_ROOT_ID) {
      depthCache.set(id, 1);
      return 1;
    }
    visiting.add(id);
    const depth = depthOf(parentId) + 1;
    visiting.delete(id);
    depthCache.set(id, depth);
    return depth;
  }

  for (const [id, node] of nodes) {
    node.depth = depthOf(id);
    const parentId = node.parentId;
    const parent = parentId === null || parentId === HOME_ROOT_ID ? root : nodes.get(parentId);
    if (broken.has(id) || !parent) root.children.push(node);
    else parent.children.push(node);
  }

  const sortNodes = (list: HomeFolderNode[]): void => {
    list.sort((left, right) => {
      const byName = left.name.localeCompare(right.name, 'zh-CN');
      return byName !== 0 ? byName : left.id - right.id;
    });
    for (const node of list) sortNodes(node.children);
  };
  sortNodes(root.children);

  const totals = new Map<number, number>();
  function totalOf(node: HomeFolderNode): number {
    const cached = totals.get(node.id);
    if (cached !== undefined) return cached;
    const total = node.directDocumentCount + node.children.reduce((sum, child) => sum + totalOf(child), 0);
    totals.set(node.id, total);
    return total;
  }
  totalOf(root);
  for (const node of nodes.values()) node.totalDocumentCount = totals.get(node.id) ?? node.directDocumentCount;
  root.totalDocumentCount = totals.get(HOME_ROOT_ID) ?? 0;

  const index = new Map<number, HomeFolderNode>([[HOME_ROOT_ID, root]]);
  for (const [id, node] of nodes) index.set(id, node);

  const diagnostics: HomeTreeDiagnostic[] = [];
  if (duplicateIds.length) {
    diagnostics.push({
      code: 'duplicate-id',
      message: `存在重复的目录标识（${describeIds(duplicateIds)}），仅保留首次出现的目录。`,
      folderIds: duplicateIds,
    });
  }
  if (missingParentIds.length) {
    diagnostics.push({
      code: 'missing-parent',
      message: `目录 ${describeIds(missingParentIds)} 的上级目录不存在，已暂挂在资料库根下。`,
      folderIds: missingParentIds,
    });
  }
  if (cycleIds.size) {
    const ids = [...cycleIds].sort((left, right) => left - right);
    diagnostics.push({
      code: 'cycle',
      message: `检测到目录父子成环，涉及 ${describeIds(ids)}，已暂挂在资料库根下；请在服务端修正上级目录。`,
      folderIds: ids,
    });
  }

  return { root, index, diagnostics, total: nodes.size };
}

/** 展开为可见目录行；折叠只影响可见性，不影响选中。 */
export function flattenFolderTree(tree: HomeFolderTree, expandedIds: ReadonlySet<number>): FlatFolderRow[] {
  const rows: FlatFolderRow[] = [];
  const visited = new Set<number>();
  const walk = (node: HomeFolderNode): void => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    rows.push({ node, depth: node.depth });
    if (node.children.length && (node.isRoot || expandedIds.has(node.id))) node.children.forEach(walk);
  };
  walk(tree.root);
  return rows;
}

/** 默认展开根与第一层目录。 */
export function defaultExpandedFolderIds(tree: HomeFolderTree): Set<number> {
  const ids = new Set<number>([HOME_ROOT_ID]);
  for (const node of tree.root.children) if (node.children.length) ids.add(node.id);
  return ids;
}

/** 面包屑：根 → 各级祖先 → 当前目录。 */
export function getFolderBreadcrumb(folders: readonly LibraryFolder[], folderId: number | null): HomeFolderCrumb[] {
  const crumbs: HomeFolderCrumb[] = [{ id: null, name: HOME_ROOT_NAME }];
  if (folderId === null) return crumbs;
  const byId = new Map(folders.map(folder => [folder.id, folder]));
  const chain: HomeFolderCrumb[] = [];
  const visited = new Set<number>();
  let cursor: number | null = folderId;
  while (cursor !== null && !visited.has(cursor)) {
    visited.add(cursor);
    const folder = byId.get(cursor);
    if (!folder) break;
    chain.unshift({ id: folder.id, name: folder.name });
    cursor = folder.parentId;
  }
  return [...crumbs, ...chain];
}

/** 路径文本，例如“文件资料 / 电源 / 风扇”。 */
export function getFolderPath(folders: readonly LibraryFolder[], folderId: number | null): string {
  return getFolderBreadcrumb(folders, folderId).map(crumb => crumb.name).join(' / ');
}

/** 收集全部后代目录 id（不含自身）。 */
export function collectDescendantIds(folders: readonly LibraryFolder[], folderId: number): number[] {
  const childrenOf = new Map<number, number[]>();
  for (const folder of folders) {
    if (folder.parentId === null) continue;
    const list = childrenOf.get(folder.parentId) ?? [];
    list.push(folder.id);
    childrenOf.set(folder.parentId, list);
  }
  const result: number[] = [];
  const guard = new Set<number>([folderId]);
  const queue = [...(childrenOf.get(folderId) ?? [])];
  while (queue.length) {
    const id = queue.shift() as number;
    if (guard.has(id)) continue;
    guard.add(id);
    result.push(id);
    queue.push(...(childrenOf.get(id) ?? []));
  }
  return result;
}

/** 判断 candidateId 是否为 ancestorId 自身或其后代，用于禁用非法移动目标。 */
export function isSameOrDescendant(folders: readonly LibraryFolder[], ancestorId: number, candidateId: number): boolean {
  if (ancestorId === candidateId) return true;
  return collectDescendantIds(folders, ancestorId).includes(candidateId);
}

/** 按目录统计直属文档数；根目录的键为 null。 */
export function countDocumentsByFolder(documents: readonly HomeDocument[]): Map<number | null, number> {
  const counts = new Map<number | null, number>();
  for (const document of documents) {
    const key = document.folderId ?? null;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** 同级重名检测：同名（trim + 大小写不敏感）返回已有目录，用于提交前的提示。 */
export function findSiblingByName(
  folders: readonly LibraryFolder[],
  parentId: number | null,
  name: string,
  excludeId?: number,
): LibraryFolder | null {
  const target = normalizeFolderName(name);
  if (!target) return null;
  return folders.find(folder =>
    folder.id !== excludeId
    && (folder.parentId ?? null) === parentId
    && normalizeFolderName(folder.name) === target) ?? null;
}

/**
 * 过滤文档。
 * - 搜索关键字非空时检索全部资料（跨目录），用于“查得到”；
 * - 关键字为空时只列当前目录的直属文档（不含子目录），用于“看清当前位置”。
 */
export function filterHomeDocuments(documents: readonly HomeDocument[], filter: HomeDocumentFilter): HomeDocument[] {
  const query = filter.query.trim().toLowerCase();
  return documents.filter(document => {
    if (filter.documentType && document.documentType !== filter.documentType) return false;
    if (filter.status && document.status !== filter.status) return false;
    if (query) {
      const haystack = [document.documentNo, document.name, document.version, document.fileName, document.fmNo ?? '']
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    }
    return (document.folderId ?? null) === filter.folderId;
  });
}

/** 稳定排序：主键相同时按文档编号与 id 兜底，保证重复渲染顺序一致。 */
export function sortHomeDocuments(documents: readonly HomeDocument[], sort: HomeSort): HomeDocument[] {
  const direction = sort.direction === 'desc' ? -1 : 1;
  const compare = (left: HomeDocument, right: HomeDocument): number => {
    let result = 0;
    if (sort.key === 'createdAt') result = left.createdAt.localeCompare(right.createdAt);
    else if (sort.key === 'documentNo') result = `${left.documentNo} ${left.version}`.localeCompare(`${right.documentNo} ${right.version}`, 'zh-CN');
    else if (sort.key === 'type') result = left.documentType.localeCompare(right.documentType, 'zh-CN');
    else result = left.name.localeCompare(right.name, 'zh-CN');
    if (result !== 0) return result * direction;
    const byNumber = left.documentNo.localeCompare(right.documentNo, 'zh-CN');
    if (byNumber !== 0) return byNumber * direction;
    return (left.id - right.id) * direction;
  };
  return [...documents].sort(compare);
}

/** 文档所在目录的路径文本，搜索结果中用于显示来源。 */
export function documentFolderPath(folders: readonly LibraryFolder[], document: HomeDocument): string {
  return getFolderPath(folders, document.folderId ?? null);
}
