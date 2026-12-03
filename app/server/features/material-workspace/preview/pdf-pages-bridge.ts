/**
 * 主预览模块接入 PDF 页图的窄接口。
 *
 * `authorize` 必须复用现有 `verifyFile(db, actor, materialId, revisionId, fileId, dirs)`，
 * 且只要求 `visible + read + preview`；不得要求 download。它在每次 info/page 调用
 * 之前执行，因此撤权后即使页图已缓存也不会放行。
 *
 * 本文件不访问数据库、不读路由请求、不写审计。主路由负责把授权异常映射成 403/404，
 * 把成功交付记为 `file_preview`，绝不写原件下载日志。
 */
import type { PdfPageImage, PdfPageInfo, PdfPagesAdapter } from './pdf-pages.ts';

export type PdfPageBridgeIds = {
  materialId: number;
  revisionId: number;
  fileId: number;
};

export type PdfPageAuthorizedSource = {
  /** 只存在于服务端；不得放入响应、日志或前端状态。 */
  fullPath: string;
  name: string;
  ext: 'pdf';
};

export type PdfPageBridgePurpose = 'manifest' | 'page';

export type PdfPageAuthorizer = (
  ids: PdfPageBridgeIds,
  purpose: PdfPageBridgePurpose,
) => PdfPageAuthorizedSource | null | Promise<PdfPageAuthorizedSource | null>;

export type PdfPageBridgeExecutor = Pick<PdfPagesAdapter, 'info' | 'page'>;

export type PdfPagePreviewDescriptor = PdfPageInfo & {
  infoUrl: string;
  pageUrlTemplate: string;
  originalDelivered: false;
};

export class PdfPageForbiddenError extends Error {
  readonly status = 403;
  readonly code = 'pdf-pages-forbidden';

  constructor(message = '当前账号无权读取该 PDF 的逐页派生图。') {
    super(message);
    this.name = 'PdfPageForbiddenError';
  }
}

export function pdfPagesBaseUrl(ids: PdfPageBridgeIds): string {
  return `/api/md/v2/materials/${ids.materialId}/versions/${ids.revisionId}`
    + `/files/${ids.fileId}/preview/pdf-pages`;
}

export function pdfPageUrl(ids: PdfPageBridgeIds, page: number): string {
  return `${pdfPagesBaseUrl(ids)}/${page}`;
}

export function pdfPageResponseHeaders(image: PdfPageImage): Record<string, string> {
  return {
    'Cache-Control': 'private, no-store',
    'Content-Type': image.contentType,
    'Content-Length': String(image.bytes.length),
    'Content-Disposition': `inline; filename="pdf-page-${image.page}.png"`,
    'X-Content-Type-Options': 'nosniff',
    'X-Pdf-Page': String(image.page),
    ...(image.pageCount === null ? {} : { 'X-Pdf-Page-Count': String(image.pageCount) }),
    ETag: image.etag,
  };
}

export class PdfPagesPreviewBridge {
  private readonly authorize: PdfPageAuthorizer;
  private readonly executor: PdfPageBridgeExecutor;

  constructor(
    authorize: PdfPageAuthorizer,
    executor: PdfPageBridgeExecutor,
  ) {
    this.authorize = authorize;
    this.executor = executor;
  }

  async manifest(ids: PdfPageBridgeIds): Promise<PdfPagePreviewDescriptor> {
    const source = await this.authorized(ids, 'manifest');
    const info = await this.executor.info(source.fullPath);
    return {
      ...info,
      infoUrl: pdfPagesBaseUrl(ids),
      pageUrlTemplate: `${pdfPagesBaseUrl(ids)}/{page}`,
      originalDelivered: false,
    };
  }

  async page(ids: PdfPageBridgeIds, page: number): Promise<PdfPageImage> {
    const source = await this.authorized(ids, 'page');
    return this.executor.page(source.fullPath, page);
  }

  private async authorized(
    ids: PdfPageBridgeIds,
    purpose: PdfPageBridgePurpose,
  ): Promise<PdfPageAuthorizedSource> {
    const source = await this.authorize(ids, purpose);
    if (!source) throw new PdfPageForbiddenError();
    if (source.ext.toLowerCase() !== 'pdf') {
      throw new TypeError('PDF page bridge only accepts authorized PDF sources');
    }
    return source;
  }
}

export function createPdfPagesPreviewBridge(
  authorize: PdfPageAuthorizer,
  executor: PdfPageBridgeExecutor,
): PdfPagesPreviewBridge {
  return new PdfPagesPreviewBridge(authorize, executor);
}
