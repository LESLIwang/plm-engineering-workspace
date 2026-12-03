import { countUserTables } from './db/introspect';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Db } from './database';

 

export type BackupFile = {
  file: string;
  bytes: number;
  at: string;
  sha256: string;
  reason: string;
};

type IndexEntry = BackupFile;

const INDEX_NAME = 'index.jsonl';
const KEEP_RECENT = 60;

function stamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function sha256Of(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function appendIndex(dir: string, entry: IndexEntry) {
  try {
    fs.appendFileSync(path.join(dir, INDEX_NAME), `${JSON.stringify(entry)}\n`);
  } catch {
    /* 备份成功即达标，索引写失败不应阻断启动 */
  }
}

/**
 * 升级前备份（**严格版**）：失败就抛错，不允许"备份没成但照样升级"。
 *
 * 与 `createBackup` 的区别只有一处，但很要命：日常启动的自动备份失败可以容忍
 * （下次再来一份），结构升级前的快照失败必须停机——没有退路的迁移不该跑。
 */
export function createBackupStrict(db: Db, backupDir: string, reason: string): BackupFile {
  const backup = createBackup(db, backupDir, reason);
  if (!backup) {
    throw new Error(
      `升级前备份失败（目录 ${backupDir}）。为保护数据，本次升级已中止；` +
      '请检查磁盘空间与目录权限后重启。',
    );
  }
  return backup;
}

/**
 * 生成一份冷备份。
 * @returns 备份信息；数据库为空或备份失败时返回 null（不抛异常，避免启动被备份问题拖死）
 */
export function createBackup(db: Db, backupDir: string, reason: string): BackupFile | null {
  try {
    fs.mkdirSync(backupDir, { recursive: true });

    // 空库不值得备份：一个表都没建的情况说明是首次初始化
    const tableCount = countUserTables(db);
    if (!tableCount) return null;

    const at = new Date();
    const base = `plm-${stamp(at)}`;
    let target = path.join(backupDir, `${base}.db`);
    let suffix = 1;
    while (fs.existsSync(target)) {
      target = path.join(backupDir, `${base}-${suffix}.db`);
      suffix += 1;
    }

    // WAL 内容先落盘，再让 SQLite 写一致快照
    db.pragma('wal_checkpoint(PASSIVE)');
    db.exec(`VACUUM INTO '${target.replace(/\\/g, '/').replace(/'/g, "''")}'`);

    const entry: BackupFile = {
      file: target,
      bytes: fs.statSync(target).size,
      at: at.toISOString(),
      sha256: sha256Of(target),
      reason,
    };
    appendIndex(backupDir, entry);
    pruneBackups(backupDir);
    return entry;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[备份] 自动备份失败：${message}\n`);
    return null;
  }
}

/** 只保留最近若干份自动备份，避免把盘占满；更早的按目录里的 index 能查到去向 */
export function pruneBackups(backupDir: string, keep = KEEP_RECENT) {
  try {
    // 文件名里带时间戳，按名字倒序即时间倒序（同一秒内的多份再按 mtime 兜底），
    // 不能只按 mtime：批量生成的备份 mtime 可能完全相同，排序不稳定会删错对象
    const files = fs.readdirSync(backupDir)
      .filter((name) => /^plm-\d{8}-\d{6}(-\d+)?\.db$/.test(name))
      .map((name) => ({ name, time: fs.statSync(path.join(backupDir, name)).mtimeMs }))
      .sort((a, b) => (a.name === b.name ? b.time - a.time : a.name < b.name ? 1 : -1));
    for (const item of files.slice(keep)) {
      fs.rmSync(path.join(backupDir, item.name), { force: true });
    }
  } catch {
    /* 清理失败不影响主流程 */
  }
}

/** 列出已有备份，最新在前 */
export function listBackups(backupDir: string): Array<{ file: string; name: string; bytes: number; at: string }> {
  try {
    return fs.readdirSync(backupDir)
      .filter((name) => name.endsWith('.db'))
      .map((name) => {
        const full = path.join(backupDir, name);
        const stat = fs.statSync(full);
        return { file: full, name, bytes: stat.size, at: stat.mtime.toISOString() };
      })
      .sort((a, b) => (a.at < b.at ? 1 : -1));
  } catch {
    return [];
  }
}

/** 距上一次自动备份过去多久（分钟）；无备份返回 Infinity */
export function minutesSinceLastBackup(backupDir: string): number {
  const latest = listBackups(backupDir)[0];
  if (!latest) return Number.POSITIVE_INFINITY;
  return (Date.now() - new Date(latest.at).getTime()) / 60000;
}

/**
 * 启动时按间隔决定是否备份。
 * 间隔默认 30 分钟，避免频繁启动把备份目录刷爆。
 */
export function backupOnStartup(db: Db, backupDir: string, minIntervalMinutes = 30): BackupFile | null {
  if (minutesSinceLastBackup(backupDir) < minIntervalMinutes) return null;
  return createBackup(db, backupDir, '启动自动备份');
}

// ─────────────────────────────────────────────────────────────────────────────
// 全量备份（数据库 + 附件）
//
// 为什么单文件 DB 备份不够：PLM 里除了结构化数据，还有图纸、影像、PDF 等附件，
// 它们在 data/uploads 下按物料/单据分目录存放。只备份 .db 的话，恢复到空环境后
// 物料行还在、点开图纸是 404 —— 这类"看起来恢复了、其实丢了东西"最难在演练时发现。
//
// 形态：backups/full/plm-full-{时间戳}/ 目录
//   ├── plm.db          VACUUM INTO 出来的一致快照
//   ├── uploads/        附件原样复制
//   └── manifest.json   逐文件 sha256 + 表数量 + 结构版本，恢复前用它校验
// 不用 zip：项目不引第三方压缩库，目录形态反而能直接核对、能局部恢复。
// ─────────────────────────────────────────────────────────────────────────────

export type FullBackup = {
  dir: string;
  at: string;
  reason: string;
  dbBytes: number;
  uploadFiles: number;
  uploadBytes: number;
  /** manifest.json 自身的 sha256，恢复前比对可发现整包被篡改/截断 */
  manifestSha256: string;
};

const FULL_DIR = 'full';
const FULL_KEEP = 7;

function walkFiles(root: string, base = root, hash = true): Array<{ rel: string; bytes: number; sha256: string }> {
  const out: Array<{ rel: string; bytes: number; sha256: string }> = [];
  const entries = fs.readdirSync(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, base, hash));
    } else if (entry.isFile()) {
      out.push({
        rel: path.relative(base, full).replace(/\\/g, '/'),
        bytes: fs.statSync(full).size,
        sha256: hash ? sha256Of(full) : '',
      });
    }
  }
  return out;
}

/**
 * 附件目录的同步递归复制。
 *
 * 不用 `fs.cpSync`：本机 Node 22.23.4 对 D: 下的空目录调用 cpSync 会直接终止进程
 * （exit 127、无异常），备份请求表现为连接被重置、留下 .incomplete。这里自己递归，
 * 逐文件 copyFileSync，失败会抛回 createFullBackup 的 catch，不会静默停服。
 */
function copyDirSync(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirSync(from, to);
    else fs.copyFileSync(from, to);
  }
}

/**
 * 生成一份全量备份（DB 快照 + 附件目录 + 清单）。
 * 失败不抛异常：备份是"锦上添花"，不能把它自己的问题升级成服务不可用。
 */
export function createFullBackup(
  db: Db,
  backupDir: string,
  uploadDir: string,
  reason: string,
): FullBackup | null {
  let stagingDir: string | null = null;
  try {
    const at = new Date();
    const root = path.resolve(backupDir, FULL_DIR);
    fs.mkdirSync(root, { recursive: true });
    const base = `plm-full-${stamp(at)}`;
    let dir = path.join(root, base);
    for (let suffix = 1; fs.existsSync(dir); suffix += 1) dir = path.join(root, `${base}-${suffix}`);
    // 未完成的包不使用正式前缀；只有 DB、附件与清单都写完才原子发布。
    stagingDir = fs.mkdtempSync(path.join(root, '.incomplete-'));

    // 1. 数据库一致快照（WAL 一并落进去）
    const dbFile = path.join(stagingDir, 'plm.db');
    db.exec(`VACUUM INTO '${dbFile.replace(/\\/g, '/').replace(/'/g, "''")}'`);
    const dbBytes = fs.statSync(dbFile).size;

    // 2. 附件目录整份复制（不存在就跳过，空目录也算合法状态）
    let uploadFiles = 0;
    let uploadBytes = 0;
    const uploadTarget = path.join(stagingDir, 'uploads');
    if (fs.existsSync(uploadDir)) {
      copyDirSync(uploadDir, uploadTarget);
      const files = walkFiles(uploadTarget);
      uploadFiles = files.length;
      uploadBytes = files.reduce((sum, f) => sum + f.bytes, 0);
    } else {
      fs.mkdirSync(uploadTarget, { recursive: true });
    }

    // 3. 清单：恢复前用它验证"包里到底有什么、有没有缺"
    const manifest = {
      at: at.toISOString(),
      reason,
      db: { file: 'plm.db', bytes: dbBytes, sha256: sha256Of(dbFile) },
      uploads: {
        dir: 'uploads',
        fileCount: uploadFiles,
        bytes: uploadBytes,
        files: walkFiles(uploadTarget),
      },
    };
    const manifestFile = path.join(stagingDir, 'manifest.json');
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), 'utf8');

    const result: FullBackup = {
      dir,
      at: at.toISOString(),
      reason,
      dbBytes,
      uploadFiles,
      uploadBytes,
      manifestSha256: sha256Of(manifestFile),
    };

    fs.renameSync(stagingDir, dir);
    stagingDir = null;
    pruneFullBackups(backupDir);
    return result;
  } catch (error) {
    // 原来这里 return null 把异常吞了：磁盘满、目录被配成文件、权限不足全都无声无息，
    // 表现为"备份列表一直是空的"，而日志里一个字都没有 —— 这种"静默不备份"比报错可怕得多。
    // 演练时正是这条被揪出来的：把备份目录故意配成普通文件，系统照常跑、照常不报，无人知晓。
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[备份] 全量备份失败：${message}\n`);
    if (stagingDir) {
      // 仅清理本次 mkdtemp 创建的暂存目录；历史失败包留给运维排查。
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* 不覆盖原始错误 */ }
    }
    return null;
  }
}

/** 只保留最近 N 份全量包 */
export function pruneFullBackups(backupDir: string, keep = FULL_KEEP): void {
  try {
    // 未完成/损坏包不占用保留名额，也不能挤掉有效恢复点。
    for (const item of listFullBackups(backupDir).slice(keep)) {
      fs.rmSync(item.dir, { recursive: true, force: true });
    }
  } catch {
    /* 清理失败不影响主流程 */
  }
}

/** 列出完整全量包，最新在前；界面可只检查清单与大小，避免每次刷新重读全部附件内容。 */
export function listFullBackups(backupDir: string, verifyHashes = true): Array<{ dir: string; name: string; at: string; bytes: number }> {
  try {
    const root = path.join(backupDir, FULL_DIR);
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('plm-full-'))
      .flatMap((entry) => {
        const full = path.join(root, entry.name);
        try {
          const manifest = JSON.parse(fs.readFileSync(path.join(full, 'manifest.json'), 'utf8'));
          if (manifest?.db?.file !== 'plm.db' || manifest?.uploads?.dir !== 'uploads'
            || !Array.isArray(manifest.uploads.files)
            || manifest.uploads.fileCount !== manifest.uploads.files.length
            || !Number.isFinite(Date.parse(manifest.at))) return [];
          const files = walkFiles(full, full, verifyHashes);
          const actual = new Map(files.map((file) => [file.rel, file]));
          const matches = (rel: string, expected: { bytes: number; sha256: string }) => {
            const file = actual.get(rel);
            return file?.bytes === expected.bytes && (!verifyHashes || file?.sha256 === expected.sha256);
          };
          if (!matches('plm.db', manifest.db)
            || !fs.statSync(path.join(full, 'uploads')).isDirectory()
            || !manifest.uploads.files.every((file: { rel: string; bytes: number; sha256: string }) =>
              typeof file.rel === 'string' && matches(`uploads/${file.rel}`, file))) return [];
          return [{
            dir: full,
            name: entry.name,
            at: new Date(manifest.at).toISOString(),
            bytes: files.reduce((sum, f) => sum + f.bytes, 0),
          }];
        } catch {
          return []; // 旧版残留空目录、坏清单与损坏附件都不是有效恢复点。
        }
      })
      .sort((a, b) => b.at.localeCompare(a.at) || b.name.localeCompare(a.name));
  } catch {
    return [];
  }
}

/** 最近一次全量备份距今多少小时；没有则 Infinity */
export function hoursSinceLastFullBackup(backupDir: string): number {
  const latest = listFullBackups(backupDir)[0];
  if (!latest) return Number.POSITIVE_INFINITY;
  return (Date.now() - new Date(latest.at).getTime()) / 3600_000;
}

export type BackupTimerOptions = {
  backupDir: string;
  uploadDir: string;
  /** 轻量备份（仅数据库）间隔，小时 */
  intervalHours?: number;
  /** 全量备份（含附件）间隔，小时 */
  fullEveryHours?: number;
  /** 每次动作写日志；测试时可关掉 */
  log?: (line: string) => void;
};

/**
 * 常驻定时备份。
 *
 * 之前的实现只在启动、升级、手动三个时机备份 —— 服务连续运行一个月，
 * 备份就停在启动那一刻，"最近备份"变成一个月前，等于没有。
 *
 * 定时器用 unref()，不阻止进程退出；返回句柄方便测试与优雅关闭时 stop()。
 */
export function startBackupTimer(db: Db, options: BackupTimerOptions): { stop: () => void; tick: () => void } {
  const {
    backupDir,
    uploadDir,
    intervalHours = 6,
    fullEveryHours = 24,
    log = (line) => process.stdout.write(`${line}\n`),
  } = options;

  const tick = () => {
    try {
      if (hoursSinceLastFullBackup(backupDir) >= fullEveryHours) {
        const full = createFullBackup(db, backupDir, uploadDir, '定时全量备份');
        if (full) {
          log(`[备份] 全量（库+附件）：${full.dir}（库 ${(full.dbBytes / 1024).toFixed(0)} KB，附件 ${full.uploadFiles} 个文件 ${(full.uploadBytes / 1024).toFixed(0)} KB）`);
        }
        return;
      }
      // 轻量快照比全量便宜得多，但也按同样的节流走，避免同一小时重复写
      if (minutesSinceLastBackup(backupDir) >= intervalHours * 60) {
        const snapshot = createBackup(db, backupDir, '定时自动备份');
        if (snapshot) log(`[备份] 数据库快照：${snapshot.file}（${(snapshot.bytes / 1024).toFixed(0)} KB）`);
      }
    } catch (error) {
      log(`[备份] 定时备份失败：${(error as Error).message}`);
    }
  };

  // 检查频率取"两个周期里更短的那个"，最短 10 秒。
  // 原来写死 Math.max(1, intervalHours) 小时，导致把间隔调到分钟级做加速演练时，
  // 定时器仍然一小时才醒一次 —— 参数改了但不生效，这种"改了没用"最难查。
  const tickHours = Math.min(intervalHours, fullEveryHours);
  const tickMs = Math.max(10_000, tickHours * 3600_000);
  const timer = setInterval(tick, tickMs);
  // 常驻定时器不应该拦住进程退出（CLI、测试、优雅关闭）
  timer.unref?.();

  return { stop: () => clearInterval(timer), tick };
}
