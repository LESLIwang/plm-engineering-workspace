import { useId, useState, type CSSProperties, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, CircleAlert, Inbox, LoaderCircle, LockKeyhole, PanelRightClose, RefreshCw } from 'lucide-react';
import '../workspaces.css';

 

export type WorkspaceColumnsProps = {
  /** 左栏内容，通常是对象列表或筛选器 */
  left?: ReactNode;
  leftLabel?: string;
  leftWidth?: number;
  leftHeader?: ReactNode;
  leftFooter?: ReactNode;
  /** 中央自适应工作区 */
  center: ReactNode;
  /** 右栏检查器；不传则不渲染右栏 */
  inspector?: ReactNode;
  inspectorLabel?: string;
  inspectorWidth?: number;
  onCloseInspector?: () => void;
  closeInspectorLabel?: string;
  /** 隐藏左栏，用于只有结构与详情两段时 */
  hideLeft?: boolean;
  className?: string;
};

export function WorkspaceColumns({
  left, leftLabel = '对象导航', leftWidth = 260, leftHeader, leftFooter,
  center, inspector, inspectorLabel = '对象详情', inspectorWidth = 320,
  onCloseInspector, closeInspectorLabel = '收起详情', hideLeft = false, className = '',
}: WorkspaceColumnsProps) {
  const style = {
    '--wb-left-width': `${leftWidth}px`,
    '--wb-right-width': `${inspectorWidth}px`,
  } as CSSProperties;
  const layout = [hideLeft ? 'wb-workspace-no-left' : inspector ? '' : 'wb-workspace-single', className].filter(Boolean).join(' ');
  return <div className={`wb-workspace ${layout}`} style={style}>
    {!hideLeft && <aside className="wb-pane wb-pane-left" aria-label={leftLabel}>
      {leftHeader && <div className="wb-pane-head">{leftHeader}</div>}
      <div className="wb-pane-scroll">{left}</div>
      {leftFooter && <div className="wb-pane-foot">{leftFooter}</div>}
    </aside>}
    <section className="wb-pane wb-pane-center">{center}</section>
    {inspector && <aside className="wb-pane wb-pane-inspector" aria-label={inspectorLabel}>
      {onCloseInspector && <div className="wb-pane-head">
        <h2>{inspectorLabel}</h2>
        <button type="button" className="wb-inspector-close" onClick={onCloseInspector} aria-label={closeInspectorLabel}>
          <PanelRightClose size={13} />{closeInspectorLabel}
        </button>
      </div>}
      <div className="wb-pane-scroll">{inspector}</div>
    </aside>}
  </div>;
}

export type ContextToolbarProps = {
  title?: ReactNode;
  subtitle?: ReactNode;
  /** 标题右侧的轻量元信息，例如状态、行数、更新时间 */
  meta?: ReactNode;
  /** 右侧上下文动作，由调用方按当前对象与状态传入 */
  children?: ReactNode;
  className?: string;
};

export function ContextToolbar({ title, subtitle, meta, children, className = '' }: ContextToolbarProps) {
  return <div className={`wb-context-toolbar ${className}`}>
    <div className="wb-context-toolbar-main">
      {title && <div className="wb-context-toolbar-title">{title}</div>}
      {subtitle && <div className="wb-context-toolbar-subtitle">{subtitle}</div>}
      {meta && <div className="wb-context-toolbar-meta">{meta}</div>}
    </div>
    {children && <div className="wb-context-toolbar-actions">{children}</div>}
  </div>;
}

export type WorkspaceStateKind = 'loading' | 'empty' | 'error' | 'readonly';

export type WorkspaceStateProps = {
  kind: WorkspaceStateKind;
  title?: string;
  description?: string;
  /** 主要动作，例如“新建版本”“重新加载” */
  action?: ReactNode;
  onRetry?: () => void;
  retryLabel?: string;
  compact?: boolean;
};

const stateDefaults: Record<WorkspaceStateKind, { title: string; description: string }> = {
  loading: { title: '正在读取工作区', description: '数据加载中，请稍候。' },
  empty: { title: '尚未选择对象', description: '在左侧选择一个对象，属性与可用动作会显示在这里。' },
  error: { title: '数据加载失败', description: '请检查本地服务是否已启动，然后重新加载。' },
  readonly: { title: '当前为只读状态', description: '该对象已离开可编辑阶段，历史记录仍然可以查看和导出。' },
};

export function WorkspaceState({ kind, title, description, action, onRetry, retryLabel = '重新加载', compact = false }: WorkspaceStateProps) {
  const copy = stateDefaults[kind];
  return <div className={`wb-state wb-state-${kind} ${compact ? 'wb-state-compact' : ''}`} role="status">
    {kind === 'loading' ? <LoaderCircle size={compact ? 18 : 22} className="spin" aria-hidden /> : null}
    {kind === 'empty' ? <Inbox size={compact ? 18 : 22} aria-hidden /> : null}
    {kind === 'error' ? <CircleAlert size={compact ? 18 : 22} aria-hidden /> : null}
    {kind === 'readonly' ? <LockKeyhole size={compact ? 18 : 22} aria-hidden /> : null}
    <h3>{title ?? copy.title}</h3>
    <p>{description ?? copy.description}</p>
    {(action || (kind === 'error' && onRetry)) && <div className="wb-state-action">
      {kind === 'error' && onRetry && <button type="button" className="button button-secondary button-sm" onClick={onRetry}>
        <RefreshCw size={13} />{retryLabel}
      </button>}
      {action}
    </div>}
  </div>;
}

export type ObjectInspectorProps = {
  /** 小标题，例如“对象详情”“版本属性” */
  label?: string;
  title?: ReactNode;
  subtitle?: ReactNode;
  /** 状态徽标等轻量标记 */
  badges?: ReactNode;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  /** 未选中对象时显示空状态 */
  isEmpty?: boolean;
  emptyTitle?: string;
  emptyHint?: string;
  readOnly?: boolean;
  readOnlyNote?: string;
  /** 内容区，建议使用 InspectorSection 分段 */
  children?: ReactNode;
  /** 底部动作区，由调用方按状态决定内容 */
  actions?: ReactNode;
  onClose?: () => void;
  closeLabel?: string;
  className?: string;
};

export function ObjectInspector({
  label, title, subtitle, badges, loading = false, error = null, onRetry,
  isEmpty = false, emptyTitle, emptyHint, readOnly = false, readOnlyNote,
  children, actions, onClose, closeLabel = '收起详情', className = '',
}: ObjectInspectorProps) {
  const titleId = useId();
  if (loading) return <div className={`wb-inspector ${className}`} aria-busy="true">
    <InspectorSkeleton />
  </div>;
  if (error) return <div className={`wb-inspector ${className}`}>
    <WorkspaceState kind="error" compact title="对象读取失败" description={error} onRetry={onRetry} />
  </div>;
  if (isEmpty) return <div className={`wb-inspector ${className}`}>
    <WorkspaceState kind="empty" compact title={emptyTitle} description={emptyHint} />
  </div>;
  return <div className={`wb-inspector ${className}`} aria-labelledby={titleId}>
    <header className="wb-inspector-head">
      <div className="wb-inspector-label" id={titleId}>
        {label ?? '对象详情'}
        {onClose && <button type="button" className="wb-inspector-toggle" style={{ float: 'right' }} onClick={onClose} aria-label={closeLabel}>
          <ChevronRight size={12} />{closeLabel}
        </button>}
      </div>
      {title && <div className="wb-inspector-title">{title}</div>}
      {subtitle && <div className="wb-inspector-subtitle">{subtitle}</div>}
      {badges && <div className="wb-inspector-badges">{badges}</div>}
      {readOnly && <div className="wb-inspector-readonly">
        <LockKeyhole size={12} aria-hidden />
        <span>{readOnlyNote ?? '该对象已进入只读阶段，此处只展示已固化信息。'}</span>
      </div>}
    </header>
    <div className="wb-inspector-body">{children}</div>
    {actions && <div className="wb-inspector-actions">{actions}</div>}
  </div>;
}

export type InspectorSectionProps = {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  count?: number;
  /** 可折叠分段，默认展开 */
  collapsible?: boolean;
  defaultOpen?: boolean;
  empty?: string;
  isEmpty?: boolean;
  children?: ReactNode;
  className?: string;
};

export function InspectorSection({ title, description, action, count, collapsible = false, defaultOpen = true, empty, isEmpty = false, children, className = '' }: InspectorSectionProps) {
  const [open, setOpen] = useState(defaultOpen);
  const sectionId = useId();
  const expanded = collapsible ? open : true;
  return <section className={`wb-inspector-section ${className}`}>
    <div className="wb-inspector-section-head">
      <h3>
        {collapsible && <button type="button" className="wb-inspector-toggle" onClick={() => setOpen(value => !value)} aria-expanded={expanded} aria-controls={sectionId} aria-label={`${expanded ? '收起' : '展开'} ${String(title)}`}>
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>}
        {title}
        {count !== undefined && <span className="wb-inspector-section-count">{count}</span>}
      </h3>
      {action}
    </div>
    {expanded && <>
      {description && <p className="wb-inspector-section-desc">{description}</p>}
      <div id={sectionId}>
        {isEmpty ? <div className="wb-inspector-empty">{empty ?? '暂无记录。'}</div> : children}
      </div>
    </>}
  </section>;
}

function InspectorSkeleton() {
  return <div className="wb-skeleton" aria-label="正在读取对象详情">
    <span style={{ width: '48%' }} />
    <span style={{ width: '76%' }} />
    <span style={{ width: '62%' }} />
    <span style={{ width: '88%' }} />
    <span style={{ width: '54%' }} />
    <span style={{ width: '70%' }} />
  </div>;
}
