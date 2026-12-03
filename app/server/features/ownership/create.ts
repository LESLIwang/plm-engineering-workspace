import { createHash } from 'node:crypto';
import type { Request } from 'express';
import type { AppConfig } from '../../core/config';
import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { actorOf } from '../../core/actor';
import { readIdempotency } from '../../core/schema-v4';
import { audit } from '../material-md/audit';
import { createMaterial, findMaterial, type CreateMaterialInput, type Material } from '../material-md/service';
import { canReadObject } from '../workspace/acl';
import {
  assertManagedCreateAllowed, auditOwnership, ensureCreatedRef, resolveManagedFolder, writeObjectAnchor,
} from './managed-folder';

 

/** 目录 id：缺省/空串 → null（表示"没选目录"）；给了但不合法 → 400 */
export function parseFolderId(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0 || id > Number.MAX_SAFE_INTEGER) {
    throw AppError.badRequest('目标目录 folder_id 不合法');
  }
  return id;
}

 
export function requireRequestId(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value.length < 8 || value.length > 100) {
    throw AppError.badRequest('缺少有效的 request_id（8–100 字符）：带归属的新建需要幂等编号，重试才能不重复创建');
  }
  return value;
}

/** 发起人：带归属的写入必须知道是谁，不允许匿名（否则无法判目录能力） */
export function requireActor(req: Request): { userId: number; actorName: string } {
  const user = (req as unknown as { user?: { id?: number } }).user;
  const userId = Number(user?.id);
  if (!Number.isInteger(userId) || userId <= 0) throw AppError.unauthorized('请先登录');
  return { userId, actorName: actorOf(req) };
}

/** 新对象归属策略：只对已改造的两个入口生效，默认 compat */
export function ownershipPolicy(config: Partial<AppConfig> | undefined): 'compat' | 'require' {
  return config?.newObjectOwnership === 'require' ? 'require' : 'compat';
}

export type OwnedCreateInput = {
  userId: number;
  /** 审计里的操作人显示名（`actorOf`），与目录建料保持同一写法 */
  actorName: string;
  entryPoint: string;
  folderId: number;
  requestId: string;
  /** 幂等动作名：按入口分开，避免不同入口的 request_id 互相撞车 */
  action: string;
  /** 参数指纹（含目录与业务字段）；同 request_id 指纹不同 → 409 */
  fingerprint: string;
  /**
   * 事务内执行：做行级校验、组装要创建的物料。
   * 抛错 = 整批不写（此刻还没有任何写入，回滚是廉价的）。
   */
  build: () => { inputs: CreateMaterialInput[]; meta?: Record<string, unknown> };
};

export type OwnedCreateResult = {
  materials: Material[];
  ref_ids: number[];
  folder_id: number;
  project_id: number;
  request_id: string;
  replayed: boolean;
  meta: Record<string, unknown>;
};

/** 稳定指纹：字段排序后哈希，同一组参数无论键序如何都得到同一个值 */
export function fingerprintOf(value: unknown): string {
  const canonical = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonical);
    if (input && typeof input === 'object') {
      const source = input as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) out[key] = canonical(source[key]);
      return out;
    }
    return input === undefined ? null : input;
  };
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

/** 重放前复核：目录能力仍在、引用仍在、对象仍可读 —— 撤权后不回放旧结果 */
function assertReplayStillAllowed(db: Db, userId: number, materialIds: number[]): void {
  for (const materialId of materialIds) {
    const row = db
      .prepare('SELECT status FROM md_material WHERE id = $1 AND deleted_at IS NULL')
      .get(materialId) as { status: string } | undefined;
    if (!row || !canReadObject(db, { userId }, { objectType: 'material', objectId: materialId, status: row.status })) {
      throw AppError.forbidden('对象已不可访问，无法重放该请求');
    }
  }
}

export function createMaterialsInManagedFolder(db: Db, input: OwnedCreateInput): OwnedCreateResult {
  const actor = `user:${input.userId}`;

  return db.transaction(() => {
    // 事务内重新取目录上下文：进入即拿写锁，判权与提交看到同一份授权
    const { folderId, projectId } = resolveManagedFolder(db, input.userId, input.folderId);
    assertManagedCreateAllowed(db, input.userId, folderId);

    const recorded = readIdempotency(db, input.userId, input.action, input.requestId);
    if (recorded) {
      if (recorded.fingerprint !== input.fingerprint) {
        throw AppError.conflict('同一 request_id 的提交参数与首次不一致，已拒绝；请换一个新的请求编号');
      }
      const stored = JSON.parse(recorded.result) as {
        material_ids: number[]; ref_ids: number[]; meta?: Record<string, unknown>;
      };
      // 先判权再回放：撤权/摘引用/不可见都不许把旧结果当成功返回
      assertReplayStillAllowed(db, input.userId, stored.material_ids.map(Number));
      for (const materialId of stored.material_ids) {
        const ref = db
          .prepare('SELECT 1 FROM ws_folder_ref WHERE folder_id = $1 AND object_type = $2 AND object_id = $3')
          .get(folderId, 'material', materialId);
        if (!ref) throw AppError.forbidden('引用已变化，无法重放该请求');
      }
      return {
        materials: stored.material_ids.map((id) => findMaterial(db, Number(id))),
        ref_ids: stored.ref_ids.map(Number),
        folder_id: folderId,
        project_id: projectId,
        request_id: input.requestId,
        replayed: true,
        meta: stored.meta ?? {},
      };
    }

    const at = now();
    const { inputs, meta = {} } = input.build();
    if (!inputs.length) throw AppError.badRequest('没有可创建的对象');
    if (inputs.length > 5000) throw AppError.badRequest('一次最多创建5000条');

    const materials: Material[] = [];
    const refIds: number[] = [];
    for (const item of inputs) {
      // 目录建料那条路径的注释同样适用：createMaterial 内部不写归属，这里补上
      const material = createMaterial(db, item);
      writeObjectAnchor(db, {
        objectType: 'material', objectId: material.id, projectId, folderId, at, label: '物料',
      });
      const ref = ensureCreatedRef(db, {
        folderId, objectType: 'material', objectId: material.id, actor, at,
      });
      audit(db, {
        entity_type: 'material',
        entity_id: material.id,
        action: 'create_in_folder',
        after_value: {
          mat_code: material.mat_code, mat_name: material.mat_name, mat_spec: material.mat_spec,
          mat_type: material.mat_type, mat_group_id: material.mat_group_id, base_uom: material.base_uom,
          ctrl_level: material.ctrl_level, status: material.status,
          folder_id: folderId, project_id: projectId, request_id: input.requestId,
        },
        operator: input.actorName,
        entry_point: input.entryPoint,
      });
      auditOwnership(db, {
        objectType: 'material', objectId: material.id, projectId, folderId,
        refId: ref.refId, actor, entryPoint: input.entryPoint, refCreated: ref.created,
      });
      materials.push(material);
      refIds.push(ref.refId);
    }

    db.prepare(
      'INSERT INTO ws_idempotency (user_id, action, request_id, fingerprint, result, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
    ).run(
      input.userId, input.action, input.requestId, input.fingerprint,
      JSON.stringify({ material_ids: materials.map((m) => m.id), ref_ids: refIds, meta }),
      at,
    );

    return {
      materials, ref_ids: refIds, folder_id: folderId, project_id: projectId,
      request_id: input.requestId, replayed: false, meta,
    };
  }).immediate();
}
