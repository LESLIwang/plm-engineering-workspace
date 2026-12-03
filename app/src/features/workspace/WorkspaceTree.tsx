import { Fragment, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Folder, FolderOpen, LoaderCircle } from 'lucide-react';
import { useTreeKeyboard } from './useWorkspaceTree';
import type { Selection, TreeRow } from './types';

 
export type WorkspaceTreeProps = {
  rows: TreeRow[];
  selection: Selection;
  rootCount: number;
  onSelect: (folderId: number | null) => void;
  onToggle: (folderId: number) => void;
  loadingOf: (folderId: number | null) => boolean;
  errorOf: (folderId: number | null) => string | null;
  onRetry: (folderId: number | null) => void;
  remaining: (folderId: number | null) => number;
  onLoadMore: (folderId: number | null) => void;
  /** 目录右键：只提供目录级动作（如粘到此处），不参与中间列表的多选 */
  onContextMenu?: (folderId: number, event: ReactMouseEvent) => void;
};

export function WorkspaceTree({
  rows, selection, rootCount, onSelect, onToggle, loadingOf, errorOf, onRetry, remaining, onLoadMore, onContextMenu,
}: WorkspaceTreeProps) {
  const selectedFolderId = selection.kind === 'folder' ? selection.folderId : selection.kind === 'root' ? null : null;
  const keyboard = useTreeKeyboard(rows, onSelect, onToggle);
  // Place a parent's page control after all currently visible descendants, not before them.
  const controlsAfter = new Map<number, ReactNode[]>();
  rows.forEach((row, index) => {
    const left = remaining(row.folderId);
    if (!row.expanded || left <= 0) return;
    let end = index;
    while (end + 1 < rows.length && rows[end + 1].depth > row.depth) end += 1;
    const controls = controlsAfter.get(end) ?? [];
    controls.unshift(<div key={`more:${row.folderId ?? 'root'}`} style={{ paddingLeft: (row.depth + 1) * 14 }} role="none">
      <button type="button" className="link-button" disabled={loadingOf(row.folderId)}
        onClick={() => onLoadMore(row.folderId)} aria-label={`加载更多 ${row.name} 目录（还有 ${left} 个）`}>
        {loadingOf(row.folderId) ? '正在读取…' : `加载更多（还有 ${left} 个）`}
      </button>
    </div>);
    controlsAfter.set(end, controls);
  });

  return <div
    className="wb-folder-tree"
    role="tree"
    aria-label="目录树"
    onKeyDown={keyboard.onKeyDown}
    ref={keyboard.columnRef}
  >
    {rows.map((row, index) => {
      const key = row.folderId === null ? 'root' : String(row.folderId);
      const selected = selectedFolderId === row.folderId && (selection.kind === 'root' || selection.kind === 'folder');
      const loading = loadingOf(row.folderId);
      const error = errorOf(row.folderId);
      const focusable = keyboard.focusKey === key;
      return <Fragment key={key}><div
        ref={(element) => {
          if (element) keyboard.refs.current.set(key, element);
          else keyboard.refs.current.delete(key);
        }}
        className="wb-folder-row"
        role="treeitem"
        aria-level={row.depth + 1}
        aria-selected={selected}
        aria-expanded={row.hasChildren || row.folderId === null ? row.expanded : undefined}
        aria-busy={loading || undefined}
        tabIndex={focusable ? 0 : -1}
        style={{ '--wb-depth': row.depth } as CSSProperties}
        onClick={() => {
          keyboard.setFocusKey(key);
          onSelect(row.folderId);
        }}
        onFocus={() => keyboard.setFocusKey(key)}
        onContextMenu={(event) => {
           
          if (row.folderId === null || !onContextMenu) return;
          onContextMenu(row.folderId, event);
        }}
        onDoubleClick={() => {
          // 双击目录 = 进入：选中并展开，不额外发请求（展开本身才取子目录）
          onSelect(row.folderId);
          if (row.folderId !== null && row.hasChildren && !row.expanded) onToggle(row.folderId);
        }}
      >
        {row.hasChildren || row.folderId === null
          ? <button
            type="button"
            className="wb-tree-toggle"
            tabIndex={-1}
            aria-label={`${row.expanded ? '收起' : '展开'} ${row.name}`}
            onClick={(event) => {
              event.stopPropagation();
              if (row.folderId === null) return;
              onToggle(row.folderId);
            }}
          >
            {row.expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
          : <span className="wb-tree-spacer" aria-hidden />}

        {row.expanded && row.hasChildren ? <FolderOpen size={14} aria-hidden /> : <Folder size={14} aria-hidden />}
        <span className="wb-folder-name" title={row.name}>{row.name}</span>
        {row.folderId === null && rootCount > 0 && <span className="wb-folder-count" title="顶层可见目录数">{rootCount}</span>}
        {loading && <LoaderCircle className="spin" size={11} aria-label="正在读取" />}
        {error && <button
          type="button"
          className="wb-tree-retry"
          onClick={(event) => { event.stopPropagation(); onRetry(row.folderId); }}
          title={error}
        >重试</button>}
      </div>{controlsAfter.get(index)}</Fragment>;
    })}
    {errorOf(null) && <div className="wb-tree-diagnostics" role="status">
      <strong>目录读取失败</strong>
      <p>{errorOf(null)}</p>
      <button type="button" className="link-button" onClick={() => onRetry(null)}>重新读取</button>
    </div>}
  </div>;
}
