import type { ApiError } from '../../api';
import type { Clipboard } from './clipboard';

export const BATCH_OBJECT_UNUSABLE_CODE = 'BATCH_OBJECT_UNUSABLE';

export type BatchRejectionNotice = {
  mode: Clipboard['mode'];
  title: '本批未移动任何项' | '本批未新增任何引用或文件夹副本';
  outcome: string;
  reason: string;
  selectedNames: string[];
  suggestion: string;
};

/**
 * 批量事务被服务端按当前授权拒绝后的说明。
 *
 * 只展示操作者发起操作时已经看见并选中的名称。隐藏对象是否存在、数量和身份
 * 均不进入提示；无效、撤权与不可访问共用同一条原因。
 */
export function batchRejectionNotice(clipboard: Clipboard, error: unknown): BatchRejectionNotice | null {
  const apiError = error as Partial<ApiError> | null;
  // 该机器码只由批量服务端预检返回；普通 403/404 仍按原权限错误处理，
  // 不得据此声称一次批量事务“已拒绝”或“已回滚”。
  const rejected = apiError?.status === 409 && apiError.code === BATCH_OBJECT_UNUSABLE_CODE;
  if (!rejected) return null;

  const selectedNames = clipboard.items.map((item) => item.name);
  if (clipboard.mode === 'cut') {
    return {
      mode: 'cut',
      title: '本批未移动任何项',
      outcome: '服务端没有移动所选内容，各源位置保持不变。',
      reason: '服务端按现有授权拒绝了本次移动。所选目录或对象可能已无效、已撤权或无法访问。',
      selectedNames,
      suggestion: '确认来源目录允许移动后重试；也可只选择有权移动的资料分别整理。',
    };
  }
  return {
    mode: 'copy',
    title: '本批未新增任何引用或文件夹副本',
    outcome: '服务端没有在目标目录新增引用或文件夹副本，源位置保持不变。',
    reason: '服务端按现有授权拒绝了本次复制。所选目录或对象可能已无效、已撤权或无法访问。',
    selectedNames,
    suggestion: '确认来源可读取、目标目录允许新增后重试；也可只选择有权复制的资料分别整理。',
  };
}
