import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';

 

export type DictItem = {
  id: number;
  dict_code: string;
  item_code: string;
  item_name: string;
  sort_no: number;
  is_active: number;
  extra: string | null;
};

export type Dict = {
  id: number;
  dict_code: string;
  dict_name: string;
  remark: string | null;
  items: DictItem[];
};

/** 获取指定字典的所有启用项 */
export function getDictItems(db: Db, dictCode: string): DictItem[] {
  return db.prepare(`
    SELECT * FROM md_dict_item
    WHERE dict_code = $1 AND is_active = 1
    ORDER BY sort_no
  `).all(dictCode) as DictItem[];
}

/** 获取所有字典（含项） */
export function listDicts(db: Db): Dict[] {
  const dicts = db.prepare('SELECT * FROM md_dict ORDER BY id').all() as Array<{ id: number; dict_code: string; dict_name: string; remark: string | null }>;
  return dicts.map((dict) => ({
    ...dict,
    items: getDictItems(db, dict.dict_code),
  }));
}

/** 获取指定字典项的名称 */
export function getDictItemName(db: Db, dictCode: string, itemCode: string): string {
  const item = db.prepare('SELECT item_name FROM md_dict_item WHERE dict_code = $1 AND item_code = $2').get(dictCode, itemCode) as { item_name: string } | undefined;
  return item?.item_name ?? itemCode;
}

/** 批量获取字典项名称（用于列表展示） */
export function getDictItemNames(db: Db, dictCode: string, itemCodes: string[]): Map<string, string> {
  const inPlaceholders = itemCodes.map((_, i) => `$${i + 2}`).join(', ');
  const items = db.prepare(`
    SELECT item_code, item_name FROM md_dict_item
    WHERE dict_code = $1 AND item_code IN (${inPlaceholders})
  `).all(dictCode, ...itemCodes) as Array<{ item_code: string; item_name: string }>;
  const map = new Map<string, string>();
  for (const item of items) map.set(item.item_code, item.item_name);
  return map;
}

/** 新增字典项（数据 Owner 操作） */
export function createDictItem(db: Db, dictCode: string, itemCode: string, itemName: string, sortNo = 0): void {
  if (!db.prepare('SELECT 1 FROM md_dict WHERE dict_code = $1').get(dictCode)) {
    throw AppError.badRequest(`字典 ${dictCode} 不存在`);
  }
  db.prepare('INSERT INTO md_dict_item (dict_code, item_code, item_name, sort_no) VALUES ($1, $2, $3, $4)').run(dictCode, itemCode, itemName, sortNo);
}

/** 更新字典项（数据 Owner 操作） */
export function updateDictItem(db: Db, id: number, data: { item_name?: string; sort_no?: number; is_active?: number }): void {
  const fields: string[] = [];
  const values: any[] = [];
  if (data.item_name !== undefined) { fields.push(`item_name = $${values.length + 1}`); values.push(data.item_name); }
  if (data.sort_no !== undefined) { fields.push(`sort_no = $${values.length + 1}`); values.push(data.sort_no); }
  if (data.is_active !== undefined) { fields.push(`is_active = $${values.length + 1}`); values.push(data.is_active); }
  if (!fields.length) return;
  const idPlaceholder = `$${values.length + 1}`;
  values.push(id);
  db.prepare(`UPDATE md_dict_item SET ${fields.join(', ')} WHERE id = ${idPlaceholder}`).run(...values);
}
