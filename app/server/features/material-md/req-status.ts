import type { Db } from '../../core/database';
import { targetFolderIdOf, type Subject } from './req-access';
import { listReceipts, type Receipt } from './receipt';
import { loadReqScope, assertReqVisible } from './req-access';
import type { MaterialReqLine } from './req';

 

export type ReceiptLineState = 'pending_code' | 'recorded_pending' | 'materialized' | 'legacy_success';

export type ReceiptStatusLine = {
  line_id: number;
  line_no: number;
  name: string;
  spec: string;
  unit: string;
  is_fixed_asset: number | null;
  target_folder: {
    id: number; name: string; path: string; project_id: number; project_name: string;
  } | null;
  /** 账本里的收号（没有就是 null） */
  receipt: {
    issued_code: string; received_at: string; material_id: number | null; materialized_at: string | null;
  } | null;
  /** 升级前已成功反传（有物料、没账本） */
  legacy: boolean;
  material: { id: number; mat_code: string | null; status: string } | null;
  state: ReceiptLineState;
  /** 业务语言的下一步（页面直接展示，不用再翻译） */
  next_action: string;
  /** 为什么还停在这里（可执行的说明；已完成的行是 null） */
  blocked_reason: string | null;
};

export type ReceiptStatus = {
  req: {
    id: number; req_no: string; status: string; export_batch: string | null;
    default_folder: ReceiptStatusLine['target_folder'];
  };
  snapshot: { batch_no: string; created_at: string } | null;
  lines: ReceiptStatusLine[];
  summary: {
    total: number;
    pending_code: number;
    recorded_pending: number;
    materialized: number;
    legacy_success: number;
  };
};

function folderLabel(db: Db, folderId: number | null): ReceiptStatusLine['target_folder'] {
  if (folderId === null || !Number.isInteger(folderId) || folderId <= 0) return null;
  const names: string[] = [];
  const seen = new Set<number>();
  let current: number | null = folderId;
  let projectId: number | null = null;
  while (current !== null && !seen.has(current) && names.length < 30) {
    seen.add(current);
    const row = db.prepare(
      'SELECT id, name, parentId, project_id FROM document_folders WHERE id = $1',
    ).get(current) as { id: number; name: string; parentId: number | null; project_id: number | null } | undefined;
    if (!row) break;
    names.unshift(row.name);
    if (projectId === null && row.project_id !== null) projectId = Number(row.project_id);
    current = row.parentId === null ? null : Number(row.parentId);
  }
  if (!names.length) return null;
  const project = projectId === null ? null : db.prepare(
    'SELECT id, name FROM ws_project WHERE id = $1',
  ).get(projectId) as { id: number; name: string } | undefined;
  return {
    id: folderId,
    name: names[names.length - 1],
    path: names.join(' / '),
    project_id: projectId ?? 0,
    project_name: project?.name ?? '（未绑定项目）',
  };
}

function linkedMaterialOf(db: Db, line: MaterialReqLine): { id: number; mat_code: string | null; status: string } | null {
  const byLine = db.prepare(
    'SELECT id, mat_code, status FROM md_material WHERE req_line_id = $1 AND deleted_at IS NULL',
  ).get(line.id) as { id: number; mat_code: string | null; status: string } | undefined;
  if (byLine) return byLine;
  if (!line.mat_code) return null;
  const byCode = db.prepare(
    'SELECT id, mat_code, status FROM md_material WHERE mat_code = $1 AND deleted_at IS NULL',
  ).get(line.mat_code) as { id: number; mat_code: string | null; status: string } | undefined;
  return byCode ?? null;
}

/** 只读：收号/落料状态 + 逐行归属 + 下一步 */
export function describeReqReceiptStatus(db: Db, subject: Subject, reqId: number): ReceiptStatus {
  const scope = assertReqVisible(db, subject, reqId);
  const { req, lines } = scope;
  const receipts = listReceipts(db, req.id);
  const receiptByLine = new Map(receipts.map((item) => [Number(item.line_id), item]));

  const summary = { total: lines.length, pending_code: 0, recorded_pending: 0, materialized: 0, legacy_success: 0 };
  const rows: ReceiptStatusLine[] = lines.map((line) => {
    const payload = JSON.parse(line.payload) as Record<string, unknown>;
    const folderId = targetFolderIdOf(req, line);
    const targetFolder = folderLabel(db, folderId);
    const receipt: Receipt | undefined = receiptByLine.get(Number(line.id));
    const material = linkedMaterialOf(db, line);

    const legacy = Boolean(material) && line.import_result === 'success' && !receipt;
    let state: ReceiptLineState;
    let nextAction: string;
    let blockedReason: string | null = null;

    if (receipt && receipt.material_id !== null) {
      state = 'materialized';
      nextAction = '已完成：物料已创建';
    } else if (receipt) {
      state = 'recorded_pending';
      if (folderId === null) {
        blockedReason = '这一行还没有目标管理目录，物料还没创建';
        nextAction = '补选目录后，用原 ERP 编码重试创建物料';
      } else {
        blockedReason = 'ERP 编码已保存，物料待创建（可能因权限或目录变化中断）';
        nextAction = '用原 ERP 编码重试创建物料；不需要重新向 ERP 申请';
      }
    } else if (legacy) {
      state = 'legacy_success';
      nextAction = '升级前已完成：物料已存在，无需再次收号';
    } else {
      state = 'pending_code';
      nextAction = '等待 ERP 回执：收到编码后在第 ④ 步上传回执或手动回填';
    }

    summary[state] += 1;
    return {
      line_id: Number(line.id),
      line_no: Number(line.line_no),
      name: String(payload.mat_name ?? ''),
      spec: String(payload.mat_spec ?? ''),
      unit: String(payload.base_uom ?? ''),
      is_fixed_asset: payload.is_fixed_asset === undefined || payload.is_fixed_asset === null
        ? null : Number(payload.is_fixed_asset),
      target_folder: targetFolder,
      receipt: receipt
        ? {
          issued_code: receipt.issued_code,
          received_at: receipt.received_at,
          material_id: receipt.material_id === null ? null : Number(receipt.material_id),
          materialized_at: receipt.materialized_at,
        }
        : null,
      legacy,
      material: material ? { id: Number(material.id), mat_code: material.mat_code, status: material.status } : null,
      state,
      next_action: nextAction,
      blocked_reason: blockedReason,
    };
  });

  const snapshot = db.prepare('SELECT batch_no, created_at FROM md_req_export_batch WHERE req_id = $1').get(req.id) as
    | { batch_no: string; created_at: string }
    | undefined;

  return {
    req: {
      id: Number(req.id),
      req_no: req.req_no,
      status: req.status,
      export_batch: req.export_batch,
      default_folder: folderLabel(db, Number((req as unknown as { default_folder_id?: number | null }).default_folder_id ?? 0) || null),
    },
    snapshot: snapshot ?? null,
    lines: rows,
    summary,
  };
}
