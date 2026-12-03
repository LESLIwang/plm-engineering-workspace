 
export type BomBatchRow = { line: number; code: string; qty: string; position: string };
export type BomBatchError = { line: number; columnCount: number; raw: string; message: string };
export type BomBatchParse = { rows: BomBatchRow[]; errors: BomBatchError[] };

export const BOM_BATCH_FORMAT =
  '支持格式：每行 料号[,数量[,位号]]；分隔符可用逗号、中文逗号、分号、制表符、空格；位号含空格/逗号时用双引号包起来';

const QTY = /^\d+(\.\d+)?$/;

/** 按逗号/中文逗号/分号/制表符/空格切字段；引号内的分隔符保留。 */
function splitFields(line: string): { fields: string[]; error?: string } {
  const fields: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (const char of line) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ',' || char === '，' || char === ';' || char === '；' || char === '\t' || /\s/.test(char)) {
      if (current.trim()) {
        fields.push(current.trim());
        current = '';
      }
      continue;
    }
    current += char;
  }
  if (quote) return { fields, error: '引号没有闭合' };
  if (current.trim()) fields.push(current.trim());
  return { fields };
}

export function parseBomBatchText(text: string): BomBatchParse {
  const rows: BomBatchRow[] = [];
  const errors: BomBatchError[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index].trim();
    if (!raw) continue;
    const line = index + 1;
    const split = splitFields(raw);
    if (split.error) {
      errors.push({ line, columnCount: split.fields.length, raw, message: `${split.error}；${BOM_BATCH_FORMAT}` });
      continue;
    }
    const fields = split.fields;
    if (fields.length === 0) continue;
    if (fields.length > 3) {
      errors.push({
        line,
        columnCount: fields.length,
        raw,
        message: `这一行有 ${fields.length} 列，超出支持格式；${BOM_BATCH_FORMAT}`,
      });
      continue;
    }
    const code = fields[0];
    if (fields.length === 1) {
      rows.push({ line, code, qty: '1', position: '' });
      continue;
    }
    const second = fields[1];
    if (fields.length === 2) {
      if (QTY.test(second)) rows.push({ line, code, qty: second, position: '' });
      else rows.push({ line, code, qty: '1', position: second });
      continue;
    }
    if (!QTY.test(second)) {
      errors.push({
        line,
        columnCount: 3,
        raw,
        message: `第 2 列应是数量（数字），实际是「${second}」；${BOM_BATCH_FORMAT}`,
      });
      continue;
    }
    rows.push({ line, code, qty: second, position: fields[2] });
  }
  return { rows, errors };
}
