import type { NextFunction, Request, Response } from 'express';
import { MulterError } from 'multer';
import { ZodError } from 'zod';

export type FieldError = { field: string; message: string };

/**
 * 409 冲突的稳定机器码（前端据此分流，**禁止**按中文文案正则判断）：
 * - `MATERIAL_VERSION_CONFLICT`：物料乐观锁冲突（保存基准与当前 updated_at 不一致）；
 * - `BOM_VERSION_CONFLICT`：BOM 头乐观锁冲突；
 * - `ACL_EPOCH_STALE`：工作区授权纪元已变化（授权版本 409，前端走"重新读取"路径）；
 * - `BUSINESS_CONFLICT`：其余一切业务规则冲突（状态非法、重名、非空目录……），
 *   前端按普通错误提示，**不得**当作"编辑期间被修改"处理。
 */
export const CONFLICT_CODES = {
  materialVersion: 'MATERIAL_VERSION_CONFLICT',
  bomVersion: 'BOM_VERSION_CONFLICT',
  aclEpochStale: 'ACL_EPOCH_STALE',
  business: 'BUSINESS_CONFLICT',
  /** 批量预检发现所选来源已无效/撤权/不可访问；提示不得暴露具体隐藏对象。 */
  batchObjectUnusable: 'BATCH_OBJECT_UNUSABLE',
  /** 旧入口碰到新模型（stable_v1）对象：必须换成新接口，不是"改一下内容"就能过 */
  materialIdentity: 'MATERIAL_IDENTITY_CONFLICT',
} as const;

/** SQLite 写锁/快照冲突：明确可重试，不当作 500，也不假装成功 */
export const BUSY_CODES = new Set([
  'SQLITE_BUSY',
  'SQLITE_BUSY_RECOVERY',
  'SQLITE_BUSY_SNAPSHOT',
  'SQLITE_BUSY_TIMEOUT',
  'SQLITE_LOCKED',
  'SQLITE_LOCKED_SHAREDCACHE',
]);

/** better-sqlite3 把扩展码放在 errno（如 517 = BUSY_SNAPSHOT），code 可能是基础码 */
export function isDatabaseBusy(error: unknown): boolean {
  const value = error as { code?: string; errno?: number; message?: string } | null;
  if (!value) return false;
  if (value.code && BUSY_CODES.has(value.code)) return true;
  // 517 = SQLITE_BUSY_SNAPSHOT，5 = SQLITE_BUSY，6 = SQLITE_LOCKED
  if (value.errno === 5 || value.errno === 6 || value.errno === 517) return true;
  return typeof value.message === 'string' && /database (table )?is locked|database is busy/i.test(value.message);
}

export class AppError extends Error {
  /** 稳定机器码；409 冲突类错误必须携带，其余错误可缺省 */
  public code?: string;

  constructor(
    public status: number,
    public title: string,
    public detail: string,
    public errors?: FieldError[],
    code?: string,
  ) {
    super(detail);
    this.name = 'AppError';
    this.code = code;
  }

  static badRequest(detail: string, errors?: FieldError[]) {
    return new AppError(400, '请求校验失败', detail, errors);
  }

  static notFound(detail = '请求的资源不存在') {
    return new AppError(404, '资源不存在', detail);
  }

  // errors 用于批量操作逐行说明：哪些被拒、哪些只是因为同批有拒绝项而整体回滚。
  // code 默认 BUSINESS_CONFLICT：所有 409 都必须有稳定机器码，前端不允许猜文案。
  // 乐观锁/授权纪元等特定冲突由调用点显式传入对应码。
  static conflict(detail: string, errors?: FieldError[], code: string = CONFLICT_CODES.business) {
    return new AppError(409, '业务规则冲突', detail, errors, code);
  }

  static unauthorized(detail = '请先登录') {
    return new AppError(401, '未登录或会话已失效', detail);
  }

  static forbidden(detail = '没有权限执行该操作') {
    return new AppError(403, '权限不足', detail);
  }
}

export function notFoundHandler(req: Request, _res: Response, next: NextFunction) {
  next(new AppError(404, '接口不存在', `${req.method} ${req.path} 不存在`));
}

export function errorHandler(error: unknown, req: Request, res: Response, _next: NextFunction) {
  let appError: AppError;
  if (error instanceof AppError) {
    appError = error;
  } else if (error instanceof ZodError) {
    appError = new AppError(400, '请求校验失败', '请求字段不符合要求', error.issues.map((issue) => ({
      field: issue.path.join('.') || 'body',
      message: issue.message,
    })));
  } else if (error instanceof MulterError) {
    appError = new AppError(400, '文件上传失败', error.code === 'LIMIT_FILE_SIZE' ? '文件不能超过 10MB' : error.message);
  } else if (error instanceof SyntaxError && 'body' in error) {
    appError = new AppError(400, 'JSON 格式错误', '请求体不是有效 JSON');
  } else if (isDatabaseBusy(error)) {
    /**
     * 数据库写锁：**明确可重试**，不是 500。
     *
     * 三条边界：
     * 1. 只认真正的 busy/locked 错误码（含 better-sqlite3 的扩展 errno），
     *    不把任意异常都转 503；
     * 2. 文案不含 SQL、表名、文件路径；
     * 3. `Retry-After` 给 1 秒：这是"立刻重试大概率成功"的场景，不排队、不无界重试。
     */
    appError = new AppError(
      503, '服务繁忙',
      '数据库正被其它写操作占用，本次未写入任何数据；请稍后用同一请求、同一批次、同一个号原样重试。',
      undefined,
      'DB_BUSY',
    );
    if (!res.getHeader('Retry-After')) res.setHeader('Retry-After', '1');
  } else {
    const sqliteError = error as { code?: string; message?: string };
    if (sqliteError?.code?.startsWith('SQLITE_CONSTRAINT')) {
      appError = new AppError(409, '数据约束冲突', sqliteError.code.includes('UNIQUE') ? '编号或有效料号已存在，请勿重复创建' : '数据仍被其他记录引用或不符合约束', undefined, CONFLICT_CODES.business);
    } else {
      req.log?.error({ err: error }, 'Unhandled request error');
      appError = new AppError(500, '服务器内部错误', '服务器处理请求时发生错误');
    }
  }
  res.status(appError.status).json({
    title: appError.title,
    status: appError.status,
    detail: appError.detail,
    ...(appError.code ? { code: appError.code } : {}),
    requestId: String(req.id || res.getHeader('x-request-id') || ''),
    ...(appError.errors ? { errors: appError.errors } : {}),
  });
}
