/**
 * 预览解析进程池。
 *
 * 目标（A 的第 2 条裁决）：Office 解析不占业务服务进程。
 *  - **独立进程**：每个任务由 `spawn` 拉起一个 Node 子进程（独立 V8 堆），完成即退出；
 *  - **并发**：同时最多 `concurrency` 个子进程；
 *  - **排队**：超出并发的任务进队列，队列上限 `maxQueue`，等待超过 `queueWaitMs` 直接给“忙”；
 *  - **耗时**：子进程超过 `maxWallMs` 被 SIGKILL，任务以“超时”结束，不留半成品；
 *  - **内存**：子进程带 `--max-old-space-size`，超限由 V8 中止，父进程按异常退出处理；
 *  - **体量**：输入字节与压缩包条目/解压字节由 `guardZip` 在解压前挡住。
 *
 * 父进程只在子进程返回 JSON 后合并权限字段，从不信任子进程做权限判断。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PdfPageError,
  type PdfPageErrorCode,
  type PdfPageImage,
  type PdfPageInfo,
} from './pdf-pages';
import type { PreviewJob, PreviewLimits, PreviewWorkerResult } from './types';

/**
 * 源码运行沿用 TS worker；打包分发时可由启动环境指向已编译的 worker，
 * 避免运行期再依赖 tsx/esbuild。未设置时行为与原来完全一致。
 */
const PACKAGED_WORKER = (process.env.PLM_PREVIEW_WORKER_PATH ?? '').trim();
const WORKER_PATH = PACKAGED_WORKER
  ? path.resolve(PACKAGED_WORKER)
  : fileURLToPath(new URL('./worker.ts', import.meta.url));
const WORKER_ENTRY_PATH = PACKAGED_WORKER
  ? WORKER_PATH
  : `./${path.relative(process.cwd(), WORKER_PATH).replace(/\\/g, '/')}`;
const SOURCE_WORKER_LOADER = './tools/ts-extension-loader.mjs';
/**
 * 源码态使用同版 Node 自带的 TypeScript transform，不启动 esbuild 服务；
 * Windows 受限 worker 不能派生 tsx 的 esbuild 子进程。打包态仍直接运行指定 worker。
 */
const WORKER_ENTRY_ARGS = PACKAGED_WORKER
  ? [WORKER_PATH]
  : ['--experimental-transform-types', '--experimental-loader', SOURCE_WORKER_LOADER, WORKER_ENTRY_PATH];

export type PreviewRun = {
  result: PreviewWorkerResult;
  /** 子进程 pid：与业务进程不同，可直接作为“解析不在本进程”的证据 */
  pid: number | null;
  parseMs: number;
  queuedMs: number;
  /** 仅服务端诊断用，不返回给浏览器 */
  detail?: string;
};

/** 队列满或排队超时：调用方转成 429，不占住请求 */
export class PreviewBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PreviewBusyError';
  }
}

type Waiter = {
  job: PreviewJob;
  enqueuedAt: number;
  resolve: (run: PreviewRun) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export type PreviewPoolStats = {
  active: number;
  queued: number;
  concurrency: number;
  maxQueue: number;
  served: number;
  timeouts: number;
  busy: number;
};

export class PreviewPool {
  private active = 0;
  private queue: Waiter[] = [];
  private served = 0;
  private timeouts = 0;
  private busy = 0;

  constructor(private readonly limits: PreviewLimits) {}

  stats(): PreviewPoolStats {
    return {
      active: this.active, queued: this.queue.length, concurrency: this.limits.concurrency,
      maxQueue: this.limits.maxQueue, served: this.served, timeouts: this.timeouts, busy: this.busy,
    };
  }

  async run(job: PreviewJob): Promise<PreviewRun> {
    if (this.active >= this.limits.concurrency) {
      if (this.queue.length >= this.limits.maxQueue) {
        this.busy += 1;
        throw new PreviewBusyError(
          `预览解析正在排队（同时最多 ${this.limits.concurrency} 个，队列已满 ${this.limits.maxQueue} 个），请稍后重试`,
        );
      }
      return new Promise<PreviewRun>((resolve, reject) => {
        const waiter: Waiter = {
          job, enqueuedAt: Date.now(), resolve, reject,
          timer: setTimeout(() => {
            const index = this.queue.indexOf(waiter);
            if (index >= 0) this.queue.splice(index, 1);
            this.timeouts += 1;
            reject(new PreviewBusyError('预览解析排队超时（前面的任务还没结束），请稍后重试'));
          }, this.limits.queueWaitMs),
        };
        this.queue.push(waiter);
      });
    }
    return this.execute(job, 0);
  }

  async pdfPagesInfo(filePath: string): Promise<PdfPageInfo> {
    const run = await this.run({ op: 'pdf-pages-info', filePath, limits: this.limits });
    const result = run.result;
    if (!result.ok) throw pdfPageErrorFromWorker(result, run.detail);
    if (!('pdfPages' in result) || result.pdfPages.kind !== 'info') {
      throw new PdfPageError('pdf-pages-render-failed', 'PDF 页信息任务返回了无效结果，请稍后重试。', 503);
    }
    return result.pdfPages.info;
  }

  async pdfPagesPage(filePath: string, page: number): Promise<PdfPageImage> {
    const run = await this.run({
      op: 'pdf-pages-page', filePath, page, limits: this.limits,
    });
    const result = run.result;
    if (!result.ok) throw pdfPageErrorFromWorker(result, run.detail);
    if (!('pdfPages' in result) || result.pdfPages.kind !== 'page') {
      throw new PdfPageError('pdf-pages-render-failed', 'PDF 页图任务返回了无效结果，请稍后重试。', 503);
    }
    const { bytesBase64, ...metadata } = result.pdfPages.image;
    return { ...metadata, bytes: Buffer.from(bytesBase64, 'base64') };
  }

  private pump(): void {
    while (this.active < this.limits.concurrency && this.queue.length > 0) {
      const waiter = this.queue.shift() as Waiter;
      clearTimeout(waiter.timer);
      const queuedMs = Date.now() - waiter.enqueuedAt;
      this.execute(waiter.job, queuedMs).then(waiter.resolve, waiter.reject);
    }
  }

  private execute(job: PreviewJob, queuedMs: number): Promise<PreviewRun> {
    this.active += 1;
    return new Promise<PreviewRun>((resolve) => {
      const started = Date.now();
      let settled = false;
      let stderrTail = '';
      let child: ReturnType<typeof spawn>;
      let tempDir: string | null = null;
      let resultPath: string | null = null;
      let fileBridge = false;

      const cleanup = () => {
        if (!tempDir) return;
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* 清理失败不改变任务结果 */ }
      };
      const failToStart = (error: unknown) => {
        cleanup();
        this.active -= 1;
        this.pump();
        resolve({
          result: {
            ok: false,
            limited: true,
            reason: '预览解析进程无法启动，可能受系统进程策略或资源限制；本次未在业务进程内降级解析',
          },
          pid: null,
          parseMs: Date.now() - started,
          queuedMs,
          detail: `spawn: ${(error as Error).message}`,
        });
      };

      const args = [`--max-old-space-size=${job.limits.workerHeapMb}`, ...WORKER_ENTRY_ARGS];
      const baseEnv = { ...process.env, PLM_PREVIEW_CHILD: '1' };
      try {
        child = spawn(
          process.execPath,
          args,
          {
            cwd: process.cwd(),
            stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
            env: baseEnv,
          },
        );
      } catch (error) {
        /**
         * 受限 Windows 策略可能禁止 Node 创建 IPC/pipe。此时再以“任务文件进、
         * 结果文件出、stdio 忽略”的方式启动同一独立进程；仍保留独立堆、超时、
         * 并发与队列，绝不在业务进程内解析。
         */
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== 'EPERM' && code !== 'EACCES') {
          failToStart(error);
          return;
        }
        let stdoutFd: number | null = null;
        let stderrFd: number | null = null;
        try {
          tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plm-preview-'));
          const jobPath = path.join(tempDir, 'job.json');
          resultPath = path.join(tempDir, 'result.json');
          const stdoutPath = path.join(tempDir, 'stdout.log');
          const stderrPath = path.join(tempDir, 'stderr.log');
          fs.writeFileSync(jobPath, JSON.stringify(job), 'utf8');
          stdoutFd = fs.openSync(stdoutPath, 'w');
          stderrFd = fs.openSync(stderrPath, 'w');
          child = spawn(
            process.execPath,
            args,
            {
              cwd: process.cwd(),
              stdio: ['ignore', stdoutFd, stderrFd],
              env: {
                ...baseEnv,
                PLM_PREVIEW_STDIO_JOB: jobPath,
                PLM_PREVIEW_STDIO_RESULT: resultPath,
              },
            },
          );
          fs.closeSync(stdoutFd);
          stdoutFd = null;
          fs.closeSync(stderrFd);
          stderrFd = null;
          fileBridge = true;
        } catch (fallbackError) {
          if (stdoutFd !== null) try { fs.closeSync(stdoutFd); } catch { /* 已关闭 */ }
          if (stderrFd !== null) try { fs.closeSync(stderrFd); } catch { /* 已关闭 */ }
          failToStart(fallbackError);
          return;
        }
      }

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-800);
      });

      const finish = (result: PreviewWorkerResult, detail?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
        cleanup();
        this.active -= 1;
        if (result.ok) this.served += 1;
        const run: PreviewRun = { result, pid: child.pid ?? null, parseMs: Date.now() - started, queuedMs, ...(detail ? { detail } : {}) };
        this.pump();
        resolve(run);
      };

      const timer = setTimeout(() => {
        this.timeouts += 1;
        finish({
          ok: false, limited: true,
          reason: `解析超过 ${Math.round(job.limits.maxWallMs / 1000)} 秒，已结束本次任务并释放资源；请下载原件查看`,
        }, 'timeout');
      }, job.limits.maxWallMs);

      child.on('message', (message: { type?: string; result?: PreviewWorkerResult }) => {
        if (message?.type !== 'result' || !message.result) return;
        finish(message.result);
      });

      child.on('error', (error) => {
        finish({ ok: false, limited: false, reason: '预览解析进程启动失败，请稍后重试或下载原件' }, `spawn: ${error.message}`);
      });

      child.on('exit', (code, signal) => {
        if (settled) return;
        if (fileBridge && resultPath) {
          try {
            const parsed = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as PreviewWorkerResult;
            finish(parsed, 'file-bridge');
            return;
          } catch {
            stderrTail = fs.readFileSync(path.join(tempDir as string, 'stderr.log'), 'utf8').slice(-800);
          }
        }
        const hint = /heap out of memory|Allocation failed/i.test(stderrTail)
          ? '解析占用内存超过子进程上限，已结束本次任务并释放资源'
          : '预览解析进程异常结束，可能已超出内存或格式异常；请下载原件查看';
        finish(
          { ok: false, limited: true, reason: hint },
          `exit=${code ?? 'null'} signal=${signal ?? 'null'} ${stderrTail.split('\n').filter(Boolean).slice(-2).join(' | ')}`,
        );
      });

      if (!fileBridge) {
        try {
          child.send({ type: 'parse', job });
        } catch (error) {
          finish({ ok: false, limited: false, reason: '预览任务无法送达解析进程，请稍后重试' }, `send: ${(error as Error).message}`);
        }
      }
    });
  }
}

function pdfPageErrorFromWorker(
  result: Extract<PreviewWorkerResult, { ok: false }>,
  detail?: string,
): Error {
  if (result.pdfPagesError) {
    return new PdfPageError(
      result.pdfPagesError.code as PdfPageErrorCode,
      result.reason,
      result.pdfPagesError.status,
    );
  }
  if (detail === 'timeout') {
    return new PdfPageError('pdf-pages-timeout', result.reason, 504);
  }
  return new PdfPageError('pdf-pages-render-failed', result.reason, 503);
}

let shared: PreviewPool | null = null;
let sharedKey = '';

/** 进程内单例：同一业务进程共享并发与队列，避免每个请求各开一套 */
export function previewPool(limits: PreviewLimits): PreviewPool {
  const key = `${limits.concurrency}:${limits.maxQueue}:${limits.maxWallMs}:${limits.queueWaitMs}`;
  if (!shared || sharedKey !== key) {
    shared = new PreviewPool(limits);
    sharedKey = key;
  }
  return shared;
}

/**
 * PDF 页 bridge 使用的执行器。每次 info/page 都拉起现有预览池的独立 worker，
 * 不在业务进程内加载 PDF 解析库，也不绕过池的并发、排队和总超时。
 */
export function pdfPagesExecutor(limits: PreviewLimits): {
  info: (filePath: string) => Promise<PdfPageInfo>;
  page: (filePath: string, page: number) => Promise<PdfPageImage>;
} {
  const pool = previewPool(limits);
  return {
    info: (filePath) => pool.pdfPagesInfo(filePath),
    page: (filePath, page) => pool.pdfPagesPage(filePath, page),
  };
}
