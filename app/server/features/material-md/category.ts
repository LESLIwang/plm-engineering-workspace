import type { Db } from '../../core/database';
import { AppError } from '../../core/errors';
import { now } from '../../core/http';

 

export type CategoryNode = {
  id: number;
  parent_id: number | null;
  node_code: string;
  node_name: string;
  level_path: string;
  depth: number;
  is_active: number;
  source: string;
  created_at: string;
  deleted_at: string | null;
   
  selectable?: boolean;
};

 
export function isPlaceholderCategory(node: { node_code?: string | null; node_name?: string | null } | null | undefined): boolean {
  if (!node) return false;
  return /^waitgroup$/i.test(String(node.node_code ?? '')) || String(node.node_name ?? '') === '待分类';
}

/** 获取所有分类节点（树形结构） */
export function listCategoryTree(db: Db): CategoryNode[] {
  const nodes = db.prepare(`
    SELECT * FROM md_category_node
    WHERE deleted_at IS NULL AND is_active = 1
    ORDER BY level_path
  `).all() as CategoryNode[];
  return withSelectable(nodes);
}

/** 给节点补 selectable（有效末级且非占位）。导入预览也走这一份，保证前后口径一致。 */
function withSelectable(nodes: CategoryNode[]): CategoryNode[] {
  const parentIds = new Set(nodes.map((node) => node.parent_id).filter((id): id is number => id !== null));
  return nodes.map((node) => ({
    ...node,
    selectable: !parentIds.has(node.id) && !isPlaceholderCategory(node),
  }));
}

/** 获取指定节点的子节点 */
export function getChildren(db: Db, parentId: number | null): CategoryNode[] {
  if (parentId === null) {
    return db.prepare('SELECT * FROM md_category_node WHERE parent_id IS NULL AND deleted_at IS NULL AND is_active = 1 ORDER BY level_path').all() as CategoryNode[];
  }
  return db.prepare('SELECT * FROM md_category_node WHERE parent_id = $1 AND deleted_at IS NULL AND is_active = 1 ORDER BY level_path').all(parentId) as CategoryNode[];
}

/** 获取指定节点 */
export function getNode(db: Db, id: number): CategoryNode | undefined {
  return db.prepare('SELECT * FROM md_category_node WHERE id = $1 AND deleted_at IS NULL').get(id) as CategoryNode | undefined;
}

/** 创建分类节点 */
export function createNode(db: Db, data: {
  parent_id: number | null;
  node_code: string;
  node_name: string;
  source?: string;
}): CategoryNode {
  const at = now();

  // 计算 level_path 和 depth
  let level_path: string;
  let depth: number;
  if (data.parent_id === null) {
    // 根节点
    level_path = data.node_code;
    depth = 1;
  } else {
    const parent = getNode(db, data.parent_id);
    if (!parent) throw AppError.badRequest('父节点不存在');
    level_path = `${parent.level_path}.${data.node_code}`;
    depth = parent.depth + 1;
  }

  const result = db.prepare(`
    INSERT INTO md_category_node (parent_id, node_code, node_name, level_path, depth, source, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
  `).run(data.parent_id, data.node_code, data.node_name, level_path, depth, data.source ?? 'custom', at);

  return getNode(db, Number(result.lastInsertRowid))!;
}

/** 更新分类节点（名称） */
export function updateNode(db: Db, id: number, nodeName: string): void {
  db.prepare('UPDATE md_category_node SET node_name = $1 WHERE id = $2').run(nodeName, id);
}

/** 删除分类节点（软删除，需无子节点且无物料引用） */
export function deleteNode(db: Db, id: number): void {
  // 检查是否有子节点
  const children = db.prepare('SELECT COUNT(*) c FROM md_category_node WHERE parent_id = $1 AND deleted_at IS NULL').get(id) as { c: number };
  if (children.c > 0) throw AppError.conflict('该分类下还有子节点，无法删除');

  // 检查是否有物料引用
  const materials = db.prepare('SELECT COUNT(*) c FROM md_material WHERE mat_group_id = $1 AND deleted_at IS NULL').get(id) as { c: number };
  if (materials.c > 0) throw AppError.conflict('该分类下还有物料，无法删除');

  db.prepare('UPDATE md_category_node SET deleted_at = $1 WHERE id = $2').run(now(), id);
}

/** 移动分类节点（调整归属） */
export function moveNode(db: Db, id: number, newParentId: number | null): void {
  db.transaction(() => {
  const node = getNode(db, id);
  if (!node) throw AppError.badRequest('节点不存在');

  // 计算新的 level_path 和 depth
  let level_path: string;
  let depth: number;
  if (newParentId === null) {
    level_path = node.node_code;
    depth = 1;
  } else {
    const parent = getNode(db, newParentId);
    if (!parent) throw AppError.badRequest('目标父节点不存在');
    const ancestors = new Set<number>();
    let ancestor: CategoryNode | undefined = parent;
    while (ancestor) {
      if (ancestor.id === id) throw AppError.conflict('不能将分类移动到自身或其后代');
      if (ancestors.has(ancestor.id)) throw AppError.conflict('分类树存在循环，请先修复分类关系');
      ancestors.add(ancestor.id);
      ancestor = ancestor.parent_id === null ? undefined : getNode(db, ancestor.parent_id);
    }
    level_path = `${parent.level_path}.${node.node_code}`;
    depth = parent.depth + 1;
  }

  // 更新当前节点
  db.prepare('UPDATE md_category_node SET parent_id = $1, level_path = $2, depth = $3 WHERE id = $4').run(newParentId, level_path, depth, id);

  // 所有未删除后代都要更新，包括停用的分类；一处失败回滚整棵子树。
  const seen = new Set<number>([id]);
  const updateChildren = (parentId: number, parentPath: string, parentDepth: number) => {
    const children = db.prepare('SELECT * FROM md_category_node WHERE parent_id = $1 AND deleted_at IS NULL').all(parentId) as CategoryNode[];
    for (const child of children) {
      if (seen.has(child.id)) throw AppError.conflict('分类树存在循环，请先修复分类关系');
      seen.add(child.id);
      const childPath = `${parentPath}.${child.node_code}`;
      db.prepare('UPDATE md_category_node SET level_path = $1, depth = $2 WHERE id = $3').run(childPath, parentDepth + 1, child.id);
      updateChildren(child.id, childPath, parentDepth + 1);
    }
  };
  updateChildren(id, level_path, depth);
  })();
}


/**
 * 是否为末级分类（下面没有启用的子节点）。
 *
 * 为什么要单独判：物料挂在非末级分类上，分类树就失去意义了 ——
 * 统计按「102 标准件」还是「1020104 内六角沉头螺钉」算，永远说不清。
 */
export function isLeafCategory(db: Db, id: number): boolean {
  const row = db.prepare(
    'SELECT COUNT(*) c FROM md_category_node WHERE parent_id = $1 AND deleted_at IS NULL AND is_active = 1',
  ).get(id) as { c: number };
  return row.c === 0;
}

/**
 * 断言某分类可用于挂物料：必须存在、启用、且是末级。
 *
 * 报错要带够信息 —— 只说「分类非法」，填表的人不知道该改哪。
 */
export function assertUsableCategory(db: Db, id: number | null | undefined, who: string): CategoryNode {
  if (id === null || id === undefined || !Number.isInteger(Number(id)) || Number(id) <= 0) {
    throw AppError.badRequest(`${who}：未选择物料分类。物料必须挂在分类树的具体末级分类上。`);
  }
  const node = getNode(db, Number(id));
  if (!node) throw AppError.badRequest(`${who}：分类不存在（id=${id}）。`);
  if (!node.is_active) throw AppError.badRequest(`${who}：分类「${node.node_name}」已停用。`);

  if (isPlaceholderCategory(node)) {
    // 这是最关键的一条：不拦的话，"待分类"会被当成一个正常的末级分类用下去。
    throw AppError.badRequest(
      `${who}：「${node.node_code} ${node.node_name}」是 ERP 的「待分类」占位节点，不能把物料挂在这里。`
      + '它表示"还没归类"，不是一类物料。请选一个具体的末级分类；'
      + '若确实没有合适的，请先让管理员在分类树里补一个。',
    );
  }

  const children = db.prepare(
    'SELECT node_code, node_name FROM md_category_node WHERE parent_id = $1 AND deleted_at IS NULL AND is_active = 1 ORDER BY node_code LIMIT 3',
  ).all(node.id) as Array<{ node_code: string; node_name: string }>;
  if (children.length > 0) {
    const sample = children.map((c) => `${c.node_code} ${c.node_name}`).join('、');
    throw AppError.badRequest(
      `${who}：「${node.node_code} ${node.node_name}」不是末级分类（下面还有 ${children.length} 个子分类，如 ${sample}）。`
      + '物料必须挂到末级分类，否则按分类统计会串账。',
    );
  }
  return node;
}

 
export type CategoryImportRow = { code: string; name: string; parent_code?: string | null };

export type CategoryImportResult = {
  committed: boolean;
  total: number;
  created: number;
  updated: number;
  unchanged: number;
  errors: Array<{ code: string; name: string; reason: string }>;
  leaves: number;
  depthDistribution: Record<string, number>;
};

export function importCategoryTree(db: Db, rows: CategoryImportRow[], commit: boolean): CategoryImportResult {
  if (!Array.isArray(rows) || !rows.length) throw AppError.badRequest('分类数据为空');
  if (rows.length > 2000) throw AppError.badRequest('一次最多导入 2000 个分类节点');

  const existing = listCategoryTree(db);
  const byCode = new Map(existing.map((node) => [node.node_code, node]));
  const codeById = new Map(existing.map((node) => [node.id, node.node_code]));
  /** 现有节点 → 父节点编码（干跑时要用它判断"父节点是否变化"） */
  const existingParentCode = (node: CategoryNode): string =>
    node.parent_id === null ? '' : (codeById.get(node.parent_id) ?? '');

  const errors: Array<{ code: string; name: string; reason: string }> = [];

  // ── 全量静态校验
  const seen = new Set<string>();
  const codeSet = new Set(rows.map((row) => String(row.code ?? '').trim()));
  for (const raw of rows) {
    const code = String(raw.code ?? '').trim();
    const name = String(raw.name ?? '').trim();
    const parentCode = raw.parent_code == null ? '' : String(raw.parent_code).trim();

    if (!code) { errors.push({ code: '(空)', name, reason: '分类编码为空' }); continue; }
    if (!name) { errors.push({ code, name, reason: '分类名称为空' }); continue; }
    if (seen.has(code)) { errors.push({ code, name, reason: '同一批数据里编码重复' }); continue; }
    seen.add(code);
    if (parentCode && parentCode === code) { errors.push({ code, name, reason: '父节点是自己' }); continue; }
    if (parentCode && !codeSet.has(parentCode) && !byCode.has(parentCode)) {
      errors.push({ code, name, reason: `父节点 ${parentCode} 不在本批数据、也不在现有分类树中（不自动挂到根节点）` });
    }
  }
  if (errors.length) {
    // 有结构性错误就整体不落库：半个分类树比没有更糟
    return summarize(false, rows.length, 0, 0, 0, errors, existing);
  }

  // ── 先算计划（干跑与落库共用同一份判断，避免"预演说 0 条、实际建 180 条"）
  const ordered = [...rows].sort((a, b) => String(a.code).length - String(b.code).length);
  type Step = { code: string; name: string; parentCode: string; action: 'create' | 'update' | 'unchanged' };
  const plan: Step[] = [];

  for (const raw of ordered) {
    const code = String(raw.code).trim();
    const name = String(raw.name).trim();
    const parentCode = raw.parent_code == null ? '' : String(raw.parent_code).trim();
    const hit = byCode.get(code);
    if (!hit) {
      plan.push({ code, name, parentCode, action: 'create' });
      continue;
    }
    const nameChanged = hit.node_name !== name;
    const parentChanged = existingParentCode(hit) !== parentCode;
    plan.push({ code, name, parentCode, action: nameChanged || parentChanged ? 'update' : 'unchanged' });
  }

  const created = plan.filter((step) => step.action === 'create').length;
  const updated = plan.filter((step) => step.action === 'update').length;
  const unchanged = plan.filter((step) => step.action === 'unchanged').length;

  // ── 干跑到此为止；落库才执行
  if (commit) {
    db.transaction(() => {
      // 父节点必须先落库，故按层级从浅到深
      for (const step of plan) {
        if (step.action === 'create') {
          const parentId = step.parentCode ? (byCode.get(step.parentCode)?.id ?? null) : null;
          if (step.parentCode && parentId === null) {
            errors.push({ code: step.code, name: step.name, reason: `父节点 ${step.parentCode} 解析失败` });
            continue;
          }
          const node = createNode(db, { parent_id: parentId, node_code: step.code, node_name: step.name, source: 'erp' });
          byCode.set(step.code, node);
        } else if (step.action === 'update') {
          const hit = byCode.get(step.code)!;
          if (hit.node_name !== step.name) {
            db.prepare('UPDATE md_category_node SET node_name = $1 WHERE id = $2').run(step.name, hit.id);
          }
          const parentId = step.parentCode ? (byCode.get(step.parentCode)?.id ?? null) : null;
          if (existingParentCode(hit) !== step.parentCode) {
            if (step.parentCode && parentId === null) {
              errors.push({ code: step.code, name: step.name, reason: `父节点 ${step.parentCode} 解析失败` });
              continue;
            }
            moveNode(db, hit.id, parentId);
          }
          byCode.set(step.code, { ...hit, node_name: step.name, parent_id: parentId });
        }
      }
    })();
  }

  const after = commit ? listCategoryTree(db) : previewTree(existing, plan);
  return summarize(commit, rows.length, created, updated, unchanged, errors, after);
}

/** 干跑时用"现有节点 + 计划"拼出导入后的树形，供末级数与层级分布统计 */
function previewTree(existing: CategoryNode[], plan: Array<{ code: string; name: string; parentCode: string; action: string }>): CategoryNode[] {
  const codeById = new Map(existing.map((node) => [node.id, node.node_code]));
  const parentCodeOf = new Map<string, string>();
  const depthOf = new Map<string, number>();
  const nameOf = new Map<string, string>();
  for (const node of existing) {
    parentCodeOf.set(node.node_code, node.parent_id === null ? '' : (codeById.get(node.parent_id) ?? ''));
    depthOf.set(node.node_code, node.depth);
    nameOf.set(node.node_code, node.node_name);
  }
  for (const step of plan) {
    parentCodeOf.set(step.code, step.parentCode);
    nameOf.set(step.code, step.name);
    const parentDepth = step.parentCode ? (depthOf.get(step.parentCode) ?? 0) : 0;
    depthOf.set(step.code, parentDepth + 1);
  }
  // id 必须按"编码 → id"映射，不能按数组下标平移：
  // 否则兄弟节点的 parent_id 会指到别的兄弟，末级数就算错了（干跑报 3 个末级，实际 2 个）
  const codes = [...parentCodeOf.keys()];
  const idOf = new Map(codes.map((code, index) => [code, index + 1]));
  return codes.map((code) => {
    const parentCode = parentCodeOf.get(code) ?? '';
    return {
      id: idOf.get(code)!,
      parent_id: parentCode ? (idOf.get(parentCode) ?? null) : null,
      node_code: code,
      node_name: nameOf.get(code) ?? '',
      level_path: code,
      depth: depthOf.get(code) ?? 1,
      is_active: 1,
      source: 'preview',
      created_at: '',
      deleted_at: null,
      selectable: false,   // 占位：previewTree 结果只用于干跑统计，不给前端选
    };
  });
}

function summarize(
  committed: boolean, total: number, created: number, updated: number, unchanged: number,
  errors: Array<{ code: string; name: string; reason: string }>, nodes: CategoryNode[],
): CategoryImportResult {
  const parentIds = new Set(nodes.map((node) => node.parent_id).filter((id): id is number => id !== null));
  const leaves = nodes.filter((node) => !parentIds.has(node.id)).length;
  const depthDistribution: Record<string, number> = {};
  for (const node of nodes) {
    const key = `第${node.depth}层`;
    depthDistribution[key] = (depthDistribution[key] ?? 0) + 1;
  }
  return { committed, total, created, updated, unchanged, errors, leaves, depthDistribution };
}
