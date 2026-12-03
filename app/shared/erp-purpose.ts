import type { ErpUsage } from './erp-code-rule';

/**
 * 已定用途 → ERP 绑定用途的**唯一归一表**。
 *
 * 首发发布、升版发布、单层清单三处必须共用这一份，避免同一用途在不同链路
 * 写成不同绑定（D1：升版把 `verify` 落成 `legacy`，清单按 `validation` 取不到）。
 *
 * 已定用途（`shared/erp-code-rule.ts` 的 `ErpUsage`）：
 * - `validation` / `verify` / `trial` → `validation`
 * - `production` / `formal` / `single` → `production`
 * - `legacy` → `legacy`（正常旧码绑定，保持不动）
 * - 其它/空 → `legacy`（未记录用途保持现状，不猜成生产）
 *
 * 这里只做用途归一，不查库、不判权限、不决定是否允许发布。
 */
export type BindingPurpose = 'validation' | 'production' | 'legacy';

const BINDING_PURPOSE: Record<string, BindingPurpose> = {
  validation: 'validation',
  verify: 'validation',
  trial: 'validation',
  production: 'production',
  formal: 'production',
  single: 'production',
  legacy: 'legacy',
};

export function bindingPurposeOfUsage(usage: ErpUsage | string | null | undefined): BindingPurpose {
  return BINDING_PURPOSE[String(usage ?? '').trim()] ?? 'legacy';
}

/**
 * 单层清单只认 `validation` / `production` 两种当前绑定。
 *
 * 清单侧按物料成熟度得到用途（`usageOfMaturity`），再走同一张归一表；
 * `legacy` 不是清单用途，落到 `production` 保持既有非 T 类行为。
 */
export function erpListPurposeOfUsage(usage: ErpUsage | string | null | undefined): 'validation' | 'production' {
  return bindingPurposeOfUsage(usage) === 'validation' ? 'validation' : 'production';
}
