 
import type { Db } from '../../core/database';
import { formatBeijingTime } from '../../core/time';
import { createFeishuSync, resetFeishuTokenCache, type FeishuConfig, type FeishuSync } from './sync-feishu';
import { createWorkbuddySync, renderBomMarkdown, renderWorkflowMarkdown, type WorkbuddyConfig, type WorkbuddySync } from './sync-workbuddy';
import { defaultOutboxRoot } from './outbox';
import { audit } from './audit';
import { isOutboundEnabled, outboundSkipDetail, outboundStatus } from './outbound-policy';

 
export type SyncAction = 'create' | 'update' | 'queued' | 'skip' | 'failed';

/** 对外唯一的结果形状：不抛异常，全靠它表达成败 */
export type SyncResult = { ok: boolean; action: SyncAction; detail: string };

/** fetch 类型别名：测试注入 mock 时用它对齐签名 */
export type Fetcher = typeof fetch;

/** 一条发布状态的同步载荷（字段名与飞书列一一对应，见 sync-feishu.ts 的映射） */
export type SyncPayload = {
  mat_code: string;
  mat_name: string;
  mat_spec: string;
  mat_type: string;
  ctrl_level: string;
  lc_stage: string;
  current_version: string | null;
  updated_at: string;
};

/** 物料实体里同步需要的字段（结构化类型，不 import service.ts，避免与并行改造互相牵连） */
export type MaterialLike = {
  mat_code?: string | null;
  mat_name?: string | null;
  mat_spec?: string | null;
  mat_type?: string | null;
  ctrl_level?: string | null;
  lc_stage?: string | null;
  current_version?: string | null;
  updated_at?: string | null;
};

export type SyncOptions = {
  /** 注入 fetch（测试用）；不传走 globalThis.fetch */
  fetcher?: Fetcher;
  /** 日志出口，默认写 stdout；测试里可以收集起来断言 */
  logger?: (line: string) => void;
   
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  retryDelaysMs?: number[];
  /** 失败后是否自动排一次后台重试，默认 true；测试里关掉避免定时器干扰 */
  autoRetry?: boolean;
  /** 内部用：失败是否入重试队列，默认 true */
  enqueueOnFailure?: boolean;
  /** 内部用：重试队列最大次数，默认 3 */
  maxQueueAttempts?: number;
  /** 内部用：覆盖飞书数据表 id（BOM 表 / 流程表各用各的） */
  feishuTableId?: string;
  /** 内部用：同一实体的串行执行与重试代次，不由业务调用方设置。 */
  queueToken?: symbol;
  serialized?: boolean;
};

export type SyncConfig = {
  feishu: FeishuConfig | null;
  workbuddy: WorkbuddyConfig | null;
  missingFeishu: string[];
  missingWorkbuddy: string[];
   
  outboundEnabled: boolean;
  /** 开关判定依据（进日志，便于排查"为什么没同步"） */
  outboundReason: string;
};

/** 结果整体：两个通道各一份，互不影响 */
export type SyncOutcome = { feishu: SyncResult; workbuddy: SyncResult };

const MAX_QUEUE_ATTEMPTS = 3;
/** 失败入队后延迟多久自动重试（毫秒） */
const AUTO_RETRY_DELAY_MS = 30_000;

type QueueEntry = {
  /** 幂等键：物料用 mat_code，BOM 用 bom_no，流程节点用 实体:单号:节点 */
  key: string;
   
  label: string;
  attempts: number;
  token: symbol;
  /** 重试时重新跑整套通道逻辑（重新读配置、重新取 token） */
  retry: (options: SyncOptions) => Promise<SyncOutcome>;
};

const queue: QueueEntry[] = [];
const latestTokens = new Map<string, symbol>();
const runningByKey = new Map<string, Promise<SyncOutcome>>();
const flushingTokens = new Set<symbol>();
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimerOptions: SyncOptions = {};
const warned: Record<'all' | 'feishu' | 'workbuddy', boolean> = { all: false, feishu: false, workbuddy: false };

function defaultLogger(line: string): void {
  process.stdout.write(`${line}\n`);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

const SKIP_UNCONFIGURED = '未配置同步凭据，跳过';

/**
 * 读配置。每次都实时读 process.env，方便测试改环境、也方便运维改完重启即可生效。
 * 任一通道缺字段 → 该通道为 null，并把缺的变量名记下来，便于日志指明到底缺什么。
 */
 
export function skipExternalSyncIfAnchored(db: Db, type: 'material' | 'bom', id: number): boolean {
  const row = db
    .prepare('SELECT 1 FROM ws_object_owner WHERE object_type = $1 AND object_id = $2')
    .get(type, id);
  if (!row) return false;
  audit(db, {
    entity_type: type,
    entity_id: id,
    action: 'sync_skipped',
    before_value: null,
    after_value: null,
    operator: 'system',
    entry_point: 'sync/external',
    reason: '带锚点的受管对象本轮不推送外部系统（R10A 出口保护）',
  });
  return true;
}

export function readSyncConfig(env: NodeJS.ProcessEnv = process.env): SyncConfig {
  const missingFeishu: string[] = [];
  const feishuValues: Record<string, string> = {};
  for (const key of ['FEISHU_APP_ID', 'FEISHU_APP_SECRET', 'FEISHU_APP_TOKEN', 'FEISHU_TABLE_ID']) {
    const value = (env[key] ?? '').trim();
    if (!value) missingFeishu.push(key);
    feishuValues[key] = value;
  }

  const missingWorkbuddy: string[] = [];
  const workbuddyValues: Record<string, string> = {};
   
  // 唯一会缺的是显式关闭：WORKBUDDY_OUTBOX_ENABLED=false（离线演示或纯飞书部署时用）。
  for (const key of ['WORKBUDDY_OUTBOX_ENABLED']) {
    const value = (env[key] ?? '').trim();
    workbuddyValues[key] = value;
  }
  const workbuddyDisabled = workbuddyValues.WORKBUDDY_OUTBOX_ENABLED === 'false';
  if (workbuddyDisabled) missingWorkbuddy.push('WORKBUDDY_OUTBOX_ENABLED=false');

  const feishu: FeishuConfig | null = missingFeishu.length
    ? null
    : {
        appId: feishuValues.FEISHU_APP_ID,
        appSecret: feishuValues.FEISHU_APP_SECRET,
        appToken: feishuValues.FEISHU_APP_TOKEN,
        tableId: feishuValues.FEISHU_TABLE_ID,
      };

  const workbuddy: WorkbuddyConfig | null = workbuddyDisabled
    ? null
    : { root: defaultOutboxRoot() };

  const outbound = outboundStatus(env);

  return {
    feishu,
    workbuddy,
    missingFeishu,
    missingWorkbuddy,
    outboundEnabled: outbound.enabled,
    outboundReason: outbound.reason,
  };
}

/**
 * 是否至少有一个通道配置完整**且外发开关已打开**。
 * 只算"配了凭据"是不够的：开关关着就不该走同步逻辑。
 */
export function isSyncConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const config = readSyncConfig(env);
  return config.outboundEnabled && Boolean(config.feishu || config.workbuddy);
}

/** 物料实体 → 同步载荷 */
export function toSyncPayload(material: MaterialLike, updatedAt?: string): SyncPayload {
  return {
    mat_code: (material.mat_code ?? '').trim(),
    mat_name: material.mat_name ?? '',
    mat_spec: material.mat_spec ?? '',
    mat_type: material.mat_type ?? '',
    ctrl_level: material.ctrl_level ?? '',
    lc_stage: material.lc_stage ?? '',
    current_version: material.current_version ?? null,
    updated_at: updatedAt ?? material.updated_at ?? new Date().toISOString(),
  };
}

function warnOnce(key: 'all' | 'feishu' | 'workbuddy', line: string, log: (line: string) => void): void {
  if (warned[key]) return;
  warned[key] = true;
  log(line);
}

function releaseSyncKey(key: string, token: symbol): void {
  if (latestTokens.get(key) === token && !runningByKey.has(key)
    && !flushingTokens.has(token) && !queue.some((entry) => entry.key === key)) {
    latestTokens.delete(key);
  }
}

/** 同一镜像按发布调用顺序写入；新发布同时作废尚未完成的旧重试。 */
function serializePublished(
  key: string,
  options: SyncOptions,
  work: (options: SyncOptions) => Promise<SyncOutcome>,
): Promise<SyncOutcome> {
  const token = options.queueToken ?? Symbol(key);
  if (!options.queueToken) {
    latestTokens.set(key, token);
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      if (queue[index].key === key) queue.splice(index, 1);
    }
  }
  const run = () => {
    if (latestTokens.get(key) !== token) {
      const skipped: SyncResult = { ok: true, action: 'skip', detail: '已有更新的发布，跳过旧重试' };
      return Promise.resolve({ feishu: skipped, workbuddy: skipped });
    }
    return work({ ...options, queueToken: token, serialized: true });
  };
  const previous = runningByKey.get(key);
  const running = previous ? previous.then(run, run) : run();
  runningByKey.set(key, running);
  return running.finally(() => {
    if (runningByKey.get(key) === running) runningByKey.delete(key);
    releaseSyncKey(key, token);
  });
}

function enqueue(key: string, label: string, token: symbol, retry: (options: SyncOptions) => Promise<SyncOutcome>): void {
  // 旧请求可能比新发布晚结束；不能让迟到的失败重新排进队列。
  if (latestTokens.get(key) !== token) return;
  const existing = queue.find((entry) => entry.key === key);
  if (existing) {
    existing.retry = retry; // 同一个键只留最新一次重试动作，重试时自然用最新数据
    return;
  }
  queue.push({ key, label, attempts: 0, token, retry });
}

function scheduleAutoRetry(options: SyncOptions): void {
  if (retryTimer) return;
  retryTimerOptions = { ...options, autoRetry: false };
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void flushSyncQueue(retryTimerOptions).catch(() => {
      /* 队列自身已收敛，兜一层防止 unhandled rejection */
    });
  }, AUTO_RETRY_DELAY_MS);
  (retryTimer as { unref?: () => void }).unref?.();
}

function clearAutoRetry(): void {
  if (!retryTimer) return;
  clearTimeout(retryTimer);
  retryTimer = null;
}

/** 一次同步要执行的"两个通道各做什么"，由各入口函数提供 */
type ChannelTask = {
  feishu: (client: FeishuSync) => Promise<SyncResult>;
  workbuddy: (client: WorkbuddySync) => Promise<SyncResult>;
};

/**
 * 跑双通道：读配置 → 并发执行 → Promise.allSettled 兜底。
 * 未配置的通道直接 skip（只告警一次），任一通道抛异常都收敛成 failed 结果，永不 throw。
 */
async function runChannels(task: ChannelTask, options: SyncOptions, log: (line: string) => void): Promise<SyncOutcome> {
  const config = readSyncConfig();

   
  if (!config.outboundEnabled) {
    warnOnce('all', `[同步] ${outboundSkipDetail()}，跳过全部外发`, log);
    const skip: SyncResult = { ok: false, action: 'skip', detail: outboundSkipDetail() };
    return { feishu: skip, workbuddy: skip };
  }

  if (!config.feishu && !config.workbuddy) {
    warnOnce(
      'all',
      `[同步] 未配置飞书/WorkBuddy 凭据（缺 ${[...config.missingFeishu, ...config.missingWorkbuddy].join('、')}），跳过同步`,
      log,
    );
    return {
      feishu: { ok: false, action: 'skip', detail: SKIP_UNCONFIGURED },
      workbuddy: { ok: false, action: 'skip', detail: SKIP_UNCONFIGURED },
    };
  }

  const deps = {
    fetcher: options.fetcher,
    timeoutMs: options.timeoutMs,
    retryDelaysMs: options.retryDelaysMs,
    sleep: options.sleep,
    log,
  };

  const runFeishu = async (): Promise<SyncResult> => {
    if (!config.feishu) {
      warnOnce('feishu', `[同步] 未配置飞书凭据（缺 ${config.missingFeishu.join('、')}），跳过飞书同步`, log);
      return { ok: false, action: 'skip', detail: SKIP_UNCONFIGURED };
    }
    try {
      const feishuConfig = options.feishuTableId ? { ...config.feishu, tableId: options.feishuTableId } : config.feishu;
      return await task.feishu(createFeishuSync(feishuConfig, deps));
    } catch (error) {
      return { ok: false, action: 'failed', detail: errorMessage(error) };
    }
  };

  const runWorkbuddy = async (): Promise<SyncResult> => {
    if (!config.workbuddy) {
      warnOnce('workbuddy', `[同步] 未配置 WorkBuddy 凭据（缺 ${config.missingWorkbuddy.join('、')}），跳过 WorkBuddy 同步`, log);
      return { ok: false, action: 'skip', detail: SKIP_UNCONFIGURED };
    }
    try {
      return await task.workbuddy(createWorkbuddySync(config.workbuddy, deps));
    } catch (error) {
      return { ok: false, action: 'failed', detail: errorMessage(error) };
    }
  };

  const settled = await Promise.allSettled([runFeishu(), runWorkbuddy()]);
  const pick = (index: 0 | 1): SyncResult => {
    const item = settled[index];
    if (item.status === 'fulfilled') return item.value;
    log(`[同步] 通道异常：${errorMessage(item.reason)}`);
    return { ok: false, action: 'failed', detail: errorMessage(item.reason) };
  };

  return { feishu: pick(0), workbuddy: pick(1) };
}

function isFailedOutcome(outcome: SyncOutcome): boolean {
  return (!outcome.feishu.ok && outcome.feishu.action === 'failed')
    || (!outcome.workbuddy.ok && outcome.workbuddy.action === 'failed');
}

/**
 * 同步一条已发布物料（发布、升版都走这里）。
 *
 * 并发推两个通道，用 Promise.allSettled 兜住任何一侧的意外抛出；
 * 返回结构化结果，永不 throw。
 */
export async function syncMaterialPublished(payload: SyncPayload, options: SyncOptions = {}): Promise<SyncOutcome> {
  const key = `material:${payload.mat_code}`;
  if (!options.serialized) return serializePublished(key, options, (next) => syncMaterialPublished(payload, next));
  const log = options.logger ?? defaultLogger;
  const outcome = await runChannels(
    {
      feishu: (client) => client.syncMaterial(payload),
      workbuddy: (client) => client.syncMaterial(payload),
    },
    options,
    log,
  );

  if (isFailedOutcome(outcome)) {
    log(`[同步] mat_code=${payload.mat_code} 同步未全部成功：飞书=${outcome.feishu.action}/${outcome.feishu.detail}，WorkBuddy=${outcome.workbuddy.action}/${outcome.workbuddy.detail}`);
    if (options.enqueueOnFailure !== false) {
      enqueue(key, `mat_code=${payload.mat_code}`, options.queueToken!, (retryOptions) => syncMaterialPublished(payload, retryOptions));
      if (options.autoRetry !== false) scheduleAutoRetry(options);
    }
  }

  return outcome;
}

/* ────────────────────────── BOM 发布 ────────────────────────── */

/** 一条 BOM 发布状态的同步载荷 */
export type BomSyncPayload = {
  bom_no: string;
  parent_code: string;
  bom_type: string;
  version: string;
  lc_stage: string;
  status: string;
  line_count: number | null;
  updated_at: string;
};

/** BOM 实体里同步需要的字段（结构化类型，不 import bom.ts，避免形成循环依赖） */
export type BomLike = {
  bom_no?: string | null;
  parent_code?: string | null;
  parent_mat_code?: string | null;
  bom_type?: string | null;
  version?: string | null;
  lc_stage?: string | null;
  status?: string | null;
  updated_at?: string | null;
};

/** BOM 实体 → 同步载荷 */
export function toBomSyncPayload(bom: BomLike, lineCount?: number | null, updatedAt?: string): BomSyncPayload {
  return {
    bom_no: (bom.bom_no ?? '').trim(),
    parent_code: (bom.parent_code ?? bom.parent_mat_code ?? '').trim(),
    bom_type: bom.bom_type ?? '',
    version: bom.version ?? '',
    lc_stage: bom.lc_stage ?? '',
    status: bom.status ?? 'released',
    line_count: lineCount ?? null,
    updated_at: updatedAt ?? bom.updated_at ?? new Date().toISOString(),
  };
}

 
export function toFeishuBomFields(payload: BomSyncPayload): Record<string, unknown> {
  return {
    BOM编号: payload.bom_no,
    父项物料: payload.parent_code,
    BOM类型: payload.bom_type,
    版本: payload.version,
    生命周期阶段: payload.lc_stage,
    状态: payload.status,
    行数: payload.line_count ?? 0,
    发布时间: formatBeijingTime(payload.updated_at),
  };
}

/** BOM 资料的文档标题（幂等键） */
export function bomDocumentTitle(bomNo: string): string {
  return `BOM-${bomNo}`;
}

 
export async function syncBomPublished(payload: BomSyncPayload, options: SyncOptions = {}): Promise<SyncOutcome> {
  const key = `bom:${payload.bom_no}`;
  if (!options.serialized) return serializePublished(key, options, (next) => syncBomPublished(payload, next));
  const log = options.logger ?? defaultLogger;

  // BOM 表可以单独配置；没配就复用主表（任务书只要求一张表时也能跑）
  const bomTableId = (process.env.FEISHU_BOM_TABLE_ID ?? '').trim();

  const outcome = await runChannels(
    {
      feishu: (client) => client.upsertFields(toFeishuBomFields(payload), 'BOM编号', payload.bom_no, 'bom_no'),
      workbuddy: (client) => client.upsertDocument({
        title: bomDocumentTitle(payload.bom_no),
        content: JSON.stringify(payload),
        markdown: renderBomMarkdown(payload),
        type: 'bom',
        tags: ['BOM', '已发布'],
      }),
    },
    { ...options, feishuTableId: bomTableId || undefined },
    log,
  );

  if (isFailedOutcome(outcome)) {
    log(`[同步] bom_no=${payload.bom_no} 同步未全部成功：飞书=${outcome.feishu.action}/${outcome.feishu.detail}，WorkBuddy=${outcome.workbuddy.action}/${outcome.workbuddy.detail}`);
    if (options.enqueueOnFailure !== false) {
      enqueue(key, `bom_no=${payload.bom_no}`, options.queueToken!, (retryOptions) => syncBomPublished(payload, retryOptions));
      if (options.autoRetry !== false) scheduleAutoRetry(options);
    }
  }

  return outcome;
}

/* ────────────────────── 流程过节点 ────────────────────── */

/** 一条流程节点的同步载荷：只同步"过节点"（审核通过/发布完成），不推中间态 */
export type WorkflowSyncPayload = {
  /** 业务实体类型，如 material / bom / ecn */
  entity: string;
  /** 业务单号，如物料编码、BOM 编号、ECN 号 */
  entity_no: string;
  /** 刚过的节点名，如 审核通过 / 已发布 */
  node: string;
  /** 节点后状态 */
  status: string;
  operator: string;
  updated_at: string;
};

/** 流程节点 → 飞书列（需单独配置流程表 FEISHU_WORKFLOW_TABLE_ID；未配置时该通道 skip） */
export function toFeishuWorkflowFields(payload: WorkflowSyncPayload): Record<string, unknown> {
  return {
    关联单号: payload.entity_no,
    业务类型: payload.entity,
    流程节点: payload.node,
    状态: payload.status,
    处理人: payload.operator,
    更新时间: payload.updated_at,
  };
}

 
export async function syncWorkflowNode(payload: WorkflowSyncPayload, options: SyncOptions = {}): Promise<SyncOutcome> {
  // 两个通道现有镜像都按单号覆盖，因此不同节点也要串行写同一镜像。
  const mirrorKey = `workflow:${payload.entity_no}`;
  if (!options.serialized) return serializePublished(mirrorKey, options, (next) => syncWorkflowNode(payload, next));
  const log = options.logger ?? defaultLogger;
  const workflowTableId = (process.env.FEISHU_WORKFLOW_TABLE_ID ?? '').trim();
  const workflowTableConfigured = Boolean(workflowTableId);
  const key = `${payload.entity}:${payload.entity_no}:${payload.node}`;

  const outcome = await runChannels(
    {
      feishu: async (client) => {
        if (!workflowTableConfigured) {
          // 主表是物料表，写流程节点会污染物料行；没配流程表就明确跳过，不算失败
          return { ok: false, action: 'skip', detail: '未配置 FEISHU_WORKFLOW_TABLE_ID，流程节点不同步飞书' };
        }
        return client.upsertFields(toFeishuWorkflowFields(payload), '关联单号', payload.entity_no, 'entity_no');
      },
      workbuddy: (client) => client.upsertDocument({
        title: `流程-${payload.entity_no}`,
        content: JSON.stringify(payload),
        markdown: renderWorkflowMarkdown(payload),
        type: 'workflow',
        tags: ['流程', payload.node],
      }),
    },
    { ...options, feishuTableId: workflowTableId || undefined },
    log,
  );

  if (isFailedOutcome(outcome)) {
    log(`[同步] ${key} 流程节点同步未成功：飞书=${outcome.feishu.detail}，WorkBuddy=${outcome.workbuddy.detail}`);
    if (options.enqueueOnFailure !== false) {
      enqueue(mirrorKey, `workflow=${key}`, options.queueToken!, (retryOptions) => syncWorkflowNode(payload, retryOptions));
      if (options.autoRetry !== false) scheduleAutoRetry(options);
    }
  }

  return outcome;
}

/** 队列里待重试的条数（诊断/测试用） */
export function pendingSyncCount(): number {
  return queue.length;
}

/**
 * 把重试队列跑一遍（测试用，也可由定时器/运维手动触发）。
 * 每条最多重试 3 次，超了丢弃并记日志 —— 宁可丢一条备份数据，也不让队列无限增长。
 */
export async function flushSyncQueue(options: SyncOptions = {}): Promise<void> {
  const log = options.logger ?? defaultLogger;
  const maxAttempts = options.maxQueueAttempts ?? MAX_QUEUE_ATTEMPTS;

   
  // 留着它只会在开关打开后补发一批"关闭期间"的旧数据，那不是运维的本意。
  if (!isOutboundEnabled()) {
    const dropped = queue.length;
    queue.length = 0;
    clearAutoRetry();
    if (dropped > 0) log(`[同步] ${outboundSkipDetail()}，已丢弃 ${dropped} 条待重试记录（不补发）`);
    return;
  }

  if (queue.length === 0) return;

  const pending = queue.splice(0, queue.length);
  pending.forEach((entry) => flushingTokens.add(entry.token));
  for (const entry of pending) {
    try {
      if (latestTokens.get(entry.key) !== entry.token) continue;
      if (entry.attempts >= maxAttempts) {
        log(`[同步] 放弃重试 ${entry.label}（已达 ${maxAttempts} 次）`);
        continue;
      }
      const outcome = await entry.retry({ ...options, enqueueOnFailure: false, serialized: false, queueToken: entry.token });
      if (latestTokens.get(entry.key) !== entry.token) continue;
      const ok = (outcome.feishu.ok || outcome.feishu.action === 'skip')
        && (outcome.workbuddy.ok || outcome.workbuddy.action === 'skip');
      if (ok) {
        log(`[同步] 重试成功 ${entry.label}（第 ${entry.attempts + 1} 次）`);
        continue;
      }
      entry.attempts += 1;
      if (entry.attempts >= maxAttempts) {
        log(`[同步] 放弃重试 ${entry.label}（已失败 ${entry.attempts} 次）`);
      } else {
        queue.push(entry);
      }
    } finally {
      flushingTokens.delete(entry.token);
      releaseSyncKey(entry.key, entry.token);
    }
  }
}

/** 清空模块状态：重试队列、定时器、告警去重标记、飞书 token 缓存。测试与凭据轮换用 */
export function resetSyncState(): void {
  queue.length = 0;
  latestTokens.clear();
  runningByKey.clear();
  flushingTokens.clear();
  clearAutoRetry();
  warned.all = false;
  warned.feishu = false;
  warned.workbuddy = false;
  resetFeishuTokenCache();
}
