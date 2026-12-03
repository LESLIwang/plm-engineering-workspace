/**
 * 生成「当前库口径」的空白导入模板（浏览器端，无第三方依赖）。
 *
 * 为什么要自己写：模板的下拉必须与**这次登录看到的字典**一致（分类末级、7 项单位、
 * 供应属性）。预先放一个静态文件，字典一改就过期；现场也没有"下载最新模板"的服务端通道。
 * 这里只写最小可用的 .xlsx：4 个表、表头、单元格宽度、4 组下拉校验，样式只用一套。
 *
 * 技术选择：ZIP 条目全部 stored（不压缩），字符串用 inlineStr（不建 sharedStrings）。
 * 代价是文件略大（~10 KB 量级），换来的是**不依赖 DeflateStream、输出可复现**。
 */
export const TEMPLATE_COLUMNS: ReadonlyArray<{ header: string; width: number; required: boolean }> = [
  { header: '物料名称*', width: 26, required: true },
  { header: '规格型号*', width: 22, required: true },
  { header: '物料分类*', width: 30, required: true },
  { header: '基本单位*', width: 14, required: true },
  { header: '供应属性*', width: 14, required: true },
  { header: '是否关键件*', width: 12, required: true },
  { header: '参考单价', width: 14, required: false },
  { header: 'ABC（人工）', width: 12, required: false },
  { header: '图号', width: 18, required: false },
  { header: '图号版本', width: 10, required: false },
  { header: '品牌 / 供应商', width: 20, required: false },
  { header: '旧物料编码', width: 16, required: false },
  { header: '备注', width: 28, required: false },
  { header: '是否为固定资产*', width: 16, required: true },
];


const XESC = (text: string): string => String(text ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

const encoder = new TextEncoder();
const bytesOf = (text: string): Uint8Array => encoder.encode(text);

 
let crcTable: Uint32Array | null = null;
function crc32(data: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) crc = crcTable[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// ── 最小 ZIP（stored）────────────────────────────────────
type ZipFile = { name: string; data: Uint8Array };

 
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (11 << 5) | 25;

function zipStore(files: ZipFile[]): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = bytesOf(file.name);
    const crc = crc32(file.data);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);      // version needed
    lv.setUint16(6, 0x0800, true);  // UTF-8 names
    lv.setUint16(8, 0, true);       // stored
    lv.setUint16(10, DOS_TIME, true);
    lv.setUint16(12, DOS_DATE, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, file.data.length, true);
    lv.setUint32(22, file.data.length, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);
    locals.push(local, file.data);

    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, DOS_TIME, true);
    cv.setUint16(14, DOS_DATE, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, file.data.length, true);
    cv.setUint32(24, file.data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    centrals.push(central);

    offset += local.length + file.data.length;
  }
  const centralSize = centrals.reduce((n, part) => n + part.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + centralSize + 22);
  let at = 0;
  for (const part of locals) { out.set(part, at); at += part.length; }
  for (const part of centrals) { out.set(part, at); at += part.length; }
  out.set(end, at);
  return out;
}

// ── sheet XML ───────────────────────────────────────────
function colLetter(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

type Cell = { ref: string; text: string; style?: number };

function cellXml(cell: Cell): string {
  const s = cell.style ? ` s="${cell.style}"` : '';
  if (!cell.text) return `<c r="${cell.ref}"${s}/>`;
  return `<c r="${cell.ref}"${s} t="inlineStr"><is><t xml:space="preserve">${XESC(cell.text)}</t></is></c>`;
}

function sheetXml(options: {
  cols: Array<{ width: number }>;
  rows: Array<{ r: number; cells: Cell[] }>;
  validations?: Array<{ sqref: string; formula: string }>;
  freezeRow?: number;
  pane?: string;
}): string {
  // 结构护栏：同一工作表里行号必须唯一且升序，行内单元格引用必须唯一。
  // Excel 对重复 `<row r="N">` 是直接判"工作簿已损坏"，而 XML 本身仍然 well-formed——
  // 只靠"能解析"发现不了，必须在这里挡住（F3 就是这么漏出去的）。
  for (let i = 0; i < options.rows.length; i += 1) {
    const row = options.rows[i]!;
    if (i > 0 && row.r <= options.rows[i - 1]!.r) {
      throw new Error(`工作表行号必须唯一且升序：第 ${i + 1} 个 <row r="${row.r}"> 不大于前一行 r="${options.rows[i - 1]!.r}"`);
    }
    const refs = new Set(row.cells.map((cell) => cell.ref));
    if (refs.size !== row.cells.length) {
      throw new Error(`行 ${row.r} 内有重复单元格引用`);
    }
  }
  const cols = options.cols.length
    ? `<cols>${options.cols.map((col, i) => `<col min="${i + 1}" max="${i + 1}" width="${col.width}" customWidth="1"/>`).join('')}</cols>`
    : '';
  const rows = options.rows
    .map((row) => `<row r="${row.r}">${row.cells.map(cellXml).join('')}</row>`)
    .join('');
  const pane = options.freezeRow
    ? `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${options.freezeRow}" topLeftCell="A${options.freezeRow + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';
  const validations = options.validations?.length
    ? `<dataValidations count="${options.validations.length}">${options.validations
      .map((v) => `<dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="${v.sqref}"><formula1>${XESC(v.formula)}</formula1></dataValidation>`)
      .join('')}</dataValidations>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${pane}${cols}<sheetData>${rows}</sheetData>${validations}</worksheet>`;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="3"><font><sz val="11"/><name val="等线"/></font><font><b/><sz val="11"/><name val="等线"/></font><font><sz val="10"/><color rgb="FF666666"/><name val="等线"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF2F2F2"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="3">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
</cellXfs>
</styleSheet>`;

export type TemplateOptions = {
  categoryLeaves: Array<{ path: string }>;
  units: Array<{ code: string; name: string }>;
  supplyAllowed: string[];
};

/** 生成空白模板；返回字节与建议文件名 */
export function buildImportTemplate(options: TemplateOptions): { bytes: Uint8Array; fileName: string } {
  const leaves = options.categoryLeaves.map((leaf) => leaf.path).filter(Boolean).sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  const units = options.units;
  const supplies = options.supplyAllowed.length ? options.supplyAllowed : ['自制', '外购', '委外', '自制+委外'];

  const headerRow = {
    r: 1,
    cells: TEMPLATE_COLUMNS.map((col, i) => ({ ref: `${colLetter(i)}1`, text: col.header, style: 1 })),
  };

  const sheet1 = sheetXml({
    cols: TEMPLATE_COLUMNS.map((col) => ({ width: col.width })),
    rows: [
      headerRow,
      { r: 2, cells: [{ ref: 'N2', text: '否' }] },
      { r: 3, cells: [{ ref: 'N3', text: '否' }] },
    ],
    freezeRow: 1,
    validations: [
      { sqref: 'C2:C1001', formula: `'分类'!$A$2:$A$${leaves.length + 1}` },
      { sqref: 'D2:D1001', formula: `'单位与供应'!$A$2:$A$${units.length + 1}` },
      { sqref: 'E2:E1001', formula: `'单位与供应'!$C$2:$C$${supplies.length + 1}` },
      { sqref: 'F2:F1001', formula: '"否,是"' },
      { sqref: 'H2:H1001', formula: '"A,B,C"' },
      { sqref: 'N2:N1001', formula: '"否"' },
    ],
  });

  const sheet2 = sheetXml({
    cols: [{ width: 46 }],
    rows: [
      { r: 1, cells: [{ ref: 'A1', text: '分类路径（末级）', style: 1 }] },
      ...leaves.map((path, i) => ({ r: i + 2, cells: [{ ref: `A${i + 2}`, text: path }] })),
    ],
    freezeRow: 1,
  });

  // 单位与供应两本字典长度不同（7 项 / 4 个），必须**按行合并**：
  // 同一行号只能出现一次 `<row r="N">`，否则 Excel 认定工作簿损坏
  // （T 的 F3：A/B 段与 C 段各写一遍 2..5，行号重复，桌面 Excel 直接拒绝打开）。
  const dictionaryRows = Math.max(units.length, supplies.length);
  const sheet3Rows: Array<{ r: number; cells: Cell[] }> = [{
    r: 1,
    cells: [
      { ref: 'A1', text: '单位（中文）', style: 1 },
      { ref: 'B1', text: '单位编码', style: 1 },
      { ref: 'C1', text: '供应属性', style: 1 },
    ],
  }];
  for (let i = 0; i < dictionaryRows; i += 1) {
    const r = i + 2;
    const cells: Cell[] = [];
    const unit = units[i];
    if (unit) cells.push({ ref: `A${r}`, text: unit.name }, { ref: `B${r}`, text: unit.code });
    const supply = supplies[i];
    if (supply) cells.push({ ref: `C${r}`, text: supply });
    sheet3Rows.push({ r, cells });
  }

  const sheet3 = sheetXml({
    cols: [{ width: 12 }, { width: 10 }, { width: 16 }],
    rows: sheet3Rows,
    freezeRow: 1,
  });

  const notes = [
    '这是「批量新建草稿」入口按当前库字典生成的空白模板，可直接填写后在该入口选择本文件。',
    '',
    '必填：物料名称、规格型号、物料分类、基本单位、供应属性、是否关键件、是否为固定资产。参考单价与 ABC（人工）为选填。',
    '物料分类：从下拉里选本库的末级路径（A / B / C 这种写法）。不要填 ERP 的七位分类编码——两套树不是一套，入口不会替你猜。',
    '基本单位：下拉只有 7 项（个/套/组/米/千克/升/平方米）。旧模板里的「件/台/条」等写法会被自动归为「个」，其余不认识的会报错让你选。',
    '供应属性：本库只有 自制 / 外购 / 委外 / 自制+委外。旧模板的「自制件/外购件」会去掉「件」后归一，「外协件」按已确认口径归为「委外」；「客供件」没有对应值，需要在预览里按行选。',
    '是否关键件：填「是」按 ABC=A 管理（旧模板口径），填「否」按后续规则；不伪造关键件字段。',
    '参考单价：人民币、含税、每基本单位。已知价严格大于 3000 时只提醒复核；恰好 3000 或留空不触发。价格不自动改 ABC、不锁级、不增加必填。',
    'ABC（人工）：A=序列号+实物批次号，B=实物批次号，C 免这两项。财务类 5 产成品默认 A（T02；T01 选择 5 类时同）；T01 选择 2 类、T03/T07 与 10 类半成品默认 B；财务类 4/6 默认 C。试制/正式共用；人工选择优先。',
    'T01 销售套件如需选择 2 类，可在粘贴表或旧 Excel 中增加「财务类别」列并填明确编码；空白仍按类型默认 5 类，不按名称猜。',
    '旧候选模板若带「ABC 细类」列，该列已停用且不会作为默认生效；请按 ABC（人工）重新确认。',
    'ABC（人工）与「关键件=是」冲突时会要求只保留一种；「关键件=是」仍按旧模板原意人工 A。',
    '是否为固定资产：本入口只建非固定资产，固定填「否」；设备类请走台账。',
    '图号 / 图号版本 / 品牌·供应商 / 旧物料编码 / 备注：选填，原样带入草稿。',
    '',
    '单批最多 100 行有效数据；只填了默认值的空行不计。整批一个事务：一行不通过，整批都不写入。',
  ];
  const sheet4 = sheetXml({
    cols: [{ width: 110 }],
    rows: notes.map((text, i) => ({ r: i + 1, cells: [{ ref: `A${i + 1}`, text }] })),
  });

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet4.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;

  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="物料导入" sheetId="1" r:id="rId1"/><sheet name="分类" sheetId="2" r:id="rId2"/><sheet name="单位与供应" sheetId="3" r:id="rId3"/><sheet name="填写说明" sheetId="4" r:id="rId4"/></sheets></workbook>`;

  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet4.xml"/><Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;

  const bytes = zipStore([
    { name: '[Content_Types].xml', data: bytesOf(contentTypes) },
    { name: '_rels/.rels', data: bytesOf(rootRels) },
    { name: 'xl/workbook.xml', data: bytesOf(workbook) },
    { name: 'xl/_rels/workbook.xml.rels', data: bytesOf(workbookRels) },
    { name: 'xl/styles.xml', data: bytesOf(STYLES) },
    { name: 'xl/worksheets/sheet1.xml', data: bytesOf(sheet1) },
    { name: 'xl/worksheets/sheet2.xml', data: bytesOf(sheet2) },
    { name: 'xl/worksheets/sheet3.xml', data: bytesOf(sheet3) },
    { name: 'xl/worksheets/sheet4.xml', data: bytesOf(sheet4) },
  ]);

  return { bytes, fileName: 'PLM物料导入模板_当前库.xlsx' };
}
