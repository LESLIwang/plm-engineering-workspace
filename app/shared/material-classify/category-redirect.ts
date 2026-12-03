/**
 * 技术分类的**旧路径重定向**（UX-H2）。
 *
 * 用户把分类树改成了：
 *   结构件 / 加工件、结构件 / 标准件、定制件（顶层）
 * 并删除了「机械件」这一展示层与「结构件 / 骨架」。
 *
 * 已有物料（旧样例 `n-frame` 等）**不删除、不改写**：
 * 读的时候把旧路径映到新路径上显示与归类；写的时候只接受新路径。
 * 真正的数据搬迁由独立迁移脚本在获批后执行（见 fix2 文档），不在本函数里做。
 */
export const LEGACY_CATEGORY_REDIRECTS: Readonly<Record<string, string>> = {
  '结构件 / 骨架': '结构件 / 加工件',
  '机械件 / 加工件 / 机加工件': '结构件 / 加工件',
  '机械件 / 加工件 / 标准件': '结构件 / 标准件',
  '机械件 / 加工件 / 定制件': '定制件',
};

/** 展示用：把旧路径换成新路径；新路径原样返回 */
export function displayCategoryPath(path: string | null | undefined): string | null {
  if (!path) return null;
  const normalized = path.split('/').map((part) => part.trim()).filter(Boolean).join(' / ');
  return LEGACY_CATEGORY_REDIRECTS[normalized] ?? normalized;
}

/**
 * 过滤用：按目标路径查物料时，要把**所有会被显示成该路径的旧路径**一并算进去，
 * 否则用户点「结构件 / 加工件」会看不到历史骨架件。
 */
export function categoryPathCandidates(path: string): string[] {
  const normalized = path.split('/').map((part) => part.trim()).filter(Boolean).join(' / ');
  const out = new Set<string>([normalized]);
  for (const [legacy, target] of Object.entries(LEGACY_CATEGORY_REDIRECTS)) {
    if (target === normalized) out.add(legacy);
  }
  return [...out];
}
