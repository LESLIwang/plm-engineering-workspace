import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';
import { findMaterial } from './service';
import { readAssetForUpdate, resolveNewMaterial } from './erp-attribute';
import { resolveUomOnUpdate } from './uom';
import { assertMaterialFieldWritable } from './write-guard';
import { assertLegacyWritable } from './identity-guard';
import { audit } from './audit';
import { getDictItems } from './dict';
import { checkDuplicate } from './dup-check';

 

export type MaterialChange = {
  id: number;
  change_no: string;
  mat_id: number;
  change_type: string;
  before_value: string | null;
  after_value: string | null;
  reason: string | null;
  status: string;
  operator: string | null;
  created_at: string;
};

/** 生成变更单号：MC-YYYYMMDD-### */
function generateChangeNo(db: Db): string {
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const count = (db.prepare('SELECT COUNT(*) c FROM md_material_change WHERE change_no LIKE $1').get(`MC-${date}-%`) as { c: number }).c;
  return `MC-${date}-${String(count + 1).padStart(3, '0')}`;
}

/** 变更单与普通编辑一样，只能写明确允许的业务属性。执行时再次验证历史草稿。 */
function validateChange(db: Db, matId: number, type: string, value: unknown): Record<string, string | number | null> {
  const material = findMaterial(db, matId);
  if (type !== 'attr' && type !== 'category') throw AppError.badRequest('仅支持属性变更或类目纠错；合并请使用合并流程');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw AppError.badRequest('变更内容必须是字段对象');
  const after = value as Record<string, unknown>;
  const allowed = type === 'category' ? ['mat_group_id'] : [
    'mat_name', 'mat_spec', 'mat_type', 'sup_type', 'mat_prop', 'base_uom', 'ctrl_level',
    'drawing_no', 'drawing_ver', 'brand', 'is_key_part', 'legacy_code', 'lc_stage',
    // 资产标记：变更单是"类目纠错/属性变更"的正规通道，必须能改它；
    // 但改法与台账编辑**同一套规则**（三态解析 + 资产与属性一致性），不是另开一条宽口径。
    'is_fixed_asset',
  ];
  if (!Object.keys(after).length) throw AppError.badRequest('变更内容不能为空');
  const nullable = new Set(['drawing_no', 'drawing_ver', 'brand', 'legacy_code']);
  const dictionaries: Record<string, string> = { mat_type: 'MAT_TYPE', sup_type: 'SUP_TYPE', mat_prop: 'MAT_PROP', ctrl_level: 'CTRL_LEVEL', lc_stage: 'LC_STAGE' };
  const validated: Record<string, string | number | null> = {};
  for (const [key, fieldValue] of Object.entries(after)) {
    if (!allowed.includes(key)) throw AppError.badRequest(`变更不允许修改字段：${key}`);
    if (key === 'mat_group_id') {
      if (!Number.isInteger(fieldValue) || Number(fieldValue) <= 0
        || !db.prepare('SELECT id FROM md_category_node WHERE id = $1 AND deleted_at IS NULL AND is_active = 1').get(fieldValue)) {
        throw AppError.badRequest('目标分类不存在或不可用');
      }
      validated[key] = Number(fieldValue);
    } else if (key === 'is_key_part') {
      // 与建档/编辑同一口径：布尔或 0/1 都收，显式归一；不当真值判断
      if (typeof fieldValue === 'boolean') validated[key] = fieldValue ? 1 : 0;
      else if (fieldValue === 0 || fieldValue === 1) validated[key] = fieldValue;
      else if (fieldValue === '0' || fieldValue === '1') validated[key] = fieldValue === '1' ? 1 : 0;
      else throw AppError.badRequest('关键件标记必须是 是/否（或 true/false、1/0）');
    } else if (key === 'is_fixed_asset') {
      /**
       * 资产标记走 `readAssetForUpdate`：键在就必须能解析，显式 null/空串一律拒绝。
       * 变更单不允许把已确认的资产**退回未确认**——那会让组织表导出突然被拦，
       * 而现场看到的是"昨天还能导，今天说你没确认"。
       */
      const parsed = readAssetForUpdate({ is_fixed_asset: fieldValue });
      if (!parsed.changed) throw AppError.badRequest('变更单里的资产标记不能为空：请明确选 是 或 否');
      validated[key] = parsed.value;
    } else if (key === 'base_uom') {
       
      const normalized = resolveUomOnUpdate(String(fieldValue ?? ''), material.base_uom);
      if (normalized === undefined) continue;
      validated[key] = normalized;
    } else if (fieldValue === null && nullable.has(key)) {
      validated[key] = null;
    } else {
      if (typeof fieldValue !== 'string' || (!nullable.has(key) && !fieldValue.trim())) throw AppError.badRequest(`字段 ${key} 必须是有效文本`);
      if (dictionaries[key] && !getDictItems(db, dictionaries[key]).some(item => item.item_code === fieldValue)) {
        throw AppError.badRequest(`字段 ${key} 不在有效字典中`);
      }
      validated[key] = fieldValue;
    }
  }

  /**
   * 合并后的**完整对象**再校验一次：资产、供应属性、单位三者必须自洽。
   *
   * 只校验"改了什么"不够——一次只改 sup_type 从外购到自制，也能让"资产+自制"这个
   * 非法组合成立。所以拿"原值 + 本次变更"拼出改后的整行去跑同一个规则解析器。
   * 资产仍是未确认（NULL）且本次没动它时，不做资产相关判定（不能替用户猜）。
   */
  const merged = {
    base_uom: (validated.base_uom as string | undefined) ?? material.base_uom,
    sup_type: (validated.sup_type as string | undefined) ?? material.sup_type,
    is_fixed_asset: Object.prototype.hasOwnProperty.call(validated, 'is_fixed_asset')
      ? (validated.is_fixed_asset as 0 | 1)
      : (material.is_fixed_asset === 0 || material.is_fixed_asset === 1 ? material.is_fixed_asset : undefined),
  };
  if (merged.is_fixed_asset !== undefined) {
    // 只用来断言，不取返回值：单位的历史写法必须原样保留（`件` 不能因为一次改名变成 `pcs`），
    // 归一化已经在 base_uom 分支里按"同值丢弃、异值必须 7 项"处理过了。
    resolveNewMaterial({
      base_uom: merged.base_uom, sup_type: merged.sup_type,
      is_fixed_asset: merged.is_fixed_asset, material_name: material.mat_name,
    });
  }

  const dup = checkDuplicate(db, String(validated.mat_type ?? material.mat_type), String(validated.mat_name ?? material.mat_name), String(validated.mat_spec ?? material.mat_spec), matId);
  if (dup.result === 'block') throw AppError.conflict('变更后的物料名称与规格已存在');
  return validated;
}

/** 创建物料变更单 */
export function createMaterialChange(db: Db, matId: number, input: {
  change_type: 'attr' | 'category' | 'merge';
  before_value: unknown;
  after_value: unknown;
  reason: string;
  operator: string;
}): MaterialChange {
   
   
  // 创建阶段就拒绝，避免用户填完一整张单才被告知不可执行。
  assertMaterialFieldWritable(db, matId, 'change-create');
  const after = validateChange(db, matId, input.change_type, input.after_value);
  if (typeof input.reason !== 'string' || !input.reason.trim()) throw AppError.badRequest('请填写变更原因');

  const at = now();
  const changeNo = generateChangeNo(db);

  const result = db.prepare(`
    INSERT INTO md_material_change (change_no, mat_id, change_type, before_value, after_value, reason, status, operator, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, 'draft', $7, $8)
  `).run(
    changeNo, matId, input.change_type,
    JSON.stringify(input.before_value),
    JSON.stringify(after),
    input.reason, input.operator, at,
  );

  // 审计
  audit(db, {
    entity_type: 'material_change',
    entity_id: Number(result.lastInsertRowid),
    action: '创建变更单',
    after_value: { change_no: changeNo, change_type: input.change_type },
    operator: input.operator,
  });

  return db.prepare('SELECT * FROM md_material_change WHERE id = $1').get(Number(result.lastInsertRowid)) as MaterialChange;
}

/** 查询变更单 */
export function findMaterialChange(db: Db, id: number): MaterialChange {
  const change = db.prepare('SELECT * FROM md_material_change WHERE id = $1').get(id) as MaterialChange | undefined;
  if (!change) throw AppError.notFound('变更单不存在');
  return change;
}

/** 查询物料的变更单列表 */
export function listMaterialChanges(db: Db, matId: number): MaterialChange[] {
  return db.prepare('SELECT * FROM md_material_change WHERE mat_id = $1 ORDER BY id DESC').all(matId) as MaterialChange[];
}

/** 执行变更单（应用变更） */
export function executeMaterialChange(db: Db, changeId: number, operator: string): void {
  const change = findMaterialChange(db, changeId);
  if (change.status !== 'draft') throw AppError.conflict('仅 draft 状态可执行');

  // 创建后物料可能已被发布/停用/报废，执行前必须再校验一次。
  // 新模型对象不允许经变更单直写字段（哪怕它现在是草稿）。
  assertLegacyWritable(db, change.mat_id, 'change-execute');
  assertMaterialFieldWritable(db, change.mat_id, 'change-execute');

  const at = now();

  db.transaction(() => {
    // 原子抢占：原来先查 draft 再无条件改 executed，两个人同时点执行会都通过检查，
    // 结果是同一张变更单被应用两次、写两条审计。把"检查 + 改状态"合成一次条件更新。
    const guard = db.prepare("UPDATE md_material_change SET status = 'executed' WHERE id = $1 AND status = 'draft'").run(changeId);
    if (guard.changes === 0) throw AppError.conflict('该变更单已被执行，请刷新后查看最新状态');

    const after = validateChange(db, change.mat_id, change.change_type, JSON.parse(change.after_value ?? '{}'));
    // 应用变更
    if (change.change_type === 'attr') {
      const fields: string[] = [];
      const values: any[] = [];
      for (const [key, value] of Object.entries(after)) {
        fields.push(`${key} = $${values.length + 1}`);
        values.push(value);
      }
      if (fields.length) {
        const atPlaceholder = `$${values.length + 1}`;
        const idPlaceholder = `$${values.length + 2}`;
        values.push(at, change.mat_id);
        db.prepare(`UPDATE md_material SET ${fields.join(', ')}, updated_at = ${atPlaceholder} WHERE id = ${idPlaceholder}`).run(...values);
      }
    } else if (change.change_type === 'category') {
      if (after.mat_group_id) {
        db.prepare('UPDATE md_material SET mat_group_id = $1, updated_at = $2 WHERE id = $3').run(after.mat_group_id, at, change.mat_id);
      }
    }

    // 审计
    audit(db, {
      entity_type: 'material',
      entity_id: change.mat_id,
      action: '变更单执行',
      before_value: JSON.parse(change.before_value ?? 'null'),
      after_value: JSON.parse(change.after_value ?? 'null'),
      operator,
      entry_point: 'POST /md/material-changes/:id/execute',
      reason: change.reason ?? undefined,
    });
  })();
}
