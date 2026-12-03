/**
 * 提示条的队列规则（纯函数，便于单测；组件只负责计时与渲染）。
 *
 * 目标：同屏最多 3 条；重复提示合并计数而不是再叠一条；失败优先占可见位，
 * 保证出错立刻被看到；超出的排队并给出可见计数，不静默丢弃。
 */

export type ToastTone = 'success' | 'error';
export type ToastMessage = { id: number; message: string; tone: ToastTone; count: number };

/** 同屏最多可见条数。 */
export const TOAST_VISIBLE = 3;
/** 成功提示存活时长；失败提示不自动消退，由用户关闭。 */
export const TOAST_TTL = 2200;

 
export function toastLifetime(tone: ToastTone): number | null {
  return tone === 'error' ? null : TOAST_TTL;
}

/**
 * 合并一条新提示。
 * 同一语气 + 同一文本视为同一条：计数 +1、保留原位置与 id，并返回它以便刷新倒计时。
 */
export function mergeToast(current: readonly ToastMessage[], incoming: { id: number; message: string; tone: ToastTone }): { list: ToastMessage[]; target: ToastMessage } {
  const index = current.findIndex((item) => item.tone === incoming.tone && item.message === incoming.message);
  if (index >= 0) {
    const merged: ToastMessage = { ...current[index], count: current[index].count + 1 };
    const list = current.map((item, position) => (position === index ? merged : item));
    return { list, target: merged };
  }
  const created: ToastMessage = { ...incoming, count: 1 };
  return { list: [...current, created], target: created };
}

/** 可见顺序：失败在前（同类保持先后），再按最多 3 条截断；其余排队。 */
export function orderToasts(current: readonly ToastMessage[]): { visible: ToastMessage[]; queued: number } {
  const ordered = [...current].sort((a, b) => (a.tone === b.tone ? 0 : a.tone === 'error' ? -1 : 1));
  const visible = ordered.slice(0, TOAST_VISIBLE);
  return { visible, queued: Math.max(0, ordered.length - visible.length) };
}
