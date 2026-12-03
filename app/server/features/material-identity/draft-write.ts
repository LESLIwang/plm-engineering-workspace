/**
 * 建料写入的**共用实现**（单建与批量共用）。
 *
 * 为什么单独成文件：
 *  - 批量禁止循环调用单建的外部方法（那会各自开预留事务、各自提交，破坏"整批一个事务"）；
 *  - 但两条链路必须写同样的表、同样的旧列投影、同样的消费与审计——
 *    复制一份 SQL 迟早会漂移（加列只改一边）。
 *
 * 边界：本文件假定**调用方已经开启事务**，不自己 commit、不做鉴权/幂等/预检；
 * 这些仍由各命令负责（单建 `create.ts`、批量 `batch.ts`）。
 */
import type { DerivedValues, NormalizedInput } from '../../../shared/material-classify';
import type { SqlDatabase } from '../../core/db/sqlite';
import type {
  ActorContext,
  CreateDraftResult,
  CreateFaultHooks,
  OwnershipWriter,
  ResolvedFolder,
} from './contract';
import { miError } from './errors';
import type { LegacyProjection, MaterialKeys } from './keys';
import type { Reservation } from './numbering';

export type DraftWriteInput = {
  actor: ActorContext;
  normalized: NormalizedInput;
  derived: DerivedValues;
  keys: MaterialKeys;
  projection: LegacyProjection;
  /** 已提交的预留；本函数负责把它消费掉（`WHERE status='reserved'` 且 changes 必须为 1） */
  reservation: Reservation;
  /** 归属解析结果；给了 writer 才写锚点/首引用/归属审计 */
  folder: ResolvedFolder | null;
  /** 创建者 Home「新建物料」：锚点不在那里时，写一条指向同一对象的 referenced 引用 */
  homeInbox?: ResolvedFolder | null;
  rulesetVersion: string;
  rulesetDigest: string;
  at: string;
  /** 审计入口标记：单建与批量可区分，但审计动作都是 `material.create` */
  entryPoint: string;
  /** 归属三件套写入器（生产装配必传；测试可为空） */
  ownershipWriter?: OwnershipWriter;
  /** 只给测试：故意跳过某一步，验证提交前检查会拦住并回滚 */
  hooks?: CreateFaultHooks;
};

export type DraftWriteOutcome = {
  materialId: number;
  revisionId: number;
  revisionSeq: number;
  lockVersion: number;
  result: CreateDraftResult;
};

/**
 * 重复检查：active 占用优先于 legacy_conflict。
 * 只报"存在冲突"，**不返回他料的 id/料号/名称**——那会泄露调用方可能无权看的对象。
 */
export function assertNoDuplicate(db: SqlDatabase, keys: MaterialKeys): void {
  const conflict = db.prepare(`
    SELECT id, material_id, state FROM md_material_occupancy
    WHERE name_key = $1 AND spec_key = $2 AND state IN ('active','legacy_conflict')
    ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END
    LIMIT 1
  `).get(keys.nameKey, keys.specKey) as { id: number; material_id: number; state: string } | undefined;

  if (conflict?.state === 'legacy_conflict') {
    throw miError('MI_OCCUPANCY_UNRESOLVED', '该名称+规格存在历史冲突记录，未人工处理前不能建料', [
      { field: 'name', message: 'legacy_conflict' },
    ]);
  }
  if (conflict?.state === 'active') {
    throw miError('MI_DUPLICATE_MATERIAL', '与已有物料重复（名称+规格完全相同）', [
      { field: 'name', message: '占用已被其他物料持有' },
    ]);
  }

  // 旧主档兜底：迁移回填占用之前，旧料可能还没有占用行。
  // 只做逐字比较（BINARY）；旧行若带未 trim 的首尾空白，需回填后由占用覆盖。
  const legacy = db.prepare(`
    SELECT id FROM md_material
    WHERE deleted_at IS NULL AND mat_name = $1 AND mat_spec = $2
    LIMIT 1
  `).get(keys.nameKey, keys.specKey) as { id: number } | undefined;
  if (legacy) {
    throw miError('MI_DUPLICATE_MATERIAL', '与已有物料重复（名称+规格完全相同）', [
      { field: 'name', message: 'md_material 中存在同名同规格行' },
    ]);
  }
}

/** 技术分类末级对应的库内 id；示例树/夹具的 nodeId 不是数据库 id 时为 null（不臆造） */
export function resolveCategoryNode(db: SqlDatabase, normalized: NormalizedInput): number | null {
  const raw = normalized.category?.nodeId ?? null;
  if (!raw || !/^\d+$/.test(raw)) return null;
  const id = Number(raw);
  const row = db.prepare('SELECT id FROM md_category_node WHERE id = $1').get(id) as { id: number } | undefined;
  return row ? id : null;
}

function readLockVersion(db: SqlDatabase, revisionId: number): number {
  const row = db.prepare('SELECT lock_version FROM md_material_revision WHERE id = $1')
    .get(revisionId) as { lock_version: number } | undefined;
  return Number(row?.lock_version ?? 0);
}

/**
 * 在**当前事务内**插入一行草稿：物料 → 版本 → 指针 → 占用 → 消费预留 → 审计。
 * 不写幂等记录（单建写自己的、批量写批次级的一条）。
 */
export function insertDraftRows(db: SqlDatabase, input: DraftWriteInput): DraftWriteOutcome {
  const { normalized, derived, keys, projection, reservation, folder, actor, at } = input;
  const hooks = input.hooks ?? {};

  // 故障注入：让主档名与版本键不一致（版本/占用仍自洽），验证提交前检查能发现漂移
  const materialName = hooks.skipNameKeySync ? `${keys.nameKey}·漂移` : keys.nameKey;

  const materialInfo = db.prepare(`
    INSERT INTO md_material (
      plm_no, identity_model, content_owner, financial_category, engineering_type_id,
      initial_rule_version, initial_rule_digest,
      code_prefix, code_ver, mat_code, mat_name, mat_spec, mat_type, mat_group_id,
      sup_type, mat_prop, base_uom, is_fixed_asset, ctrl_level,
      drawing_no, drawing_ver, brand, is_key_part, lc_stage,
      status, erp_synced, created_by, created_at, updated_at
    ) VALUES (
      $1, 'stable_v1', 'revision', $2, $3,
      $4, $5,
      $6, NULL, NULL, $7, $8, NULL, $9,
      $10, $11, $12, 0, NULL,
      $13, $14, $15, NULL, NULL,
      'draft', 0, $16, $17, $18
    )
  `).run(
    reservation.plmNo, normalized.financialCategory.value, normalized.engineeringType.id,
    input.rulesetVersion, input.rulesetDigest,
    projection.codePrefix, materialName, keys.specKey, projection.matGroupId,
    projection.supType, projection.matProp, projection.baseUom,
    normalized.optional.drawingNo, normalized.optional.drawingVersion, normalized.optional.brand,
    actor.username, at, at,
  );
  const materialId = Number(materialInfo.lastInsertRowid);

  const revisionInfo = db.prepare(`
    INSERT INTO md_material_revision (
      material_id, revision_seq, revision_label, status, maturity,
      engineering_type_id, category_node_id, category_path_text,
      spec, name_key, spec_key, unit, supply, financial_category, abc, price_text,
      drawing_no, drawing_ver, brand, legacy_code, remark,
      rule_version, rule_digest, content_digest, frozen_digest, source_revision_id,
      created_by, created_at, updated_at
    ) VALUES (
      $1, 1, NULL, 'draft', $2,
      $3, $4, $5,
      $6, $7, $8, $9, $10, $11, $12, $13,
      $14, $15, $16, $17, $18,
      $19, $20, NULL, NULL, NULL,
      $21, $22, $23
    )
  `).run(
    materialId, derived.maturityInitial,
    normalized.engineeringType.id, projection.matGroupId, projection.categoryPathText || null,
    keys.specKey, keys.nameKey, keys.specKey, normalized.unit!.code, normalized.supply.effective,
    normalized.financialCategory.value, normalized.abc.effective, normalized.price.raw,
    normalized.optional.drawingNo, normalized.optional.drawingVersion, normalized.optional.brand,
    normalized.optional.legacyCode, normalized.optional.remark,
    input.rulesetVersion, input.rulesetDigest,
    actor.username, at, at,
  );
  const revisionId = Number(revisionInfo.lastInsertRowid);

  if (!hooks.skipPointerWrite) {
    db.prepare(`
      INSERT INTO md_material_pointer (material_id, current_draft_revision_id, updated_at)
      VALUES ($1, $2, $3)
    `).run(materialId, revisionId, at);
  }

  if (!hooks.skipOccupancyWrite) {
    db.prepare(`
      INSERT INTO md_material_occupancy
        (material_id, name_key, spec_key, state, source, first_revision_id, last_revision_id, created_at)
      VALUES ($1, $2, $3, 'active', 'revision', $4, $4, $5)
    `).run(materialId, keys.nameKey, keys.specKey, revisionId, at);
  }

  if (!hooks.skipReservationConsume) {
    const consumed = db.prepare(`
      UPDATE md_plm_code_reservation
      SET status = 'consumed', material_id = $1, revision_id = $2, consumed_at = $3
      WHERE id = $4 AND status = 'reserved'
    `).run(materialId, revisionId, at, reservation.id);
    if (consumed.changes !== 1) {
      throw miError('MI_RESERVATION_INVALID', '预留消费失败（已被消费或状态变化），整笔回滚', [
        { field: 'reservationId', message: `changes=${consumed.changes}` },
      ]);
    }
  }

  // 归属三件套与物料/版本/占用在**同一事务**：任一失败整笔回滚
  if (folder && input.ownershipWriter) {
    input.ownershipWriter.write({
      materialId,
      revisionId,
      folder,
      homeInbox: input.homeInbox ?? null,
      actor,
      at,
      entryPoint: input.entryPoint,
    });
  }

  const lockVersion = readLockVersion(db, revisionId);

  const result: CreateDraftResult = {
    materialId,
    plmNo: reservation.plmNo,
    revisionId,
    revisionSeq: 1,
    lockVersion,
    status: 'draft',
    name: keys.nameKey,
    spec: keys.specKey,
    projectId: folder?.projectId ?? null,
    folderId: folder?.folderId ?? null,
    replayed: false,
  };

  return { materialId, revisionId, revisionSeq: 1, lockVersion, result };
}
