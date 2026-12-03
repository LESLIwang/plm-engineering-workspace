import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { hiddenPredicate } from '../workspace/material-visibility';

 

export type SearchCriteria = {
  /** 关键词（编码/名称/规格模糊匹配） */
  keyword?: string;
  /** 物料编码（精确 + 前缀匹配） */
  mat_code?: string;
  /** 图号（精确 + 前缀匹配） */
  drawing_no?: string;
  /** 物料名称（模糊匹配） */
  mat_name?: string;
  /** 规格型号（模糊匹配） */
  mat_spec?: string;
  /** 物料类型 */
  mat_type?: string;
  /** 财务大类 */
  code_prefix?: string;
  /** 分类节点 */
  mat_group_id?: number;
  /** 管控等级 */
  ctrl_level?: string;
  /** 生命周期阶段 */
  lc_stage?: string;
  /** 供应属性 */
  sup_type?: string;
  /** 是否关键件 */
  is_key_part?: boolean;
  /** 仅显示可用物料（默认排除停用/报废） */
  only_active?: boolean;
  /** 分页 */
  page?: number;
  size?: number;
};

export type SearchResult = {
  items: Array<{
    id: number;
    mat_code: string | null;
    mat_name: string;
    mat_spec: string;
    mat_type: string;
    status: string;
    lc_stage: string;
  }>;
  total: number;
  page: number;
  size: number;
};

/**
 * 搜索物料。
 *
 * @param db 数据库连接
 * @param criteria 搜索条件
 * @returns 搜索结果
 */
export function searchMaterials(
  db: Db,
  criteria: SearchCriteria,
  subject?: { userId: number },
): SearchResult {
  const page = criteria.page ?? 1;
  const size = criteria.size ?? 50;
  const offset = (page - 1) * size;

  const conditions: string[] = ['deleted_at IS NULL'];
  const params: any[] = [];
  /** 追加一个绑定值并返回其 PostgreSQL 位置占位符（$1 起，与 params 下标严格对齐） */
  const bind = (value: any): string => {
    params.push(value);
    return `$${params.length}`;
  };

  // 关键词：编码/名称/规格模糊匹配
  if (criteria.keyword) {
    const kw = `%${criteria.keyword}%`;
    conditions.push(`(mat_code LIKE ${bind(kw)} OR mat_name LIKE ${bind(kw)} OR mat_spec LIKE ${bind(kw)})`);
  }

  // 精确匹配：物料编码（前缀）
  if (criteria.mat_code) {
    conditions.push(`mat_code LIKE ${bind(`${criteria.mat_code}%`)}`);
  }

  // 精确匹配：图号（前缀）
  if (criteria.drawing_no) {
    conditions.push(`drawing_no LIKE ${bind(`${criteria.drawing_no}%`)}`);
  }

  // 模糊匹配：物料名称
  if (criteria.mat_name) {
    conditions.push(`mat_name LIKE ${bind(`%${criteria.mat_name}%`)}`);
  }

  // 模糊匹配：规格型号
  if (criteria.mat_spec) {
    conditions.push(`mat_spec LIKE ${bind(`%${criteria.mat_spec}%`)}`);
  }

  // 硬属性筛选
  if (criteria.mat_type) { conditions.push(`mat_type = ${bind(criteria.mat_type)}`); }
  if (criteria.code_prefix) { conditions.push(`code_prefix = ${bind(criteria.code_prefix)}`); }
  if (criteria.mat_group_id) { conditions.push(`mat_group_id = ${bind(criteria.mat_group_id)}`); }
  if (criteria.ctrl_level) { conditions.push(`ctrl_level = ${bind(criteria.ctrl_level)}`); }
  if (criteria.lc_stage) { conditions.push(`lc_stage = ${bind(criteria.lc_stage)}`); }
  if (criteria.sup_type) { conditions.push(`sup_type = ${bind(criteria.sup_type)}`); }
  if (criteria.is_key_part !== undefined) { conditions.push(`is_key_part = ${bind(criteria.is_key_part ? 1 : 0)}`); }

  // 仅显示可用物料（默认排除停用/报废）
  if (criteria.only_active !== false) {
    conditions.push("status NOT IN ('disabled', 'scrapped')");
  }

   
  if (subject) {
    conditions.push(hiddenPredicate(db, subject, 'material', 'md_material', bind));
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  // LIMIT/OFFSET 接在 where 参数之后，编号随 params 动态推进
  const items = db.prepare(`
    SELECT id, mat_code, mat_name, mat_spec, mat_type, status, lc_stage
    FROM md_material ${where}
    ORDER BY id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}
  `).all(...params, size, offset) as SearchResult['items'];

  const total = (db.prepare(`SELECT COUNT(*) c FROM md_material ${where}`).get(...params) as { c: number }).c;

  return { items, total, page, size };
}
