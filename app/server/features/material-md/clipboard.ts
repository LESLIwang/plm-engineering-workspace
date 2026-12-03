import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';

 

export type ClipboardItem = {
  id: number;
  user_id: number;
  item_type: string;      // material / bom / document
  item_id: number;
  source: string;         // material-ledger / search / bom / document
  created_at: string;
};

/** 获取当前用户的剪贴板 */
export function getClipboard(db: Db, userId: number): ClipboardItem[] {
  return db.prepare('SELECT * FROM ws_clipboard WHERE user_id = $1 ORDER BY id').all(userId) as ClipboardItem[];
}

/** 复制到剪贴板（默认覆盖：清空已有内容） */
export function copyToClipboard(db: Db, userId: number, items: Array<{ item_type: string; item_id: number; source: string }>, append = false): ClipboardItem[] {
  const at = now();

  db.transaction(() => {
    if (!append) {
      // 覆盖：清空已有内容
      db.prepare('DELETE FROM ws_clipboard WHERE user_id = $1').run(userId);
    }

    // 追加：把对象加入剪贴板（去重：同一 item_type + item_id 不重复）
    for (const item of items) {
      const existing = db.prepare('SELECT 1 FROM ws_clipboard WHERE user_id = $1 AND item_type = $2 AND item_id = $3').get(userId, item.item_type, item.item_id);
      if (!existing) {
        db.prepare('INSERT INTO ws_clipboard (user_id, item_type, item_id, source, created_at) VALUES ($1, $2, $3, $4, $5)').run(userId, item.item_type, item.item_id, item.source, at);
      }
    }
  })();

  return getClipboard(db, userId);
}

/** 剪切到剪贴板（覆盖 + 标记为剪切） */
export function cutToClipboard(db: Db, userId: number, items: Array<{ item_type: string; item_id: number; source: string }>): ClipboardItem[] {
  // 剪切 = 覆盖复制 + 标记（前端据此知道粘贴后要移除源）
  return copyToClipboard(db, userId, items, false);
}

/** 清空剪贴板 */
export function clearClipboard(db: Db, userId: number): void {
  db.prepare('DELETE FROM ws_clipboard WHERE user_id = $1').run(userId);
}

/** 从剪贴板移除指定项 */
export function removeFromClipboard(db: Db, userId: number, itemType: string, itemId: number): void {
  db.prepare('DELETE FROM ws_clipboard WHERE user_id = $1 AND item_type = $2 AND item_id = $3').run(userId, itemType, itemId);
}
