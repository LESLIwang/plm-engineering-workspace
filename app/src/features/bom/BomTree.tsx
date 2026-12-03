import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, TriangleAlert } from 'lucide-react';
import type { BomLine } from '../../../shared/types';
import { WorkspaceState } from '../../components/workspaces';
import {
  buildBomTree,
  defaultExpandedIds,
  edgeVisibleRowId,
  firstChildId,
  flattenVisibleTree,
  nextVisibleRowId,
  parentTreeId,
} from './treeUtils';
import '../../workspaces.css';

 
export type BomTreeProps = {
  /** 当前视图的行数据：工作区传 lines，快照传 snapshotLines */
  lines: BomLine[];
  selectedId: number | null;
  onSelect: (id: number) => void;
  /** 受控展开集合；传入时完全由调用方维护 */
  expandedIds?: ReadonlySet<number>;
  onToggle?: (id: number) => void;
  /** 未受控时的初始展开层数 */
  defaultExpandDepth?: number;
  /** 异常数据诊断信息，默认展示 */
  showDiagnostics?: boolean;
  emptyTitle?: string;
  emptyHint?: string;
  className?: string;
  /** 树顶部的说明或计数，例如“共 42 行” */
  header?: ReactNode;
};

export function BomTree({
  lines, selectedId, onSelect, expandedIds, onToggle, defaultExpandDepth = 2,
  showDiagnostics = true, emptyTitle = '清单还没有行', emptyHint = '草稿工作区可以新增行；若已发布，请切换到发布快照查看。',
  className = '', header,
}: BomTreeProps) {
  const model = useMemo(() => buildBomTree(lines), [lines]);
  const controlled = expandedIds !== undefined;
  const [internalExpanded, setInternalExpanded] = useState<Set<number>>(() => new Set());
  const initialized = useRef(false);
  const rowRefs = useRef(new Map<number, HTMLDivElement>());

  useEffect(() => {
    if (initialized.current || model.index.size === 0) return;
    initialized.current = true;
    if (!controlled) setInternalExpanded(defaultExpandedIds(model, defaultExpandDepth));
  }, [model, controlled, defaultExpandDepth]);

  const expanded = controlled ? expandedIds : internalExpanded;
  const rows = useMemo(() => flattenVisibleTree(model, expanded), [model, expanded]);

  function toggle(id: number) {
    if (controlled) { onToggle?.(id); return; }
    setInternalExpanded(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
    onToggle?.(id);
  }

  function focusRow(id: number | null) {
    if (id === null) return;
    if (id !== selectedId) onSelect(id);
    window.requestAnimationFrame(() => rowRefs.current.get(id)?.focus());
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!rows.length) return;
    const node = selectedId === null ? null : model.index.get(selectedId);
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        focusRow(nextVisibleRowId(rows, selectedId, 1));
        break;
      case 'ArrowUp':
        event.preventDefault();
        focusRow(nextVisibleRowId(rows, selectedId, -1));
        break;
      case 'Home':
        event.preventDefault();
        focusRow(edgeVisibleRowId(rows, 'first'));
        break;
      case 'End':
        event.preventDefault();
        focusRow(edgeVisibleRowId(rows, 'last'));
        break;
      case 'ArrowRight': {
        if (selectedId === null || !node) return;
        event.preventDefault();
        if (node.hasChildren && !expanded.has(selectedId)) toggle(selectedId);
        else if (node.hasChildren) focusRow(firstChildId(model, selectedId));
        break;
      }
      case 'ArrowLeft': {
        if (selectedId === null) return;
        event.preventDefault();
        if (node?.hasChildren && expanded.has(selectedId)) toggle(selectedId);
        else focusRow(parentTreeId(model, selectedId));
        break;
      }
      case 'Enter':
      case ' ':
        if (selectedId === null) return;
        event.preventDefault();
        if (node?.hasChildren) toggle(selectedId);
        break;
      default:
        break;
    }
  }

  if (!rows.length) {
    return <div className={`wb-tree-wrap ${className}`}>
      <WorkspaceState kind="empty" compact title={emptyTitle} description={emptyHint} />
    </div>;
  }

  return <div className={`wb-tree-wrap ${className}`}>
    {header && <div className="wb-tree-header">{header}</div>}
    <div className="wb-tree" role="tree" aria-label="清单结构树" onKeyDown={handleKeyDown}>
      {rows.map(({ node, depth }) => {
        const line = node.line;
        const selected = line.id === selectedId;
        const isExpanded = expanded.has(line.id);
        const tabbable = selected || (selectedId === null && rows[0].node.line.id === line.id);
        return <div
          key={line.id}
          ref={element => {
            if (element) rowRefs.current.set(line.id, element);
            else rowRefs.current.delete(line.id);
          }}
          className="wb-tree-row"
          role="treeitem"
          aria-level={depth}
          aria-selected={selected}
          aria-expanded={node.hasChildren ? isExpanded : undefined}
          tabIndex={tabbable ? 0 : -1}
          style={{ '--wb-depth': Math.max(0, depth - 1) } as CSSProperties}
          onClick={() => onSelect(line.id)}
        >
          {node.hasChildren
            ? <button
              type="button"
              className="wb-tree-toggle"
              tabIndex={-1}
              aria-label={`${isExpanded ? '收起' : '展开'} ${line.fmNo || line.materialName || `行 ${line.id}`}`}
              onClick={event => { event.stopPropagation(); toggle(line.id); }}
            >
              {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>
            : <span className="wb-tree-spacer" aria-hidden />}
          <span className="wb-tree-main">
            <span className="wb-tree-primary">
              <span>{line.fmNo || `物料 ${line.materialId}`}</span>
              {line.specialFlag && <span className="wb-tree-flag">特采</span>}
            </span>
            <span className="wb-tree-secondary">
              <span>{line.materialName || '未命名物料'}</span>
              {line.reference && <span>位号 {line.reference}</span>}
              {node.hasChildren && <span>{node.children.length} 个子项</span>}
            </span>
          </span>
          <span className="wb-tree-meta">
            <span className="mono">{line.materialNumber || '无料号'}</span>
            <span>{line.qty} {line.unit}</span>
          </span>
        </div>;
      })}
    </div>
    {showDiagnostics && model.diagnostics.length > 0 && <div className="wb-tree-diagnostics" role="status">
      <strong><TriangleAlert size={12} />结构数据需要处理</strong>
      {model.diagnostics.map(item => <p key={`${item.code}-${item.lineIds.join('-')}`}>{item.message}</p>)}
    </div>}
  </div>;
}
