import { useAuth } from '../auth';
import { mayOpenWorkspaceRoute } from '../../shared/library-policy';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { canonicalRoute, tabForRoute, titleForPath } from './tab-routes';
import { TAB_ACTIVATED_EVENT } from '../features/release/events';

export type TabKind = 'home' | 'library' | 'materials' | 'object' | 'search' | 'page' | 'reqs' | 'workspace-settings' | 'data-center';

export type Tab = {
  /** 单例标签用 kind，对象标签用 kind:id，普通页面用 route */
  id: string;
  kind: TabKind;
  title: string;
  /** 页面组件消费的路由串，如 /materials?id=1 */
  route: string;
  /** 再次从业务入口指定某个物料版本时重新定位；单击已有页签只恢复其现场。 */
  openSequence?: number;
  closable: boolean;
};

type TabState = {
  tabs: Tab[];
  activeId: string;
  open: (tab: Omit<Tab, 'id'> & { id?: string }) => void;
  close: (id: string) => void;
  activate: (id: string) => void;
  closeAll: () => void;
};

const TabContext = createContext<TabState | null>(null);

const STORAGE_KEY = 'plm.tabs.v1';

/**
 * 页签身份（FIX3）：旧物料库/台账地址与物料库是同一个页签。
 * 只改 id，不改 route —— 带旧编号的说明仍要在同一页签里显示。
 */
function idOfTab(tab: { kind: string; route: string }): string {
  if (tab.kind === 'page' || tab.kind === 'materials') return `page:${canonicalRoute(tab.route).split('?')[0]}`;
  if (tab.kind === 'object') return `object:${tab.route}`;
  return tab.kind;
}

function defaultTab(): Tab {
  return { id: 'home', kind: 'home', title: 'Home', route: '/home', closable: false };
}

/**
 * 页签归属身份：只认账号 id（旧归档格式是 `id:epoch`，取前缀）。
 * 用 epoch 一起比会在 F5 后（epoch 归零）把同一账号的页签误判成别人而丢掉。
 */
function sameIdentity(stored: string | undefined, current: string | undefined): boolean {
  if (!stored || !current) return true;
  return stored.split(':')[0] === current.split(':')[0];
}

function loadSavedTabs(identity?: string): { tabs: Tab[]; activeId: string } {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return { tabs: [defaultTab()], activeId: 'home' };
    const parsed = JSON.parse(raw) as { tabs: Tab[]; activeId: string; identity?: string };
    /**
     * 补修2 · 第 3 条：页签按**身份**存档。
     * 同一页签换了账号（或同一 tab 重新加载成另一个账号）时，旧岗位的页签一律不恢复，
     * 避免"页面已经是管理员，页签还是工程师的物料文件夹"。
     * 同一账号 F5：身份相等，原样恢复（补修3）。
     */
    if (!sameIdentity(parsed.identity, identity)) {
      return { tabs: [defaultTab()], activeId: 'home' };
    }
    if (!Array.isArray(parsed.tabs) || !parsed.tabs.length) return { tabs: [defaultTab()], activeId: 'home' };
    /**
     * 恢复的页签做三件事：
     *  1. 旧的 `materials` 类型归一成普通页面（同一物料库）；
     *  2. 按规范 id **去重**——旧版本可能已经把同名「物料库」堆了两三个；
     *  3. 标题按当前规则重算（旧的「物料库（新）」不再残留）。
     */
    const deduped = new Map<string, Tab>();
    for (const tab of parsed.tabs) {
      const normalized: Tab = tab.kind === 'materials'
        ? { ...tab, kind: 'page', title: '物料库', closable: true }
        : tab;
      const withClosable = normalized.kind === 'library' ? { ...normalized, closable: true } : normalized;
      const id = idOfTab(withClosable);
      const title = withClosable.kind === 'page' ? titleForPath(withClosable.route) ?? withClosable.title : withClosable.title;
      // 后出现的覆盖先出现的：保留最新 route（例如从 /materials 又回到 /material-v2）
      deduped.set(id, { ...withClosable, id, title });
    }
    const tabs = [...deduped.values()];
    const activeId = tabs.some((tab) => tab.id === parsed.activeId) ? parsed.activeId : tabs[0]!.id;
    return { tabs, activeId };
  } catch {
    return { tabs: [defaultTab()], activeId: 'home' };
  }
}

function loadTabs(identity?: string, roleCode?: string): { tabs: Tab[]; activeId: string } {
  const saved = loadSavedTabs(identity);
  saved.tabs = saved.tabs.filter(t => mayOpenWorkspaceRoute(roleCode,t.route));
  if (!saved.tabs.length) saved.tabs.push(defaultTab());
  if (!saved.tabs.some(t => t.id === saved.activeId)) saved.activeId = saved.tabs[0]!.id;
  const route = window.location.hash.replace(/^#/, '');
  if (!route.startsWith('/') || !mayOpenWorkspaceRoute(roleCode,route)) return saved;
  const tab = tabForRoute(route);
  const id = idOfTab(tab);
  /**
   * F5 后按地址补回当前页：已有同 id 页签时**原地替换**，不要挪到队尾，
   * 否则刷新一次页签顺序就变一次。
   */
  const exists = saved.tabs.some((item) => item.id === id);
  return {
    tabs: exists
      ? saved.tabs.map((item) => (item.id === id ? { ...tab, id } : item))
      : [...saved.tabs, { ...tab, id }],
    activeId: id,
  };
}

/** 标签页：中间工作区像浏览器一样开多个页面，切换保留各自状态 */
export function TabProvider({ children, identity }: { children: ReactNode; identity: string }) {
  const {user} = useAuth();
  const roleCode = user?.roleCode;
  const initial = useMemo(() => loadTabs(identity,roleCode), [identity,roleCode]);
  const [tabs, setTabs] = useState<Tab[]>(initial.tabs);
  const [activeId, setActiveId] = useState(initial.activeId);

  /**
   * 补修1：站内页签被激活时广播一次。
   *
   * 页签内容常驻（非活动页只是 display:none），切回来时**不会重新挂载**，
   * 也就不会自动重读。发布/退回可能发生在别的电脑上，本机没有跨页签标记，
   * 只能靠"切回这个页签"这个动作让各页按当前账号再读一次服务端状态。
   */
  const activatedOnce = useRef(false);
  useEffect(() => {
    if (!activatedOnce.current) { activatedOnce.current = true; return; }
    try {
      window.dispatchEvent(new CustomEvent(TAB_ACTIVATED_EVENT));
    } catch {
      /* 非浏览器环境忽略 */
    }
  }, [activeId]);

  useEffect(() => {
    // 归档写**账号 id**（不含 epoch）：F5 后 epoch 归零不影响"同一个人"的判断
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ identity, tabs, activeId }));
    const active = tabs.find((tab) => tab.id === activeId);
    if (active && window.location.hash.replace(/^#/, '') !== active.route) {
      window.history.replaceState(null, '', `#${active.route}`);
    }
  }, [tabs, activeId]);

  const open = useCallback((input: Omit<Tab, 'id'> & { id?: string }) => {
    if (!mayOpenWorkspaceRoute(roleCode,input.route)) input = defaultTab();
    const id = input.id ?? idOfTab(input);
    setTabs((current) => {
      const exists = current.find((tab) => tab.id === id);
      if (exists) {
        const next = { ...exists, ...input, id };
        if (input.route.startsWith('/material/') && new URLSearchParams(input.route.split('?')[1]).has('revision')) {
          next.openSequence = (exists.openSequence ?? 0) + 1;
        }
        return current.map((tab) => (tab.id === id ? next : tab));
      }
      return [...current, { ...input, id }];
    });
    setActiveId(id);
  }, [roleCode]);

  useEffect(() => {
    const followHash = () => {
      const route = window.location.hash.replace(/^#/, '');
      if (route.startsWith('/')) open(tabForRoute(route));
    };
    window.addEventListener('hashchange', followHash);
    return () => window.removeEventListener('hashchange', followHash);
  }, [open]);

  const close = useCallback((id: string) => {
    setTabs((current) => {
      const index = current.findIndex((tab) => tab.id === id);
      if (index < 0) return current;
      const target = current[index];
      if (!target.closable) return current;
      const next = current.filter((tab) => tab.id !== id);
      setActiveId((active) => (active === id ? (next[Math.max(0, index - 1)]?.id ?? next[0]?.id ?? 'home') : active));
      return next;
    });
  }, []);

  const activate = useCallback((id: string) => setActiveId(id), []);
  const closeAll = useCallback(() => {
    setTabs([defaultTab()]);
    setActiveId('home');
  }, []);

  return <TabContext.Provider value={{ tabs, activeId, open, close, activate, closeAll }}>{children}</TabContext.Provider>;
}

export function useTabs() {
  const value = useContext(TabContext);
  if (!value) throw new Error('useTabs 必须在 TabProvider 内使用');
  return value;
}

export function TabBar() {
  const { tabs, activeId, activate, close } = useTabs();
  return <div className="tab-bar" role="tablist" aria-label="打开的工作标签">
    {tabs.map((tab) => (
      <div key={tab.id} className={`tab ${tab.id === activeId ? 'active' : ''}`} role="tab" aria-selected={tab.id === activeId}>
        <button type="button" className="tab-title" onClick={() => activate(tab.id)} title={tab.title}>{tab.title}</button>
        {tab.closable && (
          <button type="button" className="tab-close" aria-label={`关闭 ${tab.title}`} onClick={() => close(tab.id)}>
            <X size={12} />
          </button>
        )}
      </div>
    ))}
  </div>;
}
