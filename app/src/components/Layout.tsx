import { materialWorkspaceRead } from '../../shared/material-workspace-read';
import { mayOpenWorkspaceRoute } from '../../shared/library-policy';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  Archive, Boxes, CalendarCheck, ChevronRight, ClipboardCheck, FileClock, FileSpreadsheet,
  Home, Layers, LayoutDashboard, Library, LogOut, Menu, PackageOpen, PackageSearch, PanelLeftClose, PanelRightClose,
  RefreshCw, Search, Settings2, ShieldCheck, Tags, UserRound, X, HardDrive,
} from 'lucide-react';
import { api, download } from '../api';
import { Button, IconButton, useToast } from './ui';
import { useAuth } from '../auth';
import { useTabs, type Tab } from './tabs';
import { AtticPanel, ATTIC_ITEMS, type AtticItem } from '../features/Attic';
import { isAdminOnlyPath } from './access';

type NavItem = { label: string; icon: any; tab: Omit<Tab, 'id'> };

/**
 * 主导航只放每天真会点的模块。
 * 用不上的（切换执行、受控发放、试产偏离）与退役中的（清单版本旧）一律收进侧栏底部的「暂存区」，
 * 见 src/features/Attic.tsx。入口挪走不等于删功能，接口与页面都还在。
 */
const navigation: Array<{ section: string; items: NavItem[] }> = [
  {
    section: '工作区',
    items: [
      { label: 'Home', icon: Home, tab: { kind: 'home', title: 'Home', route: '/home', closable: false } },
      { label: '物料库', icon: Layers, tab: { kind: 'page', title: '物料库', route: '/material-v2', closable: true } },
      { label: '资料库', icon: Archive, tab: { kind: 'library', title: '资料库', route: '/documents', closable: true } },
    ],
  },
  {
    section: '流程协同',
    items: [
      { label: '流程中心', icon: ClipboardCheck, tab: { kind: 'page', title: '流程中心', route: '/release-center', closable: true } },
    ],
  },
];

 
export function navigate(path: string) { window.location.hash = path; }

export default function Layout({ children }: { route?: string; children: ReactNode }) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [query, setQuery] = useState('');
  const [online, setOnline] = useState<boolean | null>(null);
  const [backingUp, setBackingUp] = useState(false);
  const [atticOpen, setAtticOpen] = useState(false);
  const [leftOpen, setLeftOpen] = useState(() => window.matchMedia('(min-width: 641px)').matches);
  const [rightOpen, setRightOpen] = useState(() => window.matchMedia('(min-width: 1101px)').matches);
  /** 新物料库探针：服务端默认关闭时返回 404，入口就不出现；试用模式下持续显示标识 */
  const [v2, setV2] = useState<{ trial: boolean } | null>(null);
  const navigationRef = useRef<HTMLElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const { toast } = useToast();
  const { user, logout } = useAuth();
  const { tabs, activeId, open, close } = useTabs();

  const can = (permission: string) => Boolean(user && (user.isAdmin || user.permissions.includes(permission)));
  /** 系统类页面与暂存区只给管理员：与 App.tsx 的 AdminOnlyPage 同一判据 */
  const isAdmin = Boolean(user?.isAdmin);

  /**
   * 同一浏览器换账号（补修1）：管理员退出、工程师登录时，把上一位留下的
   * 系统页/暂存页页签关掉，避免"人已经换了、旧页还开着"。
   * 判据与页面拦截同一份（components/access.ts），不按标题猜。
   */
  useEffect(() => {
    if (!user) return;
    if (user.isAdmin) return;
    for (const tab of tabs) {
      if (tab.kind === 'reqs' || isAdminOnlyPath(tab.route)) close(tab.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, user?.isAdmin]);

  useEffect(() => {
    // 只探一次：入口是否出现由服务端开关决定，前端隐藏按钮不等于关闭。
    if (!can('material.view') && !can(materialWorkspaceRead)) { setV2(null); return; }
    let alive = true;
    api.get<{ trial: boolean }>('/md/v2/ping')
      .then((data) => { if (alive) setV2({ trial: Boolean(data.trial) }); })
      .catch(() => { if (alive) setV2(null); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  const systemItems: NavItem[] = [
    ...(can('category.manage') ? [{ label: '分类与编码规则', icon: Tags, tab: { kind: 'page' as const, title: '分类与编码规则', route: '/categories', closable: true } }] : []),
    ...(isAdmin ? [{label:'下载审计',icon:ShieldCheck,tab:{kind:'page' as const,title:'下载审计',route:'/download-audit',closable:true}}] : []),
    ...(can('account.manage') ? [{ label: '账号管理', icon: ShieldCheck, tab: { kind: 'page' as const, title: '账号管理', route: '/accounts', closable: true } }] : []),
  ];
  // 数据与备份对所有登录账号可见：数据在哪、有没有备份，不该只有管理员知道
  const groups = [
    ...navigation.map((group) => ({
      ...group,
      items: group.items.filter((item) => {
        if (!mayOpenWorkspaceRoute(user?.roleCode,item.tab.route)) return false;
        if (!v2 && item.tab.route === '/material-v2') return false;
        // 待办页读的是 /mr/todos（material.view）：没有查看权的账号点进去只会 403，不放入口
        if (!can('material.view') && item.tab.route === '/release-center') return false;
        // ERP 组批读的是 /erp/*（erp.view）：没有查看权的账号不放入口
        if (!can('erp.view') && item.tab.route === '/erp-batch') return false;
        return true;
      }),
    })),
// Community edition
    ...(isAdmin ? [{ section: '管理员', items: [
      { label: '工作区设置', icon: Settings2, tab: { kind: 'workspace-settings' as const, title: '工作区设置', route: '/workspace-settings', closable: true } },
      { label: '数据中心', icon: HardDrive, tab: { kind: 'data-center' as const, title: '数据中心', route: '/data-center', closable: true } },
      { label: '数据与备份', icon: HardDrive, tab: { kind: 'page' as const, title: '数据与备份', route: '/data', closable: true } },
      ...systemItems,
    ] }] : []),
  ];

  const tabIdOf = (tab: Omit<Tab, 'id'>) => (tab.kind === 'page' ? `page:${tab.route}` : tab.kind);
  const activeTab = tabs.find((tab) => tab.id === activeId);
  const currentLabel = activeTab?.title ?? '工作区';
   
  const activePath = activeTab?.route.split('?')[0] ?? '';
  /**
   * 旧地址（含带旧编号的说明）现在都由物料库本体渲染：三栏与开关都在，
   * 不再有"说明页没有面板、开关空转"的问题（FIX3）。
   */
  const legacyToLibrary = activePath === '/materials' || activePath === '/ledger';
  /**
   * 单个物料的文件夹页（`/material/:id`）也是工作区：它本身就是三栏（物料信息 / 版本与资料 / 说明），
   * 双击物料后不应整套导航换掉，刷新也要留在同一外壳里。
   */
   
  const workspacePage = activePath === '/material-v2' || legacyToLibrary || activePath.startsWith('/material/')
    || activePath === '/release-center' || activePath === '/erp-batch'
    || activePath === '/download-audit' || activePath === '/accounts' || activePath === '/data'
    || activePath === '/workspace-settings' || activePath === '/data-center' || activePath === '/categories';
  const workspaceMode = activeTab?.kind === 'home' || activeTab?.kind === 'library' || workspacePage;

  useEffect(() => {
    const left = window.matchMedia('(min-width: 641px)');
    const right = window.matchMedia('(min-width: 1101px)');
    const onLeft = (event: MediaQueryListEvent) => setLeftOpen(event.matches);
    const onRight = (event: MediaQueryListEvent) => setRightOpen(event.matches);
    left.addEventListener('change', onLeft);
    right.addEventListener('change', onRight);
    return () => { left.removeEventListener('change', onLeft); right.removeEventListener('change', onRight); };
  }, []);

  useEffect(() => {
    if (!mobileOpen) return;
    const drawer = navigationRef.current;
    const focusable = () => Array.from(drawer?.querySelectorAll<HTMLElement>('button:not(:disabled), input, a[href]') ?? [])
      .filter((element) => element.getClientRects().length > 0);
    focusable()[0]?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setMobileOpen(false); }
      if (event.key !== 'Tab') return;
      const targets = focusable();
      const first = targets[0];
      const last = targets[targets.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('keydown', onKey, true); menuButtonRef.current?.focus(); };
  }, [mobileOpen]);

  useEffect(() => {
    fetch('/health').then((response) => setOnline(response.ok)).catch(() => setOnline(false));
  }, [activeId]);

  async function backup() {
    setBackingUp(true);
    try {
      await download('/backup', `PLM业务数据导出-${new Date().toISOString().slice(0, 10)}.xlsx`);
      toast('业务数据已导出；可恢复的完整备份请前往「数据与备份」');
    } catch (error) {
      toast(error instanceof Error ? error.message : '备份失败', 'error');
    } finally {
      setBackingUp(false);
    }
  }

  function submitSearch(event: React.FormEvent) {
    event.preventDefault();
    const keyword = query.trim();
    if (!keyword) return;
    open({ kind: 'search', title: `搜索：${keyword}`, route: `/search?q=${encodeURIComponent(keyword)}`, closable: true });
    setQuery('');
    setMobileOpen(false);
  }

  /** 从暂存区打开被收纳的模块：入口挪走了，页面本身照常可用 */
  function openAtticItem(item: AtticItem) {
    open({ kind: item.kind ?? 'page', title: item.label, route: item.route, closable: true });
    setAtticOpen(false);
    setMobileOpen(false);
  }

  return <div className={`app-shell ${collapsed && !workspaceMode ? 'sidebar-collapsed' : ''} ${workspaceMode ? 'workspace-shell' : ''} ${leftOpen ? '' : 'workspace-left-hidden'} ${rightOpen ? '' : 'workspace-right-hidden'}`}>
    {mobileOpen && <button className="mobile-scrim" onClick={() => setMobileOpen(false)} aria-label="关闭导航" />}
    <aside id="business-navigation" ref={navigationRef} className={`sidebar ${mobileOpen ? 'mobile-open' : ''}`} inert={workspaceMode && !mobileOpen} aria-label="业务导航">
      <div className="brand">
        <div className="brand-mark"><Settings2 size={19} /></div>
        <div className="brand-copy"><strong>个人 PLM 工作台</strong><span>设计侧受控数据中枢</span></div>
        <IconButton label="关闭导航" className="mobile-close" onClick={() => setMobileOpen(false)}><X size={18} /></IconButton>
      </div>

      <form className="sidebar-search" onSubmit={submitSearch}>
        <Search size={15} />
        <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索料号、名称、单号" aria-label="全局搜索" />
        <kbd>↵</kbd>
      </form>

      <nav className="navigation" aria-label="主导航">
        {groups.map((group) => <div className="nav-group" key={group.section}>
          <div className="nav-section-label">{group.section}</div>
          {group.items.map((item) => {
            const Icon = item.icon;
            const active = activeId === tabIdOf(item.tab);
            return <button
              key={item.label}
              title={collapsed ? item.label : undefined}
              className={`nav-item ${active ? 'active' : ''}`}
              onClick={() => { open(item.tab); setMobileOpen(false); }}
            >
              <Icon size={18} strokeWidth={active ? 2.1 : 1.7} />
              <span>{item.label}</span>
              {active && <ChevronRight className="nav-chevron" size={14} />}
            </button>;
          })}
        </div>)}
      </nav>

      <div className="sidebar-bottom">
        <div className="control-note"><ShieldCheck size={17} /><div><strong>受控工作区</strong><span>先冻结，后发布</span></div></div>
        {isAdmin && <button className="attic-trigger" onClick={() => { setMobileOpen(false); setAtticOpen(true); }} title="暂存区（仅管理员）：暂时用不上、用途待定的模块都收在这里">
          <PackageOpen size={15} />
          <span>暂存区</span>
          <em>{ATTIC_ITEMS.length}</em>
        </button>}
        <button className="collapse-button" onClick={() => setCollapsed((value) => !value)}><PanelLeftClose size={16} /><span>收起导航</span></button>
      </div>
    </aside>

    <AtticPanel open={atticOpen} onClose={() => setAtticOpen(false)} onOpen={openAtticItem} />

    <div className="workspace">
      <header className="topbar">
        <div className="topbar-left">
          <button ref={menuButtonRef} type="button" aria-label="打开导航" title="业务导航：物料、BOM、申请单与设置" className="icon-button mobile-menu" aria-expanded={mobileOpen} aria-controls="business-navigation" onClick={() => setMobileOpen(true)}><Menu size={19} /></button>
          {workspaceMode ? <strong className="workspace-brand"><Settings2 size={19} />PLM 工程工作区</strong>
            : <div className="breadcrumb"><span>工作区</span><ChevronRight size={13} /><strong>{currentLabel}</strong></div>}
        </div>
        {workspaceMode && activePath !== '/erp-batch' && <div className="workspace-view-actions" role="group" aria-label="工作区面板">
          <Button variant="ghost" size="sm" aria-pressed={leftOpen} onClick={() => {
            setLeftOpen((value) => !value);
            if (window.innerWidth <= 640) setRightOpen(false);
          }}><PanelLeftClose size={16} />目录树</Button>
          <Button variant="ghost" size="sm" aria-pressed={rightOpen} onClick={() => {
            setRightOpen((value) => !value);
            if (window.innerWidth <= 640) setLeftOpen(false);
          }}><PanelRightClose size={16} />属性</Button>
        </div>}
        <div className="topbar-actions">
          {v2?.trial && <span className="trial-chip" title="当前实例为隔离试用：全新合成库 + 示例分类，不代表生产数据">隔离试用</span>}
          <div className="user-chip" title={user ? `${user.displayName} · ${user.roleName}` : ''}><UserRound size={14} /><span>{user?.displayName ?? ''}</span></div>
          <div className={`connection ${online === false ? 'offline' : ''}`} title={online === false ? '无法连接本地数据服务' : '本地数据服务'}>
            <span />{online === false ? '服务未连接' : online ? '数据已连接' : '正在连接'}
          </div>
          {can('system.backup') && <Button variant="secondary" size="sm" loading={backingUp} onClick={() => void backup()}><Archive size={15} /><span className="backup-label">数据导出</span></Button>}
          <IconButton label="退出登录" onClick={() => void logout()}><LogOut size={16} /></IconButton>
        </div>
      </header>
      <main className="main-content">{children}</main>
      <footer className="workspace-footer"><span>个人 PLM 工作台 · 本地受控数据中枢</span><span><RefreshCw size={12} /> 更改结果见操作提示</span></footer>
    </div>
  </div>;
}
