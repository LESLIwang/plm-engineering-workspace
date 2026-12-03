import express from 'express';
import helmet from 'helmet';
import pino from 'pino';
import pinoHttp from 'pino-http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadConfig, type AppConfig } from './core/config';
import { createDatabase, type Db } from './core/database';
import { errorHandler, notFoundHandler } from './core/errors';
import { seedDemoData } from './core/seed';
import { catalogRoutes } from './features/catalog/routes';
import { bomRoutes } from './features/bom/routes';
import { switchRoutes } from './features/switches/routes';
import { releaseRoutes } from './features/releases/routes';
import { changeRoutes } from './features/changes/routes';
import { downloadAuditRoutes } from './features/download-audit';
import { documentRoutes } from './features/documents/routes';
import { workspaceRoutes } from './features/workspace/routes';
import { ensureHomeSystemFolders } from './features/workspace/home-system';
import { applyHomeRootAdoptions } from './features/workspace/home-root-migration';
import { migrateHandoverHomeRefs } from './features/material-identity/maintainer';
import { reportingRoutes } from './features/reporting/routes';
import { systemRoutes } from './features/system/routes';
import { materialBomRoutes } from './features/material-bom/routes';
import { mdAccessGuard } from './features/material-md/access-guard';
import { materialRoutes as mdMaterialRoutes, dictRoutes as mdDictRoutes, categoryRoutes as mdCategoryRoutes, reqRoutes as mdReqRoutes, bomRoutes as mdBomRoutes, searchRoutes as mdSearchRoutes, interactionRoutes as mdInteractionRoutes, auditRoutes as mdAuditRoutes, bomChangeRoutes as mdBomChangeRoutes, suiteRoutes as mdSuiteRoutes, usageRoutes as mdUsageRoutes, mbomRoutes as mdMbomRoutes, materialChangeRoutes as mdMaterialChangeRoutes, packageBomRoutes as mdPackageBomRoutes, reconcileRoutes as mdReconcileRoutes, mergeRoutes as mdMergeRoutes, qualityRoutes as mdQualityRoutes, outboxRoutes as mdOutboxRoutes } from './features/material-md/routes';
import { materialPreviewRoutes } from './features/material-preview/routes';
import { materialIdentityRoutes } from './features/material-identity/routes';
import { materialWorkspaceRoutes } from './features/material-workspace/routes';
import { flowCenterRoutes } from './features/flow-center/routes';
import { materialReleaseRoutes } from './features/material-release/routes';
import { materialErpRoutes } from './features/material-erp/routes';
import { materialRevisionRoutes } from './features/material-revision/routes';
import { materialMaturityRoutes } from './features/material-maturity/routes';
import { materialSwitchRoutes } from './features/material-switch/routes';
import type { MaterialWriteClassification } from './features/material-identity/readiness';
import { createIsolationGate } from './features/material-md/isolation';
import { AuthService } from './features/auth/service';
import { attachUser, requireAuth, guardWrites, allowOutboxToken } from './features/auth/middleware';
import { trialFeedbackRoutes } from './features/trial-feedback';
import { authRoutes, accountRoutes } from './features/auth/routes';
import { mdImportRoutes } from './features/material-md/import';
import { REQUEST_LOG_REDACTIONS } from './core/log-redaction';

export type CreateAppOptions = {
  databasePath?: string; uploadDir?: string; seedDemo?: boolean; logLevel?: string; clientOrigins?: string[];
  /** Use version-scoped BOM authoring for the colleague pilot. Older installations keep their existing workflow. */
  retireLegacyMaterialBomCreation?: boolean;
  host?: string; legacyBomEnabled?: boolean; outboxToken?: string; publicDir?: string;
  newObjectOwnership?: 'compat' | 'require'; bomOwnership?: 'compat' | 'require'; reqFolderPolicy?: 'compat' | 'require';
  materialPreviewEnabled?: boolean; materialPreviewClassification?: 'configured' | 'fixture';
  materialPreviewRulesPath?: string; materialPreviewMappingPath?: string;
  /** 新模型写入总开关（默认关闭；也可由 MATERIAL_WRITE=on 打开） */
  materialWriteEnabled?: boolean;
  /** 隔离模式：关闭旧写入口（合成/演练库用） */
  materialIsolationMode?: boolean;
  /**
   * 新模型写入的分类来源。**只能由装配方显式注入**（测试用合成快照）。
   * 没有对应的环境变量——避免"设个变量就把 fixture 放行到生产库"。
   */
  materialIdentity?: { classification?: MaterialWriteClassification };
};

export function createApp(options: CreateAppOptions = {}) {
  const config: AppConfig = loadConfig(options);
  const db = createDatabase(config.databasePath, { backupDir: config.backupDir });
  // 系统目录（Home 根 / 新建物料）的稳定标识：只登记既有目录，不移动、不改名（见 home-system.ts）
  ensureHomeSystemFolders(db);
   
  try { applyHomeRootAdoptions(db); }
  catch (error) { console.error('[home-root-migration] 跳过本轮迁移：', (error as Error).message); }
   
  try {
    const moved = migrateHandoverHomeRefs(db);
    if (moved.moved || moved.deduped) console.log('[handover-home-ref] 归位', moved);
  } catch (error) { console.error('[handover-home-ref] 跳过本轮归位：', (error as Error).message); }
  if (config.seedDemo) seedDemoData(db);
  const app = express();
  app.locals.db = db; app.locals.config = config;
  app.disable('x-powered-by');
  // 本工作台是纯本地 http 服务：必须去掉 upgrade-insecure-requests 与 HSTS，
  // 否则浏览器会把同源的 js/css 请求升级成 https，导致页面白屏。
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        'upgrade-insecure-requests': null,
      },
    },
    strictTransportSecurity: false,
  }));
   
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (!origin) return next(); // 同源导航、curl、脚本：没有 Origin，不需 CORS

    let originHost = '';
    try { originHost = new URL(origin).host; } catch { originHost = ''; }
    const sameOrigin = originHost !== '' && originHost === (req.headers.host ?? '');
    const allowlisted = config.clientOrigins.includes(origin);

    if (!sameOrigin && !allowlisted) {
      // 明确的 403，不再抛错转 500：让调用方一眼看出是"来源不被允许"，而不是"服务器炸了"
      return res.status(403).json({
        title: '跨源请求被拒绝',
        status: 403,
        detail: `来源 ${origin} 不在允许列表中`,
      });
    }

    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.append('Vary', 'Origin');
    res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id,X-Package-No,X-Package-Checksum');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        req.headers['access-control-request-headers'] || 'Content-Type,X-Request-Id,If-Unmodified-Since',
      );
      return res.status(204).end();
    }
    return next();
  });
  app.use(pinoHttp({
    logger: pino({ level: config.logLevel, redact: REQUEST_LOG_REDACTIONS }),
    genReqId(req, res) {
      const incoming = req.headers['x-request-id'];
      const id = typeof incoming === 'string' && incoming.length <= 100 ? incoming : randomUUID();
      res.setHeader('x-request-id', id); return id;
    },
    autoLogging: { ignore: (req) => req.url === '/health' || req.url === '/ready' },
  }));
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));
  app.get('/health', (_req,res) => res.json({ data: { status: 'ok', app: 'personal-plm' } }));
  app.get('/ready', (_req,res) => { db.prepare('SELECT 1').get(); res.json({ data: { status: 'ready', database: 'ok', ...(app.locals.backendPatch ? { backendPatch: app.locals.backendPatch } : {}) } }); });
  // 会话与权限：先解析 Cookie，再放行公开的登录接口，其余一律要求登录
  const auth = new AuthService(db);
  app.use('/api', attachUser(auth));
  app.use('/api', allowOutboxToken(config.outboxToken));
  app.use('/api/auth', authRoutes(db));
  app.use('/api', requireAuth);
  app.use('/api', guardWrites);
   
  app.use('/api', mdAccessGuard(db));
  // B3C2：隔离模式（合成/演练库）在旧写入口之前直接拒绝，避免新旧写入并行
  app.use('/api', createIsolationGate(config.materialIsolationMode));
  app.use('/api', downloadAuditRoutes(db));
  app.use('/api', trialFeedbackRoutes(db));
  app.use('/api', accountRoutes(db));
  app.use('/api', catalogRoutes(db));
  if (config.legacyBomEnabled) {
    app.use('/api', bomRoutes(db));
  } else {
    // 退役开关：LEGACY_BOM=off。只拦旧清单的两组路径，其余接口照常；
    // 返回 410 而不是 404，是为了让调用方一眼看出"这个模块是被停掉的"，不是路由写错了。
    app.use('/api', (req, res, next) => {
      if (!/^\/bom-(versions|lines)(\/|$)/.test(req.path)) return next();
      res.status(410).json({
        title: '旧清单模块已停用', status: 410,
        detail: '产品级清单已由物料级 BOM 取代：请在物料库打开料号对象，在版本文件夹里查看结构。若需临时恢复，去掉 LEGACY_BOM 环境变量重启即可。',
      });
    });
  }
  app.use('/api', switchRoutes(db));
  app.use('/api', releaseRoutes(db));
  app.use('/api', changeRoutes(db));
  app.use('/api', documentRoutes(db, config));
  app.use('/api', reportingRoutes(db));
  app.use('/api', systemRoutes(db, config));
  app.use('/api', materialBomRoutes(db));
  // Schema v8 新模块：物料主数据治理（编码 1 位财务大类 + 10 位流水、查重、申请单、BOM 域）
  app.use('/api', mdImportRoutes(db));
  app.use('/api', mdMaterialRoutes(db));
  app.use('/api', mdDictRoutes(db));
  app.use('/api', mdCategoryRoutes(db));
  app.use('/api', mdReqRoutes(db));
  app.use('/api', mdBomRoutes(db, options.retireLegacyMaterialBomCreation));
  app.use('/api', mdSearchRoutes(db));
   
  app.use('/api', workspaceRoutes(db, config));
  app.use('/api', mdInteractionRoutes(db));
  app.use('/api', mdAuditRoutes(db));
  app.use('/api', mdBomChangeRoutes(db));
  app.use('/api', mdSuiteRoutes(db));
  app.use('/api', mdUsageRoutes(db));
  app.use('/api', mdMbomRoutes(db));
  app.use('/api', mdMaterialChangeRoutes(db));
  app.use('/api', mdPackageBomRoutes(db));
  app.use('/api', mdReconcileRoutes(db));
  app.use('/api', mdMergeRoutes(db));
  app.use('/api', mdQualityRoutes(db));
  app.use('/api', mdOutboxRoutes(db));
  // B2：隔离只读预览（默认关闭；关闭时端点由模块内部统一返回 404 FEATURE_DISABLED）
  app.use('/api', materialPreviewRoutes(db, config));
  // B3C2：新模型写入与读取（独立路径、默认关闭、三道就绪门槛）
  app.use('/api', materialIdentityRoutes(db, config, {
    classification: options.materialIdentity?.classification,
  }));
  // 物料工程文件夹：版本导航 + 研发/采购资料区（与 v2 读接口同源，独立表）
  app.use('/api', materialWorkspaceRoutes(db, config));
   
  app.use('/api', materialReleaseRoutes(db, config));
  app.use('/api', flowCenterRoutes(db));
   
  app.use('/api', materialErpRoutes(db, config));
   
  app.use('/api', materialRevisionRoutes(db));
  app.use('/api', materialMaturityRoutes(db));
  app.use('/api', materialSwitchRoutes(db));
  // 生产模式：由同一个进程托管前端构建产物，避免「前端起来了、后端没起来」导致的数据加载失败。
  const indexHtml = path.join(config.publicDir, 'index.html');
  if (fs.existsSync(indexHtml)) {
    app.use(express.static(config.publicDir, { index: false, maxAge: '1h' }));
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      if (req.path.startsWith('/api/') || req.path === '/api') return next();
      if (req.path === '/favicon.ico') return res.status(204).end();
      // 带扩展名的请求（js/css/图片）找不到就如实 404，不要回退成 index.html，
      // 否则浏览器会拿到 text/html 的「样式表」，页面直接白屏。
      if (path.extname(req.path)) return next();
      res.sendFile(indexHtml);
    });
  }
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

export type AppLocals = { db: Db; config: AppConfig };
