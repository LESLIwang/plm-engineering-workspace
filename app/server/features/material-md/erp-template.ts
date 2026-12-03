import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

 

// 项目是 ESM（package.json type=module）：没有 __dirname，只能从 import.meta.url 推
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSET_DIR = path.resolve(HERE, '..', '..', 'assets', 'erp');

export const ERP_TEMPLATES = {
  /** 基础物料表：50 列，数据自第 5 行 */
  base: path.join(ASSET_DIR, 'bd_material_template.xlsx'),
  /** 物料组织公共信息表：23 列，数据自第 5 行 */
  org: path.join(ASSET_DIR, 'bd_materialcommon_template.xlsx'),
   
  bom: path.join(ASSET_DIR, 'pdm_mftbom_236_template.xlsx'),
} as const;

 
export const TEMPLATE_HEADER_ROWS = 4;
export const TEMPLATE_FIRST_DATA_ROW = TEMPLATE_HEADER_ROWS + 1;

const SHEET1 = 'xl/worksheets/sheet1.xml';

function escapeXml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function colLetter(index: number): string {
  let value = index;
  let out = '';
  while (value > 0) {
    const rem = (value - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    value = Math.floor((value - 1) / 26);
  }
  return out;
}

type RowXml = { rowNo: number; xml: string; attrs: string; body: string };

function splitRows(sheetXml: string): RowXml[] {
  const out: RowXml[] = [];
  const re = /<row\b([^>]*)>([\s\S]*?)<\/row>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(sheetXml)) !== null) {
    const rowNo = Number((/r="(\d+)"/.exec(match[1]) ?? [])[1] ?? 0);
    out.push({ rowNo, xml: match[0], attrs: match[1], body: match[2] });
  }
  return out;
}

 
function sampleStyles(rows: RowXml[]): Map<number, string> {
  const styles = new Map<number, string>();
  const sample = rows.find((row) => row.rowNo === TEMPLATE_FIRST_DATA_ROW);
  if (!sample) return styles;
  const cellRe = /<c\b([^>]*?)(?:\/>|>[\s\S]*?<\/c>)/g;
  let cell: RegExpExecArray | null;
  while ((cell = cellRe.exec(sample.body)) !== null) {
    const attrs = cell[1];
    const ref = (/r="([A-Z]+)\d+"/.exec(attrs) ?? [])[1];
    const style = (/s="(\d+)"/.exec(attrs) ?? [])[1];
    if (!ref || !style) continue;
    let index = 0;
    for (const char of ref) index = index * 26 + (char.charCodeAt(0) - 64);
    styles.set(index, style);
  }
  return styles;
}

function renderRow(
  rowNo: number,
  cells: Record<number, string>,
  styles: Map<number, string>,
  columnCount: number,
  numericColumns?: Set<number>,
): string {
  const parts: string[] = [];
  for (let column = 1; column <= columnCount; column += 1) {
    const value = cells[column];
    if (value === undefined || value === null || value === '') continue;
    const style = styles.get(column);
    const styleAttr = style ? ` s="${style}"` : '';
     
    if (numericColumns?.has(column) && Number.isFinite(Number(value))) {
      parts.push(`<c r="${colLetter(column)}${rowNo}"${styleAttr} t="n"><v>${Number(value)}</v></c>`);
      continue;
    }
    parts.push(
      `<c r="${colLetter(column)}${rowNo}"${styleAttr} t="inlineStr"><is><t xml:space="preserve">`
      + `${escapeXml(String(value))}</t></is></c>`,
    );
  }
  return `<row r="${rowNo}">${parts.join('')}</row>`;
}

 
export async function renderErpTemplate(
  template: string,
  rows: Array<Record<number, string>>,
  columnCount: number,
  options?: { numericColumns?: Set<number> },
): Promise<{ buffer: Buffer; headerRows: number; dataRows: number; lastRow: number }> {
  if (!fs.existsSync(template)) {
    throw new Error('此安装未配置经授权的 ERP 导入模板。可先导出层级 Excel 或运行 npm run example:export 获取通用交接样表。');
  }
  const zip = await JSZip.loadAsync(fs.readFileSync(template));
  const sheetFile = zip.file(SHEET1);
  if (!sheetFile) throw new Error(`模板结构异常：缺 ${SHEET1}`);
  const sheetXml = await sheetFile.async('string');

  const allRows = splitRows(sheetXml);
  const header = allRows.filter((row) => row.rowNo <= TEMPLATE_HEADER_ROWS);
  if (header.length !== TEMPLATE_HEADER_ROWS) {
    throw new Error(`原厂模板表头应为 ${TEMPLATE_HEADER_ROWS} 行，实际 ${header.length} 行`);
  }
  const styles = sampleStyles(allRows);

  for (const row of rows) {
    const overflow = Object.keys(row).map(Number).filter((column) => column > columnCount);
    if (overflow.length) {
      throw new Error(`数据列号 ${overflow.join('、')} 超出模板的 ${columnCount} 列`);
    }
  }

  const dataXml = rows
    .map((cells, index) => renderRow(
      TEMPLATE_FIRST_DATA_ROW + index, cells, styles, columnCount, options?.numericColumns,
    ))
    .join('');
  const lastRow = Math.max(TEMPLATE_HEADER_ROWS, TEMPLATE_FIRST_DATA_ROW + rows.length - 1);

  // 只替换 sheetData 内部：表头 4 行原样拼回，**样例数据（第 5 行起）全部丢弃**
  const sheetDataRe = /(<sheetData[^>]*>)([\s\S]*?)(<\/sheetData>)/;
  if (!sheetDataRe.test(sheetXml)) throw new Error('模板结构异常：找不到 sheetData');
  let nextXml = sheetXml.replace(sheetDataRe, (_all, open: string, _body: string, close: string) =>
    `${open}${header.map((row) => row.xml).join('')}${dataXml}${close}`);
  nextXml = nextXml.replace(
    /<dimension ref="[^"]*"\s*\/>/,
    `<dimension ref="A1:${colLetter(columnCount)}${lastRow}"/>`,
  );

  zip.file(SHEET1, nextXml);
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return { buffer, headerRows: TEMPLATE_HEADER_ROWS, dataRows: rows.length, lastRow };
}

/** 只读表头：给测试与运维核对"第 3 行机器名 / 第 4 行带星号列名"用 */
export function readTemplateHeader(template: string): Promise<{ machine: string[]; labels: string[]; columns: number }> {
  return (async () => {
    const zip = await JSZip.loadAsync(fs.readFileSync(template));
    const sheetXml = await (zip.file(SHEET1) as JSZip.JSZipObject).async('string');
    const sharedFile = zip.file('xl/sharedStrings.xml');
    const shared: string[] = [];
    if (sharedFile) {
      const sst = await sharedFile.async('string');
      for (const match of sst.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
        shared.push(match[1].replace(/<[^>]+>/g, ''));
      }
    }
    const rows = splitRows(sheetXml);
    const readRow = (rowNo: number): string[] => {
      const row = rows.find((item) => item.rowNo === rowNo);
      if (!row) return [];
      const values: string[] = [];
      for (const cell of row.body.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cell[1];
        const body = cell[2] ?? '';
        const ref = (/r="([A-Z]+)\d+"/.exec(attrs) ?? [])[1] ?? '';
        let index = 0;
        for (const char of ref) index = index * 26 + (char.charCodeAt(0) - 64);
        let text = '';
        if (/t="s"/.test(attrs)) {
          const pos = Number((/<v>(\d+)<\/v>/.exec(body) ?? [])[1] ?? -1);
          text = pos >= 0 ? (shared[pos] ?? '') : '';
        } else if (/t="inlineStr"/.test(attrs)) {
          text = [...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join('');
        } else {
          text = (/<v>([\s\S]*?)<\/v>/.exec(body) ?? [])[1] ?? '';
        }
        values[index - 1] = text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      }
      return values;
    };
    const machine = readRow(3);
    const labels = readRow(4);
    return { machine, labels, columns: Math.max(machine.length, labels.length) };
  })();
}
