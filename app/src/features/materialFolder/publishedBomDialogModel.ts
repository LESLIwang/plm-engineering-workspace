import type { VersionNode } from './api';

export type ExactPublishedRevision =
  | { state: 'ready'; revision: VersionNode }
  | { state: 'missing' }
  | { state: 'not-published'; revision: VersionNode };

/**
 * 版本列表已按 materialId 限定后，只允许命中调用方传入的 revisionId。
 * 不读取列表首项、revisionSeq 最大值或“最新已发布”，避免多个已发布修订时串版。
 */
export function selectExactPublishedRevision(
  versions: readonly VersionNode[],
  revisionId: number,
): ExactPublishedRevision {
  const revision = versions.find((item) => item.revisionId === revisionId);
  if (!revision) return { state: 'missing' };
  if (revision.status !== 'published') return { state: 'not-published', revision };
  return { state: 'ready', revision };
}

/** 同一 BOM 行在不同父路径下可重复出现，路径必须包含逐层行 id。 */
export function childRowPath(parentPath: string, rowId: number): string {
  return `${parentPath}/${rowId}`;
}

export function materialRepeatedInPath(
  ancestors: ReadonlyArray<{ materialId: number }>,
  materialId: number,
): boolean {
  return ancestors.some((item) => item.materialId === materialId);
}
