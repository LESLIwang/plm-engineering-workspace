import { createContext, type ButtonHTMLAttributes, type InputHTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { AlertCircle, Check, ChevronRight, Inbox, LoaderCircle, Search, X } from 'lucide-react';
import { createPortal } from 'react-dom';
import { mergeToast, orderToasts, toastLifetime, type ToastMessage } from './toast';

export type { ToastMessage } from './toast';

export function Button({ variant = 'primary', size = 'md', loading, children, className = '', disabled, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'danger'; size?: 'sm' | 'md'; loading?: boolean }) {
  return <button className={`button button-${variant} button-${size} ${className}`} disabled={disabled || loading} {...props}>
    {loading && <LoaderCircle size={15} className="spin" />}{children}
  </button>;
}

export function IconButton({ label, children, className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; children: ReactNode }) {
  return <button className={`icon-button ${className}`} aria-label={label} title={label} {...props}>{children}</button>;
}

/**
 * 表单项容器。
 *
 * 默认用 `<label>` 包单个控件：点标题即聚焦，键盘与读屏都按原生行为走。
 * **复合字段必须传 `as="group"`**：一段里有多行输入或带「添加一行」这类按钮时，
 * 外层再是 `<label>` 就会把按钮的点击算成"激活标签"，出现「没点添加却新增一行」。
 * 分组模式用 `role="group"` + `aria-labelledby`，语义正确、点击不再串。
 */
export function Field({ label, error, hint, required, children, as = 'label' }: {
  label: string; error?: string; hint?: string; required?: boolean; children: ReactNode; as?: 'label' | 'group';
}) {
  const labelId = useId();
  const text = <span className="field-label" id={as === 'group' ? labelId : undefined}>{label}{required && <span className="required"> *</span>}</span>;
  const tail = error ? <span className="field-error"><AlertCircle size={13} />{error}</span> : hint ? <span className="field-hint">{hint}</span> : null;
  if (as === 'group') {
    return <div className="field" role="group" aria-labelledby={labelId}>{text}{children}{tail}</div>;
  }
  return <label className="field">{text}{children}{tail}</label>;
}

export function Input({ className = '', ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={`input ${className}`} {...props} />;
}
export function Textarea(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={`input textarea ${props.className ?? ''}`} {...props} />;
}
export function Select({ children, className = '', ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select className={`input select ${className}`} {...props}>{children}</select>;
}
export function Checkbox({ label, ...props }: InputHTMLAttributes<HTMLInputElement> & { label: string }) {
  return <label className="check-label"><input type="checkbox" {...props} /><span>{label}</span></label>;
}

export function SearchInput({ value, onChange, placeholder = '搜索', onSubmit }: { value: string; onChange: (value: string) => void; placeholder?: string; onSubmit?: () => void }) {
  return <div className="search-input"><Search size={16} /><input value={value} onChange={event => onChange(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') onSubmit?.(); }} placeholder={placeholder} aria-label={placeholder} />{value && <button onClick={() => onChange('')} aria-label="清空搜索"><X size={14} /></button>}</div>;
}

export function Badge({ children, tone }: { children: ReactNode; tone?: 'green' | 'orange' | 'red' | 'blue' | 'gray' | 'teal' }) {
  const value = String(children);
  const inferred = tone ?? (/(已发布|已确认|已通过|已关闭|通过|有效|在用|已生效|已处置)/.test(value) ? 'green' : /(草稿|待|评审|执行中|试产中|已宣布|已登记)/.test(value) ? 'orange' : /(驳回|废止|作废|超期|失效)/.test(value) ? 'red' : /(冻结|执行)/.test(value) ? 'blue' : 'gray');
  return <span className={`badge badge-${inferred}`}><span className="badge-dot" />{children}</span>;
}

export function PageHeader({ eyebrow, title, description, actions }: { eyebrow?: string; title: string; description?: string; actions?: ReactNode }) {
  return <header className="page-header"><div>{eyebrow && <div className="eyebrow">{eyebrow}</div>}<h1>{title}</h1>{description && <p>{description}</p>}</div>{actions && <div className="page-actions">{actions}</div>}</header>;
}

export function Toolbar({ children }: { children: ReactNode }) { return <div className="toolbar">{children}</div>; }

export type Column<T> = { key: string; title: ReactNode; render: (row: T) => ReactNode; className?: string };
export function DataTable<T>({ columns, rows, rowKey, onRowClick, empty, compact = false }: { columns: Column<T>[]; rows: T[]; rowKey: (row: T) => string | number; onRowClick?: (row: T) => void; empty?: ReactNode; compact?: boolean }) {
  return <div className="table-scroll"><table className={`data-table ${compact ? 'compact' : ''}`}><thead><tr>{columns.map(column => <th key={column.key} className={column.className}>{column.title}</th>)}</tr></thead><tbody>{rows.length ? rows.map(row => <tr key={rowKey(row)} onClick={() => onRowClick?.(row)} className={onRowClick ? 'clickable' : ''}>{columns.map(column => <td key={column.key} className={column.className}>{column.render(row)}</td>)}</tr>) : <tr><td colSpan={columns.length}>{empty ?? <EmptyState />}</td></tr>}</tbody></table></div>;
}

function useEscape(onClose: () => void, enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const listener = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', listener);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', listener); document.body.style.overflow = previous; };
  }, [onClose, enabled]);
}

 
function useFocusTrap(
  open: boolean,
  onTab: (event: ReactKeyboardEvent) => void,
  restoreFocus?: HTMLElement | null | (() => HTMLElement | null),
) {
  const ref = useRef<HTMLElement | null>(null);
  const capturedOpener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  const restoreFocusRef = useRef(restoreFocus);
  restoreFocusRef.current = restoreFocus;

  // 在提交 autoFocus 之前抓取触发控件。放到 effect 里会抓到 autoFocus 输入框，
  // 输入框卸载后就没有可恢复的目标了。
  if (open && !wasOpen.current) {
    const active = document.activeElement;
    capturedOpener.current = active instanceof HTMLElement && active !== document.body ? active : null;
  }
  wasOpen.current = open;

  useEffect(() => {
    if (!open) return;
    const focusables = collectFocusable(ref.current);
    (focusables[0] ?? ref.current)?.focus();
    return () => {
      const active = document.activeElement as HTMLElement | null;
      // 后开的弹窗已接管焦点时，旧弹窗的清理不得把它抢回工作区。
      if (active && active !== document.body && !ref.current?.contains(active)) return;

      const configured = restoreFocusRef.current;
      const preferred = typeof configured === 'function' ? configured() : configured;
      // 右键菜单/键盘菜单项在打开弹窗后通常已经卸载；回到选中行或主工作区，
      // 比把焦点丢给 BODY 更能保留操作上下文。
      const workspaceFallback = document.querySelector<HTMLElement>(
        '[data-workspace-row][aria-selected="true"]',
      ) ?? document.querySelector<HTMLElement>('.wb-home-main');
      for (const target of [preferred, capturedOpener.current, workspaceFallback]) {
        if (!target?.isConnected) continue;
        target.focus();
        if (document.activeElement === target) return;
      }
    };
  }, [open]);
  return { ref, onTab };
}

function collectFocusable(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )).filter((el) => el.offsetParent !== null);
}

/** Tab 到边界时折回，不逃出弹窗 */
function makeTabHandler(rootRef: { current: HTMLElement | null }) {
  return (event: ReactKeyboardEvent) => {
    if (event.key !== 'Tab') return;
    const focusables = collectFocusable(rootRef.current);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  };
}

export function Modal({ open, onClose, title, description, children, footer, wide = false, portal = false, closeOnMask = true, restoreFocus, feedbackObject, feedbackLayer=false }: {
  feedbackLayer?: boolean;
  feedbackObject?: string;
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  portal?: boolean;
  /** 表单类弹窗传 false：点遮罩不关闭，避免误触丢失输入。 */
  closeOnMask?: boolean;
  /** 显式来源优先；节点已消失时仍由调用方提供工作区兜底。 */
  restoreFocus?: HTMLElement | null | (() => HTMLElement | null);
}) {
  const titleId = useId();
  useEscape(onClose, open);
  const { ref, onTab } = useFocusTrap(open, () => {}, restoreFocus);
  const handleTab = makeTabHandler(ref);
  if (!open) return null;
  const body = <div className={feedbackLayer ? "overlay tf-feedback-dialog" : "overlay"} onMouseDown={event => {
    if (event.target !== event.currentTarget) return;
    // 遮罩在 mousedown 关闭；先取消该次按压的默认聚焦，避免它覆盖关闭清理中的焦点还原。
    event.preventDefault();
    if (closeOnMask) onClose();
  }}><section data-feedback-object={feedbackObject} ref={ref as React.RefObject<HTMLElement>} onKeyDown={handleTab} tabIndex={-1} className={`modal ${wide ? 'modal-wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId}><header className="modal-header"><div><h2 id={titleId}>{title}</h2>{description && <p>{description}</p>}</div><IconButton label="关闭" onClick={onClose}><X size={19} /></IconButton></header><div className="modal-body">{children}</div>{footer && <footer className="modal-footer">{footer}</footer>}</section></div>;
  /**
   * `portal`：把弹窗挂到 document.body。
   *
   * 为什么需要：行内树（Home / 资料库）里打开的发布弹窗，祖先带有布局约束，
   * `position: fixed` 会被缩成容器宽度，表格列被挤成竖排（T 的 F3）。
   * 其它弹窗保持原样，避免一次性改动全局层级。
   */
  return portal ? createPortal(body, document.body) : body;
}

export function Drawer({ open, onClose, title, subtitle, children, footer, wide = false }: { open: boolean; onClose: () => void; title: string; subtitle?: string; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const titleId = useId();
  useEscape(onClose, open);
  if (!open) return null;
  return <div className="overlay drawer-overlay" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}><aside className={`drawer ${wide ? 'drawer-wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId}><header className="drawer-header"><div><h2 id={titleId}>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><IconButton label="关闭" onClick={onClose}><X size={19} /></IconButton></header><div className="drawer-body">{children}</div>{footer && <footer className="drawer-footer">{footer}</footer>}</aside></div>;
}

export function Skeleton({ rows = 5 }: { rows?: number }) {
  return <div className="skeleton-stack" aria-label="正在加载">{Array.from({ length: rows }, (_, index) => <div className="skeleton" key={index} style={{ width: `${92 - index * 5}%` }} />)}</div>;
}
export function LoadingBlock() { return <div className="state-card"><LoaderCircle className="spin" size={22} /><h3>正在读取工作区</h3><p>数据加载中，请稍候。</p></div>; }
export function EmptyState({ title = '暂无记录', description = '当前筛选条件下没有数据。', action }: { title?: string; description?: string; action?: ReactNode }) {
  return <div className="empty-state"><Inbox size={24} /><h3>{title}</h3><p>{description}</p>{action}</div>;
}
export function ErrorState({ error, retry }: { error: Error; retry: () => void }) {
  const offline = /failed to fetch|networkerror|load failed|fetch failed/i.test(error.message);
  return (
    <div className="state-card error-state">
      <AlertCircle size={24} />
      <h3>{offline ? '连不上本地服务' : '数据加载失败'}</h3>
      <p>{offline ? '前端页面已打开，但后台数据服务没有响应。请确认「启动 PLM 工作台」窗口仍在运行，然后点重新加载。' : error.message}</p>
      <Button variant="secondary" onClick={retry}>重新加载</Button>
    </div>
  );
}

export function Tabs<T extends string>({ items, value, onChange }: { items: { value: T; label: string; count?: number }[]; value: T; onChange: (value: T) => void }) {
  return <div className="tabs" role="tablist">{items.map(item => <button key={item.value} className={value === item.value ? 'active' : ''} onClick={() => onChange(item.value)} role="tab" aria-selected={value === item.value}>{item.label}{item.count !== undefined && <span>{item.count}</span>}</button>)}</div>;
}

export function KeyValue({ label, children }: { label: string; children: ReactNode }) { return <div className="key-value"><dt>{label}</dt><dd>{children || '—'}</dd></div>; }
export function SectionTitle({ title, description, action }: { title: string; description?: string; action?: ReactNode }) { return <div className="section-title"><div><h2>{title}</h2>{description && <p>{description}</p>}</div>{action}</div>; }
export function LinkButton({ children, onClick }: { children: ReactNode; onClick: () => void }) { return <button className="link-button" onClick={onClick}>{children}<ChevronRight size={14} /></button>; }

const ToastContext = createContext<{ toast: (message: string, tone?: 'success' | 'error') => void }>({ toast: () => undefined });

export function ToastProvider({ children }: { children: ReactNode }) {
  const [messages, setMessages] = useState<ToastMessage[]>([]);
  // 队列与计时器都放在 ref：合并/排队是同步计算，StrictMode 重复渲染不会重复计数或重复计时。
  const store = useRef<ToastMessage[]>([]);
  const timers = useRef(new Map<number, number>());
  const seq = useRef(0);

  const commit = useCallback((next: ToastMessage[]) => {
    store.current = next;
    setMessages(next);
  }, []);

  const stopTimer = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timers.current.delete(id);
    }
  }, []);

  const dismiss = useCallback((id: number) => {
    stopTimer(id);
    commit(store.current.filter(item => item.id !== id));
  }, [commit, stopTimer]);

  const schedule = useCallback((item: ToastMessage) => {
    stopTimer(item.id);
    // 失败信息不自动消退：被计时器清掉等于替用户决定"不用看了"。只由用户关闭。
    const lifetime = toastLifetime(item.tone);
    if (lifetime === null) return;
    const timer = window.setTimeout(() => {
      timers.current.delete(item.id);
      commit(store.current.filter(entry => entry.id !== item.id));
    }, lifetime);
    timers.current.set(item.id, timer);
  }, [commit, stopTimer]);

  const toast = useCallback((message: string, tone: 'success' | 'error' = 'success') => {
    seq.current += 1;
    const { list, target } = mergeToast(store.current, { id: seq.current, message, tone });
    commit(list);
    schedule(target);
  }, [commit, schedule]);

  useEffect(() => {
    const pending = timers.current;
    return () => { pending.forEach(timer => window.clearTimeout(timer)); pending.clear(); };
  }, []);

  const { visible, queued } = orderToasts(messages);

  return <ToastContext.Provider value={{ toast }}>{children}
    <div className="toast-region" aria-live="polite" aria-relevant="additions text">
      {visible.map(item => <div className={`toast toast-${item.tone}`} key={item.id} role={item.tone === 'error' ? 'alert' : undefined}>
        {item.tone === 'success' ? <Check size={16} /> : <AlertCircle size={16} />}
        <span className="toast-message"><span>{item.message}</span>{item.count > 1 && <span className="toast-count" aria-label={`同一提示出现 ${item.count} 次`}>×{item.count}</span>}</span>
        <button type="button" className="toast-close" aria-label="关闭提示" onClick={() => dismiss(item.id)}><X size={14} /></button>
      </div>)}
      {queued > 0 && <div className="toast-more">另有 {queued} 条提示排队</div>}
    </div>
  </ToastContext.Provider>;
}
export const useToast = () => useContext(ToastContext);

export function ConfirmDialog({ open, title, description, confirmText = '确认', danger = false, loading, onConfirm, onClose }: { open: boolean; title: string; description: string; confirmText?: string; danger?: boolean; loading?: boolean; onConfirm: () => void; onClose: () => void }) {
  return <Modal open={open} onClose={onClose} title={title} description={description} footer={<><Button variant="secondary" onClick={onClose}>取消</Button><Button variant={danger ? 'danger' : 'primary'} loading={loading} onClick={onConfirm}>{confirmText}</Button></>}><div className="confirm-note">此操作会写入业务记录，请确认当前信息无误。</div></Modal>;
}
