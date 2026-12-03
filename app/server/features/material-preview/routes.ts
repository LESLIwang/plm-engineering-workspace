/**
 * 物料建料预览的 HTTP 路由（隔离、默认关闭）。
 *
 * 设计要点：
 *  - **不是旧建料入口**：路径独立、页面独立，不调用任何创建/发号/回执逻辑。
 *  - **服务端才有的开关**：关闭时即使有权限、直接 POST 也不可用（404 + FEATURE_DISABLED）；
 *    前端隐藏按钮不算关闭。
 *  - **权限登记在 auth/middleware**：这里再判一次作为纵深防御，便于隔离测试直接调用服务。
 *  - 成功响应 `Cache-Control: no-store`：每次请求重新判权，不缓存跨用户结果。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { Db } from '../../core/database';
import type { AppConfig } from '../../core/config';
import { AppError } from '../../core/errors';
import { MaterialClassifyConfigError, loadRulePack, type LoadedRulePack } from '../../../shared/material-classify';
import type { AuthedRequest } from '../auth/middleware';
import {
  ClassificationError,
  createConfiguredProvider,
  createFixtureProvider,
  type ClassificationProvider,
} from './classification';
import type { MappingApprovalVerifier } from './approval';
import {
  PreviewContextChangedError,
  createMaterialPreviewService,
  type MaterialPreviewService,
  type PreviewSubject,
} from './service';

export type MaterialPreviewRouteOptions = {
  enabled?: boolean;
  classificationMode?: 'configured' | 'fixture';
  rulesPath?: string;
  mappingPath?: string;
  fixturePath?: string;
  /** 隔离测试注入；生产不传，从 rulesPath 读取 */
  rulePack?: LoadedRulePack;
  /** 隔离测试注入（例如已批准映射）；生产不传 */
  classification?: ClassificationProvider;
  /**
   * 独立批准核验器；**只能由服务端装配传入**。
   * 生产不传 = `noApprovalVerifier`（没有批准记录即拒绝）；HTTP 无法设置。
   */
  approvalVerifier?: MappingApprovalVerifier;
};

function defaultPath(relative: string): string {
  return path.resolve(process.cwd(), relative);
}

function subjectOf(req: Request): PreviewSubject {
  const user = (req as AuthedRequest).user;
  if (!user) throw AppError.unauthorized();
  const canCreate = Boolean(user.isAdmin || user.permissions.includes('material.create'));
  if (!canCreate) throw AppError.forbidden('该操作需要权限：material.create');
  return { userId: user.id, canCreate };
}

export function materialPreviewRoutes(
  db: Db,
  config?: Partial<AppConfig>,
  options: MaterialPreviewRouteOptions = {},
): Router {
  const router = Router();
  const enabled = options.enabled ?? config?.materialPreviewEnabled ?? false;
  const mode = options.classificationMode ?? config?.materialPreviewClassification ?? 'configured';
  const rulesPath = options.rulesPath ?? config?.materialPreviewRulesPath ?? defaultPath('shared/material-classify/rules/material-classify-v1.json');
  const mappingPath = options.mappingPath ?? config?.materialPreviewMappingPath ?? defaultPath('config/material-category-mapping.json');
  const fixturePath = options.fixturePath ?? defaultPath('shared/material-classify/fixtures/categories.sample.json');

  let state: { service: MaterialPreviewService } | { error: unknown } | null = null;

  function loadService(): MaterialPreviewService {
    if (!state) {
      try {
        const rulePack = options.rulePack
          ?? loadRulePack(JSON.parse(readFileSync(rulesPath, 'utf8')) as unknown);
        const classification = options.classification
          ?? (mode === 'fixture'
            ? createFixtureProvider({ fixturePath })
            : createConfiguredProvider({ db, rulePack, mappingPath, approvalVerifier: options.approvalVerifier }));
        state = { service: createMaterialPreviewService({ db, rulePack, classification, enabled }) };
      } catch (error) {
        state = { error };
      }
    }
    if ('error' in state) {
      const error = state.error;
      if (error instanceof MaterialClassifyConfigError) {
        throw new AppError(500, '规则包不可用', '当前规则包未通过校验，预览不可用；请联系管理员', undefined, 'RULESET_INVALID');
      }
      if (error instanceof ClassificationError) {
        const code = error.code === 'MAPPING_DUPLICATE_NODE' || error.code === 'MAPPING_HAS_NO_VALID_NODES'
          ? 'CLASSIFICATION_SNAPSHOT_INVALID'
          : 'CLASSIFICATION_MAPPING_UNAVAILABLE';
        throw new AppError(503, '预览暂不可用', error.message, undefined, code);
      }
      throw error;
    }
    return state.service;
  }

  function handle(handler: (subject: PreviewSubject, req: Request) => unknown) {
    return (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!enabled) {
          throw new AppError(
            404,
            '预览功能未启用',
            '该预览接口默认关闭；服务端启用后才能使用。页面隐藏不等于关闭，这里由服务端统一判定。',
            undefined,
            'FEATURE_DISABLED',
          );
        }
        const subject = subjectOf(req);
        const data = handler(subject, req);
        res.setHeader('Cache-Control', 'no-store');
        res.json({ data });
      } catch (error) {
        if (error instanceof PreviewContextChangedError) {
          res.status(409).json({
            title: '版本已变化',
            status: 409,
            code: error.code,
            detail: error.message,
            currentContext: error.context,
          });
          return;
        }
        next(error);
      }
    };
  }

  router.get('/md/material-previews/options', handle((subject) => loadService().options(subject)));

  router.post('/md/material-previews', handle((subject, req) => loadService().preview(req.body, subject)));

  return router;
}
