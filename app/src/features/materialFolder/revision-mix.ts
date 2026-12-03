 
export type RevisionLike = { status?: 'draft' | 'published' | 'frozen' };

export function revisionMix(revisions: RevisionLike[]): {
  published: number; draft: number; frozen: number; label: string;
} {
  const draftRows = revisions.filter((rev) => rev.status === 'draft' || rev.status === 'frozen');
  const draft = draftRows.length;
  const frozen = draftRows.filter((rev) => rev.status === 'frozen').length;
  // 老接口拿不到 status 时按已发布计：候选列表本来就是"已发布 + 当前草稿"，
  // 只有明确标了 draft / frozen 的才从已发布里扣掉。
  const published = revisions.length - draft;
  const parts: string[] = [];
  if (published > 0) parts.push(`${published} 个已发布版本`);
  if (draft > 0) parts.push(`${draft} 份草稿${frozen > 0 ? '（在审）' : ''}`);
  return { published, draft, frozen, label: parts.length > 0 ? parts.join(' + ') : '没有可引用版本' };
}

/**
 * 某个版本能不能被直接引用：
 * 已发布 → 能；当前草稿 → 能（与父件一起走联合申请）；在审冻结 → 不能（服务端拒收）。
 */
export function revisionSelectable(revision: RevisionLike): boolean {
  return revision.status !== 'frozen';
}

/** 只有同子件改选“非最新已发布版”才要求历史版原因；改选当前草稿不能套用该原因。 */
export function requiresHistoricalPublishedReason(input: {
  versionChanged: boolean;
  targetStatus?: 'draft' | 'published' | 'frozen';
  targetRevisionId: number | null;
  latestPublishedRevisionId: number | null;
}): boolean {
  return input.versionChanged
    && input.targetStatus === 'published'
    && input.latestPublishedRevisionId !== null
    && input.targetRevisionId !== null
    && input.targetRevisionId !== input.latestPublishedRevisionId;
}

 
export function revisionOptionText(revision: {
  id: number; label: string | null; status?: 'draft' | 'published' | 'frozen';
}): string {
  if (revision.status === 'frozen') return '草稿（在审）· 暂不可引用';
  if (revision.status === 'draft') return '草稿（当前）';
  return revision.label ?? `#${revision.id}`;
}

/** 选中版本的说明：唯一版本时讲清"是不是草稿/在不在审"，多版本时讲清各有多少 */
export function revisionPickHint(revisions: RevisionLike[]): string {
  const mix = revisionMix(revisions);
  if (revisions.length > 1) return `该子件有 ${mix.label}，请核实后选择`;
  if (revisions.length === 1) {
    const only = revisions[0];
    if (only.status === 'frozen') return '只有一份在审草稿：冻结期间不能作为新行来源，等退回或发布后再加';
    if (only.status === 'draft') return '只有当前草稿：默认可选，提交时须与父件一起走联合申请';
  }
  return '唯一已发布版本，已自动定位';
}
