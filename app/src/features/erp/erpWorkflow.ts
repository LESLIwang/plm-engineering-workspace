import type { ErpBatchDetail } from './api';

export type ErpBatchActionKind =
  | 'export'
  | 'download-foundation'
  | 'download-org'
  | 'fix-details'
  | 'none';

export type ErpBatchGuidance = {
  statusLabel: string;
  actionKind: ErpBatchActionKind;
  actionLabel: string;
  nextStep: string;
  missingCategories: number;
  missingUsageEvidence: number;
  missingAssets: number;
};

 
export function erpBatchGuidance(
  detail: Pick<ErpBatchDetail, 'status' | 'items' | 'orgFile'>,
  canExport: boolean,
): ErpBatchGuidance {
  const missingCategories = detail.items.filter((item) => !item.category.code || Boolean(item.category.problem)).length;
  const missingUsageEvidence = detail.items.filter((item) =>
    item.financialCategory === 3 && item.usageEvidence.source === 'none').length;
  const missingAssets = detail.items.filter((item) => item.isFixedAsset === null).length;
  const assetReminder = missingAssets > 0 ? `组织表前还需确认 ${missingAssets} 行资产。` : '';
  const statusLabel = detail.status === 'draft'
    ? '待导出'
    : detail.status === 'org_exported'
      ? '组织表已生成'
      : '基础表已导出';

  if (detail.status === 'draft') {
    if (missingCategories > 0 || missingUsageEvidence > 0) {
      const parts = [
        missingCategories > 0 ? `${missingCategories} 行分类` : '',
        missingUsageEvidence > 0 ? `${missingUsageEvidence} 行用途证据` : '',
      ].filter(Boolean).join('、');
      return {
        statusLabel,
        actionKind: 'fix-details',
        actionLabel: `先补${parts}`,
        nextStep: `在下方当前批次表处理${parts}；这些基础表前置项齐全后才会出现「导出基础信息表」。`,
        missingCategories,
        missingUsageEvidence,
        missingAssets,
      };
    }
    if (!canExport) {
      return {
        statusLabel,
        actionKind: 'none',
        actionLabel: '只读核对',
        nextStep: `当前账号无 material.export，不能代导出；请有该权限的物料管理员办理。${assetReminder}`,
        missingCategories,
        missingUsageEvidence,
        missingAssets,
      };
    }
    return {
      statusLabel,
      actionKind: 'export',
      actionLabel: '导出基础信息表',
      nextStep: `导入 ERP 建号；拿到码后回填。${assetReminder}`,
      missingCategories,
      missingUsageEvidence,
      missingAssets,
    };
  }

  if (detail.status === 'exported') {
    return {
      statusLabel,
      actionKind: 'download-foundation',
      actionLabel: '下载原基础信息表',
      nextStep: `到 ERP 导入这份基础表并发号；取得编码后回 PLM 做发号回填。${assetReminder}`,
      missingCategories,
      missingUsageEvidence,
      missingAssets,
    };
  }

  return {
    statusLabel,
    actionKind: detail.orgFile ? 'download-org' : 'download-foundation',
    actionLabel: detail.orgFile ? '下载组织表' : '下载原基础信息表',
    nextStep: '把组织表交 ERP 审核；生成组织表不等于已发布，PLM A010 仍需按原发布流程确认。',
    missingCategories,
    missingUsageEvidence,
    missingAssets,
  };
}
