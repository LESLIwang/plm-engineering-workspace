 
import type {
  CategorySnapshot,
  LoadedRulePack,
  ResolveInput,
} from '../../../shared/material-classify';

/** 调用主体。不接受客户端自报；由会话层（未来）或测试显式注入。 */
export type ActorContext = {
  userId: number;
  username: string;
};

/**
 * 授权端口。必须是同步的：它会在事务内被再次调用（重试路径要重新鉴权），
 * 异步授权会逃出 better-sqlite3 的同步事务边界。
 */
export type AuthorizationPort = {
  /** 建料动作权限（对应 material.create）＋ 可选目录可写 */
  assertCanCreate(actor: ActorContext, target: { managedFolderId: number | null }): void;
  /** 编辑指定物料（改名用）；实现方需自行判断对象存在性与归属 */
  assertCanEdit(actor: ActorContext, materialId: number): void;
};

 
export type ResolvedFolder = {
  /** Home 目录没有项目，允许 null（`ws_object_owner.project_id` 可空） */
  projectId: number | null;
  folderId: number;
};

export type OwnershipPort = {
  /** 显式指定的整理目录：解析不到或不可写 → null（内核按 FORBIDDEN 处理） */
  resolveManagedFolder(actor: ActorContext, folderId: number): ResolvedFolder | null;
  /**
   * **创建者默认整理目录**：Home 根下的「新建物料」子目录，服务端解析或幂等创建。
   *
   * 它有两个用途（B3C2-FIX1）：
   *  1. 未指定 `managedFolderId` 时的锚点位置；
   *  2. 指定了整理目录时，仍在创建者 Home「新建物料」留一条 `referenced` 引用
   *     （指向同一 material 对象，不复制物料、不建第二锚点）。
   *
   * 只有生产适配器提供；测试假件可以不给（那就保持"无目录"的旧测试语义）。
   * 提供但返回 null = 无法确定默认整理目录 → 内核拒绝建料，**不静默省略**。
   */
  resolveDefaultHome?(actor: ActorContext): ResolvedFolder | null;
};

 
export type OwnershipWriteInput = {
  materialId: number;
  revisionId: number;
  /** 锚点所在目录 = 真正的归属目录（显式整理目录，或默认「新建物料」） */
  folder: ResolvedFolder;
  /**
   * 创建者 Home「新建物料」。与 `folder` 指向同一目录时**不写第二条引用**；
   * 为空表示没有可用的默认整理目录（旧测试假件），只写锚点与首引用。
   */
  homeInbox?: ResolvedFolder | null;
  actor: ActorContext;
  at: string;
  entryPoint: string;
};

export type OwnershipWriter = {
  write(input: OwnershipWriteInput): void;
};

export type AuditRecord = {
  entityType: string;
  entityId: number;
  /** v17 新增列：新审计同时记版本，旧行不补造 */
  revisionId?: number | null;
  action: string;
  before?: unknown;
  after?: unknown;
  operator: string;
  entryPoint: string;
  reason?: string;
  at: string;
};

/** 审计端口。内核只调用一次，写入失败即整笔回滚（审计不是"尽力而为"）。 */
export type AuditPort = {
  record(entry: AuditRecord): void;
};

export type KernelDependencies = {
  /** B1 规则包（已加载并校验），缺失则拒绝构造 */
  rulePack: LoadedRulePack;
  /** 受控分类快照，缺失则拒绝构造 */
  categorySnapshot: CategorySnapshot;
  authorization: AuthorizationPort;
  ownership: OwnershipPort;
  audit: AuditPort;
  /** 归属三件套（锚点/首引用/审计）；生产装配必须提供 */
  ownershipWriter?: OwnershipWriter;
  /** 时间源；默认系统时间。测试注入固定时间以便断言 */
  clock?: () => string;
};

export type CreateDraftRequest = {
  /** 每次用户动作一个；网络重试沿用（或显式给 idempotencyKey） */
  requestId: string;
  /** 可选；缺省用 requestId。用于幂等与号池复用键 */
  idempotencyKey?: string;
  payload: ResolveInput;
  /** Home/资料库项目目录；不是技术分类位置 */
  managedFolderId?: number | null;
  /** 客户端所见规则版本；与服务端不一致时拒绝（不静默用新规则） */
  expectedRuleset?: { version: string; digest: string };
};

export type CreateDraftResult = {
  materialId: number;
  /** 归属命中：`projectId` 为 null 表示落在创建者 Home（无项目） */
  /** 永久 PLM 号，来自本次预留；永远不会被 ERP 码覆盖 */
  plmNo: string;
  revisionId: number;
  revisionSeq: number;
  /**
   * 草稿乐观锁版本：新建为 0，后续改名/改草稿要求带这个值。
   * **旧幂等结果没有该字段时为 `null`**——不把"当时没记录"伪造成 0。
   */
  lockVersion: number | null;
  status: 'draft';
  name: string;
  spec: string;
   
  projectId: number | null;
  folderId: number | null;
  replayed: boolean;
};

/** 批量的一行：`lineNo` 是调用方给的**稳定行号**，重试必须原样带回 */
export type BatchLineRequest = {
  lineNo: number;
  /** 行级预留键；只用于预留复用，**不参与批次幂等判定** */
  operationKey: string;
  payload: ResolveInput;
  managedFolderId?: number | null;
};

export type CreateDraftBatchRequest = {
  /** 批次幂等键：同键同内容重试复用，同键改任何一行整批冲突 */
  batchKey: string;
  lines: BatchLineRequest[];
  /** 客户端所见规则版本；与服务端不一致时拒绝（不静默用新规则） */
  expectedRuleset?: { version: string; digest: string };
};

export type BatchLineResult = {
  lineNo: number;
  materialId: number;
  plmNo: string;
  revisionId: number;
  revisionSeq: number;
  /** 同 `CreateDraftResult.lockVersion`；旧结果缺字段时为 null */
  lockVersion: number | null;
  status: 'draft';
  name: string;
  spec: string;
  projectId: number | null;
  folderId: number | null;
};

export type CreateDraftBatchResult = {
  batchKey: string;
  lineCount: number;
  /** 按 lineNo 升序，与请求行一一对应 */
  items: BatchLineResult[];
  replayed: boolean;
};

/** 批量内核选项：行数上限是**技术保护**，不是业务分类规则 */
export type BatchKernelOptions = {
  /** 默认 100；超过即 `MI_BATCH_LIMIT_EXCEEDED`，在预留之前拒绝 */
  maxBatchLines?: number;
};

/** 批量故障注入（仅测试） */
export type BatchFaultHooks = {
  /** 第几行（lineNo）在写入时跳过指针：应触发整批回滚 */
  skipPointerOnLineNo?: number;
  /** 第几行在写入时跳过占用：应触发整批回滚 */
  skipOccupancyOnLineNo?: number;
  /** 第几行的预留不消费：应触发整批回滚 */
  skipConsumeOnLineNo?: number;
};

export type RenameDraftRequest = {
  requestId: string;
  idempotencyKey?: string;
  materialId: number;
  revisionId: number;
  newName: string;
  /** 草稿乐观锁；不一致即 REVISION_CONFLICT */
  expectedRevision: number;
};

export type RenameDraftResult = {
  materialId: number;
  revisionId: number;
  name: string;
  nameKey: string;
  lockVersion: number;
  /** 被释放的旧键（当前实现最多一条 active） */
  releasedKeys: string[];
  occupiedKey: string;
  replayed: boolean;
};

/**
 * 故障注入钩子：**只给测试**，用于证明"提交前一致性检查"不是摆设。
 * 生产接线不得传入；公共入口不暴露该参数。
 * @internal
 */
export type CreateFaultHooks = {
  /** 跳过 pointer 写入：一致性检查应发现"无有效版本指针" */
  skipPointerWrite?: boolean;
  /** 跳过占用写入：一致性检查应发现"版本无 active 占用" */
  skipOccupancyWrite?: boolean;
  /** 跳过预留消费：一致性检查应发现"预留仍 reserved / 业务已落库" */
  skipReservationConsume?: boolean;
  /** 故意让版本键与主档名不一致：一致性检查应发现名称漂移 */
  skipNameKeySync?: boolean;
};

/** @internal */
export type RenameFaultHooks = {
  /** 跳过版本键同步：一致性检查应发现主档名与版本键不一致 */
  skipRevisionKeySync?: boolean;
  /** 跳过占用写入：一致性检查应发现旧键已释放但新键无占用 */
  skipOccupancyWrite?: boolean;
  /** 跳过主档改名：一致性检查应发现版本键已改、主档仍旧名 */
  skipMaterialNameSync?: boolean;
};
