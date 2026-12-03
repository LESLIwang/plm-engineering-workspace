/**
 * 读取 .xlsx 的第一个工作表（浏览器端，无第三方依赖）。
 *
 * 为什么自己解 ZIP：项目没有浏览器端 Excel 库；服务端 exceljs 不适合打进前端包。
 * 只做“把单元格读成字符串”，不做公式、样式、日期推断——模板里的字段都是文本。
 *
 * 支持：ZIP（stored / deflate）、sharedStrings、inlineStr、普通字符串/数字单元格。
 * 不支持：加密工作簿、旧 .xls、宏；遇到会给出明确错误。
 */
export type SheetTable = { rows: string[][] };

/**
 * 结构损坏（不是行数超限、也不是格式不支持）。
 * 现场样本：`用户原模板-v1.3-原件.xlsx` 的 `xl/worksheets/sheet1.xml` 里
 * `<row r="2"<c r="A2" s="2"/>` —— 开标签少了 `>`，之后的 799 个 `<row ...>` 全被当成属性文本。
 * 旧实现用正则直接抓 `<row …>`，会把这段垃圾解析成一堆"行"，于是报成"799 行超限"。
 */
export class XlsxStructureError extends Error {
  readonly detail: {
    sheetPath: string;
    rowOpenTags: number;
    rowCloseTags: number;
    malformedRows: number;
    firstMalformed: string | null;
  };

  constructor(message: string, detail: XlsxStructureError['detail']) {
    super(message);
    this.name = 'XlsxStructureError';
    this.detail = detail;
  }
}

const decodeXml = (text: string): string => text
  .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&amp;/g, '&');

const u16 = (v: DataView, o: number) => v.getUint16(o, true);
const u32 = (v: DataView, o: number) => v.getUint32(o, true);

type ZipEntry = { method: number; compSize: number; localOff: number };

function zipEntries(buffer: ArrayBuffer): { buffer: ArrayBuffer; view: DataView; entries: Map<string, ZipEntry> } {
  const view = new DataView(buffer);
  const len = view.byteLength;
  let eocd = -1;
  for (let i = len - 22; i >= Math.max(0, len - 65557); i -= 1) {
    if (u32(view, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 .xlsx（找不到 ZIP 目录）');
  const count = u16(view, eocd + 10);
  let ptr = u32(view, eocd + 16);
  const entries = new Map<string, ZipEntry>();
  const dec = new TextDecoder('utf-8');
  for (let i = 0; i < count; i += 1) {
    if (u32(view, ptr) !== 0x02014b50) throw new Error('ZIP 目录损坏，无法读取');
    const method = u16(view, ptr + 10);
    const compSize = u32(view, ptr + 20);
    const nameLen = u16(view, ptr + 28);
    const extraLen = u16(view, ptr + 30);
    const commentLen = u16(view, ptr + 32);
    const localOff = u32(view, ptr + 42);
    const name = dec.decode(new Uint8Array(buffer, ptr + 46, nameLen));
    entries.set(name, { method, compSize, localOff });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return { buffer, view, entries };
}

async function readEntry(zip: ReturnType<typeof zipEntries>, name: string): Promise<string | null> {
  const e = zip.entries.get(name);
  if (!e) return null;
  const { buffer, view } = zip;
  if (u32(view, e.localOff) !== 0x04034b50) throw new Error('ZIP 本地头损坏');
  const nameLen = u16(view, e.localOff + 26);
  const extraLen = u16(view, e.localOff + 28);
  const start = e.localOff + 30 + nameLen + extraLen;
  const compressed = buffer.slice(start, start + e.compSize);
  if (e.method === 0) return new TextDecoder('utf-8').decode(compressed);
  if (e.method !== 8) throw new Error(`不支持的 ZIP 压缩方式（${e.method}）`);
  if (typeof DecompressionStream === 'undefined') throw new Error('当前浏览器不支持解压 .xlsx，请升级浏览器');
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new TextDecoder('utf-8').decode(await new Response(stream).arrayBuffer());
}

function parseSharedStrings(xml: string | null): string[] {
  if (!xml) return [];
  const out: string[] = [];
  for (const si of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    let text = '';
    for (const t of si[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) text += decodeXml(t[1]);
    out.push(text);
  }
  return out;
}

function colIndex(ref: string): number {
  const letters = (ref.match(/^[A-Z]+/) ?? [''])[0];
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/**
 * 先验结构再解析：`<row …>` 开标签在第一个 `>` 之前又出现 `<`，说明标签未闭合。
 * 这类文件交给正则只会产出一堆假行，必须先拦住并给出"文件损坏"的结论。
 */
function assertSheetStructure(xml: string, sheetPath: string): void {
  const opens = Array.from(xml.matchAll(/<row\b[^>]*>/g), (m) => m[0]);
  const malformed = opens.filter((tag) => tag.indexOf('<', 1) >= 0);
  const closes = (xml.match(/<\/row>/g) ?? []).length;
  const firstMalformed = malformed[0] ? malformed[0].slice(0, 80) : null;
  if (malformed.length > 0 || opens.length !== closes || !/<sheetData\b/.test(xml)) {
    throw new XlsxStructureError(
      `文件结构损坏，无法解析：工作表里有 ${malformed.length || Math.abs(opens.length - closes)} 处标签没有闭合`
      + `（首个：${firstMalformed ?? '行标签数量不匹配'}）。这不是行数超限，也不是列名不支持——`
      + '通常是从未保存完的、或被非 Excel 工具写坏的文件。请用 Excel 打开后「另存为 .xlsx」，'
      + '或下载本库空白模板按当前口径重填。',
      {
        sheetPath,
        rowOpenTags: opens.length,
        rowCloseTags: closes,
        malformedRows: malformed.length,
        firstMalformed,
      },
    );
  }
}

function parseSheet(xml: string, shared: string[]): string[][] {
  const rows: string[][] = [];  for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = [];
    for (const c of rowMatch[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1];
      const body = c[2] ?? '';
      const ref = (attrs.match(/\br="([^"]+)"/) ?? [])[1];
      if (!ref) continue;
      const type = (attrs.match(/\bt="([^"]+)"/) ?? [])[1] ?? '';
      let value = '';
      if (type === 'inlineStr') {
        value = Array.from(body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)).map((m) => decodeXml(m[1])).join('');
      } else {
        const v = (body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/) ?? [])[1];
        if (v !== undefined) value = type === 's' ? (shared[Number(v)] ?? '') : decodeXml(v);
      }
      cells[colIndex(ref)] = value.trim();
    }
    const width = cells.length;
    rows.push(Array.from({ length: width }, (_, i) => cells[i] ?? ''));
  }
  return rows;
}

/** 读第一个工作表；返回全部行（含空行），单元格已 trim。 */
export async function readFirstSheet(buffer: ArrayBuffer): Promise<SheetTable> {
  const zip = zipEntries(buffer);
  const workbook = await readEntry(zip, 'xl/workbook.xml');
  const rels = await readEntry(zip, 'xl/_rels/workbook.xml.rels');
  let sheetPath = 'xl/worksheets/sheet1.xml';
  if (workbook && rels) {
    const sheetTag = (workbook.match(/<sheet\b[^>]*>/) ?? [])[0] ?? '';
    const rid = (sheetTag.match(/\br:id="([^"]+)"/) ?? [])[1];
    if (rid) {
      for (const rel of rels.matchAll(/<Relationship\b[^>]*\/>/g)) {
        const a = rel[0];
        if ((a.match(/\bId="([^"]+)"/) ?? [])[1] === rid) {
          const target = (a.match(/\bTarget="([^"]+)"/) ?? [])[1] ?? '';
          sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
        }
      }
    }
  }
  const sheetXml = await readEntry(zip, sheetPath);
  if (!sheetXml) throw new Error('找不到工作表（仅支持 .xlsx，不支持 .xls）');
  assertSheetStructure(sheetXml, sheetPath);
  return { rows: parseSheet(sheetXml, parseSharedStrings(await readEntry(zip, 'xl/sharedStrings.xml'))) };
}

/** 单元格转 TSV：Tab/换行替换为空格，避免破坏粘贴解析。 */
export function tableToTsv(rows: string[][]): string {
  return rows.map((row) => row.map((cell) => String(cell ?? '').replace(/[\t\r\n]+/g, ' ').trim()).join('\t')).join('\n');
}
