import type { RevisionErpIdentityView } from './api';

/** 只对当前可见卡片查询变更标记，正常更新时延上限约为该间隔加一次请求耗时。 */
export const ERP_IDENTITY_POLL_MS = 5_000;

/** 连续失败后的下一次检查间隔；成功一次即回到正常间隔。 */
export const ERP_IDENTITY_ERROR_BACKOFF_MS = [10_000, 20_000, 40_000, 60_000] as const;

export type RevisionIdentityCardState =
  | { key: string; status: 'loading' | 'error'; data: null; error: string | null; syncedAt: null }
  | { key: string; status: 'ready'; data: RevisionErpIdentityView; error: null; syncedAt: string };

export function erpIdentityLoadingState(key: string): RevisionIdentityCardState {
  return { key, status: 'loading', data: null, error: null, syncedAt: null };
}

export function erpIdentityErrorState(key: string, error: string): RevisionIdentityCardState {
  return { key, status: 'error', data: null, error, syncedAt: null };
}

export function erpIdentityReadyState(
  key: string, data: RevisionErpIdentityView, syncedAt: string,
): RevisionIdentityCardState {
  return { key, status: 'ready', data, error: null, syncedAt };
}

export function revisionIdentityKey(materialId: number, revisionId: number | null): string {
  return `${materialId}:${revisionId ?? 'none'}`;
}

export function nextErpIdentityPollDelay(errorCount: number): number {
  if (!Number.isFinite(errorCount) || errorCount <= 0) return ERP_IDENTITY_POLL_MS;
  const index = Math.min(Math.floor(errorCount) - 1, ERP_IDENTITY_ERROR_BACKOFF_MS.length - 1);
  return ERP_IDENTITY_ERROR_BACKOFF_MS[index];
}

/** 防止乱序/错误响应把另一颗物料或另一个版本的码画到当前卡片。 */
export function isRevisionErpIdentityFor(
  data: Pick<RevisionErpIdentityView, 'materialId' | 'revisionId'> | null,
  materialId: number,
  revisionId: number | null,
): boolean {
  return revisionId !== null
    && data !== null
    && data.materialId === materialId
    && data.revisionId === revisionId;
}

/** 空/未知 token 不能证明未变化，调用方应做一次完整恢复读取。 */
export function erpIdentityTokenChanged(last: string | null, next: string | null): boolean {
  return !last || !next || last !== next;
}
