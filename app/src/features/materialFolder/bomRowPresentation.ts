import { revisionMaturityText } from '../revisionPresentation';

export type BomChildDisplayInput = {
  revisionId?: number | null;
  revisionLabel?: string | null;
  status?: string | null;
  maturity?: string | null;
};

export type BomIssuePresentationInput = {
  rule: string;
  ruleLabel: string;
  reason: string;
};

function usableRevisionRecord(revisionId: number | null | undefined): string | null {
  return Number.isInteger(revisionId) && Number(revisionId) > 0 ? `版本记录 #${revisionId}` : null;
}

 
export function bomChildVersionText(input: BomChildDisplayInput): string {
  const label = input.revisionLabel?.trim();
  const withMaturity = (text: string) => 'maturity' in input
    ? `${text} · ${revisionMaturityText(input.maturity)}`
    : text;
  if (label) return withMaturity(label);

  const record = usableRevisionRecord(input.revisionId);
  if (input.status === 'frozen') return withMaturity(`冻结在审 · ${record ?? '版本标识待取'}`);
  if (input.status === 'draft') return withMaturity(`草稿 · ${record ?? '版本标识待取'}`);
  if (input.status === 'published') return withMaturity(`已发布 · ${record ?? '版本标识待取'}`);
  return withMaturity(record ? `状态待取 · ${record}` : '状态与版本标识待取');
}

export function bomChildStatusText(status: string | null | undefined): string {
  if (status === 'frozen') return '冻结在审';
  if (status === 'draft') return '草稿子件 · 需联合申请';
  if (status === 'published') return '已发布';
  return status?.trim() ? `状态：${status.trim()}` : '状态待取';
}

const BLOCKED_SHORT_ACTION: Record<string, string> = {
  child_no_code: '先补子件正式料号',
  child_unavailable: '先换可用版本或删除该行',
  qty_invalid: '把数量改为大于 0',
  unit_mismatch: '把单位改成与子件一致',
  cycle: '换料或删除以解除循环',
  duplicate_child: '只保留一行并删除其余',
};

/** 摘要只给第一条规则的可操作动作；展开后仍逐条显示服务端原文。 */
export function bomBlockedShortAction(issues: BomIssuePresentationInput[]): string {
  const first = issues[0];
  if (!first) return '请展开检查详情';
  return BLOCKED_SHORT_ACTION[first.rule] ?? `按${first.ruleLabel}处理`;
}

/** 从稳定行 id 路径中取出用户可看到的出现路径，例如 /4/5。 */
export function bomVisiblePath(path: string): string {
  const ids = path.split('/').filter((segment) => /^\d+$/.test(segment));
  return ids.length > 0 ? `/${ids.join('/')}` : '';
}

/**
 * 常驻行文字用父件和位号区分同一子件的不同出现位置。
 * 完整行 id 路径仍保留在 data 属性与可访问名称中，供稳定定位使用。
 */
export function bomParentLocationText(parentLabel: string | null | undefined, position: string | null | undefined): string {
  const parentDisplayNo = parentLabel?.split(' · ')[0]?.trim();
  const positionText = position?.trim() || '未填位号';
  return `${parentDisplayNo ? `父件 ${parentDisplayNo}` : '父件'} · ${positionText}`;
}
