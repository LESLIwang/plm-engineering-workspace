 
export {
  ResolveInputSchema,
  RulePackSchema,
  CategorySnapshotSchema,
  EngineeringTypeSchema,
  ErpTargetSchema,
  SupplySchema,
  AbcSchema,
  ABC_TRACEABILITY_MEANING,
  MaturitySchema,
} from './contract';

export type {
  Abc,
  CategoryNode,
  CategorySnapshot,
  DerivedValues,
  EngineeringType,
  ErpFieldStatus,
  ErpTarget,
  FieldError,
  LoadedRulePack,
  Maturity,
  NormalizedInput,
  OptionalFields,
  ResolveContext,
  ResolveInput,
  ResolveOptions,
  ResolveOutput,
  ResolveWarning,
  RulePack,
  Supply,
} from './contract';

export { loadRulePack, loadCategorySnapshot, MaterialClassifyConfigError } from './load';
export type { ConfigIssue } from './load';

export { resolveMaterialInput } from './resolve';

export { MODULE_VERSION } from './version';

export { parseAmountText, compareDecimal, isGreaterThan } from './decimal';
export type { AmountParse } from './decimal';

export { stableStringify, computeRulesDigest } from './digest';
