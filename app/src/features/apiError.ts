 

export type ApiFailure = {
  status: number;
  title: string;
  detail: string;
  code?: string;
};

export async function readApiFailure(response: Response): Promise<ApiFailure> {
  const body = await response.json().catch(() => null) as
    | { title?: string; detail?: string; message?: string; code?: string }
    | null;
  return {
    status: response.status,
    title: body?.title ?? `请求失败（${response.status}）`,
    detail: String(body?.detail ?? body?.message ?? '').trim(),
    code: body?.code,
  };
}

/**
 * 把状态码翻译成"用户能照着做"的话。
 *
 * 503 特殊：它不是"你做错了"，而是"现在写不进去，等一下原样再来一次"——
 * 页面必须给一个能点的重试，而不是让用户自己猜要不要重填。
 */
export function describeFailure(failure: ApiFailure): {
  text: string;
  retryable: boolean;
  tone: 'error' | 'warning';
} {
  if (failure.status === 503 || failure.code === 'DB_BUSY') {
    return {
      tone: 'warning',
      retryable: true,
      text: '服务繁忙：刚刚有其他写入占用了数据库，本次没有写入任何数据。可以点「重试」原样再来一次，不用重新填。',
    };
  }
  if (failure.status === 403) {
    return { tone: 'error', retryable: false, text: failure.detail || '没有权限执行这一步；请联系项目管理员授权。' };
  }
  if (failure.status === 409) {
    return { tone: 'error', retryable: false, text: failure.detail || '业务规则冲突：请按提示处理后重试。' };
  }
  if (failure.status === 404) {
    return { tone: 'error', retryable: false, text: failure.detail || '对象不存在或无权访问。' };
  }
  if (failure.status === 400) {
    return { tone: 'error', retryable: false, text: failure.detail || '请求不合法：请按提示修改后重试。' };
  }
  return { tone: 'error', retryable: false, text: failure.detail || failure.title };
}
