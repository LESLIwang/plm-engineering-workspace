import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';

 

export type ViewConfig = {
  id: number;
  user_id: number;
  view_key: string;       // 如 material-ledger / bom-editor / search
  name: string;           // 方案名（如"默认"、"采购视图"）
  config: string;         // JSON：列顺序/宽度/隐藏/排序
  is_default: number;
  created_at: string;
  updated_at: string;
};

export type LayoutPref = {
  user_id: number;
  layout_key: string;     // 如 three-column / right-panel / tree-expanded
  value: string;          // JSON
  updated_at: string;
};

/** 获取指定视图的列配置列表 */
export function listViewConfigs(db: Db, userId: number, viewKey: string): ViewConfig[] {
  return db.prepare('SELECT * FROM ws_view_config WHERE user_id = $1 AND view_key = $2 ORDER BY is_default DESC, name').all(userId, viewKey) as ViewConfig[];
}

/** 获取指定视图的默认配置 */
export function getDefaultViewConfig(db: Db, userId: number, viewKey: string): ViewConfig | undefined {
  return db.prepare('SELECT * FROM ws_view_config WHERE user_id = $1 AND view_key = $2 AND is_default = 1').get(userId, viewKey) as ViewConfig | undefined;
}

/** 保存列配置（新建或更新） */
export function saveViewConfig(db: Db, userId: number, viewKey: string, name: string, config: string, isDefault = false): ViewConfig {
  const at = now();

  return db.transaction(() => {
    // 如果设为默认，先取消其他默认
    if (isDefault) {
      db.prepare('UPDATE ws_view_config SET is_default = 0 WHERE user_id = $1 AND view_key = $2').run(userId, viewKey);
    }

    // 检查是否已存在同名配置
    const existing = db.prepare('SELECT id FROM ws_view_config WHERE user_id = $1 AND view_key = $2 AND name = $3').get(userId, viewKey, name) as { id: number } | undefined;

    if (existing) {
      // 更新
      db.prepare('UPDATE ws_view_config SET config = $1, is_default = $2, updated_at = $3 WHERE id = $4').run(config, isDefault ? 1 : 0, at, existing.id);
      return db.prepare('SELECT * FROM ws_view_config WHERE id = $1').get(existing.id) as ViewConfig;
    }

    // 新建
    const result = db.prepare(`
      INSERT INTO ws_view_config (user_id, view_key, name, config, is_default, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
    `).run(userId, viewKey, name, config, isDefault ? 1 : 0, at, at);

    return db.prepare('SELECT * FROM ws_view_config WHERE id = $1').get(Number(result.lastInsertRowid)) as ViewConfig;
  })();
}

/** 删除列配置 */
export function deleteViewConfig(db: Db, userId: number, id: number): void {
  db.prepare('DELETE FROM ws_view_config WHERE user_id = $1 AND id = $2').run(userId, id);
}

/** 获取布局偏好 */
export function getLayoutPref(db: Db, userId: number, layoutKey: string): LayoutPref | undefined {
  return db.prepare('SELECT * FROM ws_layout_pref WHERE user_id = $1 AND layout_key = $2').get(userId, layoutKey) as LayoutPref | undefined;
}

/** 设置布局偏好 */
export function setLayoutPref(db: Db, userId: number, layoutKey: string, value: string): void {
  const at = now();
  db.prepare(`
    INSERT INTO ws_layout_pref (user_id, layout_key, value, updated_at)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT(user_id, layout_key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(userId, layoutKey, value, at);
}
