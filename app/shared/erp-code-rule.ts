 
import { erpDisplayName } from './erp-display-name';

export type ErpUsage = 'verify' | 'production' | 'trial' | 'formal' | 'single';

/** 走“试制 + 正式”两码的财务类别 */
export const DUAL_CODE_CATEGORIES: readonly number[] = [5, 10];

/** 走 T 体系（会在成熟度流程里处理料号）的财务类别 */
export const T_SYSTEM_CATEGORIES: readonly number[] = [3, 5, 10];

export function isDualCodeCategory(category: number | null | undefined): boolean {
  return category !== null && category !== undefined && DUAL_CODE_CATEGORIES.includes(Number(category));
}

export function isTSystemCategory(category: number | null | undefined): boolean {
  return category !== null && category !== undefined && T_SYSTEM_CATEGORIES.includes(Number(category));
}

 
export function formalCodePrefix(category: number): string | null {
  const fc = Number(category);
  if (fc === 3) return '1';
  if (fc === 5 || fc === 10) return String(fc);
  return null;
}

/** 试制/验证码应有的财务前缀（5/10 与正式码同前缀；3 类为 3） */
export function trialCodePrefix(category: number): string | null {
  const fc = Number(category);
  if (fc === 3) return '3';
  if (fc === 5 || fc === 10) return String(fc);
  return null;
}

/**
 * 码型文案：3 类叫“1 码”，5/10 叫“正式码”，其它类别（如 4 类）叫“实际生产码”。
 *
 * 4 类不走首次建码/双码规则，码由物管核实实际可用生产码后登记；
 * 不能在队列、面板和下一步里继续写“正式码”（4618 F3/F4）。
 */
export function formalCodeLabel(category: number): string {
  const fc = Number(category);
  if (fc === 3) return '1 码';
  if (fc === 5 || fc === 10) return '正式码';
  return '实际生产码';
}

/** 句中用法：数字与汉字之间留空格，“正式码”/“实际生产码”不额外加空格 */
export function formalCodeText(category: number): string {
  const fc = Number(category);
  if (fc === 3) return ' 1 码';
  if (fc === 5 || fc === 10) return '正式码';
  return '实际生产码';
}

/** T1 码型文案：5/10 叫“试制码”，3 类与其它类别（如 4 类）叫“验证码” */
export function trialCodeLabel(category: number): string {
  const fc = Number(category);
  return fc === 5 || fc === 10 ? '试制码' : '验证码';
}

/** 成熟度对应的用途（5/10：T1 试制、T2/T3 正式；3 类：T1 验证、T2/T3 生产） */
export function usageOfMaturity(category: number, maturity: string | null | undefined): ErpUsage {
  const t = String(maturity ?? '').trim().toUpperCase();
  if (Number(category) === 3) return t === 'T1' ? 'verify' : 'production';
  return t === 'T1' ? 'trial' : 'formal';
}

/** 用途文案（给界面/回执/审计共用一套） */
export function usageLabel(usage: ErpUsage): string {
  switch (usage) {
    case 'verify': return '验证码';
    case 'production': return '生产码';
    case 'trial': return '试制码';
    case 'formal': return '正式码';
    case 'single': return '单码';
    default: return String(usage);
  }
}

/**
 * 该类别 + 该用途的 ERP 名称。
 *
 * 3 类：名称不加后缀（用途由 3/1 前缀表达）；
 * 5/10：T1 →（试制版），T2/T3 →（正式版）；PLM 名称不变。
 */
export function erpNameFor(plmName: string, category: number, maturity: string | null | undefined): string {
  /**
   * 只有 5/10 双码类别按用途加后缀；3 类与 2/4/6/7/8/9 单码类别不加。
   *
   * `usageOfMaturity` 对非 T 类别也会返回 trial/formal（它服务于前缀判定），
   * 直接拿来派生名称会把单码类别误写成「（试制版）/（正式版）」——
   * 与首发发布事实、基础表、组织表（都按 single 不加后缀）不一致。
   */
  if (!isDualCodeCategory(category)) return String(plmName ?? '').trim();
  return erpDisplayName(plmName, usageOfMaturity(category, maturity));
}

/** 回执的码是否与本类别的前缀一致（只看前缀，不锁长度） */
export function codeHasExpectedPrefix(code: string | null | undefined, category: number): boolean {
  const prefix = formalCodePrefix(category);
  const text = String(code ?? '').trim();
  if (!prefix) return true;
  return text.length > prefix.length && text.startsWith(prefix);
}
