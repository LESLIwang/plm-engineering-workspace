/**
 * 物料版本附件的只读预览（下一版预研 · 轻量预览 / 工作区补修 1）。
 *
 * A 的两条裁决落在这里：
 *
 * 1. **派生视图按读取权，原件字节按下载权**
 *    - `contentRightsOf(...).areas[area].visible` 决定能否看派生内容（文字/表格/幻灯片）；
 *    - `areas[area].download` 决定能否拿到原件字节：内嵌 PDF / 图片就是原件字节，也只给有下载权的人；
 *    - 只读账号打不开 PDF/图片原件时，返回明确的受限状态（不是空 iframe），其他可派生的 Office 仍照常读；
 *    - 不支持的格式**没有**通用原字节接口；`/preview/raw` 只服务 PDF/图片，且每次重新核权。
 * 2. **解析不在业务进程**
 *    - Office / PDF 页数统计交给 `preview/pool.ts` 拉起的子进程；本文件不加载 OOXML 解析器。
 *
 * 每次读取都重新查：用户 → 物料 → 版本 → 附件 → 当前区域权限，不使用缓存令牌。
 * 留痕沿用原下载约定：
 *    - 原件字节（`/preview/raw`）= 成功交付才写 `md_revision_download_log` + `file_download` 审计；
 *    - 派生视图 = 写 `file_preview` 审计（不含下载日志，因为没有交付原件）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { AppError } from '../../core/errors';
import type { Db } from '../../core/database';
import { audit } from '../material-md/audit';
import { contentRightsOf, fileForDownload, type Actor } from './service';
import { extOf, isInlineOriginal, PREVIEWABLE, unsupportedReason } from './preview/formats';
import { PreviewBusyError, pdfPagesExecutor, previewPool } from './preview/pool';
import {
  createPdfPagesPreviewBridge,
  type PdfPageAuthorizedSource,
  type PdfPageBridgeIds,
} from './preview/pdf-pages-bridge';
import {
  previewLimitsFromEnv,
  type PreviewAccess, type PreviewLimits, type PreviewManifest, type PreviewSource,
} from './preview/types';

/** 进程启动时读一次；改限额需重启（与其它服务配置一致，避免运行中口径漂移） */
const LIMITS: PreviewLimits = previewLimitsFromEnv();
const POOL = previewPool(LIMITS);

const ENTRY_MANIFEST = 'GET /md/v2/materials/:id/versions/:revisionId/files/:fileId/preview';
const ENTRY_RAW = 'GET /md/v2/materials/:id/versions/:revisionId/files/:fileId/preview/raw';
const ENTRY_PDF_PAGE = 'GET /md/v2/materials/:id/versions/:revisionId/files/:fileId/preview/pdf-pages/:page';

export function previewLimitsInUse(): PreviewLimits {
  return LIMITS;
}

export function previewPoolStats() {
  return POOL.stats();
}

/** 找到附件在磁盘上的位置：与下载同一套回退（新目录 → 旧目录），只读回退不复制 */
export function resolveStoredFile(
  storedName: string, dirs: Array<string | null | undefined>,
): string | null {
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, storedName);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

type Verified = {
  file: ReturnType<typeof fileForDownload>;
  revision: { id: number; status: string; revision_label: string | null; created_by: string };
  areaRight: {
    visible: boolean;
    read: boolean;
    preview: boolean;
    download: boolean;
    reason: string | null;
  };
  fullPath: string;
  size: number;
};

/**
 * 每次读取都走这一条：对象、版本、附件、当前权限、磁盘存在性，五者一起核。
 * 任何一项变了（换人、撤权、版本状态变化、附件删除）都会在这里得到 403/404，不靠调用方记忆。
 */
function verifyFile(
  db: Db, actor: Actor, materialId: number, revisionId: number, fileId: number,
  dirs: Array<string | null | undefined>,
): Verified {
  const file = fileForDownload(db, materialId, revisionId, fileId);
  const revision = db.prepare('SELECT id, status, revision_label, created_by FROM md_material_revision WHERE id = ?')
    .get(revisionId) as Verified['revision'] | undefined;
  if (!revision) throw AppError.notFound('版本不存在');
  const rights = contentRightsOf(db, actor, materialId, revision);
  const areaRight = rights.areas[file.area];
  if (!areaRight.visible || !areaRight.read || !areaRight.preview) {
    throw AppError.forbidden(areaRight.reason ?? '没有读取该文件的权限');
  }
  const fullPath = resolveStoredFile(file.storedName, dirs);
  if (!fullPath) throw AppError.notFound('文件内容已丢失，请联系管理员核对');
  const size = fs.statSync(fullPath).size;
  return { file, revision, areaRight, fullPath, size };
}

/**
 * PDF 页 bridge 的唯一授权入口。每次 manifest/page 都走同一条 verifyFile：
 * 当前会话、物料、精确版本、附件、资料区 read/preview 和磁盘存在性同时核验。
 * 这里不要求 download，采购/SQE 因此可看派生 PNG，但仍不能走原件路由。
 */
export function authorizedStepShapeSource(db: Db, actor: Actor, materialId: number, revisionId: number, fileId: number, dirs: Array<string | null | undefined>) {
  const {file,fullPath,size}=verifyFile(db,actor,materialId,revisionId,fileId,dirs);
  if(!['stp','step'].includes(extOf(file.name)))throw AppError.badRequest('外形查看仅适用于 STEP / STP 附件。');
  return {path:fullPath,sha:file.sha256,size,revisionId,fileId};
}

export function authorizedPdfPagesSourceOf(
  db: Db, actor: Actor, materialId: number, revisionId: number, fileId: number,
  dirs: Array<string | null | undefined>,
): PdfPageAuthorizedSource {
  const verified = verifyFile(db, actor, materialId, revisionId, fileId, dirs);
  if (extOf(verified.file.name) !== 'pdf') {
    throw AppError.badRequest('逐页派生预览只适用于 PDF 文件');
  }
  return { fullPath: verified.fullPath, name: verified.file.name, ext: 'pdf' };
}

function auditPreview(
  db: Db, actor: Actor, ids: { materialId: number; revisionId: number; fileId: number },
  entryPoint: string, delivery: 'derived' | 'restricted' | 'none' | 'original',
): void {
  audit(db, {
    entity_type: 'md_revision_area_file', entity_id: ids.fileId, action: 'file_preview',
    after_value: { ...ids, delivery }, operator: actor.username, entry_point: entryPoint,
  });
}

/** 页图成功交付只记派生预览；不写原件下载日志。 */
export function auditPdfPagePreview(
  db: Db, actor: Actor, ids: PdfPageBridgeIds,
): void {
  auditPreview(db, actor, ids, ENTRY_PDF_PAGE, 'derived');
}

/**
 * 生成预览清单（派生视图）。
 *
 * - PDF / 图片：有下载权 → 给内嵌原件地址；只有读取权 → `restricted` + 原因，不给字节地址；
 * - Word / Excel / PowerPoint：派生内容按读取权返回，交给子进程解析；
 * - 不支持 / 超限 / 解析失败：给原因与“能否下载”，不抛 500。
 */
export type PreviewEngine = { pid: number | null; parseMs: number; queuedMs: number };

export async function previewManifestOf(
  db: Db, actor: Actor, materialId: number, revisionId: number, fileId: number,
  dirs: Array<string | null | undefined>,
): Promise<{ manifest: PreviewManifest; engine: PreviewEngine | null }> {
  const { file, revision, areaRight, fullPath, size } = verifyFile(db, actor, materialId, revisionId, fileId, dirs);
  const ext = extOf(file.name);
  const download = Boolean(areaRight.download);
  const ids = { materialId, revisionId, fileId };
  const source: PreviewSource = {
    materialId, revisionId, revisionLabel: revision.revision_label, revisionStatus: revision.status,
    fileId, name: file.name, ext, size: file.size, area: file.area,
  };
  const streamUrl = `/api/md/v2/materials/${materialId}/versions/${revisionId}/files/${fileId}/preview/raw`;
  return previewAuthorizedFile({
    source, fullPath, size, download, streamUrl,
    pdfInfo: () => createPdfPagesPreviewBridge(
      () => authorizedPdfPagesSourceOf(db, actor, materialId, revisionId, fileId, dirs),
      pdfPagesExecutor(LIMITS),
    ).manifest(ids),
    record: delivery => auditPreview(db, actor, ids, ENTRY_MANIFEST, delivery),
  });
}

/** 两种文件来源各自核对身份与 ACL，只共享有上限的转换器和预览结果。 */
export async function previewAuthorizedFile({ source, fullPath, size, download, streamUrl, pdfInfo, record }: {
  source: PreviewSource; fullPath: string; size: number; download: boolean; streamUrl: string;
  pdfInfo: () => Promise<NonNullable<Extract<PreviewManifest, {kind:'pdf'}>['pagePreview']>>;
  record: (delivery: 'original' | 'restricted' | 'derived' | 'none') => void;
}): Promise<{manifest: PreviewManifest; engine: PreviewEngine | null}> {
  const ext = source.ext;
  const access: PreviewAccess = { read: true, download, inlineOriginal: false, restrictedReason: null };
  const canDownload = download;

  /* ── 原件类：PDF / 图片。字节受下载权控制 ── */
  if (isInlineOriginal(ext)) {
    if (!download) {
      if (ext === 'pdf') {
        const pagePreview = await pdfInfo();
        const reason = 'PDF 原件未向浏览器发送；当前账号可查看逐页派生图。';
        return {
          engine: null,
          manifest: {
            kind: 'pdf', source, access: { ...access, restrictedReason: reason },
            pageCount: pagePreview.pageCount, pagePreview, note: pagePreview.note,
          },
        };
      }

      const reason = '这份原件需要内容下载授权才能在内嵌阅读器打开；当前账号只有读取授权。同一版本中可派生预览的 Word / Excel / PowerPoint 仍可查看。';
      record('restricted');
      return {
        engine: null,
        manifest: {
          kind: 'image', source, access: { ...access, restrictedReason: reason }, restricted: true,
          note: '原件按下载权控制；当前只读，未向浏览器发送任何原字节。',
        },
      };
    }

    if (ext === 'pdf') {
      // 页数只是说明性信息；统计失败不影响浏览器直接打开原件
      let pageCount: number | null = null;
      let pagePreview: Extract<PreviewManifest, { kind: 'pdf' }>['pagePreview'];
      let note = '浏览器内置阅读器翻页与缩放；原件按当前下载授权内嵌显示（交付留痕同下载）。';
      let engine: PreviewEngine | null = null;
      try {
        const run = await POOL.run({ op: 'pdf', filePath: fullPath, source, access, limits: LIMITS });
        engine = { pid: run.pid, parseMs: run.parseMs, queuedMs: run.queuedMs };
        if (run.result.ok && 'manifest' in run.result && run.result.manifest.kind === 'pdf') {
          pageCount = run.result.manifest.pageCount;
        }
        else note += ' 页数未能统计。';
      } catch (error) {
        if (error instanceof PreviewBusyError) {
          // 只读页数：忙时降级为“不显示页数”，不阻断 PDF 打开
          note += ' 页数未能统计（解析排队中）。';
        } else throw error;
      }
      try {
        pagePreview = await pdfInfo();
        pageCount = pagePreview.pageCount;
      } catch (error) {
        if (!(error instanceof PreviewBusyError)) {
          note += ' 逐页派生图当前不可用；PDF 原件仍可按下载授权打开。';
        } else {
          note += ' 逐页派生图正在排队；PDF 原件仍可按下载授权打开。';
        }
      }
      record('original');
      return {
        engine,
        manifest: {
          kind: 'pdf', source, access: { ...access, inlineOriginal: true },
          streamUrl, pageCount, ...(pagePreview ? { pagePreview } : {}), note,
        },
      };
    }

    record('original');
    return {
      engine: null,
      manifest: {
        kind: 'image', source, access: { ...access, inlineOriginal: true }, streamUrl,
        note: '按原始比例显示；原件按当前下载授权内嵌（交付留痕同下载）。',
      },
    };
  }

  /* ── 不支持：没有原字节通道，只能按下载权走原下载 ── */
  if (!PREVIEWABLE.has(ext)) {
    record('none');
    return { engine: null, manifest: { kind: 'unsupported', source, access, reason: unsupportedReason(ext), canDownload } };
  }

  /* ── Office：交给子进程解析 ── */
  if (Math.max(size, source.size) > LIMITS.maxInputBytes) {
    record('none');
    return {
      engine: null,
      manifest: {
        kind: 'limited', source, access, canDownload,
        reason: `文件 ${Math.round(Math.max(size, source.size) / 1024 / 1024)} MB，超过预览解析上限 ${Math.round(LIMITS.maxInputBytes / 1024 / 1024)} MB；请下载原件查看`,
      },
    };
  }

  let run;
  try {
    const op = ext === 'dwg' ? 'dwg' : (ext === 'step' || ext === 'stp') ? 'step' : 'office';
    run = await POOL.run({ op, filePath: fullPath, source, access, limits: LIMITS });
  } catch (error) {
    if (error instanceof PreviewBusyError) {
      throw new AppError(429, '预览繁忙', error.message);
    }
    throw error;
  }

  const engine: PreviewEngine = { pid: run.pid, parseMs: run.parseMs, queuedMs: run.queuedMs };
  if (run.result.ok && 'manifest' in run.result) {
    record('derived');
    return { manifest: run.result.manifest, engine };
  }
  if (run.result.ok) {
    throw new AppError(503, '预览结果无效', '预览进程返回了与当前文件格式不匹配的结果，请稍后重试');
  }
  record('none');
  if (run.result.limited) {
    return {
      manifest: {
        kind: 'limited', source, access, canDownload, reason: run.result.reason,
        ...(run.result.reasonCode ? { reasonCode: run.result.reasonCode } : {}),
      }, engine,
    };
  }
  return {
    manifest: {
      kind: 'unsupported', source, access, canDownload, reason: run.result.reason,
      ...(run.result.reasonCode ? { reasonCode: run.result.reasonCode } : {}),
    }, engine,
  };
}

/**
 * 取**原件字节**（PDF / 图片的内嵌显示）。
 *
 * - 必须同时有读取权与下载权；否则 403，理由来自同一处 `contentRightsOf`；
 * - 只有 PDF/图片走这里：其它格式没有通用原字节接口（Office 请走原下载或派生视图）；
 * - 交付成功由路由写 `recordDownload`（与原下载同一张日志、同一条审计）。
 */
export function previewOriginalFileOf(
  db: Db, actor: Actor, materialId: number, revisionId: number, fileId: number,
  dirs: Array<string | null | undefined>,
): { fullPath: string; name: string; mime: string; size: number; actor: Actor } {
  const { file, areaRight, fullPath, size } = verifyFile(db, actor, materialId, revisionId, fileId, dirs);
  const ext = extOf(file.name);
  if (!isInlineOriginal(ext)) {
    throw AppError.badRequest('该格式没有原件内嵌通道：请使用「下载原件」，或查看派生预览');
  }
  if (!areaRight.download) {
    throw AppError.forbidden(areaRight.reason ?? '原件内嵌需要内容下载授权；当前账号只有读取授权');
  }
  const mime = ext === 'pdf' ? 'application/pdf' : (file.mime || 'application/octet-stream');
  return { fullPath, name: file.name, mime, size, actor };
}

export { ENTRY_MANIFEST, ENTRY_RAW };
