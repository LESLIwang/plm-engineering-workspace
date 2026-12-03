import type { Db } from '../../core/database';
import { AppError, CONFLICT_CODES } from '../../core/errors';
import { now } from '../../core/http';
import { assertUsableCategory } from './category';
import { findMaterial, type Material } from './service';
import { checkDuplicate } from './dup-check';
import { assertLegacyWritable } from './identity-guard';
import {
  INLINE_EDITABLE_FIELDS,
  assertFieldAllowed,
  assertMaterialFieldWritable,
  batchRejection,
  preflightBatch,
} from './write-guard';

 

export type FieldUpdateResult = {
  id: number;
  field: string;
  before: unknown;
  after: unknown;
  /** 写入后的 updated_at，供调用方做下一次并发校验 */
  updated_at: string;
};

/**
 * 单字段写入：白名单 → 查重 → 带版本戳更新。
 * 字段名来自白名单校验，不存在拼接注入面。
 */
function applyFieldUpdate(
  db: Db,
  material: Material,
  field: string,
  value: unknown,
  entry: string,
  expectUpdatedAt?: string,
): FieldUpdateResult {
  assertFieldAllowed(field, INLINE_EDITABLE_FIELDS, entry);

  if (field === 'mat_name' || field === 'mat_spec') {
    const dup = checkDuplicate(
      db,
      material.mat_type,
      field === 'mat_name' ? String(value) : material.mat_name,
      field === 'mat_spec' ? String(value) : material.mat_spec,
      material.id,
    );
    if (dup.result === 'block') {
      throw AppError.conflict(
        '修改后的名称+规格与已有物料重复，禁止修改（不显示命中对象，避免泄露无权访问的物料）',
      );
    }
  }

  // 旧入口身份守卫：新模型对象不允许经行内/批量/批量移动改字段
  assertLegacyWritable(db, material.id, entry);

  const before = (material as unknown as Record<string, unknown>)[field];
  const at = now();
  const guard = expectUpdatedAt ? ' AND updated_at = $4' : '';
  const params: unknown[] = expectUpdatedAt
    ? [value, at, material.id, expectUpdatedAt]
    : [value, at, material.id];

  const result = db
    .prepare(`UPDATE md_material SET ${field} = $1, updated_at = $2 WHERE id = $3${guard}`)
    .run(...params);

  if (result.changes === 0) {
    // 走到这里只有一种可能：校验与写入之间被人改了（或传了过期的版本戳）。
    // 与整条编辑保存同一机器码：前端把行内编辑的这种 409 也按版本冲突提示，不猜文案。
    throw AppError.conflict('该物料已被他人修改，请刷新后重新操作，避免覆盖同事的改动。', undefined, CONFLICT_CODES.materialVersion);
  }

  return { id: material.id, field, before, after: value, updated_at: at };
}

/** 行内编辑：单字段更新 */
export function inlineEditMaterial(
  db: Db,
  id: number,
  field: string,
  value: unknown,
  options: { expectUpdatedAt?: string } = {},
): FieldUpdateResult {
  const material = assertMaterialFieldWritable(db, id, 'inline');
  return applyFieldUpdate(db, material, field, value, 'inline', options.expectUpdatedAt);
}

/**
 * 批量操作：统一修改共有属性。
 *
 * 事务口径沿用改造前：整批原子。任一行被保护时整批回滚，
 * 但返回结构化 409 + 逐行诊断，调用方能看清每一条的结果，不会出现"静默成功一半"。
 */
export function bulkUpdateMaterials(
  db: Db,
  ids: unknown,
  updates: unknown,
  options: { expectUpdatedAt?: Record<string, string>; subject?: { userId: number } } = {},
): FieldUpdateResult[] {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw AppError.badRequest('至少选择一条物料（ids 必须是非空数组）');
  }
  if (!updates || typeof updates !== 'object' || Array.isArray(updates) || Object.keys(updates).length === 0) {
    throw AppError.badRequest('至少指定一个修改字段（updates 必须是非空对象）');
  }

  const normalizedIds = ids.map((raw) => {
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) throw AppError.badRequest(`物料 ID 不合法：${String(raw)}`);
    return id;
  });
  const uniqueIds = [...new Set(normalizedIds)];

  const entries = Object.entries(updates as Record<string, unknown>);
  for (const [field] of entries) assertFieldAllowed(field, INLINE_EDITABLE_FIELDS, 'bulk-update');

  const results: FieldUpdateResult[] = [];

  db.transaction(() => {
    const { diagnostics } = preflightBatch(db, uniqueIds, 'bulk-update', options.subject);
    if (diagnostics.some((row) => !row.ok)) throw batchRejection(diagnostics, 'bulk-update');

    for (const id of uniqueIds) {
      const material = assertMaterialFieldWritable(db, id, 'bulk-update');
      for (const [field, value] of entries) {
        results.push(applyFieldUpdate(db, material, field, value, 'bulk-update', options.expectUpdatedAt?.[String(id)]));
      }
    }
  })();

  return results;
}

/**
 * 批量改分类归属（只改 mat_group_id，编码不变）。
 *
 * 两处历史缺陷一并修掉：
 * 1. 原来不校验物料状态 —— 已发布物料可被批量挪分类，且版本无记录；
 * 2. 原来只校验"节点存在"，不校验是否有效末级 —— 能把物料挪到中间层或 waitgroup 占位节点。
 */
export function bulkMoveCategory(
  db: Db,
  ids: unknown,
  newGroupId: unknown,
  options: { expectUpdatedAt?: Record<string, string>; subject?: { userId: number } } = {},
): FieldUpdateResult[] {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw AppError.badRequest('至少选择一条物料（ids 必须是非空数组）');
  }
  const targetId = Number(newGroupId);
  if (!Number.isInteger(targetId) || targetId <= 0) {
    throw AppError.badRequest('目标分类不合法（new_group_id 必须是正整数）');
  }
  assertUsableCategory(db, targetId, '目标分类');

  const uniqueIds = [...new Set(ids.map((raw) => {
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) throw AppError.badRequest(`物料 ID 不合法：${String(raw)}`);
    return id;
  }))];

  const results: FieldUpdateResult[] = [];

  db.transaction(() => {
    const { diagnostics } = preflightBatch(db, uniqueIds, 'bulk-move', options.subject);
    if (diagnostics.some((row) => !row.ok)) throw batchRejection(diagnostics, 'bulk-move');

    for (const id of uniqueIds) {
      const material = findMaterial(db, id);
      results.push(applyFieldUpdate(db, material, 'mat_group_id', targetId, 'bulk-move', options.expectUpdatedAt?.[String(id)]));
    }
  })();

  return results;
}
