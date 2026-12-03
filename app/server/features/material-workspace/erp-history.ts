import type { ErpListInput } from './erp-list';

 
export type ErpHistoryResolution = {
  mode: 'legacy_all' | 'per_item';
  /** 传了逐项原因、同时又带了通用原因：通用原因只作记录，不参与填充 */
  mixed: boolean;
  /** key = revisionId（字符串），value = 该次提交的原因（可能为空串） */
  reasons: Record<string, string>;
  missing: string[];
};

export const HISTORY_REASON_MIN_LENGTH = 2;

export function resolveHistoryReasons(
  revisionIds: readonly number[],
  input: Pick<ErpListInput, 'historyReasons' | 'historyReason'>,
): ErpHistoryResolution {
  const perItemMode = input.historyReasons !== undefined;
  const legacyReason = String(input.historyReason ?? '').trim();
  const raw = (input.historyReasons ?? {}) as Record<string, unknown>;
  const reasons: Record<string, string> = {};

  for (const revisionId of revisionIds) {
    const key = String(revisionId);
    if (!perItemMode) {
      reasons[key] = legacyReason;
      continue;
    }
    const value = raw[key];
    reasons[key] = typeof value === 'string' ? value.trim() : '';
  }

  return {
    // 只有“确实用通用原因填了每一项”才算 legacy_all；什么都没传时仍按逐项（全未填）呈现
    mode: !perItemMode && legacyReason.length > 0 ? 'legacy_all' : 'per_item',
    mixed: perItemMode && legacyReason.length > 0,
    reasons,
    missing: revisionIds
      .map((revisionId) => String(revisionId))
      .filter((key) => (reasons[key] ?? '').length < HISTORY_REASON_MIN_LENGTH),
  };
}
