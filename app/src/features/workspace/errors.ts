import { ApiError } from '../../api';

 
export type WorkspaceErrorKind = 'network' | 'auth' | 'forbidden' | 'stale' | 'conflict' | 'missing' | 'server' | 'unknown';

export type WorkspaceErrorInfo = {
  kind: WorkspaceErrorKind;
  /** 面向用户的一句话 */
  title: string;
  /** 建议动作；无建议时为空 */
  hint: string;
  status: number;
  detail: string;
  /** 是否值得让用户"刷新后重试" */
  retryable: boolean;
  requestId?: string;
};

export function classifyError(error: unknown): WorkspaceErrorInfo {
  const status = error instanceof ApiError ? error.status : 0;
  const detail = error instanceof Error ? error.message : String(error ?? '');
  const requestId = error instanceof ApiError ? error.requestId : undefined;

  if (!(error instanceof ApiError)) {
    return { kind: 'unknown', title: '操作未完成', hint: '请重试；若持续出现，请记录操作步骤。', status, detail, retryable: true, requestId };
  }

  switch (status) {
    case 0:
      return { kind: 'network', title: '网络连接失败', hint: '请检查网络后重试，已填写内容会保留。', status, detail: '无法连接到服务器，请检查网络后重试。', retryable: true, requestId };
    case 401:
      return { kind: 'auth', title: '登录状态已失效', hint: '重新登录后再试。', status, detail, retryable: false, requestId };
    case 403:
      return { kind: 'forbidden', title: '没有权限执行该操作', hint: '你的权限可能刚被调整。刷新后再试；仍被拒绝请找项目管理员。', status, detail, retryable: true, requestId };
    case 404:
      return { kind: 'missing', title: '对象不存在或已不可见', hint: '刷新后确认它还在原位置。', status, detail, retryable: true, requestId };
    case 409:
       
      // 文案改一个词分类就翻，而且"判不准时按 stale 处理"会误导用户反复刷新。
      // - ACL_EPOCH_STALE：授权纪元已变化 → 重新读取后再让用户重试；
      // - 其余（BUSINESS_CONFLICT 等）一律是业务冲突：改输入，不换 request_id 重试。
      //   物料/BOM 乐观锁冲突（MATERIAL_VERSION_CONFLICT / BOM_VERSION_CONFLICT）
      //   由编辑弹窗自己按 code 接管，这里统一按业务冲突归类即可。
      if (error.code === 'ACL_EPOCH_STALE') {
        return { kind: 'stale', title: '授权已变化', hint: '已重新读取最新数据，请确认后再操作一次。', status, detail, retryable: true, requestId };
      }
      return { kind: 'conflict', title: '当前状态不允许该操作', hint: '按提示修改后重试。', status, detail, retryable: false, requestId };
    default:
      if (status >= 500) {
        return { kind: 'server', title: '服务暂时不可用', hint: '稍后重试；重复出现请联系维护人员。', status, detail: '服务暂时不可用，请稍后重试。已填写内容会保留。', retryable: true, requestId };
      }
      return { kind: 'unknown', title: '操作未完成', hint: '请重试；若持续出现，请记录操作步骤。', status, detail, retryable: true, requestId };
  }
}

/** 授权版本过期：调用方应重新读取，然后让用户重新提交（不自动重放） */
export function isStale(error: unknown): boolean {
  return classifyError(error).kind === 'stale';
}

/** 权限类失败：调用方应刷新可见范围，保留用户输入与选择 */
export function isForbidden(error: unknown): boolean {
  const kind = classifyError(error).kind;
  return kind === 'forbidden' || kind === 'auth';
}
