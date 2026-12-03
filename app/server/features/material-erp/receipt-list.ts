import ExcelJS from 'exceljs';
import { AppError } from '../../core/errors';
import { assertSafeXlsx } from '../material-md/xlsx-guard';
import { MAX_RECEIPT_BYTES } from './receipt';

/**
 * 「发号结果清单」解析（与"原表回填"并行的第二种入口）。
 *
 * 适用：ERP 只给一份编码清单（编码/名称/规格，可能带旧编码），不保证行序、
 * 也不对应批次行号。匹配规则按绿色工具的口径：
 * - **编码本身不可核对**（ERP 新发的号 PLM 没见过）；
 * - 能核对的只有 **旧编码**（`md_material`/快照里的旧编码）与 **名称+规格**；
 * - 名称只是人工核对字段，不单独作为匹配依据；同名异规格必须靠规格区分，否则拒绝。
 *
 * 因此本入口不按行号，只按内容匹配；匹配不上或匹配到多行一律拒绝，不猜。
 */

const cellText = (cell: ExcelJS.Cell): string => {
  const value = cell.value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' && 'text' in (value as object)) return String((value as { text: unknown }).text ?? '').trim();
  if (typeof value === 'object' && 'result' in (value as object)) return String((value as { result: unknown }).result ?? '').trim();
  return String(value).replace(/\u00a0/g, ' ').trim();
};

const CODE = ['编码', '物料编码', 'erp编码', '料号', '物料号', 'number'];
const NAME = ['名称', '物料名称', 'name', '名称.简体中文'];
const SPEC = ['规格', '规格型号', 'spec', 'modelnum', '规格型号.简体中文'];
const OLD = ['旧编码', '旧物料编码', 'old_code', 'oldnumber'];

export type ParsedListRow = {
  sourceRow: number;
  code: string;
  name: string;
  spec: string;
  oldCode: string;
};

function findColumn(cells: string[], aliases: string[]): number | null {
  for (let index = 0; index < cells.length; index += 1) {
    const text = cells[index].toLowerCase();
    if (text && aliases.some((alias) => text === alias)) return index;
  }
  return null;
}

export async function parseCodeList(buffer: Buffer): Promise<ParsedListRow[]> {
  if (!buffer.length) throw AppError.badRequest('上传的文件是空的');
  if (buffer.length > MAX_RECEIPT_BYTES) throw AppError.badRequest('文件超过 10 MB 上限');
  assertSafeXlsx(buffer);
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch {
    throw AppError.badRequest('无法读取这个 Excel：可能已损坏或被加密；请另存为 .xlsx 后重试');
  }
  const sheet = workbook.worksheets.find((item) => item.rowCount > 0);
  if (!sheet) throw AppError.badRequest('工作簿里没有可读的工作表');

  let headerRow = 0;
  let cols: { code: number; name: number; spec: number | null; old: number | null } | null = null;
  for (let rowNumber = 1; rowNumber <= Math.min(10, sheet.rowCount); rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const cells: string[] = [];
    for (let col = 1; col <= Math.min(row.cellCount, 60); col += 1) cells.push(cellText(row.getCell(col)));
    const code = findColumn(cells, CODE);
    const name = findColumn(cells, NAME);
    if (code !== null && name !== null) {
      headerRow = rowNumber;
      cols = { code, name, spec: findColumn(cells, SPEC), old: findColumn(cells, OLD) };
      break;
    }
  }
  if (!headerRow || !cols) {
    throw AppError.badRequest('清单缺少「编码」和「名称」两列：请提供 编码/名称/规格（可选 旧编码）');
  }

  const rows: ParsedListRow[] = [];
  for (let rowNumber = headerRow + 1; rowNumber <= sheet.rowCount; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const code = cellText(row.getCell(cols.code + 1));
    const name = cellText(row.getCell(cols.name + 1));
    const spec = cols.spec === null ? '' : cellText(row.getCell(cols.spec + 1));
    const oldCode = cols.old === null ? '' : cellText(row.getCell(cols.old + 1));
    if (!code && !name && !spec) continue;
    if (code && !/^\d{5,20}$/.test(code)) {
      throw AppError.badRequest(`第 ${rowNumber} 行的编码「${code}」不是 5–20 位数字；请不要用科学计数法`);
    }
    rows.push({ sourceRow: rowNumber, code, name, spec, oldCode });
  }
  if (!rows.length) throw AppError.badRequest('清单里没有数据行');
  return rows;
}
