 
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Info } from 'lucide-react';
import { Badge, Button, Field, Modal, Textarea } from '../../components/ui';
import { clearDraft, draftKey, readDraft, writeDraft } from '../../components/formDraft';
import type {
  MaterialPayload,
  PendingBatch,
  PreviewResult,
  V2BatchResult,
  V2Options,
} from './types';
import { basisOf, basisState, describeError, fieldErrorsOf, outcomeOf, newKey, previewApi, v2Api, writePending, type PendingScope } from './api';
import { resolveCategoryInput } from './category-input';
import { readFirstSheet, tableToTsv, XlsxStructureError } from './xlsx';
import { download } from '../../api';
import {
  erpCategoryOf, isMeaningfulValues, resolveSupplyForImport, resolveUnitForImport,
} from './template-map';

const MAX_ROWS = 100;
const DEFAULT_HEADER = '名称\t规格型号\t工程类型\t技术分类\t单位\t供应\t参考单价\tABC（人工）\t图号\t备注';

export type ParsedRow = {
  lineNo: number;
  payload: MaterialPayload;
  raw: Record<string, string>;
  errors: string[];
  /** 归一说明（例如「外协」按委外处理），不算错误 */
  notes?: string[];
  /** 需要用户在预览里按行补选的字段（ERP 分类编码、客供件等没有唯一映射的值） */
  pending?: {
    category?: { raw: string; erp: { code: string; name: string } | null };
    supply?: { raw: string };
  };
  preview?: PreviewResult;
  previewState: 'idle' | 'checking' | 'ok' | 'error' | 'duplicate';
};

const HEADER_ALIASES: Record<string, keyof RowFields> = {
  名称: 'name', 物料名称: 'name', name: 'name',
  规格: 'spec', 规格型号: 'spec', spec: 'spec',
  工程类型: 'engineeringType', 类型: 'engineeringType', engineeringtype: 'engineeringType',
  财务类别: 'financialCategory', '财务类别（人工）': 'financialCategory', 财务类别编码: 'financialCategory',
  技术分类: 'category', 分类: 'category', 物料分类: 'category', category: 'category',
  单位: 'unit', 基本单位: 'unit', unit: 'unit',
  供应: 'supply', 供应能力: 'supply', 供应属性: 'supply', supply: 'supply',
  单价: 'price', 参考单价: 'price', price: 'price',
  图号: 'drawingNo', drawingno: 'drawingNo',
  图号版本: 'drawingVersion', 图号版次: 'drawingVersion', drawingversion: 'drawingVersion',
  品牌: 'brand', 供应商: 'brand', '品牌/供应商': 'brand', '品牌 / 供应商': 'brand', brand: 'brand',
  旧物料编码: 'legacyCode', 旧编码: 'legacyCode', legacycode: 'legacyCode',
  备注: 'remark', remark: 'remark',
  是否关键件: 'keyPart', 关键件: 'keyPart', keypart: 'keyPart',
  abc细类: 'legacyAbcClass', 'abc 细类': 'legacyAbcClass', 分级细类: 'legacyAbcClass', abcclass: 'legacyAbcClass',
  abc: 'manualAbc', 'abc（人工）': 'manualAbc', 'abc人工': 'manualAbc', 人工abc: 'manualAbc', manualabc: 'manualAbc',
  是否为固定资产: 'fixedAsset', 是否固定资产: 'fixedAsset', fixedasset: 'fixedAsset',
};

/** 模板表头带 `*` 与多余空格：去掉星号、压缩空白后再查别名（不折叠中英文）。 */
function normalizeHeader(cell: string): string {
  return String(cell ?? '').replace(/\*/g, '').replace(/\s+/g, ' ').trim();
}

type RowFields = {
  name: string; spec: string; engineeringType: string; category: string;
  unit: string; supply: string; price: string; drawingNo: string; remark: string;
  drawingVersion: string; brand: string; legacyCode: string;
  keyPart: string; fixedAsset: string;
  legacyAbcClass: string; manualAbc: string; financialCategory: string;
};

function splitCells(line: string): string[] {
  return line.split('\t').map((cell) => cell.trim());
}

/** 表头 → 字段；找不到就返回错误（粘贴与选文件共用同一套判定） */
export function mapHeaderRow(headerCells: string[]): { mapping: Array<keyof RowFields>; error: string | null } {
  const mapping: Array<keyof RowFields> = [];
  for (const cell of headerCells) {
    const normalized = normalizeHeader(cell);
    const key = HEADER_ALIASES[normalized] ?? HEADER_ALIASES[normalized.toLowerCase()];
    if (!key) {
      return {
        mapping: [],
        error: `无法识别的列名「${cell}」。本入口支持 PLM 物料导入模板 v1.1（11 列）、绿色工具 v1.2（11 列，单位写「个（pcs）」）、v1.3.1（12 列）及带旧 ABC 列的候选模板；ERP-R3 的 10 列台账不是本入口格式。`,
      };
    }
    mapping.push(key);
  }
  if (!mapping.includes('name') || !mapping.includes('spec')) {
    return { mapping: [], error: '表头必须包含「物料名称 / 名称」与「规格型号 / 规格」。' };
  }
  return { mapping, error: null };
}

/** 一行的解析结果：错误、说明、载荷，以及"需要用户按行选"的字段 */
export type RowResolution = {
  errors: string[];
  notes: string[];
  payload: MaterialPayload;
  pending?: {
    category?: { raw: string; erp: { code: string; name: string } | null };
    supply?: { raw: string };
  };
};

type RowOverrides = { categoryPath?: string; supplyValue?: string };

/**
 * 解析一行（唯一入口，粘贴 / 选文件 / 用户在下拉里补选都走这里）。
 *
 * `overrides` 用于"用户在预览里按行选了分类/供应"之后重算：原值仍在 `fields` 里保留，
 * 只是这一次用用户选的合法值去解析，所以不会因为重算而丢掉原始信息。
 */
export function resolveRow(fields: RowFields, options: V2Options, overrides: RowOverrides = {}): RowResolution {
  const errors: string[] = [];
  const notes: string[] = [];
  const pending: NonNullable<RowResolution['pending']> = {};

  if (!fields.name) errors.push('缺少名称');
  if (!fields.spec) errors.push('缺少规格型号');

  // 本入口不支持的列：明确拒绝，不静默丢业务字段
  const asset = fields.fixedAsset.trim();
  if (['是', '1', 'true', 'TRUE'].includes(asset)) errors.push('本入口只建非固定资产（否）；设备类请单建或走台账');
  else if (asset && !['否', '0', 'false', 'FALSE'].includes(asset)) errors.push(`无法识别「是否为固定资产」：${fields.fixedAsset}`);
  /**
   * 第 10 轮：旧模板的「关键件=是」不再拒批，按人工 A 表达（与单建人工选 A 同一条规则）。
   * 只是 ABC 输入，不伪造新模型没有的关键件字段。
   */
  let manualAbc: string | null = null;
  const keyPart = fields.keyPart.trim();
  if (['是', '1', 'true', 'TRUE'].includes(keyPart)) {
    manualAbc = 'A';
    notes.push('关键件=是 → 按 A 管理（旧模板口径）');
  } else if (keyPart && !['否', '0', 'false', 'FALSE'].includes(keyPart)) errors.push(`无法识别「是否关键件」：${fields.keyPart}`);
  const manualAbcText = fields.manualAbc.trim().toUpperCase();
  if (manualAbcText) {
    if (!['A', 'B', 'C'].includes(manualAbcText)) errors.push(`无法识别「ABC（人工）」：${fields.manualAbc}`); 
    else if (manualAbc && manualAbc !== manualAbcText) errors.push(`关键件=是（按 A）与人工选择 ${manualAbcText} 冲突，请只保留一种表达`);
    else manualAbc = manualAbcText;
  }

  let type = fields.engineeringType
    ? options.engineeringTypes.find((item) => item.id === fields.engineeringType || item.name === fields.engineeringType || item.code === fields.engineeringType)
    : undefined;
  if (fields.engineeringType && !type) errors.push(`未知工程类型「${fields.engineeringType}」`);

   
  let financialCategoryOverride: number | null = null;
  const financialCategoryText = fields.financialCategory.trim();
  if (financialCategoryText) {
    const match = financialCategoryText.match(/^([0-9]{1,2})(?:\s*类.*)?$/);
    const category = match ? Number(match[1]) : NaN;
    if (!Number.isInteger(category)) {
      errors.push(`无法识别「财务类别」：${fields.financialCategory}；请填 2 或 5 这类明确编码`);
    } else if (!type) {
      errors.push('填写财务类别时必须同时给出工程类型');
    } else if (!type.allowedFinancialCategories.includes(category)) {
      errors.push(`工程类型「${type.name}」不允许财务类别 ${category}`);
    } else {
      financialCategoryOverride = category;
      notes.push(`财务类别按明确输入取 ${category} 类（不按名称猜测）`);
    }
  }
  const effectiveFinancialCategory = financialCategoryOverride ?? type?.defaultFinancialCategory ?? null;

  let categoryNodeId: string | null = null;
  const categoryInput = overrides.categoryPath ?? fields.category;
  if (categoryInput) {
    const erp = erpCategoryOf(categoryInput);
    if (erp && !overrides.categoryPath) {
      // ERP 七位码：两套分类树不同源（category-map.json 为空且明确禁止按名称猜），不自动转换
      pending.category = { raw: categoryInput, erp };
      errors.push(
        `「${categoryInput}」是 ERP 分类编码，本库分类是另一套树，不能自动转换；请在右侧选择本库末级分类（原值已保留）`,
      );
    } else {
      // 模板没有工程类型列：先不带类型筛选解析分类，再用分类绑定的类型补齐（唯一才补）
      const resolved = resolveCategoryInput(categoryInput, options.categoryLeaves, type?.id ?? '');
      if (!resolved.ok) {
        errors.push(resolved.message);
        if (resolved.candidates.length && resolved.kind !== 'not_found') errors.push(`候选：${resolved.candidates.join(' ／ ')}`);
        if (resolved.kind === 'not_found') pending.category = { raw: categoryInput, erp: null };
      } else {
        categoryNodeId = resolved.node.nodeId;
        if (overrides.categoryPath && categoryInput !== fields.category) {
          notes.push(`分类按选择取「${resolved.node.path}」；原值「${fields.category}」保留未改`);
        }
        if (!type) {
          const ids = resolved.node.engineeringTypeIds;
          if (ids.length === 1) {
            type = options.engineeringTypes.find((item) => item.id === ids[0]);
            if (!type) errors.push(`分类绑定的工程类型「${ids[0]}」不在当前规则里`);
          } else if (ids.length > 1) {
            errors.push(`该分类对应 ${ids.length} 个工程类型，请补「工程类型」列`);
          } else {
            errors.push('该分类没有绑定工程类型，请补「工程类型」列');
          }
        }
      }
    }
  } else if (type) {
    const typeId = type.id;
    const candidates = options.categoryLeaves.filter((leaf) => leaf.engineeringTypeIds.includes(typeId));
    if (candidates.length === 1) categoryNodeId = candidates[0]!.nodeId;
    else if (candidates.length > 1) errors.push(`该类型有 ${candidates.length} 个末级分类，请填写「物料分类」`);
    else errors.push('该工程类型没有可用末级分类，请检查规则');
  } else {
    errors.push('缺少工程类型与技术分类');
  }

  // 单位：兼容「个（pcs）」与旧写法（件/台→个、m2→sqm 属已确认别名）
  let unitCode: string | null = null;
  if (!fields.unit) errors.push('缺少单位');
  else {
    const unit = resolveUnitForImport(fields.unit, options.units);
    if (unit.ok) {
      unitCode = unit.code;
      if (unit.note) notes.push(unit.note);
    } else {
      errors.push(unit.message);
    }
  }

  const rule = type
    ? (options.supplyRules.byCategory[String(effectiveFinancialCategory)]
      ?? { allowed: options.supplyRules.defaultAllowed, convert: {} })
    : { allowed: options.supplyRules.defaultAllowed, convert: {} };
  // 供应：先按模板名词（自制件/外购件/外协件）归一，再按该类型允许值校验；客供件无对应值→按行选
  let supplyValue: string | null = null;
  if (!fields.supply) {
    errors.push('缺少供应属性');
  } else if (overrides.supplyValue) {
    supplyValue = overrides.supplyValue;
    notes.push(`供应按选择取「${overrides.supplyValue}」；原值「${fields.supply}」保留未改`);
  } else {
    const supply = resolveSupplyForImport(fields.supply, rule);
    if (supply.ok) {
      supplyValue = supply.value;
      if (supply.note) notes.push(supply.note);
    } else if (supply.kind === 'unmapped') {
      pending.supply = { raw: fields.supply };
      errors.push(supply.message);
    } else {
      errors.push(supply.message);
    }
  }

  /**
   * 旧候选模板里的「ABC 细类」已知但已停用。兼容读取该列，绝不把机械臂、
   * 主控制器、耗材或工具等历史示例静默当成批准默认；必须明确提示且不写入载荷。
   */
  const legacyAbcClassText = fields.legacyAbcClass.trim();
  if (legacyAbcClassText) {
    notes.push(`旧「ABC 细类」列值「${legacyAbcClassText}」已停用，未生效；请改用 ABC（人工）或按当前财务类别默认`);
  }

  return {
    errors,
    notes,
    pending: Object.keys(pending).length ? pending : undefined,
    payload: {
      name: fields.name,
      spec: fields.spec,
      engineeringTypeId: type?.id ?? fields.engineeringType,
      categoryNodeId,
      unit: unitCode ?? (fields.unit || null),
      supply: supplyValue ?? (fields.supply || null),
      financialCategoryOverride,
      priceText: fields.price || null,
      manualAbc,
      optional: {
        drawingNo: fields.drawingNo || null,
        drawingVersion: fields.drawingVersion || null,
        brand: fields.brand || null,
        legacyCode: fields.legacyCode || null,
        remark: fields.remark || null,
      },
    },
  };
}

export function parseTable(text: string, options: V2Options): { rows: ParsedRow[]; error: string | null } {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length === 0) return { rows: [], error: '表格是空的：至少需要表头 + 一行数据。列之间用 Tab 分隔（从 Excel 直接复制即可）。' };
  const headerCells = splitCells(lines[0]!);
  const { mapping, error: headerError } = mapHeaderRow(headerCells);
  if (headerError) return { rows: [], error: headerError };
  // 只有表头（模板里那些只填了默认「否」的空行会被过滤掉）→ 说"没有有效数据行"，别说成"缺表头"
  if (lines.length < 2) return { rows: [], error: '表头后没有有效数据行（只填了默认「否」的空行已跳过）。' };

  const rows: ParsedRow[] = [];
  for (let index = 1; index < lines.length; index += 1) {
    const cells = splitCells(lines[index]!);
    const raw: Record<string, string> = {
      name: '', spec: '', engineeringType: '', category: '', unit: '', supply: '', price: '',
      drawingNo: '', remark: '', drawingVersion: '', brand: '', legacyCode: '', keyPart: '', fixedAsset: '',
      legacyAbcClass: '', manualAbc: '', financialCategory: '',
    };
    mapping.forEach((key, column) => { raw[key] = cells[column] ?? ''; });
    const fields = raw as unknown as RowFields;
    // 模板预填了 800 行「是否为固定资产=否」；只有默认值、没有业务字段的行不算数据行
    if (!isMeaningfulValues(raw)) continue;

    const resolved = resolveRow(fields, options);
    rows.push({
      lineNo: index,
      raw: raw as Record<string, string>,
      errors: resolved.errors,
      notes: resolved.notes,
      pending: resolved.pending,
      previewState: 'idle',
      payload: resolved.payload,
    });
  }
  if (rows.length === 0) return { rows: [], error: '表头后没有有效数据行（只填了默认「否」的空行已跳过）。' };
  if (rows.length > MAX_ROWS) {
    return { rows: [], error: `有效数据 ${rows.length} 行，超过单批 ${MAX_ROWS} 行。请分批提交（只填了默认值的空行不计）。` };
  }
  return { rows, error: null };
}

export default function BatchCreateDialog({
  options, pending, scope, onPendingChange, onClose, onSubmitted,
}: {
  options: V2Options;
  pending?: PendingBatch | null;
  scope: PendingScope | null;
  onPendingChange: (work: PendingBatch | null) => void;
  onClose: () => void;
  onSubmitted: (result: V2BatchResult) => void;
}) {
  const batchDraftStorageKey = draftKey('plm.draft.batchCreate.v1', scope?.userId, scope?.dataScope);
  const [text, setText] = useState(() => (pending ? DEFAULT_HEADER : readDraft<string>(batchDraftStorageKey) ?? DEFAULT_HEADER));
  const [rows, setRows] = useState<ParsedRow[]>(() => (pending ? pending.lines.map((line) => ({
    lineNo: line.lineNo,
    payload: line.payload,
    raw: {} as Record<string, string>,
    errors: [],
    previewState: 'idle' as const,
  })) : []));
  const [parseError, setParseError] = useState<string | null>(null);
  const [previewUnavailable, setPreviewUnavailable] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<unknown>(null);
  const [rowErrors, setRowErrors] = useState<Record<number, string>>({});
  const [result, setResult] = useState<V2BatchResult | null>(null);
  const [unknownOutcome, setUnknownOutcome] = useState(false);
  /** 恢复模式：整批内容锁定，只能原键原样重试 */
  const [recovering, setRecovering] = useState(Boolean(pending));
  const [discardAsk, setDiscardAsk] = useState(false);
  const [storeWarning, setStoreWarning] = useState<string | null>(null);
  const currentBasis = useMemo(() => basisOf(options), [options]);
  const basisStatus = pending ? basisState(pending.basis, currentBasis) : 'same';
  const [checkResult, setCheckResult] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const busyRef = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [readingFile, setReadingFile] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileNotice, setFileNotice] = useState<string | null>(null);

  const signature = useMemo(() => JSON.stringify(rows.map((row) => row.payload)), [rows]);
  const batchKey = useMemo(() => {
    if (pending && JSON.stringify(pending.lines.map((line) => line.payload)) === signature) return pending.batchKey;
    return newKey('bat');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, pending]);

  /** 按原值分组：同一份 ERP 分类/客供件通常整列相同，选一次就够，不必逐行点 */
  const pendingCategoryGroups = useMemo(() => {
    const map = new Map<string, { raw: string; erp: { code: string; name: string } | null; lines: number[] }>();
    for (const row of rows) {
      const item = row.pending?.category;
      if (!item) continue;
      const group = map.get(item.raw) ?? { raw: item.raw, erp: item.erp, lines: [] };
      group.lines.push(row.lineNo);
      map.set(item.raw, group);
    }
    return [...map.values()];
  }, [rows]);
  const pendingSupplyGroups = useMemo(() => {
    const map = new Map<string, { raw: string; lines: number[] }>();
    for (const row of rows) {
      const item = row.pending?.supply;
      if (!item) continue;
      const group = map.get(item.raw) ?? { raw: item.raw, lines: [] };
      group.lines.push(row.lineNo);
      map.set(item.raw, group);
    }
    return [...map.values()];
  }, [rows]);
  const needsPick = pendingCategoryGroups.length + pendingSupplyGroups.length > 0;

  /** 该行可选的本库末级分类（按行内已定工程类型优先过滤，避免选出不匹配的组合） */
  function leavesForRow(row: ParsedRow) {
    const typeId = row.payload.engineeringTypeId;
    const bound = typeId ? options.categoryLeaves.filter((leaf) => leaf.engineeringTypeIds.includes(typeId)) : [];
    return bound.length ? bound : options.categoryLeaves;
  }

  /** 用户按行/按组补选分类：原值保留，用所选路径重算这一行 */
  function applyCategory(lineNos: number[], path: string) {
    const next = rows.map((row) => {
      if (!lineNos.includes(row.lineNo)) return row;
      const resolved = resolveRow(row.raw as unknown as RowFields, options, { categoryPath: path });
      return {
        ...row,
        payload: resolved.payload,
        errors: resolved.errors,
        notes: resolved.notes,
        pending: resolved.pending,
        preview: undefined,
        previewState: 'idle' as const,
      };
    });
    setRows(next);
    setRowErrors((current) => {
      const copy = { ...current };
      for (const lineNo of lineNos) delete copy[lineNo];
      return copy;
    });
    void runPreview(next.filter((row) => lineNos.includes(row.lineNo) && row.errors.length === 0));
  }

  /** 用户补选供应属性 */
  function applySupply(lineNos: number[], value: string) {
    const next = rows.map((row) => {
      if (!lineNos.includes(row.lineNo)) return row;
      const resolved = resolveRow(row.raw as unknown as RowFields, options, { supplyValue: value });
      return {
        ...row,
        payload: resolved.payload,
        errors: resolved.errors,
        notes: resolved.notes,
        pending: resolved.pending,
        preview: undefined,
        previewState: 'idle' as const,
      };
    });
    setRows(next);
    void runPreview(next.filter((row) => lineNos.includes(row.lineNo) && row.errors.length === 0));
  }

  /** 下载空白模板：按当前登录看到的字典现生成，不预置固定文件 */
  async function downloadTemplate() {
    try {
      await download('/md/v2/options?format=import-template','物料导入模板.xlsx');
      setFileNotice('已下载当前物料库的批量新建模板。');
    } catch(error){setFileError(error instanceof Error?error.message:'模板下载失败');}
  }

  /**
   * 恢复模式下**查重命中不算错**：那次命中的很可能就是"上一次已经写入的那一批"。
   * 只有原样重试（同 batchKey + 行键）能把它们认回来；此时另建才该被拦。
   */
  const duplicateRows = rows.filter((row) => row.previewState === 'duplicate');
  const invalidRows = rows.filter((row) => row.errors.length > 0
    || row.previewState === 'error'
    || (row.previewState === 'duplicate' && !recovering));
  const allPreviewed = rows.length > 0 && rows.every((row) => row.previewState === 'ok' || row.previewState === 'duplicate' || row.previewState === 'error');
  const canSubmit = options.readiness.write.ready
    && rows.length > 0
    && invalidRows.length === 0
    && (previewUnavailable || (allPreviewed && rows.every((row) => row.previewState === 'ok' || (recovering && row.previewState === 'duplicate'))))
    && !submitting
    && !result;

  /** 恢复模式且结果未确认：整批内容锁定 */
  const locked = recovering && !result;

  function doParse() {
    const parsed = parseTable(text, options);
    setParseError(parsed.error);
    if (parsed.error) return;
    setRows(parsed.rows);
    setSubmitError(null);
    setRowErrors({});
    setResult(null);
  }

  /**
   * 直接选 .xlsx：只做“读单元格 → 转 TSV → 走现有 parseTable/预览/提交”。
   * 不新建导入通道，也不在服务端加解析接口；业务字段与粘贴完全同一套规则。
   *
   * 两个容易踩的点都在这里处理：
   *  1. 结构损坏的文件必须先被识别成"损坏"，不能落成"行数超限"（模板常预填 800 行）；
   *  2. 行数只数**有效数据行**（有名称/规格/分类/单位/供应/工程类型之一），
   *     只填了默认「否」的空行不计。
   */
  async function loadFile(file: File) {
    if (!/\.xlsx$/i.test(file.name)) {
      setFileError('只支持 .xlsx（旧 .xls 请在 Excel 中另存为 .xlsx，ERP-R3 台账不是本入口格式）');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setFileError('文件超过 5 MB：请只保留需要导入的行，或分批提交');
      return;
    }
    setReadingFile(true);
    setFileError(null);
    setFileNotice(null);
    try {
      const table = await readFirstSheet(await file.arrayBuffer());
      const headerIndex = table.rows.findIndex((row) => row.some((cell) => /物料名称|^名称$/.test(normalizeHeader(cell))));
      if (headerIndex < 0) throw new Error('前 20 行里找不到表头「物料名称」（请用 PLM 物料导入模板 v1.1 / v1.2 / v1.3.1）');
      const header = table.rows[headerIndex]!.map((cell) => normalizeHeader(cell));
      while (header.length && !header[header.length - 1]) header.pop();
      const width = header.length;
      const { mapping, error: headerError } = mapHeaderRow(header);
      if (headerError) throw new Error(headerError);

      const all: string[][] = [];
      let skipped = 0;
      for (let i = headerIndex + 1; i < table.rows.length; i += 1) {
        const cells = Array.from({ length: width }, (_, j) => table.rows[i]![j] ?? '');
        if (!cells.some((cell) => cell.trim())) continue;
        const values: Record<string, string> = {};
        mapping.forEach((key, column) => { values[key] = cells[column] ?? ''; });
        if (!isMeaningfulValues(values)) { skipped += 1; continue; }
        all.push(cells);
      }
      if (all.length === 0) throw new Error('表头后没有有效数据行（只填了默认「否」的空行已跳过）');
      if (all.length > MAX_ROWS) {
        throw new Error(`有效数据 ${all.length} 行，超过单批 ${MAX_ROWS} 行；请分批提交（只填了默认值的空行不计）`);
      }
      const tsv = tableToTsv([header, ...all]);
      setText(tsv);
      const parsed = parseTable(tsv, options);
      setParseError(parsed.error);
      setSubmitError(null);
      setRowErrors({});
      setResult(null);
      if (parsed.error) { setRows([]); return; }
      setRows(parsed.rows);
      const pendingCount = parsed.rows.filter((row) => row.pending?.category || row.pending?.supply).length;
      setFileNotice(
        `已读取「${file.name}」：表头 ${width} 列，有效数据 ${parsed.rows.length} 行`
        + `${skipped ? `（已跳过 ${skipped} 行只填默认值的空行）` : ''}`
        + `${pendingCount ? `；其中 ${pendingCount} 行需要你补选分类/供应后才会通过` : ''}。`,
      );
      await runPreview(parsed.rows);
    } catch (error) {
      setRows([]);
      if (error instanceof XlsxStructureError) {
        setFileError(error.message);
      } else {
        setFileError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setReadingFile(false);
    }
  }

  async function runPreview(inputRows: ParsedRow[] = rows) {
    if (busyRef.current || inputRows.length === 0) return;
    const base = options.context.ruleset && options.context.classification.snapshot;
    if (!base) { setPreviewUnavailable(true); return; }
    busyRef.current = true;
    setPreviewing(true);
    setPreviewUnavailable(false);
    // 只把**传进来的这些行**置为"校验中"，其余行原样保留：
    // 补选分类/供应时只重跑受影响的行，不能把别的行丢掉。
    const targets = new Set(inputRows.map((row) => row.lineNo));
    setRows((current) => current.map((row) => {
      if (!targets.has(row.lineNo)) return row;
      return row.errors.length ? row : { ...row, previewState: 'checking' };
    }));
    const queue = [...inputRows];
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length) {
        const row = queue.shift();
        if (!row || row.errors.length) continue;
        try {
          const preview = await previewApi.preview(row.payload, {
            rulesetVersion: options.context.ruleset!.version,
            rulesetDigest: options.context.ruleset!.digest,
            categorySnapshotVersion: options.context.classification.snapshot!.version,
            categorySnapshotDigest: options.context.classification.snapshot!.digest,
          });
          const state = !preview.resolved.ok ? 'error' : preview.duplicate.status === 'exact_found' ? 'duplicate' : 'ok';
          setRows((current) => current.map((item) => item.lineNo === row.lineNo ? { ...item, preview, previewState: state } : item));
        } catch (error) {
          if ((error as { status?: number }).status === 404) {
            setPreviewUnavailable(true);
            setRows((current) => current.map((item) => item.previewState === 'checking' ? { ...item, previewState: 'idle' } : item));
            return;
          }
          setRows((current) => current.map((item) => item.lineNo === row.lineNo ? {
            ...item, previewState: 'error', preview: undefined,
          } : item));
          setRowErrors((current) => ({ ...current, [row.lineNo]: describeError(error).text }));
        }
      }
    });
    await Promise.all(workers);
    busyRef.current = false;
    setPreviewing(false);
  }

  async function submit() {
    if (busyRef.current || !canSubmit) return;    busyRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    setRowErrors({});
    setUnknownOutcome(false);
    try {
      const data = await v2Api.batch({
        batchKey,
        lines: rows.map((row) => ({
          lineNo: row.lineNo,
          operationKey: `L${row.lineNo}-${batchKey}`,
          payload: row.payload,
        })),
        expectedRuleset: options.context.ruleset
          ? { version: options.context.ruleset.version, digest: options.context.ruleset.digest }
          : undefined,
      });
      setResult(data);
      clearDraft(batchDraftStorageKey);
      writePending(scope, null);
      onPendingChange(null);
      setStoreWarning(null);
    } catch (error) {
      setSubmitError(error);
      const fields = fieldErrorsOf(error);
      const mapped: Record<number, string> = {};
      for (const [field, message] of Object.entries(fields)) {
        const hit = /^lines\[(\d+)\]/.exec(field);
        if (hit) mapped[Number(hit[1])] = message;
      }
      setRowErrors(mapped);
      if (outcomeOf(error) === 'unknown') {
        const work: PendingBatch = {
          kind: 'batch',
          batchKey,
          basis: currentBasis,
          lines: rows.map((row) => ({ lineNo: row.lineNo, operationKey: `L${row.lineNo}-${batchKey}`, payload: row.payload })),
          createdAt: new Date().toISOString(),
        };
        setUnknownOutcome(true);
        setRecovering(true);
        const saved = writePending(scope, work);
        onPendingChange(work);
        setStoreWarning(saved.ok
          ? null
          : `${saved.reason ?? '浏览器本地存储不可用'}：这条记录只保留在当前页面，请**不要刷新或关闭**，直接点「原样重试」。`);
      } else {
        setUnknownOutcome(false);
        setRecovering(false);
        setStoreWarning(null);
        writePending(scope, null);
        onPendingChange(null);
      }
    } finally {
      busyRef.current = false;
      setSubmitting(false);
    }
  }

  const previewHint = previewUnavailable
    ? '服务端预览未启用：可直接提交，由服务端逐行校验；失败时整批不写入。'
    : allPreviewed ? '逐行预览已完成。' : '提交前请先逐行预览；有错误的行不能提交。';

  /** 恢复模式进来先自动逐行预览（预览不改批次键），把重试压到一次点击 */
  const autoPreviewedRef = useRef(false);
  useEffect(() => {
    if (!recovering || result || autoPreviewedRef.current) return;
    autoPreviewedRef.current = true;
    void runPreview();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recovering]);

  useEffect(() => {
    if (pending || result || recovering) return;
    writeDraft(batchDraftStorageKey, text);
  }, [batchDraftStorageKey, text, pending, result, recovering]);

  return <Modal
    open
    wide
    closeOnMask={false}
    onClose={() => { if (submitting) return; if (result) onSubmitted(result); else onClose(); }}
    title="批量新建草稿"
    description="直接选择 .xlsx（PLM 导入模板 v1.1 / 绿色工具 v1.2 / v1.3.1）或粘贴 Tab 分隔表格；一次提交整批写入，任一行失败则整批不写入。分类/供应这类没有唯一对应值的，在预览里按行补选即可。"
    footer={result ? <>
      <Button variant="secondary" onClick={() => onSubmitted(result)}>关闭</Button>
      <Button onClick={() => onSubmitted(result)}>在列表中查看</Button>
    </> : <>
      <Button variant="secondary" onClick={() => { if (!locked) clearDraft(batchDraftStorageKey); onClose(); }} disabled={submitting}>{locked ? '退出（保留记录）' : '取消'}</Button>
      {!locked && <Button variant="secondary" onClick={() => void runPreview()} loading={previewing} disabled={submitting || rows.length === 0}>逐行预览</Button>}
      <Button onClick={() => void submit()} loading={submitting} disabled={!canSubmit || (locked && basisStatus !== 'same')}
        title={locked && basisStatus !== 'same' ? '规则/分类已变化：请先核对，再按当前规则重新提交' : canSubmit ? undefined : '先把表格解析并逐行预览通过'}>
        {locked ? `原样重试（${rows.length} 行）` : `一次提交（${rows.length} 行）`}
      </Button>
    </>}
  >
    {locked && <div className="ml2-recover-note" role="alert">
      <b>上一次批量提交结果未知，整批内容已锁定。</b>
      <span>只能用原批次键与行键「原样重试」：若上次其实已写入，服务端会返回同一批结果，不会重复建。结果确认前不能改表格；也可以先退出，记录会保留。</span>
      {storeWarning && <span className="ml2-error-text">{storeWarning}</span>}
      {basisStatus !== 'same' && <div className="ml2-unknown">
        <b>{basisStatus === 'missing' ? '这条批次记录来自旧版本，没有保存提交依据。' : '规则或分类在提交之后更新了。'}</b>
        <span>不能直接重发整批：同一批内容可能落到不同分类节点上。请先核对服务端有没有结果；确认没有后，再按当前规则重新预览并作为<b>新批次</b>发起。</span>
        <span className="ml2-recover-actions">
          <Button size="sm" variant="secondary" loading={checking} onClick={async () => {
            setChecking(true);
            try {
              const status = await v2Api.requestStatus({ kind: 'batch', requestId: batchKey });
              setCheckResult(status.state === 'completed'
                ? `服务端已有结果：${status.materials.map((item) => item.plmNo).join('、')}`
                : status.state === 'completed_hidden'
                  ? '服务端已有结果，但当前账号已无权查看。'
                  : status.state === 'pending'
                    ? '服务端仍在处理中，请稍后再核对。'
                    : '服务端查不到这条批次记录。这不代表整批没有创建，请到列表核对。');
            } catch (error) { setCheckResult(describeError(error).text); }
            finally { setChecking(false); }
          }}>核对服务端结果</Button>
          <Button size="sm" variant="secondary" onClick={() => {
            writePending(scope, null);
            onPendingChange(null);
            setRecovering(false);
            setRows([]);
            setText(DEFAULT_HEADER);
            setCheckResult(null);
          }}>按当前规则重新提交（新批次）</Button>
        </span>
        {checkResult && <span className="ml2-hint">{checkResult}</span>}
      </div>}
      {discardAsk
        ? <span className="ml2-recover-actions">
          <span className="ml2-hint">放弃后原批次键会丢失；若服务端其实已写入，需要去列表里人工核对。</span>
          <Button size="sm" variant="ghost" onClick={() => {
            writePending(scope, null);
            onPendingChange(null);
            setRecovering(false);
            setDiscardAsk(false);
            setUnknownOutcome(false);
            setSubmitError(null);
            setRows([]);
            setText(DEFAULT_HEADER);
          }}>确认放弃</Button>
          <Button size="sm" variant="ghost" onClick={() => setDiscardAsk(false)}>取消</Button>
        </span>
        : <Button size="sm" variant="ghost" onClick={() => setDiscardAsk(true)}>放弃这条记录，改为新批次…</Button>}
    </div>}

    {result ? <div className="ml2-created">
      <div className="ml2-created-head"><CheckCircle2 size={20} /><b>整批已创建</b><Badge tone="orange">草稿 · 未发布</Badge></div>
      <table className="data-table ml2-table">
        <thead><tr><th>行</th><th>永久号</th><th>名称</th><th>规格</th><th>状态</th></tr></thead>
        <tbody>{result.items.map((item) => <tr key={item.lineNo}>
          <td>{item.lineNo}</td><td className="mono">{item.plmNo}</td><td>{item.name}</td><td>{item.spec}</td><td><Badge tone="orange">草稿</Badge></td>
        </tr>)}</tbody>
      </table>
      <p className="ml2-note"><Info size={14} />创建草稿 ≠ 发布完成；正式版本号在发布后产生。</p>
    </div> : <>
      {!options.readiness.write.ready && <div className="ml2-block-note"><b>服务端写入尚未就绪，本次不能提交。</b></div>}

      <Field label="粘贴表格" hint={`首行为表头；列之间用 Tab 分隔；单批最多 ${MAX_ROWS} 行；分类可只写末级名（不重名时）`}>
        <Textarea rows={5} value={text} onChange={(event) => { setText(event.target.value); setFileNotice(null); setFileError(null); }} spellCheck={false} className="ml2-paste" disabled={locked} />
      </Field>
      <div className="ml2-batch-actions">
        <input
          ref={fileRef}
          type="file"
          accept=".xlsx"
          style={{ display: 'none' }}
          onChange={(event) => { const file = event.target.files?.[0]; if (file) void loadFile(file); event.currentTarget.value = ''; }}
        />
        <Button size="sm" variant="secondary" onClick={() => fileRef.current?.click()} loading={readingFile} disabled={locked}>选择 .xlsx</Button>
        <Button size="sm" variant="secondary" onClick={downloadTemplate} disabled={locked} title="按当前登录看到的分类/单位/供应生成，不预置固定文件">
          下载空白模板
        </Button>
        <Button size="sm" variant="secondary" onClick={doParse} disabled={locked}>解析表格</Button>
        <span className="ml2-hint">支持 v1.1（11 列）/ 绿色工具 v1.2（单位写「个（pcs）」）/ v1.3.1（12 列）</span>
      </div>
      {fileNotice && <p className="ml2-hint">{fileNotice}</p>}
      {fileError && <p className="ml2-error-text"><AlertCircle size={14} />{fileError}</p>}
      {parseError && <p className="ml2-error-text"><AlertCircle size={14} />{parseError}</p>}

      {needsPick && !locked && <div className="ml2-pick-panel" role="group" aria-label="需要补选的字段">
        <div className="ml2-pick-head">
          <b>有 {pendingCategoryGroups.reduce((n, g) => n + g.lines.length, 0) + pendingSupplyGroups.reduce((n, g) => n + g.lines.length, 0)} 行的原值在本库没有唯一对应值</b>
          <span>原值保留不动；选完这一次，这一组行会一起重算。也可以在下表逐行改。</span>
        </div>
        {pendingCategoryGroups.map((group) => <label key={`cat-${group.raw}`} className="ml2-pick-row">
          <span className="ml2-pick-label">
            分类 <b>「{group.raw}」</b>
            {group.erp ? <em className="ml2-pick-tag">ERP 编码 {group.erp.code}，本库无此编码的对应分类</em> : <em className="ml2-pick-tag">本库找不到同名末级</em>}
            <span className="ml2-hint">第 {group.lines.join('、')} 行</span>
          </span>
          <select
            defaultValue=""
            onChange={(event) => { if (event.target.value) applyCategory(group.lines, event.target.value); }}
          >
            <option value="">选择本库末级分类…</option>
            {options.categoryLeaves.map((leaf) => <option key={leaf.path} value={leaf.path}>{leaf.path}</option>)}
          </select>
        </label>)}
        {pendingSupplyGroups.map((group) => <label key={`sup-${group.raw}`} className="ml2-pick-row">
          <span className="ml2-pick-label">
            供应 <b>「{group.raw}」</b>
            <em className="ml2-pick-tag">本库只有 自制 / 外购 / 委外 / 自制+委外</em>
            <span className="ml2-hint">第 {group.lines.join('、')} 行</span>
          </span>
          <select
            defaultValue=""
            onChange={(event) => { if (event.target.value) applySupply(group.lines, event.target.value); }}
          >
            <option value="">选择该行实际口径…</option>
            {options.supplyRules.defaultAllowed.map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>)}
      </div>}

      {rows.length > 0 && <>
        <div className="ml2-batch-summary">
          <span>共 {rows.length} 行</span>
          <span>可通过 {rows.filter((row) => row.errors.length === 0 && row.previewState === 'ok').length} 行</span>
          <span>需修正 {invalidRows.length} 行</span>
          {recovering && duplicateRows.length > 0 && <span className="ml2-hint">查重命中 {duplicateRows.length} 行（可能就是上次那批，原样重试会返回同一批）</span>}
          <span className="ml2-hint">{previewHint}</span>
        </div>
        <div className="table-scroll ml2-batch-table">
          <table className="data-table">
            <thead><tr><th>行</th><th>名称</th><th>规格</th><th>类型</th><th>分类</th><th>单位/供应</th><th>ABC</th><th>校验</th></tr></thead>
            <tbody>{rows.map((row) => {
              const serverError = rowErrors[row.lineNo];
              const state = row.errors.length ? 'error' : serverError ? 'error' : row.previewState;
              return <tr key={row.lineNo} className={state === 'error' || (state === 'duplicate' && !recovering) ? 'ml2-row-invalid' : ''}>
                <td>{row.lineNo}</td>
                <td>{row.payload.name || <span className="muted">—</span>}</td>
                <td>{row.payload.spec || <span className="muted">—</span>}</td>
                <td>{options.engineeringTypes.find((type) => type.id === row.payload.engineeringTypeId)?.name ?? row.payload.engineeringTypeId ?? '—'}</td>
                <td className="ml2-cell-muted">
                  {options.categoryLeaves.find((leaf) => leaf.nodeId === row.payload.categoryNodeId)?.path ?? '—'}
                  {row.pending?.category && !locked && <select
                    className="ml2-cell-select"
                    defaultValue=""
                    aria-label={`第 ${row.lineNo} 行选择分类`}
                    onChange={(event) => { if (event.target.value) applyCategory([row.lineNo], event.target.value); }}
                  >
                    <option value="">选分类…</option>
                    {leavesForRow(row).map((leaf) => <option key={leaf.path} value={leaf.path}>{leaf.path}</option>)}
                  </select>}
                  {row.pending?.category && <span className="ml2-cell-raw">原值：{row.pending.category.raw}</span>}
                </td>
                <td className="ml2-cell-muted">
                  {[row.payload.unit, row.payload.supply].filter(Boolean).join(' / ') || '—'}
                  {row.pending?.supply && !locked && <select
                    className="ml2-cell-select"
                    defaultValue=""
                    aria-label={`第 ${row.lineNo} 行选择供应属性`}
                    onChange={(event) => { if (event.target.value) applySupply([row.lineNo], event.target.value); }}
                  >
                    <option value="">选供应…</option>
                    {options.supplyRules.defaultAllowed.map((value) => <option key={value} value={value}>{value}</option>)}
                  </select>}
                  {row.pending?.supply && <span className="ml2-cell-raw">原值：{row.pending.supply.raw}</span>}
                </td>
                <td className="ml2-cell-muted">
                  {row.preview?.resolved.ok && row.preview.resolved.normalized
                    ? <>
                      <b>{row.preview.resolved.normalized.abc.effective}</b>
                      {row.preview.resolved.normalized.abc.reason && <span className="ml2-hint" style={{ display: 'block' }}>{row.preview.resolved.normalized.abc.reason}</span>}
                    </>
                    : <span className="muted">—</span>}
                </td>
                <td>
                  {state === 'checking' && <span className="muted">校验中…</span>}
                  {state === 'ok' && <Badge tone="green">可提交</Badge>}
                  {state === 'duplicate' && (recovering
                    ? <Badge tone="orange">查重命中（可能就是上次那条）</Badge>
                    : <Badge tone="red">同名同规格</Badge>)}
                  {state === 'idle' && <span className="muted">待预览</span>}
                  {state === 'error' && <span className="ml2-error-text">{row.errors[0] ?? serverError ?? '预览未通过'}</span>}
                  {state !== 'error' && (row.notes ?? []).map((note) => <span key={note} className="ml2-hint" style={{ display: 'block' }}>{note}</span>)}
                  {state === 'error' && row.errors[1] && <span className="ml2-hint" style={{ display: 'block' }}>{row.errors[1]}</span>}
                </td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      </>}

      {submitError !== null && <div className="ml2-error" role="alert">
        <p><AlertCircle size={14} />{describeError(submitError).text}</p>
        <p className="ml2-hint">整批是一个事务：失败时不会写入任何一行，也不显示"半批成功"。</p>
        {unknownOutcome && <div className="ml2-unknown">
          <b>结果未知，整批内容已锁定。</b>
          <span>点「原样重试」会用同一批次键与行键重发；若此前已成功，服务端返回同一批结果。也可以先退出，记录会保留。</span>
          {storeWarning && <span className="ml2-error-text">{storeWarning}</span>}
        </div>}
      </div>}
    </>}
  </Modal>;
}
