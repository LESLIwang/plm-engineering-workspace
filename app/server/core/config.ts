import path from 'node:path';
import { dataPaths, ensureDataDirs, resolveDataDir } from './data-path';

export type AppConfig = {
  port: number;
  host: string;
  /** 数据根目录：数据库、附件、备份都在这里，与程序目录彻底分离 */
  dataDir: string;
  databasePath: string;
  uploadDir: string;
  /**
   * 旧上传目录（升级兼容）：
   * 早期版本把附件落在默认数据区的 uploads；试用/测试实例改用独立 UPLOAD_DIR 后，
   * 老附件仍在原处。下载时只读回退到这里，避免"换目录即丢文件"。
   * 与 uploadDir 相同或目录不存在时为 null。
   */
  legacyUploadDir: string | null;
  backupDir: string;
  publicDir: string;
  clientOrigins: string[];
  maxUploadBytes: number;
  seedDemo: boolean;
  logLevel: string;
  /**
   * 旧产品级清单模块（/bom-versions、/bom-lines）是否挂载。
   * 默认挂载；设为 LEGACY_BOM=off 后相关接口统一返回 410，
   * 用于退役演练与回退 —— 真正删表前先把接口停下观察一段时间。
   */
  legacyBomEnabled: boolean;
  /**
   * 出站队列归档令牌。
   * 归档自动化（智能体定时任务）只凭这一个随机串就能读队列、写回执，
   * 不必持有任何用户密码，也不必走登录流程。为空表示不开放这条路。
   * 作用范围被写死在 /api/sync/outbox* 三个接口上，不构成全站通行证。
   */
  outboxToken: string;
   
  newObjectOwnership: 'compat' | 'require';
   
  bomOwnership: 'compat' | 'require';
   
  reqFolderPolicy: 'compat' | 'require';
  /**
   * 物料建料**只读预览**（B2 隔离能力）。默认关闭。
   *
   * 关闭时即使有 material.create 权限、直接请求端点也返回 404 FEATURE_DISABLED；
   * 只在前端隐藏入口不算关闭。打开不会改变旧建料入口的行为。
   */
  materialPreviewEnabled: boolean;
  /**
   * 预览的分类来源：
   * - `configured`（默认）：当前库有效末级 + 显式映射文件；没有批准映射即不可用；
   * - `fixture`：仅用于隔离测试/演示的示例树，页面必须标注"示例分类"。
   *
   * 只能由服务端启动配置显式选择，HTTP 请求参数不能切换。
   */
  materialPreviewClassification: 'configured' | 'fixture';
  /** 预览规则包路径（默认 shared/material-classify/rules/material-classify-v1.json） */
  materialPreviewRulesPath: string;
  /** 已批准分类映射路径（仅 configured 模式读取；默认 config/material-category-mapping.json） */
  materialPreviewMappingPath: string;
  /**
   * 新模型（stable_v1）**写入**总开关。默认关闭。
   *
   * 关闭时 `/api/md/v2/*` 一律 404 FEATURE_DISABLED；只隐藏前端不算关闭。
   * 打开也不代表可用：还要过 schema 就绪、分类批准、历史占用准备三道门槛。
   *
   * **分类来源不在这里配**：没有 `MATERIAL_WRITE_CLASSIFICATION` 这种环境变量，
   * 避免"设个变量就绕过批准"。测试通过 `createApp({ materialIdentity })` 显式注入合成分类。
   */
  materialWriteEnabled: boolean;
   
  materialIsolationMode: boolean;
};

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const port = Number(process.env.PORT || 3001);
  const configured = (process.env.CLIENT_ORIGIN || '')
    .split(',').map((origin) => origin.trim()).filter(Boolean);
  // 自身端口必须放行：构建产物的 script/link 带 crossorigin 属性，
  // 浏览器会带 Origin 发请求，若不在白名单会被 CORS 拦下，表现为白屏。
  const sameOrigin = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  const devOrigins = ['http://127.0.0.1:5173', 'http://localhost:5173'];

  // 数据目录：默认在用户数据区，不跟程序目录走，升级换包不影响数据
  const programDir = process.env.PLM_PROGRAM_DIR || process.cwd();
  const dataDir = resolveDataDir(programDir);
  const paths = dataPaths(dataDir);

   
  const explicitDb = process.env.DATABASE_PATH ? path.resolve(process.env.DATABASE_PATH) : null;
  const databasePath = explicitDb ?? paths.database;
  const uploadDir = process.env.UPLOAD_DIR ? path.resolve(process.env.UPLOAD_DIR) : paths.uploads;
  const defaultUploads = paths.uploads;
  const legacyUploadDir = defaultUploads === uploadDir ? null : defaultUploads;
  // 允许显式指定备份目录：演练要把备份放到独立位置，运维也可能要求备份落到独立磁盘
  const backupDir = process.env.BACKUP_DIR
    ? path.resolve(process.env.BACKUP_DIR)
    : explicitDb
      ? path.join(path.dirname(explicitDb), 'backups', 'auto')
      : paths.autoBackups;

   
  const finalDatabasePath = overrides.databasePath ?? databasePath;
  if (!explicitDb && finalDatabasePath !== ':memory:') ensureDataDirs(dataDir);

  return {
    port,
    host: process.env.HOST || '127.0.0.1',
    dataDir,
    databasePath,
    uploadDir,
    legacyUploadDir,
    backupDir,
    publicDir: path.resolve(process.env.PUBLIC_DIR || './dist'),
    clientOrigins: [...new Set([...configured, ...devOrigins, ...sameOrigin])],
    maxUploadBytes: 10 * 1024 * 1024,
     
    seedDemo: process.env.SEED_DEMO === 'true',
    logLevel: process.env.LOG_LEVEL || 'info',
    legacyBomEnabled: (process.env.LEGACY_BOM || 'on').toLowerCase() !== 'off',
    outboxToken: (process.env.PLM_OUTBOX_TOKEN || '').trim(),
    // 只认显式的 require；拼错、空值、其它写法一律留在 compat —— 开关不能"猜着开"
    newObjectOwnership: (process.env.MD_NEW_OBJECT_OWNERSHIP || '').trim().toLowerCase() === 'require'
      ? 'require' : 'compat',
    bomOwnership: (process.env.MD_BOM_OWNERSHIP || '').trim().toLowerCase() === 'require'
      ? 'require' : 'compat',
    reqFolderPolicy: (process.env.MD_REQ_FOLDER_POLICY || '').trim().toLowerCase() === 'require'
      ? 'require' : 'compat',
    // 预览默认关闭：只认显式 on；拼错/空值一律关闭，开关不能"猜着开"
    materialPreviewEnabled: (process.env.MATERIAL_PREVIEW || '').trim().toLowerCase() === 'on',
    // 演示模式必须显式点名 fixture；其它写法一律留在 configured（缺映射就不可用）
    materialPreviewClassification: (process.env.MATERIAL_PREVIEW_CLASSIFICATION || '').trim().toLowerCase() === 'fixture'
      ? 'fixture' : 'configured',
    materialPreviewRulesPath: process.env.MATERIAL_PREVIEW_RULES_PATH
      ? path.resolve(process.env.MATERIAL_PREVIEW_RULES_PATH)
      : path.resolve(programDir, 'shared/material-classify/rules/material-classify-v1.json'),
    materialPreviewMappingPath: process.env.MATERIAL_PREVIEW_MAPPING_PATH
      ? path.resolve(process.env.MATERIAL_PREVIEW_MAPPING_PATH)
      : path.resolve(programDir, 'config/material-category-mapping.json'),
    // 新模型写入默认关闭：只认显式 on
    materialWriteEnabled: (process.env.MATERIAL_WRITE || '').trim().toLowerCase() === 'on',
    // 隔离模式默认关闭：只认显式 on（运维演练/测试库用）
    materialIsolationMode: (process.env.MATERIAL_ISOLATION || '').trim().toLowerCase() === 'on',
    ...overrides,
  };
}
