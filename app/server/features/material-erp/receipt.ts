import ExcelJS from 'exceljs';
import { AppError } from '../../core/errors';
import { assertSafeXlsx } from '../material-md/xlsx-guard';

 

export const MAX_RECEIPT_BYTES = 10 * 1024 * 1024;

export type ParsedBatchRow = {
  /** Excel 物理行号（= 批次行号，数据自第 5 行） */
  excelRow: number;
  code: string;
  name: string;
  spec: string;
};

const cellText = (cell: ExcelJS.Cell): string => {
  const value = cell.value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' && 'text' in (value as object)) return String((value as { text: unknown }).text ?? '').trim();
  if (typeof value === 'object' && 'result' in (value as object)) return String((value as { result: unknown }).result ?? '').trim();
  return String(value).replace(/\u00a0/g, ' ').trim();
};

export async function parseBatchReceipt(buffer: Buffer): Promise<ParsedBatchRow[]> {
  if (!buffer.length) throw AppError.badRequest('上传的文件是空的');
  if (buffer.length > MAX_RECEIPT_BYTES) {
    throw AppError.badRequest(`文件超过 ${Math.round(MAX_RECEIPT_BYTES / 1024 / 1024)} MB 上限`);
  }
  assertSafeXlsx(buffer);
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch {
    throw AppError.badRequest('无法读取这个 Excel：可能已损坏或被加密；请用 Excel/WPS 另存为 .xlsx 后重试');
  }
  const sheet = workbook.worksheets.find((item) => item.rowCount > 0);
  if (!sheet) throw AppError.badRequest('工作簿里没有可读的工作表');

  // 表头：模板第 3 行是机器名（createorg.number / number / name / modelnum）
  let headerRow = 0;
  const columns = new Map<string, number>();
  for (let rowNumber = 1; rowNumber <= Math.min(6, sheet.rowCount); rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const found = new Map<string, number>();
    for (let col = 1; col <= Math.min(row.cellCount, 60); col += 1) {
      const text = cellText(row.getCell(col)).toLowerCase();
      if (text) found.set(text, col);
    }
    if (found.has('createorg.number') && found.has('number')) {
      headerRow = rowNumber;
      columns.set('code', found.get('number')!);
       
      const nameCol = found.get('name.zh_cn') ?? found.get('name');
      const specCol = found.get('modelnum.zh_cn') ?? found.get('modelnum') ?? found.get('modelnum.zh');
      if (nameCol) columns.set('name', nameCol);
      if (specCol) columns.set('spec', specCol);
      break;
    }
  }
  if (!headerRow || !columns.has('code')) {
    throw AppError.badRequest(
      '这不是导出的基础信息表：没找到模板第 3 行的机器名（createorg.number / number）。'
      + '请直接用本批导出的文件，在「编码」列填上 ERP 发号后原样上传。',
    );
  }

  const rows: ParsedBatchRow[] = [];
  for (let rowNumber = headerRow + 2; rowNumber <= sheet.rowCount; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const code = cellText(row.getCell(columns.get('code')!));
    const name = columns.has('name') ? cellText(row.getCell(columns.get('name')!)) : '';
    const spec = columns.has('spec') ? cellText(row.getCell(columns.get('spec')!)) : '';
    if (!code && !name && !spec) continue;
    if (code && !/^\d{5,20}$/.test(code)) {
      throw AppError.badRequest(
        `第 ${rowNumber} 行的编码「${code}」不是 5–20 位数字。`
        + '请不要用科学计数法、不要带空格或前后缀；编码以文本形式填写。',
      );
    }
    rows.push({ excelRow: rowNumber, code, name, spec });
  }
  if (!rows.length) throw AppError.badRequest('这张表里没有数据行（应从第 5 行开始）');
  return rows;
}
