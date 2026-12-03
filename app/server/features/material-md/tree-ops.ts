import type { Db } from '../../core/database';
import { assertUsableCategory, getChildren, type CategoryNode } from './category';
import { assertMaterialFieldWritable } from './write-guard';
import { assertLegacyWritable } from './identity-guard';

 

/** 展开全部层级（带深度限制） */
export function expandAll(db: Db, rootId: number | null, maxDepth = 20): CategoryNode[] {
  const result: CategoryNode[] = [];

  const traverse = (parentId: number | null, depth: number) => {
    if (depth > maxDepth) return;

    const children = getChildren(db, parentId);
    for (const child of children) {
      result.push(child);
      traverse(child.id, depth + 1);
    }
  };

  traverse(rootId, 0);
  return result;
}

 
export function dragMoveMaterial(db: Db, materialId: number, newGroupId: number): { before: number | null; after: number } {
  assertLegacyWritable(db, materialId, 'drag-move');
  const material = assertMaterialFieldWritable(db, materialId, 'drag-move');
  assertUsableCategory(db, newGroupId, '目标分类');
  db.prepare('UPDATE md_material SET mat_group_id = $1, updated_at = $2 WHERE id = $3')
    .run(newGroupId, new Date().toISOString(), materialId);
  return { before: material.mat_group_id, after: newGroupId };
}

/** 粘贴位置限制：不允许把引用粘贴回其原始位置 */
export function canPasteToLocation(db: Db, materialId: number, targetGroupId: number): boolean {
  const material = db.prepare('SELECT mat_group_id FROM md_material WHERE id = $1').get(materialId) as { mat_group_id: number } | undefined;
  if (!material) return false;

  // 不允许粘贴回原始位置
  return material.mat_group_id !== targetGroupId;
}
