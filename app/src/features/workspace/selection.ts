 

/** Ctrl/⌘ 点击：已选则移除，未选则追加（保持原有顺序，便于"已选 N 项"稳定）。 */
export function toggleKey(keys: readonly string[], key: string): string[] {
  return keys.includes(key) ? keys.filter((item) => item !== key) : [...keys, key];
}

/** Shift 点击：锚点与目标都在可见行里才生效；顺序反向也按区段取，结果顺序跟随可见顺序。 */
export function rangeKeys(allKeys: readonly string[], anchor: string, target: string): string[] | null {
  const from = allKeys.indexOf(anchor);
  const to = allKeys.indexOf(target);
  if (from < 0 || to < 0) return null;
  const [start, end] = from <= to ? [from, to] : [to, from];
  return allKeys.slice(start, end + 1);
}

/**
 * 右键按下时的新选择集合。
 * 点在已选中的行上不动集合（右键菜单要作用在整批上）；点在别处则收敛为这一行。
 */
export function selectionAfterContextMenu(keys: readonly string[], key: string): string[] {
  return keys.includes(key) ? [...keys] : [key];
}

/** 右键目标能否作为粘贴目的地：只有具体目录可以，虚拟根/空不是目录。 */
export function contextPasteTarget(folderId: number | null): number | null {
  return folderId === null ? null : folderId;
}

/** 面向界面的计数文案：单项就用原词，多项显式带数量。 */
export function countLabel(base: string, count: number): string {
  return count > 1 ? `${base} ${count} 项` : base;
}

/** 粘贴菜单文案：空白区说"当前目录"，落在具体目录上说目录名。 */
export function pasteLabel(targetName: string | null, count: number): string {
  const head = targetName === null ? '粘贴到当前目录' : `粘贴到「${targetName}」`;
  return count > 0 ? `${head}（${count} 项）` : head;
}

/** 批次里"真的离开源目录"的条目，只有这两个状态算成功 */
const LEFT_SOURCE = new Set(['moved', 'deduped']);

export type MovedFromSource = { folderIds: number[]; refIds: number[] };

 
export function movedFromResult(result: { action: 'copy' | 'cut'; items: Array<{ kind: 'folder' | 'ref'; source_id: number; status: string }> }): MovedFromSource {
  if (result.action !== 'cut') return { folderIds: [], refIds: [] };
  const folderIds: number[] = [];
  const refIds: number[] = [];
  for (const item of result.items) {
    if (!LEFT_SOURCE.has(item.status)) continue;
    if (item.kind === 'folder') folderIds.push(Number(item.source_id));
    else refIds.push(Number(item.source_id));
  }
  return { folderIds, refIds };
}

/**
 * 剪贴成功后修剪选择集。
 *
 * 除了直接命中的条目，凡是"位于已移走目录之下"的后代也要去掉——
 * 父目录被搬走后子项在源位置已经不存在，留着就是幽灵选择。
 * 未移动的条目（折叠、分页、目标重复被跳过）一律保留。
 */
export function pruneSelection(input: {
  selected: readonly string[];
  removedFolderIds: readonly number[];
  removedRefIds: readonly number[];
  parentOfFolder: (folderId: number) => number | null;
  folderOfRef: (refId: number) => number | null;
}): string[] {
  const removedFolders = new Set(input.removedFolderIds);
  const removedRefs = new Set(input.removedRefIds);
  if (!removedFolders.size && !removedRefs.size) return [...input.selected];

  const underRemovedFolder = (folderId: number | null): boolean => {
    let cursor = folderId;
    const seen = new Set<number>();
    while (cursor !== null && !seen.has(cursor) && seen.size < 256) {
      if (removedFolders.has(cursor)) return true;
      seen.add(cursor);
      cursor = input.parentOfFolder(cursor);
    }
    return false;
  };

  return input.selected.filter((key) => {
    if (key.startsWith('folder:')) return !underRemovedFolder(Number(key.slice('folder:'.length)));
    if (key.startsWith('ref:')) {
      const refId = Number(key.slice('ref:'.length));
      return !removedRefs.has(refId) && !underRemovedFolder(input.folderOfRef(refId));
    }
    return true;
  });
}
