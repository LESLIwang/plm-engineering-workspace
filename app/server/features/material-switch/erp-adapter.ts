import { AppError } from '../../core/errors';

 
export type DrillOutcome = 'success' | 'failed' | 'wrong_code' | 'version_mismatch' | 'missing';

export type ErpSwitchRequest = {
  materialPlmNo: string | null;
  code: string;
  fromRevisionLabel: string | null;
  toRevisionLabel: string;
  toRevisionId: number;
};

export type ErpSwitchReceipt = {
  adapter: 'drill-erp';
  simulated: true;
  outcome: DrillOutcome;
  code: string | null;
  revisionLabel: string | null;
  erpDocNo: string | null;
  effectiveAt: string | null;
  message: string;
};

export function assertDrillEnvironment(): void {
  if (process.env.PLM_TRIAL_MODE !== '1') {
    throw AppError.conflict('未接入真实 ERP：换绑回执只能在隔离演练环境（PLM_TRIAL_MODE=1）使用');
  }
}

export function drillErpReceipt(request: ErpSwitchRequest, outcome: DrillOutcome = 'success'): ErpSwitchReceipt {
  assertDrillEnvironment();
  const at = new Date().toISOString();
  const base = {
    adapter: 'drill-erp' as const,
    simulated: true as const,
    erpDocNo: `ERP-DRILL-${Date.now().toString(36).toUpperCase()}`,
    effectiveAt: at,
  };
  if (outcome === 'missing') {
    return {
      ...base, outcome, code: null, revisionLabel: null,
      erpDocNo: null, effectiveAt: null,
      message: '没有拿到 ERP 回执（演练：回执缺失）',
    };
  }
  if (outcome === 'failed') {
    return {
      ...base, outcome, code: request.code, revisionLabel: request.toRevisionLabel,
      message: 'ERP 处理失败（演练：接口返回失败）',
    };
  }
  if (outcome === 'wrong_code') {
    return {
      ...base, outcome, code: '99999999999', revisionLabel: request.toRevisionLabel,
      message: `ERP 回执的码与 PLM 生产码不一致（回执 99999999999，应为 ${request.code}）`,
    };
  }
  if (outcome === 'version_mismatch') {
    return {
      ...base, outcome, code: request.code, revisionLabel: request.fromRevisionLabel ?? 'A000',
      message: `ERP 回执的版本与目标不一致（回执 ${request.fromRevisionLabel ?? 'A000'}，应为 ${request.toRevisionLabel}）`,
    };
  }
  return {
    ...base, outcome: 'success', code: request.code, revisionLabel: request.toRevisionLabel,
    message: `ERP 换绑成功（演练）：${request.code} 当前执行版 → ${request.toRevisionLabel}`,
  };
}
