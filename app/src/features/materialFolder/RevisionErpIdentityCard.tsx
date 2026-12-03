import { useCallback, useEffect, useRef, useState } from 'react';
import { Info, RefreshCw } from 'lucide-react';
import { Badge, Button } from '../../components/ui';
import { classifyError } from '../workspace/errors';
import { subscribeReleaseChanged } from '../release/events';
import {
  materialFolderApi,
  type RevisionErpBinding,
  type RevisionErpIdentityView,
} from './api';
import {
  ERP_IDENTITY_POLL_MS,
  erpIdentityErrorState,
  erpIdentityLoadingState,
  erpIdentityReadyState,
  erpIdentityTokenChanged,
  isRevisionErpIdentityFor,
  nextErpIdentityPollDelay,
  revisionIdentityKey,
  type RevisionIdentityCardState,
} from './revisionIdentityLive';

const STATE_TEXT: Record<RevisionErpIdentityView['state'], string> = {
  bound: '当前有效',
  legacy: '存量身份',
  unbound: '未绑定',
  identity_inactive: '身份停用',
  purpose_mismatch: '用途不匹配',
};

const STATE_TONE: Record<RevisionErpIdentityView['state'], 'green' | 'orange' | 'gray' | 'red'> = {
  bound: 'green',
  legacy: 'orange',
  unbound: 'gray',
  identity_inactive: 'red',
  purpose_mismatch: 'orange',
};

function MappingList({ label, items }: { label: string; items: RevisionErpBinding[] }) {
  if (items.length === 0) return null;
  return <details className="mf-erp-identity-details">
    <summary>{label}（{items.length}）</summary>
    <ul>
      {items.map((item) => <li key={item.bindingId}>
        <span className="mono">{item.code}</span>
        <span>{item.usageLabel} · {item.purposeLabel} · {item.identityStatus}</span>
      </li>)}
    </ul>
  </details>;
}

function errorText(caught: unknown): string {
  const detail = classifyError(caught);
  return detail.detail || detail.title;
}

/**
 * 具体版本的实时 ERP 身份。
 *
 * 这里只读、不写，也不因当前账号没有 erp.confirm/material.publish 而隐藏。
 * 同源通知仍用于即时补读；跨电脑/不同浏览器 profile 没有共享存储，因此只对
 * 当前可见卡片查询轻量变更标记。切换对象、撤权或读取失败时会立即清空上一份 data。
 */
export default function RevisionErpIdentityCard({
  materialId, revisionId,
}: {
  materialId: number;
  revisionId: number | null;
}) {
  const key = revisionIdentityKey(materialId, revisionId);
  const [state, setState] = useState<RevisionIdentityCardState>(() => erpIdentityLoadingState(key));
  const sequence = useRef(0);
  const fullAbort = useRef<AbortController | null>(null);
  const changeAbort = useRef<AbortController | null>(null);
  const fullInFlight = useRef(0);
  const token = useRef<string | null>(null);
  const keyRef = useRef(key);
  keyRef.current = key;

  /** 完整读取；任何失败都先把上一份数据清掉，并让页面明确显示失败。 */
  const load = useCallback(async (): Promise<boolean> => {
    const targetKey = key;
    const targetMaterialId = materialId;
    const targetRevisionId = revisionId;
    const mine = ++sequence.current;
    fullAbort.current?.abort();
    changeAbort.current?.abort();
    token.current = null;

    if (targetRevisionId === null) {
      fullInFlight.current = 0;
      setState(erpIdentityLoadingState(targetKey));
      return true;
    }

    const controller = new AbortController();
    fullAbort.current = controller;
    fullInFlight.current = mine;
    setState(erpIdentityLoadingState(targetKey));
    try {
      const next = await materialFolderApi.erpIdentity(
        targetMaterialId,
        targetRevisionId,
        controller.signal,
      );
      if (mine !== sequence.current || keyRef.current !== targetKey) return false;
      if (!isRevisionErpIdentityFor(next, targetMaterialId, targetRevisionId)) {
        throw new Error('服务端返回的物料/版本与当前卡片不一致，已隐藏无法确认的数据');
      }
      if (!next.changeToken) {
        throw new Error('服务端未返回变更标记，无法确认这份身份是否为当前值');
      }
      token.current = next.changeToken;
      setState(erpIdentityReadyState(targetKey, next, new Date().toISOString()));
      return true;
    } catch (caught) {
      if (controller.signal.aborted || mine !== sequence.current || keyRef.current !== targetKey) {
        return false;
      }
      token.current = null;
      setState(erpIdentityErrorState(targetKey, errorText(caught)));
      return false;
    } finally {
      if (fullInFlight.current === mine) fullInFlight.current = 0;
      if (fullAbort.current === controller) fullAbort.current = null;
    }
  }, [key, materialId, revisionId]);

  /**
   * 查询当前卡片的轻量变更标记。只有 token 变化才取完整数据；访问被撤时
   * 标记请求会失败，此处同样清空旧码，绝不沿用上一份 data。
   */
  const checkForChange = useCallback(async (): Promise<'unchanged' | 'changed' | 'error'> => {
    if (revisionId === null || keyRef.current !== key) return 'unchanged';
    if (fullInFlight.current !== 0) return 'unchanged';

    const knownToken = token.current;
    if (!knownToken) return await load() ? 'changed' : 'error';

    const controller = new AbortController();
    changeAbort.current = controller;
    try {
      const next = await materialFolderApi.erpIdentityChange(
        materialId,
        revisionId,
        controller.signal,
      );
      if (controller.signal.aborted || keyRef.current !== key) return 'unchanged';
      if (!erpIdentityTokenChanged(knownToken, next.token)) return 'unchanged';
      return await load() ? 'changed' : 'error';
    } catch (caught) {
      if (controller.signal.aborted || keyRef.current !== key) return 'unchanged';
      token.current = null;
      setState(erpIdentityErrorState(key, errorText(caught)));
      return 'error';
    } finally {
      if (changeAbort.current === controller) changeAbort.current = null;
    }
  }, [key, load, materialId, revisionId]);

  useEffect(() => {
    void load();
  }, [load]);

  /** 同一 window/同源 storage 的本地通知保留，作为比轮询更快的即时路径。 */
  useEffect(() => {
    if (revisionId === null) return;
    const unsubscribe = subscribeReleaseChanged(() => {
      if (document.visibilityState !== 'hidden') void load();
    }, { tabActivate: false, deferWhileOverlay: false });
    return unsubscribe;
  }, [load, revisionId]);

  /**
   * 只轮询一张当前可见卡片。隐藏/失焦停表，切回立即检查；连续失败退避，
   * 卸载时清定时器和在途请求。React 对象快速切换时还有 key + sequence 双重隔离。
   */
  useEffect(() => {
    if (revisionId === null) return;
    let disposed = false;
    let timer = 0;
    let failures = 0;
    let checking = false;
    let lastWake = 0;

    const clearTimer = () => {
      if (timer) window.clearTimeout(timer);
      timer = 0;
    };
    const schedule = (delay: number) => {
      clearTimer();
      if (disposed || document.visibilityState === 'hidden') return;
      timer = window.setTimeout(() => { void run(); }, delay);
    };
    const run = async () => {
      timer = 0;
      if (disposed || document.visibilityState === 'hidden' || checking) return;
      checking = true;
      const outcome = await checkForChange();
      checking = false;
      if (disposed) return;
      failures = outcome === 'error' ? failures + 1 : 0;
      schedule(nextErpIdentityPollDelay(failures));
    };
    const wake = () => {
      if (disposed || document.visibilityState === 'hidden') {
        clearTimer();
        return;
      }
      const now = Date.now();
      if (now - lastWake < 1_000) {
        if (!timer) schedule(1_000 - (now - lastWake));
        return;
      }
      lastWake = now;
      schedule(0);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') clearTimer();
      else wake();
    };

    window.addEventListener('focus', wake);
    document.addEventListener('visibilitychange', onVisibility);
    schedule(ERP_IDENTITY_POLL_MS);
    return () => {
      disposed = true;
      clearTimer();
      window.removeEventListener('focus', wake);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [checkForChange, revisionId]);

  useEffect(() => () => {
    sequence.current += 1;
    fullAbort.current?.abort();
    changeAbort.current?.abort();
  }, []);

  if (revisionId === null) {
    return <div className="mf-note" data-testid="revision-erp-identity">
      <b>ERP 编码</b>
      <span>尚无版本：未绑定。发布/成熟度流程产生具体版本后才发号。</span>
    </div>;
  }

  const current = state.key === key ? state : erpIdentityLoadingState(key);
  const data = current.status === 'ready' ? current.data : null;
  return <div
    className="mf-note"
    data-testid="revision-erp-identity"
    data-state={data?.state ?? current.status}
    data-material-id={materialId}
    data-revision-id={revisionId}
    data-synced-at={current.syncedAt ?? undefined}
    aria-live="polite"
  >
    <b>ERP 编码 <span className="muted">· {data?.revisionLabel ?? `版本 #${revisionId}`}</span></b>
    {current.status === 'loading' && <span>正在核对当前物料版本的 ERP 身份…</span>}
    {current.status === 'error' && <>
      <span className="field-error">ERP 身份读取失败：{current.error}</span>
      <span className="muted">旧对象的数据已清空，不以失败或“未绑定”代替当前值。</span>
      <Button size="sm" variant="ghost" onClick={() => void load()}><RefreshCw size={12} />重试</Button>
    </>}
    {data && <>
      <span className="mf-erp-identity-main">
        {data.primary
          ? <strong className="mono" data-testid="revision-erp-code">{data.primary.code}</strong>
          : <strong>未绑定当前有效码</strong>}
        <Badge tone={STATE_TONE[data.state]}>{STATE_TEXT[data.state]}</Badge>
      </span>
      <span>
        本版成熟度 {data.maturity ?? '—'}，用途按规则为 {data.expectedUsageLabel}
        {data.primary && data.state === 'legacy' ? '；存量身份不推定用途' : ''}
      </span>
      <span>{data.note}</span>
      <MappingList label="当前用途映射" items={data.currentMappings} />
      <MappingList label="历史映射（非当前有效码）" items={data.historyMappings} />
      {data.state === 'unbound' && <span className="mf-erp-identity-hint">
        <Info size={12} />未发号不借用同料其他版本或 PLM 永久号。
      </span>}
      <span className="muted" data-testid="revision-erp-sync">
        当前可见卡片自动核对；跨电脑更新通常在 5 秒内，页面隐藏时暂停。
      </span>
    </>}
  </div>;
}
