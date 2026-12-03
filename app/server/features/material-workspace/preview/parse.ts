/**
 * Office / PDF 的实际解析，**只在预览子进程内运行**。
 *
 * 这里不碰数据库、不碰权限、不写文件；输入是 Buffer，输出是纯 JSON。
 * 所有循环都有上限：压缩包条目与字节在 `guardZip` 里先挡，页面/幻灯片/表格/文字/图片再各自限量；
 * 触到内容类上限时截断并写进 `truncation`，触到体量类上限时抛 `PreviewProblem('limit')`。
 */
import JSZip from 'jszip';
import { IMAGE_EXT, extOf } from './formats';
import {
  invalidProblem,
  type PreviewAccess, type PreviewBlock, type PreviewLimits, type PreviewManifest, type PreviewSource,
} from './types';
import { guardZip } from './zip-guard';

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function dataUrl(buffer: Buffer, mime: string): string {
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

/** PDF 页数粗估：不解析交叉引用流，只数页对象；拿不到就给 null，由浏览器分页 */
export function roughPdfPageCount(buffer: Buffer): number | null {
  const text = buffer.toString('latin1');
  const matches = text.match(/\/Type\s*\/Page[^s]/g);
  const count = matches ? matches.length : 0;
  return count > 0 ? count : null;
}

/**
 * DOCX：段落文字 + 表格按行 + 内嵌图片；分页按字符数估算（明确不是 Word 版式还原）。
 */
export async function docxManifest(
  buffer: Buffer, source: PreviewSource, limits: PreviewLimits, access: PreviewAccess,
): Promise<PreviewManifest> {
  guardZip(buffer, limits);
  const zip = await JSZip.loadAsync(buffer);
  const documentXml = await zip.file('word/document.xml')?.async('string');
  if (!documentXml) throw invalidProblem('这个 .docx 里没有正文（word/document.xml），可能不是 Word 文档');

  const truncation: string[] = [];
  const body = documentXml.slice(documentXml.indexOf('<w:body') >= 0 ? documentXml.indexOf('<w:body') : 0);

  /**
   * 表格先单独读：Word 把每个单元格包在 `<w:p>` 里，按段落读会变成"一格一行"。
   * 这里把每张表折成「单元格 | 单元格」的行，再放回段落流里读，工程文档的验收表才看得懂。
   */
  const tableLines: string[][] = [];
  const bodyWithTables = body.replace(/<w:tbl>[\s\S]*?<\/w:tbl>/g, (block) => {
    const lines: string[] = [];
    for (const row of block.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)) {
      const cells = Array.from(row[0].matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)).map((cell) => Array.from(
        cell[0].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g),
      ).map((m) => decodeXmlEntities(m[1]).trim()).join(''));
      if (cells.some((text) => text !== '')) lines.push(cells.join(' | '));
    }
    tableLines.push(lines);
    return `<w:p><w:t>@@TABLE${tableLines.length - 1}@@</w:t></w:p>`;
  });

  const paragraphs: Array<{ text: string; heading: boolean }> = [];
  const paragraphChunks = bodyWithTables.split(/<\/w:p>/);
  for (const chunk of paragraphChunks) {
    if (!chunk.includes('<w:p')) continue;
    const texts = Array.from(chunk.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)).map((m) => decodeXmlEntities(m[1]));
    const text = texts.join('').replace(/\u0000/g, '');
    const heading = /<w:pStyle\s+w:val="(?:Heading|标题)[^"]*"/.test(chunk);
    const tableMark = /^@@TABLE(\d+)@@$/.exec(text.trim());
    if (tableMark) {
      for (const line of tableLines[Number(tableMark[1])] ?? []) paragraphs.push({ text: line, heading: false });
      continue;
    }
    paragraphs.push({ text, heading });
    if (paragraphs.length > limits.maxDocxParagraphs) break;
  }
  if (paragraphs.length > limits.maxDocxParagraphs) {
    paragraphs.length = limits.maxDocxParagraphs;
    truncation.push(`段落超过 ${limits.maxDocxParagraphs} 段，只显示前 ${limits.maxDocxParagraphs} 段`);
  }

  const imageEntries = Object.keys(zip.files)
    .filter((name) => name.startsWith('word/media/') && IMAGE_EXT[extOf(name)] !== undefined)
    .sort();
  const images: string[] = [];
  let imageBudget = limits.maxImageBytes;
  for (const name of imageEntries) {
    if (images.length >= limits.maxImages || imageBudget <= 0) break;
    const data = await zip.files[name].async('nodebuffer');
    if (data.length > imageBudget) continue;
    imageBudget -= data.length;
    images.push(dataUrl(data, IMAGE_EXT[extOf(name)]));
  }
  if (imageEntries.length > images.length) {
    truncation.push(`配图 ${imageEntries.length} 张，本页只带出 ${images.length} 张（上限 ${limits.maxImages} 张 / ${Math.round(limits.maxImageBytes / 1024 / 1024)} MB）`);
  }

  const pages: PreviewBlock[][] = [];
  let current: PreviewBlock[] = [];
  let chars = 0;
  let textChars = 0;
  let textStopped = false;
  const pageChars = 1100;
  const flush = () => { if (current.length > 0) { pages.push(current); current = []; chars = 0; } };
  for (const paragraph of paragraphs) {
    if (textChars + paragraph.text.length > limits.maxTextChars) { textStopped = true; break; }
    textChars += paragraph.text.length;
    if (paragraph.text.trim() === '') {
      if (current.length > 0) current.push({ type: 'p', text: '' });
      continue;
    }
    if (chars + paragraph.text.length > pageChars && current.length > 0) flush();
    current.push({ type: 'p', text: paragraph.text, ...(paragraph.heading ? { heading: true } : {}) });
    chars += paragraph.text.length;
  }
  flush();
  if (textStopped) truncation.push(`正文超过 ${limits.maxTextChars} 字，只显示前面的内容`);
  // 图片位置：文档流里没有版式信息，统一附在正文之后，每页最多两张
  for (const src of images) {
    const last = pages[pages.length - 1];
    const lastImages = last ? last.filter((block) => block.type === 'img').length : 0;
    if (!last || lastImages >= 2) pages.push([{ type: 'img', src, alt: source.name }]);
    else last.push({ type: 'img', src, alt: source.name });
  }
  if (pages.length > limits.maxDocxPages) {
    pages.length = limits.maxDocxPages;
    truncation.push(`估算页数超过 ${limits.maxDocxPages} 页，只显示前 ${limits.maxDocxPages} 页`);
  }
  if (pages.length === 0) pages.push([{ type: 'p', text: '（文档没有可读的正文）' }]);

  return {
    kind: 'docx', source, access, pages, pageCount: pages.length, imageCount: images.length, truncation,
    note: '按段落估分页，不是 Word 版式还原；表格按行合并，图片附在正文之后。',
  };
}

/** PPTX：逐张读正文与图片（图片按幻灯片关系文件取） */
export async function pptxManifest(
  buffer: Buffer, source: PreviewSource, limits: PreviewLimits, access: PreviewAccess,
): Promise<PreviewManifest> {
  guardZip(buffer, limits);
  const zip = await JSZip.loadAsync(buffer);
  const slideNames = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.match(/slide(\d+)\.xml/)?.[1] ?? 0) - Number(b.match(/slide(\d+)\.xml/)?.[1] ?? 0));
  if (slideNames.length === 0) throw invalidProblem('这个 .pptx 里没有幻灯片（ppt/slides），可能不是 PowerPoint 文档');

  const truncation: string[] = [];
  if (slideNames.length > limits.maxPptxSlides) {
    truncation.push(`幻灯片共 ${slideNames.length} 张，只显示前 ${limits.maxPptxSlides} 张`);
    slideNames.length = limits.maxPptxSlides;
  }

  let imageBudget = limits.maxImageBytes;
  let imageCount = 0;
  let textChars = 0;
  const slides: Array<{ index: number; title: string | null; lines: string[]; images: string[] }> = [];
  for (const [offset, name] of slideNames.entries()) {
    const xml = await zip.file(name)?.async('string') ?? '';
    const lines = Array.from(xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g))
      .map((m) => decodeXmlEntities(m[1]).trim())
      .filter(Boolean);
    const clipped: string[] = [];
    for (const line of lines) {
      if (textChars + line.length > limits.maxTextChars) break;
      textChars += line.length;
      clipped.push(line);
    }
    if (clipped.length < lines.length) truncation.push('文字总量超过上限，后面的行未展开');

    const relName = name.replace('ppt/slides/', 'ppt/slides/_rels/') + '.rels';
    const rels = await zip.file(relName)?.async('string') ?? '';
    const targets = Array.from(rels.matchAll(/Target="([^"]*media\/[^"]+)"/g)).map((m) => m[1]);
    const images: string[] = [];
    for (const target of targets) {
      if (imageCount >= limits.maxImages || imageBudget <= 0) break;
      const resolved = target.startsWith('../') ? `ppt/${target.slice(3)}` : `ppt/slides/${target}`;
      const entry = zip.file(resolved);
      if (!entry) continue;
      const ext = extOf(resolved);
      if (!IMAGE_EXT[ext]) continue;
      const data = await entry.async('nodebuffer');
      if (data.length > imageBudget) continue;
      imageBudget -= data.length;
      imageCount += 1;
      images.push(dataUrl(data, IMAGE_EXT[ext]));
    }
    slides.push({ index: offset + 1, title: clipped[0] ?? null, lines: clipped, images });
  }
  return {
    kind: 'pptx', source, access, slides, truncation,
    note: '逐张读正文与图片；版式、动画与母版效果不复现。',
  };
}

 
function columnIndexOf(ref: string): number {
  const letters = (ref.match(/^[A-Z]+/) ?? ['A'])[0];
  let value = 0;
  for (const ch of letters) value = value * 26 + (ch.charCodeAt(0) - 64);
  return value;
}

export async function xlsxManifest(
  buffer: Buffer, source: PreviewSource, limits: PreviewLimits, access: PreviewAccess,
): Promise<PreviewManifest> {
  guardZip(buffer, limits);
  const zip = await JSZip.loadAsync(buffer);
  const workbookXml = await zip.file('xl/workbook.xml')?.async('string');
  if (!workbookXml) throw invalidProblem('这个 .xlsx 里没有工作簿（xl/workbook.xml），可能不是 Excel 文件');
  const relsXml = await zip.file('xl/_rels/workbook.xml.rels')?.async('string') ?? '';
  // 关系元素的属性顺序不固定（Excel 常把 Type 放前面、Id 放后面），逐个标签取，不靠顺序
  const relMap = new Map<string, string>();
  for (const tag of relsXml.matchAll(/<Relationship\b[^>]*\/?>/g)) {
    const id = /Id="([^"]+)"/.exec(tag[0])?.[1];
    const target = /Target="([^"]+)"/.exec(tag[0])?.[1];
    if (id && target) relMap.set(id, target);
  }

  const shared: string[] = [];
  const sharedXml = await zip.file('xl/sharedStrings.xml')?.async('string');
  if (sharedXml) {
    for (const item of sharedXml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      const texts = Array.from(item[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)).map((m) => decodeXmlEntities(m[1]));
      shared.push(texts.join(''));
    }
  }

  const truncation: string[] = [];
  const sheets: Array<{ name: string; rows: string[][]; truncated: boolean }> = [];
  let cellsLeft = limits.maxXlsxCells;
  let sheetIndex = 0;
  for (const sheetTag of workbookXml.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    if (sheetIndex >= limits.maxXlsxSheets) {
      truncation.push(`工作表超过 ${limits.maxXlsxSheets} 个，只显示前面的表`);
      break;
    }
    sheetIndex += 1;
    const attrs = sheetTag[1];
    const name = decodeXmlEntities(/name="([^"]*)"/.exec(attrs)?.[1] ?? `Sheet${sheets.length + 1}`);
    const relId = /r:id="([^"]*)"/.exec(attrs)?.[1];
    const target = relId ? relMap.get(relId) : null;
    if (!target) continue;
    const sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
    const sheetXml = await zip.file(sheetPath)?.async('string');
    if (!sheetXml) continue;

    const rows: string[][] = [];
    let truncated = false;
    for (const rowTag of sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      if (rows.length >= limits.maxXlsxRows || cellsLeft <= 0) { truncated = true; break; }
      const cells = new Map<number, string>();
      let maxCol = 0;
      for (const cellTag of rowTag[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const cellAttrs = cellTag[1];
        const type = /t="([^"]+)"/.exec(cellAttrs)?.[1];
        const ref = /r="([A-Z]+\d+)"/.exec(cellAttrs)?.[1] ?? '';
        const valueText = /<v>([\s\S]*?)<\/v>/.exec(cellTag[2])?.[1];
        const inlineText = /<is>([\s\S]*?)<\/is>/.exec(cellTag[2])?.[1];
        let text = '';
        if (type === 's' && valueText !== undefined) text = shared[Number(valueText)] ?? '';
        else if (type === 'inlineStr' && inlineText) {
          text = Array.from(inlineText.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)).map((m) => decodeXmlEntities(m[1])).join('');
        } else if (valueText !== undefined) text = decodeXmlEntities(valueText);
        if (type === 'b' && valueText !== undefined) text = valueText === '1' ? 'TRUE' : 'FALSE';
        const column = columnIndexOf(ref);
        if (text !== '') { cells.set(column, text); maxCol = Math.max(maxCol, column); }
      }
      if (maxCol > limits.maxXlsxCols) { maxCol = limits.maxXlsxCols; truncated = true; }
      const values: string[] = [];
      for (let index = 1; index <= maxCol; index += 1) {
        if (cellsLeft <= 0) { truncated = true; break; }
        values.push(cells.get(index) ?? '');
        cellsLeft -= 1;
      }
      rows.push(values);
    }
    sheets.push({ name, rows, truncated });
  }
  if (sheets.length === 0) throw invalidProblem('这个 .xlsx 里没有可读的工作表');
  if (sheets.some((sheet) => sheet.truncated)) {
    truncation.push(`每个表最多显示 ${limits.maxXlsxRows} 行 × ${limits.maxXlsxCols} 列；本次共 ${limits.maxXlsxCells} 个单元格额度`);
  }
  return {
    kind: 'xlsx', source, access, sheets, truncation,
    note: '按工作表读值；日期显示存储值，样式、图表、合并单元格不复现。',
  };
}
