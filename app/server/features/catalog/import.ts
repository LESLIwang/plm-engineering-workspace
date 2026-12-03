import ExcelJS from 'exceljs';
import { AppError } from '../../core/errors';

/**
 * 物料 Excel 导入。
 * 表头按中文关键字包含匹配，列顺序可调；不做"按位置兜底"——物料是主数据，
 * 认不出表头就报错，比把任意两列读成「名称 + 规格」便宜得多。
 */

export type ImportFieldKey =
  | 'name' | 'spec' | 'category' | 'level' | 'supplyType' | 'unit' | 'unitPrice' | 'remark';

export type ImportRowValues = Partial<Record<ImportFieldKey, string>>;
export type ParsedRow = { rowNo: number; values: ImportRowValues };
export type ValidatedRow = {
  rowNo: number;
  values: ImportRowValues;
  errors: string[];
  duplicate: boolean;
  existingId?: number;
};

export type ImportContext = {
  categories: any[];
  categoryByName: Map<string, any>;
  existing: Map<string, number>;
};

const HEAD_MAP: Array<[string[], ImportFieldKey]> = [
  [['物料名称', '名称', '品名', '零件名称'], 'name'],
  [['规格型号', '规格', '型号', '规格描述'], 'spec'],
  [['物料分类', '分类', '类别', '物料类别'], 'category'],
  [['物料级别', '级别', '重要度'], 'level'],
  [['供应属性', '供应方式', '来源类型', '供应类型'], 'supplyType'],
  [['单位', '计量单位'], 'unit'],
  [['单价', '价格', '参考单价'], 'unitPrice'],
  [['备注', '说明'], 'remark'],
];

const NAME_BLACKLIST = /[\\/:*?"<>|[\]{}#%／＼：＊？＂＜＞｜［］｛｝＃％]/;
const LEVELS = ['A', 'B', 'C', 'D'];

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const anyValue = value as any;
  if (anyValue.richText) return anyValue.richText.map((part: any) => part.text).join('').trim();
  if (anyValue.text) return String(anyValue.text).trim();
  if (anyValue.result !== undefined) return String(anyValue.result).trim();
  return String(anyValue).trim();
}

export function fieldOf(header: string): ImportFieldKey | '' {
  const normalized = String(header ?? '').trim().replace(/[*＊:：\s]/g, '');
  if (!normalized) return '';
  for (const [keywords, field] of HEAD_MAP) {
    if (keywords.some((keyword) => normalized.includes(keyword))) return field;
  }
  return '';
}

export async function parseWorkbook(buffer: Buffer): Promise<ParsedRow[]> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as any);
  const sheet = workbook.worksheets.find((item) => item.rowCount > 1) ?? workbook.worksheets[0];
  if (!sheet) throw AppError.badRequest('这个文件里没有工作表，请确认是 Excel 表格而不是改了扩展名的其它文件');

  // 按行号遍历，保留原始行号：中间有空行时，报错行号仍与用户在 Excel 里看到的一致
  const grid: Array<{ rowNo: number; cells: string[] }> = [];
  for (let rowNumber = 1; rowNumber <= sheet.rowCount; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const cells: string[] = [];
    const count = Math.max(row.cellCount ?? 0, 1);
    for (let index = 1; index <= count; index += 1) cells.push(cellText(row.getCell(index).value));
    if (cells.some((cell) => cell !== '')) grid.push({ rowNo: rowNumber, cells });
  }

  const headerText = grid.length ? grid[0].cells.filter(Boolean).join(' | ') : '';
  if (grid.length < 2) {
    throw AppError.badRequest(
      `只读到表头、没有数据行。表头是：${headerText || '（空）'}。请确认第 1 行是列名、第 2 行起是数据。`,
    );
  }

  const colmap = new Map<number, ImportFieldKey>();
  grid[0].cells.forEach((cell, index) => {
    const field = fieldOf(cell);
    if (field && ![...colmap.values()].includes(field)) colmap.set(index, field);
  });

  // 认不出表头就直说，不要静默返回空表——那会表现成"导入成功但一条也没进来"
  if (!colmap.size) {
    throw AppError.badRequest(
      `无法识别表头。读到的第 1 行是：${headerText}。\n` +
      '至少需要包含「物料名称」与「规格型号」两列（也接受"名称""规格"等写法）。请下载模板对照列名。',
    );
  }
  if (![...colmap.values()].includes('name')) {
    throw AppError.badRequest(
      `没有识别到「物料名称」列。读到的第 1 行是：${headerText}。请把名称列改名为「物料名称」，或下载模板对照。`,
    );
  }

  // 逐行保留：没有名称的行也要留下来，由校验环节标错并显示行号。
  // 之前这里直接跳过无名称行，导致"表里 100 行、只进来 60 行"且找不到少了什么。
  const rows: ParsedRow[] = [];
  grid.slice(1).forEach(({ rowNo, cells }) => {
    const values: ImportRowValues = {};
    colmap.forEach((field, index) => {
      const value = cells[index] ?? '';
      if (value !== '') values[field] = value;
    });
    if (!Object.keys(values).length) return; // 只丢整行空白
    rows.push({ rowNo, values });
  });
  return rows;
}

export function validateRows(rows: ParsedRow[], context: ImportContext): ValidatedRow[] {
  const seen = new Map<string, number>();

  return rows.map((row) => {
    const errors: string[] = [];
    const { values } = row;

    const name = (values.name ?? '').trim();
    if (!name) errors.push('物料名称必填');
    else if (name.length > 200) errors.push('物料名称超过 200 字');
    else if (NAME_BLACKLIST.test(name)) errors.push('物料名称含禁用字符');

    const spec = (values.spec ?? '').trim();
    if (!spec) errors.push('规格型号必填');
    else if (spec.length > 500) errors.push('规格型号超过 500 字');

    const categoryName = (values.category ?? '').trim();
    const category = context.categoryByName.get(categoryName);
    if (!categoryName) errors.push('物料分类必填');
    else if (!category) errors.push(`物料分类「${categoryName}」不存在或已停用`);

    const level = (values.level ?? 'C').trim().toUpperCase();
    if (!LEVELS.includes(level)) errors.push('物料级别只能是 A / B / C / D');

    const supplyType = (values.supplyType ?? '').trim();
    if (!supplyType) errors.push('供应属性必填');
    else if (category) {
      const options: string[] = JSON.parse(category.supplyOptions || '[]');
      if (!options.includes(supplyType)) errors.push(`「${category.name}」的供应属性只能是 ${options.join(' / ')}`);
    }

    const unitPrice = (values.unitPrice ?? '').trim();
    if (unitPrice && Number.isNaN(Number(unitPrice))) errors.push('单价必须是数字');
    if (unitPrice && Number(unitPrice) < 0) errors.push('单价不能为负');

    values.level = level;
    if (values.unit) values.unit = values.unit.trim();

    const key = `${name}||${spec}`;
    let duplicate = false;
    let existingId: number | undefined;

    if (!errors.length) {
      if (seen.has(key)) {
        duplicate = true;
        errors.push(`与第 ${seen.get(key)} 行重复`);
      } else {
        seen.set(key, row.rowNo);
        existingId = context.existing.get(key);
        if (existingId) duplicate = true;
      }
    }

    return { rowNo: row.rowNo, values, errors, duplicate, existingId };
  });
}

export async function buildTemplate(categories: any[]): Promise<Buffer> {
  const active = categories.filter((item) => item.active);
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('物料台账', { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = [
    { header: '物料名称*', key: 'name', width: 26 },
    { header: '规格型号*', key: 'spec', width: 30 },
    { header: '物料分类*', key: 'category', width: 14 },
    { header: '物料级别*', key: 'level', width: 10 },
    { header: '供应属性*', key: 'supplyType', width: 14 },
    { header: '单位', key: 'unit', width: 8 },
    { header: '单价', key: 'unitPrice', width: 10 },
    { header: '备注', key: 'remark', width: 24 },
  ];
  const header = sheet.getRow(1);
  header.font = { bold: true, color: { argb: 'FF1F2A24' } };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF3EE' } };
  header.alignment = { vertical: 'middle' };
  header.height = 22;
  sheet.autoFilter = { from: 'A1', to: 'H1' };

  // 下拉选择：分类、级别、供应属性、单位。供应属性给全集，具体分类允许哪些由导入校验把关
  const LAST_ROW = 500;
  const listValidation = (column: string, values: string[], title: string, hint: string) => {
    (sheet as any).dataValidations.add(`${column}2:${column}${LAST_ROW}`, {
      type: 'list',
      allowBlank: true,
      formulae: [`"${values.join(',')}"`],
      showErrorMessage: true,
      errorStyle: 'error',
      errorTitle: title,
      error: hint,
    } as any);
  };
  listValidation('C', active.map((item) => item.name), '物料分类不正确', '请从下拉列表中选择已启用的物料分类');
  listValidation('D', ['A', 'B', 'C', 'D'], '物料级别不正确', '只能填 A / B / C / D');
  listValidation('E', ['自制件', '外协件', '采购件', '客供件'], '供应属性不正确', '只能填 自制件 / 外协件 / 采购件 / 客供件');
  listValidation('F', ['个', '套', '件', '米', '千克', '卷', '批', '台', '片'], '单位不正确', '请从下拉列表中选择单位');
  (sheet as any).dataValidations.add(`G2:G${LAST_ROW}`, { type: 'decimal', operator: 'greaterThanOrEqual', formulae: [0], allowBlank: true, showErrorMessage: true, errorTitle: '单价不正确', error: '单价必须是不小于 0 的数字' } as any);

  // 联动说明：Excel 级联下拉依赖命名区域，一旦复制/插入行容易失效，这里改为"全集下拉 + 导入校验"
  const guide = workbook.addWorksheet('填写说明');
  guide.columns = [{ header: '项目', key: 'item', width: 18 }, { header: '说明', key: 'detail', width: 96 }];
  guide.getRow(1).font = { bold: true };

  const matrix = active.map((item) => {
    const options: string[] = JSON.parse(item.supplyOptions || '[]');
    return `${item.name} → ${options.join(' / ') || '（未配置）'}`;
  });

  const rows: Array<[string, string]> = [
    ['适用范围', '批量新建物料。料号由系统在提交申请时自动生成，模板里不要填料号。'],
    ['必填项', '物料名称、规格型号、物料分类、物料级别、供应属性，即带 * 的列。'],
    ['物料名称', '不超过 200 字，不能包含 \\ / : * ? " < > | 等字符。'],
    ['物料分类', '下拉选择，取自系统内已启用的分类。新增分类请先在系统里维护。'],
    ['物料级别', 'A 核心物料（批次+SN 管控）/ B 批次管控（单价 ＞1000）/ C 低价值（单价 ＜1000）/ D 物资'],
    ['供应属性', '下拉给出四种全集，但**每个分类只允许其中若干种**，见下方对照表；填错会在导入预览里被拦下。'],
    ['分类与供应属性对照', matrix.join('；')],
    ['单位', '下拉选择，留空默认「个」。'],
    ['单价', '数字，可留空。仅作参考，不参与级别判定。'],
    ['归属', '导入的物料自动归属到导入人，无需填写负责人；之后可在系统内转交。'],
    ['表头识别', '按关键字识别，列顺序可调整；能识别「名称」「规格」「分类」等常见写法。'],
    ['示例行', '不提供示例行，避免被误当作正式数据导入。'],
  ];
  rows.forEach(([item, detail]) => guide.addRow({ item, detail }));
  guide.getColumn(2).alignment = { wrapText: true, vertical: 'top' };

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}
