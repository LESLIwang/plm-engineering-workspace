import ExcelJS from 'exceljs';
import { AppError } from '../../core/errors';
import type { MaterialReqLine } from './req';
import { assertSafeXlsx, type XlsxScanResult } from './xlsx-guard';

 

export const MAX_RECEIPT_BYTES = 10 * 1024 * 1024;
export const MAX_RECEIPT_ROWS = 5000;

const CODE_ALIASES = ['物料编码', 'ERP编码', '编码', '料号', '物料号', 'masterid.number', 'number'];
const NAME_ALIASES = ['物料名称', '名称', 'name', 'name.zh_cn'];
const SPEC_ALIASES = ['规格型号', '规格', 'modelnum'];
const LINE_NO_ALIASES = ['原申请行号', '申请行号', 'PLM行号', 'plm行号', '原行号'];
/** 这些列名看起来像行号，其实是 Excel 序号或 ERP 自己的行号——**不能**当申请行号 */
const LINE_NO_FORBIDDEN = ['序号', '行号', '行', 'no', 'no.'];
/** 单据/批次身份列：有它且与本单一致，行号才算强证据 */
const DOC_NO_ALIASES = ['申请单号', '单据编号', '申请编号', '单据号', 'plm申请单号', 'plm单号', '导出批次', '批次号'];

export type ParsedReceiptRow = {
  /** Excel 物理行号，仅用于展示与定位 */
  excel_row: number;
  code: string;
  name: string;
  spec: string;
  /** 回执里带的原申请行号（只在列名明确时才有） */
  line_no: number | null;
  /** 回执里带的单据/批次号（每行可能都有；一致性由上层判断） */
  doc_no: string | null;
  /** 名称/规格来自公式或外链：值不可作为核对证据 */
  formula_fields: Array<'name' | 'spec'>;
};

export type ReceiptParseResult = {
  sheet_name: string;
  header_row: number;
  rows: ParsedReceiptRow[];
  /** 明确不处理的行（空行、缺编码、格式坏、外部批次行），逐条给出原因 */
  ignored: Array<{ excel_row: number; reason: string }>;
  warnings: string[];
  /** 被忽略的空白工作表（不静默丢弃，要说出来） */
  ignored_sheets: string[];
  /** 工作簿结构统计（条目数/解压体积），用于日志与排障 */
  archive: XlsxScanResult;
};

type CellRead = { text: string; formula: boolean; broken: boolean };

function readCell(cell: ExcelJS.Cell): CellRead {
  const value = cell.value as unknown;
  if (value === null || value === undefined) return { text: '', formula: false, broken: false };
  if (typeof value === 'number') {
    // 编码列被 Excel 存成数字：整数转字符串；带小数/科学计数法的留原样让校验拒绝
    return { text: String(value), formula: false, broken: false };
  }
  if (typeof value === 'string') return { text: value.trim(), formula: false, broken: false };
  if (value instanceof Date) return { text: value.toISOString(), formula: false, broken: false };
  if (typeof value === 'object') {
    const rich = value as {
      text?: string; result?: unknown; richText?: Array<{ text: string }>;
      formula?: string; sharedFormula?: string; error?: string;
    };
    // 公式（含共享公式）与外链取值：值可能是缓存的，不能当"申请人填的"
    if (typeof rich.formula === 'string' || typeof rich.sharedFormula === 'string') {
      const cached = rich.result;
      let text = '';
      if (typeof cached === 'string') text = cached.trim();
      else if (typeof cached === 'number') text = String(cached);
      return { text, formula: true, broken: false };
    }
    if (typeof rich.error === 'string') return { text: '', formula: false, broken: true };
    if (Array.isArray(rich.richText)) {
      return { text: rich.richText.map((item) => item.text).join('').trim(), formula: false, broken: false };
    }
    if (typeof rich.text === 'string') return { text: rich.text.trim(), formula: false, broken: false };
    if (rich.result !== undefined) return { text: String(rich.result).trim(), formula: false, broken: false };
  }
  return { text: String(value).trim(), formula: false, broken: false };
}

function normalize(text: string): string {
  return String(text ?? '').replace(/\u3000/g, ' ').replace(/\s+/g, ' ').trim();
}

function pickColumn(header: string[], aliases: string[]): number | null {
  const lowered = header.map((item) => normalize(item).toLowerCase());
  for (const alias of aliases) {
    const target = alias.toLowerCase();
    const index = lowered.indexOf(target);
    if (index >= 0) return index;
  }
  for (const alias of aliases) {
    const target = alias.toLowerCase();
    const index = lowered.findIndex((item) => item && item.includes(target));
    if (index >= 0) return index;
  }
  return null;
}

function pickLineNoColumn(header: string[]): number | null {
  const lowered = header.map((item) => normalize(item).toLowerCase());
  for (let index = 0; index < lowered.length; index += 1) {
    const value = lowered[index];
    if (!value) continue;
    // 先排除"序号/行号"这类歧义列，再看明确别名
    if (LINE_NO_FORBIDDEN.some((bad) => value === bad.toLowerCase())) continue;
    if (LINE_NO_ALIASES.some((alias) => value === alias.toLowerCase())) return index;
  }
  return null;
}

/**
 * 工作表是否"确实有数据"。
 *
 * 有扫描预算（5000 行 / 20000 格）：预算用完仍看不出内容时，**按"有数据"处理**——
 * 宁可让人把多余的工作表删掉，也不能把一张可能带数据的表当成空白悄悄丢掉。
 * 预算本身是为了防止构造出来的超大 rowCount 把探测变成资源消耗。
 */
function sheetHasData(sheet: ExcelJS.Worksheet): boolean {
  const totalRows = sheet.rowCount || 0;
  const limit = Math.min(totalRows, 5000);
  let budget = 20000;
  for (let rowNumber = 1; rowNumber <= limit; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const cells = Math.min(row.cellCount, 200);
    for (let col = 1; col <= cells; col += 1) {
      budget -= 1;
      if (budget <= 0) return true; // 扫不完：不能证明是空白表
      if (readCell(row.getCell(col)).text) return true;
    }
  }
  return totalRows > limit; // 有超出扫描范围的行：同样不能证明空白
}

/**
 * 解析工作簿：只读、不写库。任何结构性问题抛 400（请求/文件问题），不吞。
 *
 * **支持范围**（与 RECEIPT-FORMAT.md 一致）：一张有效数据工作表。
 * 多张有数据的表 → 明确拒绝，不"只读第一张"把后面的悄悄丢掉。
 */
export async function parseReceiptWorkbook(buffer: Buffer): Promise<ReceiptParseResult> {
  if (buffer.length === 0) throw AppError.badRequest('上传的文件是空的');
  if (buffer.length > MAX_RECEIPT_BYTES) {
    throw AppError.badRequest(`文件超过 ${Math.round(MAX_RECEIPT_BYTES / 1024 / 1024)} MB 上限，请拆分后再上传`);
  }
   
  const archive = assertSafeXlsx(buffer);

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch (error) {
    throw AppError.badRequest(
      '无法读取这个 Excel：文件可能已损坏、被加密，或不是真正的 .xlsx。'
      + '请用 Excel/WPS 另存为「Excel 工作簿（*.xlsx）」后重试。',
    );
  }

  const dataSheets = workbook.worksheets.filter((sheet) => sheetHasData(sheet));
  const blankSheets = workbook.worksheets.filter((sheet) => !dataSheets.includes(sheet)).map((sheet) => sheet.name);
  if (!dataSheets.length) throw AppError.badRequest('这个工作簿里没有有数据的工作表');
  if (dataSheets.length > 1) {
    throw AppError.badRequest(
      `这个工作簿有 ${dataSheets.length} 张有数据的工作表（${dataSheets.map((sheet) => `「${sheet.name}」`).join('、')}）：`
      + '本轮只支持一张回执表。请只保留一张有数据的表（其余清空或另存为单独文件）后重新导出 —— '
      + '系统不会自行挑选，也不会把后面的表丢掉。',
    );
  }
  const sheet = dataSheets[0];

  // 表头：前 10 行里找同时能认出"编码"和"名称"的那一行
  let headerRow = 0;
  let codeCol: number | null = null;
  let nameCol: number | null = null;
  let specCol: number | null = null;
  let lineNoCol: number | null = null;
  let docNoCol: number | null = null;

  for (let rowNumber = 1; rowNumber <= Math.min(10, sheet.rowCount); rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const cells: string[] = [];
    for (let col = 1; col <= row.cellCount; col += 1) cells.push(readCell(row.getCell(col)).text);
    const code = pickColumn(cells, CODE_ALIASES);
    const name = pickColumn(cells, NAME_ALIASES);
    if (code !== null && name !== null) {
      headerRow = rowNumber;
      codeCol = code + 1;
      nameCol = name + 1;
      const spec = pickColumn(cells, SPEC_ALIASES);
      specCol = spec === null ? null : spec + 1;
      const lineNo = pickLineNoColumn(cells);
      lineNoCol = lineNo === null ? null : lineNo + 1;
      const docNo = pickColumn(cells, DOC_NO_ALIASES);
      docNoCol = docNo === null ? null : docNo + 1;
      break;
    }
  }

  if (!headerRow || codeCol === null || nameCol === null) {
    throw AppError.badRequest(
      `没认出回执的表头：前 10 行里需要有「物料编码」和「物料名称」两列（当前工作表「${sheet.name}」）。`
      + '如果列名不同，请把表头改成这两个名字后重试。',
    );
  }

  const rows: ParsedReceiptRow[] = [];
  const ignored: ReceiptParseResult['ignored'] = [];
  const warnings: string[] = [];
  if (lineNoCol === null) {
    warnings.push('回执里没有「原申请行号」列：只能按名称+规格给出候选，逐条确认后才能入账。');
  }
  if (docNoCol === null) {
    warnings.push(
      '回执里没有「申请单号/批次号」列：无法核验批次身份，'
      + '所有行都按「需人工核对」处理，不会自动入账。',
    );
  }
  if (blankSheets.length) {
    warnings.push(`已忽略 ${blankSheets.length} 张空白工作表：${blankSheets.map((name) => `「${name}」`).join('、')}。`);
  }

  for (let rowNumber = headerRow + 1; rowNumber <= sheet.rowCount; rowNumber += 1) {
    if (rows.length >= MAX_RECEIPT_ROWS) {
      throw AppError.badRequest(`回执超过 ${MAX_RECEIPT_ROWS} 行上限，请拆分后再上传`);
    }
    const row = sheet.getRow(rowNumber);
    const codeCell = readCell(row.getCell(codeCol));
    const nameCell = readCell(row.getCell(nameCol));
    const specCell = specCol === null ? { text: '', formula: false, broken: false } : readCell(row.getCell(specCol));
    const lineNoCell = lineNoCol === null ? { text: '', formula: false, broken: false } : readCell(row.getCell(lineNoCol));
    const docNoCell = docNoCol === null ? { text: '', formula: false, broken: false } : readCell(row.getCell(docNoCol));

    const codeRaw = codeCell.text;
    const name = nameCell.text;
    const spec = specCell.text;
    if (!codeRaw && !name && !spec) continue; // 真空行：跳过，不算"忽略清单"

    if (codeCell.formula) {
      ignored.push({
        excel_row: rowNumber,
        reason: '物料编码是公式或外链取值，不是 ERP 写下的文本：请粘贴为值（或让 ERP 导出纯文本列）后重试',
      });
      continue;
    }
    if (!codeRaw) {
      ignored.push({ excel_row: rowNumber, reason: '没有物料编码' });
      continue;
    }
    // 编码必须是 11 位数字且首位非 0；被 Excel 转成科学计数法的会在这里被拦下
    const code = normalize(codeRaw).replace(/\s+/g, '');
    if (!/^[1-9]\d{10}$/.test(code)) {
      ignored.push({
        excel_row: rowNumber,
        reason: `编码「${codeRaw}」不是 11 位数字（首位不能为 0）。若 Excel 把它显示成 1.001E+10，请把该列设为文本后重新导出`,
      });
      continue;
    }
    if (lineNoCell.formula) {
      ignored.push({
        excel_row: rowNumber,
        reason: '原申请行号是公式或外链取值，不能作为匹配依据：请粘贴为值后重试',
      });
      continue;
    }
    let lineNo: number | null = null;
    if (lineNoCell.text) {
      const parsed = Number(normalize(lineNoCell.text));
      if (!Number.isInteger(parsed) || parsed <= 0) {
        ignored.push({ excel_row: rowNumber, reason: `原申请行号「${lineNoCell.text}」不是正整数` });
        continue;
      }
      lineNo = parsed;
    }

    const formulaFields: Array<'name' | 'spec'> = [];
    if (nameCell.formula) formulaFields.push('name');
    if (specCell.formula) formulaFields.push('spec');
    if (formulaFields.length) {
      warnings.push(
        `第 ${rowNumber} 行的${formulaFields.includes('name') ? '名称' : ''}`
        + `${formulaFields.length === 2 ? '与' : ''}${formulaFields.includes('spec') ? '规格' : ''}来自公式：`
        + '该值不作为核对依据，只能按行号人工确认。',
      );
    }

    rows.push({
      excel_row: rowNumber,
      code,
      name: formulaFields.includes('name') ? '' : name,
      spec: formulaFields.includes('spec') ? '' : spec,
      line_no: lineNo,
      doc_no: docNoCell.text ? normalize(docNoCell.text) : null,
      formula_fields: formulaFields,
    });
  }

  if (!rows.length) {
    throw AppError.badRequest(
      `没有可用的回执行：共 ${ignored.length} 行被跳过。`
      + (ignored.length ? `原因示例：第 ${ignored[0].excel_row} 行 ${ignored[0].reason}` : ''),
    );
  }

  return {
    sheet_name: sheet.name,
    header_row: headerRow,
    rows,
    ignored,
    warnings: [...new Set(warnings)],
    ignored_sheets: blankSheets,
    archive,
  };
}

export type ReceiptMatchKind = 'strong' | 'confirm' | 'ambiguous' | 'conflict' | 'unmatched' | 'duplicate';

/**
 * 批次身份判定：
 * - `matched`：回执的单据号与本单 `req_no` 或导出批次号一致 —— 行号可作强证据；
 * - `absent`：回执没有单据号列/值 —— 行号只作候选，必须人工核对；
 * - `inconsistent`：回执里多行单据号不一致 —— 按无身份处理并警告；
 * - `mismatch`：有单据号但与本单不符 —— 整份文件拒绝。
 */
export type ReceiptIdentity =
  | { kind: 'matched'; value: string; matched_by: 'req_no' | 'batch_no' }
  | { kind: 'absent' }
  | { kind: 'inconsistent'; values: string[] }
  | { kind: 'mismatch'; value: string };

export type ReceiptMatchedRow = {
  excel_row: number;
  code: string;
  name: string;
  spec: string;
  line_no: number | null;
  kind: ReceiptMatchKind;
  /** 建议的明细行（strong/confirm 时给出；歧义时为空） */
  line_id: number | null;
  /** 候选明细（歧义或冲突时列出，供人选择/核对） */
  candidates: Array<{ line_id: number; line_no: number; name: string; spec: string; reason: string }>;
  message: string;
};

export type ReceiptMatchResult = {
  rows: ReceiptMatchedRow[];
  summary: {
    total: number; strong: number; confirm: number; ambiguous: number;
    conflict: number; unmatched: number; duplicate: number;
  };
  identity: ReceiptIdentity;
};

type ReqLineInfo = { id: number; line_no: number; name: string; spec: string };

function lineIndexOf(lines: MaterialReqLine[]): ReqLineInfo[] {
  return lines.map((line) => {
    const payload = JSON.parse(line.payload) as Record<string, unknown>;
    return {
      id: Number(line.id),
      line_no: Number(line.line_no),
      name: normalize(String(payload.mat_name ?? '')),
      spec: normalize(String(payload.mat_spec ?? '')),
    };
  });
}

function resolveIdentity(
  parsed: ParsedReceiptRow[], context: { reqNo: string; batchNo: string | null },
): ReceiptIdentity {
  const values = [...new Set(parsed.map((row) => row.doc_no).filter((value): value is string => Boolean(value)))];
  if (!values.length) return { kind: 'absent' };
  if (values.length > 1) return { kind: 'inconsistent', values };
  const value = values[0];
  const target = normalize(context.reqNo);
  if (target && value.toLowerCase() === target.toLowerCase()) {
    return { kind: 'matched', value, matched_by: 'req_no' };
  }
  if (context.batchNo && value.toLowerCase() === normalize(context.batchNo).toLowerCase()) {
    return { kind: 'matched', value, matched_by: 'batch_no' };
  }
  return { kind: 'mismatch', value };
}

/** 回执行内容与目标明细的核对结论：agree / conflict / unknown */
function compareContent(
  row: ParsedReceiptRow, info: ReqLineInfo,
): 'agree' | 'conflict' | 'unknown' {
  const name = normalize(row.name);
  const spec = normalize(row.spec);
  if (name && info.name && name.toLowerCase() !== info.name.toLowerCase()) return 'conflict';
  if (spec && info.spec && spec.toLowerCase() !== info.spec.toLowerCase()) return 'conflict';
  if (name && info.name) return 'agree';
  if (spec && info.spec) return 'agree';
  return 'unknown';
}

 
export function matchReceiptRows(
  lines: MaterialReqLine[],
  parsed: ParsedReceiptRow[],
  context: { reqNo: string; batchNo: string | null },
): { matched: ReceiptMatchResult; external: Array<{ excel_row: number; reason: string }> } {
  const infos = lineIndexOf(lines);
  const byLineNo = new Map<number, ReqLineInfo[]>();
  const byKey = new Map<string, ReqLineInfo[]>();
  for (const info of infos) {
    const list = byLineNo.get(info.line_no) ?? [];
    list.push(info);
    byLineNo.set(info.line_no, list);
    const key = `${info.name.toLowerCase()}\u0000${info.spec.toLowerCase()}`;
    const bucket = byKey.get(key) ?? [];
    bucket.push(info);
    byKey.set(key, bucket);
  }

  const identity = resolveIdentity(parsed, context);
  const verified = identity.kind === 'matched' ? identity : null;

  const codeCount = new Map<string, number>();
  for (const row of parsed) codeCount.set(row.code, (codeCount.get(row.code) ?? 0) + 1);

  const usedLineIds = new Set<number>();
  const external: Array<{ excel_row: number; reason: string }> = [];
  const rows: ReceiptMatchedRow[] = [];

  const candidatesByContent = (row: ParsedReceiptRow): ReqLineInfo[] => {
    const key = `${normalize(row.name).toLowerCase()}\u0000${normalize(row.spec).toLowerCase()}`;
    if (!normalize(row.name)) return [];
    return byKey.get(key) ?? [];
  };

  for (const row of parsed) {
    const base = {
      excel_row: row.excel_row, code: row.code, name: row.name, spec: row.spec, line_no: row.line_no,
    };
    if ((codeCount.get(row.code) ?? 0) > 1) {
      rows.push({ ...base, kind: 'duplicate', line_id: null, candidates: [], message: `编码 ${row.code} 在回执里出现了多次` });
      continue;
    }

    if (row.line_no !== null) {
      const hits = byLineNo.get(row.line_no) ?? [];
      if (hits.length === 0) {
        external.push({ excel_row: row.excel_row, reason: `原申请行号 ${row.line_no} 不在本单，视为其它批次的行` });
        continue;
      }
      if (hits.length > 1) {
        rows.push({
          ...base, kind: 'ambiguous', line_id: null,
          candidates: hits.map((hit) => ({ line_id: hit.id, line_no: hit.line_no, name: hit.name, spec: hit.spec, reason: '申请行号重复' })),
          message: `原申请行号 ${row.line_no} 在本单不唯一`,
        });
        continue;
      }

      const hit = hits[0];
      // 先比内容：混批里"行号相同但内容不符"要报冲突（比"被占用"更准确），
      // 只有内容对得上、明细又被前面某行占走时才算歧义。
      const content = compareContent(row, hit);
      if (content !== 'conflict' && usedLineIds.has(hit.id)) {
        rows.push({
          ...base, kind: 'ambiguous', line_id: null,
          candidates: [{ line_id: hit.id, line_no: hit.line_no, name: hit.name, spec: hit.spec, reason: '该明细已被回执里另一行占用' }],
          message: '同一明细被回执多行指向，请核对',
        });
        continue;
      }

      if (content === 'conflict') {
        const others = candidatesByContent(row).filter((item) => item.id !== hit.id);
        rows.push({
          ...base, kind: 'conflict', line_id: null,
          candidates: others.map((item) => ({
            line_id: item.id, line_no: item.line_no, name: item.name, spec: item.spec,
            reason: '名称/规格与本行一致，但与回执写的申请行号不是同一行',
          })),
          message: `回执写的原申请行号是 ${row.line_no}，但名称/规格与该行（${hit.name} / ${hit.spec || '（无规格）'}）不符：`
            + '可能选错了申请单或混入了其它批次，本行不能入账。',
        });
        continue;
      }

      usedLineIds.add(hit.id);
      if (verified) {
        rows.push({
          ...base, kind: 'strong', line_id: hit.id, candidates: [],
          message: `批次身份已核验（${verified.matched_by === 'req_no' ? '申请单号' : '导出批次'} ${verified.value}）+ 原申请行号 ${row.line_no}`
            + (content === 'agree' ? '，名称/规格一致' : ''),
        });
      } else {
        rows.push({
          ...base, kind: 'confirm', line_id: hit.id,
          candidates: [{ line_id: hit.id, line_no: hit.line_no, name: hit.name, spec: hit.spec, reason: '按原申请行号命中' }],
          message: content === 'agree'
            ? `原申请行号 ${row.line_no} 与名称/规格都一致，但回执没有可核验的申请单号/批次号：请人工核对后确认`
            : `只有原申请行号 ${row.line_no} 可对上，缺少名称/规格核对依据：请人工核对后确认`,
        });
      }
      continue;
    }

    const hits = candidatesByContent(row);
    if (hits.length === 1) {
      const hit = hits[0];
      if (usedLineIds.has(hit.id)) {
        rows.push({
          ...base, kind: 'ambiguous', line_id: null,
          candidates: [{ line_id: hit.id, line_no: hit.line_no, name: hit.name, spec: hit.spec, reason: '该明细已被回执里另一行占用' }],
          message: '同一明细被回执多行指向，请核对',
        });
        continue;
      }
      usedLineIds.add(hit.id);
      rows.push({
        ...base, kind: 'confirm', line_id: hit.id,
        candidates: [{ line_id: hit.id, line_no: hit.line_no, name: hit.name, spec: hit.spec, reason: '名称+规格精确一致' }],
        message: `名称+规格与第 ${hit.line_no} 行一致；这只是候选，请确认`,
      });
    } else if (hits.length > 1) {
      rows.push({
        ...base, kind: 'ambiguous', line_id: null,
        candidates: hits.map((hit) => ({ line_id: hit.id, line_no: hit.line_no, name: hit.name, spec: hit.spec, reason: '名称+规格一致' })),
        message: '名称+规格命中多行，不能自动确定',
      });
    } else {
      rows.push({ ...base, kind: 'unmatched', line_id: null, candidates: [], message: '名称+规格在本单找不到对应行' });
    }
  }

  const summary = {
    total: rows.length, strong: 0, confirm: 0, ambiguous: 0, conflict: 0, unmatched: 0, duplicate: 0,
  };
  for (const row of rows) summary[row.kind] += 1;
  return { matched: { rows, summary, identity }, external };
}
