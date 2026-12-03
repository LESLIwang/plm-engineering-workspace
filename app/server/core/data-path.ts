import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 数据目录解析 —— 单一事实来源。
 *
 * 为什么要有这个模块：
 * 之前数据放在"程序目录下的 数据/"，每换一次程序包就等于换一次数据库，
 * 导致"平台升级一次、基础数据推倒一次"。这里把数据目录从程序目录里彻底剥离，
 * 升级只替换程序，数据原地不动。
 *
 * 优先级（从高到低）：
 * 1. 环境变量 PLM_DATA_DIR            —— 临时指向任意目录（测试、U 盘、网盘）
 * 2. 程序目录下的 data-path.txt       —— 用户在文件里写一行绝对路径即可改位置
 * 3. 系统用户数据目录                 —— Windows: %LOCALAPPDATA%\PersonalPLM
 *                                       macOS:   ~/Library/Application Support/PersonalPLM
 *                                       Linux:   ~/.local/share/personal-plm
 */
export function resolveDataDir(programDir?: string): string {
  const fromEnv = (process.env.PLM_DATA_DIR || '').trim();
  if (fromEnv) return path.resolve(fromEnv);

  const pointer = programDir ? path.join(programDir, 'data-path.txt') : null;
  if (pointer && fs.existsSync(pointer)) {
    // 允许注释行（# 开头）与空行；取第一条有效路径
    const target = fs
      .readFileSync(pointer, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith('#'));
    if (target) return path.resolve(target);
  }

  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'PersonalPLM');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'PersonalPLM');
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(xdg, 'personal-plm');
}

/** 数据目录内的标准结构，任何模块都从这里取路径，不要各自拼字符串 */
export function dataPaths(dataDir: string) {
  return {
    root: dataDir,
    database: path.join(dataDir, 'plm.db'),
    uploads: path.join(dataDir, 'uploads'),
    backups: path.join(dataDir, 'backups'),
    autoBackups: path.join(dataDir, 'backups', 'auto'),
    logs: path.join(dataDir, 'logs'),
  };
}

/** 建齐目录，幂等 */
export function ensureDataDirs(dataDir: string) {
  const paths = dataPaths(dataDir);
  for (const dir of [paths.root, paths.uploads, paths.backups, paths.autoBackups, paths.logs]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return paths;
}
