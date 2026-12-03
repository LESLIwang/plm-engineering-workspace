import { api } from '../../api';

/** 父 BOM 同步待办（第八段）：只登记人工 ERP 回读事实，不代表 PLM 已写 ERP。 */
export type ParentBomTask = {
  id: number;
  taskNo: string | null;
  child: {
    materialId: number; revisionId: number; plmNo: string | null; revisionLabel: string | null;
    fromCode: string | null; toCode: string;
  };
  parent: {
    materialId: number; revisionId: number; plmNo: string | null; name: string;
    revisionLabel: string | null; erpCode: string | null; maturity: string | null;
  };
  reference: { lineIds: number[]; count: number };
  changeSummary: string;
  status: 'pending' | 'synced';
  statusLabel: string;
  createdAt: string;
  createdBy: string;
  synchronized: {
    by: string; byId: number; at: string;
    receiptNo: string | null; readback: string | null; simulated: boolean;
  } | null;
};

export type ParentBomQueue = {
  items: ParentBomTask[];
  summary: { total: number; pending: number; synced: number };
};

export const parentBomApi = {
  queue: () => api.get<ParentBomQueue>('/md/v2/parent-bom-tasks'),
  sync: (taskId: number, input: { receiptNo: string; readback: string; note?: string | null }) =>
    api.post<{ already: boolean; task: ParentBomTask }>(`/md/v2/parent-bom-tasks/${taskId}/sync`, input),
};
