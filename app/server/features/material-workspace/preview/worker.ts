/**
 * 预览解析子进程入口。
 *
 * 由父进程 `spawn(process.execPath, ['--max-old-space-size=…','--import','tsx', 本文件])` 拉起，
 * 通过 IPC 收一条任务、回一条结果，然后退出。**不加载数据库、不读会话、不碰业务表。**
 * 父进程负责超时与结束；这里只做“读文件 → 限额检查 → 解析 → 返回纯 JSON”。
 */
import fs from 'node:fs';
import { IMAGE_EXT, extOf, unsupportedReason } from './formats';
import { dwgManifest } from './dwg';
import { stepManifest } from './step';
import { docxManifest, pptxManifest, roughPdfPageCount, xlsxManifest } from './parse';
import { legacyOfficeManifest } from './legacy-office';
import { PdfPageError, PdfPagesAdapter } from './pdf-pages';
import { PreviewProblem, type PreviewJob, type PreviewWorkerResult } from './types';

function reply(result: PreviewWorkerResult): void {
  const resultPath = (process.env.PLM_PREVIEW_STDIO_RESULT ?? '').trim();
  if (resultPath) {
    try {
      fs.writeFileSync(resultPath, JSON.stringify(result), 'utf8');
    } finally {
      process.exit(0);
    }
  }
  if (process.send) process.send({ type: 'result', result }, () => process.exit(0));
  else process.exit(0);
}

async function run(job: PreviewJob): Promise<PreviewWorkerResult> {
  if (job.op === 'pdf-pages-info' || job.op === 'pdf-pages-page') {
    const adapter = new PdfPagesAdapter({ limits: job.limits });
    try {
      if (job.op === 'pdf-pages-info') {
        return { ok: true, pdfPages: { kind: 'info', info: await adapter.info(job.filePath) } };
      }
      const { bytes, ...image } = await adapter.page(job.filePath, job.page);
      return {
        ok: true,
        pdfPages: {
          kind: 'page',
          image: { ...image, bytesBase64: bytes.toString('base64') },
        },
      };
    } catch (error) {
      if (error instanceof PdfPageError) {
        return {
          ok: false,
          limited: false,
          reason: error.message,
          pdfPagesError: { code: error.code, status: error.status },
        };
      }
      return {
        ok: false,
        limited: false,
        reason: 'PDF 页面派生进程异常结束，请稍后重试或联系管理员。',
      };
    }
  }

  const { filePath, source, limits, access } = job;
  let size = 0;
  try {
    size = fs.statSync(filePath).size;
  } catch {
    return { ok: false, limited: false, reason: '文件内容已丢失，请联系管理员核对' };
  }
  if (size > limits.maxInputBytes) {
    return {
      ok: false, limited: true,
      reason: `文件 ${Math.round(size / 1024 / 1024)} MB，超过预览解析上限 ${Math.round(limits.maxInputBytes / 1024 / 1024)} MB；请下载原件查看`,
    };
  }

  const buffer = fs.readFileSync(filePath);
  try {
    if (job.op === 'pdf') {
      return {
        ok: true,
        manifest: {
          kind: 'pdf', source, access, pageCount: roughPdfPageCount(buffer),
          note: '浏览器内置阅读器翻页与缩放；原件是否内嵌取决于下载授权。',
        },
      };
    }
    if (job.op === 'dwg') return { ok: true, manifest: await dwgManifest(buffer, source, limits, access) };
    if (job.op === 'step') return { ok: true, manifest: await stepManifest(buffer, source, limits, access) };
    if (source.ext === 'doc' || source.ext === 'xls' || source.ext === 'ppt') {
      return { ok: true, manifest: await legacyOfficeManifest(buffer, source, limits, access) };
    }
    if (source.ext === 'docx') return { ok: true, manifest: await docxManifest(buffer, source, limits, access) };
    if (source.ext === 'pptx') return { ok: true, manifest: await pptxManifest(buffer, source, limits, access) };
    if (source.ext === 'xlsx') return { ok: true, manifest: await xlsxManifest(buffer, source, limits, access) };
    if (IMAGE_EXT[extOf(source.name)]) {
      return { ok: true, manifest: { kind: 'image', source, access, note: '按原始比例显示；原件是否内嵌取决于下载授权。' } };
    }
    return {
      ok: true,
      manifest: { kind: 'unsupported', source, access, reason: unsupportedReason(source.ext), canDownload: access.download },
    };
  } catch (error) {
    if (error instanceof PreviewProblem) {
      return { ok: false, limited: error.kind === 'limit', reason: error.message, reasonCode: error.code };
    }
    // 损坏文件、加密包、伪装扩展名：给“读不出来”，不带堆栈与路径
    return {
      ok: false, limited: false,
      reason: '这份文件无法解析：可能已损坏、被加密，或扩展名与实际格式不符。可下载原件用本机软件确认。',
    };
  }
}

const fileJobPath = (process.env.PLM_PREVIEW_STDIO_JOB ?? '').trim();
if (fileJobPath) {
  /* 受限 Windows 策略可能禁止 IPC/pipe；父进程会改用本机文件传一条任务。 */
  void Promise.resolve()
    .then(() => JSON.parse(fs.readFileSync(fileJobPath, 'utf8')) as PreviewJob)
    .then(run)
    .then(reply)
    .catch(() => reply({ ok: false, limited: false, reason: '预览解析进程异常结束，请重试或下载原件' }));
} else {
  process.on('message', (message: { type?: string; job?: PreviewJob }) => {
    if (message?.type !== 'parse' || !message.job) return;
    void run(message.job)
      .then(reply)
      .catch(() => reply({ ok: false, limited: false, reason: '预览解析进程异常结束，请重试或下载原件' }));
  });
}

// 父进程若先退出，子进程跟着走，避免留下孤儿
process.on('disconnect', () => process.exit(0));
