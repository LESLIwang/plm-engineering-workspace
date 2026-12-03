import { useApi } from '../../hooks';
import type { ManagedFolderResponse } from '../../../shared/types';

 

const LAST_FOLDER_KEY = 'plm.managedFolder.last';

export function readLastFolderId(): number | null {
  try {
    const raw = window.localStorage.getItem(LAST_FOLDER_KEY);
    const id = raw ? Number(raw) : NaN;
    return Number.isInteger(id) && id > 0 ? id : null;
  } catch {
    // 隐私模式/禁用存储：没有记忆也能用，不能因此白屏
    return null;
  }
}

export function rememberFolderId(folderId: number | null): void {
  try {
    if (folderId && folderId > 0) window.localStorage.setItem(LAST_FOLDER_KEY, String(folderId));
    else window.localStorage.removeItem(LAST_FOLDER_KEY);
  } catch {
    /* 忽略：只是预填，不承担一致性 */
  }
}

/** 幂等编号：浏览器有 crypto.randomUUID 就用它，否则退化成时间戳 + 随机串 */
export function newRequestId(): string {
  try {
    if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return `req-${crypto.randomUUID()}`;
  } catch {
    /* 落到下面的兜底 */
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 候选目录。
 *
 * 一次取回（上限 200）后在本地过滤 —— 搜索时选中项不会"消失"，也不用为每个按键发请求。
 * `policy` 由服务端给出，界面据此决定是否标必填；真正的必填校验在服务端。
 */
export function useManagedFolders() {
  const request = useApi<ManagedFolderResponse>('/md/ownership/folders?limit=200');
  return {
    policy: request.data?.policy ?? null,
    items: request.data?.items ?? [],
    loading: request.loading,
    error: request.error,
    reload: request.reload,
  };
}
