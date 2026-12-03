import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { workspaceApi } from './api';
import { classifyError } from './errors';
import {
  breadcrumbOf,
  dropSubtree,
  emptyIndex,
  flattenTree,
  putChildren,
  remainingChildren,
  renameNode,
  resolvePanelFolder,
  setRoots,
} from './tree';
import type { FolderNode, Selection, TreeIndex, TreeRow, WorkspaceScope } from './types';

/**
 * 目录树数据（懒加载）。
 *
 * 关键点：**服务端按展示父节点分页**，所以"一页"不等于"整棵树"。
 * 展开才请求、能翻页、翻完为止；不能拿第一页当全集去算数量或做判断。
 *
 * 这里只负责读取与本地结构维护；写操作（新建/改名/删除）成功后由调用方触发
 * `refreshFolder` / `renameLocal` / `dropLocal`，避免整树重取导致展开状态丢失。
 */

type LoadKey = 'root' | number;

export type WorkspaceTreeState = {
  index: TreeIndex;
  rows: TreeRow[];
  expanded: ReadonlySet<number>;
  rootLoaded: boolean;
  aclVersion: number | null;
  loadingOf: (key: LoadKey) => boolean;
  errorOf: (key: LoadKey) => string | null;
  remaining: (parentId: number | null) => number;
  loadMore: (parentId: number | null) => void;
  toggle: (folderId: number) => void;
  expand: (folderId: number) => void;
  expandAll: (folderId: number) => void;
  ensureChildren: (folderId: number) => void;
  loadMoreChildren: (folderId: number) => void;
  refresh: (keepOpen?: number | null) => void;
  refreshFolder: (folderId: number) => void;
  renameLocal: (folderId: number, name: string) => void;
  dropLocal: (folderId: number) => void;
  breadcrumb: (folderId: number | null) => Array<{ id: number | null; name: string }>;
  /** 右栏目录节点（左树选中的"当前目录"也能取到，见 tree.resolvePanelFolder） */
  panelFolder: (selection: Selection) => FolderNode | null;
};

export function useWorkspaceTree(scope: WorkspaceScope, rootLabel: string): WorkspaceTreeState {
  const [index, setIndex] = useState<TreeIndex>(emptyIndex);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set<number>());
  const [rootLoaded, setRootLoaded] = useState(false);
  const [aclVersion, setAclVersion] = useState<number | null>(null);
  const [loading, setLoading] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const generation = useRef(0);
  const flights = useRef(new Map<string, Promise<boolean>>());
  const indexRef = useRef(index);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const refreshing = useRef(false);
   
  const parentMemory = useRef(new Map<number, number | null>());

  function replaceIndex(next: TreeIndex) {
    indexRef.current = next;
    setIndex(next);
  }

  async function loadLevel(parentId: number | null, offset = 0, append = false): Promise<boolean> {
    const key = String(parentId ?? 'root');
    const existing = flights.current.get(key);
    if (existing) return existing;
    const epoch = generation.current;
    setLoading((current) => ({ ...current, [key]: true }));
    setErrors((current) => { const next = { ...current }; delete next[key]; return next; });
    const work = (async () => {
      try {
        const page = await workspaceApi.listFolders({ scope, parentId, offset });
        if (generation.current !== epoch) return false;
        for (const item of page.items) parentMemory.current.set(item.folder_id, parentId);
        const next = parentId === null
          ? setRoots(indexRef.current, page.items, page.total, append)
          : putChildren(indexRef.current, parentId, page.items, page.total, append);
        replaceIndex(next);
        setAclVersion(page.acl_version);
        return true;
      } catch (caught) {
        if (generation.current !== epoch) return false;
        const info = classifyError(caught);
        setErrors((current) => ({ ...current, [key]: info.detail }));
        if (parentId !== null && ['auth', 'forbidden', 'missing'].includes(info.kind)) {
          replaceIndex(dropSubtree(indexRef.current, parentId));
          setExpanded((current) => new Set([...current].filter((id) => Boolean(indexRef.current.nodes[id]))));
        }
        return false;
      } finally {
        if (generation.current === epoch) {
          flights.current.delete(key);
          setLoading((current) => ({ ...current, [key]: false }));
        }
      }
    })();
    flights.current.set(key, work);
    return work;
  }

  function count(parentId: number | null) {
    return parentId === null ? indexRef.current.roots.length : indexRef.current.children[parentId]?.length ?? 0;
  }
  function remaining(parentId: number | null) {
    return parentId === null
      ? Math.max(0, indexRef.current.rootsTotal - indexRef.current.roots.length)
      : remainingChildren(indexRef.current, parentId);
  }

  async function restoreLevel(parentId: number | null, previousCount: number, epoch: number) {
    if (generation.current !== epoch || !await loadLevel(parentId)) return;
    while (generation.current === epoch && count(parentId) < previousCount && remaining(parentId) > 0) {
      const before = count(parentId);
      if (!await loadLevel(parentId, before, true) || count(parentId) <= before) break;
    }
  }

  /** Rebuild from newly authorized roots; stale responses and invisible cached nodes cannot return. */
  function refresh(keepOpen: number | null = null) {
    const previous = indexRef.current;
    // 把当前索引里的父子关系沉淀下来，供下一次重建使用
    for (const [id, node] of Object.entries(previous.nodes)) {
      parentMemory.current.set(Number(id), node.display_parent_id);
    }
    const wanted = new Set(expandedRef.current);
    if (keepOpen !== null) wanted.add(keepOpen);
    const parentOf = (id: number): number | null => (
      previous.nodes[id]?.display_parent_id ?? parentMemory.current.get(id) ?? null
    );
    for (const id of [...wanted]) {
      let cursor = parentOf(id);
      const seen = new Set<number>();
      while (cursor !== null && !seen.has(cursor)) {
        seen.add(cursor); wanted.add(cursor);
        cursor = parentOf(cursor);
      }
    }
    const epoch = ++generation.current;
    flights.current = new Map();
    refreshing.current = true;
    setRootLoaded(false);
    setLoading({}); setErrors({});
    replaceIndex(emptyIndex());
    void (async () => {
      await restoreLevel(null, previous.roots.length, epoch);
      const pending = new Set(wanted);
      while (generation.current === epoch && pending.size) {
        const visible = [...pending].filter((id) => Boolean(indexRef.current.nodes[id]));
        if (!visible.length) break;
        for (const id of visible) {
          pending.delete(id);
          await restoreLevel(id, previous.children[id]?.length ?? 0, epoch);
          if (generation.current !== epoch) return;
        }
      }
      if (generation.current !== epoch) return;
      setExpanded((current) => new Set([...current].filter((id) => Boolean(indexRef.current.nodes[id]))));
      refreshing.current = false;
      setRootLoaded(true);
    })();
  }

  useEffect(() => {
    indexRef.current = emptyIndex();
    expandedRef.current = new Set();
    setExpanded(new Set());
    refresh();
    return () => { generation.current += 1; flights.current = new Map(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);

  function ensureChildren(folderId: number) {
    if (refreshing.current || indexRef.current.children[folderId] !== undefined || !indexRef.current.nodes[folderId]) return;
    void loadLevel(folderId);
  }
  function toggle(folderId: number) {
    const next = new Set(expandedRef.current);
    if (next.has(folderId)) next.delete(folderId);
    else { next.add(folderId); ensureChildren(folderId); }
    expandedRef.current = next;
    setExpanded(next);
  }
  function expand(folderId: number) {
    const next = new Set(expandedRef.current); next.add(folderId);
    expandedRef.current = next; setExpanded(next);
    ensureChildren(folderId);
  }
  function loadMore(parentId: number | null) {
    if (refreshing.current || remaining(parentId) <= 0) return;
    void loadLevel(parentId, count(parentId), true);
  }
  function refreshFolder(folderId: number) {
    refresh(folderId);
  }

  return {
    index, rows: flattenTree(index, expanded, rootLabel, rootLoaded), expanded, rootLoaded, aclVersion,
    loadingOf: (key) => Boolean(loading[String(key)]),
    errorOf: (key) => errors[String(key)] ?? null,
    remaining, toggle, expand, expandAll: expand, ensureChildren,
    loadMore, loadMoreChildren: (id) => loadMore(id), refresh, refreshFolder,
    renameLocal: (id, name) => replaceIndex(renameNode(indexRef.current, id, name)),
    dropLocal: (id) => replaceIndex(dropSubtree(indexRef.current, id)),
    breadcrumb: (id) => breadcrumbOf(index, id, rootLabel),
    panelFolder: (selection) => resolvePanelFolder(index, selection),
  };
}
/** 目录树行渲染用的键盘导航：只维护"焦点落在哪一行"，选择仍由调用方决定 */
export function useTreeKeyboard(rows: readonly TreeRow[], onSelect: (folderId: number | null) => void, onToggle: (folderId: number) => void) {
  const refs = useRef(new Map<string, HTMLDivElement>());
  const [focusKey, setFocusKey] = useState<string>('root');
  const columnRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!rows.some((row) => keyOf(row.folderId) === focusKey)) setFocusKey('root');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows.length]);

  function keyOf(folderId: number | null) {
    return folderId === null ? 'root' : String(folderId);
  }

  function focusRow(folderId: number | null) {
    const key = keyOf(folderId);
    setFocusKey(key);
    onSelect(folderId);
    window.requestAnimationFrame(() => refs.current.get(key)?.focus());
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!rows.length) return;
    const index = rows.findIndex((row) => keyOf(row.folderId) === focusKey);
    const row = rows[index];
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        if (index >= 0 && index < rows.length - 1) focusRow(rows[index + 1].folderId);
        break;
      case 'ArrowUp':
        event.preventDefault();
        if (index > 0) focusRow(rows[index - 1].folderId);
        break;
      case 'Home':
        event.preventDefault();
        focusRow(null);
        break;
      case 'End':
        event.preventDefault();
        focusRow(rows[rows.length - 1].folderId);
        break;
      case 'ArrowRight':
        if (!row || row.folderId === null) return;
        event.preventDefault();
        if (row.hasChildren && !row.expanded) onToggle(row.folderId);
        else if (rows[index + 1] && rows[index + 1].depth > row.depth) focusRow(rows[index + 1].folderId);
        break;
      case 'ArrowLeft':
        if (!row || row.folderId === null) return;
        event.preventDefault();
        if (row.hasChildren && row.expanded) onToggle(row.folderId);
        else {
          const parentId = findParentId(rows, index);
          focusRow(parentId);
        }
        break;
      case 'Enter':
        if (!row) return;
        event.preventDefault();
        onSelect(row.folderId);
        break;
      default:
        break;
    }
  }

  return { refs, focusKey, setFocusKey, onKeyDown, columnRef };
}

function findParentId(rows: readonly TreeRow[], index: number): number | null {
  const depth = rows[index]?.depth ?? 0;
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    if (rows[cursor].depth < depth) return rows[cursor].folderId;
  }
  return null;
}
