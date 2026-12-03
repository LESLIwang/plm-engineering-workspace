/**
 * material-identity 公开入口（B3C1）。
 *
 * 已实现：
 *  - `installMaterialIdentitySchema`：隔离安装 v17 结构（显式连接、不提升 schema 版本）；
 *  - `migrateMaterialMaturityAllCategories`：v17 -> v18 全类别成熟度向前迁移；
 *  - `createMaterialDraftKernel`：单行建料事务内核；
 *  - `createMaterialDraftBatchKernel`：批量建料事务内核（一个预留事务 + 一个业务事务）；
 *  - `renameMaterialDraftKernel`：首次发布前改名内核；
 *  - `reservePlmNo`：独立号池预留（供上层编排或测试直接用）；
 *  - `listReservations`：预留盘点（**只读**，不自动作废、不回收号）。
 *
 * 仍未提供（用 `MI_NOT_IMPLEMENTED` 明确拒绝，不用成功占位）：升版、改草稿、发布、
 * 成熟度、废止、删除结案、旧料转换、ERP/附件、HTTP 路由、Home 归属写入。
 * 边界见 `MODULE-CONTRACT.md` 与 `WIRING-MAP.md`。
 */
export { installMaterialIdentitySchema, INSTALL_MARKER } from './installer';
export type { InstallResult } from './installer';
export {
  migrateMaterialMaturityAllCategories,
  MATERIAL_MATURITY_ALL_CATEGORIES_PG_SQL,
  MATERIAL_MATURITY_ALL_CATEGORIES_VERSION,
  MATERIAL_MATURITY_MIGRATION_ID,
} from './schema/maturity-all-categories-v18';
export type {
  MaterialMaturityMigrationReport,
  MaturityUncertainRow,
} from './schema/maturity-all-categories-v18';

export { createMaterialDraftKernel, CREATE_ACTION, normalizeCreateReplay } from './create';
export { createMaterialDraftBatchKernel, BATCH_ACTION, normalizeBatchReplay } from './batch';
export { listReservations } from './inventory';
export type { ReservationInventory, ReservationQuery, ReservationRow, ReservationStatus } from './inventory';
export { isDatabaseReadonly, mapStorageError } from './storage';
export { renameMaterialDraftKernel, RENAME_ACTION } from './rename';
export { reservePlmNo, reserveWithinTransaction, formatPlmNo } from './numbering';
export { createSqlAuditPort, assertDependencies } from './ports';
export { MaterialIdentityError, MI_CODES } from './errors';
export type { MaterialIdentityCode, MaterialIdentityErrorDetail } from './errors';
export { materialKeys } from './keys';
export { splitPgStatements } from './split-sql';

export type {
  ActorContext,
  AuditPort,
  AuditRecord,
  AuthorizationPort,
  BatchFaultHooks,
  BatchKernelOptions,
  BatchLineRequest,
  BatchLineResult,
  CreateDraftBatchRequest,
  CreateDraftBatchResult,
  CreateDraftRequest,
  CreateDraftResult,
  CreateFaultHooks,
  KernelDependencies,
  OwnershipPort,
  RenameDraftRequest,
  RenameDraftResult,
} from './contract';

import { miError } from './errors';

/** 明确声明"未实现"，防止调用方把缺失能力当成已可用 */
export const UNIMPLEMENTED_COMMANDS = [
  'ReviseMaterialDraft',
  'PublishRevision',
  'UpdateMaterialDraft',
  'AbandonDraft',
  'CloseMaterialDeletion',
  'ConvertLegacyMaterial',
  'ClaimErpTask',
] as const;

export type UnimplementedCommand = (typeof UNIMPLEMENTED_COMMANDS)[number];

export function notImplemented(command: UnimplementedCommand): never {
  throw miError('MI_NOT_IMPLEMENTED', `${command} 不在当前实现范围（后续批次）`, [
    { field: 'command', message: command },
  ]);
}
