import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { findMaterial, type Material } from './service';
import { assertEntityEditable, type Subject } from '../workspace/material-visibility';

 

/** 行内编辑允许的字段（沿用原范围，不因本次修复而放宽） */
export const INLINE_EDITABLE_FIELDS = [
  'mat_name', 'mat_spec', 'mat_group_id', 'sup_type', 'ctrl_level',
  'drawing_no', 'drawing_ver', 'brand', 'is_key_part', 'legacy_code',
] as const;

/** 变更单允许修改的字段（attr 类） */
export const CHANGE_ATTR_FIELDS = [
  'mat_name', 'mat_spec', 'mat_type', 'sup_type', 'mat_prop', 'base_uom', 'ctrl_level',
  'drawing_no', 'drawing_ver', 'brand', 'is_key_part', 'legacy_code', 'lc_stage',
] as const;

/** 只有草稿可以改业务字段。其余状态一律拒绝，不存在"发布后还能改一点"的例外。 */
export const MATERIAL_WRITABLE_STATUS = 'draft' as const;

const STATUS_LABEL: Record<string, string> = {
  draft: '草稿',
  pending_code: '已提交待发号',
  active: '已发号',
  disabled: '已停用',
  scrapped: '已报废（终态）',
  merged: '已归并',
};

export function materialStatusLabel(status: string): string {
  return STATUS_LABEL[status] ?? status;
}

 
function rejectionDetail(material: Material): string {
  const code = material.mat_code ?? `id=${material.id}`;
  const version = material.current_version ? `，当前版本 ${material.current_version}` : '';
  return `「${materialStatusLabel(material.status)}」状态的物料不可修改主档字段（料号 ${code}${version}）。`
    + `当前系统只允许草稿修改；已提交或已发号后没有可编辑副本——升版只登记新版本号，不会生成可修改的版本内容。`
    + `需要变更时请按《发布后变更替代流程》处理。`;
}

/**
 * 断言物料主档字段可写。返回已读取的物料，避免调用方重复查库。
 *
 * @param entry 调用入口标识，写进错误信息便于定位是哪条旁路
 */
export function assertMaterialFieldWritable(db: Db, id: number, entry: string): Material {
  const material = findMaterial(db, id);
  if (material.status === MATERIAL_WRITABLE_STATUS) return material;
  throw AppError.conflict(`${rejectionDetail(material)}（入口：${entry}）`);
}

/** 字段白名单断言：所有写入口共用，避免某条路径偷偷放开字段 */
export function assertFieldAllowed(field: string, allowed: readonly string[], entry: string): void {
  if (!allowed.includes(field)) {
    throw AppError.badRequest(`字段 ${field} 不允许经「${entry}」修改；允许的字段：${allowed.join('、')}`);
  }
}

/**
 * 批量入口的逐行预检。
 *
 * 事务口径与改造前一致：整批原子。任一行不可写时整批不落库，
 * 但必须逐行说明结果——不能只丢一句"批量失败"，否则调用方不知道哪几条被保护了。
 */
export type BatchDiagnostic = { id: number; ok: boolean; reason: string };

export function preflightBatch(
  db: Db,
  ids: number[],
  entry: string,
  subject?: Subject,
): { writable: Material[]; diagnostics: BatchDiagnostic[] } {
  const writable: Material[] = [];
  const diagnostics: BatchDiagnostic[] = [];
  for (const id of ids) {
    try {
       
      if (subject) assertEntityEditable(db, subject, 'material', id);
      const material = assertMaterialFieldWritable(db, id, entry);
      writable.push(material);
      diagnostics.push({ id, ok: true, reason: `草稿可修改（料号 ${material.mat_code ?? id}）` });
    } catch (error) {
      const reason = error instanceof AppError ? error.detail : String(error);
      diagnostics.push({ id, ok: false, reason });
    }
  }
  return { writable, diagnostics };
}

/** 把逐行诊断转成结构化 409，供批量入口统一抛出 */
export function batchRejection(diagnostics: BatchDiagnostic[], entry: string): AppError {
  const rejected = diagnostics.filter((row) => !row.ok);
  return AppError.conflict(
    `批量操作被拒绝：${rejected.length} / ${diagnostics.length} 条不可修改，整批已回滚、未写入任何数据（入口：${entry}）。`,
    diagnostics.map((row) => ({
      field: `id=${row.id}`,
      message: row.ok ? `${row.reason}；因同批存在拒绝项，本条也未写入` : `拒绝：${row.reason}`,
    })),
  );
}
