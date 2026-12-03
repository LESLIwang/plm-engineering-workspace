 
import type { SqlDatabase } from '../../core/db/sqlite';
import type {
  AuditPort,
  AuthorizationPort,
  KernelDependencies,
  OwnershipPort,
} from './contract';
import { miError } from './errors';

/** 审计适配器：写 `md_audit_log`（append-only），字段与既有 audit() 保持一致 */
export function createSqlAuditPort(db: SqlDatabase): AuditPort {
  return {
    record(entry) {
      db.prepare(`
        INSERT INTO md_audit_log
          (entity_type, entity_id, revision_id, action, before_value, after_value, operator, entry_point, reason, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      `).run(
        entry.entityType,
        entry.entityId,
        entry.revisionId ?? null,
        entry.action,
        entry.before === undefined ? null : JSON.stringify(entry.before),
        entry.after === undefined ? null : JSON.stringify(entry.after),
        entry.operator,
        entry.entryPoint,
        entry.reason?.trim() || null,
        entry.at,
      );
    },
  };
}

/**
 * 依赖完整性检查。缺任何一个都直接失败：
 * 权限/归属缺省等于默认放行，审计缺省等于不留痕——这三样都不能有"兜底"。
 */
export function assertDependencies(deps: KernelDependencies): void {
  const missing: string[] = [];
  if (!deps || typeof deps !== 'object') {
    throw miError('MI_DEPENDENCY_MISSING', '未提供内核依赖');
  }
  if (!deps.rulePack) missing.push('rulePack');
  if (!deps.categorySnapshot) missing.push('categorySnapshot');
  for (const key of ['authorization', 'ownership', 'audit'] as const) {
    const port = deps[key];
    if (!port || typeof port !== 'object') missing.push(key);
  }
  if (deps.authorization) {
    if (typeof (deps.authorization as AuthorizationPort).assertCanCreate !== 'function') missing.push('authorization.assertCanCreate');
    if (typeof (deps.authorization as AuthorizationPort).assertCanEdit !== 'function') missing.push('authorization.assertCanEdit');
  }
  if (deps.ownership && typeof (deps.ownership as OwnershipPort).resolveManagedFolder !== 'function') {
    missing.push('ownership.resolveManagedFolder');
  }
  if (deps.audit && typeof deps.audit.record !== 'function') missing.push('audit.record');
  if (missing.length) {
    throw miError(
      'MI_DEPENDENCY_MISSING',
      `内核依赖不完整：${missing.join(', ')}；权限/归属/审计不允许默认放行`,
      missing.map((field) => ({ field, message: '缺少实现' })),
    );
  }
}

export function resolveClock(deps: KernelDependencies): () => string {
  return deps.clock ?? (() => new Date().toISOString());
}
