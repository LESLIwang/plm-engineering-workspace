 
import type { SqlDatabase } from '../../core/db/sqlite';
import { createHash } from 'node:crypto';
import { UOM_OPTIONS } from '../../../shared/uom';
import { ABC_TRACEABILITY_MEANING, MODULE_VERSION, type Abc } from '../../../shared/material-classify';
import { displayCategoryPath } from '../../../shared/material-classify/category-redirect';
import {
  checkMaterialReadReadiness,
  checkMaterialWriteReadiness,
  type MaterialWriteClassification,
  type ReadinessCheck,
} from './readiness';

export const OPTIONS_CONTRACT_VERSION = 'material-v2-options/1.0';

 
export function resolveDataScope(db: SqlDatabase, databasePath: string): string {
  try {
    const row = db
      .prepare("SELECT meta_value FROM md_migration_meta WHERE meta_key = 'trial_scope'")
      .get() as { meta_value: string } | undefined;
    if (row?.meta_value) return `trial:${row.meta_value}`;
  } catch {
    /* 表不存在：按非试用处理 */
  }
  const digest = createHash('sha256').update(String(databasePath || 'unknown')).digest('hex').slice(0, 12);
  return `db:${digest}`;
}

export type MaterialV2TreeNode = {
  key: string;
  label: string;
  path: string;
  leaf: boolean;
  /** 只有快照来源才有末级 nodeId；库里回退的路径没有，提交时留空由 B1 按类型推导 */
  nodeId: string | null;
  engineeringTypeIds: string[];
  /** 该节点下**当前用户可读**的草稿数（含子级） */
  count: number;
  children: MaterialV2TreeNode[];
};

export type MaterialV2Options = {
  contractVersion: string;
  trial: boolean;
   
  dataScope: string;
  canCreate: boolean;
  /** 是否有 material.edit（前端据此显示改名入口；服务端仍会逐次判权） */
  canEdit: boolean;
  context: {
    ruleset: { version: string; digest: string; moduleVersion: string } | null;
    classification: {
      mode: 'approved' | 'fixture' | 'none';
      approved: boolean;
      source: string | null;
      snapshot: { version: string; digest: string } | null;
    };
  };
  readiness: { read: { ready: boolean; checks: ReadinessCheck[] }; write: { ready: boolean; checks: ReadinessCheck[] } };
  engineeringTypes: Array<{
    id: string; code: string; digits: number; name: string;
    defaultFinancialCategory: number; allowedFinancialCategories: number[];
    maturityInitial: string | null;
  }>;
  units: Array<{ code: string; name: string }>;
  supplyRules: { defaultAllowed: string[]; byCategory: Record<string, { allowed: string[]; convert: Record<string, string> }> };
  categoryTree: MaterialV2TreeNode[];
  /** 末级清单（前端按路径/类型选分类时用；`nodeId` 可能为 null） */
  categoryLeaves: Array<{ nodeId: string | null; path: string; engineeringTypeIds: string[] }>;
  /** ABC 选项及追溯含义；单建/预览/批建提示共用 */
  abcOptions: Array<{ value: Abc; meaning: string }>;
  abcPolicy: {
    defaultByFinancialCategory: Record<string, Abc>;
    defaultOtherwise: Abc;
    priceReviewThreshold: string;
    priceReviewMode: 'recommend_review';
  };
};

type SnapshotNode = { nodeId: string; path: string; leaf: boolean; engineeringTypeIds: string[] };

/** 按路径串建树：快照只给路径，不给中间层节点，中间层在这里补齐 */
function buildTree(
  nodes: SnapshotNode[],
  counts: Map<string, number>,
): MaterialV2TreeNode[] {
  const index = new Map<string, MaterialV2TreeNode>();
  const roots: MaterialV2TreeNode[] = [];

  function ensure(path: string, label: string): MaterialV2TreeNode {
    const hit = index.get(path);
    if (hit) return hit;
    const node: MaterialV2TreeNode = {
      key: path, label, path, leaf: false, nodeId: null,
      engineeringTypeIds: [], count: 0, children: [],
    };
    index.set(path, node);
    if (path.includes(' / ')) {
      const parentPath = path.slice(0, path.lastIndexOf(' / '));
      ensure(parentPath, parentPath.slice(parentPath.lastIndexOf(' / ') + 3)).children.push(node);
    } else {
      roots.push(node);
    }
    return node;
  }

  for (const source of nodes) {
    const parts = source.path.split(' / ').filter(Boolean);
    let prefix = '';
    let node: MaterialV2TreeNode | null = null;
    for (const part of parts) {
      prefix = prefix ? `${prefix} / ${part}` : part;
      node = ensure(prefix, part);
    }
    if (!node) continue;
    node.leaf = source.leaf;
    node.nodeId = source.leaf ? source.nodeId : null;
    node.engineeringTypeIds = source.engineeringTypeIds ?? [];
  }

  // 计数从末级向上累加：父节点显示的是"其下全部"
  for (const [path, count] of counts) {
    let cursor: string | null = path;
    while (cursor) {
      const node = index.get(cursor);
      if (node) node.count += count;
      cursor = cursor.includes(' / ') ? cursor.slice(0, cursor.lastIndexOf(' / ')) : null;
    }
  }
  return roots;
}

 
function categoryCounts(db: SqlDatabase): Map<string, number> {
  const rows = db.prepare(`
    SELECT COALESCE(r.category_path_text, pr.category_path_text) AS path, COUNT(*) AS c
    FROM md_material m
    JOIN md_material_pointer p ON p.material_id = m.id
    LEFT JOIN md_material_revision r ON r.id = p.current_draft_revision_id
    LEFT JOIN md_material_revision pr ON pr.id = p.current_published_revision_id
    WHERE m.identity_model = 'stable_v1' AND m.deleted_at IS NULL
      AND COALESCE(r.category_path_text, pr.category_path_text) IS NOT NULL
    GROUP BY COALESCE(r.category_path_text, pr.category_path_text)
  `).all() as Array<{ path: string; c: number }>;
  const map = new Map<string, number>();
  for (const row of rows) {
    // 旧路径并入新路径：计数与列表显示/过滤必须同一套映射，否则树上的数字对不上
    const path = displayCategoryPath(String(row.path ?? '').trim());
    if (!path) continue;
    map.set(path, (map.get(path) ?? 0) + Number(row.c));
  }
  return map;
}

/** 没有批准分类来源时的只读回退：用库里已出现的路径当树 */
function fallbackNodes(db: SqlDatabase, counts: Map<string, number>): SnapshotNode[] {
  return [...counts.keys()].sort().map((path) => ({
    nodeId: path, path, leaf: true, engineeringTypeIds: [],
  }));
}

export function buildMaterialV2Options(
  db: SqlDatabase,
  classification: MaterialWriteClassification | undefined,
  subject: { userId: number; canCreate: boolean; canEdit: boolean },
  databasePath = '',
): MaterialV2Options {
  const read = checkMaterialReadReadiness(db);
  const write = checkMaterialWriteReadiness(db, classification);
  const counts = categoryCounts(db);

  const snapshotNodes: SnapshotNode[] = classification
    ? classification.categorySnapshot.nodes.map((node) => ({
      nodeId: node.nodeId,
      path: node.path,
      leaf: Boolean(node.leaf),
      engineeringTypeIds: [...(node.engineeringTypeIds ?? [])],
    }))
    : fallbackNodes(db, counts);

  const leaves = snapshotNodes
    .filter((node) => node.leaf)
    .map((node) => ({
      nodeId: classification ? node.nodeId : null,
      path: node.path,
      engineeringTypeIds: node.engineeringTypeIds,
    }));

  const pack = classification?.rulePack ?? null;
  const byCategory: MaterialV2Options['supplyRules']['byCategory'] = {};
  if (pack) {
    for (const [category, rule] of Object.entries(pack.supplyRules.byCategory)) {
      byCategory[category] = { allowed: [...rule.allowed], convert: { ...(rule.convert ?? {}) } };
    }
  }

  const approved = Boolean(classification?.approved);
  const source = classification?.source ?? null;
  const mode: 'approved' | 'fixture' | 'none' = !classification
    ? 'none'
    : (source ?? '').startsWith('fixture') ? 'fixture' : 'approved';

  return {
    contractVersion: OPTIONS_CONTRACT_VERSION,
    trial: mode === 'fixture',
    dataScope: resolveDataScope(db, databasePath),
    canCreate: subject.canCreate,
    canEdit: subject.canEdit,
    context: {
      ruleset: pack ? { version: pack.version, digest: pack.digest, moduleVersion: MODULE_VERSION } : null,
      classification: {
        mode,
        approved,
        source,
        snapshot: classification
          ? { version: classification.categorySnapshot.version, digest: classification.categorySnapshot.digest }
          : null,
      },
    },
    readiness: {
      read: { ready: read.ready, checks: read.checks },
      write: { ready: write.ready, checks: write.checks },
    },
    engineeringTypes: pack
      ? pack.engineeringTypes.map((type) => ({
        id: type.id,
        code: type.code,
        digits: type.digits,
        name: type.name,
        defaultFinancialCategory: type.defaultCategory,
        allowedFinancialCategories: [...type.allowedCategories],
        maturityInitial: pack.categoryPolicy.maturityInitialByCategory[String(type.defaultCategory)] ?? null,
      }))
      : [],
    units: UOM_OPTIONS.map((unit) => ({ code: unit.code, name: unit.name })),
    supplyRules: {
      defaultAllowed: pack ? [...pack.supplyRules.defaultAllowed] : [],
      byCategory,
    },
    categoryTree: buildTree(snapshotNodes, counts),
    categoryLeaves: leaves,
    abcOptions: (['A', 'B', 'C'] as const).map((value) => ({
      value,
      meaning: ABC_TRACEABILITY_MEANING[value],
    })),
    abcPolicy: {
      defaultByFinancialCategory: pack ? { ...pack.abcRules.defaultByCategory } : {},
      defaultOtherwise: pack?.abcRules.defaultOtherwise ?? 'B',
      priceReviewThreshold: pack?.abcRules.priceThreshold ?? '3000',
      priceReviewMode: 'recommend_review',
    },
  };
}
