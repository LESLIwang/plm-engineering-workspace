import {sendVisibleMaterials,sendBatchTemplate} from '../material-list-export';
import { materialWorkspaceRead } from '../../../shared/material-workspace-read';
 
import { Router, type NextFunction, type Request, type Response } from 'express';
import { ensureMaintainerSchema } from './maintainer';
import { versionLimitOf } from './version-limit';
import type { SqlDatabase } from '../../core/db/sqlite';
import type { AppConfig } from '../../core/config';
import { AppError } from '../../core/errors';
import type { AuthedRequest } from '../auth/middleware';
import { createDbAuthorizationPort, createDbOwnershipPort, createOwnershipWriter, permissionsOfUser } from './adapters';
import {
  createMaterialDraftKernel,
} from './create';
import { createMaterialDraftBatchKernel } from './batch';
import { renameMaterialDraftKernel } from './rename';
import { MaterialIdentityError, miError } from './errors';
import { checkMaterialReadReadiness, checkMaterialWriteReadiness, type MaterialWriteClassification } from './readiness';
import { buildMaterialV2Options, resolveDataScope } from './options';
import { categoryPathCandidates, displayCategoryPath } from '../../../shared/material-classify/category-redirect';
import { readIdempotency } from '../../core/schema-v4';
import { CREATE_ACTION } from './create';
import { BATCH_ACTION } from './batch';
import { canReadObject, canViewFolder } from '../workspace/acl';
import type { CreateDraftBatchRequest, CreateDraftRequest, KernelDependencies, RenameDraftRequest } from './contract';

export type MaterialIdentityRouteOptions = {
  enabled?: boolean;
  /** 已批准的分类来源；生产不传 = 拒绝（没有 env 可以把 fixture 打开） */
  classification?: MaterialWriteClassification;
};

/** 读接口登记的动作权限（与 `auth/middleware.ts` 的路由表同一码） */
const READ_PERMISSION = 'material.view';

const FORBIDDEN_IDENTITY_FIELDS = [
  'actor', 'owner', 'ownerId', 'owner_id', 'userId', 'user_id',
  'createdBy', 'created_by', 'username', 'permissions', 'isAdmin', 'is_admin',
] as const;

function actorOf(req: Request): { userId: number; username: string } {
  const user = (req as AuthedRequest).user;
  if (!user) throw AppError.unauthorized();
  return { userId: user.id, username: user.username };
}

/** 身份只来自会话：请求体带身份字段一律拒绝，不"忽略后继续" */
function assertNoClientIdentity(body: unknown): void {
  if (!body || typeof body !== 'object') return;
  const present = FORBIDDEN_IDENTITY_FIELDS.filter((field) => field in (body as Record<string, unknown>));
  if (present.length) {
    throw new AppError(
      400,
      '请求不合法',
      `身份字段只能来自登录会话，不能由请求体指定：${present.join('、')}`,
      present.map((field) => ({ field, message: '不接受客户端自报' })),
      'MATERIAL_WRITE_REQUEST_INVALID',
    );
  }
}

function toHttp(error: unknown): { status: number; body: Record<string, unknown> } | null {
  if (error instanceof MaterialIdentityError) {
    // 读路径也会走这里：404/403 不能顶着"写入被拒绝"的标题，否则用户以为是自己提交错了。
    const title = error.status === 404 ? '物料不存在或无权查看'
      : error.status === 403 ? '权限不足'
        : error.status >= 500 ? '新模型服务异常'
          : '新模型请求被拒绝';
    return {
      status: error.status,
      body: {
        title,
        status: error.status,
        code: error.code,
        detail: error.message,
        errors: error.details,
      },
    };
  }
  return null;
}

export function materialIdentityRoutes(
  db: SqlDatabase,
  config: Partial<AppConfig>,
  options: MaterialIdentityRouteOptions = {},
): Router {
  const router = Router();
  const enabled = options.enabled ?? config.materialWriteEnabled ?? false;
  /**
   * 列表/详情要带当前维护人（08）。维护人表由身份模块幂等创建；
   * 在这里显式建一次，避免"启动迁移失败 → 列表 LEFT JOIN 直接报错"。
   */
  ensureMaintainerSchema(db);

  /** 动作权限：与 middleware 同一张 `role_permissions`；管理员取全表 */
  const hasActionPermission = (userId: number, code: string): boolean => {
    const { isAdmin, permissions } = permissionsOfUser(db, userId);
    return isAdmin || permissions.includes(code);
  };

  /**
   * 依赖在**每次请求**装配：分类来源可能随装配变化，且 readiness 需要每次核对。
   * 装配失败（例如分类未提供）由 readiness 给出明确检查表，不在这里猜。
   */
  function buildDeps(classification: MaterialWriteClassification): KernelDependencies {
    const now = () => new Date().toISOString();
    return {
      rulePack: classification.rulePack,
      categorySnapshot: classification.categorySnapshot,
      authorization: createDbAuthorizationPort(db),
      ownership: createDbOwnershipPort(db, { now }),
      ownershipWriter: createOwnershipWriter(db),
      audit: {
        record(entry) {
          db.prepare(`
            INSERT INTO md_audit_log
              (entity_type, entity_id, revision_id, action, before_value, after_value, operator, entry_point, reason, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          `).run(
            entry.entityType,
            entry.entityId,
            entry.revisionId ?? null,
            entry.action,
            entry.before === undefined ? null : JSON.stringify(entry.before),
            entry.after === undefined ? null : JSON.stringify(entry.after),
            entry.operator,
            entry.entryPoint,
            entry.reason?.trim() || null,
            entry.at,
          );
        },
      },
    };
  }

  function gate(
    handler: (actor: { userId: number; username: string }, req: Request) => unknown,
    successStatus = 201,
  ) {
    return async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!enabled) {
          throw new AppError(
            404,
            '新模型写入未启用',
            '该组接口默认关闭；服务端显式启用并通过就绪检查后才可用。前端隐藏入口不等于关闭。',
            undefined,
            'FEATURE_DISABLED',
          );
        }
        const actor = actorOf(req);
        if (req.method !== 'GET' && req.method !== 'HEAD') assertNoClientIdentity(req.body);
        const readiness = checkMaterialWriteReadiness(db, options.classification);
        if (!readiness.ready || !readiness.classification) {
          res.status(503).json({
            title: '新模型写入未就绪',
            status: 503,
            code: 'MATERIAL_WRITE_NOT_READY',
            detail: '三项门槛未全部满足，本次未写入任何数据；请按 checks 逐项处理后再开启。',
            checks: readiness.checks,
          });
          return;
        }
        const data = await handler(actor, req);
        res.setHeader('Cache-Control', 'no-store');
        res.status(successStatus).json({ data });
      } catch (error) {
        const mapped = toHttp(error);
        if (mapped) {
          res.status(mapped.status).json(mapped.body);
          return;
        }
        next(error);
      }
    };
  }

  /**
   * 读接口的闸门（B3C2-FIX1），顺序固定：
   *  1. 功能开关（关 → 404）；
   *  2. 会话身份（无 → 401）；
   *  3. **动作权限**（`material.view`）——先于就绪检查，无权用户看不到 `checks` 明细；
   *  4. **读就绪**：只查 schema。未就绪 → 503 `MATERIAL_READ_NOT_READY`，
   *     不执行依赖缺列的 SQL（否则会把环境问题伪装成 500）。
   *
   * 读就绪不看分类批准与历史回填：那两项决定"能不能建、查重准不准"，
   * 不影响"已存在且有权的对象能不能读"。也不自动安装 schema。
   */
  function read(handler: (actor: { userId: number; username: string }, req: Request) => unknown) {
    return async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!enabled) {
          throw new AppError(
            404,
            '新模型写入未启用',
            '该组接口默认关闭；服务端显式启用后才可用。',
            undefined,
            'FEATURE_DISABLED',
          );
        }
        const actor = actorOf(req);
        if (!hasActionPermission(actor.userId, READ_PERMISSION) &&
            !(req.method === 'GET' && hasActionPermission(actor.userId, materialWorkspaceRead))) {
          throw new AppError(
            403,
            '无权读取物料',
            `该操作需要权限：${READ_PERMISSION}`,
            undefined,
            'MI_FORBIDDEN',
          );
        }
        const readiness = checkMaterialReadReadiness(db);
        if (!readiness.ready) {
          res.setHeader('Cache-Control', 'no-store');
          res.status(503).json({
            title: '新模型读取未就绪',
            status: 503,
            code: 'MATERIAL_READ_NOT_READY',
            detail: 'schema 未就绪，本次未执行任何查询；请按 checks 处理后再启用读取。',
            checks: readiness.checks,
          });
          return;
        }
        const data = await handler(actor, req);
        res.setHeader('Cache-Control', 'no-store');
        if (req.route.path==='/md/v2/materials' && req.query.format==='csv') return sendVisibleMaterials(req,res,data as Parameters<typeof sendVisibleMaterials>[2],false);
        if (req.route.path==='/md/v2/options' && req.query.format==='import-template') return sendBatchTemplate(req,res,data as Parameters<typeof sendBatchTemplate>[2]);
        res.json({ data });
      } catch (error) {
        const mapped = toHttp(error);
        if (mapped) {
          res.status(mapped.status).json(mapped.body);
          return;
        }
        next(error);
      }
    };
  }

  function kernels() {
    const classification = options.classification!;
    const deps = buildDeps(classification);
    return {
      create: createMaterialDraftKernel(db, deps),
      batch: createMaterialDraftBatchKernel(db, deps),
      rename: renameMaterialDraftKernel(db, deps),
      deps,
    };
  }

  // ---- 读：轻量探针（外壳据此决定是否显示入口，并持续标识隔离试用） ----
  router.get('/md/v2/ping', read((actor) => ({
    enabled: true,
    readReady: true,
    writeReady: checkMaterialWriteReadiness(db, options.classification).ready,
    trial: (options.classification?.source ?? '').startsWith('fixture'),
    dataScope: resolveDataScope(db, String(config.databasePath ?? '')),
    canCreate: hasActionPermission(actor.userId, 'material.create'),
    canEdit: hasActionPermission(actor.userId, 'material.edit'),
  })));

  // ---- 读：选项（分类树 / 表单常量 / 上下文 / 读写就绪） ----
  router.get('/md/v2/options', read((actor) => buildMaterialV2Options(db, options.classification, {
    userId: actor.userId,
    canCreate: hasActionPermission(actor.userId, 'material.create'),
    canEdit: hasActionPermission(actor.userId, 'material.edit'),
  }, String(config.databasePath ?? ''))));

  // ---- 读：列表 ----
  router.get('/md/v2/materials', read((actor, req) => {
     
    const where: string[] = ["m.identity_model = 'stable_v1'", 'm.deleted_at IS NULL'];
    const params: unknown[] = [];

    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    if (status) {
      where.push('m.status = ?');
      params.push(status);
    }
    const categoryPath = typeof req.query.categoryPath === 'string' ? req.query.categoryPath.trim() : '';
    if (categoryPath) {
      // 旧路径（如「结构件 / 骨架」）在新树下显示为「结构件 / 加工件」，
      // 过滤时要把这些会被显示成同一路径的旧值一起算进来，否则历史物料会"消失"。
      // 无草稿时取已发布版本的分类，保证“列表里看得到”与“按分类筛得到”同源。
      const candidates = categoryPathCandidates(categoryPath);
      where.push(`COALESCE(r.category_path_text, pr.category_path_text) IN (${candidates.map(() => '?').join(',')})`);
      params.push(...candidates);
    }
    const keyword = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (keyword) {
      // 草稿优先、无草稿回落已发布：搜索与列表显示必须同一套取值，否则会出现“列表有、搜不到”。
      where.push("(m.plm_no LIKE ? OR COALESCE(r.name_key, pr.name_key) LIKE ? OR COALESCE(r.spec_key, pr.spec_key) LIKE ? OR EXISTS (SELECT 1 FROM md_erp_identity ei WHERE ei.material_id = m.id AND ei.erp_code LIKE ?))");
      const like = `%${keyword}%`;
      params.push(like, like, like, like);
    }

    const limitRaw = Number(req.query.limit ?? 50);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), 200) : 50;
    const offsetRaw = Number(req.query.offset ?? 0);
    const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0;

    const rows = db.prepare(`
      SELECT m.id, m.plm_no, m.status, m.financial_category, m.engineering_type_id, m.created_at,
             r.id AS revision_id, r.revision_seq, r.revision_label, r.name_key, r.spec_key,
             r.status AS draft_status, r.category_path_text, r.lock_version, r.maturity, r.updated_at,
             pr.id AS published_revision_id, pr.revision_seq AS published_revision_seq,
             pr.revision_label AS published_revision_label, pr.name_key AS published_name,
             pr.spec_key AS published_spec, pr.category_path_text AS published_category_path,
             pr.unit AS published_unit, pr.supply AS published_supply, pr.abc AS published_abc,
             pr.price_text AS published_price_text, pr.maturity AS published_maturity,
             pr.updated_at AS published_updated_at,
             COALESCE(r.name_key, pr.name_key) AS display_name,
             COALESCE(r.spec_key, pr.spec_key) AS display_spec,
             COALESCE(r.category_path_text, pr.category_path_text) AS display_category_path,
             COALESCE(mt.username, m.created_by) AS maintainer
      FROM md_material m
      LEFT JOIN md_material_pointer p ON p.material_id = m.id
      LEFT JOIN md_material_revision r ON r.id = p.current_draft_revision_id
      LEFT JOIN md_material_revision pr ON pr.id = p.current_published_revision_id
      LEFT JOIN md_material_maintainer mt ON mt.material_id = m.id
      WHERE ${where.join(' AND ')}
      ORDER BY m.id DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset) as Array<Record<string, unknown>>;

    const total = db.prepare(`
      SELECT COUNT(*) AS c
      FROM md_material m
      LEFT JOIN md_material_pointer p ON p.material_id = m.id
      LEFT JOIN md_material_revision r ON r.id = p.current_draft_revision_id
      LEFT JOIN md_material_revision pr ON pr.id = p.current_published_revision_id
      WHERE ${where.join(' AND ')}
    `).get(...params) as { c: number };

    return {
      total: Number(total.c),
      limit,
      offset,
      items: rows.map((row) => ({
        materialId: Number(row.id),
        plmNo: row.plm_no,
        status: row.status,
        financialCategory: row.financial_category,
        engineeringTypeId: row.engineering_type_id,
        categoryPath: displayCategoryPath(row.display_category_path as string | null),
        createdAt: row.created_at,
        /** 显示名/规格：草稿优先，无草稿取最近已发布版（前端直接用它，不再自己拼） */
        displayName: row.display_name === null || row.display_name === undefined ? null : String(row.display_name),
        displaySpec: row.display_spec === null || row.display_spec === undefined ? null : String(row.display_spec),
        /** 当前维护人（08）：右栏据此决定显示「升版 / 打开草稿」还是说明无权；不扩写任何权限 */
        maintainer: row.maintainer === null || row.maintainer === undefined ? null : String(row.maintainer),
        isMaintainer: String(row.maintainer ?? '') === actor.username,
        published: row.published_revision_id === null ? null : {
          revisionId: Number(row.published_revision_id),
          revisionSeq: Number(row.published_revision_seq),
          revisionLabel: row.published_revision_label,
          name: row.published_name,
          spec: row.published_spec,
          categoryPath: displayCategoryPath(row.published_category_path as string | null),
          unit: row.published_unit,
          supply: row.published_supply,
          abc: row.published_abc,
          priceText: row.published_price_text,
          maturity: row.published_maturity,
          updatedAt: row.published_updated_at,
        },
        draft: row.revision_id === null ? null : {
          revisionId: Number(row.revision_id),
          revisionSeq: Number(row.revision_seq),
          // 草稿恒无 A 标签；已发布版本不在这个视图里
          revisionLabel: row.revision_label,
          status: row.draft_status,
          name: row.name_key,
          spec: row.spec_key,
          categoryPath: displayCategoryPath(row.category_path_text as string | null),
          lockVersion: Number(row.lock_version),
          maturity: row.maturity,
          updatedAt: row.updated_at,
        },
      })),
    };
  }));

  // ---- 读：详情 ----
  router.get('/md/v2/materials/:id', read((actor, req) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw miError('MI_VALIDATION_FAILED', '物料 id 不合法');
    const row = db.prepare(`
      SELECT m.id, m.plm_no, m.status, m.identity_model, m.financial_category, m.engineering_type_id,
             m.created_at, m.initial_rule_version, m.initial_rule_digest,
             r.id AS revision_id, r.revision_seq, r.revision_label, r.name_key, r.spec_key,
             r.status AS draft_status, r.category_path_text, r.unit, r.supply, r.abc, r.price_text, r.maturity, r.lock_version, r.updated_at,
             pr.id AS published_revision_id, pr.revision_seq AS published_revision_seq,
             pr.revision_label AS published_revision_label, pr.name_key AS published_name,
             pr.spec_key AS published_spec, pr.unit AS published_unit, pr.supply AS published_supply,
             pr.abc AS published_abc, pr.price_text AS published_price_text,
             pr.category_path_text AS published_category_path,
             pr.maturity AS published_maturity, pr.updated_at AS published_updated_at,
             COALESCE(r.name_key, pr.name_key) AS display_name,
             COALESCE(r.spec_key, pr.spec_key) AS display_spec,
             COALESCE(r.category_path_text, pr.category_path_text) AS display_category_path,
             COALESCE(mt.username, m.created_by) AS maintainer,
             o.project_id, o.managed_folder_id
      FROM md_material m
      LEFT JOIN md_material_pointer p ON p.material_id = m.id
      LEFT JOIN md_material_revision r ON r.id = p.current_draft_revision_id
      LEFT JOIN md_material_revision pr ON pr.id = p.current_published_revision_id
      LEFT JOIN md_material_maintainer mt ON mt.material_id = m.id
      LEFT JOIN ws_object_owner o ON o.object_type = 'material' AND o.object_id = m.id
      WHERE m.id = ? AND m.identity_model = 'stable_v1' AND m.deleted_at IS NULL
      LIMIT 1
    `).get(id) as Record<string, unknown> | undefined;

    if (!row) throw miError('MI_NOT_FOUND', '物料不存在或无权查看');

    return {
      materialId: Number(row.id),
      plmNo: row.plm_no,
      status: row.status,
      financialCategory: row.financial_category,
      engineeringTypeId: row.engineering_type_id,
      categoryPath: displayCategoryPath(row.display_category_path as string | null),
      createdAt: row.created_at,
      /** 草稿优先、无草稿回落已发布：基础信息不因“没有草稿”而空白 */
      displayName: row.display_name === null || row.display_name === undefined ? null : String(row.display_name),
      displaySpec: row.display_spec === null || row.display_spec === undefined ? null : String(row.display_spec),
      maintainer: row.maintainer === null || row.maintainer === undefined ? null : String(row.maintainer),
      isMaintainer: String(row.maintainer ?? '') === actor.username,
      /** 与物料文件夹同源的上限状态：右栏据此禁用「升版」，不自己另算一套 */
      versionLimit: versionLimitOf(db, id),
      rules: { version: row.initial_rule_version, digest: row.initial_rule_digest },
       
      ownership: row.managed_folder_id === null || row.managed_folder_id === undefined
        ? null
        : canViewFolder(db, { userId: actor.userId }, Number(row.managed_folder_id))
          ? { projectId: row.project_id ?? null, folderId: Number(row.managed_folder_id) }
          : null,
      published: row.published_revision_id === null ? null : {
        revisionId: Number(row.published_revision_id),
        revisionSeq: Number(row.published_revision_seq),
        revisionLabel: row.published_revision_label,
        name: row.published_name,
        spec: row.published_spec,
        categoryPath: displayCategoryPath((row.published_category_path as string | null) ?? null),
        unit: row.published_unit,
        supply: row.published_supply,
        abc: row.published_abc,
        priceText: row.published_price_text,
        maturity: row.published_maturity,
        updatedAt: row.published_updated_at,
      },
      draft: row.revision_id === null ? null : {
        revisionId: Number(row.revision_id),
        revisionSeq: Number(row.revision_seq),
        revisionLabel: row.revision_label,
        status: row.draft_status,
        name: row.name_key,
        spec: row.spec_key,
        categoryPath: displayCategoryPath(row.category_path_text as string | null),
        unit: row.unit,
        supply: row.supply,
        abc: row.abc,
        priceText: row.price_text,
        maturity: row.maturity,
        lockVersion: Number(row.lock_version),
        updatedAt: row.updated_at,
      },
    };
  }));

  /**
   * 请求状态核对（UX-P1）：**只读、会话限定**。
   *
   * 用途：结果未知时，先问"这个请求号服务端到底有没有结果"，
   * 而不是让前端凭空假设"没找到=没建成"，更不能用当前规则摘要偷偷重发。
   *
   * 返回三态：
   *  - `completed`：有幂等结果，且当前仍可读 → 给出物料摘要；
   *  - `completed_hidden`：有结果但当前已无权读取 → 只说"已写入"，不回任何字段；
   *  - `pending` / `unknown`：批量意图还在进行中 / 查不到记录（**不等于没创建**）。
   *
   * 只看会话用户自己的记录：`ws_idempotency` 以 user_id 为键，跨账号天然查不到。
   */
  router.post('/md/v2/materials/request-status', read((actor, req) => {
    const body = req.body as { kind?: string; requestId?: string } | undefined;
    const kind = body?.kind === 'batch' ? 'batch' : body?.kind === 'single' ? 'single' : null;
    const requestId = String(body?.requestId ?? '').trim();
    if (!kind || !requestId) throw miError('MI_VALIDATION_FAILED', '缺少请求类型或请求号');
    const action = kind === 'batch' ? BATCH_ACTION : CREATE_ACTION;
    const record = readIdempotency(db, actor.userId, action, requestId);
    if (!record) return { kind, requestId, state: 'unknown' as const, note: '查不到该请求号的记录：这不代表没有创建，请勿据此直接重建' };
    let parsed: any = null;
    try { parsed = JSON.parse(record.result); } catch { parsed = null; }
    if (kind === 'batch' && parsed?.__status === 'pending') {
      return { kind, requestId, state: 'pending' as const, note: '该批次仍在处理中，请稍后再核对' };
    }
    const ids: number[] = kind === 'single'
      ? [Number(parsed?.materialId ?? parsed?.material_id ?? 0)].filter((id) => id > 0)
      : (Array.isArray(parsed?.items) ? parsed.items.map((item: any) => Number(item.materialId ?? item.material_id ?? 0)) : []).filter((id: number) => id > 0);
    const visible = ids.map((id) => db.prepare('SELECT id, plm_no, status FROM md_material WHERE id = $1 AND deleted_at IS NULL').get(id) as { id: number; plm_no: string; status: string } | undefined)
      .filter((row): row is { id: number; plm_no: string; status: string } => Boolean(row))
      .filter((row) => canReadObject(db, { userId: actor.userId }, { objectType: 'material', objectId: row.id, status: row.status }));
    if (visible.length === 0 && ids.length > 0) {
      return { kind, requestId, state: 'completed_hidden' as const, count: ids.length, note: '服务端已有结果，但当前账号已无权查看；请联系管理员核对' };
    }
    return {
      kind, requestId, state: 'completed' as const,
      materials: visible.map((row) => ({ materialId: row.id, plmNo: row.plm_no, status: row.status })),
      count: ids.length,
    };
  }));

  // ---- 写：单建 ----
  router.post('/md/v2/materials', gate((actor, req) =>
    kernels().create.createDraft(actor, req.body as CreateDraftRequest)));

  // ---- 写：批量 ----
  router.post('/md/v2/materials/batch', gate((actor, req) =>
    kernels().batch.createBatch(actor, req.body as CreateDraftBatchRequest)));

  // ---- 写：首发前改名 ----
  router.post('/md/v2/materials/:id/rename', gate((actor, req) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw miError('MI_VALIDATION_FAILED', '物料 id 不合法');
    const body = req.body as Partial<RenameDraftRequest>;
    return kernels().rename.renameDraft(actor, {
      requestId: String(body.requestId ?? ''),
      idempotencyKey: body.idempotencyKey,
      materialId: id,
      revisionId: Number(body.revisionId),
      newName: String(body.newName ?? ''),
      expectedRevision: Number(body.expectedRevision),
    });
  }, 200));

  return router;
}
