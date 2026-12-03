import { api } from '../../api';
import type {
  ErpRecheckHistoryItem, ErpRecheckQueueItem, ErpRecheckRecord, JointPreview, JointSubmitResult,
  LegacyFirstQueueItem,
  ReleaseCandidate, ReleaseRequest, ReleaseTodos,
  SubmitResult, ReleaseItem, ReleasePublishQueue, ReleasePublishRecord, RevisionQueueItem, NextStep,
} from './types';

 
export const releaseApi = {
  candidates: () => api.get<{ items: ReleaseCandidate[] }>('/mr/candidates'),
  /**
   * 按永久 PLM 编号取候选（08）。
   * 返回同一条目形状；查不到与认不出的编号分别放在 unresolved / invalid 里，由界面点名。
   */
  byCodes: (codes: string) => api.get<{
    items: ReleaseCandidate[];
    unresolved: string[];
    invalid: string[];
     
    versionHints: Array<{ input: string; code: string; hint: string; found: boolean; revisionLabel: string | null; status: string | null; message: string }>;
  }>(`/mr/candidates?codes=${encodeURIComponent(codes)}`),
  precheck: (materialIds: number[]) =>
    api.get<{ items: ReleaseCandidate[] }>(`/mr/precheck?materialIds=${materialIds.join(',')}`),
  submit: (materialIds: number[], note?: string | null) =>
    api.post<SubmitResult>('/mr/requests', { materialIds, note: note ?? null }),
  /** 09 联合申请：带出父件 BOM 的多级结构（只读，不写库） */
  jointPreview: (materialId: number, revisionId: number, selectedRevisionIds: number[]) =>
    api.post<JointPreview>('/mr/joint/preview', { materialId, revisionId, selectedRevisionIds }),
  /** 09 联合申请：一次提交；previewDigest 不符或任一不合法则整批零写入 */
  jointSubmit: (input: {
    materialId: number; revisionId: number; selectedRevisionIds: number[];
    previewDigest: string; note?: string | null;
  }) => api.post<JointSubmitResult>('/mr/joint/requests', input),
  mine: () => api.get<{ requests: ReleaseRequest[] }>('/mr/requests'),
  todos: () => api.get<ReleaseTodos>('/mr/todos'),
  /** 同意：意见可选，留空就不传该字段（服务端也把 null/空白当"没写意见"） */
  approveItem: (itemId: number, comment?: string | null) =>
    api.post<{ itemId: number; status: string; siblingStatus: string[]; nextStep: NextStep | null }>(
      `/mr/items/${itemId}/approve`, comment && comment.trim() ? { comment } : {},
    ),
  returnItem: (itemId: number, comment: string) =>
    api.post<{ itemId: number; status: string }>(`/mr/items/${itemId}/return`, { comment }),
  resubmit: (itemId: number, comment?: string | null) =>
    api.post<{ itemId: number; status: string; digest: string; submitCount: number }>(`/mr/items/${itemId}/resubmit`, { comment: comment ?? null }),
  request: (requestId: number) => api.get<ReleaseRequest>(`/mr/requests/${requestId}`),
  /** 发布待办（物料管理员）：已审通过且来源批次组织表已生成的条目 */
  publishQueue: () => api.get<ReleasePublishQueue>('/mr/publish-queue'),
   
  publishItem: (itemId: number, comment?: string | null) => api.post<ReleasePublishRecord & {
    requestClosed: boolean; siblingStatus: string[]; alreadyPublished: boolean; nextStep: NextStep;
  }>(`/mr/items/${itemId}/publish`, { comment: comment ?? null }),
   
  revisionQueue: () => api.get<RevisionQueueItem[]>('/mr/revision-queue'),
  publishRevision: (itemId: number) => api.post<{
    itemId: number; revisionLabel: string; erpCode: string; codeUsage: string | null;
    erpName: string | null; sourceLabel: string | null; requestClosed: boolean;
    /** true = 之前已发布，本次没有新建任何记录 */
    alreadyPublished: boolean; nextStep: NextStep;
  }>(`/mr/items/${itemId}/publish-revision`, {}),
  /** 升版核原码待办（物料管理员）：改变 ERP 输出的升版条目 */
  erpRecheckQueue: () => api.get<ErpRecheckQueueItem[]>('/mr/erp-recheck-queue'),
  /** 核原码历史（含已发布与退回作废） */
  erpRecheckHistory: () => api.get<ErpRecheckHistoryItem[]>('/mr/erp-recheck-history'),
  /** 登记核原码结果：确认成功才允许 NPI 发布下一个 A 号 */
  erpRecheck: (itemId: number, basis: string) =>
    api.post<{ recheck: ErpRecheckRecord; alreadyRecorded: boolean; queueItem: ErpRecheckQueueItem }>(
      `/mr/items/${itemId}/erp-recheck`, { result: 'confirmed', basis },
    ),
  /** 核原码阶段按条退回：已有核对记录作废并留原因 */
  erpReturn: (itemId: number, comment: string) =>
    api.post<{ itemId: number; status: string; voidedRecheckId: number | null; siblingStatus: string[] }>(
      `/mr/items/${itemId}/erp-return`, { comment },
    ),
  /**
   * 物料管理员逐颗确认完成（fix1）：发布下一个 A 号并沿用原码。
   * 权限是条目级 ERP 最终确认权（erp.confirm），不授予全局审批权。
   */
  erpComplete: (itemId: number) => api.post<{
    itemId: number; revisionLabel: string; erpCode: string; codeUsage: string | null;
    erpName: string | null; sourceLabel: string | null; requestClosed: boolean; alreadyPublished: boolean;
    nextStep: NextStep;
  }>(`/mr/items/${itemId}/erp-complete`, {}),
   
  legacyFirstQueue: () => api.get<LegacyFirstQueueItem[]>('/mr/legacy-first-queue'),
  legacyFirstPublish: (itemId: number, basis: string) => api.post<ReleasePublishRecord & {
    requestClosed: boolean; siblingStatus: string[]; alreadyPublished: boolean; nextStep: NextStep; basis: string;
  }>(`/mr/items/${itemId}/legacy-first-publish`, { basis }),
};

export type { ReleaseItem };
