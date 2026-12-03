import { createHash } from 'node:crypto';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { findReq, listReqLines, type MaterialReqLine } from './req';
import { canReadReq, loadReqScope, userHasPermission, type Subject } from './req-access';
import { exportReqToErpData } from './erp-export';
import { renderErpTemplate, ERP_TEMPLATES } from './erp-template';
import { BASE_COLUMNS } from './erp-excel';

 

/**
 * 仅测试可用的时序钩子：**不是接口开关**，HTTP 路由永远不传。
 * 用途是让"渲染期间撤权"可复现，而不是给生产留后门。
 */
export type SnapshotHooks = {
  beforeCommit?: () => Promise<void>;
  beforeDeliver?: () => Promise<void>;
};

export type BaseSnapshotResult = {
  buffer: Buffer | null;
  sha256: string | null;
  batchNo: string | null;
  reused: boolean;
  missing: boolean;
};

export const BASE_RULES_VERSION = 'erp-base-v1';

export function findBaseSnapshot(db: Db, reqId: number): {
  id: number; batch_no: string; file_sha256: string; file_bytes: Buffer; mapping: string; created_at: string;
} | undefined {
  return db.prepare('SELECT * FROM md_req_export_batch WHERE req_id = $1').get(reqId) as
    | { id: number; batch_no: string; file_sha256: string; file_bytes: Buffer; mapping: string; created_at: string }
    | undefined;
}

/** 明细集合指纹：用来证明"渲染用的那批行"与"提交时库里的行"是同一版 */
function linesFingerprint(lines: MaterialReqLine[]): string {
  const canonical = lines
    .map((line) => `${Number(line.id)}:${Number(line.line_no)}:${createHash('sha256').update(String(line.payload)).digest('hex').slice(0, 16)}`)
    .join('|');
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * 取回或首次生成基础表快照。
 *
 * 生成走"先渲染、后入库"：渲染失败不落任何快照（不允许出现"有记录没文件"的批次）。
 * 返回的字节一律来自**已提交的快照行**，不是内存里的渲染结果。
 */
export async function getOrCreateBaseSnapshot(
  db: Db, reqId: number, subject: Subject, operatorName: string, hooks: SnapshotHooks = {},
): Promise<BaseSnapshotResult> {
   
  const assertStillAllowed = (): void => {
    if (!userHasPermission(db, subject.userId, 'material.export')) {
      throw AppError.forbidden('该操作需要权限：material.export');
    }
    const scope = loadReqScope(db, reqId);
    if (!canReadReq(db, subject, scope)) {
      throw AppError.forbidden('无权访问该申请单：授权在导出过程中发生了变化');
    }
    if (scope.req.status !== 'approved' && scope.req.status !== 'exported') {
      throw AppError.conflict('单据状态已变化，不能继续导出；请刷新后重试');
    }
  };

  assertStillAllowed();

  const existing = findBaseSnapshot(db, reqId);
  if (existing) {
    // 复用分支也要核：快照是历史事实，读取权限是"现在"的
    assertStillAllowed();
    return {
      buffer: Buffer.from(existing.file_bytes),
      sha256: existing.file_sha256,
      batchNo: existing.batch_no,
      reused: true,
      missing: false,
    };
  }

  const req = findReq(db, reqId);

  /**
   * 旧批次：单据已经标记导出过，但没有快照。
   *
   * 这是升级前的既成事实。**不能渲染新文件**：新文件的批次号与行序都和 ERP 手里
   * 那份不同，一旦有人拿它去导入，回执永远对不上。这里只告诉调用方"缺快照"。
   */
  if (req.status === 'exported' || req.export_batch) {
    return { buffer: null, sha256: null, batchNo: req.export_batch, reused: false, missing: true };
  }

  const linesBefore = listReqLines(db, reqId);
  const fingerprintBefore = linesFingerprint(linesBefore);
  const data = exportReqToErpData(db, reqId);
  // exportReqToErpData 内部会再读一次明细：读到的若已不是同一版，立刻停手
  const linesAfter = listReqLines(db, reqId);
  if (linesFingerprint(linesAfter) !== fingerprintBefore) {
    throw AppError.conflict('导出期间申请单明细发生变化，本次未生成快照；请重新下载');
  }

  const { buffer } = await renderErpTemplate(
    ERP_TEMPLATES.base,
    data.map((row) => row.cells),
    BASE_COLUMNS,
  );
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  // 数据自第 5 行起；ready 与 lines 同序（分类缺映射会整单阻断，能走到这里说明行行可写）
  const mapping = linesBefore.map((line, index) => ({
    row_no: 5 + index,
    line_id: Number(line.id),
    line_no: Number(line.line_no),
  }));
  const batchNo = `EXP-${Date.now()}-${sha256.slice(0, 8)}`;
  const at = now();

  // 提交前：撤权发生在渲染期间 → 这里拒绝，什么都不写
  await hooks.beforeCommit?.();
  assertStillAllowed();

  try {
    db.transaction(() => {
      // 提交前最后一道：渲染用的那一版必须仍是当前版本
      const current = listReqLines(db, reqId);
      if (linesFingerprint(current) !== fingerprintBefore) {
        throw AppError.conflict('导出期间申请单明细发生变化，本次未生成快照；请重新下载');
      }
      db.prepare(
        `INSERT INTO md_req_export_batch (req_id, batch_no, file_sha256, file_bytes, mapping, rules_version, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      ).run(reqId, batchNo, sha256, buffer, JSON.stringify(mapping), BASE_RULES_VERSION, operatorName, at);
    }).immediate();
  } catch (error) {
    // 并发双击：另一个请求已经写入同一份快照 → 以库里的为准（不产生第二份文件）
    if (!String((error as Error).message).includes('UNIQUE')) throw error;
    const raced = findBaseSnapshot(db, reqId);
    if (!raced) throw error;
    // 并发取回同一份快照：交付前仍要核当前授权
    await hooks.beforeDeliver?.();
    assertStillAllowed();
    return { buffer: Buffer.from(raced.file_bytes), sha256: raced.file_sha256, batchNo: raced.batch_no, reused: true, missing: false };
  }

  // 返回**已提交**的那一份，而不是内存里的渲染结果
  const committed = findBaseSnapshot(db, reqId);
  if (!committed) throw AppError.conflict('快照写入后未能读回，已中止本次下载');
  // 已提交后、返回前：撤权 → 拒绝交付，但**不删除**已提交的快照（那是事实）
  await hooks.beforeDeliver?.();
  assertStillAllowed();
  return {
    buffer: Buffer.from(committed.file_bytes),
    sha256: committed.file_sha256,
    batchNo: committed.batch_no,
    reused: false,
    missing: false,
  };
}

/** 旧批次（无快照）时的提示：不伪造文件，要求用可核验的原回执映射 */
export function describeMissingSnapshot(): string {
  return '该批次缺少导出快照（升级前导出的旧批次）。系统不会伪造原文件：请用原回执按下发时的申请行号核对；'
    + '回执必须逐行提供原申请行号（line_no），缺失或歧义时整批不处理。重新下载不会生成新批次，也不会覆盖旧事实。';
}

export function assertSnapshotMatchesRows(db: Db, reqId: number, rowNos: number[]): void {
  const snapshot = findBaseSnapshot(db, reqId);
  if (!snapshot) return; // 旧批次：由调用方按"原申请行号"规则处理
  const mapping = JSON.parse(snapshot.mapping) as Array<{ row_no: number }>;
  const allowed = new Set(mapping.map((item) => Number(item.row_no)));
  const unknown = rowNos.filter((rowNo) => !allowed.has(Number(rowNo)));
  if (unknown.length) {
    throw AppError.badRequest(`回执行号不在该单据的导出快照里：${unknown.slice(0, 10).join('、')}；本次整批未入账`);
  }
}
