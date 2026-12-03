import { useMemo, useRef, type CSSProperties, type KeyboardEvent } from 'react';
import { ChevronDown, ChevronRight, Folder, FolderOpen, FolderPlus, Pencil, Trash2 } from 'lucide-react';
import { flattenFolderTree } from './homeUtils';
import { HOME_ROOT_ID, type HomeFolderNode, type HomeFolderTree } from './homeTypes';
import '../../workspaces.css';

 
export type FolderTreeProps = {
  tree: HomeFolderTree;
  /** 当前目录的数据库 id；null 表示虚拟根 */
  selectedId: number | null;
  expandedIds: ReadonlySet<number>;
  onSelect: (id: number | null) => void;
  onToggle: (id: number) => void;
  onCreate?: (parentId: number | null) => void;
  onRename?: (node: HomeFolderNode) => void;
  onDelete?: (node: HomeFolderNode) => void;
  /** 正在提交的目录，用于禁用重复点击 */
  pendingId?: number | null;
  className?: string;
  ariaLabel?: string;
};

export function FolderTree({
  tree, selectedId, expandedIds, onSelect, onToggle,
  onCreate, onRename, onDelete, pendingId = null, className = '', ariaLabel = '资料库目录',
}: FolderTreeProps) {
  const rows = useMemo(() => flattenFolderTree(tree, expandedIds), [tree, expandedIds]);
  const rowRefs = useRef(new Map<number, HTMLDivElement>());

  function focusRow(id: number | null) {
    const key = id ?? HOME_ROOT_ID;
    onSelect(id);
    window.requestAnimationFrame(() => rowRefs.current.get(key)?.focus());
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!rows.length) return;
    const currentId = selectedId ?? HOME_ROOT_ID;
    const index = rows.findIndex(row => row.node.id === currentId);
    const node = rows[index]?.node;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        if (index >= 0 && index < rows.length - 1) focusRow(rows[index + 1].node.id === HOME_ROOT_ID ? null : rows[index + 1].node.id);
        break;
      case 'ArrowUp':
        event.preventDefault();
        if (index > 0) focusRow(rows[index - 1].node.id === HOME_ROOT_ID ? null : rows[index - 1].node.id);
        break;
      case 'Home':
        event.preventDefault();
        focusRow(null);
        break;
      case 'End':
        event.preventDefault();
        focusRow(rows[rows.length - 1].node.id === HOME_ROOT_ID ? null : rows[rows.length - 1].node.id);
        break;
      case 'ArrowRight':
        if (!node) return;
        event.preventDefault();
        if (node.children.length && !(node.isRoot || expandedIds.has(node.id))) onToggle(node.id);
        else if (node.children.length) focusRow(node.children[0].id);
        break;
      case 'ArrowLeft':
        if (!node) return;
        event.preventDefault();
        if (node.children.length && !node.isRoot && expandedIds.has(node.id)) onToggle(node.id);
        else if (!node.isRoot && node.parentId !== null) focusRow(node.parentId);
        else if (!node.isRoot) focusRow(null);
        break;
      default:
        break;
    }
  }

  return <div className={`wb-folder-tree ${className}`} role="tree" aria-label={ariaLabel} onKeyDown={handleKeyDown}>
    {rows.map(({ node, depth }) => {
      const isRoot = node.isRoot;
      const selected = isRoot ? selectedId === null : selectedId === node.id;
      const expanded = isRoot || expandedIds.has(node.id);
      const hasChildren = node.children.length > 0;
      const pending = pendingId !== null && pendingId === node.id;
      return <div
        key={node.id}
        ref={element => {
          if (element) rowRefs.current.set(node.id, element);
          else rowRefs.current.delete(node.id);
        }}
        className="wb-folder-row"
        role="treeitem"
        aria-level={depth + 1}
        aria-current={selected}
        aria-expanded={hasChildren ? expanded : undefined}
        aria-busy={pending || undefined}
        tabIndex={selected || (selectedId === null && isRoot) ? 0 : -1}
        style={{ '--wb-depth': depth } as CSSProperties}
        onClick={() => onSelect(isRoot ? null : node.id)}
      >
        {hasChildren
          ? <button
            type="button"
            className="wb-tree-toggle"
            tabIndex={-1}
            aria-label={`${expanded ? '收起' : '展开'} ${node.name}`}
            onClick={event => { event.stopPropagation(); onToggle(node.id); }}
          >
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
          : <span className="wb-tree-spacer" aria-hidden />}
        {expanded && hasChildren ? <FolderOpen size={14} aria-hidden /> : <Folder size={14} aria-hidden />}
        <span className="wb-folder-name" title={node.name}>{node.name}</span>
        {node.totalDocumentCount > 0 && <span className="wb-folder-count" title={`含子目录共 ${node.totalDocumentCount} 个文件`}>{node.totalDocumentCount}</span>}
        <span className="wb-folder-actions">
          {onCreate && <button
            type="button"
            className="wb-folder-action"
            aria-label={`在 ${node.name} 下新建文件夹`}
            title="新建子文件夹"
            tabIndex={-1}
            onClick={event => { event.stopPropagation(); onCreate(isRoot ? null : node.id); }}
          ><FolderPlus size={12} /></button>}
          {!isRoot && onRename && <button
            type="button"
            className="wb-folder-action"
            aria-label={`重命名 ${node.name}`}
            title="重命名"
            tabIndex={-1}
            onClick={event => { event.stopPropagation(); onRename(node); }}
          ><Pencil size={12} /></button>}
          {!isRoot && onDelete && <button
            type="button"
            className="wb-folder-action"
            data-tone="danger"
            aria-label={`删除 ${node.name}`}
            title="删除文件夹（仅空目录）"
            tabIndex={-1}
            onClick={event => { event.stopPropagation(); onDelete(node); }}
          ><Trash2 size={12} /></button>}
        </span>
      </div>;
    })}
    {tree.diagnostics.length > 0 && <div className="wb-tree-diagnostics" role="status">
      <strong>目录数据需要处理</strong>
      {tree.diagnostics.map(item => <p key={`${item.code}-${item.folderIds.join('-')}`}>{item.message}</p>)}
    </div>}
  </div>;
}
