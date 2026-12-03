import type { FolderNode, RefItem, TreeIndex } from './types';

export type WorkspaceListRow =
  | { key: string; kind: 'folder'; folder: FolderNode; parentId: number | null; depth: number }
  | { key: string; kind: 'ref'; ref: RefItem; parentId: number; depth: number };

/** Expand only real cached pages. Location identity and actual parent remain attached to each row. */
export function engineeringRows(index: TreeIndex, openFolderId: number | null, expanded: ReadonlySet<number>, refsOf: (folderId: number) => readonly RefItem[]): WorkspaceListRow[] {
  const result: WorkspaceListRow[] = [];
  const visited = new Set<number>();
  const walk = (parentId: number | null, depth: number) => {
    if (parentId !== null) {
      if (visited.has(parentId)) return;
      visited.add(parentId);
    }
    const folders = parentId === null ? index.roots : index.children[parentId] ?? [];
    for (const folder of folders) {
      if (visited.has(folder.folder_id)) continue;
      result.push({ key: `folder:${folder.folder_id}`, kind: 'folder', folder, parentId, depth });
      if (expanded.has(folder.folder_id)) walk(folder.folder_id, depth + 1);
    }
    if (parentId !== null) {
      for (const ref of refsOf(parentId)) result.push({ key: `ref:${ref.ref_id}`, kind: 'ref', ref, parentId, depth });
    }
  };
  walk(openFolderId, 0);
  return result;
}
