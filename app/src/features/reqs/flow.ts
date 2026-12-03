/**
 * 申请单页面的纯逻辑（可单测，不依赖 DOM）。
 *
 * 抽出来的原因：建单提交有几条容易写错的规则——
 * 默认目录必填、行目录为空时**不能**传 0、"继承默认"不能被序列化成 null 顶掉，
 * 这些一旦写错，服务端会给 400/403，但页面看起来像"点了没反应"。
 */

export type CreatePayloadInput = {
  applicant: string;
  /** 当前登录用户显示名，申请人留空时兜底 */
  fallbackApplicant: string;
  reason: string;
  defaultFolderId: number | null;
  lines: Array<Record<string, unknown> & { mat_group_id?: number; target_folder_id?: number | null }>;
};

export type CreatePayloadResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; message: string; field?: 'folder' | 'line' };

export function buildCreatePayload(input: CreatePayloadInput): CreatePayloadResult {
  if (!input.defaultFolderId || input.defaultFolderId <= 0) {
    return {
      ok: false,
      field: 'folder',
      message: '新申请单必须有一个默认管理目录：每一行最终都要落成有归属的物料。',
    };
  }
  if (!input.lines.length) {
    return { ok: false, field: 'line', message: '申请单至少包含一条物料。' };
  }
  const badLine = input.lines.findIndex((line) => !line.mat_group_id);
  if (badLine >= 0) {
    return { ok: false, field: 'line', message: `第 ${badLine + 1} 行还没选物料分类。物料必须挂到末级分类。` };
  }

  const applicant = (input.applicant || '').trim() || input.fallbackApplicant.trim();
  return {
    ok: true,
    body: {
      applicant,
      reason: input.reason,
      default_folder_id: input.defaultFolderId,
      lines: input.lines.map(({ target_folder_id, ...rest }) => ({
        ...rest,
        // 行目录为空 = 继承默认目录：**不传字段**（连 null 都不留），
        // 否则服务端会把它当成"指定了一个空目录"。
        ...(target_folder_id && target_folder_id > 0 ? { target_folder_id } : {}),
      })),
    },
  };
}
