import { AppError } from '../../core/errors';
import type { Db } from '../../core/database';
import { erpNameFor, formalCodePrefix, trialCodeLabel } from '../../../shared/erp-code-rule';

 

export type FirstCodeScenario =
  | 'success'
  | 'failed'
  | 'wrong_prefix'
  | 'wrong_usage'
  | 'wrong_suffix'
  | 'same_code'
  | 'code_conflict'
  | 'subject_mismatch'
  | 'missing';

export type FirstCodeRequest = {
  plmNo: string | null;
  name: string;
  validationCode: string;
  revisionLabel: string;
  category: number;
};

export type FirstCodeReceipt = {
  adapter: 'drill-erp';
  simulated: true;
  outcome: FirstCodeScenario;
  /** 回执主体：必须与申请一致，PLM 会逐项核对 */
  subject: { plmNo: string | null; revisionLabel: string; validationCode: string };
  erpCode: string | null;
  erpName: string | null;
  /** 回执自报的财务类别：3 类应为 1，5/10 类应与物料类别相同 */
  financialCategory: number | null;
  /** 回执自报的用途：必须与“类别 + 目标成熟度 T2”一致 */
  usage: 'verify' | 'production' | 'trial' | 'formal' | 'single' | null;
  erpDocNo: string | null;
  /** 码与名称的来源，便于界面标清“模拟字段” */
  source: string;
  message: string;
  at: string;
};

export function assertFirstCodeDrillEnvironment(): void {
  if (process.env.PLM_TRIAL_MODE !== '1') {
    throw AppError.conflict('未接入真实 ERP：首次建码回执只能在隔离演练环境（PLM_TRIAL_MODE=1）使用');
  }
}

/** 模拟 ERP 登记表：只读查询该 PLM 号在“ERP 侧”已有哪些生产码。 */
export function drillErpProductionCodes(db: Db, plmNo: string | null) {
  if (!plmNo) return [];
  return db.prepare(`
    SELECT erp_code, erp_name, plm_no, financial_category, purpose, source
      FROM md_drill_erp_registry
     WHERE plm_no = ? AND purpose = 'production'
     ORDER BY erp_code
  `).all(plmNo) as Array<{
    erp_code: string; erp_name: string; plm_no: string | null;
    financial_category: number; purpose: string; source: string;
  }>;
}

export function drillErpValidationCodes(db: Db, plmNo: string | null) {
  if (!plmNo) return [];
  return db.prepare(`
    SELECT erp_code, erp_name, plm_no, financial_category, purpose, source
      FROM md_drill_erp_registry
     WHERE plm_no = ? AND purpose = 'validation'
     ORDER BY erp_code
  `).all(plmNo) as Array<{
    erp_code: string; erp_name: string; plm_no: string | null;
    financial_category: number; purpose: string; source: string;
  }>;
}

/**
 * 演练派生码：
 * - 3 类：换 1 前缀（生产码规则）；
 * - 5/10 类：保留财务前缀，第 7–8 位 `90` → `08`（同前缀、不同完整编码）。
 */
function deriveCode(validationCode: string, category: number): string {
  const digits = validationCode.replace(/\D/g, '');
  if (Number(category) === 3) {
    if (digits.length !== 11) return `1${digits.padEnd(10, '0').slice(0, 10)}`;
    return `1${digits.slice(1, 5)}08${digits.slice(7)}`;
  }
  const prefix = formalCodePrefix(category) ?? '1';
  const rest = digits.startsWith(prefix) ? digits.slice(prefix.length) : digits;
  const body = `${prefix}${rest}`.padEnd(11, '0').slice(0, 11);
  return `${body.slice(0, 6)}08${body.slice(8)}`;
}

function wrongPrefixCode(code: string, category: number): string {
  const prefix = formalCodePrefix(category) ?? '1';
  const rest = code.slice(prefix.length);
  // 3 类：9 开头；5 类：9 开头；10 类：90 开头（都不是本类别前缀）
  return `${prefix === '10' ? '90' : '9'}${rest}`;
}

/** 演练用一个确定会被别的物料占用的码，便于验证“归属冲突不绑错” */
function conflictCode(category: number): string {
  if (Number(category) === 5) return '50000007799';
  if (Number(category) === 10) return '10000007799';
  return '10000007730';
}

export function drillErpCreateProductionCode(request: FirstCodeRequest, scenario: FirstCodeScenario = 'success'): FirstCodeReceipt {
  assertFirstCodeDrillEnvironment();
  const at = new Date().toISOString();
  const category = Number(request.category);
  const base = {
    adapter: 'drill-erp' as const,
    simulated: true as const,
    subject: { plmNo: request.plmNo, revisionLabel: request.revisionLabel, validationCode: request.validationCode },
    erpDocNo: `ERP-DRILL-NEW-${Date.now().toString(36).toUpperCase()}`,
    source: category === 3
      ? 'drill-erp：码由模拟 ERP 按验证码结构派生（前缀 3→1、第 7–8 位 90→08），真实 ERP 号段规则未定'
      : `drill-erp：码由模拟 ERP 按试制码结构派生（保留 ${formalCodePrefix(category)} 前缀、第 7–8 位 90→08），名称加“（正式版）”；真实 ERP 号段与名称规则未定`,
    at,
  };
  const formalName = erpNameFor(request.name, category, 'T2');
  if (scenario === 'missing') {
    return {
      ...base, outcome: scenario, erpCode: null, erpName: null, financialCategory: null, usage: null, erpDocNo: null,
      message: '没有拿到 ERP 回执（演练：回执缺失），不能建码',
    };
  }
  if (scenario === 'failed') {
    return {
      ...base, outcome: scenario, erpCode: null, erpName: null, financialCategory: null, usage: null,
      message: 'ERP 建码处理失败（演练：接口返回失败）',
    };
  }
  const code = deriveCode(request.validationCode, category);
  const formalUsage = category === 3 ? 'production' : 'formal';
  if (scenario === 'wrong_prefix') {
    const wrong = wrongPrefixCode(code, category);
    return {
      ...base, outcome: scenario, erpCode: wrong, erpName: formalName,
      financialCategory: category, usage: formalUsage,
      message: `ERP 回执的码前缀不是 ${formalCodePrefix(category)}（回执 ${wrong}），PLM 拒绝建码`,
    };
  }
  if (scenario === 'wrong_usage') {
    return {
      ...base, outcome: scenario, erpCode: code,
      erpName: category === 3 ? request.name : `${request.name}（试制版）`,
      financialCategory: category, usage: 'trial',
      message: 'ERP 回执的用途是“试制”，但本次要的是正式码用途：PLM 拒绝建码',
    };
  }
  if (scenario === 'wrong_suffix') {
    return {
      ...base, outcome: scenario, erpCode: code,
      erpName: category === 3 ? `${request.name}（正式版）` : request.name,
      financialCategory: category, usage: formalUsage,
      message: category === 3
        ? 'ERP 回执的 3 类生产码名称带了用途后缀：与 G06（后缀只用于 5/10 类）矛盾'
        : 'ERP 回执的名称没有“（正式版）”后缀：5/10 类两码只能靠名称区分，PLM 拒绝建码',
    };
  }
  if (scenario === 'same_code') {
    return {
      ...base, outcome: scenario, erpCode: request.validationCode, erpName: formalName,
      financialCategory: category, usage: formalUsage,
      message: `ERP 回执的正式码与现有${trialCodeLabel(category)} ${request.validationCode} 完全相同：两码必须是同前缀、不同完整编码`,
    };
  }
  if (scenario === 'code_conflict') {
    const conflict = conflictCode(category);
    return {
      ...base, outcome: scenario, erpCode: conflict, erpName: formalName,
      financialCategory: category, usage: formalUsage,
      message: `ERP 回执的码 ${conflict} 已被另一颗物料占用（演练：归属冲突）`,
    };
  }
  if (scenario === 'subject_mismatch') {
    return {
      ...base, outcome: scenario, erpCode: code, erpName: formalName,
      financialCategory: category, usage: formalUsage,
      subject: { plmNo: 'P9999999', revisionLabel: request.revisionLabel, validationCode: request.validationCode },
      message: 'ERP 回执的 PLM 编号与申请不一致（演练：主体不匹配）',
    };
  }
  return {
    ...base, outcome: 'success', erpCode: code, erpName: formalName,
    financialCategory: category === 3 ? 1 : category,
    usage: formalUsage,
    message: category === 3
      ? `ERP 建码成功（演练）：${code}，用途=生产（1 码），主体 ${request.plmNo ?? '—'} / ${request.revisionLabel}`
      : `ERP 建码成功（演练）：${code}，用途=正式（${category} 类同前缀），ERP 名称「${formalName}」，主体 ${request.plmNo ?? '—'} / ${request.revisionLabel}`,
  };
}
