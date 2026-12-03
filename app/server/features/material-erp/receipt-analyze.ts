import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import type { BatchRowSnapshot } from './service';
import { parseErpDisplayName } from '../../../shared/erp-display-name';
import { checkCodePrefix } from '../material-md/erp-class-guard';
import { fixPathOf, UNDETERMINED_FIX, usageEvidenceOf, type UsageEvidence } from './usage-evidence';

 

export type ReceiptRowStatus =
  | 'accepted' | 'unchanged' | 'rejected' | 'missing' | 'conflict' | 'needs_confirm';

export type ReceiptMatchBasis = 'row-no' | 'old-code' | 'name-spec';

export type ReceiptRow = {
  /** 批次行号（导出时的第 5..N 行） */
  rowNo: number | null;
  /** 原表物理行号；清单入口为 null */
  excelRow: number | null;
  /** 清单行号；原表入口 = excelRow */
  sourceRow: number | null;
  name: string;
  code: string;
  status: ReceiptRowStatus;
  reason: string | null;
  targetItemId: number | null;
  matchBasis: ReceiptMatchBasis | null;
  /** 冲突时列出同一目标上的其他行（清单行号 + 它给的编码） */
  conflictsWith: Array<{ sourceRow: number | null; code: string }>;
  needsConfirm: boolean;
};

export type ReceiptCounts = {
  total: number;
  accepted: number;
  unchanged: number;
  rejected: number;
  missing: number;
  conflict: number;
  needsConfirm: number;
};

export type ReceiptResult = ReceiptCounts & {
  batchId: number;
  batchNo: string;
  file: string;
  sha256: string;
  orgReady: boolean;
  rows: ReceiptRow[];
};

/** 清单/原表解析后交给分析器的行（两种入口形状统一） */
export type ReceiptCandidate = {
  sourceRow: number;
  excelRow: number | null;
  code: string;
  name: string;
  spec: string;
  oldCode: string;
};

export type ReceiptConfirm = { sourceRow: number; itemId: number };

const USAGE_TEXT: Record<string, string> = {
  verify: '验证码', production: '生产码', trial: '试制版', formal: '正式版', single: '单码',
};

function usageOf(item: ItemRow): string | null {
  return item.snapshot.codeUsage ?? null;
}

type ItemRow = {
  id: number;
  rowNo: number | null;
  erpCode: string | null;
  snapshot: BatchRowSnapshot;
  /** 这颗料"当时该用哪个前缀"的证据（fix4）：批次快照 → 送审冻结 → 发布事实 → 无 */
  evidence: UsageEvidence;
};

function loadItems(db: Db, batchId: number): ItemRow[] {
  const rows = db.prepare('SELECT * FROM md_erp_batch_item WHERE batch_id = ? ORDER BY COALESCE(row_no, 9999), id')
    .all(batchId) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const snapshot = JSON.parse(String(row.snapshot_json)) as BatchRowSnapshot;
    return {
      id: Number(row.id),
      rowNo: row.row_no === null || row.row_no === undefined ? null : Number(row.row_no),
      erpCode: (row.erp_code as string | null) ?? null,
      snapshot,
      evidence: usageEvidenceOf(db, {
        releaseItemId: Number(row.release_item_id),
        revisionId: Number(row.revision_id),
        snapshotUsage: snapshot.codeUsage ?? null,
      }),
    };
  });
}

/** 按证据判这一行的编码前缀；证据不足时 kind=undetermined，由调用方按"待核"处理 */
function prefixCheckOf(item: ItemRow, code: string) {
  return checkCodePrefix({
    code,
    financialCategory: item.snapshot.financialCategory ?? null,
    usage: item.evidence.usage,
    maturity: item.evidence.maturity,
  });
}

/** 原表回填：按物理行号 = 批次行号定位 */
function matchByRowNo(row: ReceiptCandidate, items: ItemRow[]): { item: ItemRow | null; basis: ReceiptMatchBasis; issue: string | null } {
  const item = items.find((candidate) => candidate.rowNo !== null && candidate.rowNo === row.excelRow) ?? null;
  const known = items.map((candidate) => candidate.rowNo).filter((value): value is number => value !== null);
  return {
    item,
    basis: 'row-no',
    issue: item ? null : `第 ${row.excelRow} 行不属于本批（本批数据行为 ${known.join('、') || '无'}）`,
  };
}

/** 清单：先旧编码，后名称+规格（唯一才命中） */
function matchByContent(row: ReceiptCandidate, items: ItemRow[]): { item: ItemRow | null; basis: ReceiptMatchBasis; issue: string | null } {
  if (row.oldCode) {
    const hits = items.filter((item) => (item.snapshot.legacyCode ?? '').trim() === row.oldCode.trim());
    if (hits.length === 1) {
      const item = hits[0];
      const problem = contentProblem(row, item);
      return { item, basis: 'old-code', issue: problem };
    }
    if (hits.length > 1) {
      return { item: null, basis: 'old-code', issue: `旧编码 ${row.oldCode} 在本批对应多行，无法判断` };
    }
    // 旧码在本批找不到：继续尝试名称+规格（绿色工具的口径：两种匹配可交叉命中同一行）
  }
  if (!row.name) {
    return {
      item: null, basis: 'name-spec',
      issue: row.oldCode
        ? `旧编码 ${row.oldCode} 在本批找不到，且没有名称可用于二次匹配`
        : `清单第 ${row.sourceRow} 行既没有旧编码也没有名称，无法核对`,
    };
  }
  /**
   * 名称匹配按**基名**（去掉用途后缀）比，这样两种写法都能对上；
   * 同基名多行（同物料不同用途）时，用名称里的后缀消歧；没有后缀就按"歧义"拒绝，不猜。
   */
  const parsed = parseErpDisplayName(row.name);
  let byContent = items.filter((item) => item.snapshot.name === parsed.baseName && (item.snapshot.spec ?? '') === row.spec);
  if (parsed.suffixUsage) {
    byContent = byContent.filter((item) => usageOf(item) === parsed.suffixUsage);
  }
  if (byContent.length === 1) return { item: byContent[0], basis: 'name-spec', issue: null };
  if (byContent.length > 1) {
    return {
      item: null, basis: 'name-spec',
      issue: `名称「${row.name}」+ 规格「${row.spec || '空'}」在本批命中 ${byContent.length} 行（用途不同），`
        + '请带上（试制版）/（正式版）明确是哪一个，或在批量里逐行核对',
    };
  }
  return {
    item: null, basis: 'name-spec',
    issue: `本批没有名称「${parsed.baseName}」+ 规格「${row.spec || '空'}」的物料，未回填`,
  };
}

 
function contentProblem(row: ReceiptCandidate, item: ItemRow): string | null {
  if (row.name) {
    const parsed = parseErpDisplayName(row.name);
    if (parsed.baseName !== item.snapshot.name) {
      return `名称与第 ${item.rowNo ?? '?'} 行不一致（本批为「${item.snapshot.name}」），可能贴错行`;
    }
    const targetUsage = usageOf(item);
    if (parsed.suffixUsage && targetUsage && parsed.suffixUsage !== targetUsage) {
      return `名称写的是「${parsed.suffixUsage === 'trial' ? '试制版' : '正式版'}」，`
        + `但第 ${item.rowNo ?? '?'} 行这一批是「${USAGE_TEXT[targetUsage] ?? targetUsage}」，用途不符，不匹配`;
    }
  }
  if (row.spec && row.spec !== (item.snapshot.spec ?? '')) {
    return `规格与第 ${item.rowNo ?? '?'} 行不一致（本批为「${item.snapshot.spec ?? '空'}」）`;
  }
  return null;
}

function crossItemOwner(db: Db, batchId: number, code: string, itemId: number): { batchNo: string; rowNo: number | null } | null {
  const hit = db.prepare(`
    SELECT bi.row_no, b.batch_no FROM md_erp_batch_item bi
      JOIN md_erp_batch b ON b.id = bi.batch_id
     WHERE bi.erp_code = ? AND bi.id <> ?
  `).get(code, itemId) as { row_no: number | null; batch_no: string } | undefined;
  if (hit) return { batchNo: String(hit.batch_no), rowNo: hit.row_no === null ? null : Number(hit.row_no) };
  // 同一批里其他目标也可能在本次被写入同一个码，由后面的 codeOwner 检查覆盖
  void batchId;
  return null;
}

function isConfirmed(list: ReceiptConfirm[], sourceRow: number, itemId: number): boolean {
  return list.some((row) => Number(row.sourceRow) === sourceRow && Number(row.itemId) === itemId);
}

export type AnalyzeOptions = {
  /** 提交时带办理人逐行确认；预览传空数组 */
  confirm?: ReceiptConfirm[];
};

/**
 * 归组 + 判定：**纯内存**，不写库。
 *
 * 返回的 `acceptedRows` 只是"计划写入"；真正写没写由调用方的 `changes` 决定。
 */
export function analyzeReceipt(
  db: Db, batchId: number, candidates: ReceiptCandidate[],
  match: (row: ReceiptCandidate, items: ItemRow[]) => { item: ItemRow | null; basis: ReceiptMatchBasis; issue: string | null },
  options: AnalyzeOptions = {},
): { rows: ReceiptRow[]; acceptedRows: Array<{ itemId: number; code: string; sourceRow: number }>; counts: ReceiptCounts } {
  const batch = db.prepare('SELECT status FROM md_erp_batch WHERE id = ?').get(batchId) as { status: string } | undefined;
  if (!batch) throw AppError.notFound('批次不存在');
  if (String(batch.status) === 'draft') throw AppError.conflict('这一批还没导出基础表，不能回填编码；先导出再回填');

  const items = loadItems(db, batchId);
  const confirm = options.confirm ?? [];
  const out: ReceiptRow[] = [];
  const groups = new Map<number, ReceiptRow[]>();
  /**
   * 错前缀只**标记**，不在这里剔除（fix4）。
   * key 用行对象本身：同一份文件里同一目标可能有多行，靠 sourceRow 不够稳（清单可能重复行号）。
   */
  const prefixProblems = new WeakMap<ReceiptRow, { reason: string; kind: string }>();
  const prefixOf = (row: ReceiptRow) => prefixProblems.get(row)?.reason ?? null;

  for (const row of candidates) {
    const matched = match(row, items);
    const base: ReceiptRow = {
      rowNo: matched.item?.rowNo ?? null,
      excelRow: row.excelRow,
      sourceRow: row.sourceRow,
      name: row.name,
      code: row.code,
      status: 'accepted',
      reason: null,
      targetItemId: matched.item?.id ?? null,
      matchBasis: matched.basis,
      conflictsWith: [],
      needsConfirm: matched.basis === 'name-spec',
    };
    if (!matched.item) {
      out.push({ ...base, status: 'rejected', reason: matched.issue ?? '无法确定这一行属于哪一颗' });
      continue;
    }
    const problem = contentProblem(row, matched.item);
    if (problem) {
      out.push({ ...base, status: 'rejected', reason: problem });
      continue;
    }
    if (!row.code) {
      out.push({ ...base, status: 'missing', reason: '这一行还没填 ERP 编码' });
      continue;
    }
    /**
     * 错号判定（step4/fix3 引入，fix4 改位置）：先标记、后归组。
     *
     * 归组必须看到所有候选码——同一颗料同时收到合法 5 码与错误 10 码时，
     * 要按"同目标两个不同码两行都拒"处理，不能因为先剔掉错码而把合法码写进去。
     */
    const prefixCheck = prefixCheckOf(matched.item, row.code);
    if (!prefixCheck.ok) {
      prefixProblems.set(base, { reason: prefixCheck.reason, kind: prefixCheck.kind });
    }
    out.push(base);
    const bucket = groups.get(matched.item.id) ?? [];
    bucket.push(base);
    groups.set(matched.item.id, bucket);
  }

  // 同码跨目标：两个不同批次行都想认领同一个编码 → 两边都拒（数据库唯一约束会拦，不能靠"先抢先得"）
  const codeTargets = new Map<string, Set<number>>();
  for (const [itemId, group] of groups) {
    for (const row of group) {
      const set = codeTargets.get(row.code) ?? new Set<number>();
      set.add(itemId);
      codeTargets.set(row.code, set);
    }
  }

  const acceptedRows: Array<{ itemId: number; code: string; sourceRow: number }> = [];
  const claimedCodes = new Map<string, number>(); // 本文件已决定写入的码 → 目标

  for (const [itemId, group] of groups) {
    const item = items.find((candidate) => candidate.id === itemId)!;
    const distinct = [...new Set(group.map((row) => row.code))];

    // 1) 同一目标多个不同编码：全组冲突，一个都不写
    if (distinct.length > 1) {
      for (const row of group) {
        row.status = 'conflict';
        row.conflictsWith = group.filter((other) => other !== row).map((other) => ({ sourceRow: other.sourceRow, code: other.code }));
        /**
         * 冲突原因必须三件事齐全（fix4）：**双方行号**、各自给的码、以及错前缀原因。
         * 只写"收到两个不同编码"会让办理人以为随便选一个都行——如果其中一个是错类编码，
         * 那它根本不是"另一个候选"，而是必须被丢弃的错误。
         */
        const prefixNotes = group
          .filter((other) => prefixOf(other))
          .map((other) => `其中第 ${other.sourceRow} 行的 ${other.code} 不能用：${prefixOf(other)}`)
          .join('；');
        row.reason = `同一批次行（第 ${item.rowNo ?? '?'} 行「${item.snapshot.name}」）收到 ${distinct.length} 个不同编码：`
          + group.map((other) => `第 ${other.sourceRow} 行给 ${other.code}`).join('、')
          + (prefixNotes ? `。${prefixNotes}` : '')
          + `；按"同目标两个不同码两行都拒"的规则，本行不写入。`
          + '请核对后只保留一个正确编码再导入';
      }
      continue;
    }

    const code = distinct[0];
    /**
     * 1.5) 组内只有一个编码，但该编码前缀与用途矛盾 / 用途本身判不出来：
     * 整组拒绝。此时不存在"两个码选一个"的问题，直接把原因和可走的纠正路径说清楚。
     */
    const solePrefix = group.map((row) => prefixOf(row)).find((text): text is string => Boolean(text)) ?? null;
    if (solePrefix) {
      /**
       * 区分两种"不能用"：
       * - 错前缀：编码本身错，但用途是清楚的 → 按码的状态给"重导/转人工"；
       * - 用途待核：连该发哪个前缀都没定 → 不能说"重新导入即可"，那是让人猜。
       */
      const kind = group.map((row) => prefixProblems.get(row)?.kind).find((value) => Boolean(value)) ?? 'mismatch';
      const itemFix = kind === 'undetermined' ? UNDETERMINED_FIX : fixPathOf(item.erpCode);
      for (const row of group) {
        row.status = 'rejected';
        row.reason = `${solePrefix}。本行不写入；${itemFix.text}`;
      }
      continue;
    }

    // 2) 同一编码指向多个目标：涉及的行都冲突
    if ((codeTargets.get(code)?.size ?? 0) > 1) {
      for (const row of group) {
        row.status = 'conflict';
        row.conflictsWith = [...(codeTargets.get(code) ?? [])]
          .filter((other) => other !== itemId)
          .map((other) => {
            const target = items.find((candidate) => candidate.id === other)!;
            return { sourceRow: null, code: `${code}（第 ${target.rowNo ?? '?'} 行「${target.snapshot.name}」）` };
          });
        row.reason = `编码 ${code} 在本文件里指向多个批次行，无法判断属于哪一颗；本行不写入`;
      }
      continue;
    }

    // 3) 同码重复：保留清单行号最小的一条，其余标 unchanged（不重复新增）
    const ordered = [...group].sort((a, b) => (a.sourceRow ?? 0) - (b.sourceRow ?? 0));
    for (let index = 1; index < ordered.length; index += 1) {
      ordered[index].status = 'unchanged';
      ordered[index].reason = `同一编码在本文件里重复出现（第 ${ordered[0].sourceRow} 行已给出），只写一次`;
    }
    const main = ordered[0];

    // 4) 已回填：同码 = unchanged；不同码 = 冲突（不覆盖原事实）
    if (item.erpCode) {
      if (item.erpCode === code) {
        main.status = 'unchanged';
        main.reason = null;
      } else {
        main.status = 'conflict';
        main.reason = `这一行已回填为 ${item.erpCode}，本文件给 ${code}，不能改号；换号需走例外流程`;
      }
      continue;
    }

    // 5) 撞别批：该码已属于其他批次行
    const owner = crossItemOwner(db, batchId, code, itemId);
    if (owner) {
      main.status = 'rejected';
      main.reason = `编码 ${code} 已被批次 ${owner.batchNo} 的第 ${owner.rowNo ?? '?'} 行占用`;
      continue;
    }

    // 6) 本文件内同码已决定写入另一目标（理论上第 2 步已拦，这里兜底）
    if (claimedCodes.has(code)) {
      main.status = 'conflict';
      main.reason = `编码 ${code} 在本文件里已分配给另一个批次行，本行不写入`;
      continue;
    }

    // 7) 仅名称+规格匹配：必须逐行确认
    if (main.needsConfirm && !isConfirmed(confirm, main.sourceRow ?? -1, itemId)) {
      main.status = 'needs_confirm';
      main.reason = '仅凭名称 + 规格匹配到这一颗：请逐行确认候选后再提交；未确认不写入';
      continue;
    }

    main.status = 'accepted';
    main.reason = null;
    claimedCodes.set(code, itemId);
    acceptedRows.push({ itemId, code, sourceRow: main.sourceRow ?? 0 });
  }

  // 未出现在文件里的批次行：标 missing（已有码的也提示"文件里没有"，但不影响）
  const seen = new Set(out.filter((row) => row.targetItemId !== null).map((row) => row.targetItemId!));
  for (const item of items) {
    if (seen.has(item.id)) continue;
    out.push({
      rowNo: item.rowNo, excelRow: null, sourceRow: null,
      name: item.snapshot.name, code: item.erpCode ?? '',
      status: 'missing',
      reason: item.rowNo === null ? '这一行还没导出（没有行号）' : `文件里没有第 ${item.rowNo} 行`,
      targetItemId: item.id, matchBasis: null, conflictsWith: [], needsConfirm: false,
    });
  }

  out.sort((a, b) => (a.rowNo ?? 9999) - (b.rowNo ?? 9999) || (a.sourceRow ?? 0) - (b.sourceRow ?? 0));

  const count = (status: ReceiptRowStatus) => out.filter((row) => row.status === status).length;
  return {
    rows: out,
    acceptedRows,
    counts: {
      total: out.length,
      accepted: count('accepted'),
      unchanged: count('unchanged'),
      rejected: count('rejected'),
      missing: count('missing'),
      conflict: count('conflict'),
      needsConfirm: count('needs_confirm'),
    },
  };
}

export function matchByRowNumber(row: ReceiptCandidate, items: ItemRow[]) {
  return matchByRowNo(row, items);
}

export function matchByContentFields(row: ReceiptCandidate, items: ItemRow[]) {
  return matchByContent(row, items);
}

/**
 * 组织表门槛：不光看"有没有码"，还要看"码对不对"。
 *
 * 只判有没有码的话，回填结果会告诉办理人"可以生成组织表"，点下去却被服务端拦住——
 * 同一个事实两处结论不同，比直接说"还差什么"更难用。
 */
export function receiptSummary(db: Db, batchId: number): { orgReady: boolean } {
  const rows = db.prepare(`
    SELECT row_no, erp_code, release_item_id, revision_id, snapshot_json
      FROM md_erp_batch_item WHERE batch_id = ?
  `).all(batchId) as Array<{ row_no: number | null; erp_code: string | null; release_item_id: number; revision_id: number; snapshot_json: string }>;
  for (const row of rows) {
    const code = String(row.erp_code ?? '').trim();
    if (!code) return { orgReady: false };
    const snapshot = JSON.parse(String(row.snapshot_json)) as BatchRowSnapshot;
    // fix4：用途必须按证据判；旧 3 类批次没有证据时不能算"可以生成组织表"
    const evidence = usageEvidenceOf(db, {
      releaseItemId: Number(row.release_item_id),
      revisionId: Number(row.revision_id),
      snapshotUsage: snapshot.codeUsage ?? null,
    });
    const check = checkCodePrefix({
      code,
      financialCategory: snapshot.financialCategory ?? null,
      usage: evidence.usage,
      maturity: evidence.maturity,
    });
    if (!check.ok) return { orgReady: false };
  }
  return { orgReady: true };
}

/**
 * 提交：重新解析、重新归组（不信任预览结果），一个事务里写。
 *
 * **只计实际写入**：每条 `UPDATE` 的 `changes` 才计入 accepted；changes=0 时重查：
 * - 已是同一码 → unchanged（并发/重复导入）；
 * - 已是别的码 → conflict（并发被别人写了另一个号）。
 */
export function commitReceipt(
  db: Db, actor: { userId: number; username: string },
  batchId: number, candidates: ReceiptCandidate[],
  match: (row: ReceiptCandidate, items: ItemRow[]) => { item: ItemRow | null; basis: ReceiptMatchBasis; issue: string | null },
  file: { name: string; sha256: string; bytes: number },
  options: AnalyzeOptions = {},
): { counts: ReceiptCounts; rows: ReceiptRow[] } {
  const analysis = analyzeReceipt(db, batchId, candidates, match, options);
  const at = new Date().toISOString();
  const actual: ReceiptCounts = {
    total: analysis.counts.total,
    accepted: 0,
    unchanged: analysis.counts.unchanged,
    rejected: analysis.counts.rejected,
    missing: analysis.counts.missing,
    conflict: analysis.counts.conflict,
    needsConfirm: analysis.counts.needsConfirm,
  };

  const rowBySource = new Map<number, ReceiptRow>();
  for (const row of analysis.rows) if (row.sourceRow !== null) rowBySource.set(row.sourceRow, row);

  try {
    db.transaction(() => {
      const update = db.prepare(`UPDATE md_erp_batch_item
          SET erp_code = ?, code_source = 'receipt', code_received_at = ?, code_received_by = ?
        WHERE id = ? AND (erp_code IS NULL OR erp_code = '')`);
      for (const plan of analysis.acceptedRows) {
        const result = update.run(plan.code, at, actor.username, plan.itemId);
        const view = rowBySource.get(plan.sourceRow);
        if (Number(result.changes) === 1) {
          actual.accepted += 1;
          continue;
        }
        // 没写进去：重查当前码，区分"并发同码"与"并发异码"
        const fresh = db.prepare('SELECT erp_code FROM md_erp_batch_item WHERE id = ?').get(plan.itemId) as { erp_code: string | null } | undefined;
        if (fresh?.erp_code === plan.code) {
          actual.unchanged += 1;
          if (view) { view.status = 'unchanged'; view.reason = '同一编码已在同一时刻写入，本次不重复写'; }
        } else {
          actual.conflict += 1;
          if (view) {
            view.status = 'conflict';
            view.reason = `写入前这一刻该行已被改为 ${fresh?.erp_code ?? '空'}，本次未写入`;
          }
        }
      }
      db.prepare(`INSERT INTO md_erp_receipt
          (batch_id, file_name, sha256, bytes, rows_total, accepted, unchanged, rejected, missing,
           conflicts, needs_confirm, result_json, received_by, received_by_name, received_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(batchId, file.name, file.sha256, file.bytes, actual.total, actual.accepted, actual.unchanged,
          actual.rejected, actual.missing, actual.conflict, actual.needsConfirm,
          JSON.stringify(analysis.rows), actor.userId, actor.username, at);
    }).immediate();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE constraint failed: md_erp_batch_item\.erp_code/i.test(message)) {
      throw AppError.conflict('有编码在同一时刻被另一批或另一行占用，本次未写入任何编码；刷新后重试');
    }
    throw error;
  }

  return { counts: actual, rows: analysis.rows };
}

/* ------------------------------------------------------------------ *
 * 旧回执只读差异报告（不改历史）
 * ------------------------------------------------------------------ */

export type ReceiptAuditDiff = {
  rowNo: number | null;
  name: string;
  claimedCode: string;
  actualCode: string | null;
  kind: 'absent' | 'different';
};

export type ReceiptAuditEntry = {
  receiptId: number;
  batchId: number;
  batchNo: string;
  fileName: string;
  receivedBy: string;
  receivedAt: string;
  claimed: { total: number; accepted: number; unchanged: number; rejected: number; missing: number };
  actual: { matched: number; absent: number; different: number };
  diffs: ReceiptAuditDiff[];
};

 
export function auditReceipts(db: Db): {
  receipts: ReceiptAuditEntry[];
  unrecorded: Array<{ batchNo: string; rowNo: number | null; name: string; code: string }>;
  summary: { receipts: number; withDiff: number; diffs: number; unrecorded: number };
} {
  const rows = db.prepare(`
    SELECT r.*, b.batch_no FROM md_erp_receipt r
      JOIN md_erp_batch b ON b.id = r.batch_id
     ORDER BY r.id DESC
  `).all() as Array<Record<string, unknown>>;

  const receipts: ReceiptAuditEntry[] = [];
  const claimedCodes = new Set<string>();

  for (const row of rows) {
    let parsed: ReceiptRow[] = [];
    try { parsed = JSON.parse(String(row.result_json)) as ReceiptRow[]; } catch { parsed = []; }
    const batchId = Number(row.batch_id);
    const diffs: ReceiptAuditDiff[] = [];
    let matched = 0;

    for (const item of parsed) {
      if (item.status !== 'accepted') continue;
      const target = item.rowNo === null
        ? null
        : db.prepare('SELECT erp_code, snapshot_json FROM md_erp_batch_item WHERE batch_id = ? AND row_no = ?')
          .get(batchId, item.rowNo) as { erp_code: string | null; snapshot_json: string } | undefined;
      const name = item.name || (target ? (JSON.parse(String(target.snapshot_json)) as { name: string }).name : '');
      if (!target) {
        diffs.push({ rowNo: item.rowNo, name, claimedCode: item.code, actualCode: null, kind: 'absent' });
        continue;
      }
      if (target.erp_code === item.code) {
        matched += 1;
        claimedCodes.add(`${batchId}:${item.rowNo}:${item.code}`);
      } else {
        diffs.push({ rowNo: item.rowNo, name, claimedCode: item.code, actualCode: target.erp_code ?? null, kind: 'different' });
      }
    }

    receipts.push({
      receiptId: Number(row.id),
      batchId,
      batchNo: String(row.batch_no),
      fileName: String(row.file_name),
      receivedBy: String(row.received_by_name),
      receivedAt: String(row.received_at),
      claimed: {
        total: Number(row.rows_total), accepted: Number(row.accepted),
        unchanged: Number(row.unchanged), rejected: Number(row.rejected), missing: Number(row.missing),
      },
      actual: {
        matched,
        absent: diffs.filter((diff) => diff.kind === 'absent').length,
        different: diffs.filter((diff) => diff.kind === 'different').length,
      },
      diffs,
    });
  }

  const coded = db.prepare(`
    SELECT b.batch_no, bi.row_no, bi.erp_code, bi.snapshot_json, bi.batch_id
      FROM md_erp_batch_item bi JOIN md_erp_batch b ON b.id = bi.batch_id
     WHERE bi.erp_code IS NOT NULL AND bi.erp_code <> ''
  `).all() as Array<Record<string, unknown>>;
  const unrecorded = coded
    .filter((item) => !claimedCodes.has(`${Number(item.batch_id)}:${Number(item.row_no)}:${String(item.erp_code)}`))
    .map((item) => ({
      batchNo: String(item.batch_no),
      rowNo: item.row_no === null ? null : Number(item.row_no),
      name: (JSON.parse(String(item.snapshot_json)) as { name: string }).name,
      code: String(item.erp_code),
    }));

  return {
    receipts,
    unrecorded,
    summary: {
      receipts: receipts.length,
      withDiff: receipts.filter((entry) => entry.diffs.length > 0).length,
      diffs: receipts.reduce((sum, entry) => sum + entry.diffs.length, 0),
      unrecorded: unrecorded.length,
    },
  };
}
