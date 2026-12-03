import { createContext, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { KeyRound, LogIn, ShieldCheck } from 'lucide-react';
import type { SessionUser } from '../shared/types';
import { api } from './api';
import { Button, Field, Input } from './components/ui';

/** 换岗广播键：任一页签登录/注销都写一次，其他页签据此立即复核会话 */
const SESSION_REV_KEY = 'plm.session.rev';
/** 页签列表（与 tabs.tsx 同一键）；换身份时必须清掉，避免旧岗位的业务页签留在界面上 */
const TABS_KEY = 'plm.tabs.v1';

/** 登录/注销后广播给同一浏览器的其他页签（storage 事件只在同源其他页签触发） */
export function notifySessionChanged() {
  try { localStorage.setItem(SESSION_REV_KEY, String(Date.now())); } catch { /* 隐私模式忽略 */ }
}

 
function archivedIdentity(): string | null {
  try {
    const raw = sessionStorage.getItem(TABS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { identity?: unknown };
    const value = typeof parsed.identity === 'string' ? parsed.identity : '';
    return value ? value.split(':')[0]! : null;
  } catch {
    return null;
  }
}

type AuthState = {
  user: SessionUser | null;
  loading: boolean;
  /** 身份代号：身份一变就换 key，整棵业务子树重挂，旧请求的 setState 落在已卸载组件上 */
  sessionKey: string;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
  can: (permission: string) => boolean;
};

const AuthContext = createContext<AuthState>({
  user: null, loading: true, sessionKey: 'anon',
  refresh: async () => {}, logout: async () => {}, can: () => false,
});

export function useAuth() { return useContext(AuthContext); }

/** 页面内做按钮级控制：无权限时隐藏或禁用，真正的拦截仍在服务端 */
export function useCan() {
  const { user } = useAuth();
  return (permission: string) => Boolean(user && (user.isAdmin || user.permissions.includes(permission)));
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [epoch, setEpoch] = useState(0);
   
  const identityRef = useRef<string | null>(archivedIdentity());
  /** 会话复核序号：迟到的旧请求不得覆盖新身份 */
  const seqRef = useRef(0);
  /** 正在注销：此间任何“还登录着”的复核结果一律不采纳 */
  const loggingOutRef = useRef(false);
  const refreshRef = useRef<() => Promise<void>>(async () => {});

  function clearTabs() {
    try { sessionStorage.removeItem(TABS_KEY); } catch { /* 隐私模式忽略 */ }
  }

  function broadcast() {
    notifySessionChanged();
  }

  /**
   * 应用一次会话结果。
   *
   * 身份变了（含 登录/注销/换账号）→ 清页签、递增 epoch：
   * - `sessionKey` 变化会让业务子树整体重挂，旧组件里的本地状态与在途请求一并作废；
   * - 上一岗位的业务数据、菜单、页签不会残留在新身份下。
   * 身份没变（只是 focus/可见性复核）→ 不重挂，避免打断正在编辑的页面。
   */
  function applyUser(next: SessionUser | null) {
    // 注销进行中：早于注销发出、却晚于注销返回的 `/auth/me` 仍可能带回旧用户，直接丢弃
    if (loggingOutRef.current && next) return;
    const nextId = next ? String(next.id) : null;
    const previous = identityRef.current;
    const changed = previous !== nextId;
    identityRef.current = nextId;
    if (changed) {
      clearTabs();
      /**
       * 已登录状态下换人/注销：把地址带回 Home。
       * 否则页签容器会按当前 URL（比如上个身份的物料页）又把它加回来，
       * 新身份一进来就看见旧岗位的业务页。
       */
      if (previous !== null) {
        const hash = window.location.hash || '';
        if (hash && !/^#\/home(\?|$)/.test(hash)) window.location.hash = '#/home';
      }
      setEpoch((value) => value + 1);
    }
    setUser(next);
    setLoading(false);
  }

  async function refresh() {
    const mine = ++seqRef.current;
    try {
      const next = await api.get<SessionUser>('/auth/me');
      if (mine !== seqRef.current) return;
      applyUser(next);
    } catch (error) {
      if (mine !== seqRef.current) return;
      // 401/网络失败都按未登录处理；旧身份的迟到响应已被序号挡掉
      void error;
      applyUser(null);
    }
  }
  refreshRef.current = refresh;

  useEffect(() => {
    void refresh();

    /**
     * 换岗同步（补修2 · 第 3 条）：
     * - 同一浏览器的另一个页签登录/注销 → storage 事件立即到达，本页签马上复核；
     * - 切回本页签 / 窗口重新获得焦点 → 再复核一次；
     * - 两个页签都可见时，15s 兜底一次（storage 事件已覆盖绝大多数情况）。
     * 复核结果只认服务端当前会话，不认本地缓存。
     */
    const sync = () => { void refreshRef.current(); };
    const onVisibility = () => { if (document.visibilityState === 'visible') sync(); };
    const onStorage = (event: StorageEvent) => { if (event.key === SESSION_REV_KEY) sync(); };
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') sync(); }, 15000);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', sync);
    window.addEventListener('storage', onStorage);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', sync);
      window.removeEventListener('storage', onStorage);
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function logout() {
    /**
     * 注销的顺序很关键（补修3 · 相邻回归）：
     * 1. 先把在途复核的序号作废，再发注销请求 —— 否则注销前发出的 `/auth/me`
     *    晚一步返回时，会把旧账号重新画回界面（哪怕只有一两秒）；
     * 2. 注销请求返回后再作废一次 —— 注销期间被 focus/15s 触发的复核同样不算数；
     * 3. 最后才应用“未登录”，清页签、回 Home、广播其他页签。
     */
    loggingOutRef.current = true;
    seqRef.current += 1;
    try { await api.post('/auth/logout'); } catch { /* 会话可能已失效，忽略 */ }
    seqRef.current += 1;
    applyUser(null);
    loggingOutRef.current = false;
    broadcast();
  }

  const can = (permission: string) => Boolean(user && (user.isAdmin || user.permissions.includes(permission)));
  const sessionKey = `${user ? user.id : 'anon'}:${epoch}`;

  return <AuthContext.Provider value={{ user, loading, sessionKey, refresh, logout, can }}>{children}</AuthContext.Provider>;
}

function LoginScreen() {
  const { refresh } = useAuth();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!username.trim() || !password) { setError('请输入用户名与密码'); return; }
    setBusy(true); setError('');
    try {
      await api.post('/auth/login', { username: username.trim(), password });
      await refresh();
      // 通知其他页签：会话已换人，旧页签要按服务端当前会话更新
      notifySessionChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '登录失败');
    } finally {
      setBusy(false);
    }
  }

  return <div className="auth-shell">
    <form className="auth-card" onSubmit={submit}>
      <div className="auth-mark"><ShieldCheck size={22} /></div>
      <h1>个人 PLM 工作台</h1>
      <p className="auth-hint">本地受控数据中枢 · 请使用账号登录</p>
      <Field label="用户名" required><Input value={username} onChange={(event) => setUsername(event.target.value)} autoFocus autoComplete="username" /></Field>
      <Field label="密码" required><Input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" /></Field>
      {error && <div className="auth-error">{error}</div>}
      <Button type="submit" loading={busy}><LogIn size={15} />登录</Button>
      <p className="auth-footnote">初始管理员：admin。初始密码由安装者通过 PLM_INITIAL_ADMIN_PASSWORD 设置；首次登录必须修改密码。</p>
    </form>
  </div>;
}

function ChangePasswordScreen() {
  const { user, refresh, logout } = useAuth();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (newPassword !== confirm) { setError('两次输入的新密码不一致'); return; }
    setBusy(true); setError('');
    try {
      await api.post('/auth/change-password', { currentPassword, newPassword });
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '修改失败');
    } finally {
      setBusy(false);
    }
  }

  return <div className="auth-shell">
    <form className="auth-card" onSubmit={submit}>
      <div className="auth-mark"><KeyRound size={22} /></div>
      <h1>首次登录，请设置新密码</h1>
      <p className="auth-hint">{user?.displayName} · 至少 8 位，需同时包含字母和数字</p>
      <Field label="当前密码" required><Input type="password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} autoFocus /></Field>
      <Field label="新密码" required><Input type="password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} /></Field>
      <Field label="确认新密码" required error={error || undefined}><Input type="password" value={confirm} onChange={(event) => setConfirm(event.target.value)} /></Field>
      <Button type="submit" loading={busy}>保存并进入</Button>
      <button type="button" className="link-button auth-logout" onClick={() => void logout()}>换个账号登录</button>
    </form>
  </div>;
}

/** 登录态守卫：未登录显示登录页；首次登录强制改密 */
export function AuthGate({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <div className="auth-shell"><div className="auth-loading">正在校验登录状态…</div></div>;
  if (!user) return <LoginScreen />;
  if (user.mustChangePassword) return <ChangePasswordScreen />;
  return <>{children}</>;
}
