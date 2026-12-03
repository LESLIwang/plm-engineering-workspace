import { createHash, randomUUID } from 'node:crypto';
import { AppError } from '../../core/errors';
import type { ReceiptIdentity, ReceiptMatchKind } from './receipt-excel';

 

const TTL_MS = 30 * 60 * 1000;
const MAX_RECORDS = 200;

export type PreviewAllowance = {
  /** 该行允许落到的明细 id（`conflict`/`unmatched`/`duplicate` 为空数组） */
  lineIds: number[];
  kind: ReceiptMatchKind;
  /** 供审计留痕的简短依据（不含敏感内容） */
  evidence: string;
};

export type PreviewRecord = {
  id: string;
  user_id: number;
  req_id: number;
  file_sha256: string;
  snapshot_id: number | null;
  snapshot_key: string | null;
  identity: ReceiptIdentity;
  allowed: Map<number, PreviewAllowance>;
  created_at: number;
  expires_at: number;
};

const store = new Map<string, PreviewRecord>();

function prune(nowMs = Date.now()): void {
  for (const [id, record] of store) {
    if (record.expires_at <= nowMs) store.delete(id);
  }
  // Map 保持插入顺序：超限时淘汰最早的
  while (store.size > MAX_RECORDS) {
    const oldest = store.keys().next();
    if (oldest.done) break;
    store.delete(oldest.value);
  }
}

/** 快照指纹：批次号 + 映射内容。快照被重建（理论上不该发生）时指纹会变 */
export function snapshotKeyOf(batchNo: string | null, mapping: string | null): string | null {
  if (!mapping) return null;
  return createHash('sha256').update(`${batchNo ?? ''}|${mapping}`).digest('hex').slice(0, 32);
}

export function createPreview(input: {
  userId: number;
  reqId: number;
  fileSha256: string;
  snapshotId: number | null;
  snapshotKey: string | null;
  identity: ReceiptIdentity;
  rows: Array<{ excel_row: number; kind: ReceiptMatchKind; lineId: number | null; candidateIds: number[]; evidence: string }>;
}): PreviewRecord {
  prune();
  const nowMs = Date.now();
  const record: PreviewRecord = {
    id: randomUUID(),
    user_id: input.userId,
    req_id: input.reqId,
    file_sha256: input.fileSha256,
    snapshot_id: input.snapshotId,
    snapshot_key: input.snapshotKey,
    identity: input.identity,
    allowed: new Map(input.rows.map((row) => [row.excel_row, {
      lineIds: row.kind === 'conflict' || row.kind === 'unmatched' || row.kind === 'duplicate'
        ? []
        : (row.lineId ? [row.lineId] : row.candidateIds),
      kind: row.kind,
      evidence: row.evidence,
    }])),
    created_at: nowMs,
    expires_at: nowMs + TTL_MS,
  };
  store.set(record.id, record);
  return record;
}

/** 取记录（不删除：同一份预览可以提交多次，重放语义由账本负责） */
export function getPreview(id: string): PreviewRecord | undefined {
  const record = store.get(id);
  if (!record) return undefined;
  if (record.expires_at <= Date.now()) {
    store.delete(id);
    return undefined;
  }
  return record;
}

/**
 * 绑定校验。**先验用户，再验单据，最后验文件与快照**——
 * 用户不符不能给出"文件不匹配"这种可用来试探的细节。
 */
export function assertPreviewBinding(record: PreviewRecord, input: {
  userId: number; reqId: number; fileSha256: string;
  snapshotId: number | null; snapshotKey: string | null;
}): void {
  if (record.user_id !== input.userId) {
    throw AppError.forbidden('这份预览不是你生成的，不能用它确认入账；请重新解析文件');
  }
  if (record.req_id !== input.reqId) {
    throw AppError.badRequest('预览是针对另一张申请单做的：切换单据后必须重新解析文件');
  }
  if (record.file_sha256 !== input.fileSha256) {
    throw AppError.conflict('上传的文件与预览时不是同一份（文件指纹不一致）：请重新解析并核对后再确认');
  }
  if (record.snapshot_id !== input.snapshotId || record.snapshot_key !== input.snapshotKey) {
    throw AppError.conflict('该单据的导出快照在预览之后发生了变化：请重新解析文件并核对');
  }
}

/** 测试用：清空内存预览，避免用例之间互相影响 */
export function clearPreviews(): void {
  store.clear();
}
