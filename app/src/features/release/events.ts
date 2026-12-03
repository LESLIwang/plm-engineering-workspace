/**
 * 发布/送审状态变化的跨视图同步（第 10 轮补修 1）。
 *
 * 同一件事要照顾三种"已经打开的视图"：
 *  1. 当前 window 内的其它组件——本 window 事件即可；
 *  2. **同一浏览器的另一个页签**——CustomEvent 只在本 window，必须借 localStorage 的 storage 事件过桥；
 *  3. 切回窗口或站内页签——后台页可能被挂起、storage 也可能晚到，回到前台时按变更标记补读。
 *
 * 事件只广播"该读了"，各视图自己按**当前账号**向服务端重读；
 * 不携带业务数据，避免事件变成第二套状态来源，也不跨账号传递任何内容。
 */
export const RELEASE_CHANGED_EVENT = 'plm:release-changed';

/** 站内页签被激活（同一页面内切回 Home / 发布与待办 / 物料库…） */
export const TAB_ACTIVATED_EVENT = 'plm:tab-activated';

const STORAGE_KEY = 'plm:release-changed-at';
/** 回到前台时的补读节流：focus 与 visibilitychange 常常前后脚各来一次 */
const RESUME_THROTTLE_MS = 1500;
/** 弹窗未关时最多等 30 秒；等不到就放弃，下次信号再补，不无限轮询 */
const OVERLAY_WAIT_STEPS = 50;
const OVERLAY_WAIT_MS = 600;

type Marker = { at: number; nonce: string };

function readMarkerAt(): number {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as Partial<Marker>;
    return Number(parsed?.at) || 0;
  } catch {
    return 0;
  }
}

export function notifyReleaseChanged(): void {
  const marker: Marker = { at: Date.now(), nonce: Math.random().toString(36).slice(2, 10) };
  try {
    // 先落盘：其它页签靠 storage 事件收到；本页签自己收不到 storage，随后补一条本 window 事件。
    // 带 nonce，保证连续两次写入的值不同（值相同浏览器不派发 storage）。
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(marker));
  } catch {
    /* 隐私模式/存储被禁：退化为同页通知 */
  }
  try {
    window.dispatchEvent(new CustomEvent(RELEASE_CHANGED_EVENT));
  } catch {
    /* 非浏览器环境（单测）忽略 */
  }
}

export type ReleaseChangeSource = 'self' | 'other-tab' | 'resume' | 'tab-activated';

type SubscribeOptions = {
  /**
   * 切回本窗口/本页签时是否**无条件**重读。
   * 待办类视图用 true：审批人可能来自另一台电脑，本机没有变更标记可依。
   * 编辑中的工作页保持默认（只在确有变更标记时补读），避免切窗口打断输入。
   */
  resumeAlways?: boolean;
  /** 站内页签被激活时是否重读（默认 true） */
  tabActivate?: boolean;
  /** 有弹窗/回执时先不打断，等关闭后再执行（默认 true） */
  deferWhileOverlay?: boolean;
};

/**
 * 订阅"发布相关状态可能变了"。
 *
 * 返回值是取消订阅函数；组件卸载时必须调用，避免定时器与监听残留。
 */
export function subscribeReleaseChanged(
  handler: (source: ReleaseChangeSource) => void,
  options: SubscribeOptions = {},
): () => void {
  if (typeof window === 'undefined') return () => {};
  const resumeAlways = options.resumeAlways === true;
  const tabActivate = options.tabActivate !== false;
  const deferWhileOverlay = options.deferWhileOverlay !== false;

  let lastSeen = readMarkerAt();
  let lastResume = 0;
  let pending: { cancelled: boolean; timer: number } | null = null;

  const clearPending = () => {
    if (!pending) return;
    pending.cancelled = true;
    if (pending.timer) window.clearTimeout(pending.timer);
    pending = null;
  };

  const fireNow = (source: ReleaseChangeSource) => {
    try {
      handler(source);
    } catch {
      /* 单个视图抛错不影响其它订阅 */
    }
  };

  const fire = (source: ReleaseChangeSource) => {
    if (!deferWhileOverlay) { fireNow(source); return; }
    // 同一时刻只保留最后一次信号：连续事件合并成一次重读
    clearPending();
    const state = { cancelled: false, timer: 0 };
    pending = state;
    const tick = (attempt: number) => {
      if (state.cancelled) return;
      if (document.querySelector('.overlay') && attempt < OVERLAY_WAIT_STEPS) {
        state.timer = window.setTimeout(() => tick(attempt + 1), OVERLAY_WAIT_MS);
        return;
      }
      if (document.querySelector('.overlay')) return;
      if (pending === state) pending = null;
      fireNow(source);
    };
    tick(0);
  };

  const onLocal = () => {
    // 本页签自己写的标记：记下来，免得回到前台又当成新变更重读一次
    lastSeen = Math.max(lastSeen, readMarkerAt());
    fire('self');
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY || !event.newValue) return;
    let at = 0;
    try {
      at = Number((JSON.parse(event.newValue) as Partial<Marker>)?.at) || 0;
    } catch {
      return;
    }
    if (at <= lastSeen) return;
    lastSeen = at;
    fire('other-tab');
  };
  const onResume = () => {
    if (document.visibilityState === 'hidden') return;
    const now = Date.now();
    if (now - lastResume < RESUME_THROTTLE_MS) return;
    lastResume = now;
    const at = readMarkerAt();
    if (!resumeAlways && at <= lastSeen) return;
    lastSeen = Math.max(lastSeen, at);
    fire('resume');
  };
  const onTabActivated = () => fire('tab-activated');

  window.addEventListener(RELEASE_CHANGED_EVENT, onLocal);
  window.addEventListener('storage', onStorage);
  window.addEventListener('focus', onResume);
  document.addEventListener('visibilitychange', onResume);
  if (tabActivate) window.addEventListener(TAB_ACTIVATED_EVENT, onTabActivated);

  return () => {
    clearPending();
    window.removeEventListener(RELEASE_CHANGED_EVENT, onLocal);
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('focus', onResume);
    document.removeEventListener('visibilitychange', onResume);
    if (tabActivate) window.removeEventListener(TAB_ACTIVATED_EVENT, onTabActivated);
  };
}
