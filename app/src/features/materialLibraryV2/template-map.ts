 
import { resolveUomInput } from '../../../shared/uom';
import { resolveSupplyInput, type SupplyRuleLike } from '../../../shared/material-classify/supply-input';

export type UnitResolution =
  | { ok: true; code: string; note?: string }
  | { ok: false; message: string; raw: string };

const SEP = /[（(]\s*([A-Za-z0-9²]+)\s*[）)]\s*$/;

/**
 * 单位：先认「中文（code）」与裸 code，再走已确认别名（件/台/条→pcs、m2→sqm…）。
 * 不认识就报错让用户选，绝不回退默认值。
 */
export function resolveUnitForImport(
  raw: string,
  units: Array<{ code: string; name: string }>,
): UnitResolution {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, message: '缺少基本单位', raw: text };

  const byCodeOrName = units.find(
    (unit) => unit.code.toLowerCase() === text.toLowerCase() || unit.name === text,
  );
  if (byCodeOrName) return { ok: true, code: byCodeOrName.code };

  // `个（pcs）` / `平方米(m2)` / `升 ( L )`
  const m = text.match(SEP);
  if (m) {
    const inner = m[1]!;
    const byInner = units.find((unit) => unit.code.toLowerCase() === inner.toLowerCase());
    if (byInner) return { ok: true, code: byInner.code, note: `「${text}」按括号里的编码取「${byInner.name}」` };
    const aliasOfInner = resolveUomInput(inner);
    if (aliasOfInner.ok) {
      return { ok: true, code: aliasOfInner.code, note: `「${text}」按括号里的编码归为「${aliasOfInner.code}」` };
    }
    // 括号里是"像编码"的字母数字但本库没有 → 拒绝。不能悄悄按中文名放过：
    // 那等于替人决定单位，正是这条链路最该避免的错。
    return { ok: false, message: `单位「${text}」里的编码「${inner}」不在本库 7 项之内`, raw: text };
  }

  const alias = resolveUomInput(text);
  if (alias.ok) {
    return {
      ok: true,
      code: alias.code,
      note: alias.via === 'alias' ? `「${text}」按已确认别名归为「${alias.code}」` : undefined,
    };
  }
  return { ok: false, message: alias.reason, raw: text };
}

/**
 * 供应属性：模板下拉是名词化的 `自制件/外购件/外协件/客供件`，
 * `件` 后缀只是同一词的名词化写法（词干与本库一致），去掉后再走共享的输入适配：
 * `外协(件)` 在共享层已是**已确认**的委外别名；`客供` 无对应值 → 交给用户选。
 */
const SUPPLY_NOUN_SUFFIX: Readonly<Record<string, string>> = {
  自制件: '自制',
  外购件: '外购',
  外协件: '外协', // 交给 resolveSupplyInput 的已确认别名 → 委外
};

export type SupplyResolution =
  | { ok: true; value: string; note?: string }
  | { ok: false; kind: 'missing' | 'unmapped' | 'rejected'; message: string; raw: string };

export function resolveSupplyForImport(raw: string, rule: SupplyRuleLike | null): SupplyResolution {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, kind: 'missing', message: '缺少供应属性', raw: text };

  const normalized = SUPPLY_NOUN_SUFFIX[text] ?? text;
  const resolved = resolveSupplyInput(normalized, rule);
  if (resolved.ok) {
    const notes: string[] = [];
    if (SUPPLY_NOUN_SUFFIX[text]) notes.push(`「${text}」按同一词的写法归为「${resolved.value}」`);
    if (resolved.note) notes.push(resolved.note);
    return { ok: true, value: resolved.value, note: notes.length ? notes.join('；') : undefined };
  }

  const unmapped = text.endsWith('件') && !SUPPLY_NOUN_SUFFIX[text];
  if (unmapped) {
    return {
      ok: false,
      kind: 'unmapped',
      message: `「${text}」在本库没有对应的供应属性（本库只有 自制 / 外购 / 委外 / 自制+委外）；请按行选择实际口径`,
      raw: text,
    };
  }
  return { ok: false, kind: 'rejected', message: resolved.message, raw: text };
}

/**
 * ERP 分类写法：`1010102 外壳` / `1010102外壳` / `1010102`。
 * 命中即说明"这是 ERP 分类编码"，本库分类树与它不是一套 → 不自动转换。
 */
export function erpCategoryOf(raw: string): { code: string; name: string } | null {
  const text = String(raw ?? '').trim();
  const m = text.match(/^(\d{2,8})\s*(\S[\s\S]*)?$/);
  if (!m) return null;
  return { code: m[1]!, name: (m[2] ?? '').trim() };
}

/** 业务字段判定：只有默认值/格式的行不算数据行（模板常预填 800 行「否」） */
export const BUSINESS_COLUMNS = ['name', 'spec', 'category', 'unit', 'supply', 'engineeringType'] as const;

export function isMeaningfulValues(values: Record<string, string>): boolean {
  return BUSINESS_COLUMNS.some((key) => String(values[key] ?? '').trim() !== '');
}

/** 生成空白模板用的列定义（与 v1.3.1 同序；顺序即用户看到的顺序） */
export { TEMPLATE_COLUMNS } from '../../../shared/material-import-template';
