/**
 * 粘贴事件诊断（UX-F2 根因取证用，常驻但无副作用）。
 *
 * 为什么值得常驻：多页签是**同时挂载、display:none 隐藏**（App.tsx）。
 * 一旦有人在隐藏页签里点到同名按钮，表象就是"粘贴全打到上一个目录"，
 * 而这从网络日志看不出来——必须同时记录"点击发生在哪个 pane""pane 是否可见"。
 *
 * **仅限隔离试用**：这里会采集 DOM 的 textContent/title（可能含目录名等用户命名内容），
 * 因此不能宣称"绝不含用户内容"。上线门槛（未完成）：生产默认关闭该诊断，
 * 并在登出时清空 `window.__plmPasteLog`。环形缓冲最多 100 条。
 */
export type PasteTrace = {
  at: string;
  trigger: 'toolbar' | 'shortcut' | 'menu' | 'inspector' | 'material-refs';
  scope: string;
  /** 当前页面根节点是否可见（隐藏页签里恒为 false） */
  pageVisible: boolean;
  /** 点击来源所在的 .tab-pane 是否隐藏（用于识别"误点隐藏页签"） */
  paneHidden: boolean | null;
  openFolderId: number | null;
  targetFolderId: number | null;
  targetName: string | null;
  activeElement: string;
};

type WindowWithLog = Window & { __plmPasteLog?: PasteTrace[] };

function describeActiveElement(): string {
  const element = document.activeElement;
  if (!element || !(element instanceof HTMLElement)) return 'none';
  const label = element.getAttribute('aria-label') || element.getAttribute('title') || element.textContent || '';
  return `${element.tagName.toLowerCase()}:${String(label).trim().slice(0, 40)}`;
}

export function tracePaste(input: Omit<PasteTrace, 'at' | 'pageVisible' | 'paneHidden' | 'activeElement'>, root: HTMLElement | null): void {
  try {
    const win = window as WindowWithLog;
    const log = win.__plmPasteLog ?? (win.__plmPasteLog = []);
    const pane = root?.closest('.tab-pane') as HTMLElement | null;
    log.push({
      at: new Date().toISOString(),
      ...input,
      pageVisible: Boolean(root && root.offsetParent !== null),
      paneHidden: pane ? pane.style.display === 'none' : null,
      activeElement: describeActiveElement(),
    });
    if (log.length > 100) log.shift();
  } catch {
    /* 诊断不得影响业务 */
  }
}
