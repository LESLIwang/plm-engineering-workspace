import TrialFeedback from './features/TrialFeedback';
import { Component, useState, type ErrorInfo, type ReactNode } from 'react';
import Layout from './components/Layout';
import { ToastProvider } from './components/ui';
import { TabProvider, TabBar, useTabs, type Tab } from './components/tabs';
import DashboardPage from './features/Dashboard';
import BomsPage from './features/Boms';
import SwitchesPage from './features/Switches';
import ReleasesPage from './features/Releases';
import EcnsPage from './features/Ecns';
import DeviationsPage from './features/Deviations';
import WorkspacePage from './features/workspace/WorkspacePage';
import ProductsPage from './features/Products';
import FridayPage from './features/Friday';
import SearchPage from './features/Search';
import ReqsPage from './features/Reqs';
import WorkspaceSettingsPage from './features/WorkspaceSettings';
import DataCenterPage from './features/DataCenter';
import DownloadAudit from './features/DownloadAudit';
import AccountsPage from './features/Accounts';
import CategoriesPage from './features/Categories';
import DataPage from './features/DataSafety';
import MaterialCreatePreviewPage from './features/materialCreatePreview/MaterialCreatePreview';
import MaterialLibraryV2Page from './features/materialLibraryV2/MaterialLibraryV2Page';
import LegacyMaterialEntry from './features/materialLibraryV2/LegacyMaterialEntry';
import MaterialFolderPage from './features/materialFolder/MaterialFolderPage';
import { WorkflowStudio } from './features/release/WorkflowStudio';
import ReleaseCenterPage, { MaturityChangeEntry } from './features/release/ReleaseCenterPage';
import ErpBatchPage from './features/erp/ErpBatchPage';
import MaterialObjectPage from './features/MaterialObject';
import { AuthProvider, AuthGate, useAuth } from './auth';
import { isAdminOnlyPath } from './components/access';
import { WorkspaceSessionProvider } from './features/workspace/WorkspaceSession';

class PageErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error, info: ErrorInfo) { console.error('页面渲染失败', error, info); }
  render() {
    if (this.state.error) return <section className="card state-card"><h2>页面渲染失败</h2><p>当前页面未能正确显示。请重试；若持续出现，请记录此页面与操作步骤。</p><button className="button button-secondary" onClick={() => this.setState({ error: null })}>重试</button></section>;
    return this.props.children;
  }
}

/** 普通页面：按路由分发，仍是单页组件，只是搬进了标签页容器 */
function PageByRoute({ route, openSequence }: { route: string; openSequence?: number }) {
  const path = route.split('?')[0];
  // 物料文件夹带身份：/material/:id（每个物料一个页签，不能被精确 case 吃掉）
  if (path.startsWith('/material/')) return <MaterialFolderPage key={`${route}:${openSequence ?? 0}`} route={route} />;
  const page = rawPage(path, route);
  return isAdminOnlyPath(path) ? <AdminOnlyPage title={titleOf(path)}>{page}</AdminOnlyPage> : page;
}

function titleOf(path: string) {
  const map: Record<string, string> = {
    '/download-audit':'下载审计', '/accounts': '账号管理', '/categories': '分类与编码规则', '/data': '数据与备份',
    '/workspace-settings': '工作区设置', '/data-center': '数据中心', '/material-create-preview': '建料预览（测试）',
    '/dashboard': '总览', '/friday': '周五核对', '/products': '产品与批次', '/ecns': '变更单',
    '/reqs': '物料发布申请（旧表）', '/boms': '清单版本（旧）', '/switches': '切换执行',
    '/releases': '受控发放', '/deviations': '试产偏离',
  };
  return map[path] ?? path;
}

function rawPage(path: string, route: string) {
  switch (path) {
    // 暂存区「总览」原先只在页签映射里有名字，路由没有落点，点开是“没有这个页面”。
    // 老页面本身保留，按暂存区的用途照常可看；不改它的旧布局。
    case '/dashboard': return <DashboardPage />;
    case '/boms': return <BomsPage route={route} />;
    case '/switches': return <SwitchesPage />;
    case '/releases': return <ReleasesPage />;
    case '/ecns': return <EcnsPage />;
    case '/deviations': return <DeviationsPage />;
    case '/products': return <ProductsPage />;
    case '/friday': return <FridayPage />;
    case '/download-audit': return <DownloadAudit />;
    case '/accounts': return <AccountsPage />;
    case '/categories': return <CategoriesPage />;
    case '/data': return <DataPage />;
    case '/material-create-preview': return <MaterialCreatePreviewPage />;
    case '/material-v2': return <MaterialLibraryV2Page route={route} />;
    case '/release-center': return <ReleaseCenterPage route={route} />;
    case '/erp-batch': return <ErpBatchPage />;
    // UI-UNIFY：旧入口安全落地到统一物料库（带旧编号时明确说明，不按整数 ID 盲跳）
    case '/materials': return <LegacyMaterialEntry route={route} />;
    case '/ledger': return <LegacyMaterialEntry route={route} />;
    case '/material': return <MaterialFolderPage route={route} />;
    default: return <NotFoundPage />;
  }
}

function HomeTasks() {
  const {user} = useAuth();
  const {open} = useTabs();
  const [tab,setTab] = useState<'tasks'|'mine'|'start'>('tasks');
  return <section className="rl-page home-tasks" aria-label="我的待办">
    <header><h2>我的待办</h2><button className="button button-secondary" onClick={() => open({kind:'home',title:'Home',route:'/home',closable:false})}>返回 Home</button></header>
    <nav className="home-tasks-nav" aria-label="个人流程">
      <button aria-pressed={tab === 'tasks'} onClick={() => setTab('tasks')}>待我处理</button>
      <button aria-pressed={tab === 'mine'} onClick={() => setTab('mine')}>我发起的</button>
      {user?.permissions.includes('workflow.start') && <button aria-pressed={tab === 'start'} onClick={() => setTab('start')}>发起流程</button>}
    </nav>
    {tab === 'tasks' && user?.permissions.includes('maturity.sqe') && <MaturityChangeEntry allowInitiate={false} onlyTasks/>}
    <WorkflowStudio section={tab} />
  </section>;
}
function renderTab(tab: Tab) {
  switch (tab.kind) {
    case 'home': return new URLSearchParams(tab.route.split('?')[1]).get('view') === 'tasks' ? <HomeTasks/> : <WorkspacePage scope="home" route={tab.route} />;
    case 'library': return <WorkspacePage scope="library" route={tab.route} />;
    case 'object': return <MaterialObjectPage route={tab.route} />;
    case 'search': return <SearchPage route={tab.route} />;
    case 'reqs': return <AdminOnlyPage title="物料发布申请（旧表）"><ReqsPage /></AdminOnlyPage>;
    case 'workspace-settings': return <AdminOnlyPage title="工作区设置"><WorkspaceSettingsPage /></AdminOnlyPage>;
    case 'data-center': return <AdminOnlyPage title="数据中心"><DataCenterPage /></AdminOnlyPage>;
    default: return <PageByRoute route={tab.route} openSequence={tab.openSequence} />;
  }
}

function TabHost() {
  const { tabs, activeId } = useTabs();
  return <div className="tab-host">
    {tabs.map((tab) => (
      <div key={tab.id} className="tab-pane" style={{ display: tab.id === activeId ? 'block' : 'none' }}>
        <PageErrorBoundary>{renderTab(tab)}</PageErrorBoundary>
      </div>
    ))}
  </div>;
}



function AdminOnlyPage({ title, children }: { title: string; children: ReactNode }) {
  const { user } = useAuth();
  if (user?.isAdmin) return <>{children}</>;
  return <section className="card state-card">
    <h3>「{title}」仅管理员可用</h3>
    <p>这是系统设置或已收进暂存区的旧工作页。日常办理请用 Home、物料库、资料库与流程中心；需要这个页面时，请管理员账号打开。</p>
    <button className="button button-secondary" onClick={() => { window.location.hash = '/home'; }}>回到 Home</button>
  </section>;
}

/** 认不出的地址不再静默落到总览（总览已进暂存区），给一句明确说明 */
function NotFoundPage() {
  return <section className="card state-card">
    <h3>没有这个页面</h3>
    <p>地址可能已变更，或该页面已收进管理员的暂存区。日常入口在 Home、物料库、资料库与流程中心。</p>
    <button className="button button-secondary" onClick={() => { window.location.hash = '/home'; }}>回到 Home</button>
  </section>;
}

/**
 * 业务子树按 `sessionKey` 重挂（补修2 · 第 3 条）。
 *
 * 换岗/注销后，上一身份打开的页签、列表、弹窗与在途请求的 setState 都随之作废；
 * 不会出现“旧岗位的数据还留在界面上，迟到的响应又把旧界面画回来”。
 */
function SessionShell() {
  const { user, sessionKey } = useAuth();
  /**
   * 页签归档用**账号 id**，重挂用 `sessionKey`（含 epoch）：
   * 前者决定“F5 后要不要恢复页签”，后者决定“换人后要不要整树重挂”，两者不要混用。
   */
  const identity = user ? String(user.id) : 'anon';
  return <WorkspaceSessionProvider key={sessionKey}>
    <TabProvider key={sessionKey} identity={identity}>
      <Layout><TabBar /><TabHost /></Layout>{user && <TrialFeedback username={user.username} admin={user.isAdmin} />}
    </TabProvider>
  </WorkspaceSessionProvider>;
}

export default function App() {
  return <ToastProvider>
    <AuthProvider>
      <AuthGate>
        <SessionShell />
      </AuthGate>
    </AuthProvider>
  </ToastProvider>;
}
