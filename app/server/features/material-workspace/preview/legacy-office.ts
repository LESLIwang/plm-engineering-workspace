/**
 * 旧版 Office（.doc / .xls / .ppt）只读预览。
 *
 * 本机不把 Office 套件塞进业务进程，也不在候选里分发 LibreOffice：
 * 由 `PLM_SOFFICE_PATH` 指向本机可移植的 soffice(.com)，在预览子进程里
 * 先转成同族 OOXML（docx/xlsx/pptx），再交给现有 JSZip 解析器。
 *
 * 边界：
 * - 只读；不改上传原件、不写业务库；
 * - 每次转换使用独立临时目录与独立 LibreOffice profile，避免并发锁；
 * - 超时/失败给明确原因，不抛 500；未配置时提示可下载原件；
 * - 版式可能与原件有差异，界面注明“以原件为准”。
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { docxManifest, pptxManifest, xlsxManifest } from './parse';
import {
  PreviewProblem, type PreviewAccess, type PreviewLimits, type PreviewManifest, type PreviewSource,
} from './types';

const CONVERT: Record<string, { target: 'docx' | 'xlsx' | 'pptx'; filter: string }> = {
  doc: { target: 'docx', filter: 'docx:Office Open XML Text' },
  xls: { target: 'xlsx', filter: 'xlsx:Calc MS Excel 2007 XML' },
  ppt: { target: 'pptx', filter: 'pptx:Impress MS PowerPoint 2007 XML' },
};

export type LegacyOfficeState = {
  status: 'ok' | 'unconfigured' | 'invalid';
  env: 'PLM_SOFFICE_PATH';
  reason: string;
};

/** 只认显式配置；不回显主机路径。 */
export function legacyOfficeState(env: NodeJS.ProcessEnv = process.env): LegacyOfficeState {
  const raw = (env.PLM_SOFFICE_PATH ?? '').trim();
  if (!raw) {
    return {
      status: 'unconfigured', env: 'PLM_SOFFICE_PATH',
      reason: '旧版 Office 读取器未配置：未设置 PLM_SOFFICE_PATH。.doc / .xls / .ppt 仍可下载原件；'
        + '另存为 .docx / .xlsx / .pptx 后可直接预览。',
    };
  }
  const resolved = path.resolve(raw);
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      return { status: 'invalid', env: 'PLM_SOFFICE_PATH', reason: '旧版 Office 读取器路径无效：PLM_SOFFICE_PATH 应指向 soffice 可执行文件。' };
    }
  } catch {
    return { status: 'invalid', env: 'PLM_SOFFICE_PATH', reason: '旧版 Office 读取器路径无效：PLM_SOFFICE_PATH 指向的文件不存在或不可访问。' };
  }
  return { status: 'ok', env: 'PLM_SOFFICE_PATH', reason: '旧版 Office 读取器已启用。' };
}

function officeProblem(): PreviewProblem {
  const state = legacyOfficeState();
  return new PreviewProblem(
    'invalid', state.reason, state.status === 'unconfigured' ? 'reader-unconfigured' : 'reader-invalid',
  );
}

function runSoffice(executable: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      resolve({ code, stderr: stderr.slice(-600) });
    };
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', () => finish(null));
    child.on('exit', (code) => finish(code));
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      finish(null);
    }, timeoutMs);
    timer.unref?.();
  });
}

/**
 * 转换并解析。调用方只在 source.ext 为 doc/xls/ppt 时进入。
 */
export async function legacyOfficeManifest(
  buffer: Buffer,
  source: PreviewSource,
  limits: PreviewLimits,
  access: PreviewAccess,
): Promise<PreviewManifest> {
  const spec = CONVERT[source.ext];
  if (!spec) throw new PreviewProblem('invalid', '不是旧版 Office 格式');
  const state = legacyOfficeState();
  if (state.status !== 'ok') throw officeProblem();

  const cacheRoot = (process.env.PLM_OFFICE_CACHE_DIR ?? '').trim() || os.tmpdir();
  try { fs.mkdirSync(cacheRoot, { recursive: true }); } catch { /* 交给下面 mkdtemp 报错 */ }
  let work: string;
  try {
    work = fs.mkdtempSync(path.join(cacheRoot, 'lo-'));
  } catch {
    throw new PreviewProblem('invalid', '旧版 Office 转换临时目录不可写；可下载原件查看。', 'reader-invalid');
  }

  const input = path.join(work, `input.${source.ext}`);
  const profile = path.join(work, 'profile');
  const outDir = path.join(work, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(input, buffer);

  try {
    /**
     * 同一份旧文件的转换结果按内容哈希缓存：LibreOffice 首次约 8 秒，
     * 重复打开不应再等一次。缓存只存派生 OOXML，不替代原件，也不改原件。
     */
    const digest = createHash('sha256').update(buffer).digest('hex');
    const cached = path.join(cacheRoot, `${digest}.${spec.target}`);
    let converted: Buffer;
    if (fs.existsSync(cached)) {
      converted = fs.readFileSync(cached);
    } else {
      const executable = path.resolve((process.env.PLM_SOFFICE_PATH ?? '').trim());
      const result = await runSoffice(executable, [
        '--headless', '--norestore', '--nolockcheck', '--nodefault', '--nofirststartwizard',
        `-env:UserInstallation=${pathToFileURL(profile).href}`,
        '--convert-to', spec.filter,
        '--outdir', outDir, input,
      ], 30_000);

      const output = path.join(outDir, `input.${spec.target}`);
      if (result.code !== 0 || !fs.existsSync(output)) {
        throw new PreviewProblem(
          'invalid',
          `旧版 ${source.ext.toUpperCase()} 未能转换出可预览内容（可能是加密、损坏或读取器未就绪）；可下载原件用本机 Office 打开。`,
          'reader-invalid',
        );
      }
      converted = fs.readFileSync(output);
      try {
        const temp = `${cached}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(temp, converted);
        fs.renameSync(temp, cached);
      } catch { /* 缓存写不了不影响本次预览 */ }
    }
    const note = `旧版 .${source.ext} 由本地 LibreOffice 只读转换后展示；版式、批注可能与原件有差异，下载原件为准。`;
    if (spec.target === 'docx') {
      const manifest = await docxManifest(converted, source, limits, access) as Extract<PreviewManifest, { kind: 'docx' }>;
      return { ...manifest, note: `${manifest.note} ${note}` };
    }
    if (spec.target === 'xlsx') {
      const manifest = await xlsxManifest(converted, source, limits, access) as Extract<PreviewManifest, { kind: 'xlsx' }>;
      return { ...manifest, note: `${manifest.note} ${note}` };
    }
    const manifest = await pptxManifest(converted, source, limits, access) as Extract<PreviewManifest, { kind: 'pptx' }>;
    return { ...manifest, note: `${manifest.note} ${note}` };
  } finally {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响结果 */ }
  }
}
