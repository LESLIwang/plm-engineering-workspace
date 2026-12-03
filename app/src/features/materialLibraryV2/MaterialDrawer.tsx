import { useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { ChevronsLeftRight, RefreshCw, X } from 'lucide-react';
import MaterialInlineTree, { type MaterialFolderTarget } from '../materialFolder/MaterialInlineTree';
import PublishedBomDialog from '../materialFolder/PublishedBomDialog';
import {
  DRAWER_MAX_RATIO,
  DRAWER_MIN_WIDTH,
  clampDrawerWidth,
  defaultDrawerWidth,
  drawerCollapsesAtPointer,
  drawerWidthFromPointer,
  halfSplitDrawerWidth,
} from './materialDrawerGeometry';
import './materialDrawer.css';

export type MaterialDrawerItem = {
  materialId: number;
  materialLabel: string;
  materialNo?: string;
  /** 主列表行身份；关闭抽屉时用于把焦点还给原行。 */
  rowKey?: string;
};

type Props = {
  material: MaterialDrawerItem | null;
  onClose: () => void;
  onSelect?: (target: MaterialFolderTarget | null) => void;
  onChanged?: () => void;
  onOpenBom?: (materialId: number, revisionId: number, add: boolean) => void;
  onOpenPage?: (materialId: number, revisionId: number) => void;
  refreshToken?: number;
  ownerName?: string;
  sourceLabel: string;
  selected?: MaterialFolderTarget | null;
  restoreFocus?: () => HTMLElement | null;
};

type DragState = {
  startWidth: number;
  pointerId: number;
};

/**
 * 物料主抽屉：Home、资料库和物料库共用。
 *
 * 树内容不是本地模拟：版本、四个版本根项、研发/采购深目录和文件都由
 * MaterialInlineTree 读取现有 `/md/v2/*`。抽屉只负责宿主、选中切换、拖动和 BOM 查看。
 */
export default function MaterialDrawer({
  material,
  onClose,
  onSelect,
  onChanged,
  onOpenBom,
  onOpenPage,
  refreshToken,
  ownerName,
  sourceLabel,
  selected,
  restoreFocus,
}: Props) {
  const titleId = useId();
  const scrimRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const restoreFocusRef = useRef(restoreFocus);
  restoreFocusRef.current = restoreFocus;
  const [width, setWidth] = useState(() => defaultDrawerWidth(window.innerWidth));
  const [dragging, setDragging] = useState(false);
  const [willCollapse, setWillCollapse] = useState(false);
  const [publishedBom, setPublishedBom] = useState<{
    materialId: number;
    revisionId: number;
    label: string;
    opener: HTMLElement;
  } | null>(null);

  useEffect(() => {
    setPublishedBom(null);
  }, [material?.materialId]);

  function cancelDrag() {
    const drag = dragRef.current;
    if (!drag) return;
    setWidth(drag.startWidth);
    dragRef.current = null;
    setDragging(false);
    setWillCollapse(false);
    document.body.classList.remove('is-mdw-resizing');
  }

  function beginResize(event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || !material) return;
    event.preventDefault();
    event.stopPropagation();
    dragRef.current = { startWidth: width, pointerId: event.pointerId };
    setDragging(true);
    setWillCollapse(false);
    event.currentTarget.setPointerCapture(event.pointerId);
    document.body.classList.add('is-mdw-resizing');
  }

  function moveResize(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    const next = drawerWidthFromPointer(event.clientX, window.innerWidth);
    const collapse = drawerCollapsesAtPointer(event.clientX, window.innerWidth);
    setWillCollapse(collapse);
    setWidth(next);
  }

  function endResize(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    // 以松手点判定，不沿用上一帧 move 的缓存：恰好 82% 保持，超过才收。
    const collapse = drawerCollapsesAtPointer(event.clientX, window.innerWidth);
    dragRef.current = null;
    setDragging(false);
    setWillCollapse(false);
    document.body.classList.remove('is-mdw-resizing');
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (collapse) onClose();
  }

  function resizeWithKeyboard(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    const step = event.shiftKey ? 96 : 24;
    setWidth((current) => clampDrawerWidth(current + (event.key === 'ArrowLeft' ? step : -step), window.innerWidth));
  }

  useEffect(() => {
    if (!material) return;
    const previousBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();

    const onKey = (event: KeyboardEvent) => {
      // 预览/BOM 等更高层弹窗自己处理 Esc，不同时关闭抽屉。
      if (event.key !== 'Escape' || document.querySelector('.modal[role="dialog"]')) return;
      event.preventDefault();
      event.stopPropagation();
      if (dragRef.current) cancelDrag();
      else onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.body.style.overflow = previousBodyOverflow;
      document.body.classList.remove('is-mdw-resizing');
    };
    // width 只在拖动开始时快照，不应因 Esc 监听反复重绑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [material?.materialId, onClose]);

  useEffect(() => {
    if (!material) return;
    return () => {
      const target = restoreFocusRef.current?.();
      if (target?.isConnected) target.focus();
    };
    // 切到另一颗物料不执行关闭还原；只有抽屉关闭或卸载时回到原行。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [material?.materialId == null]);

  if (!material) return null;

  const overlay = <div className="mdw-root" data-testid="material-drawer">
    <div
      ref={scrimRef}
      className={`mdw-scrim ${dragging ? 'is-dragging' : ''}`}
      aria-hidden={!dragging}
      onPointerDown={(event) => {
        if (!dragging) return;
        event.preventDefault();
        cancelDrag();
      }}
    />
    <aside
      className={`mdw-panel ${dragging ? 'is-dragging' : ''} ${willCollapse ? 'will-collapse' : ''}`}
      style={{ width }}
      role="dialog"
      aria-labelledby={titleId}
      data-material-id={material.materialId}
    >
      <button
        ref={closeRef}
        type="button"
        className="mdw-close"
        aria-label="关闭物料抽屉"
        title="关闭（Esc）"
        onClick={onClose}
      >
        <X size={18} />
      </button>
      <button
        type="button"
        className="mdw-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整物料抽屉宽度；双击恢复左右各半；拖到左侧超过 82% 时收起"
        aria-valuemin={DRAWER_MIN_WIDTH}
        aria-valuemax={Math.round(Math.max(320, window.innerWidth) * DRAWER_MAX_RATIO)}
        aria-valuenow={width}
        title="拖动调整宽度；双击恢复 50:50"
        onPointerDown={beginResize}
        onPointerMove={moveResize}
        onPointerUp={endResize}
        onPointerCancel={(event) => {
          cancelDrag();
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
        }}
        onLostPointerCapture={() => {
          if (dragRef.current) cancelDrag();
        }}
        onDoubleClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setWidth(halfSplitDrawerWidth(window.innerWidth));
        }}
        onKeyDown={resizeWithKeyboard}
        data-testid="material-drawer-resizer"
      >
        <ChevronsLeftRight size={14} aria-hidden="true" />
      </button>

      <header className="mdw-head">
        <div className="mdw-kicker">{sourceLabel}</div>
        <h2 id={titleId}>{material.materialLabel}</h2>
        <div className="mdw-subline">
          {material.materialNo && <span className="mono">{material.materialNo}</span>}
        </div>
      </header>

      <div className="mdw-body">
        <MaterialInlineTree
          key={`drawer-tree-${material.materialId}`}
          materialId={material.materialId}
          materialLabel={material.materialLabel}
          materialNo={material.materialNo}
          selected={selected}
          onSelect={onSelect}
          onChanged={onChanged}
          onOpenPage={(revisionId) => onOpenPage?.(material.materialId, revisionId)}
          onOpenBom={onOpenBom
            ? (revisionId, add) => onOpenBom(material.materialId, revisionId, add)
            : undefined}
          onOpenPublishedBom={(revisionId, opener) => setPublishedBom({
            materialId: material.materialId,
            revisionId,
            label: material.materialNo
              ? `${material.materialNo} · ${material.materialLabel}`
              : material.materialLabel,
            opener,
          })}
          refreshToken={refreshToken}
          ownerName={ownerName}
          autoExpandAll
        />
      </div>

      {dragging && <div className="mdw-drag-hint" role="status">
        {willCollapse
          ? '左侧已超过 82%，松开后收起抽屉'
          : '拖动中：点遮罩或按 Esc 撤销本次宽度'}
      </div>}
      {!dragging && willCollapse && <div className="mdw-drag-hint" role="status">正在收起…</div>}
      {refreshToken !== undefined && <span className="mdw-sync-note"><RefreshCw size={11} />数据按服务端刷新</span>}
    </aside>

    <PublishedBomDialog
      open={publishedBom !== null}
      onClose={() => setPublishedBom(null)}
      materialId={publishedBom?.materialId ?? 0}
      revisionId={publishedBom?.revisionId ?? 0}
      parentLabel={publishedBom?.label}
      restoreFocus={publishedBom?.opener ?? restoreFocus}
    />
  </div>;

  return createPortal(overlay, document.body);
}
