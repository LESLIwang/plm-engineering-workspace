import type { BatchItem, BatchResult } from './api';
import type { ObjectType, WorkspaceScope } from './types';

/**
 * 剪贴板与快捷键（F1-B 纯逻辑）。
 *
 * 三条与"安全"直接相关的约定：
 * 1. **剪贴板只是意图**：存的是源的位置身份，不存任何权限结论。粘贴时由服务端重新判定。
 * 2. **剪切只做标记**，不提前删源；粘贴整批失败时源原封不动。
 * 3. **输入框内不接管快捷键**：在搜索框/表单里 Ctrl+C 必须是系统的复制。
 */

export type ClipboardItem =
  | { kind: 'folder'; folderId: number; name: string }
  | { kind: 'ref'; refId: number; objectType: ObjectType; objectId: number; name: string }
  /**
   * 物料库复制的是**对象引用**（UX-C1）：只记 materialId 与展示用的号/名，
   * 粘贴时只新增 ws_folder_ref，不新建物料、不改永久号/版本、不移锚点。
   */
  | { kind: 'material'; materialId: number; plmNo: string; name: string };

export type Clipboard = {
  mode: 'copy' | 'cut';
  items: ClipboardItem[];
  /** 源目录；粘贴成功后要刷新它（剪切时源与目标都要刷） */
  sourceFolderId: number | null;
  sourceScope: WorkspaceScope;
};

export function itemKey(item: ClipboardItem): string {
  if (item.kind === 'folder') return `folder:${item.folderId}`;
  if (item.kind === 'material') return `material:${item.materialId}`;
  return `ref:${item.refId}`;
}

/** 物料剪贴板：只允许复制语义，且只包含物料引用 */
export function materialClipboard(items: Array<{ materialId: number; plmNo: string; name: string }>): Clipboard {
  return {
    mode: 'copy',
    items: items.map((item) => ({ kind: 'material' as const, ...item })),
    sourceFolderId: null,
    sourceScope: 'library',
  };
}

export function hasMaterialItems(clipboard: Clipboard | null): boolean {
  return Boolean(clipboard?.items.some((item) => item.kind === 'material'));
}

/** 转成批量端点的入参：只给位置身份，不给对象身份——对象由服务端按引用解析 */
export function toBatchItems(items: readonly ClipboardItem[]): BatchItem[] {
  // 物料引用走单独的 material-refs 端点（只加引用、不动对象），不能混进位置批量端点
  return items
    .filter((item): item is Exclude<ClipboardItem, { kind: 'material' }> => item.kind !== 'material')
    .map((item) => (item.kind === 'folder' ? { folder_id: item.folderId } : { ref_id: item.refId }));
}

/**
 * 父子同时选中时只提交父层。
 *
 * 服务端也会 `deduped`（不重复处理），但前端先收敛一次有两个好处：
 * 请求更小；而且回执里不会出现一堆"被合并"的行干扰用户阅读。
 */
export function topLevelFolderIds(ids: readonly number[], parentOf: (folderId: number) => number | null): number[] {
  const selected = new Set(ids);
  return ids.filter((id) => {
    let cursor = parentOf(id);
    const seen = new Set<number>([id]);
    let guard = 0;
    while (cursor !== null) {
      if (seen.has(cursor)) return true;
      guard += 1;
      if (guard > 256) return true;
      seen.add(cursor);
      if (selected.has(cursor)) return false;
      cursor = parentOf(cursor);
    }
    return true;
  });
}

/** 快捷键只认一个组合键，避免 Ctrl+Shift+C 之类被误当成复制 */
export function shortcutOf(event: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }): 'copy' | 'cut' | 'paste' | null {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null;
  const key = event.key.toLowerCase();
  if (event.shiftKey) {
    // 保留一个显式例外：Ctrl/Cmd+Shift+V 只是"粘贴"，不另做"粘贴为副本"这种未实现语义
    return key === 'v' ? 'paste' : null;
  }
  if (key === 'c') return 'copy';
  if (key === 'x') return 'cut';
  if (key === 'v') return 'paste';
  return null;
}

/** 输入类元素内一律不接管，交给系统默认行为 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

/**
 * 一次粘贴的请求标识。
 *
 * 同一次操作重试必须沿用同一个 id，否则服务端会当成第二次写入；
 * 换目标、改名、换剪贴内容都算新操作，必须换 id。
 */
export function pasteFingerprint(input: { mode: 'copy' | 'cut'; targetFolderId: number; items: readonly ClipboardItem[]; nameMap?: Record<string, string> }): string {
  const keys = input.items.map(itemKey).sort().join(',');
  const names = Object.entries(input.nameMap ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return `${input.mode}|${input.targetFolderId}|${keys}|${JSON.stringify(names)}`;
}

/** Only confirmed moved/deduplicated sources leave a cut intent. Skipped sources remain. */
export function clipboardAfterPaste(clipboard: Clipboard, result: BatchResult): Clipboard | null {
  if (clipboard.mode === 'copy') return clipboard;
  const completed = new Set(result.items.filter((item) => item.status === 'moved' || item.status === 'deduped')
    .map((item) => `${item.kind}:${item.source_id}`));
  const items = clipboard.items.filter((item) => !completed.has(itemKey(item)));
  return items.length ? { ...clipboard, items } : null;
}

export function newRequestId(): string {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === 'function') return cryptoObject.randomUUID();
  // 兜底：没有 randomUUID 的环境用时间 + 随机数，长度仍满足服务端 ≥8 的要求
  return `paste-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 剪贴板内容是否包含该对象（用于标签页高亮"已复制/已剪切"） */
export function clipboardHasObject(clipboard: Clipboard | null, objectType: ObjectType, objectId: number): boolean {
  if (!clipboard) return false;
  return clipboard.items.some((item) => item.kind === 'ref' && item.objectType === objectType && item.objectId === objectId);
}
