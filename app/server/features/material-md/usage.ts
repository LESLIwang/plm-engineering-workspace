import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { findMaterial } from './service';
import { listBomLines, type BomLine } from './bom';

 

export type UsageNode = {
  bom_id: number;
  bom_no: string;
  parent_mat_id: number;
  parent_mat_code: string;
  parent_mat_name: string;
  qty: number;
  level: number;
  /** 子节点（该 BOM 的父项又被哪些 BOM 引用） */
  children: UsageNode[];
};

/**
 * 反查物料被哪些 BOM 引用，多层展开。
 *
 * @param db 数据库连接
 * @param matId 物料 ID
 * @param maxDepth 最大展开深度（防止循环）
 * @returns 引用树
 */
export function findUsage(db: Db, matId: number, maxDepth = 5): UsageNode[] {
  const visited = new Set<number>();
  return findUsageRecursive(db, matId, 0, maxDepth, visited);
}

function findUsageRecursive(db: Db, matId: number, depth: number, maxDepth: number, visited: Set<number>): UsageNode[] {
  if (depth >= maxDepth) return [];
  if (visited.has(matId)) return [];  // 防止循环

  visited.add(matId);

  // 查找引用该物料的 BOM 行
  const lines = db.prepare(`
    SELECT bl.*, bh.bom_no, bh.parent_mat_id
    FROM bom_line bl
    JOIN bom_header bh ON bh.id = bl.bom_id
    WHERE bl.child_mat_id = $1 AND bh.deleted_at IS NULL
  `).all(matId) as Array<BomLine & { bom_no: string; parent_mat_id: number }>;

  const nodes: UsageNode[] = [];

  for (const line of lines) {
    const parent = findMaterial(db, line.parent_mat_id);
    const node: UsageNode = {
      bom_id: line.bom_id,
      bom_no: line.bom_no,
      parent_mat_id: line.parent_mat_id,
      parent_mat_code: parent.mat_code ?? '',
      parent_mat_name: parent.mat_name,
      qty: line.qty,
      level: depth + 1,
      children: findUsageRecursive(db, line.parent_mat_id, depth + 1, maxDepth, new Set(visited)),
    };
    nodes.push(node);
  }

  return nodes;
}

/** 平铺展开（用于列表展示） */
export function flattenUsage(nodes: UsageNode[]): Array<Omit<UsageNode, 'children'> & { path: string }> {
  const result: Array<Omit<UsageNode, 'children'> & { path: string }> = [];

  const traverse = (node: UsageNode, path: string) => {
    const newPath = path ? `${path} → ${node.parent_mat_name}` : node.parent_mat_name;
    result.push({
      bom_id: node.bom_id,
      bom_no: node.bom_no,
      parent_mat_id: node.parent_mat_id,
      parent_mat_code: node.parent_mat_code,
      parent_mat_name: node.parent_mat_name,
      qty: node.qty,
      level: node.level,
      path: newPath,
    });
    for (const child of node.children) {
      traverse(child, newPath);
    }
  };

  for (const node of nodes) {
    traverse(node, '');
  }

  return result;
}
