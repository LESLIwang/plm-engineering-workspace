/**
 * 批量粘贴里的**技术分类**容错解析（B3D-FIX1）。
 *
 * 三条与总控对齐的规矩：
 *  1. 只对**分类路径**做规整：按 `/` 分段、每段 trim、丢掉空段（因此 `A / B`、`A/B`、
 *     ` A /  B ` 等价）。**不**对物料名称/规格做任何折叠。
 *  2. 唯一叶子名可以解析；同名叶子**必须**报候选完整路径，禁止"取第一个"。
 *  3. 工程类型约束先参与筛选：筛完仍须唯一，否则按重名/不存在处理。
 *
 * 这里只产出候选 `nodeId`；**提交时仍由服务端按快照复核**，前端解析不是授权。
 */
export type CategoryLeafRef = {
  nodeId: string | null;
  path: string;
  engineeringTypeIds: string[];
};

export type CategoryResolution =
  | { ok: true; node: CategoryLeafRef; via: 'path' | 'leaf' }
  | {
    ok: false;
    kind: 'empty' | 'not_found' | 'ambiguous' | 'type_mismatch' | 'no_node';
    message: string;
    candidates: string[];
  };

/** 仅规整分类路径：分段 trim + 忽略斜杠两侧空白；不做大小写/全角折叠 */
export function normalizeCategoryPath(raw: string): string {
  return String(raw ?? '')
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .join(' / ');
}

function leafLabel(path: string): string {
  const parts = path.split(' / ');
  return parts[parts.length - 1] ?? path;
}

export function resolveCategoryInput(
  raw: string,
  leaves: readonly CategoryLeafRef[],
  engineeringTypeId: string,
): CategoryResolution {
  const normalized = normalizeCategoryPath(raw);
  if (!normalized) {
    return { ok: false, kind: 'empty', message: '缺少技术分类', candidates: [] };
  }

  // 工程类型筛选：没有类型时不筛选（调用方会先报"缺少工程类型"）
  const allowed = engineeringTypeId
    ? leaves.filter((leaf) => leaf.engineeringTypeIds.length === 0 || leaf.engineeringTypeIds.includes(engineeringTypeId))
    : [...leaves];
  const allowedPaths = allowed.map((leaf) => leaf.path);
  const sample = allowedPaths.slice(0, 3).join(' ／ ');

  const exact = allowed.find((leaf) => normalizeCategoryPath(leaf.path) === normalized);
  if (exact) {
    if (!exact.nodeId) {
      return { ok: false, kind: 'no_node', message: `分类「${exact.path}」没有可提交的末级标识，请换一个末级分类`, candidates: [exact.path] };
    }
    return { ok: true, node: exact, via: 'path' };
  }

  // 路径存在但被工程类型排除：给出"存在但不适用"的明确答复，而不是笼统的"找不到"
  const otherType = leaves.find((leaf) => normalizeCategoryPath(leaf.path) === normalized);
  if (otherType) {
    return {
      ok: false,
      kind: 'type_mismatch',
      message: `分类「${otherType.path}」存在，但不适用于当前工程类型${sample ? `；该类型可用：${sample}` : ''}`,
      candidates: [otherType.path],
    };
  }

  // 唯一叶子名可解析
  const label = leafLabel(normalized);
  const byLabel = allowed.filter((leaf) => leafLabel(leaf.path) === label);
  if (byLabel.length === 1) {
    const node = byLabel[0]!;
    if (!node.nodeId) {
      return { ok: false, kind: 'no_node', message: `分类「${node.path}」没有可提交的末级标识，请换一个末级分类`, candidates: [node.path] };
    }
    return { ok: true, node, via: 'leaf' };
  }
  if (byLabel.length > 1) {
    return {
      ok: false,
      kind: 'ambiguous',
      message: `「${label}」在该工程类型下有 ${byLabel.length} 个同名末级分类，请填写完整路径`,
      candidates: byLabel.map((leaf) => leaf.path),
    };
  }
  return {
    ok: false,
    kind: 'not_found',
    message: `未知技术分类「${raw}」${sample ? `；可复制示例：${allowedPaths[0]}` : '；该工程类型暂无可用分类'}`,
    candidates: allowedPaths.slice(0, 12),
  };
}
