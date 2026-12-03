import { useEffect } from 'react';

/**
 * 可撤销动作的下方撤销条：与顶部 Toast 分工，不抢结果提示的位置。
 * 8 秒后自动收起；撤销与关闭都是明确按钮，不拦截页面其他操作。
 */
export function UndoBar({ open, message, onUndo, onClose }: {
  open: boolean;
  message: string;
  onUndo: () => void;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(onClose, 8000);
    return () => window.clearTimeout(timer);
  }, [open, onClose]);

  if (!open) return null;
  return <div className="undo-bar" role="status" aria-live="polite">
    <span className="undo-bar-message">{message}</span>
    <button type="button" className="undo-bar-action" onClick={onUndo}>撤销</button>
    <button type="button" className="undo-bar-close" aria-label="关闭撤销条" onClick={onClose}>×</button>
  </div>;
}
