import ExcelJS from 'exceljs';
import { Router } from 'express';
import multer from 'multer';
import type { Db } from '../../core/database';
import type { AppConfig } from '../../core/config';
import { AppError } from '../../core/errors';
import { asyncHandler } from '../../core/http';
import { actorOf } from '../../core/actor';
import { createMaterial, type CreateMaterialInput } from './service';
import {
  createMaterialsInManagedFolder, fingerprintOf, ownershipPolicy, parseFolderId, requireActor, requireRequestId,
} from '../ownership/create';
import { isPlaceholderCategory, listCategoryTree, type CategoryNode } from './category';
import { getDictItems } from './dict';
import { UOM_OPTIONS } from '../../../shared/uom';
import { checkDuplicate, normalize } from './dup-check';
import { buildAssetInput, normalizeImportRow, summarizeAssetGap } from './import-asset';

/**
 * 分类能不能挂料 —— 导入两套模板共用一个判定。
 *
 * 三种不可用情况必须分开说，否则填表的人不知道改哪里：
 * 非末级（要往下选）、占位节点（这里根本不是分类）、停用（换一个）。
 * 判据以服务端算好的 selectable 为准，不在这里重新推。
 */
function categoryUnusableReason(node: CategoryNode): string | null {
  if (node.selectable) return null;
  if (isPlaceholderCategory(node)) {
    return `分类「${node.node_code} ${node.node_name}」是 ERP 的「待分类」占位节点，不能把物料挂在这里，请选一个具体的末级分类`;
  }
  return `分类「${node.node_code} ${node.node_name}」不是末级分类，物料必须挂到末级`;
}

/** 7 项标准单位的显示名（导入预览里回显"千克/套/平方米"，不露 pcs/tao/sqm） */
function unitDisplayName(code: string | undefined): string {
  if (!code) return '';
  return UOM_OPTIONS.find((option) => option.code === code)?.name ?? code;
}

const columns = [
  ['name', '物料名称'], ['spec', '规格型号'], ['category', '分类节点ID'],
  ['prefix', '财务大类'], ['type', '物料类型'], ['level', '物料级别'],
  ['supplyType', '供应属性'], ['property', '物料属性'], ['unit', '单位'],
] as const;

/**
 * 选填列：新版台账模板与研发填写模板都有这几列。
 * 原先不认它们 —— 研发在模板里填了图号，导入后图号是空的，而且不报错。
 * 这类"静默丢字段"比报错更麻烦：数据看着导进去了，缺的得靠人翻。
 */
const optionalColumns = [
  ['drawingNo', '图号'], ['drawingVer', '图号版本'], ['brand', '品牌/供应商'], ['legacyCode', '旧物料编码'],
  // v1.3 起模板新增「是否为固定资产」。**放在选填里**：
  // 旧模板没有这一列也要能读（否则用户手上所有旧文件一次性全废），
  // 缺列时按"整批按非资产"处理，但提交前要显式确认一次。
  ['is_fixed_asset', '是否为固定资产'],
] as const;
type Row = { rowNo: number; values: Record<string, string> };
/**
 * 表头归一：去掉必填星号、空格，以及**结尾的括号说明**。
 *
 * 为什么要去括号：模板里这一列写作「是否为固定资产（是/否）」，而列名常量是「是否为固定资产」。
 * 只去星号的话这一列根本匹配不上，表现为"模板明明有资产列，工具说没有，要求整批确认"。
 * 同样的写法差异在现场很常见（手写「单位（pcs）」之类），归一后再比。
 */
function normalizeHeader(raw: string): string {
  return raw.replace(/[*＊\s]/g, '').replace(/[（(][^）)]*[）)]$/, '');
}

function text(value: any): string {
  if (value == null) return '';
  if (typeof value === 'object') {
    if (value.formula || value.sharedFormula) throw AppError.badRequest('导入数据请粘贴为值，不接受公式');
    if (value.richText) return value.richText.map((part: any) => part.text).join('').trim();
    if (value.text) return String(value.text).trim();
  }
  return String(value).trim();
}

export async function parseMdWorkbook(buffer: Buffer): Promise<Row[]> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as any);
  const sheet = workbook.worksheets[0];
  if (!sheet || sheet.rowCount < 2) throw AppError.badRequest('文件没有数据行，请使用新版物料台账模板');
  if (sheet.rowCount > 5001 || sheet.columnCount > 100) throw AppError.badRequest('一次最多导入5000行、100列');
  const mapping = new Map<number, string>();
  sheet.getRow(1).eachCell((cell, index) => {
    const header = normalizeHeader(text(cell.value));
    const column = [...columns, ...optionalColumns].find(([key, label]) => header === label || header === key);
    if (column) {
      if ([...mapping.values()].includes(column[0])) throw AppError.badRequest(`重复列：${column[1]}`);
      mapping.set(index, column[0]);
    }
  });
  const missing = columns.filter(([key]) => ![...mapping.values()].includes(key));
  if (missing.length) throw AppError.badRequest(`缺少新版模板列：${missing.map(([, label]) => label).join('、')}。旧模板不会写入新台账，请下载新版模板。`);
  const rows: Row[] = [];
  for (let rowNo = 2; rowNo <= sheet.rowCount; rowNo++) {
    const values: Record<string, string> = {};
    mapping.forEach((key, index) => { values[key] = text(sheet.getRow(rowNo).getCell(index).value); });
    // 「是否为固定资产」整列预填了「否」，不能拿它当"这行有人填"的证据：
    // 否则 800 行模板会变成 799 条待导入、每条都报"名称必填"。
    if (Object.entries(values).some(([key, value]) => key !== 'is_fixed_asset' && Boolean(value))) {
      rows.push({ rowNo, values });
    }
  }
  if (!rows.length) throw AppError.badRequest('没有可识别的数据行');
  return rows;
}

export function previewMdRows(db: Db, input: unknown) {
  if (!Array.isArray(input) || !input.length || input.length > 5000) throw AppError.badRequest('需提供1至5000行');
  const categories = listCategoryTree(db);
  const seen = new Set<string>();
  /**
   * 整张表有没有「是否为固定资产」这一列。
   *
   * 用 **sum** 而不是 some：客户端回传时如果只带了部分行的键，some 会误判"有这一列"，
   * 结果另一些行被当成"填了空"。sum 数的是"键出现次数"，与行数一致才算有。
   */
  const assetColumnPresent = input.filter((row: any) => row?.values && 'is_fixed_asset' in row.values).length
    === input.length;
  const rows = input.map((row: any) => {
    if (!row || !Number.isInteger(row.rowNo) || !row.values || typeof row.values !== 'object') throw AppError.badRequest('导入行格式错误');
    const values: Record<string, string> = {};
    for (const [key] of [...columns, ...optionalColumns]) values[key] = text(row.values[key]);
    const errors: string[] = [];
    for (const [key, label] of columns) if (!values[key]) errors.push(`${label}必填`);
    if (!/^[1-9]$/.test(values.prefix)) errors.push('财务大类必须为1至9');
    const node = categories.find(c => String(c.id) === values.category);
    if (!node) {
      errors.push('分类节点ID不存在或已停用');
    } else {
      const reason = categoryUnusableReason(node);
      if (reason) errors.push(reason);
    }
    if (!['A', 'B', 'C'].includes(values.level)) errors.push('物料级别只能为A/B/C');
    for (const [key, dict] of [['type', 'MAT_TYPE'], ['supplyType', 'SUP_TYPE'], ['property', 'MAT_PROP']] as const) {
      const items = getDictItems(db, dict);
      const item = items.find(i => i.item_code === values[key] || i.item_name === values[key]);
      if (!item) errors.push(`${columns.find(c => c[0] === key)![1]}不在有效字典中`);
      else values[key] = item.item_code;
    }

    // 单位 + 资产：与台账/申请单/变更单同一个归一器（7 项口径、资产三态、资产+属性冲突）
    const normalized = normalizeImportRow({
      unit: values.unit,
      sup_type: values.supplyType,
      asset_raw: values.is_fixed_asset,
      asset_column_present: assetColumnPresent,
      name: values.name,
      line_label: `第${row.rowNo}行`,
    });
    errors.push(...normalized.errors);
    values.unit = normalized.unit;
    if (normalized.is_fixed_asset !== undefined) {
      values.is_fixed_asset = normalized.is_fixed_asset === 1 ? '是' : '否';
    }

    const signature = JSON.stringify([values.type, normalize(values.name), normalize(values.spec)]);
    if (seen.has(signature)) errors.push('文件内同名同规格重复');
    seen.add(signature);
    const duplicate = checkDuplicate(db, values.type, values.name, values.spec).result === 'block';
    return {
      rowNo: row.rowNo, values, errors, duplicate,
      assetMissing: normalized.assetMissing,
      is_fixed_asset: normalized.is_fixed_asset,
    };
  });

  const assetGap = summarizeAssetGap(rows);
  return {
    rows,
    asset_column_present: assetColumnPresent,
    // 缺资产不是"错误"（旧模板照样能导），但**必须在提交前确认一次**：
    // 这里把行号列出来，确认文案才说得清"这 N 行会按非固定资产写"。
    asset: { missing_rows: assetGap.lines, needs_confirm: assetGap.needsConfirm },
    summary: { total: rows.length, importable: rows.filter(r => !r.errors.length).length,
      invalid: rows.filter(r => r.errors.length).length,
      duplicate: rows.filter(r => !r.errors.length && r.duplicate).length,
      asset_missing: assetGap.count },
  };
}

 
type ImportBuild = {
  inputs: CreateMaterialInput[];
  meta: { skipped: number; asset_defaulted: number };
};

function buildImportInputs(
  db: Db, input: unknown, options: { confirmAssetDefault?: boolean } = {},
): ImportBuild {
  // Commit revalidates against current data; never trust client preview flags or IDs.
  const preview = previewMdRows(db, input);
  if (preview.summary.invalid) throw AppError.badRequest(preview.rows.filter(r => r.errors.length).map(r => `第${r.rowNo}行：${r.errors.join('；')}`).join('\n'));

  if (preview.asset.needs_confirm && !options.confirmAssetDefault) {
    const lines = preview.asset.missing_rows.slice(0, 20).join('、');
    const more = preview.asset.missing_rows.length > 20 ? '…' : '';
    throw AppError.badRequest(
      `有 ${preview.asset.missing_rows.length} 行没有「是否为固定资产」（${preview.asset_column_present
        ? `第 ${lines}${more} 行是空的`
        : `用的是没有这一列的旧模板，第 ${lines}${more} 行`}）。`
      + '提交前请确认一次：确认后这些行按**非固定资产**写入。若其中有设备类资产，'
      + '请先在模板里把该行改成「是」再导入 —— 工具不会按名称或价格去猜。',
    );
  }

  const inputs: CreateMaterialInput[] = [];
  let skipped = 0;
  let assetDefaulted = 0;
  for (const row of preview.rows) {
    if (row.duplicate) { skipped++; continue; }
    const v = row.values;
    const asset = row.is_fixed_asset;
    if (asset === undefined) assetDefaulted += 1;
    inputs.push({ mat_name: v.name, mat_spec: v.spec, mat_group_id: Number(v.category),
      code_prefix: v.prefix, mat_type: v.type, ctrl_level: v.level, sup_type: v.supplyType,
      mat_prop: v.property, base_uom: v.unit,
      // 缺资产（已确认）才落 0；有值一律用解析结果。新数据不留 NULL。
      is_fixed_asset: asset ?? 0,
      // 选填列原样带过去（空字符串不写，保持 NULL 语义）
      drawing_no: v.drawingNo || undefined,
      drawing_ver: v.drawingVer || undefined,
      brand: v.brand || undefined,
      legacy_code: v.legacyCode || undefined });
  }
  return { inputs, meta: { skipped, asset_defaulted: assetDefaulted } };
}

export function commitMdRows(db: Db, input: unknown, actor: string, options: { confirmAssetDefault?: boolean } = {}) {
  return db.transaction(() => {
    const { inputs, meta } = buildImportInputs(db, input, options);
    for (const material of inputs) createMaterial(db, { ...material, created_by: actor });
    return { created: inputs.length, updated: 0, numbered: 0, skipped: meta.skipped,
      imported: inputs.length, asset_defaulted: meta.asset_defaulted };
  })();
}

export async function mdImportTemplate(db: Db) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('物料台账');
  // 表头：必需列带 *，资产列**不带 ***（旧模板没有它也能导，这里是补上而不是改成必填）
  sheet.columns = [
    ...columns.map(([key, header]) => ({ key, header: `${header}*`, width: 24 })),
    ...optionalColumns
      .filter(([key]) => key === 'is_fixed_asset')
      .map(([, header]) => ({ key: 'is_fixed_asset', header: `${header}（是/否）`, width: 18 })),
  ];
  sheet.getRow(1).font = { bold: true };

  /**
   * 资产列：预填「否」+ 是/否 下拉。
   *
   * 为什么预填而不是留空：留空的话，用户填完 10 行、第 3 行忘了选，提交时会被
   * "有 N 行没有是否为固定资产，请确认"拦下 —— 一个 800 行的模板里找漏掉的那一行，
   * 比一开始就给出默认值要糟得多。设备类本来就要人主动改成「是」，预填否不会漏掉它们，
   * 只会漏掉"其实是设备但没人看这一列"的情况，而那正是需要靠填写说明提醒的。
   *
   * 下拉用内联列表（`"是,否"`）而不是引用另一张表：模板只有两页，
   * 多一张隐藏字典页会让"这是哪套模板"的识别逻辑多一个分支。
   */
  const assetColumn = columns.length + 1;
  const TEMPLATE_ROWS = 800;               // 800 条可填行（第 2–801 行），与绿色工具模板同量级
  for (let row = 2; row <= TEMPLATE_ROWS + 1; row += 1) {
    const cell = sheet.getCell(row, assetColumn);
    cell.value = '否';
    cell.dataValidation = {
      type: 'list',
      allowBlank: false,
      showErrorMessage: true,
      errorTitle: '是否为固定资产',
      error: '只能填「是」或「否」。设备类（研发设备、生产设备、办公资产）选「是」；选是后供应属性只能是外购。',
      formulae: ['"是,否"'],
    };
  }

  const guide = workbook.addWorksheet('填写说明');
  guide.columns = [{ header: '项目', key: 'key', width: 24 }, { header: '取值与说明', key: 'value', width: 95 }];
  guide.addRow({ key: '流程', value: '只新建MD物料草稿；同名同规格跳过，不覆盖。正式料号仍由ERP反传，不在导入时自动编造。带 * 的列必填。' });
  guide.addRow({ key: '基本单位', value: `只能是这七项：${UOM_OPTIONS.map((o) => `${o.name}（${o.code}）`).join('、')}。旧写法（件/台/条/副/箱/L…）由系统按已确认口径归并，cm/mm/g 这类物理量不做换算，会按行号报错。` });
  guide.addRow({ key: '是否为固定资产', value: '第 12 列，下拉只有「是」「否」，模板已把每一行预填成「否」。设备类（研发设备、生产设备、办公资产）必须改成「是」，'
    + '且该行供应属性只能是「外购件」——写成自制/外协会被按行号拒掉，系统不会替你改成外购。'
    + '整列删掉或整格留空（旧模板）仍可导入，但提交前会要求确认一次「按非固定资产」；系统不会按名称或价格去猜。' });
  guide.addRow({ key: '财务大类/物料级别', value: '财务大类1至9；物料级别A/B/C。请勿填写旧版D级。' });
  for (const category of listCategoryTree(db)) guide.addRow({ key: `分类节点ID ${category.id}`, value: `${category.level_path} ${category.node_name}` });
  for (const code of ['MAT_TYPE', 'SUP_TYPE', 'MAT_PROP']) guide.addRow({ key: code, value: getDictItems(db, code).map(i => `${i.item_code}=${i.item_name}`).join('；') });
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export function mdImportRoutes(db: Db) {
  const router = Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1 } });
  router.get('/md/materials/import-template', asyncHandler(async (_req, res) => {
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(await mdImportTemplate(db));
  }));
  router.post('/md/materials/import/preview', upload.single('file'), asyncHandler(async (req, res) => {
    if (!req.file) throw AppError.badRequest('请选择Excel文件');
    // 两套模板都收：研发填写模板（11 列，含推导）与主数据模板（9 列，填 ID）
    const kind = await detectTemplateKind(req.file.buffer);
    const data = kind === 'research'
      ? previewResearchRows(db, await parseResearchWorkbook(req.file.buffer))
      : previewMdRows(db, await parseMdWorkbook(req.file.buffer));
    res.json({ data: { ...data, template: kind } });
  }));
  router.post('/md/materials/import/commit', (req, res) => {
    if (req.body.allocate || (req.body.duplicateMode && req.body.duplicateMode !== 'skip')) throw AppError.badRequest('新版导入仅新建草稿或跳过重复，不支持自动正式发号或覆盖');
    const options = { confirmAssetDefault: req.body.confirm_asset_default === true };

     
    const folderId = parseFolderId(req.body.folder_id);
    const policy = ownershipPolicy(req.app.locals.config as Partial<AppConfig> | undefined);
    if (folderId === null) {
      if (policy === 'require') {
        throw AppError.badRequest('导入前必须为这一批选择一个管理目录（整批共用一个目录），请在上方选择后再提交。');
      }
      res.status(200).json({ data: commitMdRows(db, req.body.rows, actorOf(req), options) });
      return;
    }

    const { userId, actorName } = requireActor(req);
    const requestId = requireRequestId(req.body.request_id);
    const rows = req.body.rows;
    const result = createMaterialsInManagedFolder(db, {
      userId, actorName, entryPoint: 'POST /md/materials/import/commit', folderId, requestId,
      action: 'material.import.batch',
      // 指纹含目录、确认位与整批行：换文件/换目录都算另一次提交（同 request_id 会 409）
      fingerprint: fingerprintOf({ folder_id: folderId, confirm: options.confirmAssetDefault, rows }),
      build: () => {
        const built = buildImportInputs(db, rows, options);
        return {
          inputs: built.inputs.map((item) => ({ ...item, created_by: actorName })),
          meta: built.meta,
        };
      },
    });

    res.status(200).json({
      data: {
        created: result.materials.length,
        updated: 0,
        numbered: 0,
        skipped: Number(result.meta.skipped ?? 0),
        imported: result.materials.length,
        asset_defaulted: Number(result.meta.asset_defaulted ?? 0),
        folder_id: result.folder_id,
        project_id: result.project_id,
        ref_ids: result.ref_ids,
        request_id: result.request_id,
        replayed: result.replayed,
      },
    });
  });
  return router;
}


// ═══════════════════════════════════════════════════════════════
// 研发填写模板（11 列）解析
//
// 为什么要有第二套解析：原来的导入模板是给"懂主数据的人"用的 ——
// 要求填「分类节点ID」「财务大类」「物料类型」「物料级别」「物料属性」，
// 研发根本不知道这些是什么。研发填写模板只让人回答「这个物料是什么」，
// 其余由这里推导。
//
// 三条设计原则：
// 1. **能推的推，推不出的报错**，绝不默认一个值糊过去
// 2. **财务大类不按编码首位猜**：分类 `10 半成品` 首位是 1，按首位会算成"生产类物料"。
//    这种情况直接报错并说明原因，等人确认 —— 猜错会让财务口径全歪
// 3. 推导结果全部回显在预览里，提交前能看见自己填的东西被理解成了什么
// ═══════════════════════════════════════════════════════════════

const researchColumns = [
  ['name', '物料名称'], ['spec', '规格型号'], ['categoryText', '物料分类'], ['unitText', '基本单位'],
  ['supplyText', '供应属性'], ['keyPart', '是否关键件'], ['drawingNo', '图号'], ['drawingVer', '图号版本'],
  ['brand', '品牌/供应商'], ['legacyCode', '旧物料编码'], ['remark', '备注'],
  // v1.3 模板新增；旧模板（v1.1/v1.2）没有这一列照样能读，按"缺资产"走一次性确认
  ['is_fixed_asset', '是否为固定资产'],
] as const;

/** 物料类型推导规则：按分类名 + 物料名里的关键词，自上而下先命中为准 */
const MAT_TYPE_RULES: Array<[RegExp, string]> = [
  [/PCBA/i, 'PCBA'],
  [/PCB/i, 'PCB'],
  [/标准件|螺钉|螺栓|螺母|垫圈|销|卡簧|轴承|铆钉/, 'STANDARD'],
  [/线束|线缆|电缆|导线/, 'HARNESS'],
  [/包材|包装|纸箱|泡沫|标签/, 'PACKAGING'],
  [/耗材|胶带|砂纸|手套|擦拭/, 'CONSUMABLE'],
  [/电子|芯片|阻容|电容|电阻|连接器|模数/, 'ELECTRONIC'],
  [/骨架|结构件|机加工|支架|底板|法兰|外壳|钣金/, 'MACHINED'],
  [/组件|模组|总成|机架/, 'ASSEMBLY'],
  [/整机|产品/, 'PRODUCT'],
  [/套件/, 'SUITE'],
  [/软件|程序|固件/, 'SOFTWARE'],
];

const SUPPLY_MAP: Record<string, { sup: string; prop: string }> = {
  自制件: { sup: 'SELF', prop: 'SELF' },
  外协件: { sup: 'OUTSOURCED', prop: 'SUBCONTRACT' },
  采购件: { sup: 'PURCHASED', prop: 'PURCHASE' },
  外购件: { sup: 'PURCHASED', prop: 'PURCHASE' },   // 模板里写的是「外购件」，字典是「采购件」，两个都收
  客供件: { sup: 'CUSTOMER', prop: 'PURCHASE' },
  委外件: { sup: 'OUTSOURCED', prop: 'SUBCONTRACT' },
};

/** 读表头，判断是哪一套模板 */
export function detectTemplateKind(buffer: Buffer): Promise<'research' | 'ledger'> {
  return (async () => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as any);
    const sheet = workbook.worksheets[0];
    if (!sheet) throw AppError.badRequest('文件里没有工作表');
    const headers = new Set<string>();
    sheet.getRow(1).eachCell((cell) => headers.add(normalizeHeader(text(cell.value))));
    if (headers.has('物料分类') && headers.has('基本单位') && headers.has('是否关键件')) return 'research';
    if (headers.has('分类节点ID')) return 'ledger';
    throw AppError.badRequest(
      '认不出这是哪套模板。请使用「PLM物料导入模板_v1.1」（研发填写）或系统里的「Excel 导入」模板下载。',
    );
  })();
}

export async function parseResearchWorkbook(buffer: Buffer): Promise<Row[]> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as any);
  const sheet = workbook.worksheets[0];
  if (!sheet || sheet.rowCount < 2) throw AppError.badRequest('文件没有数据行');
  if (sheet.rowCount > 5001) throw AppError.badRequest('一次最多导入 5000 行');

  const mapping = new Map<number, string>();
  sheet.getRow(1).eachCell((cell, index) => {
    const header = normalizeHeader(text(cell.value));
    const column = researchColumns.find(([, label]) => header === label || header === label.replace(/[\s/]/g, ''));
    if (column) mapping.set(index, column[0]);
  });
  const missing = researchColumns.slice(0, 6).filter(([key]) => ![...mapping.values()].includes(key));
  if (missing.length) {
    throw AppError.badRequest(`研发填写模板缺少列：${missing.map(([, label]) => label).join('、')}。请下载 v1.1 模板。`);
  }

  const rows: Row[] = [];
  for (let rowNo = 2; rowNo <= sheet.rowCount; rowNo += 1) {
    const values: Record<string, string> = {};
    mapping.forEach((key, index) => { values[key] = text(sheet.getRow(rowNo).getCell(index).value); });
    // 「是否为固定资产」整列预填了「否」，不能拿它当"这行有人填"的证据：
    // 否则 800 行模板会变成 799 条待导入、每条都报"名称必填"。
    if (Object.entries(values).some(([key, value]) => key !== 'is_fixed_asset' && Boolean(value))) {
      rows.push({ rowNo, values });
    }
  }
  if (!rows.length) throw AppError.badRequest('没有可识别的数据行（第 2 行起为空）');
  return rows;
}

/** 由分类编码定位到节点：支持「1020104 内六角沉头螺钉」「1020104」「内六角沉头螺钉」三种写法 */
function resolveCategoryForImport(categories: ReturnType<typeof listCategoryTree>, raw: string) {
  const value = raw.trim();
  if (!value) return { node: undefined, reason: '未填物料分类' } as const;
  const byCode = categories.find((c) => c.node_code === value);
  if (byCode) return { node: byCode } as const;

  const token = value.split(/[\s　]+/)[0];
  const byToken = categories.find((c) => c.node_code === token);
  if (byToken) return { node: byToken } as const;

  const byName = categories.filter((c) => c.node_name === value || c.node_name === token);
  if (byName.length === 1) return { node: byName[0] } as const;
  if (byName.length > 1) {
    return { node: undefined, reason: `分类名「${value}」对应 ${byName.length} 个节点（${byName.map((c) => c.node_code).join('、')}），请改用「编码 名称」写法` } as const;
  }
  return { node: undefined, reason: `分类「${value}」在分类树里找不到。请从模板下拉中选择；找不到合适的分类请联系管理员补充` } as const;
}

export function previewResearchRows(db: Db, rawRows: Row[]) {
  const categories = listCategoryTree(db);
  const unitItems = getDictItems(db, 'UOM');
  const seen = new Set<string>();

  const rows = rawRows.map((row) => {
    const v = row.values;
    const errors: string[] = [];

    const name = text(v.name);
    const spec = text(v.spec);
    if (!name) errors.push('物料名称必填');
    if (!spec) errors.push('规格型号必填');

    const resolved = resolveCategoryForImport(categories, text(v.categoryText));
    if (!resolved.node) errors.push(resolved.reason ?? '分类无法解析');
    const node = resolved.node;

    const categoryReason = node ? categoryUnusableReason(node) : null;
    if (categoryReason) errors.push(categoryReason);

    // 财务大类：只认「根节点编码本身是一位 1–9」，不做"取首位"的猜测。
    // 分类本身不可用时（占位/非末级）就**不再报财务大类**：那一条是分类问题的连带结果，
    // 一起报会让人以为要改两处，实际改好分类就自动消失。
    let prefix = '';
    if (node && !categoryReason) {
      const rootCode = node.level_path.split('.')[0];
      const root = categories.find((c) => c.node_code === rootCode && c.parent_id === null);
      if (!root) errors.push(`分类「${node.node_code}」的根节点找不到，无法确定财务大类`);
      else if (!/^[1-9]$/.test(root.node_code)) {
        errors.push(
          `分类根节点「${root.node_code} ${root.node_name}」的财务大类尚未确定：`
          + '编码首位不能直接当财务大类（如 10 半成品 首位是 1，并不等于生产类物料）。'
          + '请先由管理员确认该分类归属哪个财务大类，再导入这一类物料',
        );
      } else {
        prefix = root.node_code;
      }
    }

    const supplyText = text(v.supplyText);
    const supplyHit = SUPPLY_MAP[supplyText];
    if (!supplyText) errors.push('供应属性必填');
    else if (!supplyHit) errors.push(`供应属性「${supplyText}」不认识。可用：${Object.keys(SUPPLY_MAP).join('、')}`);

    // 单位与资产：与台账导入、申请单、变更单同一个归一器（7 项口径、资产三态、资产+属性冲突）。
    // 旧实现只查 29 项字典：新口径的 tao/zu/sqm 反而查不到，而任意字典写法又能过。
    const unitText = text(v.unitText);
    if (!unitText) errors.push('基本单位必填');
    const assetColumnPresent = 'is_fixed_asset' in v;
    const normalized = normalizeImportRow({
      unit: unitText,
      sup_type: supplyHit?.sup ?? '',
      asset_raw: text(v.is_fixed_asset),
      asset_column_present: assetColumnPresent,
      name,
      line_label: `第${row.rowNo}行`,
    });
    errors.push(...normalized.errors);
    const unitHit = normalized.unit ? { item_code: normalized.unit, item_name: normalized.unit } : undefined;

    const keyPartText = text(v.keyPart);
    let level = '';
    if (keyPartText === '是') level = 'A';
    else if (keyPartText === '否') level = 'C';
    else errors.push('是否关键件只能填「是」或「否」');

    // 物料类型：按分类名 + 物料名推导；推不出就走定制件，并在预览里标出来
    const haystack = `${node?.node_name ?? ''} ${name}`;
    const typeRule = MAT_TYPE_RULES.find(([pattern]) => pattern.test(haystack));
    const type = typeRule ? typeRule[1] : 'CUSTOM';

    const values: Record<string, string> = {
      name, spec,
      category: node ? String(node.id) : '',
      prefix, type, level,
      supplyType: supplyHit?.sup ?? '',
      property: supplyHit?.prop ?? '',
      unit: unitHit?.item_code ?? '',
      ...(normalized.is_fixed_asset === undefined
        ? {}
        : { is_fixed_asset: normalized.is_fixed_asset === 1 ? '是' : '否' }),
      drawingNo: text(v.drawingNo), drawingVer: text(v.drawingVer),
      brand: text(v.brand), legacyCode: text(v.legacyCode),
    };

    const signature = JSON.stringify([type, normalize(name), normalize(spec)]);
    if (seen.has(signature)) errors.push('文件内同名同规格重复');
    seen.add(signature);
    const duplicate = name && spec ? checkDuplicate(db, type, name, spec).result === 'block' : false;

    return {
      rowNo: row.rowNo,
      values,
      errors,
      duplicate,
      assetMissing: normalized.assetMissing,
      is_fixed_asset: normalized.is_fixed_asset,
      // 推导回显：提交前能看见"我填的分类被理解成了哪个财务大类/类型"
      derived: {
        categoryLabel: node ? `${node.node_code} ${node.node_name}` : '',
        financialCategory: prefix,
        materialType: type,
        typeGuessed: !typeRule,
        controlLevel: level,
        unit: unitDisplayName(unitHit?.item_code),
      },
    };
  });

  const assetGap = summarizeAssetGap(rows);
  return {
    rows,
    asset_column_present: rawRows.some((row) => 'is_fixed_asset' in row.values),
    asset: { missing_rows: assetGap.lines, needs_confirm: assetGap.needsConfirm },
    summary: {
      total: rows.length,
      importable: rows.filter((r) => !r.errors.length).length,
      invalid: rows.filter((r) => r.errors.length).length,
      duplicate: rows.filter((r) => !r.errors.length && r.duplicate).length,
      asset_missing: assetGap.count,
    },
  };
}
