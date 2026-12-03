import { createHash } from 'node:crypto';
import type { Db } from '../../core/database';
import { AppError, isDatabaseBusy } from '../../core/errors';
import { now } from '../../core/http';
import { audit } from './audit';
import { createMaterial, type CreateMaterialInput } from './service';
import { readAssetForCreate, resolveNewMaterial } from './erp-attribute';
import { resolveNewUom } from './uom';
import { listReqLines, type MaterialReq, type MaterialReqLine } from './req';
import { assertLegacyWritable } from './identity-guard';
import {
  assertReceiptOperator,
  involvedProjectIds,
  isAdminUser,
  loadReqScope,
  targetFolderIdOf,
  userHasPermission,
  type Subject,
} from './req-access';
import {
  assertManagedCreateAllowed, auditOwnership, ensureCreatedRef, resolveManagedFolder, writeObjectAnchor,
} from '../ownership/managed-folder';

export type { Subject };
export { involvedProjectIds, isAdminUser, targetFolderIdOf, userHasPermission };

 

export type Receipt = {
  id: number;
  line_id: number;
  req_id: number;
  issued_code: string;
  batch_id: number | null;
  received_by_user_id: number;
  received_by_name: string;
  received_at: string;
  material_id: number | null;
  materialized_at: string | null;
};

/**
 * 收号结果。两种"已经完成"的形态必须分开：
 * - `recorded`：账本里真有一条收号记录；
 * - `legacy_success`：升级前就成功反传、有物料但没有账本——**不补造账本**，
 *   只把既有事实返回给调用方（C5）。
 */
export type IssueReceiptResult =
  | { kind: 'recorded'; receipt: Receipt }
  | { kind: 'legacy_success'; lineId: number; materialId: number; code: string };

function findByLine(db: Db, lineId: number): Receipt | undefined {
  return db.prepare('SELECT * FROM md_req_code_receipt WHERE line_id = $1').get(lineId) as Receipt | undefined;
}

export function findReceiptByCode(db: Db, code: string): Receipt | undefined {
  return db.prepare('SELECT * FROM md_req_code_receipt WHERE issued_code = $1').get(code) as Receipt | undefined;
}

export function listReceipts(db: Db, reqId: number): Receipt[] {
  return db.prepare('SELECT * FROM md_req_code_receipt WHERE req_id = $1 ORDER BY line_id').all(reqId) as Receipt[];
}

function lineOf(db: Db, lineId: number): MaterialReqLine {
  const line = db.prepare('SELECT * FROM md_material_req_line WHERE id = $1').get(lineId) as MaterialReqLine | undefined;
  if (!line) throw AppError.notFound('申请单明细不存在');
  return line;
}

function assertCodeFormat(code: string): string {
  const value = String(code ?? '').trim();
  if (!/^[1-9]\d{10}$/.test(value)) {
    throw AppError.badRequest(`编码格式错误：${value || '（空）'}，无法识别为 1 位财务大类 + 10 位流水`);
  }
  return value;
}

function assertCodeNotOnMaterial(db: Db, code: string, lineId: number): void {
  const row = db.prepare(
    'SELECT m.id, m.req_line_id FROM md_material m WHERE m.mat_code = $1 AND m.deleted_at IS NULL',
  ).get(code) as { id: number; req_line_id: number | null } | undefined;
  if (!row) return;
  // 正是本明细此前落出的物料：幂等，不算冲突
  if (Number(row.req_line_id) === lineId) return;
  throw AppError.conflict('该编码已被其它物料占用，未改动任何数据；请核对回执或走人工纠错流程');
}

/**
 * 历史成功明细：升级前用旧 `receiveCodeForLine` 走过"码 + 物料"但没有账本。
 *
 * 返回 `ambiguous=true` 表示"自称成功但物料不唯一/找不到"——这种不能当幂等，
 * 也不能补建，必须交人工核对。
 */
function detectLegacySuccess(db: Db, line: MaterialReqLine): {
  materialId: number; code: string;
} | { ambiguous: string } | null {
  if (line.import_result !== 'success' || !line.mat_code) return null;

  const byLine = db.prepare(
    'SELECT id FROM md_material WHERE req_line_id = $1 AND deleted_at IS NULL',
  ).all(line.id) as Array<{ id: number }>;
  const byCode = db.prepare(
    'SELECT id FROM md_material WHERE mat_code = $1 AND deleted_at IS NULL',
  ).all(line.mat_code) as Array<{ id: number }>;

  if (byLine.length === 1) return { materialId: Number(byLine[0].id), code: line.mat_code };
  if (byLine.length === 0 && byCode.length === 1) return { materialId: Number(byCode[0].id), code: line.mat_code };
  if (byLine.length > 1 || byCode.length > 1) {
    return { ambiguous: `该明细标记为已成功反传，但编码 ${line.mat_code} 关联到多个物料，无法唯一确定` };
  }
  return { ambiguous: '该明细标记为已成功反传，但物料主档里找不到对应物料：请人工核对，不要重复落料' };
}

/**
 * 收号前的单据状态门槛（C1）。
 *
 * `exported` 是唯一合法状态：ERP 只会对**已经发出去**的基础表发号，
 * 没导出就收号意味着"这批码没有对应的申请文件"，事后无法核。
 *
 * 历史 `exported` 但没有快照的单据仍然放行——那是升级前的既成事实，
 * 不能伪造快照，也不能因此把旧单据永久卡死；映射规则由 `commitReceiptBatch` 单独处理。
 */
function assertReqExported(req: MaterialReq): void {
  if (req.status === 'exported') return;
  const label: Record<string, string> = {
    draft: '草稿', submitted: '待审核', approved: '已审核未导出', rejected: '已驳回',
  };
  throw AppError.conflict(
    `仅已导出的申请单可接收编码（当前状态「${label[req.status] ?? req.status}」）：`
    + '请按「审核 → 下载基础表 → 确认已导出 → 收号」的顺序操作。'
    + '下载本身不推进状态，确认导出必须绑定已经生成的基础表快照。',
  );
}

/**
 * 收号（第一个事务）。**不建物料、不看目录，但必须已导出**。
 *
 * 幂等：同明细同号 → 返回原记录；同明细异号 → 409（号写一次）。
 * 历史成功无账本 → 返回 `legacy_success`，**不补造收号记录**。
 */
export function issueReceipt(db: Db, input: {
  lineId: number;
  code: string;
  subject: Subject;
  operatorName: string;
  batchId?: number | null;
}): IssueReceiptResult {
  const code = assertCodeFormat(input.code);
  return db.transaction(() => {
    const line = lineOf(db, input.lineId);
    const scope = loadReqScope(db, line.req_id);
    // 权限先判：无权的人在拿到任何状态/号码信息之前就被挡住
    assertReceiptOperator(db, input.subject, scope);
    const req = scope.req;

    const existing = findByLine(db, input.lineId);
    const legacy = detectLegacySuccess(db, line);
    if (legacy && 'ambiguous' in legacy) throw AppError.conflict(legacy.ambiguous);

    // 历史成功行：号必须一致，不补账本、不新建物料
    if (legacy && !existing) {
      if (legacy.code !== code) {
        throw AppError.conflict(`该明细已在升级前成功反传编码 ${legacy.code}，只接受原号；不提供换号入口`);
      }
      return { kind: 'legacy_success' as const, lineId: input.lineId, materialId: legacy.materialId, code: legacy.code };
    }

    if (existing) {
      if (existing.issued_code === code) return { kind: 'recorded' as const, receipt: existing };
      throw AppError.conflict('该明细已有收号记录，只接受原号；不提供换号入口');
    }

    // 状态门槛放在"已有记录"之后：已收过的单据即使状态回退，也应当能按原号重放
    assertReqExported(req);

    const occupied = findReceiptByCode(db, code);
    if (occupied) {
      if (Number(occupied.line_id) === input.lineId) {
        return { kind: 'recorded' as const, receipt: occupied };
      }
      throw AppError.conflict('该编码已被其它明细预留，本次未入账');
    }
    assertCodeNotOnMaterial(db, code, input.lineId);

    const at = now();
    const result = db.prepare(
      `INSERT INTO md_req_code_receipt
         (line_id, req_id, issued_code, batch_id, received_by_user_id, received_by_name, received_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    ).run(input.lineId, req.id, code, input.batchId ?? null, input.subject.userId, input.operatorName, at);

    audit(db, {
      entity_type: 'md_req_code_receipt',
      entity_id: Number(result.lastInsertRowid),
      action: 'code_received',
      after_value: { line_id: input.lineId, req_id: req.id, issued_code: code, batch_id: input.batchId ?? null },
      operator: input.operatorName,
      entry_point: 'receipt.issue',
    });

    return { kind: 'recorded' as const, receipt: findByLine(db, input.lineId)! };
  }).immediate();
}

export type MaterializeResult = {
  lineId: number;
  materialId: number | null;
  status: 'materialized' | 'already_materialized' | 'legacy_success';
  code: string;
};

/**
 * 旧接口兼容入口：一次调用完成"收号 → 落料"（两个事务，不是一个）。
 *
 * 保留它是因为 `/md/req-lines/:id/receive-code` 的调用方只知道"反传一个码"；
 * 但落库语义已经换成两段。中途失败时号已保留，重试同号即可，不会要求 ERP 重发。
 *
 * **顺序**：先按单据 id 取主体并判权，再看账本里有没有号——
 * 否则无权的人能用"异号 409"探出这张单已经收过哪个号（C3）。
 */
export function receiveAndMaterializeLine(db: Db, input: {
  lineId: number; code: string; subject: Subject; operatorName: string;
}): { line: MaterialReqLine; result: MaterializeResult } {
  const code = assertCodeFormat(input.code);
  const line = lineOf(db, input.lineId);
  const scope = loadReqScope(db, line.req_id);
  assertReceiptOperator(db, input.subject, scope);

  const issued = issueReceipt(db, {
    lineId: input.lineId, code, subject: input.subject, operatorName: input.operatorName,
  });
  if (issued.kind === 'legacy_success') {
    return {
      line: lineOf(db, input.lineId),
      result: {
        lineId: input.lineId,
        materialId: issued.materialId,
        status: 'legacy_success',
        code: issued.code,
      },
    };
  }
  const result = materializeLine(db, {
    lineId: input.lineId, subject: input.subject, operatorName: input.operatorName,
  });
  return { line: lineOf(db, input.lineId), result };
}

/**
 * 落料（第二个事务）。
 *
 * **权限先于幂等**：即使已经落过料，也要先过"单据授权 + 明细可读 + 全局动作 + 当前目录能力"，
 * 撤权之后重放不得把对象返回给调用方。
 *
 * **必须有归属（C2）**：没有目标管理目录就不建对象。号留在账本里等人补目录，
 * 绝不落一个"无锚点物料"——那会让今天的操作变成明天的治理债。
 */
export function materializeLine(db: Db, input: {
  lineId: number;
  subject: Subject;
  operatorName: string;
}): MaterializeResult {
  return db.transaction(() => {
    const line = lineOf(db, input.lineId);
    const scope = loadReqScope(db, line.req_id);
    assertReceiptOperator(db, input.subject, scope);
    const req = scope.req;

    const receipt = findByLine(db, input.lineId);
    if (!receipt) {
      // 历史成功但没账本：不补建、不重复建料
      const legacy = detectLegacySuccess(db, line);
      if (legacy && !('ambiguous' in legacy)) {
        return {
          lineId: input.lineId, materialId: legacy.materialId,
          status: 'legacy_success' as const, code: legacy.code,
        };
      }
      if (legacy && 'ambiguous' in legacy) throw AppError.conflict(legacy.ambiguous);
      throw AppError.conflict('该明细尚未收号：请先导入 ERP 回执');
    }

    // 目录与权限判定在"是否已落料"之前：撤掉目录权限的重放必须被拒
    const folderId = targetFolderIdOf(req, line);
    if (folderId === null) {
      throw AppError.conflict(
        '该明细没有目标管理目录，不能创建物料：请先为单据或该行补一个已绑定项目、'
        + '且你有新增/读取/编辑权限的目录。编码已保留在账本里，补目录后用原号重试即可。',
      );
    }
    const folder = resolveManagedFolder(db, input.subject.userId, folderId);
    assertManagedCreateAllowed(db, input.subject.userId, folderId, 'material');
    // material.create 也必须在幂等返回之前判：否则撤掉全局建料权的人仍能拿到既有对象
    if (!userHasPermission(db, input.subject.userId, 'material.create')) {
      throw AppError.forbidden('该操作需要权限：material.create');
    }

    if (receipt.material_id !== null) {
      // 回执关联到已存在对象时，同样不允许指向新模型（新对象的身份不由旧回执维护）
      assertLegacyWritable(db, Number(receipt.material_id), 'receipt-link');
      return {
        lineId: input.lineId,
        materialId: Number(receipt.material_id),
        status: 'already_materialized' as const,
        code: receipt.issued_code,
      };
    }

    assertCodeNotOnMaterial(db, receipt.issued_code, input.lineId);

    // 建料：payload 是申请时的快照，单位/资产按创建口径再归一一次
    const payload = JSON.parse(line.payload) as Record<string, unknown>;
    const asset = readAssetForCreate(payload);
    const resolved = resolveNewMaterial({
      base_uom: payload.base_uom as string | undefined,
      sup_type: String(payload.sup_type ?? ''),
      is_fixed_asset: asset,
      material_name: String(payload.mat_name ?? ''),
    });
    const inputMaterial: CreateMaterialInput = {
      code_prefix: String(payload.code_prefix ?? ''),
      mat_name: String(payload.mat_name ?? ''),
      mat_spec: String(payload.mat_spec ?? ''),
      mat_type: String(payload.mat_type ?? ''),
      mat_group_id: Number(payload.mat_group_id ?? 0),
      sup_type: String(payload.sup_type ?? ''),
      mat_prop: String(payload.mat_prop ?? ''),
      base_uom: resolveNewUom(String(payload.base_uom ?? resolved.unit_code)),
      ctrl_level: String(payload.ctrl_level ?? ''),
      lc_stage: typeof payload.lc_stage === 'string' ? payload.lc_stage : undefined,
      drawing_no: typeof payload.drawing_no === 'string' ? payload.drawing_no : undefined,
      drawing_ver: typeof payload.drawing_ver === 'string' ? payload.drawing_ver : undefined,
      brand: typeof payload.brand === 'string' ? payload.brand : undefined,
      legacy_code: typeof payload.legacy_code === 'string' ? payload.legacy_code : undefined,
      is_key_part: typeof payload.is_key_part === 'number' || typeof payload.is_key_part === 'boolean'
        ? payload.is_key_part : undefined,
      is_fixed_asset: asset,
      req_line_id: input.lineId,
      created_by: input.operatorName,
    };

    const material = createMaterial(db, inputMaterial);
    const at = now();
    db.prepare('UPDATE md_material SET mat_code = $1, status = $2, erp_synced = 1, updated_at = $3 WHERE id = $4')
      .run(receipt.issued_code, 'active', at, material.id);
    db.prepare('UPDATE md_material_req_line SET mat_code = $1, import_result = $2 WHERE id = $3')
      .run(receipt.issued_code, 'success', input.lineId);
    db.prepare('UPDATE md_req_code_receipt SET material_id = $1, materialized_at = $2 WHERE id = $3')
      .run(material.id, at, receipt.id);

     
    const actor = `user:${input.subject.userId}`;
    writeObjectAnchor(db, {
      objectType: 'material', objectId: material.id, projectId: folder.projectId, folderId, at, label: '物料',
    });
    const ref = ensureCreatedRef(db, { folderId, objectType: 'material', objectId: material.id, actor, at });
    audit(db, {
      entity_type: 'material',
      entity_id: material.id,
      action: 'materialized_from_receipt',
      after_value: {
        mat_code: receipt.issued_code, req_id: req.id, line_id: input.lineId,
        folder_id: folderId, project_id: folder.projectId, ownership: 'assigned',
      },
      operator: input.operatorName,
      entry_point: 'receipt.materialize',
    });
    auditOwnership(db, {
      objectType: 'material', objectId: material.id, projectId: folder.projectId, folderId,
      refId: ref.refId, actor, entryPoint: 'receipt.materialize', refCreated: ref.created,
    });

    audit(db, {
      entity_type: 'md_req_code_receipt',
      entity_id: receipt.id,
      action: 'code_materialized',
      after_value: {
        line_id: input.lineId, issued_code: receipt.issued_code, material_id: material.id,
        folder_id: folderId, ownership: 'assigned',
      },
      operator: input.operatorName,
      entry_point: 'receipt.materialize',
    });

    return {
      lineId: input.lineId,
      materialId: material.id,
      status: 'materialized' as const,
      code: receipt.issued_code,
    };
  }).immediate();
}

/** 供单料回填路径判断"这个号是否被某条明细预留"（不泄露对方身份） */
export function assertCodeNotReservedForOther(db: Db, code: string, materialId: number, reqLineId: number | null): void {
  const receipt = findReceiptByCode(db, code);
  if (!receipt) return; // 无预留：非申请单来源的物料保持旧行为
  if (receipt.material_id !== null && Number(receipt.material_id) === materialId) return; // 幂等
  if (receipt.material_id === null && reqLineId !== null && Number(receipt.line_id) === reqLineId) {
    // 正是这条明细要落的料：由申请单落料路径处理，单料回填不越权代落
    throw AppError.conflict('该编码属于一张申请单明细的预留号，请在申请单里完成落料');
  }
  throw AppError.conflict('该编码已被其它单据预留，未改动任何数据');
}

/** 规范化映射摘要：只含 line_id→code，不含文件名/时间 */
export function receiptFingerprint(input: {
  reqId: number; batchId: number | null; pairs: Array<{ lineId: number; code: string }>;
}): string {
  const canonical = input.pairs
    .map((pair) => `${Number(pair.lineId)}:${String(pair.code).trim()}`)
    .sort()
    .join(',');
  return createHash('sha256').update(`req:${input.reqId}|batch:${input.batchId ?? 0}|${canonical}`).digest('hex');
}

export type BatchRow = {
  rowNo: number;
  code: string;
  /** 旧批次：原申请行号（没有快照时必须给） */
  lineNo?: number;
  /**
   * 已确认的明细 id（文件回执路径用）。
   * 由服务端在提交时**重新解析文件、重新匹配**后填入，不是客户端原样传进来的结论。
   */
  lineId?: number;
};

export type BatchResult = {
  req_id: number;
  batch_id: number | null;
  replayed: boolean;
  /** 本次新写入账本的行数（不含此前已收、也不算历史成功） */
  recorded: number;
  /** 本次复用的既有收号记录数（同号幂等） */
  reused: number;
  /** 升级前已成功反传、本次只做确认的行数 */
  legacy: number;
  materialized: number;
  pending: number;
  rows: Array<{
    row_no: number; line_id: number | null; code: string;
    status: 'materialized' | 'already_materialized' | 'recorded_pending' | 'legacy_success' | 'replayed';
    reason?: string;
  }>;
  message: string;
};

type SnapshotMapping = { id: number; mapping: string; batch_no: string };

function readSnapshot(db: Db, reqId: number): SnapshotMapping | undefined {
  return db.prepare('SELECT id, mapping, batch_no FROM md_req_export_batch WHERE req_id = $1').get(reqId) as
    | SnapshotMapping
    | undefined;
}

/** 预览绑定要用的快照元数据（不含文件字节） */
export function readExportSnapshot(db: Db, reqId: number): SnapshotMapping | undefined {
  return readSnapshot(db, reqId);
}

/**
 * 整批回执（先验后记，C4 收口）。
 *
 * **事务外只做无副作用的格式预检**（行号/编码格式/同批重复），
 * 其余全部放进一个 `immediate` 事务里重新取数判定：
 * 权限、单据状态、快照映射、同明细异号、号被占用、批次重放、写批次与账本。
 *
 * 旧实现把权限、映射、占用检查放在写事务外，两个连接交错时会拿陈旧的判定写库；
 * 这里不再依赖事务外的任何结论。
 */
export function commitReceiptBatch(db: Db, input: {
  reqId: number;
  rows: BatchRow[];
  fileSha256: string;
  fileName: string;
  subject: Subject;
  operatorName: string;
  /**
   * 人工确认的来源（文件回执路径必传）：预览编号、文件指纹、快照指纹、逐行确认依据。
   * 只用于**审计留痕**与校验"确认过的行才写"，不参与号是否合法的判定。
   */
  confirmation?: {
    previewId: string;
    fileSha256: string;
    snapshotId: number | null;
    confirmedRows: Array<{ rowNo: number; lineId: number; kind: string; evidence: string }>;
  };
   
  hooks?: { afterRecord?: () => void };
}): BatchResult {
  if (!Array.isArray(input.rows) || !input.rows.length) throw AppError.badRequest('回执没有数据行');

  // ── 事务外：纯格式预检（不读业务表，不产生任何判定结论） ──
  const formatProblems: string[] = [];
  const seenRowNo = new Set<number>();
  const seenCode = new Map<string, number>();
  for (const row of input.rows) {
    const rowNo = Number(row.rowNo);
    const code = String(row.code ?? '').trim();
    if (!Number.isInteger(rowNo) || rowNo <= 0) { formatProblems.push(`回执行号 ${row.rowNo} 不合法`); continue; }
    if (seenRowNo.has(rowNo)) formatProblems.push(`第 ${rowNo} 行重复出现`);
    else seenRowNo.add(rowNo);
    if (!/^[1-9]\d{10}$/.test(code)) { formatProblems.push(`第 ${rowNo} 行编码格式错误：${code || '（空）'}`); continue; }
    if (seenCode.has(code)) formatProblems.push(`第 ${rowNo} 行编码 ${code} 与第 ${seenCode.get(code)} 行重复`);
    else seenCode.set(code, rowNo);
  }
  if (formatProblems.length) {
    throw AppError.badRequest(
      `本次未入账，请修正后重传原回执（共 ${formatProblems.length} 处问题）：\n${formatProblems.slice(0, 40).join('\n')}`,
    );
  }

  const prepared = input.rows.map((row) => ({
    rowNo: Number(row.rowNo),
    code: String(row.code).trim(),
    lineNo: row.lineNo === undefined || row.lineNo === null ? null : Number(row.lineNo),
    lineId: row.lineId === undefined || row.lineId === null ? null : Number(row.lineId),
  }));

  // ── 事务内：重新取数、重新判权、重新校验，然后才写 ──
  const decision = db.transaction(() => {
    const scope = loadReqScope(db, input.reqId);
    const { req, lines } = scope;
    if (!lines.length) throw AppError.badRequest('该申请单没有明细');
    assertReceiptOperator(db, input.subject, scope);
    assertReqExported(req);

    const snapshot = readSnapshot(db, req.id);
    const mapping = snapshot
      ? (JSON.parse(snapshot.mapping) as Array<{ row_no: number; line_id: number; line_no?: number }>)
      : null;
    const lineById = new Map(lines.map((line) => [Number(line.id), line]));
    const lineByNo = new Map(lines.map((line) => [Number(line.line_no), line]));
    const usedLineIds = new Set<number>();
    // F-2：两类问题分开收集——映射/格式是"请求写错了"（400），
    // 号被占/同明细异号是"业务冲突，改了再传"（409）。混合时先报 400。
    const mappingProblems: string[] = [];
    const conflictProblems: string[] = [];
    const pairs: Array<{ rowNo: number; lineId: number; code: string }> = [];

    for (const row of prepared) {
      let lineId: number | null = null;
      if (row.lineId !== undefined && row.lineId !== null) {
        // 文件回执路径：明细 id 由服务端重新匹配后给出；这里只校验它属于本单且未被用过
        const hit = lineById.get(Number(row.lineId));
        if (!hit) { mappingProblems.push(`第 ${row.rowNo} 行映射到的明细不属于这张申请单`); continue; }
        if (usedLineIds.has(Number(row.lineId))) {
          mappingProblems.push(`第 ${row.rowNo} 行：同一明细被回执多行指向（明细 ${row.lineId}）`);
          continue;
        }
        usedLineIds.add(Number(row.lineId));
        lineId = Number(row.lineId);
      } else if (mapping) {
        const hit = mapping.find((item) => Number(item.row_no) === row.rowNo);
        lineId = hit ? Number(hit.line_id) : null;
        if (!lineId) {
          mappingProblems.push(`第 ${row.rowNo} 行不在该单据的导出快照里（回执与快照不匹配）`);
          continue;
        }
      } else {
        // 旧批次（升级前导出，没有快照）：**只认可核验的原申请行号**。
        // 回执物理行号（row_no）和申请行号（line_no）不是一回事，不能拿数值相等当映射。
        if (row.lineNo === null || !Number.isInteger(row.lineNo) || row.lineNo <= 0) {
          mappingProblems.push(
            `第 ${row.rowNo} 行缺少原申请行号（line_no）：该单据没有导出快照，`
            + '必须按原回执上的申请行号逐行提供，不能用 Excel 物理行号代替',
          );
          continue;
        }
        const hit = lineByNo.get(row.lineNo);
        if (!hit) {
          mappingProblems.push(`第 ${row.rowNo} 行申请行号 ${row.lineNo} 在该单据中不存在`);
          continue;
        }
        const sameNo = lines.filter((line) => Number(line.line_no) === Number(row.lineNo));
        if (sameNo.length !== 1) {
          mappingProblems.push(`第 ${row.rowNo} 行申请行号 ${row.lineNo} 不唯一，无法确定明细`);
          continue;
        }
        lineId = Number(hit.id);
      }

      const line = lineById.get(Number(lineId));
      if (!line) { mappingProblems.push(`第 ${row.rowNo} 行映射到的明细不存在`); continue; }

      /**
       * **先看账本，再看历史**（D-1）。
       *
       * 收号账本才是"这个号是谁收的、什么时候收的"的唯一权威。
       * 旧顺序先判历史成功，会把**今天刚收并刚建料**的明细误认成"升级前已成功"，
       * 于是同号重传被算进 `legacy`，异号还会给出"升级前反传过 X"这种错误解释。
       */
      const existing = findByLine(db, Number(lineId));
      if (existing) {
        if (existing.issued_code !== row.code) {
          conflictProblems.push(
            `第 ${row.rowNo} 行（明细 ${lineId}）已有收号 ${existing.issued_code}，与回执 ${row.code} 不一致`,
          );
          continue;
        }
      } else {
        // 没有账本时才谈"升级前历史"：号必须一致，且不参与写账本
        const legacy = detectLegacySuccess(db, line);
        if (legacy && 'ambiguous' in legacy) {
          conflictProblems.push(`第 ${row.rowNo} 行（明细 ${lineId}）：${legacy.ambiguous}`);
          continue;
        }
        if (legacy && legacy.code !== row.code) {
          conflictProblems.push(
            `第 ${row.rowNo} 行（明细 ${lineId}）已在升级前成功反传 ${legacy.code}，与回执 ${row.code} 不一致`,
          );
          continue;
        }
      }
      if (!existing) {
        const occupied = findReceiptByCode(db, row.code);
        if (occupied && Number(occupied.line_id) !== Number(lineId)) {
          conflictProblems.push(`第 ${row.rowNo} 行编码 ${row.code} 已被其它明细预留`);
          continue;
        }
        const onMaterial = db.prepare(
          'SELECT id, req_line_id FROM md_material WHERE mat_code = $1 AND deleted_at IS NULL',
        ).get(row.code) as { id: number; req_line_id: number | null } | undefined;
        if (onMaterial && Number(onMaterial.req_line_id) !== Number(lineId)) {
          conflictProblems.push(`第 ${row.rowNo} 行编码 ${row.code} 已被其它物料占用`);
          continue;
        }
      }
      pairs.push({ rowNo: row.rowNo, lineId: Number(lineId), code: row.code });
    }

    // 顺序：映射/格式优先（400），全部合格后才报业务冲突（409）
    if (mappingProblems.length) {
      throw AppError.badRequest(
        `本次未入账，请修正后重传原回执（共 ${mappingProblems.length} 处格式/映射问题）：\n`
        + mappingProblems.slice(0, 40).join('\n'),
      );
    }
    if (conflictProblems.length) {
      throw AppError.conflict(
        `本次未入账，请修正后重传原回执（共 ${conflictProblems.length} 处业务冲突）：\n`
        + conflictProblems.slice(0, 40).join('\n'),
      );
    }
    if (!pairs.length) throw AppError.badRequest('回执没有可入账的行');

    const fingerprint = receiptFingerprint({
      reqId: req.id,
      batchId: snapshot?.id ?? null,
      pairs: pairs.map((pair) => ({ lineId: pair.lineId, code: pair.code })),
    });
    const existingBatch = db.prepare('SELECT id FROM md_req_receipt_batch WHERE fingerprint = $1').get(fingerprint) as
      | { id: number }
      | undefined;

    if (existingBatch) {
      // 重放：只读汇报。权限已在事务开头判过，不写任何表
      const receipts = listReceipts(db, req.id);
      const rows = pairs.map((pair) => {
        const receipt = receipts.find((item) => Number(item.line_id) === pair.lineId);
        return {
          row_no: pair.rowNo, line_id: pair.lineId, code: pair.code,
          status: (receipt?.material_id ? 'already_materialized' : 'replayed') as
            'already_materialized' | 'replayed',
        };
      });
      return {
        kind: 'replayed' as const,
        batchId: Number(existingBatch.id),
        pairs,
        rows,
      };
    }

    const at = now();
    const inserted = db.prepare(
      `INSERT INTO md_req_receipt_batch (req_id, fingerprint, file_sha256, file_name, row_count, received_by_user_id, received_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    ).run(req.id, fingerprint, input.fileSha256, input.fileName, input.rows.length, input.subject.userId, at);
    const batchId = Number(inserted.lastInsertRowid);

    let recorded = 0;
    let reused = 0;
    let legacy = 0;
    for (const pair of pairs) {
      const existing = findByLine(db, pair.lineId);
      if (existing) {
        // 已有账本且同号（前面已核过）：不重复写，计数单列
        reused += 1;
        continue;
      }
      const line = lineById.get(pair.lineId)!;
      if (detectLegacySuccess(db, line)) {
        // 历史成功：只确认，不补造账本
        legacy += 1;
        continue;
      }
      db.prepare(
        `INSERT INTO md_req_code_receipt
           (line_id, req_id, issued_code, batch_id, received_by_user_id, received_by_name, received_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      ).run(pair.lineId, req.id, pair.code, batchId, input.subject.userId, input.operatorName, at);
      recorded += 1;
    }

    audit(db, {
      entity_type: 'md_req_receipt_batch', entity_id: batchId, action: 'receipt_batch_recorded',
      after_value: {
        req_id: req.id, rows: input.rows.length, file_sha256: input.fileSha256,
        fingerprint, recorded, reused, legacy,
        // 人工确认的来源：预览编号 + 文件/快照指纹 + 逐行依据（最多 50 行，避免审计膨胀）
        ...(input.confirmation ? {
          preview_id: input.confirmation.previewId,
          preview_file_sha256: input.confirmation.fileSha256,
          preview_snapshot_id: input.confirmation.snapshotId,
          confirmed_rows: input.confirmation.confirmedRows.slice(0, 50),
          confirmed_total: input.confirmation.confirmedRows.length,
        } : {}),
      },
      operator: input.operatorName, entry_point: 'receipt.batch',
    });

    return { kind: 'recorded' as const, batchId, pairs, rows: [] as BatchResult['rows'], recorded, reused, legacy };
  }).immediate();

  if (decision.kind === 'replayed') {
    const materialized = decision.rows.filter((row) => row.status === 'already_materialized').length;
    return {
      req_id: input.reqId, batch_id: decision.batchId, replayed: true,
      recorded: 0, reused: 0, legacy: 0, materialized,
      pending: decision.rows.length - materialized,
      rows: decision.rows,
      message: '该回执此前已入账（同映射重放），未重复记账',
    };
  }

  // 逐行落料（各自事务；失败只影响本行）。历史成功行不再走落料。
  input.hooks?.afterRecord?.();
  const resultRows: BatchResult['rows'] = [];
  let materialized = 0;
  let pending = 0;
  let legacyRows = 0;
  for (const pair of decision.pairs) {
    const line = db.prepare('SELECT * FROM md_material_req_line WHERE id = $1').get(pair.lineId) as MaterialReqLine;
    /**
     * 同样是"先账本、后历史"：这一批刚记的收号也已经有账本了。
     * 只有**没有账本**的明细才可能是升级前的历史成功；否则今天的成功重传
     * 会被当成"历史已成功"，统计与状态都会骗人（D-1）。
     */
    const receipt = findByLine(db, pair.lineId);
    const legacy = receipt ? null : detectLegacySuccess(db, line);
    if (legacy && !('ambiguous' in legacy)) {
      legacyRows += 1;
      resultRows.push({
        row_no: pair.rowNo, line_id: pair.lineId, code: pair.code, status: 'legacy_success',
      });
      continue;
    }
    try {
      const done = materializeLine(db, {
        lineId: pair.lineId, subject: input.subject, operatorName: input.operatorName,
      });
      materialized += 1;
      resultRows.push({
        row_no: pair.rowNo, line_id: pair.lineId, code: pair.code,
        status: done.status === 'materialized' ? 'materialized'
          : done.status === 'legacy_success' ? 'legacy_success' : 'already_materialized',
      });
    } catch (error) {
      pending += 1;
      // 数据库忙时，号已经记账（事实保留），这一行只是"待重试"——
      // 不能因为落料没成就把整批说成"未入账"。
      const busy = isDatabaseBusy(error);
      resultRows.push({
        row_no: pair.rowNo, line_id: pair.lineId, code: pair.code, status: 'recorded_pending',
        reason: busy
          ? '数据库繁忙，本行尚未落料；号已入账，请稍后用原批次原号重试'
          : error instanceof AppError ? error.detail : String(error),
      });
    }
  }

  const parts: string[] = [];
  if (decision.recorded) parts.push(`新记账 ${decision.recorded} 行`);
  if (decision.reused) parts.push(`复用既有收号 ${decision.reused} 行`);
  if (legacyRows) parts.push(`历史已成功 ${legacyRows} 行（未补账本）`);
  parts.push(`已建料 ${materialized} 行`);
  if (pending) parts.push(`待处理 ${pending} 行（原因见逐行）`);

  return {
    req_id: input.reqId, batch_id: decision.batchId, replayed: false,
    recorded: decision.recorded, reused: decision.reused, legacy: legacyRows,
    materialized, pending, rows: resultRows,
    message: parts.join('，'),
  };
}

function findByCodeExceptLine(db: Db, code: string, lineId: number): Receipt | undefined {
  const receipt = findReceiptByCode(db, code);
  return receipt && Number(receipt.line_id) !== lineId ? receipt : undefined;
}

/** 兼容旧调用点（批次预检的单元测试会用到） */
export { findByLine, findByCodeExceptLine };
