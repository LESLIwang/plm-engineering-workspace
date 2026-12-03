/**
 * material-identity 的错误类型。
 *
 * 为什么不用 core/errors 的 AppError：本模块是**无路由的持久化内核**，
 * 不应依赖 Express 的错误处理链；`status` 只是为将来接线预留的 HTTP 映射，
 * 内核调用方按 `code` 分流，不按文案判断。
 *
 * 错误分三类：
 *  - 输入/权限/冲突：调用方可修正或换参数重试；
 *  - 一致性/安装状态：说明数据或环境已不可信，必须停下排查（不可重试）；
 *  - BUSY：明确可重试，重试次数用尽才抛出；
 *  - READONLY：环境/连接问题（连接只读），不是业务冲突、不进 BUSY 重试、不自动重连。
 */
export const MI_CODES = {
  dependencyMissing: 'MI_DEPENDENCY_MISSING',
  forbidden: 'MI_FORBIDDEN',
  notFound: 'MI_NOT_FOUND',
  validationFailed: 'MI_VALIDATION_FAILED',
  rulesetBasisMissing: 'MI_RULESET_BASIS_MISSING',
  rulesetChanged: 'MI_RULESET_CHANGED',
  idempotencyConflict: 'MI_IDEMPOTENCY_CONFLICT',
  reservationInvalid: 'MI_RESERVATION_INVALID',
  reservationMismatch: 'MI_RESERVATION_MISMATCH',
  poolUnknown: 'MI_POOL_UNKNOWN',
  poolExhausted: 'MI_POOL_EXHAUSTED',
  poolConfigMismatch: 'MI_POOL_CONFIG_MISMATCH',
  duplicateMaterial: 'MI_DUPLICATE_MATERIAL',
  occupancyUnresolved: 'MI_OCCUPANCY_UNRESOLVED',
  revisionConflict: 'MI_REVISION_CONFLICT',
  notDraft: 'MI_NOT_DRAFT',
  renameForbidden: 'MI_RENAME_FORBIDDEN',
  consistencyViolation: 'MI_CONSISTENCY_VIOLATION',
  installPrerequisiteMissing: 'MI_INSTALL_PREREQUISITE_MISSING',
  installStateInvalid: 'MI_INSTALL_STATE_INVALID',
  busyRetryExhausted: 'MI_BUSY_RETRY_EXHAUSTED',
  dbReadonly: 'MI_DB_READONLY',
  batchInvalid: 'MI_BATCH_INVALID',
  batchLimitExceeded: 'MI_BATCH_LIMIT_EXCEEDED',
  notImplemented: 'MI_NOT_IMPLEMENTED',
} as const;

export type MaterialIdentityCode = (typeof MI_CODES)[keyof typeof MI_CODES];

const STATUS: Record<MaterialIdentityCode, number> = {
  MI_DEPENDENCY_MISSING: 500,
  MI_FORBIDDEN: 403,
  MI_NOT_FOUND: 404,
  MI_VALIDATION_FAILED: 400,
  MI_RULESET_BASIS_MISSING: 500,
  MI_RULESET_CHANGED: 409,
  MI_IDEMPOTENCY_CONFLICT: 409,
  MI_RESERVATION_INVALID: 409,
  MI_RESERVATION_MISMATCH: 409,
  MI_POOL_UNKNOWN: 500,
  MI_POOL_EXHAUSTED: 409,
  MI_POOL_CONFIG_MISMATCH: 500,
  MI_DUPLICATE_MATERIAL: 409,
  MI_OCCUPANCY_UNRESOLVED: 409,
  MI_REVISION_CONFLICT: 409,
  MI_NOT_DRAFT: 409,
  MI_RENAME_FORBIDDEN: 409,
  MI_CONSISTENCY_VIOLATION: 500,
  MI_INSTALL_PREREQUISITE_MISSING: 500,
  MI_INSTALL_STATE_INVALID: 500,
  MI_BUSY_RETRY_EXHAUSTED: 409,
  // 只读是环境/连接问题：不用 503（那会暗示"稍后重试"）；不自动重连、不盲重试，
  // 也不承诺"本次一定没有写入"——独立预留事务可能已提交
  MI_DB_READONLY: 500,
  MI_BATCH_INVALID: 400,
  MI_BATCH_LIMIT_EXCEEDED: 400,
  MI_NOT_IMPLEMENTED: 501,
};

export type MaterialIdentityErrorDetail = {
  field?: string;
  message: string;
  [key: string]: unknown;
};

export class MaterialIdentityError extends Error {
  public readonly status: number;

  constructor(
    public readonly code: MaterialIdentityCode,
    message: string,
    public readonly details: MaterialIdentityErrorDetail[] = [],
  ) {
    super(message);
    this.name = 'MaterialIdentityError';
    this.status = STATUS[code] ?? 500;
  }

  /** 便于日志/证据落盘：只输出稳定码与明细，不带栈 */
  toJSON(): { code: string; status: number; message: string; details: MaterialIdentityErrorDetail[] } {
    return { code: this.code, status: this.status, message: this.message, details: this.details };
  }
}

export function miError(
  code: MaterialIdentityCode,
  message: string,
  details: MaterialIdentityErrorDetail[] = [],
): MaterialIdentityError {
  return new MaterialIdentityError(code, message, details);
}
