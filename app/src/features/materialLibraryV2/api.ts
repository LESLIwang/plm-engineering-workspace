/**
 * 新物料库的请求封装 + **结果未知**的本地持久化。
 *
 * 三类动作的键纪律（与后端幂等语义对齐）：
 *  - 单建：`requestId` 在"一次表单内容"内稳定；网络结果未知时**原样重试**同一个 requestId；
 *    改动内容后视为新提交，换新 requestId。
 *  - 批量：`batchKey` + 每行 `operationKey` 在"一批内容"内稳定；未知时原样重试；
 *    修正内容后换新 batchKey 与新行键（属新提交）。
 *  - 未知状态的记录写 localStorage，刷新后仍能找回并继续用原键重试，不会悄悄新键重复建料。
 */
import { api, ApiError } from '../../api';
import type {
  MaterialPayload,
  PendingBasis,
  PendingWork,
  PreviewOptions,
  PreviewResult,
  V2BatchResult,
  V2CreateResult,
  V2Detail,
  V2ListPage,
  V2Options,
} from './types';

export type RequestStatus =
  | { kind: 'single' | 'batch'; requestId: string; state: 'completed'; materials: Array<{ materialId: number; plmNo: string; status: string }>; count: number }
  | { kind: 'single' | 'batch'; requestId: string; state: 'completed_hidden'; count: number; note?: string }
  | { kind: 'single' | 'batch'; requestId: string; state: 'pending'; note?: string }
  | { kind: 'single' | 'batch'; requestId: string; state: 'unknown'; note?: string };

export const v2Api = {
  options: () => api.get<V2Options>('/md/v2/options'),
  list: (params: { categoryPath?: string; q?: string; status?: string; limit?: number; offset?: number }) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '') continue;
      search.set(key, String(value));
    }
    const query = search.toString();
    return api.get<V2ListPage>(`/md/v2/materials${query ? `?${query}` : ''}`);
  },
  detail: (id: number) => api.get<V2Detail>(`/md/v2/materials/${id}`),
  create: (body: { requestId: string; payload: MaterialPayload; managedFolderId?: number | null; expectedRuleset?: { version: string; digest: string } }) =>
    api.post<V2CreateResult>('/md/v2/materials', body),
  batch: (body: { batchKey: string; lines: Array<{ lineNo: number; operationKey: string; payload: MaterialPayload; managedFolderId?: number | null }>; expectedRuleset?: { version: string; digest: string } }) =>
    api.post<V2BatchResult>('/md/v2/materials/batch', body),
  /** 只读核对：这个请求号在服务端有没有结果（会话限定，跨账号查不到） */
  requestStatus: (body: { kind: 'single' | 'batch'; requestId: string }) =>
    api.post<RequestStatus>('/md/v2/materials/request-status', body),
  rename: (id: number, body: { requestId: string; revisionId: number; newName: string; expectedRevision: number }) =>
    api.post<{ materialId: number; revisionId: number; name: string; lockVersion: number; replayed: boolean }>(`/md/v2/materials/${id}/rename`, body),
   
  revise: (id: number) =>
    api.post<{
      reused: boolean; materialId: number; plmNo: string; owner: string; canContinue: boolean;
      draft: { revisionId: number; revisionLabel: string | null; status: string } | null;
      source: { revisionLabel: string | null } | null;
      bom: { carried: number; differences: number } | null;
      notes: string[];
    }>(`/md/v2/materials/${id}/revisions/draft`, {}),
};

export const previewApi = {
  options: () => api.get<PreviewOptions>('/md/material-previews/options'),
  preview: (payload: MaterialPayload, expected: { rulesetVersion: string; rulesetDigest: string; categorySnapshotVersion: string; categorySnapshotDigest: string }) =>
    api.post<PreviewResult>('/md/material-previews', {
      contractVersion: 'material-preview/1.0',
      payload,
      expectedContext: expected,
    }),
};

/** 结果未知（网络中断 / 服务未响应）——不是业务拒绝，不能换键重来 */
export function isUnknownOutcome(error: unknown): boolean {
  return outcomeOf(error) === 'unknown';
}

/**
 * 把失败分成两类（B3D-FIX1）：**明确拒绝** vs **结果未知**。
 *
 * - `unknown`：请求可能已经写入，只是没拿到响应（断网、代理丢包、5xx 且不是"未开始写"的已知码）。
 *   这类必须保留待恢复记录、锁住原内容、用原键重试。
 * - `rejected`：服务端明确没写（校验失败、无权限、未就绪、状态冲突…），
 *   直接放开表单让用户改，不留"未决"。
 *
 * 判据是状态码 + 稳定机器码，不按中文文案猜。
 */
export function outcomeOf(error: unknown): 'unknown' | 'rejected' {
  if (!(error instanceof ApiError)) return 'rejected';
  if (error.status === 0) return 'unknown';
  if (error.status >= 500) {
    const definiteNoWrite = new Set([
      'MATERIAL_WRITE_NOT_READY', 'MATERIAL_READ_NOT_READY', 'FEATURE_DISABLED',
      'MATERIAL_WRITE_REQUEST_INVALID', 'MI_VALIDATION_FAILED',
    ]);
    return error.code && definiteNoWrite.has(error.code) ? 'rejected' : 'unknown';
  }
  return 'rejected';
}

export function newKey(prefix: string): string {
  const random = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    : Math.random().toString(36).slice(2, 14);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

const LEGACY_STORE_KEY = 'plm.materialV2.pending.v1';
const STORE_PREFIX = 'plm.materialV2.pending.v2';

 
export type PendingScope = { userId: number; dataScope: string };

export type PendingRecord = PendingWork & { scope: PendingScope; savedAt: string };

export type { PendingBatch, PendingSingle, PendingWork } from './types';

function isValidScope(scope: PendingScope | null | undefined): scope is PendingScope {
  return Boolean(scope
    && Number.isInteger(scope.userId) && scope.userId > 0
    && typeof scope.dataScope === 'string' && scope.dataScope.trim() !== '');
}

function storeKey(scope: PendingScope): string {
  return `${STORE_PREFIX}:${scope.dataScope}:${scope.userId}`;
}

function shapeOk(value: unknown): value is PendingWork {
  if (!value || typeof value !== 'object') return false;
  const work = value as PendingWork;
  if (work.kind === 'single') return Boolean(work.requestId && work.payload);
  if (work.kind === 'batch') return Boolean(work.batchKey && Array.isArray(work.lines) && work.lines.length > 0);
  return false;
}

/**
 * 读取当前账号在当前数据集里的未决记录。
 * 身份/数据集未就绪（`scope` 为空）时**一律返回 null**——不读、不猜、不迁移。
 */
export function readPending(scope: PendingScope | null): PendingWork | null {
  if (!isValidScope(scope)) return null;
  try {
    const raw = localStorage.getItem(storeKey(scope));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PendingRecord;
    const owner = parsed?.scope;
    if (!owner || owner.userId !== scope.userId || owner.dataScope !== scope.dataScope) return null;
    return shapeOk(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 写入/清除未决记录。返回是否落盘成功——**失败不能静默**：
 * 调用方必须改成"请勿刷新本页"的提示，不能宣称"刷新后还能恢复"。
 */
export function writePending(scope: PendingScope | null, work: PendingWork | null): { ok: boolean; reason?: string } {
  if (!isValidScope(scope)) return { ok: false, reason: '登录身份或数据集尚未就绪' };
  try {
    if (!work) localStorage.removeItem(storeKey(scope));
    else localStorage.setItem(storeKey(scope), JSON.stringify({ ...work, scope, savedAt: new Date().toISOString() }));
    return { ok: true };
  } catch {
    return { ok: false, reason: '浏览器本地存储不可用' };
  }
}

/**
 * 旧版（v1）缓存没有归属信息，无法判断属于哪个账号/哪个数据集。
 * 按总控要求：**不展示、不迁移**，安全清除并让调用方提示一次。
 */
/** 从当前选项里取"提交依据"快照；缺字段时写 null，不假装知道 */
export function basisOf(options: { context: { ruleset: { version: string; digest: string } | null; classification: { snapshot: { version: string; digest: string } | null } } }): PendingBasis {
  return {
    rulesetVersion: options.context.ruleset?.version ?? '',
    rulesetDigest: options.context.ruleset?.digest ?? '',
    categoryVersion: options.context.classification.snapshot?.version ?? null,
    categoryDigest: options.context.classification.snapshot?.digest ?? null,
    capturedAt: new Date().toISOString(),
  };
}

/** 依据是否仍与提交时一致；旧记录（无 basis）单独判定，不算"一致" */
export function basisState(pendingBasis: PendingBasis | undefined, current: PendingBasis): 'same' | 'changed' | 'missing' {
  if (!pendingBasis) return 'missing';
  const sameRuleset = pendingBasis.rulesetDigest === current.rulesetDigest;
  const sameCategory = (pendingBasis.categoryDigest ?? null) === (current.categoryDigest ?? null);
  return sameRuleset && sameCategory ? 'same' : 'changed';
}

export function clearLegacyPending(): boolean {
  try {
    if (localStorage.getItem(LEGACY_STORE_KEY) === null) return false;
    localStorage.removeItem(LEGACY_STORE_KEY);
    return true;
  } catch {
    return false;
  }
}

/** 错误文案：面向申请人，不铺开发细节；技术信息收进可展开的"详情" */
export function describeError(error: unknown): { text: string; detail?: string } {
  if (error instanceof ApiError) {
    if (error.status === 0) return { text: '网络中断，结果未知。请保持页面不要刷新，点"原样重试"用同一请求号重发。' };
    if (error.status === 401) return { text: '登录已失效，请重新登录后再试。' };
    if (error.status === 403) return { text: '当前账号没有该操作权限。' };
    if (error.code === 'MATERIAL_WRITE_NOT_READY') return { text: '服务端写入尚未就绪：分类批准或历史准备未完成，本次没有写入任何数据。', detail: error.message };
    if (error.code === 'MATERIAL_READ_NOT_READY') return { text: '服务端读取尚未就绪（schema 未安装），请联系管理员。', detail: error.message };
    if (error.code === 'FEATURE_DISABLED') return { text: '该功能在服务端默认关闭。' };
    if (error.code === 'MI_DUPLICATE_MATERIAL' || error.code === 'MI_OCCUPANCY_UNRESOLVED') return { text: error.message };
    if (error.code === 'MI_IDEMPOTENCY_CONFLICT') return { text: '同一请求号对应了不同内容。请作为新提交重试。', detail: error.message };
    if (error.code === 'MI_REVISION_CONFLICT') return { text: '这条草稿已被修改（锁版本不一致），已重新读取最新内容，请核对后再改。', detail: error.message };
    return { text: error.message || '请求失败', detail: error.requestId ? `请求号 ${error.requestId}` : undefined };
  }
  return { text: error instanceof Error ? error.message : '请求失败' };
}

/** 字段错误：把服务端 errors[].field 收敛成表单可显示的 map（只取首个） */
export function fieldErrorsOf(error: unknown): Record<string, string> {
  if (!(error instanceof ApiError)) return {};
  const map: Record<string, string> = {};
  for (const item of error.fields) {
    const field = String(item.field ?? '').replace(/^payload\./, '');
    if (field && !map[field]) map[field] = item.message;
  }
  return map;
}
