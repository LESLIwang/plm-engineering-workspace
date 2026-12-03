import type { ApiEnvelope, ApiErrorBody } from '../shared/types';

export class ApiError extends Error {
  status: number;
  /** 服务端稳定机器码（409 冲突类必带）；前端分流据此判断，不按中文文案正则 */
  code?: string;
  fields: NonNullable<ApiErrorBody['errors']>;
  requestId?: string;

  constructor(body: ApiErrorBody) {
    super(body.detail || body.title || '请求失败');
    this.name = 'ApiError';
    this.status = body.status;
    this.code = body.code;
    this.fields = body.errors ?? [];
    this.requestId = body.requestId;
  }
}

async function parseError(response: Response) {
  try {
    return new ApiError(await response.json() as ApiErrorBody);
  } catch {
    return new ApiError({ title: '请求失败', status: response.status, detail: `服务返回 ${response.status}` });
  }
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  // fetch 本身失败（断网、DNS、服务未启动）抛的是 TypeError，原始信息只有
  // 「Failed to fetch」——用户看不懂这是网络问题还是自己的操作错了。
   
  let response: Response;
  try {
    response = await fetch(`/api${path}`, { ...init, headers });
  } catch (error) {
     
    const detail = error instanceof Error ? `${error.message}（${String((error as { name?: string }).name ?? 'Error')}）` : String(error);
    throw new ApiError({
      status: 0,
      title: '网络连接失败',
      detail: `无法连接到服务器，或响应在传输中被中断。请检查网络，或稍后原样重试。${detail ? `\n原始信息：${detail}` : ''}`,
    });
  }
  if (!response.ok) throw await parseError(response);
  if (response.status === 204) return undefined as T;
   
  try {
    const body = await response.json() as ApiEnvelope<T>;
    return body.data;
  } catch {
    throw new ApiError({
      status: 0,
      title: '响应无法解析',
      detail: '服务端返回了无法解析的内容（可能传输被中断）。请用原请求号原样重试，不要凭猜测另建一条。',
    });
  }
}

export const api = {
  get: <T>(path: string, init?: RequestInit) => request<T>(path, init),
  post: <T>(path: string, body?: unknown) => request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) }),
  patch: <T>(path: string, body: unknown) => request<T>(path, { method: 'PATCH', body: JSON.stringify(body) }),
  put: <T>(path: string, body: unknown) => request<T>(path, { method: 'PUT', body: JSON.stringify(body) }),
  delete: <T = void>(path: string) => request<T>(path, { method: 'DELETE' }),
  upload: <T>(path: string, body: FormData) => request<T>(path, { method: 'POST', body }),
};

async function saveBlob(response: Response, fallbackName: string) {
  if (!response.ok) throw await parseError(response);
  const blob = await response.blob();
  const disposition = response.headers.get('Content-Disposition') ?? '';
  const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const plain = disposition.match(/filename="?([^";]+)"?/i)?.[1];
  const name = encoded ? decodeURIComponent(encoded) : plain || fallbackName;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export async function download(path: string, fallbackName: string) {
  await saveBlob(await fetch(`/api${path}`), fallbackName);
}

/** POST 后下载（单层清单需要提交保留/展开选择与历史原因，不能用 GET 拼长 query）。 */
export async function downloadPost(path: string, body: unknown, fallbackName: string) {
  await saveBlob(await fetch(`/api${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  }), fallbackName);
}

export const today = () => new Date().toISOString().slice(0, 10);
export const formatDate = (value?: string | null) => value ? new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value)) : '—';
export const formatDateTime = (value?: string | null) => value ? new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(value)) : '—';
export const formatBytes = (value: number) => {
  // 小于 1 KB 时不再折算成 "0.0 KB"——那会让人以为文件是空的（T 的 D4）
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
};
