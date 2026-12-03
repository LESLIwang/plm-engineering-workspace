const REVISION_MATURITY_LABELS: Record<string, string> = {
  T1: 'T1 样机研制',
  T2: 'T2 试产',
  T3: 'T3 量产',
};

const REVISION_STATUS_LABELS: Record<string, string> = {
  draft: '草稿',
  frozen: '冻结（在审）',
  published: '已发布',
  abandoned: '已废止',
};

export type RevisionIdentityInput = {
  materialNo?: string | null;
  revisionLabel?: string | null;
  status?: string | null;
  maturity?: string | null;
};

function cleanText(value: string | null | undefined): string {
  return String(value ?? '').trim();
}

/**
 * 只展示当前修订自己的成熟度；缺值或未知值都必须显式暴露，
 * 不从物料、父 BOM 或其他修订推断。
 */
export function revisionMaturityText(value: string | null | undefined): string {
  const maturity = cleanText(value).toUpperCase();
  if (!maturity) return '成熟度缺失';
  return REVISION_MATURITY_LABELS[maturity] ?? `${maturity}（未识别）`;
}

export function revisionStatusText(value: string | null | undefined): string {
  const status = cleanText(value).toLowerCase();
  if (!status) return '状态缺失';
  return REVISION_STATUS_LABELS[status] ?? status;
}

/**
 * 行内修订位只使用当前记录自己的正式版号。
 * 草稿/在审草稿尚未分配 A 号，统一写“草稿”；已发布却缺号时显式报缺失，
 * 不用修订序号、父 BOM 或物料号猜测一个假版号。
 */
export function inlineRevisionNumberText(
  revisionLabel: string | null | undefined,
  status: string | null | undefined,
): string {
  const normalizedStatus = cleanText(status).toLowerCase();
  if (normalizedStatus === 'draft' || normalizedStatus === 'frozen') return '草稿';
  const label = cleanText(revisionLabel);
  if (label) return label;
  return '修订号缺失';
}

/** 行内成熟度保留短码（T1/T2/T3），完整业务名称仍由 revisionMaturityText 提供。 */
export function inlineRevisionMaturityText(value: string | null | undefined): string {
  const maturity = cleanText(value).toUpperCase();
  if (!maturity) return '成熟度缺失';
  return REVISION_MATURITY_LABELS[maturity] ? maturity : `${maturity}（未识别）`;
}

 
export function revisionIdentityText(input: RevisionIdentityInput): string {
  return [
    cleanText(input.materialNo) || '永久号缺失',
    inlineRevisionNumberText(input.revisionLabel, input.status),
    inlineRevisionMaturityText(input.maturity),
  ].join(' ');
}
