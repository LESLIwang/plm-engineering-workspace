 
import { formatBeijingTime } from '../../core/time';
import type { Fetcher, SyncPayload, SyncResult } from './sync';

 
export const FEISHU_BASE = 'https://open.feishu.cn/open-apis';

/** token 提前过期窗口：拿到手就只当 55 分钟用，避开边界失效 */
const TOKEN_EARLY_REFRESH_MS = 5 * 60 * 1000;

/** 默认单请求超时 */
const DEFAULT_TIMEOUT_MS = 10_000;

/** 默认退避序列（毫秒）：3 段 = 3 次重试 */
const DEFAULT_RETRY_DELAYS = [300, 900, 2700];

/** 分页拉取上限，防呆：表再大也不至于翻 20 页还找不到 */
const MAX_PAGES = 20;
const PAGE_SIZE = 500;

/** 飞书限流业务码 */
const FEISHU_RATE_LIMIT_CODE = 99991400;

export type FeishuConfig = {
  appId: string;
  appSecret: string;
  /** 多维表格 Base 的 app_token */
  appToken: string;
  /** 数据表 table_id */
  tableId: string;
};

export type FeishuDeps = {
  /** 注入 fetch，测试用；不传走 globalThis.fetch */
  fetcher?: Fetcher;
  timeoutMs?: number;
  retryDelaysMs?: number[];
   
  sleep?: (ms: number) => Promise<void>;
  /** 日志出口，统一带 [同步] 前缀 */
  log?: (line: string) => void;
   
  baseUrl?: string;
};

export type FeishuSync = {
  syncMaterial(payload: SyncPayload): Promise<SyncResult>;
  /**
   * 通用字段级 upsert：任意 fields + 任意幂等列。
   * 物料走「物料编码」，BOM 走「BOM编号」，流程节点走「关联单号」。
   */
  upsertFields(
    fields: Record<string, unknown>,
    matchField: string,
    matchValue: string,
    label?: string,
  ): Promise<SyncResult>;
};

type ApiResponse = {
  ok: boolean;
  status: number;
  body: any;
  detail: string;
};

type TokenEntry = { token: string; expiresAt: number };

/** 进程内 token 缓存：key = appId|appSecret */
const tokenCache = new Map<string, TokenEntry>();
/** 并发去重：同一组凭据同时只跑一个鉴权请求 */
const tokenInflight = new Map<string, Promise<string>>();

/** 清空 token 缓存（测试与凭据轮换时用） */
export function resetFeishuTokenCache(): void {
  tokenCache.clear();
  tokenInflight.clear();
}

const noop = () => {};

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** 飞书文本字段可能是 string / number / [{text}] 数组，统一取成字符串 */
function fieldText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(fieldText).join('');
  if (typeof value === 'object') {
    const text = (value as { text?: unknown }).text;
    if (text != null) return String(text);
  }
  return '';
}

function sleepReal(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    // 不拖住进程退出：同步是后台任务，不能因为退避定时器把服务撑着不关
    (timer as { unref?: () => void }).unref?.();
  });
}

function isRateLimited(response: ApiResponse): boolean {
  if (response.status === 429) return true;
  return response.body != null && response.body.code === FEISHU_RATE_LIMIT_CODE;
}

function isRetryable(response: ApiResponse): boolean {
  // status === 0 是本层对"网络异常/超时"的约定值
  return isRateLimited(response) || response.status === 0 || response.status >= 500;
}

async function requestJson(deps: FeishuDeps, url: string, init: RequestInit): Promise<ApiResponse> {
  const fetcher = deps.fetcher ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    const response = await fetcher(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    let body: any = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = { raw: text };
      }
    }
    const codeOk = body == null || typeof body.code !== 'number' || body.code === 0;
    const ok = response.ok && codeOk;
    const parts = [`HTTP ${response.status}`];
    if (body && typeof body.code === 'number' && body.code !== 0) parts.push(`code=${body.code}`);
    if (body && typeof body.msg === 'string' && body.msg) parts.push(body.msg);
    return { ok, status: response.status, body, detail: ok ? '' : parts.join(' ') };
  } catch (error) {
    return { ok: false, status: 0, body: null, detail: errorMessage(error) };
  }
}

/** 带退避重试的单次调用：限流、5xx、网络异常都重试，其余（如 400 字段错误）立刻返回 */
async function callWithRetry(deps: FeishuDeps, url: string, init: RequestInit, label: string): Promise<ApiResponse> {
  const delays = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS;
  const log = deps.log ?? noop;
  const sleep = deps.sleep ?? sleepReal;
  let last: ApiResponse = { ok: false, status: 0, body: null, detail: '未发起请求' };

  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    last = await requestJson(deps, url, init);
    if (last.ok) return last;
    if (!isRetryable(last) || attempt === delays.length) return last;
    const delay = delays[attempt];
    log(`[同步] 飞书${label}失败（${last.detail}），${delay}ms 后第 ${attempt + 1} 次重试`);
    await sleep(delay);
  }
  return last;
}

/** 取 tenant_access_token：先查缓存，再查 inflight，最后才真正请求 */
async function getTenantToken(config: FeishuConfig, deps: FeishuDeps): Promise<string> {
  const key = `${config.appId}|${config.appSecret}`;
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.token;

  const inflight = tokenInflight.get(key);
  if (inflight) return inflight;

  const base = deps.baseUrl ?? FEISHU_BASE;
  const promise = (async () => {
    const response = await callWithRetry(
      deps,
      `${base}/auth/v3/tenant_access_token/internal`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: config.appId, app_secret: config.appSecret }),
      },
      '鉴权',
    );
    if (!response.ok) throw new Error(`获取 tenant_access_token 失败：${response.detail}`);
    const token = response.body?.tenant_access_token;
    if (typeof token !== 'string' || !token) throw new Error('响应中缺少 tenant_access_token');
    const expireSeconds = Number(response.body?.expire ?? 7200) || 7200;
    // 提前 5 分钟过期；下限 30s，防止 expire 给小了导致每次都重新取
    const ttlMs = Math.max(expireSeconds * 1000 - TOKEN_EARLY_REFRESH_MS, 30_000);
    tokenCache.set(key, { token, expiresAt: Date.now() + ttlMs });
    return token;
  })();

  // finally 里清 inflight：成功或失败都不留死 Promise
  const guarded = promise.finally(() => {
    tokenInflight.delete(key);
  });
  tokenInflight.set(key, guarded);
  return guarded;
}

function recordsUrl(config: FeishuConfig, deps: FeishuDeps): string {
  const base = deps.baseUrl ?? FEISHU_BASE;
  return `${base}/bitable/v1/apps/${config.appToken}/tables/${config.tableId}/records`;
}

/** PLM 字段 → 飞书列（任务书 §1.3 的 8 列映射） */
export function toFeishuFields(payload: SyncPayload): Record<string, unknown> {
  return {
    物料编码: payload.mat_code,
    物料名称: payload.mat_name,
    规格型号: payload.mat_spec,
    物料类型: payload.mat_type,
    管控等级: payload.ctrl_level,
    生命周期阶段: payload.lc_stage,
    当前版本: payload.current_version ?? '',
    // 飞书这一列建成「文本」：写可读的北京时间，现场核对"几点发的"才对得上。
     
    发布时间: formatBeijingTime(payload.updated_at),
  };
}

function authHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json; charset=utf-8',
  };
}

/** 分页拉一页记录；filter 传空串表示不带筛选条件 */
async function listRecordsPage(
  config: FeishuConfig,
  deps: FeishuDeps,
  token: string,
  filter: string,
  pageToken: string | null,
): Promise<{ ok: boolean; items: any[]; hasMore: boolean; nextToken: string | null; detail: string }> {
  const params = new URLSearchParams({ page_size: String(PAGE_SIZE) });
  if (filter) params.set('filter', filter);
  if (pageToken) params.set('page_token', pageToken);

  const response = await callWithRetry(
    deps,
    `${recordsUrl(config, deps)}?${params.toString()}`,
    { method: 'GET', headers: authHeaders(token) },
    '查询记录',
  );
  if (!response.ok) return { ok: false, items: [], hasMore: false, nextToken: null, detail: response.detail };

  const data = response.body?.data ?? {};
  const items = Array.isArray(data.items) ? data.items : [];
  const hasMore = data.has_more === true;
  const nextToken = typeof data.page_token === 'string' && data.page_token ? data.page_token : null;
  return { ok: true, items, hasMore: hasMore && nextToken != null, nextToken, detail: '' };
}

/**
 * 按某个唯一列的值查 record_id（物料用「物料编码」，BOM 用「BOM编号」）。
 * 思路：优先用飞书的 filter 表达式缩小范围（`CurrentValue.[列名]="xxx"`），
 * 若服务端不认这个语法（返回非 0 code），退化成"全量分页 + 本地匹配"，
 * 保证无论表结构/接口版本如何，幂等都能成立。
 */
async function findRecordId(
  config: FeishuConfig,
  deps: FeishuDeps,
  token: string,
  matchField: string,
  matchValue: string,
): Promise<{ recordId: string | null; detail: string }> {
  const filter = `CurrentValue.[${matchField}]="${matchValue}"`;

  const matchIn = (items: any[]): string | null => {
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const code = fieldText(item.fields?.[matchField]);
      const id = typeof item.record_id === 'string' ? item.record_id : '';
      if (code === matchValue && id) return id;
    }
    return null;
  };

  // 1) 带 filter 查询
  let page = await listRecordsPage(config, deps, token, filter, null);
  if (page.ok) {
    const hit = matchIn(page.items);
    if (hit) return { recordId: hit, detail: '' };
    let token_ = page.nextToken;
    let pages = 1;
    while (page.hasMore && token_ && pages < MAX_PAGES) {
      page = await listRecordsPage(config, deps, token, filter, token_);
      if (!page.ok) break;
      const found = matchIn(page.items);
      if (found) return { recordId: found, detail: '' };
      token_ = page.nextToken;
      pages += 1;
    }
    return { recordId: null, detail: '' };
  }

  // 2) filter 不被支持 → 全量分页 + 本地匹配
  (deps.log ?? noop)(`[同步] 飞书按「${matchField}」筛选不可用（${page.detail}），回退为全量分页匹配`);
  page = await listRecordsPage(config, deps, token, '', null);
  if (!page.ok) return { recordId: null, detail: `查询已有记录失败：${page.detail}` };

  const hit = matchIn(page.items);
  if (hit) return { recordId: hit, detail: '' };
  let pageToken = page.nextToken;
  let pages = 1;
  while (page.hasMore && pageToken && pages < MAX_PAGES) {
    page = await listRecordsPage(config, deps, token, '', pageToken);
    if (!page.ok) break;
    const found = matchIn(page.items);
    if (found) return { recordId: found, detail: '' };
    pageToken = page.nextToken;
    pages += 1;
  }
  return { recordId: null, detail: '' };
}

/**
 * 建一个飞书同步客户端。
 * 每次调用都重新读 config 的引用之外不做任何状态缓存，所以传进来的 config 可以是快照。
 */
export function createFeishuSync(config: FeishuConfig, deps: FeishuDeps = {}): FeishuSync {
  /**
   * 通用 upsert：按 matchField 的值找现有行，有则 PUT 覆盖 fields，无则 POST 新增。
   * 物料（物料编码）、BOM（BOM编号）、流程节点（关联单号）都走这一条路径，幂等语义完全一致。
   */
  async function upsertFields(
    fields: Record<string, unknown>,
    matchField: string,
    matchValue: string,
    label = 'key',
  ): Promise<SyncResult> {
    const log = deps.log ?? noop;
    try {
      if (!matchValue) {
        return { ok: false, action: 'skip', detail: `缺少 ${matchField}，无法作为幂等键` };
      }

      const token = await getTenantToken(config, deps);
      const found = await findRecordId(config, deps, token, matchField, matchValue);
      if (found.detail) return { ok: false, action: 'failed', detail: found.detail };

      if (found.recordId) {
        const response = await callWithRetry(
          deps,
          `${recordsUrl(config, deps)}/${found.recordId}`,
          { method: 'PUT', headers: authHeaders(token), body: JSON.stringify({ fields }) },
          '更新记录',
        );
        if (!response.ok) {
          return { ok: false, action: 'failed', detail: `更新记录失败：${response.detail}` };
        }
        log(`[同步] 飞书更新成功 ${label}=${matchValue} record_id=${found.recordId}`);
        return { ok: true, action: 'update', detail: `record_id=${found.recordId}` };
      }

      const response = await callWithRetry(
        deps,
        recordsUrl(config, deps),
        { method: 'POST', headers: authHeaders(token), body: JSON.stringify({ fields }) },
        '新增记录',
      );
      if (!response.ok) {
        return { ok: false, action: 'failed', detail: `新增记录失败：${response.detail}` };
      }
      const recordId = response.body?.data?.record?.record_id;
      log(`[同步] 飞书新增成功 ${label}=${matchValue} record_id=${String(recordId ?? '?')}`);
      return { ok: true, action: 'create', detail: `record_id=${String(recordId ?? '')}` };
    } catch (error) {
      // 兜住一切：鉴权抛错、JSON 解析异常、字段类型不匹配……都不许冒到发布流程
      const detail = errorMessage(error);
      log(`[同步] 飞书同步异常 ${label}=${matchValue || '?'}：${detail}`);
      return { ok: false, action: 'failed', detail };
    }
  }

  return {
    async syncMaterial(payload: SyncPayload): Promise<SyncResult> {
      return upsertFields(toFeishuFields(payload), '物料编码', payload?.mat_code ?? '', 'mat_code');
    },
    upsertFields,
  };
}

