/**
 * 受限 PDF 的本地逐页图片派生。
 *
 * 这个模块只接收父进程已经授权的服务器文件路径，输出 PNG 页，不返回 PDF
 * 原件字节，也不判断用户权限。调用方必须在每次请求（包括缓存命中）前重新
 * 执行现有预览授权；本模块的磁盘缓存不是访问令牌。
 *
 * 渲染器二选一，全部在本机执行：
 *  - Poppler: pdftoppm + pdfinfo（推荐同时部署）；
 *  - Python: PyMuPDF (`import fitz`)。
 *
 * 首选路径可由 `PLM_PDFTOPPM_PATH` / `PLM_PDF_PYTHON_PATH` 显式配置。
 * 未配置时只探测本机 PATH，不扫描项目、不访问网络、不启动 HTTP 服务。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_PREVIEW_LIMITS,
  previewLimitsFromEnv,
  type PreviewLimits,
} from './types.ts';

const MB = 1024 * 1024;
const CACHE_VERSION = 'v1';
const DEFAULT_MAX_VIEWABLE_PAGES = 40;
const DEFAULT_DPI = 144;
const DEFAULT_MAX_DIMENSION = 2400;
const DEFAULT_MAX_PAGE_BYTES = 8 * MB;
const DEFAULT_MAX_CACHE_PAGES = 500;
const DEFAULT_MAX_CACHE_BYTES = 512 * MB;
const DEFAULT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_DIAGNOSTIC_TEXT = 8_000;

export type PdfPageRenderer = 'pdftoppm' | 'pymupdf';

export type PdfPagesReaderState = {
  status: 'ok' | 'unconfigured' | 'invalid';
  renderer: PdfPageRenderer | null;
  reason: string | null;
};

export type PdfPageInfo = {
  kind: 'pdf-pages';
  renderer: PdfPageRenderer;
  pageCount: number | null;
  /** 本服务最多向读取者开放的页数，不是 PDF 总页数的替身。 */
  maxViewablePages: number;
  viewablePageCount: number | null;
  truncated: boolean;
  note: string;
};

export type PdfPageImage = {
  bytes: Buffer;
  contentType: 'image/png';
  page: number;
  pageCount: number | null;
  width: number;
  height: number;
  etag: string;
  cached: boolean;
  renderer: PdfPageRenderer;
};

export type PdfPagesOptions = {
  env?: NodeJS.ProcessEnv;
  limits?: PreviewLimits;
  /** 测试或部署显式指定的 Poppler 可执行文件。 */
  pdftoppmPath?: string;
  pdfinfoPath?: string;
  /** 测试或部署显式指定的 Python 解释器。 */
  pythonPath?: string;
  /** auto 依次探测 pdftoppm、PyMuPDF；显式选择时配置错误会清晰失败。 */
  renderer?: 'auto' | PdfPageRenderer;
  cacheDir?: string;
  maxViewablePages?: number;
  dpi?: number;
  maxDimension?: number;
  maxPageBytes?: number;
  maxCachePages?: number;
  maxCacheBytes?: number;
  cacheTtlMs?: number;
};

export type PdfPageErrorCode =
  | 'pdf-pages-reader-unconfigured'
  | 'pdf-pages-input-invalid'
  | 'pdf-pages-input-too-large'
  | 'pdf-pages-encrypted'
  | 'pdf-pages-page-not-found'
  | 'pdf-pages-page-limit'
  | 'pdf-pages-timeout'
  | 'pdf-pages-render-failed'
  | 'pdf-pages-output-too-large'
  | 'pdf-pages-cache-unavailable';

/** 主预览路由可直接映射为 HTTP；message 不含主机路径、文件名或原件内容。 */
export class PdfPageError extends Error {
  readonly code: PdfPageErrorCode;
  readonly status: 422 | 503 | 504;

  constructor(
    code: PdfPageErrorCode,
    message: string,
    status: 422 | 503 | 504,
  ) {
    super(message);
    this.name = 'PdfPageError';
    this.code = code;
    this.status = status;
  }
}

type ResolvedOptions = {
  env: NodeJS.ProcessEnv;
  limits: PreviewLimits;
  pdftoppmPath: string | null;
  pdfinfoPath: string | null;
  pythonPath: string | null;
  renderer: 'auto' | PdfPageRenderer;
  cacheDir: string;
  maxViewablePages: number;
  dpi: number;
  maxDimension: number;
  maxPageBytes: number;
  maxCachePages: number;
  maxCacheBytes: number;
  cacheTtlMs: number;
};

type DetectedRenderer = {
  status: PdfPagesReaderState['status'];
  renderer: PdfPageRenderer | null;
  command: string | null;
  infoCommand: { kind: 'pdfinfo'; command: string } | { kind: 'pymupdf'; command: string } | null;
  reason: string | null;
};

type PdfFingerprint = {
  sha256: string;
  size: number;
  mtimeMs: number;
};

type PdfProbe = {
  pages: number | null;
  encrypted: boolean;
};

type CommandResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  startError: string | null;
};

function positiveInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function envText(env: NodeJS.ProcessEnv, key: string): string | null {
  const value = (env[key] ?? '').trim();
  return value || null;
}

function resolveOptions(options: PdfPagesOptions): ResolvedOptions {
  const env = options.env ?? process.env;
  const limits = options.limits ?? previewLimitsFromEnv(env);
  return {
    env,
    limits,
    pdftoppmPath: (options.pdftoppmPath ?? envText(env, 'PLM_PDFTOPPM_PATH')) || null,
    pdfinfoPath: (options.pdfinfoPath ?? envText(env, 'PLM_PDFINFO_PATH')) || null,
    pythonPath: (options.pythonPath ?? envText(env, 'PLM_PDF_PYTHON_PATH')) || null,
    renderer: options.renderer ?? 'auto',
    cacheDir: path.resolve(
      options.cacheDir
      ?? envText(env, 'PLM_PDF_PAGES_CACHE_DIR')
      ?? path.join(os.tmpdir(), 'plm-pdf-pages'),
    ),
    maxViewablePages: positiveInt(
      options.maxViewablePages ?? env.PLM_PDF_PAGES_MAX_PAGES,
      DEFAULT_MAX_VIEWABLE_PAGES,
    ),
    dpi: positiveInt(options.dpi ?? env.PLM_PDF_PAGES_RENDER_DPI, DEFAULT_DPI),
    maxDimension: positiveInt(
      options.maxDimension ?? env.PLM_PDF_PAGES_MAX_DIMENSION,
      DEFAULT_MAX_DIMENSION,
    ),
    maxPageBytes: positiveInt(
      options.maxPageBytes ?? env.PLM_PDF_PAGES_MAX_PAGE_BYTES,
      DEFAULT_MAX_PAGE_BYTES,
    ),
    maxCachePages: positiveInt(
      options.maxCachePages ?? env.PLM_PDF_PAGES_CACHE_MAX_PAGES,
      DEFAULT_MAX_CACHE_PAGES,
    ),
    maxCacheBytes: positiveInt(
      options.maxCacheBytes ?? env.PLM_PDF_PAGES_CACHE_MAX_BYTES,
      DEFAULT_MAX_CACHE_BYTES,
    ),
    cacheTtlMs: positiveInt(
      options.cacheTtlMs ?? env.PLM_PDF_PAGES_CACHE_TTL_MS,
      DEFAULT_CACHE_TTL_MS,
    ),
  };
}

function usableExecutable(candidate: string): string | null {
  if (!path.isAbsolute(candidate)) return null;
  try {
    return fs.statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

function commandWorks(command: string, args: string[], timeoutMs = 3_000): boolean {
  try {
    const run = spawnSync(command, args, {
      windowsHide: true,
      stdio: 'ignore',
      timeout: timeoutMs,
      shell: false,
    });
    return !run.error && run.status === 0;
  } catch {
    return false;
  }
}

function siblingInfoPath(pdftoppmPath: string): string | null {
  const sibling = path.join(path.dirname(pdftoppmPath), process.platform === 'win32' ? 'pdfinfo.exe' : 'pdfinfo');
  return usableExecutable(sibling);
}

function explicitConfiguredPath(value: string, envName: string): { command: string | null; reason: string | null } {
  const resolved = path.resolve(value);
  if (!usableExecutable(resolved)) {
    return {
      command: null,
      reason: `${envName} 指向的本地渲染器不存在或不可执行；请修正部署路径。`,
    };
  }
  return { command: resolved, reason: null };
}

function detectRenderer(options: ResolvedOptions): DetectedRenderer {
  const configuredPoppler = options.pdftoppmPath
    ? explicitConfiguredPath(options.pdftoppmPath, 'PLM_PDFTOPPM_PATH')
    : null;
  const configuredPython = options.pythonPath
    ? explicitConfiguredPath(options.pythonPath, 'PLM_PDF_PYTHON_PATH')
    : null;

  if (configuredPoppler?.reason) {
    return {
      status: 'invalid', renderer: null, command: null, infoCommand: null,
      reason: configuredPoppler.reason,
    };
  }
  if (configuredPython?.reason) {
    return {
      status: 'invalid', renderer: null, command: null, infoCommand: null,
      reason: configuredPython.reason,
    };
  }

  const popplerCommand = configuredPoppler?.command
    ?? (options.renderer !== 'pymupdf' && commandWorks('pdftoppm', ['-v']) ? 'pdftoppm' : null);
  if (popplerCommand && commandWorks(popplerCommand, ['-v'])) {
    const configuredInfo = options.pdfinfoPath
      ? explicitConfiguredPath(options.pdfinfoPath, 'PLM_PDFINFO_PATH')
      : null;
    const pdfinfo = configuredInfo?.command
      ?? (configuredInfo?.reason
        ? null
        : siblingInfoPath(popplerCommand) ?? (commandWorks('pdfinfo', ['-v']) ? 'pdfinfo' : null));
    return {
      status: 'ok',
      renderer: 'pdftoppm',
      command: popplerCommand,
      infoCommand: pdfinfo ? { kind: 'pdfinfo', command: pdfinfo } : null,
      reason: null,
    };
  }

  if (options.renderer === 'pdftoppm') {
    return {
      status: 'unconfigured', renderer: null, command: null, infoCommand: null,
      reason: '未找到可执行的 pdftoppm；请设置 PLM_PDFTOPPM_PATH 或把它加入本机 PATH。',
    };
  }

  const pythonCommand = configuredPython?.command ?? (commandWorks('python', ['--version']) ? 'python' : null);
  if (pythonCommand && commandWorks(pythonCommand, ['-c', 'import fitz'])) {
    return {
      status: 'ok',
      renderer: 'pymupdf',
      command: pythonCommand,
      infoCommand: { kind: 'pymupdf', command: pythonCommand },
      reason: null,
    };
  }

  if (options.renderer === 'pymupdf') {
    return {
      status: 'invalid', renderer: null, command: null, infoCommand: null,
      reason: '指定的 Python 本地渲染器不可用：需要 Python 3 和 PyMuPDF (`import fitz`)。',
    };
  }

  return {
    status: 'unconfigured', renderer: null, command: null, infoCommand: null,
    reason: 'PDF 逐页预览缺少本机渲染器：请部署 pdftoppm/pdfinfo，或部署 Python 3 + PyMuPDF，并配置 PLM_PDFTOPPM_PATH 或 PLM_PDF_PYTHON_PATH。',
  };
}

function diagnosticMessage(state: PdfPagesReaderState): string {
  return state.status === 'ok'
    ? `PDF 逐页预览使用本机 ${state.renderer === 'pymupdf' ? 'PyMuPDF' : 'Poppler pdftoppm'}。`
    : state.reason ?? 'PDF 逐页预览读取器不可用。';
}

function trimFailure(text: string): string {
  return text.slice(-MAX_DIAGNOSTIC_TEXT).replace(/\s+/g, ' ').trim();
}

function runCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    let done = false;
    let timedOut = false;
    let killFallback: NodeJS.Timeout | null = null;
    let commandDir: string | null = null;
    let stdoutFd: number | null = null;
    let stderrFd: number | null = null;
    let stdoutPath = '';
    let stderrPath = '';

    const finish = (code: number | null, startError: string | null = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (killFallback) clearTimeout(killFallback);
      let stdout = '';
      let stderr = '';
      try { stdout = fs.readFileSync(stdoutPath, 'utf8').slice(-MAX_DIAGNOSTIC_TEXT); } catch { /* 无输出 */ }
      try { stderr = fs.readFileSync(stderrPath, 'utf8').slice(-MAX_DIAGNOSTIC_TEXT); } catch { /* 无输出 */ }
      if (commandDir) {
        try { fs.rmSync(commandDir, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
      }
      resolve({
        code,
        stdout,
        stderr,
        timedOut,
        startError,
      });
    };

    try {
      commandDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plm-pdf-command-'));
      stdoutPath = path.join(commandDir, 'stdout.log');
      stderrPath = path.join(commandDir, 'stderr.log');
      stdoutFd = fs.openSync(stdoutPath, 'w');
      stderrFd = fs.openSync(stderrPath, 'w');
      child = spawn(command, args, {
        windowsHide: true,
        shell: false,
        // 受限 Windows 策略可能禁止 Node 创建 pipe；文件描述符同样是独立进程，
        // 但不会把整页 stdout 挤进内存，也不改变超时/结束行为。
        stdio: ['ignore', stdoutFd, stderrFd],
      });
      fs.closeSync(stdoutFd);
      stdoutFd = null;
      fs.closeSync(stderrFd);
      stderrFd = null;
    } catch (error) {
      if (stdoutFd !== null) try { fs.closeSync(stdoutFd); } catch { /* 已关闭 */ }
      if (stderrFd !== null) try { fs.closeSync(stderrFd); } catch { /* 已关闭 */ }
      resolve({
        code: null, stdout: '', stderr: '', timedOut: false,
        startError: error instanceof Error ? error.message : String(error),
      });
      if (commandDir) {
        try { fs.rmSync(commandDir, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
      }
      return;
    }

    child.on('error', (error) => finish(null, error.message));
    child.on('close', (code) => finish(code));

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* 进程可能已退出 */ }
      killFallback = setTimeout(() => finish(null), 1_000);
    }, timeoutMs);
  });
}

const PY_INFO_SCRIPT = [
  'import json, sys',
  'try:',
  '  import fitz',
  '  doc = fitz.open(sys.argv[1])',
  '  encrypted = bool(getattr(doc, "needs_pass", False) or getattr(doc, "is_encrypted", False))',
  '  print("PDFPAGES:" + json.dumps({"pages": int(doc.page_count), "encrypted": encrypted}))',
  'except Exception as exc:',
  '  print("PDFPAGES_ERROR:" + str(exc))',
  '  sys.exit(2)',
].join('\n');

function pymupdfRenderScript(): string {
  return [
    'import json, sys',
    'try:',
    '  import fitz',
    '  source, output, page_number, dpi, max_dimension = sys.argv[1:6]',
    '  page_number, dpi, max_dimension = int(page_number), float(dpi), float(max_dimension)',
    '  doc = fitz.open(source)',
    '  if bool(getattr(doc, "needs_pass", False) or getattr(doc, "is_encrypted", False)):',
    '    print("PDFPAGES_ENCRYPTED")',
    '    sys.exit(3)',
    '  page = doc.load_page(page_number - 1)',
    '  rect = page.rect',
    '  longest = max(float(rect.width), float(rect.height), 1.0)',
    '  scale = min(dpi / 72.0, max_dimension / longest)',
    '  pix = page.get_pixmap(matrix=fitz.Matrix(scale, scale), alpha=False, colorspace=fitz.csRGB)',
    '  pix.save(output)',
    '  print("PDFPAGES:" + json.dumps({"width": int(pix.width), "height": int(pix.height)}))',
    'except Exception as exc:',
    '  print("PDFPAGES_ERROR:" + str(exc))',
    '  sys.exit(2)',
  ].join('\n');
}

function parsePng(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24) return null;
  if (!buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return null;
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width <= 0 || height <= 0 || width > 8192 || height > 8192) return null;
  return { width, height };
}

/** ETag 只摘要派生图片，不把 PDF 内容哈希作为可关联指纹交给浏览器。 */
function pngEtag(bytes: Buffer): string {
  return `"pdf-page-${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}"`;
}

async function pdfFingerprint(filePath: string, maxInputBytes: number): Promise<PdfFingerprint> {
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    throw new PdfPageError(
      'pdf-pages-input-invalid',
      'PDF 文件内容已丢失，请联系管理员核对原件。',
      422,
    );
  }
  if (!stat.isFile() || stat.size <= 0) {
    throw new PdfPageError('pdf-pages-input-invalid', 'PDF 文件内容无效，无法派生页面。', 422);
  }
  if (stat.size > maxInputBytes) {
    throw new PdfPageError(
      'pdf-pages-input-too-large',
      `PDF 文件为 ${Math.ceil(stat.size / MB)} MB，超过逐页预览上限 ${Math.ceil(maxInputBytes / MB)} MB；请联系管理员。`,
      422,
    );
  }

  const handle = await fsp.open(filePath, 'r');
  try {
    const head = Buffer.alloc(5);
    const read = await handle.read(head, 0, head.length, 0);
    if (read.bytesRead !== 5 || head.toString('ascii') !== '%PDF-') {
      throw new PdfPageError(
        'pdf-pages-input-invalid',
        '文件内容不是有效的 PDF，无法派生页面图片；请联系管理员核对原件。',
        422,
      );
    }
  } finally {
    await handle.close();
  }

  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return { sha256: hash.digest('hex'), size: stat.size, mtimeMs: stat.mtimeMs };
}

export function pdfPagesReaderState(options: PdfPagesOptions = {}): PdfPagesReaderState {
  const resolved = resolveOptions(options);
  const detected = detectRenderer(resolved);
  return {
    status: detected.status,
    renderer: detected.renderer,
    reason: detected.reason,
  };
}

/**
 * 单文件适配器。可以放进现有预览 worker；不要在业务进程里直接加载 PDF 解析库。
 * `maxWallMs` 默认沿用 `PLM_PREVIEW_TIMEOUT_MS`，对每次本地渲染独立生效。
 */
export class PdfPagesAdapter {
  private readonly options: ResolvedOptions;
  private detected: DetectedRenderer | null = null;

  constructor(options: PdfPagesOptions = {}) {
    this.options = resolveOptions(options);
  }

  readerState(): PdfPagesReaderState {
    const detected = this.detect();
    return {
      status: detected.status,
      renderer: detected.renderer,
      reason: detected.reason,
    };
  }

  async info(filePath: string): Promise<PdfPageInfo> {
    const detected = this.requireRenderer();
    await pdfFingerprint(filePath, this.options.limits.maxInputBytes);
    const probe = await this.probe(filePath, detected);
    const pageCount = probe.pages;
    const viewablePageCount = pageCount === null
      ? null
      : Math.min(pageCount, this.options.maxViewablePages);
    const truncated = pageCount !== null && pageCount > this.options.maxViewablePages;
    return {
      kind: 'pdf-pages',
      renderer: detected.renderer as PdfPageRenderer,
      pageCount,
      maxViewablePages: this.options.maxViewablePages,
      viewablePageCount,
      truncated,
      note: truncated
        ? `PDF 共 ${pageCount} 页，当前仅开放前 ${this.options.maxViewablePages} 页逐页图片预览。`
        : '仅交付逐页 PNG 派生图，不交付或代理 PDF 原件。',
    };
  }

  async page(filePath: string, requestedPage: number): Promise<PdfPageImage> {
    const page = Number(requestedPage);
    if (!Number.isInteger(page) || page <= 0) {
      throw new PdfPageError('pdf-pages-page-not-found', '请求的 PDF 页码不合法。', 422);
    }
    if (page > this.options.maxViewablePages) {
      throw new PdfPageError(
        'pdf-pages-page-limit',
        `PDF 逐页预览最多开放前 ${this.options.maxViewablePages} 页，不能派生第 ${page} 页。`,
        422,
      );
    }

    const detected = this.requireRenderer();
    const fingerprint = await pdfFingerprint(filePath, this.options.limits.maxInputBytes);
    const probe = await this.probe(filePath, detected);
    if (probe.encrypted) {
      throw new PdfPageError(
        'pdf-pages-encrypted',
        'PDF 已加密，无法在本机派生页面图片；请联系文件维护人提供未加密版本。',
        422,
      );
    }
    if (probe.pages !== null && (probe.pages <= 0 || page > probe.pages)) {
      throw new PdfPageError(
        'pdf-pages-page-not-found',
        `请求第 ${page} 页不存在；该 PDF 共 ${probe.pages} 页。`,
        422,
      );
    }

    const cacheKey = createHash('sha256')
      .update([
        CACHE_VERSION, fingerprint.sha256, detected.renderer, page,
        this.options.dpi, this.options.maxDimension,
      ].join(':'))
      .digest('hex');
    const cacheFile = path.join(this.options.cacheDir, `${cacheKey}.png`);
    const cacheHit = await this.readCachedPage(cacheFile);
    if (cacheHit) {
      return {
        ...cacheHit,
        page,
        pageCount: probe.pages,
        etag: pngEtag(cacheHit.bytes),
        cached: true,
        renderer: detected.renderer as PdfPageRenderer,
      };
    }

    await this.ensureCacheDir();
    const tempDir = await fsp.mkdtemp(path.join(this.options.cacheDir, '.render-'));
    const outputPrefix = path.join(tempDir, 'page');
    const outputPath = `${outputPrefix}.png`;
    try {
      const run = detected.renderer === 'pdftoppm'
        ? await this.renderWithPoppler(filePath, page, outputPrefix, detected.command as string)
        : await this.renderWithPyMuPDF(filePath, page, outputPath, detected.command as string);
      if (run.timedOut) {
        throw new PdfPageError(
          'pdf-pages-timeout',
          `PDF 页面派生超过 ${Math.ceil(this.options.limits.maxWallMs / 1000)} 秒，已终止本地渲染进程；请稍后重试。`,
          504,
        );
      }
      if (run.code !== 0 || run.startError) {
        if (detected.renderer === 'pymupdf' && /PDFPAGES_ENCRYPTED|password|encrypted/i.test(run.stdout + run.stderr)) {
          throw new PdfPageError(
            'pdf-pages-encrypted',
            'PDF 已加密，无法在本机派生页面图片；请联系文件维护人提供未加密版本。',
            422,
          );
        }
        if (/wrong page range|page .* not found|invalid page/i.test(run.stderr + run.stdout)) {
          throw new PdfPageError(
            'pdf-pages-page-not-found',
            `请求第 ${page} 页无法读取；页面可能不存在或 PDF 页码结构异常。`,
            422,
          );
        }
        throw new PdfPageError(
          'pdf-pages-render-failed',
          'PDF 页面派生失败，本机渲染器未能生成页面图片；请稍后重试或联系管理员。',
          503,
        );
      }

      let bytes: Buffer;
      try {
        bytes = await fsp.readFile(outputPath);
      } catch {
        throw new PdfPageError(
          'pdf-pages-render-failed',
          'PDF 页面派生失败，本机渲染器没有生成页面图片；请稍后重试或联系管理员。',
          503,
        );
      }
      if (bytes.length > this.options.maxPageBytes) {
        throw new PdfPageError(
          'pdf-pages-output-too-large',
          `派生页面图片超过 ${Math.ceil(this.options.maxPageBytes / MB)} MB 上限；请降低 PLM_PDF_PAGES_RENDER_DPI 或 PLM_PDF_PAGES_MAX_DIMENSION。`,
          422,
        );
      }
      const png = parsePng(bytes);
      if (!png) {
        throw new PdfPageError(
          'pdf-pages-render-failed',
          '本机渲染器输出了无效图片，已拒绝交付；请稍后重试或联系管理员。',
          503,
        );
      }

      await this.storeCachedPage(tempDir, outputPath, cacheFile);
      await this.enforceCacheLimits();
      return {
        bytes,
        contentType: 'image/png',
        page,
        pageCount: probe.pages,
        width: png.width,
        height: png.height,
        etag: pngEtag(bytes),
        cached: false,
        renderer: detected.renderer as PdfPageRenderer,
      };
    } finally {
      try { await fsp.rm(tempDir, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
    }
  }

  private detect(): DetectedRenderer {
    if (!this.detected) this.detected = detectRenderer(this.options);
    return this.detected;
  }

  private requireRenderer(): DetectedRenderer {
    const detected = this.detect();
    if (detected.status !== 'ok' || !detected.renderer || !detected.command) {
      throw new PdfPageError(
        detected.status === 'invalid'
          ? 'pdf-pages-reader-unconfigured'
          : 'pdf-pages-reader-unconfigured',
        diagnosticMessage({
          status: detected.status,
          renderer: detected.renderer,
          reason: detected.reason,
        }),
        503,
      );
    }
    return detected;
  }

  private async probe(filePath: string, detected: DetectedRenderer): Promise<PdfProbe> {
    if (!detected.infoCommand) {
      return { pages: null, encrypted: false };
    }
    const run = detected.infoCommand.kind === 'pdfinfo'
      ? await runCommand(
        detected.infoCommand.command,
        [filePath],
        Math.min(this.options.limits.maxWallMs, 8_000),
      )
      : await runCommand(
        detected.infoCommand.command,
        ['-c', PY_INFO_SCRIPT, filePath],
        Math.min(this.options.limits.maxWallMs, 8_000),
      );

    if (run.timedOut) {
      throw new PdfPageError(
        'pdf-pages-timeout',
        '读取 PDF 页信息超时，已终止本地查询进程；请稍后重试。',
        504,
      );
    }
    if (run.startError) {
      throw new PdfPageError(
        'pdf-pages-reader-unconfigured',
        'PDF 页信息读取器无法启动；请检查本地 PDF 依赖配置。',
        503,
      );
    }

    if (detected.infoCommand.kind === 'pdfinfo') {
      const encrypted = /^Encrypted:\s+yes/im.test(run.stdout);
      const pages = Number(/^Pages:\s+(\d+)/im.exec(run.stdout)?.[1] ?? NaN);
      if (run.code !== 0 && !Number.isSafeInteger(pages)) {
        if (/password|encrypted/i.test(run.stderr + run.stdout)) {
          return { pages: null, encrypted: true };
        }
        throw new PdfPageError(
          'pdf-pages-input-invalid',
          'PDF 页信息无法读取，文件可能已损坏；请联系管理员核对原件。',
          422,
        );
      }
      return {
        pages: Number.isSafeInteger(pages) && pages > 0 ? pages : null,
        encrypted,
      };
    }

    const line = run.stdout.split(/\r?\n/).find((item) => item.startsWith('PDFPAGES:'));
    if (run.code !== 0 || !line) {
      if (/password|encrypted/i.test(run.stdout + run.stderr)) {
        return { pages: null, encrypted: true };
      }
      throw new PdfPageError(
        'pdf-pages-input-invalid',
        'PDF 页信息无法读取，文件可能已损坏；请联系管理员核对原件。',
        422,
      );
    }
    try {
      const parsed = JSON.parse(line.slice('PDFPAGES:'.length)) as { pages?: unknown; encrypted?: unknown };
      const pages = Number(parsed.pages);
      return {
        pages: Number.isSafeInteger(pages) && pages > 0 ? pages : null,
        encrypted: parsed.encrypted === true,
      };
    } catch {
      throw new PdfPageError(
        'pdf-pages-input-invalid',
        'PDF 页信息读取结果无效；请联系管理员核对本地渲染器。',
        422,
      );
    }
  }

  private renderWithPoppler(
    filePath: string,
    page: number,
    outputPrefix: string,
    command: string,
  ): Promise<CommandResult> {
    return runCommand(command, [
      '-f', String(page),
      '-l', String(page),
      '-singlefile',
      '-png',
      '-r', String(this.options.dpi),
      '-scale-to', String(this.options.maxDimension),
      filePath,
      outputPrefix,
    ], this.options.limits.maxWallMs);
  }

  private renderWithPyMuPDF(
    filePath: string,
    page: number,
    outputPath: string,
    command: string,
  ): Promise<CommandResult> {
    return runCommand(command, [
      '-c',
      pymupdfRenderScript(),
      filePath,
      outputPath,
      String(page),
      String(this.options.dpi),
      String(this.options.maxDimension),
    ], this.options.limits.maxWallMs);
  }

  private async ensureCacheDir(): Promise<void> {
    try {
      await fsp.mkdir(this.options.cacheDir, { recursive: true, mode: 0o700 });
    } catch {
      throw new PdfPageError(
        'pdf-pages-cache-unavailable',
        'PDF 页面缓存目录不可用，请联系管理员检查 PLM_PDF_PAGES_CACHE_DIR 的写入权限。',
        503,
      );
    }
  }

  private async readCachedPage(cacheFile: string): Promise<Omit<PdfPageImage,
    'page' | 'pageCount' | 'etag' | 'cached' | 'renderer'> | null> {
    try {
      const stat = await fsp.stat(cacheFile);
      if (!stat.isFile() || stat.size <= 0 || stat.size > this.options.maxPageBytes) return null;
      if (Date.now() - stat.mtimeMs > this.options.cacheTtlMs) {
        await fsp.rm(cacheFile, { force: true });
        return null;
      }
      const bytes = await fsp.readFile(cacheFile);
      const png = parsePng(bytes);
      if (!png) {
        await fsp.rm(cacheFile, { force: true });
        return null;
      }
      const now = new Date();
      try { await fsp.utimes(cacheFile, now, now); } catch { /* 读命中不依赖时间戳更新 */ }
      return { bytes, contentType: 'image/png', width: png.width, height: png.height };
    } catch {
      return null;
    }
  }

  private async storeCachedPage(tempDir: string, outputPath: string, cacheFile: string): Promise<void> {
    const staged = path.join(tempDir, 'staged.png');
    try {
      await fsp.copyFile(outputPath, staged);
      await fsp.rename(staged, cacheFile);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'EPERM' || code === 'EACCES') {
        try {
          if (await this.readCachedPage(cacheFile)) return;
        } catch { /* 下面给统一错误 */ }
      }
      // 缓存写失败不应让已经成功生成的页面变成不可用；下一次请求会重渲染。
    }
  }

  private async enforceCacheLimits(): Promise<void> {
    try {
      const names = await fsp.readdir(this.options.cacheDir);
      const files: Array<{ file: string; size: number; mtimeMs: number }> = [];
      let total = 0;
      const now = Date.now();
      for (const name of names) {
        if (!name.endsWith('.png')) continue;
        const file = path.join(this.options.cacheDir, name);
        try {
          const stat = await fsp.stat(file);
          if (!stat.isFile()) continue;
          if (now - stat.mtimeMs > this.options.cacheTtlMs) {
            await fsp.rm(file, { force: true });
            continue;
          }
          files.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
          total += stat.size;
        } catch { /* 并发清理/替换时跳过 */ }
      }
      files.sort((left, right) => left.mtimeMs - right.mtimeMs);
      while (files.length > this.options.maxCachePages || total > this.options.maxCacheBytes) {
        const oldest = files.shift();
        if (!oldest) break;
        try {
          await fsp.rm(oldest.file, { force: true });
          total -= oldest.size;
        } catch { /* 并发清理时跳过 */ }
      }
    } catch {
      // 清理失败不改变当前页成功交付。
    }
  }
}

export function createPdfPagesAdapter(options: PdfPagesOptions = {}): PdfPagesAdapter {
  return new PdfPagesAdapter(options);
}

export const PDF_PAGES_DEFAULTS = {
  maxViewablePages: DEFAULT_MAX_VIEWABLE_PAGES,
  dpi: DEFAULT_DPI,
  maxDimension: DEFAULT_MAX_DIMENSION,
  maxPageBytes: DEFAULT_MAX_PAGE_BYTES,
  maxCachePages: DEFAULT_MAX_CACHE_PAGES,
  maxCacheBytes: DEFAULT_MAX_CACHE_BYTES,
  cacheTtlMs: DEFAULT_CACHE_TTL_MS,
  previewLimits: DEFAULT_PREVIEW_LIMITS,
} as const;
